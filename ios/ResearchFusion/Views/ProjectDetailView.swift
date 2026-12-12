import PhotosUI
import SwiftUI

struct ProjectDetailView: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    let projectID: UUID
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

    private var project: ResearchProject? { store.project(id: projectID) }

    var body: some View {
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
        .navigationTitle(project?.name ?? "项目")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                if let project {
                    HStack(spacing: 6) {
                        ProjectIconView(
                            icon: project.icon,
                            fallback: String(project.name.prefix(1)),
                            size: 18,
                            fallbackSystemImage: project.type.symbol
                        )
                        Text(project.name).font(.headline)
                    }
                } else {
                    Text("项目").font(.headline)
                }
            }
        }
        .navigationDestination(item: $activeDocument) { route in
            DocumentView(project: route.project, file: route.file)
        }
        .task(id: project?.relativePath) {
            reload()
            loadAppearance()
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
                    activeDocument = DocumentRoute(project: project, file: file)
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
                if nodes.isEmpty {
                    Text("还没有可见文件").foregroundStyle(.secondary)
                } else {
                    OutlineGroup(nodes, children: \.children) { node in
                        row(node, project: project)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { reload() }
        .safeAreaInset(edge: .bottom) {
            HStack {
                Spacer(minLength: 0)
                actionBar
                Spacer(minLength: 0)
            }
            .padding(.bottom, 4)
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
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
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
                    .background(Color.accentColor.opacity(0.9), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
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
        if node.isDirectory {
            Label(node.name, systemImage: node.symbol)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .contextMenu { nodeContextMenu(node, project: project) }
        } else {
            Button {
                store.recordPageOpen(project: project, file: node)
                activeDocument = DocumentRoute(project: project, file: node)
            } label: {
                Label(node.name, systemImage: node.symbol)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu { nodeContextMenu(node, project: project) }
        }
    }

    @ViewBuilder
    private func nodeContextMenu(_ node: FileNode, project: ResearchProject) -> some View {
        if !node.isDirectory {
            Button {
                store.recordPageOpen(project: project, file: node)
                activeDocument = DocumentRoute(project: project, file: node)
            } label: { Label("打开", systemImage: "doc") }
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

    /// 等速记抽屉完全关闭后再 push，避免抽屉与导航目的地同时切换。
    private func openPendingDestination() {
        if let pendingDocument {
            activeDocument = pendingDocument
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
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
        }
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
        .disabled(store.syncInProgress)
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
            activeDocument = DocumentRoute(project: project, file: file)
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
                            .foregroundStyle(preview.deleteRemote.isEmpty ? Color.primary : Color.red)
                    } else {
                        LabeledContent("移入回收站", value: "\(preview.moveToTrash.count)")
                            .foregroundStyle(preview.moveToTrash.isEmpty ? Color.primary : Color.orange)
                    }
                } footer: {
                    Text(preview.mode == .mirrorLocal
                         ? "以本地项目为权威端：上传本地新增和修改，覆盖远端同名文件，并删除远端多余文件。"
                         : "以远端项目为权威端：拉取远端新增和修改，覆盖本地同名文件，并把本地多余文件移入 .researchfusion/trash/。")
                }

                if let reason = preview.blockReason {
                    Section("安全保护") {
                        Label(reason, systemImage: "hand.raised.fill")
                            .foregroundStyle(.red)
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
                        .disabled(preview.blocked)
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
                                .background(project.icon == "tabler:\(icon.n)" ? Color.accentColor.opacity(0.18) : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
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
                            .foregroundStyle(.orange)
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
                                        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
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
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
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
