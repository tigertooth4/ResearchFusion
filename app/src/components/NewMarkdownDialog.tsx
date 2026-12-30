import { useState } from "react";
import { createBundle } from "../lib/bridge";
import type { ProjectMeta } from "../lib/types";

interface Props {
  projects: ProjectMeta[];
  initialRoot: string;
  onClose: () => void;
  onCreated: (root: string, rel: string) => void;
  onMutate: () => void;
}

const NOTE_TYPES = [
  { id: "computation", label: "计算", description: "计算、推导、验证" },
  { id: "notes", label: "笔记", description: "概念、阅读与主题笔记" },
  { id: "ideas", label: "想法", description: "灵感、速记、待办" },
  { id: "writing", label: "写作", description: "论文、草稿、写作" },
  { id: "literature", label: "文献", description: "文献条目与阅读记录" },
] as const;

function cleanName(raw: string): string {
  return raw
    .replace(/\.(md|markdown)$/i, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export default function NewMarkdownDialog({ projects, initialRoot, onClose, onCreated, onMutate }: Props) {
  const [root, setRoot] = useState(initialRoot);
  const [dir, setDir] = useState<(typeof NOTE_TYPES)[number]["id"]>("notes");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clean = cleanName(name);
  const projectName = projects.find((project) => project.root === root)?.name
    ?? root.replace(/\\/g, "/").split("/").filter(Boolean).pop()
    ?? "";

  const submit = async () => {
    if (busy) return;
    if (!clean) {
      setError("请先填写 Markdown 名称。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const rel = await createBundle(root, dir, clean, "");
      onMutate();
      onCreated(root, rel);
      onClose();
    } catch (e) {
      setError(`新建 Markdown 失败：${e instanceof Error ? e.message : String(e)}`);
      setBusy(false);
    }
  };

  return (
    <div
      className="quick-note-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="quick-note-dialog new-markdown-dialog" role="dialog" aria-modal="true" aria-labelledby="new-markdown-title">
        <header className="quick-note-head">
          <select
            className="quick-note-project"
            aria-label="新 Markdown 所属项目"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            disabled={busy}
          >
            {projects.map((project) => (
              <option key={project.root} value={project.root}>{project.name}</option>
            ))}
          </select>
          <h2 id="new-markdown-title">新建 Markdown</h2>
          <button type="button" className="icon-button quick-note-close" onClick={onClose} disabled={busy} aria-label="关闭新建 Markdown" title="关闭">
            <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
              <path d="m5 5 10 10M15 5 5 15" />
            </svg>
          </button>
        </header>

        <div className="quick-note-body new-markdown-body">
          <label className="new-markdown-field">
            <span>名称</span>
            <input
              className="native-field new-markdown-name"
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：关于……的思考"
              disabled={busy}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submit();
              }}
            />
          </label>

          <div className="new-markdown-types" role="radiogroup" aria-label="Markdown 类型">
            {NOTE_TYPES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={dir === item.id}
                className={`new-markdown-type${dir === item.id ? " is-active" : ""}`}
                onClick={() => setDir(item.id)}
                disabled={busy}
              >
                <strong>{item.label}</strong>
                <span>{item.description}</span>
                <code>{item.id}/</code>
              </button>
            ))}
          </div>

          <p className="new-markdown-path">
            将新建 <code>{projectName}/{dir}/{clean || "名称"}.md/{clean || "名称"}.md</code> 的 bundle
          </p>
          {error && <p className="quick-note-error" role="alert">{error}</p>}
        </div>

        <footer className="quick-note-footer">
          <button type="button" className="btn-ghost quick-note-cancel" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn-primary quick-note-save" onClick={() => void submit()} disabled={busy || !clean}>
            {busy ? "正在新建…" : "新建 Markdown"}
          </button>
        </footer>
      </div>
    </div>
  );
}
