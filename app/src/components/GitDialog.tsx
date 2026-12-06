import { useCallback, useEffect, useState } from "react";
import { gitLog, gitRestoreFile, gitShowFile, gitShowNames } from "../lib/bridge";
import type { GitCommit, ProjectMeta } from "../lib/types";

interface Props {
  project: ProjectMeta;
  onRestored: (rel: string) => void;
  onInfo: (msg: string) => void;
  onError: (msg: string) => void;
  onClose: () => void;
}

/** git 快照历史：查看每次快照的文件清单、浏览历史版本内容、单文件恢复 */
export default function GitDialog({ project, onRestored, onInfo, onError, onClose }: Props) {
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [files, setFiles] = useState<Record<string, string[]>>({});
  const [view, setView] = useState<{ rev: string; rel: string; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    gitLog(project.root)
      .then(setCommits)
      .catch((e) => onError(`读取快照历史失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => setLoading(false));
  }, [project.root, onError]);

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
        const text = await gitShowFile(project.root, rev, rel);
        setView({ rev, rel, text });
      } catch (e) {
        onError(`读取历史版本失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [project.root, onError],
  );

  const restore = useCallback(
    async (rev: string, rel: string) => {
      if (!window.confirm(`把「${rel}」恢复到该快照版本？当前内容将被覆盖（可先查看历史内容确认）。`)) return;
      try {
        await gitRestoreFile(project.root, rev, rel);
        onInfo(`已恢复 ${rel} 到快照 ${rev}`);
        onRestored(rel);
        setView(null);
      } catch (e) {
        onError(`恢复失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [project.root, onInfo, onError, onRestored],
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
    >
      <div className="card flex max-h-[85vh] w-[680px] flex-col" role="dialog" aria-label="快照历史">
        <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: "var(--hairline)" }}>
          <h2 className="text-[15px] font-semibold">快照历史 · {project.name}</h2>
          <button className="btn-ghost px-2 py-0.5 text-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-[260px_1fr]">
          {/* 左：提交列表 */}
          <div className="min-h-0 overflow-y-auto border-r py-1" style={{ borderColor: "var(--hairline)" }}>
            {loading && <p className="px-3 py-2 text-xs" style={{ color: "var(--ink-secondary)" }}>读取中…</p>}
            {!loading && commits.length === 0 && (
              <p className="px-3 py-2 text-xs" style={{ color: "var(--ink-secondary)" }}>还没有快照</p>
            )}
            {commits.map((c) => (
              <div key={c.hash} className="px-2">
                <button
                  className="btn-ghost block w-full rounded-md px-2 py-1.5 text-left"
                  onClick={() => void expand(c.hash)}
                >
                  <div className="text-[12px]" style={{ color: "var(--ink)" }}>
                    <span className="font-mono" style={{ color: "var(--accent)" }}>{c.hash}</span>{" "}
                    {c.message}
                  </div>
                  <div className="text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                    {c.time.slice(0, 19).replace("T", " ")}
                  </div>
                </button>
                {files[c.hash] && (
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

          {/* 右：历史内容预览 */}
          <div className="flex min-h-0 flex-col">
            <div className="flex items-center justify-between border-b px-3 py-2" style={{ borderColor: "var(--hairline)" }}>
              <span className="truncate text-[12px]" style={{ color: "var(--ink-secondary)" }}>
                {view ? `${view.rel} @ ${view.rev}` : "点左侧文件名查看历史内容"}
              </span>
              {view && (
                <button
                  className="btn-primary shrink-0 px-3 py-1 text-xs"
                  onClick={() => void restore(view.rev, view.rel)}
                >
                  恢复此版本
                </button>
              )}
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-[11px] leading-5" style={{ color: "var(--ink)" }}>
              {view?.text ?? ""}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
