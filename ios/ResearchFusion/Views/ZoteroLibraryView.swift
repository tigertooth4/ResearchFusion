import SwiftUI

struct ZoteroLibraryView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let onImport: (ZoteroImportResult) -> Void

    @State private var items: [ZoteroItem] = []
    @State private var query = ""
    @State private var isLoading = false
    @State private var importingKey: String?
    @State private var errorMessage: String?

    private var filtered: [ZoteroItem] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return items }
        return items.filter {
            $0.title.lowercased().contains(needle) ||
            $0.creators.lowercased().contains(needle) ||
            $0.year.contains(needle) ||
            $0.key.lowercased().contains(needle)
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if isLoading && items.isEmpty {
                    ProgressView("正在读取 Zotero 文献库…")
                } else if let errorMessage, items.isEmpty {
                    ContentUnavailableView {
                        Label("无法读取 Zotero", systemImage: "books.vertical")
                    } description: {
                        Text(errorMessage)
                    } actions: {
                        Button("重试") { Task { await load() } }
                    }
                    .padding()
                } else if filtered.isEmpty {
                    ContentUnavailableView("没有匹配文献", systemImage: "magnifyingglass")
                } else {
                    List(filtered) { item in
                        Button { Task { await importItem(item) } } label: {
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(item.title).font(.headline).lineLimit(3)
                                    Text([item.creators, item.year].filter { !$0.isEmpty }.joined(separator: " · "))
                                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                    Label(
                                        item.pdfKey == nil ? "仅元数据" : "含 PDF 附件",
                                        systemImage: item.pdfKey == nil ? "doc.text" : "doc.richtext"
                                    )
                                    .font(.caption2).foregroundStyle(item.pdfKey == nil ? .secondary : Color.accentColor)
                                }
                                Spacer()
                                if importingKey == item.key {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: item.pdfKey == nil ? "square.and.arrow.down" : "arrow.down.doc")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(importingKey != nil)
                    }
                    .refreshable { await load() }
                }
            }
            .navigationTitle("从 Zotero 导入")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "标题、作者、年份或 key")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                        .disabled(isLoading || importingKey != nil)
                }
            }
            .task { if items.isEmpty { await load() } }
            .alert("导入未完成", isPresented: Binding(get: { errorMessage != nil && !items.isEmpty }, set: { if !$0 { errorMessage = nil } })) {
                Button("知道了", role: .cancel) { errorMessage = nil }
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private func load() async {
        isLoading = true
        if !items.isEmpty { errorMessage = nil }
        do {
            items = try await CoreService.zoteroItems(configuration: AppSettings.zoteroConfiguration)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func importItem(_ item: ZoteroItem) async {
        importingKey = item.key
        errorMessage = nil
        do {
            let result = try await CoreService.importZotero(
                project: project,
                repository: store.repository,
                configuration: AppSettings.zoteroConfiguration,
                key: item.key
            )
            store.rebuildIndex(for: project)
            onImport(result)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
        importingKey = nil
    }
}
