# สำรองและกู้คืนแบบ Offline (File Store / PostgreSQL)

เครื่องมือสำหรับ **ผู้ดูแลที่เข้าถึง Terminal ของเซิร์ฟเวอร์โดยได้รับอนุญาตเท่านั้น** ไม่สร้าง HTTP endpoint, ไม่เรียกอัตโนมัติ, ไม่เปิด shell ให้ Coding Agent และไม่แก้ฐานข้อมูล production จนกว่าผู้ดูแลจะดำเนินการเอง

## ก่อนสำรอง

1. หยุดรับคำสั่งใหม่ ให้ AI/GPU/Developer/Studio/Game ทำงานที่ค้างจนเสร็จ หยุดทุก instance ของเว็บและ worker ที่เขียนข้อมูลอย่างถูกวิธี (รอ checkpoint) สำรวจว่าคลาวด์/RunPod ไม่มีงานที่ยังเขียนผลกลับมา
2. ตั้ง `DATA_DIR`, `LOCAL_WORKSPACE_DIR`, `STORAGE_DRIVER` และ `DATABASE_URL` ให้เหมือนเซิร์ฟเวอร์ปัจจุบัน (รองรับ AWS RDS env เดิมด้วย) ห้ามส่งรหัสผ่านใน command line หรือเก็บลง Git
3. เก็บ `SESSION_SECRET`, `DATA_KEY` และ secrets จากระบบ Hosting ไว้ในที่ปลอดภัยแยกจาก backup โดยใช้ค่าเดิมตอนกู้คืน ตัว backup มีข้อมูลส่วนตัวและอาจมีไฟล์ `.session-secret` ของ File Store จริง **ไม่ได้เข้ารหัสเพิ่ม** ให้จัดเก็บบนดิสก์เข้ารหัสและจำกัดสิทธิ์ ไม่ส่งต่อโดยไม่เข้ารหัส
4. PostgreSQL ต้องเป็นฐานข้อมูลเฉพาะ AI-CODE-CHAT (ไม่ได้ใช้ร่วมกับแอปอื่น) และติดตั้ง PostgreSQL client tools รุ่น 17 ขึ้นไปที่รองรับรุ่นของฐานข้อมูล (`pg_dump`, `pg_restore` ใน PATH) TLS ยังคงตรวจใบรับรองและ hostname; ใช้ `DATABASE_CA_FILE` หรือ `DATABASE_CA_CERT` ตามคู่มือ TLS เดิม
5. เลือกโฟลเดอร์สำรองที่ **ยังไม่มีอยู่** ภายนอก DATA_DIR และ workspace มีพื้นที่พอสำหรับทั้งข้อมูลและการกู้คืน เครื่องมือจะหยุดหากเจอ symlink/ไฟล์พิเศษหรือ Metadata JSON เสีย ไม่ข้ามไฟล์โดยเงียบ

## สำรองจริง

จาก Root ของแอป โดยใช้ Node 22 ขึ้นไป:

```bash
node src/runtime/backup-restore.mjs backup /path/to/backups/aicc-before-change --offline
```

ถ้าใช้ PostgreSQL เพิ่ม `--dedicated-db`:

```bash
node src/runtime/backup-restore.mjs backup /path/to/backups/aicc-before-change --offline --dedicated-db
```

จะได้โฟลเดอร์ที่ประกอบด้วย `data/` ทั้งหมด (รวม db.json ใน File Store, Studio, Manga, Game และคีย์ที่เก็บใน DATA_DIR), `workspace/` หากตั้ง workspace ภายนอก, `database.dump` แบบ native custom-format สำหรับ PostgreSQL และ `manifest.json` พร้อม SHA-256 และขนาดของไฟล์ทุกไฟล์ สำรอง PostgreSQL ทั้งฐานข้อมูลเฉพาะแอปด้วย snapshot ภายใน pg_dump; การป้องกันความต่างระหว่างไฟล์กับฐานข้อมูลต้องอาศัยการหยุดทุกบริการจริง เครื่องมือไม่หยุดบริการให้เอง แต่ตรวจว่าข้อมูลต้นทางเปลี่ยนหรือมี client ฐานข้อมูลอื่นค้างอยู่ก่อนดำเนินการ

ตรวจผล:

```bash
node src/runtime/backup-restore.mjs verify /path/to/backups/aicc-before-change
```

หาก checksum, รายการไฟล์ หรือรูปแบบ metadata ไม่ตรง จะหยุด ไม่ประกาศผลสำเร็จ การตรวจนี้ตรวจความครบถ้วนของสำเนาตามสถานะต้นทาง ไม่รับประกันว่าข้อมูลต้นทางไม่มีข้อผิดพลาดเชิงธุรกิจหรืออ้างถึงสื่อภายนอกที่สูญหาย

## วางแผนกู้คืน (ไม่เขียนข้อมูล)

ควรทดสอบกู้คืนในพื้นที่/เครื่องแยกก่อนใช้งานจริงเสมอ กู้คืนไปยัง **DATA_DIR ใหม่เท่านั้น**; โปรแกรมไม่เขียนทับโฟลเดอร์เดิม หากเป็น PostgreSQL ให้ผู้ดูแลสร้างฐานข้อมูลเปล่าเฉพาะแอปไว้ก่อน ตั้ง `BACKUP_TARGET_DATABASE_URL` เป็น Secret ของฐานข้อมูลนั้น (ไม่ใช่ URL ปัจจุบัน) แล้วเพิ่ม `--dedicated-db` ในคำสั่งด้านล่าง ตัวเลือก CA ต้องตรงกับทั้งฐานข้อมูลต้นทางและปลายทาง

```bash
node src/runtime/backup-restore.mjs plan /path/to/backups/aicc-before-change /path/to/restored-aicc
```

จะแสดงตำแหน่ง DATA_DIR และ LOCAL_WORKSPACE_DIR ใหม่; ถ้า workspace เดิมอยู่นอก DATA_DIR ระบบจะรวบเข้าโฟลเดอร์ `.aicc-restored-workspace` ในปลายทางใหม่ Plan ตรวจฐานข้อมูลเปล่าและ archive แต่ไม่ restore และไม่เปลี่ยนค่าของเว็บ

## กู้คืนตามแผนที่ตรวจแล้ว (ต้องสั่งเอง)

หยุดทุกบริการและเตรียมพื้นที่ให้เพียงพอสำหรับ pre-restore backup ของระบบปัจจุบันกับข้อมูลที่จะกู้คืน แล้วดำเนินการ:

```bash
node src/runtime/backup-restore.mjs restore /path/to/backups/aicc-before-change /path/to/restored-aicc /path/to/backups/pre-restore-current --offline --confirm-original-keys
```

สำหรับ PostgreSQL เพิ่ม `--dedicated-db` และตั้ง `BACKUP_TARGET_DATABASE_URL` ตามขั้นตอน Plan ระบบตรวจ archive ซ้ำและสำรองระบบปัจจุบันให้สำเร็จก่อน จากนั้นจัดวางไฟล์ในพื้นที่ staging และคืน PostgreSQL ลงฐานข้อมูลเปล่าที่กำหนดภายใต้ transaction เดียว (`pg_restore --single-transaction`) โดยไม่ใช้ --clean/--create และไม่ลบข้อมูลเดิม

เมื่อเสร็จแล้ว ให้ผู้ดูแลตรวจไฟล์/ฐานข้อมูลใหม่ เปิดเว็บทดสอบแยกพร้อม secrets เดิม และตรวจแชท งาน Studio/Game/Manga, GitHub workspace, session และ receipt ของงาน GPU ให้ครบก่อนสลับการตั้งค่า DATA_DIR, LOCAL_WORKSPACE_DIR และ DATABASE_URL ของบริการจริงด้วยตนเอง ห้ามเปิด snapshot เก่าที่อาจไม่มี receipt ของงานภายนอกเพื่อส่งงานซ้ำโดยไม่ตรวจสอบ

หากกู้คืนล้มเหลว ระบบเดิมยังอยู่; ไม่ต้องรีบสลับค่า environment หาก PostgreSQL ปลายทางกู้เสร็จแล้วแต่จัดวางไฟล์ไม่ได้ จะเก็บ staging ไว้และรายงานให้ตรวจสอบเอง ห้ามทิ้ง staging/ฐานข้อมูลใหม่โดยไม่ตรวจว่ามีข้อมูลอะไรอยู่

## Rollback และข้อจำกัด

- สลับกลับการตั้งค่า DATA_DIR/LOCAL_WORKSPACE_DIR/DATABASE_URL เดิมหลังหยุดบริการใหม่อย่างถูกวิธี ระบบเดิมไม่ถูกเขียนทับ และมี pre-restore backup แยก เก็บข้อมูลที่เกิดขึ้นในระบบใหม่ก่อนย้อนกลับ
- ใช้ฐานข้อมูลที่มีความเข้ากันได้กับเวอร์ชัน PostgreSQL ของ archive; ทดสอบ restore ก่อนเสมอ ไม่เปิดใช้งาน archive จากแหล่งที่ไม่น่าเชื่อถือ: checksum ไม่ใช่ลายเซ็นยืนยันผู้สร้าง และ native archive อาจมี SQL/extension ของฐานข้อมูล
- Cloudflare Workers/R2 ไม่รองรับเครื่องมือนี้ ต้องใช้ backup/PITR ของ PostgreSQL กับการสำรอง bucket และ Secrets/Durable Object ที่สอดคล้องกัน; Image Vault, GitHub และ RunPod เป็นบริการภายนอก ไม่ถูกสำรองโดยเครื่องมือนี้ เครื่องมือจะปฏิเสธฐานข้อมูลที่ตรวจพบตาราง media ของ Worker
- Android Self-hosted ใช้เครื่องมือเดียวกันได้เมื่อมี Node ที่รองรับและเข้าถึง DATA_DIR จริง หรือใช้วิธี `aicc backup` ใน [คู่มือ Android](android-self-hosted-th.md) ที่รองรับการจับคู่และ config ระดับตัวติดตั้งด้วย ห้ามเปิดทั้งสองระบบพร้อมกันหลังนำ snapshot เก่ากลับมา
- สำหรับ Amplify/Cloudflare Containers ที่ไม่มีดิสก์ถาวรหรือ terminal/client tools ให้สำรองผ่านระบบ hosting และฐานข้อมูลโดยผู้ดูแลก่อน และทดสอบกู้คืนใน environment แยก
