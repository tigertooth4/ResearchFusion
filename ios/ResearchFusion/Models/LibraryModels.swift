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
    /// v0.7.6：内容修改时间（scan 时填充；导入日期回退展示用）
    var modificationDate: Date? = nil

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

    // MARK: - Bundle（条目，v0.7.4）：目录作为整体呈现，内部子文件默认隐藏

    /// literature/notes 下的目录、或任何含 .md 的目录 = 条目（Bundle）。
    /// 顶层六目录（literature、notes 本身）不是条目——它们的子目录才是。
    var isBundle: Bool {
        guard isDirectory, relativePath.contains("/") else { return false }
        let top = String(relativePath.prefix(while: { $0 != "/" }))
        if top == "literature" || top == "notes" { return true }
        return children?.contains { !$0.isDirectory && $0.name.lowercased().hasSuffix(".md") } ?? false
    }

    var bundleKind: String {
        let top = relativePath.contains("/") ? String(relativePath.prefix(while: { $0 != "/" })) : name
        switch top {
        case "literature": return "literature"
        case "notes": return "note"
        default: return "generic"
        }
    }

    /// 卡片显示名：notes 隐去日期前缀（yy-MM-dd- / 旧 YYMMDD- / YYYYMMDD-）
    var bundleDisplayName: String {
        guard bundleKind == "note" else { return name }
        return name.replacingOccurrences(of: #"^(?:\d{2}-\d{2}-\d{2}|\d{6}|\d{8})-"#, with: "", options: .regularExpression)
    }

    /// 主文稿：v0.8.2 起优先 <目录名>-fusion.md（融合稿）→ 与目录同名 md → paper.md → 第一个非隐藏 md
    var mainMarkdown: FileNode? {
        let mds = (children ?? []).filter { !$0.isDirectory && $0.name.lowercased().hasSuffix(".md") && !$0.name.hasPrefix(".") && !$0.name.lowercased().hasSuffix(".raw.md") }
        return mds.first(where: { $0.name.lowercased() == "\(name.lowercased())-fusion.md" })
            ?? mds.first(where: { $0.name.lowercased() == "\(name.lowercased()).md" })
            ?? mds.first(where: { $0.name == "paper.md" })
            ?? mds.first
    }

    /// 扫描稿：v0.8.16 起优先与目录同 stem 的 <目录>.pdf → 旧命名 original/scan/note.pdf → 第一个 pdf
    var scanPDF: FileNode? {
        let pdfs = (children ?? []).filter { !$0.isDirectory && $0.name.lowercased().hasSuffix(".pdf") }
        return pdfs.first(where: { $0.name.lowercased() == "\(name.lowercased()).pdf" })
            ?? pdfs.first(where: { ["original.pdf", "scan.pdf", "note.pdf"].contains($0.name.lowercased()) })
            ?? pdfs.first
    }

    /// 页图（卡片封面/扫描预览）
    var pageImages: [FileNode] {
        (children ?? []).filter {
            !$0.isDirectory && ["png", "jpg", "jpeg"].contains($0.name.pathExtension.lowercased())
                && !$0.name.hasPrefix(".")
                && !$0.name.lowercased().contains(".enhanced.png")
                && !$0.name.lowercased().contains(".ink.png")
                && !$0.name.lowercased().contains(".clean.png")
        }
    }

    /// 日志文件（.log，条目中收拢，经「查看日志」打开）
    var bundleLogs: [FileNode] {
        (children ?? []).filter { !$0.isDirectory && $0.name.lowercased().hasSuffix(".log") }
    }

    /// 卡片封面图（第一张页图）
    var coverImageNode: FileNode? { pageImages.first }

    /// 递归取最早修改时间（条目内无记录时回退展示用）
    var earliestModificationDate: Date? {
        var dates = [modificationDate]
        for child in children ?? [] { dates.append(child.earliestModificationDate) }
        return dates.compactMap { $0 }.min()
    }

    /// 类型气泡文案（v0.7.6 抽出共用）
    var bundleKindLabel: String {
        switch bundleKind {
        case "literature": return "文献"
        case "note": return "手写笔记"
        default: return "条目"
        }
    }

    // MARK: Facets / Auxiliary（v0.7.6，对齐桌面 Design.md §3.2 规范）

    /// Facets = 用户可直接阅读/观看的形态，顺序即翻卡顺序。
    /// 文献 = PDF→文稿；笔记 = 扫描稿→页图→文稿；其他 = 文稿→其余 PDF。
    var bundleFacets: [RFBundleFacet] {
        guard isBundle else { return [] }
        var out: [RFBundleFacet] = []
        func add(_ node: FileNode, _ label: String, _ kind: String) {
            out.append(RFBundleFacet(id: node.relativePath, label: label, kind: kind))
        }
        switch bundleKind {
        case "literature":
            if let pdf = scanPDF { add(pdf, "PDF", "pdf") }
            if let md = mainMarkdown { add(md, "文稿", "markdown") }
        case "note":
            if let pdf = scanPDF { add(pdf, "扫描稿", "pdf") }
            if let img = coverImageNode { add(img, "页图", "image") }
            if let md = mainMarkdown { add(md, "文稿", "markdown") }
        default:
            if let md = mainMarkdown { add(md, "文稿", "markdown") }
            if let pdf = scanPDF { add(pdf, "PDF", "pdf") }
        }
        return out
    }

    /// Auxiliary = 支撑/溯源文件（bib、日志、结构化 JSON、页图等），不进翻卡。
    var bundleAux: [FileNode] {
        guard isBundle else { return [] }
        let facetRels = Set(bundleFacets.map { $0.id })
        return (children ?? []).filter { !$0.isDirectory && !facetRels.contains($0.relativePath) }
    }
}

/// 一个可展示的 facet（v0.7.6）。
struct RFBundleFacet: Identifiable, Hashable {
    let id: String    // 条目内相对路径
    let label: String // 展示名
    let kind: String  // "pdf" | "markdown" | "image"
}

/// 条目级元数据 `.rfbundle.json`（只存不可推导信息；目录存 `<dir>/.rfbundle.json`，
/// 单文件存 `<dir>/.<文件名>.rfbundle.json`，与桌面 v0.12.1 同构）。
struct RFBundleMetaFile: Codable {
    var version: Int = 1
    var kind: String
    var importedAt: String?
    var dateSource: String?
    var title: String?
    var authors: [String]?
}

/// 排序规格（与桌面 v0.12.7 同构：嵌套 { key, dir }）。
struct RFSortSpec: Codable, Hashable {
    var key: String?
    var dir: String?    // "asc" | "desc"
}

/// 命名视图条目（`.rfviews.json` views[i]，与桌面 v0.12.7 同构）。
struct RFNamedView: Codable, Hashable, Identifiable {
    var id: String
    var name: String
    var view: String?      // "list" | "cards"
    var sort: RFSortSpec?
    var order: [String]?
}

/// 命名视图注册表 `.rfviews.json`（桌面端专属多视图清单；active 为当前激活视图 id）。
struct RFNamedViewsFile: Codable {
    var version: Int = 1
    var active: String?
    var views: [RFNamedView]?
}

/// 目录级激活视图镜像 `.rfview.json`（与桌面 v0.12.7 同构：嵌套 sort）。
/// 解码宽容：兼容早期 iOS 写出的扁平 sortKey/sortDir。
struct RFDirectoryViewState: Codable {
    var version: Int = 1
    var view: String?    // "list" | "cards"
    var sort: RFSortSpec?
    var order: [String]?
}

extension RFDirectoryViewState {
    private enum CodingKeys: String, CodingKey {
        case version, view, sort, order, sortKey, sortDir
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 1
        view = try c.decodeIfPresent(String.self, forKey: .view)
        if let s = try c.decodeIfPresent(RFSortSpec.self, forKey: .sort) {
            sort = s
        } else {
            // 旧版扁平格式兜底
            sort = RFSortSpec(
                key: try c.decodeIfPresent(String.self, forKey: .sortKey),
                dir: try c.decodeIfPresent(String.self, forKey: .sortDir)
            )
        }
        order = try c.decodeIfPresent([String].self, forKey: .order)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(version, forKey: .version)
        try c.encodeIfPresent(view, forKey: .view)
        try c.encodeIfPresent(sort, forKey: .sort)
        try c.encodeIfPresent(order, forKey: .order)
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
    case duplicateEntry
    case projectMissing
    case unsafePath
    case unsupportedFile
    case searchFailed(String)

    var errorDescription: String? {
        switch self {
        case .invalidName: "请输入有效名称，且不要包含 /、\\ 或冒号。"
        case .duplicateProject: "同名项目已经存在，请换一个名称。"
        case .duplicateEntry: "同名条目已经存在，请换一个名称。"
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

/// v0.8.2：把项目图标渲染成 UIImage——SwiftUI Menu 里自定义字体字形会缺字（方框 ?），
/// 改成栅格化图片放进菜单即可正确显示。
enum ProjectIconRenderer {
    static func menuImage(icon: String?, systemImage: String?, size: CGFloat = 14) -> UIImage? {
        if let glyph = TablerIcons.character(icon),
           let font = UIFont(name: "tabler-icons", size: size) {
            let attributes: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: UIColor.label
            ]
            let string = NSAttributedString(string: glyph, attributes: attributes)
            let bounds = string.size()
            let canvas = CGSize(width: ceil(bounds.width) + 2, height: ceil(bounds.height) + 2)
            let renderer = UIGraphicsImageRenderer(size: canvas)
            let image = renderer.image { _ in string.draw(at: CGPoint(x: 1, y: 1)) }
            return image.withRenderingMode(.alwaysTemplate)
        }
        if let systemImage {
            return UIImage(systemName: systemImage)?.withRenderingMode(.alwaysTemplate)
        }
        return nil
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

// MARK: - Lucide 线性图标（与桌面 lucide-react 同款路径；用于底部工具条「问 AI」）

enum LucideIcons {
    /// bot-message-square（Lucide, ISC, 24×24）
    static let botMessageSquare: [String] = [
        "M12 6V2H8",
        "M15 11v2",
        "M2 12h2",
        "M20 12h2",
        "M20 16a2 2 0 0 1-2 2H8.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 4 20.286V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z",
        "M9 11v2",
    ]
}

struct LucideIconView: View {
    let paths: [String]
    var size: CGFloat = 18
    var lineWidth: CGFloat = 2.0

    var body: some View {
        LucideShape(pathData: paths)
            .stroke(style: StrokeStyle(lineWidth: lineWidth * size / 24, lineCap: .round, lineJoin: .round))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

struct LucideShape: Shape {
    let pathData: [String]

    func path(in rect: CGRect) -> Path {
        var p = Path()
        for d in pathData { SVGPathParser.parse(d, into: &p) }
        let k = min(rect.width, rect.height) / 24
        let scaled = p.applying(CGAffineTransform(scaleX: k, y: k))
        return scaled.applying(CGAffineTransform(translationX: rect.midX - 12 * k, y: rect.midY - 12 * k))
    }
}

/// 极简 SVG path 解析：支持 Lucide 图标用到的 M/L/H/V/A/Z（绝对 + 相对）。
enum SVGPathParser {
    static func parse(_ d: String, into path: inout Path) {
        let chars = Array(d)
        var i = 0
        let n = chars.count
        func skipSep() {
            while i < n, chars[i] == " " || chars[i] == "," || chars[i] == "\n" || chars[i] == "\t" || chars[i] == "\r" { i += 1 }
        }
        func number() -> CGFloat? {
            skipSep()
            var s = ""
            if i < n, chars[i] == "-" || chars[i] == "+" { s.append(chars[i]); i += 1 }
            var dot = false
            var exp = false
            while i < n {
                let c = chars[i]
                if c.isNumber { s.append(c); i += 1 }
                else if c == "." && !dot { dot = true; s.append(c); i += 1 }
                else if (c == "e" || c == "E") && !exp {
                    exp = true; s.append(c); i += 1
                    if i < n, chars[i] == "-" || chars[i] == "+" { s.append(chars[i]); i += 1 }
                } else { break }
            }
            return Double(s).map { CGFloat($0) }
        }
        func flag() -> Bool {
            skipSep()
            if i < n, chars[i] == "1" { i += 1; return true }
            if i < n, chars[i] == "0" { i += 1; return false }
            return false
        }
        var cmd: Character = "M"
        var cur = CGPoint.zero
        var start = CGPoint.zero
        while true {
            skipSep()
            if i >= n { break }
            let ch = chars[i]
            if ch.isLetter { cmd = ch; i += 1 }
            switch cmd {
            case "M", "m":
                guard let x = number(), let y = number() else { return }
                let pt = cmd == "m" ? CGPoint(x: cur.x + x, y: cur.y + y) : CGPoint(x: x, y: y)
                cur = pt; start = pt
                path.move(to: pt)
                cmd = cmd == "m" ? "l" : "L"
            case "L", "l":
                guard let x = number(), let y = number() else { return }
                let pt = cmd == "l" ? CGPoint(x: cur.x + x, y: cur.y + y) : CGPoint(x: x, y: y)
                path.addLine(to: pt); cur = pt
            case "H", "h":
                guard let x = number() else { return }
                let nx = cmd == "h" ? cur.x + x : x
                cur = CGPoint(x: nx, y: cur.y); path.addLine(to: cur)
            case "V", "v":
                guard let y = number() else { return }
                let ny = cmd == "v" ? cur.y + y : y
                cur = CGPoint(x: cur.x, y: ny); path.addLine(to: cur)
            case "A", "a":
                guard let rx = number(), let ry = number() else { return }
                _ = number() // x-axis rotation（本图标均为 0）
                let large = flag()
                let sweep = flag()
                guard let ex = number(), let ey = number() else { return }
                let end = cmd == "a" ? CGPoint(x: cur.x + ex, y: cur.y + ey) : CGPoint(x: ex, y: ey)
                addArc(into: &path, from: cur, rx: rx, ry: ry, large: large, sweep: sweep, to: end)
                cur = end
            case "Z", "z":
                path.closeSubpath(); cur = start
            default:
                return
            }
        }
    }

    private static func addArc(into path: inout Path, from p0: CGPoint, rx rxIn: CGFloat, ry ryIn: CGFloat, large: Bool, sweep: Bool, to p1: CGPoint) {
        var rx = abs(rxIn), ry = abs(ryIn)
        if rx == 0 || ry == 0 { path.addLine(to: p1); return }
        let dx = (p0.x - p1.x) / 2, dy = (p0.y - p1.y) / 2
        let lambda = (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry)
        if lambda > 1 { let s = sqrt(lambda); rx *= s; ry *= s }
        let rx2 = rx * rx, ry2 = ry * ry
        let num = max(0, rx2 * ry2 - rx2 * dy * dy - ry2 * dx * dx)
        let den = rx2 * dy * dy + ry2 * dx * dx
        let coef = (large == sweep ? -1.0 : 1.0) * sqrt(den == 0 ? 0 : num / den)
        let cxp = coef * rx * dy / ry
        let cyp = coef * -ry * dx / rx
        let cx = cxp + (p0.x + p1.x) / 2
        let cy = cyp + (p0.y + p1.y) / 2
        let a0 = atan2(p0.y - cy, p0.x - cx)
        let a1 = atan2(p1.y - cy, p1.x - cx)
        var delta = a1 - a0
        if sweep && delta < 0 { delta += 2 * .pi }
        if !sweep && delta > 0 { delta -= 2 * .pi }
        let steps = 12
        for k in 1...steps {
            let t = a0 + delta * CGFloat(k) / CGFloat(steps)
            path.addLine(to: CGPoint(x: cx + rx * cos(t), y: cy + ry * sin(t)))
        }
    }
}
