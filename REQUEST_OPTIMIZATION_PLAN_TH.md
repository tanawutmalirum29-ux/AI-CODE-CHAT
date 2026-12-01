# แผนปรับลด Model API Requests — AI Code Chat v1.27.5

## เป้าหมายหลัก

ลดจำนวน **Model API Requests ต่อหนึ่งงาน** โดยไม่ตั้งเป้าลด Token, ไม่ลดความสามารถ reasoning, ไม่ตัดไฟล์/Context ก่อน Provider ขอ และไม่ข้ามการทดสอบหรือการตรวจสอบที่จำเป็น

ความแตกต่างที่ต้องรักษาให้ชัด:

- **Model API Request**: การส่งคำขอไปยัง Provider หนึ่งรอบ ซึ่งเป็นหน่วยต้นทุนสำคัญเมื่อใช้โมเดลที่คิดค่าบริการต่อ Request
- **Tool Call**: คำสั่งภายในแอป เช่น อ่านไฟล์หรือเขียนไฟล์ โมเดลอาจส่งหลาย Tool Calls กลับมาใน Response เดียวได้
- **Token**: ใช้เป็นข้อมูลวิเคราะห์การใช้ Context และโควตาของ Provider ไม่ใช่เป้าหมายในการลดสำหรับการปรับปรุงชุดนี้

## 1. Baseline จาก Run จริง

แหล่งข้อมูล: `ai-code-chat-history-current-2026-11-17.zip` และ `ai_code_chat_benchmark_v1-v6.zip`

| ตัวชี้วัด | ค่าจาก Run |
|---|---:|
| Model API Requests | 12 |
| Requests สำเร็จ / ล้มเหลว / Retry | 12 / 0 / 0 |
| Tool Calls | 24 |
| ระยะเวลา | 9 นาที 10 วินาที |
| Provider / Model | Kob AI / `minimax-m3.1-flash` |
| Token ที่ Kob AI Dashboard เพิ่ม | ประมาณ 540,000 (ข้อมูลจากผู้ใช้) |

ข้อสรุป: Run นี้ไม่มี Request ที่ล้มเหลวหรือ Retry เลย ปัญหาจึงไม่ใช่ระบบ Retry แต่เป็นจำนวนรอบที่ Agent ขอข้อมูล/ตรวจข้อมูลซ้ำก่อนและหลังแก้ไฟล์

### Tool Calls ที่เกิดขึ้นจริง

| เครื่องมือ | จำนวนครั้ง | ข้อสังเกต |
|---|---:|---|
| `local_write_files` | 5 | มีการเขียนจริงหลายช่วง ไม่ควรตัดทิ้งโดยอัตโนมัติ |
| `local_tree` | 4 | Workspace Overview มีรายการพาธครบแล้ว; หนึ่งครั้งค้น `.agent` ด้วย prefix ที่ไม่ตรงกับ ZIP root จึงได้ผลว่าง |
| `project_versions` | 3 | Active/Latest/Last Exported มีใน Project Context แล้ว; อ่านเต็มซ้ำโดยไม่จำเป็นในงานทั่วไป |
| `local_search` | 3 | ค้น `SAVE`, `require(`, `round2` ทั้งที่เนื้อหาที่เกี่ยวข้องอยู่ใน Preload |
| `local_read_many` | 2 | อ่านไฟล์ 8 ไฟล์ที่แนบเต็มใน Preload อยู่แล้วหนึ่งครั้ง และอ่านไฟล์ที่เพิ่งแก้ซ้ำอีกครั้ง |
| `project_diff` | 2 | การเทียบกับจุดเริ่ม Run ทำได้จาก manifest/hash ภายในแอป; ยังเก็บเครื่องมือนี้ไว้สำหรับเทียบ Snapshot โดยตรง |
| `project_file` | 2 | อ่านไฟล์ทดสอบเก่าจาก Snapshot ซึ่ง baseline manifest สามารถตรวจว่าไฟล์เดิมเปลี่ยนหรือไม่โดยไม่อ่านเนื้อหาซ้ำ |
| `project_chat_history` | 1 | ดัชนีระบุว่าไม่มีแชทอื่นที่เชื่อมกับโปรเจกต์ |
| `project_memory_read` | 1 | Project Memory ถูกแนบใน Context แล้วและรอบนี้ไม่มีข้อมูลความจำ |
| `project_memory_append` | 1 | ถูกใช้กับข้อมูลความคืบหน้าของงาน ทั้งที่ควรแยกจากการจำข้อเท็จจริงระยะยาวตามคำขอผู้ใช้ |

รวมทั้งหมด 24 Tool Calls ตาม Event Log

## 2. วิเคราะห์ระดับ Model API Request

| Request | Tool Calls ที่ตอบกลับ | การประเมิน |
|---:|---|---|
| 1 | `local_read_many` อ่านไฟล์เริ่มต้น 8 ไฟล์ | ซ้ำกับ Preload เมื่อ Coverage ระบุว่าแนบครบ |
| 2 | `local_tree`, `project_versions`, `project_chat_history`, `project_memory_read` | ข้อมูลส่วนใหญ่มีอยู่ใน Context แล้ว และ Chat Index ว่าง |
| 3 | `local_search` 3 คำค้น | คำค้นอยู่ในเนื้อหาที่ Preload แล้ว |
| 4 | `local_write_files` | มีการแก้ไฟล์จริง คงไว้ |
| 5 | `local_write_files`, `local_tree` | Write จำเป็น; Tree ที่ค้น `.agent` ใช้ prefix ไม่ตรงกับโฟลเดอร์รากใน ZIP |
| 6 | `local_tree`, `project_versions`, `local_write_files` | Write จำเป็น; Tree/Versions ซ้ำกับ Overview/Project Context |
| 7 | `project_diff`, `project_versions` | การเทียบกับจุดเริ่ม Run ใช้ Diff อัตโนมัติได้; Version list ไม่จำเป็น เว้นแต่ผู้ใช้ขอรายการ Snapshot |
| 8 | `local_read_many`, `project_file` 2 ครั้ง | อ่านไฟล์ที่เพิ่งเขียนและไฟล์ Test เดิมจาก Snapshot; ใช้ Syntax Check + baseline hash แทนการอ่านซ้ำได้ในงานที่ต้องเพียงยืนยันว่าไฟล์เดิมไม่เปลี่ยน |
| 9 | `local_write_files`, `project_memory_append` | Write จำเป็น; Memory append ไม่จำเป็นสำหรับ Progress ชั่วคราว |
| 10 | `local_write_files` | เป็นการปรับเอกสารรอบสอง อาจเป็น QA correction จึงไม่ถือว่าเสียเปล่าโดยไม่มีหลักฐาน |
| 11 | `project_diff`, `local_tree` | Diff เทียบจุดเริ่มและไฟล์ Tree สรุปได้จาก manifest อัตโนมัติ |
| 12 | ไม่มี Tool Call; สรุปผล | มีโอกาสปิดงานในรอบก่อนด้วย `done=true` เมื่อ QA ครบแล้ว |

ไม่ควรนับ Tool Calls 24 ครั้งเป็น Model API Requests 24 ครั้ง เพราะ Provider ส่งหลาย Tool Calls กลับมาในหนึ่ง Response ได้

## 3. สิ่งที่แก้ใน v1.27.5

### P1 — Preload Coverage ที่ตรวจสอบได้

- `workspace.preloadBundle()` คืนทั้งเนื้อหาที่แนบ, รายชื่อไฟล์ที่แนบ, ไฟล์ที่ไม่แนบ และเหตุผลที่ไม่แนบ
- `WORKSPACE_PRELOAD_COVERAGE` แจ้ง AI โดยตรงว่าไฟล์ใดอยู่ใน Context เต็มแล้ว
- ไฟล์ที่ไม่ได้ preload และอาจเป็น Source ที่อ่านได้ จะทำให้เครื่องมือ Read/Search พร้อมใช้ตั้งแต่ต้น
- ไฟล์ระบบ/Progress, generated artifacts, lock files ที่ไม่เกี่ยวกับงาน และ Binary ไม่ทำให้เข้าใจผิดว่าเนื้อหาเหล่านั้นถูกแนบแล้ว

### P2 — Context-aware Tool Selection

เมื่อ preload ครบและไม่ได้ขออ่าน/ค้นโดยตรง จะไม่ส่งเครื่องมือเหล่านี้ให้โมเดลใน Request แรก:

- `local_tree` — มี Inventory ครบใน Workspace Overview
- `local_read`, `local_read_many` — เนื้อหาไฟล์อยู่ใน Preload แล้ว
- `local_search` — ให้ใช้เมื่อค้นข้อมูลที่ไม่มีอยู่ใน Preload หรือผู้ใช้สั่งค้นโดยตรง

หากมีไฟล์ Source ที่ไม่ได้ preload หรือ Provider ส่ง Context Overflow จริง ระบบเปิดเครื่องมือ Read/Search กลับให้ทันที ไม่ได้ลบความสามารถออกถาวร

### P3 — Project Vault ตามเจตนางาน

- Active, Latest, Last Exported และ Memory แสดงใน Project Context อยู่แล้ว
- Full Snapshot list เปิดเมื่อผู้ใช้ขอรายการ/ประวัติ Snapshot
- `project_file` / `project_diff` / `project_restore_version` เปิดตามคำสั่งอ่าน Snapshot เก่า, เทียบ Snapshot หรือ Restore โดยตรง
- `project_chat_history` เปิดเฉพาะเมื่อมีแชทอื่นที่เชื่อมโยงจริงและผู้ใช้ขออ้างอิง/ทำต่อจากแชทนั้น
- `project_memory_append` เปิดเมื่อผู้ใช้สั่งให้จำข้อเท็จจริงระยะยาว ไม่ใช้กับ Progress/Review ที่เป็นงานชั่วคราว
- หาก Context Overflow แล้ว Project Memory ถูกถอดออก จะเปิด `project_memory_read` เพื่อดึงกลับได้

### P4 — Diff จากจุดเริ่ม Run โดยไม่เรียกโมเดล

- เก็บ manifest/hash ของไฟล์ใน Workspace ก่อนเริ่ม Run
- หลัง `local_write_files` แสดงไฟล์เพิ่ม/แก้/ลบ เทียบกับจุดเริ่มงาน
- แจ้งแยกต่างหากว่าไฟล์ `test/spec` ใดเปลี่ยน เพื่อช่วยตรวจข้อกำหนดห้ามแก้เทสต์เดิม
- ส่งรายงานอีกครั้งใน Event `done` และแสดงในหน้าแชท
- `project_diff` ยังอยู่สำหรับการเปรียบเทียบ Snapshot คนละเวอร์ชัน ไม่ได้ถูกลบออกจากแอป

### P5 — รวมการทำงานและปิดงาน

- รวมการแก้ Source, Tests, Docs และ Progress ที่จำเป็นใน `local_write_files` เดียวเมื่อวางแผนได้ครบ
- ไม่เขียน Progress หลายครั้งในทุกจุดย่อย และไม่บันทึก Progress ซ้ำใน Project Memory
- Tool Result คืน Syntax Check และ Diff Summary อยู่แล้ว จึงไม่อ่านไฟล์ที่เพิ่งเขียนซ้ำโดยไม่มี Error/เหตุผล
- เมื่อไม่มีการรันหรือการแก้ไขที่จำเป็นเหลือ ให้ใช้ `done=true` เพื่อจบโดยไม่เรียกโมเดลเพิ่มเพื่อสรุปงาน
- ไม่บังคับ `done=true` หากยังต้องรันทดสอบ แก้ข้อผิดพลาด หรือทำ QA ต่อ

## 4. สิ่งที่ไม่เปลี่ยน

- ไม่มีเพดานจำนวน Model API Requests, Agent Steps หรือ Retry ที่กำหนดเองเพิ่มเข้ามา
- ไม่ลด Token / Context เพื่อประหยัดต้นทุนเป็นเป้าหมาย
- ไม่ตัดไฟล์ที่มีประโยชน์จาก Preload แบบสุ่ม
- ไม่ข้ามการทดสอบที่ผู้ใช้ร้องขอ
- ไม่รายงานผลทดสอบว่า Pass หากไม่ได้รันจริง
- ไม่ปิดความสามารถ Read/Search/Vault ถาวร; เปิดกลับตาม Coverage, Context Overflow และเจตนางาน
- คงการป้องกัน Secret, Path Traversal และการ Restore ที่ต้องมีคำสั่งชัดเจน

## 5. เป้าหมายการวัดรอบถัดไป

สำหรับงาน benchmark แบบใกล้เคียงเดิม:

| ตัวชี้วัด | Baseline | เป้าหมายทดลอง |
|---|---:|---:|
| Model API Requests | 12 | 7–9 |
| Tool Calls ซ้ำที่อ่านข้อมูลมีอยู่แล้ว | หลายครั้ง | 0 |
| Tool Calls ที่อ่าน Project Memory/History ว่างหรือแนบแล้ว | 2 | 0 |
| การตรวจไฟล์เดิมไม่ให้เปลี่ยน | อ่าน Snapshot ซ้ำ | Diff จาก baseline hash |
| Retry / Failed | 0 / 0 | ต้องคง 0 / 0 เมื่อ Provider ปกติ |
| คุณภาพงาน / Test coverage | ผลงานตาม Run เดิม | ต้องเท่าเดิมหรือดีกว่า |

ตัวเลข 7–9 เป็นเป้าหมายสำหรับการทดลอง ไม่ใช่ผลที่ยืนยันแล้ว เพราะจำนวน Request สุดท้ายขึ้นกับการวางแผนและการตัดสินใจของโมเดล รวมถึงงานที่ต้องแก้หลายรอบจริง

## 6. วิธีทดสอบ A/B

1. ใช้ ZIP Benchmark v6 เดิมและ Prompt เดิมทุกประการ
2. ใช้ Provider, Model ID, reasoning/effort และการตั้งค่า Agent เหมือนกัน
3. รันก่อน/หลังอย่างละอย่างน้อย 2–3 ครั้ง หากต้องการลดผลจากความแตกต่างของคำตอบโมเดล
4. เปรียบเทียบ Model API Requests ไม่ใช่ Tool Calls อย่างเดียว
5. ตรวจว่าไฟล์ที่แก้, Test files ที่ห้ามแก้, Syntax, ผล `npm test` และคุณภาพเอกสารเท่าเดิมหรือดีขึ้น
6. บันทึก Token จาก Kob AI Dashboard แยกจาก Requests; Token ไม่ใช่เป้าหมายการ optimize รอบนี้
7. ถ้า Request ลดลงแต่คุณภาพลดลง/ข้าม Test ให้ถือว่าไม่ผ่านและย้อนเฉพาะการเปลี่ยนแปลงที่ทำให้คุณภาพเสีย

## 7. ขอบเขตการยืนยันใน v1.27.5

- ยืนยันด้วย Unit Tests ของ Tool Selection, Preload Coverage, Context Overflow fallback และ Manifest Diff
- ยืนยัน JavaScript/Inline Script Syntax QA
- ยังต้องรัน A/B กับ Kob AI บน Deployment จริงเพื่อวัดจำนวน Model API Requests ที่ลดลงจริง
- จำนวน Request ที่แสดงในหน้าแอปเป็นจำนวนครั้งที่ Runtime ส่ง HTTP Model Request ผ่าน Provider adapter; ไม่ใช่ข้อมูลยอดบิลจาก Kob AI Dashboard


## 8. ผลตรวจสอบโค้ด v1.27.5 ในสภาพแวดล้อมนี้

- Unit Tests: 83 รายการ, ผ่าน 82, ล้มเหลว 0, ข้าม 1 (การทดสอบ PID namespace ถูกปิดโดย Host)
- Static Syntax QA: ผ่าน JavaScript/MJS/CJS 31 ไฟล์, Inline Script 1 ชุด และ `package.json`
- เพิ่มกรณีทดสอบว่าเมื่อคำสั่งเกี่ยวกับ Dependencies ระบบยังเปิดทางอ่าน lockfile เช่น `package-lock.json` แบบ on-demand ไม่ซ่อนไว้เพียงเพราะไฟล์นี้ไม่ถูก preload ในงานทั่วไป
- เพิ่มการตรวจ Intent ภาษาไทย เช่น “ขอดู Snapshot ทั้งหมด” เพื่อให้เปิดเครื่องมือรายการเวอร์ชันตรงเจตนาผู้ใช้
- `npm run build` ยังไม่ได้ยืนยัน: สคริปต์หยุดเพราะ Working Copy ไม่มี `node_modules`; คำสั่ง Unit Tests และ Syntax QA ทำงานสำเร็จโดยไม่ต้องติดตั้ง Dependencies ของ Server
- ยังไม่ได้ส่งคำขอไป Kob AI จากสภาพแวดล้อมนี้ จึงยังไม่มีผล A/B ของจำนวน Model API Requests หลังปรับ ต้องวัดจาก Deployment จริงด้วย Benchmark v6 เดิม
