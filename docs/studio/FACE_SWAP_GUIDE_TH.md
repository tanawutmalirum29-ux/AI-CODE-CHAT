# คู่มือโหมดสลับใบหน้า (Studio · v1.30.1)

## วิธีใช้
1. ⚙ ตั้งค่า → เพิ่มคีย์ของ **Replicate** หรือ **fal.ai** (เลือกเทมเพลต "🎭 …สลับหน้า"), เชื่อม **FaceFusion Cloud GPU** ตาม [คู่มือ FaceFusion Cloud GPU](../providers/FACEFUSION_CLOUD_SETUP_TH.md) หรือใช้คีย์ OpenAI / Gemini ที่มีอยู่
2. เปิด 🎨 Studio → แท็บ **🎭 สลับหน้า** → เลือก Provider และโมเดล (กด "โหลดโมเดล" ได้)
3. ช่อง ① **ใบหน้าต้นทาง** = ใบหน้าที่จะนำไปใช้ · ช่อง ② **ภาพเป้าหมาย** = ภาพที่จะถูกเปลี่ยนใบหน้า (PNG/JPG/WebP); เมื่อเลือก FaceFusion รองรับเป้าหมาย MP4/WebM สูงสุด 128 MB
4. ติ๊กยืนยันสิทธิ์ → กด **สลับหน้า** (ผลลัพธ์ขึ้นในฟีด ดาวน์โหลด หรือกด "🎭 ใบหน้า / 🎯 เป้าหมาย" เพื่อนำไปสลับต่อ)

## โมเดลที่รองรับ
| Provider | โมเดลตัวอย่าง | ฟิลด์ที่ส่ง (เป้าหมาย / ใบหน้า) |
|---|---|---|
| Replicate | `codeplugtech/face-swap`, `noahgsolomon/face-swap` | `input_image` / `swap_image` |
| fal.ai | `half-moon-ai/ai-face-swap/faceswapimage` | `target_image_url` / `source_face_url` |
| fal.ai | `fal-ai/face-swap` | `base_image_url` / `swap_image_url` |
| FaceFusion Cloud GPU | `hyperswap_1a_256` (ค่าเริ่มต้น), `inswapper_128`, `ghost_1_256` ฯลฯ | FaceFusion headless Worker API (ภาพ/วิดีโอ) |
| OpenAI-compatible / Gemini | `gpt-image-1`, `gemini-2.5-flash-image` ฯลฯ | ส่งภาพ 2 ใบ + คำสั่ง (ช่องข้อความใช้เพิ่มคำสั่งได้) |

- โมเดล Replicate/fal อื่นพิมพ์ชื่อเองได้ ระบบใช้ชื่อฟิลด์เริ่มต้นของเจ้านั้น; ถ้าโมเดลใช้ชื่อฟิลด์ต่างออกไปให้เพิ่มใน `SWAP_PROFILES` (`public/studio-utils.mjs`)
- FaceFusion ต้องมี GPU Worker แยกต่างหาก ดูขั้นตอนใน [คู่มือ FaceFusion Cloud GPU](../providers/FACEFUSION_CLOUD_SETUP_TH.md); Base URL ต้องเป็น HTTPS และใช้ API Key ให้ตรงกับ Worker; ถ้าใช้ env key ต้องอนุญาต hostname ผ่าน `EXTRA_ALLOWED_HOSTS`
- ชื่อฟิลด์ตรวจจากหน้า API ของแต่ละโมเดล ณ เวลาที่เขียน โมเดลชุมชนอาจเปลี่ยน/ถูกถอนได้ — ถ้า Provider ตอบ error จะแสดงข้อความในฟีด
- Replicate: ภาพ > 700 KB อัปโหลดผ่าน Files API ก่อน; fal: ส่งเป็น data URI

## ความปลอดภัยและความรับผิดชอบ
- ต้องติ๊กยืนยันว่าได้รับอนุญาตจากเจ้าของใบหน้า และห้ามใช้หลอกลวง ปลอมตัว ล่วงละเมิด หรือสร้างภาพอนาจาร — ตรวจทั้งฝั่งเบราว์เซอร์และเซิร์ฟเวอร์
- ผู้ให้บริการแต่ละเจ้ามีนโยบายและตัวกรองของตัวเอง ผลงานอาจถูกปฏิเสธ
- คีย์ถูกเก็บเข้ารหัสบนเซิร์ฟเวอร์ ไม่ส่งกลับเบราว์เซอร์; URL ติดตามงานของ fal ใช้ได้เฉพาะโฮสต์เดียวกับ Provider (กันคีย์รั่วไปโฮสต์อื่น)
- ภาพที่อัปโหลดและผลลัพธ์เก็บใน `DATA_DIR/studio/` ของผู้ใช้นั้น ลบได้จากปุ่ม 🗑 ในฟีด; เมื่อใช้ FaceFusion ไฟล์ต้นทางจะถูกส่งไปยัง GPU Worker ของคุณเพื่อประมวลผล และไฟล์ชั่วคราวจะถูกลบหลังส่งผลลัพธ์กลับ
- ภาพจะถูกส่งไปยังบริการภายนอกที่เลือก (Replicate / fal / OpenAI / Google) ตามนโยบายความเป็นส่วนตัวของเจ้านั้น

## Provider แชทที่เพิ่มในรุ่นนี้ (Base URL จากเอกสารของแต่ละเจ้า)
Together `api.together.xyz/v1` · Fireworks `api.fireworks.ai/inference/v1` · Cerebras `api.cerebras.ai/v1` · SambaNova `api.sambanova.ai/v1` · NVIDIA NIM `integrate.api.nvidia.com/v1` · Hugging Face `router.huggingface.co/v1` · SiliconFlow `api.siliconflow.com/v1` · Moonshot `api.moonshot.ai/v1` · Z.ai `api.z.ai/api/paas/v4` · Qwen `dashscope-intl.aliyuncs.com/compatible-mode/v1` · Perplexity `api.perplexity.ai` · Cohere `api.cohere.ai/compatibility/v1` · DeepInfra `api.deepinfra.com/v1/openai` · Novita `api.novita.ai/openai` · Hyperbolic `api.hyperbolic.xyz/v1` · Nebius `api.tokenfactory.nebius.com/v1` · Vercel AI Gateway `ai-gateway.vercel.sh/v1` · Ollama Cloud `ollama.com/v1`

เจ้าอื่นที่เป็น OpenAI-compatible: เลือกเทมเพลต "อื่น ๆ" แล้วใส่ Base URL เอง (ต้องเพิ่มโฮสต์ใน `EXTRA_ALLOWED_HOSTS` ถ้าจะใช้คีย์จาก env) · Ollama/vLLM ในเครื่อง: ตั้ง `ALLOW_PRIVATE_URLS=1`

## v1.53.7 — การป้องกันการส่งภาพผิดบทบาท

- Bridge ภาพที่มาพร้อมโปรเจกต์อ่านเพียงภาพแรกจาก multipart จึงยังไม่รองรับงานที่ต้องใช้ทั้งภาพต้นทางและภาพเป้าหมาย ระบบยกเลิกคำขอ swap ก่อนส่ง Provider สำหรับ OpenAI-compatible RunPod/รายการที่ตั้งเป็น GPU endpoint เพื่อป้องกันผลลัพธ์ผิดและค่าใช้จ่ายที่ไม่จำเป็น การจำกัด GPU endpoint เป็นแบบอนุรักษ์นิยม เพราะยังไม่มีสัญญา API ยืนยันว่ารับสองภาพได้จริง
- สถานะ done หมายถึงได้รับไฟล์ผลลัพธ์ ไม่ใช่การยืนยันอัตลักษณ์ใบหน้า หน้า Studio ส่วนตัวจะแสดงคำเตือนหากไฟล์ตรงกับภาพอินพุตทุกไบต์ และระบุว่ายังไม่ผ่านการยืนยันสำหรับผลอื่น ๆ การเปรียบเทียบไบต์ไม่สามารถตรวจจับการบีบอัดใหม่หรือยืนยันการเปลี่ยนใบหน้าได้
- ไม่มีการแก้ workflow GPU, worker หรือข้อกำหนดความปลอดภัยของ public Studio และยังไม่ได้ทดสอบโมเดลจริง
