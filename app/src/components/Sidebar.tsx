import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  isTauri,
  bundleExport,
  imageEnhance,
  ocrImportedGroup,
  handwritingImport,
  pickFolder,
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
import { convertPdfItem, importFilesIntoDir, ocrImageItem } from "../lib/importFlow";
import { bundleInfo, isBundleDir, type BundleInfo } from "../lib/bundle";
import type { RecentFile } from "../lib/recentFiles";
import { convertFinish, convertProgress, convertStart } from "../lib/convertBus";
import { runProjectFusion } from "../lib/fusion";
import type { FsItem, PdfEngine, ProjectMeta } from "../lib/types";
import TablerIcon from "./TablerIcon";
import FileTypeIcon from "./FileTypeIcon";
import { tablerName, tablerValue } from "../lib/projectAppearance";
// v0.12.7：收藏存储抽到 lib/favorites——画廊标题栏 ☆ 与侧栏「收藏页面」读写同一份，
// 通过 FAVS_CHANGED_EVENT 即时同步
import { FAVS_CHANGED_EVENT, loadFavs, notifyFavsChanged, saveFavs, toggleFavIn } from "../lib/favorites";

/** 显示隐藏文件开关（v0.10.53）：默认不显示以 . 开头的文件（OCR 中间产物），可随时切换 */
const SHOW_HIDDEN_KEY = "researchfusion.showHidden";
function loadShowHidden(): boolean {
  return localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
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
  /** v0.11.89：悬浮停靠坞常驻后，「新建文件」需要先把折叠的侧栏展开（内联输入在树里） */
  onRevealSidebar: () => void;
  onSelect: (root: string) => void;
  onRenameProject: (root: string, name: string) => void;
  onDeleteProject: (root: string) => void;
  onDeleteProjectFromDisk: (root: string) => void;
  onToggleFavorite: (root: string) => void;
  onEditAppearance: (root: string, tab: "icon" | "cover") => void;
  onOpenProject: () => void;
  /** v0.12.8：全库 WebDAV 同步入口（项目分区标题旁） */
  onOpenSync: () => void;
  /** v0.12.38：后台双向合并同步（不阻塞其他操作；停靠坞图标旋转提示） */
  onBackgroundSync: () => void;
  syncBusy: boolean;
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
  /** v0.11.68：项目工具条的悬浮停靠挂载点（App 主栏底部容器） */
  toolsDockEl: HTMLElement | null;
  /** v0.11.71：Recent 区——最近访问的项目内文件（最多 5 个，跨项目） */
  recentFiles: RecentFile[];
  /** 转换成功等绿色横幅提示 */
  onInfo: (msg: string) => void;
  /** v0.11.94：打开目录画廊（列表/卡片两种显示） */
  onOpenGallery: (rel: string) => void;
  /** v0.11.95：展开 AI 助理（停靠坞「问 AI」用；圆形悬浮按钮在 App.tsx，⌘J 全局） */
  /** v0.12.8：AI 按钮改为开关式——aiOpen 反映面板当前是否展开，点击在开/关间切换 */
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
    toggle: (it: FsItem) => void;
    /** v0.12.3：图标上 > 箭头的纯展开/收起（与行单击解耦——条目行单击是打开文稿） */
    chevronToggle: (it: FsItem) => void;
    onOpenFile: (rel: string) => void;
    onContext: (e: React.MouseEvent, it: FsItem) => void;
    /** v0.11.94：目录双击打开画廊 */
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
        return (
          <div key={it.id}>
            <button
              className="sidebar-row flex w-full items-center gap-1.5 px-2 py-1 text-left text-[13px]"
              style={{ paddingLeft: `${22 + depth * 14}px`, color: "var(--ink)" }}
              onClick={() => ctx.toggle(it)}
              onDoubleClick={() => {
                if (it.kind !== "dir") return;
                // 双击条目 = 打开默认 Markdown；内部文件需先展开包内容再点开
                if (isBundle) {
                  const b = bundleInfo(it);
                  if (b.md) ctx.onOpenFile(b.md);
                  else ctx.onInfo("这个条目里没有默认 Markdown；点箭头展开后可查看内部文件");
                  return;
                }
                ctx.onOpenGallery(it.rel);
              }}
              onContextMenu={(e) => ctx.onContext(e, it)}
              title={isBundle ? `${it.rel}（单击展开/收起包内容，双击打开默认 Markdown；右键可导出/查看日志）` : it.rel}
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
                  {isBundle && (
                    <span className="shrink-0 text-[10px]" style={{ color: "var(--ink-tertiary)" }} title="条目（内部文件已打包隐藏）">
                      {(it.children ?? []).length}
                    </span>
                  )}
                  {it.kind === "file" && ctx.favSet.has(it.rel) && (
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
    onRevealSidebar,
    onSelect,
    onRenameProject,
    onDeleteProject,
    onDeleteProjectFromDisk,
    onToggleFavorite,
    onEditAppearance,
    onOpenProject,
    onOpenSync,
    onBackgroundSync,
    syncBusy,
    // v0.11.78：新建项目按钮已撤除（用户定案）——prop 保留兼容 App 传参，组件内不再消费
    onOpenPalette,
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

  const toggleFav = (rel: string) => {
    if (!activeRoot) return;
    const all = toggleFavIn(favAll, activeRoot, rel);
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
    if (!menu && !projectMenu && !exportMenu) return;
    const close = () => { setMenu(null); setProjectMenu(null); setExportMenu(null); };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu, projectMenu, exportMenu]);

  const fail = (e: unknown, prefix: string) =>
    onError(`${prefix}：${e instanceof Error ? e.message : String(e)}`);

  // v0.12.3：目录行 > 箭头专用——纯展开/收起，不打开展开条目（那仍是行单击/双击的语义）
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

  const toggle = (it: FsItem) => {
    if (it.kind === "dir") {
      const parentRel = it.rel.includes("/") ? it.rel.slice(0, it.rel.lastIndexOf("/")) : "";
      if (isBundleDir(it, parentRel)) {
        // 条目：单击展开/收起包内容；双击行打开默认 Markdown（onDoubleClick）
        const willOpen = !open[it.id];
        setOpen((o) => ({ ...o, [it.id]: willOpen }));
        setBundleOpen((cur) => {
          const next = new Set(cur);
          if (willOpen) next.add(it.rel);
          else next.delete(it.rel);
          return next;
        });
        return;
      }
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
  // v0.12.3：该按钮已撤除（用户定案，新建走停靠坞），信号线移除——停靠坞「新建文件」
  // 按钮自管内联输入（onRevealSidebar + setExpandedProjectRoot + beginEdit）。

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
  const dirRels = useMemo(() => {
    const s = new Set<string>();
    const walk = (items: FsItem[]) => {
      for (const it of items) {
        if (it.kind === "dir") { s.add(it.rel); walk(it.children ?? []); }
      }
    };
    walk(tree);
    return s;
  }, [tree]);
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
    for (const rel of favorites) if (dirRels.has(rel)) exist.add(rel);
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

  const renderProjectActions = () => (
    <div className="notion-project-tree">
      {/* v0.11.79：最爱项目区挪到侧栏顶层（最近之后、项目之前），不再嵌在项目树里 */}
      {favorites.length > 0 && (
        <div className="notion-sidebar-section">
          <p className="notion-sidebar-label">收藏</p>
          {favorites.map((rel) => (
            <div key={rel} className="notion-nav-row group">
              <button
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => (dirRels.has(rel) ? onOpenGallery(rel) : onOpenFile(rel))}
                title={rel}
              >
                <span className="text-[var(--ink-tertiary)]">{dirRels.has(rel) ? "▸" : "☆"}</span>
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
    const { w, h } = dockBoxRef.current;
    if (!w || !h) return;
    const st = dockRef.current;
    const base = st.mode === "edge" ? dockCenter(st.edge, w, h) : { cx: st.fx * w, cy: st.fy * h };
    dockDragRef.current = { startX: e.clientX, startY: e.clientY, baseCx: base.cx, baseCy: base.cy, moved: false, pointerId: e.pointerId, captured: false };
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
          onPointerCancel={() => { dockDragRef.current = null; setDockDragging(false); }}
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
          {/* v0.12.38：后台同步——双向合并期间界面照常可用，仅此图标旋转 */}
          <button
            className={`notion-tool-button${syncBusy ? " is-spinning" : ""}`}
            title={syncBusy ? "正在后台同步（双向合并）…" : "后台双向合并同步（不阻塞其他操作）"}
            aria-busy={syncBusy}
            disabled={syncBusy}
            onClick={onBackgroundSync}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4" />
              <path d="M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4" />
            </svg>
          </button>
          {/* v0.11.94：AI 按钮独立入口；v0.12.8 改为开关式——面板展开时灰底反白，再点收起 */}
          <button
            className={`notion-tool-button${aiOpen ? " is-active" : ""}`}
            title={aiOpen ? "收起 AI 助理（⌘J）" : "问 AI（⌘J）：展开 AI 助理，可项目问答/解释选中/润色/速记"}
            aria-pressed={aiOpen}
            onClick={onToggleAi}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" /><path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></svg>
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
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /></svg>
          </button>
          {/* v0.12.9：停靠坞撤除「导入文件到项目根目录」按钮（用户定案）——
              导入仍可从文件树右键菜单「导入文件到此处…」进入 */}
          <button className="notion-tool-button" title="在项目根目录新建文件" onClick={() => {
            // v0.11.89：停靠坞常驻后，项目行可能折叠、侧栏也可能已收起——
            // 内联输入框在树里，先展开侧栏与活动项目再落输入框，否则看不到正在输入的文件名
            onRevealSidebar();
            if (activeRoot) setExpandedProjectRoot(activeRoot);
            beginEdit("newFile", "");
          }}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /><path d="M9 15h6M12 12v6" /></svg>
          </button>
        </div>,
        toolsDockEl,
      )
    : null;

  // 收起时仍返回停靠坞 portal（createPortal 只是元素，不进返回树就不挂载）——
  // 侧栏可以收，工具入口不能丢
  if (collapsed) return <>{toolsDock}</>;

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
                  <span className="notion-project-glyph" style={{ color: "var(--ink-tertiary)" }}>{recentGlyph(f.rel)}</span>
                  <span className="min-w-0 flex-1 truncate text-left">{f.rel.split("/").pop()}</span>
                  <span className="ml-1 shrink-0 truncate text-[10px]" style={{ color: "var(--ink-tertiary)" }}>
                    {projects.find((p) => p.root === f.root)?.name}
                  </span>
                </button>
              ))}
            </div>
          );
        })()}

        {/* v0.12.8：「最爱」项目分区撤除（用户定案，与 iOS 两端统一）——项目星标仍可在
            项目右键菜单设置，侧栏统一用「收藏」（文件/目录收藏）呈现。 */}

        <div className="notion-sidebar-section">
          <div className="notion-sidebar-heading">
            <p className="notion-sidebar-label">项目</p>
            <div className="flex items-center gap-0.5">
              {/* v0.12.8：全库 WebDAV 同步入口（与 iOS 一致，放在项目分区「+」旁） */}
              <button className="notion-row-action" onClick={onOpenSync} title="WebDAV 同步（全部项目）" aria-label="WebDAV 同步">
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
