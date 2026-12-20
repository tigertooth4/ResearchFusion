// AI 问答气泡的离线 Markdown/KaTeX 渲染入口（v0.6.6）。
// 与正文阅读器共用 app/src/lib/markdownRender.ts 同一条渲染管线（公式、围栏、环境标签一致），
// 但去掉了分页/目录/交叉引用浮层：气泡是宽度固定、高度自适应的小页面，
// 渲染完成后通过 rfChatHeight 把内容高度回报给原生层，由 SwiftUI 调整 web 视图高度。
import { normalizeEscapedLatex, renderMdHtml } from "../../app/src/lib/markdownRender";

interface ChatRenderPayload {
  source: string;
  dark: boolean;
  /** true = 用户气泡（强调底色上使用纯白文字）；false = AI 气泡（常规前景色） */
  onAccent: boolean;
}

declare global {
  interface Window {
    renderChatMarkdown(payload: ChatRenderPayload): { ok: boolean; error?: string };
  }
}

/** mobileBridge.ts 已声明 Window.webkit（rfImage/rfCite/rfPDF），这里只补 rfChatHeight，
 *  用局部别名避免全局接口合并冲突。 */
type ChatWindow = Window & {
  webkit?: {
    messageHandlers?: {
      rfChatHeight?: { postMessage(height: number): void };
    };
  };
};

let heightObserver: ResizeObserver | null = null;

function reportHeight() {
  const host = document.getElementById("chat-content");
  if (!host) return;
  const height = Math.ceil(host.getBoundingClientRect().height);
  (window as ChatWindow).webkit?.messageHandlers?.rfChatHeight?.postMessage(height);
}

window.renderChatMarkdown = (payload) => {
  try {
    document.body.dataset.theme = payload.dark ? "dark" : "light";
    document.body.classList.toggle("on-accent", payload.onAccent);
    const host = document.getElementById("chat-content");
    if (!host) return { ok: false, error: "chat-content 容器缺失" };
    host.innerHTML = renderMdHtml(normalizeEscapedLatex(payload.source));
    if (!heightObserver) {
      heightObserver = new ResizeObserver(reportHeight);
      heightObserver.observe(host);
    }
    // KaTeX 字体异步加载完成后行高可能微调，两次回报保证最终高度准确。
    reportHeight();
    void document.fonts?.ready.then(() => requestAnimationFrame(reportHeight));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};
