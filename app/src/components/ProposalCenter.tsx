import { useCallback, useEffect, useMemo, useState } from "react";
import { decideProposal, listProposals, type Proposal } from "../lib/bridge";

/** v0.13.0（PaperRead 借鉴 Phase 1）：AI 提案箱。
 *  AI 永不直接改文件；这里审阅 before/after，接受时由 Rust 端做 base_hash 冲突校验、备份与原子上写。 */
export default function ProposalCenter({
  root,
  onClose,
  onChanged,
}: {
  root: string;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [items, setItems] = useState<Proposal[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<"pending" | "all">("pending");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listProposals(root);
      list.sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
      setItems(list);
      setSelectedId((cur) => {
        if (cur && list.some((p) => p.id === cur)) return cur;
        const first = list.find((p) => p.status === "pending" || p.status === "conflict") ?? list[0];
        return first?.id ?? null;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [root]);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = useMemo(
    () =>
      filter === "all"
        ? items
        : items.filter((p) => p.status === "pending" || p.status === "conflict"),
    [items, filter],
  );
  const selected = items.find((p) => p.id === selectedId) ?? null;

  const decide = async (accept: boolean) => {
    if (!selected || busy) return;
    setBusy(accept ? "accept" : "reject");
    setError(null);
    setNotice(null);
    try {
      const next = await decideProposal(root, selected.id, accept);
      setItems((xs) => xs.map((p) => (p.id === next.id ? next : p)));
      if (next.status === "conflict") {
        setError("目标文件在审阅期间被改动，已标为冲突；未覆盖任何内容，请重新生成或处理最新差异。");
      } else {
        setNotice(accept ? "已接受并原子写回目标文件。" : "已拒绝，目标文件未改动。");
      }
      onChanged?.();
      // 让状态栏计数、笔记抽屉等其它视图立刻重新读取本机提案。
      window.dispatchEvent(new Event("rf:proposals-changed"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const diffLinesList = useMemo(() => (selected?.diff ?? "").split("\n"), [selected]);

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="card flex max-h-[88vh] w-[min(1150px,96vw)] flex-col overflow-hidden">
        <div
          className="flex items-center justify-between border-b px-4 py-2.5"
          style={{ borderColor: "var(--hairline)" }}
        >
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold">AI 提案箱</span>
            <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              接受前不会改动任何文件
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={() => void load()}>
              刷新
            </button>
            <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={onClose} aria-label="关闭 AI 提案箱">
              关闭
            </button>
          </div>
        </div>
        {(error || notice) && (
          <div
            className="border-b px-4 py-1.5 text-[11px]"
            style={{
              borderColor: "var(--hairline)",
              color: error ? "#b45309" : "#2f6f4f",
            }}
          >
            {error ?? notice}
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-[290px] shrink-0 flex-col border-r" style={{ borderColor: "var(--hairline)" }}>
            <div className="flex gap-1 px-3 py-2">
              {(
                [
                  ["pending", "待处理"],
                  ["all", "全部"],
                ] as const
              ).map(([f, label]) => (
                <button
                  key={f}
                  className="rounded px-2 py-0.5 text-[11px]"
                  style={
                    filter === f
                      ? { background: "var(--accent)", color: "#fff" }
                      : { color: "var(--ink-secondary)" }
                  }
                  onClick={() => setFilter(f)}
                >
                  {label}
                </button>
              ))}
              <span className="ml-auto text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                {visible.length} 个
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              {loading && <div className="px-2 py-4 text-[11px]">正在读取提案…</div>}
              {!loading && visible.length === 0 && (
                <div className="px-2 py-4 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                  没有待处理提案。AI 自动链接/改写的结果会先出现在这里等待审阅。
                </div>
              )}
              {visible.map((p) => (
                <button
                  key={p.id}
                  className="mb-1 w-full rounded border px-2 py-1.5 text-left"
                  style={{
                    borderColor: p.id === selectedId ? "var(--accent)" : "var(--hairline)",
                    background: p.id === selectedId ? "var(--panel-2, rgba(0,0,0,0.04))" : "transparent",
                  }}
                  onClick={() => {
                    setSelectedId(p.id);
                    setError(null);
                    setNotice(null);
                  }}
                >
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <span
                      className="rounded px-1 text-[10px]"
                      style={{
                        color:
                          p.status === "pending"
                            ? "#9a6700"
                            : p.status === "conflict"
                              ? "#c2410c"
                              : p.status === "accepted"
                                ? "#2f6f4f"
                                : "var(--ink-secondary)",
                        background: "rgba(127,127,127,0.12)",
                      }}
                    >
                      {p.status}
                    </span>
                    <span>{p.kind}</span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                    {p.target_rel || "(project)"}
                  </div>
                </button>
              ))}
            </div>
          </aside>
          <section className="min-w-0 flex-1 overflow-y-auto p-3">
            {!selected ? (
              <div className="text-[12px]" style={{ color: "var(--ink-secondary)" }}>
                选择左侧一个提案查看差异。
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  <span className="font-semibold" style={{ color: "var(--ink)" }}>
                    {selected.kind}
                  </span>
                  <span>{selected.target_rel}</span>
                  <span>· {new Date((selected.created ?? 0) * 1000).toLocaleString()}</span>
                  {selected.model && <span>· 模型 {selected.model}</span>}
                  <span>· {selected.sources?.length ?? 0} 条来源</span>
                </div>
                {(selected.sources?.length ?? 0) > 0 && (
                  <div className="mt-2">
                    <div className="mb-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                      证据来源（{selected.sources.length}）· 点击跳转
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {selected.sources.map((src, i) => (
                        <button
                          key={i}
                          type="button"
                          className="max-w-[300px] rounded-md border px-2 py-1 text-left text-[11px] transition-colors hover:bg-[var(--bg-secondary)]"
                          style={{ borderColor: "var(--hairline)" }}
                          title={src.quote || src.source_rel}
                          onClick={() => {
                            if (src.kind === "run") {
                              const id = src.block_id || src.source_rel.split("/").pop()?.replace(/\.json$/, "") || "";
                              if (id) window.dispatchEvent(new CustomEvent("rf-open-run", { detail: { runId: id } }));
                              return;
                            }
                            if (src.source_rel) {
                              window.dispatchEvent(new CustomEvent("rf-open-source", { detail: { rel: src.source_rel, anchor: src.block_id || "" } }));
                            }
                          }}
                        >
                          <span className="font-medium">
                            [{i + 1}] {src.kind === "run" ? "运行" : src.kind || "来源"}
                          </span>{" "}
                          <span className="font-mono text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                            {src.kind === "run" ? src.block_id || src.source_rel : `${src.source_rel}${src.block_id ? `#${src.block_id}` : ""}`}
                          </span>
                          {src.quote && (
                            <span className="mt-0.5 block max-w-[280px] truncate text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                              {src.quote}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <pre
                  className="diff-pane mt-2 max-h-[52vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border p-2 text-[11px] leading-relaxed"
                  style={{ borderColor: "var(--hairline)" }}
                >
                  {diffLinesList.map((line, i) => (
                    <div
                      key={i}
                      style={{
                        color: line.startsWith("+")
                          ? "#2da44e"
                          : line.startsWith("-")
                            ? "#d1242f"
                            : undefined,
                      }}
                    >
                      {line || " "}
                    </div>
                  ))}
                </pre>
                {selected.latest_diff && (
                  <details className="mt-2 text-[11px]">
                    <summary className="cursor-pointer">目标已变动时的最新差异</summary>
                    <pre className="mt-1 whitespace-pre-wrap break-words">{selected.latest_diff}</pre>
                  </details>
                )}
                <div className="mt-3 flex items-center gap-2">
                  {(selected.status === "pending" || selected.status === "conflict") && (
                    <>
                      <button
                        className="btn-primary px-3 py-1 text-[12px]"
                        disabled={!!busy}
                        onClick={() => void decide(true)}
                      >
                        {busy === "accept" ? "正在校验并写回…" : "接受并写回"}
                      </button>
                      <button
                        className="btn-ghost border px-3 py-1 text-[12px]"
                        style={{ borderColor: "var(--hairline)" }}
                        disabled={!!busy}
                        onClick={() => void decide(false)}
                      >
                        拒绝
                      </button>
                    </>
                  )}
                  <span className="text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                    接受时会再次校验目标文件 hash；不一致会标为 conflict 并保留最新差异。
                  </span>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
