# AI Code Chat

แชตและทำงานกับโค้ดใน GitHub พร้อม Studio สำหรับสร้างภาพ แก้ภาพ และวิดีโอ เว็บกับ GPU รันแยกเครื่องกันได้

## เริ่มใช้ภาพบน RunPod

เลือก **RunPod PyTorch** ที่มี Python 3.11 หรือ 3.12 และ CUDA ใช้ GPU NVIDIA Ampere ขึ้นไปที่มี VRAM ระดับ **16 GB** ขึ้นไป แนะนำ 24 GB ขึ้นไปกับ RAM 48 GB ต่อ **Network Volume 60 GB ขึ้นไป** ที่ `/workspace` และเปิด **HTTP 8001** เท่านั้นสำหรับ Bridge

วางบรรทัดนี้ใน Terminal ของ Pod ใช้ซ้ำได้ทั้งเครื่องใหม่และเครื่องเดิม

```bash
ref=main; curl -fsSL --retry 3 "https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/$ref/runpod/bootstrap.sh" | bash -s -- "$ref"
```

ระหว่างทดสอบสาขา PR ให้เปลี่ยน `ref=main` เป็น `ref=codex/runpod-image-bootstrap` คำสั่งดึงโค้ด ติดตั้ง ComfyUI และ Bridge ดาวน์โหลด Qwen Rapid AIO v23 และตรวจ SHA-256 ให้อัตโนมัติ โดยไม่ดาวน์โหลด Wan

1. ใน **Studio → ตั้งค่าโมเดล → เชื่อม GPU** ใส่ Pod ID เพื่อดูความคืบหน้า
2. รอ Terminal ตรวจบริการและ RunPod Proxy ผ่าน แล้วคัดลอก API Key ลงช่อง Key กด **ทดสอบ / รีเฟรชโมเดล**
3. เลือกโหมดภาพ พิมพ์คำสั่งเพื่อสร้างภาพ หรือแนบภาพต้นฉบับหนึ่งภาพพร้อมบอกสิ่งที่ต้องการแก้ไข

อ่าน [คู่มือ RunPod ภาษาไทย](runpod/IMAGE_QUICKSTART_TH.md) สำหรับพื้นที่จริง การเปลี่ยน Pod การกู้คืน และวิธีตรวจผล

## รันเว็บไซต์

ใช้ Node.js 22 ขึ้นไป ตั้ง `ADMIN_PASSWORD` ผ่าน environment ก่อนรัน `npm ci` และ `npm start` เปิด [หน้าแอดมิน](http://localhost:3000/admin/coding) แล้วเพิ่ม Provider ในการตั้งค่า ดูตัวเลือกอื่นใน [.env.example](.env.example) เก็บคีย์จริงในระบบ Secrets ของเครื่องที่รันเว็บ

| งาน | คู่มือ |
| --- | --- |
| เขียนโค้ดกับ AI | [GitHub Agent](GITHUB_AGENT_TH.md) · [Local workspace](LOCAL_FILE_AGENT.md) · [ความจำโปรเจกต์](PROJECT_MEMORY_GUIDE.md) |
| จัดการ Studio | [สิทธิ์และเครดิต](PUBLIC_STUDIO_SETUP_TH.md) · [คลังภาพ](IMAGE_VAULT_RELEASE_TH.md) · [Manga](MANGA_STUDIO_GUIDE_TH.md) |
| จัดการ GPU | [Bridge API](runpod/bridge/README.md) · [คิวงาน](runpod/ASYNC_IMAGE_JOBS_TH.md) · [หน่วยความจำ](runpod/ADAPTIVE_GPU_TH.md) · [Local Worker](local-worker/README_TH.md) |
| ติดตั้งเว็บ | [Cloudflare Free](CLOUDFLARE_FREE_TH.md) · [Cloudflare Containers](CLOUDFLARE_DEPLOY_TH.md) · [AWS](DEPLOYMENT_ROOT_TH.md) |

## ตรวจสอบโค้ด

ใช้ `npm run check`, `npm test` และ `npm run build` สำหรับเว็บ สำหรับ Bridge ติดตั้ง `runpod/bridge/requirements-dev.txt` ใน Python venv แล้วรัน `python -m pytest runpod/bridge/test runpod/test_*.py -q` ดูขั้นตอน CI ใน [workflow](.github/workflows/ci.yml) และ [วิธีทดสอบบน GPU](runpod/benchmark/README_TH.md)
