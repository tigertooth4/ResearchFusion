import { useEffect, useMemo, useState } from "react";
import {
  davSettingsDownload,
  davSettingsUpload,
  davSync,
  davSyncDirection,
  davSyncDirectionPreview,
  loadDavConfig,
  type DavDirectionMode,
  type DavDirectionPreview,
} from "../lib/bridge";
import { applySyncableSettings, syncableSettingsFromPrefs } from "../lib/settingsSync";
import type { Preferences, ProjectMeta } from "../lib/types";

interface Props {
  project: ProjectMeta | null;
  prefs: Preferences;
  onClose: () => void;
  onProjectApplied: (pulled: string[]) => void;
  onSettingsPulled: (next: Preferences) => void;
}

type Busy = "merge" | "preview" | "execute" | "settings-push" | "settings-pull" | null;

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

export default function SyncDialog({ project, prefs, onClose, onProjectApplied, onSettingsPulled }: Props) {
  const cfg = useMemo(loadDavConfig, [prefs]);
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DavDirectionPreview | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      if (preview) setPreview(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, preview, onClose]);

  const runMerge = async () => {
    if (!cfg || !project || busy) return;
    setBusy("merge");
    setError(null);
    setNotice(null);
    try {
      const report = await davSync(cfg, project.root);
      setNotice(mergeSummary(report));
      onProjectApplied(report.pulled);
    } catch (e) {
      setError(`双向合并失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const previewDirection = async (mode: DavDirectionMode) => {
    if (!cfg || !project || busy) return;
    setBusy("preview");
    setError(null);
    setNotice(null);
    try {
      setPreview(await davSyncDirectionPreview(cfg, project.root, mode));
    } catch (e) {
      setError(`读取同步预览失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const executeDirection = async () => {
    if (!cfg || !project || !preview || busy) return;
    setBusy("execute");
    setError(null);
    try {
      const mode = preview.mode;
      const report = await davSyncDirection(cfg, project.root, mode);
      setNotice(directionSummary(report));
      setPreview(null);
      onProjectApplied(report.pulled);
    } catch (e) {
      setError(`方向同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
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
    <div className="sync-overlay" onClick={() => { if (!busy) onClose(); }}>
      <div className="sync-dialog" role="dialog" aria-modal="true" aria-label="WebDAV 同步" onClick={(event) => event.stopPropagation()}>
        <header className="sync-dialog-header">
          <div>
            <h2>WebDAV 同步</h2>
            <p>选择项目同步方向，或同步 OCR / LLM 设置。</p>
          </div>
          <button className="icon-button" onClick={onClose} disabled={!!busy} aria-label="关闭">×</button>
        </header>

        <div className="sync-dialog-body">
          {!cfg && (
            <div className="sync-warning">
              尚未配置 WebDAV。请先在 设置 → Zotero / WebDAV 填写地址、账号和第三方应用密码。
            </div>
          )}

          <section className="sync-section">
            <div className="sync-section-heading">
              <h3>项目数据</h3>
              <span>{project ? project.name : "未打开项目"}</span>
            </div>
            {project ? (
              <div className="sync-direction-grid">
                {MODE_INFO.map((item) => (
                  <button
                    key={item.mode}
                    className="sync-direction-card"
                    disabled={!cfg || !!busy || !!preview}
                    onClick={() => {
                      if (item.mode === "merge") void runMerge();
                      else void previewDirection(item.mode);
                    }}
                  >
                    <strong>{item.title}</strong>
                    <span>{item.desc}</span>
                    {item.danger && <em>{item.danger}</em>}
                  </button>
                ))}
              </div>
            ) : (
              <p className="sync-muted">打开一个项目后即可与 WebDAV 同步项目目录。</p>
            )}
          </section>

          {preview && (
            <section className="sync-section sync-preview">
              <div className="sync-section-heading">
                <h3>{preview.mode === "local" ? "确认：以本地为准" : "确认：以远端为准"}</h3>
                <span>本地 {preview.localFiles} · 远端 {preview.remoteFiles} · 未变 {preview.unchanged}</span>
              </div>
              <div className="sync-preview-stats">
                <span>上传 / 覆盖 <b>{preview.uploads.length}</b></span>
                <span>拉取 / 覆盖 <b>{preview.downloads.length}</b></span>
                {preview.mode === "local"
                  ? <span className="is-danger">删除远端 <b>{preview.deleteRemote.length}</b></span>
                  : <span className="is-warning">移入回收站 <b>{preview.moveToTrash.length}</b></span>}
              </div>
              {preview.blockReason && <div className="sync-danger">{preview.blockReason}</div>}
              {changeCount === 0 && !preview.blocked && <p className="sync-muted">两端已经一致，无需执行。</p>}
              <div className="sync-file-columns">
                <FileList title="上传 / 覆盖" files={preview.uploads} />
                <FileList title="拉取 / 覆盖" files={preview.downloads} />
                <FileList title="删除远端" files={preview.deleteRemote} tone="#c43d3d" />
                <FileList title="移入本地回收站" files={preview.moveToTrash} tone="#b87317" />
              </div>
              <div className="sync-preview-actions">
                <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={() => setPreview(null)} disabled={!!busy}>取消</button>
                <button
                  className="sync-danger-button px-4 py-1.5 text-[13px]"
                  disabled={!!busy || preview.blocked || changeCount === 0}
                  onClick={() => void executeDirection()}
                >
                  {busy === "execute" ? "同步中…" : preview.mode === "local" ? "以本地为准执行" : "以远端为准执行"}
                </button>
              </div>
            </section>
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

          {notice && <div className="sync-notice">{notice}</div>}
          {error && <div className="sync-danger">{error}</div>}
        </div>

        <footer className="sync-dialog-footer">
          <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={onClose} disabled={!!busy}>关闭</button>
        </footer>
      </div>
    </div>
  );
}