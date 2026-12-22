// Only the explicitly selected owner installation uses these two trusted
// origins. Never take a password destination from a URL, CLI argument or DNS alias.
export const owner = 'https://ai-code-chat.tanawutmalirum29.workers.dev';
export const mobile = 'https://ai-code-chat-android.tanawutmalirum29.workers.dev';

export async function pairPhone(password, send = fetch) {
  const post = (url, headers, payload = {}) => send(url,{
    method:'POST',headers:{'content-type':'application/json',...headers},
    redirect:'error',signal:AbortSignal.timeout(25000),body:JSON.stringify(payload)
  });
  const login = await post(owner+'/api/auth/admin/login', {}, {password});
  const sid = login.headers.get('set-cookie')?.match(/(?:^|,\s*)sid=([\w-]+\.[\w-]+);/)?.[1];
  if (!login.ok || !sid) throw Error('ตรวจสอบรหัสผ่านแอดมินเว็บเดิม หรือลองใหม่หลังรอ 1 นาที');
  try {
    const response = await post(mobile+'/.well-known/aicc-pair',{authorization:'Bearer '+sid});
    if (!response.ok) throw Error('ยืนยันแอดมินเพื่อเปิด Tunnel ไม่สำเร็จ');
    const {token,port} = await response.json();
    if (!Number.isInteger(port) || port<1024 || port>65535 || typeof token!=='string') throw Error('Invalid pairing');
    return {port,token};
  } finally {
    await post(owner+'/api/auth/logout',{cookie:'sid='+sid}).catch(()=>{});
  }
}
