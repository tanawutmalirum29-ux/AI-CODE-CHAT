# ตำแหน่ง Root สำหรับ Deploy

โปรเจกต์นี้ต้องถูก Deploy จาก Repository Root เดิม ซึ่งมีไฟล์และโฟลเดอร์เหล่านี้:

- `package.json`
- `amplify.yml`
- `Procfile`
- `server.js`
- `src/` (Backend Modules)
- `public/index.html`
- `.platform/hooks/predeploy/01-prepare-storage.sh`

ห้ามแตก ZIP แล้วปล่อยให้ไฟล์ทั้งหมดอยู่ใน `ai-code-chat/` อีกชั้นหนึ่ง

## ตรวจสอบก่อน Deploy

1. เปิด Root ของ Repository แล้วต้องเห็น `package.json` และ `amplify.yml` ทันที
2. รัน `npm test`
3. รัน `npm run check`
4. ตรวจว่า Amplify App Root Directory ตั้งเป็น `/` หรือเว้นว่างให้ใช้ Repository Root (ไม่ใช่ `/ai-code-chat`)
5. หลังการ Deploy ที่ได้รับอนุญาต ให้ตรวจ UI/Server ว่าตรงกับรุ่นใน `package.json` ของ commit ที่เผยแพร่

ถ้าต้องการใช้โฟลเดอร์ย่อยเป็น App Root จริง ต้องตั้งค่า App Root Directory และ monorepo configuration ให้ตรงกันทั้งระบบ ไม่ใช่ย้ายไฟล์เพียงด้านเดียว


ส่วนถัดไปเป็นประวัติขั้นตอนและข้อกำหนดสำหรับรุ่นเก่า ไม่ใช่ข้อกำหนดการ deploy รุ่นปัจจุบัน

## v1.27.11

- ตัวเลือก AI Agent / แชทธรรมดาย้ายมาอยู่ Composer ข้างปุ่มแนบไฟล์บริบทและแชทใหม่
- ค่าโหมดคงอยู่เมื่อสร้างแชทใหม่ และคืนค่าเดิมเมื่อ Resume


## v1.27.12

- Agent now treats all subtasks from one user command as one batch and aims for one consolidated `local_write_files` call.
- Successful `then_run` with explicit exit code 0 can finish without a summary-only API request; failed verification returns to the model for repair.


## v1.27.14 — Live AI Activity และการกู้คืนเมื่อ Provider Stream ผิดพลาด

- เพิ่ม Timeline จากเหตุการณ์จริงของ Run, Model API Stream และ Tool Calls โดยไม่เรียก Model API เพิ่ม; งานซับซ้อนแสดงแผนระดับสูง 2–6 ขั้นตอนจากคำตอบ Stream รอบเดิม โดยไม่เปิดเผย Chain of Thought
- แสดงเวลาทำงาน จำนวน Request/Tool Calls และเวลาที่ไม่มีข้อมูลใหม่จากโมเดล โดยแยกสัญญาณ Stream ออกจาก heartbeat ของเซิร์ฟเวอร์
- บันทึกขั้นตอนที่ตรวจพบลงประวัติ Run และแสดงย้อนหลังในแชท
- เมื่อ Provider ส่ง `Service temporarily unavailable` ระหว่าง Stream หลังรับคำขอแล้ว จะอธิบายว่าไม่ Retry อัตโนมัติเพื่อเลี่ยง Request/ค่าใช้จ่ายซ้ำ และแสดงปุ่ม Resume สำหรับงานที่ล้มเหลว
- สลับไปแท็บเบราว์เซอร์อื่นได้ตราบใดที่ไม่ปิดหรือรีโหลดแท็บ AI Code Chat; การสลับแชทภายในแอปยังถูกปิดระหว่าง Run เพื่อป้องกัน State ปะปน
- `local_run` ยังคงปิดตามการตั้งค่าเดิม


## v1.27.14 — Stream Failure State Fix

- ปิด Run ในหน้าเว็บทันทีเมื่อได้รับ non-retryable Request failure; ไม่มีการส่ง Model API Request เพิ่ม
- กู้สถานะ `running` ที่มี terminal API error ใน History เป็น `failed`
- แสดงความหมาย Server Heartbeat แยกจาก Provider stream data

## v1.27.15 — Plan display correctness

- UI separates a recognized public plan from ordinary assistant text and renders its 2–6 steps inside AI Activity.
- Planned steps are labeled as a plan, not completed work. Real inspection/edit/verification remains driven only by actual tool events.
- Local Agent completion with zero Tool Calls is visibly reported as “no tool action”, not as completed project work.
- No additional Model API Request is introduced.

## v1.27.16 — Sidebar scroll and chat copy

- แถบด้านซ้ายเลื่อนขึ้น/ลงได้เท่านั้น ไม่เกิด horizontal scrolling; เนื้อหายาวตัดบรรทัดภายใน Sidebar
- มีปุ่มคัดลอกทั้งข้อความผู้ใช้และคำตอบ AI รวมถึงแชทที่เปิดจากประวัติ
- คัดลอกข้อความจริงของแต่ละ message โดยไม่รวม Activity/Tool UI และปุ่มควบคุม
- ไม่เพิ่ม Model API Request; ไม่เปลี่ยน Agent batching หรือ Resume
- ตรวจหลัง Deploy โดยดู UI/Server version เป็น `1.27.16` และลองคัดลอกข้อความบน Safari iPad/iPhone


## v1.27.17 — Run Safety, Request Accounting และ Lock Recovery

- แยกคำขอที่ส่งแล้วแต่ไม่มีผลลัพธ์สุดท้ายเป็น `ไม่ทราบผล (unknown)` แทนการนับเป็นล้มเหลวหรือยกเลิกโดยเดา พร้อมเก็บค่านี้ในสถิติแชทและ History Export (JSON/CSV/Markdown)
- Project Lock ใช้ Lease เริ่มต้น 2 นาที ต่ออายุประมาณทุก 30 วินาที; หากตรวจยืนยันเจ้าของ Lock ไม่ได้ ระบบหยุดก่อนเรียก Tool ที่เขียนไฟล์ครั้งถัดไป
- Resume ใช้ Atomic Claim ใน PostgreSQL หรือ File Store แบบ Single Instance; Claim ช่วงเตรียมงานเป็น Lease 2 นาทีที่ต่ออายุได้และหมดอายุเองเมื่อ Server Crash ก่อน Request แรก ส่วนก่อนส่ง Model API Request แรกจะ Finalize Claim แบบถาวร; UI จะถือว่า Run ต้นทางถูก Resume แล้วเมื่อ Server ยืนยันเท่านั้น
- File Store รองรับเพียง App Instance เดียว; หาก Deploy หลาย Instance ต้องใช้ PostgreSQL เพื่อแชร์ Lock/Resume Claim อย่าง Atomic
- ไม่เพิ่ม Model API Request เพื่อเก็บ Telemetry และ `local_run` ยังคงปิดเป็นค่าเริ่มต้น

หลัง Deploy ตรวจป้ายเวอร์ชัน UI/Server เป็น `1.27.17` แล้วทดสอบ Load failed, Stream incomplete, Resume ซ้ำจากสองแท็บ และการหมดอายุของ Project Lock บน Environment จริงก่อนใช้งานต่อ
- `fetch failed`, `Load failed`, socket reset/timeout, การยกเลิกระหว่าง Request และ Stream ที่ไม่มี terminal event จะถูกนับเป็น `unknown` เมื่อผลการรับคำขอ/คิดค่าใช้จ่ายไม่แน่ชัด และไม่ส่งซ้ำอัตโนมัติ; HTTP 429/503 ที่ Provider ตอบปฏิเสธชัดเจนก่อน Stream ยังใช้ Retry policy เดิมได้


### v1.27.18

Deploy the complete ZIP at the application root. Optional stream controls: `PROVIDER_STREAM_WARNING_MS` (default 90000) and `PROVIDER_STREAM_IDLE_TIMEOUT_MS` (default 480000; must exceed the warning). The server does not replay ambiguous accepted/streamed requests. Run checkpoint metadata is saved by the existing chat persistence path; this is not a detached/background job system.

### v1.27.19 — Complete Chat Archive

- Deploy ZIP ทั้งชุดจาก Root เดิม โดยให้ `package.json`, `server.js`, `history-export.mjs` และ `public/index.html` อยู่ระดับ Root ตามเดิม
- หลัง Deploy ตรวจ UI/Server version เป็น `1.27.19`
- ทดลอง Export แชทปัจจุบันและทั้งหมด แล้วตรวจ `manifest.json` ว่าจำนวน chats/messages/view items/runs/events ตรงกับข้อมูลที่คาด และไฟล์ใน ZIP มี byte size/CRC32 ตรง
- ข้อจำกัดภาพ: v1.27.19 เก็บ metadata (ชื่อ/MIME/ขนาด) แต่ไม่เก็บ Base64 payload; แชทที่บันทึกด้วยเวอร์ชันก่อนหน้าอาจถูกลบ `images[]` ทั้งชุด (รวม metadata) และกู้คืนไม่ได้
- Run tests และ Static Syntax QA ผ่านในสภาพแวดล้อมพัฒนา; ยังไม่ได้ทดสอบ Provider, PostgreSQL, หรือ Deploy จริงใน Environment ของผู้ใช้
