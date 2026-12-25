# GitHub Agent บน Cloudflare Workers รุ่น 1.62.0

## หลักฐานจากรุ่น 1.61.1

- การเรียก `/api/chat` เดิมผูก `runAgent` กับ HTTP stream เดียว เมื่อ socket ปิด ระบบสั่ง abort และการเปิดหน้าใหม่อาศัยประวัติฝั่งเบราว์เซอร์
- GitHub client เดิมดักข้อผิดพลาดจาก fetch รวมทั้ง Too many subrequests ไว้ใน GITHUB_NETWORK ทำให้ผู้ใช้เห็น Could not reach GitHub แม้ Worker ปฏิเสธคำขอ ตอนนี้แยก CF_SUBREQUEST_LIMIT รวมถึงการดาวน์โหลด Actions logs
- ภาพ Observability ของ Production วันที่ 22 ธันวาคม 2026 แสดง Worker exceeded CPU time limit ทั้ง POST /api/chat และ PUT /api/chats/:id ขณะหน้าจอรายงาน HTTP 503 สำหรับการบันทึกแชท ปัญหา CPU เกิดได้โดยอิสระจากจำนวน fetch
- ข้อมูล 11 Model API (สำเร็จ 10 ไม่ทราบผล 1) และภาพอีกครั้งที่ 14 (สำเร็จ 13 ไม่ทราบผล 1) ระบุยอดรวม GitHub, redirect, socket หรือยอดเรียกเก็บย้อนหลังไม่ได้ ไม่มีหลักฐานยืนยันว่า token เสียหรือ Provider หักเงินครั้งสุดท้าย

## ขอบเขตและเส้นทาง

ใช้ Wrangler หลัก `wrangler.jsonc` ที่ประกาศ PostgreSQL, IMAGE_VAULT และ SQLite Durable Objects อยู่แล้ว เพิ่ม binding CODING_JOBS และ migration coding-jobs-v1 ต่อท้าย studio-v1 คงข้อมูลเดิมและชื่อเดิมทั้งหมด ไม่มีการลบตารางหรือแปลงประวัติย้อนหลัง ไม่ต้องสร้าง Queue หรือ consumer เพิ่ม Alarm ของ object เจ้าของงานเป็นตัวส่งงานรอบถัดไป จึงไม่มีคิวสาธารณะให้ปลอมข้อความหรือส่ง token ไปด้วย

1. Worker ส่ง /api/chat, /api/chats และ /api/agent-jobs ผ่าน StudioSession ที่แยกชื่อจาก Studio เพื่อลด CPU ใน fetch handler หลัก ใช้ Express ตรวจ origin, admin และ session revocation ตามเดิม
2. เมื่อ /api/me แจ้ง backgroundGithub หน้าแชทจะบันทึกคำสั่งและ Run ID ก่อนส่งงาน GitHub หนึ่งครั้ง เบราว์เซอร์รอการยืนยันก่อนปิดแท็บได้ แชทเดิมที่หยุดใช้ Resume Claim ของ PostgreSQL เมื่อเริ่มรอบใหม่ ผู้ใช้ต้องตรวจผลเดิมก่อนเลือก Resume งานรุ่นเก่าที่ผลไม่แน่นอน
3. POST /api/agent-jobs/:id/start เลือก object จาก SHA-256 ของเจ้าของและ Run ID ตรวจแชทกับเป้าหมาย บันทึก fingerprint เพื่อปฏิเสธการนำ ID ไปใช้กับข้อมูลอื่น สถานะและคำสั่งใช้ POST ต่อท้ายด้วย status, pause, resume, cancel ชื่อ object และ input เก็บเฉพาะข้อมูลที่จำเป็น ไม่มี cookie หรือ GitHub token
4. CodingJob ตั้ง alarm สำรองก่อนทำ I/O และตรวจว่าแชทและสิทธิ์ยังอยู่ทุกรอบ โหลดค่าจากการตั้งค่าปัจจุบัน ตรวจ fingerprint ของ GitHub credential และปลายทางโมเดล การเปลี่ยน GitHub token จะหยุดงานเพื่อให้ตรวจสอบ การล็อกหน้าเว็บไม่หยุดงานที่รับแล้ว
5. หนึ่ง alarm เรียกโมเดลได้หนึ่งครั้ง หรือทำเครื่องมือไม่เกิน 32 รายการ มีงบ 24 HTTP attempts ของ GitHub และ Model ต่อรอบ ตรวจงบก่อน fetch ระดับล่างทุกครั้ง แม้มีหลาย API ภายในเครื่องมือเดียว แยก initial verification, model, tool cursor, ผลของแต่ละรายการ และสถานะส่งมอบ มีตัวนับต่อรอบและต่อเครื่องมือ
6. เมื่อจบจะบันทึกผลลงแชทด้วย SQL compare-and-swap ถ้าแชทถูกลบหรือมีงานใหม่จะไม่สร้างขึ้นมาใหม่ สามารถอ่านสถานะโดยตรงจาก object ได้แม้แชทซิงก์ช้า เปิดแชทเดิมแล้วเบราว์เซอร์อ่านผลล่าสุด การ polling ไม่มีส่วนในการสั่งให้รอบถัดไปทำงาน
7. พักหรือยกเลิกระหว่าง Model API หรือ GitHub write จะรอผลปัจจุบันก่อนหยุดส่งคำขอใหม่ เพื่อหลีกเลี่ยงผลลัพธ์ไม่แน่นอน การยกเลิกไม่ย้อน commit หรือคืนค่าใช้จ่ายที่เกิดแล้ว เปิดแชทใหม่เพื่อทำหลายโปรเจกต์พร้อมกัน

ZIP, Game, Studio, Developer, แชททั่วไป, Node/AWS และ client เดิมที่เรียก /api/chat โดยตรงยังใช้ stream เดิม ความสามารถปิดแท็บแล้วทำงานต่อใช้กับ GitHub Agent บนเว็บ Worker รุ่นใหม่เท่านั้น Wrangler Lite ไม่ใช่เป้าหมายของ migration นี้

## Checkpoint และความปลอดภัย

- เก็บข้อความ แผน tool calls, reasoning ที่จำเป็นตามสัญญาโมเดล ผลลัพธ์ และใบตอบรับต่างหากจากส่วนสถานะ ใช้ transactionSync เขียนผลและ cursor ด้วยกัน ใช้ AES-256-GCM ตาม DATA_KEY หรือ SESSION_SECRET แบ่งข้อมูลเข้ารหัสเป็นชิ้นละ 256 KiB ลดปัญหาขนาดแถว เก็บ input แบบใช้ครั้งเดียวที่มีคีย์ชั่วคราวในส่วนเข้ารหัส ลบ config เมื่อจบ
- การส่งบริบทใช้ผลล่าสุดและสรุปรอบเก่าตามงบข้อความ เก็บต้นฉบับที่เครื่องมือส่งกลับไว้แยกกัน หน้าเว็บแสดงข้อความล่าสุดสูงสุด 100,000 ตัวอักษรและตัวอย่างเครื่องมือ 10 รายการ เปิด **ผลเครื่องมือทั้งหมด** เพื่ออ่านผลที่ส่งให้โมเดลย้อนหลังครั้งละ 4 รายการ งานที่จบจะลบเนื้อหา checkpoint ภายใน object หลัง 7 วัน เหลือสถานะย่อและหลักฐานป้องกัน ID ซ้ำ ประวัติแชท PostgreSQL ยังคงอยู่ งานที่พักเก็บไว้จนทำต่อหรือยกเลิก ควรยกเลิกงานก่อนลบแชทหรือเปลี่ยนคีย์เข้ารหัส
- เขียน intent ก่อนส่ง Model หรือ GitHub mutation ถ้าหยุดกลางทาง ให้ถือว่าอาจเกิดค่าใช้จ่ายหรือเปลี่ยนข้อมูลแล้ว ตรวจ ref กับ SHA ที่ต้องการและตรวจ PR ด้วย head/base ก่อนยอมรับผล ถ้ายืนยันไม่ได้ให้ผู้ใช้ตรวจสอบ การเขียนอื่นที่ไม่ทราบผลจะไม่ส่งซ้ำ
- ใช้ hash ของ job, turn, context ระบุคำขอ Model ส่ง X-Client-Request-Id ไป OpenAI เพื่อสืบค้นเท่านั้น เปิด Idempotency-Key เฉพาะ base URL ใน AGENT_IDEMPOTENT_BASES (คั่นด้วยจุลภาค) ที่ผู้ดูแลยืนยันว่ารองรับจริง ใช้ adapter OpenAI-compatible รวมถึง MiniMax และ RunPod, Anthropic, Gemini เดิม ไม่สมมติว่า SSE รองรับเรียกผลย้อนหลัง
- Cache ของ GitHub แยกตามงาน ใช้ SHA เต็มสำหรับ blobs, trees, commits และ contents ที่ระบุ commit ชัดเจน อ่าน branch/ref ใหม่ทุกครั้งเพื่อรักษาความสดใหม่ ตรวจ HEAD ก่อนแก้ ref และไม่ force ไม่สามารถรับประกัน atomic expected-head จาก GitHub REST ในทุกกรณี
- ตรวจ rate limit และ Retry-After ก่อนตั้ง alarm ใช้ exponential backoff พร้อม jitter สูงสุด 5 retries ต่อช่วง และ 60 ต่อ job ลอง Model ใหม่เฉพาะเมื่อปฏิเสธด้วย 429 หรือข้อผิดพลาด context ที่ย่อได้จริง Timeout หรือ stream หลุดใช้ UNKNOWN_MODEL ไม่เรียกซ้ำเอง การ retry การซิงก์ฐานข้อมูลแยกจาก Model
- เพดานปริยาย AGENT_MAX_CALLS 300, AGENT_MAX_CREDITS 300 เครดิตต่อ job, 6,000 เครื่องมือและ 1,500 รอบ แจ้งเตือนเมื่อถึง 80% เครดิตคิดจากเรตที่บันทึกต่อคำขอ รวมคำขอที่อาจถูกคิดเงิน หากไม่มีราคา ระบบจำกัดจำนวนครั้งและแสดงไม่ทราบราคา ผู้ดูแลควรตั้ง spending limit จริงที่ Provider ด้วย โดยเฉพาะค่า GPU รายชั่วโมง
- สถิติ Subrequest เป็นจำนวนครั้งที่พยายามส่ง Model + GitHub HTTP ภายใน alarm รวม nested fetch และการตรวจผล ไม่รวม SQL socket, DO RPC, DNS, attachment preparation, UI polling หรือการนับภายใน Cloudflare ค่าเงินจริงและจำนวน subrequest ที่ Cloudflare บันทึกต้องตรวจในระบบเจ้าของบริการ

## การตรวจสอบและการนำขึ้นระบบ

1. ใช้ Node 22, npm ci, npm run check, npm test, npm run build ชุด test/agent-job.test.mjs ใช้ mock และทิ้ง state ในหน่วยความจำทุกครั้ง ตรวจ 121 Model API กับ 360 ไฟล์ แบตช์ 220 ไฟล์ การแก้ 70 ไฟล์ใน commit เดียวและการขาดการตอบรับ
2. ดู CI สำหรับ Chromium และ Cloudflare Free สำหรับการ bundle, PostgreSQL 16 และ local workerd ที่รันจริงพร้อม fixture เฉพาะ tests ใน scripts/agent-worker-fixture.mjs รุ่น Production ต้องใช้ cloudflare/full-worker.mjs เท่านั้น
3. ตรวจการเชื่อม Workers Builds กับ main หากใช้การ deploy ด้วยตนเอง ให้ตรวจบัญชีด้วย npx wrangler@4.172.1 whoami จาก checkout ที่ผ่าน CI แล้ว ตรวจ secrets, DATABASE_URL, ADMIN_PASSWORD, SESSION_SECRET, DATA_KEY เดิมและ service image-save ก่อน npx wrangler@4.172.1 deploy --keep-vars ห้ามสร้าง SESSION_SECRET ใหม่ทับของเก่า
4. รัน node scripts/check-coding-release.mjs เพื่อตรวจ API, UI และการป้องกันประวัติแชทของโดเมน Production ที่กำหนด Workflow Observe coding release รายงาน warning หากรุ่นยังไม่ตรง การผ่าน dry-run หรือ workflow เพียงอย่างเดียวไม่ยืนยัน deployment
5. ตรวจด้วยบัญชีแอดมินใน repo ทดสอบและ Provider จำลองก่อนใช้ข้อมูลสำคัญ ปิดแท็บหลังเห็นสถานะเบื้องหลัง เปิดใหม่ ทดสอบพักและทำต่อ ตรวจจำนวน Model API, GitHub API และ logs ของ CodingJob รวมถึง CPU ของ POST /api/chat, PUT /api/chats/:id หยุดรับงานใหม่และรอหรือพักงานที่ค้างก่อน rollback รักษา migration และ binding เดิมไว้
