# ล้างโมเดลที่เลิกใช้

คำสั่งนี้ใช้เฉพาะผู้ดูแล Pod ที่มีสิทธิ์จัดการพื้นที่นั้น หยุดงานที่ใช้ไฟล์รุ่นเก่าบนทุกเครื่องก่อนยืนยัน เลือกเพียงหนึ่งบรรทัด

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --clean-retired --local
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --clean-retired --network
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --clean-retired --global
```

1. ตรวจชนิดพื้นที่ ID และตำแหน่งที่ระบบพบ สำหรับ Network และ Global ต้องตรวจการเชื่อมต่อผ่าน API ได้ตาม[คู่มือ](runpod/IMAGE_QUICKSTART_TH.md#เลือกที่เก็บโมเดล)
2. ตรวจชื่อและขนาดทุกรายการ กด Enter เปล่าเพื่อยกเลิก หากต้องการลบถาวรให้พิมพ์ `DELETE` พร้อมรหัสตามที่แสดงใน Terminal
3. ระบบตรวจ SHA-256 ก่อนลบ การอ่านไฟล์บน Volume อาจมีค่าใช้จ่าย ดูรายชื่อไฟล์ที่ลบจริงใน Terminal หากพบความผิดปกติให้ตรวจรายการใหม่

ตรวจเฉพาะสำเนาเดิมของโปรเจกต์และวัตถุใน `aicc-models-v1` ที่ตรงกับ[รายการรุ่นเก่า](runpod/manifests/retired.json) ข้ามไฟล์ที่โมเดลปัจจุบันหรือแท็ก Ollama อื่นอ้างอิง ไม่ลบประวัติแชท การเชื่อมต่อ ภาพ วิดีโอ หรือไฟล์ในแคชส่วนตัวนอกตำแหน่งที่จัดการ
