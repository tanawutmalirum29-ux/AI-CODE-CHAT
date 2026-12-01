# Studio renovation — v1.55.10
ฐาน: AI-CODE-CHAT-v1_55_9.zip

ปรับทั้ง Studio ใน /admin/coding และหน้า /admin/studio (ใช้ home.html ร่วมกับ /) โดยไม่แก้ backend, provider, archive API, RunPod หรือ FaceFusion.
- แถบพิมพ์แบบหนึ่งแถว มีปุ่มแนบภาพ ตั้งค่า และเจน; ตัวเลือกขั้นสูงและช่องสลับหน้าขยายในแผงลอยเลื่อนภายในได้ ปิดโดยไม่ล้างค่า
- โหมดดูภาพซ่อน composer และตั้งค่า ไม่ลบ draft; กลับไปสร้างได้จากปุ่มเดิม
- ฟีดใช้ความกว้างเต็มพื้นที่บนมือถือและแท็บเล็ต ภาพแนบเลื่อนแนวนอน; ภาพไม่ถูกตัดด้วย object-fit: contain
- หน้า standalone เรียงแกลเลอรีก่อน composer บนจอแคบ พร้อมแผงตั้งค่า; สถานะ archive ยังแสดงเมื่ออยู่ในโหมดดูภาพ
- ปุ่ม archive และสิทธิ์แอดมินเดิมคงอยู่; บัญชีสาธารณะยังใช้ระบบเครดิต/สิทธิ์เดิม

## QA
Node 22.16.0; npm run check ผ่าน (ใช้ acorn ที่มีในเครื่อง); home inline JS ผ่าน node --check.
npm test พร้อม IMAGE_VAULT_WORKER_FILE ชี้ไปยังซอร์ส Worker ที่ดึงไว้ในรอบก่อน: 397 รายการ ผ่าน 384 ล้มเหลว 7 ข้าม 6. เทียบ v1.55.9 (394, 381, 7, 6): เพิ่ม 3 รายการผ่านทั้งหมด; รายการล้มเหลวเดิมคือ public-access-http 1, qwen-purge-http 5, saved-prompts-http 1 ซึ่งเซิร์ฟเวอร์ทดสอบเปิดไม่ได้เมื่อ express/pg ไม่พร้อม. Worker integration กับ R2 จำลองผ่าน.

Chromium layout smoke test: ใช้ HTML/CSS จริงจากทั้งสองหน้า ใส่ภาพตัวอย่างและรันฟังก์ชันเปิด/ปิดแผงและโหมดดูภาพจริงใน DOM แบบออฟไลน์ (ไม่ได้ล็อกอินผ่าน Express/Production). ทดสอบที่ 320x568, 390x844, 834x1112, 1024x768, 844x390, 1440x900. ทั้ง 12 กรณีผ่าน: ปุ่มปิดและช่องพิมพ์อยู่ในกรอบ แผงเปิดปิดได้ และโหมดดูภาพซ่อน composer ได้. ขนาด CSS px เมื่อไม่มีภาพแนบและตั้งค่าปิด:
- 390x844: coding composer 220 -> 57 px, feed 468 -> 654 px; standalone composer 84 px, gallery 650 px.
- 834x1112: coding composer 186 -> 57 px, feed 760 -> 910 px; standalone composer 84 px, gallery 913 px.
ยังไม่ได้ทดสอบ Safari/iOS จริง, คีย์บอร์ดจริง, production login/provider และการ deploy AWS. ไม่มีการใช้ production token.

## Deploy
อัปโหลด ZIP ที่รากโปรเจกต์ตามเดิม ไม่ต้องตั้งค่า Image Vault ใหม่หากมี environment เดิมอยู่แล้ว. หลัง deploy รีเฟรชและเช็กเวอร์ชัน 1.55.10. หากต้องการดูภาพเต็มพื้นที่ กดดูภาพ; หากจะเปลี่ยนสัดส่วน/Seed/Steps กด ⚙.
