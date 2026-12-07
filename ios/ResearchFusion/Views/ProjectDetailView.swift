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
    @State private var showZotero = false
    @State private var isSyncing = false
    @State private var syncPreview: WebDAVSyncPreview?
    @State private var syncProgressTitle = "WebDAV 同步中…"

    private var project: ResearchProject? { store.project(id: projectID) }

    var body: some View {
        Group {
            if let project {
                fileList(project: project)
            } else {
                ContentUnavailableView("项目不存在", systemImage: "folder.badge.questionmark")
            }
        }
        .navigationTitle(project?.name ?? "项目")
        .navigationBarTitleDisplayMode(.large)
        .navigationDestination(item: $activeDocument) { route in
            DocumentView(project: route.project, file: route.file)
        }
        .toolbar { toolbarContent }
        .task(id: project?.relativePath) { reload() }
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
        .overlay(alignment: .bottom) {
            if isSyncing {
                Label(syncProgressTitle, systemImage: "arrow.triangle.2.circlepath")
                    .padding(.horizontal, 16).padding(.vertical, 12)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.bottom, 18)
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
        .alert("操作未完成", isPresented: Binding(get: { loadError != nil }, set: { if !$0 { loadError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(loadError ?? "")
        }
    }

    @ViewBuilder
    private func fileList(project: ResearchProject) -> some View {
        List {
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
    }

    @ViewBuilder
    private func row(_ node: FileNode, project: ResearchProject) -> some View {
        if node.isDirectory {
            Label(node.name, systemImage: node.symbol)
        } else {
            Button {
                store.recordOpen(project)
                activeDocument = DocumentRoute(project: project, file: node)
            } label: {
                Label(node.name, systemImage: node.symbol)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                Button {
                    activeDocument = DocumentRoute(project: project, file: node)
                } label: { Label("打开", systemImage: "doc") }
                if let url = try? store.repository.fileURL(project: project, file: node) {
                    ShareLink(item: url) { Label("分享", systemImage: "square.and.arrow.up") }
                }
                Divider()
                Button(role: .destructive) {
                    store.delete(project: project, file: node)
                    store.rebuildIndex(for: project)
                    reload()
                } label: { Label("删除", systemImage: "trash") }
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Button { showNewFile = true } label: { Image(systemName: "square.and.pencil") }
                .accessibilityLabel("新建笔记")
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("双向合并（不传播删除）") { synchronize() }
                .disabled(isSyncing)
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("以本地为准（先预览）") { previewMirror(.mirrorLocal) }
                .disabled(isSyncing)
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("以远端为准（先预览）") { previewMirror(.mirrorRemote) }
                .disabled(isSyncing)
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("从 Zotero 导入") { showZotero = true }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("重建搜索索引") {
                if let project { store.rebuildIndex(for: project, showNotice: true) }
            }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("重命名项目") {
                name = project?.name ?? ""
                showRename = true
            }
        }
        ToolbarItem(placement: .secondaryAction) {
            Button("删除项目", role: .destructive) { showDelete = true }
        }
    }

    private func reload() {
        guard let project else { return }
        do {
            nodes = try store.repository.scan(project: project)
            loadError = nil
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

    private func synchronize() {
        guard let project, !isSyncing else { return }
        isSyncing = true
        syncProgressTitle = "双向合并中…"
        loadError = nil
        Task {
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
            isSyncing = false
        }
    }

    private func previewMirror(_ mode: WebDAVMirrorMode) {
        guard let project, !isSyncing else { return }
        isSyncing = true
        syncProgressTitle = "正在检查同步变更…"
        loadError = nil
        Task {
            do {
                let preview = try await CoreService.previewMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                if preview.changeCount == 0 {
                    store.notice = "本地与远端已一致，无需执行镜像同步"
                } else {
                    syncPreview = preview
                }
            } catch {
                loadError = error.localizedDescription
            }
            isSyncing = false
        }
    }

    private func executeMirror(_ mode: WebDAVMirrorMode) {
        guard let project, !isSyncing else { return }
        isSyncing = true
        syncProgressTitle = "\(mode.title)同步中…"
        loadError = nil
        Task {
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
            isSyncing = false
        }
    }
}


private struct SyncPreviewSheet: View {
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
