import { useEffect, useState } from "react";
import { cancelJob, clearJobs, isTauri, listJobs, type JobSnapshot } from "../lib/bridge";

/** v0.13.0（PaperRead 借鉴 Phase 1）：统一任务注册表胶囊。
 *  真源在 Rust jobs.rs；这里只订阅 job_list 快照，可取消，失败显示原因。 */
export default function TaskCapsule({ root }: { root: string | null }) {
  const [jobs, setJobs] = useState<JobSnapshot[]>([]);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!root || !isTauri) {
      setJobs([]);
      return;
    }
    let dead = false;
    const pull = () => {
      listJobs(root)
        .then((j) => {
          if (!dead) setJobs(j);
        })
        .catch(() => {});
    };
    pull();
    const t = setInterval(pull, 1500);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [root, tick]);

  if (!jobs.length) return null;
  const running = jobs.filter((j) => j.state === "running");
  const queued = jobs.filter((j) => j.state === "queued");
  const active = running.length + queued.length;
  const failed = jobs.filter((j) => j.state === "failed");
  const label = active
    ? `${active} 个任务进行中`
    : failed.length
      ? `${failed.length} 个任务失败`
      : "任务记录";
  const latest = jobs.slice(0, 20);
  const stateLabel: Record<string, string> = {
    running: "运行中",
    queued: "排队中",
    done: "完成",
    failed: "失败",
    cancelled: "已取消",
  };

  const doCancel = async (id: string) => {
    if (!root) return;
    await cancelJob(root, id).catch(() => {});
    setTick((n) => n + 1);
  };
  const doClear = async () => {
    if (!root) return;
    await clearJobs(root).catch(() => {});
    setTick((n) => n + 1);
  };

  return (
    <div className="relative">
      <button
        className="flex items-center gap-1 rounded-full px-2 text-[10px]"
        style={{
          background: active ? "rgba(37,99,235,0.12)" : failed.length ? "rgba(220,38,38,0.12)" : "transparent",
          color: active ? "#1d4ed8" : failed.length ? "#b91c1c" : "var(--ink-secondary)",
        }}
        title="任务中心：统一查看任务状态、失败原因，可取消排队中或运行中任务"
        onClick={() => setOpen((v) => !v)}
      >
        <span className={active ? "inline-block animate-spin" : "inline-block"}>⟳</span>
        {label}
      </button>
      {open && (
        <div
          className="absolute bottom-7 right-0 z-50 max-h-96 w-[420px] overflow-auto rounded-lg border p-2 text-[11px] shadow-lg"
          style={{ background: "var(--panel, #fff)", borderColor: "var(--hairline)", color: "var(--ink)" }}
        >
          <div className="mb-1 flex items-center justify-between">
            <strong>任务中心</strong>
            <div className="flex items-center gap-1">
              <button
                className="rounded border px-1.5 py-0.5 text-[10px]"
                style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
                title="清除已完成/失败/取消的任务记录（不影响正在运行的任务）"
                onClick={() => void doClear()}
              >
                清除记录
              </button>
              <button className="px-1" title="关闭" onClick={() => setOpen(false)}>
                ×
              </button>
            </div>
          </div>
          {latest.map((j) => (
            <div
              key={j.id}
              className="mb-1 rounded border p-1.5"
              style={{ borderColor: "var(--hairline)" }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">
                  {j.kind} · {j.scope}
                </span>
                <span
                  style={{
                    color:
                      j.state === "failed"
                        ? "#b91c1c"
                        : j.state === "done"
                          ? "#047857"
                          : j.state === "cancelled"
                            ? "var(--ink-secondary)"
                            : "#1d4ed8",
                  }}
                >
                  {stateLabel[j.state] ?? j.state}
                </span>
              </div>
              <div className="mt-0.5" style={{ color: "var(--ink-secondary)" }}>
                {j.message || j.phase}
                {j.total > 0 ? `（${j.done}/${j.total}）` : ""}
              </div>
              {j.errorReason && (
                <div className="mt-0.5" style={{ color: "#b91c1c" }}>
                  原因：{j.errorReason}
                </div>
              )}
              {(j.state === "running" || j.state === "queued") && (
                <button
                  className="mt-1 rounded border px-1.5 py-0.5 text-[10px]"
                  style={{ borderColor: "var(--hairline)", color: "var(--accent)" }}
                  onClick={() => void doCancel(j.id)}
                >
                  取消任务
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
