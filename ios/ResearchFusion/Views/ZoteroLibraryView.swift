import SwiftUI
import UIKit

struct ZoteroLibraryView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    let project: ResearchProject
    let onImport: (ZoteroImportResult) -> Void

    /// v0.6.14：两个来源——在线库（Zotero Web API，有标题/作者等元数据）与
    /// WebDAV 备份（只有附件 zip，适合条目没同步到 zotero.org 或 API Key 不可用的场景）
    private enum Source: String, CaseIterable, Identifiable {
        case api = "在线库"
        case dav = "WebDAV 备份"
        var id: String { rawValue }
    }

    @State private var source: Source = .api
    @State private var items: [ZoteroItem] = []
    @State private var davItems: [ZoteroDavItem] = []
    @State private var davLoaded = false
    @State private var query = ""
    @State private var isLoading = false
    @State private var importingID: String?
    @State private var errorMessage: String?
    /// v0.6.21：「复制连接日志」按钮的已复制反馈
    @State private var logCopied = false

    private var filtered: [ZoteroItem] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return items }
        return items.filter {
            $0.title.lowercased().contains(needle) ||
            $0.creators.lowercased().contains(needle) ||
            $0.year.contains(needle) ||
            $0.key.lowercased().contains(needle) ||
            // v0.6.19：期刊名与 DOI 纳入搜索
            ($0.publicationTitle?.lowercased().contains(needle) ?? false) ||
            ($0.doi?.lowercased().contains(needle) ?? false)
        }
    }

    private var filteredDav: [ZoteroDavItem] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return davItems }
        return davItems.filter {
            $0.key.lowercased().contains(needle)
                || $0.path.lowercased().contains(needle)
                || ($0.pdfName?.lowercased().contains(needle) ?? false)
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("来源", selection: $source) {
                    ForEach(Source.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                Group {
                    switch source {
                    case .api: apiContent
                    case .dav: davContent
                    }
                }
            }
            .navigationTitle("从 Zotero 导入")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: source == .api ? "标题、作者、期刊、DOI 或 key" : "附件 key")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }
                        .disabled(isLoading || importingID != nil)
                }
            }
            .task { if items.isEmpty { await load() } }
            .onChange(of: source) { _, newValue in
                if newValue == .dav && !davLoaded {
                    Task { await load() }
                }
            }
            .alert("导入未完成", isPresented: Binding(get: { errorMessage != nil && hasContent }, set: { if !$0 { errorMessage = nil } })) {
                Button("知道了", role: .cancel) { errorMessage = nil }
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private var hasContent: Bool {
        source == .api ? !items.isEmpty : !davItems.isEmpty
    }

    // MARK: - 在线库（Zotero Web API）

    @ViewBuilder
    private var apiContent: some View {
        if isLoading && items.isEmpty {
            ProgressView("正在读取 Zotero 文献库…")
        } else if let errorMessage, items.isEmpty {
            ContentUnavailableView {
                Label("无法读取 Zotero", systemImage: "books.vertical")
            } description: {
                VStack(spacing: 8) {
                    Text(errorMessage)
                    // v0.6.20：认证类错误给出创建/检查 API Key 的具体指引
                    if errorMessage.contains("403") || errorMessage.contains("API Key 为空") {
                        Text("请前往 zotero.org → Settings → Feeds/API 创建（或检查）一个只读 API Key，填到本应用 设置 → 通用 的 Zotero 区；User ID 留空会自动解析。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } actions: {
                Button("重试") { Task { await load() } }
                // v0.6.21：一键复制连接诊断日志（每次请求的状态/耗时/重试），便于排障
                Button(logCopied ? "已复制 ✓" : "复制连接日志") { copyApiLog() }
                    .disabled(logCopied)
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
                            // v0.6.19：副标题拆两行——作者一行，期刊/会议/书名 · 年份一行
                            if !item.creators.isEmpty {
                                Text(item.creators)
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                            let venue = [item.publicationTitle ?? "", item.year]
                                .filter { !$0.isEmpty }.joined(separator: " · ")
                            if !venue.isEmpty {
                                Text(venue)
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Label(
                                item.pdfKey == nil ? "仅元数据" : "含 PDF 附件",
                                systemImage: item.pdfKey == nil ? "doc.text" : "doc.richtext"
                            )
                            .font(.caption2).foregroundStyle(item.pdfKey == nil ? .secondary : Color.accentColor)
                        }
                        Spacer()
                        if importingID == item.key {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: item.pdfKey == nil ? "square.and.arrow.down" : "arrow.down.doc")
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(importingID != nil)
            }
            .refreshable { await load() }
        }
    }

    // MARK: - WebDAV 备份（仅附件 zip）

    @ViewBuilder
    private var davContent: some View {
        if isLoading && davItems.isEmpty {
            ProgressView("正在读取 WebDAV 上的 Zotero 备份…")
        } else if let errorMessage, davItems.isEmpty {
            ContentUnavailableView {
                Label("无法读取 WebDAV 备份", systemImage: "externaldrive.badge.icloud")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("重试") { Task { await load() } }
            }
            .padding()
        } else if filteredDav.isEmpty {
            ContentUnavailableView("没有匹配附件", systemImage: "magnifyingglass")
        } else {
            List {
                Section {
                    ForEach(filteredDav) { item in
                        Button { Task { await importDavItem(item) } } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "doc.zipper")
                                    .foregroundStyle(Color.accentColor)
                                VStack(alignment: .leading, spacing: 6) {
                                    // v0.6.18：探到 zip 内 PDF 文件名就直接显示「作者 - 年份 - 标题」，
                                    // 探不到才回退等宽字体的附件 key
                                    if item.pdfName != nil {
                                        Text(item.displayTitle).font(.headline).lineLimit(1)
                                    } else {
                                        Text(item.key).font(.headline.monospaced()).lineLimit(1)
                                    }
                                    Text(davSubtitle(item))
                                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                                Spacer()
                                if importingID == item.path {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Image(systemName: "arrow.down.doc")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(importingID != nil)
                    }
                } footer: {
                    Text("标题取自 zip 内 PDF 文件名（Zotero 默认命名：作者 - 年份 - 标题）；只读文件末尾几 KB，不下载整个附件。个别条目仍显示附件密钥，是服务器不支持范围读取。")
                }
            }
            .refreshable { await load() }
        }
    }

    private func davSubtitle(_ item: ZoteroDavItem) -> String {
        let size = ByteCountFormatter.string(fromByteCount: item.size, countStyle: .file)
        // v0.6.18：已显示文件名时副标题带上 key 备查，否则保持 大小 · 日期
        let prefix = item.pdfName != nil ? "\(item.key) · " : ""
        guard item.mtimeMs > 0 else { return "\(prefix)\(size)" }
        let date = Date(timeIntervalSince1970: TimeInterval(item.mtimeMs) / 1000)
        return "\(prefix)\(size) · \(date.formatted(date: .abbreviated, time: .omitted))"
    }

    // MARK: - 加载与导入

    private func load() async {
        isLoading = true
        if hasContent { errorMessage = nil }
        do {
            switch source {
            case .api:
                items = try await CoreService.zoteroItems(configuration: AppSettings.zoteroConfiguration)
            case .dav:
                davItems = try await CoreService.zoteroDavItems(configuration: AppSettings.zoteroConfiguration)
                davLoaded = true
            }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    /// v0.6.21：把错误摘要 + 连接日志尾部（最近约 16KB）复制到剪贴板，便于发回排障
    private func copyApiLog() {
        var text = "错误：\(errorMessage ?? "未知")\n\n连接日志（最近部分）：\n"
        let path = CoreService.zoteroApiLogPath()
        if let data = FileManager.default.contents(atPath: path), !data.isEmpty {
            let tail = data.count > 16 * 1024 ? data.suffix(16 * 1024) : data[...]
            text += String(decoding: tail, as: UTF8.self)
        } else {
            text += "（暂无日志——日志自本次版本起记录，请先点「重试」触发一次连接）"
        }
        UIPasteboard.general.string = text
        logCopied = true
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            logCopied = false
        }
    }

    private func importItem(_ item: ZoteroItem) async {
        importingID = item.key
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
        importingID = nil
    }

    private func importDavItem(_ item: ZoteroDavItem) async {
        importingID = item.path
        errorMessage = nil
        do {
            let result = try await CoreService.importZoteroDav(
                project: project,
                repository: store.repository,
                configuration: AppSettings.zoteroConfiguration,
                path: item.path
            )
            store.rebuildIndex(for: project)
            onImport(result)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
        importingID = nil
    }
}
