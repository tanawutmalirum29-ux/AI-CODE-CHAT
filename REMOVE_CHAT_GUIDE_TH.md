# คืนพื้นที่โมเดลรุ่นเก่าบน Pod Disk

ตรวจและลบเฉพาะไฟล์รุ่นเก่าที่จำแนกได้บนดิสก์ Pod นี้ ไม่ลบโมเดลปัจจุบันหรือข้อมูลใน Global/Network Volume

```bash
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/main/runpod/bootstrap.sh | bash -s -- --clean-retired
```

ตรวจรายการและขนาดก่อนพิมพ์รหัสยืนยันจาก Terminal กด Enter เปล่าเพื่อยกเลิก ไม่มีการลบอัตโนมัติเมื่อเปลี่ยนโปรไฟล์
