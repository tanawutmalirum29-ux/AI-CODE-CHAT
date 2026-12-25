# ตั้งค่า FaceFusion Cloud GPU สำหรับ AI-CODE-CHAT v1.30.1

ระบบนี้แยกงานเป็น 2 ส่วน:

- **AI-CODE-CHAT** เป็นหน้าเว็บ Studio สำหรับเลือกใบหน้า/ไฟล์เป้าหมาย ส่งงาน และดูผลลัพธ์
- **FaceFusion Worker** เป็นบริการ Docker ที่ติดตั้ง FaceFusion และรัน `headless-run` ด้วย NVIDIA CUDA บนเครื่อง Cloud GPU

ไม่ต้องติดตั้ง FaceFusion หรือใช้ GPU ของ iPad/โทรศัพท์ แต่ต้องมี GPU Cloud Worker ที่เปิดใช้งานอยู่ก่อนส่งงาน

## 1. สร้าง API Key

สร้าง Secret แบบสุ่มยาวอย่างน้อย 32 ตัวอักษร ตัวอย่างบนเครื่องที่มี OpenSSL:

```bash
openssl rand -hex 32
```

เก็บค่านี้ไว้เป็นความลับ และใช้ค่าเดียวกันทั้งฝั่ง Worker กับ Provider ใน AI-CODE-CHAT

## 2. Build Worker เป็น Docker image

ต้องใช้เครื่อง build ที่มี Docker และเชื่อมอินเทอร์เน็ตได้:

```bash
cd facefusion-worker
docker build --build-arg FACEFUSION_VERSION=3.9.2 -t YOUR_DOCKER_REGISTRY/ai-code-chat-facefusion:3.9.2 .
```

แทน `YOUR_DOCKER_REGISTRY` ด้วย registry ที่คุณใช้ เช่น Docker Hub namespace ของคุณ จากนั้น push image:

```bash
docker push YOUR_DOCKER_REGISTRY/ai-code-chat-facefusion:3.9.2
```

Image นี้อิง FaceFusion รุ่น 3.9.2 และติดตั้ง CUDA 12 runtime สำหรับ Worker; ตรวจรุ่น FaceFusion ที่ใหม่กว่าก่อนอัปเกรด image เพื่อทดสอบความเข้ากันได้ของ CUDA และโมเดล

## 3. เปิด Worker บน Cloud GPU

สร้าง GPU instance / container จาก image ที่ push ไว้ โดยกำหนดค่าดังนี้:

| ค่า | กำหนด |
|---|---|
| GPU | NVIDIA GPU ที่รองรับ CUDA; FaceFusion ระบุ VRAM 8 GB เป็นขั้นต่ำ และ 12 GB ขึ้นไปเป็นระดับที่แนะนำ |
| Container port | `8080` |
| Start command | ใช้ CMD จาก Docker image ได้เลย |
| Environment | `FACEFUSION_API_KEY` = Secret ที่สร้างในข้อ 1 |
| Environment | `FACEFUSION_EXECUTION_PROVIDER=cuda` |
| Environment | `MAX_UPLOAD_MB=128` |
| Environment | `MAX_JOB_SECONDS=1200` |
| Persistent storage | แนะนำ mount เก็บ `/facefusion/.assets` และ `/facefusion/.caches` |

**เมื่อใช้ image นี้เป็น Runpod Pod** เลือก [Global, Network หรือดิสก์ Pod](../../runpod/IMAGE_QUICKSTART_TH.md) ตามการแนบจริง และให้ `/facefusion/.assets` อยู่บน container disk ไม่ต้อง mount ที่นั่น ตัว Worker ตรวจและเตรียมโมเดลที่เลือกเมื่อรับงานแรกของแต่ละรุ่น คงพอร์ต 8080 และ API เดิม ไฟล์ที่ใช้ร่วมกับ HyperSwap จะใช้ SHA-256 เดียวกัน คำขอแรกอาจใช้เวลานาน จึงควรตรวจ Worker log ก่อนส่งงานซ้ำ หากเปลี่ยนเวอร์ชันของ FaceFusion ต้องตรวจรายการโมเดลใน catalog และอัปเดต `STORE_REV` ใน Dockerfile ให้ตรงกัน คำแนะนำการ mount แบบเดิมในตารางใช้สำหรับเครื่องนอก Runpod

Cloud provider ต้องเปิด endpoint **HTTPS** ให้ Worker (เช่น HTTPS reverse proxy / HTTPS service URL) อย่าเปิด API นี้เป็น HTTP สาธารณะ เพราะ API Key ถูกส่งใน Header `x-api-key` และ AI-CODE-CHAT กำหนดให้ Base URL เป็น HTTPS โดยค่าเริ่มต้น

เมื่อ Worker พร้อม ให้ตรวจ health endpoint:

```text
https://YOUR-WORKER-HOST/health
```

ควรได้ JSON ที่มี `"ok": true` จากนั้นตรวจ API และรายการโมเดลผ่านหน้า AI-CODE-CHAT ได้ด้วยปุ่มโหลดโมเดล

## 4. เชื่อม Worker ใน AI-CODE-CHAT

1. เปิด AI-CODE-CHAT → `⚙ ตั้งค่า` → `ตั้งค่าเอง (ขั้นสูง)`
2. เลือกชนิด Provider: **FaceFusion Cloud GPU (Studio: สลับภาพ/วิดีโอ)**
3. ตั้งชื่อ เช่น `FaceFusion Cloud`
4. ใส่ **Base URL** เป็นรากของ HTTPS endpoint เช่น `https://YOUR-WORKER-HOST` (ไม่ต้องเติม `/v1`, `/v1/info` หรือ `/v1/swap`)
5. ใส่ API Key เดียวกับ `FACEFUSION_API_KEY` ในช่อง API Key (หรือใช้ env ของ AI-CODE-CHAT โดยเพิ่ม Worker hostname ใน `EXTRA_ALLOWED_HOSTS` ก่อน เพื่อไม่ให้ส่ง env key ไปยัง host ที่ไม่ได้อนุญาต)
6. กดบันทึก แล้วเปิด Studio → `สลับหน้า` → เลือก FaceFusion Cloud → `โหลดโมเดล`

ระบบจะเรียก `GET /v1/info` เพื่อดึงรายการโมเดล และส่งงานไป `POST /v1/swap` โดยอัตโนมัติ ไม่ต้องตั้ง URL เพิ่มอีก

## 5. ใช้งาน

- ช่อง ① ใบหน้าต้นทาง: ภาพ PNG/JPG/WebP
- ช่อง ② เป้าหมาย: ภาพ PNG/JPG/WebP หรือวิดีโอ MP4/WebM
- ไฟล์เป้าหมายสูงสุด 128 MB; ใบหน้าต้นทางและภาพเป้าหมายสูงสุด 12 MB ต่อภาพ
- เลือกโมเดล FaceFusion เช่น `hyperswap_1a_256` หรือ `inswapper_128`
- ติ๊กยืนยันว่ามีสิทธิ์ใช้ใบหน้า แล้วกด `สลับหน้า`
- สถานะงานและไฟล์ผลลัพธ์จะแสดงใน Feed ของ Studio

Worker ล็อกการ inference ให้ทำทีละงาน เพื่อป้องกันหลายงานโหลดโมเดลแย่ง VRAM GPU พร้อมกัน งานใช้เวลานานได้ถึง 20 นาทีตามค่าเริ่มต้น; งานแรกอาจช้ากว่าเพราะต้องดาวน์โหลดโมเดล ให้เก็บ `.assets` และ `.caches` เป็น persistent storage เพื่อไม่ต้องโหลดใหม่ทุกครั้ง

## 6. ทดสอบ Worker ด้วย Docker Compose (เครื่องที่มี NVIDIA GPU)

```bash
cd facefusion-worker
cp .env.example .env
```

แก้ `FACEFUSION_API_KEY` ใน `.env` ให้เป็น Secret จริง แล้วรัน:

```bash
docker compose up -d --build
```

ตรวจ:

```bash
curl http://localhost:8080/health
```

ตัวอย่างนี้ใช้สำหรับทดสอบบนเครื่องส่วนตัว/เครือข่ายที่เชื่อถือได้เท่านั้น หากจะให้ AI-CODE-CHAT ที่อยู่อินเทอร์เน็ตเรียกใช้ ต้องวาง HTTPS endpoint หน้า Worker ก่อน

## ข้อจำกัดและค่าใช้จ่าย

- Worker ต้องใช้ Cloud GPU ที่รองรับ NVIDIA CUDA; ค่า GPU คิดตามผู้ให้บริการและเวลาที่เปิด instance ไม่มีการคิดเงินจาก AI-CODE-CHAT โดยตรง
- ปิด/หยุด GPU instance เมื่อไม่ใช้งาน เพื่อลดค่าใช้จ่าย; การเก็บ persistent disk/cache อาจมีค่าใช้จ่ายแยก
- การประมวลผลวิดีโอขึ้นกับความยาว ความละเอียด FPS และ VRAM; ขนาดไฟล์อย่างเดียวไม่รับประกันเวลาประมวลผล
- รุ่นนี้เชื่อม `face_swapper` สำหรับสลับใบหน้าในภาพ/วิดีโอเท่านั้น; Processor อื่นของ FaceFusion เช่น `face_enhancer` และ `lip_syncer` ยังไม่ได้เปิดเป็นเครื่องมือแยกใน Studio
- ขนาด 128 MB เป็นเพดานของแอปและ Worker แต่ reverse proxy / Cloud provider อาจมีเพดาน request body หรือ timeout ต่ำกว่า ต้องปรับให้รองรับตามจริง
- Worker ใช้ GPU lock ทีละหนึ่งงานต่อ instance; หากต้องการหลายงานพร้อมกัน ให้เพิ่ม instance/worker หลายตัวและระบบกระจายคิวภายหลัง
- โค้ดทดสอบฝั่งแอปตรวจรูปแบบคำขอและการรับไฟล์ผลลัพธ์แล้ว แต่ยังไม่ได้ทดสอบ inference บน GPU Cloud จริง เพราะต้องมีบัญชี/instance และ endpoint ของผู้ใช้

## ความปลอดภัย

- ใช้เฉพาะใบหน้าที่คุณเป็นเจ้าของหรือได้รับความยินยอมอย่างชัดเจน และห้ามนำไปหลอกลวง ปลอมตัว แอบอ้าง หรือทำให้ผู้อื่นเสียหาย
- อย่า commit ไฟล์ `.env`, API Key หรือ URL ที่มี Secret ลง Git
- เปิด Worker ผ่าน HTTPS และใช้ Secret ที่เดายาก
- Worker เก็บไฟล์ระหว่างประมวลผลใน temporary directory และลบเมื่อส่งผลลัพธ์เสร็จ; cache โมเดลใน `.assets`/`.caches` ถูกเก็บไว้เพื่อ reuse
