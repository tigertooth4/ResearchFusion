// PDF 转换 / 手写识别的后台任务进度总线：
// Rust 侧长耗时操作挪到 spawn_blocking 后，通过 "rh-convert" 事件推送阶段消息，
// 前端在右下角浮层展示——不阻塞界面，转换期间可以继续读写笔记。
import { isTauri } from "./bridge";

export interface ConvertTask {
  rel: string;
  message: string;
  startedAt: number;
  status: "running" | "ok" | "err";
  /** 结束后的摘要（成功统计 / 失败原因） */
  detail?: string;
  /** v0.11.18：确定性进度百分比（0-100，Rust 阶段事件驱动）；undefined = 不确定进度（跑马灯） */
  pct?: number;
}

let tasks: ConvertTask[] = [];
const subs = new Set<() => void>();

function notify() {
  subs.forEach((f) => f());
}

export function subscribeConvert(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

export function getConvertTasks(): readonly ConvertTask[] {
  return tasks;
}

export function convertStart(rel: string, message: string, pct?: number) {
  tasks = [
    ...tasks.filter((t) => t.rel !== rel),
    { rel, message, startedAt: Date.now(), status: "running", pct },
  ];
  notify();
}

export function convertProgress(rel: string, message: string, pct?: number) {
  const t = tasks.find((x) => x.rel === rel);
  if (!t || t.status !== "running") return;
  tasks = tasks.map((x) => (x.rel === rel ? { ...x, message, pct: pct ?? x.pct } : x));
  notify();
}

export function convertFinish(rel: string, ok: boolean, detail: string) {
  tasks = tasks.map((x) =>
    x.rel === rel ? { ...x, status: ok ? "ok" : "err", detail, message: ok ? "完成" : "失败", pct: ok ? 100 : x.pct } : x,
  );
  notify();
  // v0.11.18：成功的气泡短暂展示摘要后自动消失（「完成一个消失一个」）；
  // 失败的气泡保留等用户处理。延迟到点再核一次状态，同 rel 的新任务不会被误关。
  if (ok) {
    setTimeout(() => {
      const cur = tasks.find((x) => x.rel === rel);
      if (cur && cur.status === "ok") convertDismiss(rel);
    }, 4000);
  }
}

export function convertDismiss(rel: string) {
  tasks = tasks.filter((t) => t.rel !== rel);
  notify();
}

/** App 挂载时调用一次：订阅 Rust 侧 "rh-convert" 进度事件 */
export async function startConvertListener(): Promise<void> {
  if (!isTauri) return;
  const { listen } = await import("@tauri-apps/api/event");
  await listen<{ rel: string; msg: string; pct?: number | null }>("rh-convert", (e) => {
    convertProgress(e.payload.rel, e.payload.msg, e.payload.pct ?? undefined);
  });
}

// —— PDF 转换完成通知（App 层据此编排 AI 质检） ——

export interface PdfConvertedEvent {
  root: string;
  /** 源 PDF 的 rel */
  rel: string;
  mdPath: string;
  /** 引擎原始 JSON 的 rel；引擎未产出时为 null */
  jsonRel: string | null;
}

const pdfSubs = new Set<(e: PdfConvertedEvent) => void>();

export function onPdfConverted(fn: (e: PdfConvertedEvent) => void): () => void {
  pdfSubs.add(fn);
  return () => {
    pdfSubs.delete(fn);
  };
}

export function emitPdfConverted(e: PdfConvertedEvent) {
  pdfSubs.forEach((f) => f(e));
}

// —— AI 质检气泡（v0.10.33）：转换完成后的质检进度/报告不再弹模态对话框，
// 与转换进度共用右下角气泡栈；需要用户确认时在气泡内放「一键修复」按钮 ——

export interface AuditBubble {
  root: string;
  mdPath: string;
  fileName: string;
  /** null = 质检进行中 */
  report: string | null;
  /** v0.10.75：前置阶段（环境识别 → 质检）；质检阶段为 null */
  phase?: "env" | null;
  fixing?: boolean;
  fixResult?: string | null;
  /** v0.11.18：进入时间——气泡栈按时间先后排序（先出现在下，新的往上堆） */
  startedAt: number;
}

let audit: AuditBubble | null = null;
const auditSubs = new Set<() => void>();

function notifyAudit() {
  auditSubs.forEach((f) => f());
}

export function subscribeAudit(fn: () => void): () => void {
  auditSubs.add(fn);
  return () => {
    auditSubs.delete(fn);
  };
}

export function getAudit(): AuditBubble | null {
  return audit;
}

export function auditStart(root: string, mdPath: string, fileName: string) {
  audit = { root, mdPath, fileName, report: null, startedAt: Date.now() };
  notifyAudit();
}

export function auditPatch(patch: Partial<AuditBubble>) {
  if (!audit) return;
  audit = { ...audit, ...patch };
  notifyAudit();
}

export function auditClear() {
  audit = null;
  notifyAudit();
}

type AuditFixHandler = () => void;
let auditFixHandler: AuditFixHandler | null = null;

/** App 层注入一键修复实现（气泡按钮触发）；卸载时传 null */
export function registerAuditFixHandler(fn: AuditFixHandler | null) {
  auditFixHandler = fn;
}

export function requestAuditFix() {
  auditFixHandler?.();
}

// —— 通用角落气泡（v0.11.18）：原 App.tsx 底部信息/错误长条提示并入右下角灰色气泡栈，
// 全部气泡统一外观（磨砂灰）、统一排序（按出现先后，新的在上）、统一消失规则 ——

export interface Toast {
  id: number;
  kind: "info" | "error";
  text: string;
  createdAt: number;
  /** 相同 key 的 toast 互相顶替（如 "app-info" 多次 setInfo 只留最新一条） */
  key?: string;
}

let toasts: Toast[] = [];
let toastSeq = 0;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

export function getToasts(): readonly Toast[] {
  return toasts;
}

export function toastPush(kind: "info" | "error", text: string, key?: string): number {
  // 同 key 顶替：保留原位置，更新文字并重置 info 的 5 秒自动消失计时
  if (key) {
    const cur = toasts.find((t) => t.key === key);
    if (cur) {
      const old = toastTimers.get(cur.id);
      if (old) clearTimeout(old);
      toasts = toasts.map((t) => (t.key === key ? { ...t, text, createdAt: Date.now() } : t));
      if (kind === "info") toastTimers.set(cur.id, setTimeout(() => toastDismiss(cur.id), 5000));
      notify();
      return cur.id;
    }
  }
  const id = ++toastSeq;
  toasts = [...toasts, { id, kind, text, createdAt: Date.now(), key }];
  if (kind === "info") toastTimers.set(id, setTimeout(() => toastDismiss(id), 5000));
  notify();
  return id;
}

export function toastDismiss(id: number) {
  const timer = toastTimers.get(id);
  if (timer) clearTimeout(timer);
  toastTimers.delete(id);
  const next = toasts.filter((t) => t.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    notify();
  }
}

export function toastDismissKey(key: string) {
  const cur = toasts.find((t) => t.key === key);
  if (cur) toastDismiss(cur.id);
}
