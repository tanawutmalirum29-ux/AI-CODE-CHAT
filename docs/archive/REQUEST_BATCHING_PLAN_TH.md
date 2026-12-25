# แผนลด Model API Requests แบบรวมทุกงานในคำสั่งเดียว — v1.27.12

## หลักฐานจาก Benchmark v7

Run ID: `mwkyeqfcxsij`  
Provider: Kob AI (OpenAI-compatible)  
Model: `minimax-m3.1-flash`  
ระยะเวลา: 2026-11-18 00:16:02–00:20:56 เวลาไทย  
สถานะ: completed

- Model API Requests: **6** (สำเร็จ 6, ล้มเหลว 0, Retry 0)
- Tool Calls: **6**
- แต่ละ Model API Response จบด้วย `local_write_files` 1 ครั้ง
- มีการเขียน Snapshot เพิ่มเป็น v2–v7 รวม 6 จุดบันทึก
- งานย่อย 1–6 ถูกทำใน Run เดียว แต่แยกเขียนทีละงานแทนที่จะรวมไฟล์ทั้งหมดเป็น batch เดียว

เวลาแต่ละ Request (วัดจาก event `api_request_started` ถึง `api_request_completed`):
| Request | วินาที | ผล |
|---:|---:|---|
| 1 | 172.260 | เขียน `src/cart.js` |
| 2 | 12.791 | เขียน Source/Coupon/Docs |
| 3 | 10.914 | เพิ่ม Boundary Tests |
| 4 | 20.195 | สร้าง Performance Report |
| 5 | 39.594 | เพิ่ม WELCOME20, Tests, Docs, Progress |
| 6 | 35.835 | สร้าง Review/Progress |

สรุป: ปัญหาหลักที่ยังเหลือคือ Agent ทำหนึ่งชุดงานหลายข้อแบบลำดับทีละขั้น แต่เรียก Model API ใหม่หลังแต่ละ write แม้จะวางแผนไฟล์ทั้งชุดได้ตั้งแต่ต้น

## สิ่งที่แก้ใน v1.27.12

1. เพิ่ม `BATCH_EXECUTION_NOTE` เป็นนโยบายกลางที่ทดสอบได้
2. กำหนดให้ทั้งข้อความของผู้ใช้เป็นหนึ่ง Delivery Unit ไม่ใช่หนึ่ง API Request ต่อข้อ
3. ให้ Agent วาง Acceptance Criteria, Dependencies, ไฟล์, Invariants และ Verification ทั้งหมดก่อน Tool Call แรก
4. รวมไฟล์ที่ต้องแก้ทั้งหมดใน `files[]` ของ `local_write_files` ครั้งเดียว และรวม edits ของ path เดียวกัน
5. หากต้องอ่านไฟล์ตกหล่น ให้รวมทุก path ใน `local_read_many` เดียว
6. ห้ามแยก Snapshot/Progress/Review/Memory ตามแต่ละข้อ หากไม่จำเป็น
7. ปรับ `local_write_files` Tool Description ให้เน้น Batch ระดับคำสั่งผู้ใช้
8. ปรับ `canAutoFinish` ให้รับ `then_run` เมื่อมีผล `exit code 0` ชัดเจนและไม่มีสัญญาณทดสอบล้มเหลว จึงไม่ต้องเรียกโมเดลเพิ่มเพียงเพื่อสรุป
9. หากทดสอบล้มเหลว/ไม่พบ exit code/รันไม่ได้ จะไม่ Auto-Finish และให้โมเดลตรวจแก้ต่อ
10. เพิ่ม Regression Tests สำหรับนโยบาย Batch และผล then_run ทั้งผ่าน/ล้มเหลว/ไม่มีสถานะ

## การใช้ Multi Tool Calls

MiniMax M3.1 Flash อาจส่ง `tool_calls` หลายรายการในหนึ่ง Model Response ได้ แต่พารามิเตอร์ `parallel_tool_calls` ไม่ใช่ตัวควบคุมที่เชื่อถือได้สำหรับรุ่นนี้ Runtime ต้องประมวลผลทุก Tool Call ที่ได้รับและจับคู่ผลกลับตาม ID ให้ถูกต้อง

อย่างไรก็ตาม การแก้ไฟล์ของโปรเจกต์ควรเลือก **หนึ่ง `local_write_files` ที่มีหลาย entries** มากกว่าหลาย Write Tool Calls เพราะจะรวม Diff/Snapshot และลดโอกาสที่ไฟล์เดียวกันถูกเขียนทับหลายครั้ง

## เป้าหมายและข้อจำกัด

- เป้าหมายทดลองรอบเดียวกัน: จาก 6 Requests เหลือ 1–3 Requests หาก Preload ครบและการตรวจทั้งหมดผ่านในครั้งแรก
- ไม่รับประกัน 1 Request สำหรับทุกงาน: หากต้องอ่านไฟล์ที่ไม่อยู่ใน Context, รันทดสอบแล้วล้ม, พบ Syntax Error หรือจำเป็นต้องขอคำยืนยันสำหรับการทำลายข้อมูล จะต้องมี Request เพิ่ม
- ไม่ลด reasoning, ไม่ลด Context ล่วงหน้า, ไม่ลด test coverage, ไม่ปิด QA
- เมื่อ `LOCAL_RUN_ENABLED=0` จะไม่รันคำสั่งและต้องรายงานว่า test/build ยังไม่ได้รันจริง
- การนับ Request ให้นับ HTTP Model Requests ที่ส่งถึง Provider; Tool Calls และ Snapshot ไม่ใช่ Model API Requests

## การยืนยันผลที่ต้องทำบน Deployment จริง

ใช้ Benchmark v7 ZIP และคำสั่งเดิม, Provider เดิม, Model เดิม และ Model settings เดิม เปรียบเทียบ:
- Model API Requests
- Tool Calls
- Snapshots ที่สร้าง
- เวลาโดยรวม
- จำนวนไฟล์ที่แก้และความถูกต้อง
- `npm test` / `npm run check` / `npm run build` เฉพาะที่เปิดรันได้จริง

ถือว่าผ่านเมื่อ Request ลดลงและคุณภาพไม่ลดลง; ถ้าลด Request แต่ละเทสต์หายหรือข้ามการตรวจ ให้ถือว่าล้มเหลว
