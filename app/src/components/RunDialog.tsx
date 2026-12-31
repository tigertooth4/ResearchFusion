import { useEffect, useState } from "react";
import { mediaDataUrl, runsGet, type RunRecord } from "../lib/bridge";

const STATE_LABEL: Record<string, string> = {
  running: "运行中",
  done: "成功",
  error: "失败",
  cancelled: "已取消",
};

const IMG_RE = /\.(png|jpe?g|gif|webp|svg)$/i;
const VIDEO_RE = /\.(mp4|webm)$/i;

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

/** v0.13.52：运行账本详情弹窗（.researchfusion/runs/<id>.json）。 */
export default function RunDialog({
  root,
  runId,
  onClose,
}: {
  root: string;
  runId: string;
  onClose: () => void;
}) {
  const [rec, setRec] = useState<RunRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [media, setMedia] = useState<Record<string, string>>({});

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let dead = false;
    setRec(null);
    setError(null);
    setMedia({});
    runsGet(root, runId)
      .then((r) => {
        if (dead) return;
        if (!r) setError(`未找到运行记录：${runId}`);
        else setRec(r);
      })
      .catch((e) => {
        if (!dead) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      dead = true;
    };
  }, [root, runId]);

  useEffect(() => {
    if (!rec) return;
    let dead = false;
    for (const rel of rec.artifacts ?? []) {
      if (!IMG_RE.test(rel) && !VIDEO_RE.test(rel)) continue;
      void mediaDataUrl(root, rel)
        .then((url) => {
          if (!dead && url) setMedia((m) => ({ ...m, [rel]: url }));
        })
        .catch(() => {});
    }
    return () => {
      dead = true;
    };
  }, [rec, root]);

  const openSource = () => {
    if (!rec?.rel) return;
    window.dispatchEvent(new CustomEvent("rf-open-source", { detail: { rel: rec.rel, anchor: "" } }));
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="card flex max-h-[82vh] w-[min(720px,96vw)] flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: "var(--hairline)" }}>
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[13px] font-semibold">运行记录</span>
            <span className="truncate font-mono text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              {runId}
            </span>
          </div>
          <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={onClose} aria-label="关闭运行记录">
            关闭
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-[12px]">
          {error ? (
            <div style={{ color: "#b45309" }}>{error}</div>
          ) : !rec ? (
            <div style={{ color: "var(--ink-secondary)" }}>读取运行记录…</div>
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: "var(--bg-secondary)", color: "var(--ink-secondary)" }}>
                  {rec.kind}
                </span>
                <span className="text-[13px] font-medium">{rec.title}</span>
                <span
                  className="rounded px-1.5 py-0.5 text-[10px]"
                  style={{
                    background: "color-mix(in srgb, var(--accent) 10%, transparent)",
                    color: rec.state === "error" ? "#b45309" : "var(--ink)",
                  }}
                >
                  {STATE_LABEL[rec.state] ?? rec.state}
                </span>
              </div>
              <dl className="mb-3 grid grid-cols-[96px_1fr] gap-x-3 gap-y-1 text-[11px]">
                <dt style={{ color: "var(--ink-secondary)" }}>开始时间</dt>
                <dd>{fmtTime(rec.created)}</dd>
                {rec.durationMs != null && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>耗时</dt>
                    <dd>{rec.durationMs >= 1000 ? `${(rec.durationMs / 1000).toFixed(2)} s` : `${rec.durationMs} ms`}</dd>
                  </>
                )}
                {rec.rel && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>来源文档</dt>
                    <dd className="flex items-center gap-2">
                      <span className="truncate">{rec.rel}</span>
                      <button className="btn-ghost px-1.5 py-0 text-[11px]" onClick={openSource}>
                        打开
                      </button>
                    </dd>
                  </>
                )}
                {rec.lang && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>内核 / 语言</dt>
                    <dd>{rec.lang}</dd>
                  </>
                )}
                {rec.codeHash && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>输入哈希</dt>
                    <dd className="font-mono">{rec.codeHash}</dd>
                  </>
                )}
                {rec.model && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>模型</dt>
                    <dd>{rec.model}</dd>
                  </>
                )}
                {rec.artifactDir && (
                  <>
                    <dt style={{ color: "var(--ink-secondary)" }}>产物目录</dt>
                    <dd className="font-mono break-all">{rec.artifactDir}</dd>
                  </>
                )}
              </dl>
              {rec.summary && (
                <div className="mb-3">
                  <div className="mb-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                    输出摘要
                  </div>
                  <pre
                    className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-md border p-2 font-mono text-[11px] leading-relaxed"
                    style={{ borderColor: "var(--hairline)" }}
                  >
                    {rec.summary}
                  </pre>
                </div>
              )}
              {(rec.artifacts ?? []).length > 0 && (
                <div>
                  <div className="mb-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                    产物（{rec.artifacts.length}）
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {rec.artifacts.map((rel) => (
                      <div key={rel} className="max-w-full rounded-md border p-1.5" style={{ borderColor: "var(--hairline)" }}>
                        {media[rel] && IMG_RE.test(rel) ? (
                          <img src={media[rel]} alt={rel.split("/").pop() ?? rel} className="max-h-[180px] max-w-[260px] rounded" />
                        ) : media[rel] && VIDEO_RE.test(rel) ? (
                          <video src={media[rel]} controls className="max-h-[180px] max-w-[260px] rounded" />
                        ) : null}
                        <div className="mt-1 max-w-[260px] truncate font-mono text-[10px]" title={rel} style={{ color: "var(--ink-secondary)" }}>
                          {rel}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
