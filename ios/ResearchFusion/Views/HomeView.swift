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
    @State private var showChats = false
    @State private var activeDocument: DocumentRoute?
    @State private var activeChat: AgentChatRoute?
    @State private var quickTool: QuickTool?
    @State private var pendingDocument: DocumentRoute?
    @State private var pendingChat: AgentChatRoute?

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
                .overlay(alignment: .bottomLeading) {
                    quickToolsBar
                        .padding(.leading, 12)
                        .padding(.bottom, 10)
                }
        }
        .sheet(isPresented: $showNewProject) {
            NewProjectSheet()
        }
        .sheet(isPresented: $showSettings) {
            SettingsView()
        }
        .sheet(isPresented: $showChats) {
            ChatsView(activeDocument: $activeDocument, activeChat: $activeChat)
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
        .alert("操作未完成", isPresented: errorPresented) {
            Button("知道了", role: .cancel) { store.errorMessage = nil }
        } message: {
            Text(store.errorMessage ?? "")
        }
        .overlay(alignment: .top) {
            if let notice = store.notice {
                NoticeBubble(text: notice) { store.notice = nil }
                    .padding(.top, 8)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .task(id: notice) {
                        try? await Task.sleep(for: .seconds(3))
                        if store.notice == notice { store.notice = nil }
                    }
            }
        }
        .animation(.easeInOut(duration: 0.2), value: store.notice)
    }

    private var errorPresented: Binding<Bool> {
        Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )
    }

    @ViewBuilder
    private func quickToolContent(_ tool: QuickTool) -> some View {
        switch tool {
        case .search:
            QuickSearchSheet { route in pendingDocument = route }
        case .askAI:
            AskAISheet { route in pendingChat = route }
        case .quickNote:
            QuickNoteSheet(
                onOpen: { route in pendingDocument = route },
                onOpenChat: { route in pendingChat = route }
            )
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

            VStack(alignment: .leading, spacing: 2) {
                Text("ResearchFusion")
                    .font(.title3.weight(.semibold))
                Text("继续你的研究与阅读")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 0)
        .padding(.top, 6)
        .padding(.bottom, 2)
    }

    @ViewBuilder
    private var recentContent: some View {
        let pages = recentPageItems
        if pages.isEmpty && store.recentProjects.isEmpty {
            NotionHintRow(text: "打开项目或页面后，可从这里一键返回")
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

            ForEach(store.recentProjects) { project in
                NavigationLink(value: project) {
                    NotionRow(
                        symbol: project.type.symbol,
                        title: project.name,
                        accessory: .chevron
                    )
                }
                .buttonStyle(.plain)
                .simultaneousGesture(TapGesture().onEnded {
                    store.recordOpen(project)
                })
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
                accessory: favorite ? .favorite : .chevron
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
                    VStack(spacing: 4) {
                        Image(systemName: tool.symbol)
                            .font(.system(size: 17, weight: .semibold))
                            .frame(height: 20)
                        Text(tool.title)
                            .font(.system(size: 10, weight: .medium))
                    }
                    .foregroundStyle(.primary)
                    .frame(width: 60, height: 50)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tool.title)
            }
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
                HStack(spacing: 7) {
                    Image(systemName: systemImage)
                        .font(.system(size: 12, weight: .semibold))
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                    Spacer()
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .rotationEffect(.degrees(isExpanded ? 0 : -90))
                }
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 6)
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

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .regular))
                .foregroundStyle(.secondary)
                .frame(width: 22, height: 24)

            Text(title)
                .font(.system(size: 18, weight: .medium))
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
        .padding(.horizontal, 6)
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
            .padding(.horizontal, 6)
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
