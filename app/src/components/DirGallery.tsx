import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  bundleExport,
  bundleExportSelection,
  createBundle,
  imageDataUrl,
  mediaDataUrl,
  noteTemplateSkeleton,
  noteTemplates,
  type NoteTemplate,
  notesNormalize,
  pdfDataUrl,
  pdfThumbDataUrl,
  pickFolder,
  projList,
  projMove,
  projRename,
  projTrash,
} from "../lib/bridge";
import { importFilesIntoDir } from "../lib/importFlow";
import { bundleNodes, kindForRel, type BundleFacet, type BundleNode } from "../lib/bundleModel";
import {
  computeRelatedNotes,
  loadBundleExtra,
  readNamedViews,
  readViewState,
  stampImportedMetadata,
  writeNamedViews,
  writeViewState,
  DEFAULT_VIEW_ID,
  type BundleExtra,
  type ColsSpec,
  type NamedView,
  type SortKey,
  type ViewMode,
} from "../lib/bundleMeta";
import { FAVS_CHANGED_EVENT, loadFavs, notifyFavsChanged, saveFavs, toggleFavIn } from "../lib/favorites";
import { renderMdThumb } from "../lib/markdownRender";
import { splitFrontMatter } from "../lib/frontMatter";
import type { FsItem, PdfEngine } from "../lib/types";
import FileTypeIcon from "./FileTypeIcon";

// —— v0.12.1：第二阶段——元数据 / 完整列表 / 排序拖曳 / Markdown 与视频缩略图 / 任意 facets 顺序翻卡。

const VIEW_KEY = "researchfusion.galleryView"; // 无 .rfview.json 时的全局回退

function loadGlobalView(): ViewMode {
  return localStorage.getItem(VIEW_KEY) === "cards" ? "cards" : "list";
}

/** 无 .rfviews.json 时的初始视图（id=default，视图模式取全局回退） */
function defaultViewFor(fallback: ViewMode): NamedView {
  return { id: DEFAULT_VIEW_ID, name: "默认", view: fallback, sort: { key: "manual", dir: "asc" }, order: [] };
}

interface Props {
  root: string;
  projectName: string;
  /** 目录 rel；空串 = 项目根目录 */
  dirRel: string;
  onClose: () => void;
  onOpenFile: (rel: string) => void;
  onOpenGallery: (rel: string) => void;
  onMutate: () => void;
  onError: (msg: string) => void;
  onInfo: (msg: string) => void;
  pdfEngine: PdfEngine;
  refreshTree: number;
}

/** v0.11.96 起：PDF 首页缩略图（pdf.js 渲染），模块级缓存。
 *  v0.12.16：macOS 先走 Rust 原生 sips 快速通道（带磁盘缓存），失败再回退 pdf.js。 */
const pdfThumbCache = new Map<string, Promise<string | null>>();

function pdfThumb(root: string, rel: string, mtime?: number): Promise<string | null> {
  const key = `${root}::${rel}::${mtime ?? 0}`;
  let cached = pdfThumbCache.get(key);
  if (!cached) {
    cached = (async () => {
      const fast = await pdfThumbDataUrl(root, rel, 460);
      if (fast) return fast;
      const pdfjs = await import("pdfjs-dist");
      const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const dataUrl = await pdfDataUrl(root, rel);
      const bin = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const doc = await pdfjs.getDocument({ data: bytes }).promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(1.6, 520 / base.width) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      const out = canvas.toDataURL("image/jpeg", 0.72);
      page.cleanup();
      await doc.destroy();
      return out;
    })().catch(() => null);
    pdfThumbCache.set(key, cached);
  }
  return cached;
}

const mdTextCache = new Map<string, Promise<string | null>>();
function mdText(root: string, rel: string, mtime?: number): Promise<string | null> {
  const key = `${root}::${rel}::${mtime ?? 0}`;
  let cached = mdTextCache.get(key);
  if (!cached) {
    cached = import("../lib/bridge").then((m) => m.projRead(root, rel)).catch(() => null);
    mdTextCache.set(key, cached);
  }
  return cached;
}

/** Markdown facet 缩略图（v0.12.18：只渲染文首、公式降级为文本，不跑 KaTeX——
 *  卡片正反面同时挂载，整篇全量渲染会阻塞主线程导致点击无响应）。 */
function MarkdownThumb({ root, rel, mtime }: { root: string; rel: string; mtime?: number }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    setText(null);
    void mdText(root, rel, mtime).then((t) => !dead && setText(t));
    return () => {
      dead = true;
    };
  }, [root, rel, mtime]);
  const html = useMemo(() => {
    if (!text) return "";
    return renderMdThumb(splitFrontMatter(text).body);
  }, [text]);
  if (!html) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1" style={{ background: "color-mix(in oklab, var(--accent) 8%, transparent)", color: "var(--accent)" }}>
        <span className="scale-[1.8]"><FileTypeIcon fileName={rel} /></span>
        <span className="text-[10px]">Markdown</span>
      </div>
    );
  }
  return <div className="rf-md-thumb md-preview" dangerouslySetInnerHTML={{ __html: html }} />;
}

const videoUrlCache = new Map<string, Promise<string | null>>();
function videoUrl(root: string, rel: string, mtime?: number): Promise<string | null> {
  const key = `${root}::${rel}::${mtime ?? 0}`;
  let cached = videoUrlCache.get(key);
  if (!cached) {
    cached = mediaDataUrl(root, rel).catch(() => null);
    videoUrlCache.set(key, cached);
  }
  return cached;
}

/** 视频 facet 首帧缩略图；>32MB 或解码失败时回退图标。 */
function VideoThumb({ root, rel, mtime }: { root: string; rel: string; mtime?: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let dead = false;
    setUrl(null);
    setFailed(false);
    void videoUrl(root, rel, mtime).then(async (u) => {
      if (!u || dead) return;
      try {
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.src = u;
        await new Promise<void>((resolve, reject) => {
          video.onloadeddata = () => resolve();
          video.onerror = () => reject(new Error("video"));
          window.setTimeout(() => reject(new Error("timeout")), 8000);
        });
        video.currentTime = Math.min(0.15, video.duration || 0.15);
        await new Promise<void>((resolve) => {
          video.onseeked = () => resolve();
          window.setTimeout(resolve, 1500);
        });
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth || 320;
        canvas.height = video.videoHeight || 180;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas");
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL("image/jpeg", 0.72);
        video.removeAttribute("src");
        video.load();
        if (!dead) setUrl(out);
      } catch {
        if (!dead) setFailed(true);
      }
    });
    return () => {
      dead = true;
    };
  }, [root, rel, mtime]);
  if (url) return <img src={url} alt="" className="h-full w-full object-cover object-top" draggable={false} />;
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1" style={{ background: "color-mix(in oklab, var(--accent) 10%, transparent)", color: "var(--accent)" }}>
      <span className="scale-[1.8]"><FileTypeIcon fileName={rel} /></span>
      <span className="text-[10px]">{failed ? "视频预览不可用" : "视频"}</span>
    </div>
  );
}

/** facet 缩略图：Markdown 真渲染、PDF 首页、图片直读、视频首帧，其余类型图标。 */
function FacetThumb({ root, facet, node }: { root: string; facet: BundleFacet | null; node: BundleNode }) {
  if (facet?.kind === "markdown") return <MarkdownThumb root={root} rel={facet.rel} mtime={node.modifiedAt} />;
  if (facet?.kind === "video") return <VideoThumb root={root} rel={facet.rel} mtime={node.modifiedAt} />;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    setUrl(null);
    if (!facet) return;
    if (facet.kind === "image") {
      imageDataUrl(root, facet.rel)
        .then((u) => !dead && setUrl(u))
        .catch(() => {});
    } else if (facet.kind === "pdf") {
      void pdfThumb(root, facet.rel, node.modifiedAt).then((u) => {
        if (!dead && u) setUrl(u);
      });
    }
    return () => {
      dead = true;
    };
  }, [root, facet]);
  if (url) return <img src={url} alt="" className="h-full w-full object-cover object-top" draggable={false} />;
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-1" style={{ background: "color-mix(in oklab, var(--accent) 8%, transparent)", color: "var(--accent)" }}>
      <span className="scale-[1.8]"><FileTypeIcon fileName={facet?.rel ?? node.rel} /></span>
      <span className="text-[10px]">{facet?.label ?? "无预览"}</span>
    </div>
  );
}

const EllipsisIcon = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden>
    <circle cx="5" cy="12" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
    <circle cx="19" cy="12" r="1.6" />
  </svg>
);

/** v0.12.7：「可见属性」面板的眼睛图标 */
const EyeIcon = () => (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const EyeOffIcon = () => (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 8 10 8a13.16 13.16 0 0 1-1.67 2.68" />
    <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 8 10 8a9.74 9.74 0 0 0 5.39-1.61" />
    <line x1="2" y1="2" x2="22" y2="22" />
  </svg>
);

/** v0.12.3：lucide-layers 翻卡图标（替代原来的上下箭头） */
const LayersIcon = () => (
  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
    <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
    <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
  </svg>
);

function parentRelOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function childNameOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? rel : rel.slice(i + 1);
}

function fmtCount(n: number): string {
  return n > 99 ? "99+" : String(n);
}

export default function DirGallery(props: Props) {
  const { root, projectName, dirRel, onClose, onOpenFile, onOpenGallery, onMutate, onError, onInfo, pdfEngine, refreshTree } = props;
  const [fullTree, setFullTree] = useState<FsItem[]>([]);
  const [tree, setTree] = useState<FsItem[]>([]);
  const [view, setView] = useState<ViewMode>(() => loadGlobalView());
  // v0.13.0：PaperRead 借鉴 Phase 1 —— 新笔记按类型生成固定章节骨架
  const [noteKinds, setNoteKinds] = useState<NoteTemplate[]>([]);
  const [noteKind, setNoteKind] = useState("concept");
  // v0.13.4：Tauri 的 WKWebView 不弹 window.prompt，新建笔记/文件改为应用内输入框。
  const [createDraft, setCreateDraft] = useState<{
    mode: "template" | "blank";
    templateKind?: string;
    templateLabel?: string;
    name: string;
    busy: boolean;
    error?: string;
  } | null>(null);
  useEffect(() => {
    let dead = false;
    noteTemplates()
      .then((xs) => {
        if (!dead && xs.length) setNoteKinds(xs);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, []);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "manual", dir: "asc" });
  const [manualOrder, setManualOrder] = useState<string[]>([]);
  // v0.12.7：具名视图（AppFlowy 借鉴）——每个目录一组页签，各自记忆 view/sort/order/栏配置。
  // .rfviews.json 存全量列表+激活指针；.rfview.json 仍只写激活视图的 iOS 形状（旧版/iOS 兼容）。
  const [namedViews, setNamedViews] = useState<NamedView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>(DEFAULT_VIEW_ID);
  const [extras, setExtras] = useState<Record<string, BundleExtra>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; node: BundleNode } | null>(null);
  const [drawerNode, setDrawerNode] = useState<BundleNode | null>(null);
  const [dragRel, setDragRel] = useState<string | null>(null);
  const [dropRel, setDropRel] = useState<string | null>(null);
  const [undoNotice, setUndoNotice] = useState<{ text: string; busy?: boolean; undo: () => Promise<void> } | null>(null);
  const undoToastTimer = useRef<number | null>(null);
  // v0.12.6：翻卡改为「每次点击只转 180°」——spin 累计半圈数（偶数正面 / 奇数背面），
  // front/back 分别记录两面当前摆放的 facet 序号；隐藏那面始终是「可见面 + 1」，
  // 翻转完成后只在隐藏面换上下一张，可见内容不跳变。
  const [flips, setFlips] = useState<Record<string, { spin: number; front: number; back: number }>>({});
  const flippingRef = useRef<Set<string>>(new Set());

  // v0.12.4：列表模式各栏宽度可拖拽调整（px 定宽六栏：拖动柄 | 名称 | 关联 | 日期 | 作者 | 操作，
  // 拖的是栏间分界，左右两栏一增一减保持总宽不变；宽度持久化到 localStorage）
  // v0.12.7：栏宽改按「栏 id」键存（colW.v2）——栏可隐藏/排序后位置索引不再稳定；
  // 旧数组格式（listCols）首次启动迁移一次。固定两端：handle 24px 与 ops 32px 不可拖。
  const COLW_KEY = "researchfusion.dirGallery.colW.v2";
  const LEGACY_COLW_KEY = "researchfusion.dirGallery.listCols";
  const COL_MIN: Record<string, number> = { name: 120, related: 56, date: 70, authors: 80 };
  const COL_DEFAULT: Record<string, number> = { name: 280, related: 96, date: 116, authors: 220 };
  const MIDDLE_COLS = ["related", "date", "authors"]; // 可隐藏、可排序的中间三栏
  const loadColW = (): Record<string, number> => {
    const fallback = { ...COL_DEFAULT };
    try {
      const raw = localStorage.getItem(COLW_KEY);
      if (raw) {
        const p = JSON.parse(raw) as unknown;
        if (p && typeof p === "object" && !Array.isArray(p)) {
          const out = { ...fallback };
          for (const id of Object.keys(COL_DEFAULT)) {
            const n = (p as Record<string, unknown>)[id];
            if (typeof n === "number" && Number.isFinite(n) && n > 0) out[id] = Math.max(n, COL_MIN[id]);
          }
          return out;
        }
      }
      const legacy = localStorage.getItem(LEGACY_COLW_KEY);
      if (legacy) {
        const a = JSON.parse(legacy) as unknown;
        if (Array.isArray(a) && a.length === 6 && a.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)) {
          // 旧数组序：handle24 / name280 / related96 / date116 / authors220 / ops32
          const ids = ["name", "related", "date", "authors"];
          const out = { ...fallback };
          ids.forEach((id, i) => { out[id] = Math.max(a[i + 1] as number, COL_MIN[id]); });
          return out;
        }
      }
    } catch { /* 坏数据忽略 */ }
    return fallback;
  };
  const [colW, setColW] = useState<Record<string, number>>(loadColW);
  const colWRef = useRef(colW);
  colWRef.current = colW;
  const [colDragId, setColDragId] = useState<string | null>(null);
  const colDragRef = useRef<{ idA: string; idB: string; startX: number; startA: number; startB: number } | null>(null);

  // v0.12.7：栏隐藏/排序配置（存进具名视图，见 namedViews）
  const [cols, setCols] = useState<ColsSpec>({});
  // 「可见属性」面板开关（列表模式工具条上的齿轮按钮）
  const [colsPanelOpen, setColsPanelOpen] = useState(false);
  // v0.12.7：标题栏 ☆ 收藏当前目录（与侧栏「收藏页面」同一份 localStorage，事件同步）
  const [favList, setFavList] = useState<string[]>(() => loadFavs()[root] ?? []);
  useEffect(() => {
    const reload = () => setFavList(loadFavs()[root] ?? []);
    reload();
    window.addEventListener(FAVS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(FAVS_CHANGED_EVENT, reload);
  }, [root]);
  const toggleDirFav = () => {
    if (!dirRel) return;
    const all = toggleFavIn(loadFavs(), root, dirRel);
    saveFavs(all);
    notifyFavsChanged();
    setFavList(all[root] ?? []);
    onInfo((all[root] ?? []).includes(dirRel) ? `已收藏目录「${dirName}」——侧栏「收藏页面」里直达` : `已取消收藏「${dirName}」`);
  };
  const visibleMiddle = useMemo(() => {
    const hidden = new Set(cols.hidden ?? []);
    const order = (cols.order ?? []).filter((id) => MIDDLE_COLS.includes(id));
    const full = order.length === MIDDLE_COLS.length ? order : [...order, ...MIDDLE_COLS.filter((id) => !order.includes(id))];
    return full.filter((id) => !hidden.has(id));
  }, [cols]);
  /** 实际渲染的栏序列：固定 handle + name + 可见中间栏 + 固定 ops */
  const listColIds = useMemo(() => ["handle", "name", ...visibleMiddle, "ops"], [visibleMiddle]);
  const listGrid = useMemo(() => listColIds.map((id) => (id === "handle" ? "24px" : id === "ops" ? "32px" : `${colW[id]}px`)).join(" "), [listColIds, colW]);
  const onColHandleDown = (e: ReactPointerEvent<HTMLSpanElement>, idA: string, idB: string) => {
    e.preventDefault();
    e.stopPropagation();
    colDragRef.current = { idA, idB, startX: e.clientX, startA: colWRef.current[idA], startB: colWRef.current[idB] };
    setColDragId(idA);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onColHandleMove = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const d = colDragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const lo = COL_MIN[d.idA];
    const hi = d.startA + d.startB - COL_MIN[d.idB];
    const a = Math.min(Math.max(d.startA + dx, lo), hi);
    setColW((prev) => ({ ...prev, [d.idA]: a, [d.idB]: d.startA + d.startB - a }));
  };
  const onColHandleUp = () => {
    if (!colDragRef.current) return;
    colDragRef.current = null;
    setColDragId(null);
    try { localStorage.setItem(COLW_KEY, JSON.stringify(colWRef.current)); } catch { /* 私密模式 */ }
  };
  /** 表头单元：右缘拖拽柄调「本栏与下一栏」的宽度（两栏 id 传入；handle/ops 不放柄） */
  const colHeader = (node: ReactNode, id: string, nextId: string | null) => (
    <span className="relative flex min-w-0 items-center self-stretch">
      {node}
      {nextId && (
        <span
          className={`rf-col-resize${colDragId === id ? " is-dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整栏宽"
          onPointerDown={(e) => onColHandleDown(e, id, nextId)}
          onPointerMove={onColHandleMove}
          onPointerUp={onColHandleUp}
          onPointerCancel={onColHandleUp}
        />
      )}
    </span>
  );

  useEffect(() => {
    localStorage.setItem(VIEW_KEY, view);
  }, [view]);

  // 读目录树（同时保留全项目树，供关联笔记统计）
  useEffect(() => {
    let dead = false;
    projList(root, false)
      .then((t) => {
        if (dead) return;
        setFullTree(t);
        if (!dirRel) return setTree(t);
        const stack = [...t];
        while (stack.length) {
          const node = stack.pop()!;
          if (node.rel === dirRel) return setTree(node.children ?? []);
          stack.push(...(node.children ?? []));
        }
        setTree([]);
      })
      .catch((e) => onError(`读取目录失败：${e instanceof Error ? e.message : String(e)}`));
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, dirRel, refreshTree]);

  // 每个目录的具名视图：.rfviews.json 全量 + .rfview.json（iOS/旧版桌面只认它，视为
  // 对激活视图的最新编辑）合并后装入本地状态
  useEffect(() => {
    let dead = false;
    const fallback = loadGlobalView();
    setView(fallback);
    setSort({ key: "manual", dir: "asc" });
    setManualOrder([]);
    setCols({});
    void (async () => {
      const [nv, legacy] = await Promise.all([readNamedViews(root, dirRel), readViewState(root, dirRel)]);
      if (dead) return;
      let views = nv?.views ?? [{ ...defaultViewFor(fallback) }];
      let active = nv?.active && views.some((v) => v.id === nv.active) ? nv.active : DEFAULT_VIEW_ID;
      if (legacy) {
        views = views.map((v) => v.id === active
          ? {
              ...v,
              view: legacy.view ?? v.view,
              sort: legacy.sort ?? v.sort,
              order: legacy.order ?? v.order,
            }
          : v);
      }
      const av = views.find((v) => v.id === active) ?? views[0];
      setNamedViews(views);
      setActiveViewId(av.id);
      setView(av.view ?? fallback);
      setSort(av.sort ?? { key: "manual", dir: "asc" });
      setManualOrder(av.order ?? []);
      setCols(av.cols ?? {});
    })();
    return () => {
      dead = true;
    };
  }, [root, dirRel, refreshTree]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

  // 「可见属性」面板：点击面板外任意处关闭
  useEffect(() => {
    if (!colsPanelOpen) return;
    const close = () => setColsPanelOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [colsPanelOpen]);

  const { containers, items } = useMemo(() => bundleNodes(tree, dirRel), [tree, dirRel]);
  const baseNodes = useMemo(() => [...containers, ...items], [containers, items]);

  // 元数据 enrichment：作者（meta→bib→front matter）、日期（meta→最早文件时间）、关联笔记数
  useEffect(() => {
    let dead = false;
    void (async () => {
      const related = await computeRelatedNotes(root, fullTree, items);
      const entries = await Promise.all(items.map(async (node) => {
        const extra = await loadBundleExtra(root, node, related.get(node.rel) ?? []);
        return [node.rel, extra] as const;
      }));
      if (!dead) setExtras(Object.fromEntries(entries));
    })();
    return () => {
      dead = true;
    };
  }, [root, fullTree, items]);

  const orderedNodes = useMemo(() => {
    const orderIndex = new Map(manualOrder.map((rel, i) => [rel, i]));
    const missing = manualOrder.length ? 100000 : 0;
    const val = (node: BundleNode, key: SortKey): string | number => {
      const x = extras[node.rel];
      if (key === "name") return node.displayName;
      if (key === "related") return x?.relatedNotes.length ?? 0;
      if (key === "date") return x?.dateSort ?? 0;
      if (key === "authors") return x?.authors[0] ?? "￿";
      return orderIndex.get(node.rel) ?? missing;
    };
    const mul = sort.dir === "desc" ? -1 : 1;
    return [...baseNodes].sort((a, b) => {
      const av = val(a, sort.key);
      const bv = val(b, sort.key);
      const ord = typeof av === "number" && typeof bv === "number"
        ? av - bv
        : String(av).localeCompare(String(bv), "zh-Hans-CN", { numeric: true });
      return ord * mul || a.displayName.localeCompare(b.displayName, "zh-Hans-CN", { numeric: true });
    });
  }, [baseNodes, manualOrder, sort, extras]);

  /** 写盘：激活视图状态同步进 .rfview.json（iOS/旧版形状）与 .rfviews.json（具名列表） */
  const flushViews = (views: NamedView[], active: string, state: { view: ViewMode; sort: typeof sort; order: string[]; cols: ColsSpec }) => {
    const merged = views.map((v) => (v.id === active ? { ...v, ...state } : v));
    const snapshot = { view: state.view, sort: state.sort, order: state.order };
    void writeViewState(root, dirRel, snapshot).catch(() => {});
    void writeNamedViews(root, dirRel, { version: 1, active, views: merged }).catch(() => {});
    return merged;
  };

  const persistView = (next: { view?: ViewMode; sort?: typeof sort; order?: string[]; cols?: ColsSpec }) => {
    const state = {
      view: next.view ?? view,
      sort: next.sort ?? sort,
      order: next.order ?? manualOrder,
      cols: next.cols ?? cols,
    };
    if (state.view !== view) setView(state.view);
    if (state.sort !== sort) setSort(state.sort);
    if (state.order !== manualOrder) setManualOrder(state.order);
    if (state.cols !== cols) setCols(state.cols);
    setNamedViews((prev) => {
      const base = prev.length ? prev : [defaultViewFor(state.view)];
      const active = base.some((v) => v.id === activeViewId) ? activeViewId : base[0].id;
      return flushViews(base, active, state);
    });
  };

  /** 切换具名视图：状态装入本地并写 .rfview.json（iOS/旧版跟着切） */
  const activateView = (id: string) => {
    const target = namedViews.find((v) => v.id === id);
    if (!target || id === activeViewId) return;
    setActiveViewId(id);
    setView(target.view);
    setSort(target.sort);
    setManualOrder(target.order);
    setCols(target.cols ?? {});
    void writeViewState(root, dirRel, { view: target.view, sort: target.sort, order: target.order }).catch(() => {});
    void writeNamedViews(root, dirRel, { version: 1, active: id, views: namedViews }).catch(() => {});
  };

  /** 把当前显示存为新具名视图并切换过去 */
  const saveCurrentAsView = () => {
    const name = window.prompt("视图名称（如：按年份 / 只看有标注）：", "");
    if (!name?.trim()) return;
    const named = namedViews.filter((v) => v.id !== DEFAULT_VIEW_ID);
    if (named.length >= 6) {
      onInfo("每个目录最多 6 个具名视图——先删掉一个不用的");
      return;
    }
    const id = `v${Date.now().toString(36)}`;
    const snapshot: NamedView = { id, name: name.trim(), view, sort, order: manualOrder, cols };
    const views = [...namedViews.filter((v) => v.id !== id), snapshot];
    setActiveViewId(id);
    setNamedViews(views);
    void writeViewState(root, dirRel, { view, sort, order: manualOrder }).catch(() => {});
    void writeNamedViews(root, dirRel, { version: 1, active: id, views }).catch(() => {});
    onInfo(`已保存视图「${name.trim()}」——表头排序、栏配置都记在视图里`);
  };

  const renameView = (id: string) => {
    const target = namedViews.find((v) => v.id === id);
    if (!target) return;
    const name = window.prompt("重命名视图：", target.name);
    if (!name?.trim() || name.trim() === target.name) return;
    const views = namedViews.map((v) => (v.id === id ? { ...v, name: name.trim() } : v));
    setNamedViews(views);
    void writeNamedViews(root, dirRel, { version: 1, active: activeViewId, views }).catch(() => {});
  };

  const deleteView = (id: string) => {
    if (id === DEFAULT_VIEW_ID) return;
    const views = namedViews.filter((v) => v.id !== id);
    if (activeViewId === id) {
      // 删除的是当前视图：退回默认视图并把它写进 .rfview.json
      const dv = views.find((v) => v.id === DEFAULT_VIEW_ID) ?? defaultViewFor(view);
      setActiveViewId(dv.id);
      setView(dv.view);
      setSort(dv.sort);
      setManualOrder(dv.order);
      setCols(dv.cols ?? {});
      void writeViewState(root, dirRel, { view: dv.view, sort: dv.sort, order: dv.order }).catch(() => {});
    }
    setNamedViews(views);
    void writeNamedViews(root, dirRel, { version: 1, active: activeViewId === id ? DEFAULT_VIEW_ID : activeViewId, views }).catch(() => {});
  };

  // —— 「可见属性」面板操作（AppFlowy 借鉴）：眼睛切隐藏、↑↓ 调顺序、重置 ——
  const ALL_MIDDLE = MIDDLE_COLS; // related / date / authors
  const colHiddenSet = new Set(cols.hidden ?? []);
  const toggleColHidden = (id: string) => {
    const next = new Set(colHiddenSet);
    if (next.has(id)) next.delete(id);
    else if (visibleMiddle.length <= 1) { onInfo("至少保留一栏可见"); return; }
    else next.add(id);
    persistView({ cols: { ...cols, hidden: [...next] } });
  };
  const moveCol = (id: string, dir: -1 | 1) => {
    const order = (cols.order ?? []).filter((x) => ALL_MIDDLE.includes(x));
    const full = order.length === ALL_MIDDLE.length ? [...order] : [...ALL_MIDDLE];
    const i = full.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= full.length) return;
    [full[i], full[j]] = [full[j], full[i]];
    persistView({ cols: { ...cols, order: full } });
  };
  const resetCols = () => {
    persistView({ cols: {} });
    setColW({ ...COL_DEFAULT });
    try { localStorage.setItem(COLW_KEY, JSON.stringify(COL_DEFAULT)); } catch { /* 私密模式 */ }
  };

  const hooks = { onMutate, onOpenFile, onError, onInfo };

  const openNode = (node: BundleNode) => {
    if (node.nodeType === "container") {
      onOpenGallery(node.rel);
      return;
    }
    const target = node.defaultFacet?.rel ?? node.facets[0]?.rel;
    if (target) onOpenFile(target);
    else onInfo(`「${node.displayName}」里没有可打开的内容`);
  };

  const openFacetAt = (node: BundleNode, index: number) => {
    const f = node.facets[index % Math.max(1, node.facets.length)];
    // 设定（v0.12.22）：打开条目默认先开 Markdown；只有没有 Markdown 时才打开点击的 facet（如 PDF）。
    // 具体打开 PDF 仍可从「更多 → Facets」或翻面后显式选择。
    const target = node.defaultFacet?.rel ?? f?.rel;
    if (target) onOpenFile(target);
  };

  const flipNext = (node: BundleNode) => {
    const n = node.facets.length;
    if (n < 2 || flippingRef.current.has(node.rel)) return;
    flippingRef.current.add(node.rel);
    setFlips((m) => {
      const s = m[node.rel] ?? { spin: 0, front: 0, back: 1 % n };
      return { ...m, [node.rel]: { ...s, spin: s.spin + 1 } };
    });
    // 转完再给刚藏起来的那面换上「可见面 + 1」——此时它背对用户，换内容不可见
    window.setTimeout(() => {
      setFlips((m) => {
        const s = m[node.rel];
        if (!s) return m;
        const visible = s.spin % 2 === 1 ? s.back : s.front;
        const next = (visible + 1) % n;
        return { ...m, [node.rel]: s.spin % 2 === 1 ? { ...s, front: next } : { ...s, back: next } };
      });
      flippingRef.current.delete(node.rel);
    }, 330);
  };

  const exportNodeAll = async (node: BundleNode) => {
    const dest = await pickFolder();
    if (!dest) return;
    try {
      let msg: string;
      if (node.nodeType === "item" && node.isDir) {
        msg = await bundleExport(root, node.rel, "all", dest);
      } else {
        msg = await bundleExportSelection(root, parentRelOf(node.rel), [childNameOf(node.rel)], dest, node.name);
      }
      onInfo(msg);
    } catch (e) {
      onError(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const exportFiles = async (node: BundleNode, rels: string[]) => {
    const dest = await pickFolder();
    if (!dest) return;
    try {
      const msg = await bundleExportSelection(root, parentRelOf(node.rel), rels.map(childNameOf), dest, node.name);
      onInfo(msg);
    } catch (e) {
      onError(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const showUndoNotice = (text: string, undo: () => Promise<void>) => {
    if (undoToastTimer.current !== null) window.clearTimeout(undoToastTimer.current);
    setUndoNotice({ text, undo });
    undoToastTimer.current = window.setTimeout(() => setUndoNotice(null), 9000);
  };

  useEffect(() => () => {
    if (undoToastTimer.current !== null) window.clearTimeout(undoToastTimer.current);
  }, []);

  const dirOfRel = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");
  const baseNameOfRel = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
  const canMoveToDir = (rel: string, targetDir: string) =>
    dirOfRel(rel) !== targetDir && targetDir !== rel && !targetDir.startsWith(`${rel}/`);

  const moveNodeTo = async (rel: string, targetDir: string) => {
    if (!canMoveToDir(rel, targetDir)) return;
    const name = baseNameOfRel(rel);
    const target = targetDir ? `${targetDir}/${name}` : name;
    try {
      await projMove(root, rel, target);
      onMutate();
      setMenu(null);
      onInfo(`已移动到 ${targetDir || "项目根目录"}：${name}`);
      showUndoNotice(`已移动到 ${targetDir || "项目根目录"}：${name}`, async () => {
        await projMove(root, target, rel);
        onMutate();
        onInfo(`已撤销移动：${name}`);
      });
    } catch (error) {
      onError(`移动失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const trashNode = async (node: BundleNode) => {
    setMenu(null);
    try {
      const trashRel = await projTrash(root, node.rel);
      onMutate();
      onInfo(`已移到回收站：${node.displayName}`);
      showUndoNotice(`已移到回收站：${node.displayName}`, async () => {
        await projMove(root, trashRel, node.rel);
        onMutate();
        onInfo(`已恢复：${node.displayName}`);
      });
    } catch (error) {
      onError(`移到回收站失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const onDropIntoDir = (e: DragEvent, targetDir: string) => {
    e.preventDefault();
    e.stopPropagation();
    const src = dragRel ?? e.dataTransfer.getData("text/plain");
    setDragRel(null);
    setDropRel(null);
    if (src && canMoveToDir(src, targetDir)) void moveNodeTo(src, targetDir);
  };

  const openMenu = (e: ReactMouseEvent, node: BundleNode) => {
    e.stopPropagation();
    setDrawerNode(null);
    setMenu({ x: e.clientX, y: e.clientY, node });
  };

  const clickSort = (key: SortKey) => {
    if (key === "manual") {
      persistView({ sort: { key, dir: "asc" }, order: orderedNodes.map((n) => n.rel) });
      return;
    }
    const same = sort.key === key;
    const dir = same ? (sort.dir === "asc" ? "desc" : "asc") : key === "date" ? "desc" : "asc";
    persistView({ sort: { key, dir } });
  };

  const onDropNode = (e: DragEvent, target: BundleNode) => {
    e.preventDefault();
    const src = dragRel ?? e.dataTransfer.getData("text/plain");
    setDragRel(null);
    setDropRel(null);
    if (!src || src === target.rel) return;
    const rels = orderedNodes.map((n) => n.rel);
    const from = rels.indexOf(src);
    const to = rels.indexOf(target.rel);
    if (from < 0 || to < 0) return;
    rels.splice(from, 1);
    rels.splice(to, 0, src);
    persistView({ sort: { key: "manual", dir: "asc" }, order: rels });
  };

  const dirName = dirRel ? (dirRel.split("/").pop() ?? dirRel) : projectName;
  const parentRel = dirRel.includes("/") ? dirRel.slice(0, dirRel.lastIndexOf("/")) : "";

  const kindBadge = (node: BundleNode) => (
    <span className="shrink-0 rounded border px-1 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-tertiary)" }}>
      {node.nodeType === "container" ? "目录" : node.kindLabel}
    </span>
  );

  /** v0.12.3：@slug 气泡——引用本条目的笔记名（@名字，去 .md），最多 3 个 +N */
  const slugChips = (node: BundleNode) => {
    const related = extras[node.rel]?.relatedNotes ?? [];
    if (related.length === 0) return <span className="text-[9px]" style={{ color: "var(--ink-tertiary)" }}>无关联笔记</span>;
    const shown = related.slice(0, 3);
    return (
      <>
        {shown.map((rel) => (
          <span key={rel} className="rf-slug-chip" title={rel}>@{childNameOf(rel).replace(/\.md$/i, "")}</span>
        ))}
        {related.length > shown.length && (
          <span className="shrink-0 text-[9px]" style={{ color: "var(--ink-tertiary)" }} title={related.slice(3).join("\n")}>+{related.length - shown.length}</span>
        )}
      </>
    );
  };

  /** v0.12.3：信息行——类型 · 作者 · 导入日期（卡片第三行，与 @slug 行上下分开） */
  const infoLine = (node: BundleNode) => {
    const extra = extras[node.rel];
    const authors = extra?.authors.slice(0, 2).join("、") || "作者未识别";
    return `${node.kindLabel} · ${authors} · ${extra?.dateLabel ?? "…"}`;
  };

  const authorBubbles = (node: BundleNode, compact = false) => {
    const authors = extras[node.rel]?.authors ?? [];
    if (authors.length === 0) return <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>—</span>;
    const shown = authors.slice(0, compact ? 1 : 3);
    return (
      <span className="flex min-w-0 items-center gap-1" title={`${extras[node.rel]?.authorTitle ?? "作者"}\n${authors.join("\n")}`}>
        {shown.map((a) => (
          <span key={a} className="max-w-24 truncate rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: "color-mix(in srgb, var(--accent) 10%, transparent)", color: "var(--ink-secondary)" }}>
            {a}
          </span>
        ))}
        {authors.length > shown.length && <span className="text-[10px]" style={{ color: "var(--ink-tertiary)" }}>+{authors.length - shown.length}</span>}
      </span>
    );
  };

  const sortHeader = (label: string, key: SortKey, className = "") => (
    <button
      className={`flex items-center gap-0.5 text-left text-[11px] hover:opacity-80 ${className}`}
      style={{ color: sort.key === key ? "var(--accent)" : "var(--ink-tertiary)" }}
      onClick={() => clickSort(key)}
      title={key === "manual" ? "恢复手动顺序" : `按${label}排序`}
    >
      {label}
      {sort.key === key && <span>{sort.dir === "asc" ? "↑" : "↓"}</span>}
    </button>
  );

  const dragHandle = (node: BundleNode) => (
    <span
      className={`flex h-5 w-4 shrink-0 items-center justify-center rounded text-[12px] cursor-grab active:cursor-grabbing`}
      style={{ color: "var(--ink-tertiary)" }}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", node.rel);
        e.dataTransfer.effectAllowed = "move";
        setDragRel(node.rel);
      }}
      onDragEnd={() => setDragRel(null)}
      title="拖动到其他目录，或放到条目上调整手动顺序"
      aria-label={`拖动 ${node.displayName}`}
    >
      ⠿
    </span>
  );

  /** v0.12.7：按可见栏顺序渲染行单元格（容器/条目共用，缺的栏不渲染） */
  const listCells = (node: BundleNode) => {
    const extra = extras[node.rel];
    const isContainer = node.nodeType === "container";
    const cells: Record<string, ReactNode> = {
      handle: isContainer ? (
        <span className="flex items-center justify-center opacity-70" style={{ color: "var(--accent)" }}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden>
            <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
          </svg>
        </span>
      ) : dragHandle(node),
      name: isContainer ? (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{node.displayName}</span>
          {kindBadge(node)}
        </span>
      ) : (
        <button className="flex min-w-0 items-center gap-2 text-left">
          <span className="shrink-0" style={{ color: "var(--accent)" }}>
            <FileTypeIcon fileName={node.defaultFacet?.rel ?? node.visualFacet?.rel ?? node.rel} />
          </span>
          <span className="min-w-0 truncate" title={extra?.citationKey ?? node.rel}>{node.displayName}</span>
          {kindBadge(node)}
        </button>
      ),
      related: isContainer ? (
        <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>{node.childCount} 项</span>
      ) : (
        <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }} title={extra?.relatedNotes.join("\n") || "没有关联笔记"}>
          {extra ? fmtCount(extra.relatedNotes.length) : "…"}
        </span>
      ),
      date: (
        <span className="text-[11px]" style={{ color: isContainer ? "var(--ink-tertiary)" : "var(--ink-secondary)" }} title={isContainer ? "" : (extra?.dateTitle ?? "")}>
          {isContainer ? "—" : (extra?.dateLabel ?? "…")}
        </span>
      ),
      authors: isContainer ? (
        <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>—</span>
      ) : (
        <span className="min-w-0 overflow-hidden">{authorBubbles(node)}</span>
      ),
      ops: isContainer ? <span /> : (
        <button className="icon-button shrink-0" onClick={(e) => openMenu(e, node)} title="更多操作" aria-label={`${node.displayName} 更多操作`}>
          <EllipsisIcon />
        </button>
      ),
    };
    return listColIds.map((id) => <span key={id} className="flex min-w-0 items-center">{cells[id]}</span>);
  };

  const menuRow = (label: string, onClick: () => void, danger = false) => (
    <button
      className="block w-full rounded px-2 py-1 text-left text-[12px] hover:opacity-80 disabled:opacity-40"
      style={{ color: danger ? "var(--rf-color-error)" : "var(--ink)" }}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
    >
      {label}
    </button>
  );

  const submitCreateDraft = async () => {
    if (!createDraft || createDraft.busy) return;
    const clean = createDraft.name
      .trim()
      .replace(/[\\/:*?"<>|]/g, " ")
      .replace(/\.md$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) {
      setCreateDraft({ ...createDraft, error: "请输入名称" });
      return;
    }
    setCreateDraft({ ...createDraft, busy: true, error: undefined });
    try {
      const body =
        createDraft.mode === "template"
          ? await noteTemplateSkeleton(createDraft.templateKind ?? "concept", clean)
          : "";
      // v0.13.29：新建即 bundle（<name>.md/ 目录 + 内层同名 md）
      const rel = await createBundle(root, dirRel, clean, body);
      await stampImportedMetadata(root, rel, kindForRel(rel), false);
      setCreateDraft(null);
      onMutate();
      onOpenFile(rel);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setCreateDraft({ ...createDraft, busy: false, error: msg });
      onError(`${createDraft.mode === "template" ? "新建模板笔记失败" : "新建失败"}：${msg}`);
    }
  };

  return (
    <div className="dir-gallery relative flex h-full min-h-0 flex-col" aria-label="Bundle 陈列">
      {/* 工具条：左内边距 40px，让位绝对定位的侧栏展开/收起按钮（与 .notion-tabs 同口径） */}
      <div className="flex shrink-0 items-center gap-2 border-b pl-[76px] pr-4 py-2" style={{ borderColor: "var(--hairline)" }}>
        <button className="icon-button" onClick={() => (dirRel ? onOpenGallery(parentRel) : onClose())} title={dirRel ? "上一级目录" : "关闭"} aria-label="返回">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>
        {/* v0.12.7：面包屑（AppFlowy 借鉴）——项目名 / 一级 / 二级，逐级点击直达 */}
        <nav className="flex min-w-0 flex-1 items-center gap-0.5 truncate text-[13px]" aria-label="目录路径">
          <button
            className="shrink-0 font-semibold hover:opacity-70"
            style={{ color: "var(--ink)" }}
            onClick={() => onOpenGallery("")}
            title="项目根目录"
          >
            {projectName}
          </button>
          {dirRel && dirRel.split("/").map((seg, i, arr) => {
            const rel = arr.slice(0, i + 1).join("/");
            const last = i === arr.length - 1;
            return (
              <span key={rel} className="flex min-w-0 items-center gap-0.5">
                <span style={{ color: "var(--ink-tertiary)" }}>/</span>
                {last ? (
                  <span className="truncate font-semibold" style={{ color: "var(--ink)" }} title={dirRel}>{seg}</span>
                ) : (
                  <button className="shrink-0 hover:opacity-70" style={{ color: "var(--ink-secondary)" }} onClick={() => onOpenGallery(rel)} title={rel}>{seg}</button>
                )}
              </span>
            );
          })}
          {!dirRel && <span className="truncate" style={{ color: "var(--ink-tertiary)" }}>（项目根目录）</span>}
        </nav>
        {/* v0.12.7：收藏当前目录（AppFlowy 页头 ☆ 借鉴）——与侧栏「收藏页面」互通 */}
        {dirRel && (
          <button
            className="icon-button shrink-0"
            onClick={toggleDirFav}
            title={favList.includes(dirRel) ? "取消收藏本目录" : "收藏本目录（侧栏「收藏页面」直达）"}
            aria-label={favList.includes(dirRel) ? "取消收藏本目录" : "收藏本目录"}
            aria-pressed={favList.includes(dirRel)}
          >
            {favList.includes(dirRel) ? (
              <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" style={{ color: "var(--rf-color-warning)" }} aria-hidden>
                <path d="M12 2.5l2.9 5.9 6.5.95-4.7 4.58 1.1 6.47L12 17.35l-5.8 3.05 1.1-6.47L2.6 9.35l6.5-.95Z" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden>
                <path d="M12 2.5l2.9 5.9 6.5.95-4.7 4.58 1.1 6.47L12 17.35l-5.8 3.05 1.1-6.47L2.6 9.35l6.5-.95Z" />
              </svg>
            )}
          </button>
        )}
        <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>{baseNodes.length} 项</span>
        <div className="dir-gallery-viewswitch shrink-0" style={{ borderColor: "var(--hairline)" }}>
          {(["list", "cards"] as const).map((v) => (
            <button
              key={v}
              className={`dir-gallery-viewswitch-btn${view === v ? " is-active" : ""}`}
              onClick={() => persistView({ view: v })}
              title={v === "list" ? "列表显示" : "卡片显示"}
            >
              {v === "list" ? "列表" : "卡片"}
            </button>
          ))}
        </div>
        {view === "list" && (
          <button
            className="icon-button shrink-0"
            onClick={(e) => { e.stopPropagation(); setColsPanelOpen((o) => !o); }}
            title="可见属性：显示 / 隐藏 / 排序列表栏"
            aria-pressed={colsPanelOpen}
            aria-label="可见属性"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
              <path d="M21 6h-7M10 6H3M21 12h-11M6 12H3M21 18h-5M12 18H3" />
              <circle cx="12" cy="6" r="2" />
              <circle cx="8" cy="12" r="2" />
              <circle cx="14" cy="18" r="2" />
            </svg>
          </button>
        )}
        <button
          className="dir-gallery-tool shrink-0"
          onClick={() => void importFilesIntoDir(root, dirRel, pdfEngine, hooks)}
          title="把 PDF/图像文件导入此目录（自动渲染为 Markdown）"
        >
          导入文件…
        </button>
        {noteKinds.length > 0 && (
          <>
            <select
              className="dir-gallery-tool shrink-0"
              value={noteKind}
              onChange={(e) => setNoteKind(e.target.value)}
              title="选择新笔记的类型：会生成对应章节骨架（type 写入 frontmatter）"
              aria-label="研究笔记类型"
            >
              {noteKinds.map((t) => (
                <option key={t.kind} value={t.kind}>
                  {t.label}笔记
                </option>
              ))}
            </select>
            <button
              className="dir-gallery-tool shrink-0"
              onClick={() => {
                const t = noteKinds.find((x) => x.kind === noteKind) ?? noteKinds[0];
                setCreateDraft({
                  mode: "template",
                  templateKind: t.kind,
                  templateLabel: t.label,
                  name: "",
                  busy: false,
                });
              }}
              title={`按「${noteKinds.find((x) => x.kind === noteKind)?.label ?? ""}」章节骨架创建研究笔记`}
            >
              + 模板笔记
            </button>
          </>
        )}
        <button
          className="dir-gallery-tool shrink-0"
          onClick={() => setCreateDraft({ mode: "blank", name: "", busy: false })}
          title="在此目录新建 Markdown 文件"
        >
          新建文件
        </button>
      </div>

      {/* v0.12.7：具名视图页签（AppFlowy 借鉴）——每个目录一组，各自记忆 显示方式/排序/栏配置；
          「默认」视图不可删除，其余单击切换、双击重命名、× 删除 */}
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-4 py-1" style={{ borderColor: "var(--hairline)" }} role="tablist" aria-label="目录视图">
        {(namedViews.length ? namedViews : [defaultViewFor(view)]).map((v) => (
          <span key={v.id} className={`rf-view-tab${v.id === activeViewId ? " is-active" : ""}`}>
            <button
              role="tab"
              aria-selected={v.id === activeViewId}
              className="max-w-32 truncate"
              onClick={() => activateView(v.id)}
              onDoubleClick={() => v.id !== DEFAULT_VIEW_ID && renameView(v.id)}
              title={v.id === DEFAULT_VIEW_ID ? "默认视图" : "单击切换；双击重命名"}
            >
              {v.name}
            </button>
            {v.id !== DEFAULT_VIEW_ID && (
              <button className="rf-view-tab-x" onClick={() => deleteView(v.id)} title={`删除视图「${v.name}」`} aria-label={`删除视图 ${v.name}`}>×</button>
            )}
          </span>
        ))}
        <button className="rf-view-tab" onClick={saveCurrentAsView} title="把当前的显示方式、排序、栏配置存成一个新视图">＋ 存为视图</button>
      </div>

      {/* 内容 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {baseNodes.length === 0 && (
          <p className="py-10 text-center text-[13px]" style={{ color: "var(--ink-secondary)" }}>
            这个目录还是空的——用右上角「导入文件…」把 PDF / 手写照片放进来。
          </p>
        )}

        {view === "list" ? (
          <div className="mx-auto max-w-5xl space-y-0.5">
            {/* v0.12.4：六栏定宽网格（栏宽可拖拽调整）；v0.12.7：栏可隐藏/排序，表头按可见栏动态生成 */}
            <div className="grid items-center gap-2 px-2 pb-1 text-[11px]" style={{ gridTemplateColumns: listGrid }}>
              {listColIds.map((id, i) => {
                if (id === "handle") return <span key={id} />;
                if (id === "ops") return <span key={id}>{sortHeader("手动", "manual")}</span>;
                const labels: Record<string, string> = { name: "引用名 / 名称", related: "关联笔记", date: "导入日期", authors: "作者" };
                const keys: Record<string, SortKey> = { name: "name", related: "related", date: "date", authors: "authors" };
                const next = listColIds[i + 1];
                const nextId = next && MIDDLE_COLS.includes(next) ? next : null;
                return <span key={id}>{colHeader(sortHeader(labels[id], keys[id]), id, nextId)}</span>;
              })}
            </div>
            {orderedNodes.map((node) => {
              if (node.nodeType === "container") {
                return (
                  <button
                    key={node.rel}
                    className={`sidebar-row grid w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] ${dropRel === node.rel ? "rf-drop-target" : ""}`}
                    style={{ color: "var(--ink)", gridTemplateColumns: listGrid }}
                    onClick={() => openNode(node)}
                    onDragOver={(e) => { if (dragRel && canMoveToDir(dragRel, node.rel)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setDropRel(node.rel); } }}
                    onDragLeave={() => setDropRel((r) => (r === node.rel ? null : r))}
                    onDrop={(e) => onDropIntoDir(e, node.rel)}
                    title={node.rel}
                  >
                    {listCells(node)}
                  </button>
                );
              }
              return (
                <div
                  key={node.rel}
                  className={`sidebar-row grid w-full items-center gap-2 rounded px-2 py-1.5 text-[13px] ${dragRel === node.rel ? "opacity-60" : ""}`}
                  style={{ color: "var(--ink)", gridTemplateColumns: listGrid }}
                  onClick={() => openNode(node)}
                  onDragOver={(e) => { if (dragRel) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } }}
                  onDrop={(e) => onDropNode(e, node)}
                  title={node.rel}
                >
                  {listCells(node)}
                </div>
              );
            })}
            {/* v0.12.7：行内「就地导入」（AppFlowy 借鉴）——列表底部常驻虚线占位行 */}
            <button
              className="mt-1 grid w-full items-center gap-2 rounded border border-dashed px-2 py-1.5 text-left text-[12px]"
              style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)", gridTemplateColumns: listGrid }}
              onClick={() => void importFilesIntoDir(root, dirRel, pdfEngine, hooks)}
              title="把 PDF/图像文件导入此目录（自动渲染为 Markdown）"
            >
              <span />
              <span className="truncate">＋ 导入文件到此处…</span>
            </button>
          </div>
        ) : (
          <div className="mx-auto grid max-w-5xl grid-cols-2 items-start gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {orderedNodes.map((node) => {
              if (node.nodeType === "container") {
                // v0.12.3：容器卡片与条目卡片同构（封面角标 + 标题 + 信息行），目录角标取代 facet 气泡
                return (
                  <button key={node.rel} className={`rf-gallery-card flex flex-col text-left ${dropRel === node.rel ? "rf-drop-target" : ""}`} onClick={() => openNode(node)}
                    onDragOver={(e) => { if (dragRel && canMoveToDir(dragRel, node.rel)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setDropRel(node.rel); } }}
                    onDragLeave={() => setDropRel((r) => (r === node.rel ? null : r))}
                    onDrop={(e) => onDropIntoDir(e, node.rel)} title={node.rel}>
                    <span className="relative block h-28 w-full shrink-0" style={{ background: "color-mix(in oklab, var(--accent) 7%, transparent)", color: "var(--accent)" }}>
                      <span className="absolute inset-0 flex items-center justify-center">
                        <svg viewBox="0 0 16 16" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden>
                          <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
                        </svg>
                      </span>
                      <span className="rf-gallery-card-label absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]">
                        目录 · {node.childCount} 项
                      </span>
                    </span>
                    <span className="flex min-h-0 flex-1 flex-col px-2 py-1.5">
                      <span className="truncate text-[12px] font-medium" style={{ color: "var(--ink)" }}>{node.displayName}</span>
                      <span className="mt-0.5 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>目录 · {node.childCount} 项</span>
                    </span>
                  </button>
                );
              }
              const n = node.facets.length;
              const fl = flips[node.rel];
              const spin = fl?.spin ?? 0;
              const backUp = spin % 2 === 1;
              const frontIndex = fl ? fl.front : 0;
              const backIndex = fl ? fl.back : (n ? 1 % n : 0);
              const front = n ? node.facets[frontIndex % n] : null;
              const back = n ? node.facets[backIndex % n] : null;
              // 下一次翻转落到的正是当前背对用户的那一面
              const incoming = n ? node.facets[((backUp ? backIndex : frontIndex) + 1) % n] : null;
              return (
                <div key={node.rel} className={`rf-flip ${backUp ? "is-flipped" : ""} ${dragRel === node.rel ? "opacity-60" : ""}`}
                  draggable
                  onDragStart={(e) => { e.dataTransfer.setData("text/plain", node.rel); e.dataTransfer.effectAllowed = "move"; setDragRel(node.rel); }}
                  onDragEnd={() => { setDragRel(null); setDropRel(null); }}>
                  <div className="rf-flip-inner" style={{ transform: `rotateY(${spin * 180}deg)` }}>
                    {/* 正面（spin 偶数时朝向用户）；整卡 A4 高：上 3/4 缩略图，下 1/4 文献信息 */}
                    <div className="rf-flip-face rf-gallery-card w-full text-left" style={{ display: "grid", gridTemplateRows: "62fr 38fr", aspectRatio: "210 / 297" }}>
                      <div className="relative min-h-0 w-full overflow-hidden">
                        <button className="absolute inset-0 block text-left" onClick={() => openFacetAt(node, frontIndex)} title={front ? front.rel : node.rel}>
                          <FacetThumb root={root} facet={front} node={node} />
                        </button>
                        {front && (
                          <span className="rf-gallery-card-label absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]">
                            {front.label} · {n ? (frontIndex % n) + 1 : 0}/{n}
                          </span>
                        )}
                        <button
                          className="rf-card-fab absolute right-1 top-1"
                          onClick={(e) => { e.stopPropagation(); flipNext(node); }}
                          disabled={n < 2}
                          title={n < 2 ? "只有一个 facet" : `翻到 ${incoming?.label ?? "下一面"}`}
                          aria-label={`${node.displayName} 翻到下一面`}
                        >
                          <LayersIcon />
                        </button>
                      </div>
                      <div className="flex min-h-0 flex-col overflow-hidden px-2 py-1.5">
                        {front && <p className="truncate text-[9px]" style={{ color: "var(--ink-tertiary)" }}>{front.rel.split("/").pop()}</p>}
                        <button className="min-w-0 text-left" onClick={() => openNode(node)} title={node.rel}>
                          <p className="truncate text-[12px] font-medium" style={{ color: "var(--ink)" }}>{node.displayName}</p>
                        </button>
                        {/* @slug 气泡与右侧省略号同一行 */}
                        <div className="mt-0.5 flex min-h-0 items-center gap-1">
                          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">{slugChips(node)}</div>
                          <button className="icon-button h-4 w-4 shrink-0" onClick={(e) => openMenu(e, node)} title="更多操作" aria-label={`${node.displayName} 更多操作`}>
                            <EllipsisIcon />
                          </button>
                        </div>
                        <p className="mt-0.5 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{infoLine(node)}</p>
                      </div>
                    </div>

                    {/* 背面（spin 奇数时朝向用户；与正面同构，整卡 A4 高） */}
                    <div className="rf-flip-face rf-flip-back rf-gallery-card w-full text-left" style={{ display: "grid", gridTemplateRows: "62fr 38fr", aspectRatio: "210 / 297" }}>
                      <div className="relative min-h-0 w-full overflow-hidden">
                        <button className="absolute inset-0 block text-left" onClick={() => openFacetAt(node, backIndex)} title={back ? back.rel : node.rel}>
                          <FacetThumb root={root} facet={back} node={node} />
                        </button>
                        {back && (
                          <span className="rf-gallery-card-label absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]">
                            {back.label} · {n ? (backIndex % n) + 1 : 0}/{n}
                          </span>
                        )}
                        <button
                          className="rf-card-fab absolute right-1 top-1"
                          onClick={(e) => { e.stopPropagation(); flipNext(node); }}
                          disabled={n < 2}
                          title={n < 2 ? "只有一个 facet" : `翻到 ${incoming?.label ?? "下一面"}`}
                          aria-label={`${node.displayName} 翻到下一面`}
                        >
                          <LayersIcon />
                        </button>
                      </div>
                      <div className="flex min-h-0 flex-col overflow-hidden px-2 py-1.5">
                        {back && <p className="truncate text-[9px]" style={{ color: "var(--ink-tertiary)" }}>{back.rel.split("/").pop()}</p>}
                        <button className="min-w-0 text-left" onClick={() => openNode(node)} title={node.rel}>
                          <p className="truncate text-[12px] font-medium" style={{ color: "var(--ink)" }}>{node.displayName}</p>
                        </button>
                        <div className="mt-0.5 flex min-h-0 items-center gap-1">
                          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">{slugChips(node)}</div>
                          <button className="icon-button h-4 w-4 shrink-0" onClick={(e) => openMenu(e, node)} title="更多操作" aria-label={`${node.displayName} 更多操作`}>
                            <EllipsisIcon />
                          </button>
                        </div>
                        <p className="mt-0.5 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{infoLine(node)}</p>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 统一省略号菜单 */}
      {menu && (
        <div
          className="fixed z-50 max-h-80 min-w-52 overflow-y-auto rounded-lg border p-1 shadow-xl"
          style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 320), borderColor: "var(--hairline)", background: "var(--bg-card)" }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <p className="px-2 py-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{menu.node.displayName}</p>
          {menu.node.nodeType === "container" ? (
            <>
              {menuRow("进入目录", () => { setMenu(null); onOpenGallery(menu.node.rel); })}
              {menuRow("移到回收站", () => { if (menu.node) void trashNode(menu.node); }, true)}
            </>
          ) : (
            <>
              <p className="px-2 pt-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>打开 facet</p>
              {menu.node.facets.map((f) => menuRow(`${f.label} — ${childNameOf(f.rel)}`, () => { setMenu(null); onOpenFile(f.rel); }))}
              {menu.node.aux.length > 0 && <p className="px-2 pt-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>辅助文件</p>}
              {menu.node.aux.slice(0, 5).map((a) => menuRow(`${a.label} — ${childNameOf(a.rel)}`, () => { setMenu(null); onOpenFile(a.rel); }))}
              {menu.node.aux.length > 5 && menuRow(`其余 ${menu.node.aux.length - 5} 个辅助文件…`, () => { setMenu(null); setDrawerNode(menu.node); })}
              <div className="my-1 border-t" style={{ borderColor: "var(--hairline)" }} />
              {menu.node.facets.map((f) => (
                <button key={f.id} className="block w-full rounded px-2 py-1 text-left text-[12px] hover:opacity-80" style={{ color: "var(--ink)" }} onClick={(e) => { e.stopPropagation(); setMenu(null); void exportFiles(menu.node, [f.rel]); }}>
                  导出 {f.label}
                </button>
              ))}
              {menuRow("重命名…", () => {
                const current = menu.node;
                setMenu(null);
                const name = window.prompt("条目名称", current.name);
                if (!name?.trim() || name.trim() === current.name) return;
                void projRename(root, current.rel, name.trim())
                  .then(async () => {
                    // v0.12.26：notes bundle 改名后主文件与目录 stem 重新对齐（幂等）
                    if (current.kind === "note" && current.isDir) await notesNormalize(root).catch(() => 0);
                    onMutate();
                    onInfo(`已重命名为 ${name.trim()}`);
                  })
                  .catch((error) => onError(`重命名失败：${String(error)}`));
              })}
              {menuRow("导出全部内容", () => { setMenu(null); void exportNodeAll(menu.node); })}
              {menuRow("查看 Bundle 内容", () => { setMenu(null); setDrawerNode(menu.node); })}
              <div className="my-1 border-t" style={{ borderColor: "var(--hairline)" }} />
              {menuRow("移到回收站", () => { if (menu.node) void trashNode(menu.node); }, true)}
            </>
          )}
        </div>
      )}

      {/* 「可见属性」面板（AppFlowy 借鉴）：眼睛切隐藏、↑↓ 调顺序、重置 */}
      {colsPanelOpen && (
        <div
          className="fixed z-50 w-60 rounded-lg border p-1.5 shadow-xl"
          style={{ top: 96, right: 16, borderColor: "var(--hairline)", background: "var(--bg-card)" }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <p className="px-1.5 py-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>可见属性（只影响本目录的列表模式）</p>
          {(["name", ...ALL_MIDDLE] as const).map((id) => {
            const labels: Record<string, string> = { name: "引用名 / 名称", related: "关联笔记", date: "导入日期", authors: "作者" };
            const hidden = colHiddenSet.has(id);
            const isName = id === "name";
            return (
              <div key={id} className="flex items-center gap-1 rounded px-1 py-1 text-[12px]" style={{ color: "var(--ink)" }}>
                <span className="flex-1 truncate">{labels[id]}</span>
                {!isName && (
                  <span className="flex items-center">
                    <button className="icon-button h-4 w-4" onClick={() => moveCol(id, -1)} title="上移" aria-label={`${labels[id]} 上移`}>↑</button>
                    <button className="icon-button h-4 w-4" onClick={() => moveCol(id, 1)} title="下移" aria-label={`${labels[id]} 下移`}>↓</button>
                  </span>
                )}
                <button
                  className="icon-button h-4 w-4"
                  disabled={isName}
                  onClick={() => toggleColHidden(id)}
                  title={isName ? "名称栏不可隐藏" : hidden ? "显示此栏" : "隐藏此栏"}
                  aria-label={`${labels[id]} ${hidden ? "显示" : "隐藏"}`}
                  aria-pressed={!hidden}
                >
                  {hidden ? <EyeOffIcon /> : <EyeIcon />}
                </button>
              </div>
            );
          })}
          <div className="mt-1 border-t pt-1" style={{ borderColor: "var(--hairline)" }}>
            <button className="block w-full rounded px-2 py-1 text-left text-[12px] hover:opacity-80" style={{ color: "var(--ink-secondary)" }} onClick={resetCols}>重置栏配置与顺序</button>
          </div>
        </div>
      )}

      {/* Bundle 内容抽屉：facets / aux 分组，可打开或逐项导出 */}
      {drawerNode && (
        <aside className="absolute bottom-3 right-3 top-14 z-40 w-[320px] max-w-[calc(100%-24px)] overflow-hidden rounded-xl border shadow-2xl" style={{ borderColor: "var(--hairline)", background: "var(--bg-card)" }}>
          <div className="flex items-center gap-2 border-b px-3 py-2" style={{ borderColor: "var(--hairline)" }}>
            <p className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: "var(--ink)" }}>{drawerNode.displayName}</p>
            <button className="icon-button" onClick={() => setDrawerNode(null)} title="关闭" aria-label="关闭内容抽屉">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
          <div className="max-h-full overflow-y-auto p-2">
            <p className="px-1 py-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>Facets（{drawerNode.facets.length}）</p>
            {drawerNode.facets.map((f) => (
              <div key={f.id} className="flex items-center gap-1 rounded px-1 py-1 text-[12px]" style={{ color: "var(--ink)" }}>
                <span className="shrink-0" style={{ color: "var(--accent)" }}><FileTypeIcon fileName={f.rel} /></span>
                <div className="min-w-0 flex-1">
                  <p className="truncate">{f.label}</p>
                  <p className="truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{f.rel}</p>
                </div>
                <button className="rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} onClick={() => onOpenFile(f.rel)}>打开</button>
                <button className="rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} onClick={() => void exportFiles(drawerNode, [f.rel])}>导出</button>
              </div>
            ))}
            <p className="px-1 py-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>Auxiliary（{drawerNode.aux.length}）</p>
            {drawerNode.aux.length === 0 && <p className="px-1 pb-2 text-[11px]" style={{ color: "var(--ink-tertiary)" }}>没有辅助文件。</p>}
            {drawerNode.aux.map((a) => (
              <div key={a.id} className="flex items-center gap-1 rounded px-1 py-1 text-[12px]" style={{ color: "var(--ink)" }}>
                <span className="shrink-0 opacity-70"><FileTypeIcon fileName={a.rel} /></span>
                <div className="min-w-0 flex-1">
                  <p className="truncate">{a.label} — {childNameOf(a.rel)}</p>
                  <p className="truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{a.rel}</p>
                </div>
                <button className="rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} onClick={() => onOpenFile(a.rel)}>打开</button>
                <button className="rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} onClick={() => void exportFiles(drawerNode, [a.rel])}>导出</button>
              </div>
            ))}
            <div className="mt-2 flex gap-1 border-t pt-2" style={{ borderColor: "var(--hairline)" }}>
              <button className="flex-1 rounded border px-2 py-1 text-[11px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} onClick={() => void exportNodeAll(drawerNode)}>导出全部内容</button>
            </div>
          </div>
        </aside>
      )}

      {undoNotice && (
        <div className="rf-undo-toast" role="status">
          <span>{undoNotice.text}</span>
          <button
            className="rf-undo-toast-btn"
            onClick={() => {
              if (undoNotice.busy) return;
              setUndoNotice({ ...undoNotice, busy: true });
              void undoNotice.undo().catch((e) => onError(`撤销失败：${e instanceof Error ? e.message : String(e)}`)).finally(() => setUndoNotice(null));
            }}
          >
            撤销
          </button>
        </div>
      )}

      {createDraft && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/30 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !createDraft.busy) setCreateDraft(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !createDraft.busy) {
              e.stopPropagation();
              setCreateDraft(null);
            }
          }}
        >
          <form
            className="w-full max-w-[420px] rounded-xl border p-4 shadow-2xl"
            style={{ borderColor: "var(--hairline)", background: "var(--bg-card)" }}
            role="dialog"
            aria-modal="true"
            aria-label={createDraft.mode === "template" ? "新建模板笔记" : "新建 Markdown 文件"}
            onSubmit={(e) => {
              e.preventDefault();
              void submitCreateDraft();
            }}
          >
            <p className="text-[14px] font-semibold" style={{ color: "var(--ink)" }}>
              {createDraft.mode === "template"
                ? `新建「${createDraft.templateLabel ?? "研究"}」笔记`
                : "新建 Markdown 文件"}
            </p>
            <p className="mt-1 text-[11px]" style={{ color: "var(--ink-tertiary)" }}>
              位置：{dirRel || "项目根目录"}；名称也是文件名，自动补 .md。
            </p>
            <input
              autoFocus
              className="mt-3 w-full rounded-md border px-2 py-1.5 text-[13px] outline-none focus:ring-1"
              style={{ borderColor: "var(--hairline)", background: "var(--bg)", color: "var(--ink)" }}
              value={createDraft.name}
              disabled={createDraft.busy}
              placeholder={createDraft.mode === "template" ? "例如：Schouten 括号的局部性" : "例如：想法.md"}
              onChange={(e) => setCreateDraft({ ...createDraft, name: e.target.value, error: undefined })}
            />
            {createDraft.error && (
              <p role="alert" className="mt-2 text-[11px]" style={{ color: "var(--rf-color-error)" }}>
                {createDraft.error}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="rounded-md border px-3 py-1 text-[12px]"
                style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
                disabled={createDraft.busy}
                onClick={() => setCreateDraft(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-md px-3 py-1 text-[12px] font-medium"
                style={{ background: "var(--accent)", color: "var(--bg)" }}
                disabled={createDraft.busy}
              >
                {createDraft.busy ? "创建中…" : "创建"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
