> เอกสารนี้บันทึกการออกรุ่นก่อนหน้า สำหรับวิธีติดตั้งปัจจุบันดู [Image Vault และปุ่มล็อกด่วน](../studio/IMAGE_VAULT_INTEGRATION_TH.md)

# AI-CODE-CHAT v1.55.8 — Image Vault

ฐานซอร์ส: `AI-CODE-CHAT-v1_55_7-http413-fix.zip` (ไฟล์ที่แนบจริง) ไม่ใช่ v1.55.6 จึงคงการแก้ HTTP 413 และ deployment config ของ v1.55.7 ไว้

## วิธีเปิดใช้บน AWS Elastic Beanstalk

1. เลือก Environment ที่ใช้งาน AI-CODE-CHAT บน Node.js 22 ขึ้นไป ไปที่ Configuration → Updates, monitoring, and logging (หรือ Software ตามหน้าคอนโซล) → Environment properties.
2. ตั้ง `IMAGE_VAULT_URL=https://image-save.tanawutmalirum29.workers.dev` และ `IMAGE_VAULT_TOKEN` เป็นค่าเดียวกับ secret `VAULT_SERVICE_TOKEN` ของ Worker (ไม่ใช่รหัสผ่านดูแกลเลอรี) จัดเก็บผ่าน environment/secrets ของ AWS เท่านั้น ห้ามใส่ใน ZIP หรือ JavaScript ฝั่งเบราว์เซอร์
3. Upload and deploy ZIP v1.55.8 ที่ระดับ Application version ตามปกติ ตรวจ `/api/meta/version` ให้เป็น 1.55.8
4. เข้าสู่ระบบแอดมิน → `/admin/studio` → เลือกไฟล์อ้างอิงหรือภาพใบหน้า/เป้าหมาย → รออัปโหลด → กด “เก็บบนคลาวด์” หรือกดปุ่มข้างผลลัพธ์แต่ละภาพ หลังสำเร็จภาพเดิมยังใช้งานใน Studio ได้ตามอายุและกฎจัดเก็บเดิม
5. เปิด Image Vault เข้าสู่ระบบด้วยรหัสผ่าน viewer แล้วตรวจแกลเลอรี หาก `VAULT_DEFAULT_LOGIN` ตั้งเองต้องตรงกับ `shared` (ค่าเริ่มต้นของ Worker) เพื่อเห็นภาพจากแอดมิน
6. ทดสอบกดรูปเดิมซ้ำ, เปิดภาพเดิมใน Studio และดูว่ารายการใน Vault ไม่เพิ่มซ้ำ. ที่ `/admin/coding` เปิดภาพเต็มใน Studio แล้วกดปุ่มเดียวกัน. ทดสอบบัญชีสาธารณะไม่เห็นปุ่มและไม่มีสิทธิ์ archive โดยตรง

## สิ่งที่เปลี่ยน

- `server.js`: ส่งค่าคลังภาพจาก environment ให้ Studio เท่านั้น ไม่เพิ่มใน public config.
- `studio.js`: เพิ่ม POST `/api/studio/media/:id/archive`; ตรวจ session admin และเจ้าของผ่าน login จริง ตรวจ UUID, MIME, ขนาดไฟล์ก่อนอ่าน (50 MiB), HTTPS, timeout 45 วินาที, ไม่ตาม redirect, ยืนยัน HTTP 201 และ ID/ขนาด. ใช้ createdAt ของ upload หรือ finishedAt/createdAt ของงานเดิมเพื่อให้ R2 key คงเดิมเมื่อ retry. ไม่เปลี่ยนแปลงไฟล์เดิม. หากไม่มี timestamp เดิมที่ถูกต้องจะปฏิเสธเพื่อหลีกเลี่ยงการสร้างซ้ำ.
- `public/home.html`: ปุ่มเก็บภาพอ้างอิง/ใบหน้า/เป้าหมายหลังอัปโหลด และผลลัพธ์ภาพรายรูปเฉพาะ Admin Studio. ปิดการกดซ้ำระหว่างส่ง แจ้งผลและลองใหม่ได้. ป้องกันผลอัปโหลดเก่ามาแทนรูปที่เพิ่งเลือกใหม่.
- `public/index.html`: ปุ่มใน lightbox ของ Studio บน `/admin/coding` พร้อมข้อความสถานะ ไม่เปลี่ยนการจัดเก็บวิดีโอ.
- `.env.example`: ตัวอย่างค่าที่ไม่มี secret.
- `package.json` และ meta version ใน `public/index.html`: 1.55.8 (`app-version.js` อ่านเวอร์ชันจาก package.json อยู่แล้ว).
- `test/image-vault.test.mjs`: ทดสอบ route, ownership, MIME, retry, error และ optional Worker integration.

## ผลทดสอบรอบนี้ (Node.js 22.16.0)

| การทดสอบ | ผล |
| --- | --- |
| npm run check | ผ่าน 78 JS/MJS/CJS, 2 inline scripts ของ index, 79 ไฟล์ตรวจ undeclared names |
| node --check inline scripts ใน home.html | ผ่าน 2 scripts |
| Studio และ UI tests เดิม 6 ไฟล์ | ผ่าน 88/88 |
| Archive tests ใหม่ | ผ่าน 7/7 รวม Worker integration |
| npm test ต้นฉบับ | 384: ผ่าน 371, ล้มเหลว 7, ข้าม 6 |
| npm test รุ่นแก้ไข (เปิด Worker integration) | 391: ผ่าน 378, ล้มเหลว 7, ข้าม 6 |

ทั้งสองรุ่นมี failure 7 ชื่อเดียวกัน: `public-access-http.test.mjs` 1, `qwen-purge-http.test.mjs` 5 และ `saved-prompts-http.test.mjs` 1 (HTTP server เริ่มไม่ได้ในเครื่องนี้). ตรวจ import server.js พบ ERR_MODULE_NOT_FOUND: express. รอบนี้ 5 E2E ใน `file-blocks.test.mjs` ถูกข้ามโดยชุดทดสอบเดิมเพราะไม่มี express/pg (ไม่ใช่ failure); อีก 1 skip คือ PID namespace ของ host. จึงยังยืนยันผลของชุดที่ผู้ใช้รายงานว่าล้มเหลว 5 รายการบนเครื่องที่ติดตั้ง dependencies ครบไม่ได้

npm ci ใช้ไม่ได้เนื่องจากต้นฉบับไม่มี lockfile; npm install ทั้ง offline และ online ไม่สำเร็จ (cache ไม่ครบและ DNS EAI_AGAIN ที่ npm registry). ใช้ Acorn 8.15.0 ที่ติดตั้งอยู่ในเครื่องทดสอบชั่วคราว (ไม่รวมใน ZIP) ให้ syntax QA และ test ที่ไม่ใช้ Express/pg ทำงานได้. ไม่แก้หรือปิด test เดิม.

ตรวจ `src/index.js` จาก GitHub `tanawutmalirum29-ux/image-save` (blob SHA `124729c251b21c8f5973f03b76e425bb5a73ff43`): ตรวจ owner SHA-256, internal PUT, numeric createdAt, viewer login/list/file read, verification. รันโค้ด Worker ที่ถอดจากซอร์สที่อ่านมา (จัดรูปแบบใหม่ใน fixture ชั่วคราว) กับ R2 in-memory mock; gallery เห็นทั้ง upload และ generated image, อ่านกลับตรงไบต์, retry ไม่เพิ่ม object, token ผิดถูกปฏิเสธ. ไม่ใช่การรัน Wrangler หรือ Worker บน Cloudflare จริง. Provider สร้างภาพจำลอง ไม่ได้เรียกโมเดลจริง.

ทดสอบ route handler จริงของ studio.js ด้วย request/response harness. ยังไม่ทดสอบ full server.js/session middleware แบบ end-to-end เนื่องจาก dependencies ไม่ครบ. ทดลองเปิด Chromium ผ่าน Playwright เพื่อกด UI จริง แต่ navigation ถูกบล็อกโดยนโยบายเครื่องทดสอบ (`ERR_BLOCKED_BY_ADMINISTRATOR`) จึงยังไม่ถือว่าผ่าน browser UI E2E. ไม่ได้ deploy หรือใช้ production token. ต้องทดสอบ UI และ production AWS/Cloudflare จริงก่อนยืนยันการใช้งานครบเส้นทาง.

## รันทดสอบซ้ำบนเครื่องที่เข้าถึง npm/GitHub ได้

```sh
npm install
npm run check
npm test
# เปิด integration เพิ่มด้วย Worker source จาก repo จริง (Node 22+)
IMAGE_VAULT_WORKER_FILE=/absolute/path/to/image-save/src/index.js node --test test/image-vault.test.mjs
```

ไม่ต้องใช้ production token ใน integration tests. ค่า test fixture เป็นค่าจำลองเท่านั้น.

## v1.55.9 — ปุ่มที่มองเห็นโดยตรงใน Coding Studio
- แก้ public/index.html: ปุ่มเก็บบนคลาวด์ถัดจากดาวน์โหลดของภาพผลลัพธ์ทุกภาพ รวมถึงภาพอ้างอิงที่อัปโหลดและช่องภาพต้นทาง/เป้าหมาย; ใช้ handler เดียวกับหน้าดูภาพเต็ม; ซ่อนจากผู้ไม่ใช่แอดมินและวิดีโอ; กันกดซ้ำระหว่างส่ง แสดงผลสำเร็จและข้อผิดพลาดพร้อมลองใหม่ได้
- server.js: หน้า /admin/coding ส่ง Cache-Control: no-store; API archive เดิมไม่เปลี่ยน; package.json และ meta app-version ปรับเป็น 1.55.9
- Node 22.16.0: npm run check ผ่าน (ใช้ acorn ที่มีอยู่ในเครื่อง), npm test 394 รายการ ผ่าน 381 ล้มเหลว 7 ข้าม 6 เมื่อใช้ Worker fixture ในเครื่องเช่นรอบเดิม; 3 UI regression tests ใหม่ผ่านทั้งสาม (รัน JavaScript ที่ตัดจากหน้าเว็บจริงใน VM พร้อม DOM/API จำลอง ไม่ใช่ browser E2E)
- 7 รายการ HTTP ที่ล้มเหลวเป็นชุดเดิมจาก v1.55.8 เนื่องจาก Express/pg ไม่พร้อม; ยังไม่ได้ทดสอบคลิกผ่านเบราว์เซอร์จริงหรือ Deploy production
- ตั้ง IMAGE_VAULT_URL / IMAGE_VAULT_TOKEN เหมือนเดิม ไม่ต้องเปลี่ยน Worker
