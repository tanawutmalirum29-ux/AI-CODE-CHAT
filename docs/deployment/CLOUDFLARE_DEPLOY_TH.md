# Deploy AI-CODE-CHAT บน Cloudflare Containers (Workers Paid)

**ใช้ Free Plan ให้ไปที่ [คู่มือ Workers Free + PostgreSQL](CLOUDFLARE_FREE_TH.md)**. คู่มือนี้สำหรับรุ่น Containers เท่านั้น.

## ขอบเขต
ใช้ Workers + Containers (Workers Paid) เพื่อคง Node.js/Express, SSE, admin password และ API เดิม ไม่ใช่ Cloudflare Pages แบบ static และไม่ใช่ GPU host. NVIDIA NIM ใช้สำหรับ chat/coding; คีย์ไม่ได้เปิดใช้ Qwen image checkpoint หรือ FaceFusion โดยอัตโนมัติ. สำหรับ Studio ภาพ/วิดีโอ ใช้ GPU Bridge เดิมหรือ API ที่ Studio รองรับ. Containers เป็น CPU/RAM host และมีค่าใช้จ่ายตามการใช้งาน.

## ตั้งค่าครั้งแรก (GitHub → Cloudflare)
1. ใน Cloudflare เปิด Workers & Pages → Create application → Worker เชื่อม GitHub repo นี้ เลือก production branch main หลัง merge PR.
2. Root directory: repository root (ว่างหรือ /). Build command: เว้นว่าง. Deploy command: `npx --yes wrangler@latest deploy --config wrangler.containers.jsonc`.
3. ใน Worker Settings → Variables and Secrets ตั้งเพียง 3 secrets ที่จำเป็น (ADMIN_PASSWORD, SESSION_SECRET, DATABASE_URL); ค่าที่เหลือเป็น optional:
   - ADMIN_PASSWORD: รหัสผ่านแอดมิน
   - SESSION_SECRET: ค่าสุ่มอย่างน้อย 32 ตัวอักษร เก็บค่าเดิมเสมอ
   - DATABASE_URL: PostgreSQL connection string ของฐานข้อมูลถาวรที่เข้าถึงผ่าน TLS ได้ (เช่น managed PostgreSQL)
   - DATA_KEY (optional): ถ้าเคยใช้กับข้อมูลเดิม ต้องใช้ค่าเดิม; ถ้าไม่ได้ใช้ ให้คง SESSION_SECRET เดิม
   - NVIDIA_API_KEY (optional): ไม่ต้องตั้ง หากจะวางคีย์ใน Quick Key บนเว็บแล้วโหลด/เลือกโมเดลเอง
   - IMAGE_VAULT_URL / IMAGE_VAULT_TOKEN และ RUNPOD_IMAGE_* (optional): ค่าของบริการเดิม หากใช้ Studio
4. Deploy แล้วเปิด HTTPS URL ของ Worker. ตรวจ /api/meta/version; หาก 503 ตรวจ secrets, connection string และ container logs. เข้า /admin และกรอก ADMIN_PASSWORD อย่างเดียว ไม่ต้องกรอกชื่อผู้ใช้หรือรหัส 6 หลัก. เข้า /admin/coding.
5. หากตั้ง NVIDIA_API_KEY ใน Secrets จะมี Provider NVIDIA NIM (Environment) โดยอัตโนมัติ; กดโหลดรายการแล้วเลือกโมเดล. หรือวาง nvapi-… ใน Quick Key ซึ่งจะโหลดรายการและบันทึกแบบเข้ารหัสโดยไม่ส่งคำขอ chat ที่เสียเครดิต. การโหลดรายการไม่รับประกันว่าโมเดลแต่ละตัวใช้ได้; ทดลองส่งข้อความจริง. Default output 4096 tokens ปรับเองได้ตามข้อจำกัดโมเดล.

## Deploy ผ่านเครื่อง
ต้องมี Docker และ Node.js 22+.
```sh
npx --yes wrangler@latest login
npx --yes wrangler@latest deploy --config wrangler.containers.jsonc
npx --yes wrangler@latest secret put --config wrangler.containers.jsonc ADMIN_PASSWORD
npx --yes wrangler@latest secret put --config wrangler.containers.jsonc SESSION_SECRET
npx --yes wrangler@latest secret put --config wrangler.containers.jsonc DATABASE_URL
npx --yes wrangler@latest deploy --config wrangler.containers.jsonc
```
ห้าม commit secret/.dev.vars หรือใส่คีย์จริงใน wrangler.jsonc. หลังเปลี่ยน secrets ให้ restart/redeploy container และตรวจว่า provider ใหม่ใช้ได้.

## ความคงทนและข้อจำกัด
- PostgreSQL เป็นข้อบังคับ เพื่อรักษา settings, chats, public credits, saved prompts, project snapshots ข้าม restart; ห้ามเปลี่ยน SESSION_SECRET/DATA_KEY เมื่อใช้ฐานข้อมูลเดิม. ย้ายข้อมูล AWS เดิมแยกต่างหาก; ยังไม่มี migration อัตโนมัติจาก db.json.
- Container ใช้ singleton, standard-1, idle 10 นาที, filesystem ชั่วคราว. Workspace ที่บันทึกเป็น Project Vault snapshot จะกู้จาก PostgreSQL ได้; Studio thread/media/job state ที่อยู่บนดิสก์ยังไม่รับประกันความคงทนหลัง restart. ส่งออกภาพ/โปรเจกต์และใช้ Image Vault เดิมก่อนหยุดหรือ deploy. ไม่ถือว่าเป็น production migration สำหรับ Studio จนกว่าจะย้าย state ส่วนนั้นไป durable storage.
- local shell execution ปิดตายบน Cloudflare. การแก้ไฟล์และ export snapshot ยังคงใช้ระบบเดิม. Request body 96 MB, ZIP cap 64 MB; Cloudflare อาจบังคับเพดานต่ำกว่านี้ตาม plan.
- ไม่รับประกันว่าโมเดลทุกตัวของ NVIDIA รองรับ tool calling, vision, หรือ max tokens เท่ากัน. ถ้ารายการโมเดลโหลดไม่ได้ ตรวจ 401/403 (key/access), 429 (rate limit), 5xx (provider service). ไม่ส่งคีย์ NVIDIA ไปยัง provider อื่น.
- การตั้งค่า AWS เดิมยังคงอยู่ ไม่ได้ย้ายข้อมูลหรือลบ deployment เดิม.

Docs: https://developers.cloudflare.com/containers/ · https://developers.cloudflare.com/containers/guides/deploy/ · https://docs.api.nvidia.com/nim/reference/llm-apis

## ข้อควรระวังหลังยกเลิก OTP

ระบบปัจจุบันใช้ `ADMIN_PASSWORD` เพียงอย่างเดียวในการล็อกอิน ไม่ใช้ชื่อผู้ใช้หรือ TOTP 6 หลัก (Google Authenticator). ค่า `ADMIN_TOTP_SECRET` เดิมสามารถลบออกจาก Hosting Secrets ได้หลังอัปเดตแล้ว โดยไม่ต้องเปลี่ยนคีย์ session หรือคีย์เข้ารหัสข้อมูลเดิม.

ADMIN_TOTP_SECRET ไม่ต้องตั้งและไม่มีผลต่อการล็อกอินอีกต่อไป. ใช้รหัสผ่านแบบสุ่มที่ยาวอย่างน้อย 20 ตัวอักษร, HTTPS เท่านั้น และพิจารณา Cloudflare Access เพิ่มสำหรับเส้นทางแอดมิน. ระบบคง signed session, cookie HttpOnly/SameSite/Secure บน HTTPS, same-origin checks และ rate limit ต่อ IP/รวมไว้. Session เก่าต้องล็อกอินใหม่. อย่าเปลี่ยน SESSION_SECRET หรือ DATA_KEY ของฐานข้อมูลเดิม. สร้าง SESSION_SECRET ใหม่ได้จาก `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` บนเครื่องที่ไว้ใจได้.
