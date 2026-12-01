# ZIP Workspace — คู่มือใช้งาน

## Workflow

1. เปิดหน้า AI Code Chat และตั้งค่า AI Provider / API Key
2. กด **อัปโหลด ZIP** หรือลากไฟล์ ZIP ลงพื้นที่อัปโหลด
3. รอให้ระบบนำเข้าและสร้างรายการไฟล์ของโปรเจกต์
4. อธิบายงานที่ต้องการให้ AI ทำในช่องแชท AI จะอ่าน ค้นหา และแก้ไฟล์ภายใน workspace นี้
5. ดาวน์โหลด ZIP ฉบับแก้ไขเมื่อเสร็จ หรือย้อนกลับไปยัง Snapshot ก่อนหน้าได้จาก Project Vault

ระบบนี้รับซอร์สโปรเจกต์จาก ZIP เท่านั้น ไม่มีบัญชีผู้ใช้, OAuth, Git provider, repository selector, branch, pull request หรือการส่งโค้ดกลับไปยัง Git provider จากหน้าแอป

## ข้อจำกัดของ ZIP

- ZIP ค่าเริ่มต้น 512 MB (`LOCAL_WORKSPACE_MAX_ZIP_MB`)
- แตกไฟล์รวมค่าเริ่มต้น 2 GB (`LOCAL_WORKSPACE_MAX_TOTAL_MB`) และไฟล์เดี่ยว 1 GB (`LOCAL_WORKSPACE_MAX_FILE_MB`)
- ZIP32 จำกัดจำนวนรายการตามโครงสร้างไฟล์ที่ 65,535 รายการ; ข้อจำกัดขนาดทั้งหมดปรับตามความจุ RAM/ดิสก์ของ Host ได้
- รองรับ Store และ Deflate; ไม่รองรับ ZIP เข้ารหัสผ่านหรือ ZIP64
- ป้องกัน path traversal และ symbolic link
- ไฟล์ที่อาจมีข้อมูลลับ เช่น `.env`, private key และ credential files จะไม่ถูกส่งให้ AI ผ่านเครื่องมืออ่าน/ค้นหา แต่ยังคงอยู่ใน workspace และ ZIP ที่ส่งออก
- โฟลเดอร์ `node_modules` และ `.agent/` ไม่ถูกรวมใน ZIP ส่งออก

## เครื่องมือที่ AI ใช้

- `local_tree` — ดูโครงสร้างไฟล์
- `local_read` / `local_read_many` — อ่านไฟล์ข้อความที่อนุญาต
- `local_search` — ค้นหาข้อความใน workspace
- `local_write_files` — สร้าง แก้ไข หรือลบไฟล์
- `local_run` — เปิดใช้ได้เฉพาะสภาพแวดล้อมที่กำหนด `LOCAL_RUN_ENABLED=1`; ปิดเป็นค่าเริ่มต้นเพราะการรัน shell บนเครื่องเดียวกับแอปไม่ใช่ sandbox แยก ควรเปิดเมื่อมี OS/container sandbox เท่านั้น

Agent ไม่มีเพดานจำนวนรอบ/Request/Retry; อ่านประวัติและ preload ไฟล์เต็มก่อนเริ่ม และจะย่อเฉพาะหลัง Provider แจ้ง Context Window เต็มจริง ส่วน `local_run` ที่ปิดอยู่เป็นมาตรการความปลอดภัยของ Host ไม่ใช่เพดานจากโมเดล

การแก้ไขไฟล์ผ่าน `local_write_files` มีการตรวจพาธและตรวจ syntax/JSON แบบเบื้องต้นตามชนิดไฟล์ที่รองรับ ไม่ได้แทนที่การทดสอบการทำงานจริงของโปรเจกต์

## ข้อมูลและความปลอดภัย

- Workspace, ประวัติแชท, Provider settings และ Project Vault ผูกกับ guest session ของเบราว์เซอร์
- การล้าง cookies/site data หรือเปลี่ยนอุปกรณ์อาจทำให้กลับเข้า guest session เดิมไม่ได้ จึงควรส่งออก ZIP และสำรองข้อมูลสำคัญไว้
- Production บน AWS Amplify ต้องกำหนด `DATABASE_URL`, `SESSION_SECRET` และ `DATA_KEY` ให้คงที่ตาม README
- อย่าใส่ API key หรือข้อมูลลับจริงลงใน ZIP ที่ส่งให้ AI; การกรอง secret ไม่สามารถรับประกันการตรวจจับได้ทุกชนิด
