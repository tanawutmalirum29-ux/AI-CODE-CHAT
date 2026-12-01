# PHASE_LOG — RunPod x AI-CODE-CHAT

บันทึกส่งต่องานระหว่างเฟส (AI ตัวถัดไปต้องอ่านไฟล์นี้ก่อนเริ่ม)

## เฟส 0 — ผลสำรวจโค้ด v1.31.0
- Provider ชนิดอื่นนอกจาก anthropic/gemini/replicate/fal/facefusion ถือเป็น `openai` (server.js `kindOf`)
- โหลดรายการโมเดล: `GET {base}/models` + Bearer (server.js `listModels`) → Bridge ต้องตอบ `{data:[{id}]}`
- Agent/Coding: `streamOpenAI` เรียก `{base}/chat/completions` แบบ stream + tool_calls → vLLM ใช้ได้โดยไม่ต้องแก้ server.js
- Studio ภาพ: `studio.js openaiImage()` → `/images/generations` (JSON) และ `/images/edits` (multipart); ถ้า 404/405 จะ fallback ไป chat/completions
- SSRF: `guards.js assertPublic` + `resolveProvider` บล็อกโฮสต์ภายใน; โดเมน `*.proxy.runpod.net` เป็นสาธารณะจึงผ่านโดยไม่ต้องแก้ guards
- allowlist ของ env key (`KNOWN_HOSTS`/`ENV_OK` ใน server.js) **ไม่ได้ถูกขยาย** เพราะโฮสต์ RunPod เปลี่ยนตาม Pod ID (ถ้าเพิ่ม wildcard จะเปิดช่องให้ Pod ของผู้อื่นรับคีย์จาก env ของเซิร์ฟเวอร์) → Preset ใช้ช่อง API Key + ระบบ Secret เดิม

## เฟส 1 — ฝั่งเว็บ AWS (เสร็จ)
ไฟล์ที่แก้ (แก้เฉพาะจุด): `public/index.html`, `public/studio-utils.mjs`, `studio.js`, `test/studio.test.mjs`
ไฟล์ใหม่: `test/runpod-ui.test.mjs`, `runpod/PHASE_LOG.md`
ไม่ได้แก้: `server.js`, `guards.js`, `provider-utils.js`, `agent-runtime.js`, `runtime-secrets.js` (ยืนยันด้วย cmp กับ ZIP เดิม)

ที่ทำ:
1. Preset ใหม่ 2 รายการใน index.html: "RunPod Coding" (…-8000…/v1) และ "RunPod Image" (…-8001…/v1), type openai, envKey ว่าง, มีข้อความแนะนำ; ยังมี `YOUR_POD_ID` อยู่จะไม่ยอมโหลดโมเดล/ส่งงาน Studio (แจ้งเตือนให้แทนค่า)
2. `studio-utils.mjs`: IMAGE_RE รู้จัก juggernaut|pony|dreamshaper (+ sdxl, stable-diffusion, flux เดิม); `isRunPodBase`, `isLocalSdModel`, `normalizeGenParams`, `SDXL_SIZES`; `openaiImageSize(aspect, model, base)` ใช้ขนาด SDXL เมื่อ base เป็น *.runpod.net หรือชื่อโมเดลเป็น checkpoint โลคัล (เดิมของ gpt-image/dall-e ไม่เปลี่ยน); ค่าเริ่มต้นเลือก Juggernaut > DreamShaper > Pony
3. Studio UI: แผง "ตั้งค่าขั้นสูง" (Negative, Steps, CFG, Seed, Denoise เมื่อมีภาพอ้างอิง, ปุ่มแนบมาสก์) ; การ์ดผลลัพธ์แสดง Provider/Model/Aspect/Resolution/Steps/CFG/Seed/Denoise/Inpaint ; ใช้ซ้ำ/ลองใหม่คงค่าไว้ ; ไม่ใช้ fallback `gpt-image-1` กับ Provider RunPod
4. `studio.js`: ส่งฟิลด์ขั้นสูงเฉพาะที่ผู้ใช้กรอก (Provider เดิมได้คำขอเหมือนเดิมทุกประการ — มี test ยืนยัน)

### สัญญา API ที่ Bridge (เฟส 2) ต้องรับ
`POST /v1/images/generations` (JSON): `model, prompt, n, size("WxH"), negative_prompt?, steps?, cfg_scale?, seed?`
`POST /v1/images/edits` (multipart): `model, prompt, n, size, image (หรือ image[] ถ้าหลายภาพ), mask?, negative_prompt?, steps?, cfg_scale?, seed?, strength?(=denoise 0.05–1)`
- `size` ที่ Studio ส่ง: 1024x1024, 1344x768, 768x1344, 1152x896, 896x1152 (Bridge ควรรับขนาดอื่นที่หารด้วย 8 ลงตัวและจำกัดด้านยาว)
- ถ้าผู้ใช้เลือกสัดส่วน "อัตโนมัติ" บน RunPod จะส่ง 1024x1024
- มาสก์: Studio ส่งไฟล์ตามที่ผู้ใช้อัปโหลด (PNG/JPG/WebP) — ตามมาตรฐาน OpenAI พื้นที่โปร่งใส = ส่วนที่จะแก้; Bridge ควรรองรับทั้งมาสก์แบบโปร่งใสและแบบขาว-ดำ (ระบุพฤติกรรมในเอกสาร)
- ตอบ `{"data":[{"b64_json":"..."}]}`; `GET /v1/models` ตอบ `{"data":[{"id":"<checkpoint>"}]}`
- เวลารอสูงสุดฝั่ง Studio: 300 วินาที/คำขอ; ขนาดไฟล์อัปโหลดสูงสุด 12 MB; ภาพสูงสุด 4 ภาพ/คำขอ; งานพร้อมกัน 3 ต่อผู้ใช้

### ผลตรวจเฟส 1
- `node scripts/check-syntax.mjs` ผ่าน (46 ไฟล์ + 1 inline script)
- `node --test test/*.test.mjs`: 234 tests, 229 pass, 0 fail, 5 skipped (เดิมก็ skipped 5 รายการ; ฐานเดิม 220 tests)
- ยังไม่ได้เปิดในเบราว์เซอร์จริง (ตรวจ syntax ของสคริปต์ inline + ตรวจ id ของ DOM ด้วยสคริปต์) ควรลองกดแผงขั้นสูงและปุ่มมาสก์บน iPad/เดสก์ท็อปจริงหลังดีพลอย
- ยังไม่ได้ทดสอบกับ RunPod/GPU จริง

### สิ่งที่ยังไม่ได้ทำ (เฟสถัดไป)
- เฟส 2: Bridge FastAPI + workflow; เฟส 4: ตรวจแหล่งโมเดล; เฟส 3: สคริปต์ RunPod; เฟส 5: Security รวม; เฟส 6: README_RUNPOD_TH.md + ZIP สุดท้าย
- Studio ยังไม่มีเครื่องมือวาดมาสก์ในหน้าเว็บ (ต้องอัปโหลดไฟล์มาสก์) และ Upscale/Face detail ยังไม่มีปุ่มใน UI
- ยังไม่ bump เวอร์ชัน (คง 1.31.0 ไว้จนถึงเฟส 6)

## เฟส 2 — Image Bridge FastAPI (เสร็จตามขอบเขต; ทดสอบแบบ Mock เท่านั้น)
ไฟล์ใหม่ทั้งหมดอยู่ใน `runpod/bridge/` (ไม่แตะโค้ด Node เลย — ยืนยันด้วย cmp กับ ZIP เฟส 1): `main.py` (FastAPI), `comfy_client.py`, `service.py` (คิว/ลำดับงาน), `params.py`, `imaging.py`, `workflows.py`, `models_config.py`, `settings.py`, `auth.py`, `errors.py`, `workflows/sdxl_{txt2img,img2img,inpaint}.json`, `config/models.example.json`, `requirements.txt`, `requirements-dev.txt`, `conftest.py`, `test/{test_core,test_service,test_api,fake_comfy}.py`, `README.md` (คู่มือ Bridge ย่อ)
แก้เล็กน้อย: `.gitignore` (เพิ่ม `__pycache__/`, `*.pyc`, `runpod/bridge/config/models.json`)

### ค่าที่เฟสถัดไปต้องรู้
- รัน: `cd runpod/bridge && python main.py` (Python ≥3.10) · พอร์ตเริ่มต้น **8001** อ่านจาก ENV `PORT` (**ระวัง:** เฟส 3 มี `PORT` ด้วย — start.sh ต้องตั้ง `PORT=8001` เฉพาะโปรเซสของ Bridge ไม่ใช่ของ vLLM) · `HOST` เริ่มต้น `0.0.0.0` · Health: `GET /health` (ไม่ต้องใช้ Key; `comfyui:false` = Bridge ขึ้นแล้วแต่ ComfyUI ยังไม่พร้อม)
- ENV ทั้งหมด: `IMAGE_API_KEY` (**บังคับ ≥16 ตัว** ไม่ตั้ง=ไม่ยอมสตาร์ท), `COMFYUI_URL` (`http://127.0.0.1:8188`, ต้อง loopback), `IMAGE_MODELS_CONFIG` (ค่าเริ่มต้น `runpod/bridge/config/models.json`), `HOST`, `PORT`, `IMAGE_MAX_UPLOAD_BYTES` (12582912), `IMAGE_MAX_IMAGES` (4), `IMAGE_MAX_SIDE` (1536), `IMAGE_MAX_PIXELS` (1572864), `IMAGE_MAX_STEPS` (80), `IMAGE_CONCURRENCY` (1), `IMAGE_QUEUE_MAX` (4), `IMAGE_REQUEST_TIMEOUT` (280), `IMAGE_COMFY_TIMEOUT` (240), `IMAGE_MASK_BLUR` (4)
- Bridge **ไม่ใช้** `COMFYUI_OUTPUT_DIR`/`STORAGE_PATH`/`MODEL_PATH` (ผลลัพธ์ใช้ PreviewImage → temp ของ ComfyUI; ชื่อ checkpoint ถามจาก ComfyUI เอง) — เฟส 3 ยังตั้งไว้ใน .env ได้สำหรับ ComfyUI
- ComfyUI ต้องสตาร์ทด้วย `--listen 127.0.0.1 --port 8188`; deps ของ Bridge: `fastapi, uvicorn, python-multipart, Pillow` (ไม่ใช้ httpx ตอนรัน)
- `models.example.json`: `{default_model, models:[{id, display_name, family(sdxl|pony|flux), checkpoint, defaults:{steps,cfg_scale,sampler,scheduler}, clip_skip, prompt_prefix, prompt_suffix, negative_prefix, negative_suffix, enabled}]}` — ใน ZIP ระยะ Phase 2 ยังใช้ checkpoint placeholder; Phase 4 รอบล่าสุดเปลี่ยนไฟล์ตัวอย่างเป็น fail-closed และยังไม่มีโมเดลที่เปิดใช้งาน เฟส 3 ต้องคัดลอกเป็น `config/models.json` ตอน setup และต้องเลือก checkpoint ที่ผ่านการตรวจแยกต่างหากก่อน
- node id ของ workflow (ทั้ง 3 ไฟล์ตรงกัน): 1 CheckpointLoaderSimple · 2 CLIPSetLastLayer · 3 CLIPTextEncode(+) · 4 CLIPTextEncode(−) · 5 EmptyLatentImage (txt2img) / LoadImage (img2img, inpaint) · 6 KSampler · 7 VAEDecode · 8 PreviewImage · 9 VAEEncode · 10 LoadImageMask(channel=red) · 11 SetLatentNoiseMask (inpaint)

### การตัดสินใจและเหตุผล
- ไคลเอนต์ ComfyUI ใช้ stdlib `urllib` ผ่าน `asyncio.to_thread` (ไม่ใช้ httpx): ทดสอบกับเซิร์ฟเวอร์จำลองจริงในเครื่องนี้ได้ (เครื่องนี้ไม่มี fastapi/httpx/pytest และไม่มีเน็ต) ปิด proxy/redirect, จำกัดขนาดคำตอบ; ใช้ poll `/history` แทน WebSocket (เรียบง่ายกว่า)
- โมเดลไม่รู้จัก/ปิดใช้/ตระกูลไม่รองรับ ตอบ **400** (ไม่ใช่ 404) เพราะ `studio.js` จะ fallback ไป chat/completions เมื่อเจอ 404/405; ไฟล์ checkpoint หายจาก ComfyUI ตอบ 503; โมเดล `flux` ไม่โผล่ใน `/v1/models` และถูกปฏิเสธ 400
- ผู้ใช้ส่งได้แค่ `id` ใน config; ชื่อไฟล์ใน config ต้องไม่มี `..`/`\`/`:`/path เต็ม และต้องตรงกับ `/object_info/CheckpointLoaderSimple` ด้วย (รองรับทั้งรูปแบบ `[[names]]` และ `["COMBO",{options}]`)
- Auth: เทียบ SHA-256 ของ token ด้วย `hmac.compare_digest`; ตรวจ Key **ก่อนอ่านเนื้อหาคำขอ**; Error ไม่มี Key/รายละเอียดภายในของ ComfyUI (รายละเอียดลง log ฝั่ง Bridge เท่านั้น); ปิด /docs /openapi
- จำกัด: JSON ≤256KB, multipart ≤ 5×12MB+1MB, ไฟล์ละ ≤12MB, magic bytes (PNG/JPEG/WebP เท่านั้น), ภาพนำเข้า ≤16.7MP (กัน decompression bomb), ขนาดเอาต์พุตหารด้วย 8 และ ≤1536/≤1.57MP, n ≤4, steps ≤80, cfg 1–20, seed 0–4294967295, strength 0.05–1 (ตรงกับ Studio)
- คิว: slot pool (ค่าเริ่มต้น 1 งาน) + รอคิวได้ `IMAGE_QUEUE_MAX`; เต็ม → 429 + `Retry-After: 15`; deadline รวม 280 วินาทีรวมรอคิว; หมดเวลา/ผู้ใช้ตัดการเชื่อมต่อ → ลบงานออกจากคิว/interrupt งานที่ค้างใน ComfyUI แล้วคืน slot
- ไฟล์อัปโหลดเข้า ComfyUI ใช้ชื่อคงที่ต่อ slot (`bridge_init_<slot>.png`, `bridge_mask_<slot>.png`, overwrite) เพื่อไม่ให้ `input/` โตไม่จำกัด
- inpaint ใช้ `SetLatentNoiseMask` (ใช้ได้กับ checkpoint SDXL ทั่วไป ไม่ต้องใช้โมเดล inpaint โดยเฉพาะ); มาสก์: โปร่งใส=แก้ (OpenAI) / ทึบ: ขาว=แก้; ภาพตั้งต้นและมาสก์ถูกครอป/ปรับขนาดแบบเดียวกันให้ตรงกัน
- Bridge ไม่เพิ่มตัวกรองเนื้อหาใด ๆ และไม่รับประกันว่า Checkpoint ใดสร้างอะไรได้ (ตามนโยบายใน Task); ระบบยืนยันความยินยอมของ Face Swap ยังอยู่ฝั่ง Node เหมือนเดิม
- Upscale/Face detail: ไม่ได้ทำ — ระบุเป็นแผนใน `runpod/bridge/README.md` และ Bridge ตอบ 400 `not_implemented` ถ้าได้รับฟิลด์ `upscale/face_detail/hires` ที่เป็นจริง (Studio ปัจจุบันไม่ส่ง)

### ผลตรวจเฟส 2
- `python -m unittest discover -s test` (ใน runpod/bridge): 52 tests, **43 pass, 9 skipped**, 0 fail — ที่รันจริง: ตรวจ ENV/loopback, auth (constant-time, 401 ทุกกรณี), config/path traversal, พารามิเตอร์, ภาพ/มาสก์/magic bytes/ไฟล์ใหญ่/ภาพใหญ่เกิน, workflow (ลิงก์ node ครบ, prompt เป็นข้อมูลไม่ใช่โครงสร้าง, prompt-prefix behavior, FLUX ถูกปฏิเสธ), service กับ ComfyUI จำลองผ่าน HTTP จริง (สำเร็จ txt2img/img2img/inpaint, โมเดลไม่รู้จัก, ComfyUI ล่ม/ปฏิเสธ/job error, timeout + ยกเลิกงาน + คืน slot, queue เต็ม 429, ทำงานทีละ 1, client ยกเลิก)
- **ที่ยังไม่ได้รัน:** `test/test_api.py` (9 tests ข้ามเพราะเครื่องนี้ไม่มี fastapi/httpx/python-multipart) และ `main.py` เองยังไม่เคยถูกเรียกจริง (ผ่านแค่ `py_compile`) — ต้องรัน `pip install -r requirements-dev.txt && pytest runpod/bridge` บน Pod/เครื่องที่มีแพ็กเกจ แล้วแปะผลถ้ามี fail
- ยังไม่ได้ยืนยันกับ ComfyUI จริง: ชื่อ/อินพุตของ node (CLIPSetLastLayer, SetLatentNoiseMask, LoadImageMask, PreviewImage) มาจากความรู้เรื่อง core nodes ไม่ได้รันจริง; ถ้า ComfyUI รุ่นที่ติดตั้งตอบ 400 ให้ดู log ของ Bridge (`comfyui_rejected`) แล้วนำมาแก้
- Node: `node scripts/check-syntax.mjs` ผ่าน · `node --test test/*.test.mjs` 234 tests (229 pass, 5 skipped, 0 fail) เท่าเฟส 1
- ยังไม่ bump เวอร์ชัน (คง 1.31.0 ถึงเฟส 6)

### สิ่งที่ยังไม่ได้ทำ
- เฟส 4 (MODEL_SOURCES.md + ชื่อไฟล์จริง), เฟส 3 (สคริปต์), เฟส 5 (Security รวม), เฟส 6 (README_RUNPOD_TH.md + ZIP สุดท้าย)
- Upscale/Face detail, FLUX, วาดมาสก์ใน UI (ยังเป็นของเฟส 1/ภายหลัง)

## เฟส 4 — ตรวจแหล่งโมเดล (บันทึกฉบับแรก; ถูกแทนที่ด้วยรอบยืนยัน 25-Nov-2026 ด้านล่าง)
- แชตนี้ไม่มีเครื่องมือค้นเว็บและเครื่องรันโค้ดไม่มีเน็ต จึงไม่ได้ยืนยัน URL/License/ชื่อไฟล์/เวอร์ชัน/ราคาใด ๆ
- สร้าง `runpod/MODEL_SOURCES.md` เป็นแบบฟอร์มที่ทุกช่อง = "ยืนยันไม่ได้" (❌) พร้อมระบุจุดที่ต้องตรวจ; ข้อมูลจากความจำติดป้ายไว้ชัดเจน ห้ามนำไปใช้จนกว่าจะเป็น ✅ + URL
- **เฟส 3 ต้องหยุดถ้ายังมีช่อง ❌ ที่ต้องใช้** (ตามกติกาของเฟส 3) — ผู้ใช้ควรทำเฟส 4 ซ้ำในแชตที่มีเครื่องมือค้นเว็บ
- ไม่ได้แก้ `config/models.example.json` (ไม่มีข้อมูลที่ยืนยันแล้ว) และไม่ได้แก้โค้ดใด ๆ

## เฟส 4 — ตรวจแหล่งโมเดล (รอบยืนยันข้อมูล 25-Nov-2026)

สถานะ: **ทำส่วนข้อมูลทางเทคนิคที่ปลอดภัยเสร็จ; มีรายการ image checkpoint ที่ไม่สามารถจัดเตรียมตาม Task เดิมได้** ดูรายละเอียดและ URL ทางการใน `runpod/MODEL_SOURCES.md`

### ไฟล์ที่แก้
- ปรับ `runpod/MODEL_SOURCES.md` จากแบบฟอร์มยืนยันไม่ได้เป็นผลตรวจแหล่งทางการ พร้อมสถานะยืนยัน/ไม่ยืนยัน แยกข้อเท็จจริงกับค่าคำนวณ และระบุ handoff ให้ Phase 3
- ปรับ `runpod/bridge/test/test_core.py`, `test_service.py`, `test_api.py`, `fake_comfy.py`: tests ใช้ synthetic checkpoint/model IDs และ prompt-prefix fixture; config test ตรวจ fail-closed example config ไม่ผูก test data กับ checkpoint จริง
- ปรับ `runpod/bridge/config/models.example.json` เป็น **fail-closed**: ลบ image model เดิมที่เปิดใช้งานและ prompt tags ออกจากตัวอย่าง, ตั้ง `default_model: null`, เพิ่ม SDXL placeholder หนึ่งรายการที่ `enabled: false`; `GET /v1/models` จึงไม่ควรแสดงโมเดลที่ยังไม่ได้ตั้งค่า และการ Generate ด้วย placeholder ต้องถูกปฏิเสธ
- ต่อท้าย `runpod/PHASE_LOG.md` ด้วยผลตรวจรอบนี้; ไม่แตะ Node/Bridge implementation, scripts, `guards.js` หรือส่วนระบบเดิม

### ผลตรวจที่ยืนยันได้
- Qwen official repo: Apache-2.0, 30.5B total / 3.3B active, 48 layers, 4 KV heads, context 262,144; พบ official FP8 sibling
- vLLM docs ปัจจุบันระบุ parser `qwen3_xml`; ใช้คู่ `--enable-auto-tool-choice` เมื่อต้องการ auto tool choice; minimum vLLM version ยังไม่มีเลขที่ยืนยันได้
- A40 = Ampere 8.6; BF16 รองรับแต่ FP8 ไม่รองรับตาม NVIDIA Transformer Engine matrix; BF16 weight floor คำนวณได้ ~61GB decimal ก่อน cache/overhead จึงไม่พอดีกับ VRAM 48GB
- RunPod: ตรวจ official PyTorch 2.8 / Python 3.11 / CUDA 12.8.1 image, proxy URL และ timeout 100s, Network Volume `/workspace` + Secure Cloud/DC constraints, Stop/storage billing, A40 listed price $0.59/hr ณ หน้าราคาที่อัปเดต 12-Nov-2026
- Docker-in-Docker: ไม่พบหลักฐานที่ใช้สรุปครอบคลุม GPU Pod ทุกแบบ; เอกสารที่พบเป็น CPU Pod เท่านั้น; Phase 3 ยังคงใช้ process ตรงตาม Task

### การตัดสินใจ / เหตุผล
- เฟส 4 ยังไม่เพิ่มแหล่งดาวน์โหลดหรือ config สำหรับ Juggernaut XL Ragnarok/Pony Diffusion V6 XL เนื่องจากยังไม่ได้ตรวจแหล่งที่มาและเงื่อนไข license; การตัดสินใจ fail-closed ในเวลานั้นถูกแทนที่ด้วย profile Pony V6 ที่ตรวจแหล่งและเงื่อนไขแล้วใน revision นี้
- ไม่เดา AWQ/GPTQ repo, minimum vLLM version, GPU utilization หรือ VRAM benchmark
- ไม่แนะนำ `both` บน A40; ให้ Phase 3 ทำ `coding` และ `image` เป็นโหมดแยกไว้ก่อน
- พบความไม่สอดคล้องที่ต้องแก้ก่อน production: RunPod HTTP Proxy timeout 100s ขณะที่ Bridge ตั้ง 280s และ Studio ตั้ง 300s; Phase ถัดไปต้องพิจารณา background job + polling หรือ transport อื่น

### ค่าที่ Phase 3 ต้องรู้
- Qwen repo: `Qwen/Qwen3-Coder-30B-A3B-Instruct`
- vLLM parser: `qwen3_xml`; auto tool-choice flag: `--enable-auto-tool-choice`; **minimum version ยังไม่ยืนยัน**
- A40: 48GB; BF16 weights ของโมเดลสูงกว่าความจุ; FP8 hardware path ไม่รองรับตาม NVIDIA matrix; ไม่มี A40-compatible AWQ/GPTQ repo ที่ยืนยันในรอบนี้
- Official image ที่ตรวจพบ: `runpod/pytorch:2.8.0-py3.11-cuda12.8.1-cudnn-devel-ubuntu`
- Network Volume mount `/workspace`, Secure Cloud only, เลือกตอน Pod deploy และผูก Data Center
- Coding API 8000; Bridge 8001 (`PORT=8001` เฉพาะ process Bridge); ComfyUI `127.0.0.1:8188` ห้าม expose
- Proxy URL `https://POD_ID-PORT.proxy.runpod.net`; 100s timeout; image generation endpoint ปัจจุบันต้องแก้ design ก่อน production
- ราคา A40 หน้าเว็บ $0.59/hr ณ 12-Nov-2026; ตรวจ Console ก่อน deploy
- `models.example.json` เป็น fail-closed และไม่มี enabled model; อย่าคัดลอกไปใช้งานโดยคาดว่าจะมี model ให้เลือก

### สิ่งที่ยังไม่ได้ทำ / ยังตรวจไม่ได้
- ไม่ได้ระบุแหล่งดาวน์โหลดหรือ configuration ของ image checkpoints ทั้งสองรายการตามข้อจำกัดข้างต้น
- ไม่ได้ยืนยัน exact vLLM minimum, community AWQ/GPTQ repository หรือ GPU utilization ที่เหมาะสม
- ไม่ได้สร้าง Pod, ดาวน์โหลด model, รัน vLLM/ComfyUI หรือทดสอบ GPU/A40 จริง
- ไม่ได้ทดสอบราคา/availability จาก Console ของผู้ใช้
- ไม่ได้แก้ image request timeout/async job API เพราะอยู่นอกขอบเขต Phase 4

### ตรวจไฟล์ config
- JSON format parse ผ่าน `runpod/bridge/models_config.py`; placeholder ปิดใช้งานโดยตั้ง `enabled:false` และ `default_model:null` (parser resolve default เป็น disabled placeholder)
- `npm run check`: ผ่าน (46 JS/MJS/CJS + inline script)
- `npm test`: 234 tests, 228 pass, 0 fail, 6 skipped
- `PYTHONPATH=runpod/bridge python -m unittest discover -s runpod/bridge/test -v`: 52 tests, 52 pass, 0 fail
- Config parser smoke test: ผ่าน; พบโมเดลตัวอย่าง 1 รายการและ `enabled:false`
- คาดว่า `GET /v1/models` จะไม่แสดงโมเดล placeholder และ `_resolve()` จะปฏิเสธการ Generate ด้วย model นี้; ต้องยืนยันด้วย Bridge tests ในสภาพแวดล้อมที่ติดตั้ง dependencies ครบ

## เฟส 3 — RunPod scripts + service gateway (บันทึกก่อนปรับจูน; รายละเอียด GPU/ENV ถูก supersede โดยหัวข้อปรับจูนท้ายไฟล์)

### ไฟล์ที่สร้าง
- `runpod/setup.sh` — ติดตั้ง one-time ลง Network Volume `/workspace`; ตรวจ mount point, พื้นที่เขียนได้, Python 3.11, `nvidia-smi`, CUDA/PyTorch บน GPU ที่เลือก และตรวจ realpath ของโปรเจกต์/venv/cache/model/log/PID ว่าอยู่ใต้ `/workspace`; สร้าง venv แยก `comfyui`, `bridge`, `hf-tools` และ `vllm` (เมื่อ opt-in); clone ComfyUI จาก official repository และบันทึก commit ที่ใช้ไว้ที่ `/workspace/runpod/comfyui-commit.txt`; ติดตั้ง Bridge และ HF CLI; คัดลอก image model config fail-closed เฉพาะเมื่อ runtime config ยังไม่มี
- `runpod/start.sh` — โหมด `coding | image | both`, ตรวจ port/PID/service/health, ตรวจ secret, ตรวจ VRAM, สตาร์ตด้วย `nohup`, บันทึก PID/log; ใช้ port ตามสัญญา: Coding Gateway public `8000`, vLLM `127.0.0.1:8002`, Bridge public `8001`, ComfyUI `127.0.0.1:8188`
- `runpod/stop.sh` — ปิด Gateway/Bridge/vLLM/ComfyUI ตามลำดับ dependency ด้วย SIGTERM, รอ 30 วินาทีแล้วใช้ SIGKILL เฉพาะเมื่อ PID ยังตรงกับ process ที่คาด; ไม่ลบ models, ComfyUI, Network Volume หรือ logs
- `runpod/coding_gateway.py` — stdlib authenticated reverse proxy สำหรับปิดช่องทางที่ vLLM ไม่ได้ตรวจ API key; allow-list เฉพาะ `GET /v1/models`, `POST /v1/chat/completions`, `POST /v1/completions` และ health แบบไม่ส่งรายละเอียดภายใน; raw vLLM bind เฉพาะ loopback
- `runpod/test_coding_gateway.py`, `runpod/test_phase3_assets.py` — เพิ่ม HTTP tests กับ fake vLLM และ static invariants สำหรับสคริปต์/ENV/config
- `runpod/requirements.txt` — pin `huggingface_hub==2.4.0` สำหรับคำสั่ง `hf download`; ComfyUI, Bridge และ vLLM อยู่ใน environment แยก ไม่ปน dependencies
- `runpod/.env.example` — เพิ่มตัวอย่าง ENV แบบ Placeholder; ไม่บรรจุ API Key จริง
- `runpod/PHASE3_OPERATIONS_TH.md` — คู่มือไทยสำหรับการเตรียม Pod, ENV, install, start/stop และข้อจำกัด

### ไฟล์เดิมที่แก้
- `.gitignore` — ignore `runpod/.env`, runtime logs/PID และ `runpod/bridge/config/models.json`; เก็บ `.env.example` ไว้ใน ZIP
- `runpod/PHASE_LOG.md` — เพิ่ม handoff เฟสนี้
- ไม่แก้ `server.js`, `studio.js`, Provider/Studio UI, `guards.js`, Bridge implementation, workflows หรือระบบเดิมอื่น ๆ

### การตัดสินใจและเหตุผล
1. **Network Volume เท่านั้น:** ปฏิเสธทำงานเมื่อ `/workspace` ไม่ใช่ mount point; บังคับ source project, Python envs, HF cache, model files, ComfyUI, logs และ PID อยู่ใต้ `/workspace` เพื่อไม่ให้ไฟล์ขนาดใหญ่ตกบน ephemeral container disk
2. **แยก Python environments:** ComfyUI ใช้ venv ที่มองเห็น PyTorch จาก RunPod base image; Bridge และ HF CLI ใช้ venv แยก; vLLM เป็น venv แยกและติดตั้งเฉพาะเมื่อผู้ใช้ opt-in เพื่อไม่ให้ dependencies ของแต่ละ stack ทับกัน
3. **ไม่เดา vLLM version หรือ GPU utilization:** Phase 4 ไม่ยืนยัน minimum version; `INSTALL_CODING_STACK=0` และ `VLLM_VERSION=UNVERIFIED` เป็นค่าเริ่มต้น; เมื่อต้องการติดตั้งต้องระบุ version ชัดเจน แล้ว setup ตรวจ `--tool-call-parser`, `--enable-auto-tool-choice` และ parser `qwen3_xml` จาก package จริงก่อนดำเนินการต่อ
4. **ป้องกัน A40 OOM:** ก่อนติดตั้ง/ดาวน์โหลด/เริ่ม Coding คำนวณ lower bound จาก Phase 4 คือ 56.8 GiB BF16 weights + ประมาณ 1.5 GiB KV cache ที่ 16K/หนึ่ง sequence = 58.3 GiB ก่อน runtime overhead; อ่าน free/total VRAM จริงและตรวจซ้ำก่อนเริ่ม vLLM หลัง image stack ในโหมด `both`; A40 48GB จึงไม่ผ่านแน่นอน ไม่สรุปว่า 3.3B active parameters คือขนาดน้ำหนักทั้งหมด
5. **ไม่ดาวน์โหลดโมเดลเองทุกครั้ง:** Qwen download เป็น opt-in ด้วย `DOWNLOAD_CODING_MODEL=1`, ใช้ repo ที่ Phase 4 ยืนยันเท่านั้น และจะ skip เมื่อพบ completion marker + `config.json` + `.safetensors`; HF cache อยู่ใต้ `/workspace`
6. **ปิด image checkpoints ไว้:** ไม่เพิ่มชื่อไฟล์ checkpoint ที่ Phase 4 ไม่ได้ยืนยัน; คง `models.example.json` fail-closed; ComfyUI และ Bridge สามารถขึ้นเพื่อ health/integration check ได้ แต่ `/v1/models` จะไม่มีรายการใช้งานจนกว่าจะมี config ที่ผ่านการตรวจแยกต่างหาก
7. **ปิด public raw vLLM:** เอกสาร vLLM ระบุ API-key auth ครอบคลุมเฉพาะบาง endpoint จึงวาง Gateway ที่พอร์ต `8000`, vLLM bind `127.0.0.1:8002`; Gateway ตรวจ Bearer แบบ SHA-256 + `hmac.compare_digest`, allow-list route, จำกัด body 16 MiB, socket upload timeout 60 วินาที และ concurrency 8 workers; ใช้ `read1()` เพื่อส่ง SSE ที่พร้อมทันที ไม่รอ buffer เต็ม; ส่ง Secret เฉพาะให้ service ที่จำเป็น ไม่ export `.env` ทุกตัวให้ subprocess ทั้งหมด
8. **โหมด `both` ปิดโดยปริยาย:** ต้องตั้ง `ALLOW_BOTH_MODE=1` พร้อม benchmark marker `APPROVED_AFTER_REAL_GPU_TEST`; ถ้า vLLM/ComfyUI อยู่คนละสถานะ สคริปต์ปฏิเสธให้หยุดด้วย `stop.sh` แล้วเริ่มเป็นชุดเดียวกัน
9. **การ rollback/stop ปลอดภัย:** ไม่ใช้ Docker/systemd/sudo; ใช้ nohup/PID file; ตรวจ `/proc/<pid>/cmdline` ก่อนส่ง SIGTERM และตรวจซ้ำระหว่างรอ/ก่อน SIGKILL เพื่อป้องกัน PID reuse; เมื่อ PID ไม่ตรงจะไม่ kill และยังพยายามหยุด service อื่นต่อ; rollback เมื่อ start ล้มจะหยุดเฉพาะ process ที่เริ่มในรอบนั้นและหยุดย้อนลำดับ dependency
10. **Proxy timeout:** Phase 4 พบ RunPod HTTP Proxy 100 วินาที ขณะที่ Bridge synchronous timeout 280 วินาที; image mode จึงแจ้งเตือนชัดเจนและยังไม่ถือว่าพร้อม production สำหรับงานภาพนาน; ข้อจำกัด proxy ครอบคลุม Coding ด้วย — Gateway ส่ง SSE แบบ incremental แต่ไม่สามารถยกเลิกเพดาน Proxy ได้; coding completion ที่นาน/ไม่มีข้อมูลส่งนานอาจถูกตัด ต้องทดสอบ Proxy จริงและออกแบบ async/polling หรือ transport ที่เหมาะสมในเฟสที่แก้ API ต่อไป

### ค่าที่เฟสถัดไปต้องรู้
- RunPod image จาก Phase 4: `runpod/pytorch:2.8.0-py3.11-cuda12.8.1-cudnn-devel-ubuntu`; สคริปต์ตรวจ Python 3.11 และ `torch.cuda.is_available()` บน GPU ที่เลือกก่อนติดตั้ง
- ENV หลักใน `runpod/.env.example`: `STORAGE_PATH=/workspace`, `HF_HOME=/workspace/.cache/huggingface`, `MODEL_NAME=Qwen/Qwen3-Coder-30B-A3B-Instruct`, `MODEL_PATH=/workspace/models/Qwen3-Coder-30B-A3B-Instruct`, `COMFYUI_PATH=/workspace/ComfyUI`, `COMFYUI_OUTPUT_DIR=/workspace/ComfyUI/output`, `CODING_API_KEY`, `IMAGE_API_KEY`, `PORT=8000`, `VLLM_INTERNAL_PORT=8002`, `IMAGE_PORT=8001`, `COMFYUI_PORT=8188`, `GPU_INDEX=0`, `MAX_MODEL_LEN=16384`, `MAX_NUM_SEQS=1`
- Coding opt-in: `INSTALL_CODING_STACK=1`, `VLLM_VERSION=<release ที่ผู้ใช้ตรวจ parser เอง>`, `VLLM_GPU_MEMORY_UTILIZATION=<ผล benchmark จริง>`; `DOWNLOAD_CODING_MODEL=1` แยกต่างหาก; ค่าเริ่มต้นไม่ติดตั้ง vLLM/ไม่ดาวน์โหลดโมเดล
- Image/Bridge ENV ส่งตรงให้ process: `IMAGE_API_KEY`, `IMAGE_MODELS_CONFIG`, `IMAGE_REQUEST_TIMEOUT` (280), `IMAGE_COMFY_TIMEOUT` (240), `IMAGE_MAX_UPLOAD_BYTES` (12582912), `IMAGE_MAX_IMAGES` (4), `IMAGE_MAX_SIDE` (1536), `IMAGE_MAX_PIXELS` (1572864), `IMAGE_MAX_STEPS` (80), `IMAGE_CONCURRENCY` (1), `IMAGE_QUEUE_MAX` (4), `IMAGE_MASK_BLUR` (4), `COMFYUI_URL=http://127.0.0.1:8188`
- Gateway ENV: `CODING_API_KEY`, `VLLM_UPSTREAM_HOST=127.0.0.1`, `VLLM_INTERNAL_PORT=8002`, `VLLM_UPSTREAM_TIMEOUT=300`; Gateway ตรวจ Bearer ที่ public port และ vLLM bind loopback โดยไม่ตั้ง `--api-key` แยก
- พอร์ต public ที่ให้ตั้ง HTTP Proxy: `8000` (Gateway), `8001` (Bridge); **ห้าม expose `8002` หรือ `8188`**
- `COMFYUI_REF=master` ใช้เฉพาะการ clone ครั้งแรก; หาก checkout เดิมมีอยู่แล้วจะไม่ update revision อัตโนมัติ และ commit ที่ติดตั้งถูกบันทึกที่ `/workspace/runpod/comfyui-commit.txt`
- RunPod Proxy 100s ยังเป็นข้อจำกัดของ coding/image requests ที่ใช้เวลานาน; image Bridge ยัง synchronous 280s — ต้องแก้ Background Job + Polling/transport ก่อน production
- `both` ต้องสร้างไฟล์ `BOTH_MODE_BENCHMARK_FILE` (default `/workspace/runpod/BOTH_MODE_GPU_BENCHMARK_OK`) มีบรรทัด `APPROVED_AFTER_REAL_GPU_TEST` หลัง benchmark บน GPU ตัวเดียวกันจริง และตั้ง `ALLOW_BOTH_MODE=1`

### ผลตรวจเฟส 3 ในสภาพแวดล้อมนี้
- `bash -n runpod/setup.sh runpod/start.sh runpod/stop.sh` ผ่าน
- `python3 -m py_compile runpod/coding_gateway.py runpod/test_coding_gateway.py runpod/test_phase3_assets.py runpod/bridge/*.py` ผ่าน
- `python3 -m unittest runpod.test_coding_gateway runpod.test_phase3_assets -v`: **18 tests ผ่าน, 0 fail** (HTTP fake-vLLM รวม Bearer auth, route allow-list, health, SSE incremental streaming และ concurrency cap; static checks ของ paths, secrets, fail-closed config, mode guard, graceful stop)
- `python3 -m unittest discover -s runpod/bridge/test -v`: **52 tests ผ่าน, 0 fail**
- `node scripts/check-syntax.mjs`: ผ่าน (46 JS/MJS/CJS + 1 inline script)
- `npm test`: **234 tests, 228 pass, 0 fail, 6 skipped**
- ตรวจรูปแบบ `runpod/bridge/config/models.example.json` ด้วย `python -m json.tool`: ผ่าน; config ยังคง fail-closed
- ตรวจค้นรูปแบบ token/API key ที่พบบ่อย (`sk-`, `hf_`, `rpa_`, `kob_`) ใน runtime/deployment files (ไม่รวม test fixtures และ log ที่บันทึกตัวอย่าง): ไม่พบค่าที่ตรงรูปแบบ; `.env.example` มีเฉพาะ placeholders; พบ string ลักษณะ token จำลองใน unit-test fixtures เดิมเท่านั้น ไม่ใช่ Secret สำหรับใช้งานจริง
- ตรวจ `bash -n` ผ่าน; **เครื่องนี้ไม่มี `shellcheck` จึงยังไม่ได้รัน ShellCheck**

### สิ่งที่ยังไม่ได้ทำ / ยังยืนยันไม่ได้
- ไม่ได้สร้าง/สตาร์ต RunPod Pod, ไม่ได้ติดตั้ง requirements บน image จริง, ไม่ได้เรียก vLLM/ComfyUI จริง, ไม่ได้ดาวน์โหลด checkpoint, ไม่ได้วัด VRAM หรือทดสอบบน A40/RunPod GPU จริง เพราะสภาพแวดล้อมแก้ไข ZIP นี้ไม่มี `nvidia-smi` และไม่มี GPU
- vLLM minimum version และค่า GPU utilization ที่เหมาะสมยังไม่ยืนยัน; ผู้ใช้ต้องเลือก release/benchmark บน GPU ที่รองรับก่อนเปิด `INSTALL_CODING_STACK=1`
- Image model checkpoint ยังปิดไว้ทั้งหมดตาม Phase 4; Bridge/ComfyUI health ผ่านไม่ได้แปลว่าสร้างภาพได้
- RunPod HTTP Proxy 100s เทียบกับ Bridge 280s และ Studio 300s ยังไม่ได้แก้ในเฟสนี้; งานที่ใช้เวลานานอาจถูกตัดก่อน application timeout
- **ยังไม่ได้รัน ShellCheck** เพราะไม่มี executable ใน environment นี้; ได้ตรวจ Bash parser ด้วย `bash -n` เท่านั้น

### เอกสารอ้างอิง implementation
- ComfyUI official repository/install: https://github.com/Comfy-Org/ComfyUI
- Hugging Face CLI (`hf download`): https://huggingface.co/docs/huggingface_hub/guides/cli
- vLLM OpenAI-compatible server/API key notes: https://docs.vllm.ai/en/latest/serving/openai_compatible_server/
- vLLM tool calling (`qwen3_xml`): https://docs.vllm.ai/en/latest/features/tool_calling/
- RunPod ports/proxy: https://docs.runpod.io/pods/configuration/expose-ports
- รายละเอียด model/GPU/Network Volume อื่น ๆ ให้ดู `runpod/MODEL_SOURCES.md` (เฟส 4)


## ปรับจูนเฟส 3 เพิ่มเติม — RTX A6000 48GB / Official Qwen FP8 (25 พฤศจิกายน 2026)

**หัวข้อนี้ supersede ค่าบางส่วนใน handoff เฟส 3 ก่อนหน้า** หลังผู้ใช้แจ้งตัวเลือก GPU RunPod และเลือกแนวทางคุ้มค่าที่ RTX A6000 48GB

### ไฟล์ที่แก้/สร้างเพิ่มเติม
- `runpod/.env.example`: ตั้งค่า `MODEL_NAME=Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8`, `MODEL_PATH=/workspace/models/Qwen3-Coder-30B-A3B-Instruct-FP8`, `VLLM_VERSION=0.32.0`, `VLLM_CUDA_VARIANT=cu129`, `VLLM_GPU_MEMORY_UTILIZATION=0.88`, `MAX_MODEL_LEN=16384`, `MAX_NUM_SEQS=1`, `GPU_PROFILE=ampere_48gb`; opt-in install/download ยังปิดเป็น `0`
- `runpod/gpu_preflight.py`: ตรวจ architecture profile แบบ allow-list จาก compute capability; Ampere = W8A16 Marlin, Ada/Blackwell = native FP8-capable; ปฏิเสธ Turing/Hopper/architecture ที่ไม่อยู่ในโปรไฟล์, 32GB/24GB, profile mismatch, free VRAM ไม่พอ, Context/sequence นอกขอบเขต และ checkpoint id/quantization/shard ไม่ตรง
- `runpod/setup.sh`: pin vLLM 0.32.0 + `cu129`, ตรวจ Linux NVIDIA driver `>=575.51.03` ตาม CUDA 12.9 GA ก่อน install, ติดตั้งใน venv แยก, ตรวจ parser/flags และตรวจ model shards หลังดาวน์โหลด
- `runpod/start.sh`: อัปเดต default model/path และ profile ให้ตรงกับ FP8; คง preflight ก่อนเริ่ม vLLM และ loopback binding; แก้ comment ให้ตรงกับวิธี auth จริง (Gateway ตรวจ Bearer, raw vLLM loopback-only)
- `runpod/test_gpu_preflight.py`: เพิ่มเคส RTX A6000 Ampere/Marlin, RTX 6000 Ada, PRO 6000 Blackwell, ปฏิเสธ 32GB/24GB, Turing/Hopper/SM รุ่นที่ยังไม่ได้เตรียม, ตรวจ model config/shard
- `runpod/test_phase3_assets.py`: ตรวจค่า cu129/driver guard/FP8 repo/fail-closed image config
- `runpod/PHASE3_OPERATIONS_TH.md`: เขียนคู่มือใหม่ให้ตรงกับโปรไฟล์ A6000, ENV จริง, install, GPU alternatives, preflight และข้อจำกัด
- `runpod/MODEL_SOURCES.md`: เพิ่มหัวข้อ 7 เพื่อแก้ข้อสรุปเดิมเรื่อง Ampere FP8; Phase 4 เดิมแยก native FP8 W8A8 ไม่ออกจาก FP8 weight-only W8A16 Marlin

### การตัดสินใจและเหตุผล
1. เลือก RTX A6000 48GB (`ampere_48gb`) เป็น default ตามตัวเลือก/ราคาที่ผู้ใช้ให้มา; A6000 ใช้ compute capability Ampere และ vLLM FP8 weights แบบ W8A16 ผ่าน Marlin — ไม่ได้อ้างว่า Ampere มี native FP8 Tensor Cores
2. ใช้ official repo `Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8`; config ระบุ `model_type=qwen3_moe`, `quant_method=fp8`, `weight_block_size=[128,128]`; repo files รวมประมาณ 31.2 GB
3. vLLM `0.32.0` ถูก pin เป็น release ที่ตรวจ parser `qwen3_xml`, FP8 path และ wheel ที่มี ไม่ใช่ minimum version ที่ Qwen ประกาศ; parser ใช้คู่ `--enable-auto-tool-choice`
4. ตรวจพบภายหลังว่า vLLM 0.32.0 ใช้ CUDA 12.9 wheel (`cu129`) ตามเอกสารรุ่นดังกล่าว ไม่ใช่ `cu128` ตามค่าที่เคยตั้ง จึงเปลี่ยนเป็น `cu129` และเพิ่ม driver guard Linux `>=575.51.03` (เกณฑ์ conservative ตาม CUDA 12.9 GA); Base Image CUDA 12.8.1 ยังคงใช้กับ ComfyUI ใน environment แยก ส่วน vLLM ใช้ venv/torch CUDA 12.9 ของตน
5. Preflight estimate: weights จาก repo 31.2 GB ≈29.1 GiB; KV cache BF16 16K/1 seq ≈1.5 GiB; runtime reserve 4.5 GiB; guard รวม 35.1 GiB; minimum total VRAM 42 GiB; `gpu-memory-utilization=0.88`. ทั้ง runtime reserve และ budget เป็น heuristic ไม่ใช่ผล benchmark
6. RTX 6000 Ada 48GB ใช้ `ada_48gb`; RTX PRO 6000 Blackwell 48GB ใช้ `blackwell_48gb` เมื่อ compute capability ที่ตรวจได้ >=10.0; 5090/PRO 4500 32GB และ card <=24GB ถูกปฏิเสธ; MIG ยังต้องตรวจ runtime จริง
7. ในเวลาของ Phase 3 `both` ยังปิดจนกว่าจะผ่าน benchmark บน GPU เครื่องเดียวกัน และ image model config ยังคง fail-closed; สถานะ image model นี้ถูก supersede โดย Pony V6 profile ที่เพิ่มท้ายไฟล์

### ENV / ค่าที่เฟสถัดไปต้องใช้
- `MODEL_NAME=Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8`
- `MODEL_PATH=/workspace/models/Qwen3-Coder-30B-A3B-Instruct-FP8`
- `VLLM_VERSION=0.32.0`, `VLLM_CUDA_VARIANT=cu129`, NVIDIA Linux driver `>=575.51.03`
- Default GPU: RTX A6000 48GB, `GPU_PROFILE=ampere_48gb`; Ada 48GB ใช้ `ada_48gb`; Blackwell 48GB ใช้ `blackwell_48gb`
- `VLLM_GPU_MEMORY_UTILIZATION=0.88` (initial preflight value, NOT benchmark-confirmed); `MAX_MODEL_LEN=16384`; `MAX_NUM_SEQS=1`; `GPU_INDEX=0`
- `INSTALL_CODING_STACK=0` และ `DOWNLOAD_CODING_MODEL=0` ยังปิดเป็นค่าเริ่มต้น; ต้อง opt-in ด้วยตนเองหลังตรวจ driver/GPU/Network Volume
- พอร์ต unchanged: Gateway 8000, Bridge 8001, vLLM loopback 8002, ComfyUI loopback 8188

### ผลตรวจในสภาพแวดล้อมแก้ไข ZIP
- `node scripts/check-syntax.mjs` ผ่าน
- `npm test`: 234 tests — 228 passed, 0 failed, 6 skipped
- Bridge pytest/unittest suite: 52 passed, 0 failed
- Phase 3 GPU preflight + Gateway + static asset tests: 36 passed, 0 failed (เพิ่ม regression tests สำหรับ Turing และ architecture ที่ยังไม่รองรับ)
- `python3 -m py_compile` สำหรับ GPU preflight/Gateway/Bridge modules ผ่าน
- `bash -n runpod/setup.sh runpod/start.sh runpod/stop.sh` ผ่าน
- `shellcheck` ไม่มีใน environment นี้ จึงไม่ได้รัน ShellCheck

### สิ่งที่ยังไม่ได้ตรวจ
- ไม่ได้สร้าง RunPod Pod, ไม่ได้ยืนยัน driver >=575.51.03 บนเครื่องที่จะจอง, ไม่ได้ติดตั้ง `vLLM 0.32.0-cu129`, ไม่ได้ดาวน์โหลด/โหลด checkpoint และไม่ได้ benchmark A6000/Ada/Blackwell จริง
- 0.88, Context 16K, 1 sequence และ 35.1 GiB เป็นค่าตั้งต้นเพื่อ preflight ไม่ใช่ค่าที่รับรองว่ารันจริงได้; ถ้า preflight ผ่านก็ยังต้องทดสอบ model load และ latency บน GPU
- ไม่ได้เปิดใช้งาน Image AI checkpoint; ไม่มีโมเดลภาพ enabled ใน config ตัวอย่าง
- HTTP Proxy timeout 100 วินาที/Background Job + Polling ยังเป็นข้อจำกัดเดิม

## เฟส 5 — Security + ทดสอบ (25 พฤศจิกายน 2026) + อัปเดตเวอร์ชันเป็น 1.32.0

ขอบเขต: ตรวจและแก้เท่าที่จำเป็น ไม่เพิ่มฟีเจอร์ ผู้ใช้สั่งให้ bump เวอร์ชันในเฟสนี้ด้วย (แทนที่แผนเดิมที่เลื่อนไปเฟส 6)

### ตารางผลตรวจ
| # | รายการ | ผล | หลักฐาน |
|---|--------|-----|---------|
| 1 | guards.js ไม่ถูกแก้ให้อ่อนลง | ผ่าน | `cmp` กับ ZIP v1.31.0 เหมือนทุกไบต์; `test/guards.test.mjs` 15/15 ผ่าน |
| 2 | ไม่มี API Key/โทเค็นจริงใน HTML, JS ฝั่ง Browser, .env.example, runpod/ | ผ่าน | grep `sk-`, `kob_`, `hf_`, `rpa_`, `AKIA`, `ghp_`, `AIza` นอกไฟล์ test = 0 รายการ; `runpod/.env.example` มีแค่ `REPLACE_WITH_...` |
| 3 | Secret ไม่ถูกส่งกลับ Frontend | ผ่าน | ทุก endpoint ที่คืน providers (`/api/settings`, บันทึก, ลบ, auto-connect) ผ่าน `publicSettings()` ซึ่งตัด `apiKey` เหลือ `hasKey`/`keyTail` (4 ตัวท้าย) |
| 4 | Bridge: auth, constant-time, จำกัดไฟล์/ความละเอียด/จำนวนภาพ, ไม่รับ path, Error ไม่เปิดเผย Secret, Timeout, Queue | ผ่าน (เฉพาะ logic ที่ทดสอบได้) | อ่านโค้ด `auth.py`/`main.py`; unit test 52 รายการผ่าน; **`test_api.py` 9 รายการยังข้าม** เพราะเครื่องนี้ไม่มี fastapi/httpx |
| 5 | ComfyUI bind 127.0.0.1 เท่านั้น ไม่เปิด 8188 | ผ่าน | `start.sh` ใช้ `--listen 127.0.0.1`; log สุดท้ายระบุไม่เปิด proxy; ตรวจพอร์ตตายตัว 8000/8001/8002/8188 |
| 6 | stop.sh ไม่ลบอะไรใน /workspace/models | ผ่าน | `rm -f` ทุกจุดชี้เฉพาะ PID file; ไม่มี `rm -r`/`find -delete` |
| 7 | Provider เดิมยังทำงานตาม test เดิม | ผ่าน | Node 234 tests: 229 pass, 0 fail, 5 skipped (ตัวเลขเท่าฐานเดิม) |

### บั๊กที่พบและแก้ (1 รายการ)
- **API Key รั่วผ่าน argv**: `start.sh` ส่ง `IMAGE_API_KEY`/`CODING_API_KEY` ด้วย `env KEY=... cmd` ทำให้ Key ปรากฏใน `ps` และ `/proc/<pid>/cmdline` (อ่านได้โดยผู้ใช้อื่นในเครื่อง)
  แก้เป็น prefix assignment หน้า `start_service` (`IMAGE_API_KEY="$IMAGE_API_KEY" start_service bridge ...`) จึงอยู่ใน environ ของโปรเซสเดียวที่ต้องใช้เท่านั้น
  พิสูจน์ด้วยสคริปต์จำลอง: cmdline=0 ครั้ง, environ=1 ครั้ง, shell แม่ไม่ถูก export
  เพิ่ม regression test `test_api_keys_are_never_placed_in_process_arguments` และทำ negative control (ย้อนการแก้ → test ล้มจริง)

### ข้อสังเกตที่ไม่ได้แก้ (ความเสี่ยงต่ำ / ต้องตัดสินใจ)
- Bridge ยอมรับ `IMAGE_API_KEY` ≥16 ตัว แต่ `start.sh` บังคับ ≥32 และไม่รับ `REPLACE_*`; ถ้ารัน Bridge ตรงโดยไม่ผ่าน start.sh จะเข้มน้อยกว่า
- Gateway มี worker 8 ตัว และ `/health` ไม่ต้องใช้ Key จึงถูกยิงถี่ ๆ จนเต็มได้ (DoS ระดับเล็ก) — RunPod Proxy ช่วยกรองบางส่วน
- Gateway `log_message` เรียกค่าเริ่มต้นของ stdlib (ไม่มี Authorization/body ใน request line จึงไม่รั่ว แต่ comment เดิมเขียนเกินจริงเล็กน้อย)
- ปัญหาเดิมที่ยังค้าง: RunPod Proxy timeout 100 วินาที vs Bridge 280 วินาที vs Studio 300 วินาที (ต้องออกแบบ background job + polling)

### อัปเดตเวอร์ชัน
- `package.json` 1.31.0 → **1.32.0**; `public/index.html` meta `app-version` → 1.32.0; เพิ่มหมายเหตุใน `VERSION_DISPLAY.md`; `test/app-version.test.mjs` ผ่าน

### ผลรันทดสอบ
- `node scripts/check-syntax.mjs`: ผ่าน (46 ไฟล์ + 1 inline script)
- `node --test test/*.test.mjs`: 234 tests — 229 pass, 0 fail, 5 skipped
- `python3 -m unittest runpod.test_coding_gateway runpod.test_phase3_assets runpod.test_gpu_preflight`: 37 tests ผ่าน (เพิ่ม 1)
- Bridge `unittest discover`: 52 tests ผ่าน, 9 skipped (test_api.py)
- `bash -n runpod/*.sh`: ผ่าน

### ตรวจไม่ได้ในสภาพแวดล้อมนี้
- ไม่มี `shellcheck`, `fastapi`, `httpx`, `pytest`, ไม่มีเน็ต/GPU → `main.py` ยังไม่เคยถูกรันจริง ให้รัน `pip install -r runpod/bridge/requirements-dev.txt && pytest runpod/bridge` บน Pod/เครื่องที่ติดตั้งแล้ว
- ไม่ได้ทดสอบกับ RunPod/GPU จริง; ไม่ได้เปิดหน้าเว็บในเบราว์เซอร์จริง

### สำหรับเฟส 6
- เวอร์ชันเป็น 1.32.0 แล้ว (ไม่ต้อง bump ซ้ำ ยกเว้นต้องการ) ; ZIP ปลายทางควรตั้งชื่อ `AI-CODE-CHAT-v1_32_0-RunPod-final.zip`

## เฟส 7 — Diagnostics Export (25 พฤศจิกายน 2026) — v1.33.0

### ไฟล์ที่เพิ่ม
- `diagnostics.js` — AWS allow-list serializer, redactor, ring buffer ใน RAM, ENV booleans, RunPod payload sanitizer และ size cap
- `public/diagnostics-utils.mjs` — Browser error ring, device summary, Markdown/JSON export และการจำกัดขนาด JSON แบบ pretty-print โดยไม่ตัด JSON กลางไฟล์
- `runpod/bridge/diagnostics.py` — Bridge diagnostics แบบ best-effort สำหรับ packages, ComfyUI system stats/nodes/checkpoints, GPU/driver, disk/models, queue/timing และ log tails; อ่าน ComfyUI commit จากตำแหน่งเดียวกับที่ setup.sh เขียนไว้ใต้ `/workspace/runpod`
- `runpod/DIAGNOSTICS_GUIDE_TH.md` — คู่มือใช้หน้า Diagnostics, fields, authentication และ privacy
- `test/diagnostics.test.mjs`, `test/diagnostics-server.test.mjs`, `runpod/bridge/test/test_diagnostics.py`

### ไฟล์ที่แก้
- `server.js` — เพิ่ม `POST /api/diagnostics/report` และ `POST /api/diagnostics/self-test` อยู่หลัง GitHub session middleware เดิม, มี rate limit และเรียก RunPod ผ่าน `assertPublic` + `redirect: error`; ใช้ provider serializer allow-list และ redactor
- `studio.js` — เพิ่มการอ่านงาน Studio ล่าสุด 30 งานแบบ metadata; prompts/negative prompts opt-in และไฟล์ภาพ/มาสก์ไม่ส่งพิกเซล
- `public/index.html` — เพิ่มแผงวินิจฉัยระบบใน Settings, checkbox ข้อมูลส่วนตัว, self-test, สถานะ, preview, copy, ดาวน์โหลด Markdown/JSON; browser error capture
- `runpod/bridge/main.py` — เพิ่ม `GET /v1/diagnostics` ใช้ Bearer Key เดิมและ `Cache-Control: no-store`, timing/error ring
- `runpod/bridge/comfy_client.py` — เพิ่ม `/system_stats` และ `/object_info/{node}` probes; ตัด body/error details ออกจาก Comfy log
- `runpod/bridge/service.py` — expose queue slots สำหรับ diagnostics
- `runpod/coding_gateway.py` — เพิ่ม `GET /v1/diagnostics` แบบ Bearer-authenticated allow-list, GPU/disk/version/log/error diagnostics; ปิด default request-line logging
- `runpod/start.sh` — ส่ง `VLLM_PYTHON`, `RUNPOD_LOG_DIR`, `STORAGE_PATH` ให้ Gateway diagnostics
- `package.json`, `public/index.html`, `VERSION_DISPLAY.md` — bump เป็น `1.33.0`
- เพิ่ม/ขยาย tests ใน Node, Bridge HTTP/mock และ Gateway

### Routes / Authentication / fields
- AWS: `POST /api/diagnostics/report`, `POST /api/diagnostics/self-test`; ทั้งสองอยู่หลัง GitHub Login middleware เดิมและใช้ rate limit แยกต่อ user/IP
- Bridge: `GET /v1/diagnostics`; ต้อง `Authorization: Bearer IMAGE_API_KEY`
- Gateway: `GET /v1/diagnostics`; ต้อง `Authorization: Bearer CODING_API_KEY`
- AWS Report fields: app/version/build/time/Node/platform/uptime, ENV boolean statuses, Provider `{name,type,host,model,loadedModels,hasKey}`, Provider probe status/httpStatus/elapsedMs/errorCode, latest Studio metadata, browser/server errors, device capabilities, RunPod Bridge/Gateway allow-listed snapshots, self-test and findings
- Bridge fields: Python/FastAPI/Pillow/ComfyUI commit, GPU/driver/VRAM, workspace disk/models size, ComfyUI system stats/11 required nodes/checkpoints, configured model metadata, queue limits, timing, recent errors, filtered last 200 log lines/service
- Gateway fields: Python/vLLM versions, GPU/driver/VRAM, workspace disk/models size, recent errors, filtered last 200 log lines/service
- Self-test only on explicit user click: Coding chat completion with `max_tokens=16` and one forced tool; Image only with enabled model at 512x512 / 2 steps; otherwise says no enabled model; latency warning threshold 80s against documented RunPod Proxy 100s
- Prompts only when `includePrompts=true`; file reference/mask metadata only when `includeMediaMetadata=true`; image/mask pixels, chat history and project source/code never exported
- Reports are targeted below 1 MB; truncation is disclosed in `truncated`

### Security / decisions
- Field-by-field allow-list only; never serializes settings/provider/ComfyUI objects wholesale
- Known ENV/provider key values are passed to exact-value redactor; generic sk-/hf_/rpa_/kob_/ghp_/AIza/gsk_/xai-/nvapi-, Bearer, Authorization, JWT, URL query and URL password patterns are masked
- Redaction happens before ring-buffer storage; Bridge `DiagnosticsState` receives ENV secrets and `IMAGE_API_KEY` at construction; Gateway errors store only type/code, and log tails redact before export
- Server diagnostics rings remain memory-only; no report or secret is written to disk
- `guards.js` unchanged; Bridge/Gateway calls reuse protected channels; ComfyUI 8188 and raw vLLM 8002 remain loopback-only
- ComfyUI node probes are concurrent/best-effort and missing ComfyUI/nvidia-smi/node does not crash diagnostics; ComfyUI execution errors expose only filtered node/exception labels and safe error text in the diagnostics ring, never request inputs or tracebacks
- Automatic findings include missing required nodes, empty/no-ready image model config, enabled checkpoint not found, old CUDA 12.9 driver (<575.51.03), free VRAM <4 GiB and image duration near the 100-second Proxy limit
- Browser JSON export size cap measures pretty-printed JSON and preserves valid JSON rather than slicing serialized text

### Test results in local container
- `node scripts/check-syntax.mjs`: passed (50 JS/MJS/CJS + 1 inline script + package.json)
- Node full suite: 249 tests — 243 passed, 0 failed, 6 skipped
- Bridge full unittest discovery: 58 tests — 58 passed, 0 failed (รวม API/HTTP TestClient และ ComfyUI mock)
- Gateway full tests: 9 passed, 0 failed (รวมอยู่ใน Python RunPod test group)
- Phase 3/Asset/GPU preflight Python tests: 39 passed (รวม Gateway tests)
- Bridge/Gateway Python compile: passed
- `bash -n runpod/*.sh`: passed
- `python3 -m compileall -q runpod/bridge runpod/coding_gateway.py`: passed
- `shellcheck` is not installed in this environment; no ShellCheck claim

### ยังไม่ได้ตรวจ
- ไม่ได้เปิด AWS app ใน browser จริงหรือทดสอบ iPad UI ด้วย interactive browser
- ไม่ได้เรียก AWS/RunPod endpoint ของผู้ใช้จริง และไม่ได้ทดสอบ GitHub Login/Provider credentials บน deployment จริง
- ไม่ได้สร้าง RunPod Pod หรือทดสอบ GPU/ComfyUI จริง; diagnostics ที่ดึงจาก Pod จะต้องตรวจหลังผู้ใช้ Deploy
- `shellcheck` ไม่ได้ติดตั้งใน environment นี้; `bash -n` เป็นเพียง syntax check ไม่ใช่ ShellCheck
- Redactor เป็น defense-in-depth ไม่รับประกันการปกปิดข้อมูลที่ไม่อยู่ใน allow-list/pattern ทั้งหมด; คู่มือกำชับให้ผู้ใช้เปิดอ่านก่อนแชร์

## ตรวจสอบเฟส 7 และแก้บั๊ก — v1.33.1 (25 พฤศจิกายน 2026)

ตรวจจาก ZIP v1.33.0 เทียบกับ v1.32.0 (diff ทุกไฟล์ที่เปลี่ยน) และรันชุดทดสอบซ้ำ; `guards.js` ยังเหมือนเดิมทุกไบต์; `start.sh` ต่างจากเดิมเพียง 1 บรรทัด (ส่ง VLLM_PYTHON/RUNPOD_LOG_DIR/STORAGE_PATH) และการแก้ Key-ไม่อยู่ใน-argv จากเฟส 5 ยังอยู่ครบ

### บั๊กที่พบและแก้ (3 รายการ ทั้งหมดพิสูจน์ด้วยการรันจริงก่อนแก้)
1. **Log tail ถูกตัดผิดด้าน:** `redactDiagnosticText` ตัดผลลัพธ์ที่ 2400 ตัวอักษรแรกเสมอ ทำให้ log จาก Bridge/Gateway (200 บรรทัด ~20,000 ตัวอักษร) เหลือเฉพาะส่วนเก่าสุด และบรรทัดล่าสุดซึ่งมีค่าที่สุดหายไป (วัดจริง: input 11,199 → output 2,400, บรรทัดสุดท้ายคือ line-085 จาก 400)
   แก้: เพิ่ม option `{max, tail}` ให้เก็บส่วนท้าย สูงสุด 12,000 ตัวอักษร และทิ้งบรรทัดแรกที่อาจขาดครึ่งเพื่อไม่ให้ Secret ที่ถูกตัดครึ่งหลุด
2. **ReDoS ใน redactor:** regex ล้างค่าฟิลด์ private (`prompt`, `content`, ...) ใช้ `(?:\\.|[^"])*` ที่กำกวม ข้อความที่มีเครื่องหมายคำพูดไม่ปิดตามด้วย `\` จำนวนมากทำให้เวลาเพิ่มเกือบทวีคูณ (32 ตัว = 50 ms และเพิ่มขึ้นเรื่อย ๆ) ข้อมูลเข้ามาจากข้อความ error ของ Provider, log จาก Pod และ error ฝั่ง Browser จึงทำให้ event loop ของ Node ค้างได้
   แก้: เปลี่ยนเป็น `[^"\\]` (ไม่กำกวม) และจำกัดความยาวอินพุตก่อนรัน regex (20,000 / 40,000 สำหรับ tail) ทดสอบ 100,000 ตัวอักษรเสร็จใน < 500 ms
3. **รายการ Secret ถูกเขียนทับต่อคำขอ:** route `/api/diagnostics/report` ใช้ `splice` แทนที่อาร์เรย์ Secret ที่ใช้ร่วมกัน เมื่อมีหลายผู้ใช้/หลายคำขอพร้อมกัน Key ของอีกคนอาจหลุดจากตัวกรองระหว่างที่คำขอแรกยัง await อยู่
   แก้: ใช้ `createSecretRegistry` แบบสะสม (ไม่ลบค่าเดิม) และไม่รวมค่าที่สั้นกว่า 8 ตัวอักษร (กัน ENV อย่าง `FOO_KEY=1` ทำให้ตัวเลข 1 ในรายงานถูกแทนที่ทั้งหมด)

### เทสต์ที่เพิ่ม (4 รายการใน test/diagnostics.test.mjs)
tail เก็บบรรทัดใหม่สุด, ไม่มี ReDoS ที่ 40/5,000/100,000 ตัว, ยังล้างฟิลด์ private รวม escaped quote ได้, registry สะสมข้ามผู้ใช้และข้ามค่าสั้น

### ข้อสังเกตที่ไม่ได้แก้
- Bridge เปลี่ยน `log.exception` เป็น `log.error` (ไม่มี traceback) เพื่อความเป็นส่วนตัว ทำให้ debug error ภายในยากขึ้น มีแค่ชื่อชนิด exception ใน Diagnostics
- `serverErrors` มาจาก `console.error` ทั้งโปรเซส ข้อความจาก Provider ที่สะท้อนพรอมต์กลับมาแบบไม่มีรูปแบบ `prompt:` อาจรอดตัวกรองและปรากฏในรายงาน แม้ไม่ได้ติ๊กรวมพรอมต์ (ผู้ใช้ควรอ่านรายงานก่อนส่งตามที่เอกสารกำชับ)
- Markdown ใช้ code fence ```json ถ้า log มี ``` กลางข้อความ รูปแบบจะเพี้ยน (ข้อมูลไม่หาย)
- ไม่ได้รัน Bridge/Gateway diagnostics กับ ComfyUI/GPU/ nvidia-smi จริง

### ผลทดสอบ (เครื่องตรวจ ไม่มี fastapi/httpx)
- `node scripts/check-syntax.mjs` ผ่าน, Node ทั้งชุด ผ่านทั้งหมด 0 fail
- Python RunPod 39 tests ผ่าน; Bridge 58 tests ผ่าน, 10 ข้าม (test_api/HTTP ต้องมี fastapi จึงยังไม่ได้รันที่นี่ เฟส 7 รายงานว่าผ่านในสภาพแวดล้อมของเขา)

## เพิ่ม image profile Pony V6 — 26 พฤศจิกายน 2026

### สิ่งที่เปลี่ยน
- เพิ่ม `pony-v6` เป็น default image profile สำหรับการใช้งานส่วนตัวที่ไม่สร้างรายได้; เก็บ SDXL Base ไว้เป็นโมเดลทั่วไป/fallback
- เพิ่ม preset clip skip 2, score tags, sampler และค่าเริ่มต้นที่อ้างอิง model card; quickstart ตรวจ SHA-256 ของ `v6.safetensors` ก่อนเลือกโมเดล
- เพิ่ม `merge_image_model.py` เพื่ออัปเดต default model โดยรักษา model entries อื่นใน runtime config
- อัปเดตคู่มือ RunPod และ model source ให้ระบุขนาด checkpoint, license จำกัด monetized inference และข้อเท็จจริงว่ายังไม่ทดสอบ GPU จริง
- แก้บันทึก Phase 4 ให้เป็นประวัติการไม่เปิดโมเดลตอนที่ยังไม่ได้ยืนยันแหล่ง/สิทธิ์ โดยไม่เก็บข้อสรุปเรื่องอายุผู้ใช้ไว้ในเอกสาร

### ผลตรวจในเครื่องนี้
- RunPod static/GPU/Gateway tests: 46 ผ่าน
- Image profile/config tests: 5 ผ่าน
- Bridge tests: 58 ผ่าน, 10 ข้ามเพราะ optional FastAPI/TestClient dependencies ไม่มี
- `bash -n`, Python compile, JSON validation และ `node scripts/check-syntax.mjs`: ผ่าน

### ยังไม่ยืนยัน
- ไม่มีไฟล์ checkpoint ใน ZIP; ต้องดาวน์โหลดรุ่น V6 จากหน้าโมเดลและวางใน ComfyUI checkpoints
- ไม่ได้เชื่อมต่อ RunPod, โหลดน้ำหนัก, สร้างภาพบน GPU หรือทดสอบ public proxy; ต้องตรวจ health check และสร้างภาพจริงหลังติดตั้งบน Pod
