// 会话存档：JSONL 追加写（一行一事件），支持列表与回放
// 会话事实层（JSONL）

import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export type SessionEventType =
  | 'session_start'
  | 'user'
  | 'assistant'
  | 'tool_call'
  | 'tool_result'
  | 'approval_request'
  | 'approval_decision'
  | 'compaction'
  | 'note';

export interface SessionEvent {
  seq: number;
  ts: string;
  type: SessionEventType;
  [key: string]: unknown;
}

export interface SessionSummary {
  id: string;
  file: string;
  title: string;
  mtimeMs: number;
  events: number;
  archived: boolean;
  /** 会话工作区（相对平台根；空 = 平台公共工作区） */
  workspace: string;
}

const SCHEMA = 'myagent.session/v1';

export class SessionStore {
  private dir: string;
  private counters = new Map<string, number>();
  /** list() 缓存：mtime 未变的文件直接复用上次解析结果（大库下 list 从 O(N×全文件) 降到 O(变更文件数)） */
  private listCache = new Map<string, { mtimeMs: number; size: number; title: string; archived: boolean; workspace: string; lines: number }>();

  constructor(dir: string) {
    this.dir = dir;
  }

  get sessionsDir(): string {
    return this.dir;
  }

  async create(title: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const id = newId();
    const start: SessionEvent = { seq: 1, ts: now(), type: 'session_start', title, schema: SCHEMA };
    this.counters.set(id, 1);
    await appendFile(this.fileOf(id), JSON.stringify(start) + '\n', 'utf8');
    return id;
  }

  async append(
    sessionId: string,
    type: SessionEventType,
    data: Record<string, unknown> = {},
  ): Promise<SessionEvent> {
    const known = this.counters.get(sessionId) ?? (await this.countExisting(sessionId));
    const seq = known + 1;
    this.counters.set(sessionId, seq);
    const ev: SessionEvent = { seq, ts: now(), type, ...data };
    await appendFile(this.fileOf(sessionId), JSON.stringify(ev) + '\n', 'utf8');
    return ev;
  }

  async list(): Promise<SessionSummary[]> {
    await mkdir(this.dir, { recursive: true });
    const files = (await readdir(this.dir)).filter((f) => f.endsWith('.jsonl')).sort();
    const out: SessionSummary[] = [];
    for (const f of files) {
      const full = join(this.dir, f);
      const st = await stat(full);
      const cached = this.listCache.get(f);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        out.push({ id: f.replace(/\.jsonl$/, ''), file: full, title: cached.title, mtimeMs: st.mtimeMs, events: cached.lines, archived: cached.archived, workspace: cached.workspace });
        continue;
      }
      const text = await readFile(full, 'utf8');
      const lines = text.split('\n').filter((l) => l.trim().length > 0);
      let title = '';
      let archived = false;
      let workspace = '';
      if (lines.length > 0) {
        try {
          const first = JSON.parse(lines[0] as string) as { title?: unknown; archived?: unknown; workspace?: unknown };
          title = String(first.title ?? '');
          archived = first.archived === true;
          workspace = String(first.workspace ?? '');
        } catch {
          title = '(损坏的首行)';
        }
      }
      this.listCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, title, archived, workspace, lines: lines.length });
      out.push({ id: f.replace(/\.jsonl$/, ''), file: full, title, mtimeMs: st.mtimeMs, events: lines.length, archived, workspace });
    }
    // 清理已删除文件的缓存
    const alive = new Set(files);
    for (const k of this.listCache.keys()) if (!alive.has(k)) this.listCache.delete(k);
    return out.reverse();
  }

  async read(sessionId: string): Promise<SessionEvent[]> {
    let text: string;
    try {
      text = await readFile(this.fileOf(sessionId), 'utf8');
    } catch {
      throw new Error(`会话不存在：${sessionId}`);
    }
    return text
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as SessionEvent);
  }

  /** 事件轮询热路径：增量读（JSONL append-only，只读新增字节；重写/截断时自动回退全量并重建缓存） */
  private readCache = new Map<string, { offset: number; lastSeq: number; mtimeMs: number; size: number }>();

  async readSince(sessionId: string, since: number): Promise<{ events: SessionEvent[]; lastSeq: number }> {
    const full = this.fileOf(sessionId);
    let st;
    try {
      st = await stat(full);
    } catch {
      throw new Error(`会话不存在：${sessionId}`);
    }
    const c = this.readCache.get(sessionId);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) {
      return { events: [], lastSeq: c.lastSeq }; // 文件未变
    }
    // 尝试增量（append-only 场景）
    if (c && st.size > c.size) {
      const fh = await open(full, 'r');
      try {
        const len = st.size - c.size;
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, c.size);
        const evs = buf
          .toString('utf8')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as SessionEvent);
        // 连续性校验：新事件必须紧接缓存末尾（否则文件被重写 → 回退全量）
        if (evs.length === 0 || Number(evs[0]!.seq) === c.lastSeq + 1) {
          const lastSeq = evs.length ? Number(evs[evs.length - 1]!.seq) : c.lastSeq;
          this.readCache.set(sessionId, { offset: st.size, lastSeq, mtimeMs: st.mtimeMs, size: st.size });
          return { events: evs.filter((e) => Number(e.seq) > since), lastSeq };
        }
      } finally {
        await fh.close();
      }
    }
    // 全量回退 + 重建缓存
    const evs = await this.read(sessionId);
    const lastSeq = evs.length ? Number(evs[evs.length - 1]!.seq) : 0;
    this.readCache.set(sessionId, { offset: st.size, lastSeq, mtimeMs: st.mtimeMs, size: st.size });
    return { events: evs.filter((e) => Number(e.seq) > since), lastSeq };
  }

  /** 删除会话存档（UI 与 API 的删除入口）；不存在时静默成功 */
  async delete(sessionId: string): Promise<void> {
    if (!/^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/.test(sessionId)) {
      throw new Error(`非法会话 ID：${sessionId}`);
    }
    this.counters.delete(sessionId);
    await rm(this.fileOf(sessionId), { force: true });
  }

  /** 重命名（改写首行 session_start 的 title） */
  async rename(sessionId: string, title: string): Promise<void> {
    const events = await this.read(sessionId);
    if (events.length === 0) throw new Error(`会话不存在：${sessionId}`);
    events[0] = { ...events[0]!, title: title.slice(0, 60) };
    await writeFile(this.fileOf(sessionId), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  }

  /** 会话工作区（相对平台根；空 = 平台公共工作区） */
  async getWorkspace(sessionId: string): Promise<string> {
    const events = await this.read(sessionId).catch(() => [] as SessionEvent[]);
    const first = events[0] as Record<string, unknown> | undefined;
    return first ? String(first.workspace ?? '') : '';
  }

  /** 设置会话工作区（改写首行 workspace 字段） */
  async setWorkspace(sessionId: string, ws: string): Promise<void> {
    const events = await this.read(sessionId);
    if (events.length === 0) throw new Error(`会话不存在：${sessionId}`);
    events[0] = { ...events[0]!, workspace: String(ws).trim() };
    await writeFile(this.fileOf(sessionId), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  }

  /** 会话级模型参数（首行 params 字段；null = 跟随全局设置） */
  async getParams(sessionId: string): Promise<{ temperature?: number; maxTokens?: number | null } | null> {
    const events = await this.read(sessionId).catch(() => [] as SessionEvent[]);
    const first = events[0] as Record<string, unknown> | undefined;
    const p = first?.params as { temperature?: number; maxTokens?: number | null } | undefined;
    return p && typeof p === 'object' ? p : null;
  }

  /** 设置会话级模型参数（改写首行 params 字段；传 null 清除） */
  async setParams(sessionId: string, params: { temperature?: number; maxTokens?: number | null } | null): Promise<void> {
    const events = await this.read(sessionId);
    if (events.length === 0) throw new Error(`会话不存在：${sessionId}`);
    const first = { ...(events[0] as Record<string, unknown>) };
    if (params) first.params = params;
    else delete first.params;
    events[0] = first as SessionEvent;
    await writeFile(this.fileOf(sessionId), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  }

  /** 截断重发：丢弃 seq >= beforeSeq 的全部事件，返回保留条数（编辑消息后重发用） */
  async truncateTo(sessionId: string, beforeSeq: number): Promise<number> {
    if (!Number.isFinite(beforeSeq) || beforeSeq < 2) {
      throw new Error('beforeSeq 需 ≥ 2（不能截掉会话起点）');
    }
    const events = await this.read(sessionId);
    const kept = events.filter((e) => e.seq < beforeSeq);
    if (kept.length === 0) throw new Error('截断后无内容');
    await writeFile(this.fileOf(sessionId), kept.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    this.counters.set(sessionId, kept.length);
    return kept.length;
  }

  /** 分叉会话：复制全部（或 uptoSeq 及之前）事件到新会话（标题加「（分叉）」），返回新 id */
  async fork(sessionId: string, uptoSeq?: number): Promise<string> {
    const events = await this.read(sessionId);
    if (events.length === 0) throw new Error(`会话不存在：${sessionId}`);
    const kept = typeof uptoSeq === 'number' && uptoSeq > 0 ? events.filter((e) => e.seq <= uptoSeq) : events;
    if (!kept.length) throw new Error('分叉点之前没有可复制的事件');
    const forkId = newId();
    const first = kept[0]!;
    const title = `${String(first.title ?? '会话').slice(0, 40)}（分叉）`;
    const copied = kept.map((e, i) => {
      const c: SessionEvent = { ...e, seq: i + 1 };
      if (i === 0) {
        c.type = 'session_start';
        c.title = title;
        c.archived = false;
        delete (c as Record<string, unknown>).partial;
      }
      return c;
    });
    copied.push({
      type: 'note',
      ts: new Date().toISOString(),
      seq: copied.length + 1,
      text: `⑂ 分叉自会话 ${sessionId} 第 ${kept[kept.length - 1]!.seq} 条消息${uptoSeq ? `（截取至 seq=${uptoSeq}）` : '（全量）'}`,
    } as unknown as SessionEvent);
    await appendFile(this.fileOf(forkId), copied.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    this.counters.set(forkId, copied.length);
    return forkId;
  }

  /** 归档标志（改写首行）；归档的会话默认不在列表显示 */
  async setArchived(sessionId: string, archived: boolean): Promise<void> {
    const events = await this.read(sessionId);
    if (events.length === 0) throw new Error(`会话不存在：${sessionId}`);
    events[0] = { ...events[0]!, archived };
    await writeFile(this.fileOf(sessionId), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  }

  private fileOf(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  private async countExisting(sessionId: string): Promise<number> {
    const events = await this.read(sessionId).catch(() => [] as SessionEvent[]);
    return events.length;
  }
}

function now(): string {
  return new Date().toISOString();
}

function newId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}
