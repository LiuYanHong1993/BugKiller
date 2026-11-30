// kb_search 工具：从已导入的知识库检索相关片段（BM25，零依赖）
import type { ToolDef } from './types.ts';
import { getKb } from '../server/kb.ts';

export const kbSearchTool: ToolDef = {
  name: 'kb_search',
  description: '在知识库中检索与查询最相关的文本片段（BM25 关键词检索）。知识库为空时返回提示。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: '检索关键词或短语（中英文均可）' },
      topK: { type: 'number', description: '返回条数（默认 5，最大 10）' },
    },
  },
  async execute(args) {
    const query = String(args.query ?? '').trim();
    if (!query) return { ok: false, output: '缺少 query 参数' };
    const kb = getKb();
    if (!kb || !kb.list().length) {
      return { ok: false, output: '知识库为空：请先到「设置 → 知识库」导入文本文档' };
    }
    const k = Math.min(Math.max(Number(args.topK) || 5, 1), 10);
    const hits = kb.search(query, k);
    if (!hits.length) return { ok: true, output: `知识库中未找到与「${query}」相关的内容` };
    const lines = hits.map((h, i) =>
      `[${i + 1}] ${h.docName}（片段 #${h.offset}，得分 ${h.score.toFixed(2)}）\n${h.text.slice(0, 500)}${h.text.length > 500 ? '…' : ''}`,
    );
    return { ok: true, output: `共 ${hits.length} 条命中：\n\n${lines.join('\n\n')}` };
  },
};
