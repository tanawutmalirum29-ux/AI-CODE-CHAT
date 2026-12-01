# เริ่มใช้ GPU ภาพ/วิดีโอบน RunPod

RunPod ใช้ ComfyUI/Bridge ชุดเดียวสำหรับภาพและวิดีโอ; งานเข้า GPU ทีละงานและ Bridge สลับโมเดลให้อัตโนมัติ. Qwen checkpoint ยังต้องมีอยู่บน Network Volume; Wan 2.2 weights ดาวน์โหลดแยกด้วยสคริปต์

1. สร้าง Pod (GPU 24 GB ขึ้นไป, image ที่มี Python 3.11 + CUDA/PyTorch, Network Volume mount ที่ `/workspace`, เปิดพอร์ต HTTP **8001** และ `8888`)
2. แตก ZIP ไว้ที่ `/workspace/AI-CODE-CHAT`
3. วาง checkpoint ที่ `/workspace/ComfyUI/models/checkpoints/v23/Qwen-Rapid-AIO-NSFW-v23.safetensors`
4. รันคำสั่งเดียวเพื่อติดตั้ง ComfyUI + Bridge และตั้งค่า Qwen:
   ```bash
   bash /workspace/AI-CODE-CHAT/runpod/image_quickstart.sh
   ```
5. ตอนจบจะพิมพ์ **ลิงก์** กับ **Key** — ดูใหม่ได้ด้วย `cat /workspace/AI-CODE-CHAT/runpod/CONNECT_IMAGE.txt`
6. ในแอป: Studio → **🔌 เชื่อม GPU** → แถว “ภาพ” วางลิงก์ (หรือแค่ Pod ID) + Key → **บันทึก & ทดสอบ**
7. หากต้องการวิดีโอ ให้ตรวจพื้นที่ว่าง 18 GiB แล้วรัน `bash /workspace/AI-CODE-CHAT/runpod/install-wan-video-model.sh`; กลับไปหน้า `/admin` กดดึงโมเดลและเลือก Wan 2.2 สำหรับโหมดวิดีโอ

## หมายเหตุ

- พอร์ต `8001` เป็น public proxy ของ RunPod, `8188` เป็น ComfyUI ภายใน Pod
- ถ้า Pod เกิดใหม่ Pod ID เปลี่ยน → แก้ลิงก์ในกล่อง “เชื่อม GPU” และใส่ Key ใหม่
- Qwen checkpoint ต้องปรากฏในรายการ Checkpoint ของ ComfyUI และมี `TextEncodeQwenImageEditPlus`, `EmptySD3LatentImage`, `ConditioningZeroOut`; หากไม่ครบ quickstart จะหยุดหรือ Bridge จะแจ้ง error โดยไม่ fallback ไปโมเดลอื่น
- script ติดตั้ง Wan ไม่สั่งเริ่ม/หยุด Pod และไม่ลบไฟล์เดิม; Pod ที่เปิดค้างคิดค่าบริการตามอัตรา RunPod
