import { useEffect } from "react";

/**
 * PDF 转换结果 AI 质检报告弹窗：
 * 转换完成拿到 Markdown + 引擎原始 JSON 后，LLM 对照检查乱码/公式损坏/丢页等问题。
 */
export default function AuditDialog({
  fileName,
  report,
  busy,
  onClose,
}: {
  fileName: string;
  /** null = 质检进行中 */
  report: string | null;
  busy: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onClick={onClose}
    >
      <div
        className="flex max-h-[82vh] w-[640px] flex-col rounded-xl border p-4"
        style={{ borderColor: "var(--hairline)", background: "var(--panel, var(--bg))", color: "var(--ink)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[14px] font-semibold">AI 质检报告</span>
          <span className="truncate text-[12px]" style={{ color: "var(--ink-secondary)" }}>
            {fileName}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto rounded border p-3" style={{ borderColor: "var(--hairline)" }}>
          {busy || report === null ? (
            <div className="flex items-center gap-2 text-[13px]" style={{ color: "var(--ink-secondary)" }}>
              <span
                className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2"
                style={{ borderColor: "var(--hairline)", borderTopColor: "var(--accent)" }}
              />
              正在对照 Markdown 与引擎原始 JSON 检查问题…
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed">{report}</pre>
          )}
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <button
            className="rounded border px-3 py-1 text-[12px]"
            style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
