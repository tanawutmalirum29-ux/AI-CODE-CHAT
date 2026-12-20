# AI Code Chat

แชตและทำงานกับโค้ดใน GitHub พร้อม Studio สำหรับสร้างภาพ แก้ภาพ และวิดีโอ เว็บกับ GPU รันแยกเครื่องกันได้

## จับคู่ RunPod ด้วย QR

1. ใน RunPod เปิด **HTTP Port** ของบริการที่ติดตั้ง เช่น 8001 สำหรับ Studio หรือชุดภาพพร้อมแชท และ 8000 สำหรับแชทเดี่ยว ใช้พอร์ตอื่นได้ตามที่ตัวติดตั้งนั้นรองรับ
2. รันคำสั่งติดตั้งด้านล่าง เมื่อผ่านการตรวจ เปิด File Browser ของ Pod หรือ JupyterLab แล้วเปิดภาพ `/workspace/RunPod-8001.png` เปลี่ยนเลขท้ายไฟล์ตามพอร์ตจริง Terminal แสดงพาธไฟล์ พร้อม URL และ API Key สำหรับวิธีกรอกเอง
3. ล็อกอินแอดมิน เปิด **การเชื่อมต่อ** หรือ **GPU และ RunPod** หรือหน้าเลือกแชทใน **Media Studio** กด **สแกน QR RunPod** แล้วส่องภาพผ่านกล้องในเว็บ หากใช้เครื่องเดียวกันให้เลือกภาพ PNG ได้เลย ระบบตรวจพอร์ต คีย์ และรายชื่อโมเดลก่อนบันทึก ใช้ HTTPS เพื่อเปิดกล้อง

QR มีสิทธิ์แลกคีย์ได้ครั้งเดียวภายใน 10 นาที เก็บภาพเป็นความลับ ใช้ภาพของตนเองเท่านั้น เว็บอ่านภาพบนอุปกรณ์และส่งเพียงรหัสจับคู่ให้เซิร์ฟเวอร์แอดมิน หลังจับคู่ Pod จะลบภาพกับข้อมูลการแลกคีย์ หากหมดอายุหรือสแกนพลาด ให้รัน `bash /workspace/runpod/new-qr-8001.sh` (เปลี่ยนพอร์ตตามจริง) รหัสก่อนหน้าจะใช้ไม่ได้ทันที คีย์บริการเดิมยังคงเดิม หากคีย์รั่วต้องเปลี่ยนคีย์บริการด้วย

แชทเดี่ยวใช้ Gateway ที่ต้องมี Bearer key และเปิดเฉพาะรายการโมเดลกับ Chat Completions บนพอร์ตที่เลือก Ollama รับการเชื่อมต่อภายในเครื่องเท่านั้น ชุดภาพพร้อมแชทใช้ QR เดียวที่ 8001 ไม่ต้องเปิด 8000 เพิ่ม เว็บเลือกโมเดลแชทที่จับคู่และจำ GPU สำหรับ Studio ส่วนตัวในเบราว์เซอร์นี้ โดยไม่เปลี่ยนการเปิดสิทธิ์สาธารณะ

Pod รุ่นเก่าที่ไม่มีระบบจับคู่ต้องอัปเดตตัวติดตั้งก่อน อ่านข้อควรระวังเรื่องการหยุดงานเดิมด้านล่าง การทดสอบ QR ใช้ `node scripts/check-pod-qr.mjs` กับ PNG จริง กล้องจำลอง และ API ทดสอบในเครื่องตามขั้นตอน CI การเชื่อมผ่าน RunPod Proxy จริงยังต้องตรวจบน Pod

## ติดตั้ง AI เจนภาพ + Qwen3-VL-8B พร้อมกันใน Pod เดียว

**คำสั่งเดียว — ลิงก์เดียว — API Key เดียว (HTTP 8001)**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install-image-and-vl.sh | bash
```

เลือก RunPod PyTorch, Python 3.11–3.12, แนะนำ GPU VRAM 48 GB ขึ้นไปและ Network Volume อย่างน้อย 100 GB ที่ `/workspace` (ขึ้นกับโมเดลเดิมและพื้นที่จริง) เปิด HTTP port 8001 เท่านั้น

- หยุดบริการ AI เดิม คืนพอร์ต 8000, 8001, 8188 และยกเลิกงานภาพ/วิดีโอค้างใน journal มาตรฐานก่อนติดตั้ง โดยไม่ลบ checkpoint หรือผลลัพธ์ที่เสร็จแล้ว
- เปิด ComfyUI และ Qwen3-VL-8B Instruct Abliterated ร่วมกัน โดย Ollama อยู่ภายในที่ 127.0.0.1:8000
- ใช้ URL `https://<POD_ID>-8001.proxy.runpod.net/v1` และ API Key ที่ Terminal แสดงสำหรับทั้งสองโมเดล
- `GET /v1/models` แสดงโมเดลภาพและ `wut-friend`; `POST /v1/chat/completions` รองรับข้อความและภาพแบบ data URL ส่วน API เจนภาพใช้เส้นทางเดิม
- แบ่ง GPU ด้วยคิวร่วมทีละงานและพยายามคืนหน่วยความจำเมื่อสลับโมเดล ไม่รับประกันว่าประมวลผล GPU ทั้งสองพร้อมกันได้
- ใช้กับ Pod ส่วนตัวเท่านั้น เพราะงานเดิมจะถูกยกเลิกโดยไม่ถามยืนยัน หากมีบริการระบบหรือ GPU PID ที่เข้าถึงไม่ได้จะรายงานข้อผิดพลาด

สถานะ: เพิ่มชุดติดตั้งและ Bridge แล้ว ยังไม่ได้ทดสอบ GPU จริงหรือยืนยันว่าหน้าเว็บแสดงและใช้งานโมเดลทั้งสองอัตโนมัติ

## เริ่มใช้ภาพบน RunPod

เลือก **RunPod PyTorch** ที่มี Python 3.11 หรือ 3.12 และ CUDA ใช้ GPU NVIDIA Ampere ขึ้นไปที่มี VRAM ระดับ **16 GB** ขึ้นไป แนะนำ 24 GB ขึ้นไปกับ RAM 48 GB ต่อ **Network Volume 60 GB ขึ้นไป** ที่ `/workspace` และเปิด **HTTP 8001** เท่านั้นสำหรับ Bridge

วางบรรทัดนี้ใน Terminal ของ Pod ใช้ซ้ำได้ทั้งเครื่องใหม่และเครื่องเดิม

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash
```

คำสั่งดึงโค้ด ติดตั้ง ComfyUI และ Bridge ดาวน์โหลด Qwen Rapid AIO v23 และตรวจ SHA-256 ให้อัตโนมัติ โดยไม่ดาวน์โหลด Wan

1. ใน **Studio → ตั้งค่าโมเดล → เชื่อม GPU** ใส่ Pod ID เพื่อดูความคืบหน้า
2. รอ Terminal ตรวจบริการและ RunPod Proxy ผ่าน แล้วคัดลอก API Key ลงช่อง Key กด **ทดสอบ / รีเฟรชโมเดล**
3. เลือกโหมดภาพ พิมพ์คำสั่งเพื่อสร้างภาพ หรือแนบภาพต้นฉบับหนึ่งภาพพร้อมบอกสิ่งที่ต้องการแก้ไข

อ่าน [คู่มือ RunPod ภาษาไทย](runpod/IMAGE_QUICKSTART_TH.md) สำหรับพื้นที่จริง การเปลี่ยน Pod การกู้คืน และวิธีตรวจผล

## เริ่มใช้ AI เขียนเนื้อเรื่องบน RunPod (Abliterated / Uncensored)

เลือกติดตั้งเพียงหนึ่งตัวตาม GPU ใช้ RunPod PyTorch และ Network Volume ที่ /workspace โมเดล 14B และ 32B เป็น GGUF Q4_K_M ผ่าน Ollama

**โหมดครอง Pod สำหรับ AI สนทนาทั้ง 3 รุ่น:** ใช้เฉพาะ Pod ส่วนตัวที่ยอมให้หยุดงานเดิมได้ คำสั่งล่าสุดจะหยุด Ollama, ComfyUI, Image Bridge และโปรเซสที่ครองพอร์ต 8000/8001 หรือพอร์ตที่เลือก รวมถึงโปรเซส GPU ที่ตรวจสอบได้ว่าอยู่ใน Pod โดยไม่ถามยืนยัน เริ่มด้วย SIGTERM และบังคับ SIGKILL หากไม่ยอมหยุด งานเจนภาพและแชทที่กำลังรันอาจถูกตัดกลางทาง ไม่ลบโมเดล ผลงาน หรือคิวงานที่บันทึกบน Volume; สถานะงานค้างถาวรยังต้องตรวจสอบแยกต่างหาก หากพบ PID ที่เข้าถึงไม่ได้หรือบริการเปิดซ้ำไม่สิ้นสุด จะรายงานข้อผิดพลาดแทนการฆ่า PID ของระบบหรือเครื่องอื่น ทุกชุดใช้ [ตัวจัดการร่วม](runpod/chat-takeover.py) และล็อก bootstrap ร่วมกันเพื่อกันการติดตั้งชนกัน.

### Qwen3-32B Abliterated — เน้นคุณภาพบทและกำกับฉาก

แนะนำ VRAM 48 GB

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/qwen3-32b-abliterated.sh | bash
```

### Qwen3-14B Abliterated — เน้นประหยัดและรวดเร็ว

แนะนำ VRAM 16–24 GB

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/qwen3-14b-abliterated.sh | bash
```

คำสั่งติดตั้ง Ollama ดาวน์โหลดและเก็บโมเดลใน `/workspace/runpod/story/models` เปิด API และทดสอบการตอบกลับก่อนแจ้ง MODEL READY ทั้งสองตัวใช้พอร์ต 8000 แบบสลับกัน และเคลียร์บริการที่ครองพอร์ต 8000/8001 ก่อนเปิดตัวใหม่

แชทเดี่ยวเชื่อมผ่าน `https://<POD_ID>-8000.proxy.runpod.net/v1` ด้วย QR หรือ API Key เปลี่ยนพอร์ตได้ด้วย `STORY_PORT=9213 bash` ที่ท้ายคำสั่งและเปิดพอร์ต HTTP ให้ตรงกัน

สถานะ: เพิ่มระบบเคลียร์ Pod ร่วมแล้ว ยังไม่ได้ยืนยันการดาวน์โหลด checkpoint และทดสอบบน RunPod GPU จริงหรือการเชื่อมต่อหน้าเว็บ

## เริ่มใช้ AI เพื่อนสนิทและวิเคราะห์ภาพบน RunPod

### Qwen3-VL-8B Instruct Abliterated

แนะนำ GPU VRAM 24 GB, RunPod PyTorch, Ollama รุ่นที่รองรับ Qwen3-VL และ Network Volume ที่ `/workspace`

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/qwen3-vl-8b-abliterated.sh | bash
```

สคริปต์ติดตั้ง Ollama หากยังไม่มี ดาวน์โหลดโมเดล สร้างบุคลิกเพื่อนภาษาไทยชื่อ `wut-friend` ตั้ง Context 16,384 tokens และ temperature 0.8 ตรวจความสามารถ Vision และส่งคำขอทดสอบข้อความและภาพ โดยต้องตรวจความถูกต้องของคำตอบเอง

- โมเดลเก็บที่ `/workspace/runpod/vision-friend/models` ไม่ลบโมเดลเนื้อเรื่องเดิม
- เชื่อม `wut-friend` ด้วย QR หรือ API Key ที่ `https://<POD_ID>-8000.proxy.runpod.net/v1`
- ใช้ระบบเคลียร์ Pod ร่วมกับ 14B/32B อัตโนมัติ หากต้องการเปลี่ยนพอร์ต API ให้ใช้ `VISION_PORT=8002 bash` แทน `bash` ท้ายคำสั่งติดตั้ง (ยังเคลียร์พอร์ต 8000/8001 เช่นเดิม)
- รองรับข้อความและภาพที่ระดับโมเดล ไม่ใช่ระบบสร้างภาพหรือสนทนาด้วยเสียง

สถานะ: เพิ่มสคริปต์ใน GitHub แล้ว ยังไม่ได้ทดสอบบน RunPod GPU จริงหรือยืนยันการแนบภาพจากหน้าเว็บ

## สลับใบหน้า AI ด้วย HyperSwap 1a

หน้าแอดมิน `/admin/face-swap` ใช้ RunPod หรือ HyperSwap API บน Sites ส่วนตัวสำหรับภาพนิ่งและวิดีโอ ต้องใช้สื่อที่ได้รับอนุญาตจากทุกคน ห้ามใช้แอบอ้าง หลอกลวง หรือสร้างสื่อทางเพศโดยไม่ได้รับความยินยอม เก็บป้าย AI FACE SWAP ไว้เสมอ ใช้เพื่อทดสอบหรือวิจัยตามเงื่อนไขโมเดลเท่านั้น อ่าน [สิทธิ์โมเดลและแพ็กเกจ](runpod/HYPERSWAP_LICENSES_TH.md) ก่อนติดตั้ง

**สถานะการตรวจ** ผ่านการประมวลผลจริงด้วย FaceFusion 3.10.1 บน CPU และทดสอบหน้าเว็บกับ API ในเครื่อง ยังต้องตรวจบน RunPod GPU, Proxy และเว็บไซต์หลังติดตั้งจริง [ขั้นตอนทดสอบและข้อจำกัด](runpod/HYPERSWAP_QA_TH.md)

### ติดตั้ง

ใช้ RunPod PyTorch ที่มี Python 3.12, GPU NVIDIA ที่ใช้ CUDA 12 ได้, FFmpeg ที่มี libx264 และ drawtext, FFprobe, พื้นที่ว่างเริ่มต้นอย่างน้อย 12 GiB บน Network Volume ที่ `/workspace` และเปิด HTTP 8001 ตัวติดตั้งจะหยุดบริการ AI ของโครงการที่ตรวจสอบเจ้าของได้ใน Pod นี้และยกเลิกงานค้างก่อนสลับบริการ รอให้งานสำคัญเสร็จก่อนรัน คงโมเดล คีย์ และผลลัพธ์เดิมตามอายุจัดเก็บ หากเจ้าของพอร์ตไม่ชัดเจนจะหยุดติดตั้ง

ใช้คำสั่งเดิมเมื่อโค้ดรุ่นนี้อยู่ใน main แล้ว

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/hyperswap-1a.sh | bash
```

ระหว่างทดสอบ PR ใช้เว็บและสคริปต์จาก branch เดียวกัน คำสั่งนี้อ้างอิงไฟล์ประกอบจาก branch ทดสอบด้วย

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/codex/private-hyperswap/runpod/hyperswap-1a.sh | HYPERSWAP_REF=codex/private-hyperswap bash
```

### ใช้งาน

1. หลังตัวติดตั้งตรวจ CUDA, checksum, โมเดล, API และ RunPod Proxy ให้เปิดภาพ `/workspace/RunPod-8001.png` แล้วเลือก **สลับใบหน้า AI → เชื่อมต่อ HyperSwap → สแกน QR RunPod** ใช้กล้องในเว็บหรือเลือกไฟล์ หาก QR หมดอายุให้รัน `bash /workspace/runpod/new-qr-8001.sh` อีกทางหนึ่งใส่ URL กับ API Key ที่ Terminal แสดงเพียงครั้งเดียว เว็บเก็บคีย์เข้ารหัสแยกจากคีย์เจนภาพและแชท
2. เลือกโหมดภาพหรือวิดีโอ ใช้ภาพต้นทาง 1–4 ใบของคนเดียวกัน แต่ละภาพต้องเห็นใบหน้าเดียว เลือกเป้าหมาย สำหรับวิดีโอให้เลื่อนไปที่เฟรมที่เห็นบุคคลชัดเจนก่อนค้นหา ยืนยันสิทธิ์ก่อนส่งข้อมูลไปยัง Pod
3. เลือกภาพย่อของคนที่จะเปลี่ยน ปรับคุณภาพและ GFPGAN ตามต้องการ คลิปเลือกช่วงเวลาและขนาดได้ แนะนำให้ลองตัวอย่างไม่เกิน 3 วินาที ตรวจทุกฉากก่อนนำไปใช้ ดาวน์โหลดหรือลบผลลัพธ์ในรายการงาน
4. ไฟล์ต้นฉบับและข้อมูลตรวจใบหน้าที่ไม่ได้ใช้งานมีอายุ 30 นาที ผลลัพธ์ 1 ชั่วโมง ตัวล้างไฟล์ทำงานขณะ API เปิดอยู่และหลังเปิดใหม่ กดลบต้นฉบับเพื่อเคลียร์ก่อนกำหนด งานแยกตามเซสชันแอดมิน เมื่อออกจากระบบจะเข้าไม่ถึงงานของเซสชันเดิมจากหน้าเว็บอีก

**รูปแบบไฟล์** รับ JPEG, PNG, WebP ภาพนิ่ง สูงสุด 8 MiB และ 16 ล้านพิกเซลต่อภาพ วิดีโอ MP4, MOV, WebM ตาม codec ที่ FFmpeg อ่านได้ สูงสุด 256 MiB, 300 วินาที, 1–60 FPS ขนาดเริ่มต้นไม่เกิน 1920×1080 หรือแนวตั้งเทียบเท่า ส่งออก PNG หรือ MP4 H.264 พร้อม AAC หากต้นฉบับมีเสียง ใช้แทร็กเสียงแรก ตัดตามเฟรมและปรับเสียงให้ตรงระยะเวลา คลิป VFR จะเป็น CFR ตามค่า FPS เฉลี่ย ไม่มีการขยายภาพเกินต้นฉบับ ปิดการรับงาน 4K โดยปริยาย

### การใช้ HyperSwap API บน Sites ส่วนตัว

1. เจ้าของเครื่องคลาวด์เปิดหน้า `/api-access` ของเครื่องนั้น แล้วดาวน์โหลด `HyperSwap.env` เก็บเป็นความลับ ห้ามส่งให้ผู้อื่นหรือใส่ใน Git
2. เปิด **สลับใบหน้า AI → เชื่อมต่อ HyperSwap → เลือกไฟล์ตั้งค่า Sites** เลือกไฟล์ดังกล่าว ตรวจ URL และกด **ทดสอบและบันทึก** หรือกรอกค่า `HYPERSWAP_BASE_URL` กับ `HYPERSWAP_API_KEY` จากไฟล์ ระบบจะแยกคีย์ตามบริการที่เซิร์ฟเวอร์
3. ระบบจำกัดปลายทางไว้ที่ Sites ส่วนตัวซึ่งได้รับอนุญาตเพียงแห่งเดียว ผู้ดูแลเซิร์ฟเวอร์ที่ใช้ Sites อื่นกำหนด `HYPERSWAP_SITES_ORIGIN` เป็น HTTPS origin แบบตรงตัว ไม่มี path หรือเครื่องหมาย / ปิดท้าย โดย Sites นั้นต้องรองรับสัญญาเดียวกัน
4. เมื่อเรียกจากเซิร์ฟเวอร์ภายนอก ใช้ `OAI-Sites-Authorization: Bearer <OAI_SITES_TOKEN>` และ `Authorization: Bearer <HYPERSWAP_TOKEN>` ทุกคำขอ เก็บทั้งคู่ในระบบจัดการความลับของเซิร์ฟเวอร์ ห้ามส่งใน URL หรือฝังใน JavaScript ฝั่งผู้ใช้
5. เรียก `GET /v1/capabilities` เพื่อตรวจความพร้อม สำหรับรูปที่มีคนเดียวส่ง JSON ด้วย `POST /v1/images/face-swap` พร้อม `source_image` และ `target_image` เป็น Base64 ไม่ใส่คำนำหน้า data URL และ `consent: true` ระบบคืน HTTP 202 และ `id` ใช้เส้นทางติดตามสถานะ ดาวน์โหลด และลบงานตามตารางด้านล่าง สำหรับหลายคนหรือวิดีโอให้อัปโหลดแยกและตรวจจับก่อน
6. Sites พักข้อมูลระหว่างการรับส่งและลบออกหลังส่งต่อ การประมวลผลเกิดบนเครื่องคลาวด์ซึ่งต้องเปิดอยู่ หากได้รับ `worker_offline` ให้เปิดเครื่องและรอการเชื่อมต่อใหม่ งานที่เสร็จจะเก็บไว้บนเครื่องคลาวด์ประมาณ 1 ชั่วโมง ผลลัพธ์ขนาดเกิน 90 MiB ให้เรียกด้วย HTTP Range ครั้งละไม่เกิน 90 MiB

### API ฝั่ง Pod

`GET /health` ตรวจบริการ ทุกคำสั่งงานใช้ `Authorization: Bearer <API_KEY>` ผู้ถือคีย์ควบคุม Pod ได้ ต้องไม่เผยแพร่คีย์หรือภาพ QR และไม่ส่งผ่าน query string ส่วนเว็บเรียกผ่าน `/api/face-swap` เฉพาะแอดมิน เซิร์ฟเวอร์เป็นผู้กำหนดเจ้าของงานและรับเฉพาะ HTTPS RunPod Proxy พอร์ต 8001 หรือ Sites ที่กำหนดไว้

| เส้นทาง | รูปแบบ |
|---|---|
| GET /v1/models และ /v1/capabilities | รายชื่อโมเดล โหมด ความละเอียดที่เปิดอยู่และทรัพยากรว่าง |
| POST /v1/uploads | `{"type":"image","size":12345,"consent":true}` หรือใช้ video เพื่อรับ id |
| PUT /v1/uploads/{id}?offset=0 | ไบต์ดิบ application/octet-stream ไม่เกิน 4 MiB ต่อครั้ง ส่งต่อด้วย offset ที่ได้รับ |
| POST /v1/detect | `{"sources":["id1"],"target":"id2","time":0,"consent":true}` เวลาเป็นวินาที รอให้ได้ภาพย่อจากสถานะงาน |
| POST /v1/images/face-swap และ /v1/videos/face-swap | `{"detection":"jobId","position":0,"quality":"normal","enhance":false,"consent":true}` เริ่มนับจาก 0 ใช้ high เพื่อเพิ่ม pixel boost วิดีโอเพิ่ม start, end และ resolution 0, 480, 720 หรือ 1080 |
| GET /v1/jobs และ /v1/jobs/{id} | คิวและรายละเอียดงาน รวมจำนวนเฟรม เปอร์เซ็นต์และ ETA เฉพาะเมื่อวัดได้ |
| POST /v1/jobs/{id}/cancel | ยกเลิกงานรอหรือหยุด subprocess ของงานที่ทำอยู่ |
| GET /v1/jobs/{id}/result | ดาวน์โหลดไบต์ รองรับ Range และ HEAD |
| DELETE /v1/jobs/{id} และ DELETE /v1/uploads | ลบงานที่จบแล้วทีละงาน หรือลบต้นฉบับและผลตรวจของเจ้าของเมื่อไม่มีงานค้าง |

API ภาพแบบเดิมยังรับ `source_image` และ `target_image` แบบ base64 สำหรับภาพคนเดียวพร้อม `consent: true` และส่ง `data[0].b64_json` กลับ การส่งไฟล์วิดีโอใช้การแบ่งส่วนเท่านั้น

## รันเว็บไซต์

ใช้ Node.js 22 ขึ้นไป ตั้ง `ADMIN_PASSWORD` ผ่าน environment ก่อนรัน `npm ci` และ `npm start` เปิด [หน้าแอดมิน](http://localhost:3000/admin/coding) แล้วเพิ่ม Provider ในการตั้งค่า ดูตัวเลือกอื่นใน [.env.example](.env.example) เก็บคีย์จริงในระบบ Secrets ของเครื่องที่รันเว็บ

| งาน | คู่มือ |
| --- | --- |
| เขียนโค้ดกับ AI | [GitHub Agent](GITHUB_AGENT_TH.md) · [Local workspace](LOCAL_FILE_AGENT.md) · [ความจำโปรเจกต์](PROJECT_MEMORY_GUIDE.md) |
| เกมเนื้อเรื่อง | [Game Studio](GAME_STUDIO_TH.md) · สร้างบท ทางเลือก และไฟล์เกมที่เปิดแบบออฟไลน์ได้ |
| จัดการ Studio | [สิทธิ์และเครดิต](PUBLIC_STUDIO_SETUP_TH.md) · [Image Vault และปุ่มล็อกด่วน](IMAGE_VAULT_INTEGRATION_TH.md) · [Manga](MANGA_STUDIO_GUIDE_TH.md) |
| จัดการ GPU | [Bridge API](runpod/bridge/README.md) · [คิวงาน](runpod/ASYNC_IMAGE_JOBS_TH.md) · [หน่วยความจำ](runpod/ADAPTIVE_GPU_TH.md) · [Local Worker](local-worker/README_TH.md) |
| ติดตั้งเว็บ | [Cloudflare Free](CLOUDFLARE_FREE_TH.md) · [Cloudflare Containers](CLOUDFLARE_DEPLOY_TH.md) · [AWS](DEPLOYMENT_ROOT_TH.md) |

## ตรวจสอบโค้ด

ใช้ `npm run check`, `npm test` และ `npm run build` สำหรับเว็บ สำหรับ Bridge ติดตั้ง `runpod/bridge/requirements-dev.txt` ใน Python venv แล้วรัน `python -m pytest runpod/bridge/test runpod/test_*.py -q` ดูขั้นตอน CI ใน [workflow](.github/workflows/ci.yml) และ [วิธีทดสอบบน GPU](runpod/benchmark/README_TH.md)
