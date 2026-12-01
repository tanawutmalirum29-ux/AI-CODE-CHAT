import sys
from pathlib import Path

# ให้ pytest import โมดูลของ Bridge ได้เมื่อรันจากโฟลเดอร์ไหนก็ได้
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent / "test"))
