// v0.11.72 块引用（定理块标签）前向解析
// 存储语法（与 Pandoc 交叉引用同构）：
//  - 围栏标签：::: {.theorem #thm:main}（fenceParse 早支持解析，本模块做索引与 chip 绑定）
//  - 高亮标签：**文字** {#hl:key}
//  - 引用：[@thm:main]（本文件 → 上下文论文 literature/<slug>/paper.md 三层解析）
//         [@slug#thm:main]（显式论文/文件限定）
// 反向链接（哪些笔记引用了本文档的哪个块）由 Rust note_cards + 被引卡片栏承担（v0.10.55），
// 本模块只管前向：索引 → chip 显示编号 → 悬停浮窗 → 点击跳转。
import { fenceKind, bareCloseCols, BLOCK_KINDS } from "./fenceParse";
import { ENV_PREFIX, matchBlockStart, envBlockEnd } from "./fenceParse";
import { isLiteratureDisplayRel } from "./bundleNames";
import { bundleBase } from "./bundleNames";
import { projList, projRead } from "./bridge";
import type { FsItem } from "./types";
import { renderMdHtml } from "./markdownRender";

export interface BlockLabelInfo {
  /** "thm:main" / "hl:key" */
  key: string;
  /** 限定名：literature/<slug>/paper.md → slug；其他文件 → rel */
  qual: string;
  /** fence kind 或 "hl" */
  kind: string;
  /** 显示文本："定理 2" / 高亮文字（截断 30 字） */
  no: string;
  /** 所在文件 rel */
  rel: string;
  /** 块起始行号（排序用） */
  line: number;
  /** 块内容 markdown（浮窗用） */
  contentMd: string;
}

/** rel → 限定名：论文显示/融合主稿（<base>.md，兼容旧 -fusion/paper）用 slug，其余用 rel */
export function qualOfRel(rel: string): string {
  const m = rel.match(/^literature\/([^/]+)\//i);
  return m && isLiteratureDisplayRel(rel) ? bundleBase(m[1]) : rel;
}

/**
 * 扫描单个 md 文本的块标签。编号口径与 paper.ts renderBlock 严格一致：
 * 围栏块原文编号优先（环境头 matchBlockStart），无编号才按种类顺序计数；
 * .cont 续块/标题/摘要块不参与计数（renderBlock 同口径）。
 * 启发式段落标签（"Theorem 2.1. … {#thm:x}" 行尾形态）只登记不计数——
 * 其吞并边界在渲染层，索引层完整复刻会漂移；这类块通常自带编号，显示够用。
 */
export function scanBlockLabels(rel: string, text: string): BlockLabelInfo[] {
  const lines = text.split(/\r?\n/);
  const out: BlockLabelInfo[] = [];
  const counters: Record<string, number> = {};
  const qual = qualOfRel(rel);
  let i = 0;
  while (i < lines.length) {
    const fk = fenceKind(lines[i]);
    if (fk) {
      const sameLine = lines[i].trim().match(/^:{3,}\s*\{[^}]*\}\s*(.+)$/);
      const inner: string[] = [];
      let closed = false;
      let j = i + 1;
      if (sameLine) {
        inner.push(sameLine[1].replace(/\s*:::\s*$/, ""));
        closed = true;
      } else {
        while (j < lines.length) {
          const cc = bareCloseCols(lines[j]);
          if (cc !== null && cc >= fk.cols) {
            closed = true;
            j++;
            break;
          }
          inner.push(lines[j]);
          j++;
        }
      }
      if (closed) {
        // 编号计数对无标签围栏同样推进（与 renderBlock 的 ctx.blockNo 同序）
        let no = "";
        if (!fk.cont) {
          const firstLine = (inner[0] ?? "").trim();
          const headBm = fk.label ? matchBlockStart(firstLine) : null;
          no = headBm?.no ?? "";
          if (!no && fk.kind !== "abstract" && fk.kind !== "title") {
            no = `${(counters[fk.kind] = (counters[fk.kind] ?? 0) + 1)}`;
          }
        }
        if (fk.label) {
          const zh = BLOCK_KINDS[fk.kind]?.zh ?? fk.kind;
          out.push({
            key: `${fk.label.type}:${fk.label.key}`,
            qual,
            kind: fk.kind,
            no: no ? `${zh} ${no}` : zh,
            rel,
            line: i,
            contentMd: inner.join("\n").trim(),
          });
        }
      }
      i = closed ? j : i + 1;
      continue;
    }
    // 高亮标签 **文字** {#hl:key}
    const hm = lines[i].match(/\*\*([^*]+)\*\*\s*\{#hl:([A-Za-z0-9_.-]+)\}/);
    if (hm) {
      const txt = hm[1].trim();
      out.push({
        key: `hl:${hm[2]}`,
        qual,
        kind: "hl",
        no: txt.length > 30 ? `${txt.slice(0, 30)}…` : txt,
        rel,
        line: i,
        contentMd: txt,
      });
    }
    i++;
  }
  // 启发式段落块标签（v0.11.76 升级）：
  //  ① 围栏外的环境头段落行尾显式标签 {#def:1} / {#def}（回填写入的，登记）；
  //  ② 无行尾标签但带原文编号的环境头（Definition 1.）→ 按编号登记 #def:1
  //     （与 paper.ts renderSegment / envBlocks.promoteEnvBlocks 口径一致）；
  //  ③ 围栏内正文行不算（fenceState 走查）。块体内部的环境头行跳过（envBlockEnd）。
  {
    let k = 0;
    let fenceCols = 0; // >0 = 在围栏内
    while (k < lines.length) {
      if (fenceCols > 0) {
        const cc = bareCloseCols(lines[k]);
        if (cc !== null && cc >= fenceCols) fenceCols = 0;
        k++;
        continue;
      }
      const fk = fenceKind(lines[k]);
      if (fk) {
        fenceCols = fk.cols;
        k++;
        continue;
      }
      const lm = lines[k].match(/\{#(thm|lem|cor|prop|def|ass|rem|eg|exa)(?::([A-Za-z0-9_.-]+))?\}\s*$/);
      const stripped = lm ? lines[k].slice(0, lm.index).trimEnd() : lines[k];
      const bm = matchBlockStart(stripped);
      if (lm) {
        if (bm) {
          const zh = BLOCK_KINDS[bm.kind]?.zh ?? bm.kind;
          out.push({
            key: `${lm[1]}:${lm[2] ?? lm[1]}`,
            qual,
            kind: bm.kind,
            no: bm.no ? `${zh} ${bm.no}` : zh,
            rel,
            line: k,
            contentMd: stripped,
          });
        }
        k++;
        continue;
      }
      if (bm && bm.no !== "") {
        const prefix = ENV_PREFIX[bm.kind];
        if (prefix) {
          const zh = BLOCK_KINDS[bm.kind]?.zh ?? bm.kind;
          out.push({
            key: `${prefix}:${bm.no}`,
            qual,
            kind: bm.kind,
            no: `${zh} ${bm.no}`,
            rel,
            line: k,
            contentMd: stripped,
          });
        }
        // 跳过整个块体（内部的环境头行不算新块）
        k = envBlockEnd(lines, k, bm);
        continue;
      }
      k++;
    }
  }
  return out;
}

// ---------- 项目级标签索引（内存缓存，bump 后重建） ----------

let indexGen = 0;
let indexCache: { root: string; gen: number; labels: BlockLabelInfo[] | null; loading: Promise<BlockLabelInfo[]> | null } = {
  root: "",
  gen: -1,
  labels: null,
  loading: null,
};

/** 项目内容变化（保存/导入/树变更）后调用：使缓存失效，下一次 getBlockLabels 重建 */
export function bumpBlockIndex(): void {
  indexGen++;
}

function flattenMd(items: FsItem[], prefix: string, out: string[]): string[] {
  for (const it of items) {
    const rel = prefix ? `${prefix}/${it.name}` : it.name;
    if (it.kind === "dir") flattenMd(it.children ?? [], rel, out);
    else if (/\.md$/i.test(it.name)) out.push(rel);
  }
  return out;
}

export async function getBlockLabels(root: string): Promise<BlockLabelInfo[]> {
  if (indexCache.root !== root || indexCache.gen !== indexGen) {
    indexCache = { root, gen: indexGen, labels: null, loading: null };
  }
  if (indexCache.labels) return indexCache.labels;
  indexCache.loading ??= (async () => {
    const labels: BlockLabelInfo[] = [];
    try {
      const tree = await projList(root);
      const files = flattenMd(tree, "", []);
      await Promise.all(
        files.map(async (f) => {
          try {
            labels.push(...scanBlockLabels(f, await projRead(root, f)));
          } catch {
            // 单个文件读失败不拖垮索引
          }
        }),
      );
    } catch {
      // 项目读失败：空索引（chip 全部走未解析兜底）
    }
    labels.sort((a, b) => a.rel.localeCompare(b.rel) || a.line - b.line);
    indexCache.labels = labels;
    indexCache.loading = null;
    return labels;
  })();
  return indexCache.loading;
}

// ---------- 引用解析（三层链：本文件 → 上下文论文 → 显式限定） ----------

/** 笔记的上下文论文 slug：front matter refs 首个条目 → 正文第一个 @slug（交叉引用前缀除外） */
export function contextSlugOf(text: string): string | null {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const refs = fm[1].match(/refs:\s*\[([^\]]*)\]/);
    const s = refs?.[1]?.match(/@([A-Za-z0-9][A-Za-z0-9_-]*)/);
    if (s) return s[1].toLowerCase();
  }
  const body = fm ? text.slice(fm[0].length) : text;
  const m = body.match(
    /(^|[^A-Za-z0-9@])@(?!eq:|fig:|tbl:|sec:|thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:|hl:)([A-Za-z0-9][A-Za-z0-9_-]*)/,
  );
  return m ? m[2].toLowerCase() : null;
}

export interface ResolvedBlockRef {
  info: BlockLabelInfo;
  /** chip 显示文本："定理 2" / "定理 2 · slug" */
  display: string;
  external: boolean;
}

/** raw = "[@qual#type:key]" 或 "[@type:key]"（data-thm-src 的原文） */
export function resolveBlockRef(labels: BlockLabelInfo[], rel: string, noteText: string, raw: string): ResolvedBlockRef | null {
  const inner = raw.trim().replace(/^\[@/, "").replace(/\]$/, "");
  const h = inner.indexOf("#");
  let coord = (h >= 0 ? inner.slice(h + 1) : inner).toLowerCase();
  // v0.11.75：裸引用 [@cor] ≡ 坐标 cor:cor（围栏 #cor 简写）
  if (!coord.includes(":")) coord = `${coord}:${coord}`;
  const quals: string[] = [];
  if (h >= 0) {
    quals.push(inner.slice(0, h).toLowerCase());
  } else {
    quals.push(rel); // 第一层：本文件
    const ctx = contextSlugOf(noteText); // 第二层：上下文论文
    if (ctx) quals.push(ctx);
  }
  for (const q of quals) {
    const hit = labels.find(
      (l) => l.key.toLowerCase() === coord && (l.qual.toLowerCase() === q || l.rel.toLowerCase() === q),
    );
    if (hit) {
      const external = hit.rel !== rel;
      const short = qualOfRel(hit.rel) === hit.rel ? (hit.rel.split("/").pop() ?? hit.rel) : hit.qual;
      return { info: hit, display: external ? `${hit.no} · ${short}` : hit.no, external };
    }
  }
  return null;
}

// ---------- HTML pass（渲染后、@气泡前）与 chip 绑定 ----------

/** 行内引用 [@qual#type:key] / [@type:key] / [@cor]（裸引用=#cor 简写围栏）→ 可逆 chip span */
export function blockRefChipPass(html: string): string {
  return html.replace(
    /\[(@(?:[A-Za-z0-9_.-]+#)?(?:(?:thm|lem|cor|prop|def|ass|rem|eg|exa)(?::[A-Za-z0-9_.-]+)?|hl:[A-Za-z0-9_.-]+))\]/g,
    (_a, inner: string) => {
      const src = inner.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      return `<span class="md-thmref" data-thm-src="[@${src}]">[@${inner}]</span>`;
    },
  );
}

/** 高亮标签 **文字** {#hl:key} → 带锚点 strong（编辑回写由 editableHtmlToBody 还原） */
export function hlLabelPass(html: string): string {
  return html.replace(
    /<strong>([^<]*)<\/strong>\s*\{#hl:([A-Za-z0-9_.-]+)\}/g,
    (_a, txt: string, key: string) => `<strong data-hl-label="${key}" id="blk-hl-${key}">${txt}</strong>`,
  );
}

/** 给容器内未绑定的 .md-thmref chip 解析显示文本（异步，幂等，可反复调用） */
export async function bindBlockRefChips(el: HTMLElement, root: string, rel: string, noteText: string): Promise<void> {
  const chips = Array.from(el.querySelectorAll<HTMLElement>(".md-thmref:not([data-bound])"));
  if (!chips.length) return;
  const labels = await getBlockLabels(root);
  for (const chip of chips) {
    chip.dataset.bound = "1";
    const raw = chip.dataset.thmSrc ?? chip.textContent ?? "";
    const hit = resolveBlockRef(labels, rel, noteText, raw);
    if (hit) {
      chip.dataset.thmRel = hit.info.rel;
      chip.dataset.thmKey = hit.info.key;
      chip.textContent = hit.display;
      chip.classList.add("is-bound");
      // 浮窗内容在绑定期渲染好缓存（ KaTeX 已随 renderMdHtml 产出）
      chip.dataset.thmHtml = renderMdHtml(hit.info.contentMd);
      if (hit.external) chip.classList.add("is-external");
    } else {
      chip.classList.add("is-unresolved");
    }
  }
}

/** 块跳转锚点查询：本文件围栏 id（blk-thm-main）/ 高亮 id / 阅读模式 data-block-label。
 *  只取可见元素（隐藏标签页的 DOM 命中无效） */
export function findBlockAnchorEl(key: string): HTMLElement | null {
  const [type, k] = key.split(":");
  if (!type || !k) return null;
  const sel = `#blk-${CSS.escape(type)}-${CSS.escape(k)}, [data-block-label="${CSS.escape(key)}"]`;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
    if (el.offsetParent !== null) return el;
  }
  return null;
}

/** ⌘K「插入块引用」的插入通道：EditorPane 挂载时注册（源码模式光标处插入） */
export const blockRefInsertCtx: { insert: ((text: string) => void) | null } = { insert: null };

// ---------- ⌘K 选择器条目 ----------

export interface BlockRefPickerItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

/** 标签列表 → 选择器条目：本文件标签在前（插入裸引用），其后按 论文 → 其他文件 归组 */
export function buildBlockRefPickerItems(
  labels: BlockLabelInfo[],
  currentRel: string | null,
  insert: (text: string) => void,
): BlockRefPickerItem[] {
  const rank = (l: BlockLabelInfo) => (l.rel === currentRel ? 0 : l.qual !== l.rel ? 1 : 2);
  const sorted = [...labels].sort(
    (a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel) || a.line - b.line,
  );
  return sorted.map((l) => {
    const own = l.rel === currentRel;
    // v0.11.75：裸标签（键 kind:kind）插入裸引用 [@cor]
    const ci = l.key.indexOf(":");
    const shortKey = ci > 0 && l.key.slice(0, ci) === l.key.slice(ci + 1) ? l.key.slice(0, ci) : l.key;
    const text = own ? `[@${shortKey}]` : `[@${l.qual}#${shortKey}]`;
    const short = l.qual !== l.rel ? l.qual : (l.rel.split("/").pop() ?? l.rel);
    const firstLine = l.contentMd.split("\n").find((s) => s.trim())?.trim() ?? "";
    return {
      id: `${l.rel}#${l.key}`,
      label: l.kind === "hl" ? `高亮「${l.no}」${own ? "" : ` · ${short}`}` : `${l.no}${own ? "" : ` · ${short}`}`,
      hint: firstLine.length > 26 ? `${firstLine.slice(0, 26)}…` : firstLine,
      run: () => insert(text),
    };
  });
}
