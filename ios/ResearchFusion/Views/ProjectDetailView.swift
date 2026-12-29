import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
// v0.7.7：PDF facet 封面用 PDFKit 渲染首页缩略图
import PDFKit

// v0.7.4：目录呈现方式——列表 / 卡片画廊（与桌面 v0.11.94 画廊同一偏好键语义）
private enum GalleryViewMode: String {
    case list, cards
}

private let galleryViewModeKey = "researchfusion.ios.galleryView"

struct ProjectDetailView: View {
    @EnvironmentObject private var store: LibraryStore
    @EnvironmentObject private var padDocTabs: PadDocTabs
    @Environment(\.dismiss) private var dismiss
    /// v0.8.1：iPad（regular）用详情列全局悬浮条，这里不再叠项目工具条；iPhone 保留。
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let projectID: UUID
    /// v0.8.2：全局悬浮条（推入页不继承外层叠加层，由 HomeView 逐级显式下发）。
    var padBar: PadBarChrome? = nil
    /// v0.8.2：详情列左上角的侧栏开关。
    var padSidebar: PadSidebarControl? = nil
    @State private var nodes: [FileNode] = []
    @State private var loadError: String?
    @State private var showNewFile = false
    @State private var showRename = false
    @State private var showDelete = false
    @State private var name = ""
    @State private var newFileName = ""
    @State private var activeDocument: DocumentRoute?
    @State private var pendingDocument: DocumentRoute?
    @State private var showQuickNote = false
    @State private var showZotero = false
    @State private var syncPreview: WebDAVSyncPreview?
    @State private var showIconPicker = false
    @State private var showCoverPicker = false
    @State private var coverImage: UIImage?
    @State private var isBackfillingLabels = false
    @State private var pendingDeleteNode: FileNode?
    // v0.7.4：列表/卡片画廊、Bundle 展开、子目录导入
    @State private var viewMode: GalleryViewMode = (UserDefaults.standard.string(forKey: galleryViewModeKey) ?? "list") == "cards" ? .cards : .list
    @State private var expandedBundles: Set<String> = []
    @State private var showImporter = false
    @State private var importTargetDir = ""
    @State private var isImporting = false
    /// v0.8.26：iPhone 文件树 sheet（iPad 用 HomeView 左侧文件树）。
    @State private var showFileTree = false
    @State private var fileTreePick: FileTreePick?
    @State private var fileTreeDirectory: FileTreeDirectoryRoute?

    private var project: ResearchProject? { store.project(id: projectID) }

    /// v0.9.3：打开文档——iPad 走右侧主窗口标签页；iPhone 维持推入导航。
    private func openDocument(_ route: DocumentRoute) {
        if horizontalSizeClass == .regular {
            padDocTabs.open(route)
        } else {
            activeDocument = route
        }
    }

    private var mainContent: some View {
        Group {
            if let project {
                // v0.6.14：封面＋图标＋标题头部移出 List——insetGrouped 列表行的尺寸提案链
                // （ZStack＋GeometryReader＋行圆角蒙版）会把行内右下角按钮的锚点推出卡片右边界，
                // 上一版仅靠行内 frame/overlay 未能根治；普通 VStack 里提案宽度恒受屏幕约束。
                VStack(spacing: 0) {
                    appearanceHeader(project: project)
                    fileList(project: project)
                }
            } else {
                ContentUnavailableView("项目不存在", systemImage: "folder.badge.questionmark")
            }
        }
    }

    var body: some View {
        presentationStage
            .overlay {
                if let padBar {
                    PadBarHost(chrome: padBar)
                }
            }
            .modifier(PadSidebarToolbar(control: padSidebar))
    }

    private var navigationStage: some View {
        mainContent
        .navigationTitle(project?.name ?? "项目")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                if let project {
                    let projectName = project.name
                    let fallback = String(projectName.prefix(1))
                    let typeSymbol = project.type.symbol
                    HStack(spacing: 6) {
                        ProjectIconView(
                            icon: project.icon,
                            fallback: fallback,
                            size: 18,
                            fallbackSystemImage: typeSymbol
                        )
                        Text(projectName).font(.headline)
                    }
                } else {
                    Text("项目").font(.headline)
                }
            }
            // v0.7.4：列表 / 卡片（画廊）切换；v0.7.6 起同时落盘项目根 .rfview.json（每目录独立记忆）
            ToolbarItem(placement: .primaryAction) {
                Button {
                    let nextMode: GalleryViewMode = viewMode == .list ? .cards : .list
                    viewMode = nextMode
                    UserDefaults.standard.set(nextMode.rawValue, forKey: galleryViewModeKey)
                    if let project {
                        try? store.repository.writeDirectoryViewState(project: project, dirRel: "", state: RFDirectoryViewState(view: nextMode.rawValue))
                    }
                } label: {
                    Image(systemName: viewMode == .list ? "square.grid.2x2" : "list.bullet")
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(viewMode == .list ? "切换为卡片显示" : "切换为列表显示")
            }
            // v0.8.1：项目级操作从底部工具条迁到右上「更多」（iPad 上底部只留全局悬浮条）。
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Section("同步本项目") {
                        Button("双向合并（不传播删除）") { synchronize() }
                        Button("以本地为准（先预览）") { previewMirror(.mirrorLocal) }
                        Button("以远端为准（先预览）") { previewMirror(.mirrorRemote) }
                    }
                    Divider()
                    Button("从 Zotero 导入") { showZotero = true }
                    Button("导入文件（PDF/图像）…") {
                        importTargetDir = ""
                        showImporter = true
                    }
                    Button("更换图标") { showIconPicker = true }
                    Button("更换封面") { showCoverPicker = true }
                    Button("重建搜索索引") {
                        if let project { store.rebuildIndex(for: project, showNotice: true) }
                    }
                    Button(isBackfillingLabels ? "正在补全定理块标签…" : "补全定理块标签（全库）") {
                        backfillBlockLabels()
                    }
                    .disabled(isBackfillingLabels)
                    Button("重命名项目") {
                        name = project?.name ?? ""
                        showRename = true
                    }
                    Button("删除项目", role: .destructive) { showDelete = true }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("更多项目操作")
            }
            // v0.8.26：iPhone 工具条上直接给「目录」入口。iPad 用左侧栏文件树。
            if horizontalSizeClass != .regular {
                ToolbarItem(placement: .primaryAction) {
                    Button { showFileTree = true } label: {
                        Image(systemName: "list.bullet.indent")
                            .frame(width: 30, height: 30)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("目录")
                }
            }
        }
    }

    /// v0.8.26：文件树 sheet 关闭后再导航（避免 sheet 尚在时压栈）。
    private func applyFileTreePick() {
        guard let pick = fileTreePick else { return }
        fileTreePick = nil
        switch pick {
        case .directory(let rel):
            DispatchQueue.main.async { fileTreeDirectory = FileTreeDirectoryRoute(rel: rel) }
        case .file(let file):
            guard let project else { return }
            DispatchQueue.main.async { openDocument(DocumentRoute(project: project, file: file)) }
        }
    }

    private var interactionStage: some View {
        navigationStage
        // v0.7.4：子目录导入（文档选择器 → 拷贝进目录 → PDF 自动渲染 Markdown）
        .fileImporter(isPresented: $showImporter, allowedContentTypes: [.pdf, .image], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls):
                importFiles(urls: urls)
            case .failure(let error):
                loadError = error.localizedDescription
            }
        }
        .navigationDestination(item: $activeDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        // v0.7.4：卡片模式下目录卡 → 子目录画廊
        .navigationDestination(for: String.self) { rel in
            SubdirGalleryView(projectID: projectID, dirRel: rel, padBar: padBar, padSidebar: padSidebar)
        }
        .task(id: project?.relativePath) {
            reload()
            loadAppearance()
            // v0.8.0：画廊面包屑点项目名（目标 ""）链式返回的终点在这里——清掉目标。
            if store.galleryPopTarget == "" { store.galleryPopTarget = nil }
            // v0.7.6：项目根目录的视图状态优先读 .rfview.json，全局 UserDefaults 只作回退
            if let project, let st = store.repository.directoryViewState(project: project, dirRel: ""), let v = st.view {
                viewMode = v == "cards" ? .cards : .list
            }
        }
    }

    private var presentationStage: some View {
        interactionStage
        // v0.8.26：iPhone 文件树 sheet + 选中目录后的推页目标。
        .sheet(isPresented: $showFileTree, onDismiss: applyFileTreePick) {
            if let project {
                FileTreeSheetView(projectID: project.id, currentRel: "") { pick in
                    fileTreePick = pick
                }
            }
        }
        .navigationDestination(item: $fileTreeDirectory) { route in
            SubdirGalleryView(projectID: projectID, dirRel: route.rel, padBar: padBar, padSidebar: padSidebar)
        }
        .sheet(isPresented: $showIconPicker) {
            if let project { IconPickerSheet(project: project) }
        }
        .sheet(isPresented: $showCoverPicker) {
            if let project {
                CoverPickerSheet(project: project) {
                    loadAppearance()
                }
            }
        }
        .sheet(isPresented: $showQuickNote, onDismiss: openPendingDestination) {
            if let project {
                // v0.6.11：速记抽屉不再含 AI 对话选项卡（问 AI 有独立入口）
                QuickNoteSheet(initialProject: project) { route in
                    pendingDocument = route
                }
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(isPresented: $showZotero) {
            if let project {
                ZoteroLibraryView(project: project) { result in
                    reload()
                    let file = FileNode(
                        relativePath: result.relPaper,
                        name: URL(fileURLWithPath: result.relPaper).lastPathComponent,
                        isDirectory: false,
                        children: nil
                    )
                    openDocument(DocumentRoute(project: project, file: file))
                    store.notice = result.already ? "文献已在项目中" : "Zotero 文献已导入"
                }
            }
        }
        .sheet(item: $syncPreview) { preview in
            SyncPreviewSheet(preview: preview) {
                let mode = preview.mode
                syncPreview = nil
                executeMirror(mode)
            }
        }
        .alert("新建 Markdown 笔记", isPresented: $showNewFile) {
            TextField("笔记名称", text: $newFileName)
            Button("取消", role: .cancel) { newFileName = "" }
            Button("创建并打开") { createFile() }
        } message: {
            Text("保存到项目的 notes 目录。")
        }
        .alert("重命名项目", isPresented: $showRename) {
            TextField("项目名称", text: $name)
            Button("取消", role: .cancel) {}
            Button("重命名") {
                if let project { store.renameProject(project, to: name) }
            }
        }
        .alert("删除整个项目？", isPresented: $showDelete) {
            Button("取消", role: .cancel) {}
            Button("删除项目与文件", role: .destructive) {
                if let project {
                    store.deleteProject(project)
                    dismiss()
                }
            }
        } message: {
            Text("此操作会删除本机文档库中的项目文件夹，且无法撤销。")
        }
        .alert("删除项目内容？", isPresented: Binding(
            get: { pendingDeleteNode != nil },
            set: { if !$0 { pendingDeleteNode = nil } }
        )) {
            Button("取消", role: .cancel) { pendingDeleteNode = nil }
            Button("删除", role: .destructive) {
                guard let project, let node = pendingDeleteNode else { return }
                pendingDeleteNode = nil
                store.delete(project: project, file: node)
                store.rebuildIndex(for: project)
                reload()
            }
        } message: {
            if let node = pendingDeleteNode {
                Text(node.isDirectory
                     ? "将永久删除目录“\(node.name)”及其中全部内容：\n\(node.relativePath)"
                     : "将永久删除文件“\(node.name)”：\n\(node.relativePath)")
            }
        }
        .alert("操作未完成", isPresented: Binding(get: { loadError != nil }, set: { if !$0 { loadError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(loadError ?? "")
        }
    }

    @ViewBuilder
    private func fileList(project: ResearchProject) -> some View {
        if viewMode == .cards {
            galleryGrid(project: project, dir: nil)
        } else {
        List {
            // v0.6.14：封面/图标/标题头部已移出 List（见 body），这里只保留属性与文件
            Section {
                HStack(spacing: 12) {
                    Label(project.type.rawValue, systemImage: project.type.symbol)
                    Spacer()
                    Button {
                        store.toggleFavorite(project)
                    } label: {
                        Label(project.isFavorite ? "已最爱" : "加入最爱", systemImage: project.isFavorite ? "star.fill" : "star")
                            .foregroundStyle(project.isFavorite ? .yellow : .secondary)
                    }
                }
                .font(.subheadline)
            }

            Section("项目文件") {
                if preparedNodes.isEmpty {
                    Text("还没有可见文件").foregroundStyle(.secondary)
                } else {
                    OutlineGroup(preparedNodes, children: \.children) { node in
                        row(node, project: project)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { reload() }
        .safeAreaInset(edge: .bottom) {
            if horizontalSizeClass == .compact && padBar == nil {
                HStack {
                    Spacer(minLength: 0)
                    actionBar
                    Spacer(minLength: 0)
                }
                .padding(.bottom, 4)
            }
        }
        }
    }

    @ViewBuilder
    private func appearanceHeader(project: ResearchProject) -> some View {
        // v0.6.14：头部在 List 之外的普通 VStack 里，提案宽度恒等于屏幕安全区宽度，
        // 封面钉满容器宽度、按钮叠加在封面自身边界内，不存在被行蒙版裁剪的路径
        VStack(spacing: 0) {
            Group {
                if let coverImage {
                    Image(uiImage: coverImage)
                        .resizable()
                        .scaledToFill()
                } else {
                    CoverStyleArtwork(preset: .defaultCover, compact: true)
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 154)
            // v0.6.17：自定义封面照片经 scaledToFill 会按理想宽高比回报一个比提案更宽的尺寸，
            // VStack 被迫撑宽、整页（含 List）超出屏幕左右边界；minWidth: 0 的弹性框架在
            // 内容比提案宽时改取提案宽度，把封面的布局宽度钉回屏幕内（画面仍由 clipped 裁剪）
            .frame(minWidth: 0, maxWidth: .infinity)
            .clipped()
            .clipShape(RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
            .overlay(alignment: .bottomTrailing) {
                Button {
                    showCoverPicker = true
                } label: {
                    Label("更换封面", systemImage: "photo")
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                }
                .buttonStyle(.plain)
                .padding(10)
            }
            .padding(.horizontal, 16)
            .padding(.top, 6)
            HStack(spacing: 10) {
                Button {
                    showIconPicker = true
                } label: {
                    ProjectIconView(
                        icon: project.icon,
                        fallback: String(project.name.prefix(1)),
                        size: 24,
                        tint: .white,
                        fallbackSystemImage: project.type.symbol
                    )
                    .foregroundStyle(.white)
                    .frame(width: 38, height: 38)
                    .background(RFTheme.accent.opacity(0.9), in: RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
                            .stroke(Color.primary.opacity(0.08), lineWidth: 0.5)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("更换项目图标")
                Text(project.name)
                    .font(.system(size: 23, weight: .semibold))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 10)
            .padding(.bottom, 4)
        }
    }

    private func loadAppearance() {
        guard let project else { coverImage = nil; return }
        coverImage = store.repository.coverImage(project: project)
    }

    @ViewBuilder
    private func row(_ node: FileNode, project: ResearchProject) -> some View {
        if node.isDirectory && node.isBundle {
            // v0.7.4：条目（Bundle）整体呈现——单击打开主文稿，内部文件默认收起
            Button {
                guard let doc = originalNode(node.relativePath)?.mainMarkdown else {
                    if let expanded = originalNode(node.relativePath), expanded.scanPDF != nil {
                        openDocument(DocumentRoute(project: project, file: expanded.scanPDF!))
                    }
                    return
                }
                store.recordPageOpen(project: project, file: doc)
                openDocument(DocumentRoute(project: project, file: doc))
            } label: {
                listRowLabel(
                    node,
                    title: node.bundleDisplayName,
                    systemImage: node.bundleKind == "literature" ? "book" : node.bundleKind == "note" ? "note.text" : "shippingbox"
                )
            }
            .buttonStyle(.plain)
            .contextMenu { bundleContextMenu(node, project: project) }
        } else if node.isDirectory {
            listRowLabel(node, title: node.name, systemImage: node.symbol)
                .contextMenu { nodeContextMenu(node, project: project) }
        } else {
            Button {
                store.recordPageOpen(project: project, file: node)
                openDocument(DocumentRoute(project: project, file: node))
            } label: {
                listRowLabel(node, title: node.name, systemImage: node.symbol)
            }
            .buttonStyle(.plain)
            .contextMenu { nodeContextMenu(node, project: project) }
        }
    }

    /// v0.9.8：iPhone 列表与桌面文件树一致，在目录 / 条目右侧显示子项数量。
    /// `preparedNodes` 会收起未展开条目的 children，因此计数回查完整节点树。
    private func listRowLabel(_ node: FileNode, title: String, systemImage: String) -> some View {
        let count = node.isDirectory
            ? (originalNode(node.relativePath)?.children?.count ?? 0)
            : nil
        return HStack(spacing: 8) {
            Label(title, systemImage: systemImage)
                .lineLimit(2)
            Spacer(minLength: 4)
            if let count {
                Text("\(count)")
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("\(count) 项")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// v0.7.4：条目（Bundle）长按菜单——整体操作，不逐项列内部文件
    @ViewBuilder
    private func bundleContextMenu(_ node: FileNode, project: ResearchProject) -> some View {
        let original = originalNode(node.relativePath) ?? node
        if let doc = original.mainMarkdown {
            Button {
                store.recordPageOpen(project: project, file: doc)
                openDocument(DocumentRoute(project: project, file: doc))
            } label: { Label("打开文稿", systemImage: "text.alignleft") }
            if let url = try? store.repository.fileURL(project: project, file: doc) {
                ShareLink(item: url) { Label("导出/分享文稿", systemImage: "square.and.arrow.up") }
            }
        }
        if let scan = original.scanPDF {
            Button {
                store.recordPageOpen(project: project, file: scan)
                openDocument(DocumentRoute(project: project, file: scan))
            } label: { Label("打开扫描稿", systemImage: "doc.richtext") }
            if let url = try? store.repository.fileURL(project: project, file: scan) {
                ShareLink(item: url) { Label("导出/分享扫描稿", systemImage: "doc.zipper") }
            }
        }
        ForEach(original.bundleLogs, id: \.relativePath) { log in
            Button {
                openDocument(DocumentRoute(project: project, file: log))
            } label: { Label("查看日志：\(log.name)", systemImage: "text.magnifyingglass") }
        }
        Divider()
        Button {
            if expandedBundles.contains(node.relativePath) {
                expandedBundles.remove(node.relativePath)
            } else {
                expandedBundles.insert(node.relativePath)
            }
        } label: {
            Label(expandedBundles.contains(node.relativePath) ? "隐藏包内容" : "显示包内容", systemImage: "shippingbox")
        }
        Button {
            importTargetDir = node.relativePath
            showImporter = true
        } label: { Label("导入文件到此处…", systemImage: "tray.and.arrow.down") }
        Divider()
        Button(role: .destructive) {
            pendingDeleteNode = node
        } label: { Label("删除条目及其中内容…", systemImage: "trash") }
    }

    @ViewBuilder
    private func nodeContextMenu(_ node: FileNode, project: ResearchProject) -> some View {
        if !node.isDirectory {
            Button {
                store.recordPageOpen(project: project, file: node)
                openDocument(DocumentRoute(project: project, file: node))
            } label: { Label("打开", systemImage: "doc") }
        }
        if node.isDirectory {
            // v0.7.4：在子目录里导入文件（PDF 自动渲染 Markdown）
            Button {
                importTargetDir = node.relativePath
                showImporter = true
            } label: { Label("导入文件到此处…", systemImage: "tray.and.arrow.down") }
        }
        if let url = try? store.repository.fileURL(project: project, file: node) {
            ShareLink(item: url) { Label("分享", systemImage: "square.and.arrow.up") }
        }
        // 六个根目录是项目结构约定，不开放删除；其内任意层级子目录和文件均可长按删除。
        if !node.isDirectory || node.relativePath.contains("/") {
            Divider()
            Button(role: .destructive) {
                pendingDeleteNode = node
            } label: {
                Label(node.isDirectory ? "删除目录及其中内容…" : "删除文件…", systemImage: "trash")
            }
        }
    }

    // MARK: - v0.7.4：画廊（卡片）与 Bundle 支撑

    /// 列表用：条目默认收起（children 置 nil = 不显示内部文件）；「显示包内容」后恢复
    private var preparedNodes: [FileNode] {
        nodes.map { node in
            guard node.isBundle, !expandedBundles.contains(node.relativePath) else { return node }
            return FileNode(relativePath: node.relativePath, name: node.name, isDirectory: true, children: nil)
        }
    }

    /// 在原始树里找回完整节点（收起的条目 children 为 nil，菜单/打开需要原件）
    private func originalNode(_ rel: String) -> FileNode? {
        func find(_ list: [FileNode]) -> FileNode? {
            for node in list {
                if node.relativePath == rel { return node }
                if let hit = find(node.children ?? []) { return hit }
            }
            return nil
        }
        return find(nodes)
    }

    /// 卡片（画廊）视图：条目=大卡（封面+名称，点背面翻面见桌面版），目录=进入子画廊，文件=图标卡
    @ViewBuilder
    private func galleryGrid(project: ResearchProject, dir: String?) -> some View {
        ScrollView {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 12) {
                ForEach(preparedNodes) { node in
                    if node.isDirectory && node.isBundle {
                        bundleCard(node, project: project)
                    } else if node.isDirectory {
                        NavigationLink(value: node.relativePath) {
                            folderCard(node)
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            store.recordPageOpen(project: project, file: node)
                            openDocument(DocumentRoute(project: project, file: node))
                        } label: {
                            fileCard(node)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(14)
        }
        .background(RFTheme.surface)
        .safeAreaInset(edge: .bottom) {
            if horizontalSizeClass == .compact && padBar == nil {
                HStack {
                    Spacer(minLength: 0)
                    actionBar
                    Spacer(minLength: 0)
                }
                .padding(.bottom, 4)
            }
        }
    }

    private func bundleCard(_ node: FileNode, project: ResearchProject) -> some View {
        let original = originalNode(node.relativePath) ?? node
        let kind = node.bundleKind
        return GeometryReader { geo in
            VStack(alignment: .leading, spacing: 0) {
                BundleCover(project: project, node: original)
                    .frame(width: geo.size.width, height: geo.size.height * 0.62)
                    .clipped()
                VStack(alignment: .leading, spacing: 1) {
                    Text(node.bundleDisplayName)
                        .font(.system(size: 12, weight: .medium))
                        .lineLimit(1)
                    Text(kind == "literature" ? "文献" : kind == "note" ? "手写笔记" : "条目")
                        .font(.system(size: 10))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .frame(width: geo.size.width, height: geo.size.height * 0.38, alignment: .topLeading)
                .clipped()
            }
        }
        .aspectRatio(210.0 / 297.0, contentMode: .fit)
        .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        .contentShape(Rectangle())
        .contextMenu { bundleContextMenu(node, project: project) }
        .onTapGesture {
            if let doc = original.mainMarkdown {
                store.recordPageOpen(project: project, file: doc)
                openDocument(DocumentRoute(project: project, file: doc))
            } else if let scan = original.scanPDF {
                openDocument(DocumentRoute(project: project, file: scan))
            }
        }
    }

    private func folderCard(_ node: FileNode) -> some View {
        VStack(spacing: 8) {
            Image(systemName: "folder.fill")
                .font(.system(size: 40))
                .foregroundStyle(RFTheme.accent)
            Text(node.name)
                .font(.system(size: 13, weight: .medium))
                .lineLimit(1)
            Text("\(node.children?.count ?? 0) 项")
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 158)
        .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        .contentShape(Rectangle())
        .contextMenu { if let project { nodeContextMenu(node, project: project) } }
    }

    private func fileCard(_ node: FileNode) -> some View {
        VStack(spacing: 8) {
            Image(systemName: node.symbol)
                .font(.system(size: 34))
                .foregroundStyle(RFTheme.accent)
            Text(node.name)
                .font(.system(size: 12))
                .lineLimit(2)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 158)
        .padding(.horizontal, 6)
        .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        .contentShape(Rectangle())
        .contextMenu { if let project { nodeContextMenu(node, project: project) } }
    }

    /// v0.7.4：子目录导入落盘 + PDF 自动转换 Markdown
    private func importFiles(urls: [URL]) {
        guard let project, !isImporting else { return }
        isImporting = true
        let directory = importTargetDir
        Task {
            defer { isImporting = false }
            do {
                // v0.8.16：literature 容器导入按 stem 分组建 bundle（PDF 在 bundle 内转换）
                let imported = directory == "literature"
                    ? try store.repository.importLiteratureFiles(project: project, urls: urls)
                    : try store.repository.importExternalFiles(project: project, directory: directory, urls: urls)
                store.notice = "已导入 \(imported.count) 个文件\(directory.isEmpty ? "" : "到 \(directory)")"
                for node in imported where node.name.lowercased().hasSuffix(".pdf") {
                    store.notice = "正在渲染 \(node.name) 为 Markdown…"
                    do {
                        let result = try await CoreService.convertPDF(
                            project: project,
                            file: node,
                            repository: store.repository,
                            configuration: AppSettings.oxrConfiguration
                        )
                        store.notice = "已渲染 \(node.name)：\(result.mdPath)"
                    } catch {
                        store.notice = "\(node.name) 导入成功，但渲染失败：\(error.localizedDescription)"
                    }
                }
                store.rebuildIndex(for: project)
                reload()
            } catch {
                loadError = error.localizedDescription
            }
        }
    }

    /// 等速记抽屉完全关闭后再 push，避免抽屉与导航目的地同时切换。
    private func openPendingDestination() {
        if let pendingDocument {
            openDocument(pendingDocument)
            self.pendingDocument = nil
        }
    }

    // MARK: - 底部居中工具栏（v0.5.2：取代原右上角铅笔与「…」菜单）

    private func barLabel(_ title: String, symbol: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .frame(height: 20)
            Text(title)
                .font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(.primary)
        .frame(width: 60, height: 50)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var actionBar: some View {
        HStack(spacing: 2) {
            Button {
                showNewFile = true
            } label: {
                barLabel("新建笔记", symbol: "square.and.pencil")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("新建笔记")

            Button {
                showQuickNote = true
            } label: {
                barLabel("速记", symbol: "bolt.fill")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("速记")

            // v0.6.12：明示这里的同步仅作用于当前项目（「同步全部」在主页底部工具条）
            Menu {
                Section {
                    Button("双向合并（不传播删除）") { synchronize() }
                    Button("以本地为准（先预览）") { previewMirror(.mirrorLocal) }
                    Button("以远端为准（先预览）") { previewMirror(.mirrorRemote) }
                } header: {
                    Text("仅同步当前项目；同步全部项目请回到主页使用「同步」按钮")
                }
            } label: {
                barLabel("同步本项目", symbol: "arrow.triangle.2.circlepath")
            }
            .accessibilityLabel("同步当前项目")

            Menu {
                Button("从 Zotero 导入") { showZotero = true }
                // v0.7.4：导入外部文件到项目根目录（PDF 自动渲染 Markdown）
                Button("导入文件（PDF/图像）…") {
                    importTargetDir = ""
                    showImporter = true
                }
                Button("更换图标") { showIconPicker = true }
                Button("更换封面") { showCoverPicker = true }
                Button("重建搜索索引") {
                    if let project { store.rebuildIndex(for: project, showNotice: true) }
                }
                Button(isBackfillingLabels ? "正在补全定理块标签…" : "补全定理块标签（全库）") {
                    backfillBlockLabels()
                }
                .disabled(isBackfillingLabels)
                Button("重命名项目") {
                    name = project?.name ?? ""
                    showRename = true
                }
                Button("删除项目", role: .destructive) { showDelete = true }
            } label: {
                barLabel("更多", symbol: "ellipsis")
            }
            .accessibilityLabel("更多")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous)
                .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
        }
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
        
    }

    private func reload() {
        guard let project else { return }
        do {
            nodes = try store.repository.scan(project: project)
            loadError = nil
            store.refreshProjectAppearances()
            loadAppearance()
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func createFile() {
        guard let project else { return }
        if let file = store.createMarkdown(project: project, name: newFileName) {
            openDocument(DocumentRoute(project: project, file: file))
            newFileName = ""
            reload()
        }
    }

    private func backfillBlockLabels() {
        guard let project, !isBackfillingLabels else { return }
        isBackfillingLabels = true
        loadError = nil
        store.notice = "正在按桌面同一算法补全定理块标签…"
        Task {
            defer { isBackfillingLabels = false }
            do {
                let stats = try await CoreService.backfillBlockLabels(
                    project: project,
                    repository: store.repository
                )
                store.notice = stats.summary
                store.rebuildIndex(for: project)
                reload()
            } catch {
                loadError = error.localizedDescription
            }
        }
    }

    private func synchronize() {
        guard let project, !store.syncInProgress else { return }
        guard store.beginBackgroundSync("双向合并中…") else { return }
        loadError = nil
        Task {
            defer { store.endBackgroundSync() }
            do {
                let report = try await CoreService.synchronize(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration
                )
                store.notice = report.summary
                store.rebuildIndex(for: project)
                reload()
            } catch {
                loadError = error.localizedDescription
            }
        }
    }

    private func previewMirror(_ mode: WebDAVMirrorMode) {
        guard let project, !store.syncInProgress else { return }
        guard store.beginBackgroundSync("正在检查同步变更…") else { return }
        loadError = nil
        Task {
            defer { store.endBackgroundSync() }
            do {
                let preview = try await CoreService.previewMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                if preview.blocked {
                    // v0.5.2：被阻止的预览（如远端目录不存在）也要展示原因，而不是误报「已一致」。
                    syncPreview = preview
                } else if preview.changeCount == 0 {
                    store.notice = "本地与远端已一致，无需执行镜像同步"
                } else {
                    syncPreview = preview
                }
            } catch {
                loadError = error.localizedDescription
            }
        }
    }

    private func executeMirror(_ mode: WebDAVMirrorMode) {
        guard let project, !store.syncInProgress else { return }
        guard store.beginBackgroundSync("\(mode.title)同步中…") else { return }
        loadError = nil
        Task {
            defer { store.endBackgroundSync() }
            do {
                let report = try await CoreService.executeMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                store.notice = report.summary
                store.rebuildIndex(for: project)
                reload()
            } catch {
                loadError = error.localizedDescription
            }
        }
    }
}


/// 镜像同步预览确认面板；项目详情页与库级同步面板共用。
struct SyncPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    let preview: WebDAVSyncPreview
    let onConfirm: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("同步模式", value: preview.mode.title)
                    LabeledContent("本地文件", value: "\(preview.localFiles)")
                    LabeledContent("远端文件", value: "\(preview.remoteFiles)")
                    LabeledContent("未变", value: "\(preview.unchanged)")
                    LabeledContent("上传", value: "\(preview.uploads.count)")
                    LabeledContent("拉取／覆盖", value: "\(preview.downloads.count)")
                    if preview.mode == .mirrorLocal {
                        LabeledContent("删除远端", value: "\(preview.deleteRemote.count)")
                            .foregroundStyle(preview.deleteRemote.isEmpty ? Color.primary : RFTheme.error)
                    } else {
                        LabeledContent("移入回收站", value: "\(preview.moveToTrash.count)")
                            .foregroundStyle(preview.moveToTrash.isEmpty ? Color.primary : RFTheme.warning)
                    }
                } footer: {
                    Text(preview.mode == .mirrorLocal
                         ? "以本地项目为权威端：上传本地新增和修改，覆盖远端同名文件，并删除远端多余文件。"
                         : "以远端项目为权威端：拉取远端新增和修改，覆盖本地同名文件，并把本地多余文件移入 .researchfusion/trash/。")
                }

                if let reason = preview.blockReason {
                    Section("删除警告") {
                        Label(reason, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(RFTheme.warning)
                    }
                }
                fileSection("上传", files: preview.uploads)
                fileSection("拉取／覆盖", files: preview.downloads)
                fileSection("删除远端", files: preview.deleteRemote)
                fileSection("移入本地回收站", files: preview.moveToTrash)
            }
            .navigationTitle("确认镜像同步")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(preview.mode.actionTitle, role: .destructive, action: onConfirm)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func fileSection(_ title: String, files: [String]) -> some View {
        if !files.isEmpty {
            Section(title) {
                ForEach(files.prefix(12), id: \.self) { file in
                    Text(file)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                }
                if files.count > 12 {
                    Text("… 另 \(files.count - 12) 项")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}

// MARK: - 项目图标选择

struct IconPickerSheet: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    let project: ResearchProject
    @State private var query = ""

    private var filtered: [TablerIconInfo] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return q.isEmpty ? TablerIcons.entries : TablerIcons.entries.filter { $0.n.contains(q) }
    }

    private var columns: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 4), count: 6)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVGrid(columns: columns, spacing: 4) {
                    ForEach(filtered, id: \.n) { icon in
                        Button {
                            store.setProjectIcon(project, icon: "tabler:\(icon.n)")
                            dismiss()
                        } label: {
                            iconGlyph(icon)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .background(project.icon == "tabler:\(icon.n)" ? RFTheme.accent.opacity(0.18) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 24)
            }
            .overlay {
                if TablerIcons.entries.isEmpty {
                    ContentUnavailableView("图标库未加载", systemImage: "square.grid.2x2", description: Text("请重新生成 Reader 资源，确保 tabler-icons.json 已打包。"))
                }
            }
            .searchable(text: $query, prompt: "搜索 \(TablerIcons.entries.count) 个 Tabler 图标")
            .navigationTitle("选择项目图标")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if project.icon != nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("移除") {
                            store.setProjectIcon(project, icon: nil)
                            dismiss()
                        }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func iconGlyph(_ icon: TablerIconInfo) -> some View {
        if let cp = Int(icon.c, radix: 16), let scalar = UnicodeScalar(cp) {
            Text(String(Character(scalar)))
                .font(.custom("tabler-icons", size: 23))
                .foregroundStyle(.primary)
        } else {
            Image(systemName: "questionmark")
        }
    }
}

// MARK: - 封面风格

private struct CoverStylePreset: Identifiable, Equatable {
    let id: String
    let name: String
    let colors: [Color]
    let accent: Color
    let variant: Int

    static let all: [CoverStylePreset] = [
        .init(id: "aurora", name: "极光", colors: [Color(hex: 0x172a46), Color(hex: 0x3e5c76), Color(hex: 0x9ab6a6)], accent: .mint, variant: 0),
        .init(id: "kraft", name: "牛皮纸", colors: [Color(hex: 0xe8ddc5), Color(hex: 0xcbb894)], accent: .brown, variant: 1),
        .init(id: "grid", name: "坐标纸", colors: [Color(hex: 0xe9efe8), Color(hex: 0xd5e4d8)], accent: .green, variant: 2),
        .init(id: "ink", name: "墨迹", colors: [Color(hex: 0x33404a), Color(hex: 0x111820)], accent: .white, variant: 3),
        .init(id: "sunset", name: "暮色", colors: [Color(hex: 0xe9b7a0), Color(hex: 0xb9757a), Color(hex: 0x45364e)], accent: .orange, variant: 4),
        .init(id: "ocean", name: "深海", colors: [Color(hex: 0x06283d), Color(hex: 0x0f6a7a)], accent: .cyan, variant: 5),
        .init(id: "lavender", name: "雾紫", colors: [Color(hex: 0xe7def2), Color(hex: 0xb9a7cf)], accent: .purple, variant: 6),
        .init(id: "paper", name: "纸白", colors: [Color(hex: 0xfbfaf6), Color(hex: 0xe9e5da)], accent: .red, variant: 7),
        .init(id: "forest", name: "森林", colors: [Color(hex: 0xcbdcce), Color(hex: 0x52705b)], accent: .green, variant: 8),
        .init(id: "night", name: "星夜", colors: [Color(hex: 0x111827), Color(hex: 0x28324b)], accent: .yellow, variant: 9),
        .init(id: "terracotta", name: "陶土", colors: [Color(hex: 0xd9a38b), Color(hex: 0xa85746)], accent: .orange, variant: 10),
        .init(id: "mint", name: "薄荷", colors: [Color(hex: 0xd9f2e5), Color(hex: 0x93cbb6)], accent: .teal, variant: 11),
    ]

    static let defaultCover = all[2]
}

private struct CoverStyleArtwork: View {
    let preset: CoverStylePreset
    var compact = false

    var body: some View {
        GeometryReader { proxy in
            let w = proxy.size.width
            let h = proxy.size.height
            ZStack {
                LinearGradient(colors: preset.colors, startPoint: .topLeading, endPoint: .bottomTrailing)
                switch preset.variant % 4 {
                case 0:
                    Circle().fill(preset.accent.opacity(0.22))
                        .frame(width: h * 1.1, height: h * 1.1)
                        .offset(x: w * 0.3, y: -h * 0.2)
                    Circle().strokeBorder(preset.accent.opacity(0.25), lineWidth: 1)
                        .frame(width: h * 0.75, height: h * 0.75)
                        .offset(x: -w * 0.28, y: h * 0.2)
                case 1:
                    ForEach(0..<8, id: \.self) { index in
                        Path { path in
                            let x = w * CGFloat(index) / 8
                            path.move(to: CGPoint(x: x, y: 0))
                            path.addLine(to: CGPoint(x: x, y: h))
                        }
                        .stroke(preset.accent.opacity(0.12), lineWidth: 1)
                    }
                case 2:
                    ForEach(1..<9, id: \.self) { index in
                        Path { path in
                            let y = h * CGFloat(index) / 9
                            path.move(to: CGPoint(x: 0, y: y))
                            path.addLine(to: CGPoint(x: w, y: y))
                        }
                        .stroke(preset.accent.opacity(0.12), lineWidth: 1)
                    }
                default:
                    Path { path in
                        path.move(to: CGPoint(x: -w * 0.05, y: h * 0.8))
                        path.addCurve(
                            to: CGPoint(x: w * 1.05, y: h * 0.45),
                            control1: CGPoint(x: w * 0.25, y: h * 0.25),
                            control2: CGPoint(x: w * 0.65, y: h * 0.95)
                        )
                    }
                    .stroke(preset.accent.opacity(0.24), lineWidth: compact ? 2 : 18)
                }
            }
        }
        .clipped()
    }
}

private extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }
}

// MARK: - 封面选择

private struct CoverPickerSheet: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    let project: ResearchProject
    let onChanged: () -> Void

    @State private var photoItem: PhotosPickerItem?
    @State private var images: [FileNode] = []
    @State private var busy = false
    @State private var error: String?
    @State private var aiPrompt = ""

    private var columnItems: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)
    }

    var body: some View {
        NavigationStack {
            Form {
                if busy {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在更新封面…").foregroundStyle(.secondary)
                        }
                    }
                }
                if let error {
                    Section {
                        Label(error, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(RFTheme.warning)
                            .font(.footnote)
                    }
                }

                Section {
                    PhotosPicker(selection: $photoItem, matching: .images) {
                        Label("从相册选择", systemImage: "photo.on.rectangle")
                    }
                    if images.isEmpty {
                        Text("项目中没有 PNG / JPEG 手稿图片")
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            LazyHGrid(rows: [GridItem(.fixed(74)), GridItem(.fixed(74))], spacing: 6) {
                                ForEach(images.prefix(40), id: \.relativePath) { node in
                                    ProjectCoverThumbnail(project: project, node: node) { image in
                                        save(image)
                                    }
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }
                } header: {
                    Text("照片与手稿")
                } footer: {
                    Text("手稿缩略图取自项目 notes / 图片文件；选择后会居中裁切为 3:1 封面。")
                }

                Section("风格封面") {
                    LazyVGrid(columns: columnItems, spacing: 7) {
                        ForEach(CoverStylePreset.all) { preset in
                            Button {
                                applyPreset(preset)
                            } label: {
                                VStack(spacing: 4) {
                                    CoverStyleArtwork(preset: preset, compact: true)
                                        .frame(height: 58)
                                        .clipShape(RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous))
                                    Text(preset.name)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                Section {
                    TextEditor(text: $aiPrompt)
                        .frame(minHeight: 76)
                        .font(.system(size: 13))
                    Button {
                        generateAI()
                    } label: {
                        Label("生成 3:1 项目封面", systemImage: "sparkles")
                    }
                    .disabled(aiPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
                } header: {
                    Text("AI 根据项目主题生成")
                } footer: {
                    Text("使用设置中的图像生成服务（OpenAI 兼容 /images/generations）。提示词会自动加入“无文字、编辑级研究封面”约束。")
                }

                if store.repository.coverImage(project: project) != nil {
                    Section {
                        Button("移除封面", role: .destructive) { removeCover() }
                    }
                }
            }
            .navigationTitle("更换项目封面")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .onChange(of: photoItem) { _, item in
                guard let item else { return }
                loadPhoto(item)
            }
            .task { loadContext() }
        }
        .presentationDetents([.medium, .large])
    }

    private func loadContext() {
        images = (try? store.repository.projectImages(project: project)) ?? []
        guard let root = try? store.repository.rootURL(for: project) else { return }
        let text = (try? String(contentsOf: root.appendingPathComponent("project.md"), encoding: .utf8)) ?? ""
        let body = text.replacingOccurrences(of: #"(?s)^---.*?---\s*"#, with: "", options: .regularExpression)
        let hint = body.split(separator: "\n")
            .map(String.init)
            .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty && !$0.hasPrefix("#") }
            .prefix(8)
            .joined(separator: " ")
        aiPrompt = "\(project.name)\(hint.isEmpty ? "" : "：\(hint.prefix(700))")"
    }

    private func loadPhoto(_ item: PhotosPickerItem) {
        busy = true
        error = nil
        Task {
            do {
                guard let data = try await item.loadTransferable(type: Data.self),
                      let image = UIImage(data: data) else {
                    throw CoreServiceError.remote("无法读取所选照片")
                }
                save(image)
            } catch {
                self.error = error.localizedDescription
                busy = false
            }
        }
    }

    private func save(_ image: UIImage) {
        guard let data = image.jpegData(compressionQuality: 0.92) else {
            error = "无法编码图片"
            busy = false
            return
        }
        let url = "data:image/jpeg;base64,\(data.base64EncodedString())"
        busy = true
        error = nil
        Task {
            do {
                _ = try await CoreService.saveCover(project: project, repository: store.repository, dataUrl: url)
                store.notice = "项目封面已更新"
                onChanged()
                dismiss()
            } catch {
                self.error = error.localizedDescription
                busy = false
            }
        }
    }

    private func applyPreset(_ preset: CoverStylePreset) {
        let renderer = ImageRenderer(content: CoverStyleArtwork(preset: preset).frame(width: 1800, height: 600))
        renderer.scale = 1
        guard let image = renderer.uiImage else {
            error = "风格封面渲染失败"
            return
        }
        save(image)
    }

    private func generateAI() {
        let config = ImageGenConfiguration(
            baseUrl: AppSettings.imageBaseURL,
            apiKey: AppSettings.imageAPIKey,
            model: AppSettings.imageModel
        )
        guard !config.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !config.apiKey.isEmpty else {
            error = "请先在设置中配置图像生成 Base URL 与 API Key。"
            return
        }
        let prompt = "Create a wide 3:1 editorial cover illustration for a research project. Theme: \(aiPrompt). Abstract, elegant, refined, no text, no letters, no logos, cohesive muted or scientific color palette, suitable as a subtle project banner background."
        busy = true
        error = nil
        Task {
            do {
                _ = try await CoreService.generateCover(
                    project: project,
                    repository: store.repository,
                    configuration: config,
                    prompt: prompt
                )
                store.notice = "AI 项目封面已生成"
                onChanged()
                dismiss()
            } catch {
                self.error = error.localizedDescription
                busy = false
            }
        }
    }

    private func removeCover() {
        busy = true
        error = nil
        Task {
            do {
                try await CoreService.clearCover(project: project, repository: store.repository)
                store.notice = "项目封面已移除"
                onChanged()
                dismiss()
            } catch {
                self.error = error.localizedDescription
                busy = false
            }
        }
    }
}

private struct ProjectCoverThumbnail: View {
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let node: FileNode
    let onPick: (UIImage) -> Void
    @State private var thumbnail: UIImage?

    var body: some View {
        Button {
            guard let url = try? store.repository.fileURL(project: project, file: node),
                  let image = UIImage(contentsOfFile: url.path) else { return }
            onPick(image)
        } label: {
            Group {
                if let thumbnail {
                    Image(uiImage: thumbnail).resizable().scaledToFill()
                } else {
                    Color.secondary.opacity(0.12)
                }
            }
            .frame(width: 104, height: 64)
            .clipShape(RoundedRectangle(cornerRadius: RFTheme.Radius.sm, style: .continuous))
            .overlay(alignment: .bottomLeading) {
                Text(node.name)
                    .font(.system(size: 8))
                    .lineLimit(1)
                    .padding(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.ultraThinMaterial)
            }
        }
        .buttonStyle(.plain)
        .task {
            guard let url = try? store.repository.fileURL(project: project, file: node) else { return }
            thumbnail = await Task.detached(priority: .utility) {
                UIImage(contentsOfFile: url.path)?.preparingThumbnail(of: CGSize(width: 208, height: 128))
            }.value
        }
    }
}

// MARK: - v0.7.4：条目封面（卡片画廊用）

/// 条目封面：第一张页图异步加载，无图回退种类图标底
private struct BundleCover: View {
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let node: FileNode
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    RFTheme.accent.opacity(0.1)
                    Image(systemName: node.bundleKind == "literature" ? "book" : node.bundleKind == "note" ? "note.text" : "shippingbox")
                        .font(.system(size: 30))
                        .foregroundStyle(RFTheme.accent)
                }
            }
        }
        .task(id: node.relativePath) { load() }
    }

    private func load() {
        guard let cover = node.coverImageNode,
              let url = try? store.repository.fileURL(project: project, file: cover) else { return }
        image = UIImage(contentsOfFile: url.path)
    }
}

// MARK: - v0.8.0：命名视图辅助（与桌面 .rfviews.json 同构的读写/归一化）

struct GalleryNamedViews {
    static let defaultID = "default"

    var file: RFNamedViewsFile

    /// 读取并归一化：保证「默认」视图存在、active 指向存在的视图。
    static func load(repo: ProjectRepository, project: ResearchProject, dirRel: String) -> GalleryNamedViews {
        var f = repo.namedViews(project: project, dirRel: dirRel) ?? RFNamedViewsFile()
        var views = f.views ?? []
        if !views.contains(where: { $0.id == defaultID }) {
            views.insert(RFNamedView(id: defaultID, name: "默认", view: nil, sort: nil, order: nil), at: 0)
        }
        f.views = views
        if f.active == nil || !views.contains(where: { $0.id == f.active }) {
            f.active = defaultID
        }
        return GalleryNamedViews(file: f)
    }

    func view(id: String) -> RFNamedView? { file.views?.first { $0.id == id } }

    mutating func update(id: String, _ mutate: (inout RFNamedView) -> Void) {
        guard let idx = file.views?.firstIndex(where: { $0.id == id }) else { return }
        mutate(&file.views![idx])
    }

    func save(repo: ProjectRepository, project: ResearchProject, dirRel: String) throws {
        try repo.writeNamedViews(project: project, dirRel: dirRel, file: file)
    }
}

// MARK: - v0.7.4：子目录画廊（卡片模式点目录卡进入）

struct SubdirGalleryView: View {
    @EnvironmentObject private var store: LibraryStore
    @EnvironmentObject private var padDocTabs: PadDocTabs
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let projectID: UUID
    let dirRel: String
    /// v0.8.2：全局悬浮条（由 HomeView / 上层页面显式下发）。
    var padBar: PadBarChrome? = nil
    /// v0.8.2：侧栏开关。
    var padSidebar: PadSidebarControl? = nil
    @State private var nodes: [FileNode] = []
    @State private var viewMode: GalleryViewMode = (UserDefaults.standard.string(forKey: galleryViewModeKey) ?? "list") == "cards" ? .cards : .list
    @State private var expandedBundles: Set<String> = []
    @State private var activeDocument: DocumentRoute?
    @State private var pendingDeleteNode: FileNode?
    @State private var showImporter = false
    /// v0.8.26：iPhone 子目录页的文件树 sheet。
    @State private var showFileTree = false
    @State private var fileTreePick: FileTreePick?
    @State private var fileTreeDirectory: FileTreeDirectoryRoute?
    // v0.7.7：排序（名称/导入日期/关联笔记）与派生数据（关联计数、日期缓存）
    @State private var sortKey: String = "name"
    @State private var sortAsc = true
    @State private var relatedCounts: [String: Int] = [:]
    @State private var itemDates: [String: Date] = [:]
    /// v0.7.8：引用本条目的笔记显示名（卡片 @slug 气泡用），条目 rel → [@笔记名, …]
    @State private var relatedNotes: [String: [String]] = [:]
    // v0.8.0：命名视图（与桌面 v0.12.7 .rfviews.json 同构）
    @State private var namedViews = GalleryNamedViews(file: RFNamedViewsFile())
    @State private var activeViewID = GalleryNamedViews.defaultID
    @State private var showSaveViewSheet = false
    @State private var newViewName = ""
    @State private var viewToRename: RFNamedView?
    @State private var renameNode: FileNode?
    @State private var renameText = ""

    /// v0.9.3：打开文档——iPad 走右侧主窗口标签页；iPhone 维持推入导航。
    private func openDocument(_ route: DocumentRoute) {
        if horizontalSizeClass == .regular {
            padDocTabs.open(route)
        } else {
            activeDocument = route
        }
    }
    @Environment(\.dismiss) private var dismiss

    private var project: ResearchProject? { store.project(id: projectID) }

    /// v0.8.0：面包屑路径段（rel 前缀累积）。
    private struct PathSeg: Identifiable {
        let name: String
        let rel: String
        var id: String { rel }
    }

    private var pathSegments: [PathSeg] {
        var out: [PathSeg] = []
        var acc = ""
        for part in dirRel.split(separator: "/").map(String.init) {
            acc = acc.isEmpty ? part : "\(acc)/\(part)"
            out.append(PathSeg(name: part, rel: acc))
        }
        return out
    }

    private var directory: FileNode? {
        func find(_ list: [FileNode]) -> FileNode? {
            for node in list {
                if node.relativePath == dirRel { return node }
                if let hit = find(node.children ?? []) { return hit }
            }
            return nil
        }
        return find(nodes)
    }

    private var prepared: [FileNode] {
        (directory?.children ?? []).map { node in
            guard node.isBundle, !expandedBundles.contains(node.relativePath) else { return node }
            return FileNode(relativePath: node.relativePath, name: node.name, isDirectory: true, children: nil)
        }
    }

    /// v0.7.7：按排序键整理后的陈列列表。
    private var sortedNodes: [FileNode] {
        func dateOf(_ node: FileNode) -> Date {
            itemDates[node.relativePath] ?? original(node.relativePath)?.earliestModificationDate ?? .distantPast
        }
        let sorted: [FileNode]
        switch sortKey {
        case "date":
            sorted = prepared.sorted { dateOf($0) < dateOf($1) }
        case "related":
            sorted = prepared.sorted { (relatedCounts[$0.relativePath] ?? 0) > (relatedCounts[$1.relativePath] ?? 0) }
        default:
            sorted = prepared.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        }
        return sortAsc ? sorted : Array(sorted.reversed())
    }

    /// v0.8.0：当前排序规格（嵌套，与桌面同构）。
    private var currentSort: RFSortSpec { RFSortSpec(key: sortKey, dir: sortAsc ? "asc" : "desc") }

    /// v0.8.0：把当前 viewMode/sortKey/sortAsc 写回激活视图，并双写
    /// `.rfviews.json`（注册表）与 `.rfview.json`（激活视图镜像，桌面/iOS 互通）。
    private func persistActiveView(project: ResearchProject) {
        namedViews.update(id: activeViewID) { v in
            v.view = viewMode.rawValue
            v.sort = currentSort
        }
        try? namedViews.save(repo: store.repository, project: project, dirRel: dirRel)
        try? store.repository.writeDirectoryViewState(
            project: project,
            dirRel: dirRel,
            state: RFDirectoryViewState(view: viewMode.rawValue, sort: currentSort)
        )
    }

    /// v0.8.0：应用一份目录视图状态到本地控件（不写盘）。
    private func applyState(_ st: RFDirectoryViewState) {
        if let v = st.view { viewMode = v == "cards" ? .cards : .list }
        if let k = st.sort?.key { sortKey = k }
        if let d = st.sort?.dir { sortAsc = d != "desc" }
    }

    private func activateView(id: String, project: ResearchProject) {
        activeViewID = id
        namedViews.file.active = id
        // 缺字段的视图（如刚建的）以当前状态填充
        namedViews.update(id: id) { v in
            if v.view == nil { v.view = viewMode.rawValue }
            if v.sort == nil { v.sort = currentSort }
        }
        if let v = namedViews.view(id: id) {
            applyState(RFDirectoryViewState(view: v.view, sort: v.sort))
        }
        persistActiveView(project: project)
    }

    /// v0.8.0：把当前视图另存为命名视图（含默认最多 7 个，与桌面上限一致）。
    private func saveCurrentAsView(name: String, project: ResearchProject) {
        let named = (namedViews.file.views ?? []).filter { $0.id != GalleryNamedViews.defaultID }
        guard named.count < 6, !name.isEmpty else { return }
        let id = "v" + String(Int(Date().timeIntervalSince1970 * 1000), radix: 36)
        var views = namedViews.file.views ?? []
        views.append(RFNamedView(id: id, name: name, view: viewMode.rawValue, sort: currentSort, order: nil))
        namedViews.file.views = views
        activateView(id: id, project: project)
    }

    private func deleteView(id: String, project: ResearchProject) {
        guard id != GalleryNamedViews.defaultID else { return }
        namedViews.file.views = (namedViews.file.views ?? []).filter { $0.id != id }
        if activeViewID == id {
            activeViewID = GalleryNamedViews.defaultID
            namedViews.file.active = activeViewID
            if let v = namedViews.view(id: activeViewID) {
                applyState(RFDirectoryViewState(view: v.view, sort: v.sort))
            }
        }
        persistActiveView(project: project)
    }

    /// v0.8.0：面包屑跳转——目标非本目录则逐层 dismiss，目标即本目录则清目标。
    private func handlePopTarget() {
        guard let target = store.galleryPopTarget else { return }
        if target == dirRel {
            store.galleryPopTarget = nil
        } else {
            dismiss()
        }
    }

    /// v0.7.7：关联笔记计数（扫 notes/**/*.md 的 @slug，排除内部坐标前缀）＋日期缓存。
    private func computeDerived(project: ResearchProject) {
        let repo = store.repository
        var dates: [String: Date] = [:]
        for node in prepared {
            var date: Date? = nil
            if let iso = repo.readBundleMeta(project: project, rel: node.relativePath, isDirectory: true)?.importedAt {
                date = ISO8601DateFormatter().date(from: iso)
            }
            dates[node.relativePath] = date ?? original(node.relativePath)?.earliestModificationDate
        }
        itemDates = dates
        relatedNotes = [:]
        let literature = prepared.filter { $0.bundleKind == "literature" }
        guard !literature.isEmpty else { return }
        var counts = [String: Int](uniqueKeysWithValues: literature.map { ($0.relativePath, 0) })
        var refs: [String: [String]] = [:]
        let noteFiles = nodes.flatMap { flattenNode($0) }.filter {
            !$0.isDirectory && $0.relativePath.hasPrefix("notes/")
                && $0.name.lowercased().hasSuffix(".md") && !$0.name.lowercased().hasSuffix(".raw.md")
        }
        let refRe = try? NSRegularExpression(pattern: #"@(?!eq:|fig:|tbl:|sec:|thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:|hl:)([A-Za-z0-9][A-Za-z0-9_-]*)"#)
        for note in noteFiles {
            guard let text = try? repo.readText(project: project, file: note) else { continue }
            var found = Set<String>()
            if let refRe {
                let nsRange = NSRange(text.startIndex..., in: text)
                for match in refRe.matches(in: text, range: nsRange) where match.numberOfRanges > 1 {
                    if let r = Range(match.range(at: 1), in: text) {
                        found.insert(String(text[r]).lowercased())
                    }
                }
            }
            // v0.7.8：同时记下笔记显示名（去 .md 后缀），供卡片 @slug 气泡列出
            let noteDisplay = note.name.hasSuffix(".md") ? String(note.name.dropLast(3)) : note.name
            // v0.12.42：引用 slug 取 literature/<slug> 的目录名（与桌面 citeKeyOfRel 同源），
            // 不再用可能被展示名/自定义名影响的 item.name 硬匹配。
            for item in literature {
                let parts = item.relativePath.split(separator: "/", omittingEmptySubsequences: true)
                guard parts.count >= 2, parts[0] == "literature",
                      found.contains(String(parts[1]).lowercased()) else { continue }
                counts[item.relativePath, default: 0] += 1
                refs[item.relativePath, default: []].append(noteDisplay)
            }
        }
        relatedCounts = counts
        relatedNotes = refs
    }

    private func flattenNode(_ node: FileNode) -> [FileNode] {
        [node] + (node.children ?? []).flatMap(flattenNode)
    }
    /// v0.8.0：面包屑行（项目名 + 路径段 + ☆收藏）。点击段设跳转目标，靠 handlePopTarget 链式返回。
    private var breadcrumbBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button { store.galleryPopTarget = "" } label: {
                    Text(project?.name ?? "项目")
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                }
                ForEach(pathSegments) { seg in
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                    Button { store.galleryPopTarget = seg.rel } label: {
                        Text(seg.name).font(.subheadline).lineLimit(1)
                    }
                }
                Spacer().frame(width: 4)
                Button { store.toggleGalleryFavorite(projectID: projectID, rel: dirRel) } label: {
                    Image(systemName: store.isGalleryFavorite(projectID: projectID, rel: dirRel) ? "star.fill" : "star")
                        .foregroundStyle(.yellow)
                }
                .accessibilityLabel("收藏此目录")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(RFTheme.canvas)
    }

    /// v0.8.0：命名视图标签条（与桌面视图页签同构；长按可重命名/删除）。
    private var viewsTabStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(namedViews.file.views ?? []) { v in
                    Button { if let project { activateView(id: v.id, project: project) } } label: {
                        Text(v.name)
                            .font(.subheadline)
                            .lineLimit(1)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule().fill(activeViewID == v.id ? RFTheme.accent.opacity(0.18) : RFTheme.surface)
                            )
                            .overlay(Capsule().stroke(activeViewID == v.id ? RFTheme.accent : Color.clear, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        if v.id != GalleryNamedViews.defaultID {
                            Button { viewToRename = v; renameText = v.name } label: { Label("重命名", systemImage: "pencil") }
                            Divider()
                            Button(role: .destructive) { if let project { deleteView(id: v.id, project: project) } } label: {
                                Label("删除视图", systemImage: "trash")
                            }
                        }
                    }
                }
                Button { newViewName = ""; showSaveViewSheet = true } label: {
                    Label("存为视图", systemImage: "plus")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
    }

    var body: some View {
        galleryStage2
            .overlay {
                if let padBar {
                    PadBarHost(chrome: padBar)
                }
            }
            .modifier(PadSidebarToolbar(control: padSidebar))
    }

    private var galleryStage1: some View {
        Group {
            if let project {
                VStack(spacing: 0) {
                    breadcrumbBar
                    viewsTabStrip
                    if viewMode == .cards {
                        ScrollView {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 12)], spacing: 12) {
                                ForEach(sortedNodes) { (node: FileNode) in
                                    AnyView(nodeContent(node, project: project))
                                }
                            }
                            .padding(14)
                        }
                        .background(RFTheme.surface)
                    } else {
                        tableContent(project: project)
                    }
                }
            } else {
                ContentUnavailableView("项目不存在", systemImage: "folder.badge.questionmark")
            }
        }
        .navigationTitle(directory?.name ?? dirRel)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // v0.7.7：排序菜单（名称/导入日期/关联笔记，persist 到 .rfview.json）
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Picker("排序方式", selection: $sortKey) {
                        Label("按名称", systemImage: "textformat").tag("name")
                        Label("按导入日期", systemImage: "calendar").tag("date")
                        Label("按关联笔记", systemImage: "link").tag("related")
                    }
                    Button { sortAsc.toggle() } label: {
                        Label(sortAsc ? "当前升序（点击改降序）" : "当前降序（点击改升序）", systemImage: sortAsc ? "arrow.up" : "arrow.down")
                    }
                } label: {
                    Image(systemName: "arrow.up.arrow.down")
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("排序")
            }
            ToolbarItem(placement: .primaryAction) {
                Button {
                    let nextMode: GalleryViewMode = viewMode == .list ? .cards : .list
                    viewMode = nextMode
                    UserDefaults.standard.set(nextMode.rawValue, forKey: galleryViewModeKey)
                    // v0.8.0：每目录独立记忆视图与排序（.rfviews.json 注册表 + .rfview.json 镜像双写）
                    if let project { persistActiveView(project: project) }
                } label: {
                    Image(systemName: viewMode == .list ? "square.grid.2x2" : "list.bullet")
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
            }
            if horizontalSizeClass != .regular {
                ToolbarItem(placement: .primaryAction) {
                    Button { showFileTree = true } label: {
                        Image(systemName: "list.bullet.indent")
                            .frame(width: 30, height: 30)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("目录")
                }
            }
        }
        .sheet(isPresented: $showFileTree, onDismiss: applyFileTreePick) {
            if let project {
                FileTreeSheetView(projectID: projectID, currentRel: dirRel) { pick in
                    fileTreePick = pick
                }
            }
        }
        .navigationDestination(item: $fileTreeDirectory) { route in
            SubdirGalleryView(projectID: projectID, dirRel: route.rel, padBar: padBar, padSidebar: padSidebar)
        }
        .navigationDestination(item: $activeDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        .navigationDestination(for: String.self) { rel in
            SubdirGalleryView(projectID: projectID, dirRel: rel, padBar: padBar, padSidebar: padSidebar)
        }
        .fileImporter(isPresented: $showImporter, allowedContentTypes: [.pdf, .image], allowsMultipleSelection: true) { result in
            guard let project, case .success(let urls) = result else { return }
            Task {
                do {
                    let imported = try store.repository.importExternalFiles(project: project, directory: dirRel, urls: urls)
                    store.notice = "已导入 \(imported.count) 个文件到 \(dirRel)"
                    for node in imported where node.name.lowercased().hasSuffix(".pdf") {
                        _ = try? await CoreService.convertPDF(project: project, file: node, repository: store.repository, configuration: AppSettings.oxrConfiguration)
                    }
                    store.rebuildIndex(for: project)
                    reload(project: project)
                } catch {
                    store.notice = "导入失败：\(error.localizedDescription)"
                }
            }
        }
    }

    /// v0.8.26：文件树 sheet 关闭后再导航。
    private func applyFileTreePick() {
        guard let pick = fileTreePick, let project else { fileTreePick = nil; return }
        fileTreePick = nil
        switch pick {
        case .directory(let rel):
            DispatchQueue.main.async { fileTreeDirectory = FileTreeDirectoryRoute(rel: rel) }
        case .file(let file):
            DispatchQueue.main.async { openDocument(DocumentRoute(project: project, file: file)) }
        }
    }

    private var galleryStage2: some View {
        galleryStage1
        .alert("删除项目内容？", isPresented: Binding(
            get: { pendingDeleteNode != nil },
            set: { if !$0 { pendingDeleteNode = nil } }
        )) {
            Button("取消", role: .cancel) { pendingDeleteNode = nil }
            Button("删除", role: .destructive) {
                guard let project, let node = pendingDeleteNode else { return }
                pendingDeleteNode = nil
                try? store.repository.delete(project: project, file: node)
                store.rebuildIndex(for: project)
                reload(project: project)
            }
        } message: {
            Text("将永久删除“\(pendingDeleteNode?.name ?? "")”。")
        }
        .task(id: project?.relativePath) {
            if let project {
                reload(project: project)
                // v0.8.0：命名视图注册表 → 激活视图；.rfview.json 镜像覆盖（桌面/iOS 互通）
                namedViews = GalleryNamedViews.load(repo: store.repository, project: project, dirRel: dirRel)
                activeViewID = namedViews.file.active ?? GalleryNamedViews.defaultID
                if let v = namedViews.view(id: activeViewID) {
                    applyState(RFDirectoryViewState(view: v.view, sort: v.sort))
                }
                // v0.7.6/0.8.0：本目录的 .rfview.json 镜像优先于注册表里的激活视图快照
                if let st = store.repository.directoryViewState(project: project, dirRel: dirRel) {
                    applyState(st)
                }
                // v0.7.6：陈列即给缺元数据的条目盖章 .rfbundle.json（已有不覆盖）
                for node in prepared where node.isBundle {
                    store.repository.stampBundleImported(project: project, rel: node.relativePath, isDirectory: true)
                }
                // v0.7.7：关联笔记计数 + 日期缓存
                computeDerived(project: project)
            }
        }
        .onChange(of: sortKey) { _, _ in
            if let project { persistActiveView(project: project) }
        }
        .onChange(of: sortAsc) { _, _ in
            if let project { persistActiveView(project: project) }
        }
        // v0.8.0：面包屑链式返回（目标在栈中逐层 dismiss；onChange 兜底目标设置时已可见的情形）
        .onAppear {
            handlePopTarget()
            // v0.12.42：从笔记/编辑器返回时重新读盘计算，避免「关联笔记」计数停留在进入目录时的旧值。
            if let project {
                reload(project: project)
                computeDerived(project: project)
            }
        }
        .onChange(of: store.galleryPopTarget) { _, _ in handlePopTarget() }
        .alert("存为视图", isPresented: $showSaveViewSheet) {
            TextField("视图名称", text: $newViewName)
            Button("保存") { if let project { saveCurrentAsView(name: newViewName.trimmingCharacters(in: .whitespaces), project: project) } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("把当前的视图方式与排序保存为一个命名视图（最多 6 个，与桌面端互通）。")
        }
        .alert("重命名视图", isPresented: Binding(
            get: { viewToRename != nil },
            set: { if !$0 { viewToRename = nil } }
        )) {
            TextField("视图名称", text: $renameText)
            Button("保存") {
                if let v = viewToRename, let project {
                    namedViews.update(id: v.id) { $0.name = renameText.trimmingCharacters(in: .whitespaces) }
                    try? namedViews.save(repo: store.repository, project: project, dirRel: dirRel)
                }
                viewToRename = nil
            }
            Button("取消", role: .cancel) { viewToRename = nil }
        }
        .alert("重命名条目", isPresented: Binding(
            get: { renameNode != nil },
            set: { if !$0 { renameNode = nil } }
        )) {
            TextField("名称", text: $renameText)
            Button("保存") { performEntryRename() }
            Button("取消", role: .cancel) { renameNode = nil }
        } message: {
            Text("notes 条目将统一为「yy-MM-dd-短标题」，目录与主文件同名。")
        }
    }

    private func performEntryRename() {
        guard let node = renameNode, let project else {
            renameNode = nil
            return
        }
        do {
            _ = try store.repository.rename(project: project, file: node, to: renameText)
            renameNode = nil
            reload(project: project)
        } catch {
            store.errorMessage = error.localizedDescription
        }
    }

    @ViewBuilder
    private func nodeContent(_ node: FileNode, project: ResearchProject) -> some View {
        if node.isDirectory && node.isBundle {
            SubdirBundleCard(project: project, node: node, original: original(node.relativePath) ?? node, relatedCount: relatedCounts[node.relativePath] ?? 0, relatedSlugs: relatedNotes[node.relativePath] ?? []) {
                store.recordPageOpen(project: project, file: $0)
                openDocument(DocumentRoute(project: project, file: $0))
            } toggleExpand: {
                if expandedBundles.contains(node.relativePath) {
                    expandedBundles.remove(node.relativePath)
                } else {
                    expandedBundles.insert(node.relativePath)
                }
            } isExpanded: {
                expandedBundles.contains(node.relativePath)
            } importHere: {
                showImporter = true
            } delete: {
                pendingDeleteNode = node
            } rename: {
                renameNode = original(node.relativePath) ?? node
                renameText = node.name
            }
        } else if node.isDirectory {
            NavigationLink(value: node.relativePath) {
                Label(node.name, systemImage: node.symbol)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .contextMenu {
                Button { showImporter = true } label: { Label("导入文件到此处…", systemImage: "tray.and.arrow.down") }
                Divider()
                Button(role: .destructive) { pendingDeleteNode = node } label: { Label("删除目录及其中内容…", systemImage: "trash") }
            }
        } else {
            Button {
                store.recordPageOpen(project: project, file: node)
                openDocument(DocumentRoute(project: project, file: node))
            } label: {
                Label(node.name, systemImage: node.symbol)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button {
                    store.recordPageOpen(project: project, file: node)
                    openDocument(DocumentRoute(project: project, file: node))
                } label: { Label("打开", systemImage: "doc") }
                if let url = try? store.repository.fileURL(project: project, file: node) {
                    ShareLink(item: url) { Label("分享", systemImage: "square.and.arrow.up") }
                }
                Divider()
                Button(role: .destructive) { pendingDeleteNode = node } label: { Label("删除文件…", systemImage: "trash") }
            }
        }
    }

    // MARK: - v0.8.1：列表模式＝表格（对齐桌面 v0.12.7 列表列，不显示封面截图）

    private func tableContent(project: ResearchProject) -> some View {
        VStack(spacing: 0) {
            tableHeader
            hairline
            ScrollView {
                LazyVStack(spacing: 0) {
                    if sortedNodes.isEmpty {
                        Text("此目录还没有条目")
                            .font(.system(size: 13))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 40)
                    } else {
                        ForEach(sortedNodes) { (node: FileNode) in
                            tableRow(node, project: project)
                            hairline
                        }
                    }
                    importRow
                }
            }
            .refreshable { reload(project: project) }
        }
        .background(RFTheme.canvas)
    }

    private var tableHeader: some View {
        let compact = horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700
        return HStack(spacing: 10) {
            sortHeader("引用名 / 名称", key: "name")
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(1)
            sortHeader("关联笔记", key: "related")
                .frame(width: compact ? 52 : GalleryTableMetrics.related, alignment: .leading)
            if !compact {
                sortHeader("导入日期", key: "date")
                    .frame(width: GalleryTableMetrics.date, alignment: .leading)
                Text("作者")
                    .frame(width: GalleryTableMetrics.authors, alignment: .leading)
            }
            Text("更多")
                .frame(width: compact ? 34 : GalleryTableMetrics.more, alignment: .leading)
        }
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    /// 表格行分隔线（用户要求每行可见，用显式细线替代 Divider 的默认极浅色）。
    private var hairline: some View {
        Rectangle()
            .fill(Color.primary.opacity(0.09))
            .frame(height: 0.5)
    }

    private func sortHeader(_ title: String, key: String) -> some View {
        Button {
            if sortKey == key {
                sortAsc.toggle()
            } else {
                sortKey = key
                sortAsc = true
            }
            if let project { persistActiveView(project: project) }
        } label: {
            HStack(spacing: 3) {
                Text(title)
                if sortKey == key {
                    Text(sortAsc ? "↑" : "↓")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(RFTheme.accent)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func tableRow(_ node: FileNode, project: ResearchProject) -> some View {
        if node.isDirectory && node.isBundle {
            BundleTableRow(
                project: project,
                node: node,
                original: original(node.relativePath) ?? node,
                relatedCount: relatedCounts[node.relativePath] ?? 0,
                open: { file in
                    store.recordPageOpen(project: project, file: file)
                    openDocument(DocumentRoute(project: project, file: file))
                },
                importHere: { showImporter = true },
                delete: { pendingDeleteNode = node },
                rename: { renameNode = original(node.relativePath) ?? node; renameText = node.name }
            )
        } else if node.isDirectory {
            NavigationLink(value: node.relativePath) {
                plainTableRow(node)
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button { showImporter = true } label: { Label("导入文件到此处…", systemImage: "tray.and.arrow.down") }
                Divider()
                Button(role: .destructive) { pendingDeleteNode = node } label: { Label("删除目录及其中内容…", systemImage: "trash") }
            }
        } else {
            Button {
                store.recordPageOpen(project: project, file: node)
                openDocument(DocumentRoute(project: project, file: node))
            } label: {
                plainTableRow(node)
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button {
                    store.recordPageOpen(project: project, file: node)
                    openDocument(DocumentRoute(project: project, file: node))
                } label: { Label("打开", systemImage: "doc") }
                if let url = try? store.repository.fileURL(project: project, file: node) {
                    ShareLink(item: url) { Label("分享", systemImage: "square.and.arrow.up") }
                }
                Divider()
                Button(role: .destructive) { pendingDeleteNode = node } label: { Label("删除文件…", systemImage: "trash") }
            }
        }
    }

    private func plainTableRow(_ node: FileNode) -> some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: node.symbol)
                    .font(.system(size: 15))
                    .foregroundStyle(RFTheme.accent)
                Text(node.name)
                    .font(.system(size: 13))
                    .lineLimit(1)
                if node.isDirectory {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)
            Text("—").font(.system(size: 12)).foregroundStyle(.tertiary).frame(width: (horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700) ? 52 : GalleryTableMetrics.related, alignment: .leading)
            if !(horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700) {
                Text("—").font(.system(size: 12)).foregroundStyle(.tertiary).frame(width: GalleryTableMetrics.date, alignment: .leading)
                Text("—").font(.system(size: 12)).foregroundStyle(.tertiary).frame(width: GalleryTableMetrics.authors, alignment: .leading)
            }
            Color.clear.frame(width: (horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700) ? 34 : GalleryTableMetrics.more, height: 1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .contentShape(Rectangle())
    }

    private var importRow: some View {
        Button { showImporter = true } label: {
            Label("导入文件到此处…", systemImage: "plus")
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 12)
                .padding(.horizontal, 14)
                .background(
                    RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
                        .strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [4]))
                        .foregroundStyle(.tertiary)
                )
        }
        .buttonStyle(.plain)
        .padding(14)
    }

    private func original(_ rel: String) -> FileNode? {
        func find(_ list: [FileNode]) -> FileNode? {
            for node in list {
                if node.relativePath == rel { return node }
                if let hit = find(node.children ?? []) { return hit }
            }
            return nil
        }
        return find(nodes)
    }

    private func reload(project: ResearchProject) {
        nodes = (try? store.repository.scan(project: project)) ?? []
    }
}

// MARK: - v0.8.1：条目派生数据与菜单（表格行与卡片共用）

private func bundleDateLabel(repository: ProjectRepository, project: ResearchProject, original: FileNode) -> String? {
    let formatter = DateFormatter()
    formatter.dateFormat = "yyyy-MM-dd"
    formatter.locale = Locale(identifier: "en_US_POSIX")
    if let iso = repository.readBundleMeta(project: project, rel: original.relativePath, isDirectory: true)?.importedAt,
       let date = ISO8601DateFormatter().date(from: iso) {
        return formatter.string(from: date)
    }
    if let date = original.earliestModificationDate {
        return formatter.string(from: date)
    }
    return nil
}

private func bundleAuthors(repository: ProjectRepository, project: ResearchProject, original: FileNode) -> [String] {
    if let bib = original.bundleAux.first(where: { $0.name.lowercased().hasSuffix(".bib") }),
       let text = try? repository.readText(project: project, file: bib),
       let parsed = bibAuthors(from: text), !parsed.isEmpty {
        return parsed
    }
    if let md = original.mainMarkdown,
       let text = try? repository.readText(project: project, file: md),
       let parsed = frontMatterAuthors(in: text), !parsed.isEmpty {
        return parsed
    }
    return []
}

private func bibAuthors(from text: String) -> [String]? {
    guard let re = try? NSRegularExpression(pattern: #"(?is)author\s*=\s*[{"](.*?)[}"]"#) else { return nil }
    let nsRange = NSRange(text.startIndex..., in: text)
    guard let match = re.firstMatch(in: text, range: nsRange), match.numberOfRanges > 1,
          let r = Range(match.range(at: 1), in: text) else { return nil }
    var body = String(text[r])
        .replacingOccurrences(of: "{", with: "")
        .replacingOccurrences(of: "}", with: "")
    if let reAnd = try? NSRegularExpression(pattern: #"\s+and\s+"#, options: .caseInsensitive) {
        body = reAnd.stringByReplacingMatches(in: body, range: NSRange(body.startIndex..., in: body), withTemplate: "\n")
    }
    return body.components(separatedBy: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

private func frontMatterAuthors(in text: String) -> [String]? {
    var lines = text.components(separatedBy: "\n")
    guard lines.first?.trimmingCharacters(in: .whitespaces) == "---" else { return nil }
    lines.removeFirst()
    for line in lines {
        let t = line.trimmingCharacters(in: .whitespaces)
        if t == "---" { return nil }
        for key in ["authors:", "author:"] where t.hasPrefix(key) {
            var raw = String(t.dropFirst(key.count))
            raw = raw.replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: "")
                .replacingOccurrences(of: "\"", with: "").replacingOccurrences(of: "'", with: "")
            return raw.components(separatedBy: CharacterSet(charactersIn: ",，;；"))
                .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        }
    }
    return nil
}

/// 条目菜单（卡片省略号与表格行共用）。表格行不展示包内容，toggleExpand 传 nil 即不出现该入口。
@ViewBuilder
private func bundleMenuItems(
    original: FileNode,
    open: @escaping (FileNode) -> Void,
    toggleExpand: (() -> Void)?,
    isExpanded: (() -> Bool)?,
    rename: @escaping () -> Void,
    importHere: @escaping () -> Void,
    delete: @escaping () -> Void
) -> some View {
    ForEach(original.bundleFacets) { facet in
        if let file = (original.children ?? []).first(where: { $0.relativePath == facet.id }) {
            Button { open(file) } label: {
                Label("打开：\(facet.label)", systemImage: facet.kind == "pdf" ? "doc.richtext" : facet.kind == "image" ? "photo" : "text.alignleft")
            }
        }
    }
    let aux = original.bundleAux
    if !aux.isEmpty {
        Divider()
        ForEach(aux, id: \.relativePath) { file in
            Button { open(file) } label: { Label(file.name, systemImage: file.symbol) }
        }
    }
    Divider()
    if let toggleExpand, let isExpanded {
        Button(action: toggleExpand) {
            Label(isExpanded() ? "隐藏包内容" : "显示包内容", systemImage: "shippingbox")
        }
    }
    Button(action: rename) { Label("重命名…", systemImage: "pencil") }
    Button(action: importHere) { Label("导入文件到此处…", systemImage: "tray.and.arrow.down") }
    Divider()
    Button(role: .destructive, action: delete) { Label("删除条目…", systemImage: "trash") }
}

/// v0.8.1：列表表格各栏固定宽度（表头与数据行共用，保证对齐）。
private enum GalleryTableMetrics {
    static let related: CGFloat = 64
    static let date: CGFloat = 96
    static let authors: CGFloat = 180
    static let more: CGFloat = 40
}

/// v0.8.1：列表模式的一行（桌面 v0.12.7 列表列：名称 / 关联笔记 / 导入日期 / 作者 / 更多）
private struct BundleTableRow: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let project: ResearchProject
    let node: FileNode
    let original: FileNode
    let relatedCount: Int
    let open: (FileNode) -> Void
    let importHere: () -> Void
    let delete: () -> Void
    let rename: () -> Void
    @State private var dateLabel: String?
    @State private var authors: [String] = []

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: iconName)
                    .font(.system(size: 15))
                    .foregroundStyle(RFTheme.accent)
                Text(original.bundleDisplayName)
                    .font(.system(size: 13))
                    .lineLimit(1)
                Text(original.bundleKindLabel)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .overlay(Capsule().stroke(Color.secondary.opacity(0.35), lineWidth: 0.7))
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .layoutPriority(1)

            Text("\(relatedCount)")
                .font(.system(size: 12))
                .foregroundStyle(.secondary)
                .frame(width: (horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700) ? 52 : GalleryTableMetrics.related, alignment: .leading)

            if !(horizontalSizeClass == .compact || UIScreen.main.bounds.width < 700) {
                Text(dateLabel ?? "—")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                    .frame(width: GalleryTableMetrics.date, alignment: .leading)

                authorBubbles
                    .frame(width: GalleryTableMetrics.authors, alignment: .leading)
                    .clipped()
            }

            Menu {
                menuContent
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: GalleryTableMetrics.more, height: 24)
                    .contentShape(Rectangle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .contentShape(Rectangle())
        .onTapGesture { openMain() }
        .task(id: original.relativePath) {
            dateLabel = bundleDateLabel(repository: store.repository, project: project, original: original)
            authors = bundleAuthors(repository: store.repository, project: project, original: original)
        }
    }

    private var iconName: String {
        switch original.bundleKind {
        case "literature": return "book"
        case "note": return "note.text"
        default: return "shippingbox"
        }
    }

    @ViewBuilder
    private var authorBubbles: some View {
        if authors.isEmpty {
            Text("—")
                .font(.system(size: 12))
                .foregroundStyle(.tertiary)
        } else {
            HStack(spacing: 4) {
                ForEach(Array(authors.prefix(3).enumerated()), id: \.offset) { _, name in
                    Text(name)
                        .font(.system(size: 10))
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(RFTheme.accent.opacity(0.1), in: Capsule())
                        .foregroundStyle(.secondary)
                }
                if authors.count > 3 {
                    Text("+\(authors.count - 3)")
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                }
            }
            .lineLimit(1)
        }
    }

    private var menuContent: some View {
        bundleMenuItems(
            original: original,
            open: open,
            toggleExpand: nil,
            isExpanded: nil,
            rename: rename,
            importHere: importHere,
            delete: delete
        )
    }

    private func openMain() {
        if let doc = original.mainMarkdown {
            open(doc)
        } else if let scan = original.scanPDF {
            open(scan)
        } else if let first = original.bundleFacets.first,
                  let file = (original.children ?? []).first(where: { $0.relativePath == first.id }) {
            open(file)
        }
    }
}

/// 子目录画廊里的条目卡（卡片模式）
/// v0.7.7：封面按 facets 顺序翻卡（交叉淡化，无 3D——与桌面同一教训）。
/// v0.7.8：与桌面 v0.12.3 卡片同构——facet 类型气泡左上、layers 翻卡按钮右上、
/// 标题下 @slug 气泡与省略号菜单同一行、信息行（类型 · 作者 · 导入日期 · 关联数）垫底的。
private struct SubdirBundleCard: View {
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let node: FileNode
    let original: FileNode
    let relatedCount: Int
    /// v0.7.8：引用本条目的笔记显示名（@slug 气泡）
    let relatedSlugs: [String]
    let open: (FileNode) -> Void
    let toggleExpand: () -> Void
    let isExpanded: () -> Bool
    let importHere: () -> Void
    let delete: () -> Void
    let rename: () -> Void
    /// v0.7.6：导入日期（元数据 importedAt → 最早文件时间回退加 ~）
    @State private var dateLabel: String?
    /// v0.7.7：作者（bib 解析 → front matter 回退）
    @State private var authors: [String] = []
    /// v0.7.7：facets 顺序翻卡状态
    @State private var facetPos = 0
    /// v0.7.9：旋转翻面——true 时封面容器绕 Y 轴转 180°（与桌面 v0.12.4 同构，替代 v0.7.7 的交叉淡入淡出）
    @State private var flipped = false
    @State private var flipping = false

    private var facets: [RFBundleFacet] { original.bundleFacets }
    private var displayFacet: RFBundleFacet? { facets.isEmpty ? nil : facets[facetPos % facets.count] }
    /// 翻面期间露出的背面 facet（= 下一个 facet）
    private var nextFacet: RFBundleFacet? { facets.count < 2 ? nil : facets[(facetPos + 1) % facets.count] }

    var body: some View {
        GeometryReader { geo in
        VStack(alignment: .leading, spacing: 0) {
            // 封面：类型气泡左上 · layers 翻卡右上。
            // v0.7.9：封面正反双面 + rotation3DEffect 旋转翻面；气泡与翻卡按钮不随封面旋转。
            ZStack {
                ZStack {
                    FacetCover(project: project, node: original, facet: displayFacet)
                        .opacity(flipped ? 0 : 1)
                        .allowsHitTesting(!flipped)
                    if let nextFacet {
                        FacetCover(project: project, node: original, facet: nextFacet)
                            .rotation3DEffect(.degrees(180), axis: (x: 0, y: 1, z: 0))
                            .opacity(flipped ? 1 : 0)
                            .allowsHitTesting(flipped)
                    }
                }
                .frame(width: geo.size.width, height: geo.size.height * 0.62)
                .clipped()
                .rotation3DEffect(.degrees(flipped ? 180 : 0), axis: (x: 0, y: 1, z: 0))
                if let displayFacet {
                    Text("\(displayFacet.label) · \(facetPos % facets.count + 1)/\(facets.count)")
                        .font(.system(size: 9, weight: .medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(.black.opacity(0.55), in: Capsule())
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(5)
                }
                if facets.count > 1 {
                    Button(action: flipNext) {
                        Image(systemName: "square.2.layers.3d")
                            .font(.system(size: 11, weight: .semibold))
                            .frame(width: 22, height: 22)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("翻到下一个 facet")
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                    .padding(5)
                }
            }
            VStack(alignment: .leading, spacing: 1) {
                if let displayFacet {
                    Text((displayFacet.id as NSString).lastPathComponent)
                        .font(.system(size: 9))
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Text(node.bundleDisplayName)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(1)
                // v0.7.8：@slug 气泡与右侧省略号菜单同一行
                HStack(spacing: 4) {
                    HStack(spacing: 3) {
                        if relatedSlugs.isEmpty {
                            Text("无关联笔记")
                                .font(.system(size: 9))
                                .foregroundStyle(.tertiary)
                        } else {
                            ForEach(Array(relatedSlugs.prefix(3).enumerated()), id: \.offset) { _, name in
                                Text("@\(name)")
                                    .font(.system(size: 9))
                                    .lineLimit(1)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background(RFTheme.accent.opacity(0.1), in: Capsule())
                                    .foregroundStyle(.secondary)
                            }
                            if relatedSlugs.count > 3 {
                                Text("+\(relatedSlugs.count - 3)")
                                    .font(.system(size: 9))
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                    .lineLimit(1)
                    .layoutPriority(1)
                    Spacer(minLength: 0)
                    Menu {
                        menuContent
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 12, weight: .semibold))
                            .frame(width: 20, height: 16)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("更多操作")
                }
                // 信息行：类型 · 作者 · 导入日期 · 关联笔记数
                HStack(spacing: 4) {
                    Text(original.bundleKindLabel)
                    if !authors.isEmpty {
                        Text("·")
                        Text(authorLabel)
                    }
                    if let dateLabel {
                        Text("·")
                        Text(dateLabel)
                    }
                    if original.bundleKind == "literature" && relatedCount > 0 {
                        Text("·")
                        Text("\(relatedCount) 笔记")
                    }
                }
                .font(.system(size: 10))
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(width: geo.size.width, height: geo.size.height * 0.38, alignment: .topLeading)
            .clipped()
        }
        }
        .aspectRatio(210.0 / 297.0, contentMode: .fit)
        .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        .contentShape(Rectangle())
        .task(id: original.relativePath) {
            dateLabel = bundleDateLabel(repository: store.repository, project: project, original: original)
            authors = bundleAuthors(repository: store.repository, project: project, original: original)
        }
        .onTapGesture {
            if let doc = original.mainMarkdown {
                open(doc)
            } else if let scan = original.scanPDF {
                open(scan)
            } else if let first = facets.first, let file = facetFile(first) {
                open(file)
            }
        }
    }

    /// v0.7.8：菜单内容（原长按 contextMenu 整体挪到省略号按钮的 Menu 里，与桌面右下角省略号同构；
    /// 菜单按 facets / auxiliary 动态生成）。v0.8.1：与表格行共用 bundleMenuItems。
    @ViewBuilder
    private var menuContent: some View {
        bundleMenuItems(
            original: original,
            open: open,
            toggleExpand: toggleExpand,
            isExpanded: isExpanded,
            rename: rename,
            importHere: importHere,
            delete: delete
        )
    }

    private var authorLabel: String {
        guard let first = authors.first else { return "" }
        return authors.count > 1 ? "\(first) 等" : first
    }

    private func facetFile(_ facet: RFBundleFacet) -> FileNode? {
        (original.children ?? []).first(where: { $0.relativePath == facet.id })
    }

    /// v0.7.9：点图标旋转翻面到 facets[(pos+1) % n]——封面绕 Y 轴转 180° 露出背面（下一个 facet），
    /// 转到位后推进 facetPos 并瞬间复位翻转角（无动画），正面即显示新 facet，双态循环全部 facet。
    /// 替代 v0.7.7 的「闪两下」交叉淡入淡出（用户要求与桌面 v0.12.4 一致的翻面旋转效果）。
    private func flipNext() {
        guard facets.count > 1, !flipping else { return }
        flipping = true
        withAnimation(.easeInOut(duration: 0.32)) { flipped = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.34) {
            facetPos = (facetPos + 1) % facets.count
            flipped = false // 无 withAnimation：角度瞬间归零，正面（已是新 facet）直接接管
            flipping = false
        }
    }
}

/// v0.7.7：facet 封面——image 直接读图；pdf 用 PDFKit 首页缩略图；markdown 回退图标占位。
private struct FacetCover: View {
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let node: FileNode
    let facet: RFBundleFacet?
    @State private var image: UIImage?
    /// v0.8.1：markdown facet 的文稿微缩行
    @State private var markdownLines: [String] = []

    var body: some View {
        Group {
            if let image {
                if facet?.kind == "pdf" {
                    // 3/4 缩略图区域：按宽度铺满并从页面顶部裁切，保留标题/页眉
                    GeometryReader { g in
                        let scale = max(g.size.width / max(1, image.size.width), g.size.height / max(1, image.size.height))
                        Image(uiImage: image)
                            .resizable()
                            .frame(width: image.size.width * scale, height: image.size.height * scale)
                            .frame(width: g.size.width, height: g.size.height, alignment: .top)
                            .clipped()
                    }
                } else {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                }
            } else if facet?.kind == "markdown", !markdownLines.isEmpty {
                MarkdownPageThumbnail(lines: markdownLines)
            } else {
                ZStack {
                    RFTheme.accent.opacity(0.1)
                    Image(systemName: facet?.kind == "markdown" ? "text.alignleft" : facet?.kind == "pdf" ? "doc.richtext" : "shippingbox")
                        .font(.system(size: 30))
                        .foregroundStyle(RFTheme.accent)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .clipped()
        .task(id: facet?.id ?? "empty") { load() }
    }

    private func load() {
        image = nil
        markdownLines = []
        guard let facet,
              let file = (node.children ?? []).first(where: { $0.relativePath == facet.id }),
              let url = try? store.repository.fileURL(project: project, file: file) else { return }
        switch facet.kind {
        case "image":
            image = UIImage(contentsOfFile: url.path)
        case "pdf":
            if let page = PDFDocument(url: url)?.page(at: 0) {
                image = page.thumbnail(of: CGSize(width: 320, height: 452), for: .cropBox)
            }
        case "markdown":
            if let text = try? store.repository.readText(project: project, file: file) {
                markdownLines = markdownPreviewLines(text)
            }
        default:
            break
        }
    }
}

/// v0.8.1：文稿微缩图——白色纸面 + 极小字号的首段内容，翻到 markdown facet 时替代图标占位。
private struct MarkdownPageThumbnail: View {
    let lines: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 2.2) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                Text(line)
                    .font(.system(size: index == 0 ? 5 : 3.4, weight: index == 0 ? .semibold : .regular))
                    .foregroundStyle(Color.black.opacity(index == 0 ? 0.82 : 0.55))
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Color.white)
    }
}

/// 去掉 front matter、标题符号与列表符，取有限行做微缩。
private func markdownPreviewLines(_ text: String, limit: Int = 34) -> [String] {
    var lines = text.components(separatedBy: "\n")
    if lines.first?.trimmingCharacters(in: .whitespaces) == "---",
       let end = lines.dropFirst().firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "---" }) {
        lines.removeSubrange(0...end)
    }
    var out: [String] = []
    for raw in lines {
        var line = raw.trimmingCharacters(in: .whitespaces)
        guard !line.isEmpty else { continue }
        line = line.replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression)
        line = line.replacingOccurrences(of: #"^([-*+]|\d+\.)\s+"#, with: "• ", options: .regularExpression)
        line = line.replacingOccurrences(of: #"!\[[^\]]*\]\([^)]*\)"#, with: "[图]", options: .regularExpression)
        if out.count >= limit { break }
        out.append(line)
    }
    return out
}
