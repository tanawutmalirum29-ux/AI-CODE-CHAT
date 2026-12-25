# v1.55.16 — รองรับหน้าแอดมินผ่าน HTTP บน AWS เดิม

- เอาเงื่อนไขบังคับ HTTPS (HTTP 426) ออกจากหน้าแอดมินและ API ส่วนตัว
- Session ที่ลงลายเซ็นยังใช้งานผ่าน HTTP ได้; Cookie `sid` ยังมี `HttpOnly`, `SameSite=Strict` และหมดอายุใน 8 ชั่วโมง ส่วน `Secure` ใช้เมื่อคำขอเป็น HTTPS
- การตรวจรหัสผ่าน, การป้องกันคำขอข้ามเว็บไซต์, การจำกัดการล็อกอิน, การป้องกันแคช และสิทธิ์เข้าถึง Vault ยังอยู่
- ไม่เปลี่ยน `NODE_ENV=production`, ตำแหน่งจัดเก็บข้อมูล หรือค่ารหัสผ่าน/กุญแจเดิม
- อัปโหลด ZIP ที่มี `package.json`, `server.js`, `Procfile`, `.ebextensions` และ `.platform` อยู่ที่ราก ZIP ไปยัง Elastic Beanstalk environment เดิม
- เปิด `http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/admin` หลัง Deploy สำเร็จ และล็อกอินด้วยรหัสเดิม
- **คำเตือน:** HTTP ไม่เข้ารหัสการรับส่ง รหัสผ่าน, คุกกี้และข้อมูลส่วนตัวอาจถูกดักอ่านหรือแก้ไขได้ ควรจำกัด IP/ใช้เครือข่ายส่วนตัว และตั้ง HTTPS เมื่อพร้อม
