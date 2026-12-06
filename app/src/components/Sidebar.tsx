import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  isTauri,
  bibtexConsolidate,
  convertAudit,
  imageEnhance,
  imageOcrSmart,
  ocrImportedGroup,
  handwritingImport,
  indexRebuild,
  indexSearch,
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
import { invalidateMentionCache } from "./PaperReader";
import { convertFinish, convertProgress, convertStart, emitPdfConverted } from "../lib/convertBus";
import type { FsItem, PdfEngine, ProjectMeta, SearchHit } from "../lib/types";

// —— 收藏（按项目根目录持久化到 localStorage） ——
const FAV_KEY = "researchfusion.favorites.v1";
const COLLAPSE_KEY = "researchfusion.sidebarCollapsed";

/** 侧栏宽度可拖拽调节（v0.10.48）：拖右缘手柄调宽，双击复位，宽度记忆。
    手柄占 8px，与栏间距 gap-2 相加 = 16px，与 AI 对话栏（gap 8 + 手柄 8）间距一致。 */
const WIDTH_KEY = "researchfusion.sidebarWidth";
const DEFAULT_WIDTH = 240;
const MIN_WIDTH = 180;
const MAX_WIDTH = 420;
const HANDLE_W = 8;

/** 显示隐藏文件开关（v0.10.53）：默认不显示以 . 开头的文件（OCR 中间产物），可随时切换 */
const SHOW_HIDDEN_KEY = "researchfusion.showHidden";
function loadShowHidden(): boolean {
  return localStorage.getItem(SHOW_HIDDEN_KEY) === "1";
}

function loadWidth(): number {
  const n = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(n) && n >= MIN_WIDTH && n <= MAX_WIDTH ? n : DEFAULT_WIDTH;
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
  onSelect: (root: string) => void;
  onOpenProject: () => void;
  onNewProject: () => void;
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

function FileIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3.5 1.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1z" />
      <path d="M9.5 1.5v3h3" />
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
              className="btn-ghost flex w-full items-center gap-1.5 px-2 py-1 text-left text-[13px]"
              style={{ paddingLeft: `${8 + depth * 14}px`, color: "var(--ink)" }}
              onClick={() => ctx.toggle(it)}
              onContextMenu={(e) => ctx.onContext(e, it)}
              title={it.rel}
            >
              <span className="shrink-0 opacity-70" style={{ color: it.kind === "dir" ? "var(--accent)" : undefined }}>
                {it.kind === "dir" ? <FolderIcon open={!!ctx.open[it.id]} /> : <FileIcon />}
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
                  <div style={{ paddingLeft: `${24 + depth * 14}px`, paddingRight: 8 }}>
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
    onSelect,
    onOpenProject,
    onNewProject,
    refreshTree,
    onOpenFile,
    onMutate,
    onImportLiterature,
    onOpenHistory,
    onError,
    pdfEngine,
    zoteroDir,
    onInfo,
  } = props;
  const [tree, setTree] = useState<FsItem[]>([]);
  const [favAll, setFavAll] = useState<Record<string, string[]>>(loadFavs);
  const favorites = activeRoot ? (favAll[activeRoot] ?? []) : [];

  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === "1");
  // 库内搜索（FTS5，250ms 防抖）
  const setCollapsedPersist = (v: boolean) => {
    setCollapsed(v);
    localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0");
  };

  // 侧栏宽度：拖拽右缘手柄调节，双击复位，宽度记忆
  const [width, setWidth] = useState(loadWidth);
  useEffect(() => {
    localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);
  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startWidth = width;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      const onMove = (ev: PointerEvent) => {
        const next = Math.round(startWidth + (ev.clientX - startX));
        setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next)));
      };
      const onUp = () => {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [width],
  );

  const toggleFav = (rel: string) => {
    if (!activeRoot) return;
    const cur = favAll[activeRoot] ?? [];
    const next = cur.includes(rel) ? cur.filter((r) => r !== rel) : [...cur, rel];
    const all = { ...favAll, [activeRoot]: next };
    setFavAll(all);
    saveFavs(all);
  };

  const toggleShowHidden = () => {
    setShowHidden((v) => {
      localStorage.setItem(SHOW_HIDDEN_KEY, v ? "0" : "1");
      return !v;
    });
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
  const [showHidden, setShowHidden] = useState<boolean>(loadShowHidden);
  // 左栏整体收起（DESIGN.md §2：可收起）；折叠态记忆，树开合状态不受影响
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!activeRoot) return;
    let dead = false;
    projList(activeRoot, showHidden).then((t) => {
      if (!dead) setTree(t);
    });
    return () => {
      dead = true;
    };
  }, [activeRoot, refreshTree, showHidden]);

  // 库内搜索：防抖 250ms；清空查询即清结果
  useEffect(() => {
    if (!activeRoot || !q.trim()) {
      setHits([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      indexSearch(activeRoot, q.trim(), 20)
        .then(setHits)
        .catch(() => setHits([]))
        .finally(() => setSearching(false));
    }, 250);
    return () => clearTimeout(t);
  }, [q, activeRoot]);

  // 点击别处关闭右键菜单
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu]);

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

  if (collapsed) {
    return (
      <button
        className="card flex w-8 shrink-0 flex-col items-center gap-2 py-3"
        onClick={() => setCollapsedPersist(false)}
        title="展开项目导航"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--ink-secondary)" }} aria-hidden>
          <path d="M6 3.5 10.5 8 6 12.5" />
        </svg>
        <span className="text-xs" style={{ writingMode: "vertical-rl", color: "var(--ink-secondary)" }}>
          项目
        </span>
      </button>
    );
  }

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
          {
            label: favorites.includes(menu.item.rel) ? "取消收藏" : "★ 收藏",
            fn: () => toggleFav(menu.item.rel),
          },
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

  return (
    <div className="flex h-full shrink-0" style={{ width: width + HANDLE_W }}>
    <aside className="card flex h-full flex-col overflow-hidden" style={{ width }}>
      <div className="flex items-center justify-between border-b px-3 py-2" style={{ borderColor: "var(--hairline)" }}>
        <span className="text-[13px] font-semibold">项目</span>
        <div className="flex gap-1">
          <button className="btn-ghost px-2 py-0.5 text-xs" onClick={onOpenProject} title="打开项目目录 (⌘O)">
            打开
          </button>
          <button className="btn-ghost px-2 py-0.5 text-xs" onClick={onNewProject} title="新建项目 (⌘N)">
            ＋新建
          </button>
          <button
            className={`btn-ghost px-1.5 py-0.5 text-xs${showHidden ? " font-semibold" : ""}`}
            onClick={toggleShowHidden}
            title={showHidden ? "隐藏以 . 开头的文件（OCR 中间产物）" : "显示以 . 开头的隐藏文件（OCR 中间产物）"}
            style={showHidden ? { color: "var(--accent)" } : undefined}
          >
            . 文件
          </button>
          <button
            className="btn-ghost px-1.5 py-0.5 text-xs"
            onClick={() => setCollapsedPersist(true)}
            title="收起项目导航"
          >
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M10 3.5 5.5 8 10 12.5" />
            </svg>
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {projects.length === 0 && (
          <p className="px-3 py-4 text-xs" style={{ color: "var(--ink-secondary)" }}>
            还没有项目。新建一个研究课题、一门课或一个自学专题吧。
          </p>
        )}
        {projects.map((p) => (
          <button
            key={p.root}
            className="btn-ghost mx-1 flex w-[calc(100%-8px)] items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[13px]"
            style={
              p.root === activeRoot
                ? {
                    // v0.10.64：选中项目 = 加粗 + 选中底色（用户决策：像系统侧栏选中项）
                    color: "var(--ink)",
                    fontWeight: 700,
                    background: "color-mix(in srgb, var(--accent) 13%, transparent)",
                  }
                : undefined
            }
            onClick={() => onSelect(p.root)}
            title={p.root}
          >
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[14px] font-bold text-white"
              style={{ background: "var(--accent)" }}
            >
              {p.name.slice(0, 1)}
            </span>
            <span className="truncate">{p.name}</span>
          </button>
        ))}

        {activeRoot && (
          <div className="mt-2 border-t pt-1" style={{ borderColor: "var(--hairline)" }}>
            {/* 收藏 */}
            {favorites.length > 0 && (
              <div className="px-2 pb-1">
                <p className="px-1 pb-0.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  ★ 收藏（{favorites.length}）
                </p>
                {favorites.map((rel) => (
                  <div key={rel} className="group flex items-center">
                    <button
                      className="btn-ghost min-w-0 flex-1 truncate px-1 py-0.5 text-left text-[12px]"
                      style={{ color: "var(--accent)" }}
                      title={rel}
                      onClick={() => onOpenFile(rel)}
                    >
                      ★ {rel.split("/").pop()}
                    </button>
                    <button
                      className="btn-ghost shrink-0 px-1 text-[11px] opacity-0 transition-opacity group-hover:opacity-60"
                      title={`取消收藏 ${rel}`}
                      onClick={() => toggleFav(rel)}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            {/* 库内搜索 */}
            <div className="px-2 pb-1">
              <input
                className="w-full rounded-md border bg-transparent px-2 py-1 text-[12px] outline-none"
                style={{ borderColor: "var(--hairline)" }}
                placeholder={searching ? "搜索中…" : "库内全文搜索（FTS5）…"}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              {q.trim() && (
                <div className="card mt-1 max-h-56 overflow-y-auto py-1" style={{ boxShadow: "0 4px 16px rgba(0,0,0,0.12)" }}>
                  {hits.length === 0 && !searching && (
                    <p className="px-2 py-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                      无结果
                    </p>
                  )}
                  {hits.map((h) => (
                    <button
                      key={h.rel}
                      className="btn-ghost block w-full px-2 py-1 text-left"
                      onClick={() => {
                        setQ("");
                        onOpenFile(h.rel);
                      }}
                    >
                      <div className="truncate text-[11px] font-medium" style={{ color: "var(--accent)" }}>
                        {h.rel}
                      </div>
                      <div className="line-clamp-2 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                        {h.snippet}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {/* 目录操作行：常用四键 + 低频五项图标平铺（v0.11.39 撤「⋯」下拉）；shrink-0 防挤压。
                v0.11.34：文字按钮改 lucide 图标（历史=history，导入文献=book-down，导入图像=image-plus，＋文件=file-plus），悬停提示保留 */}
            <div className="flex items-center gap-0.5 px-2">
              <button
                className="btn-ghost flex shrink-0 items-center px-1 py-1"
                title="git 快照历史：查看与恢复"
                onClick={onOpenHistory}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                  <path d="M12 7v5l4 2" />
                </svg>
              </button>
              <button
                className="btn-ghost flex shrink-0 items-center px-1 py-1"
                title="从 Zotero 导入文献（PDF + BibTeX + paper.md 骨架）"
                onClick={onImportLiterature}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M12 13V7" />
                  <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
                  <path d="m9 10 3 3 3-3" />
                </svg>
              </button>
              <button
                className="btn-ghost flex shrink-0 items-center px-1 py-1"
                title="导入手写笔记：多张图片（按拍摄时间自动分组、相邻重复剔除）或扫描 PDF（pdf.js 逐页拆图，汇入同一 OCR 管线）→ PaddleOCR 识别 → 另存 .scan.pdf → AI 校对 → AI 结构化"
                onClick={() => {
                  void (async () => {
                    if (!activeRoot) return;
                    try {
                      const r = await handwritingImport(activeRoot);
                      if (r.groups.length === 0) {
                        onError(r.skipped.length ? `导入失败：${r.skipped.length} 个文件无法读取拍摄时间` : "没有可导入的照片");
                        return;
                      }
                      onMutate();
                      for (const g of r.groups) {
                        onInfo(`已合成笔记 ${g.dir}（${g.pages.length} 页），开始逐页手写识别…`);
                        // v0.11.5：逐页走单图手写识别管线（与图像界面 🔤 同一入口）——
                        // 整份 PDF 走任务 API 版面检测会崩溃（文本块逐词截断），单图任务实测正常；
                        // 各页结果按页锚点合并进 note.md，再对整稿发一次 AI 校对（与旧整份流程同口径）
                        convertStart(g.pdf, `手写识别中…（${g.dir}，整份识别 ${g.pages.length} 页）`);
                        try {
                          // v0.11.6：一批次只挂一个任务条目（g.pdf），逐页进度用 convertProgress
                          // 更新同一条消息——之前每页 convertStart(pageRel) 会各建一条 running
                          // 任务且从不结束，浮窗/进度条因此永不消失
                          const o = await ocrImportedGroup(
                            activeRoot,
                            g,
                            (idx, total) => {
                              convertProgress(g.pdf, `手写识别中…（${g.dir} 第 ${idx}/${total} 页）`);
                            },
                            (msg) => convertProgress(g.pdf, msg),
                          );
                          convertFinish(g.pdf, true, o.mdPath);
                          onInfo(`手写识别完成：${o.mdPath}（${o.pages} 页，${o.textChars} 字）`);
                          emitOcrDone({
                            root: activeRoot,
                            imageRel: g.pdf,
                            noteRel: o.mdPath,
                            engine: o.engine,
                            ocrMd: o.ocrMd,
                            jsonRel: o.paddleJsonRel,
                            // v0.11.29：扫描版页图是校对的页图来源（空=回退原照路径）
                            scanPages: o.scanPages ?? [],
                          });
                          onMutate();
                        } catch (e) {
                          convertFinish(g.pdf, false, e instanceof Error ? e.message : String(e));
                          onError(`${g.dir} 手写识别失败：${e instanceof Error ? e.message : String(e)}`);
                        }
                      }
                      if (r.skipped.length) {
                        onError(
                          `${r.skipped.length} 个文件读取拍摄时间失败已跳过：${r.skipped
                            .map((s) => s.split("/").pop())
                            .join("、")}`,
                        );
                      }
                    } catch (e) {
                      const msg = e instanceof Error ? e.message : String(e);
                      if (msg !== "未选择文件") onError(`手写照片导入失败：${msg}`);
                    }
                  })();
                }}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M12 3v12" />
                  <path d="m7 10 5 5 5-5" />
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                </svg>
              </button>
              <button
                className="btn-ghost flex shrink-0 items-center px-1 py-1"
                title="在项目根目录新建文件"
                onClick={() => beginEdit("newFile", "")}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
                  <path d="M14 2v4a2 2 0 0 0 2 2h4" />
                  <path d="M9 15h6" />
                  <path d="M12 18v-6" />
                </svg>
              </button>
              {/* v0.11.39：低频五项撤下拉、平铺并列（用户裁定「图标尽可能放在外面」）；
                  悬停提示沿用原 hint，图标即入口 */}
              {moreItems.map((mi) => (
                <button
                  key={mi.label}
                  className="btn-ghost flex shrink-0 items-center px-1 py-1"
                  title={`${mi.label}：${mi.hint}`}
                  onClick={mi.fn}
                >
                  {mi.icon}
                </button>
              ))}
            </div>
            {/* 根目录的新建输入框 */}
            {editing && (editing.mode === "newFile" || editing.mode === "newDir") && editing.rel === "" && (
              <div style={{ paddingLeft: 24, paddingRight: 8 }}>
                <InlineInput
                  value={editValue}
                  onChange={setEditValue}
                  onSubmit={() => void submitEdit()}
                  onCancel={cancelEdit}
                />
              </div>
            )}
            <TreeRows
              items={tree}
              depth={0}
              ctx={{
                open,
                toggle,
                onOpenFile,
                onContext,
                favSet: new Set(favorites),
                editing,
                editValue,
                setEditValue,
                submitEdit: () => void submitEdit(),
                cancelEdit,
              }}
            />
          </div>
        )}
        {!isTauri && (
          <p className="px-3 py-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
            浏览器演示模式：文件操作在 Tauri 中生效
          </p>
        )}
      </div>

      {menu && (
        <div
          className="card fixed z-50 min-w-[132px] py-1"
          style={{ left: menu.x, top: menu.y, boxShadow: "0 8px 24px rgba(0,0,0,0.18)" }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {menuItems.map((mi) => (
            <button
              key={mi.label}
              className="btn-ghost block w-full px-3 py-1.5 text-left text-[13px]"
              onClick={mi.fn}
            >
              {mi.label}
            </button>
          ))}
        </div>
      )}
    </aside>
      {/* 拖拽手柄：8px 手柄占据栏间距，与右栏间距（gap 8 + 手柄 8 = 16px）一致；2px 细线平时隐藏、悬停显现 */}
      <div
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整侧栏宽度，双击复位"
        onPointerDown={startDrag}
        onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
        className="group relative w-2 shrink-0 cursor-col-resize"
      >
        <div
          className="absolute top-0 bottom-0 left-1/2 w-[2px] -translate-x-1/2 rounded bg-[color-mix(in_srgb,var(--accent)_55%,transparent)] opacity-0 transition-opacity duration-150 group-hover:opacity-100"
          aria-hidden
        />
      </div>
    </div>
  );
}
