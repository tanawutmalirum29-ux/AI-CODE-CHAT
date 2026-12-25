import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FETCH_BUDGET, startJob, runSlice, controlJob, statusOf } from '../src/agent/agent-job.mjs';
import { createGithubClient } from '../src/agent/github-agent.mjs';
import { projectJob } from '../public/job-progress.mjs';

const sha = c => c.repeat(40);
const input = { login: 'owner', id: 'job-001', chatId: 'chat1', provider: { model: 'mock' },
  github: { repository: 'test/repo', branch: 'main' }, rate: 0.1,
  messages: [{ role: 'user', text: 'read the files' }] };
const json = data => Response.json(data);
const completion = (toolCalls = []) => ({ text: toolCalls.length ? 'progress' : 'done', usage: { in: 10, out: 1 }, toolCalls });
const read = (i, ref = 'main') => ({ name: 'github_read_file', id: 'read-' + i, input: { path: 'src/' + i, ref } });
function fixture(model, github, seed = input, limits = {}) {
  const rows = new Map();
  const db = {
    get: key => structuredClone(rows.get(key)),
    save(s, data = {}) {
      for (const [k,v] of Object.entries({ ...data, state: s })) rows.set(k, structuredClone(v));
    }
  };
  const requests = [], keys = [];
  const services = {
    token: 'fixture-credential', overflow: () => false,
    model: async (config, target, messages, key) => {
      keys.push(key);
      return model(keys.length, messages);
    },
    fetchImpl: async (href, init) => {
      const url = new URL(href);
      requests.push(init.method + ' ' + url.pathname);
      if (url.pathname === '/repos/test/repo') return json({ default_branch: 'main' });
      if (url.pathname.endsWith('/branches/main')) return json({});
      if (github) return github(url, init);
      return json({ sha: sha('a'), encoding: 'base64', content: Buffer.from(url.pathname).toString('base64') });
    }
  };
  startJob(db, seed, limits);
  const state = () => db.get('state');
  async function tick(s = state()) {
    // Drop the whole in-memory job after every alarm, as on eviction.
    await runSlice(db, s, services);
    return state();
  }
  async function drain() {
    for (let i = 0; i < 700; i++) {
      const s = await tick();
      if (s.status !== 'running') return s;
      if (s.due) { s.due = 0; db.save(s); }
    }
    assert.fail('job did not terminate');
  }
  return { db, state, tick, drain, keys, requests };
}

test('no browser heartbeat: 121 model calls, 360 file reads, real dispatch and durable tool history', async () => {
  const f = fixture((n, messages) => {
    if (n > 1) assert.equal(messages.at(-1).results.length, 3);
    return completion(n <= 120 ? [0,1,2].map(j => read(n * 3 + j)) : []);
  });
  const s = await f.drain();
  assert.equal(s.status, 'completed');
  assert.equal(s.meter.completed, 121);
  assert.equal(new Set(f.keys).size, 121);
  assert.equal(s.usage.in, 1210);
  assert.equal(s.github, 362);
  assert.equal(s.github, f.requests.length);
  assert.equal(statusOf(s).subrequests, 483);
  assert.ok(s.peak <= FETCH_BUDGET);
  assert.equal(s.retries, 0);
  assert.equal(s.tools, 360);
  assert.equal(statusOf(s).credits, 12.1);
  await f.tick();
  assert.equal(f.keys.length, 121, 'duplicate delivery after completion');
  const chat = { history: [], runs:[{id:s.id, background:true,status:'background',events:[]}], view:[{r:'a', runId:s.id}] };
  assert.equal(projectJob(chat, statusOf(s)), true);
  assert.equal(projectJob(chat, statusOf(s)), false);
  assert.equal(chat.history.length, 1);
});

test('single large tool batch spans alarms, immutable reads are cached, branch reads stay fresh', async () => {
  const f = fixture(n => completion(n === 1 ?
    [...Array.from({length:220}, (_, i) => read(i)), read(0), read(1, sha('a')), read(1, sha('a'))] : []));
  const s = await f.drain();
  assert.equal(s.tools, 223);
  assert.equal(s.github, 224);
  assert.equal(s.hits, 1);
  assert.ok(s.alarms > 10 && s.peak <= FETCH_BUDGET);
});

test('duplicate enqueue, crash during model, ambiguous provider timeout, cost ceiling', async () => {
  const f = fixture(() => completion());
  const s = startJob(f.db, input);
  assert.throws(() => startJob(f.db, { ...input, messages: [] }), /รหัสงาน/);
  s.flight = { kind: 'model', id: 'lost' };
  s.meter.attempted = 1;
  f.db.save(s);
  assert.equal((await f.drain()).meter.unknown, 1);
  assert.equal(f.keys.length, 0);
  const g = fixture(() => { throw new Error('provider timeout'); });
  assert.equal((await g.drain()).code, 'UNKNOWN_MODEL');
  await g.tick();
  assert.equal(g.keys.length, 1);
  const capped = fixture(() => completion([read(1)]), undefined, input, { AGENT_MAX_CREDITS: '0.2' });
  assert.equal((await capped.drain()).code, 'BUDGET');
  assert.equal(capped.keys.length, 2);
});

test('pause and cancellation while awaiting provider settle the call and block further tools', async () => {
  for (const command of ['pause','cancel']) {
    const f = fixture(n => completion(n === 1 ? [read(1)] : []));
    const s = f.state();
    // An incoming control event can interleave at a network await.
    const old = f.db.save;
    let requested = false;
    f.db.save = (job, records) => {
      old(job, records);
      if (!requested && job.flight?.kind === 'model') {
        requested = true;
        controlJob(f.db, job, command);
      }
    };
    await f.tick(s);
    assert.equal(f.state().tools, 0);
    assert.equal(f.state().meter.completed, 1);
    if (command === 'pause') {
      assert.equal(f.state().status, 'paused');
      controlJob(f.db, f.state(), 'resume');
      assert.equal((await f.drain()).tools, 1);
    } else assert.equal((await f.tick()).status, 'cancelled');
  }
});

test('rate limit waits for Retry-After, preserves tool cursor, retries are finite', async () => {
  let count = 0;
  const f = fixture(n => completion(n === 1 ? [read(1)] : []), () => ++count === 1 ?
    Response.json({message:'slow down'}, {status:429, headers:{'retry-after':'40'}}) :
    json({sha:sha('b'), encoding:'base64',content:'eA=='}));
  await f.tick();
  const s = await f.tick();
  assert.ok(s.due - Date.now() > 38000);
  await f.tick();
  assert.equal(count, 1);
  assert.equal((await f.drain()).meter.completed, 2);
  const g = fixture(() => { throw Object.assign(new Error('rejected'), {phase:'http_response',status:429}); });
  assert.equal((await g.drain()).code, 'RETRY_LIMIT');
  assert.equal(g.keys.length, 6);
  assert.equal(new Set(g.keys).size, 1);
});

test('two isolated projects and a Cloudflare limit distinct from GitHub networking', async () => {
  const a = fixture(() => completion());
  const b = fixture(() => completion(), null, { ...input, id:'job-002', chatId:'chat2' });
  await Promise.all([a.drain(),b.drain()]);
  assert.notEqual(a.keys[0], b.keys[0]);
  const client = createGithubClient({ token:'fixture', fetchImpl: async () => { throw Error('Too many subrequests by single Worker invocation.'); } });
  await assert.rejects(client.repository('test/repo'), e => e.code === 'CF_SUBREQUEST_LIMIT' && !/Could not reach/.test(e.message));
});

test('one 70-file commit, eviction between chunks, PATCH applied but response lost', async () => {
  let head = sha('a'), patches = 0, commits = 0, blobs = 0;
  const files = Array.from({length:70}, (_, i) => ({path:'file'+i, content:'value'+i}));
  const f = fixture(n => completion(n === 1 ? [{name:'github_commit_files', id:'commit',
    input:{base_sha:sha('a'), message:'one commit', files}}] : []), (url, init) => {
    const path = url.pathname;
    if (path.endsWith('/git/ref/heads/main')) return json({object:{sha:head}});
    if (path.includes('/git/commits/')) return json({tree:{sha:sha('b')}});
    if (path.includes('/git/trees/')) return json({tree:[]});
    if (path.endsWith('/git/blobs')) { blobs++; return json({sha:sha('c')}); }
    if (path.endsWith('/git/trees')) return json({sha:sha('d')});
    if (path.endsWith('/git/commits')) { commits++; return json({sha:sha('e')}); }
    if (init.method === 'PATCH') { patches++; head = sha('e'); throw Error('lost ack'); }
    throw Error(path);
  });
  const s = await f.drain();
  assert.equal(s.status, 'completed');
  assert.equal(blobs, 70);
  assert.equal(commits, 1);
  assert.equal(patches, 1);
  assert.equal(s.writes, 1);
  assert.ok(s.peak <= FETCH_BUDGET);
  assert.equal(f.keys.length, 2);
});

test('existing PR and repeated branch command never create duplicates', async () => {
  const post = (id, path, body) => ({ id, name:'github_request', input:{method:'POST',path,body} });
  const branch = {ref:'refs/heads/feature',sha:sha('a')};
  const pr = {head:'feature',base:'main',title:'feature'};
  let branches = 0, prs = 0;
  const f = fixture(n => completion(n === 1 ? [post('a','git/refs',branch),post('b','git/refs',branch),
    post('c','pulls',pr)] : []), (url, init) => {
    if (init.method === 'GET') return json([{head:{label:'test:feature'},base:{ref:'main'},number:7}]);
    if (url.pathname.endsWith('/pulls')) prs++;
    else branches++;
    return json({object:{sha:sha('a')}});
  });
  const s = await f.drain();
  assert.equal(s.status, 'completed');
  assert.equal(branches,1);
  assert.equal(prs,0);
  assert.equal(s.tools,3);
  assert.equal(s.recent[2].ok,true);
});

test('ambiguous write without authoritative confirmation cannot be retried by another model turn', async () => {
  const f = fixture(() => completion([{ id:'a', name:'github_request',
    input:{method:'POST',path:'issues',body:{title:'Check'}} }]), () => { throw new Error('timeout'); });
  const s = await f.drain();
  assert.equal(s.code,'UNKNOWN_WRITE');
  assert.equal(f.keys.length,1);
  assert.equal(f.requests.filter(x=>x.startsWith('POST')).length,1);
});

test('a rejected model request and a failed GitHub read do not charge extra model calls on resume', async () => {
  const f = fixture(n => {
    if (n===1) throw Object.assign(new Error('rate'),{phase:'http_response',status:429});
    return completion(n===2?[read(0)]:[]);
  }, (()=>{let failed=false;return ()=>{
    if (!failed) { failed=true; throw Error('connection reset'); }
    return json({sha:sha('f'), encoding:'base64',content:'eA=='});
  };})());
  const s=await f.drain();
  assert.equal(s.status,'completed');
  assert.equal(s.retries,2);
  assert.equal(s.meter.failed,1);
  assert.equal(s.meter.completed,2);
  assert.equal(s.meter.attempted,3);
  assert.equal(f.keys[0],f.keys[1]);
  assert.notEqual(f.keys[1],f.keys[2]);
});

test('length continues across alarms without replaying partial tool calls or exceeding budget', async () => {
  const f=fixture((n,messages)=>{
    if (n===1) return {...completion(),text:'part 1 ',truncated:true};
    assert.equal(messages.at(-1).internal,true);
    return {...completion(),text:'part 2'};
  });
  const s=await f.drain();
  assert.equal(s.status,'completed');
  assert.equal(s.output,'part 1 part 2');
  assert.equal(new Set(f.keys).size,2);
  const limited=fixture(()=>({...completion(),truncated:true}),null,input,{AGENT_MAX_CALLS:1});
  assert.equal((await limited.drain()).code,'BUDGET');
  assert.equal(limited.keys.length,1);
  const pending=fixture(n=>n===1?{...completion([read(1)]),truncated:true}:completion());
  const result=await pending.drain();
  assert.equal(result.code,'OUTPUT_LIMIT');
  assert.equal(result.tools,0);
  assert.equal(result.status,'attention');
  assert.deepEqual(pending.db.get('turn:1').toolCalls,[]);
  const repeated=fixture(()=>({...completion(),truncated:true}));
  assert.equal((await repeated.drain()).code,'OUTPUT_LIMIT');
  assert.equal(repeated.keys.length,2);
});
