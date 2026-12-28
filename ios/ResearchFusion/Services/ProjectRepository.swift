import Foundation
import UIKit
import UniformTypeIdentifiers

/// 唯一负责磁盘读写；界面层不直接拼沙箱路径。
struct ProjectRepository {
    static let projectDirectories = ["literature", "notes", "ai-chats", "ideas", "computation", "writing"]
    static let textExtensions: Set<String> = ["md", "txt", "bib", "tex", "json", "yaml", "yml", "log"]

    private let fileManager: FileManager
    let libraryRoot: URL

    init(fileManager: FileManager = .default) throws {
        self.fileManager = fileManager
        let documents = try fileManager.url(
            for: .documentDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        libraryRoot = documents.appendingPathComponent("ResearchFusion/Projects", isDirectory: true)
        try fileManager.createDirectory(at: libraryRoot, withIntermediateDirectories: true)
    }

    func rootURL(for project: ResearchProject) throws -> URL {
        let url = libraryRoot.appendingPathComponent(project.relativePath, isDirectory: true).standardizedFileURL
        guard isDescendant(url, of: libraryRoot), fileManager.fileExists(atPath: url.path) else {
            throw LibraryError.projectMissing
        }
        return url
    }

    func createProject(name: String, type: ProjectType, description: String) throws -> ResearchProject {
        let name = try validatedName(name)
        let root = libraryRoot.appendingPathComponent(name, isDirectory: true)
        guard !fileManager.fileExists(atPath: root.path) else { throw LibraryError.duplicateProject }

        try fileManager.createDirectory(at: root, withIntermediateDirectories: false)
        for directory in Self.projectDirectories {
            try fileManager.createDirectory(
                at: root.appendingPathComponent(directory, isDirectory: true),
                withIntermediateDirectories: false
            )
        }
        let gitignore = """
        # ResearchFusion 派生数据与编译产物
        .researchfusion/
        .research-hub/
        !.research-hub/skills/
        **/build/
        .DS_Store
        node_modules/
        .log

        """
        try gitignore.write(to: root.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)

        let today = ISO8601DateFormatter().string(from: .now).prefix(10)
        let body = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let projectMarkdown = """
        ---
        type: "\(type.rawValue)"
        created: \(today)
        updated: \(today)
        tags: []
        ---

        # \(name)

        ## 目标与要解决的问题

        \(body.isEmpty ? "（在这里叙述这个项目要解决的问题和目标……）" : body)

        ## 常用参考文献

        <!-- 每行一条：@短标签（姓 年份 标题缩写）→ Zotero 条目 -->

        """
        try projectMarkdown.write(to: root.appendingPathComponent("project.md"), atomically: true, encoding: .utf8)

        return ResearchProject(name: name, type: type, relativePath: name)
    }

    /// 为下载远端项目准备一个空的本地项目目录；不预建 project.md，
    /// 让远端权威内容原样落地，避免本地占位文件在镜像下载时被当成多余文件。
    func createProjectForRemoteImport(name rawName: String) throws -> ResearchProject {
        let name = try validatedName(rawName)
        let destination = try uniqueDestination(for: name)
        try fileManager.createDirectory(at: destination, withIntermediateDirectories: false)
        for directory in Self.projectDirectories {
            try fileManager.createDirectory(
                at: destination.appendingPathComponent(directory, isDirectory: true),
                withIntermediateDirectories: false
            )
        }
        let localName = destination.lastPathComponent
        return ResearchProject(name: localName, type: .research, relativePath: localName)
    }

    /// 从「文件」App 导入时复制进应用文档库，避免安全作用域书签在重启后失效。
    func importProject(from sourceURL: URL) throws -> ResearchProject {
        let accessing = sourceURL.startAccessingSecurityScopedResource()
        defer { if accessing { sourceURL.stopAccessingSecurityScopedResource() } }

        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: sourceURL.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw LibraryError.projectMissing
        }
        let name = try validatedName(sourceURL.lastPathComponent)
        let destination = try uniqueDestination(for: name)
        try fileManager.copyItem(at: sourceURL, to: destination)
        for directory in Self.projectDirectories {
            try fileManager.createDirectory(
                at: destination.appendingPathComponent(directory, isDirectory: true),
                withIntermediateDirectories: true
            )
        }
        return ResearchProject(
            name: destination.lastPathComponent,
            type: .research,
            relativePath: destination.lastPathComponent
        )
    }

    func renameProject(_ project: ResearchProject, to newName: String) throws -> ResearchProject {
        let newName = try validatedName(newName)
        if newName == project.name { return project }
        let oldURL = try rootURL(for: project)
        let newURL = libraryRoot.appendingPathComponent(newName, isDirectory: true)
        guard !fileManager.fileExists(atPath: newURL.path) else { throw LibraryError.duplicateProject }
        try fileManager.moveItem(at: oldURL, to: newURL)
        var renamed = project
        renamed.name = newName
        renamed.relativePath = newName
        return renamed
    }

    func deleteProject(_ project: ResearchProject) throws {
        try fileManager.removeItem(at: rootURL(for: project))
    }

    static let coverName = ".cover.jpg"
    /// v0.11.64 之前的可见封面名：读到时迁移为 .cover.jpg（此后不再出现在文件列表）
    static let legacyCoverName = "cover.jpg"
    static let iconFileName = ".project-icon.json"

    func coverURL(project: ResearchProject) throws -> URL {
        let root = try rootURL(for: project)
        let current = root.appendingPathComponent(Self.coverName)
        if fileManager.fileExists(atPath: current.path) { return current }
        let legacy = root.appendingPathComponent(Self.legacyCoverName)
        if fileManager.fileExists(atPath: legacy.path) {
            try? fileManager.moveItem(at: legacy, to: current)
        }
        return current
    }

    func coverImage(project: ResearchProject) -> UIImage? {
        guard let url = try? coverURL(project: project) else { return nil }
        return UIImage(contentsOfFile: url.path)
    }

    func projectImages(project: ResearchProject) throws -> [FileNode] {
        let allowed: Set<String> = ["png", "jpg", "jpeg"]
        let hidden: Set<String> = [Self.coverName, Self.legacyCoverName]
        return try scan(project: project)
            .flatMap { flatten($0) }
            .filter { !$0.isDirectory && allowed.contains($0.name.pathExtension.lowercased()) && !hidden.contains($0.relativePath) }
            .sorted {
                let left = $0.relativePath.hasPrefix("notes/") ? 0 : 1
                let right = $1.relativePath.hasPrefix("notes/") ? 0 : 1
                return left != right ? left < right : $0.relativePath.localizedStandardCompare($1.relativePath) == .orderedAscending
            }
    }

    struct ProjectMetadata {
        let icon: String?
        let favorite: Bool?
    }

    /// 桌面与 iOS 共用项目根 `.project-icon.json`；favorite 是后来增加的可选字段。
    func readMetadata(project: ResearchProject) -> ProjectMetadata? {
        guard let root = try? rootURL(for: project) else { return nil }
        let url = root.appendingPathComponent(Self.iconFileName)
        guard let data = try? Data(contentsOf: url),
              let value = try? JSONDecoder().decode(ProjectMetadataPayload.self, from: data) else { return nil }
        return ProjectMetadata(icon: value.icon, favorite: value.favorite)
    }

    func readIcon(project: ResearchProject) -> String? {
        readMetadata(project: project)?.icon
    }

    func writeIcon(project: ResearchProject, icon: String?) throws {
        let root = try rootURL(for: project)
        let current = readMetadata(project: project)
        let payload = ProjectMetadataPayload(icon: icon, favorite: current?.favorite ?? project.isFavorite)
        let data = try JSONEncoder().encode(payload)
        try data.write(to: root.appendingPathComponent(Self.iconFileName), options: .atomic)
    }

    func writeFavorite(project: ResearchProject, favorite: Bool) throws {
        let root = try rootURL(for: project)
        let current = readMetadata(project: project)
        let payload = ProjectMetadataPayload(icon: current?.icon ?? project.icon, favorite: favorite)
        let data = try JSONEncoder().encode(payload)
        try data.write(to: root.appendingPathComponent(Self.iconFileName), options: .atomic)
    }

    private struct ProjectMetadataPayload: Codable {
        let icon: String?
        let favorite: Bool?
    }

    func scan(project: ResearchProject) throws -> [FileNode] {
        let root = try rootURL(for: project)
        let hidden: Set<String> = [Self.coverName, Self.legacyCoverName]
        return try scanDirectory(root: root, directory: root, prefix: "", depth: 0)
            .filter { !hidden.contains($0.relativePath) }
    }

    func createMarkdown(project: ResearchProject, name: String, directory: String) throws -> FileNode {
        let root = try rootURL(for: project)
        let cleanName = try validatedName(name)
        let filename = cleanName.lowercased().hasSuffix(".md") ? cleanName : "\(cleanName).md"
        let directoryURL = try safeURL(root: root, relativePath: directory)
        let url = directoryURL.appendingPathComponent(filename)
        guard !fileManager.fileExists(atPath: url.path) else {
            throw CocoaError(.fileWriteFileExists)
        }
        let title = filename.deletingPathExtension
        try "# \(title)\n\n".write(to: url, atomically: true, encoding: .utf8)
        return FileNode(relativePath: relativePath(of: url, root: root), name: filename, isDirectory: false, children: nil)
    }

    /// 创建带正文内容的 Markdown 笔记（速记入口用）；directory 必须是六目录之一。
    func createNote(project: ResearchProject, name: String, directory: String, content: String) throws -> FileNode {
        let node = try createMarkdown(project: project, name: name, directory: directory)
        var text = try readText(project: project, file: node)
        if !content.isEmpty {
            text += content.hasPrefix("\n") ? content : "\n\(content)"
        }
        try writeText(project: project, file: node, content: text)
        return node
    }

    /// 把二进制文件（录音、扫描件等）写入项目内白名单目录，返回 FileNode。
    func importData(project: ResearchProject, data: Data, filename: String, directory: String) throws -> FileNode {
        guard Self.projectDirectories.contains(directory) else { throw LibraryError.unsafePath }
        let root = try rootURL(for: project)
        let cleanName = try validatedName(filename)
        let directoryURL = try safeURL(root: root, relativePath: directory)
        let url = directoryURL.appendingPathComponent(cleanName)
        guard !fileManager.fileExists(atPath: url.path) else {
            throw CocoaError(.fileWriteFileExists)
        }
        try data.write(to: url, options: .atomic)
        return FileNode(relativePath: relativePath(of: url, root: root), name: cleanName, isDirectory: false, children: nil)
    }

    /// v0.7.4：把外部文件（文档选择器）拷贝进项目任意子目录；重名自动加 -2/-3 后缀。
    /// 返回创建的文件节点。PDF 的 Markdown 渲染由调用方按需触发（CoreService.convertPDF）。
    func importExternalFiles(project: ResearchProject, directory: String, urls: [URL]) throws -> [FileNode] {
        let root = try rootURL(for: project)
        let dirURL = try safeURL(root: root, relativePath: directory)
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: dirURL.path, isDirectory: &isDirectory), isDirectory.boolValue else { throw LibraryError.unsupportedFile }
        var nodes: [FileNode] = []
        for url in urls {
            let name = try validatedName(url.lastPathComponent)
            var target = dirURL.appendingPathComponent(name)
            if fileManager.fileExists(atPath: target.path) {
                let stem = target.deletingPathExtension().lastPathComponent
                let ext = target.pathExtension
                var index = 2
                repeat {
                    target = dirURL.appendingPathComponent(ext.isEmpty ? "\(stem)-\(index)" : "\(stem)-\(index).\(ext)")
                    index += 1
                } while fileManager.fileExists(atPath: target.path)
            }
            // 文档选择器给的是安全 Scoped 资源（iCloud 盘等），拷贝前须授权
            let accessing = url.startAccessingSecurityScopedResource()
            defer { if accessing { url.stopAccessingSecurityScopedResource() } }
            try fileManager.copyItem(at: url, to: target)
            nodes.append(FileNode(
                relativePath: relativePath(of: target, root: root),
                name: target.lastPathComponent,
                isDirectory: false,
                children: nil
            ))
        }
        // v0.7.6：导入即给条目/文件盖章 .rfbundle.json（已有不覆盖，与桌面 v0.12.1 同规则）
        for node in nodes {
            stampBundleImported(project: project, rel: node.relativePath, isDirectory: node.isDirectory)
        }
        return nodes
    }

    /// v0.8.16：literature 容器导入——按文件名 stem 分组，每组建一个
    /// `literature/<slug>/` bundle；主 pdf/md 统一为 `<slug>.pdf` / `<slug>.md`。
    func importLiteratureFiles(project: ResearchProject, urls: [URL]) throws -> [FileNode] {
        let root = try rootURL(for: project)
        let literature = root.appendingPathComponent("literature", isDirectory: true)
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: literature.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw LibraryError.projectMissing
        }
        var order: [String] = []
        var groups: [String: [URL]] = [:]
        for url in urls {
            let key = url.deletingPathExtension().lastPathComponent.lowercased()
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(url)
        }
        var nodes: [FileNode] = []
        for key in order {
            let group = groups[key] ?? []
            let displayStem = group.first?.deletingPathExtension().lastPathComponent ?? "import"
            var base = Self.sanitizeSlug(displayStem)
            if base.isEmpty {
                let formatter = DateFormatter()
                formatter.dateFormat = "yyMMdd-HHmmss"
                base = "import-\(formatter.string(from: .now))"
            }
            var slug = base
            var index = 2
            while fileManager.fileExists(atPath: literature.appendingPathComponent(slug).path), index < 100 {
                slug = "\(base)-\(index)"
                index += 1
            }
            let dir = literature.appendingPathComponent(slug, isDirectory: true)
            try fileManager.createDirectory(at: dir, withIntermediateDirectories: false)
            for url in group {
                let accessing = url.startAccessingSecurityScopedResource()
                defer { if accessing { url.stopAccessingSecurityScopedResource() } }
                let ext = url.pathExtension.lowercased()
                let desired: String
                switch ext {
                case "pdf": desired = "\(slug).pdf"
                case "md": desired = "\(slug).md"
                case "bib": desired = "\(slug).bib"
                default: desired = url.lastPathComponent
                }
                let target = Self.uniqueFileURL(in: dir, name: desired)
                try fileManager.copyItem(at: url, to: target)
                nodes.append(FileNode(
                    relativePath: relativePath(of: target, root: root),
                    name: target.lastPathComponent,
                    isDirectory: false,
                    children: nil
                ))
            }
            stampBundleImported(project: project, rel: "literature/\(slug)", isDirectory: true)
        }
        return nodes
    }

    /// v0.8.16：修复历史「平铺导入」——literature 根层只有一组文档（可带 imgs 等辅助目录）时
    /// 整体收进 `literature/<slug>/`；多组并存无法判定图片归属时不动。返回 [旧 rel: 新 rel]。
    @discardableResult
    func wrapLooseLiterature(project: ResearchProject) -> [String: String] {
        guard let root = try? rootURL(for: project) else { return [:] }
        let literature = root.appendingPathComponent("literature", isDirectory: true)
        guard let entries = try? fileManager.contentsOfDirectory(
            at: literature,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { return [:] }
        var files: [URL] = []
        var dirs: [URL] = []
        for url in entries {
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory) else { continue }
            if isDirectory.boolValue { dirs.append(url) } else { files.append(url) }
        }
        guard !files.isEmpty else { return [:] }
        let documentExtensions: Set<String> = ["pdf", "md", "png", "jpg", "jpeg", "webp", "gif", "heic", "avif", "tex", "typ", "txt"]
        var stems: [String] = []
        for file in files where documentExtensions.contains(file.pathExtension.lowercased()) {
            let stem = file.deletingPathExtension().lastPathComponent.lowercased()
            if !stems.contains(stem) { stems.append(stem) }
        }
        guard stems.count == 1 else { return [:] }
        let displayStem = files
            .first { $0.deletingPathExtension().lastPathComponent.lowercased() == stems[0] }?
            .deletingPathExtension().lastPathComponent ?? ""
        var base = Self.sanitizeSlug(displayStem)
        if base.isEmpty {
            let formatter = DateFormatter()
            formatter.dateFormat = "yyMMdd-HHmmss"
            base = "import-\(formatter.string(from: .now))"
        }
        var slug = base
        var index = 2
        while fileManager.fileExists(atPath: literature.appendingPathComponent(slug).path), index < 100 {
            slug = "\(base)-\(index)"
            index += 1
        }
        let bundle = literature.appendingPathComponent(slug, isDirectory: true)
        do {
            try fileManager.createDirectory(at: bundle, withIntermediateDirectories: false)
        } catch {
            return [:]
        }
        var moved: [String: String] = [:]
        for file in files {
            let ext = file.pathExtension.lowercased()
            let desired: String
            switch ext {
            case "pdf": desired = "\(slug).pdf"
            case "md": desired = "\(slug).md"
            default: desired = file.lastPathComponent
            }
            let target = Self.uniqueFileURL(in: bundle, name: desired)
            do {
                try fileManager.moveItem(at: file, to: target)
                moved["literature/\(file.lastPathComponent)"] = relativePath(of: target, root: root)
            } catch {
                continue
            }
        }
        for dir in dirs {
            let name = dir.lastPathComponent
            let target = bundle.appendingPathComponent(name, isDirectory: true)
            guard !fileManager.fileExists(atPath: target.path) else { continue }
            if (try? fileManager.moveItem(at: dir, to: target)) != nil {
                moved["literature/\(name)"] = "literature/\(slug)/\(name)"
            }
        }
        return moved
    }

    /// 目录内重名时追加 -2/-3…；返回目标 URL。
    static func uniqueFileURL(in dir: URL, name: String) -> URL {
        let candidate = dir.appendingPathComponent(name)
        let fm = FileManager.default
        guard fm.fileExists(atPath: candidate.path) else { return candidate }
        let ns = name as NSString
        let stem = ns.deletingPathExtension
        let ext = ns.pathExtension
        var index = 2
        while true {
            let next = ext.isEmpty ? "\(stem)-\(index)" : "\(stem)-\(index).\(ext)"
            let url = dir.appendingPathComponent(next)
            if !fm.fileExists(atPath: url.path) { return url }
            index += 1
        }
    }

    /// 文献 slug：保留中英文/数字/连字符，其余转连字符（与桌面 sanitize_name_base 同口径，保留大小写），限长 60。
    static func sanitizeSlug(_ raw: String) -> String {
        var out = ""
        var lastDash = false
        for scalar in raw.trimmingCharacters(in: .whitespaces).unicodeScalars {
            let keep = (scalar.isASCII && CharacterSet.alphanumerics.contains(scalar))
                || (0x4e00...0x9fff).contains(Int(scalar.value))
            if keep {
                out.append(Character(scalar))
                lastDash = false
            } else if !lastDash, !out.isEmpty {
                out.append("-")
                lastDash = true
            }
            if out.count >= 60 { break }
        }
        return out.trimmingCharacters(in: CharacterSet(charactersIn: "-."))
    }

    /// 手写速记：页图写入 notes/<yy-MM-dd-HHmm>/page-XX.jpg，同时生成同名 PDF 与 md 占位（v0.8.16）。
    func createScannedNote(project: ResearchProject, stamp: String, images: [UIImage]) throws -> (note: FileNode, pdf: FileNode, pages: [FileNode]) {
        guard !images.isEmpty else { throw LibraryError.unsupportedFile }
        let root = try rootURL(for: project)
        let notes = root.appendingPathComponent("notes", isDirectory: true)
        try fileManager.createDirectory(at: notes, withIntermediateDirectories: true)
        let formatter = DateFormatter()
        formatter.dateFormat = "yy-MM-dd-HHmm"
        let base = formatter.string(from: .now)
        var name = base
        var index = 2
        while fileManager.fileExists(atPath: notes.appendingPathComponent(name).path) {
            name = "\(base)-\(index)"
            index += 1
        }
        let directory = notes.appendingPathComponent(name, isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: false)

        var pageNodes: [FileNode] = []
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 1240, height: 1754)).pdfData { renderer in
            for (index, image) in images.enumerated() {
                guard let jpeg = image.jpegData(compressionQuality: 0.9) else { continue }
                let pageName = String(format: "page-%02d.jpg", index + 1)
                let pageURL = directory.appendingPathComponent(pageName)
                try? jpeg.write(to: pageURL, options: .atomic)
                let rel = "\(name)/\(pageName)"
                pageNodes.append(FileNode(
                    relativePath: "notes/\(rel)",
                    name: pageName,
                    isDirectory: false,
                    children: nil
                ))
                let bounds = CGRect(x: 0, y: 0, width: 1240, height: 1754)
                renderer.beginPage()
                let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
                let drawSize = CGSize(width: image.size.width * scale, height: image.size.height * scale)
                image.draw(in: CGRect(
                    x: (bounds.width - drawSize.width) / 2,
                    y: (bounds.height - drawSize.height) / 2,
                    width: drawSize.width,
                    height: drawSize.height
                ))
            }
        }
        let pdfURL = directory.appendingPathComponent("\(name).pdf")
        try pdf.write(to: pdfURL, options: .atomic)
        let created = ISO8601DateFormatter().string(from: .now).prefix(10)
        let noteText = """
        ---
        title: "手写笔记 \(stamp)"
        created: \(created)
        source: 手写拍摄
        image: notes/\(name)/\(name).pdf
        ocr: 待识别
        ---

        # 手写笔记 \(stamp)

        """
        let noteURL = directory.appendingPathComponent("\(name).md")
        try noteText.write(to: noteURL, atomically: true, encoding: .utf8)

        let note = FileNode(relativePath: "notes/\(name)/\(name).md", name: "\(name).md", isDirectory: false, children: nil)
        let pdfNode = FileNode(relativePath: "notes/\(name)/\(name).pdf", name: "\(name).pdf", isDirectory: false, children: nil)
        return (note, pdfNode, pageNodes)
    }

    func readText(project: ResearchProject, file: FileNode) throws -> String {
        let root = try rootURL(for: project)
        let url = try safeURL(root: root, relativePath: file.relativePath)
        guard Self.textExtensions.contains(url.pathExtension.lowercased()) else { throw LibraryError.unsupportedFile }
        return try String(contentsOf: url, encoding: .utf8)
    }

    func writeText(project: ResearchProject, file: FileNode, content: String) throws {
        let root = try rootURL(for: project)
        let url = try safeURL(root: root, relativePath: file.relativePath)
        guard Self.textExtensions.contains(url.pathExtension.lowercased()) else { throw LibraryError.unsupportedFile }
        try content.write(to: url, atomically: true, encoding: .utf8)
    }

    /// v0.12.15：只读 OCR 质检报告（桌面转换生成的 literature/<slug>/.rfocr.json）。
    func readOcrHealth(project: ResearchProject, directoryRel: String) -> OcrHealthSidecar? {
        guard let root = try? rootURL(for: project),
              let dir = try? safeURL(root: root, relativePath: directoryRel) else { return nil }
        let url = dir.appendingPathComponent(".rfocr.json")
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(OcrHealthSidecar.self, from: data)
    }

    /// 与桌面 note_compare_assets 同口径定位 Markdown 同目录的原 PDF，供逐页翻面使用。
    func originalPDF(project: ResearchProject, file: FileNode) -> URL? {
        guard let root = try? rootURL(for: project),
              let markdownURL = try? safeURL(root: root, relativePath: file.relativePath) else { return nil }
        let directory = markdownURL.deletingLastPathComponent()
        let stem = markdownURL.deletingPathExtension().lastPathComponent

        // Frontmatter 的 image: 若明确指向 PDF，优先级最高。
        if let text = try? readText(project: project, file: file) {
            for line in text.split(whereSeparator: \.isNewline).prefix(80) {
                if line.trimmingCharacters(in: .whitespaces) == "---", line.startIndex != text.startIndex { break }
                guard let colon = line.firstIndex(of: ":"),
                      line[..<colon].trimmingCharacters(in: .whitespaces) == "image" else { continue }
                let value = line[line.index(after: colon)...]
                    .trimmingCharacters(in: .whitespaces)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
                guard value.lowercased().hasSuffix(".pdf") else { break }
                let direct = directory.appendingPathComponent(value).standardizedFileURL
                let fromRoot = (try? safeURL(root: root, relativePath: value)) ?? direct
                for candidate in [direct, fromRoot] where isDescendant(candidate, of: root) {
                    var isDirectory: ObjCBool = false
                    if fileManager.fileExists(atPath: candidate.path, isDirectory: &isDirectory), !isDirectory.boolValue {
                        return candidate
                    }
                }
            }
        }

        let candidates = ["note.pdf", "\(stem).pdf", "note.scan.pdf", "\(stem).scan.pdf"]
        for name in candidates {
            let url = directory.appendingPathComponent(name)
            if fileManager.fileExists(atPath: url.path) { return url }
        }
        guard let names = try? fileManager.contentsOfDirectory(atPath: directory.path) else { return nil }
        return names
            .filter { $0.lowercased().hasSuffix(".pdf") }
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            .map { directory.appendingPathComponent($0) }
            .first
    }

    /// v0.6.0：@引文本地解析——literature/<slug>/ 下的主文稿；
    /// v0.13.31：与桌面统一——显示稿 <base>.md（base=目录名去 .md），兼容旧 -fusion/paper；排除 -orig；
    /// 目录既可能是 literature/<slug> 也可能是 literature/<slug>.md。
    func citePaper(project: ResearchProject, slug: String) throws -> FileNode? {
        let root = try rootURL(for: project)
        var isDirectory: ObjCBool = false
        var dir = root.appendingPathComponent("literature/\(slug).md")
        if !(fileManager.fileExists(atPath: dir.path, isDirectory: &isDirectory) && isDirectory.boolValue) {
            dir = root.appendingPathComponent("literature/\(slug)")
        }
        guard fileManager.fileExists(atPath: dir.path, isDirectory: &isDirectory), isDirectory.boolValue else { return nil }
        let relDir = "literature/\(dir.lastPathComponent)"
        guard let names = try? fileManager.contentsOfDirectory(atPath: dir.path) else { return nil }
        let dirName = dir.lastPathComponent
        let dirBase = dirName.hasSuffix(".md") ? String(dirName.dropLast(3)) : dirName
        let mds = names.filter { $0.hasSuffix(".md") && !$0.hasPrefix(".") && !$0.hasSuffix("-orig.md") }
        let legacyFusion = "\(dirBase)-fusion.md"
        let display = "\(dirBase).md"
        guard let name = mds.first(where: { $0 == legacyFusion })
            ?? mds.first(where: { $0 == "paper.md" })
            ?? mds.first(where: { $0 == display })
            ?? mds.sorted().first else { return nil }
        return FileNode(relativePath: "\(relDir)/\(name)", name: name, isDirectory: false, children: nil)
    }

    // MARK: - v0.8.2：literature 融合稿迁移（paper.md → <slug>-fusion.md）

/// 迁移单个项目：literature/<slug>/paper.md → <slug>-fusion.md。
/// - 元信息段并入 frontmatter（补 type 等字段）并从正文删除；
/// - 同目录 <slug>.md（PDF 转换稿）正文粘贴进「## 全文」段（仅当该段为空/占位）；
/// - 幂等：已有 fusion 时仅在全文仍为占位时补全。
@discardableResult
func migrateLiteratureFusion(project: ResearchProject) -> Bool {
    guard let root = try? rootURL(for: project) else { return false }
    let lit = root.appendingPathComponent("literature", isDirectory: true)
    guard let dirs = try? fileManager.contentsOfDirectory(at: lit, includingPropertiesForKeys: [.isDirectoryKey]) else { return false }
    var changed = false
    for dir in dirs {
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else { continue }
        let slug = dir.lastPathComponent
        guard !slug.hasPrefix(".") else { continue }
        let fusionURL = dir.appendingPathComponent("\(slug)-fusion.md")
        let paperURL = dir.appendingPathComponent("paper.md")
        let convertedURL = dir.appendingPathComponent("\(slug).md")
        let slugBody = (try? String(contentsOf: convertedURL, encoding: .utf8)).map(Self.stripFrontmatter)
        // v0.8.2：Fusion 高亮 sidecar 跟随主文稿改名（<slug>.rfhl.json → <slug>-fusion.rfhl.json）
        let legacyHl = dir.appendingPathComponent("\(slug).rfhl.json")
        let fusedHl = dir.appendingPathComponent("\(slug)-fusion.rfhl.json")
        if fileManager.fileExists(atPath: legacyHl.path), !fileManager.fileExists(atPath: fusedHl.path),
           let hlText = try? String(contentsOf: legacyHl, encoding: .utf8) {
            try? hlText.write(to: fusedHl, atomically: true, encoding: .utf8)
            try? fileManager.removeItem(at: legacyHl)
            changed = true
        }
        if !fileManager.fileExists(atPath: fusionURL.path),
           let source = try? String(contentsOf: paperURL, encoding: .utf8) {
            let composed = Self.composeFusion(source, slugBody: slugBody)
            try? composed.write(to: fusionURL, atomically: true, encoding: .utf8)
            try? fileManager.removeItem(at: paperURL)
            changed = true
        } else if slugBody != nil,
                  let current = try? String(contentsOf: fusionURL, encoding: .utf8) {
            let next = Self.composeFusion(current, slugBody: slugBody)
            if next != current {
                try? next.write(to: fusionURL, atomically: true, encoding: .utf8)
                changed = true
            }
        }
    }
    return changed
}

private static func splitFrontmatter(_ text: String) -> (fm: [String], body: [String]) {
    var lines = text.components(separatedBy: "\n")
    guard lines.first?.trimmingCharacters(in: .whitespaces) == "---" else { return ([], lines) }
    guard let end = lines.dropFirst().firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "---" }) else {
        return ([], lines)
    }
    let fm = Array(lines[0...end])
    lines.removeSubrange(0...end)
    return (fm, lines)
}

static func stripFrontmatter(_ text: String) -> String {
    let body = splitFrontmatter(text).body.joined(separator: "\n")
    return body.replacingOccurrences(of: #"^\n+"#, with: "", options: .regularExpression)
}

private static func absorbMeta(fm: [String], body: [String]) -> (fm: [String], body: [String]) {
    guard let start = body.firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "## 元信息" }) else {
        return (fm, body)
    }
    var end = start + 1
    while end < body.count && !body[end].trimmingCharacters(in: .whitespaces).hasPrefix("## ") { end += 1 }
    var fields: [String: String] = [:]
    for line in body[(start + 1)..<end] {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("-"), let colon = trimmed.firstIndex(where: { $0 == "：" || $0 == ":" }) else { continue }
        let key = String(trimmed[trimmed.index(after: trimmed.startIndex)..<colon]).trimmingCharacters(in: .whitespaces)
        let value = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
        if key == "作者" { fields["authors"] = value }
        else if key == "年份" { fields["year"] = value }
        else if key == "类型" { fields["type"] = value }
        else if key.uppercased() == "DOI" { fields["doi"] = value }
    }
    var newBody = Array(body[0..<start]) + Array(body[end...])
    var newFm = fm
    if !newFm.isEmpty {
        let hasKey: (String) -> Bool = { key in
            newFm.contains { $0.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("\(key.lowercased()):") }
        }
        let missing = fields.filter { !hasKey($0.key) }.map { "\($0.key): \($0.value)" }
        if !missing.isEmpty {
            newFm.insert(contentsOf: missing, at: newFm.count - 1)
        }
    }
    return (newFm, newBody)
}

private static func fillFullText(body: [String], slugBody: String?) -> [String] {
    guard let slugBody, !slugBody.isEmpty else { return body }
    guard let start = body.firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "## 全文" }) else { return body }
    var end = start + 1
    // v0.8.4：只认下一节「读书笔记」；正文小节标题（## 1. Introduction）不能当边界，
    // 否则每次刷新只替换首节、其余全文反复叠加（与桌面 v0.12.19 同修）。
    while end < body.count && !body[end].trimmingCharacters(in: .whitespaces).hasPrefix("## 读书笔记") { end += 1 }
    let content = body[(start + 1)..<end].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    let placeholder = content.isEmpty
        || content.contains("PDF → Markdown 转换后填入")
        || content.hasPrefix("<!-- 原 PDF 未取到")
        || content.hasPrefix("<!-- 原 PDF 未找到")
        // v0.8.2：带页锚的全文视为机器生成——转换稿重排分页后同步刷新融合稿全文
        || content.contains("<!-- page ")
    guard placeholder else { return body }
    var lines = body
    lines.replaceSubrange((start + 1)..<end, with: ["", slugBody.trimmingCharacters(in: .whitespacesAndNewlines), ""])
    return lines
}

static func composeFusion(_ sourceText: String, slugBody: String?) -> String {
    let split = splitFrontmatter(sourceText)
    let absorbed = absorbMeta(fm: split.fm, body: split.body)
    let lines = fillFullText(body: absorbed.body, slugBody: slugBody)
    let joined = (absorbed.fm + lines).joined(separator: "\n")
    return joined.replacingOccurrences(of: "\n{3,}", with: "\n\n", options: .regularExpression) + (joined.hasSuffix("\n") ? "" : "\n")
}

func fileURL(project: ResearchProject, file: FileNode) throws -> URL {
        let root = try rootURL(for: project)
        return try safeURL(root: root, relativePath: file.relativePath)
    }

    /// v0.8.14：重命名项目内文件/目录（条目）——仅改名，不迁移内部文件。
    @discardableResult
    func rename(project: ResearchProject, file: FileNode, to newName: String) throws -> FileNode {
        let root = try rootURL(for: project)
        let url = try safeURL(root: root, relativePath: file.relativePath)
        let clean = try validatedName(newName)
        let dst = url.deletingLastPathComponent().appendingPathComponent(clean, isDirectory: file.isDirectory)
        guard dst.standardizedFileURL.path != url.standardizedFileURL.path else { return file }
        guard !fileManager.fileExists(atPath: dst.path) else { throw LibraryError.duplicateEntry }
        try fileManager.moveItem(at: url, to: dst)
        // v0.8.16：notes bundle 改名后主文件与目录 stem 重新对齐（幂等）
        if file.isDirectory, file.relativePath.hasPrefix("notes/") {
            normalizeNotes(project: project)
        }
        return FileNode(
            relativePath: relativePath(of: dst, root: root),
            name: clean,
            isDirectory: file.isDirectory,
            children: nil,
            modificationDate: file.modificationDate
        )
    }


    // MARK: - v0.8.16 notes 命名规范（yy-MM-dd-短标题；目录与主文件同 stem）

    /// 全库迁移 notes bundle 命名（项目打开时调用，幂等）。
    /// 返回被改名目录的 [旧目录 rel: 新目录 rel]，供调用方修正最近打开记录。
    @discardableResult
    func normalizeNotes(project: ResearchProject) -> [String: String] {
        guard let root = try? rootURL(for: project) else { return [:] }
        let notes = root.appendingPathComponent("notes", isDirectory: true)
        guard let entries = try? fileManager.contentsOfDirectory(
            at: notes,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { return [:] }
        var moved: [String: String] = [:]
        for dir in entries {
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: dir.path, isDirectory: &isDirectory), isDirectory.boolValue else { continue }
            let old = dir.lastPathComponent
            let new = normalizeNoteBundle(at: dir)
            if !new.isEmpty, new != old {
                moved["notes/\(old)"] = "notes/\(new)"
            }
        }
        return moved
    }

    /// 单个笔记 bundle：目录 → yy-MM-dd-短标题，主 md/pdf/structure.log/隐藏 OCR sidecar 同 stem，
    /// 回写 md 内的根相对引用。返回最终目录名；无法确定短标题或改名失败返回空串。
    private func normalizeNoteBundle(at dir: URL) -> String {
        let fm = fileManager
        let old = dir.lastPathComponent
        guard !old.isEmpty else { return "" }
        let entries = ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).sorted()
        func exists(_ name: String) -> Bool { fm.fileExists(atPath: dir.appendingPathComponent(name).path) }

        var mdCandidates = ["\(old).md", "note.md", "note-ocr.md"]
        mdCandidates += entries.filter { $0.hasSuffix(".md") && !$0.hasPrefix(".") && $0 != "annotations.md" }
        let mdName = mdCandidates.first(where: exists)
        let mdText = mdName.flatMap { try? String(contentsOf: dir.appendingPathComponent($0), encoding: .utf8) } ?? ""
        let mdStem = mdName.map { ($0 as NSString).deletingPathExtension } ?? ""

        let (titleShort, titleDate) = Self.noteTitleParts(mdText)
        let createdPrefix: () -> String = {
            if let created = Self.frontMatterValue(mdText, key: "created:"), created.contains(where: \.isNumber) {
                return Self.noteStampYMD(created)
            }
            let formatter = DateFormatter()
            formatter.dateFormat = "yy-MM-dd"
            return formatter.string(from: .now)
        }
        let prefix: String
        var short: String
        if let (p, rest) = Self.noteDirSplit(old) {
            prefix = p
            short = Self.sanitizeShortTitle(rest)
            if short.isEmpty || short.lowercased() == "note" { short = titleShort ?? "" }
        } else if let t = titleShort, let d = titleDate {
            prefix = Self.noteStampYMD(d)
            short = t
        } else if let t = titleShort {
            prefix = createdPrefix()
            short = t
        } else {
            prefix = createdPrefix()
            short = Self.sanitizeShortTitle(old)
        }
        guard !short.isEmpty else { return "" }

        let parent = dir.deletingLastPathComponent()
        var stem = "\(prefix)-\(short)"
        var index = 2
        while stem != old, fm.fileExists(atPath: parent.appendingPathComponent(stem).path), index < 100 {
            stem = "\(prefix)-\(short)-\(index)"
            index += 1
        }

        // 主 md
        if let mdName, mdName != "\(stem).md" {
            let target = "\(stem).md"
            if !exists(target) {
                try? fm.moveItem(at: dir.appendingPathComponent(mdName), to: dir.appendingPathComponent(target))
            }
        }
        // 主 PDF + 扫描加工版
        var pdfCandidates = ["\(old).pdf", "note.pdf"]
        if !mdStem.isEmpty { pdfCandidates.append("\(mdStem).pdf") }
        pdfCandidates += entries.filter { $0.lowercased().hasSuffix(".pdf") && !$0.hasPrefix(".") }
        let pdfName = pdfCandidates.first(where: exists)
        let oldPdfStem = pdfName.map { ($0 as NSString).deletingPathExtension }
        if let pdfName, pdfName != "\(stem).pdf", !exists("\(stem).pdf") {
            try? fm.moveItem(at: dir.appendingPathComponent(pdfName), to: dir.appendingPathComponent("\(stem).pdf"))
        }
        if let oldPdfStem {
            let scan = "\(oldPdfStem).scan.pdf"
            if exists(scan), !exists("\(stem).scan.pdf") {
                try? fm.moveItem(at: dir.appendingPathComponent(scan), to: dir.appendingPathComponent("\(stem).scan.pdf"))
            }
        }
        // 结构化日志
        var logCandidates = ["\(old).structure.log"]
        if !mdStem.isEmpty { logCandidates.append("\(mdStem).structure.log") }
        if let oldPdfStem { logCandidates.append("\(oldPdfStem).structure.log") }
        logCandidates.append("note.structure.log")
        if let logName = logCandidates.first(where: exists), !exists("\(stem).structure.log") {
            try? fm.moveItem(at: dir.appendingPathComponent(logName), to: dir.appendingPathComponent("\(stem).structure.log"))
        }
        // 隐藏 OCR sidecar
        var sideStems = [old, "note"]
        if !mdStem.isEmpty { sideStems.append(mdStem) }
        if let oldPdfStem { sideStems.append(oldPdfStem) }
        for rest in ["ocr.json", "ocr.md"] {
            if let side = sideStems.map({ ".\($0).\(rest)" }).first(where: exists),
               side != ".\(stem).\(rest)",
               !exists(".\(stem).\(rest)") {
                try? fm.moveItem(at: dir.appendingPathComponent(side), to: dir.appendingPathComponent(".\(stem).\(rest)"))
            }
        }
        // md 内引用：notes/<旧>/ → notes/<新>/；image: 指向重命名后的 PDF
        let newMdURL = dir.appendingPathComponent("\(stem).md")
        if let text = try? String(contentsOf: newMdURL, encoding: .utf8) {
            var out = text.replacingOccurrences(of: "notes/\(old)/", with: "notes/\(stem)/")
            let finalPdf = exists("\(stem).pdf") ? "\(stem).pdf" : (pdfName ?? "")
            if !finalPdf.isEmpty {
                out = out
                    .split(separator: "\n", omittingEmptySubsequences: false)
                    .map { line -> String in
                        guard line.hasPrefix("image:") else { return String(line) }
                        let value = String(line.dropFirst("image:".count)).trimmingCharacters(in: .whitespaces)
                        let valueStem = (value as NSString).deletingPathExtension
                        let own = value.contains("\(old)/")
                            || (!mdStem.isEmpty && valueStem == mdStem)
                            || (oldPdfStem != nil && valueStem == oldPdfStem)
                        guard own else { return String(line) }
                        return "image: " + (value.contains("/") ? "notes/\(stem)/\(finalPdf)" : finalPdf)
                    }
                    .joined(separator: "\n")
            }
            if out != text {
                try? out.write(to: newMdURL, atomically: true, encoding: .utf8)
            }
        }
        // 目录改名放最后
        if stem != old {
            guard !fm.fileExists(atPath: parent.appendingPathComponent(stem).path) else { return "" }
            do {
                try fm.moveItem(at: dir, to: parent.appendingPathComponent(stem))
            } catch {
                return ""
            }
        }
        return stem
    }

    /// md front matter 字段值（首个 --- 到闭合 ---，键前缀匹配，去首尾引号）。
    private static func frontMatterValue(_ text: String, key: String) -> String? {
        var seenOpening = false
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if line == "---" {
                if seenOpening { break }
                seenOpening = true
                continue
            }
            guard seenOpening, line.hasPrefix(key) else { continue }
            return line.dropFirst(key.count)
                .trimmingCharacters(in: .whitespaces)
                .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
        }
        return nil
    }

    /// created（"2026-11-24 23:45" / "2026-11-24" / ISO）→ yy-MM-dd。
    static func noteStampYMD(_ created: String) -> String {
        var digits = String(created.filter(\.isNumber).prefix(8))
        while digits.count < 8 { digits.append("0") }
        let chars = Array(digits)
        return "\(String(chars[2...3]))-\(String(chars[4...5]))-\(String(chars[6...7]))"
    }

    /// 目录名 → (yy-MM-dd 前缀, 剩余段)。支持 26-12-15-x / 261215[-HHMM][-短标题] /
    /// 20261215[-HHMM][-短标题] / 2026-12-15[-短标题]。
    static func noteDirSplit(_ name: String) -> (String, String)? {
        let b = Array(name.utf8)
        func isDigit(_ i: Int, _ j: Int) -> Bool { j <= b.count && b[i..<j].allSatisfy { $0 >= 48 && $0 <= 57 } }
        func isSep(_ i: Int) -> Bool { i < b.count && (b[i] == 45 || b[i] == 95) }
        func seg(_ i: Int, _ j: Int) -> String { String(decoding: b[i..<j], as: UTF8.self) }
        func tail(_ i0: Int) -> String {
            var i = i0
            while i < b.count, b[i] == 45 || b[i] == 95 { i += 1 }
            return String(decoding: b[i...], as: UTF8.self)
        }
        if b.count >= 8, isDigit(0, 2), isDigit(3, 5), isDigit(6, 8), isSep(2), isSep(5) {
            return ("\(seg(0, 2))-\(seg(3, 5))-\(seg(6, 8))", tail(8))
        }
        if b.count >= 10, isDigit(0, 4), isDigit(5, 7), isDigit(8, 10), isSep(4), isSep(7) {
            return ("\(seg(2, 4))-\(seg(5, 7))-\(seg(8, 10))", tail(10))
        }
        if b.count >= 8, isDigit(0, 4), isDigit(4, 6), isDigit(6, 8) {
            return ("\(seg(2, 4))-\(seg(4, 6))-\(seg(6, 8))", tail(8))
        }
        if b.count >= 6, isDigit(0, 2), isDigit(2, 4), isDigit(4, 6) {
            return ("\(seg(0, 2))-\(seg(2, 4))-\(seg(4, 6))", tail(6))
        }
        return nil
    }

    /// 笔记正文 → (短标题候选, 内嵌日期候选)：front matter title（半占位拆主题+日期）→ 正文首个 # 标题。
    static func noteTitleParts(_ text: String) -> (String?, String?) {
        var date: String?
        var title = frontMatterValue(text, key: "title:") ?? ""
        if title.hasPrefix("手写笔记 ") {
            if let (topic, day) = splitPlaceholderTopic(title) {
                title = topic
                date = day
            } else {
                title = ""
            }
        }
        if title.trimmingCharacters(in: .whitespaces).isEmpty {
            title = text
                .split(separator: "\n", omittingEmptySubsequences: false)
                .first(where: { $0.hasPrefix("# ") })
                .map { String($0.dropFirst(2)) } ?? ""
        }
        let slug = sanitizeShortTitle(title)
        guard !slug.isEmpty, slug.lowercased() != "note" else { return (nil, date) }
        return (slug, date)
    }

    /// 「手写笔记 16-<主题>-2026-11-26」→ (主题, 日期)；纯日期占位/无日期返回 nil。
    static func splitPlaceholderTopic(_ title: String) -> (String, String)? {
        guard title.hasPrefix("手写笔记 ") else { return nil }
        let rest = String(title.dropFirst("手写笔记 ".count)).trimmingCharacters(in: .whitespaces)
        guard rest.count >= 10 else { return nil }
        let tail = Array(rest.suffix(10))
        let separators: Set<Character> = ["-", "–", "—", ".", "/", "_", " "]
        guard tail[0..<4].allSatisfy(\.isNumber),
              separators.contains(tail[4]),
              tail[5..<7].allSatisfy(\.isNumber),
              tail[7] == tail[4],
              tail[8..<10].allSatisfy(\.isNumber) else { return nil }
        var mid = String(rest.dropLast(10)).trimmingCharacters(in: .whitespaces)
        while let last = mid.last, separators.contains(last) || last == ":" {
            mid.removeLast()
        }
        mid = mid.trimmingCharacters(in: .whitespaces)
        let leadingDigits = mid.prefix(while: \.isNumber).count
        if leadingDigits > 0 {
            mid = String(mid.dropFirst(leadingDigits))
            mid = String(mid.drop(while: { separators.contains($0) })).trimmingCharacters(in: .whitespaces)
        }
        guard !mid.isEmpty else { return nil }
        return (mid, String(rest.suffix(10)))
    }

    /// 短标题清洗：保留中英文/数字/连字符，其余转连字符，压缩重复，限长 48。
    static func sanitizeShortTitle(_ raw: String) -> String {
        var out = ""
        var lastDash = false
        for scalar in raw.trimmingCharacters(in: .whitespaces).unicodeScalars {
            let keep = (scalar.isASCII && CharacterSet.alphanumerics.contains(scalar))
                || (0x4e00...0x9fff).contains(Int(scalar.value))
            if keep {
                out.append(Character(scalar).lowercased())
                lastDash = false
            } else if !lastDash, !out.isEmpty {
                out.append("-")
                lastDash = true
            }
            if out.count >= 48 { break }
        }
        return out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
    }

    func delete(project: ResearchProject, file: FileNode) throws {
        let root = try rootURL(for: project)
        try fileManager.removeItem(at: safeURL(root: root, relativePath: file.relativePath))
    }

    func chatFiles(in projects: [ResearchProject]) -> [(project: ResearchProject, file: FileNode)] {
        projects.flatMap { project in
            (try? scan(project: project))?.flatMap { node in
                flatten(node).filter {
                    !$0.isDirectory && $0.relativePath.hasPrefix("ai-chats/") && $0.name.hasSuffix(".md")
                }.map { (project, $0) }
            } ?? []
        }
    }

    func agentSessions(in projects: [ResearchProject]) -> [AgentChatRoute] {
        var routes: [AgentChatRoute] = []
        for project in projects {
            guard let root = try? rootURL(for: project) else { continue }
            let directory = root.appendingPathComponent("ai-chats", isDirectory: true)
            guard let urls = try? fileManager.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) else { continue }
            for url in urls where url.lastPathComponent.hasSuffix(".agent.json") {
                guard let data = try? Data(contentsOf: url),
                      let session = try? Self.agentDecoder.decode(AgentSession.self, from: data) else { continue }
                routes.append(AgentChatRoute(
                    project: project,
                    sessionID: session.id,
                    title: session.title,
                    updatedAt: session.updatedAt
                ))
            }
        }
        return routes.sorted { $0.updatedAt > $1.updatedAt }
    }

    func createAgentSession(project: ResearchProject, title: String) throws -> AgentChatRoute {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let session = AgentSession(title: cleanTitle.isEmpty ? "新对话" : cleanTitle)
        try saveAgentSession(session, project: project)
        return AgentChatRoute(project: project, sessionID: session.id, title: session.title, updatedAt: session.updatedAt)
    }

    func loadAgentSession(route: AgentChatRoute) throws -> AgentSession {
        let root = try rootURL(for: route.project)
        let url = try safeURL(root: root, relativePath: "ai-chats/\(route.sessionID.uuidString).agent.json")
        let data = try Data(contentsOf: url)
        let session = try Self.agentDecoder.decode(AgentSession.self, from: data)
        guard session.id == route.sessionID else { throw LibraryError.projectMissing }
        return session
    }

    func saveAgentSession(_ session: AgentSession, project: ResearchProject) throws {
        let root = try rootURL(for: project)
        let directory = try safeURL(root: root, relativePath: "ai-chats")
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = try safeURL(root: root, relativePath: "ai-chats/\(session.id.uuidString).agent.json")
        let data = try Self.agentEncoder.encode(session)
        try data.write(to: url, options: .atomic)
    }

    func exportAgentSession(_ session: AgentSession, project: ResearchProject) throws -> FileNode {
        let root = try rootURL(for: project)
        let formatter = ISO8601DateFormatter()
        var markdown = """
        ---
        title: "\(session.title.replacingOccurrences(of: "\"", with: "\\\""))"
        created: \(formatter.string(from: session.createdAt))
        agent_session: "\(session.id.uuidString)"
        ---

        # \(session.title)

        """
        for message in session.messages {
            markdown += "\n\n## \(message.role == .user ? "用户" : "ResearchFusion AI")\n\n\(message.content)\n"
        }
        if !session.pending.isEmpty {
            markdown += "\n\n## 待审批操作\n\n"
            for action in session.pending {
                markdown += "- \(action.title)\n"
            }
        }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_ "))
        let cleaned = String(session.title.unicodeScalars.map { allowed.contains($0) ? Character($0) : "-" })
            .replacingOccurrences(of: "  ", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let basename = cleaned.isEmpty ? "AI对话" : cleaned
        let relativePath = "ai-chats/\(basename)-\(session.id.uuidString.prefix(8)).md"
        let url = try safeURL(root: root, relativePath: relativePath)
        try markdown.write(to: url, atomically: true, encoding: .utf8)
        return FileNode(relativePath: relativePath, name: url.lastPathComponent, isDirectory: false, children: nil)
    }

    private static var agentEncoder: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return encoder
    }

    private static var agentDecoder: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }

    private func scanDirectory(root: URL, directory: URL, prefix: String, depth: Int) throws -> [FileNode] {
        guard depth <= 12 else { return [] }
        let keys: [URLResourceKey] = [.isDirectoryKey, .isPackageKey, .contentModificationDateKey]
        let urls = try fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles]
        )
        let sorted = urls.sorted { lhs, rhs in
            let lDir = (try? lhs.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            let rDir = (try? rhs.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            if lDir != rDir { return lDir && !rDir }
            return lhs.lastPathComponent.localizedStandardCompare(rhs.lastPathComponent) == .orderedAscending
        }
        return try sorted.map { url in
            let values = try url.resourceValues(forKeys: Set(keys))
            let isDirectory = (values.isDirectory ?? false) && !(values.isPackage ?? false)
            let relative = prefix.isEmpty ? url.lastPathComponent : "\(prefix)/\(url.lastPathComponent)"
            return FileNode(
                relativePath: relative,
                name: url.lastPathComponent,
                isDirectory: isDirectory,
                children: isDirectory ? try scanDirectory(root: root, directory: url, prefix: relative, depth: depth + 1) : nil,
                modificationDate: values.contentModificationDate
            )
        }
    }

    // MARK: - Bundle 元数据 / 目录视图状态（v0.7.6，对齐桌面 v0.12.1 的 .rfbundle.json / .rfview.json 规范）

    /// 顶层目录 → 条目 kind（FileNode.bundleKind 的 rel 版，盖章用）。
    private func bundleKindOf(rel: String) -> String {
        let top = rel.contains("/") ? String(rel.prefix(while: { $0 != "/" })) : rel
        switch top {
        case "literature": return "literature"
        case "notes": return "note"
        case "ai-chats": return "aiChat"
        case "ideas": return "idea"
        case "computation": return "computation"
        case "writing": return "writing"
        case "animations": return "animation"
        default: return "generic"
        }
    }

    private func bundleMetaURL(root: URL, rel: String, isDirectory: Bool) throws -> URL {
        if isDirectory {
            return try safeURL(root: root, relativePath: rel.isEmpty ? ".rfbundle.json" : "\(rel)/.rfbundle.json")
        }
        guard let slash = rel.lastIndex(of: "/") else {
            return try safeURL(root: root, relativePath: ".\(rel).rfbundle.json")
        }
        let parent = String(rel[..<slash])
        let name = String(rel[rel.index(after: slash)...])
        return try safeURL(root: root, relativePath: "\(parent)/.\(name).rfbundle.json")
    }

    func readBundleMeta(project: ResearchProject, rel: String, isDirectory: Bool) -> RFBundleMetaFile? {
        guard let root = try? rootURL(for: project),
              let url = try? bundleMetaURL(root: root, rel: rel, isDirectory: isDirectory),
              let data = fileManager.contents(atPath: url.path) else { return nil }
        return try? JSONDecoder().decode(RFBundleMetaFile.self, from: data)
    }

    func writeBundleMeta(project: ResearchProject, rel: String, isDirectory: Bool, meta: RFBundleMetaFile) throws {
        let root = try rootURL(for: project)
        let url = try bundleMetaURL(root: root, rel: rel, isDirectory: isDirectory)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(meta).write(to: url, options: .atomic)
    }

    /// 缺 meta 才盖章 {version,kind,importedAt,dateSource}；已有 meta 一律不动（人工覆盖优先）。
    func stampBundleImported(project: ResearchProject, rel: String, isDirectory: Bool) {
        guard readBundleMeta(project: project, rel: rel, isDirectory: isDirectory) == nil else { return }
        let meta = RFBundleMetaFile(
            kind: bundleKindOf(rel: rel),
            importedAt: ISO8601DateFormatter().string(from: Date()),
            dateSource: "imported"
        )
        try? writeBundleMeta(project: project, rel: rel, isDirectory: isDirectory, meta: meta)
    }

    private func viewStateURL(root: URL, dirRel: String) throws -> URL {
        try safeURL(root: root, relativePath: dirRel.isEmpty ? ".rfview.json" : "\(dirRel)/.rfview.json")
    }

    func directoryViewState(project: ResearchProject, dirRel: String) -> RFDirectoryViewState? {
        guard let root = try? rootURL(for: project),
              let url = try? viewStateURL(root: root, dirRel: dirRel),
              let data = fileManager.contents(atPath: url.path) else { return nil }
        return try? JSONDecoder().decode(RFDirectoryViewState.self, from: data)
    }

    func writeDirectoryViewState(project: ResearchProject, dirRel: String, state: RFDirectoryViewState) throws {
        let root = try rootURL(for: project)
        let url = try viewStateURL(root: root, dirRel: dirRel)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(state).write(to: url, options: .atomic)
    }

    // MARK: - 命名视图注册表（v0.8.0，与桌面 v0.12.7 `.rfviews.json` 同构）

    private func namedViewsURL(root: URL, dirRel: String) throws -> URL {
        try safeURL(root: root, relativePath: dirRel.isEmpty ? ".rfviews.json" : "\(dirRel)/.rfviews.json")
    }

    func namedViews(project: ResearchProject, dirRel: String) -> RFNamedViewsFile? {
        guard let root = try? rootURL(for: project),
              let url = try? namedViewsURL(root: root, dirRel: dirRel),
              let data = fileManager.contents(atPath: url.path) else { return nil }
        return try? JSONDecoder().decode(RFNamedViewsFile.self, from: data)
    }

    func writeNamedViews(project: ResearchProject, dirRel: String, file: RFNamedViewsFile) throws {
        let root = try rootURL(for: project)
        let url = try namedViewsURL(root: root, dirRel: dirRel)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(file).write(to: url, options: .atomic)
    }

    private func flatten(_ node: FileNode) -> [FileNode] {
        [node] + (node.children?.flatMap(flatten) ?? [])
    }

    private func safeURL(root: URL, relativePath: String) throws -> URL {
        let url = root.appendingPathComponent(relativePath).standardizedFileURL
        guard isDescendant(url, of: root) else { throw LibraryError.unsafePath }
        return url
    }

    private func isDescendant(_ url: URL, of root: URL) -> Bool {
        let child = url.standardizedFileURL.path
        let parent = root.standardizedFileURL.path
        return child == parent || child.hasPrefix(parent.hasSuffix("/") ? parent : parent + "/")
    }

    private func relativePath(of url: URL, root: URL) -> String {
        String(url.standardizedFileURL.path.dropFirst(root.standardizedFileURL.path.count + 1))
    }

    private func validatedName(_ raw: String) throws -> String {
        let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"), !name.contains(":") else {
            throw LibraryError.invalidName
        }
        return name
    }

    private func uniqueDestination(for name: String) throws -> URL {
        var candidate = libraryRoot.appendingPathComponent(name, isDirectory: true)
        var index = 2
        while fileManager.fileExists(atPath: candidate.path) {
            candidate = libraryRoot.appendingPathComponent("\(name) \(index)", isDirectory: true)
            index += 1
        }
        return candidate
    }
}
