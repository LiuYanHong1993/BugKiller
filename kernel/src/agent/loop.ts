// agent loop：系统提示 + 工具调用循环（M1 非流式）
// 智能体执行循环

import type { ChatMessage } from '../llm/types.ts';
import type { OpenAiCompatibleProvider } from '../llm/provider.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { ToolContext } from '../tools/types.ts';
import type { SessionStore } from '../sessions/store.ts';
import { buildSystemPrompt } from './system-prompt.ts';

/** 技能白名单过滤：无白名单返回全部工具规格 */
function filterSpecs(registry: ToolRegistry, whitelist?: string[] | null): ReturnType<ToolRegistry['toSpecs']> {
  const specs = registry.toSpecs();
  if (!whitelist || !whitelist.length) return specs;
  return specs.filter((s) => whitelist.includes(s.function.name));
}

export interface LoopDeps {
  provider: OpenAiCompatibleProvider;
  registry: ToolRegistry;
  /** 省略则不落会话库（工作流步骤、无痕执行场景） */
  store?: SessionStore;
  ctx: ToolContext;
  sessionId?: string;
  maxToolRounds?: number;
  /** 上下文压缩阈值（消息条数，默认 40；超过即摘要化早期历史） */
  maxHistoryMessages?: number;
  /** 技能包：追加到系统提示的补充指令（启用技能的 prompt 拼接） */
  extraSystem?: string;
  /** 技能包工具白名单：提供时回合只暴露名单内的工具 */
  toolWhitelist?: string[] | null;
  /** 记忆自动沉淀：memory.jsonl 绝对路径（提供即启用，回合后异步判断沉淀） */
  memoryFile?: string;
}

export interface TurnResult {
  reply: string;
  rounds: number;
}

export async function runTurn(
  userText: string,
  history: ChatMessage[],
  deps: LoopDeps,
): Promise<TurnResult> {
  const { provider, registry, ctx } = deps;
  const store = deps.store;
  const sessionId = deps.sessionId ?? '';
  const record = (type: Parameters<SessionStore['append']>[1], data: Record<string, unknown>): Promise<unknown> =>
    store ? store.append(sessionId, type, data) : Promise.resolve(null);
  const maxRounds = deps.maxToolRounds ?? 16;

  await compactIfNeeded(history, deps);

  history.push({ role: 'user', content: userText });
  await record('user', { text: userText });

  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(ctx.workspaceRoot, registry.names()) + (deps.extraSystem ? `\n\n${deps.extraSystem}` : '') },
    ...history,
  ];
  // 双写：messages 发给模型（含 system），history 是调用方持有的跨轮记忆
  const track = (m: ChatMessage): void => {
    messages.push(m);
    history.push(m);
  };

  let rounds = 0;
  for (;;) {
    rounds += 1;
    if (rounds > maxRounds) {
      const note = '（工具调用轮数达到上限，本轮停止。）';
      await record('note', { text: note });
      return { reply: note, rounds: maxRounds };
    }

    const res = await provider.chat({ messages, tools: filterSpecs(registry, deps.toolWhitelist) });
    const msg = res.choices[0]?.message;
    if (!msg) throw new Error('模型响应缺少 choices[0].message');

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      track({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls });
      if (msg.content) {
        await record('assistant', { text: msg.content, withToolCalls: true });
      }
      for (const call of msg.tool_calls) {
        await record('tool_call', {
          callId: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
        ctx.log(`→ ${call.function.name}(${summarizeArgs(call.function.arguments)})`);
        const result = await registry.invoke(call.function.name, call.function.arguments, ctx);
        ctx.log(`← ${result.ok ? '完成' : '失败'}`);
        await record('tool_result', {
          callId: call.id,
          name: call.function.name,
          ok: result.ok,
          preview: result.output.slice(0, 200),
          data: result.data ?? null,
        });
        track({ role: 'tool', tool_call_id: call.id, content: result.output });
      }
      continue;
    }

    const reply = msg.content ?? '';
    track({ role: 'assistant', content: reply });
    await record('assistant', { text: reply, usage: res.usage ?? null, rounds });
    return { reply, rounds };
  }
}

export type StreamEmit = (event: string, data: Record<string, unknown>) => void;

const COMPACT_KEEP = 12; // 压缩后保留的最近消息数

/** 消息内容 → 纯文本（多模态分片取文本段） */
function contentToText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p.type === 'text' ? p.text : '[图片]'))
      .join('\n');
  }
  return '';
}

/**
 * 上下文压缩：双触发（token 预算 / 消息条数），
 * 把较早的一段（截到最近的 user 边界，保证 tool 配对完整）LLM 摘要化并落盘 'compaction' 事件。
 * 压缩输入分层保留：user 消息最全、assistant 次之、工具调用仅留「工具(参数) → 结果首行」。
 */
async function compactIfNeeded(
  history: ChatMessage[],
  deps: {
    provider: OpenAiCompatibleProvider;
    store?: SessionStore;
    sessionId?: string;
    ctx: ToolContext;
    signal?: AbortSignal;
    maxHistoryMessages?: number;
    contextTokenBudget?: number;
  },
  emit?: StreamEmit,
): Promise<void> {
  const threshold = deps.maxHistoryMessages ?? 40;
  if (!deps.store || !deps.sessionId) return;

  // token 估算：与 projection 相同口径（字符数 / 2）
  const estTok = (s: string) => Math.ceil(String(s ?? '').length / 2);
  const budget = deps.contextTokenBudget ?? 24000;
  const totalTok = history.reduce((a, m) => a + estTok(contentToText(m.content)), 0);
  const overBudget = totalTok > budget;
  const overCount = history.length > threshold;
  if (!overBudget && !overCount) return;
  deps.ctx.log(`[compaction] 触发：估算 ${totalTok} tok / 预算 ${budget}，消息 ${history.length} 条 / 阈值 ${threshold}`);

  let cut = -1;
  for (let i = history.length - COMPACT_KEEP; i >= 0; i--) {
    if (history[i]!.role === 'user') {
      cut = i;
      break;
    }
  }
  if (cut < 8) return; // 太少不值得压缩

  const dropped = history.slice(0, cut);
  // 分层序列化：user 保全过程最完整（400 字/条），assistant 次之（200），工具调用只留一行摘要
  const serialize = (): string => {
    const parts: string[] = [];
    let used = 0;
    const INPUT_BUDGET = 12000; // 压缩输入总预算（字符），超出则跳过更早的条目
    for (let i = dropped.length - 1; i >= 0; i--) {
      const m = dropped[i]!;
      const txt = contentToText(m.content);
      let line: string;
      if (m.role === 'user') line = `user: ${txt.slice(0, 400)}`;
      else if (m.role === 'assistant') line = `assistant: ${txt.slice(0, 200)}`;
      else line = `tool: ${txt.slice(0, 160).replace(/\s+/g, ' ')}`;
      const cost = line.length + 1;
      if (used + cost > INPUT_BUDGET && parts.length >= 8) {
        parts.push(`（更早的 ${i + 1} 条已省略）`);
        break;
      }
      used += cost;
      parts.unshift(line);
    }
    return parts.join('\n');
  };
  try {
    const res = await deps.provider.chat({
      messages: [
        {
          role: 'system',
          content:
            '把以下对话历史压缩成一份不超过 300 字的摘要，保留：用户目标、已做决定、关键结果、重要文件路径（写/改过哪些文件必须逐条保留）、未完成事项。只输出摘要正文。',
        },
        { role: 'user', content: serialize() },
      ],
      temperature: 0.2,
      maxTokens: 500,
    });
    const summary = (res.choices[0]?.message?.content ?? '').trim();
    if (!summary) return;
    // 确定性产物清单（v0.8 压缩摘要质量）：模型摘要可能丢文件路径，从被压缩内容
    // 直接提取并作为附加段拼在摘要后——路径是后续回读最关键的上下文，不靠模型记忆
    const FILE_RE = /[\w\u4e00-\u9fff./\\-]+\.(?:md|txt|json|ya?ml|ts|js|mjs|cjs|py|html|css|csv|log|png|jpe?g|gif|webp|svg)/gi;
    const files = new Set<string>();
    for (const m of dropped) {
      const t = contentToText(m.content);
      for (const match of t.matchAll(FILE_RE)) {
        if (match[0].includes('..')) continue; // 路径穿越迹象（如 ../secrets.txt）→ 不入清单
        const p = match[0].replace(/^[./\\]+/, '');
        if (p.length > 3 && p.length < 120) files.add(p);
      }
      if (files.size >= 40) break;
    }
    const fileList = files.size
      ? `\n\n【被压缩期间涉及的工作区文件】\n${[...files].map((f) => `- ${f}`).join('\n')}`
      : '';
    const text = `【早期对话摘要 · 已压缩 ${dropped.length} 条消息 · 压缩前约 ${totalTok} tok】\n${summary}${fileList}`;
    const ev = await deps.store.append(deps.sessionId, 'compaction', { summary: text, covered: cut });
    if (ev && emit) emit('compaction', ev as unknown as Record<string, unknown>);
    history.splice(0, cut, { role: 'user', content: text });
    deps.ctx.log(`[compaction] 已压缩 ${cut} 条历史消息 → 摘要`);
  } catch {
    /* 压缩失败不阻塞回合（下次触发再试） */
  }
}

/**
 * 流式回合：与 runTurn 同一循环，但逐 token emit('delta')、存储事件实时 emit。
 * 用户中断（signal abort）时落盘部分内容并以 note 标记。
 */
export async function runTurnStream(
  userText: string,
  history: ChatMessage[],
  deps: LoopDeps & { signal?: AbortSignal; maxTokens?: number; temperature?: number; planMode?: boolean; parts?: ChatMessage['content']; attachments?: string[] },
  emit: StreamEmit,
): Promise<TurnResult> {
  const { provider, registry, ctx } = deps;
  const store = deps.store;
  const sessionId = deps.sessionId ?? '';
  const record = async (type: Parameters<SessionStore['append']>[1], data: Record<string, unknown>) => {
    if (!store) return null;
    return store.append(sessionId, type, data);
  };
  const maxRounds = deps.maxToolRounds ?? 16;

  await compactIfNeeded(history, deps);

  // 多模态：parts 存在（含图片）时整条消息用 content 分片；纯文本走 text
  history.push({ role: 'user', content: deps.parts && deps.parts.length > 0 ? deps.parts : userText });
  const userEv = await record('user', {
    text: userText,
    ...(deps.attachments && deps.attachments.length ? { attachments: deps.attachments } : {}),
  });
  if (userEv) emit('user', userEv as unknown as Record<string, unknown>);

  const planMode = deps.planMode === true;
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content:
        buildSystemPrompt(ctx.workspaceRoot, registry.names()) +
        (deps.extraSystem ? `\n\n${deps.extraSystem}` : '') +
        (planMode
          ? '\n\n[计划模式] 当前为计划模式：请只输出完成该任务的简要执行计划（编号步骤列表，说明每一步用什么能力），不要调用任何工具、不要执行任何操作。等待用户确认后再执行。'
          : ''),
    },
    ...history,
  ];
  const track = (m: ChatMessage): void => {
    messages.push(m);
    history.push(m);
  };

  let rounds = 0;
  for (;;) {
    rounds += 1;
    if (rounds > maxRounds) {
      const note = '（工具调用轮数达到上限，本轮停止。）';
      await record('note', { text: note });
      emit('note', { type: 'note', ts: new Date().toISOString(), text: note });
      return { reply: note, rounds: maxRounds };
    }

    let acc = '';
    let res;
    try {
      res = await provider.chatStream(
        {
          messages,
          ...(planMode ? {} : { tools: filterSpecs(registry, deps.toolWhitelist) }),
          maxTokens: deps.maxTokens,
          temperature: deps.temperature,
        },
        {
          signal: deps.signal,
          onDelta: (t) => {
            acc += t;
            emit('delta', { text: t });
          },
        },
      );
    } catch (err) {
      const aborted = deps.signal?.aborted === true || (err as Error)?.name === 'AbortError';
      if (aborted) {
        if (acc) {
          const ev = await record('assistant', { text: acc, partial: true });
          if (ev) emit('assistant', ev as unknown as Record<string, unknown>);
          track({ role: 'assistant', content: acc });
        }
        const note = '（用户中断了本轮响应。）';
        try {
          await record('note', { text: note });
        } catch {
          /* 落盘失败不影响返回 */
        }
        emit('note', { type: 'note', ts: new Date().toISOString(), text: note });
        return { reply: acc, rounds };
      }
      throw err;
    }

    const msg = res.choices[0]?.message;
    if (!msg) throw new Error('模型响应缺少 choices[0].message');

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      track({ role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls });
      if (msg.content) {
        const ev = await record('assistant', { text: msg.content, withToolCalls: true });
        if (ev) emit('assistant', ev as unknown as Record<string, unknown>);
      }
      for (const call of msg.tool_calls) {
        const callEv = await record('tool_call', {
          callId: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
        if (callEv) emit('tool_call', callEv as unknown as Record<string, unknown>);
        ctx.log(`→ ${call.function.name}(${summarizeArgs(call.function.arguments)})`);
        const result = await registry.invoke(call.function.name, call.function.arguments, ctx);
        ctx.log(`← ${result.ok ? '完成' : '失败'}`);
        const resEv = await record('tool_result', {
          callId: call.id,
          name: call.function.name,
          ok: result.ok,
          preview: result.output.slice(0, 200),
          data: result.data ?? null,
        });
        if (resEv) emit('tool_result', resEv as unknown as Record<string, unknown>);
        track({ role: 'tool', tool_call_id: call.id, content: result.output });
      }
      continue;
    }

    const reply = msg.content ?? '';
    // abort 时 llama.cpp 会优雅结束流（不抛错）——正常返回路径也要检查中断标记
    const wasAborted = deps.signal?.aborted === true;
    track({ role: 'assistant', content: reply });
    const ev = await record('assistant', {
      text: reply,
      usage: res.usage ?? null,
      rounds,
      ...(wasAborted ? { partial: true } : {}),
    });
    if (ev) emit('assistant', ev as unknown as Record<string, unknown>);
    if (wasAborted) {
      const note = '（用户中断了本轮响应。）';
      try {
        await record('note', { text: note });
      } catch {
        /* 落盘失败不影响返回 */
      }
      emit('note', { type: 'note', ts: new Date().toISOString(), text: note });
    }
    if (!wasAborted) void autoDistill(deps, userText, reply, record, emit);
    return { reply, rounds };
  }
}

function summarizeArgs(argsJson: string): string {
  try {
    const a = JSON.parse(argsJson) as Record<string, unknown>;
    const keys = Object.keys(a);
    if (keys.length === 0) return '';
    return keys.map((k) => `${k}=${JSON.stringify(a[k]).slice(0, 60)}`).join(', ');
  } catch {
    return argsJson.slice(0, 80);
  }
}

/** 记忆自动沉淀（v0.9）：回合完成后异步让模型判断是否有值得长期保存的事实/偏好，
 *  命中则直接写入 memory.jsonl（tags 带 auto 与会话归属）。失败静默——不影响回合。 */
async function autoDistill(
  deps: LoopDeps,
  userText: string,
  reply: string,
  record: (type: Parameters<SessionStore['append']>[1], data: Record<string, unknown>) => Promise<unknown | null>,
  emit: StreamEmit,
): Promise<void> {
  try {
    if (!deps.memoryFile || !deps.store || reply.trim().length < 40) return;
    const res = await deps.provider.chat({
      messages: [
        {
          role: 'system',
          content:
            '判断这段对话是否包含值得长期记住的用户偏好、重要事实、长期约定或项目决定。若有，输出 JSON 数组 [{"content":"一句话记忆","tags":["标签"]}]（最多 3 条）；没有则输出 []。只输出 JSON。',
        },
        { role: 'user', content: `user: ${userText.slice(0, 500)}\nassistant: ${reply.slice(0, 900)}` },
      ],
      temperature: 0,
      maxTokens: 200,
    });
    const m = (res.choices[0]?.message?.content ?? '').match(/\[[\s\S]*\]/);
    if (!m) return;
    const items = JSON.parse(m[0]) as Array<{ content?: string; tags?: string[] }>;
    const valid = (Array.isArray(items) ? items : []).filter((x) => x && typeof x.content === 'string' && x.content.trim()).slice(0, 3);
    if (!valid.length) return;
    const { appendFile, mkdir } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    await mkdir(dirname(deps.memoryFile), { recursive: true });
    for (const it of valid) {
      const rec = { ts: new Date().toISOString(), content: it.content!.trim().slice(0, 300), tags: [...(it.tags ?? []).slice(0, 3), 'auto'] };
      await appendFile(deps.memoryFile, JSON.stringify(rec) + '\n', 'utf8');
    }
    const note = `🧠 已自动沉淀 ${valid.length} 条记忆（设置 → 长期记忆 可查看/编辑）`;
    const ev = await record('note', { text: note });
    if (ev) emit('note', ev as unknown as Record<string, unknown>);
  } catch {
    /* 沉淀失败静默：不影响回合，也不打扰用户 */
  }
}
