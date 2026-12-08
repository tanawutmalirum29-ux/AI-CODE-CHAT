# Local GPU Worker สำหรับ Windows 11, Linux และ WSL2

ใช้ GPU ที่บ้านกับ AI-CODE-CHAT ผ่าน Bridge เดียวกับ RunPod โดยเก็บโมเดลและผลลัพธ์ไว้ในโฟลเดอร์ที่คุณเลือก สคริปต์ชุดนี้ไม่ต้องใช้ `/workspace` หรือ Network Volume และไม่ดาวน์โหลด checkpoint ใหม่โดยอัตโนมัติ

**สถานะการทดสอบ:** มี automated tests สำหรับการเลือกโปรไฟล์ การตรวจทรัพยากร การรักษาไฟล์เดิม การตรวจตัวตน process และคิวภาพ แต่ยังไม่ได้รัน inference บน GPU จริงหรือทดสอบติดตั้งบน Windows 11 จริงในสภาพแวดล้อมพัฒนานี้ ความพร้อมจาก `doctor` เป็นการตรวจ CUDA/ไฟล์/CLI ไม่ใช่การรับประกันว่าโมเดลจะพอดีหน่วยความจำ

CI `windows-latest` สำหรับ Python 3.11 ทดสอบ lifecycle lock, การเขียนไฟล์แบบ atomic, ตัวตน process และ parse PowerShell wrappers ตรวจผลของ commit ที่ใช้งานใน [GitHub Actions](https://github.com/tanawutmalirum29-ux/AI-CODE-CHAT/actions/workflows/ci.yml); งานนี้ไม่ติดตั้ง ComfyUI/CUDA และไม่ใช่ผลทดสอบ GPU หรือการติดตั้งจริงบน Windows 11

## สิ่งที่ต้องมี

- Python **3.11** และ Git สำหรับติดตั้ง Bridge/moderation dependencies ตามรุ่นที่โครงการใช้งาน
- NVIDIA driver ที่ทำงานกับ CUDA PyTorch ของ ComfyUI ได้ ตรวจด้วย `nvidia-smi`
- ComfyUI พร้อม CUDA PyTorch เดิม หรือเลือก CUDA wheel จากตัวเลือกติดตั้งทางการของ [PyTorch](https://pytorch.org/get-started/locally/)
- ไฟล์ `qwen-rapid-aio-nsfw-v23` ที่คุณมีสิทธิ์ใช้งานอยู่แล้ว และพื้นที่สำหรับผลภาพ/คิวโดยมี headroom อย่างน้อย 1 GiB
- RAM 32–64 GB เป็นเป้าหมายสำหรับ VRAM 8–16 GB ไม่ใช่เงื่อนไขรับรอง: ดู RAM ที่เหลือจริงและขนาด checkpoint โดยเฉพาะ AIO ซึ่งรวมหลายส่วน

WSL2 ต้องมองเห็น GPU จากภายใน WSL ก่อนเริ่ม ไม่ต้องติดตั้ง NVIDIA Linux kernel driver ซ้ำใน WSL; อ้างอิง [คู่มือ CUDA on WSL ของ NVIDIA](https://docs.nvidia.com/cuda/wsl-user-guide/index.html) เลือกเก็บโมเดลบน filesystem ที่มีพื้นที่เพียงพอและ benchmark disk I/O ของตำแหน่งนั้นด้วย

## 1. ติดตั้งโดยใช้โมเดลและ ComfyUI ที่มีอยู่

ตัวเลือก `--models` ต้องชี้โฟลเดอร์ที่มีโฟลเดอร์ย่อย `checkpoints/` ไม่ใช่ไฟล์ checkpoint ไม่จำเป็นต้องย้ายหรือทำสำเนาโมเดล สคริปต์สร้าง `extra-model-paths.yaml` เพื่อให้ ComfyUI อ่านจากตำแหน่งเดิม และตรวจ path ปลอดภัยก่อนอ่าน metadata

### Windows 11

เปิด PowerShell ใน repository:

```powershell
py -3.11 local-worker/worker.py setup --storage "D:\AI-Worker" --models "D:\ComfyUI\models" --comfy-path "D:\ComfyUI" --comfy-python "D:\ComfyUI\.venv\Scripts\python.exe" --checkpoint "v23/Qwen-Rapid-AIO-NSFW-v23.safetensors"
py -3.11 local-worker/worker.py doctor --storage "D:\AI-Worker"
py -3.11 local-worker/worker.py start --storage "D:\AI-Worker"
```

ถ้าใช้ ComfyUI Windows portable ให้ระบุ Python embedded ที่ใช้รัน ComfyUI จริงใน `--comfy-python` ไม่ใช่ Python ของระบบ ชื่อ `--checkpoint` เป็นชื่อสัมพัทธ์ภายใต้ `checkpoints/` ใช้ `/` แม้อยู่บน Windows

มี `setup.ps1`, `doctor.ps1`, `start.ps1`, `stop.ps1`, `status.ps1`, `update.ps1` เป็น wrapper หากนโยบาย PowerShell ของเครื่องไม่อนุญาตรันสคริปต์ ให้ใช้คำสั่ง `py -3.11 ...` โดยตรง ไม่จำเป็นต้องลดนโยบายความปลอดภัยของเครื่อง

### Linux / WSL2

```bash
PYTHON_BIN=python3.11 bash local-worker/setup.sh \
  --storage "$HOME/AI-Worker" \
  --models "$HOME/ComfyUI/models" \
  --comfy-path "$HOME/ComfyUI" \
  --comfy-python "$HOME/ComfyUI/.venv/bin/python" \
  --checkpoint 'v23/Qwen-Rapid-AIO-NSFW-v23.safetensors'
PYTHON_BIN=python3.11 bash local-worker/doctor.sh --storage "$HOME/AI-Worker"
PYTHON_BIN=python3.11 bash local-worker/start.sh --storage "$HOME/AI-Worker"
```

หากไม่มี ComfyUI เดิม ให้ละ `--comfy-path` และ `--comfy-python`: installer จะ clone ComfyUI ลง data directory และสร้าง venv แยก หาก Python หลักไม่มี CUDA PyTorch ต้องเลือก `--torch-index-url` อย่างชัดเจนจาก `cu126`, `cu128`, `cu130` ที่สคริปต์อนุญาตและตรงกับ driver/รุ่น torch ที่ต้องการ เช่น:

```bash
python3.11 local-worker/worker.py setup --storage "$HOME/AI-Worker" \
  --models "$HOME/MyModels" --torch-index-url https://download.pytorch.org/whl/cu128
```

ตัวอย่าง cu128 ไม่ได้เหมาะกับทุก driver ให้ตรวจจากหน้า PyTorch ทางการก่อนเลือก สคริปต์ไม่เปลี่ยน CUDA wheel ให้เองเมื่อใช้ environment ที่ทำงานอยู่แล้ว หลังติดตั้ง dependencies จะตรวจ CUDA ซ้ำตอน `doctor/start` และอ่าน `main.py --help` จาก ComfyUI รุ่นที่ติดตั้งก่อนใช้ CLI flags

## 2. ไฟล์และการตั้งค่า

ใน `--storage` จะมี:

| ไฟล์/โฟลเดอร์ | หน้าที่ |
|---|---|
| `worker.json` | ตำแหน่ง ComfyUI, Python, โมเดล, port, memory mode และ timeout เพิ่มเติม |
| `models.json` | mapping ของ model ID ไปยัง checkpoint เดิม; รักษา Qwen 4 steps, CFG 1.0, euler_ancestral, beta |
| `bridge-api-key.txt` | Secret สุ่มสำหรับ Authenticated Bridge; เปิดอ่านเองเมื่อจะตั้งค่า Studio แล้วเก็บเป็นความลับ |
| `extra-model-paths.yaml` | mapping ไปยังโมเดลเดิม โดยไม่คัดลอกไฟล์ |
| `jobs/images/` | ฐานข้อมูล Job ID, idempotency, input และผลภาพที่บันทึกอย่างถาวร |
| `jobs/videos/` | metadata และผลวิดีโอถาวร; วิดีโอที่ถูกตัดระหว่าง restart ไม่เริ่ม sampling ซ้ำเอง |
| `comfy-output/`, `comfy-temp/` | output/temp ของ ComfyUI เมื่อรองรับตัวเลือกตำแหน่ง; Bridge จัดการเฉพาะผลของตน |
| `logs/` | log สำหรับวิเคราะห์ในเครื่อง; อาจมีข้อมูลจาก custom nodes จึงไม่ควรนำขึ้น public |
| `runpod/resource-profile.json` | โปรไฟล์และ CLI flags ที่ใช้กับ ComfyUI ที่เริ่มรอบล่าสุด |
| `runpod/preflight-profile.json` | ผลตรวจใหม่จาก `doctor` แยกจากโปรไฟล์ของ process ที่กำลังทำงาน |

บน Linux ใช้สิทธิ์ private directory/file; Windows installer จำกัด ACL ของ data directory ให้บัญชีที่ติดตั้ง สคริปต์ไม่แสดง API key และไม่ใส่ key ใน command line ของ process

แก้ `memory_mode` ใน `worker.json` ได้เป็น `auto` (ค่าเริ่มต้น), `maximum_compatibility`, `balanced`, `maximum_performance` แล้วหยุด/เริ่ม worker ขณะไม่มีงาน CLI policy ไม่สามารถเปลี่ยนกลาง sampling ได้ การเปลี่ยนตัวเลือกต่อ request จะแสดง `restart_required` หากแตกต่างจาก policy ที่ process ใช้จริง อ่าน [Adaptive GPU](../runpod/ADAPTIVE_GPU_TH.md) สำหรับรายละเอียด

ค่าเพิ่มเติมใน `bridge_env` เช่น:

```json
{
  "IMAGE_JOB_MAX_SECONDS": "14400",
  "IMAGE_JOB_LOAD_TIMEOUT": "3600",
  "IMAGE_JOB_PROCESSING_TIMEOUT": "10800",
  "IMAGE_JOB_NO_PROGRESS_TIMEOUT": "1800",
  "IMAGE_JOB_STORAGE_MAX_BYTES": "10737418240",
  "GPU_HOURLY_RATE": "0"
}
```

เปลี่ยนเฉพาะตัวแปรที่รองรับ `IMAGE_JOB_*`, `GPU_HOURLY_RATE`, `PUBLIC_NSFW_THRESHOLD` โดย launcher ยังคงบังคับ loopback, model paths และ job directory ของ worker ไม่ให้ถูกแทนด้วยค่าจาก `bridge_env`

## 3. เชื่อมจากมือถือหรือ iPad

เส้นทางคือ **มือถือ/iPad → เว็บ AI-CODE-CHAT → HTTPS/Private Tunnel → Authenticated Bridge → ComfyUI loopback**

1. เปิดคอมพิวเตอร์และ worker ทิ้งไว้ ตรวจ `status` และ `doctor`
2. นำเฉพาะ `127.0.0.1:8001` ของ Bridge ออกผ่าน HTTPS reverse proxy หรือ Private Tunnel ที่คุณควบคุมอยู่แล้ว ห้าม port-forward `8188` หรือเปิด ComfyUI โดยตรง
3. ใน Studio ของผู้ดูแล กำหนด GPU endpoint เป็น `https://your-worker-domain.example/v1` แล้วใส่ค่าจาก `bridge-api-key.txt` ในช่อง key คีย์เก็บที่เซิร์ฟเวอร์ AI-CODE-CHAT ไม่ส่งกลับไป browser
4. ตรวจ `/health`, รายการโมเดล และ diagnostics ก่อนเริ่มภาพแรก ใช้ Async Image Jobs ที่ Bridge ประกาศรองรับ
5. ปิดแท็บบนมือถือแล้วกลับมาที่ประวัติงานได้ คอมพิวเตอร์และบริการต้องยังทำงาน; sleep/hibernate/ไฟดับไม่ใช่การประมวลผลต่อเนื่อง

คู่มือนี้ไม่สร้าง tunnel/บัญชีหรือซื้อบริการให้เอง ใช้ระบบ HTTPS/private network ที่มีอยู่ ตัวอย่างสำหรับคนที่มี SSH server ของเว็บอยู่แล้วคือ reverse tunnel ที่ **bind ฝั่ง server เฉพาะ loopback**:

```bash
ssh -N -R 127.0.0.1:18001:127.0.0.1:8001 your-user@your-existing-web-server
```

จากนั้นตั้ง reverse proxy HTTPS ของ server ไปที่ `127.0.0.1:18001` โดยคง `Authorization` header และไม่ log key หรือ request body; ตรวจ firewall/auth ของ server ตามปกติ SSH server ต้องอนุญาต forwarding ตาม policy เดิม

หาก AI-CODE-CHAT backend อยู่บนเครื่องเดียวกับ worker และจะใช้ `http://127.0.0.1:8001/v1` ต้องเปิด `ALLOW_PRIVATE_URLS=1` บน **server ที่เชื่อถือได้เท่านั้น** เพราะเป็นการอนุญาต private endpoint โดยเจตนา ในกรณีใช้คีย์จาก environment เพิ่ม hostname แบบเจาะจงใน `EXTRA_ALLOWED_HOSTS` และชื่อตัวแปร `*_API_KEY` ใน `EXTRA_ENV_KEYS` ด้วย การเชื่อม GPU แบบกรอก URL บนมือถือใช้ HTTPS เป็นแนวทางหลัก

## 4. เริ่ม หยุด และอัปเดต

```bash
python3.11 local-worker/worker.py status --storage "$HOME/AI-Worker"
python3.11 local-worker/worker.py stop --storage "$HOME/AI-Worker"
git pull --ff-only
python3.11 local-worker/worker.py update --storage "$HOME/AI-Worker"
python3.11 local-worker/worker.py start --storage "$HOME/AI-Worker"
```

บน Windows ใช้ `py -3.11` และ path ของคุณแทน `python3.11`/`$HOME` การอัปเดต Bridge ไม่เปลี่ยน ComfyUI revision, ไม่ลบโมเดล และไม่เขียนทับ `worker.json`/`models.json` การอัปเดต ComfyUI แยกเป็นงานที่ต้องหยุด worker และตรวจความเข้ากันได้ของ custom nodes ก่อน

`stop` ตรวจ PID, เวลาเริ่ม process และชื่อ script ทุกครั้งเพื่อป้องกันส่งสัญญาณไปยัง process อื่น กรณีอัปเดต Bridge ขณะที่ทำงานอยู่จะหยุด/เริ่มเฉพาะ Bridge และคง ComfyUI กับโมเดลที่โหลดไว้ การกู้คืนงานภาพหลัง Bridge restart ตรวจ executor/history ที่มีอยู่; หาก ComfyUI/Pod restart และ sampling หายไป จะแจ้งว่าล้มเหลว ไม่กล่าวอ้าง resume sampling step เดิม

## 5. เมื่อหน่วยความจำไม่พอ

เริ่มด้วย Auto และ batch 1 โดยรักษาความละเอียดและค่าโมเดลเดิม หาก CUDA OOM จะคืนทรัพยากรและ retry ภายใต้เพดานที่ตั้งไว้ โดยไม่ลด resolution, steps หรือ quantize weights เอง

- ปิดโปรแกรมอื่นที่กิน VRAM/RAM ตรวจ available RAM ที่ WSL/container ให้จริง
- เลือก Maximum Compatibility แล้วหยุด/เริ่ม worker หากจำเป็นต้องใช้ offload policy แบบอนุรักษ์หน่วยความจำมากขึ้น
- เปิด `cpu_vae: true` ใน `worker.json` ได้เมื่อ installed ComfyUI รองรับและ RAM พอ จะช้าลง; ไม่ใช่การเพิ่ม RAM ให้ไม่จำกัด
- VAE tiling เป็นตัวเลือกที่ต้องยอมรับก่อน เพราะภาพอาจแตกต่างเล็กน้อยบริเวณ tile; ไม่แก้ internal reference encode ของ Qwen node โดยอัตโนมัติ
- ถ้า model loading ใช้ RAM เกินความจุจริง ต้องใช้ RAM/GPU เพิ่มหรือฮาร์ดแวร์อื่น สคริปต์ไม่สร้าง swap file หรือใช้ SSD เป็น RAM ให้เอง

การยกเลิกงานระหว่างประมวลผลต้องใช้ ComfyUI ที่รองรับการยกเลิกตาม prompt ID แบบ atomic (`/api/jobs/{prompt_id}/cancel`) ถ้ารุ่นเก่ารองรับแค่ interrupt ทั้งเครื่อง Bridge จะไม่เสี่ยงยกเลิกงานคนอื่น แต่กัน slot ไว้จนยืนยันว่า prompt จบแล้วและรายงาน cleanup pending ให้ตรวจ/อัปเดต ComfyUI ก่อนใช้งานต่อ

## 6. วัดผลจริง

ใช้ [GPU benchmark](../runpod/benchmark/benchmark.py) กับโมเดลเดียวกันที่ 512, 768, 1024 แยก cold/warm, reference edit และภาพต่อเนื่อง รวมทั้งบันทึก VRAM/RAM, จำนวนงานสำเร็จ/ล้มเหลว และราคาต่อชั่วโมงจริง ค่า peak เป็นการสุ่มวัดการใช้งานทั้ง GPU/ระบบ ไม่ใช่ CUDA allocator peak เฉพาะโมเดล ค่า offload count ที่ไม่มี instrumentation จะเป็น unknown ไม่ใช่ศูนย์สมมติ
