# คู่มือวินิจฉัยระบบ AI-CODE-CHAT (Diagnostics Export)

เวอร์ชันที่เริ่มเพิ่มฟีเจอร์นี้: **1.33.0**  
ระบบนี้รวบรวมข้อมูลที่อนุญาตจาก AWS Web App และ RunPod ให้เป็นรายงาน Markdown/JSON สำหรับแนบให้ผู้ช่วยตรวจปัญหา ผู้ช่วยในแชตไม่ได้เชื่อมต่อเข้า AWS หรือ Pod ของคุณโดยตรง คุณต้องกดสร้างรายงานและแนบไฟล์ด้วยตนเอง

## 1. เปิดแผงวินิจฉัย

1. เปิด AI-CODE-CHAT และเข้าสู่ระบบด้วย GitHub ตามระบบเดิม
2. เปิด **ตั้งค่า → วินิจฉัยระบบ**
3. อ่านคำอธิบายตัวเลือกข้อมูลส่วนตัวก่อนกดสร้างรายงาน
4. กด **สร้างรายงาน** เพื่อรวบรวมสถานะ หรือกด **ทดสอบระบบ** แยกต่างหากเมื่อต้องการยิงคำขอทดสอบไปยัง RunPod
5. อ่าน Preview/ผลสีเขียว เหลือง แดง แล้วเลือกคัดลอก Markdown หรือดาวน์โหลด `.md` / `.json`
6. เปิดไฟล์ตรวจอีกครั้งก่อนแนบหรือแชร์ทุกครั้ง

ปุ่มทั้งสองไม่ทำงานอัตโนมัติเมื่อเปิดหน้าเว็บ การทดสอบ Coding/Image จะเกิดเมื่อผู้ใช้กดปุ่ม **ทดสอบระบบ** เท่านั้น

## 2. ข้อมูลที่ส่งออก

### AWS Web App

- ชื่อแอป, เวอร์ชัน, Build ID, Node.js, platform/architecture, uptime, เวลาเริ่ม Server และความต่างเวลาระหว่าง UI กับ Server
- สถานะ ENV เป็น `true/false` ว่าตั้งค่าแล้วหรือไม่ ไม่ส่งค่า ENV จริง
- Provider เฉพาะชื่อ, type, hostname (ไม่มี URL path/query), model, จำนวนโมเดลที่โหลดได้ และ `hasKey`
- ผล probe Provider: HTTP status, เวลาตอบกลับ, error code และจำนวนโมเดลที่อ่านได้เมื่อ API ตอบรูปแบบที่รองรับ
- งาน Studio ล่าสุดไม่เกิน 30 งาน: ชนิด, Provider, Model, aspect/size, steps/CFG/seed/denoise, status, error และเวลา
- วงแหวน Error ฝั่ง Server สูงสุด 200 รายการ และ Browser สูงสุด 50 รายการที่ถูกส่งออก
- ข้อมูลอุปกรณ์: User-Agent, ขนาดหน้าจอ, device pixel ratio, color scheme และ boolean การรองรับ API ที่จำเป็น

### RunPod Image Bridge (พอร์ต HTTP ที่ตัวติดตั้งเลือก)

`GET /v1/diagnostics` ต้องส่ง `Authorization: Bearer IMAGE_API_KEY` ผ่าน HTTPS RunPod Proxy โดย Bridge ไม่เปิด ComfyUI port สู่ภายนอก

รายงานเวอร์ชัน Python/FastAPI/Pillow/ComfyUI commit, GPU/Driver/VRAM จาก `nvidia-smi`, พื้นที่ `/workspace`, ขนาดโฟลเดอร์ models, ComfyUI system stats, รายชื่อ checkpoint ที่ ComfyUI เห็น, สถานะ Node ที่ workflow ต้องใช้, model config metadata, queue/timeout/limit, timing งานภาพล่าสุด และ tail log ไม่เกิน 200 บรรทัดต่อไฟล์ เมื่อ ComfyUI ตอบข้อผิดพลาด จะเก็บเฉพาะชื่อ Node/Exception และข้อความ error ที่ผ่าน redactor; ไม่เก็บ current inputs, prompt, traceback หรือ payload ของ workflow

Node ที่ตรวจมี `CheckpointLoaderSimple`, `CLIPSetLastLayer`, `CLIPTextEncode`, `EmptyLatentImage`, `LoadImage`, `LoadImageMask`, `SetLatentNoiseMask`, `VAEEncode`, `KSampler`, `VAEDecode`, `PreviewImage`

Raw ComfyUI ยังคง bind ที่ `127.0.0.1:8188` เท่านั้น ห้ามเปิดพอร์ตนี้สู่ RunPod Proxy

## 3. Self-test

Self-test ไม่รันเอง ต้องกดปุ่มด้วยตนเอง:

- **Coding:** เรียก `chat/completions`, `max_tokens` ไม่เกิน 16 และบังคับ tool call ของฟังก์ชันทดสอบหนึ่งตัว
- **Image:** ตรวจรายการโมเดลก่อน หากไม่มีโมเดล enabled ให้รายงาน “ไม่มีโมเดลที่เปิดใช้งาน” หากมีจะสร้างภาพทดสอบรูปทรงสี่เหลี่ยมสีน้ำเงินบนพื้นขาว ขนาด 512×512, 2 steps, 1 ภาพ
- **Proxy latency:** วัดเวลาจาก AWS Server ผ่าน RunPod HTTPS Proxy และแจ้งเตือนเมื่อใช้เวลาใกล้ 100 วินาที (เกณฑ์เตือนเริ่มที่ 80 วินาที)

การทดสอบ Image อาจมีค่าใช้จ่าย GPU/Pod ตามเวลาที่บริการทำงานจริง กดเฉพาะเมื่อพร้อมทดสอบ

## 4. ข้อมูลที่ไม่ส่งออกโดยค่าเริ่มต้น

- API Key, Token, Secret และค่า `.env` — รายงาน ENV เพียงสถานะตั้งแล้ว/ไม่ได้ตั้ง
- URL query string, รหัสผ่านใน URL, Authorization value, token pattern ที่รู้จัก
- เนื้อหาแชต, ประวัติแชต, เนื้อหาไฟล์หรือ source code ของโปรเจกต์
- พิกเซลภาพและพิกเซลมาสก์ทุกกรณี
- Studio prompt และ negative prompt เว้นแต่เปิด checkbox **รวมพรอมต์ Studio**
- ข้อมูล metadata ของไฟล์อ้างอิง/มาสก์ เว้นแต่เปิด checkbox **รวมข้อมูลอ้างอิงภาพ/มาสก์**; ตัวเลือกนี้รวมเพียง ID/MIME/ขนาด/สถานะ ไม่รวมไฟล์ภาพ

มี allow-list ของ field ก่อนสร้างรายงาน และ redactor อีกชั้นสำหรับข้อความ, log, error, Browser diagnostics และข้อมูล RunPod ที่รับเข้ามา แต่ redaction ไม่สามารถรับประกันได้ 100% จึงต้องตรวจรายงานด้วยตนเองก่อนแชร์

## 5. ขนาดและการเก็บข้อมูล

- ขนาดรายงานเป้าหมายต่ำกว่า 1 MB หากเกินจะตัด Browser/Server errors, Studio jobs และท้าย log พร้อมระบุใน `truncated`
- Server, Bridge และ Gateway เก็บ diagnostics ring buffer ใน RAM เท่านั้น ไม่เขียนไฟล์รายงานหรือ secret ลงดิสก์
- Log ที่อ่านมาเพื่อรายงานเป็น tail ล่าสุดไม่เกิน 200 บรรทัด/ไฟล์ และผ่าน redactor
- `/api/diagnostics/report` และ `/api/diagnostics/self-test` อยู่หลัง GitHub Login เดิมและมี rate limit
- Bridge/Gateway diagnostics ต้องมี Bearer Key ของบริการตามเดิม
- คำขอจาก AWS ไป RunPod ใช้ HTTP caller ที่ผ่าน `assertPublic`, บังคับ `redirect: error` และ timeout

## 6. Route และ Authentication

| ฝั่ง | Method / Path | Authentication |
|---|---|---|
| AWS | `POST /api/diagnostics/report` | GitHub session + rate limit |
| AWS | `POST /api/diagnostics/self-test` | GitHub session + rate limit |
| Bridge | `GET /v1/diagnostics` | `Bearer IMAGE_API_KEY` |

## 7. การใช้งานรายงานเพื่อขอความช่วยเหลือ

แนบ `.md` หรือ `.json` พร้อมอธิบายอาการที่พบ เช่น Provider เชื่อมต่อไม่ได้, ComfyUI node หาย, checkpoint ไม่พบ, VRAM ต่ำ หรือคำขอใกล้ timeout อย่าแนบไฟล์ `.env`, API Key, checkpoint หรือข้อมูลส่วนตัวอื่น

**ข้อจำกัด:** Diagnostics เป็นการเก็บสถานะ/ทดสอบ API เท่านั้น ไม่ได้ยืนยันว่าการประมวลผล GPU จริงจะผ่านทุก workflow และไม่ทดแทนการทดสอบบน Pod จริง
