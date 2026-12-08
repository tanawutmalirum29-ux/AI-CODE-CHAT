"""ข้อผิดพลาดของ Bridge — แปลงเป็น JSON แบบ OpenAI: {"error": {"message", "type", "code"}}"""
from __future__ import annotations


class BridgeError(Exception):
    def __init__(self, status: int, code: str, message: str, headers: dict[str, str] | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}
        self.diagnostic_message = ""

    def to_body(self) -> dict:
        kind = "invalid_request_error" if 400 <= self.status < 500 else "server_error"
        return {"error": {"message": self.message, "type": kind, "code": self.code}}


def execution_error(detail: dict) -> BridgeError:
    """Classify local executor errors without exposing prompts, paths or secrets."""
    text = (str(detail.get("exception_type", "")) + " " + str(detail.get("exception_message", ""))).lower()
    kinds = (
        (("cuda out of memory", "cuda error: out of memory", "torch.cuda.outofmemoryerror"), "cuda_oom", "หน่วยความจำ GPU ไม่พอ; ลองโปรไฟล์ offload ที่ประหยัด VRAM และตรวจ RAM ที่เหลือ"),
        (("defaultcpuallocator", "cannot allocate memory", "memoryerror", "out of memory"), "system_ram_oom", "RAM ระบบไม่พอสำหรับโมเดลและ offload; ปิดโปรแกรมอื่นหรือเพิ่ม RAM"),
        (("no kernel image", "unsupported gpu architecture", "invalid device function"), "unsupported_gpu_architecture", "CUDA/PyTorch ไม่รองรับสถาปัตยกรรม GPU นี้"),
        (("not implemented for", "unsupported dtype", "unsupported data type"), "unsupported_data_type", "GPU หรือ PyTorch ไม่รองรับชนิดข้อมูลของโมเดลนี้"),
        (("no space left on device", "disk full"), "disk_full", "พื้นที่จัดเก็บเต็ม"),
        (("filenotfounderror", "no such file", "checkpoint not found"), "missing_model", "ไม่พบไฟล์โมเดลที่กำหนด"),
        (("safetensorerror", "error while deserializing", "size mismatch", "error(s) in loading"), "model_loading_failed", "โหลดน้ำหนักโมเดลไม่สำเร็จ; ตรวจความสมบูรณ์และชนิดของไฟล์"),
        (("class_type", "node type", "missing node"), "missing_node", "ไม่พบ ComfyUI node ที่ workflow ต้องใช้"),
    )
    for needles, code, message in kinds:
        if any(value in text for value in needles):
            return BridgeError(507 if code in ("cuda_oom", "system_ram_oom", "disk_full") else 502, code, message)
    return BridgeError(502, "generation_failed", "ComfyUI สร้างภาพไม่สำเร็จ (ดู Diagnostics)")
