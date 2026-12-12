import CoreText
import Foundation
import SwiftUI

// 与桌面版 src/lib/types.ts 保持同一组项目类型和六目录约定。
enum ProjectType: String, Codable, CaseIterable, Identifiable {
    case research = "科研课题"
    case teaching = "教学备课"
    case selfStudy = "自学专题"

    var id: String { rawValue }

    var symbol: String {
        switch self {
        case .research: "atom"
        case .teaching: "person.text.rectangle"
        case .selfStudy: "book.closed"
        }
    }
}

struct ResearchProject: Identifiable, Codable, Hashable {
    var id: UUID
    var name: String
    var type: ProjectType
    /// 相对于应用 Projects 目录的路径，不持久化会变化的沙箱绝对路径。
    var relativePath: String
    var isFavorite: Bool
    var lastOpenedAt: Date
    var createdAt: Date
    var icon: String?

    init(
        id: UUID = UUID(),
        name: String,
        type: ProjectType,
        relativePath: String,
        isFavorite: Bool = false,
        lastOpenedAt: Date = .now,
        createdAt: Date = .now,
        icon: String? = nil
    ) {
        self.id = id
        self.name = name
        self.type = type
        self.relativePath = relativePath
        self.isFavorite = isFavorite
        self.lastOpenedAt = lastOpenedAt
        self.createdAt = createdAt
        self.icon = icon
    }
}

struct FileNode: Identifiable, Hashable {
    let relativePath: String
    let name: String
    let isDirectory: Bool
    var children: [FileNode]?

    var id: String { relativePath }

    var symbol: String {
        if isDirectory {
            // v0.6.16：一级子目录按名称用固定 SF Symbol（与桌面 v0.11.88 的 Lucide 映射一一对应），
            // 仅 relativePath 不含「/」的顶层目录启用；二级及更深目录、未知一级目录回退文件夹图标。
            if !relativePath.contains("/") {
                switch name {
                case "literature": return "book"            // book-open 翻开的书
                case "notes": return "note.text"          // notebook-pen 笔记本+笔（notebook 符号不存在，实测零宽）
                case "ai-chats": return "message"           // messages-square 对话气泡
                case "ideas": return "lightbulb"            // lightbulb 灯泡
                case "computation": return "sum"            // sigma Σ 符号计算
                case "writing": return "pencil.line"        // pen-line 笔+线
                default: break
                }
            }
            return "folder"
        }
        switch name.pathExtension.lowercased() {
        case "pdf": return "doc.richtext"
        case "md", "txt": return "text.alignleft"
        case "bib": return "quote.opening"
        case "tex": return "function"
        case "png", "jpg", "jpeg", "heic", "gif", "webp": return "photo"
        case "json": return "curlybraces"
        default: return "doc"
        }
    }
}

/// 最近打开的项目页面记录，存 UserDefaults；relativePath 为项目内相对路径。
struct RecentPage: Codable, Identifiable, Hashable {
    var projectID: UUID
    var projectName: String
    var relativePath: String
    var title: String
    var openedAt: Date

    var id: String { "\(projectID.uuidString)::\(relativePath)" }
}

struct SearchHit: Codable, Hashable {
    let rel: String
    let snippet: String
}

struct ProjectSearchHit: Identifiable, Hashable {
    let project: ResearchProject
    let hit: SearchHit

    var id: String { "\(project.id.uuidString)::\(hit.rel)" }
}

struct RustSearchResponse: Decodable {
    let hits: [SearchHit]?
    let error: String?
}

struct RustIndexResponse: Decodable {
    let files: Int?
    let docs: Int?
    let error: String?
}

enum LibraryError: LocalizedError {
    case invalidName
    case duplicateProject
    case projectMissing
    case unsafePath
    case unsupportedFile
    case searchFailed(String)

    var errorDescription: String? {
        switch self {
        case .invalidName: "请输入有效名称，且不要包含 /、\\ 或冒号。"
        case .duplicateProject: "同名项目已经存在，请换一个名称。"
        case .projectMissing: "项目不存在或已被移走。"
        case .unsafePath: "路径越出项目目录，已拒绝。"
        case .unsupportedFile: "暂不支持直接阅读这个文件，可通过系统分享面板打开。"
        case .searchFailed(let message): message
        }
    }
}

extension String {
    var pathExtension: String {
        (self as NSString).pathExtension
    }

    var deletingPathExtension: String {
        (self as NSString).deletingPathExtension
    }
}


// MARK: - Tabler Icons（MIT，项目图标库）

struct TablerIconInfo: Decodable {
    let n: String
    let c: String
}

enum TablerIcons {
    static let entries: [TablerIconInfo] = {
        guard let url = Bundle.main.resourceURL?
            .appendingPathComponent("Reader/tabler-icons.json"),
              let data = try? Data(contentsOf: url),
              let catalog = try? JSONDecoder().decode(TablerCatalog.self, from: data) else { return [] }
        return catalog.icons
    }()

    private static let byName: [String: String] = Dictionary(
        uniqueKeysWithValues: entries.map { ($0.n, $0.c) }
    )

    private struct TablerCatalog: Decodable { let icons: [TablerIconInfo] }

    @discardableResult
    static func registerFont() -> Bool {
        guard let url = Bundle.main.resourceURL?
            .appendingPathComponent("Reader/tabler-icons.ttf") else { return false }
        return CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }

    static func character(_ icon: String?) -> String? {
        guard let icon, icon.hasPrefix("tabler:") else { return nil }
        let name = String(icon.dropFirst("tabler:".count))
        guard let hex = byName[name], let scalar = UnicodeScalar(Int(hex, radix: 16) ?? 0) else { return nil }
        return String(Character(scalar))
    }
}

struct ProjectIconView: View {
    let icon: String?
    let fallback: String
    let size: CGFloat
    /// 调用方决定颜色（项目页彩色底用 .white，列表行用 .secondary）。
    var tint: Color = .secondary
    /// 图标资源缺失或旧值无法识别时使用项目类型符号，绝不把项目首字母误当指定图标。
    var fallbackSystemImage: String? = nil

    var body: some View {
        Group {
            if let glyph = TablerIcons.character(icon) {
                Text(glyph)
                    .font(.custom("tabler-icons", size: size))
            } else if let fallbackSystemImage {
                Image(systemName: fallbackSystemImage)
                    .font(.system(size: size * 0.88, weight: .regular))
            } else {
                Text(fallback)
                    .font(.system(size: size * 0.82, weight: .semibold))
            }
        }
        .foregroundStyle(tint)
        // fixedSize：字形按理想尺寸绘制，避免被外层固定框裁掉边角。
        .fixedSize()
        .frame(width: size + 5, height: size + 5)
    }
}
