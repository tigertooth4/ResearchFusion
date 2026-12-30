// Markdown 语义选区：正文只取可见文字，公式作为原子；跨渲染器（桌面 / iOS WebView）共用。
//
// 原始 offset 基于「正文可见文字 + 每个 .katex 一个 U+FFFC」的稳定串，和 DOM 节点顺序
// 对齐——不能用 KaTeX 的 range.toString() 当正文（它会按视觉顺序吐出分子分母）。

import { MathMLToLaTeX } from "mathml-to-latex";

export interface MdFormula {
  tex: string;
  display: boolean;
}

export interface FormulaLocator {
  /** 文档中第几个 .katex（只计正文根里的）。 */
  formula: number;
  /** .katex-html 的规范化可见文字里，半开区间 [start, end)。 */
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

export interface HighlightLocator {
  version: 1;
  start: number;
  end: number;
  textHash: string;
  /** 选区两端都在同一个公式内时，存语义子式的可见文字定位。 */
  formula?: FormulaLocator;
}

export interface MdSelection {
  text: string;
  start: number;
  end: number;
  textHash: string;
  formulas: MdFormula[];
  locator: HighlightLocator;
}

const ATOM = "\uFFFC";
const INVISIBLE_RE = /[\s\u200b-\u200d\u2060-\u2064\ufeff]/u;

function normMath(s: string): string {
  let out = "";
  for (const ch of s) if (!INVISIBLE_RE.test(ch)) out += ch;
  return out;
}

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function mdTextHash(text: string): string {
  return fnv1a(normMath(text));
}

interface TextItem {
  kind: "text";
  node: Text;
  start: number;
  end: number;
}
interface MathItem {
  kind: "math";
  el: HTMLElement;
  start: number;
  end: number;
  tex: string;
  display: boolean;
}
type MdItem = TextItem | MathItem;

interface MdTextIndex {
  raw: string;
  items: MdItem[];
  formulas: MathItem[];
}

/** 阅读器 root 可能同时装了很多页；只取每页正文，不把页眉页脚/翻牌背面算进来。 */
function contentScopes(root: HTMLElement): HTMLElement[] {
  if (root.matches(".paper-page-body")) return [root];
  const bodies = Array.from(root.querySelectorAll<HTMLElement>(".paper-page-body"));
  if (bodies.length) return bodies;
  if (root.classList.contains("md-preview") || root.classList.contains("notion-page-body")) return [root];
  return [root];
}

const SKIP_SELECTOR =
  "script,style,noscript,template,textarea,button,input,select,svg,canvas,.paper-page-foot,.paper-flip-back,.note-card-rail,.note-split,.rf-hl-overlay";

function texOfKatex(el: HTMLElement): string {
  return (
    el.querySelector('annotation[encoding="application/x-tex"]')?.textContent ??
    el.getAttribute("data-tex") ??
    ""
  ).trim();
}

function isDisplayKatex(el: HTMLElement): boolean {
  return !!el.closest(".katex-display");
}

export function buildMdTextIndex(root: HTMLElement): MdTextIndex {
  const items: MdItem[] = [];
  let raw = "";
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      const value = text.data;
      if (!value) return;
      const start = raw.length;
      raw += value;
      items.push({ kind: "text", node: text, start, end: raw.length });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.matches(".katex")) {
      const tex = texOfKatex(el);
      if (!tex) return;
      const display = isDisplayKatex(el);
      const start = raw.length;
      raw += ATOM;
      items.push({ kind: "math", el, start, end: raw.length, tex, display });
      return;
    }
    if (el.matches(SKIP_SELECTOR)) return;
    for (const child of Array.from(el.childNodes)) visit(child);
  };
  for (const scope of contentScopes(root)) visit(scope);
  if (raw.startsWith("\n\n")) raw = raw.slice(2);
  return { raw, items, formulas: items.filter((i): i is MathItem => i.kind === "math") };
}

function closestKatex(node: Node): HTMLElement | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return (el?.closest(".katex") as HTMLElement | null) ?? null;
}

/** 把一个 DOM boundary point 映射到索引 raw offset。 */
function boundaryOffset(index: MdTextIndex, container: Node, offset: number, side: "start" | "end"): number {
  const katex = closestKatex(container);
  if (katex) {
    const m = index.formulas.find((f) => f.el === katex);
    if (m) return side === "start" ? m.start : m.end;
  }
  if (container.nodeType === Node.TEXT_NODE) {
    const it = index.items.find((i) => i.kind === "text" && i.node === container) as TextItem | undefined;
    if (it) return it.start + Math.max(0, Math.min(offset, it.end - it.start));
  }
  // 边界可能落在元素（例如块级 triple-click 或空行）；用 DOM Range 比较找相邻原子。
  const at = document.createRange();
  try {
    at.setStart(container, offset);
    at.collapse(true);
  } catch {
    return side === "start" ? 0 : index.raw.length;
  }
  let prevEnd = 0;
  for (const it of index.items) {
    const itemRange = document.createRange();
    itemRange.selectNodeContents(it.kind === "text" ? it.node : it.el);
    const cmpStart = at.compareBoundaryPoints(Range.START_TO_START, itemRange);
    if (cmpStart <= 0) return it.start;
    const cmpEnd = at.compareBoundaryPoints(Range.END_TO_END, itemRange);
    if (cmpEnd <= 0) return it.end;
    prevEnd = it.end;
  }
  return Math.max(prevEnd, index.raw.length);
}

/** 按 raw offset 造一个可跨元素/公式的 Range；起点/终点落在公式里时包含整条公式。 */
export function rangeFromOffsets(root: HTMLElement, start: number, end: number): Range | null {
  const idx = buildMdTextIndex(root);
  const s = Math.max(0, Math.min(idx.raw.length, start));
  const e = Math.max(0, Math.min(idx.raw.length, end));
  if (e <= s) return null;
  const range = document.createRange();
  let haveStart = false;
  let haveEnd = false;
  for (const it of idx.items) {
    if (!haveStart && s < it.end && s >= it.start) {
      if (it.kind === "text") range.setStart(it.node, s - it.start);
      else range.setStartBefore(it.el);
      haveStart = true;
    }
    if (e > it.start && e <= it.end) {
      if (it.kind === "text") range.setEnd(it.node, e - it.start);
      else range.setEndAfter(it.el);
      haveEnd = true;
      break;
    }
  }
  if (!haveStart || !haveEnd) return null;
  return range;
}

/** 生成 .katex-html 的规范化文字索引（跳过零宽/空白；给语义子式定位用）。 */
interface NormChar {
  node: Text;
  offset: number;
  length: number;
}

function visibleIndex(katex: HTMLElement): { norm: string; chars: NormChar[]; raw: string } {
  const html = katex.querySelector(".katex-html") ?? katex;
  const texts: Text[] = [];
  const walker = document.createTreeWalker(html, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = walker.nextNode())) texts.push(n as Text);
  let norm = "";
  let raw = "";
  const chars: NormChar[] = [];
  for (const t of texts) {
    raw += t.data;
    let off = 0;
    for (const ch of Array.from(t.data)) {
      if (!INVISIBLE_RE.test(ch)) {
        chars.push({ node: t, offset: off, length: ch.length });
        norm += ch;
      }
      off += ch.length;
    }
  }
  return { norm, chars, raw };
}

function normFromLocalBoundary(texts: Text[], container: Node, offset: number): number {
  // 局部（.katex-html）再建索引：范围边界必定在公式内部或紧邻 html。
  if (container.nodeType === Node.TEXT_NODE) {
    const t = container as Text;
    let acc = 0;
    let found = false;
    for (const node of texts) {
      if (node === t) {
        const data = node.data;
        for (let i = 0; i < Math.min(offset, data.length); i++) {
          const ch = data[i];
          if (!INVISIBLE_RE.test(ch)) acc++;
        }
        found = true;
        break;
      }
      for (const ch of Array.from(node.data)) if (!INVISIBLE_RE.test(ch)) acc++;
    }
    if (found) return acc;
  }
  return 0;
}

function subtreeCandidates(katex: HTMLElement): Array<{ el: Element; depth: number; norm: string }> {
  const math = katex.querySelector("math");
  if (!math) return [];
  const out: Array<{ el: Element; depth: number; norm: string }> = [];
  const visit = (el: Element, depth: number) => {
    if (el.localName === "annotation") return;
    if (el.localName !== "semantics") {
      out.push({ el, depth, norm: normMath(el.textContent ?? "") });
    }
    for (const c of Array.from(el.children)) visit(c, depth + 1);
  };
  visit(math, 0);
  return out;
}

export function findMathSubtree(katex: HTMLElement, selectedNorm: string): { tex: string } | null {
  if (!selectedNorm) return null;
  const cands = subtreeCandidates(katex)
    .filter((c) => c.norm === selectedNorm)
    .sort((a, b) => b.depth - a.depth || a.el.outerHTML.length - b.el.outerHTML.length);
  for (const cand of cands) {
    try {
      // MathMLToLaTeX 需要 <math> 根；直接传 mrow 会得到空串（已在浏览器实测）。
      const xml =
        '<math xmlns="http://www.w3.org/1998/Math/MathML">' +
        new XMLSerializer().serializeToString(cand.el) +
        "</math>";
      const tex = MathMLToLaTeX.convert(xml)?.trim();
      if (tex) return { tex };
    } catch {
      // 试下一个；最后回退整条公式
    }
  }
  return null;
}

export function localBoundaryFromPoint(katex: HTMLElement, node: Node, offset: number): number | null {
  const html = katex.querySelector(".katex-html") as HTMLElement | null;
  if (!html) return null;
  const texts: Text[] = [];
  const walker = document.createTreeWalker(html, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = walker.nextNode())) texts.push(n as Text);
  return normFromLocalBoundary(texts, node, offset);
}

/**
 * 把当前 DOM 选区转成语义选区。范围不能跨出 root、不能落在 UI 控件上。
 * 选区边界在同一公式内时，把 MathML 中最小的完整语义子树改成 LaTeX；
 * 其余情况公式一律取完整 annotation。
 */
export function readMdSelection(root: HTMLElement, range: Range): MdSelection | null {
  const idx = buildMdTextIndex(root);
  const start = boundaryOffset(idx, range.startContainer, range.startOffset, "start");
  const end = boundaryOffset(idx, range.endContainer, range.endOffset, "end");
  if (end <= start) return null;

  let partial: FormulaLocator | undefined;
  const sk = closestKatex(range.startContainer);
  const ek = closestKatex(range.endContainer);
  if (sk && sk === ek) {
    const fi = idx.formulas.findIndex((f) => f.el === sk);
    const selNorm = normMath((sk.querySelector(".katex-html") ? range.toString() : range.toString()));
    if (fi >= 0 && selNorm) {
      const cand = findMathSubtree(sk, selNorm);
      const ls = localBoundaryFromPoint(sk, range.startContainer, range.startOffset);
      const le = localBoundaryFromPoint(sk, range.endContainer, range.endOffset);
      const mi = idx.formulas[fi];
      if (cand && ls !== null && le !== null && le > ls) {
        partial = { formula: fi, start: ls, end: le, tex: cand.tex, display: mi.display };
      }
    }
  }

  let text = "";
  const formulas: MdFormula[] = [];
  for (const it of idx.items) {
    if (it.end <= start) continue;
    if (it.start >= end) break;
    if (it.kind === "text") {
      text += it.node.data.slice(Math.max(0, start - it.start), Math.min(it.end, end) - it.start);
    } else {
      const usePartial = partial && it.start === start && it.end === end;
      const tex = usePartial ? partial!.tex : it.tex;
      const display = it.display;
      formulas.push({ tex, display });
      text += display ? `\n$$\n${tex}\n$$\n` : `$${tex}$`;
    }
  }
  const quote = text.replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").trim();
  if (!quote) return null;
  // locator 的 hash 必须基于 DOM 可见文本（公式在 raw 里只是原子占位，不含 TeX）。
  const textHash = mdTextHash(idx.raw.slice(start, end).replace(/\uFFFC/g, ""));
  const locator: HighlightLocator = { version: 1, start, end, textHash };
  if (partial) locator.formula = partial;
  return { text: quote, start, end, textHash, formulas, locator };
}

/** 把已持久化的 raw locator 还原成 Range；textHash 不符则返回 null（旧高亮走 fallback）。 */
export function rangeFromLocator(root: HTMLElement, locator: HighlightLocator): Range | null {
  const idx = buildMdTextIndex(root);
  if (locator.start < 0 || locator.end > idx.raw.length || locator.end <= locator.start) return null;
  const rawSel = idx.raw.slice(locator.start, locator.end);
  const normalized = rawSel.replace(/\uFFFC/g, "");
  if (mdTextHash(normalized) !== locator.textHash) return null;

  const fi = locator.formula;
  if (fi) {
    const katex = idx.formulas[fi.formula];
    if (!katex) return null;
    const html = katex.el.querySelector(".katex-html") as HTMLElement | null;
    if (!html) return null;
    const vi = visibleIndex(katex.el);
    if (fi.start < 0 || fi.end > vi.chars.length || fi.end <= fi.start) return null;
    const a = vi.chars[fi.start];
    const b = vi.chars[fi.end - 1];
    try {
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset + b.length);
      return r;
    } catch {
      return null;
    }
  }
  return rangeFromOffsets(root, locator.start, locator.end);
}

/** 生成适合 AI prompt 的公式片段（Markdown/LaTeX 源）。 */
export function formatSelectionForAi(sel: Pick<MdSelection, "text">): string {
  return sel.text;
}
