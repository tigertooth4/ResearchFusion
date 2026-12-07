import Foundation
#if canImport(ResearchFusionCore)
import ResearchFusionCore
#endif

/// WebDAV、Zotero、SoMark 与 AI 均直接调用桌面 Rust work 函数的 C ABI 包装。
enum CoreService {
    private struct ErrorEnvelope: Decodable { let error: String? }

    private static func encode<T: Encodable>(_ value: T) throws -> String {
        let data = try JSONEncoder().encode(value)
        guard let text = String(data: data, encoding: .utf8) else { throw CoreServiceError.emptyResponse }
        return text
    }

    static func testWebDAV(configuration: WebDAVConfiguration) async throws -> [WebDAVEntry] {
        let json = try encode(configuration)
        return try await Task.detached(priority: .userInitiated) {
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

    static func synchronize(
        project: ResearchProject,
        repository: ProjectRepository,
        configuration: WebDAVConfiguration
    ) async throws -> WebDAVSyncReport {
        let root = try repository.rootURL(for: project).path
        let json = try encode(configuration)
        return try await Task.detached(priority: .userInitiated) {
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
        return try await Task.detached(priority: .userInitiated) {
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
        return try await Task.detached(priority: .userInitiated) {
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

    static func uploadSettings(
        configuration: WebDAVConfiguration,
        settings: SyncableSettings
    ) async throws -> SettingsUploadReceipt {
        let configurationJSON = try encode(configuration)
        let settingsJSON = try encode(settings)
        return try await Task.detached(priority: .userInitiated) {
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
        return try await Task.detached(priority: .userInitiated) {
            #if canImport(ResearchFusionCore)
            return try json.withCString { pointer in
                try decode(rf_settings_download_json(pointer))
            }
            #else
            throw CoreServiceError.unavailable
            #endif
        }.value
    }

    static func zoteroItems(configuration: ZoteroConfiguration) async throws -> [ZoteroItem] {
        let json = try encode(configuration)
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

    #if canImport(ResearchFusionCore)
    private static func decode<T: Decodable>(_ pointer: UnsafeMutablePointer<CChar>?) throws -> T {
        guard let pointer else { throw CoreServiceError.emptyResponse }
        defer { rf_free_string(pointer) }
        let data = Data(bytes: pointer, count: strlen(pointer))
        let envelope = try JSONDecoder().decode(ErrorEnvelope.self, from: data)
        if let error = envelope.error { throw CoreServiceError.remote(error) }
        return try JSONDecoder().decode(T.self, from: data)
    }
    #endif
}
