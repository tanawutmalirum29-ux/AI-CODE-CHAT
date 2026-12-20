"""Media processing for a single, exclusive HyperSwap worker."""
import asyncio
import json
import os
import re
import shutil
import signal
import sys
import time
from fractions import Fraction
from pathlib import Path

import psutil
from PIL import Image, ImageDraw, ImageOps

MODEL = "hyperswap_1a_256"
MIB = 1024**2
IMAGE_LIMIT = 8 * MIB
VIDEO_LIMIT = 256 * MIB
CHUNK = 4 * MIB
Image.MAX_IMAGE_PIXELS = 16_000_000
FFMPEG = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y"]


class MediaError(Exception):
    """Only curated messages may be exposed to clients."""


def normalize_image(raw, path):
    try:
        with Image.open(raw) as image:
            if (image.format not in {"JPEG", "PNG", "WEBP"} or getattr(image, "is_animated", False)
                    or image.width * image.height > 16_000_000 or min(image.size) < 96):
                raise ValueError
            rgb = ImageOps.exif_transpose(image).convert("RGB")
            rgb.info.clear()
            rgb.save(path, "PNG")
    except (ValueError, OSError, Image.DecompressionBombError, SyntaxError, AttributeError) as exc:
        raise MediaError("invalid_image") from exc


def label_image(raw, output):
    with Image.open(raw) as image:
        rgb = image.convert("RGB")
        rgb.info.clear()
        draw = ImageDraw.Draw(rgb)
        size = max(10, min(rgb.width // 9, rgb.height // 28, 56))
        text = "AI FACE SWAP"
        _, _, w, h = draw.textbbox((0, 0), text, font_size=size)
        x, y = rgb.width - w - 10, rgb.height - h - 10
        draw.rectangle((x, y, rgb.width, rgb.height), fill="black")
        draw.text((x + 5, y + 4), text, fill="white", font_size=size)
        rgb.save(output, "PNG")


def progress_line(line):
    # FaceFusion 3.10.1's processing tqdm counter, never the extraction/encoding bars.
    match = re.search(rb"processing:\s*\d+%[^|\r\n]*\|[^|\r\n]*\|\s*(\d+)/(\d+)", line, re.IGNORECASE)
    if match:
        done, total = map(int, match.groups())
        if 0 < done <= total:
            return done, total
    return None


async def run(command, *, cwd=None, update=None, timeout=120):
    proc = await asyncio.create_subprocess_exec(
        *command, cwd=cwd, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, start_new_session=True)
    output = bytearray()
    start = None
    memory_failure = False
    try:
        async with asyncio.timeout(timeout):
            assert proc.stdout
            while block := await proc.stdout.read(8192):
                output.extend(block)
                if not memory_failure:
                    message = output.lower()
                    memory_failure = any(pattern in message for pattern in (
                        b"out of memory", b"cuda_error_out_of_memory", b"cudnn_status_alloc_failed",
                        b"failed to allocate memory"))
                if len(output) > 512 * 1024:
                    del output[:-65536]
                if update:
                    rows = re.split(rb"[\r\n]", output)
                    output = bytearray(rows.pop())
                    for row in rows:
                        if b"processing:" in row.lower() and start is None:
                            start = time.monotonic()
                        counter = progress_line(row)
                        if counter and start is not None:
                            done, total = counter
                            eta = (time.monotonic() - start) * (total - done) / done
                            update("processing", frames=done, total=total,
                                   progress=round(100 * done / total, 1), eta=round(eta))
            code = await proc.wait()
    except BaseException:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        await proc.wait()
        raise
    if code:
        if memory_failure:
            raise MediaError("out_of_memory")
        if any(str(arg).endswith("hyperswap_faces.py") for arg in command):
            raise MediaError({10: "model_check", 11: "content_rejected", 12: "source_identity",
                              13: "face_not_found"}.get(code, "detection_failed"))
        raise MediaError("invalid_video" if command[0] in ("ffprobe", "ffmpeg") else "facefusion_rejected")
    return bytes(output)


async def resources(root, provider):
    free = None
    if provider == "cuda":
        try:
            result = await run(["nvidia-smi", "-i", "0", "--query-gpu=memory.free",
                                "--format=csv,noheader,nounits"], timeout=8)
            free = int(result.strip())
        except (OSError, ValueError, TimeoutError, MediaError) as exc:
            raise MediaError("gpu_unavailable") from exc
    return {"vram_mib": free, "ram_mib": psutil.virtual_memory().available // MIB,
            "disk_mib": shutil.disk_usage(root).free // MIB}


def require_capacity(stats, pixels=0, frames=0, enhance=False):
    large = pixels > 1920 * 1080
    required = (12000 if large else 5000) + (2000 if enhance else 0)
    if stats["vram_mib"] is not None and stats["vram_mib"] < required:
        raise MediaError("insufficient_vram")
    if stats["ram_mib"] < (6000 if large else 3000):
        raise MediaError("insufficient_ram")
    if stats["disk_mib"] < 1024 + (pixels * frames * 4 // MIB):
        raise MediaError("insufficient_disk")


def input_args(path):
    # Force a container demuxer before parsing. Never pass playlists or user paths to FFmpeg.
    with path.open("rb") as stream:
        head = stream.read(16)
    if head[4:8] in (b"ftyp", b"moov", b"mdat", b"wide", b"free"):
        fmt = "mov"
    elif head.startswith(b"\x1aE\xdf\xa3"):
        fmt = "matroska"
    else:
        raise MediaError("invalid_video")
    return ["-protocol_whitelist", "file", "-f", fmt, "-i", str(path)]


async def probe(path, max_side=1080):
    data = await run(["ffprobe", "-v", "error", "-show_entries",
                      ("format=duration:stream=codec_name,codec_type,width,height,avg_frame_rate,"
                      "duration,start_time,nb_frames:stream_side_data=rotation"),
                      "-of", "json", *input_args(path)], timeout=25)
    try:
        info = json.loads(data)
        streams = info["streams"]
        video, = [s for s in streams if s["codec_type"] == "video"]
        audio = next((s for s in streams if s["codec_type"] == "audio"), None)
        if video["codec_name"] not in ("h264", "hevc", "vp8", "vp9", "av1", "prores", "mpeg4"):
            raise ValueError
        w, h = int(video["width"]), int(video["height"])
        if any(abs(s.get("rotation", 0)) == 90 for s in video.get("side_data_list", [])):
            w, h = h, w
        rate = Fraction(video["avg_frame_rate"])
        length = float(video.get("duration") or info["format"]["duration"])
        if (not 96 <= min(w, h) <= max_side or max(w, h) > (3840 if max_side > 1080 else 1920)
                or not 1 <= rate <= 60 or not 0.05 <= length <= 300):
            raise MediaError("video_limits")
        return {"width": w, "height": h, "rate": str(rate), "fps": float(rate), "duration": length,
                "count": int(video.get("nb_frames") or round(length * rate)),
                "audio": audio is not None, "audio_duration": float((audio or {}).get("duration", 0)),
                "offset": float((audio or {}).get("start_time", 0)) - float(video.get("start_time", 0))}
    except (ValueError, KeyError, TypeError, ZeroDivisionError, OverflowError) as exc:
        raise MediaError("invalid_video") from exc


def dimensions(info, resolution):
    width, height = info["width"], info["height"]
    scale = min(1, resolution / min(width, height)) if resolution else 1
    return tuple(round(n * scale / 2) * 2 for n in (width, height))


def clip(info, options):
    fps = info["fps"]
    start = round(options["start"] * fps)
    end = round(options["end"] * fps) if options["end"] is not None else info["count"]
    if start < 0 or end > info["count"] + 1 or start >= min(end, info["count"]):
        raise MediaError("invalid_range")
    return start, min(info["count"], end)


async def normalize_video(raw, output, max_side):
    info = await probe(raw, max_side)
    if shutil.disk_usage(output.parent).free < 3072 * MIB:
        raise MediaError("insufficient_disk")
    # Normalize the timeline once for both detection and inference, including rotated MOV.
    width, height = dimensions(info, 0)
    await run([*FFMPEG, *input_args(raw), "-map", "0:v:0", "-an", "-map_metadata", "-1",
               "-vf", f"fps={info['rate']},scale={width}:{height},setsar=1", "-pix_fmt", "yuv420p",
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "15", "-threads", "2",
               "-t", str(info["duration"]), "-fs", str(2048 * MIB), str(output)], timeout=900)
    normalized = await probe(output, max_side)
    if abs(normalized["duration"] - info["duration"]) > 1.1 / info["fps"]:
        raise MediaError("duration_mismatch")
    return {**normalized, "audio": info["audio"]}


async def finalize_video(swapped, original, output, info, start, end, resolution):
    width, height = dimensions(info, resolution)
    duration = (end - start) / info["fps"]
    label = ("drawtext=text='AI FACE SWAP':fontsize=h/32:fontcolor=white:box=1:"
             "boxcolor=black@0.8:boxborderw=4:x=w-tw-10:y=h-th-10")
    command = [*FFMPEG, *input_args(swapped)]
    if info["audio"]:
        command += ["-ss", str(start / info["fps"]), *input_args(original),
                    "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k",
                    "-af", "aresample=async=1:first_pts=0,apad"]
    else:
        command += ["-map", "0:v:0", "-an"]
    await run([*command, "-t", str(duration), "-map_metadata", "-1", "-map_chapters", "-1",
               "-vf", f"scale={width}:{height},setsar=1,{label}", "-r", info["rate"],
               "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "17", "-threads", "2",
               "-movflags", "+faststart", str(output)], timeout=1200)
    actual = await probe(output, 2160)
    if (actual["count"] != end - start or abs(info["fps"] - actual["fps"]) > 0.001
            or abs(actual["duration"] - duration) > 0.05
            or (actual["width"], actual["height"]) != (width, height)
            or actual["audio"] != info["audio"]
            or (info["audio"] and (abs(actual["audio_duration"] - duration) > 0.1
                                   or abs(actual["offset"]) > 0.08))):
        raise MediaError("av_validation_failed")
    return actual


async def detect(home, provider, target, sources, frame):
    output = await run([sys.executable, str(Path(__file__).with_name("hyperswap_faces.py").resolve()),
                        provider, str(target), str(frame), *map(str, sources)],
                       cwd=home / "facefusion", timeout=300)
    return json.loads(output.splitlines()[-1])


async def process(home, provider, work, inputs, options, update):
    sources = [inputs / uid / "image.png" for uid in options["sources"]]
    target_dir = inputs / options["target"]
    video = options["video"]
    target = target_dir / ("target.mp4" if video else "image.png")
    original = target_dir / "upload"
    info = None
    require_capacity(await resources(home, provider))
    if video:
        update("preparing")
        metadata = target_dir / "video.json"
        if not metadata.exists():
            info = await normalize_video(original, target, options["limit"])
            metadata.write_text(json.dumps(info))
        else:
            info = json.loads(metadata.read_text())
    if options["kind"] in ("detect", "legacy"):
        update("detecting")
        frame = min(info["count"] - 1, round(options["time"] * info["fps"])) if info else 0
        if info and options["time"] > info["duration"] + 0.05:
            raise MediaError("invalid_range")
        faces = await detect(home, provider, target, sources, frame)
        if options["kind"] == "detect":
            return {"faces": faces, "frame": frame, "media": info}
        if len(faces) != 1:
            raise MediaError("choose_target")
    boost = "512x512" if options["quality"] == "high" else "256x256"
    swapped = work / ("swapped.mp4" if video else "swapped.png")
    processors = ["face_swapper"] + (["face_enhancer"] if options["enhance"] else [])
    cmd = [sys.executable, "facefusion.py", "headless-run", "--source-paths", *map(str, sources),
           "--target-path", str(target), "--output-path", str(swapped), "--jobs-path", str(work / "jobs"),
           "--temp-path", str(work / "temp"), "--processors", *processors, "--face-swapper-model", MODEL,
           "--face-swapper-pixel-boost", boost, "--face-selector-mode", "reference",
           "--face-selector-order", "left-right", "--reference-face-distance", "0.25",
           "--reference-face-position", str(options["position"]), "--reference-frame-number", str(options["frame"]),
           "--face-mask-types", "box", "occlusion", "--face-enhancer-model", "gfpgan_1.4",
           "--face-enhancer-blend", "60", "--execution-providers", provider,
           "--video-memory-strategy", "strict", "--execution-thread-count", "1"]
    if info:
        start, end = clip(info, options)
        pixels = info["width"] * info["height"]
        require_capacity(await resources(home, provider), pixels, end - start, options["enhance"])
        cmd += ["--trim-frame-start", str(start), "--trim-frame-end", str(end),
                "--output-audio-volume", "0", "--face-tracker-score", "0.45",
                "--workflow-strategy", "disk", "--temp-frame-format", "png",
                "--output-video-encoder", "libx264", "--output-video-quality", "95"]
    else:
        require_capacity(await resources(home, provider), enhance=options["enhance"])
    update("analysing")
    await run(cmd, cwd=home / "facefusion", update=update, timeout=14400 if video else 600)
    if not swapped.is_file():
        raise MediaError("facefusion_rejected")
    update("verifying")
    result = work / ("result.mp4" if video else "result.png")
    if info:
        actual = await finalize_video(swapped, original, result, info, start, end, options["resolution"])
        return {"ai_modified": True, "media": actual}
    await asyncio.to_thread(label_image, swapped, result)
    return {"ai_modified": True}
