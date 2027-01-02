import { useEffect, useMemo, useState } from "react";
import {
  citationVerify,
  type CitationCandidate,
  type CitationFieldCheck,
  type CitationVerifyResult,
  type ReferenceVerification,
} from "../lib/bridge";

interface Props {
  projectName: string;
  initialReferences: string[];
  sourceLabel?: string;
  onClose: () => void;
}

const VERDICT_LABEL: Record<string, string> = {
  verified: "已核实",
  needs_review: "需人工核对",
  not_found: "无法匹配",
};

const VERDICT_CLASS: Record<string, string> = {
  verified: "rf-cv-good",
  needs_review: "rf-cv-warn",
  not_found: "rf-cv-bad",
};

const FIELD_LABEL: Record<string, string> = {
  title: "题名",
  authors: "作者",
  year: "年份",
  venue: "出处",
  volume: "卷",
  issue: "期",
  pages: "页码",
  publisher: "出版社",
  doi: "DOI",
  arxiv: "arXiv",
  pmid: "PMID",
  isbn: "ISBN",
};

const CHECK_LABEL: Record<string, string> = {
  found: "找到",
  no_match: "无匹配",
  unavailable: "不可用",
};

const FIELD_STATUS_LABEL: Record<string, string> = {
  match: "一致",
  partial: "部分一致",
  mismatch: "有差异",
  missing: "来源缺少",
};

function issueLabel(code: string): string {
  switch (code) {
    case "parse_failed":
      return "未能解析出题名或标识符";
    case "parse_uncertain":
      return "原引文解析不确定";
    case "ambiguous_candidate":
      return "只有题名相近的候选，尚不足确认";
    case "incomplete_lookup":
      return "部分来源不可用，查询未完整";
    case "missing_metadata":
      return "候选来源缺少作者或年份";
    case "identifier_only":
      return "只确认了标识符，未核对题名与作者";
    default:
      return code;
  }
}

function pct(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

function FieldChecks({ candidate }: { candidate: CitationCandidate }) {
  if (!candidate.fields.length) return null;
  return (
    <div className="rf-cv-fieldchecks">
      {candidate.fields.map((field: CitationFieldCheck) => (
        <div key={field.field} className="rf-cv-fieldcheck">
          <span className="rf-cv-fieldname">{FIELD_LABEL[field.field] ?? field.field}</span>
          <span className={`rf-cv-fieldstatus is-${field.status}`}>
            {FIELD_STATUS_LABEL[field.status] ?? field.status}
          </span>
          <span className="rf-cv-fieldvalues">
            {field.cited || "—"} <span aria-hidden>→</span> {field.found || "—"}
          </span>
          {field.note ? <span className="rf-cv-fieldnote">{field.note}</span> : null}
        </div>
      ))}
    </div>
  );
}

function CandidateCard({ candidate, index }: { candidate: CitationCandidate; index: number }) {
  return (
    <div className="rf-cv-candidate">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="rf-cv-candidate-title">{candidate.title || "（无题名）"}</div>
          <div className="rf-cv-candidate-meta">
            {[candidate.authors, candidate.year, candidate.venue].filter(Boolean).join(" · ") || "未提供书目字段"}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="rf-cv-sim">{pct(candidate.titleSimilarity)} 题名</div>
          <div className="rf-cv-source">
            {candidate.sources.length ? candidate.sources.join(" · ") : `候选 ${index + 1}`}
          </div>
        </div>
      </div>
      {(candidate.volume || candidate.issue || candidate.pages || candidate.doi || candidate.arxiv || candidate.pmid) ? (
        <div className="rf-cv-candidate-detail">
          {candidate.volume ? `卷 ${candidate.volume}` : ""}
          {candidate.issue ? ` · 期 ${candidate.issue}` : ""}
          {candidate.pages ? ` · 页 ${candidate.pages}` : ""}
          {candidate.doi ? ` · DOI ${candidate.doi}` : ""}
          {candidate.arxiv ? ` · arXiv ${candidate.arxiv}` : ""}
          {candidate.pmid ? ` · PMID ${candidate.pmid}` : ""}
        </div>
      ) : null}
      <FieldChecks candidate={candidate} />
    </div>
  );
}

function ReferenceDetail({ reference }: { reference: ReferenceVerification }) {
  const p = reference.parsed;
  const fields: [string, string][] = [
    ["题名", p.title],
    ["作者", p.authors],
    ["年份", p.year],
    ["出处", p.venue],
    ["卷 / 期", [p.volume, p.issue].filter(Boolean).join(" / ")],
    ["页码", p.pages],
    ["DOI", p.doi],
    ["arXiv", p.arxiv],
    ["PMID", p.pmid],
    ["类型", p.kind],
  ];
  return (
    <div className="rf-cv-detail">
      <div className="rf-cv-detail-head">
        <span className={`rf-cv-verdict ${VERDICT_CLASS[reference.verdict] ?? ""}`}>
          {VERDICT_LABEL[reference.verdict] ?? reference.verdict}
        </span>
        <span className="rf-cv-row">第 {reference.row} 条</span>
      </div>
      <p className="rf-cv-summary">{reference.summary}</p>
      <div className="rf-cv-raw">{reference.raw}</div>
      {reference.issues.length ? (
        <div className="rf-cv-issues">
          {reference.issues.map((code) => (
            <span key={code} className="rf-cv-issue">{issueLabel(code)}</span>
          ))}
        </div>
      ) : null}

      <h3 className="rf-cv-section">解析字段</h3>
      <div className="rf-cv-fields">
        {fields.filter(([, value]) => value).map(([label, value]) => (
          <div key={label} className="rf-cv-field-row">
            <span>{label}</span>
            <span>{value}</span>
          </div>
        ))}
      </div>

      <h3 className="rf-cv-section">候选记录（{reference.candidates.length}）</h3>
      {reference.candidates.length ? (
        <div className="rf-cv-candidates">
          {reference.candidates.map((candidate, i) => (
            <CandidateCard key={`${candidate.doi || candidate.title}-${i}`} candidate={candidate} index={i} />
          ))}
        </div>
      ) : (
        <p className="rf-cv-empty">没有返回可用的候选记录。</p>
      )}

      {reference.checks.length ? (
        <>
          <h3 className="rf-cv-section">查询轨迹</h3>
          <div className="rf-cv-checks">
            {reference.checks.map((check, i) => (
              <div key={`${check.source}-${check.via}-${i}`} className="rf-cv-check">
                <code>{check.source}</code>
                <span>{check.via}</span>
                <span className={`rf-cv-check-${check.status}`}>
                  {CHECK_LABEL[check.status] ?? check.status}
                  {check.count > 0 ? ` ${check.count}` : ""}
                </span>
                {check.note ? <span className="rf-cv-check-note">{check.note}</span> : null}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** v0.15.0：参考文献核验对话框。结果来自 Crossref / OpenAlex / arXiv / PubMed / DataCite 的真实查询。 */
export default function CitationVerifyDialog({ projectName, initialReferences, sourceLabel, onClose }: Props) {
  const [input, setInput] = useState(() => initialReferences.join("\n"));
  const [result, setResult] = useState<CitationVerifyResult | null>(null);
  const [tab, setTab] = useState<"all" | "verified" | "needs_review" | "not_found">("all");
  const [selectedRow, setSelectedRow] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const lines = useMemo(
    () => input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
    [input],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const filtered = useMemo(() => {
    if (!result) return [];
    if (tab === "all") return result.references;
    return result.references.filter((ref) => ref.verdict === tab);
  }, [result, tab]);
  const current = filtered.find((ref) => ref.row === selectedRow) ?? filtered[0] ?? null;

  const run = async () => {
    if (loading) return;
    if (!lines.length) {
      setError("没有可核验的参考文献。请粘贴每条一行的引文。");
      return;
    }
    if (lines.length > 500) {
      setError("单次最多核验 500 条参考文献，请分批处理。");
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const next = await citationVerify(lines);
      setResult(next);
      setTab("all");
      setSelectedRow(next.references[0]?.row ?? null);
    } catch (err) {
      setError(`核验失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  const copyReport = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(result, null, 2));
      setNotice("已复制 JSON 核验报告");
    } catch (err) {
      setNotice(`复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const summaryTabs: { key: "all" | "verified" | "needs_review" | "not_found"; label: string; count: number }[] = result
    ? [
        { key: "all", label: "全部", count: result.total },
        { key: "verified", label: "已核实", count: result.verified },
        { key: "needs_review", label: "需人工核对", count: result.needsReview },
        { key: "not_found", label: "无法匹配", count: result.notFound },
      ]
    : [];

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.38)" }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-label="引用核验"
        className="card flex h-[min(88vh,840px)] w-[min(1000px,96vw)] flex-col overflow-hidden"
      >
        <div className="flex items-start justify-between gap-4 border-b px-5 py-4" style={{ borderColor: "var(--hairline)" }}>
          <div>
            <h2 className="text-[18px] font-semibold tracking-tight">引用核验</h2>
            <p className="mt-1 text-xs" style={{ color: "var(--ink-secondary)" }}>
              {projectName} · {sourceLabel || "当前文档"} · 联网查 Crossref / OpenAlex / arXiv / PubMed / DataCite，不调用 LLM、不读取 Zotero 库
            </p>
          </div>
          <button className="btn-ghost px-2 py-1 text-sm" onClick={onClose} aria-label="关闭引用核验">
            关闭
          </button>
        </div>

        {!result ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="border-b px-5 py-3 text-xs" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}>
              {initialReferences.length
                ? `已从当前文档提取 ${initialReferences.length} 条参考文献；可以直接修改或补充后再核验。`
                : "没有从当前文档解析到参考文献。可以在下面粘贴每条一行的引文。"}
            </div>
            <div className="min-h-0 flex-1 p-5">
              <textarea
                aria-label="参考文献列表"
                className="rf-cv-input"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                placeholder={"每条一行，例如：\n陈晓红, 周源. 数智时代开源社区……[J]. 科研管理, 2025, 46(6): 136-145. DOI: 10.19571/j.cnki.1000-2995.2025.06.014\nLorenzoni, P., Shadrin, S., Vitolo, R. (2024). Miura-reciprocal transformations. J. Math. Phys., 46(1), 101-130. https://doi.org/10.1088/1361-6544/ad1494"}
                spellCheck={false}
              />
              <div className="mt-2 flex items-center justify-between gap-3 text-xs" style={{ color: "var(--ink-secondary)" }}>
                <span>{lines.length} 条（单次最多 500 条）</span>
                <span>三态：已核实 / 需人工核对 / 无法匹配。已核实不代表绝对无误，请人工复核。</span>
              </div>
              {error ? <p className="rf-cv-error mt-3">{error}</p> : null}
            </div>
            <div className="flex items-center justify-end gap-2 border-t px-5 py-3" style={{ borderColor: "var(--hairline)" }}>
              <button className="btn-ghost px-3 py-1.5 text-sm" onClick={onClose}>取消</button>
              <button className="btn-primary px-3 py-1.5 text-sm" disabled={loading || !lines.length} onClick={() => void run()}>
                {loading ? "核验中…" : `开始核验（${lines.length}）`}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="border-b px-5 py-2.5" style={{ borderColor: "var(--hairline)" }}>
              <div className="flex flex-wrap items-center gap-2">
                {summaryTabs.map((item) => (
                  <button
                    key={item.key}
                    className={`rf-cv-tab ${tab === item.key ? "is-active" : ""}`}
                    onClick={() => { setTab(item.key); setSelectedRow(null); }}
                  >
                    {item.label} <b>{item.count}</b>
                  </button>
                ))}
                <span className="ml-auto flex items-center gap-2">
                  {notice ? <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>{notice}</span> : null}
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void copyReport()}>复制 JSON 报告</button>
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={() => { setResult(null); setNotice(null); setSelectedRow(null); }}>修改引文</button>
                  <button className="btn-ghost px-2 py-1 text-xs" disabled={loading} onClick={() => void run()}>
                    {loading ? "核验中…" : "重新核验"}
                  </button>
                </span>
              </div>
              {error ? <p className="rf-cv-error mt-2">{error}</p> : null}
            </div>
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(240px,0.72fr)_1.45fr]">
              <div className="min-h-0 overflow-y-auto border-r" style={{ borderColor: "var(--hairline)" }}>
                {filtered.length === 0 ? (
                  <p className="rf-cv-empty px-4 py-6">该分类下没有条目。</p>
                ) : (
                  filtered.map((ref) => (
                    <button
                      key={ref.row}
                      className={`rf-cv-listrow ${current?.row === ref.row ? "is-active" : ""}`}
                      onClick={() => setSelectedRow(ref.row)}
                    >
                      <span className={`rf-cv-dot ${VERDICT_CLASS[ref.verdict] ?? ""}`} aria-hidden />
                      <span className="rf-cv-listrow-no">{ref.row}</span>
                      <span className="rf-cv-listrow-text">{ref.raw}</span>
                    </button>
                  ))
                )}
              </div>
              <div className="min-h-0 overflow-y-auto">
                {current ? <ReferenceDetail reference={current} /> : <p className="rf-cv-empty px-5 py-8">没有选中的条目。</p>}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
