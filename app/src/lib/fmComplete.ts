// v0.10.28：用长期保留的引擎 JSON sidecar（<stem>.json，OXR 结构）补全文献 md 的 YAML front matter。
// 移植自 Rust 端 oxr_front_matter_and_clean 的提取逻辑（src-tauri/src/engine.rs），
// 但只做「增量补全」：保留已有字段与正文，只填入缺失的 title / authors / arxiv，不动正文。

export interface FmFields {
  title?: string;
  authors?: string[];
  arxiv?: string;
}

type Json = Record<string, unknown>;

const ptr = (o: unknown, path: string): unknown => {
  let cur = o;
  for (const k of path.split("/").filter(Boolean)) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Json)[k];
  }
  return cur;
};
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const blocksOf = (page: unknown): Json[] => {
  const b = ptr(page, "/blocks");
  return Array.isArray(b) ? (b as Json[]) : [];
};

/** arXiv 标识符手工扫描（不用正则依赖）：大小写不敏感找 "arxiv"，随后取标识符本体 */
function extractArxiv(s: string): string | null {
  const rel = s.toUpperCase().indexOf("ARXIV");
  if (rel < 0) return null;
  const tail = s.slice(rel + "arxiv".length).replace(/^[:\s]+/, "");
  const id = tail
    .split(/\s/)[0]
    .replace(/^[[\],;]+|[\],;]+$/g, "");
  return id && id.length >= 5 && /\d/.test(id) ? id : null;
}

/** 作者分列：去掉 ☐（ORCID 占位符），按逗号与「 and 」（大小写不敏感）拆开 */
function splitAuthors(line: string): string[] {
  const cleaned = line.replace(/☐/g, "");
  return cleaned
    .split(",")
    .flatMap((part) => part.split(/\s+and\s+/i))
    .map((a) => a.trim().replace(/\.$/, "").trim())
    .filter(Boolean);
}

/** 从 OXR JSON（/data/result/outputs/json/pages）提取 front matter 字段；结构不符返回 null */
export function extractFmFromOxrJson(jsonText: string): FmFields | null {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return null;
  }
  const pages = ptr(data, "/data/result/outputs/json/pages");
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const first = pages[0];
  const blocks0 = blocksOf(first);
  if (blocks0.length === 0) return null;

  // 1. title：第 1 页首个 title_level==1 的 title 块；其后的首个 text 块即作者行（排除摘要开头）
  let title: string | null = null;
  let authorsLine: string | null = null;
  for (const b of blocks0) {
    const t = str(ptr(b, "/type")) ?? "";
    const c = (str(ptr(b, "/content")) ?? "").trim();
    if (!c) continue;
    if (t === "title" && num(ptr(b, "/title_level")) === 1 && title === null) {
      title = c;
      continue;
    }
    if (title !== null && authorsLine === null && t === "text" && !c.toUpperCase().startsWith("ABSTRACT") && !c.startsWith("摘要")) {
      authorsLine = c;
      break;
    }
  }

  // 2. arXiv 号：竖排 sider 块优先，全文前两页文本块兜底
  const allBlocks = (pages as unknown[]).flatMap((p) => blocksOf(p));
  const sider = allBlocks.find((b) => str(ptr(b, "/type")) === "sider" && (str(ptr(b, "/content")) ?? "").trim());
  let arxiv = sider ? extractArxiv((str(ptr(sider, "/content")) ?? "").trim()) : null;
  if (!arxiv) {
    for (const p of pages.slice(0, 2) as unknown[]) {
      for (const b of blocksOf(p)) {
        const c = str(ptr(b, "/content"));
        if (!c) continue;
        const a = extractArxiv(c);
        if (a) {
          arxiv = a;
          break;
        }
      }
      if (arxiv) break;
    }
  }

  const out: FmFields = {};
  if (title) out.title = title;
  if (authorsLine) {
    const authors = splitAuthors(authorsLine);
    if (authors.length) out.authors = authors;
  }
  if (arxiv) out.arxiv = arxiv;
  return Object.keys(out).length ? out : null;
}

// ---------- YAML front matter 的极简读写（只认标量与 `- item` 列表） ----------

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** 解析 md 文首 front matter，返回字段表（authors 等列表合成数组）与正文 */
export function parseMdFm(md: string): { fields: Record<string, string | string[]>; body: string; hasFm: boolean } {
  const fm = md.match(FM_RE);
  if (!fm) return { fields: {}, body: md, hasFm: false };
  const fields: Record<string, string | string[]> = {};
  let lastKey: string | null = null;
  for (const line of fm[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s*["']?(.*?)["']?\s*$/);
    if (item && lastKey) {
      const cur = fields[lastKey];
      if (Array.isArray(cur)) cur.push(item[1]);
      else fields[lastKey] = [item[1]];
      continue;
    }
    const m = line.match(/^([A-Za-z_一-龥][\w一-龥-]*)\s*:\s*(.*)$/);
    if (!m) {
      lastKey = null;
      continue;
    }
    lastKey = m[1];
    const v = m[2].trim().replace(/^["'](.*)["']$/, "$1");
    fields[m[1]] = v;
  }
  return { fields, body: md.slice(fm[0].length), hasFm: true };
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** 用已有 fm 行 + 新字段重组成 front matter 文本（新字段追加在尾部，保留原行与顺序） */
function buildFm(existingLines: string[], add: FmFields): string {
  const lines = [...existingLines];
  if (add.title !== undefined) lines.push(`title: "${esc(add.title)}"`);
  if (add.authors !== undefined) {
    lines.push("authors:");
    for (const a of add.authors) lines.push(`  - "${esc(a)}"`);
  }
  if (add.arxiv !== undefined) lines.push(`arxiv: "${esc(add.arxiv)}"`);
  return `---\n${lines.join("\n")}\n---\n\n`;
}

/** 增量补全：已有字段不覆盖（title 非空不补、authors 非空不补、arxiv 非空不补） */
export function completeFrontMatter(md: string, jsonText: string): { text: string; added: string[] } | null {
  const ext = extractFmFromOxrJson(jsonText);
  if (!ext) return null;
  const { fields, body, hasFm } = parseMdFm(md);
  const fmMatch = md.match(FM_RE);
  const existingLines = hasFm && fmMatch ? fmMatch[1].split(/\r?\n/) : [];

  const add: FmFields = {};
  const added: string[] = [];
  const has = (v: unknown) => v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0);
  if (!has(fields.title) && ext.title) {
    add.title = ext.title;
    added.push("title");
  }
  if (!has(fields.authors) && ext.authors) {
    add.authors = ext.authors;
    added.push("authors");
  }
  if (!has(fields.arxiv) && ext.arxiv) {
    add.arxiv = ext.arxiv;
    added.push("arxiv");
  }
  if (!added.length) return { text: md, added: [] };
  return { text: buildFm(existingLines, add) + body, added };
}
