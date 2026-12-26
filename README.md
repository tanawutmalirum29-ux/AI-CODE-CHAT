# AI Code Chat

พื้นที่ทำงานส่วนตัวสำหรับเขียนโค้ดกับ AI ทำงานกับ GitHub และสร้างภาพ วิดีโอ เกม ภาพยนตร์ หรือมังงะในเว็บเดียว เข้าสู่ระบบแอดมินเพื่อใช้เครื่องมือของเจ้าของเท่านั้น

**เว็บ 1.70.2** · Node.js 22+ · [มีอะไรใหม่](CHANGELOG.md) · [คู่มือไทย](docs/README.md)

[รันเว็บ](#server) · [RunPod](#runpod) · [Android](#android) · [คู่มือตามงาน](#guides)

<a id="server"></a>

## รันเว็บบนเครื่อง

1. ติดตั้ง Node.js 22+ ตาม [.nvmrc](.nvmrc)
2. ตั้ง `ADMIN_PASSWORD` ผ่าน Environment ของเครื่องที่รันเว็บ ดูตัวเลือกใน [.env.example](.env.example)
3. รันคำสั่งจาก Root ของโปรเจกต์

```bash
npm ci
npm start
```

4. เปิด [localhost:3000/admin](http://localhost:3000/admin) เข้าสู่ระบบและเพิ่ม AI Provider
5. เริ่มเขียนโค้ดที่ [/admin/coding](http://localhost:3000/admin/coding)

มี Ollama, llama.cpp หรือ OpenAI-compatible API อยู่แล้ว? [เชื่อมด้วย AI Server ส่วนตัว](docs/providers/ai-server-th.md#upstream)

## RunPod

เปิดหมวดด้านล่างเพื่อคัดลอกคำสั่งลง Terminal ของ Pod หรือเลือกจากหน้า **GPU และ RunPod** ตัวเลขดิสก์เป็นพื้นที่แนะนำรวม Runtime [รายละเอียดสเปก](runpod/IMAGE_QUICKSTART_TH.md#hardware)

- ใช้ Pod ที่คุณมีสิทธิ์ใช้ GPU; เตรียม HTTP 8001 สำหรับ QR หรือ URL + API Key
- เลือกคำสั่งเพียงชุดเดียว รอให้งานเดิมเสร็จก่อนเปลี่ยนโมเดล คำสั่งใหม่อาจหยุดบริการ AI เดิม
- เก็บ QR และ API Key เป็นความลับ ระบบใช้ Pod Disk ที่ `/opt/aicc` เท่านั้น ไฟล์อาจหายเมื่อ Stop หรือเปลี่ยนเครื่อง

<details>
<summary><strong>Movie Studio · ทิวา แล้วตามด้วยเวหา · 48 GB</strong></summary>

เปิด [Movie Studio](http://localhost:3000/admin/movie) และอ่าน [คู่มือสลับชุดภาพเป็นวิดีโอ](docs/studio/MOVIE_STUDIO_TH.md) ก่อนเริ่ม ใช้ HTTP 8001 และ Pod Disk แนะนำ 100 GB ขึ้นไป ติดตั้งทีละชุด

1. ทิวา (Qwen Image 2512) และทิวา Edit (2511) สำหรับสร้างภาพและอ้างอิงตัวละคร

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local movie-image
```

2. เมื่ออนุมัติและตรวจไฟล์ทั้งเรื่องแล้ว รอทุกคิวบน Pod ให้เสร็จ จากนั้นใช้คำสั่งนี้บน Pod เดิมเพื่อลบน้ำหนักทิวาและไฟล์ดาวน์โหลดค้างก่อนติดตั้งเวหา (Wan 2.2 I2V A14B)

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | AICC_REMOVE=movie-image bash -s -- --qr --local movie-video
```

สำหรับ Pod ใหม่ที่ไม่มีทิวา ใช้คำสั่งติดตั้งเวหาอย่างเดียว

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local movie-video
```

</details>

<a id="duo"></a>

<details>
<summary><strong>มะลิ + พู่กัน · สนทนาและสร้างภาพ</strong></summary>

**Qwen4 Prompt + Qwen Rapid AIO v23 (`duo`)** · GPU 48 GB class · RAM รวม 32 GiB · ดิสก์ 100 GB · CUDA development พร้อม `nvcc`

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local duo
```

[การสร้างภาพและ Mask](docs/studio/media-inputs-th.md) · [ตรวจการสลับ GPU](runpod/IMAGE_QUICKSTART_TH.md#duo-test)

</details>

<a id="mali"></a>

<details>
<summary><strong>มะลิ · สนทนาและวิเคราะห์ภาพ</strong></summary>

**Qwen4-35B-A3B พร้อม Vision และ Repair LoRA (`qwen4`)** · GPU 48 GB class · ดิสก์ 64 GB · CUDA development พร้อม `nvcc`

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local qwen4
```

[การใช้งานมะลิ](docs/providers/ai-server-th.md) · [Context และการกู้คืน](runpod/RECOVERY_TH.md)

</details>

<details>
<summary><strong>AI Coder · เขียนโค้ด</strong></summary>

**Qwen2.5 Coder 14B · VRAM ว่าง ≥ 12 GiB · ดิสก์แนะนำ 40 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local coder14
```

**Qwen3 Coder 30B · VRAM ว่าง ≥ 22,000 MiB · ดิสก์แนะนำ 40 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local coder30
```

**Qwen3-Coder-Next 80B Q3_K_M · GPU 48 GB class · ดิสก์ว่างประมาณ 42 GiB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local coder48
```

ทุก Coder ใช้ CUDA development พร้อม `nvcc`; Coder48 ใช้ Context 8K/16K/32K ตาม VRAM จริง อาจเลือก UD-Q3_K_M เมื่อรุ่นหลักไม่พอดี [รายละเอียดโมเดล](runpod/CODER_TH.md#โมเดลและเครื่อง) · [Developer Worker แก้ไฟล์ GitHub](runpod/CODER_TH.md#เริ่มงานแรก)

</details>

<details>
<summary><strong>พู่กัน · สร้างและแก้ไขภาพ</strong></summary>

**Qwen Rapid AIO v23 · แนะนำ VRAM 24 GB, RAM 48 GB · ดิสก์ 60 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local image
```

**HyperSwap 1a · CUDA GPU (เกณฑ์เริ่มต้น 4,096 MiB), Python 3.12, CUDA 12, ffmpeg · ดิสก์ 30 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local hyperswap
```

HyperSwap ใช้เฉพาะภาพที่ได้รับอนุญาต [คู่มือ Face Swap](docs/studio/FACE_SWAP_GUIDE_TH.md) · [ภาพอ้างอิงและพู่กัน](docs/studio/media-inputs-th.md)

</details>

<details>
<summary><strong>Video AI · สร้างวิดีโอ</strong></summary>

**Qwen Rapid + Wan 2.2 TI2V-5B · VRAM รวม ≥ 15,000 MiB · ดิสก์ 85 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local video
```

**Qwen Rapid + Sulphur 2 · วิดีโอพร้อมเสียง (ทดลอง) · GPU 48 GB class, RAM 64 GB · ดิสก์ 120 GB**

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --qr --local sulphur
```

[คู่มือ RunPod และสเปก](runpod/IMAGE_QUICKSTART_TH.md#hardware) · [การใช้หน่วยความจำ](runpod/ADAPTIVE_GPU_TH.md)

</details>

<a id="connection"></a>

### เชื่อมต่อและตรวจสถานะ

- **QR:** หน้า GPU → สแกน QR เชื่อมต่อ AI; ใช้ครั้งเดียวใน 10 นาที หมดอายุใช้ Renew ที่ Terminal
- **URL + API Key:** ตั้ง Provider หรือ GPU ด้วย URL ลงท้าย `/v1` และคีย์จาก Terminal [เลือกหรือคืนพอร์ต](runpod/IMAGE_QUICKSTART_TH.md#ports)

<a id="storage"></a>

**Pod Disk:** ใช้ไฟล์เดิมที่ตรวจ SHA-256 แล้ว ดาวน์โหลดเฉพาะที่ขาด ไม่แตะ Global/Network Volume [ตรวจไฟล์และคืนพื้นที่](runpod/IMAGE_QUICKSTART_TH.md#remove) · [ตัวเลือก Runtime](runpod/IMAGE_QUICKSTART_TH.md#runtime-options) · [ผลทดสอบ](runpod/PERFORMANCE_TH.md)

<a id="private"></a>

**การเชื่อมต่อส่วนตัวอื่น ๆ:** [เมนูติดตั้ง RunPod](runpod/IMAGE_QUICKSTART_TH.md#private) · [นักพัฒนา AI แบบ Worker](runpod/CODER_TH.md) · [AI Server](docs/providers/ai-server-th.md#upstream)

<a id="android"></a>

## Android Self-hosted · 1.64.0

เวอร์ชันตัวติดตั้งแยกจากเว็บ; [ติดตั้งด้วย APK](android-server/README.md) หรือใช้ Termux ด้านล่าง สำรองข้อมูลก่อนอัปเดตหรือย้ายเครื่อง เก็บไฟล์สำรองเป็นความลับและรันเพียงเครื่องที่จับคู่เดิม

<details>
<summary><strong>ติดตั้งหรืออัปเดตด้วย Termux</strong></summary>

**เจ้าของเว็บ AI Code Chat เดิม · จับคู่ครั้งแรกด้วยรหัสแอดมินเดิม**

```bash
bash -c "$(curl -fsSL --retry 3 https://ai-code-chat-android.tanawutmalirum29.workers.dev/install)"
```

**โดเมนอื่นหรือ URL ทดลอง**

```bash
pkg install -y curl && f=$(mktemp) && curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/v1.64.0/self-hosted/android/bootstrap.sh -o "$f" && echo "71eb203446437fb6056a767bba4f2644a2790590435a97659059d39356fe53ca  $f" | sha256sum -c - && bash "$f"
```

คำสั่งนี้ตรวจ SHA-256 ก่อนติดตั้ง [ตั้งโดเมน, จับคู่, Termux:Boot และสำรองข้อมูล](docs/deployment/android-self-hosted-th.md)

</details>

<a id="guides"></a>

## คู่มือตามงาน

| ต้องการทำอะไร | เริ่มที่นี่ |
| --- | --- |
| เขียนโค้ดกับ AI | [GitHub Agent](docs/coding/GITHUB_AGENT_TH.md) |
| บริบทและความจำ | [Adaptive Context](docs/coding/ADAPTIVE_CONTEXT_TH.md) |
| จัดการภาพและวิดีโอ | [Media และ Image Vault](docs/studio/media-inputs-th.md) |
| Game Studio และ Manga Studio | [Game](docs/studio/GAME_STUDIO_TH.md) · [Manga](docs/studio/MANGA_STUDIO_GUIDE_TH.md) |
| ติดตั้งเว็บไซต์ | [Cloudflare Free](docs/deployment/CLOUDFLARE_FREE_TH.md) · [AWS](docs/deployment/DEPLOYMENT_ROOT_TH.md) |

[สารบัญคู่มือไทยทั้งหมด](docs/README.md) · [ตรวจสอบโค้ดและ Build](docs/README.md#ตรวจสอบสำหรับผู้พัฒนา)
