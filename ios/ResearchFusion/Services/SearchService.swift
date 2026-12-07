import Foundation
#if canImport(ResearchFusionCore)
import ResearchFusionCore
#endif

/// 优先调用桌面端同一份 Rust search.rs；核心未编译时使用行为相近的原生兜底。
enum SearchService {
    static var backendName: String {
        #if canImport(ResearchFusionCore)
        "Rust 共享核心 · SQLite FTS5"
        #else
        "原生兜底 · 运行 build-rust.sh 后启用 FTS5"
        #endif
    }

    static func search(
        project: ResearchProject,
        repository: ProjectRepository?,
        query: String,
        limit: UInt32 = 50
    ) async throws -> [SearchHit] {
        guard let repository else { return [] }
        let root = try repository.rootURL(for: project).path
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rustSearch(root: root, query: query, limit: limit)
            #else
            return try nativeSearch(root: root, query: query, limit: Int(limit))
            #endif
        }.value
    }

    static func rebuildIndex(project: ResearchProject, repository: ProjectRepository) async throws {
        let root = try repository.rootURL(for: project).path
        try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            guard let pointer = rf_rebuild_index_json(root) else {
                throw LibraryError.searchFailed("Rust 索引核心未返回结果。")
            }
            defer { rf_free_string(pointer) }
            let data = Data(bytes: pointer, count: strlen(pointer))
            let response = try JSONDecoder().decode(RustIndexResponse.self, from: data)
            if let error = response.error { throw LibraryError.searchFailed(error) }
            #endif
        }.value
    }

    #if canImport(ResearchFusionCore)
    private static func rustSearch(root: String, query: String, limit: UInt32) throws -> [SearchHit] {
        guard let pointer = rf_search_json(root, query, limit) else {
            throw LibraryError.searchFailed("Rust 搜索核心未返回结果。")
        }
        defer { rf_free_string(pointer) }
        let data = Data(bytes: pointer, count: strlen(pointer))
        let response = try JSONDecoder().decode(RustSearchResponse.self, from: data)
        if let error = response.error { throw LibraryError.searchFailed(error) }
        return response.hits ?? []
    }
    #endif

    private static func nativeSearch(root: String, query: String, limit: Int) throws -> [SearchHit] {
        guard let enumerator = FileManager.default.enumerator(
            at: URL(fileURLWithPath: root, isDirectory: true),
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsHiddenFiles, .skipsPackageDescendants]
        ) else { return [] }

        let allowed: Set<String> = ["md", "txt", "bib", "tex"]
        var hits: [SearchHit] = []
        for case let url as URL in enumerator {
            try Task.checkCancellation()
            guard allowed.contains(url.pathExtension.lowercased()) else { continue }
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard values.isRegularFile == true, (values.fileSize ?? 0) <= 2 * 1024 * 1024 else { continue }
            guard let content = try? String(contentsOf: url, encoding: .utf8),
                  let range = content.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) else { continue }

            let lower = content.index(range.lowerBound, offsetBy: -40, limitedBy: content.startIndex) ?? content.startIndex
            let upper = content.index(range.upperBound, offsetBy: 120, limitedBy: content.endIndex) ?? content.endIndex
            let prefix = lower > content.startIndex ? "…" : ""
            let suffix = upper < content.endIndex ? "…" : ""
            let excerpt = String(content[lower..<upper]).replacingOccurrences(of: "\n", with: " ")
            let marked = excerpt.replacingOccurrences(
                of: query,
                with: "⟦\(query)⟧",
                options: [.caseInsensitive, .diacriticInsensitive]
            )
            hits.append(SearchHit(
                rel: String(url.path.dropFirst(root.hasSuffix("/") ? root.count : root.count + 1)),
                snippet: "\(prefix)\(marked)\(suffix)"
            ))
            if hits.count >= limit { break }
        }
        return hits
    }
}
