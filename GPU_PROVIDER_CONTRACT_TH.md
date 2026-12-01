# สัญญา API สำหรับ GPU Provider (OpenAI-compatible)

เอกสารนี้อธิบายรูปแบบขั้นต่ำที่เว็บ AI-CODE-CHAT ใช้เชื่อมกับ GPU Pod หรือ GPU endpoint ของผู้ใช้ โดยไม่ผูกกับชื่อโมเดลหรือพอร์ตใดพอร์ตหนึ่ง

## Base URL และการยืนยันตัวตน

- ผู้ใช้กำหนด Base URL เองได้ เช่น `https://<pod-id>-<port>.proxy.runpod.net/v1` หรือ URL HTTPS ของ Gateway ที่รองรับ OpenAI-compatible API โดย Base URL ควรลงท้ายด้วย `/v1` (หน้าจอ GPU จะเติม `/v1` ให้อัตโนมัติเมื่อกรอก URL ที่ยังไม่มี)
- เว็บเรียก `GET {base}/models` พร้อม `Authorization: Bearer <key>` (ถ้ามี Key; endpoint แบบ local ที่ไม่ใช้ Auth สามารถไม่ส่ง Key ได้) ซึ่งเทียบเท่ากับ `GET /v1/models` เมื่อ Base URL เป็น `/v1`

## รายการโมเดล

รูปแบบแนะนำ:

```json
{
  "object": "list",
  "data": [
    {
      "id": "ชื่อโมเดล",
      "kind": "image|video|chat",
      "defaults": {
        "steps": 30,
        "cfg_scale": 6.5,
        "size": "1024x1024",
        "seconds": 5
      },
      "max_seconds": 20
    }
  ]
}
```

`kind`, `defaults` และ `max_seconds` เป็นฟิลด์เสริม ไม่บังคับ เว็บจะจำแนกจาก metadata ที่มี (`kind`, `type`, `task`, `modality`, `modalities`, `capabilities`) ก่อนใช้ค่าที่ผู้ใช้กำหนดต่อโมเดล และใช้ชื่อโมเดลเป็น heuristic สำรองท้ายสุด หากยังไม่ทราบประเภท เว็บจะแสดงโมเดลไว้ในกลุ่ม “อื่นๆ” และให้ผู้ใช้กำหนดเป็นภาพ/วิดีโอ/แชทเองได้

## API สำหรับสร้างสื่อ

เว็บคงสัญญา OpenAI-compatible เดิม:

- ภาพ: `POST {base}/images/generations`
- แก้ภาพ/ภาพอ้างอิง: `POST {base}/images/edits` (multipart/form-data)
- วิดีโอ: `POST {base}/videos`; รองรับการตอบผลลัพธ์โดยตรง หรือส่ง `id` กลับเพื่อให้เว็บ poll `GET {base}/videos/{id}` และอ่านผลจาก `GET {base}/videos/{id}/content`

ผลภาพรองรับ `data[].b64_json` หรือ `data[].url` ส่วนวิดีโอรองรับ MP4 ที่ตอบกลับโดยตรง, Base64 หรือ URL ใน JSON รวมถึง job ID ที่ต้อง poll

## พารามิเตอร์เสริม

เว็บจะส่งเฉพาะค่าที่มีข้อมูลจริง เช่น `steps`, `cfg_scale`, `seed`, `negative_prompt`, `strength`, `size` และ `seconds` หากไม่มีค่า เว็บจะไม่เติมค่าคาดเดาให้ Provider

## HTTP status ที่แนะนำ

- `401` / `403`: API Key ผิดหรือไม่มีสิทธิ์
- `404`: path หรือ endpoint ไม่รองรับ
- `429`: rate limit / คิวเต็ม
- `502` / `503` / `524`: บริการใน Pod ยังไม่พร้อมหรือมีปัญหา upstream

Provider ควรส่ง error เป็น JSON ที่มีข้อความสั้นและไม่ใส่ Credential ในข้อความตอบกลับ
