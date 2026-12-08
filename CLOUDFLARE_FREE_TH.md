# Cloudflare Workers Free — original AI-CODE-CHAT

ค่าเริ่มต้นใช้ไฟล์ `public/` และ Express API เดิมทุกหน้า: Studio, Admin, Coding และ Manga ผ่าน Node HTTP adapter และ PostgreSQL ภายนอก โดยไม่ใช้ Containers และไม่เปลี่ยนหน้าเว็บเดิม

## การตั้งค่า

- Cloudflare Builds: branch `main`, root `/`, build command ว่าง, deploy command `npx --yes wrangler@4.171.1 deploy`
- ใช้ Secrets `ADMIN_PASSWORD`, `SESSION_SECRET` และ `DATABASE_URL` ค่าเดิม โดย `SESSION_SECRET` ต้องยาวอย่างน้อย 32 ตัวอักษรและต้องคงเดิมเพื่ออ่านข้อมูลที่เข้ารหัสไว้
- เข้าสู่ระบบด้วยรหัสผ่านอย่างเดียว ตั้ง API keys และเลือกโมเดลจากหน้าเว็บเดิม
- PostgreSQL ต้องให้สิทธิ์สร้างตาราง การเชื่อมต่อใช้ TLS ที่ตรวจสอบ certificate และปิดเฉพาะ SCRAM channel binding ที่ Cloudflare socket ไม่รองรับ
- คง `fetch_redirect_error` ใน `compatibility_flags` ของทั้ง `wrangler.jsonc` และ `wrangler.lite.jsonc` เพราะวันที่ compatibility ปัจจุบันยังต้องเปิดความสามารถนี้เอง มิฉะนั้นคำขอ AI ที่ใช้ `redirect: 'error'` จะถูกปฏิเสธก่อนถึง provider การเปิด flag นี้ยังคงป้องกันการส่งคีย์ต่อไปตาม redirect ([เอกสาร Cloudflare](https://developers.cloudflare.com/changelog/post/2026-11-28-fetch-redirect-error/))

## ข้อมูลและการทำงาน

Settings, chats และ project snapshots ใช้ schema เดิม ส่วนไฟล์ Studio/Manga เก็บใน `cf_original_media_files` แยกตามเจ้าของ โดยโหลดไฟล์เข้าสู่พื้นที่ชั่วคราวของแต่ละ request และบันทึกกลับก่อนตอบสำเร็จ จำกัดรวม 24 MiB และ 512 ไฟล์ต่อเจ้าของ เมื่อเกินขนาดจะปฏิเสธงานโดยไม่ลบข้อมูลเดิม

งานภาพ Studio ที่ใช้ durable GPU Bridge จะบันทึกเจตนาส่งงานและรหัสงานถาวร แล้วตรวจสถานะครั้งละหนึ่งรอบต่อ request หน้าเว็บจึงรับสถานะกลับและส่งคำขอติดตามหรือยกเลิกได้ระหว่างที่ GPU ทำงาน เมื่อคำตอบของการส่งงานสูญหาย ระบบค้นหางานเดิมด้วย idempotency key ก่อนส่งใหม่ งานหลายรายการสลับกันตรวจสถานะ และคำขอยกเลิกจะระบุงานเป้าหมายโดยตรง

ถ้าบันทึกงานครั้งแรกไม่สำเร็จก่อนติดต่อ GPU ระบบจะนำงานที่ยังไม่ได้ส่งออกและคืนเครดิตที่จองไว้ หาก GPU อาจรับงานไปแล้ว ระบบจะเก็บสถานะสำหรับตรวจงานเดิมต่อ ไม่สรุปว่างานล้มเหลวจากการขาดการเชื่อมต่อเพียงอย่างเดียว

Coding ตรวจ syntax ใน Worker ด้วย Acorn โดยไม่เรียก subprocess และไม่รันโค้ดของผู้ใช้ รุ่น Node/AWS ยังใช้ `node --check` ตามเดิม การรันคำสั่ง shell ยังคงปิดใน Worker

## ขอบเขตที่ยังต้องตรวจในระบบจริง

- Manga และ provider ที่ไม่มี durable image-job protocol ยังทำงานภายใน request และอาจต้องรอจนเสร็จ การกู้คืนงาน Manga ข้าม request ยังไม่ครบ
- ยังไม่ได้ยืนยัน GPU inference จริง การส่งภาพ/วิดีโอขนาดใหญ่ หรือโหลดจริงบนบัญชี Cloudflare Free โควตา CPU/RAM อาจจำกัด ZIP และงานสื่อ หากงานเกินขีดจำกัด ให้ใช้ Node backend เดิม
- ไฟล์ Studio จากดิสก์ AWS ไม่ถูกย้ายอัตโนมัติ รุ่น Node/AWS/Containers ยังอยู่ครบ
- รุ่นหน้าเว็บย่อเดิมอยู่ใน `wrangler.lite.jsonc` สำหรับเข้าถึงข้อมูล `cf_free_*` ตารางเหล่านี้ไม่ถูกลบหรือย้ายอัตโนมัติ

## การตรวจสอบและปัญหา CI ค้าง

Workflow `Cloudflare Free` ตรวจทั้งการ bundle และการทำงานผ่าน Wrangler local กับ PostgreSQL 16 รวมหน้าเว็บเดิม การเข้าสู่ระบบ settings, Studio threads และ Manga projects นอกจากนี้ใช้ HTTP provider จำลองภายในเครื่องเพื่อทดสอบ progress, การกู้คืนและยกเลิกงานภาพ รวมถึง Coding tool ที่เขียนไฟล์ ตรวจ syntax และอ่าน snapshot กลับจาก request ถัดไป การทดสอบนี้ไม่เรียกโมเดลหรือ GPU จริง

หาก log เก่ารายงาน `Original pages ... passed` แต่ workflow ค้าง สาเหตุที่พบคือการปิดเฉพาะ `npx` โดยปล่อย Wrangler/workerd และ output pipes ค้างไว้ ตัวทดสอบปัจจุบันปิด process group ที่สร้างเอง รอ pipe ปิด และบังคับหยุดหลังหมดเวลาหากจำเป็น โดยไม่ส่งสัญญาณไปยังโปรเซสอื่น Workflow จำกัด 15 นาที และขั้นทดสอบ runtime จำกัด 5 นาที

การผ่าน GitHub Actions หรือ `wrangler deploy --dry-run` ไม่ได้ยืนยันว่า Deploy จริงสำเร็จ ต้องตรวจผล `Workers Builds: ai-code-chat` และหน้าเว็บที่ใช้งานจริงด้วย หากขั้น Deploy ล้มเหลว ให้เปิด build log ใน Cloudflare Dashboard เพื่ออ่านข้อผิดพลาดของขั้นนั้น
