import { DurableObject } from 'cloudflare:workers';
import { containerEnvironment, forwardedHeaders } from './config.mjs';
const PORT = 3000;
const IDLE_MS = 10 * 60 * 1000;
export class AICodeChatContainer extends DurableObject {
  starting;
  constructor(ctx, env) {
    super(ctx,env);
    if (ctx.container?.running) void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE_MS));
  }
  async startAndWait() {
    const c = this.ctx.container;
    if (!c.running) {
      c.start({ image:c.images.base, instance:this.env.CONTAINER_INSTANCE || 'standard-1', enableInternet:true, env:containerEnvironment(this.env) });
      await c.setInactivityTimeout(IDLE_MS);
    }
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const response = await c.getTcpPort(PORT).fetch('http://container/api/meta/version', {signal:AbortSignal.timeout(3000)});
        if (response.ok) { await response.body?.cancel(); return; }
        await response.body?.cancel();
      } catch { /* server may still be booting */ }
      if (!c.running) throw new Error('Container stopped during startup');
      await new Promise(resolve => setTimeout(resolve,500));
    }
    throw new Error('Container startup health check timed out');
  }
  async fetch(request) {
    try {
      this.starting ??= this.startAndWait().finally(() => { this.starting = undefined; });
      await this.starting;
    } catch (error) {
      console.error('Container startup:',error.message);
      return Response.json({error:'Backend not ready; check Cloudflare secrets, PostgreSQL and container logs.'},{status:503,headers:{'Cache-Control':'no-store','Retry-After':'10'}});
    }
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url,request);
    const req = new Request(forwarded,{headers:forwardedHeaders(request)});
    try { return await this.ctx.container.getTcpPort(PORT).fetch(req); }
    catch { return Response.json({error:'Backend connection failed; do not automatically repeat a write request.'},{status:502,headers:{'Cache-Control':'no-store'}}); }
  }
}
export default {
  fetch(request,env) {
    if (new URL(request.url).protocol !== 'https:') {
      const url = new URL(request.url); url.protocol='https:';
      return Response.redirect(url.toString(),308);
    }
    return env.APP_CONTAINER.getByName('primary').fetch(request);
  }
};
