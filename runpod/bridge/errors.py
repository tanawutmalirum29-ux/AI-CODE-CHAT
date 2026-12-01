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
