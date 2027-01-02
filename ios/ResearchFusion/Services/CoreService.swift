import Foundation
#if canImport(ResearchFusionCore)
import ResearchFusionCore
#endif

/// WebDAV、Zotero、SoMark 与 AI 均直接调用桌面 Rust work 函数的 C ABI 包装。
enum CoreService {
    private struct ErrorEnvelope: Decodable { let error: String? }
    private struct MigrateResearchDirResponse: Decodable { let migrated: Bool }

    private static func encode<T: Encodable>(_ value: T) throws -> String {
        let data = try JSONEncoder().encode(value)
        guard let text = String(data: data, encoding: .utf8) else { throw CoreServiceError.emptyResponse }
        return text
    }

    static func testWebDAV(configuration: WebDAVConfiguration) async throws -> [WebDAVEntry] {
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                let response: WebDAVTestResponse = try decode(rf_webdav_test_json(pointer))
                return response.entries ?? []
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func remoteProjects(configuration: WebDAVConfiguration) async throws -> [String] {
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                let response: RemoteProjectsResponse = try decode(rf_webdav_remote_projects_json(pointer))
                return response.projects ?? []
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func synchronize(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration
    ) async throws -> WebDAVSyncReport {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    let response: WebDAVSyncReport = try decode(rf_webdav_sync_json(rootPointer, jsonPointer))
                    return response
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func previewMirror(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration,
        mode: WebDAVMirrorMode
    ) async throws -> WebDAVSyncPreview {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try mode.rawValue.withCString { modePointer in
                        try decode(rf_webdav_mirror_preview_json(rootPointer, jsonPointer, modePointer))
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func executeMirror(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration,
        mode: WebDAVMirrorMode
    ) async throws -> WebDAVMirrorReport {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try mode.rawValue.withCString { modePointer in
                        try decode(rf_webdav_mirror_execute_json(rootPointer, jsonPointer, modePointer))
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.12.39 无感同步：只读检查（不写文件），自动同步据此决定是否安全搬运。
    static func syncCheck(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration
    ) async throws -> DavSyncCheckReport {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try decode(rf_webdav_sync_check_json(rootPointer, jsonPointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.12.39 无感同步：mode = push / pull / auto；holdPaths 是有未保存编辑的文件，
    /// 本轮拉取会跳过它们。auto 不会处理冲突、删除未决或首次同步。
    static func syncApply(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration,
        mode: String,
        holdPaths: [String] = []
    ) async throws -> DavSyncApplyReport {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        let holds = try encode(holdPaths)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try mode.withCString { modePointer in
                        try holds.withCString { holdsPointer in
                            try decode(rf_webdav_sync_apply_json(rootPointer, jsonPointer, modePointer, holdsPointer))
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.12.39：iOS 本地 git 快照。message 传空串走默认「快照 时间 · N 处改动」。
    static func gitSnapshot(
        project: ResearchProject,
        repository: ProjectRepository,
        message: String = ""
    ) async throws -> GitSnapshotStatus {
        let root = try repository.rootURL(for: project).path
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try message.withCString { messagePointer in
                    try decode(rf_git_snapshot_json(rootPointer, messagePointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func uploadSettings(
        configuration: WebDAVConfiguration,
        settings: SyncableSettings
    ) async throws -> SettingsUploadReceipt {
        let configurationJSON = try encode(configuration)
        let settingsJSON = try encode(settings)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try configurationJSON.withCString { configurationPointer in
                try settingsJSON.withCString { settingsPointer in
                    try decode(rf_settings_upload_json(configurationPointer, settingsPointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func downloadSettings(
        configuration: WebDAVConfiguration
    ) async throws -> SettingsDownloadResponse {
        let json = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                try decode(rf_settings_download_json(pointer))
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func paddleOCR(
        project: ResearchProject,
        repository: ProjectRepository,
        pdfRel: String,
        url: String,
        token: String
    ) async throws -> (md: String, json: String) {
        let root = try repository.rootURL(for: project).path
        let config = try encode(["url": url, "token": token])
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try pdfRel.withCString { pdfPointer in
                    try config.withCString { configPointer in
                        let response: PaddleOCRResponse = try decode(
                            rf_paddle_ocr_doc_json(rootPointer, pdfPointer, configPointer)
                        )
                        guard let md = response.md else {
                            throw CoreServiceError.remote(response.error ?? "PaddleOCR 识别失败。")
                        }
                        return (md, response.json ?? "")
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func proofreadNote(
        project: ResearchProject,
        repository: ProjectRepository,
        pdfRel: String,
        ocrMd: String,
        configuration: LlmConfiguration
    ) async throws -> String {
        let root = try repository.rootURL(for: project).path
        let configJSON = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try pdfRel.withCString { pdfPointer in
                    try ocrMd.withCString { mdPointer in
                        try configJSON.withCString { configPointer in
                            let response: ProofreadResponse = try decode(
                                rf_note_proofread_json(rootPointer, pdfPointer, mdPointer, configPointer)
                            )
                            guard let markdown = response.markdown else {
                                throw CoreServiceError.remote(response.error ?? "AI 校对失败。")
                            }
                            return markdown
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func structureNote(
        project: ResearchProject,
        repository: ProjectRepository,
        mdRel: String,
        configuration: LlmConfiguration
    ) async throws -> String {
        let root = try repository.rootURL(for: project).path
        let configJSON = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try mdRel.withCString { mdPointer in
                    try configJSON.withCString { configPointer in
                        let response: StructureResponse = try decode(
                            rf_note_structure_json(rootPointer, mdPointer, configPointer)
                        )
                        guard let summary = response.summary else {
                            throw CoreServiceError.remote(response.error ?? "AI 结构化失败。")
                        }
                        return summary
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func saveCover(project: ResearchProject, repository: ProjectRepository, dataUrl: String) async throws -> String {
        let root = try repository.rootURL(for: project).path
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try dataUrl.withCString { dataPointer in
                    let response: CoverResponse = try decode(rf_cover_save_base64_json(rootPointer, dataPointer))
                    guard let rel = response.rel else { throw CoreServiceError.remote(response.error ?? "封面保存失败。") }
                    return rel
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func clearCover(project: ResearchProject, repository: ProjectRepository) async throws {
        let root = try repository.rootURL(for: project).path
        try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            try root.withCString { pointer in
                let response: CoverResponse = try decode(rf_cover_clear_json(pointer))
                if let error = response.error { throw CoreServiceError.remote(error) }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func generateCover(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: ImageGenConfiguration,
        prompt: String
    ) async throws -> String {
        let root = try repository.rootURL(for: project).path
        let configJSON = try encode(configuration)
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try configJSON.withCString { configPointer in
                    try prompt.withCString { promptPointer in
                        let response: CoverResponse = try decode(
                            rf_cover_generate_ai_json(rootPointer, configPointer, promptPointer)
                        )
                        guard let rel = response.rel else { throw CoreServiceError.remote(response.error ?? "封面生成失败。") }
                        return rel
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func zoteroItems(configuration: ZoteroConfiguration) async throws -> [ZoteroItem] {
        // v0.6.20：附上限速缓存文件路径——核心用 If-Modified-Since-Version 条件请求，
        // 库未变化（304）直接用缓存构建，大库秒开；v0.6.21：再附连接日志路径
        let json = try injectZoteroExtras(into: encode(configuration), cache: true)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                let response: ZoteroListResponse = try decode(rf_zotero_list_json(pointer))
                return response.items ?? []
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// 往 Zotero 请求 payload 注入缓存路径（仅列表）与连接日志路径
    private static func injectZoteroExtras(into json: String, cache: Bool) throws -> String {
        guard let data = json.data(using: .utf8),
              var payload = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return json
        }
        if cache {
            payload["cachePath"] = zoteroListCachePath()
        }
        payload["logPath"] = zoteroApiLogPath()
        guard let merged = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: merged, encoding: .utf8) else {
            return json
        }
        return text
    }

    /// v0.6.20：在线库列表缓存文件（Application Support 下；损坏或读取失败时核心自动回退全量拉取）
    private static func zoteroListCachePath() -> String {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("zotero-list-cache.json").path
    }

    /// v0.6.21：Zotero 连接诊断日志（每次请求的 URL/状态/耗时/重试，不含 API Key；超 512KB 自动截断）
    static func zoteroApiLogPath() -> String {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("zotero-api.log").path
    }

    /// v0.6.0：@引文查 Zotero（Web API，与桌面悬停查询同口径）；未命中返回 nil
    static func zoteroLookup(configuration: ZoteroConfiguration, slug: String) async throws -> ZoteroItem? {
        let json = try injectZoteroExtras(into: encode(configuration), cache: false)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { configPointer in
                try slug.withCString { slugPointer in
                    let response: ZoteroLookupResponse = try decode(
                        rf_zotero_lookup_json(configPointer, slugPointer)
                    )
                    return response.item
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.6.0：LLM 短标题（失败返回 nil，调用方回退 # 标题或跳过重命名）
    static func noteShortTitle(
        project: ResearchProject,
        repository: ProjectRepository,
        mdRel: String,
        configuration: LlmConfiguration
    ) async -> String? {
        guard let root = try? repository.rootURL(for: project).path else { return nil }
        let configJSON = (try? encode(configuration)) ?? ""
        return await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            return root.withCString { rootPointer in
                mdRel.withCString { mdPointer in
                    configJSON.withCString { configPointer in
                        guard let pointer = rf_note_title_json(rootPointer, mdPointer, configPointer) else { return nil }
                        defer { rf_free_string(pointer) }
                        guard let text = String(validatingUTF8: pointer) else { return nil }
                        guard let data = text.data(using: .utf8),
                              let response = try? JSONDecoder().decode(NoteTitleResponse.self, from: data) else { return nil }
                        return response.title
                    }
                }
            }
            #else
            return nil
            #endif
        }.value
    }

    /// v0.6.0：笔记目录按「YY-MM-DD-短标题」改名；返回新 md 相对路径，无需改名返回 nil
    static func renameNoteDated(
        project: ResearchProject,
        repository: ProjectRepository,
        mdRel: String,
        shortTitle: String?
    ) async throws -> String? {
        let root = try repository.rootURL(for: project).path
        let titleJSON: String
        if let shortTitle, let encoded = try? encode(shortTitle) {
            titleJSON = encoded
        } else {
            titleJSON = "null"
        }
        return try await Task.detached(priority: .utility) {
            #if canImport(ResearchFusionCore)
            try root.withCString { rootPointer in
                try mdRel.withCString { mdPointer in
                    try titleJSON.withCString { titlePointer in
                        let response: RenameDatedResponse = try decode(
                            rf_note_rename_dated_json(rootPointer, mdPointer, titlePointer)
                        )
                        return response.rel
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// 文本保存与桌面 proj_write 同口径；notes/ 笔记会同步块引用到 front matter refs。
    static func saveText(
        project: ResearchProject,
        file: FileNode,
        repository: ProjectRepository,
        content: String
    ) async throws -> String {
        let root = try repository.rootURL(for: project).path
        let relativePath = file.relativePath
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try relativePath.withCString { relativePointer in
                    try content.withCString { contentPointer in
                        let response: TextSaveResponse = try decode(
                            rf_text_save_json(rootPointer, relativePointer, contentPointer)
                        )
                        return response.content
                    }
                }
            }
            #else
            try repository.writeText(project: project, file: file, content: content)
            return content
            #endif
        }.value
    }

    /// 单篇或全库补标签；relativePath 为 nil 时扫描全项目，使用桌面共享 engine 算法。
    static func backfillBlockLabels(
        project: ResearchProject,
        repository: ProjectRepository,
        relativePath: String? = nil
    ) async throws -> LabelBackfillStats {
        let root = try repository.rootURL(for: project).path
        let relativePath = relativePath ?? ""
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try relativePath.withCString { relativePointer in
                    try decode(rf_blocks_label_backfill_json(rootPointer, relativePointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func importZotero(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: ZoteroConfiguration,
        key: String
    ) async throws -> ZoteroImportResult {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try key.withCString { keyPointer in
                        let response: ZoteroImportResult = try decode(
                            rf_zotero_import_json(rootPointer, jsonPointer, keyPointer)
                        )
                        return response
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.6.14：列出 WebDAV 上 Zotero 备份的附件 zip（不经 Zotero Web API）
    static func zoteroDavItems(configuration: ZoteroConfiguration) async throws -> [ZoteroDavItem] {
        let json = try encode(configuration)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                let response: ZoteroDavListResponse = try decode(rf_zotero_dav_list_json(pointer))
                return response.items ?? []
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.6.14：从 WebDAV 备份直接导入一条附件 zip（path 来自 zoteroDavItems）
    static func importZoteroDav(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: ZoteroConfiguration,
        path: String
    ) async throws -> ZoteroImportResult {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    try path.withCString { pathPointer in
                        let response: ZoteroImportResult = try decode(
                            rf_zotero_dav_import_json(rootPointer, jsonPointer, pathPointer)
                        )
                        return response
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func convertPDF(
        project: ResearchProject,
        file: FileNode,
        repository: ProjectRepository,
        configuration: OXRConfiguration
    ) async throws -> PDFConvertResult {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        let relativePath = file.relativePath
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try relativePath.withCString { relativePointer in
                    try json.withCString { jsonPointer in
                        let response: PDFConvertResult = try decode(
                            rf_pdf_convert_json(rootPointer, relativePointer, jsonPointer)
                        )
                        return response
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func chat(
        project: ResearchProject,
        repository: ProjectRepository,
        request: AgentRequest
    ) async throws -> AgentResponse {
        let root = try repository.rootURL(for: project).path
        let json = try encode(request)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try root.withCString { rootPointer in
                try json.withCString { jsonPointer in
                    let response: AgentResponse = try decode(rf_agent_chat_json(rootPointer, jsonPointer))
                    if response.kind == "error" {
                        throw CoreServiceError.remote(response.message ?? "AI 调用失败。")
                    }
                    return response
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    // MARK: - v0.9.1：iPad 选区工具条 / 笔记抽屉（与桌面共用 Rust 数据源）

    /// v0.9.1：Proof Audit——与桌面 audit.rs 共用六维审计与证据锚点，结果只进入提案箱。
    static func proofAudit(
        rootPath: String,
        rel: String,
        focus: String?
    ) async throws -> ReaderProposalSummary {
        let config = AppSettings.llmConfiguration
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try config.baseUrl.withCString { basePointer in
                        try config.apiKey.withCString { keyPointer in
                            try config.model.withCString { modelPointer in
                                if let focus, !focus.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    return try focus.withCString { focusPointer in
                                        try decode(rf_proof_audit_json(
                                            rootPointer, relPointer, focusPointer,
                                            basePointer, keyPointer, modelPointer
                                        ))
                                    }
                                }
                                return try decode(rf_proof_audit_json(
                                    rootPointer, relPointer, nil,
                                    basePointer, keyPointer, modelPointer
                                ))
                            }
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerNoteDrawer(rootPath: String, rel: String) async throws -> ReaderNoteDrawerData {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try decode(rf_note_drawer_json(rootPointer, relPointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.13.13：启动时把项目内旧 `_research/` 迁到 `.research/`（与桌面共享 Rust 实现）。
    static func migrateResearchDirectory(rootPath: String) -> Bool {
        #if canImport(ResearchFusionCore)
        return (try? rootPath.withCString { pointer -> Bool in
            let response: MigrateResearchDirResponse = try decode(rf_migrate_research_dir_json(pointer))
            return response.migrated
        }) ?? false
        #else
        return false
        #endif
    }

    static func readerHighlights(rootPath: String, rel: String) async throws -> [ReaderHighlight] {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try decode(rf_highlights_json(rootPointer, relPointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// 供 WKWebView 的 rfReaderAction 直接回传 JSON；Web 侧统一 JSON.parse。
    static func readerHighlightsJSON(rootPath: String, rel: String) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try takeJSON(rf_highlights_json(rootPointer, relPointer))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerAddHighlightJSON(
        rootPath: String, rel: String, quote: String, color: String, locatorJSON: String = ""
    ) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try quote.withCString { quotePointer in
                        try color.withCString { colorPointer in
                            try locatorJSON.withCString { locatorPointer in
                                try takeJSON(rf_add_highlight_color_json(
                                    rootPointer, relPointer, quotePointer, colorPointer, locatorPointer
                                ))
                            }
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerSetHighlightColorJSON(rootPath: String, rel: String, quote: String, color: String) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try quote.withCString { quotePointer in
                        try color.withCString { colorPointer in
                            try takeJSON(rf_set_highlight_color_json(rootPointer, relPointer, quotePointer, colorPointer))
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerRemoveHighlightJSON(rootPath: String, rel: String, quote: String) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try quote.withCString { quotePointer in
                        try takeJSON(rf_remove_highlight_json(rootPointer, relPointer, quotePointer))
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerParagraphNoteAddJSON(
        rootPath: String,
        rel: String,
        anchor: String,
        quote: String,
        comment: String
    ) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try rel.withCString { relPointer in
                    try anchor.withCString { anchorPointer in
                        try quote.withCString { quotePointer in
                            try comment.withCString { commentPointer in
                                try takeJSON(rf_paragraph_note_add_json(
                                    rootPointer, relPointer, anchorPointer, quotePointer, commentPointer, nil
                                ))
                            }
                        }
                    }
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func readerDecideProposal(rootPath: String, id: String, accept: Bool) async throws -> String {
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try rootPath.withCString { rootPointer in
                try id.withCString { idPointer in
                    try takeJSON(rf_proposal_decide_json(rootPointer, idPointer, accept ? 1 : 0))
                }
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.9.19: 桌面 v0.15.0 的参考文献多源核验；只走 Crossref / OpenAlex / arXiv / PubMed / DataCite。
    static func citationVerify(references: [String]) async throws -> CitationVerifyResult {
        let json = try encode(references)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                try decode(rf_citation_verify_json(pointer))
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    /// v0.9.19: 桌面 v0.16.0 的问题驱动多轮检索；llm 为 nil 时仍会做本地查询规划与理由评分。
    static func litSearchSmart(
        query: String,
        budget: String = "balanced",
        limit: Int = 10,
        llm: LlmConfiguration? = nil
    ) async throws -> SmartLitSearchResult {
        let request = SmartLitSearchRequest(
            query: query,
            limit: limit,
            budget: budget,
            sources: nil,
            llm: llm?.isConfigured == true ? llm : nil
        )
        let json = try encode(request)
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                try decode(rf_lit_search_smart_json(pointer))
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    #if canImport(ResearchFusionCore)
    private static func decode<T: Decodable>(_ pointer: UnsafeMutablePointer<CChar>?) throws -> T {
        guard let pointer else { throw CoreServiceError.emptyResponse }
        defer { rf_free_string(pointer) }
        let data = Data(bytes: pointer, count: strlen(pointer))
        let envelope = try JSONDecoder().decode(ErrorEnvelope.self, from: data)
        if let error = envelope.error { throw CoreServiceError.remote(error) }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private static func takeJSON(_ pointer: UnsafeMutablePointer<CChar>?) throws -> String {
        guard let pointer else { throw CoreServiceError.emptyResponse }
        defer { rf_free_string(pointer) }
        return String(cString: pointer)
    }
    #endif
}
