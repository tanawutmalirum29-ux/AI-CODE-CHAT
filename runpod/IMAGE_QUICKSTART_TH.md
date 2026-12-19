# เปิดระบบภาพบน RunPod

## ก่อนเปิด Pod

- เลือก RunPod PyTorch ที่มี CUDA, torch, torchvision, Python 3.11 หรือ 3.12, git, curl และ util-linux
- เกณฑ์ที่ตัวติดตั้งใช้คือ NVIDIA Ampere ขึ้นไป (compute capability 8 ขึ้นไป) ระดับ 16 GB หรือมากกว่า ขั้นต่ำ 15,000 MiB และว่าง 12,000 MiB ก่อนเริ่ม พร้อม RAM ว่างอย่างน้อย 24 GiB ตัวอย่างเช่น RTX A4000 16 GB ที่ต้องใช้ offload แนะนำ RTX 3090/4090 24 GB ขึ้นไป และ RAM 48 GB ขึ้นไป เกณฑ์นี้เป็นเงื่อนไขตรวจเครื่อง ยังไม่มีผลวัด inference ขั้นต่ำบน GPU จริง
- ต่อ Network Volume **60 GB ขึ้นไป** ที่ `/workspace` ตอนสร้าง Pod ครั้งแรกต้องว่างอย่างน้อย 36.5 GiB (ประมาณ 39.2 GB) รวมพื้นที่สำรองติดตั้ง 10 GiB ควรเผื่อไฟล์งานและ cache เพิ่ม ตัวติดตั้งตรวจว่าเป็น mount ที่เขียนได้ ให้เลือก Network Volume ในหน้า RunPod เพื่อเก็บข้อมูลหลังย้ายเครื่อง
- เปิด **Expose HTTP Ports → 8001** สำหรับ Bridge ให้ ComfyUI ใช้ `127.0.0.1:8188` ภายในเครื่องเท่านั้น ใช้ Volume กับ Pod ที่ทำงานทีละเครื่อง

## วางใน Terminal เพียงบรรทัดเดียว

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash
```

ใช้คำสั่งเดียวกันเมื่อหยุดแล้วเปิด Pod อีกครั้งหรือย้ายไปใช้ Volume เดิม ไม่ต้องอัปโหลด ZIP

1. สคริปต์ตรวจ mount และใช้ lock กันการติดตั้งพร้อมกัน ดึง GitHub ไปที่ `/workspace/runpod/source` การอัปเดตใช้ fast-forward และหยุดหากพบไฟล์ที่แก้ไขใน Git ทำงานแยกจากโฟลเดอร์เดิม `/workspace/AI-CODE-CHAT`
2. ตรวจ GPU, VRAM, RAM ตามข้อจำกัด container, CUDA kernel, Python, พื้นที่และพอร์ต
3. ตรวจ [ComfyUI v0.49.3](https://github.com/Comfy-Org/ComfyUI/tree/a75193d3fb7218b5bc53d8be6f2542a6cbcc5def) กับ dependencies ของสอง venv ใช้โหนดในรุ่นนี้ทั้งหมด รวมถึง `TextEncodeQwenImageEditPlus` จึงปิดการโหลด custom nodes ภายนอกในโหมด Bootstrap
4. ดาวน์โหลด [Qwen Rapid AIO v23 ของ Phr00t](https://huggingface.co/Phr00t/Qwen-Image-Edit-Rapid-AIO/tree/691024f438640508f8aa86414863fc15edfb8a84/v23) ตามโปรไฟล์เดิมของเว็บ ผู้เผยแพร่ระบุ Apache 2.0 ไฟล์สาธารณะปกติไม่ต้องมี Token หากจำเป็นให้ตั้ง RunPod Secret ชื่อ `HF_TOKEN` แบบ read-only โดยไม่ใส่ในคำสั่งหรือ Git
5. ตรวจคิวและเปิดบริการ ตรวจ `/health` และ `/v1/models` ทั้งกรณีไม่มี Key และมี Key ตรวจ checkpoint กับโหนดสร้างและแก้ภาพ
6. ตรวจ RunPod Proxy แล้วจึงแสดง URL, Pod ID, ชื่อโมเดล และ API Key ใน Terminal เก็บหน้าจอนี้เป็นความลับ การผ่านขั้นนี้ยืนยัน API และโมเดลในรายการ การโหลด weights และประมวลผล GPU เกิดเมื่องานแรกเข้าคิว

## เมื่อพอร์ต 8001 หรือ 8188 ถูกใช้งาน

หากต้องการหยุดบริการอื่นที่กำลังฟังพอร์ตเหล่านี้ ให้ใช้คำสั่งนี้เฉพาะบน Pod ของคุณ งานที่ยังไม่บันทึกในบริการที่ถูกหยุดอาจหายได้

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | RUNPOD_FORCE_PORTS=1 bash
```

ตัวติดตั้งเว้นบริการที่จัดการอยู่แล้ว ตรวจ PID จาก socket ใน Pod และส่ง SIGTERM ก่อน หากยังฟังพอร์ตเดิมหลัง 4 วินาทีจะส่ง SIGKILL โดยเว้น PID 1, SSH และ Jupyter หากระบุเจ้าของไม่ได้หรือบริการเปิดกลับเอง ให้ตรวจการตั้งค่า Template ของ Pod

## เชื่อม Studio และทดสอบ

ในเว็บที่อัปเดตเป็นรุ่นนี้ เปิด **Studio → ตั้งค่าโมเดล → เชื่อม GPU** แล้วกรอก Pod ID เพื่อดูขั้นติดตั้งและเปอร์เซ็นต์ดาวน์โหลด ระหว่างติดตั้งพอร์ต 8001 จะแสดงเฉพาะสถานะผ่าน `/health` อาจขาดการติดต่อสั้น ๆ ระหว่างเปลี่ยนเป็น Bridge เมื่อ Terminal แสดง Key ให้กรอกแล้วกด **ทดสอบ / รีเฟรชโมเดล** หากย้าย Pod ให้เปลี่ยน ID และใส่ Key อีกครั้ง เว็บจะไม่ส่ง Key ที่บันทึกไว้ไปยังโฮสต์ใหม่เอง

เลือก `qwen-rapid-aio-nsfw-v23` ทดสอบสร้างภาพด้วย “กาน้ำชาสีขาวบนโต๊ะไม้” แล้วแนบภาพที่ได้พร้อมสั่ง “เปลี่ยนกาน้ำชาเป็นสีฟ้า” ตรวจว่าทั้งสองงานได้ภาพกลับมาและภาพหลังแก้ตามคำสั่ง การวัดเวลาและ VRAM ดูได้ที่ [คู่มือ benchmark](benchmark/README_TH.md)

ตัวติดตั้งใช้ค่าเดิม 4 steps, CFG 1, euler_ancestral, beta และ batch 1 คิวภาพและวิดีโอใช้ GPU ร่วมกันทีละงาน ระบบเลือกโปรไฟล์ตามทรัพยากรจริง คืนหน่วยความจำก่อนสลับโมเดล และจำกัดการลองใหม่เมื่อ OOM โดยไม่ลดความละเอียดเอง ภาพใหญ่ยังอาจใช้หน่วยความจำเกินได้ วิดีโอใช้ได้เมื่อมีไฟล์ Wan ครบแล้ว หากต้องการเพิ่มภายหลังใช้ [ตัวติดตั้ง Wan แยก](install-wan-video-model.sh)

## ไฟล์และการกู้คืน

| รายการ | ตำแหน่งหรือวิธีแก้ |
| --- | --- |
| โมเดล | `/workspace/ComfyUI/models/checkpoints/v23/Qwen-Rapid-AIO-NSFW-v23.safetensors` ขนาด 28,431,840,023 ไบต์ |
| SHA-256 | `fdb919fc81bea63f13759967fc92c9118142e5c70d4e6795199233a35eefa233` |
| การเชื่อมต่อหลุด | เก็บไฟล์ `.part` เพื่อต่อจากไบต์เดิม รันบรรทัดเดิมหากลองอัตโนมัติครบแล้ว ไฟล์เสียจะแยกเป็น `.invalid-*` เพื่อป้องกันข้อมูลสูญหาย |
| คีย์ | `/workspace/runpod/source/runpod/.env` สิทธิ์ 600 ระบบใช้คีย์เดิมจาก `/workspace/AI-CODE-CHAT/runpod/.env` เมื่อพบในการย้ายครั้งแรก |
| Cache และงาน | `/workspace/.cache` และ `/workspace/runpod/jobs` |
| บริการหยุด | ตัวดูแลเริ่มโปรเซสใหม่และเพิ่มเวลารอสูงสุด 60 วินาที ดู `/workspace/logs/comfyui.log` และ `/workspace/logs/bridge.log` งานที่ถูกตัดกลางการประมวลผลอาจต้องส่งใหม่ |
| รีสตาร์ตเอง | รอคิวว่าง ใช้ `bash /workspace/runpod/source/runpod/stop.sh image` แล้ววางบรรทัดติดตั้งเดิม การหยุดแบบนี้ไม่แตะบริการแชต |
| HTTP 401/403 | ตรวจว่าใส่ API Key ของ Bridge ถูกเครื่อง โดยแยกจาก RunPod API Key และ HF_TOKEN |
| Proxy ตอบ HTTP 403 | หากใช้รุ่นเก่าที่ส่งชื่อไคลเอนต์ Python เริ่มต้น ให้รัน Bootstrap จาก main อีกครั้ง หากยังเกิดปัญหา ตรวจสิทธิ์เข้าถึง HTTP Proxy ของ Pod |
| Proxy ไม่ตอบ | ตรวจว่า Pod ทำงานและเปิด HTTP 8001 แล้ว รันซ้ำเพื่อทดสอบอีกครั้ง หากพอร์ตชน สคริปต์จะไม่หยุดโปรเซสที่ไม่รู้จัก |

## ดูความคืบหน้าระหว่างติดตั้ง

ขั้น 3 แสดงชื่อชุดแพ็กเกจ เวลาที่ผ่านไป และจำนวนครั้งที่ pip เรียกเขียนข้อมูลทุก 15 วินาทีบน Linux หากอ่านได้จาก /proc ตัวเลขนี้รวมไฟล์ชั่วคราวด้วย เปิด Terminal อีกแท็บแล้วใช้ `watch -n 5 curl -fsS http://127.0.0.1:8001/health` เพื่อดูเวลาช่วง setup และเปอร์เซ็นต์ช่วงดาวน์โหลดหรือตรวจโมเดล

เครื่องใหม่ที่เขียน /opt ได้และเหลือพื้นที่อย่างน้อย 10 GiB ใช้ /opt/runpod-image-venvs บน Container Disk เพื่อลดการเขียนไฟล์เล็กผ่าน Network Volume เมื่อ Container Disk ถูกล้างจะสร้าง venv ใหม่ โดยโมเดลและแคช pip ยังอยู่บน /workspace หากเคยติดตั้ง venv สำเร็จบน /workspace/venvs หรือพื้นที่เครื่องไม่พอ ระบบใช้ venv บน Volume ต่อ
