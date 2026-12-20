# Cloudflare Workers Free — original AI-CODE-CHAT

ค่าเริ่มต้นใช้ไฟล์ `public/` และ Express API เดิมทุกหน้า: Studio, Admin, Coding และ Manga ผ่าน Node HTTP adapter และ PostgreSQL ภายนอก โดยไม่ใช้ Containers และไม่เปลี่ยนหน้าเว็บเดิม

## การตั้งค่า

เผยแพร่ Worker ชื่อ `image-save` ที่มี entrypoint `StudioVault` ในบัญชีเดียวกันก่อน เพื่อให้ Service Binding ใน `wrangler.jsonc` พร้อมใช้งาน ดู[คู่มือเชื่อมคลังส่วนตัวและปุ่มล็อก](IMAGE_VAULT_INTEGRATION_TH.md) หากใช้เฉพาะตัวแอปโดยไม่มี Vault ให้นำรายการ `IMAGE_VAULT` ออกจาก `services` ในไฟล์ตั้งค่าที่ใช้ deploy ฟังก์ชันคลังจะแจ้งว่ายังไม่ได้ตั้งค่า

- Cloudflare Builds: production branch `main`, root `/`, build command ว่างได้ เพราะ Wrangler เรียก `scripts/prepare-cloudflare.mjs` ตาม `build.command` อยู่แล้ว ส่วน `npm run build` สร้าง bundle สำหรับ AWS Amplify และไม่ใช่ขั้น build ของ Worker
- Production deploy command: `npx --yes wrangler@4.172.1 deploy`
- Non-production branch deploy command: `npx --yes wrangler@4.172.1 preview`
- ใช้ Secrets `ADMIN_PASSWORD`, `SESSION_SECRET` และ `DATABASE_URL` ค่าเดิม โดย `SESSION_SECRET` ต้องยาวอย่างน้อย 32 ตัวอักษรและต้องคงเดิมเพื่ออ่านข้อมูลที่เข้ารหัสไว้
- เข้าสู่ระบบด้วยรหัสผ่านอย่างเดียว ตั้ง API keys และเลือกโมเดลจากหน้าเว็บเดิม
- PostgreSQL ต้องให้สิทธิ์สร้างตาราง การเชื่อมต่อใช้ TLS ที่ตรวจสอบ certificate และปิดเฉพาะ SCRAM channel binding ที่ Cloudflare socket ไม่รองรับ
- คง `fetch_redirect_error` ใน `compatibility_flags` ของทั้ง `wrangler.jsonc` และ `wrangler.lite.jsonc` เพราะวันที่ compatibility ปัจจุบันยังต้องเปิดความสามารถนี้เอง มิฉะนั้นคำขอ AI ที่ใช้ `redirect: 'error'` จะถูกปฏิเสธก่อนถึง provider การเปิด flag นี้ยังคงป้องกันการส่งคีย์ต่อไปตาม redirect ([เอกสาร Cloudflare](https://developers.cloudflare.com/changelog/post/2026-11-28-fetch-redirect-error/))

## Studio และขีดจำกัด CPU

ตั้งแต่ 1.57.3 Worker ส่งคำขอ `/api/studio/*` และ `/api/public/studio/*` ไปที่ `StudioSession` ผ่าน binding `STUDIO_SESSIONS` เพื่อให้การรับภาพ ตรวจไฟล์ และบันทึกสถานะงาน GPU ใช้งบ CPU ของ [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) ได้ การตรวจสิทธิ์ เซสชัน และรหัสคำขอซ้ำยังทำงานใน Express ตามเดิม

ใช้คำสั่ง deploy ด้านบนสำหรับการอัปเดตครั้งแรก Wrangler จะสร้างคลาสแบบ SQLite ด้วย migration `studio-v1` อัตโนมัติ ไม่ต้องย้ายข้อมูลหรือเปลี่ยน Secrets ตัวแอปยังเก็บสถานะใน PostgreSQL และไฟล์ใน R2 การใช้งานจะนับรวมใน[โควตาคำขอและระยะเวลาทำงานของ Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) ของบัญชี

หากพบ `Worker exceeded CPU time limit` หรือ 1102 ให้ตรวจรุ่นที่ `/api/meta/version` และตรวจ binding ใน Workers & Pages จากนั้นดูทั้งคำขอส่งงาน `POST /api/studio/generate` และการติดตามผล `GET /api/studio/items` ใน Observability ก่อนกดส่งซ้ำ เพราะงานอาจไปถึง GPU แล้ว

## ลดการรับส่งข้อมูลผ่าน Worker ใน Studio

ตั้งแต่รุ่น 1.57.4 แท็บเก็บตัวอย่างไฟล์ที่อัปโหลดสำเร็จไว้ในหน่วยความจำสูงสุด 24 ไฟล์ รวมไม่เกิน 32 MiB ใช้ตัวอย่างนี้แสดงภาพและแก้ไขบนเครื่อง เมื่อออกจากหน้า ระบบคืนหน่วยความจำของตัวอย่าง เมื่อเปิดใหม่จะอ่านไฟล์ผ่าน API ที่ตรวจสิทธิ์ตามเดิม

เมื่อแอดมินส่งงานภาพจากหน้า HTTPS ไปยัง RunPod ผ่าน `https://<pod>-<port>.proxy.runpod.net/v1` และ Bridge ใช้โค้ดรุ่นนี้ แท็บที่ส่งงานจะขอดูความคืบหน้าของงานเดียวจาก Pod โดยตรงได้ชั่วคราว Pod จะเห็น IP และ origin ของแท็บ สิทธิ์ดูสถานะมีอายุไม่เกิน 2 นาที ใช้เปิดภาพ อ่านพรอมต์ สั่งงาน หรือยกเลิกงานไม่ได้ และแท็บจะไม่ได้รับ API Key

หากใช้ Bridge รุ่นเก่า มีหลายงานพร้อมกัน หรือการเชื่อมต่อโดยตรงขัดข้อง หน้าเว็บจะกลับไปตรวจสถานะผ่านแอป การส่งคำสั่งครั้งแรก การยืนยันผล การบันทึกไฟล์ และการตรวจสิทธิ์ยังผ่านเซิร์ฟเวอร์ การอัปเดตเว็บไซต์อย่างเดียวจะไม่เปลี่ยนซอฟต์แวร์บน Pod ที่กำลังทำงาน

## Preview ของ branch และ pull request

ถ้า build ผ่านแต่ deploy แสดง `Your Wrangler configuration is missing a previews block` แปลว่า Cloudflare เรียก `wrangler preview` แต่ยังไม่มีการตั้งค่า Preview ใน branch นั้น ไฟล์ `wrangler.jsonc` ปัจจุบันมี `previews.vars` ครบทุกตัวที่ Worker ต้องใช้แล้ว รวมโหมด PostgreSQL ข้อจำกัดขนาดไฟล์ และการปิด shell/private URLs ส่วน `wrangler.lite.jsonc` ใช้ `previews: {}` เพราะไม่มีตัวแปรระดับบนสุด

Preview ไม่สืบทอด `vars` หรือ Secrets ของ production โดยอัตโนมัติ คง `assets`, `compatibility_date` และ `compatibility_flags` ไว้ระดับบนสุด และตั้ง Secrets สำหรับ Preview แยกตาม [เอกสาร Cloudflare Preview configuration](https://developers.cloudflare.com/workers/previews/configuration/)

ก่อน deploy Preview ครั้งแรก ให้ตั้ง **runtime Secrets** ทั้งสามตัวใน Workers & Pages → Worker → Settings → Variables and secrets → **Previews Base** หรือใช้คำสั่งต่อไปนี้แล้วกรอกค่าผ่าน prompt:

```sh
npx --yes wrangler@4.172.1 preview base-config secret put ADMIN_PASSWORD
npx --yes wrangler@4.172.1 preview base-config secret put SESSION_SECRET
npx --yes wrangler@4.172.1 preview base-config secret put DATABASE_URL
```

- `ADMIN_PASSWORD`: รหัสผ่านของแอป Preview
- `SESSION_SECRET`: อย่างน้อย 32 ตัวอักษร และใช้ค่าเดิมต่อเนื่องกับฐานข้อมูล Preview นั้นเพื่ออ่านข้อมูลที่เข้ารหัสไว้
- `DATABASE_URL`: PostgreSQL สำหรับทดสอบที่แยกจากฐานข้อมูล production โดยใช้ชื่อฐานข้อมูลหรือ endpoint และสิทธิ์เข้าถึงของชุดทดสอบ

ไม่ใส่ Secrets จริงหรือ `<REPLACE_ME>` ลง `previews.vars` และไม่ตั้งเฉพาะ Build variables/secrets เพราะแอปต้องใช้ค่าเหล่านี้ขณะทำงาน การเปลี่ยน Base secrets มีผลกับ Preview ที่สร้างใหม่ ถ้ามี Preview อยู่แล้ว ให้เลือก Preview นั้นใน Dashboard แล้วตั้ง Secrets ของมัน หรือรัน `wrangler preview secret put <ชื่อ Secret>` จาก branch ของ Preview นั้น

Preview หลาย branch ที่ใช้ `DATABASE_URL` เดียวกันจะใช้ข้อมูลทดสอบร่วมกัน หากต้องแยกข้อมูลแต่ละ branch ให้ตั้ง `DATABASE_URL` และ `SESSION_SECRET` สำหรับ Preview แต่ละตัว การแก้ `previews` ไม่ต้องเปลี่ยน Secrets เดิมของ production

## การแก้ Validation Error 10021 ตอน Deploy

ถ้า Deploy รายงาน `Uncaught Error: Cloudflare requires DATABASE_URL for durable state` หลังอัปโหลด assets แล้ว แสดงว่า Worker รุ่นเก่าตรวจ Secrets ตอนโหลดโมดูลก่อนรับ request. รุ่นนี้เลื่อนการสร้าง Express application, session crypto และ PostgreSQL store ไปหลังการตรวจ runtime bindings ของ API request แรก; assets ยังเปิดได้โดยไม่ต้องมี Secrets. API ทุกเส้นทางคืน HTTP 503 พร้อมชื่อการตั้งค่าที่ขาดหรือไม่ถูกต้อง โดยไม่ใช้ File Store, ไม่สร้าง SESSION_SECRET ชั่วคราว และไม่เปิด shell. Cloudflare Container/Node/AWS ยังเริ่มระบบตามเดิม.

Preview ยังต้องตั้ง `ADMIN_PASSWORD`, `SESSION_SECRET` และ `DATABASE_URL` ของ Preview เองก่อนใช้งาน API จริง แม้ Deploy จะสำเร็จแล้ว. อย่าใช้ฐานข้อมูล production กับ Preview. หลังเปลี่ยน Secrets ให้ Deploy เวอร์ชันใหม่เพื่อใช้ค่าชุดใหม่กับ application ที่สร้างใน isolate.

## ข้อมูลและการทำงาน

เมื่อ `STUDIO_STORAGE=r2` ไฟล์ใหม่ของ Studio และ Manga อยู่ใน R2 ผ่าน Service Binding `IMAGE_VAULT` ไปยัง `StudioVault` ของ [image-save รุ่นที่รองรับ](https://github.com/tanawutmalirum29-ux/image-save/pull/21) ใช้พื้นที่ร่วมกับ Image Vault แต่เก็บไฟล์ส่วนตัวนอกแกลเลอรี ระบบอ่านเฉพาะไฟล์ที่ใช้ จึงไม่ติดเพดานคลังเดิม 24 MiB หรือ 512 ไฟล์ ตัวเลือกเก็บสำเนาในแกลเลอรีเป็นการคัดลอกเพิ่ม การหมดอายุและการตรวจภาพสำหรับผู้ใช้สาธารณะยังทำงานตามเดิม

ประวัติ การตั้งค่า และสถานะโปรเจกต์ยังอยู่ใน PostgreSQL ตามเดิม ตาราง `cf_studio_r2_files` บันทึกเจ้าของ พาธ SHA-256 และขนาด หลังจาก R2 ยืนยันการเขียน รูปจากเครื่องที่แนบใหม่ใน Code Chat บน Worker ใช้รหัสสื่อส่วนตัวสำหรับเปิดย้อนหลัง ส่วนภาพจากแกลเลอรีใช้รหัสเดิม แชตเก่าที่เคยเก็บแค่ชื่อและขนาดไฟล์จะไม่มีไบต์ให้กู้คืน

### ย้ายไฟล์เดิมแบบเก็บต้นฉบับ

ต้องเผยแพร่ image-save ก่อนเปิด R2 ใน AI-CODE-CHAT การย้ายใช้เซสชันแอดมินและ Origin ของเว็บเดิม ตรวจเฉพาะเจ้าของที่เข้าสู่ระบบ ไม่รับพาธหรือชื่อบัญชีจากผู้เรียก

1. อ่าน `GET /api/studio/storage` ตรวจจำนวนไฟล์และไบต์เดิม เทียบพื้นที่ว่างจาก `GET /api/studio/vault/storage`
2. ส่ง `POST /api/studio/storage/migrate` พร้อม JSON `{}` ทีละรอบจน `remaining` เป็นศูนย์ แต่ละรอบคัดลอกไม่เกิน 6 ไฟล์หรือประมาณ 6 MiB ยกเว้นไฟล์เดี่ยวที่ใหญ่กว่า ระบบอ่านกลับมาเทียบไบต์ก่อนบันทึกดัชนี เรียกซ้ำได้ ไฟล์ที่ไม่รู้จักแยกรายงานใน `unrecognizedFiles`
3. ตรวจ `POST /api/studio/storage/verify` โดยเริ่มที่ `{"offset":0}` แล้วใช้ค่า `next` เป็น offset ต่อไปจนได้ null ทำช่วงที่ไม่มีการเปลี่ยนไฟล์ ตรวจรูปและรายการแชตก่อนและหลังย้ายด้วย
4. ต้นฉบับเดิมใน `cf_original_media_files` ยังคงอยู่และใช้สำรองได้เมื่อ SHA-256 ตรงกัน หาก R2 ล้มเหลว ระบบหยุดเขียนไฟล์ใหม่พร้อมรหัสสาเหตุ ห้ามย้อนรุ่นไปใช้ตัวอ่าน PostgreSQL อย่างเดียวหลังเริ่มเขียนไฟล์ใหม่ใน R2 เพราะจะไม่เห็นไฟล์ใหม่

การทดสอบ Worker ใช้ PostgreSQL ชั่วคราวบน localhost และ image-save รุ่นเดียวกับ CI ผ่าน `IMAGE_VAULT_WORKER_FILE` ห้ามกำหนดฐานข้อมูลหรือ bucket ที่ใช้งานจริงในการทดสอบในเครื่อง

งานภาพ Studio ที่ใช้ durable GPU Bridge จะบันทึกเจตนาส่งงานและรหัสงานถาวร แล้วตรวจสถานะครั้งละหนึ่งรอบต่อ request หน้าเว็บจึงรับสถานะกลับและส่งคำขอติดตามหรือยกเลิกได้ระหว่างที่ GPU ทำงาน เมื่อคำตอบของการส่งงานสูญหาย ระบบค้นหางานเดิมด้วย idempotency key ก่อนส่งใหม่ งานหลายรายการสลับกันตรวจสถานะ และคำขอยกเลิกจะระบุงานเป้าหมายโดยตรง

ถ้าบันทึกงานครั้งแรกไม่สำเร็จก่อนติดต่อ GPU ระบบจะนำงานที่ยังไม่ได้ส่งออกและคืนเครดิตที่จองไว้ หาก GPU อาจรับงานไปแล้ว ระบบจะเก็บสถานะสำหรับตรวจงานเดิมต่อ ไม่สรุปว่างานล้มเหลวจากการขาดการเชื่อมต่อเพียงอย่างเดียว

Coding ตรวจ syntax ใน Worker ด้วย Acorn โดยไม่เรียก subprocess และไม่รันโค้ดของผู้ใช้ รุ่น Node/AWS ยังใช้ `node --check` ตามเดิม การรันคำสั่ง shell ยังคงปิดใน Worker

## ขอบเขตที่ยังต้องตรวจในระบบจริง

- Manga และ provider ที่ไม่มี durable image-job protocol ยังทำงานภายใน request และอาจต้องรอจนเสร็จ การกู้คืนงาน Manga ข้าม request ยังไม่ครบ
- ยังไม่ได้ยืนยัน GPU inference จริง การส่งภาพ/วิดีโอขนาดใหญ่ หรือโหลดจริงบนบัญชี Cloudflare Free โควตา CPU/RAM อาจจำกัด ZIP และงานสื่อ หากงานเกินขีดจำกัด ให้ใช้ Node backend เดิม
- ไฟล์ Studio จากดิสก์ AWS ไม่ถูกย้ายอัตโนมัติ รุ่น Node/AWS/Containers ยังอยู่ครบ
- รุ่นหน้าเว็บย่อเดิมอยู่ใน `wrangler.lite.jsonc` สำหรับเข้าถึงข้อมูล `cf_free_*` ตารางเหล่านี้ไม่ถูกลบหรือย้ายอัตโนมัติ

## การตรวจสอบและปัญหา CI ค้าง

Workflow `Cloudflare Free` ตรวจทั้งการ bundle และการทำงานผ่าน Wrangler local กับ PostgreSQL 16 รวมหน้าเว็บเดิม การเข้าสู่ระบบ settings, Studio threads และ Manga projects นอกจากนี้ใช้ HTTP provider จำลองภายในเครื่องเพื่อทดสอบ progress, การกู้คืนและยกเลิกงานภาพ รวมถึง Coding tool ที่เขียนไฟล์ ตรวจ syntax และอ่าน snapshot กลับจาก request ถัดไป การทดสอบนี้ไม่เรียกโมเดลหรือ GPU จริง

หาก log เก่ารายงาน `Original pages ... passed` แต่ workflow ค้าง สาเหตุที่พบคือการปิดเฉพาะ `npx` โดยปล่อย Wrangler/workerd และ output pipes ค้างไว้ ตัวทดสอบปัจจุบันปิด process group ที่สร้างเอง รอ pipe ปิด และบังคับหยุดหลังหมดเวลาหากจำเป็น โดยไม่ส่งสัญญาณไปยังโปรเซสอื่น Workflow จำกัด 15 นาที และขั้นทดสอบ runtime จำกัด 5 นาที

การผ่าน GitHub Actions หรือ `wrangler deploy --dry-run` ไม่ได้ยืนยันว่า Deploy จริงสำเร็จ ต้องตรวจผล `Workers Builds: ai-code-chat` และหน้าเว็บที่ใช้งานจริงด้วย หากขั้น Deploy ล้มเหลว ให้เปิด build log ใน Cloudflare Dashboard เพื่ออ่านข้อผิดพลาดของขั้นนั้น
