# คู่มือรุ่นเก่า: ยกเลิก Google Authenticator แล้ว

คู่มือนี้ถูกแทนที่โดย [คู่มือ Cloudflare](CLOUDFLARE_DEPLOY_TH.md). ระบบปัจจุบันใช้ ADMIN_PASSWORD เพียงอย่างเดียวในการล็อกอิน ไม่ใช้ชื่อผู้ใช้หรือ TOTP 6 หลัก. ADMIN_TOTP_SECRET ไม่ถูกใช้แล้ว สามารถลบออกจาก Hosting Secrets หลังอัปเดต. Session เดิมจะถูกยกเลิก แต่ไม่ต้องเปลี่ยน SESSION_SECRET หรือ DATA_KEY ซึ่งจำเป็นสำหรับถอดรหัสข้อมูลเดิม.
