// Opt-in only. Keep assets on the existing domain; one upstream request per
// browser API call. The phone is the sole authority for sessions and jobs.
export async function phoneOrigin(request, origin, send = fetch) {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  const error = () => Response.json({offline:true,error:'โทรศัพท์เซิร์ฟเวอร์ออฟไลน์ กำลังเชื่อมต่อใหม่ ตรวจ Wi-Fi และเปิด Termux หากระบบหยุดทำงาน'},
    {status:503,headers:{'cache-control':'no-store','retry-after':'15'}});
  if (!/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(origin) ||
      origin === url.origin || origin.endsWith('.trycloudflare.com')) return error();
  if (headers.get('sec-fetch-site') === 'cross-site' ||
      headers.has('origin') && headers.get('origin') !== url.origin) return new Response(null,{status:403});
  for (const key of ['host','forwarded','x-forwarded-host','x-forwarded-for','x-forwarded-proto','x-real-ip','authorization','cookie','x-aicc-pair-origin'])
    headers.delete(key);
  if (url.pathname === '/api/developer/worker' && request.headers.has('authorization')) headers.set('authorization',request.headers.get('authorization'));
  // On this opt-in deployment the phone is the API for the public site.
  // Bind the QR proof to the browser's site, never to a client-supplied header.
  if (url.pathname === '/api/ai/pair') headers.set('x-aicc-pair-origin',url.origin);
  if (url.pathname === '/api/ai/worker') {
    const auth = request.headers.get('authorization') || '';
    if (!/^(Pair|Bearer) [\w-]{43}$/.test(auth) || request.headers.has('origin'))
      return new Response(null,{status:401});
    headers.set('authorization',auth);
  }
  const cookies = (request.headers.get('cookie') || '').split(/;\s*/).filter(v=>/^(sid|admin_locked|vid)=/.test(v));
  if (cookies.length) headers.set('cookie',cookies.join('; '));
  if (headers.has('origin')) headers.set('origin',origin);
  try {
    const response = await send(origin + url.pathname + url.search,{
      headers,method:request.method,body:request.body,redirect:'manual'
    });
    if (response.status >= 500 && !response.headers.get('content-type')?.includes('application/json')) return error();
    return response;
  } catch { return error(); }
}
