"""Identical llama.cpp settings for the installer, private chat and every duo wake."""
import os
from pathlib import Path
import re


def context_size(value=None):
    value = str(value if value is not None else os.getenv("AICC_CONTEXT", "8192")).lower()
    if not re.fullmatch(r"[1-9][0-9]{0,6}k?", value):
        raise ValueError("Context ต้องเป็นจำนวนเต็ม เช่น 8192 หรือ 8K")
    size = int(value.rstrip("k")) * (1024 if value.endswith("k") else 1)
    if not 4096 <= size <= 1048576:
        raise ValueError("Context ต้องอยู่ในช่วง 4096–1048576 และไม่เกินขีดจำกัดของโมเดล")
    # b13005 pads each sequence to a 256-token KV boundary.
    return (size + 255) // 256 * 256


def next_context(current, tokens, policy, requested=None, tools=False):
    """Grow on demand, never shrink automatically or size KV to maximum VRAM."""
    if policy == "auto":
        reserve = 2048 if tools else 1024
        if type(requested) is int and requested > 0:
            reserve = min(reserve, requested)
        required = tokens + reserve + 16
        if required <= current:
            return current
        return next((n for n in (8192, 16384, 32768, 65536) if n >= required and n > current),
                    max(current, 65536))
    return context_size(policy) if policy else current


def llama_args(context):
    # Automatic fit can shrink offload *or* increase KV allocation to n_ctx_train.
    # Preserve IQ3_S, projector and LoRA. Fail startup if the requested configuration cannot fit.
    return ["--ctx-size", str(context_size(context)), "--fit", "off", "--n-gpu-layers", "all",
            "--flash-attn", "auto", "--batch-size", "1024", "--ubatch-size", "512",
            "--cache-type-k", "f16", "--cache-type-v", "f16", "--reasoning", "off", "--slots"]


def warm_server(root):
    """Installer handoff is private to this launch, port and full argv."""
    import json
    try:
        row = json.loads((Path(root) / "runpod/qwen4-prompt/warm.json").read_text())
        if not row["run"] or row["run"] != os.environ["AICC_RUN_ID"]:
            return None
        pid, command = int(row["pid"]), row["command"]
        proc = Path("/proc") / str(pid)
        if ((proc / "exe").resolve() == Path(command[0]).resolve() and
                (proc / "cmdline").read_bytes().split(b"\0")[:-1] == list(map(os.fsencode, command))
                and command[command.index("--port")+1] == os.environ["AICC_OLLAMA_PORT"]):
            return row
    except (KeyError, OSError, TypeError, ValueError, IndexError):
        pass
    return None


def check_context(size, runtime, meta):
    native = meta.get("n_ctx_train")
    if type(runtime) is not int or runtime != size or (native and size > int(native)):
        raise ValueError(f"Context requested={size}, active={runtime}, trained={native}")


def log_summary(path):
    # Return fixed fields only. Never forward arbitrary log lines, tensor names or request text.
    try:
        with Path(path).open("rb") as stream:
            text = stream.read(2 << 20).decode(errors="replace")
    except OSError:
        return {}
    summary = {}
    match = re.search(r"offloaded (\d+)/(\d+) layers to GPU", text)
    if match:
        summary.update(gpuLayers=int(match[1]), totalLayers=int(match[2]))
    effective = re.findall(r"flash_attn was auto, set to (enabled|disabled)", text)
    unused = re.findall(r"model has unused tensor ([\w.-]+) ", text)
    if unused:
        # b13005 skips nextn/MTP when speculative decoding is disabled. Other
        # tensors, including shared names in a last block, need manual review.
        summary["unusedMtp"] = sum(bool(re.search(r"(?:^|\.)(?:nextn|mtp)[_.]", name)) for name in unused)
        summary["unusedUnknown"] = len(unused) - summary["unusedMtp"]
    for field, regex in {
        "flashAttention": r"flash_attn\s*=\s*(on|off|enabled|disabled|auto)",
        "batch": r"n_batch\s*=\s*(\d+)", "microBatch": r"n_ubatch\s*=\s*(\d+)",
        "kvMiB": r"CUDA\d+ KV buffer size\s*=\s*([\d.]+) MiB",
        "cpuModelMiB": r"CPU(?:_Mapped)?\s+model buffer size\s*=\s*([\d.]+) MiB",
    }.items():
        values = re.findall(regex, text)
        if values:
            summary[field] = values[-1] if field == "flashAttention" else float(values[-1])
    if effective:
        summary["flashAttention"] = effective[-1]
    return summary


def trace_summary(path):
    """Only parse observed b13005 backend assignments in the optional test trace."""
    layers, experts, kernels = {}, {}, set()
    with Path(path).open(errors="replace") as log:
        for line in log:
            layer = re.search(r"load_tensors: layer\s+(\d+) assigned to device (\w+)", line)
            if layer:
                layers[int(layer[1])] = layer[2]
            node = re.search(r"node #\s*\d+\s+\(\s*(\w+)\s*\):\s*(\S*)\s+\([^)]*\)\s+\[\s*(\w+)", line)
            if node and node[1] in {"MUL_MAT_ID", "FLASH_ATTN", "MUL_MAT"}:
                kernels.add((node[1], node[3]))
                if node[1] == "MUL_MAT_ID":
                    block = re.search(r"(?:blk\.|-)(\d+)(?:\.|$)", node[2]) or re.search(r"blk\.(\d+)\.", line)
                    if block:
                        experts.setdefault(int(block[1]), set()).add(node[3])
    return {"layerDevices": layers, "expertMatmulDevices": {i:sorted(d) for i,d in experts.items()},
            "scheduledOps": sorted(kernels)}


if __name__ == "__main__":
    print(*llama_args(context_size()), sep="\n")
