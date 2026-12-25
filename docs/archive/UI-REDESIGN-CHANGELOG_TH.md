# AI Code Chat v1.53.7 — UI Redesign v2

## เปลี่ยนแปลงจริงในตัวโปรแกรม

### Coding workspace (`/admin/coding`)
- เพิ่ม `public/coding-workspace.css` และโหลดจาก `public/index.html`
- ที่ความกว้างไม่เกิน 1100 CSS px แถบนำทางซ้ายเปลี่ยนเป็น drawer แบบปิดโดยค่าเริ่มต้น เพื่อให้หน้าสนทนาและ composer ใช้พื้นที่เต็มจอ
- ปุ่มเมนูเปิด/ปิด drawer; overlay และปุ่ม Escape ใช้ปิดแผงได้
- แสดงแท็บ แชต / ไฟล์ / เปลี่ยนแปลงในช่วง tablet ด้วย ไม่จำกัดเฉพาะโทรศัพท์
- แท็บบันทึกสถานะมุมมองลง `body[data-workspace-view]`; แท็บไฟล์เปิดแผงโปรเจกต์และรายการไฟล์ ส่วนแท็บเปลี่ยนแปลงพาไปยัง diff ล่าสุด
- ยุบแผงแชตเป็นค่าเริ่มต้นและเหลือแผงโปรเจกต์เป็นจุดเริ่มต้นเมื่อเปิด drawer
- ปรับพื้นที่ข้อความ composer, ปุ่มแตะ, code block และ diff ให้ใช้พื้นที่แคบได้ดีขึ้น

### Studio สาธารณะและ Studio แอดมิน (`/` และ `/admin/studio`)
- ปรับ `public/ui-refresh.css` เป็น task-first layout ชุดใหม่ที่ใช้ร่วมกันทั้งสอง URL
- จัดฟอร์มสร้างงานเป็นคอลัมน์หลัก และแผงผลงานเป็นพื้นที่พรีวิวด้านข้างบนจอใหญ่
- บนจอเล็กเรียงฟอร์ม → ผลงาน → รหัสเชิญ; จำกัดการ์ดผลลัพธ์และพรีวิวไม่ให้ดันหน้าแนวนอน
- ปรับโหมด ภาพ / วิดีโอ / สลับหน้า, upload slot, prompt, ราคาเครดิต, ปุ่มสร้าง และสถานะให้แยกบทบาทชัดขึ้น
- รักษา element IDs และการเชื่อมต่อ JavaScript/API เดิม

### Admin control center (`/admin`)
- ปรับ `public/admin.css` ให้ที่ความกว้างไม่เกิน 1000 CSS px ใช้ navigation drawer แทน sidebar ถาวร
- จัด dashboard, metrics, ฟอร์ม และ login ให้มี hierarchy และ spacing ชุดเดียวกัน

## ไฟล์ภาพ
- ลบโฟลเดอร์ `ui-review/` และภาพ Static Preview ทั้งหมดออกจากโปรเจกต์
- ZIP ส่งมอบรอบนี้ไม่มีไฟล์ภาพ screenshot หรือ preview ภายใน
- ไม่ลบไฟล์ข้อมูลภาพที่ผู้ใช้สร้างใน runtime เพราะไม่ใช่ asset ที่อยู่ใน source ZIP

## ผลตรวจ
- `npm run check`: ผ่าน — ตรวจ JavaScript 98 ไฟล์และ inline scripts 2 ชุด; การวิเคราะห์ชื่อด้วย Acorn ถูกข้ามเพราะไม่มีแพ็กเกจ `acorn`
- `npm test`: ผ่าน 356 / 376; ไม่ผ่าน 14; skipped 6
  - 7 รายการที่ไม่ผ่านต้องใช้ `acorn` ซึ่งไม่ได้ติดตั้ง
  - 7 รายการที่ไม่ผ่านต้องเริ่ม Express HTTP server แต่ `express` ไม่ได้ติดตั้ง
  - 4 regression tests ใหม่สำหรับ CSS/markup redesign ผ่านทั้งหมด
- `npm run build`: ยังไม่สำเร็จ เนื่องจาก environment ไม่มี `node_modules`; build script แจ้งให้ติดตั้ง dependencies ก่อน
- Browser E2E / การทดสอบ API กับ Provider จริง: ยังไม่ได้รับรองใน environment นี้; ไม่ได้ใช้ API key, GPU หรือส่งงานสร้างภาพจริง

## ข้อจำกัด
ต้องติดตั้ง dependency ของโปรเจกต์ (`npm install`) ก่อนรัน backend, build และ HTTP integration tests ได้ครบ
