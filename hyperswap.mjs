// Admin-only gateway. The Pod key never enters the normal chat provider list or public config.
import express from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';

const keyPattern = /^sk-[a-zA-Z0-9_-]{29,160}$/;
const chunk = 4 * 1024 * 1024;
export function podUrl(input) {
  const match = /^https:\/\/([a-z0-9][a-z0-9-]{4,55})-8001\.proxy\.runpod\.net(?:\/v1)?\/?$/.exec(String(input || '').trim());
  return match ? 'https://' + match[1] + '-8001.proxy.runpod.net/v1' : '';
}

// Pin the approved private Site without publishing the owner's URL.
// A different server operator may pin a different exact Sites origin in their environment.
const defaultOriginDigest = '20544f2bdc2101141f0a172500d31042002fefa43c55c03673ceb57952190a34';
function siteUrl(input) {
  const match = /^(https:\/\/[a-z][a-z0-9-]{1,62}\.workspace-[0-9]{1,16}\.chatgpt\.site)(?:\/v1)?\/?$/.exec(String(input||'').trim());
  if (!match) return '';
  const origin = match[1];
  const pin = process.env.HYPERSWAP_SITES_ORIGIN?.trim();
  const allowed = pin ? origin === pin : createHash('sha256').update(origin).digest('hex') === defaultOriginDigest;
  return allowed ? origin+'/v1' : '';
}
function credentials(input, key) {
  const pod = podUrl(input);
  if (pod && keyPattern.test(key)) return {url:pod, headers:{authorization:'Bearer '+key}, secrets:[key]};
  const url = siteUrl(input);
  const parts = /^hs1\.([a-zA-Z0-9_-]{32,180})\.(sk-[a-zA-Z0-9_-]{29,160})$/.exec(key);
  if (!url || !parts) return null;
  return {
    url, secrets:[parts[1],parts[2]],
    headers:{'oai-sites-authorization':'Bearer '+parts[1], authorization:'Bearer '+parts[2]}
  };
}

export function registerHyperSwap(app, { store, seal, unseal, fetchPod = fetch }) {
  const router = express.Router();
  const settingsKey = req => 'private-hyperswap/' + req.login;
  async function load(req) {
    const saved = await store.getSettings(settingsKey(req));
    return saved && JSON.parse(unseal(saved));
  }

  function route(handler) {
    return async (req, res) => {
      try {
        if (!req.admin || !req.swapOwner) return res.sendStatus(403);
        res.set('Cache-Control', 'private, no-store');
        await handler(req, res);
      } catch {
        if (res.headersSent) res.destroy();
        else res.status(502).json({error:'pod_unavailable'});
      }
    };
  }

  async function request(req, connection, path, method = 'GET', body) {
    const auth = credentials(connection.url,connection.key);
    if (!auth || auth.url !== connection.url) throw Error('Invalid endpoint');
    const binary = Buffer.isBuffer(body);
    const headers = {
      ...auth.headers,
      'x-bridge-owner': req.swapOwner
    };
    if (body) headers['content-type'] = binary ? 'application/octet-stream' : 'application/json';
    if (path.endsWith('/result') && /^bytes=(?:\d+-\d*|-\d+)$/.test(req.headers.range || '')) {
      headers.range = req.headers.range;
    }
    return fetchPod(auth.url + path, {
      method, headers, redirect:'error', signal: AbortSignal.timeout(path.endsWith('/result') ? 600000 : 60000),
      body: binary ? body : body ? JSON.stringify(body) : undefined
    });
  }

  async function failed(response, res) {
    const problem = await response.json().catch(() => null);
    const reason = response.status === 401 ? 'invalid_key' : problem?.detail;
    res.status(response.status === 401 ? 502 : response.status).json({
      error: /^[a-z_]{3,50}$/.test(reason || '') ? reason : 'pod_unavailable'
    });
  }

  router.get('/config', route(async (req,res) => {
    const saved = await load(req);
    res.json(saved ? {url:saved.url, connection:saved.id} : {});
  }));
  async function configure(req, input, key) {
    const url = credentials(input, key)?.url;
    if (!url) return {status:400,error:'invalid_connection'};
    const connection = {url, key, id:randomUUID()};
    const reply = await request(req, connection, '/capabilities');
    if (!reply.ok) {
      const reason = await reply.json().catch(()=>null);
      const error = [401,403].includes(reply.status) ? 'invalid_key' :
        reason?.detail==='worker_offline' ? 'worker_offline' : 'pod_unavailable';
      return {status:502,error};
    }
    const caps = await reply.json();
    if (caps.protocol !== 'hyperswap.v1' || caps.model !== 'hyperswap_1a_256' ||
        !['image','video','detect','reference'].every(name=>caps.features?.includes(name))) {
      return {status:422,error:'wrong_model'};
    }
    await store.putSettings(settingsKey(req), seal(JSON.stringify(connection)));
    return {url, connection:connection.id};
  }
  router.put('/config', route(async (req,res) => {
    const result = await configure(req, req.body?.url, String(req.body?.key || '').trim());
    res.status(result.status || 200).json(result);
  }));
  router.delete('/config', route(async (req,res) => {
    const saved = await load(req);
    if (saved?.id !== req.get('x-swap-connection')) return res.status(409).json({error:'connection_changed'});
    await store.putSettings(settingsKey(req), seal('null'));
    res.json({deleted:true});
  }));

  const relay = route(async (req,res) => {
    const saved = await load(req);
    if (!saved) return res.status(409).json({error:'not_connected'});
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('x-swap-connection') !== saved.id)
      return res.status(409).json({error:'connection_changed'});
    if (req.params.id && !/^[a-f0-9]{32}$/.test(req.params.id)) return res.sendStatus(404);
    let path = req.path;
    let body;
    if (req.method === 'PUT') {
      if (!Buffer.isBuffer(req.body) || !/^\d{1,9}$/.test(req.query.offset || ''))
        return res.status(400).json({error:'upload_conflict'});
      body = req.body;
      path += '?offset=' + Number(req.query.offset);
    } else if (req.method === 'POST' && !path.endsWith('/cancel')) {
      if (req.body?.consent !== true) return res.status(400).json({error:'consent_required'});
      if (req.body.source_image || JSON.stringify(req.body).length > 32768)
        return res.status(413).json({error:'upload_limit'});
      body = req.body;
    }
    const reply = await request(req, saved, path, req.method, body);
    if (!reply.ok) return failed(reply,res);
    if (path.endsWith('/result')) {
      const type = reply.headers.get('content-type');
      if (!['image/png','video/mp4'].includes(type)) throw Error('Unexpected content');
      for (const name of ['content-type','content-length','accept-ranges','content-range']) {
        const value = reply.headers.get(name);
        if (value) res.set(name, value);
      }
      if (req.query.download === '1') res.attachment('AI-Face-Swap.' + (type === 'video/mp4' ? 'mp4' : 'png'));
      res.status(reply.status);
      if (req.method === 'HEAD') return res.end();
      return pipeline(Readable.fromWeb(reply.body), res);
    }
    const data = await reply.json();
    // Do not reflect credentials even if the remote server is misconfigured.
    const serialized = JSON.stringify(data);
    if (credentials(saved.url, saved.key).secrets.some(part=>serialized.includes(part))) throw Error('Unexpected response');
    res.status(reply.status).json(data);
  });
  router.get(['/capabilities','/jobs','/jobs/:id','/jobs/:id/result'], relay);
  router.post(['/uploads','/detect','/images/face-swap','/videos/face-swap','/jobs/:id/cancel'], relay);
  router.put('/uploads/:id', express.raw({limit:chunk, inflate:false, type:'application/octet-stream'}), relay);
  router.delete(['/uploads','/jobs/:id'], relay);
  router.use((err,req,res,next) => {
    if (!err.type) return next(err);
    res.status(err.status || 400).json({error:'upload_limit'});
  });
  app.use('/api/face-swap', router);
  return configure;
}
