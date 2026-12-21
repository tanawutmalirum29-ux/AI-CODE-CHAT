# ติดตั้งและเก็บโมเดล Runpod

ใช้ [คำสั่งตามชุด AI ใน README](../README.md) บน Pod ที่เตรียมไว้แล้ว ตัวติดตั้งไม่สร้าง Pod ไม่สร้างหรือลบ Volume และไม่ Terminate ให้

## เลือกพอร์ต HTTP

- เลือกอัตโนมัติจาก [GET /v2/pods/{id}](https://docs.runpod.io/api-reference-v2/pods/get-a-pod) เมื่อ Pod มี `RUNPOD_API_KEY` ที่อ่าน Pod นี้ได้ อ่านเฉพาะ `ports` ที่ลงท้ายด้วย `/http` ค่าอัตโนมัติข้าม 22 และ 8888 ไม่ใช้หมายเลข TCP ภายนอก ไม่ต้องใส่คีย์บัญชีเพิ่ม
- ถ้าไม่มีสิทธิ์อ่านรายการ ระบบจะลอง 8000 แล้ว 8001 สำหรับแชทและ VL เดี่ยว ชุดอื่นเริ่มที่ 8001 ถ้าใช้เลขอื่นให้ตั้ง `AICC_PORT=9008` หรือระบุรายการ `AICC_HTTP_PORTS=9008,12041` ตาม [HTTP services](https://docs.runpod.io/pods/configuration/expose-ports) ที่เปิดจริง ตัวเลือกพอร์ตเดียวมาก่อนรายการ รองรับ `STORY_PORT`, `VISION_PORT` และ `IMAGE_PORT` ตามชุดเดิม
- ถ้าพอร์ตที่กำลังตรวจไม่ว่าง ตัวติดตั้งจะหยุดโปรเซสที่ฟังพอร์ตนั้นแม้กำลังรับงานหรือฟังหลายพอร์ต บริการอื่นในโปรเซสเดียวกันจะหยุดด้วย ถ้ายังไม่ปิดหลัง SIGTERM จะส่ง SIGKILL แล้วลองเปิดพอร์ตเดิมซ้ำ จากนั้นจึงตรวจคำตอบสุ่มผ่าน HTTPS ของ Pod ก่อนโหลดโมเดล ไม่ส่งคีย์โมเดลในขั้นนี้
- เว้น PID 1, ตัวติดตั้งและโปรเซสแม่, Jupyter และ SSH ถ้าไม่มีสิทธิ์เปิดพอร์ตหรือหยุดโปรเซส ระบบจะแจ้งเหตุใน Terminal
- หลังกำหนดพอร์ตแล้ว ระบบจะตรวจ API ในเครื่องและผ่าน Proxy ก่อนออก QR ใช้เลขเดียวกับที่ Terminal แสดงในการดูสถานะหน้า GPU พอร์ตภายใน Ollama ที่สุ่มขึ้นไม่ต้องเปิดสาธารณะ
- ถ้าเคยเจอ `Check HTTP port 8000` แต่เปิด 8001 ไว้ ให้รันคำสั่ง 14B เดิมบน Pod เดิม ระบบตรวจและใช้ไฟล์ที่มีอยู่แล้ว จะทดสอบ inference ใหม่ ดูแลไฟล์สำคัญก่อน [แก้ไข Pod](https://docs.runpod.io/pods/storage/types) เพราะข้อมูลใน container disk อาจถูกล้าง

## ตรวจแผนก่อนติดตั้ง

คำสั่งนี้ดึงซอร์สจาก main ตรวจ mount และคำนวณขนาดเท่านั้น ไม่เปิดบริการ ไม่อ่านหรือเขียนแคชโมเดล

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_PLAN=1 AICC_MODEL=combo bash
```

ใช้บรรทัดนี้บน **Pod ส่วนตัวที่ได้รับอนุญาตให้ใช้ GPU** เพื่อเริ่มตัวติดตั้งจริงจาก main เลือกชุดในเมนู หยุดงานเดิมและสำรองผลงานก่อน

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | bash
```

## ตั้งค่า Storage

ตัวแปรทั้งหมดใส่หลัง `|` ก่อน `bash` ได้ในบรรทัดเดิม เช่น `AICC_MODEL=vl AICC_STORAGE=global AICC_VOLUME=/models bash`

| ตัวแปร | วิธีใช้ |
|---|---|
| `AICC_STORAGE=auto` | อ่าน Linux mountinfo และข้อมูล Network เมื่อมี `RUNPOD_VOLUME_ID` ตรวจชื่อ mount, filesystem และ source เลือก Global ก่อน Network หากระบุชนิดไม่ได้ใช้ ephemeral และแจ้งเตือน |
| `AICC_STORAGE=global` หรือ `network` | เลือกชนิดที่ต้องการ ใช้ `AICC_VOLUME` ร่วมด้วยหากใช้เส้นทางเฉพาะหรือชนิด filesystem ไม่ชัดเจน |
| `AICC_VOLUME=/workspace-global` | ชี้ที่ mount จริงเท่านั้น หากตั้งทั้งชนิดและ path ผู้ใช้เป็นผู้ยืนยันชนิดเอง ตรวจให้ตรง Console |
| `AICC_STORAGE=ephemeral` | ไม่อ่านหรือเขียนคลังถาวร แม้มี Volume แนบอยู่ |
| `AICC_IMPORT_NETWORK` | ระบุ mount ของ Network เดิมที่ต้องการอ่านเมื่อใช้ Global ตั้ง `off` เพื่อข้าม |
| `AICC_WRITER_POD` | ID ของ Pod เดียวที่อนุญาตให้เผยแพร่โมเดล เมื่อไม่ได้กำหนดอ่านอย่างเดียวทั้ง Network และ Global |
| `AICC_OTHER_BYTES` | สำหรับผู้เขียน Global ต้องกรอกจำนวนไบต์รวมทั้งบัญชีนอกโฟลเดอร์แคชนี้ หากไม่ทราบให้เว้นตัวแปร ระบบปิดการเขียน |
| `AICC_LOCAL_ROOT=/opt/aicc` | ต้องเป็นโฟลเดอร์เฉพาะบน container disk ต้องไม่มี mount ซ้อนหรือ symlink |
| `AICC_DOWNLOAD_WORKERS=4` | เลือก 1–8 การเชื่อมต่อสำหรับไฟล์ใหญ่ ตั้ง 1 เพื่อดาวน์โหลดตามลำดับ |
| `GPU_HOURLY_RATE` | ค่า GPU เป็น USD ต่อชั่วโมงจากหน้าค่าเช่าจริง เว้นว่างหากไม่ทราบ |

ตรวจด้วย `findmnt -o TARGET,SOURCE,FSTYPE` เทียบ Console ไม่ควรเดาจากชื่อโฟลเดอร์ โดยเฉพาะเมื่อใช้ mount กำหนดเอง Runpod ไม่ได้สัญญาชื่อ filesystem คงที่ การตรวจอัตโนมัติจึงอาจผิดได้ โดยเฉพาะ FUSE ที่ `/workspace` ซึ่งโปรแกรมใช้ข้อจำกัดของ Global ไว้ก่อนเมื่อไม่มีข้อมูล Network

[Storage overview](https://docs.runpod.io/storage/overview) · [Global](https://docs.runpod.io/storage/globalvolume/overview) · [Global สำหรับ Pods](https://docs.runpod.io/storage/globalvolume/globalvolume-pods) · [Network](https://docs.runpod.io/storage/network-volumes) · [Pod disks](https://docs.runpod.io/pods/storage/types)

- Global ใช้กับ GPU Pod ได้หนึ่ง Volume ต่อ Pod ข้ามศูนย์ข้อมูลที่รองรับได้ ตรวจตัวเลือกหลังเลือก GPU ใน Console เอกสารไม่ได้กำหนดรายชื่อ GPU และศูนย์ข้อมูลตายตัว บัญชีทีมต้องให้ Admin สร้าง ค่าเริ่มต้น `/workspace` หรือ `/workspace-global` เมื่อแนบ Network ด้วย การกำหนด path เองอาจทำให้ Network ไปที่ `/workspace-2` ใช้ Runpod PyTorch เพราะ template ที่ติดตั้ง Python ลง Global เช่น ComfyUI ทางการอาจใช้ไม่ได้
- Global เป็น object storage ไม่มี permission bits, file lock, atomic rename, hard link หรือ S3 API ของ Network เมื่อเขียนชื่อเดียวกันครั้งสุดท้ายชนะ การเปลี่ยนแปลงอาจมองเห็นช้า รายการ directory มีแคชหนึ่งนาที การเขียนอาจช้า ไม่มีความเร็วที่รับประกันในเอกสาร
- Network มี filesystem เต็มรูปแบบ เห็นข้อมูลทันที แนบได้สูงสุดสี่ Volume ในศูนย์ข้อมูลเดียวกับ Pod หน้าคู่มือระบุ 200–400 MB/s สูงสุด 10 GB/s เลือก path เองเมื่อมีหลายชุด คลังเดิมใต้ `ComfyUI/models`, `runpod/story/models`, `runpod/vision-friend/models` และ `runpod/hyperswap/facefusion/.assets/models` ใช้ได้เมื่อชื่อและ SHA-256 ตรง ไม่ย้ายคีย์หรือโปรแกรมเก่ามา

## ย้ายโมเดลจาก Network ไป Global

ใช้ Pod ในศูนย์ข้อมูลเดียวกับ Network เดิม แนบ Network และ Global ตั้งแต่เริ่ม ตรวจใน Console ว่า Network อยู่ที่ `/workspace` และ Global อยู่ที่ `/workspace-global` หากตำแหน่งต่างออกไปให้ใช้ค่าจริง ในโหมด Global จะค้นหา Network ที่ระบุชนิดได้บน `/workspace` หรือ `/workspace-2` โดยอัตโนมัติ

ตัวอย่างสำหรับ **ผู้เขียนเครื่องเดียว** เมื่อแน่ใจว่ายอด Global ส่วนอื่นรวมทุก Volume เท่ากับ 0 ไบต์ และอนุญาตค่าอ่านเขียนแล้ว เปลี่ยน `AICC_OTHER_BYTES` ให้ตรงยอดอื่นจริงก่อนใช้ หากยังไม่ทราบให้เอาทั้ง `AICC_WRITER_POD` และ `AICC_OTHER_BYTES` ออก ระบบยังอ่านโมเดลเก่ามาใช้ได้

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=image AICC_STORAGE=global AICC_VOLUME=/workspace-global AICC_IMPORT_NETWORK=/workspace AICC_WRITER_POD="$RUNPOD_POD_ID" AICC_OTHER_BYTES=0 bash
```

ลำดับค้นหาคือดิสก์ใน Pod, แคช Global, แคช Network และพาธโมเดลรุ่นเดิม จากนั้นจึงใช้ต้นทางหากไม่มีไฟล์ที่ตรวจผ่าน อ่านเฉพาะโมเดลที่ชุดนั้นต้องใช้ ตรวจไปพร้อมกับการคัดลอกลง Pod แล้วเผยแพร่ไฟล์ที่ผ่านเท่านั้น ไม่ต้องย้ายทั้ง `/workspace` การคัดลอกทั้งโฟลเดอร์อาจพาคีย์ ประวัติ และคิวไปด้วย

ตรวจผลโดยใช้ Pod อีกเครื่องที่แนบเฉพาะ Global แบบอ่านอย่างเดียว แล้วดูว่า log ของไฟล์ใหญ่แสดง `global` และ SHA-256 ผ่าน การมีชื่อไฟล์ในรายการอย่างเดียวไม่ยืนยันว่าเขียนสำเร็จ ไม่ลบ Network อัตโนมัติ ค่าเช่า Network อาจดำเนินต่อแม้ Terminate Pod

## ลำดับการติดตั้งและกู้คืน

1. ตรวจ GPU, VRAM, RAM และพื้นที่ว่าง ใช้ NVIDIA Ampere ขึ้นไปสำหรับภาพ ต้องมี VRAM รวมอย่างน้อย 15,000 MiB ว่าง 12,000 MiB และ RAM ว่าง 24 GiB ตรวจ kernel CUDA, PyTorch FP8 และ torchvision ก่อนใช้ ComfyUI รุ่น v0.49.3 ที่ตรึง commit ถ้าไม่มี git, ss, flock, zstd หรือ ffmpeg ที่ชุดนั้นต้องใช้ จะพยายามติดตั้งบน Debian/Ubuntu เมื่อเป็น root
2. ใช้ Pod ส่วนตัวเท่านั้น ทุกชุดรวมถึงการเตรียม Wan จะหยุดบริการ AI และงาน GPU ที่ระบุได้ใน Pod โดยไม่รอคิว ยกเลิกงานภาพและวิดีโอที่ยังไม่เสร็จ เก็บไฟล์โมเดลและผลงานที่เสร็จแล้วไว้ ไม่ต้องตั้งค่าเพิ่ม โหมด `AICC_PLAN=1` ตรวจแผนอย่างเดียว
3. ตรวจไฟล์ใน Pod ก่อน แล้วอ่านจาก `<mount>/aicc-models-v1` พร้อมตรวจขนาดและ SHA-256 ระหว่างคัดลอก ถ้าไม่มีสำเนาที่ถูกต้องจึงดาวน์โหลดจากผู้เผยแพร่ ตรวจ [manifest](manifests/assets.json) และ [v23](qwen_download.py) ตามเวอร์ชันใน Git โดยไม่เชื่อข้อมูลจาก Volume ติดตั้งเฉพาะชุดที่เลือก Ollama ใช้ native manifest กับ blobs ในเครื่อง ComfyUI และ FaceFusion อ่านจากดิสก์ในเครื่อง การอ่านตรงจาก Global สำหรับ mmap และการเปิดโมเดลซ้ำยังไม่ได้ยืนยัน
4. หากเน็ตหลุด รันคำสั่งเดิมใน Pod เดิมเพื่อใช้ `.part` และจุดต่อใน `.ranges` ถ้าต้นทางไม่รองรับ Range อาจเริ่มใหม่ ไฟล์เสียที่มีอยู่จะถูกแยกไว้ในเครื่อง ตรวจไฟล์ `.invalid-*` และพื้นที่คงเหลือเอง หากใช้ HF_TOKEN ให้เก็บใน Runpod Secrets เท่านั้น
5. ผู้เขียนใช้ชื่อใหม่ต่อการส่งไฟล์ มี digest ขนาดและเลขสุ่ม ไม่เขียนทับหรือลบข้อมูลถาวร เก็บ manifest เมื่อส่งสำเร็จ โปรแกรมนับไฟล์ทุกชิ้นที่มองเห็นในโฟลเดอร์และสำรองงบใน Pod สำหรับไฟล์ที่ยังไม่เห็น การเขียนขาดช่วงอาจทิ้งไฟล์บางส่วน ผู้ใช้ต้องตรวจเอง อย่าเปิดผู้เขียนหลายเครื่อง เพราะรายการที่ล้าหลังอาจทำให้เกิดสำเนาซ้ำและคิดพื้นที่ผิด ไม่มี distributed lock หรือ API รับประกันยอดทั้งบัญชี
6. สร้าง runtime, venv, logs, SQLite, ไฟล์งานและคีย์ใต้ `/opt/aicc` ใน Pod ใช้ cache ของ pip และตรวจ dependency ก่อนติดตั้ง ComfyUI ซ้ำ ติดตั้งภาพทดสอบด้วยคำขอ 512×512 โดยคง 4 steps, CFG 1, euler_ancestral และ beta ชุด video ทดสอบ Wan 640×640 หนึ่งวินาทีด้วย การทดสอบใช้เวลา GPU จริง คำสั่ง `install-wan-video-model.sh` เดิมเตรียมเฉพาะไฟล์ ไม่เปิดบริการ
7. ตรวจการปฏิเสธคำขอไม่มีคีย์และรายชื่อโมเดลผ่าน API แชททดสอบข้อความ VL ส่งภาพสีแดงเพิ่ม ชุดรวมเปิด Ollama และ ComfyUI เฉพาะ 127.0.0.1 บนพอร์ตภายในที่ไม่ชนกัน ภายนอกใช้ HTTP พอร์ตเดียวที่ตรวจผ่าน ใช้คิว GPU เดียว รอ ComfyUI คืนหน่วยความจำก่อนส่งให้ VL และตรวจรายการที่โหลดใน Ollama ก่อนเริ่มงาน GPU ถัดไป เมื่อผ่านจึงแสดง MODEL READY ตรวจคำตอบและคุณภาพงานด้วยตนเองด้วย
8. HyperSwap ใช้ `hyperswap_1a_256` และ pixel boost 512×512 ผ่าน FaceFusion 3.10.1 ใช้เฉพาะภาพที่ได้รับอนุญาต ถ้าต้องการทดสอบจริงตอนติดตั้ง กำหนด `AICC_SWAP_CONSENT=1 AICC_SWAP_SOURCE=/path/source.png AICC_SWAP_TARGET=/path/target.png` ภาพละไม่เกิน 8 MiB ผลทดสอบประมวลผลใน Pod ไม่จัดเก็บบน Volume เว็บใช้ POST `/v1/images/face-swap` พร้อมคีย์และ consent ทุกครั้ง

ไฟล์สถานะ `/opt/aicc/runpod/install.json` แสดงเวลาติดตั้งและขนาดที่ตรวจได้ ค่าในหน้า GPU เป็นข้อมูลล่าสุดจากการติดตั้ง ส่วนสถานะ GPU ขณะทำงานให้ดูปุ่มสถานะ GPU / RAM ใน Bridge ห้ามเผยแพร่ API Key หรือ PNG ถ้าพอร์ตไม่ตรงให้ตรวจ Expose HTTP Ports, Pod ID และ logs ใน `/opt/aicc/logs` ก่อนรันซ้ำ

## ก่อน Terminate

การเชื่อมต่อหลุดไม่ได้ยกเลิกคิวเสมอ ให้เปิด Studio และตรวจรายการอีกครั้ง หน้า GPU ตรวจจำนวนผลงานที่เว็บบันทึกในบัญชี สถานะรอบันทึก และประวัติแชทที่เปิดอยู่ ไม่สามารถยืนยันไฟล์ในเครื่องผู้ใช้หรือบัญชีอื่นได้ ดาวน์โหลดและเปิดผลงานสำคัญก่อนปิด Pod โดยเฉพาะวิดีโอและงาน API โดยตรง การเก็บข้อมูลเว็บขึ้นกับ backend และการสำรองเว็บด้วย

Bridge ใช้การเก็บผลตามอายุเดิม 7 วันเมื่อ Pod ยังอยู่ รายการป้องกันการส่งซ้ำ 30 วัน คิวภาพจำกัดพื้นที่เริ่มต้น 10 GiB และสำรองดิสก์ 1 GiB ดู [รายละเอียด](ASYNC_IMAGE_JOBS_TH.md) ภาพชั่วคราว HyperSwap ถูกล้างเมื่อคำขอจบ การ Terminate ทำให้ไฟล์ชั่วคราวและคีย์หายทันที

## ค่าใช้จ่ายและระยะเวลา

- Global ฟรีเฉพาะ 100 GB แรก **รวมทั้งบัญชี** ส่วนเกิน $0.09/GB/เดือน คำขอ Class A เช่นสร้าง เขียนและแสดงรายการ $0.005/1,000 คำขอ ส่วน Class B เช่นอ่านและดู metadata $0.0005/1,000 คำขอ หนึ่งการเปิดไฟล์อาจเกิดหลายคำขอ ใช้ยอดจริงใน Dashboard
- เมื่อยอดเงินเป็นศูนย์และค้างค่าบริการ Global อาจถูกลบถาวรหลัง 15 วัน แม้อยู่ในพื้นที่ฟรี บัญชีระดับ $0 ที่ไม่มี paid usage 180 วันอาจถูกลบหลังแจ้งเตือนอีก 30 วัน ควรตั้งแจ้งเตือนยอดคงเหลือและมีสำเนาของข้อมูลสำคัญ
- Container disk ตามหน้า Pod disks $0.10/GB/เดือน คิดช่วงใช้งาน ประมาณด้วยจำนวน GB ที่จัดสรร × $0.10 × ชั่วโมง / 730 เอกสาร Network แสดง $0.09/GB/เดือนสำหรับ Standard แต่ตาราง Pod disks แสดง $0.07 สำหรับ TB แรก ตรวจราคาจริงใน Console ก่อนตัดสินใจ
- เวลา GPU เป็นค่าเช่าต่อชั่วโมง × วินาที / 3,600 เปรียบเทียบเวลาตอนดาวน์โหลดจากต้นทาง ตอนอ่านแคช และตอนเตรียม runtime รวมค่าเก็บและค่าคำขอด้วย [วิธีวัด](benchmark/README_TH.md) ยังไม่มีผลวัด Runpod จริง จึงยังสรุปไม่ได้ว่าวิธีใดประหยัดที่สุด
