// v0.12.5：Annotation Fusion——把 Zotero 拉来的 annotations.md 与 AI 批注源
// ai-notes.md 里的高亮引文，匹配进 PDF 转换得到的主文稿 Markdown，阅读/预览时按
// Zotero 标注颜色（AI 批注用固定紫色）染色。
//
// 设计要点（用户定案 2026-12-16）：
// - annotations.md 是【数据源】，永远只作附加文件，不进 facet（bundleModel 同步排除）；
// - Fusion 产物是主文稿旁边的隐藏级 sidecar `<stem>.rfhl.json`（引文+颜色+匹配状态），
//   不污染 md 源文件——PDF 重转换后重跑一次 Fusion 即恢复高亮；
// - 渲染管线在 hydrateImages 之后对预览 DOM 做引文再匹配并包 <mark class="rf-hl">；
// - 匹配按「去全部空白后的子串」做——PDF 文本层与转换 md 的换行/折行差异由此吸收；
// - 颜色只来自 annotations.md 的 Emoji 圆点（render_annotations 的编码，见 Rust main.rs）。

import { projList, projRead, projWrite } from "./bridge";
import { mainMdItem } from "./bundleModel";
import { DEFAULT_HIGHLIGHT_COLOR } from "./highlightColors";
import type { FsItem } from "./types";
import type { HighlightLocator } from "./mdSelection";

export interface FusionQuote {
  /** 高亮引文（已去截断省略号） */
  quote: string;
  /** Zotero 标注颜色（#rrggbb） */
  color: string;
  /** 标注类型（高亮/下划线/文本框） */
  type: string;
  /** Fusion 时是否已在文稿中匹配到（sidecar 内记录） */
  ok?: boolean;
  /** 新式选区定位：正文可见偏移 + 语义公式子串；旧 Zotero 引文没有该字段。 */
  locator?: HighlightLocator;
  /** 来源是源码模式选区：允许高亮出现在 pre/code 内，短引文也按原文匹配。 */
  code?: boolean;
  /** 批注线程 id。正文只保留引用/锚点，讨论内容全部在同一个可同步 sidecar 中。 */
  id?: string;
  /** v0.14.0：块锚点（例如 `page:3` / `thm:main`），用于跨改写保留定位语义。 */
  anchor?: string;
  /** 批注讨论区。旧版高亮没有该字段，第一次回复/标记时懒创建。 */
  thread?: AnnotationThread;
}

export type AnnotationStatus = "open" | "resolved";

export interface AnnotationComment {
  id: string;
  text: string;
  createdAt: string;
  author?: "me" | "ai";
}

export interface AnnotationThread {
  status: AnnotationStatus;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  comments: AnnotationComment[];
}

export interface FusionReport {
  /** 参与融合的文献目录数 */
  bundles: number;
  /** 标注总条数 */
  quotes: number;
  /** 匹配成功条数 */
  matched: number;
  /** 未匹配条数 */
  unmatched: number;
  /** 写出的 sidecar 对应的主文稿 rel 列表 */
  written: string[];
}

/** Zotero 颜色圆点 → 色值（与 Rust color_dot 的默认值表一致） */
const DOT_HEX: Record<string, string> = {
  "🟡": "#ffd400",
  "🔴": "#ff5252",
  "🟢": "#5fb236",
  "🔵": "#2ea8e5",
  "🟣": "#e56eee",
  "🟠": "#f19837",
  "⚪": "#a6a6a6",
};

/** 参与染色的标注类型（删除线/截图/笔记/墨迹不进正文高亮） */
const FUSE_TYPES = new Set(["高亮", "下划线", "文本框"]);

/** AI 批注（「保存到笔记 → 文档 AI 批注」）在 Fusion 里的独立高亮色。 */
export const AI_NOTE_COLOR = "#7c6ff0";

// u 标志必须带：颜色 Emoji 是代理对，不带 u 字符类只吃掉半个码元，类型分组会被污染。
// 类型标签可选：v0.12.5 之前拉取的 annotations.md 写作「- 🟡 ：「引文」」（无类型词），
// 现在写作「- 🟡 高亮：「引文」」——两种都要认，空类型按高亮处理。
const ANN_RE = /^\s*[-*]\s*([🟡🔴🟢🔵🟣🟠⚪])\s*([^：:\n「]{0,20}?)[：:]\s*「([\s\S]*?)」/gmu;

/** 解析 annotations.md → 高亮引文列表（颜色 / 类型 / 引文） */
export function parseAnnotations(text: string): FusionQuote[] {
  const out: FusionQuote[] = [];
  const seen = new Set<string>();
  ANN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANN_RE.exec(text))) {
    // 旧格式没有类型词（只有颜色圆点），按高亮处理；新格式的类型词不在染色范围则跳过
    const type = m[2].trim() || "高亮";
    if (!FUSE_TYPES.has(type)) continue;
    // render_annotations 超过 200 字截断并以 … 收尾——剥掉省略号，按前缀匹配即可命中全文
    let quote = m[3].replace(/\s+/gu, " ").trim();
    if (quote.endsWith("…")) quote = quote.slice(0, -1).trimEnd();
    if (quote.length < 4) continue;
    const key = `${quote}${m[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ quote, color: DOT_HEX[m[1]] ?? "#a6a6a6", type });
  }
  return out;
}

/**
 * 解析 `ai-notes.md`（`chat_append_doc_note_work` 写入的文档 AI 批注源）。
 * 每条批注的选区以紧跟着「来源：…」的连续 Markdown 引用行保存；只读取选区引文，
 * 不把回答正文里的引用块误当成新的 Fusion 引文。没有选区的动作（如润色）不产生
 * Fusion 高亮。
 */
export function parseAiNotes(text: string): FusionQuote[] {
  const out: FusionQuote[] = [];
  const seen = new Set<string>();
  let block: string[] | null = null;
  const flush = () => {
    if (!block) return;
    const sourceAt = block.findIndex((line) => /^来源[:：]/.test(line));
    if (sourceAt < 0) return;
    const quoteLines: string[] = [];
    let started = false;
    for (let i = sourceAt + 1; i < block.length; i++) {
      const line = block[i];
      if (/^>\s?/.test(line)) {
        started = true;
        quoteLines.push(line.replace(/^>\s?/, ""));
      } else if (started || line.startsWith("**提问**")) {
        break;
      }
    }
    const quote = quoteLines.join("\n").replace(/\s+/gu, " ").trim();
    if (quote.length < 4) return;
    const key = quote.replace(/\s+/gu, "");
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ quote, color: AI_NOTE_COLOR, type: "AI批注" });
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      flush();
      block = [];
    } else if (block) {
      block.push(line);
    }
  }
  flush();
  return out;
}

/** 匹配归一化：去掉全部空白（吸收 PDF↔md 的换行/折行差异） */
export const normOf = (s: string): string => s.replace(/\s+/gu, "");

/** quote 在 docText 中的命中次数（封顶 8 处，防退化） */
export function countMatches(docText: string, quote: string): number {
  const d = normOf(docText);
  const q = normOf(quote);
  if (q.length < 4) return 0;
  let c = 0;
  let from = 0;
  while (c < 8) {
    const i = d.indexOf(q, from);
    if (i < 0) break;
    c++;
    from = i + q.length;
  }
  return c;
}

/** 主文稿 rel → 高亮 sidecar rel（同目录同名 .rfhl.json；点文件不进文件树展示） */
export function hlSidecarRel(mdRel: string): string {
  return mdRel.replace(/\.md$/i, ".rfhl.json");
}

let annotationSeq = 0;

/** sidecar 里的线程 id（不进入正文；即使文本被改写，引用仍可凭原引用/锚点找回）。 */
export function newAnnotationId(prefix = "ann"): string {
  annotationSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${annotationSeq.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 兼容旧版高亮（只有 quote/color）：首次参与讨论时懒创建线程。 */
export function ensureAnnotationThread(a: FusionQuote): FusionQuote {
  const now = new Date().toISOString();
  if (!a.id) a.id = newAnnotationId();
  if (!a.thread) {
    a.thread = { status: "open", createdAt: now, updatedAt: now, comments: [] };
  } else if (!Array.isArray(a.thread.comments)) {
    a.thread.comments = [];
  }
  return a;
}

/** 是否指向同一条批注（优先 locator；旧版 quote 型按去空白引文比较）。 */
export function sameAnnotation(
  a: FusionQuote,
  b: Pick<FusionQuote, "quote" | "locator" | "code">,
): boolean {
  if (a.locator && b.locator) {
    return a.locator.start === b.locator.start && a.locator.end === b.locator.end && a.locator.textHash === b.locator.textHash;
  }
  return normOf(a.quote) === normOf(b.quote) && !!a.code === !!b.code;
}

/** 全项目 Fusion：扫含 annotations.md / ai-notes.md 的目录，匹配进主文稿并写 sidecar */
export async function runProjectFusion(root: string): Promise<FusionReport> {
  const tree = await projList(root, false);
  const report: FusionReport = { bundles: 0, quotes: 0, matched: 0, unmatched: 0, written: [] };
  const stack: FsItem[] = [...tree];
  const done = new Set<string>();
  while (stack.length) {
    const it = stack.pop()!;
    if (it.kind !== "dir") continue;
    if (done.has(it.rel)) continue;
    done.add(it.rel);
    stack.push(...(it.children ?? []));
    const hasAnn = (it.children ?? []).some((c) => c.kind === "file" && c.name === "annotations.md");
    const hasAi = (it.children ?? []).some((c) => c.kind === "file" && c.name === "ai-notes.md");
    if (!hasAnn && !hasAi) continue;
    const target = mainMdItem(it);
    if (!target) continue;
    let annText = "";
    let aiText = "";
    let targetText = "";
    try {
      targetText = await projRead(root, target.rel);
      if (hasAnn) annText = await projRead(root, `${it.rel}/annotations.md`);
      if (hasAi) aiText = await projRead(root, `${it.rel}/ai-notes.md`);
    } catch {
      continue; // 读取失败跳过该篇，不影响其余
    }
    const quotes = [...parseAnnotations(annText), ...parseAiNotes(aiText)];
    if (!quotes.length) continue;
    // v0.14.0：重新 Fusion 不能丢掉用户已经写下的批注线程/锚点。
    let previous: FusionQuote[] = [];
    try {
      const old = JSON.parse(await projRead(root, hlSidecarRel(target.rel))) as { highlights?: FusionQuote[] };
      if (Array.isArray(old.highlights)) previous = old.highlights;
    } catch {
      // 首次 Fusion
    }
    const highlights = quotes.map((q) => {
      const item: FusionQuote = { ...q, ok: countMatches(targetText, q.quote) > 0 };
      const old = previous.find((p) => sameAnnotation(p, q));
      if (old) {
        if (old.id) item.id = old.id;
        if (old.anchor) item.anchor = old.anchor;
        if (old.thread) item.thread = old.thread;
      }
      return item;
    });
    const sources = [
      hasAnn ? `${it.rel}/annotations.md` : "",
      hasAi ? `${it.rel}/ai-notes.md` : "",
    ].filter(Boolean);
    const sidecar = {
      version: 1,
      source: sources.join(" + "),
      fusedAt: new Date().toISOString(),
      highlights,
    };
    await projWrite(root, hlSidecarRel(target.rel), JSON.stringify(sidecar, null, 2));
    report.bundles += 1;
    report.quotes += highlights.length;
    report.matched += highlights.filter((h) => h.ok).length;
    report.unmatched += highlights.filter((h) => !h.ok).length;
    report.written.push(target.rel);
  }
  return report;
}

/** 读主文稿的高亮 sidecar（缺失/损坏返回空列表） */
export async function loadHighlights(root: string, mdRel: string): Promise<FusionQuote[]> {
  try {
    const raw = await projRead(root, hlSidecarRel(mdRel));
    const p = JSON.parse(raw) as { highlights?: FusionQuote[] };
    if (!Array.isArray(p.highlights)) return [];
    return p.highlights.filter((h) => h && typeof h.quote === "string" && h.ok !== false);
  } catch {
    return [];
  }
}

/** 读全部批注（包含 `ok:false` / 先前未匹配的旧引文）；讨论线程用它才能显示「原文已变化」。 */
export async function loadAnnotations(root: string, mdRel: string): Promise<FusionQuote[]> {
  try {
    const raw = await projRead(root, hlSidecarRel(mdRel));
    const p = JSON.parse(raw) as { highlights?: FusionQuote[] };
    if (!Array.isArray(p.highlights)) return [];
    return p.highlights.filter((h) => h && typeof h.quote === "string");
  } catch {
    return [];
  }
}

/**
 * v0.13.0 Phase 1：把阅读器选中的一段文字加进高亮 sidecar。
 * 与 Zotero 融合共用 `.rfhl.json`；去重按去空白后的引文判断，返回是否新增。
 */
export async function addHighlight(
  root: string,
  mdRel: string,
  quote: string,
  color = DEFAULT_HIGHLIGHT_COLOR,
  type = "高亮",
  locator?: HighlightLocator,
  options?: { code?: boolean; anchor?: string },
): Promise<boolean> {
  const q = quote.trim();
  const code = !!options?.code;
  if (!q || (!code && normOf(q).length < 4)) return false;
  let sidecar: { version?: number; source?: string; fusedAt?: string; highlights?: FusionQuote[] } = {};
  try {
    sidecar = JSON.parse(await projRead(root, hlSidecarRel(mdRel))) as typeof sidecar;
  } catch {
    // 首次划线：sidecar 还不存在
  }
  const list = Array.isArray(sidecar.highlights) ? sidecar.highlights : [];
  const duplicate = list.some((h) => {
    if (!h || typeof h.quote !== "string") return false;
    if (locator && h.locator) {
      return h.locator.start === locator.start && h.locator.end === locator.end && h.locator.textHash === locator.textHash;
    }
    return normOf(h.quote) === normOf(q) && !!h.code === code;
  });
  if (duplicate) {
    return false;
  }
  list.push(
    ensureAnnotationThread({
      quote: q,
      color,
      type,
      ok: true,
      ...(locator ? { locator } : {}),
      ...(code ? { code: true } : {}),
      ...(options?.anchor ? { anchor: options.anchor } : {}),
    }),
  );
  const out = {
    ...sidecar,
    version: sidecar.version ?? 1,
    source: sidecar.source ?? "selection",
    fusedAt: new Date().toISOString(),
    highlights: list,
  };
  await projWrite(root, hlSidecarRel(mdRel), JSON.stringify(out, null, 2));
  return true;
}

/** 给已有批注追加一条评论（支持新式 locator / 旧式 quote 锚点）。 */
export async function addAnnotationComment(
  root: string,
  mdRel: string,
  target: FusionQuote,
  text: string,
): Promise<FusionQuote | null> {
  const body = text.trim();
  if (!body) return null;
  let sidecar: { version?: number; source?: string; fusedAt?: string; highlights?: FusionQuote[] } = {};
  try {
    sidecar = JSON.parse(await projRead(root, hlSidecarRel(mdRel))) as typeof sidecar;
  } catch {
    return null;
  }
  const list = Array.isArray(sidecar.highlights) ? sidecar.highlights : [];
  const hit = list.find((h) => h && typeof h.quote === "string" && sameAnnotation(h, target));
  if (!hit) return null;
  ensureAnnotationThread(hit);
  const now = new Date().toISOString();
  hit.thread!.comments.push({ id: newAnnotationId("cmt"), text: body, createdAt: now, author: "me" });
  hit.thread!.updatedAt = now;
  await projWrite(root, hlSidecarRel(mdRel), JSON.stringify({ ...sidecar, fusedAt: now, highlights: list }, null, 2));
  return hit;
}

/** 解决 / 重新打开批注线程。 */
export async function setAnnotationResolved(
  root: string,
  mdRel: string,
  target: FusionQuote,
  resolved: boolean,
): Promise<FusionQuote | null> {
  let sidecar: { version?: number; source?: string; fusedAt?: string; highlights?: FusionQuote[] } = {};
  try {
    sidecar = JSON.parse(await projRead(root, hlSidecarRel(mdRel))) as typeof sidecar;
  } catch {
    return null;
  }
  const list = Array.isArray(sidecar.highlights) ? sidecar.highlights : [];
  const hit = list.find((h) => h && typeof h.quote === "string" && sameAnnotation(h, target));
  if (!hit) return null;
  ensureAnnotationThread(hit);
  const now = new Date().toISOString();
  hit.thread!.status = resolved ? "resolved" : "open";
  hit.thread!.updatedAt = now;
  if (resolved) hit.thread!.resolvedAt = now;
  else delete hit.thread!.resolvedAt;
  await projWrite(root, hlSidecarRel(mdRel), JSON.stringify({ ...sidecar, fusedAt: now, highlights: list }, null, 2));
  return hit;
}

/** 右键色板「点当前色取消高亮」：只改 sidecar，不直接改正文。 */
export async function removeHighlight(root: string, mdRel: string, quote: string): Promise<boolean> {
  const q = quote.trim();
  const key = normOf(q);
  if (!key) return false;
  let sidecar: { version?: number; source?: string; fusedAt?: string; highlights?: FusionQuote[] } = {};
  try {
    sidecar = JSON.parse(await projRead(root, hlSidecarRel(mdRel))) as typeof sidecar;
  } catch {
    return false;
  }
  const list = Array.isArray(sidecar.highlights) ? sidecar.highlights : [];
  const next = list.filter((h) => !(h && typeof h.quote === "string" && normOf(h.quote) === key));
  if (next.length === list.length) return false;
  await projWrite(root, hlSidecarRel(mdRel), JSON.stringify({ ...sidecar, fusedAt: new Date().toISOString(), highlights: next }, null, 2));
  return true;
}

/** 右键色板「换一种颜色」：按归一化引文找到高亮并即时改色。 */
export async function setHighlightColor(
  root: string,
  mdRel: string,
  quote: string,
  color: string,
): Promise<boolean> {
  const key = normOf(quote.trim());
  if (!key) return false;
  let sidecar: { version?: number; source?: string; fusedAt?: string; highlights?: FusionQuote[] } = {};
  try {
    sidecar = JSON.parse(await projRead(root, hlSidecarRel(mdRel))) as typeof sidecar;
  } catch {
    return false;
  }
  const list = Array.isArray(sidecar.highlights) ? sidecar.highlights : [];
  let changed = false;
  for (const h of list) {
    if (!h || typeof h.quote !== "string" || normOf(h.quote) !== key) continue;
    h.color = color;
    h.ok = true;
    changed = true;
  }
  if (!changed) return false;
  await projWrite(root, hlSidecarRel(mdRel), JSON.stringify({ ...sidecar, fusedAt: new Date().toISOString(), highlights: list }, null, 2));
  return true;
}

/** 移除容器中的 rf-hl mark 并还原为文本节点；换色/取消高亮后重绘前必须调用。 */
export function clearHighlights(container: HTMLElement): void {
  for (const mark of Array.from(container.querySelectorAll("mark.rf-hl"))) {
    mark.replaceWith(...Array.from(mark.childNodes));
  }
  container.normalize();
}

/**
 * 渲染后高亮注入：在容器 DOM 上按引文再匹配，包 <mark class="rf-hl">。
 * 普通引文跳过 pre/code/.katex（代码与公式不染色）；只有源码选区产生的 code 高亮
 * 才纳入代码块文本。引文跨行内元素时按文本节点切段包裹。每次渲染重新执行。
 */
export function applyHighlights(container: HTMLElement, highlights: FusionQuote[]): void {
  const items = highlights
    .filter((h) => !h.locator)
    .map((h) => ({ norm: normOf(h.quote), color: h.color || DEFAULT_HIGHLIGHT_COLOR, quote: h.quote, code: !!h.code }))
    .filter((h) => h.norm.length >= (h.code ? 1 : 4));
  if (!container.isConnected) return;
  clearHighlights(container);
  if (!items.length) return;
  // 普通引文仍跳过代码块，避免 Zotero 引文误染代码；只有源码选区产生的 code 高亮
  // 才把 pre/code 纳入文本索引，这样 `1+1` 或 fenced CAS 内的选段都可以真正显示。
  const indexText = (includeCode: boolean) => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let n: Node | null = null;
    while ((n = walker.nextNode())) {
      const p = (n as Text).parentElement;
      if (!p || p.closest(includeCode ? "script,style,.katex,textarea" : "script,style,pre,code,.katex,textarea")) continue;
      nodes.push(n as Text);
    }
    let norm = "";
    const map: { node: Text; off: number }[] = [];
    for (const node of nodes) {
      const data = node.data;
      for (let off = 0; off < data.length; off++) {
        if (/\s/.test(data[off])) continue;
        norm += data[off];
        map.push({ node, off });
      }
    }
    return { nodes, norm, map };
  };
  const base = indexText(false);
  const withCode = items.some((it) => it.code) ? indexText(true) : null;
  if (!base.norm.length && !withCode?.norm.length) return;
  // 收集命中区间（节点内 [s,e) 半开）；每条引文最多染 8 处
  const perNode = new Map<Text, { s: number; e: number; color: string; quote: string }[]>();
  const addRange = (node: Text, s: number, e: number, color: string, quote: string) => {
    if (e - s < 1) return;
    const list = perNode.get(node);
    if (list) list.push({ s, e, color, quote });
    else perNode.set(node, [{ s, e, color, quote }]);
  };
  for (const it of items) {
    const idx = it.code && withCode ? withCode : base;
    let from = 0;
    for (let k = 0; k < 8; k++) {
      const i = idx.norm.indexOf(it.norm, from);
      if (i < 0) break;
      const start = idx.map[i];
      const end = idx.map[i + it.norm.length - 1];
      if (start.node === end.node) {
        addRange(start.node, start.off, end.off + 1, it.color, it.quote);
      } else {
        // 跨文本节点：按节点切成多段，逐段染色
        let cur = start;
        let ni = idx.nodes.indexOf(cur.node);
        while (cur.node !== end.node && ni >= 0) {
          addRange(cur.node, cur.off, cur.node.data.length, it.color, it.quote);
          ni += 1;
          if (ni >= idx.nodes.length) break;
          cur = { node: idx.nodes[ni], off: 0 };
        }
        addRange(end.node, 0, end.off + 1, it.color, it.quote);
      }
      from = i + it.norm.length;
    }
  }
  // 包裹：节点内按起点升序 + 重叠裁剪（不同引文命中交叠时保留先到的），倒序 splitText 包 mark
  for (const [text, rs] of perNode) {
    rs.sort((a, b) => a.s - b.s || b.e - a.e);
    let prevEnd = 0;
    const live: { s: number; e: number; color: string; quote: string }[] = [];
    for (const r of rs) {
      const s = Math.max(r.s, prevEnd);
      if (r.e - s >= 1) live.push({ s, e: r.e, color: r.color, quote: r.quote });
      prevEnd = Math.max(prevEnd, r.e);
    }
    for (let k = live.length - 1; k >= 0; k--) {
      const r = live[k];
      const mid = text.splitText(r.s);
      mid.splitText(r.e - r.s);
      const mark = document.createElement("mark");
      mark.className = "rf-hl";
      mark.dataset.hlQuote = r.quote;
      mark.dataset.hlColor = r.color;
      // 色卡本身就是浅色高亮底；不要再用 40% 透明混色，否则白底上几乎看不见。
      // 底色是固定的浅色，所以深色主题下也显式用深墨色文字保证对比度。
      mark.style.background = r.color;
      mark.style.color = "#1c1a17";
      mid.parentNode?.replaceChild(mark, mid);
      mark.appendChild(mid);
    }
  }
}
