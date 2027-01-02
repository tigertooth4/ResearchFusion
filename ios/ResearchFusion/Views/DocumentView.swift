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
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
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
    @State private var currentPage = 1
    @State private var totalPages = 1
    /// v0.8.2：目录索引（父目录 rel → 直接子条目），供路径面包屑弹出同级列表。
    @State private var directoryIndex: [String: [FileNode]] = [:]
    @State private var jumpedDocument: DocumentRoute?
    @State private var jumpedGallery: GalleryJump?
    /// v0.12.15：桌面产出的 OCR 质检报告（literature/<slug>/.rfocr.json），iOS 只读。
    @State private var ocrHealth: OcrHealthSidecar?
    @State private var showOcrSheet = false
    /// v0.9.1：iPad 笔记抽屉（待回答 / 待审提案 / 锚点漂移 / 全部）。
    @State private var showNoteDrawer = false
    /// v0.9.1：Proof Audit（六维证明体检 → AI 提案）。
    @State private var showProofAudit = false
    /// v0.9.2（Phase 2 / M2）：研究台（对照矩阵 / 阅读路径 / 研究看板）与原页灯箱。
    @State private var showResearchHub = false
    @State private var originalPageRequest: M2OriginalPageRequest?
    /// v0.9.19：桌面 v0.15.0 / v0.16.0 的文献研究工具。
    @State private var showCitationVerify = false
    @State private var showSmartLitSearch = false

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
        .sheet(isPresented: $showNoteDrawer) {
            if let root = try? store.repository.rootURL(for: project) {
                NoteDrawerView(rootPath: root.path, rel: file.relativePath) { anchor in
                    showNoteDrawer = false
                    // 等 sheet 收起后再调用 WebView，保证阅读器可见且能滚到目标位置。
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                        readerBridge.jump(toAnchor: anchor)
                    }
                }
            } else {
                ContentUnavailableView("无法读取项目目录", systemImage: "folder.badge.questionmark")
            }
        }
        .sheet(isPresented: $showProofAudit) {
            if let root = try? store.repository.rootURL(for: project) {
                ProofAuditView(rootPath: root.path, rel: file.relativePath)
            } else {
                ContentUnavailableView("无法读取项目目录", systemImage: "folder.badge.questionmark")
            }
        }
        .sheet(isPresented: $showResearchHub) {
            if let root = try? store.repository.rootURL(for: project) {
                ResearchHubView(rootURL: root) { rel, anchor in
                    showResearchHub = false
                    // sheet 完全收起后再导航，避免 presentation 冲突。
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                        openResearchSource(rel: rel, anchor: anchor)
                    }
                }
            } else {
                ContentUnavailableView("无法读取项目目录", systemImage: "folder.badge.questionmark")
            }
        }
        .sheet(item: $originalPageRequest) { request in
            M2OriginalPageLightbox(request: request)
        }
        .sheet(isPresented: $showCitationVerify) {
            CitationVerifySheet(initialReferences: CitationReferenceExtractor.references(from: content))
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(RFTheme.canvas)
        }
        .sheet(isPresented: $showSmartLitSearch) {
            SmartLitSearchSheet()
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .presentationBackground(RFTheme.canvas)
        }
        .onReceive(NotificationCenter.default.publisher(for: .padOriginalPageRequest)) { note in
            guard let raw = note.userInfo?["page"] as? Int ?? (note.userInfo?["page"] as? NSNumber)?.intValue else { return }
            guard let pdf = store.repository.originalPDF(project: project, file: file) else {
                actionError = "当前文档没有可用的原 PDF，无法打开原页灯箱。"
                return
            }
            let quote = (note.userInfo?["quote"] as? String) ?? ""
            let root = try? store.repository.rootURL(for: project)
            let dirRel = (file.relativePath as NSString).deletingLastPathComponent
            originalPageRequest = M2OriginalPageRequest(
                page: raw, quote: quote, pdfURL: pdf,
                bundleURL: root?.appendingPathComponent(dirRel)
            )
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
            if kind == .markdown {
                ToolbarItem(placement: .secondaryAction) {
                    Menu {
                        Button { showCitationVerify = true } label: {
                            Label("引用核验当前文档", systemImage: "checkmark.seal")
                        }
                        Button { showSmartLitSearch = true } label: {
                            Label("问题驱动文献检索…", systemImage: "text.magnifyingglass")
                        }
                    } label: {
                        Label("研究工具", systemImage: "sparkles")
                    }
                    .accessibilityLabel("研究工具")
                }
            }
        }
        // v0.8.1：阅读/编辑、页面/连续控制条移到顶部（用户定案），
        // 底部让位给全局悬浮工具条，不再互相遮挡。
        // v0.8.2：胶囊改窄，并把「目录 / 第 n 页 / 跳转」并入同一行（用户定案），
        // WebView 内的旧工具行已在 MarkdownReaderView.didFinish 中隐藏。
        .safeAreaInset(edge: .top, spacing: 0) {
            let compact = horizontalSizeClass == .compact
            if kind == .markdown && loadError == nil {
                // v0.8.2：控制行下方再加一行路径面包屑（每个节点可点，弹出同级条目供跳转）。
                VStack(spacing: 0) {
                HStack(spacing: compact ? 4 : 8) {
                // v0.8.2：目录最左、显示模式其次、页码跳转最右（用户定案）。
                compactCapsuleButton("目录", symbol: "list.bullet.indent") { readerBridge.toggleOutline() }
                    .accessibilityLabel("打开目录")
                compactCapsuleButton("笔记", symbol: "note.text") { showNoteDrawer = true }
                    .accessibilityLabel("打开笔记抽屉")
                compactCapsuleButton("研究", symbol: "square.grid.2x2") { showResearchHub = true }
                    .accessibilityLabel("打开研究台：对照矩阵、阅读路径、研究看板")
                if kind == .markdown && file.relativePath.hasPrefix("literature/") {
                    compactCapsuleButton("体检", symbol: "stethoscope") { showProofAudit = true }
                        .accessibilityLabel("打开证明体检")
                }

                compactSegmented(
                    ["阅读", "编辑"],
                    symbols: ["book", "pencil"],
                    selected: isEditing ? 1 : 0
                ) { index in
                    let editing = index == 1
                    if isEditing && !editing { save() }
                    isEditing = editing
                }
                .accessibilityLabel("阅读或编辑模式")

                if isEditing {
                    compactSegmented(
                        ["渲染", "代码"],
                        symbols: ["eye", "chevron.left.forwardslash.chevron.right"],
                        selected: markdownEditMode == .rendered ? 0 : 1
                    ) { index in
                        markdownEditMode = index == 1 ? .code : .rendered
                    }
                    .accessibilityLabel("渲染或代码编辑模式")
                } else {
                    compactSegmented(
                        ["页面", "连续"],
                        symbols: ["book.pages", "text.alignleft"],
                        selected: isPaged ? 0 : 1
                    ) { index in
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
                    .background(RFTheme.fill, in: Capsule())

                    Spacer(minLength: 0)

                    if isPaged {
                        HStack(spacing: compact ? 2 : 4) {
                            Button {
                                let target = max(1, currentPage - 1)
                                jumpPageText = String(target)
                                readerBridge.jump(toPage: target)
                            } label: {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 12, weight: .semibold))
                                    .frame(width: 26, height: 26)
                                    .contentShape(Rectangle())
                            }
                            .disabled(currentPage <= 1)
                            .accessibilityLabel("上一页")
                            if !compact { Text("第") }
                            TextField("1", text: $jumpPageText)
                                .keyboardType(.numberPad)
                                .multilineTextAlignment(.center)
                                .textFieldStyle(.plain)
                                .frame(width: compact ? 26 : 34)
                                .onSubmit {
                                    if let page = Int(jumpPageText), page > 0 {
                                        readerBridge.jump(toPage: page)
                                    }
                                }
                            if !compact { Text("页") }
                            Button {
                                // 输入了不同页码则跳过去；否则翻到下一页（右上角翻页按钮）
                                let typed = Int(jumpPageText).map { max(1, $0) } ?? currentPage
                                let target = typed != currentPage ? min(max(1, totalPages), typed) : min(max(1, totalPages), currentPage + 1)
                                jumpPageText = String(target)
                                readerBridge.jump(toPage: target)
                            } label: {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .frame(width: 26, height: 26)
                                    .contentShape(Rectangle())
                            }
                            .disabled(currentPage >= totalPages && (Int(jumpPageText) ?? currentPage) == currentPage)
                            .accessibilityLabel("下一页")
                        }
                        .font(.system(size: 12))
                        .padding(.horizontal, compact ? 4 : 6)
                        .padding(.vertical, 2)
                        .background(RFTheme.fill, in: Capsule())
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
        .task {
            await load()
            // v0.9.2：从研究台跳转到另一篇文献时，等新阅读器挂载后再定位锚点。
            if let anchor = M2PendingJump.shared.pending.removeValue(forKey: file.relativePath) {
                try? await Task.sleep(nanoseconds: 700_000_000)
                readerBridge.jump(toAnchor: anchor)
            }
        }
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
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxl))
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
                .background(RFTheme.canvas)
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
                .background(RFTheme.canvas)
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
                bridge: readerBridge,
                onPageChange: { page, count in
                    currentPage = max(1, page)
                    totalPages = max(1, count)
                    jumpPageText = String(max(1, page))
                }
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
            .background(RFTheme.canvas)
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
            if horizontalSizeClass == .compact && breadcrumbNodes.count > 2,
               let last = breadcrumbNodes.last {
                // iPhone：只看项目与当前文件，中间路径用省略号菜单收纳。
                HStack(spacing: 4) {
                    breadcrumbMenu(name: project.name, rel: "")
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    compactBreadcrumbMenu(Array(breadcrumbNodes.dropLast()))
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                    breadcrumbMenu(name: last.name, rel: last.rel)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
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

    /// iPhone 紧凑面包屑里被省略的中间层级菜单（点层级打开该目录画廊）。
    private func compactBreadcrumbMenu(_ nodes: [BreadcrumbNode]) -> some View {
        Menu {
            ForEach(nodes, id: \.rel) { node in
                Button {
                    if let item = directoryIndex[parentRel(of: node.rel)]?.first(where: { $0.relativePath == node.rel }),
                       !item.isDirectory {
                        jumpedDocument = DocumentRoute(project: project, file: item)
                    } else {
                        jumpedGallery = GalleryJump(rel: node.rel)
                    }
                } label: {
                    Text(node.name)
                }
            }
        } label: {
            Text("…")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 2)
        }
        .accessibilityLabel("展开中间路径")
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
                    .truncationMode(.middle)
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
                .frame(width: horizontalSizeClass == .compact ? 26 : 30, height: 22)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func compactSegmented(
        _ titles: [String],
        symbols: [String] = [],
        selected: Int,
        onSelect: @escaping (Int) -> Void
    ) -> some View {
        let useIcons = symbols.count == titles.count
        return HStack(spacing: 0) {
            ForEach(titles.indices, id: \.self) { index in
                Button {
                    onSelect(index)
                } label: {
                    Group {
                        if useIcons {
                            Image(systemName: symbols[index])
                                .font(.system(size: 13, weight: index == selected ? .semibold : .regular))
                                .frame(width: 24, height: 22)
                        } else {
                            Text(titles[index])
                                .font(.system(size: 12, weight: index == selected ? .semibold : .regular))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                        }
                    }
                    .foregroundStyle(index == selected ? Color.primary : Color.secondary)
                    .background(
                        index == selected ? RFTheme.canvas : Color.clear,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(titles[index])
            }
        }
        .padding(2)
        .background(RFTheme.fill, in: Capsule())
    }

    private func compactCapsuleButton(
        _ title: String,
        symbol: String? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Group {
                if let symbol {
                    Image(systemName: symbol)
                        .font(.system(size: 13, weight: .medium))
                        .frame(width: 24, height: 22)
                } else {
                    Text(title)
                        .font(.system(size: 12, weight: .medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                }
            }
            .background(RFTheme.fill, in: Capsule())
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
        .background(RFTheme.canvas)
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

// MARK: - v0.9.2（Phase 2 / M2）：iPad 研究台

/// 跨文档跳转：研究台点一条笔记/文献，先在队列登记锚点，等目标 DocumentView 的 `.task` 挂载后再通知阅读器。
final class M2PendingJump {
    static let shared = M2PendingJump()
    var pending: [String: String] = [:]
}

struct M2OriginalPageRequest: Identifiable {
    let id = UUID()
    let page: Int
    let quote: String
    let pdfURL: URL
    let bundleURL: URL?
}

extension Notification.Name {
    static let padOriginalPageRequest = Notification.Name("rf.padOriginalPageRequest")
}

private let m2MatrixStart = "<!-- rf:topic-matrix:start -->"
private let m2MatrixEnd = "<!-- rf:topic-matrix:end -->"
private let m2LifeStart = "<!-- rf:lifecycle-log:start -->"
private let m2LifeEnd = "<!-- rf:lifecycle-log:end -->"
private let m2Statuses = ["proposed", "active", "falsified", "archived"]
private let m2EdgeKinds = ["prerequisite", "extends", "contradicts", "compares"]

private func m2StatusLabel(_ status: String) -> String {
    switch status {
    case "proposed": return "待检验"
    case "active": return "进行中"
    case "falsified": return "已否证"
    case "archived": return "已归档"
    default: return status
    }
}

private func m2TypeLabel(_ type: String) -> String {
    switch type {
    case "topic": return "主题"
    case "question": return "问题"
    case "hypothesis": return "假设"
    default: return type
    }
}

private func m2EdgeLabel(_ kind: String) -> String {
    switch kind {
    case "prerequisite": return "前置"
    case "extends": return "推进"
    case "contradicts": return "对立"
    case "compares": return "对照"
    default: return kind
    }
}

private func m2Normalized(_ text: String) -> String {
    text.replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
}

private func m2ReadText(_ url: URL) -> String {
    m2Normalized((try? String(contentsOf: url, encoding: .utf8)) ?? "")
}

private func m2RelativePath(_ url: URL, root: URL) -> String? {
    let path = url.standardizedFileURL.path
    let base = root.standardizedFileURL.path
    let prefix = base.hasSuffix("/") ? base : base + "/"
    guard path.hasPrefix(prefix) else { return nil }
    return String(path.dropFirst(prefix.count))
}

private func m2MarkdownFiles(in dir: URL) -> [URL] {
    let fm = FileManager.default
    guard let enumerator = fm.enumerator(
        at: dir,
        includingPropertiesForKeys: [.isRegularFileKey],
        options: [.skipsHiddenFiles]
    ) else { return [] }
    var out: [URL] = []
    for case let url as URL in enumerator {
        guard url.pathExtension.lowercased() == "md" else { continue }
        if (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true {
            out.append(url)
        }
    }
    return out.sorted { $0.path < $1.path }
}

private func m2FrontMatter(_ text: String) -> [String: String] {
    let lines = text.components(separatedBy: "\n")
    guard lines.first?.trimmingCharacters(in: .whitespaces) == "---" else { return [:] }
    var out: [String: String] = [:]
    for line in lines.dropFirst() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed == "---" { break }
        guard let colon = trimmed.firstIndex(of: ":") else { continue }
        let key = trimmed[..<colon].trimmingCharacters(in: .whitespaces)
        var value = trimmed[trimmed.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        if value.hasPrefix("\"") && value.hasSuffix("\"") && value.count >= 2 {
            value = String(value.dropFirst().dropLast())
        }
        out[key] = value
    }
    return out
}

private func m2Title(_ text: String, fallback: String) -> String {
    if let title = m2FrontMatter(text)["title"], !title.isEmpty { return title }
    for line in text.components(separatedBy: "\n") {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("# ") {
            let value = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
            if !value.isEmpty { return value }
        }
    }
    return fallback
}

private func m2StripCodeAndCitation(_ md: String) -> [String] {
    func replace(_ pattern: String, _ text: String) -> String {
        guard let re = try? NSRegularExpression(pattern: pattern) else { return text }
        let range = NSRange(text.startIndex..., in: text)
        return re.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: " ")
    }
    var body = replace("```[\\s\\S]*?```", md)
    body = replace("`[^`\\n]*`", body)
    let chars = Array(body)
    var out: [String] = []
    var seen = Set<String>()
    var i = 0
    while i < chars.count {
        if chars[i] == "@" {
            let prev = i > 0 ? chars[i - 1] : " "
            if !(prev.isLetter || prev.isNumber || prev == "_") {
                var j = i + 1
                var slug = ""
                while j < chars.count {
                    let c = chars[j]
                    if c.isLetter || c.isNumber || c == "." || c == "-" || c == "_" {
                        slug.append(c); j += 1
                    } else { break }
                }
                while slug.hasSuffix(".") { slug.removeLast() }
                if let first = slug.first, first.isLetter || first.isNumber, seen.insert(slug).inserted {
                    out.append(slug)
                }
                i = j
                continue
            }
        }
        i += 1
    }
    return out
}

private struct M2LitEntry {
    let slug: String
    let rel: String
    let title: String
    let text: String
}

private func m2LoadLiterature(root: URL) -> [M2LitEntry] {
    let fm = FileManager.default
    let litDir = root.appendingPathComponent("literature")
    let dirs = (try? fm.contentsOfDirectory(
        at: litDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]
    )) ?? []
    var out: [M2LitEntry] = []
    for dir in dirs {
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else { continue }
        let slug = dir.lastPathComponent
        let files = m2MarkdownFiles(in: dir)
        guard !files.isEmpty else { continue }
        let preferred = files.first {
            $0.lastPathComponent.lowercased() == "\(slug.lowercased())-fusion.md"
        } ?? files.first {
            let n = $0.lastPathComponent.lowercased()
            return n == "paper.md" || n == "note.md"
        } ?? files[0]
        guard let rel = m2RelativePath(preferred, root: root) else { continue }
        let text = m2ReadText(preferred)
        out.append(M2LitEntry(slug: slug, rel: rel, title: m2Title(text, fallback: slug), text: text))
    }
    return out.sorted { $0.slug < $1.slug }
}

private struct M2TopicMatrix: Identifiable {
    let rel: String
    let title: String
    let rows: [[String]]
    var id: String { rel }
}

private func m2TableCells(_ line: String) -> [String] {
    var s = line.trimmingCharacters(in: .whitespaces)
    if s.hasPrefix("|") { s.removeFirst() }
    if s.hasSuffix("|") { s.removeLast() }
    var out: [String] = []
    var cur = ""
    var escaped = false
    for ch in s {
        if escaped {
            if ch != "|" { cur.append("\\") }
            cur.append(ch)
            escaped = false
        } else if ch == "\\" {
            escaped = true
        } else if ch == "|" {
            out.append(cur.trimmingCharacters(in: .whitespaces)); cur = ""
        } else {
            cur.append(ch)
        }
    }
    if escaped { cur.append("\\") }
    out.append(cur.trimmingCharacters(in: .whitespaces))
    return out
}

private func m2IsSeparatorRow(_ row: [String]) -> Bool {
    guard !row.isEmpty else { return false }
    return row.allSatisfy { cell in
        let t = cell.trimmingCharacters(in: .whitespaces)
        return !t.isEmpty && t.contains("-") && t.allSatisfy { $0 == "-" || $0 == ":" }
    }
}

private func m2LoadMatrices(root: URL) -> [M2TopicMatrix] {
    var out: [M2TopicMatrix] = []
    for url in m2MarkdownFiles(in: root.appendingPathComponent("notes")) {
        let text = m2ReadText(url)
        guard let s = text.range(of: m2MatrixStart),
              let e = text.range(of: m2MatrixEnd, range: s.upperBound..<text.endIndex) else { continue }
        let block = String(text[s.upperBound..<e.lowerBound])
        var rows = block.components(separatedBy: "\n")
            .filter { $0.contains("|") }
            .map { m2TableCells($0) }
        rows = rows.enumerated().filter { $0.offset == 0 || !m2IsSeparatorRow($0.element) }.map { $0.element }
        guard !rows.isEmpty else { continue }
        let rel = m2RelativePath(url, root: root) ?? url.lastPathComponent
        out.append(M2TopicMatrix(rel: rel, title: m2Title(text, fallback: url.lastPathComponent), rows: rows))
    }
    return out
}

private func m2AnchorFromMatrixCell(_ cell: String, slugRel: [String: String]) -> (rel: String, anchor: String?)? {
    if let open = cell.range(of: "]("), let close = cell[open.upperBound...].firstIndex(of: ")") {
        var href = String(cell[open.upperBound..<close]).trimmingCharacters(in: .whitespaces)
        if href.hasPrefix("<") && href.hasSuffix(">") && href.count >= 2 {
            href = String(href.dropFirst().dropLast())
        }
        if !href.isEmpty && !href.hasPrefix("http://") && !href.hasPrefix("https://") {
            let pieces = href.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false)
            var rel = String(pieces[0]).removingPercentEncoding ?? String(pieces[0])
            let anchor = pieces.count > 1 && !pieces[1].isEmpty ? String(pieces[1]) : nil
            if !rel.lowercased().hasSuffix(".md") { rel += ".md" }
            return (rel, anchor)
        }
    }
    guard let re = try? NSRegularExpression(
        pattern: "@([A-Za-z0-9][A-Za-z0-9_.-]*)(?:#([A-Za-z0-9_.:-]+))?"
    ) else { return nil }
    let ns = NSRange(cell.startIndex..., in: cell)
    guard let m = re.firstMatch(in: cell, options: [], range: ns),
          let r1 = Range(m.range(at: 1), in: cell) else { return nil }
    let slug = String(cell[r1])
    var anchor: String?
    if m.range(at: 2).location != NSNotFound, let r2 = Range(m.range(at: 2), in: cell) {
        anchor = String(cell[r2])
    }
    let rel = slugRel[slug] ?? "literature/\(slug)/\(slug)-fusion.md"
    return (rel, anchor)
}

private struct M2MatrixGrid: View {
    let matrix: M2TopicMatrix
    let slugRel: [String: String]
    let onOpen: (String, String?) -> Void
    private let widths: [CGFloat] = [150, 205, 175, 200, 185, 180, 175]

    var body: some View {
        let rows = matrix.rows
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { ri, row in
                HStack(alignment: .top, spacing: 0) {
                    ForEach(widths.indices, id: \.self) { ci in
                        let cell = ci < row.count ? row[ci] : ""
                        let link = ri == 0 ? nil : m2AnchorFromMatrixCell(cell, slugRel: slugRel)
                        let conflicted = ri > 0 && cell.contains("冲突")
                        Group {
                            if let link {
                                Button {
                                    onOpen(link.rel, link.anchor)
                                } label: {
                                    Text(cell)
                                        .font(.system(size: 12))
                                        .foregroundStyle(RFTheme.link)
                                        .underline()
                                        .frame(width: widths[ci], alignment: .leading)
                                        .padding(6)
                                }
                                .buttonStyle(.plain)
                            } else {
                                Text(cell)
                                    .font(.system(size: 12, weight: ri == 0 ? .semibold : .regular))
                                    .foregroundStyle(conflicted ? RFTheme.error : Color.primary)
                                    .frame(width: widths[ci], alignment: .leading)
                                    .padding(6)
                            }
                        }
                        .background(ri == 0
                            ? RFTheme.fill
                            : (conflicted ? RFTheme.error.opacity(0.10) : Color.clear))
                    }
                }
                Divider()
            }
        }
    }
}

private struct M2ReadingEdge: Codable, Hashable {
    let from: String
    let to: String
    let kind: String
}

private struct M2ReadingPathDecoded: Decodable {
    let order: [String]?
    let edges: [M2ReadingEdge]?
}

private struct M2ReadingPathPayload: Encodable {
    let version = 1
    let order: [String]
    let edges: [M2ReadingEdge]
}

private func m2ReadingCandidateEdges(_ literature: [M2LitEntry]) -> [M2ReadingEdge] {
    let known = Set(literature.map { $0.slug })
    var seen = Set<String>()
    var out: [M2ReadingEdge] = []
    for node in literature {
        for ref in m2StripCodeAndCitation(node.text) {
            guard known.contains(ref), ref != node.slug else { continue }
            let key = "\(ref)|\(node.slug)|prerequisite"
            if seen.insert(key).inserted {
                out.append(M2ReadingEdge(from: ref, to: node.slug, kind: "prerequisite"))
            }
        }
    }
    return out.sorted { "\($0.from)>\($0.to)" < "\($1.from)>\($1.to)" }
}

private func m2NormalizeReadingPath(
    _ saved: M2ReadingPathDecoded?, _ literature: [M2LitEntry]
) -> ([String], [M2ReadingEdge]) {
    let known = Set(literature.map { $0.slug })
    var order: [String] = []
    for slug in saved?.order ?? [] where known.contains(slug) && !order.contains(slug) {
        order.append(slug)
    }
    for node in literature where !order.contains(node.slug) {
        order.append(node.slug)
    }
    var edges: [M2ReadingEdge] = []
    for edge in saved?.edges ?? [] {
        guard known.contains(edge.from), known.contains(edge.to), edge.from != edge.to,
              m2EdgeKinds.contains(edge.kind), !edges.contains(edge) else { continue }
        edges.append(edge)
    }
    return (order, edges)
}

private struct M2ReadingGraphView: View {
    let nodes: [M2LitEntry]
    let order: [String]
    let edges: [M2ReadingEdge]

    var body: some View {
        let bySlug = Dictionary(uniqueKeysWithValues: nodes.map { ($0.slug, $0) })
        let ordered = order.compactMap { bySlug[$0] }
        GeometryReader { proxy in
            Canvas { context, size in
                let cols = max(1, Int(size.width / 170))
                let rows = max(1, (max(ordered.count, 1) + cols - 1) / cols)
                var pts: [String: CGPoint] = [:]
                for (i, n) in ordered.enumerated() {
                    let c = i % cols, r = i / cols
                    pts[n.slug] = CGPoint(
                        x: size.width * (CGFloat(c) + 0.5) / CGFloat(cols),
                        y: size.height * (CGFloat(r) + 0.5) / CGFloat(rows)
                    )
                }
                for edge in edges {
                    guard let a = pts[edge.from], let b = pts[edge.to] else { continue }
                    var path = Path()
                    path.move(to: a)
                    path.addLine(to: b)
                    context.stroke(path, with: .color(.secondary.opacity(0.30)), lineWidth: 1)
                }
                for (i, n) in ordered.enumerated() {
                    guard let p = pts[n.slug] else { continue }
                    let rect = CGRect(x: p.x - 72, y: p.y - 21, width: 144, height: 42)
                    context.fill(
                        Path(roundedRect: rect, cornerRadius: RFTheme.Radius.md),
                        with: .color(RFTheme.surface)
                    )
                    context.stroke(
                        Path(roundedRect: rect, cornerRadius: RFTheme.Radius.md),
                        with: .color(.secondary.opacity(0.35)), lineWidth: 0.7
                    )
                    context.draw(Text("\(i + 1). \(n.slug)").font(.caption2), at: p, anchor: .center)
                }
            }
        }
        .frame(height: 220)
        .background(RFTheme.fill, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg))
    }
}

private struct M2LifeCard: Identifiable {
    let rel: String
    let title: String
    let type: String
    let status: String
    let text: String
    var id: String { rel }
}

private func m2LoadLifeCards(root: URL) -> [M2LifeCard] {
    var out: [M2LifeCard] = []
    for dir in ["notes", "ideas", "writing"] {
        for url in m2MarkdownFiles(in: root.appendingPathComponent(dir)) {
            let text = m2ReadText(url)
            let fm = m2FrontMatter(text)
            let type = (fm["type"] ?? "").lowercased()
            guard ["topic", "question", "hypothesis"].contains(type) else { continue }
            let raw = (fm["status"] ?? "").lowercased()
            let status = m2Statuses.contains(raw) ? raw : "proposed"
            let rel = m2RelativePath(url, root: root) ?? url.lastPathComponent
            out.append(M2LifeCard(
                rel: rel, title: m2Title(text, fallback: url.deletingPathExtension().lastPathComponent),
                type: type, status: status, text: text
            ))
        }
    }
    return out.sorted { $0.rel < $1.rel }
}

private func m2ParseLifecycle(_ md: String) -> (status: String, type: String, title: String) {
    let fm = m2FrontMatter(md)
    let raw = (fm["status"] ?? "").lowercased()
    return (
        m2Statuses.contains(raw) ? raw : "proposed",
        (fm["type"] ?? "").lowercased(),
        m2Title(md, fallback: "（未命名）")
    )
}

private func m2SetFrontMatterStatus(_ md: String, _ status: String) -> String {
    var lines = md.components(separatedBy: "\n")
    if lines.first?.trimmingCharacters(in: .whitespaces) == "---" {
        var fmEnd: Int?
        if lines.count > 1 {
            for i in 1..<lines.count where lines[i].trimmingCharacters(in: .whitespaces) == "---" {
                fmEnd = i; break
            }
        }
        if let end = fmEnd {
            var found = false
            for i in 1..<end {
                let trimmed = lines[i].trimmingCharacters(in: .whitespaces)
                if trimmed.lowercased().hasPrefix("status:") {
                    lines[i] = "status: \(status)"
                    found = true
                    break
                }
            }
            if !found { lines.insert("status: \(status)", at: end) }
            return lines.joined(separator: "\n")
        }
    }
    return "---\ntype: hypothesis\nstatus: \(status)\n---\n\n" + md
}

private func m2TransitionNote(_ md: String, to: String) -> String? {
    let before = m2ParseLifecycle(md)
    guard before.status != to else { return nil }
    var withStatus = m2SetFrontMatterStatus(md, to)
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd HH:mm"
    let line = "- \(formatter.string(from: Date())) · \(before.status) → \(to) · 用户"
    if let s = withStatus.range(of: m2LifeStart),
       let e = withStatus.range(of: m2LifeEnd, range: s.upperBound..<withStatus.endIndex) {
        let prefix = String(withStatus[..<s.upperBound])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return prefix + "\n" + line + "\n" + String(withStatus[e.lowerBound...])
    }
    let sep: String
    if withStatus.hasSuffix("\n\n") {
        sep = ""
    } else if withStatus.hasSuffix("\n") {
        sep = "\n"
    } else {
        sep = "\n\n"
    }
    let heading = withStatus.range(of: "^##\\s+状态流转历史\\s*$", options: .regularExpression) != nil
        ? "" : "## 状态流转历史\n\n"
    withStatus += sep + heading + m2LifeStart + "\n" + line + "\n" + m2LifeEnd + "\n"
    return withStatus
}

private struct ResearchHubView: View {
    let rootURL: URL
    let onOpenSource: (String, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var tab = 0
    @State private var topics: [M2TopicMatrix] = []
    @State private var topicIndex = 0
    @State private var literature: [M2LitEntry] = []
    @State private var pathOrder: [String] = []
    @State private var pathEdges: [M2ReadingEdge] = []
    @State private var cards: [M2LifeCard] = []
    @State private var selectedRel: String?
    @State private var message: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("研究台", selection: $tab) {
                    Text("对照矩阵").tag(0)
                    Text("阅读路径").tag(1)
                    Text("研究看板").tag(2)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal)
                .padding(.vertical, 8)

                if let message {
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal)
                        .padding(.bottom, 4)
                }

                if tab == 0 {
                    matrixTab
                } else if tab == 1 {
                    readingPathTab
                } else {
                    boardTab
                }
            }
            .navigationTitle("研究台")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .task { loadAll() }
    }

    private var slugRel: [String: String] {
        Dictionary(uniqueKeysWithValues: literature.map { ($0.slug, $0.rel) })
    }

    private var candidates: [M2ReadingEdge] {
        let existing = Set(pathEdges)
        return m2ReadingCandidateEdges(literature).filter { !existing.contains($0) }
    }

    private func loadAll() {
        literature = m2LoadLiterature(root: rootURL)
        topics = m2LoadMatrices(root: rootURL)
        if topics.isEmpty { topicIndex = 0 } else { topicIndex = min(topicIndex, topics.count - 1) }
        var saved: M2ReadingPathDecoded?
        // v0.13.13：新路径优先；尚未迁移的旧项目回退读 `_research/`。
        for rel in [".research/reading-path.json", "_research/reading-path.json"] {
            if let data = try? Data(contentsOf: rootURL.appendingPathComponent(rel)),
               let decoded = try? JSONDecoder().decode(M2ReadingPathDecoded.self, from: data) {
                saved = decoded
                break
            }
        }
        let normalized = m2NormalizeReadingPath(saved, literature)
        pathOrder = normalized.0
        pathEdges = normalized.1
        reloadCards()
    }

    private func reloadCards() {
        cards = m2LoadLifeCards(root: rootURL)
        if selectedRel == nil || !cards.contains(where: { $0.rel == selectedRel }) {
            selectedRel = cards.first?.rel
        }
    }

    @ViewBuilder private var matrixTab: some View {
        if topics.isEmpty {
            ContentUnavailableView(
                "还没有对照矩阵",
                systemImage: "tablecells",
                description: Text("在桌面端生成带 rf:topic-matrix 标记的矩阵后，会在这里出现。")
            )
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if topics.count > 1 {
                    Picker("矩阵", selection: $topicIndex) {
                        ForEach(topics.indices, id: \.self) { i in Text(topics[i].title).tag(i) }
                    }
                    .pickerStyle(.menu)
                    .padding(.horizontal)
                }
                if topicIndex < topics.count {
                    let matrix = topics[topicIndex]
                    Text("\(matrix.rel) · \(matrix.rows.count) 行 · 点带链接的单元格打开来源")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal)
                    ScrollView([.horizontal, .vertical]) {
                        M2MatrixGrid(matrix: matrix, slugRel: slugRel, onOpen: onOpenSource)
                            .padding(.horizontal)
                            .padding(.bottom)
                    }
                }
            }
        }
    }

    @ViewBuilder private var readingPathTab: some View {
        if literature.isEmpty {
            ContentUnavailableView("还没有文献", systemImage: "books.vertical")
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("阅读路径只写 .research/reading-path.json。候选边来自正文 @slug 扫描，采纳后才算确定。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    M2ReadingGraphView(nodes: literature, order: pathOrder, edges: pathEdges)
                    Text("阅读顺序").font(.headline).padding(.top, 2)
                    ForEach(Array(pathOrder.enumerated()), id: \.element) { idx, slug in
                        HStack {
                            Text("\(idx + 1). \(literature.first { $0.slug == slug }?.title ?? slug)")
                                .font(.subheadline)
                                .lineLimit(1)
                            Spacer()
                            Button("↑") {
                                guard idx > 0 else { return }
                                pathOrder.swapAt(idx, idx - 1)
                                saveReading()
                            }
                            .disabled(idx == 0)
                            Button("↓") {
                                guard idx < pathOrder.count - 1 else { return }
                                pathOrder.swapAt(idx, idx + 1)
                                saveReading()
                            }
                            .disabled(idx == pathOrder.count - 1)
                            if let node = literature.first(where: { $0.slug == slug }) {
                                Button("打开") { onOpenSource(node.rel, nil) }
                            }
                        }
                        .padding(6)
                        .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.md))
                    }
                    Text("候选依赖").font(.headline).padding(.top, 4)
                    if candidates.isEmpty {
                        Text("没有待采纳的候选边。").font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(candidates, id: \.self) { edge in
                        HStack {
                            Text("\(edge.from) → \(edge.to)").font(.caption)
                            Spacer()
                            Button("采纳") {
                                pathEdges.append(edge)
                                saveReading()
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    Text("已确定依赖").font(.headline).padding(.top, 4)
                    if pathEdges.isEmpty {
                        Text("尚无确定的边。").font(.caption).foregroundStyle(.secondary)
                    }
                    ForEach(pathEdges, id: \.self) { edge in
                        HStack {
                            Text("\(edge.from) → \(edge.to)（\(m2EdgeLabel(edge.kind))）").font(.caption)
                            Spacer()
                            Button("删除", role: .destructive) {
                                pathEdges.removeAll { $0 == edge }
                                saveReading()
                            }
                        }
                    }
                }
                .padding()
            }
        }
    }

    private func saveReading() {
        let url = rootURL.appendingPathComponent(".research/reading-path.json")
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            var data = try encoder.encode(M2ReadingPathPayload(order: pathOrder, edges: pathEdges))
            data.append(0x0a)
            try data.write(to: url, options: .atomic)
            message = "已保存 .research/reading-path.json"
        } catch {
            message = "保存失败：\(error.localizedDescription)"
        }
    }

    @ViewBuilder private var boardTab: some View {
        if cards.isEmpty {
            ContentUnavailableView(
                "看板还是空的",
                systemImage: "rectangle.3.group",
                description: Text("在 notes/ideas/writing 下写入带 type: hypothesis / question / topic 的笔记即可出现在这里。")
            )
        } else {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: true) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(m2Statuses, id: \.self) { status in boardColumn(status) }
                    }
                    .padding()
                }
                Divider()
                if let selected = cards.first(where: { $0.rel == selectedRel }) {
                    boardDetail(selected)
                } else {
                    Text("点一张卡片查看笔记全文。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding()
                }
            }
        }
    }

    private func boardColumn(_ status: String) -> some View {
        let items = cards.filter { $0.status == status }
        return VStack(alignment: .leading, spacing: 7) {
            Text("\(m2StatusLabel(status)) \(items.count)").font(.headline)
            if items.isEmpty {
                Text("把卡片拖到这里").font(.caption).foregroundStyle(.secondary).padding(.vertical, 6)
            }
            ForEach(items) { card in
                Button { selectedRel = card.rel } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(card.title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.primary)
                            .multilineTextAlignment(.leading)
                            .lineLimit(2)
                        Text("\(m2TypeLabel(card.type)) · \(card.rel)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(
                        selectedRel == card.rel ? RFTheme.accent.opacity(0.14) : RFTheme.canvas,
                        in: RoundedRectangle(cornerRadius: RFTheme.Radius.md)
                    )
                }
                .buttonStyle(.plain)
                .draggable(card.rel)
            }
        }
        .frame(width: 235, alignment: .topLeading)
        .padding(10)
        .frame(height: 300, alignment: .topLeading)
        .background(RFTheme.fill, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg))
        .dropDestination(for: String.self) { items, _ in
            var changed = false
            for rel in items {
                if let card = cards.first(where: { $0.rel == rel }), card.status != status {
                    transition(card, to: status)
                    changed = true
                }
            }
            return changed
        }
    }

    private func boardDetail(_ card: M2LifeCard) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(card.title).font(.headline)
                    Spacer()
                    Button("打开原笔记") { onOpenSource(card.rel, nil) }
                        .buttonStyle(.bordered)
                }
                Text("类型：\(m2TypeLabel(card.type)) · 状态：\(m2StatusLabel(card.status))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Divider()
                Text(card.text)
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding()
        }
        .frame(maxHeight: 250)
    }

    private func transition(_ card: M2LifeCard, to status: String) {
        guard card.status != status else { return }
        let url = rootURL.appendingPathComponent(card.rel)
        let md = m2ReadText(url)
        guard let next = m2TransitionNote(md, to: status) else { return }
        do {
            try next.write(to: url, atomically: true, encoding: .utf8)
            selectedRel = card.rel
            reloadCards()
            message = "已更新 \(card.rel)：\(m2StatusLabel(card.status)) → \(m2StatusLabel(status))"
        } catch {
            message = "更新失败：\(error.localizedDescription)"
        }
    }
}

// MARK: - v0.9.2（Phase 2 / 2.3）：iPad 原页灯箱 + OCR 精确高亮

private struct M2OCRBlock {
    let page: Int
    let bbox: CGRect
    let text: String
}

private func m2JSONObjects(_ data: Data) -> [[String: Any]] {
    if let arr = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]], !arr.isEmpty {
        return arr
    }
    if let top = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
        if let blocks = top["blocks"] as? [[String: Any]] { return blocks }
        if let pages = top["pages"] as? [[String: Any]] {
            var out: [[String: Any]] = []
            for (i, page) in pages.enumerated() {
                guard let blocks = page["blocks"] as? [[String: Any]] else { continue }
                for block in blocks {
                    var copy = block
                    if copy["page"] == nil {
                        copy["page"] = page["page"] ?? (i + 1)
                    }
                    out.append(copy)
                }
            }
            return out
        }
    }
    if let raw = String(data: data, encoding: .utf8) {
        var out: [[String: Any]] = []
        for line in raw.split(whereSeparator: \.isNewline) {
            guard let d = String(line).data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { continue }
            out.append(obj)
        }
        return out
    }
    return []
}

private func m2OCRBlock(from dict: [String: Any]) -> M2OCRBlock? {
    let page = (dict["page"] as? NSNumber)?.intValue ?? (dict["page"] as? Int) ?? 0
    guard page >= 1 else { return nil }
    let bbox: [Double]
    if let arr = dict["bbox"] as? [NSNumber] {
        bbox = arr.map { $0.doubleValue }
    } else if let arr = dict["bbox"] as? [Double] {
        bbox = arr
    } else {
        return nil
    }
    guard bbox.count >= 4 else { return nil }
    let text = (dict["text"] as? String) ?? ""
    guard !text.isEmpty else { return nil }
    return M2OCRBlock(
        page: page,
        bbox: CGRect(x: bbox[0], y: bbox[1], width: bbox[2], height: bbox[3]),
        text: text
    )
}

private func m2OCRBlocks(bundle: URL?) -> [M2OCRBlock] {
    guard let bundle else { return [] }
    let names = ["layout.json", "layout.jsonl", ".rfocr.layout.json", ".rfocr.layout.jsonl", ".rfocr.provider.jsonl"]
    for name in names {
        let url = bundle.appendingPathComponent(name)
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { continue }
        let blocks = m2JSONObjects(data).compactMap { m2OCRBlock(from: $0) }
        if !blocks.isEmpty { return blocks }
    }
    return []
}

private func m2CompactText(_ text: String) -> String {
    text.replacingOccurrences(of: "\\s+", with: "", options: .regularExpression).lowercased()
}

private func m2MatchedRects(_ blocks: [M2OCRBlock], page: Int, quote: String) -> [CGRect] {
    let q = m2CompactText(quote)
    guard !q.isEmpty else { return [] }
    let candidates = blocks.filter { $0.page == page }
    var out: [CGRect] = []
    for block in candidates {
        let t = m2CompactText(block.text)
        guard !t.isEmpty else { continue }
        if t.contains(q) || q.contains(t) { out.append(block.bbox) }
    }
    if out.isEmpty, q.count >= 12 {
        let probe = String(q.prefix(12))
        out = candidates.filter { m2CompactText($0.text).contains(probe) }.map { $0.bbox }
    }
    return out
}

private struct M2OriginalPageLightbox: View {
    let request: M2OriginalPageRequest

    @Environment(\.dismiss) private var dismiss
    @State private var pageImage: UIImage?
    @State private var rects: [CGRect] = []
    @State private var noteMessage = ""
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            Group {
                if let errorText {
                    ContentUnavailableView("无法打开原页", systemImage: "doc.richtext", description: Text(errorText))
                } else if let pageImage {
                    ScrollView([.horizontal, .vertical]) {
                        VStack(alignment: .leading, spacing: 8) {
                            if !request.quote.isEmpty {
                                Text("选区：\(request.quote)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                                    .padding(.horizontal, 10)
                            }
                            Image(uiImage: pageImage)
                                .resizable()
                                .scaledToFit()
                                .overlay {
                                    GeometryReader { geo in
                                        ForEach(Array(rects.enumerated()), id: \.offset) { _, rect in
                                            Rectangle()
                                                .fill(RFTheme.warning.opacity(0.22))
                                                .overlay(Rectangle().stroke(RFTheme.warning, lineWidth: 2))
                                                .frame(
                                                    width: geo.size.width * rect.width,
                                                    height: geo.size.height * rect.height
                                                )
                                                .position(
                                                    x: geo.size.width * (rect.minX + rect.width / 2),
                                                    y: geo.size.height * (rect.minY + rect.height / 2)
                                                )
                                        }
                                    }
                                }
                                .padding(.horizontal, 10)
                            Text(noteMessage)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 10)
                        }
                    }
                } else {
                    ProgressView("正在渲染原页…")
                }
            }
            .navigationTitle("原页 · 第 \(request.page) 页")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
        }
        .task { load() }
    }

    private func load() {
        guard request.page >= 1,
              let doc = PDFDocument(url: request.pdfURL),
              let page = doc.page(at: request.page - 1) else {
            errorText = "无法打开原 PDF，或第 \(request.page) 页不存在。"
            return
        }
        let bounds = page.bounds(for: .mediaBox)
        guard bounds.width > 0, bounds.height > 0 else {
            errorText = "原 PDF 页面尺寸无效。"
            return
        }
        let scale = min(3.0, max(1.0, 1800.0 / max(bounds.width, bounds.height)))
        let size = CGSize(width: bounds.width * scale, height: bounds.height * scale)
        pageImage = page.thumbnail(of: size, for: .mediaBox)
        let blocks = m2OCRBlocks(bundle: request.bundleURL)
        rects = m2MatchedRects(blocks, page: request.page, quote: request.quote)
        if blocks.isEmpty {
            noteMessage = "该文献没有 OCR 版面块，已定位到第 \(request.page) 页。"
        } else if rects.isEmpty {
            noteMessage = "未找到与选区匹配的 OCR 文本块，已定位到第 \(request.page) 页。"
        } else {
            noteMessage = "已按 OCR 文本块高亮 \(rects.count) 处。"
        }
    }
}

extension DocumentView {
    fileprivate func openResearchSource(rel: String, anchor: String?) {
        if rel == file.relativePath {
            if let anchor { readerBridge.jump(toAnchor: anchor) }
            return
        }
        if let anchor { M2PendingJump.shared.pending[rel] = anchor }
        let node = FileNode(
            relativePath: rel,
            name: URL(fileURLWithPath: rel).lastPathComponent,
            isDirectory: false,
            children: nil
        )
        store.recordPageOpen(project: project, file: node)
        citeDocument = DocumentRoute(project: project, file: node)
    }
}
