import SwiftUI
import WebKit
import PDFKit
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

/// v0.8.2：宿主驱动的阅读器控制——原生工具行上的「目录」「跳转」直接操作 WebView 内的阅读器。
@MainActor
final class ReaderBridge: ObservableObject {
    weak var webView: WKWebView?

    func toggleOutline() {
        webView?.evaluateJavaScript("document.getElementById('outline-button')?.click()", completionHandler: nil)
    }

    func jump(toPage page: Int) {
        let safe = max(1, page)
        webView?.evaluateJavaScript("""
        (() => {
          const input = document.getElementById('page-input');
          if (!input) return;
          input.value = '\(safe)';
          document.getElementById('page-form')?.dispatchEvent(new Event('submit', { cancelable: true }));
        })();
        """, completionHandler: nil)
    }
}

struct MarkdownReaderView: UIViewRepresentable {
    let source: String
    let projectRoot: URL
    let baseRel: String
    let dark: Bool
    let fontScale: Double
    let paged: Bool
    let originalPDFURL: URL?
    /// 点 @引文（正文里的 @slug）→ 交给宿主打开对应文献。
    var onCite: ((String) -> Void)? = nil
    /// v0.8.2：宿主工具行的目录/翻页控制桥。
    var bridge: ReaderBridge? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(
            source: source,
            projectRoot: projectRoot,
            baseRel: baseRel,
            dark: dark,
            fontScale: fontScale,
            paged: paged,
            originalPDFURL: originalPDFURL,
            onCite: onCite
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfImage"
        )
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfCite"
        )
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfPDF"
        )
        // v0.8.2：隐藏阅读器自带的工具行（目录/页码/跳转已并入原生工具行）。
        // 用文档级用户脚本注入 CSS，比 didFinish 里执行 JS 更可靠（渲染不再重建导航）。
        configuration.userContentController.addUserScript(WKUserScript(
            source: "const s=document.createElement('style');s.textContent='.reader-tools{display:none !important}';document.head.appendChild(s);",
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        context.coordinator.webView = webView
        bridge?.webView = webView
        if let reader = Bundle.main.resourceURL?.appendingPathComponent("Reader", isDirectory: true) {
            let html = reader.appendingPathComponent("reader.html")
            webView.loadFileURL(html, allowingReadAccessTo: reader)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onCite = onCite
        context.coordinator.update(
            source: source,
            projectRoot: projectRoot,
            baseRel: baseRel,
            dark: dark,
            fontScale: fontScale,
            paged: paged,
            originalPDFURL: originalPDFURL
        )
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfImage",
            contentWorld: .page
        )
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfCite",
            contentWorld: .page
        )
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfPDF",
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
            let paged: Bool
        }

        weak var webView: WKWebView?
        private var payload: Payload
        private(set) var projectRoot: URL
        private var originalPDFURL: URL?
        private var isLoaded = false
        private var isRendering = false
        private var needsRender = true
        /// v0.6.0：@引文点击回调（宿主层处理本地打开 / Zotero 拉取）
        var onCite: ((String) -> Void)?

        init(
            source: String,
            projectRoot: URL,
            baseRel: String,
            dark: Bool,
            fontScale: Double,
            paged: Bool,
            originalPDFURL: URL?,
            onCite: ((String) -> Void)? = nil
        ) {
            self.payload = Payload(source: source, baseRel: baseRel, dark: dark, fontScale: fontScale, paged: paged)
            self.projectRoot = projectRoot.standardizedFileURL
            self.originalPDFURL = originalPDFURL?.standardizedFileURL
            self.onCite = onCite
        }

        func update(
            source: String,
            projectRoot: URL,
            baseRel: String,
            dark: Bool,
            fontScale: Double,
            paged: Bool,
            originalPDFURL: URL?
        ) {
            let next = Payload(source: source, baseRel: baseRel, dark: dark, fontScale: fontScale, paged: paged)
            self.projectRoot = projectRoot.standardizedFileURL
            self.originalPDFURL = originalPDFURL?.standardizedFileURL
            guard next != payload else { return }
            payload = next
            needsRender = true
            renderIfReady()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoaded = true
            needsRender = true
            // v0.8.2：阅读器自带的工具行并入原生工具行——隐藏 WebView 内的「目录/页码/跳转」行。
            webView.evaluateJavaScript(
                "document.querySelector('.reader-tools')?.style.display = 'none'",
                completionHandler: nil
            )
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
                    "paged": payload.paged,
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
            // v0.6.1：@引文点击也走本回调。Coordinator 同时遵循
            // WKScriptMessageHandlerWithReply 与 WKScriptMessageHandler 时，
            // WebKit 对有 replyHandler 的选择器优先路由——此前 rfCite 落入
            // rfImage 的 guard 被静默丢弃（点 @slug 没反应），此处显式分流。
            if message.name == "rfCite" {
                if let slug = message.body as? String, !slug.isEmpty {
                    onCite?(slug)
                }
                replyHandler(nil, nil)
                return
            }
            if message.name == "rfPDF" {
                guard let body = message.body as? [String: Any],
                      let requestedRoot = body["root"] as? String,
                      let relative = body["rel"] as? String,
                      let pageNumber = (body["page"] as? NSNumber)?.intValue,
                      requestedRoot == projectRoot.path,
                      relative == payload.baseRel,
                      pageNumber > 0,
                      let pdfURL = originalPDFURL else {
                    replyHandler("PDF 请求参数不完整，或这篇笔记没有可对应的原 PDF。", nil)
                    return
                }
                let rootPath = projectRoot.path
                let pdfPath = pdfURL.standardizedFileURL.path
                guard pdfPath.hasPrefix(rootPath.hasSuffix("/") ? rootPath : rootPath + "/") else {
                    replyHandler("PDF 路径越出项目目录，已拒绝。", nil)
                    return
                }
                // PDFKit 解码和位图绘制可能较慢，不能占用 WebKit 回调所在的主线程。
                DispatchQueue.global(qos: .userInitiated).async {
                    let result = Self.renderPDFPageDataURL(url: pdfURL, pageNumber: pageNumber)
                    DispatchQueue.main.async {
                        replyHandler(result, nil)
                    }
                }
                return
            }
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

        private static func renderPDFPageDataURL(url: URL, pageNumber: Int) -> String {
            guard let document = PDFDocument(url: url) else {
                return "原 PDF 无法打开。"
            }
            guard !document.isLocked else {
                return "原 PDF 已加密，请先在系统中解锁。"
            }
            guard pageNumber <= document.pageCount,
                  let page = document.page(at: pageNumber - 1) else {
                return "原 PDF 只有 \(document.pageCount) 页，没有第 \(pageNumber) 页。"
            }
            let bounds = page.bounds(for: .mediaBox)
            guard bounds.width > 0, bounds.height > 0 else {
                return "原 PDF 页面尺寸无效。"
            }
            // 长边约 1800 px：兼顾公式可读性、内存与 data URL 传输成本。
            let scale = min(3.0, max(1.0, 1800.0 / max(bounds.width, bounds.height)))
            let size = CGSize(width: bounds.width * scale, height: bounds.height * scale)
            let format = UIGraphicsImageRendererFormat.default()
            format.opaque = true
            format.scale = 1
            let renderer = UIGraphicsImageRenderer(size: size, format: format)
            let image = renderer.image { context in
                UIColor.white.setFill()
                context.fill(CGRect(origin: .zero, size: size))
                context.cgContext.saveGState()
                // UIGraphics 以左上角为原点，PDFKit 以页面左下角为原点。
                // 只缩放不做 Y 轴翻转会得到上下颠倒的原稿（v0.6.4 实测）。
                context.cgContext.translateBy(x: 0, y: size.height)
                context.cgContext.scaleBy(x: scale, y: -scale)
                page.draw(with: .mediaBox, to: context.cgContext)
                context.cgContext.restoreGState()
            }
            guard let data = image.jpegData(compressionQuality: 0.9) else {
                return "原 PDF 页面编码失败。"
            }
            guard data.count <= 16 * 1024 * 1024 else {
                return "原 PDF 页面图片过大，未载入阅读器。"
            }
            return "data:image/jpeg;base64,\(data.base64EncodedString())"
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
