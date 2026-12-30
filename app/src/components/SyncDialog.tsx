import { useEffect, useMemo, useRef, useState } from "react";
import {
  davImportRemoteProject,
  davRemoteProjects,
  davSettingsDownload,
  davSettingsUpload,
  davSync,
  davSyncApply,
  davSyncCheck,
  davSyncDirection,
  davSyncDirectionPreview,
  gitSnapshot,
  loadDavConfig,
  pickFolder,
  projRead,
  type DavDirectionMode,
  type DavDirectionPreview,
  type DavSyncCheckReport,
} from "../lib/bridge";
import { applySyncableSettings, syncableSettingsFromPrefs } from "../lib/settingsSync";
import { enqueueProjectSync, markManualSyncIntent } from "../lib/syncCoordinator";
import type { Preferences, ProjectMeta, ProjectType } from "../lib/types";

/** v0.13.20：侧栏「同步全部项目」菜单的三种入口。 */
export type SyncAutoMode = "merge" | DavDirectionMode;

export interface SyncDialogProps {
  project: ProjectMeta | null;
  projects: ProjectMeta[];
  prefs: Preferences;
  /** 从项目分区的「同步全部项目」菜单打开时，自动执行所选方式。 */
  autoMode?: SyncAutoMode | null;
  /** 嵌入 设置 → WebDAV 与 同步 标签页：去掉固定定位弹层与自己的头部/底部。 */
  embedded?: boolean;
  /** 嵌入时默认选中的项目（"" = 全部项目）。 */
  initialTargetRoot?: string;
  onClose: () => void;
  onProjectApplied: (root: string, pulled: string[]) => void;
  onProjectImported: (meta: ProjectMeta) => void;
  onSettingsPulled: (next: Preferences) => void;
  /** v0.12.39：某项目编辑器里尚未保存的相对路径——pull 不覆盖这些本地缓冲区 */
  getHoldPaths?: (root: string) => string[];
}

type Busy =
  | "check"
  | "apply-push"
  | "apply-pull"
  | "merge"
  | "preview"
  | "execute"
  | "all-merge"
  | "all-preview"
  | "all-execute"
  | "remote-list"
  | "remote-import"
  | "settings-push"
  | "settings-pull"
  | null;

interface AllPreviewItem {
  project: ProjectMeta;
  preview: DavDirectionPreview;
}

const MODE_INFO: {
  mode: "merge" | DavDirectionMode;
  title: string;
  desc: string;
  danger?: string;
}[] = [
  {
    mode: "merge",
    title: "双向合并",
    desc: "两端各自的新增与修改都保留；删除不传播；冲突时保留本地副本并以远端为准。",
  },
  {
    mode: "local",
    title: "以本地为准",
    desc: "上传本地新增与修改，并删除远端多余文件。执行前先预览变更。",
    danger: "会删除远端多余文件",
  },
  {
    mode: "remote",
    title: "以远端为准",
    desc: "拉取远端新增与修改，并把本地多余文件移入项目回收站。执行前先预览变更。",
    danger: "会覆盖本地同名文件",
  },
];

function mergeSummary(report: {
  pushed: string[];
  pulled: string[];
  conflicts: string[];
  skippedDeletes: string[];
  unchanged: number;
  dirsCreated?: string[];
}) {
  const parts = [
    report.pushed.length ? `上传 ${report.pushed.length}` : "",
    report.pulled.length ? `拉取 ${report.pulled.length}` : "",
    report.conflicts.length ? `冲突 ${report.conflicts.length}` : "",
    report.skippedDeletes.length ? `删除未传播 ${report.skippedDeletes.length}` : "",
    report.unchanged ? `未变 ${report.unchanged}` : "",
    report.dirsCreated?.length ? `新建目录 ${report.dirsCreated.length}` : "",
  ].filter(Boolean);
  return parts.length ? `同步完成：${parts.join(" · ")}` : "同步完成：两端无变化";
}

function directionSummary(report: {
  pushed: string[];
  pulled: string[];
  deletedRemote: string[];
  movedToTrash: string[];
  unchanged: number;
  dirsCreated: string[];
}) {
  const parts = [
    report.pushed.length ? `上传 ${report.pushed.length}` : "",
    report.pulled.length ? `拉取 ${report.pulled.length}` : "",
    report.deletedRemote.length ? `删除远端 ${report.deletedRemote.length}` : "",
    report.movedToTrash.length ? `移入回收站 ${report.movedToTrash.length}` : "",
    report.unchanged ? `未变 ${report.unchanged}` : "",
    report.dirsCreated.length ? `新建目录 ${report.dirsCreated.length}` : "",
  ].filter(Boolean);
  return parts.length ? `同步完成：${parts.join(" · ")}` : "同步完成：两端无变化";
}

function FileList({ title, files, tone }: { title: string; files: string[]; tone?: string }) {
  if (files.length === 0) return null;
  return (
    <div className="sync-file-section">
      <p className="sync-file-title" style={tone ? { color: tone } : undefined}>
        {title}（{files.length}）
      </p>
      <div className="sync-file-list">
        {files.slice(0, 10).map((rel) => <span key={rel}>{rel}</span>)}
        {files.length > 10 && <span>… 另 {files.length - 10} 项</span>}
      </div>
    </div>
  );
}

function basename(root: string): string {
  return root.split("/").filter(Boolean).pop() ?? root;
}

function parentOf(root: string): string {
  const parts = root.split("/").filter(Boolean);
  parts.pop();
  return parts.length ? `/${parts.join("/")}` : "/";
}

async function projectTypeOf(root: string): Promise<ProjectType> {
  try {
    const text = await projRead(root, "project.md");
    const raw = text.match(/^type:\s*"?([^"\n]+)"?/m)?.[1]?.trim();
    if (raw === "教学备课" || raw === "自学专题" || raw === "科研课题") return raw;
  } catch {
    /* 读不到就用默认类型 */
  }
  return "科研课题";
}

export default function SyncDialog({ project, projects, prefs, autoMode = null, embedded = false, initialTargetRoot = "", onClose, onProjectApplied, onProjectImported, onSettingsPulled, getHoldPaths }: SyncDialogProps) {
  const cfg = useMemo(loadDavConfig, [prefs]);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DavDirectionPreview | null>(null);
  const [previewRoot, setPreviewRoot] = useState<string | null>(null);
  const [allPreview, setAllPreview] = useState<{ mode: DavDirectionMode; items: AllPreviewItem[]; errors: string[] } | null>(null);
  const [remote, setRemote] = useState<string[] | null>(null);
  const [imported, setImported] = useState<string[]>([]);
  /** v0.11.66：下拉选择同步对象——"" = 全部项目（默认），否则为项目 root */
  const [targetRoot, setTargetRoot] = useState<string>(embedded ? initialTargetRoot : "");
  /** v0.11.66：三种同步方式（双向合并立即执行；两种方向先预览再确认） */
  const [mode, setMode] = useState<SyncAutoMode>(autoMode ?? "merge");
  /** 云端项目下载位置；null = 跟随项目库设置（或已有项目所在目录） */
  const [parentChoice, setParentChoice] = useState<string | null>(null);
  /** v0.12.31：同步前检查结果（只读；检查后再选择方向执行） */
  const [check, setCheck] = useState<DavSyncCheckReport | null>(null);

  /** v0.12.39：手动操作与自动轮共用同一项目队列；先声明用户意图，正在跑的自动轮就不自动写入。 */
  const queueManual = async <T,>(root: string, fn: () => Promise<T>): Promise<T> => {
    markManualSyncIntent(root);
    return enqueueProjectSync(root, fn);
  };

  /** 任何真正写盘的同步前后各 git 快照一次（syncSnapshot 回到普通提示里）。 */
  const withSnapshot = async <T extends { pushed: string[]; pulled: string[] }>(
    root: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      await gitSnapshot(root);
    } catch (e) {
      throw new Error(`同步前 git 快照失败，本次未改动文件：${e instanceof Error ? e.message : String(e)}`);
    }
    const report = await fn();
    if (report.pushed.length || report.pulled.length) {
      try {
        await gitSnapshot(root, `同步快照：推送 ${report.pushed.length} / 拉取 ${report.pulled.length}`);
      } catch {
        // 同步已成功；快照失败不应把结果说成同步失败（下一次快照会补上工作区改动）。
      }
    }
    return report;
  };

  const targetProject = targetRoot ? (projects.find((item) => item.root === targetRoot) ?? null) : null;
  const localNames = useMemo(() => new Set(projects.map((item) => basename(item.root))), [projects]);
  const defaultParent = useMemo(() => {
    if (prefs.projectLibrary) return prefs.projectLibrary;
    const base = project?.root ?? projects[0]?.root;
    return base ? parentOf(base) : null;
  }, [prefs.projectLibrary, project, projects]);
  const destParent = parentChoice ?? defaultParent;
  const missing = (remote ?? []).filter((name) => !localNames.has(name) && !imported.includes(name));

  useEffect(() => {
    if (embedded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      if (preview) setPreview(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, preview, onClose, embedded]);

  const runMerge = async () => {
    if (!cfg || busy) return;
    setBusy(targetProject ? "merge" : "all-merge");
    setError(null);
    setNotice(null);
    try {
      if (targetProject) {
        const root = targetProject.root;
        const report = await queueManual(root, () => withSnapshot(root, () => davSync(cfg, root)));
        setNotice(mergeSummary(report));
        onProjectApplied(targetProject.root, report.pulled);
      } else {
        await runAllMergeInner();
      }
    } catch (e) {
      setError(`双向合并失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const runAllMergeInner = async () => {
    let pushed = 0;
    let pulled = 0;
    let conflicts = 0;
    let unchanged = 0;
    const errors: string[] = [];
    for (const item of projects) {
      try {
        const report = await queueManual(item.root, () => withSnapshot(item.root, () => davSync(cfg!, item.root)));
        pushed += report.pushed.length;
        pulled += report.pulled.length;
        conflicts += report.conflicts.length;
        unchanged += report.unchanged;
        onProjectApplied(item.root, report.pulled);
      } catch (e) {
        errors.push(`${item.name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setNotice(`全部项目双向合并完成：上传 ${pushed} · 拉取 ${pulled} · 冲突 ${conflicts} · 未变 ${unchanged}${errors.length ? ` · ${errors.length} 个失败` : ""}`);
    if (errors.length) setError(errors.join("\n"));
  };

  /** v0.12.31：只读检查——判定本地/远端谁更新（不修改任何文件） */
  const runCheck = async () => {
    if (!cfg || busy || !targetProject) return;
    setBusy("check");
    setError(null);
    setNotice(null);
    setCheck(null);
    try {
      const root = targetProject.root;
      setCheck(await queueManual(root, () => davSyncCheck(cfg, root)));
    } catch (e) {
      setError(`检查更新失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  /** 按检查结果单向搬运：push 只上传本地较新/新增，pull 只下载远端较新/新增；不删除、冲突不自动覆盖 */
  const applyCheck = async (m: "push" | "pull") => {
    if (!cfg || busy || !targetProject) return;
    setBusy(m === "push" ? "apply-push" : "apply-pull");
    setError(null);
    setNotice(null);
    try {
      const root = targetProject.root;
      const holds = getHoldPaths?.(root) ?? [];
      const r = await queueManual(root, () => withSnapshot(root, () => davSyncApply(cfg, root, m, holds)));
      const parts = [
        r.pushed.length ? `上传 ${r.pushed.length}` : "",
        r.pulled.length ? `拉取 ${r.pulled.length}` : "",
        r.backedUp.length ? `备份 ${r.backedUp.length}` : "",
        r.skippedConflicts.length ? `冲突未处理 ${r.skippedConflicts.length}` : "",
        r.skippedMissing.length ? `删除未决 ${r.skippedMissing.length}` : "",
        r.unchanged ? `未变 ${r.unchanged}` : "",
      ].filter(Boolean);
      setNotice(`同步完成：${parts.join(" · ") || "两端无变化"}`);
      setCheck(null);
      onProjectApplied(targetProject.root, r.pulled);
    } catch (e) {
      setError(`同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const pushable = check ? check.localNewer.length + check.localOnly.length + check.unknown.length : 0;
  const pullable = check ? check.remoteNewer.length + check.remoteOnly.length + check.unknown.length : 0;
  const deletePending = check ? check.localMissing.length + check.remoteMissing.length : 0;

  const previewDirection = async (m: DavDirectionMode) => {
    if (!cfg || busy) return;
    setBusy(targetProject ? "preview" : "all-preview");
    setError(null);
    setNotice(null);
    try {
      if (targetProject) {
        setPreviewRoot(targetProject.root);
        setPreview(await queueManual(targetProject.root, () => davSyncDirectionPreview(cfg, targetProject.root, m)));
      } else {
        const items: AllPreviewItem[] = [];
        const errors: string[] = [];
        for (const item of projects) {
          try {
            items.push({ project: item, preview: await queueManual(item.root, () => davSyncDirectionPreview(cfg, item.root, m)) });
          } catch (e) {
            errors.push(`${item.name}：${e instanceof Error ? e.message : String(e)}`);
          }
        }
        setAllPreview({ mode: m, items, errors });
      }
    } catch (e) {
      setError(`读取同步预览失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const executeDirection = async () => {
    if (!cfg || !preview || busy) return;
    setBusy("execute");
    setError(null);
    try {
      const m = preview.mode;
      const root = previewRoot ?? project?.root;
      if (!root) throw new Error("未选择项目");
      const report = await queueManual(root, () => withSnapshot(root, () => davSyncDirection(cfg, root, m)));
      setNotice(directionSummary(report));
      setPreview(null);
      setPreviewRoot(null);
      onProjectApplied(root, report.pulled);
    } catch (e) {
      setError(`方向同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const startSync = async () => {
    if (!cfg || busy || projects.length === 0) return;
    if (mode === "merge") await runMerge();
    else await previewDirection(mode);
  };

  /** 侧栏菜单已经选定「对全部项目」和三选一方式，打开对话框后不再要求重复点一次。 */
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoMode || autoStarted.current) return;
    autoStarted.current = true;
    if (!cfg) return;
    if (autoMode === "merge") void runMerge();
    else void previewDirection(autoMode);
    // runMerge / previewDirection 读取的是本次打开时的项目列表和配置；刻意只执行一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoMode, cfg]);

  const executeAllDirections = async () => {
    if (!cfg || busy || !allPreview) return;
    const warned = allPreview.items.filter((item) => item.preview.blocked).length;
    if (
      warned > 0 &&
      !window.confirm(`有 ${warned} 个项目将删除超过 50% 的文件。删除保护已改为警告，仍要继续执行吗？`)
    ) {
      return;
    }
    setBusy("all-execute");
    setError(null);
    setNotice(null);
    let pushed = 0;
    let pulled = 0;
    let deleted = 0;
    let trashed = 0;
    const errors = [...allPreview.errors];
    for (const item of allPreview.items) {
      const p = item.preview;
      const changes = p.uploads.length + p.downloads.length + p.deleteRemote.length + p.moveToTrash.length;
      if (changes === 0) continue;
      try {
        const root = item.project.root;
        const report = await queueManual(root, () => withSnapshot(root, () => davSyncDirection(cfg, root, allPreview.mode)));
        pushed += report.pushed.length;
        pulled += report.pulled.length;
        deleted += report.deletedRemote.length;
        trashed += report.movedToTrash.length;
        onProjectApplied(item.project.root, report.pulled);
      } catch (e) {
        errors.push(`${item.project.name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const blocked = allPreview.items.filter((item) => item.preview.blocked).length;
    setNotice(`全部项目${allPreview.mode === "local" ? "本地优先" : "远端优先"}同步完成：上传 ${pushed} · 拉取 ${pulled} · 删除远端 ${deleted} · 移入回收站 ${trashed}${blocked ? ` · 删除警告 ${blocked}` : ""}`);
    if (errors.length) setError(errors.join("\n"));
    setAllPreview(null);
    setBusy(null);
  };

  const loadRemote = async () => {
    if (!cfg || busy) return;
    setBusy("remote-list");
    setError(null);
    setNotice(null);
    try {
      setRemote(await davRemoteProjects(cfg));
    } catch (e) {
      setError(`读取云端项目失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const importNames = async (names: string[]) => {
    if (!cfg || !destParent || busy || names.length === 0) return;
    setBusy("remote-import");
    setError(null);
    setNotice(null);
    const done: string[] = [];
    const errors: string[] = [];
    for (const name of names) {
      try {
        const report = await davImportRemoteProject(cfg, name, destParent);
        onProjectImported({
          root: report.root,
          name: report.name,
          type: await projectTypeOf(report.root),
          lastOpenedAt: Date.now(),
        });
        done.push(`${name}（${report.pulled.length} 个文件）`);
      } catch (e) {
        errors.push(`${name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setImported((prev) => [...prev, ...names.filter((name) => !errors.some((item) => item.startsWith(`${name}：`)))]);
    if (done.length) setNotice(`已下载到 ${destParent}：${done.join("、")}。项目已加入列表，可在「全部项目」中继续同步。`);
    if (errors.length) setError(errors.join("\n"));
    setBusy(null);
  };

  const chooseParent = async () => {
    if (busy) return;
    const picked = await pickFolder();
    if (picked) setParentChoice(picked);
  };

  const pushSettings = async () => {
    if (!cfg || busy) return;
    setBusy("settings-push");
    setError(null);
    setNotice(null);
    try {
      const receipt = await davSettingsUpload(cfg, syncableSettingsFromPrefs(prefs));
      setNotice(`OCR / LLM 设置已推送到 WebDAV（${receipt.bytes} 字节）。`);
    } catch (e) {
      setError(`设置推送失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const pullSettings = async () => {
    if (!cfg || busy) return;
    setBusy("settings-pull");
    setError(null);
    setNotice(null);
    try {
      const envelope = await davSettingsDownload(cfg);
      onSettingsPulled(applySyncableSettings(prefs, envelope.settings));
      setNotice("已从 WebDAV 拉取 OCR / LLM 设置并立即应用；WebDAV 连接信息保持不变。");
    } catch (e) {
      setError(`设置拉取失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const changeCount = preview
    ? preview.uploads.length + preview.downloads.length + preview.deleteRemote.length + preview.moveToTrash.length
    : 0;

  return (
    <div className={embedded ? "sync-embedded" : "sync-overlay"} onClick={() => { if (!embedded && !busy) onClose(); }}>
      <div
        className={embedded ? "sync-embedded-inner" : "sync-dialog"}
        role={embedded ? "region" : "dialog"}
        aria-modal={embedded ? undefined : true}
        aria-label="WebDAV 同步"
        onClick={(event) => event.stopPropagation()}
      >
        {!embedded && (
          <header className="sync-dialog-header">
            <div>
              <h2>WebDAV 同步</h2>
              <p>选择项目同步方向，或同步 OCR / LLM 设置。</p>
            </div>
            <button className="icon-button" onClick={onClose} disabled={!!busy} aria-label="关闭">×</button>
          </header>
        )}

        <div className="sync-dialog-body">
          {!cfg && (
            <div className="sync-warning">
              尚未配置 WebDAV。请先在 设置 → WebDAV 与 同步 填写地址、账号和第三方应用密码。
            </div>
          )}

          <section className="sync-section">
            <div className="sync-section-heading">
              <h3>OCR / LLM 设置</h3>
              <span>使用当前已保存设置</span>
            </div>
            <p className="sync-muted sync-settings-desc">
              同步 OCR 引擎与 PaddleOCR / SoMark 凭据、LLM 与 Embedding 模型、Google 搜索及 Zotero Web 配置。
              WebDAV 地址、账号和密码不会上传；远端设置文件包含 API Key，请只使用可信 WebDAV。
            </p>
            <div className="sync-settings-actions">
              <button className="btn-ghost border px-3 py-1.5 text-[13px]" disabled={!cfg || !!busy || !!preview} onClick={() => void pullSettings()}>
                {busy === "settings-pull" ? "正在拉取…" : "从远端拉取设置"}
              </button>
              <button className="btn-primary px-3 py-1.5 text-[13px]" disabled={!cfg || !!busy || !!preview} onClick={() => void pushSettings()}>
                {busy === "settings-push" ? "正在推送…" : "推送到远端"}
              </button>
            </div>
          </section>

          <section className="sync-section">
            <div className="sync-section-heading">
              <h3>同步</h3>
              <span>{projects.length} 个项目</span>
            </div>
            {projects.length === 0 ? (
              <p className="sync-muted">还没有项目。打开或新建项目后可在此同步。</p>
            ) : (
              <>
                <div className="sync-target-row">
                  <label className="sync-target-label" htmlFor="sync-target">项目</label>
                  <select
                    id="sync-target"
                    className="sync-target-select"
                    value={targetRoot}
                    disabled={!!busy || !!preview || !!allPreview}
                    onChange={(event) => {
                      setTargetRoot(event.target.value);
                      setPreview(null);
                      setAllPreview(null);
                      setCheck(null);
                    }}
                  >
                    <option value="">全部项目（{projects.length}）</option>
                    {projects.map((item) => (
                      <option key={item.root} value={item.root}>{item.name}</option>
                    ))}
                  </select>
                </div>
                <div className="sync-settings-actions">
                  <button
                    className="btn-primary px-4 py-1.5 text-[13px]"
                    disabled={!cfg || !!busy || !targetProject || !!preview || !!allPreview}
                    onClick={() => void runCheck()}
                    title={targetProject ? "只读检查：读取远端清单并对比基线，不改动任何文件" : "请先在上方选择一个项目"}
                  >
                    {busy === "check" ? "检查中…" : "检查更新（只读）"}
                  </button>
                  <span className="sync-muted">{targetProject ? "先检查，再决定上传或下载" : "选择单个项目后可检查"}</span>
                </div>

                {check && targetProject && (
                  <div className="sync-check">
                    <div className="sync-section-heading">
                      <h3>检查结果：{targetProject.name}</h3>
                      <span>
                        本地 {check.localFiles} · 远端 {check.remoteFiles} · 基线 {check.baselineFiles}
                        {check.hashed ? ` · 哈希比对 ${check.hashed}` : ""}
                      </span>
                    </div>
                    {check.firstSync && (
                      <div className="sync-warning">
                        首次同步：没有历史基线，无法自动判断先后。请选择初始化方向；覆盖对端前会自动备份。
                      </div>
                    )}
                    <div className="sync-preview-stats">
                      <span>本地较新 <b>{check.localNewer.length}</b></span>
                      <span>远端较新 <b>{check.remoteNewer.length}</b></span>
                      <span className={check.conflicts.length ? "is-warning" : ""}>双方都有修改 <b>{check.conflicts.length}</b></span>
                      <span>本地新增 <b>{check.localOnly.length}</b></span>
                      <span>远端新增 <b>{check.remoteOnly.length}</b></span>
                      {deletePending > 0 && <span className="is-danger">删除未决 <b>{deletePending}</b></span>}
                      <span>已一致 <b>{check.inSync}</b></span>
                      {check.unknown.length > 0 && <span className="is-warning">首次无法判断 <b>{check.unknown.length}</b></span>}
                    </div>
                    <p className="sync-muted">
                      「上传到远端」只处理本地较新/新增与首次无法判断的文件；「下载到本机」对称。双方都改过的冲突不会自动覆盖，请用「双向合并」或镜像同步处理；删除不自动传播。
                    </p>
                    <div className="sync-file-columns">
                      <FileList title="本地较新" files={check.localNewer} />
                      <FileList title="远端较新" files={check.remoteNewer} />
                      <FileList title="双方都有修改（冲突）" files={check.conflicts} tone="var(--rf-color-warning)" />
                      <FileList title="本地新增" files={check.localOnly} />
                      <FileList title="远端新增" files={check.remoteOnly} />
                      <FileList title="删除未决（不自动传播）" files={[...check.localMissing, ...check.remoteMissing]} tone="var(--rf-color-error)" />
                      <FileList title="首次无法判断" files={check.unknown} tone="var(--rf-color-warning)" />
                    </div>
                    <div className="sync-preview-actions">
                      <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={() => setCheck(null)} disabled={!!busy}>取消</button>
                      <button
                        className="btn-ghost border px-3 py-1.5 text-[13px]"
                        disabled={!!busy || pushable === 0}
                        onClick={() => void applyCheck("push")}
                        title="只上传本地较新/新增，不删除远端文件"
                      >
                        {busy === "apply-push" ? "上传中…" : `上传到远端（${pushable}）`}
                      </button>
                      <button
                        className="btn-ghost border px-3 py-1.5 text-[13px]"
                        disabled={!!busy || pullable === 0}
                        onClick={() => void applyCheck("pull")}
                        title="只下载远端较新/新增，不删除本地文件；覆盖前备份到回收站"
                      >
                        {busy === "apply-pull" ? "下载中…" : `下载到本机（${pullable}）`}
                      </button>
                      <button className="btn-primary px-4 py-1.5 text-[13px]" disabled={!!busy} onClick={() => { setCheck(null); void runMerge(); }}>
                        双向合并（保留两侧）
                      </button>
                    </div>
                  </div>
                )}

                <details className="sync-advanced">
                  <summary>高级：镜像同步（可能删除对端多余文件）</summary>
                  <div className="sync-mode-row" role="radiogroup" aria-label="同步方式">
                    {MODE_INFO.map((item) => (
                      <label key={item.mode} className={`sync-mode-option ${mode === item.mode ? "is-active" : ""}`}>
                        <input
                          type="radio"
                          name="sync-mode"
                          checked={mode === item.mode}
                          disabled={!!busy || !!preview || !!allPreview}
                          onChange={() => setMode(item.mode)}
                        />
                        <span className="sync-mode-title">{item.title}</span>
                        <span className="sync-mode-desc">{item.desc}</span>
                        {item.danger && <em>{item.danger}</em>}
                      </label>
                    ))}
                  </div>
                  <div className="sync-settings-actions">
                    <button
                      className={mode === "merge" ? "btn-primary px-4 py-1.5 text-[13px]" : "btn-ghost border px-4 py-1.5 text-[13px]"}
                      disabled={!cfg || !!busy || !!preview || !!allPreview}
                      onClick={() => void startSync()}
                    >
                      {busy === "merge" || busy === "all-merge"
                        ? "同步中…"
                        : busy === "preview" || busy === "all-preview"
                          ? "读取预览…"
                          : mode === "merge"
                            ? (targetProject ? `同步「${targetProject.name}」` : "同步全部项目")
                            : "预览变更"}
                    </button>
                  </div>
                </details>
              </>
            )}
          </section>

          <section className="sync-section">
            <div className="sync-section-heading">
              <h3>云端项目</h3>
              <span>{remote ? `${remote.length} 个云端项目 · 本地缺失 ${missing.length} 个` : "读取 WebDAV 上的项目列表"}</span>
            </div>
            <p className="sync-muted">云端有而本地没有的项目可整包下载到本地（默认落在设置中指定的「项目库」目录）并加入项目列表，之后与普通项目一样参与上面的同步。</p>
            <div className="sync-remote-dest">
              <span>下载位置</span>
              <code>{destParent ?? "先打开一个本地项目以确定下载位置"}</code>
              <button className="btn-ghost px-2 py-1 text-[12px]" disabled={!cfg || !!busy} onClick={() => void chooseParent()}>更改…</button>
            </div>
            <div className="sync-settings-actions">
              <button className="btn-ghost border px-3 py-1.5 text-[13px]" disabled={!cfg || !!busy} onClick={() => void loadRemote()}>
                {busy === "remote-list" ? "正在读取…" : remote ? "刷新云端列表" : "读取云端项目"}
              </button>
              <button
                className="btn-primary px-3 py-1.5 text-[13px]"
                disabled={!cfg || !!busy || !destParent || missing.length === 0}
                onClick={() => void importNames(missing)}
              >
                {busy === "remote-import" ? "正在下载…" : `下载缺失项目（${missing.length}）`}
              </button>
            </div>
            {remote && remote.length === 0 && <p className="sync-muted" style={{ marginTop: 10 }}>远端 ResearchFusion 目录下还没有项目。</p>}
            {remote && remote.length > 0 && (
              <div className="sync-remote-list">
                {remote.map((name) => {
                  const local = localNames.has(name) || imported.includes(name);
                  return (
                    <div className="sync-remote-row" key={name}>
                      <span className="sync-remote-name">{name}</span>
                      {local ? (
                        <span className="sync-remote-tag">本地已有</span>
                      ) : (
                        <button
                          className="btn-ghost border px-2 py-1 text-[12px]"
                          disabled={!cfg || !!busy || !destParent}
                          onClick={() => void importNames([name])}
                        >
                          下载到本地
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {preview && (
            <section className="sync-section sync-preview">
              <div className="sync-section-heading">
                <h3>确认：{preview.mode === "local" ? "以本地为准" : "以远端为准"}（{targetProject?.name ?? "当前项目"}）</h3>
                <span>本地 {preview.localFiles} · 远端 {preview.remoteFiles} · 未变 {preview.unchanged}</span>
              </div>
              <div className="sync-preview-stats">
                <span>上传 / 覆盖 <b>{preview.uploads.length}</b></span>
                <span>拉取 / 覆盖 <b>{preview.downloads.length}</b></span>
                {preview.mode === "local"
                  ? <span className="is-danger">删除远端 <b>{preview.deleteRemote.length}</b></span>
                  : <span className="is-warning">移入回收站 <b>{preview.moveToTrash.length}</b></span>}
              </div>
              {preview.blockReason && <div className="sync-warning">删除警告：{preview.blockReason} 已改为警告，确认预览后仍可执行。</div>}
              {changeCount === 0 && !preview.blocked && <p className="sync-muted">两端已经一致，无需执行。</p>}
              <div className="sync-file-columns">
                <FileList title="上传 / 覆盖" files={preview.uploads} />
                <FileList title="拉取 / 覆盖" files={preview.downloads} />
                <FileList title="删除远端" files={preview.deleteRemote} tone="var(--rf-color-error)" />
                <FileList title="移入本地回收站" files={preview.moveToTrash} tone="var(--rf-color-warning)" />
              </div>
              <div className="sync-preview-actions">
                <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={() => setPreview(null)} disabled={!!busy}>取消</button>
                <button
                  className="sync-danger-button px-4 py-1.5 text-[13px]"
                  disabled={!!busy || changeCount === 0}
                  onClick={() => void executeDirection()}
                >
                  {busy === "execute" ? "同步中…" : preview.mode === "local" ? "以本地为准执行" : "以远端为准执行"}
                </button>
              </div>
            </section>
          )}

          {allPreview && (
            <section className="sync-section sync-preview">
              <div className="sync-section-heading">
                <h3>确认：全部项目{allPreview.mode === "local" ? "以本地为准" : "以远端为准"}</h3>
                <span>{allPreview.items.length} 个已检查 · {allPreview.errors.length} 个失败</span>
              </div>
              <div className="sync-file-list" style={{ maxHeight: 180 }}>
                {allPreview.items.map((item) => {
                  const p = item.preview;
                  const changes = p.uploads.length + p.downloads.length + p.deleteRemote.length + p.moveToTrash.length;
                  return (
                    <span key={item.project.root}>
                      {item.project.name}：上传/覆盖 {p.uploads.length} · 拉取/覆盖 {p.downloads.length} · {allPreview.mode === "local" ? `删除远端 ${p.deleteRemote.length}` : `回收站 ${p.moveToTrash.length}`}{p.blocked ? " · 删除警告" : changes === 0 ? " · 已一致" : ""}
                    </span>
                  );
                })}
              </div>
              {allPreview.errors.length > 0 && <div className="sync-danger">{allPreview.errors.join("\n")}</div>}
              <div className="sync-preview-actions">
                <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={() => setAllPreview(null)} disabled={!!busy}>取消</button>
                <button className="sync-danger-button px-4 py-1.5 text-[13px]" disabled={!!busy || allPreview.items.every((item) => item.preview.uploads.length + item.preview.downloads.length + item.preview.deleteRemote.length + item.preview.moveToTrash.length === 0)} onClick={() => void executeAllDirections()}>
                  {busy === "all-execute" ? "同步中…" : allPreview.mode === "local" ? "全部以本地为准执行" : "全部以远端为准执行"}
                </button>
              </div>
            </section>
          )}


          {notice && <div className="sync-notice">{notice}</div>}
          {error && <div className="sync-danger">{error}</div>}
        </div>

        {!embedded && (
          <footer className="sync-dialog-footer">
            <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={onClose} disabled={!!busy}>关闭</button>
          </footer>
        )}
      </div>
    </div>
  );
}
