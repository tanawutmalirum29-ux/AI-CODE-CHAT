# รายงานตรวจสอบ v1.56.0 — Adaptive GPU และ Async Image Jobs

วันที่ตรวจสอบ: **8 ธันวาคม 2026** เริ่มจาก `main` commit `7ab18fccea1d7e75da24742550bb6511bce229a7` (v1.55.17) ผลด้านล่างเป็นการรันจริงในสภาพแวดล้อมพัฒนา Linux; ไม่มี NVIDIA GPU เชื่อมต่อ

## ขอบเขตที่พัฒนา

พัฒนาเส้นทาง browser → Node Studio → authenticated FastAPI Bridge → single ComfyUI executor → durable result → Studio history ครอบคลุม generation/edit/inpaint, owner isolation, สิทธิ์/เครดิต/การตรวจเนื้อหา, timeout, restart และ output cleanup ไม่เปลี่ยน Provider ภายนอกให้ใช้ protocol เฉพาะของ Bridge

รักษา Qwen v23 และค่าหลัก 4 steps / CFG 1.0 / euler_ancestral / beta / batch 1 ไม่ quantize ลด precision, resolution หรือ steps อัตโนมัติ ตัวเลือก VAE tiling ปิดโดยค่าเริ่มต้น

## ผลทดสอบซอฟต์แวร์

| การตรวจ | ผลที่รันจริง |
|---|---|
| Baseline Node ก่อนแก้ | 414 ผ่าน, ข้าม 1, ล้มเหลว 0 |
| Baseline Python ก่อนแก้ | 90 ผ่าน |
| Node regression หลังแก้ | 433 ผ่าน, ข้าม 1, ล้มเหลว 0 (434 tests) |
| Python Bridge + RunPod assets regression | 189 ผ่าน และ 9 subtests ผ่าน, ล้มเหลว 0; 45.77 วินาที ก่อนเพิ่มกรณี Windows console signal อีก 1 รายการ |
| Local Worker หลังแก้ Windows console scope | 9 ผ่านบน Linux; CI รันชุดนี้บน Windows แยก รวมตรวจ PowerShell parser |
| Cost aggregation หลังแก้ missing-duration/first-load | 6 ผ่าน; ไม่ใช้เวลาที่ขาดไปคำนวณต้นทุนต่อภาพเป็นเลขต่ำกว่าจริง |
| Benchmark runner/comparison/cost รอบสุดท้าย | 21 ผ่าน รวม resume workload/hardware identity, quality validation และ billing persistence |
| Syntax/undeclared-name QA | ผ่าน รวม inline scripts และ version metadata |
| Amplify build | ผ่าน, compute bundle 4.9 MiB, 25 runtime/package entries |
| Python compilation และ shell syntax | ผ่าน |
| Browser Chromium 151.0.7922.34 | ผ่านที่ 390×844, 820×1180, 1180×820, 1440×1000 |
| Benchmark `--plan` | ผ่าน; รายงาน `measurement_status: not_run`, `gpu_results: null` |

Node ที่ข้ามหนึ่งรายการคือ integration ไปยัง Image Vault Worker deployment จริงที่ต้องมี endpoint/token โดยเฉพาะ ไม่ใช่กรณี async image ที่ถูกข้าม การทดสอบ Worker source revision ที่ CI ตรึงไว้ยังอยู่ใน regression suite

Python มี dependency deprecation warnings จาก AnyIO pytest plugin, Starlette/httpx test client และ websockets legacy import ไม่มี test failure จาก warnings เหล่านี้ CI รัน Python 3.11 และ Node 22 แยกจากเครื่องพัฒนาซึ่งใช้ Python 3.12 และ Node 24 เพิ่ม Windows Runner สำหรับ Local Worker file locking/atomic writes/PID ownership และ parse PowerShell wrappers โดยไม่ติดตั้ง ComfyUI/CUDA พร้อมกำหนด psutil ใน development dependencies เพื่อไม่ให้ Linux CI ข้ามการตรวจ PID ให้ดูผลของ commit ที่ส่งใน [GitHub Actions](https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT/actions/workflows/ci.yml) และ PR โดยตรง; ผล local ไม่ใช้แทนสถานะ CI

คำสั่งหลัก:

```bash
npm ci --no-audit --no-fund
npm run check
npm test
npm run build
python3 -m pip install -r runpod/bridge/requirements-dev.txt
python3 -m pytest runpod/bridge/test runpod/test_phase3_assets.py runpod/test_image_model_config.py -q
python3 runpod/benchmark/benchmark.py --plan
```

Browser smoke ใช้ `node scripts/check-gpu-ui.mjs` หลังติดตั้ง optional Playwright/Chromium สำหรับทดสอบ ไม่เพิ่ม Playwright เป็น production dependency มี `CHROMIUM_EXECUTABLE_PATH` สำหรับ browser binary ที่มีอยู่ การตรวจหน้าใช้ HTTP server/หน้าเว็บจริงร่วมกับ fixture สำหรับ GPU telemetry และ catalog จึงไม่ถือเป็นการสร้างภาพบน GPU

## สิ่งที่ทดสอบในเส้นทางใหม่

- Detection/profile ใช้ fixture หลายขนาด VRAM, actual free RAM/VRAM, cgroup, unsupported driver options และ CLI support; ตรวจว่าไม่แอบส่ง quality/dtype flags
- Durable image job, key replay/conflict, key recovery หลัง submit response หาย, network reconnect และ retry download โดยไม่สร้างภาพซ้ำ
- ปิด/เปิด Studio และ restart Node: ทดสอบ **Node จริง → HTTP FastAPI จริง → fake ComfyUI ที่ระบุชัด** แล้วตรวจว่า executor ได้ prompt เพียงครั้งเดียว
- Restart Bridge, surviving executor/history, durable completed output, queued work, executor loss, missing saved input และการไม่อ้าง sampling resume เมื่อ prompt หาย
- คิวร่วม image/video, model switching, output/cache reuse, failed-load cache uncertainty และ process lock
- Queued/running cancellation, foreign owner/prompt, unconfirmed cleanup/quarantine และ restart ระหว่างรอยกเลิก
- แยก queue/load/process/no-progress/network/download/max-duration policies; หลักฐาน GPU activity ไม่ข้าม hard maximum
- CUDA OOM retry แบบจำกัด คง quality/seed; missing node/model, disk full, system pressure และ unsupported dtype/architecture
- Storage reservation รวมหลายงาน, result retention, idempotency tombstone, traversal/symlink/hardlink refusal และ cleanup เฉพาะ output ที่เป็นเจ้าของ
- Public authorization, admin TOTP regression, moderation, credit reservation ยาวกว่างาน, revoked permission และไม่เปิดเผย key ใน status/diagnostics/history
- Generic Provider regression, owner headers เฉพาะ first-party video Bridge และ progress null ที่ไม่ถูกแปลงเป็น 0% ปลอม
- Responsive advanced settings: saved GPU provider จริง, Auto default, 4 memory options, tiling ปิด และไม่มี browser JavaScript error

ตัวจำลอง executor ใช้เพื่อพิสูจน์ API/concurrency/persistence/error handling เท่านั้น ไม่พิสูจน์คุณภาพภาพ ความเร็ว หรือปริมาณหน่วยความจำของ Qwen จริง

Windows CI รอบแรกพบว่า console event ของ child ที่ไม่ได้สร้าง process group อาจไปรบกวน shell ที่ใช้ console ร่วมกัน แก้ให้บันทึก group ID เฉพาะ `_spawn` ที่สร้าง group เองและใช้ `CTRL_BREAK_EVENT` เฉพาะ record ที่ยืนยัน PID/เวลาเริ่ม/script/group ตรงกัน ส่วน record เก่าหรือไม่มี group ใช้การหยุดเฉพาะ PID มี regression ที่ทำให้การส่ง console event ไปยัง child แบบเดิมเป็น test failure ไม่ปิดหรือข้ามกรณีนี้เพื่อให้ CI ผ่าน

## ยังไม่ได้ทดสอบกับฮาร์ดแวร์/บริการจริง

| เป้าหมาย | สถานะ |
|---|---|
| RTX 2000 Ada 16 GB + RAM 31 GB บน RunPod | ยังไม่ได้รัน inference หรือ benchmark |
| GPU 8 / 12 / 16 / 24 / 32 / 48 GB | มี runner/matrix พร้อม; ยังไม่มีผลวัดจริง |
| GPU 96 GB ขึ้นไป | ทดสอบกติกาเลือก profile ด้วย fixture; ยังไม่มี hardware result |
| Windows 11 / PowerShell lifecycle | มี launcher และตรวจ portable logic; ยังไม่ได้ติดตั้งบน Windows จริง |
| WSL2 CUDA และ iPad/Safari จริง | ยังไม่ได้ตรวจเครื่องจริง; browser smoke เป็น Chromium viewport emulation |
| Public RunPod proxy / AWS production / HTTPS tunnel ของผู้ใช้ | ไม่ได้ Deploy หรือเรียก production credentials ในงานพัฒนา |

Benchmark เตรียม 36 งานต่อเครื่อง: 512×512, 768×768, 1024×1024 × generation/edit/inpaint × first request และงานต่อเนื่องอีก 3 ครั้ง ใช้ model/settings/seed เดียวกันและตรวจ quality metadata/ขนาดผลจริง แยก cold/warm ตามสถานะ cache ที่สังเกตได้ ไม่ถือ first request ว่าต้องเป็น cold เสมอ อ่าน [คู่มือ Benchmark](benchmark/README_TH.md)

## ข้อจำกัดที่มีผลต่อการใช้งาน

1. **16 GB VRAM + 31 GB RAM ยังไม่ใช่ความเข้ากันได้ที่รับรองแล้ว** ต้องวัดกับ checkpoint จริงและ RAM ที่ container เหลือจริง หาก working set เกินทรัพยากรที่มีจะรายงานข้อจำกัด ไม่ลดคุณภาพให้ผ่าน
2. **Launch memory policy เปลี่ยนกลาง ComfyUI process ไม่ได้** คำขอที่เลือกต่างจาก policy ที่เริ่มไว้จะแสดง restart-required ต้องเปลี่ยนในช่วง idle OOM retry คืน cache/reprobe และแนะนำ policy ใหม่ตามที่ทำได้จริง
3. **ComfyUI รุ่นเก่าที่ไม่มี atomic cancellation ตาม prompt ID** ไม่สามารถรับประกันหยุดงานกำลังรันได้โดยไม่เสี่ยงกระทบผู้อื่น จึงถือ slot เป็น cleanup pending จนยืนยันหยุด ผู้ดูแลอาจต้องจัดการ executor; ไม่มีการปิด Pod ที่คิดค่าเช่าให้เอง
4. **Bridge restart ต่างจาก Pod/ComfyUI restart** ต่อการติดตามได้เมื่อ prompt เดิมยังมีชีวิตหรือผลถูกบันทึกแล้ว ไม่รองรับ sampling checkpoint resume หลัง executor สูญหาย
5. **Telemetry มีขอบเขตการวัด** Peak RAM/VRAM เป็น sample ทั้งระบบ/device รวมโปรแกรมอื่น อาจพลาด spike; loader-node time อาจไม่รวม lazy load; offload counter/เปอร์เซ็นต์ที่ไม่มีข้อมูลจริงเป็น unknown
6. **Durability ต้องมี storage ที่เหมาะสม** ต้องรักษา Studio DATA_DIR, SESSION_SECRET และ Bridge job directories; SQLite WAL ต้องใช้ filesystem ที่รองรับ locking/fsync ของ worker เดียว ไม่ใช้ directory เดียวร่วมหลาย Pod/host
7. **วิดีโอ** เพิ่ม persistence/owner/cancel ฝั่ง Bridge และแชร์ slot แต่ legacy Studio video adapter ยังไม่มี durable Node-side recovery เทียบเท่า async images; ไม่อ้างว่าคุณสมบัติกู้คืนใหม่ของภาพครอบคลุมวิดีโอทั้งหมด
8. **Merge ไม่ใช่ Deploy** ต้องตรวจ `/api/meta/version`, capabilities และ smoke บน endpoint จริงหลังผู้ดูแล deploy เว็บ/worker รุ่นใหม่ จึงยืนยันระบบ production ได้

## ไฟล์ที่เกี่ยวข้อง

ดูรายการเปลี่ยนทั้งหมดใน PR; ส่วนหลักแบ่งตามหน้าที่ดังนี้:

| ส่วน | ไฟล์หลัก |
|---|---|
| Studio/server | `studio.js`, `server.js`, `bridge-image-jobs.js`, `public-access.mjs`, `diagnostics.js` |
| หน้าเว็บ | `public/index.html`, `public/home.html`, `public/studio-job-utils.mjs` |
| Async Bridge | `runpod/bridge/main.py`, `image_jobs.py`, `job_store.py`, `service.py`, `comfy_client.py`, `settings.py`, `errors.py`, `params.py` |
| Hardware/memory | `runpod/bridge/resource_manager.py`, `diagnostics.py`, `workflows.py` |
| Video/output/statistics | `runpod/bridge/video_service.py`, `output_cleanup.py`, `benchmark_stats.py` |
| Deployment | `runpod/setup.sh`, `start.sh`, `stop.sh`, `update-bridge.sh`, `.env.example`, `bridge/requirements.txt` |
| Local Worker | `local-worker/worker.py`, setup/doctor/start/stop/status/update `.sh` และ `.ps1` |
| Benchmark | `runpod/benchmark/benchmark.py`, `compare.py`, `README_TH.md` |
| Tests/CI | `.github/workflows/ci.yml`, `scripts/check-gpu-ui.mjs`, `test/studio-async-jobs.test.mjs`, `test/studio.test.mjs`, `runpod/bridge/test/` |
| Version/docs | `package.json`, `package-lock.json`, `README.md`, `VERSION_DISPLAY.md`, คู่มือ Thai ใน RunPod/Local Worker และ `.gitignore` |

ไฟล์ Qwen model profile เดิมและ weights ไม่ถูกเปลี่ยน โมเดล, runtime database, API keys และภาพที่สร้างไม่ถูกบรรจุใน commit
