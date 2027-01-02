import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Sidebar from "./components/Sidebar";
import CmdPalette from "./components/CmdPalette";
import { blockRefInsertCtx, buildBlockRefPickerItems, bumpBlockIndex, getBlockLabels } from "./lib/blockRefs";
import { blocksLabelBackfill } from "./lib/bridge";
import EditorPane from "./components/EditorPane";
import ChatPanel from "./components/ChatPanel";
import DirGallery from "./components/DirGallery";
import ProjectHome from "./components/ProjectHome";
import StatusBar from "./components/StatusBar";
import ProjectSyncDialog from "./components/ProjectSyncDialog";
import ProjectAppearanceDialog from "./components/ProjectAppearanceDialog";
import { runAllManualSync, type ManualSyncMode } from "./lib/manualSync";

import SettingsDialog from "./components/SettingsDialog";
import NewProjectDialog from "./components/NewProjectDialog";
import ZoteroDialog from "./components/ZoteroDialog";
import GitDialog from "./components/GitDialog";
import CitationVerifyDialog from "./components/CitationVerifyDialog";
import Welcome from "./components/Welcome";
import {
  buildOcrNoteText,
  davSyncApply,
  davSyncCheck,
  debugLogAppend,
  envRefine,
  gitInit,
  gitSnapshot,
  ensureGitignoreCas,
  cleanCasArtifacts,
  normalizeBundleDirs,
  isTauri,
  loadDavConfig,
  loadLlmConfig,
  llmProofread,
  literatureWrapLoose,
  noteScanFinish,
  notesAutolink,
  listProposals,
  migrateResearchDir,
  notesNormalize,
  noteStructure,
  renameNoteByHeading,
  noteDatedRename,
  pdfAudit,
  pdfAuditFix,
  pdfCheckPagination,
  pdfHealth,
  pdfRefReconcile,
  pickFolder,
  projCreate,
  projDelete,
  projExists,
  projRead,
  projWrite,
  type DavSyncApplyReport,
  type DavSyncCheckReport,
} from "./lib/bridge";
import { onOcrDone, onProofreadEvent, startProofreadListener } from "./lib/proofreadBus";
import { migrateLiteratureFusion } from "./lib/literatureFusion";
import { isLiteratureDisplayRel } from "./lib/bundleNames";
import { extractReferences } from "./lib/paper";
import ProofreadDialog from "./components/ProofreadDialog";
import ProposalCenter from "./components/ProposalCenter";
import RunDialog from "./components/RunDialog";
import LitSearchDialog from "./components/LitSearchDialog";
import ConvertBanner from "./components/ConvertBanner";
import { convertFinish, convertStart, toastDismissKey, toastPush } from "./lib/convertBus";
import { loadRecentFiles, pushRecentFile, remapFusedRel, saveRecentFiles, type RecentFile } from "./lib/recentFiles";
import {
  auditClear,
  auditPatch,
  auditStart,
  getAudit,
  onPdfConverted,
  registerAuditFixHandler,
  startConvertListener,
} from "./lib/convertBus";
import { applyAppearance, loadSettings, saveSettings } from "./lib/settings";
import { getEditorTheme } from "./lib/editorThemes";
import { readProjectFileMetadata, writeProjectFileMetadata } from "./lib/projectAppearance";
import {
  emptySyncStatus,
  enqueueProjectSync,
  getManualSyncIntent,
  getSyncActivitySnapshot,
  subscribeSyncActivity,
  syncPendingCount,
  type ProjectSyncStatus,
} from "./lib/syncCoordinator";
import type { PdfEngine, Preferences, ProjectMeta } from "./lib/types";

const PROJECTS_KEY = "researchhub.projects.v1";
const SIDEBAR_COLLAPSE_KEY = "researchfusion.sidebarCollapsed";
const SIDEBAR_WIDTH_KEY = "researchfusion.sidebarWidth";

function loadPanelWidth(key: string, fallback: number, min: number, max: number) {
  const n = Number(localStorage.getItem(key));
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** 把 unknown 错误转成可读的简短文本 */
function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function loadProjects(): ProjectMeta[] {
  try {
    return JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export default function App() {
  const [projects, setProjects] = useState<ProjectMeta[]>(loadProjects);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const [activeRoot, setActiveRoot] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === "1");
  /** Quiet 阶段3：专注模式临时收起侧栏与状态栏，不修改用户原来的侧栏折叠偏好。 */
  const [focusMode, setFocusMode] = useState(false);
  // v0.11.66：顶部「新建页面」按钮信号（Sidebar 监听递增，在活动项目根目录发起新建文件）
  // v0.12.3：顶部「新建页面」按钮撤除（用户定案）——newPageSignal 信号线随之退役，
  // 新建文件统一走停靠坞按钮（ dock 内 beginEdit 路径）
  /** v0.11.68：项目工具悬浮停靠坞的挂载点（.notion-main 内的容器，Sidebar 将工具条 portal 进来） */
  const [toolsDockEl, setToolsDockEl] = useState<HTMLElement | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadPanelWidth(SIDEBAR_WIDTH_KEY, 248, 180, 420));
  /** v0.13.21：问 AI 改为停靠坞上方的气泡浮窗（不再占第三列）；对话状态随 ChatPanel 常驻保留。 */
  const [askAiOpen, setAskAiOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectSyncOpen, setProjectSyncOpen] = useState(false);
  const [proposalOpen, setProposalOpen] = useState(false);
  /** v0.13.52：运行账本详情弹窗（rf-open-run 事件打开）。 */
  const [runOpen, setRunOpen] = useState<{ root: string; runId: string } | null>(null);
  const [proposalCount, setProposalCount] = useState(0);
  /** v0.12.39：无感 WebDAV 同步——所有同步/检查/git 快照活动由 syncCoordinator 统一计数 */
  const syncBusy = useSyncExternalStore(subscribeSyncActivity, getSyncActivitySnapshot, getSyncActivitySnapshot);
  const [syncStatus, setSyncStatus] = useState<Record<string, ProjectSyncStatus>>({});
  const [appearanceRequest, setAppearanceRequest] = useState<{ root: string; tab: "icon" | "cover" } | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [zoteroOpen, setZoteroOpen] = useState(false);
  const [litSearchOpen, setLitSearchOpen] = useState(false);
  /** v0.15.0：引用核验对话框（当前文档参考文文献或用户粘贴，不依赖 Zotero）。 */
  const [citationVerifySeed, setCitationVerifySeed] = useState<{ root: string; rel?: string; references: string[] } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** v0.14.0：null=全部快照；字符串=只列该文档（含重命名）的 git 历史。 */
  const [historyRel, setHistoryRel] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** v0.11.72：⌘K 选择器模式（插入块引用等），非 null 时面板只显示这些条目 */
  const [palettePicker, setPalettePicker] = useState<{ title: string; items: { id: string; label: string; hint?: string; run: () => void }[] } | null>(null);
  /** v0.11.94：目录画廊——非 null 时主栏显示画廊（子目录的列表/卡片两种显示） */
  const [galleryDir, setGalleryDir] = useState<string | null>(null);
  /** 项目名/项目图标打开的是项目内容主页；文件与目录由明确动作打开。 */
  const [homeOpen, setHomeOpen] = useState(false);
  /** v0.11.94：AI 独立入口聚焦信号（侧栏「AI 助理」/停靠坞「问 AI」/⌘J → 展开面板并聚焦输入） */
  const [chatFocusSignal, setChatFocusSignal] = useState(0);
  /** 设置对话框的主题/配色即时预览（未保存）；null = 用已保存的设置 */
  const [previewTheme, setPreviewTheme] = useState<{ theme: string; palette: string | null } | null>(null);
  const [refreshTree, setRefreshTree] = useState(0);

  /** v0.13.13：打开项目时把旧的 `_research/` 迁到隐藏的 `.research/`（幂等，保留新目录内容）。 */
  useEffect(() => {
    if (!activeRoot || !isTauri) return;
    let dead = false;
    migrateResearchDir(activeRoot)
      .then((migrated) => {
        if (!dead && migrated) setRefreshTree((n) => n + 1);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [activeRoot]);

  /** v0.13.0：状态栏 AI 提案待审数量（active 项目；读取失败不影响主流程）。 */
  useEffect(() => {
    if (!activeRoot || !isTauri) {
      setProposalCount(0);
      return;
    }
    let dead = false;
    listProposals(activeRoot)
      .then((xs) => {
        if (!dead) setProposalCount(xs.filter((p) => p.status === "pending" || p.status === "conflict").length);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [activeRoot, refreshTree]);

  /** v0.13.0：AI 助理里的「证明体检」等入口完成后，立即刷新状态栏提案计数。 */
  useEffect(() => {
    const onProposalsChanged = () => setRefreshTree((n) => n + 1);
    window.addEventListener("rf:proposals-changed", onProposalsChanged);
    return () => window.removeEventListener("rf:proposals-changed", onProposalsChanged);
  }, []);
  /** v0.13.0 Phase 1：选区工具条「问 AI」→ 展开并聚焦 AI 面板（prompt 由 ChatPanel 监听同一事件预填）。 */
  useEffect(() => {
    const onAskAi = () => {
      setAskAiOpen(true);
      setChatFocusSignal((n) => n + 1);
    };
    window.addEventListener("rf-ask-ai", onAskAi);
    return () => window.removeEventListener("rf-ask-ai", onAskAi);
  }, []);
  /** v0.13.5：统一工具栏「体检」→ 展开 AI 面板（ChatPanel 监听同一事件运行体检）。 */
  useEffect(() => {
    const onProofAudit = () => {
      setAskAiOpen(true);
      setChatFocusSignal((n) => n + 1);
    };
    window.addEventListener("rf-proof-audit", onProofAudit);
    return () => window.removeEventListener("rf-proof-audit", onProofAudit);
  }, []);
  /** v0.13.0 Phase 1（2.2）：笔记抽屉里的 AI 提案条目 → 打开全局提案箱审阅。 */
  useEffect(() => {
    const onOpenProposals = () => setProposalOpen(true);
    window.addEventListener("rf-open-proposals", onOpenProposals);
    return () => window.removeEventListener("rf-open-proposals", onOpenProposals);
  }, []);
  /** v0.13.52：运行引用 / CAS 输出 / 提案来源里的 run:<id> → 打开运行记录详情。 */
  useEffect(() => {
    const onOpenRun = (ev: Event) => {
      const d = (ev as CustomEvent<{ runId?: string; root?: string }>).detail;
      const runId = d?.runId?.trim();
      if (!runId) return;
      const root = d?.root || activeRoot;
      if (root) setRunOpen({ root, runId });
    };
    window.addEventListener("rf-open-run", onOpenRun);
    return () => window.removeEventListener("rf-open-run", onOpenRun);
  }, [activeRoot]);
  /** v0.13.1 Phase 1：AI 证据链接 [S#]（`rel.md#L12` / `#audit:12`）→ 打开源文件并跳转。 */
  useEffect(() => {
    const onOpenSource = (ev: Event) => {
      const d = (ev as CustomEvent<{ rel?: string; anchor?: string }>).detail;
      if (!d?.rel) return;
      setOpenFileReq({
        rel: d.rel,
        n: Date.now(),
        ...(d.anchor ? { anchor: d.anchor } : {}),
      });
    };
    window.addEventListener("rf-open-source", onOpenSource);
    return () => window.removeEventListener("rf-open-source", onOpenSource);
  }, []);
  // v0.11.18：信息/错误提示并入右下角角落气泡栈（convertBus toast，灰色磨砂、按先后上堆）。
  // setInfo/setError 保留原签名（msg 传 null = 撤下当前这条），调用点零改动。
  const setInfo = useCallback((msg: string | null) => {
    if (msg === null) {
      toastDismissKey("app-info");
      return;
    }
    toastPush("info", msg, "app-info");
  }, []);
  const setError = useCallback((msg: string | null) => {
    if (msg === null) {
      toastDismissKey("app-error");
      return;
    }
    toastPush("error", msg, "app-error");
  }, []);
  /** 目录树 → 编辑器的文件打开请求 */
  const [openFileReq, setOpenFileReq] = useState<{ rel: string; n: number; anchor?: string } | null>(null);
  /** 编辑器当前活动标签（顶部工具条面包屑） */
  const [activeFile, setActiveFile] = useState<string | null>(null);
  /** v0.11.71：Recent 区数据源——最近访问的项目内文件（最多 5 个，跨项目） */
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>(loadRecentFiles);
  /** 项目切换后的首个标签上报是 EditorPane 挂载恢复（默认 project.md），不算访问 */
  const recentRootRef = useRef(activeRoot);
  /** activeFile 的 ref 镜像：供异步回调（结构化改名等）读取而不引入 effect 重订阅 */
  const activeFileRef = useRef<string | null>(null);
  activeFileRef.current = activeFile;
  const activeRootRef = useRef<string | null>(null);
  activeRootRef.current = activeRoot;
  /** v0.15.0：EditorPane 页面菜单或 ⌘K 打开引用核验；事件可携带已提取的 references。 */
  useEffect(() => {
    const onVerify = (ev: Event) => {
      const detail = (ev as CustomEvent<{ root?: string; rel?: string; references?: string[] }>).detail;
      const root = detail?.root || activeRootRef.current;
      if (!root) return;
      const rel = detail?.rel || activeFileRef.current || "";
      const references = detail?.references;
      if (Array.isArray(references)) {
        setCitationVerifySeed({ root, rel: rel || undefined, references });
        return;
      }
      setError(null);
      if (!rel) {
        setCitationVerifySeed({ root, references: [] });
        return;
      }
      void projRead(root, rel)
        .then((text) => setCitationVerifySeed({ root, rel, references: extractReferences(text).entries.map((e) => e.text) }))
        .catch((err) => setError(`读取参考文献失败：${errText(err)}`));
    };
    window.addEventListener("rf-verify-references", onVerify);
    return () => window.removeEventListener("rf-verify-references", onVerify);
  }, [setError]);
  /** v0.11.71：活动标签上报——记入 Recent（跳过项目切换后的挂载恢复上报） */
  const handleActiveFile = useCallback(
    (rel: string | null) => {
      setActiveFile(rel);
      const mountReport = recentRootRef.current !== activeRoot;
      recentRootRef.current = activeRoot;
      if (!rel || !activeRoot || mountReport) return;
      setRecentFiles((cur) => {
        const next = pushRecentFile(cur, activeRoot, rel);
        saveRecentFiles(next);
        return next;
      });
    },
    [activeRoot],
  );
  /** ⌘W → 关闭当前标签页的请求（n 递增） */
  const [closeTabReq, setCloseTabReq] = useState<{ n: number }>({ n: 0 });
  // v0.10.33：AI 质检状态已挪入 convertBus（右下角气泡，非模态），此处不再持有
  /** AI 校对照确认弹窗的数据；null = 未在校对 */
  const [proofread, setProofread] = useState<{
    root: string;
    imageRel: string;
    noteRel: string;
    stem: string;
    original: string;
    corrected: string;
  } | null>(null);
  const [prefs, setPrefs] = useState<Preferences>(loadSettings);
  /** v0.12.39：各项目编辑器里尚未保存的本地相对路径（自动同步 pull 不覆盖它们） */
  const dirtyFilesRef = useRef<Record<string, string[]>>({});
  const lastSyncAttemptRef = useRef<Map<string, number>>(new Map());
  const startupSyncScanRef = useRef(false);
  // v0.10.42：深色外观实时状态（system 模式下跟随系统切换）
  const [sysDark, setSysDark] = useState<boolean>(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const fn = () => setSysDark(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);
  // v0.10.56：有效暗色 = 应用深浅 OR 编辑器调色板为暗（与 applyAppearance 的
  // data-theme 判据一致）——PDF 反色 / 中心栏调色板注入 / 阅读夜纸全走同一判据
  const appDark =
    prefs.theme === "dark" || (prefs.theme === "system" && sysDark) || getEditorTheme(prefs.editorTheme).dark;

  // 冷启动即应用已保存的外观（主题强调色 / 深浅模式 / 编辑器字体字号）
  useEffect(() => {
    applyAppearance(loadSettings());
  }, []);
  // PDF→MD 转换引擎（设置里可选 MinerU / MiniCPM-OCR / OXR）
  const pdfEngine: PdfEngine = prefs.pdfEngine ?? "mineru";

  useEffect(() => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects));
  }, [projects]);
  useEffect(() => {
    localStorage.setItem(SIDEBAR_COLLAPSE_KEY, sidebarCollapsed ? "1" : "0");
  }, [sidebarCollapsed]);
  useEffect(() => {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
  }, [sidebarWidth]);

  const startSidebarResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    const min = 180;
    const max = 420;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    const onMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      setSidebarWidth(Math.round(Math.min(max, Math.max(min, startWidth + delta))));
    };
    const onUp = () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, [sidebarWidth]);

  const projectRootsKey = projects.map((project) => project.root).join("\n");
  useEffect(() => {
    if (!isTauri || !projectRootsKey) return;
    let dead = false;
    void (async () => {
      const updates = await Promise.all(projects.map(async (project) => {
        const parsed = await readProjectFileMetadata(project.root);
        if (!parsed) return null;
        const icon = parsed.icon ?? undefined;
        // 旧元数据没有 favorite：保留本机值；一旦任一端写入布尔值，即随项目同步到另一端。
        const favorite = typeof parsed.favorite === "boolean" ? parsed.favorite : !!project.favorite;
        if (icon === project.icon && favorite === !!project.favorite) return null;
        return { root: project.root, icon, favorite };
      }));
      if (dead || updates.every((item) => item === null)) return;
      setProjects((items) => items.map((item) => {
        const hit = updates.find((update) => update?.root === item.root);
        return hit ? { ...item, icon: hit.icon, favorite: hit.favorite } : item;
      }));
    })();
    return () => { dead = true; };
  }, [projectRootsKey, refreshTree]);

  // 启动时校验：磁盘上已不存在的项目（目录被删/移动）从列表移除
  useEffect(() => {
    if (!isTauri) return;
    let dead = false;
    void (async () => {
      const results = await Promise.all(
        projects.map(async (p) => ({ p, ok: await projExists(p.root) })),
      );
      if (dead) return;
      const missing = results.filter((r) => !r.ok).map((r) => r.p);
      if (missing.length === 0) return;
      setProjects((ps) => ps.filter((p) => !missing.some((m) => m.root === p.root)));
      setActiveRoot((cur) =>
        cur && missing.some((m) => m.root === cur) ? null : cur,
      );
      setError(
        `已移除 ${missing.length} 个磁盘上不存在（可能被删除或移动）的项目：${missing
          .map((m) => m.name)
          .join("、")}`,
      );
    })();
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const active = projects.find((p) => p.root === activeRoot) ?? null;

  // 每个项目首次成为当前项目（包括从“打开项目”回来）都先落在一页项目主页。
  // 已经打开文件时由下面 openFileReq 的 effect 立即切回编辑/阅读视图。
  useEffect(() => {
    if (activeRoot) setHomeOpen(true);
  }, [activeRoot]);
  useEffect(() => {
    if (openFileReq) setHomeOpen(false);
  }, [openFileReq]);

  const bumpTree = useCallback(() => {
    setRefreshTree((n) => n + 1);
    bumpBlockIndex(); // v0.11.72：块引用标签索引随树变化失效
  }, []);

  const patchSyncStatus = useCallback((root: string, patch: Partial<ProjectSyncStatus>) => {
    setSyncStatus((cur) => ({
      ...cur,
      [root]: { ...emptySyncStatus(), ...(cur[root] ?? {}), ...patch },
    }));
  }, []);

  /** 手动打点 / 其它自动快照也进同一 FIFO，并点亮工具栏的「同步中」动画。 */
  const queueSnapshot = useCallback((root: string, message?: string) => {
    void enqueueProjectSync(root, () => gitSnapshot(root, message)).catch(() => undefined);
  }, []);

  const handleDirtyFilesChange = useCallback((root: string, rels: string[]) => {
    if (rels.length) dirtyFilesRef.current[root] = rels;
    else delete dirtyFilesRef.current[root];
  }, []);

  const refreshAfterPull = useCallback((root: string, pulled: string[]) => {
    bumpTree();
    if (root === activeRootRef.current && activeFileRef.current && pulled.includes(activeFileRef.current)) {
      setOpenFileReq({ rel: activeFileRef.current, n: Date.now() });
    }
  }, [bumpTree]);

  // v0.12.39：无感 WebDAV 同步的一轮——只读检查 → 无歧义方向用 auto 执行 → 前后 git 快照。
  // 同项目一律进 syncCoordinator 的 FIFO；用户若在检查后手动发起方向，放弃本轮自动执行。
  const runAutoSyncRound = useCallback(async (
    root: string,
    trigger: "startup" | "interval" | "focus" | "switch" | "manual" = "interval",
  ): Promise<boolean> => {
    const manual = trigger === "manual";
    const cfg = loadDavConfig();
    if (!cfg) {
      if (manual) setError("未配置 WebDAV：请在 设置 → WebDAV与同步 填写地址、账号与第三方应用密码");
      return false;
    }
    lastSyncAttemptRef.current.set(root, Date.now());
    const epoch = getManualSyncIntent(root);
    try {
      const result = await enqueueProjectSync<{
        check: DavSyncCheckReport;
        report: DavSyncApplyReport | null;
        preempted?: boolean;
      } | null>(root, async () => {
        let check: DavSyncCheckReport;
        try {
          check = await davSyncCheck(cfg, root);
        } catch (e) {
          patchSyncStatus(root, { lastAt: Date.now(), error: errText(e) });
          if (manual) setError(`WebDAV 同步检查失败：${errText(e)}`);
          return null;
        }
        patchSyncStatus(root, {
          pending: syncPendingCount(check),
          lastAt: Date.now(),
          firstSync: check.firstSync,
          error: null,
        });
        // 用户已手动点了方向：让手动选择优先，本轮自动轮在检查后止步
        if (getManualSyncIntent(root) !== epoch) return { check, report: null, preempted: true };
        const pushable = check.localNewer.length + check.localOnly.length;
        const pullable = check.remoteNewer.length + check.remoteOnly.length;
        if (check.firstSync || pushable + pullable === 0) return { check, report: null };
        try {
          if (isTauri) await gitSnapshot(root);
        } catch (e) {
          patchSyncStatus(root, { error: `同步前 git 快照失败，已跳过本轮：${errText(e)}` });
          if (manual) setError(`同步前 git 快照失败，本轮未改动任何文件：${errText(e)}`);
          return null;
        }
        // 等待快照期间用户可能已在同步中心点了一个方向；手动选择永远优先。
        if (getManualSyncIntent(root) !== epoch) return { check, report: null, preempted: true };
        let report: DavSyncApplyReport;
        try {
          report = await davSyncApply(cfg, root, "auto", dirtyFilesRef.current[root] ?? []);
        } catch (e) {
          patchSyncStatus(root, { error: errText(e) });
          if (manual) setError(`WebDAV 同步失败：${errText(e)}`);
          return null;
        }
        if ((report.pushed.length || report.pulled.length) && isTauri) {
          try {
            const parts = [
              report.pushed.length ? `推送 ${report.pushed.length}` : "",
              report.pulled.length ? `拉取 ${report.pulled.length}` : "",
            ].filter(Boolean);
            await gitSnapshot(root, `同步快照：${parts.join(" / ")}`);
          } catch (e) {
            patchSyncStatus(root, { error: `同步后 git 快照失败：${errText(e)}` });
          }
        }
        return { check, report };
      });
      if (!result) return false;
      if (result.preempted) return false;
      const { check, report } = result;
      if (!report) {
        if (manual) {
          if (check.firstSync) setInfo("首次同步需要选择方向：请点右下角同步按钮打开同步中心");
          else if (syncPendingCount(check) > 0) setInfo(`没有可自动同步的项；还有 ${syncPendingCount(check)} 项需要你在同步中心处理`);
          else setInfo("已是最新：两端一致");
        }
        return false;
      }
      const moved = report.pushed.length + report.pulled.length;
      if (moved > 0) {
        refreshAfterPull(root, report.pulled);
        setInfo(`自动同步：推送 ${report.pushed.length} 个文件 · 拉取 ${report.pulled.length} 个文件`);
      } else if (manual) {
        setInfo(report.errors && report.errors.length ? `同步未完成：${report.errors.join("；")}` : "没有可自动同步的项");
      }
      patchSyncStatus(root, {
        lastAt: Date.now(),
        pending: syncPendingCount(check),
        lastPushed: report.pushed.length,
        lastPulled: report.pulled.length,
        error: report.errors && report.errors.length ? report.errors.join("；") : null,
      });
      if (report.errors && report.errors.length && manual) setError(`部分文件同步失败：${report.errors.join("；")}`);
      return moved > 0;
    } catch (e) {
      patchSyncStatus(root, { lastAt: Date.now(), error: errText(e) });
      if (manual) setError(`WebDAV 同步失败：${errText(e)}`);
      return false;
    }
  }, [patchSyncStatus, refreshAfterPull]);

  // v0.12.39：启动后全库扫描（当前项目优先，其余串行；只自动安全方向）。
  useEffect(() => {
    if (!isTauri) return;
    if (prefs.autoSync === false) {
      startupSyncScanRef.current = false;
      return;
    }
    if (startupSyncScanRef.current) return;
    startupSyncScanRef.current = true;
    const ordered = [...projectsRef.current].sort(
      (a, b) => Number(b.root === activeRootRef.current) - Number(a.root === activeRootRef.current),
    );
    void (async () => {
      for (const p of ordered) await runAutoSyncRound(p.root, "startup");
    })();
  }, [prefs.autoSync, runAutoSyncRound]);

  // v0.12.39：回前台 / 联网 / 切换项目（距上次尝试 ≥2 分钟）与每 10 分钟检查当前项目。
  useEffect(() => {
    if (!isTauri || prefs.autoSync === false) return;
    const maybe = (trigger: "focus" | "switch") => {
      const root = activeRootRef.current;
      if (!root) return;
      if (Date.now() - (lastSyncAttemptRef.current.get(root) ?? 0) < 120_000) return;
      void runAutoSyncRound(root, trigger);
    };
    maybe("switch");
    const onFocus = () => maybe("focus");
    const onVisible = () => {
      if (document.visibilityState === "visible") maybe("focus");
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [activeRoot, prefs.autoSync, runAutoSyncRound]);

  useEffect(() => {
    if (!isTauri || prefs.autoSync === false) return;
    let cancelled = false;
    let timer = 0;
    const schedule = (delay: number) => {
      timer = window.setTimeout(() => {
        if (cancelled) return;
        const tick = async () => {
          const root = activeRootRef.current;
          if (root) await runAutoSyncRound(root, "interval");
          // 从上一轮结束时再计时 10 分钟：慢网络/大项目不会导致检查请求堆积。
          if (!cancelled) schedule(10 * 60_000);
        };
        void tick();
      }, delay);
    };
    schedule(10 * 60_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [prefs.autoSync, runAutoSyncRound]);

  // v0.12.9：项目激活时迁移 literature 条目为 <slug>-fusion.md（幂等：改名 + 元信息进 frontmatter + 粘贴转换稿）
  const migratedRoots = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const project of projects) {
      if (migratedRoots.current.has(project.root)) continue;
      migratedRoots.current.add(project.root);
      // v0.13.32：老项目 .gitignore 补 cas/ 规则（CAS 产物不进 git 快照）
      void ensureGitignoreCas(project.root).catch(() => {});
      void migrateLiteratureFusion(project.root)
        .then((changed) => {
          if (!changed) return;
          // 迁移后把最近记录里的 paper.md 指向新的融合稿，避免点开即失效
          setRecentFiles((list) => {
            const next = list.map((f) => (f.root === project.root ? { ...f, rel: remapFusedRel(f.rel) } : f));
            saveRecentFiles(next);
            return next;
          });
          bumpTree();
        })
        .catch(() => { /* 迁移失败不阻塞主流程 */ });
      // v0.12.27：文献根层「平铺导入」的历史文件收进 bundle（仅单组时生效，幂等）
      void literatureWrapLoose(project.root)
        .then((moved) => {
          if (moved.length === 0) return;
          const map = new Map(moved);
          setRecentFiles((list) => {
            const next = list.map((f) => {
              if (f.root !== project.root) return f;
              const to = map.get(f.rel);
              return to ? { ...f, rel: to } : f;
            });
            saveRecentFiles(next);
            return next;
          });
          bumpTree();
        })
        .catch(() => { /* 迁移失败不阻塞主流程 */ });
      // v0.12.26：notes bundle 命名迁移（yy-mm-dd-短标题；目录与主文件同 stem，幂等）
      void notesNormalize(project.root)
        .then(({ dirs }) => {
          if (dirs.length === 0) return;
          // 被改名目录里的最近打开记录指向新的主文件
          setRecentFiles((list) => {
            const next = list.map((f) => {
              if (f.root !== project.root) return f;
              for (const [from, to] of dirs) {
                if (!f.rel.startsWith(`${from}/`)) continue;
                const rest = f.rel.slice(from.length + 1);
                const stem = to.slice(to.lastIndexOf("/") + 1);
                const name = rest.toLowerCase().endsWith(".md")
                  ? `${stem}.md`
                  : rest.toLowerCase().endsWith(".pdf")
                    ? `${stem}.pdf`
                    : rest;
                return { ...f, rel: `${to}/${name}` };
              }
              return f;
            });
            saveRecentFiles(next);
            return next;
          });
          bumpTree();
        })
        .catch(() => { /* 迁移失败不阻塞主流程 */ });
    }
  }, [projects, bumpTree]);

  const removeProjectFromLibrary = useCallback((root: string) => {
    setProjects((items) => items.filter((item) => item.root !== root));
    if (activeRoot === root) {
      setActiveRoot(null);
      setActiveFile(null);
      setOpenFileReq(null);
    }
  }, [activeRoot]);

  // 打开现有项目目录：项目库已设置时从库文件夹开始浏览
  const openProject = useCallback(async () => {
    const root = await pickFolder(prefs.projectLibrary || undefined);
    if (!root) return;
    const name = root.split("/").filter(Boolean).pop() ?? root;
    setProjects((ps) =>
      ps.some((p) => p.root === root)
        ? ps.map((p) => (p.root === root ? { ...p, lastOpenedAt: Date.now() } : p))
        : [...ps, { root, name, type: "科研课题", lastOpenedAt: Date.now() }],
    );
    setActiveRoot(root);
  }, [prefs.projectLibrary]);

  // 新建项目：先登记到界面并选中，git 初始化在后台做、失败只提示不阻塞
  const createProject = useCallback(
    async (parent: string, name: string, type: ProjectMeta["type"], desc: string) => {
      const root = await projCreate(parent, name, type, desc);
      setProjects((ps) => [...ps.filter((p) => p.root !== root), { root, name, type, lastOpenedAt: Date.now() }]);
      setActiveRoot(root);
      bumpTree();
      if (isTauri) {
        try {
          await gitInit(root);
        } catch (e) {
          setError(`项目已创建，但 git 初始化失败（不影响使用）：${errText(e)}`);
        }
      }
    },
    [bumpTree],
  );

  const savePrefs = useCallback((next: Preferences) => {
    setPrefs(next);
    saveSettings(next);
    applyAppearance(next);
  }, []);

  // 全局快捷键（⌘, 设置 / ⌘O 打开 / ⌘N 新建 / ⌘S 保存即快照由编辑器内处理）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (e.altKey && !e.metaKey && !e.ctrlKey && k === "z") {
        e.preventDefault();
        setFocusMode((value) => !value);
        return;
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      if (k === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      } else if (k === "o") {
        e.preventDefault();
        void openProject();
      } else if (k === "n") {
        e.preventDefault();
        setNewProjectOpen(true);
      } else if (k === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (k === "j") {
        // v0.13.21：⌘J = 打开停靠坞上方的问 AI 气泡并聚焦
        e.preventDefault();
        setAskAiOpen(true);
        setChatFocusSignal((n) => n + 1);
      } else if (k === "f" && e.shiftKey) {
        // ⌘⇧F 全库搜索（DESIGN.md 快捷键约定）：与 ⌘K 同入口
        e.preventDefault();
        setPaletteOpen(true);
      } else if (k === "a") {
        // ⌘A 只选中当前内容区（编辑器/渲染面/阅读视图）；焦点在 UI 控件时全选整页无意义，直接拦掉
        const t = e.target as HTMLElement | null;
        const inText = t?.closest?.(
          '.cm-editor, [contenteditable="true"], input, textarea, .md-preview, .paper-scroll, .fusion-view',
        );
        if (!inText) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openProject]);

  // 定时自动快照（有改动才提交；v0.12.39 默认 10 分钟，并与同步共用队列与旋转提示）
  useEffect(() => {
    if (!isTauri) return;
    const ms = Math.max(5, prefs.autoSnapshotMinutes) * 60_000;
    const t = window.setInterval(() => {
      const root = activeRootRef.current;
      if (root) queueSnapshot(root);
    }, ms);
    return () => window.clearInterval(t);
  }, [prefs.autoSnapshotMinutes, queueSnapshot]);

  // v0.10.59 手写笔记 AI 结构化：给 OCR 转写稿加结构标记（# 标题/节、定理·定义等 Pandoc 围栏块、证明块与 ∎）。
  // 失败不翻案 OCR 结果（增强步骤），横幅与状态条提示。LLM 未配置时静默跳过。
  const structureNote = useCallback(
    async (root: string, noteRel: string) => {
      const cfg = loadLlmConfig();
      if (!cfg) return;
      // v0.11.18：结构化进度条——阶段百分比由 Rust 侧 rh-convert 事件驱动
      convertStart(noteRel, "AI 结构化：准备请求…", 5);
      try {
        const summary = await noteStructure(root, noteRel, cfg);
        convertFinish(noteRel, true, summary, root);
        // v0.10.63：结构化出了真标题 → 笔记文件按标题改名（单张拍摄/占位标题场景全覆盖）
        let msg = `笔记已结构化：${noteRel}（${summary}）`;
        let finalRel = noteRel;
        try {
          const ren = await renameNoteByHeading(root, noteRel);
          if (ren) {
            finalRel = ren.mdPath;
            msg = `笔记已结构化并按标题改名：${ren.mdPath}（${summary}）`;
            bumpTree();
            if (activeFileRef.current === noteRel) setOpenFileReq({ rel: ren.mdPath, n: Date.now() });
          }
          // v0.11.65：笔记目录再按「YY-MM-DD-短标题」改名（短标题由 LLM 概括，失败回退 # 标题/静默）
          try {
            const dated = await noteDatedRename(root, ren?.mdPath ?? noteRel, cfg);
            if (dated) {
              finalRel = dated;
              msg = `笔记已结构化并按日期-短标题改名：${dated}（${summary}）`;
              bumpTree();
              if (activeFileRef.current === (ren?.mdPath ?? noteRel)) setOpenFileReq({ rel: dated, n: Date.now() });
            }
          } catch {
            /* 目录改名失败不阻断结构化结果 */
          }
        } catch {
          /* 改名失败不阻断结构化结果 */
        }
        // v0.12.29：结构化落盘后自动链接（规则推断所属文献 + 编号锚点写回笔记）
        try {
          const al = await notesAutolink(root, finalRel, loadSettings().autolinkAsProposal !== false);
          const hit = al.notes[0];
          if (hit?.paper && hit.bubbles > 0) {
            msg += hit.proposed
              ? `；已生成融合稿提案 ${hit.paper}（${hit.bubbles} 处笔记气泡，待审阅）`
              : `；已写入融合稿 ${hit.paper}（${hit.bubbles} 处笔记气泡）`;
            const curRel = activeFileRef.current;
            if (!hit.proposed && curRel && isLiteratureDisplayRel(curRel)) {
              setOpenFileReq({ rel: curRel, n: Date.now() });
            }
          }
        } catch {
          /* 自动链接是增强步骤：失败不阻断结构化结果 */
        }
        setInfo(msg);
        bumpTree();
      } catch (err) {
        // v0.11.18：失败标失败（不再假装「跳过/完成」），并指向同目录详细日志
        const stem = noteRel.split("/").pop()?.replace(/\.md$/i, "") ?? noteRel;
        convertFinish(noteRel, false, `结构化失败：${errText(err)}（详细日志见同目录 ${stem}.structure.log）`, root);
      }
    },
    [bumpTree],
  );

  // PaddleOCR 识别完成 → 抓取 MD + 原始 JSON → 多模态 LLM 对照手写稿修正 → 对照确认弹窗
  // v0.10.59：确认覆盖后再跑 AI 结构化（结构建立在已修正的文字上）；其余引擎 OCR 完成即结构化
  useEffect(() => {
    return onOcrDone((e) => {
      if (e.engine === "paddleocr" && e.ocrMd && e.jsonRel) {
        const cfg = loadLlmConfig();
        if (!cfg) {
          // v0.11.30：未配 LLM 不会进入校对，这里直接收尾；**不能**放在共用位置——
          // v0.11.29 曾在校对开始前就调 noteScanFinish（删 .scan-pages），与校对读页图竞态，
          // 用户实测校对中途报「page-03 图像无法解码」（实为文件已被删）
          void noteScanFinish(e.root, e.imageRel)
            .then((p) =>
              setInfo(
                p
                  ? `PaddleOCR 识别完成，已生成扫描版 ${p}（未配置 LLM，跳过 AI 校对；在 设置 → 通用 填入 OpenAI 兼容 LLM 后自动进入校对与结构化）`
                  : "PaddleOCR 识别完成（原始 JSON 已存盘）。在 设置 → 通用 填入 OpenAI 兼容 LLM 后，识别将自动进入 AI 校对与结构化",
              ),
            )
            .catch(() =>
              setInfo("PaddleOCR 识别完成（原始 JSON 已存盘）。在 设置 → 通用 填入 OpenAI 兼容 LLM 后，识别将自动进入 AI 校对与结构化"),
            );
          return;
        }
        const ocrMd = e.ocrMd;
        void (async () => {
          try {
            // v0.11.25：校对不再携带 OCR 原始 JSON（.note.ocr.json 仍落盘备查）——省约 1.5 万输入 token
            // v0.11.19：校对挂进角落气泡任务栈（Rust 阶段事件驱动进度条）——不再用 5 秒就消失的信息提示
            convertStart(e.imageRel, "AI 校对：准备扫描版页图…", 5);
            // v0.11.29：校对页图 = 扫描版页图（JSON 框裁边 + 背景增白 + 锐化；2 页一块并发），
            // 原照片已删除；空数组（旧笔记/EditorPane 入口）回退旧的原照路径
            const corrected = await llmProofread(e.root, e.imageRel, cfg, ocrMd, e.scanPages ?? []);
            convertFinish(e.imageRel, true, "校对完成，请在对照弹窗中确认", e.root);
            const slash = e.imageRel.lastIndexOf("/");
            // v0.10.62：批量合成笔记改名后 imageRel 是 <标题>.pdf——正则必须剥 pdf，否则 title 带后缀
            const stem = (slash >= 0 ? e.imageRel.slice(slash + 1) : e.imageRel).replace(/\.(png|jpe?g|pdf)$/i, "");
            // 结构化挂在校对确认之后（confirmProofread 里调 runStructure）
            setProofread({ root: e.root, imageRel: e.imageRel, noteRel: e.noteRel, stem, original: ocrMd, corrected });
          } catch (err) {
            // v0.11.22：只报一次——convertFinish 的失败气泡常驻角落（附结构化的善后说明），
            // 不再叠加 setError 快显 toast（v0.11.21 实测两条几乎相同的错误消息同时出现）
            convertFinish(e.imageRel, false, `AI 校对失败：${errText(err)}（已转而对 OCR 原稿继续结构化）`, e.root);
            // v0.11.19：校对失败不阻断结构化（结构化不依附校对，v0.10.59 设计本意）——
            // 否则校对一挂，用户连 Defn/Thm 围栏都见不到（上次实测正是如此）
            void structureNote(e.root, e.noteRel);
          } finally {
            // v0.11.29：校对结束（成败都一样）——.scan-pages 合成 .scan.pdf 并删目录
            void noteScanFinish(e.root, e.imageRel).catch(() => {});
          }
        })();
        return;
      }
      // 其余引擎（MinerU/MiniCPM/OXR）：OCR 完成即结构化
      void structureNote(e.root, e.noteRel);
    });
  }, [structureNote]);

  // v0.10.20 质检一键修复：模型只提 find/replace 方案，Rust 程序对账应用（唯一性 + 不变式护栏）
  // v0.10.33：改由右下角质检气泡的「一键修复」按钮触发（registerAuditFixHandler 注入）
  const runAuditFix = useCallback(async () => {
    if (loadSettings().llmAuditEnabled === false) {
      setInfo("AI 质检已在设置中关闭（设置 → 通用 → AI 质检）");
      return;
    }
    const a = getAudit();
    if (!a || !a.report || a.fixing) return;
    const cfg = loadLlmConfig();
    if (!cfg) {
      setInfo("在 设置 → 通用 填入 OpenAI 兼容 LLM 后才能一键修复");
      return;
    }
    auditPatch({ fixing: true });
    try {
      const result = await pdfAuditFix(cfg, a.root, a.mdPath, a.report);
      auditPatch({ fixing: false, fixResult: result });
      bumpTree(); // 修复已写盘，重读
      void debugLogAppend(a.root, a.mdPath, `质检修复（${cfg.model}）`, result).catch(() => {});
    } catch (err) {
      auditPatch({ fixing: false, fixResult: `修复失败：${errText(err)}` });
      void debugLogAppend(a.root, a.mdPath, "质检修复失败", errText(err)).catch(() => {});
    }
  }, [bumpTree]);
  useEffect(() => {
    registerAuditFixHandler(runAuditFix);
    return () => registerAuditFixHandler(null);
  }, [runAuditFix]);

  // 确认覆盖：用确认稿重建 OCR 笔记（front matter 与初次识别一致）→ git 打点 → 重新打开
  const confirmProofread = useCallback(
    async (finalText: string) => {
      const p = proofread;
      setProofread(null);
      if (!p) return;
      try {
        // v0.10.62：覆盖时沿用笔记现有 front matter 标题（不拿文件名当标题）
        let title = p.stem;
        try {
          const cur = await projRead(p.root, p.noteRel);
          title = cur.match(/^title:\s*(.+)$/m)?.[1]?.trim() ?? p.stem;
        } catch { /* 读不到就用 stem */ }
        // v0.11.15：合并导入（多张照片）的校对「原稿」本身就是完整笔记（ocrImportedGroup 的
        // 合并稿含 front matter/标题/引用行），模型照单全收——此时再包一层单图外壳会让
        // front matter 与标题整块重复、还多出假的 <!-- page 1 of 1 --> 锚点（用户实测）。
        // 确认稿已是完整 fm 块时直接落盘；只有正文（单张图像路径）才包外壳。
        const fullNote = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(finalText.trimStart());
        await projWrite(
          p.root,
          p.noteRel,
          fullNote ? finalText : buildOcrNoteText(p.stem, p.imageRel, "paddleocr", finalText, title),
        );
        if (isTauri) await enqueueProjectSync(p.root, () => gitSnapshot(p.root, "AI 校对覆盖"));
        bumpTree();
        setOpenFileReq({ rel: p.noteRel, n: Date.now() });
        setInfo(`AI 校对稿已覆盖写入 ${p.noteRel}`);
        // v0.10.59：校对稿落盘后继续 AI 结构化（横幅提示，失败仅提示不翻案）
        void structureNote(p.root, p.noteRel);
      } catch (e) {
        setError(`覆盖写入失败：${errText(e)}`);
      }
    },
    [proofread, bumpTree, structureNote],
  );

  // Tauri 原生菜单事件
  useEffect(() => {
    if (!isTauri) return;
    let un: (() => void) | undefined;
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<string>("rh-menu", (e) => {
        if (e.payload === "settings") setSettingsOpen(true);
        else if (e.payload === "open") void openProject();
        else if (e.payload === "new") setNewProjectOpen(true);
        else if (e.payload === "snapshot" && activeRoot) queueSnapshot(activeRoot, "手动打点");
        // v0.12.29：菜单「自动链接笔记」——全项目 notes/ 规则推断归属文献并写回锚点
        else if (e.payload === "autolink" && activeRoot)
          void (async () => {
            try {
              const r = await notesAutolink(activeRoot, undefined, loadSettings().autolinkAsProposal !== false);
              bumpTree();
              const curRel = activeFileRef.current;
              if (curRel && isLiteratureDisplayRel(curRel)) {
                setOpenFileReq({ rel: curRel, n: Date.now() });
              }
              setInfo(
                r.proposals
                  ? `自动链接完成：${r.linked} 篇笔记命中文献，生成 ${r.proposals} 个待审提案（${r.bubbles} 处气泡）`
                  : `自动链接完成：${r.linked} 篇笔记命中文献，写入 ${r.bubbles} 处气泡`,
              );
            } catch (err) {
              setError(`自动链接失败：${errText(err)}`);
            }
          })();
        // v0.13.32：菜单「清理 CAS 产物」——删除所有 cas/<id>/ 产物目录（图形/输出/代码）
        else if (e.payload === "clean-cas" && activeRoot) {
          if (window.confirm("将删除项目中所有 CAS 产物目录（图形、输出、代码）。继续？")) {
            void cleanCasArtifacts(activeRoot)
              .then((r) => {
                bumpTree();
                const size = r.bytes >= 1048576 ? `${(r.bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(r.bytes / 1024))} KB`;
                setInfo(`已清理 ${r.removed} 个 CAS 产物目录（释放 ${size}）`);
              })
              .catch((err) => setError(`清理 CAS 产物失败：${errText(err)}`));
          }
        }
        // v0.13.32：菜单「规范化为 name.md 目录」——可选迁移（先 git 快照，可回滚）
        else if (e.payload === "normalize-bundles" && activeRoot) {
          if (window.confirm("将把 literature/notes 下的目录改名为 <name>.md/ 并重写路径引用（先打 git 快照，可回滚）。继续？")) {
            void (async () => {
              try {
                await gitSnapshot(activeRoot, "目录规范化前快照");
                const r = await normalizeBundleDirs(activeRoot);
                if (r.renamed.length) {
                  const mapRel = (rel: string): string => {
                    for (const [from, to] of r.renamed) {
                      if (rel === from || rel.startsWith(`${from}/`)) return `${to}${rel.slice(from.length)}`;
                    }
                    return rel;
                  };
                  const curRel = activeFileRef.current;
                  setRecentFiles((list) => {
                    const next = list.map((f) => (f.root === activeRoot ? { ...f, rel: mapRel(f.rel) } : f));
                    saveRecentFiles(next);
                    return next;
                  });
                  bumpTree();
                  const nextCur = curRel ? mapRel(curRel) : curRel;
                  if (nextCur && curRel && nextCur !== curRel) setOpenFileReq({ rel: nextCur, n: Date.now() });
                }
                setInfo(
                  r.renamed.length
                    ? `已规范化 ${r.renamed.length} 个目录，重写 ${r.rewritten} 个文件的路径引用`
                    : "没有需要规范化的目录",
                );
              } catch (err) {
                setError(`目录规范化失败：${errText(err)}`);
              }
            })();
          }
        }
        // ⌘W 关闭当前标签页（菜单 accelerator 先于 WebView 收到按键，必须在菜单层接管）
        else if (e.payload === "close-tab") setCloseTabReq((x) => ({ n: x.n + 1 }));
        else if (e.payload === "close-window") void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
      }).then((f) => (un = f));
    });
    return () => un?.();
  }, [openProject, activeRoot]);

  // 后台转换/识别的进度事件 → 右下角浮层（convertBus）
  useEffect(() => {
    void startConvertListener();
  }, []);

  // v0.11.12：校对「识别围栏」介入（首次输出未过校验 → 提取重试）→ 信息浮窗可见
  useEffect(() => {
    void startProofreadListener();
    return onProofreadEvent((e) => {
      if (e.phase === "retry") setInfo(e.msg);
    });
  }, []);

  // PDF 转换完成 → 拿到 Markdown + 引擎原始 JSON → LLM 质检报告
  const warnBadPagination = (mdPath: string) => {
    const stem = mdPath.split("/").pop() ?? mdPath;
    setInfo(
      `「${stem}」分页标记疑似异常（存在几乎空白的页或仍只有单页），已保留中间文件 ${stem.replace(/\.md$/, "")}.json 供诊断`,
    );
  };
  useEffect(() => {
    // OCR 完成后，转换稿还会被块标签回填、环境识别、引用对账等步骤多次改写。
    // 这些写盘动作完成后，把 `<base>-orig.md` 的全文同步回显示稿 `<base>.md`。
    // 串行执行，避免并发的两次迁移用旧内容覆盖刚写入的结果。
    let fusionSync: Promise<void> = Promise.resolve();
    const syncConvertedFusion = (root: string): Promise<void> => {
      const next = fusionSync
        .catch(() => {})
        .then(async () => {
          const changed = await migrateLiteratureFusion(root);
          if (changed) bumpTree();
        });
      fusionSync = next.catch(() => {});
      return fusionSync;
    };
    return onPdfConverted(async (e) => {
      // pdf_convert 写入转换稿后立即同步一次；后续定型步骤写盘后再各调用一次。
      void syncConvertedFusion(e.root);
      // v0.11.73：转换完成的稿子自动补定理块标签（机械、幂等；原文编号优先，无编号 auto-N）
      void blocksLabelBackfill(e.root, e.mdPath)
        .then((st) => {
          if (st.labeled > 0) bumpTree(); // 标签写盘，树与块索引失效重扫
          void syncConvertedFusion(e.root);
        })
        .catch(() => {
          void syncConvertedFusion(e.root);
        });
      // v0.12.9：健康报告同时产出结构化数据与 Markdown 摘要；覆盖审计只提示疑似缺失。
      const runHealth = async () => {
        const health = await pdfHealth(e.root, e.mdPath, e.rel);
        void debugLogAppend(e.root, e.mdPath, "确定性体检", health.markdown).catch(() => {});
        const gaps = health.coverage?.missingSegments ?? 0;
        if (gaps > 0) {
          setInfo(`「${e.mdPath.split("/").pop() ?? e.mdPath}」PDF 覆盖审计发现 ${gaps} 行疑似缺失，已写入 .log 供复核（未自动改稿）`);
        }
        return health.markdown;
      };
      const cfg = loadLlmConfig();
      if (!cfg) {
        setInfo("PDF 转换完成（未配置 LLM，跳过 AI 质检；在 设置 → 通用 填入后可自动质检）");
        // 收尾检查：引擎 JSON 长期保留（v0.10.19），仅清理 style.json
        void pdfCheckPagination(e.root, e.mdPath).then((ok) => {
          if (!ok) warnBadPagination(e.mdPath);
        });
        // 无 LLM 时也运行确定性体检与 PDF 覆盖审计。
        void runHealth().catch(() => {});
        return;
      }
      // v0.10.81：设置可关闭 LLM 核查——跳过 AI 质检与一键修复；
      // 环境识别（结构化所必需）与确定性引用对账不受影响，分页收尾照做
      if (loadSettings().llmAuditEnabled === false) {
        setInfo("PDF 转换完成（设置中已关闭 AI 质检/LLM 核查）");
        void pdfCheckPagination(e.root, e.mdPath).then((ok) => {
          if (!ok) warnBadPagination(e.mdPath);
        });
        // v0.10.85：确定性体检无 LLM、成本为零，关闭核查时也照跑（只落盘 .log）
        void runHealth().catch(() => {});
        void (async () => {
          try {
            const reconciled = await pdfRefReconcile(e.root, e.mdPath).catch(() => "");
            bumpTree(); // 干净的标签自动重读磁盘
            if (reconciled && !reconciled.includes("无缺失标签")) {
              void debugLogAppend(e.root, e.mdPath, "引用对账", reconciled).catch(() => {});
            }
          } catch (err) {
            setInfo(`引用对账跳过：${errText(err)}`);
            void debugLogAppend(e.root, e.mdPath, "引用对账失败", errText(err)).catch(() => {});
          }
          await syncConvertedFusion(e.root);
        })();
        return;
      }
      const fileName = e.mdPath.split("/").pop() ?? e.mdPath;
      // v0.10.85 确定性体检前置（无 LLM）：乱码/围栏平衡/$$ 奇偶/图片对账；
      // v0.12.9 再附 PDF 文本覆盖审计。结果落盘 .log，并随质检 prompt 附上。
      const preflight = await runHealth().catch(() => "");
      // v0.10.85：质检可用独立模型档位（设置 → AI 服务 → AI 质检模型，空 = 跟随主模型）
      const auditModel = loadSettings().apiKeys.llmAuditModel?.trim();
      const auditCfg = auditModel ? { ...cfg, model: auditModel } : cfg;
      // v0.10.33：质检进度/报告走右下角气泡（convertBus），不再弹模态对话框
      auditStart(e.root, e.mdPath, fileName);
      void (async () => {
        // v0.10.75（用户定案）：环境识别放在 AI 质检之前——
        // 定理/公式/引理等先裹 ::: 围栏、公式编号先落 Pandoc 标记，质检对着结构化后的稿子做符号级检查。
        // 环境识别失败不阻断质检（仅提示），因为它自身有三重校验回退，极少整体失败。
        try {
          auditPatch({ phase: "env" });
          const envSummary = await envRefine(cfg, e.root, e.mdPath);
          void debugLogAppend(e.root, e.mdPath, `环境识别（${cfg.model}）`, envSummary).catch(() => {});
          bumpTree(); // 环境识别已写盘：干净的标签自动重读磁盘
        } catch (err) {
          setInfo(`环境识别跳过：${errText(err)}`);
          void debugLogAppend(e.root, e.mdPath, "环境识别失败", errText(err)).catch(() => {});
        } finally {
          auditPatch({ phase: null });
        }
        await syncConvertedFusion(e.root);
        try {
          const md = await projRead(e.root, e.mdPath);
          const json = e.jsonRel ? await projRead(e.root, e.jsonRel) : "";
          const report = await pdfAudit(auditCfg, md, json, preflight);
          auditPatch({ report });
          // 调试期：校准产出落盘 <文章目录>/.log，免拷贝粘贴
          void debugLogAppend(e.root, e.mdPath, `AI 质检（${cfg.model}）`, report).catch(() => {});
        } catch (err) {
          auditClear();
          setError(`AI 质检失败：${errText(err)}`);
          void debugLogAppend(e.root, e.mdPath, "AI 质检失败", errText(err)).catch(() => {});
        } finally {
          // 收尾检查：引擎 JSON 长期保留（v0.10.19），仅清理 style.json；
          // 分页异常时返回 false，提示用户对照保留的 JSON 诊断
          void pdfCheckPagination(e.root, e.mdPath).then((ok) => {
            if (!ok) warnBadPagination(e.mdPath);
          });
        }
        // v0.10.78：pdf_refine（LLM 全文重写）正式退役——它承担的活已由结构管道接管：
        //   · 公式/定理标签 + 序数引用改写 → 环境识别的阶段 0/0b/3a/3b（确定性 + 窗口化裁决）
        //   · 符号级修复 → AI 质检（一键修复，用户逐条放行）
        // 这里只保留确定性引用对账（v0.10.20，无 LLM）：漏标的引用由程序补齐，写盘
        void (async () => {
          try {
            const reconciled = await pdfRefReconcile(e.root, e.mdPath).catch(() => "");
            bumpTree(); // 干净的标签自动重读磁盘
            if (reconciled && !reconciled.includes("无缺失标签")) {
              void debugLogAppend(e.root, e.mdPath, "引用对账", reconciled).catch(() => {});
            }
          } catch (err) {
            setInfo(`引用对账跳过：${errText(err)}`);
            void debugLogAppend(e.root, e.mdPath, "引用对账失败", errText(err)).catch(() => {});
          }
          await syncConvertedFusion(e.root);
        })();
      })();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const paletteCommands = useMemo(
    () =>
      [
        { id: "settings", label: "打开设置", hint: "⌘,", run: () => setSettingsOpen(true) },
        { id: "focus", label: focusMode ? "退出专注模式（显示侧栏和状态栏）" : "专注模式（隐藏侧栏和状态栏）", hint: "⌥Z", run: () => setFocusMode((value) => !value) },
        { id: "open", label: "打开项目目录", hint: "⌘O", run: () => void openProject() },
        { id: "new", label: "新建项目", hint: "⌘N", run: () => setNewProjectOpen(true) },
        activeRoot
          ? {
              id: "snapshot",
              label: "手动 git 打点",
              run: () => queueSnapshot(activeRoot, "手动打点"),
            }
          : null,
        { id: "zotero", label: "从 Zotero 导入文献", run: () => setZoteroOpen(true) },
        { id: "lit-search", label: "在线检索文献（arXiv 为主，OpenAlex / PubMed 补充）", run: () => setLitSearchOpen(true) },
        {
          id: "citation-verify",
          label: "核验参考文献（当前文档 · 不调用 LLM）",
          hint: "Crossref / OpenAlex / arXiv / PubMed / DataCite",
          run: () => {
            if (!activeRoot) {
              window.dispatchEvent(new CustomEvent("rf-verify-references", { detail: {} }));
              return;
            }
            void projRead(activeRoot, activeFile || "")
              .then((text) => {
                const references = activeFile ? extractReferences(text).entries.map((e) => e.text) : [];
                window.dispatchEvent(new CustomEvent("rf-verify-references", {
                  detail: { root: activeRoot, rel: activeFile || undefined, references },
                }));
              })
              .catch(() => {
                window.dispatchEvent(new CustomEvent("rf-verify-references", {
                  detail: { root: activeRoot, rel: activeFile || undefined, references: [] },
                }));
              });
          },
        },
        { id: "webdav", label: "WebDAV与同步设置…", run: () => setSettingsOpen(true) },
        { id: "history", label: "git 快照历史", run: () => { setHistoryRel(null); setHistoryOpen(true); } },
        activeRoot
          ? {
              // v0.11.73：全库补定理块标签——旧转换稿（::: {.theorem} 无标签）一键可引
              id: "label-backfill",
              label: "补全定理块标签（全库）",
              hint: "[@thm:…]",
              run: () => {
                const root = activeRoot;
                void blocksLabelBackfill(root)
                  .then((st) => {
                    if (st.labeled === 0 && st.collision === 0 && st.relabeled === 0) {
                      setInfo("所有定理块都已有标签，无需补全");
                      return;
                    }
                    bumpTree();
                    setInfo(
                      `块标签补全完成：新标注 ${st.labeled} 块` +
                        (st.relabeled ? `；${st.relabeled} 块旧 auto-N 键已改为顺序号/原文编号（引用同步改写）` : "") +
                        (st.auto_labeled ? `（其中 ${st.auto_labeled} 块编号被占，用 auto-N 兜底）` : "") +
                        (st.collision ? `；${st.collision} 块因编号撞车保守跳过（需人工定名）` : "") +
                        "，现在可以在笔记里 [@thm:编号] 引用",
                    );
                  })
                  .catch((err) => setInfo(`块标签补全失败：${errText(err)}`));
              },
            }
          : null,
        activeRoot
          ? {
              // v0.11.72：⌘K 插入块引用——列出项目内所有带标签的块（本文件在前），回车插入 [@thm:main] / [@slug#thm:main]
              id: "blockref",
              label: "插入块引用…",
              hint: "定理块标签",
              run: () => {
                const root = activeRoot;
                void getBlockLabels(root)
                  .then((labels) => {
                    const items = buildBlockRefPickerItems(labels, activeFile, (text) => {
                      blockRefInsertCtx.insert?.(text);
                    });
                    if (!items.length) {
                      setInfo("项目里还没有带标签的块——在围栏行写 ::: {.theorem #thm:main}");
                      return;
                    }
                    setPalettePicker({ title: "插入块引用（↑↓ 选择，回车在光标处插入）", items });
                    setPaletteOpen(true);
                  })
                  .catch(() => {});
              },
            }
          : null,
      ].filter((c): c is NonNullable<typeof c> => c !== null),
    [activeRoot, openProject, activeFile, focusMode],
  );
  const chromeHidden = sidebarCollapsed || focusMode;

  return (
    <div className="relative h-full w-full overflow-hidden">
      <CmdPalette
        open={paletteOpen}
        onClose={() => {
          setPaletteOpen(false);
          setPalettePicker(null);
        }}
        root={activeRoot}
        onOpenFile={(rel) => setOpenFileReq({ rel, n: Date.now() })}
        commands={paletteCommands}
        picker={palettePicker}
      />
      {newProjectOpen && (
        <NewProjectDialog
          library={prefs.projectLibrary ?? ""}
          onChooseLibrary={async () => {
            const picked = await pickFolder(prefs.projectLibrary || undefined);
            if (picked) savePrefs({ ...prefs, projectLibrary: picked });
          }}
          onCancel={() => setNewProjectOpen(false)}
          onCreate={async (parent, name, type, desc) => {
            setNewProjectOpen(false);
            try {
              await createProject(parent, name, type, desc);
            } catch (e) {
              setError(`创建项目失败：${errText(e)}`);
            }
          }}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          prefs={prefs}
          onSave={savePrefs}
          onClose={() => setSettingsOpen(false)}
          onPreviewTheme={(theme, palette) => setPreviewTheme(theme ? { theme, palette: palette ?? null } : null)}
          projects={projects}
          activeProject={active}
          onSyncProjectApplied={(root, pulled) => refreshAfterPull(root, pulled)}
          onSyncProjectImported={(meta) => {
            setProjects((items) => items.some((item) => item.root === meta.root) ? items : [...items, meta]);
            bumpTree();
          }}
          onSyncSettingsPulled={savePrefs}
          getSyncHoldPaths={(root) => dirtyFilesRef.current[root] ?? []}
        />
      )}
      {zoteroOpen && active && (
        <ZoteroDialog
          project={active}
          prefs={prefs}
          onSavePrefs={savePrefs}
          onImported={(r) => {
            setZoteroOpen(false);
            bumpTree();
            // v0.10.63：已入库的文献不再重复拉取（保持一份），仅提示并打开现有条目
            setInfo(r.already ? `文献 @${r.slug} 此前已入库，未重复拉取` : `文献导入完成：@${r.slug}`);
            setOpenFileReq({ rel: r.relPaper, n: Date.now() });
            if (activeRoot && !r.already) queueSnapshot(activeRoot, `导入文献 ${r.slug}`);
          }}
          onError={setError}
          onSaved={setInfo}
          onTreeChange={bumpTree}
          onClose={() => setZoteroOpen(false)}
        />
      )}

      {appearanceRequest && (() => {
        const target = projects.find((project) => project.root === appearanceRequest.root);
        if (!target) return null;
        return (
          <ProjectAppearanceDialog
            project={target}
            initialTab={appearanceRequest.tab}
            onClose={() => setAppearanceRequest(null)}
            onIconChange={(icon) => {
              setProjects((items) => items.map((item) => item.root === target.root ? { ...item, icon: icon ?? undefined } : item));
            }}
            onCoverChanged={() => bumpTree()}
            onError={setError}
            onInfo={(message) => setInfo(message)}
          />
        );
      })()}

      {projectSyncOpen && (
        <ProjectSyncDialog
          projects={projects}
          initialRoot={activeRoot ?? ""}
          onClose={() => setProjectSyncOpen(false)}
          onProjectApplied={(root, pulled) => refreshAfterPull(root, pulled)}
        />
      )}

      {historyOpen && active && (
        <GitDialog
          project={active}
          onRestored={(rel) => {
            bumpTree();
            setOpenFileReq({ rel, n: Date.now() });
          }}
          onInfo={setInfo}
          onError={setError}
          initialRel={historyRel ?? undefined}
          onClose={() => { setHistoryOpen(false); setHistoryRel(null); }}
        />
      )}

      {proofread && (
        <ProofreadDialog
          original={proofread.original}
          corrected={proofread.corrected}
          fileName={proofread.noteRel.split("/").pop() ?? proofread.noteRel}
          onConfirm={(text) => void confirmProofread(text)}
          onClose={() => {
            // v0.10.59：放弃校对稿时仍对原始 OCR 稿跑结构化（结构化不依附校对）
            const p = proofread;
            setProofread(null);
            if (p) void structureNote(p.root, p.noteRel);
          }}
        />
      )}

      {runOpen && (
        <RunDialog root={runOpen.root} runId={runOpen.runId} onClose={() => setRunOpen(null)} />
      )}
      {litSearchOpen && <LitSearchDialog onClose={() => setLitSearchOpen(false)} />}
      {citationVerifySeed && (
        <CitationVerifyDialog
          projectName={projects.find((p) => p.root === citationVerifySeed.root)?.name ?? citationVerifySeed.root.split(/[\\/]/).pop() ?? "项目"}
          initialReferences={citationVerifySeed.references}
          sourceLabel={citationVerifySeed.rel}
          onClose={() => setCitationVerifySeed(null)}
        />
      )}
      {proposalOpen && activeRoot && (
        <ProposalCenter
          root={activeRoot}
          onClose={() => setProposalOpen(false)}
          onChanged={() => bumpTree()}
        />
      )}

      <div
        className={`notion-app ${chromeHidden ? "is-sidebar-collapsed" : ""} ${focusMode ? "is-focus-mode" : ""}`}
        style={{
          "--sidebar-width": chromeHidden ? "0px" : `${sidebarWidth}px`,
        } as React.CSSProperties}
      >
        <Sidebar
          projects={projects}
          activeRoot={activeRoot}
          collapsed={chromeHidden}
          onSelect={(root) => {
            setOpenFileReq(null);
            setActiveFile(null);
            setGalleryDir(null); // v0.11.94：切项目时收起画廊
            setHomeOpen(true);
            setActiveRoot(root);
            setProjects((items) => items.map((item) => (item.root === root ? { ...item, lastOpenedAt: Date.now() } : item)));
          }}
          onRenameProject={(root, name) => setProjects((items) => items.map((item) => (item.root === root ? { ...item, name } : item)))}
          onDeleteProject={(root) => {
            if (!window.confirm("从 ResearchFusion 移除这个项目？磁盘文件不会被删除。")) return;
            removeProjectFromLibrary(root);
          }}
          onDeleteProjectFromDisk={(root) => {
            const project = projects.find((item) => item.root === root);
            if (!project) return;
            const message = `永久删除项目“${project.name}”及其全部磁盘文件？\n\n${root}\n\n此操作无法撤销。若只想移除列表记录，请改用「从列表移除…」。`;
            if (!window.confirm(message)) return;
            void projDelete(root).then(() => {
              removeProjectFromLibrary(root);
              setInfo(`已删除项目：${project.name}`);
            }).catch((error) => setError(`删除项目失败：${errText(error)}`));
          }}
          onToggleFavorite={(root) => {
            const project = projects.find((item) => item.root === root);
            if (!project) return;
            const favorite = !project.favorite;
            void writeProjectFileMetadata(
              root,
              { favorite },
              { icon: project.icon ?? null, favorite: !!project.favorite },
            ).then(() => {
              setProjects((items) => items.map((item) => (item.root === root ? { ...item, favorite } : item)));
            }).catch((error) => setError(`保存收藏状态失败：${errText(error)}`));
          }}
          onEditAppearance={(root, tab) => setAppearanceRequest({ root, tab })}
          onOpenProject={() => void openProject()}
          onSyncAll={(mode) => {
            const cfg = loadDavConfig();
            if (!cfg) { setError("未配置 WebDAV：请先在 设置 → WebDAV与同步 填写地址、账号与密码"); return; }
            void (async () => {
              setInfo(`开始对全部项目同步（${mode === "merge" ? "双向合并" : mode === "local" ? "以本地为准" : "以远端为准"}）…`);
              try {
                const r = await runAllManualSync(cfg, projects, mode as ManualSyncMode, refreshAfterPull);
                if (r.errors.length) setError(r.errors.join("；"));
                setInfo(r.notice);
              } catch (e) {
                setError(`同步失败：${errText(e)}`);
              }
            })();
          }}
          onBackgroundSync={() => {
            if (activeRoot) setProjectSyncOpen(true);
          }}
          syncBusy={syncBusy}
          onNewProject={() => setNewProjectOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          onHome={() => {
            // RF is the app home button: go back to the Welcome page, not just
            // the current project's home. Persisted project metadata and the
            // sidebar tree stay available in the background.
            setActiveRoot(null);
            setActiveFile(null);
            setOpenFileReq(null);
            setGalleryDir(null);
            setHomeOpen(false);
          }}
          refreshTree={refreshTree}
          onOpenFile={(rel) => {
            // v0.12.43：在画廊/列表里点击侧栏文件名必须回到编辑/阅读视图打开该 Markdown。
            setGalleryDir(null);
            setHomeOpen(false);
            setOpenFileReq({ rel, n: Date.now() });
          }}
          onMutate={bumpTree}
          onImportLiterature={() => setZoteroOpen(true)}
          onOpenHistory={() => { setHistoryRel(null); setHistoryOpen(true); }}
          onError={setError}
          pdfEngine={pdfEngine}
          zoteroDir={prefs.zoteroDir}
          onInfo={setInfo}
          toolsDockEl={toolsDockEl}
          recentFiles={recentFiles}
          onOpenGallery={(rel) => {
            setHomeOpen(false);
            setGalleryDir(rel);
          }}
          aiOpen={askAiOpen}
          onToggleAi={() => {
            // v0.13.21：停靠坞按钮仍是开关式——打开时聚焦输入框；关闭 X 也走同一状态。
            if (!askAiOpen) {
              setChatFocusSignal((n) => n + 1);
            }
            setAskAiOpen((value) => !value);
          }}
        />

        <div className="notion-main">
          {/* v0.12.3：收起/展开侧边栏按钮挪到右侧内容区左上角（原在侧栏红绿灯占位区）。
              旁侧的新建页面按钮撤除（用户定案）：新建文件走停靠坞，新增/添加项目走
              项目栏右侧的 folder-plus。标签条由 .notion-tabs 左内边距让位。 */}
          <div className="notion-topbar-cluster">
            <button
              className="notion-sidebar-toggle icon-button"
              onClick={() => {
                if (focusMode) setFocusMode(false);
                else setSidebarCollapsed((value) => !value);
              }}
              title={focusMode ? "退出专注模式（Alt+Z）" : sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
              aria-label={focusMode ? "退出专注模式" : sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
            >
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <rect x="3" y="4.5" width="18" height="15" rx="1" />
                <path d="M9 4.5v15" />
              </svg>
            </button>
            <button
              className="notion-sidebar-toggle icon-button notion-focus-toggle"
              onClick={() => setFocusMode((value) => !value)}
              title={focusMode ? "退出专注模式（Alt+Z）" : "专注模式（Alt+Z）：隐藏侧栏与状态栏"}
              aria-label={focusMode ? "退出专注模式" : "专注模式"}
              aria-pressed={focusMode}
            >
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
                <rect x="8" y="8" width="8" height="8" rx="1" />
              </svg>
            </button>
          </div>
          {/* v0.11.68：项目工具悬浮停靠坞的挂载点（工具按钮由 Sidebar 通过 portal 渲染到这里） */}
          <div className="notion-tools-dock" ref={setToolsDockEl} />
          <main className="notion-editor-host">
            {active && galleryDir !== null ? (
              /* v0.11.94：目录画廊——子目录内容的列表/卡片（画廊）两种显示 */
              <DirGallery
                root={active.root}
                projectName={active.name}
                dirRel={galleryDir}
                onClose={() => {
                  setGalleryDir(null);
                  setHomeOpen(true);
                }}
                onOpenFile={(rel) => {
                  setGalleryDir(null);
                  setHomeOpen(false);
                  setOpenFileReq({ rel, n: Date.now() });
                }}
                onOpenGallery={(rel) => setGalleryDir(rel)}
                onMutate={bumpTree}
                onError={setError}
                onInfo={setInfo}
                pdfEngine={pdfEngine}
                refreshTree={refreshTree}
              />
            ) : active && homeOpen ? (
              <ProjectHome
                key={active.root}
                root={active.root}
                project={active}
                refreshTree={refreshTree}
                onOpenFile={(rel) => {
                  setGalleryDir(null);
                  setHomeOpen(false);
                  setOpenFileReq({ rel, n: Date.now() });
                }}
                onOpenGallery={(rel) => {
                  setHomeOpen(false);
                  setGalleryDir(rel);
                }}
                onOpenPalette={() => setPaletteOpen(true)}
                onEditAppearance={(tab) => setAppearanceRequest({ root: active.root, tab })}
                onError={setError}
              />
            ) : active ? (
              <EditorPane
                key={active.root}
                project={active}
                zoteroDir={prefs.zoteroDir}
                editorTheme={previewTheme?.theme ?? prefs.editorTheme}
                editorPalette={previewTheme ? (previewTheme.palette ?? prefs.palettes?.[previewTheme.theme] ?? undefined) : prefs.palettes?.[prefs.editorTheme]}
                editorFont={prefs.editorFont}
                editorFontSize={prefs.editorFontSize}
                codeWidth={prefs.codeWidth}
                appDark={appDark}
                showCodeMode={!!prefs.showCodeMode}
                openFileReq={openFileReq}
                closeTabReq={closeTabReq}
                refreshTree={refreshTree}
                onChanged={() => bumpTree()}
                onSnapshot={async () => {
                  if (activeRoot) await enqueueProjectSync(activeRoot, () => gitSnapshot(activeRoot, "手动打点"));
                }}
                onDirtyFilesChange={handleDirtyFilesChange}
                onError={setError}
                onInfo={setInfo}
                onOpenFile={(rel) => setOpenFileReq({ rel, n: Date.now() })}
                onActiveTabChange={handleActiveFile}
                onOpenGallery={(rel) => {
                  setHomeOpen(false);
                  setGalleryDir(rel);
                }}
                onEditProjectAppearance={(tab) => setAppearanceRequest({ root: active.root, tab })}
                onOpenPalette={() => setPaletteOpen(true)}
                onOpenHistory={(rel) => { setHistoryRel(rel); setHistoryOpen(true); }}
              />
            ) : (
              <Welcome onOpen={() => void openProject()} onNew={() => setNewProjectOpen(true)} />
            )}
            <ConvertBanner />
          </main>
          <StatusBar
            project={active}
            onOpenSync={() => setSettingsOpen(true)}
            onOpenProposals={() => setProposalOpen(true)}
            proposalCount={proposalCount}
            syncBusy={syncBusy}
            syncStatus={activeRoot ? syncStatus[activeRoot] : undefined}
            onDismissSyncError={() => activeRoot && patchSyncStatus(activeRoot, { error: null })}
            onDismissSyncPending={() => activeRoot && patchSyncStatus(activeRoot, { pending: 0 })}
          />
        </div>

        {/* v0.12.4：AI 圆形悬浮按钮全局撤除（用户定案）——停靠坞上已有「问 AI」按钮，
            悬浮按钮与之重复且遮挡内容区 */}

        <ChatPanel
          root={active?.root ?? ""}
          projectOpen={!!active}
          open={askAiOpen}
          onClose={() => setAskAiOpen(false)}
          focusSignal={chatFocusSignal}
          getActiveDoc={() =>
            activeFile
              ? { rel: activeFile, name: activeFile.split("/").pop() ?? activeFile }
              : null
          }
        />

        {!chromeHidden && (
          <div
            className="column-resize-handle column-resize-left"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度"
            title="拖拽调整侧边栏宽度，双击复位"
            onPointerDown={startSidebarResize}
            onDoubleClick={() => setSidebarWidth(248)}
          />
        )}
      </div>
      {/* v0.10.33：PDF 转换结果 AI 质检已并入右下角气泡（ConvertBanner），不再渲染模态对话框 */}
    </div>
  );
}
