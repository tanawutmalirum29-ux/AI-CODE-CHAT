# AI Code Chat

## ส่งภาพและวิดีโอ

กด **+** ในแชท แชทโปรเจกต์ หรือ Studio เลือกจากเครื่องหรือ **Image Vault** แล้วตรวจไฟล์ก่อนยืนยัน การเลือกใช้โควตาตามช่องแนบและจำนวนไฟล์ที่มีอยู่ ไม่ขึ้นกับชื่อโมเดลหรือข้อมูล Vision เลือกโมเดลปลายทางก่อนส่ง หากปลายทางไม่รับอินพุต ระบบจะแสดงข้อผิดพลาด โดยไม่เปลี่ยนรุ่นหรือส่งซ้ำแบบตัดไฟล์ออก

- แชทใช้ไฟล์ที่แนบในรอบนั้น สูงสุด 8 ไฟล์ ไฟล์รวมสูงสุด 8 MiB บน Worker และ 24 MiB บน Node ภายใต้ขนาดคำขอที่เซิร์ฟเวอร์รับได้ ข้อมูลจาก Vault อ่านด้วยสิทธิ์ของเจ้าของผ่าน `IMAGE_VAULT`
- Studio ใช้ช่องอ้างอิง มาสก์ ใบหน้าและเป้าหมายตามงาน การสลับหน้ายังต้องมีสิทธิ์และความยินยอม หาก workflow ที่ติดตั้งรองรับภาพเดียวแล้วได้รับหลายภาพ RunPod API จะตอบ `422 unsupported_input_count`
- เว้นช่องจำนวนโทเคนไว้เพื่อใช้ค่าอัตโนมัติ ระบบอ่านบริบทที่โมเดลประกาศและค่าที่โหลดจริง เลือกค่าที่ต่ำกว่าของทั้งสอง หักข้อความ เครื่องมือและพื้นที่สำรองจากหน้าต่างที่ใช้ร่วมกัน แยกเพดานอินพุตและเอาต์พุตของ API ที่กำหนดแยกกัน เมื่อได้รับสถานะคำตอบเต็ม ระบบหยุดต่อคำตอบอัตโนมัติ
- Ollama ใช้ `/api/show`, `/api/tags`, `/api/ps` และ VRAM ที่ว่างเพื่อประมาณขนาด KV cache ส่วน llama.cpp ใช้ `/props` และ tokenizer เมื่อมีให้ใช้ ค่าของสื่อและ API ที่ไม่มี tokenizer เป็นค่าประมาณ หากไม่มีข้อมูลขีดจำกัด ระบบให้ปลายทางจัดการตามโปรโตคอลของผู้ให้บริการ เว็บอ่าน VRAM ของ API ภายนอกได้เฉพาะเมื่อปลายทางเปิดเผย
- งาน ComfyUI ตรวจ RAM ดิสก์ VRAM และขนาดเฟรมตามงานจริง FaceFusion ปรับการใช้หน่วยความจำตามสถานะเครื่อง ไม่มีการลดคุณภาพเงียบ ๆ ค่าที่เหมาะสมต้องยืนยันด้วยการรันบนเครื่องปลายทาง

### คลังโมเดล Runpod

**ใช้คำสั่งเดิมได้ทั้งเมื่อแนบและไม่แนบ Volume** ใช้ PyTorch template ที่เก็บซอฟต์แวร์บน container disk และเผื่อพื้นที่ใน Pod ให้พอสำหรับโมเดลชุดที่เลือก

| การแนบใน Runpod | ที่เก็บโมเดลเมื่อใช้คำสั่งเดิม |
|---|---|
| Global อย่างเดียวหรือพร้อม Network | Global Volume ที่แนบกับ Pod ปัจจุบัน ใช้ได้กับทุกบัญชีหรือทีมที่มีสิทธิ์ |
| Network อย่างเดียว | Network Volume ที่แนบ หากมีหลายชุดระบุ `AICC_VOLUME` เป็นพาธจริงที่เลือก |
| ไม่แนบทั้งสองแบบ | เมื่อ Runpod ยืนยันแล้ว ระบบแจ้งก่อนใช้ดิสก์ชั่วคราวใน Pod ไฟล์อาจหายเมื่อหยุดหรือเปลี่ยน Pod |

ระบบตรวจ ID และ path จาก Runpod API เทียบกับ Linux mount และทดสอบเขียนอ่านกลับ หากยืนยันการแนบไม่ได้ พบ ID ผิด หรือ Volume หลุดจะหยุด ดู[การตรวจและย้ายโมเดล](#ตรวจและย้ายโมเดลเดิม) ก่อนปิด Pod เดิม

**เริ่มชุดภาพบน Pod ใหม่** เปิด HTTP เช่น 8001 แล้วรันใน Terminal

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash
```

**ถ้าต้องการใช้ดิสก์ใน Pod โดยตรง** แม้ API อ่านข้อมูลการแนบไม่ได้ ให้เพิ่ม `-s -- --local` หลัง `bash` โดยไม่ต้องตั้ง Secret เพื่ออ่านข้อมูล Volume

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --local
```

เปลี่ยน `--local` เป็น `--global` หรือ `--network` เพื่อบังคับใช้เฉพาะ Volume ที่ระบุ หากต้องการชุดอื่นใส่ชื่อชุดต่อท้าย เช่น `bash -s -- --local video` คำสั่ง `install.sh` ทุกชุดรับ `AICC_STORAGE=auto|global|network|ephemeral` เช่นกัน

เลือก[ชุดอื่น](#เลือกชุดอัตโนมัติ) ด้วย `AICC_MODEL` เช่น `vl`, `combo`, `coder`, `qwen4`, `video` หรือ `sulphur` ใช้คลังเดียวกันทุกชุด ดาวน์โหลดเฉพาะชุดที่เลือก การติดตั้งซ้ำอาจหยุดงานที่รันอยู่ ส่วนคำสั่งตรวจและย้ายไม่หยุดบริการ

### เปลี่ยนบัญชีที่ล็อกอิน Runpod

1. หลังเปลี่ยนจากบัญชี A เป็น B ให้เปิด Pod ของ B ใน Console และรันคำสั่งเดิมใน Terminal ของเครื่องนั้น ตัวติดตั้งตรวจ `RUNPOD_POD_ID` และข้อมูลการแนบของ Pod ที่รันคำสั่งทุกครั้ง ใช้ `--share` เพื่อเชื่อมเว็บโดยไม่กรอกรหัสหรือสแกน QR เลือก `--local` ได้แม้ไม่มีสิทธิ์อ่านข้อมูล Volume
2. ถ้าบัญชีหรือทีม B มีสิทธิ์แนบ Volume เดิม ให้เลือกตอน Deploy แล้วใช้ `--global` ได้เลย ถ้าเป็นคลังใหม่ที่ว่าง ระบบจะดาวน์โหลดไฟล์ที่ขาด หากมีสำเนาที่ B ได้รับอนุญาตและมองเห็นอยู่แล้ว ให้[ย้ายด้วย `--migrate`](#ตรวจและย้ายโมเดลเดิม) ก่อนติดตั้งเพื่อเลี่ยงการดาวน์โหลดซ้ำ
3. การสลับล็อกอินในเบราว์เซอร์ไม่โอนสิทธิ์หรือไฟล์จาก A และไม่หยุด Pod เดิม หากเลิกแชร์ให้กด Ctrl+C ใน Terminal เดิม และจัดการ Pod กับค่าใช้จ่ายใน A แยกต่างหาก

ปกติไม่ต้องกำหนด ID หากต้องการจำกัดเฉพาะคลังเดียว ให้ตั้ง `AICC_GLOBAL_VOLUME_ID` เป็น ID ที่คัดลอกจาก Console ของบัญชีนั้น โหมดอัตโนมัติและ `--global` จะหยุดก่อนเขียนเมื่อ ID ไม่ตรงหรือไม่มี Global หากเปลี่ยนบัญชีให้ตรวจตัวแปรที่เคยตั้งใน template เช่น ID พาธ และ Pod ผู้เขียน [ดูรายละเอียด](runpod/IMAGE_QUICKSTART_TH.md#การใช้-global-volume)

### แชร์ Runpod ให้เว็บโดยสมัครใจ

เจ้าของ Pod ที่มีสิทธิ์ใช้เครื่องสามารถติดตั้งและเปิดรับงานจาก [AI Code Chat](https://ai-code-chat.tanawutmalirum29.workers.dev/admin/coding#gpu) ได้ในคำสั่งเดียวด้วย `--share` เจ้าของ Pod รับค่าเช่า GPU ค่าพื้นที่และค่าโอนข้อมูลตลอดเวลาที่ใช้บริการ รอให้งานเดิมจบก่อนติดตั้ง เพราะตัวติดตั้งอาจหยุดบริการและยกเลิกงานเดิมของโปรเจกต์

**ตัวอย่างชุดสร้างภาพบนดิสก์ใน Pod** ใช้ได้โดยไม่ตั้ง Runpod Secret ไม่ต้องแนบ Volume เปิด HTTP Proxy กรอกรหัสหรือสแกน QR ไฟล์บนดิสก์นี้อาจหายเมื่อหยุดหรือเปลี่ยน Pod

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --local image
```

**ตัวอย่างแชท อ่านภาพและสร้างภาพด้วย Global Volume ของ Pod นี้** ใช้กับ Pod ที่แนบ Volume และอ่านข้อมูลการแนบจาก Runpod API ได้เท่านั้น หากยืนยันไม่ได้ การติดตั้งจะหยุดก่อนดาวน์โหลดโมเดล

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --global combo
```

เปลี่ยนชื่อชุดท้ายคำสั่งได้ตามตาราง ใช้ `--network` สำหรับ Network Volume หรือเอาเฉพาะตัวเลือกพื้นที่ออกเพื่อใช้การตรวจอัตโนมัติแบบเดียวกับการติดตั้งส่วนตัว การตรวจข้อมูล Volume อาจต้องใช้สิทธิ์อ่าน Pod ซึ่งแยกจากการเชื่อมเว็บ คำสั่งที่ไม่มี `--share` ยังคงเป็นการติดตั้งส่วนตัว

| ชุดที่เลือก | งานที่เว็บส่งให้ได้ |
|---|---|
| `14`, `32` | สนทนา |
| `vl`, `qwen4` | สนทนาและวิเคราะห์ภาพหนึ่งภาพ |
| `image` (ค่าเริ่มต้น) | สร้างภาพ 768 × 768 |
| `combo` | สนทนา วิเคราะห์ภาพ หรือสร้างภาพ |
| `video`, `sulphur` | สร้างภาพหรือวิดีโอ 640 × 640 ยาว 2 วินาที |
| `hyperswap` | สลับใบหน้าเมื่อได้รับความยินยอมจากบุคคลในภาพทั้งสอง |
| `coder` | ตอบคำถามโค้ดด้วยข้อความ เลือกขนาดอัตโนมัติ หรือกำหนด `AICC_CODER=14` หรือ `AICC_CODER=30` ก่อน `bash` |
| `mali4`, `mali4u`, `mali17`, `mali06` | สนทนาด้วยมะลิรุ่นที่เลือกบน Runpod |

**ใช้กับคำสั่งรายโมเดลเดิม** เปลี่ยนท้ายคำสั่งจาก `bash` เป็น `bash -s -- --share --local` หรือเพิ่ม `--share` หลัง `bash -s --` ที่มีอยู่แล้ว เช่น

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=video bash -s -- --share --local
```

ใช้ได้กับสคริปต์รายชุดของ Qwen3, Image + VL, HyperSwap และ `ai-server/install.sh` สำหรับมะลิใน Runpod เมื่อเพิ่ม `--share` กับ `install-wan-video-model.sh` ระบบจะเตรียมชุด `video` และเปิด API ด้วย คำสั่งตรวจ ย้าย และลบไฟล์ใช้แยกจากการแชร์

1. **บน Pod** ตัวรับงานตรวจรายการโมเดลผ่าน API ภายในเครื่องก่อนลงทะเบียนผ่าน HTTPS ไปยัง `ai-code-chat.tanawutmalirum29.workers.dev` รอให้ Terminal แสดงว่าเว็บรับการเชื่อมต่อพร้อมหมายเลขเครื่อง เปิด Terminal ค้างไว้ ใช้หนึ่งชุดต่อ Pod และเปิดพร้อมกันได้หลาย Pod
2. **บนเว็บ** แอดมินเปิด **GPU และ RunPod → GPU ที่เปิดให้เว็บใช้ร่วมกัน** ดูหมายเลขเครื่อง รุ่น และสถานะว่าง เลือกชนิดงานและโมเดลหรือให้ระบบเลือกเครื่องว่าง แล้วอนุญาตส่งงานนั้น เครื่องหนึ่งรับทีละงาน เมื่อไม่มีเครื่องตรงรุ่นที่ว่างระบบจะแจ้งให้ลองใหม่
3. **ข้อมูลที่ส่ง** ใช้เฉพาะข้อความและภาพที่เลือกในแบบฟอร์มนี้ เครื่องภายนอกอาจเก็บข้อมูลหรือส่งผลที่ไม่น่าเชื่อถือ ห้ามส่งคีย์หรือข้อมูลลับ เบราว์เซอร์แปลงภาพเป็น JPEG ใหม่โดยตัดชื่อไฟล์และข้อมูลกำกับ ระบบแยกจากประวัติแชท คลังไฟล์ และคิว GitHub โหมด Coder ที่แชร์ไม่มีสิทธิ์เรียกเครื่องมือหรือรันคำสั่ง
4. **ผลลัพธ์** ข้อความไม่เกิน 128 KiB สื่อไม่เกิน 8 MiB ดาวน์โหลดผลที่ต้องการทันที งานเก็บในหน่วยความจำ ผลเรียกดูได้ไม่เกิน 5 นาทีและอาจหายเมื่อเซิร์ฟเวอร์รีสตาร์ต หากการเชื่อมต่อขาด ระบบไม่ส่งงานเดิมซ้ำให้อีกเครื่อง
5. **หยุดแชร์** กด Ctrl+C ใน Terminal หรือให้แอดมินกด **ตัดการเชื่อมต่อ** หากขาดการติดต่อ เครื่องจะหายจากรายชื่อหลังประมาณ 60 วินาที งานที่เริ่มแล้วอาจทำต่อได้ **การหยุดแชร์ไม่ได้หยุด Pod หรือค่าเช่า** ให้จัดการ Pod ใน Runpod เมื่อเลิกใช้และตรวจค่าพื้นที่ที่ยังเก็บอยู่

### อัปเดต RunPod เดิม

รอให้งานเดิมจบแล้วใช้โปรไฟล์ที่ติดตั้งอยู่ ตัวอย่างนี้ใช้ `vl` เปลี่ยนเป็น `14`, `32`, `qwen4`, `coder`, `combo`, `image`, `video`, `sulphur` หรือ `hyperswap` ตามงาน คงตัวเลือก storage และพอร์ตของ Pod เดิม ดูคำสั่งแยกตามโปรไฟล์ด้านล่าง

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=vl AICC_TEST_INFERENCE=1 bash
```

### ตรวจ Production

Cloudflare Workers Builds เชื่อมกับ `main` แล้ว GitHub Actions ตรวจ `/build.json` เทียบ SHA ของ commit กับ `X-Worker-Version` และตรวจ SHA-256 ของหน้าเว็บและสคริปต์บน Production ด้วย `node scripts/prepare-cloudflare.mjs && node scripts/verify-production.mjs` ใช้บน checkout สะอาดของ commit ที่เผยแพร่แล้ว การทดสอบแบบ dry-run ตรวจได้เฉพาะการสร้าง bundle

สำหรับ Android ให้ตรวจผล build และ emulator ของ commit ล่าสุดแยกจาก APK ที่เผยแพร่แล้ว CI ตรวจ SHA-256, package, version และใบรับรองของ APK เดิม การออก APK รุ่นใหม่ต้องใช้ `ANDROID_SIGNING` ของเจ้าของเดิม

**[AI Code Chat Server 1.0.0 สำหรับ Android](android-server/README.md)** เปิดเว็บบนมือถือด้วย APK และใช้ URL เดิมได้ ผู้ใช้ Termux ที่มีข้อมูลอยู่แล้วให้เลือกย้ายข้อมูลก่อนเริ่มครั้งแรก

## สแกน QR เชื่อมต่อ AI · 1.64.0

**Android ที่ติดตั้งแล้ว** รอให้งานเดิมจบ เปิด Termux บนเครื่องเดิม แล้วใช้ `aicc backup && aicc update && aicc status` เก็บไฟล์สำรองใน `~/.aicc/backups` เป็นความลับเพราะมีคีย์และรหัสผ่าน การอัปเดตใช้ Release และเก็บข้อมูลใน `~/.aicc/data` ห้ามล้างข้อมูลแอป ติดตั้งทับ หรือลบ `credentials.json` หลังอัปเดตให้โหลดเว็บใหม่ ตรวจรุ่นที่ [Android](https://ai-code-chat-android.tanawutmalirum29.workers.dev/api/meta/version) หรือ [Cloudflare](https://ai-code-chat.tanawutmalirum29.workers.dev/api/meta/version)

**เครื่องรันโมเดล** ใช้คำสั่งเดียวบน Linux x64/arm64, PC ผ่าน WSL2, Mac Apple Silicon หรือ Termux 64 บิตที่มี Bash และ curl เตรียมพื้นที่ว่างประมาณ 4 GiB ขึ้นไปสำหรับมะลิรุ่น 4B

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/ai-server/install.sh | bash
```

1. รอการตรวจ CPU, GPU, RAM และพื้นที่ว่าง ตัวติดตั้งเลือก Qwen3-4B-Instruct-2507 (มะลิ), 1.7B หรือ 0.6B ในรูปแบบ GGUF Q4_K_M ตรวจ SHA-256 และเปิด llama.cpp จากนั้นจะเห็น QR ใน Terminal และไฟล์ `~/.aicc-ai/AICC2.png` เก็บภาพไว้ส่วนตัว
2. ล็อกอินแอดมินบน **เว็บเดิมที่ต้องการใช้** เปิด [การเชื่อมต่อบน Android](https://ai-code-chat-android.tanawutmalirum29.workers.dev/admin#providers) หรือ [การเชื่อมต่อบน Cloudflare](https://ai-code-chat.tanawutmalirum29.workers.dev/admin#providers) กด **สแกน QR เชื่อมต่อ AI** ใช้กล้องหรือเลือกภาพ QR ได้ทั้งหน้าแอดมิน หน้า Coding ในเมนู GPU และ RunPod และหน้า Studio ส่วนตัว
3. เมื่อยืนยันรายการโมเดลแล้ว กด **เริ่มแชต** ระบบเลือกโมเดลในตัวเลือก AI เดิมและเปิดโหมดแชตปกติ เปลี่ยนโมเดลจากแถบแชตหรือเปิด AI Agent ภายหลังได้ ดู Online / Offline ในการเชื่อมต่อ กด **จัดการคีย์ AI → ••• → ลบคีย์** เพื่อยกเลิก หรือ **ลบรายการ** เพื่อลบ Provider ประวัติแชตเดิมยังอยู่
4. รหัสเดียวใช้กับเว็บเดียว อายุ 10 นาที สร้างใหม่จากอีก Terminal บนเครื่องโมเดลด้วย `~/.aicc-ai/aicc-ai --renew` ถ้าจะเพิ่มเว็บที่สองให้ใช้ QR ใหม่ การจับคู่ซ้ำบนเว็บเดิมจะหมุนคีย์และใช้ Provider เดิม
5. เปิดเครื่องและโปรแกรมโมเดลค้างไว้ หลังรีบูตเปิดด้วย `~/.aicc-ai/aicc-ai` ใน HOME เดิม ไม่ต้องสแกนซ้ำหากคีย์ยังใช้ได้ เครือข่ายขาดแล้วจะลองเชื่อมใหม่เอง งานที่ขาดกลางคันอาจต้องกดส่งใหม่ เครื่อง Cloud ชั่วคราวจะ Offline เมื่อถูกพัก ปิด หรือลบ

ดู[วิธีเลือกรุ่นมะลิ Uncensored และการใช้ Ollama, llama.cpp ที่เปิดอยู่, API แบบ OpenAI, Cloud GPU และการตั้งค่าเครือข่าย](docs/ai-server-th.md) QR **AICC1** ของ RunPod ใช้ช่องสแกนเดียวกันได้ตามเดิม

## Android Self-hosted · 1.64.0

**สำหรับเจ้าของเว็บ AI Code Chat เดิม** ใช้คำสั่งนี้บนโทรศัพท์เครื่องเดียว จะได้ URL คงที่ `https://ai-code-chat-android.tanawutmalirum29.workers.dev/admin` โดยไม่ต้องซื้อโดเมน

```bash
bash -c "$(curl -fsSL --retry 3 https://ai-code-chat-android.tanawutmalirum29.workers.dev/install)"
```

ตั้งรหัสแอดมินใหม่สำหรับมือถือ แล้วกรอกรหัสแอดมินของเว็บเดิมเพื่อยืนยันสิทธิ์จับคู่ครั้งแรก ไม่ต้องกรอก Tunnel Token เอง เปิด Termux:Boot และอนุญาตการทำงานเบื้องหลังตามข้อ 4 ห้ามติดตั้งบนหลายเครื่องพร้อมกัน เพราะ Tunnel อาจกระจายคำขอไปคนละเครื่อง คำสั่งนี้ต้องใช้สิทธิ์แอดมินเว็บเดิมและไม่เปลี่ยนการเชื่อมต่อของเครื่องที่ตั้งค่าแล้ว

**ติดตั้งครั้งแรกสำหรับโดเมนอื่นหรือ URL ทดลอง** เปิด Termux แล้ววางทั้งบรรทัดครั้งเดียว ไม่ต้อง root หรือเปิดพอร์ตเราเตอร์

```bash
pkg install -y curl && f=$(mktemp) && curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/v1.64.0/self-hosted/android/bootstrap.sh -o "$f" && echo "71eb203446437fb6056a767bba4f2644a2790590435a97659059d39356fe53ca  $f" | sha256sum -c - && bash "$f"
```

1. ตั้งรหัส Admin 14–256 ตัวอักษร **ถ้าต้องการลิงก์เดิมหลังรีบูต** ใส่ชื่อใหม่ในโดเมนที่ควบคุมบน Cloudflare เช่น `phone.example.com` เปิดลิงก์อนุญาตและเลือกโดเมนนั้น ตัวติดตั้งสร้าง Named Tunnel และ DNS โดยไม่สั่งทับรายการเดิม หากมี Tunnel อยู่แล้วพิมพ์ `token` แล้วทำตามหน้าจอ
2. ถ้าไม่มีโดเมน กด Enter เพื่อทดลอง Quick Tunnel ฟรี URL อาจเปลี่ยนทุกครั้งที่ Tunnel เริ่มใหม่ ข้อมูลบนเครื่องยังอยู่ ลิงก์ `workers.dev` เดิมใช้เป็น DNS ของ Named Tunnel โดยตรงไม่ได้
3. รอจนตรวจหน้าเว็บผ่าน HTTPS แล้วเปิดลิงก์ `/admin` ที่พิมพ์ใน Terminal ล็อกอินและเชื่อม GitHub กับ Provider หรือ RunPod ในเว็บ เลือก **เซิร์ฟเวอร์ส่วนตัว** เพื่อดูสถานะและตั้งค่า
4. ติดตั้ง **Termux:Boot** จากแหล่งเดียวกับ Termux แล้วเปิดแอปนี้หนึ่งครั้ง อนุญาต Auto Start และ Background Activity ตั้งแบตเตอรี่เป็น Unrestricted ให้ทั้งสองแอป เปิดการแจ้งเตือนของ Termux หลังรีบูตอาจต้องปลดล็อกเครื่องก่อน อย่า Force Stop หรือล้างข้อมูลแอป

| จัดการใน Termux | คำสั่ง |
|---|---|
| เปิดและตรวจ URL | `aicc start` |
| หยุดบริการ | `aicc stop` |
| เริ่มบริการใหม่ | `aicc restart` |
| ดูสถานะและ URL | `aicc status` |
| อัปเดตจาก GitHub Releases | `aicc update` |
| ฟื้นบริการและตรวจ URL อีกครั้ง | `aicc repair` |
| ปลด Wi-Fi Only เมื่ออ่าน Wi-Fi ไม่ได้ | `aicc mobile` |
| สำรองข้อมูลรวมคีย์ | `aicc backup` |
| ถอนบริการ เก็บข้อมูลไว้ | `aicc uninstall` |

[การทำงาน การตั้งโดเมนเดิม Linux/VPS การกู้คืนและข้อจำกัด](docs/android-self-hosted-th.md) · คำสั่ง RunPod ด้านล่างใช้บน GPU แยกจากโทรศัพท์

## GitHub Agent · 1.62.0

บน Cloudflare Worker รุ่นเต็ม เลือก GitHub และสาขา เปิด AI Agent แล้วส่งคำสั่งครั้งเดียว เมื่อเห็น **ทำงานเบื้องหลังอยู่** ปิดหน้าเว็บได้ เปิดแชทเดิมเพื่อดูผล พัก ทำต่อ หรือยกเลิก ใช้แชทใหม่สำหรับงานอื่นพร้อมกัน หากเห็น **ต้องการการดำเนินการจากผู้ใช้** ให้ตรวจผลกับ Provider หรือ GitHub ก่อนส่งคำสั่งใหม่

ระบบใช้ SQLite Durable Object ต่อหนึ่งงานและ Alarm หลายรอบ รวมถึงการบันทึกผลกลับเข้าแชทแม้ปิดเบราว์เซอร์ ดู[สถาปัตยกรรม งบประมาณ การทดสอบและการนำขึ้นระบบ](docs/github-agent-th.md)

แชตและทำงานกับโค้ดใน GitHub พร้อม Studio สำหรับสร้างภาพ แก้ภาพ และวิดีโอ เว็บกับ GPU รันแยกเครื่องกันได้

## นักพัฒนา AI · 1.61.0

เปิด **ศูนย์ควบคุม → นักพัฒนา AI** ที่ `/admin/developer` ใช้ GitHub ที่เชื่อมไว้ใน AI Code Chat เลือก repository ที่มี commit แรกแล้ว เช่น README หากจะเริ่มโปรเจกต์ใหม่ ให้เลือก **สร้างระบบใหม่** ในสาขาที่ต้องการใช้เป็นฐาน

บน Pod ส่วนตัว Linux x86-64 ที่มี CUDA Toolkit และ `nvcc` เช่น PyTorch แบบ development ใช้คำสั่งเดียว

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=coder bash
```

เมื่อ Terminal ขอ URL ให้กรอกต้นทาง HTTPS ของเว็บไซต์ แล้วสร้างรหัสครั้งเดียวจาก **เชื่อม RunPod** รหัสมีอายุ 10 นาที หน้าเว็บมีปุ่มคัดลอกคำสั่งพร้อม URL และรุ่นที่เลือก Worker ติดต่อเว็บจากภายใน Pod ไม่ต้องเปิดพอร์ตเพิ่ม ใช้การเลือกพื้นที่แบบเดียวกับชุดอื่น

โปรไฟล์นี้เลือก Qwen3-Coder-30B-A3B-Instruct Q4_K_M หรือ Qwen2.5-Coder-14B-Instruct Q4_K_M ตาม VRAM ว่าง แยกจากชุดแชทและภาพด้านล่าง ระบุราคาจริงของ Pod ก่อนเริ่มงาน การหยุดงานไม่ปิดเครื่องและไม่หยุดการคิดเงินของ RunPod ดู[วิธีใช้งาน ขอบเขต Sandbox และผลทดสอบ](runpod/CODER_TH.md) ก่อนใช้กับโค้ดส่วนตัว

## ติดตั้งบน Runpod ภายในคำสั่งเดียว

**ชุดแชทและสื่อสำหรับทดลองบน Runpod** ดู [ผลทดสอบบน CPU](runpod/VALIDATION_TH.md) และ [คู่มือ](runpod/IMAGE_QUICKSTART_TH.md) ยังต้องยืนยัน GPU, HTTP Proxy และ Volume จริงบน Runpod

เมื่อใช้ Pod ส่วนตัวแล้วลบทิ้งหลังจบงาน ปกติจะไม่มีงานค้างจากรอบก่อน แต่บริการที่เริ่มพร้อม Pod ใหม่อาจจองพอร์ต AI ไว้แล้ว ตัวติดตั้งทุกชุดจึงเคลียร์พอร์ตที่ต้องใช้และคืน GPU ให้งานใหม่โดยอัตโนมัติ เพื่อให้เริ่มงานได้ด้วยคำสั่งเดียวโดยไม่ต้องปิดบริการเองหรือเปลี่ยนพอร์ต

**การติดตั้งใหม่มีสิทธิ์ก่อนงานเดิม** หากใช้ Pod เดิมซ้ำ ตัวติดตั้งจะหยุดบริการ AI และงาน GPU ยกเลิกงานภาพและวิดีโอที่ยังไม่เสร็จ และปิดโปรเซสที่ใช้พอร์ตเป้าหมายแม้มีคนเชื่อมต่ออยู่ ตามปกติจะเก็บไฟล์โมเดลและผลงานที่เสร็จแล้วไว้ หากต้องการคืนพื้นที่ดิสก์ด้วย ดู[วิธีเปลี่ยนโมเดลบน Pod เดิม](#เปลี่ยนโมเดลบน-pod-เดิม)

1. ใช้ Pod ส่วนตัวแบบ Runpod PyTorch ที่มี CUDA, Python 3.11–3.12 และ Container Disk เพียงพอ เปิด HTTP สำหรับ AI หนึ่งพอร์ต เช่น `8001` ใช้ได้ทุกชุด แยกจาก Jupyter
2. หากต้องการนำโมเดลกลับมาใช้ข้าม Pod ให้แนบ Global หรือ Network Volume เดิม Global คิดค่าคำขออ่านเขียนตั้งแต่ครั้งแรก หากแชร์ `/workspace` ให้ตั้ง `AICC_WORKSPACE_QR=0` เพื่อเก็บ QR ไว้บน Pod เท่านั้น
3. ใช้[คำสั่งติดตั้งแต่ละชุด](#เลือกชุดอัตโนมัติ) เปลี่ยนเฉพาะ `AICC_MODEL` ตัวอย่างเช่นชุดแชทและอ่านภาพ `wut-friend` ใช้คำสั่งนี้

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=vl bash
```

เลือก `14`, `32`, `vl`, `image`, `combo`, `hyperswap`, `qwen4` หรือ `video` เมื่อ API ใน Pod และผ่าน Proxy พร้อมแล้ว ทุกชุดจะแสดง QR หนึ่งรหัสและบรรทัด **QR PNG** กดรีเฟรชแถบซ้ายของ JupyterLab ที่ `/workspace` แล้วดาวน์โหลด `RunPod-8001.png` ตามพอร์ตจริง นำไปใช้ที่ **GPU และ RunPod → สแกน QR เชื่อมต่อ AI → เลือกภาพ QR**

ตัวติดตั้งตรวจไฟล์โมเดลและรายชื่อโมเดลที่ API ให้บริการ จากนั้นออก QR โดยข้ามการลองแชท วิเคราะห์ภาพ หรือเจนผลงานตัวอย่าง จึงอาจใช้เวลาโหลดโมเดลตอนส่งงานแรก ถ้าต้องการทดสอบการประมวลผลจริงก่อนออก QR ให้เติม `AICC_TEST_INFERENCE=1` ก่อน `bash` สำหรับ HyperSwap ให้ใช้[ตัวเลือกยืนยันสิทธิ์ในภาพ](runpod/IMAGE_QUICKSTART_TH.md)

| ชุด | HTTP ที่ลองก่อน | ขนาดโมเดลตาม manifest (ไบต์) | ดิสก์ใน Pod ที่แนะนำเมื่อเริ่มใหม่ |
|---|---:|---:|---:|
| Qwen3-14B Abliterated Q4_K_M | 8000 | 9,001,756,300 | 25 GB |
| Qwen3-32B Abliterated Q4_K_M | 8000 | 19,762,152,624 | 35 GB |
| Qwen3.5 27B Abliterated Q4_K_M | 8000 | 17,420,433,664 | 35 GB |
| Qwen Rapid AIO v23 | 8001 | 28,453,802,942 | 60 GB |
| ภาพ + VL | 8001 | 45,874,236,606 | 85 GB |
| HyperSwap 1a และโมเดลประกอบ | 8001 | 1,465,626,690 | 30 GB |
| ภาพ + วิดีโอ Wan 2.2 TI2V-5B | 8001 | 46,598,769,647 | 85 GB |
| Qwen4 พร้อม Vision และ LoRA | 8001 | 31,991,638,976 | 64 GB |
| ภาพ + Sulphur 2 พร้อมเสียง | 8001 | 67,725,420,830 | 120 GB |

รวมไฟล์ทั้ง catalog ทุกทางเลือก รวม Coder มะลิ และ FaceFusion Docker หลังหัก digest ซ้ำ 206,656,759,603 ไบต์ การติดตั้งตามปกติใช้เฉพาะชุดที่เลือก ตรวจค่าใช้จ่ายก่อนสะสมหลายชุด พื้นที่ฟรี 100 GB แรกรวมทั้งบัญชี ไม่รวมค่าคำขอ [ข้อจำกัดและค่าใช้จ่าย](runpod/IMAGE_QUICKSTART_TH.md) เผื่อ container disk สำหรับ runtime และสำเนาของชุดที่เปิดด้วย

### เปลี่ยนโมเดลบน Pod เดิม

หากมีโมเดลอยู่ใน Pod เดิม ให้ย้ายและตรวจ SHA-256 ด้วยคำสั่งด้านล่างก่อนสั่งลบสำเนาใน Pod

ใช้ Terminal ใน JupyterLab เลือกคำสั่งเดียวตามที่ต้องการ ไม่ต้องลบ Pod หรือปิด JupyterLab

**หยุดและลบ 14B แล้วเปลี่ยนเป็น VL ในคำสั่งเดียว**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_REMOVE=14 AICC_MODEL=vl bash
```

`AICC_REMOVE` คือชุดเดิมที่ต้องการลบ ส่วน `AICC_MODEL` คือชุดใหม่ที่ต้องการติดตั้ง เปลี่ยนค่าได้เป็น `14`, `32`, `vl`, `image`, `combo` (ภาพ + VL), `video` (ภาพ + Wan) หรือ `hyperswap` ใช้ `wan` เมื่อต้องการจัดการเฉพาะไฟล์ Wan หลังติดตั้งชุดใหม่ให้จับคู่ด้วย QR ใหม่ใน `/workspace`

**หยุดและลบ 14B เพื่อคืนพื้นที่ก่อนเลือกชุดใหม่**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_REMOVE=14 bash
```

**หยุดบริการ AI ของโปรเจกต์และคืน VRAM โดยเก็บโมเดลไว้** สำหรับตำแหน่งติดตั้งเริ่มต้น

```bash
bash /opt/aicc/runpod/source/runpod/stop.sh all
```

คำสั่งที่มี `AICC_REMOVE` จะหยุดบริการแล้วลบไฟล์ชุดที่ระบุและไฟล์ดาวน์โหลดค้างบนดิสก์ใน Pod ก่อนติดตั้งชุดใหม่ ถ้าติดตั้งชุดใหม่ไม่สำเร็จ ระบบไม่กู้ชุดเดิมให้อัตโนมัติ ไฟล์ที่ชุดใหม่ยังใช้ ไฟล์ที่โมเดล Ollama อื่นอ้างถึง ผลงานที่เสร็จแล้ว และแคชบน Network หรือ Global Volume จะยังอยู่

หากต้องการดูรายชื่อไฟล์และพื้นที่ที่จะได้คืนก่อน ให้เติม `AICC_PLAN=1` ก่อน `bash` ในคำสั่งที่มี `AICC_REMOVE` ระบบจะแสดงแผนโดยไม่หยุดงานหรือลบไฟล์

### ใช้พอร์ต HTTP ที่เปิดไว้

ทุกชุดตรวจเส้นทางผ่าน Runpod Proxy ก่อนดาวน์โหลดโมเดล ดูเลขได้ที่ **Connect → HTTP services** หากอ่านรายการพอร์ตของ Pod ได้ ระบบจะลองพอร์ต HTTP ที่ประกาศไว้ โดยข้าม SSH และ Jupyter ตามค่าเริ่มต้น ถ้าอ่านไม่ได้ ระบบจะลอง `8000` และ `8001` ตามลำดับของชุดที่เลือก เมื่อผ่านแล้ว Terminal จะแสดงพอร์ตสำหรับหน้า GPU และ QR จะใช้พอร์ตนั้น

หากต้องการเลือกเอง ใส่ `AICC_PORT` ก่อน `bash` ในคำสั่งของชุดนั้น เช่น Qwen3‑14B บน Pod ที่เปิด HTTP `8001` ไว้แล้ว

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=14 AICC_PORT=8001 bash
```

ใช้เลขพอร์ต HTTP ตั้งแต่ 1 ถึง 65535 ตามสิทธิ์ของ Pod เช่น `AICC_PORT=9008` หรือระบุหลายพอร์ตให้ลองด้วย `AICC_HTTP_PORTS=9008,12041` อย่าใช้พอร์ต Jupyter หรือ SSH หากติดตั้งค้างที่การตรวจพอร์ต ให้ลองพอร์ตที่เปิดอยู่ใน Pod เดิมก่อน การ Edit Pod อาจล้างดิสก์ในเครื่อง ดู [รายละเอียดการเลือกพอร์ต](runpod/IMAGE_QUICKSTART_TH.md#เลือกพอร์ต-http)

### เมนูภาษาไทย

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | bash
```

### เลือกชุดอัตโนมัติ

**Qwen3-14B Abliterated · แนะนำ VRAM 16–24 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=14 bash
```

**Qwen3-32B Abliterated · แนะนำ VRAM 48 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=32 bash
```

**Qwen3.5 27B Abliterated Q4_K_M · แนะนำ VRAM 24 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=vl bash
```

**Qwen4 Prompt · AtomicChat Qwen4-35B-A3B v6 AD-IQ3_S + Repair LoRA + Vision (ข้อความและภาพ)**

ใช้ RunPod Linux x86-64 แบบ CUDA development ที่มี `nvcc` แนะนำ GPU 48 GB ขึ้นไปและ Container Disk 64 GB เปิด HTTP 8001 เลือกใช้เพียงหนึ่งคำสั่ง:

**แบบคอมไพล์เร็ว (8 งานพร้อมกัน)** — สำหรับ Pod ที่มี CPU และ RAM เพียงพอ

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=qwen4 AICC_BUILD_JOBS=8 bash
```

**แบบปกติ (3 งานพร้อมกัน)** — สำหรับ Pod ที่มี CPU หรือ RAM จำกัด หรือเมื่อแบบเร็วพบปัญหาหน่วยความจำไม่พอ

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=qwen4 bash
```

`AICC_BUILD_JOBS=8` เพิ่มจำนวนงานคอมไพล์ llama.cpp CUDA ที่ทำพร้อมกันจากค่าเริ่มต้น 3 เป็น 8 ไม่ได้เปลี่ยนโมเดล คุณภาพคำตอบ หรือความเร็วในการดาวน์โหลดโมเดล และไม่รับประกันว่าจะเร็วขึ้นทุกเครื่อง ตรวจจำนวน CPU ด้วย `nproc` และ RAM ด้วย `free -h` ก่อนเลือก หาก RAM ไม่พอให้ลดเป็น `AICC_BUILD_JOBS=4` หรือใช้คำสั่งปกติ ไม่ต้องรันทั้งสองคำสั่งพร้อมกัน

**Context ของ Qwen4** ใช้ llama.cpp b13005 ทำ auto fit และตรวจ inference จริงพร้อมวัด VRAM หลังโหลด หากเริ่มไม่ได้หรือเหลือ VRAM ต่ำกว่า 1 GiB จะเพิ่มพื้นที่สำรองจาก 2 เป็น 3, 4, 6 และ 8 GiB ตามลำดับ ดูจำนวนที่โหลดได้จาก `Qwen4 text inference OK` ใน Terminal ตัวติดตั้งใช้ไบนารีที่ตรงกับรุ่นและสถาปัตยกรรม CUDA ซ้ำ ตรวจ SHA-256 ก่อนใช้ไฟล์โมเดลเดิม และเก็บไฟล์ไว้ระหว่างการอัปเดต

ระหว่างติดตั้ง ข้อความ `Building CUDA object ...` และเปอร์เซ็นต์ที่เพิ่มขึ้นเป็นการคอมไพล์ระบบประมวลผล GPU หลังดาวน์โหลดและตรวจสอบไฟล์โมเดล ไม่ใช่การดาวน์โหลดหลายโมเดล เปอร์เซ็นต์ไม่ใช่เวลาที่เหลือโดยตรง ให้รอจนขึ้น `MODEL READY (qwen4-prompt)` และมี QR สำหรับเชื่อมต่อ หากคอมไพล์ล้มเหลว ให้รันใหม่ใน Pod เดิมด้วยจำนวนงานที่ต่ำลง สคริปต์สามารถใช้ไฟล์โมเดลที่ตรวจสอบแล้วและไดเรกทอรี build เดิมซ้ำได้ โดยไม่จำเป็นต้องเริ่มจาก Pod ใหม่

ดาวน์โหลด GGUF สองส่วนและ Repair LoRA จาก [ต้นทาง](https://huggingface.co/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF) (ประมาณ 31.1 GB) ตรวจ SHA-256 และสร้าง llama.cpp CUDA จาก tag b13005 โดยอัตโนมัติ จับคู่ด้วย QR เดิม เลือก `qwen4-prompt` ในแชท พิมพ์คำอธิบายภาษาไทยแล้วรับ Prompt ข้อความพร้อมคัดลอก ไม่สร้างภาพเอง รองรับการวิเคราะห์ภาพด้วย MMProj F16 จาก v6 (899 MB; ตรวจ SHA-256) ไม่โหลด ComfyUI หรือโมเดลเจนภาพ เก็บทั้ง 4 ไฟล์ตามโหมดที่เลือก ไม่รองรับ `AICC_REMOVE` ร่วมกับการติดตั้งชุดนี้ สำเนาสำหรับรันอยู่ในดิสก์ Pod (`/opt/aicc/runpod/qwen4-prompt/models`) การ Terminate จะลบไฟล์ใน Pod ตามปกติ ตัวติดตั้งตรวจ inference ข้อความและภาพทดสอบสีแดง/น้ำเงินก่อนออก QR โดยจะแสดง `Qwen4 VISION OK (red/blue image tests)` เมื่อผ่าน หากอัปเดต Pod เดิมใช้คำสั่งเดิมด้านบน ระบบใช้ไฟล์โมเดลและไบนารีที่ตรวจสอบแล้วซ้ำและดาวน์โหลดเฉพาะไฟล์ที่ขาด บริการจะเริ่มใหม่และปรับ Context ตาม VRAM รวม MMProj ไม่รับประกันการวิเคราะห์วิดีโอโดยตรงหรือคุณภาพภาพทุกชนิดจนกว่าจะทดสอบบน RunPod จริง

**Qwen Rapid AIO v23 · แนะนำ VRAM 24 GB และ RAM 48 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=image bash
```

บนการ์ด 24 GB ที่มีพื้นที่ว่างเพียงพอ โหมด Auto ใช้ VRAM ก่อนแล้วให้ ComfyUI ย้ายส่วนที่จำเป็นไป RAM ถ้าใช้ Pod เดิม ให้รอให้งานจบแล้วรันคำสั่งภาพด้านบนอีกครั้งเพื่อเริ่มด้วยค่าล่าสุด ตัวติดตั้งหยุดบริการ AI เดิมและใช้ไฟล์โมเดลที่ตรวจผ่านซ้ำได้ [ดูคำสั่งตรวจ VRAM และเวลาเจนภาพ](runpod/ADAPTIVE_GPU_TH.md#การ์ด-24-gb-กับ-qwen-rapid-aio)

**เจนภาพ + Qwen3.5 27B Abliterated ใน Pod เดียว · ผลัดกันใช้ GPU แนะนำ VRAM 48 GB หากต้องการพื้นที่เผื่อ**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=combo bash
```

**HyperSwap 1a · Python 3.12, CUDA 12 และ ffmpeg**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=hyperswap bash
```

**ภาพ + Wan 2.2 · เพิ่มไฟล์วิดีโอ 18,144,966,705 ไบต์**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=video bash
```

คำสั่งเดิมที่ใช้ `bootstrap.sh`, `install-image-and-vl.sh`, `qwen3-14b-abliterated.sh`, `qwen3-32b-abliterated.sh`, `qwen3-vl-8b-abliterated.sh` และ `hyperswap-1a.sh` ยังคงเรียกได้ โดยส่งต่อไปตัวติดตั้งเดียวกัน

### ส่งภาพให้ wut-friend

ทั้ง `vl` และ `combo` ใช้ [Qwen3.5 27B Abliterated](https://ollama.com/huihui_ai/qwen3.5-abliterated:27b) รุ่นชุมชนที่ปรับให้ปฏิเสธคำขอน้อยลง ผลลัพธ์ขึ้นอยู่กับคำสั่งและภาพที่ส่ง หากใช้ Pod เดิมให้รอจบงานก่อนรันคำสั่งติดตั้งอีกครั้ง ระบบจะหยุดงาน GPU เดิมและออก QR ใหม่ หลัง API พร้อมจึงลบไฟล์ 8B รุ่นเดิมที่ไม่มีโมเดลอื่นใช้ใน Pod โดยเก็บแคชบน Volume ไว้

หากต้องการทดสอบก่อนออก QR ให้เพิ่ม `AICC_TEST_INFERENCE=1` ก่อน `bash` ชุดแชทจะตรวจว่าตอบตามคำสั่งภาษาไทยและบอกสีของภาพสองใบได้ถูกต้อง

ใช้ชุด `vl` หรือ `combo` แล้วกด **แนบไฟล์** ในแชท เว็บจะอ่านภาพและส่งสำเนา JPEG ให้โมเดลโดยเก็บต้นฉบับไว้ตามเดิม สำเนาจะปรับด้านยาวไม่เกิน 2,560 พิกเซล และแบ่งพื้นที่ประมาณ 4 ล้านพิกเซลระหว่างรูปในข้อความเดียวกัน ถ้าต้องอ่านตัวหนังสือเล็ก ๆ ให้ส่งทีละภาพหรือครอปเฉพาะส่วนที่ต้องการ

ถ้าเจอ `HTTP 400 Failed to load image or audio file` เมื่อเปลี่ยนรูป ให้รีเฟรชเว็บแล้วแนบรูปนั้นอีกครั้ง หรือกด **ทำงานต่อจากจุดที่หยุด** ถ้ายังมีรูปเดิมในประวัติที่เปิดดูได้ หากไฟล์เสียหรือถูกลบ ให้แนบ JPEG หรือ PNG ที่เปิดได้อีกครั้ง ไม่ต้องลบ Pod

### ตรวจและย้ายโมเดลเดิม

คำสั่ง `--volume` และ `--migrate` ตรวจ Global ตามเดิมแม้การติดตั้งจะใช้โหมดอัตโนมัติ เลือก Network โดยเพิ่ม `AICC_STORAGE=network` ก่อน `bash` ในคำสั่งตรวจหรือย้าย การทำงานสองแบบนี้ต้องมี Volume เสมอ

**ตรวจ Volume** รวมทดสอบเขียน อ่านกลับ และตรวจ SHA-256 ของไฟล์ในคลังที่รู้จัก การตรวจเต็มจะอ่านไฟล์ขนาดใหญ่

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --volume
```

**ค้นหาอย่างเดียว** ใช้ได้แม้ Pod เก่าไม่ได้แนบ Global

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --scan
```

**คัดลอกเข้าคลัง** รันใน Pod ที่มองเห็นทั้งต้นฉบับและ Global ระบบไม่โหลดน้ำหนักจากอินเทอร์เน็ตและไม่ลบต้นฉบับ ตรวจขนาดและ SHA-256 จาก catalog เท่านั้น เพิ่ม `AICC_IMPORT_DIRS=/data/models:/other/cache` หลัง `|` ก่อน `bash` สำหรับพาธอื่น

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --migrate
```

ถ้าต้นฉบับอยู่ใน container disk และ Pod เดิมไม่ได้แนบ Global ให้เก็บ Pod ไว้และคัดลอกไฟล์ที่สแกนพบไปยัง Pod ที่แนบ Global ด้วยช่องทางส่วนตัว เช่น rsync ผ่าน SSH ก่อนรัน migrate การแก้ไขหรือปิด Pod อาจทำให้ไฟล์ใน container disk หายได้ หากต้นฉบับอยู่บน Network Volume ให้แนบทั้งสอง Volume ตอนสร้าง Pod ใหม่ ดู[คู่มือ](runpod/IMAGE_QUICKSTART_TH.md)

หลังติดตั้งให้ตรวจซ้ำบน **Pod ใหม่ที่แนบ Global เดิม** รายชื่อที่ตรวจ SHA-256 ครบและข้อความ `ใช้โมเดลเดิมจาก Global Volume` ยืนยันการนำกลับมาใช้ ตรวจขนาดใน Console ก่อนเลิกใช้ Pod เก่า หากเปิดหลาย Pod พร้อมกัน กำหนด `AICC_WRITER_POD` ให้ตรงกับ ID ของเครื่องผู้เขียนเดียวกันบนทุกเครื่อง

### จับคู่และตรวจผลงาน

- เปิด **GPU และ RunPod → สแกน QR เชื่อมต่อ AI** ด้วยกล้องผ่าน HTTPS หรือดาวน์โหลด `RunPod-8001.png` จาก `/workspace` ในแถบซ้ายของ JupyterLab แล้วกด **เลือกภาพ QR** ใช้เลขพอร์ตตามบรรทัด `QR PNG` ใน Terminal QR แลกคีย์ได้ครั้งเดียวใน 10 นาที ออกใหม่ด้วย `bash /opt/aicc/runpod/new-qr-8001.sh` เก็บภาพและ Terminal เป็นความลับ
- กรอกเองได้ด้วย URL `https://<POD_ID>-8001.proxy.runpod.net/v1` และ API Key ที่ Terminal แสดง ชุดภาพพร้อม VL ใช้ **URL เดียว คีย์เดียว และ QR เดียว** บนพอร์ตที่เลือก (ค่าแนะนำ `8001`) ทั้ง `qwen-rapid-aio-nsfw-v23` และ `wut-friend` ใช้คิว GPU ร่วมกัน ไม่เปิด Ollama หรือ ComfyUI สู่ภายนอก แชทเดี่ยวใช้ 8000 หรือกำหนด `STORY_PORT` / `VISION_PORT`
- HyperSwap ใช้ FaceFusion 3.10.1 รุ่นทางการและการตรวจเนื้อหาเดิม เลือกโหมดสลับหน้า ใช้เฉพาะภาพนิ่ง JPEG, PNG หรือ WebP ที่ได้รับอนุญาต ยืนยันสิทธิ์ทั้งสองภาพ ผลลัพธ์ติดป้าย AI FACE SWAP หากไม่มีคู่ภาพทดสอบ จะแสดงเพียง API READY
- ก่อน Terminate ให้กด **ตรวจผลงานก่อน Terminate** รอให้การส่งกลับเว็บและการบันทึกเสร็จ เปิดดูไฟล์สำคัญใน Studio ดาวน์โหลดหรือเก็บเข้า Vault และ [ส่งออกประวัติ](HISTORY_EXPORT_GUIDE.md) งานจาก API โดยตรงต้องรับผลเอง เมื่อ Terminate ไฟล์ใน Pod รวมทั้งคิวและคีย์จะหาย ให้จับคู่ Pod ใหม่ทุกครั้ง

อ่าน [คู่มือ Runpod](runpod/IMAGE_QUICKSTART_TH.md) สำหรับการตรวจ mount, การกู้คืน, ค่าใช้จ่ายและวิธีวัดผล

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

## RunPod — Sulphur 2 (LTX 2.3 Uncensored, ทดลอง)

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | AICC_MODEL=sulphur AICC_TEST_INFERENCE=1 bash
```

- โมเดลชุมชน [SulphurAI/Sulphur-2-base](https://huggingface.co/SulphurAI/Sulphur-2-base) FP8 mixed + distill LoRA ของผู้พัฒนา + Gemma text encoder (ตรวจขนาดและ SHA-256 ทั้งสามไฟล์; รวม ~39.27 GB ไม่รวมชุดเจนภาพ Qwen เดิมและ runtime)
- แนะนำ GPU 48 GB ขึ้นไป (80 GB สำหรับเผื่อหน่วยความจำ), RAM 64 GB ขึ้นไป, Container Disk 120 GB, เปิด HTTP 8001 และเลือกที่เก็บตามการใช้งาน
- ใช้ Studio URL/Key/QR เดิม โมเดล `sulphur-2-ltx-2.3` (T2V/I2V พร้อม audio, 1–5 วินาที, 24 fps, ขนาด 640–1280 ปรับลงให้หาร 32 ลงตัว) ผ่าน native ComfyUI graph แบบ single-stage; ยังไม่ใช้ upscaler หรือ prompt enhancer
- ชุดนี้เป็น **experimental**: ยังไม่ผ่าน GPU test จากผู้พัฒนาเว็บ; คำสั่งเปิด smoke test จริงและจะหยุดเมื่อโมเดลหรือ inference ไม่ผ่าน ไม่รับรองความเข้ากันได้หรือคุณภาพจนทดสอบสำเร็จ ตรวจเงื่อนไข license ของโมเดลก่อนใช้งาน
- ไม่แทนที่ Wan 2.2; ใช้ `AICC_MODEL=video` สำหรับชุดเดิม
