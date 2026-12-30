import SwiftUI
import WebKit
import PDFKit
import UniformTypeIdentifiers
import AVFoundation
import Translation

/// v0.9.3：iPad 阅读器已经有自己的 HTML 选区工具条（划线 / 加笔记 / 问 AI / 复制引用 / 原页）。
/// WKWebView 默认还会在选区上弹系统编辑菜单（拷贝 / 查找 / 翻译），两者位置重叠且系统菜单
/// 在原生层拦截触摸，导致自定义按钮点不中。阅读器页面没有输入框，这里直接屏蔽系统编辑菜单。
final class ReaderWebView: WKWebView {
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        false
    }
}

/// v0.9.3：把系统选文菜单的「翻译」接进自定义选区工具条。
@available(iOS 18.0, *)
private struct ReaderTranslationView: View {
    let text: String
    @Environment(\.dismiss) private var dismiss
    @State private var translated = ""
    @State private var errorText: String?
    @State private var configuration: TranslationSession.Configuration?

    private var targetLanguage: Locale.Language {
        let containsHan = text.range(of: "\\p{Han}", options: .regularExpression) != nil
        return Locale.Language(identifier: containsHan ? "en" : "zh-Hans")
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(text)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Divider()
                    if let errorText {
                        ContentUnavailableView(
                            "无法翻译",
                            systemImage: "exclamationmark.triangle",
                            description: Text(errorText)
                        )
                    } else if translated.isEmpty {
                        ProgressView("正在翻译…")
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text("首次使用某个语言对时，系统会请求下载翻译语言包。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        Text(translated)
                            .font(.body)
                            .textSelection(.enabled)
                        Button {
                            UIPasteboard.general.string = translated
                        } label: {
                            Label("拷贝译文", systemImage: "doc.on.doc")
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(20)
            }
            .navigationTitle(targetLanguage.languageCode?.identifier == "en" ? "翻译为英文" : "翻译为中文")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .task {
            configuration = TranslationSession.Configuration(source: nil, target: targetLanguage)
        }
        .translationTask(configuration) { session in
            do {
                try await session.prepareTranslation()
                let response = try await session.translate(text)
                translated = response.targetText
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

/// 应用启动时预热 WebKit 内容进程，避免首次打开 Markdown 时等待进程冷启动。
@MainActor
enum ReaderWebRuntime {
    private static var warmWebView: WKWebView?

    static func warmUp() {
        guard warmWebView == nil else { return }
        guard let reader = Bundle.main.resourceURL?.appendingPathComponent("Reader", isDirectory: true) else { return }
        let configuration = WKWebViewConfiguration()
        configuration.suppressesIncrementalRendering = true
        let webView = ReaderWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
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
        webView?.evaluateJavaScript(
            "window.rfJumpToPage ? window.rfJumpToPage(\(safe)) : false",
            completionHandler: nil
        )
    }

    /// v0.9.1：iPad 笔记抽屉点击锚点 → 阅读器（自动翻回文字页，再滚动并闪两次）。
    func jump(toAnchor anchor: String) {
        guard let data = try? JSONSerialization.data(withJSONObject: anchor, options: []),
              let literal = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript(
            "window.rfJumpToAnchor ? window.rfJumpToAnchor(\(literal)) : false",
            completionHandler: nil
        )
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
    /// v0.9.3：滚动/跳页后回传当前页与总页数，供宿主工具栏同步页码。
    var onPageChange: ((Int, Int) -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(
            source: source,
            projectRoot: projectRoot,
            baseRel: baseRel,
            dark: dark,
            fontScale: fontScale,
            paged: paged,
            originalPDFURL: originalPDFURL,
            onCite: onCite,
            onPageChange: onPageChange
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
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfReaderAction"
        )
        configuration.userContentController.addScriptMessageHandler(
            context.coordinator,
            contentWorld: .page,
            name: "rfPageChanged"
        )
        // v0.8.2：隐藏阅读器自带的工具行（目录/页码/跳转已并入原生工具行）。
        // 用文档级用户脚本注入 CSS，比 didFinish 里执行 JS 更可靠（渲染不再重建导航）。
        configuration.userContentController.addUserScript(WKUserScript(
            source: "const s=document.createElement('style');s.textContent='.reader-tools{display:none !important}';document.head.appendChild(s);",
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        let webView = ReaderWebView(frame: .zero, configuration: configuration)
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
        context.coordinator.onPageChange = onPageChange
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
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfReaderAction",
            contentWorld: .page
        )
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "rfPageChanged",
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
        private let speechSynthesizer = AVSpeechSynthesizer()
        /// v0.6.0：@引文点击回调（宿主层处理本地打开 / Zotero 拉取）
        var onCite: ((String) -> Void)?
        /// v0.9.3：当前页/总页数变化回调（原生工具栏同步页码）。
        var onPageChange: ((Int, Int) -> Void)?

        init(
            source: String,
            projectRoot: URL,
            baseRel: String,
            dark: Bool,
            fontScale: Double,
            paged: Bool,
            originalPDFURL: URL?,
            onCite: ((String) -> Void)? = nil,
            onPageChange: ((Int, Int) -> Void)? = nil
        ) {
            self.payload = Payload(source: source, baseRel: baseRel, dark: dark, fontScale: fontScale, paged: paged)
            self.projectRoot = projectRoot.standardizedFileURL
            self.originalPDFURL = originalPDFURL?.standardizedFileURL
            self.onCite = onCite
            self.onPageChange = onPageChange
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
            if message.name == "rfReaderAction" {
                handleReaderAction(message.body, replyHandler: replyHandler)
                return
            }
            if message.name == "rfPageChanged" {
                if let body = message.body as? [String: Any],
                   let page = (body["page"] as? NSNumber)?.intValue,
                   let count = (body["count"] as? NSNumber)?.intValue {
                    DispatchQueue.main.async { [weak self] in
                        self?.onPageChange?(page, count)
                    }
                }
                replyHandler(nil, nil)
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

        /// v0.9.1：iPad 选区工具条 / 笔记抽屉的桥。所有读写都在 Rust 共享核心；
        /// 这里只做请求归属校验（root / 当前论文 rel 必须一致）和主线程回调。
        private func handleReaderAction(
            _ rawBody: Any,
            replyHandler: @escaping (Any?, String?) -> Void
        ) {
            guard let body = rawBody as? [String: Any],
                  let action = body["action"] as? String,
                  let requestedRoot = body["root"] as? String,
                  let relative = body["rel"] as? String,
                  requestedRoot == projectRoot.path,
                  relative == payload.baseRel else {
                replyHandler("阅读器请求参数不完整，或不属于当前打开的论文。", nil)
                return
            }
            let rootPath = projectRoot.path
            switch action {
            case "askAI":
                let prompt = (body["prompt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !prompt.isEmpty else {
                    replyHandler("选区为空，无法询问 AI。", nil)
                    return
                }
                NotificationCenter.default.post(
                    name: .padAskAIWithPrompt,
                    object: nil,
                    userInfo: ["prompt": prompt]
                )
                replyHandler(nil, nil)
            case "highlights":
                Task { @MainActor in
                    do {
                        let json = try await CoreService.readerHighlightsJSON(rootPath: rootPath, rel: relative)
                        replyHandler(json, nil)
                    } catch {
                        replyHandler(["error": error.localizedDescription], nil)
                    }
                }
            case "addHighlight":
                let quote = (body["quote"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let color = (body["color"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "#ffe58a"
                let locatorJSON = (body["locator"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !quote.isEmpty else {
                    replyHandler("选区为空，无法高亮。", nil)
                    return
                }
                Task { @MainActor in
                    do {
                        let json = try await CoreService.readerAddHighlightJSON(
                            rootPath: rootPath, rel: relative, quote: quote, color: color, locatorJSON: locatorJSON
                        )
                        replyHandler(json, nil)
                    } catch {
                        replyHandler(["error": error.localizedDescription], nil)
                    }
                }
            case "setHighlightColor":
                let quote = (body["quote"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let color = (body["color"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !quote.isEmpty, !color.isEmpty else {
                    replyHandler("高亮内容或颜色为空，无法换色。", nil)
                    return
                }
                Task { @MainActor in
                    do {
                        let json = try await CoreService.readerSetHighlightColorJSON(
                            rootPath: rootPath, rel: relative, quote: quote, color: color
                        )
                        replyHandler(json, nil)
                    } catch {
                        replyHandler(["error": error.localizedDescription], nil)
                    }
                }
            case "removeHighlight":
                let quote = (body["quote"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !quote.isEmpty else {
                    replyHandler("高亮内容为空，无法取消。", nil)
                    return
                }
                Task { @MainActor in
                    do {
                        let json = try await CoreService.readerRemoveHighlightJSON(
                            rootPath: rootPath, rel: relative, quote: quote
                        )
                        replyHandler(json, nil)
                    } catch {
                        replyHandler(["error": error.localizedDescription], nil)
                    }
                }
            case "paragraphNoteAdd":
                let anchor = (body["anchor"] as? String) ?? ""
                let quote = (body["quote"] as? String) ?? ""
                let comment = (body["comment"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !anchor.isEmpty, !quote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    replyHandler("锚点或选区为空，无法添加笔记。", nil)
                    return
                }
                guard !comment.isEmpty else {
                    replyHandler("读者评注不能为空。", nil)
                    return
                }
                Task { @MainActor in
                    do {
                        let json = try await CoreService.readerParagraphNoteAddJSON(
                            rootPath: rootPath, rel: relative, anchor: anchor, quote: quote, comment: comment
                        )
                        replyHandler(json, nil)
                    } catch {
                        replyHandler(["error": error.localizedDescription], nil)
                    }
                }
            case "originalPage":
                let rawPage = (body["page"] as? NSNumber)?.intValue ?? (body["page"] as? Int) ?? 0
                guard rawPage >= 1 else {
                    replyHandler("页码无效，无法打开原页。", nil)
                    return
                }
                var info: [String: Any] = ["page": rawPage]
                if let quote = body["quote"] as? String, !quote.isEmpty {
                    info["quote"] = quote
                }
                NotificationCenter.default.post(
                    name: .padOriginalPageRequest,
                    object: nil,
                    userInfo: info
                )
                replyHandler(nil, nil)
            case "lookup":
                guard let term = readerSelectionText(body) else {
                    replyHandler("选区为空，无法查询。", nil)
                    return
                }
                guard UIReferenceLibraryViewController.dictionaryHasDefinition(forTerm: term) else {
                    replyHandler("系统词典中没有找到所选词条。", nil)
                    return
                }
                let lookup = UIReferenceLibraryViewController(term: term)
                guard presentReaderController(lookup) else {
                    replyHandler("当前无法显示系统词典。", nil)
                    return
                }
                replyHandler(nil, nil)
            case "translate":
                guard let term = readerSelectionText(body) else {
                    replyHandler("选区为空，无法翻译。", nil)
                    return
                }
                guard #available(iOS 18.0, *) else {
                    replyHandler("系统翻译需要 iPadOS 18 或更新版本。", nil)
                    return
                }
                let host = UIHostingController(rootView: ReaderTranslationView(text: term))
                host.modalPresentationStyle = .formSheet
                if let sheet = host.sheetPresentationController {
                    sheet.detents = [.medium(), .large()]
                    sheet.prefersGrabberVisible = true
                }
                guard presentReaderController(host) else {
                    replyHandler("当前无法显示系统翻译。", nil)
                    return
                }
                replyHandler(nil, nil)
            case "searchWeb":
                guard let term = readerSelectionText(body),
                      var components = URLComponents(string: "https://www.google.com/search") else {
                    replyHandler("选区为空，无法搜索。", nil)
                    return
                }
                components.queryItems = [URLQueryItem(name: "q", value: term)]
                guard let url = components.url else {
                    replyHandler("无法生成搜索链接。", nil)
                    return
                }
                UIApplication.shared.open(url)
                replyHandler(nil, nil)
            case "share":
                guard let term = readerSelectionText(body), let presenter = readerController() else {
                    replyHandler("当前无法打开分享面板。", nil)
                    return
                }
                let activity = UIActivityViewController(activityItems: [term], applicationActivities: nil)
                if let popover = activity.popoverPresentationController {
                    popover.sourceView = presenter.view
                    popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
                    popover.permittedArrowDirections = []
                }
                presenter.present(activity, animated: true)
                replyHandler(nil, nil)
            case "speak":
                guard let term = readerSelectionText(body) else {
                    replyHandler("选区为空，无法朗读。", nil)
                    return
                }
                if speechSynthesizer.isSpeaking {
                    speechSynthesizer.stopSpeaking(at: .immediate)
                }
                let utterance = AVSpeechUtterance(string: term)
                utterance.voice = AVSpeechSynthesisVoice(language: Locale.preferredLanguages.first ?? "en-US")
                speechSynthesizer.speak(utterance)
                replyHandler(nil, nil)
            default:
                replyHandler("未知的阅读器动作：\(action)", nil)
            }
        }

        private func readerSelectionText(_ body: [String: Any]) -> String? {
            let text = (body["quote"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return text.isEmpty ? nil : text
        }

        /// 阅读器所在的 SwiftUI 宿主最上层控制器，避开已有 sheet。
        private func readerController() -> UIViewController? {
            guard let root = webView?.window?.rootViewController else { return nil }
            var controller = root
            while let presented = controller.presentedViewController {
                controller = presented
            }
            return controller
        }

        private func presentReaderController(_ controller: UIViewController) -> Bool {
            guard let presenter = readerController() else { return false }
            presenter.present(controller, animated: true)
            return true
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

// MARK: - v0.9.1 iPad 笔记抽屉（与桌面 NoteDrawer 同源）
/// 读取 Rust `note_drawer`：既有 NoteCard、笔记 front matter 摘要、全部本机提案。
/// 筛选与桌面一致：待回答 / 待审提案 / 锚点漂移 / 全部。点击有锚点的笔记 → 阅读器跳转 + 双闪。
struct NoteDrawerView: View {
    @Environment(\.dismiss) private var dismiss
    let rootPath: String
    let rel: String
    let onJump: (String) -> Void

    @State private var data: ReaderNoteDrawerData?
    @State private var errorMessage: String?
    @State private var loading = false
    @State private var filter: Filter = .all
    @State private var expandedProposals: Set<String> = []
    @State private var decidingIDs: Set<String> = []
    @State private var actionMessage: String?

    private enum Filter: String, CaseIterable {
        case question, proposal, drift, all

        var title: String {
            switch self {
            case .question: "待回答"
            case .proposal: "待审提案"
            case .drift: "锚点漂移"
            case .all: "全部"
            }
        }
    }

    private let typeLabels: [String: String] = [
        "topic": "主题", "concept": "概念", "question": "问题", "hypothesis": "假设",
        "paper-note": "论文笔记", "comparison": "对照",
    ]

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                filterBar
                Divider()
                drawerContent
            }
            .navigationTitle("笔记抽屉")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task { await load() }
    }

    // MARK: 数据

    private var notes: [ReaderNoteCard] { data?.notes ?? [] }
    private var proposals: [ReaderProposalSummary] { data?.proposals ?? [] }
    private var pendingProposals: [ReaderProposalSummary] {
        proposals.filter { $0.status == "pending" || $0.status == "conflict" }
    }

    /// 与桌面一致：每篇「问题」笔记只取一条（优先带锚点的那条）。
    private var questions: [ReaderNoteCard] {
        var seen: [String: ReaderNoteCard] = [:]
        var order: [String] = []
        for card in notes {
            let meta = data?.metas[card.noteRel]
            guard meta?.type == "question", meta?.answered != true else { continue }
            if let old = seen[card.noteRel] {
                if old.anchor == nil, card.anchor != nil { seen[card.noteRel] = card }
            } else {
                seen[card.noteRel] = card
                order.append(card.noteRel)
            }
        }
        return order.compactMap { seen[$0] }
    }

    private var drifted: [ReaderNoteCard] { notes.filter(\.drifted) }

    private var visibleNotes: [ReaderNoteCard] {
        switch filter {
        case .question: questions
        case .drift: drifted
        case .all: notes
        case .proposal: []
        }
    }

    private func count(for filter: Filter) -> Int {
        switch filter {
        case .question: questions.count
        case .proposal: pendingProposals.count
        case .drift: drifted.count
        case .all: notes.count + pendingProposals.count
        }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            data = try await CoreService.readerNoteDrawer(rootPath: rootPath, rel: rel)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: 视图

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Filter.allCases, id: \.self) { item in
                    Button {
                        filter = item
                    } label: {
                        HStack(spacing: 4) {
                            Text(item.title)
                            Text("\(count(for: item))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            item == filter ? RFTheme.accent.opacity(0.16) : Color.secondary.opacity(0.08),
                            in: Capsule()
                        )
                        .overlay(Capsule().stroke(item == filter ? RFTheme.accent.opacity(0.4) : Color.clear, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(item == filter ? RFTheme.accent : Color.primary)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    @ViewBuilder private var drawerContent: some View {
        if data == nil, let errorMessage {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title2)
                    .foregroundStyle(.orange)
                Text("读取笔记抽屉失败")
                    .font(.headline)
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                Button("重试") { Task { await load() } }
                    .buttonStyle(.bordered)
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if data == nil {
            ProgressView("正在读取笔记…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let errorMessage {
                        Text("刷新失败：\(errorMessage)")
                            .font(.caption)
                            .foregroundStyle(.orange)
                            .padding(.horizontal, 4)
                    }
                    if let actionMessage {
                        Text(actionMessage)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 4)
                    }
                    if filter == .proposal || filter == .all {
                        ForEach(pendingProposals) { proposal in
                            proposalRow(proposal)
                        }
                    }
                    ForEach(Array(visibleNotes.enumerated()), id: \.offset) { _, card in
                        noteRow(card)
                    }
                    if !hasVisibleContent {
                        emptyState
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .refreshable { await load() }
        }
    }

    private var hasVisibleContent: Bool {
        let hasProposals = (filter == .proposal || filter == .all) && !pendingProposals.isEmpty
        return hasProposals || !visibleNotes.isEmpty
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: "tray")
                .font(.title2)
                .foregroundStyle(.secondary)
            Text(emptyText)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 36)
        .padding(.horizontal, 4)
    }

    private var emptyText: String {
        switch filter {
        case .question:
            "还没有待回答的问题。新建 type: question 的笔记（「新建 → 问题」）后，它会出现在这里。"
        case .proposal:
            "没有待审 AI 提案。问 AI、自动链接或「证明体检」生成改动后，会先在这里等你审阅。"
        case .drift:
            "没有漂移的锚点。证据引文仍能在原文中匹配到时，这里保持为空。"
        case .all:
            "这篇论文还没有关联笔记或提案。选中正文段落可划线、加笔记或问 AI。"
        }
    }

    private func noteRow(_ card: ReaderNoteCard) -> some View {
        let meta = data?.metas[card.noteRel]
        let typeLabel = typeLabels[meta?.type ?? ""] ?? "笔记"
        let title = meta?.title?.isEmpty == false
            ? meta!.title!
            : (card.noteRel.split(separator: "/").last.map(String.init) ?? card.noteRel)
        let anchorLabel = card.anchorLabel.isEmpty
            ? (card.anchor ?? "篇级引用（未指定位置）")
            : card.anchorLabel
        return Button {
            if let anchor = card.anchor { onJump(anchor) }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(typeLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(RFTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(RFTheme.accent.opacity(0.12), in: Capsule())
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    if card.anchor != nil {
                        Image(systemName: "arrow.up.right")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                HStack(spacing: 6) {
                    Text(anchorLabel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if card.drifted {
                        badge("锚点漂移", warn: true)
                    }
                    if meta?.type == "question" && meta?.answered != true {
                        badge("待回答", warn: false)
                    }
                }
                if !card.excerpt.isEmpty {
                    Text(card.excerpt)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        }
        .buttonStyle(.plain)
        .opacity(card.anchor == nil ? 0.78 : 1)
    }

    private func proposalRow(_ proposal: ReaderProposalSummary) -> some View {
        let isExpanded = expandedProposals.contains(proposal.id)
        let deciding = decidingIDs.contains(proposal.id)
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                if isExpanded { expandedProposals.remove(proposal.id) }
                else { expandedProposals.insert(proposal.id) }
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Text("AI 提案 · \(proposal.kind)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.purple)
                        Spacer(minLength: 0)
                        badge(proposal.status == "conflict" ? "冲突" : "待审", warn: proposal.status == "conflict")
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Text(proposal.targetRel)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    if !isExpanded {
                        Text(patchPreview(proposal))
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                            .multilineTextAlignment(.leading)
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(fullPatch(proposal))
                                .font(.system(.caption2, design: .monospaced))
                                .textSelection(.enabled)
                                .fixedSize(horizontal: true, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(Color.black.opacity(0.04), in: RoundedRectangle(cornerRadius: RFTheme.Radius.md))
                    }
                    if proposal.status == "conflict" {
                        Text("目标文件在审阅期间已变化。接受前请先查看最新差异；冲突提案不会覆盖当前内容。")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                            .multilineTextAlignment(.leading)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            HStack(spacing: 10) {
                if deciding {
                    ProgressView().controlSize(.small)
                }
                Spacer(minLength: 0)
                Button("拒绝") {
                    Task { await decideProposal(proposal, accept: false) }
                }
                .buttonStyle(.bordered)
                .tint(.secondary)
                .disabled(deciding)
                Button("接受") {
                    Task { await decideProposal(proposal, accept: true) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(deciding)
            }
            .font(.caption)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.purple.opacity(0.06), in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
    }

    private func decideProposal(_ proposal: ReaderProposalSummary, accept: Bool) async {
        guard !decidingIDs.contains(proposal.id) else { return }
        decidingIDs.insert(proposal.id)
        defer { decidingIDs.remove(proposal.id) }
        do {
            _ = try await CoreService.readerDecideProposal(
                rootPath: rootPath, id: proposal.id, accept: accept
            )
            actionMessage = accept ? "已接受提案并写入 \(proposal.targetRel)" : "已拒绝提案"
            await load()
        } catch {
            actionMessage = "操作失败：\(error.localizedDescription)"
        }
    }

    private func badge(_ text: String, warn: Bool) -> some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(warn ? Color.orange : RFTheme.accent)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background((warn ? Color.orange : RFTheme.accent).opacity(0.12), in: Capsule())
    }

    private func fullPatch(_ proposal: ReaderProposalSummary) -> String {
        let raw = proposal.diff.isEmpty ? (proposal.latestDiff ?? "") : proposal.diff
        return raw.isEmpty ? "（无行级差异）" : raw
    }

    private func patchPreview(_ proposal: ReaderProposalSummary) -> String {
        let raw = proposal.diff.isEmpty ? (proposal.latestDiff ?? "") : proposal.diff
        let lines = raw.split(separator: "\n")
            .map(String.init)
            .filter { $0.hasPrefix("+") || $0.hasPrefix("-") }
            .prefix(3)
            .joined(separator: "\n")
        return lines.isEmpty ? "（无行级差异预览）" : String(lines.prefix(260))
    }
}

/// v0.9.1：与桌面 proof_audit 共用的六维证明体检。只生成待审提案，接受前不改动 notes/。
struct ProofAuditView: View {
    @Environment(\.dismiss) private var dismiss
    let rootPath: String
    let rel: String

    @State private var focus = ""
    @State private var running = false
    @State private var errorMessage: String?
    @State private var result: ReaderProposalSummary?

    private var llmReady: Bool { AppSettings.llmConfiguration.isConfigured }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("对当前论文做六维审查：假设与符号、定理与证明对齐、关键依赖、跳跃或循环论证、特例检验、与已知文献的一致性。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Text("报告带有 [S#] 证据，只进入 AI 提案箱；接受后才会写入 notes/。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Section("特别焦点（可选）") {
                    TextField("例如：重点检查 Theorem 2.1 的 (3) → (4) 一步", text: $focus, axis: .vertical)
                        .lineLimit(2...5)
                }
                if !llmReady {
                    Section {
                        Label("尚未配置 AI 模型，请先到设置填入 LLM Base URL / API Key / Model。", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.orange)
                            .font(.footnote)
                    }
                }
                if let result {
                    Section("已生成") {
                        Label(result.targetRel, systemImage: "checkmark.circle")
                            .foregroundStyle(.green)
                        Text("请在「笔记」→「待审提案」中查看 diff 并接受或拒绝。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                if let errorMessage {
                    Section("失败") {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                Section {
                    Button {
                        Task { await runAudit() }
                    } label: {
                        HStack(spacing: 8) {
                            if running { ProgressView().controlSize(.small) }
                            Text(running ? "正在逐维度审查…" : "开始证明体检")
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(running || !llmReady)
                }
            }
            .navigationTitle("证明体检")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func runAudit() async {
        guard !running else { return }
        running = true
        errorMessage = nil
        defer { running = false }
        do {
            let trimmed = focus.trimmingCharacters(in: .whitespacesAndNewlines)
            let proposal = try await CoreService.proofAudit(
                rootPath: rootPath,
                rel: rel,
                focus: trimmed.isEmpty ? nil : trimmed
            )
            result = proposal
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
