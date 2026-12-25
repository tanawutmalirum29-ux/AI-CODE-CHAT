// Only an authenticated administrator can submit jobs. Workers can take or
// respond to matching jobs, never specify a URL, create jobs or read settings.
import { createHash, randomUUID } from 'node:crypto';

export const digest = value => createHash('sha256').update(value).digest('base64url');
const invalid = status => new Response(null, {status});
const secretPattern = /^(Pair|Bearer) [A-Za-z0-9_-]{43}$/;
const maxBody = 16 * 1024 * 1024;

// One instance per Node backend or per Cloudflare queue Durable Object.
// Prompts, SSE buffers and unredeemed offers are never written to storage.
// Dropping a connection must not cause the same inference to be issued twice.
export function createAIQueue() {
  const jobs = new Map(), waiting = new Map(), recent = new Map();
  const revoked = new Map(), used = new Map();
  function remember(map,channel,ms) {
    if (map.size>=512) map.delete(map.keys().next().value);
    map.set(channel,Date.now()+ms);
  }
  function submit(auth, {kind, payload}, signal) {
    if (!['pair','models','chat'].includes(kind) || (kind === 'pair') !== auth.startsWith('Pair '))
      return invalid(400);
    if (jobs.size >= 64 || signal?.aborted) return invalid(503);
    if (Buffer.byteLength(JSON.stringify(payload)) > maxBody) return invalid(413);
    const channel = digest(auth);
    if (used.get(channel) > Date.now() || revoked.get(channel) > Date.now()) return invalid(410);
    const active = [...jobs.values()].filter(job => job.channel === channel);
    if (active.length >= 4 || (kind === 'pair' && active.length)) return invalid(409);
    const id = randomUUID();
    return new Promise(resolve => {
      let timer, controller, bytes = 0, seq = 0;
      function finish(status = 200) {
        if (!jobs.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!controller) resolve(invalid(status));
        else if (status === 200) controller.close();
        else if (status !== 499) controller.error(Error('AI Server Offline'));
      }
      const abort = () => finish(503);
      const deadline = ms => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(504), ms);
      };
      const job = {
        channel, taken:false, abort,
        take() {
          job.taken = true;
          deadline(kind === 'chat' ? 120000 : 14000);
          return Response.json({id,kind,payload});
        },
        reply(body) {
          if (!job.taken || body.seq !== seq || typeof body.chunk !== 'string') return invalid(409);
          if (body.error === true) { finish(502); return invalid(204); }
          const chunk = Buffer.from(body.chunk);
          bytes += chunk.byteLength;
          if (bytes > (kind === 'chat' ? maxBody : 128 * 1024) || (kind !== 'chat' && body.done !== true)) {
            finish(502); return invalid(413);
          }
          seq++;
          if (!controller) {
            const stream = new ReadableStream({
              start(c) { controller = c; },
              cancel: () => finish(499)
            });
            resolve(new Response(stream, {headers:{
              'content-type':kind === 'chat' ? 'text/event-stream' : 'application/json',
              'cache-control':'private, no-store, no-transform'
            }}));
          }
          if (chunk.length) controller.enqueue(chunk);
          if (body.done === true) {
            if (kind === 'pair') remember(used,channel,610000);
            finish();
          }
          else deadline(120000);
          return invalid(204);
        }
      };
      jobs.set(id,job);
      signal?.addEventListener('abort',abort,{once:true});
      deadline(kind === 'pair' ? 18000 : 12000);
      waiting.get(channel)?.(job.take());
    });
  }
  function poll(auth, signal) {
    const channel = digest(auth);
    if (revoked.get(channel) > Date.now()) return Response.json({kind:'revoke'});
    const match = [...jobs.values()].find(job => job.channel === channel && !job.taken);
    if (match) {
      if (auth.startsWith('Bearer ')) {
        if (recent.size >= 200) recent.delete(recent.keys().next().value);
        recent.set(channel,Date.now());
      }
      return match.take();
    }
    // Unknown credentials cost no persistent state or open long poll.
    if (!recent.has(channel) || Date.now() - recent.get(channel) > 300000) return invalid(204);
    if (waiting.has(channel)) return invalid(409);
    return new Promise(resolve => {
      const end = () => wake(invalid(204));
      const timer = setTimeout(end,20000);
      function wake(result) {
        clearTimeout(timer);
        signal?.removeEventListener('abort',end);
        waiting.delete(channel);
        resolve(result);
      }
      waiting.set(channel,wake);
      signal?.addEventListener('abort',end,{once:true});
    });
  }
  return function dispatch(action, auth, body, signal) {
    if (!secretPattern.test(auth)) return invalid(401);
    if (action === 'submit') return submit(auth,body,signal);
    if (action === 'poll') return poll(auth,signal);
    if (action === 'revoke') {
      const channel=digest(auth);
      remember(revoked,channel,86400000);
      for (const job of jobs.values()) if (job.channel===channel) job.abort();
      waiting.get(channel)?.(Response.json({kind:'revoke'}));
      recent.delete(channel);
      return invalid(204);
    }
    const job = jobs.get(body?.id);
    if (action !== 'reply' || !job || job.channel !== digest(auth)) return invalid(410);
    return job.reply(body);
  };
}

// The internal URL is a service binding only. It is never passed to network fetch.
export function workerQueue(binding) {
  return (action, auth, body, signal) => binding.getByName('ai-server-queue-v1').fetch(
    'https://queue.internal/_ai/' + action, {
      method:'POST', headers:{authorization:auth, 'content-type':'application/json'},
      body:JSON.stringify(body), signal, redirect:'error'
    });
}

export function workerHandler(dispatch) {
  return async (req,res) => {
    const auth = req.get('authorization');
    if (req.get('origin') || !secretPattern.test(auth)) return res.sendStatus(401);
    const action = req.body?.action;
    if (action !== 'poll' && action !== 'reply') return res.sendStatus(400);
    const ac = new AbortController();
    res.once('close', () => ac.abort());
    try {
      const result = await dispatch(action,auth,req.body,ac.signal);
      res.status(result.status).type('application/json').end(Buffer.from(await result.arrayBuffer()));
    } catch { if (!res.headersSent) res.sendStatus(503); }
  };
}
