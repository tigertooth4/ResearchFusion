import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  bundleExport,
  bundleExportSelection,
  imageDataUrl,
  mediaDataUrl,
  pdfDataUrl,
  pickFolder,
  projList,
  projWrite,
} from "../lib/bridge";
import { importFilesIntoDir } from "../lib/importFlow";
import { bundleNodes, kindForRel, type BundleFacet, type BundleNode } from "../lib/bundleModel";
import {
  computeRelatedNotes,
  loadBundleExtra,
  readViewState,
  stampImportedMetadata,
  writeViewState,
  type BundleExtra,
  type SortKey,
  type ViewMode,
} from "../lib/bundleMeta";
import { renderMdHtml, hydrateImages } from "../lib/markdownRender";
import { splitFrontMatter } from "../lib/frontMatter";
import type { FsItem, PdfEngine } from "../lib/types";
import FileTypeIcon from "./FileTypeIcon";

// —— v0.12.1：第二阶段——元数据 / 完整列表 / 排序拖曳 / Markdown 与视频缩略图 / 任意 facets 顺序翻卡。

const VIEW_KEY = "researchfusion.galleryView"; // 无 .rfview.json 时的全局回退

function loadGlobalView(): ViewMode {
  return localStorage.getItem(VIEW_KEY) === "cards" ? "cards" : "list";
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

/** v0.11.96 起：PDF 首页缩略图（pdf.js 渲染），模块级缓存。 */
const pdfThumbCache = new Map<string, Promise<string | null>>();

function pdfThumb(root: string, rel: string): Promise<string | null> {
  const key = `${root}::${rel}`;
  let cached = pdfThumbCache.get(key);
  if (!cached) {
    cached = (async () => {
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

/** Markdown facet 真渲染缩略图（复用正文渲染管线；只读、懒加载、按 rel+mtime 缓存）。 */
function MarkdownThumb({ root, rel, mtime }: { root: string; rel: string; mtime?: number }) {
  const [text, setText] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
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
    return renderMdHtml(splitFrontMatter(text).body, { promoteEnv: false });
  }, [text]);
  useEffect(() => {
    const el = ref.current;
    if (el && html) void hydrateImages(el, root, rel).catch(() => {});
  }, [html, root, rel]);
  if (!html) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1" style={{ background: "color-mix(in oklab, var(--accent) 8%, transparent)", color: "var(--accent)" }}>
        <span className="scale-[1.8]"><FileTypeIcon fileName={rel} /></span>
        <span className="text-[10px]">Markdown</span>
      </div>
    );
  }
  return <div ref={ref} className="rf-md-thumb md-preview" dangerouslySetInnerHTML={{ __html: html }} />;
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
  if (url) return <img src={url} alt="" className="h-full w-full object-cover" draggable={false} />;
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
      void pdfThumb(root, facet.rel).then((u) => {
        if (!dead && u) setUrl(u);
      });
    }
    return () => {
      dead = true;
    };
  }, [root, facet]);
  if (url) return <img src={url} alt="" className="h-full w-full object-cover" draggable={false} />;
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
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "manual", dir: "asc" });
  const [manualOrder, setManualOrder] = useState<string[]>([]);
  const [extras, setExtras] = useState<Record<string, BundleExtra>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; node: BundleNode } | null>(null);
  const [drawerNode, setDrawerNode] = useState<BundleNode | null>(null);
  const [dragRel, setDragRel] = useState<string | null>(null);
  // v0.12.6：翻卡改为「每次点击只转 180°」——spin 累计半圈数（偶数正面 / 奇数背面），
  // front/back 分别记录两面当前摆放的 facet 序号；隐藏那面始终是「可见面 + 1」，
  // 翻转完成后只在隐藏面换上下一张，可见内容不跳变。
  const [flips, setFlips] = useState<Record<string, { spin: number; front: number; back: number }>>({});
  const flippingRef = useRef<Set<string>>(new Set());

  // v0.12.4：列表模式各栏宽度可拖拽调整（px 定宽六栏：拖动柄 | 名称 | 关联 | 日期 | 作者 | 操作，
  // 拖的是栏间分界，左右两栏一增一减保持总宽不变；宽度持久化到 localStorage）
  const LIST_COLS_KEY = "researchfusion.dirGallery.listCols";
  const LIST_COLS_MIN = [24, 120, 56, 70, 80, 32];
  const LIST_COLS_DEFAULT = [24, 280, 96, 116, 220, 32];
  const loadListCols = (): number[] => {
    try {
      const raw = localStorage.getItem(LIST_COLS_KEY);
      if (raw) {
        const p = JSON.parse(raw) as unknown;
        if (Array.isArray(p) && p.length === 6 && p.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)) {
          return (p as number[]).map((n, i) => Math.max(n, LIST_COLS_MIN[i]));
        }
      }
    } catch { /* 坏数据忽略 */ }
    return [...LIST_COLS_DEFAULT];
  };
  const [listCols, setListCols] = useState<number[]>(loadListCols);
  const listColsRef = useRef(listCols);
  listColsRef.current = listCols;
  const [colDragIndex, setColDragIndex] = useState<number | null>(null);
  const colDragRef = useRef<{ index: number; startX: number; start: number[] } | null>(null);
  const listGrid = listCols.map((w) => `${w}px`).join(" ");
  const onColHandleDown = (e: ReactPointerEvent<HTMLSpanElement>, index: number) => {
    e.preventDefault();
    e.stopPropagation();
    colDragRef.current = { index, startX: e.clientX, start: listColsRef.current };
    setColDragIndex(index);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onColHandleMove = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const d = colDragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const i = d.index;
    const lo = LIST_COLS_MIN[i];
    const hi = d.start[i] + d.start[i + 1] - LIST_COLS_MIN[i + 1];
    const next = [...d.start];
    next[i] = Math.min(Math.max(d.start[i] + dx, lo), hi);
    next[i + 1] = d.start[i] + d.start[i + 1] - next[i];
    setListCols(next);
  };
  const onColHandleUp = () => {
    if (!colDragRef.current) return;
    colDragRef.current = null;
    setColDragIndex(null);
    try { localStorage.setItem(LIST_COLS_KEY, JSON.stringify(listColsRef.current)); } catch { /* 私密模式 */ }
  };
  /** 表头单元：包一层 relative 并在右缘放拖拽柄（栏间分界 i = 1..4，操作栏不可拖） */
  const colHeader = (node: ReactNode, index: number) => (
    <span className="relative flex min-w-0 items-center self-stretch">
      {node}
      <span
        className={`rf-col-resize${colDragIndex === index ? " is-dragging" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整栏宽"
        onPointerDown={(e) => onColHandleDown(e, index)}
        onPointerMove={onColHandleMove}
        onPointerUp={onColHandleUp}
        onPointerCancel={onColHandleUp}
      />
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

  // 每个目录的 .rfview.json：视图 / 排序 / 手动顺序
  useEffect(() => {
    let dead = false;
    setView(loadGlobalView());
    setSort({ key: "manual", dir: "asc" });
    setManualOrder([]);
    void readViewState(root, dirRel).then((state) => {
      if (dead || !state) return;
      if (state.view) setView(state.view);
      if (state.sort) setSort(state.sort);
      if (state.order) setManualOrder(state.order);
    });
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

  const persistView = (next: { view?: ViewMode; sort?: typeof sort; order?: string[] }) => {
    const state = {
      view: next.view ?? view,
      sort: next.sort ?? sort,
      order: next.order ?? manualOrder,
    };
    if (state.view !== view) setView(state.view);
    if (state.sort !== sort) setSort(state.sort);
    if (state.order !== manualOrder) setManualOrder(state.order);
    void writeViewState(root, dirRel, state).catch(() => {});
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
    if (f) onOpenFile(f.rel);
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
      className={`flex h-5 w-4 shrink-0 items-center justify-center rounded text-[12px] ${sort.key === "manual" ? "cursor-grab active:cursor-grabbing" : "opacity-35"}`}
      style={{ color: "var(--ink-tertiary)" }}
      draggable={sort.key === "manual"}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", node.rel);
        e.dataTransfer.effectAllowed = "move";
        setDragRel(node.rel);
      }}
      onDragEnd={() => setDragRel(null)}
      title={sort.key === "manual" ? "拖动手动排序" : "先点击「手动」恢复手动排序"}
      aria-label={`拖动 ${node.displayName}`}
    >
      ⠿
    </span>
  );

  const menuRow = (label: string, onClick: () => void, danger = false) => (
    <button
      className="block w-full rounded px-2 py-1 text-left text-[12px] hover:opacity-80 disabled:opacity-40"
      style={{ color: danger ? "#c2410c" : "var(--ink)" }}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
    >
      {label}
    </button>
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col" aria-label="Bundle 陈列">
      {/* 工具条 */}
      <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2" style={{ borderColor: "var(--hairline)" }}>
        <button className="icon-button" onClick={() => (dirRel ? onOpenGallery(parentRel) : onClose())} title={dirRel ? "上一级目录" : "关闭"} aria-label="返回">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: "var(--ink)" }} title={dirRel}>
          {dirRel ? dirName : `${projectName}（项目根目录）`}
        </span>
        <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>{baseNodes.length} 项</span>
        <div className="flex items-center rounded-md border p-0.5" style={{ borderColor: "var(--hairline)" }}>
          {(["list", "cards"] as const).map((v) => (
            <button
              key={v}
              className="rounded px-2 py-0.5 text-[11px]"
              style={view === v ? { background: "color-mix(in srgb, var(--accent) 15%, transparent)", color: "var(--accent)" } : { color: "var(--ink-secondary)" }}
              onClick={() => persistView({ view: v })}
              title={v === "list" ? "列表显示" : "卡片显示"}
            >
              {v === "list" ? "列表" : "卡片"}
            </button>
          ))}
        </div>
        <button
          className="rounded-md border px-2 py-0.5 text-[11px]"
          style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
          onClick={() => void importFilesIntoDir(root, dirRel, pdfEngine, hooks)}
          title="把 PDF/图像文件导入此目录（自动渲染为 Markdown）"
        >
          导入文件…
        </button>
        <button
          className="rounded-md border px-2 py-0.5 text-[11px]"
          style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
          onClick={() => {
            const name = window.prompt("新建 Markdown 文件名（如 想法.md）：", "");
            if (!name?.trim()) return;
            const rel = dirRel ? `${dirRel}/${name.trim()}` : name.trim();
            void (async () => {
              try {
                await projWrite(root, rel, "");
                await stampImportedMetadata(root, rel, kindForRel(rel), false);
                onMutate();
                onOpenFile(rel);
              } catch (e) {
                onError(`新建失败：${e instanceof Error ? e.message : String(e)}`);
              }
            })();
          }}
          title="在此目录新建 Markdown 文件"
        >
          新建文件
        </button>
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
            {/* v0.12.4：六栏定宽网格（listCols 可拖拽调整），表头右缘带拖拽柄 */}
            <div className="grid items-center gap-2 px-2 pb-1 text-[11px]" style={{ gridTemplateColumns: listGrid }}>
              <span />
              {sortHeader("引用名 / 名称", "name")}
              {colHeader(sortHeader("关联笔记", "related"), 2)}
              {colHeader(sortHeader("导入日期", "date"), 3)}
              {colHeader(sortHeader("作者", "authors"), 4)}
              {sortHeader("手动", "manual")}
            </div>
            {orderedNodes.map((node) => {
              const extra = extras[node.rel];
              if (node.nodeType === "container") {
                return (
                  <button key={node.rel} className="sidebar-row grid w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px]" style={{ color: "var(--ink)", gridTemplateColumns: listGrid }} onClick={() => openNode(node)} title={node.rel}>
                    <span className="flex items-center justify-center opacity-70" style={{ color: "var(--accent)" }}>
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden>
                        <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
                      </svg>
                    </span>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate">{node.displayName}</span>
                      {kindBadge(node)}
                    </span>
                    <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>{node.childCount} 项</span>
                    <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>—</span>
                    <span className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>—</span>
                    <span />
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
                  {dragHandle(node)}
                  <button className="flex min-w-0 items-center gap-2 text-left">
                    <span className="shrink-0" style={{ color: "var(--accent)" }}>
                      <FileTypeIcon fileName={node.defaultFacet?.rel ?? node.visualFacet?.rel ?? node.rel} />
                    </span>
                    <span className="min-w-0 truncate" title={extra?.citationKey ?? node.rel}>{node.displayName}</span>
                    {kindBadge(node)}
                  </button>
                  <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }} title={extra?.relatedNotes.join("\n") || "没有关联笔记"}>
                    {extra ? fmtCount(extra.relatedNotes.length) : "…"}
                  </span>
                  <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }} title={extra?.dateTitle ?? ""}>{extra?.dateLabel ?? "…"}</span>
                  <span className="min-w-0 overflow-hidden">{authorBubbles(node)}</span>
                  <button className="icon-button shrink-0" onClick={(e) => openMenu(e, node)} title="更多操作" aria-label={`${node.displayName} 更多操作`}>
                    <EllipsisIcon />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="mx-auto grid max-w-5xl grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {orderedNodes.map((node) => {
              if (node.nodeType === "container") {
                // v0.12.3：容器卡片与条目卡片同构（封面角标 + 标题 + 信息行），目录角标取代 facet 气泡
                return (
                  <button key={node.rel} className="rf-gallery-card flex flex-col text-left" onClick={() => openNode(node)} title={node.rel}>
                    <span className="relative block h-28 w-full shrink-0" style={{ background: "color-mix(in oklab, var(--accent) 7%, transparent)", color: "var(--accent)" }}>
                      <span className="absolute inset-0 flex items-center justify-center">
                        <svg viewBox="0 0 16 16" width="36" height="36" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden>
                          <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
                        </svg>
                      </span>
                      <span className="absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]" style={{ background: "rgba(20,20,20,.55)", color: "#fff" }}>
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
                <div key={node.rel} className={`rf-flip ${backUp ? "is-flipped" : ""}`}>
                  <div className="rf-flip-inner" style={{ transform: `rotateY(${spin * 180}deg)` }}>
                    {/* 正面（spin 偶数时朝向用户） */}
                    <div className="rf-flip-face rf-gallery-card flex w-full flex-col text-left">
                      <div className="relative h-28 w-full shrink-0 overflow-hidden">
                        <button className="absolute inset-0 block text-left" onClick={() => openFacetAt(node, frontIndex)} title={front ? front.rel : node.rel}>
                          <FacetThumb root={root} facet={front} node={node} />
                        </button>
                        {front && (
                          <span className="absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]" style={{ background: "rgba(20,20,20,.55)", color: "#fff" }}>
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
                      <div className="flex min-h-0 flex-1 flex-col px-2 py-1.5">
                        <button className="min-w-0 text-left" onClick={() => openNode(node)} title={node.rel}>
                          <p className="truncate text-[12px] font-medium" style={{ color: "var(--ink)" }}>{node.displayName}</p>
                        </button>
                        {/* @slug 气泡与右侧省略号同一行 */}
                        <div className="mt-0.5 flex items-center gap-1">
                          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">{slugChips(node)}</div>
                          <button className="icon-button h-4 w-4 shrink-0" onClick={(e) => openMenu(e, node)} title="更多操作" aria-label={`${node.displayName} 更多操作`}>
                            <EllipsisIcon />
                          </button>
                        </div>
                        <p className="mt-0.5 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>{infoLine(node)}</p>
                      </div>
                    </div>

                    {/* 背面（spin 奇数时朝向用户；与正面同构） */}
                    <div className="rf-flip-face rf-flip-back rf-gallery-card flex flex-col">
                      <div className="relative h-28 w-full shrink-0 overflow-hidden">
                        <button className="absolute inset-0 block text-left" onClick={() => openFacetAt(node, backIndex)} title={back ? back.rel : node.rel}>
                          <FacetThumb root={root} facet={back} node={node} />
                        </button>
                        {back && (
                          <span className="absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px]" style={{ background: "rgba(20,20,20,.55)", color: "#fff" }}>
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
                      <div className="flex min-h-0 flex-1 flex-col px-2 py-1.5">
                        <button className="min-w-0 text-left" onClick={() => openNode(node)} title={node.rel}>
                          <p className="truncate text-[12px] font-medium" style={{ color: "var(--ink)" }}>{node.displayName}</p>
                        </button>
                        <div className="mt-0.5 flex items-center gap-1">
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
            menuRow("进入目录", () => { setMenu(null); onOpenGallery(menu.node.rel); })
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
              {menuRow("导出全部内容", () => { setMenu(null); void exportNodeAll(menu.node); })}
              {menuRow("查看 Bundle 内容", () => { setMenu(null); setDrawerNode(menu.node); })}
            </>
          )}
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
    </div>
  );
}
