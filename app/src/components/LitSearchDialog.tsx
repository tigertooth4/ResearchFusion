import { useEffect, useMemo, useState } from "react";
import {
  litSearchSmart,
  loadLlmConfig,
  openExternalUrl,
  type LitHit,
  type LitSearchBudget,
  type SmartLitSearchResult,
} from "../lib/bridge";

const SOURCE_LABEL: Record<string, string> = {
  openalex: "OpenAlex",
  pubmed: "PubMed",
  arxiv: "arXiv",
};

const BUDGETS: { key: LitSearchBudget; label: string; hint: string }[] = [
  { key: "fast", label: "快速", hint: "2 轮查询 · 每源 6 条" },
  { key: "balanced", label: "均衡", hint: "3 轮查询 · 每源 10 条" },
  { key: "deep", label: "深度", hint: "4 轮查询 · 每源 12 条" },
];

const ACTION_LABEL: Record<string, string> = {
  initial: "初始",
  broaden: "扩检",
  narrow: "聚焦",
};

function citeText(h: LitHit): string {
  const parts = [h.authors, h.title, h.venue, h.year].filter(Boolean);
  let s = parts.join(". ");
  if (h.doi) s += `. DOI: ${h.doi}`;
  if (h.url) s += ` ${h.url}`;
  return s;
}

function scoreLabel(score: number): string {
  return score >= 7 ? "较相关" : score >= 5 ? "可用背景" : "建议复核";
}

/** v0.16.0：问题驱动多轮文献检索（查询计划 → 跨源去重 → 融合评分与理由）。 */
export default function LitSearchDialog({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [budget, setBudget] = useState<LitSearchBudget>("balanced");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SmartLitSearchResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "strong" | "review">("all");
  const llmCfg = useMemo(() => loadLlmConfig(), []);
  const [llmEnabled, setLlmEnabled] = useState(Boolean(llmCfg));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const run = async () => {
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    setNotice(null);
    setFilter("all");
    try {
      const r = await litSearchSmart(q, 10, budget, llmEnabled && llmCfg ? llmCfg : null);
      setResult(r);
    } catch (e) {
      setResult({
        hits: [],
        steps: [],
        errors: [e instanceof Error ? e.message : String(e)],
        notes: [],
        sources: [],
        budget,
        usedLlm: false,
        candidateCount: 0,
      });
    } finally {
      setBusy(false);
    }
  };

  const copy = async (h: LitHit) => {
    try {
      await navigator.clipboard.writeText(citeText(h));
      setNotice("已复制引用");
    } catch {
      setNotice("复制失败");
    }
  };

  const askAi = (h: LitHit, score: number, reasons: string[]) => {
    const prompt = [
      `请解读这篇文献并说明它与本项目课题的关系：`,
      `标题：${h.title}`,
      h.authors ? `作者：${h.authors}` : "",
      h.venue || h.year ? `出处：${[h.venue, h.year].filter(Boolean).join(" ")}` : "",
      h.doi ? `DOI：${h.doi}` : "",
      h.url ? `链接：${h.url}` : "",
      `检索相关性评分（0-10）：${score.toFixed(1)}`,
      reasons.length ? `评分依据：${reasons.join("；")}` : "",
      h.abstractText ? `摘要：${h.abstractText}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    window.dispatchEvent(new CustomEvent("rf-ask-ai", { detail: { prompt } }));
    onClose();
  };

  const hits = result?.hits ?? [];
  const visibleHits =
    filter === "all"
      ? hits
      : hits.filter((h) => (filter === "strong" ? h.score >= 7 : h.score < 7));

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="card flex max-h-[88vh] w-[min(980px,96vw)] flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: "var(--hairline)" }}>
          <span className="text-[13px] font-semibold">问题驱动文献检索</span>
          <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
            查询规划 → 多轮扩检 → 跨源融合评分与理由
          </span>
          <span className="flex-1" />
          <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={onClose} aria-label="关闭文献检索">
            关闭
          </button>
        </div>

        <div className="border-b px-4 py-2.5" style={{ borderColor: "var(--hairline)" }}>
          <textarea
            autoFocus
            value={query}
            rows={2}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void run();
              }
            }}
            placeholder="输入你的研究问题（如：How do higher-order Schouten brackets control integrability of Hamiltonian operators?）"
            className="mb-2 block w-full resize-none rounded-md border bg-transparent px-2.5 py-1.5 text-[12px] outline-none"
            style={{ borderColor: "var(--hairline)" }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              检索预算
              <select
                value={budget}
                onChange={(e) => setBudget(e.target.value as LitSearchBudget)}
                className="rounded border bg-transparent px-1.5 py-0.5 text-[11px]"
                style={{ borderColor: "var(--hairline)" }}
                aria-label="检索预算"
              >
                {BUDGETS.map((b) => (
                  <option key={b.key} value={b.key}>
                    {b.label}（{b.hint}）
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              <input
                type="checkbox"
                checked={llmEnabled}
                disabled={!llmCfg || busy}
                onChange={(e) => setLlmEnabled(e.target.checked)}
              />
              LLM 规划与评分理由
            </label>
            {!llmCfg && (
              <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                未配置 LLM，使用本地融合评分
              </span>
            )}
            <span className="flex-1" />
            <button
              className="btn-primary px-3 py-1.5 text-[12px]"
              disabled={busy || !query.trim()}
              onClick={() => void run()}
            >
              {busy ? "多轮检索中…" : "开始检索"}
            </button>
          </div>
          <div className="mt-1.5 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
            评分是相关性判断而非质量认证；引用数只作影响力参考。Enter 检索，Shift+Enter 换行。
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3 text-[12px]">
          {notice && (
            <div className="mb-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              {notice}
            </div>
          )}
          {result && result.errors.length > 0 && (
            <div className="mb-2 rounded-md border px-2 py-1.5 text-[11px]" style={{ borderColor: "var(--hairline)", color: "#b45309" }}>
              {result.errors.join("；")}
            </div>
          )}
          {result === null ? (
            <div className="py-10 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>
              输入研究问题后开始检索。系统会拆解核心概念、尝试多轮查询并合并跨源结果。
            </div>
          ) : hits.length === 0 ? (
            <div className="py-10 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>
              没有找到结果。可以重试更短、更具体的英文关键词。
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                <span>候选 {result.candidateCount} 篇</span>
                <span>·</span>
                <span>{result.steps.length} 轮查询</span>
                <span>·</span>
                <span>{result.usedLlm ? "LLM + 本地融合" : "本地融合评分"}</span>
                <span>·</span>
                <span>预算 {BUDGETS.find((b) => b.key === result.budget)?.label ?? result.budget}</span>
              </div>

              <details className="rounded-md border" style={{ borderColor: "var(--hairline)" }}>
                <summary className="cursor-pointer px-2 py-1.5 text-[11px] font-medium">
                  检索路径（{result.steps.length} 轮查询）
                </summary>
                <div className="flex flex-col gap-1.5 border-t px-2 py-2" style={{ borderColor: "var(--hairline)" }}>
                  {result.steps.map((s) => (
                    <div key={`${s.iteration}-${s.query}`} className="text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: "var(--bg-secondary)", color: "var(--ink-secondary)" }}>
                          第 {s.iteration} 轮 · {ACTION_LABEL[s.action] ?? s.action}
                        </span>
                        <span className="font-mono">{s.query}</span>
                        <span style={{ color: "var(--ink-secondary)" }}>
                          {s.resultCount} 条 → 新增 {s.added} → 候选 {s.total}
                        </span>
                      </div>
                      {s.purpose && (
                        <div className="mt-0.5 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                          {s.purpose}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </details>

              {result.notes.length > 0 && (
                <details className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  <summary className="cursor-pointer">评分与检索说明</summary>
                  <div className="mt-1 flex flex-col gap-1">
                    {result.notes.map((n, i) => (
                      <div key={i}>· {n}</div>
                    ))}
                  </div>
                </details>
              )}

              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {([
                  ["all", `全部 ${hits.length}`],
                  ["strong", `较相关 ${hits.filter((h) => h.score >= 7).length}`],
                  ["review", `待复核 ${hits.filter((h) => h.score < 7).length}`],
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    className="btn-ghost border px-2 py-0.5 text-[11px]"
                    style={{
                      borderColor: "var(--hairline)",
                      background: filter === k ? "var(--bg-secondary)" : "transparent",
                      fontWeight: filter === k ? 600 : 400,
                    }}
                    onClick={() => setFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {visibleHits.length === 0 ? (
                <div className="py-4 text-center text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  当前筛选下没有结果。
                </div>
              ) : (
                visibleHits.map((h, i) => (
                  <div key={`${h.source}-${h.id}-${i}`} className="rounded-lg border p-2.5" style={{ borderColor: "var(--hairline)" }}>
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                      <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: "var(--bg-secondary)", color: "var(--ink-secondary)" }}>
                        {SOURCE_LABEL[h.source] ?? h.source}
                      </span>
                      {h.year && (
                        <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                          {h.year}
                        </span>
                      )}
                      {h.venue && (
                        <span className="truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                          {h.venue}
                        </span>
                      )}
                      {typeof h.citedBy === "number" && (
                        <span className="text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                          被引 {h.citedBy}
                        </span>
                      )}
                      <span className="flex-1" />
                      <span
                        className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                        style={{
                          background: "var(--bg-secondary)",
                          color: "var(--accent)",
                        }}
                        title="0-10 绝对相关性评分"
                      >
                        相关性 {h.score.toFixed(1)}/10 · {scoreLabel(h.score)}
                      </span>
                    </div>
                    <div className="text-[13px] font-medium leading-snug">{h.title}</div>
                    {h.authors && (
                      <div className="mt-0.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                        {h.authors}
                      </div>
                    )}
                    {h.reasons.length > 0 && (
                      <div className="mt-1.5 rounded-md px-2 py-1" style={{ background: "var(--bg-secondary)" }}>
                        <div className="mb-0.5 text-[10px] font-medium" style={{ color: "var(--ink-secondary)" }}>
                          评分依据
                        </div>
                        {h.reasons.map((r, j) => (
                          <div key={j} className="text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                            · {r}
                          </div>
                        ))}
                      </div>
                    )}
                    {h.abstractText && (
                      <div className="mt-1 line-clamp-2 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                        {h.abstractText}
                      </div>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {h.url && (
                        <button
                          className="btn-ghost border px-2 py-0.5 text-[11px]"
                          style={{ borderColor: "var(--hairline)" }}
                          onClick={() => void openExternalUrl(h.url).catch(() => {})}
                        >
                          打开链接
                        </button>
                      )}
                      <button
                        className="btn-ghost border px-2 py-0.5 text-[11px]"
                        style={{ borderColor: "var(--hairline)" }}
                        onClick={() => void copy(h)}
                      >
                        复制引用
                      </button>
                      <button
                        className="btn-ghost border px-2 py-0.5 text-[11px]"
                        style={{ borderColor: "var(--hairline)" }}
                        onClick={() => askAi(h, h.score, h.reasons)}
                      >
                        问 AI 解读
                      </button>
                      {h.doi && (
                        <span className="font-mono text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                          DOI {h.doi}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
