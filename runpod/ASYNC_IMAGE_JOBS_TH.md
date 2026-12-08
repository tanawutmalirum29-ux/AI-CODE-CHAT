# Async Image Jobs v1.56.0 — สัญญา API และคู่มือดูแลระบบ

## เส้นทางการทำงาน

Studio บันทึกความตั้งใจส่งงานและ Idempotency Key ลง storage ก่อนเรียก Bridge จากนั้น Bridge ตรวจ input, ownership, queue/disk limits และบันทึกงานลง SQLite พร้อมไฟล์ input ก่อนคืน Job ID งานที่ยอมรับแล้วทำงานต่อโดยไม่ต้องเปิด HTTP connection เดิมไว้ Studio poll ด้วยคำขอสั้นและดาวน์โหลดภาพที่บันทึกเสร็จแล้วเข้าประวัติเดิม

| ช่วง | ข้อมูลที่บันทึก/การทำงาน |
|---|---|
| ก่อนส่ง | Studio run, key, owner และการสำรองเครดิต; ยังไม่มี remote ID |
| ยอมรับ | Bridge commit job/input แล้วตอบ ID; key เดิมและ payload เดิมได้ ID เดิม |
| รอคิว | input อยู่บน disk; ใช้ GPU slot เดียวร่วมกับภาพ synchronous และวิดีโอ |
| ประมวลผล | โหลดโมเดล → encode → sampling → decode ตาม workflow เดิม; เปลี่ยน model จึงคืน cache |
| บันทึก | PNG ถูกบันทึกอย่างถาวรก่อนสถานะ completed; จัดการเฉพาะ output ของ prompt นี้ |
| ส่งกลับ | Studio ดึงผล ตรวจสิทธิ์/เนื้อหาตามเดิม บันทึกประวัติและสรุปเครดิต |
| ขาดการเชื่อมต่อ | กู้ด้วย key/ID เดิม; ไม่เปลี่ยนเป็น synchronous POST และไม่ส่งงานใหม่แบบเดาสุ่ม |

ข้อจำกัด RunPod HTTP proxy ที่ระบุใน [เอกสารทางการ](https://docs.runpod.io/pods/configuration/expose-ports) คือประมาณ 100 วินาทีและอาจตอบ 524 การเพิ่ม timeout ฝั่งเว็บเพียงอย่างเดียวจึงไม่เพียงพอ เส้นทาง async ใช้ HTTP เฉพาะ submit/status/download ไม่ใช้ connection เดียวรอการสร้างภาพทั้งงาน

## การเปิดใช้และความเข้ากันได้

ค่า memory management เริ่มที่ **Auto** GPU endpoint ของเราหรือ host `*.proxy.runpod.net` จะถูกตรวจ `/v1/capabilities` แบบ authenticated หากตอบ protocol ที่รู้จักจึงใช้ async ถ้าเป็น Bridge รุ่นเก่าที่ไม่ประกาศ capability จะใช้เส้นทางเดิม การค้นหา capability ที่ล้มเพราะเครือข่ายไม่ถือเป็นหลักฐานว่าไม่รองรับ และไม่เสี่ยงส่งซ้ำข้าม protocol

Provider ภายนอกยังใช้ adapter เดิม `/v1/images/generations` และ `/v1/images/edits` ยังรับคำขอแบบ synchronous ได้ client ที่ต้องรอเกิน proxy timeout ควรใช้ protocol นี้โดยตรงหรือผ่าน Studio รุ่นใหม่

โมเดลหลักคง `qwen-rapid-aio-nsfw-v23`, steps 4, CFG 1.0, sampler `euler_ancestral`, scheduler `beta`, batch 1 พร้อมความละเอียดเดิม ไม่ลด precision หรือเปลี่ยน weights ให้เอง Tiled VAE เป็นตัวเลือกแยกที่ปิดโดยค่าเริ่มต้น เพราะอาจเปลี่ยนพิกเซล/รอยต่อเล็กน้อย อ่าน [Adaptive GPU](ADAPTIVE_GPU_TH.md) ก่อนเลือก

## Authentication และ ownership

ทุก endpoint ใต้ `/v1` ต้องใช้ `Authorization: Bearer …` ยกเว้น `/health` ซึ่งไม่มีข้อมูลลับ `X-Bridge-Owner` เป็น namespace ของผู้ใช้ที่ backend ซึ่งถือ Bridge key กำหนดให้ Studio สร้างด้วย HMAC ของ login/visitor scope และ `SESSION_SECRET` ไม่รับให้ browser กำหนด namespace เอง Bridge hash namespace ก่อนบันทึก

ผู้ถือ Bridge API key เป็น trusted service principal และสามารถกำหนด namespace ได้ จึงห้ามส่ง key ให้ browser หรือผู้ใช้ทั่วไป การใช้ API ตรงโดยไม่ส่ง owner header จะอยู่ใน namespace ของ client โดยรวม ไม่ใช่ระบบบัญชีผู้ใช้แยกคน เก็บ key ที่ฝั่ง server, ใช้ HTTPS/private tunnel และเปิด ComfyUI เฉพาะ loopback

การอ่าน status/content/result/cancel ต้องตรง owner; การทราบ Job ID อย่างเดียวไม่ให้สิทธิ์อ่านภาพ การเปลี่ยน `SESSION_SECRET` จะเปลี่ยน namespace ใหม่ จึงควรวางแผน key rotation ให้สอดคล้องกับงานที่ยังทำอยู่ ห้ามคัดลอก `.env`, job database, input/output หรือ worker data เข้า Git

## API

| Method | Path | การใช้งาน |
|---|---|---|
| GET | `/v1/capabilities` | ยืนยัน `protocol: ai-code-chat.image-jobs.v1`, version 1, retention และโหมดหน่วยความจำ |
| POST | `/v1/images/jobs` | generation แบบ JSON หรือ edit/inpaint แบบ multipart พร้อม `Idempotency-Key` |
| POST | `/v1/images/jobs/edits` | alias สำหรับ multipart edit/inpaint |
| GET | `/v1/images/jobs/by-key/{key}` | กู้ Job ID ภายใต้ owner เดิม |
| GET | `/v1/images/jobs/{id}` | poll สถานะและ metrics; รองรับ `Retry-After` |
| GET | `/v1/images/jobs/{id}/result` | `{"created": …, "data": [{"b64_json": …}]}` เมื่อเสร็จแล้ว |
| GET | `/v1/images/jobs/{id}/content/{index}` | ดาวน์โหลด PNG โดย index เริ่ม 0 |
| POST | `/v1/images/jobs/{id}/cancel` | ยกเลิกงานเฉพาะ ID; `DELETE /v1/images/jobs/{id}` ทำงานเหมือนกัน |

Key ยาว 8–128 ตัวอักษรจาก `A-Z a-z 0-9 . _ : -` เช่น UUID สร้างหนึ่งครั้งต่อความตั้งใจสร้างภาพหนึ่งงานและเก็บไว้ก่อนส่ง key เดิมแต่ payload คนละแบบถูกปฏิเสธเป็น conflict อย่าสร้าง key ใหม่เพียงเพราะ submit timeout กู้ผ่าน `by-key` ก่อน; หากยังไม่พบ สามารถส่ง **payload เดิมและ key เดิม** กลับไปได้ งานที่หมดอายุยังมี tombstone เพื่อไม่ให้ key เก่าสร้างงานใหม่โดยเงียบ

JSON generation รับ fields เดิม ได้แก่ `model`, `prompt`, `n`, `size`, `seed` และตัวเลือกที่ model อนุญาต เพิ่ม `memory_mode` และ `allow_vae_tiling` สำหรับ Bridge โดยเฉพาะ ค่า mode คือ `auto`, `maximum_compatibility`, `balanced`, `maximum_performance` หากเลือก policy ที่ต่างจาก ComfyUI process ปัจจุบัน job จะรายงาน `memory_restart_required` ต้องปรับ launch policy ในช่วง idle แล้วเริ่ม worker ใหม่ ไม่เปลี่ยน CLI ของ process ที่กำลัง sampling

Edit ใช้ multipart `image`/`image[]` กับ `mask` ตามสัญญาเดิม การตรวจไฟล์ ขนาด มาสก์ และ composition นอกมาสก์คงเดิม `n > 1` เป็นการสร้างทีละภาพต่อเนื่องโดย batch ภายในยังเป็น 1

## สถานะและความคืบหน้า

สถานะคือ `queued`, `loading_model`, `encoding`, `processing`, `decoding`, `saving`, `completed`, `failed`, `cancelled` และสถานะเพิ่มเติม `cleanup_pending` เมื่อยังยืนยันไม่ได้ว่า executor คืนทรัพยากรแล้ว เฉพาะสามสถานะ completed/failed/cancelled จึงเป็น terminal outcome

`progress` เป็นตัวเลขเมื่อ ComfyUI ส่ง event จริง และเป็น `null` เมื่อไม่มีข้อมูล ค่าเปอร์เซ็นต์ของ sampler/node เป็นความคืบหน้าของ node ที่กำลังทำงาน ไม่ใช่การทำนายเปอร์เซ็นต์เวลาทั้งงาน มี `progress_scope` อธิบายขอบเขต แสดงขั้นตอนกับ `elapsed_seconds` ได้เสมอเมื่อมีเวลาเริ่มจริง โดยไม่คำนวณเปอร์เซ็นต์จากเวลาที่ผ่านไป

`quality` บันทึก model, dimensions, steps, CFG, sampler, scheduler, batch และ precision policy เพื่อยืนยันว่า retry ไม่ลดคุณภาพ Metrics แยก queue/load/processing/generation ที่วัดได้, cold/warm จากสถานะ cache ของ worker, completed images, sampled peaks และจำนวน OOM retry ช่วง download มี timeout ของตัวเองแต่ยังอาจรวมอยู่ใน generation duration ไม่ใช่ metric แยก ข้อมูลที่วัดไม่ได้ เช่น offload counter จริง ใช้ `null`

## Timeout และ watchdog

| Setting | ค่าเริ่มต้น | ขอบเขต |
|---|---:|---|
| `IMAGE_NETWORK_TIMEOUT` | 30 วินาที | HTTP call ต่อ ComfyUI; ไม่ใช่อายุการสร้างภาพ |
| `IMAGE_JOB_QUEUE_TIMEOUT` | 24 ชั่วโมง | รอ GPU slot |
| `IMAGE_JOB_MAX_SECONDS` | 4 ชั่วโมง | เพดานหลังเริ่มดำเนินงาน |
| `IMAGE_JOB_LOAD_TIMEOUT` | 1 ชั่วโมง | โหลดโมเดล |
| `IMAGE_JOB_PROCESSING_TIMEOUT` | 3 ชั่วโมง | ช่วงประมวลผล |
| `IMAGE_JOB_NO_PROGRESS_TIMEOUT` | 30 นาที | ไม่มีหลักฐานความคืบหน้า/ความเคลื่อนไหวตาม watchdog |
| `IMAGE_JOB_NETWORK_GRACE` | 3 นาที | เชื่อม executor กลับหลัง network failure |
| `IMAGE_JOB_DOWNLOAD_TIMEOUT` | 3 นาที | ดาวน์โหลดผลของ prompt เดิม; retry เฉพาะ download |
| `IMAGE_JOB_CANCEL_TIMEOUT` | 15 วินาที | รอยืนยันการยกเลิกก่อนเข้า cleanup pending |

ตัวอย่างงานที่อาจต้องใช้ 90 นาที ควรตั้ง processing/max budget สูงกว่า 90 นาทีและกำหนด load/no-progress ตามเครื่องจริง ไม่จำเป็นต้องเพิ่ม HTTP timeout ให้เท่ากับ 90 นาที การมี GPU utilization ใช้เป็นหลักฐานประกอบว่ามีงานทำอยู่ แต่ไม่ข้ามเพดานเวลาสูงสุดและไม่ถือเป็น sampling progress ที่แม่นยำ

Studio เรียก status/submit แบบสั้นและดาวน์โหลดผลด้วย timeout แยกจากอายุงาน ภาพ API เดิมยังมี Studio 300 / request 280 / Comfy 240 วินาที เพื่อความเข้ากันได้; ค่าเหล่านี้ไม่ใช้ยุติงาน async

## ยกเลิกและกู้คืนอย่างมีขอบเขต

งาน queued ยกเลิกได้โดยไม่กระทบ executor งานที่ส่งแล้วต้องยกเลิกตาม prompt ID ComfyUI รุ่นที่รองรับ atomic `/api/jobs/{prompt_id}/cancel` สามารถยืนยันการยกเลิกเฉพาะงานได้ ถ้ารุ่นเก่ามีเพียง global interrupt Bridge จะไม่เรียก interrupt ที่อาจฆ่างานคนอื่น แต่กัน GPU slot และรายงาน cleanup pending จนตรวจว่า prompt นั้นจบหรือหายจากคิวจริง

HTTP 202 หลัง cancel จึงอาจหมายถึงรับคำขอแล้วแต่ยังไม่คืน GPU อย่าหยุด poll หรือตัดเครดิตเป็นผลสำเร็จจาก HTTP status อย่างเดียว หาก executor เสียหายจนยืนยันการหยุดไม่ได้ ผู้ดูแลต้องตรวจ ComfyUI และหยุด process/Pod ตามนโยบายเครื่อง ข้อจำกัดนี้ทำให้ไม่สามารถรับประกันหยุดค่าเช่าอัตโนมัติทุกกรณีบน ComfyUI รุ่นเก่า

| เหตุการณ์ | การกู้คืน |
|---|---|
| ปิด browser/เน็ตมือถือหลุด | Studio run และ key ยังอยู่ เปิดใหม่แล้วติดตามงานเดิม |
| Studio process restart | โหลด durable run และ remote ID/key; ต้องรักษา DATA_DIR และ SESSION_SECRET |
| Bridge restart, ComfyUI ยังอยู่ | reconcile prompt/history/result ที่บันทึกไว้ และสงวน slot จนสถานะชัด |
| ComfyUI/Pod restart ระหว่าง sampling | ถ้าไม่มี durable result แจ้ง executor restart/failed; ไม่สามารถ resume sampling step เดิม |
| Output พร้อมแต่ download ขาด | ดึงภาพที่บันทึกแล้วซ้ำ; ไม่สั่ง GPU สร้างภาพใหม่ |
| Submit ถึง Comfy แต่ response หาย | ค้น client/prompt ใน queue/history; ไม่ replay sampling เมื่อผลยังไม่แน่นอน |

SQLite ใช้ WAL และ synchronous FULL; ไฟล์สำคัญเขียน temp → fsync → rename มี process lock เพื่อไม่เปิดหลาย Bridge workers แข่งกันบนฐานข้อมูลเดียว การใช้ SQLite/WAL ต้องเป็น filesystem ที่รองรับ locking ของ worker เดียว ห้ามแชร์ job directory ให้หลาย Pod/หลาย host ประมวลผลพร้อมกัน ตรวจชนิด Network Volume และการรับประกัน locking/fsync ของผู้ให้บริการก่อนใช้จริง

## OOM และพื้นที่จัดเก็บ

CUDA OOM แยกจาก system RAM OOM, architecture/dtype ไม่รองรับ, โมเดล/node หาย, disk full, network failure และ timeout CUDA OOM retry ค่าเริ่มต้น 1 ครั้งและไม่เกิน 2 ครั้ง หลัง cleanup เฉพาะ prompt/reprobe memory แล้วใช้ policy ที่ทำได้จริง หากต้องใช้ CLI ที่ประหยัดกว่าจะแจ้ง restart-required ไม่ลด resolution/steps/weights เพื่อให้ผ่าน ถ้าอนุญาต VAE tiling จึงเลือก workflow tiled ที่ตรวจ schema แล้ว

ผลภาพค่าเริ่มต้นเก็บ 7 วัน, key tombstone 30 วัน, สูงสุด 1000 records และ 10 GiB พร้อม disk reserve 1 GiB งานที่รับแล้วจองงบพื้นที่รวมเพื่อไม่รับคิวจนเกิน storage budget ผลหมดอายุคืน 410 ตามกรณี ต้องดาวน์โหลดภาพที่ต้องการเก็บระยะยาวเอง นโยบาย Bridge แยกจากอายุ preview/history ของ Studio สาธารณะซึ่งยังคงนโยบายเดิมหลังงานเสร็จ

ผลของ ComfyUI ถูกคัดลอกให้ถาวรก่อน cleanup และลบเฉพาะไฟล์จาก history ของ prompt นั้น โดยปฏิเสธ path traversal/symlink/hardlink ที่เสี่ยง ไม่ล้างไฟล์อื่นทั้งโฟลเดอร์ ไม่มีการสร้าง swap file หรือใช้ SSD เป็นหน่วยความจำหลักให้อัตโนมัติ

## อัปเดต RunPod เดิม

1. สำรอง config และเลือกช่วงคิวว่างก่อนอัปเดต production นำ source รุ่นใหม่เข้า checkout เดิมโดยรักษาโมเดล, `.env` และ job directory
2. กำหนด `IMAGE_JOB_DIR=/workspace/runpod/jobs/images`, `VIDEO_JOB_DIR=/workspace/runpod/jobs/videos` และ `BRIDGE_MEMORY_MODE=auto` ใน environment ของ Pod/`.env` คง key เดิมและปรับ budget ที่จำเป็นตาม `.env.example`
3. รัน `bash runpod/update-bridge.sh` เพื่ออัปเดต dependencies/Bridge โดยคง ComfyUI; หากต้องใช้ adaptive launch policy ใหม่ด้วย ให้รอคิวว่างแล้ว `stop.sh all` / `start.sh image` ตามคำสั่งที่สคริปต์รองรับ
4. Deploy เว็บรุ่นเดียวกันพร้อม persistent DATA_DIR และ SESSION_SECRET เดิม ตรวจ `/api/meta/version` เป็น 1.56.0 และ `/v1/capabilities` เป็น protocol v1
5. ใน admin Studio ตรวจ diagnostics, ทดลองภาพเล็กตามขนาดที่ต้องการทดสอบ แล้วทดสอบปิด/เปิดหน้าและกู้ Job ID เดิม ตรวจว่าไม่เกิด prompt ซ้ำ
6. รัน [benchmark](benchmark/README_TH.md) บน GPU จริง เก็บ cold/warm, success rate, RAM/VRAM และราคาเช่าจริงก่อนตัดสินใจเลือกเครื่อง

`stop.sh` หยุด service จริง จึงไม่ควรใช้ระหว่างมี sampling หากต้องการให้ภาพจบก่อน Local Worker มีคู่มือแยกที่ [local-worker/README_TH.md](../local-worker/README_TH.md) ไม่มีการเช่า GPU หรือเปิดบริการมีค่าใช้จ่ายเพิ่มโดยคำสั่งพัฒนาเหล่านี้
