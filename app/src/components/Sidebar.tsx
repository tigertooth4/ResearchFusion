import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  isTauri,
  bibtexConsolidate,
  convertAudit,
  imageEnhance,
  imageOcrSmart,
  ocrImportedGroup,
  handwritingImport,
  indexRebuild,
  normalizeLibraryNames,
  gitSnapshot,
  pdfConvert,
  refsPull,
  noteRefsPull,
  loadZotWebConfig,
  projList,
  projMkdir,
  projRemove,
  projRename,
  projWrite,
  projDuplicate,
  revealInFinder,
  refsSync,
} from "../lib/bridge";
import { emitOcrDone } from "../lib/proofreadBus";
import type { RecentFile } from "../lib/recentFiles";
import { invalidateMentionCache } from "./PaperReader";
import { convertFinish, convertProgress, convertStart, emitPdfConverted } from "../lib/convertBus";
import type { FsItem, PdfEngine, ProjectMeta } from "../lib/types";
import TablerIcon from "./TablerIcon";
import FileTypeIcon from "./FileTypeIcon";
import { tablerName } from "../lib/projectAppearance";

// —— 收藏（按项目根目录持久化到 localStorage） ——
const FAV_KEY = "researchfusion.favorites.v1";

/** 显示隐藏文件开关（v0.10.53）：默认不显示以 . 开头的文件（OCR 中间产物），可随时切换 */
const SHOW_HIDDEN_KEY = "researchfusion.showHidden";
function loadShowHidden(): boolean {
  return localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
}

function loadFavs(): Record<string, string[]> {
  try {
    return JSON.parse(localStorage.getItem(FAV_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function saveFavs(all: Record<string, string[]>) {
  localStorage.setItem(FAV_KEY, JSON.stringify(all));
}

interface Props {
  projects: ProjectMeta[];
  activeRoot: string | null;
  collapsed: boolean;
  /** v0.11.89：悬浮停靠坞常驻后，「新建文件」需要先把折叠的侧栏展开（内联输入在树里） */
  onRevealSidebar: () => void;
  onSelect: (root: string) => void;
  onRenameProject: (root: string, name: string) => void;
  onDeleteProject: (root: string) => void;
  onDeleteProjectFromDisk: (root: string) => void;
  onToggleFavorite: (root: string) => void;
  onEditAppearance: (root: string, tab: "icon" | "cover") => void;
  onOpenProject: () => void;
  onNewProject: () => void;
  onOpenPalette: () => void;
  refreshTree: number;
  /** 点击树中文件：在编辑器中打开 */
  onOpenFile: (rel: string) => void;
  /** 树结构发生变化后刷新（增删改、外部落盘） */
  onMutate: () => void;
  /** 打开 Zotero 导入对话框 */
  onImportLiterature: () => void;
  /** 打开快照历史对话框 */
  onOpenHistory: () => void;
  onError: (msg: string) => void;
  /** PDF→MD 转换引擎 */
  pdfEngine: PdfEngine;
  /** Zotero 数据目录（@…@ 自动拉取用） */
  zoteroDir: string;
  /** v0.11.66：顶部「新建页面」按钮的信号——递增时在活动项目根目录发起新建文件 */
  newPageSignal: number;
  /** v0.11.68：项目工具条的悬浮停靠挂载点（App 主栏底部容器） */
  toolsDockEl: HTMLElement | null;
  /** v0.11.71：Recent 区——最近访问的项目内文件（最多 5 个，跨项目） */
  recentFiles: RecentFile[];
  /** 转换成功等绿色横幅提示 */
  onInfo: (msg: string) => void;
}

// —— 树图标（文件夹开合两态 + 文件） ——

function FolderIcon({ open }: { open: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinejoin="round"
      aria-hidden
    >
      {open ? (
        <>
          <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v1h-12z" fill="currentColor" fillOpacity="0.25" />
          <path d="M1.5 6.5h13l-1.2 5.2a1 1 0 0 1-1 .8H3.2a1 1 0 0 1-1-.8z" fill="currentColor" fillOpacity="0.25" />
        </>
      ) : (
        <path d="M1.5 3.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" fill="currentColor" fillOpacity="0.25" />
      )}
    </svg>
  );
}

// v0.11.88：项目一级子目录按名称映射 Lucide 图标（24×24 视口、2 描边、渲染 14px，
// 与文件夹图标视觉粗细一致，颜色沿用行上的主题强调色）。仅 depth===0 且命中映射时启用；
// 二级及更深目录、未知一级目录回退开合文件夹图标。这些固定图标无开合语义，展开/收起不变。
const TOP_DIR_ICON_PATHS: Record<string, string[]> = {
  literature: [ // book-open 翻开的书
    "M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z",
    "M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z",
  ],
  notes: [ // notebook-pen 笔记本+笔
    "M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4",
    "M2 6h4",
    "M2 10h4",
    "M2 14h4",
    "M2 18h4",
    "M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z",
  ],
  "ai-chats": [ // messages-square 对话气泡
    "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z",
    "M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1",
  ],
  ideas: [ // lightbulb 灯泡
    "M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5",
    "M9 18h6",
    "M10 22h4",
  ],
  computation: [ // sigma Σ 符号计算
    "M18 7V4H6l6 8-6 8h12v-3",
  ],
  writing: [ // pen-line 笔+线
    "M12 20h9",
    "M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z",
  ],
};

function TopDirIcon({ name }: { name: string }) {
  const paths = TOP_DIR_ICON_PATHS[name];
  if (!paths) return null;
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

// —— 行内输入（新建 / 重命名共用） ——

interface Editing {
  mode: "newFile" | "newDir" | "rename";
  /** 目标项的 rel（new* 时为父目录 rel，可为空串表示根） */
  rel: string;
  initial: string;
}

function InlineInput({
  value,
  onChange,
  onSubmit,
  onCancel,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <input
      autoFocus
      className="w-full rounded border bg-transparent px-1 py-0.5 text-[13px] outline-none"
      style={{ borderColor: "var(--accent)", color: "var(--ink)" }}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSubmit();
        else if (e.key === "Escape") onCancel();
      }}
      onBlur={onCancel}
    />
  );
}

function TreeRows({
  items,
  depth,
  ctx,
}: {
  items: FsItem[];
  depth: number;
  ctx: {
    open: Record<string, boolean>;
    toggle: (it: FsItem) => void;
    onOpenFile: (rel: string) => void;
    onContext: (e: React.MouseEvent, it: FsItem) => void;
    /** 已收藏文件集合（树中显示 ★） */
    favSet: Set<string>;
    editing: Editing | null;
    editValue: string;
    setEditValue: (v: string) => void;
    submitEdit: () => void;
    cancelEdit: () => void;
  };
}) {
  return (
    <>
      {items.map((it) => {
        const editingThis = ctx.editing?.rel === it.rel;
        return (
          <div key={it.id}>
            <button
              className="sidebar-row flex w-full items-center gap-1.5 px-2 py-1 text-left text-[13px]"
              style={{ paddingLeft: `${22 + depth * 14}px`, color: "var(--ink)" }}
              onClick={() => ctx.toggle(it)}
              onContextMenu={(e) => ctx.onContext(e, it)}
              title={it.rel}
            >
              <span className="shrink-0 opacity-70" style={{ color: it.kind === "dir" ? "var(--accent)" : undefined }}>
                {it.kind === "dir"
                  ? depth === 0 && TOP_DIR_ICON_PATHS[it.name]
                    ? <TopDirIcon name={it.name} />
                    : <FolderIcon open={!!ctx.open[it.id]} />
                  : <FileTypeIcon fileName={it.name} />}
              </span>
              {editingThis && ctx.editing?.mode === "rename" ? (
                <span className="min-w-0 flex-1" onClick={(e) => e.stopPropagation()}>
                  <InlineInput
                    value={ctx.editValue}
                    onChange={ctx.setEditValue}
                    onSubmit={ctx.submitEdit}
                    onCancel={ctx.cancelEdit}
                  />
                </span>
              ) : (
                <>
                  <span
                    className="truncate"
                    style={it.name.startsWith(".") ? { color: "var(--ink-secondary)", fontStyle: "italic" } : undefined}
                  >
                    {it.name}
                  </span>
                  {it.kind === "file" && ctx.favSet.has(it.rel) && (
                    <span className="shrink-0 text-[10px]" style={{ color: "var(--accent)" }} title="已收藏">
                      ★
                    </span>
                  )}
                </>
              )}
            </button>
            {it.kind === "dir" && ctx.open[it.id] && it.children && (
              <>
                {ctx.editing && (ctx.editing.mode === "newFile" || ctx.editing.mode === "newDir") && ctx.editing.rel === it.rel && (
                  <div style={{ paddingLeft: `${38 + depth * 14}px`, paddingRight: 8 }}>
                    <InlineInput
                      value={ctx.editValue}
                      onChange={ctx.setEditValue}
                      onSubmit={ctx.submitEdit}
                      onCancel={ctx.cancelEdit}
                    />
                  </div>
                )}
                <TreeRows items={it.children} depth={depth + 1} ctx={ctx} />
              </>
            )}
          </div>
        );
      })}
    </>
  );
}

export default function Sidebar(props: Props) {
  const {
    projects,
    activeRoot,
    collapsed,
    onRevealSidebar,
    onSelect,
    onRenameProject,
    onDeleteProject,
    onDeleteProjectFromDisk,
    onToggleFavorite,
    onEditAppearance,
    onOpenProject,
    // v0.11.78：新建项目按钮已撤除（用户定案）——prop 保留兼容 App 传参，组件内不再消费
    onOpenPalette,
    refreshTree,
    onOpenFile,
    onMutate,
    onImportLiterature,
    onOpenHistory,
    onError,
    pdfEngine,
    zoteroDir,
    onInfo,
    newPageSignal,
    toolsDockEl,
    recentFiles,
  } = props;
  const [trees, setTrees] = useState<Record<string, FsItem[]>>({});
  const tree = activeRoot ? (trees[activeRoot] ?? []) : [];
  const [favAll, setFavAll] = useState<Record<string, string[]>>(loadFavs);
  const favorites = activeRoot ? (favAll[activeRoot] ?? []) : [];
  // 项目树是单项目手风琴：目录与箭头共用唯一的展开根路径，切换项目时旧项目立即恢复右箭头。
  const [expandedProjectRoot, setExpandedProjectRoot] = useState<string | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number; project: ProjectMeta } | null>(null);
  const [renamingRoot, setRenamingRoot] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [projectQuery, setProjectQuery] = useState("");

  const toggleFav = (rel: string) => {
    if (!activeRoot) return;
    const cur = favAll[activeRoot] ?? [];
    const next = cur.includes(rel) ? cur.filter((r) => r !== rel) : [...cur, rel];
    const all = { ...favAll, [activeRoot]: next };
    setFavAll(all);
    saveFavs(all);
  };

  // v0.10.53：右键菜单新增的基础文件操作
  const duplicateItem = (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    projDuplicate(activeRoot, item.rel)
      .then((newRel) => {
        onInfo(`已复制副本：${newRel}`);
        onMutate();
      })
      .catch((e) => onError(`复制副本失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const copyItemPath = (item: FsItem) => {
    setMenu(null);
    navigator.clipboard
      .writeText(`${activeRoot}/${item.rel}`)
      .then(() => onInfo(`已复制路径：${item.rel}`))
      .catch((e) => onError(`复制路径失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const syncRefs = (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    refsSync(activeRoot, item.rel)
      .then((r) =>
        onInfo(
          r.changed
            ? `已同步引用（${r.refs.length} 条）→ ${item.rel}`
            : `引用无变化（${r.refs.length} 条）：${item.rel}`,
        ),
      )
      .catch((e) => onError(`同步引用失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const revealItem = (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    revealInFinder(activeRoot, item.rel).catch((e) =>
      onError(`访达定位失败：${e instanceof Error ? e.message : String(e)}`),
    );
  };
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; item: FsItem } | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [editValue, setEditValue] = useState("");
  const [showHidden] = useState<boolean>(loadShowHidden);
  // 左栏整体收起（DESIGN.md §2：可收起）；折叠态记忆，树开合状态不受影响

  useEffect(() => {
    if (!activeRoot) return;
    let dead = false;
    projList(activeRoot, showHidden).then((t) => {
      if (!dead) setTrees((current) => ({ ...current, [activeRoot]: t }));
    });
    return () => {
      dead = true;
    };
  }, [activeRoot, refreshTree, showHidden]);

  useEffect(() => {
    const expandedRoots = activeRoot && expandedProjectRoot === activeRoot ? [activeRoot] : [];
    if (expandedRoots.length === 0) return;
    let dead = false;
    Promise.all(expandedRoots.map((root) => projList(root, showHidden))).then((results) => {
      if (dead) return;
      setTrees((current) => {
        const next = { ...current };
        expandedRoots.forEach((root, index) => { next[root] = results[index]; });
        return next;
      });
    }).catch((e) => fail(e, "读取项目失败"));
    return () => { dead = true; };
  }, [activeRoot, expandedProjectRoot, refreshTree, showHidden]);

  // 点击别处关闭右键菜单
  useEffect(() => {
    if (!menu && !projectMenu) return;
    const close = () => { setMenu(null); setProjectMenu(null); };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu, projectMenu]);

  const fail = (e: unknown, prefix: string) =>
    onError(`${prefix}：${e instanceof Error ? e.message : String(e)}`);

  const toggle = (it: FsItem) => {
    if (it.kind === "dir") {
      setOpen((o) => ({ ...o, [it.id]: !o[it.id] }));
    } else {
      onOpenFile(it.rel);
    }
  };

  const onContext = (e: React.MouseEvent, item: FsItem) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, item });
  };

  const beginEdit = (mode: Editing["mode"], rel: string, initial = "") => {
    setMenu(null);
    setEditing({ mode, rel, initial });
    setEditValue(initial);
    if (mode !== "rename") {
      // 确保父目录展开，让输入框可见
      const parentId = rel.split("/").slice(0, -1).join("/");
      if (parentId) setOpen((o) => ({ ...o, [parentId]: true }));
      if (rel) setOpen((o) => ({ ...o, [rel]: true }));
    }
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditValue("");
  };

  // v0.11.66：顶部「新建页面」按钮（App 层信号）→ 在活动项目根目录发起新建文件
  const lastPageSignal = useRef(0);
  useEffect(() => {
    if (newPageSignal > lastPageSignal.current) {
      lastPageSignal.current = newPageSignal;
      if (activeRoot) {
        setExpandedProjectRoot(activeRoot);
        beginEdit("newFile", "");
      }
    }
  }, [newPageSignal, activeRoot]);

  const submitEdit = async () => {
    const ed = editing;
    const name = editValue.trim();
    cancelEdit();
    if (!ed || !activeRoot || !name) return;
    try {
      if (ed.mode === "rename") {
        await projRename(activeRoot, ed.rel, name);
      } else if (ed.mode === "newDir") {
        await projMkdir(activeRoot, ed.rel ? `${ed.rel}/${name}` : name);
      } else {
        const rel = ed.rel ? `${ed.rel}/${name}` : name;
        await projWrite(activeRoot, rel, "");
        onOpenFile(rel);
      }
      onMutate();
    } catch (e) {
      fail(e, "操作失败");
    }
  };

  const removeItem = async (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    const hint = item.kind === "dir" ? "（含其中全部内容）" : "";
    if (!window.confirm(`确定删除「${item.name}」${hint}吗？可在 git 历史中找回。`)) return;
    try {
      await projRemove(activeRoot, item.rel);
      onMutate();
    } catch (e) {
      fail(e, "删除失败");
    }
  };

  const convertPdf = async (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    // 后台任务：进度在右下角浮层展示，不再阻塞界面
    convertStart(item.rel, "准备转换…");
    try {
      const r = await pdfConvert(activeRoot, item.rel, pdfEngine);
      convertFinish(item.rel, true, `${r.mdPath}（约 ${r.pages} 页，图片 ${r.images} 张）`);
      onInfo(`转换完成：${r.mdPath}（正文 ${r.textChars} 字）`);
      // 通知 App 层编排后续流程（LLM 质检）
      emitPdfConverted({ root: activeRoot, rel: item.rel, mdPath: r.mdPath, jsonRel: r.jsonRel ?? null });
      onMutate();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      convertFinish(item.rel, false, msg);
      onError(`PDF 转换失败：${msg}`);
    }
  };

  const ocrImage = async (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    convertStart(item.rel, "手写识别中…");
    try {
      const r = await imageOcrSmart(activeRoot, item.rel);
      // v0.11.19：用户裁定不再自动裁切/锐化——原图即 AI 校对对照源，保持原样
      convertFinish(item.rel, true, r.mdPath);
      // 通知 App 层编排后续流程（PaddleOCR → AI 校对；其余引擎仅作记录）
      emitOcrDone({
        root: activeRoot,
        // v0.10.60：合成笔记可能已按标题改名——校对要找新路径的原稿
        imageRel: r.imageRel ?? item.rel,
        noteRel: r.mdPath,
        engine: r.paddleJsonRel ? "paddleocr" : "mineru",
        ocrMd: r.ocrMd,
        jsonRel: r.paddleJsonRel,
        // v0.11.29：单图的扫描版页图（用户原图是库文件，不删；校对以扫描版为准）
        scanPages: r.scanPages ?? [],
      });
      onInfo(`识别完成：${r.mdPath}（约 ${r.pages} 页，正文 ${r.textChars} 字）`);
      onMutate();
      onOpenFile(r.mdPath);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      convertFinish(item.rel, false, msg);
      onError(`手写识别失败：${msg}`);
    }
  };

  // 收藏清理：磁盘上已删除的文件自动移出收藏（树刷新时校验）
  useEffect(() => {
    if (!activeRoot || favorites.length === 0) return;
    const exist = new Set<string>();
    const walk = (items: FsItem[]) => {
      for (const it of items) {
        if (it.kind === "file") exist.add(it.rel);
        else walk(it.children ?? []);
      }
    };
    walk(tree);
    const alive = favorites.filter((r) => exist.has(r));
    if (alive.length !== favorites.length) {
      const all = { ...favAll, [activeRoot]: alive };
      setFavAll(all);
      saveFavs(all);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, activeRoot]);

  // v0.11.0/0.11.1：增强产物命名 .enhanced.png（彩色）/ .ink.png（笔迹）/ .clean.png（灰度），都不再作为源图出现
  const isImageFile = (name: string) => /\.(png|jpe?g)$/i.test(name) && !/\.(clean|enhanced|ink)\.png$/i.test(name);

  const enhanceImage = async (item: FsItem, mode: "color" | "ink" | "gray" = "color") => {
    if (!activeRoot) return;
    onInfo(
      mode === "color"
        ? `正在增强 ${item.name}（彩色：去噪 / 去阴影 / 纠偏）…`
        : mode === "ink"
          ? `正在提取笔迹 ${item.name}（纸底色与阴影将变透明，仅保留笔写颜色）…`
          : `正在增强 ${item.name}（灰度版）…`,
    );
    try {
      const r = await imageEnhance(activeRoot, item.rel, mode);
      const deskew = r.angle !== 0 ? `，纠偏 ${r.angle.toFixed(1)}°` : "，无需纠偏";
      onInfo(`增强完成：${r.relEnhanced}（${r.width}×${r.height}${deskew}）${r.note ? `，笔记占位 ${r.note}` : ""}`);
      onMutate();
    } catch (e) {
      onError(`图像增强失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // —— 低频操作（v0.11.39 起与目录行四键平铺并列） ——
  const pullRefs = () => {
    if (!activeRoot) return;
    onInfo("正在扫描 @…@ 引用并比对 Zotero…");
    refsPull(activeRoot, zoteroDir)
      .then((r) => {
        const parts = [`扫描 ${r.scanned} 个文档`];
        if (r.pulled.length) parts.push(`新拉取 ${r.pulled.length} 篇（${r.pulled.join("、")}）`);
        if (r.skipped.length) parts.push(`已在库 ${r.skipped.length} 篇`);
        onInfo(`@拉取完成：${parts.join("，")}`);
        if (r.pulled.length) onMutate();
        if (r.missing.length) onError(`未命中 Zotero 的引用：${r.missing.join("、")}`);
      })
      .catch((e) => onError(`@拉取失败：${e instanceof Error ? e.message : String(e)}`));
  };

  // v0.11.58：一键补全缺失引用——扫描所有笔记/文档的 @引用名，批量从 Zotero 拉取
  const pullNoteRefs = () => {
    if (!activeRoot) return;
    const web = loadZotWebConfig();
    onInfo("正在扫描 @ 引用并比对 Zotero（本地库 + Web API），批量拉取缺失文献…");
    noteRefsPull(activeRoot, zoteroDir, web)
      .then((r) => {
        const parts = [`扫描 ${r.scanned} 个文档`, `发现 ${r.found} 个引用`];
        if (r.pulled.length) parts.push(`新拉取 ${r.pulled.length} 篇（${r.pulled.join("、")}）`);
        if (r.skipped.length) parts.push(`已在项目 ${r.skipped.length} 个`);
        onInfo(`补全缺失引用完成：${parts.join("，")}`);
        if (r.pulled.length) {
          invalidateMentionCache();
          onMutate();
        }
        if (r.missing.length) onError(`Zotero 未命中的引用：${r.missing.join("、")}`);
      })
      .catch((e) => onError(`补全缺失引用失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const runConvertAudit = () => {
    if (!activeRoot) return;
    convertAudit(activeRoot)
      .then(async (issues) => {
        if (issues.length === 0) {
          onInfo("转换核查通过：页锚点与图片链接均无问题");
          return;
        }
        const lines = [
          "# 转换质量核查报告",
          "",
          `生成时间：${new Date().toLocaleString()}`,
          `问题总数：${issues.length}`,
          "",
          ...issues.map((i) => `- **${i.rel}**〔${i.kind}〕${i.detail}`),
          "",
          "<!-- 核查为结构性检查（页锚点连续性 / 图片存在性）；语义层面的公式保真度核查待配置 LLM key 后接入 -->",
        ];
        await projWrite(activeRoot, "audit-report.md", lines.join("\n"));
        onInfo(`核查发现 ${issues.length} 个问题，已写入 audit-report.md`);
        onOpenFile("audit-report.md");
      })
      .catch((e) => onError(`转换核查失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const consolidateBib = () => {
    if (!activeRoot) return;
    bibtexConsolidate(activeRoot)
      .then((r) => onInfo(`已生成 ${r.relPath}：${r.entries} 条（来自 ${r.files} 个条目文件）`))
      .catch((e) => onError(`汇总 BibTeX 失败：${e instanceof Error ? e.message : String(e)}`));
  };

  const rebuildIndex = () => {
    if (!activeRoot) return;
    indexRebuild(activeRoot)
      .then((st) => onInfo(`索引已重建：${st.docs} 个文档`))
      .catch((e) => onError(`重建索引失败：${e instanceof Error ? e.message : String(e)}`));
  };

  // v0.10.60：库文件命名规范化（original.pdf/note.pdf → 引用名/标题）；先打 git 快照再迁移。
  // v0.11.52（用户裁定）：笔记目录命名「YYMMDD-标题」（LLM 概括环节已撤销——实测返回指令回声式废话）。
  const normalizeNames = async () => {
    if (!activeRoot) return;
    if (!window.confirm("将按「引用名-短标题（literature）/ YYMMDD-标题（手写笔记）」统一重命名 literature 与手写笔记目录及下属文件（先自动打 git 快照，可随时回滚）。继续？")) return;
    try {
      await gitSnapshot(activeRoot, "文件命名规范化");
      const summary = await normalizeLibraryNames(activeRoot);
      onInfo(summary);
      onMutate();
    } catch (e) {
      onError(`命名规范化失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // v0.11.35：低频操作 lucide 图标；v0.11.39：撤掉「⋯」下拉，五项平铺与前四键并列（图标化后不再占文字宽度）
  const moreIcon = (paths: ReactNode) => (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {paths}
    </svg>
  );
  const moreItems = [
    {
      label: "@拉取",
      hint: "扫描成对 @标识@，未入库自动从 Zotero 拉取",
      fn: pullRefs,
      icon: moreIcon(
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
        </>,
      ),
    },
    {
      label: "补全引用",
      hint: "扫描所有笔记/文档里的 @引用名（不成对），不在项目但在 Zotero（本地库 + Web API）的批量一键拉取",
      fn: pullNoteRefs,
      icon: moreIcon(
        <>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
          <path d="M12 15V3" />
        </>,
      ),
    },
    {
      label: "规范化命名",
      hint: "original.pdf/note.pdf → 按引用名/笔记标题命名（存量迁移，先打快照）",
      fn: () => void normalizeNames(),
      icon: moreIcon(
        <>
          <path d="M12 20h9" />
          <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.855z" />
        </>,
      ),
    },
    {
      label: "核查",
      hint: "页锚点连续性 + 图片链接存在性，报告写 audit-report.md",
      fn: runConvertAudit,
      icon: moreIcon(
        <>
          <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
          <path d="m9 14 2 2 4-4" />
        </>,
      ),
    },
    {
      label: "汇总Bib",
      hint: "literature/*/entry.bib 汇总去重为 references.bib",
      fn: consolidateBib,
      icon: moreIcon(
        <>
          <path d="m16 6 4 14" />
          <path d="M12 6v14" />
          <path d="M8 8v12" />
          <path d="M4 4v16" />
        </>,
      ),
    },
    {
      label: "重建索引",
      hint: "重建全文索引（.researchfusion/index.db）",
      fn: rebuildIndex,
      icon: moreIcon(
        <>
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5V19A9 3 0 0 0 21 19V5" />
          <path d="M3 12A9 3 0 0 0 21 12" />
        </>,
      ),
    },
  ];

  if (collapsed) return null;

  const menuItems = menu
    ? menu.item.kind === "dir"
      ? [
          { label: "新建文件", fn: () => beginEdit("newFile", menu.item.rel) },
          { label: "新建文件夹", fn: () => beginEdit("newDir", menu.item.rel) },
          { label: "重命名", fn: () => beginEdit("rename", menu.item.rel, menu.item.name) },
          { label: "复制副本", fn: () => duplicateItem(menu.item) },
          { label: "复制路径", fn: () => copyItemPath(menu.item) },
          { label: "在访达中显示", fn: () => revealItem(menu.item) },
          { label: "删除", fn: () => void removeItem(menu.item) },
        ]
      : [
          { label: "打开", fn: () => { setMenu(null); onOpenFile(menu.item.rel); } },
          { label: "复制副本", fn: () => duplicateItem(menu.item) },
          { label: "复制路径", fn: () => copyItemPath(menu.item) },
          { label: "在访达中显示", fn: () => revealItem(menu.item) },
          ...(menu.item.rel.toLowerCase().endsWith(".md") && menu.item.rel.startsWith("notes/")
            ? [{ label: "同步引用", fn: () => syncRefs(menu.item) }]
            : []),
          ...(menu.item.name.toLowerCase().endsWith(".pdf")
            ? [{ label: "PDF→MD 转换全文", fn: () => void convertPdf(menu.item) }]
            : []),
          { label: favorites.includes(menu.item.rel) ? "取消收藏" : "★ 收藏", fn: () => toggleFav(menu.item.rel) },
          ...(isImageFile(menu.item.name)
            ? [
                { label: "扫描增强（保留色彩）", fn: () => void enhanceImage(menu.item, "color") },
                { label: "提取笔迹（透明底）", fn: () => void enhanceImage(menu.item, "ink") },
                { label: "扫描增强（灰度版）", fn: () => void enhanceImage(menu.item, "gray") },
                { label: "手写识别（MinerU）", fn: () => void ocrImage(menu.item) },
              ]
            : []),
          { label: "重命名", fn: () => beginEdit("rename", menu.item.rel, menu.item.name) },
          { label: "删除", fn: () => void removeItem(menu.item) },
        ]
    : [];

  const visibleProjects = projects.filter((project) =>
    project.name.toLowerCase().includes(projectQuery.trim().toLowerCase()),
  );
  const favoriteProjects = projects.filter((project) => project.favorite);

  const renderProjectActions = () => (
    <div className="notion-project-tree">
      {/* v0.11.79：最爱项目区挪到侧栏顶层（最近之后、项目之前），不再嵌在项目树里 */}
      {favorites.length > 0 && (
        <div className="notion-sidebar-section">
          <p className="notion-sidebar-label">收藏页面</p>
          {favorites.map((rel) => (
            <div key={rel} className="notion-nav-row group">
              <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => onOpenFile(rel)}>
                <span className="text-[var(--ink-tertiary)]">☆</span>
                <span className="truncate">{rel.split("/").pop()}</span>
              </button>
              <button className="notion-row-action" title="取消收藏" onClick={() => toggleFav(rel)}>×</button>
            </div>
          ))}
        </div>
      )}
      {/* v0.11.68：库内搜索框与工具条均已挪走（搜索框撤除，工具条悬浮停靠主栏底部） */}
      {editing && (editing.mode === "newFile" || editing.mode === "newDir") && editing.rel === "" && (
        <div style={{ paddingLeft: 22, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
          <InlineInput value={editValue} onChange={setEditValue} onSubmit={() => void submitEdit()} onCancel={cancelEdit} />
        </div>
      )}
      <TreeRows items={tree} depth={0} ctx={{
        open, toggle, onOpenFile, onContext, favSet: new Set(favorites), editing, editValue,
        setEditValue, submitEdit: () => void submitEdit(), cancelEdit,
      }} />
    </div>
  );

  // v0.11.68：工具条改为悬浮停靠坞——渲染到 App 主栏底部的挂载点。
  // v0.11.89：停靠坞常驻——只要有活动项目就显示，不再要求项目行处于展开状态
  //（此前折叠/未展开项目行时整条工具栏消失，用户找不到入口）。
  const dockVisible = !!activeRoot;
  const toolsDock = toolsDockEl && dockVisible
    ? createPortal(
        <div className="notion-project-tools is-dock" role="toolbar" aria-label="项目工具">
          <button className="notion-tool-button" title="git 快照历史" onClick={onOpenHistory}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l4 2" /></svg>
          </button>
          <button className="notion-tool-button" title="从 Zotero 导入文献" onClick={onImportLiterature}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M12 13V7" /><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19v18H6.5a2.5 2.5 0 0 1 0-5H20" /></svg>
          </button>
          <button className="notion-tool-button" title="导入手写笔记" onClick={() => {
            if (!activeRoot) return;
            void (async () => {
              try {
                const result = await handwritingImport(activeRoot);
                if (result.groups.length === 0) {
                  onError(result.skipped.length ? `导入失败：${result.skipped.length} 个文件无法读取拍摄时间` : "没有可导入的照片");
                  return;
                }
                onMutate();
                for (const group of result.groups) {
                  onInfo(`已合成笔记 ${group.dir}（${group.pages.length} 页），开始逐页手写识别…`);
                  convertStart(group.pdf, `手写识别中…（${group.dir}，整份识别 ${group.pages.length} 页）`);
                  try {
                    const output = await ocrImportedGroup(activeRoot, group, (idx, total) => convertProgress(group.pdf, `手写识别中…（${group.dir} 第 ${idx}/${total} 页）`), (msg) => convertProgress(group.pdf, msg));
                    convertFinish(group.pdf, true, output.mdPath);
                    onInfo(`手写识别完成：${output.mdPath}（${output.pages} 页，${output.textChars} 字）`);
                    emitOcrDone({ root: activeRoot, imageRel: group.pdf, noteRel: output.mdPath, engine: output.engine, ocrMd: output.ocrMd, jsonRel: output.paddleJsonRel, scanPages: output.scanPages ?? [] });
                    onMutate();
                  } catch (error) {
                    convertFinish(group.pdf, false, error instanceof Error ? error.message : String(error));
                    onError(`${group.dir} 手写识别失败：${error instanceof Error ? error.message : String(error)}`);
                  }
                }
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (message !== "未选择文件") onError(`手写照片导入失败：${message}`);
              }
            })();
          }}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /></svg>
          </button>
          <button className="notion-tool-button" title="在项目根目录新建文件" onClick={() => {
            // v0.11.89：停靠坞常驻后，项目行可能折叠、侧栏也可能已收起——
            // 内联输入框在树里，先展开侧栏与活动项目再落输入框，否则看不到正在输入的文件名
            onRevealSidebar();
            if (activeRoot) setExpandedProjectRoot(activeRoot);
            beginEdit("newFile", "");
          }}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /><path d="M9 15h6M12 12v6" /></svg>
          </button>
          {moreItems.map((item) => (
            <button key={item.label} className="notion-tool-button" title={`${item.label}：${item.hint}`} onClick={item.fn}>{item.icon}</button>
          ))}
        </div>,
        toolsDockEl,
      )
    : null;

  return (
    <aside className="notion-sidebar" aria-label="项目导航">
      {/* v0.11.68：项目工具悬浮停靠坞（实际渲染到 App 主栏底部） */}
      {toolsDock}
      <div className="notion-sidebar-top" />
      <div className="notion-sidebar-scroll">
        <button className="notion-nav-row notion-search-entry" onClick={onOpenPalette}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg>
          <span>查找</span>
          <kbd>⌘K</kbd>
        </button>

        {/* v0.11.71：Recent 改为最近访问的项目内文件（最多 5 个，跨项目；过滤已移除项目） */}
        {(() => {
          const visible = recentFiles.filter((f) => projects.some((p) => p.root === f.root));
          if (visible.length === 0) return null;
          return (
            <div className="notion-sidebar-section">
              <p className="notion-sidebar-label">最近</p>
              {visible.map((f) => (
                <button
                  key={`${f.root}::${f.rel}`}
                  className="notion-nav-row"
                  title={`${f.root}/${f.rel}`}
                  onClick={() => {
                    if (f.root !== activeRoot) onSelect(f.root);
                    onOpenFile(f.rel);
                  }}
                >
                  <span className="notion-project-glyph" style={{ color: "var(--ink-tertiary)" }}><FileTypeIcon fileName={f.rel} /></span>
                  <span className="min-w-0 flex-1 truncate text-left">{f.rel.split("/").pop()}</span>
                  <span className="ml-1 shrink-0 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>
                    {projects.find((p) => p.root === f.root)?.name}
                  </span>
                </button>
              ))}
            </div>
          );
        })()}

        {/* v0.11.79：项目「最爱」与「最近」同级，位于最近之后、项目之前 */}
        {favoriteProjects.length > 0 && (
          <div className="notion-sidebar-section">
            <p className="notion-sidebar-label">最爱</p>
            {favoriteProjects.map((item) => (
              <button key={item.root} className="notion-nav-row" onClick={() => onSelect(item.root)} title={item.root}>
                <span className="notion-nav-star">★</span>
                <span className="truncate">{item.name}</span>
              </button>
            ))}
          </div>
        )}

        <div className="notion-sidebar-section">
          <div className="notion-sidebar-heading">
            <p className="notion-sidebar-label">项目</p>
            <div className="flex items-center gap-0.5">
              {/* v0.11.77：lucide-folder-plus 图标（原 ＋ 字形）；v0.11.78：新建项目按钮撤除（用户定案） */}
              <button className="notion-row-action" onClick={onOpenProject} title="打开项目目录" aria-label="打开项目目录">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M12 10v6" />
                  <path d="M9 13h6" />
                  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                </svg>
              </button>
            </div>
          </div>
          {projectQuery && (
            <input className="native-field notion-project-filter" value={projectQuery} onChange={(event) => setProjectQuery(event.target.value)} placeholder="筛选项目…" aria-label="筛选项目" />
          )}
          {visibleProjects.length === 0 && (
            <p className="px-2 py-3 text-xs text-[var(--ink-secondary)]">还没有项目。打开或新建一个研究课题吧。</p>
          )}
          {visibleProjects.map((project) => {
            const selected = project.root === activeRoot;
            const expanded = selected && expandedProjectRoot === project.root;
            return (
              <div key={project.root}>
                <div className={`notion-project-row group ${selected ? "is-active" : ""}`}>
                  {/* v0.11.68：图标槽——平时只显示项目图标；悬浮时图标换成展开按钮 >，展开后 > 转为向下尖号 */}
                  <span className="notion-project-icon-slot">
                    <button
                      className={`notion-project-chevron ${expanded ? "is-expanded" : ""}`}
                      aria-label={expanded ? `折叠 ${project.name}` : `展开 ${project.name}`}
                      aria-expanded={expanded}
                      onClick={() => {
                        onSelect(project.root);
                        setExpandedProjectRoot((current) => current === project.root ? null : project.root);
                      }}
                    >
                      <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>
                    </button>
                    <span className="notion-project-glyph">{tablerName(project.icon) ? <TablerIcon icon={project.icon} size={16} /> : (project.icon ?? project.name.slice(0, 1))}</span>
                  </span>
                  <button className="notion-project-select" onClick={() => onSelect(project.root)} title={project.root} aria-current={selected ? "page" : undefined}>
                    {renamingRoot === project.root ? (
                      <input
                        className="native-field notion-rename-input"
                        autoFocus
                        value={renameValue}
                        onChange={(event) => setRenameValue(event.target.value)}
                        onClick={(event) => event.stopPropagation()}
                        onBlur={() => { if (renameValue.trim()) onRenameProject(project.root, renameValue.trim()); setRenamingRoot(null); }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") { if (renameValue.trim()) onRenameProject(project.root, renameValue.trim()); setRenamingRoot(null); }
                          if (event.key === "Escape") setRenamingRoot(null);
                        }}
                      />
                    ) : <span className="truncate">{project.name}</span>}
                  </button>
                  {renamingRoot !== project.root && (
                    <button className="notion-project-more" aria-label={`${project.name} 的操作`} onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setProjectMenu({ x: rect.right - 184, y: rect.bottom + 4, project });
                    }}>⋯</button>
                  )}
                </div>
                {expanded && selected && renderProjectActions()}
              </div>
            );
          })}
        </div>
        {!isTauri && <p className="px-3 py-3 text-[11px] text-[var(--ink-tertiary)]">浏览器演示模式 · 文件操作在桌面应用中生效</p>}
      </div>

      {menu && (
        <div className="notion-menu fixed z-[70] min-w-[184px] py-1" style={{ left: menu.x, top: menu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()}>
          {menuItems.map((item) => (
            <button key={item.label} className="notion-menu-item" onClick={item.fn} role="menuitem">{item.label}</button>
          ))}
        </div>
      )}
      {projectMenu && (
        <div className="notion-menu fixed z-[70] min-w-[184px] py-1" style={{ left: projectMenu.x, top: projectMenu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()}>
          <button className="notion-menu-item" onClick={() => { onRenameProject(projectMenu.project.root, projectMenu.project.name); setRenamingRoot(projectMenu.project.root); setRenameValue(projectMenu.project.name); setProjectMenu(null); }}>重命名</button>
          <button className="notion-menu-item" onClick={() => { onToggleFavorite(projectMenu.project.root); setProjectMenu(null); }}>{projectMenu.project.favorite ? "取消最爱" : "设为最爱"}</button>
          <button className="notion-menu-item" onClick={() => { onEditAppearance(projectMenu.project.root, "icon"); setProjectMenu(null); }}>图标与封面…</button>
          <button className="notion-menu-item" onClick={() => { navigator.clipboard.writeText(projectMenu.project.root).then(() => onInfo("已复制项目路径")).catch((e) => onError(String(e))); setProjectMenu(null); }}>复制项目路径</button>
          <div className="my-1 border-t border-[var(--border)]" />
          <button className="notion-menu-item notion-menu-danger" onClick={() => { onDeleteProject(projectMenu.project.root); setProjectMenu(null); }}>从列表移除…</button>
          <button className="notion-menu-item notion-menu-danger" onClick={() => { onDeleteProjectFromDisk(projectMenu.project.root); setProjectMenu(null); }}>删除项目…</button>
        </div>
      )}
    </aside>
  );
}
