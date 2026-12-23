# Image/Video Bridge (FastAPI → ComfyUI)

แปลง OpenAI-compatible Images และ Videos API ที่ Studio เรียก ให้เป็นงานของ ComfyUI บน Pod เดียวกัน ใช้ GPU slot เดียวและ unload โมเดลเดิมอัตโนมัติเมื่อเปลี่ยนโหมด
สำหรับ RunPod ให้ใช้ [คำสั่งติดตั้งและอัปเดตอัตโนมัติ](../IMAGE_QUICKSTART_TH.md) ขั้นตอนด้านล่างสำหรับการรัน Bridge แยกเพื่อพัฒนา

ตั้งแต่ **v1.56.0** Studio ใช้ durable Async Image Jobs เมื่อ `/v1/capabilities` ประกาศ `ai-code-chat.image-jobs.v1` ชุด API ภาพแบบ synchronous ด้านล่างยังอยู่เพื่อความเข้ากันได้ อ่าน [สัญญา API และการกู้คืน](../ASYNC_IMAGE_JOBS_TH.md), [Adaptive GPU](../ADAPTIVE_GPU_TH.md), [Local Worker](../../local-worker/README_TH.md) และ [Benchmark](../benchmark/README_TH.md)

## รัน
```bash
cd runpod/bridge
pip install -r requirements.txt
export IMAGE_API_KEY="<สุ่มยาว ≥16 ตัวอักษร>"      # ห้ามใส่ลงไฟล์/โค้ด
python main.py                                      # ฟัง 0.0.0.0:8001 (ปรับด้วย HOST/PORT)
```
ตัวตรวจสื่อใช้ Python 3.11 ขึ้นไป (`opennsfw-onnx`, `imageio-ffmpeg`); ตรวจเวอร์ชันด้วย `python --version` ก่อนติดตั้ง
ComfyUI ต้องฟังที่ `127.0.0.1:8188` เท่านั้น (Bridge ปฏิเสธ `COMFYUI_URL` ที่ไม่ใช่ loopback)

### อัปเดต Bridge ใน Pod

ใช้คำสั่ง Bootstrap เดิมเพื่อดึงโค้ดและตรวจเวอร์ชัน หากติดตั้งซอร์สรุ่นใหม่แล้วและต้องการรีสตาร์ตเฉพาะ Bridge ใช้คำสั่งนี้

```bash
bash /opt/aicc/runpod/source/runpod/update-bridge.sh
```

สคริปต์นี้ติดตั้ง dependency ของ Bridge และหยุด/เริ่มเฉพาะ Bridge; ComfyUI กับไฟล์โมเดลไม่ถูกลบหรือรีสตาร์ต. `start.sh` ใช้ Bridge เดียวสำหรับภาพ/วิดีโอ ไม่มีการสลับ service เอง

## Endpoint
| Method | Path | Auth | หมายเหตุ |
|---|---|---|---|
| GET | `/health` | ไม่ต้อง | `{"status":"ok","comfyui":true/false}` ใช้เป็น health check |
| GET | `/v1/models` | Bearer | เฉพาะโมเดลใน config ที่ไฟล์มีจริงใน ComfyUI และตระกูลที่รองรับ |
| GET | `/v1/capabilities` | Bearer | ประกาศ async image protocol และนโยบาย retention |
| POST | `/v1/images/direct/grant` | Bearer + Owner + Idempotency-Key | ออกสิทธิ์ส่งงานเดียวให้แท็บ HTTPS ที่กำหนด |
| POST | `/v1/images/direct` | สิทธิ์ใช้ครั้งเดียว + Origin | รับ ticket 43 ไบต์ ตามด้วย JSON UTF-8 และไฟล์ตามขนาดและ SHA-256 ที่เซิร์ฟเวอร์กำหนด |
| POST | `/v1/images/direct/claim` | Bearer + Owner + Idempotency-Key | ยกเลิกสิทธิ์ส่งและอ่านงานเดิมก่อนกู้คืน |
| POST | `/v1/images/direct/progress` | สิทธิ์ติดตาม + Origin | ส่งสถานะและสิทธิ์อ่าน PNG เมื่องานเสร็จ |
| POST | `/v1/images/direct/content/{index}` | สิทธิ์อ่านภาพ + Origin | รับ PNG ของงานเดียว |
| POST | `/v1/images/jobs` | Bearer + Idempotency-Key | JSON generation หรือ multipart edit/inpaint; บันทึกงานแล้วคืน ID |
| POST | `/v1/images/jobs/mali` | Bearer + Idempotency-Key | ชุด `duo` สำหรับสั่งวาดหนึ่งภาพพร้อมตรวจภาพ |
| POST | `/v1/images/jobs/mali/turn` | Bearer + Idempotency-Key | แชทชุด `duo` ส่ง `prompt` เป็น JSON หรือส่ง multipart พร้อมไฟล์ `image` หนึ่งภาพ |
| GET | `/v1/images/jobs/by-key/{key}` | Bearer + owner | กู้ ID จากคำขอที่ขาดการเชื่อมต่อ |
| GET | `/v1/images/jobs/{id}` | Bearer + owner | สถานะ/ขั้นตอน/เวลาจริง; poll ด้วย HTTP สั้น |
| GET | `/v1/images/jobs/{id}/result` | Bearer + owner | OpenAI-compatible `data[].b64_json` จากไฟล์ที่บันทึกแล้ว |
| GET | `/v1/images/jobs/{id}/content/{index}` | Bearer + owner | PNG ของภาพที่ระบุ |
| POST | `/v1/images/jobs/{id}/cancel` | Bearer + owner | ยกเลิกเฉพาะงาน; 202 เมื่อยังรอยืนยันการคืนทรัพยากร |
| POST | `/v1/images/generations` | Bearer | JSON: `model, prompt, n, size, negative_prompt?, steps?, cfg_scale?, seed?` |
| POST | `/v1/images/edits` | Bearer | multipart: `image` หรือ `image[]` (ใช้ภาพแรก), `mask?`, `prompt, model, n, size, strength?` + ฟิลด์เดียวกับข้างบน |
| POST | `/v1/videos` | Bearer | multipart: `model, prompt, seconds?, size?, seed?, negative_prompt?, input_reference?`; คืน job ID ทันที |
| GET | `/v1/videos/{id}` | Bearer + owner | สถานะ/ขั้นตอนจริง รวม `cancelled` และ `cleanup_pending` |
| GET | `/v1/videos/{id}/content` | Bearer + owner | ดาวน์โหลดผล MP4/WebM ที่บันทึกแล้ว; retention ตามนโยบายวิดีโอ |
| POST | `/v1/videos/{id}/cancel` | Bearer + owner | ยกเลิกเฉพาะ prompt ของงานวิดีโอ |
| POST | `/v1/moderation` | Bearer | ภาพ: `{"media_type":"image/png","image":"<base64>"}`; วิดีโอ: `{"media_type":"video/mp4","video":"<base64>"}`. คืนผลตรวจเท่านั้นและไม่เก็บไฟล์ |

ภาพตอบ `{"created":…, "data":[{"b64_json":"<PNG>"}]}`; วิดีโอตอบ `{"id":"…","status":"queued"}` ให้ client poll จนเสร็จ. ข้อผิดพลาดตอบ `{"error":{"message","type","code"}}`

รหัสที่พบบ่อย: 401 `invalid_api_key` · 400 `model_not_found` / `model_family_not_supported` / `invalid_parameter` / `invalid_image` / `empty_mask` · 413 `file_too_large` / `request_too_large` · 429 `queue_full` (มี `Retry-After`) · 503 `model_unavailable` · 502 `comfyui_*` · 504 `timeout`
(โมเดลไม่รู้จักตอบ **400 ไม่ใช่ 404** เพราะ Studio จะ fallback ไป chat/completions เมื่อเจอ 404/405)

ตัวตรวจสื่อสาธารณะใช้ `opennsfw-onnx` (โค้ด Apache-2.0; น้ำหนัก Yahoo Open-NSFW ใช้สัญญาอนุญาตแบบ BSD) และเริ่มโหลดครั้งแรกเมื่อมีคำขอตรวจภาพ วิดีโอใช้ `imageio-ffmpeg` สุ่มตรวจประมาณ 1 เฟรมต่อวินาที ไม่เกิน 60 วินาที; ภาพจำกัด 20 MiB และวิดีโอ 40 MiB. หากถอดรหัสหรือตรวจไม่สำเร็จ ระบบจะปิดกั้นผลลัพธ์และไม่คิดเครดิต. ค่า `PUBLIC_NSFW_THRESHOLD` เริ่มที่ `0.30` (ยิ่งต่ำยิ่งกรองเข้มและอาจบล็อกภาพปลอดภัยมากขึ้น) ตัวจำแนกนี้เป็นเพียงตัวกรองเบื้องต้น ไม่รับประกันว่าจะตรวจภาพวาด/อนิเมะ ภาพที่ดัดแปลง หรือเนื้อหาทุกแบบได้ และไม่ใช้แทนกฎบล็อกคำขออันตรายในแอป

## ชนิดงาน (เลือกอัตโนมัติ)
- ไม่มี `image` → txt2img · มี `image` → img2img (`strength` = denoise 0.05–1, ค่าเริ่มต้น 0.7) · มี `image`+`mask` → inpaint (ค่าเริ่มต้น 0.7)
- `/videos` → job async ของ Wan 2.2 TI2V-5B สูงสุด 5 วินาที; รับ text-to-video หรือภาพอ้างอิง 1 ภาพและคืนไฟล์ MP4/WebM ผ่าน polling
- งานภาพและวิดีโอเข้าคิว GPU slot เดียว; เมื่อ model ID เปลี่ยน Bridge เรียก ComfyUI `/free` ก่อนส่ง workflow ใหม่. Pod และ ComfyUI process ไม่ถูกหยุด/เปิดใหม่
- ภาพตั้งต้นถูก re-encode เป็น PNG RGB (ตัด metadata, พื้นโปร่งใส→ขาว) และจัดวางแบบ contain เติมขอบให้ตรง `size` โดยไม่ครอปกึ่งกลาง; ไม่ระบุ `size` ตอนแก้ภาพ = คำนวณจากสัดส่วนภาพเดิม ≈1MP
- ในโหมด inpaint Bridge ส่งภาพเต็มเป็นบริบท แล้วคอมโพสิตผล ComfyUI กลับลงบนภาพตั้งต้นเฉพาะ mask; พิกเซลนอก mask ใช้ภาพเดิม (ยกเว้นขอบ feather จาก `IMAGE_MASK_BLUR`)
- **มาสก์:** ถ้ามีพิกเซลโปร่งใส (มาตรฐาน OpenAI) → โปร่งใส = ส่วนที่แก้; ถ้าทึบทั้งภาพ → ขาว = ส่วนที่แก้, ดำ = คงเดิม; มาสก์ว่าง → 400; mask ใช้ transform contain/pad เดียวกับภาพ และ feather ขอบ (`IMAGE_MASK_BLUR`) ก่อน composite
- `n>1` สร้างทีละภาพต่อเนื่อง (seed, seed+1, …) ภายในคิวเดียวกัน
- โมเดลตระกูล `flux` → 400 (ยังไม่รองรับ) · Qwen ตรวจ ComfyUI node/input schema ก่อนสร้าง workflow; ถ้า node ขาดจะตอบ 503 โดยไม่สลับไปโมเดลอื่น · `upscale`/`face_detail`/`hires` ที่เป็นจริง → 400 `not_implemented`

## ขีดจำกัดและ ENV
| ENV | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `IMAGE_API_KEY` | (บังคับ ≥16 ตัว) | Bearer ที่ Studio ใช้ — ไม่ตั้ง = ไม่ยอมเริ่ม |
| `COMFYUI_URL` | `http://127.0.0.1:8188` | ต้องเป็น loopback |
| `IMAGE_MODELS_CONFIG` | `config/models.json` | ไฟล์ config โมเดล |
| `HOST` / `PORT` | `0.0.0.0` / `8001` | ที่ฟังของ Bridge |
| `IMAGE_MAX_UPLOAD_BYTES` | 12582912 | ต่อไฟล์ (ตรง STUDIO_LIMITS) |
| `IMAGE_MAX_IMAGES` | 4 | ภาพต่อคำขอ / จำนวนไฟล์ที่แนบได้ (สูงสุด 4) |
| `IMAGE_MAX_SIDE` / `IMAGE_MAX_PIXELS` | 1536 / 1572864 | ด้านยาวสูงสุด / พิกเซลรวม (ขนาดต้องหารด้วย 8) |
| `IMAGE_MAX_STEPS` | 80 | ตรงกับ Studio |
| `IMAGE_CONCURRENCY` | 1 | งาน GPU พร้อมกัน (ต้องเป็น 1 เพื่อแชร์ image/video model อย่างปลอดภัย) |
| `IMAGE_QUEUE_MAX` | 4 | จำนวนที่รอคิวได้ (เกิน → 429) |
| `IMAGE_REQUEST_TIMEOUT` | 280 | วินาทีทั้งคำขอรวมรอคิว (< 300 ของ Studio) |
| `IMAGE_COMFY_TIMEOUT` | 240 | วินาทีรอ ComfyUI ต่อภาพ; video jobs เป็น async และรอได้ถึง 30 นาที |
| `IMAGE_MASK_BLUR` | 4 | รัศมีเบลอขอบมาสก์ (พิกเซล) |

`IMAGE_REQUEST_TIMEOUT` / `IMAGE_COMFY_TIMEOUT` ใช้กับ API ภาพ synchronous เดิม ไม่ใช่อายุ Async Image Job ซึ่งใช้ queue/load/processing/no-progress/network/download budgets แยกกันและค่าเริ่มต้นสูงสุด 4 ชั่วโมง ดูตารางใน [คู่มือ Async](../ASYNC_IMAGE_JOBS_TH.md) และ `.env.example` สำหรับค่าที่ปรับได้ ใช้ `IMAGE_JOB_DIR` / `VIDEO_JOB_DIR` บนดิสก์ใน Pod ห้ามวางคิวบน Global Volume ตรวจว่าผลงานถึงเว็บก่อน Terminate และรักษา `DATA_DIR` และ `SESSION_SECRET` ของ Studio เดิมเพื่อให้กู้ ownership/job history ได้

## แชทโหมดภาพ

ตรวจ `mali_turn` ใน `capabilities` ของ `qwen4-prompt` จาก `GET /v1/models` แล้วส่ง `{"prompt":"วาดแมวส้มในสวน","size":"1024x1024"}` ไปยัง `POST /v1/images/jobs/mali/turn` เก็บ ID จาก HTTP 202 และอ่านสถานะที่ `GET /v1/images/jobs/{id}` ด้วยเจ้าของงานเดิม

- สำหรับงานแก้ภาพ ส่ง `multipart/form-data` พร้อม `prompt`, `size=auto` และไฟล์ `image` หนึ่งภาพไปที่ URL เดียวกัน ไม่รองรับมาสก์และหลายภาพ ไฟล์เป็นส่วนหนึ่งของการตรวจ Idempotency-Key หากภาพหายหรืออ่านไม่ได้ระบบจะหยุดงาน
- ระหว่าง `planning` มะลิดูภาพแนบและเลือกว่าจะตอบหรือเรียก `generate_image` โดยระบุได้เฉพาะพรอมป์ Bridge ผูกภาพกับงานและส่งพิกเซลให้ `TextEncodeQwenImageEditPlus` ผ่าน `LoadImage` โดยตรง ระบบบันทึกคำสั่งก่อนพักมะลิ เมื่อพู่กันบันทึกภาพแล้วจึงปลุกมะลิและส่งภาพย่อของต้นฉบับและผลให้ดูในขั้น `reviewing`
- เมื่อ `status` เป็น `completed` และมี `reply` ให้แสดงข้อความนั้นโดยตรง จำนวนภาพเป็นศูนย์และ `result_available` เป็น `false`
- เมื่อมีภาพ ให้รับ PNG จาก `GET /v1/images/jobs/{id}/content/0` แสดงพร้อม `report` และดูพรอมป์ได้ใน `expanded` ถ้าการตรวจภาพล้มเหลวจะมี `reviewWarning` และยังรับภาพเดิมได้

## config/models.json
```json
{ "default_model": "<id>", "models": [ {
  "id": "ชื่อที่ Studio เห็น", "display_name": "…", "family": "sdxl | pony | qwen | flux",
  "checkpoint": "ชื่อไฟล์ตามที่ ComfyUI รายงาน (ห้ามมี .. หรือ path เต็ม)",
  "defaults": { "steps": 30, "cfg_scale": 6.0, "sampler": "dpmpp_2m", "scheduler": "karras" },
  "clip_skip": 1, "prompt_prefix": "", "prompt_suffix": "", "negative_prefix": "", "negative_suffix": "", "enabled": true } ] }
```
ผู้ใช้ส่งได้แค่ `id`; ชื่อไฟล์ต้องมีอยู่จริงใน `GET /object_info/CheckpointLoaderSimple` ด้วย (ไม่มี = ไม่แสดง/503)

Wan 2.2 อยู่ใน `video_models` แยกจาก image checkpoints:
```json
{
  "default_video_model": "wan-2.2-ti2v-5b",
  "video_models": [{
    "id": "wan-2.2-ti2v-5b",
    "diffusion_model": "wan2.2_ti2v_5B_fp16.safetensors",
    "text_encoder": "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
    "vae": "wan2.2_vae.safetensors",
    "fps": 24, "max_seconds": 5, "enabled": true
  }]
}
```
โมเดลจะแสดงต่อ Studio เมื่อ ComfyUI เห็นไฟล์ทั้งสามและ nodes ที่ต้องใช้. ใช้ `AICC_MODEL=video` ตาม [คู่มือ](../IMAGE_QUICKSTART_TH.md) เพื่อติดตั้งและทดสอบทั้งภาพและวิดีโอ หรือใช้ `bash runpod/install-wan-video-model.sh` เพื่อเตรียมไฟล์ Wan อย่างเดียว; `start.sh` ไม่ดาวน์โหลด weights เอง.
โปรไฟล์ `qwen-rapid-aio-nsfw-v23` ใช้ 4 steps, CFG 1, euler_ancestral และ beta ตัวติดตั้งบน RunPod ดาวน์โหลด Qwen และตรวจ SHA-256 ส่วน Bridge ตรวจโหนดที่ใช้สร้างและแก้ภาพผ่าน ComfyUI ก่อนแสดงรายการโมเดล Wan เป็นตัวเลือกแยก

## Image framing และ Inpaint mask

Bridge ใช้ `ImageOps.contain` กับภาพต้นฉบับและ Mask ในขนาด/ตำแหน่งเดียวกัน แล้วเติมขอบแทนการตัดกลางภาพอัตโนมัติ เมื่อสร้างผลลัพธ์เสร็จจะย้อนตัด padding ด้วย geometry เดิม, resize กลับสู่ขนาดภาพต้นฉบับ และ composite เฉพาะพื้นที่ Mask; พิกเซลนอก Mask ใช้จากภาพต้นฉบับ (ขอบ feather เป็นข้อยกเว้นโดยตั้งใจ) Mask สีขาวหรือโปร่งใสหมายถึงแก้ไข ส่วนสีดำหรือทึบหมายถึงคงเดิม หากอัตราส่วน Mask ต่างจากภาพเกิน 1% จะตอบ `mask_aspect_mismatch` แทนการยืดจนตำแหน่งคลาด. SDXL ใช้ latent inpaint ตาม workflow เดิม; Qwen รับภาพเต็มเป็น reference ผ่าน text encoder แล้ว Bridge คอมโพสิตผลกลับเฉพาะ mask, โดยไม่ส่ง denoise ของ SDXL เข้า Qwen.

การปรับ crop/pad ที่ผู้ใช้เลือกทำในหน้า Studio ก่อนส่งเข้า Bridge โดยภาพและ Mask ใช้พิกัด transform เดียวกัน; ภาพ frame ที่สร้างขึ้นส่งเป็น PNG แบบ lossless เพื่อไม่ให้การ re-encode ทำให้พิกเซลนอก Mask เปลี่ยน

## Workflow (workflows/*.json — node id ตายตัว)
SDXL/Pony คง workflow เดิม: `CheckpointLoaderSimple` · `CLIPSetLastLayer` · `CLIPTextEncode` · `KSampler` · `VAEEncode`/`LoadImageMask`/`SetLatentNoiseMask` สำหรับ inpaint. Qwen ใช้ `CheckpointLoaderSimple` · `EmptySD3LatentImage` · `TextEncodeQwenImageEditPlus` · `ConditioningZeroOut` · `KSampler` · `VAEDecode` · `PreviewImage`; ภาพอ้างอิงเข้า image input ของ Qwen node และไม่ใช้ SDXL inpaint nodes.

## ยังไม่ได้ทำ (แผน)
- **Upscale / Face detail:** ยังไม่มี — ต้องเลือก node ที่ตรวจแล้ว (เช่น ImageUpscaleWithModel + ไฟล์โมเดล upscale, FaceDetailer ของ custom node) แล้วเพิ่ม workflow ชนิดใหม่ + ฟิลด์ใน Studio; ตอนนี้ Bridge ปฏิเสธฟิลด์เหล่านี้แทนการแกล้งทำ
- FLUX, LoRA, ControlNet, refiner, streaming video output
- ไฟล์ `input/bridge_init_<slot>.png` / `bridge_mask_<slot>.png` ใน ComfyUI ถูกเขียนทับต่อ slot (ไม่สะสม) แต่ยังค้างอยู่หลังงานเสร็จ

## ทดสอบ
```bash
cd runpod/bridge
python -m unittest discover -s test -p "test_*.py"      # ไม่ต้องมี pytest/fastapi (test_api.py จะถูกข้าม)
pip install -r requirements-dev.txt && pytest .          # รวมทดสอบ HTTP ด้วย TestClient
```
