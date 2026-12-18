import { useEffect, useReducer } from "react";
import {
  auditClear,
  convertDismiss,
  getAudit,
  getConvertTasks,
  getToasts,
  requestAuditFix,
  requestConvertCancel,
  subscribeAudit,
  subscribeConvert,
  toastDismiss,
  type AuditBubble,
  type ConvertTask,
  type Toast,
} from "../lib/convertBus";

function elapsed(since: number): string {
  const s = Math.floor((Date.now() - since) / 1000);
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

/**
 * 角落气泡栈（v0.11.18 起：转换任务 / AI 质检 / 信息提示全部统一为右下角灰色磨砂气泡）：
 * 按出现先后排序——先出现的在下，新的往上堆；一个完成/消失后，上面的自动往下沉。
 * 成功任务短暂展示摘要后自动消失；失败与错误保留到用户关闭。
 * 定位：父级（App.tsx 的 <main> 编辑/阅读区）relative，此组件 absolute 贴其右下角。
 */
const bubbleStyle: React.CSSProperties = {
  borderColor: "var(--hairline)",
  background: "color-mix(in srgb, var(--panel, var(--bg)) 55%, transparent)",
  backdropFilter: "blur(18px) saturate(1.4)",
  WebkitBackdropFilter: "blur(18px) saturate(1.4)",
  color: "var(--ink)",
};

/** 确定性进度条（pct 已知）或不确定跑马灯 */
function ProgressBar({ pct }: { pct?: number }) {
  return (
    <div className="mt-1.5 h-1 overflow-hidden rounded-full" style={{ background: "var(--hairline)" }}>
      <div
        className="h-full rounded-full transition-all duration-700"
        style={
          pct != null
            ? { width: `${pct}%`, background: "var(--accent)" }
            : { width: "40%", background: "var(--accent)", animation: "rh-marquee 1.4s ease-in-out infinite alternate" }
        }
      />
    </div>
  );
}

function ToastCard({ t }: { t: Toast }) {
  return (
    <div className="pointer-events-auto rounded-lg border px-3 py-2 text-[12px] shadow-lg" style={bubbleStyle} role={t.kind === "error" ? "alert" : "status"}>
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1 break-all">
          <span className="mr-1.5" style={{ color: t.kind === "error" ? "#c0392b" : "var(--ink-secondary)" }}>
            {t.kind === "error" ? "✗" : "ℹ"}
          </span>
          {t.text}
        </span>
        <button className="btn-ghost shrink-0 rounded px-1 opacity-50" title="关闭" onClick={() => toastDismiss(t.id)}>
          ✕
        </button>
      </div>
    </div>
  );
}

function TaskCard({ t }: { t: ConvertTask }) {
  return (
    <div className="pointer-events-auto rounded-lg border px-3 py-2 text-[12px] shadow-lg" style={bubbleStyle}>
      <div className="flex items-center gap-2">
        {t.status === "running" && (
          <span
            className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2"
            style={{ borderColor: "var(--hairline)", borderTopColor: "var(--accent)" }}
          />
        )}
        {t.status === "ok" && <span className="shrink-0" style={{ color: "var(--accent)" }}>✓</span>}
        {t.status === "err" && <span className="shrink-0" style={{ color: "#c0392b" }}>✗</span>}
        <span className="min-w-0 flex-1">
          <span className="font-medium">{t.rel.split("/").pop()}</span>
          <span className="ml-1.5" style={{ color: "var(--ink-secondary)" }}>
            {t.status === "running"
              ? `${t.message}（已用时 ${elapsed(t.startedAt)}）`
              : t.detail ?? t.message}
          </span>
        </span>
        {t.status === "running" && t.cancelKind === "paddle" && t.root ? (
          <button
            className="btn-ghost shrink-0 rounded border px-1.5 py-0.5 text-[11px]"
            style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
            disabled={t.cancelling}
            title="停止本地轮询与自动重试；已提交的云端任务可能仍在服务端运行"
            onClick={() => void requestConvertCancel(t.rel)}
          >
            {t.cancelling ? "取消中…" : "取消"}
          </button>
        ) : (
          <button
            className="btn-ghost shrink-0 rounded px-1 opacity-50"
            title={t.status === "running" ? "隐藏（任务仍在后台运行）" : "关闭"}
            onClick={() => convertDismiss(t.rel)}
          >
            ✕
          </button>
        )}
      </div>
      {t.status === "running" && <ProgressBar pct={t.pct} />}
    </div>
  );
}

function AuditCard({ a }: { a: AuditBubble }) {
  const checking = a.report === null;
  const fixing = a.fixing ?? false;
  const busy = checking || fixing;
  return (
    <div className="pointer-events-auto rounded-lg border px-3 py-2 text-[12px] shadow-lg" style={bubbleStyle}>
      <div className="flex items-center gap-2">
        {busy ? (
          <span
            className="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2"
            style={{ borderColor: "var(--hairline)", borderTopColor: "var(--accent)" }}
          />
        ) : a.fixResult ? (
          <span className="shrink-0" style={{ color: a.fixResult.startsWith("修复失败") ? "#c0392b" : "var(--accent)" }}>
            {a.fixResult.startsWith("修复失败") ? "✗" : "✓"}
          </span>
        ) : (
          <span className="shrink-0" style={{ color: "var(--accent)" }}>✓</span>
        )}
        <span className="min-w-0 flex-1">
          <span className="font-medium">{a.fileName}</span>
          <span className="ml-1.5" style={{ color: "var(--ink-secondary)" }}>
            {checking
              ? a.phase === "env"
                ? "环境识别中（定理/公式/引理等裹 ::: 围栏 + 公式编号 Pandoc 标记）…"
                : "AI 质检中（对照 Markdown 与引擎原始 JSON）…"
              : fixing
                ? "正在按报告修复…"
                : "AI 质检报告"}
          </span>
        </span>
        {!busy && (
          <button
            className="btn-ghost shrink-0 rounded px-1 opacity-50"
            title="关闭"
            onClick={() => auditClear()}
          >
            ✕
          </button>
        )}
      </div>
      {checking && <ProgressBar />}
      {!checking && !fixing && a.report && (
        <>
          <pre
            className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap rounded border px-2 py-1.5 font-[inherit] leading-relaxed"
            style={{ borderColor: "var(--hairline)", background: "color-mix(in srgb, var(--bg) 60%, transparent)" }}
          >
            {a.report}
          </pre>
          {!a.fixResult && (
            <div className="mt-1.5 flex justify-end">
              <button
                className="btn-ghost rounded border px-2 py-0.5 font-medium"
                style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                onClick={() => requestAuditFix()}
              >
                按报告一键修复
              </button>
            </div>
          )}
        </>
      )}
      {!checking && !fixing && a.fixResult && (
        <pre
          className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap rounded border px-2 py-1.5 font-[inherit] leading-relaxed"
          style={{ borderColor: "var(--hairline)", background: "color-mix(in srgb, var(--bg) 60%, transparent)" }}
        >
          {a.fixResult}
        </pre>
      )}
    </div>
  );
}

export default function ConvertBanner() {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => subscribeConvert(bump), []);
  useEffect(() => subscribeAudit(bump), []);
  // 运行中任务每秒刷新一次耗时显示
  const running = getConvertTasks().some((t) => t.status === "running");
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(bump, 1000);
    return () => clearInterval(timer);
  }, [running]);

  const tasks = getConvertTasks();
  const audit = getAudit();
  const toastList = getToasts();
  if (tasks.length === 0 && !audit && toastList.length === 0) return null;

  // v0.11.18：全部气泡按出现时间混排——先出现的在下（col-reverse），新的往上堆
  type Item = { ts: number; node: React.ReactNode };
  const items: Item[] = [
    ...toastList.map((t): Item => ({ ts: t.createdAt, node: <ToastCard key={`t${t.id}`} t={t} /> })),
    ...tasks.map((t): Item => ({ ts: t.startedAt, node: <TaskCard key={t.rel} t={t} /> })),
    ...(audit ? [{ ts: audit.startedAt, node: <AuditCard key="audit" a={audit} /> }] : []),
  ].sort((x, y) => x.ts - y.ts);

  // v0.11.68：z 提到 AI 悬浮球（z-55）之上，错误气泡的 ✕ 关闭按钮不再被遮挡
  return (
    <div className="pointer-events-none absolute bottom-3 right-3 z-[60] flex w-80 flex-col-reverse gap-1.5">
      {items.map((it) => it.node)}
      <style>{`@keyframes rh-marquee { from { margin-left: 0 } to { margin-left: 60% } }`}</style>
    </div>
  );
}
