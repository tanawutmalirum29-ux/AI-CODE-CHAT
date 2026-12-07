# AI Code Chat

## v1.55.17 — ยืนยันตัวตนแอดมินสองขั้นตอน

ตั้ง `ADMIN_TOTP_SECRET` บน AWS ก่อน Deploy รุ่นนี้ ใช้รหัสผ่านเดิมและรหัส Google Authenticator ของ AI-CODE-CHAT ไม่ต้องใช้ Google OAuth หรือชื่อผู้ใช้ใน Production ดู [ขั้นตอนตั้งค่า](ADMIN_TOTP_v1_55_17_TH.md)

## เว็บไซต์ที่ใช้งานจริง (AWS Elastic Beanstalk)

- [เปิด Studio สาธารณะ](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/)
- [ศูนย์ควบคุมแอดมิน](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/admin)
- [Studio ส่วนตัว](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/admin/studio)
- [AI Code Chat](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/admin/coding)
- [Manga Studio](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/admin/manga)
- [ตรวจสอบเวอร์ชัน](http://ai-env.eba-w6vtmx8s.ap-southeast-2.elasticbeanstalk.com/api/meta/version)

> รุ่นนี้รองรับ HTTP ตามสภาพแวดล้อมเดิม แต่ HTTP ไม่เข้ารหัสรหัสผ่าน รหัส OTP หรือคุกกี้ ควรใช้ HTTPS หรือเครือข่ายส่วนตัวที่เชื่อถือได้ และไม่เปิด HTTP สำหรับแอดมินบนอินเทอร์เน็ตสาธารณะ


## v1.55.7 — แก้ HTTP 413 ตอนอัปโหลดภาพสลับหน้า

- เพิ่มเพดาน request body ของ Nginx สำหรับ AWS Elastic Beanstalk เป็น 200 MB เพื่อรองรับไฟล์ Base64 (รวมวิดีโอเป้าหมาย 128 MB)
- เพดาน Express และขนาดไฟล์ต่อโหมดยังคงเป็นตัวควบคุมหลัก; ไม่เปลี่ยน rate limit ของผู้ใช้ทั่วไปหรือแอดมิน
- ตรวจว่าไฟล์ Nginx อยู่ใน ZIP ระดับ root และค่าใหญ่พอสำหรับ Base64 ของวิดีโอ 128 MB

## v1.55.6 — แยกเพดานอัปโหลดแอดมินและผู้ใช้ทั่วไป

- แอดมินอัปโหลดภาพได้สูงสุด 64 MB ต่อไฟล์ (ผู้ใช้ทั่วไปคง 12 MB); วิดีโอเป้าหมายยังรองรับได้ถึง 128 MB
- เอาการล้างไฟล์ภาพอ้างอิงของแอดมินเมื่อครบ 80 รายการออก; การล้างตามอายุ/ไฟล์ที่ไม่มีงานอ้างอิงยังทำงาน
- rate limit 20 อัปโหลดต่อ 10 นาทีอยู่เฉพาะ API สาธารณะ; หน้าแอดมินเรียก API ส่วนตัวและไม่ติดโควตานี้
- ตรวจผ่าน: อัปโหลดแอดมินเกินเพดานสาธารณะ, ไฟล์อ้างอิงแอดมินเกิน 80 รายการ, สิทธิ์สาธารณะ และ syntax QA

## v1.55.5 — ล็อกสิทธิ์ Studio สาธารณะและบังคับตรวจความปลอดภัย

- ผู้ใช้ทั่วไปต้องมี invite ที่อนุญาตภาพ/วิดีโอ/สลับหน้าเป็นรายโหมด; สิทธิ์ทั้งหมดเริ่มปิด และ API ตรวจซ้ำก่อนอัปโหลดหรือส่งงาน
- สิทธิ์ NSFW แยกจากเครดิตและสิทธิ์โหมด ใช้ได้เฉพาะภาพ/วิดีโอ; ปิดทางข้ามการตรวจพรอมต์/ไฟล์/ผลลัพธ์จาก public API
- งานที่สิทธิ์ถูกเพิกถอนระหว่างประมวลผลจะไม่ส่งผลลัพธ์; ตัวตรวจไม่พร้อมจะไม่รับไฟล์/ส่งผลและไม่หักเครดิต
- invite รุ่นเก่าที่ไม่มี permission flags จะไม่ให้สิทธิ์โหมด ต้องออก invite ใหม่สำหรับผู้ใช้ที่ควรใช้งาน
- ตรวจผ่าน: authorization, public uploads, NSFW prompt/output moderation และ HTTP integration (ผลทดสอบจริงสรุปหลังรัน)

## v1.54.0 — เพิ่ม Wan 2.2 วิดีโอให้ RunPod โดยใช้ GPU worker เดียว

- ใช้ video adapter และ job polling เดิมของ Studio; เพิ่ม `/v1/videos` แบบ async ให้ RunPod Bridge ไม่ค้างรอผ่าน proxy
- เพิ่ม Wan 2.2 TI2V-5B (text-to-video และ image-to-video) สูงสุด 5 วินาที; โมเดลจะแสดงในรายการเมื่อ weights และ ComfyUI nodes พร้อม
- งานภาพ/วิดีโอแชร์คิว GPU ช่องเดียว; เมื่อเปลี่ยนโมเดล Bridge จะสั่ง ComfyUI ปลดโมเดลเก่าก่อนโหลดงานถัดไป ไม่ต้องหยุด/เปิดบริการหรือ Pod สลับโหมด
- เพิ่ม `runpod/install-wan-video-model.sh` สำหรับดาวน์โหลด weights ลง Network Volume แบบสั่งเอง; `start.sh` ไม่ดาวน์โหลดไฟล์ใหญ่โดยอัตโนมัติ
- Pod ต้องเปิดค้างเพื่อรับงาน จึงยังมีค่าใช้จ่ายตามอัตรา RunPod ขณะ Pod ทำงาน; การสลับโมเดลไม่ใช่การปิด Pod
- คงตัวกรองและข้อจำกัดความปลอดภัยเดิม; ไม่ได้ทดสอบกับ ComfyUI/GPU จริง, RunPod Proxy หรือ deployment AWS
- ตรวจผ่าน: Python Bridge 74 tests และ `npm run check`; Node suite ทั้งหมด 376 tests มี 370 ผ่าน, 5 file-block/auto-agent tests ที่ล้มเหมือนกันใน ZIP ต้นฉบับ และ 1 skipped

## Manga Studio — พื้นที่สร้างภาพประกอบสำหรับโปรเจกต์เรื่อง

- เพิ่มพื้นที่แอดมิน `/admin/manga` สำหรับโปรเจกต์เรื่อง คลังตัวละคร/สถานที่/สิ่งของ ภาพ Master และตัวสร้างฉาก
- ใช้ Provider, credential handling และ image generation adapter ของ Studio เดิม; ไม่สร้างระบบ Provider หรือฐานข้อมูลใหม่
- แยก metadata และไฟล์ภาพไว้ใต้ `DATA_DIR/manga/` และคัดลอก Master/ผลลัพธ์ออกจากไฟล์ชั่วคราวของ Studio เพื่อให้การล้างประวัติ Studio ไม่ทำให้ Manga Master หาย
- เพิ่มการอนุมัติ Master version, การย้อนเวอร์ชัน, archive/restore, prompt preview และ gallery ต่อโปรเจกต์
- คู่มือภาษาไทย: `MANGA_STUDIO_GUIDE_TH.md`

## v1.53.5 — Studio ใหม่กลับมาใช้เส้นทางสร้างภาพเดียวกับหน้าเดิม

- หน้า Studio สาธารณะส่งคำขอสร้างภาพและภาพอ้างอิงผ่าน image adapter ชุดเดียวกับ Studio เดิม (`/images/generations` และ `/images/edits`)
- อัปโหลดภาพอ้างอิงได้โดยไม่เรียก RunPod `/v1/moderation`; การเจนภาพไม่ขึ้นกับ moderation Bridge และไม่ต้องรันสคริปต์อัปเดต Bridge เพื่อแก้ 404 นี้
- คงการเลือก Provider/โมเดล, เครดิต, อายุไฟล์ และการแยกสื่อของแต่ละ visitor ไว้เหมือนเดิม
- ทดสอบเส้นทาง public upload + image edit โดยไม่มี moderation endpoint และยืนยันการใช้ `/images/edits`

## v1.53.4 — Studio ใหม่ใช้การเชื่อมต่อภาพเดิมอัตโนมัติ

- เมื่อยังไม่ได้เลือกโมเดลภาพสาธารณะ ใช้ Provider และโมเดลภาพที่บันทึกไว้ในเครื่องมือเดิมเป็นค่าเริ่มต้น
- หน้าแอดมินใหม่ สถานะสาธารณะ และการส่งงานตรงอ่านค่าเริ่มต้นเดียวกัน โดยไม่เปิดเผยคีย์
- ไม่ลบตัวกรอง NSFW: HTTP 404 ของ `/v1/moderation` ยังต้องอัปเดต Bridge; การสร้างภาพได้ไม่ยืนยันว่าตัวตรวจพร้อม

## v1.53.3 — อ่าน RunPod URL และ API key จาก AWS Environment Properties

- หน้าสาธารณะเปิดตลอด ไม่มีสวิตช์ปิดรวม; คงเครดิต ตัวตรวจความปลอดภัย และการแยกผลงานไว้
- ใช้ `RUNPOD_IMAGE_BASE_URL` และ `RUNPOD_IMAGE_API_KEY` จาก Environment Properties โดยไม่เก็บคีย์ใน Provider database/UI
- แสดง Provider สำหรับเลือกโมเดลและตัวตรวจโดยอัตโนมัติเมื่อกำหนด Base URL
- RunPod `start.sh`/`stop.sh` รองรับ `IMAGE_API_KEY` จาก Pod Environment Variables เมื่อไม่มี `runpod/.env`

## v1.53.2 — แก้ URL ตัวตรวจ RunPod และอธิบาย 404 ให้ตรงสาเหตุ

- ถ้า Base URL ของ RunPod เป็น host เปล่า ระบบเติม `/v1` ให้เส้นทางตัวตรวจโดยอัตโนมัติ
- ถ้า Bridge ตอบ 404 จะแจ้งตรวจพอร์ต 8001/Bridge รุ่นเก่า พร้อมคำสั่งอัปเดตเฉพาะ Bridge

## v1.53.1 — แยกประวัติและสื่อของผู้ใช้กับแอดมิน

- API สาธารณะยึด visitor identity เสมอ แม้ browser จะมี admin session cookie
- API แอดมิน/`/admin/studio` ใช้พื้นที่แอดมินส่วนตัวและอ่าน/เขียนผ่าน `/api/studio`
- ทดสอบใน HTTP integration ด้วย admin cookie + visitor cookie พร้อมกัน: ผู้ใช้ยังถูกคิดเครดิตตามปกติ และไม่เห็น media/history ของแอดมินหรือเขียนปนเข้าแอดมิน

## v1.53.0 — ศูนย์ควบคุมแอดมินและการเปิดใช้งานที่อ่านยืนยันได้

- `/admin` เป็นศูนย์ควบคุมแยก: ภาพรวม process/storage, สวิตช์สาธารณะ, ตัวเลือกโมเดล, ทดสอบตัวกรอง, ดึงรายการโมเดล และจัดการรหัสเชิญ
- `/admin/studio` เป็นพื้นที่ภาพ/วิดีโอหลักของแอดมิน ไม่จำกัดเครดิต; เครื่องมือแชตโค้ดเดิมย้ายไป `/admin/coding`
- สวิตช์สาธารณะบันทึกทันทีและ GET อ่านยืนยันอีกครั้ง; ถ้าทดสอบตัวกรองไม่ผ่าน จะแสดงข้อผิดพลาดค้างและคืนสถานะสวิตช์ ไม่แสดงว่าเปิดสำเร็จ
- ปิดรับงานโดยไม่ล้างค่าที่เลือกไว้; เปิดได้เมื่อมีโมเดลจริงอย่างน้อยหนึ่งโหมด ไม่จำเป็นต้องมีครบทุกโหมด
- หน้าผู้ใช้ทั่วไปรีเฟรชสถานะอัตโนมัติทุก 10 วินาที/เมื่อกลับเข้าแท็บ ไม่ต้องกรอกรหัสเชิญเพื่อใช้เครดิตฟรี
- ทดสอบ HTTP กับ Provider จำลอง ครบการเปิด/ปิด อ่านยืนยัน รีสตาร์ต เจนภาพแบบไม่รับคำเชิญ และกรณีตัวกรองล่ม; ไม่ใช่การยืนยันสถานะบน AWS/RunPod จริง
- ศูนย์ควบคุมไม่แสดงสวิตช์รีสตาร์ต AWS หรือเปิด/ปิด Pod ที่ยังไม่มีสิทธิ์ API รองรับ

## v1.52.1 — แนบภาพอ้างอิงได้ใน Studio สาธารณะ

- ผู้ใช้ทั่วไปแนบภาพอ้างอิงกับงานสร้างภาพและวิดีโอได้ โดยจำกัดครั้งละ 1 ภาพ; ระบบตรวจภาพก่อนบันทึกและลบไฟล์หลัง 15 นาที
- ภาพแนบผูกกับอุปกรณ์เดิม ใช้ข้าม visitor ไม่ได้; ถ้าไม่ผ่านตัวตรวจจะไม่บันทึกและไม่คิดเครดิต
- เข้าแอดมินที่ `/admin` ด้วย `ADMIN_USERNAME` และ `ADMIN_PASSWORD` ที่ตั้งใน AWS

## v1.52.0 — หน้า Studio สาธารณะสำหรับภาพ วิดีโอ และสลับหน้า

- หน้า `/` แยกจากแอดมิน เหลือเพียง 3 งานหลัก: สร้างภาพ, สร้างวิดีโอ และสลับหน้า; ซ่อน coding, การตั้งค่า Provider/Key, ประวัติแชท และเครื่องมือขั้นสูงจากผู้ใช้ทั่วไป
- ผู้ดูแลตั้ง Provider และโมเดลแยกแต่ละงาน พร้อมเลือก Provider สำหรับตรวจความปลอดภัย; ผู้ใช้ทั่วไปไม่เห็นค่า Provider หรือคีย์
- ภาพ/สลับหน้าใช้ 5 เครดิตต่อผลลัพธ์; วิดีโอคิด 5 เครดิตต่อทุก 5 วินาที และหักเมื่อส่งผลลัพธ์ถึงเบราว์เซอร์สำเร็จ
- ภาพอัปโหลดสำหรับสลับหน้าผ่านการตรวจ NSFW และลบอัตโนมัติใน 15 นาที; ผลลัพธ์ภาพ/วิดีโอหมดอายุหลัง 15 นาที
- RunPod Bridge ตรวจภาพและสุ่มตรวจวิดีโอประมาณ 1 เฟรม/วินาที (จำกัด 60 วินาที); ถ้าตรวจไม่ได้จะไม่ส่งผลลัพธ์และไม่คิดเครดิต
- Source ZIP นี้ยังต้องตั้ง Provider/โมเดลจริงและอัปเดต Bridge ก่อนใช้งาน; ยังไม่ได้ deploy ไป AWS หรือ RunPod จริง

## v1.51.0 — แยกหน้าแอดมิน/สาธารณะ เพิ่มเครดิต รหัสเชิญ และลบภาพอัตโนมัติ

- หน้าเว็บทั่วไปเข้าได้โดยไม่ล็อกอิน; `/admin` ใช้ชื่อผู้ใช้/รหัสผ่านแอดมิน และแอดมินจัดการโมเดลสาธารณะกับรหัสเชิญได้
- ผู้ชมทั่วไปได้ 15 เครดิตต่อรอบ 24 ชั่วโมง; เจนภาพละ 5 เครดิต และหักเมื่อภาพถูกส่งถึงเบราว์เซอร์เท่านั้น; ภาพ/ประวัติสาธารณะลบเมื่อครบ 15 นาที
- รหัสเชิญกำหนดเครดิตเพิ่ม, สิทธิ์ NSFW, อายุสิทธิ์, อายุรหัส, จำนวนใช้ได้ และปิด/ลบ/เพิกถอนสิทธิ์ย้อนหลังได้
- ตัวกรองคำสั่งและตัวจำแนกภาพบน RunPod Bridge บล็อกภาพที่เข้าข่าย NSFW สำหรับผู้ไม่มีสิทธิ์; หากตัวตรวจไม่พร้อมจะไม่ส่งภาพและไม่หักเครดิต
- ไม่เก็บบัญชีหรือ IP ดิบ; ใช้คุกกี้อุปกรณ์ที่ลงลายเซ็นและ rate limit แบบแฮช — ไม่ใช่การยืนยันตัวบุคคล จึงเลี่ยงโควตาได้ด้วยการล้างคุกกี้/เปลี่ยนอุปกรณ์
- ติดตั้ง Bridge ด้วย Python 3.11+; `bash runpod/update-bridge.sh` อัปเดตเฉพาะ Bridge โดยคง ComfyUI และโมเดลไว้
- ตัวจำแนกภาพเป็นตัวกรองเบื้องต้น ไม่รับประกันการตรวจจับภาพวาด/อนิเมะหรือเนื้อหาอันตรายทุกรูปแบบ; ทดสอบในเครื่องแล้ว ยังไม่ได้ deploy ไป AWS หรือ RunPod จริง

## v1.50.0 — เชื่อมรายการโมเดล RunPod และล้าง Provider ที่ว่าง

- เมื่อเปิด Studio ระบบให้ AWS เรียก `/v1/models` จาก RunPod ด้วย URL/Key ที่เก็บฝั่งเซิร์ฟเวอร์ แล้วบันทึกรายการโมเดลล่าสุด
- ลบ Provider ค่าเริ่มต้นที่ยังไม่มีคีย์/โมเดล และถอด RunPod Qwen Chat พร้อมลบเฉพาะรอบที่ระบุได้อย่างปลอดภัย
- เก็บ RunPod Image Provider, URL/Key และโมเดลภาพไว้; โมเดลภาพ/วิดีโอไม่แสดงเป็นตัวเลือกสำหรับแชท
- หากประวัติ Qwen แยกจากรอบอื่นไม่ได้ ระบบจะเก็บ Provider ไว้และแจ้งเตือน แทนการลบข้อมูลแบบคาดเดา

## v1.49.0 — คลังพรอมต์บันทึกถาวร ใช้ร่วมกันระหว่างแชทและ Studio

- เพิ่มคลังพรอมต์สำหรับช่องแชทและ Studio ภาพ/วิดีโอ: ตั้งชื่อ, ค้นหา, ใช้ทันที, แก้ไข และลบ
- เก็บ Prompt และ Negative prompt ไว้ฝั่งเซิร์ฟเวอร์; file store เขียนลง `DATA_DIR` ทันที และ PostgreSQL สร้างตาราง `saved_prompts` ให้อัตโนมัติ
- AWS Elastic Beanstalk ค่าเริ่มต้นเก็บข้อมูลนอกโฟลเดอร์แอปที่ `/var/app/support/ai-code-chat` จึงอยู่ต่อเมื่อ Deploy โค้ดใหม่บน Instance เดิม
- File store รองรับ Instance เดียว; หากเปลี่ยน/แทน Instance หรือใช้หลาย Instance ควรใช้ PostgreSQL เพื่อไม่ให้ข้อมูลแยกหรือหายตามอายุเครื่อง

## v1.48.0 — เอา RunPod Qwen Chat ออกและลบเฉพาะรอบของมัน

- เอาปุ่มสร้าง RunPod Qwen Chat และ Chat gateway ออกจากเว็บไซต์/Bridge
- ลบ Provider Qwen Chat ผ่านการยืนยัน จะลบเฉพาะ prompt/คำตอบและ Run ที่ผูกกับรอบ Qwen; รอบอื่นกับ Provider ภาพคงอยู่
- เพิ่ม `runpod/cleanup-chat-ai.sh` สำหรับลบเฉพาะ Qwen/Ollama Chat บน RunPod แล้วเปิด ComfyUI โหมดภาพกลับ โดยเก็บโมเดลภาพและไฟล์งาน
- ยังไม่ได้ติดตั้งโมเดลวิดีโอ; แนะนำ LTX-2.3 FP8 ก่อนทดสอบบน GPU จริง

## v1.46.0 — แสดงสถานะทำงานจริงแบบกระชับ

- เอาการ์ด `AI Activity · ลำดับการทำงาน` และรายการขั้นตอนที่ซ้ำกับสถานะแชทออก
- ระหว่าง Run แสดงแถบสถานะขนาดเล็ก: โมเดล, เวลาที่ผ่าน, จำนวน API Request และเหตุการณ์ล่าสุดจาก Stream
- Tool Call, ผลลัพธ์ และ diff ไฟล์ยังแสดงจากเหตุการณ์จริง; ซ่อนสถานะแถบเมื่อ Run จบ
- แสดงข้อความแผนของโมเดลตามปกติ ไม่ย้ายไปเป็นรายการกิจกรรมที่อาจดูเหมือนทำเสร็จแล้ว

## v1.44.1 — RunPod ใช้ Qwen v23 เป็นโมเดลภาพตัวเดียว

- ลบตัวเลือกและโปรไฟล์โมเดลภาพเดิมออกจาก runtime config และ Studio classifier
- Quickstart ตรวจ checkpoint Qwen ที่มีอยู่แล้วและตั้ง runtime ให้เปิดเฉพาะ Qwen v23 โดยไม่ดาวน์โหลดโมเดลเพิ่ม
- ไฟล์ checkpoint เก่าบน Network Volume ไม่ถูกลบอัตโนมัติ

## v1.40.0 — GPU Provider แบบไม่ผูกชื่อโมเดล

- กล่อง **🔌 เชื่อม GPU** รองรับหลาย Endpoint เพิ่ม/แก้/ลบได้ พร้อม Pod ID หรือ URL, พอร์ต, Key, Timeout และเพดาน Steps/CFG/Seconds/ขนาดภาพราย Endpoint
- Studio โหลดรายการจาก `GET /v1/models` และใช้ metadata จำแนกชนิดก่อนค่าที่ผู้ใช้กำหนดต่อโมเดล และใช้ชื่อเป็น heuristic สำรอง; โมเดลที่ไม่รู้จักยังอยู่ในกลุ่ม “อื่นๆ” และกำหนดชนิดเองได้
- รองรับ `defaults` / `max_seconds`, ขนาดภาพและวิดีโอแบบ WxH, ภาพผลลัพธ์แบบ URL และวิดีโอที่ตอบ MP4/URL ทันทีหรือใช้ job polling
- Provider “RunPod Image” เดิมถูกย้ายเป็น GPU Endpoint อัตโนมัติ โดยคง Key ที่ผูกกับ Base URL เดิมไว้
- เพิ่มสัญญาการเชื่อมต่อใน `GPU_PROVIDER_CONTRACT_TH.md`; รองรับ RunPod proxy ทุกพอร์ตผ่าน `*.proxy.runpod.net`
- การตรวจสอบอัตโนมัติ: `npm test` และ `npm run check`; ยังต้องทดสอบกับ GPU Pod จริงก่อนใช้งาน production

## v1.39.0 — เชื่อม GPU ง่ายขึ้น + ถอด AI local (Coding) ออก

- **กล่อง “🔌 เชื่อม GPU” ใน Studio** (แยกจากหน้าตั้งค่า Provider): มีแค่ 2 แถว อย่างละ **ลิงก์ + Key**
  - **ภาพ · RunPod GPU Endpoint** — ใส่ลิงก์เต็มหรือแค่ Pod ID ก็ได้ (แอปเติม `https://<POD>-8001.proxy.runpod.net/v1` ให้) แล้วใช้โมเดลที่กำหนดใน endpoint
  - **สลับหน้า (ภาพ / วิดีโอ) · FaceFusion** — ลิงก์ Worker + Key
  - กด “บันทึก & ทดสอบ” ครั้งเดียวได้ทั้งบันทึกและเช็กว่าเชื่อมต่อได้ + เจอโมเดลบน Pod หรือไม่
  - เปลี่ยนลิงก์ต้องใส่ Key ใหม่ (กัน Key ติดไปผิดโฮสต์)
- เอาพรีเซ็ต `RunPod Coding` / `RunPod Image` / `FaceFusion Cloud` ออกจากหน้าตั้งค่าขั้นสูง (ย้ายมาอยู่ในกล่องข้างบน)
- **ถอด Local AI สำหรับเขียนโค้ด:** ลบ `coding_gateway.py`, `gpu_preflight.py`, `quickstart.sh`, ส่วน vLLM/Coding ใน `setup.sh` `start.sh` `stop.sh` `.env.example` และตัวทดสอบ Coding ใน Diagnostics/Self-test; `start.sh` เหลือโหมด `image` โหมดเดียว
- **Pod ภาพ:** ใช้ checkpoint ภาพบน Pod; ใน v1.44.1 เปลี่ยน runtime ให้ใช้ Qwen Rapid AIO v23 เพียงโมเดลเดียว
- ลบเอกสารของชุด Coding เดิม: `PHASE3_OPERATIONS_TH.md`, `MODEL_SOURCES.md`, `QUICKSTART_TH.md` (`PHASE_LOG.md` เก็บไว้เป็นประวัติ)

## v1.38.0 — ตรวจโค้ดหลังเขียนให้จับ "ลบของเดิมแล้วลืมเขียนทดแทน" ได้

**ที่มา:** เคสไฟล์เกม v2 ที่ AI เขียนทับทั้งไฟล์ — ลบ `KC`/`KA`/`KJ`/`chain` ทิ้งแต่ยังมีโค้ดเรียกใช้ → หน้าพังตั้งแต่โหลด แต่ระบบเดิมโชว์ ✓ "ผ่านทั้งหมด" เพราะตรวจแค่ไวยากรณ์ (`node --check`) ทำให้ทั้ง AI และผู้ใช้เข้าใจว่าปลอดภัย

- **ตัววิเคราะห์ใหม่ `code-analysis.mjs`** (ใช้ `acorn` อ่านโครงสร้างโค้ด ไม่รันโค้ดของ AI เลย จึงไม่เปิดช่องโหว่ให้ `local_run` ที่ปิดไว้):
  - `✗` ใช้ชื่อที่ไม่มีการประกาศ (ตัวแปร/ฟังก์ชัน/ค่าคงที่/handler `onclick="..."`) → จะเกิด `ReferenceError` ตอนรัน; ถ้าชื่อนั้นเคยมีในเวอร์ชันก่อนหน้าจะระบุว่า "ถูกลบโดยไม่ได้เขียนทดแทน"
  - `⚠` ฟังก์ชันที่เขียนเพิ่มแต่ไม่มีใครเรียก (เช่น ฟิสิกส์ผ้าที่เขียนไว้แต่ไม่เคยต่อเข้าลูปหลัก)
  - `⚠` ชื่อระดับบนสุดที่หายไปจากเวอร์ชันก่อนหน้า / ไฟล์หดเกิน 30% / เขียนทับทั้งไฟล์ใหญ่ด้วย `content` แทน `edits`
  - `⚠` คอมเมนต์เลื่อนงาน ("TODO", "ทำทีหลัง", "เวลาไม่พอ" ฯลฯ) ในบรรทัดที่เพิ่งเขียน
- หัวข้อผลตรวจระบุตรง ๆ ว่า **"วิเคราะห์โค้ดเท่านั้น ยังไม่ได้รันโปรแกรมจริง"** — ✓ ไม่ได้แปลว่าฟีเจอร์ทำงาน
- `⚠` ขวางการจบงานอัตโนมัติ (`canAutoFinish`) เหมือน `✗` เพื่อให้โมเดลดูอีกรอบก่อนรายงานว่าเสร็จ
- พรอมต์เครื่องมือ `local_write_files` และ `autonomy` เพิ่มกติกา: ไฟล์เดิมเกิน ~8 KB ใช้ `edits`, ห้ามลบของที่ยังมีคนใช้, รายงานตรง ๆ ว่าอะไรทำแล้ว/ยังไม่ได้ทำ
- **แก้บั๊กจริงใน v1.37.0:** `server.js` เรียก `syncAgentProgressMirror()` ซึ่งไม่เคยถูกประกาศ (ตัวที่มีจริงคือ `syncAgentProgress`) ทำให้การสำรอง `.agent/PROGRESS.md` เข้า Project Memory ล้มเหลวทุกครั้งพร้อมคำเตือนปลอม — ตัวตรวจใหม่จับได้เอง
- ต้อง `npm install` หลังอัปเดต (เพิ่ม dependency `acorn`; ถ้าไม่มี ระบบข้ามการวิเคราะห์ใหม่แต่ยังตรวจไวยากรณ์ตามเดิม)
- **ข้อจำกัด:** จับได้เฉพาะความผิดที่เห็นจากโครงสร้างโค้ด ไม่จับตรรกะผิด เช่น ลำดับ index ข้อต่อไม่ตรง, ใส่ค่าผิดแกน, ท่าชักดาบไม่ขยับจริง — งานแบบนั้นยังต้องแบ่งเป็นรอบเล็กและทดสอบด้วยตาในเบราว์เซอร์

## v1.30.1 — FaceFusion Cloud GPU

- เพิ่ม Provider **FaceFusion Cloud GPU** ใน Studio: ส่งภาพใบหน้าต้นทางและภาพเป้าหมายไปยัง Worker ที่ใช้ FaceFusion บน GPU Cloud
- รองรับเป้าหมายเป็นภาพ PNG/JPG/WebP หรือวิดีโอ MP4/WebM สูงสุด 128 MB; รับผลลัพธ์กลับเข้า Feed ใน Studio (รอบนี้เปิด `face_swapper`; ยังไม่เปิด `face_enhancer` / `lip_syncer` เป็นโหมดแยก)
- เพิ่ม `facefusion-worker/` ซึ่งเป็น FastAPI + Docker CUDA wrapper พร้อม API key, health check, รายชื่อโมเดล และคิวประมวลผล GPU แบบทีละงาน
- เพิ่มคู่มือ `FACEFUSION_CLOUD_SETUP_TH.md` สำหรับสร้าง Worker image, เปิดบน GPU Cloud และเชื่อม Base URL / API Key ในแอป
- ต้องมี GPU Cloud Worker ที่ deploy แล้วก่อนใช้งานจริง; ตัวแอปไม่ใช้ GPU ของ iPad และไม่ได้เปิด GPU Cloud ให้อัตโนมัติ

## v1.30.0 — Studio: โหมดสลับใบหน้า + Provider เพิ่มอีกหลายเจ้า

- แท็บ **🎭 สลับหน้า** ใน Studio: เลือก ① ใบหน้าต้นทาง และ ② ภาพเป้าหมาย (แตะช่อง / ลากวาง / ปุ่ม "🎭 ใบหน้า" "🎯 เป้าหมาย" ที่ผลงานเดิม) แล้วกด "สลับหน้า" — ต้องติ๊กยืนยันสิทธิ์การใช้ใบหน้าทุกครั้ง (เซิร์ฟเวอร์ตรวจซ้ำ)
- รันโมเดลจากที่อื่นได้ 2 แบบ
  - **โมเดลสลับหน้าเฉพาะทาง** ผ่าน **Replicate** (`codeplugtech/face-swap`, `noahgsolomon/face-swap` หรือพิมพ์ `owner/name` เอง) และ **fal.ai** (`half-moon-ai/ai-face-swap/faceswapimage`, `fal-ai/face-swap`)
  - **โมเดลแก้ภาพทั่วไป** ผ่าน OpenAI-compatible (`gpt-image-*` ฯลฯ) และ Google Gemini (`gemini-*-image`) โดยส่งภาพ 2 ใบ + คำสั่งสลับหน้า
- Provider ชนิดใหม่ `replicate` และ `fal` (ใช้เฉพาะ Studio; ถูกซ่อนจากตัวเลือกโมเดลแชทเขียนโค้ด)
- เพิ่มเทมเพลต Provider แชท: Together, Fireworks, Cerebras, SambaNova, NVIDIA NIM, Hugging Face, SiliconFlow, Moonshot (Kimi), Z.ai (GLM), Alibaba Qwen (DashScope), Perplexity, Cohere, DeepInfra, Novita, Hyperbolic, Nebius, Vercel AI Gateway, Ollama Cloud — พร้อม env key และโฮสต์ที่อนุญาต; วางคีย์ช่องเดียวตรวจจับ `nvapi-` `hf_` `r8_` ได้
- ดูรายละเอียดและข้อควรระวังใน `FACE_SWAP_GUIDE_TH.md`

## v1.29.0 — Studio: เจนภาพ / เจนวิดีโอ / ภาพอ้างอิง

- ปุ่ม **🎨 Studio** (แถบบนและแถบด้านข้าง) เปิดพื้นที่แชทสำหรับเจนภาพและวิดีโอแยกจากแชทเขียนโค้ด
- สลับ **ภาพ / วิดีโอ**, เลือก Provider + โมเดล (กด "โหลดโมเดล" ระบบกรองเฉพาะรุ่นเจนภาพ/วิดีโอให้), เลือกสัดส่วน จำนวนภาพ ความยาววิดีโอ
- **อัปภาพอ้างอิง** (PNG/JPG/WebP สูงสุด 8 ภาพ, 12 MB/ภาพ) ด้วยปุ่ม ลากวาง หรือวางจากคลิปบอร์ด; ปุ่ม "ใช้เป็นภาพอ้างอิง" ที่ผลลัพธ์เพื่อแก้ต่อเนื่อง; วิดีโอใช้ภาพแรกเป็นเฟรมเริ่มต้น
- รองรับ OpenAI-compatible (`/images/generations`, `/images/edits`, `/videos`; ถ้า Gateway ไม่มี `/images/*` จะลอง `chat/completions` แบบ modalities) และ Google Gemini / Imagen / Veo; Anthropic ไม่มี API เจนภาพ/วิดีโอ
- งานรันเบื้องหลัง (ไม่ติด timeout ของ proxy) ผลลัพธ์และภาพอ้างอิงเก็บใน `DATA_DIR/studio/` ในพื้นที่ส่วนกลาง (สูงสุด 150 งาน) ใช้คีย์เดิมที่บันทึกบนเซิร์ฟเวอร์ ไม่ส่งคีย์กลับเบราว์เซอร์
- ไฟล์ใหม่: `studio.js`, `public/studio-utils.mjs`, `test/studio.test.mjs`

## v1.28.2 — ลบ Project Lock

- เอา Project Lock (lease/heartbeat/owner) ออกจากเส้นทาง Run และเส้นทางโปรเจกต์ทั้งหมดตามคำขอของผู้ใช้ ข้อความ "โปรเจกต์นี้กำลังถูกแก้ไขจากอีกแชท/เซิร์ฟเวอร์" จึงไม่เกิดขึ้นอีก
- ยังคงอยู่: การเรียงคิวเขียนภายใน process เดียว, การกันลบโปรเจกต์ขณะ AI ทำงาน, Resume Claim, path/secret guard และ Snapshot
- ข้อแลกเปลี่ยน: ถ้าเปิดสองแชท/สองเครื่องแก้โปรเจกต์เดียวกันพร้อมกัน ระบบจะไม่กันให้อีก
- เมธอด store ของ Lock และตาราง `project_locks` ยังอยู่แต่ไม่ถูกเรียกใช้


AI coding workspace ที่รับโปรเจกต์ผ่านไฟล์ ZIP เท่านั้น ผู้ใช้เลือก ZIP ให้ AI อ่าน/แก้ไฟล์ใน workspace และดาวน์โหลด ZIP เวอร์ชันใหม่ได้ ใช้รหัสผ่านเดียวสำหรับทุกคน โดยข้อมูลแชท โปรเจกต์ และการตั้งค่าจะอยู่ในพื้นที่ส่วนกลางชุดเดียวกัน

## ความสามารถหลัก

- อัปโหลด ZIP เพื่อสร้างโปรเจกต์ใหม่ (เริ่ม v1) หรือทำงานต่อจากโปรเจกต์เดิมโดยสำรอง Snapshot ก่อนแทนที่
- ลบโปรเจกต์พร้อม Snapshot, Memory, Workspace และแชทที่ผูกอยู่ได้ รวมถึงลบ Snapshot รายเวอร์ชัน
- AI อ่าน ค้นหา และแก้ไฟล์จริงใน ZIP ผ่านเครื่องมือ local workspace
- ดาวน์โหลด ZIP หลังแก้เสร็จ พร้อม Project Version Vault, Restore, Diff และ Project Memory
- ทุก session ที่ผ่านรหัสเดียวกันใช้พื้นที่ข้อมูล `shared` ชุดเดียวกัน
- API Key ของ Provider ถูกเข้ารหัสก่อนจัดเก็บบนเซิร์ฟเวอร์ และไม่ส่งค่าคีย์กลับไปยังหน้าเว็บ

## รันในเครื่อง

ต้องใช้ Node.js 22 ขึ้นไป

```bash
npm install
npm start
```

เปิด `http://localhost:3000` แล้วตั้งค่า Provider/API Key จากหน้าเว็บ หรือกำหนดคีย์ผ่าน environment variable ของ Provider
ก่อนเริ่มเซิร์ฟเวอร์ ให้ตั้ง `ADMIN_USERNAME` และ `ADMIN_PASSWORD` ใน environment ของระบบที่ใช้รันแอป (`APP_PASSWORD` รองรับเป็นค่าเก่าสำหรับย้ายระบบ)

## Deploy บน AWS Elastic Beanstalk (ZIP)

แพ็กเกจนี้เตรียมค่าเริ่มต้นสำหรับ Elastic Beanstalk ไว้แล้ว ไม่ต้องสร้าง PostgreSQL หรือกรอก `DATABASE_URL`, `SESSION_SECRET` หรือ `DATA_KEY` เอง แต่ต้องกำหนด `ADMIN_USERNAME` และ `ADMIN_PASSWORD` ใน Environment properties ก่อนเปิดเว็บ

1. สร้างหรือเลือก Environment แบบ **Node.js 22 หรือใหม่กว่า** บน Elastic Beanstalk
2. แตก ZIP แล้วบีบอัดไฟล์ทั้งหมดจากภายในโฟลเดอร์โปรเจกต์ใหม่ โดยให้ `package.json`, `server.js`, `Procfile`, `.ebextensions/` และ `.platform/` อยู่ที่ระดับบนสุดของ ZIP
3. ไปที่ Elastic Beanstalk → Environment → **Upload and deploy** แล้วเลือก ZIP นั้น
4. เมื่อสถานะ Health เป็น Green ให้เปิด URL ของ Environment เพื่อเข้าหน้าผู้ใช้ทั่วไป หรือเปิด `/admin` แล้วลงชื่อแอดมินและตั้งค่า AI Provider/API Key

ระบบจะสร้าง `SESSION_SECRET` ให้อัตโนมัติครั้งแรกและเก็บไว้ใน `DATA_DIR` พร้อมใช้ File Store แทน PostgreSQL โดยอัตโนมัติ ค่าเริ่มต้นของ EB อยู่ที่ `/var/app/support/ai-code-chat` และ Workspace อยู่ในโฟลเดอร์เดียวกัน ไม่ต้องกรอกรหัสฐานข้อมูลหรือค่าลับของเซิร์ฟเวอร์เอง

`ADMIN_USERNAME` และ `ADMIN_PASSWORD` เป็นค่าที่ต้องกำหนดใน environment/secrets ของ hosting เอง; ห้ามใส่รหัสผ่านจริงลง ZIP หรือไฟล์โค้ด หากยังใช้ `APP_PASSWORD` เดิมอยู่ ระบบยังยอมรับได้เพื่อย้ายรุ่น แต่ควรกำหนดสองค่านี้ก่อนเปิดให้คนทั่วไปใช้

ผู้ใช้ทั่วไปเริ่มที่ 0 เครดิตและไม่มีสิทธิ์โหมด; แอดมินต้องออก invite ที่ระบุสิทธิ์ภาพ/วิดีโอ/สลับหน้าและเครดิตก่อนใช้งาน สิทธิ์ NSFW เป็นตัวเลือกแยก และตัวตรวจ moderation ต้องพร้อมสำหรับผู้ใช้ที่ไม่มีสิทธิ์ NSFW

หลังอัปเดตจากรุ่นที่แยกข้อมูลตามบัญชี GitHub ข้อมูลใหม่จะเริ่มอยู่ในพื้นที่ `shared`; ข้อมูลเดิมยังคงอยู่ในที่เก็บเดิม แต่ไม่ได้ถูกรวมเข้าพื้นที่ใหม่นี้โดยอัตโนมัติ

### ข้อควรรู้เรื่องการเก็บข้อมูล

โหมด ZIP นี้ออกแบบสำหรับ **Elastic Beanstalk แบบ Single Instance** เพื่อให้ติดตั้งง่ายและไม่ต้องตั้งฐานข้อมูล ข้อมูลแชท, Provider settings, Project Vault และไฟล์ Workspace จะถูกเก็บในดิสก์ของ EC2 และคงอยู่เมื่อ Deploy รุ่นใหม่ลง Instance เดิม แต่ AWS ระบุว่าดิสก์ในเครื่องจะไม่คงอยู่เมื่อ EC2 Instance ถูกยกเลิกหรือถูกแทนที่ ดังนั้นก่อนเปลี่ยน Instance หรือ Environment ให้ดาวน์โหลด/สำรองข้อมูลสำคัญไว้ก่อน โหมดนี้ไม่เหมาะกับการเพิ่มหลาย Instance หรือการเก็บข้อมูลที่ต้องทนต่อการเปลี่ยนเครื่องโดยไม่มีระบบสำรอง

`SESSION_SECRET` ถูกสร้างและเก็บอัตโนมัติในไฟล์ `.session-secret` ภายใน DATA_DIR เพื่อให้คีย์เข้ารหัสไม่เปลี่ยนทุกครั้งที่ Deploy อย่าลบไฟล์นี้หากยังต้องการอ่าน Provider settings เดิม

`DATABASE_URL` ยังรองรับเป็นตัวเลือกสำหรับผู้ที่ต้องการ PostgreSQL ภายหลัง แต่ ZIP นี้ตั้ง `STORAGE_DRIVER=file` เป็นค่าเริ่มต้น จึงไม่ใช้ฐานข้อมูลภายนอก ข้อมูลรหัสเชิญ/เครดิตและคลังพรอมต์อยู่ใน `DATA_DIR`; โหมดไฟล์คงอยู่เมื่อ deploy ลง Instance เดิม แต่ไม่ทนต่อการเปลี่ยน/แทน Instance และไม่รองรับหลาย Instance

## Deploy บน AWS Amplify Hosting (ทางเลือกเดิม)

หากจะใช้ Amplify แทน EB ยังต้องมี PostgreSQL และกำหนด `SESSION_SECRET`, `DATA_KEY`, `DATABASE_URL` และ `LOCAL_WORKSPACE_DIR` ใน Environment Variables ตามแนวทางเดิม เพราะ Amplify Compute ไม่ใช่พื้นที่เก็บข้อมูลถาวร

## ข้อจำกัด ZIP

- ZIP ค่าเริ่มต้น 512 MB (ปรับด้วย `LOCAL_WORKSPACE_MAX_ZIP_MB`)
- แตกไฟล์รวมค่าเริ่มต้น 2 GB (`LOCAL_WORKSPACE_MAX_TOTAL_MB`), ไฟล์เดี่ยว 1 GB (`LOCAL_WORKSPACE_MAX_FILE_MB`); ZIP32 รองรับรายการไฟล์ได้สูงสุด 65,535 รายการตามรูปแบบไฟล์
- ไฟล์และพาธที่เข้าข่าย secret เช่น `.env`, private key และ credential files จะไม่ถูกเปิดให้ AI อ่านหรือบันทึกออกจาก workspace
- งาน shell ในโปรเจกต์ปิดได้ด้วย `LOCAL_RUN_ENABLED=0`

## ตรวจโค้ดก่อน Deploy

```bash
npm install
npm run check
npm test
```

คำสั่ง `npm run build` ยังใช้สร้าง artifact สำหรับ Amplify Hosting ได้เมื่อจำเป็น

## Agent แบบ Model-Controlled และการใช้ API/Token

- ส่งชุดเครื่องมือทั้งหมดที่ Environment เปิดใช้งานให้โมเดลทุกครั้ง และปล่อยให้โมเดลเลือกเครื่องมือ ลำดับ จำนวนครั้ง และจังหวะการตรวจ/แก้ไขเอง
- ไม่บังคับรวบทุกงานเป็น batch เดียว ไม่ซ่อนเครื่องมือจากการเดาเจตนา ไม่บังคับอ่าน/เขียนครั้งเดียว และไม่สลับ Tool Calling เป็น File-Block Mode เอง
- ไม่มีเพดานจำนวนรอบ Agent, Model API Request, Retry หรือวงเงินเครดิตที่ใช้หยุดงานภายใน Agent; จำนวน Token/Output ตั้งได้ตามความสามารถของ Provider/Model และข้อจำกัด Context จริงของปลายทาง
- เมื่อ Provider ระบุ transient HTTP/SSE status ชัดเจน (408/425/429/500/502/503/504) ระบบ Retry ต่อได้โดยไม่มีเพดานจำนวนครั้งภายใน Agent; เมื่อข้อความบางส่วนส่งมาแล้วจะต่อจากข้อมูลจริงที่ได้รับแทนการ replay ข้อความเดิม
- เมื่อ network/EOF ขาดโดยไม่ทราบว่า Provider รับคำขอหรือคิดค่าบริการแล้วหรือไม่ ระบบจะไม่ยิง Request ซ้ำแบบเดาสุ่ม แต่เก็บสถานะ/ข้อความบางส่วนเพื่อให้ทำต่อได้
- เครื่องมือ Project Vault, Memory, ประวัติแชท, tree/read/search และ read/write ทั้งหมดเปิดให้โมเดลเลือกใช้ได้ตามความเหมาะสม โดยยังป้องกัน secret, path traversal และข้อมูลของผู้ใช้อื่น
- `local_run` เป็นเครื่องมือที่ผู้ดูแลต้องเปิดเองใน Environment ที่มี sandbox/สิทธิ์ OS แยกจากเซิร์ฟเวอร์เท่านั้น; การปิด shell เป็นการป้องกัน Host ไม่ใช่การประหยัด Token

การเรียกโมเดลหนึ่งรอบอาจส่ง Tool Calls กลับมาหลายรายการได้; จำนวน Tool Call จึงไม่จำเป็นต้องเท่ากับจำนวน Model API Request. ตัวเลขเครดิตในหน้าสถิติเป็นเพียงประมาณการตามเรตที่ตั้งไว้ ไม่ใช่เพดานหรือการควบคุม billing ของ Provider.

### v1.27.5 — Request-aware Agent Runtime

- ตรวจรายการไฟล์ที่แนบใน `WORKSPACE_PRELOAD` และรายงาน Coverage ชัดเจน เพื่อให้ Agent รู้ว่าไฟล์ใดอยู่ใน Context เต็มแล้วและไฟล์ใดยังต้องอ่านเพิ่ม
- เมื่อ preload ครบ จะไม่ส่ง `local_tree`, `local_read`, `local_read_many`, `local_search` ไปให้โมเดลโดยไม่จำเป็น; ถ้ามีไฟล์ข้อความที่ไม่ได้ preload หรือ Provider แจ้ง Context Window เต็ม จะเปิดเครื่องมืออ่าน/ค้นกลับให้ทันที
- Project Memory, Active/Latest/Last Exported และดัชนีแชทถูกแสดงใน Context แล้ว จึงไม่เปิดเครื่องมืออ่านข้อมูลชุดเดิมซ้ำ; Project Vault tools เปิดตามเจตนางาน เช่น ดู Snapshot ทั้งหมด, อ่านไฟล์เวอร์ชันเก่า, เทียบ Snapshot, Restore หรือบันทึกความจำตามคำสั่งผู้ใช้
- เพิ่ม Diff อัตโนมัติจาก manifest/hash เทียบจุดเริ่ม Run แสดงไฟล์เพิ่ม/แก้/ลบ และแจ้งไฟล์ test/spec ที่เปลี่ยน โดยไม่ต้องเรียก `project_diff` หรือ `local_tree` เพียงเพื่อยืนยันรายการไฟล์ชุดเดิม
- ปรับ System Prompt ให้รวมการแก้หลายไฟล์/การบันทึก Progress และหลีกเลี่ยงการอ่านไฟล์ที่เพิ่งเขียนซ้ำ; ยังคงตรวจ Syntax, ทดสอบจริงเมื่อเปิด `local_run` และไม่ลดขั้นตอน QA ที่จำเป็น
- เพิ่ม Unit Tests สำหรับ preload coverage, tool selection, การเปิดเครื่องมือกลับหลัง Context Overflow และ Diff Summary

### v1.27.4 — Fix Agent prompt helper ReferenceError

- คืน helper `agentNote()`, `autonomy()` และ `efficiency()` ที่ถูกลบโดยไม่ตั้งใจระหว่าง refactor Agent ใน v1.27.3 แต่ยังมีการเรียกใช้จาก `buildSystem()` ของ `/api/chat`
- เพิ่ม Static QA ตรวจว่า helper ทั้งสามถูกประกาศก่อนใช้งาน เพื่อป้องกัน `ReferenceError` แบบเดิม

### v1.27.3 — Full Agent Capacity (ยกเลิกเพดาน AI แบบกำหนดเอง)

- ยกเลิกเพดาน `AGENT_MAX_STEPS`, จำนวน API Request, Retry สูงสุด และเพดานเครดิตที่ใช้หยุดงาน; Retry ข้อผิดพลาดชั่วคราวต่อไปได้จน Provider กลับมาทำงานหรือผู้ใช้กดหยุด
- ส่งประวัติแชท, รูป, tool calls, tool results, Project Memory, รายการไฟล์ และ source preload แบบเต็มตั้งแต่ต้น ไม่ย่อ/ตัดก่อนส่ง
- เมื่อ Provider ตอบกลับชัดเจนว่า Context Window เต็ม ระบบจะถอด preload/overview ที่ยังอ่านผ่าน Project Tools ได้ก่อน แล้วจึงย่อเฉพาะประวัติ/ผลเครื่องมือเก่า โดยเก็บคำสั่งและผลล่าสุด
- เมื่อ Provider หยุดคำตอบเพราะ Output Tokens เต็ม ระบบให้โมเดลต่อจากตำแหน่งล่าสุดอัตโนมัติ ไม่ให้ผู้ใช้ต้องพิมพ์ “ต่อ” เอง
- ลบการหยุด Agent เมื่อเรียก Tool เดิมด้วย input เดิมซ้ำ เพื่อให้โมเดลลองวิธีอื่น/ลองใหม่ได้ตามการวิเคราะห์ของตัวเอง
- เปลี่ยน System Prompt เริ่มต้นจากการบังคับประหยัด Token/ตอบสั้น เป็นเน้นคุณภาพ ตรวจงานจริง และไม่ข้ามขั้นตอนที่จำเป็น; ค่าที่ผู้ใช้ปรับเองยังคงเดิม
- ลบเพดาน 18 MB ที่แอบส่งให้ API ตอน Import ZIP; API, Workspace และ Base64 validation ใช้ขนาด ZIP ที่ตั้งจาก `LOCAL_WORKSPACE_MAX_ZIP_MB` ร่วมกัน และเก็บ Model ID ที่ Provider ส่งกลับมาครบโดยไม่ตัดที่ 300 รายการ
- ยกเลิกเพดานจำนวนไฟล์/จำนวนตัวอักษรใน `local_read_many`, `local_search`, `local_tree`, file preload, Project Memory และ stdout โดยปริยาย; ค่าขีดจำกัด Output/Workspace ที่กำหนดผ่าน ENV เป็นการดูแลทรัพยากร Host แบบ opt-in
- เพิ่ม ZIP import เป็น 512 MB, unpacked workspace 2 GB, ไฟล์เดี่ยว 1 GB; ปรับเพิ่มได้ด้วย ENV แต่ต้องสอดคล้องกับ RAM/ดิสก์และ JSON body limit
- Project Vault / Memory และไฟล์ที่ AI อ่านได้ยังคงไม่เปิดเผย secret; `local_run` ยังต้องเปิดด้วย `LOCAL_RUN_ENABLED=1` และควรใช้ OS/container sandbox ที่เหมาะสมก่อนเปิด

### v1.27.2 — Project Lifecycle และลด Request ที่สูญเปล่า

- **นำเข้า ZIP เป็นงานใหม่หรือทำต่อจากงานเดิม:** งานใหม่สร้าง Project ID แยกและเริ่ม `v1` โดยไม่สร้าง Snapshot ว่างคั่น; งานเดิมจะบันทึก Snapshot สำรองก่อนแทนที่ไฟล์
- **คัดลอกบริบทได้:** ตอนเริ่มงานใหม่เลือกคัดลอก Project Memory และประวัติแชท (ทำสำเนาไปโปรเจกต์ใหม่ ต้นฉบับยังอยู่) หรือเริ่มแบบสะอาด
- **ลบโปรเจกต์:** ลบ Project Registry, Snapshot ทั้งหมด, Project Memory, Workspace และแชทที่ผูกกับโปรเจกต์ โดยมีการยืนยันและป้องกันขณะมี Agent ทำงาน
- **ลบ Snapshot รายเวอร์ชัน:** ถ้าลบ Active Version จะกู้ Workspace ไปยัง Snapshot ล่าสุดที่เหลือก่อน; ไม่อนุญาตให้ลบ Snapshot สุดท้ายแยกเดี่ยว (ให้ลบทั้งโปรเจกต์แทน) และไม่ reuse เลขเวอร์ชันที่เคยออกไปแล้ว
- **ป้องกัน `path` หาย:** ตรวจ `files[]` ทุกช่องก่อนเขียนจริง ถ้าขาด `path` จะปฏิเสธทั้งชุดและไม่เขียนไฟล์บางส่วน โดยโมเดลเป็นผู้เลือกเองว่าจะใช้เครื่องมือกี่ครั้งและเมื่อใด
- **สถานะงานค้าง:** เมื่อเปิดแชทที่มี run ค้าง `running` จากการปิด/รีโหลดหน้า จะเปลี่ยนเป็น `interrupted` แทนการแสดงว่ายังทำงานอยู่
- **สถิติ Token:** ถ้า Provider ไม่ส่งข้อมูล usage จะไม่แสดงตัวเลขศูนย์ที่ทำให้เข้าใจผิด; แสดงเฉพาะค่าที่ Provider รายงานจริง

### แก้บั๊ก v1.27.1 — AI วนยิง API 7 รอบ

- **โหมดแก้ไฟล์อย่างเดียว:** `local_run` ปิดเป็นค่าเริ่มต้นทุก environment (เปิดได้ด้วย `LOCAL_RUN_ENABLED=1`) AI ไม่รัน/ไม่ทดสอบ เขียนแล้วส่งไฟล์เลย

- สาเหตุ: production ปิด `local_run` แต่ `local_write_files` ยังโชว์ `then_run` → AI เขียนสคริปต์เทสต์แล้วรอผล, ระบบเงียบ ไม่มีไฟล์ output → AI วนอ่านไฟล์ที่ไม่มีจนครบ 7 รอบ
- ซ่อน `then_run`/`timeout_sec` เมื่อ `local_run` ปิด + แจ้ง AI ใน system prompt ว่ารันเทสต์ไม่ได้ ให้ตรวจโค้ดเองแล้วตั้ง `done=true`
- ถ้ายังส่ง `then_run` มา จะได้ข้อความบอกชัดว่าไม่ทำงาน (เดิมเงียบ)
- Stall guard: เครื่องมือที่ error แล้วเรียกซ้ำด้วย input เดิม จะไม่ถูกส่ง และหยุดงานเมื่อ error ติดกัน 2 รอบ
- `maxTokens` เริ่มต้น 8000 → 16000 (กันงานถูกตัดกลางคันแล้วต้องพิมพ์ “ต่อ”)

`auto-finish` จะ **ไม่ทำงาน** เมื่อ: AI ไม่ได้ตั้ง `done`, ใช้ `then_run`, มี `✗`/ERROR/WARNING ในผลเขียน หรือยังมีขั้นตอนต่อ — กรณีเหล่านี้ทำงานแบบปกติ

### ตัวแปรที่ปรับได้

| ตัวแปร | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `LOCAL_WORKSPACE_MAX_ZIP_MB` | 512 | ขนาด ZIP import/export ที่รับได้ (เพิ่มได้ตามทรัพยากร Host) |
| `LOCAL_WORKSPACE_MAX_TOTAL_MB` | 2048 | ขนาดรวมหลังแตก ZIP |
| `LOCAL_WORKSPACE_MAX_FILE_MB` | 1024 | ขนาดไฟล์เดี่ยวใน Workspace |
| `PROJECT_VAULT_MAX_MB` | 512 | ขนาด Snapshot ZIP ต่อเวอร์ชัน (ปรับตามพื้นที่จัดเก็บ) |
| `JSON_BODY_LIMIT` | 768mb | เพดาน HTTP JSON body ต้องรองรับ Base64 ของ ZIP |
| `LOCAL_RUN_MAX_OUTPUT_MB` | ไม่จำกัดโดยปริยาย | ตั้งค่าเป็น MB เมื่อต้องการจำกัด stdout/stderr เพื่อป้องกัน RAM Host หมด |
| `LOCAL_WORKSPACE_MAX_MB` | 0 (ไม่จำกัด) | ตั้งโควตาพื้นที่ Workspace เมื่อจำเป็น |
| `LOCAL_RUN_CONCURRENCY` | 3 | จำกัดจำนวน shell process พร้อมกันเพื่อปกป้อง Host ไม่ใช่เพดานรอบ AI |
| `LOCAL_RUN_ENABLED` | 0 | ต้องเปิดเองเมื่อมี OS/container sandbox; ไม่ใช่ข้อจำกัดด้านโมเดล แต่เป็นขอบเขตความปลอดภัยของ Server |

### Agent แบบให้โมเดลควบคุมการทำงานเอง

- Agent ส่งชุดเครื่องมือทั้งหมดที่ Environment เปิดใช้งานให้โมเดลทุกครั้ง ไม่ซ่อนเครื่องมืออ่าน/ค้นหา/ดูประวัติ/จัดการเวอร์ชันจากการเดาคำสั่ง
- โมเดลเลือกเองว่าจะตรวจไฟล์ ค้นหา อ่าน เขียน แก้ทีละส่วน ทดสอบ หรือเรียกเครื่องมือซ้ำกี่ครั้งและในลำดับใด ไม่มีข้อบังคับให้รวมงานเป็น `local_write_files` ครั้งเดียวหรือใช้ workflow ตายตัว
- เมื่อ Stream ขาดหลังเริ่มส่งข้อความ ระบบจะเก็บส่วนที่ได้รับจริงและให้โมเดลต่อจากจุดเดิม; ถ้า Provider ส่ง transient status ที่ยืนยันได้แต่ยังไม่มีข้อความบางส่วน ระบบจะ Retry ตามรหัส HTTP โดยไม่มีกำหนดจำนวนครั้งภายใน Agent
- เมื่อ Tool ส่ง argument ผิดรูปแบบ ระบบจะแจ้ง error กลับไปในวงจร Tool เพื่อให้โมเดลแก้ไข แทนการทำให้ Run ล้มจากขั้นตอนแสดงรายละเอียด Tool
- ค่า Output Tokens ยังคงตั้งได้ตามความสามารถจริงของโมเดล/Provider; แอปไม่มีเพดานจำนวนขั้นตอนหรือ Model API Requests ภายใน Agent
- ปิด Agent (`agent: off`) เมื่อต้องการสนทนาอย่างเดียวโดยไม่ให้โมเดลเห็นเครื่องมือ


## v1.27.6 — Provider Stream Reliability

- รองรับ `reasoning_content` ของ MiniMax M3.1 Flash และเก็บกลับไปใน assistant tool-call history ตาม protocol เพื่อรักษาความต่อเนื่องของ reasoning
- ไม่นำ reasoning ภายในไปแสดงบนหน้าจอ; แสดงเพียงสถานะกำลังประมวลผล
- เมื่อ Provider ตอบรับ HTTP Request แล้ว จะไม่ยิงคำขอเดิมซ้ำอัตโนมัติหาก stream ขาดกลางทาง เพื่อป้องกัน Request ซ้ำที่อาจถูกคิดค่าบริการ; ความผิดพลาดก่อน Provider ตอบรับยัง Retry ได้ตาม transient policy
- บันทึก error message, HTTP status/code, phase, ระยะเวลา, retryable, provider accepted และ partial output ลง Run History พร้อมปกปิดข้อมูลลับ
- แยกคำขอที่ผู้ใช้ยกเลิกออกจากคำขอที่ล้มเหลว
- ไม่สร้าง Snapshot เมื่อ `local_write_files` ไม่มีการเปลี่ยนไฟล์จริง


## v1.27.7 — Runtime Version Indicator

- แสดงเลขเวอร์ชันในแถบแบรนด์ด้านซ้ายใกล้ชื่อ AI Code Chat
- หน้าเว็บอ่านเลขเวอร์ชัน UI จาก meta tag และตรวจเลขเวอร์ชันของ Server ผ่าน `/api/meta/version` ที่ตั้ง `Cache-Control: no-store`
- หาก UI และ Server คนละเวอร์ชัน จะแสดงทั้งสองเลขและใช้สีเตือน เพื่อช่วยตรวจจับกรณี Static UI กับ Backend Deploy ไม่ตรงกัน
- กดป้ายเวอร์ชันเพื่อตรวจสอบใหม่ได้; Tooltip แสดง Build ID (ถ้ามี) และเวลาเริ่มทำงานของ Server
- Build ID รองรับ `APP_BUILD_ID`, `GITHUB_SHA`, `CODEBUILD_RESOLVED_SOURCE_VERSION`, `SOURCE_VERSION` และ `COMMIT_SHA`
- Static Syntax QA ตรวจว่าเวอร์ชันใน `package.json` และหน้าเว็บตรงกัน

## v1.27.8 — แก้โครงสร้างแพ็กเกจ Deploy Root

- จัด ZIP ให้ไฟล์โปรเจกต์อยู่ที่ Root โดยตรง ไม่ซ้อนอยู่ใต้โฟลเดอร์ `ai-code-chat/`
- วาง `package.json`, `amplify.yml`, `Procfile`, `server.js` และ `public/` ในตำแหน่งที่ระบบ Deploy คาดไว้
- เพิ่ม Deployment Root QA เพื่อตรวจไฟล์จำเป็นและจับกรณีแพ็กโฟลเดอร์โปรเจกต์ซ้อนอีกชั้น
- ปรับ UI version และ Runtime package version ให้ตรงกันเป็น `1.27.8`


## v1.27.9 — Resume งาน Agent ที่ถูกหยุด

- เพิ่มการตรวจคำสั่งสั้น เช่น “ต่อ” / “ทำงานต่อ” แล้วเชื่อมกับ Run ที่หยุดค้างล่าสุด
- Resume ด้วย Agent mode, Project และคำสั่งต้นฉบับเดิม ไม่ส่งข้อความ “ต่อ” เป็นงานแชทธรรมดา
- เพิ่ม Checkpoint จาก Tool Events ที่สำเร็จ/ยังไม่ยืนยัน เพื่อป้องกันทำงานซ้ำ
- เพิ่มปุ่ม “ทำงานต่อจากจุดที่หยุด” ในแชท และแสดงปุ่มเมื่อเปิดแชทเก่าที่มีงานค้าง
- กู้กรณี v1.27.8 ที่ส่ง “ต่อ” เป็นแชทโหมด off โดยไม่มี Tool Calls
- เก็บ Project ID, ตำแหน่งข้อความต้นฉบับ และ Resume lineage ใน Run History
- เมื่อหยุดก่อนมีผลลัพธ์ จะเก็บข้อความต้นฉบับไว้ ไม่ลบออกจากประวัติหรือโยนกลับเป็นข้อความใหม่ในช่องพิมพ์


## v1.27.10 — Resume regression hardening
- คำสั่งสั้น ๆ เช่น `ต่อ` จะกลับไปยัง Run ที่หยุดล่าสุด โดยใช้คำสั่งต้นฉบับ โหมด Agent และ Project เดิม
- เพิ่มปุ่มทำงานต่อจากจุดที่หยุด และลบปุ่มเก่าหลังเริ่ม Run ใหม่เพื่อป้องกัน Resume ซ้ำ
- เก็บสถานะ Run/เหตุการณ์เครื่องมือเพื่อให้ตรวจงานที่เสร็จแล้วกับงานที่ยังไม่ยืนยันได้


## v1.27.11 — Composer Agent mode switch

- ย้ายตัวเลือก Agent/Chat-only จาก Sidebar มาไว้ข้างปุ่มแนบไฟล์บริบทและแชทใหม่ใน Composer
- เปลี่ยนเป็นสวิตช์เปิด/ปิดที่แสดงโหมดปัจจุบันและคำอธิบายก่อนส่งข้อความ
- คงค่าโหมดใน Server Settings และ LocalStorage เพื่อให้ไม่หายเมื่อสร้างแชทใหม่หรือรีโหลด
- ขณะ Run ทำงานจะปิดสวิตช์เพื่อป้องกันการเปลี่ยนโหมดกลางงาน
- Resume จะคืนโหมดของ Run เดิมและอัปเดตสถานะสวิตช์ให้ตรงกัน


## Model-Controlled Agent (ปรับปรุงใน v1.35.0)

Agent เปิดเผยเครื่องมือทั้งหมดที่ Environment รองรับให้โมเดลเห็นอย่างสม่ำเสมอ และปล่อยให้โมเดลตัดสินใจเองว่าจะเรียกอะไร เมื่อใด กี่ครั้ง และทำงานเป็นลำดับใด การอ่านซ้ำ การตรวจซ้ำ การเขียนเป็นชุดย่อย หรือการแก้ไขต่อจากผล Tool ทำได้ตามความจำเป็นของงาน ไม่มีนโยบายบังคับ one-batch หรือจำกัดจำนวนรอบภายในแอป

Runtime ยังตรวจสอบ path, ป้องกันไฟล์ secret, ใช้ Project Lock, บันทึก Snapshot และตรวจ syntax ตามเดิม ขอบเขตเหล่านี้เป็นการป้องกันข้อมูลและความสมบูรณ์ของ Workspace ไม่ใช่การบังคับวิธีคิดหรือวิธีเรียกเครื่องมือของโมเดล


## Live AI Activity และ Provider Stream Recovery (v1.27.14)

หน้าแชทจะแสดง Timeline จากเหตุการณ์จริงของ Server, Provider Stream และ Tool Calls พร้อมระยะเวลา, จำนวน Model API Requests/Tool Calls และเวลาที่ไม่มีข้อมูลใหม่จากโมเดล สำหรับงานซับซ้อน Agent จะแสดงแผนระดับสูงในคำตอบ Stream รอบเดิมโดยไม่เปิดเผย Chain of Thought และไม่สร้างคำขอวางแผนแยก ใน v1.35.0 ระบบ Retry ต่อได้เมื่อ Provider ส่ง HTTP/SSE error ที่ระบุ transient status ชัดเจน (408/425/429/500/502/503/504); หากข้อความเริ่มส่งมาแล้วจะเก็บส่วนที่ได้รับและให้โมเดลต่อจากจุดเดิม ส่วน network/EOF ที่ไม่ทราบว่า Provider รับคำขอหรือคิดค่าใช้จ่ายแล้วหรือไม่ จะไม่ replay โดยอัตโนมัติ

การสลับไปแท็บเบราว์เซอร์อื่นทำได้ตราบใดที่ไม่ปิดหรือรีโหลดแท็บ AI Code Chat; การสลับแชทภายในแอปยังถูกล็อกระหว่าง Run เพื่อป้องกัน State ของงานที่กำลังทำปะปนกัน


## v1.27.14 — Terminal Stream Failure Recovery (แนวทางเดิม; ปรับการต่อ Stream ใน v1.35.0)

- เมื่อ Stream แจ้ง Request failure ที่ `retryable=false` หน้าเว็บจะปิด Run ทันที ไม่รอ Socket/Heartbeat ที่อาจค้าง และไม่เรียก Model API ซ้ำ
- แยก Heartbeat ของ Server ออกจากสัญญาณข้อมูลของ Provider ให้ชัดเจน
- เมื่อเปิดแชทเก่า จะกู้สถานะ Run ที่มี `api_request_error` แบบไม่ Retry ได้เป็น `failed` แทน `running`/`interrupted`
- อธิบาย `ERR_INCOMPLETE_STREAM` ว่าไม่ได้รับสัญญาณจบคำตอบ และไม่ยืนยันความสำเร็จ
- เพิ่ม Unit/Integration tests สำหรับ terminal failure และ recovery

## v1.27.15 — แสดงแผนใน Activity และแยกแผนออกจากข้อความแชท

- แยกแผนสาธารณะ 2–6 ขั้นตอนออกจากเนื้อหาคำตอบ และแสดงเป็นรายการใน AI Activity โดยไม่ส่ง Model API เพิ่ม
- ระบุชัดเจนว่าแผนที่โมเดลแจ้งเป็นเพียงแผน ไม่ใช่หลักฐานว่าทำขั้นตอนนั้นเสร็จแล้ว
- เปลี่ยนชื่อสถานะ Stream ให้สื่อว่าได้รับข้อมูลจากโมเดล ไม่ทำให้เข้าใจว่าโมเดลกำลังแก้ไฟล์
- เมื่อ AI Agent จบ Run โดยไม่มี Tool Calls ให้แจ้งว่าไม่มีหลักฐานการอ่าน/แก้ไขไฟล์ แทนการแสดงว่าเสร็จสิ้นการพัฒนา
- ปรับคำสั่ง Agent ไม่ให้จบงานหลังพิมพ์แผน แต่ต้องดำเนินการด้วยเครื่องมือในรอบเดิมเมื่อเป็นงานแก้ไขโปรเจกต์

## v1.27.16 — Sidebar vertical-only scrolling and chat copy controls

- ล็อก Sidebar ด้านซ้ายให้เลื่อนได้เฉพาะแนวตั้ง ปิด horizontal overflow และป้องกันการเลื่อนแนวนอนล้นออกนอกหน้า โดยข้อความยาวใน Controls/รายละเอียดจะตัดบรรทัดแทนการขยายความกว้าง
- เพิ่มปุ่ม `คัดลอก` ให้ข้อความที่ผู้ใช้ส่งและคำตอบของ AI ทั้งในแชทปัจจุบันและเมื่อเปิดประวัติแชท
- คัดลอกเฉพาะข้อความดิบของข้อความนั้น ไม่รวมปุ่ม, badge ไฟล์แนบ, AI Activity, Tool UI หรือข้อความตกแต่ง
- รองรับ Clipboard API และ fallback ผ่าน textarea สำหรับเบราว์เซอร์ที่ไม่มี Clipboard API/บริบทไม่ปลอดภัย พร้อมแจ้งผลการคัดลอก
- ไม่เพิ่ม Model API Request และไม่เปลี่ยนการทำงานของ Agent/Resume



## v1.27.17 — Run safety and recovery

- Project locks now use a 2-minute renewable lease by default (configurable with `PROJECT_LOCK_TTL_MS`, bounded to 1–10 minutes) and renew approximately every 30 seconds. A crashed instance therefore leaves a stale lock for at most the lease window, rather than the former 40 minutes.
- Lock renewal is serialized; uncertain renewal fails closed and aborts the Agent before the next write-capable tool. Write tools also verify/renew the owner immediately before execution.
- Resume source Runs are claimed atomically in PostgreSQL (`run_resume_claims`) or the single-instance file store. The pre-request claim is a renewable 2-minute lease (configurable with `RESUME_CLAIM_TTL_MS`); if the server crashes before the first Model API attempt, it expires. Immediately before the first attempt, the claim is durably finalized and the source can no longer be resumed again. A failure before any attempt releases the provisional claim; the browser marks the source as consumed only after server confirmation.
- Client-observed disconnects and incomplete streams settle in-flight Request counts as `unknown`, not `failed` or `cancelled`. This prevents falsely claiming that the Provider rejected a request; the Provider may already have accepted or billed it.
- No telemetry Model API Requests were added. `local_run` remains disabled by default.

Operational note: file-store mode is for a single app instance only. Multi-instance deployments should use PostgreSQL so Project Lock leases and Resume claims are shared atomically across instances.

เพิ่มเติม v1.27.17: `fetch failed`, `Load failed`, socket reset/timeout, การยกเลิกระหว่าง Request และ Stream ที่ไม่มี terminal event จะถูกแยกเป็น `unknown` เมื่อไม่ทราบว่า Provider รับ/คิดค่าใช้จ่ายหรือไม่ และจะไม่ Replay อัตโนมัติ ส่วน HTTP error response ที่ได้รับชัดเจนก่อน Stream (เช่น 429/503) ยังผ่าน retry policy เดิมได้เมื่อเข้าเงื่อนไข transient และไม่มีข้อมูล Stream บางส่วน


## Provider Stream Safety (v1.27.18)

- Provider payload silence is tracked separately from the application's NDJSON heartbeat. SSE comment heartbeats do not count as new model output.
- By default, the UI receives a warning after 90 seconds without provider payload; the upstream stream is cancelled as `ERR_PROVIDER_STREAM_STALLED` after 8 minutes. These are configurable with `PROVIDER_STREAM_WARNING_MS` and `PROVIDER_STREAM_IDLE_TIMEOUT_MS` (the idle timeout must be greater than the warning threshold).
- Completion is provider-specific: OpenAI-compatible streams accept `[DONE]` or a non-empty `finish_reason`; Anthropic requires `message_stop`; Gemini requires a candidate `finishReason`. EOF without the provider's terminal signal is incomplete, never silently marked complete.
- Network/connection/stream-body/EOF/idle-timeout failures are treated as ambiguous outcomes. They are not automatically retried because the Provider may already have accepted or billed the request. Automatic retry is limited to explicit HTTP responses with transient status codes (408, 425, 429, 500, 502, 503, 504) that pass the existing retry policy.
- Project Lock renewal retries transient storage-operation errors with a short bounded backoff. A definitive `false` renewal (expired lease or different owner) is not retried, and file writes remain fail-closed unless ownership can be confirmed.
- Run checkpoints are saved with the existing chat autosave path every 30 seconds while the SSE connection is alive. They include bounded partial output and activity/request metadata. This improves recovery after a page closes, but it is not a background worker: an active provider stream cannot continue after the server process or HTTP request is terminated.

No extra Model API Request is made for monitoring, checkpointing, or recovery metadata. Checkpoint saves are ordinary authenticated chat-storage writes.


## v1.27.19 — Complete Chat Archive

- ให้ `history` เป็นแหล่งหลักของข้อความใน Markdown; `view` ใช้เสริม Tool/Activity/หมายเหตุ และแสดงรายการที่จับคู่กับ history ไม่ได้ จึงไม่ทิ้งข้อความเมื่อ view มีข้อมูลเพียงบางส่วน
- ส่งออก Run/Event ทุกเหตุการณ์ที่ยังอยู่ใน Store ไม่ตัดเหลือ 100 Event ในขั้นตอน Export พร้อมเก็บ diagnostic fields และข้อความตามขอบเขตที่ Server บันทึก
- ขยายขอบเขตข้อความ Event ที่ Server บันทึก (summary 8,000, output 20,000, error/reason 8,000 ตัวอักษร) และคง Event ทั้งลำดับไว้
- ตั้งแต่ v1.27.19 เก็บ metadata ภาพแนบ (ชื่อ/MIME/ขนาด) ในประวัติแชท แต่ไม่เก็บ base64 ลงฐานข้อมูล; ข้อมูลภาพของแชทจากเวอร์ชันก่อนหน้าอาจถูกลบ `images[]` ทั้งชุดและกู้คืนไม่ได้; ZIP จะฝังภาพจริงได้เฉพาะเมื่อ Store มี payload ต้นฉบับอยู่แล้ว
- เพิ่ม `manifest.json` ที่มีจำนวน chats/messages/view items/runs/events/attachments และ byte size + CRC32 ของทุกไฟล์ใน ZIP (ไม่รวม manifest เอง)
- รวม Checkpoint, สถานะล่าสุด, Provider activity และ partial output ที่มีอยู่ใน Run history ใน JSON/CSV/Markdown
- ไม่มีการเพิ่ม Model API Request; การส่งออกยังใช้ Endpoint เดียวและจำกัด ZIP ที่ 128 MiB

## v1.28.1 — Write safety, Run history fidelity และ Host-capacity guards

- **Project Lock:** `local_write_files` ยืนยัน/ต่ออายุ Lock ทันทีก่อนแตะไฟล์ (ไม่มี `await` คั่นก่อนเขียน) และยังตรวจซ้ำหลังเขียนตามเดิม
- **ไฟล์ลับ:** AI และ `/api/local/save` สร้าง/แก้/ลบ `.env`, private key, credential files (รวมกรณี symlink ที่ชี้ไปไฟล์ลับ) ไม่ได้ ทั้งชุดจะถูกปฏิเสธโดยไม่เขียนไฟล์ใดเลย; `.env.example` ยังเขียนได้ หากต้องแก้ไฟล์ลับให้แก้ใน ZIP เอง
- **เขียนเป็นชุดแบบ all-or-nothing:** ตรวจและคำนวณเนื้อหาทุกไฟล์ก่อนแตะดิสก์ แล้ว commit พร้อม rollback หากไฟล์ใดล้มเหลว จึงไม่เหลือสถานะเขียนครึ่งชุด (`edits` ของ path เดียวกันหลายรายการยังต่อเนื่องตามลำดับ)
- **ประวัติ Run:** `PUT /api/chats/:id` เก็บฟิลด์เสริมของ Event (เช่น `state`, `label`, `detail`, `kind`, `fromRunId`, `requestFailure`) แทนการทิ้ง โดยกรองชื่อคีย์และจำกัดความลึก/จำนวน/ความยาว
- **Host-capacity guards (ปรับด้วย env, 0 = ปิด):** `MAX_PROJECTS_PER_USER` (ค่าเริ่มต้น 100), `USER_VAULT_MAX_MB` (ค่าเริ่มต้น 0 = ไม่จำกัด; Snapshot สำรอง/ย้อนสถานะไม่ถูกโควตาบล็อก), `HEAVY_OPS_PER_MINUTE` (ค่าเริ่มต้น 30 ต่อ Guest และ 3 เท่าต่อ IP; ตอบ 429 พร้อม `Retry-After`)
- **ข้อจำกัด:** Rate limit เก็บในหน่วยความจำของโปรเซส (Instance เดียว) และ Guest ล้างคุกกี้เพื่อขอตัวตนใหม่ได้ จึงไม่ใช่การป้องกันเต็มรูปแบบ; หากเปิดสาธารณะควรตั้ง `USER_VAULT_MAX_MB`, เฝ้าดูพื้นที่ดิสก์ และใช้ WAF/Rate limit ระดับโครงสร้างพื้นฐานเพิ่ม
- ไม่มีการเพิ่ม Model API Request

## Chat Display: Claude-style Work Stream (v1.37.0)

ปรับ UI/UX ฝั่งแชทให้เห็นการทำงานชัดขึ้น: Markdown เต็มรูปแบบ, โค้ดบล็อกพร้อม highlight/เลขบรรทัด/ย่อ-ขยาย, Tool Call แบบแถวพับได้พร้อมไอคอนและเวลา, กลุ่มเครื่องมือ, Diff มีเลขบรรทัด. รายละเอียดดู `VERSION_DISPLAY.md` (v1.37.0).

## Live Agent Activity & Code Diff (v1.36.0)

หน้าแชทแสดงสถานะปัจจุบัน, Timeline ของเหตุการณ์จริงพร้อมเวลา, Tool Call และรายละเอียด Input ที่ไม่เปิดเผยเนื้อหาไฟล์ลับ สำหรับการเขียน Workspace ระบบจะสร้าง unified diff จากเนื้อหาไฟล์ก่อนและหลังการเขียนจริง ไม่ได้อาศัยคำอธิบายของโมเดล จึงเห็นไฟล์ที่เพิ่ม/แก้/ลบและบรรทัด `+`/`−` ได้ใน Tool Card พร้อมจำนวนบรรทัดที่เปลี่ยนและผลตรวจที่เกี่ยวข้อง รายละเอียดเหล่านี้ถูกเก็บใน view ของประวัติแชทเพื่อเปิดย้อนหลังได้

การแสดงผลนี้ไม่เปิดเผย Hidden Chain of Thought ของโมเดล แต่แสดงสิ่งที่ตรวจสอบได้ เช่น สถานะ Stream, แผนที่โมเดลแจ้ง, Tool Calls, ผลลัพธ์เครื่องมือ และ Diff จากไฟล์จริง สำหรับไฟล์ไบนารีจะแสดงขนาด/ชนิดการเปลี่ยนแทนข้อความ


## Studio image chats (v1.44.0)

- **แชทภาพหลายแชท** แถบเลือกแชทอยู่ใต้หัว Studio (＋ แชทใหม่ · ✎ เปลี่ยนชื่อ · 🗑 ลบ) แต่ละแชทมีของตัวเอง: ฟีดผลงาน, ภาพล่าสุดที่ต่อกัน, รูปแนบ, กรอบครอป, Mask และข้อความที่พิมพ์ค้างไว้ — สลับแชทแล้วไม่ปนกัน
- แชทใหม่ตั้งชื่อจากข้อความแรกให้เอง · เปิดแชทที่ยังไม่มีงานค้างจะเริ่มต่อจากภาพล่าสุดของแชทนั้น · ถ้างานเสร็จตอนอยู่อีกแชท ภาพนั้นจะถูกเก็บเป็นภาพต่อของแชทเดิม
- ข้อมูลเก่าถูกรวมเข้า “แชทภาพ 1” อัตโนมัติ · สร้างได้สูงสุด 20 แชท · ลบแชทที่มีงานรันอยู่ไม่ได้ และต้องเหลืออย่างน้อย 1 แชท · API: `POST /api/studio/threads`, `POST /api/studio/threads/:id/rename`, `DELETE /api/studio/threads/:id`, `threadId` ใน `/api/studio/generate`

## Studio auto-preserve + image thread (v1.43.0)

- (v1.55.1 นำสวิตช์ “คงใบหน้าและสิ่งเดิมอัตโนมัติ”, “ต่อจากภาพที่เพิ่งเจน” และข้อความแนะนำสัดส่วน/ครอปออกจากหน้า Studio แล้ว — งานภาพไม่ส่งคำสั่งคงของเดิมอัตโนมัติ และภาพที่เจนเสร็จจะไม่ถูกแนบต่อให้เอง)
- 🔗 **ต่อจากภาพเดิม**: พอภาพที่สั่งเจนเสร็จ (ได้ 1 ภาพ) ผลลัพธ์จะถูกแนบเป็นรูปอ้างอิงของข้อความถัดไปให้เอง จึงสั่งแก้ต่อเนื่องเป็นเธรดภาพเดียวได้ · ไม่ต่อให้ถ้าได้หลายภาพ หรือผู้ใช้เปลี่ยนรูปแนบระหว่างรอ · กด ✕ ที่รูปเพื่อเริ่มภาพใหม่ หรือปิดสวิตช์ได้
- Studio แยกจากแชทโค้ดอยู่แล้ว เก็บผลงานเป็นฟีดภาพต่อผู้ใช้

## Studio crop / paint split (v1.42.2)

- ครอปกับระบายแยกเป็นสองปุ่มบนรูปที่แนบ: **✂** เปิดหน้าครอป (ลากกรอบ → “เสร็จ” ใช้ทันที มีปุ่ม “เลิกครอป”), **🖌** เปิดหน้าระบาย (แปรง · ยางลบ · ซูม/เลื่อน ไม่มีเครื่องมือครอปปน)
- ไม่มีตัวเลือก “ใช้กรอบเดิม / ครอป / เติมขอบ” แล้ว ระบบเลือกให้เอง: มีกรอบครอป → ครอป · เลือกสัดส่วน/ขนาด WxH เอง → เติมขอบ (ไม่ตัดภาพ) · สัดส่วน “อัตโนมัติ” → ใช้กรอบเดิม
- ปุ่ม ✂/🖌 ไฮไลต์เมื่อมีกรอบ/Mask อยู่ · ปุ่มระบายถูกย้ายออกจากตั้งค่าขั้นสูง (ยังแนบไฟล์ Mask ได้ที่นั่น)

## Studio on mobile + crop (v1.42.1)

- Studio บนมือถือ: ส่วน Provider/โมเดล/GPU ยุบเป็นแถบเดียว (`⚙ OpenAI · gpt-image-1`) แตะเพื่อเปิด, ปุ่ม “เจน” อยู่ข้างช่องพิมพ์, ตัวเลือกจัดเป็นกริด 3 คอลัมน์ และพื้นที่ผลงานไม่ถูกบีบจนเหลือศูนย์อีก
- ครอป: ปุ่ม **✂ เลือกกรอบ** อยู่แถวหลักถัดจาก “ภาพอ้างอิง” (ไม่ต้องเปิดตั้งค่าขั้นสูง) และเลือก “ครอปที่เลือก” แล้วตัวแก้กรอบเปิดให้อัตโนมัติ
- ตัวแก้กรอบ: เต็มจอบนมือถือ, ลากกรอบเพื่อย้าย, ลากมุม/ขอบเพื่อปรับขนาด, ปุ่มสัดส่วน อิสระ · 1:1 · 3:4 · 4:3 · 9:16 · 16:9 และ “ทั้งภาพ”
- แตะนอกกรอบเฉยๆ ไม่ล้างกรอบเดิม · “บันทึก Mask” ปิดหน้าต่างให้เองเมื่อบันทึกสำเร็จ

## Studio image editing (v1.42.0)

Studio มีเครื่องมือระบาย Mask บนภาพต้นฉบับที่ความละเอียดจริง พร้อมแปรง/ยางลบ/Undo/Redo/ซูม/เลื่อน และกรอบครอปที่ preview ก่อนยืนยัน การจัดกรอบเริ่มต้นเป็น “ใช้กรอบเดิม”; “เติมขอบ” ใช้ฉากหลังเบลอจากภาพเดิมโดยไม่ตัดเนื้อหาต้นฉบับ Mask โปร่งใส/ขาวคือพื้นที่แก้ ส่วนทึบ/ดำคือพื้นที่คงเดิม

RunPod Bridge รองรับ SDXL/Pony ตาม workflow เดิม และเพิ่ม Qwen Rapid AIO v23 ผ่าน `TextEncodeQwenImageEditPlus` โดยตรวจ schema ของ ComfyUI ก่อนส่งงาน; ยังไม่รองรับ FLUX. Qwen ใช้ภาพเต็มเป็น reference แล้ว composite ผลเฉพาะใน Mask กลับบนภาพต้นฉบับ โดยไม่ส่งค่า denoise/CFG/steps ของ SDXL ไปใช้โดยอัตโนมัติ. การ Inpaint ยังคงต้องติ๊กยืนยันว่าใช้กับตัวละครสมมติที่เป็นผู้ใหญ่เท่านั้น; เป็นการยืนยันโดยผู้ใช้ ไม่ใช่การตรวจจำแนกเนื้อหาในภาพโดยอัตโนมัติ. โมเดล Qwen ไม่ได้ถูกรวม/ดาวน์โหลดใน ZIP.
