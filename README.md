# AI Code Chat

**เว็บและ RunPod รุ่น 1.68.0** · [การเปลี่ยนแปลง](CHANGELOG.md) · [โหมดพู่กันและการสลับดูโอ้](runpod/ADAPTIVE_GPU_TH.md) · [ผลตรวจและวิธีวัดบน A40](runpod/PERFORMANCE_TH.md)

แชตกับ AI วิเคราะห์ภาพ เขียนโค้ด และสร้างภาพหรือวิดีโอใน Studio เลือกใช้เครื่อง RunPod หรือเชื่อมโมเดลบนเครื่องของคุณ

[มะลิ + พู่กัน](#duo) · [มะลิ](#mali) · [คำสั่งรายโมเดล](#runpod) · [วิธีเชื่อมต่อ](#connection) · [เก็บและย้ายโมเดล](#storage) · [รันเว็บ](#server) · [Android](#android) · [คู่มือ](#guides)

## สนทนาต่อเมื่อบริบทใกล้เต็ม

ในหน้าแชทกด **บริบทและความจำ** เหนือช่องพิมพ์เพื่อดูงบโทเคน แหล่งข้อมูล และผลเครื่องมือล่าสุด เลือก **ย่อบริบทตอนนี้** หรือปล่อยให้ระบบย่อเมื่อใกล้เต็ม การย่อเก็บข้อความต้นฉบับไว้ในห้อง เปิดดู แก้ไข หรือลบเฉพาะบันทึกได้จากหน้าต่างเดียวกัน

**ความต้องการส่วนตัวข้ามห้อง** ใช้สำหรับความชอบทั่วไปของบัญชี เช่น ภาษาและรูปแบบคำตอบ ส่วนข้อมูลเฉพาะงานให้ใช้ความจำโปรเจกต์ บริการนี้ใช้บัญชีผู้ดูแลร่วมในแต่ละการติดตั้ง ผู้ใช้รหัสผู้ดูแลชุดเดียวกันจะเห็นความจำเดียวกัน

[วิธีปรับเกณฑ์ การแยกข้อมูล ผลวัดและข้อจำกัด](docs/ADAPTIVE_CONTEXT_TH.md)

## RunPod

**เลือกชุดเดียว แล้วคัดลอกคำสั่งทั้งบรรทัดลง Terminal ของ Pod** ทุกคำสั่งในหมวด RunPod ติดตั้งโมเดล เชื่อมเว็บอัตโนมัติ และเตรียม QR, URL กับ API Key สำรองในครั้งเดียว

1. เปิด Pod ที่คุณมีสิทธิ์ใช้งาน เลือก PyTorch พร้อม CUDA และพื้นที่ดิสก์พอสำหรับชุดที่เลือก [ดูขนาดโมเดลและสเปก](runpod/IMAGE_QUICKSTART_TH.md#hardware)
2. ถ้าต้องการ QR และลิงก์สำรอง ให้เปิด **HTTP 8001** หรือพอร์ต HTTP อื่นใน RunPod แยกจาก Jupyter ถ้าไม่มีพอร์ตที่เข้าถึงได้ ระบบยังเชื่อมออกไปหาเว็บได้
3. ถ้าต้องการใช้โมเดลซ้ำข้ามเครื่อง ให้แนบ Global หรือ Network Volume ตอน Deploy หากจะใช้ดิสก์ Pod โดยตรง ให้เติม `--local` หลัง `--qr` ได้เลย

**ทั้ง 8 โปรไฟล์ใช้ VRAM ก่อนโดยอัตโนมัติ** ใช้คำสั่งเดิมได้ทั้ง Private, Share และ Share + QR ระบบเผื่อพื้นที่สำหรับคำนวณและตรวจหน่วยความจำว่างก่อนโหลด RAM ยังใช้กับไฟล์ที่อ่านเข้ามา งานบน CPU และส่วนเกินที่ GPU รับไม่ไหว [ดูรายละเอียดแยกตามโปรไฟล์](runpod/ADAPTIVE_GPU_TH.md)

> **คำสั่งเปิด AI ล่าสุดจะแทนที่งานเดิมทั้ง Pod** ทั้ง Private, Share และ Share + QR รวมถึงงานที่ยังไม่เสร็จและตัวติดตั้ง ใช้ Terminal ที่สองได้เลย ระบบสงวน Jupyter, SSH และโปรเซสอื่น หากพอร์ตถูกใช้โดยบริการอื่นให้เลือกพอร์ตว่าง

กฎสำหรับผู้พัฒนา ทุกโปรไฟล์ต้องใช้คำสั่ง Share + QR เดียวกับปุ่มคัดลอก เปลี่ยนเฉพาะชื่อท้ายบรรทัด ดู `test/runpod-share.test.mjs` ใน CI คำสั่งเดิม `AICC_CODER=14` หรือ `AICC_CODER=30` กับ `coder` ยังรองรับ

> **ก่อนรัน** คำสั่ง `--share --qr` อนุญาตให้ [AI Code Chat](https://ai-code-chat.tanawutmalirum29.workers.dev/admin/coding#gpu) ส่งงาน AI มาที่เครื่องนี้ เจ้าของ Pod รับค่าเช่าและค่าโอนข้อมูล รอให้งานเดิมเสร็จเพราะการติดตั้งอาจหยุดบริการ AI เดิม ถ้าต้องการใช้ส่วนตัว ดู[โหมดส่วนตัว](#private)

<a id="duo"></a>

### มะลิ + พู่กัน · สร้างภาพในแชทเขียนโค้ด

**Qwen4 Prompt และ Qwen Rapid AIO v23 ใช้ GPU เดียวกัน** เลือก CUDA development ที่มี `nvcc` บน Linux x86-64, GPU ระดับ 48 GB (รวม A40 ที่รายงาน 45 GiB), RAM รวมอย่างน้อย 32 GiB ไฟล์โมเดลรวมประมาณ 60.45 GB เมื่อแนบ Global Volume ระบบอ่านตรงเป็นค่าเริ่มต้น [ดูงบดิสก์ 50 GiB ผลวัด และข้อจำกัด](runpod/GLOBAL_REUSE_TH.md) หากสร้างสำเนาครบใน Pod แนะนำดิสก์ 100 GB

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr duo
```

**กู้มะลิโดยรักษางานปกติ** เปิด Terminal ที่สองบน Pod ที่เริ่มด้วยรุ่นนี้ ใช้ `duo` หรือ `qwen4` ตามชุดที่เปิด ระบบตรวจ GPU และคิวผ่าน Bridge เดิม ไม่ติดตั้งใหม่และไม่ส่งงานเดิมซ้ำ [หลักฐานและข้อจำกัด](runpod/RECOVERY_TH.md)

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/recover.sh | bash -s -- duo
```

**ถ้าเพิ่งใช้พู่กันเดี่ยว** รันคำสั่ง `bootstrap.sh` สำหรับ duoจาก Terminal ใหม่ได้เลย ตัวติดตั้งตรวจขนาดรวมก่อนหยุดบริการเดิม แล้ววัดอีกครั้งเมื่อคืนหน่วยความจำ ต้องมี VRAM ว่าง 34 GiB และ RAM ระบบว่างอย่างน้อย 8 GiB ก่อนลองเปิดชุดคู่ [ดูวิธีตรวจหน่วยความจำ](runpod/IMAGE_QUICKSTART_TH.md#duo-test)

1. เปิด [แชทเขียนโค้ด](https://ai-code-chat.tanawutmalirum29.workers.dev/admin/coding) แล้วเลือก **มะลิ + พู่กัน · โหมดภาพ** ในเมนูโมเดลด้านบน หรือกด **สร้างภาพ** ข้างปุ่มพรอมต์
2. เลือก Pod ที่จับคู่ไว้ หรือเลือก **GPU ที่แชร์** เพื่อใช้เครื่อง `duo` ที่ว่าง เมื่อใช้เครื่องที่แชร์ เว็บจะขอยืนยันทุกครั้ง เพราะเจ้าของเครื่องอาจเห็นข้อความ ภาพอ้างอิง และภาพผลลัพธ์
3. เลือกวิธีทำงาน ระบบเริ่มที่ **ให้มะลิเลือกตอบหรือวาด** ถ้าต้องการข้อความอย่างเดียวให้เลือก **คุยกับมะลิอย่างเดียว** หรือ **เขียนพรอมป์อย่างเดียว** ถ้าอยากให้มะลิช่วยก่อนวาดให้เลือก **ปรับพรอมป์แล้ววาด**
4. ถ้ามีพรอมป์พร้อมใช้ ให้เลือก **ส่งพรอมป์ให้พู่กันทันที** และเว้นช่อง **ให้มะลิตรวจภาพ** ว่างไว้ งานนี้จะข้ามมะลิทั้งก่อนและหลังวาด เปิดการตรวจภาพได้เมื่อต้องการเทียบผลกับคำขอ การตรวจใช้เวลาเพิ่มและอาจต้องสลับโมเดลอีกครั้ง
5. พิมพ์ข้อความเพื่อสร้างภาพใหม่ 1024 × 1024 หรือกด **แนบภาพ** แล้วเลือกภาพหนึ่งภาพจากเครื่องหรือ Image Vault เช่น “เปลี่ยนฉากหลังเป็นสวนหลังฝนตก คงแมวตัวเดิมกับท่านั่งไว้” ระบบส่งภาพเข้ากระบวนการแก้ไขภาพของพู่กันโดยตรง ดูพรอมป์และดาวน์โหลดผลได้ในแชท แม้ขั้นตรวจภาพจะล้มเหลว

#### แก้เฉพาะจุดในดูโอ้

แนบภาพหนึ่งภาพ บอกจุดที่จะแก้ เช่น “เปลี่ยนหมวกเป็นสีแดง” แล้วเลือก **แก้เฉพาะจุด · มะลิเลือก** เพื่อให้มะลิครอปและเสนอ Mask หรือ **แก้เฉพาะจุด · ระบายเอง** เพื่อเริ่มจากพื้นที่ว่าง ใช้ **ระบาย** และ **ลบ** ปรับส่วนสีชมพู ย้อนหรือทำซ้ำได้ กด **ครอป** เพื่อลากขอบหรือย้ายกรอบ หรือเลือก **ครอปตาม Mask** ให้ครอบจุดที่แก้ทั้งหมด

ตรวจคำสั่งและยืนยันการใช้ Inpaint กับตัวละครสมมติที่เป็นผู้ใหญ่ตามเงื่อนไข Studio ก่อนส่งให้พู่กัน การเลือกอัตโนมัติส่งภาพย่อทั้งภาพให้มะลิดู ส่วนการระบายเองข้ามขั้นนี้ พู่กันรับเฉพาะภาพในกรอบและ Mask หลังยืนยัน หากใช้ GPU ที่แชร์ สองขั้นตอนนี้อาจใช้คนละเครื่อง หากเปิดการตรวจภาพ มะลิจะเห็นผลเฉพาะกรอบครอป

เว็บนำผลกลับมาวางเฉพาะพิกเซลที่เลือกบนต้นฉบับที่ถอดรหัสแล้ว และบันทึกเป็น PNG ขนาดเท่าเดิม รองรับต้นฉบับไม่เกิน 16,777,216 พิกเซล ขณะรองานให้กลับมาใช้เบราว์เซอร์เดิม เว็บเก็บต้นฉบับและ Mask ชั่วคราวใน IndexedDB ลบเมื่อบันทึกสำเร็จหรือยกเลิก และล้างรายการหมดอายุ 24 ชั่วโมงเมื่อใช้เครื่องมือครั้งถัดไป เวลารับผลของ GPU ที่แชร์ยังจำกัด 5 นาทีเหมือนเดิม หากเลือกพื้นที่ไม่ได้ให้ระบายเอง ระบบจะไม่ส่งวาดทั้งภาพแทน

**ภาพอ้างอิง** ใช้เฉพาะภาพที่แนบในข้อความนี้ ถ้าจะให้แก้อีกครั้งให้แนบภาพที่ต้องการแก้ด้วย เครื่องที่แชร์รับสำเนา JPEG ย่อด้านยาวไม่เกิน 1,280 พิกเซลและตัดข้อมูลตำแหน่งออก หากอ่านหรือส่งภาพไม่ได้ ระบบหยุดงานและแจ้งให้ทราบ [ขนาดไฟล์และการส่งภาพ](docs/media-inputs-th.md)

**ใช้ Pod เดิม** อัปเดตเว็บและรันตัวติดตั้ง `duo` รุ่นเดียวกันบน Pod หลังงานเดิมเสร็จ โหมดนี้ต้องใช้เครื่องที่รองรับการเรียกพู่กันจากแชท

ถ้าต้องการหยุดงานที่เครื่อง ให้ใช้ปุ่มยกเลิกและรอการยืนยันจาก Pod ส่วน **พักรอ** หยุดติดตามบนเว็บเท่านั้น กด **ติดตามงานเดิม** เพื่อรับผลโดยไม่สั่งสร้างซ้ำ ถ้ารีโหลดหน้าระหว่างรอ เว็บจะติดตามงานล่าสุดต่อเมื่อเปิดแชทเดิม กลับมารับผลภายใน 5 นาทีหลังเครื่องที่แชร์ส่งผล เว็บจะเก็บไฟล์ที่รับแล้วใน Studio หากบันทึกไม่ได้ให้ดาวน์โหลดก่อนปิดหน้า

[วิธีตรวจการสลับ GPU ด้วยภาพทดสอบบน Pod จริง](runpod/IMAGE_QUICKSTART_TH.md#duo-test)

<a id="mali"></a>

### มะลิ · สนทนาและวิเคราะห์ภาพ

**สนทนา เขียนพรอมป์ และวิเคราะห์ภาพด้วย Qwen4-35B-A3B-Uncensored พร้อม Vision และ Repair LoRA** ใช้ GPU 48 GB ขึ้นไป เลือก CUDA development ที่มี `nvcc` แนะนำดิสก์ 64 GB

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr qwen4
```

เลือก **มะลิ** ในหน้า GPU เพื่อส่งงานให้เครื่องที่แชร์ หรือในช่องเลือก AI ของแชตหลังจับคู่ด้วย QR พิมพ์ฉากที่ต้องการเพื่อรับพรอมป์ภาษาอังกฤษพร้อมคัดลอก หรือระบุภาษาที่ต้องการ มะลิช่วยเขียนพรอมป์ หากต้องการให้มะลิวาดและตรวจภาพในแชท ให้เลือก[ชุดมะลิ + พู่กัน](#duo)

Context เริ่มที่ **8,192 โทเคน** ทั้ง `qwen4` และ `duo` เลือก 4K, 8K, 16K, 32K, 64K หรือกำหนดเองจากหน้า GPU ตอนสร้างคำสั่ง หรือเติม `--context=16K` ก่อนชื่อชุด เช่น `--share --qr --context=12288 duo` ค่า `AICC_CONTEXT` ใช้ได้เช่นกัน ระบบปัดขึ้นทีละ 256 โทเคนและตรวจขีดจำกัดของโมเดลกับหน่วยความจำจริง หากเปิดไม่ได้ให้ลด Context แล้วลองใหม่

มะลิรุ่นนี้โหลดตาราง PLE ขนาด 10.73 GiB และตาราง token ขนาด 515 MiB ลง GPU ตอนเปิด ลดการอ่านไฟล์บน Volume ระหว่างตอบ จึงอาจเห็น VRAM สูงขึ้นและใช้เวลาโหลดครั้งแรกเพิ่มขึ้น [ดูวิธีอ่านค่า RAM, VRAM และการตรวจ tensor](runpod/RECOVERY_TH.md)

ในแชทมะลิที่จับคู่ Pod รุ่นนี้และรองรับ `mali_context_v1` เลือก **Context มะลิ** เหนือช่องพิมพ์เพื่อปรับเอง หรือเลือก **อัตโนมัติถึง 64K** ให้ขยายเมื่อพื้นที่สำหรับคำตอบใกล้หมด มีผลตอนส่งข้อความถัดไป การเปลี่ยนขนาดต้องรอคิวว่างและโหลดโมเดลใหม่ ขนาดที่ใช้จริงเป็นค่าร่วมของ Pod ถ้าไม่ต้องการเปลี่ยนให้ใช้ **ตาม Pod**

เมื่อจับคู่ Pod รุ่นนี้ด้วย QR แชทมะลิรองรับการรับข้อความต่อเมื่อเครือข่ายสะดุดชั่วคราว เปิดแท็บเดิมไว้และปิด Agent สำหรับการเชื่อมต่อใหม่จากเบราว์เซอร์ กดหยุดเพื่อขอยกเลิกงานที่ Pod รายละเอียดระยะเวลารับผลอยู่ใน[รายงาน](runpod/PERFORMANCE_TH.md)

มะลิใช้ไฟล์ชุดเดียวกับ `qwen4-prompt` ชุดติดตั้งจะตรวจไฟล์เดิมก่อนและดาวน์โหลดเฉพาะส่วนที่ขาด หากเคยใช้มะลิรุ่นเล็กให้เปลี่ยนมาใช้คำสั่งด้านบน [รายละเอียดการเปลี่ยนรุ่น](docs/ai-server-th.md)

### คำสั่งรายโมเดล

กดชื่อหมวดเพื่อดูคำสั่ง หรือเลือกชุดกับที่เก็บโมเดลในหน้า **GPU และ RunPod → GPU ที่เปิดให้เว็บใช้ร่วมกัน → ติดตั้งและเชื่อมเว็บ พร้อม QR สำรอง** แล้วกด **คัดลอกคำสั่ง**

<details>
<summary><strong>AI Coder · เขียนโค้ดและพัฒนาโปรเจกต์ · Qwen2.5 Coder และ Qwen3 Coder</strong></summary>

**Qwen2.5 Coder 14B · VRAM ว่างอย่างน้อย 12 GiB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr coder14
```

**Qwen3 Coder 30B · VRAM ว่างอย่างน้อย 22,000 MiB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr coder30
```

</details>

<details>
<summary><strong>พู่กัน · สร้างและแก้ไขภาพ</strong></summary>

**Qwen Rapid AIO v23 · สร้างภาพ · แนะนำ VRAM 24 GB และ RAM 48 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr image
```

เปิด [แชท](https://ai-code-chat.tanawutmalirum29.workers.dev/admin/coding) แล้วเลือก **พู่กัน · สร้างภาพ** จากเมนูโมเดลด้านบนได้เลยแม้ยังไม่มีโมเดลแชท เลือก Pod ที่จับคู่หรือ **พู่กัน · GPU ที่แชร์** แล้วกด **ส่งให้พู่กัน** พู่กันรับข้อความหรือภาพต้นฉบับหนึ่งภาพ หากตัวแชร์เก่ารับได้เฉพาะข้อความ ให้จับคู่ด้วย QR เพื่อส่งภาพ หรือเปิดชุด `image` รุ่นล่าสุด ถ้าต้องการให้มะลิดูภาพและกลับมาตอบเมื่อวาดเสร็จ ให้เปิด [ชุด duo](#duo) การเก็บไฟล์มะลิใน Global เพียงอย่างเดียวยังไม่เปิดโมเดล

**HyperSwap 1a · ภาพที่ได้รับอนุญาตเท่านั้น · Python 3.12, CUDA 12 และ ffmpeg**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr hyperswap
```

</details>

<details>
<summary><strong>Video AI · สร้างวิดีโอ</strong></summary>

**Qwen Rapid + Wan 2.2 TI2V-5B · สร้างภาพและวิดีโอ**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr video
```

**Qwen Rapid + Sulphur 2 · วิดีโอพร้อมเสียง รุ่นทดลอง · GPU 48 GB ขึ้นไป**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --share --qr sulphur
```

</details>

Coder ทั้งสองรุ่นต้องใช้ CUDA development ที่มี `nvcc` ในโหมดแชร์จะรับและตอบข้อความเท่านั้น หากต้องการให้แก้ไฟล์ รันทดสอบ หรือเปิด PR ให้ใช้[ตัวติดตั้งนักพัฒนาแบบส่วนตัว](runpod/CODER_TH.md)

<a id="connection"></a>

## เชื่อมต่อและตรวจสถานะ

### แชร์ Runpod ให้เว็บโดยสมัครใจ

เปิด Terminal ค้างไว้ ตรวจผลสองส่วนแยกกัน การเห็น QR หมายถึงทางสำรองพร้อมใช้งาน ให้ดูบรรทัดยืนยันการแชร์แยกต่างหาก

| วิธี | เมื่อพร้อมแล้ว | วิธีใช้งาน |
|---|---|---|
| อัตโนมัติ | Terminal แจ้งว่าแชร์แล้วพร้อมหมายเลขเครื่อง | เปิด [GPU และ RunPod](https://ai-code-chat.tanawutmalirum29.workers.dev/admin/coding#gpu) → **GPU ที่เปิดให้เว็บใช้ร่วมกัน** เลือกงานและอนุญาตให้ส่งไปเครื่องนั้น |
| QR สำรอง | เห็น QR ใน Terminal หรือพาธ `QR PNG` | เปิด **สแกน QR เชื่อมต่อ AI** แล้วสแกนหรือเลือกไฟล์ PNG ใช้ได้ครั้งเดียวภายใน 10 นาที |
| กรอกเอง | เห็น `URL` ลงท้ายด้วย `/v1` และ `API Key` | คัดลอกทั้งคู่ลงหน้าตั้งค่า Provider หรือ GPU ตามประเภทโมเดล ใช้ต่อได้เมื่อ QR หมดอายุขณะที่บริการยังเปิดอยู่ |

- หากเชื่อมอัตโนมัติไม่ได้ แต่พอร์ตสำรองตรวจผ่านแล้ว ใช้ QR หรือลิงก์ได้ทันทีโดยไม่ต้องติดตั้งใหม่ ออก QR ใหม่จากอีก Terminal ด้วยคำสั่งในบรรทัด `Renew`
- หากไม่มี QR ให้ตรวจ **Connect → HTTP services** ว่ามี HTTP 8001 เปิดไว้ เลือกพอร์ตที่ไม่มีบริการอื่นใช้งาน ระบุพอร์ตเองด้วย `AICC_PORT=9008` ก่อน `bash` ในคำสั่งเดิม ระบบไม่แสดงลิงก์ที่ยังตรวจไม่ผ่าน
- **รักษาความลับของ QR และคีย์** ผู้ที่มีคีย์สามารถใช้งานโมเดลได้ คีย์นี้ใช้กับ API สำรองของรอบนี้เท่านั้น การรับงานอัตโนมัติไม่ต้องกรอกคีย์หรือสแกน QR
- ส่งเฉพาะงานที่เปิดเผยได้ ผู้ให้ใช้เครื่องอาจเห็นข้อมูลที่ส่งไป ดาวน์โหลดผลลัพธ์จากงานที่แชร์ภายใน 5 นาที ตรวจผลงานใน Studio ก่อนปิดเครื่อง
- หากต้องการรับงานอัตโนมัติอย่างเดียว ให้เอา `--qr` ออกจากคำสั่ง โหมด `--share` เดิมจะใช้เฉพาะการเชื่อมต่อขาออก
- กด **Ctrl+C** ใน Terminal เพื่อปิดทั้งการแชร์และทางสำรอง งานที่เริ่มแล้วอาจทำต่อ การหยุดแชร์ไม่หยุดค่าเช่า ให้จัดการ Pod ใน RunPod แยกต่างหาก

<a id="reopen-image"></a>

### พู่กันแชร์อยู่แล้ว แต่ยังไม่มี QR หรือ URL

เปิด **JupyterLab → File → New → Terminal** ใน Pod เดิม แล้วรันคำสั่งนี้ในหน้าต่างใหม่ได้ทันที เก็บหน้าต่างเดิมไว้ ไม่ต้องกด Ctrl+C

```bash
curl -qfsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/reopen-image.sh | bash
```

คำสั่งนี้ตรวจพู่กันที่เปิดอยู่ ตรวจพอร์ตว่าง **8001** แล้วเปิดทางสำรองโดยใช้ Bridge เดิม ไม่ติดตั้งโมเดลซ้ำหรือเปิดตัวรับงานแชร์เพิ่ม เปิด Terminal ใหม่นี้ค้างไว้ เก็บ URL กับคีย์และ QR เป็นความลับ หากใช้ HTTP เลขอื่น ให้ใส่ `AICC_PORT=9008` ก่อน `bash` แทน หากทางสำรองทำงานอยู่แล้วและ QR หมดอายุ ให้ใช้คำสั่ง `Renew` ที่พิมพ์ไว้ใน Terminal เดิม

<a id="storage"></a>

## คลังโมเดลและบัญชี RunPod

| ต้องการใช้ | วิธีเลือก |
|---|---|
| อัตโนมัติ | ใช้คำสั่งด้านบน ระบบเลือก Global ก่อน ตามด้วย Network เมื่อ API ยืนยันว่าไม่มีทั้งคู่จึงแจ้งและใช้ดิสก์ใน Pod |
| Global หรือ Network เท่านั้น | เพิ่ม `--global` หรือ `--network` หลัง `--qr` หากมีหลาย Network ให้ตั้ง `AICC_VOLUME` เป็นพาธจริงที่เลือก |
| ดิสก์ใน Pod | เพิ่ม `--local` หลัง `--qr` ไม่ต้องตั้ง RunPod Secret ไฟล์อาจหายเมื่อหยุดหรือเปลี่ยนเครื่อง |

### เปลี่ยนบัญชีที่ล็อกอิน Runpod

เปิด Terminal ของ Pod ในบัญชีใหม่แล้วใช้คำสั่งเดิมได้ คลังที่แนบใหม่ใช้ได้ทันทีหลังตรวจ ID จุดเมานต์และการอ่านเขียน หากคลังว่าง ระบบจะดาวน์โหลดไฟล์ที่ขาด เมื่อกลับมาใช้คลังเดิม ระบบตรวจไฟล์และใช้ของเดิมอีกครั้ง

การเปลี่ยนล็อกอินไม่ย้าย Pod สิทธิ์ ไฟล์ หรือค่าใช้จ่ายจากบัญชีเดิม ปกติไม่ต้องกำหนด ID เอง หากเคยจำกัดด้วย `AICC_GLOBAL_VOLUME_ID` ให้ตรวจว่าตรงกับคลังที่ต้องการใช้ [ดูวิธีตรวจสอบ template และสิทธิ์](runpod/IMAGE_QUICKSTART_TH.md#การใช้-global-volume)

### ตรวจและย้ายโมเดลเดิม

**ตรวจ Global Volume และอ่านไฟล์เพื่อตรวจ SHA-256** การตรวจเต็มอาจมีค่าคำขออ่าน

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --volume
```

**ค้นหาโมเดลใน Pod เดิม** ใช้ได้แม้ไม่มี Volume

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --scan
```

**คัดลอกไฟล์ที่ตรวจผ่านไปยัง Global** รันเมื่อ Pod มองเห็นทั้งต้นทางและปลายทาง เก็บต้นฉบับไว้เสมอ

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --migrate
```

หากไฟล์มาจากบัญชีอื่น ให้ใช้สำเนาที่ได้รับอนุญาตและอ่านได้จริง ตั้ง `AICC_IMPORT_DIRS` สำหรับโฟลเดอร์เพิ่มเติม คำสั่งตรวจและย้ายใช้ Global เป็นค่าเริ่มต้น เลือก Network ได้ด้วย `--network` [รายละเอียดการย้ายและค่าใช้จ่าย](runpod/IMAGE_QUICKSTART_TH.md#ตรวจและย้ายโมเดล)

### ล้างเฉพาะโมเดลรุ่นเก่า

เลือกตำแหน่งเดียวต่อครั้ง ใช้ `--local` สำหรับดิสก์ Pod หรือเปลี่ยนเป็น `--network` หรือ `--global` สำหรับ Volume ที่แนบอยู่ [ตรวจเงื่อนไขก่อนลบ](REMOVE_CHAT_GUIDE_TH.md)

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --clean-retired --local
```

ตรวจรายชื่อไฟล์แล้วพิมพ์รหัสยืนยันที่ Terminal แสดง กด Enter เปล่าเพื่อยกเลิก การเปลี่ยนชุดติดตั้งตามปกติเก็บไฟล์เดิมไว้

### เปลี่ยนโมเดลบน Pod เดิม

หยุดการแชร์ด้วย Ctrl+C แล้วรันคำสั่งของรุ่นใหม่ ระบบจะเก็บไฟล์โมเดลเดิมไว้ หากต้องการคืนพื้นที่ค่อย[ตรวจแผนลบสำเนาบนดิสก์ Pod](runpod/IMAGE_QUICKSTART_TH.md#remove)

<a id="private"></a>

## ใช้งานส่วนตัว

**RunPod ส่วนตัว** คำสั่งเดิมสำหรับชุดสร้างภาพใช้ QR หรือกรอก URL และคีย์เอง ไม่มีการลงทะเบียนแชร์อัตโนมัติ [ดูวิธีเลือกชุดอื่น](runpod/IMAGE_QUICKSTART_TH.md#private)

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash
```

**เชื่อม API ที่เปิดอยู่แล้ว** ใช้ [AI Server](docs/ai-server-th.md#upstream) สำหรับ Ollama, llama.cpp หรือ API ที่รองรับ OpenAI บนเครื่องของคุณ แล้วจับคู่ด้วย QR ส่วนตัว

<a id="server"></a>

## รันเว็บไซต์

ใช้ Node.js 22 ขึ้นไป ตั้ง `ADMIN_PASSWORD` ผ่าน environment ก่อนรัน `npm ci` และ `npm start` เปิด [หน้าแอดมิน](http://localhost:3000/admin/coding) แล้วเพิ่ม Provider ในการตั้งค่า ดูตัวเลือกอื่นใน [.env.example](.env.example) เก็บคีย์จริงในระบบ Secrets ของเครื่องที่รันเว็บ

<a id="android"></a>

## Android Self-hosted · 1.64.0\n\nคำสั่งด้านล่างตรึงตัวติดตั้ง Android ตามรุ่นที่เผยแพร่พร้อม SHA-256 แยกจากเวอร์ชันเว็บ

**ติดตั้งด้วย APK** ดู[คู่มือ AI Code Chat Server สำหรับ Android](android-server/README.md) หากใช้ Termux อยู่แล้ว ให้สำรองข้อมูลก่อนย้าย

<details>
<summary><strong>ติดตั้งหรืออัปเดตด้วย Termux</strong></summary>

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

[การทำงาน การตั้งโดเมนเดิม Linux/VPS การกู้คืนและข้อจำกัด](docs/android-self-hosted-th.md) · คำสั่ง RunPod ด้านบนใช้บน GPU แยกจากโทรศัพท์

อัปเดต Termux บนเครื่องเดิมด้วย `aicc backup && aicc update && aicc status` เก็บไฟล์ใน `~/.aicc/backups` เป็นความลับเพราะมีคีย์และรหัสผ่าน

</details>

<a id="guides"></a>

## คู่มือเพิ่มเติม

| งาน | คู่มือ |
| --- | --- |
| เขียนโค้ดกับ AI | [GitHub Agent](GITHUB_AGENT_TH.md) · [Agent บน Cloudflare](docs/github-agent-th.md) · [Local workspace](LOCAL_FILE_AGENT.md) · [ความจำโปรเจกต์](PROJECT_MEMORY_GUIDE.md) |
| เกมเนื้อเรื่อง | [Game Studio](GAME_STUDIO_TH.md) · สร้างบท ทางเลือก และไฟล์เกมที่เปิดแบบออฟไลน์ได้ |
| จัดการ Studio | [สิทธิ์และเครดิต](PUBLIC_STUDIO_SETUP_TH.md) · [Image Vault และปุ่มล็อกด่วน](IMAGE_VAULT_INTEGRATION_TH.md) · [Manga](MANGA_STUDIO_GUIDE_TH.md) |
| จัดการ GPU | [Bridge API](runpod/bridge/README.md) · [คิวงาน](runpod/ASYNC_IMAGE_JOBS_TH.md) · [หน่วยความจำ](runpod/ADAPTIVE_GPU_TH.md) · [Local Worker](local-worker/README_TH.md) |
| ติดตั้งเว็บ | [Cloudflare Free](CLOUDFLARE_FREE_TH.md) · [Cloudflare Containers](CLOUDFLARE_DEPLOY_TH.md) · [AWS](DEPLOYMENT_ROOT_TH.md) |
| ส่งภาพและวิดีโอ | [ไฟล์แนบและการเลือกโมเดล](docs/media-inputs-th.md) · [ส่งออกประวัติ](HISTORY_EXPORT_GUIDE.md) |
| ติดตั้งโมเดล | [RunPod](runpod/IMAGE_QUICKSTART_TH.md) · [ผลทดสอบ](runpod/VALIDATION_TH.md) · [นักพัฒนา AI](runpod/CODER_TH.md) |

## ตรวจสอบโค้ด

ใช้ `npm run check`, `npm test` และ `npm run build` สำหรับเว็บ สำหรับ Bridge ติดตั้ง `runpod/bridge/requirements-dev.txt` ใน Python venv แล้วรัน `python -m pytest runpod/bridge/test runpod/test_*.py -q` ดูขั้นตอน CI ใน [workflow](.github/workflows/ci.yml) และ [วิธีทดสอบบน GPU](runpod/benchmark/README_TH.md)

Cloudflare Workers Builds เผยแพร่จาก `main` ตรวจรุ่นและเนื้อหาบน Production ด้วย `node scripts/prepare-cloudflare.mjs && node scripts/verify-production.mjs` จาก commit ที่เผยแพร่แล้ว

### ตัวเลือกติดตั้งและ Runtime Cache

`bootstrap.sh` และ `install.sh` รองรับ `duo`, `qwen4`, `coder14`, `coder30`, `coder`, `image`, `video`, `sulphur` และ `hyperswap` ใช้คำสั่งบรรทัดเดียวข้างบนได้เหมือนเดิม ตัวอย่างติดตั้งส่วนตัวด้วย Global Volume ที่แนบไว้กับ `/workspace` และเปิด HTTP 8001

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/install.sh | bash -s -- --global duo
```

| ตัวเลือกก่อนชื่อชุด | การทำงาน |
| --- | --- |
| `--auto` | ค่าเริ่มต้น ตรวจ GPU ดิสก์และ Volume ที่ mount จริง |
| `--global`, `--network`, `--local` | เลือก Global Volume, Network Volume หรือดิสก์ Pod |
| `--share --qr` | เปิดรับงานจากเว็บ พร้อม QR สำรองเมื่อมีพอร์ต HTTP ที่เข้าถึงได้ |
| `--replica-models` | เลือกคัดลอกน้ำหนักจาก Volume ไปยัง Pod พร้อมตรวจ SHA-256 |
| `--direct-models` | ค่าเริ่มต้นบน Global สำหรับ GGUF ของมะลิและ Coder รวมถึงพู่กัน v23 และไฟล์ตรวจภาพ ส่วนโมเดลวิดีโอและ HyperSwap ยังใช้สำเนา |
| `--verify-full` | ตรวจโมเดลเต็มและทดสอบข้อความ/ภาพมะลิ (ปกติมะลิตัวเดียวตรวจความพร้อมโดยไม่สร้างคำตอบทดสอบ) |
| `--reclaim-port` | ใช้กับ `AICC_PORT=8001` เพื่อหยุดโปรเซสที่ครองพอร์ตที่ระบุ อาจหยุดพอร์ตอื่นของบริการเดียวกันด้วย แต่ไม่หยุด SSH/Jupyter |
| `--no-runtime-cache` | ปิดการใช้แคช Runtime บน Volume |
| `--rebuild` | ข้ามการกู้ Runtime จาก Volume สร้าง llama.cpp ของมะลิและ venv สื่อใหม่เมื่อใช้ชุดนั้น ส่วนประกอบในเครื่องที่ตรวจผ่านอาจถูกใช้ซ้ำ บันทึกรุ่นใหม่แยกจากรุ่นก่อน |

**เก็บไฟล์เดิม** น้ำหนักอยู่ใน `/workspace/aicc-models-v1` แยกจาก `/workspace/aicc-runtime-v1` ที่เก็บ Runtime เป็น archive และแตกลงดิสก์ Pod เพื่อรักษาสิทธิ์รันไฟล์และ symlink ตรวจ SHA-256 ของ archive และความเข้ากันได้ของสถาปัตยกรรม GPU, Driver, CUDA Toolkit, OS, Python, package, สูตรติดตั้ง และตำแหน่งติดตั้ง ถ้าใช้ custom image ที่เปลี่ยนไลบรารีโดยคงเลขเวอร์ชันเดิม ให้เปลี่ยน `AICC_RUNTIME_TEMPLATE_ID` ด้วย

**อ่านผล** ดู `[runtime]` ใน Terminal และสถานะในหน้า GPU ค่า `HIT` หมายถึงกู้ส่วนประกอบนั้นได้ ยังมีเวลาอ่าน Volume แตกไฟล์และตรวจความพร้อม ค่า `MISS` ต้องเตรียมส่วนที่ไม่มีหรือใช้ไม่ได้ `LOCAL` ใช้ของเดิมในเครื่อง `OFF` ปิดแคช `REBUILD` ขอสร้างใหม่ และ `ERROR` ให้ตรวจบันทึกของส่วนนั้น ใช้ `AICC_RUNTIME_CACHE=off` หรือ `refresh` ได้เช่นเดียวกับสองตัวเลือกสุดท้าย

**หลาย Pod** กำหนด `AICC_RUNTIME_WRITER_POD` หรือ `AICC_WRITER_POD` เมื่อต้องการจำกัด Pod ที่เขียน Global ไม่มี distributed lock การติดตั้งพร้อมกันครั้งแรกอาจทำงานซ้ำ แต่ละรุ่นมีชื่อแยกกันและเขียนใบรับรองการบันทึกหลัง archive เสร็จ ใช้เฉพาะ Volume ที่เชื่อถือผู้เขียนทุกคนเพราะ Runtime และ Custom Nodes รันโค้ดได้

**การตรวจไฟล์และค่าใช้จ่าย** ผลตรวจ SHA-256 ใน `aicc-model-receipts-v1` ใช้ข้าม Pod ตาม ID ของ Volume ชื่อวัตถุ ขนาดและเวลาไฟล์ [วิธีตรวจผลและเปรียบเทียบเวลา](runpod/GLOBAL_REUSE_TH.md) หากไฟล์อาจถูกเปลี่ยนโดยคง metadata ให้ใช้ `--verify-full` ตรวจ [อัตราค่าพื้นที่และคำขออ่านเขียนของ RunPod](https://docs.runpod.io/storage/globalvolume/overview#storage-costs) ก่อนเปรียบเทียบต้นทุน

ดู [การเลือก CUDA, Custom Nodes, การวัดความเร็วและข้อจำกัด](runpod/PERFORMANCE_TH.md) ตัวเลขเวลาเป็นเป้าหมายที่ยังไม่ได้ยืนยันบน A40
