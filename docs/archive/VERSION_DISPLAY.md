# Runtime version display

## 1.63.3 · อัปเดต libc++ พร้อม Node.js ใน Termux และทดสอบ SQLite ก่อนเริ่มติดตั้ง

## 1.63.2 · จับคู่ Termux กับ Named Tunnel ผ่าน Workers VPC สำหรับเจ้าของเว็บเดิม

## 1.63.1 · แก้การตรวจ GitHub Release ผ่านลิงก์ current หลังติดตั้งใน Termux

## 1.63.0 · Android Self-hosted

เพิ่ม Gateway, คิว GitHub Agent แบบ SQLite บน Node, ตัวติดตั้ง Termux และหน้าแอดมินสำหรับเซิร์ฟเวอร์ส่วนตัว Cloudflare ใช้ระบบเดิมจนกว่าจะตั้ง SELF_HOSTED_ORIGIN ดู [คู่มือ](../deployment/android-self-hosted-th.md)

## v1.61.1 — แชทภาพ Qwen3.5 27B

เวอร์ชันเว็บ `1.61.1` แสดงชื่อรุ่นใหม่ในสถานะติดตั้ง อัปเกรดโมเดลบน Pod ด้วยคำสั่งชุด `vl` หรือ `combo` แล้วจับคู่ใหม่

## v1.61.0 — นักพัฒนา AI

เวอร์ชันของแพ็กเกจและหน้า AI Code Chat เป็น `1.61.0` ตรวจเวอร์ชันเว็บที่กำลังใช้งานผ่าน `/api/meta/version` ตรวจ Worker ผ่านสถานะ Pod ที่ `/admin/developer`

## v1.60.0 — เลือกพอร์ต HTTP บน Runpod

`package.json`, lockfile และ UI meta `app-version` ใช้ `1.60.0` ตรงกัน รุ่นนี้ตรวจพอร์ต HTTP ก่อนโหลดโมเดลและส่งพอร์ตที่เลือกไปกับ QR ตรวจ `/api/meta/version` หลัง Deploy เพื่อยืนยันว่า process ที่ให้บริการเป็นรุ่นใหม่จริง การ Merge repository เพียงอย่างเดียวไม่ยืนยันว่าเว็บหรือ Pod ถูก Deploy แล้ว

## กลไกแสดงเวอร์ชัน (เริ่ม v1.27.14)

ป้ายเวอร์ชันในแถบด้านซ้ายไม่ได้แสดงเลขที่เขียนไว้บนปุ่มอย่างเดียว แต่เปรียบเทียบเวอร์ชันของไฟล์ UI กับเวอร์ชันที่ Server กำลังรันจริง

- `package.json`: แหล่งเวอร์ชันของ Server
- `public/index.html` meta `app-version`: เวอร์ชันของ UI ที่ถูก Build/Deploy
- `GET /api/meta/version`: ส่งเวอร์ชันจาก Server แบบ `no-store` เพื่อหลีกเลี่ยง Cache
- สีปกติ: UI และ Server ตรงกัน
- สีเหลือง: เวอร์ชัน UI และ Server ไม่ตรงกัน
- สีแดง: ตรวจเวอร์ชัน Server ไม่สำเร็จ
- คลิกป้ายเวอร์ชัน: เรียก endpoint ใหม่ทันที
- Tooltip: แสดง UI version, Server version, Build ID และเวลาเริ่มทำงานของ Server

## การตั้ง Build ID (ไม่บังคับ)

ตั้ง Environment Variable `APP_BUILD_ID` ในระบบ Deploy เช่น Git commit SHA เพื่อระบุ Build ได้ชัดเจนยิ่งขึ้น แสดงเพียง 12 ตัวอักษรแรกและกรองอักขระที่ไม่อยู่ใน `[A-Za-z0-9._-]`

หากไม่ได้ตั้ง Build ID ป้ายยังแสดงเลขเวอร์ชันและเวลาเริ่มทำงานของ Server ได้ตามปกติ


## v1.27.9 — Resume continuity
แสดงเวอร์ชัน 1.27.9 พร้อมระบบ Resume งานที่หยุดกลางคัน โดยเก็บ Run lineage และโหมดเดิม


## v1.27.10 — Resume regression hardening
ป้องกันปุ่ม Resume เก่าค้างหลังเริ่มงานใหม่ และเพิ่ม regression tests สำหรับการส่งโหมด/โปรเจกต์เดิมกลับไปยัง API


## v1.27.11 — Composer mode switch

โหมด Agent/แชทธรรมดาย้ายจาก Sidebar มายัง Composer เพื่อให้เห็นก่อนส่งข้อความและไม่หายเมื่อสร้างแชทใหม่ โดยเก็บค่าใน Server Settings พร้อม LocalStorage fallback


## v1.27.12 — Whole-request batch execution

- Treats all subtasks in one user message as one delivery unit.
- Instructs the Agent to plan every requirement before writing and combine every changed path into one `local_write_files` call.
- Uses one grouped `local_read_many` call if any required files are missing from preload.
- Allows successful `then_run` (explicit workspace `exit code 0`) to auto-finish in the same Model API Request; failures continue to the model for repair.
- Does not claim a fixed one-request guarantee; extra requests remain necessary when missing information or failed verification requires another decision.


## v1.27.14 — Live AI Activity

หน้าแชทแสดง Timeline จากเหตุการณ์ Run/Stream/Tool ที่เกิดขึ้นจริง พร้อมระยะเวลา, Model API Request, Tool Calls และเวลาที่ไม่มีข้อมูลใหม่จาก Provider; งานซับซ้อนแสดงแผนระดับสูง 2–6 ขั้นตอนใน Stream รอบเดิมโดยไม่เปิดเผย Chain of Thought และไม่ส่ง Model API Request เพิ่ม; Provider stream error จะแสดงเหตุผลและเปิดทาง Resume โดยไม่ Retry แบบเสี่ยงคิดค่าใช้จ่ายซ้ำ


## v1.27.14 — Terminal Stream Failure Recovery

- Browser ปิด Run เมื่อได้รับ Provider Request failure ที่ไม่สามารถ Retry ได้ แม้ NDJSON heartbeat/socket จะยังเปิดอยู่
- Reopen chat กู้ Run ที่มี terminal API error ให้เป็น failed แทน running
- Heartbeat ของ Server ถูกระบุแยกจากข้อมูลที่ Provider ส่งจริง

## v1.27.15 — Plan display and truthful activity states

- Plan steps are displayed as a separate list in AI Activity and removed from the ordinary chat transcript after recognition.
- Plans are explicitly distinguished from actual tool progress.
- A Local Agent run completed with zero Tool Calls is marked as no tool action.

## v1.27.16 — Sidebar scrolling and chat copy

- UI meta version and package/server version are both `1.27.16`.
- The left sidebar permits vertical scrolling only; horizontal overflow is clipped and long content wraps.
- User prompts and assistant responses have copy buttons in current and restored chat views. Copy actions use the exact message text, excluding visual controls and activity/tool panels.
- Clipboard API is used when available in a secure context, with a textarea/`execCommand('copy')` fallback for supported mobile browsers.
- No additional Model API Request is introduced.


## v1.27.17 — Run safety and recovery

- Model API attempts whose terminal outcome is lost are reported separately as `unknown`; failed, cancelled and unknown are no longer conflated.
- Chat usage summaries and History ZIP/CSV exports preserve the unknown count and its event reason/outcome.
- Project Lock uses a bounded 2-minute default renewable lease and aborts before the next write-capable Tool if ownership cannot be verified.
- Resume sources are claimed atomically in PostgreSQL or the single-instance file store. A renewable 2-minute provisional lease recovers from a server crash before the first API attempt; the claim is finalized immediately before the first Model API attempt, after which the source cannot be resumed again. The UI marks the source consumed only after server confirmation.
- The file-store deployment remains single-instance only; multi-instance deployments require PostgreSQL for shared atomic locks/claims.
- No additional Model API Request is used for diagnostics; `local_run` remains disabled by default.

- Ambiguous `fetch failed`/`Load failed`/socket reset/timeout, in-flight cancel, and incomplete streams are `unknown` and are not automatically replayed; explicit transient HTTP error responses before stream retain the existing retry policy.


## v1.27.18 — Provider Stream Safety

Provider payload idle warnings (90 s), upstream idle termination (8 min), provider-specific terminal-event validation, bounded Project Lock renewal retries, structured retry gating, and 30-second server-saved Run checkpoints. The checkpoint is recovery metadata only; no background worker was added.

## v1.27.19 — Complete Chat Archive

- `history` เป็นแหล่งหลักของข้อความใน Markdown; `view` เป็นรายละเอียดเสริมและไม่ทำให้ข้อความใน history หาย
- ส่งออก Event ทุกตัวที่ถูกบันทึกไว้ พร้อม Checkpoint และ partial output; ข้อความ Event มีขอบเขตต่อฟิลด์ตาม Server
- เก็บ metadata ของภาพแนบโดยไม่เก็บ Base64 ลงฐานข้อมูล; ไฟล์ภาพจริงจะมีใน ZIP เมื่อ payload ต้นฉบับยังมีอยู่
- เพิ่ม Manifest พร้อม counts, byte size และ CRC32 สำหรับตรวจความครบถ้วนของไฟล์ ZIP
- ไม่มีการเพิ่ม Model API Request

## v1.32.0 — RunPod security audit (เฟส 5)
อัปเดตเวอร์ชันเป็น 1.32.0 หลังตรวจ Security ชุด RunPod: แก้ให้ start.sh ส่ง IMAGE_API_KEY/CODING_API_KEY ผ่าน environment ของ process เท่านั้น ไม่ผ่าน argv (ป้องกันการเห็น Key ผ่าน ps และ /proc/PID/cmdline)


## v1.33.0 — Diagnostics Export (เฟส 7)
เพิ่มแผงวินิจฉัยระบบในหน้าตั้งค่า, รายงาน Markdown/JSON, Browser/Server error ring buffers, RunPod Bridge/Gateway Diagnostics ที่ใช้ Bearer, provider probes แบบจำกัดเวลา, self-test แบบผู้ใช้กดเอง และ allow-list/redaction ก่อนส่งออก โดยไม่รวมเนื้อหาแชต/โค้ด/พิกเซลภาพ และมีตัวเลือกเปิดเฉพาะ Studio prompts หรือ metadata ของไฟล์อ้างอิง

## v1.33.1 — แก้บั๊กจากการตรวจเฟส 7
แก้ log tail ของ RunPod ที่ถูกตัดเหลือส่วนเก่าสุด 2400 ตัวอักษร (ตอนนี้เก็บส่วนใหม่สุดสูงสุด 12000), แก้ regex ของ redactor ที่ backtrack แบบทวีคูณ (ReDoS) และเปลี่ยนรายการ Secret ของรายงานให้สะสมข้ามคำขอแทนการเขียนทับ

## v1.34.0 — รีโนเวท UI/UX แถบด้านข้าง
จัดแถบด้านข้างเป็นหมวดพับได้ (แชท · โปรเจกต์ ZIP · AI Provider · คำสั่งระบบ) จำสถานะเปิด/ปิดของแต่ละหมวดไว้ในเบราว์เซอร์ และแสดงสรุปสั้นๆ ที่หัวหมวด (ชื่อแชท โปรเจกต์ โมเดล) ย้ายการส่งออก/สถิติ/Snapshot/ตั้งค่า Provider ขั้นสูงไปซ่อนในหมวดย่อย เพิ่มปุ่ม "แชทใหม่" และ "Studio" ด้านบน ซ่อนปุ่มแชทใหม่ซ้ำในช่องพิมพ์ ย่อปุ่ม Studio บนมือถือเป็นไอคอน และกดปุ่มเมนูเพื่อยุบ/ขยายแถบด้านข้างบนเดสก์ท็อปได้ ไม่เปลี่ยน ID หรือการทำงานเดิม


## v1.35.0 — Model-Controlled Agent & Stream Recovery

- เปิดเผยเครื่องมือ Agent ทั้งหมดที่ Environment อนุญาตให้โมเดลทุกครั้ง ไม่ซ่อนตาม heuristic ของข้อความหรือ preload
- ยกเลิกนโยบายบังคับรวมงานเป็น batch เดียวและบังคับใช้ workflow/จำนวนครั้งของ Tool
- ไม่สลับ Tool Calling ไปเป็น File-Block Mode โดยอัตโนมัติ; โมเดลเป็นผู้เลือกการเรียกเครื่องมือเอง
- เมื่อ Provider Stream ขาดหลังส่งข้อความบางส่วน ให้เก็บส่วนที่รับจริงแล้วสร้างรอบต่อเนื่อง; เมื่อ Provider ส่ง transient HTTP/SSE status ชัดเจน ให้ Retry ต่อโดยไม่มีเพดานจำนวนครั้งภายใน Agent
- แก้ Tool summary ให้ทนต่อ argument nested ที่ผิดชนิด เช่น `files` ไม่ใช่ array; ส่ง error กลับให้โมเดลแทน Agent crash
- คง path/secret guard, Project Lock, Snapshot, syntax checks และการปิด shell execution ตามค่าเริ่มต้นไว้

## v1.38.0 — Post-write code review (static)

ผลตรวจหลังเขียนไฟล์ (`[ตรวจ syntax อัตโนมัติ ...]`) ยังมีรูปแบบหัวข้อเดิมที่ UI อ่าน (ปิดด้วย `]` ตัวแรก) แต่เพิ่มข้อความท้ายหัวข้อว่าเป็นการวิเคราะห์โค้ดเท่านั้น และเพิ่มบรรทัด `✗` / `⚠` จากตัววิเคราะห์ใหม่ รายละเอียดดู README หัวข้อ v1.38.0

## v1.37.0 — Chat Display: Claude-style Work Stream

- ข้อความ AI แสดงเป็น Markdown จริง: หัวข้อ, รายการ, ตาราง, quote, ลิงก์, ตัวหนา/เอียง
- โค้ดบล็อกมี syntax highlight (JS/TS/JSON/Python/Shell/CSS/HTML/SQL/Diff), เลขบรรทัด, ชื่อไฟล์/ภาษา, จำนวนบรรทัด, ย่อโค้ดยาวเกิน 40 บรรทัดพร้อมปุ่มขยาย; บล็อก `<<<FILE>>>`/`<<<EDIT>>>` แสดงเป็นการ์ดไฟล์
- Tool Call แสดงเป็นแถวกะทัดรัด (ไอคอน · คำอธิบายภาษาไทย · เป้าหมาย · เวลาที่ใช้ · สถานะ/spinner) แตะเพื่อดูคำสั่ง ผลลัพธ์ และ Diff; รวม Tool ที่เรียกต่อเนื่องเป็นกลุ่มพร้อมสรุป (ตรวจสอบ/แก้ไข/รัน)
- Diff ต่อไฟล์มีเลขบรรทัดเก่า/ใหม่และไฮไลต์โค้ด; ไฟล์แรกเปิดอัตโนมัติ
- สถานะเปิด/ปิดของแต่ละส่วนคงอยู่ระหว่างสตรีม (ไม่เด้งปิดเมื่อ repaint); AI Activity ย่อเหลือสรุปเมื่อจบงาน และมีเส้น timeline
- โค้ดใหม่อยู่ใน `public/chat-render-utils.mjs` (ฟังก์ชัน pure ไม่แตะ DOM) พร้อมเทสต์ `test/chat-render-utils.test.mjs`
- ไม่เปลี่ยน Server/API/รูปแบบข้อมูลที่บันทึก; ประวัติแชทเดิมแสดงด้วยหน้าตาใหม่ได้ทันที

## v1.36.0 — Live Agent Steps & Code Diff

- ปรับ Tool cards ให้แสดงชื่อเครื่องมือ ลำดับการเรียก และสรุป Input ที่ปลอดภัยสำหรับการแสดงผล โดยไม่ส่งเนื้อหาไฟล์/secret ซ้ำในรายละเอียด UI
- เพิ่ม Diff ที่คำนวณจากไบต์ไฟล์ก่อนและหลังการเขียนจริง: แยกไฟล์เพิ่ม/แก้/ลบ พร้อมบรรทัด `+` และ `−` และจำนวนบรรทัดที่เปลี่ยน
- แสดงผล Tool, ผลลัพธ์, การเปลี่ยนแปลงไฟล์ และเหตุการณ์ตามเวลาที่เกิดขึ้นจริง พร้อมเก็บรายละเอียด Diff ในประวัติแชท
- Timeline ไม่ตัดรายการเหลือเพียง 12/40 เหตุการณ์; แสดงรายการครบในพื้นที่เลื่อน
- เพิ่มสถานะ Retry เมื่อ Provider รายงานข้อผิดพลาดชั่วคราว และคงการแยกแผนที่โมเดลบอกออกจาก Tool Event จริง
- ไม่แสดง Hidden Chain of Thought; แสดงเฉพาะสถานะ/แผนสาธารณะ, Tool Calls, ผลลัพธ์ และไฟล์ที่เปลี่ยนจริง
- Diff สำหรับไฟล์ไบนารีจะแสดง metadata แทนการตีความเป็นข้อความ; การบล็อก path/secret และ Project Lock ยังคงเดิม
