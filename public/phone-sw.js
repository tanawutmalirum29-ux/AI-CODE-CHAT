// No cached chats, credentials, API responses or private pages.
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.mode !== 'navigate' || new URL(req.url).origin !== self.location.origin) return;
  const offline = () => new Response(`<!doctype html><html lang="th"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="refresh" content="15"><title>AI Code Chat</title>
    <body style="background:#101923;color:#edf3fc;font:18px system-ui;margin:12vw">
    <h1>กำลังเชื่อมต่อใหม่</h1><p>ติดต่อโทรศัพท์ไม่ได้ ตรวจอินเทอร์เน็ต
    และเปิด Termux หาก Android หยุดแอป</p><p>จะลองอีกครั้งใน 15 วินาที</p>
    <a style="color:#8bb4ff" href="/admin/coding">เปิด AI Code Chat</a></body></html>`,
    {headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store'}});
  event.respondWith(fetch(req).then(r => r.status >= 500 ? offline() : r).catch(offline));
});
