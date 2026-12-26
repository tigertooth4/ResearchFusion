import Foundation
import SwiftUI
import UIKit

@MainActor
final class LibraryStore: ObservableObject {
    @Published private(set) var projects: [ResearchProject] = []
    @Published var selectedProjectID: UUID?
    @Published var query = ""
    @Published private(set) var searchHits: [ProjectSearchHit] = []
    @Published private(set) var isSearching = false
    @Published private(set) var syncInProgress = false
    @Published private(set) var syncProgress: String?
    /// v0.12.39：自动检查发现需要用户决定的文件数（冲突 / 删除未决 / 首次同步）。
    @Published private(set) var pendingSyncNotes: [UUID: String] = [:]
    @Published private(set) var quickNoteProgress: String?
    @Published var errorMessage: String?
    @Published var notice: String?

    let repository: ProjectRepository
    private let defaults: UserDefaults
    private let storageKey = "researchfusion.ios.projects.v1"
    private let recentPagesKey = "researchfusion.ios.recentPages.v1"
    private static let recentPagesLimit = 5
    private var searchTask: Task<Void, Never>?
    private var backgroundTaskID: UIBackgroundTaskIdentifier = .invalid
    private var quickNoteTaskCount = 0
    private var quickNoteBackgroundTaskID: UIBackgroundTaskIdentifier = .invalid
    /// v0.12.39：自动同步/自动快照调度（iOS 前台期间）。
    private var autoSyncTask: Task<Void, Never>?
    private var lastAutoSyncAt: Date?
    /// 编辑器当前没保存的文档，自动拉取时跳过这些文件。
    private var unsavedByProject: [UUID: Set<String>] = [:]

    @Published private(set) var recentPages: [RecentPage] = []

    /// 画廊面包屑「回项目根」跳转目标：非 nil 时，栈中每个 SubdirGalleryView 的
    /// onAppear 发现自身 dirRel 与目标不符就 dismiss，链式返回直到目标目录（v0.8.0）。
    @Published var galleryPopTarget: String?

    /// 画廊目录收藏（v0.8.0，与桌面 ☆ 收藏互通：桌面存同一份目录的收藏，
    /// 这里仅存 iOS 侧(UserDefaults)；桌面侧存 localStorage，两端不互同步，各自独立）。
    private let galleryFavoritesKey = "rf.ios.galleryFavorites"

    func galleryFavorites(projectID: UUID) -> [String] {
        (defaults.dictionary(forKey: galleryFavoritesKey) as? [String: [String]])?[projectID.uuidString] ?? []
    }

    func isGalleryFavorite(projectID: UUID, rel: String) -> Bool {
        galleryFavorites(projectID: projectID).contains(rel)
    }

    func toggleGalleryFavorite(projectID: UUID, rel: String) {
        var all = defaults.dictionary(forKey: galleryFavoritesKey) as? [String: [String]] ?? [:]
        var list = all[projectID.uuidString] ?? []
        if let idx = list.firstIndex(of: rel) {
            list.remove(at: idx)
        } else {
            list.append(rel)
        }
        all[projectID.uuidString] = list
        defaults.set(all, forKey: galleryFavoritesKey)
        objectWillChange.send()
    }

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
            // v0.8.2：启动时迁移 literature 条目为 <slug>-fusion.md（幂等）
            for project in projects {
                if repository.migrateLiteratureFusion(project: project) {
                    // 迁移后把「最近打开」里的 paper.md 指向新的融合稿
                    var touched = false
                    recentPages = recentPages.map { page in
                        guard page.projectID == project.id else { return page }
                        let parts = page.relativePath.split(separator: "/")
                        guard parts.count == 3, parts[0] == "literature", parts[2] == "paper.md" else { return page }
                        var updated = page
                        updated.relativePath = "literature/\(parts[1])/\(parts[1])-fusion.md"
                        updated.title = "\(parts[1])-fusion"
                        touched = true
                        return updated
                    }
                    if touched { saveRecentPages() }
                }
            }
            // v0.8.16：文献根层「平铺导入」的历史文件收进 bundle（仅单组时生效，幂等）
            for project in projects {
                let moved = repository.wrapLooseLiterature(project: project)
                guard !moved.isEmpty else { continue }
                var touched = false
                recentPages = recentPages.map { page in
                    guard page.projectID == project.id, let to = moved[page.relativePath] else { return page }
                    var updated = page
                    updated.relativePath = to
                    touched = true
                    return updated
                }
                if touched { saveRecentPages() }
            }
            // v0.8.16：启动时迁移 notes bundle 命名（yy-MM-dd-短标题；目录与主文件同 stem，幂等）
            for project in projects {
                let moved = repository.normalizeNotes(project: project)
                guard !moved.isEmpty else { continue }
                var touched = false
                recentPages = recentPages.map { page in
                    guard page.projectID == project.id, page.relativePath.hasPrefix("notes/") else { return page }
                    let parts = page.relativePath.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
                    guard parts.count == 3, let newDir = moved["notes/\(parts[1])"] else { return page }
                    let stem = newDir.split(separator: "/").last.map(String.init) ?? ""
                    var updated = page
                    let ext = parts[2].lowercased().hasSuffix(".pdf") ? "pdf" : "md"
                    updated.relativePath = "\(newDir)/\(stem).\(ext)"
                    touched = true
                    return updated
                }
                if touched { saveRecentPages() }
            }
            // v0.13.13：启动时把旧的 `_research/` 迁到隐藏的 `.research/`（幂等）；
            // 失败不阻塞启动，阅读路径读取仍会回退旧路径。
            for project in projects {
                if let root = try? repository.rootURL(for: project) {
                    _ = CoreService.migrateResearchDirectory(rootPath: root.path)
                }
            }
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

    /// 手写速记后台管线：SoMark OXR OCR → LLM 校对 → LLM 结构化。
    /// 笔记先落盘，识别在后台继续，完成后刷新索引并提示。
    func processScannedNote(project: ResearchProject, noteRel: String, pdfRel: String) {
        quickNoteTaskCount += 1
        if quickNoteBackgroundTaskID == .invalid {
            quickNoteBackgroundTaskID = UIApplication.shared.beginBackgroundTask(withName: "ResearchFusion Handwriting OCR") { [weak self] in
                Task { @MainActor in self?.endQuickNoteAssertion() }
            }
        }
        quickNoteProgress = "手写速记：准备 OCR…"
        Task {
            defer { finishQuickNoteTask() }
            do {
                let pdfNode = FileNode(relativePath: pdfRel, name: URL(fileURLWithPath: pdfRel).lastPathComponent, isDirectory: false, children: nil)
                let noteNode = FileNode(relativePath: noteRel, name: URL(fileURLWithPath: noteRel).lastPathComponent, isDirectory: false, children: nil)
                let mdRel: String
                var markdown: String
                if !AppSettings.paddleURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   !AppSettings.paddleAPIKey.isEmpty {
                    quickNoteProgress = "手写速记：PaddleOCR 识别中…"
                    let ocr = try await CoreService.paddleOCR(
                        project: project,
                        repository: repository,
                        pdfRel: pdfRel,
                        url: AppSettings.paddleURL,
                        token: AppSettings.paddleAPIKey
                    )
                    let existing = (try? repository.readText(project: project, file: noteNode)) ?? ""
                    markdown = mergeOCRMarkdown(existing: existing, ocr: ocr.md, engine: "paddleocr")
                    try repository.writeText(project: project, file: noteNode, content: markdown)
                    mdRel = noteRel
                } else {
                    quickNoteProgress = "手写速记：SoMark OXR 识别中（未配置 PaddleOCR）…"
                    let converted = try await CoreService.convertPDF(
                        project: project,
                        file: pdfNode,
                        repository: repository,
                        configuration: AppSettings.oxrConfiguration
                    )
                    mdRel = converted.mdPath
                    let ocrNode = FileNode(relativePath: mdRel, name: URL(fileURLWithPath: mdRel).lastPathComponent, isDirectory: false, children: nil)
                    markdown = (try? repository.readText(project: project, file: ocrNode)) ?? ""
                }
                let mdNode = FileNode(relativePath: mdRel, name: URL(fileURLWithPath: mdRel).lastPathComponent, isDirectory: false, children: nil)
                var extra = ""
                let llm = AppSettings.llmConfiguration
                if llm.isConfigured {
                    quickNoteProgress = "手写速记：AI 校对中…"
                    if let corrected = try? await CoreService.proofreadNote(
                        project: project,
                        repository: repository,
                        pdfRel: pdfRel,
                        ocrMd: markdown,
                        configuration: llm
                    ) {
                        try? repository.writeText(project: project, file: mdNode, content: corrected)
                        markdown = corrected
                    }
                    quickNoteProgress = "手写速记：AI 结构化中…"
                    if let summary = try? await CoreService.structureNote(
                        project: project,
                        repository: repository,
                        mdRel: mdRel,
                        configuration: llm
                    ) {
                        extra = "；\(summary)"
                    }
                }
                // v0.6.0：目录按「YY-MM-DD-短标题」改名（短标题 LLM 概括，失败回退正文 # 标题）
                var finalRel = mdRel
                quickNoteProgress = "手写速记：生成短标题…"
                let shortTitle = llm.isConfigured
                    ? await CoreService.noteShortTitle(project: project, repository: repository, mdRel: mdRel, configuration: llm)
                    : nil
                if let renamed = try? await CoreService.renameNoteDated(
                    project: project,
                    repository: repository,
                    mdRel: mdRel,
                    shortTitle: shortTitle
                ) {
                    finalRel = renamed
                    extra += "；已按日期-短标题改名"
                }
                // v0.8.16：OCR/AI 结构化可能产生新文件名——按 bundle 规范再对齐一次，并回读主 md 路径
                _ = repository.normalizeNotes(project: project)
                if finalRel.hasPrefix("notes/") {
                    let parts = finalRel.split(separator: "/")
                    if parts.count >= 3 {
                        finalRel = "notes/\(parts[1])/\(parts[1]).md"
                    }
                }
                rebuildIndex(for: project)
                notice = "手写速记已生成 Markdown：\(finalRel)\(extra)"
            } catch {
                notice = "手写速记识别失败：\(error.localizedDescription)（原始笔记已保存：\(noteRel)）"
            }
        }
    }

    private func mergeOCRMarkdown(existing: String, ocr: String, engine: String) -> String {
        let pattern = "^---\\s*\\n[\\s\\S]*?\\n---\\s*\\n"
        if let range = existing.range(of: pattern, options: .regularExpression) {
            let frontmatter = String(existing[range])
                .replacingOccurrences(of: "ocr: 待识别", with: "ocr: \(engine)")
            return frontmatter + "\n" + ocr.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
        }
        return ocr
    }

    private func finishQuickNoteTask() {
        quickNoteTaskCount = max(0, quickNoteTaskCount - 1)
        if quickNoteTaskCount == 0 {
            quickNoteProgress = nil
            endQuickNoteAssertion()
        }
    }

    private func endQuickNoteAssertion() {
        guard quickNoteBackgroundTaskID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(quickNoteBackgroundTaskID)
        quickNoteBackgroundTaskID = .invalid
    }

    /// 从项目根同步图标与最爱；封面文件由项目页按 .cover.jpg 直接读取。
    /// 旧元数据没有 favorite 字段时保留本机状态，避免升级后清空已有最爱。
    func refreshProjectAppearances() {
        var changed = false
        for index in projects.indices {
            guard let metadata = repository.readMetadata(project: projects[index]) else { continue }
            if metadata.icon != projects[index].icon {
                projects[index].icon = metadata.icon
                changed = true
            }
            if let favorite = metadata.favorite, favorite != projects[index].isFavorite {
                projects[index].isFavorite = favorite
                changed = true
            }
        }
        if changed { save() }
    }

    func setProjectIcon(_ project: ResearchProject, icon: String?) {
        guard let index = projects.firstIndex(of: project) else { return }
        do {
            try repository.writeIcon(project: project, icon: icon)
            projects[index].icon = icon
            save()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func toggleFavorite(_ project: ResearchProject) {
        guard let index = projects.firstIndex(of: project) else { return }
        let favorite = !projects[index].isFavorite
        do {
            try repository.writeFavorite(project: project, favorite: favorite)
            projects[index].isFavorite = favorite
            save()
        } catch {
            errorMessage = "最爱状态未能写入项目元数据：\(error.localizedDescription)"
        }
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

    /// 开始一次应用级 WebDAV 同步。视图关闭后任务仍继续，前台由 syncProgress 展示。
    /// 使用 UIKit 的后台任务断言争取退出前台后的完成时间；系统到期时会主动结束断言。
    @discardableResult
    func beginBackgroundSync(_ title: String) -> Bool {
        guard !syncInProgress else { return false }
        syncInProgress = true
        syncProgress = title
        endBackgroundAssertion()
        backgroundTaskID = UIApplication.shared.beginBackgroundTask(withName: "ResearchFusion WebDAV Sync") { [weak self] in
            Task { @MainActor in self?.endBackgroundAssertion() }
        }
        return true
    }

    func updateSyncProgress(_ title: String) {
        if syncInProgress { syncProgress = title }
    }

    func endBackgroundSync() {
        guard syncInProgress else { return }
        syncInProgress = false
        syncProgress = nil
        endBackgroundAssertion()
    }

    private func endBackgroundAssertion() {
        guard backgroundTaskID != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTaskID)
        backgroundTaskID = .invalid
    }

    /// 远端 `ResearchFusion/` 下的项目目录名，用于发现尚未下载到本机的项目。
    func remoteProjectNames() async throws -> [String] {
        try await CoreService.remoteProjects(configuration: AppSettings.webdavConfiguration)
    }

    /// 把远端独有项目创建到本机，并以远端为权威端下载全部内容。
    /// 失败时删除刚创建的空项目，避免留下半成品。
    func importRemoteProject(named remoteName: String) async throws -> (ResearchProject, String) {
        let project = try repository.createProjectForRemoteImport(name: remoteName)
        do {
            let report = try await CoreService.executeMirror(
                project: project,
                repository: repository,
                configuration: AppSettings.webdavConfiguration,
                mode: .mirrorRemote
            )
            projects.append(project)
            selectedProjectID = project.id
            refreshProjectAppearances()
            save()
            rebuildIndex(for: project)
            return (project, report.summary)
        } catch {
            try? repository.deleteProject(project)
            throw error
        }
    }

    /// 库级同步：先发现并下载远端独有项目，再同步本机已有项目。
    /// “以本地为准”不自动下载，避免用空项目覆盖远端权威数据。
    func performLibrarySync(mode: LibrarySyncMode) async -> [ProjectSyncLine] {
        var lines: [ProjectSyncLine] = []
        if mode != .mirrorLocal {
            updateSyncProgress("正在发现远端项目…")
            do {
                let remoteNames = try await CoreService.remoteProjects(configuration: AppSettings.webdavConfiguration)
                let localNames = Set(projects.map(\.name))
                for remoteName in remoteNames where !localNames.contains(remoteName) {
                    updateSyncProgress("正在下载远端项目 \(remoteName)…")
                    do {
                        let (project, summary) = try await importRemoteProject(named: remoteName)
                        lines.append(ProjectSyncLine(
                            projectID: project.id,
                            text: "已下载远端项目「\(project.name)」：\(summary)"
                        ))
                    } catch {
                        lines.append(ProjectSyncLine(
                            projectID: UUID(),
                            text: "下载远端项目「\(remoteName)」失败：\(error.localizedDescription)"
                        ))
                    }
                }
            } catch {
                lines.append(ProjectSyncLine(
                    projectID: UUID(),
                    text: "读取远端项目列表失败：\(error.localizedDescription)"
                ))
            }
        }
        for project in projects {
            updateSyncProgress("正在同步 \(project.name)…")
            let text: String
            do {
                if mode == .merge {
                    let report = try await CoreService.synchronize(
                        project: project,
                        repository: repository,
                        configuration: AppSettings.webdavConfiguration
                    )
                    text = report.summary
                } else if let mirror = mode.mirrorMode {
                    let preview = try await CoreService.previewMirror(
                        project: project,
                        repository: repository,
                        configuration: AppSettings.webdavConfiguration,
                        mode: mirror
                    )
                    if preview.changeCount == 0 {
                        text = "已一致"
                    } else {
                        let report = try await CoreService.executeMirror(
                            project: project,
                            repository: repository,
                            configuration: AppSettings.webdavConfiguration,
                            mode: mirror
                        )
                        text = report.summary
                    }
                } else {
                    text = "未知同步模式"
                }
            } catch {
                text = error.localizedDescription
            }
            lines.append(ProjectSyncLine(projectID: project.id, text: text))
            rebuildIndex(for: project)
        }
        // 同步可能带回桌面端修改的 .project-icon.json，首页立即采用其中的图标与最爱。
        refreshProjectAppearances()
        return lines
    }

    // MARK: - v0.12.39 无感同步：自动快照 + 只自动执行无歧义方向

    private enum AutoSyncScope { case all, current }

    private var webdavConfigured: Bool {
        !AppSettings.webdavURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !AppSettings.webdavUser.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !AppSettings.webdavPassword.isEmpty
    }

    /// 文档页把有未保存改动的相对路径报给 store，自动拉取时跳过这些文件。
    func setUnsavedFile(projectID: UUID, relativePath: String, unsaved: Bool) {
        var paths = unsavedByProject[projectID] ?? []
        if unsaved { paths.insert(relativePath) } else { paths.remove(relativePath) }
        if paths.isEmpty {
            unsavedByProject.removeValue(forKey: projectID)
        } else {
            unsavedByProject[projectID] = paths
        }
    }

    /// 首页/应用前台由 App 调一次；启动时全库查一轮，之后每 10 分钟只查当前项目。
    /// 快照不依赖 WebDAV：即使未配置 WebDAV，也每轮给当前项目做一次 git 快照。
    func startAutoSyncScheduler() {
        guard autoSyncTask == nil else { return }
        autoSyncTask = Task { [weak self] in
            guard let self else { return }
            await self.runAutoSyncTick(scope: .all)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(600))
                guard !Task.isCancelled else { return }
                await self.runAutoSyncTick(scope: .current)
            }
        }
    }

    /// 回前台/网络恢复后：距上次自动检查不足 2 分钟不重复扫。
    func autoSyncBecameActive() {
        if let last = lastAutoSyncAt, Date().timeIntervalSince(last) < 120 { return }
        Task { [weak self] in await self?.runAutoSyncTick(scope: .current) }
    }

    /// 手动给当前项目打点（同步中心「立即打点」和自动快照共用同一把单飞锁）。
    func snapshotCurrentProject() async {
        guard let project = selectedProjectID.flatMap(project(id:)) ?? projects.first else { return }
        guard beginBackgroundSync("正在给「\(project.name)」打点…") else { return }
        defer { endBackgroundSync() }
        do {
            _ = try await CoreService.gitSnapshot(
                project: project, repository: repository
            )
            notice = "已检查 git 快照：\(project.name)（有改动才提交）"
        } catch {
            errorMessage = "git 打点失败：\(error.localizedDescription)"
        }
    }

    private func runAutoSyncTick(scope: AutoSyncScope) async {
        guard !syncInProgress else { return }
        let ordered: [ResearchProject]
        switch scope {
        case .all:
            ordered = projects.sorted { a, b in
                (a.id == selectedProjectID ? 1 : 0) > (b.id == selectedProjectID ? 1 : 0)
            }
        case .current:
            if let p = selectedProjectID.flatMap(project(id:)) {
                ordered = [p]
            } else if let p = projects.first {
                ordered = [p]
            } else {
                ordered = []
            }
        }
        guard !ordered.isEmpty else { return }
        guard beginBackgroundSync("自动同步：准备…") else { return }
        lastAutoSyncAt = Date()
        defer { endBackgroundSync() }
        let autoWebDAV = AppSettings.autoSyncEnabled && webdavConfigured
        var messages: [String] = []
        for project in ordered {
            // 先打点：既保留本地改动，也保证之后 apply 覆盖本地时工作区是干净的。
            updateSyncProgress("自动同步：正在为「\(project.name)」打点…")
            do {
                _ = try await CoreService.gitSnapshot(project: project, repository: repository)
            } catch {
                messages.append("「\(project.name)」git 快照失败，已跳过本轮 WebDAV：\(error.localizedDescription)")
                continue
            }
            guard autoWebDAV else { continue }
            do {
                updateSyncProgress("自动同步：检查「\(project.name)」…")
                let check = try await CoreService.syncCheck(
                    project: project,
                    repository: repository,
                    configuration: AppSettings.webdavConfiguration
                )
                if check.pendingCount > 0 {
                    pendingSyncNotes[project.id] = check.pendingText
                } else {
                    pendingSyncNotes.removeValue(forKey: project.id)
                }
                guard check.canAutoApply else { continue }
                updateSyncProgress("自动同步：同步「\(project.name)」…")
                let holds = Array(unsavedByProject[project.id] ?? [])
                let report = try await CoreService.syncApply(
                    project: project,
                    repository: repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: "auto",
                    holdPaths: holds
                )
                let skipped = report.skippedConflicts + report.skippedMissing
                    + report.skippedChanged + report.skippedDirty
                if !skipped.isEmpty {
                    pendingSyncNotes[project.id] = "待处理 \(skipped.count) 个文件：\(skipped.prefix(3).joined(separator: "、"))"
                }
                if !report.pushed.isEmpty || !report.pulled.isEmpty {
                    rebuildIndex(for: project)
                    refreshProjectAppearances()
                    messages.append("自动同步「\(project.name)」：\(report.summary)")
                    try? await CoreService.gitSnapshot(
                        project: project,
                        repository: repository,
                        message: "同步快照：推送 \(report.pushed.count) 个 · 拉取 \(report.pulled.count) 个"
                    )
                }
                if !report.errors.isEmpty {
                    messages.append("「\(project.name)」部分文件同步失败：\(report.errors.prefix(2).joined(separator: "；"))")
                }
            } catch {
                messages.append("自动同步「\(project.name)」失败：\(error.localizedDescription)")
            }
        }
        if let text = messages.last {
            notice = text
        }
    }

    /// 重建全部项目的搜索索引（v0.5.2：首页右上角菜单入口）。
    /// 重建全部项目的搜索索引（v0.5.2：首页右上角菜单入口）。
    func rebuildAllIndexes(showNotice: Bool = false) {
        let repository = self.repository
        let projects = self.projects
        Task { [weak self] in
            for project in projects {
                try? await SearchService.rebuildIndex(project: project, repository: repository)
            }
            if showNotice { self?.notice = "已重建 \(projects.count) 个项目的搜索索引" }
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
            recentPages = Array(try JSONDecoder().decode([RecentPage].self, from: data).prefix(Self.recentPagesLimit))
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
