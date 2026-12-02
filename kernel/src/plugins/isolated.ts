// 隔离插件代理：独立子进程 + stdio JSON 行协议（见 child.ts）
// 崩溃隔离：子进程退出不影响内核；下次工具调用前按需重启子进程。

import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import type { ToolDef, ToolContext } from '../tools/types.ts';
import type { ToolRegistry } from '../tools/registry.ts';

const CALL_TIMEOUT_MS = 120_000;

interface RemoteTool {
  name: string;
  description: string;
  parameters: unknown;
}

export interface IsolatedPluginOptions {
  name: string;
  entryAbs: string;
  workspaceRoot: string;
  nodePath: string;
  log: (line: string) => void;
}

export class IsolatedPlugin {
  private child: ChildProcess | null = null;
  private tools: RemoteTool[] = [];
  private pending = new Map<number, { resolve: (r: { ok: boolean; output: string; data?: unknown }) => void }>();
  private nextId = 1;
  private startupError = '';

  private opts: IsolatedPluginOptions;

  constructor(opts: IsolatedPluginOptions) {
    this.opts = opts;
  }

  private spawnChild(): ChildProcess {
    const childPath = resolve(import.meta.dirname ?? '.', 'child.ts');
    if (!existsSync(childPath)) throw new Error(`插件宿主缺失：${childPath}`);
    const child = spawn(
      this.opts.nodePath,
      ['--experimental-strip-types', '--no-warnings', childPath, this.opts.entryAbs],
      {
        cwd: this.opts.workspaceRoot,
        env: { ...process.env, PLUGIN_WORKSPACE_ROOT: this.opts.workspaceRoot },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stderr?.on('data', (d: Buffer) => {
      const s = d.toString().trim();
      if (s) this.opts.log(`[plugins/${this.opts.name}] (stderr) ${s.slice(0, 300)}`);
    });
    child.on('exit', () => {
      this.child = null;
      for (const [, p] of this.pending) p.resolve({ ok: false, output: '插件进程已退出（调用中止；下次调用会自动重启插件进程）' });
      this.pending.clear();
    });
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === 'log') {
        this.opts.log(`[plugins/${this.opts.name}] ${String(msg.line ?? '')}`);
      } else if (msg.type === 'tools') {
        this.tools = (msg.tools as RemoteTool[]) ?? [];
      } else if (msg.type === 'result') {
        const p = this.pending.get(Number(msg.id));
        if (p) {
          this.pending.delete(Number(msg.id));
          p.resolve({ ok: msg.ok !== false, output: String(msg.output ?? ''), data: msg.data });
        }
      }
    });
    return child;
  }

  /** 启动子进程并等待工具清单（载入阶段调用一次） */
  async start(): Promise<RemoteTool[]> {
    const child = this.spawnChild();
    this.child = child;
    this.startupError = '';
    // 等待 tools 消息（最多 15 秒）
    for (let i = 0; i < 150; i++) {
      if (this.tools.length > 0) break;
      if (child.exitCode !== null) throw new Error(`插件进程启动即退出（code=${child.exitCode}）：${this.startupError || '未知原因'}`);
      await new Promise((s) => setTimeout(s, 100));
    }
    return this.tools;
  }

  /** 注册代理工具到内核注册表 */
  register(registry: ToolRegistry): string[] {
    const names: string[] = [];
    for (const t of this.tools) {
      const def: ToolDef = {
        name: t.name,
        description: `${t.description}（隔离插件 ${this.opts.name}）`,
        parameters: t.parameters,
        execute: async (args: Record<string, unknown>, _ctx: ToolContext) => {
          try {
            return await this.call(t.name, args);
          } catch (err) {
            return { ok: false, output: `隔离插件调用失败：${(err as Error).message}` };
          }
        },
      };
      registry.register(def);
      names.push(t.name);
    }
    return names;
  }

  private async call(tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string; data?: unknown }> {
    if (!this.child || this.child.exitCode !== null) {
      this.opts.log(`[plugins/${this.opts.name}] 子进程未运行 → 按需重启`);
      await this.start();
    }
    const child = this.child;
    if (!child || !child.stdin) throw new Error('插件进程不可用');
    const id = this.nextId++;
    const p = new Promise<{ ok: boolean; output: string; data?: unknown }>((resolveP) => {
      this.pending.set(id, { resolve: resolveP });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          resolveP({ ok: false, output: `插件工具 ${tool} 调用超时（${CALL_TIMEOUT_MS / 1000}s）` });
        }
      }, CALL_TIMEOUT_MS).unref?.();
    });
    child.stdin.write(JSON.stringify({ type: 'call', id, tool, args }) + '\n');
    return p;
  }
}
