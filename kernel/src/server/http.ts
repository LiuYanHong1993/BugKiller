// 内核 HTTP 服务：静态 UI + REST API + 令牌鉴权
// 仅回环、随机端口、令牌 URL 一次性打印

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, existsSync, appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ChatMessage } from '../llm/types.ts';
import type { OpenAiCompatibleProvider } from '../llm/provider.ts';
import type { ModelPreset } from '../llm/catalog.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { ToolContext } from '../tools/types.ts';
import type { SessionStore } from '../sessions/store.ts';
import { SessionProjection } from '../sessions/projection.ts';
import { replayHistory } from '../sessions/replay.ts';
import type { PolicyConfig } from '../policy.ts';
import type { ApprovalBroker } from './approvals.ts';
import { runTurn, runTurnStream } from '../agent/loop.ts';
import { buildSystemPrompt } from '../agent/system-prompt.ts';
import { SandboxSession, assertGuardedPath, assertSizeOk, rollbackFile, rollbackToCheckpoint } from '../sandbox/session.ts';
import { logTail, logClear } from './logbuf.ts';
import { WorkflowEngine } from '../../../workflow/src/engine.ts';
import { loadSandboxPolicy } from '../sandbox/policy.ts';
import { loadTodos } from '../tools/todo.ts';
import { mkdir, readdir, readFile, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { JobStore, type Job } from './jobs.ts';
import { KnowledgeBase, setKb } from './kb.ts';
import { SkillStore } from './skills.ts';

export interface ServerDeps {
  workspaceRoot: string;
  store: SessionStore;
  registry: ToolRegistry;
  provider: OpenAiCompatibleProvider;
  preset: ModelPreset;
  policy: PolicyConfig;
  broker: ApprovalBroker;
  mcpSummary: string;
  /** 视觉（多模态）预设：带图请求自动路由（main.ts 从 kernel-settings.json 解析） */
  vision?: ModelPreset | null;
  /** 模型参数（temperature / maxTokens）：设置页在线调节，runTurn 时注入每次请求 */
  params?: { temperature?: number; maxTokens?: number } | null;
  /** 每日 Token 上限（用量仪表提醒用；null = 不限制） */
  tokenDailyLimit?: number | null;
  /** 监听地址：'127.0.0.1'（默认，仅本机）或 '0.0.0.0'（局域网远程访问，token 仍为唯一凭证） */
  bindHost?: string;
  log: (line: string) => void;
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/dashboard': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  '/dashboard.html': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/icons.js': { file: 'icons.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

export function startServer(deps: ServerDeps): Promise<string> {
  const token = randomBytes(16).toString('hex');
  const webDir = resolve(deps.workspaceRoot, 'apps', 'web');
  const busy = new Set<string>();
  const histories = new Map<string, ChatMessage[]>();
  const aborts = new Map<string, AbortController>(); // sessionId -> 进行中回合的中止器
  const allowlist = new Map<string, Set<string>>(); // sessionId -> 已记忆放行的工具（审批记忆）

  // 全局审批规则：勾选「全局总是允许」的工具跨会话持久放行（data/approval-rules.json）
  const approvalRulesFile = resolve(deps.workspaceRoot, 'data', 'approval-rules.json');
  const globalApprovalTools = new Set<string>(
    (() => {
      try {
        const j = JSON.parse(readFileSync(approvalRulesFile, 'utf8')) as { tools?: string[] };
        return Array.isArray(j.tools) ? j.tools : [];
      } catch {
        return [];
      }
    })(),
  );
  const saveApprovalRules = (): void => {
    mkdir(resolve(deps.workspaceRoot, 'data'), { recursive: true })
      .then(() => writeFile(approvalRulesFile, JSON.stringify({ tools: [...globalApprovalTools] }, null, 2), 'utf8'))
      .catch(() => { /* 忽略保存失败 */ });
  };
  let jobs: JobStore | null = null; // 定时任务（listen 后初始化）
  const sandboxPolicy = loadSandboxPolicy(resolve(deps.workspaceRoot, 'policy'));
    const sandboxes = new Map<string, SandboxSession>();

  /** 会话工作区缓存（workspace 相对路径 → 校验后的绝对根）—— 必须在任何 await 之前初始化 */
  const wsCache = new Map<string, string>();
  const normWs = (s: string) => String(s ?? '').trim().split('\\').join('/').replace(/^\/+/, '').replace(/\/+$/, '');

  /** 会话的工作区根：默认平台根；可在会话中指定相对子目录（守卫：不得越界/进敏感目录） */
  async function getWorkspaceRoot(sessionId: string): Promise<string> {
    if (!sessionId) return deps.workspaceRoot;
    if (wsCache.has(sessionId)) return wsCache.get(sessionId)!;
    let ws = '';
    try { ws = await deps.store.getWorkspace(sessionId); } catch { ws = ''; }
    const root = resolveWorkspace(deps.workspaceRoot, ws);
    wsCache.set(sessionId, root);
    return root;
  }

  /** 校验并解析会话工作区：空 = 平台根；相对路径 = 平台根下；**绝对路径 = 任意本地文件夹**（禁平台敏感目录/盘根/系统目录） */
  function resolveWorkspace(baseRoot: string, ws: string): string {
    const raw = String(ws ?? '').trim();
    if (!raw) return baseRoot;
    const isAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/');
    const abs = isAbs ? resolve(raw) : resolve(baseRoot, raw.split('\\').join('/').replace(/^\/+/, '').replace(/\/+$/, ''));
    const normRel = relative(baseRoot, abs).split(sep).join('/');
    if (!normRel.startsWith('..')) {
      // 位于平台内部：禁敏感目录
      for (const banned of ['data', 'keys', 'dist', 'node_modules', '.git', 'webview2-profile', 'attachments']) {
        if (normRel === banned || normRel.startsWith(banned + '/')) {
          throw new Error(`工作区不可指向受保护目录：${normRel}`);
        }
      }
    } else {
      // 平台外部：禁盘根与系统目录
      if (/^[A-Za-z]:\\?$/.test(abs)) throw new Error('不能选择磁盘根目录作为工作区');
      const lower = abs.toLowerCase();
      if (lower === 'c:\\windows' || lower.startsWith('c:\\windows\\')) throw new Error('不能选择系统目录');
    }
    return abs;
  }

  /** 更新会话工作区（含缓存/沙箱/历史失效） */
  async function setSessionWorkspace(sessionId: string, ws: string): Promise<string> {
    const root = resolveWorkspace(deps.workspaceRoot, ws); // 先校验
    await deps.store.setWorkspace(sessionId, normWs(ws));
    wsCache.set(sessionId, root);
    sandboxes.delete(sessionId); // 工作区变更 → 沙箱镜像/守卫重建
    histories.delete(sessionId); // 系统提示里的工作区路径需要刷新
    return root;
  }
  // 运行时可变设置（设置页在线修改；持久层见 data/kernel-settings.json）
  const runtime = {
    autoApprove: deps.policy.autoApprove === true,
    mode: deps.policy.mode || 'workspace-write',
    tokenDailyLimit: null as number | null,
    vision: deps.vision ? { baseUrl: deps.vision.baseUrl, model: deps.vision.model } : null,
    params: {
      temperature: typeof deps.params?.temperature === 'number' ? deps.params.temperature : 0.4,
      maxTokens: typeof deps.params?.maxTokens === 'number' && deps.params.maxTokens > 0 ? deps.params.maxTokens : null,
    },
    providers: [] as Array<{ name: string; baseUrl: string; model: string }>,
    remote: false,
    preferences: '',
    autoArchiveDays: null as number | null,
    contextWindow: null as number | null,
    stallTimeoutSec: 0 as number,
  };
  deps.provider.setVision(deps.vision ?? null);

  // ---- 知识库（RAG）：data/kb 索引 + kb_search 工具 ----
  const kb = new KnowledgeBase(deps.workspaceRoot);
  setKb(kb);
  if (kb.list().length) deps.log(`[kb] 知识库已加载：${kb.list().length} 个文档`);

  // ---- 技能包 ----
  const skills = new SkillStore(deps.workspaceRoot);
  const activeSkills = skills.list().filter((s) => s.enabled).length;
  if (activeSkills) deps.log(`[skills] 已启用技能：${activeSkills} 个`);

  /** 解析知识库导入路径：绝对路径或工作区相对路径（复用会话工作区守卫的宽松版：仅禁敏感目录） */
  function resolveKbPath(raw: string): string {
    const s = String(raw ?? '').trim().replace(/^"|"$/g, '');
    if (!s) throw new Error('路径为空');
    const abs = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') ? resolve(s) : resolve(deps.workspaceRoot, s);
    if (!existsSync(abs)) throw new Error(`文件不存在：${abs}`);
    return abs;
  }

  // ---- 模型健康监控：后台心跳探测 {baseUrl}/models，状态栏实时展示 ----
  const health = {
    ok: null as boolean | null,
    lastCheck: 0,
    lastOkAt: 0,
    lastError: '',
    latencyMs: 0,
    checking: false,
  };
  async function probeModel(): Promise<void> {
    if (health.checking) return;
    health.checking = true;
    const t0 = Date.now();
    try {
      const cfg = deps.provider.getConfig();
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/models', { signal: ctl.signal });
      clearTimeout(timer);
      health.latencyMs = Date.now() - t0;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      health.ok = true;
      health.lastOkAt = Date.now();
      health.lastError = '';
    } catch (e) {
      health.ok = false;
      health.lastError = String((e as Error)?.message ?? e);
    } finally {
      health.lastCheck = Date.now();
      health.checking = false;
    }
  }
  const healthTimer = setInterval(() => void probeModel(), 30000);
  healthTimer.unref?.();
  void probeModel();
  // SQLite 投影（懒加载；无 --experimental-sqlite 时 available=false 优雅降级）
  const projection = new SessionProjection(resolve(deps.workspaceRoot, 'data', 'sessions.db'));
  void projection.init();
  const projAppend = deps.store.append.bind(deps.store);
  deps.store.append = async (sid, type, data) => {
    const ev = await projAppend(sid, type, data);
    void projection.indexEvent(sid, ev);
    return ev;
  };
  const projRename = deps.store.rename.bind(deps.store);
  deps.store.rename = async (sid, title) => {
    await projRename(sid, title);
    await projection.updateTitle(sid, title);
  };
  // 回填存量会话（INSERT OR REPLACE 幂等）
  void projection.init().then(async () => {
    if (!projection.available) return;
    const sessions = await deps.store.list().catch(() => []);
    for (const s of sessions) {
      const events = await deps.store.read(s.id).catch(() => []);
      for (const ev of events) await projection.indexEvent(s.id, ev);
    }
    deps.log(`[projection] 已回填 ${sessions.length} 个会话 → ${'data/sessions.db'}`);
  });

  function loadAgents(): Array<{ id: string; name: string; desc: string; icon: string; opening: string }> {
    try {
      const raw = JSON.parse(readFileSync(resolve(deps.workspaceRoot, 'policy', 'agents.json'), 'utf8'));
      return Array.isArray(raw.agents) ? raw.agents : [];
    } catch {
      return [];
    }
  }

  async function persistSettings(): Promise<void> {
    const cfg = deps.provider.getConfig();
    const dir = resolve(deps.workspaceRoot, 'data');
    await mkdir(dir, { recursive: true });
    await writeFile(
      resolve(dir, 'kernel-settings.json'),
      JSON.stringify(
        { baseUrl: cfg.baseUrl, model: cfg.model, autoApprove: runtime.autoApprove, mode: runtime.mode, vision: runtime.vision, params: runtime.params, tokenDailyLimit: runtime.tokenDailyLimit, providers: runtime.providers, remote: runtime.remote, preferences: runtime.preferences, autoArchiveDays: runtime.autoArchiveDays, contextWindow: runtime.contextWindow, stallTimeoutSec: runtime.stallTimeoutSec },
        null,
        2,
      ),
      'utf8',
    );
  }

  const server = createServer((req, res) => {
    void route(req, res);
  });

  return new Promise((resolveReady) => {
    const bindHost = deps.bindHost || '127.0.0.1';
    server.listen(0, bindHost, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      // 定时任务调度：到期自调用 /turns（复用整条回合管线）
      jobs = new JobStore({
        workspaceRoot: deps.workspaceRoot,
        log: deps.log,
        runTurn: async (job) => {
          let sid = job.sessionMode === 'new' ? '' : job.sessionMode;
          if (!sid) {
            const r = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ title: `⏰ ${job.name}` }),
            });
            sid = ((await r.json()) as { id: string }).id;
          }
          const r2 = await fetch(`http://127.0.0.1:${port}/api/sessions/${sid}/turns`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ text: job.prompt }),
          });
          if (!r2.ok && r2.status !== 200) throw new Error(`回合派发失败 HTTP ${r2.status}`);
          return sid;
        },
      });
      jobs.start();
      // 启动归档：autoArchiveDays > 0 时把 mtime 超过 N 天的未归档会话自动归档
      if (runtime.autoArchiveDays && runtime.autoArchiveDays > 0) {
        void (async () => {
          try {
            const cutoff = Date.now() - runtime.autoArchiveDays! * 86_400_000;
            let n = 0;
            for (const s of await deps.store.list()) {
              if (!s.archived && s.mtimeMs < cutoff) {
                await deps.store.setArchived(s.id, true);
                n += 1;
              }
            }
            if (n) deps.log(`[archive] 已自动归档 ${n} 个超过 ${runtime.autoArchiveDays} 天不活跃的会话`);
          } catch (err) {
            deps.log(`[archive] 自动归档失败：${(err as Error).message}`);
          }
        })();
      }
      resolveReady(`http://127.0.0.1:${port}/?token=${token}`);
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    try {
      if (pathname === '/api/health') {
        const cfg = deps.provider.getConfig();
        return json(res, 200, {
          ok: true,
          model: { ok: health.ok, latencyMs: health.latencyMs, lastCheck: health.lastCheck, lastOkAt: health.lastOkAt, lastError: health.lastError, name: cfg.model, baseUrl: cfg.baseUrl },
        });
      }

      // 静态资源放行（不含数据；令牌只保护 API）
      const staticEntry = STATIC_FILES[pathname];
      if (staticEntry && req.method === 'GET') {
        const body = readFileSync(join(webDir, staticEntry.file));
        res.writeHead(200, { 'content-type': staticEntry.type, 'cache-control': 'no-store' });
        res.end(body);
        return;
      }

      const authorized =
        req.headers.authorization === `Bearer ${token}` ||
        url.searchParams.get('token') === token;
      if (!authorized) {
        return json(res, 401, { error: '未授权：令牌缺失或不匹配' });
      }

      // ---- API 自描述：全部路由清单（第三方接入用） ----
      if (pathname === '/api' && req.method === 'GET') {
        return json(res, 200, {
          name: 'BugKiller Kernel API',
          version: '1.0',
          auth: '所有请求带 Authorization: Bearer <token>（token 即客户端地址里的 token）',
          routes: [
            { method: 'GET', path: '/api/state', desc: '运行状态（模型/端点/权限/偏好/窗口/统计）' },
            { method: 'GET', path: '/api/sessions', desc: '会话列表（?includeArchived=1 含归档）' },
            { method: 'POST', path: '/api/sessions', desc: '新建会话 {title?}' },
            { method: 'GET', path: '/api/sessions/:id/events', desc: '事件流（?since=seq 增量）' },
            { method: 'DELETE', path: '/api/sessions/:id', desc: '删除会话' },
            { method: 'POST', path: '/api/sessions/:id/rename', desc: '重命名 {title}' },
            { method: 'POST', path: '/api/sessions/:id/params', desc: '会话级模型参数 {params|null}' },
            { method: 'POST', path: '/api/sessions/:id/checkpoint', desc: '检查点回退 {seq}' },
            { method: 'POST', path: '/api/sessions/:id/fork', desc: '从此消息分叉 {seq?}' },
            { method: 'POST', path: '/api/sessions/archive-old', desc: '归档超过 {days} 天不活跃的会话' },
            { method: 'POST', path: '/api/sessions/:id/turns/stream', desc: '触发回合（SSE 流式）{text, planMode?, parts?, attachments?}' },
            { method: 'GET', path: '/api/context/:id', desc: '上下文分析（计费/趋势/组成/压缩预演数据）' },
            { method: 'GET', path: '/api/files', desc: '工作区文件清单（?session= 会话工作区）' },
            { method: 'GET', path: '/api/read', desc: '读文本文件（?path=&session=，≤256KB）' },
            { method: 'POST', path: '/api/write', desc: '写文本文件 {path, content, session?}' },
            { method: 'GET', path: '/api/raw', desc: '读图片原文（?path=&session=，仅图片扩展名 ≤8MB）' },
            { method: 'POST', path: '/api/kb/ingest', desc: '知识库导入 {path}' },
            { method: 'GET', path: '/api/kb/search', desc: '知识库检索（?q=&session=）' },
            { method: 'GET', path: '/api/skills', desc: '技能包列表' },
            { method: 'POST', path: '/api/skills', desc: '导入/创建技能包' },
            { method: 'GET', path: '/api/jobs', desc: '定时任务列表' },
            { method: 'POST', path: '/api/jobs', desc: '创建任务 {name, prompt, type: once|daily|cron, at?/time?/cron?}' },
            { method: 'POST', path: '/api/jobs/:id/enable|disable|run', desc: '任务启停 / 立即运行' },
            { method: 'GET', path: '/api/mcp', desc: 'MCP 连接器配置' },
            { method: 'POST', path: '/api/mcp/config', desc: '保存 MCP 配置 {servers}' },
            { method: 'GET', path: '/api/approvals/pending', desc: '待审批列表' },
            { method: 'POST', path: '/api/approvals/:id/decide', desc: '审批决策 {approved, rememberTool?, scope?}' },
            { method: 'GET', path: '/api/approval-rules', desc: '全局审批规则' },
            { method: 'POST', path: '/api/approval-rules/revoke', desc: '撤销规则 {tool}' },
            { method: 'POST', path: '/api/settings', desc: '更新设置（mode/autoApprove/preferences/contextWindow/autoArchiveDays…）' },
            { method: 'GET', path: '/api/usage', desc: 'Token 用量（今日 + 近 7 天）' },
            { method: 'GET', path: '/api/health/model', desc: '模型端点健康（延迟/最近错误）' },
            { method: 'GET', path: '/api/memory', desc: '长期记忆列表' },
            { method: 'GET', path: '/dashboard', desc: 'Web 仪表盘（?token=）' },
          ],
        });
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        const cfg = deps.provider.getConfig();
        return json(res, 200, {
          model: cfg.model,
          baseUrl: cfg.baseUrl,
          providers: runtime.providers,
          remote: runtime.remote,
          autoArchiveDays: runtime.autoArchiveDays,
          contextWindow: runtime.contextWindow, stallTimeoutSec: runtime.stallTimeoutSec,
          skills: skills.list().filter((s) => s.enabled).map((s) => s.name),
          mode: runtime.mode,
          autoApprove: runtime.autoApprove,
          vision: runtime.vision,
          params: runtime.params,
          workspaceRoot: deps.workspaceRoot,
          tools: deps.registry.names(),
          mcp: deps.mcpSummary,
        });
      }

      if (pathname === '/api/health/model' && req.method === 'GET') {
        const cfg = deps.provider.getConfig();
        return json(res, 200, {
          ok: health.ok,
          latencyMs: health.latencyMs,
          lastCheck: health.lastCheck,
          lastOkAt: health.lastOkAt,
          lastError: health.lastError,
          model: cfg.model,
          baseUrl: cfg.baseUrl,
        });
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const body = await readJson(req);
        deps.provider.updateConfig({
          apiKey: typeof body?.apiKey === 'string' && body.apiKey ? String(body.apiKey) : undefined,
          baseUrl: typeof body?.baseUrl === 'string' && body.baseUrl ? String(body.baseUrl) : undefined,
          model: typeof body?.model === 'string' && body.model ? String(body.model) : undefined,
        });
        if (typeof body?.autoApprove === 'boolean') runtime.autoApprove = body.autoApprove;
        // 权限模式：仅可查看（agent 只读）⇄ 工作区写
        if (body?.mode === 'read-only' || body?.mode === 'workspace-write') runtime.mode = body.mode;
        // 每日 Token 上限（null = 不限制）
        runtime.tokenDailyLimit = typeof body?.tokenDailyLimit === 'number' && body.tokenDailyLimit > 0 ? body.tokenDailyLimit : null;
        // 模型参数（temperature 0-1 / maxTokens 正整数或 null=默认）
        if (body?.params && typeof body.params === 'object') {
          const p = body.params as { temperature?: unknown; maxTokens?: unknown };
          if (typeof p.temperature === 'number' && p.temperature >= 0 && p.temperature <= 1) runtime.params.temperature = p.temperature;
          runtime.params.maxTokens = typeof p.maxTokens === 'number' && p.maxTokens > 0 ? p.maxTokens : null;
        }
        // 多端点列表：[{name, baseUrl, model}] —— 覆盖式保存；切换端点用 baseUrl+model 字段
        if (Array.isArray(body?.providers)) {          runtime.providers = (body.providers as unknown[])
            .map((p) => p as { name?: unknown; baseUrl?: unknown; model?: unknown })
            .filter((p) => p && typeof p.baseUrl === 'string' && p.baseUrl.trim() && typeof p.model === 'string' && p.model.trim())
            .map((p, i) => ({
              name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `端点 ${i + 1}`,
              baseUrl: String(p.baseUrl).trim(),
              model: String(p.model).trim(),
            }));
        }
        // 视觉端点（多模态）：{baseUrl, model}；清空 baseUrl 即关闭
        if (body?.vision && typeof body.vision === 'object') {
          const v = body.vision as { baseUrl?: string; model?: string };
          if (v.baseUrl) {
            deps.provider.setVision({
              id: 'vision',
              protocol: 'openai-chat',
              baseUrl: v.baseUrl,
              model: v.model || 'vision',
              apiKey: '',
            });
            runtime.vision = { baseUrl: v.baseUrl, model: v.model || 'vision' };
          } else {
            deps.provider.setVision(null);
            runtime.vision = null;
          }
        }
        // 局域网远程访问开关（重启内核后生效：绑定 0.0.0.0；token 仍为唯一凭证）
        if (typeof body?.remote === 'boolean') runtime.remote = body.remote;
        // 全局偏好（自由文本，每行一条；注入每个回合的系统提示）
        if (typeof body?.preferences === 'string') runtime.preferences = body.preferences.slice(0, 2000);
        // 会话归档策略：不活跃天数（null = 关闭；>0 时内核启动时自动归档）
        if (body?.autoArchiveDays === null) runtime.autoArchiveDays = null;
        else if (typeof body?.autoArchiveDays === 'number' && body.autoArchiveDays > 0) runtime.autoArchiveDays = Math.floor(body.autoArchiveDays);
        // 上下文窗口大小（tokens）：压缩预算按窗口 60% 动态计算
        if (body?.contextWindow === null) runtime.contextWindow = null;
        else if (typeof body?.contextWindow === 'number' && body.contextWindow >= 4096) runtime.contextWindow = Math.floor(body.contextWindow);
        // 回合无输出自动中止（秒；0 = 仅提示不中止）
        if (typeof body?.stallTimeoutSec === 'number' && body.stallTimeoutSec >= 0) runtime.stallTimeoutSec = Math.floor(body.stallTimeoutSec);
        // 持久化（apiKey 除外 —— 零落盘）
        await persistSettings().catch(() => {});
        void probeModel(); // 端点/模型可能变了 → 立即重探
        const cfg = deps.provider.getConfig();
        return json(res, 200, { ok: true, model: cfg.model, baseUrl: cfg.baseUrl, autoApprove: runtime.autoApprove, vision: runtime.vision });
      }

      if (pathname === '/api/feedback' && req.method === 'POST') {
        const body = await readJson(req);
        const content = String(body?.content ?? '').trim();
        if (!content) return json(res, 400, { error: 'content 不能为空' });
        const dir = resolve(deps.workspaceRoot, 'data');
        await mkdir(dir, { recursive: true });
        await appendFile(
          resolve(dir, 'feedback.jsonl'),
          JSON.stringify({ ts: new Date().toISOString(), content }) + '\n',
          'utf8',
        );
        return json(res, 200, { ok: true });
      }
      if (pathname === '/api/feedback' && req.method === 'GET') {
        let items: Array<{ ts: string; content: string }> = [];
        try {
          const text = await readFile(resolve(deps.workspaceRoot, 'data', 'feedback.jsonl'), 'utf8');
          items = text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as { ts: string; content: string }).reverse();
        } catch {
          /* 无反馈文件 */
        }
        return json(res, 200, { items });
      }

      if (pathname === '/api/sessions' && req.method === 'GET') {
        return json(res, 200, { sessions: await deps.store.list() });
      }
      if (pathname === '/api/sessions' && req.method === 'POST') {
        const body = await readJson(req);
        const id = await deps.store.create(String(body?.title ?? '新会话').slice(0, 60));
        return json(res, 200, { id });
      }

      let m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/events$/);
      if (m && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') ?? 0) || 0;
        try {
          // 增量读热路径：JSONL 只读新增字节（大库轮询不再全量解析）
          const r = await deps.store.readSince(m[1]!, since);
          return json(res, 200, { events: r.events, lastSeq: r.lastSeq });
        } catch {
          return json(res, 404, { error: '会话不存在' });
        }
      }

      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/turns$/);
      if (m && req.method === 'POST') {
        const sessionId = m[1]!;
        const body = await readJson(req);
        const text = String(body?.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'text 不能为空' });
        if (busy.has(sessionId)) return json(res, 409, { error: '该会话正在处理一轮，请稍候' });
        busy.add(sessionId);
        void runOne(sessionId, text, body, res);
        return;
      }

      // 流式回合（SSE）：delta 逐 token；过程事件实时；客户端断开 = 中断生成
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/turns\/stream$/);
      if (m && req.method === 'POST') {
        const sessionId = m[1]!;
        const body = await readJson(req);
        const text = String(body?.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'text 不能为空' });
        if (busy.has(sessionId)) return json(res, 409, { error: '该会话正在处理一轮，请稍候' });
        busy.add(sessionId);

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const sse = (event: string, data: unknown): void => {
          try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {
            /* 客户端断开 */
          }
        };
        const ac = new AbortController();
        let closed = false;
        aborts.set(sessionId, ac);
        // 断开检测挂在 res 上（req 的 close 在 body 读完就触发，不能作为中断信号）
        res.on('close', () => {
          closed = true;
          ac.abort();
        });

        try {
          const history = await getHistory(sessionId);
          // 多模态：parts（含图片分片）与附件路径由 UI 构造并校验透传
          const parts = Array.isArray(body?.parts) ? (body.parts as Array<Record<string, unknown>>).slice(0, 8) : undefined;
          const attachments = Array.isArray(body?.attachments)
            ? (body.attachments as unknown[]).map(String).slice(0, 8)
            : undefined;
          const result = await runTurnStream(
            text,
            history,
            {
              provider: deps.provider,
              registry: deps.registry,
              store: deps.store,
              ctx: await buildTurnCtx(sessionId, body?.autoApprove === true, sse),
              sessionId,
              signal: ac.signal,
              maxHistoryMessages: 40,
              extraSystem: [runtime.preferences.trim(), skills.activePrompt()].filter(Boolean).join('\n\n') || undefined,
              contextTokenBudget: runtime.contextWindow ? Math.floor(runtime.contextWindow * 0.6) : undefined,
              toolWhitelist: skills.activeWhitelist(),
              memoryFile: resolve(deps.workspaceRoot, 'data', 'memory', 'memory.jsonl'),
              temperature: await sessionTemperature(sessionId),
              planMode: body?.planMode === true,
              maxTokens: await sessionMaxTokens(sessionId),
              ...(parts && parts.length ? { parts: parts as unknown as import('../llm/types.ts').ContentPart[] } : {}),
              ...(attachments && attachments.length ? { attachments } : {}),
            },
            sse,
          );
          if (!closed) sse('done', { reply: result.reply, rounds: result.rounds });
          if (!String(result.reply ?? '').trim()) {
            const evw = await deps.store.append(sessionId, 'note', { text: '⚠ 模型返回了空回复 —— 通常是思考耗尽了 max tokens 上限，可在 ⚙ 参数中调大后重试' });
            if (!closed) sse('note', evw as unknown as Record<string, unknown>);
          }
          void autoTitle(sessionId, text, result.reply); // 流式同样触发自动标题
        } catch (err) {
          deps.log(`[turn] 回合失败: ${(err as Error).message}`);
          // 连接类失败 → 立即标记模型不健康（不等下一次心跳）
          const msg = (err as Error).message || '';
          if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket|abort/i.test(msg)) {
            health.ok = false;
            health.lastError = msg;
            health.lastCheck = Date.now();
          }
          if (!closed) sse('error', { message: msg });
        } finally {
          busy.delete(sessionId);
          aborts.delete(sessionId);
          if (!closed) res.end();
        }
        return;
      }

      // 显式中止端点：不依赖客户端断开 socket（keep-alive 下 abort 不一定关连接）
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/abort$/);
      if (m && req.method === 'POST') {
        const ac = aborts.get(m[1]!);
        ac?.abort();
        return json(res, 200, { ok: true, aborted: ac ? ac.signal.aborted : false });
      }

      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/rename$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const title = String(body?.title ?? '').trim();
        if (!title) return json(res, 400, { error: 'title 不能为空' });
        await deps.store.rename(m[1]!, title);
        return json(res, 200, { ok: true });
      }

      // 编辑重发：截断 beforeSeq 之后的所有事件（含该消息），历史缓存作废
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/truncate$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const beforeSeq = Number(body?.beforeSeq);
        const kept = await deps.store.truncateTo(m[1]!, beforeSeq);
        histories.delete(m[1]!);
        return json(res, 200, { kept });
      }

      // 分叉会话：复制全部（或 upto 及之前）历史到新会话
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/fork$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req).catch(() => null);
        const upto = body && typeof (body as { upto?: unknown }).upto === 'number' ? (body as { upto: number }).upto : undefined;
        const newId = await deps.store.fork(m[1]!, upto);
        return json(res, 200, { id: newId });
      }

      // 归档/取消归档
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/archive$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        await deps.store.setArchived(m[1]!, body?.archived !== false);
        return json(res, 200, { ok: true, archived: body?.archived !== false });
      }

      if (pathname === '/api/approvals/pending' && req.method === 'GET') {
        return json(res, 200, { pending: deps.broker.listPending() });
      }
      m = pathname.match(/^\/api\/approvals\/([a-f0-9]+)\/decision$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        // 仅可查看模式：批准写入的请求一律强制拒绝（待审卡即时失效）
        if (body?.approved === true && runtime.mode === 'read-only') {
          deps.broker.decide(m[1]!, false);
          return json(res, 200, { ok: true, forced: 'read-only' });
        }
        const ok = deps.broker.decide(m[1]!, body?.approved === true);
        // 审批记忆：勾选「总是允许」→ 本会话内该工具后续直接放行；勾选「全局」→ 跨会话持久放行
        if (ok && body?.approved === true && typeof body?.rememberTool === 'string' && body.rememberTool) {
          if (body?.rememberScope === 'global') {
            globalApprovalTools.add(String(body.rememberTool));
            saveApprovalRules();
            deps.log(`[审批] 全局规则：${body.rememberTool} 已跨会话放行`);
          } else {
            if (!allowlist.has(String(body.sessionId))) allowlist.set(String(body.sessionId), new Set());
            allowlist.get(String(body.sessionId))!.add(String(body.rememberTool));
          }
        }
        return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: '审批不存在或已处理' });
      }

      // ---- 手动归档：把 mtime 超过 days 天的未归档会话归档 ----
      m = pathname.match(/^\/api\/sessions\/archive-old$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const days = Math.max(1, Number(body?.days) || 30);
        let n = 0;
        const names: string[] = [];
        for (const s of await deps.store.list()) {
          if (!s.archived && s.mtimeMs < Date.now() - days * 86_400_000) {
            await deps.store.setArchived(s.id, true);
            n += 1;
            names.push(s.title || s.id);
          }
        }
        return json(res, 200, { ok: true, archived: n, names });
      }

      // ---- 全局审批规则管理 ----
      if (pathname === '/api/approval-rules' && req.method === 'GET') {
        return json(res, 200, { tools: [...globalApprovalTools] });
      }
      if (pathname === '/api/approval-rules/revoke' && req.method === 'POST') {
        const body = await readJson(req);
        const tool = String(body?.tool ?? '');
        if (!tool) return json(res, 400, { error: 'tool 不能为空' });
        globalApprovalTools.delete(tool);
        saveApprovalRules();
        deps.log(`[审批] 全局规则已撤销：${tool}`);
        return json(res, 200, { ok: true, tools: [...globalApprovalTools] });
      }

      // ---- 全局审批规则管理 end ----
      // 检查点回退：对话截断到指定 user 消息之前 + 工作区回滚掉该消息之后的所有写入
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/checkpoint$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const seq = Number(body?.seq);
        if (!Number.isFinite(seq) || seq < 2) return json(res, 400, { error: 'seq 需 ≥ 2' });
        const sessionId = m[1]!;
        const evs = await deps.store.read(sessionId).catch(() => []);
        const target = evs.find((e) => e.seq === seq);
        if (!target || target.type !== 'user') return json(res, 404, { error: '检查点不存在（需要一条 user 消息）' });
        const checkpointTs = String(target.ts ?? '');
        // ① 工作区回滚：该消息之后 agent 的所有写入恢复到检查点时刻
        const wsRoot = await getWorkspaceRoot(sessionId);
        let restored: string[] = [];
        try {
          const r = await rollbackToCheckpoint(wsRoot, resolve(deps.workspaceRoot, 'data', 'sandbox'), sessionId, checkpointTs);
          restored = r.restored;
        } catch (err) {
          deps.log(`[checkpoint] 工作区回滚失败：${(err as Error).message}`);
        }
        // ② 对话截断：丢弃该消息及其后的全部事件
        const kept = await deps.store.truncateTo(sessionId, seq);
        sandboxes.delete(sessionId); // 回滚后重建沙箱账本
        const evn = await deps.store.append(sessionId, 'note', {
          text: `⏪ 已回退到检查点（第 ${seq} 条消息之前）：对话截断，工作区恢复 ${restored.length} 个文件`,
        });
        return json(res, 200, { ok: true, kept, restored });
      }

      m = pathname.match(/^\/api\/sandbox\/rollback$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const sessionId = String(body?.sessionId ?? '');
        const sandbox = sandboxes.get(sessionId);
        if (!sandbox) return json(res, 404, { error: '该会话没有沙箱记录' });
        const restored = await sandbox.rollback();
        await deps.store.append(sessionId, 'note', { text: `[sandbox] 已回滚：${restored.join('、')}` });
        return json(res, 200, { restored });
      }

      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'DELETE') {
        await deps.store.delete(m[1]!);
        histories.delete(m[1]!);
        sandboxes.delete(m[1]!);
        return json(res, 200, { ok: true });
      }

      // ---- 办公套件：工作区笔记文件（守卫 + 大小限制，仅 notes/ 目录） ----
      if (pathname === '/api/notes' && req.method === 'GET') {
        const dir = assertGuardedPath(sandboxPolicy, deps.workspaceRoot, 'notes').abs;
        await mkdir(dir, { recursive: true });
        const names = (await readdir(dir)).filter((f) => !f.startsWith('.'));
        const out = [];
        for (const name of names) {
          const st = await stat(resolve(dir, name));
          if (st.isFile()) out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        }
        out.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return json(res, 200, { files: out });
      }
      if (pathname === '/api/note' && req.method === 'GET') {
        const p = url.searchParams.get('path') ?? '';
        const { abs, rel } = assertGuardedPath(sandboxPolicy, deps.workspaceRoot, p);
        if (!rel.startsWith('notes/')) return json(res, 400, { error: '笔记只允许 notes/ 目录' });
        const content = await readFile(abs, 'utf8');
        return json(res, 200, { path: rel, content });
      }
      if (pathname === '/api/note' && req.method === 'POST') {
        const body = await readJson(req);
        const p = String(body?.path ?? '');
        const content = String(body?.content ?? '');
        const { abs, rel } = assertGuardedPath(sandboxPolicy, deps.workspaceRoot, p);
        if (!rel.startsWith('notes/')) return json(res, 400, { error: '笔记只允许 notes/ 目录' });
        assertSizeOk(sandboxPolicy, content);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content, 'utf8');
        return json(res, 200, { ok: true, path: rel, bytes: Buffer.byteLength(content, 'utf8') });
      }
      if (pathname === '/api/note' && req.method === 'DELETE') {
        const p = url.searchParams.get('path') ?? '';
        const { abs, rel } = assertGuardedPath(sandboxPolicy, deps.workspaceRoot, p);
        if (!rel.startsWith('notes/')) return json(res, 400, { error: '笔记只允许 notes/ 目录' });
        await rm(abs, { force: true });
        return json(res, 200, { ok: true });
      }

      // ---- 附件上传（存工作区 attachments/；图片可内联给多模态端点） ----
      if (pathname === '/api/upload' && req.method === 'POST') {
        const body = await readJson(req);
        const nameRaw = String(body?.name ?? 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
        const b64 = String(body?.base64 ?? '');
        if (!b64) return json(res, 400, { error: 'base64 不能为空' });
        const buf = Buffer.from(b64, 'base64');
        if (buf.length > 8 * 1024 * 1024) return json(res, 400, { error: '附件超过 8MB 上限' });
        const isImage = /^image\//.test(String(body?.mime ?? ''));
        const dir = resolve(deps.workspaceRoot, 'attachments');
        await mkdir(dir, { recursive: true });
        const stamp = Date.now();
        const file = `${stamp}-${nameRaw}`;
        await writeFile(resolve(dir, file), buf);
        return json(res, 200, { path: `attachments/${file}`, isImage, bytes: buf.length });
      }

      if (pathname === '/api/agents' && req.method === 'GET') {
        return json(res, 200, { agents: loadAgents() });
      }

      // ---- 上下文分析（统计卡/组成/趋势；token 为字符估算口径） ----
      m = pathname.match(/^\/api\/context\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'GET') {
        const events = await deps.store.read(m[1]!).catch(() => []);
        const estTok = (s: unknown) => Math.ceil(String(s ?? '').length / 2);
        const sysPrompt = buildSystemPrompt(deps.workspaceRoot, deps.registry.names());
        const toolsJson = JSON.stringify(deps.registry.toSpecs());
        const systemTok = estTok(sysPrompt) + estTok(toolsJson);

        let userTok = 0, asstTok = 0, toolResTok = 0;
        for (const e of events) {
          if (e.type === 'user') userTok += estTok(e.text);
          else if (e.type === 'assistant' && !e.withToolCalls) asstTok += estTok(e.text);
          else if (e.type === 'tool_result') toolResTok += estTok(e.preview);
        }

        // 趋势：逐请求累计上下文估算；compaction 事件为重置点
        const trend = [];
        let run = systemTok;
        let turn = 0;
        for (const e of events) {
          if (e.type === 'compaction') {
            run = systemTok + estTok(e.summary);
            trend.push({ type: 'compaction', turn: trend.filter((t) => t.type === 'request').length, tokens: run });
            continue;
          }
          if (e.type === 'user') {
            turn += 1;
            run += estTok(e.text);
            trend.push({ type: 'request', turn, tokens: run });
            continue;
          }
          run += estTok(e.type === 'assistant' ? e.text : (e.preview ?? e.summary ?? ''));
        }

        let billingIn = 0, billingOut = 0;
        for (const e of events) {
          if (e.usage && typeof e.usage.total_tokens === 'number') {
            billingIn += e.usage.prompt_tokens ?? 0;
            billingOut += e.usage.completion_tokens ?? 0;
          }
        }

        const callTs = new Map();
        let toolCalls = 0, toolMs = 0;
        for (const e of events) {
          if (e.type === 'tool_call') { toolCalls += 1; callTs.set(String(e.callId), Date.parse(e.ts)); }
          else if (e.type === 'tool_result') {
            const t0 = callTs.get(String(e.callId));
            if (t0) toolMs += Math.max(0, Date.parse(e.ts) - t0);
          }
        }
        const activeMs = events.length > 1 ? Date.parse(events[events.length - 1].ts) - Date.parse(events[0].ts) : 0;

        return json(res, 200, {
          rounds: events.filter((e) => e.type === 'user').length,
          steps: toolCalls,
          billing: { input: billingIn, output: billingOut },
          toolCalls, toolMs, activeMs,
          modelCalls: events.filter((e) => e.type === 'assistant' && !e.withToolCalls).length,
          model: deps.provider.getConfig().model,
          window: runtime.contextWindow, // 设置页配置的上下文窗口（端点未报告）
          composition: { system: systemTok, user: userTok, assistant: asstTok, toolResult: toolResTok },
          currentTokens: systemTok + userTok + asstTok + toolResTok,
          trend,
          compactions: events.filter((e) => e.type === 'compaction').length,
          // 压缩预演数据：压缩候选消息（类型 + 摘要），供上下文页「压缩预演」客户端模拟
          events: events
            .filter((e) => ['user', 'assistant', 'tool_call', 'tool_result'].includes(e.type))
            .map((e) => ({ type: e.type, text: String(e.text ?? e.preview ?? '').slice(0, 300) })),
        });
      }

      // ---- MCP 连接器配置（读 / 保存；保存后重启内核生效） ----
      if (pathname === '/api/mcp' && req.method === 'GET') {
        const file = resolve(deps.workspaceRoot, 'policy', 'mcp-servers.json');
        let servers: Array<Record<string, unknown>> = [];
        try {
          const cfg = JSON.parse(await readFile(file, 'utf8')) as { servers?: Array<Record<string, unknown>> };
          servers = cfg.servers ?? [];
        } catch { /* 无配置文件 */ }
        return json(res, 200, { servers, summary: deps.mcpSummary });
      }
      if (pathname === '/api/mcp/config' && req.method === 'POST') {
        const body = await readJson(req);
        const servers = Array.isArray(body?.servers) ? body.servers as Array<Record<string, unknown>> : [];
        for (const sv of servers) {
          if (!String(sv.name ?? '').trim()) return json(res, 400, { error: '每个连接器都需要 name' });
          if (!String(sv.command ?? '').trim() && !String(sv.url ?? '').trim()) {
            return json(res, 400, { error: `连接器 ${sv.name} 缺少 command 或 url` });
          }
        }
        const file = resolve(deps.workspaceRoot, 'policy', 'mcp-servers.json');
        await mkdir(resolve(deps.workspaceRoot, 'policy'), { recursive: true });
        await writeFile(file, JSON.stringify({ schemaVersion: 1, servers }, null, 2) + '\n', 'utf8');
        deps.log(`[mcp] 配置已保存（${servers.length} 个连接器），重启后生效`);
        return json(res, 200, { ok: true, count: servers.length, note: '重启客户端后生效' });
      }

      // ---- 工作流运行器（DAG 引擎 + SSE 事件流） ----
      if (pathname === '/api/workflow/run' && req.method === 'POST') {
        const body = await readJson(req);
        let def: { name?: unknown; steps?: unknown };
        try {
          def = typeof body?.json === 'string' ? JSON.parse(body.json) : body?.def;
        } catch {
          return json(res, 400, { error: 'workflow JSON 不合法' });
        }
        if (!def || !Array.isArray(def.steps) || def.steps.length === 0) {
          return json(res, 400, { error: '缺少 steps（工作流至少要一个步骤）' });
        }
        if (def.steps.length > 20) return json(res, 400, { error: '步骤数超上限（20）' });
        for (const st of def.steps as Array<{ id?: unknown; prompt?: unknown }>) {
          if (!String(st.id ?? '').trim() || !String(st.prompt ?? '').trim()) {
            return json(res, 400, { error: '每个步骤都需要 id 与 prompt' });
          }
        }
        const sse = (event: string, data: unknown): void => {
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* 断开 */ }
        };
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        const wsRoot = await getWorkspaceRoot(String(body?.session ?? ''));
        const engine = new WorkflowEngine({
          runDir: resolve(deps.workspaceRoot, 'data', 'workflows'),
          runner: async (prompt: string) => {
            const r = await deps.provider.chat({
              messages: [
                { role: 'system', content: `你在执行一个工作流步骤。工作区：${wsRoot}。直接给出该步骤的产出（Markdown），不要反问。` },
                { role: 'user', content: prompt },
              ],
              temperature: 0.4,
            } as Parameters<typeof deps.provider.chat>[0]);
            return r.choices[0]?.message?.content ?? '';
          },
          log: deps.log,
          onEvent: (ev) => sse('wf', ev as unknown as Record<string, unknown>),
        });
        try {
          const result = await engine.run(def as Parameters<typeof engine.run>[0]);
          sse('done', { ok: result.ok, outputs: result.outputs, failedSteps: result.failedSteps, runId: result.runId });
        } catch (err) {
          sse('error', { message: (err as Error).message });
        }
        res.end();
        return;
      }
      if (pathname === '/api/workflow/runs' && req.method === 'GET') {
        const dir = resolve(deps.workspaceRoot, 'data', 'workflows');
        let ids: string[] = [];
        try { ids = (await readdir(dir)).sort().reverse().slice(0, 20); } catch { ids = []; }
        const runs: Array<Record<string, unknown>> = [];
        for (const id of ids) {
          try {
            const result = JSON.parse(await readFile(resolve(dir, id, 'result.json'), 'utf8')) as Record<string, unknown>;
            runs.push({ runId: id, name: result.name, ok: result.ok, durationMs: result.durationMs });
          } catch { runs.push({ runId: id }); }
        }
        return json(res, 200, { runs });
      }
      if ((m = pathname.match(/^\/api\/workflow\/runs\/([A-Za-z0-9-]+)$/)) && req.method === 'GET') {
        const dir = resolve(deps.workspaceRoot, 'data', 'workflows', m[1]!);
        let events: unknown[] = [];
        let result: unknown = null;
        try {
          events = (await readFile(join(dir, 'events.ndjson'), 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
        } catch { /* 无事件 */ }
        try { result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8')); } catch { /* 无结果 */ }
        return json(res, 200, { events, result });
      }

      // ---- 技能包管理 ----
      if (pathname === '/api/skills' && req.method === 'GET') {
        return json(res, 200, { skills: skills.list(), activePrompt: skills.activePrompt(), whitelist: skills.activeWhitelist() });
      }
      if (pathname === '/api/skills' && req.method === 'POST') {
        const body = await readJson(req);
        try {
          // body.path 提供时 = 从技能包文件导入；否则按字段直建
          const skill = typeof body?.path === 'string' && body.path.trim() ? skills.importFile(resolveKbPath(String(body.path))) : skills.add(body);
          return json(res, 200, { ok: true, skill });
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
      m = pathname.match(/^\/api\/skills\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'DELETE') {
        return json(res, 200, { ok: skills.remove(m[1]!) });
      }
      m = pathname.match(/^\/api\/skills\/([A-Za-z0-9-]+)\/(enable|disable)$/);
      if (m) {
        const s = skills.setEnabled(m[1]!, m[2] === 'enable');
        return s ? json(res, 200, { ok: true, skill: s }) : json(res, 404, { error: '技能不存在' });
      }

      // ---- 会话级模型参数 ----
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/params$/);
      if (m && req.method === 'GET') {
        return json(res, 200, { params: await deps.store.getParams(m[1]!) });
      }
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const p = body?.params as { temperature?: unknown; maxTokens?: unknown } | null | undefined;
        let clean: { temperature?: number; maxTokens?: number | null } | null = null;
        if (p && typeof p === 'object') {
          clean = {};
          if (typeof p.temperature === 'number' && p.temperature >= 0 && p.temperature <= 1) clean.temperature = p.temperature;
          clean.maxTokens = typeof p.maxTokens === 'number' && p.maxTokens > 0 ? p.maxTokens : null;
          if (!('temperature' in clean) && !('maxTokens' in clean)) clean = null;
        }
        await deps.store.setParams(m[1]!, clean);
        return json(res, 200, { ok: true, params: clean });
      }

      // ---- 知识库（RAG）管理 ----
      if (pathname === '/api/kb' && req.method === 'GET') {
        return json(res, 200, { docs: kb.list() });
      }
      if (pathname === '/api/kb/ingest' && req.method === 'POST') {
        const body = await readJson(req);
        try {
          const abs = resolveKbPath(String(body?.path ?? ''));
          const doc = kb.ingestFile(abs, typeof body?.name === 'string' && body.name.trim() ? String(body.name).trim() : undefined);
          deps.log(`[kb] 已导入 ${doc.name}（${doc.chunks.length} 块）`);
          return json(res, 200, { ok: true, doc: { id: doc.id, name: doc.name, chunkCount: doc.chunks.length, size: doc.size } });
        } catch (e) {
          return json(res, 400, { error: (e as Error).message });
        }
      }
      m = pathname.match(/^\/api\/kb\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'DELETE') {
        return json(res, 200, { ok: kb.remove(m[1]!) });
      }
      if (pathname === '/api/kb/search' && req.method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const hits = kb.search(q, Number(url.searchParams.get('k')) || 5);
        return json(res, 200, { hits });
      }

      // ---- 定时任务管理 ----
      if (pathname === '/api/jobs' && req.method === 'GET') {
        if (!jobs) return json(res, 503, { error: '调度器未就绪' });
        return json(res, 200, { jobs: jobs.list() });
      }
      if (pathname === '/api/jobs' && req.method === 'POST') {
        if (!jobs) return json(res, 503, { error: '调度器未就绪' });
        const body = await readJson(req);
        const job = jobs.add(body as Partial<Job>);
        return json(res, 200, { ok: true, job });
      }
      m = pathname.match(/^\/api\/jobs\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'DELETE') {
        if (!jobs) return json(res, 503, { error: '调度器未就绪' });
        return json(res, 200, { ok: jobs.remove(m[1]!) });
      }
      m = pathname.match(/^\/api\/jobs\/([A-Za-z0-9-]+)\/(enable|disable|run)$/);
      if (m) {
        if (!jobs) return json(res, 503, { error: '调度器未就绪' });
        const [, id, op] = m;
        if (op === 'run') {
          const ok = await jobs.runNow(id!);
          return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: '任务不存在' });
        }
        const job = jobs.setEnabled(id!, op === 'enable');
        return job ? json(res, 200, { ok: true, job }) : json(res, 404, { error: '任务不存在' });
      }

      // ---- Token 用量仪表（按日聚合所有会话的 usage 事件） ----
      if (pathname === '/api/usage' && req.method === 'GET') {
        const summaries = await deps.store.list().catch(() => []);
        const byDay = new Map<string, { tokens: number; calls: number }>();
        for (const s of summaries.slice(0, 120)) {
          let text = '';
          try { text = await readFile(s.file, 'utf8'); } catch { continue; }
          for (const l of text.split('\n')) {
            if (!l.trim()) continue;
            let e: Record<string, unknown>;
            try { e = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
            if (e.type !== 'assistant' || !e.usage) continue;
            const u = e.usage as Record<string, unknown>;
            const total = Number(u.total_tokens ?? 0);
            if (!total || typeof e.ts !== 'string') continue;
            const day = e.ts.slice(0, 10);
            const cur = byDay.get(day) ?? { tokens: 0, calls: 0 };
            cur.tokens += total;
            cur.calls += 1;
            byDay.set(day, cur);
          }
        }
        const days = [...byDay.entries()]
          .map(([day, v]) => ({ day, ...v }))
          .sort((a, b) => (a.day < b.day ? -1 : 1))
          .slice(-14);
        const today = new Date().toISOString().slice(0, 10);
        return json(res, 200, {
          days,
          today: byDay.get(today) ?? { tokens: 0, calls: 0 },
          limit: typeof runtime.tokenDailyLimit === 'number' ? runtime.tokenDailyLimit : null,
        });
      }

      // ---- 通知中心（v0.9）：托盘/任务/更新的通知历史（JSONL 追加，侧栏查看） ----
      const notifyFile = resolve(deps.workspaceRoot, 'data', 'notifications.jsonl');
      if (pathname === '/api/notifications' && req.method === 'GET') {
        let text = '';
        try { text = await readFile(notifyFile, 'utf8'); } catch { /* 空 */ }
        const all = text.split('\n').filter((l) => l.trim());
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 80));
        const items = all.slice(-limit).reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        return json(res, 200, { items, total: all.length });
      }
      if (pathname === '/api/notifications' && req.method === 'POST') {
        const body = await readJson(req);
        const rec = {
          ts: new Date().toISOString(),
          kind: String(body?.kind ?? 'info'),
          title: String(body?.title ?? '').slice(0, 120),
          body: String(body?.body ?? '').slice(0, 500),
        };
        if (!rec.title) return json(res, 400, { error: 'title 必填' });
        mkdirSync(join(notifyFile, '..'), { recursive: true });
        appendFileSync(notifyFile, JSON.stringify(rec) + '\n', 'utf8');
        return json(res, 200, { ok: true });
      }
      if (pathname === '/api/notifications' && req.method === 'DELETE') {
        rmSync(notifyFile, { force: true });
        return json(res, 200, { ok: true });
      }

      // ---- 用量报表导出（v0.9）：按 日×会话 聚合 CSV（含 BOM，Excel 直接打开） ----
      if (pathname === '/api/usage/export' && req.method === 'GET') {
        const summaries = await deps.store.list().catch(() => []);
        // csv 字段转义：引号/逗号/换行包裹，防注入（前导 =+- 加前导单引号）
        const cell = (v: unknown): string => {
          const s = String(v ?? '');
          return /^[=+\-@]/.test(s) ? `'${s.replace(/"/g, '""')}'` : `"${s.replace(/"/g, '""')}"`;
        };
        const byKey = new Map<string, { title: string; calls: number; prompt: number; completion: number; total: number }>();
        for (const s of summaries.slice(0, 120)) {
          let text = '';
          try { text = await readFile(s.file, 'utf8'); } catch { continue; }
          for (const l of text.split('\n')) {
            if (!l.trim()) continue;
            let e: Record<string, unknown>;
            try { e = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
            if (e.type !== 'assistant' || !e.usage) continue;
            const u = e.usage as Record<string, unknown>;
            const total = Number(u.total_tokens ?? 0);
            if (!total || typeof e.ts !== 'string') continue;
            const day = e.ts.slice(0, 10);
            const key = `${day}|${s.id}`;
            const cur = byKey.get(key) ?? { title: s.title || s.id, calls: 0, prompt: 0, completion: 0, total: 0 };
            cur.calls += 1;
            cur.prompt += Number(u.prompt_tokens ?? 0);
            cur.completion += Number(u.completion_tokens ?? 0);
            cur.total += total;
            byKey.set(key, cur);
          }
        }
        const rows: string[] = [
          ['日期', '会话', '模型调用次数', '输入 tokens', '输出 tokens', '总计 tokens'].map(cell).join(','),
        ];
        for (const [key, v] of [...byKey.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          const [day] = key.split('|');
          rows.push([day, v.title, v.calls, v.prompt, v.completion, v.total].map(cell).join(','));
        }
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="bugkiller-usage-${new Date().toISOString().slice(0, 10)}.csv"`,
          'cache-control': 'no-store',
        });
        res.end('\ufeff' + rows.join('\r\n'));
        return;
      }

      // ---- 数据备份与恢复（data/ 核心 + notes/ 打包为单文件 JSON） ----
      const BACKUP_DIRS = ['sessions', 'memory', 'todos', 'attachments'];
      if (pathname === '/api/backup/export' && req.method === 'GET') {
        const files: Record<string, string> = {};
        const collect = async (dir: string, prefix: string): Promise<void> => {
          let names: string[] = [];
          try { names = await readdir(dir); } catch { return; }
          for (const n of names) {
            const full = join(dir, n);
            const st = await stat(full).catch(() => null);
            if (!st) continue;
            if (st.isDirectory()) await collect(full, `${prefix}/${n}`);
            else {
              if (st.size > 12 * 1024 * 1024) continue; // 单文件 12MB 上限
              const buf = await readFile(full);
              files[`${prefix}/${n}`] = buf.toString('base64');
            }
          }
        };
        for (const d of BACKUP_DIRS) await collect(resolve(deps.workspaceRoot, 'data', d), `data/${d}`);
        await collect(resolve(deps.workspaceRoot, 'notes'), 'notes');
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="bugkiller-backup-${new Date().toISOString().slice(0, 10)}.json"`,
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ app: 'BugKiller', version: 1, createdAt: new Date().toISOString(), files }));
        return;
      }
      if (pathname === '/api/backup/import' && req.method === 'POST') {
        const body = await readJson(req);
        const files = (body?.files ?? {}) as Record<string, string>;
        let restored = 0;
        for (const [rel, b64] of Object.entries(files)) {
          if (!/^(data|notes)\/[A-Za-z0-9._\-\/]+$/.test(rel) || rel.includes('..')) continue; // 白名单路径
          if (typeof b64 !== 'string' || b64.length > 20 * 1024 * 1024) continue;
          try {
            const abs = resolve(deps.workspaceRoot, rel);
            if (relative(deps.workspaceRoot, abs).startsWith('..')) continue;
            await mkdir(join(abs, '..'), { recursive: true });
            await writeFile(abs, Buffer.from(b64, 'base64'));
            restored += 1;
          } catch { /* 跳过坏条目 */ }
        }
        histories.clear(); // 会话历史缓存作废
        deps.log(`[backup] 已还原 ${restored} 个文件`);
        return json(res, 200, { ok: true, restored });
      }

      // ---- 内核日志（环形缓冲查看） ----
      if (pathname === '/api/logs' && req.method === 'GET') {
        return json(res, 200, { lines: logTail(400) });
      }
      if (pathname === '/api/logs/clear' && req.method === 'POST') {
        logClear();
        return json(res, 200, { ok: true });
      }

      // ---- 长期记忆管理（data/memory/memory.jsonl 的 CRUD） ----
      const memoryFile = resolve(deps.workspaceRoot, 'data', 'memory', 'memory.jsonl');
      const readMemory = async (): Promise<Array<Record<string, unknown>>> => {
        let text = '';
        try { text = await readFile(memoryFile, 'utf8'); } catch { return []; }
        const out: Array<Record<string, unknown>> = [];
        for (const l of text.split('\n')) {
          if (!l.trim()) continue;
          try { out.push(JSON.parse(l) as Record<string, unknown>); } catch { /* 跳过损坏行 */ }
        }
        return out;
      };
      const writeMemory = async (recs: Array<Record<string, unknown>>): Promise<void> => {
        await mkdir(resolve(deps.workspaceRoot, 'data', 'memory'), { recursive: true });
        await writeFile(memoryFile, recs.map((r) => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : ''), 'utf8');
      };
      if (pathname === '/api/memory' && req.method === 'GET') {
        const recs = await readMemory();
        return json(res, 200, { records: recs.map((r, i) => ({ i, ts: r.ts, content: r.content, tags: r.tags ?? [] })) });
      }
      if (pathname === '/api/memory' && req.method === 'POST') {
        const body = await readJson(req);
        const content = String(body?.content ?? '').trim();
        if (!content) return json(res, 400, { error: '内容不能为空' });
        const recs = await readMemory();
        recs.push({ ts: new Date().toISOString(), content, ...(Array.isArray(body?.tags) && body.tags.length ? { tags: body.tags } : {}) });
        await writeMemory(recs);
        return json(res, 200, { ok: true, total: recs.length });
      }
      if (pathname === '/api/memory/update' && req.method === 'POST') {
        const body = await readJson(req);
        const i = Number(body?.i);
        const recs = await readMemory();
        if (!Number.isInteger(i) || i < 0 || i >= recs.length) return json(res, 404, { error: '记忆不存在' });
        const content = String(body?.content ?? '').trim();
        if (!content) return json(res, 400, { error: '内容不能为空' });
        recs[i] = { ...recs[i], content, ...(Array.isArray(body?.tags) ? { tags: body.tags } : {}) };
        await writeMemory(recs);
        return json(res, 200, { ok: true });
      }
      if (pathname === '/api/memory/delete' && req.method === 'POST') {
        const body = await readJson(req);
        const i = Number(body?.i);
        const recs = await readMemory();
        if (!Number.isInteger(i) || i < 0 || i >= recs.length) return json(res, 404, { error: '记忆不存在' });
        recs.splice(i, 1);
        await writeMemory(recs);
        return json(res, 200, { ok: true, total: recs.length });
      }

      // ---- 工作区文件读写（内置文件浏览器用；守卫名单 + 大小上限） ----
      if (pathname === '/api/read' && req.method === 'GET') {
        const p = url.searchParams.get('path') ?? '';
        const sid = url.searchParams.get('session') ?? '';
        const wsRoot = await getWorkspaceRoot(sid);
        const { abs, rel } = assertGuardedPath(sandboxPolicy, wsRoot, p);
        const st = await stat(abs).catch(() => null);
        if (!st || !st.isFile()) return json(res, 404, { error: '文件不存在' });
        if (st.size > 256 * 1024) return json(res, 413, { error: '文件过大（>256KB），请用 read_file 工具查看' });
        const buf = await readFile(abs);
        if (buf.includes(0)) return json(res, 415, { error: '二进制文件不支持预览' });
        return json(res, 200, { path: rel, size: st.size, content: buf.toString('utf8') });
      }
      // ---- 图片原文（消息内图片预览）：仅图片扩展名 + 8MB 上限，走同一沙箱路径校验 ----
      if (pathname === '/api/raw' && req.method === 'GET') {
        const p = url.searchParams.get('path') ?? '';
        const sid = url.searchParams.get('session') ?? '';
        const ext = p.toLowerCase().split('.').pop() ?? '';
        const ctype: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
        if (!ctype[ext]) return json(res, 415, { error: '仅支持图片文件' });
        const wsRoot = await getWorkspaceRoot(sid);
        const { abs } = assertGuardedPath(sandboxPolicy, wsRoot, p);
        const st = await stat(abs).catch(() => null);
        if (!st || !st.isFile()) return json(res, 404, { error: '文件不存在' });
        if (st.size > 8 * 1024 * 1024) return json(res, 413, { error: '图片过大（>8MB）' });
        const buf = await readFile(abs);
        res.writeHead(200, { 'content-type': ctype[ext]!, 'cache-control': 'private, max-age=300' });
        res.end(buf);
        return;
      }
      if (pathname === '/api/write' && req.method === 'POST') {
        const body = await readJson(req);
        const p = String(body?.path ?? '');
        const content = String(body?.content ?? '');
        const wsRoot = await getWorkspaceRoot(String(body?.session ?? ''));
        const { abs, rel } = assertGuardedPath(sandboxPolicy, wsRoot, p);
        const bytes = assertSizeOk(sandboxPolicy, content);
        await mkdir(join(abs, '..'), { recursive: true });
        await writeFile(abs, content, 'utf8');
        deps.log(`[files] 已保存 ${rel}（${bytes} 字节）`);
        return json(res, 200, { ok: true, path: rel, bytes });
      }

      // ---- 工作区文件清单（@ 提及 / 文件浏览器；session 参数 = 该会话工作区） ----
      if (pathname === '/api/files' && req.method === 'GET') {
        const wsRoot = await getWorkspaceRoot(url.searchParams.get('session') ?? '');
        const out: Array<{ path: string; size: number }> = [];
        const skip = new Set(['data', 'dist', 'node_modules', 'keys', '.git', 'webview2-profile', 'attachments', 'notes']);
        const walk = async (dir: string, depth: number): Promise<void> => {
          if (out.length >= 120 || depth > 2) return;
          let names: string[] = [];
          try { names = await readdir(dir); } catch { return; }
          names.sort();
          for (const n of names) {
            if (out.length >= 120) return;
            if (n.startsWith('.')) continue;
            const full = join(dir, n);
            let st;
            try { st = await stat(full); } catch { continue; }
            if (st.isDirectory()) {
              // notes/ 单独浅扫（用户知识库，值得列）
              if (n === 'notes' && depth === 0) {
                let noteNames: string[] = [];
                try { noteNames = await readdir(full); } catch { noteNames = []; }
                for (const nn of noteNames.slice(0, 40)) {
                  const nf = join(full, nn);
                  try {
                    const nst = await stat(nf);
                    if (nst.isFile()) out.push({ path: `notes/${nn}`, size: nst.size });
                  } catch { /* 跳过 */ }
                }
                continue;
              }
              if (skip.has(n)) continue;
              await walk(full, depth + 1);
            } else {
              out.push({ path: relative(wsRoot, full).split(sep).join('/'), size: st.size });
            }
          }
        };
        await walk(wsRoot, 0);
        return json(res, 200, { files: out });
      }

      // ---- 会话工作区：查看 / 指定（相对平台根；空 = 平台公共工作区） ----
      m = pathname.match(/^\/api\/sessions\/([A-Za-z0-9-]+)\/workspace$/);
      if (m && (req.method === 'GET' || req.method === 'POST')) {
        const sid = m[1]!;
        if (req.method === 'POST') {
          const body = await readJson(req);
          try {
            const root = await setSessionWorkspace(sid, String(body?.path ?? ''));
            return json(res, 200, { ok: true, workspace: root });
          } catch (err) {
            return json(res, 400, { error: (err as Error).message });
          }
        }
        const root = await getWorkspaceRoot(sid);
        return json(res, 200, { workspace: root });
      }

      // ---- 写操作单文件回滚（preimage 恢复） ----
      m = pathname.match(/^\/api\/rollback\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'POST') {
        const body = await readJson(req);
        const rel = String(body?.path ?? '').trim();
        if (!rel) return json(res, 400, { error: '缺少 path' });
        const wsRoot = await getWorkspaceRoot(m[1]!);
        const out = await rollbackFile(wsRoot, resolve(deps.workspaceRoot, 'data', 'sandbox'), m[1]!, rel);
        deps.log(`[rollback] ${m[1]} ${rel} → ${out.action}`);
        return json(res, 200, out);
      }

      // ---- 审计：跨会话审批请求/决策汇总（按时间倒序） ----
      if (pathname === '/api/audit' && req.method === 'GET') {
        const summaries = await deps.store.list().catch(() => []);
        const rows: Array<{ ts: string; sid: string; title: string; kind: 'request' | 'decision'; tool: string; detail: string }> = [];
        for (const s of summaries.slice(0, 80)) {
          let text = '';
          try { text = await readFile(s.file, 'utf8'); } catch { continue; }
          const lines = text.split('\n').filter((l) => l.trim());
          const pend = new Map<string, string>();
          for (const l of lines) {
            let e: Record<string, unknown>;
            try { e = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
            const rid = String(e.requestId ?? '');
            if (e.type === 'approval_request') {
              pend.set(rid, String(e.tool ?? ''));
              rows.push({ ts: String(e.ts ?? ''), sid: s.id, title: s.title, kind: 'request', tool: String(e.tool ?? ''), detail: String(e.detail ?? '') });
            } else if (e.type === 'approval_decision') {
              rows.push({ ts: String(e.ts ?? ''), sid: s.id, title: s.title, kind: 'decision', tool: pend.get(rid) ?? '', detail: e.approved ? '允许' : '拒绝' });
            }
          }
          if (rows.length >= 300) break;
        }
        rows.sort((a, b) => (a.ts < b.ts ? 1 : -1));
        return json(res, 200, { rows: rows.slice(0, 300) });
      }

      // ---- 会话计划（todo 工具的存储） ----
      m = pathname.match(/^\/api\/todos\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'GET') {
        const items = await loadTodos(deps.workspaceRoot, m[1]!);
        return json(res, 200, { items });
      }

      // ---- 全文检索（SQLite 投影；不可用时空结果） ----
      if (pathname === '/api/search' && req.method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const hits = await projection.search(q);
        return json(res, 200, { hits, available: projection.available });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      return json(res, 500, { error: (err as Error).message });
    }
  }

  /** 每会话历史（跨轮记忆） */
  async function getHistory(sessionId: string): Promise<ChatMessage[]> {
    let history = histories.get(sessionId);
    if (!history) {
      history = await replayHistory(deps.store, sessionId);
      histories.set(sessionId, history);
    }
    return history;
  }

  /** 回合工具上下文：沙箱 + 审批门（审批事件可同时 emit 给 SSE） */
  /** 会话级参数覆盖：temperature（会话未设置时回落全局） */
  async function sessionTemperature(sessionId: string): Promise<number> {
    try {
      const p = await deps.store.getParams(sessionId);
      if (p && typeof p.temperature === 'number' && p.temperature >= 0 && p.temperature <= 1) return p.temperature;
    } catch { /* 会话不存在等情况回落全局 */ }
    return runtime.params.temperature;
  }

  /** 会话级参数覆盖：maxTokens（会话未设置时回落全局） */
  async function sessionMaxTokens(sessionId: string): Promise<number | undefined> {
    try {
      const p = await deps.store.getParams(sessionId);
      if (p && typeof p.maxTokens === 'number' && p.maxTokens > 0) return p.maxTokens;
    } catch { /* 回落全局 */ }
    return typeof runtime.params.maxTokens === 'number' && runtime.params.maxTokens > 0 ? runtime.params.maxTokens : undefined;
  }

  async function buildTurnCtx(sessionId: string, autoApproveOnce: boolean, emit?: (event: string, data: Record<string, unknown>) => void): Promise<ToolContext> {
    const wsRoot = await getWorkspaceRoot(sessionId);
    let sandbox = sandboxes.get(sessionId);
    if (!sandbox) {
      sandbox = new SandboxSession({
        workspaceRoot: wsRoot,
        journalDir: resolve(deps.workspaceRoot, 'data', 'sandbox'),
        policy: sandboxPolicy,
        log: deps.log,
        idHint: sessionId, // journal 按会话 id 建目录 → /api/rollback 可跨重启定位
      });
      sandboxes.set(sessionId, sandbox);
    }
    return {
      workspaceRoot: wsRoot,
      log: deps.log,
      sessionId,
      sandbox,
      readOnly: runtime.mode === 'read-only',
      chat: (req) => deps.provider.chat(req as Parameters<typeof deps.provider.chat>[0]),
      approval: async (req) => {
        // 仅可查看模式：写类操作直接拒绝（含回合进行中切换权限的情形）
        if (runtime.mode === 'read-only') {
          const evr = await deps.store.append(sessionId, 'note', { text: '👁 当前为「仅可查看」模式，写入已被阻止 —— 请点击输入框上方的权限徽章，切换为「工作区权限」后重试' });
          emit?.('note', evr as unknown as Record<string, unknown>);
          const evd = await deps.store.append(sessionId, 'approval_decision', { approved: false, auto: true, reason: 'read-only' });
          emit?.('approval_decision', evd as unknown as Record<string, unknown>);
          return false;
        }
        // 全局审批规则：跨会话持久放行的工具直接通过（不含写敏感操作豁免——规则由用户显式添加）
        if (globalApprovalTools.has(req.tool)) {
          const ev0 = await deps.store.append(sessionId, 'approval_decision', { approved: true, globalRule: true, tool: req.tool });
          emit?.('approval_decision', ev0 as unknown as Record<string, unknown>);
          return true;
        }
        // 审批记忆：本会话已允许过的工具直接放行
        if (allowlist.get(sessionId)?.has(req.tool)) {
          const ev0 = await deps.store.append(sessionId, 'approval_decision', { approved: true, remembered: true });
          emit?.('approval_decision', ev0 as unknown as Record<string, unknown>);
          return true;
        }
        if (autoApproveOnce || runtime.autoApprove) {
          deps.log(`[审批] 无人值守自动通过：${req.action} → ${req.detail}`);
          const ev = await deps.store.append(sessionId, 'approval_decision', { approved: true, auto: true });
          emit?.('approval_decision', ev as unknown as Record<string, unknown>);
          return true;
        }
        let approvalIdRef: string | null = null;
        const approved = await deps.broker.request(req, sessionId, async (approvalId) => {
          approvalIdRef = approvalId;
          const ev = await deps.store.append(sessionId, 'approval_request', {
            approvalId,
            tool: req.tool,
            action: req.action,
            detail: req.detail,
          });
          emit?.('approval_request', ev as unknown as Record<string, unknown>);
        });
        const ev = await deps.store.append(sessionId, 'approval_decision', {
          approved,
          approvalId: approvalIdRef,
        });
        emit?.('approval_decision', ev as unknown as Record<string, unknown>);
        return approved;
      },
    };
  }

  async function runOne(
    sessionId: string,
    text: string,
    body: { autoApprove?: boolean } | null,
    res: ServerResponse,
  ): Promise<void> {
    const history = await getHistory(sessionId);
    const turnCtx = buildTurnCtx(sessionId, body?.autoApprove === true);
    try {
      const { reply, rounds } = await runTurn(text, history, {
        provider: deps.provider,
        registry: deps.registry,
        store: deps.store,
        ctx: turnCtx,
        sessionId,
        maxHistoryMessages: 40,
        extraSystem: [runtime.preferences.trim(), skills.activePrompt()].filter(Boolean).join('\n\n') || undefined,
              contextTokenBudget: runtime.contextWindow ? Math.floor(runtime.contextWindow * 0.6) : undefined,
        toolWhitelist: skills.activeWhitelist(),
              memoryFile: resolve(deps.workspaceRoot, 'data', 'memory', 'memory.jsonl'),
      });
      json(res, 200, { reply, rounds });
      void autoTitle(sessionId, text, reply); // 首轮成功后自动生成标题（后台执行）
    } catch (err) {
      json(res, 500, { error: (err as Error).message });
    } finally {
      busy.delete(sessionId);
    }
  }

  /** 会话自动标题（：标题仍是「新会话」时，首轮完成后用 LLM 生成 8 字内标题 */
  async function autoTitle(sessionId: string, userText: string, reply: string): Promise<void> {
    try {
      const events = await deps.store.read(sessionId);
      const first = events[0] as { type?: string; title?: string } | undefined;
      if (!first || first.type !== 'session_start' || (first.title ?? '') !== '新会话') return;
      const res = await deps.provider.chat({
        messages: [
          { role: 'system', content: '为对话生成一个不超过 8 个汉字的中文标题。只输出标题本身，不要引号、句号或任何解释。' },
          { role: 'user', content: `用户说：${userText.slice(0, 300)}\n\n助手答：${reply.slice(0, 200)}` },
        ],
        temperature: 0.2,
        maxTokens: 32,
      });
      let title = (res.choices[0]?.message?.content ?? '').trim().replace(/^["'「『]|["'」』]$/g, '').split('\n')[0]!.slice(0, 20);
      title = title.replace(/^标题[:：]\s*/, '');
      // 2-bit 小模型会把指令复述成"标题"：含指令词或长度异常 → 用用户消息前 12 字兜底
      const junk = title.length < 2 || title.length > 16 || /标题|汉字|输出|生成|翻译|解释|规则|助手/.test(title);
      if (!title || junk) title = userText.replace(/\s+/g, ' ').slice(0, 12);
      if (!title || title === '新会话') return;
      await deps.store.rename(sessionId, title);
      deps.log(`[title] 会话 ${sessionId} →「${title}」`);
    } catch {
      /* 标题生成失败无所谓 */
    }
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error('请求体过大');
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}
