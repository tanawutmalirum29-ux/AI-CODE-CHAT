# Cloudflare Workers Free — original AI-CODE-CHAT

ค่าเริ่มต้นกลับมาใช้ public/ และ Express API เดิมทุกหน้า (Studio, Admin, Coding, Manga) โดยไม่ออกแบบ UI ใหม่. Worker ใช้ node:http adapter และ PostgreSQL ภายนอก ไม่ใช้ Containers. Login password-only เหมือนที่ผู้ใช้ขอ. ใช้ Secrets ADMIN_PASSWORD, SESSION_SECRET, DATABASE_URL ค่าเดิม. API keys/models ตั้งในเว็บเดิม.

- Builds: branch main, root /, build command ว่าง, deploy command npx --yes wrangler@4.171.1 deploy
- PostgreSQL TLS ที่ตรวจสอบ certificate; Cloudflare socket ไม่รองรับ SCRAM channel binding. ต้องใช้ฐานข้อมูลที่ให้สิทธิ์สร้างตาราง.
- ข้อมูล settings, chats และ project snapshots ใช้ schema เดิม. Studio/Manga ใช้ตาราง cf_original_media_files ที่เก็บไฟล์ต่อ owner. จำกัด 24 MiB/512 ไฟล์ต่อ owner เพื่อป้องกัน RAM เต็ม. ไม่ลบข้อมูลเดิมเมื่อเกินขนาด; งานภาพทำงานใน request และอาจต้องรอจนเสร็จ. การกู้คืน Bridge จะลองเมื่อเข้าหน้า Studio. ยังไม่ได้ทดสอบ GPU จริงหรือโหลดภาพใหญ่บน Cloudflare Free. โควตา CPU/RAM ของ Workers Free อาจจำกัด ZIP/ภาพ/วิดีโอ; ปิด shell execution เท่านั้น. ไม่ได้ย้ายไฟล์ Studio จากดิสก์ AWS อัตโนมัติ.
- รุ่นหน้าเว็บย่อเดิมยังเก็บไว้ใน wrangler.lite.jsonc สำหรับกู้ข้อมูล cf_free_*; ไม่ใช้เป็น default. ตาราง cf_free_* ไม่ถูกลบหรือย้ายอัตโนมัติ. รุ่นเต็ม Node/AWS/Containers ไม่ถูกลบ.
- ตรวจการใช้งานจริงก่อนถือว่าการย้ายสมบูรณ์ โดยเฉพาะ Image Studio, GPU Bridge, Manga, public credits และการส่งไฟล์. หากงานเกิน Free limits ให้ใช้ Node backend เดิม.
