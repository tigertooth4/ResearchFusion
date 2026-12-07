import Foundation
import SwiftUI

@MainActor
final class LibraryStore: ObservableObject {
    @Published private(set) var projects: [ResearchProject] = []
    @Published var selectedProjectID: UUID?
    @Published var query = ""
    @Published private(set) var searchHits: [ProjectSearchHit] = []
    @Published private(set) var isSearching = false
    @Published var errorMessage: String?
    @Published var notice: String?

    let repository: ProjectRepository
    private let defaults: UserDefaults
    private let storageKey = "researchfusion.ios.projects.v1"
    private let recentPagesKey = "researchfusion.ios.recentPages.v1"
    private static let recentPagesLimit = 12
    private var searchTask: Task<Void, Never>?

    @Published private(set) var recentPages: [RecentPage] = []

    var recentProjects: [ResearchProject] {
        projects.sorted { $0.lastOpenedAt > $1.lastOpenedAt }.prefix(3).map { $0 }
    }

    var favoriteProjects: [ResearchProject] {
        projects.filter(\.isFavorite).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var sortedProjects: [ResearchProject] {
        projects.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    var searchBackendName: String { SearchService.backendName }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        do {
            repository = try ProjectRepository()
            load()
            loadRecentPages()
            removeMissingProjects()
        } catch {
            fatalError("无法建立 ResearchFusion 文档库：\(error.localizedDescription)")
        }
    }

    func project(id: UUID?) -> ResearchProject? {
        projects.first { $0.id == id }
    }

    func createProject(name: String, type: ProjectType, description: String) {
        perform {
            let project = try repository.createProject(name: name, type: type, description: description)
            projects.append(project)
            selectedProjectID = project.id
            save()
            notice = "已创建项目「\(project.name)」"
        }
    }

    func importProject(from url: URL) {
        perform {
            let project = try repository.importProject(from: url)
            projects.removeAll { $0.relativePath == project.relativePath }
            projects.append(project)
            selectedProjectID = project.id
            save()
            notice = "已导入项目「\(project.name)」"
        }
    }

    func toggleFavorite(_ project: ResearchProject) {
        guard let index = projects.firstIndex(of: project) else { return }
        projects[index].isFavorite.toggle()
        save()
    }

    func renameProject(_ project: ResearchProject, to name: String) {
        perform {
            let renamed = try repository.renameProject(project, to: name)
            guard let index = projects.firstIndex(of: project) else { return }
            projects[index] = renamed
            save()
            notice = "项目已重命名"
        }
    }

    func deleteProject(_ project: ResearchProject) {
        perform {
            try repository.deleteProject(project)
            projects.removeAll { $0.id == project.id }
            if selectedProjectID == project.id { selectedProjectID = nil }
            save()
            notice = "项目及其本地文件已删除"
        }
    }

    func recordOpen(_ project: ResearchProject) {
        guard let index = projects.firstIndex(of: project) else { return }
        projects[index].lastOpenedAt = .now
        selectedProjectID = project.id
        save()
    }

    /// 打开具体页面时记录「最近」条目，供首页一键直达。
    func recordPageOpen(project: ResearchProject, file: FileNode) {
        let entry = RecentPage(
            projectID: project.id,
            projectName: project.name,
            relativePath: file.relativePath,
            title: file.name,
            openedAt: .now
        )
        recentPages.removeAll { $0.id == entry.id }
        recentPages.insert(entry, at: 0)
        if recentPages.count > Self.recentPagesLimit {
            recentPages = Array(recentPages.prefix(Self.recentPagesLimit))
        }
        saveRecentPages()
        recordOpen(project)
    }

    /// 解析最近页面条目；项目被删或文件已不存在时自动剔除。
    func resolvedRecentPages() -> [(project: ResearchProject, file: FileNode)] {
        recentPages.compactMap { entry in
            guard let project = projects.first(where: { $0.id == entry.projectID }),
                  let url = try? repository.fileURL(project: project, file: FileNode(
                    relativePath: entry.relativePath,
                    name: entry.title,
                    isDirectory: false,
                    children: nil
                  )),
                  FileManager.default.fileExists(atPath: url.path) else { return nil }
            return (project, FileNode(relativePath: entry.relativePath, name: entry.title, isDirectory: false, children: nil))
        }
    }

    func createMarkdown(project: ResearchProject, name: String, directory: String = "notes") -> FileNode? {
        do {
            let node = try repository.createMarkdown(project: project, name: name, directory: directory)
            recordOpen(project)
            return node
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func delete(project: ResearchProject, file: FileNode) {
        perform { try repository.delete(project: project, file: file) }
    }

    func rebuildIndex(for project: ResearchProject, showNotice: Bool = false) {
        let repository = self.repository
        Task { [weak self] in
            do {
                try await SearchService.rebuildIndex(project: project, repository: repository)
                if showNotice { self?.notice = "搜索索引已重建" }
            } catch {
                self?.errorMessage = error.localizedDescription
            }
        }
    }

    func searchDebounced() {
        searchTask?.cancel()
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            searchHits = []
            isSearching = false
            return
        }
        isSearching = true
        let candidates = selectedProjectID.flatMap(project(id:)).map { [$0] } ?? projects
        searchTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(280))
            guard !Task.isCancelled else { return }
            var collected: [ProjectSearchHit] = []
            for project in candidates {
                do {
                    let hits = try await SearchService.search(project: project, repository: self?.repository, query: text)
                    collected.append(contentsOf: hits.map { ProjectSearchHit(project: project, hit: $0) })
                } catch is CancellationError {
                    return
                } catch {
                    await MainActor.run { self?.errorMessage = error.localizedDescription }
                }
            }
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self?.searchHits = collected
                self?.isSearching = false
            }
        }
    }

    func clearSearch() {
        searchTask?.cancel()
        query = ""
        searchHits = []
        isSearching = false
    }

    private func load() {
        guard let data = defaults.data(forKey: storageKey) else { return }
        do {
            projects = try JSONDecoder().decode([ResearchProject].self, from: data)
        } catch {
            // 旧元数据损坏时保留磁盘项目，仅清空索引，不删除任何用户文件。
            projects = []
            errorMessage = "项目列表读取失败；磁盘文件未改动，可重新导入项目。"
        }
    }

    private func save() {
        do {
            defaults.set(try JSONEncoder().encode(projects), forKey: storageKey)
        } catch {
            errorMessage = "项目列表保存失败：\(error.localizedDescription)"
        }
    }

    private func loadRecentPages() {
        guard let data = defaults.data(forKey: recentPagesKey) else { return }
        do {
            recentPages = try JSONDecoder().decode([RecentPage].self, from: data)
        } catch {
            recentPages = []
        }
    }

    private func saveRecentPages() {
        do {
            defaults.set(try JSONEncoder().encode(recentPages), forKey: recentPagesKey)
        } catch {
            errorMessage = "最近记录保存失败：\(error.localizedDescription)"
        }
    }

    private func removeMissingProjects() {
        let existing = projects.filter { (try? repository.rootURL(for: $0)) != nil }
        if existing.count != projects.count {
            projects = existing
            save()
        }
        let kept = Set(existing.map(\.id))
        let filtered = recentPages.filter { kept.contains($0.projectID) }
        if filtered.count != recentPages.count {
            recentPages = filtered
            saveRecentPages()
        }
    }

    private func perform(_ operation: () throws -> Void) {
        do {
            try operation()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
