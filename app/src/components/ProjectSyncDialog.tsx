import { useEffect, useMemo, useState } from "react";
import {
  davSync,
  davSyncDirection,
  davSyncDirectionPreview,
  loadDavConfig,
  type DavDirectionPreview,
} from "../lib/bridge";
import {
  manualSyncModeTitle,
  projectSyncChanges,
  queueManualSync,
  withSyncSnapshot,
  type ManualSyncMode,
} from "../lib/manualSync";
import type { ProjectMeta } from "../lib/types";

interface Props {
  projects: ProjectMeta[];
  initialRoot: string;
  onClose: () => void;
  onProjectApplied: (root: string, pulled: string[]) => void;
}

const MODES: { mode: ManualSyncMode; title: string; desc: string; danger?: string }[] = [
  { mode: "merge", title: "双向合并", desc: "两端的新增与修改都保留；删除不传播。" },
  { mode: "local", title: "以本地为准", desc: "上传本地并删除远端多余文件。", danger: "会删除远端文件" },
  { mode: "remote", title: "以远端为准", desc: "拉取远端并把本地多余文件移入回收站。", danger: "会覆盖本地文件" },
];

/** 悬浮工具栏「同步」的项目专用小弹窗：先选项目，再选三种方式之一。 */
export default function ProjectSyncDialog({ projects, initialRoot, onClose, onProjectApplied }: Props) {
  const [root, setRoot] = useState(initialRoot || projects[0]?.root || "");
  const [mode, setMode] = useState<ManualSyncMode>("merge");
  const [busy, setBusy] = useState<ManualSyncMode | "preview" | "execute" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = useMemo(() => projects.find((p) => p.root === root) ?? null, [projects, root]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const executePreview = async (preview: DavDirectionPreview, cfg: NonNullable<ReturnType<typeof loadDavConfig>>, rootValue: string, m: Exclude<ManualSyncMode, "merge">) => {
    if (projectSyncChanges(preview) === 0 && !preview.blocked) {
      setNotice("两端已经一致，无需执行。");
      return;
    }
    if (preview.blockReason) {
      const ok = window.confirm(`删除警告：${preview.blockReason}。仍要执行以${m === "local" ? "本地" : "远端"}为准的同步吗？`);
      if (!ok) {
        setNotice("已取消，未改动文件。");
        return;
      }
    }
    setBusy("execute");
    const r = await queueManualSync(rootValue, () => withSyncSnapshot(rootValue, () => davSyncDirection(cfg, rootValue, m)));
    setNotice(`以${m === "local" ? "本地" : "远端"}为准同步完成：上传 ${r.pushed.length} · 拉取 ${r.pulled.length} · 删除远端 ${r.deletedRemote.length} · 移入回收站 ${r.movedToTrash.length}`);
    onProjectApplied(rootValue, r.pulled);
  };

  const start = async () => {
    if (busy || !project) return;
    setError(null);
    setNotice(null);
    const rootValue = project.root;
    const cfg = loadDavConfig();
    if (!cfg) {
      setError("未配置 WebDAV：请先在 设置 → WebDAV 与 同步 填写地址、账号与密码");
      return;
    }
    const m = mode;
    try {
      if (m === "merge") {
        setBusy("merge");
        const report = await queueManualSync(rootValue, () => withSyncSnapshot(rootValue, () => davSync(cfg, rootValue)));
        setNotice(`同步完成：上传 ${report.pushed.length} · 拉取 ${report.pulled.length} · 冲突 ${report.conflicts.length} · 未变 ${report.unchanged}`);
        onProjectApplied(rootValue, report.pulled);
      } else {
        setBusy("preview");
        const preview = await queueManualSync(rootValue, () => davSyncDirectionPreview(cfg, rootValue, m));
        await executePreview(preview, cfg, rootValue, m);
      }
    } catch (e) {
      setError(`同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="sync-overlay" onClick={() => { if (!busy) onClose(); }}>
      <div className="sync-dialog project-sync-dialog" role="dialog" aria-modal="true" aria-label="项目同步" onClick={(e) => e.stopPropagation()}>
        <header className="sync-dialog-header">
          <div>
            <h2>项目同步</h2>
            <p>选择项目和同步方式，立即开始 WebDAV 同步。</p>
          </div>
          <button className="icon-button" onClick={onClose} disabled={!!busy} aria-label="关闭项目同步">×</button>
        </header>
        <div className="project-sync-body">
          <div className="sync-target-row">
            <label className="sync-target-label" htmlFor="project-sync-target">项目</label>
            <select id="project-sync-target" className="sync-target-select" value={root} disabled={!!busy} onChange={(e) => { setRoot(e.target.value); setNotice(null); setError(null); }}>
              {projects.map((item) => <option key={item.root} value={item.root}>{item.name}</option>)}
            </select>
          </div>
          <div className="sync-mode-row" role="radiogroup" aria-label="项目同步方式">
            {MODES.map((item) => (
              <label key={item.mode} className={`sync-mode-option ${mode === item.mode ? "is-active" : ""}`}>
                <input type="radio" name="project-sync-mode" checked={mode === item.mode} disabled={!!busy} onChange={() => setMode(item.mode)} />
                <span className="sync-mode-title">{item.title}</span>
                <span className="sync-mode-desc">{item.desc}</span>
                {item.danger && <em>{item.danger}</em>}
              </label>
            ))}
          </div>
          {notice && <div className="sync-notice">{notice}</div>}
          {error && <div className="sync-danger">{error}</div>}
        </div>
        <footer className="sync-dialog-footer project-sync-footer">
          <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={onClose} disabled={!!busy}>关闭</button>
          <button className="btn-primary px-4 py-1.5 text-[13px]" onClick={() => void start()} disabled={!!busy || !project}>
            {busy ? "同步中…" : `开始同步（${manualSyncModeTitle(mode)}）`}
          </button>
        </footer>
      </div>
    </div>
  );
}
