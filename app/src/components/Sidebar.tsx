import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BotMessageSquare, Import } from "lucide-react";
import {
  isTauri,
  bundleExport,
  createBundle,
  imageEnhance,
  ocrImportedGroup,
  handwritingImport,
  pickFolder,
  projList,
  projMkdir,
  projRemove,
  projRename,
  projDuplicate,
  revealInFinder,
  refsSync,
} from "../lib/bridge";
import { emitOcrDone } from "../lib/proofreadBus";
import { convertPdfItem, importFilesIntoDir, ocrImageItem } from "../lib/importFlow";
import { bundleInfo, isBundleDir, type BundleInfo } from "../lib/bundle";
import { isItemNode } from "../lib/bundleModel";
import type { RecentFile } from "../lib/recentFiles";
import { convertFinish, convertProgress, convertStart } from "../lib/convertBus";
import { runProjectFusion } from "../lib/fusion";
import type { FsItem, PdfEngine, ProjectMeta } from "../lib/types";
import TablerIcon from "./TablerIcon";
import FileTypeIcon from "./FileTypeIcon";
import QuickNoteDialog from "./QuickNoteDialog";
import NewMarkdownDialog from "./NewMarkdownDialog";
import type { SyncAutoMode } from "./SyncDialog";
import { tablerName, tablerValue } from "../lib/projectAppearance";
// v0.12.7：收藏存储抽到 lib/favorites——画廊标题栏 ☆ 与侧栏「收藏页面」读写同一份，
// 通过 FAVS_CHANGED_EVENT 即时同步
import { FAVS_CHANGED_EVENT, loadFavs, notifyFavsChanged, saveFavs, toggleFavIn } from "../lib/favorites";

/** 显示隐藏文件开关（v0.10.53）：默认不显示以 . 开头的文件（OCR 中间产物），可随时切换 */
const SHOW_HIDDEN_KEY = "researchfusion.showHidden";
function loadShowHidden(): boolean {
  return localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
}

/** v0.13.43：侧栏「收藏 / 最近 / 全部项目」三个分区可点击标题折叠。 */
const SIDEBAR_SECTIONS_KEY = "researchfusion.sidebar.sections.v1";
type SidebarSection = "favorites" | "recent" | "projects";
type SidebarCollapsed = Record<SidebarSection, boolean>;
const DEFAULT_SIDEBAR_COLLAPSED: SidebarCollapsed = { favorites: false, recent: false, projects: false };
function loadSidebarCollapsed(): SidebarCollapsed {
  try {
    const raw = JSON.parse(localStorage.getItem(SIDEBAR_SECTIONS_KEY) ?? "{}") as Record<string, unknown>;
    return {
      favorites: raw.favorites === true,
      recent: raw.recent === true,
      projects: raw.projects === true,
    };
  } catch {
    return { ...DEFAULT_SIDEBAR_COLLAPSED };
  }
}

function SidebarCaret({ collapsed }: { collapsed: boolean }) {
  return (
    <svg className="notion-sidebar-caret" viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={collapsed ? "m6 3.5 4.5 4.5L6 12.5" : "m3.5 6 4.5 4.5L12.5 6"} />
    </svg>
  );
}

function fsItemByRel(items: FsItem[], rel: string): FsItem | null {
  for (const item of items) {
    if (item.rel === rel) return item;
    if (item.kind === "dir" && item.children && rel.startsWith(`${item.rel}/`)) {
      const found = fsItemByRel(item.children, rel);
      if (found) return found;
    }
  }
  return null;
}

/** v0.12.8：最近行按「文档所属类型」出图标（与 iOS v0.8.2 同口径）：
 *  文献用书、笔记用笔记本，其余按扩展名。 */
function recentGlyph(rel: string) {
  if (rel.startsWith("literature/")) {
    return <TablerIcon icon={tablerValue("book")} size={13} className="file-type-icon" />;
  }
  if (rel.startsWith("notes/")) {
    return <TablerIcon icon={tablerValue("notebook")} size={13} className="file-type-icon" />;
  }
  return <FileTypeIcon fileName={rel} />;
}

interface Props {
  projects: ProjectMeta[];
  activeRoot: string | null;
  collapsed: boolean;
  onSelect: (root: string) => void;
  onRenameProject: (root: string, name: string) => void;
  onDeleteProject: (root: string) => void;
  onDeleteProjectFromDisk: (root: string) => void;
  onToggleFavorite: (root: string) => void;
  onEditAppearance: (root: string, tab: "icon" | "cover") => void;
  onOpenProject: () => void;
  /** v0.13.20：项目分区标题旁的同步按钮 = 对全部项目执行三选一同步。 */
  onSyncAll: (mode: SyncAutoMode) => void;
  /** v0.12.38：后台双向合并同步（不阻塞其他操作；停靠坞图标旋转提示） */
  onBackgroundSync: () => void;
  syncBusy: boolean;
  onNewProject: () => void;
  /** v0.13.18：设置入口从右下角状态栏移到侧栏右上角（⌘, 不变）。 */
  onOpenSettings: () => void;
  /** v0.13.61：点击左上角 RF 徽标回到当前上下文的主页（有项目→项目主页，无项目→欢迎页）。 */
  onHome: () => void;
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
  /** v0.11.68：项目工具条的悬浮停靠挂载点（App 主栏底部容器） */
  toolsDockEl: HTMLElement | null;
  /** v0.11.71：Recent 区——最近访问的项目内文件（最多 5 个，跨项目） */
  recentFiles: RecentFile[];
  /** 转换成功等绿色横幅提示 */
  onInfo: (msg: string) => void;
  /** v0.11.94：打开目录画廊（列表/卡片两种显示） */
  onOpenGallery: (rel: string) => void;
  /** v0.13.21：问 AI 改为按钮上方的气泡浮窗——aiOpen 控制气泡显隐，停靠坞按钮为开关入口 */
  aiOpen: boolean;
  onToggleAi: () => void;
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

/** v0.11.94：Bundle（条目）图标——文献=翻开的书，手写笔记=笔记本，其它=包裹 */
function BundleIcon({ kind }: { kind: "literature" | "note" | "generic" }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {kind === "literature" ? (
        <>
          <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
          <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
        </>
      ) : kind === "note" ? (
        <>
          <path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4" />
          <path d="M2 6h4M2 10h4M2 14h4M2 18h4" />
          <path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" />
        </>
      ) : (
        <>
          <path d="m7.5 4.27 9 5.15" />
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
          <path d="m3.3 7 8.7 5 8.7-5" />
          <path d="M12 22V12" />
        </>
      )}
    </svg>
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
    /** v0.12.43：行单击——容器目录打开右侧画廊/列表，原子条目与普通文件打开 Markdown */
    toggle: (it: FsItem) => void;
    /** v0.12.43：只有图标上的 > 按钮负责展开/收起（与行单击完全解耦） */
    chevronToggle: (it: FsItem) => void;
    onOpenFile: (rel: string) => void;
    onContext: (e: React.MouseEvent, it: FsItem) => void;
    /** v0.12.43：容器目录名单击 / 画廊里进入子目录 */
    onOpenGallery: (rel: string) => void;
    onInfo: (msg: string) => void;
    /** v0.11.94：已展开内部结构的 Bundle 集合 */
    bundleOpen: Set<string>;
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
        // v0.11.94：条目（Bundle）整体呈现——内部子文件默认收起
        const parentRel = it.rel.includes("/") ? it.rel.slice(0, it.rel.lastIndexOf("/")) : "";
        const isBundle = it.kind === "dir" && isBundleDir(it, parentRel);
        const bInfo = isBundle ? bundleInfo(it) : null;
        const showChildren = it.kind === "dir" && ctx.open[it.id] && it.children && (!isBundle || ctx.bundleOpen.has(it.rel));
        // v0.12.46：原子条目是 bundle——不再提供悬停展开箭头，内部文件只在右键「显示包内容」后出现；
        // 容器目录（literature/notes 等）仍用箭头展开。
        const atomicBundle = it.kind === "dir" && isItemNode(it, parentRel);
        const showChevron = it.kind === "dir" && (it.children?.length ?? 0) > 0 && !atomicBundle;
        return (
          <div key={it.id}>
            <button
              className="sidebar-row flex w-full items-center gap-1.5 px-2 py-1 text-left text-[13px]"
              style={{ paddingLeft: `${22 + depth * 14}px`, color: "var(--ink)" }}
              onClick={() => ctx.toggle(it)}
              onContextMenu={(e) => ctx.onContext(e, it)}
              title={
                it.kind === "dir"
                  ? isItemNode(it, parentRel)
                    ? `${it.rel}（单击打开默认 Markdown；右键${ctx.bundleOpen.has(it.rel) ? "隐藏" : "显示"}包内容）`
                    : `${it.rel}（单击在右侧打开这层文件夹的列表/画廊；悬停图标点 > 展开/收起）`
                  : it.rel
              }
            >
              {it.kind === "dir" ? (
                // v0.12.3：图标槽——平时显示目录/条目图标；悬浮时换成 > 箭头（已展开则朝下），
                // 点击箭头展开/收起，移走恢复图标（与用户定的项目行交互同构，每一级目录一致）
                <span className={`rf-tree-icon-slot shrink-0${(it.children?.length ?? 0) === 0 ? " is-empty" : ""}`} style={{ color: "var(--accent)" }}>
                  <span className="rf-tree-icon opacity-70">
                    {isBundle && bInfo
                      ? <BundleIcon kind={bInfo.kind} />
                      : depth === 0 && TOP_DIR_ICON_PATHS[it.name]
                        ? <TopDirIcon name={it.name} />
                        : <FolderIcon open={!!ctx.open[it.id]} />}
                  </span>
                  {showChevron && (
                    <button
                      type="button"
                      className={`rf-tree-chevron${ctx.open[it.id] ? " is-open" : ""}`}
                      aria-label={ctx.open[it.id] ? `收起 ${it.name}` : `展开 ${it.name}`}
                      aria-expanded={!!ctx.open[it.id]}
                      title={isBundle ? (ctx.open[it.id] ? "收起包内容" : "展开包内容") : ctx.open[it.id] ? "收起子目录与文件" : "展开子目录与文件"}
                      onClick={(e) => { e.stopPropagation(); ctx.chevronToggle(it); }}
                    >
                      <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 3.5 4.5 4.5L6 12.5" /></svg>
                    </button>
                  )}
                </span>
              ) : (
                <span className="shrink-0 opacity-70"><FileTypeIcon fileName={it.name} /></span>
              )}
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
                    {bInfo ? bInfo.displayName : it.name}
                  </span>
                  {it.kind === "dir" && (
                    <span
                      className="shrink-0 text-[10px]"
                      style={{ color: "var(--ink-tertiary)" }}
                      title={isBundle ? "条目（内部文件已打包隐藏）" : "目录内条目数"}
                    >
                      {(it.children ?? []).length}
                    </span>
                  )}
                  {ctx.favSet.has(it.rel) && (
                    <span className="shrink-0 text-[10px]" style={{ color: "var(--accent)" }} title="已收藏">
                      ★
                    </span>
                  )}
                </>
              )}
            </button>
            {showChildren && (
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
                <TreeRows items={it.children!} depth={depth + 1} ctx={ctx} />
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
    onSelect,
    onRenameProject,
    onDeleteProject,
    onDeleteProjectFromDisk,
    onToggleFavorite,
    onEditAppearance,
    onOpenProject,
    onSyncAll,
    onBackgroundSync,
    syncBusy,
    onOpenSettings,
    onHome,
    refreshTree,
    onOpenFile,
    onMutate,
    onImportLiterature,
    onOpenHistory,
    onError,
    pdfEngine,
    onInfo,
    toolsDockEl,
    recentFiles,
    onOpenGallery,
    aiOpen,
    onToggleAi,
  } = props;
  const [trees, setTrees] = useState<Record<string, FsItem[]>>({});
  // 首次切到某个项目时 trees 仍是空数组；收藏清理必须等该项目的树真正加载后才运行，
  // 否则会把“尚未加载”误当成“文件都已删除”，清空全部收藏。
  const [loadedTrees, setLoadedTrees] = useState<Record<string, boolean>>({});
  const tree = activeRoot ? (trees[activeRoot] ?? []) : [];
  const [favAll, setFavAll] = useState<Record<string, string[]>>(loadFavs);
  const favorites = activeRoot ? (favAll[activeRoot] ?? []) : [];
  // v0.12.7：画廊标题栏 ☆ 改收藏时会广播 FAVS_CHANGED_EVENT，这里即时重载
  useEffect(() => {
    const reload = () => setFavAll(loadFavs());
    window.addEventListener(FAVS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(FAVS_CHANGED_EVENT, reload);
  }, []);
  // 项目树是单项目手风琴：目录与箭头共用唯一的展开根路径，切换项目时旧项目立即恢复右箭头。
  const [expandedProjectRoot, setExpandedProjectRoot] = useState<string | null>(null);
  // v0.12.4：最爱项目行也可展开（悬停星号换 >，点击选中并逐级展开树，行为与项目分类相同）——v0.12.8 最爱分区已撤除
  const [projectMenu, setProjectMenu] = useState<{ x: number; y: number; project: ProjectMeta } | null>(null);
  const [renamingRoot, setRenamingRoot] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [projectQuery, setProjectQuery] = useState("");
  const [collapsedSections, setCollapsedSections] = useState<SidebarCollapsed>(loadSidebarCollapsed);
  const [quickNoteOpen, setQuickNoteOpen] = useState(false);
  const [newMarkdownOpen, setNewMarkdownOpen] = useState(false);

  const toggleSection = (section: SidebarSection) => {
    setCollapsedSections((current) => {
      const next = { ...current, [section]: !current[section] };
      try { localStorage.setItem(SIDEBAR_SECTIONS_KEY, JSON.stringify(next)); } catch { /* 私密模式 */ }
      return next;
    });
  };

  const toggleFav = (rel: string, root: string | null = activeRoot) => {
    if (!root) return;
    const all = toggleFavIn(favAll, root, rel);
    setFavAll(all);
    saveFavs(all);
    notifyFavsChanged();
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
  // v0.11.94：展开内部结构的 Bundle 集合（条目默认整体呈现，子文件隐藏）
  const [bundleOpen, setBundleOpen] = useState<Set<string>>(new Set());
  // v0.11.94：Bundle 导出小弹层
  const [exportMenu, setExportMenu] = useState<{ x: number; y: number; bundle: BundleInfo } | null>(null);
  /** v0.13.20：项目分区标题右侧的「同步全部项目」三选一菜单。 */
  const [syncMenu, setSyncMenu] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [editValue, setEditValue] = useState("");
  const [showHidden] = useState<boolean>(loadShowHidden);
  // 左栏整体收起（DESIGN.md §2：可收起）；折叠态记忆，树开合状态不受影响

  useEffect(() => {
    if (!activeRoot) return;
    let dead = false;
    projList(activeRoot, showHidden).then((t) => {
      if (!dead) {
        setTrees((current) => ({ ...current, [activeRoot]: t }));
        setLoadedTrees((current) => ({ ...current, [activeRoot]: true }));
      }
    });
    return () => {
      dead = true;
    };
  }, [activeRoot, refreshTree, showHidden]);

  // v0.13.43：收藏跨项目聚合显示。非当前项目的收藏目录类型尚未在本机树中，
  // 按收藏所属项目补读目录树，避免把目录收藏误当文件打开。
  useEffect(() => {
    const missing = Object.keys(favAll).filter(
      (root) => projects.some((p) => p.root === root) && !(root in trees),
    );
    if (missing.length === 0) return;
    let dead = false;
    Promise.all(missing.map((root) => projList(root, showHidden).then((items) => [root, items] as const)))
      .then((loaded) => {
        if (dead) return;
        setTrees((current) => {
          const next = { ...current };
          for (const [root, items] of loaded) next[root] = items;
          return next;
        });
        setLoadedTrees((current) => {
          const next = { ...current };
          for (const [root] of loaded) next[root] = true;
          return next;
        });
      })
      .catch(() => { /* 单个项目不可读时不阻塞侧栏 */ });
    return () => { dead = true; };
  }, [favAll, projects, trees, showHidden, refreshTree]);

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
    if (!menu && !projectMenu && !exportMenu && !syncMenu) return;
    const close = () => { setMenu(null); setProjectMenu(null); setExportMenu(null); setSyncMenu(null); };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu, projectMenu, exportMenu, syncMenu]);

  const fail = (e: unknown, prefix: string) =>
    onError(`${prefix}：${e instanceof Error ? e.message : String(e)}`);

  // v0.12.43：只有图标上的 > 箭头负责展开/收起；行单击改为打开画廊/条目默认稿/文件
  const chevronToggle = (it: FsItem) => {
    if (it.kind !== "dir") return;
    // 显式展开/收起：悬停只显示箭头，不会自动展开；条目展开后才显示内部文件
    const parentRel = it.rel.includes("/") ? it.rel.slice(0, it.rel.lastIndexOf("/")) : "";
    const isBundle = isBundleDir(it, parentRel);
    const willOpen = !open[it.id];
    setOpen((o) => ({ ...o, [it.id]: willOpen }));
    if (isBundle) {
      setBundleOpen((cur) => {
        const next = new Set(cur);
        if (willOpen) next.add(it.rel);
        else next.delete(it.rel);
        return next;
      });
    }
  };

  // v0.12.43：行单击不再切换展开——容器目录打开右侧画廊/列表，原子条目打开默认 Markdown，
  // 普通文件打开 Markdown；展开/收起只走图标上的 > 按钮（chevronToggle）。
  const toggle = (it: FsItem) => {
    if (it.kind !== "dir") { onOpenFile(it.rel); return; }
    const parentRel = it.rel.includes("/") ? it.rel.slice(0, it.rel.lastIndexOf("/")) : "";
    // 容器目录（顶层 literature/notes 等）：单击目录名 → 该层的内容列表/画廊
    if (!isItemNode(it, parentRel)) { onOpenGallery(it.rel); return; }
    // 原子条目（文献/笔记/写作/动画…）：单击名字 → 默认 Markdown，与 v0.12.33 的双击语义一致
    const b = bundleInfo(it);
    if (b.md) onOpenFile(b.md);
    else onInfo("这个条目里没有默认 Markdown；右键「显示包内容」可查看内部文件");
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
  // v0.12.3：该按钮已撤除（用户定案，新建走停靠坞），信号线移除——停靠坞「新建文件」
  // 按钮自管内联输入；v0.12.47 起停靠坞该按钮也按用户定案撤除（文件树右键新建仍可用）。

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
        // v0.13.29：新建文件即 bundle（<name>.md/ + 内层同名 md）
        const rel = await createBundle(activeRoot, ed.rel, name, "");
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

  // v0.11.94：统一走共享流程（目录画廊的导入按钮同款）
  const importHooks = { onMutate, onOpenFile, onError, onInfo };

  const convertPdf = async (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    await convertPdfItem(activeRoot, item.rel, pdfEngine, importHooks);
  };

  const ocrImage = async (item: FsItem) => {
    setMenu(null);
    if (!activeRoot) return;
    await ocrImageItem(activeRoot, item.rel, importHooks);
  };

  // v0.11.94：在目录里导入文件（多选 → 拷贝进目录 → PDF 转全文 / 图像手写识别）
  const importInto = (relDir: string) => {
    setMenu(null);
    if (!activeRoot) return;
    void importFilesIntoDir(activeRoot, relDir, pdfEngine, importHooks);
  };

  // v0.11.94：Bundle 导出（选格式 → 选目标文件夹）
  const doBundleExport = async (bundle: BundleInfo, format: "md" | "pdf" | "images" | "bib" | "all") => {
    setExportMenu(null);
    if (!activeRoot) return;
    const dest = await pickFolder();
    if (!dest) return;
    try {
      const msg = await bundleExport(activeRoot, bundle.rel, format, dest);
      onInfo(msg);
    } catch (e) {
      onError(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const toggleBundleOpen = (rel: string) => {
    setMenu(null);
    const show = !bundleOpen.has(rel);
    setBundleOpen((cur) => {
      const next = new Set(cur);
      if (show) next.add(rel);
      else next.delete(rel);
      return next;
    });
    // 展开/收起包内容时同步树的展开态，保持箭头与内容一致
    setOpen((o) => ({ ...o, [rel]: show }));
  };

  // 收藏清理：磁盘上已删除的条目自动移出收藏（树刷新时校验；v0.12.7 起收藏可以是目录）
  const dirRelsByRoot = useMemo(() => {
    const out: Record<string, Set<string>> = {};
    for (const [root, items] of Object.entries(trees)) {
      const s = new Set<string>();
      const walk = (nodes: FsItem[]) => {
        for (const it of nodes) {
          if (it.kind === "dir") { s.add(it.rel); walk(it.children ?? []); }
        }
      };
      walk(items);
      out[root] = s;
    }
    return out;
  }, [trees]);
  const dirRels = useMemo(
    () => (activeRoot ? dirRelsByRoot[activeRoot] ?? new Set<string>() : new Set<string>()),
    [dirRelsByRoot, activeRoot],
  );
  useEffect(() => {
    // v0.13.42：项目刚切过来时 tree 还是空数组（projList 尚未返回），不能拿它做
    // “收藏是否还存在”的判断，否则会误删当前项目的所有收藏。
    if (!activeRoot || favorites.length === 0 || !loadedTrees[activeRoot]) return;
    const exist = new Set<string>();
    const walk = (items: FsItem[]) => {
      for (const it of items) {
        if (it.kind === "file") exist.add(it.rel);
        else walk(it.children ?? []);
      }
    };
    walk(tree);
    for (const rel of favorites) if (dirRels.has(rel)) exist.add(rel);
    const alive = favorites.filter((r) => exist.has(r));
    if (alive.length !== favorites.length) {
      const all = { ...favAll, [activeRoot]: alive };
      setFavAll(all);
      saveFavs(all);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, activeRoot, loadedTrees]);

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

  // v0.12.3：六个低频操作按钮（@拉取/补全引用/规范化命名/核查/汇总Bib/重建索引）自停靠坞撤除——
  // 图标化后看不出作用（用户报「没有实现的按钮」）。Rust 命令与前端函数管线保留在
  // bridge/main.rs，需要时一键恢复；此处不再渲染。

  const menuItems = menu
    ? menu.item.kind === "dir"
      ? (() => {
          const parentRel = menu.item.rel.includes("/") ? menu.item.rel.slice(0, menu.item.rel.lastIndexOf("/")) : "";
          if (isBundleDir(menu.item, parentRel)) {
            // v0.11.94：条目（Bundle）右键——整体操作，不列内部文件
            const b = bundleInfo(menu.item);
            return [
              { label: "打开文稿", fn: () => { setMenu(null); if (b.md) onOpenFile(b.md); else onInfo("这个条目里没有文稿（.md）"); } },
              { label: "打开扫描稿", fn: () => { setMenu(null); if (b.scan) onOpenFile(b.scan); else onInfo("这个条目里没有扫描版 PDF"); } },
              { label: favorites.includes(menu.item.rel) ? "取消收藏" : "★ 收藏", fn: () => { setMenu(null); toggleFav(menu.item.rel); } },
              { label: "导出…", fn: (e?: React.MouseEvent) => {
                  const ev = e as React.MouseEvent | undefined;
                  setMenu(null);
                  setExportMenu({ x: ev?.clientX ?? menu.x, y: ev?.clientY ?? menu.y, bundle: b });
                } },
              ...(b.logs.length
                ? b.logs.map((logRel) => ({
                    label: `查看日志：${logRel.split("/").pop()}`,
                    fn: () => { setMenu(null); onOpenFile(logRel); },
                  }))
                : []),
              { label: bundleOpen.has(menu.item.rel) ? "隐藏包内容" : "显示包内容", fn: () => toggleBundleOpen(menu.item.rel) },
              { label: "重命名", fn: () => beginEdit("rename", menu.item.rel, menu.item.name) },
              { label: "复制路径", fn: () => copyItemPath(menu.item) },
              { label: "在访达中显示", fn: () => revealItem(menu.item) },
              { label: "删除", fn: () => void removeItem(menu.item) },
            ];
          }
          return [
            { label: "新建文件", fn: () => beginEdit("newFile", menu.item.rel) },
            { label: "新建文件夹", fn: () => beginEdit("newDir", menu.item.rel) },
            // v0.11.94：在子目录里导入文件（自动渲染成 MD）
            { label: "导入文件到此处…", fn: () => importInto(menu.item.rel) },
            { label: "打开画廊", fn: () => { setMenu(null); onOpenGallery(menu.item.rel); } },
            { label: favorites.includes(menu.item.rel) ? "取消收藏" : "★ 收藏", fn: () => { setMenu(null); toggleFav(menu.item.rel); } },
            { label: "重命名", fn: () => beginEdit("rename", menu.item.rel, menu.item.name) },
            { label: "复制副本", fn: () => duplicateItem(menu.item) },
            { label: "复制路径", fn: () => copyItemPath(menu.item) },
            { label: "在访达中显示", fn: () => revealItem(menu.item) },
            { label: "删除", fn: () => void removeItem(menu.item) },
          ];
        })()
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
          { label: favorites.includes(menu.item.rel) ? "取消收藏" : "★ 收藏", fn: () => { setMenu(null); toggleFav(menu.item.rel); } },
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
  const visibleRecent = recentFiles.filter((f) => projects.some((p) => p.root === f.root));
  const favoriteProjects = projects.filter((project) => project.favorite);
  const favoriteRows = Object.entries(favAll).flatMap(([root, rels]) => {
    const project = projects.find((p) => p.root === root);
    if (!project) return [];
    return rels.map((rel) => {
      const item = fsItemByRel(trees[root] ?? [], rel);
      const parentRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      const isDir = item ? item.kind === "dir" : (dirRelsByRoot[root]?.has(rel) ?? false);
      const isBundle = !!item && isDir && isBundleDir(item, parentRel);
      const bundle = isBundle ? bundleInfo(item) : null;
      return {
        root,
        rel,
        projectName: project.name,
        name: item ? (bundle?.displayName ?? item.name) : (rel.split("/").pop() ?? rel),
        isDir,
        isBundle,
        bundleMd: bundle?.md ?? null,
      };
    });
  });

  const favoritesSection = (
    <div className="notion-sidebar-section">
      <button
        type="button"
        className="notion-sidebar-label notion-sidebar-collapse"
        aria-expanded={!collapsedSections.favorites}
        aria-controls="notion-sidebar-favorites"
        onClick={() => toggleSection("favorites")}
      >
        <SidebarCaret collapsed={collapsedSections.favorites} />
        收藏
      </button>
      {!collapsedSections.favorites && (
        <div id="notion-sidebar-favorites">
          {favoriteProjects.length === 0 && favoriteRows.length === 0 ? (
            <p className="notion-sidebar-empty">给项目、文档或目录设收藏后可在这里快速打开</p>
          ) : null}
          {favoriteProjects.map((project) => (
            <button
              key={`favorite-project::${project.root}`}
              type="button"
              className="notion-nav-row"
              data-favorite-project={project.root}
              title={project.root}
              onClick={() => onSelect(project.root)}
            >
              <span className="notion-nav-star" aria-hidden>★</span>
              <span className="truncate">{project.name}</span>
              <span className="ml-auto shrink-0 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>项目</span>
            </button>
          ))}
          {favoriteRows.map((row) => (
            <div key={`${row.root}::${row.rel}`} className="notion-nav-row group">
              <button
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => {
                  if (row.root !== activeRoot) onSelect(row.root);
                  if (row.isBundle) {
                    if (row.bundleMd) onOpenFile(row.bundleMd);
                    else onInfo("这个条目里没有默认 Markdown；右键「显示包内容」可查看内部文件");
                  } else if (row.isDir) onOpenGallery(row.rel);
                  else onOpenFile(row.rel);
                }}
                title={`${row.root}/${row.rel}`}
              >
                <span className="text-[var(--ink-tertiary)]">{row.isDir ? "▸" : "☆"}</span>
                <span className="truncate">{row.name}</span>
                <span className="ml-auto max-w-[45%] shrink-0 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>
                  {row.projectName}
                </span>
              </button>
              <button className="notion-row-action" title="取消收藏" onClick={() => toggleFav(row.rel, row.root)}>×</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const recentSection = (
    <div className="notion-sidebar-section">
      <button
        type="button"
        className="notion-sidebar-label notion-sidebar-collapse"
        aria-expanded={!collapsedSections.recent}
        aria-controls="notion-sidebar-recent"
        onClick={() => toggleSection("recent")}
      >
        <SidebarCaret collapsed={collapsedSections.recent} />
        最近
      </button>
      {!collapsedSections.recent && (
        <div id="notion-sidebar-recent">
          {visibleRecent.length === 0 ? (
            <p className="notion-sidebar-empty">最近打开的 5 个文件会保留在这里</p>
          ) : visibleRecent.map((f) => (
            <button
              key={`${f.root}::${f.rel}`}
              className="notion-nav-row"
              title={`${f.root}/${f.rel}`}
              onClick={() => {
                if (f.root !== activeRoot) onSelect(f.root);
                onOpenFile(f.rel);
              }}
            >
              <span className="notion-project-glyph" style={{ color: "var(--ink-tertiary)" }}>{recentGlyph(f.rel)}</span>
              <span className="min-w-0 flex-1 truncate text-left">{f.rel.split("/").pop()}</span>
              <span className="ml-1 shrink-0 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>
                {projects.find((p) => p.root === f.root)?.name}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const renderProjectActions = () => (
    <div className="notion-project-tree">
      {/* v0.11.68：库内搜索框与工具条均已挪走（搜索框撤除，工具条悬浮停靠主栏底部） */}
      {editing && (editing.mode === "newFile" || editing.mode === "newDir") && editing.rel === "" && (
        <div style={{ paddingLeft: 22, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
          <InlineInput value={editValue} onChange={setEditValue} onSubmit={() => void submitEdit()} onCancel={cancelEdit} />
        </div>
      )}
      <TreeRows items={tree} depth={0} ctx={{
        open, toggle, chevronToggle, onOpenFile, onContext, onOpenGallery, onInfo, bundleOpen, favSet: new Set(favorites), editing, editValue,
        setEditValue, submitEdit: () => void submitEdit(), cancelEdit,
      }} />
    </div>
  );

  // v0.11.68：工具条改为悬浮停靠坞——渲染到 App 主栏底部的挂载点。
  // v0.11.89：停靠坞常驻——只要有活动项目就显示，不再要求项目行处于展开状态
  //（此前折叠/未展开项目行时整条工具栏消失，用户找不到入口）。
  const dockVisible = !!activeRoot;

  // v0.12.2：停靠坞磁吸四边——可在右工作区任意拖动（钳制在边界内），松手靠近某边
  // 即磁吸并居中停靠；停靠上/下边=横向工具栏，左/右边=纵向工具栏；停靠边与悬浮
  // 位置（比例坐标）均持久化，窗口/侧栏尺寸变化自动重新居中。
  type DockEdge = "top" | "bottom" | "left" | "right";
  interface DockState { mode: "edge" | "float"; edge: DockEdge; fx: number; fy: number; vertical: boolean }
  const DOCK_KEY = "researchfusion.toolsDock.v2";
  const DOCK_INSET = 12; // 停靠时距工作区边缘的缝隙（px）
  const DOCK_SNAP = 56;  // 磁吸阈值（px）
  const DOCK_HALF = 20;  // 药丸半高/半宽近似值，中心点停在缝隙内侧

  const loadDock = (): DockState => {
    try {
      const raw = localStorage.getItem(DOCK_KEY);
      if (raw) {
        const p = JSON.parse(raw) as Partial<DockState>;
        const edge: DockEdge = p.edge === "top" || p.edge === "left" || p.edge === "right" ? p.edge : "bottom";
        const vertical = typeof p.vertical === "boolean" ? p.vertical : edge === "left" || edge === "right";
        if (p.mode === "float" && typeof p.fx === "number" && typeof p.fy === "number") {
          return { mode: "float", edge, fx: Math.min(Math.max(p.fx, 0), 1), fy: Math.min(Math.max(p.fy, 0), 1), vertical };
        }
        if (p.mode === "edge") return { mode: "edge", edge, fx: 0.5, fy: 0.9, vertical };
      }
    } catch { /* 坏数据忽略 */ }
    return { mode: "edge", edge: "bottom", fx: 0.5, fy: 0.9, vertical: false };
  };

  const [dock, setDock] = useState<DockState>(loadDock);
  const dockRef = useRef(dock);
  const [dockDragging, setDockDragging] = useState(false);
  const [dockBox, setDockBox] = useState({ w: 0, h: 0 });
  const dockBoxRef = useRef(dockBox);
  dockBoxRef.current = dockBox;
  /** v0.12.8：药丸实测尺寸（朝向切换后由 ResizeObserver 更新，停靠定位不再依赖固定近似值） */
  const [dockSize, setDockSize] = useState({ w: 0, h: 0 });
  const dockSizeRef = useRef(dockSize);
  dockSizeRef.current = dockSize;
  const dockElRef = useRef<HTMLDivElement | null>(null);
  const dockDragRef = useRef<{ startX: number; startY: number; baseCx: number; baseCy: number; moved: boolean; pointerId: number; captured: boolean } | null>(null);

  // v0.13.23：拖动停靠坞时，内容区（.cm-content / .paper-scroll 等显式
  // `user-select:text` 的区域）仍会跟着指针划选文字。pointerdown 后立刻给
  // body 加全量禁选类，不等 5px 拖动阈值，避免选区在阈值内先成立；pointerup /
  // pointercancel / 组件卸载时恢复。
  useEffect(() => {
    // 指针尚未越过 5px 阈值就离开停靠坞时，还没有 setPointerCapture，pointerup
    // 会落在页面文字上，不会冒泡到 dock 的 React onPointerUp。用 window 级兜底
    // 清掉拖动状态和禁选类，避免一次误拖后整页永久选不了文字。
    const release = () => {
      if (!dockDragRef.current) return;
      dockDragRef.current = null;
      setDockDragging(false);
      document.body.classList.remove("rf-dock-dragging");
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
      dockDragRef.current = null;
      document.body.classList.remove("rf-dock-dragging");
    };
  }, []);

  // 工作区尺寸跟随（侧栏拖拽 / 窗口缩放 / AI 面板开合都触发重测）
  useEffect(() => {
    if (!toolsDockEl) return;
    const measure = () => setDockBox({ w: toolsDockEl.clientWidth, h: toolsDockEl.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(toolsDockEl);
    return () => ro.disconnect();
  }, [toolsDockEl]);

  // v0.12.8：药丸尺寸跟随（横/竖朝向切换、主题字体变化都会触发），供停靠定位与吸附使用
  useEffect(() => {
    const el = dockElRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setDockSize((prev) =>
        Math.abs(prev.w - rect.width) < 0.5 && Math.abs(prev.h - rect.height) < 0.5
          ? prev
          : { w: rect.width, h: rect.height },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [toolsDockEl, dock.mode, dock.vertical, dock.edge]);

  const persistDock = (next: DockState) => {
    dockRef.current = next;
    setDock(next);
    try { localStorage.setItem(DOCK_KEY, JSON.stringify(next)); } catch { /* 私密模式 */ }
  };

  // 停靠边 → 工作区内居中坐标（用实测尺寸，横/竖朝向切换后自动贴合边缘）
  const dockCenter = (edge: DockEdge, w: number, h: number): { cx: number; cy: number } => {
    const halfW = (dockSizeRef.current.w || DOCK_HALF * 2) / 2;
    const halfH = (dockSizeRef.current.h || DOCK_HALF * 2) / 2;
    switch (edge) {
      case "top": return { cx: w / 2, cy: DOCK_INSET + halfH };
      case "bottom": return { cx: w / 2, cy: h - DOCK_INSET - halfH };
      case "left": return { cx: DOCK_INSET + halfW, cy: h / 2 };
      case "right": return { cx: w - DOCK_INSET - halfW, cy: h / 2 };
    }
  };

  const dockPos = useMemo(() => {
    const { w, h } = dockBox;
    if (!w || !h) return null;
    if (dock.mode === "edge") return { ...dockCenter(dock.edge, w, h), vertical: dock.edge === "left" || dock.edge === "right" };
    return { cx: dock.fx * w, cy: dock.fy * h, vertical: dock.vertical };
  }, [dock, dockBox, dockSize]);

  const onDockPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // v0.12.4 修复：WKWebView（macOS 端即 Tauri 内嵌）里在 pointerdown 阶段就
    // setPointerCapture，会把后续 click 的重定向到捕获元素（药丸容器），按钮的
    // onClick 永远收不到——用户报「悬浮工具栏按钮点哪个都不起作用」。改为越过 5px
    // 拖动阈值、确认是拖拽时才捕获指针；纯点击不捕获，按钮 click 正常派发。
    // 只用主键启动拖坞；右键菜单不参与拖动，也避免给页面留下禁选状态。
    if (e.button !== 0) return;
    const { w, h } = dockBoxRef.current;
    if (!w || !h) return;
    const st = dockRef.current;
    const base = st.mode === "edge" ? dockCenter(st.edge, w, h) : { cx: st.fx * w, cy: st.fy * h };
    dockDragRef.current = { startX: e.clientX, startY: e.clientY, baseCx: base.cx, baseCy: base.cy, moved: false, pointerId: e.pointerId, captured: false };
    document.body.classList.add("rf-dock-dragging");
  };
  const onDockPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dockDragRef.current;
    if (!d) return;
    const { w, h } = dockBoxRef.current;
    if (!w || !h) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    if (!d.captured) {
      d.captured = true;
      e.currentTarget.setPointerCapture(d.pointerId);
    }
    d.moved = true;
    setDockDragging(true);
    // v0.12.8：拖动中按位移主方向实时切换横/竖（与 iOS 一致）；
    // 并按药丸当前实际尺寸钳制中心点，拖动过程不会滑出工作区。
    const vertical = Math.abs(dx) > Math.abs(dy);
    const rect = e.currentTarget.getBoundingClientRect();
    const halfW = rect.width / 2;
    const halfH = rect.height / 2;
    const cx = Math.min(Math.max(d.baseCx + dx, halfW + 6), w - halfW - 6);
    const cy = Math.min(Math.max(d.baseCy + dy, halfH + 6), h - halfH - 6);
    const next: DockState = { ...dockRef.current, mode: "float", fx: cx / w, fy: cy / h, vertical };
    dockRef.current = next;
    setDock(next);
  };
  const onDockPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dockDragRef.current;
    dockDragRef.current = null;
    document.body.classList.remove("rf-dock-dragging");
    if (!d) return;
    setDockDragging(false);
    if (!d.moved) return; // 纯点击，不拦截内部按钮的 click
    const { w, h } = dockBoxRef.current;
    if (!w || !h) return;
    const st = dockRef.current;
    const cx = st.fx * w;
    const cy = st.fy * h;
    // v0.12.8：按「药丸边缘到工作区边缘」的距离选最近边（实测尺寸，纵向停靠也贴边）。
    const rect = e.currentTarget.getBoundingClientRect();
    const halfW = (rect.width || dockSizeRef.current.w || DOCK_HALF * 2) / 2;
    const halfH = (rect.height || dockSizeRef.current.h || DOCK_HALF * 2) / 2;
    const candidates: Array<[DockEdge, number]> = [
      ["top", cy - halfH],
      ["bottom", h - cy - halfH],
      ["left", cx - halfW],
      ["right", w - cx - halfW],
    ];
    const [snapEdge, snapDist] = candidates.reduce((a, b) => (b[1] < a[1] ? b : a));
    if (snapDist <= DOCK_SNAP) {
      persistDock({ ...st, mode: "edge", edge: snapEdge, vertical: snapEdge === "left" || snapEdge === "right" });
    } else {
      persistDock(st);
    }
  };
  const onDockPointerCancel = () => {
    dockDragRef.current = null;
    setDockDragging(false);
    document.body.classList.remove("rf-dock-dragging");
  };

  // v0.12.3 修复：早退 return null 原先在 dock 各 hooks 之前——收起侧边栏时 hooks 数量突变，
  // React 抛「Rendered fewer hooks than during the previous render」，整棵组件树崩溃、界面全空
  // （用户报「所有控件消失，只能重启」）。早退移到全部 hooks 与停靠坞 portal 之后、aside
  // 渲染之前：侧栏收起时停靠坞仍常驻（v0.11.89 语义），仅不渲染侧栏本体。

  const toolsDock = toolsDockEl && dockVisible
    ? createPortal(
        <div
          ref={dockElRef}
          className={`notion-project-tools is-dock${dockPos?.vertical ? " dock-v" : ""}`}
          role="toolbar"
          aria-label="项目工具（可拖动，靠近边缘自动磁吸停靠）"
          style={dockPos ? {
            left: dockPos.cx,
            top: dockPos.cy,
            transform: "translate(-50%, -50%)",
            transition: dockDragging ? "none" : "left 180ms ease, top 180ms ease",
          } : { left: "50%", bottom: 24, transform: "translateX(-50%)" }}
          onPointerDown={onDockPointerDown}
          onPointerMove={onDockPointerMove}
          onPointerUp={onDockPointerUp}
          onPointerCancel={onDockPointerCancel}
        >
          {/* v0.12.8：拖动手柄——与 iOS 一致，仅作视觉提示；拖动仍由整条药丸的指针事件处理，
              长按/点击该区域不会弹出任何菜单 */}
          <span className={`notion-dock-handle${dockPos?.vertical ? " is-v" : ""}`} aria-hidden>
            <svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor">
              <circle cx="3" cy="4" r="1.1" /><circle cx="7" cy="4" r="1.1" />
              <circle cx="3" cy="8" r="1.1" /><circle cx="7" cy="8" r="1.1" />
              <circle cx="3" cy="12" r="1.1" /><circle cx="7" cy="12" r="1.1" />
            </svg>
          </span>
          {/* v0.12.39：无感同步——检查/执行/快照期间图标旋转；不阻塞编辑，点击立即排队一轮安全同步 */}
          <button
            className={`notion-tool-button${syncBusy ? " is-spinning" : ""}`}
            title={syncBusy ? "正在后台同步…（点击查看同步选项）" : "WebDAV 同步：选择项目与同步方式"}
            aria-busy={syncBusy}
            onClick={onBackgroundSync}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4" />
              <path d="M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4" />
            </svg>
          </button>
          {/* v0.13.21：问 AI 气泡的定位锚点；面板展开时按钮反白，再点或按气泡 X 收起 */}
          <button
            data-ask-ai-anchor
            className={`notion-tool-button${aiOpen ? " is-active" : ""}`}
            title={aiOpen ? "关闭问 AI（⌘J）" : "问 AI（⌘J）：从按钮上方弹出气泡，可拖动四角调整大小"}
            aria-pressed={aiOpen}
            onClick={onToggleAi}
          >
            <BotMessageSquare size={16} strokeWidth={1.8} aria-hidden />
          </button>
          {/* v0.13.46：桌面停靠坞补齐 iOS 的速记 / 新建 Markdown 入口。 */}
          <button className="notion-tool-button" title="速记：新建文字、语音或扫描笔记" aria-label="速记" onClick={() => setQuickNoteOpen(true)}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z" />
            </svg>
          </button>
          <button className="notion-tool-button" title="新建 Markdown：选择类型，以 bundle 形式创建" aria-label="新建 Markdown" onClick={() => setNewMarkdownOpen(true)}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <path d="M14 2v6h6M9 15h6M12 12v6" />
            </svg>
          </button>
          {/* v0.11.94：项目根目录画廊（列表/卡片两种显示） */}
          <button className="notion-tool-button" title="打开项目画廊（根目录的列表/卡片视图）" onClick={() => onOpenGallery("")}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></svg>
          </button>
          {/* v0.12.5：Annotation Fusion——把 Zotero 标注（annotations.md）的高亮按颜色染进转换稿。
              lucide-blend 图标（两圆交叠＝融合）；产物是主文稿旁的 .rfhl.json sidecar，不污染 md 源 */}
          <button className="notion-tool-button" title="Fusion：把 Zotero 标注（annotations.md）的高亮按颜色融合进转换稿" onClick={() => {
            if (!activeRoot) return;
            void (async () => {
              try {
                onInfo("Fusion 进行中：扫描 annotations.md 并匹配高亮…");
                const r = await runProjectFusion(activeRoot);
                if (r.bundles === 0) {
                  onInfo("Fusion：没有可融合的标注（annotations.md 缺失、无高亮条目，或目录中缺少主文稿；可先在 Zotero 面板导入/重拉标注）");
                } else {
                  onInfo(`Fusion 完成：${r.bundles} 篇文献 ${r.quotes} 条标注，匹配 ${r.matched}、未匹配 ${r.unmatched}（重新打开文稿查看染色）`);
                }
              } catch (error) {
                onError(`Fusion 失败：${error instanceof Error ? error.message : String(error)}`);
              }
            })();
          }}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="9" cy="9" r="7" /><circle cx="15" cy="15" r="7" /></svg>
          </button>
          <button className="notion-tool-button" title="git 快照历史" onClick={onOpenHistory}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><line x1="6" x2="6" y1="3" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></svg>
          </button>
          <button className="notion-tool-button" title="从 Zotero 导入文献" onClick={onImportLiterature}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" /></svg>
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
                    convertFinish(group.pdf, true, output.mdPath, activeRoot);
                    onInfo(`手写识别完成：${output.mdPath}（${output.pages} 页，${output.textChars} 字）`);
                    emitOcrDone({ root: activeRoot, imageRel: group.pdf, noteRel: output.mdPath, engine: output.engine, ocrMd: output.ocrMd, jsonRel: output.paddleJsonRel, scanPages: output.scanPages ?? [] });
                    onMutate();
                  } catch (error) {
                    convertFinish(group.pdf, false, error instanceof Error ? error.message : String(error), activeRoot);
                    onError(`${group.dir} 手写识别失败：${error instanceof Error ? error.message : String(error)}`);
                  }
                }
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (message !== "未选择文件") onError(`手写照片导入失败：${message}`);
              }
            })();
          }}>
            <Import size={14} strokeWidth={2} aria-hidden />
          </button>
          {/* v0.12.9：停靠坞撤除「导入文件到项目根目录」按钮（用户定案）——
              导入仍可从文件树右键菜单「导入文件到此处…」进入 */}
          {/* v0.12.47：按用户定案撤除「在项目根目录新建文件」按钮（新建仍可从文件树右键菜单或新建笔记入口进入） */}
        </div>,
        toolsDockEl,
      )
    : null;

  const openCreatedFromDock = (root: string, rel: string) => {
    if (root !== activeRoot) onSelect(root);
    onMutate();
    onOpenFile(rel);
  };

  const dockDialogs = (
    <>
      {quickNoteOpen && activeRoot && (
        <QuickNoteDialog
          projects={projects}
          initialRoot={activeRoot}
          onClose={() => setQuickNoteOpen(false)}
          onCreated={openCreatedFromDock}
          onMutate={onMutate}
          onInfo={onInfo}
          onError={onError}
        />
      )}
      {newMarkdownOpen && activeRoot && (
        <NewMarkdownDialog
          projects={projects}
          initialRoot={activeRoot}
          onClose={() => setNewMarkdownOpen(false)}
          onCreated={openCreatedFromDock}
          onMutate={onMutate}
        />
      )}
    </>
  );

  // 收起时仍返回停靠坞 portal（createPortal 只是元素，不进返回树就不挂载）——
  // 侧栏可以收，工具入口不能丢
  if (collapsed) return <>{toolsDock}{dockDialogs}</>;

  return (
    <aside className="notion-sidebar" aria-label="项目导航">
      {/* v0.11.68：项目工具悬浮停靠坞（实际渲染到 App 主栏底部） */}
      {toolsDock}
      {dockDialogs}
      <div className="notion-sidebar-top">
        <button
          type="button"
          className="notion-brand-mark"
          onClick={onHome}
          title="回到主页"
          aria-label="ResearchFusion 回到主页"
        >RF</button>
        <button
          className="icon-button notion-sidebar-settings"
          onClick={onOpenSettings}
          title="设置 (⌘,)"
          aria-label="设置"
        >
          <svg
            viewBox="0 0 24 24"
            width="15"
            height="15"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
      </div>
      <div className="notion-sidebar-scroll">
        {/* v0.11.71：Recent 改为最近访问的项目内文件（最多 5 个，跨项目；过滤已移除项目） */}
        {recentSection}

        {/* v0.12.8：「最爱」项目分区撤除（用户定案，与 iOS 两端统一）——项目星标仍可在
            项目右键菜单设置，侧栏统一用「收藏」（文件/目录收藏）呈现。
            v0.13.42：收藏原本误放在“展开项目”的 renderProjectActions 中，项目折叠时
            会整个消失；挪到最近之后作为顶层分区，始终可见。 */}
        {favoritesSection}

        <div className="notion-sidebar-section">
          <div className="notion-sidebar-heading">
            <button
              type="button"
              className="notion-sidebar-label notion-sidebar-collapse"
              aria-expanded={!collapsedSections.projects}
              aria-controls="notion-sidebar-projects"
              onClick={() => toggleSection("projects")}
            >
              <SidebarCaret collapsed={collapsedSections.projects} />
              全部项目
            </button>
            <div className="flex items-center gap-0.5">
              {/* v0.13.20：项目分区的同步按钮固定作用于全部项目；点按先选三种方式之一。 */}
              <button
                className="notion-row-action"
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setSyncMenu({ x: Math.max(8, rect.right - 232), y: rect.bottom + 4 });
                }}
                title="同步全部项目"
                aria-label="同步全部项目"
                aria-haspopup="menu"
                aria-expanded={!!syncMenu}
              >
                <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M13.2 6.3A5.4 5.4 0 0 0 4 4.7" />
                  <path d="M3.6 1.9v2.9h2.9" />
                  <path d="M2.8 9.7a5.4 5.4 0 0 0 9.2 1.6" />
                  <path d="M12.4 14.1v-2.9H9.5" />
                </svg>
              </button>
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
          {!collapsedSections.projects && (
            <div id="notion-sidebar-projects">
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
                        // 项目名负责打开项目主页；展开按钮只负责展开/收起。
                        // 未选中项目时先切过去（项目主页出现，同时树随之展开）；
                        // 已选中时不再调用 onSelect，避免从文件/阅读视图被强制跳回主页。
                        if (!selected) onSelect(project.root);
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
                    ) : (
                      <>
                        <span className="truncate">{project.name}</span>
                        {project.favorite && <span className="notion-project-favorite" title="已收藏" aria-label="已收藏">★</span>}
                      </>
                    )}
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
          )}
        </div>
        {!isTauri && <p className="px-3 py-3 text-[11px] text-[var(--ink-tertiary)]">浏览器演示模式 · 文件操作在桌面应用中生效</p>}

        {/* v0.11.95：「AI 助理」入口改为右下角圆形悬浮按钮（App.tsx 的 AiFab），此处不再占侧栏行 */}
      </div>

      {menu && (
        <div className="notion-menu fixed z-[70] min-w-[184px] py-1" style={{ left: menu.x, top: menu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()}>
          {menuItems.map((item) => (
            <button key={item.label} className="notion-menu-item" onClick={item.fn} role="menuitem">{item.label}</button>
          ))}
        </div>
      )}
      {/* v0.11.94：Bundle 导出格式小弹层 */}
      {exportMenu && (
        <div
          className="notion-menu fixed z-[70] min-w-[160px] py-1"
          style={{ left: Math.min(exportMenu.x, window.innerWidth - 180), top: Math.min(exportMenu.y, window.innerHeight - 220) }}
          role="menu"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <p className="px-3 py-1 text-[10px]" style={{ color: "var(--ink-tertiary)" }}>导出「{exportMenu.bundle.displayName}」</p>
          {([
            ["md", "Markdown 文稿"],
            ["pdf", "扫描版 PDF"],
            ["images", "页图（PNG/JPG）"],
            ["bib", "BibTeX 条目"],
            ["all", "全部内容"],
          ] as const).map(([format, label]) => (
            <button key={format} className="notion-menu-item" role="menuitem" onClick={() => void doBundleExport(exportMenu.bundle, format)}>
              {label}
            </button>
          ))}
        </div>
      )}
      {syncMenu && (
        <div
          className="notion-menu fixed z-[70] w-[232px] py-1"
          style={{ left: syncMenu.x, top: syncMenu.y }}
          role="menu"
          aria-label="同步全部项目"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <p className="notion-menu-label">对全部项目同步 · {projects.length} 个</p>
          {([
            ["merge", "双向合并"],
            ["local", "以本地为准"],
            ["remote", "以远端为准"],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              className="notion-menu-item"
              role="menuitem"
              onClick={() => {
                setSyncMenu(null);
                onSyncAll(mode);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {projectMenu && (
        <div className="notion-menu fixed z-[70] min-w-[184px] py-1" style={{ left: projectMenu.x, top: projectMenu.y }} role="menu" onPointerDown={(event) => event.stopPropagation()}>
          <button className="notion-menu-item" onClick={() => { onRenameProject(projectMenu.project.root, projectMenu.project.name); setRenamingRoot(projectMenu.project.root); setRenameValue(projectMenu.project.name); setProjectMenu(null); }}>重命名</button>
          <button className="notion-menu-item" onClick={() => { onToggleFavorite(projectMenu.project.root); setProjectMenu(null); }}>{projectMenu.project.favorite ? "取消收藏" : "设为收藏"}</button>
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
