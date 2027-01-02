import SwiftUI
import UniformTypeIdentifiers

struct DocumentRoute: Identifiable, Hashable {
    let project: ResearchProject
    let file: FileNode
    var id: String { "\(project.id.uuidString)::\(file.relativePath)" }
}

/// v0.9.3：iPad 右侧主窗口文档标签页模型——从左侧文件树/项目页/画廊打开文档时不走
/// NavigationStack 推入（旧实现多次推入后点别的文档不刷新），统一进标签页并支持切换/关闭。
final class PadDocTabs: ObservableObject {
    @Published var tabs: [DocumentRoute] = []
    @Published var activeID: String?

    var active: DocumentRoute? {
        if let activeID, let hit = tabs.first(where: { $0.id == activeID }) { return hit }
        return tabs.last
    }

    func open(_ route: DocumentRoute) {
        if let i = tabs.firstIndex(where: { $0.id == route.id }) {
            tabs[i] = route
        } else {
            tabs.append(route)
        }
        activeID = route.id
    }

    func select(_ id: String) {
        if tabs.contains(where: { $0.id == id }) { activeID = id }
    }

    func close(_ id: String) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        tabs.remove(at: idx)
        if activeID == id {
            if tabs.indices.contains(idx) { activeID = tabs[idx].id }
            else { activeID = tabs.last?.id }
        }
    }

    func closeAll() {
        tabs = []
        activeID = nil
    }
}

/// v0.8.1：iPhone 单栏侧栏「收藏」分区点开目录收藏的导航值。
struct FavoriteGalleryRoute: Hashable {
    let projectID: UUID
    let rel: String
}

/// v0.8.2：全局悬浮条的下发参数。iOS 26/27 的 NavigationStack 推入页不继承栈外层
/// 环境/叠加层，且推入页不会随父状态重渲染；因此这里只下发两种朝向的按钮与停靠回写，
/// 拖动位移、实时朝向、吸附全部由每页的 PadBarHost 用本地状态处理（不会冻结）。
struct PadBarChrome {
    let leadingHorizontal: AnyView
    let leadingVertical: AnyView
    let trailingHorizontal: AnyView
    let trailingVertical: AnyView
    /// v0.8.2：iPad 速记原位面板（popover 内容，朝向由停靠边决定）。
    let quickNote: AnyView
    /// v0.8.2：iPad「问 AI」原位聊天面板（同 popover 机制）。
    let askAI: AnyView
    let edge: PadBarEdge
    /// 松手吸附后回写全局停靠边（AppStorage）。
    let onCommitEdge: (PadBarEdge) -> Void
    /// iPhone 底部弹层关闭后再执行导航，避免弹层与推入页面同时切换。
    var onPanelDismiss: () -> Void = {}
}

/// v0.8.2：侧栏开关（放详情列导航栏左上角，由 HomeView 显式逐层下发）。
struct PadSidebarControl {
    let collapsed: Bool
    let action: () -> Void
}

/// v0.8.2：悬浮条宿主——停靠菜单、跟手拖动、实时横/竖、越界限制全部本地化。
/// 拖拽采用「锚点定位」：起手时固定条中心，随后按手指位移移动，方向翻转时
/// 只换朝向、不再按停靠边重新居中，因此始终贴在手指下；高优先级拖动手势
/// 保证从按钮上起手也能拖。
struct PadBarHost: View {
    let chrome: PadBarChrome
    @State private var offset: CGSize = .zero
    @State private var barSize: CGSize = .zero
    @State private var localEdge: PadBarEdge?
    @State private var previewVertical: Bool?
    @State private var dragAnchor: CGPoint?

    private var edge: PadBarEdge { localEdge ?? chrome.edge }
    private var vertical: Bool { previewVertical ?? edge.isVertical }

    var body: some View {
        GeometryReader { geo in
            PadDockBar(
                axis: vertical ? .vertical : .horizontal,
                leading: vertical ? chrome.leadingVertical : chrome.leadingHorizontal,
                trailing: vertical ? chrome.trailingVertical : chrome.trailingHorizontal,
                quickNote: chrome.quickNote,
                askAI: chrome.askAI,
                arrowEdge: edge.popoverArrow,
                onDock: { target in dock(to: target) },
                onPanelDismiss: chrome.onPanelDismiss
            )
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { barSize = proxy.size }
                        .onChange(of: proxy.size) { _, newSize in barSize = newSize }
                }
            )
            .position(center(in: geo.size))
            .opacity(barSize == .zero ? 0 : 1)
            .highPriorityGesture(
                DragGesture(minimumDistance: 6)
                    .onChanged { value in
                        if dragAnchor == nil {
                            dragAnchor = baseCenter(in: geo.size)
                        }
                        offset = value.translation
                        previewVertical = abs(value.translation.width) > abs(value.translation.height)
                    }
                    .onEnded { value in
                        let dx = value.translation.width
                        let dy = value.translation.height
                        let target: PadBarEdge? = max(abs(dx), abs(dy)) > 40
                            ? (abs(dx) > abs(dy)
                                ? (dx > 0 ? .right : .left)
                                : (dy > 0 ? .bottom : .top))
                            : nil
                        let newEdge = target ?? edge
                        withAnimation(.easeOut(duration: 0.18)) {
                            offset = .zero
                            dragAnchor = nil
                            localEdge = newEdge
                            previewVertical = newEdge.isVertical
                        } completion: {
                            previewVertical = nil
                        }
                        if let target { chrome.onCommitEdge(target) }
                    }
            )
        }
    }

    private func dock(to target: PadBarEdge) {
        withAnimation(.easeInOut(duration: 0.2)) {
            localEdge = target
            offset = .zero
            dragAnchor = nil
            previewVertical = nil
        }
        chrome.onCommitEdge(target)
    }

    /// 停靠边对应的「静止中心点」。
    private func baseCenter(in size: CGSize) -> CGPoint {
        guard barSize.width > 0, barSize.height > 0 else {
            return CGPoint(x: size.width / 2, y: size.height / 2)
        }
        let inset: CGFloat = 12
        switch edge {
        case .bottom:
            return CGPoint(x: size.width / 2, y: size.height - barSize.height / 2 - inset)
        case .top:
            return CGPoint(x: size.width / 2, y: barSize.height / 2 + inset)
        case .left:
            return CGPoint(x: barSize.width / 2 + inset, y: size.height / 2)
        case .right:
            return CGPoint(x: size.width - barSize.width / 2 - inset, y: size.height / 2)
        }
    }

    /// 拖动中＝锚点 + 手指位移（按条尺寸钳制在工作区内）；静止时回到停靠边中心。
    private func center(in size: CGSize) -> CGPoint {
        let base = baseCenter(in: size)
        guard dragAnchor != nil || offset != .zero else { return base }
        let anchor = dragAnchor ?? base
        let rawX = anchor.x + offset.width
        let rawY = anchor.y + offset.height
        let halfW = max(barSize.width / 2, 20) + 8
        let halfH = max(barSize.height / 2, 20) + 8
        return CGPoint(
            x: min(max(rawX, halfW), max(size.width - halfW, halfW)),
            y: min(max(rawY, halfH), max(size.height - halfH, halfH))
        )
    }
}

/// v0.8.2：停靠坞本体（手柄 + 按钮 + 停靠菜单）。菜单只挂按钮区，手柄仅用于拖动。
/// 「速记」按钮由宿主本层拥有 popover——面板从按钮处弹出，方向随停靠边。
struct PadDockBar: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let axis: Axis
    let leading: AnyView
    let trailing: AnyView
    let quickNote: AnyView
    let askAI: AnyView
    let arrowEdge: Edge
    let onDock: (PadBarEdge) -> Void
    let onPanelDismiss: () -> Void
    @State private var showQuickNote = false
    @State private var showAskAI = false
    /// v0.9.1：阅读器选区「问 AI」增量标记，强制面板重新出现以消费 pendingPrompt。
    @State private var askAIRequestID = 0

    var body: some View {
        let layout: AnyLayout = axis == .horizontal
            ? AnyLayout(HStackLayout(spacing: 2))
            : AnyLayout(VStackLayout(spacing: 2))
        layout {
            PadDragHandle(axis: axis)
            let inner: AnyLayout = axis == .horizontal
                ? AnyLayout(HStackLayout(spacing: 2))
                : AnyLayout(VStackLayout(spacing: 2))
            inner {
                leading
                if UIDevice.current.userInterfaceIdiom == .pad {
                    askAIButton
                    quickNoteButton
                } else {
                    askAIButton
                        .popover(isPresented: $showAskAI, attachmentAnchor: .rect(.bounds), arrowEdge: arrowEdge) {
                            askAI
                                .presentationCompactAdaptation(.sheet)
                        }
                        .onChange(of: showAskAI) { _, showing in
                            if !showing { onPanelDismiss() }
                        }
                    quickNoteButton
                        .popover(isPresented: $showQuickNote, attachmentAnchor: .rect(.bounds), arrowEdge: arrowEdge) {
                            quickNote
                                .presentationCompactAdaptation(.sheet)
                        }
                        .onChange(of: showQuickNote) { _, showing in
                            if !showing { onPanelDismiss() }
                        }
                }
                trailing
            }
            .contextMenu {
                ForEach(PadBarEdge.allCases, id: \.self) { target in
                    Button {
                        onDock(target)
                    } label: {
                        Label("停靠到\(target.title)", systemImage: target.symbol)
                    }
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous)
                .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
        }
        .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
        .overlay(alignment: panelAlignment) {
            if UIDevice.current.userInterfaceIdiom == .pad {
                ZStack {
                    askAIOverlay
                    quickNoteOverlay
                }
                .offset(panelGap)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .padPanelClose)) { _ in
            showQuickNote = false
            showAskAI = false
            onPanelDismiss()
        }
        .onReceive(NotificationCenter.default.publisher(for: .padAskAIWithPrompt)) { note in
            if let prompt = note.userInfo?["prompt"] as? String {
                PadAskAICache.shared.pendingPrompt = prompt
                askAIRequestID += 1
                showQuickNote = false
                showAskAI = true
            }
        }
        .onAppear {
            #if DEBUG
            if ProcessInfo.processInfo.environment["RF_DEBUG_QUICKNOTE"] == "1" {
                showQuickNote = true
            }
            if ProcessInfo.processInfo.environment["RF_DEBUG_ASKAI"] == "1" {
                showAskAI = true
            }
            #endif
        }
    }

    private var askAIButton: some View {
        Button { showAskAI = true } label: {
            toolLabel(symbol: "sparkles", title: "问 AI", active: showAskAI, lucidePaths: LucideIcons.botMessageSquare)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("问 AI")
    }

    private var quickNoteButton: some View {
        Button { showQuickNote = true } label: {
            toolLabel(symbol: "bolt.fill", title: "速记")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("速记")
    }

    @ViewBuilder private var askAIOverlay: some View {
        if showAskAI {
            askAI
                .id(askAIRequestID)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxxl, style: .continuous))
                .shadow(color: .black.opacity(0.22), radius: 24, y: 8)
                .zIndex(20)
        }
    }

    @ViewBuilder private var quickNoteOverlay: some View {
        if showQuickNote {
            quickNote
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxxl, style: .continuous))
                .shadow(color: .black.opacity(0.22), radius: 24, y: 8)
                .zIndex(20)
        }
    }

    /// 面板贴在远离停靠边的方向，尺寸变化时只向外生长。
    private var panelAlignment: Alignment {
        switch arrowEdge {
        case .bottom: return .bottom
        case .top: return .top
        case .leading: return .leading
        case .trailing: return .trailing
        }
    }

    private var panelGap: CGSize {
        switch arrowEdge {
        case .bottom: return CGSize(width: 0, height: -40)
        case .top: return CGSize(width: 0, height: 40)
        case .leading: return CGSize(width: 40, height: 0)
        case .trailing: return CGSize(width: -40, height: 0)
        }
    }

    private func toolLabel(symbol: String, title: String, active: Bool = false, lucidePaths: [String]? = nil) -> some View {
        VStack(spacing: 4) {
            if let lucidePaths {
                LucideIconView(paths: lucidePaths, size: 18)
                    .frame(height: 20)
            } else {
                Image(systemName: symbol)
                    .font(.system(size: 17, weight: .semibold))
                    .frame(height: 20)
            }
            Text(title)
                .font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(active ? RFTheme.accent : Color.primary)
        .frame(width: horizontalSizeClass == .compact ? 44 : 58, height: 50)
        .background(active ? RFTheme.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
        .contentShape(Rectangle())
    }
}

/// v0.8.2：六点拖动手柄（横向停靠时在最左，纵向停靠时在最上）。
struct PadDragHandle: View {
    let axis: Axis

    var body: some View {
        VStack(spacing: 2.5) {
            ForEach(0..<3, id: \.self) { _ in
                HStack(spacing: 2.5) {
                    Circle().frame(width: 2.5, height: 2.5)
                    Circle().frame(width: 2.5, height: 2.5)
                }
            }
        }
        .foregroundStyle(Color.secondary.opacity(0.55))
        .frame(width: axis == .horizontal ? 18 : 50, height: axis == .horizontal ? 50 : 18)
        .contentShape(Rectangle())
        .accessibilityLabel("拖动工具条")
    }
}

/// v0.8.2：详情列左上角的侧栏开关（导航栏 leading；任意推入层级、侧栏收起后都在）。
struct PadSidebarToolbar: ViewModifier {
    let control: PadSidebarControl?

    func body(content: Content) -> some View {
        content.toolbar {
            if let control {
                ToolbarItem(placement: .topBarLeading) {
                    Button(action: control.action) {
                        Image(systemName: control.collapsed ? "sidebar.left" : "sidebar.right")
                            .font(.system(size: 17, weight: .medium))
                            .frame(width: 30, height: 30)
                            .contentShape(Rectangle())
                    }
                    .keyboardShortcut("\\", modifiers: [.command])
                    .accessibilityLabel(control.collapsed ? "展开侧栏" : "收起侧栏")
                }
            }
        }
    }
}

/// v0.7.0 iPad 侧栏选中项。项目用 UUID 承载——重命名/换图标后选中态仍稳定命中；
/// 最近页面用「项目 ID＋相对路径」解析，避免整份 FileNode 漂移导致选中失效。
private enum PadSelection: Hashable {
    case home
    case project(UUID)
    case page(projectID: UUID, rel: String)
    /// v0.8.0：画廊收藏的目录直达（与桌面侧栏 ☆ 收藏目录同构）。
    case gallery(projectID: UUID, rel: String)
}

/// v0.7.3：iPad 全局悬浮工具条的停靠边缘。拖到哪条边就吸附到哪条边，
/// 也可用长按菜单直接选；位置持久化在 AppStorage。
enum PadBarEdge: String, CaseIterable {
    case bottom, top, left, right

    var title: String {
        switch self {
        case .bottom: return "底部"
        case .top: return "顶部"
        case .left: return "左侧"
        case .right: return "右侧"
        }
    }
    var symbol: String {
        switch self {
        case .bottom: return "arrow.down.to.line"
        case .top: return "arrow.up.to.line"
        case .left: return "arrow.left.to.line"
        case .right: return "arrow.right.to.line"
        }
    }
    var alignment: Alignment {
        switch self {
        case .bottom: return .bottom
        case .top: return .top
        case .left: return .leading
        case .right: return .trailing
        }
    }
    var padding: EdgeInsets {
        switch self {
        case .bottom: return EdgeInsets(top: 0, leading: 0, bottom: 12, trailing: 0)
        case .top: return EdgeInsets(top: 12, leading: 0, bottom: 0, trailing: 0)
        case .left: return EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 0)
        case .right: return EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 12)
        }
    }
    /// 停靠左右边缘时悬浮条改纵向排布。
    var barAxis: Axis {
        isVertical ? .vertical : .horizontal
    }

    var isVertical: Bool { self == .left || self == .right }

    /// 速记 popover 的箭头方向：左停靠向右弹、右停靠向左弹、上停靠向下弹、下停靠向上弹。
    var popoverArrow: Edge {
        switch self {
        case .left: return .leading
        case .right: return .trailing
        case .top: return .top
        case .bottom: return .bottom
        }
    }
}

struct HomeView: View {
    @EnvironmentObject private var store: LibraryStore
    /// v0.7.0：宽屏（iPad / iPhone Plus 横屏）使用桌面构型，窄屏保持原 Notion 单栏。
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage("rf.home.recentExpanded") private var recentExpanded = true
    @AppStorage("rf.home.favoritesExpanded") private var favoritesExpanded = true
    @AppStorage("rf.home.projectsExpanded") private var projectsExpanded = true

    @State private var showNewProject = false
    @State private var showImporter = false
    @State private var showSettings = false
    @State private var showSync = false
    @State private var showCitationVerify = false
    @State private var showSmartLitSearch = false
    @State private var showChats = false
    @State private var pendingMirror: WebDAVMirrorMode?
    @State private var pendingMirrorProject: ResearchProject?
    @State private var activeDocument: DocumentRoute?
    @State private var activeChat: AgentChatRoute?
    /// DEBUG 本地截图验证用：iPhone 走独立 NavigationStack，需要显式路径才能直达项目。
    @State private var phonePath = NavigationPath()
    @State private var quickTool: QuickTool?
    @State private var pendingDocument: DocumentRoute?
    @State private var pendingChat: AgentChatRoute?
    @State private var projectToRename: ResearchProject?
    @State private var renameText = ""
    @State private var iconProject: ResearchProject?
    /// v0.8.1：全局悬浮条的「新建笔记」（项目上下文中常驻可用）。
    @State private var showGlobalNewNote = false
    @State private var globalNoteName = ""
    /// v0.8.7：iPhone 当前项目上下文，供全局悬浮条新建笔记、速记和问 AI 默认选中。
    @State private var phoneContextProjectID: UUID?
    /// v0.8.26：iPad 侧栏文件树的展开状态（跨页面/启动持久化）+ 扫描刷新键。
    @StateObject private var treeExpansion = FileTreeExpansionStore()
    /// v0.9.3：iPad 主窗口文档标签页（从左侧树/项目页打开文档统一进标签，可切换/关闭）。
    @StateObject private var padDocTabs = PadDocTabs()
    @State private var padTreeRefresh = 0

    // MARK: - iPad 桌面构型状态（v0.7.0）

    /// 侧栏收起/展开：.detailOnly = 收起（与桌面版侧边栏折叠一致）。
    @State private var padColumnVisibility: NavigationSplitViewVisibility = .all
    /// 侧栏当前选中项；nil 时详情列显示首页欢迎区。
    @State private var padSelection: PadSelection? = .home
    /// 侧栏项目筛选（对应桌面侧栏的搜索过滤）。
    @State private var padProjectFilter = ""
    /// v0.7.3：悬浮工具条停靠边缘（详情列四边缘），拖动或长按菜单切换。
    @AppStorage("rf.pad.barEdge") private var padBarEdgeRaw = PadBarEdge.bottom.rawValue

    /// 当前停靠边缘（AppStorage 原始串兜底解析）。
    private var padBarEdge: PadBarEdge {
        get { PadBarEdge(rawValue: padBarEdgeRaw) ?? .bottom }
        nonmutating set { padBarEdgeRaw = newValue.rawValue }
    }

    private struct RecentPageItem: Identifiable {
        let project: ResearchProject
        let file: FileNode
        var id: String { "\(project.id.uuidString)::\(file.relativePath)" }
    }

    /// v0.8.1：最近列表按「文档所属类型」出图标——文献用书、笔记用笔记本，其余沿用文件图标。
    private func recentSymbol(for file: FileNode) -> String {
        if file.relativePath.hasPrefix("literature/") { return "book" }
        if file.relativePath.hasPrefix("notes/") { return "note.text" }
        return file.symbol
    }

    /// v0.8.1：悬浮条所在的「项目上下文」——选中项目（含从其推入的子目录/文档）时非 nil。
    private var padActiveProject: ResearchProject? {
        guard case .project(let id) = padSelection ?? .home else { return nil }
        return store.project(id: id)
    }

    /// v0.8.1：AI 助理开关状态（抽屉打开或对话页推入中）。
    private var aiAssistantActive: Bool {
        quickTool == .askAI || activeChat != nil
    }

    /// AI 助理为开关式：激活时再点关闭（抽屉收起 / 对话页出栈），否则打开问 AI 抽屉。
    private func toggleAskAI() {
        if activeChat != nil {
            activeChat = nil
            return
        }
        if quickTool == .askAI {
            quickTool = nil
            return
        }
        pendingDocument = nil
        pendingChat = nil
        quickTool = .askAI
    }

    /// 两端统一的全局工具条项目上下文；iPhone 由当前推入页维护。
    private var currentContextProject: ResearchProject? {
        if horizontalSizeClass == .regular { return padActiveProject }
        if let id = phoneContextProjectID { return store.project(id: id) }
        return nil
    }

    /// 桌面版 v0.15.0 / v0.16.0 的文献研究工具。
    @ViewBuilder
    private var researchMenuItems: some View {
        Button { showCitationVerify = true } label: {
            Label("引用核验…", systemImage: "checkmark.seal")
        }
        Button { showSmartLitSearch = true } label: {
            Label("文献检索…", systemImage: "text.magnifyingglass")
        }
    }

    private func createGlobalNote() {
        guard let project = currentContextProject else { return }
        let name = globalNoteName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let file = store.createMarkdown(project: project, name: name) else { return }
        globalNoteName = ""
        phoneContextProjectID = project.id
        openDocument(DocumentRoute(project: project, file: file))
    }

    /// v0.9.3：打开文档——iPad 走右侧标签页（可切换/关闭）；iPhone 维持既有推入导航。
    private func openDocument(_ route: DocumentRoute) {
        if horizontalSizeClass == .regular {
            padDocTabs.open(route)
        } else {
            activeDocument = route
        }
    }

    private var recentPageItems: [RecentPageItem] {
        store.resolvedRecentPages().map {
            RecentPageItem(project: $0.project, file: $0.file)
        }
    }

    var body: some View {
        // v0.7.0：iPad 使用桌面构型（可收起侧栏＋详情列＋底部悬浮工具条），
        // iPhone 保持原有 Notion 式单栏。两套布局共享下方全部 sheet / 弹窗 / 气泡状态。
        Group {
            if horizontalSizeClass == .regular {
                padLayout
            } else {
                phoneLayout
            }
        }
        .environmentObject(treeExpansion)
        .environmentObject(padDocTabs)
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
        // v0.8.1：全局悬浮条「新建笔记」——保存到当前项目的 notes 目录并直接打开。
        .alert("新建 Markdown 笔记", isPresented: $showGlobalNewNote) {
            TextField("笔记名称", text: $globalNoteName)
            Button("取消", role: .cancel) { globalNoteName = "" }
            Button("创建并打开") { createGlobalNote() }
        } message: {
            Text("保存到当前项目的 notes 目录。")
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
                .presentationBackground(RFTheme.canvas)
        }
        .sheet(isPresented: $showCitationVerify) {
            CitationVerifySheet(initialReferences: [])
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
        .onAppear {
            #if DEBUG
            if ProcessInfo.processInfo.environment["RF_DEBUG_CITATION"] == "1" {
                showCitationVerify = true
            }
            if ProcessInfo.processInfo.environment["RF_DEBUG_LITSEARCH"] == "1" {
                showSmartLitSearch = true
            }
            #endif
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
        .confirmationDialog(pendingMirrorProject == nil ? "同步全部项目" : "同步项目「\(pendingMirrorProject?.name ?? "")」", isPresented: Binding(
            get: { pendingMirror != nil },
            set: { if !$0 { pendingMirror = nil; pendingMirrorProject = nil } }
        ), titleVisibility: .visible) {
            Button(pendingMirror == .mirrorLocal
                   ? (pendingMirrorProject == nil ? "以本地覆盖全部远端" : "以本地覆盖远端")
                   : (pendingMirrorProject == nil ? "以远端覆盖全部本地" : "以远端覆盖本地"),
                   role: .destructive) {
                guard let mirror = pendingMirror else { return }
                let project = pendingMirrorProject
                pendingMirror = nil
                pendingMirrorProject = nil
                if let project {
                    executeProjectMirror(project, mode: mirror)
                } else {
                    runLibrarySync(mirror == .mirrorLocal ? .mirrorLocal : .mirrorRemote)
                }
            }
            Button("取消", role: .cancel) { pendingMirror = nil; pendingMirrorProject = nil }
        } message: {
            Text((pendingMirror == .mirrorLocal ? LibrarySyncMode.mirrorLocal : LibrarySyncMode.mirrorRemote).detail)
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
        .task {
            store.refreshProjectAppearances()
            #if DEBUG
            // 本地 UI 验证用：SIMCTL_CHILD_RF_DEBUG_GALLERY=literature
            // SIMCTL_CHILD_RF_DEBUG_PROJECT="Nonlocal Hamiltonian" 启动后直达子目录画廊；
            // 只给 RF_DEBUG_PROJECT 则直达项目页。
            if let raw = ProcessInfo.processInfo.environment["RF_DEBUG_EDGE"],
               let edge = PadBarEdge(rawValue: raw) {
                padBarEdge = edge
            }
            if let wanted = ProcessInfo.processInfo.environment["RF_DEBUG_PROJECT"] {
                let dir = ProcessInfo.processInfo.environment["RF_DEBUG_GALLERY"] ?? ""
                if let project = store.projects.first(where: { $0.name == wanted }) {
                    if dir.isEmpty {
                        padSelection = .project(project.id)
                    } else {
                        padSelection = .gallery(projectID: project.id, rel: dir)
                    }
                    // SIMCTL_CHILD_RF_DEBUG_FILE=literature/xxx/paper.md 直接推入文档页。
                    if let rel = ProcessInfo.processInfo.environment["RF_DEBUG_FILE"], !rel.isEmpty {
                        let name = (rel as NSString).lastPathComponent
                        let node = FileNode(relativePath: rel, name: name, isDirectory: false, children: nil)
                        openDocument(DocumentRoute(project: project, file: node))
                    } else if horizontalSizeClass == .compact, dir.isEmpty {
                        phonePath.append(project)
                    }
                }
            }
            #endif
        }
    }

    private var errorPresented: Binding<Bool> {
        Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )
    }

    // MARK: - iPhone 布局（v0.7.0 起独立为 phoneLayout，内容与原实现完全一致）

    private var phoneLayout: some View {
        NavigationStack(path: $phonePath) {
            content
                .background(RFTheme.surface.ignoresSafeArea())
                .navigationBarHidden(true)
                .onAppear { phoneContextProjectID = nil }
                .overlay { PadBarHost(chrome: phoneBarChrome) }
                .navigationDestination(for: ResearchProject.self) { project in
                    ProjectDetailView(projectID: project.id, padBar: phoneBarChrome)
                        .onAppear { phoneContextProjectID = project.id }
                }
                .navigationDestination(for: FavoriteGalleryRoute.self) { route in
                    if store.project(id: route.projectID) != nil {
                        SubdirGalleryView(projectID: route.projectID, dirRel: route.rel, padBar: phoneBarChrome)
                            .onAppear { phoneContextProjectID = route.projectID }
                    }
                }
                .navigationDestination(item: $activeDocument) { route in
                    DocumentView(project: route.project, file: route.file, padBar: phoneBarChrome)
                        .onAppear { phoneContextProjectID = route.project.id }
                }
                .navigationDestination(item: $activeChat) { route in
                    AgentChatView(route: route, padBar: phoneBarChrome)
                        .onAppear { phoneContextProjectID = route.project.id }
                }
        }
    }

    /// v0.8.7：iPhone 与 iPad 共用悬浮条、速记和原位 AI 面板；窄屏自动改为底部弹层。
    private var phoneBarChrome: PadBarChrome {
        PadBarChrome(
            leadingHorizontal: AnyView(quickToolLeading(axis: .horizontal, includeAI: false)),
            leadingVertical: AnyView(quickToolLeading(axis: .vertical, includeAI: false)),
            trailingHorizontal: AnyView(quickToolTrailing(axis: .horizontal, contextProject: currentContextProject)),
            trailingVertical: AnyView(quickToolTrailing(axis: .vertical, contextProject: currentContextProject)),
            quickNote: AnyView(
                PadQuickNotePanel(initialProject: currentContextProject, barEdge: padBarEdge) { route in
                    pendingDocument = route
                }
            ),
            askAI: AnyView(
                PadAskAIPanel(initialProject: currentContextProject, barEdge: padBarEdge) { route in
                    pendingDocument = route
                }
            ),
            edge: padBarEdge,
            onCommitEdge: { padBarEdge = $0 },
            onPanelDismiss: openPendingDestination
        )
    }

    // MARK: - iPad 桌面构型（v0.7.0）

    /// 左侧可收起侧栏（最近 / 最爱 / 全部项目）＋右侧详情列＋底部悬浮工具条。
    /// 侧栏收起方式与桌面版一致：工具条按钮、详情列工具条按钮或 ⌘\ 快捷键；
    /// 也支持 iPadOS 标准的左缘轻扫手势与分栏控制器。
    private var padLayout: some View {
        NavigationSplitView(columnVisibility: $padColumnVisibility) {
            padSidebar
                .navigationSplitViewColumnWidth(min: 240, ideal: 280, max: 380)
        } detail: {
            // v0.8.1：全局统一一条悬浮工具条（用户定案）——首页 / 项目 / 子目录画廊 / 文档
            // 全部常驻；项目页自己的工具条在 regular 宽度不再渲染，避免叠两条。
            // v0.8.2：悬浮条改为显式参数下发（见 PadBarChrome），推入页不再丢失。
            padDetail
        }
        .onChange(of: padSelection) { _, selection in
            // v0.9.3：侧栏切换到其它项目/目录/首页时关闭文档标签，回到所选内容。
            padDocTabs.closeAll()
            // 与 iPhone 点进项目同一行为：记入最近打开的项目。
            if case .project(let id) = selection, let project = store.project(id: id) {
                store.recordOpen(project)
            }
            // v0.8.26：切换项目/目录时重新扫描文件树，同时保留展开状态。
            padTreeRefresh += 1
        }
    }

    /// v0.8.0：侧栏「收藏」分区的目录条目（跨项目聚合，按项目名+路径排序）。
    private struct GalleryFavoriteItem {
        let projectID: UUID
        let projectName: String
        let rel: String
        var dirName: String { rel.split(separator: "/").last.map(String.init) ?? rel }
    }

    private var galleryFavoriteItems: [GalleryFavoriteItem] {
        var items: [GalleryFavoriteItem] = []
        for project in store.projects {
            let rels: [String] = store.galleryFavorites(projectID: project.id)
            for rel in rels {
                items.append(GalleryFavoriteItem(projectID: project.id, projectName: project.name, rel: rel))
            }
        }
        return items.sorted { lhs, rhs in
            let projectOrder = lhs.projectName.localizedStandardCompare(rhs.projectName)
            if projectOrder != .orderedSame {
                return projectOrder == .orderedAscending
            }
            return lhs.rel.localizedStandardCompare(rhs.rel) == .orderedAscending
        }
    }

    /// v0.7.3：详情列上的可停靠悬浮条。拖动换边（按位移主方向吸附到
    /// 上/下/左/右），或长按条背景弹出四边停靠菜单；停靠边缘持久化，
    /// 重启后保持在原位。
    private var padSidebarControl: PadSidebarControl {
        PadSidebarControl(collapsed: padColumnVisibility == .detailOnly) {
            togglePadSidebar()
        }
    }

    private var padBarChrome: PadBarChrome {
        PadBarChrome(
            leadingHorizontal: AnyView(quickToolLeading(axis: .horizontal, includeAI: false)),
            leadingVertical: AnyView(quickToolLeading(axis: .vertical, includeAI: false)),
            trailingHorizontal: AnyView(quickToolTrailing(axis: .horizontal, contextProject: padContextProject)),
            trailingVertical: AnyView(quickToolTrailing(axis: .vertical, contextProject: padContextProject)),
            quickNote: AnyView(
                PadQuickNotePanel(initialProject: padContextProject, barEdge: padBarEdge) { route in
                    openDocument(route)
                }
            ),
            askAI: AnyView(
                PadAskAIPanel(initialProject: padContextProject, barEdge: padBarEdge) { route in
                    openDocument(route)
                }
            ),
            edge: padBarEdge,
            onCommitEdge: { padBarEdge = $0 }
        )
    }

    /// 速记默认项目 = 当前主视图对应项目（项目/页面/收藏目录上下文）。
    private var padContextProject: ResearchProject? {
        switch padSelection ?? .home {
        case .project(let id): return store.project(id: id)
        case .page(let id, _), .gallery(let id, _): return store.project(id: id)
        case .home: return nil
        }
    }

    /// v0.8.26：有项目上下文时，iPad 左侧栏从项目库切换成该项目的文件树。
    @ViewBuilder
    private var padSidebar: some View {
        if let project = padContextProject {
            padFileTreeSidebar(project: project)
        } else {
            padLibrarySidebar
        }
    }

    /// 文件树当前高亮的相对路径（根项目 ""；页面/画廊用所在 rel）。
    private var padTreeCurrentRel: String? {
        switch padSelection ?? .home {
        case .project: return ""
        case .page(_, let rel), .gallery(_, let rel): return rel
        case .home: return nil
        }
    }

    /// v0.8.26：iPad 项目文件树侧栏（点行打开文件/目录；点箭头只展开收起）。
    private func padFileTreeSidebar(project: ResearchProject) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) { padSelection = .home }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                        Text("全部项目")
                    }
                    .font(.subheadline.weight(.medium))
                    .padding(.vertical, 8)
                    .padding(.horizontal, 9)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("返回全部项目")
                Spacer(minLength: 0)
                Button { padTreeRefresh += 1 } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 14, weight: .semibold))
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("刷新文件树")
            }
            .padding(.horizontal, 6)
            .padding(.top, 4)

            Text(project.name)
                .font(.system(size: 16, weight: .semibold))
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 14)
                .padding(.bottom, 8)

            Divider()

            FileTreeView(
                projectID: project.id,
                expandedPaths: treeExpansion.binding(for: project.id),
                currentRel: padTreeCurrentRel,
                refreshKey: "\(padTreeRefresh)",
                onOpenDirectory: { rel in
                    padSelection = .gallery(projectID: project.id, rel: rel)
                },
                onOpenFile: { file in
                    store.recordPageOpen(project: project, file: file)
                    openDocument(DocumentRoute(project: project, file: file))
                }
            )
        }
        // 文件树侧栏同样不需要系统默认的收起按钮：详情列已有我们自己的 PadSidebarToolbar。
        .toolbar(removing: .sidebarToggle)
        .background(RFTheme.surface)
    }

    /// 侧栏：首页入口＋最近（跨项目最近文件）＋最爱＋全部项目，库级操作
    /// （新建 / 导入 / 设置 / 对话 / 同步）集中在侧栏顶部自定义顶栏的两个按钮。
    private var padLibrarySidebar: some View {
        VStack(spacing: 0) {
            // v0.7.2 自定义顶栏：RF 菜单＋标题＋更多菜单。不再放系统工具条——
            // iPadOS 17 会给侧栏（取消/主要动作）工具条按钮强制套胶囊外框，
            // .buttonStyle(.plain) 只能改内容样式、盖不掉这层 chrome；
            // 参考桌面版顶栏自己画一行，按钮无任何外框。
            HStack(spacing: 10) {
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
                // v0.8.2：侧栏只保留圆形品牌图标（去掉右侧文字，用户定案）。
                Spacer(minLength: 0)
                Menu {
                    Button { runLibrarySync(.merge) } label: {
                        Label("双向合并（同步全部）", systemImage: "arrow.left.arrow.right")
                    }
                    Button { pendingMirror = .mirrorLocal } label: {
                        Label("以本地为准（同步全部）", systemImage: "arrow.up.to.line")
                    }
                    Button { pendingMirror = .mirrorRemote } label: {
                        Label("以远端为准（同步全部）", systemImage: "arrow.down.to.line")
                    }
                    Divider()
                    Button { store.rebuildAllIndexes(showNotice: true) } label: {
                        Label("重建全部搜索索引", systemImage: "text.magnifyingglass")
                    }
                    Button { showSync = true } label: {
                        Label("逐个项目同步…", systemImage: "arrow.triangle.2.circlepath")
                    }
                    Divider()
                    researchMenuItems
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 16, weight: .bold))
                        .frame(width: 44, height: 44)
                        .background(.ultraThinMaterial, in: Circle())
                }
                .menuOrder(.fixed)
                
                .accessibilityLabel("更多功能")
            }
            .padding(.leading, 14)
            .padding(.trailing, 37) // 与「全部项目」分区头的加号对齐
            // 详情列导航栏的 44pt 侧栏按钮已占满导航栏高度（中心在安全区上方约 64pt）。
            // 这里不能留顶部 12pt，否则 RF / 更多两圆比右侧按钮低 12pt，三者没有水平对齐。
            .padding(.top, 0)
            .padding(.bottom, 12)
            // v0.8.1：筛选框从系统 searchable（会顶到 RF 行上方）改为自绘，
            // 顺序为 RF 行 → 筛选框 → 分区列表（用户定案）。
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(.secondary)
                TextField("筛选项目", text: $padProjectFilter)
                    .textFieldStyle(.plain)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                if !padProjectFilter.isEmpty {
                    Button { padProjectFilter = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.tertiary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("清除筛选")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(RFTheme.fill, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
                List(selection: $padSelection) {
                Section {
                    Label("首页", systemImage: "house")
                        .tag(PadSelection.home)
                }
                Section("最近") {
                    let pages = recentPageItems
                    if pages.isEmpty {
                        Text("最近打开的 5 个文件会保留在这里")
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(pages.prefix(5)) { item in
                            Label(item.file.name.deletingPathExtension, systemImage: recentSymbol(for: item.file))
                                .tag(PadSelection.page(projectID: item.project.id, rel: item.file.relativePath))
                        }
                    }
                }
                // v0.8.1：去掉「最爱」分区（用户定案）——常用项目直接加星标即可，
                // 侧栏以「收藏」（目录收藏）取代原来的最爱入口。
                // v0.8.0：画廊目录收藏（子目录画廊面包屑上的 ☆），跨项目聚合列出。
                Section("收藏") {
                    let items = galleryFavoriteItems
                    if items.isEmpty {
                        Text("在画廊面包屑点 ☆ 收藏常用目录")
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(items, id: \.rel) { item in
                            Label {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(item.dirName)
                                    Text(item.projectName)
                                        .font(.caption)
                                        .foregroundStyle(.tertiary)
                                }
                            } icon: {
                                Image(systemName: "star.fill").foregroundStyle(.yellow)
                            }
                            .tag(PadSelection.gallery(projectID: item.projectID, rel: item.rel))
                        }
                    }
                }
                Section {
                    let projects = filteredProjects(store.sortedProjects)
                    if projects.isEmpty {
                        Text(padProjectFilter.isEmpty ? "还没有项目" : "没有匹配的项目")
                            .foregroundStyle(.tertiary)
                    } else {
                        ForEach(projects) { project in
                            padProjectRow(project)
                                .tag(PadSelection.project(project.id))
                        }
                    }
                } header: {
                    // v0.7.2：「全部项目」分区头右侧常驻「新建项目」＋按钮，
                    // 与桌面版侧栏同构，不必退回首页或顶栏菜单。
                    HStack(spacing: 2) {
                        Text("全部项目")
                        Spacer(minLength: 0)
                        // v0.8.1：全库同步入口挪到「新建项目＋」旁（用户定案）。
                        Menu {
                            Button { runLibrarySync(.merge) } label: {
                                Label("双向合并（同步全部）", systemImage: "arrow.left.arrow.right")
                            }
                            Button { pendingMirror = .mirrorLocal } label: {
                                Label("以本地为准（同步全部）", systemImage: "arrow.up.to.line")
                            }
                            Button { pendingMirror = .mirrorRemote } label: {
                                Label("以远端为准（同步全部）", systemImage: "arrow.down.to.line")
                            }
                        } label: {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 13, weight: .bold))
                                .frame(width: 26, height: 26)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        
                        .accessibilityLabel("同步全部项目")
                        Button { showNewProject = true } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 13, weight: .bold))
                                .frame(width: 26, height: 26)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("新建项目")
                    }
                }
            }
            .listStyle(.sidebar)
            }
        // v0.7.1：移除系统默认加在侧栏的收起按钮——详情列已有我们自己的收起按钮（⌘\），
        // 只留那一个（iOS 17 起官方 API toolbar(removing: .sidebarToggle)）。
        .toolbar(removing: .sidebarToggle)
    }

    /// 详情列：按侧栏选中项显示首页欢迎区 / 项目详情 / 最近文件；
    /// 搜索、问 AI、速记等底部工具的结果继续以导航推送方式叠放。
    private var padDetail: some View {
        NavigationStack {
            Group {
                if let tab = padDocTabs.active {
                    padDocumentTabs(tab)
                } else {
                    padSelectionContent
                }
            }
            .navigationDestination(item: $activeDocument) { route in
                DocumentView(project: route.project, file: route.file, padBar: padBarChrome, padSidebar: padSidebarControl)
            }
            .navigationDestination(item: $activeChat) { route in
                AgentChatView(route: route, padBar: padBarChrome, padSidebar: padSidebarControl)
            }
        }
    }

    @ViewBuilder
    private var padSelectionContent: some View {
        let selection = padSelection ?? .home
        switch selection {
        case .home:
            padHome
                .overlay { PadBarHost(chrome: padBarChrome) }
                .modifier(PadSidebarToolbar(control: padSidebarControl))
        case .project(let id):
            if let project = store.project(id: id) {
                ProjectDetailView(projectID: project.id, padBar: padBarChrome, padSidebar: padSidebarControl)
            } else {
                ContentUnavailableView(
                    "项目不存在",
                    systemImage: "folder.badge.questionmark",
                    description: Text("该项目可能已被移除或重命名。")
                )
            }
        case .page(let projectID, let rel):
            if let item = recentPageItems.first(where: {
                $0.project.id == projectID && $0.file.relativePath == rel
            }) {
                DocumentView(project: item.project, file: item.file, padBar: padBarChrome, padSidebar: padSidebarControl)
            } else {
                ContentUnavailableView(
                    "页面不存在",
                    systemImage: "doc.questionmark",
                    description: Text("文件可能已被移动或删除，请从侧栏重新选择。")
                )
            }
        case .gallery(let projectID, let rel):
            // v0.8.0：侧栏收藏的目录直达子目录画廊。
            if store.project(id: projectID) != nil {
                SubdirGalleryView(projectID: projectID, dirRel: rel, padBar: padBarChrome, padSidebar: padSidebarControl)
            } else {
                ContentUnavailableView(
                    "项目不存在",
                    systemImage: "folder.badge.questionmark",
                    description: Text("收藏目录所在的项目可能已被移除。")
                )
            }
        }
    }

    /// v0.9.3：iPad 右侧主窗口文档标签页——顶部标签条可切换/关闭，下方显示当前文档。
    /// 从左侧文件树、项目页或画廊打开文档都进这里，重复点击不同文档始终能切换显示。
    private func padDocumentTabs(_ activeTab: DocumentRoute) -> some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(padDocTabs.tabs) { route in
                        HStack(spacing: 4) {
                            Button {
                                padDocTabs.select(route.id)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: recentSymbol(for: route.file))
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(route.id == activeTab.id ? RFTheme.accent : .secondary)
                                    Text(route.file.name)
                                        .font(.system(size: 12, weight: route.id == activeTab.id ? .semibold : .regular))
                                        .lineLimit(1)
                                        .foregroundStyle(route.id == activeTab.id ? Color.primary : .secondary)
                                }
                            }
                            .buttonStyle(.plain)
                            Button {
                                padDocTabs.close(route.id)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                    .frame(width: 18, height: 18)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("关闭标签页")
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            route.id == activeTab.id ? RFTheme.fill : Color.clear,
                            in: RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
                        )
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
            }
            .background(.bar)
            Divider()
            DocumentView(project: activeTab.project, file: activeTab.file, padBar: padBarChrome, padSidebar: padSidebarControl)
                .id(activeTab.id)
        }
    }

    /// iPad 首页欢迎区：品牌标识、新建/导入入口与最近文件网格
    /// （侧栏「最近」的宽屏大卡片形态，点开即进入详情列阅读）。
    private var padHome: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 14) {
                    // v0.8.2：详情列欢迎区去掉圆形图标，只保留文字（用户定案）。
                    VStack(alignment: .leading, spacing: 3) {
                        Text("ResearchFusion")
                            .font(RFTheme.Typography.pageTitle)
                        Text("数学科研 / 教学 / 自学工作台")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
                HStack(spacing: 10) {
                    Button { showNewProject = true } label: {
                        Label("新建项目", systemImage: "plus")
                    }
                    .buttonStyle(RFPrimaryButtonStyle())
                    Button { showImporter = true } label: {
                        Label("导入项目文件夹", systemImage: "square.and.arrow.down")
                    }
                    .buttonStyle(RFGhostButtonStyle())
                    Spacer(minLength: 0)
                }

                if !recentPageItems.isEmpty {
                    Text("最近打开")
                        .font(.system(size: 18, weight: .semibold))
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 2), spacing: 12) {
                        ForEach(recentPageItems) { item in
                            Button {
                                store.recordPageOpen(project: item.project, file: item.file)
                                openDocument(DocumentRoute(project: item.project, file: item.file))
                            } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 8) {
                                        Image(systemName: recentSymbol(for: item.file))
                                            .font(.system(size: 15, weight: .medium))
                                            .foregroundStyle(RFTheme.accent)
                                        Text(item.file.name.deletingPathExtension)
                                            .font(.system(size: 15, weight: .medium))
                                            .lineLimit(1)
                                    }
                                    Text(item.project.name)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 12)
                                .background(RFTheme.canvas, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(28)
        }
        .background(RFTheme.surface)
    }

    /// 侧栏项目行：Tabler 图标＋名称＋最爱星标，长按菜单与 iPhone 首页一致。
    private func padProjectRow(_ project: ResearchProject) -> some View {
        HStack(spacing: 9) {
            ProjectIconView(
                icon: project.icon,
                fallback: String(project.name.prefix(1)),
                size: 17,
                fallbackSystemImage: project.type.symbol
            )
            .frame(width: 22, height: 22)
            Text(project.name)
                .lineLimit(1)
            if project.isFavorite {
                Spacer(minLength: 4)
                Image(systemName: "star.fill")
                    .font(.caption)
                    .foregroundStyle(.yellow)
            }
        }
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

    private func filteredProjects(_ projects: [ResearchProject]) -> [ResearchProject] {
        let query = padProjectFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return query.isEmpty ? projects : projects.filter { $0.name.lowercased().contains(query) }
    }

    private func togglePadSidebar() {
        withAnimation(.easeInOut(duration: 0.2)) {
            padColumnVisibility = padColumnVisibility == .detailOnly ? .all : .detailOnly
        }
    }

    /// v0.8.13：项目上下文里的同步——三种模式默认只作用于当前项目。
    private func runProjectSync(_ project: ResearchProject, mode: LibrarySyncMode) {
        guard store.beginBackgroundSync("\(project.name)：同步中…") else { return }
        Task {
            do {
                let report = try await CoreService.synchronize(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration
                )
                store.notice = "\(project.name)：\(report.summary)"
                store.rebuildIndex(for: project)
                store.refreshProjectAppearances()
            } catch {
                store.errorMessage = error.localizedDescription
            }
            store.endBackgroundSync()
        }
    }

    private func beginProjectMirror(_ project: ResearchProject, mode: WebDAVMirrorMode) {
        guard store.beginBackgroundSync("正在检查 \(project.name) 的变更…") else { return }
        Task {
            defer { store.endBackgroundSync() }
            do {
                let preview = try await CoreService.previewMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                if preview.changeCount == 0 {
                    store.notice = "本地与远端已一致"
                } else {
                    pendingMirrorProject = project
                    pendingMirror = mode
                }
            } catch {
                store.errorMessage = error.localizedDescription
            }
        }
    }

    private func executeProjectMirror(_ project: ResearchProject, mode: WebDAVMirrorMode) {
        guard store.beginBackgroundSync("\(project.name)：\(mode.title)同步中…") else { return }
        Task {
            do {
                let report = try await CoreService.executeMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                store.notice = "\(project.name)：\(report.summary)"
                store.rebuildIndex(for: project)
                store.refreshProjectAppearances()
            } catch {
                store.errorMessage = error.localizedDescription
            }
            store.endBackgroundSync()
        }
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
            openDocument(pendingDocument)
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

                // v0.8.1：「最爱」分区移除（用户定案，两端统一），以「收藏」取代。
                NotionSection(title: "收藏", systemImage: "star", isExpanded: $favoritesExpanded) {
                    galleryFavoritesContent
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
                Divider()
                researchMenuItems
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
                    openDocument(DocumentRoute(project: item.project, file: item.file))
                } label: {
                    NotionRow(
                        symbol: recentSymbol(for: item.file),
                        title: item.file.name.deletingPathExtension,
                        accessory: .chevron
                    )
                }
                .buttonStyle(.plain)
            }

        }
    }

    @ViewBuilder
    /// v0.8.1：iPhone 侧栏「收藏」分区（目录收藏；取代原来的「最爱」项目分区）。
    private var galleryFavoritesContent: some View {
        let items = galleryFavoriteItems
        if items.isEmpty {
            NotionHintRow(text: "在画廊面包屑点 ☆ 收藏常用目录")
        } else {
            ForEach(items, id: \.rel) { item in
                NavigationLink(value: FavoriteGalleryRoute(projectID: item.projectID, rel: item.rel)) {
                    HStack(spacing: 9) {
                        Image(systemName: "star.fill")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(.yellow)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.dirName)
                                .font(.system(size: 17))
                                .lineLimit(1)
                            Text(item.projectName)
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 5)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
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

    /// v0.7.3：axis 参数供停靠左/右边缘时纵向排布；iPhone 恒为横向（默认实参，调用处不变）。
    /// v0.8.2：iPad 的可停靠条改由 PadBarHost/PadDockBar 负责手柄与停靠菜单，这里只供 iPhone 使用。
    private func quickToolsBar(axis: Axis = .horizontal) -> some View {
        quickToolButtons(axis: axis)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: RFTheme.Radius.xxl, style: .continuous)
                    .stroke(Color.primary.opacity(0.06), lineWidth: 0.5)
            }
            .shadow(color: .black.opacity(0.12), radius: 12, y: 4)
    }

    @ViewBuilder
    private func quickToolButtons(axis: Axis) -> some View {
        let layout: AnyLayout = axis == .horizontal
            ? AnyLayout(HStackLayout(spacing: 2))
            : AnyLayout(VStackLayout(spacing: 2))
        layout {
            quickToolLeading(axis: axis)
            quickNoteToolButton
            quickToolTrailing(axis: axis, contextProject: currentContextProject)
        }
    }

    @ViewBuilder
    private func quickToolLeading(axis: Axis, includeAI: Bool = true) -> some View {
        let layout: AnyLayout = axis == .horizontal
            ? AnyLayout(HStackLayout(spacing: 2))
            : AnyLayout(VStackLayout(spacing: 2))
        layout {
            // v0.8.1：项目上下文（项目页 / 子目录 / 文档）常驻「新建笔记」，
            // 与桌面工具坞一致；首页（无项目上下文）不显示。
            if currentContextProject != nil {
                Button {
                    showGlobalNewNote = true
                } label: {
                    quickToolLabel(symbol: "square.and.pencil", title: "新建笔记")
                }
                .buttonStyle(.plain)
                .accessibilityLabel("新建笔记")
            }
            Button {
                pendingDocument = nil
                pendingChat = nil
                quickTool = .search
            } label: {
                quickToolLabel(symbol: QuickTool.search.symbol, title: QuickTool.search.title)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(QuickTool.search.title)
            // v0.8.1：AI 助理独立成开关按钮（用户定案）——激活时高亮，再点关闭。
            // iPad 停靠坞由宿主自绘 AI popover 按钮，这里只给 iPhone 生成。
            if includeAI {
                Button {
                    toggleAskAI()
                } label: {
                    quickToolLabel(symbol: "sparkles", title: "问 AI", active: aiAssistantActive, lucidePaths: LucideIcons.botMessageSquare)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(aiAssistantActive ? "关闭 AI 助理" : "问 AI")
            }
        }
    }

    private var quickNoteToolButton: some View {
        Button {
            pendingDocument = nil
            pendingChat = nil
            quickTool = .quickNote
        } label: {
            quickToolLabel(symbol: QuickTool.quickNote.symbol, title: QuickTool.quickNote.title)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(QuickTool.quickNote.title)
    }

    @ViewBuilder
    private func quickToolTrailing(axis: Axis, contextProject: ResearchProject?) -> some View {
        let layout: AnyLayout = axis == .horizontal
            ? AnyLayout(HStackLayout(spacing: 2))
            : AnyLayout(VStackLayout(spacing: 2))
        layout {
            // v0.6.10：倒数第二「同步」——可选三种同步方向（与右上角菜单同一条链路）；
            // 双向合并立即执行，两种镜像模式仍先弹确认对话框
            Menu {
                Button {
                    if let project = contextProject { runProjectSync(project, mode: .merge) } else { runLibrarySync(.merge) }
                } label: {
                    Label(contextProject == nil ? "双向合并（同步全部）" : "双向合并（本项目）", systemImage: "arrow.left.arrow.right")
                }
                Button {
                    if let project = contextProject { beginProjectMirror(project, mode: .mirrorLocal) } else { pendingMirror = .mirrorLocal }
                } label: {
                    Label(contextProject == nil ? "以本地为准（同步全部）" : "以本地为准（本项目）", systemImage: "arrow.up.to.line")
                }
                Button {
                    if let project = contextProject { beginProjectMirror(project, mode: .mirrorRemote) } else { pendingMirror = .mirrorRemote }
                } label: {
                    Label(contextProject == nil ? "以远端为准（同步全部）" : "以远端为准（本项目）", systemImage: "arrow.down.to.line")
                }
            } label: {
                quickSyncToolLabel()
            }
            .menuOrder(.fixed)
            
            .accessibilityLabel(contextProject.map { "同步项目 \($0.name)" } ?? "同步全部项目")
            // v0.6.6：倒数第一「更多」；v0.6.10：三种同步方向归入「同步」按钮，这里保留库级工具
            Menu {
                Button { store.rebuildAllIndexes(showNotice: true) } label: {
                    Label("重建全部搜索索引", systemImage: "text.magnifyingglass")
                }
                Button { showSync = true } label: {
                    Label("逐个项目同步…", systemImage: "arrow.triangle.2.circlepath")
                }
                Divider()
                researchMenuItems
            } label: {
                quickToolLabel(symbol: "ellipsis", title: "更多")
            }
            .menuOrder(.fixed)
            
            .accessibilityLabel("更多功能")
        }
    }

    /// v0.12.38：同步在后台进行，仅悬浮条「同步」图标旋转，其余操作不锁定。
    private func quickSyncToolLabel() -> some View {
        VStack(spacing: 4) {
            if store.syncInProgress {
                TimelineView(.animation) { ctx in
                    let p = ctx.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.2) / 1.2
                    Image(systemName: "arrow.triangle.2.circlepath")
                        .font(.system(size: 17, weight: .semibold))
                        .frame(height: 20)
                        .rotationEffect(.degrees(-p * 360))
                }
            } else {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(height: 20)
            }
            Text("同步")
                .font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(Color.primary)
        .frame(width: horizontalSizeClass == .compact ? 44 : 58, height: 50)
        .contentShape(Rectangle())
    }

    private func quickToolLabel(symbol: String, title: String, active: Bool = false, lucidePaths: [String]? = nil) -> some View {
        VStack(spacing: 4) {
            if let lucidePaths {
                LucideIconView(paths: lucidePaths, size: 18)
                    .frame(height: 20)
            } else {
                Image(systemName: symbol)
                    .font(.system(size: 17, weight: .semibold))
                    .frame(height: 20)
            }
            Text(title)
                .font(.system(size: 10, weight: .medium))
        }
        .foregroundStyle(active ? RFTheme.accent : Color.primary)
        .frame(width: horizontalSizeClass == .compact ? 44 : 58, height: 50)
        .background(
            active ? RFTheme.accent.opacity(0.12) : Color.clear,
            in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg, style: .continuous)
        )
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
            .frame(width: 44, height: 44)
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
                .foregroundStyle(RFTheme.success)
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
