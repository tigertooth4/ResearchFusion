import Foundation

/// 非敏感连接信息放 UserDefaults；密码与 API Key 统一走 KeychainStore。
enum AppSettings {
    private enum Key {
        static let webdavURL = "rf.webdav.url"
        static let webdavUser = "rf.webdav.user"
        static let oxrURL = "rf.oxr.url"
        static let zoteroUserID = "rf.zotero.userID"
        static let llmBaseURL = "rf.llm.baseURL"
        static let llmModel = "rf.llm.model"
        static let cseCX = "rf.cse.cx"
        static let imageBaseURL = "rf.image.baseURL"
        static let imageModel = "rf.image.model"
        static let paddleURL = "rf.paddle.url"
    }

    private enum Secret {
        static let webdavPassword = "webdav.password"
        static let oxrAPIKey = "oxr.apiKey"
        static let zoteroAPIKey = "zotero.apiKey"
        static let llmAPIKey = "llm.apiKey"
        static let cseAPIKey = "cse.apiKey"
        static let imageAPIKey = "image.apiKey"
        static let paddleAPIKey = "paddle.apiKey"
    }

    private static func value(_ key: String, default fallback: String = "") -> String {
        UserDefaults.standard.string(forKey: key) ?? fallback
    }

    private static func set(_ key: String, _ newValue: String) {
        UserDefaults.standard.set(newValue, forKey: key)
    }

    static var webdavURL: String {
        get { value(Key.webdavURL) }
        set { set(Key.webdavURL, newValue) }
    }
    static var webdavUser: String {
        get { value(Key.webdavUser) }
        set { set(Key.webdavUser, newValue) }
    }
    static var webdavPassword: String {
        get { KeychainStore.string(for: Secret.webdavPassword) }
        set { KeychainStore.set(newValue, for: Secret.webdavPassword) }
    }

    static var oxrURL: String {
        get { value(Key.oxrURL, default: "https://somark.cn") }
        set { set(Key.oxrURL, newValue) }
    }
    static var oxrAPIKey: String {
        get { KeychainStore.string(for: Secret.oxrAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.oxrAPIKey) }
    }

    static var zoteroUserID: String {
        get { value(Key.zoteroUserID) }
        set { set(Key.zoteroUserID, newValue) }
    }
    static var zoteroAPIKey: String {
        get { KeychainStore.string(for: Secret.zoteroAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.zoteroAPIKey) }
    }

    static var llmBaseURL: String {
        get { value(Key.llmBaseURL, default: "https://api.openai.com/v1") }
        set { set(Key.llmBaseURL, newValue) }
    }
    static var llmModel: String {
        get { value(Key.llmModel) }
        set { set(Key.llmModel, newValue) }
    }
    static var llmAPIKey: String {
        get { KeychainStore.string(for: Secret.llmAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.llmAPIKey) }
    }

    static var cseCX: String {
        get { value(Key.cseCX) }
        set { set(Key.cseCX, newValue) }
    }
    static var cseAPIKey: String {
        get { KeychainStore.string(for: Secret.cseAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.cseAPIKey) }
    }

    static var imageBaseURL: String {
        get { value(Key.imageBaseURL, default: "https://api.openai.com/v1") }
        set { set(Key.imageBaseURL, newValue) }
    }
    static var imageModel: String {
        get { value(Key.imageModel, default: "gpt-image-1") }
        set { set(Key.imageModel, newValue) }
    }
    static var imageAPIKey: String {
        get { KeychainStore.string(for: Secret.imageAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.imageAPIKey) }
    }

    static var paddleURL: String {
        get { value(Key.paddleURL) }
        set { set(Key.paddleURL, newValue) }
    }
    static var paddleAPIKey: String {
        get { KeychainStore.string(for: Secret.paddleAPIKey) }
        set { KeychainStore.set(newValue, for: Secret.paddleAPIKey) }
    }

    static var webdavConfiguration: WebDAVConfiguration {
        WebDAVConfiguration(url: webdavURL, user: webdavUser, pass: webdavPassword)
    }

    /// v0.12.39：默认开启无感自动同步（WebDAV 安全方向 + 每 10 分钟 git 快照）。
    static var autoSyncEnabled: Bool {
        guard UserDefaults.standard.object(forKey: "rf.sync.auto") != nil else { return true }
        return UserDefaults.standard.bool(forKey: "rf.sync.auto")
    }

    static var zoteroConfiguration: ZoteroConfiguration {
        ZoteroConfiguration(
            apiKey: zoteroAPIKey,
            userId: zoteroUserID,
            webdavUrl: webdavURL,
            webdavUser: webdavUser,
            webdavPass: webdavPassword
        )
    }

    static var llmConfiguration: LlmConfiguration {
        LlmConfiguration(baseUrl: llmBaseURL, apiKey: llmAPIKey, model: llmModel)
    }

    static var oxrConfiguration: OXRConfiguration {
        OXRConfiguration(oxrUrl: oxrURL, oxrKey: oxrAPIKey)
    }

    static func syncableSettings(appearance: String) -> SyncableSettings {
        SyncableSettings(
            schemaVersion: 1,
            appearance: appearance,
            oxrUrl: oxrURL,
            oxrApiKey: oxrAPIKey,
            zoteroUserId: zoteroUserID,
            zoteroApiKey: zoteroAPIKey,
            llmBaseUrl: llmBaseURL,
            llmModel: llmModel,
            llmApiKey: llmAPIKey,
            cseCx: cseCX,
            cseApiKey: cseAPIKey,
            imageBaseUrl: imageBaseURL,
            imageApiKey: imageAPIKey,
            imageModel: imageModel,
            paddleApiUrl: paddleURL,
            paddleApiKey: paddleAPIKey
        )
    }

    /// 只应用可迁移设置；WebDAV URL、账号与密码始终保留本机当前值。
    static func applySyncedSettings(_ settings: SyncableSettings) {
        oxrURL = settings.oxrUrl
        oxrAPIKey = settings.oxrApiKey
        zoteroUserID = settings.zoteroUserId
        zoteroAPIKey = settings.zoteroApiKey
        llmBaseURL = settings.llmBaseUrl
        llmModel = settings.llmModel
        llmAPIKey = settings.llmApiKey
        cseCX = settings.cseCx
        cseAPIKey = settings.cseApiKey
        imageBaseURL = settings.imageBaseUrl ?? imageBaseURL
        imageAPIKey = settings.imageApiKey ?? imageAPIKey
        imageModel = settings.imageModel ?? imageModel
        paddleURL = settings.paddleApiUrl ?? paddleURL
        paddleAPIKey = settings.paddleApiKey ?? paddleAPIKey
        UserDefaults.standard.set(settings.appearance, forKey: "rf.appearance")
    }

    static func agentRequest(state: String?, message: String?, approvals: [AgentApproval]? = nil) -> AgentRequest {
        AgentRequest(
            baseUrl: llmBaseURL,
            apiKey: llmAPIKey,
            model: llmModel,
            cseKey: cseAPIKey,
            cseCx: cseCX,
            state: state,
            message: message,
            approvals: approvals,
            mode: "strict"
        )
    }
}
