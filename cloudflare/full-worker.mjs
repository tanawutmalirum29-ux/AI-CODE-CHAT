import { createServer } from 'node:http';
import { httpServerHandler } from 'cloudflare:node';
import { app, initializeWorkerApplication } from '../server.js';
import { workerRequest, workerConfigurationError } from '../worker-runtime.mjs';

// The HTTP adapter can be loaded without initializing secret-dependent routes.
const server=createServer((req,res)=>app(req,res));
const node=httpServerHandler(server);
const pages=new Map([['/','/home.html'],['/admin','/admin.html'],['/admin/','/admin.html'],['/admin/coding','/index.html'],['/admin/coding/','/index.html'],['/admin/studio','/home.html'],['/admin/studio/','/home.html'],['/admin/face-swap','/face-swap.html'],['/admin/face-swap/','/face-swap.html'],['/admin/game','/game.html'],['/admin/game/','/game.html'],['/admin/manga','/manga.html'],['/admin/manga/','/manga.html']]);
export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    if(!url.pathname.startsWith('/api/')){
      if(url.pathname==='/index.html')return Response.redirect(new URL('/',url),302);
      const page=pages.get(url.pathname);
      const response=await env.ASSETS.fetch(page?new Request(new URL(page,url),request):request);
      if(url.pathname.startsWith('/admin')||url.pathname==='/manga.html'||url.pathname==='/game.html'){
        const headers=new Headers(response.headers);headers.set('Cache-Control','private, no-store');headers.set('X-Frame-Options','DENY');headers.set('Referrer-Policy','no-referrer');
        return new Response(response.body,{status:response.status,headers});
      }
      return response;
    }
    const configurationError=workerConfigurationError(env);
    if(configurationError)return Response.json({error:configurationError,configurationRequired:true},{status:503,headers:{'Cache-Control':'no-store'}});
    const headers=new Headers(request.headers);
    for(const name of ['forwarded','x-forwarded-host','x-forwarded-proto','x-forwarded-port','x-forwarded-for','x-real-ip'])headers.delete(name);
    headers.set('x-forwarded-host',url.host);headers.set('x-forwarded-proto',url.protocol.slice(0,-1));
    if(request.headers.get('cf-connecting-ip'))headers.set('x-forwarded-for',request.headers.get('cf-connecting-ip'));
    return workerRequest(async()=>{
      await initializeWorkerApplication(env);
      return node.fetch(new Request(request,{headers}),env,ctx);
    },env);
  }
};
