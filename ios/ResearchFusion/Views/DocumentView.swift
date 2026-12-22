import SwiftUI
import PDFKit
import QuickLook

/// v0.8.2：文档页路径面包屑里「跳到同级目录」的导航值。
struct GalleryJump: Identifiable, Hashable {
    let rel: String
    var id: String { rel }
}

struct DocumentView: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.colorScheme) private var colorScheme
    let project: ResearchProject
    let file: FileNode
    /// v0.8.2：全局悬浮条（由 HomeView / 上层页面显式下发）。
    var padBar: PadBarChrome? = nil
    /// v0.8.2：侧栏开关。
    var padSidebar: PadSidebarControl? = nil

    @State private var content = ""
    @State private var savedContent = ""
    @State private var didLoadText = false
    @State private var isEditing = false
    /// Markdown 编辑侧的子模式：渲染查看当前草稿，或回到源码编辑。
    @State private var markdownEditMode: MarkdownEditMode = .code
    @State private var fileURL: URL?
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var savedNotice = false
    @State private var fontScale = 1.0
    /// 与桌面默认一致：Markdown 首次进入使用页面模式。
    @State private var isPaged = true
    @State private var isConverting = false
    @State private var conversionResult: PDFConvertResult?
    @State private var convertedDocument: DocumentRoute?
    @State private var citeDocument: DocumentRoute?
    @State private var isPullingCite = false
    /// v0.8.2：原生工具行 → WebView 阅读器（目录/跳页）的桥。
    @StateObject private var readerBridge = ReaderBridge()
    @State private var jumpPageText = "1"
    /// v0.8.2：目录索引（父目录 rel → 直接子条目），供路径面包屑弹出同级列表。
    @State private var directoryIndex: [String: [FileNode]] = [:]
    @State private var jumpedDocument: DocumentRoute?
    @State private var jumpedGallery: GalleryJump?
    /// v0.12.15：桌面产出的 OCR 质检报告（literature/<slug>/.rfocr.json），iOS 只读。
    @State private var ocrHealth: OcrHealthSidecar?
    @State private var showOcrSheet = false

    private var kind: DocumentKind { DocumentKind(filename: file.name) }
    private var hasChanges: Bool { content != savedContent }

    var body: some View {
        Group {
            if let loadError {
                ContentUnavailableView("无法打开文件", systemImage: "exclamationmark.doc", description: Text(loadError))
            } else {
                switch kind {
                case .markdown, .text:
                    textDocument
                case .pdf, .image, .other:
                    if let fileURL {
                        switch kind {
                        case .pdf: PDFDocumentView(url: fileURL).ignoresSafeArea(edges: .bottom)
                        case .image: ImageDocumentView(url: fileURL)
                        default: QuickLookDocumentView(url: fileURL).ignoresSafeArea(edges: .bottom)
                        }
                    } else {
                        ProgressView()
                    }
                }
            }
        }
        .navigationTitle(file.name)
        .navigationBarTitleDisplayMode(.inline)
        .overlay {
            if let padBar {
                PadBarHost(chrome: padBar)
            }
        }
        .modifier(PadSidebarToolbar(control: padSidebar))
        .task(id: file.relativePath) { loadOcrHealth() }
        .sheet(isPresented: $showOcrSheet) {
            if let ocrHealth {
                OcrHealthSheet(health: ocrHealth)
            }
        }
        .toolbar {
            if kind.supportsEditing && kind != .markdown {
                ToolbarItem(placement: .primaryAction) {
                    Button(isEditing ? "完成" : "编辑") {
                        if isEditing { save() }
                        isEditing.toggle()
                    }
                }
            }
            // v0.8.2：放大/缩小正文移入顶部控制行（见 safeAreaInset），导航栏不再放这两个次要项。
            if kind == .pdf {
                ToolbarItem(placement: .secondaryAction) {
                    Button { convertPDF() } label: { Label("转换 Markdown", systemImage: "doc.text.magnifyingglass") }
                        .disabled(isConverting)
                }
            }
            if let fileURL {
                ToolbarItem(placement: .secondaryAction) {
                    ShareLink(item: fileURL) { Label("分享文件", systemImage: "square.and.arrow.up") }
                }
            }
        }
        // v0.8.1：阅读/编辑、页面/连续控制条移到顶部（用户定案），
        // 底部让位给全局悬浮工具条，不再互相遮挡。
        // v0.8.2：胶囊改窄，并把「目录 / 第 n 页 / 跳转」并入同一行（用户定案），
        // WebView 内的旧工具行已在 MarkdownReaderView.didFinish 中隐藏。
        .safeAreaInset(edge: .top, spacing: 0) {
            if kind == .markdown && loadError == nil {
                // v0.8.2：控制行下方再加一行路径面包屑（每个节点可点，弹出同级条目供跳转）。
                VStack(spacing: 0) {
                HStack(spacing: 8) {
                // v0.8.2：目录最左、显示模式其次、页码跳转最右（用户定案）。
                compactCapsuleButton("目录") { readerBridge.toggleOutline() }
                    .accessibilityLabel("打开目录")

                compactSegmented(["阅读", "编辑"], selected: isEditing ? 1 : 0) { index in
                    let editing = index == 1
                    if isEditing && !editing { save() }
                    isEditing = editing
                }
                .accessibilityLabel("阅读或编辑模式")

                if isEditing {
                    compactSegmented(
                        ["渲染", "代码"],
                        selected: markdownEditMode == .rendered ? 0 : 1
                    ) { index in
                        markdownEditMode = index == 1 ? .code : .rendered
                    }
                    .accessibilityLabel("渲染或代码编辑模式")
                } else {
                    compactSegmented(["页面", "连续"], selected: isPaged ? 0 : 1) { index in
                        isPaged = index == 0
                    }
                    .accessibilityLabel("页面或连续阅读模式")
                }

                Spacer(minLength: 0)

                // v0.8.2：放大/缩小正文并入本行（用户定案），放在左右两组控件之间居中。
                if !isEditing {
                    HStack(spacing: 0) {
                        zoomButton("textformat.size.smaller", label: "缩小正文") {
                            fontScale = max(0.8, fontScale - 0.1)
                        }
                        zoomButton("textformat.size.larger", label: "放大正文") {
                            fontScale = min(1.6, fontScale + 0.1)
                        }
                    }
                    .padding(2)
                    .background(Color(uiColor: .tertiarySystemFill), in: Capsule())

                    Spacer(minLength: 0)

                    if isPaged {
                        HStack(spacing: 4) {
                        Text("第")
                        TextField("1", text: $jumpPageText)
                            .keyboardType(.numberPad)
                            .multilineTextAlignment(.center)
                            .textFieldStyle(.plain)
                            .frame(width: 34)
                        Text("页")
                        Button("跳转") {
                            if let page = Int(jumpPageText), page > 0 {
                                readerBridge.jump(toPage: page)
                            }
                        }
                        .font(.system(size: 12, weight: .semibold))
                    }
                    .font(.system(size: 12))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)

                Divider()
                breadcrumbBar
                }
                .background(.bar)
            }
        }
        .navigationDestination(item: $convertedDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        .navigationDestination(item: $citeDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        // v0.8.2：路径面包屑跳转（同级文件推文档页，同级目录推子目录画廊）。
        .navigationDestination(item: $jumpedDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        .navigationDestination(item: $jumpedGallery) { jump in
            SubdirGalleryView(projectID: project.id, dirRel: jump.rel, padBar: padBar, padSidebar: padSidebar)
        }
        .task { await load() }
        .task(id: file.relativePath) { buildDirectoryIndex() }
        // v0.12.39：把未保存改动报给 store，自动拉取会跳过这个文件，不覆盖正在编辑的内容。
        .onChange(of: hasChanges) { _, dirty in
            store.setUnsavedFile(
                projectID: project.id, relativePath: file.relativePath, unsaved: dirty
            )
        }
        .onDisappear {
            store.setUnsavedFile(
                projectID: project.id, relativePath: file.relativePath, unsaved: false
            )
        }
        .alert("操作未完成", isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
        .alert("PDF 转换完成", isPresented: Binding(get: { conversionResult != nil }, set: { if !$0 { conversionResult = nil } })) {
            Button("打开 Markdown") {
                if let result = conversionResult {
                    let file = FileNode(
                        relativePath: result.mdPath,
                        name: URL(fileURLWithPath: result.mdPath).lastPathComponent,
                        isDirectory: false,
                        children: nil
                    )
                    convertedDocument = DocumentRoute(project: project, file: file)
                }
                conversionResult = nil
            }
            Button("留在 PDF", role: .cancel) { conversionResult = nil }
        } message: {
            if let result = conversionResult {
                Text("共 \(result.pages) 页，识别 \(result.textChars) 个字符、\(result.images) 张图片。分页和引用已按桌面管线处理。")
            }
        }
        .overlay(alignment: .bottom) {
            if savedNotice {
                Label("已保存", systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.bottom, 16)
                    .task {
                        try? await Task.sleep(for: .seconds(2))
                        savedNotice = false
                    }
            }
        }
        .overlay {
            if isConverting {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("SoMark 云端解析中…")
                    Text("之后将自动重建分页、front matter 和引用")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .padding(22)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
            }
        }
    }

    @ViewBuilder
    private var textDocument: some View {
        if isEditing && markdownEditMode == .code {
            TextEditor(text: $content)
                .font(.system(.body, design: .monospaced))
                .scrollContentBackground(.hidden)
                .padding(12)
                .background(Color(uiColor: .systemBackground))
                .toolbar {
                    ToolbarItemGroup(placement: .keyboard) {
                        if hasChanges { Text("有未保存改动").font(.caption).foregroundStyle(.secondary) }
                        Spacer()
                        Button("保存") { save() }
                    }
                }
        } else if kind == .markdown, !didLoadText {
            ProgressView("正在加载笔记…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(uiColor: .systemBackground))
        } else if kind == .markdown, let root = try? store.repository.rootURL(for: project) {
            MarkdownReaderView(
                source: content,
                projectRoot: root,
                baseRel: file.relativePath,
                dark: colorScheme == .dark,
                fontScale: fontScale,
                // 编辑侧的“渲染”是草稿预览，使用连续阅读面；真正的分页/连续仍是阅读侧子模式。
                paged: isEditing ? false : isPaged,
                originalPDFURL: store.repository.originalPDF(project: project, file: file),
                onCite: openCite,
                bridge: readerBridge
            )
            .ignoresSafeArea(edges: .bottom)
        } else {
            ScrollView {
                Text(content)
                    .font(.system(.body, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            .background(Color(uiColor: .systemBackground))
        }
    }

    /// v0.8.2：窄胶囊分段控件（阅读/编辑、页面/连续等），为同一行腾出空间。
    // MARK: - v0.8.2 路径面包屑（项目名 › 一级 › … › 当前文件）

    private struct BreadcrumbNode {
        let name: String
        let rel: String
    }

    private var breadcrumbNodes: [BreadcrumbNode] {
        let comps = file.relativePath.split(separator: "/").map(String.init)
        var acc = ""
        return comps.map { comp in
            acc = acc.isEmpty ? comp : acc + "/" + comp
            return BreadcrumbNode(name: comp, rel: acc)
        }
    }

    private func parentRel(of rel: String) -> String {
        guard let idx = rel.lastIndex(of: "/") else { return "" }
        return String(rel[..<idx])
    }

    private var breadcrumbBar: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    breadcrumbMenu(name: project.name, rel: "")
                    ForEach(breadcrumbNodes, id: \.rel) { node in
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary)
                        breadcrumbMenu(name: node.name, rel: node.rel)
                    }
                }
            }
            if kind == .markdown, let ocrHealth {
                Button { showOcrSheet = true } label: {
                    HStack(spacing: 4) {
                        Circle()
                            .fill(ocrStatusColor(ocrHealth.status))
                            .frame(width: 6, height: 6)
                        Text("OCR")
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(.quaternary.opacity(0.6), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("OCR 质检")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
    }

    /// literature/<slug>/ 下的文档才关联 OCR 质检报告。
    private var ocrDirectoryRel: String? {
        let comps = file.relativePath.split(separator: "/").map(String.init)
        guard comps.count >= 3, comps[0] == "literature" else { return nil }
        return "literature/\(comps[1])"
    }

    private func loadOcrHealth() {
        guard let dir = ocrDirectoryRel else {
            ocrHealth = nil
            return
        }
        ocrHealth = store.repository.readOcrHealth(project: project, directoryRel: dir)
    }

    private func ocrStatusColor(_ status: String?) -> Color {
        switch status ?? "" {
        case "ok": return .green
        case "warn": return .orange
        case "fail": return .red
        case "degraded": return .gray
        default: return .gray
        }
    }

    /// 每个路径节点点开＝该节点父目录下的同级条目（排除自己），点条目跳转。
    private func breadcrumbMenu(name: String, rel: String) -> some View {
        let parent = parentRel(of: rel)
        // v0.8.2：排除被点的节点自己，也排除当前正在打开的文档（避免在列表里看到自己）。
        let siblings = (directoryIndex[parent] ?? []).filter {
            $0.relativePath != rel && $0.relativePath != file.relativePath
        }
        let isCurrent = rel == file.relativePath
        return Menu {
            if siblings.isEmpty {
                Text("没有同级条目")
            } else {
                ForEach(siblings) { node in
                    Button {
                        if node.isDirectory {
                            jumpedGallery = GalleryJump(rel: node.relativePath)
                        } else {
                            jumpedDocument = DocumentRoute(project: project, file: node)
                        }
                    } label: {
                        Label(
                            node.isDirectory ? node.bundleDisplayName : node.name,
                            systemImage: node.symbol
                        )
                    }
                }
            }
        } label: {
            HStack(spacing: 2) {
                Text(name)
                    .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .foregroundStyle(isCurrent ? Color.primary : Color.secondary)
        }
    }

    private func buildDirectoryIndex() {
        guard let tree = try? store.repository.scan(project: project) else { return }
        var index: [String: [FileNode]] = [:]
        func walk(_ nodes: [FileNode], dir: String) {
            index[dir] = nodes
            for node in nodes where node.isDirectory {
                walk(node.children ?? [], dir: node.relativePath)
            }
        }
        walk(tree, dir: "")
        directoryIndex = index
    }

    /// v0.8.2：顶部控制行里的字号按钮（缩小/放大正文）。
    private func zoomButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .medium))
                .frame(width: 30, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func compactSegmented(
        _ titles: [String],
        selected: Int,
        onSelect: @escaping (Int) -> Void
    ) -> some View {
        HStack(spacing: 0) {
            ForEach(titles.indices, id: \.self) { index in
                Button {
                    onSelect(index)
                } label: {
                    Text(titles[index])
                        .font(.system(size: 12, weight: index == selected ? .semibold : .regular))
                        .foregroundStyle(index == selected ? Color.primary : Color.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            index == selected ? Color(uiColor: .systemBackground) : Color.clear,
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(2)
        .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
    }

    private func compactCapsuleButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
        }
        .buttonStyle(.plain)
    }

    /// v0.6.0：点 @引文 → 本地 literature/<slug>/ 直接打开；没有则查 Zotero 并自动拉取（PDF→Markdown）后打开
    private func openCite(_ slug: String) {
        if let node = try? store.repository.citePaper(project: project, slug: slug) {
            store.recordPageOpen(project: project, file: node)
            citeDocument = DocumentRoute(project: project, file: node)
            return
        }
        guard !isPullingCite else { return }
        isPullingCite = true
        store.notice = "正在从 Zotero 拉取 @\(slug)…"
        Task {
            defer { isPullingCite = false }
            do {
                guard let item = try await CoreService.zoteroLookup(
                    configuration: AppSettings.zoteroConfiguration,
                    slug: slug
                ) else {
                    store.notice = "Zotero 中未找到 @\(slug) 对应条目"
                    return
                }
                let result = try await CoreService.importZotero(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.zoteroConfiguration,
                    key: item.key
                )
                store.rebuildIndex(for: project)
                let file = FileNode(
                    relativePath: result.relPaper,
                    name: URL(fileURLWithPath: result.relPaper).lastPathComponent,
                    isDirectory: false,
                    children: nil
                )
                store.recordPageOpen(project: project, file: file)
                citeDocument = DocumentRoute(project: project, file: file)
                store.notice = "已从 Zotero 拉取：\(result.relDir)"
            } catch {
                store.notice = "拉取 @\(slug) 失败：\(error.localizedDescription)"
            }
        }
    }

    private func load() async {
        store.recordPageOpen(project: project, file: file)
        do {
            fileURL = try store.repository.fileURL(project: project, file: file)
            if kind.supportsEditing {
                let repository = store.repository
                let project = self.project
                let file = self.file
                let text = try await Task.detached(priority: .userInitiated) {
                    try repository.readText(project: project, file: file)
                }.value
                content = text
                savedContent = text
                didLoadText = true
            }
            loadError = nil
        } catch {
            didLoadText = true
            loadError = error.localizedDescription
        }
    }

    private func save() {
        let submitted = content
        Task {
            do {
                let saved = try await CoreService.saveText(
                    project: project,
                    file: file,
                    repository: store.repository,
                    content: submitted
                )
                // 共享核心可能为 notes/ 补入 refs；只有用户未继续键入时才替换编辑器文本。
                if content == submitted { content = saved }
                savedContent = saved
                savedNotice = true
                store.rebuildIndex(for: project)
            } catch {
                loadError = error.localizedDescription
            }
        }
    }

    private func convertPDF() {
        guard kind == .pdf, !isConverting else { return }
        isConverting = true
        actionError = nil
        Task {
            do {
                conversionResult = try await CoreService.convertPDF(
                    project: project,
                    file: file,
                    repository: store.repository,
                    configuration: AppSettings.oxrConfiguration
                )
                store.rebuildIndex(for: project)
            } catch {
                actionError = error.localizedDescription
            }
            isConverting = false
        }
    }
}

private enum MarkdownEditMode: Hashable {
    case rendered
    case code
}

private enum DocumentKind {
    case markdown, text, pdf, image, other

    init(filename: String) {
        switch filename.pathExtension.lowercased() {
        case "md": self = .markdown
        case "txt", "bib", "tex", "json", "yaml", "yml", "log": self = .text
        case "pdf": self = .pdf
        case "png", "jpg", "jpeg", "heic", "gif", "webp": self = .image
        default: self = .other
        }
    }

    var supportsEditing: Bool { self == .markdown || self == .text }
}

private struct PDFDocumentView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.document = PDFDocument(url: url)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        if view.document?.documentURL != url { view.document = PDFDocument(url: url) }
    }
}

private struct ImageDocumentView: View {
    let url: URL
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1

    var body: some View {
        GeometryReader { proxy in
            ScrollView([.horizontal, .vertical]) {
                if let data = try? Data(contentsOf: url), let image = UIImage(data: data) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(width: proxy.size.width * scale)
                        .padding(scale > 1 ? 20 : 0)
                } else {
                    ContentUnavailableView("图片解码失败", systemImage: "photo")
                }
            }
            .gesture(
                MagnifyGesture()
                    .onChanged { value in scale = min(max(lastScale * value.magnification, 1), 6) }
                    .onEnded { _ in lastScale = scale }
            )
            .onTapGesture(count: 2) {
                withAnimation { scale = scale > 1 ? 1 : 2; lastScale = scale }
            }
        }
        .background(Color(uiColor: .systemBackground))
    }
}

private struct QuickLookDocumentView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        controller.reloadData()
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

/// v0.12.15：OCR 质检报告只读详情（桌面转换生成，随 WebDAV 同步到 iPad/iPhone）。
private struct OcrHealthSheet: View {
    let health: OcrHealthSidecar
    @Environment(\.dismiss) private var dismiss

    private var statusLabel: String {
        switch health.status ?? "" {
        case "ok": return "正常"
        case "warn": return "注意"
        case "fail": return "失败"
        case "degraded": return "降级"
        default: return "未知"
        }
    }

    private var statusColor: Color {
        switch health.status ?? "" {
        case "ok": return .green
        case "warn": return .orange
        case "fail": return .red
        default: return .gray
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("概览") {
                    LabeledContent("状态") {
                        HStack(spacing: 6) {
                            Circle().fill(statusColor).frame(width: 7, height: 7)
                            Text(statusLabel)
                        }
                    }
                    if let pdf = health.pdf {
                        LabeledContent("PDF", value: "\(pdf.pages ?? 0) 页 · \((pdf.hasTextLayer ?? true) ? "有文本层" : "无文本层")")
                    }
                    if let coverage = health.coverage {
                        LabeledContent("覆盖率", value: String(format: "%.1f%%", (coverage.overall ?? 0) * 100))
                    }
                    if let provider = health.provider, (provider.total ?? 0) > 0 {
                        LabeledContent("Provider", value: "\((provider.source ?? "").uppercased()) · \(provider.total ?? 0) 块 · \(provider.withBbox ?? 0) 含坐标")
                    }
                    if let order = health.order, (order.pagesChecked ?? 0) > 0 {
                        LabeledContent("阅读序", value: "\(order.pagesChecked ?? 0) 页 · 双栏 \(order.twoColumnPages ?? 0) · 倒退 \(order.backwardJumps ?? 0)")
                    }
                }
                if let structure = health.structure {
                    Section("结构") {
                        LabeledContent("标题 / 公式", value: "\(structure.headings ?? 0) / \(structure.formulas ?? 0)")
                        LabeledContent("表格 / 图注", value: "\(structure.tables ?? 0) / \(structure.figureCaptions ?? 0)")
                    }
                }
                if let captions = health.captions, (captions.figures ?? 0) + (captions.tables ?? 0) > 0 {
                    Section("图注") {
                        LabeledContent("图 / 表", value: "\(captions.figures ?? 0) / \(captions.tables ?? 0)")
                        LabeledContent("配对", value: "\(captions.matched ?? 0)（未配对 \(captions.unmatched?.count ?? 0)）")
                        if let without = captions.objectsWithoutCaption, without > 0 {
                            LabeledContent("无图注对象", value: "\(without)")
                        }
                    }
                }
                if let chrome = health.chrome, (chrome.headerFooterBlocks ?? 0) > 0 {
                    Section("页眉页脚") {
                        LabeledContent("Provider 块", value: "\(chrome.headerFooterBlocks ?? 0)")
                        LabeledContent("残留", value: "\(chrome.leftovers?.count ?? 0) 行")
                    }
                }
                if let warnings = health.warnings, !warnings.isEmpty {
                    Section("警告") {
                        ForEach(warnings) { warning in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(warning.detail ?? warning.code)
                                    .font(.footnote)
                                if let page = warning.page {
                                    Text("第 \(page) 页")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }
                if let updated = health.updatedAt {
                    Section {
                        Text("报告更新：\(updated)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("OCR 质检")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .presentationDetents([.medium, .large])
        }
    }
}
