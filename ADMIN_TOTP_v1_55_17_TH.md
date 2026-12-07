# v1.55.17 — Google Authenticator + รหัสผ่านเดิม

แอดมินมีบัญชีเดียว ใช้รหัสผ่านเดิมร่วมกับ TOTP 6 หลัก (SHA-1, 30 วินาที) ไม่ใช้ Google OAuth และไม่ต้องกรอกชื่อผู้ใช้ใน Production ค่าชื่อผู้ใช้เดิมและ namespace ข้อมูลเดิมยังอยู่ ผู้ใช้ทั่วไปไม่ต้องเพิ่ม OTP

## ตั้งค่าครั้งแรกก่อน Deploy

1. เปิด Google Authenticator บนอุปกรณ์ของคุณ และตรวจว่าเวลาของอุปกรณ์ตั้งอัตโนมัติ
2. เปิด AWS CloudShell (หรือเครื่องส่วนตัวที่เชื่อถือได้) แล้วสร้างคีย์สุ่มด้วย `python3 -c "import base64,secrets; print(base64.b32encode(secrets.token_bytes(20)).decode())"` หรือใช้ `node scripts/generate-admin-totp.mjs` เมื่ออยู่ที่รากโปรเจกต์บนเครื่องส่วนตัว เก็บคีย์ที่ได้เป็นความลับ ไม่ใช้คีย์จากบัญชี Google เดิม ไม่ส่งคีย์ให้ผู้อื่นหรือใส่ใน ZIP/GitHub
3. ใน Google Authenticator กด + > ป้อนคีย์การตั้งค่า (Enter a setup key) > ชื่อ AI-CODE-CHAT > คีย์ที่สร้าง > ตามเวลา (Time based) > เพิ่ม หรือสแกน QR ตามวิธีด้านล่าง
4. AWS Elastic Beanstalk Region Sydney > ai-env > Configuration > Updates, monitoring, and logging > Edit > Runtime environment variables เพิ่ม `ADMIN_TOTP_SECRET` เป็นคีย์เดียวกับข้อ 3 แล้ว Apply รักษา `ADMIN_PASSWORD` (หรือ `APP_PASSWORD` เดิม), `ADMIN_USERNAME`, `SESSION_SECRET`, `DATA_KEY`, `DATA_DIR` และค่าที่เก็บข้อมูลเดิมทั้งหมด
5. Upload and deploy ZIP รุ่น v1.55.17 ที่มีไฟล์อยู่ที่ราก ZIP ตรวจว่า `/api/meta/version` แสดง 1.55.17
6. เปิด `/admin` กรอกรหัสผ่านเดิมและรหัส 6 หลักจากแถว AI-CODE-CHAT ในแอป หากรหัสเพิ่งใช้ไป ให้รอรหัสใหม่ ไม่ต้องกรอกชื่อผู้ใช้เมื่อระบบเปิด TOTP

## สแกน QR Code (ทางเลือก)

ใช้ CloudShell ในบัญชีของตนเองหรือเครื่องส่วนตัว ห้ามส่งคีย์หรือ QR ไปยังบริการสร้าง QR ออนไลน์ ห้ามถ่ายหน้าจอไปเผยแพร่

ติดตั้ง qrcode โดยไม่ใช้ --user เพราะ CloudShell อาจอยู่ใน virtualenv:

```bash
python3 -m pip install qrcode
```

หากตั้งคีย์ใน AWS ไว้แล้ว ใช้คีย์เดิม (ไม่ต้องสร้างใหม่) คำสั่งต่อไปนี้ตรวจรูปแบบก่อนสร้าง QR; กด Enter โดยไม่ใส่คีย์เฉพาะกรณีต้องการสร้างคีย์ใหม่:

```bash
python3 - <<'PY'
import base64, secrets, getpass, re
import qrcode
from urllib.parse import urlencode
key = getpass.getpass("Existing ADMIN_TOTP_SECRET (Enter = new): ").strip().upper()
if not key:
    key = base64.b32encode(secrets.token_bytes(20)).decode()
    print("New ADMIN_TOTP_SECRET:", key)
key = re.sub(r"\s+", "", key).rstrip("=")
if not re.fullmatch(r"[A-Z2-7]{26,128}", key):
    raise SystemExit("Invalid Base32 key; use the generated key, not the password or OTP.")
try:
    decoded = base64.b32decode(key + "=" * (-len(key) % 8))
    if len(decoded) < 16 or base64.b32encode(decoded).decode().rstrip("=") != key:
        raise ValueError("noncanonical key")
except ValueError:
    raise SystemExit("Invalid Base32 key.")
uri = "otpauth://totp/AI-CODE-CHAT:admin?" + urlencode({"secret": key, "issuer": "AI-CODE-CHAT", "algorithm": "SHA1", "digits": 6, "period": 30})
qr = qrcode.QRCode(border=4)
qr.add_data(uri)
qr.print_ascii(invert=True)
PY
```

Google Authenticator > + > สแกน QR Code (ไม่ใช่เมนูโอนบัญชี) ถ้าสแกนไม่ได้หรือแอปแจ้งว่าไม่สามารถสร้างรหัสสำหรับบัญชีนี้ ให้เลือกป้อนคีย์การตั้งค่าด้วยตนเอง ใช้คีย์ Base32 เดียวกับ AWS ไม่ใช่รหัส 6 หลักหรือรหัสผ่าน หากสร้างคีย์ใหม่ให้ตั้งค่าบน AWS ด้วยคีย์ใหม่ก่อนล็อกอิน อย่าเปลี่ยนคีย์หากใช้รหัสได้แล้ว

## ระบบความปลอดภัย

- Production บังคับ TOTP; ไม่มีคีย์หรือคีย์ผิดรูปแบบจะปฏิเสธแอดมินจนกว่าจะตั้งค่า ไม่ย้อนกลับไปใช้รหัสผ่านอย่างเดียว
- ล็อกอินทั้งหน้า Admin และ Coding รวมถึง API เก่าต้องผ่านตัวตรวจเดียวกัน; Session เก่าที่ไม่มี TOTP ใช้ไม่ได้หลังอัปเดต
- Session ยังมีอายุ 8 ชั่วโมง; คุกกี้ Secure เมื่อใช้ HTTPS; ป้องกัน CSRF และจำกัดความถี่การลองรหัส
- ยอมรับช่วงเวลาก่อน/หลังหนึ่งช่วงเพื่อเผื่อเวลาเครื่องต่างกัน และป้องกันการใช้รหัสซ้ำด้วยสถานะ counter ใน DATA_DIR (รองรับ SingleInstance, Node process เดียว)
- Development/test ที่ไม่ตั้งคีย์ยังรองรับล็อกอินแบบเดิมเพื่อทดสอบโค้ด ไม่ควรเปลี่ยน NODE_ENV ในระบบจริง
- หากสูญเสีย Authenticator ให้ผู้มีสิทธิ์จัดการ AWS สร้างคีย์ใหม่และแก้ ADMIN_TOTP_SECRET; Session เดิมจะหมดสิทธิ์ ห้ามเปลี่ยน DATA_KEY หรือ SESSION_SECRET เพื่อแก้ OTP
- HTTP เดิมยังทำงาน แต่ OTP ไม่ทดแทน TLS รหัสผ่าน รหัส OTP และ Session อาจถูกดักหรือขโมยได้ ควรใช้ HTTPS หรือจำกัดการเข้าถึงผ่านเครือข่ายส่วนตัวก่อนล็อกอินจริง
