import SwiftUI
import WebKit

/// AI 问答气泡的离线 Markdown/KaTeX 渲染（v0.6.6）。
/// 加载 Resources/Reader/chat.html（与正文阅读器共用 markdownRender 管线），
/// 渲染完成后由页面内的 rfChatHeight 把内容高度回报给原生层，SwiftUI 据此调整视图高度。
struct ChatMarkdownView: UIViewRepresentable {
    let source: String
    let dark: Bool
    /// true = 用户气泡（强调底色上纯白文字）；false = AI 气泡（常规前景色）
    let onAccent: Bool
    @Binding var contentHeight: CGFloat

    func makeCoordinator() -> Coordinator {
        Coordinator(source: source, dark: dark, onAccent: onAccent) { height in
            contentHeight = height
        }
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // v0.6.8：用 iOS 8 就有的 add(_:name:)（默认 .page 内容域）。
        // Xcode 26 SDK 把带 contentWorld 的兼容重载改名为 add(_:contentWorld:name:) 且仅 iOS 26+ 可用，
        // 而本工程部署目标是 iOS 17，简单版在两个工具链下都能编译。
        configuration.userContentController.add(context.coordinator, name: "rfChatHeight")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // 气泡高度由 SwiftUI 侧精确控制，页面自身不滚动、不弹跳
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        context.coordinator.webView = webView
        if let reader = Bundle.main.resourceURL?.appendingPathComponent("Reader", isDirectory: true) {
            let html = reader.appendingPathComponent("chat.html")
            webView.loadFileURL(html, allowingReadAccessTo: reader)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.update(source: source, dark: dark, onAccent: onAccent) { height in
            contentHeight = height
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "rfChatHeight")
        webView.navigationDelegate = nil
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        struct Payload: Equatable {
            let source: String
            let dark: Bool
            let onAccent: Bool
        }

        weak var webView: WKWebView?
        private var payload: Payload
        private var onHeight: (CGFloat) -> Void
        private var isLoaded = false
        private var renderedPayload: Payload?

        init(source: String, dark: Bool, onAccent: Bool, onHeight: @escaping (CGFloat) -> Void) {
            self.payload = Payload(source: source, dark: dark, onAccent: onAccent)
            self.onHeight = onHeight
        }

        func update(source: String, dark: Bool, onAccent: Bool, onHeight: @escaping (CGFloat) -> Void) {
            self.onHeight = onHeight
            let next = Payload(source: source, dark: dark, onAccent: onAccent)
            guard next != payload else { return }
            payload = next
            renderIfReady()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoaded = true
            renderIfReady()
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == "rfChatHeight" else { return }
            if let height = message.body as? NSNumber {
                let value = CGFloat(truncating: height)
                guard value > 0 else { return }
                DispatchQueue.main.async { [onHeight] in onHeight(value) }
            }
        }

        private func renderIfReady() {
            guard isLoaded, renderedPayload != payload, let webView else { return }
            let body: [String: Any] = [
                "source": payload.source,
                "dark": payload.dark,
                "onAccent": payload.onAccent,
            ]
            guard let data = try? JSONSerialization.data(withJSONObject: body),
                  let json = String(data: data, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.renderChatMarkdown(\(json))") { [weak self] _, error in
                if error == nil { self?.renderedPayload = self?.payload }
            }
        }
    }
}
