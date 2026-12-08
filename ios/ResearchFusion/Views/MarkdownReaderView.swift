import SwiftUI
import WebKit
import UniformTypeIdentifiers

/// 应用启动时预热 WebKit 内容进程，避免首次打开 Markdown 时等待进程冷启动。
@MainActor
enum ReaderWebRuntime {
    private static var warmWebView: WKWebView?

    static func warmUp() {
        guard warmWebView == nil else { return }
        guard let reader = Bundle.main.resourceURL?.appendingPathComponent("Reader", isDirectory: true) else { return }
        let configuration = WKWebViewConfiguration()
        configuration.suppressesIncrementalRendering = true
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
        webView.isHidden = true
        webView.loadFileURL(reader.appendingPathComponent("reader.html"), allowingReadAccessTo: reader)
        warmWebView = webView
    }
}

struct MarkdownReaderView: UIViewRepresentable {
    let source: String
    let projectRoot: URL
    let baseRel: String
    let dark: Bool
    let fontScale: Double

    func makeCoordinator() -> Coordinator {
        Coordinator(source: source, projectRoot: projectRoot, baseRel: baseRel, dark: dark, fontScale: fontScale)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfImage"
        )
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        context.coordinator.webView = webView
        if let reader = Bundle.main.resourceURL?.appendingPathComponent("Reader", isDirectory: true) {
            let html = reader.appendingPathComponent("reader.html")
            webView.loadFileURL(html, allowingReadAccessTo: reader)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.update(
            source: source,
            projectRoot: projectRoot,
            baseRel: baseRel,
            dark: dark,
            fontScale: fontScale
        )
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfImage",
            contentWorld: .page
        )
        webView.navigationDelegate = nil
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
        struct Payload: Equatable {
            let source: String
            let baseRel: String
            let dark: Bool
            let fontScale: Double
        }

        weak var webView: WKWebView?
        private var payload: Payload
        private(set) var projectRoot: URL
        private var isLoaded = false
        private var isRendering = false
        private var needsRender = true

        init(source: String, projectRoot: URL, baseRel: String, dark: Bool, fontScale: Double) {
            self.payload = Payload(source: source, baseRel: baseRel, dark: dark, fontScale: fontScale)
            self.projectRoot = projectRoot.standardizedFileURL
        }

        func update(source: String, projectRoot: URL, baseRel: String, dark: Bool, fontScale: Double) {
            let next = Payload(source: source, baseRel: baseRel, dark: dark, fontScale: fontScale)
            self.projectRoot = projectRoot.standardizedFileURL
            guard next != payload else { return }
            payload = next
            needsRender = true
            renderIfReady()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoaded = true
            needsRender = true
            renderIfReady()
        }

        private func renderIfReady() {
            guard isLoaded, needsRender, !isRendering, webView != nil else { return }
            isRendering = true
            needsRender = false
            // 大文档的 JSON 编码可能耗时数十毫秒，放到后台线程避免阻塞主线程动画与触摸。
            let payload = self.payload
            let rootPath = projectRoot.path
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let object: [String: Any] = [
                    "source": payload.source,
                    "root": rootPath,
                    "baseRel": payload.baseRel,
                    "dark": payload.dark,
                    "fontScale": payload.fontScale,
                ]
                let argument = JSONSerialization.isValidJSONObject(object)
                    ? (try? JSONSerialization.data(withJSONObject: object))
                        .flatMap { String(data: $0, encoding: .utf8) }
                    : nil
                DispatchQueue.main.async {
                    guard let self else { return }
                    guard let argument, let webView = self.webView else {
                        self.isRendering = false
                        return
                    }
                    webView.evaluateJavaScript("window.renderMobileMarkdown && window.renderMobileMarkdown(\(argument))") { [weak self] _, _ in
                        guard let self else { return }
                        self.isRendering = false
                        // evaluateJavaScript 完成前若源码又变化，补跑一次最新版本。
                        self.renderIfReady()
                    }
                }
            }
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage,
            replyHandler: @escaping (Any?, String?) -> Void
        ) {
            guard message.name == "rfImage",
                  let body = message.body as? [String: Any],
                  let requestedRoot = body["root"] as? String,
                  let relative = body["rel"] as? String,
                  requestedRoot == projectRoot.path else {
                replyHandler("图片请求未通过项目根目录校验。", nil)
                return
            }
            let url = projectRoot.appendingPathComponent(relative).standardizedFileURL
            let rootPath = projectRoot.path
            let childPath = url.path
            guard childPath.hasPrefix(rootPath.hasSuffix("/") ? rootPath : rootPath + "/") else {
                replyHandler("图片路径越出项目目录，已拒绝。", nil)
                return
            }
            do {
                let data = try Data(contentsOf: url, options: .mappedIfSafe)
                guard data.count <= 30 * 1024 * 1024 else {
                    replyHandler("图片超过 30 MB，未在预览中加载。", nil)
                    return
                }
                let mime = UTType(filenameExtension: url.pathExtension.lowercased())?.preferredMIMEType ?? "application/octet-stream"
                guard mime.hasPrefix("image/") else {
                    replyHandler("只允许读取项目图片。", nil)
                    return
                }
                replyHandler("data:\(mime);base64,\(data.base64EncodedString())", nil)
            } catch {
                replyHandler("图片读取失败：\(error.localizedDescription)", nil)
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.navigationType == .linkActivated,
               let url = navigationAction.request.url,
               url.scheme == "http" || url.scheme == "https" {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}
