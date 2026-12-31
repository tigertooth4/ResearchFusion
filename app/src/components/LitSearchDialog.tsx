import { useState } from "react";
import { litSearch, openExternalUrl, type LitHit } from "../lib/bridge";

const SOURCE_LABEL: Record<string, string> = {
  openalex: "OpenAlex",
  pubmed: "PubMed",
  arxiv: "arXiv",
};

function citeText(h: LitHit): string {
  const parts = [h.authors, h.title, h.venue, h.year].filter(Boolean);
  let s = parts.join(". ");
  if (h.doi) s += `. DOI: ${h.doi}`;
  if (h.url) s += ` ${h.url}`;
  return s;
}

/** v0.13.52：文献在线检索弹窗（arXiv 为主，另查 OpenAlex / PubMed，合并去重）。 */
export default function LitSearchDialog({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<LitHit[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async () => {
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    setErrors([]);
    setNotice(null);
    try {
      const r = await litSearch(q, 10);
      setHits(r.hits);
      setErrors(r.errors ?? []);
    } catch (e) {
      setHits([]);
      setErrors([e instanceof Error ? e.message : String(e)]);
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

  const askAi = (h: LitHit) => {
    const prompt = [
      `请解读这篇文献并说明它与本项目课题的关系：`,
      `标题：${h.title}`,
      h.authors ? `作者：${h.authors}` : "",
      h.venue || h.year ? `出处：${[h.venue, h.year].filter(Boolean).join(" ")}` : "",
      h.doi ? `DOI：${h.doi}` : "",
      h.url ? `链接：${h.url}` : "",
      h.abstractText ? `摘要：${h.abstractText}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    window.dispatchEvent(new CustomEvent("rf-ask-ai", { detail: { prompt } }));
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="card flex max-h-[86vh] w-[min(860px,96vw)] flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: "var(--hairline)" }}>
          <span className="text-[13px] font-semibold">在线检索文献</span>
          <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
            arXiv 为主，另查 OpenAlex / PubMed 公开接口
          </span>
          <span className="flex-1" />
          <button className="btn-ghost px-2 py-0.5 text-[11px]" onClick={onClose} aria-label="关闭在线检索">
            关闭
          </button>
        </div>
        <div className="flex items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: "var(--hairline)" }}>
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void run();
              if (e.key === "Escape") onClose();
            }}
            placeholder="输入关键词 / 问题（如：Schouten bracket quantization）"
            className="min-w-0 flex-1 rounded-md border bg-transparent px-2.5 py-1.5 text-[12px] outline-none"
            style={{ borderColor: "var(--hairline)" }}
          />
          <button
            className="btn-primary px-3 py-1.5 text-[12px]"
            disabled={busy || !query.trim()}
            onClick={() => void run()}
          >
            {busy ? "检索中…" : "检索"}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3 text-[12px]">
          {notice && (
            <div className="mb-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              {notice}
            </div>
          )}
          {errors.length > 0 && (
            <div className="mb-2 rounded-md border px-2 py-1.5 text-[11px]" style={{ borderColor: "var(--hairline)", color: "#b45309" }}>
              {errors.join("；")}
            </div>
          )}
          {hits === null ? (
            <div className="py-10 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>
              输入关键词开始检索；结果可复制引用或发给 AI 助理解读。
            </div>
          ) : hits.length === 0 ? (
            <div className="py-10 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>
              没有找到结果。
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {hits.map((h, i) => (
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
                  </div>
                  <div className="text-[13px] font-medium leading-snug">{h.title}</div>
                  {h.authors && (
                    <div className="mt-0.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                      {h.authors}
                    </div>
                  )}
                  {h.abstractText && (
                    <div className="mt-1 line-clamp-3 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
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
                      onClick={() => askAi(h)}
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
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
