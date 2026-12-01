"""ตรวจ Bearer token แบบ constant-time — ไม่ใส่ Key ลง Log/Error"""
from __future__ import annotations

import hashlib
import hmac

from errors import BridgeError


def verify_bearer(header: str | None, api_key: str) -> None:
    token = ""
    if header:
        scheme, _, rest = header.partition(" ")
        if scheme.lower() == "bearer":
            token = rest.strip()
    # เทียบ hash ความยาวคงที่ เพื่อไม่ให้เวลาตอบสนองบอกความยาว/เนื้อหาของ Key
    ok = hmac.compare_digest(hashlib.sha256(token.encode()).digest(), hashlib.sha256(api_key.encode()).digest())
    if not (ok and token):
        raise BridgeError(401, "invalid_api_key", "API Key ไม่ถูกต้องหรือไม่ได้ส่งมา", {"WWW-Authenticate": "Bearer"})
