// 桌面 markdownRender.ts 的唯一平台依赖替换：图片由原生 WKScriptMessageHandlerWithReply
// 在项目路径白名单内读取。其他桌面 bridge.ts 功能不会进入手机阅读器包。
declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        rfImage?: { postMessage(message: { root: string; rel: string }): Promise<unknown> };
        /** v0.6.0：点 @引文 → 原生层打开对应文献（缺失时从 Zotero 拉取） */
        rfCite?: { postMessage(slug: string): void };
      };
    };
  }
}

export async function imageDataUrl(root: string, rel: string): Promise<string> {
  const handler = window.webkit?.messageHandlers?.rfImage;
  if (!handler) throw new Error("原生图片桥不可用");
  const result = await handler.postMessage({ root, rel });
  if (typeof result !== "string" || !result.startsWith("data:image/")) {
    throw new Error(typeof result === "string" ? result : "图片读取失败");
  }
  return result;
}
