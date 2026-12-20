# AI Code Chat

แชตและทำงานกับโค้ดใน GitHub พร้อม Studio สำหรับสร้างภาพ แก้ภาพ และวิดีโอ เว็บกับ GPU รันแยกเครื่องกันได้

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

OpenAI-compatible API: `http://127.0.0.1:8000/v1` สำหรับเครื่องเดียวกัน หากเว็บอยู่คนละเครื่องให้ใช้เครือข่ายส่วนตัวหรือ proxy ที่มีการยืนยันตัวตน ห้ามเปิด Ollama สู่สาธารณะโดยตรง

สถานะ: เพิ่มระบบเคลียร์ Pod ร่วมแล้ว ยังไม่ได้ยืนยันการดาวน์โหลด checkpoint และทดสอบบน RunPod GPU จริงหรือการเชื่อมต่อหน้าเว็บ

## เริ่มใช้ AI เพื่อนสนิทและวิเคราะห์ภาพบน RunPod

### Qwen3-VL-8B Instruct Abliterated

แนะนำ GPU VRAM 24 GB, RunPod PyTorch, Ollama รุ่นที่รองรับ Qwen3-VL และ Network Volume ที่ `/workspace`

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/qwen3-vl-8b-abliterated.sh | bash
```

สคริปต์ติดตั้ง Ollama หากยังไม่มี ดาวน์โหลดโมเดล สร้างบุคลิกเพื่อนภาษาไทยชื่อ `wut-friend` ตั้ง Context 16,384 tokens และ temperature 0.8 ตรวจความสามารถ Vision และส่งคำขอทดสอบข้อความและภาพ โดยต้องตรวจความถูกต้องของคำตอบเอง

- โมเดลเก็บที่ `/workspace/runpod/vision-friend/models` ไม่ลบโมเดลเนื้อเรื่องเดิม
- OpenAI-compatible API: `http://127.0.0.1:8000/v1` ชื่อโมเดล `wut-friend`
- ใช้ระบบเคลียร์ Pod ร่วมกับ 14B/32B อัตโนมัติ หากต้องการเปลี่ยนพอร์ต API ให้ใช้ `VISION_PORT=8002 bash` แทน `bash` ท้ายคำสั่งติดตั้ง (ยังเคลียร์พอร์ต 8000/8001 เช่นเดิม)
- API รับเฉพาะ localhost; ใช้เครือข่ายส่วนตัวร่วมกับ proxy ที่ยืนยันตัวตนสำหรับเว็บภายนอก ไม่เปิด Ollama สู่สาธารณะโดยตรง
- รองรับข้อความและภาพที่ระดับโมเดล ไม่ใช่ระบบสร้างภาพหรือสนทนาด้วยเสียง

สถานะ: เพิ่มสคริปต์ใน GitHub แล้ว ยังไม่ได้ทดสอบบน RunPod GPU จริงหรือยืนยันการแนบภาพจากหน้าเว็บ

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
