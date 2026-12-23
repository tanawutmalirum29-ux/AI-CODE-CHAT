import {mobile,owner} from '../self-hosted/pair.mjs';

const noStore = {'cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const denied = () => Response.json({error:'ต้องยืนยันสิทธิ์เจ้าของเว็บไซต์'},{status:403,headers:noStore});

async function pair(request,env) {
  if (request.method !== 'POST' || request.headers.has('origin')) return denied();
  const sid = /^Bearer ([\w-]+\.[\w-]+)$/.exec(request.headers.get('authorization') || '')?.[1];
  if (!sid || sid.length>2048 || !env.TUNNEL_TOKEN) return denied();
  const {i} = JSON.parse(atob(sid.split('.')[0].replace(/-/g,'+').replace(/_/g,'/')));
  if (!Number.isSafeInteger(i) || Math.abs(Date.now()-i)>90000) return denied();
  // Authenticate through the existing Worker, including session revocation.
  // Do not forward an administrator credential to the phone.
  const response = await env.AUTH.fetch(owner+'/api/me',{
    headers:{cookie:'sid='+sid}, redirect:'manual'
  });
  if (!response.ok) return denied();
  const me = await response.json();
  if (me.loggedIn!==true || me.role!=='admin' || me.selfHosted) return denied();
  return Response.json({token:env.TUNNEL_TOKEN,port:28763},{headers:noStore});
}
function unavailable(request) {
  if (request.headers.get('accept')?.includes('text/html')) return new Response(
    `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="refresh" content="15"><title>AI Code Chat · Android</title>
    <body style="background:#10171c;color:#edf3fc;font:18px/1.65 system-ui;margin:12vw">
    <h1>AI Code Chat</h1><p>กำลังเชื่อมต่อโทรศัพท์อีกครั้ง</p>
    <p>ตรวจอินเทอร์เน็ตและปลดล็อกโทรศัพท์หลังเปิดเครื่อง เปิด AI Code Chat Server แล้วกดเริ่มเซิร์ฟเวอร์ หรือเปิด Termux แล้วใช้ <code>aicc start</code></p>
    <p>หน้านี้จะลองอีกครั้งใน 15 วินาที</p></body></html>`,
    {status:503,headers:{...noStore,'content-type':'text/html; charset=utf-8'}});
  return Response.json({offline:true,error:'ติดต่อโทรศัพท์ไม่ได้ ตรวจอินเทอร์เน็ตและเปิด AI Code Chat Server หรือ Termux'},
    {status:503,headers:{...noStore,'retry-after':'15'}});
}
export default {
  async fetch(request,env) {
    const url = new URL(request.url);
    if (url.origin!==mobile) return denied();
    if (url.pathname==='/install' && request.method==='GET') {
      if (!/^[0-9a-f]{64}$/.test(env.INSTALL_SHA256)) return unavailable(request);
      return new Response(`set -eu
f=$(mktemp)
trap 'rm -f "$f"' EXIT
curl -fsSL --retry 3 https://raw.githubusercontent.com/tanawutmalirum29-ux/AI-CODE-CHAT/v1.64.0/self-hosted/android/bootstrap.sh -o "$f"
echo "${env.INSTALL_SHA256}  $f" | sha256sum -c -
AICC_OWNER_LINK=ai-code-chat-android bash "$f"
`,{headers:{...noStore,'content-type':'text/plain; charset=utf-8'}});
    }
    if (url.pathname==='/.well-known/aicc-pair') {
      try { return await pair(request,env); } catch { return denied(); }
    }
    const headers = new Headers(request.headers);
    for (const key of ['host','forwarded','x-forwarded-host','x-forwarded-for','x-real-ip']) headers.delete(key);
    headers.set('x-forwarded-proto','https');
    if (!env.TUNNEL_TOKEN) return unavailable(request);
    const proof = await crypto.subtle.digest('SHA-256',new TextEncoder().encode('aicc-vpc:'+env.TUNNEL_TOKEN));
    headers.set('x-aicc-vpc',Array.from(new Uint8Array(proof),b=>b.toString(16).padStart(2,'0')).join(''));
    // VPC Service pins the transport target to the specific tunnel and
    // loopback port. The URL supplies only the public Host and request path.
    url.protocol = 'http:';
    try {
      const response = await env.PHONE.fetch(url.href,{
        method:request.method,headers,body:request.body,redirect:'manual'
      });
      if (response.status>=500 && !response.headers.get('content-type')?.includes('application/json'))
        return unavailable(request);
      return response;
    } catch { return unavailable(request); }
  }
};
