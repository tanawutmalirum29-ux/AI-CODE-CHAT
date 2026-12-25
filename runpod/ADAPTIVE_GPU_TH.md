# Adaptive GPU และ Low VRAM

## ใช้ VRAM ก่อนทุกโปรไฟล์บน RunPod

ใช้คำสั่งส่วนตัวผ่าน QR หรือ API Key และ Developer Worker การรันคำสั่งเปิดใหม่จะยกเลิกงานเดิมใน Pod ควรรอให้งานที่ต้องเก็บเสร็จก่อน ค่าเริ่มต้น Auto เลือกตำแหน่งน้ำหนักตามพื้นที่ว่างและเผื่อส่วนคำนวณโดยคงโมเดล ความละเอียด และความแม่นยำเดิม

| โปรไฟล์ | ตัดสินใจอย่างไร |
|---|---|
| `qwen4`, มะลิใน `duo` | ย้ายทั้งเลเยอร์ ตารางคำและ PLE ลง CUDA0 ตรวจบันทึกการโหลดและทดสอบตอบจริงก่อนเปิดรับงาน [รายละเอียดมะลิ](RECOVERY_TH.md) |
| `coder48` | GPU class 48 GB วัด VRAM ก่อนดาวน์โหลด ใช้ Q3_K_M หรือ UD-Q3_K_M ของ Qwen3-Coder-Next ตาม 8K/16K/32K และโหลดเต็ม GPU; ไม่แบ่งเลเยอร์ลง CPU |
| `coder14`, `coder30` | วัดใหม่หลังติดตั้ง รวมขนาด GGUF, KV ตาม Context และพื้นที่เผื่อ 3 GiB ถ้าพอให้โหลดทั้งหมดลง GPU หากเหลือน้อยให้ llama.cpp คำนวณการแบ่งเลเยอร์โดยใช้โมเดลเดิม ตรวจเลเยอร์และขนาดบัฟเฟอร์ CUDA ก่อนเปิดบริการ |
| `image`, พู่กันใน `duo` | เมื่อมะลิยังอยู่จะไม่ล็อก ComfyUI เข้าโหมด CPU จากพื้นที่ว่างขณะเปิด หลังสลับจึงประเมินใหม่ และตรวจขนาดน้ำหนักจริงก่อนย้าย diffusion, text encoder และ VAE พร้อมกัน เมื่อใช้พร้อมมะลิให้ ComfyUI จัดสรรตามงาน |
| `video`, `sulphur` | หลังเข้ารหัสข้อความและเตรียม latent ให้ตรวจพื้นที่อีกครั้งก่อนโหลดตัวสร้างวิดีโอ พร้อมเผื่อตามขนาดและจำนวนเฟรม Sulphur นับ checkpoint ที่มีทั้งเสียงและภาพครั้งเดียวและรวม LoRA โดยแยกงบ RAM สำหรับส่วนเกิน |
| `hyperswap` | ทดสอบคูณเมทริกซ์บน CUDA ด้วย ONNX Runtime ก่อนเปิด API เลือก tolerant เมื่อมีพื้นที่หลังหักบัฟเฟอร์ภาพอย่างน้อย 8 GiB, moderate เมื่อเหลืออย่างน้อย 4 GiB และ strict ถ้าน้อยกว่านี้หรืออ่านไม่ได้ การเก็บ session มีผลภายในโปรเซสของงานเดียว |

การใช้ RAM ของ Pod รวมระบบปฏิบัติการ ขั้นเตรียมและอ่านไฟล์ บัฟเฟอร์ CPU และแคชไฟล์ ดู `rssAnonBytes` และ `rssFileBytes` ของแต่ละโปรเซสประกอบกับ `cudaModelMiB` และ `kvMiB` ของมะลิ ค่า VRAM ที่จองอยู่กับเปอร์เซ็นต์การใช้ GPU เป็นคนละค่า การเหลือ VRAM บางส่วนช่วยให้มีพื้นที่สำหรับขั้นถัดไป

## พู่กันและดูโอ้

อัปเดตด้วยคำสั่งเดิม `image` หรือ `duo` บน Pod ขณะไม่มีงานค้าง แล้วไปที่การตั้งค่า GPU ของเครื่องนั้น เปิด **Memory Management → ประสิทธิภาพพู่กันและดูโอ้** บันทึกแล้วมีผลกับงานถัดไปทั้ง Studio และแชตวาดภาพ ค่าของงานที่บันทึกลงคิวแล้วคงเดิม

| โหมด | พฤติกรรมเมื่อรับงาน |
|---|---|
| Auto | ดูพื้นที่ว่าง ขนาดไฟล์ ความละเอียด ผล OOM และผลปรับจูนของฮาร์ดแวร์นี้ |
| Maximum Speed | ขอโหลดล่วงหน้าเมื่อผ่านเกณฑ์ อาจถอดรหัสสองภาพพร้อมกัน |
| Maximum Quality | แยกใช้ GPU ทีละงาน ถอดรหัสทีละภาพ คงค่าการสร้างภาพที่เลือก |
| Low VRAM | งดโหลดสามส่วนล่วงหน้า ให้ ComfyUI โหลดตามจำเป็น ใช้งานทีละโมเดล |
| Cost Efficient | ใช้ผลปรับจูนที่บันทึกไว้ และอนุญาตให้ถอดรหัสเป็นคู่เมื่อมีพื้นที่ |
| Stability | ไม่ยืม GPU ให้แชตระหว่างวาด งดโหลดล่วงหน้าและถอดรหัสทีละภาพ |
| Custom | กำหนดเกณฑ์พื้นที่สำรองก่อนส่งงาน 0.5–16 GiB ระบบยังคงขั้นต่ำที่คำนวณได้ |

ส่ง `performance_mode` ผ่าน JSON หรือ multipart ได้ด้วยค่า `auto`, `maximum_speed`, `maximum_quality`, `low_vram`, `cost_efficient`, `stability` หรือ `custom` พร้อม `reserve_gib` สำหรับ Custom เท่านั้น นโยบายประจำงานใช้กำกับการรับงานและการโหลดล่วงหน้า การเปลี่ยนค่า CLI เช่น `--reserve-vram` ใช้ตอนเริ่ม ComfyUI ค่าบนหน้าเว็บจึงไม่รับประกันว่า CUDA จะเหลือพื้นที่เท่าเดิมตลอดงาน

### การโหลดและคืน VRAM

- พู่กันเดี่ยวบน RunPod ต้องผ่านการตรวจ PyTorch, CUDA และสถาปัตยกรรม Ampere ขึ้นไป โหมดต่ำกว่า 16 GB เป็นการทดลองและต้องมี RAM ว่างรองรับน้ำหนักที่อาจอยู่นอก GPU ส่วนดูโอ้ยังต้องมี VRAM รวม 45,000 MiB และ RAM รวม 32 GiB ตามข้อกำหนดมะลิ
- การ์ดตั้งแต่ 30 GiB เผื่อพื้นที่เริ่มต้น 2–4 GiB ตามความจุจริง เมื่อมีข้อมูลการใช้สูงสุดที่สุ่มวัดได้ ระบบอาจเพิ่มเกณฑ์รับงาน การ์ด 48 GB ที่มีพื้นที่พอจะตรวจขนาดไฟล์และขนาดน้ำหนักจริงใน ComfyUI ก่อนโหลด diffusion, text encoder และ VAE ด้วยกัน คงการจัดหน่วยความจำของ ComfyUI และไม่บังคับ GPU-only
- ตัวติดตั้งใช้โหนดที่มากับโค้ดนี้เท่านั้นสำหรับการโหลดและรายงานผล ปิดได้ด้วย `AICC_PAINT_NODES=0` ก่อนติดตั้ง เครื่องที่ไม่มีโหนดหรือ schema ใช้ไม่ได้จะกลับไปใช้ workflow ปกติ การรายงานว่าครบสามส่วนอาศัยตัวนับน้ำหนักหลัง decode ณ จุดนั้น การย้ายข้อมูลระหว่างขั้นอาจเกิดขึ้นได้
- เมื่อสลับโมเดล ระบบตรวจคิวก่อนส่งคำสั่งคืนหน่วยความจำ แล้วตรวจตัวนับของ ComfyUI และพื้นที่ว่างบน Pod ซ้ำ ถ้าระบุการใช้ VRAM ของโปรเซสมะลิได้ จะพักเฉพาะมะลิและเก็บพู่กันไว้เมื่อใช้โมเดลเดิม หากตรวจไม่ได้ จะคืนทั้งคู่เมื่อจำเป็น ตั้ง `AICC_GPU_MODE=serial` เพื่อบังคับทีละโมเดลทุกงาน
- การถอดรหัสเป็นคู่จำกัดในคำขอเดียวที่ขอหลายภาพและมี LatentBatch แยก sampler กับ seed ต่อภาพ ไม่รวมคำขอคนละราย การถอดรหัสเป็นคู่อาจมีความต่างระดับพิกเซล คิวให้โอกาสภาพเดี่ยวก่อนกลุ่มใหม่ไม่เกิน 30 วินาทีโดยไม่ตัดงานที่เริ่มไปแล้ว
- เมื่อ CUDA OOM จะตรวจว่างานหยุดก่อนคืนแคช ปิดการโหลดล่วงหน้า กลับมาถอดรหัสทีละภาพด้วย seed เดิม จำกัดการลองใหม่ตาม `IMAGE_JOB_OOM_RETRIES` ปกติหนึ่งครั้งต่อคำขอ หากการยกเลิกไม่ชัดเจนจะพักคิว ป้องกันการส่งซ้ำ ไม่มีการเปลี่ยนความละเอียดหรือเปิด Tiled VAE เอง

### วัดความเร็วและต้นทุน

ตัวเลขจาก RTX A5000 ของผู้ใช้บอกว่าในช่วงที่วัด GPU ทำงานหนักและใกล้ขีดกำลังไฟ ยังบอกไม่ได้ว่า CPU offload เป็นคอขวด ให้เทียบเวลาของโหนด เวลารอ ตัวนับน้ำหนัก และการใช้งานระหว่างขั้นภายใต้เงื่อนไขเดียวกัน

`python runpod/benchmark/tune_paint.py` พิมพ์แผนอย่างเดียว เมื่อตั้ง `IMAGE_API_KEY` ใน environment ของเครื่องที่รัน Bridge และต้องการวัดจริง ให้รันเฉพาะตอนคิวว่าง มีค่าเช่า GPU ตามการใช้งาน

```bash
python runpod/benchmark/tune_paint.py --run --profile-dir "${AICC_LOCAL_ROOT:-/opt/aicc}/runpod/jobs/images" --size 1024 --seconds 900
```

ทดสอบไม่เกินสี่ภาพ สลับลำดับ native กับ resident เปรียบเทียบคู่ seed เดียวกัน และตรวจพิกเซล ขนาดภาพ การทำ sampling จริงกับสถานะการโหลดก่อนเลือก ต้องเร็วขึ้นเกิน 5% ทั้งสองลำดับจึงเลือกโหลดล่วงหน้า ค่าอื่นหรือการวัดไม่ครบจะไม่ยืนยันว่าการโหลดล่วงหน้าเร็วกว่า ไฟล์ใน `paint-profiles` แยกตาม GPU ไดรเวอร์ runtime โมเดล ประเภทและขนาดภาพ ไม่มีพรอมต์หรือคีย์ หากตั้ง `AICC_PAINT_PROFILE_DIR` ให้ใช้ตำแหน่งเดียวกันทั้ง Bridge และสคริปต์ ระบบใช้ค่าที่บันทึกไว้กับงานถัดไปโดยไม่สร้างภาพทดสอบอัตโนมัติ

ดู [วิธีรันชุดเทียบหลาย GPU](benchmark/README_TH.md) ใช้ `--performance-mode stability` หรือ `--performance-mode maximum_speed` แยกโฟลเดอร์ต่อรอบ ตรวจ `fresh_sampling` และเวลา sampling เพื่อคัดกรณีใช้ผลแคช ตั้ง `GPU_HOURLY_RATE` ที่ Pod หรือระบุ `--hourly-rate` ตามราคาจริง เวลาว่างที่สุ่มได้ เวลาโหลด งานล้มเหลวและการลองใหม่อาจซ้อนกัน อย่าบวกซ้ำกับค่าเช่ารวม

เวลาจาก WebSocket เป็นระยะห่างระหว่างเหตุการณ์ ค่าการใช้หน่วยความจำและกำลังไฟรวมโปรเซสอื่นด้วย การทดสอบคัดลอกหน่วยความจำตอนเริ่มระบบไม่ใช่ปริมาณ PCIe ระหว่างวาดภาพจริง การนับไบต์ต่อทิศทาง เวลา kernel การใช้ Tensor Core และการวิเคราะห์ Flash Attention ต้องใช้ profiler บน GPU เช่น Nsight Systems ยังไม่มีผลเปรียบเทียบฮาร์ดแวร์จริงในรุ่นนี้ ระบบไม่บังคับใช้ FP8, xFormers, CUDA Graphs หรือ torch.compile จากการตรวจพบ API เพียงอย่างเดียว

## นโยบายคุณภาพ

โมเดลหลักยังเป็น `qwen-rapid-aio-nsfw-v23`: **4 steps, CFG 1.0, euler_ancestral, beta, batch 1** การเลือก memory profile ไม่มีการเปลี่ยน checkpoint, resolution, sampler, scheduler, steps หรือ dtype ของ weights ระบบยอมใช้ offload และรอนานขึ้นก่อนพิจารณาตัวเลือกที่อาจเปลี่ยนภาพ

VAE tiled encode/decode ต้องเปิดเป็นตัวเลือกอย่างชัดเจนและ installed ComfyUI ต้องรายงาน node/input schema ที่รองรับ Tiling อาจทำให้ pixels/seams ต่างเล็กน้อย จึงปิดเป็นค่าเริ่มต้น Qwen reference encoder มี VAE operation ภายใน node ของมันเองซึ่ง Bridge ไม่ดัดแปลงโดยเดาพารามิเตอร์

## Auto ดูทรัพยากรจริง

อ่าน GPU รุ่น/compute capability/driver/VRAM total-used-free/utilization/temperature จาก NVIDIA; อ่าน RAM total/available/swap และ cgroup limit สำหรับ RunPod/container; อ่าน CPU cores/affinity, พื้นที่ filesystem ที่เหลือ และ bytes/dtype metadata จาก safetensors header โดยไม่โหลด weights ใน Bridge

ComfyUI interpreter เป็นผู้ตรวจ torch version, CUDA runtime, compiled architectures, BF16 API และ SDPA พร้อมทดลอง CUDA allocation/operation ขนาดเล็กแล้ว synchronize ใน process ชั่วคราวก่อนเริ่ม worker เพื่อจับ kernel/architecture ที่รันไม่ได้จริง โดยไม่ตัดสินจากรายชื่อ compiled architecture เพียงอย่างเดียวเพราะ PTX fallback อาจใช้ได้ ข้อมูลบันทึกลง runtime profile Bridge แยก venv จึงไม่ import torch หรือโหลด CUDA stack ของตัวเอง สิ่งที่ probe ไม่ได้รายงานเป็น `null`/unknown รวมถึงชนิด SSD ซึ่งไม่อนุมานจาก path

| VRAM พร้อมใช้งานโดยประมาณ | Profile |
|---|---|
| ต่ำกว่า 6 GB | Experimental |
| 6–8 GB | Ultra Low Memory |
| 12 GB | Low Memory |
| 16 GB | Balanced Low Memory |
| 24 GB | Balanced |
| 32–48 GB และช่วงกลางก่อน 80 GB | Performance |
| ประมาณ 80 GB ขึ้นไป | High Performance |

เกณฑ์คำนึงถึงหน่วยความจำที่โปรแกรมอื่นใช้ด้วย และมี margin เล็กน้อยสำหรับ driver/desktop แผนดูขนาดโมเดลร่วมกับ RAM/VRAM ที่เหลือ แต่ bytes บน disk เป็นเพียงสัญญาณประมาณ working set จึงไม่อ้างว่าสามารถพิสูจน์ว่า Qwen AIO รันได้จากขนาดไฟล์เพียงอย่างเดียว หาก RAM available ต่ำกว่า headroom (2–8 GiB ตาม RAM) หรือ disk free ต่ำกว่า 1 GiB ระบบป้องกันการเริ่มงานที่เสี่ยงทำให้เครื่องเต็ม

**RTX 2000 Ada 16 GB + RAM 31 GB:** เป็นเป้าหมายหลักของ Balanced Low Memory การอ่าน RAM ต้องใช้ cgroup limit ของ Pod ไม่ใช้ RAM ทั้ง host ถ้า driver/กระบวนการอื่นใช้ VRAM มากจะลด tier ตามทรัพยากรที่เหลือจริง และจะเตือนเมื่อ model file อาจใหญ่กว่าหน่วยความจำรวมที่ใช้ได้ ยังไม่มีผล inference จริงบนชุดฮาร์ดแวร์นี้จากรอบพัฒนาปัจจุบัน

## การ์ด 24 GB กับ Qwen Rapid AIO

Auto เลือกใช้ VRAM ก่อนเมื่อวัดหน่วยความจำได้และอยู่ระดับ Balanced ขึ้นไป (ประมาณ 22 GiB หลังคำนึงถึงโปรแกรมอื่น) กันพื้นที่ให้ระบบ 0.5 GiB ส่วน ComfyUI จัดพื้นที่คำนวณแต่ละขั้นและย้ายเฉพาะส่วนที่จำเป็นไป RAM เอง โหมด Maximum Performance ใช้นโยบายนี้ตั้งแต่ระดับ Balanced Low Memory (ประมาณ 14 GiB) หากมีแรงกดดันจากงานอื่นหรือเพิ่งเกิด CUDA OOM แผนแนะนำจะเผื่อพื้นที่เพิ่ม การเปิดโปรเซสใหม่จึงจะเปลี่ยนค่า CLI ได้

ตัวอย่าง RTX PRO 4000 รายงาน 24,467 MiB หรือ 23.89 GiB และไฟล์ Qwen AIO มีขนาด 26.48 GiB เดิมโค้ดลดระดับเป็น Balanced Low Memory เมื่อไฟล์ใหญ่กว่าพื้นที่และการ์ดรายงานต่ำกว่า 24 GiB ตอนนี้ขนาดไฟล์ใช้สำหรับเตือนเท่านั้น เพราะส่วนแปลงข้อความ ส่วนสร้างภาพ และ VAE ใช้หน่วยความจำต่างช่วงกัน จึงอาจเห็น VRAM เหลือระหว่างทำงาน

ตรวจแผนที่ใช้ตอนเปิดบริการและสถานะจริงจาก Terminal ใน Pod ได้ด้วยคำสั่งนี้

```bash
root="${AICC_LOCAL_ROOT:-/opt/aicc}"
python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); print(p["profile"], p["mode"], p["cliFlags"], p["memoryPolicy"])' "$root/runpod/resource-profile.json"
grep -Ei 'DynamicVRAM|Set vram state|loaded (partially|completely)|offloaded|prompt executed|out of memory' "$root/logs/comfyui.log" | tail -20
```

ถ้าบันทึกขึ้น `DynamicVRAM support detected and enabled` ใน ComfyUI รุ่นที่ติดตั้งไว้ `--lowvram` จะไม่มีผล หาก DynamicVRAM เปิดไม่ได้ ตัวเลือกนี้อาจทำให้ส่วนแปลงข้อความทำงานบน CPU จึงต้องดูบันทึกควบคู่กับเวลาต่อภาพ ลองเทียบภาพที่สองที่ความละเอียด จำนวนภาพ และจำนวน steps เดียวกันเพื่อตัดเวลาโหลดโมเดลครั้งแรกออก

## CLI ใช้เฉพาะสิ่งที่ installed ComfyUI รองรับ

`resource_manager.py` เรียก `main.py --help` จาก ComfyUI ที่จะใช้งานจริงก่อนประกอบ argv แยกตัวเลือกกลุ่ม VRAM ที่ขัดกัน ไม่ส่งชื่อ option ที่ไม่มี และไม่เดาว่ารองรับจากเลขเวอร์ชันอย่างเดียว

- การเปิดชุดภาพหรือวิดีโอที่มีโหนดจัดการ VRAM บนเครื่องที่ว่างอย่างน้อย 40 GiB หรือ Duo ที่ยืนยันมะลิของรอบนี้แล้วและว่างอย่างน้อย 8 GiB จะใช้ `--disable-dynamic-vram` ใน Auto และ Maximum Performance เมื่อรองรับ เพื่อให้ [ComfyUI v0.49.3](https://github.com/Comfy-Org/ComfyUI/blob/a75193d3fb7218b5bc53d8be6f2542a6cbcc5def/comfy/model_patcher.py#L2238) ใช้ patcher ที่รับงบโหลดจริง ยังคง smart memory และโหลดบางส่วนได้เมื่อพื้นที่ไม่พอ การเลือก CPU VAE จะงดโหลดล่วงหน้า
- การ์ดที่มีพื้นที่จำกัดใช้ native dynamic/partial loading ตามความสามารถของ ComfyUI ใช้ `--lowvram` ในระดับต่ำเมื่อรองรับ หาก DynamicVRAM ทำงานอยู่ ตัวเลือกนี้จะไม่มีผล
- รุ่นเก่าที่ไม่มี dynamic mode: ใช้ `--lowvram` หรือ `--novram` ตาม profile เมื่อ `--help` ประกาศรองรับ
- Maximum Compatibility: เลือก legacy offloader (`--disable-dynamic-vram` + `--novram` เมื่อรองรับ) เพื่อใช้ RAM/transfer มากขึ้น แนะนำ benchmark เทียบ Auto เพราะไม่เร็วกว่าเสมอ
- Balanced / Maximum Performance บนการ์ดใหญ่ไม่บังคับ lowvram, novram หรือ cache-none และไม่บังคับทุก tensor เข้า GPU จนสูญเสีย smart memory ของ ComfyUI
- สำรอง VRAM ผ่าน `--reserve-vram` เมื่อมี option; รุ่นที่มี `--cache-ram` ใช้ RAM headroom กับ profile ต่ำ โดยไม่ unload/reload ทุกภาพ
- คง pinned/async offload และ memory-efficient attention ที่ ComfyUI เลือกได้เอง ไม่บังคับ experimental kernels, Sage Attention หรือ FP8 compute
- Safetensors memory mapping ใช้ตาม native loader; ไม่เปิด `--mmap-torch-files` แบบครอบจักรวาลเพราะ checkpoint format/torch รุ่นเก่าอาจไม่รองรับ
- ไม่ส่ง `--fast`, dtype downcast flags, `--disable-smart-memory`, `--high-ram` หรือ `--fast-disk` ระบบใช้ `--disable-fast-disk` หาก installed revision มีตัวเลือก เพื่อไม่บังคับ disk-backed offload แทน RAM
- CPU VAE เปิดได้ด้วย `IMAGE_CPU_VAE=1` บน RunPod หรือ `cpu_vae` ใน Local Worker หลังตรวจ actual CLI support

`BRIDGE_MEMORY_MODE=auto` เป็นค่าเริ่มต้นของ deployment ตัวเลือกต่อ job `memory_mode=auto` รับ policy deployment ส่วนค่าที่เลือกต่างจาก process ปัจจุบันแสดง `restart_required` โปรแกรมไม่ restart ComfyUI ระหว่างมีงานเพื่อแกล้งให้ profile ใหม่มีผล การเปลี่ยน launch policy จริงต้องหยุด/เริ่ม worker ขณะที่คิวว่าง

แหล่งข้อมูล upstream ที่ใช้ออกแบบ (ตรวจประกอบกับ `--help` ของเครื่องเสมอ): [ComfyUI CLI](https://github.com/Comfy-Org/ComfyUI/blob/master/comfy/cli_args.py), [ComfyUI memory manager](https://github.com/Comfy-Org/ComfyUI/blob/master/comfy/model_management.py), [ComfyUI VAE nodes](https://github.com/Comfy-Org/ComfyUI/blob/master/nodes.py), [PyTorch torch.load mmap](https://docs.pytorch.org/docs/stable/generated/torch.load.html)

## เวลาของงานไม่เท่ากับเวลาของ HTTP

Studio ใช้ Async Image Jobs เมื่อ endpoint ประกาศ protocol ที่รู้จัก: submit รับ ID → queue → model load → encoding → sampling → decode → save → poll/download ผล การตัดการเชื่อมต่อหรือปิดหน้าเว็บไม่สั่งยกเลิก GPU job

OpenAI-compatible `/v1/images/generations` และ `/v1/images/edits` แบบ synchronous ยังคงอยู่สำหรับ client/provider เดิมและใช้ timeout เดิม (280/240 วินาทีตามค่าเริ่มต้น) ห้ามนำข้อจำกัดของ synchronous มาตัดอายุ async job

| ตัวแปร | ค่าเริ่มต้น (วินาที) | ขอบเขต |
|---|---:|---|
| `IMAGE_JOB_QUEUE_TIMEOUT` | 86400 | เวลารอคิว |
| `IMAGE_NETWORK_TIMEOUT` | 30 | timeout ต่อ HTTP call ไปยัง ComfyUI; ไม่ใช่อายุงาน GPU |
| `IMAGE_JOB_MAX_SECONDS` | 14400 | อายุ processing สูงสุดตามนโยบาย |
| `IMAGE_JOB_LOAD_TIMEOUT` | 3600 | การโหลดโมเดล |
| `IMAGE_JOB_PROCESSING_TIMEOUT` | 10800 | การประมวลผล |
| `IMAGE_JOB_NO_PROGRESS_TIMEOUT` | 1800 | ไม่มีหลักฐาน progress ภายในช่วงกำหนด |
| `IMAGE_JOB_NETWORK_GRACE` | 180 | รอให้การเชื่อม executor กลับมาก่อนสรุปปัญหา |
| `IMAGE_JOB_DOWNLOAD_TIMEOUT` | 180 | ดึงผลลัพธ์ |
| `IMAGE_JOB_CANCEL_TIMEOUT` | 15 | รอยืนยันการยกเลิก/คืน slot |

กำหนดนโยบาย 5/15/30/60 นาทีหรือหลายชั่วโมงได้ตามงาน เปอร์เซ็นต์มาจาก Comfy events ที่รู้จริงเท่านั้น ถ้าไม่มีข้อมูลให้ดู stage/elapsed time ไม่สร้างเปอร์เซ็นต์จากเวลาเฉลี่ย หลักฐาน GPU utilization เป็นสัญญาณที่ใช้ร่วมกับเวลาสูงสุด ไม่ได้พิสูจน์ว่า sampling ก้าวหน้าเสมอ

## OOM, คิว และ restart

GPU เดียวมี execution slot เดียวแชร์ภาพและวิดีโอ งานในคิวเก็บ input บน disk ไม่เก็บชุดภาพ decoded ไว้ใน RAM จำนวน request และพื้นที่จัดเก็บมีเพดาน โมเดลเดิมใช้ต่อได้; เปลี่ยน model จึงคืน cache อย่างมีขอบเขต

CUDA OOM ต่างจาก system RAM OOM, missing model/node, unsupported dtype/architecture, disk full และ network failure retry CUDA OOM มีเพดาน (`IMAGE_JOB_OOM_RETRIES=1`, สูงสุด 2) หลังคืน prompt อย่างปลอดภัย คง seed/โมเดล/ขนาด/คุณภาพ ถ้า operator อนุญาต tiling จึงใช้ tiled workflow ที่ผ่าน schema checks หากต้องเปลี่ยน CLI offload policy จะรายงานให้ restart ในช่วง idle และไม่อ้างว่าแก้ process policy ขณะรันแล้ว

การยกเลิกตาม prompt ใช้ atomic Comfy job-cancel endpoint เพื่อไม่ให้ interrupt กระทบผู้ใช้อื่น หากรุ่นที่ติดตั้งยังไม่มี endpoint นี้และ prompt กำลังรัน จะกัน slot/quarantine จนยืนยันว่า executor จบหรือไม่มีงานนั้นแล้ว ไม่ปล่อยงานใหม่ไปชน GPU ที่ยังทำงานค้าง

`IMAGE_JOB_DIR` ใช้ดิสก์ใน Pod ที่ `/opt/aicc/runpod/jobs/images` หรือ Local data directory เก็บ metadata, idempotency และผลภาพจนถึงกำหนดล้างงานหรือ Terminate หลัง Bridge restart จะ reconcile งานกับ Comfy queue/history ที่ยังอยู่ หลัง executor/Pod restart ไม่สามารถต่อ sampling step เดิมได้ หากไม่มีผลที่บันทึกไว้ต้องแจ้งงานล้มเหลวอย่างชัดเจน ไม่สุ่มเริ่มงานใหม่เอง

ผลภาพเก็บเริ่มต้น 7 วัน, idempotency tombstone 30 วัน, สูงสุด 1000 records และ 10 GiB ค่าจริงปรับได้ใน `.env.example` ผลที่หมดอายุถูกลบตามนโยบาย การ retention ไม่ใช่ backup ของผู้ใช้ ควรดาวน์โหลดภาพที่ต้องการเก็บระยะยาว

งานวิดีโอใช้ GPU slot เดียวกันและเพิ่ม ownership/cancel รวมทั้ง metadata/ผลวิดีโอใน `VIDEO_JOB_DIR` ความคืบหน้าวิดีโอเดิมที่คำนวณจากเวลาโดยประมาณถูกถอดออก ใช้ Comfy events จริงหรือ stage/elapsed เช่นเดียวกับภาพ หลัง Bridge restart ผลที่บันทึกไว้ยังอ่านได้ งานที่ยังไม่ได้ส่งหรือไม่พบผลจะล้มเหลวอย่างตรงไปตรงมาและไม่มีการ sampling ใหม่อัตโนมัติ

## Diagnostics และต้นทุน

Admin diagnostics แสดง hardware/resources, runtime profile ที่ใช้จริง, profile ที่แนะนำ, loaded model, queue/quarantine, job stage, elapsed และล่าสุดที่ผิดพลาด พร้อมเวลาของ job ที่บันทึกไว้ ข้อมูลที่ไม่มี probe เป็น unknown

Peak VRAM/RAM เป็น **sampled whole-device/system usage** รวมโปรแกรมอื่น ไม่ใช่ allocator peak แบบแยกเฉพาะโมเดล จำนวน offload เป็น unknown หาก ComfyUI ไม่ได้ส่ง counter จริง ไม่มีการปลอมเลขจาก model switch หรือเวลาที่ผ่านไป

ตั้ง `GPU_HOURLY_RATE` เป็นราคาที่คุณจ่ายจริง; ค่า 0 หมายถึงยังไม่กำหนดราคา ใช้ benchmark ที่แยก cold/warm และ success/failure ประกอบการประเมิน ค่าเช่าขณะ idle, เวลาดาวน์โหลดโมเดล, storage/network และ retry อาจเพิ่มต้นทุนจริงนอกเหนือเวลาสร้างภาพ ไม่มีการเช่า Pod หรือใช้บริการมีค่าใช้จ่ายเพิ่มโดยสคริปต์นี้

การทดสอบ inference บน 8/12/16/24/32/48 GB ยังต้องทำบน hardware จริง ใช้ [benchmark runner](benchmark/benchmark.py) และ [Local Worker](../local-worker/README_TH.md) ไม่ถือ automated fixture/synthetic hardware profiles ว่าเป็นผล GPU benchmark
