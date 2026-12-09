// Test-only HTTP fixture. It emulates GPU job state and a coding tool response;
// it never runs a GPU/model or contacts an external provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export async function createWorkerTestProvider() {
  const key = 'ci-fake-provider-not-a-real-credential';
  const imageModel = 'qwen-rapid-aio-nsfw-v23', codingModel = 'ci-fake-coding-model';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const codingFile = { path: 'ci-worker-fixture.mjs', content: 'export const answer = 42;\n' };
  const jobs = new Map(), byKey = new Map(), calls = [], errors = [];
  const snapshot = job => ({ id: job.id, status: job.status, stage: job.status, progress: job.status === 'completed' ? 100 : 37, elapsed_seconds: 12 });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid'), owner = req.headers['x-bridge-owner'];
    calls.push({ method: req.method, path: url.pathname, owner });
    const json = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      assert.equal(req.headers.authorization, 'Bearer ' + key, 'Fixture requires the saved provider key.');
      if (url.pathname === '/v1/capabilities' && req.method === 'GET') {
        return json({ object: 'bridge.capabilities', protocol: 'ai-code-chat.image-jobs.v1', image_jobs: { version: 1 } });
      }
      if (req.method === 'POST' && ['/v1/images/jobs', '/v1/chat/completions'].includes(url.pathname)) {
        let raw = '';
        for await (const chunk of req) { raw += chunk; assert.ok(raw.length <= 1024 * 1024, 'Fixture request too large.'); }
        const body = JSON.parse(raw);
        if (url.pathname === '/v1/chat/completions') {
          assert.equal(body.model, codingModel); assert.equal(body.stream, true);
          assert.ok(body.tools.some(tool => tool.function.name === 'local_write_files'));
          assert.ok(body.tools.every(tool => tool.function.name !== 'local_run'), 'Workers must keep shell execution disabled.');
          const followup = body.messages.some(message => message.role === 'tool');
          const delta = followup ? { content: 'Fake coding fixture finished.' } : { tool_calls: [{
            index: 0, id: 'ci-write-file', type: 'function', function: {
              name: 'local_write_files', arguments: JSON.stringify({ files: [codingFile], done: true })
            }
          }] };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          return res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: followup ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
        }
        assert.match(owner || '', /^[a-f0-9]{64}$/); assert.equal(body.model, imageModel);
        const requestKey = req.headers['idempotency-key']; assert.ok(requestKey);
        const slot = owner + ':' + requestKey;
        let job = byKey.get(slot);
        if (!job) { job = { id: randomUUID(), owner, status: 'processing' }; jobs.set(job.id, job); byKey.set(slot, job); }
        return json(snapshot(job), 202);
      }
      assert.match(owner || '', /^[a-f0-9]{64}$/);
      if (url.pathname.startsWith('/v1/images/jobs/by-key/')) {
        const job = byKey.get(owner + ':' + decodeURIComponent(url.pathname.split('/').at(-1)));
        return job ? json(snapshot(job)) : json({ error: 'not found' }, 404);
      }
      const match = /^\/v1\/images\/jobs\/([^/]+)(?:\/(cancel|result))?$/.exec(url.pathname);
      const job = match && jobs.get(match[1]);
      if (!job || job.owner !== owner) return json({ error: 'not found' }, 404);
      if (match[2] === 'cancel' && req.method === 'POST') { job.status = 'cancelled'; return json(snapshot(job)); }
      if (match[2] === 'result' && req.method === 'GET') {
        assert.equal(job.status, 'completed');
        return json({ data: [{ b64_json: png.toString('base64') }] });
      }
      assert.equal(req.method, 'GET'); assert.equal(match[2], undefined);
      return json(snapshot(job));
    } catch (error) {
      errors.push(error.message);
      if (!res.headersSent) json({ error: 'Fake provider assertion failed: ' + error.message }, 500);
      else res.destroy(error);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let closing;
  return {
    key, imageModel, codingModel, png, codingFile, jobs, calls, errors,
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    complete(id) { const job = jobs.get(id); assert.ok(job); job.status = 'completed'; },
    close() {
      return closing ||= new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  };
}
