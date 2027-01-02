import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { Decoration, EditorView, ViewPlugin, keymap, drawSelection, highlightActiveLine } from "@codemirror/view";
import type { DecorationSet, ViewUpdate } from "@codemirror/view";
import { EditorState, Prec, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, redo, undo } from "@codemirror/commands";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { autocompletion, completionKeymap, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import { hydrateImages, renderMdHtml, splitMarkdownChunks } from "../lib/markdownRender";
import { LruCache } from "../lib/lru";
import {
  addAnnotationComment,
  addHighlight,
  applyHighlights,
  loadAnnotations,
  loadHighlights,
  normOf,
  sameAnnotation,
  type FusionQuote,
} from "../lib/fusion";
import { rangeFromLocator, readMdSelection } from "../lib/mdSelection";
import { clearMdHighlightOverlay, setMdHighlightOverlay } from "../lib/highlightOverlay";
import { DEFAULT_HIGHLIGHT_COLOR } from "../lib/highlightColors";
import { autoEquationRefs, canonicalCiteKey, extractReferences, repairKeyCitations, stripFusionWrapper, stripStrayMetaBlocks } from "../lib/paper";
import { applyEnterRule, applyInlinePair, applySpaceRule, bodyToEditableHtml, collapseAllReveals, editableHtmlToBody, installPlainPaste, syncRevealHeadingLevel, unwrapStyledSpans, updateLiveReveal } from "../lib/markdownEdit";
import { coverDataUrl, envRefine, imageDataUrl, imageOcrSmart as imageOcr, isTauri, loadLlmConfig, loadZotWebConfig, ocrApplyChromeFix, ocrAudit, ocrHealth, pdfConvert, pdfDataUrl, projDuplicate, projList, projRead, projRemove, projRename, projWrite, rebuildPageMarks, refAnchors, refCandidates, refFusion, type OcrHealthLite, type RefAnchor, type RefCandidate, type ZotWebConfig, zoteroImport, zoteroList, zoteroLookup, zoteroWebImport, zoteroWebList, zoteroWebLookup } from "../lib/bridge";
import { convertFinish, convertStart, emitPdfConverted } from "../lib/convertBus";
import { completeFrontMatter } from "../lib/fmComplete";
import { citeKeyOfRel } from "../lib/citeKey";
import { splitFrontMatter } from "../lib/frontMatter";
import FrontMatterEditor from "./FrontMatterEditor";
import FileTypeIcon from "./FileTypeIcon";
import { bindBlockRefChips, bumpBlockIndex, findBlockAnchorEl, hlLabelPass, blockRefChipPass, blockRefInsertCtx } from "../lib/blockRefs";
import { emitOcrDone } from "../lib/proofreadBus";
import { hydrateCasBlocks, unmountCasRoots } from "../lib/casHydrate";
import { casScope, disposeCasScope } from "../lib/casBlocks";
import { isCasLang, kernelForLang } from "../lib/kernels";
import { casCodeLanguages, casCompletionSource, tlocalBadge } from "../lib/casCodeMirror";
import { isLiteratureDisplayRel } from "../lib/bundleNames";
import type { Root } from "react-dom/client";
import {
  closeAtPopup,
  getAtPopup,
  openAtPopup,
  patchAtPopup,
  subscribeAtPopup,
  toggleAtSelected,
  type AtPopupState,
  type AtRow,
} from "../lib/atPopupStore";
import type { FusionNote } from "../lib/types";
import FusionView from "./FusionView";
import FlipCompare from "./FlipCompare";
import PaperReader, { selectionContextFromDom } from "./PaperReader";
import ReaderToolbar from "./ReaderToolbar";
import SelectionToolbar, { type SelectionInfo } from "./SelectionToolbar";
import HighlightContextMenu from "./HighlightContextMenu";
import AnnotationPanel from "./AnnotationPanel";
import TablerIcon from "./TablerIcon";
import { tablerName } from "../lib/projectAppearance";
import { editorThemeStyle, getEditorTheme, getFontStack, paperFontCss } from "../lib/editorThemes";
import { EDITOR_THEME_CSS } from "../lib/themeCss";
import { PAPER_FOLD_KEY, paperFoldKeyOf as foldKeyOf, usePaperChrome } from "../lib/paperChrome";
import type { FsItem, ImportResult, ProjectMeta, ZoteroItem } from "../lib/types";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** v0.13.0 Phase 1：源码模式选区 → 从选区起点向上找最近的显式锚点（与 Rust target_anchor_lines 的常见形态对齐）。 */
function inferMarkdownAnchor(md: string, uptoLine: number): { anchor: string; pageNo?: number } {
  const lines = md.split(/\r?\n/);
  let anchor = "";
  let pageNo: number | undefined;
  const max = Math.min(uptoLine, lines.length - 1);
  for (let i = 0; i <= max; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    const pm = t.match(/^<!--\s*page\s+(\d+)/i);
    if (pm) {
      pageNo = parseInt(pm[1], 10);
      anchor = `page:${pm[1]}`;
      continue;
    }
    if (t.startsWith(":::")) {
      for (const m of t.matchAll(/#([a-z][a-z0-9_-]*(?::[A-Za-z0-9_.-]+)?)/g)) anchor = m[1];
      continue;
    }
    const hm = t.match(/^#{1,6}\s+(\d+(?:\.\d+)*)\.?(?:\s|、|$)/);
    if (hm) {
      anchor = `sec:${hm[1]}`;
      continue;
    }
    const env = t.match(/^(?:定理|引理|命题|推论|定义|结论|Theorem|Lemma|Proposition|Corollary|Definition|Claim|Fact)\s*(\d+(?:\.\d+)*)/i);
    if (env) {
      anchor = `thm:${env[1]}`;
      continue;
    }
    const lbl = t.match(/\{#([a-z][a-z0-9_-]*(?::[A-Za-z0-9_.-]+)?)\}\s*$/);
    if (lbl) anchor = lbl[1];
  }
  // 没有任何显式锚点时仍给一个合法 shape；加笔记失败会经工具条显示后端错误。
  return { anchor: anchor || "page:1", pageNo };
}

/** 文字模式选区上下文：按空行块取起点所在块 ±2 块。 */
function markdownBlockContext(md: string, fromLine: number, toLine: number): string {
  const lines = md.split(/\r?\n/);
  const blocks: { s: number; e: number }[] = [];
  let i = 0;
  while (i < lines.length) {
    while (i < lines.length && !lines[i].trim()) i++;
    if (i >= lines.length) break;
    const s = i;
    while (i < lines.length && lines[i].trim()) i++;
    blocks.push({ s, e: i - 1 });
  }
  let bi = blocks.findIndex((b) => b.s <= fromLine && fromLine <= b.e);
  if (bi < 0) bi = blocks.findIndex((b) => b.s >= fromLine);
  if (bi < 0) bi = blocks.length - 1;
  if (bi < 0) return md.slice(0, 6000);
  void toLine;
  return blocks
    .slice(Math.max(0, bi - 2), Math.min(blocks.length, bi + 3))
    .map((b) => lines.slice(b.s, b.e + 1).join("\n"))
    .join("\n\n")
    .slice(0, 6000);
}

// —— @ 文献补全：全库条目缓存（编辑器挂载时后台预热，Zotero 未配置则为空） ——
let zotCache: ZoteroItem[] | null = null;

/** v0.11.57：悬停未解析 @slug 的 Zotero 查询缓存（命中/未命中都记）与在飞去重；
 *  zotLookupSrc 记命中走的数据源，「拉取到项目」用同一路径导入 */
const zotLookupCache = new Map<string, ZoteroItem | null>();
const zotLookupInflight = new Map<string, Promise<ZoteroItem | null>>();
const zotLookupSrc = new Map<string, "local" | "web">();

/** 渲染模式 @ 弹窗的 DOM 渲染上限：匹配不设限，但 3000 个按钮的 DOM 会卡输入——
 *  只渲染前 500 条并提示"继续输入缩小范围"；CodeMirror 补全无此问题（它只渲染可视项） */
const AT_POPUP_RENDER_CAP = 500;
let zotLoading: Promise<void> | null = null;
/** 上次加载失败时间戳（0=未失败）；60 秒冷却期后自动重试 */
let zotFailedAt = 0;
/** v0.10.67：Web 数据源（Zotero Web API + WebDAV）。null=未尝试；尝试后无论成败都缓存 Promise 防重复 */
let zotWebPromise: Promise<{ cfg: ZotWebConfig } | null> | null = null;

function loadZotWebCfgOnce(): Promise<{ cfg: ZotWebConfig } | null> {
  zotWebPromise ??= (async () => {
    const cfg = loadZotWebConfig();
    if (!cfg) return null;
    try {
      await zoteroWebList(cfg); // 探测连通性（列第一页）
      return { cfg };
    } catch {
      return null; // Web 源也不通 → 维持本地失败提示
    }
  })();
  return zotWebPromise;
}

/** 当前生效的文献数据源（决定 @ 弹窗选中后的导入路径） */
let zotSource: "local" | "web" | null = null;

function ensureZotero(zoteroDir: string): Promise<void> {
  if (zotCache !== null) return Promise.resolve();
  if (!isTauri) return Promise.resolve();
  // 上次失败 60 秒内不重复打扰（避免每次击键都弹横幅），之后自动重试
  if (zotFailedAt && Date.now() - zotFailedAt < 60_000) return Promise.resolve();
  zotLoading ??= zoteroList(zoteroDir.trim())
    .then((list) => {
      zotCache = list;
      zotFailedAt = 0;
      zotSource = "local";
    })
    .catch((e) => {
      // 本地 sqlite 源失败（iPad 无本地库 / Zotero 未装）：回退 Web API 数据源
      void loadZotWebCfgOnce().then(async (web) => {
        if (!web) {
          zotFailedAt = Date.now();
          atCtx.onError(`Zotero 文献库加载失败，@ 补全暂不可用：${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        try {
          zotCache = await zoteroWebList(web.cfg);
          zotSource = "web";
          zotFailedAt = 0;
        } catch (e2) {
          zotFailedAt = Date.now();
          atCtx.onError(`Zotero Web 文献库加载失败：${e2 instanceof Error ? e2.message : String(e2)}`);
        }
      });
    })
    .finally(() => {
      zotLoading = null;
    });
  return zotLoading;
}

/** 标题前两个实词（跳过 The/A/An 等冠词、跳数字开头的词）；无空格标题（中文等）返回空 */
function titleWords(title: string): string[] {
  const t = title.trim();
  if (!t || t === "（无标题）" || !/\s/.test(t)) return [];
  return t
    .split(/\s+/)
    .filter((w) => !/^(the|a|an)$/i.test(w) && /^[A-Za-z]/.test(w))
    .slice(0, 2);
}

/** 括号内标注：标题前两个实词（中文标题退化为前 12 字） */
function titleLead(title: string): string {
  const ws = titleWords(title);
  if (ws.length) return ws.join(" ");
  const t = title.trim();
  return t && t !== "（无标题）" && !/\s/.test(t) ? t.slice(0, 12) : "";
}

/** @ 锚点后缀：标题实词首字母大写、连字符连接（Optimal-Transport） */
function titleSlugSuffix(title: string): string {
  return titleWords(title)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join("-");
}

/** 括号内作者段（可读形式，与 slug 规则同源）：1 作者=姓；2 作者=姓 姓（顺序）；≥3=各姓首字母拼接（如 SYS） */
function authorLabel(creators: string): string {
  const names = creators
    .split(";")
    .map((s) => (s.split(",")[0]?.trim() || "").replace(/\s+/g, ""))
    .filter(Boolean);
  if (names.length === 0) return "ref";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} ${names[1]}`;
  return names
    .map((n) => n.charAt(0).toUpperCase())
    .join("");
}

/** 引用显示文本（作者段 年份 标题前两个实词）——括号内部分，slug 由导入结果决定 */
function citeLabel(it: ZoteroItem): string {
  const lead = titleLead(it.title);
  return `${authorLabel(it.creators)}${it.year ? ` ${it.year}` : ""}${lead ? ` ${lead}` : ""}`;
}

/**
 * v0.11.72：块引用 chip 的绑定 + 悬停浮窗 + 点击跳转。
 * 预览渲染（contenteditable）与 NotionPage 共用：
 *  - 绑定：异步解析 [@type:key] → dataset（rel/key/html/外部标记），幂等
 *  - 悬停：命中已绑定 chip → 浮窗显示被引块渲染内容
 *  - 点击：同文件 → 滚到对应块锚点；跨文件 → onOpenFile(rel, anchor)
 */
function useBlockRefUi(opts: {
  containerRef: React.RefObject<HTMLElement | null>;
  rel: string;
  root: string;
  noteText: () => string;
  refreshDep: unknown;
  sameFileRel: string;
  onOpenFile?: (rel: string, anchor?: string) => void;
  /** v0.11.76：.md-mention 悬停浮窗（文献条目/项目引用）；返回 null 不弹 */
  mentionCard?: (slug: string, el: HTMLElement) => { title: string; html: string } | null;
  /** v0.11.78：.md-eqref（公式编号引用 chip）悬停浮窗——显示目标公式；返回 null 不弹 */
  eqRefCard?: (eqSrc: string, el: HTMLElement) => { title: string; html: string } | null;
  /** v0.12.21：.xref-cite（参考文献引用 chip）悬停浮窗——显示对应文献条目；返回 null 不弹 */
  citeCard?: (cite: string, el: HTMLElement) => { title: string; html: string } | null;
}) {
  const [card, setCard] = useState<{ x: number; y: number; title: string; html: string } | null>(null);
  useEffect(() => {
    const el = opts.containerRef.current;
    if (!el) return;
    void bindBlockRefChips(el, opts.root, opts.rel, opts.noteText());
    const onOver = (e: MouseEvent) => {
      // v0.12.21：参考文献引用 chip（连续阅读的 [Rog69; Rog68] 等）悬停 → 文献条目浮窗
      if (opts.citeCard) {
        const cite = (e.target as HTMLElement).closest<HTMLElement>(".xref-cite");
        if (cite) {
          const mc = opts.citeCard(cite.dataset.cite ?? "", cite);
          if (mc) {
            const rect = cite.getBoundingClientRect();
            setCard({
              x: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 396)),
              y: rect.bottom + 8,
              title: mc.title,
              html: mc.html,
            });
            return;
          }
        }
      }
      // v0.11.76：@slug 气泡悬停（文献条目/项目引用详情）
      if (opts.mentionCard) {
        const mention = (e.target as HTMLElement).closest<HTMLElement>(".md-mention");
        if (mention) {
          const slug = mention.dataset.mention ?? (mention.textContent ?? "").replace(/^@/, "").split("（")[0].trim();
          const mc = slug ? opts.mentionCard(slug, mention) : null;
          if (mc) {
            const rect = mention.getBoundingClientRect();
            setCard({
              x: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 396)),
              y: rect.bottom + 8,
              title: mc.title,
              html: mc.html,
            });
            return;
          }
        }
      }
      // v0.11.78：公式编号引用 chip（.md-eqref，如 (@eq:auto-1)）悬停 → 目标公式浮窗
      if (opts.eqRefCard) {
        const eq = (e.target as HTMLElement).closest<HTMLElement>(".md-eqref");
        if (eq) {
          const mc = opts.eqRefCard(eq.dataset.eqSrc ?? "", eq);
          if (mc) {
            const rect = eq.getBoundingClientRect();
            setCard({
              x: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 396)),
              y: rect.bottom + 8,
              title: mc.title,
              html: mc.html,
            });
            return;
          }
        }
      }
      const chip = (e.target as HTMLElement).closest<HTMLElement>(".md-thmref");
      if (!chip || !chip.dataset.bound) return;
      const rect = chip.getBoundingClientRect();
      setCard({
        x: Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 396)),
        y: rect.bottom + 8,
        title: chip.textContent ?? "",
        html: chip.dataset.thmHtml ?? "",
      });
    };
    const onOut = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest(".md-thmref") || (opts.mentionCard && t.closest(".md-mention")) || (opts.eqRefCard && t.closest(".md-eqref")) || (opts.citeCard && t.closest(".xref-cite"))) setCard(null);
    };
    const onClick = (e: MouseEvent) => {
      const chip = (e.target as HTMLElement).closest<HTMLElement>(".md-thmref");
      if (!chip || !chip.dataset.bound) return;
      e.preventDefault();
      e.stopPropagation();
      const key = chip.dataset.thmKey ?? "";
      const targetRel = chip.dataset.thmRel ?? "";
      if (!key) return;
      setCard(null);
      if (targetRel === opts.sameFileRel) {
        const t = findBlockAnchorEl(key);
        if (t) t.scrollIntoView({ block: "center", behavior: "smooth" });
      } else {
        opts.onOpenFile?.(targetRel, key);
      }
    };
    el.addEventListener("mouseover", onOver);
    el.addEventListener("mouseout", onOut);
    el.addEventListener("click", onClick, true);
    return () => {
      setCard(null);
      el.removeEventListener("mouseover", onOver);
      el.removeEventListener("mouseout", onOut);
      el.removeEventListener("click", onClick, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.rel, opts.root, opts.refreshDep]);
  return card;
}

/** 块引用悬停浮窗（固定定位，与 PaperReader 的 .paper-card 同族） */
function BlockRefCard({ card }: { card: { x: number; y: number; title: string; html: string } | null }) {
  if (!card) return null;
  return (
    <div className="paper-card blockref-card" style={{ left: card.x, top: card.y }} role="tooltip">
      <div className="paper-card-title">{card.title}</div>
      <div className="paper-card-body md-preview" dangerouslySetInnerHTML={{ __html: card.html }} />
    </div>
  );
}

// 渲染模式整页 LRU：编辑停顿/切回同一文档时复用上次结果（大文档重渲染昂贵）。
const PREVIEW_DOC_CACHE = new LruCache<string, { bodyHtml: string }>(2, 16_000_000);
function renderPreviewDoc(text: string): { bodyHtml: string } {
  const hit = PREVIEW_DOC_CACHE.get(text);
  if (hit) return hit;
  const result = computePreviewDoc(text);
  PREVIEW_DOC_CACHE.set(text, result, result.bodyHtml.length);
  return result;
}

/** 渲染模式正文：Frontmatter 由共享 React 属性区编辑，正文仍走可逆 HTML 管线。 */
function computePreviewDoc(text: string): { bodyHtml: string } {
  const body = splitFrontMatter(text).body;
  let html = renderMdHtml(body, { promoteEnv: false });
  html = bodyToEditableHtml(html); // 页锚点注释 → 零宽 span（contenteditable 会丢注释）
  // v0.10.73：公式标签可视化（可逆——编辑回写时由 editableHtmlToBody 按 data-eq-src 还原）：
  //  display 公式后的 {#eq:auto-N} → 右侧 (N) 编号；正文 [@eq:auto-N] → (N) 引用
  //  必须在 @ 气泡之前处理，且气泡正则要跳过 eq:/fig:/tbl:/sec: 等引用前缀（见下）
  html = html.replace(
    /\{#eq:(auto-\d{1,2}[a-z]?)('|&#39;)?\}/g,
    (_a, base: string, pr: string) => {
      const n = base + (pr ? "'" : "");
      return `<span class="md-eqtag" data-eq-src="{#eq:${n}}">(${n.slice("auto-".length)})</span>`;
    },
  );
  // v0.11.76：兼容两种形态——括号 [@eq:auto-N] 与圆括号 (@eq:auto-N)（autoEquationRefs 产物）
  html = html.replace(
    /([\[(])@eq:(auto-\d{1,2}[a-z]?)('|&#39;)?([\])])/g,
    (all, open: string, base: string, pr: string, close: string) => {
      if ((open === "(") !== (close === ")")) return all;
      const n = base + (pr ? "'" : "");
      return `${open}<span class="md-eqref" data-eq-src="${open}@eq:${n}${close}">(${n.slice("auto-".length)})</span>${close}`;
    },
  );
  // v0.11.72：块引用——高亮标签注入 + [@thm:main] / [@slug#thm:main] → 引用 chip
  html = hlLabelPass(html);
  html = blockRefChipPass(html);
  // @slug（标签）→ 气泡高亮（@ 前不能紧跟字母数字，避免误伤邮箱等；
  // v0.10.73：eq:/fig:/tbl:/sec:/thm: 等是 Pandoc 交叉引用前缀，不做文献气泡）
  html = html.replace(
    /(^|[^A-Za-z0-9@])@(?!eq:|fig:|tbl:|sec:|thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:)([A-Za-z0-9][A-Za-z0-9_-]*)(\uff08[^\uff09]*\uff09)?/g,
    (_all, pre: string, slug: string, label: string) =>
      `${pre}<span class="md-mention">@${slug}${label ?? ""}</span>`,
  );
  return { bodyHtml: html };
}

/** 在源码里定位 CAS 围栏的代码起始偏移：优先按 lang+代码内容唯一匹配，多块同码按序号取，兜底按序号。 */
function casFenceCodeStart(text: string, lang: string, code: string, ordinal: number): number | null {
  const re = /^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gm;
  const norm = (s: string) => s.replace(/\s+$/g, "").trim();
  const target = norm(code);
  const kid = kernelForLang(lang)?.id ?? lang;
  const fences: { pos: number; lang: string; code: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const l = m[1].trim().toLowerCase();
    if (!isCasLang(l)) continue;
    fences.push({ pos: m.index + 3 + m[1].length + 1, lang: l, code: m[2] });
  }
  if (!fences.length) return null;
  const matches = fences.filter((f) => norm(f.code) === target && (kernelForLang(f.lang)?.id ?? f.lang) === kid);
  if (matches.length >= 1) return matches[Math.min(ordinal, matches.length - 1)].pos;
  return fences[Math.min(ordinal, fences.length - 1)].pos;
}

/** 定位 CAS 围栏结束（闭合 ``` 行尾）偏移，供插入产物引用紧跟围栏之后。 */
function casFenceInsertPos(text: string, lang: string, code: string, ordinal: number): number | null {
  const re = /^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gm;
  const norm = (s: string) => s.replace(/\s+$/g, "").trim();
  const target = norm(code);
  const kid = kernelForLang(lang)?.id ?? lang;
  const fences: { end: number; lang: string; code: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const l = m[1].trim().toLowerCase();
    if (!isCasLang(l)) continue;
    fences.push({ end: m.index + m[0].length, lang: l, code: m[2] });
  }
  if (!fences.length) return null;
  const matches = fences.filter((f) => norm(f.code) === target && (kernelForLang(f.lang)?.id ?? f.lang) === kid);
  if (matches.length >= 1) return matches[Math.min(ordinal, matches.length - 1)].end;
  return fences[Math.min(ordinal, fences.length - 1)].end;
}

/** @ 补全的运行时上下文：组件渲染时注入，模块函数调用时读取（避开闭包陈旧值） */
const atCtx = {
  root: "",
  zoteroDir: "",
  /** 当前编辑的文件 rel（判断手写笔记语境用；relRef 变更处同步） */
  rel: "",
  onChanged: () => {},
  onSnapshot: async () => {},
  onError: (_msg: string) => {},
};

/** v0.10.54：项目文件候选缓存（@ 补全第一阶段）；null = 未拉取/需重拉 */
let refCandCache: RefCandidate[] | null = null;
let refCandRoot = "";
/** 选中的候选文件 → 进入锚点第二阶段（存 null 表示未在选锚） */
let pendingAnchor: { rel: string; slug: string; anchors: RefAnchor[] } | null = null;

/** 手写笔记语境：notes/ 下的 md（refs 字段只在这类文件维护，项目文件组也只在这里出现） */
function isNoteRel(rel: string): boolean {
  return rel.toLowerCase().endsWith(".md") && (rel.startsWith("notes/") || rel.includes("/notes/"));
}

const REF_KIND_LABEL: Record<string, string> = { literature: "文献", note: "笔记", file: "文件" };

/** v0.10.64：@ 弹窗导入防重（双击/连按回车）——模块级：自绘弹窗的应用函数在 keymap/点击
 *  回调里跑，不在组件闭包里；顺序导入期间再触发直接忽略 */
let atImporting = false;

/** 测试钩子（沙箱 jsdom 验证用，UI 不引用）：直触模块级缓存/纯函数 */
export const __atTest = {
  setZotCache(v: ZoteroItem[] | null) {
    zotCache = v;
  },
  setRefCands(v: RefCandidate[] | null, root = "") {
    refCandCache = v;
    refCandRoot = root;
  },
  setCtx(patch: Partial<typeof atCtx>) {
    Object.assign(atCtx, patch);
  },
  rows: buildAtRows,
  applyCode: atApplyCode,
  key: atCodeKey,
  store: { get: getAtPopup, open: openAtPopup, close: closeAtPopup, patch: patchAtPopup, toggle: toggleAtSelected },
};

/** 按 标题/作者/年份 过滤全库（@ 补全两模式共用；空查询返回全部）。
 *  不设结果上限：3000+ 文献库全量匹配也就几毫秒，截断会让排后面的匹配永远「搜不到」；
 *  渲染层的数量由各自弹窗控制（弹窗 slice + 提示）。 */
/** 文献的规范化匹配字段缓存（每篇只算一次，WeakMap 随缓存失效自动回收） */
const zotNormCache = new WeakMap<
  ZoteroItem,
  { title: string; creators: string; year: string; initials: string; nospace: string }
>();

function zotNorm(it: ZoteroItem) {
  let n = zotNormCache.get(it);
  if (!n) {
    const both = `${it.title} ${it.creators}`;
    // 分隔符要含 – — 、：否则 "Zhang–Li" 不会被拆开，zl 缩写就匹配不到
    const sep = /[\s\-_–—，,、;.：:]+/;
    n = {
      title: it.title.toLowerCase(),
      creators: it.creators.toLowerCase(),
      year: String(it.year ?? ""),
      initials: both
        .split(sep)
        .filter((w) => w.length > 0)
        .map((w) => w[0]!.toLowerCase())
        .join(""),
      nospace: both.toLowerCase().replace(new RegExp(sep.source, "g"), ""),
    };
    zotNormCache.set(it, n);
  }
  return n;
}

/**
 * 单条文献对一组关键词的匹配分（<0 = 不匹配）：
 *  标题开头 > 标题包含 > 作者包含 > 年份 > 词首字母缩写（zl → Zhang Li）> 去空白拼串；
 *  多关键词（空格分开）全部命中才入选，分数相加决定排序——相关度最高的排最前面。
 */
function zotScore(it: ZoteroItem, tokens: string[]): number {
  const { title, creators, year, initials, nospace } = zotNorm(it);
  let score = 0;
  for (const tok of tokens) {
    if (!tok) continue;
    let s: number;
    if (title.startsWith(tok)) s = 100;
    else if (title.includes(tok)) s = 80;
    else if (creators.includes(tok)) s = 60;
    else if (year.includes(tok)) s = 40;
    else if (initials.includes(tok)) s = 30;
    else if (nospace.includes(tok)) s = 20;
    else return -1;
    score += s;
  }
  return score;
}

function filterZotItems(items: ZoteroItem[] | null, query: string): ZoteroItem[] {
  if (!items || items.length === 0) return [];
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items.slice();
  // 全库评分 + 排序（3000 条每击键约几毫秒）；有 PDF 的略加权
  const scored: { it: ZoteroItem; s: number }[] = [];
  for (const it of items) {
    const s = zotScore(it, tokens);
    if (s < 0) continue;
    scored.push({ it, s: s + (it.pdfKey ? 5 : 0) });
  }
  scored.sort((a, b) => b.s - a.s); // Array.sort 稳定：同分保持库顺序
  return scored.map((x) => x.it);
}

// ==================== v0.10.64：@ 补全自绘弹窗（多选） ====================
// 旧的 CM 内置补全 UI 换成自绘弹窗（atPopupStore + AtPopupUI）：
//  ① 空格键多选（选中项 ✓ + 底色，Enter 一次拉取全部所选）——CM 补全 UI 无多选能力；
//  ② 快捷键提示行置顶、不随列表滚动；
//  ③ 源码/渲染两种编辑模式共用一套交互（旧渲染模式弹窗没有项目文件候选段，现补齐）。

/** 构建弹窗候选行：项目文件（仅手写笔记语境，includeRefs）在前 + Zotero 导入在后。
 *  loading = 有数据源还没就绪（候选异步拉取中）。 */
function buildAtRows(query: string, includeRefs: boolean): { rows: AtRow[]; loading: boolean } {
  const rows: AtRow[] = [];
  let loading = false;
  if (includeRefs) {
    if (refCandCache) {
      const t = query.trim().toLowerCase();
      for (const c of refCandCache) {
        if (t && !c.slug.toLowerCase().includes(t) && !c.title.toLowerCase().includes(t)) continue;
        rows.push({
          key: `ref:${c.slug}`,
          kind: "ref",
          label: `@${c.slug}`,
          title: `${REF_KIND_LABEL[c.kind] ?? c.kind} · ${c.title}`,
          extra: c,
        });
      }
    } else {
      loading = true; // 项目文件候选异步拉取中
    }
  }
  if (zotCache && zotCache.length > 0) {
    for (const it of filterZotItems(zotCache, query)) {
      rows.push({ key: `zot:${it.key}`, kind: "zotero", label: citeLabel(it), title: it.title, extra: it });
    }
  } else if (zotCache === null && isTauri && zotLoading) {
    loading = true; // Zotero 库首次拉取中
  }
  return { rows, loading };
}

/** 顺序导入所选文献（避免并发写库），完成后把暂定 slug 原位校正成服务端 slug（重名续号）。
 *  fixText 负责在宿主（CodeMirror 文档 / contenteditable 文本节点）里定位并替换暂定串。 */
function atRunImports(
  fixups: { provisional: string; key: string }[],
  fixText: (provisional: string, final: string) => void,
  afterEach?: () => void,
): void {
  if (!fixups.length || atImporting) return;
  atImporting = true;
  void atCtx.onSnapshot(); // 先打点占位
  void (async () => {
    for (const f of fixups) {
      try {
        let r: ImportResult;
        if (zotSource === "web") {
          // Web 数据源：元数据走 Zotero Web API，全文按用户设置走 WebDAV zip
          const web = await loadZotWebCfgOnce();
          if (!web) throw new Error("Zotero Web 配置不可用");
          r = await zoteroWebImport(web.cfg, atCtx.root, f.key);
        } else {
          r = await zoteroImport(atCtx.root, atCtx.zoteroDir, f.key);
        }
        if (`@${r.slug}` !== f.provisional) fixText(f.provisional, `@${r.slug}`);
        atCtx.onChanged(); // 刷新目录树，让 literature/<slug>/ 出现
        afterEach?.();
      } catch (e) {
        atCtx.onError(`导入文献失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  })().finally(() => {
    atImporting = false;
  });
}

/** 项目文件行的锚点第二阶段（选中恰好一个项目文件时）：异步取锚点，CM 弹坐标补全 */
function atMaybeAnchorPhase(c: RefCandidate, view: EditorView | null, start: () => void): void {
  void refAnchors(atCtx.root, c.rel)
    .then((anchors) => {
      if (!anchors.length) return;
      pendingAnchor = { rel: c.rel, slug: c.slug, anchors };
      if (view) startCompletion(view);
      else start();
    })
    .catch(() => {});
}

/** 源码模式应用所选行：替换 @query 区间，Zotero 行顺序导入，单一项目文件行进锚点第二阶段 */
function atApplyCode(view: EditorView, rows: AtRow[], from: number, to: number): void {
  if (atImporting || rows.length === 0) return;
  closeAtPopup();
  const parts: string[] = [];
  const fixups: { provisional: string; key: string }[] = [];
  let soleRef: RefCandidate | null = null;
  let refCount = 0;
  for (const r of rows) {
    if (r.kind === "ref") {
      const c = r.extra as RefCandidate;
      refCount++;
      soleRef = c;
      parts.push(`@${c.slug} `);
    } else {
      const it = r.extra as ZoteroItem;
      const suffix = titleSlugSuffix(it.title);
      const provisional = `@${it.key}${suffix ? `-${suffix}` : ""}`;
      parts.push(`${provisional}（${citeLabel(it)}）`);
      fixups.push({ provisional, key: it.key });
    }
  }
  const insert = parts.join(" ");
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: "input.complete",
  });
  atRunImports(fixups, (provisional, final) => {
    // 导入期间用户可能继续输入：仅当插入区还留有暂定串才原位替换
    const doc = view.state.doc.toString();
    const idx = doc.indexOf(provisional + "（");
    if (idx >= 0) {
      view.dispatch({
        changes: { from: idx, to: idx + provisional.length, insert: final },
        userEvent: "input.complete",
      });
    }
  });
  if (refCount === 1 && soleRef) atMaybeAnchorPhase(soleRef, view, () => {});
}

/** 源码模式 @ 语境检测：驱动共享弹窗（ViewPlugin——随输入/光标移动增量刷新） */
const atCodeDetect = ViewPlugin.fromClass(
  class {
    constructor(private view: EditorView) {
      this.check();
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet) this.check();
    }
    private check() {
      const s = this.view.state;
      const st = getAtPopup();
      if (s.readOnly || !s.selection.main.empty) {
        if (st.open && st.mode === "code") closeAtPopup();
        return;
      }
      const pos = s.selection.main.head;
      const line = s.doc.lineAt(pos);
      const upto = s.doc.sliceString(line.from, pos);
      // 与旧 atSource 同款：@ 前须是行首或空白；词内允许空格（多关键词过滤）
      const m = upto.match(/(^|\s)@[A-Za-z0-9_-]*(\s+[A-Za-z0-9_-]+)*\s?$/u);
      if (!m) {
        if (st.open && st.mode === "code") closeAtPopup();
        return;
      }
      const from = line.from + (m.index ?? 0) + m[1].length;
      const query = upto.slice(from - line.from + 1);
      const { rows, loading } = buildAtRows(query, isNoteRel(atCtx.rel));
      const phase: AtPopupState["phase"] = loading ? "loading" : rows.length === 0 ? "empty" : "ready";
      const coords = this.view.coordsAtPos(from);
      const top = Math.min((coords?.bottom ?? coords?.top ?? 0) + 4, window.innerHeight - 280);
      const left = Math.min(coords?.left ?? 0, Math.max(8, window.innerWidth - 432));
      const base = {
        query,
        rows,
        phase,
        top,
        left,
        codeFrom: from,
        codeTo: pos,
        domNode: null,
        domFrom: 0,
      };
      if (st.open && st.mode === "code") {
        // 候选可能整体刷新：高亮钳在新范围内；已选集合按新行集过滤（消失的候选自动清出）
        const index = Math.min(st.index, Math.max(0, rows.length - 1));
        const rowKeys = new Set(rows.map((r) => r.key));
        const selected = st.selected.filter((k) => rowKeys.has(k));
        patchAtPopup({ ...base, index, selected });
      } else {
        openAtPopup({ ...base, mode: "code", index: 0, selected: [] });
      }
      // 数据源预热（缓存冷时后台拉，拉完自动重检）
      if (zotCache === null && isTauri) {
        void ensureZotero(atCtx.zoteroDir).then(() => {
          if (getAtPopup().open && getAtPopup().mode === "code") this.check();
        });
      }
      if (isNoteRel(atCtx.rel) && (refCandCache === null || refCandRoot !== atCtx.root)) {
        void refCandidates(atCtx.root)
          .then((cands) => {
            refCandCache = cands;
            refCandRoot = atCtx.root;
            if (getAtPopup().open && getAtPopup().mode === "code") this.check();
          })
          .catch(() => {});
      }
    }
  },
);

/** 源码模式弹窗键盘处理：Space 多选 / Enter·Tab 应用 / Esc 关闭 / ↑↓ 移动（CM keymap 用） */
function atCodeKey(kind: "space" | "enter" | "esc" | "down" | "up"): boolean {
  const p = getAtPopup();
  if (!p.open || p.mode !== "code") return false;
  if (kind === "esc") {
    closeAtPopup();
    return true;
  }
  if (p.phase !== "ready" || p.rows.length === 0) {
    if (kind === "enter") closeAtPopup(); // 加载中/无匹配：回车仅关闭（旧行为）
    return kind !== "space"; // space 留给输入（无候选时不截走）
  }
  if (kind === "space") {
    const row = p.rows[p.index];
    if (row) toggleAtSelected(row.key);
    return true;
  }
  if (kind === "down" || kind === "up") {
    const navLen = Math.min(p.rows.length, AT_POPUP_RENDER_CAP);
    const next = (p.index + (kind === "down" ? 1 : -1) + navLen) % navLen;
    patchAtPopup({ index: next });
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-at-idx="${next}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
    return true;
  }
  // enter：有选中拉全部所选，否则拉当前高亮行
  const rows = p.selected.length
    ? p.rows.filter((r) => p.selected.includes(r.key))
    : [p.rows[p.index]];
  const view = atCodeViewRef;
  if (view) atApplyCode(view, rows, p.codeFrom, p.codeTo);
  return true;
}

/** 弹窗应用时取当前 CodeMirror 视图（模块级：keymap 回调拿不到组件闭包） */
let atCodeViewRef: EditorView | null = null;

/** @ 触发：随敲随滤（增量匹配）。
 *  v0.10.64：第一阶段（项目文件 + Zotero 导入候选）整段挪到自绘弹窗（atCodeDetect/AtPopupUI）——
 *  CM 内置补全 UI 撑不住多选/置顶提示行。本函数只保留第二阶段：选定项目文件后的锚点坐标选择。 */
function atSource(ctx: CompletionContext): CompletionResult | Promise<CompletionResult | null> | null {
  // —— 第二阶段：选定文件的锚点坐标（「@slug 」之后） ——
  if (pendingAnchor) {
    const pm = ctx.matchBefore(/@[A-Za-z0-9_-]+\s[A-Za-z0-9.:-]*$/);
    if (!pm) {
      pendingAnchor = null;
    } else {
      const p = pendingAnchor;
      const tail = pm.text.match(/[A-Za-z0-9.:-]*$/)![0];
      const from2 = ctx.pos - tail.length;
      const t = tail.toLowerCase();
      const options2: Completion[] = p.anchors
        .filter((a) => !t || a.value.toLowerCase().includes(t) || a.label.toLowerCase().includes(t))
        .slice(0, 50)
        .map((a) => ({
          label: a.label,
          detail: a.value,
          section: "锚点坐标",
          apply: (view: EditorView, _c: Completion, af: number, at: number) => {
            pendingAnchor = null;
            const insert = `#${a.value} `;
            view.dispatch({
              changes: { from: af, to: at, insert },
              selection: { anchor: af + insert.length },
              userEvent: "input.complete",
            });
          },
        }));
      if (options2.length) return { from: from2, options: options2, filter: false };
      pendingAnchor = null;
    }
  }
  // 第一阶段已挪至自绘弹窗（v0.10.64）——见 atCodeDetect / AtPopupUI
  return null;
}

interface Props {
  project: ProjectMeta;
  /** Zotero 数据目录（@ 文献补全的数据源；空则 @ 不响应） */
  zoteroDir: string;
  /** 编辑器主题 id（Typora 风格配色，见 lib/editorThemes.ts） */
  editorTheme?: string;
  /** v0.10.42：应用是否处于深色外观——深色时浅色编辑器配色不再套用（中心栏随深色主题） */
  appDark?: boolean;
  /** 主题配色变体 id（缺省用主题默认配色） */
  editorPalette?: string;
  /** 编辑器字体栈 id（system = 跟随系统） */
  editorFont?: string;
  /** 编辑器字号（px） */
  editorFontSize?: number;
  /** 代码模式内容宽度；0/缺省 = 跟随当前渲染主题的正文限宽。 */
  codeWidth?: number;
  /** 是否显示「源码」模式切换（缺省 false） */
  showCodeMode?: boolean;
  /** 目录树联动打开文件的请求（n 递增，重复点同一文件也触发切换；anchor 为 v0.11.72 块引用跳转目标） */
  openFileReq: { rel: string; n: number; anchor?: string } | null;
  /** ⌘W 关闭当前标签页的请求（n 递增） */
  closeTabReq?: { n: number } | null;
  /** 树/外部变化计数；活动标签干净时自动重新读盘 */
  refreshTree: number;
  onChanged: () => void;
  onSnapshot: () => Promise<void>;
  /** @ 导入失败等错误的展示出口（App 级横幅） */
  onError: (msg: string) => void;
  /** 普通信息展示出口（App 级横幅，如 front matter 补全结果） */
  onInfo?: (msg: string) => void;
  /** 反向链接跳转（打开库内其他文件；anchor 为 v0.11.72 块引用跳转目标） */
  onOpenFile?: (rel: string, anchor?: string) => void;
  /** v0.12.8：面包屑「同级目录」跳转——打开目录画廊（与 iOS 路径栏同语义） */
  onOpenGallery?: (rel: string) => void;
  /** v0.13.20：标签条右上角放大镜——打开全局查找/命令面板（⌘K）。 */
  onOpenPalette: () => void;
  /** v0.14.0：文档菜单「历史版本…」——按当前文件过滤 git 快照。 */
  onOpenHistory?: (rel: string) => void;
  /** 活动标签变化时上报（顶部工具条面包屑） */
  onActiveTabChange?: (rel: string) => void;
  /** v0.12.39：上报尚未保存的标签（自动/手动 WebDAV pull 会跳过这些文件，等保存后再拉） */
  onDirtyFilesChange?: (root: string, rels: string[]) => void;
  onEditProjectAppearance?: (tab: "icon" | "cover") => void;
}

interface Tab {
  rel: string;
  dirty: boolean;
  /** 磁盘上已不存在（被删除或改名） */
  missing?: boolean;
}

/** v0.13.2（Phase 2 / 2.5）：后台标签的轻量快照——只存模式与滚动位置，不存正文/渲染节点。 */
interface TabSnapshot {
  notionOn: boolean;
  readMode: boolean;
  previewOn: boolean;
  compareOn: boolean;
  scrollTop: number;
}

/** 活跃标签之外最多保留 5 个热标签；更多标签在后台休眠，但仍保留轻量快照可恢复。 */
const MAX_HOT_TABS = 5;

function tabName(rel: string): string {
  return rel.split("/").pop() ?? rel;
}

// —— CodeMirror 主题：直接引用应用 CSS 变量，配色方案/深浅主题自动联动 ——

const cmTheme = EditorView.theme({
  "&": {
    fontSize: "var(--editor-size, 13px)",
    fontFamily: "var(--editor-font, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
    color: "var(--ink)",
    backgroundColor: "transparent",
    height: "100%",
  },
  ".cm-content": {
    caretColor: "var(--accent)",
    padding: "16px 0",
  },
  ".cm-scroller": {
    lineHeight: "var(--code-line-height, 1.7)",
  },
  ".cm-frontmatter-source": {
    display: "none",
  },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused": { outline: "none" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--accent) 25%, transparent) !important",
  },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 6%, transparent)" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--ink-secondary)",
    border: "none",
    fontSize: "11px",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "2.2em" },
  // @ 文献补全弹窗：随应用配色方案联动
  ".cm-tooltip": {
    backgroundColor: "var(--bg-card)",
    border: "1px solid var(--hairline)",
    color: "var(--ink)",
    borderRadius: "8px",
    overflow: "hidden",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "3px 8px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent)",
    color: "#fff",
  },
  ".cm-tooltip-autocomplete ul li[aria-selected] .cm-completionDetail": { color: "rgba(255,255,255,0.75)" },
  ".cm-completionDetail": { color: "var(--ink-secondary)", fontStyle: "normal", marginLeft: "8px" },
  // @ 下拉每项：第一行 slug+作者（12px），第二行起完整标题（10px，允许折 3 行）
  ".cm-tooltip.cm-tooltip-autocomplete .cm-completionLabel": { fontSize: "12px" },
  ".cm-tooltip-autocomplete ul li[aria-selected] .cm-completionLabel": { color: "inherit" },
  ".cm-at-title": {
    fontSize: "10px",
    lineHeight: "1.4",
    color: "var(--ink-secondary)",
    whiteSpace: "normal",
    maxWidth: "300px",
    display: "-webkit-box",
    WebkitLineClamp: "3",
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:has(.cm-at-title)": { padding: "4px 8px" },
  ".cm-completionInfo": {
    backgroundColor: "var(--bg-card)",
    border: "1px solid var(--hairline)",
    color: "var(--ink)",
    borderRadius: "8px",
    padding: "6px 8px",
  },
  // @ 文献引用：圆角矩形高亮（颜色随编辑器主题走）
  ".cm-zot-mention": {
    borderRadius: "6px",
    padding: "0 4px",
    margin: "0 1px",
    backgroundColor: "color-mix(in srgb, var(--accent) 13%, transparent)",
    border: "1px solid color-mix(in srgb, var(--accent) 38%, transparent)",
    color: "var(--accent)",
    fontWeight: "500",
  },
});

// —— @ 引用圆角矩形高亮：扫描可见范围，给 @slug（含中文 slug）加装饰 ——

const mentionMark = Decoration.mark({ class: "cm-zot-mention" });

function buildMentions(view: EditorView): DecorationSet {
  const b = new RangeSetBuilder<Decoration>();
  // 匹配 @slug：slug 为 非空白、非全角括号/标点 的连续串（插入格式为 @slug（姓 年份 …））
  const re = /(^|[\s「『（(\[{])@[^\s@（）()，,。.；;：:！!？?"'》」』\]}]+/gu;
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = from + m.index + m[1].length;
      const end = start + (m[0].length - m[1].length);
      if (end > start) b.add(start, end, mentionMark);
    }
  }
  return b.finish();
}

// —— v0.10.98 PDF 标签页浏览位置记忆（会话内）：key = 项目根+相对路径，比例制 ——
const pdfPosMem = new Map<string, { y: number; x: number }>();

// —— PDF 页锚点（MinerU 产物中的 <!-- page N of M --> 标记） ——
const PAGE_MARK_RE = /<!--\s*page\s+(\d+)\s+of\s+(\d+)\s*-->/g;

// —— 大纲导航 ——

export interface OutlineItem {
  level: number;
  text: string;
  /** 标题行在文档中的偏移（行首 # 的位置） */
  pos: number;
}

/** 扫描 Markdown 标题（ATX 式，允许前导空格 ≤3），返回大纲 */
function scanOutline(doc: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  let pos = 0;
  for (const line of doc.split("\n")) {
    const m = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) items.push({ level: m[1].length, text: m[2].slice(0, 60), pos });
    pos += line.length + 1;
  }
  return items;
}

/** 光标位置所在页（pos 之前最后一个页标记） */
function pageAt(text: string, pos: number): { n: number; total: number } | null {
  PAGE_MARK_RE.lastIndex = 0;
  let cur: { n: number; total: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = PAGE_MARK_RE.exec(text)) !== null) {
    if (m.index > pos) break;
    cur = { n: Number(m[1]), total: Number(m[2]) };
  }
  return cur;
}

/** 第 target 页标记在文档中的位置 */
function pagePos(text: string, target: number): number | null {
  PAGE_MARK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PAGE_MARK_RE.exec(text)) !== null) {
    if (Number(m[1]) === target) return m.index;
  }
  return null;
}

/** v0.10.75（用户裁定）：源码模式已开放编辑；isReadOnlyRel 现在只表示「literature 文献稿」
 *  （决定阅读模式默认/融合视图/@补全的文献上下文），不再绑定编辑器只读。批注仍走 notes/ 通道 */
/** 文献转存稿：literature/<dir>/<base>.md（v0.13.29 统一同名；兼容旧 -fusion/paper；阅读模式默认开启） */
export function isPaperRel(rel: string): boolean {
  return isLiteratureDisplayRel(rel);
}

export function isReadOnlyRel(rel: string): boolean {
  return rel.startsWith("literature/") && rel.endsWith(".md");
}

/** v0.12.10：文献条目目录（literature/<slug>），非文献返回 null。 */
function literatureDirOf(rel: string): string | null {
  const m = /^literature\/([^/]+)\//.exec(rel);
  return m ? `literature/${m[1]}` : null;
}

const OCR_STATUS_LABEL: Record<OcrHealthLite["status"], string> = {
  ok: "正常",
  warn: "注意",
  fail: "失败",
  degraded: "降级",
};

function ocrStatusColor(status: OcrHealthLite["status"] | null): string {
  switch (status) {
    case "ok":
      return "#34d399";
    case "warn":
      return "#d97706";
    case "fail":
      return "#dc2626";
    case "degraded":
      return "#94a3b8";
    default:
      return "var(--ink-tertiary)";
  }
}

/** 图像标签页（png/jpg/jpeg，含 .clean.png 增强产物） */
function isImageRel(rel: string): boolean {
  return /\.(png|jpe?g)$/i.test(rel);
}

/** 图像预览：data URL 加载 + 缩放 + 原图/增强图对照 */
function ImageViewer({
  root,
  rel,
  onOcrDone,
  onError,
}: {
  root: string;
  rel: string;
  onOcrDone?: (mdRel: string) => void;
  onError?: (msg: string) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [alt, setAlt] = useState<{ label: string; rel: string; url: string } | null>(null);
  const [showAlt, setShowAlt] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [err, setErr] = useState<string | null>(null);
  const [ocring, setOcring] = useState(false);

  const runOcr = async () => {
    if (ocring) return;
    setOcring(true);
    setErr(null);
    convertStart(rel, "手写识别中…");
    try {
      const r = await imageOcr(root, rel);
      convertFinish(rel, true, r.mdPath, root);
      // 通知 App 层编排后续流程（PaddleOCR → AI 校对；其余引擎仅作记录）
      emitOcrDone({
        root,
        // v0.10.60：合成笔记可能已按标题改名——校对要找新路径的原稿
        imageRel: r.imageRel ?? rel,
        noteRel: r.mdPath,
        engine: r.paddleJsonRel ? "paddleocr" : "mineru",
        ocrMd: r.ocrMd,
        jsonRel: r.paddleJsonRel,
        // v0.11.29：EditorPane 的 imageOcr 不产扫描版页图 → 空=旧的原照路径
        scanPages: [],
      });
      onOcrDone?.(r.mdPath);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      convertFinish(rel, false, msg, root);
      if (onError) onError(`手写识别失败：${msg}`);
      else setErr(msg);
    } finally {
      setOcring(false);
    }
  };

  const isClean = rel.toLowerCase().endsWith(".clean.png");
  // 原图 ↔ 增强图 的互查候选路径
  const altCandidates: { label: string; rel: string }[] = isClean
    ? [".png", ".jpg", ".jpeg"].map((ext) => ({
        label: "原图",
        rel: rel.replace(/\.clean\.png$/i, ext),
      }))
    : [
        {
          label: "增强图",
          rel: rel.replace(/\.(png|jpe?g)$/i, "") + ".clean.png",
        },
      ];

  useEffect(() => {
    let dead = false;
    setZoom(1);
    setShowAlt(false);
    setErr(null);
    setUrl(null);
    setAlt(null);
    imageDataUrl(root, rel)
      .then((u) => !dead && setUrl(u))
      .catch((e) => !dead && setErr(String(e)));
    // 探测对照图是否存在（依次尝试候选，命中第一个即停）
    (async () => {
      for (const c of altCandidates) {
        if (c.rel === rel) continue;
        try {
          const u = await imageDataUrl(root, c.rel);
          if (dead) return;
          setAlt({ ...c, url: u });
          return;
        } catch {
          /* 不存在则试下一个 */
        }
      }
    })();
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, rel]);

  const curUrl = showAlt && alt ? alt.url : url;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[11px]"
        style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
      >
        <span className="font-medium" style={{ color: "var(--ink)" }}>
          {tabName(showAlt && alt ? alt.rel : rel)}
        </span>
        {isClean && <span className="rounded px-1" style={{ background: "color-mix(in srgb, var(--accent) 15%, transparent)", color: "var(--accent)" }}>扫描增强</span>}
        {alt && (
          <button
            className="btn-ghost rounded border px-1.5 py-0.5"
            style={{ borderColor: "var(--hairline)" }}
            onClick={() => setShowAlt((v) => !v)}
          >
            {showAlt ? `看${isClean ? "增强" : "原"}` : `对照${alt.label}`}
          </button>
        )}
        <span className="ml-auto flex items-center gap-1">
          <button
            className="btn-ghost rounded border px-1.5 py-0.5"
            style={{ borderColor: "var(--hairline)" }}
            disabled={ocring}
            title="MinerU 手写识别（本地引擎），结果写回同 stem 笔记占位或 <stem>-ocr.md"
            onClick={() => void runOcr()}
          >
            {ocring ? "识别中…" : "🔤 手写识别"}
          </button>
          <button className="btn-ghost rounded border px-1.5 py-0.5" style={{ borderColor: "var(--hairline)" }} onClick={() => setZoom((z) => Math.max(0.2, +(z / 1.2).toFixed(2)))}>−</button>
          <button className="btn-ghost w-12 rounded border px-1 py-0.5 text-center" style={{ borderColor: "var(--hairline)" }} onClick={() => setZoom(1)} title="复位到 100%">
            {Math.round(zoom * 100)}%
          </button>
          <button className="btn-ghost rounded border px-1.5 py-0.5" style={{ borderColor: "var(--hairline)" }} onClick={() => setZoom((z) => Math.min(5, +(z * 1.2).toFixed(2)))}>＋</button>
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto" style={{ background: "var(--bg, transparent)" }}>
        {err && (
          <div className="p-4 text-[13px]" style={{ color: "var(--ink-secondary)" }}>
            图像加载失败：{err}
          </div>
        )}
        {!err && !curUrl && (
          <div className="p-4 text-[13px]" style={{ color: "var(--ink-secondary)" }}>加载中…</div>
        )}
        {curUrl && (
          <div className="flex min-h-full justify-center p-4">
            <img
              src={curUrl}
              alt={rel}
              draggable={false}
              style={{
                width: `${zoom * 100}%`,
                maxWidth: zoom <= 1 ? "100%" : undefined,
                objectFit: "contain",
                imageRendering: zoom > 2 ? "pixelated" : undefined,
              }}
            />
          </div>
        )}
      </div>

    </div>
  );
}

/** PDF 标签页 */
function isPdfRel(rel: string): boolean {
  return /\.pdf$/i.test(rel);
}

/** 渲染倍率上限（zoom × dpr 的乘积封顶，防误触放大爆内存） */
const MAX_RENDER_SCALE = 8;

/** PDF 预览：pdf.js 逐页 canvas。
 *  - 渲染倍率 = 缩放 × devicePixelRatio，高分屏（Retina）同样清晰
 *  - 缩放：工具栏 ＋/－/百分比，或 ⌘/Ctrl + 滚轮；「适应宽度」默认开
 *  - 跳页：页码输入回车 / ◀ ▶；滚动时实时显示当前页
 *  - 页数过多时仅渲染前 300 页 */
function PdfViewer({
  root,
  rel,
  appDark,
  onConverted,
  onError,
}: {
  root: string;
  rel: string;
  appDark?: boolean;
  onConverted?: (mdRel: string) => void;
  onError?: (msg: string) => void;
}) {
  const [numPages, setNumPages] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  // v0.10.44 渲染失败页码（逐页隔离后不应再出现整轮中断，留作可见提示）
  const [failedPages, setFailedPages] = useState<number[]>([]);
  const [converting, setConverting] = useState(false);
  const [curPage, setCurPage] = useState(1);
  const [pageInput, setPageInput] = useState("");
  // zoom：1 = 100%（CSS 像素与 PDF pt 等大）；fitW 时忽略 zoom，按容器宽度算
  const [zoom, setZoomState] = useState(1);
  const [fitW, setFitW] = useState(true);
  const [fitTick, setFitTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<import("pdfjs-dist").PDFDocumentProxy | null>(null);
  const canvasesRef = useRef<HTMLCanvasElement[]>([]);
  const baseSizeRef = useRef<{ w: number; h: number }[]>([]);
  const tokenRef = useRef(0);
  // v0.10.33 触控板 pinch 手势合并：一次手势吐几十个小 delta 事件，
  // 期间只改 canvas 的 CSS 尺寸做即时预览（不触发 React 重渲染/重绘位图），
  // 手势结束（150ms 无新事件）后一次性提交有效倍率 → 只重绘一轮。
  const gestureRef = useRef<{ base: number; delta: number; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  // v0.10.44 渲染串行链：新一轮渲染必须等上一轮完全退出再开始。
  // 否则容器尺寸变化（滚动条出现、精修后目录树刷新挤占 pane 宽度等）触发
  // fitTick 重渲染时，两轮会并发对同一 canvas 调 page.render()，
  // pdf.js 抛「Cannot use the same canvas during multiple render() operations」，
  // 两轮相继死亡 → 只显示第一页（其余页空白占位、无报错）。
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  // v0.10.64：离屏重绘用的共享 scratch canvas（渲染链串行，单实例安全复用）
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // v0.10.64：工具栏缩放动作的滚动锚点（比例制，渲染 effect 置完 CSS 尺寸后消费）
  const zoomAnchorRef = useRef<{ ratioY: number; oy: number; ratioX: number; ox: number } | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const fitWRef = useRef(fitW);
  fitWRef.current = fitW;

  /** 当前 CSS 口径的有效倍率（不含 dpr） */
  const cssScaleOf = useCallback((pageW: number) => {
    if (!fitWRef.current) return zoomRef.current;
    const cw = (containerRef.current?.clientWidth ?? 800) - 8;
    return Math.max(0.2, Math.min(6, cw / pageW));
  }, []);

  // v0.10.98 标签页浏览位置记忆（会话内，比例制）——PDF 标签页切走再切回不再回开头。
  // 占位 canvas 加载时即带 CSS 尺寸，scrollHeight 早稳定；恢复跟随 numPages（加载完再落位）。
  const pdfMemKey = `${root}::${rel}`;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const save = () => {
      if (el.scrollHeight > 0) {
        pdfPosMem.set(pdfMemKey, {
          y: el.scrollTop / el.scrollHeight,
          x: el.scrollWidth > el.clientWidth ? el.scrollLeft / el.scrollWidth : 0,
        });
      }
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        save();
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      save();
      el.removeEventListener("scroll", onScroll);
    };
  }, [pdfMemKey]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || numPages === 0) return;
    const saved = pdfPosMem.get(pdfMemKey);
    if (!saved) return;
    let t2 = 0;
    const t1 = requestAnimationFrame(() => {
      t2 = requestAnimationFrame(() => {
        if (el.scrollHeight > 0) el.scrollTop = saved.y * el.scrollHeight;
        if (el.scrollWidth > el.clientWidth) el.scrollLeft = saved.x * el.scrollWidth;
      });
    });
    return () => {
      cancelAnimationFrame(t1);
      if (t2) cancelAnimationFrame(t2);
    };
  }, [pdfMemKey, numPages]);

  const convert = async () => {
    if (converting) return;
    setConverting(true);
    setErr(null);
    convertStart(rel, "准备转换…");
    try {
      // 用设置里选定的 PDF 引擎（不再硬编码 mineru）
      const { loadSettings } = await import("../lib/settings");
      const engine = loadSettings().pdfEngine ?? "mineru";
      const r = await pdfConvert(root, rel, engine);
      convertFinish(rel, true, `${r.mdPath}（约 ${r.pages} 页，图片 ${r.images} 张）`, root);
      // 通知 App 层编排后续流程（LLM 质检）
      emitPdfConverted({ root, rel, mdPath: r.mdPath, jsonRel: r.jsonRel ?? null });
      onConverted?.(r.mdPath);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      convertFinish(rel, false, msg, root);
      if (onError) onError(`PDF 转换失败：${msg}`);
      else setErr(msg);
    } finally {
      setConverting(false);
    }
  };

  // —— 加载文档 + 建占位 canvas（记录每页 1x 尺寸，供缩放/布局用） ——
  useEffect(() => {
    let dead = false;
    let doc: import("pdfjs-dist").PDFDocumentProxy | null = null;
    tokenRef.current++;
    setErr(null);
    setNumPages(0);
    setCurPage(1);
    setLoading(true);
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const dataUrl = await pdfDataUrl(root, rel);
        const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        doc = await pdfjs.getDocument({ data: bytes }).promise;
        if (dead) return;
        const total = Math.min(doc.numPages, 300);
        const container = containerRef.current;
        if (!container) return;
        container.innerHTML = "";
        const canvases: HTMLCanvasElement[] = [];
        const base: { w: number; h: number }[] = [];
        for (let p = 1; p <= total; p++) {
          const page = await doc.getPage(p);
          const vp = page.getViewport({ scale: 1 });
          base.push({ w: vp.width, h: vp.height });
          const c = document.createElement("canvas");
          c.style.margin = "0 auto 12px";
          c.style.display = "block";
          c.style.boxShadow = "0 1px 4px rgba(0,0,0,0.25)";
          // 先按当前缩放摆好 CSS 尺寸，渲染完成前页面不塌陷
          const s = cssScaleOf(vp.width);
          c.style.width = `${vp.width * s}px`;
          c.style.height = `${vp.height * s}px`;
          container.appendChild(c);
          canvases.push(c);
          page.cleanup();
        }
        if (dead) return;
        canvasesRef.current = canvases;
        baseSizeRef.current = base;
        docRef.current = doc;
        setNumPages(total);
        setLoading(false);
      } catch (e) {
        if (!dead) {
          setErr(String(e));
          setLoading(false);
        }
      }
    })();
    return () => {
      dead = true;
      tokenRef.current++;
      docRef.current = null;
      canvasesRef.current = [];
      baseSizeRef.current = [];
      void doc?.destroy();
    };
  }, [root, rel, cssScaleOf]);

  // —— 渲染 / 缩放重渲染（token 取消旧任务；先统一改 CSS 尺寸防滚动条跳动） ——
  // v0.10.44：逐页隔离失败 + 20s 看门狗。此前任何一页 render 抛错/卡死都会让整个
  // 循环静默中断（表现为「只能显示第一页」，后续页全是空白占位 canvas 且无报错），
  // 且用户实测发生在 LLM 精修后切回 PDF 标签的场景——根因是单页故障拖垮整轮循环。
  useEffect(() => {
    const doc = docRef.current;
    const total = numPages;
    if (!doc || !total) return;
    const token = ++tokenRef.current;
    const dpr = window.devicePixelRatio || 1;
    const canvases = canvasesRef.current;
    const base = baseSizeRef.current;
    setRendering(true);
    const run = async () => {
      // 串行性由外层 .then 链保证（新 run 等旧 run 的循环整体落定），
      // 此处只需确认自己没有在排队期间被更新的 run 取代
      if (token !== tokenRef.current) return;
      const failed: number[] = [];
      for (let p = 1; p <= total; p++) {
        const b = base[p - 1];
        const c = canvases[p - 1];
        if (!b || !c) continue;
        const s = Math.min(MAX_RENDER_SCALE, cssScaleOf(b.w) * dpr);
        c.style.width = `${(b.w * s) / dpr}px`;
        c.style.height = `${(b.h * s) / dpr}px`;
      }
      // v0.10.64：工具栏缩放（＋/－/适应宽度）的滚动锚点在这里消费——
      // CSS 尺寸刚按新倍率落定（同一同步块内），按比例还原滚动位置，画面围绕锚点缩放。
      // 滚轮/pinch 手势不需要：previewGesture 每个 tick 都原地锚定，提交后尺寸不变。
      const za = zoomAnchorRef.current;
      zoomAnchorRef.current = null;
      if (za) {
        const sc = scrollRef.current;
        if (sc && sc.scrollHeight > 0) {
          sc.scrollTop = za.ratioY * sc.scrollHeight - za.oy;
          if (sc.scrollWidth > sc.clientWidth) sc.scrollLeft = za.ratioX * sc.scrollWidth - za.ox;
        }
      }
      // v0.10.64：可视区优先 + 离屏位图搬移，治缩放频闪——
      //  1) 顺序按「距视口中心的距离」排：缩放后正在看的几页最先重绘，不用等全文 300 页轮完；
      //  2) 先渲到离屏 canvas 再同步 drawImage 上屏：目标 canvas 的清屏与位图搬移在同一帧内
      //     完成，可视页不再经历「清空 → 等待 render 完成」的白屏窗口（旧实现直接对可见
      //     canvas 调 page.render，render 一 await 就是一帧以上的空白，逐页闪）。
      const scroller = scrollRef.current;
      let order: number[] = [];
      for (let idx = 0; idx < total; idx++) order.push(idx);
      if (scroller) {
        const center = scroller.scrollTop + scroller.clientHeight / 2;
        order = order
          .map((idx) => {
            const c = canvases[idx];
            const d = c ? Math.abs(c.offsetTop + c.offsetHeight / 2 - center) : Infinity;
            return { idx, d };
          })
          .sort((a, b) => a.d - b.d)
          .map((x) => x.idx);
      }
      const scratch = scratchCanvasRef.current ?? (scratchCanvasRef.current = document.createElement("canvas"));
      for (const idx of order) {
        if (token !== tokenRef.current) return;
        const p = idx + 1;
        const b = base[idx];
        const c = canvases[idx];
        if (!b || !c) {
          failed.push(p);
          continue;
        }
        try {
          const page = await doc.getPage(p);
          if (token !== tokenRef.current) {
            page.cleanup();
            return;
          }
          const scale = Math.min(MAX_RENDER_SCALE, cssScaleOf(b.w) * dpr);
          const viewport = page.getViewport({ scale });
          const w = Math.floor(viewport.width);
          const h = Math.floor(viewport.height);
          // 看门狗：单页渲染卡死（WKWebView 上个别 PDF 的 render promise 永不落定）
          // 时 cancel 该任务继续后续页，不再整轮陪葬
          scratch.width = w;
          scratch.height = h;
          const task = page.render({ canvas: scratch, canvasContext: scratch.getContext("2d")!, viewport });
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            task.promise,
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => {
                task.cancel();
                rej(new Error("page render timeout"));
              }, 20000);
            }),
          ]).finally(() => clearTimeout(timer));
          page.cleanup();
          // 同帧换页：清屏（width 赋值）与 drawImage 之间无 await，浏览器一帧内完成，
          // 旧位图在新位图就绪前一直留在屏上 → 无白屏闪烁
          const ctx = c.getContext("2d")!;
          c.width = w;
          c.height = h;
          ctx.drawImage(scratch, 0, 0);
        } catch (e) {
          console.error(`[PdfViewer] 第 ${p} 页渲染失败:`, e);
          failed.push(p);
        }
      }
      if (token === tokenRef.current) {
        setRendering(false);
        setFailedPages(failed);
      }
    };
    // 链式排队：effect 重入（fitTick 等）时新 run 排在旧 run 之后，而非并发
    renderChainRef.current = renderChainRef.current.then(run, run);
    return () => {
      tokenRef.current++;
    };
  }, [numPages, zoom, fitW, fitTick, cssScaleOf]);

  // 适应宽度模式下跟随窗口/pane 尺寸变化
  useEffect(() => {
    if (!fitW) return;
    const el = containerRef.current;
    if (!el) return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      setFitTick((t) => t + 1);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitW]);

  // —— 跳页 / 滚动同步当前页 ——
  const goto = useCallback(
    (n: number) => {
      const t = Math.max(1, Math.min(numPages || 1, n));
      canvasesRef.current[t - 1]?.scrollIntoView({ behavior: "smooth", block: "start" });
      setCurPage(t);
    },
    [numPages],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !numPages) return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const box = el.getBoundingClientRect();
        const midY = box.top + el.clientHeight / 2;
        const canvases = canvasesRef.current;
        let n = 1;
        for (let i = 0; i < canvases.length; i++) {
          const r = canvases[i].getBoundingClientRect();
          if (r.top + r.height / 2 <= midY) n = i + 1;
          else break;
        }
        setCurPage(n);
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [numPages]);

  // —— 缩放操作 ——
  const visualScaleNow = useCallback(async () => {
    const doc = docRef.current;
    const b = baseSizeRef.current[0];
    if (!doc || !b) return zoomRef.current;
    return cssScaleOf(b.w);
  }, [cssScaleOf]);

  /** 记录缩放前视口锚点（比例制）：工具栏按钮没有鼠标坐标，默认锚视口中心 */
  const captureZoomAnchor = useCallback((clientX?: number, clientY?: number) => {
    const el = scrollRef.current;
    if (!el || el.scrollHeight === 0) return;
    const rect = el.getBoundingClientRect();
    const ox = clientX !== undefined ? clientX - rect.left : el.clientWidth / 2;
    const oy = clientY !== undefined ? clientY - rect.top : el.clientHeight / 2;
    zoomAnchorRef.current = {
      ratioY: (el.scrollTop + oy) / el.scrollHeight,
      oy,
      ratioX: el.scrollWidth > el.clientWidth ? (el.scrollLeft + ox) / el.scrollWidth : 0,
      ox,
    };
  }, []);

  const applyZoomStep = useCallback((factor: number) => {
    void visualScaleNow().then((s) => {
      captureZoomAnchor();
      setFitW(false);
      setZoomState(Math.max(0.3, Math.min(6, s * factor)));
    });
  }, [visualScaleNow, captureZoomAnchor]);

  const zoomTo = useCallback((z: number) => {
    captureZoomAnchor();
    setFitW(false);
    setZoomState(Math.max(0.3, Math.min(6, z)));
  }, [captureZoomAnchor]);

  const toggleFit = useCallback(() => {
    if (fitW) {
      // 关闭时按当前视觉倍率接管，页面不跳动
      void visualScaleNow().then((s) => {
        captureZoomAnchor();
        setZoomState(s);
        setFitW(false);
      });
    } else {
      captureZoomAnchor();
      setFitW(true);
    }
  }, [fitW, visualScaleNow, captureZoomAnchor]);

  // ⌘/Ctrl + 滚轮缩放
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 手势期间仅改 CSS 尺寸预览，结束后再提交（见 gestureRef 注释）。
    // v0.10.64：每个 tick 都以鼠标位置为锚点——缩放前记录指针下的内容比例，
    // 改完尺寸同步还原滚动位置（用户实测：缩放中心漂移、画面向上收缩）。
    const previewGesture = (s: number, cx: number, cy: number) => {
      const base = baseSizeRef.current;
      const canvases = canvasesRef.current;
      const rect = el.getBoundingClientRect();
      const ox = cx - rect.left;
      const oy = cy - rect.top;
      const ratioY = el.scrollHeight > 0 ? (el.scrollTop + oy) / el.scrollHeight : 0;
      const ratioX = el.scrollWidth > el.clientWidth ? (el.scrollLeft + ox) / el.scrollWidth : 0;
      for (let i = 0; i < canvases.length; i++) {
        canvases[i].style.width = `${base[i].w * s}px`;
        canvases[i].style.height = `${base[i].h * s}px`;
      }
      // 尺寸同步落定（强制一次 layout 后读 scrollHeight），按比例还原指针下的内容点
      if (el.scrollHeight > 0) el.scrollTop = ratioY * el.scrollHeight - oy;
      if (el.scrollWidth > el.clientWidth) el.scrollLeft = ratioX * el.scrollWidth - ox;
    };
    const commitGesture = () => {
      const g = gestureRef.current;
      gestureRef.current = null;
      if (!g) return;
      // pinch 张开（两指外扩）deltaY 为负 → 放大：符号必须取反
      const final = Math.max(0.3, Math.min(6, g.base * Math.pow(1.15, -g.delta / 200)));
      // 与当前视觉倍率几乎一致就不提交：避免无谓的整轮位图重绘（频闪主因之一）
      if (Math.abs(final - cssScaleOf(baseSizeRef.current[0]?.w ?? 612)) < 0.002) return;
      setFitW(false);
      setZoomState(final);
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      let g = gestureRef.current;
      if (!g) {
        g = { base: cssScaleOf(baseSizeRef.current[0]?.w ?? 612), delta: 0, timer: null };
        gestureRef.current = g;
      }
      g.delta += d;
      previewGesture(Math.max(0.3, Math.min(6, g.base * Math.pow(1.15, -g.delta / 200))), e.clientX, e.clientY);
      if (g.timer) clearTimeout(g.timer);
      g.timer = setTimeout(commitGesture, 150);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      const g = gestureRef.current;
      if (g?.timer) clearTimeout(g.timer);
      gestureRef.current = null;
    };
  }, [cssScaleOf]);

  const tbBtn =
    "btn-ghost rounded border px-1.5 py-0.5 leading-none" + (rendering ? " opacity-60" : "");

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[11px]"
        style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
      >
        <span className="font-medium" style={{ color: "var(--ink)" }}>{tabName(rel)}</span>
        <span>PDF 浏览</span>
        {numPages > 0 && <span>共 {numPages} 页</span>}
        {rendering && !loading && <span>渲染中…</span>}
        {failedPages.length > 0 && (
          <span style={{ color: "var(--accent)" }} title={`第 ${failedPages.join("、")} 页渲染失败（已跳过，其余页不受影响）`}>
            ⚠ {failedPages.length} 页渲染失败
          </span>
        )}

        {/* 跳页 */}
        <span className="ml-2 inline-flex items-center gap-1">
          <button
            className={tbBtn}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages || converting}
            title="上一页"
            onClick={() => goto(curPage - 1)}
          >
            ◀
          </button>
          <input
            className="w-10 rounded border px-1 py-0.5 text-center"
            style={{ borderColor: "var(--hairline)", background: "transparent", color: "var(--ink)" }}
            value={pageInput}
            placeholder={String(curPage)}
            onChange={(e) => setPageInput(e.target.value.replace(/\D/g, ""))}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              const n = parseInt(pageInput, 10);
              if (n >= 1) goto(n);
              setPageInput("");
            }}
            title="输入页码，回车跳转"
          />
          <span>/ {numPages || "–"}</span>
          <button
            className={tbBtn}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages || converting}
            title="下一页"
            onClick={() => goto(curPage + 1)}
          >
            ▶
          </button>
        </span>

        {/* 缩放 */}
        <span className="inline-flex items-center gap-1">
          <button
            className={tbBtn}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages}
            title="缩小（⌘/Ctrl + 滚轮亦可）"
            onClick={() => applyZoomStep(1 / 1.2)}
          >
            －
          </button>
          <button
            className={tbBtn + " min-w-12"}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages}
            title="实际大小（100%）"
            onClick={() => zoomTo(1)}
          >
            100%
          </button>
          <button
            className={tbBtn}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages}
            title="放大（⌘/Ctrl + 滚轮亦可）"
            onClick={() => applyZoomStep(1.2)}
          >
            ＋
          </button>
          <button
            className={tbBtn + (fitW ? " is-on" : "")}
            style={{ borderColor: "var(--hairline)" }}
            disabled={!numPages}
            title="适应窗口宽度（随窗口自动调整）"
            onClick={toggleFit}
          >
            适应宽度
          </button>
        </span>

        <button
          className="btn-ghost ml-auto rounded border px-1.5 py-0.5"
          style={{ borderColor: "var(--hairline)" }}
          disabled={converting}
          title="按设置里的引擎转换（PDF → Markdown，页码锚点 + 公式），后台运行；结果保存在 PDF 同目录"
          onClick={() => void convert()}
        >
          {converting ? "转换中…（后台运行，可继续干活）" : "⇪ 转为 Markdown"}
        </button>
      </div>
      <div
        ref={scrollRef}
        className={"min-h-0 flex-1 overflow-auto p-4" + (appDark ? " pdf-dark" : "")}
        style={{ background: "var(--bg, transparent)" }}
      >
        {err && (
          <div className="text-[13px]" style={{ color: "var(--ink-secondary)" }}>PDF 加载失败:{err}</div>
        )}
        {!err && loading && (
          <div className="text-[13px]" style={{ color: "var(--ink-secondary)" }}>PDF 加载中…</div>
        )}
        <div ref={containerRef} />
      </div>

    </div>
  );
}

const mentionPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildMentions(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = buildMentions(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

// 代码模式中，合法 YAML 由上方 Notion 属性区负责显示与编辑；这里只把对应源码行视觉隐藏。
// 使用 line decoration 而非裁掉文档：所有 CodeMirror 偏移、撤销历史、正文光标与保存内容都不变。
const frontMatterSourcePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildFrontMatterSourceDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = buildFrontMatterSourceDecorations(update.view);
    }
  },
  { decorations: (value) => value.decorations },
);

// v0.13.47：源码选区高亮。sidecar 里 quote 型高亮原本只在渲染 DOM 上 applyHighlights，
// 源码模式看不到任何结果；而源码选区包含 fenced code 时，渲染侧也因 pre/code skip 而不可见。
// 这里把同一份 sidecar 叠加为 CodeMirror 文本 mark；code=true 的选区在渲染侧允许进入 pre/code。
const setCodeHighlights = StateEffect.define<FusionQuote[]>();

const codeHighlightsField = StateField.define<FusionQuote[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCodeHighlights)) return e.value;
    return value;
  },
});

const codeHighlightsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildCodeHighlightDecorations(view);
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        u.startState.field(codeHighlightsField) !== u.state.field(codeHighlightsField)
      ) {
        this.decorations = buildCodeHighlightDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

function buildCodeHighlightDecorations(view: EditorView): DecorationSet {
  const hs = view.state.field(codeHighlightsField).filter((h) => !h.locator);
  if (!hs.length) return Decoration.none;
  const text = view.state.doc.toString();
  const normPos: number[] = [];
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) normPos.push(i);
  if (!normPos.length) return Decoration.none;
  const normText = normPos.map((i) => text[i]).join("");
  const ranges: { from: number; to: number; color: string }[] = [];
  for (const h of hs) {
    const q = normOf(h.quote);
    if (!q) continue;
    let from = 0;
    for (let k = 0; k < 8; k++) {
      const idx = normText.indexOf(q, from);
      if (idx < 0) break;
      const a = normPos[idx];
      const b = normPos[idx + q.length - 1] + 1;
      if (b > a) ranges.push({ from: a, to: b, color: h.color || DEFAULT_HIGHLIGHT_COLOR });
      from = idx + q.length;
    }
  }
  if (!ranges.length) return Decoration.none;
  // RangeSetBuilder 要求按位置升序；同一 from 的 mark 也要固定顺序。
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) {
    builder.add(
      r.from,
      r.to,
      Decoration.mark({ class: "cm-rf-hl", attributes: { style: `background-color: ${r.color};` } }),
    );
  }
  return builder.finish();
}

function buildFrontMatterSourceDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const fm = splitFrontMatter(view.state.doc.toString());
  if (!fm.present || fm.error) return builder.finish();
  let pos = 0;
  while (pos < fm.block.length) {
    const line = view.state.doc.lineAt(pos);
    builder.add(line.from, line.from, Decoration.line({ class: "cm-frontmatter-source" }));
    pos = line.to + 1;
  }
  return builder.finish();
}

// 自定义高亮：标题用强调色，代码/引用/链接按墨色层级
const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: "700", fontSize: "1.25em", color: "var(--ink)" },
  { tag: tags.heading2, fontWeight: "700", fontSize: "1.12em", color: "var(--ink)" },
  { tag: tags.heading3, fontWeight: "600", color: "var(--ink)" },
  { tag: tags.heading4, fontWeight: "600", color: "var(--ink)" },
  { tag: [tags.strong], fontWeight: "700", color: "var(--ink)" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.monospace, color: "var(--accent)" },
  { tag: [tags.keyword, tags.processingInstruction], color: "var(--syntax-keyword, var(--accent))", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
  { tag: [tags.propertyName, tags.labelName], color: "var(--syntax-property)" },
  { tag: [tags.function(tags.variableName), tags.standard(tags.variableName)], color: "var(--syntax-variable-3, var(--syntax-property))" },
  { tag: [tags.typeName, tags.className], color: "var(--syntax-property)" },
  { tag: tags.variableName, color: "var(--syntax-identifier, var(--syntax-variable-2, var(--ink)))" },
  { tag: tags.operator, color: "var(--syntax-operator, var(--ink-secondary))" },
  { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--ink-secondary)" },
  { tag: tags.quote, color: "var(--ink-secondary)", fontStyle: "italic" },
  { tag: tags.list, color: "var(--accent)" },
  { tag: tags.meta, color: "var(--ink-secondary)" },
  { tag: tags.comment, color: "var(--syntax-comment, var(--ink-secondary))", fontStyle: "italic" },
]);

/**
 * v0.11.79：把 marked-katex 的 display 公式与其后独立成段的编号合进同一行容器。
 * KaTeX 的 display 节点内部有大量嵌套 span，不能用非贪婪正则截取其外层节点；
 * 这里按 span 开闭标签计层找真实末尾，仅当公式与编号段之间没有别的内容时才合并。
 */
function mergeDisplayEquationTags(html: string): string {
  const tagRe = /<p>\s*(<span class="md-eqtag"[^>]*>[\s\S]*?<\/span>)\s*<\/p>/g;
  const displayEnd = (start: number): number => {
    const spans = /<\/?span\b[^>]*>/g;
    spans.lastIndex = start;
    let depth = 0;
    let token: RegExpExecArray | null;
    while ((token = spans.exec(html))) {
      depth += token[0].startsWith("</") ? -1 : 1;
      if (depth === 0) return spans.lastIndex;
    }
    return -1;
  };
  let result = "";
  let cursor = 0;
  let merged = 0;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html))) {
    const start = html.lastIndexOf('<span class="katex-display"', match.index);
    if (start < cursor) continue;
    const end = displayEnd(start);
    // 启发式环境提升可能让公式留在围栏内、编号段落落在 `</div></div>` 之后；
    // 只允许这类纯闭合标签夹在中间，并把编号放到公式旁、围栏闭合仍在合并容器之外。
    const between = end < 0 ? "" : html.slice(end, match.index);
    if (end < 0 || !/^(?:\s|<\/div>)*$/.test(between)) continue;
    result += html.slice(cursor, start);
    result += `<div class="md-eqline">${html.slice(start, end)}${match[1]}</div>${between}`;
    cursor = tagRe.lastIndex;
    merged++;
  }
  return merged ? result + html.slice(cursor) : html;
}

/** v0.12.21：连续阅读正文里的参考文献 chip（[@Rog69; @Rog68] → 可悬浮的 [Rog69; Rog68]）。 */
const PREVIEW_CITE_RE = /\[((?:@[A-Za-z0-9_-]+)(?:\s*[;；]\s*@[A-Za-z0-9_-]+){0,23})\]/g;
function tokenizePreviewCitations(md: string): string {
  return md.replace(PREVIEW_CITE_RE, (_all, inner: string) => {
    const keys = inner.split(/[;；]/).map((s) => s.trim().replace(/^@/, "")).filter(Boolean);
    if (!keys.length) return _all;
    const label = keys.map((k) => k.replace(/^ref-/, "")).join("; ");
    return `<span class="xref xref-cite" data-cite="${keys.join(";")}">[${label}]</span>`;
  });
}

// —— 连续阅读大文档：流式分块渲染 + 整页 LRU（借鉴 Oryx 首屏先出、后台补全）——
const NOTION_STREAM_MIN = 90_000;
const NOTION_CHUNK_TARGET = 48_000;
const NOTION_SLICE_MS = 12;

interface NotionPageModel {
  title: string;
  bodyHtml: string;
  eqPreviews: Map<string, string>;
  /** 流式渲染：首屏 HTML 与剩余源码块（后台逐块渲染并直接追加到正文容器）。 */
  firstHtml?: string;
  chunks?: string[];
  cacheKey?: string;
}

const NOTION_PAGE_CACHE = new LruCache<string, NotionPageModel>(2, 16_000_000);

function prepareNotionSource(md: string, rel: string): { title: string; eqTagged: string; eqPreviews: Map<string, string> } {
  const frontmatter = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const rawBody = frontmatter ? md.slice(frontmatter[0].length) : md;
  // v0.12.23：融合稿开头的 `# 标题` + `## 全文` 只是存储包装——连续阅读直接跳过，不生成只有标题和「全文」的空白首页。
  const body = stripStrayMetaBlocks(stripFusionWrapper(rawBody));
  const frontmatterTitle = frontmatter?.[1].match(/^title:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "");
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.replace(/[*_`]/g, "").trim();
  const title = heading || frontmatterTitle || rel.split("/").pop()?.replace(/\.md$/i, "") || "未命名";
  const content = body
    // v0.11.74：论文页的 {.title} 围栏块整个去掉——页头标题与 front matter TITLE 行已负责展示
    .replace(/(^|\n):{3,}[ \t]*\{[ \t]*\.title[ \t]*\}[ \t]*\n[\s\S]*?(?:\n:{3,}[ \t]*(?=\n|$))/, "$1")
    .replace(/^#\s+.+?\r?\n/m, "")
    .trimStart();
  // v0.11.76：公式编号自动标签 + 引用 chip（与分页阅读/编辑预览同一管线）
  // v0.12.21：先把作者-年份裸引用改成 [@Key]，再 token 成带 data-cite 的引用 chip
  const refEntries = extractReferences(content).entries;
  const cited = repairKeyCitations(content, new Set(refEntries.map((e) => e.key)));
  const eqTagged = autoEquationRefs(tokenizePreviewCitations(cited));
  // v0.11.78：公式编号引用悬停浮窗数据源——eqKey → 公式体 tex（同时收多行/单行 $$ 块）
  const eqPreviews = new Map<string, string>();
  const re = /\$\$(?:[ \t]*\n([\s\S]*?)\n\$\$|([^\n]*?)\$\$)[ \t]*(?:\n[ \t]*)?\{#eq:([A-Za-z0-9_'-]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(eqTagged))) {
    const tex = (m[1] ?? m[2] ?? "").trim();
    if (tex && !eqPreviews.has(m[3])) eqPreviews.set(m[3], tex);
  }
  return { title, eqTagged, eqPreviews };
}

// v0.11.66：正文里的 @slug 包成气泡；排除 eq:/fig:/tbl:/sec:/thm: 等 Pandoc 引用前缀
const NOTION_MENTION_RE = /(^|[^A-Za-z0-9@])@(?!eq:|fig:|tbl:|sec:|thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:)([A-Za-z0-9][A-Za-z0-9_-]*)(\uff08[^\uff09]*\uff09)?/g;

/** 连续阅读 HTML 后处理（@slug / 公式标签与引用 / 块引用 chip）；按块执行与整篇结果一致。 */
function transformNotionHtml(html: string): string {
  let bodyHtml = html.replace(
    NOTION_MENTION_RE,
    (_all, pre: string, slug: string, label: string) =>
      `${pre}<span class="md-mention" data-mention="${slug}">@${slug}${label ?? ""}</span>`,
  );
  bodyHtml = bodyHtml.replace(
    /\{#eq:(auto-\d{1,2}[a-z]?)('|&#39;)?\}/g,
    (_a, base: string, pr: string) => {
      const n = base + (pr ? "'" : "");
      return `<span class="md-eqtag" data-eq-src="{#eq:${n}}">(${n.slice("auto-".length)})</span>`;
    },
  );
  // v0.11.79：编号并入 display 公式容器后由 CSS 垂直居中到公式右侧。
  bodyHtml = mergeDisplayEquationTags(bodyHtml);
  // v0.11.76：圆括号 (@eq:auto-N) 形态也转成可点 chip
  bodyHtml = bodyHtml.replace(
    /([\[(])@eq:(auto-\d{1,2}[a-z]?)('|&#39;)?([\])])/g,
    (all, open: string, base: string, pr: string, close: string) => {
      if ((open === "(") !== (close === ")")) return all;
      const n = base + (pr ? "'" : "");
      return `${open}<span class="md-eqref" data-eq-src="${open}@eq:${n}${close}">(${n.slice("auto-".length)})</span>${close}`;
    },
  );
  // v0.11.72：块引用 chip + 高亮标签（[@thm:main] / [@slug#thm:main]）
  bodyHtml = hlLabelPass(bodyHtml);
  bodyHtml = blockRefChipPass(bodyHtml);
  return bodyHtml;
}

function renderNotionChunk(mdChunk: string): string {
  return transformNotionHtml(renderMdHtml(mdChunk));
}

function buildNotionPage(md: string, rel: string): NotionPageModel {
  const cacheKey = `${rel}\u0000${md}`;
  const hit = NOTION_PAGE_CACHE.get(cacheKey);
  if (hit) return hit;
  const src = prepareNotionSource(md, rel);
  if (src.eqTagged.length <= NOTION_STREAM_MIN) {
    const bodyHtml = renderNotionChunk(src.eqTagged);
    const model: NotionPageModel = { title: src.title, bodyHtml, eqPreviews: src.eqPreviews };
    NOTION_PAGE_CACHE.set(cacheKey, model, bodyHtml.length);
    return model;
  }
  const chunks = splitMarkdownChunks(src.eqTagged, NOTION_CHUNK_TARGET);
  if (chunks.length <= 1) {
    const bodyHtml = renderNotionChunk(src.eqTagged);
    const model: NotionPageModel = { title: src.title, bodyHtml, eqPreviews: src.eqPreviews };
    NOTION_PAGE_CACHE.set(cacheKey, model, bodyHtml.length);
    return model;
  }
  const firstHtml = renderNotionChunk(chunks[0]);
  return { title: src.title, bodyHtml: firstHtml, firstHtml, chunks, eqPreviews: src.eqPreviews, cacheKey };
}

function NotionPage({
  md,
  rel,
  root,
  project,
  refreshTree,
  onEdit,
  onOpenFile,
  onInfo,
  onError,
  lookupCite,
  pullCiteItem,
  onChange,
}: {
  md: string;
  onChange: (markdown: string) => void;
  rel: string;
  root: string;
  project: ProjectMeta;
  refreshTree: number;
  onEdit: (tab: "icon" | "cover") => void;
  onOpenFile?: (rel: string, anchor?: string) => void;
  onInfo?: (msg: string) => void;
  onError?: (msg: string) => void;
  lookupCite?: (slug: string) => Promise<ZoteroItem | null>;
  pullCiteItem?: (slug: string, item: ZoteroItem) => Promise<string | null>;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [cover, setCover] = useState<string | null>(null);
  // v0.11.66：@引文点击——项目内文献候选表（slug → 标题/路径）
  const [mentionMap, setMentionMap] = useState<Map<string, { title: string; rel: string }>>(new Map());
  const pullingRef = useRef(false);
  useEffect(() => {
    let dead = false;
    refCandidates(root)
      .then((list) => {
        if (!dead) setMentionMap(new Map(list.map((c) => [c.slug, { title: c.title, rel: c.rel }])));
      })
      .catch(() => {});
    return () => { dead = true; };
  }, [root, refreshTree]);
  useEffect(() => {
    let dead = false;
    coverDataUrl(root).then((url) => { if (!dead) setCover(url); }).catch(() => { if (!dead) setCover(null); });
    return () => { dead = true; };
  }, [root, refreshTree]);
  const page = useMemo(() => buildNotionPage(md, rel), [md, rel]);
  // 流式分块：首块已同步渲染，其余块在空闲切片里渲染并直接追加到正文容器（DOM 结构与整篇 innerHTML 一致）。
  const [streamDone, setStreamDone] = useState(0);
  useEffect(() => {
    setStreamDone(0);
    if (!page.chunks) return;
    const el = bodyRef.current;
    if (!el) return;
    const chunks = page.chunks;
    let cancelled = false;
    let timer: number | null = null;
    let idx = 1;
    let full = page.firstHtml ?? "";
    el.innerHTML = full;
    const step = () => {
      timer = null;
      if (cancelled) return;
      const started = performance.now();
      while (idx < chunks.length && performance.now() - started < NOTION_SLICE_MS) {
        const html = renderNotionChunk(chunks[idx++]);
        el.insertAdjacentHTML("beforeend", html);
        full += html;
      }
      if (idx < chunks.length) {
        timer = window.setTimeout(step, 0);
        return;
      }
      if (page.cacheKey) {
        NOTION_PAGE_CACHE.set(page.cacheKey, { title: page.title, bodyHtml: full, eqPreviews: page.eqPreviews }, full.length);
      }
      setStreamDone((n) => n + 1);
    };
    timer = window.setTimeout(step, 0);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [page]);
  // 流式补全完成前不做注水/绑定；完成后一次性接管整篇（与普通整页渲染同一口径）。
  const hydrateKey = page.chunks ? (streamDone > 0 ? `stream:${streamDone}` : "") : page.bodyHtml;
  useEffect(() => {
    if (!hydrateKey) return;
    const element = bodyRef.current;
    if (element) void hydrateImages(element, root, rel);
  }, [hydrateKey, root, rel]);
  // v0.13.48：连续阅读视图过去没有注入高亮。这里同时接管 quote 高亮（<mark>）与
  // 语义选区 locator 高亮（overlay），否则正文里加了高亮切到连续阅读会完全看不到。
  useEffect(() => {
    if (!hydrateKey) return;
    const element = bodyRef.current;
    if (!element) return;
    let dead = false;
    void loadHighlights(root, rel).then((hls) => {
      if (dead) return;
      applyHighlights(element, hls);
      setMdHighlightOverlay(element, hls);
    }).catch(() => {});
    return () => {
      dead = true;
      clearMdHighlightOverlay(element);
    };
  }, [hydrateKey, root, rel]);

  // CAS 代码块注水：连续阅读面 .cas-block 挂运行/停止 + 输出 + 临时 AI 对话，
  // 与预览/分页同 casScope(root, rel) 共享键池/状态。scope 清理由 EditorPane 中央效应负责。
  const casRootsRef = useRef<Root[]>([]);
  useEffect(() => {
    if (!hydrateKey) return;
    const el = bodyRef.current;
    if (!el) return;
    unmountCasRoots(casRootsRef.current);
    casRootsRef.current = hydrateCasBlocks(el, root, rel);
    return () => {
      unmountCasRoots(casRootsRef.current);
    };
  }, [hydrateKey, root, rel]);

  // v0.11.72：块引用 chip 绑定/悬停浮窗/点击跳转（正文渲染后注入，幂等）
  // v0.11.76：正文参考文献条目索引（[@ref-1] 悬停浮窗用：key → 条目文本）
  const citeEntries = useMemo(() => {
    const m = new Map<string, { key: string; text: string }>();
    try {
      const bodyOnly = md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      for (const e of extractReferences(bodyOnly).entries) {
        const term = { key: e.key, text: e.text };
        m.set(e.key.toLowerCase(), term);
        m.set(canonicalCiteKey(e.key), term);
      }
    } catch {
      /* 无参考文献区：空索引 */
    }
    return m;
  }, [md]);
  const lookupCiteKey = (key: string) =>
    citeEntries.get(key.toLowerCase()) ?? citeEntries.get(canonicalCiteKey(key));
  const blockRefCard = useBlockRefUi({
    containerRef: bodyRef,
    rel,
    root,
    noteText: () => md,
    refreshDep: hydrateKey,
    sameFileRel: rel,
    onOpenFile,
    mentionCard: (slug) => {
      const hit = lookupCiteKey(slug);
      if (hit) {
        return { title: `参考文献 [@${hit.key}]`, html: `<div class="pc-cite">${esc(hit.text)}</div>` };
      }
      const info = mentionMap.get(slug);
      if (info) {
        return {
          title: `常用参考文献 @${slug}`,
          html: `<div class="pc-cite"><b>${esc(info.title)}</b>${info.rel ? `<div style="opacity:.65;font-size:12px;margin-top:4px">${esc(info.rel)}</div>` : ""}</div>`,
        };
      }
      return null;
    },
    // v0.12.21：连续阅读引用 chip 悬停 → 条目文本；缺失条目显式提示
    citeCard: (cite) => {
      const keys = cite.split(";").map((k) => k.trim()).filter(Boolean);
      if (!keys.length) return null;
      const parts: string[] = [];
      const missing: string[] = [];
      for (const key of keys) {
        const hit = lookupCiteKey(key);
        if (hit) {
          parts.push(`<div class="pc-cite"><span class="pc-cite-no">[${esc(hit.key)}]</span> ${esc(hit.text)}</div>`);
        } else {
          missing.push(key);
        }
      }
      let html = parts.join("");
      if (missing.length) {
        html += `<div class="pc-cite" style="opacity:.65">参考文献区未找到：${esc(missing.join("、"))}（可能 OCR 丢失条目）</div>`;
      }
      return html ? { title: "参考文献", html } : null;
    },
    // v0.11.78：公式编号引用 chip（(@eq:auto-N)）悬停 → 目标公式浮窗
    eqRefCard: (eqSrc) => {
      const m = eqSrc.match(/^[\[(]@eq:([A-Za-z0-9_'-]+)[\])]$/);
      if (!m) return null;
      const tex = page.eqPreviews.get(m[1]);
      if (!tex) return null;
      return { title: `公式 (${m[1].replace(/^auto-/, "")})`, html: renderMdHtml(`$$\n${tex}\n$$`) };
    },
  });

  // v0.11.66：点 @引文 → 本地 literature/<slug>/ 直接打开；未解析查 Zotero 自动拉取后打开
  const onMentionClick = (event: ReactMouseEvent) => {
    const m = (event.target as HTMLElement).closest(".md-mention") as HTMLElement | null;
    if (!m) return;
    event.preventDefault();
    event.stopPropagation();
    const slug = m.dataset.mention ?? (m.textContent ?? "").replace(/^@/, "").split("（")[0].trim();
    if (!slug) return;
    const info = mentionMap.get(slug);
    if (info?.rel) {
      onOpenFile?.(info.rel);
      return;
    }
    if (pullingRef.current || !lookupCite || !pullCiteItem) return;
    pullingRef.current = true;
    void (async () => {
      try {
        const hit = await lookupCite(slug);
        if (!hit) {
          onInfo?.(`Zotero 中未找到 @${slug} 对应条目`);
          return;
        }
        const pulled = await pullCiteItem(slug, hit);
        if (pulled) {
          onInfo?.(`已从 Zotero 拉取：@${slug}`);
          onOpenFile?.(pulled);
        }
      } catch (err) {
        onError?.(`拉取 @${slug} 失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        pullingRef.current = false;
      }
    })();
  };
  return (
    <article className="notion-page" onClick={onMentionClick}>
      <div
        className={`notion-page-banner ${cover ? "has-cover" : ""}`}
        style={cover ? { backgroundImage: `url(${cover})` } : undefined}
      >
        {!cover && (
          <>
            <div className="notion-banner-orbit notion-banner-orbit-one" />
            <div className="notion-banner-orbit notion-banner-orbit-two" />
            <div className="notion-banner-grid" />
            <span className="notion-banner-caption">RESEARCH · CONNECT · DISCOVER</span>
          </>
        )}
        <button className="notion-cover-edit" onClick={(event) => { event.stopPropagation(); onEdit("cover"); }}>
          更换封面
        </button>
      </div>
      <div className="notion-page-content">
        <button className="notion-page-icon" onClick={() => onEdit("icon")} title="更换项目图标" aria-label="更换项目图标">
          {tablerName(project.icon) ? <TablerIcon icon={project.icon} size={26} /> : (project.icon ?? rel.split("/").pop()?.slice(0, 1).toUpperCase() ?? "R")}
        </button>
        <h1 className="notion-page-title">{page.title}</h1>
        <div className="notion-properties">
          <FrontMatterEditor markdown={md} citeKey={citeKeyOfRel(rel)} onChange={onChange} />
        </div>
        <div ref={bodyRef} className="notion-page-body md-preview md-notebody" dangerouslySetInnerHTML={{ __html: page.bodyHtml }} />
      </div>
      <BlockRefCard card={blockRefCard} />
    </article>
  );
}

/** 阶段 3 前置：CodeMirror 6 Markdown 编辑器（多标签、600ms 防抖落盘、⌘S 保存打点） */
export default function EditorPane({ project, zoteroDir, editorTheme, editorPalette, editorFont, editorFontSize, codeWidth, appDark, showCodeMode, openFileReq, closeTabReq, refreshTree, onChanged, onSnapshot, onError, onInfo, onOpenFile, onActiveTabChange, onDirtyFilesChange, onEditProjectAppearance, onOpenGallery, onOpenPalette, onOpenHistory }: Props) {
  // 注入 @ 补全的运行时上下文（模块级函数在补全触发时读取最新值）
  atCtx.root = project.root;
  atCtx.zoteroDir = zoteroDir;
  atCtx.onChanged = onChanged;
  atCtx.onSnapshot = onSnapshot;
  atCtx.onError = onError;
  const [tabs, setTabs] = useState<Tab[]>([{ rel: "project.md", dirty: false }]);
  const [active, setActive] = useState("project.md");
  // v0.13.5：阅读外观状态不再由 PaperReader 内部独占；编辑/连续/分页共用同一份 chrome。
  const paperChrome = usePaperChrome(project.root, active, appDark);
  /** 最近激活过的热标签（最多 MAX_HOT_TABS）；超过时其余干净的标签显示为休眠并保留快照。 */
  const [hotTabs, setHotTabs] = useState<string[]>(["project.md"]);
  /** 非活动标签的轻量快照。正文始终只在当前 CodeMirror/渲染视图里，后台不保留整篇 DOM。 */
  const tabSnapshotsRef = useRef<Record<string, TabSnapshot>>({});
  // 活动标签上报顶部工具条（面包屑）
  useEffect(() => {
    onActiveTabChange?.(active);
  }, [active, onActiveTabChange]);
  // v0.12.39：把未保存标签报给 App，WebDAV 自动同步拉取时避开这些本地缓冲区。
  const dirtyRelsKey = tabs.filter((t) => t.dirty).map((t) => t.rel).sort().join("\n");
  useEffect(() => {
    onDirtyFilesChange?.(project.root, dirtyRelsKey ? dirtyRelsKey.split("\n") : []);
  }, [project.root, dirtyRelsKey, onDirtyFilesChange]);
  useEffect(
    () => () => onDirtyFilesChange?.(project.root, []),
    [project.root, onDirtyFilesChange],
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReq = useRef(0);
  const hostRef = useRef<HTMLDivElement>(null);
  /** 整个编辑面板的根节点——查询当前渲染视图的滚动容器时限定在本面板内。 */
  const paneRef = useRef<HTMLDivElement | null>(null);
  // v0.10.64：@ 文献补全弹窗（共享 store 订阅——源码模式的检测/按键在 CM 扩展层跑，不经 React）
  const atPopup = useSyncExternalStore(subscribeAtPopup, getAtPopup);
  const [pageInfo, setPageInfo] = useState<{ n: number; total: number } | null>(null);
  /** 分页阅读（readMode）里 PaperReader 当前可见的页；底部翻页器在阅读模式用这个，而不是隐藏源码光标所在页。 */
  const [readPage, setReadPage] = useState(1);
  // 大纲导航：标题列表 + 展开态（仅展开时随输入增量重算）
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineOpenRef = useRef(false);
  const outlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  outlineOpenRef.current = outlineOpen;
  // 渲染模式（代码 ↔ 预览）：开启时隐藏编辑器，用 marked 渲染 HTML；输入 400ms 后增量刷新
  const [previewOn, setPreviewOn] = useState(false);
  const previewOnRef = useRef(false);
  // v0.11.49：编辑模式（渲染面）查找/替换条（⌘F；源码模式用 CM 自带 search 面板）
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findRep, setFindRep] = useState("");
  const [findCount, setFindCount] = useState(0);
  const [, setFindTick] = useState(0);
  const findIdxRef = useRef(0);
  const findQueryRef = useRef("");
  const findOpenRef = useRef(false);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [previewDoc, setPreviewDoc] = useState<{ bodyHtml: string }>({ bodyHtml: "" });
  // 四种视图共享的文首属性数据源；正文输入且 YAML 未变时不触发 React 重渲染。
  const [fmDoc, setFmDoc] = useState("");
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  previewOnRef.current = previewOn;
  // 论文阅读模式（resomark 风格分页排版）：纯阅读视图，数据源仍是 CodeMirror 文档
  const [readMode, setReadMode] = useState(false);
  const readModeRef = useRef(false);
  readModeRef.current = readMode;
  const [notionOn, setNotionOn] = useState(true);
  const notionOnRef = useRef(true);
  notionOnRef.current = notionOn;
  const [notionMd, setNotionMd] = useState("");
  const [pageMenu, setPageMenu] = useState<{ x: number; y: number } | null>(null);
  const [annOpen, setAnnOpen] = useState(false);
  // —— v0.13.0 Phase 1（2.1）：源码（文本）模式选区工具条 ——
  const [codeSel, setCodeSel] = useState<SelectionInfo | null>(null);
  const [renderedSel, setRenderedSel] = useState<SelectionInfo | null>(null);
  const [codeNote, setCodeNote] = useState<{ snap: SelectionInfo; text: string } | null>(null);
  const [codeNoteBusy, setCodeNoteBusy] = useState(false);
  // v0.12.10：文献稿 OCR 质检状态（只读 sidecar `.rfocr.json`）+ 详情面板
  const [ocrState, setOcrState] = useState<OcrHealthLite | null>(null);
  const [ocrPanel, setOcrPanel] = useState<{ x: number; y: number } | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [readMd, setReadMd] = useState("");
  const [compareOn, setCompareOn] = useState(false);
  const compareOnRef = useRef(false);
  compareOnRef.current = compareOn;
  // —— v0.10.58：模式切换视口保持 ——
  /** 切换前记录 {目标模式, 滚动比例}，切换后还原（不跳回文首） */
  const posRestoreRef = useRef<{ mode: "code" | "preview" | "read" | "compare"; frac: number } | null>(null);
  /** 渲染模式滚动容器（阅读/对照模式经各自 wrapper 查内部滚动区） */
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const readWrapRef = useRef<HTMLDivElement | null>(null);
  const compareWrapRef = useRef<HTMLDivElement | null>(null);

  /** 取某模式的滚动容器 */
  const scrollElOf = useCallback((mode: "code" | "preview" | "read" | "compare"): HTMLElement | null => {
    if (mode === "code") return viewRef.current?.scrollDOM ?? null;
    if (mode === "preview") return previewScrollRef.current;
    if (mode === "read") return readWrapRef.current?.querySelector(".paper-scroll") ?? null;
    return compareWrapRef.current?.querySelector(".flip-scroll") ?? null;
  }, []);
  /** 记下当前标签的视图模式与滚动位置（不复制正文，也不保留后台渲染节点）。 */
  const snapshotCurrentTab = useCallback((rel: string) => {
    let el: HTMLElement | null = null;
    if (readModeRef.current) el = scrollElOf("read");
    else if (compareOnRef.current) el = scrollElOf("compare");
    else if (previewOnRef.current) el = scrollElOf("preview");
    else if (notionOnRef.current) el = paneRef.current?.querySelector<HTMLElement>(".notion-page-scroll") ?? null;
    else el = viewRef.current?.scrollDOM ?? null;
    tabSnapshotsRef.current[rel] = {
      notionOn: notionOnRef.current,
      readMode: readModeRef.current,
      previewOn: previewOnRef.current,
      compareOn: compareOnRef.current,
      scrollTop: el?.scrollTop ?? 0,
    };
  }, [scrollElOf]);
  /** 载入标签正文后，恢复快照里的模式与滚动位置（等 KaTeX/分页 DOM 落位后重试若干帧）。 */
  const restoreTabSnapshot = useCallback((rel: string, text: string) => {
    const snap = tabSnapshotsRef.current[rel];
    if (!snap) return;
    setNotionOn(snap.notionOn);
    setReadMode(snap.readMode);
    setPreviewOn(snap.previewOn);
    setCompareOn(snap.compareOn);
    if (snap.previewOn) setPreviewDoc(renderPreviewDoc(text));
    let tries = 6;
    const tick = () => {
      let el: HTMLElement | null = null;
      if (snap.readMode) el = readWrapRef.current?.querySelector<HTMLElement>(".paper-scroll") ?? null;
      else if (snap.compareOn) el = compareWrapRef.current?.querySelector<HTMLElement>(".flip-scroll") ?? null;
      else if (snap.previewOn) el = previewScrollRef.current;
      else if (snap.notionOn) el = paneRef.current?.querySelector<HTMLElement>(".notion-page-scroll") ?? null;
      else el = viewRef.current?.scrollDOM ?? null;
      if (el) el.scrollTop = snap.scrollTop;
      if (--tries > 0) window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }, []);
  const readTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Notion 式可编辑渲染面：焦点守卫（焦点在渲染面时不做整篇重渲染）+ 回写防抖
  const previewFocusedRef = useRef(false);
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const previewEditTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewPasteInstalledRef = useRef(false);
  // v0.10.64：点弹窗外关闭（捕获阶段）——渲染模式有 blur 兜底，源码模式 CM 失焦没有统一出口；
  // 弹窗自身与编辑器/预览面内的点击不算（预览面 mousedown 有 preventDefault 链）
  useEffect(() => {
    if (!atPopup.open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.closest("[data-at-popup]")) return;
      if (t.closest(".cm-editor")) return;
      const pb = previewBodyRef.current;
      if (pb && pb.contains(t)) return;
      closeAtPopup();
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [atPopup.open]);
  // 反向链接 slug：文献转存稿的 slug（literature/<slug>/paper.md → <slug>）
  const readOnlySlug = isReadOnlyRel(active) ? active.split("/")[1] : null;
  // 渲染模式图片注水：预览 HTML 里 img 只有 data-rh-img 占位，这里异步换成 data URL
  useEffect(() => {
    if (!previewOn || isMediaTab) return;
    const el = previewBodyRef.current;
    if (!el) return;
    let dead = false;
    void hydrateImages(el, project.root, active).then(async () => {
      if (dead) return;
      // 注水不触发 React 重渲染；但 src 变更后需要让浏览器重排——读 offsetWidth 强制 reflow 无必要，
      // 图片自然 onload 显示。此处仅兜底：注水后若文档仍是最新（无编辑进行中），无需动作。
      // v0.12.5：Fusion 高亮注入——按 .rfhl.json sidecar 把 Zotero 标注染成 <mark class="rf-hl">
      const hls = await loadHighlights(project.root, active);
      if (dead) return;
      applyHighlights(el, hls);
      setMdHighlightOverlay(el, hls);
    });
    return () => {
      dead = true;
      clearMdHighlightOverlay(el);
    };
    // previewDoc.bodyHtml 变化（输入增量刷新/切文件）后需重新注水
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewOn, previewDoc.bodyHtml, active, project.root]);

  // CAS 代码块注水（P1 / C2）：预览面 .cas-block 挂运行/停止按钮 + 文本输出，订阅 casBlocks 状态机。
  // bodyHtml 变化（编辑别处/切文件）后重注水；assignCasKeys reconcile 复用稳定键，运行输出跨重渲染保活。
  // path 暂传空串走 Rust 自动解析（E1 接设置项后改读配置路径）。isMediaTab 声明在后段，仅回调内引用。
  const casRootsRef = useRef<Root[]>([]);
  useEffect(() => {
    if (!previewOn || isMediaTab) return;
    const el = previewBodyRef.current;
    if (!el) return;
    unmountCasRoots(casRootsRef.current);
    casRootsRef.current = hydrateCasBlocks(el, project.root, active);
    return () => {
      unmountCasRoots(casRootsRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewOn, previewDoc.bodyHtml, active, project.root]);
  // 切标签/卸载：释放该文档 CAS 键池与状态、取消在飞子进程。仅 active/root 变化触发——
  // 编辑引起的 bodyHtml 重渲染不走这里，输出状态得以保活。
  useEffect(() => {
    return () => {
      disposeCasScope(casScope(project.root, active));
    };
  }, [active, project.root]);

  // Zotero 目录变化时（如设置里补填）重新预热 @ 补全缓存
  useEffect(() => {
    void ensureZotero(zoteroDir);
  }, [zoteroDir]);

  // —— v0.11.57：悬停未解析 @slug → 查 Zotero（本地 sqlite 优先，未配置/失败回退 Web API）——
  const lookupCite = useCallback((slug: string): Promise<ZoteroItem | null> => {
    const cached = zotLookupCache.get(slug);
    if (cached !== undefined) return Promise.resolve(cached);
    const inflight = zotLookupInflight.get(slug);
    if (inflight) return inflight;
    if (!isTauri) return Promise.resolve(null);
    const p = (async () => {
      let hit: ZoteroItem | null = null;
      try {
        hit = await zoteroLookup(zoteroDir.trim(), slug);
        if (hit) zotLookupSrc.set(slug, "local");
      } catch {
        /* 本地库不可用（未装 Zotero/路径不对）→ 回退 Web */
      }
      if (!hit) {
        try {
          const web = await loadZotWebCfgOnce();
          if (web) {
            hit = await zoteroWebLookup(web.cfg, slug);
            if (hit) zotLookupSrc.set(slug, "web");
          }
        } catch {
          hit = null;
        }
      }
      zotLookupCache.set(slug, hit);
      return hit;
    })().finally(() => {
      zotLookupInflight.delete(slug);
    });
    zotLookupInflight.set(slug, p);
    return p;
  }, [zoteroDir]);

  /** 浮窗「拉取到项目」/点 @ 引文：按查询时的数据源导入（本地/Web 同 key），成功后刷新目录树；返回入库文献 md 路径 */
  const pullCiteItem = useCallback(async (slug: string, item: ZoteroItem): Promise<string | null> => {
    let r: ImportResult;
    const src = zotLookupSrc.get(slug) ?? zotSource ?? "local";
    if (src === "web") {
      const web = await loadZotWebCfgOnce();
      if (!web) throw new Error("Zotero Web 配置不可用");
      r = await zoteroWebImport(web.cfg, project.root, item.key);
    } else {
      r = await zoteroImport(project.root, zoteroDir, item.key);
    }
    onInfo?.(r.already ? `文献已在项目中：${r.relDir}` : `已从 Zotero 拉取：${r.relDir}`);
    onChanged(); // 刷新目录树，literature/<slug>/ 出现
    return r.relPaper;
  }, [project.root, zoteroDir, onChanged, onInfo]);

  // 融合视图：收集锚定到本文的笔记（[[p.N]] 锚点）
  const [fusionOn, setFusionOn] = useState(false);
  const [fusionNotes, setFusionNotes] = useState<FusionNote[]>([]);
  useEffect(() => {
    if (!fusionActive || !isTauri) return;
    let dead = false;
    refFusion(project.root, readOnlySlug!)
      .then((n) => {
        if (!dead) setFusionNotes(n);
      })
      .catch(() => {
        if (!dead) setFusionNotes([]);
      });
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fusionOn, readOnlySlug, project.root]);
  const fusionActive = fusionOn && readOnlySlug != null; // readOnlySlug 声明见下方反向链接处

  const gotoPage = useCallback((delta: -1 | 1) => {
    const view = viewRef.current;
    if (!view) return;
    const text = view.state.doc.toString();
    const cur = pageAt(text, view.state.selection.main.head);
    if (!cur) return;
    const target = pagePos(text, cur.n + delta);
    if (target == null) return;
    view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
    view.focus();
  }, []);

  // 大纲：展开时立即扫描当前文档；点击条目跳转光标到标题行
  const toggleOutline = useCallback(() => {
    setOutlineOpen((open) => {
      const next = !open;
      if (next) {
        const view = viewRef.current;
        setOutline(view ? scanOutline(view.state.doc.toString()) : []);
      }
      return next;
    });
  }, []);
  const jumpOutline = useCallback((pos: number) => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    view.focus();
  }, []);
  /** Notion 属性区唯一回写口：只替换文首 YAML，保留正文、光标映射和原自动保存链。 */
  const applyFrontMatterChange = useCallback((next: string) => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    const oldFm = splitFrontMatter(current);
    const newFm = splitFrontMatter(next);
    if (oldFm.block === newFm.block) return;
    view.dispatch({ changes: { from: 0, to: oldFm.block.length, insert: newFm.block } });
    const updated = view.state.doc.toString();
    setFmDoc(updated);
    setNotionMd(updated);
    setReadMd(updated);
    setPreviewDoc(renderPreviewDoc(updated));
  }, []);

  // 四态视图统一切换：所有按钮与 ⋯ 菜单都从 CodeMirror 的当前正文刷新目标数据源。
  // 不再让连续/分页各自持有“可能为空或属于上一篇文档”的旧缓存。
  const activateView = useCallback((mode: "continuous" | "paged" | "code" | "preview" | "compare") => {
    const text = viewRef.current?.state.doc.toString() ?? contentRef.current;
    setFmDoc(text);
    if (mode === "code") {
      const view = viewRef.current;
      const fm = splitFrontMatter(text);
      if (view && fm.present && !fm.error && view.state.selection.main.head < fm.block.length) {
        view.dispatch({ selection: { anchor: fm.block.length } });
      }
    }
    setNotionOn(mode === "continuous");
    setReadMode(mode === "paged");
    setPreviewOn(mode === "preview");
    setCompareOn(mode === "compare");
    if (mode === "continuous") setNotionMd(text);
    if (mode === "paged" || mode === "compare") setReadMd(text);
    if (mode === "preview") setPreviewDoc(renderPreviewDoc(text));
  }, []);

  useEffect(() => {
    const want = posRestoreRef.current;
    if (!want) return;
    // 渲染/阅读是异步排版（KaTeX/分页），首帧后重试几帧直到容器可滚动
    let tries = 0;
    const tm = setInterval(() => {
      const el = scrollElOf(want.mode);
      if (el) {
        const max = el.scrollHeight - el.clientHeight;
        el.scrollTop = want.frac * Math.max(0, max);
      }
      if (++tries >= 6) clearInterval(tm);
    }, 120);
    return () => clearInterval(tm);
  }, [previewOn, readMode, compareOn, scrollElOf]);

  // 双击 CAS 卡片（代码区/语言标签）→ 切代码模式并把光标定位到对应 ```lang 围栏。
  // 单击不拦截（仍可选中文本）；运行按钮/对话区/输出区的双击不触发跳转。
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const onDblClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      const block = t.closest<HTMLElement>(".cas-block");
      if (!block) return;
      if (t.closest(".cas-head-actions, .cas-chat, .cas-result, button, input, a")) return;
      const view = viewRef.current;
      if (!view) return;
      const lang = (block.getAttribute("data-cas-lang") ?? "").trim();
      const code = block.querySelector(".cas-code code")?.textContent ?? "";
      const blocks = Array.from(pane.querySelectorAll<HTMLElement>(".cas-block"));
      const ordinal = Math.max(0, blocks.indexOf(block));
      const pos = casFenceCodeStart(view.state.doc.toString(), lang, code, ordinal);
      if (pos == null) return;
      e.preventDefault();
      e.stopPropagation();
      activateView("code");
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    };
    pane.addEventListener("dblclick", onDblClick);
    return () => pane.removeEventListener("dblclick", onDblClick);
  }, [activateView]);

  // 产物「插入」：把 ![](cas/<id>/plot-N.png)（或视频链接）追加到对应 CAS 围栏之后的正文。
  useEffect(() => {
    const onInsert = (e: Event) => {
      const d = (e as CustomEvent<{ rel?: string; lang?: string; code?: string; mdImage?: string; isVideo?: boolean }>).detail;
      if (!d || !d.lang || !d.code || !d.mdImage) return;
      if (d.rel && d.rel !== active) return;
      const view = viewRef.current;
      if (!view) return;
      const text = view.state.doc.toString();
      let ordinal = 0;
      const pane = paneRef.current;
      if (pane) {
        const blocks = Array.from(pane.querySelectorAll<HTMLElement>(".cas-block"));
        const idx = blocks.findIndex(
          (b) =>
            (b.getAttribute("data-cas-lang") ?? "").toLowerCase() === d.lang!.toLowerCase() &&
            (b.querySelector(".cas-code code")?.textContent ?? "") === d.code,
        );
        if (idx >= 0) ordinal = idx;
      }
      const pos = casFenceInsertPos(text, d.lang, d.code, ordinal);
      if (pos == null) return;
      const insert = d.isVideo ? `\n\n[视频](${d.mdImage})\n` : `\n\n![](${d.mdImage})\n`;
      view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length } });
      // 立即刷新当前渲染视图（连续/分页/预览各自的状态；代码模式无需刷）
      const updated = view.state.doc.toString();
      if (notionOnRef.current) setNotionMd(updated);
      if (readModeRef.current || compareOnRef.current) setReadMd(updated);
      if (previewOnRef.current) setPreviewDoc(renderPreviewDoc(updated));
    };
    window.addEventListener("rf-cas-insert-artifact", onInsert);
    return () => window.removeEventListener("rf-cas-insert-artifact", onInsert);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // v0.13.52：原页「裁剪图」保存后插入正文——插入到对应页标记（<!-- page N of M -->）之后，
  // 没有分页标记时追加到文末；图片路径相对当前 md（evidence/xxx.png）。
  useEffect(() => {
    const onInsertEvidence = (e: Event) => {
      const d = (e as CustomEvent<{ mdRel?: string; imageRel?: string; page?: number }>).detail;
      if (!d?.imageRel) return;
      if (d.mdRel && d.mdRel !== active) return;
      const view = viewRef.current;
      if (!view) return;
      const text = view.state.doc.toString();
      const alt = d.page ? `图（第 ${d.page} 页）` : "图";
      const insertText = `\n\n![${alt}](${d.imageRel})\n`;
      let pos = text.length;
      if (d.page) {
        const re = new RegExp(`^<!--\\s*page\\s+${d.page}\\s+of\\s+\\d+\\s*-->\\s*$`, "gm");
        const m = re.exec(text);
        if (m) {
          const rest = text.slice(m.index + m[0].length);
          const next = /^<!--\s*page\s+\d+\s+of\s+\d+\s*-->\s*$/m.exec(rest);
          if (next) pos = m.index + m[0].length + next.index;
        }
      }
      view.dispatch({ changes: { from: pos, insert: insertText }, selection: { anchor: pos + insertText.length } });
      const updated = view.state.doc.toString();
      if (notionOnRef.current) setNotionMd(updated);
      if (readModeRef.current || compareOnRef.current) setReadMd(updated);
      if (previewOnRef.current) setPreviewDoc(renderPreviewDoc(updated));
    };
    window.addEventListener("rf-insert-evidence", onInsertEvidence);
    return () => window.removeEventListener("rf-insert-evidence", onInsertEvidence);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // —— Notion 式可编辑渲染面 ——
  /** 渲染面正文 → Markdown 回写 CodeMirror（单一事实源；脏标记/自动保存沿用原管线） */
  const syncPreviewToDoc = useCallback(() => {
    const bodyEl = previewBodyRef.current;
    const view = viewRef.current;
    if (!bodyEl || !view) return;
    // v0.11.49：回写前先剥查找高亮（unwrap 保留文本），避免 .md-find-hit 混入源码同步管线
    bodyEl.querySelectorAll(".md-find-hit").forEach((el) => {
      const parent = el.parentNode;
      if (!parent) return;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    });
    const bodyMd = editableHtmlToBody(bodyEl);
    const cur = view.state.doc.toString();
    const fm = cur.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    const full = fm ? fm[0].replace(/\s*$/, "\n\n") + bodyMd.replace(/^\s+/, "") : bodyMd;
    // 没有实际变化时不能 dispatch：全量替换会清空 CodeMirror 的 redo 栈。
    if (full === cur) return;
    view.dispatch({ changes: { from: 0, to: cur.length, insert: full } });
  }, []);

  /** 当前可查找的渲染视图根节点：预览、连续阅读、分页阅读共用同一套查找条。 */
  const activeFindRoot = useCallback((): HTMLElement | null => {
    if (previewOnRef.current) return previewBodyRef.current;
    if (readModeRef.current) return readWrapRef.current?.querySelector<HTMLElement>(".paper-scroll") ?? null;
    if (notionOnRef.current) return paneRef.current?.querySelector<HTMLElement>(".notion-page-scroll") ?? null;
    return null;
  }, []);

  /** 剥掉所有渲染面上的查找高亮（unwrap span，保留文本） */
  const clearFindHits = useCallback(() => {
    const roots: (ParentNode | null)[] = [
      previewBodyRef.current,
      readWrapRef.current?.querySelector(".paper-scroll") ?? null,
      paneRef.current?.querySelector(".notion-page-scroll") ?? null,
    ];
    for (const root of roots) root?.querySelectorAll(".md-find-hit").forEach((el) => {
      const parent = el.parentNode;
      if (!parent) return;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    });
  }, []);

  /** v0.11.49：在渲染面 DOM 上做大小写不敏感查找，命中包 .md-find-hit span；返回命中数 */
  const runFind = useCallback(
    (q: string): number => {
      const root = activeFindRoot();
      clearFindHits();
      findQueryRef.current = q;
      if (!root || !q) {
        setFindCount(0);
        return 0;
      }
      const nodes: Text[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n: Node | null;
      while ((n = walker.nextNode())) {
        const t = n as Text;
        if (t.data.length === 0 || t.parentElement?.closest(".md-page-anchor, .md-find-hit, script, style")) continue;
        nodes.push(t);
      }
      const needle = q.toLowerCase();
      let hits = 0;
      for (const t of nodes) {
        if (hits >= 2000) break;
        const text = t.data;
        const lower = text.toLowerCase();
        const positions: number[] = [];
        let from = 0;
        while (hits + positions.length < 2000) {
          const i = lower.indexOf(needle, from);
          if (i < 0) break;
          positions.push(i);
          from = i + Math.max(q.length, 1);
        }
        if (!positions.length) continue;
        // 同一文本节点里可能有多个命中；逐个生成 span，不能边包边用旧节点偏移量。
        const frag = document.createDocumentFragment();
        let last = 0;
        for (const i of positions) {
          if (i > last) frag.appendChild(document.createTextNode(text.slice(last, i)));
          const span = document.createElement("span");
          span.className = "md-find-hit";
          span.textContent = text.slice(i, i + q.length);
          frag.appendChild(span);
          last = i + q.length;
        }
        if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
        t.parentNode?.replaceChild(frag, t);
        hits += positions.length;
      }
      setFindCount(hits);
      return hits;
    },
    [activeFindRoot, clearFindHits],
  );

  const findHits = useCallback(
    () => Array.from(activeFindRoot()?.querySelectorAll<HTMLElement>(".md-find-hit") ?? []),
    [activeFindRoot],
  );

  /** 跳到第 idx 个命中（越界取模循环），加 .md-find-cur 并滚到视口中部 */
  const gotoFindHit = useCallback(
    (idx: number) => {
      const hs = findHits();
      if (!hs.length) return;
      const i = ((idx % hs.length) + hs.length) % hs.length;
      findIdxRef.current = i;
      hs.forEach((h, j) => h.classList.toggle("md-find-cur", j === i));
      setFindTick((n) => n + 1);
      hs[i].scrollIntoView({ block: "center", behavior: "smooth" });
    },
    [findHits],
  );

  const findNext = useCallback(
    (back?: boolean) => {
      const hs = findHits();
      if (!hs.length) return;
      gotoFindHit(findIdxRef.current + (back ? -1 : 1));
    },
    [findHits, gotoFindHit],
  );

  const handlePreviewInput = useCallback(() => {
    if (previewBodyRef.current) {
      // 成对标识符（_x_ / *x* / **x** / ~~x~~）即时渲染：光标前的收尾界定符刚敲完就包裹
      applyInlinePair(previewBodyRef.current);
      // v0.11.48：揭示态标题 # 个数改动 → 即时同步标题字号（不等光标离开）
      syncRevealHeadingLevel(previewBodyRef.current);
    }
    // 首次触发 @ 时缓存可能还没热好，后台拉一次（60s 冷却防抖）；
    // 拉完后若光标仍在 @ 语境，立刻补弹下拉（否则要再敲一键才出现）
    if (zotCache === null) {
      void ensureZotero(atCtx.zoteroDir).then(() => {
        if (zotCache === null) return;
        const hit = atMatchAtCaret();
        if (hit) {
          const st = getAtPopup();
          openAtPopup({
            ...hit,
            mode: "preview",
            index: Math.min(st.index, Math.max(0, hit.rows.length - 1)),
            selected: st.selected,
          });
        }
      });
    }
    // @ 补全弹窗即时刷新（不等防抖）：输入后 DOM 已更新，立刻检测光标语境
    if (getAtPopup().open || atMatchAtCaret()) {
      const hit = atMatchAtCaret();
      if (hit) {
        const st = getAtPopup();
        openAtPopup({
          ...hit,
          mode: "preview",
          index: Math.min(st.index, Math.max(0, hit.rows.length - 1)),
          selected: st.selected.filter((k) => hit.rows.some((r) => r.key === k)),
        });
      } else {
        closeAtPopup();
      }
    }
    if (previewEditTimer.current) clearTimeout(previewEditTimer.current);
    previewEditTimer.current = setTimeout(() => {
      previewFocusedRef.current = document.activeElement === previewBodyRef.current;
      syncPreviewToDoc();
      // v0.11.49：编辑期间内容变了 → 若查找条开着则重跑（同步管线刚把高亮剥掉）
      if (findOpenRef.current && findQueryRef.current) runFind(findQueryRef.current);
    }, 800);
  }, [syncPreviewToDoc, atMatchAtCaret, runFind]);

  const handlePreviewKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing) return; // 输入法组词中不触发
      const root = previewBodyRef.current;
      if (!root) return;
      // @ 补全弹窗优先消费按键（在空格/回车转换规则之前）
      const pop = getAtPopup();
      if (pop.open && pop.mode === "preview") {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const navLen = Math.min(pop.rows.length, AT_POPUP_RENDER_CAP);
          if (navLen === 0) return;
          const next = (pop.index + delta + navLen) % navLen;
          patchAtPopup({ index: next });
          // 长列表：选中项滚出可视区时自动滚回来
          requestAnimationFrame(() => {
            document
              .querySelector(`[data-at-idx="${next}"]`)
              ?.scrollIntoView({ block: "nearest" });
          });
          return;
        }
        if (e.key === " ") {
          // v0.10.64：空格 = 多选切换（不再扩展过滤词；多关键词用去空格拼串/首字母缩写仍可命中）
          e.preventDefault();
          const row = pop.rows[pop.index];
          if (pop.phase === "ready" && row) toggleAtSelected(row.key);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          if (pop.rows.length > 0) {
            const rows = pop.selected.length
              ? pop.rows.filter((r) => pop.selected.includes(r.key))
              : [pop.rows[pop.index]];
            atApplyPreview(rows);
          } else {
            closeAtPopup(); // 加载中/无匹配：回车仅关闭
          }
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          closeAtPopup();
          return;
        }
      }
      if (e.key === " " && applySpaceRule(root)) {
        e.preventDefault();
        handlePreviewInput();
      } else if (e.key === "Enter" && !e.shiftKey) {
        // 行内样式块（行内标题/成对标识符）回车：先展开再手动分行，防止 Blink 克隆 span 结构
        if (unwrapStyledSpans(root)) {
          e.preventDefault();
          handlePreviewInput();
        } else if (applyEnterRule(root)) {
          e.preventDefault();
          handlePreviewInput();
        }
      }
    },
    [handlePreviewInput, atMatchAtCaret],
  );

  const handlePreviewFocus = useCallback(() => {
    previewFocusedRef.current = true;
    if (!previewPasteInstalledRef.current && previewBodyRef.current) {
      previewPasteInstalledRef.current = true;
      installPlainPaste(previewBodyRef.current);
    }
  }, []);

  const handlePreviewBlur = useCallback(() => {
    previewFocusedRef.current = false;
    closeAtPopup();
    if (previewEditTimer.current) clearTimeout(previewEditTimer.current);
    // 收回活预览揭示的源码形态（公式/标题/强调），保持渲染面是干净排版
    if (previewBodyRef.current) collapseAllReveals(previewBodyRef.current);
    syncPreviewToDoc();
  }, [syncPreviewToDoc]);

  /** 活预览：光标移动（方向键松手 / 鼠标点击）后检查揭示状态 */
  const handlePreviewCaretMove = useCallback(() => {
    if (previewBodyRef.current) updateLiveReveal(previewBodyRef.current);
  }, []);

  /** v0.11.48：鼠标离开渲染面时，揭示态标题若被改过 # 个数立即同步字号（用户裁定「鼠标离开即更新」） */
  const handlePreviewMouseLeave = useCallback(() => {
    if (previewBodyRef.current) syncRevealHeadingLevel(previewBodyRef.current);
  }, []);

  /** 替换当前命中；回写源码后重跑查找并停在原位附近 */
  const replaceFindHit = useCallback(() => {
    const hs = findHits();
    const cur = hs[findIdxRef.current];
    if (!cur) return;
    cur.replaceWith(document.createTextNode(findRep));
    syncPreviewToDoc();
    const c = runFind(findQueryRef.current);
    if (c > 0) gotoFindHit(Math.min(findIdxRef.current, c - 1));
  }, [findHits, findRep, runFind, gotoFindHit, syncPreviewToDoc]);

  /** 全部替换 */
  const replaceFindAll = useCallback(() => {
    const hs = findHits();
    if (!hs.length) return;
    for (const h of hs) h.replaceWith(document.createTextNode(findRep));
    syncPreviewToDoc();
    runFind(findQueryRef.current);
  }, [findHits, findRep, runFind, syncPreviewToDoc]);

  const closeFindBar = useCallback(() => {
    clearFindHits();
    findOpenRef.current = false;
    setFindOpen(false);
    setFindCount(0);
    if (previewOnRef.current) previewBodyRef.current?.focus();
  }, [clearFindHits]);

  /** ⌘F：源码模式交给 CM search 面板；预览/连续阅读/分页阅读共用内置查找条 */
  const openFindBar = useCallback(() => {
    if (!activeFindRoot()) return;
    findOpenRef.current = true;
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
      if (findQueryRef.current) {
        const c = runFind(findQueryRef.current);
        findIdxRef.current = 0;
        if (c > 0) gotoFindHit(0);
      }
    });
  }, [activeFindRoot, gotoFindHit, runFind]);

  // 切换标签或切换视图后，旧 DOM 里的高亮已随卸载消失；关闭查找条，避免状态跨视图残留。
  useEffect(() => {
    if (findOpenRef.current) closeFindBar();
  }, [active, previewOn, readMode, notionOn, closeFindBar]);

  /**
   * v0.13.9：撤销/重做统一走 CodeMirror 的 history。渲染编辑的输入平时是 DOM，
   * 先 flush 回 CM（形成一步历史），再 undo/redo，并把结果立即投回渲染面。
   */
  const historyStep = useCallback(
    (isRedo: boolean): boolean => {
      const view = viewRef.current;
      if (!view) return false;
      if (previewOnRef.current) {
        if (previewEditTimer.current) {
          clearTimeout(previewEditTimer.current);
          previewEditTimer.current = null;
        }
        syncPreviewToDoc();
      }
      const changed = isRedo ? redo(view) : undo(view);
      if (!changed) return false;
      const text = view.state.doc.toString();
      setFmDoc(text);
      if (previewOnRef.current) {
        if (previewTimer.current) {
          clearTimeout(previewTimer.current);
          previewTimer.current = null;
        }
        const next = renderPreviewDoc(text);
        setPreviewDoc(next);
        // 输入期间 previewDoc 处于旧状态（焦点在渲染面时故意不重渲染，以免打断光标）。
        // 撤销可能正好回到那版旧 HTML，此时 React 比较字符串相等而不会替换被 DOM 改过的节点；
        // 因此显式写回一次，并重新注水图片/高亮。
        const body = previewBodyRef.current;
        if (body) {
          if (body.innerHTML !== next.bodyHtml) body.innerHTML = next.bodyHtml;
          void hydrateImages(body, project.root, active).then(async () => {
            applyHighlights(body, await loadHighlights(project.root, active));
          });
        }
        requestAnimationFrame(() => previewBodyRef.current?.focus());
      }
      if (notionOnRef.current) setNotionMd(text);
      if (readModeRef.current || compareOnRef.current) setReadMd(text);
      return true;
    },
    [syncPreviewToDoc, project.root, active],
  );

  /** 复制纯文本；无选区或剪贴板不可用时给出明确反馈。 */
  const copySelectedText = useCallback(
    async (text: string): Promise<boolean> => {
      if (!text) return false;
      try {
        await navigator.clipboard.writeText(text);
        onInfo?.("已复制选中文字");
        return true;
      } catch {
        onError?.("复制失败：剪贴板不可用");
        return false;
      }
    },
    [onInfo, onError],
  );

  /**
   * v0.13.9：页面「⋯」里的通用编辑命令。
   * - 源码模式：CodeMirror 的 history / selection
   * - 渲染编辑：DOM 选区 + 统一 CM history；粘贴经 insertText 走同一 input 管线
   * - 纯阅读：仅撤销/重做（同步当前阅读稿）、复制与全选；其余提示切到可编辑模式
   */
  const runEditCommand = useCallback(
    async (cmd: "find" | "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") => {
      setPageMenu(null);
      const view = viewRef.current;
      if (!view) return;
      if (cmd === "find") {
        if (previewOnRef.current) {
          openFindBar();
          return;
        }
        if (!notionOnRef.current && !readModeRef.current && !compareOnRef.current && !fusionActive) {
          openSearchPanel(view);
          return;
        }
        onInfo?.("请切换到渲染编辑或源码模式后查找替换");
        return;
      }
      if (cmd === "undo" || cmd === "redo") {
        historyStep(cmd === "redo");
        return;
      }
      const inCode = !previewOnRef.current && !notionOnRef.current && !readModeRef.current && !compareOnRef.current && !fusionActive;
      if (inCode) {
        const main = view.state.selection.main;
        const selected = view.state.sliceDoc(main.from, main.to);
        if (cmd === "copy") {
          await copySelectedText(selected);
          view.focus();
        } else if (cmd === "cut") {
          if (selected && (await copySelectedText(selected))) {
            view.dispatch({ changes: { from: main.from, to: main.to, insert: "" }, selection: { anchor: main.from } });
          }
          view.focus();
        } else if (cmd === "paste") {
          try {
            const text = await navigator.clipboard.readText();
            if (text) view.dispatch(view.state.replaceSelection(text));
          } catch {
            onError?.("无法读取剪贴板，请使用 ⌘V 粘贴");
          }
          view.focus();
        } else if (cmd === "selectAll") {
          view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
          view.focus();
        }
        return;
      }
      if (!previewOnRef.current) {
        if (cmd === "copy") await copySelectedText(window.getSelection()?.toString() ?? "");
        else if (cmd === "selectAll") {
          const scroller = scrollElOf(readModeRef.current ? "read" : compareOnRef.current ? "compare" : "preview");
          if (scroller) {
            const range = document.createRange();
            range.selectNodeContents(scroller);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
        } else {
          onInfo?.("请切换到渲染编辑或源码模式后使用剪切、粘贴或替换");
        }
        return;
      }
      const body = previewBodyRef.current;
      if (!body) return;
      if (cmd === "selectAll") {
        body.focus();
        const range = document.createRange();
        range.selectNodeContents(body);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return;
      }
      const sel = window.getSelection();
      const inside = !!sel && sel.rangeCount > 0 && !!sel.anchorNode && body.contains(sel.anchorNode);
      const selected = inside ? sel!.toString() : "";
      if (cmd === "copy") {
        await copySelectedText(selected);
        body.focus();
      } else if (cmd === "cut") {
        if (selected && (await copySelectedText(selected))) {
          sel?.deleteFromDocument();
          handlePreviewInput();
        }
        body.focus();
      } else if (cmd === "paste") {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            body.focus();
            if (!document.execCommand("insertText", false, text)) {
              // 部分 WKWebView 没有 execCommand：直接操作当前 Range，再交给 input 管线同步。
              const range = window.getSelection()?.getRangeAt(0);
              if (range) {
                range.deleteContents();
                const node = document.createTextNode(text);
                range.insertNode(node);
                range.setStartAfter(node);
                range.collapse(true);
                window.getSelection()?.removeAllRanges();
                window.getSelection()?.addRange(range);
              }
            }
            handlePreviewInput();
          }
        } catch {
          onError?.("无法读取剪贴板，请使用 ⌘V 粘贴");
        }
        body.focus();
      }
    },
    [copySelectedText, fusionActive, handlePreviewInput, historyStep, onError, onInfo, openFindBar, scrollElOf],
  );

  /** 当前光标处是否处于 @补全 语境；是则返回弹窗负载（含视口坐标）。函数声明提升，供前置 keydown 处理器安全引用 */
  function atMatchAtCaret(): Omit<AtPopupState, "open" | "mode" | "index" | "selected"> | null {
    const root = previewBodyRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
    const node = sel.anchorNode;
    if (!node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) return null;
    const text = (node as Text).data;
    const upto = text.slice(0, sel.anchorOffset);
    // 裸 @（后面可以什么都没打）也要出下拉——这是渲染模式此前不出列表的主因；
    // 词内容许尾随空格：候选加载期敲的空格不至于把弹窗打没（Space 在就绪时被多选消费）
    const m = upto.match(/(^|[^A-Za-z0-9])@([A-Za-z0-9_-]*(\s+[A-Za-z0-9_-]+)*\s?)$/);
    if (!m) return null;
    const from = sel.anchorOffset - m[2].length - 1;
    const query = m[2];
    // v0.10.64：渲染模式候选与源码模式同源（多选/置顶提示行共用）；渲染模式不带项目文件段（保持旧行为）
    const { rows, loading } = buildAtRows(query, false);
    const phase = loading ? "loading" : rows.length === 0 ? "empty" : "ready";
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, sel.anchorOffset);
    const rect = range.getBoundingClientRect();
    // 钳到视口内：底部不够时往上翻，右侧溢出往左收
    const top = Math.min(rect.bottom + 4, window.innerHeight - 280);
    const left = Math.min(rect.left, Math.max(8, window.innerWidth - 432));
    return {
      query,
      rows,
      phase,
      top,
      left,
      codeFrom: 0,
      codeTo: 0,
      domNode: node as Text,
      domFrom: from,
    };
  }

  /** 应用所选行（渲染模式）：原位替换 @query → 一串 @slug（标签），Zotero 行顺序导入后校正 slug */
  function atApplyPreview(rows: AtRow[]) {
    const root = previewBodyRef.current;
    const sel = window.getSelection();
    const pop = getAtPopup();
    if (!root || !sel || !pop.domNode) return;
    if (atImporting || rows.length === 0) return;
    closeAtPopup();
    // 删除 @query 段并插入引用文本（多个以空格分隔）
    const range = document.createRange();
    range.setStart(pop.domNode, pop.domFrom);
    range.setEnd(pop.domNode, pop.domFrom + pop.query.length + 1);
    range.deleteContents();
    const parts: string[] = [];
    const fixups: { provisional: string; key: string }[] = [];
    for (const r of rows) {
      if (r.kind === "ref") {
        parts.push(r.label); // "@slug"
      } else {
        const it = r.extra as ZoteroItem;
        const suffix = titleSlugSuffix(it.title);
        const provisional = `@${it.key}${suffix ? `-${suffix}` : ""}`;
        parts.push(`${provisional}（${citeLabel(it)}）`);
        fixups.push({ provisional, key: it.key });
      }
    }
    const text = parts.join(" ");
    const tn = document.createTextNode(text);
    range.insertNode(tn);
    sel.collapse(tn, text.length);
    handlePreviewInput();
    atRunImports(fixups, (provisional, final) => {
      if (root.contains(tn) && tn.data.includes(provisional)) {
        tn.data = tn.data.replace(provisional, final);
        handlePreviewInput();
      }
    });
  }

  // v0.10.42：反向链接提示行已整行移除（用户决策——原「只读提示 + 被引用 n 处 + 融合视图」行删除，
  // 融合视图入口挪到 ⌘S 状态旁），refBacklinks 统计不再做。

  const viewRef = useRef<EditorView | null>(null);

  // v0.11.72：渲染模式（contenteditable 预览）的块引用 chip 绑定/悬停/跳转
  const previewBlockRefCard = useBlockRefUi({
    containerRef: previewBodyRef,
    rel: active,
    root: project.root,
    noteText: () => viewRef.current?.state.doc.toString() ?? "",
    refreshDep: previewDoc.bodyHtml,
    sameFileRel: active,
    onOpenFile,
  });

  // v0.11.72：跨文件块引用跳转——目标文件渲染出带锚点的 DOM 后滚过去
  useEffect(() => {
    const pj = pendingJumpRef.current;
    if (!pj || pj.rel !== active) return;
    // v0.13.1 Phase 1：AI 证据链接用真实行号片段（`L12` / `audit:12`）定位。
    // 行号只在源码编辑器里有精确对应；先切到源码视图，再把光标滚到该行居中。
    const lineMatch = /^(?:audit:|L)(\d+)$/i.exec(pj.key);
    if (lineMatch) {
      const lineNo = Math.max(1, Number(lineMatch[1]));
      const v = viewRef.current;
      const total = v?.state.doc.lines ?? 0;
      if (v && total > 0) {
        pendingJumpRef.current = null;
        const pos = v.state.doc.line(Math.min(lineNo, total)).from;
        if (readMode || notionOn || previewOn || compareOn) activateView("code");
        window.setTimeout(() => {
          const cur = viewRef.current;
          if (!cur) return;
          cur.dispatch({
            selection: { anchor: Math.min(pos, cur.state.doc.length) },
            effects: EditorView.scrollIntoView(Math.min(pos, cur.state.doc.length), {
              y: "center",
            }),
          });
          cur.focus();
        }, 60);
      }
      return;
    }
    const t = findBlockAnchorEl(pj.key);
    if (t) {
      pendingJumpRef.current = null;
      t.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [
    active,
    readMd,
    notionMd,
    previewDoc.bodyHtml,
    readMode,
    notionOn,
    previewOn,
    compareOn,
    openFileReq?.n,
    activateView,
  ]);

  // v0.11.72：⌘K「插入块引用…」的插入通道——源码模式光标处插入引用文本
  useEffect(() => {
    blockRefInsertCtx.insert = (text: string) => {
      const view = viewRef.current;
      if (!view) {
        onInfo?.("请切换到源码模式后再插入引用（⌘K 面板会记住选中项，切换后重试）");
        return;
      }
      const pos = view.state.selection.main.head;
      view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length } });
      view.focus();
    };
    return () => {
      blockRefInsertCtx.insert = null;
    };
  }, [onInfo]);

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  const contentRef = useRef("");
  const relRef = useRef(active); // 当前 view 内文档对应的 rel
  atCtx.rel = relRef.current;

  const flushTimer = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const saveTab = useCallback(
    async (rel: string, text: string) => {
      if (isImageRel(rel) || isPdfRel(rel)) return; // 图像/PDF 标签不落盘
      flushTimer();
      await projWrite(project.root, rel, text);
      bumpBlockIndex(); // v0.11.72：落盘后块引用标签索引失效
      setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, dirty: false, missing: false } : t)));
      onChanged();
    },
    [project.root, onChanged, flushTimer],
  );

  const buildState = useCallback((doc: string) => {
    return EditorState.create({
      doc,
      extensions: [
        Prec.highest(
          keymap.of([
            // v0.10.64：@ 弹窗多选键（空格/回车/Esc/↑↓）必须最高优先级——
            // 空格否则被当普通输入，Enter 会先触发换行/补全
            { key: "Space", run: () => atCodeKey("space") },
            { key: "Enter", run: () => atCodeKey("enter") },
            { key: "Tab", run: () => atCodeKey("enter") },
            { key: "Escape", run: () => atCodeKey("esc") },
            { key: "ArrowDown", run: () => atCodeKey("down") },
            { key: "ArrowUp", run: () => atCodeKey("up") },
            {
              key: "Mod-s",
              run: () => true, // 交给全局 ⌘S 处理器（保存 + 打点）
            },
          ]),
        ),
        history(),
        // 补全导航键必须排在 defaultKeymap 之前：否则 ↑↓ 先被 cursorCharUp/Down 截走，
        // @文献下拉框就只能鼠标滚、不能用键盘选择（completionKeymap 在无补全时自动放行）
        keymap.of(completionKeymap),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        search({ top: true }),
        // v0.10.75（用户裁定）：文献 md 的源码模式可编辑（阅读/渲染模式仍是只读视图；
        // 落盘走同一套防抖保存 + git 快照管线，转存稿改动可追溯可回滚）
        drawSelection(),
        highlightActiveLine(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage, codeLanguages: casCodeLanguages }),
        // v0.10.64：@ 第一阶段自绘弹窗检测插件；CM autocompletion 只服务锚点第二阶段
        atCodeDetect,
        autocompletion({
          override: [atSource, casCompletionSource],
          activateOnTyping: true,
          maxRenderedOptions: 120,
          icons: false,
        }),
        syntaxHighlighting(highlight),
        mentionPlugin,
        frontMatterSourcePlugin,
        codeHighlightsField,
        codeHighlightsPlugin,
        tlocalBadge,
        cmTheme,
        EditorView.updateListener.of((u) => {
          // 页锚点指示随光标/内容更新
          setPageInfo(pageAt(u.state.doc.toString(), u.state.selection.main.head));
          // 大纲面板展开时：内容变化 300ms 后重算（关闭时不耗性能）
          if (u.docChanged && outlineOpenRef.current) {
            if (outlineTimer.current) clearTimeout(outlineTimer.current);
            const docText = u.state.doc.toString();
            outlineTimer.current = setTimeout(() => setOutline(scanOutline(docText)), 300);
          }
          if (!u.docChanged) return;
          contentRef.current = u.state.doc.toString();
          const docText = u.state.doc.toString();
          setFmDoc((previous) => splitFrontMatter(previous).block === splitFrontMatter(docText).block ? previous : docText);
          // 渲染模式：输入停顿 400ms 后刷新预览（焦点在渲染面时不刷——避免打断其光标）
          if (previewOnRef.current && !previewFocusedRef.current) {
            if (previewTimer.current) clearTimeout(previewTimer.current);
            const docText = u.state.doc.toString();
            previewTimer.current = setTimeout(() => {
              setPreviewDoc(renderPreviewDoc(docText));
            }, 400);
          }
          // 阅读模式：输入停顿 800ms 后刷新排版（重渲染是整篇的，频率放低）
          if (readModeRef.current || compareOnRef.current) {
            if (readTimer.current) clearTimeout(readTimer.current);
            const docText = u.state.doc.toString();
            readTimer.current = setTimeout(() => setReadMd(docText), 800);
          }
          const rel = activeRef.current;
          setTabs((ts) => {
            const t = ts.find((x) => x.rel === rel);
            return t?.dirty ? ts : ts.map((x) => (x.rel === rel ? { ...x, dirty: true } : x));
          });
          flushTimer();
          timer.current = setTimeout(() => {
            void saveTab(rel, contentRef.current);
          }, 600);
        }),
      ],
    });
  }, [flushTimer, saveTab]);

  /** 把新文档装进编辑器（切换标签/读盘后），重置该标签的撤销历史 */
  const setDoc = useCallback(
    (rel: string, text: string) => {
      const view = viewRef.current;
      contentRef.current = text;
      setFmDoc(text);
      relRef.current = rel;
      atCtx.rel = rel;
      view?.setState(buildState(text));
      if (view) {
        // setState 会重建 StateField；载入文档后从 sidecar 恢复源码高亮。
        void loadHighlights(project.root, rel).then((hls) => {
          if (relRef.current !== rel || viewRef.current !== view) return;
          view.dispatch({ effects: setCodeHighlights.of(hls) });
        });
      }
      // 渲染模式开着时，切文档立即重渲染预览
      if (previewOnRef.current) {
        setPreviewDoc(renderPreviewDoc(text));
      }
      // 论文阅读模式：切文档即刷新；v0.10.28 起所有 md 默认阅读模式（编辑走 源码/渲染 切换）
      // v0.11.76：文献稿（literature/<slug>/paper.md）默认分页阅读（用户定案），其余 md 连续阅读
      // v0.11.78：带 PDF 分页锚点（<!-- page N of M -->）的稿子（转换稿，无论放在哪一级
      // 目录，如项目根部的 ferapontov1991.md）同样默认分页阅读——用户定案「默认要进分页阅读模式」
      // 两份阅读缓存都与当前文档同步；首次分页→连续不再拿到空串或上一篇正文。
      setReadMd(text);
      setNotionMd(text);
      if (isPaperRel(rel) || /<!--\s*page\s+\d+\s+of\s+\d+\s*-->/.test(text)) {
        setReadMode(true);
        setNotionOn(false);
      } else {
        setNotionOn(true);
        setReadMode(false);
      }
      setCompareOn(false);
      setPreviewOn(false);
    },
    [buildState, showCodeMode],
  );

  // v0.10.66：AI 语义环境识别（确定性切割 → LLM 批改操作脚本 → 三重校验回退；写盘后重载）
  const [envRefining, setEnvRefining] = useState(false);
  const runEnvRefine = async () => {
    if (envRefining) return;
    setEnvRefining(true);
    try {
      const cfg = loadLlmConfig();
      if (!cfg) throw new Error("未配置 LLM（设置 → 通用）");
      const summary = await envRefine(cfg, project.root, active);
      const text = await projRead(project.root, active); // 命令已写盘，重载使编辑器与磁盘一致
      setDoc(active, text);
      if (onInfo) onInfo(summary);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg) onError(`环境识别失败：${msg}`);
    } finally {
      setEnvRefining(false);
    }
  };

  // v0.11.31：WebDAV 同步按钮迁至右下角状态栏（处理函数提升到 App.tsx），此处不再持有

  // 挂载：创建编辑器 + 读 project.md；卸载：销毁并补写防抖内容
  useEffect(() => {
    const view = new EditorView({ state: buildState(""), parent: hostRef.current! });
    viewRef.current = view;
    atCodeViewRef = view; // @ 弹窗 keymap 回调经模块级引用取视图（v0.10.64）
    // 后台预热 @ 文献补全缓存（首次 @ 触发时多半已就绪）
    void ensureZotero(zoteroDir);
    void (async () => {
      try {
        const text = await projRead(project.root, "project.md");
        // 挂载读盘也可能晚于用户的首次文件打开；此时不得把 project.md 灌进新页签。
        if (activeRef.current !== "project.md") return;
        setDoc("project.md", text);
      } catch {
        setTabs((ts) => ts.map((t) => (t.rel === "project.md" ? { ...t, missing: true } : t)));
      }
    })();
    return () => {
      flushTimer();
      // 有未落盘内容时补写（如切换项目）
      const cur = tabsRef.current.find((x) => x.rel === activeRef.current);
      if (cur?.dirty) void projWrite(project.root, relRef.current, contentRef.current);
      view.destroy();
      viewRef.current = null;
      if (atCodeViewRef === view) atCodeViewRef = null;
      closeAtPopup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.root]);

  const loadTab = useCallback(
    async (rel: string) => {
      // 图像标签：不读文本，交给 ImageViewer 走 data URL
      if (isImageRel(rel) || isPdfRel(rel)) {
        setDoc(rel, "");
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: false } : t)));
        return;
      }
      try {
        const text = await projRead(project.root, rel);
        // v0.10.58：读盘是异步的——期间若已切到别的标签，丢弃过期结果，
        // 否则会把旧文档内容灌进新标签的编辑器（新建文件后曾复现：project.md 内容出现在 long.md）
        if (activeRef.current !== rel) return;
        setDoc(rel, text);
        restoreTabSnapshot(rel, text);
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: false } : t)));
      } catch {
        if (activeRef.current !== rel) return;
        setDoc(rel, "");
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: true } : t)));
      }
    },
    [project.root, setDoc, restoreTabSnapshot],
  );

  const activate = useCallback(
    (rel: string) => {
      const cur = activeRef.current;
      const curTab = tabsRef.current.find((t) => t.rel === cur);
      if (cur !== rel) snapshotCurrentTab(cur);
      flushTimer();
      closeAtPopup(); // 切标签：@ 弹窗随语境失效（v0.10.64）
      if (curTab?.dirty) void saveTab(cur, contentRef.current);
      // v0.11.80：读盘后的过期结果守卫直接读 activeRef；必须在 setActive 前同步推进，
      // 否则 projRead 很快返回时 React 尚未重渲染，目标稿会被误判为“过期结果”而丢弃，
      // 最终出现页签/面包屑已是新文件、正文却仍是上一篇的错位。
      activeRef.current = rel;
      setActive(rel);
      setHotTabs((prev) => [...prev.filter((x) => x !== rel), rel].slice(-MAX_HOT_TABS));
      void loadTab(rel);
    },
    [saveTab, loadTab, flushTimer, snapshotCurrentTab],
  );

  // v0.11.72：跨文件块引用跳转目标——打开目标文件后待渲染完成滚到对应块锚点
  const pendingJumpRef = useRef<{ rel: string; key: string } | null>(null);

  // v0.11.70：内部打开文件（面包屑下拉点选等）——缺标签则新建，再激活
  const openRel = useCallback(
    (rel: string, anchor?: string) => {
      if (!tabsRef.current.some((t) => t.rel === rel)) {
        setTabs((ts) => [...ts, { rel, dirty: false }]);
      }
      pendingJumpRef.current = anchor ? { rel, key: anchor } : null;
      activate(rel);
    },
    [activate],
  );

  // 树联动打开
  useEffect(() => {
    if (!openFileReq || openFileReq.n === lastReq.current) return;
    lastReq.current = openFileReq.n;
    openRel(openFileReq.rel, openFileReq.anchor);
  }, [openFileReq, openRel]);

  // v0.11.70：面包屑下拉——点层级后列出该层下所有目录与文件，可点选打开（目录可逐层下钻）
  const [crumbMenu, setCrumbMenu] = useState<{
    /** 点选的层级 */
    rel: string;
    x: number;
    y: number;
    /** 项目整树（projList 返回递归结构，按 rel 取子级） */
    tree: FsItem[];
  } | null>(null);

  const crumbChildren = (tree: FsItem[], rel: string): FsItem[] => {
    if (!rel) return tree;
    const stack = [...tree];
    while (stack.length) {
      const it = stack.pop()!;
      if (it.rel === rel) return it.children ?? [];
      if (it.children) stack.push(...it.children);
    }
    return [];
  };

  const openCrumbMenu = (event: ReactMouseEvent<HTMLButtonElement>, rel: string) => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    projList(project.root, false)
      .then((tree) => setCrumbMenu({ rel, x: rect.left, y: rect.bottom + 4, tree }))
      .catch((e) => onError(`读取目录失败：${e instanceof Error ? e.message : String(e)}`));
  };

  // 点击别处关闭面包屑下拉
  useEffect(() => {
    if (!crumbMenu) return;
    const close = () => setCrumbMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [crumbMenu]);

  // ⌘W（菜单 "close-tab"）：关闭当前活动标签
  useEffect(() => {
    if (!closeTabReq || closeTabReq.n === 0) return;
    closeTab(activeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeTabReq]);

  /** v0.10.58：磁盘 → 编辑器静默同步——最小补丁写入，光标/滚动/撤销历史/当前模式全部保留。
   *  典型场景：手写笔记落盘后 Rust 自动维护 front matter refs 行，磁盘与编辑器出现小差异；
   *  旧逻辑 setDoc 重建编辑器（并强制切回阅读模式），光标跳到文首 refs 行，打断 @ 输入。 */
  const silentSyncFromDisk = useCallback((text: string) => {
    const view = viewRef.current;
    const cur = contentRef.current;
    if (!view || cur === text) return;
    const minLen = Math.min(cur.length, text.length);
    let pre = 0;
    while (pre < minLen && cur[pre] === text[pre]) pre++;
    let suf = 0;
    while (suf < minLen - pre && cur[cur.length - 1 - suf] === text[text.length - 1 - suf]) suf++;
    view.dispatch({
      changes: { from: pre, to: cur.length - suf, insert: text.slice(pre, text.length - suf) },
    }); // selection 随变更映射自动跟随原位；不触发 setDoc 的模式重置
    contentRef.current = text;
  }, []);

  /** 外部变化时同步活动标签：磁盘内容与编辑器一致则不动（避免光标跳回文首） */
  const syncTab = useCallback(
    async (rel: string) => {
      if (isImageRel(rel) || isPdfRel(rel)) {
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: false } : t)));
        return;
      }
      try {
        const text = await projRead(project.root, rel);
        // 同样防过期：读盘期间标签已切换则丢弃（否则旧文档内容会被静默补丁进新标签编辑器）
        if (activeRef.current !== rel) return;
        if (text !== contentRef.current) silentSyncFromDisk(text);
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: false } : t)));
      } catch {
        setTabs((ts) => ts.map((t) => (t.rel === rel ? { ...t, missing: true } : t)));
      }
    },
    [project.root, silentSyncFromDisk],
  );

  // 外部变化（树操作/快照后）：活动标签干净时同步
  useEffect(() => {
    const t = tabsRef.current.find((x) => x.rel === activeRef.current);
    if (t && !t.dirty) void syncTab(activeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshTree]);

  const closeTab = useCallback(
    (rel: string) => {
      const t = tabsRef.current.find((x) => x.rel === rel);
      if (t?.dirty && !window.confirm(`「${tabName(rel)}」有未保存的修改，关闭将先保存。继续？`)) return;
      flushTimer();
      // 非活动标签在切换时已落盘，能走到这的脏标签必是当前活动标签
      if (t?.dirty && activeRef.current === rel) void saveTab(rel, contentRef.current);
      delete tabSnapshotsRef.current[rel];
      setHotTabs((prev) => prev.filter((x) => x !== rel));
      setTabs((ts) => {
        const rest = ts.filter((x) => x.rel !== rel);
        if (rest.length === 0) {
          queueMicrotask(() => {
            activeRef.current = "project.md";
            setActive("project.md");
            setHotTabs(["project.md"]);
            void loadTab("project.md");
          });
          return [{ rel: "project.md", dirty: false }];
        }
        if (activeRef.current === rel) {
          const next = rest[rest.length - 1].rel;
          queueMicrotask(() => activate(next));
        }
        return rest;
      });
    },
    [activate, flushTimer, loadTab, saveTab],
  );

  // ⌘S：立即落盘 + git 打点；⌘F/⌘G：渲染编辑模式的查找条（源码模式焦点时让位给 CM search 面板）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      const inCm = (document.activeElement as HTMLElement | null)?.closest?.(".cm-editor");
      if (k === "s") {
        e.preventDefault();
        const rel = activeRef.current;
        void saveTab(rel, contentRef.current).then(async () => {
          await onSnapshot();
        });
        return;
      }
      if (k === "z" || k === "y") {
        const ae = document.activeElement as HTMLElement | null;
        const inPreview = previewOnRef.current && (ae === previewBodyRef.current || ae === document.body || ae === previewBodyRef.current?.parentElement);
        if (!inCm && inPreview) {
          e.preventDefault();
          historyStep(k === "y" || e.shiftKey);
          return;
        }
      }
      if (k === "f" && !e.shiftKey && !inCm) {
        if (activeFindRoot()) {
          e.preventDefault();
          openFindBar();
        }
        return;
      }
      if (k === "g" && findOpenRef.current && activeFindRoot()) {
        e.preventDefault();
        findNext(!!e.shiftKey);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saveTab, onSnapshot, openFindBar, findNext, historyStep, activeFindRoot]);

  const activeTab = tabs.find((t) => t.rel === active);
  // 媒体标签（图片/PDF）以覆盖层呈现；编辑器宿主始终保持挂载——
  // 否则切到 PDF 再切回 Markdown 时 CodeMirror 的 DOM 已被卸载，内容区一片空白
  const isMediaTab =
    !!activeTab && (isImageRel(activeTab.rel) || isPdfRel(activeTab.rel));
  const hostHidden = notionOn || previewOn || fusionActive || isMediaTab || readMode || compareOn;
  // —— v0.13.5：统一阅读工具栏（照 iPad 顶栏）——
  const readingActive = notionOn || readMode || compareOn;
  const defaultReading =
    isPaperRel(active) || /<!--\s*page\s+\d+\s+of\s+\d+\s*-->/.test(contentRef.current)
      ? "paged"
      : "continuous";
  const paperPageTotal = useMemo(() => {
    let max = 0;
    for (const m of readMd.matchAll(/<!--\s*page\s+\d+\s+of\s+(\d+)\s*-->/g)) {
      max = Math.max(max, parseInt(m[1], 10));
    }
    return max || 1;
  }, [readMd]);
  const paperHasPages = useMemo(() => /<!--\s*page\s+\d+\s+of\s+\d+\s*-->/i.test(readMd), [readMd]);
  const bottomPageInfo = readMode
    ? paperHasPages
      ? { n: Math.min(Math.max(readPage, 1), paperPageTotal), total: paperPageTotal }
      : null
    : pageInfo;

  /** 工具栏页码跳转：直接滚到 PaperReader 的对应页。 */
  const gotoPaperPage = (n: number) => {
    const sc = readWrapRef.current?.querySelector<HTMLElement>(".paper-scroll");
    if (!sc || !Number.isFinite(n) || n < 1 || n > paperPageTotal) return;
    sc.querySelector<HTMLElement>(`.paper-page[data-page-no="${n}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    setReadPage(n);
    paperChrome.setPageInput("");
  };

  // 分页阅读时，pageInfo 不会随 PaperReader 滚动更新（它只看隐藏的 CodeMirror 光标）。
  // 用可见页的几何位置维护底部页码，底部左右箭头才能针对当前正在看的页翻页。
  useEffect(() => {
    if (!readMode) return;
    const sc = readWrapRef.current?.querySelector<HTMLElement>(".paper-scroll");
    if (!sc) return;
    let raf = 0;
    const pick = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const pages = Array.from(sc.querySelectorAll<HTMLElement>(".paper-page[data-page-no]"));
        if (!pages.length) return;
        let n = Number(pages[0].dataset.pageNo) || 1;
        if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4) {
          // 最后一页通常不够高，滚到底时页顶到不了顶部；到底就读作末页，
          // 否则页码跳转末页后会被中途的页抢回前一页。
          n = Number(pages[pages.length - 1].dataset.pageNo) || n;
        } else {
          // 页顶越过滚动区上缘（留一点容差）即算进入该页；滚动到页首后
          // 页码就稳定显示输入的页，而不会被上一页的页面中心判成上一页。
          const line = sc.getBoundingClientRect().top + Math.min(96, sc.clientHeight * 0.2);
          for (const page of pages) {
            const rect = page.getBoundingClientRect();
            if (rect.top > line) break;
            n = Number(page.dataset.pageNo) || n;
          }
        }
        setReadPage((cur) => (cur === n ? cur : n));
      });
    };
    pick();
    sc.addEventListener("scroll", pick, { passive: true });
    window.addEventListener("resize", pick);
    return () => {
      sc.removeEventListener("scroll", pick);
      window.removeEventListener("resize", pick);
      cancelAnimationFrame(raf);
    };
  }, [readMode, active, readMd, paperPageTotal]);

  /** 工具栏折叠全部：与 PaperReader 原来的折叠键/存储格式保持一致。 */
  const foldAllPaper = (fold: boolean) => {
    const sc = readWrapRef.current?.querySelector<HTMLElement>(".paper-scroll");
    if (!sc) return;
    const set = new Set<string>();
    for (const cand of Array.from(sc.querySelectorAll<HTMLElement>(".pb-block[data-foldable], .fold-sec, .fold-code"))) {
      cand.classList.toggle("is-folded", fold);
      if (fold) set.add(foldKeyOf(cand));
    }
    try {
      localStorage.setItem(PAPER_FOLD_KEY(active), JSON.stringify([...set]));
    } catch {
      /* localStorage 不可用时仍只做本次渲染内存态 */
    }
    paperChrome.setAllFolded(fold);
  };

  /** 工具栏「重建分页」：原 PaperReader 顶部按钮迁到统一工具栏（条件仍是原文没有分页锚点）。 */
  const rebuildPaperPages = () => {
    void (async () => {
      try {
        const pages = await rebuildPageMarks(project.root, active);
        if (pages > 0) {
          const text = await projRead(project.root, active);
          setDoc(active, text); // 磁盘与编辑器一致（命令已写盘），干净的标签不切脏
          setReadMd(text);
        }
      } catch (err) {
        onError(`重建分页失败：${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  };

  /** 工具栏「补全信息」：旧 PaperReader 同名按钮；只对只读文献稿启用。 */
  const completeReadFrontMatter = () => {
    if (!isReadOnlyRel(active)) return;
    void (async () => {
      try {
        const stem = active.replace(/\.md$/i, "");
        const jsonText = await projRead(project.root, `${stem}.json`);
        const cur = viewRef.current?.state.doc.toString() ?? "";
        const r = completeFrontMatter(cur, jsonText);
        if (!r) {
          onError("未找到可用的引擎 JSON——仅支持 OXR 结构的 <stem>.json（v0.10.19 起转换产物长期保留）");
          return;
        }
        if (!r.added.length) {
          onInfo?.("front matter 已完整（title / authors / arxiv 都在），未做改动");
          return;
        }
        await projWrite(project.root, active, r.text);
        setDoc(active, r.text);
        setReadMd(r.text);
        onInfo?.(`已补全 front matter 字段：${r.added.join("、")}`);
      } catch (err) {
        onError(`补全 front matter 失败：${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  };

  // —— v0.13.0 Phase 1（2.1）：源码（文本）模式选区工具条 ——
  // 与 PaperReader 的 DOM 选区不同：源码模式以 CodeMirror 的 state.selection 为准，原生选区只用来判断
  // 焦点是否真在编辑器里（防止 CM 失焦后旧选区被误认成当前选区）。工具条同样走原生选区坐标。
  const readCodeSelection = useCallback(() => {
    const view = viewRef.current;
    const host = hostRef.current;
    if (!view || !host || hostHidden) {
      setCodeSel(null);
      return;
    }
    const nativeSel = window.getSelection();
    if (
      !nativeSel ||
      nativeSel.rangeCount === 0 ||
      nativeSel.isCollapsed ||
      !nativeSel.anchorNode ||
      !host.contains(nativeSel.anchorNode)
    ) {
      setCodeSel(null);
      return;
    }
    const main = view.state.selection.main;
    if (main.empty) {
      setCodeSel(null);
      return;
    }
    const quote = view.state
      .sliceDoc(main.from, main.to)
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (quote.length < 2) {
      setCodeSel(null);
      return;
    }
    const fromLine = view.state.doc.lineAt(main.from).number - 1;
    const toLine = view.state.doc.lineAt(main.to).number - 1;
    const md = view.state.doc.toString();
    const got = inferMarkdownAnchor(md, fromLine);
    const a = view.coordsAtPos(main.from);
    const b = view.coordsAtPos(Math.max(main.from, main.to - 1));
    if (!a || !b) {
      setCodeSel(null);
      return;
    }
    const cite = citeKeyOfRel(active);
    const slug = cite ? cite.replace(/^@/, "") : (active.split("/").pop() ?? "doc").replace(/\.md$/i, "");
    setCodeSel({
      quote,
      slug,
      anchor: got.anchor,
      context: markdownBlockContext(md, fromLine, toLine),
      x: (Math.min(a.left, b.left) + Math.max(a.right, b.right)) / 2,
      top: Math.min(a.top, b.top),
      bottom: Math.max(a.bottom, b.bottom),
      pageNo: got.pageNo,
    });
  }, [active, hostHidden]);

  useEffect(() => {
    if (hostHidden) {
      setCodeSel(null);
      return;
    }
    let raf = 0;
    const schedule = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(readCodeSelection);
    };
    const close = () => setCodeSel(null);
    document.addEventListener("selectionchange", schedule);
    const view = viewRef.current;
    view?.scrollDOM.addEventListener("scroll", close, { passive: true });
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("selectionchange", schedule);
      view?.scrollDOM.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
      window.cancelAnimationFrame(raf);
    };
  }, [hostHidden, readCodeSelection]);

  // —— v0.13.48：连续阅读与渲染编辑的 DOM 选区工具条 ——
  // 分页阅读（PaperReader）与源码模式各有工具条；这两种渲染视图此前没有，导致 CAS 代码
  // （页面上的非源码视图）选中文字后无任何操作。这里直接按 .md-preview 的语义选区读取，
  // 高亮时保存 locator 并用同一套 overlay 渲染（公式/代码块内也能精确着色）。
  const readRenderedSelection = useCallback(() => {
    if (!notionOn && !previewOn) {
      setRenderedSel(null);
      return;
    }
    const rootEl = notionOn
      ? paneRef.current?.querySelector<HTMLElement>(".notion-page-body") ?? null
      : previewBodyRef.current;
    if (!rootEl) {
      setRenderedSel(null);
      return;
    }
    const nativeSel = window.getSelection();
    if (
      !nativeSel ||
      nativeSel.rangeCount === 0 ||
      nativeSel.isCollapsed ||
      !nativeSel.anchorNode ||
      !rootEl.contains(nativeSel.anchorNode)
    ) {
      setRenderedSel(null);
      return;
    }
    const range = nativeSel.getRangeAt(0);
    if (!rootEl.contains(range.commonAncestorContainer)) {
      setRenderedSel(null);
      return;
    }
    const startNode = range.startContainer;
    const startEl = startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
    if (!startEl || startEl.closest("button, input, textarea, select, [role='button']")) {
      setRenderedSel(null);
      return;
    }
    const md = readMdSelection(rootEl, range);
    if (!md || md.text.trim().length < 2) {
      setRenderedSel(null);
      return;
    }
    const mdText = viewRef.current?.state.doc.toString() ?? notionMd;
    const norm = md.text.replace(/\s+/g, " ").trim();
    let fromLine = 0;
    for (const size of [40, 20, 10]) {
      const needle = norm.slice(0, size);
      if (!needle) break;
      const found = mdText
        .split(/\r?\n/)
        .findIndex((line) => line.replace(/\s+/g, " ").trim().includes(needle));
      if (found >= 0) {
        fromLine = found;
        break;
      }
    }
    const got = inferMarkdownAnchor(mdText, fromLine);
    const rect = range.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      setRenderedSel(null);
      return;
    }
    const cite = citeKeyOfRel(active);
    const slug = cite ? cite.replace(/^@/, "") : (active.split("/").pop() ?? "doc").replace(/\.md$/i, "");
    setRenderedSel({
      quote: md.text.replace(/\u00a0/g, " ").trim(),
      slug,
      anchor: got.anchor,
      context: selectionContextFromDom(startEl),
      x: rect.left + rect.width / 2,
      top: rect.top,
      bottom: rect.bottom,
      pageNo: got.pageNo,
      md,
    });
  }, [active, notionMd, notionOn, previewOn]);

  useEffect(() => {
    const renderedOn = (notionOn || previewOn) && !readMode && !compareOn && !fusionActive && !isMediaTab;
    if (!renderedOn) {
      setRenderedSel(null);
      return;
    }
    let raf = 0;
    const schedule = () => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(readRenderedSelection);
    };
    const close = () => setRenderedSel(null);
    const scroller = notionOn
      ? paneRef.current?.querySelector<HTMLElement>(".notion-page-scroll") ?? null
      : previewScrollRef.current;
    document.addEventListener("selectionchange", schedule);
    scroller?.addEventListener("scroll", close, { passive: true });
    window.addEventListener("resize", close);
    schedule();
    return () => {
      document.removeEventListener("selectionchange", schedule);
      scroller?.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
      window.cancelAnimationFrame(raf);
      setRenderedSel(null);
    };
  }, [compareOn, fusionActive, isMediaTab, notionOn, previewOn, readMode, readRenderedSelection]);

  useEffect(() => {
    setCodeSel(null);
    setRenderedSel(null);
    setCodeNote(null);
    setCodeNoteBusy(false);
  }, [active]);

  const handleCodeHighlight = async (color: string): Promise<boolean> => {
    const snap = codeSel;
    if (!snap) return false;
    // 源码选区必须带 code 标记：短引文（如 1+1）不再被 <4 字门槛吞掉，也允许在 pre/code 中显示。
    const added = await addHighlight(project.root, active, snap.quote, color, "高亮", undefined, {
      code: true,
      anchor: snap.anchor,
    });
    const hls = await loadHighlights(project.root, active);
    viewRef.current?.dispatch({ effects: setCodeHighlights.of(hls) });
    if (previewBodyRef.current) applyHighlights(previewBodyRef.current, hls);
    onInfo?.(added ? "已高亮" : "该选区已经高亮");
    return true;
  };

  const renderedBodyEl = (): HTMLElement | null => {
    if (notionOnRef.current) {
      return paneRef.current?.querySelector<HTMLElement>(".notion-page-body") ?? null;
    }
    return previewBodyRef.current;
  };

  /** v0.14.0：批注引文/TOC locator 在当前渲染正文里是否仍能恢复。 */
  const annotationLiveCheck = (ann: FusionQuote): boolean | null => {
    const el = renderedBodyEl();
    if (!el) return null;
    if (ann.locator) return !!rangeFromLocator(el, ann.locator);
    const wanted = normOf(ann.quote);
    if (!wanted) return false;
    return normOf(el.textContent ?? "").includes(wanted);
  };

  const handleRenderedHighlight = async (color: string): Promise<boolean> => {
    const snap = renderedSel;
    if (!snap) return false;
    const added = await addHighlight(
      project.root,
      active,
      snap.quote,
      color,
      "高亮",
      snap.md?.locator,
      { code: true, anchor: snap.anchor },
    );
    const hls = await loadHighlights(project.root, active);
    const bodyEl = renderedBodyEl();
    if (bodyEl) {
      applyHighlights(bodyEl, hls);
      setMdHighlightOverlay(bodyEl, hls);
    }
    window.getSelection()?.removeAllRanges();
    onInfo?.(added ? "已高亮" : "该选区已经高亮");
    return true;
  };

  const handleRenderedAddNote = async (): Promise<boolean> => {
    const snap = renderedSel;
    if (!snap) return false;
    setCodeNote({ snap, text: "" });
    setRenderedSel(null);
    return false;
  };

  const handleRenderedAskAi = () => {
    const snap = renderedSel;
    if (!snap) return;
    const prompt =
      `请解释下面这段论文内容，并说明它在论证中的作用。\n\n` +
      `选段：\n${snap.quote}\n\n` +
      `所在上下文（当前块 ±2 块）：\n${snap.context || snap.quote}\n\n` +
      `请尽量给出依据（定理 / 公式 / 页码）。`;
    window.dispatchEvent(
      new CustomEvent("rf-ask-ai", {
        detail: { prompt, quote: snap.quote, anchor: snap.anchor, context: snap.context },
      }),
    );
  };

  // v0.13.47：Tauri WKWebView 不支持 window.prompt；源码选区加笔记改为应用内对话框。
  const handleCodeAddNote = async (): Promise<boolean> => {
    const snap = codeSel;
    if (!snap) return false;
    setCodeNote({ snap, text: "" });
    setCodeSel(null);
    return false;
  };

  const closeCodeNote = () => {
    if (codeNoteBusy) return;
    setCodeNote(null);
  };

  const saveCodeNote = async () => {
    if (!codeNote || codeNoteBusy || !codeNote.text.trim()) return;
    setCodeNoteBusy(true);
    try {
      const { snap } = codeNote;
      const annotationRef: Pick<FusionQuote, "quote" | "locator" | "code"> = {
        quote: snap.quote,
        locator: snap.md?.locator,
        code: true,
      };
      await addHighlight(project.root, active, snap.quote, DEFAULT_HIGHLIGHT_COLOR, "高亮", snap.md?.locator, {
        code: true,
        anchor: snap.anchor,
      });
      const annotations = await loadAnnotations(project.root, active);
      const hit = annotations.find((item) => sameAnnotation(item, annotationRef));
      if (!hit) throw new Error("未能建立这条批注的引用");
      const updated = await addAnnotationComment(project.root, active, hit, codeNote.text.trim());
      if (!updated) throw new Error("批注存储里找不到这条引用");

      const hls = await loadHighlights(project.root, active);
      viewRef.current?.dispatch({ effects: setCodeHighlights.of(hls) });
      const bodyEl = renderedBodyEl();
      if (bodyEl) {
        applyHighlights(bodyEl, hls);
        setMdHighlightOverlay(bodyEl, hls);
      }
      onChanged();
      setCodeNote(null);
      onInfo?.("已添加批注");
    } catch (err) {
      onError(`写入批注失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCodeNoteBusy(false);
    }
  };

  const handleCodeAskAi = () => {
    const snap = codeSel;
    if (!snap) return;
    const prompt =
      `请解释下面这段论文内容，并说明它在论证中的作用。\n\n` +
      `选段：\n${snap.quote}\n\n` +
      `所在上下文（当前块 ±2 块）：\n${snap.context || snap.quote}\n\n` +
      `请尽量给出依据（定理 / 公式 / 页码）。`;
    window.dispatchEvent(
      new CustomEvent("rf-ask-ai", {
        detail: { prompt, quote: snap.quote, anchor: snap.anchor, context: snap.context },
      }),
    );
  };

  const handleCodeViewOriginal = () => {
    const snap = codeSel;
    if (!snap) return;
    setCodeSel(null);
    activateView("paged");
    window.setTimeout(() => {
      const wrap = readWrapRef.current;
      if (!wrap) return;
      let el: HTMLElement | null = null;
      if (snap.anchor.startsWith("page:")) {
        const pn = parseInt(snap.anchor.slice(5), 10);
        el = wrap.querySelector<HTMLElement>(`[data-page-no="${pn}"]`);
      }
      if (!el) {
        for (const cand of Array.from(wrap.querySelectorAll<HTMLElement>("[data-ref-anchor]"))) {
          if (cand.getAttribute("data-ref-anchor") === snap.anchor) {
            el = cand;
            break;
          }
        }
      }
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 450);
  };

  const numericCodeWidth = Number(codeWidth ?? 0);
  const codeFollowsPreview = !Number.isFinite(numericCodeWidth) || numericCodeWidth < 560;

  useEffect(() => {
    if (!pageMenu) return;
    const close = () => setPageMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [pageMenu]);

  // v0.12.10：文献稿 OCR 质检（读取 `.rfocr.json`，不存在时显示「未质检」）
  const ocrDir = isTauri ? literatureDirOf(active) : null;
  useEffect(() => {
    if (!ocrDir) {
      setOcrState(null);
      return;
    }
    let dead = false;
    ocrHealth(project.root, ocrDir)
      .then((h) => {
        if (!dead) setOcrState(h);
      })
      .catch(() => {
        if (!dead) setOcrState(null);
      });
    return () => {
      dead = true;
    };
  }, [ocrDir, project.root]);

  useEffect(() => {
    if (!ocrPanel) return;
    const close = () => setOcrPanel(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [ocrPanel]);

  const runOcrAudit = useCallback(async () => {
    if (!ocrDir || ocrBusy) return;
    setOcrBusy(true);
    try {
      const h = await ocrAudit(project.root, ocrDir);
      setOcrState(h);
      onInfo?.("OCR 质检已更新");
    } catch (error) {
      onError(`质检失败：${String(error)}`);
    } finally {
      setOcrBusy(false);
    }
  }, [ocrDir, ocrBusy, project.root, onInfo, onError]);

  // v0.12.13：显式修复——删除残留跑动页眉/页脚独立行（先确认，再重新质检）
  const applyChromeFix = useCallback(async () => {
    if (!ocrDir || ocrBusy) return;
    const lines = ocrState?.chrome?.leftovers ?? [];
    if (lines.length === 0) return;
    const ok = window.confirm(
      `将从文稿中删除以下独立行（引擎判定为跑动页眉/页脚）：\n\n${lines.join("\n")}\n\n此操作会修改磁盘上的 Markdown。继续？`,
    );
    if (!ok) return;
    setOcrBusy(true);
    try {
      const result = await ocrApplyChromeFix(project.root, ocrDir);
      setOcrState(result.health);
      onChanged();
      onInfo?.(result.count > 0 ? `已移除 ${result.count} 行残留页眉/页脚` : "没有可删除的残留行");
    } catch (error) {
      onError(`修复失败：${String(error)}`);
    } finally {
      setOcrBusy(false);
    }
  }, [ocrDir, ocrBusy, ocrState, project.root, onChanged, onInfo, onError]);

  // v0.10.57：Typora 原版 Markdown 样式复刻——按 (主题, 配色) 把作用域 CSS 注入 <style>。
  // 有效配色（无效 id 回退默认）决定 data-ethp，注入文本与属性选择器一一对应。
  const eth = getEditorTheme(editorTheme);
  const ethPalette = eth.palettes.find((pl) => pl.id === editorPalette) ?? eth.palettes[0];
  useEffect(() => {
    const css = EDITOR_THEME_CSS[`${eth.id}/${ethPalette.id}`] ?? EDITOR_THEME_CSS[eth.id];
    let tag = document.getElementById("eth-theme-css") as HTMLStyleElement | null;
    if (!css) {
      tag?.remove();
      return;
    }
    if (!tag) {
      tag = document.createElement("style");
      tag.id = "eth-theme-css";
      document.head.appendChild(tag);
    }
    tag.textContent = css;
  }, [eth.id, ethPalette.id]);

  // ⌘F 查找条：预览模式带替换；连续阅读/分页阅读只查找、不替换（只读视图）。
  const mdFindBar = findOpen ? (
    <div className="md-find-bar">
      <input
        ref={findInputRef}
        value={findQuery}
        placeholder="查找…"
        onChange={(e) => {
          setFindQuery(e.target.value);
          const c = runFind(e.target.value);
          findIdxRef.current = 0;
          if (c > 0) gotoFindHit(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (!findHits().length) {
              const c = runFind(findQuery);
              if (c > 0) gotoFindHit(0);
            } else findNext(!!e.shiftKey);
          } else if (e.key === "Escape") {
            e.preventDefault();
            closeFindBar();
          } else if (e.key === "Tab" && previewOn) {
            e.preventDefault();
            document.querySelector<HTMLInputElement>(".md-find-rep")?.focus();
          }
        }}
      />
      <span className="md-find-count">
        {findCount > 0 ? `${findIdxRef.current + 1}/${findCount}` : findQuery ? "0/0" : ""}
      </span>
      <button
        className="md-find-btn"
        title="上一个（⇧⌘G）"
        onClick={() => findNext(true)}
      >
        ↑
      </button>
      <button
        className="md-find-btn"
        title="下一个（⌘G / ↩）"
        onClick={() => findNext(false)}
      >
        ↓
      </button>
      {previewOn && (
        <>
          <input
            className="md-find-rep"
            value={findRep}
            placeholder="替换为…"
            onChange={(e) => setFindRep(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeFindBar();
              } else if (e.key === "Enter") {
                e.preventDefault();
                replaceFindHit();
              }
            }}
          />
          <button className="md-find-btn" onClick={replaceFindHit} disabled={!findCount}>
            替换
          </button>
          <button className="md-find-btn" onClick={replaceFindAll} disabled={!findCount}>
            全部
          </button>
        </>
      )}
      <button
        className="md-find-btn"
        title="关闭（Esc）"
        onClick={closeFindBar}
      >
        ✕
      </button>
    </div>
  ) : null;

  return (
    <div
      ref={paneRef}
      className="notion-editor-pane flex min-h-0 flex-1 flex-col"
      data-eth={eth.id}
      data-ethp={ethPalette.id}
      style={{
        // v0.10.42：应用深色主题时，浅色编辑器配色（claudette/claude-like 等）会让中心栏
        // 滞留一块浅色（pane 根写死调色板 bg 并 Override 了 --ink/--bg-card 等变量）——
        // 深色 + 浅色配色时回退到应用深色变量，中心栏随深色主题；编辑器主题本身为深色
        // （如 inkwell-blue）则尊重用户选择保留调色板
        ...(appDark && !eth.dark
          ? {}
          : editorThemeStyle(editorTheme, editorPalette)),
        ["--editor-font" as string]: getFontStack(editorFont).css || "inherit",
        ["--paper-font" as string]: paperFontCss(editorFont),
        ["--editor-size" as string]: `${editorFontSize ?? 15}px`,
      }}
    >
      <div className="notion-tabs" role="tablist" aria-label="打开的页面">
        {tabs.map((tab) => {
          // v0.13.2（2.5）：超过 5 个标签时只让最近活跃的 5 个保持热状态；
          // 其余干净标签休眠（不渲染其 KaTeX/PDF 节点，正文留在快照之外的重读路径）。
          // 脏标签永不休眠——切走前也会先落盘。
          const sleeping = tabs.length > MAX_HOT_TABS && !hotTabs.includes(tab.rel) && !tab.dirty;
          return (
            <div
              key={tab.rel}
              className={`notion-tab group ${tab.rel === active ? "is-active" : ""}${sleeping ? " is-sleeping" : ""}`}
              data-sleeping={sleeping ? "1" : undefined}
              onClick={() => tab.rel !== active && activate(tab.rel)}
              title={sleeping ? `${tab.rel} · 后台休眠（切回时恢复阅读位置）` : tab.rel}
              role="tab"
              aria-selected={tab.rel === active}
            >
              <span className="max-w-[180px] truncate">{tabName(tab.rel)}</span>
              {tab.dirty && <span className="notion-tab-dirty">●</span>}
              {tab.missing && <span title="磁盘上已不存在">⚠</span>}
              {sleeping && <span className="notion-tab-sleep" title="后台休眠 · 切回恢复位置" aria-label="休眠">z</span>}
              <button
                className="notion-tab-close"
                onClick={(event) => { event.stopPropagation(); closeTab(tab.rel); }}
                title="关闭标签"
                aria-label={`关闭 ${tabName(tab.rel)}`}
              >×</button>
            </div>
          );
        })}
        <div className="ml-auto flex items-center gap-1 pr-2">
          <button
            type="button"
            className="icon-button notion-tabs-search"
            onClick={onOpenPalette}
            title="查找 (⌘K)"
            aria-label="查找"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-4-4" />
            </svg>
          </button>
        </div>
      </div>

      {!isMediaTab && (
        <ReaderToolbar
          chrome={paperChrome}
          readingActive={readingActive}
          readMode={readMode}
          pageCount={paperPageTotal}
          outlineActive={readMode ? paperChrome.outlineOpen : outlineOpen}
          canResearch={isTauri}
          showOcr={isTauri && !!ocrDir}
          ocrColor={ocrStatusColor(ocrState?.status ?? null)}
          ocrTitle={ocrState ? `OCR 质检：${OCR_STATUS_LABEL[ocrState.status]}（点击查看）` : "OCR 质检：尚无报告（点击查看）"}
          onToggleOutline={() => {
            if (readMode) paperChrome.setOutlineOpen((v) => !v);
            else toggleOutline();
          }}
          onFoldAll={() => foldAllPaper(!paperChrome.allFolded)}
          canRebuildPages={readMode && !paperHasPages}
          canCompleteFm={readMode && isReadOnlyRel(active)}
          onRebuildPages={rebuildPaperPages}
          onCompleteFm={completeReadFrontMatter}
          onRead={() => {
            if (!readingActive) activateView(defaultReading);
          }}
          onEdit={() => {
            if (readingActive) activateView("preview");
          }}
          onPaged={() => activateView("paged")}
          onContinuous={() => activateView("continuous")}
          onGotoPage={gotoPaperPage}
          onOpenResearch={(kind) =>
            window.dispatchEvent(new CustomEvent("rf-open-research", { detail: { kind } }))
          }
          onProofAudit={(focus) =>
            window.dispatchEvent(new CustomEvent("rf-proof-audit", { detail: { focus } }))
          }
          onOpenPageMenu={(anchor) => {
            const rect = anchor.getBoundingClientRect();
            setPageMenu({ x: rect.right - 216, y: rect.bottom + 4 });
          }}
          onOpenOcr={(anchor) => {
            const rect = anchor.getBoundingClientRect();
            setOcrPanel({ x: rect.right - 300, y: rect.bottom + 4 });
          }}
        />
      )}

      <div className="notion-pathbar">
        {/* v0.11.70：面包屑可点层级——点按弹出该层目录文件下拉，可点选打开（目录逐层下钻） */}
        <div className="notion-breadcrumb">
          {tablerName(project.icon) && <TablerIcon icon={project.icon} size={12} />}
          <button className="notion-crumb" title={project.name} onClick={(e) => openCrumbMenu(e, "")}>{project.name}</button>
          {active.split("/").map((part, i, arr) => {
            const rel = arr.slice(0, i + 1).join("/");
            const isLast = i === arr.length - 1;
            return (
              <span key={rel} className="notion-crumb-group">
                <span className="notion-breadcrumb-slash">/</span>
                <button
                  className={`notion-crumb ${isLast ? "is-current" : ""}`}
                  title={rel}
                  onClick={(e) => openCrumbMenu(e, rel)}
                >
                  {part}
                </button>
              </span>
            );
          })}
          {activeTab?.dirty && <span className="notion-tab-dirty">●</span>}
        </div>
        {crumbMenu &&
          createPortal(
            <div
              className="notion-menu fixed z-[70] max-h-72 min-w-[210px] overflow-y-auto py-1"
              style={{ left: crumbMenu.x, top: crumbMenu.y }}
              role="menu"
              onPointerDown={(e) => e.stopPropagation()}
            >
              {(() => {
                const isRoot = crumbMenu.rel === "";
                const parent = crumbMenu.rel.split("/").slice(0, -1).join("/");
                // v0.12.8：只列「与当前节点同级的其它条目」（与 iOS 路径栏一致），
                // 并排除当前打开的文档；目录条目点击后打开目录画廊。
                const items = (isRoot
                  ? crumbChildren(crumbMenu.tree, "")
                  : crumbChildren(crumbMenu.tree, parent).filter((it) => it.rel !== crumbMenu.rel))
                  .filter((it) => it.rel !== active);
                const dirs = items.filter((it) => it.kind === "dir");
                const files = items.filter((it) => it.kind === "file");
                return (
                  <>
                    {!isRoot && <p className="notion-menu-item opacity-50">同级条目</p>}
                    {items.length === 0 && (
                      <p className="notion-menu-item opacity-50">
                        {isRoot ? "（空目录）" : "（没有同级条目）"}
                      </p>
                    )}
                    {[...dirs, ...files].map((it) => (
                      <button
                        key={it.id}
                        className="notion-menu-item flex items-center gap-2"
                        role="menuitem"
                        title={it.rel}
                        onClick={() => {
                          setCrumbMenu(null);
                          if (it.kind === "dir") {
                            onOpenGallery?.(it.rel);
                          } else {
                            openRel(it.rel);
                          }
                        }}
                      >
                        <span className="shrink-0" style={{ color: it.kind === "dir" ? "var(--accent)" : "var(--ink-tertiary)" }}>
                          {it.kind === "dir" ? (
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden>
                              <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
                            </svg>
                          ) : (
                            <FileTypeIcon fileName={it.name} />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-left">{it.name}</span>
                        {it.kind === "dir" && <span className="shrink-0 opacity-40">›</span>}
                      </button>
                    ))}
                  </>
                );
              })()}
            </div>,
            document.body,
          )}
        {outlineOpen && !isMediaTab && !readMode && (
          <div className="notion-menu notion-outline-menu">
            <p className="notion-menu-label">页面大纲</p>
            {outline.length === 0 && <p className="notion-menu-label">本文档没有标题</p>}
            {outline.map((item, index) => (
              <button key={index} className="notion-menu-item" style={{ paddingLeft: 12 + (item.level - 1) * 12 }} onClick={() => { jumpOutline(item.pos); setOutlineOpen(false); }}>{item.text}</button>
            ))}
          </div>
        )}
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          className={`code-mode-layout${codeFollowsPreview ? " md-preview code-mode-theme-width" : ""}`}
          style={hostHidden ? { display: "none" } : undefined}
        >
          <div className="code-fm-panel">
            <FrontMatterEditor markdown={fmDoc} citeKey={citeKeyOfRel(active)} onChange={applyFrontMatterChange} />
          </div>
          <div ref={hostRef} className="code-editor-host" />
        </div>
        {activeTab && isImageRel(activeTab.rel) && (
          <div className="absolute inset-0" style={{ background: "var(--bg, transparent)" }}>
            <ImageViewer
              root={project.root}
              rel={activeTab.rel}
              onOcrDone={(mdRel) => {
                onChanged();
                onOpenFile?.(mdRel);
              }}
              onError={onError}
            />
          </div>
        )}
        {activeTab && isPdfRel(activeTab.rel) && (
          <div className="absolute inset-0" style={{ background: "var(--bg, transparent)" }}>
            <PdfViewer
              root={project.root}
              rel={activeTab.rel}
              appDark={appDark}
              onConverted={(mdRel) => {
                onChanged();
                onOpenFile?.(mdRel);
              }}
              onError={onError}
            />
          </div>
        )}
        {!isMediaTab && notionOn && (
          <div className="flex h-full min-h-0 flex-col">
            {mdFindBar}
            <div className="notion-page-scroll min-h-0 flex-1">
              <NotionPage key={active} md={notionMd} rel={active} root={project.root} project={project} refreshTree={refreshTree} onEdit={(tab) => onEditProjectAppearance?.(tab)} onOpenFile={(rel) => onOpenFile?.(rel)} onInfo={onInfo} onError={onError} lookupCite={lookupCite} pullCiteItem={pullCiteItem} onChange={applyFrontMatterChange} />
            </div>
          </div>
        )}
        {!isMediaTab && compareOn && activeTab && isNoteRel(activeTab.rel) && (
          <div ref={compareWrapRef} className="h-full">
            <FlipCompare md={readMd} root={project.root} rel={active} appDark={appDark} onChange={applyFrontMatterChange} />
          </div>
        )}
        {!isMediaTab && readMode && (
          /* v0.11.55：md-notebody-scope 让 PaperReader 分页阅读版正文同样跟随
             「手写笔记字体」（--note-font 为空时规则计算期无效，回退 --paper-font） */
          <div ref={readWrapRef} className="flex h-full min-h-0 flex-col md-notebody-scope">
            {mdFindBar}
            <div className="min-h-0 flex-1">
            <PaperReader
              md={readMd}
              root={project.root}
              rel={active}
              onInfo={onInfo}
              chrome={paperChrome}
                refreshTree={refreshTree}
                fontSize={editorFontSize}
                onChange={applyFrontMatterChange}
                onOpenNote={(noteRel) => onOpenFile?.(noteRel)}
                onOpenAnnotations={() => setAnnOpen(true)}
                lookupCite={lookupCite}
                pullCiteItem={pullCiteItem}
              />
            </div>
          </div>
        )}
        {!isMediaTab && fusionActive && (
          <div className="h-full overflow-y-auto">
            <FusionView
              text={viewRef.current ? viewRef.current.state.doc.toString() : ""}
              notes={fusionNotes}
              onOpenNote={(rel) => onOpenFile?.(rel)}
              root={project.root}
              baseRel={active}
              onChange={applyFrontMatterChange}
            />
          </div>
        )}
        {!isMediaTab && previewOn && (
          <div className="flex h-full min-h-0 flex-col">
            {mdFindBar}
            <div
              ref={previewScrollRef}
              className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
              style={{
                fontFamily: "var(--editor-font)",
                fontSize: "var(--editor-size, 13px)",
              }}
            >
              <FrontMatterEditor className="md-preview preview-fm-theme-width" markdown={fmDoc} citeKey={citeKeyOfRel(active)} onChange={applyFrontMatterChange} />
              <div
                ref={previewBodyRef}
                className="md-preview md-live md-notebody outline-none"
                style={{ minHeight: "100%" }}
                contentEditable
                suppressContentEditableWarning
                spellCheck={false}
                dangerouslySetInnerHTML={{ __html: previewDoc.bodyHtml }}
                onFocus={handlePreviewFocus}
                onBlur={handlePreviewBlur}
                onInput={handlePreviewInput}
                onKeyDown={handlePreviewKeyDown}
                onKeyUp={handlePreviewCaretMove}
                onClick={handlePreviewCaretMove}
                onMouseLeave={handlePreviewMouseLeave}
              />
              <BlockRefCard card={previewBlockRefCard} />
            </div>
          </div>
        )}
        {/* v0.10.64：@ 文献补全弹窗（源码/渲染两模式共用；fixed 定位在光标下方；点选不触发 blur）。
            快捷键提示行独立在滚动区外——滚动列表时提示不消失（用户决策）。 */}
        {atPopup.open && (
          <div
            data-at-popup
            className="card z-50 flex w-[420px] flex-col p-0"
            style={{
              position: "fixed",
              top: atPopup.top,
              left: atPopup.left,
              borderColor: "var(--hairline)",
              background: "var(--bg, #fff)",
              boxShadow: "0 6px 24px rgba(0,0,0,0.18)",
            }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <div
              className="shrink-0 border-b px-2 py-1 text-[10px]"
              style={{ color: "var(--ink-secondary)", borderColor: "var(--hairline)" }}
            >
              {atPopup.phase === "loading"
                ? "Zotero 文献库加载中…"
                : atPopup.phase === "empty"
                  ? atPopup.query
                    ? `无匹配「${atPopup.query}」的文献 · Esc 关闭`
                    : "Zotero 文献库为空或加载失败 · 请检查 设置 → 通用 中的 Zotero 目录 · Esc 关闭"
                  : `${atPopup.rows.length > AT_POPUP_RENDER_CAP ? `匹配 ${atPopup.rows.length} 条（仅显示前 ${AT_POPUP_RENDER_CAP} 条，继续输入缩小范围）· ` : ""}↑↓ 选择 · 空格 选取/取消${atPopup.selected.length ? `（已选 ${atPopup.selected.length}）` : ""} · 回车 拉取${atPopup.selected.length ? "所选" : "当前项"} · Esc 关闭`}
            </div>
            <div className="max-h-64 overflow-y-auto p-1">
              {atPopup.rows.slice(0, AT_POPUP_RENDER_CAP).map((r, i) => {
                const cur = i === atPopup.index;
                const sel = atPopup.selected.includes(r.key);
                return (
                  <button
                    key={r.key}
                    data-at-idx={i}
                    className="flex w-full items-start gap-1.5 rounded px-2 py-1 text-left"
                    style={{
                      background: cur ? "var(--accent)" : sel ? "color-mix(in srgb, var(--accent) 14%, transparent)" : "transparent",
                      color: cur ? "#fff" : "var(--ink)",
                    }}
                    onMouseEnter={() => patchAtPopup({ index: i })}
                    onClick={() => {
                      const p = getAtPopup();
                      if (p.mode === "code") {
                        const view = atCodeViewRef;
                        if (view) atApplyCode(view, [r], p.codeFrom, p.codeTo);
                      } else {
                        atApplyPreview([r]);
                      }
                    }}
                  >
                    {/* 多选标记：✓ + 选中底色（v0.10.64）——未选中留同宽空位，列不错位 */}
                    <span
                      className="mt-0.5 w-3.5 shrink-0 text-[11px] font-bold"
                      style={{ color: cur ? "#fff" : "var(--accent)", visibility: sel ? "visible" : "hidden" }}
                    >
                      ✓
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="truncate text-[12px] font-medium">{r.label}</span>
                        {r.kind === "ref" && (
                          <span
                            className="shrink-0 rounded px-1 text-[9px]"
                            style={{
                              background: cur ? "rgba(255,255,255,0.2)" : "color-mix(in srgb, var(--accent) 12%, transparent)",
                              color: cur ? "#fff" : "var(--accent)",
                            }}
                          >
                            {(r.extra as { kind?: string }).kind === "literature" ? "文献" : (r.extra as { kind?: string }).kind === "note" ? "笔记" : "文件"}
                          </span>
                        )}
                      </span>
                      <span
                        className="block truncate text-[10px]"
                        style={{ color: cur ? "rgba(255,255,255,0.75)" : "var(--ink-secondary)" }}
                      >
                        {r.title}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {!isMediaTab && bottomPageInfo && (
          <div
            className="card absolute bottom-3 right-3 flex items-center gap-0.5 px-1.5 py-0.5 text-[11px]"
            style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
          >
            <button
              className="btn-ghost px-1 disabled:opacity-40"
              title="上一页"
              aria-label="上一页"
              disabled={bottomPageInfo.n <= 1}
              onClick={() => (readMode ? gotoPaperPage(bottomPageInfo.n - 1) : gotoPage(-1))}
            >
              ◀
            </button>
            <span>
              第 {bottomPageInfo.n} / {bottomPageInfo.total} 页
            </span>
            <button
              className="btn-ghost px-1 disabled:opacity-40"
              title="下一页"
              aria-label="下一页"
              disabled={bottomPageInfo.n >= bottomPageInfo.total}
              onClick={() => (readMode ? gotoPaperPage(bottomPageInfo.n + 1) : gotoPage(1))}
            >
              ▶
            </button>
          </div>
        )}
      </div>

      {ocrPanel && createPortal(
        <div
          className="notion-menu fixed z-[75] w-[300px] py-1"
          style={{ left: Math.max(8, Math.min(ocrPanel.x, window.innerWidth - 308)), top: ocrPanel.y }}
          role="dialog"
          aria-label="OCR 质检"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <p className="notion-menu-label flex items-center justify-between">
            <span>OCR 质检</span>
            <span className="flex items-center gap-1.5" style={{ color: ocrStatusColor(ocrState?.status ?? null) }}>
              <span
                className="inline-block h-1.5 w-1.5 rounded-full"
                style={{ background: ocrStatusColor(ocrState?.status ?? null) }}
                aria-hidden
              />
              {ocrState ? OCR_STATUS_LABEL[ocrState.status] : "未质检"}
            </span>
          </p>
          {ocrState ? (
            <div className="px-3 pb-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              {ocrState.pdf && (
                <p className="flex justify-between gap-3 py-0.5">
                  <span>PDF</span>
                  <span>
                    {ocrState.pdf.pages} 页 · {ocrState.pdf.hasTextLayer ? "有文本层" : "无文本层"} · 覆盖{" "}
                    {Math.round((ocrState.coverage?.overall ?? 0) * 100)}%
                  </span>
                </p>
              )}
              {ocrState.structure && (
                <p className="flex justify-between gap-3 py-0.5">
                  <span>结构</span>
                  <span>
                    {ocrState.structure.headings} 标题 · {ocrState.structure.formulas} 公式 ·{" "}
                    {ocrState.structure.tables} 表格 · {ocrState.structure.figureCaptions} 图注
                  </span>
                </p>
              )}
              {ocrState.provider && ocrState.provider.total > 0 && (
                <p className="flex justify-between gap-3 py-0.5">
                  <span>Provider</span>
                  <span>
                    {ocrState.provider.source.toUpperCase()} · {ocrState.provider.total} 块 ·{" "}
                    {ocrState.provider.withBbox} 含坐标
                  </span>
                </p>
              )}
              {ocrState.order && ocrState.order.pagesChecked > 0 && (
                <p className="flex justify-between gap-3 py-0.5">
                  <span>阅读序</span>
                  <span style={{ color: ocrState.order.backwardJumps > 0 ? "#d97706" : undefined }}>
                    {ocrState.order.pagesChecked} 页 · 双栏 {ocrState.order.twoColumnPages} · 倒退{" "}
                    {ocrState.order.backwardJumps}
                  </span>
                </p>
              )}
              {ocrState.captions && ocrState.captions.figures + ocrState.captions.tables > 0 && (
                <p
                  className="flex justify-between gap-3 py-0.5"
                  title={`对象 ${ocrState.captions.objects}，未配对图注 ${ocrState.captions.unmatched.length}，无图注对象 ${ocrState.captions.objectsWithoutCaption}`}
                >
                  <span>图注</span>
                  <span style={{ color: ocrState.captions.unmatched.length > 0 ? "#d97706" : undefined }}>
                    图 {ocrState.captions.figures} · 表 {ocrState.captions.tables} · 配对{" "}
                    {ocrState.captions.matched} · 未配对 {ocrState.captions.unmatched.length}
                  </span>
                </p>
              )}
              {ocrState.chrome && ocrState.chrome.headerFooterBlocks > 0 && (
                <p
                  className="flex justify-between gap-3 py-0.5"
                  title={ocrState.chrome.repeated.length > 0 ? `跑动页眉：${ocrState.chrome.repeated.join("；")}` : undefined}
                >
                  <span>页眉页脚</span>
                  <span style={{ color: ocrState.chrome.leftovers.length > 0 ? "#d97706" : undefined }}>
                    {ocrState.chrome.headerFooterBlocks} 块 · 残留 {ocrState.chrome.leftovers.length} 行
                  </span>
                </p>
              )}
              {(ocrState.warnings?.length ?? 0) > 0 && (
                <div className="my-1 border-t border-[var(--border)]" />
              )}
              {ocrState.warnings?.slice(0, 5).map((w, index) => (
                <p key={`${w.code}-${index}`} className="py-0.5 leading-snug">
                  <span style={{ color: "#d97706" }}>•</span> {w.detail ?? w.code}
                </p>
              ))}
              {(ocrState.warnings?.length ?? 0) > 5 && (
                <p className="py-0.5 opacity-60">还有 {ocrState.warnings!.length - 5} 条警告…</p>
              )}
            </div>
          ) : (
            <p className="px-3 py-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              还没有质检报告。转换完成会自动生成，也可以手动运行。
            </p>
          )}
          <div className="my-1 border-t border-[var(--border)]" />
          {ocrState && (ocrState.chrome?.leftovers.length ?? 0) > 0 && (
            <button
              className="notion-menu-item"
              disabled={ocrBusy || !!activeTab?.dirty}
              title={activeTab?.dirty ? "请先保存当前文稿，避免修复被覆盖" : undefined}
              onClick={() => void applyChromeFix()}
            >
              清除残留页眉/页脚（{ocrState.chrome?.leftovers.length ?? 0} 行）
            </button>
          )}
          <button className="notion-menu-item" disabled={ocrBusy} onClick={() => void runOcrAudit()}>
            {ocrBusy ? "质检中…" : "重新质检"}
          </button>
        </div>,
        document.body,
      )}
      {pageMenu && (
        <div
          className="notion-menu notion-page-menu fixed z-[75] max-h-[calc(100vh-80px)] w-56 overflow-y-auto py-1"
          style={{ left: pageMenu.x, top: pageMenu.y }}
          role="menu"
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.preventDefault()}
        >
          <p className="notion-menu-label">编辑</p>
          {([
            ["find", "查找 / 替换", "⌘F"],
            ["undo", "撤销", "⌘Z"],
            ["redo", "重做", "⇧⌘Z"],
            ["cut", "剪切", "⌘X"],
            ["copy", "复制", "⌘C"],
            ["paste", "粘贴", "⌘V"],
            ["selectAll", "全选", "⌘A"],
          ] as const).map(([cmd, label, shortcut]) => (
            <button
              key={cmd}
              className="notion-menu-item flex items-center justify-between gap-3"
              onClick={() => void runEditCommand(cmd)}
            >
              <span>{label}</span>
              <span className="text-[11px] opacity-45">{shortcut}</span>
            </button>
          ))}
          <div className="my-1 border-t border-[var(--border)]" />
          <p className="notion-menu-label">查看方式</p>
          <button className="notion-menu-item" onClick={() => { activateView("continuous"); setPageMenu(null); }}>连续阅读 {notionOn ? "✓" : ""}</button>
          {showCodeMode && <button className="notion-menu-item" onClick={() => { activateView("code"); setPageMenu(null); }}>代码 {!notionOn && !previewOn && !readMode && !compareOn ? "✓" : ""}</button>}
          <button className="notion-menu-item" onClick={() => { activateView("preview"); setPageMenu(null); }}>渲染编辑 {previewOn ? "✓" : ""}</button>
          <button className="notion-menu-item" onClick={() => { activateView("paged"); setPageMenu(null); }}>分页阅读 {readMode ? "✓" : ""}</button>
          {isNoteRel(active) && <button className="notion-menu-item" onClick={() => { activateView("compare"); setPageMenu(null); }}>翻牌对照 {compareOn ? "✓" : ""}</button>}
          <div className="my-1 border-t border-[var(--border)]" />
          <button className="notion-menu-item" onClick={() => { toggleOutline(); setPageMenu(null); }}>页面大纲</button>
          <button className="notion-menu-item" onClick={() => { setPageMenu(null); setAnnOpen(true); }}>批注与讨论…</button>
          <button
            className="notion-menu-item"
            onClick={() => {
              setPageMenu(null);
              window.dispatchEvent(new CustomEvent("rf-verify-references", {
                detail: {
                  root: project.root,
                  rel: active,
                  references: extractReferences(contentRef.current).entries.map((e) => e.text),
                },
              }));
            }}
          >
            核验参考文献…
          </button>
          {onOpenHistory && <button className="notion-menu-item" onClick={() => { setPageMenu(null); onOpenHistory(active); }}>历史版本…</button>}
          {!isMediaTab && <button className="notion-menu-item" onClick={() => { setPageMenu(null); void runEnvRefine(); }}>AI 环境识别</button>}
          {activeTab && isReadOnlyRel(activeTab.rel) && <button className="notion-menu-item" onClick={() => { setFusionOn((value) => !value); setPageMenu(null); }}>{fusionActive ? "关闭融合视图" : "融合视图"}</button>}
          <div className="my-1 border-t border-[var(--border)]" />
          <button className="notion-menu-item" onClick={() => {
            setPageMenu(null);
            const name = window.prompt("页面文件名", active.split("/").pop() ?? active);
            if (!name?.trim() || name.trim() === active.split("/").pop()) return;
            const parent = active.includes("/") ? active.slice(0, active.lastIndexOf("/") + 1) : "";
            void projRename(project.root, active, name.trim()).then(() => { onChanged(); onOpenFile?.(`${parent}${name.trim()}`); onInfo?.("页面已重命名"); }).catch((error) => onError(`重命名失败：${String(error)}`));
          }}>重命名…</button>
          <button className="notion-menu-item" onClick={() => {
            setPageMenu(null);
            void projDuplicate(project.root, active).then((rel) => { onChanged(); onOpenFile?.(rel); onInfo?.(`已创建副本：${rel}`); }).catch((error) => onError(`复制失败：${String(error)}`));
          }}>创建副本</button>
          <button className="notion-menu-item" onClick={() => { setPageMenu(null); void navigator.clipboard.writeText(`${project.root}/${active}`).then(() => onInfo?.("已复制页面路径")).catch((error) => onError(String(error))); }}>复制页面路径</button>
          <div className="my-1 border-t border-[var(--border)]" />
          <button className="notion-menu-item notion-menu-danger" onClick={() => {
            setPageMenu(null);
            if (!window.confirm(`确定删除「${active}」吗？此操作会删除磁盘文件。`)) return;
            void projRemove(project.root, active).then(() => { onChanged(); closeTab(active); onInfo?.("页面已删除"); }).catch((error) => onError(`删除失败：${String(error)}`));
          }}>删除页面…</button>
        </div>
      )}
      {codeNote && createPortal(
        <div
          className="quick-note-overlay"
          style={{ zIndex: 1400 }}
          onMouseDown={(event) => { if (event.target === event.currentTarget) closeCodeNote(); }}
        >
          <div
            className="quick-note-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="code-note-title"
            style={{ width: "min(560px, calc(100vw - 32px))" }}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.stopPropagation(); closeCodeNote(); }
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void saveCodeNote(); }
            }}
          >
            <header className="quick-note-head" style={{ gridTemplateColumns: "minmax(0, 1fr) auto" }}>
              <h2 id="code-note-title" style={{ justifySelf: "start" }}>加笔记</h2>
              <button type="button" className="icon-button quick-note-close" onClick={closeCodeNote} aria-label="关闭评注" title="关闭">
                <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
                  <path d="m5 5 10 10M15 5 5 15" />
                </svg>
              </button>
            </header>
            <div className="quick-note-body" style={{ paddingTop: 0 }}>
              <div
                aria-label="所选引文"
                style={{
                  maxHeight: 120,
                  overflowY: "auto",
                  borderLeft: "3px solid var(--accent)",
                  borderRadius: 6,
                  padding: "8px 10px",
                  background: "var(--rf-color-surface-soft)",
                  color: "var(--ink-secondary)",
                  fontSize: 12,
                  lineHeight: 1.7,
                  whiteSpace: "pre-wrap",
                }}
              >
                {codeNote.snap.quote}
              </div>
              <textarea
                className="quick-note-text"
                style={{ minHeight: 140, flex: "none" }}
                autoFocus
                aria-label="选区评注"
                placeholder="写下这一段的理解、疑问或推导线索…"
                value={codeNote.text}
                disabled={codeNoteBusy}
                onChange={(event) => setCodeNote({ ...codeNote, text: event.target.value })}
              />
              <p className="quick-note-hint">按 ⌘↵ 保存 · Esc 取消</p>
            </div>
            <div className="quick-note-footer">
              <button type="button" className="btn-ghost" onClick={closeCodeNote} disabled={codeNoteBusy}>取消</button>
              <button type="button" className="btn-primary" onClick={() => void saveCodeNote()} disabled={codeNoteBusy || !codeNote.text.trim()}>
                {codeNoteBusy ? "保存中…" : "保存到笔记"}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
      {codeSel && (
        <SelectionToolbar
          sel={codeSel}
          onHighlight={handleCodeHighlight}
          onAddNote={handleCodeAddNote}
          onAskAi={handleCodeAskAi}
          onViewOriginal={handleCodeViewOriginal}
          onClose={() => setCodeSel(null)}
        />
      )}
      {renderedSel && (
        <SelectionToolbar
          sel={renderedSel}
          onHighlight={handleRenderedHighlight}
          onAddNote={handleRenderedAddNote}
          onAskAi={handleRenderedAskAi}
          onClose={() => setRenderedSel(null)}
        />
      )}
      <HighlightContextMenu
        root={project.root}
        rel={active}
        containers={() => [
          paneRef.current?.querySelector<HTMLElement>(".notion-page-body") ?? null,
          previewBodyRef.current,
        ]}
        overlayRoot={() => {
          if (notionOnRef.current) {
            return paneRef.current?.querySelector<HTMLElement>(".notion-page-body") ?? null;
          }
          return previewOnRef.current ? previewBodyRef.current : null;
        }}
        onInfo={onInfo}
      />
      {annOpen && (
        <AnnotationPanel
          root={project.root}
          rel={active}
          liveCheck={annotationLiveCheck}
          onClose={() => setAnnOpen(false)}
          onChanged={onChanged}
          onInfo={onInfo}
          onError={onError}
        />
      )}
    </div>
  );
}
