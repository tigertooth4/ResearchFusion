// 论文阅读模式渲染管线（resomark 风格排版的数据层）
// 两阶段：
//   A. renderPaper(md) —— 文本级：分页切分、学术区块识别、文献/引用 token、marked+KaTeX 渲染
//   B. postProcessPaper(doc) —— DOM 级：公式/图表/章节编号与标签绑定、引用回填、折叠结构、符号表快照
//
// 语法约定（与 Pandoc 交叉引用对齐）：
//  - 公式标签：$$...$$ {#eq:euler}        行内引用：@eq:euler
//  - 图表标签：![题注](x.png){#fig:loss}   行内引用：@fig:loss
//  - 章节标签：# 引言 {#sec:intro}         行内引用：@sec:intro
//  - 文献引用：[@vapnik1995] / [@a; @b]；PDF 转换管线已把裸 [n] 修复为 [@ref-n]
//  - 学术区块：::: {.theorem} ... :::（Pandoc fenced div）；同时自动识别
//    "定理 3.2." / "Theorem 3.2." / "证明" / "Proof." 开头的段落
//  - 嵌套区块：外层围栏加长（:::: {.theorem} 包 ::: {.remark}），闭合行只关长度 ≤ 它的层
//    （Pandoc 同规则，冒号 ≥3 个即可）
import { renderMdHtml, convertLatexDelims } from "./markdownRender";
import { splitFrontMatter } from "./frontMatter";
// v0.11.67：mdast 归一化层（改进方案 P0）——parse 一次成树、规则改写，替代行级状态机
import { mdastNormalizeEnabled, normalizeViaMdast } from "./mdastNormalize";
import { LruCache } from "./lru";
// v0.11.17：围栏解析（fenceKind / 开闭判定 / kind 表）唯一事实来源
import { BLOCK_KINDS, BLOCK_START_RE, ENV_PREFIX, fenceKind, colonRunAtStart, fenceOpenerString, fenceLabelText, matchBlockStart, envBlockEnd } from "./fenceParse";
import type { BlockMatch } from "./fenceParse";
export { BLOCK_KINDS } from "./fenceParse";
export type { FenceInfo, FenceLabel } from "./fenceParse";

// ---------- 公共类型 ----------

export interface RefTarget {
  no: string; // 显示编号，如 "3"、"3.2"
  anchor: string; // 跳转锚点 id
  html: string; // 悬浮预览内容（公式为 KaTeX HTML；章节为标题文本）
  page: number;
}

export interface CiteTarget {
  no: number;
  text: string; // 完整文献条目
  page: number;
}

export interface OutlineItem {
  level: number;
  text: string;
  anchor: string;
  page: number;
}

export interface PaperSymbols {
  targets: Map<string, RefTarget>; // "eq:euler" / "fig:loss" / "sec:intro" / "tbl:x"
  cites: Map<string, CiteTarget>; // 文献 key
  outline: OutlineItem[];
}

export interface PaperPage {
  no: number;
  total: number;
  html: string;
}

export interface PaperDoc {
  pages: PaperPage[];
  symbols: PaperSymbols;
  hasPages: boolean; // 原文是否带分页标记
  /** 流式渲染完成标记：缺省/undefined 视为已完成；false 表示后台仍在补齐剩余页。 */
  complete?: boolean;
}

// ---------- 区块类型（中英对照）与围栏解析：v0.11.17 起在 fenceParse.ts（上方 import） ----------

// v0.11.76：BLOCK_START_RE / BlockMatch / matchBlockStart / envBlockEnd 迁入 fenceParse.ts
// （围栏解析唯一事实来源）；paper.ts 不再保留第二份实现。

// Frontmatter 的解析、编辑与序列化统一在 frontMatter.ts；分页正文只取拆分后的 body。

/** v0.12.23：融合稿正文开头的 `# 标题` + `## 全文` 是存储包装，不是论文内容。
 *  阅读器直接去掉这一层，避免出现只有「标题 + 全文」的空白首页；正文自身
 *  （含 `::: {.title}`）与 `## 读书笔记` 原样保留。 */
export function stripFusionWrapper(body: string): string {
  const lines = body.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length || !/^#\s+\S/.test(lines[i].trim())) return body;
  let j = i + 1;
  while (j < lines.length && !lines[j].trim()) j += 1;
  if (j >= lines.length || lines[j].trim() !== "## 全文") return body;
  return lines.slice(j + 1).join("\n").replace(/^\n+/, "");
}

/** v0.12.24：SoMark 偶尔把扉页元数据当作正文写进第 1 页（`---` + title/authors + `---`），
 *  阅读器把它当正文渲染成裸 YAML。这里剔除所有「含 title/authors 等键的页内 --- 块」，
 *  只影响显示，不改盘。 */
export function stripStrayMetaBlocks(body: string): string {
  const lines = body.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim() === "---") {
      let close = -1;
      let looksMeta = false;
      const limit = Math.min(lines.length, i + 41);
      for (let j = i + 1; j < limit; j += 1) {
        const t = lines[j].trim();
        if (/^(title|authors?|year|doi|zotero_key|imported|status|type)\s*:/.test(t)) looksMeta = true;
        if (t === "---") {
          close = j;
          break;
        }
      }
      if (looksMeta && close > i) {
        i = close + 1;
        continue;
      }
    }
    out.push(lines[i]);
    i += 1;
  }
  return out.join("\n");
}

// ---------- 参考文献区解析 ----------

interface RefEntry { key: string; text: string }

/** 文献区标题判定：兼容 OCR 拆字与括注——「参 考 文 献」「[参 考 文 献]」「【参考文献】」。 */
function isReferencesHeading(line: string): boolean {
  const m = line.trim().match(/^#{1,6}\s*(.+)$/);
  if (!m) return false;
  const text = m[1].replace(/[\s\[\]【】〔〕()（）]/g, "");
  return /^(参考文献|references?|bibliography|literaturecited)$/i.test(text);
}

export function extractReferences(body: string): { body: string; entries: RefEntry[]; tail?: string } {
  const lines = body.split(/\r?\n/);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    // v0.10.95：AMS 风格刊物的文献区标题是 "LITERATURE CITED"（Ferapontov 1991 实测），
    // 不识别则 [n] 引用配不上条目、悬浮卡缺失
    // v0.12.28：中文期刊常排成「[参 考 文 献]」（字符间空格 + 方括号），需先归一化再比对
    if (isReferencesHeading(lines[i])) { start = i; break; }
  }
  if (start < 0) return { body, entries: [] };
  const head = lines.slice(0, start).join("\n");
  // v0.12.41：文献区只是在最后一个参考文献标题之后才算。融合稿会把「## 读书笔记」
  // 等独立章节追加在参考文献后面，不能整段当成条目收走（否则 rf-note 注释、
  // 引用行也会被编号渲染成参考文献 [53]…）。遇到同级或更高级标题就结束文献区，
  // 并把标题及之后的内容作为正文尾部原样保留（由 renderPaper 在参考文献后渲染）。
  const refHeadingLevel = (lines[start].trim().match(/^#{1,6}/)?.[0].length ?? 1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const hm = lines[i].trim().match(/^(#{1,6})\s+\S/);
    if (hm && hm[1].length <= refHeadingLevel) {
      end = i;
      break;
    }
  }
  const entries: RefEntry[] = [];
  let cur: string[] = [];
  const flush = () => {
    const t = cur.join(" ").replace(/\s+/g, " ").trim();
    cur = [];
    if (!t) return;
    const m = t.match(/^(\[([^\]]+)\]|(\d+)[.。．])\s*/);
    let key: string;
    let rest = t;
    if (m) {
      rest = t.slice(m[0].length);
      const id = (m[2] ?? m[3] ?? "").trim();
      key = /^\d+$/.test(id) ? `ref-${id}` : id;
    } else {
      key = `ref-${entries.length + 1}`;
    }
    entries.push({ key, text: rest.trim() });
  };
  const kept: string[] = []; // 分页标记原样保留（v0.10.31：此前被吞进条目文本，还会弄丢末页）
  for (const ln of lines.slice(start + 1, end)) {
    const t = ln.trim();
    // v0.10.31：参考文献区里的分页标记不能丢——否则会破坏分页且条目文本被污染
    if (/^<!--\s*page\s+\d+\s+of\s+\d+\s*-->$/.test(t)) { flush(); kept.push(ln); continue; }
    if (!t) { flush(); continue; }
    if (cur.length && /^(\[[^\]]+\]|\d+[.。．])\s+/.test(t)) flush();
    cur.push(t);
  }
  flush();
  const tail = end < lines.length ? lines.slice(end).join("\n") : "";
  return { body: kept.length ? `${head}\n${kept.join("\n")}` : head, entries, tail };
}

// ---------- 标签剥离（按出现顺序登记，DOM 阶段按同序绑定） ----------

export interface LabelInfo {
  eqs: string[]; // $$...$$ {#eq:x} 的 x，顺序
  figs: string[];
  tbls: string[];
  secs: string[];
}

/** 把 {#type:label} 换成占位标记（原位置保留，DOM 阶段按文档顺序绑定到最近的同类元素） */
// ---------- 公式交叉引用自动建立（OCR 转写稿：孤儿编号行 + 正文序数引用） ----------

/** OCR/LLM 常见破损：引用被数学定界符包裹（$[@ref-13]$、$(3)$）→ 剥掉定界符 */
function unwrapMathCitations(body: string): string {
  // v0.10.40：宽容剥壳——pdf_refine（LLM）可能把 $[@W93]$ 改写成带空格、转义括号
  // （$\[@W93\]$）等变体；剥不干净时 marked/KaTeX 会把引用当数学渲染（字面 $[@W93]$），
  // 引用成不了 xref token、悬停无浮窗。
  const PART = String.raw`(?:@[A-Za-z0-9_-]+\s*[,，;；]?\s*)`;
  const mathCite = new RegExp(
    `\\$\\s*(?:\\\\\\[|\\[)\\s*(${PART}{1,8})\\s*(?:\\\\\\]|\\])\\s*\\$`,
    "g"
  );
  // v0.10.82：区间引用壳 $[@ref-5]-[@ref-6]$（允许 \] / \[ 转义变体与中/英文短横线），
  // 不剥会先被 KaTeX 整体当数学渲染，两端引用都成不了悬停 chip。先剥区间再剥单条。
  const mathCiteRange = new RegExp(
    `\\$\\s*(?:\\\\\\[|\\[)\\s*(@[A-Za-z0-9_-]+)\\s*(?:\\\\\\]|\\])\\s*[-–—]\\s*(?:\\\\\\[|\\[)\\s*(@[A-Za-z0-9_-]+)\\s*(?:\\\\\\]|\\])\\s*\\$`,
    "g"
  );
  // v0.10.86：$(N)$ 序数剥壳必须逐行——原版 \s* 会吃掉换行，把跨行的
  // `$$\n(17)\n$$`（display 闭栅栏 + 孤儿编号 + 下一个 display 开栅栏）误判成
  // 内联壳，两块公式被 merge、编号变字面 $(17)$ 混进公式体（KaTeX 红错）。
  // 行内壳两侧再加非 $ 守卫，防误伤 $$ 单行块。
  const unwrapOrdLine = (ln: string): string =>
    ln.replace(
      /(^|[^$])\$\s*\(\s*(\d{1,2}[a-z]?)\s*\)\s*\$([^$]|$)/g,
      (_m, pre: string, n: string, post: string) => `${pre}(${n})${post}`
    );
  return body
    .replace(mathCiteRange, "[$1]-[$2]")
    .replace(mathCite, "[$1]")
    .split("\n")
    .map(unwrapOrdLine)
    .join("\n");
}

export function canonicalCiteKey(key: string): string {
  return key.toLowerCase().replace(/o/g, "0").replace(/l/g, "1");
}

/** v0.10.34：作者-年份制裸引用（[W93] / [S83, H02] / $[W93]$）→ [@W93] / [@S83; @H02]。
 *  v0.12.20：
 *  - 一组引用最多 24 个（实测长引用组 11 个被旧上限 8 整体放弃）；
 *  - OCR 常把 key 里的 0/o、l/1 或大小写认错（AG07→AGo7、Abe09→ABeo9），
 *    按规范化形式回查文献区 key；
 *  - 确实缺失条目的 key（OCR 丢条目，如 LZ11/DZ01）也生成 chip，悬浮卡提示「条目缺失」，
 *    不再因为一个 key 配不上而整组引用保持字面文本；
 *  - v0.12.21：mdast stringify 会把裸引用的 `[` 转义成 `\[`，改写时一并吞掉反斜杠，
 *    否则下游 tokenizer 的 `(?<!\\)\[` 守卫不认，@key 反被当成 @slug 气泡。 */
export function repairKeyCitations(body: string, keys: Set<string>): string {
  if (!keys.size) return body;
  const canonical = canonicalCiteKey;
  const byCanonical = new Map<string, string>();
  for (const key of keys) {
    const c = canonical(key);
    if (!byCanonical.has(c)) byCanonical.set(c, key);
  }
  const resolve = (part: string): string | null => {
    if (/^\d+$/.test(part)) return keys.has(`ref-${part}`) ? `ref-${part}` : null;
    if (keys.has(part)) return part;
    return byCanonical.get(canonical(part)) ?? null;
  };
  // 作者-年份 key 形态（Rog69 / Abe09 / BPS12a / Cas+22）；年份位允许 OCR 的 0→o 混淆。
  // 纯大写缩写（VV）只在文献区存在时才算。
  const looksLikeKey = (part: string) => /^[A-Z][A-Za-z+]{0,3}[0-9Oo][0-9Oo][a-z]?$/.test(part);
  const rewrite = (all: string, inner: string) => {
    const parts = inner.split(/[,，;；]/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length || parts.length > 24) return all;
    // 每个成分要么能配上条目，要么看起来就是作者-年份 key；否则（正文说明、公式等）不动
    if (!parts.every((p) => resolve(p) !== null || looksLikeKey(p))) return all;
    return `[@${parts.map((p) => resolve(p) ?? p).join("; @")}]`;
  };
  // `\\?`：裸引用在 mdast 归一化后可能带着 `\[` 转义，改写时去掉它
  const re = /\\?\[((?:[A-Za-z0-9_+.-]+)(?:\s*[,，;；]\s*[A-Za-z0-9_+.-]+){0,23})\]/g;
  // v0.10.40：与 unwrapMathCitations 同款宽容——$ [W93] $ / $\[W93\]$ 等变体先在此改写
  const mathBare = new RegExp(
    `\\$\\s*(?:\\\\\\[|\\[)\\s*((?:[A-Za-z0-9_+.-]+)(?:\\s*[,，;；]\\s*[A-Za-z0-9_+.-]+){0,23})\\s*(?:\\\\\\]|\\])\\s*\\$`,
    "g"
  );
  return outsideMath(
    body.replace(mathBare, rewrite),
    (s) => s.replace(re, rewrite)
  );
}

// v0.10.84：恢复编号公式自动打标签（v0.10.80 曾应用户要求整段移除；v0.10.84 用户改裁
// 「所有编号的公式都打标签，不管引用了没有」）。与 v0.10.79 版逻辑相同：
// 孤儿 (N) 行吸收、$$ 块首/行内编号剥离贴标签、整行编号行内公式提升，正文 (N)→(@eq:auto-N)（带守卫）。
export function autoEquationRefs(body: string): string {
  const lines = body.split("\n");
  const out: string[] = [];
  const eqNums: string[] = [];
  let pending: string[] = []; // 孤儿编号，等待紧随的 $$ 块
  let labelAfterClose: string | null = null; // 当前 $$ 块闭合后要补的标签
  let secondLineProbe = false; // v0.10.84：多行 $$ 开稿后探测第二行的块首编号
  let inMath = false;

  const flushPending = () => {
    for (const n of pending) out.push(`(${n})`);
    pending = [];
  };

  // v0.10.73：整行「编号 + 行内数学」形态 → 提升为 display + 标签；剥离 (N) 与一个对齐 \quad
  // v0.10.87：编号字符集扩入撇号（auto-14'）——(14')/(15') 这类撇号编号公式同样
  // 要可引用（postProcessPaper 显示正则同步放宽）
  const inlineEqLine = (t: string): { n: string; tex: string; fence: string } | null => {
    let m = t.match(/^\((\d{1,2}[a-z]?)(')?\)[ \t]*(\$[^$]+\$)[ \t]*(:::)?[ \t]*$/);
    if (m) return { n: m[1] + (m[2] ? "'" : ""), tex: m[3].slice(1, -1), fence: m[4] ?? "" };
    m = t.match(/^\$\((\d{1,2}[a-z]?)((?:\^\{'\}|')?)\)[ \t]*(?:\\qquad|\\quad)?[ \t]*([\s\S]*?)\$[ \t]*(:::)?[ \t]*$/);
    if (m && m[3].trim()) return { n: m[1] + (m[2] ? "'" : ""), tex: m[3], fence: m[4] ?? "" };
    // v0.10.87 形态 3：OCR 丢开括号——`$14^{'})\quad …$`（$ 后直奔数字，闭括号在撇号后）
    m = t.match(/^\$(\d{1,2}[a-z]?)((?:\^\{'\}|')?)\)[ \t]*(?:\\qquad|\\quad)?[ \t]*([\s\S]*?)\$[ \t]*(:::)?[ \t]*$/);
    if (m && m[3].trim()) return { n: m[1] + (m[2] ? "'" : ""), tex: m[3], fence: m[4] ?? "" };
    return null;
  };

  for (const ln of lines) {
    const t = ln.trim();
    if (!inMath) {
      const orphan = t.match(/^\((\d{1,2}[a-z]?)\)$/);
      const orphanPrime = t.match(/^\((\d{1,2}[a-z]?)'\)$/);
      // v0.10.87：撇号编号同样入 pending 贴标签（auto-N'）；v0.10.84 的「整行吞掉」
      // 会让 (14') 这类可引用公式永远没有标签（用户实测 Theorem 2 的 14'））
      if (orphanPrime) {
        pending.push(`${orphanPrime[1]}'`);
        continue;
      }
      if (orphan) {
        pending.push(orphan[1]);
        continue; // 孤儿行先吃掉；若后面没有 $$，flushPending 会还原
      }
      if (t.startsWith("$$")) {
        // v0.10.91：display 块开口与上文之间补空行（同上——marked 只认块首 $$）
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        // 块首内联编号（$$(6)\qquad…$$）：剥离并贴标签（此前只剥不贴，引用落空）。
        // 替换用函数形式——字符串替换里 "$$" 会被当成转义只出一个 $
        let label: string | null = null;
        let rest = ln.replace(/^\$\$[ \t]*\((\d{1,2}[a-z]?'?)\)[ \t]*/, (_m, n: string) => {
          label = n;
          eqNums.push(n);
          return "$$";
        });
        // v0.10.92：开块同行紧跟 array 单元格编号——`$$\begin{array}{ll}(23)&…`（多行块
        // 开稿行与 array 同行时第二行探测够不着，此处同口径剥编号贴标签）
        if (label === null && !/\{#eq:/.test(rest)) {
          const arrOp = rest.match(/^\$\$[ \t]*(\\begin\{array\}\{[^}]*\})\((\d{1,2}[a-z]?'?)\)&/);
          if (arrOp) {
            label = arrOp[2];
            eqNums.push(arrOp[2]);
            rest = rest.replace(/^(.*?)\((\d{1,2}[a-z]?'?)\)&/, "$1&");
          }
        }
        if (pending.length) {
          eqNums.push(...pending);
          label = label ?? pending[pending.length - 1];
          pending = [];
        }
        // 单行块：开闭同行（允许行尾句号等标点，如 `$$…$$.`），不当成多行块打开
        // v0.10.84：尾正则须容忍尾随 `{#eq:…}`——`$$…$$ {#eq:auto-2}` 曾落不进此分支，
        // 误判多行 opener→inMath 卡死、后文块首编号探测全失效
        const tail = t.match(/^\$\$[\s\S]*\$\$([.，,．;；:：!！?？）)]{0,2})[ \t]*(?:\{#eq:[A-Za-z0-9_:'-]+\})?[ \t]*$/);
        if (tail) {
          if (label) {
            if (/\{#eq:/.test(rest)) {
              // 行内已有自家标签（`$$ (2)…$$ {#eq:auto-2}`）：保留原标签，不重复贴
              out.push(rest);
            } else {
              // 标签插在闭 $$ 之后、行尾标点之前（stripLabels 要求 {#eq:…} 紧跟 $$）。
              // 替换串里的 $$ 是转义，必须用函数形式返回
              out.push(rest.replace(/(\$\$)([.，,．;；:：!！?？）)]{0,2}[ \t]*)$/, (_m0, _d, p2: string) => `$$ {#eq:auto-${label}}${p2}`));
            }
          } else {
            out.push(ln);
          }
          continue;
        }
        out.push(rest);
        if (label) labelAfterClose = label;
        inMath = true;
        // v0.10.84：多行 $$ 块首编号可能单独占第二行（`$$\n(16)\qquad…\n$$`，
        // 如例 1/例 2 的 (16)(19)），开稿行没带编号时探测下一行
        secondLineProbe = !label;
        continue;
      }
      // 整行编号行内公式（含行尾 ::: 闭围栏）
      const ie = inlineEqLine(t);
      if (ie) {
        eqNums.push(...pending, ie.n);
        const n = pending[pending.length - 1] ?? ie.n; // 孤儿编号优先（与 ie.n 通常同值）
        pending = [];
        // v0.10.91：提升出的 display 块与上文之间补空行——原位替换时上一行常是正文，
        // 紧跟正文的 $$ 会被 marked 当段落内字面文本（红色 $$ 不渲染）
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        out.push(`$$${ie.tex}$$ {#eq:auto-${n}}`);
        if (ie.fence) out.push(ie.fence);
        continue;
      }
      if (pending.length && t) flushPending();
      out.push(ln);
      continue;
    }
    // inMath：吞到闭合行为止。闭行形态：裸 `$$`、`$$ {#eq:…}`（标签随闭行）、
    // 或单行内容以 $$ 收尾。v0.10.84：闭行带自家 {#eq:…} 时不得再补 labelAfterClose（防双标签），
    // 也不靠 endsWith("$$") 判定（`$$ {#eq:auto-15}` 以 } 结尾，曾致 inMath 卡死、
    // 后文所有块首编号探测失效）
    let cur = ln;
    if (secondLineProbe) {
      secondLineProbe = false;
      // 块首编号独占第二行：剥 (N)（v0.10.87：撇号并入编号，auto-N' 同样贴标签）
      // 与对齐 \qquad/\quad；纯编号行整行吞掉。
      // 注意 \) 必须显式匹配——早前版本把 \) 落进可选组，(16) 只剥掉 "(16" 留下 ")…"
      const lead = t.match(/^\((\d{1,2}[a-z]?'?)\)[ \t]*(?:\\qquad|\\quad)*[ \t]*/);
      // v0.10.92：array 单元格编号——`\begin{array}{ll}(23)&…`（Dubrovin–Novikov 1984 的
      // (3)/(23) 实测漏网）。编号是首行首列单元格，剥掉编号保留 &（维持列对齐）。
      const arrLead = t.match(/^[ \t]*(\\begin\{array\}\{[^}]*\})\((\d{1,2}[a-z]?'?)\)&/);
      if (lead) {
        eqNums.push(lead[1]);
        labelAfterClose = labelAfterClose ?? lead[1];
        cur = ln.replace(/^\s*\((\d{1,2}[a-z]?'?)\)[ \t]*(?:\\qquad|\\quad)*[ \t]*/, "");
        if (!cur.trim()) continue;
      } else if (arrLead) {
        eqNums.push(arrLead[2]);
        labelAfterClose = labelAfterClose ?? arrLead[2];
        cur = ln.replace(/^[ \t]*(\\begin\{array\}\{[^}]*\})\((\d{1,2}[a-z]?'?)\)&/, "$1&");
      }
    }
    // v0.10.93：尾号形态——编号由 \qquad/\quad/\hskip padding 顶到行尾（Ferapontov 1991
    // 全篇 (1)–(33) 实测漏网）；另有 \end{array}(N)\\ 单元格尾号、\quad\text{(33)} 形态。
    // 与 Rust normalize_equation_numbers 同口径。每块只取第一个编号贴标签。
    if (!labelAfterClose) {
      const trailPad = cur.match(/((?:\\qquad|\\quad)+[ \t]*|\\hskip[ \t]*-?\d+(?:\.\d+)?[ \t]*[a-z]*[ \t]*)\((\d{1,2}[a-z]?'?)\)(?:[ \t]*[.。．])?[ \t]*(?:\\[,;!]?[ \t]*)?$/);
      const trailText = trailPad ? null : cur.match(/(?:\\qquad|\\quad)+[ \t]*\\text\{\s*\((\d{1,2}[a-z]?'?)\)\s*\}[ \t]*$/);
      const envClose = trailPad || trailText ? null : cur.match(/\\end\{(array|aligned|gathered|align|eqnarray|equation)\}\s*\((\d{1,2}[a-z]?'?)\)/);
      const tn = trailPad?.[2] ?? trailText?.[1] ?? envClose?.[2] ?? null;
      if (tn) {
        eqNums.push(tn);
        labelAfterClose = tn;
        cur = trailPad
          ? cur.replace(trailPad[0], "")
          : trailText
            ? cur.replace(trailText[0], "")
            : cur.replace(envClose![0], `\\end{${envClose![1]}}`);
      }
    }
    out.push(cur);
    const ct = cur.trim();
    const closeLine = /^\$\$([ \t]*\{#eq:[A-Za-z0-9_:'-]+\})?[ \t]*$/.test(ct) || ct.endsWith("$$");
    if (closeLine) {
      inMath = false;
      if (labelAfterClose && !/\{#eq:/.test(ct)) {
        out[out.length - 1] = `${cur} {#eq:auto-${labelAfterClose}}`;
      }
      labelAfterClose = null;
    }
  }
  flushPending();

  if (!eqNums.length) return out.join("\n");

  // 正文 (N) → @eq:auto-N（数学段内不动；紧跟区块词后的 (N) 是 引理/节 引用，跳过）
  const uniq = [...new Set(eqNums)];
  let text = out.join("\n");
  for (const n of uniq) {
    const re = new RegExp(`\\(${n}\\)`, "g");
    text = outsideMath(text, (s) =>
      s.replace(re, (mm, off: number, whole: string) => {
        const before = whole.slice(Math.max(0, off - 24), off);
        if (/(Lemma|Theorem|Remark|Corollary|Proposition|Definition|Assumption|Example|Section|Sec\.|Eq\.|式|方程|定理|引理|注记|推论|定义|命题|假设|例|节)\s*$/.test(before)) return mm;
        if (/[0-9]\s*$/.test(before)) return mm; // 期刊卷号 152(1) 之类
        return `(@eq:auto-${n})`;
      }));
  }
  return text;
}

function stripLabels(body: string): { md: string; labels: LabelInfo } {
  const labels: LabelInfo = { eqs: [], figs: [], tbls: [], secs: [] };
  // v0.10.79：公式标签匹配加固。转换稿/AI 修后稿里可能出现「悬空 $$」（如 `H=\int h(u),dx, $$ {#eq:auto-4}`
  // ——开稿 $$ 丢失），原全局正则会把两个 $$ 之间的全部正文（段落/::: 围栏/<!-- page --> 标记/整章）
  // 吞进公式体，连锁导致后续公式错配成 `$$\n…$$` 非对称块（marked 拒绝渲染）、分页标记丢失、
  // 区块嵌套错乱。守卫：tex 不得跨空行、不得内含 $$、不得含围栏/页标/标题行。
  // 坏匹配原样保留其开头的 $$ 后从其后重扫（exec 手动控 lastIndex），内侧完好的「公式+标签」仍能配对。
  const eqRe = /\$\$([\s\S]*?)\$\$\s*\{#eq:([A-Za-z0-9_'-]+)\}/g;
  let md = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = eqRe.exec(body))) {
    const [whole, tex, l] = m;
    const bad =
      /\n[ \t]*\n/.test(tex) ||
      /\$\$/.test(tex) ||
      /(?:^|\n)[ \t]*(?::::|<!--|#{1,6}[ \t])/.test(tex);
    if (bad) {
      md += body.slice(last, m.index) + "$$";
      last = m.index + 2;
      eqRe.lastIndex = m.index + 2;
      continue;
    }
    labels.eqs.push(l);
    // tex 首尾的空行去掉：引擎原生形态 `$$\nH=…\n$$ {#eq:x}` 不再产生块内空行
    const trimmed = tex.replace(/^\n+|\n+$/g, "");
    // v0.10.91：重构出的 display 块前面必须有空行——(24)$…$ 内联提升（转换期/渲染期）
    // 是原位替换，上一行常是正文（"…of the form"），marked 的数学分词器只认块首 $$，
    // 紧跟正文的 $$ 整块降级成段落内字面文本（红色 $$ 可见，Dubrovin–Novikov 1984 实测）。
    // 前面无空行时补一个。
    const head = body.slice(last, m.index);
    const needBlank = head.trim() !== "" && !/\n[ \t]*\n$/.test(head);
    md += head + (needBlank ? "\n" : "") + `$$\n${trimmed}\n$$\n\n<span data-eq-label="${l}"></span>`;
    last = m.index + whole.length;
  }
  md += body.slice(last);
  md = md.replace(/\{#fig:([A-Za-z0-9_-]+)\}/g, (_a, l: string) => { labels.figs.push(l); return `<span data-fig-label="${l}"></span>`; });
  md = md.replace(/\{#tbl:([A-Za-z0-9_-]+)\}/g, (_a, l: string) => { labels.tbls.push(l); return `<span data-tbl-label="${l}"></span>`; });
  md = md.replace(/\{#sec:([A-Za-z0-9_-]+)\}/g, (_a, l: string) => { labels.secs.push(l); return `<span data-sec-label="${l}"></span>`; });
  // 行尾其余 {#...} 直接剥掉；区块类标签（thm/lem/…）保留给 renderSegment 启发式提取
  md = md.replace(/[ \t]*\{#(?!thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:)[A-Za-z0-9:'_-]+\}[ \t]*$/gm, "");
  return { md, labels };
}

// ---------- 渲染上下文 ----------

class Ctx {
  anchorSeq = 0;
  blockNos: Record<string, number> = {};
  citeNos = new Map<string, number>();
  citeSeq = 0;
  refTexts = new Map<string, string>();
  outline: OutlineItem[] = [];
  currentPage = 1;
  /** 整篇已由 mdast 归一化：分段渲染时跳过重复归一化（大文档按页提速）。 */
  skipNorm = false;
  targets: PaperSymbols["targets"];
  constructor(entries: RefEntry[], targets: PaperSymbols["targets"]) {
    for (const e of entries) this.refTexts.set(e.key, e.text);
    this.targets = targets;
  }
  nextAnchor(p: string): string { return `${p}-${++this.anchorSeq}`; }
  blockNo(kind: string): string { return `${(this.blockNos[kind] = (this.blockNos[kind] ?? 0) + 1)}`; }
  citeNo(key: string): number {
    // v0.10.97：数字制文献（ref-N，N=原文印刷序号）按原编号显示——按引用顺序重编会让
    // 正文 [28] 指向的条目在文献区显示成别的号（Ferapontov 1991 实测「参考文献序号是错的」）。
    // 作者-年份制（W93 等）无原编号可依据，仍按引用顺序编号。
    const digit = /^ref-(\d+)$/.exec(key);
    if (digit) {
      const n = parseInt(digit[1], 10);
      this.citeNos.set(key, n);
      return n;
    }
    const hit = this.citeNos.get(key);
    if (hit) return hit;
    const n = ++this.citeSeq;
    this.citeNos.set(key, n);
    return n;
  }
}

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// ---------- 行内引用 token（渲染后由 DOM 阶段统一解析/回填） ----------

/** 只在数学段之外应用变换：$...$ / $$...$$ 内的引用绝不可 token 化——
 *  否则 span HTML 会进入 KaTeX 当成公式源码，阅读模式把 <span class="xref…> 渲染成纯文本 */
function outsideMath(md: string, fn: (s: string) => string): string {
  const re = /(\$\$[\s\S]*?\$\$|\$[^$\n]*\$)/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    out += fn(md.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + fn(md.slice(last));
}

function inlineTokens(md: string, ctx: Ctx): string {
  const cite = (s: string) =>
    // v0.11.76：`[` 带反斜杠转义（mdast stringify 残留等）不 token 化——否则产出
    // `\<span…`，marked 按转义字面量渲染，标签裸出成纯文本
    s.replace(/(?<!\\)\[((?:@[A-Za-z0-9_-]+\s*[;；]?\s*){1,24})\]/g, (all, inner: string) => {
      const keys = inner.split(/;|；/).map((x) => x.trim().replace(/^@/, "")).filter(Boolean);
      if (!keys.length) return all;
      const nos = keys.map((k) => ctx.citeNo(k));
      return `<span class="xref xref-cite" data-cite="${escAttr(keys.join(";"))}">[${nos.join(", ")}]</span>`;
    });
  // v0.11.72：[@thm:main] / [@slug#thm:main] 块引用方括号形态——整段消费字面方括号
  //（旧版只 token 化内部的裸 @thm:main，字面 [ ] 留在版面上）。带 slug 限定符的登记
  // data-from：阅读模式只绑定本文件目标，跨文件引用留给笔记前向 chip 解析（blockRefs.ts）。
  const bref = (s: string) =>
    // v0.11.76：同 cite——转义过的 `[` 不 token 化
    s.replace(/(?<!\\)\[(@(?:[A-Za-z0-9_.-]+#)?(?:(?:thm|lem|cor|prop|def|ass|rem|eg|exa)(?::[A-Za-z0-9_.-]+)?|hl:[A-Za-z0-9_.-]+))\]/g,
      (all, inner: string) => {
        const h = inner.indexOf("#");
        const ref = h >= 0 ? inner.slice(h + 1) : inner.slice(1);
        const from = h >= 0 ? inner.slice(0, h) : "";
        return `<span class="xref" data-ref="${escAttr(ref)}" data-bracket="1"${from ? ` data-from="${escAttr(from)}"` : ""}>${all}</span>`;
      });
  const xref = (s: string) =>
    s.replace(/(^|[^A-Za-z0-9@])@(eq|fig|tbl|sec|thm|lem|cor|prop|def|ass|rem|eg|exa):([A-Za-z0-9_.-]+)/g,
      (_all, pre: string, type: string, label: string) =>
        `${pre}<span class="xref xref-${type}" data-ref="${type}:${escAttr(label)}">[@${type}:${escAttr(label)}]</span>`);
  return outsideMath(md, (s) => xref(cite(bref(s))));
}

/** 引用类型 → 显示名（悬浮卡标题与回填文本共用） */
const REF_TYPE_LABEL: Record<string, string> = {
  eq: "式", fig: "图", tbl: "表", sec: "章节",
  thm: "定理", lem: "引理", cor: "推论", prop: "命题",
  def: "定义", ass: "假设", rem: "注记", eg: "例", exa: "例", // exa = eg 旧前缀（v0.11.79）
};

export function refTypeLabel(type: string): string {
  return REF_TYPE_LABEL[type] ?? type;
}

// ---------- 分段渲染 ----------

function renderPlain(md: string, ctx: Ctx): string {
  if (!md.trim()) return "";
  const hm = md.match(/^(#{1,6})\s+(.+)$/);
  if (hm) {
    const anchor = ctx.nextAnchor("sec");
    const text = hm[2].replace(/<[^>]+>/g, "").replace(/[*_`]/g, "").trim();
    ctx.outline.push({ level: hm[1].length, text, anchor, page: ctx.currentPage });
    const html = renderMdHtml(inlineTokens(md, ctx), { skipNormalize: ctx.skipNorm });
    return html.replace(new RegExp(`<${"h" + hm[1].length}([^>]*)>`), `<h${hm[1].length}$1 id="${anchor}">`);
  }
  return renderMdHtml(inlineTokens(md, ctx), { promoteEnv: false, skipNormalize: ctx.skipNorm });
}

// v0.10.65：区块正文含嵌套围栏时递归走分段渲染（inBlock=true 关闭启发式环境头识别——
// 围栏正文首行的「定理 3.2.」是转换管线裹进来的环境头，不是新环境；嵌套围栏则成为嵌套 pb-block）
function renderBlockBody(md: string, ctx: Ctx): string {
  return /(^|\n)[ \t]*:{3,}/m.test(md)
    ? renderSegment(md, ctx, true)
    : renderMdHtml(inlineTokens(md, ctx), { promoteEnv: false, skipNormalize: ctx.skipNorm });
}

function renderBlock(kind: string, innerMd: string, bm: BlockMatch | null, ctx: Ctx, label?: { type: string; key: string }, cont?: boolean): string {
  const meta = BLOCK_KINDS[kind];
  // 论文标题块（::: {.title}）：一级 headline、居中，不带区块外壳/编号/折叠（v0.10.16）
  if (kind === "title") {
    return `<div class="pb-title">${renderPlain(innerMd, ctx)}</div>`;
  }
  // 跨页续块（::: {.theorem .cont}，v0.10.34 转换管线把跨页定理环境切段时产生）：
  // 只续正文，不重复块头/编号/折叠
  if (cont) {
    return `<div class="pb-block pb-${meta.cls} pb-cont"><div class="pb-block-body">${renderBlockBody(innerMd, ctx)}</div></div>`;
  }
  let body = innerMd;
  let no = bm?.no ?? "";
  let sub = "";
  if (bm) {
    // 启发式区块：标题行剩余文本留在正文里，不作为副标题展示（避免重复）
    body = innerMd.replace(BLOCK_START_RE, "").replace(/^\n/, "");
  } else {
    // fenced div：首行是纯文本短行时作为块标题（Pandoc 惯例）。
    // v0.10.64 三收紧（用户实测注记里 $\psi^\alpha$ 原文可见、悬停无公式）：
    //  1) 含 $ 公式 / [@引用] 的行是正文不是标题——被偷进副标题槽后永远不渲染（副标题是纯文本）；
    //  2) 环境头形态（Remark 3.5. / 注记 3.5.）是转换管线裹进围栏的正文行，matchBlockStart 命中即排除；
    //  3) 首行之后没有正文的单行围栏整体按正文渲染，否则整段被当成标题丢进纯文本槽。
    const nl = innerMd.indexOf("\n");
    const firstLine = (nl === -1 ? innerMd : innerMd.slice(0, nl)).trim();
    const hasBody = nl !== -1 && innerMd.slice(nl + 1).trim().length > 0;
    // v0.10.88 用户定案：围栏已标种类（定理/推论/注记/例…），首行的环境引导词
    // （Theorem 2. / Corollary 1. / 注记 3. / 例 2. 等）与编号一律剥掉——编号进块头
    // （原文编号优先，无编号才顺序计数），引导词不留在正文，与启发式块/Definition 口径一致。
    const headBm = matchBlockStart(firstLine);
    if (headBm) {
      no = headBm.no;
      body = innerMd.replace(BLOCK_START_RE, "").replace(/^\n/, "");
    } else if (
      firstLine && firstLine.length <= 80 && hasBody &&
      !firstLine.includes("$") && !firstLine.includes("[@") &&
      !/^([#>\-*`$]|\d+[.。．])/.test(firstLine) &&
      !/^:{3,}/.test(firstLine) && // v0.10.65：首行是嵌套围栏开口（::: {.remark}）不是标题
      !matchBlockStart(firstLine)
    ) {
      sub = firstLine;
      body = innerMd.slice(nl + 1);
    }
  }
  if (!no && kind !== "abstract") no = ctx.blockNo(kind);
  const anchor = ctx.nextAnchor("blk");
  if (label) {
    // 交叉引用目标：html 在 postProcess 阶段从 DOM 回填（区块折叠包装后取 outerHTML）
    ctx.targets.set(`${label.type}:${label.key}`, { no, anchor, html: "", page: ctx.currentPage });
  }
  const bodyHtml = renderBlockBody(body, ctx);
  // 副标题虽已是纯文本短行，仍须转义后注入（md 里的 < & 等字符不能直接进 HTML）
  const subHtml = sub
    ? sub.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : "";
  return (
    `<div class="pb-block pb-${meta.cls}${meta.fold ? " is-folded" : ""}" id="${anchor}"` +
    (label ? ` data-block-label="${label.type}:${escAttr(label.key)}"` : "") +
    ` data-foldable="1">` +
    `<div class="pb-block-head" data-fold-toggle><span class="pb-block-title">${meta.zh}${no ? ` ${no}` : ""}</span>` +
    // v0.11.75：围栏标签气泡（#thm:1 / #cor 简写）——阅读模式里直接可见可引用的标识符
    (label ? `<span class="pb-block-tag">${fenceLabelText(label)}</span>` : "") +
    (subHtml ? `<span class="pb-block-sub">${subHtml}</span>` : "") +
    `<span class="pb-block-caret"></span></div>` +
    `<div class="pb-block-body">${bodyHtml}</div></div>`
  );
}

function renderSegment(md: string, ctx: Ctx, inBlock = false): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // fenced div 学术区块（支持同行写法：`::: {.abstract} ABSTRACT. … :::` 挤在一行）
    if (line.trim().startsWith(":::")) {
      // 同行 opener：`::: {.kind}` 后还跟着内容
      const inlineM = line.trim().match(/^(:{3,})\s*(?:\{\s*\.\s*([A-Za-z]+))?\s*(?:#\s*([A-Za-z0-9_.:-]+))?\s*\}?\s+(.+)$/);
      const fk0 = fenceKind(line);
      const fk = fk0 ?? (inlineM && BLOCK_KINDS[(inlineM[2] ?? "").toLowerCase()]
        ? { kind: inlineM[2].toLowerCase(), label: undefined as { type: string; key: string } | undefined, cols: inlineM[1].length }
        : null);
      if (fk) {
        const inner: string[] = [];
        // v0.10.65 嵌套围栏（Pandoc 规则）：冒号长度栈跟踪层级——行首带种类属性的是开层（推栈），
        // 裸冒号行是闭合，关掉所有长度 ≤ 它的层；栈清空即本块结束。外层围栏须比内层长（≥4 个）。
        const stack: number[] = [fk.cols];
        let j = i + 1;
        if (!fk0 && inlineM) inner.push(inlineM[4]);
        while (j < lines.length) {
          const t = lines[j];
          // v0.11.17：行首冒号串判定统一走 fenceParse.colonRunAtStart
          const cols = colonRunAtStart(t);
          if (cols !== null) {
            if (fenceKind(t)) { stack.push(cols); inner.push(t); j++; continue; }
            const depth = stack.length;
            while (stack.length && stack[stack.length - 1] <= cols) stack.pop();
            if (!stack.length) { j++; break; } // 本块闭合行，消费掉
            if (stack.length === depth) inner.push(t); // 没关掉任何层且不是合法开层：保留原文
            j++; continue;
          }
          const closeIdx = t.indexOf(":::");
          if (closeIdx !== -1) {
            const run = t.slice(closeIdx).match(/^(:{3,})/)![1];
            inner.push(t.slice(0, closeIdx));
            while (stack.length && stack[stack.length - 1] <= run.length) stack.pop();
            j++;
            if (!stack.length) break;
            continue;
          }
          inner.push(t); j++;
        }
        // 同行闭合的 `:::` 留在内容尾部，剥掉
        const innerText = inner.join("\n").trim().replace(/\s*:::\s*$/, "");
        out.push(renderBlock(fk.kind, innerText, null, ctx, fk.label, fk.cont));
        i = j;
        continue;
      }
    }
    // 启发式区块标题行（行尾可带 {#lem:foo} / {#lem} 标签）
    // v0.10.65：区块正文递归渲染时（inBlock）关闭启发式识别——围栏首行的环境头是正文不是新块
    const bm = inBlock ? null : matchBlockStart(line);
    if (bm) {
      let label: { type: string; key: string } | undefined;
      const lm = line.match(/\{#(thm|lem|cor|prop|def|ass|rem|eg|exa)(?::([A-Za-z0-9_.-]+))?\}\s*$/);
      if (lm) label = { type: lm[1], key: lm[2] ?? lm[1] };
      // v0.11.76：无行尾标签时按原文编号给标签（Definition 1. → #def:1），
      // 定义/例/注记这类启发式段落块也有气泡、可被 [@def:1] 引用
      if (!label) {
        const prefix = ENV_PREFIX[bm.kind];
        if (prefix && bm.no) label = { type: prefix, key: bm.no };
      }
      const paras = [lm ? line.slice(0, lm.index).trimEnd() : line];
      // 吞并边界规则与 fenceParse.envBlockEnd 共享实现（v0.11.76 单份事实来源）
      let j = envBlockEnd(lines, i, bm);
      for (let k = i + 1; k < j; k++) paras.push(lines[k]);
      while (paras.length && !paras[paras.length - 1].trim()) paras.pop(); // 去尾空行
      out.push(renderBlock(bm.kind, paras.join("\n"), bm, ctx, label));
      i = j;
      continue;
    }
    // 普通块：累积到空行 / 新区块 / 标题前。$$ 数学块与 ``` 代码块独占且内部可含空行，需整吞
    const para: string[] = [line];
    let j = i + 1;
    const first = line.trim();
    if (first.startsWith("$$") && !(first.length > 2 && first.endsWith("$$"))) {
      // display math：吞到闭合 $$（KaTeX 渲染要求整块交给 marked）
      // v0.10.79：空行止步——display 公式内不存在空行；悬空 $$ 在空行处停吞，
      // 坏顶多坏当前一段，绝不吞并后文（曾因此吃掉分页标记和整章正文）
      while (j < lines.length) {
        const t = lines[j].trim();
        if (!t) break;
        para.push(lines[j]);
        j++;
        if (t.endsWith("$$")) break;
      }
    } else if (/^(`{3,}|~{3,})/.test(first)) {
      // 闭合围栏必须与开围栏同字符、长度不短于开围栏，且整行只能由该字符组成。
      // 旧判定把「``` 」这个合法闭合行跳过后会吞掉下一个代码块的开头（相邻两个
      // ```wolfram 围栏时第二个块的代码漏成正文、卡内变空）。
      const fence = first.match(/^(`{3,}|~{3,})/)![1];
      while (j < lines.length) {
        const t = lines[j].trim();
        para.push(lines[j]);
        j++;
        if (t.length >= fence.length && t === fence[0].repeat(t.length)) break;
      }
    } else {
      while (j < lines.length) {
        const t = lines[j].trim();
        if (!t) break;
        if (t.startsWith(":::") || matchBlockStart(lines[j]) || /^#{1,6}\s/.test(t)) break;
        // v0.10.91：行首 $$ 是 display 块开口，不当普通段落行吞并——紧跟正文的
        // $$ 在 marked 里降级为字面文本（marked 只认块首 $$）
        if (t.startsWith("$$")) break;
        para.push(lines[j]);
        j++;
      }
    }
    const joined = para.join("\n");
    const absM = joined.match(/^(abstract|abstrakt|摘要)\s*[.。．:：]/i);
    const html = renderPlain(joined, ctx);
    // 摘要段：专属样式（比正文略小的字号）——阅读模式与渲染模式都生效
    out.push(absM && absM.index === 0 ? `<div class="paper-abstract">${html}</div>` : html);
    i = j;
  }
  return out.join("\n");
}

// ---------- 阶段 A：论文 → 分页 HTML ----------

//  1) 跑版节标题被缩写句点截断——"## I. Local Hamiltonian formalism (cf."（promote_runin_headings
//     旧版在 "(cf." 处切开标题），砍掉 "(cf" 残段；
//  2) 引擎把多行大写标题切成「标题 + 全大写短段」——"## § 5. THE DESCRIPTION OF
//     TRI-HAMILTONIAN" + "SYSTEMS OF TWO EQUATIONS"，逐段并回标题（Ferapontov 1991 实测）；
//  3) 译刊页脚版权行 "Translated from Itogi Nauki i Tekhniki, …, pp. 59–96." 混进正文。
// 判据从严：续段合并要求标题本身 ≥70% 大写字母，正文排版几乎不会全大写，防误并首段。
function sanitizeLegacyArtifacts(body: string, opts?: { skipMathRepair?: boolean }): string {
  const lines = body.split("\n");
  // 4) v0.10.93：旧转换稿 display 公式破损行修复（Dubrovin–Novikov 1983 篇实测）——
  //    早年转换器给识别失败的公式包红色 <span>，后期清洗把开标签洗没了，md 里只剩
  //    '…" style="color:#cc0000">{公式… $$'：mojibake 残尾 + 丢了开头 $$ 的公式体 + 落单收尾 $$，
  //    渲染成行内文本、公式完全不可见。修复：剥残尾、补回 $$ 成 display 块；
  //    行首印刷编号 (N) 转成 {#eq:auto-N} 标签（沿用「PDF 原编号优先」机制）；
  //    行内 OCR 残 '*{' → '_{'；pmatrix 内被吃掉一杠的行分隔 '\ ' 补回 '\\'。
  // v0.11.39：跨行 $$ 开合态守卫——本规则只修「单线遗留残稿」，不得碰多行 display
  // 块的行（实测：array 环境收尾行 `\end{array} $$` 被误判重写为 `$$\end{array}$$`，
  // 阅读模式整段公式裸出，用户 2026-11-24 上报）。
  // v0.11.67：mdast 层开启时本规则整体退役（残尾单线修复由 mdastNormalize 规则 5
  // 在节点级完成，跨行误判从机制上消失）——skipMathRepair 跳过。
  if (!opts?.skipMathRepair) {
  let mathOpen4 = false;
  for (let k = 0; k < lines.length; k++) {
    let l = lines[k];
    if (/^#{1,6}\s/.test(l) || !l.includes("$$")) continue;
    const redM = l.match(/^(\s*)[…¨·•]*\s*"?\s*style="color:#[0-9a-fA-F]{3,6}"?>\s*/);
    if (redM) l = redM[1] + l.slice(redM[0].length);
    const cnt = (l.match(/\$\$/g) || []).length;
    if (mathOpen4) {
      // 已处于多行 display 块内：本行的 $$ 是块内/收尾符，只推进状态，绝不改写
      mathOpen4 = cnt % 2 === 1 ? !mathOpen4 : mathOpen4;
      if (redM) lines[k] = l;
      continue;
    }
    if (cnt % 2 !== 1) {
      if (redM) lines[k] = l;
      continue;
    }
    const tm = l.match(/^(.*?)\$\$(\s*\{#eq:[^}]+\})?\s*$/);
    if (!tm) {
      mathOpen4 = true; // 奇数个 $$ 未在本行闭合 → 进入块内态
      if (redM) lines[k] = l;
      continue;
    }
    let body2 = tm[1].trim();
    let num = "";
    const nm2 = body2.match(/^\((\d{1,2}[a-z]?'?)\)\s*/);
    if (nm2) {
      num = nm2[1];
      body2 = body2.slice(nm2[0].length);
    }
    body2 = body2.replace(/^(?:(?:\\qquad|\\quad)+\s*)+/, "");
    if (body2.length < 3 || !/[\\{}^_]/.test(body2)) {
      mathOpen4 = true; // 同上：落单 $$ 推进开合态
      continue;
    }
    body2 = body2.replace(/\*\{/g, "_{");
    body2 = body2.replace(
      /(\\begin\{[a-z]*matrix\})([\s\S]*?)(\\end\{[a-z]*matrix\})/g,
      (_a, b: string, mid: string, e: string) => b + mid.replace(/\\ /g, "\\\\") + e
    );
    const tag = tm[2] ?? (num ? ` {#eq:auto-${num}}` : "");
    // 重写后本行自含 $$…$$ 平衡，不推进开合态
    lines[k] = `$$${body2}$$${tag}`;
  }
  }
  // 5) 悬空印刷编号行：整行只有 '(15)' 之类、且下一非空行是 display 块。
  //    只有当编号有着落时才删残行——块同行或块闭合后紧随 {#eq:auto-N} 且 N 匹配
  //    （1984 篇的 (5)(8)(11) 全靠悬空行喂给公式编号，绝不能误删；1983 篇 (15) 的编号
  //    由块后 {#eq:auto-15} 接管，残行删掉免得正文冒 "(15)" 字样）。
  for (let k = 0; k + 1 < lines.length; k++) {
    const tm5 = lines[k].trim().match(/^\((\d{1,2}[a-z]?'?)\)$/);
    if (!tm5) continue;
    let j = k + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    if (j >= lines.length || !lines[j].trim().startsWith("$$")) continue;
    const inlineTag = lines[j].match(/\{#eq:auto-(\d{1,2}[a-z]?'?)\}/);
    if (inlineTag) {
      if (inlineTag[1] === tm5[1]) lines[k] = "";
      continue;
    }
    // 找到 display 块闭合行，再看其后第一个非空行是否是匹配的 {#eq:auto-N}
    let bal = 0;
    let m = j;
    for (; m < lines.length; m++) {
      bal += (lines[m].match(/\$\$/g) || []).length;
      if (bal > 0 && bal % 2 === 0) {
        m++;
        break;
      }
    }
    let p = m;
    while (p < lines.length && !lines[p].trim()) p++;
    const tagm = p < lines.length ? lines[p].trim().match(/^\{#eq:auto-(\d{1,2}[a-z]?'?)\}\s*$/) : null;
    if (tagm && tagm[1] === tm5[1]) lines[k] = "";
  }
  const out: string[] = [];
  let i = 0;
  const capsRatio = (s: string): number => {
    const letters = s.replace(/[^A-Za-z]/g, "");
    if (!letters.length) return 0;
    return letters.replace(/[^A-Z]/g, "").length / letters.length;
  };
  while (i < lines.length) {
    const l = lines[i];
    const hm = l.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      let title = hm[2];
      // 1) (cf. / (see / (e.g. 截断残段
      const cf = title.match(/^(.*?)\s*\((?:cf|see|e\.g\.|i\.e\.)[.。．]?\s*$/i);
      if (cf) title = cf[1].trimEnd();
      // 2) 全大写续段并回标题（可有多段）
      if (capsRatio(title) >= 0.7) {
        for (;;) {
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j === i + 1 || j >= lines.length) break; // 必须与标题隔至少一个空行
          const cont = lines[j].trim();
          if (!/^[A-Z0-9 ,;:'"()\-–—&.§]+$/.test(cont) || !/[A-Z]/.test(cont)) break;
          if (cont.split(/\s+/).length < 2 || cont.length > 90) break;
          if (/^\(?\d{4}\)?$/.test(cont)) break;
          title = `${title} ${cont}`;
          i = j;
        }
      }
      out.push(`${hm[1]} ${title}`);
      i++;
      continue;
    }
    // 3) 译刊页脚版权行
    const lt = l.trim();
    if (/^Translated from\s+\S/i.test(lt) && /(Vol\.|pp\.|Ser\.|Series)/.test(lt) && lt.length < 160) {
      i++;
      continue;
    }
    out.push(l);
    i++;
  }
  return out.join("\n");
}

/** v0.11.16：跨页围栏规范化。阅读模式按页独立解析围栏（先切页再 renderSegment），
 *  AI 环境识别生成的围栏若跨过分页标记（第 1 页开、第 2 页才合），第 1 页块吞到页尾悬空、
 *  第 2 页的裸 ::: 闭合行被当普通段落漏出（用户实测「定理 1 跨页后 ::: 出现在阅读模式」）。
 *  这里在分页前把跨页围栏改写成 .cont 续块约定：标记前补闭合、标记后同 kind + .cont 重开
 *  （与环境识别自己的跨页续块同口径）。md 本身对 Pandoc 合法，此步只为分页渲染服务。 */
function normalizeCrossPageFences(md: string): string {
  const MARK = /^\s*<!--\s*page\s+\d+\s+of\s+\d+\s*-->\s*$/;
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  // 开围栏栈：冒号数（嵌套层级判定）+ 重开用的续块行
  const stack: { cols: number; reopen: string }[] = [];
  for (const line of lines) {
    if (MARK.test(line) && stack.length) {
      for (const s of [...stack].reverse()) out.push(":".repeat(s.cols));
      out.push(line);
      for (const s of stack) out.push(s.reopen);
      continue;
    }
    out.push(line);
    const fk = fenceKind(line);
    if (fk) {
      // 同行自闭合（`::: {.abstract} ABSTRACT. … :::`）不进栈
      if (!line.trim().endsWith(":::")) {
        // v0.11.17：重开统一走 fenceParse.fenceOpenerString；.cont 无条件补（分页后重开即续块）
        stack.push({ cols: fk.cols, reopen: fenceOpenerString({ ...fk, cont: true }) });
      }
      continue;
    }
    // v0.11.17：开层判定失败后的闭合候选统一走 fenceParse.colonRunAtStart
    const cols = colonRunAtStart(line);
    if (cols !== null) {
      while (stack.length && stack[stack.length - 1].cols <= cols) stack.pop();
    }
  }
  return out.join("\n");
}

const MENTION_RE = /(^|[^A-Za-z0-9@])@([A-Za-z0-9][A-Za-z0-9_-]*)(\uff08[^\uff09]*\uff09)?/g;

function applyMentions(html: string): string {
  return html.replace(
    MENTION_RE,
    (_all, pre: string, slug: string, label: string) =>
      `${pre}<span class="md-mention" data-mention="${slug}">@${slug}${label ?? ""}</span>`,
  );
}

interface PaperPageSrc {
  no: number;
  total: number;
  src: string;
}

interface PaperBuild {
  entries: ReturnType<typeof extractReferences>["entries"];
  keys: Set<string>;
  useMdast: boolean;
  hasPages: boolean;
  symbols: PaperSymbols;
  ctx: Ctx;
  labels: LabelInfo;
  pageSrcs: PaperPageSrc[];
  tailStripped: { md: string; labels: LabelInfo } | null;
}

/** 文本级准备：归一化 / 引用提取 / 分页切分 / 尾部（文末独立章节）预处理。 */
function preparePaperBuild(text: string): PaperBuild {
  const { body: rawBody } = splitFrontMatter(text);
  const { body: body0, entries, tail } = extractReferences(stripStrayMetaBlocks(stripFusionWrapper(rawBody)));
  // v0.10.80：渲染期不再做公式自动识别（孤儿编号行 / $$ 块首 (N) / 行内编号提升 / 正文 (N)→@eq）。
  // 用户定案精简：没加 {#eq:…} 标签的公式一律原样渲染；编号与引用一律以转换期写进 md 的
  // {#eq:auto-N} / (@eq:auto-N) 为准（标签剥离见 stripLabels，编号显示与引用回填见 postProcessPaper）。
  // 旧稿残留的孤儿 (N) 行会按普通文本显示；重新转换即由转换管线清理（其标注逻辑保留）。
  // v0.11.44：链首先转 `\(...\)`/`\[...\]` → `$`/`$$`——不然后续所有按 `$$` 分段/计数的
  // _pass（unwrapMathCitations、sanitizeLegacyArtifacts 开合态、normalizeDisplayMath）都会
  // 从 `\[` 处起整体错位（用户实测：同篇笔记前两页 $$ 正常、后两页 \[ 全裸）。
  // v0.11.67：开启 mdast 归一化层时上述转换整体在树上完成（见 mdastNormalize.ts），
  // 旧 convertLatexDelims 行状态机与 sanitizeLegacyArtifacts 规则 4 跳过（开关回滚时照旧）。
  const keys = new Set(entries.map((e) => e.key));
  const useMdast = mdastNormalizeEnabled();
  const body1 = useMdast ? normalizeViaMdast(body0) : body0;
  const body = autoEquationRefs(
    sanitizeLegacyArtifacts(
      unwrapMathCitations(repairKeyCitations(useMdast ? body1 : convertLatexDelims(body1), keys)),
      { skipMathRepair: useMdast }
    )
  );
  const { md, labels } = stripLabels(body);
  // v0.11.16：跨页围栏 → .cont 续块改写（必须在分页切页之前做）
  const mdPaged = normalizeCrossPageFences(md);
  const symbols: PaperSymbols = { targets: new Map(), cites: new Map(), outline: [] };
  const ctx = new Ctx(entries, symbols.targets);
  // 整篇已归一化：分段渲染跳过逐页重复 mdast 往返（大文献首屏提速的关键之一）。
  ctx.skipNorm = useMdast;

  const firstMark = mdPaged.match(/<!--\s*page\s+\d+\s+of\s+(\d+)\s*-->/i);
  const total = firstMark ? parseInt(firstMark[1], 10) || 1 : 1;

  const pageSrcs: PaperPageSrc[] = [];
  const parts = mdPaged.split(/^<!--\s*page\s+(\d+)\s+of\s+(\d+)\s*-->\s*$/im);
  if (parts.length === 1) {
    pageSrcs.push({ no: 1, total: 1, src: mdPaged });
  } else {
    if (parts[0].trim()) {
      pageSrcs.push({ no: 1, total, src: parts[0] });
    }
    for (let k = 1; k + 2 < parts.length; k += 3) {
      const no = parseInt(parts[k], 10) || pageSrcs.length + 1;
      pageSrcs.push({ no, total: parseInt(parts[k + 1], 10) || total, src: parts[k + 2] ?? "" });
    }
  }

  // v0.12.41：参考文献区后面的独立章节（融合稿的「## 读书笔记」）走同一套正文管线，
  // 在参考文献列表之后渲染，不参与文献条目编号。
  let tailStripped: { md: string; labels: LabelInfo } | null = null;
  if (tail?.trim()) {
    const tail1 = useMdast ? normalizeViaMdast(tail) : tail;
    const tailBody = autoEquationRefs(
      sanitizeLegacyArtifacts(
        unwrapMathCitations(repairKeyCitations(useMdast ? tail1 : convertLatexDelims(tail1), keys)),
        { skipMathRepair: useMdast }
      )
    );
    tailStripped = stripLabels(tailBody);
  }

  return { entries, keys, useMdast, hasPages: parts.length > 1, symbols, ctx, labels, pageSrcs, tailStripped };
}

function renderPaperPage(b: PaperBuild, ps: PaperPageSrc): PaperPage {
  b.ctx.currentPage = ps.no;
  const html = applyMentions(renderSegment(ps.src, b.ctx));
  return { no: ps.no, total: ps.total, html };
}

function makePartialDoc(b: PaperBuild, pages: PaperPage[]): PaperDoc {
  const doc: PaperDoc = { pages: pages.slice(), symbols: b.symbols, hasPages: b.hasPages, complete: false };
  // 标签与 DOM 后处理需要的信息挂在内部字段（postProcessPaper 用）
  (doc as PaperDoc & { __labels: LabelInfo; __ctx: Ctx }).__labels = b.labels;
  (doc as PaperDoc & { __labels: LabelInfo; __ctx: Ctx }).__ctx = b.ctx;
  return doc;
}

/** 全部页渲染完毕后的收尾：尾部章节、参考文献、mention 气泡与内部字段。 */
function finishPaperBuild(b: PaperBuild, pagesIn: PaperPage[]): PaperDoc {
  const pages = pagesIn.slice();
  let tailHtml = "";
  if (b.tailStripped?.md.trim()) {
    const tl = b.tailStripped.labels;
    b.labels.eqs.push(...tl.eqs);
    b.labels.figs.push(...tl.figs);
    b.labels.tbls.push(...tl.tbls);
    b.labels.secs.push(...tl.secs);
    const lastPage = pages[pages.length - 1];
    if (lastPage) {
      b.ctx.currentPage = lastPage.no;
      tailHtml = applyMentions(renderSegment(normalizeCrossPageFences(b.tailStripped.md), b.ctx));
    }
  }
  b.symbols.outline = b.ctx.outline;

  // v0.10.31：参考文献区此前只进悬浮卡、正文里被整条删除——现在渲染到末页尾部
  let refsHtml = "";
  if (b.entries.length) {
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // v0.10.34：条目按引用顺序编号（与正文悬浮卡里的 [n] 一致）；未被引用的条目按顺序补号。
    // 作者-年份制的 key（W93 等）以弱样式保留在编号后，便于对照原文；数字合成的 ref-N key 不显示。
    refsHtml =
      `<section class="paper-refs"><h2 class="paper-refs-title">参考文献</h2><div class="paper-ref-list">` +
      b.entries
        .map((e) => {
          const n = b.ctx.citeNo(e.key);
          const synthetic = /^ref-\d+$/.test(e.key);
          // v0.10.36：编号与 key 都挂 xref + data-cite——悬停文献区编号/key 与正文引用一样出悬浮卡
          const keyHtml = synthetic ? "" : `<span class="paper-ref-key xref" data-cite="${escAttr(e.key)}">[${esc(e.key)}]</span> `;
          return `<div class="paper-ref" data-ref-key="${esc(e.key)}"><span class="paper-ref-no xref" data-cite="${escAttr(e.key)}">[${n}]</span> ${keyHtml}${esc(e.text)}</div>`;
        })
        .join("") +
      `</div></section>`;
  }
  const last = pages[pages.length - 1];
  if (last && (refsHtml || tailHtml)) {
    pages[pages.length - 1] = { ...last, html: last.html + refsHtml + tailHtml };
  }
  const doc: PaperDoc = { pages, symbols: b.symbols, hasPages: b.hasPages, complete: true };
  // 标签与 DOM 后处理需要的信息挂在内部字段（postProcessPaper 用）
  (doc as PaperDoc & { __labels: LabelInfo; __ctx: Ctx }).__labels = b.labels;
  (doc as PaperDoc & { __labels: LabelInfo; __ctx: Ctx }).__ctx = b.ctx;
  return doc;
}

// 已完成的分页文档 LRU：切回同一文档/视图模式时直接复用（按 HTML 字符总量限内存）。
const PAPER_CACHE = new LruCache<string, PaperDoc>(3, 16_000_000);
function paperDocCost(doc: PaperDoc): number {
  let n = 0;
  for (const p of doc.pages) n += p.html.length;
  return n;
}

export function renderPaper(text: string): PaperDoc {
  const hit = PAPER_CACHE.get(text);
  if (hit) return hit;
  const b = preparePaperBuild(text);
  const pages: PaperPage[] = [];
  for (const ps of b.pageSrcs) pages.push(renderPaperPage(b, ps));
  const doc = finishPaperBuild(b, pages);
  PAPER_CACHE.set(text, doc, paperDocCost(doc));
  return doc;
}

export interface PaperStreamHandle {
  /** 同步可用的首屏文档（多页时为首页部分结果；缓存命中时为完整文档）。 */
  doc: PaperDoc;
  cancel(): void;
}

const STREAM_BUDGET_MS = 10;
const STREAM_EMIT_GAP_MS = 120;

/**
 * 流式分页渲染（借鉴 Oryx 的「先首屏、后台补齐」）：
 * 多页文档同步只渲染第一页立即返回，其余页在空闲切片里按时间预算补齐；
 * 每批通过 onUpdate 推送部分 doc（complete=false），全部完成后推送 complete=true。
 * 单页文档与缓存命中直接返回完整结果。
 */
export function streamPaper(
  text: string,
  onUpdate: (doc: PaperDoc, complete: boolean) => void,
  opts?: { budgetMs?: number },
): PaperStreamHandle {
  const hit = PAPER_CACHE.get(text);
  if (hit) {
    onUpdate(hit, true);
    return { doc: hit, cancel() {} };
  }
  const b = preparePaperBuild(text);
  const pages: PaperPage[] = [];
  const first = b.pageSrcs[0];
  if (first) pages.push(renderPaperPage(b, first));

  if (b.pageSrcs.length <= 1) {
    const doc = finishPaperBuild(b, pages);
    PAPER_CACHE.set(text, doc, paperDocCost(doc));
    onUpdate(doc, true);
    return { doc, cancel() {} };
  }

  const budget = Math.max(1, opts?.budgetMs ?? STREAM_BUDGET_MS);
  let idx = 1;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEmit = Date.now();
  const firstDoc = makePartialDoc(b, pages);

  const step = () => {
    timer = null;
    if (cancelled) return;
    const started = Date.now();
    while (idx < b.pageSrcs.length && Date.now() - started < budget) {
      pages.push(renderPaperPage(b, b.pageSrcs[idx++]));
    }
    if (idx < b.pageSrcs.length) {
      if (Date.now() - lastEmit >= STREAM_EMIT_GAP_MS) {
        lastEmit = Date.now();
        onUpdate(makePartialDoc(b, pages), false);
      }
      timer = setTimeout(step, 0);
      return;
    }
    const doc = finishPaperBuild(b, pages);
    PAPER_CACHE.set(text, doc, paperDocCost(doc));
    onUpdate(doc, true);
  };
  timer = setTimeout(step, 0);
  return {
    doc: firstDoc,
    cancel() {
      cancelled = true;
      if (timer) clearTimeout(timer);
    },
  };
}

// ---------- 阶段 B：DOM 后处理（编号 / 绑定 / 回填 / 折叠 / 符号表） ----------

/**
 * 在浏览器 DOM 上完成后处理：
 *  - 公式顺序编号 (1)(2)…，含 \tag 的跳过；{#eq:x} 按序绑定到最近的前一个 display 公式
 *  - 图片顺序编号 图1 图2…，{#fig:x} 按序绑定；表格同理
 *  - 标题章节编号 1 / 1.1 …，{#sec:x} 按序绑定
 *  - 回填所有 .xref 占位（含前向引用）
 *  - 章节折叠结构（heading 后续兄弟包进 section）
 *  - 代码块加折叠头
 * 返回更新后的 symbols。
 */
export function postProcessPaper(doc: PaperDoc, rootEls: HTMLElement[]): PaperSymbols {
  const ctx = (doc as PaperDoc & { __ctx: Ctx }).__ctx;
  const targets = doc.symbols.targets;
  const cites = doc.symbols.cites;

  // 章节编号计数器（按层级）
  const secCounters: number[] = [];
  let eqCount = 0;
  let figCount = 0;
  let tblCount = 0;

  // 标题层级归一化：以全文最小标题层级作为第 1 级，
  // 避免 MinerU 转换稿（章节从 h2 起）编号出现 ".1" 这类残缺数字
  let minLvl = 6;
  for (const rootEl of rootEls) {
    for (const h of Array.from(rootEl.querySelectorAll("h1,h2,h3,h4,h5,h6"))) {
      minLvl = Math.min(minLvl, parseInt(h.tagName[1], 10));
    }
  }

  // —— 统一 TreeWalker：公式 / 图片 / 表格 / 章节 按文档顺序编号，标记绑定到最近的同类元素 ——
  for (let p = 0; p < rootEls.length; p++) {
    const rootEl = rootEls[p];
    const pageNo = doc.pages[p]?.no ?? p + 1;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as HTMLElement;
        if (el.classList.contains("katex-display")) return NodeFilter.FILTER_ACCEPT;
        if (el.hasAttribute("data-eq-label") || el.hasAttribute("data-fig-label") ||
            el.hasAttribute("data-tbl-label") || el.hasAttribute("data-sec-label")) return NodeFilter.FILTER_ACCEPT;
        if (/^H[1-6]$/.test(el.tagName)) return NodeFilter.FILTER_ACCEPT;
        if (el.tagName === "IMG") return NodeFilter.FILTER_ACCEPT;
        if (el.tagName === "TABLE") return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      },
    });
    const lastAnchor: Record<string, string> = {}; // type → 最近元素锚点
    const lastHtml: Record<string, string> = {};
    const staleMarkers: HTMLElement[] = []; // 遍历后统一移除（遍历中删当前节点会截断 TreeWalker）
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const el = node as HTMLElement;
      // 公式（v0.10.73：不预先打顺序号——编号在标签绑定时决定：
      //   auto-N 标签 → 显示 PDF 原编号 N；语义标签 → 顺序编号；无标签 → 保持无编号，与 PDF 一致）
      if (el.classList.contains("katex-display")) {
        const host = el; // 编号挂在 display 元素自身（它可能是页面根的直接子节点）
        if (!host.id) host.id = `eq-a-${++eqCount}`;
        host.classList.add("eq-block");
        const anchor = host.id;
        lastAnchor.eq = anchor;
        lastHtml.eq = host.outerHTML;
        if (host.querySelector(".eqno")) {
          const no = host.querySelector(".eqno")?.textContent?.match(/\d+/)?.[0] ?? "";
          if (no) targets.set(`__eq_ord_${no}`, { no, anchor, html: lastHtml.eq, page: pageNo });
        }
        continue;
      }
      // 标签标记：绑定到最近的同类元素
      const eqL = el.getAttribute("data-eq-label");
      if (eqL && lastAnchor.eq) {
        const hostEl = rootEl.querySelector(`#${CSS.escape(lastAnchor.eq)}`);
        if (hostEl) {
          const autoM = eqL.match(/^auto-(\d{1,2}[a-z]?'?)$/);
          let eqno = hostEl.querySelector(".eqno");
          let no: string;
          if (autoM) {
            // PDF 原编号优先：标签名里的 N 就是 PDF 序号，直接盖上——
            // 消除「公式体内硬编号 + 顺序计数」造成的双重编号
            no = autoM[1];
            if (!eqno) {
              eqno = document.createElement("span");
              eqno.className = "eqno";
              hostEl.appendChild(eqno);
            }
            eqno.textContent = `(${no})`;
          } else if (eqno) {
            no = eqno.textContent?.match(/\d+/)?.[0] ?? "";
          } else {
            // 语义标签（手写 {#eq:euler} 等）：维持顺序编号
            eqCount++;
            no = `${eqCount}`;
            eqno = document.createElement("span");
            eqno.className = "eqno";
            eqno.textContent = `(${no})`;
            hostEl.appendChild(eqno);
          }
          lastHtml.eq = hostEl.outerHTML;
          if (no) targets.set(`__eq_ord_${no}`, { no, anchor: lastAnchor.eq, html: lastHtml.eq, page: pageNo });
          targets.set(`eq:${eqL}`, { no, anchor: lastAnchor.eq, html: lastHtml.eq, page: pageNo });
        }
        staleMarkers.push(el);
        continue;
      }
      const figL = el.getAttribute("data-fig-label");
      if (figL && lastAnchor.fig) {
        targets.set(`fig:${figL}`, { no: `${figCount}`, anchor: lastAnchor.fig, html: lastHtml.fig, page: pageNo });
        staleMarkers.push(el);
        continue;
      }
      const tblL = el.getAttribute("data-tbl-label");
      if (tblL && lastAnchor.tbl) {
        targets.set(`tbl:${tblL}`, { no: `${tblCount}`, anchor: lastAnchor.tbl, html: lastHtml.tbl, page: pageNo });
        staleMarkers.push(el);
        continue;
      }
      const secL = el.getAttribute("data-sec-label");
      if (secL) {
        const h = el.closest("h1,h2,h3,h4,h5,h6") as HTMLElement | null;
        if (h) {
          targets.set(`sec:${secL}`, { no: h.dataset.secNo ?? "", anchor: h.id, html: h.textContent ?? "", page: pageNo });
          staleMarkers.push(el);
        }
        continue;
      }
      // 图片
      if (el.tagName === "IMG") {
        figCount++;
        const anchor = `fig-a-${figCount}`;
        el.id = anchor;
        lastAnchor.fig = anchor;
        lastHtml.fig = el.outerHTML;
        const cap = el.closest("p")?.querySelector("em");
        if (cap && !cap.previousElementSibling?.classList.contains("figno")) {
          const fn = document.createElement("span");
          fn.className = "figno";
          fn.textContent = `图 ${figCount} `;
          cap.parentElement?.insertBefore(fn, cap);
        }
        continue;
      }
      // 表格
      if (el.tagName === "TABLE") {
        tblCount++;
        const anchor = `tbl-a-${tblCount}`;
        el.id = anchor;
        lastAnchor.tbl = anchor;
        lastHtml.tbl = el.outerHTML;
        continue;
      }
      // 标题：章节编号（内部供 § 引用，不在标题前显示徽章）+ 锚点
      if (/^H[1-6]$/.test(el.tagName)) {
        const lvl = parseInt(el.tagName[1], 10) - minLvl + 1;
        secCounters[lvl - 1] = (secCounters[lvl - 1] ?? 0) + 1;
        secCounters.length = lvl;
        const no = secCounters.slice(0, lvl).join(".");
        el.dataset.secNo = no;
        if (!el.id) el.id = `sec-a-${no}`;
      }
    }
    for (const m of staleMarkers) m.remove();
  }

  // —— 回填 .xref 占位 ——
  for (const rootEl of rootEls) {
    const xrefs = Array.from(rootEl.querySelectorAll<HTMLElement>(".xref"));
    for (const x of xrefs) {
      // v0.10.36：文献区编号/key 是展示文本（[n] / [W93]），不做 xref 回填改写
      if (x.closest(".paper-ref")) continue;
      const cite = x.dataset.cite;
      if (cite) {
        const keys = cite.split(";").filter(Boolean);
        const labels = keys.map((k) => {
          const n = ctx.citeNos.get(k);
          return n ? `${n}` : k;
        });
        x.textContent = `[${labels.join(", ")}]`;
        continue;
      }
      const ref = x.dataset.ref;
      if (!ref) continue;
      // v0.10.92：公式引用占位外层的字面括号要回收——正文 (N) 被 token 化成
      // (…xref…) 后，回填又带上自己的括号，显示成 ((1))（Dubrovin–Novikov 1984 实测）。
      // 这对手写 ([@eq:x]) / 转换产物 (@eq:auto-N) 两种来源都生效。
      const unwrapEqParens = () => {
        if (!ref.startsWith("eq:")) return;
        const prev = x.previousSibling;
        const next = x.nextSibling;
        const pt = prev && prev.nodeType === 3 ? prev.textContent ?? "" : "";
        const nt = next && next.nodeType === 3 ? next.textContent ?? "" : "";
        if (prev && next && pt.endsWith("(") && nt.startsWith(")")) {
          prev.textContent = pt.slice(0, -1);
          next.textContent = nt.slice(1);
        }
      };
      const t = targets.get(ref);
      // v0.11.72：data-from 限定符 = 另一篇论文的块——阅读模式不绑本文件同名标签（防误绑）
      if (t && !x.dataset.from) {
        const type = ref.split(":")[0];
        const lab = REF_TYPE_LABEL[type] ?? type;
        const labelTxt = type === "eq" ? `(${t.no})` : type === "sec" ? `§${t.no}` : `${lab} ${t.no}`;
        const a = document.createElement("a");
        a.className = x.className;
        a.href = `#${t.anchor}`;
        a.dataset.ref = ref;
        a.dataset.anchor = t.anchor;
        a.textContent = labelTxt;
        unwrapEqParens();
        // v0.11.72：方括号形态的块引用（[@thm:x]）绑定后回收字面方括号 → 「定理 2」
        if (x.dataset.bracket === "1" && !ref.startsWith("eq:")) {
          const prevB = x.previousSibling;
          const nextB = x.nextSibling;
          const ptB = prevB && prevB.nodeType === 3 ? prevB.textContent ?? "" : "";
          const ntB = nextB && nextB.nodeType === 3 ? nextB.textContent ?? "" : "";
          if (prevB && nextB && ptB.endsWith("[") && ntB.startsWith("]")) {
            prevB.textContent = ptB.slice(0, -1);
            nextB.textContent = ntB.slice(1);
          }
        }
        x.replaceWith(a);
      } else if (ref.startsWith("eq:auto-")) {
        // v0.10.73：auto-N 的 N 即 PDF 原编号——即使标签绑定缺席（公式块缺失/跨段），
        // 也按 PDF 编号显示，不留 [@eq:auto-N] 占位残字
        const autoNo = ref.slice("eq:auto-".length).match(/^\d{1,2}[a-z]?'?$/)?.[0];
        if (autoNo) {
          const s = document.createElement("span");
          s.className = x.className;
          s.textContent = `(${autoNo})`;
          unwrapEqParens();
          x.replaceWith(s);
        }
      }
      // 其余未解析的引用保留占位文本（可后期在「引用健康度」里列出）
    }
  }

  // —— 文献符号表 ——
  for (const [key, n] of ctx.citeNos) {
    const text = ctx.refTexts.get(key);
    if (text) cites.set(key, { no: n, text, page: 0 });
  }

  // —— 章节折叠结构：栈式嵌套，每个标题的后续兄弟包进 <section class="fold-sec"> ——
  for (const rootEl of rootEls) {
    const stack: { lvl: number; sec: HTMLElement; head: HTMLElement }[] = [];
    for (const child of Array.from(rootEl.childNodes)) {
      const hm = child.nodeType === 1 ? (child as HTMLElement).tagName.match(/^H([1-6])$/) : null;
      if (hm) {
        const lvl = parseInt(hm[1], 10);
        while (stack.length && stack[stack.length - 1].lvl >= lvl) stack.pop();
        const sec = document.createElement("section");
        sec.className = "fold-sec";
        sec.dataset.lvl = `${lvl}`;
        if (stack.length) stack[stack.length - 1].sec.appendChild(sec);
        else rootEl.insertBefore(sec, child);
        sec.appendChild(child); // 标题进 section 头
        const head = child as HTMLElement;
        const btn = document.createElement("button");
        btn.className = "fold-btn";
        btn.title = "折叠/展开本节";
        head.insertBefore(btn, head.firstChild);
        stack.push({ lvl, sec, head });
      } else if (stack.length) {
        stack[stack.length - 1].sec.appendChild(child);
      }
    }
  }

  // —— 代码块折叠头 ——
  for (const rootEl of rootEls) {
    for (const pre of Array.from(rootEl.querySelectorAll("pre"))) {
      if (pre.parentElement?.classList.contains("fold-code")) continue;
      // CAS 块（.cas-block）自带结构（代码预览 + 输出区 + 运行按钮），不套折叠头，避免拆散原子岛
      if (pre.closest(".cas-block")) continue;
      const wrap = document.createElement("div");
      wrap.className = "fold-code";
      pre.parentNode?.insertBefore(wrap, pre);
      const bar = document.createElement("div");
      bar.className = "fold-code-bar";
      bar.innerHTML = '<span class="fold-code-label">代码</span><button class="fold-btn" title="折叠/展开"></button>';
      wrap.appendChild(bar);
      wrap.appendChild(pre);
      const lines = pre.textContent?.split("\n").length ?? 0;
      if (lines > 15) wrap.classList.add("is-folded");
    }
  }

  // —— 回填区块类目标的悬浮快照（renderBlock 阶段只登记了锚点与编号） ——
  for (const t of targets.values()) {
    if (t.html === "" && t.anchor) {
      for (const rootEl of rootEls) {
        const el = rootEl.querySelector(`#${CSS.escape(t.anchor)}`);
        if (el) {
          t.html = el.outerHTML;
          break;
        }
      }
    }
  }

  // v0.12.34：目录（Contents）条目 → 页内链接（点击跳转 + 悬浮页预览）
  enhanceTocLinks(rootEls);

  return doc.symbols;
}

// —— v0.12.34：目录条目识别与链接 ——
// 导入的转存稿里目录通常是纯文本（“2.1 标题 … 13”）。这里在渲染后（不改源文件）
// 识别 Contents/目录 区块，把条目变成可点击链接；点击找正文同名小节，悬浮显示目标页摘要。

const TOC_HEAD_RE = /^(?:contents|table\s*of\s*contents|目\s*录)[.。:：]?$/i;

interface TocTarget {
  sec: string | null;
  title: string;
  page: number | null;
}

/** 标题归一化：去掉前导编号与空白/标点，仅用于同名匹配 */
function tocNormTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/^\s*\d+(?:\.\d+)*[.、]?\s*/, "")
    .replace(/[\s.,:;·…\-—_()（）[\]【】]+/g, "");
}

/** 解析目录条目：`2.1 标题 5` / `4.1 标题 ..... 13` / `References 30` / 无页码的 `5 标题` */
function parseTocEntry(text: string): TocTarget | null {
  const t = text.replace(/\u00a0/g, " ").trim();
  if (!t || t.length > 160) return null;
  const withPage = t.match(/^(?:(\d+(?:\.\d+)*)[.、]?\s+)?(.+?)\s+(?:[.·…\u2026]{1,}\s*)?(\d{1,3})$/);
  if (withPage) {
    const sec = withPage[1] ?? null;
    const title = withPage[2].replace(/[.·…\u2026]{2,}\s*$/, "").trim();
    const page = Number(withPage[3]);
    if (title.length >= 2 && Number.isFinite(page) && page > 0) {
      return { sec, title, page };
    }
  }
  // 有些目录条目的页码在转换中丢失：仅接受带章节编号的行，避免误伤正文
  const noPage = t.match(/^(\d+(?:\.\d+)*)[.、]?\s+(\S.*)$/);
  if (noPage) {
    const title = noPage[2].trim();
    if (title.length >= 2) return { sec: noPage[1], title, page: null };
  }
  return null;
}

/** 在正文标题里找目录对应的目标：编号优先，标题同名兜底 */
function findTocHeading(pages: HTMLElement[], target: TocTarget): HTMLElement | null {
  const heads = pages.flatMap((pg) => Array.from(pg.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")));
  if (target.sec) {
    for (const h of heads) {
      const m = (h.textContent ?? "").trim().match(/^(\d+(?:\.\d+)*)[.、]?\s+\S/);
      if (m && m[1] === target.sec) return h;
    }
  }
  const want = tocNormTitle(target.title);
  if (!want) return null;
  for (const h of heads) {
    const got = tocNormTitle(h.textContent ?? "");
    if (got && (got === want || got.startsWith(want) || want.startsWith(got))) return h;
  }
  return null;
}

function tocPageOf(pages: HTMLElement[], target: TocTarget): HTMLElement | null {
  const heading = findTocHeading(pages, target);
  const page = heading?.closest<HTMLElement>(".paper-page");
  if (page) return page;
  if (target.page == null) return null;
  return (
    pages
      .map((pg) => pg.closest<HTMLElement>(".paper-page"))
      .find((p) => Number(p?.getAttribute("data-page-no")) === target.page) ?? null
  );
}

function jumpToTocTarget(pages: HTMLElement[], target: TocTarget): void {
  const heading = findTocHeading(pages, target);
  const pageEl = tocPageOf(pages, target);
  const el = heading ?? pageEl?.querySelector<HTMLElement>(".paper-page-body") ?? null;
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  el.classList.add("pb-toc-flash");
  window.setTimeout(() => el.classList.remove("pb-toc-flash"), 1200);
}

// 悬浮预览卡（全文档单例；主题色从目标页读取，避免 body 上取不到 paper 变量）
let tocTipEl: HTMLElement | null = null;
function hideTocTip(): void {
  if (tocTipEl) tocTipEl.style.display = "none";
}
function positionTocTip(ev: MouseEvent): void {
  if (!tocTipEl || tocTipEl.style.display === "none") return;
  const pad = 14;
  const w = tocTipEl.offsetWidth;
  const h = tocTipEl.offsetHeight;
  let x = ev.clientX + pad;
  let y = ev.clientY + pad;
  if (x + w > window.innerWidth - 8) x = ev.clientX - w - pad;
  if (y + h > window.innerHeight - 8) y = ev.clientY - h - pad;
  tocTipEl.style.left = `${Math.max(8, x)}px`;
  tocTipEl.style.top = `${Math.max(8, y)}px`;
}
function showTocTip(pages: HTMLElement[], entry: HTMLElement, target: TocTarget): void {
  if (!tocTipEl || !tocTipEl.isConnected) {
    tocTipEl = document.createElement("div");
    tocTipEl.className = "pb-toc-tip";
    document.body.appendChild(tocTipEl);
  }
  const tip = tocTipEl;
  const heading = findTocHeading(pages, target);
  const pageEl = tocPageOf(pages, target);
  const pageNo = pageEl?.getAttribute("data-page-no") ?? (target.page != null ? String(target.page) : "");
  const bodyEl = pageEl?.querySelector<HTMLElement>(".paper-page-body");
  let excerpt = (bodyEl?.textContent ?? "").replace(/\s+/g, " ").trim();
  const htext = (heading?.textContent ?? "").replace(/\s+/g, " ").trim();
  if (htext) {
    const at = excerpt.indexOf(htext);
    if (at > 0) excerpt = excerpt.slice(at);
  }
  excerpt = excerpt.slice(0, 160);
  const label = [target.sec ? `§${target.sec}` : "", pageNo ? `第 ${pageNo} 页` : ""].filter(Boolean).join(" · ") || "目录";
  tip.innerHTML =
    `<div class="pb-toc-tip-head">${escapeHtml(label)}</div>` +
    `<div class="pb-toc-tip-title">${escapeHtml(target.title)}</div>` +
    (excerpt ? `<div class="pb-toc-tip-body">${escapeHtml(excerpt)}…</div>` : "") +
    `<div class="pb-toc-tip-foot">${heading ? "点击跳到该小节" : "点击跳到该页"}</div>`;
  const cs = getComputedStyle(pageEl ?? entry);
  tip.style.background = cs.getPropertyValue("--paper-card").trim() || "#fffdf8";
  tip.style.color = cs.getPropertyValue("--paper-ink").trim() || "#1c1a17";
  tip.style.borderColor = cs.getPropertyValue("--paper-hairline").trim() || "rgba(60,50,30,.14)";
  tip.style.display = "block";
}

/** HTML 转义（目标文本来自转存稿，防注入破坏浮窗） */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 把块元素按 <br> 拆成目录行（MinerU 目录常是一段多行，靠软换行分隔） */
function tocLinesOf(el: HTMLElement): { nodes: Node[]; text: string }[] {
  const lines: { nodes: Node[]; text: string }[] = [];
  let cur: Node[] = [];
  const flush = () => {
    const text = cur.map((n) => n.textContent ?? "").join("").trim();
    if (text) lines.push({ nodes: cur, text });
    cur = [];
  };
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType === 1 && (n as HTMLElement).tagName === "BR") {
      flush();
      continue;
    }
    cur.push(n);
  }
  flush();
  return lines;
}

function enhanceTocLinks(rootEls: HTMLElement[]): void {
  if (!rootEls.length) return;
  hideTocTip();
  // 按文档顺序拍平叶子块（跳过包着块级子元素的容器，避免目录条目重复计数）
  const flat: HTMLElement[] = [];
  for (const pg of rootEls) {
    for (const el of Array.from(pg.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,p,li"))) {
      if (el.querySelector(":scope > p, :scope > ul, :scope > ol, :scope > li, :scope > div, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > table, :scope > section, :scope > blockquote")) continue;
      flat.push(el);
    }
  }
  const start = flat.findIndex(
    (el) => /^H[1-6]$/.test(el.tagName) && TOC_HEAD_RE.test((el.textContent ?? "").trim()),
  );
  if (start < 0) return;
  const hits: { host: HTMLElement; nodes: Node[]; target: TocTarget }[] = [];
  for (let i = start + 1; i < flat.length; i++) {
    const el = flat[i];
    if (/^H[1-6]$/.test(el.tagName)) break; // 正文标题：目录区结束
    for (const line of tocLinesOf(el)) {
      const target = parseTocEntry(line.text);
      if (target) hits.push({ host: el, nodes: line.nodes, target });
    }
  }
  if (hits.length < 3) return; // 条目太少不当目录，避免误伤正文
  for (const { host, nodes, target } of hits) {
    const first = nodes[0];
    if (!first || !first.parentNode) continue;
    if ((first.parentElement as HTMLElement | null)?.closest("a")) continue;
    // 目录块取消段落首行缩进（否则每段第一行会比其余行多缩进）
    host.style.textIndent = "0";
    const span = document.createElement("span");
    span.className = "pb-toc-link";
    span.setAttribute("role", "link");
    span.tabIndex = 0;
    // 按章节层级缩进：1 → 齐左，1.1 → 一级缩进，1.1.1 → 二级缩进
    const depth = target.sec ? target.sec.split(".").length - 1 : 0;
    if (depth > 0) span.style.paddingLeft = `${(depth * 1.5).toFixed(1)}em`;
    span.dataset.tocSec = target.sec ?? "";
    span.dataset.tocPage = target.page != null ? String(target.page) : "";
    span.title = `跳转：${target.title}${target.page != null ? `（第 ${target.page} 页）` : ""}`;
    first.parentNode.insertBefore(span, first);
    for (const n of nodes) span.appendChild(n);
    span.addEventListener("mouseenter", () => showTocTip(rootEls, span, target));
    span.addEventListener("mousemove", positionTocTip);
    span.addEventListener("mouseleave", hideTocTip);
    span.addEventListener("click", () => jumpToTocTarget(rootEls, target));
    span.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      ev.preventDefault();
      jumpToTocTarget(rootEls, target);
    });
  }
}
