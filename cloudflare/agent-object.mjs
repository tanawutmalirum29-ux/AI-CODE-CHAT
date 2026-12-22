import { DurableObject } from 'cloudflare:workers';
import { initializeWorkerApplication, agentServices } from '../server.js';
import { workerRequest } from '../worker-runtime.mjs';
import { checkpointStore } from '../agent-checkpoint.mjs';
import { controlJob, runSlice, startJob, statusOf } from '../agent-job.mjs';

const WEEK = 7 * 86400000;

// Internal binding only. Public calls pass through the Express admin, revocation,
// origin and ownership checks. One object, one alarm, one in-flight operation.
export class CodingJob extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = checkpointStore(ctx.storage, env);
    this.state = this.db.get('state');
  }

  async fetch(request) {
    const { command, input, cursor } = await request.json();
    const storage = this.ctx.storage;
    if (command === 'start') {
      try {
        if (!this.state) {
          this.state = startJob(this.db, input, this.env);
          await storage.setAlarm(Date.now() + 100);
        } else {
          startJob(this.db, input, this.env); // validate idempotency fingerprint
        }
      } catch (error) {
        if (error.code === 'CONFLICT') return Response.json({ error: error.message }, { status: 409 });
        throw error;
      }
    }
    const s = this.state;
    if (!s) return Response.json({ error: 'ยังไม่พบงานบนเซิร์ฟเวอร์' }, { status: 404 });
    if (command === 'tools') {
      if (s.expired) return Response.json({error:'ผลเครื่องมือครบกำหนดจัดเก็บแล้ว'}, {status:410});
      const items = [];
      let next = Number.isSafeInteger(cursor) && cursor > 0 ? Math.min(cursor,s.tools) : s.tools;
      // Return only model-visible results. Never serialize the model's private
      // reasoning, provider configuration, request headers or tool arguments.
      while (next > 0 && items.length < 4) {
        const { key, number, turn, name, path, ok, requests } = this.db.get('index:' + next--);
        items.push({ number, turn, name, path, ok, requests, content: this.db.get(key).content });
      }
      return Response.json({ items, next });
    }
    if (['pause', 'resume', 'cancel'].includes(command)) {
      controlJob(this.db, s, command);
      if (!this.busy && !s.expired) await this.schedule();
    }
    return Response.json(statusOf(s));
  }

  async schedule() {
    const s = this.state;
    if (s.status === 'paused') return this.ctx.storage.deleteAlarm();
    if (s.published) {
      if (Date.now() >= s.finished + WEEK) {
        this.db.purge(s);
        this.state = this.db.get('state');
        return;
      }
      return this.ctx.storage.setAlarm(s.finished + WEEK);
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 500, s.due || 0));
  }

  async alarm() {
    const s = this.state;
    if (!s || this.busy || s.expired) return;
    if (s.published || s.status === 'paused' || s.due > Date.now()) return this.schedule();
    this.busy = true;
    try {
      // Re-arm before I/O. If this isolate dies after dispatch, the next
      // alarm sees the intent, never a blank model turn or blind write.
      await this.ctx.storage.setAlarm(Date.now() + 10 * 60000);
      const response = await workerRequest(async () => {
        await initializeWorkerApplication(this.env);
        if (!s.finished) {
          const services = await agentServices.prepare(this.db.get('config'), s);
          if (!services && !s.finished) {
            if (s.flight?.kind === 'model') s.meter.unknown++;
            Object.assign(s, { status: 'attention', stage: 'ตรวจสอบการเชื่อมต่อ GitHub หรือ Provider และประวัติแชท', code: 'SETTINGS_CHANGED', finished: Date.now() });
            this.db.save(s);
          } else if (services) await runSlice(this.db, s, services);
        }
        if (s.finished) {
          await agentServices.publish(s.login, s.chatId, statusOf(s));
          s.published = true;
          this.db.save(s, { config: undefined });
        }
        return new Response(null);
      }, this.env);
      if (!response.ok) {
        // Reload only committed state. Database interruptions have their own
        // finite retry budget, independent of provider/GitHub attempts.
        this.state = this.db.get('state');
        const saved = this.state;
        saved.failures = (saved.failures || 0) + 1;
        if (saved.failures <= 5) {
          saved.due = Date.now() + 2000 * 2 ** saved.failures;
          if (!saved.finished) saved.stage = 'กำลังรอ API · ฐานข้อมูล';
        } else {
          if (!saved.finished) {
            if (saved.flight?.kind === 'model') saved.meter.unknown++;
            Object.assign(saved, { status: 'attention', stage: 'ตรวจสอบฐานข้อมูลและผลคำขอล่าสุด', code: 'STORAGE', finished: Date.now() });
          }
          saved.published = true; // status remains retrievable even if chat sync failed
        }
        this.db.save(saved, saved.finished ? { config: undefined } : {});
      }
    } finally {
      this.busy = false;
    }
    await this.schedule();
  }
}
