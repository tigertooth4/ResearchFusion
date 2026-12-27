import SwiftUI
import UIKit

/// v0.8.26：文件树展开状态按 项目 + 相对路径 持久化，iPad 侧栏与 iPhone sheet 共用。
@MainActor
final class FileTreeExpansionStore: ObservableObject {
    @Published var paths: [UUID: Set<String>] = [:]
    private static let defaultsKey = "rf.tree.expanded.v1"

    init() {
        guard let data = UserDefaults.standard.data(forKey: Self.defaultsKey),
              let decoded = try? JSONDecoder().decode([String: [String]].self, from: data) else { return }
        for (key, values) in decoded {
            if let id = UUID(uuidString: key) { paths[id] = Set(values) }
        }
    }

    func binding(for projectID: UUID) -> Binding<Set<String>> {
        Binding(
            get: { self.paths[projectID] ?? [] },
            set: { newValue in
                self.paths[projectID] = newValue
                self.persist()
            }
        )
    }

    /// 清理已经删除或重命名项目留下的展开记录。
    func prune(validIDs: Set<UUID>) {
        let kept = paths.filter { validIDs.contains($0.key) }
        guard kept.count != paths.count else { return }
        paths = kept
        persist()
    }

    private func persist() {
        let encoded = Dictionary(uniqueKeysWithValues: paths.map { ($0.key.uuidString, Array($0.value)) })
        guard let data = try? JSONEncoder().encode(encoded) else { return }
        UserDefaults.standard.set(data, forKey: Self.defaultsKey)
    }
}

/// v0.8.26：iPhone sheet 选择结果；按选择先关 sheet、onDismiss 后再导航，避免 sheet 未关闭时推页。
enum FileTreePick {
    case directory(String)
    case file(FileNode)
}

/// v0.8.26：iOS 文件树。左侧箭头只负责展开/收起（44pt 独立按钮）；行主体负责打开：
/// 文件 → 文档；目录 → 该目录画廊；条目（bundle）→ 主文稿，长按可「显示包内容」。
struct FileTreeView: View {
    @EnvironmentObject private var store: LibraryStore
    let projectID: UUID
    @Binding var expandedPaths: Set<String>
    var currentRel: String? = nil
    var refreshKey: String = ""
    let onOpenDirectory: (String) -> Void
    let onOpenFile: (FileNode) -> Void

    @State private var nodes: [FileNode] = []
    @State private var loadError: String?
    @State private var loaded = false

    private struct Row: Identifiable {
        let node: FileNode
        let depth: Int
        var id: String { node.relativePath }
    }

    private var rows: [Row] {
        var result: [Row] = []
        func visit(_ list: [FileNode], _ depth: Int) {
            for node in list {
                result.append(Row(node: node, depth: depth))
                if node.isDirectory,
                   !node.isBundle,
                   expandedPaths.contains(node.relativePath) {
                    visit(node.children ?? [], depth + 1)
                }
            }
        }
        visit(nodes, 0)
        return result
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 1) {
                if let loadError {
                    ContentUnavailableView(
                        "无法读取文件树",
                        systemImage: "folder.badge.questionmark",
                        description: Text(loadError)
                    )
                    .font(.footnote)
                    .padding(.top, 28)
                } else if loaded && nodes.isEmpty {
                    ContentUnavailableView(
                        "空项目",
                        systemImage: "folder",
                        description: Text("这个项目还没有文件。")
                    )
                    .padding(.top, 28)
                } else {
                    ForEach(rows) { row in
                        FileTreeRowView(
                            node: row.node,
                            depth: row.depth,
                            isExpanded: expandedPaths.contains(row.node.relativePath),
                            isCurrent: currentRel == row.node.relativePath,
                            onToggle: { toggle(row.node) },
                            onOpen: { open(row.node) }
                        )
                        .contextMenu {
                            if row.node.isBundle {
                                Button {
                                    onOpenDirectory(row.node.relativePath)
                                } label: {
                                    Label("显示包内容", systemImage: "folder")
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 6)
        }
        .task(id: "\(projectID.uuidString)|\(refreshKey)") { reload() }
        .onAppear { revealCurrent() }
        .onChange(of: currentRel) { _, _ in revealCurrent() }
    }

    private func reload() {
        guard let project = store.project(id: projectID) else {
            nodes = []
            loadError = "项目不存在"
            loaded = true
            return
        }
        do {
            nodes = sorted(try store.repository.scan(project: project))
            loadError = nil
        } catch {
            nodes = []
            loadError = error.localizedDescription
        }
        loaded = true
    }

    private func sorted(_ items: [FileNode]) -> [FileNode] {
        items.map { node in
            guard node.isDirectory else { return node }
            var copy = node
            copy.children = sorted(node.children ?? [])
            return copy
        }
        .sorted { lhs, rhs in
            if lhs.isDirectory != rhs.isDirectory { return lhs.isDirectory }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
    }

    private func toggle(_ node: FileNode) {
        guard node.isDirectory, !node.isBundle, let children = node.children, !children.isEmpty else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        withAnimation(.snappy(duration: 0.22)) {
            if expandedPaths.contains(node.relativePath) {
                expandedPaths.remove(node.relativePath)
            } else {
                expandedPaths.insert(node.relativePath)
            }
        }
    }

    private func open(_ node: FileNode) {
        guard node.isDirectory else {
            onOpenFile(node)
            return
        }
        if node.isBundle, let main = node.mainMarkdown {
            onOpenFile(main)
        } else {
            onOpenDirectory(node.relativePath)
        }
    }

    /// 从面包屑/搜索进入深处时，自动展开其祖目录（只增不减，不覆盖用户已有展开）。
    private func revealCurrent() {
        guard let currentRel, currentRel.contains("/") else { return }
        let parts = currentRel.split(separator: "/").map(String.init)
        guard parts.count > 1 else { return }
        var ancestors: Set<String> = []
        for index in 1..<parts.count {
            ancestors.insert(parts.prefix(index).joined(separator: "/"))
        }
        let added = ancestors.subtracting(expandedPaths)
        guard !added.isEmpty else { return }
        withAnimation(.snappy(duration: 0.22)) { expandedPaths.formUnion(added) }
    }
}

private struct FileTreeRowView: View {
    let node: FileNode
    let depth: Int
    let isExpanded: Bool
    let isCurrent: Bool
    let onToggle: () -> Void
    let onOpen: () -> Void

    private var canExpand: Bool {
        node.isDirectory && !node.isBundle && !(node.children ?? []).isEmpty
    }

    private var iconName: String {
        if node.isBundle {
            switch node.bundleKind {
            case "literature": return "book"
            case "note": return "note.text"
            default: return "folder"
            }
        }
        return node.symbol
    }

    private var openLabel: String {
        if !node.isDirectory { return "打开 \(node.name) 文件" }
        if node.isBundle { return "打开 \(node.name) 主文稿" }
        return "打开 \(node.name) 目录"
    }

    var body: some View {
        HStack(spacing: 0) {
            if canExpand {
                Button(action: onToggle) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isExpanded ? "收起 \(node.name) 目录" : "展开 \(node.name) 目录")
                .accessibilityValue(isExpanded ? "已展开" : "已收起")
            } else {
                Color.clear.frame(width: 44, height: 44).allowsHitTesting(false)
            }

            Button(action: onOpen) {
                HStack(spacing: 8) {
                    Image(systemName: iconName)
                        .font(.system(size: 15))
                        .foregroundStyle(node.isBundle ? RFTheme.accent : Color.secondary)
                        .frame(width: 20)
                    Text(node.name)
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if node.isBundle {
                        Text(node.bundleKind == "literature" ? "文献" : node.bundleKind == "note" ? "笔记" : "条目")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(openLabel)
        }
        .padding(.leading, CGFloat(depth) * 16)
        .background(
            RoundedRectangle(cornerRadius: RFTheme.Radius.md, style: .continuous)
                .fill(isCurrent ? RFTheme.accent.opacity(0.13) : Color.clear)
        )
    }
}

/// v0.8.26：iPhone 文件树 sheet。
struct FileTreeSheetView: View {
    @EnvironmentObject private var store: LibraryStore
    @EnvironmentObject private var expansion: FileTreeExpansionStore
    @Environment(\.dismiss) private var dismiss
    let projectID: UUID
    let currentRel: String?
    let onPick: (FileTreePick) -> Void
    @State private var refreshKey = ""

    var body: some View {
        NavigationStack {
            FileTreeView(
                projectID: projectID,
                expandedPaths: expansion.binding(for: projectID),
                currentRel: currentRel,
                refreshKey: refreshKey,
                onOpenDirectory: { rel in
                    onPick(.directory(rel))
                    dismiss()
                },
                onOpenFile: { file in
                    onPick(.file(file))
                    dismiss()
                }
            )
            .navigationTitle("目录")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        refreshKey = UUID().uuidString
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel("刷新文件树")
                }
            }
        }
    }
}

/// v0.8.26：iPhone 从文件树选择目录后的导航值。不能直接用 String，避免和旧的
/// navigationDestination(for: String.self) 冲突。
struct FileTreeDirectoryRoute: Hashable {
    let rel: String
}
