// 定时任务：一次性 / 每天 HH:mm / 标准 5 段 cron，到期自动在会话中触发回合
// 持久化 data/jobs.json；执行 = 内核自调用 /turns（复用整条回合管线：工具/审批/事件/通知）
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

export interface Job {
  id: string;
  name: string;
  type: 'once' | 'daily' | 'cron';
  at?: string; // once: ISO 时间或 'YYYY-MM-DD HH:mm'（本地）
  time?: string; // daily: 'HH:mm'（本地）
  cron?: string; // cron: 标准 5 段（分 时 日 月 周）
  prompt: string;
  sessionMode: 'new' | string; // 'new' = 每次新建会话；否则固定 sessionId
  enabled: boolean;
  lastRun?: string;
  lastStatus?: 'ok' | 'fail';
  lastError?: string;
  runCount?: number;
}

export interface JobsDeps {
  workspaceRoot: string;
  log: (line: string) => void;
  /** 到期执行：创建会话（如需）并触发回合；返回会话 id */
  runTurn: (job: Job) => Promise<string>;
}

function parseLocal(v: string): Date | null {
  // 支持 'YYYY-MM-DD HH:mm'（本地时区）
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

function nextDaily(hhmm: string, from = new Date()): Date {
  const [h, mi] = hhmm.split(':').map(Number);
  const d = new Date(from);
  d.setHours(h ?? 0, mi ?? 0, 0, 0);
  if (d.getTime() <= from.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

// ---- cron 5 段解析（分 时 日 月 周）：支持 * / , - ----
type FieldSet = { min: number; max: number; values: Set<number> };

function parseField(expr: string, min: number, max: number): FieldSet | null {
  const values = new Set<number>();
  for (const term of expr.split(',')) {
    const t = term.trim();
    if (!t) return null;
    let body = t;
    let step = 1;
    if (t.startsWith('*/')) {
      body = '*';
      step = Number(t.slice(2)) || 0;
      if (step <= 0) return null;
    } else if (t.includes('/')) {
      const [range, s] = t.split('/');
      body = range;
      step = Number(s) || 0;
      if (step <= 0) return null;
    }
    let lo = min, hi = max;
    if (body !== '*') {
      if (body.includes('-')) {
        const [a, b] = body.split('-').map(Number);
        if (isNaN(a) || isNaN(b)) return null;
        lo = a; hi = b;
      } else {
        const n = Number(body);
        if (isNaN(n)) return null;
        lo = hi = n;
      }
    }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { min, max, values };
}

/** 解析 cron 表达式；非法返回 null。dow: 0/7 = 周日 */
export function parseCron(expr: string): { minute: FieldSet; hour: FieldSet; dom: FieldSet; mon: FieldSet; dow: FieldSet } | null {
  const parts = String(expr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseField(parts[0]!, 0, 59);
  const hour = parseField(parts[1]!, 0, 23);
  const dom = parseField(parts[2]!, 1, 31);
  const mon = parseField(parts[3]!, 1, 12);
  let dow = parseField(parts[4]!, 0, 7);
  if (dow?.values.has(7)) {
    dow.values.delete(7);
    dow.values.add(0);
  }
  if (!minute || !hour || !dom || !mon || !dow) return null;
  return { minute, hour, dom, mon, dow };
}

/** cron 下次触发时间（从 from 的下一分钟开始逐分钟前向扫描，上限 1 年） */
export function cronNext(expr: string, from = new Date()): Date | null {
  const f = parseCron(expr);
  if (!f) return null;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = from.getTime() + 366 * 86_400_000;
  while (d.getTime() <= limit) {
    if (f.mon.values.has(d.getMonth() + 1) &&
        f.dom.values.has(d.getDate()) &&
        f.dow.values.has(d.getDay()) &&
        f.hour.values.has(d.getHours()) &&
        f.minute.values.has(d.getMinutes())) {
      return new Date(d);
    }
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

/** 任务的下次执行时间（毫秒）；不可调度返回 null */
export function nextRunAt(job: Job): number | null {
  if (!job.enabled) return null;
  if (job.type === 'once') {
    const t = job.at ? parseLocal(job.at) ?? new Date(job.at) : null;
    if (!t || isNaN(t.getTime())) return null;
    // 已过期的一次性任务：保存后 5 分钟内仍补跑一次，否则不再调度
    return t.getTime() > Date.now() - 5 * 60_000 ? t.getTime() : null;
  }
  if (job.type === 'cron') return job.cron ? cronNext(job.cron)?.getTime() ?? null : null;
  return nextDaily(job.time || '09:00').getTime();
}

export class JobStore {
  private jobs: Job[] = [];
  private file: string;
  private timer: NodeJS.Timeout | null = null;
  /** 正在触发的 job（防同一分钟重复） */
  private firing = new Set<string>();

  private deps: JobsDeps;

  constructor(deps: JobsDeps) {
    this.deps = deps;
    this.file = resolve(deps.workspaceRoot, 'data', 'jobs.json');
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (existsSync(this.file)) this.jobs = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      this.jobs = [];
    }
  }

  list(): Job[] {
    return this.jobs;
  }

  add(j: Partial<Job>): Job {
    const job: Job = {
      id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: String(j.name ?? '未命名任务').slice(0, 60),
      type: j.type === 'cron' ? 'cron' : j.type === 'daily' ? 'daily' : 'once',
      at: j.at,
      time: j.time,
      cron: typeof j.cron === 'string' ? j.cron.trim() : undefined,
      prompt: String(j.prompt ?? '').slice(0, 4000),
      sessionMode: j.sessionMode && j.sessionMode !== 'new' ? String(j.sessionMode) : 'new',
      enabled: j.enabled !== false,
      runCount: 0,
    };
    this.jobs.push(job);
    this.save();
    return job;
  }

  remove(id: string): boolean {
    const n = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length !== n) this.save();
    return this.jobs.length !== n;
  }

  setEnabled(id: string, enabled: boolean): Job | null {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return null;
    j.enabled = enabled;
    this.save();
    return j;
  }

  get(id: string): Job | null {
    return this.jobs.find((x) => x.id === id) ?? null;
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify(this.jobs, null, 2), 'utf8');
    } catch (e) {
      this.deps.log(`[jobs] 保存失败: ${(e as Error).message}`);
    }
  }

  private async fire(job: Job): Promise<void> {
    if (this.firing.has(job.id)) return;
    this.firing.add(job.id);
    const notify = (title: string, body: string, kind: string): void => {
      try {
        const f = resolve(this.deps.workspaceRoot, 'data', 'notifications.jsonl');
        mkdirSync(resolve(f, '..'), { recursive: true });
        appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), kind, title, body }) + '\n', 'utf8');
      } catch { /* 通知记录失败不影响任务 */ }
    };
    try {
      this.deps.log(`[jobs] 触发「${job.name}」`);
      const sid = await this.deps.runTurn(job);
      job.lastRun = new Date().toISOString();
      job.lastStatus = 'ok';
      job.lastError = '';
      job.runCount = (job.runCount ?? 0) + 1;
      this.save();
      if (job.type === 'once') job.enabled = false; // 一次性任务跑完即停用
      this.save();
      notify(`⏰ 任务「${job.name}」已触发`, `已派发到会话 ${sid}`, 'job');
      this.deps.log(`[jobs] 「${job.name}」已派发 → 会话 ${sid}`);
    } catch (e) {
      job.lastRun = new Date().toISOString();
      job.lastStatus = 'fail';
      job.lastError = (e as Error).message;
      this.save();
      notify(`⏰ 任务「${job.name}」触发失败`, (e as Error).message.slice(0, 200), 'job-error');
      this.deps.log(`[jobs] 「${job.name}」触发失败: ${(e as Error).message}`);
    } finally {
      this.firing.delete(job.id);
    }
  }

  /** 手动立即执行 */
  async runNow(id: string): Promise<boolean> {
    const job = this.get(id);
    if (!job) return false;
    await this.fire(job);
    return true;
  }

  /** 每 20s 扫描到期任务 */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const job of this.jobs) {
        const at = nextRunAt(job);
        if (at === null) continue;
        if (at - Date.now() <= 20_000) void this.fire(job);
      }
    }, 20_000);
    this.timer.unref?.();
    const n = this.jobs.filter((j) => j.enabled).length;
    if (n) this.deps.log(`[jobs] 定时任务调度器已启动（${n} 个启用）`);
  }
}
