import { useEffect, useRef, useState } from "react";
import {
  getInstallState,
  isTauri,
  kernelDetect,
  pdfEngineInstall,
  pdfEngineStatus,
  pickFolder,
  subscribeInstall,
  type KernelDetect,
} from "../lib/bridge";
import { KERNELS } from "../lib/kernels";
import { EDITOR_THEMES, FONT_SIZES, FONT_STACKS, getEditorTheme, getFontStack, noteFontCss, NOTE_FONTS, resolveThemeCodeBg, resolveThemeColors, resolveThemeSyntax } from "../lib/editorThemes";
import { applyAppearance } from "../lib/settings";
import type { PdfEngine, PdfEngineStatus, Preferences, ProjectMeta } from "../lib/types";
import SyncDialog from "./SyncDialog";

interface Props {
  prefs: Preferences;
  onSave: (p: Preferences) => void;
  onClose: () => void;
  /** 主题/配色即时预览：点主题或配色时回调（null 表示退出预览） */
  onPreviewTheme?: (theme: string | null, palette?: string | null) => void;
  /** v0.13.42：WebDAV与同步标签页内嵌的同步中心上下文（由 App 注入） */
  projects?: ProjectMeta[];
  activeProject?: ProjectMeta | null;
  initialTab?: TabId;
  onSyncProjectApplied?: (root: string, pulled: string[]) => void;
  onSyncProjectImported?: (meta: ProjectMeta) => void;
  onSyncSettingsPulled?: (next: Preferences) => void;
  getSyncHoldPaths?: (root: string) => string[];
}

// —— 标签页图标（v0.10.75）：与文件树同一手绘风格——
// viewBox 16、stroke currentColor、strokeWidth 1.3、圆角线帽、无填充（文件夹同款的 25% 浅填充仅树内使用）
function Svg({ children }: { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="shrink-0"
    >
      {children}
    </svg>
  );
}

const TAB_ICONS: Record<string, React.ReactNode> = {
  // 常规：齿轮（与顶栏设置按钮同一枚）
  general: (
    <Svg>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M12.4 3.6l-1.3 1.3M4.9 11.1l-1.3 1.3" />
      <path d="M6.2 2.1l.5 1.7M9.8 2.1l-.5 1.7M13.9 6.2l-1.7.5M13.9 9.8l-1.7-.5M9.8 13.9l-.5-1.7M6.2 13.9l.5-1.7M2.1 9.8l1.7-.5M2.1 6.2l1.7.5" />
    </Svg>
  ),
  // 主题：调色盘（圆盘 + 三个颜料点）
  theme: (
    <Svg>
      <path d="M8 1.8a6.2 6.2 0 1 0 3.4 11.4c.9-.6.5-1.6-.4-1.6H9.5a1.9 1.9 0 0 1 0-3.8h.9c1 0 1.9-.6 2.2-1.5A6.2 6.2 0 0 0 8 1.8z" />
      <circle cx="5.2" cy="5.6" r="0.1" />
      <circle cx="8" cy="4.4" r="0.1" />
      <circle cx="10.6" cy="5.8" r="0.1" />
    </Svg>
  ),
  // 文献转换：文件 + 循环箭头
  convert: (
    <Svg>
      <path d="M3.5 1.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1z" />
      <path d="M9.5 1.5v3h3" />
      <path d="M6 9.5h4M6 11.5h4" />
    </Svg>
  ),
  // WebDAV：云 + 上下箭头（同步）
  sync: (
    <Svg>
      <path d="M4.5 12.5a2.8 2.8 0 0 1-.4-5.6A3.6 3.6 0 0 1 11 7.4a2.5 2.5 0 0 1-.5 5.1z" />
      <path d="M8 6.2v5.4M6.2 9.8L8 11.6l1.8-1.8" />
    </Svg>
  ),
  // Zotero：翻开的书
  zotero: (
    <Svg>
      <path d="M2.5 3.2h4.1c.8 0 1.4.6 1.4 1.4v8.2H3.7c-.7 0-1.2-.5-1.2-1.2z" />
      <path d="M13.5 3.2H9.4c-.8 0-1.4.6-1.4 1.4v8.2h4.3c.7 0 1.2-.5 1.2-1.2z" />
    </Svg>
  ),
  // AI 服务：星芒（sparkles）
  ai: (
    <Svg>
      <path d="M8 2l.9 3.1L12 6l-3.1.9L8 10l-.9-3.1L4 6l3.1-.9z" />
      <path d="M12.5 10.5l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5z" />
    </Svg>
  ),
  // 内核：终端（代码运行）
  kernel: (
    <Svg>
      <path d="M2.5 3h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
      <path d="M5 6.5l2 1.8-2 1.8" />
      <path d="M9 10.3h2.5" />
    </Svg>
  ),
};

const TABS = [
  ["general", "常规"],
  ["theme", "主题"],
  ["convert", "文献转换"],
  ["sync", "WebDAV与同步"],
  ["zotero", "Zotero"],
  ["ai", "AI 服务"],
  ["kernel", "内核"],
] as const;
type TabId = (typeof TABS)[number][0];

// secret=true 的输入框用密码样式遮蔽（Key/Token）；URL、模型名等明文显示，方便核对
// v0.10.75：按标签页分组——ai = AI 服务页；sync = WebDAV与同步页；zotero = Zotero 页（存储仍统一在 apiKeys）
const KEY_FIELDS: { key: keyof Preferences["apiKeys"]; label: string; placeholder: string; secret?: boolean; tab: "ai" | "sync" | "zotero" }[] = [
  { key: "llmBaseUrl", label: "LLM Base URL", placeholder: "https://api.deepseek.com", tab: "ai" },
  { key: "llmApiKey", label: "LLM API Key", placeholder: "sk-…", secret: true, tab: "ai" },
  { key: "llmModel", label: "LLM 模型", placeholder: "deepseek-chat", tab: "ai" },
  { key: "llmAuditModel", label: "AI 质检模型（可空）", placeholder: "空 = 跟随 LLM 模型；可配更快/更便宜的档位", tab: "ai" },
  { key: "imageBaseUrl", label: "图像生成 Base URL", placeholder: "https://api.openai.com/v1（项目封面 AI）", tab: "ai" },
  { key: "imageApiKey", label: "图像生成 API Key", placeholder: "sk-…（支持 /images/generations 的服务）", secret: true, tab: "ai" },
  { key: "imageModel", label: "图像生成模型", placeholder: "gpt-image-1", tab: "ai" },
  { key: "embeddingApiKey", label: "Embedding API Key", placeholder: "sk-…", secret: true, tab: "ai" },
  { key: "embeddingModel", label: "Embedding 模型", placeholder: "…", tab: "ai" },
  { key: "paddleApiUrl", label: "PaddleOCR API URL", placeholder: "aistudio 控制台「API 调用示例」中与服务端点一并给出的 URL", tab: "ai" },
  { key: "paddleApiKey", label: "PaddleOCR Token", placeholder: "AI Studio Access Token", secret: true, tab: "ai" },
  { key: "oxrApiUrl", label: "SoMark OXR URL", placeholder: "https://somark.cn", tab: "ai" },
  { key: "oxrApiKey", label: "SoMark OXR Key", placeholder: "sk-…（somark.cn/workbench/apikey 获取）", secret: true, tab: "ai" },
  { key: "googleCseKey", label: "Google CSE Key", placeholder: "AIza…", secret: true, tab: "ai" },
  { key: "googleCseCx", label: "Google CSE CX", placeholder: "搜索引擎 ID", tab: "ai" },
  { key: "zoteroApiKey", label: "Zotero API Key", placeholder: "zotero.org → Settings → Feeds/API", secret: true, tab: "zotero" },
  { key: "zoteroUserId", label: "Zotero userID", placeholder: "留空自动解析", tab: "zotero" },
  { key: "webdavUrl", label: "WebDAV 地址", placeholder: "https://dav.jianguoyun.com/dav/", tab: "sync" },
  { key: "webdavUser", label: "WebDAV 账号", placeholder: "坚果云邮箱", tab: "sync" },
  { key: "webdavPass", label: "WebDAV 密码", placeholder: "坚果云第三方应用密码", secret: true, tab: "sync" },
];

export default function SettingsDialog({
  prefs, onSave, onClose, onPreviewTheme, projects = [], activeProject = null, initialTab = "general",
  onSyncProjectApplied = () => {}, onSyncProjectImported = () => {}, onSyncSettingsPulled = () => {},
  getSyncHoldPaths,
}: Props) {
  const [tab, setTab] = useState<TabId>(initialTab);
  const [draft, setDraft] = useState<Preferences>(structuredClone(prefs));
  const [engineSt, setEngineSt] = useState<PdfEngineStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [pdfEngineSel, setPdfEngineSel] = useState<PdfEngine>(draft.pdfEngine ?? "mineru");
  const [kernelSt, setKernelSt] = useState<Record<string, KernelDetect | null>>({});
  const [kernelChecking, setKernelChecking] = useState<Record<string, boolean>>({});
  // 安装状态来自 bridge 模块级共享（对话框关闭再打开不丢进度）
  const [install, setInstall] = useState(getInstallState());
  const installing = install.running;
  const installLog = install.log;
  const logRef = useRef<HTMLDivElement | null>(null);

  // 进度条：从 [stage k/n] 行解析阶段（取最后一条）
  const stageLine = [...installLog].reverse().find((l) => /^\[stage \d+\/\d+\]/.test(l)) ?? null;
  const stageM = stageLine?.match(/^\[stage (\d+)\/(\d+)\]\s*(.*)$/);
  const stage = stageM ? { k: Number(stageM[1]), n: Number(stageM[2]), label: stageM[3] || "安装中" } : null;
  const visibleLog = installLog.filter((l) => !l.startsWith("[stage"));

  // 已用时间（安装进行中每秒刷新）
  const [installStartedAt, setInstallStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (installing && installStartedAt == null) setInstallStartedAt(Date.now());
    if (!installing) setInstallStartedAt(null);
  }, [installing, installStartedAt]);
  useEffect(() => {
    if (installStartedAt == null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [installStartedAt]);
  const elapsed = installStartedAt != null ? Math.max(0, Math.floor((now - installStartedAt) / 1000)) : null;

  const refreshStatus = async (engine: PdfEngine) => {
    setChecking(true);
    try {
      setEngineSt(await pdfEngineStatus(engine));
    } catch {
      setEngineSt(null);
    } finally {
      setChecking(false);
    }
  };

  const detectKernel = async (id: string, path: string) => {
    setKernelChecking((m) => ({ ...m, [id]: true }));
    try {
      const st = await kernelDetect(id, path);
      setKernelSt((m) => ({ ...m, [id]: st }));
    } catch {
      setKernelSt((m) => ({ ...m, [id]: null }));
    } finally {
      setKernelChecking((m) => ({ ...m, [id]: false }));
    }
  };

  // 打开设置时自动检测一次；并订阅共享安装状态
  useEffect(() => {
    if (isTauri) void refreshStatus(pdfEngineSel);
    if (isTauri) for (const k of KERNELS) void detectKernel(k.id, draft.kernelPaths?.[k.id] ?? "");
    return subscribeInstall((s) => {
      setInstall(s);
      if (s.status) setEngineSt(s.status);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 安装日志自动滚到底
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [installLog]);

  const startInstall = (engine: PdfEngine) => {
    void pdfEngineInstall(engine).catch(() => {
      // 失败信息已在共享状态里，界面自动展示
      void refreshStatus(engine);
    });
  };

  // 安装进行中只许通过按钮关闭，且先确认（后台任务不受影响，但避免误触丢进度视图）
  const requestClose = () => {
    if (installing && !window.confirm("MinerU 正在后台安装，关闭对话框不影响安装。确定关闭？")) return;
    // 主题/配色即选即定，此处仅兜底清掉可能残留的预览态
    applyAppearance(prefs);
    onPreviewTheme?.(null);
    onClose();
  };

  // 标题栏关闭按钮已移除（用户决策）：Esc 关闭（安装中同样先确认）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // —— 标题栏拖动 ——
  const [offset, setOffset] = useState({ dx: 0, dy: 0 });
  const drag = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const onHeaderPointerDown = (e: React.PointerEvent) => {
    drag.current = { startX: e.clientX, startY: e.clientY, baseX: offset.dx, baseY: offset.dy };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onHeaderPointerMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    setOffset({
      dx: drag.current.baseX + e.clientX - drag.current.startX,
      dy: drag.current.baseY + e.clientY - drag.current.startY,
    });
  };
  const onHeaderPointerUp = () => {
    drag.current = null;
  };

  // —— 主题与配色即选即定：点击立即生效并持久化，无需「保存」，关闭也不还原 ——
  const pickTheme = (id: string) => {
    const next = { ...draft, editorTheme: id };
    setDraft(next);
    onSave(next); // 持久化 + 全局应用
    onPreviewTheme?.(null); // 已保存，退出预览态
  };
  const pickPalette = (themeId: string, paletteId: string) => {
    const next = { ...draft, palettes: { ...draft.palettes, [themeId]: paletteId } };
    setDraft(next);
    onSave(next);
    onPreviewTheme?.(null);
  };
  // 字体/字号同样即选即定
  const pickFont = (fontId: string) => {
    const next = { ...draft, editorFont: fontId };
    setDraft(next);
    onSave(next);
  };
  const pickFontSize = (size: number) => {
    const next = { ...draft, editorFontSize: size };
    setDraft(next);
    onSave(next);
  };
  const pickCodeLayout = (patch: Pick<Preferences, "codeWidth"> | Pick<Preferences, "codeLineHeight">) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    onSave(next);
  };
  // v0.11.55：手写笔记正文字体，同样即选即定
  const pickNoteFont = (fontId: string) => {
    const next = { ...draft, noteFont: fontId };
    setDraft(next);
    onSave(next);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
    >
      {/* v0.10.58：固定尺寸对话框（切标签尺寸不变）+ macOS 系统设置式纵向标签栏 */}
      <div
        className="card rf-settings-dialog flex flex-col"
        style={{ transform: `translate(${offset.dx}px, ${offset.dy}px)` }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="设置"
      >
        <div
          className="rf-settings-header flex cursor-move items-center border-b select-none"
          style={{ borderColor: "var(--hairline)", touchAction: "none" }}
          onPointerDown={onHeaderPointerDown}
          onPointerMove={onHeaderPointerMove}
          onPointerUp={onHeaderPointerUp}
          title="按住拖动"
        >
          {/* 无关闭按钮（用户决策）：Esc 或 ⌘, 关闭（mac 惯例），标题栏只留拖动 */}
          <h2 className="rf-settings-title">设置</h2>
        </div>

        <div className="rf-settings-layout flex min-h-0 flex-1">
          {/* 纵向标签栏（macOS 系统设置风格）：选中项 = 强调色圆角药丸，切换不改对话框尺寸 */}
          <div
            className="rf-settings-tabs flex shrink-0 flex-col border-r"
          >
            {TABS.map(([id, label]) => (
              <button
                key={id}
                className={`rf-settings-tab${tab === id ? " is-active" : ""}`}
                onClick={() => setTab(id)}
              >
                {TAB_ICONS[id]}
                {label}
              </button>
            ))}
          </div>

        <div className="rf-settings-content min-h-0 flex-1 space-y-5 overflow-y-auto">
          {tab === "general" && (
            <>
              <section>
                <h3 className="mb-2 text-[13px] font-medium">外观</h3>
                <label className="flex items-center gap-2 text-xs" style={{ color: "var(--ink-secondary)" }}>
                  <input
                    type="checkbox"
                    checked={!!draft.showCodeMode}
                    onChange={(e) => setDraft({ ...draft, showCodeMode: e.target.checked })}
                  />
                  显示「源码」模式切换（关闭后普通笔记默认进入渲染模式，文献仍默认阅读模式）
                </label>
              </section>

              <section>
                <h3 className="mb-2 text-[13px] font-medium">项目库</h3>
                <p className="mb-2 text-xs leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                  所有项目都存放在项目库文件夹的子文件夹中；新建项目直接创建在这里，打开项目时也从这里开始浏览。
                </p>
                <div className="flex items-center gap-2">
                  <code
                    className="min-w-0 flex-1 truncate rounded-md border px-2 py-1 text-[11px]"
                    style={{ borderColor: "var(--hairline)", color: draft.projectLibrary ? "var(--ink)" : "var(--ink-tertiary)" }}
                    title={draft.projectLibrary || undefined}
                  >
                    {draft.projectLibrary || "尚未设置"}
                  </code>
                  <button
                    className="btn-ghost border px-2 py-1 text-xs"
                    style={{ borderColor: "var(--hairline)" }}
                    onClick={async () => {
                      const picked = await pickFolder(draft.projectLibrary || undefined);
                      if (picked) setDraft({ ...draft, projectLibrary: picked });
                    }}
                  >
                    {draft.projectLibrary ? "更改…" : "选择…"}
                  </button>
                  {draft.projectLibrary && (
                    <button
                      className="btn-ghost px-2 py-1 text-xs"
                      onClick={() => setDraft({ ...draft, projectLibrary: "" })}
                    >
                      清除
                    </button>
                  )}
                </div>
              </section>

              <section>
                <h3 className="mb-2 text-[13px] font-medium">快照</h3>
                <label className="flex items-center gap-2 text-[13px]">
                  每
                  <input
                    type="number"
                    min={5}
                    className="w-20 rounded-md border bg-transparent px-2 py-1 outline-none"
                    style={{ borderColor: "var(--hairline)" }}
                    value={draft.autoSnapshotMinutes}
                    onChange={(e) =>
                      setDraft({ ...draft, autoSnapshotMinutes: Math.max(5, Number(e.target.value) || 10) })
                    }
                  />
                  分钟自动 git 快照（有改动时）
                </label>
                <label className="mt-3 flex items-start gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={draft.autoSync !== false}
                    onChange={(e) => setDraft({ ...draft, autoSync: e.target.checked })}
                  />
                  <span>
                    无感 WebDAV 同步：启动、回到前台和每 10 分钟自动检查；只执行无歧义的方向（本地较新就上传、远端较新就拉取），冲突、删除和首次同步不会自动动
                    <span className="block text-xs" style={{ color: "var(--ink-secondary)" }}>
                      同步始终在后台进行，工具栏的同步图标会旋转；手动选择同步方向仍随时可用（右下角 WebDAV 图标）。
                    </span>
                  </span>
                </label>
                <label className="mt-3 flex items-start gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={draft.autolinkAsProposal !== false}
                    onChange={(e) => setDraft({ ...draft, autolinkAsProposal: e.target.checked })}
                  />
                  <span>
                    自动链接笔记先进入 AI 提案箱待审（v0.13.0）：融合稿更新写入 `.research/proposals/`，审阅确认且目标未被改动才写回；拒绝或冲突不改动原稿。
                    <span className="block text-xs" style={{ color: "var(--ink-secondary)" }}>
                      关闭后恢复旧行为：自动链接直接写入融合稿「读书笔记」自动块。
                    </span>
                  </span>
                </label>
              </section>

              <section>
                <h3 className="mb-2 text-[13px] font-medium">AI 质检（LLM 核查）</h3>
                <label className="flex items-center gap-2 text-xs" style={{ color: "var(--ink-secondary)" }}>
                  <input
                    type="checkbox"
                    checked={(draft.llmAuditEnabled ?? true) !== false}
                    onChange={(e) => setDraft({ ...draft, llmAuditEnabled: e.target.checked })}
                  />
                  转换 PDF 后自动对照引擎原始 JSON 核查符号级错误（右下角气泡报告 + 一键修复）。
                  关闭后跳过 LLM 核查与一键修复；环境识别与引用对账不受影响
                </label>
              </section>
              {/* v0.13.46：Zotero 与 WebDAV 已拆成独立设置标签页 */}
            </>
          )}

          {tab === "kernel" && (
            <section>
              <h3 className="mb-2 text-[13px] font-medium">CAS 计算内核（Markdown 代码运行）</h3>
              <p className="mb-3 text-xs leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                在 Markdown 代码块中按语言标记运行（wolfram / python·sympy / octave / fricas / sage / openscad / lean / magma / singular / gap / manimgl / manimce）。每个内核留空时自动从 PATH 与常见安装位置解析，也可指定可执行文件完整路径。
              </p>
              <div className="space-y-3">
                {KERNELS.map((k) => {
                  const st = kernelSt[k.id] ?? null;
                  const checking = !!kernelChecking[k.id];
                  const val = draft.kernelPaths?.[k.id] ?? "";
                  return (
                    <div key={k.id}>
                      <div className="mb-1 flex items-center gap-2">
                        <span className="text-xs font-medium">{k.name}</span>
                        {isTauri && st && (
                          <span className="text-xs" style={{ color: st.exists ? "var(--rf-color-success)" : "var(--rf-color-warning)" }}>
                            {st.exists ? "✓ 已找到" : "✗ 未找到"}
                          </span>
                        )}
                        <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>{k.hint}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                          style={{ borderColor: "var(--hairline)" }}
                          placeholder={`留空自动解析（如 ${k.defaultPath}）`}
                          value={val}
                          onChange={(e) => setDraft({ ...draft, kernelPaths: { ...(draft.kernelPaths ?? {}), [k.id]: e.target.value.trim() } })}
                        />
                        <button
                          className="btn-ghost px-2 py-1 text-xs"
                          disabled={checking}
                          onClick={() => void detectKernel(k.id, val)}
                        >
                          {checking ? "检测中…" : "探测"}
                        </button>
                      </div>
                      {isTauri && st && (
                        <p className="mt-1 text-[11px]" style={{ color: st.exists ? "var(--rf-color-success)" : "var(--rf-color-warning)" }}>
                          {st.exists ? `已找到：${st.resolved}` : "未找到可用内核，请安装后重试或指定路径。"}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
              {!isTauri && (
                <p className="mt-2 text-xs" style={{ color: "var(--ink-secondary)" }}>浏览器演示模式不可用。</p>
              )}
            </section>
          )}

          {tab === "theme" && (
            <section>
              {/* 外观：浅色 / 深色（原在常规页，随主题相关设置一并归入本页） */}
              <div className="mb-4 flex items-center gap-3">
                <h3 className="text-[13px] font-medium">外观</h3>
                <label className="text-xs" style={{ color: "var(--ink-secondary)" }}>浅色 / 深色</label>
                <select
                  className="rounded-md border bg-transparent px-2 py-1 text-[13px] outline-none"
                  style={{ borderColor: "var(--hairline)" }}
                  value={draft.theme}
                  onChange={(e) => setDraft({ ...draft, theme: e.target.value as Preferences["theme"] })}
                >
                  <option value="system">跟随系统</option>
                  <option value="light">浅色</option>
                  <option value="dark">深色</option>
                </select>
              </div>
              <p className="mb-3 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                全局强调色由本页选中的 Typora 主题调色板决定，不再单独配置配色方案。
              </p>
              <h3 className="mb-1 text-[13px] font-medium">编辑器主题</h3>
              <p className="mb-3 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                {EDITOR_THEMES.length} 款精选主题（明暗与冷暖风格区分），每款含独立语法高亮配色。点主题或配色立即生效并自动保存，无需点「保存」，关闭对话框也不会还原。
              </p>
              <div className="grid grid-cols-2 gap-2">
                {EDITOR_THEMES.map((t) => {
                  const selected = draft.editorTheme === t.id;
                  const tc = resolveThemeColors(t.id, draft.palettes?.[t.id]);
                  const syn = resolveThemeSyntax(t.id, draft.palettes?.[t.id]);
                  return (
                    <button
                      key={t.id}
                      className="rounded-lg border p-2.5 text-left transition-colors"
                      style={{
                        borderColor: selected ? "var(--accent)" : "var(--hairline)",
                        background: selected
                          ? "color-mix(in srgb, var(--accent) 8%, transparent)"
                          : "transparent",
                      }}
                      onClick={() => pickTheme(t.id)}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className="flex h-8 w-11 shrink-0 overflow-hidden rounded border"
                          style={{ borderColor: "var(--hairline)" }}
                        >
                          <span className="h-full w-2/3" style={{ background: tc.bg }} />
                          <span className="h-full w-1/3" style={{ background: tc.accent }} />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium" style={{ color: "var(--ink)" }}>
                            {t.label}
                            {t.dark && (
                              <span className="ml-1.5 rounded px-1 text-[10px]" style={{ background: "var(--bg-secondary)", color: "var(--ink-secondary)" }}>
                                暗
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                            {t.desc}
                          </div>
                        </div>
                      </div>
                      <div className="mt-1.5 flex gap-1.5">
                        {[tc.bg, tc.ink, tc.accent, syn.keyword, syn.string].map((c, i) => (
                          <span key={i} className="h-2.5 w-2.5 rounded-full border" style={{ background: c, borderColor: "var(--hairline)" }} />
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>
              {(() => {
                const t = getEditorTheme(draft.editorTheme);
                const selPalette = draft.palettes?.[t.id] ?? "default";
                const tc = resolveThemeColors(t.id, selPalette);
                const syn = resolveThemeSyntax(t.id, selPalette);
                const codeBg = resolveThemeCodeBg(t.id, selPalette);
                const swatches: { label: string; value: string }[] = [
                  { label: "背景", value: tc.bg },
                  { label: "正文", value: tc.ink },
                  { label: "次要文字", value: tc.muted },
                  { label: "强调色", value: tc.accent },
                ];
                const syntaxSwatches: { label: string; value: string }[] = [
                  { label: "注释", value: syn.comment },
                  { label: "关键字", value: syn.keyword },
                  { label: "数字", value: syn.number },
                  { label: "字符串", value: syn.string },
                  { label: "内建", value: syn.function },
                  { label: "类型", value: syn.type },
                ];
                return (
                  <div className="mt-3 rounded-lg border p-2.5" style={{ borderColor: "var(--hairline)" }}>
                    <p className="mb-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                      「{t.label}」配色：点选立即生效并保存
                    </p>
                    <div className="mb-2.5 flex flex-wrap gap-1.5">
                      {t.palettes.map((pl) => {
                        const active = selPalette === pl.id;
                        return (
                          <button
                            key={pl.id}
                            className="flex items-center gap-1.5 rounded-full border py-1 pr-2.5 pl-1 text-[11px] transition-colors"
                            style={{
                              borderColor: active ? "var(--accent)" : "var(--hairline)",
                              background: active
                                ? "color-mix(in srgb, var(--accent) 10%, transparent)"
                                : "transparent",
                              color: "var(--ink)",
                            }}
                            onClick={() => pickPalette(t.id, pl.id)}
                          >
                            <span className="flex overflow-hidden rounded-full border" style={{ borderColor: "var(--hairline)" }}>
                              <span className="h-3.5 w-3.5" style={{ background: pl.colors.bg }} />
                              <span className="h-3.5 w-3.5" style={{ background: pl.colors.accent }} />
                            </span>
                            {pl.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex gap-2">
                      {swatches.map((s) => (
                        <div key={s.label} className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            className="h-7 w-7 shrink-0 rounded-md border"
                            style={{ background: s.value, borderColor: "var(--hairline)" }}
                          />
                          <div className="min-w-0">
                            <div className="text-[11px]" style={{ color: "var(--ink)" }}>{s.label}</div>
                            <div className="truncate font-mono text-[10px]" style={{ color: "var(--ink-secondary)" }}>{s.value}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px]" style={{ color: "var(--ink-secondary)" }}>语法高亮</span>
                      {syntaxSwatches.map((s) => (
                        <span key={s.label} className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }} title={`${s.label} ${s.value}`}>
                          <span className="h-2 w-2 rounded-full" style={{ background: s.value }} />
                          {s.label}
                        </span>
                      ))}
                    </div>
                    <pre
                      className="mt-2 overflow-x-auto rounded-md border p-2 font-mono text-[11px] leading-[1.65]"
                      style={{ borderColor: "var(--hairline)", background: codeBg, color: tc.ink, margin: 0 }}
                    >
                      <span style={{ color: syn.comment }}>(* CAS 语法高亮预览 *)</span>{"\n"}
                      <span style={{ color: syn.keyword }}>If</span>[<span style={{ color: syn.variable }}>n</span>{" "}
                      <span style={{ color: syn.operator }}>==</span> <span style={{ color: syn.number }}>2</span>,{" "}
                      <span style={{ color: syn.function }}>Print</span>[<span style={{ color: syn.string }}>"even"</span>],{" "}
                      <span style={{ color: syn.type }}>True</span>]{"\n"}
                      <span style={{ color: syn.keyword }}>def</span> <span style={{ color: syn.function }}>f</span>(<span style={{ color: syn.variable }}>x</span>):{" "}
                      <span style={{ color: syn.keyword }}>return</span> <span style={{ color: syn.variable }}>x</span>{" "}
                      <span style={{ color: syn.operator }}>**</span> <span style={{ color: syn.number }}>2</span>{" "}
                      <span style={{ color: syn.comment }}># ok</span>
                    </pre>
                  </div>
                );
              })()}

              {/* 字体与字号：即选即定 */}
              <div className="mt-3 rounded-lg border p-2.5" style={{ borderColor: "var(--hairline)" }}>
                <p className="mb-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  编辑器字体：点选立即生效并保存
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  {FONT_STACKS.map((f) => {
                    const active = draft.editorFont === f.id;
                    return (
                      <button
                        key={f.id}
                        className="rounded-md border px-2 py-1.5 text-left transition-colors"
                        style={{
                          borderColor: active ? "var(--accent)" : "var(--hairline)",
                          background: active
                            ? "color-mix(in srgb, var(--accent) 10%, transparent)"
                            : "transparent",
                        }}
                        onClick={() => pickFont(f.id)}
                      >
                        <div className="text-[12px]" style={{ color: "var(--ink)" }}>{f.label}</div>
                        <div
                          className="truncate text-[13px]"
                          style={{ color: "var(--ink-secondary)", fontFamily: f.css || undefined }}
                        >
                          {f.sample}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2.5 flex items-center gap-2">
                  <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>字号</span>
                  <div className="flex gap-1">
                    {FONT_SIZES.map((s) => {
                      const active = draft.editorFontSize === s;
                      return (
                        <button
                          key={s}
                          className="rounded-md border px-2 py-0.5 text-[12px] transition-colors"
                          style={{
                            borderColor: active ? "var(--accent)" : "var(--hairline)",
                            background: active
                              ? "color-mix(in srgb, var(--accent) 10%, transparent)"
                              : "transparent",
                            color: active ? "var(--accent)" : "var(--ink-secondary)",
                          }}
                          onClick={() => pickFontSize(s)}
                        >
                          {s}
                        </button>
                      );
                    })}
                  </div>
                  <span
                    className="ml-auto text-[13px]"
                    style={{ color: "var(--ink-secondary)", fontFamily: getFontStack(draft.editorFont).css || undefined }}
                  >
                    Aa 字号预览 {draft.editorFontSize}px
                  </span>
                </div>
                {/* v0.11.55：手写笔记正文字体——只作用于 Notes 手写笔记的阅读/编辑渲染区，
                    公式（KaTeX 自带字体）与代码块不受影响 */}
                <p className="mb-1.5 mt-2.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  手写笔记字体：只作用于 Notes 手写笔记正文（公式与代码块不受影响）
                </p>
                <div className="grid grid-cols-2 gap-1.5">
                  {NOTE_FONTS.map((f) => {
                    const active = (draft.noteFont ?? "follow") === f.id;
                    return (
                      <button
                        key={f.id}
                        className="rounded-md border px-2 py-1.5 text-left transition-colors"
                        style={{
                          borderColor: active ? "var(--accent)" : "var(--hairline)",
                          background: active
                            ? "color-mix(in srgb, var(--accent) 10%, transparent)"
                            : "transparent",
                        }}
                        onClick={() => pickNoteFont(f.id)}
                      >
                        <div className="text-[12px]" style={{ color: "var(--ink)" }}>{f.label}</div>
                        <div
                          className="truncate text-[13px]"
                          style={{ color: "var(--ink-secondary)", fontFamily: f.css || undefined }}
                        >
                          {f.sample}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1.5 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                  当前：{NOTE_FONTS.find((f) => f.id === (draft.noteFont ?? "follow"))?.label ?? "跟随编辑器字体"}
                  {noteFontCss(draft.noteFont) ? "" : "（与编辑器字体一致）"}
                </p>
                <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--hairline)" }}>
                  <p className="mb-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                    Markdown 代码模式：Frontmatter 与正文始终同宽；修改后立即生效并保存
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex items-center justify-between gap-2 text-[12px]" style={{ color: "var(--ink-secondary)" }}>
                      代码显示宽度
                      <select
                        className="rounded-md border bg-transparent px-2 py-1 text-[12px] outline-none"
                        style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
                        value={draft.codeWidth ?? 0}
                        onChange={(event) => pickCodeLayout({ codeWidth: Number(event.target.value) })}
                      >
                        <option value={0}>跟随渲染编辑</option>
                        {[640, 720, 840, 960, 1120, 1280].map((width) => <option key={width} value={width}>{width} px</option>)}
                      </select>
                    </label>
                    <label className="flex items-center justify-between gap-2 text-[12px]" style={{ color: "var(--ink-secondary)" }}>
                      代码行间距
                      <select
                        className="rounded-md border bg-transparent px-2 py-1 text-[12px] outline-none"
                        style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
                        value={draft.codeLineHeight ?? 0}
                        onChange={(event) => pickCodeLayout({ codeLineHeight: Number(event.target.value) })}
                      >
                        <option value={0}>跟随渲染正文</option>
                        {[1.4, 1.6, 1.8, 2].map((height) => <option key={height} value={height}>{height.toFixed(1)}</option>)}
                      </select>
                    </label>
                  </div>
                </div>
              </div>
            </section>
          )}

          {tab === "convert" && (
            <section>
              <h3 className="mb-2 text-[13px] font-medium">文献转换（PDF → Markdown）</h3>
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>
                    转换引擎
                  </span>
                  <select
                    className="rounded-md border bg-transparent px-2 py-1 text-[13px] outline-none"
                    style={{ borderColor: "var(--hairline)" }}
                    value={pdfEngineSel}
                    onChange={(e) => {
                      const engine = e.target.value as PdfEngine;
                      setPdfEngineSel(engine);
                      setDraft((d) => ({ ...d, pdfEngine: engine }));
                      if (isTauri) void refreshStatus(engine);
                    }}
                    title="MinerU 本地解析；MiniCPM-OCR 本地 GGUF（需 llama-server，版面+公式更强）；SoMark OXR / PaddleOCR 云端（需在下方通用区填对应 API Key / Token，按量计费）"
                  >
                    <option value="mineru">MinerU（本地）</option>
                    <option value="minicpm">MiniCPM-OCR（本地，版面/公式更强）</option>
                    <option value="oxr">SoMark OXR（云端，免安装）</option>
                    <option value="paddleocr">PaddleOCR（云端，免安装）</option>
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>
                    手写识别引擎
                  </span>
                  <select
                    className="rounded-md border bg-transparent px-2 py-1 text-[13px] outline-none"
                    style={{ borderColor: "var(--hairline)" }}
                    value={draft.handwritingEngine ?? "mineru"}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        handwritingEngine: e.target.value as "mineru" | "minicpm" | "oxr" | "paddleocr",
                      }))
                    }
                    title="本地引擎免费离线；OXR 云端免安装；PaddleOCR 云端对手写中文更准但按量计费"
                  >
                    <option value="mineru">MinerU（本地，免费离线）</option>
                    <option value="minicpm">MiniCPM-OCR（本地，版面/公式更强）</option>
                    <option value="oxr">OXR（云端，免安装）</option>
                    <option value="paddleocr">PaddleOCR 云端（手写更准，按量计费）</option>
                  </select>
                  <button
                    className="btn-ghost px-2 py-1 text-xs"
                    disabled={checking}
                    onClick={() => void refreshStatus(pdfEngineSel)}
                  >
                    {checking ? "检测中…" : "检测"}
                  </button>
                  {pdfEngineSel !== "oxr" && pdfEngineSel !== "paddleocr" && (
                    <button
                      className="btn-primary px-3 py-1 text-xs"
                      disabled={installing}
                      onClick={() => startInstall(pdfEngineSel)}
                    >
                      {installing ? "安装中…" : "一键安装"}
                    </button>
                  )}
                </div>
                <p className="text-xs" style={{ color: "var(--ink-secondary)" }}>
                  {engineSt == null
                    ? isTauri
                      ? "尚未检测。本地引擎安装到 ~/.researchfusion 下，首次约数分钟。"
                      : "浏览器演示模式不可用。"
                    : engineSt.engine === "oxr"
                      ? "SoMark OXR 云端引擎：免安装、立即可用。在下方「通用」区填 OXR URL + API Key（somark.cn/workbench/apikey 获取，单文件 ≤200MB / ≤300 页，同步超时自动转异步）。"
                      : engineSt.engine === "paddleocr"
                        ? "PaddleOCR 云端引擎：免安装、整份 PDF 提交识别（按量计费）。在下方「通用」区填 PaddleOCR API URL + Token（AI Studio 控制台 API 调用示例）。"
                        : engineSt.installed
                        ? `已安装 ${engineSt.version ?? ""}（${engineSt.venv}）`
                        : `未安装（目标目录 ${engineSt.venv}）`}
                </p>
                {(installing || installLog.length > 0) && (
                  <div className="space-y-2">
                    {(stage || installing) && (
                      <div>
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[12px]" style={{ color: "var(--ink)" }}>
                            {installing ? `阶段 ${stage?.k ?? 0}/${stage?.n ?? 5}：${stage?.label ?? "准备中…"}` : "安装结束"}
                          </span>
                          {elapsed != null && (
                            <span className="font-mono text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                              {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
                            </span>
                          )}
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full" style={{ background: "var(--hairline)" }}>
                          <div
                            className="h-full rounded-full transition-all duration-500"
                            style={{
                              width: `${stage ? Math.min(100, (stage.k / stage.n) * 100) : 4}%`,
                              background: "var(--accent)",
                            }}
                          />
                        </div>
                      </div>
                    )}
                    <div
                      ref={logRef}
                      className="h-52 overflow-y-auto rounded-md border p-2 font-mono text-[11px] leading-5"
                      style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
                    >
                      {visibleLog.map((l, i) => (
                        <div key={i} className="whitespace-pre-wrap break-all">
                          {l}
                        </div>
                      ))}
                      {installing && <div>…</div>}
                    </div>
                    {install.error && (
                      <div
                        className="rounded-md border px-2 py-1.5 text-[12px] leading-5"
                        style={{ borderColor: "var(--rf-color-error)", color: "var(--rf-color-error)" }}
                      >
                        安装失败：{install.error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {tab === "ai" && (
            <section>
              <h3 className="mb-2 text-[13px] font-medium">AI 服务（仅存本地，密钥不上传）</h3>
              <div className="grid grid-cols-1 gap-2">
                {KEY_FIELDS.filter((f) => f.tab === "ai").map((f) => (
                  <label key={f.key} className="flex items-center gap-2">
                    <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>
                      {f.label}
                    </span>
                    <input
                      className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                      style={{ borderColor: "var(--hairline)" }}
                      type={f.secret ? "password" : "text"}
                      placeholder={f.placeholder}
                      value={draft.apiKeys[f.key] ?? ""}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          apiKeys: { ...draft.apiKeys, [f.key]: e.target.value.trim() },
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            </section>
          )}

          {tab === "sync" && (
            <>
              <section>
                <h3 className="mb-2 text-[13px] font-medium">WebDAV 连接</h3>
                <div className="grid grid-cols-1 gap-2">
                  {KEY_FIELDS.filter((f) => f.tab === "sync" && f.key.startsWith("webdav")).map((f) => (
                    <label key={f.key} className="flex items-center gap-2">
                      <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>
                        {f.label}
                      </span>
                      <input
                        className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                        style={{ borderColor: "var(--hairline)" }}
                        type={f.secret ? "password" : "text"}
                        placeholder={f.placeholder}
                        value={draft.apiKeys[f.key] ?? ""}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            apiKeys: { ...draft.apiKeys, [f.key]: e.target.value.trim() },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
                <p className="mt-2 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                  WebDAV 用于项目目录同步（双向合并 / 以本地为准 / 以远端为准）与 OCR / LLM 设置同步。
                  远端项目目录自动使用 <code>ResearchFusion/&lt;项目名&gt;/</code> 前缀。
                </p>
              </section>
              <SyncDialog
                embedded
                projects={projects}
                project={activeProject}
                prefs={draft}
                onClose={() => {}}
                onProjectApplied={onSyncProjectApplied}
                onProjectImported={onSyncProjectImported}
                onSettingsPulled={onSyncSettingsPulled}
                getHoldPaths={getSyncHoldPaths}
              />
            </>
          )}

          {tab === "zotero" && (
            <>
              <section>
                <h3 className="mb-2 text-[13px] font-medium">文献（Zotero）</h3>
                <label className="flex items-center gap-2">
                  <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>数据目录</span>
                  <input
                    className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                    style={{ borderColor: "var(--hairline)" }}
                    placeholder="~/Zotero"
                    value={draft.zoteroDir}
                    onChange={(e) => setDraft({ ...draft, zoteroDir: e.target.value.trim() })}
                  />
                </label>
              </section>
              <section className="mt-4">
                <h3 className="mb-2 text-[13px] font-medium">Zotero Web API（iPad 等读不到本地库时用）</h3>
                <div className="grid grid-cols-1 gap-2">
                  {KEY_FIELDS.filter((f) => f.tab === "zotero").map((f) => (
                    <label key={f.key} className="flex items-center gap-2">
                      <span className="w-32 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>{f.label}</span>
                      <input
                        className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                        style={{ borderColor: "var(--hairline)" }}
                        type={f.secret ? "password" : "text"}
                        placeholder={f.placeholder}
                        value={draft.apiKeys[f.key] ?? ""}
                        onChange={(e) =>
                          setDraft({ ...draft, apiKeys: { ...draft.apiKeys, [f.key]: e.target.value.trim() } })
                        }
                      />
                    </label>
                  ))}
                </div>
              </section>
              <p className="mt-3 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                数据目录用于读取本地 Zotero 文献库；iPad 等读不到本地库的设备可填写 Zotero Web API。
              </p>
            </>
          )}
          </div>
        </div>

        <div className="rf-settings-footer flex justify-end gap-2 border-t">
          <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={requestClose}>
            取消
          </button>
          <button
            className="btn-primary px-4 py-1.5 text-[13px]"
            onClick={() => {
              onPreviewTheme?.(null);
              requestClose(); // 先退出预览态（恢复旧外观）
              onSave(draft); // 保存后 savePrefs 会把新主题应用到全局
            }}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
