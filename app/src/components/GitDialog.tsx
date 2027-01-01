import { useCallback, useEffect, useMemo, useState } from "react";
import {
  gitLog,
  gitLogFile,
  gitRestoreFile,
  gitShowFile,
  gitShowNames,
  projRead,
  projWrite,
} from "../lib/bridge";
import { diffLines } from "../lib/lineDiff";
import type { GitCommit, ProjectMeta } from "../lib/types";

interface Props {
  project: ProjectMeta;
  /** v0.14.0：来自文档菜单时只显示该文档（含改名）的历史。 */
  initialRel?: string;
  onRestored: (rel: string) => void;
  onInfo: (msg: string) => void;
  onError: (msg: string) => void;
  onClose: () => void;
}

interface HistoryView {
  rev: string;
  rel: string;
  text: string;
  current: string;
}

/** git 快照历史：查看每次快照的文件清单、浏览历史版本内容、单文件恢复（可撤销）。 */
export default function GitDialog({ project, initialRel, onRestored, onInfo, onError, onClose }: Props) {
  const [scope, setScope] = useState<"file" | "all">(initialRel ? "file" : "all");
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [files, setFiles] = useState<Record<string, string[]>>({});
  const [view, setView] = useState<HistoryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [showDiff, setShowDiff] = useState(true);
  const [undo, setUndo] = useState<{ rel: string; text: string } | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setView(null);
    const request = scope === "file" && initialRel ? gitLogFile(project.root, initialRel, 100) : gitLog(project.root);
    request
      .then((list) => {
        if (alive) setCommits(list);
      })
      .catch((e) => {
        if (alive) onError(`读取快照历史失败：${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [project.root, scope, initialRel, onError]);

  const expand = useCallback(
    async (rev: string) => {
      if (files[rev]) return;
      try {
        const names = await gitShowNames(project.root, rev);
        setFiles((f) => ({ ...f, [rev]: names }));
      } catch (e) {
        onError(`读取文件清单失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [files, project.root, onError],
  );

  const showFile = useCallback(
    async (rev: string, rel: string) => {
      try {
        let path = rel;
        // 文件历史用 --follow 时，较早的提交可能还是重命名前的旧路径。
        if (scope === "file") {
          const names = files[rev] ?? (await gitShowNames(project.root, rev));
          setFiles((f) => ({ ...f, [rev]: names }));
          path = names.includes(rel)
            ? rel
            : names.find((name) => name.endsWith(`/${rel.split("/").pop()}`)) ??
              names.find((name) => name.endsWith(".md")) ??
              names[0] ??
              rel;
        }
        const text = await gitShowFile(project.root, rev, path);
        const current = await projRead(project.root, rel).catch(() => "");
        setView({ rev, rel: path, text, current });
      } catch (e) {
        onError(`读取历史版本失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [files, project.root, scope, onError],
  );

  const restore = useCallback(
    async (rev: string, rel: string) => {
      if (!window.confirm(`把「${rel}」恢复到该快照版本？当前内容将被覆盖（可撤销）。`)) return;
      setRestoring(true);
      try {
        const previous = await projRead(project.root, rel).catch(() => null);
        await gitRestoreFile(project.root, rev, rel);
        if (previous !== null) setUndo({ rel, text: previous });
        onInfo(`已恢复 ${rel} 到快照 ${rev}（可点「撤销恢复」）`);
        onRestored(rel);
        setView(null);
      } catch (e) {
        onError(`恢复失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setRestoring(false);
      }
    },
    [project.root, onInfo, onError, onRestored],
  );

  const undoRestore = useCallback(async () => {
    if (!undo) return;
    try {
      await projWrite(project.root, undo.rel, undo.text);
      onInfo(`已撤销恢复：${undo.rel}`);
      onRestored(undo.rel);
      setUndo(null);
    } catch (e) {
      onError(`撤销恢复失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [undo, project.root, onInfo, onError, onRestored]);

  const ops = useMemo(() => (view ? diffLines(view.current, view.text) : []), [view]);
  const changes = ops.filter((op) => op.type !== "same").length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
    >
      <div className="card flex max-h-[85vh] w-[680px] flex-col" role="dialog" aria-label="快照历史">
        <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: "var(--hairline)" }}>
          <h2 className="text-[15px] font-semibold">
            快照历史 · {project.name}
            {scope === "file" && initialRel ? <span className="ml-2 text-xs font-normal opacity-55">{initialRel}</span> : null}
          </h2>
          <div className="flex items-center gap-1">
            {undo && (
              <button className="btn-ghost px-2 py-0.5 text-xs" disabled={restoring} onClick={() => void undoRestore()}>
                撤销恢复
              </button>
            )}
            {scope === "file" && initialRel && (
              <button
                className="btn-ghost px-2 py-0.5 text-xs"
                onClick={() => {
                  setScope("all");
                  setUndo(null);
                }}
              >
                查看全部快照
              </button>
            )}
            <button className="btn-ghost px-2 py-0.5 text-sm" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-[260px_1fr]">
          {/* 左：提交列表 */}
          <div className="min-h-0 overflow-y-auto border-r py-1" style={{ borderColor: "var(--hairline)" }}>
            {loading && <p className="px-3 py-2 text-xs" style={{ color: "var(--ink-secondary)" }}>读取中…</p>}
            {!loading && commits.length === 0 && (
              <p className="px-3 py-2 text-xs" style={{ color: "var(--ink-secondary)" }}>
                {scope === "file" ? "该文档还没有快照" : "还没有快照"}
              </p>
            )}
            {commits.map((c) => (
              <div key={c.hash} className="px-2">
                <button
                  className="btn-ghost block w-full rounded-md px-2 py-1.5 text-left"
                  onClick={() => (scope === "file" && initialRel ? void showFile(c.hash, initialRel) : void expand(c.hash))}
                >
                  <div className="text-[12px]" style={{ color: "var(--ink)" }}>
                    <span className="font-mono" style={{ color: "var(--accent)" }}>{c.hash}</span>{" "}
                    {c.message}
                  </div>
                  <div className="text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                    {c.time.slice(0, 19).replace("T", " ")}
                  </div>
                </button>
                {scope === "all" && files[c.hash] && (
                  <div className="mb-1 ml-3 border-l pl-2" style={{ borderColor: "var(--hairline)" }}>
                    {files[c.hash].map((rel) => (
                      <div key={rel} className="flex items-center gap-1 py-0.5">
                        <button
                          className="btn-ghost min-w-0 flex-1 truncate px-1 text-left text-[11px]"
                          style={{ color: "var(--ink-secondary)" }}
                          title={rel}
                          onClick={() => void showFile(c.hash, rel)}
                        >
                          {rel}
                        </button>
                        <button
                          className="btn-ghost shrink-0 px-1 text-[11px]"
                          style={{ color: "var(--accent)" }}
                          onClick={() => void restore(c.hash, rel)}
                        >
                          恢复
                        </button>
                      </div>
                    ))}
                    {files[c.hash].length === 0 && (
                      <p className="px-1 py-0.5 text-[10px]" style={{ color: "var(--ink-secondary)" }}>（空提交）</p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 右：历史内容 / 当前对比 */}
          <div className="flex min-h-0 flex-col">
            <div className="flex items-center justify-between border-b px-3 py-2" style={{ borderColor: "var(--hairline)" }}>
              <span className="truncate text-[12px]" style={{ color: "var(--ink-secondary)" }}>
                {view
                  ? showDiff
                    ? `${view.rel} @ ${view.rev} · 与当前相比 ${changes} 行差异`
                    : `${view.rel} @ ${view.rev} · 历史原文`
                  : "点左侧文件名查看历史内容"}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {view && (
                  <>
                    <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={() => setShowDiff((v) => !v)}>
                      {showDiff ? "历史原文" : "与当前对比"}
                    </button>
                    <button
                      className="btn-primary px-3 py-1 text-xs"
                      disabled={restoring}
                      onClick={() => void restore(view.rev, view.rel)}
                    >
                      恢复此版本
                    </button>
                  </>
                )}
              </div>
            </div>
            {view && showDiff ? (
              <div className="min-h-0 flex-1 overflow-auto py-2 font-mono text-[11px] leading-5">
                {ops.map((op, i) => (
                  <div
                    key={i}
                    className={`whitespace-pre-wrap px-3 ${op.type === "add" ? "rf-history-added" : op.type === "del" ? "rf-history-deleted" : ""}`}
                    style={{
                      background: op.type === "add" ? "color-mix(in srgb, #2e8b57 15%, transparent)" : op.type === "del" ? "color-mix(in srgb, #b3473f 13%, transparent)" : undefined,
                      color: "var(--ink)",
                    }}
                  >
                    <span className="mr-2 inline-block w-3 select-none opacity-50">
                      {op.type === "add" ? "+" : op.type === "del" ? "−" : " "}
                    </span>
                    {op.line}
                  </div>
                ))}
                {ops.length === 0 && <p className="px-3 text-xs opacity-50">内容一致</p>}
              </div>
            ) : (
              <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-[11px] leading-5" style={{ color: "var(--ink)" }}>
                {view?.text ?? ""}
              </pre>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
