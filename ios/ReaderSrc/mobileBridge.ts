// 桌面 markdownRender.ts 的唯一平台依赖替换：图片由原生 WKScriptMessageHandlerWithReply
// 在项目路径白名单内读取。其他桌面 bridge.ts 功能不会进入手机阅读器包。
declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        rfImage?: { postMessage(message: { root: string; rel: string }): Promise<unknown> };
        /** v0.6.0：点 @引文 → 原生层打开对应文献（缺失时从 Zotero 拉取） */
        rfCite?: { postMessage(slug: string): void };
        /** 原生 PDFKit 按 Markdown 同目录的原稿渲染指定页，返回 JPEG data URL。 */
        rfPDF?: { postMessage(message: { root: string; rel: string; page: number }): Promise<unknown> };
        /** v0.9.1：iPad 选区工具条/高亮/评注等落盘动作由 Rust 核心在同一项目内完成。 */
        rfReaderAction?: { postMessage(message: Record<string, unknown>): Promise<unknown> };
        /** v0.9.3：滚动/跳页时回传当前页与总页数，原生工具栏同步页码并支持上一页/下一页。 */
        rfPageChanged?: { postMessage(message: { page: number; count: number }): void };
      };
    };
  }
}

/** iOS 阅读器包标记：markdownRender.ts 据此把 CAS 等桌面专属渲染降级为默认代码块。 */
export const isMobileReader = true;

export async function imageDataUrl(root: string, rel: string): Promise<string> {
  const handler = window.webkit?.messageHandlers?.rfImage;
  if (!handler) throw new Error("原生图片桥不可用");
  const result = await handler.postMessage({ root, rel });
  if (typeof result !== "string" || !result.startsWith("data:image/")) {
    throw new Error(typeof result === "string" ? result : "图片读取失败");
  }
  return result;
}

export async function originalPdfPageDataUrl(root: string, rel: string, page: number): Promise<string> {
  const handler = window.webkit?.messageHandlers?.rfPDF;
  if (!handler) throw new Error("当前预览没有原生 PDF 渲染桥");
  const result = await handler.postMessage({ root, rel, page });
  if (typeof result !== "string" || !result.startsWith("data:image/")) {
    throw new Error(typeof result === "string" ? result : "PDF 页面读取失败");
  }
  return result;
}
