import Foundation

struct WebDAVConfiguration: Codable, Sendable {
    var url: String
    var user: String
    var pass: String
}

struct ZoteroConfiguration: Codable, Sendable {
    var apiKey: String
    var userId: String
    var webdavUrl: String
    var webdavUser: String
    var webdavPass: String
}

struct OXRConfiguration: Codable, Sendable {
    var oxrUrl: String
    var oxrKey: String
}

struct LlmConfiguration: Codable, Sendable {
    var baseUrl: String
    var apiKey: String
    var model: String

    var isConfigured: Bool {
        !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !apiKey.isEmpty
            && !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

struct ImageGenConfiguration: Codable, Sendable {
    var baseUrl: String
    var apiKey: String
    var model: String
}

struct WebDAVEntry: Decodable, Identifiable, Hashable {
    let href: String
    let isDir: Bool
    let size: UInt64
    let mtimeMs: Int64
    var id: String { href }
}

struct WebDAVTestResponse: Decodable {
    let entries: [WebDAVEntry]?
    let error: String?
}

struct RemoteProjectsResponse: Decodable {
    let projects: [String]?
    let error: String?
}

struct WebDAVSyncReport: Decodable {
    let pushed: [String]
    let pulled: [String]
    let conflicts: [String]
    let skippedDeletes: [String]
    let unchanged: Int
    let dirsCreated: [String]
    let error: String?

    var summary: String {
        "上传 \(pushed.count) · 拉取 \(pulled.count) · 冲突 \(conflicts.count) · 未变 \(unchanged) · 新建目录 \(dirsCreated.count)"
    }
}

enum WebDAVMirrorMode: String, Codable, Sendable, Identifiable {
    case mirrorLocal
    case mirrorRemote

    var id: String { rawValue }
    var title: String {
        switch self {
        case .mirrorLocal: "以本地为准"
        case .mirrorRemote: "以远端为准"
        }
    }
    var actionTitle: String {
        switch self {
        case .mirrorLocal: "确认覆盖远端"
        case .mirrorRemote: "确认覆盖本地"
        }
    }
}

struct WebDAVSyncPreview: Decodable, Identifiable {
    let mode: WebDAVMirrorMode
    let remoteDir: String
    let localFiles: Int
    let remoteFiles: Int
    let uploads: [String]
    let downloads: [String]
    let deleteRemote: [String]
    let moveToTrash: [String]
    let unchanged: Int
    let blocked: Bool
    let blockReason: String?
    let error: String?

    var id: String { mode.rawValue }
    var deletionCount: Int {
        mode == .mirrorLocal ? deleteRemote.count : moveToTrash.count
    }
    var changeCount: Int {
        uploads.count + downloads.count + deletionCount
    }
}

struct WebDAVMirrorReport: Decodable {
    let mode: WebDAVMirrorMode
    let pushed: [String]
    let pulled: [String]
    let deletedRemote: [String]
    let movedToTrash: [String]
    let unchanged: Int
    let dirsCreated: [String]
    let error: String?

    var summary: String {
        "上传 \(pushed.count) · 拉取 \(pulled.count) · 删除远端 \(deletedRemote.count) · 移入回收站 \(movedToTrash.count) · 未变 \(unchanged)"
    }
}

/// v0.12.39 无感同步：只读检查报告（与桌面 `dav_sync_check` 同一份 Rust 类型）。
struct DavSyncCheckReport: Decodable {
    let remoteDir: String
    let firstSync: Bool
    let baselineFiles: Int
    let localFiles: Int
    let remoteFiles: Int
    let inSync: Int
    let localNewer: [String]
    let remoteNewer: [String]
    let conflicts: [String]
    let localOnly: [String]
    let remoteOnly: [String]
    let remoteMissing: [String]
    let localMissing: [String]
    let unknown: [String]
    let hashed: Int

    /// 可以无歧义自动执行的方向（推送本地较新/新增；拉取远端较新/新增）。
    var pushableCount: Int { localNewer.count + localOnly.count }
    var pullableCount: Int { remoteNewer.count + remoteOnly.count }

    /// 冲突、删除未决、首次同步不清楚去向——自动同步永不擅自处理。
    var pendingCount: Int {
        conflicts.count + remoteMissing.count + localMissing.count + unknown.count
    }

    var isInSync: Bool {
        localNewer.isEmpty && remoteNewer.isEmpty && localOnly.isEmpty && remoteOnly.isEmpty
            && pendingCount == 0
    }

    /// 只自动做安全方向：推送、拉取，或二者同时指向不同文件的安全混合。
    var canAutoApply: Bool { pushableCount + pullableCount > 0 && firstSync == false && pendingCount == 0 }

    var pendingText: String {
        var parts: [String] = []
        if !conflicts.isEmpty { parts.append("冲突 \(conflicts.count)") }
        if !remoteMissing.isEmpty { parts.append("远端缺失 \(remoteMissing.count)") }
        if !localMissing.isEmpty { parts.append("本地缺失 \(localMissing.count)") }
        if firstSync && !unknown.isEmpty { parts.append("首次同步待选方向 \(unknown.count)") }
        return parts.joined(separator: " · ")
    }
}

/// v0.12.39 无感同步：逐文件推进的结果。
struct DavSyncApplyReport: Decodable {
    let mode: String
    let pushed: [String]
    let pulled: [String]
    let backedUp: [String]
    let skippedConflicts: [String]
    let skippedMissing: [String]
    let skippedChanged: [String]
    let skippedDirty: [String]
    let errors: [String]
    let firstSync: Bool
    let unchanged: Int

    var summary: String {
        "上传 \(pushed.count) · 拉取 \(pulled.count) · 未变 \(unchanged)"
    }
}

/// iOS 内嵌 libgit2 返回的状态（字段与桌面 GitStatus 相同）。
struct GitSnapshotStatus: Decodable, Equatable {
    let available: Bool
    let dirty: Bool
    let lastSnapshotAt: String?
    let totalCommits: Int
    let currentBranch: String
}

/// 库级同步的一行结果（LibraryStore.performLibrarySync 返回）。
struct ProjectSyncLine: Identifiable {
    let projectID: UUID
    let text: String
    var id: UUID { projectID }
}

/// 可跨设备迁移的应用设置；故意不包含 WebDAV 地址、账号或密码。
struct SyncableSettings: Codable, Sendable {
    let schemaVersion: Int
    let appearance: String
    let oxrUrl: String
    let oxrApiKey: String
    let zoteroUserId: String
    let zoteroApiKey: String
    let llmBaseUrl: String
    let llmModel: String
    let llmApiKey: String
    let cseCx: String
    let cseApiKey: String
    let imageBaseUrl: String?
    let imageApiKey: String?
    let imageModel: String?
    let paddleApiUrl: String?
    let paddleApiKey: String?
}

struct SettingsUploadReceipt: Decodable {
    let path: String
    let bytes: Int
    let error: String?
}

struct SettingsDownloadResponse: Decodable {
    let path: String
    let settings: SyncableSettings
    let error: String?
}

struct ProofreadResponse: Decodable {
    let markdown: String?
    let error: String?
}

struct StructureResponse: Decodable {
    let summary: String?
    let error: String?
}

/// v0.6.0：@引文查 Zotero / LLM 短标题 / 日期化改名 的响应封装
struct ZoteroLookupResponse: Decodable {
    let item: ZoteroItem?
}

struct NoteTitleResponse: Decodable {
    let title: String?
}

struct RenameDatedResponse: Decodable {
    let rel: String?
}

struct TextSaveResponse: Decodable {
    let content: String
}

struct LabelBackfillStats: Decodable {
    let labeled: Int
    let autoLabeled: Int
    let alreadyLabeled: Int
    let collision: Int
    let relabeled: Int

    var summary: String {
        let changed = labeled + relabeled
        guard changed > 0 else { return "所有定理块标签均已完整，无需修改" }
        return "已补标签 \(labeled) 处、迁移旧编号 \(relabeled) 处（auto 兜底 \(autoLabeled) 处）"
    }
}

struct PaddleOCRResponse: Decodable {
    let md: String?
    let json: String?
    let error: String?
}

struct CoverResponse: Decodable {
    let rel: String?
    let error: String?
}

struct ZoteroItem: Decodable, Identifiable, Hashable {
    let key: String
    let title: String
    let year: String
    let creators: String
    let itemType: String
    let pdfKey: String?
    let pdfName: String?
    /// v0.6.19：期刊/会议/书名（期刊论文取 publicationTitle，会议退 proceedingsTitle，书章退 bookTitle）
    let publicationTitle: String?
    /// v0.6.19：DOI，列表可搜索
    let doi: String?
    var id: String { key }
}

struct ZoteroListResponse: Decodable {
    let items: [ZoteroItem]?
    let error: String?
}

struct ZoteroImportResult: Decodable {
    let slug: String
    let relDir: String
    let relPaper: String
    let relBib: String
    let already: Bool
    let error: String?
}

/// v0.6.14：WebDAV Zotero 备份里的一条附件 zip（不经 Zotero Web API，无标题元数据）
struct ZoteroDavItem: Decodable, Identifiable, Hashable {
    let key: String
    let path: String
    let size: Int64
    let mtimeMs: Int64
    /// v0.6.18：列表时经 Range 请求探得的 zip 内 PDF 文件名（探不到为 nil，界面回退显示 key）
    let pdfName: String?
    var id: String { path }
    /// 列表主标题：有 PDF 文件名则去扩展名显示（Zotero 默认命名即「作者 - 年份 - 标题」），否则回退附件 key
    var displayTitle: String {
        if let pdfName {
            var stem = pdfName
            if stem.lowercased().hasSuffix(".pdf") { stem = String(stem.dropLast(4)) }
            let trimmed = stem.trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty { return trimmed }
        }
        return key
    }
}

struct ZoteroDavListResponse: Decodable {
    let items: [ZoteroDavItem]?
    let error: String?
}

struct PDFConvertResult: Decodable {
    let mdPath: String
    let pages: UInt32
    let images: Int
    let textChars: Int
    let jsonRel: String?
    let imageRel: String?
    let error: String?
}

struct AgentPendingAction: Codable, Identifiable, Hashable {
    let id: Int
    let tool: String
    let title: String
    let detail: String
}

struct AgentApproval: Codable {
    let id: Int
    var approve: Bool
    var note: String?
}

struct AgentRequest: Encodable {
    let baseUrl: String
    let apiKey: String
    let model: String
    let cseKey: String
    let cseCx: String
    let state: String?
    let message: String?
    let approvals: [AgentApproval]?
    let mode: String
}

struct AgentResponse: Decodable {
    let kind: String
    let state: String
    let answer: String?
    let pending: [AgentPendingAction]?
    let message: String?
    let error: String?
}

enum AgentMessageRole: String, Codable {
    case user
    case assistant
}

struct AgentMessage: Codable, Identifiable, Hashable {
    var id: UUID
    var role: AgentMessageRole
    var content: String
    var createdAt: Date

    init(id: UUID = UUID(), role: AgentMessageRole, content: String, createdAt: Date = .now) {
        self.id = id
        self.role = role
        self.content = content
        self.createdAt = createdAt
    }
}

struct AgentSession: Codable, Identifiable {
    var id: UUID
    var title: String
    var createdAt: Date
    var updatedAt: Date
    var state: String?
    var messages: [AgentMessage]
    var pending: [AgentPendingAction]

    init(id: UUID = UUID(), title: String, createdAt: Date = .now) {
        self.id = id
        self.title = title
        self.createdAt = createdAt
        self.updatedAt = createdAt
        self.state = nil
        self.messages = []
        self.pending = []
    }
}

// MARK: - OCR 质检 sidecar（桌面写 .rfocr.json，iOS 只读展示）

struct OcrHealthSidecar: Decodable {
    struct WarningItem: Decodable, Identifiable {
        let code: String
        let page: Int?
        let detail: String?
        var id: String { "\(code)-\(page ?? 0)-\(detail ?? "")" }
    }

    struct Coverage: Decodable {
        struct Page: Decodable { let page: Int; let ratio: Double }
        let overall: Double?
        let pages: [Page]?
    }

    struct Pdf: Decodable {
        let pages: Int?
        let hasTextLayer: Bool?
    }

    struct Structure: Decodable {
        let headings: Int?
        let paragraphs: Int?
        let formulas: Int?
        let tables: Int?
        let figureCaptions: Int?
    }

    struct Provider: Decodable {
        let source: String?
        let total: Int?
        let pages: Int?
        let withBbox: Int?
    }

    struct Order: Decodable {
        let pagesChecked: Int?
        let twoColumnPages: Int?
        let backwardJumps: Int?
    }

    struct Captions: Decodable {
        struct Brief: Decodable, Identifiable {
            let kind: String?
            let label: Int?
            let page: Int?
            let block: String?
            let reason: String?
            var id: String { block ?? "\(kind ?? "")-\(label ?? 0)-\(page ?? 0)" }
        }
        let figures: Int?
        let tables: Int?
        let matched: Int?
        let unmatched: [Brief]?
        let objects: Int?
        let objectsWithoutCaption: Int?
    }

    struct Chrome: Decodable {
        let headerFooterBlocks: Int?
        let repeated: [String]?
        let leftovers: [String]?
    }

    let status: String?
    let updatedAt: String?
    let pdf: Pdf?
    let coverage: Coverage?
    let structure: Structure?
    let provider: Provider?
    let order: Order?
    let captions: Captions?
    let chrome: Chrome?
    let warnings: [WarningItem]?
}

struct AgentChatRoute: Identifiable, Hashable {
    let project: ResearchProject
    let sessionID: UUID
    let title: String
    let updatedAt: Date

    var id: String { "\(project.id.uuidString)::\(sessionID.uuidString)" }
}

// v0.9.1：iPad 阅读侧复用桌面 NoteCard / 提案箱 / 选区 EvidenceRef（Rust 共享核心一次返回）。
struct ReaderNoteCard: Decodable {
    let noteRel: String
    let entry: String
    let anchor: String?
    let anchorLabel: String
    let drifted: Bool
    let excerpt: String

    enum CodingKeys: String, CodingKey {
        case noteRel = "note_rel"
        case entry, anchor
        case anchorLabel = "anchor_label"
        case drifted, excerpt
    }
}

struct ReaderNoteMeta: Decodable {
    let type: String?
    let status: String?
    let title: String?
    let answered: Bool?
}

struct ReaderProposalSummary: Decodable, Identifiable {
    let id: String
    let status: String
    let kind: String
    let targetRel: String
    let diff: String
    let created: Int64
    let latestDiff: String?

    enum CodingKeys: String, CodingKey {
        case id, status, kind, diff, created
        case targetRel = "target_rel"
        case latestDiff = "latest_diff"
    }
}

struct ReaderNoteDrawerData: Decodable {
    let notes: [ReaderNoteCard]
    let metas: [String: ReaderNoteMeta]
    let proposals: [ReaderProposalSummary]
}

struct ReaderHighlight: Decodable {
    let quote: String
    let color: String?
    let type: String?
    let ok: Bool?
}

struct ReaderHighlightUpdate: Decodable {
    let added: Bool
    let highlights: [ReaderHighlight]
}

struct ReaderParagraphNoteResult: Decodable {
    let noteRel: String
    let anchor: String

    enum CodingKeys: String, CodingKey {
        case noteRel = "note_rel"
        case anchor
    }
}

// MARK: - v0.9.19: 桌面 v0.15.0 citation verification / v0.16.0 smart literature search

struct CitationFieldCheck: Decodable, Sendable {
    let field: String
    let cited: String
    let found: String
    let status: String
    let note: String?
}

struct CitationLookupCheck: Decodable, Sendable {
    let source: String
    let via: String
    let query: String
    let status: String
    let count: Int
    let note: String?
}

struct ParsedReference: Decodable, Sendable {
    let style: String
    let title: String
    let authors: String
    let year: String
    let venue: String
    let doi: String
    let arxiv: String
    let pmid: String
    let volume: String
    let issue: String
    let pages: String
    let publisher: String
    let isbn: String
    let kind: String
    let uncertain: Bool
}

struct CitationCandidate: Decodable, Sendable {
    let sources: [String]
    let via: [String]
    let title: String
    let authors: String
    let year: String
    let venue: String
    let volume: String
    let issue: String
    let pages: String
    let publisher: String
    let doi: String
    let arxiv: String
    let pmid: String
    let kind: String
    let url: String
    let titleSimilarity: Double
    let strongMatch: Bool
    let fields: [CitationFieldCheck]
    let matchedFields: [String]
    let differences: [String]
    let missing: [String]
}

struct ReferenceVerification: Decodable, Sendable {
    let row: Int
    let raw: String
    let parsed: ParsedReference
    let verdict: String
    let summary: String
    let issues: [String]
    let candidates: [CitationCandidate]
    let checks: [CitationLookupCheck]
}

struct CitationVerifyResult: Decodable, Sendable {
    let total: Int
    let verified: Int
    let needsReview: Int
    let notFound: Int
    let references: [ReferenceVerification]
}

struct RankedLitHit: Decodable, Sendable {
    let source: String
    let id: String
    let title: String
    let authors: String
    let year: String
    let venue: String
    let url: String
    let doi: String
    let abstractText: String
    let citedBy: UInt64?
    let score: Double
    let reasons: [String]
}

struct LitSearchStep: Decodable, Sendable {
    let iteration: Int
    let action: String
    let query: String
    let purpose: String
    let resultCount: Int
    let added: Int
    let total: Int
}

struct SmartLitSearchResult: Decodable, Sendable {
    let hits: [RankedLitHit]
    let steps: [LitSearchStep]
    let errors: [String]
    let notes: [String]
    let sources: [String]
    let budget: String
    let usedLlm: Bool
    let candidateCount: Int
}

struct SmartLitSearchRequest: Encodable {
    let query: String
    let limit: Int
    let budget: String
    let sources: [String]?
    let llm: LlmConfiguration?
}

enum CoreServiceError: LocalizedError {
    case unavailable
    case emptyResponse
    case remote(String)

    var errorDescription: String? {
        switch self {
        case .unavailable:
            "此功能需要 Rust 共享核心。请先在 Mac 上运行 ios/scripts/build-rust.sh，再用 Xcode 编译。"
        case .emptyResponse:
            "共享核心未返回结果。"
        case .remote(let message):
            message
        }
    }
}
