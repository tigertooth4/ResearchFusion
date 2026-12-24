// 论文阅读模式（resomark 风格分页排版）
// 纯阅读视图：非 contentEditable；分页卡片 + 交叉引用悬浮卡 + 区块/章节/代码折叠 + 大纲导航。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { hydrateImages } from "../lib/markdownRender";
import { addHighlight, applyHighlights, loadHighlights } from "../lib/fusion";
import { citeKeyOfRel } from "../lib/citeKey";
import FrontMatterEditor from "./FrontMatterEditor";
import { postProcessPaper, renderPaper, refTypeLabel, type PaperDoc, type PaperSymbols } from "../lib/paper";
import { noteCards, noteCompareAssets, paragraphNoteAdd, pdfDataUrl, refCandidates, type NoteCard } from "../lib/bridge";
import type { ZoteroItem } from "../lib/types";
import { PdfPageBack } from "./FlipCompare";
import SelectionToolbar, { type SelectionInfo } from "./SelectionToolbar";
import NoteDrawer from "./NoteDrawer";
import OriginalPageLightbox from "./OriginalPageLightbox";

// —— v0.10.97 标签页浏览位置记忆（会话内）：切标签页后回到上次浏览位置 ——
// key = 项目根 + 文档相对路径；value = 滚动位置占全文高度的比例。
// 用比例而非绝对 scrollTop：内容高度会因缩放/重排变化，比例更稳。
const scrollPosMem = new Map<string, number>();

// —— v0.10.68 @文献声明行悬停详情：项目文献候选（slug → 标题/路径），按 root 缓存 ——
let mentionCacheRoot = "";
let mentionCacheMap: Map<string, { title: string; rel: string }> | null = null;
let mentionCacheLoading: Promise<void> | null = null;
function ensureMentionMap(root: string, onReady: (m: Map<string, { title: string; rel: string }>) => void): void {
  if (mentionCacheRoot === root && mentionCacheMap) {
    onReady(mentionCacheMap);
    return;
  }
  mentionCacheLoading ??= refCandidates(root)
    .then((list) => {
      mentionCacheMap = new Map(list.map((c) => [c.slug, { title: c.title, rel: c.rel }]));
      mentionCacheRoot = root;
      onReady(mentionCacheMap);
    })
    .catch(() => {
      mentionCacheMap = new Map();
    })
    .finally(() => {
      mentionCacheLoading = null;
    });
}

/** v0.11.57：拉取文献入库后让引用表缓存失效——新拉的 @slug 下一次悬停即可解析出条目详情 */
export function invalidateMentionCache(): void {
  mentionCacheRoot = "";
  mentionCacheMap = null;
}

/** 浮窗 HTML 转义（条目元数据来自 Zotero，防注入破版面） */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** v0.11.57：Zotero 命中浮窗正文：条目信息 + 「拉取到项目」按钮 */
function zotHitCardHtml(it: ZoteroItem): string {
  const who = it.creators.split(";").slice(0, 3).join(";").trim();
  const meta = [who, it.year, it.itemType].filter(Boolean).join(" · ");
  const noPdf = !it.pdfKey && !it.pdfName
    ? `<div style="opacity:.65;font-size:12px;margin-top:4px">⚠ 该条目没有 PDF 附件（将只建文献目录）</div>`
    : "";
  return (
    `<div class="pc-cite"><b>${esc(it.title)}</b>` +
    (meta ? `<div style="opacity:.65;font-size:12px;margin-top:4px">${esc(meta)}</div>` : "") +
    noPdf +
    `<div style="margin-top:8px"><button type="button" class="pc-pull-btn">⤓ 拉取到项目</button></div></div>`
  );
}
import { renderMdHtml } from "../lib/markdownRender";

interface Props {
  md: string;
  root: string; // 项目根（图片注水用）
  rel: string; // 当前 md 项目相对路径
  /** 重建分页锚点（EditorPane 注入：调 Rust 命令并把新文本灌回编辑器） */
  onRebuildPages?: () => void;
  /** 用同目录引擎 JSON 补全 front matter（缺 authors/arxiv 的旧转存稿；EditorPane 注入） */
  onCompleteFm?: () => void;
  /** 正文字号基准（px，来自设置；阅读页内 A−/A＋ 在此基础上微调） */
  fontSize?: number;
  /** v0.10.43：应用是否深色外观——阅读模式跟随主题（深色→夜间纸面），手动点 纸/护/夜 后不再跟随 */
  appDark?: boolean;
  /** Notion 属性区编辑后写回当前 Markdown（仍由 EditorPane 的保存链落盘）。 */
  onChange?: (markdown: string) => void;
  /** v0.10.55：被引卡片点击 → 打开手写笔记（EditorPane 注入 onOpenFile） */
  onOpenNote?: (rel: string) => void;
  /** v0.11.57：悬停未解析 @slug → 按引用名查 Zotero（本地优先、回退 Web API），命中给「拉取到项目」按钮 */
  lookupCite?: (slug: string) => Promise<ZoteroItem | null>;
  /** v0.11.57：浮窗「拉取到项目」→ 按数据源导入（EditorPane 注入，负责刷目录树与提示）；返回入库文献 md 路径 */
  pullCiteItem?: (slug: string, item: ZoteroItem) => Promise<string | null>;
  /** v0.12.40：项目文件树刷新计数——note 里的链接更新后同步刷新并排气泡 */
  refreshTree?: number;
}

// —— v0.10.55 被引卡片栏：把笔记锚点标注到 DOM 并计算右側卡片位置 ——
/** 给 节/定理/公式 锚点打 data-ref-anchor（页锚用现成的 data-page-no） */
function annotateRefAnchors(scroller: HTMLElement) {
  for (const h of Array.from(scroller.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"))) {
    if (h.dataset.refAnchor) continue;
    const m = h.textContent?.trim().match(/^(\d+(?:\.\d+)*)\s*[.、]?\s+\S/);
    if (m) h.dataset.refAnchor = `sec:${m[1]}`;
  }
  for (const b of Array.from(scroller.querySelectorAll<HTMLElement>(".pb-block"))) {
    if (b.dataset.refAnchor) continue;
    const t = b.querySelector(".pb-block-title")?.textContent ?? "";
    const m = t.match(/^(?:定理|引理|命题|推论|定义|结论|Theorem|Lemma|Proposition|Corollary|Definition|Claim|Fact)\s*(\d+(?:\.\d+)*)/i);
    if (m) b.dataset.refAnchor = `thm:${m[1]}`;
  }
  for (const p of Array.from(scroller.querySelectorAll<HTMLElement>(".paper-page-body > p, .paper-page-body > div"))) {
    if (p.dataset.refAnchor) continue;
    const t = p.textContent?.trimEnd() ?? "";
    const m = t.match(/\((\d{1,3}(?:\.\d{1,3})?)\)\s*$/);
    if (m && (p.querySelector(".eqno") || p.querySelector(".katex-display"))) {
      p.dataset.refAnchor = `eq:${m[1]}`;
    }
  }
}

/** 元素相对滚动容器的累计 offsetTop（CSS zoom 下 offsetTop 是布局值，天然同步缩放） */
function offsetTopIn(el: HTMLElement, scroller: HTMLElement): number {
  let top = 0;
  let cur: HTMLElement | null = el;
  while (cur && cur !== scroller) {
    top += cur.offsetTop;
    cur = cur.offsetParent as HTMLElement | null;
  }
  return top;
}

/** v0.13.0 Phase 1：选区起点所在的最近语义锚点（页内最近的前置 data-ref-anchor，否则 page:N）。 */
function nearestAnchorForRange(
  scroller: HTMLElement,
  startEl: Element,
  startNode: Node,
): { anchor: string; pageNo?: number } | null {
  const page = startEl.closest<HTMLElement>(".paper-page");
  const scope: Element = page ?? scroller;
  let anchor: string | null = null;
  for (const el of Array.from(scope.querySelectorAll<HTMLElement>("[data-ref-anchor]"))) {
    if (el.contains(startNode) || (el.compareDocumentPosition(startNode) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      anchor = el.dataset.refAnchor ?? anchor;
    }
  }
  const pn = page?.dataset.pageNo ? parseInt(page.dataset.pageNo, 10) : undefined;
  if (!anchor && pn) anchor = `page:${pn}`;
  if (!anchor) return null;
  return { anchor, pageNo: Number.isFinite(pn) ? pn : undefined };
}

/** 当前块 ±2 个兄弟块的纯文本（选中正文所在页）。 */
function selectionContextFromDom(startEl: Element): string {
  const pageBody = startEl.closest<HTMLElement>(".paper-page-body");
  if (!pageBody) return "";
  const blockEl = startEl.closest<HTMLElement>(
    "p, li, .pb-block, .katex-display, blockquote, h1, h2, h3, h4, h5, h6, table, pre",
  );
  const top = blockEl?.closest<HTMLElement>(".paper-page-body > *") ?? blockEl;
  const blocks = Array.from(pageBody.children).filter((el) => (el.textContent ?? "").trim().length > 0);
  const idx = top ? blocks.indexOf(top) : -1;
  const lo = idx >= 0 ? Math.max(0, idx - 2) : 0;
  const hi = idx >= 0 ? Math.min(blocks.length, idx + 3) : Math.min(blocks.length, 5);
  return blocks
    .slice(lo, hi)
    .map((el) => (el.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n")
    .slice(0, 6000);
}

type Theme = "paper" | "sepia" | "night";

const FOLD_KEY = (rel: string) => `rh.paper.fold.${rel}`;
// v0.10.45 阅读模式页面缩放（整页等比，字号数值不变）——全局偏好，所有文档共享
const ZOOM_KEY = "rh.paper.zoom";

function loadZoom(): number {
  try {
    const v = parseFloat(localStorage.getItem(ZOOM_KEY) ?? "");
    return v >= 0.5 && v <= 3 ? v : 1;
  } catch {
    return 1;
  }
}

function loadFoldSet(rel: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FOLD_KEY(rel)) ?? "[]"));
  } catch {
    return new Set();
  }
}

/** 稳定的折叠键：区块用 id；章节用标题文本+同级序号；代码块用页码+页内序号 */
function foldKeyOf(el: Element): string {
  if (el.classList.contains("pb-block")) return `blk:${el.id}`;
  if (el.classList.contains("fold-sec")) {
    const h = el.firstElementChild;
    const txt = h?.textContent?.trim().slice(0, 40) ?? "?";
    const lvl = el.getAttribute("data-lvl") ?? "0";
    let idx = 0;
    let sib = el.previousElementSibling;
    while (sib) {
      if (sib.classList?.contains("fold-sec") && sib.getAttribute("data-lvl") === lvl) idx++;
      sib = sib.previousElementSibling;
    }
    return `sec:${lvl}:${idx}:${txt}`;
  }
  if (el.classList.contains("fold-code")) {
    const page = el.closest("[data-page-no]")?.getAttribute("data-page-no") ?? "?";
    let idx = 0;
    let sib = el.previousElementSibling;
    while (sib) {
      if (sib.classList?.contains("fold-code")) idx++;
      sib = sib.previousElementSibling;
    }
    return `code:${page}:${idx}`;
  }
  return "";
}

export default function PaperReader({ md, root, rel, onRebuildPages, onCompleteFm, fontSize, appDark, onChange, onOpenNote, lookupCite, pullCiteItem, refreshTree }: Props) {
  const doc: PaperDoc = useMemo(() => renderPaper(md), [md]);
  /** v0.12.40：手动的「刷新」只重新读取 note 气泡，不重排/重读论文正文。 */
  const [noteReload, setNoteReload] = useState(0);
  /** v0.13.0 Phase 1：正文选区浮动工具条（选区视口坐标快照）。 */
  const [selToolbar, setSelToolbar] = useState<SelectionInfo | null>(null);
  /** v0.13.0 Phase 1（2.2）：右侧笔记抽屉（待回答 / 待审提案 / 锚点漂移 / 全部）。 */
  const [noteDrawerOpen, setNoteDrawerOpen] = useState(false);
  /** v0.13.1 Phase 2（2.3）：PDF 原页灯箱；page 为 PDF 页，quote 用于匹配版面框。 */
  const [originalPage, setOriginalPage] = useState<{ page: number; quote?: string } | null>(null);
  useEffect(() => {
    setNoteDrawerOpen(false);
    setOriginalPage(null);
  }, [root, rel]);
  const [symbols, setSymbols] = useState<PaperSymbols>(doc.symbols);
  // v0.10.68：@slug 悬停详情查找表（项目文献候选；root 变化时刷新）
  const [mentionMap, setMentionMap] = useState<Map<string, { title: string; rel: string }>>(mentionCacheMap ?? new Map());
  useEffect(() => {
    if (mentionCacheRoot === root && mentionCacheMap) {
      setMentionMap(mentionCacheMap);
      return;
    }
    ensureMentionMap(root, setMentionMap);
  }, [root]);
  // v0.10.43：阅读模式跟随应用深浅主题（用户决策：markdown 区域都跟随主题）——
  // 深色→夜间纸面，浅色→纸白；手动点过 纸/护/夜 则以手动为准
  const [theme, setTheme] = useState<Theme>(appDark ? "night" : "paper");
  const themeManualRef = useRef(false);
  useEffect(() => {
    if (themeManualRef.current) return;
    setTheme(appDark ? "night" : "paper");
  }, [appDark]);
  const [fontScale, setFontScale] = useState(1);
  // v0.10.45 页面缩放（用户决策：字体等比例缩放、字号不变——用 CSS zoom 整体重排放大，
  // 与 A−/A＋ 的字号微调是两个独立维度；⌘/Ctrl+滚轮亦可）
  const [pageZoom, setPageZoom] = useState(loadZoom);
  const pageZoomRef = useRef(pageZoom);
  pageZoomRef.current = pageZoom;
  const applyZoom = useCallback((z: number) => {
    const c = Math.max(0.5, Math.min(3, z));
    setPageZoom(c);
    try {
      localStorage.setItem(ZOOM_KEY, String(c));
    } catch {
      /* 隐私模式下写失败无碍 */
    }
  }, []);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [pageInput, setPageInput] = useState("");
  // v0.11.34：全折/全展合并为单个切换按钮（图标形状随当前态切换）；换文档时复位
  const [allFolded, setAllFolded] = useState(false);
  useEffect(() => setAllFolded(false), [rel]);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // v0.11.80：分页卡片逐页翻面。PDF 延迟到第一次翻面才加载；页面状态按 PDF 页码独立保存。
  const [flippedPages, setFlippedPages] = useState<Set<number>>(new Set());
  const [pdfRel, setPdfRel] = useState<string | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfError, setPdfError] = useState(false);
  const [assetError, setAssetError] = useState(false);
  useEffect(() => {
    let dead = false;
    setFlippedPages(new Set());
    setPdfRel(null);
    setPdfDoc(null);
    setPdfError(false);
    setAssetError(false);
    void noteCompareAssets(root, rel)
      .then((assets) => { if (!dead) setPdfRel(assets.pdf); })
      .catch(() => { if (!dead) setAssetError(true); });
    return () => { dead = true; };
  }, [root, rel, md]);
  const pdfNeeded = flippedPages.size > 0;
  useEffect(() => {
    if (!pdfNeeded || !pdfRel) return;
    let dead = false;
    let loaded: PDFDocumentProxy | null = null;
    setPdfError(false);
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const dataUrl = await pdfDataUrl(root, pdfRel);
        const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        loaded = await pdfjs.getDocument({ data: bytes }).promise;
        if (dead) void loaded.destroy();
        else setPdfDoc(loaded);
      } catch {
        if (!dead) setPdfError(true);
      }
    })();
    return () => {
      dead = true;
      setPdfDoc(null);
      void loaded?.destroy();
    };
  }, [root, pdfRel, pdfNeeded]);
  const togglePageFlip = useCallback((pageNo: number) => {
    setFlippedPages((prev) => {
      const next = new Set(prev);
      if (next.has(pageNo)) next.delete(pageNo);
      else next.add(pageNo);
      return next;
    });
  }, []);

  // v0.10.64：缩放滚动锚点（视口中心比例制）——CSS zoom 重排后 scrollTop 原值对应的
  // 内容点会漂移（用户实测 PDF 缩放画面向上收缩，阅读模式同病）；zoom 落定后按比例还原
  const zoomAnchorRef = useRef<{ ratio: number; off: number } | null>(null);
  useEffect(() => {
    const a = zoomAnchorRef.current;
    zoomAnchorRef.current = null;
    if (!a) return;
    const el = scrollerRef.current;
    if (!el) return;
    // 等 React 把新 zoom 写到 .paper-scroll 并完成布局后再还原
    requestAnimationFrame(() => {
      if (el.scrollHeight > 0) el.scrollTop = a.ratio * el.scrollHeight - a.off;
    });
  }, [pageZoom]);

  // v0.10.97 标签页切换记住浏览位置：滚动时（rAF 节流）与卸载时把比例记入
  // 会话内缓存；挂载（或换文档）后恢复。比例制——缩放/重排改变总高也不丢位置。
  const memKey = `${root}::${rel}`;
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let raf = 0;
    const save = () => {
      if (el.scrollHeight > 0) scrollPosMem.set(memKey, el.scrollTop / el.scrollHeight);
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
  }, [memKey]);
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const saved = scrollPosMem.get(memKey);
    if (saved == null) return;
    // 等 React 完成渲染 + 图片注水布局后恢复
    let t2 = 0;
    const t1 = requestAnimationFrame(() => {
      t2 = requestAnimationFrame(() => {
        if (el.scrollHeight > 0) el.scrollTop = saved * el.scrollHeight;
      });
    });
    return () => {
      cancelAnimationFrame(t1);
      if (t2) cancelAnimationFrame(t2);
    };
  }, [memKey]);

  // v0.10.97 触控板捏合（WebKit GestureEvent）：scale 与手指张开幅度线性对应，
  // 比 wheel delta 幂曲线灵敏得多（用户实测张开很大页面几乎不变）。手势事件与
  // ctrlKey wheel 在 Chromium 会双通道并发——手势期间及结束后短窗口内屏蔽 wheel 缩放。
  const pinchRef = useRef<{ startZoom: number } | null>(null);
  const pinchSuppressUntilRef = useRef(0);
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    type GE = Event & { scale?: number };
    const onStart = (e: Event) => {
      e.preventDefault();
      pinchRef.current = { startZoom: pageZoomRef.current };
      pinchSuppressUntilRef.current = Date.now() + 600;
      if (el.scrollHeight > 0) {
        zoomAnchorRef.current = {
          ratio: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
          off: el.clientHeight / 2,
        };
      }
    };
    const onChange = (e: Event) => {
      const p = pinchRef.current;
      if (!p) return;
      e.preventDefault();
      pinchSuppressUntilRef.current = Date.now() + 600;
      const scale = (e as GE).scale ?? 1;
      // 手势进行中每个 tick 都重设锚点（zoom 落定 effect 会消费并清零，须持续补）
      if (el.scrollHeight > 0) {
        zoomAnchorRef.current = {
          ratio: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
          off: el.clientHeight / 2,
        };
      }
      applyZoom(p.startZoom * scale);
    };
    const onEnd = (e: Event) => {
      e.preventDefault();
      pinchRef.current = null;
      pinchSuppressUntilRef.current = Date.now() + 600;
    };
    el.addEventListener("gesturestart", onStart);
    el.addEventListener("gesturechange", onChange);
    el.addEventListener("gestureend", onEnd);
    return () => {
      el.removeEventListener("gesturestart", onStart);
      el.removeEventListener("gesturechange", onChange);
      el.removeEventListener("gestureend", onEnd);
    };
  }, [applyZoom]);

  // v0.10.45 ⌘/Ctrl + 滚轮页面缩放（与 PDF 查看器交互一致；无修饰键的滚轮仍是滚动）
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.metaKey && !e.ctrlKey) return;
      // v0.10.97：捏合手势（GestureEvent 通道）进行中/刚结束时，Chromium 同时会吐
      // ctrlKey wheel 事件——双通道叠加会让缩放忽快忽慢，这里按时间窗屏蔽
      if (Date.now() < pinchSuppressUntilRef.current) return;
      e.preventDefault();
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      // 锚点记视口中心（layout px 单位，与 scrollHeight 同口径；rect 是视觉值，勿混用）
      if (el.scrollHeight > 0) {
        zoomAnchorRef.current = {
          ratio: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
          off: el.clientHeight / 2,
        };
      }
      applyZoom(pageZoomRef.current * Math.pow(1.15, -d / 200));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoom]);
  const [card, setCard] = useState<{ x: number; y: number; html: string; title: string } | null>(null);
  const foldRelRef = useRef(rel);
  foldRelRef.current = rel;

  // —— DOM 后处理 + 图片注水 + 折叠状态恢复 ——
  // v0.10.42：按 doc 实例去重而不是按 DOM 的 dataset.pp——md 异步到达 / pdf_refine
  // 改写后 doc 变了，但外层 page div 被 React 复用（只换 innerHTML），dataset.pp 仍在，
  // 旧守卫会跳过 postProcessPaper，symbols 停留在初次（常为空的）快照上，悬停浮窗失效；
  // 切源码再切回之所以「修好」，正是因为重挂载走了完整流程。
  const processedDocRef = useRef<PaperDoc | null>(null);

  // —— v0.10.55 被引卡片栏 ——
  const [noteCardList, setNoteCardList] = useState<NoteCard[]>([]);
  /** 右側轨道分组：anchorKey（kind:value 或 page:N）→ 卡片与纵向位置 */
  const [railGroups, setRailGroups] = useState<{ anchorKey: string; top: number; cards: NoteCard[] }[]>([]);
  /** 窗口窄放不下轨道时：全部卡片改在文首横排 */
  const [railNarrow, setRailNarrow] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);

  // —— v0.12.29 并排联动视图：左论文 / 右笔记气泡，滚动联动 + 锚点连线 ——
  const [splitOn, setSplitOn] = useState(false);
  const [activeGroup, setActiveGroup] = useState(0);
  const [hoverGroup, setHoverGroup] = useState<number | null>(null);
  const [splitLink, setSplitLink] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const splitWrapRef = useRef<HTMLDivElement>(null);
  const splitListRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setActiveGroup(0);
    setHoverGroup(null);
  }, [rel]);

  // 拉取哪些手写笔记引用了本文档（refs 行扫描，轻量）
  useEffect(() => {
    let dead = false;
    noteCards(root, rel)
      .then((list) => {
        if (!dead) setNoteCardList(list);
      })
      .catch(() => {
        if (!dead) setNoteCardList([]);
      });
    return () => {
      dead = true;
    };
  }, [root, rel, doc, refreshTree, noteReload]);

  // v0.12.40：从别的 app / 笔记窗口回到本窗口时，再读一次 note 链接（外部编辑也可自动刷新）。
  useEffect(() => {
    const onFocus = () => setNoteReload((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // 渲染后：标注锚点 + 计算轨道位置（窗口宽度变化会重排，需重算）
  const layoutCards = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    annotateRefAnchors(scroller);
    // v0.12.41：判断可用宽度要看阅读区，而不是 paper-scroll 自己——非并排且带轨道时
    // paper-scroll 会被收窄到 1082px 参与「正文+轨道整体居中」，不能再拿它来决定是否收轨道。
    // 同时扣掉展开的大纲抽屉（220px），避免窄可用宽度下轨道和正文重叠。
    const wrap = splitWrapRef.current;
    const outlineW = wrap?.querySelector<HTMLElement>(".paper-outline")?.offsetWidth ?? 0;
    setRailNarrow((wrap?.clientWidth ?? scroller.clientWidth) - outlineW < 1100);
    const groups = new Map<string, NoteCard[]>();
    for (const c of noteCardList) {
      if (!c.anchor) continue; // 文件级引用走文首横排
      const key = c.anchor;
      const arr = groups.get(key) ?? [];
      arr.push(c);
      groups.set(key, arr);
    }
    const layout: { anchorKey: string; top: number; cards: NoteCard[] }[] = [];
    for (const [anchorKey, cards] of groups) {
      let el: HTMLElement | null = null;
      if (anchorKey.startsWith("page:")) {
        el = scroller.querySelector<HTMLElement>(`.paper-page[data-page-no="${anchorKey.slice(5)}"]`);
      } else {
        el = scroller.querySelector<HTMLElement>(`[data-ref-anchor="${anchorKey}"]`)
          // v0.11.72：笔记 @slug#thm:main 引到论文围栏标签块时，锚点打在 data-block-label 上
          ?? scroller.querySelector<HTMLElement>(`[data-block-label="${anchorKey}"]`);
      }
      if (el) layout.push({ anchorKey, top: offsetTopIn(el, scroller), cards });
    }
    layout.sort((a, b) => a.top - b.top);
    setRailGroups(layout);
  }, [noteCardList, outlineOpen]);

  useEffect(() => {
    if (!noteCardList.length) {
      setRailGroups([]);
      return;
    }
    layoutCards();
    // 重排（窗口/侧栏宽度变化）后位置重算
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (t) clearTimeout(t);
      t = setTimeout(layoutCards, 150);
    });
    ro.observe(scroller);
    return () => {
      ro.disconnect();
      if (t) clearTimeout(t);
    };
  }, [noteCardList, doc, layoutCards]);

  // 卡片防重叠：按文档顺序逐组下推（直接改 style.top，纯视觉不触发渲染）
  useEffect(() => {
    const rail = railRef.current;
    if (!rail || railNarrow) return;
    const raf = requestAnimationFrame(() => {
      let prevBottom = 0;
      for (const g of Array.from(rail.children) as HTMLElement[]) {
        const top = parseFloat(g.style.top || "0");
        const pushed = Math.max(top, prevBottom + 8);
        if (pushed !== top) g.style.top = `${pushed}px`;
        prevBottom = pushed + g.offsetHeight;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [railGroups, railNarrow, pageZoom]);

  // —— v0.12.29 并排联动 ——
  /** 锚点元素定位（页锚 → 页容器；其余锚点 → data-ref-anchor / 围栏标签） */
  const anchorElOf = useCallback((anchorKey: string): HTMLElement | null => {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    if (anchorKey.startsWith("page:")) {
      return scroller.querySelector<HTMLElement>(`.paper-page[data-page-no="${anchorKey.slice(5)}"]`);
    }
    return (
      scroller.querySelector<HTMLElement>(`[data-ref-anchor="${anchorKey}"]`) ??
      scroller.querySelector<HTMLElement>(`[data-block-label="${anchorKey}"]`)
    );
  }, []);

  const jumpToAnchor = useCallback(
    (key: string) => {
      anchorElOf(key)?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [anchorElOf],
  );

  /** 笔记抽屉跳转：原文滚动居中，约 200ms 后两次闪烁高亮。翻面页先翻回正文。 */
  const jumpAndFlash = useCallback(
    (key: string) => {
      const el = anchorElOf(key);
      if (!el) return;
      const pageEl = el.closest<HTMLElement>(".paper-page[data-page-no]");
      const pn = pageEl ? parseInt(pageEl.dataset.pageNo ?? "", 10) : NaN;
      if (Number.isFinite(pn) && flippedPages.has(pn)) togglePageFlip(pn);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          window.setTimeout(() => {
            el.classList.remove("flash-target-twice");
            // 读一次布局，连续两次点击也能重新启动双闪动画。
            void el.offsetWidth;
            el.classList.add("flash-target-twice");
            window.setTimeout(() => el.classList.remove("flash-target-twice"), 1900);
          }, 200);
        });
      });
    },
    [anchorElOf, flippedPages, togglePageFlip],
  );

  useEffect(() => {
    if (!noteDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNoteDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [noteDrawerOpen]);

  // —— v0.13.0 Phase 1（2.1）：正文选区快照 → 选区工具条 ——
  const readSelection = useCallback(() => {
    const scroller = scrollerRef.current;
    const s = window.getSelection();
    if (!scroller || !s || s.rangeCount === 0 || s.isCollapsed) {
      setSelToolbar(null);
      return;
    }
    const range = s.getRangeAt(0);
    const quote = range
      .toString()
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (quote.length < 2 || !scroller.contains(range.commonAncestorContainer)) {
      setSelToolbar(null);
      return;
    }
    const sc = range.startContainer;
    const startEl = (sc.nodeType === Node.ELEMENT_NODE ? sc : sc.parentElement) as Element | null;
    if (
      !startEl ||
      !startEl.closest(".paper-page-body") ||
      startEl.closest("button, input, textarea, select, .paper-page-foot, .paper-flip-back, .note-card-rail, .note-split")
    ) {
      setSelToolbar(null);
      return;
    }
    const got = nearestAnchorForRange(scroller, startEl, sc);
    if (!got) {
      setSelToolbar(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setSelToolbar(null);
      return;
    }
    const cite = citeKeyOfRel(rel);
    const slug = cite ? cite.replace(/^@/, "") : (rel.split("/").pop() ?? "doc").replace(/\.md$/i, "");
    setSelToolbar({
      quote,
      slug,
      anchor: got.anchor,
      context: selectionContextFromDom(startEl),
      x: rect.left + rect.width / 2,
      top: rect.top,
      bottom: rect.bottom,
      pageNo: got.pageNo,
    });
  }, [rel]);

  const handleSelectionMouseUp = useCallback(() => {
    // 等 WebKit 把选区落定后再读（mouseup 时 selection 有时尚未更新）
    window.setTimeout(readSelection, 0);
  }, [readSelection]);

  useEffect(() => {
    setSelToolbar(null);
  }, [doc, rel, root]);

  useEffect(() => {
    const sc = scrollerRef.current;
    if (!sc) return;
    // 滚动/缩放后旧矩形不再可信；工具条关闭，选区本身保留。
    const close = () => setSelToolbar(null);
    sc.addEventListener("scroll", close, { passive: true });
    window.addEventListener("resize", close);
    return () => {
      sc.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
    };
  }, [doc]);

  const handleSelHighlight = async (): Promise<boolean> => {
    const snap = selToolbar;
    if (!snap) return false;
    const added = await addHighlight(root, rel, snap.quote);
    if (added) {
      // 只染色这一条新引文；已有 mark 不重复包裹。
      for (const el of pageRefs.current) {
        if (el) applyHighlights(el, [{ quote: snap.quote, color: "#ffd400", type: "高亮", ok: true }]);
      }
    }
    return true;
  };

  const handleSelAddNote = async (): Promise<boolean> => {
    const snap = selToolbar;
    if (!snap) return false;
    const comment = window.prompt("评注（直接追加到当前论文的阅读笔记；可留空取消）", "");
    if (comment === null || !comment.trim()) return false;
    const existing = noteCardList.find((c) => c.entry !== "fusion")?.note_rel;
    await paragraphNoteAdd(root, rel, snap.anchor, snap.quote, comment.trim(), existing);
    setNoteReload((n) => n + 1);
    return true;
  };

  const handleSelAskAi = () => {
    const snap = selToolbar;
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

  const handleSelViewOriginal = () => {
    const snap = selToolbar;
    if (!snap) return;
    const pn =
      snap.pageNo ??
      (snap.anchor.startsWith("page:") ? parseInt(snap.anchor.slice(5), 10) : undefined);
    if (pn && Number.isFinite(pn)) {
      setSelToolbar(null);
      setNoteDrawerOpen(false);
      setOriginalPage({ page: pn, quote: snap.quote });
      return;
    }
    anchorElOf(snap.anchor)?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (pn && Number.isFinite(pn) && !flippedPages.has(pn)) togglePageFlip(pn);
  };

  /** 工具栏「原页」：读取当前视口里的页面，打开该页 PDF 原稿（无选区 quote 时只显示整页）。 */
  const openCurrentPageOriginal = () => {
    const sc = scrollerRef.current;
    if (!sc) return;
    const r = sc.getBoundingClientRect();
    const probeY = r.top + Math.min(r.height * 0.35, 220);
    const pages = Array.from(sc.querySelectorAll<HTMLElement>(".paper-page[data-page-no]"));
    let found: HTMLElement | null = null;
    for (const p of pages) {
      const pr = p.getBoundingClientRect();
      if (pr.top <= probeY && pr.bottom >= probeY) {
        found = p;
        break;
      }
    }
    if (!found) found = pages[0] ?? null;
    const pn = parseInt(found?.getAttribute("data-page-no") ?? "", 10);
    if (Number.isFinite(pn)) setOriginalPage({ page: pn });
  };

  // 左栏滚动 → 判定当前所在锚点组（视口上方 140px 内最靠下的锚点）
  useEffect(() => {
    if (!splitOn) return;
    const scroller = scrollerRef.current;
    if (!scroller || railGroups.length === 0) return;
    let raf = 0;
    const pick = () => {
      const top = scroller.getBoundingClientRect().top + 140;
      let idx = 0;
      for (let i = 0; i < railGroups.length; i++) {
        const el = anchorElOf(railGroups[i].anchorKey);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= top) idx = i;
        else break;
      }
      setActiveGroup((cur) => (cur === idx ? cur : idx));
    };
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(pick);
    };
    pick();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [splitOn, railGroups, anchorElOf]);

  // 当前组变化 → 右栏把该组滚到可视范围（只动右栏内部滚动，不牵动论文）
  useEffect(() => {
    if (!splitOn) return;
    const list = splitListRef.current;
    const group = list?.querySelector<HTMLElement>(`[data-gidx="${hoverGroup ?? activeGroup}"]`);
    if (!list || !group) return;
    const lr = list.getBoundingClientRect();
    const gr = group.getBoundingClientRect();
    if (gr.top < lr.top + 8) {
      list.scrollTo({ top: list.scrollTop + (gr.top - lr.top) - 8, behavior: "smooth" });
    } else if (gr.bottom > lr.bottom - 8) {
      list.scrollTo({ top: list.scrollTop + (gr.bottom - lr.bottom) + 8, behavior: "smooth" });
    }
  }, [splitOn, activeGroup, hoverGroup]);

  // 连线几何：锚点右缘 → 气泡左缘（滚左栏/滚右栏/窗口变化时重算）
  useEffect(() => {
    if (!splitOn) {
      setSplitLink(null);
      return;
    }
    const wrap = splitWrapRef.current;
    const scroller = scrollerRef.current;
    const list = splitListRef.current;
    const g = railGroups[hoverGroup ?? activeGroup];
    if (!wrap || !scroller || !list || !g) {
      setSplitLink(null);
      return;
    }
    let raf = 0;
    const update = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const ael = anchorElOf(g.anchorKey);
        const gel = list.querySelector<HTMLElement>(`[data-gidx="${hoverGroup ?? activeGroup}"]`);
        if (!ael || !gel) {
          setSplitLink(null);
          return;
        }
        const wr = wrap.getBoundingClientRect();
        const ar = ael.getBoundingClientRect();
        const gr = gel.getBoundingClientRect();
        setSplitLink({
          x1: ar.right - wr.left - 2,
          y1: Math.min(Math.max(ar.top + 18 - wr.top, 0), wr.height),
          x2: gr.left - wr.left + 1,
          y2: gr.top - wr.top + 18,
        });
      });
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    list.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      scroller.removeEventListener("scroll", update);
      list.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      cancelAnimationFrame(raf);
    };
  }, [splitOn, activeGroup, hoverGroup, railGroups, anchorElOf]);

  useEffect(() => {
    const els = pageRefs.current.filter(Boolean) as HTMLElement[];
    if (!els.length) return;
    if (processedDocRef.current !== doc) {
      const sy = postProcessPaper(doc, els);
      setSymbols(sy);
      processedDocRef.current = doc;
      els.forEach((el) => (el.dataset.pp = "1"));
    }
    void hydrateImages(els.length === 1 ? els[0] : (scrollerRef.current as HTMLElement), root, rel);
    // v0.12.5：Fusion 高亮注入（Zotero 标注染色，sidecar = <stem>.rfhl.json）
    void (async () => {
      const hls = await loadHighlights(root, rel);
      if (!hls.length) return;
      for (const el of els) applyHighlights(el, hls);
    })();
    // 恢复折叠状态
    const folded = loadFoldSet(rel);
    for (const el of els) {
      for (const cand of Array.from(el.querySelectorAll<HTMLElement>(".pb-block[data-foldable], .fold-sec, .fold-code"))) {
        const k = foldKeyOf(cand);
        if (folded.has(k)) cand.classList.add("is-folded");
      }
    }
  }, [doc, root, rel]);

  // —— 折叠点击（事件委托） + 持久化 ——
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      const head = t.closest("[data-fold-toggle]");
      const foldBtn = t.closest(".fold-btn");
      let target: HTMLElement | null = null;
      if (head) target = head.closest(".pb-block");
      else if (foldBtn) target = foldBtn.closest(".fold-sec, .fold-code");
      if (!target) return;
      e.preventDefault();
      target.classList.toggle("is-folded");
      const set = loadFoldSet(foldRelRef.current);
      const k = foldKeyOf(target);
      if (target.classList.contains("is-folded")) set.add(k);
      else set.delete(k);
      localStorage.setItem(FOLD_KEY(foldRelRef.current), JSON.stringify([...set]));
    };
    scroller.addEventListener("click", onClick);
    return () => scroller.removeEventListener("click", onClick);
  }, [doc]);

  // —— 悬浮预览卡（公式 / 图表 / 章节 / 文献） ——
  /** v0.11.57：当前浮窗对应的 Zotero 命中（点「拉取到项目」用）；关浮窗即清空 */
  const pullRef = useRef<{ slug: string; item: ZoteroItem } | null>(null);
  const pullingRef = useRef(false);
  const hideCard = useCallback(() => {
    pullRef.current = null;
    setCard(null);
  }, []);
  /** 点按钮 → 调宿主导入；成功后重载项目文献表（新拉的 @slug 立即可解析） */
  const pullCurrent = useCallback((cur: { slug: string; item: ZoteroItem }) => {
    if (pullingRef.current || !pullCiteItem) return;
    pullingRef.current = true;
    setCard((c) => c && { ...c, html: `<div class="pc-cite">⏳ 正在拉取 <b>${esc(cur.item.title)}</b>…</div>` });
    void (async () => {
      try {
        const rel = await pullCiteItem(cur.slug, cur.item);
        invalidateMentionCache();
        ensureMentionMap(root, setMentionMap);
        pullRef.current = null;
        hideCard();
        // v0.11.65：拉取成功 → 直接打开新入库的文献（点 @ 引文的完整闭环）
        if (rel) onOpenNote?.(rel);
      } catch (e) {
        setCard((c) =>
          c && {
            ...c,
            html: `<div class="pc-cite" style="color:#c0392b">拉取失败：${esc(e instanceof Error ? e.message : String(e))}</div>`,
          },
        );
      } finally {
        pullingRef.current = false;
      }
    })();
  }, [pullCiteItem, root, hideCard]);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const onOver = (e: MouseEvent) => {
      // v0.10.68：@slug 文献声明行（md-mention 气泡）悬停 → 显示条目详情
      const m = (e.target as HTMLElement).closest(".md-mention") as HTMLElement | null;
      if (m) {
        const slug = m.dataset.mention ?? "";
        const info = mentionMap.get(slug);
        const label = (m.textContent ?? "").slice(slug.length + 1); // 去掉 @slug，剩（标注）
        const rect = m.getBoundingClientRect();
        const cw = 380;
        const cx = Math.min(Math.max(8, rect.left), window.innerWidth - cw - 8);
        if (info) {
          const html = `<div class="pc-cite"><b>${info.title}</b>${info.rel ? `<div style="opacity:.65;font-size:12px;margin-top:4px">${info.rel}</div>` : ""}</div>`;
          setCard({ x: cx, y: rect.bottom + 8, html, title: `常用参考文献 @${slug}` });
          return;
        }
        if (label.trim()) {
          // 项目里没有、只有标注文字 → 维持原行为（显示标注）
          setCard({ x: cx, y: rect.bottom + 8, html: `<div class="pc-cite">${label.replace(/^\uff08|\uff09$/g, "")}</div>`, title: `常用参考文献 @${slug}` });
          return;
        }
        // v0.11.57：项目里没有 → 悬停查 Zotero（本地 sqlite 优先、回退 Web API），
        // 命中 → 浮窗显示条目信息 + 「拉取到项目」按钮（结果缓存，鼠标来回移不重复查）
        if (lookupCite && !pullingRef.current) {
          if (pullRef.current?.slug === slug) return; // 该 slug 浮窗已在显示，防 mouseover 重建按钮 DOM
          void lookupCite(slug).then((hit) => {
            if (!hit || !m.isConnected || pullingRef.current) return;
            pullRef.current = { slug, item: hit };
            const r2 = m.getBoundingClientRect();
            const cx2 = Math.min(Math.max(8, r2.left), window.innerWidth - cw - 8);
            setCard({ x: cx2, y: r2.bottom + 8, html: zotHitCardHtml(hit), title: `Zotero 命中 @${slug}` });
          });
        }
        return;
      }
      const x = (e.target as HTMLElement).closest(".xref") as HTMLElement | null;
      if (!x) return;
      const citeKey = x.dataset.cite;
      const ref = x.dataset.ref;
      let html = "";
      let title = "";
      if (citeKey) {
        // v0.12.20：缺失条目的 key 也显示「未找到」提示——OCR 丢条目时引用不再是死文本
        const keys = citeKey.split(";").map((k) => k.trim()).filter(Boolean);
        const parts = keys.map((k) => {
          const c = symbols.cites.get(k);
          return c ? `<div class="pc-cite"><span class="pc-cite-no">[${c.no}]</span> ${c.text}</div>` : null;
        }).filter(Boolean);
        const missing = keys.filter((k) => !symbols.cites.get(k));
        if (!parts.length && !missing.length) return;
        html = parts.join("");
        if (missing.length) {
          html += `<div class="pc-cite" style="opacity:.65">参考文献区未找到：${missing.join("、")}（可能 OCR 丢失条目）</div>`;
        }
        title = "参考文献";
      } else if (ref) {
        const t = symbols.targets.get(ref);
        if (!t) return;
        html = t.html;
        const type = ref.split(":")[0];
        const lab = refTypeLabel(type);
        title = type === "eq" ? `公式 (${t.no}) · 第 ${t.page} 页`
          : type === "sec" ? `章节 ${t.no}`
          : `${lab} ${t.no} · 第 ${t.page} 页`;
      } else return;
      const rect = x.getBoundingClientRect();
      const cw = 380;
      const cx = Math.min(Math.max(8, rect.left), window.innerWidth - cw - 8);
      const cy = rect.bottom + 8;
      setCard({ x: cx, y: cy, html, title });
    };
    const onOut = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".xref")) hideCard();
    };
    scroller.addEventListener("mouseover", onOver);
    scroller.addEventListener("mouseout", onOut);
    return () => {
      scroller.removeEventListener("mouseover", onOver);
      scroller.removeEventListener("mouseout", onOut);
    };
  }, [symbols, hideCard, mentionMap, lookupCite]);

  // v0.11.65：点 @引文 → 本地已解析直接打开对应 Markdown；未解析查 Zotero 并自动拉取后打开
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const onClick = (e: MouseEvent) => {
      const m = (e.target as HTMLElement).closest(".md-mention") as HTMLElement | null;
      if (!m) return;
      const slug = m.dataset.mention ?? "";
      if (!slug) return;
      e.preventDefault();
      const info = mentionMap.get(slug);
      if (info?.rel) {
        onOpenNote?.(info.rel);
        return;
      }
      if (pullingRef.current || !lookupCite || !pullCiteItem) return;
      pullingRef.current = true;
      void (async () => {
        try {
          const hit = await lookupCite(slug);
          if (!hit) {
            const rect = m.getBoundingClientRect();
            setCard({
              x: Math.min(Math.max(8, rect.left), window.innerWidth - 388),
              y: rect.bottom + 8,
              html: `<div class="pc-cite">Zotero 中未找到 <b>@${esc(slug)}</b> 对应条目。</div>`,
              title: "项目引用",
            });
            return;
          }
          const rel = await pullCiteItem(slug, hit);
          invalidateMentionCache();
          ensureMentionMap(root, setMentionMap);
          if (rel) onOpenNote?.(rel);
        } catch (err) {
          const rect = m.getBoundingClientRect();
          setCard({
            x: Math.min(Math.max(8, rect.left), window.innerWidth - 388),
            y: rect.bottom + 8,
            html: `<div class="pc-cite" style="color:#c0392b">拉取失败：${esc(err instanceof Error ? err.message : String(err))}</div>`,
            title: `Zotero 命中 @${slug}`,
          });
        } finally {
          pullingRef.current = false;
        }
      })();
    };
    scroller.addEventListener("click", onClick);
    return () => scroller.removeEventListener("click", onClick);
  }, [mentionMap, lookupCite, pullCiteItem, onOpenNote, root]);

  // 悬浮卡边界修正（超出底部时翻到上方）
  useEffect(() => {
    const c = cardRef.current;
    if (c && card) {
      const r = c.getBoundingClientRect();
      if (r.bottom > window.innerHeight - 8) {
        setCard((s) => (s ? { ...s, y: Math.max(8, s.y - r.height - 32) } : s));
      }
    }
  }, [card]);

  // —— 页码跳转 ——
  const gotoPage = useCallback(
    (n: number) => {
      const el = pageRefs.current[doc.pages.findIndex((p) => p.no === n)];
      el?.scrollIntoView({ behavior: "smooth", block: "start" });
      setPageInput("");
    },
    [doc],
  );

  // 锚点跳转后目标高亮
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest('a[href^="#"]') as HTMLAnchorElement | null;
      if (!a) return;
      const id = decodeURIComponent(a.getAttribute("href") ?? "").slice(1);
      const el = scroller.querySelector(`#${CSS.escape(id)}`);
      if (!el) return;
      e.preventDefault();
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("flash-target");
      setTimeout(() => el.classList.remove("flash-target"), 1600);
    };
    scroller.addEventListener("click", onClick);
    return () => scroller.removeEventListener("click", onClick);
  }, [doc]);

  const foldAll = useCallback((fold: boolean) => {
    const els = pageRefs.current.filter(Boolean) as HTMLElement[];
    const set = new Set<string>();
    for (const el of els) {
      for (const cand of Array.from(el.querySelectorAll<HTMLElement>(".pb-block[data-foldable], .fold-sec, .fold-code"))) {
        cand.classList.toggle("is-folded", fold);
        if (fold) set.add(foldKeyOf(cand));
      }
    }
    localStorage.setItem(FOLD_KEY(rel), JSON.stringify([...set]));
  }, [rel]);

  return (
    <div className={`paper-reader theme-${theme}`} style={{ fontSize: `${(fontSize ?? 15) * fontScale}px` }}>
      {/* —— 阅读工具栏 —— */}
      <div className="paper-toolbar">
        <div className="flex items-center gap-1">
          <input
            className="paper-page-input"
            placeholder="页码"
            value={pageInput}
            onChange={(e) => {
              const v = e.target.value.replace(/\D/g, "");
              setPageInput(v);
              const n = parseInt(v, 10);
              if (n >= 1 && n <= (doc.pages[doc.pages.length - 1]?.no ?? 1)) gotoPage(n);
            }}
            title="输入页码跳转"
          />
          <span className="paper-page-total">/ {doc.pages[doc.pages.length - 1]?.no ?? 1}</span>
          <button className="pt-btn" onClick={() => setOutlineOpen((v) => !v)} title="大纲导航">
            ☰ 大纲
          </button>
          <button
            className={`pt-btn${splitOn ? " is-on" : ""}`}
            onClick={() => setSplitOn((v) => !v)}
            title="并排联动：左侧论文、右侧我的笔记气泡，滚动同步 + 锚点连线"
          >
            并排
          </button>
          <button
            className={`pt-btn${noteDrawerOpen ? " is-on" : ""}`}
            onClick={() => setNoteDrawerOpen((v) => !v)}
            title="笔记抽屉：待回答的问题、待审 AI 提案、锚点漂移与全部本文笔记"
            aria-expanded={noteDrawerOpen}
          >
            笔记
          </button>
          <button
            className="pt-btn"
            onClick={openCurrentPageOriginal}
            title="查看当前页 PDF 原稿（滚轮缩放、拖动平移；选段后可在工具条直接看原页并框选）"
          >
            原页
          </button>
          {/* v0.11.34：全折/全展合并为一个切换按钮——展开态显示「向中收拢」图标（点击全折），
              折叠态显示「向外展开」图标（点击全展），悬停提示随状态切换 */}
          <button
            className="pt-btn flex items-center"
            onClick={() => {
              const next = !allFolded;
              foldAll(next);
              setAllFolded(next);
            }}
            title={allFolded ? "展开全部区块与章节" : "折叠全部区块与章节"}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              {allFolded ? (
                <>
                  <path d="M4 6.5 8 3.5l4 3" />
                  <path d="M4 9.5 8 12.5l4-3" />
                </>
              ) : (
                <>
                  <path d="M4 3.5 8 6.5l4-3" />
                  <path d="M4 12.5 8 9.5l4 3" />
                </>
              )}
            </svg>
          </button>
          {onRebuildPages && !doc.hasPages && (
            <button className="pt-btn" onClick={onRebuildPages} title="用同目录引擎 JSON 重建 <!-- page N of M --> 分页锚点">
              重建分页
            </button>
          )}
          {onCompleteFm && (
            <button
              className="pt-btn"
              onClick={onCompleteFm}
              title="用同目录引擎 JSON（<stem>.json，OXR 结构）补全缺失的 front matter 字段（authors / arXiv 等），已有字段不覆盖"
            >
              补全信息
            </button>
          )}
        </div>
        <div className="flex items-center gap-1">
          {/* v0.10.45 页面缩放：整页等比（字号数值不变），与 A−/A＋ 字号微调互补 */}
          <button
            className="pt-btn"
            onClick={() => applyZoom(pageZoom / 1.2)}
            title="页面缩小（整页等比缩放，字号不变；⌘/Ctrl + 滚轮亦可）"
          >
            －
          </button>
          <button
            className="pt-btn"
            style={{ minWidth: 44 }}
            onClick={() => applyZoom(1)}
            title={`页面缩放 ${Math.round(pageZoom * 100)}%（点击恢复 100%）`}
          >
            {Math.round(pageZoom * 100)}%
          </button>
          <button
            className="pt-btn"
            onClick={() => applyZoom(pageZoom * 1.2)}
            title="页面放大（整页等比缩放，字号不变；⌘/Ctrl + 滚轮亦可）"
          >
            ＋
          </button>
          <span style={{ width: 6 }} />
          <button className="pt-btn" onClick={() => setFontScale((s) => Math.max(0.8, +(s - 0.1).toFixed(2)))} title="缩小字号（重排，仅字号变）">
            A−
          </button>
          <button className="pt-btn" onClick={() => setFontScale((s) => Math.min(1.8, +(s + 0.1).toFixed(2)))} title="放大字号（重排，仅字号变）">
            A＋
          </button>
          {(["paper", "sepia", "night"] as Theme[]).map((t) => (
            <button
              key={t}
              className={`pt-btn${theme === t ? " is-on" : ""}`}
              onClick={() => {
                themeManualRef.current = true;
                setTheme(t);
              }}
              title={t === "paper" ? "纸白" : t === "sepia" ? "护眼" : "夜间"}
            >
              {t === "paper" ? "纸" : t === "sepia" ? "护" : "夜"}
            </button>
          ))}
        </div>
      </div>

      <div className="paper-split-wrap flex min-h-0 flex-1" ref={splitWrapRef}>
        {/* —— 大纲抽屉 —— */}
        {outlineOpen && (
          <div className="paper-outline">
            <div className="paper-outline-title">大纲</div>
            {symbols.outline.length === 0 && <div className="paper-outline-empty">本文档没有标题</div>}
            {symbols.outline.map((it, i) => (
              <button
                key={i}
                className="paper-outline-item"
                style={{ paddingLeft: `${8 + (it.level - 1) * 14}px` }}
                onClick={() => {
                  const el = pageRefs.current
                    .filter(Boolean)
                    .flatMap((p) => Array.from(p!.querySelectorAll(`#${CSS.escape(it.anchor)}`)))[0];
                  el?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                {it.text}
              </button>
            ))}
          </div>
        )}

        {/* v0.12.40：正文与并排气泡栏作为一个整体居中，不再让正文单方面靠左；
            v0.12.41：非并排的右侧 note 轨道也参与整体居中（has-note-rail）。 */}
        <div className={`paper-split-body${splitOn ? " is-split" : ""}${!splitOn && railGroups.length > 0 && !railNarrow ? " has-note-rail" : ""}`}>
        {/* —— 分页正文（连续滚动） —— */}
        {/* zoom 作用在滚动容器上：内容整体等比重排（WebKit/Chromium 原生支持），
            滚动条行程随缩放自动正确；悬浮卡在本容器外不受缩放影响 */}
        <div className="paper-scroll" ref={scrollerRef} style={{ zoom: pageZoom }} onMouseUp={handleSelectionMouseUp}>
          <div className="paper-fm">
            <FrontMatterEditor markdown={md} citeKey={citeKeyOfRel(rel)} onChange={(next) => onChange?.(next)} />
          </div>

          {/* —— v0.10.55 被引卡片：文件级引用（无坐标）在文首横排（并排模式下由右栏承担） —— */}
          {!splitOn && (noteCardList.some((c) => !c.anchor) || (railNarrow && noteCardList.length > 0)) && (
            <div className="note-card-strip">
              {noteCardList
                .filter((c) => !c.anchor || railNarrow)
                .map((c, i) => (
                  <button
                    key={`${c.note_rel}-${i}`}
                    className="note-card note-card-inline"
                    onClick={() => onOpenNote?.(c.note_rel)}
                    title={c.note_rel}
                  >
                    <span className="note-card-src">
                      笔记 · {c.note_rel.split("/").slice(0, -1).pop()}
                      {c.drifted && <em className="note-card-drift">位置已变动</em>}
                    </span>
                    <span className="note-card-body" dangerouslySetInnerHTML={{ __html: renderMdHtml(c.excerpt) }} />
                  </button>
                ))}
            </div>
          )}

          {doc.pages.map((p, i) => {
            const isFlipped = flippedPages.has(p.no);
            return (
              <div
                key={i}
                className={`paper-page paper-flip-page${isFlipped ? " is-flipped" : ""}`}
                data-page-no={p.no}
              >
                <button
                  type="button"
                  className="paper-flip-toggle"
                  aria-label={`第 ${p.no} 页，${isFlipped ? "翻回 Markdown 阅读面" : "翻到 PDF 原稿面"}`}
                  aria-pressed={isFlipped}
                  title={isFlipped ? "翻回 Markdown" : "查看此页 PDF 原稿"}
                  onClick={() => togglePageFlip(p.no)}
                >
                  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 6.5 10 3l7 3.5-7 3.4z" />
                    <path d="m3 10 7 3.4 7-3.4M3 13.5l7 3.4 7-3.4" />
                  </svg>
                </button>
                <div className="paper-flip-stage">
                  <div className="paper-flip-card">
                    <div className="paper-flip-face paper-flip-front" aria-hidden={isFlipped}>
                      {/* ref 必须留在正面 body：postProcessPaper、折叠与被引轨道都依赖这些节点。 */}
                      <div
                        className="paper-page-body md-preview"
                        ref={(el) => {
                          pageRefs.current[i] = el;
                        }}
                        dangerouslySetInnerHTML={{ __html: p.html }}
                      />
                      <div className="paper-page-foot"><span>— {p.no} —</span></div>
                    </div>
                    <div className="paper-flip-face paper-flip-back" aria-hidden={!isFlipped}>
                      <div className="paper-flip-back-label">PDF 原稿 · 第 {p.no} 页</div>
                      {pdfDoc && p.no <= pdfDoc.numPages ? (
                        <PdfPageBack doc={pdfDoc} pageNo={p.no} active={isFlipped} />
                      ) : (
                        <div className="flip-back-message">
                          {assetError
                            ? "原稿资源读取失败，请检查文献目录。"
                            : pdfError
                              ? "PDF 原稿加载失败，可翻回 Markdown 继续阅读。"
                              : !pdfRel
                                ? "未找到此稿对应的 PDF 原稿。"
                                : p.no > (pdfDoc?.numPages ?? Number.MAX_SAFE_INTEGER)
                                  ? "PDF 中没有这一页。"
                                  : "正在加载 PDF 原稿…"}
                        </div>
                      )}
                      <div className="paper-page-foot paper-flip-back-foot"><span>— {p.no} · PDF —</span></div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
          <div className="paper-end">· 全文完 ·</div>

          {/* —— v0.10.55 被引卡片栏：轨道窄时（is-narrow）改文首横排由样式层折叠；并排模式下由右栏承担 —— */}
          {!splitOn && railGroups.length > 0 && !railNarrow && (
            <div className="note-card-rail" ref={railRef}>
              {railGroups.map((g) => (
                <div key={g.anchorKey} className="note-card-group" style={{ top: g.top }}>
                  <div className="note-card-anchor">{g.cards[0]?.anchor_label || g.anchorKey}</div>
                  {g.cards.slice(0, 3).map((c, i) => (
                    <button
                      key={`${c.note_rel}-${i}`}
                      className="note-card"
                      onClick={() => onOpenNote?.(c.note_rel)}
                      title={c.note_rel}
                    >
                      <span className="note-card-src">
                        笔记 · {c.note_rel.split("/").slice(0, -1).pop()}
                        {c.drifted && <em className="note-card-drift">位置已变动</em>}
                      </span>
                      <span className="note-card-body" dangerouslySetInnerHTML={{ __html: renderMdHtml(c.excerpt) }} />
                    </button>
                  ))}
                  {g.cards.length > 3 && <div className="note-card-more">还有 {g.cards.length - 3} 处引用</div>}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* —— v0.12.29 并排联动：右侧笔记气泡栏（随论文滚动高亮当前锚点组） —— */}
        {splitOn && (
          <aside className="note-split">
            <div className="note-split-head">
              我的笔记
              <span className="note-split-actions">
                <span className="note-split-count">{noteCardList.length} 处引用</span>
                <button
                  type="button"
                  className="note-split-refresh"
                  onClick={() => setNoteReload((n) => n + 1)}
                  title="重新读取笔记中的链接与气泡"
                  aria-label="刷新笔记气泡"
                >
                  刷新
                </button>
              </span>
            </div>
            {noteCardList.length === 0 && (
              <div className="note-split-empty">
                还没有笔记引用本文。在 notes/ 的笔记里写 <code>@slug</code>，或运行菜单「自动链接笔记」。
              </div>
            )}
            <div className="note-split-list" ref={splitListRef}>
              {noteCardList.filter((c) => !c.anchor).length > 0 && (
                <div className="note-split-group">
                  <div className="note-split-anchor">篇级相关（未指定位置）</div>
                  {noteCardList
                    .filter((c) => !c.anchor)
                    .map((c, i) => (
                      <button
                        key={`loose-${c.note_rel}-${i}`}
                        className="note-split-card"
                        onClick={() => onOpenNote?.(c.note_rel)}
                        title={c.note_rel}
                      >
                        <span className="note-split-src">笔记 · {c.note_rel.split("/").slice(0, -1).pop()}</span>
                        <span className="note-split-body" dangerouslySetInnerHTML={{ __html: renderMdHtml(c.excerpt) }} />
                      </button>
                    ))}
                </div>
              )}
              {railGroups.map((g, idx) => (
                <div
                  key={g.anchorKey}
                  data-gidx={idx}
                  className={`note-split-group${idx === (hoverGroup ?? activeGroup) ? " is-active" : ""}`}
                  onMouseEnter={() => setHoverGroup(idx)}
                  onMouseLeave={() => setHoverGroup(null)}
                >
                  <button className="note-split-anchor" onClick={() => jumpToAnchor(g.anchorKey)} title="跳到原文此位置">
                    {g.cards[0]?.anchor_label || g.anchorKey}
                  </button>
                  {g.cards.map((c, i) => (
                    <button
                      key={`${c.note_rel}-${i}`}
                      className="note-split-card"
                      onClick={() => onOpenNote?.(c.note_rel)}
                      title={c.note_rel}
                    >
                      <span className="note-split-src">
                        笔记 · {c.note_rel.split("/").slice(0, -1).pop()}
                        {c.drifted && <em className="note-card-drift">位置已变动</em>}
                      </span>
                      <span className="note-split-body" dangerouslySetInnerHTML={{ __html: renderMdHtml(c.excerpt) }} />
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </aside>
        )}
        </div>
        {splitOn && splitLink && (
          <svg className="note-split-links" aria-hidden="true">
            <path
              d={`M ${splitLink.x1} ${splitLink.y1} C ${splitLink.x1 + 48} ${splitLink.y1}, ${splitLink.x2 - 48} ${splitLink.y2}, ${splitLink.x2} ${splitLink.y2}`}
            />
          </svg>
        )}
      </div>

      {selToolbar && (
        <SelectionToolbar
          sel={selToolbar}
          onHighlight={handleSelHighlight}
          onAddNote={handleSelAddNote}
          onAskAi={handleSelAskAi}
          onViewOriginal={handleSelViewOriginal}
          onClose={() => setSelToolbar(null)}
        />
      )}

      {noteDrawerOpen && (
        <NoteDrawer
          root={root}
          notes={noteCardList}
          onJumpAnchor={jumpAndFlash}
          onOpenNote={(r) => onOpenNote?.(r)}
          onClose={() => setNoteDrawerOpen(false)}
        />
      )}

      {originalPage && (
        <OriginalPageLightbox
          root={root}
          rel={rel}
          page={originalPage.page}
          quote={originalPage.quote}
          pdfRel={pdfRel}
          onClose={() => setOriginalPage(null)}
        />
      )}

      {/* —— 悬浮预览卡 —— */}
      {card && (
        <div
          className="paper-card"
          ref={cardRef}
          style={{ left: card.x, top: card.y }}
          onMouseLeave={hideCard}
          onClick={(e) => {
            // v0.11.57：「拉取到项目」按钮 → 按当前 Zotero 命中发起导入
            const b = (e.target as HTMLElement).closest(".pc-pull-btn");
            if (!b) return;
            const cur = pullRef.current;
            if (cur) pullCurrent(cur);
          }}
        >
          <div className="paper-card-title">{card.title}</div>
          <div className="paper-card-body" dangerouslySetInnerHTML={{ __html: card.html }} />
        </div>
      )}
    </div>
  );
}
