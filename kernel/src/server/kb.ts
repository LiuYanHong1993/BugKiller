// 知识库（RAG）：本地文本文档分块索引 + BM25 关键词检索（零依赖）
// 支持 .txt/.md/.json/.csv/.log/.ts/.js/.mjs/.py 等文本文件；PDF 请先转出文本
// 索引落盘 data/kb/docs/<docId>.json；分块 ~800 字符，重叠 ~120
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { resolve, join, basename, extname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export interface KbChunk {
  id: string;
  text: string;
  offset: number; // 字符偏移
}

export interface KbDoc {
  id: string;
  name: string;
  path: string; // 原始路径（绝对）
  size: number;
  chunks: KbChunk[];
  indexedAt: string;
}

const CHUNK_SIZE = 800;
const CHUNK_OVERLAP = 120;

function chunkText(text: string): Array<{ text: string; offset: number }> {
  const out: Array<{ text: string; offset: number }> = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK_SIZE, text.length);
    if (end < text.length) {
      // 尽量在换行/句号处断开
      const cut = text.lastIndexOf('\n', end);
      if (cut > i + CHUNK_SIZE * 0.5) end = cut + 1;
    }
    out.push({ text: text.slice(i, end), offset: i });
    if (end >= text.length) break;
    i = end - CHUNK_OVERLAP;
  }
  return out;
}

/** 分词：CJK 单字 + 二元组，拉丁词原样小写 */
export function tokenize(s: string): string[] {
  const out: string[] = [];
  const latin = s.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
  out.push(...latin);
  const cjk = s.match(/[\u4e00-\u9fff]/g) ?? [];
  for (let i = 0; i < cjk.length; i++) {
    out.push(cjk[i]!);
    if (i + 1 < cjk.length) out.push(cjk[i] + cjk[i + 1]);
  }
  return out;
}

const TEXT_EXT = new Set(['.txt', '.md', '.json', '.csv', '.log', '.ts', '.js', '.mjs', '.cjs', '.py', '.html', '.css', '.yml', '.yaml', '.xml', '.ini', '.toml', '.sql']);

export class KnowledgeBase {
  private docs = new Map<string, KbDoc>();
  private dir: string;
  private df = new Map<string, number>(); // 词 -> 出现文档数（BM25 IDF）
  private tfCache = new Map<string, Map<string, number>>(); // docId -> 词频

  constructor(workspaceRoot: string) {
    this.dir = resolve(workspaceRoot, 'data', 'kb', 'docs');
    mkdirSync(this.dir, { recursive: true });
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const doc = JSON.parse(readFileSync(join(this.dir, f), 'utf8')) as KbDoc;
        this.docs.set(doc.id, doc);
      } catch { /* 跳过损坏索引 */ }
    }
    this.rebuildStats();
  }

  private rebuildStats(): void {
    this.df = new Map();
    this.tfCache = new Map();
    for (const doc of this.docs.values()) {
      const tf = new Map<string, number>();
      for (const ch of doc.chunks) for (const t of tokenize(ch.text)) tf.set(t, (tf.get(t) ?? 0) + 1);
      this.tfCache.set(doc.id, tf);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
  }

  private persist(doc: KbDoc): void {
    writeFileSync(join(this.dir, `${doc.id}.json`), JSON.stringify(doc), 'utf8');
  }

  list(): Array<Omit<KbDoc, 'chunks'> & { chunkCount: number }> {
    return [...this.docs.values()].map(({ chunks, ...rest }) => ({ ...rest, chunkCount: chunks.length }));
  }

  get(id: string): KbDoc | null {
    return this.docs.get(id) ?? null;
  }

  /** 导入文本文件（绝对路径或工作区相对） */
  ingestFile(absPath: string, displayName?: string): KbDoc {
    const ext = extname(absPath).toLowerCase();
    if (!TEXT_EXT.has(ext)) throw new Error(`暂不支持该类型（${ext || '无扩展名'}）：请使用文本文件，PDF 请先转出文本`);
    const st = statSync(absPath);
    if (st.size > 8 * 1024 * 1024) throw new Error('文件超过 8MB 上限，请拆分后导入');
    const text = readFileSync(absPath, 'utf8');
    if (!text.trim()) throw new Error('文件为空');
    // 同路径覆盖旧索引（增量语义）
    for (const [id, d] of this.docs) {
      if (d.path === absPath) { this.docs.delete(id); try { rmSync(join(this.dir, `${id}.json`)); } catch {} }
    }
    const id = `kb-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const doc: KbDoc = {
      id,
      name: displayName || basename(absPath),
      path: absPath,
      size: st.size,
      chunks: chunkText(text).map((c, i) => ({ id: `${id}-${i}`, text: c.text, offset: c.offset })),
      indexedAt: new Date().toISOString(),
    };
    this.docs.set(id, doc);
    this.persist(doc);
    this.rebuildStats();
    return doc;
  }

  remove(id: string): boolean {
    const d = this.docs.get(id);
    if (!d) return false;
    this.docs.delete(id);
    this.tfCache.delete(id);
    try { rmSync(join(this.dir, `${id}.json`)); } catch {}
    this.rebuildStats();
    return true;
  }

  /** BM25 检索：返回 top-k 片段（k 默认 5） */
  search(query: string, k = 5): Array<{ docId: string; docName: string; chunkId: string; score: number; text: string; offset: number }> {
    const qTerms = [...new Set(tokenize(query))];
    if (!qTerms.length || !this.docs.size) return [];
    // 高频词过滤：出现在 >60% 文档里的单字（如 的/不/词）视作停用词——除非它是唯一线索
    const N0 = this.docs.size;
    qTerms.sort((a, b) => (this.df.get(a) ?? 0) - (this.df.get(b) ?? 0));
    const informative = qTerms.filter((t) => (this.df.get(t) ?? 0) / N0 <= 0.6);
    const useTerms = informative.length ? informative : qTerms.slice(0, 1);
    const N = this.docs.size;
    const avgLen = [...this.docs.values()].reduce((a, d) => a + d.chunks.reduce((x, c) => x + c.text.length, 0), 0) / N || 1;
    const k1 = 1.5, b = 0.75;
    const results: Array<{ docId: string; docName: string; chunkId: string; score: number; text: string; offset: number }> = [];
    for (const doc of this.docs.values()) {
      const tf = this.tfCache.get(doc.id)!;
      const docLen = doc.chunks.reduce((a, c) => a + c.text.length, 0) || 1;
      // 按块累加得分（词在哪个块命中就记到哪个块）
      const chunkScore = new Map<string, number>();
      for (const term of useTerms) {
        const df = this.df.get(term) ?? 0;
        if (!df) continue;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        for (const ch of doc.chunks) {
          const f = this.countIn(ch.text, term);
          if (!f) continue;
          const score = idf * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * docLen) / avgLen));
          chunkScore.set(ch.id, (chunkScore.get(ch.id) ?? 0) + score);
        }
      }
      for (const [cid, score] of chunkScore) {
        const ch = doc.chunks.find((c) => c.id === cid)!;
        results.push({ docId: doc.id, docName: doc.name, chunkId: cid, score, text: ch.text, offset: ch.offset });
      }
    }
    return results.sort((x, y) => y.score - x.score).slice(0, k);
  }

  private countIn(text: string, term: string): number {
    if (!term) return 0;
    let n = 0, i = 0;
    while ((i = text.indexOf(term, i)) !== -1) { n++; i += term.length; }
    return n;
  }
}

// ---- 单例（kb_search 工具经此访问；http.ts 启动时注入） ----
let instance: KnowledgeBase | null = null;
export function setKb(kb: KnowledgeBase): void { instance = kb; }
export function getKb(): KnowledgeBase | null { return instance; }
