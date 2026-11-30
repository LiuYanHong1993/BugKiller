// 定时任务：cron 简化版（一次性 / 每天 HH:mm），到期自动在会话中触发回合
// 持久化 data/jobs.json；执行 = 内核自调用 /turns（复用整条回合管线：工具/审批/事件/通知）
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';

export interface Job {
  id: string;
  name: string;
  type: 'once' | 'daily';
  at?: string; // once: ISO 时间或 'YYYY-MM-DD HH:mm'（本地）
  time?: string; // daily: 'HH:mm'（本地）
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

/** 任务的下次执行时间（毫秒）；不可调度返回 null */
export function nextRunAt(job: Job): number | null {
  if (!job.enabled) return null;
  if (job.type === 'once') {
    const t = job.at ? parseLocal(job.at) ?? new Date(job.at) : null;
    if (!t || isNaN(t.getTime())) return null;
    // 已过期的一次性任务：保存后 5 分钟内仍补跑一次，否则不再调度
    return t.getTime() > Date.now() - 5 * 60_000 ? t.getTime() : null;
  }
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
      type: j.type === 'daily' ? 'daily' : 'once',
      at: j.at,
      time: j.time,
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
      this.deps.log(`[jobs] 「${job.name}」已派发 → 会话 ${sid}`);
    } catch (e) {
      job.lastRun = new Date().toISOString();
      job.lastStatus = 'fail';
      job.lastError = (e as Error).message;
      this.save();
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
