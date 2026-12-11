import SwiftUI
import UniformTypeIdentifiers

struct DocumentRoute: Identifiable, Hashable {
    let project: ResearchProject
    let file: FileNode
    var id: String { "\(project.id.uuidString)::\(file.relativePath)" }
}

struct HomeView: View {
    @EnvironmentObject private var store: LibraryStore
    @AppStorage("rf.home.recentExpanded") private var recentExpanded = true
    @AppStorage("rf.home.favoritesExpanded") private var favoritesExpanded = true
    @AppStorage("rf.home.projectsExpanded") private var projectsExpanded = true

    @State private var showNewProject = false
    @State private var showImporter = false
    @State private var showSettings = false
    @State private var showSync = false
    @State private var showChats = false
    @State private var pendingMirror: WebDAVMirrorMode?
    @State private var activeDocument: DocumentRoute?
    @State private var activeChat: AgentChatRoute?
    @State private var quickTool: QuickTool?
    @State private var pendingDocument: DocumentRoute?
    @State private var pendingChat: AgentChatRoute?
    @State private var projectToRename: ResearchProject?
    @State private var renameText = ""
    @State private var iconProject: ResearchProject?

    private struct RecentPageItem: Identifiable {
        let project: ResearchProject
        let file: FileNode
        var id: String { "\(project.id.uuidString)::\(file.relativePath)" }
    }

    private var recentPageItems: [RecentPageItem] {
        store.resolvedRecentPages().map {
            RecentPageItem(project: $0.project, file: $0.file)
        }
    }

    var body: some View {
        NavigationStack {
            content
                .background(Color(uiColor: .systemGroupedBackground).ignoresSafeArea())
                .navigationBarHidden(true)
                .navigationDestination(for: ResearchProject.self) { project in
                    ProjectDetailView(projectID: project.id)
                }
                .navigationDestination(item: $activeDocument) { route in
                    DocumentView(project: route.project, file: route.file)
                }
                .navigationDestination(item: $activeChat) { route in
                    AgentChatView(route: route)
                }
                .overlay(alignment: .bottom) {
                    quickToolsBar
                        .padding(.bottom, 10)
                }
        }
        .sheet(isPresented: $showNewProject) {
            NewProjectSheet()
        }
        .sheet(isPresented: $showSettings) {
            SettingsView()
        }
        .sheet(isPresented: $showSync) {
            LibrarySyncSheet()
        }
        .sheet(isPresented: $showChats) {
            ChatsView(activeDocument: $activeDocument, activeChat: $activeChat)
        }
        .sheet(item: $iconProject) { project in
            IconPickerSheet(project: project)
        }
        .alert("重命名项目", isPresented: Binding(
            get: { projectToRename != nil },
            set: { if !$0 { projectToRename = nil } }
        )) {
            TextField("项目名称", text: $renameText)
            Button("取消", role: .cancel) { projectToRename = nil }
            Button("重命名") {
                if let project = projectToRename {
                    store.renameProject(project, to: renameText.trimmingCharacters(in: .whitespacesAndNewlines))
                }
                projectToRename = nil
            }
        } message: {
            Text("项目目录也将在本机文档库中同步改名。")
        }
        .sheet(item: $quickTool, onDismiss: openPendingDestination) { tool in
            quickToolContent(tool)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .presentationBackground(Color(uiColor: .systemBackground))
        }
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.folder],
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                if let url = urls.first { store.importProject(from: url) }
            case .failure(let error):
                store.errorMessage = error.localizedDescription
            }
        }
        .confirmationDialog("同步全部项目", isPresented: Binding(
            get: { pendingMirror != nil },
            set: { if !$0 { pendingMirror = nil } }
        ), titleVisibility: .visible) {
            Button(pendingMirror == .mirrorLocal ? "以本地覆盖全部远端" : "以远端覆盖全部本地", role: .destructive) {
                guard let mirror = pendingMirror else { return }
                pendingMirror = nil
                runLibrarySync(mirror == .mirrorLocal ? .mirrorLocal : .mirrorRemote)
            }
            Button("取消", role: .cancel) { pendingMirror = nil }
        } message: {
            Text((pendingMirror == .mirrorLocal ? LibrarySyncMode.mirrorLocal : .mirrorRemote).detail)
        }
        .alert("操作未完成", isPresented: errorPresented) {
            Button("知道了", role: .cancel) { store.errorMessage = nil }
        } message: {
            Text(store.errorMessage ?? "")
        }
        .overlay(alignment: .top) {
            VStack(spacing: 8) {
                if let quickProgress = store.quickNoteProgress {
                    HStack(spacing: 9) {
                        ProgressView().controlSize(.small)
                        Text(quickProgress)
                            .font(.footnote.weight(.medium))
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: Capsule())
                    .overlay { Capsule().stroke(Color.primary.opacity(0.07), lineWidth: 0.5) }
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
                if store.syncInProgress {
                    HStack(spacing: 9) {
                        ProgressView().controlSize(.small)
                        Text(store.syncProgress ?? "WebDAV 同步中…")
                            .font(.footnote.weight(.medium))
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 15)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: Capsule())
                    .overlay { Capsule().stroke(Color.primary.opacity(0.07), lineWidth: 0.5) }
                    .transition(.move(edge: .top).combined(with: .opacity))
                }
                if let notice = store.notice {
                    NoticeBubble(text: notice) { store.notice = nil }
                        .transition(.move(edge: .top).combined(with: .opacity))
                        .task(id: notice) {
                            try? await Task.sleep(for: .seconds(3))
                            if store.notice == notice { store.notice = nil }
                        }
                }
            }
            .padding(.top, 8)
        }
        .animation(.easeInOut(duration: 0.2), value: store.notice)
        .animation(.easeInOut(duration: 0.2), value: store.syncInProgress)
        .animation(.easeInOut(duration: 0.2), value: store.quickNoteProgress)
        .task { store.refreshProjectAppearances() }
    }

    private var errorPresented: Binding<Bool> {
        Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )
    }

    /// 首页右上角菜单的整库同步：按所选模式同步全部项目，气泡通知汇总结果。
    private func runLibrarySync(_ mode: LibrarySyncMode) {
        guard store.beginBackgroundSync("正在同步全部项目…") else { return }
        Task {
            let lines = await store.performLibrarySync(mode: mode)
            store.notice = lines.isEmpty ? "全部项目已与远端一致" : lines.map(\.text).joined(separator: "\n")
            store.endBackgroundSync()
        }
    }

    @ViewBuilder
    private func quickToolContent(_ tool: QuickTool) -> some View {
        switch tool {
        case .search:
            QuickSearchSheet { route in pendingDocument = route }
        case .askAI:
            AskAISheet { route in pendingChat = route }
        case .quickNote:
            // v0.6.11：速记抽屉不再含 AI 对话选项卡（问 AI 有独立入口）
            QuickNoteSheet { route in pendingDocument = route }
        }
    }

    /// 等底部抽屉完全关闭后再 push，避免抽屉与导航目的地同时切换。
    private func openPendingDestination() {
        if let pendingDocument {
            activeDocument = pendingDocument
            self.pendingDocument = nil
        }
        if let pendingChat {
            activeChat = pendingChat
            self.pendingChat = nil
        }
    }

    private var content: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                header

                NotionSection(title: "最近", systemImage: "clock", isExpanded: $recentExpanded) {
                    recentContent
                }

                NotionSection(title: "最爱", systemImage: "star", isExpanded: $favoritesExpanded) {
                    favoritesContent
                }

                NotionSection(title: "全部项目", systemImage: "square.grid.2x2", isExpanded: $projectsExpanded) {
                    projectsContent
                }
            }
            .padding(.horizontal, 8)
            .padding(.top, 4)
            .padding(.bottom, 104)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 11) {
            Menu {
                Button { showSettings = true } label: {
                    Label("设置", systemImage: "gearshape")
                }
                Divider()
                Button { showNewProject = true } label: {
                    Label("新建项目", systemImage: "plus")
                }
                Button { showImporter = true } label: {
                    Label("导入项目文件夹", systemImage: "square.and.arrow.down")
                }
                Button { showChats = true } label: {
                    Label("对话", systemImage: "bubble.left.and.bubble.right")
                }
            } label: {
                BrandMark()
                    .contentShape(Circle())
            }
            .menuOrder(.fixed)
            .accessibilityLabel("ResearchFusion 菜单")

            Spacer(minLength: 0)

            Menu {
                Button { runLibrarySync(.merge) } label: {
                    Label("双向合并（同步全部）", systemImage: "arrow.left.arrow.right")
                }
                Button { pendingMirror = .mirrorLocal } label: {
                    Label("以本地为准（同步全部）", systemImage: "arrow.up.to.line")
                }
                Button { pendingMirror = .mirrorRemote } label: {
                    Label("以远程为准（同步全部）", systemImage: "arrow.down.to.line")
                }
                Divider()
                Button { store.rebuildAllIndexes(showNotice: true) } label: {
                    Label("重建全部搜索索引", systemImage: "text.magnifyingglass")
                }
                Button { showSync = true } label: {
                    Label("逐个项目同步…", systemImage: "arrow.triangle.2.circlepath")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 16, weight: .bold))
                    .frame(width: 34, height: 34)
                    .background(.ultraThinMaterial, in: Circle())
                    .overlay {
                        Circle().stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
                    }
            }
            .menuOrder(.fixed)
            .accessibilityLabel("更多功能")
            .disabled(store.syncInProgress)
        }
        .padding(.horizontal, 0)
        .padding(.top, 6)
        .padding(.bottom, 2)
    }

    @ViewBuilder
    private var recentContent: some View {
        let pages = recentPageItems
        if pages.isEmpty {
            NotionHintRow(text: "最近打开的 5 个文件会保留在这里")
        } else {
            ForEach(pages.prefix(5)) { item in
                Button {
                    store.recordOpen(item.project)
                    activeDocument = DocumentRoute(project: item.project, file: item.file)
                } label: {
                    NotionRow(
                        symbol: item.file.symbol,
                        title: item.file.name.deletingPathExtension,
                        accessory: .chevron
                    )
                }
                .buttonStyle(.plain)
            }

        }
    }

    @ViewBuilder
    private var favoritesContent: some View {
        if store.favoriteProjects.isEmpty {
            NotionHintRow(text: "长按项目，可将常用项目加入最爱")
        } else {
            ForEach(store.favoriteProjects) { project in
                projectLink(project, favorite: true)
            }
        }
    }

    @ViewBuilder
    private var projectsContent: some View {
        if store.sortedProjects.isEmpty {
            VStack(spacing: 4) {
                Button { showNewProject = true } label: {
                    NotionRow(
                        symbol: "plus",
                        title: "新建项目",
                        accessory: .none
                    )
                }
                .buttonStyle(.plain)
                Button { showImporter = true } label: {
                    NotionRow(
                        symbol: "square.and.arrow.down",
                        title: "导入项目文件夹",
                        accessory: .none
                    )
                }
                .buttonStyle(.plain)
            }
        } else {
            ForEach(store.sortedProjects) { project in
                projectLink(project, favorite: project.isFavorite)
            }
        }
    }

    private func projectLink(
        _ project: ResearchProject,
        favorite: Bool
    ) -> some View {
        NavigationLink(value: project) {
            NotionRow(
                symbol: project.type.symbol,
                title: project.name,
                accessory: favorite ? .favorite : .chevron,
                tablerIcon: project.icon
            )
        }
        .buttonStyle(.plain)
        .simultaneousGesture(TapGesture().onEnded {
            store.recordOpen(project)
        })
        .contextMenu {
            Button { store.toggleFavorite(project) } label: {
                Label(
                    project.isFavorite ? "取消最爱" : "加入最爱",
                    systemImage: project.isFavorite ? "star.slash" : "star"
                )
            }
            Divider()
            Button {
                renameText = project.name
                projectToRename = project
            } label: {
                Label("重命名项目", systemImage: "pencil")
            }
            Button {
                iconProject = project
            } label: {
                Label("更换图标", systemImage: "square.grid.2x2")
            }
        }
    }

    private var quickToolsBar: some View {
        HStack(spacing: 2) {
            ForEach([QuickTool.search, .askAI, .quickNote]) { tool in
                Button {
                    pendingDocument = nil
                    pendingChat = nil
                    quickTool = tool
                } label: {
                    quickToolLabel(symbol: tool.symbol, title: tool.title)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tool.title)
            }
            // v0.6.10：倒数第二「同步」——可选三种同步方向（与右上角菜单同一条链路）；
            // 双向合并立即执行，两种镜像模式仍先弹确认对话框
            Menu {
                Button { runLibrarySync(.merge) } label: {
                    Label("双向合并（同步全部）", systemImage: "arrow.left.arrow.right")
                }
                Button { pendingMirror = .mirrorLocal } label: {
                    Label("以本地为准（同步全部）", systemImage: "arrow.up.to.line")
                }
                Button { pendingMirror = .mirrorRemote } label: {
                    Label("以远程为准（同步全部）", systemImage: "arrow.down.to.line")
                }
            } label: {
                quickToolLabel(symbol: "arrow.triangle.2.circlepath", title: "同步")
            }
            .menuOrder(.fixed)
            .disabled(store.syncInProgress)
            .accessibilityLabel("同步全部项目")
            // v0.6.6：倒数第一「更多」；v0.6.10：三种同步方向归入「同步」按钮，这里保留库级工具
            Menu {
                Button { store.rebuildAllIndexes(showNotice: true) } label: {
                    Label("重建全部搜索索引", systemImage: "text.magnifyingglass")
                }
                Button { showSync = true } label: {
                    Label("逐个项目同步…", systemImage: "arrow.triangle.2.circlepath")
                }
            } label: {
                quickToolLabel(symbol: "ellipsis", title: "更多")
            }
            .menuOrder(.fixed)
            .disabled(store.syncInProgress)
            .accessibilityLabel("更多功能")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
        }
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
    }

    private func quickToolLabel(symbol: String, title: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .frame(height: 20)
            Text(title)
                .font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(.primary)
        .frame(width: 58, height: 50)
        .contentShape(Rectangle())
    }
}

// MARK: - Notion 风格列表组件

private struct NotionSection<Content: View>: View {
    let title: String
    let systemImage: String
    @Binding var isExpanded: Bool
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: systemImage)
                        .font(.system(size: 17, weight: .semibold))
                    Text(title)
                        .font(.system(size: 20, weight: .semibold))
                    Spacer()
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .bold))
                        .rotationEffect(.degrees(isExpanded ? 0 : -90))
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 7)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(isExpanded ? "已展开" : "已折叠")

            if isExpanded {
                VStack(spacing: 1) { content }
            }
        }
    }
}

private enum NotionRowAccessory {
    case none
    case chevron
    case favorite
}

private struct NotionRow: View {
    let symbol: String
    let title: String
    let accessory: NotionRowAccessory
    var tablerIcon: String? = nil

    var body: some View {
        HStack(spacing: 9) {
            // 图标槽位统一：Tabler 字形与 SF 符号同字号、同占位框，标题起始位置才对齐。
            // 自定义 Tabler 与项目类型符号共用同一槽位；资源异常时也保持两端一致的类型图标。
            ProjectIconView(icon: tablerIcon, fallback: "", size: 19, fallbackSystemImage: symbol)
                .frame(width: 23, height: 23)

            Text(title)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(1)

            Spacer(minLength: 8)

            switch accessory {
            case .none:
                EmptyView()
            case .chevron:
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.quaternary)
            case .favorite:
                Image(systemName: "star.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(.yellow)
            }
        }
        // v0.5.6：条目相对分组标题缩进一格，与标题文字对齐
        .padding(.leading, 28)
        .padding(.trailing, 6)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

private struct NotionHintRow: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.tertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 28)
            .padding(.trailing, 6)
            .padding(.vertical, 9)
    }
}

private struct BrandMark: View {
    var body: some View {
        Text("RF")
            .font(.system(size: 15, weight: .heavy, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: 40, height: 40)
            .background(
                LinearGradient(
                    colors: [
                        Color(red: 0.48, green: 0.16, blue: 0.69),
                        Color(red: 0.27, green: 0.08, blue: 0.43)
                    ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ),
                in: Circle()
            )
    }
}

private struct NoticeBubble: View {
    let text: String
    let dismiss: () -> Void

    var body: some View {
        HStack {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
            Text(text)
                .font(.subheadline)
                .lineLimit(2)
            Button(action: dismiss) {
                Image(systemName: "xmark")
            }
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 12)
        .background(.regularMaterial, in: Capsule())
        .shadow(radius: 8, y: 3)
        .padding(.horizontal)
    }
}
