"""ตรวจ/เตรียมภาพอัปโหลดและมาสก์ (Pillow) — ตรวจ magic bytes, จำกัดขนาด, ตัด metadata ด้วยการ re-encode เป็น PNG"""
from __future__ import annotations

import io
import re

from PIL import Image, ImageChops, ImageFilter, ImageOps

from errors import BridgeError
from settings import Settings

_SIZE_RE = re.compile(r"^(\d{2,5})\s*[xX×]\s*(\d{2,5})$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def sniff_format(data: bytes) -> str | None:
    if data[:8] == PNG_MAGIC:
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def parse_size(value, s: Settings, default: tuple[int, int] | None = (1024, 1024)) -> tuple[int, int] | None:
    """'WxH' (หารด้วย 8 ลงตัว) — คืน default เมื่อไม่ระบุหรือเป็น 'auto'"""
    if value is None or str(value).strip() == "" or str(value).strip().lower() == "auto":
        return default
    m = _SIZE_RE.match(str(value).strip())
    if not m:
        raise BridgeError(400, "invalid_size", "size ต้องอยู่ในรูป WxH เช่น 1024x1024")
    w, h = int(m.group(1)), int(m.group(2))
    if w % 8 or h % 8:
        raise BridgeError(400, "invalid_size", "ความกว้างและความสูงต้องหารด้วย 8 ลงตัว")
    if min(w, h) < s.min_side or max(w, h) > s.max_side or w * h > s.max_pixels:
        raise BridgeError(400, "size_out_of_range",
                          f"ขนาดภาพต้องอยู่ในช่วง {s.min_side}-{s.max_side} ต่อด้าน และไม่เกิน {s.max_pixels} พิกเซลรวม")
    return w, h


def auto_size(src: tuple[int, int], s: Settings, target_area: int = 1024 * 1024) -> tuple[int, int]:
    """ไม่ระบุ size ตอนแก้ภาพ → ใช้สัดส่วนของภาพต้นฉบับ ปรับให้ ≈1MP หารด้วย 8 ลงตัว และอยู่ในขีดจำกัด"""
    w0, h0 = src
    scale = (min(target_area, s.max_pixels) / float(w0 * h0)) ** 0.5
    scale = min(scale, s.max_side / max(w0, h0))
    w = max(s.min_side, int(round(w0 * scale / 8)) * 8)
    h = max(s.min_side, int(round(h0 * scale / 8)) * 8)
    while (w * h > s.max_pixels or max(w, h) > s.max_side) and min(w, h) > s.min_side:
        if w >= h: w -= 8
        else: h -= 8
    return w, h


def load_upload(data: bytes, s: Settings, what: str = "image") -> Image.Image:
    if not data:
        raise BridgeError(400, "empty_file", f"ไฟล์ {what} ว่างเปล่า")
    if len(data) > s.max_upload_bytes:
        raise BridgeError(413, "file_too_large", f"ไฟล์ {what} ใหญ่เกิน {s.max_upload_bytes // (1024 * 1024)} MB")
    if sniff_format(data) is None:
        raise BridgeError(400, "unsupported_image", f"ไฟล์ {what} ต้องเป็น PNG, JPEG หรือ WebP")
    # Enforce per-request dimensions before decoding. Other jobs share Pillow globals.
    try:
        img = Image.open(io.BytesIO(data))
        w, h = img.size
        if w < 1 or h < 1 or w * h > s.max_input_pixels:
            raise BridgeError(400, "image_too_large", f"ภาพ {what} มีความละเอียดสูงเกินกำหนด")
        img.load()
        return ImageOps.exif_transpose(img)
    except BridgeError:
        raise
    except Image.DecompressionBombError:
        raise BridgeError(400, "image_too_large", f"ภาพ {what} มีความละเอียดสูงเกินกำหนด")
    except Exception:
        raise BridgeError(400, "invalid_image", f"อ่านไฟล์ {what} ไม่ได้ (ไฟล์เสียหรือไม่รองรับ)")


def _to_png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _has_alpha(img: Image.Image) -> bool:
    return img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info)


def _flatten_rgb(img: Image.Image) -> Image.Image:
    """แปลงภาพเป็น RGB โดยวางพื้นหลังสีขาวใต้ส่วนโปร่งใส"""
    if _has_alpha(img):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.getchannel("A"))
        return bg
    return img.convert("RGB")


def _contain_on_canvas(img: Image.Image, size: tuple[int, int], *, fill) -> Image.Image:
    """ย่อ/ขยายแบบ contain และเติมขอบ ห้ามครอปภาพหรือ mask"""
    fitted = ImageOps.contain(img, size, method=Image.Resampling.LANCZOS)
    canvas = Image.new(img.mode, size, fill)
    x = (size[0] - fitted.width) // 2
    y = (size[1] - fitted.height) // 2
    if img.mode == "L":
        canvas.paste(fitted, (x, y))
    else:
        canvas.paste(fitted, (x, y))
    return canvas


def prepare_init_image(img: Image.Image, size: tuple[int, int]) -> bytes:
    """แปลงเป็น RGB แล้ว contain ลง canvas ที่กำหนด; ไม่ตัดส่วนภาพโดยอัตโนมัติ"""
    rgb = _flatten_rgb(img)
    return _to_png(_contain_on_canvas(rgb, size, fill=(255, 255, 255)))


def normalize_mask(mask: Image.Image, image_size: tuple[int, int], blur: float = 0) -> Image.Image:
    """แปลง mask เป็น L ที่พิกัดเดียวกับภาพต้นฉบับ: ขาว=แก้, ดำ=คงเดิม"""
    gray = mask.convert("L")
    if _has_alpha(mask):
        alpha = mask.convert("RGBA").getchannel("A")
        if alpha.getextrema()[0] < 255:
            # รองรับทั้ง mask โปร่งใส=แก้ และพิกเซลสีขาว=แก้ ในไฟล์ RGBA เดียวกัน
            # สีดำทึบจึงยังเป็นคงเดิม; ค่า alpha/luminance ระหว่างกลางเป็น feather ได้
            gray = ImageChops.lighter(gray, ImageOps.invert(alpha))
    if gray.size != image_size:
        mask_ratio = gray.width / gray.height
        image_ratio = image_size[0] / image_size[1]
        if abs(mask_ratio / image_ratio - 1.0) > 0.01:
            raise BridgeError(400, "mask_aspect_mismatch",
                              "Mask ต้องมีสัดส่วนเดียวกับภาพต้นฉบับ (ปรับขนาดได้ แต่ห้ามยืดคนละสัดส่วน)")
        gray = gray.resize(image_size, Image.Resampling.BILINEAR)
    if blur > 0:
        gray = gray.filter(ImageFilter.GaussianBlur(blur))
    if gray.getextrema()[1] == 0:
        raise BridgeError(400, "empty_mask", "มาสก์ไม่มีพื้นที่ที่จะแก้ (โปร่งใสทั้งภาพ/ดำทั้งภาพ ตามชนิดมาสก์)")
    return gray


def prepare_mask(mask: Image.Image, image_size: tuple[int, int], size: tuple[int, int], blur: float) -> bytes:
    """คืน PNG ขาว-ดำ: ขาว = ส่วนที่แก้, ดำ = คงเดิม
    มาสก์โปร่งใสใช้ alpha กลับด้าน (โปร่งใส = แก้); มาสก์ทึบใช้ค่าขาวดำ
    ใช้ contain/pad แบบเดียวกับภาพตั้งต้น จึงไม่ครอปหรือทำให้พิกัดเลื่อน
    """
    gray = normalize_mask(mask, image_size)
    gray = _contain_on_canvas(gray, size, fill=0)
    if blur > 0:
        gray = gray.filter(ImageFilter.GaussianBlur(blur))
    return _to_png(gray.convert("RGB"))


def composite_inpaint(output: bytes, original: Image.Image, mask_image: Image.Image, blur: float = 0) -> bytes:
    """คอมโพสิตผลที่สร้างเฉพาะใน mask; นอก mask คงพิกเซลต้นฉบับทุกพิกเซล"""
    try:
        generated = Image.open(io.BytesIO(output)).convert("RGB")
        original_rgb = _flatten_rgb(original)
        mask = normalize_mask(mask_image, original_rgb.size, blur)
    except BridgeError:
        raise
    except Exception as exc:
        raise BridgeError(502, "invalid_comfy_image", "อ่านผลลัพธ์ภาพหรือมาสก์จาก ComfyUI ไม่ได้") from exc
    if generated.size != original_rgb.size:
        # prepare_init_image/prepare_mask ใช้ contain + เติมขอบตรงกลางแบบเดียวกัน
        # ย้อนตัด padding ด้วย geometry เดิมก่อน resize กลับสู่พิกัดภาพต้นฉบับ
        # เพื่อไม่ให้ mask และรายละเอียดภาพคลาดเมื่ออัตราส่วนปลายทางต่างจากต้นฉบับ
        fitted = ImageOps.contain(original_rgb, generated.size, method=Image.Resampling.LANCZOS)
        left = (generated.width - fitted.width) // 2
        top = (generated.height - fitted.height) // 2
        generated = generated.crop((left, top, left + fitted.width, top + fitted.height))
        generated = generated.resize(original_rgb.size, Image.Resampling.LANCZOS)
    # Image.composite เลือก generated เมื่อ mask=255 และ original เมื่อ mask=0.
    return _to_png(Image.composite(generated, original_rgb, mask))
