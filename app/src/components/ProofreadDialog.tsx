import { useMemo, useState } from "react";
import { diffLines } from "../lib/lineDiff";

/** AI 校对照确认：左原识别稿、右 AI 修正稿（可再编辑），可切 git 风格差异视图，确认后覆盖写入笔记 */
export default function ProofreadDialog({
  original,
  corrected,
  fileName,
  onConfirm,
  onClose,
}: {
  original: string;
  corrected: string;
  fileName: string;
  onConfirm: (finalText: string) => void;
  onClose: () => void;
}) {
  // 修正稿可再编辑（模型偶发小错，落笔前总能改）
  const [text, setText] = useState(corrected);
  const [showOriginal, setShowOriginal] = useState(true);
  // v0.11.15：git 风格差异视图——绿色新增 / 红色删减，改动集中处一眼可见
  const [mode, setMode] = useState<"split" | "diff">("split");
  const ops = useMemo(() => (mode === "diff" ? diffLines(original, text) : []), [mode, original, text]);
  const addN = useMemo(() => ops.filter((o) => o.type === "add").length, [ops]);
  const delN = useMemo(() => ops.filter((o) => o.type === "del").length, [ops]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="card flex max-h-[86vh] w-[min(1080px,94vw)] flex-col overflow-hidden">
        <div
          className="flex items-center justify-between border-b px-4 py-2.5"
          style={{ borderColor: "var(--hairline)" }}
        >
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold">AI 校对照确认</span>
            <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              {fileName} · 右栏可再编辑，确认后覆盖写入笔记
            </span>
          </div>
          <div className="flex items-center gap-3">
            <div className="flex overflow-hidden rounded border" style={{ borderColor: "var(--hairline)" }}>
              {(
                [
                  ["split", "分栏对照"],
                  ["diff", "差异 git"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  className="px-2 py-0.5 text-[11px]"
                  style={
                    mode === m
                      ? { background: "var(--accent)", color: "#fff" }
                      : { color: "var(--ink-secondary)" }
                  }
                  onClick={() => setMode(m)}
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === "split" && (
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                <input type="checkbox" checked={showOriginal} onChange={(e) => setShowOriginal(e.target.checked)} />
                显示原稿
              </label>
            )}
          </div>
        </div>
        {mode === "diff" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border" style={{ borderColor: "var(--hairline)" }}>
              <div
                className="flex items-center gap-3 border-b px-3 py-1 text-[11px]"
                style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
              >
                <span>
                  差异（<span style={{ color: "#2da44e" }}>+{addN}</span>{" "}
                  <span style={{ color: "#f85149" }}>−{delN}</span>）
                </span>
                <span>相对原识别稿 · 返回「分栏对照」可继续编辑</span>
              </div>
              <div className="diff-pane min-h-0 flex-1 overflow-y-auto py-2">
                {ops.map((op, i) => (
                  <div key={i} className={`diff-line diff-${op.type}`}>
                    <span className="diff-sign">{op.type === "add" ? "+" : op.type === "del" ? "−" : " "}</span>
                    {op.line || " "}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
        <div className="flex min-h-0 flex-1 gap-2 overflow-hidden p-3">
          {showOriginal && (
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border" style={{ borderColor: "var(--hairline)" }}>
              <div className="border-b px-3 py-1 text-[11px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}>
                原识别稿（{original.length} 字）
              </div>
              <pre className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap px-3 py-2 text-[12px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                {original}
              </pre>
            </div>
          )}
          <div className={`flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border ${showOriginal ? "" : "flex-1"}`} style={{ borderColor: "var(--accent)" }}>
            <div className="border-b px-3 py-1 text-[11px]" style={{ borderColor: "var(--hairline)", color: "var(--accent)" }}>
              AI 修正稿（{text.length} 字）
            </div>
            <textarea
              className="min-h-0 flex-1 resize-none bg-transparent px-3 py-2 text-[12px] leading-relaxed outline-none"
              style={{ color: "var(--ink)", fontFamily: "var(--editor-font)" }}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
            />
          </div>
        </div>
        )}
        <div
          className="flex items-center justify-end gap-2 border-t px-4 py-2.5"
          style={{ borderColor: "var(--hairline)" }}
        >
          <button className="btn-ghost rounded border px-3 py-1 text-[13px]" style={{ borderColor: "var(--hairline)" }} onClick={onClose}>
            取消
          </button>
          <button className="btn-primary rounded px-3 py-1 text-[13px]" onClick={() => onConfirm(text)}>
            覆盖写入
          </button>
        </div>
      </div>
    </div>
  );
}
