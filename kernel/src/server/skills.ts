// 技能包：system prompt 追加 + 工具白名单 的可复用单文件包
// 持久化 data/skills.json；启用中的技能在回合组装时生效（loop.ts extraSystem/toolWhitelist）
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export interface Skill {
  id: string;
  name: string;
  desc: string;
  prompt: string;
  tools: string[] | null; // null = 不限制；数组 = 回合只暴露名单内工具
  enabled: boolean;
  builtin?: boolean;
  createdAt: string;
}

export class SkillStore {
  private skills: Skill[] = [];
  private file: string;

  constructor(workspaceRoot: string) {
    this.file = resolve(workspaceRoot, 'data', 'skills.json');
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      if (existsSync(this.file)) this.skills = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      this.skills = [];
    }
    if (!this.skills.length) {
      // 内置示例技能：代码审查
      this.skills.push({
        id: 'builtin-code-review',
        name: '代码审查',
        desc: '让 agent 以严格审查者口吻输出问题清单',
        prompt: '[技能：代码审查] 输出审查意见时：先给「问题清单」（按严重度排序：阻断/严重/建议），每条注明文件与行号（若已知），再给「修改建议」。语气直接，不客套。',
        tools: null,
        enabled: false,
        builtin: true,
        createdAt: new Date().toISOString(),
      });
      this.save();
    }
  }

  private save(): void {
    try {
      writeFileSync(this.file, JSON.stringify(this.skills, null, 2), 'utf8');
    } catch { /* 忽略保存失败（只读盘时） */ }
  }

  list(): Skill[] {
    return this.skills;
  }

  add(s: Partial<Skill>): Skill {
    const skill: Skill = {
      id: `skill-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      name: String(s.name ?? '').trim().slice(0, 40) || '未命名技能',
      desc: String(s.desc ?? '').trim().slice(0, 200),
      prompt: String(s.prompt ?? '').trim().slice(0, 8000),
      tools: Array.isArray(s.tools) && s.tools.length ? s.tools.map(String) : null,
      enabled: s.enabled === true,
      createdAt: new Date().toISOString(),
    };
    if (!skill.prompt) throw new Error('技能缺少 prompt');
    this.skills.push(skill);
    this.save();
    return skill;
  }

  /** 从技能包文件导入（JSON：{name, desc, prompt, tools?}） */
  importFile(absPath: string): Skill {
    const raw = JSON.parse(readFileSync(absPath, 'utf8')) as Partial<Skill>;
    if (!raw.prompt) throw new Error('技能包缺少 prompt 字段');
    return this.add(raw);
  }

  remove(id: string): boolean {
    const n = this.skills.length;
    this.skills = this.skills.filter((s) => s.id !== id || s.builtin);
    if (this.skills.length !== n) this.save();
    return this.skills.length !== n;
  }

  setEnabled(id: string, enabled: boolean): Skill | null {
    const s = this.skills.find((x) => x.id === id);
    if (!s) return null;
    s.enabled = enabled;
    this.save();
    return s;
  }

  /** 启用技能拼接的系统提示（无启用技能 = ''） */
  activePrompt(): string {
    const on = this.skills.filter((s) => s.enabled && s.prompt);
    return on.map((s) => `[技能：${s.name}] ${s.prompt}`).join('\n\n');
  }

  /** 启用技能的工具白名单交集（无约束 = null） */
  activeWhitelist(): string[] | null {
    const constrained = this.skills.filter((s) => s.enabled && Array.isArray(s.tools) && s.tools.length);
    if (!constrained.length) return null;
    let acc: string[] | null = null;
    for (const s of constrained) {
      acc = acc === null ? [...s.tools!] : acc.filter((t) => s.tools!.includes(t));
    }
    return acc ?? [];
  }
}
