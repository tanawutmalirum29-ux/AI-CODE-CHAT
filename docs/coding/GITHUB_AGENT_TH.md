# GitHub Coding Agent

AI Code Chat ทำงานกับ repository บน GitHub ได้โดยตรงจากหน้า `/admin/coding` ทั้งบน Node และ Cloudflare Workers ไม่ต้องอัปโหลด ZIP ก่อน เครื่องมือ GitHub ใช้สิทธิ์จริงของบัญชีที่เชื่อมต่อ และ Token อยู่ในเซิร์ฟเวอร์ภายใต้ระบบเข้ารหัสการตั้งค่าเดิม

## เริ่มใช้งาน

1. เปิดหน้า **AI Code Chat** และเข้าสู่ระบบแอดมิน
2. เปิดส่วน **GitHub** แล้วเชื่อมต่อด้วย Personal access token ของบัญชีที่มีสิทธิ์ใน repository
3. เลือก repository หรือวาง URL เช่น `https://github.com/OWNER/REPOSITORY.git` แล้วเลือก branch
4. เลือกพื้นที่ทำงาน **GitHub** เปิดโหมด **AI Agent** เลือกโมเดลที่รองรับ tool calling และพิมพ์งานที่ต้องการ

ใส่ Token ในช่องเชื่อมต่อ GitHub ของแอปโดยตรง ช่องนี้เป็นช่องรหัสผ่าน ไม่ต้องส่ง Token ให้โมเดลหรือใส่ในข้อความแชท ระบบไม่ส่ง Token กลับใน `/api/settings`, สถานะ GitHub หรือบริบทของโมเดล การบันทึก Provider อื่นจะเก็บการเชื่อมต่อ GitHub เดิมไว้

ผู้ดูแลสามารถตั้ง `GITHUB_TOKEN` ใน Hosting Secrets แทนการกรอกผ่านหน้าเว็บได้ ปุ่มตัดการเชื่อมต่อจะปิดการใช้ Token ที่บันทึกและการใช้ค่า environment สำรอง จนกว่าจะเชื่อมต่อใหม่

## สิทธิ์ของ Token

สร้าง Token ได้จาก [GitHub Personal access tokens](https://github.com/settings/personal-access-tokens/new) แล้วเลือก repository ที่ต้องการให้ AI ทำงาน GitHub เป็นผู้ตรวจสิทธิ์ของทุกคำสั่ง สิทธิ์บัญชีที่แสดงใน metadata ไม่ได้ยืนยันว่า Token มีสิทธิ์เขียนทุก endpoint; ผลเรียก API จริงเป็นตัวตัดสิน

| งานที่ต้องการ | Repository permission ของ fine-grained token |
| --- | --- |
| อ่านและแก้ไฟล์ สร้าง commit และ branch | Contents: Read and write |
| เปิดและจัดการ pull request | Pull requests: Read and write |
| เปิดและจัดการ issue | Issues: Read and write |
| อ่านผล CI สั่ง workflow หรือรันใหม่ | Actions: Read and write |
| แก้ไฟล์ใน `.github/workflows/` | Workflows: Read and write พร้อม Contents |

เลือกสิทธิ์อื่นตามงานที่ต้องใช้จริง เช่น การจัดการ releases หรือ repository settings บางองค์กรต้องอนุมัติ Token หรืออนุญาต SSO ก่อน หาก GitHub ปฏิเสธ ระบบจะแสดงข้อผิดพลาดจริงและข้อมูลที่ช่วยระบุสิทธิ์ที่ขาด ไม่เปลี่ยนผลล้มเหลวให้เป็นความสำเร็จ

เอกสารอ้างอิง: [จัดการ Personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) และ [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)

## เครื่องมือที่ AI ใช้ได้

| เครื่องมือ | ความสามารถ |
| --- | --- |
| `github_repositories` | ดู repository ที่บัญชีเข้าถึงได้ พร้อม pagination |
| `github_repo` | ดูข้อมูล repository, default branch และ commit ปัจจุบัน |
| `github_tree` | สำรวจไฟล์ โฟลเดอร์ และ file modes โดยเลือก ref ได้ |
| `github_read_file` | อ่านไฟล์จริงเป็นช่วงบรรทัดหรือดูโฟลเดอร์ |
| `github_search` | ค้นหา code, issues/PRs, commits และ repositories |
| `github_commit_files` | เพิ่ม แก้ ลบหลายไฟล์ใน commit เดียว ใช้ข้อความแทนที่แบบตรงจุดหรือเนื้อหาทั้งไฟล์ รองรับ binary และ executable mode |
| `github_request` | เรียก GitHub REST API ภายใน repository เพื่อจัดการ branches, PRs, issues, checks, workflows, releases และงานอื่นที่ Token มีสิทธิ์ |
| `github_job_logs` | อ่าน log จริงของ GitHub Actions job พร้อมช่วงบรรทัด |

AI เลือกจำนวนครั้งและลำดับการใช้เครื่องมือเอง ไม่มีเพดานจำนวนรอบ Agent ภายในแอป ขนาด response, context window, API rate limit และเวลาที่ Hosting รองรับยังเป็นข้อจำกัดจริงของระบบนั้น การอ่านผลลัพธ์ขนาดใหญ่แบ่งเป็นหน้า/ช่วงบรรทัดได้

ตัวอย่างคำสั่ง:

> ตรวจปัญหาโหลดหน้าแรกของ repository นี้ แก้ให้เรียบร้อย สร้าง branch สำหรับงานนี้ ทำ commit เปิด PR และตรวจผล GitHub Actions ให้ด้วย

> ตรวจ PR ที่ยังเปิดอยู่ เปรียบเทียบกับ main แก้ conflict บน branch ของ PR และสรุปผลทดสอบพร้อมลิงก์

> ดู issue ที่ค้าง ตรวจโค้ดที่เกี่ยวข้อง แก้งานที่ระบุและเปิด PR โดยใส่คำอธิบายการเปลี่ยนแปลง

`github_request` ใช้ path สัมพันธ์กับ repository เช่น `pulls`, `issues/12`, `actions/runs`, `actions/workflows/ci.yml/dispatches` และ `actions/runs/123/rerun` การ merge ระบุ SHA ของ PR ที่ตรวจแล้ว การแก้ ref ใช้ SHA ปัจจุบันที่อ่านมาและไม่ force update

## การเขียนไฟล์และตรวจสอบงาน

`github_commit_files` ต้องรับ `base_sha` ของ branch ที่ตรวจจริงก่อนเขียน ระบบเตรียม blob/tree/commit แล้วอัปเดต branch ด้วยการตรวจ head ซ้ำและ `force: false` การเปลี่ยนแปลงหลายไฟล์จึงปรากฏพร้อมกันใน commit เดียว และการอัปเดตที่ไม่เป็น fast-forward จะถูก GitHub ปฏิเสธ

GitHub REST ไม่มีพารามิเตอร์ compare-and-swap สำหรับการอัปเดต ref จึงไม่อ้างว่าเป็น distributed lock แบบสมบูรณ์ หาก branch เปลี่ยนระหว่างทำงาน AI ต้องอ่านข้อมูลล่าสุดและแก้จากสถานะนั้นก่อนลองใหม่ ไม่เขียนทับด้วย force push

เมื่อการเชื่อมต่อขาดระหว่างคำสั่งเขียน จะรายงานว่า **ไม่ทราบผลยืนยัน** และไม่ยิงคำสั่งเขียนซ้ำอัตโนมัติ AI ต้องตรวจสถานะ branch/PR/issue/workflow ก่อนตัดสินใจทำต่อ

เอกสารอ้างอิง: [Git trees](https://docs.github.com/en/rest/git/trees), [Git references](https://docs.github.com/en/rest/git/refs), [Pull requests](https://docs.github.com/en/rest/pulls/pulls), [Workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs)

## หน้ากิจกรรมแบบ Codex

แชทแสดงข้อความความคืบหน้าสลับกับเครื่องมือจริง เครื่องมือแต่ละรายการมีสถานะ เวลา และรายละเอียดที่เปิดดูได้ รวมถึงผลคำสั่งหรือ diff จากไฟล์ที่แก้ หลังจบ Run ยังคงสรุปเหตุการณ์ไว้ให้ตรวจย้อนหลัง

- เริ่มทำงาน: แสดงชื่อเครื่องมือและเป้าหมาย เช่น path, branch หรือ endpoint
- ได้ผลแล้ว: แสดงสำเร็จ/ล้มเหลว พร้อม output และ exit code เมื่อมี
- งานหยุดหรือเน็ตขาด: แสดงสถานะหยุดหรือยังไม่มีผลยืนยันตามหลักฐานที่ได้รับ
- รันคำสั่งใน ZIP workspace บน Node: รับ stdout/stderr แบบสดโดยกรอง credential ก่อนส่งเข้าแชท

ข้อความที่โมเดลบอกว่าจะทำเป็นแผน ส่วนเครื่องมือที่มีผลตอบกลับเป็นหลักฐานการดำเนินงาน สถานะไม่ได้จำลอง hidden reasoning ของโมเดล

## Cloudflare Workers และการรันเทสต์

GitHub API ทำงานบน Worker ได้ แต่ Worker ไม่มี shell/child process สำหรับ `npm test` หรือ `git clone` ภายใน Worker เอง ใช้ GitHub Actions ใน repository เป็นเครื่องรัน build/test และให้ AI อ่านสถานะ check, job และ log จริง

หาก repository ไม่มี workflow ทดสอบ สามารถสั่งให้ AI เพิ่ม workflow ที่เหมาะกับโปรเจกต์และ commit ไปยัง branch งานก่อนตรวจผลได้ Token ต้องมีสิทธิ์ที่เกี่ยวข้อง และ GitHub Actions ต้องพร้อมใช้งานใน repository

บน Node สามารถเปิด `LOCAL_RUN_ENABLED=1` ตามการตั้งค่า Hosting เดิมสำหรับ **ZIP workspace** ได้ พื้นที่ GitHub ใช้เครื่องมือ GitHub โดยตรง การเลือกพื้นที่ GitHub ไม่ได้สร้าง local checkout ให้เอง

เอกสารอ้างอิง: [Cloudflare Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)

## การเก็บงานและทำต่อ

Run และแชทเก็บ repository/branch ที่ใช้ไว้ เปิดแชทเดิมหรือ Resume แล้วจะกลับไปยังเป้าหมายเดิม ไม่ใช้ repository ใหม่ที่เลือกในแชทอื่นแทน การ Resume ยึดคำสั่งเดิมและตรวจผลเครื่องมือที่ยังไม่ยืนยันก่อนทำซ้ำ

บนอุปกรณ์ที่พักแท็บเบื้องหลัง การปิดหน้า/เน็ตขาดอาจหยุด stream ได้ รุ่นนี้มีการเก็บ checkpoint และปุ่มทำงานต่อ แต่ยังไม่ได้เปลี่ยนทุกงาน Agent ให้เป็น background worker ที่ทำงานต่อได้เมื่อปิดเว็บ

## การตรวจรับ

มี automated tests ของ GitHub REST client, การอ่าน/แก้หลายไฟล์และ conflict, การปกปิด credential, การเชื่อมต่อ/ตัดการเชื่อมต่อ, การเก็บบริบทแชท, และ HTTP flow ตั้งแต่เชื่อม GitHub จนโมเดลใช้เครื่องมือโดยไม่ต้องมี ZIP รวมถึง command output/exit status และ activity rendering

ชุด HTTP integration ใช้ **GitHub และโมเดลจำลองที่ระบุชัดเจน** เพื่อไม่แก้ repository หรือใช้เครดิตจริง การ deploy และใช้งานกับ Token/โมเดลของผู้ดูแลต้องตรวจหลังเชื่อมต่อจริงใน environment นั้น
