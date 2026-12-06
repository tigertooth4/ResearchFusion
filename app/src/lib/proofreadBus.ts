// OCR 完成事件总线：图像查看器 / 目录树右键 两处入口与 App 层（AI 校对编排 + 对照确认弹窗）解耦
export interface OcrDoneEvent {
  root: string;
  /** 被识别的图像（也是发给 LLM 对照的原稿） */
  imageRel: string;
  /** 识别结果写入的笔记 */
  noteRel: string;
  engine: string; // "paddleocr" | "mineru" | "minicpm" | "oxr"
  /** 仅 paddleocr：OCR 出的 Markdown 正文（页注释拼接） */
  ocrMd?: string;
  /** 仅 paddleocr：OCR 原始 JSON 的项目相对路径 */
  jsonRel?: string;
  /** v0.11.29：扫描版页图（.scan-pages/，AI 校对的页图来源；空数组=回退原照路径） */
  scanPages?: string[];
}

type Listener = (e: OcrDoneEvent) => void;
const subs = new Set<Listener>();

export function onOcrDone(fn: Listener): () => void {
  subs.add(fn);
  return () => subs.delete(fn);
}

export function emitOcrDone(e: OcrDoneEvent): void {
  subs.forEach((f) => f(e));
}

// —— v0.11.12：校对「识别围栏」介入通知 ——
// Rust 侧 llm_proofread_work 首次输出未过校验、发起提取重试前推送 rh-proofread 事件，
// 前端据此在信息浮窗里提示用户「围栏介入」，而不是干等到最后报错。

export interface ProofreadEvent {
  rel: string;
  phase: "retry";
  msg: string;
}

type ProofreadListener = (e: ProofreadEvent) => void;
const proofreadSubs = new Set<ProofreadListener>();

export function onProofreadEvent(fn: ProofreadListener): () => void {
  proofreadSubs.add(fn);
  return () => proofreadSubs.delete(fn);
}

/** App 挂载时调用一次：订阅 Rust 侧 "rh-proofread" 事件 */
export async function startProofreadListener(): Promise<void> {
  const { isTauri } = await import("./bridge");
  if (!isTauri) return;
  const { listen } = await import("@tauri-apps/api/event");
  await listen<ProofreadEvent>("rh-proofread", (e) => {
    proofreadSubs.forEach((f) => f(e.payload));
  });
}
