# สารบัญคู่มือ AI-CODE-CHAT

เริ่มจาก [README หลัก](../README.md) สำหรับคำสั่งติดตั้งและการใช้งานล่าสุด และ [CHANGELOG](../CHANGELOG.md) สำหรับประวัติการเปลี่ยนแปลงของโปรแกรม เอกสารแบ่งตามงานเพื่อให้ค้นหาได้ง่าย โดยไม่ได้เปลี่ยนวิธีติดตั้ง ระบบ API หรือการตั้งค่าเดิม

## คู่มือสำหรับการใช้งานปัจจุบัน

### ตั้งค่าและ Deploy (`deployment/`)

- [Cloudflare Workers Free และ PostgreSQL](deployment/CLOUDFLARE_FREE_TH.md) — เส้นทางหลักสำหรับ Workers Free
- [Cloudflare Workers Paid + Containers](deployment/CLOUDFLARE_DEPLOY_TH.md) — รวม [ข้อควรระวังหลังยกเลิก OTP](deployment/CLOUDFLARE_DEPLOY_TH.md#ข้อควรระวังหลังยกเลิก-otp)
- [Root สำหรับ AWS Amplify และ Elastic Beanstalk](deployment/DEPLOYMENT_ROOT_TH.md)
- [สำรองและกู้คืน File Store / PostgreSQL อย่างปลอดภัย](deployment/BACKUP_RESTORE_TH.md)
- [Android / Termux / Linux self-hosted](deployment/android-self-hosted-th.md) และ [คู่มือ Android Server](../android-server/README.md)

### AI เขียนโค้ด (`coding/`)

- [GitHub Coding Agent](coding/GITHUB_AGENT_TH.md)
- [GitHub Agent บน Cloudflare](coding/github-agent-th.md)
- [Local Agent / ZIP Workspace](coding/LOCAL_FILE_AGENT.md)
- [Project Memory และ Version Vault](coding/PROJECT_MEMORY_GUIDE.md)
- [Adaptive Context](coding/ADAPTIVE_CONTEXT_TH.md)
- [ส่งออกประวัติ](coding/HISTORY_EXPORT_GUIDE.md)
- [Resume งานที่หยุด](coding/RESUME_GUIDE_TH.md)
- [คลังพรอมต์](coding/SAVED_PROMPTS_GUIDE_TH.md)
- [สวิตช์โหมด AI](coding/MODE_TOGGLE_GUIDE_TH.md)

### Media, Game และ Manga Studio (`studio/`)

- [Game Studio](studio/GAME_STUDIO_TH.md)
- [Manga Studio](studio/MANGA_STUDIO_GUIDE_TH.md)
- [Image Vault และปุ่มล็อกด่วน](studio/IMAGE_VAULT_INTEGRATION_TH.md)
- [การส่งภาพและวิดีโอ](studio/media-inputs-th.md)
- [Face Swap](studio/FACE_SWAP_GUIDE_TH.md)

### โมเดลและผู้ให้บริการ (`providers/`)

- [สัญญา API สำหรับ GPU Provider](providers/GPU_PROVIDER_CONTRACT_TH.md)
- [AI Server / Mali](providers/ai-server-th.md)
- [FaceFusion Cloud GPU](providers/FACEFUSION_CLOUD_SETUP_TH.md)
- [Kob AI Provider](providers/KOB_AI_GUIDE.md)
- [RunPod — ติดตั้งและเชื่อมต่อ QR / API Key](../runpod/IMAGE_QUICKSTART_TH.md)
- [คืนพื้นที่เฉพาะโมเดลเก่าบน Pod Disk](../runpod/IMAGE_QUICKSTART_TH.md#remove)
- [RunPod Coding Agent](../runpod/CODER_TH.md) · [ผลทดสอบ](../runpod/VALIDATION_TH.md)
- [Bridge API](../runpod/bridge/README.md) · [จัดการคิว](../runpod/ASYNC_IMAGE_JOBS_TH.md) · [จัดสรร GPU](../runpod/ADAPTIVE_GPU_TH.md)
- [Local Worker](../local-worker/README_TH.md)

บางคู่มือเริ่มเขียนไว้ในรุ่นก่อนหน้าและยังมีหมายเลขรุ่นหรือรายละเอียดประวัติเดิม ให้ยึด README และคำสั่งปัจจุบันเป็นหลักสำหรับการติดตั้งจริง

## บันทึกรุ่นเก่าและแผนย้อนหลัง (`archive/`)

ส่วนนี้เก็บหลักฐานการพัฒนาเดิมเพื่อการอ้างอิง ไม่ใช่คำแนะนำให้เปิดระบบที่ยกเลิกแล้ว เช่น public Studio, รหัสเชิญ, เครดิต หรือ File-Block Mode

| เอกสาร | หัวข้อย้อนหลัง |
|---|---|
| [ADMIN_HTTP_v1_55_16_TH](archive/ADMIN_HTTP_v1_55_16_TH.md) | Admin HTTP |
| [ADMIN_STUDIO_THREADS_v1_55_13_TH](archive/ADMIN_STUDIO_THREADS_v1_55_13_TH.md) | Studio threads |
| [CREDIT_DIALOG_v1_55_12_TH](archive/CREDIT_DIALOG_v1_55_12_TH.md) | เครดิตสาธารณะ |
| [FILE_BLOCKS_GUIDE_TH](archive/FILE_BLOCKS_GUIDE_TH.md) | File-Block Mode (legacy) |
| [IMAGE_VAULT_RELEASE_TH](archive/IMAGE_VAULT_RELEASE_TH.md) | ข่าวออกรุ่น Image Vault |
| [IMAGE_VAULT_SECURITY_v1_55_15_TH](archive/IMAGE_VAULT_SECURITY_v1_55_15_TH.md) | Security hardening |
| [IMAGE_VAULT_v1_55_14_TH](archive/IMAGE_VAULT_v1_55_14_TH.md) | Media และ quota |
| [PUBLIC_STUDIO_SETUP_TH](archive/PUBLIC_STUDIO_SETUP_TH.md) | Public Studio ก่อนเปลี่ยนเป็น owner-only |
| [RELEASE_v1_53_TH](archive/RELEASE_v1_53_TH.md) | รุ่น v1.53.6 |
| [REQUEST_BATCHING_PLAN_TH](archive/REQUEST_BATCHING_PLAN_TH.md) | แผนลดจำนวน Model API requests เดิม |
| [REQUEST_OPTIMIZATION_PLAN_TH](archive/REQUEST_OPTIMIZATION_PLAN_TH.md) | แผน optimization เดิม |
| [STUDIO_RENOVATION_v1_55_10_TH](archive/STUDIO_RENOVATION_v1_55_10_TH.md) | การปรับ Studio รุ่นก่อนหน้า |
| [UI-REDESIGN-CHANGELOG_TH](archive/UI-REDESIGN-CHANGELOG_TH.md) | UI Redesign v2 |
| [VERSION_DISPLAY](archive/VERSION_DISPLAY.md) | ประวัติการแสดงเวอร์ชัน |

## ตรวจสอบสำหรับผู้พัฒนา

จาก Root ของโปรเจกต์ ใช้ Node.js ตาม `.nvmrc` และติดตั้ง dependency ตาม lockfile:

```bash
npm ci --no-audit --no-fund
npm run check
npm test
npm run build
```

Bridge ใช้ Python venv และ `runpod/bridge/requirements-dev.txt` แล้วรัน `python -m pytest runpod/bridge/test runpod/test_*.py -q` ดู [CI workflow](../.github/workflows/ci.yml) และ [วิธีวัดผลบน GPU](../runpod/benchmark/README_TH.md) การทดสอบ GPU จริงใช้เวลาและค่าเช่า

Cloudflare Workers Builds เผยแพร่จาก `main` โดยอัตโนมัติ ตรวจรุ่นและเนื้อหาบนเว็บจริงจาก revision ที่เผยแพร่แล้วด้วย `node scripts/prepare-cloudflare.mjs && node scripts/verify-production.mjs` หากต้องการตรวจ bundle โดยไม่เผยแพร่ ใช้ Wrangler dry-run ตาม [คู่มือ Cloudflare Free](deployment/CLOUDFLARE_FREE_TH.md).
