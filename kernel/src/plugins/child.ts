// 插件子进程宿主：node child.ts <entryPath>
// 在独立进程里加载插件模块，把注册的工具以 JSON-RPC（stdio 行协议）暴露给内核。
// 协议（每行一个 JSON）：
//   子进程 → 父进程：{"type":"tools","plugin":name,"tools":[{name,description,parameters}]}
//                     {"type":"log","line":"..."}
//                     {"type":"result","id":n,"ok":true,"output":"...","data":{}} / {"type":"result","id":n,"ok":false,"output":"错误"}
//   父进程 → 子进程：{"type":"call","id":n,"tool":name,"args":{...}}
// 子进程崩溃由父进程按需重启（下次调用前重拉）。

import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

const entryPath = resolve(process.argv[2] ?? '');
const workspaceRoot = process.env.PLUGIN_WORKSPACE_ROOT ?? process.cwd();

interface ToolDef {
  name: string;
  description?: string;
  parameters?: unknown;
  execute: (args: Record<string, unknown>, ctx: unknown) => Promise<{ ok: boolean; output: string; data?: unknown }>;
}

const tools = new Map<string, ToolDef>();
const send = (obj: unknown): void => {
  process.stdout.write(JSON.stringify(obj) + '\n');
};

const host = {
  pluginName: '',
  config: {} as Record<string, unknown>,
  registerTool: (def: ToolDef) => {
    if (!def || typeof def.execute !== 'function') throw new Error(`工具 ${def?.name} 缺少 execute()`);
    tools.set(def.name, def);
  },
  log: (line: string) => send({ type: 'log', line: String(line) }),
};

try {
  const mod = (await import(pathToFileURL(entryPath).href)) as { default?: { setup?: Function } } & { setup?: Function };
  const plugin = (mod.default ?? mod) as { name?: string; setup: (h: unknown) => void | Promise<void> };
  if (!plugin || typeof plugin.setup !== 'function') throw new Error('插件缺少 setup(ctx)');
  plugin.name = plugin.name ?? entryPath;
  await plugin.setup(host);
  send({
    type: 'tools',
    plugin: plugin.name ?? '',
    tools: [...tools.values()].map((d) => ({ name: d.name, description: d.description ?? '', parameters: d.parameters ?? {} })),
  });
} catch (err) {
  send({ type: 'fatal', error: (err as Error).message });
  process.exit(1);
}

const ctx = {
  workspaceRoot,
  log: (line: string) => send({ type: 'log', line: String(line) }),
  approval: async () => false, // 插件子进程内不发起审批（工具自身声明 requiredApproval 时在内核侧仍会拦截）
};

createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg: { type?: string; id?: number; tool?: string; args?: Record<string, unknown> };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type !== 'call') return;
  const id = msg.id ?? 0;
  const def = tools.get(String(msg.tool ?? ''));
  if (!def) {
    send({ type: 'result', id, ok: false, output: `插件内未注册工具：${msg.tool}` });
    return;
  }
  try {
    const r = await def.execute((msg.args ?? {}) as Record<string, unknown>, ctx);
    send({ type: 'result', id, ok: r?.ok !== false, output: String(r?.output ?? ''), data: r?.data ?? null });
  } catch (err) {
    send({ type: 'result', id, ok: false, output: `插件工具执行异常：${(err as Error).message}` });
  }
});
