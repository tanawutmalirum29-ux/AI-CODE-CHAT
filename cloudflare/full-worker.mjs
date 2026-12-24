import { createSharePool } from '../runpod-share.mjs';
import { createAIQueue } from '../ai-queue.mjs';
import { phoneOrigin } from './phone-origin.mjs';
export { CodingJob } from './agent-object.mjs';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { httpServerHandler } from 'cloudflare:node';
import { DurableObject } from 'cloudflare:workers';
import { app, initializeWorkerApplication } from '../server.js';
import { workerRequest, workerConfigurationError } from '../worker-runtime.mjs';

// The HTTP adapter can be loaded without initializing secret-dependent routes.
const server=createServer((req,res)=>app(req,res));
const node=httpServerHandler(server);
function serveApi(request,env,ctx,sharePool){
  return workerRequest(async()=>{
    await initializeWorkerApplication(env);
    return node.fetch(request,env,ctx);
  },env,sharePool);
}

// Studio needs more than the Free fetch handler's 10 ms of CPU for a
// PostgreSQL checkpoint, R2 integrity checks and GPU submission or recovery.
// The object only hosts the HTTP adapter. Authentication and ownership still
// come from Express, and PostgreSQL/R2 remain the sole sources of truth.
export class StudioSession extends DurableObject {
  async fetch(request){
    // Only the private binding uses this path. Public routing below forwards
    // /api/* only. All callers share one queue regardless of their IP / PoP.
    const url = new URL(request.url);
    if (url.origin === 'https://queue.internal' && url.pathname.startsWith('/_ai/')) {
      this.aiQueue ||= createAIQueue();
      return this.aiQueue(url.pathname.slice(5), request.headers.get('authorization'), await request.json(), request.signal);
    }
    if (url.pathname.startsWith('/api/runpod/share')) {
      this.sharePool ||= createSharePool();
      return serveApi(request,this.env,this.ctx,this.sharePool);
    }
    return serveApi(request,this.env,this.ctx);
  }
}

const pages=new Map([['/admin/server','/server.html'],['/admin','/admin.html'],['/admin/','/admin.html'],['/admin/coding','/index.html'],['/admin/coding/','/index.html'],['/admin/studio','/home.html'],['/admin/studio/','/home.html'],['/admin/developer','/developer.html'],['/admin/developer/','/developer.html'],['/admin/game','/game.html'],['/admin/game/','/game.html'],['/admin/manga','/manga.html'],['/admin/manga/','/manga.html']]);
export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    let pathname;try{pathname=decodeURIComponent(url.pathname).toLowerCase();}catch{return new Response(null,{status:400});}
    if(/^\/api\/(?:public(?:\/|$)|admin\/(?:invites|public-config)(?:\/|$))/.test(pathname))return Response.json({error:'ไม่พบเส้นทาง'},{status:404,headers:{'Cache-Control':'no-store'}});
    if(['/','/index.html','/home.html'].includes(pathname))return Response.redirect(new URL('/admin',url),302);
    if(!url.pathname.startsWith('/api/')){
      if(url.pathname==='/index.html')return Response.redirect(new URL('/',url),302);
      const page=pages.get(url.pathname);
      const response=await env.ASSETS.fetch(page?new Request(new URL(page,url),request):request);
      if(url.pathname.startsWith('/admin')||url.pathname==='/manga.html'||url.pathname==='/game.html'||url.pathname==='/developer.html'){
        const headers=new Headers(response.headers);headers.set('Cache-Control','private, no-store');headers.set('X-Frame-Options','DENY');headers.set('Referrer-Policy','no-referrer');
        if (env.WORKER_VERSION?.id) headers.set('X-Worker-Version',env.WORKER_VERSION.id);
        return new Response(response.body,{status:response.status,headers});
      }
      if (page || /\.(?:html|m?js|css)$/.test(url.pathname) || url.pathname==='/build.json') {
        const headers = new Headers(response.headers);
        headers.set('Cache-Control','no-store');
        if (env.WORKER_VERSION?.id) headers.set('X-Worker-Version',env.WORKER_VERSION.id);
        return new Response(response.body,{status:response.status, headers});
      }
      return response;
    }
    if (env.SELF_HOSTED_ORIGIN) return phoneOrigin(request,env.SELF_HOSTED_ORIGIN);
    const configurationError=workerConfigurationError(env);
    if(configurationError)return Response.json({error:configurationError,configurationRequired:true},{status:503,headers:{'Cache-Control':'no-store'}});
    const headers=new Headers(request.headers);
    for(const name of ['forwarded','x-forwarded-host','x-forwarded-proto','x-forwarded-port','x-forwarded-for','x-real-ip'])headers.delete(name);
    headers.set('x-forwarded-host',url.host);headers.set('x-forwarded-proto',url.protocol.slice(0,-1));
    if(request.headers.get('cf-connecting-ip'))headers.set('x-forwarded-for',request.headers.get('cf-connecting-ip'));
    const incoming=new Request(request,{headers});
    if (url.pathname.startsWith('/api/runpod/share')) {
      // Every volunteer and administrator uses one pool, independent of IP and PoP.
      return env.STUDIO_SESSIONS.getByName('runpod-share-v1').fetch(incoming);
    }
    // The Free fetch CPU allowance is too short for large JSON histories,
    // PostgreSQL saves and streaming /api/chat, even without GitHub tools.
    const coding = /^\/api\/(?:chats?|agent-jobs)(?:\/|$)/i.test(url.pathname);
    if(coding||url.pathname.startsWith('/api/developer')||/^\/api\/studio(?:\/|$)/.test(url.pathname)){
      // Keep requests from the same network together for public throttling.
      // Neither the IP nor a session credential is used as an object name.
      const key=createHmac('sha256',env.SESSION_SECRET).update(headers.get('x-forwarded-for') || 'local').digest('hex');
      return env.STUDIO_SESSIONS.getByName(coding ? 'chat-'+key : key).fetch(incoming);
    }
    if (url.pathname==='/api/meta/version' && request.method==='GET' && env.WORKER_VERSION?.id) {
      const response=await serveApi(incoming,env,ctx);
      if (!response.ok) return response;
      const version=await response.json();
      const asset=await env.ASSETS.fetch(new URL('/build.json',url).href);
      if (asset.ok) version.buildId=(await asset.json()).sha.slice(0,12);
      version.workerVersion=env.WORKER_VERSION.id;
      return Response.json(version,{headers:{'Cache-Control':'no-store','X-Worker-Version':version.workerVersion}});
    }
    return serveApi(incoming,env,ctx);
  }
};
