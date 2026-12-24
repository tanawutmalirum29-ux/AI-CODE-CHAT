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


# Both pinned servers have one slot. Keep active prefix reuse and GPU KV,
# without serializing evicted prompts into a separate host-memory cache.
SINGLE_SLOT_CACHE = ("--kv-offload", "--cache-ram", "0", "--no-cache-idle-slots")


def llama_args(context):
    # Automatic fit can shrink offload *or* increase KV allocation to n_ctx_train.
    # Preserve IQ3_S, projector and LoRA. Fail startup if the requested configuration cannot fit.
    return ["--ctx-size", str(context_size(context)), "--fit", "off", "--n-gpu-layers", "all",
            # b13005 places INPUT tensors on CPU regardless of -ngl all.
            # Its lazy decision precedes overrides. Disable it explicitly,
            # then stream weights at load instead of faulting rows over FUSE.
            "--load-mode", "none", "--lazy-mode", "off",
            "--override-tensor", "^(per_layer_)?token_embd[.]weight$=CUDA0",
            "--flash-attn", "auto", "--batch-size", "1024", "--ubatch-size", "512",
            "--cache-type-k", "f16", "--cache-type-v", "f16", *SINGLE_SLOT_CACHE,
            "--reasoning", "off", "--slots"]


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


# Pinned Qwen4exp IQ3_S @ dbc6fe05b1d4f517c2a7f166f092b7ff91c844fd.
# GGUF v3 tensor directory: block_count=41, nextn_predict_layers=1.
# Match both the exact tensor and its byte count, never a name substring.
MTP_BLOCK = {
    f"blk.40.{name}.weight": size
    for size, names in {
        1114112: "attn_k attn_v ffn_down_shexp ffn_gate_shexp ffn_up_shexp",
        1024: "attn_k_norm attn_q_norm",
        8912896: "attn_output nextn.eh_proj",
        17825792: "attn_q",
        285212672: "ffn_down_exps ffn_gate_exps ffn_up_exps",
        2097152: "ffn_gate_inp indexer.q_proj",
        8192: "ffn_gate_inp_shexp nextn.enorm",
        2263040: "hc_attn_down_inject hc_ffn_down_inject",
        32768: "hc_attn_norm hc_ffn_norm nextn.hc_head_norm nextn.hnorm",
        2228224: "hc_attn_up hc_ffn_up nextn.hc_head_down nextn.hc_head_up",
        512: "indexer.k_norm indexer.q_norm",
        524288: "indexer.k_proj",
    }.items() for name in names.split()
}


def check_offload(summary, *, allow_unknown=False):
    """Fail on measured mismatch; missing diagnostics need not block a ready-only launch."""
    total, gpu = summary.get("totalLayers"), summary.get("gpuLayers")
    layers_known = isinstance(total, int) and total > 0 and isinstance(gpu, int)
    if layers_known and gpu != total or not layers_known and not allow_unknown:
        raise ValueError("ยืนยันการโหลดเลเยอร์มะลิลง GPU ครบไม่ได้")
    # Both input tables plus the pinned weights (excluding MTP, metadata)
    # total ~28,765 MiB. Leaving just token_embd on host gives ~28,250.
    cuda = summary.get("cudaModelMiB")
    if summary.get("pleLazy") or cuda is not None and cuda < 28500 or cuda is None and not allow_unknown:
        raise ValueError("ยืนยันการโหลดตาราง PLE และ token embedding ลง GPU ไม่ได้ ตรวจ CUDA0 model buffer และ lazy read ใน log")
    return layers_known and cuda is not None


def log_summary(path):
    # Return fixed fields only. Never forward arbitrary log lines, tensor names or request text.
    try:
        with Path(path).open("rb") as stream:
            limit = 2 << 20
            first = stream.read(limit)
            length = stream.seek(0, 2)
            if length > limit:
                stream.seek(max(limit, length-limit))
                first += b"\n" + stream.read(limit)
            text = first.decode(errors="replace")
    except OSError:
        return {}
    summary = {}
    match = re.search(r"offloaded (\d+)/(\d+) layers to GPU", text)
    if match:
        summary.update(gpuLayers=int(match[1]), totalLayers=int(match[2]))
    effective = re.findall(r"flash_attn was auto, set to (enabled|disabled)", text)
    unused = [line.split("model has unused tensor ", 1)[1] for line in text.splitlines()
              if "model has unused tensor " in line]
    if unused:
        matched = set()
        layout = all(re.search(pattern, text) for pattern in (
            r"\barch\s*=\s*qwen4exp\b", r"\bn_layer\s*=\s*40\b", r"\bn_layer_all\s*=\s*41\b"))
        if layout:
            for row in unused:
                item = re.match(r"([\w.-]+) \(size = (\d+) bytes\) -- ignoring", row)
                if item and MTP_BLOCK.get(item[1]) == int(item[2]):
                    matched.add(item[1])
        summary.update(unusedMtp=len(matched), unusedUnknown=len(unused)-len(matched))
    summary["pleLazy"] = bool(re.search(r"tensor per_layer_token_embd[.]weight .*lazy read enabled"
                                        r"|enabling prefetch for 'per_layer_token_embd[.]weight'", text))
    cuda = re.findall(r"\bCUDA0\s+model buffer size\s*=\s*([\d.]+) MiB", text)
    if cuda:
        summary["cudaModelMiB"] = round(sum(map(float, cuda)), 2)
    for field, regex in {
        "flashAttention": r"flash_attn\s*=\s*(on|off|enabled|disabled|auto)",
        "batch": r"n_batch\s*=\s*(\d+)", "microBatch": r"n_ubatch\s*=\s*(\d+)",
        "kvMiB": r"CUDA\d+ KV buffer size\s*=\s*([\d.]+) MiB",
        "cpuModelMiB": r"(?:CPU(?:_Mapped)?|CUDA_Host)\s+model buffer size\s*=\s*([\d.]+) MiB",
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
            if node and node[1] in {"MUL_MAT_ID", "FLASH_ATTN", "MUL_MAT", "GET_ROWS"}:
                kernels.add((node[1], node[3]))
                if node[1] == "MUL_MAT_ID":
                    block = re.search(r"(?:blk\.|-)(\d+)(?:\.|$)", node[2]) or re.search(r"blk\.(\d+)\.", line)
                    if block:
                        experts.setdefault(int(block[1]), set()).add(node[3])
    return {"layerDevices": layers, "expertMatmulDevices": {i:sorted(d) for i,d in experts.items()},
            "scheduledOps": sorted(kernels)}


if __name__ == "__main__":
    print(*llama_args(context_size()), sep="\n")
