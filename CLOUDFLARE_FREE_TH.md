# Cloudflare Workers Free + PostgreSQL

โหมด Free ใช้ Worker native และ static assets ไม่ใช้ Docker, Containers, D1, R2 หรือ Hyperdrive. ใช้ PostgreSQL URL ที่สร้างแล้วได้ ถ้าฐานข้อมูลเปิด TCP สาธารณะและมี TLS certificate ที่ตรวจสอบได้. แนะนำ Neon direct URL.

## ตั้งค่าใน Dashboard

- Workers & Pages → Worker ai-code-chat → Settings → Builds
- Production branch: main หลัง merge; Root directory: /; Build command: เว้นว่าง
- Deploy command: npx --yes wrangler@4.171.1 deploy
- Variables and Secrets (Type Secret): ADMIN_PASSWORD, SESSION_SECRET (สุ่มอย่างน้อย 32 ตัวอักษร), DATABASE_URL (postgresql://…)
- DATA_KEY optional หากต้องการแยก encryption key; อย่าเปลี่ยน SESSION_SECRET/DATA_KEY หลังบันทึกข้อมูล
- Retry deployment หลังตั้ง secrets; เปิด URL HTTPS และล็อกอิน. ระบบสร้างตาราง cf_free_providers, cf_free_chats, cf_free_login_limits เองครั้งแรก. DB user ต้องมี CREATE TABLE.
- เปิดหน้าเว็บ บันทึก API key → โหลดโมเดล → เลือกโมเดล → แชท. ไม่ต้องกำหนด NVIDIA_API_KEY หรือ NVIDIA_MODEL ใน secrets.

## ขอบเขต

Free UI เป็นโหมดใหม่ที่แยกจาก Express เดิม เพื่อไม่แสร้งว่าระบบ disk workspace / background jobs ใช้ได้บน Worker. รองรับ password-only admin, encrypted provider keys, model catalog, text chat/code, encrypted chat history, NVIDIA/OpenAI-compatible presets, Gemini, Claude. คำตอบไม่ stream; จำกัดบริบทและขนาด request; ไม่ยิง generation ระหว่างโหลดโมเดล. ยังไม่รองรับ ZIP Agent, project vault, public credits, image/video/swap/Manga Studio, GPU jobs และ custom provider endpoint. ตารางใหม่ไม่เขียนทับข้อมูลระบบเดิม และไม่ import อัตโนมัติ. API key ของ AI และ database provider มีโควตา/ค่าใช้จ่ายของตัวเอง.

Workers Free มี CPU time 10 ms ต่อ request, 128 MB memory; ไม่รับประกันว่า workload ทั้งหมดจะอยู่ในโควตา. ใช้ provider API ภายนอก ไม่ได้รันโมเดล AI ใน Worker. การเชื่อมฐานข้อมูลโดยตรงเปิด/ปิด client ในแต่ละ request; ถ้าผู้ให้บริการไม่รับ TCP จาก Cloudflare หรือ TLS certificate ไม่ผ่าน ต้องตรวจ endpoint/สิทธิ์ก่อน. ไม่ปิด TLS verification เพื่อแก้ปัญหา.

## รุ่นเต็ม

AWS/Node ยังใช้ server.js เหมือนเดิม. Cloudflare Containers แบบเสียเงินใช้ npx wrangler deploy --config wrangler.containers.jsonc และคู่มือ CLOUDFLARE_DEPLOY_TH.md. ไม่ใช้ config นั้นกับ Free.
