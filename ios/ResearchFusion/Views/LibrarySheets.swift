import SwiftUI

struct NewProjectSheet: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    @State private var name = ""
    @State private var type = ProjectType.research
    @State private var description = ""

    var body: some View {
        NavigationStack {
            Form {
                Section("项目信息") {
                    TextField("项目名称", text: $name)
                    Picker("类型", selection: $type) {
                        ForEach(ProjectType.allCases) { item in
                            Label(item.rawValue, systemImage: item.symbol).tag(item)
                        }
                    }
                }
                Section("目标与要解决的问题") {
                    TextEditor(text: $description)
                        .frame(minHeight: 130)
                }
                Section {
                    Text("将自动建立 literature、notes、ai-chats、ideas、computation、writing 六个目录，与桌面版一致。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("新建项目")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") {
                        store.createProject(name: name, type: type, description: description)
                        if store.errorMessage == nil { dismiss() }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct SettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    @AppStorage("rf.appearance") private var appearance = "system"
    /// v0.6.7：扫描拍摄的照片是否备份一份到系统相册（QuickNoteSheet 读取同一键）。
    @AppStorage("rf.scan.backupToPhotos") private var backupScanToPhotos = true
    /// v0.12.39：无感 WebDAV 同步（安全方向自动执行；冲突/删除/首次同步留给用户）。
    @AppStorage("rf.sync.auto") private var autoSync = true
    @State private var webdavURL = AppSettings.webdavURL
    @State private var webdavUser = AppSettings.webdavUser
    @State private var webdavPassword = AppSettings.webdavPassword
    @State private var oxrURL = AppSettings.oxrURL
    @State private var oxrKey = AppSettings.oxrAPIKey
    @State private var zoteroUserID = AppSettings.zoteroUserID
    @State private var zoteroKey = AppSettings.zoteroAPIKey
    @State private var llmBaseURL = AppSettings.llmBaseURL
    @State private var llmModel = AppSettings.llmModel
    @State private var llmKey = AppSettings.llmAPIKey
    @State private var cseKey = AppSettings.cseAPIKey
    @State private var cseCX = AppSettings.cseCX
    @State private var imageBaseURL = AppSettings.imageBaseURL
    @State private var imageModel = AppSettings.imageModel
    @State private var imageKey = AppSettings.imageAPIKey
    @State private var paddleURL = AppSettings.paddleURL
    @State private var paddleKey = AppSettings.paddleAPIKey
    @State private var testingWebDAV = false
    @State private var webdavTestResult: String?
    @State private var settingsSyncOperation: String?
    @State private var settingsSyncResult: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("外观") {
                    Picker("主题", selection: $appearance) {
                        Text("跟随系统").tag("system")
                        Text("浅色").tag("light")
                        Text("深色").tag("dark")
                    }
                    .pickerStyle(.segmented)
                }
                Section {
                    Toggle("扫描照片备份到系统相册", isOn: $backupScanToPhotos)
                } header: {
                    Text("速记与扫描")
                } footer: {
                    Text("开启后，扫描拍摄的照片会在 OCR 之前备份一份到系统相册；首次备份时会询问相册写入权限。从相册多选导入的图片已有原件，不会重复备份。")
                }
                Section {
                    TextField("WebDAV 地址", text: $webdavURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("账号", text: $webdavUser).textInputAutocapitalization(.never)
                    SecureField("密码／第三方应用密码", text: $webdavPassword)
                    Button {
                        save()
                        testingWebDAV = true
                        webdavTestResult = nil
                        Task {
                            do {
                                let entries = try await CoreService.testWebDAV(configuration: AppSettings.webdavConfiguration)
                                webdavTestResult = "连接成功，根目录返回 \(entries.count) 个条目。"
                            } catch {
                                webdavTestResult = error.localizedDescription
                            }
                            testingWebDAV = false
                        }
                    } label: {
                        HStack {
                            if testingWebDAV { ProgressView().controlSize(.small) }
                            Text(testingWebDAV ? "正在测试…" : "测试 WebDAV 连接")
                        }
                    }
                    .disabled(testingWebDAV || webdavURL.isEmpty || webdavUser.isEmpty || webdavPassword.isEmpty)
                    if let webdavTestResult {
                        Text(webdavTestResult).font(.footnote).foregroundStyle(.secondary)
                    }
                    Toggle("自动无感同步", isOn: $autoSync)
                    Button {
                        Task { await store.snapshotCurrentProject() }
                    } label: {
                        Text(store.syncInProgress ? "正在处理同步…" : "立即给当前项目打点（git 快照）")
                    }
                    .disabled(store.syncInProgress)
                } header: {
                    Text("WebDAV 同步")
                } footer: {
                    Text("开启自动无感同步后：启动全库检查一次，之后每 10 分钟检查当前项目，只自动执行无歧义方向（本地较新推送、远端较新拉取），不经手冲突、删除未决和首次同步；每轮先为项目打 git 快照。同步时首页悬浮条「同步」按钮旋转。密码只存 Keychain。")
                }
                Section {
                    Button {
                        uploadSettings()
                    } label: {
                        HStack {
                            if settingsSyncOperation == "上传" { ProgressView().controlSize(.small) }
                            Text(settingsSyncOperation == "上传" ? "正在上传设置…" : "上传设置到 WebDAV")
                        }
                    }
                    .disabled(!webdavReady || settingsSyncOperation != nil || testingWebDAV)
                    Button {
                        downloadSettings()
                    } label: {
                        HStack {
                            if settingsSyncOperation == "拉取" { ProgressView().controlSize(.small) }
                            Text(settingsSyncOperation == "拉取" ? "正在拉取设置…" : "从 WebDAV 拉取设置")
                        }
                    }
                    .disabled(!webdavReady || settingsSyncOperation != nil || testingWebDAV)
                    if let settingsSyncResult {
                        Text(settingsSyncResult)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("应用设置同步")
                } footer: {
                    Text("独立于项目数据同步。包含外观、SoMark OXR、Zotero、LLM 与 Google CSE 配置及对应 API Key；不包含 WebDAV 地址、账号和密码。设置文件含云端密钥，请仅使用可信的 WebDAV 服务。")
                }
                Section("SoMark PDF 转换") {
                    TextField("服务地址", text: $oxrURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                    SecureField("OXR API Key", text: $oxrKey)
                    Text("手机只开放 SoMark OXR 云端引擎；分页、引用修复和 front matter 与桌面共用同一转换管线。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("Zotero Web") {
                    // v0.6.13：强调要填数字 userID；误填邮箱/用户名时核心会自动改用 API Key 解析
                    TextField("User ID（数字，留空则自动解析）", text: $zoteroUserID)
                        .keyboardType(.numberPad)
                    SecureField("Zotero API Key", text: $zoteroKey)
                    Text("User ID 是 zotero.org → Settings → Feeds/API 页面里的纯数字编号；留空或误填邮箱时会用 API Key 自动解析。元数据来自 api.zotero.org；PDF 附件沿用上方 WebDAV，按 zotero/<uid>/<附件 key>.zip 读取。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("AI Agent") {
                    TextField("OpenAI 兼容 Base URL", text: $llmBaseURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("模型名称", text: $llmModel).textInputAutocapitalization(.never)
                    SecureField("LLM API Key", text: $llmKey)
                    SecureField("Google CSE Key（可选）", text: $cseKey)
                    TextField("Google CSE CX（可选）", text: $cseCX).textInputAutocapitalization(.never)
                    Text("写文件逐条审批后才执行；iOS 不开放本地 Python。对话 JSON 保存在项目 ai-chats，可导出 Markdown。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("PaddleOCR 云端（手写速记默认）") {
                    TextField("PaddleOCR API URL", text: $paddleURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("PaddleOCR Token", text: $paddleKey)
                    Text("iOS 手写速记默认使用 PaddleOCR-VL 文档解析；未配置时回退 SoMark OXR。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("项目封面 AI 生成") {
                    TextField("图像生成 Base URL", text: $imageBaseURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("图像生成模型", text: $imageModel)
                        .textInputAutocapitalization(.never)
                    SecureField("图像生成 API Key", text: $imageKey)
                    Text("使用 OpenAI 兼容的 /images/generations 接口，根据项目主题生成 3:1 封面。未配置时其他封面来源仍可使用。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("本地文档库") {
                    LabeledContent("项目数量", value: "\(store.projects.count)")
                    LabeledContent("存储位置", value: "文件 App → 我的 iPhone → ResearchFusion")
                    Text("导入桌面项目会建立本机副本；WebDAV 默认双向合并不传播删除，镜像模式会在预览确认后清理目标端多余文件。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("搜索引擎") {
                    LabeledContent("当前后端", value: store.searchBackendName)
                    Text("SQLite FTS5 trigram、2 MB 单文件上限、md/txt/bib/tex 索引范围与桌面保持一致。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("关于") {
                    // v0.6.15：版本号读自 Bundle（跟随 pbxproj 的 MARKETING_VERSION），
                    // 替换硬编码的过期「0.4.1」，今后升版本号此处自动更新
                    LabeledContent("版本", value: "ResearchFusion iOS \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "未知")")
                    LabeledContent("界面", value: "SwiftUI · iOS 17+")
                }
            }
            .navigationTitle("设置与数据")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { save(); dismiss() } } }
            .onDisappear(perform: save)
        }
    }

    private var webdavReady: Bool {
        !webdavURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !webdavUser.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !webdavPassword.isEmpty
    }

    private func save() {
        AppSettings.webdavURL = webdavURL.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.webdavUser = webdavUser.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.webdavPassword = webdavPassword
        AppSettings.oxrURL = oxrURL.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.oxrAPIKey = oxrKey
        AppSettings.zoteroUserID = zoteroUserID.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.zoteroAPIKey = zoteroKey
        AppSettings.llmBaseURL = llmBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.llmModel = llmModel.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.llmAPIKey = llmKey
        AppSettings.cseAPIKey = cseKey
        AppSettings.cseCX = cseCX.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.imageBaseURL = imageBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.imageModel = imageModel.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.imageAPIKey = imageKey
        AppSettings.paddleURL = paddleURL.trimmingCharacters(in: .whitespacesAndNewlines)
        AppSettings.paddleAPIKey = paddleKey
    }

    private func refreshFromSettings() {
        webdavURL = AppSettings.webdavURL
        webdavUser = AppSettings.webdavUser
        webdavPassword = AppSettings.webdavPassword
        oxrURL = AppSettings.oxrURL
        oxrKey = AppSettings.oxrAPIKey
        zoteroUserID = AppSettings.zoteroUserID
        zoteroKey = AppSettings.zoteroAPIKey
        llmBaseURL = AppSettings.llmBaseURL
        llmModel = AppSettings.llmModel
        llmKey = AppSettings.llmAPIKey
        cseKey = AppSettings.cseAPIKey
        cseCX = AppSettings.cseCX
        imageBaseURL = AppSettings.imageBaseURL
        imageModel = AppSettings.imageModel
        imageKey = AppSettings.imageAPIKey
        paddleURL = AppSettings.paddleURL
        paddleKey = AppSettings.paddleAPIKey
        appearance = UserDefaults.standard.string(forKey: "rf.appearance") ?? "system"
    }

    private func uploadSettings() {
        guard settingsSyncOperation == nil else { return }
        save()
        settingsSyncOperation = "上传"
        settingsSyncResult = nil
        Task {
            do {
                let receipt = try await CoreService.uploadSettings(
                    configuration: AppSettings.webdavConfiguration,
                    settings: AppSettings.syncableSettings(appearance: appearance)
                )
                settingsSyncResult = "设置已上传（\(receipt.bytes) 字节）。项目数据未随设置一起同步。"
            } catch {
                settingsSyncResult = error.localizedDescription
            }
            settingsSyncOperation = nil
        }
    }

    private func downloadSettings() {
        guard settingsSyncOperation == nil else { return }
        save()
        settingsSyncOperation = "拉取"
        settingsSyncResult = nil
        Task {
            do {
                let response = try await CoreService.downloadSettings(
                    configuration: AppSettings.webdavConfiguration
                )
                AppSettings.applySyncedSettings(response.settings)
                refreshFromSettings()
                settingsSyncResult = "远端设置已覆盖本机 OCR、LLM、Zotero 等配置；WebDAV 连接信息保持本机原值。"
            } catch {
                settingsSyncResult = error.localizedDescription
            }
            settingsSyncOperation = nil
        }
    }
}

struct ChatsView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    @Binding var activeDocument: DocumentRoute?
    @Binding var activeChat: AgentChatRoute?
    @State private var showNewChat = false
    @State private var newChatName = ""

    private var chats: [DocumentRoute] {
        store.repository.chatFiles(in: store.projects).map {
            DocumentRoute(project: $0.project, file: $0.file)
        }.sorted { $0.file.relativePath > $1.file.relativePath }
    }

    private var agentChats: [AgentChatRoute] {
        store.repository.agentSessions(in: store.projects)
    }

    var body: some View {
        NavigationStack {
            Group {
                if chats.isEmpty && agentChats.isEmpty {
                    ContentUnavailableView {
                        Label("还没有对话", systemImage: "bubble.left.and.bubble.right")
                    } description: {
                        Text("新建 AI 对话后会保存到项目 ai-chats，可随时导出 Markdown 与桌面共用。")
                    } actions: {
                        Button("新建 AI 对话") { showNewChat = true }
                    }
                } else {
                    List {
                        if !agentChats.isEmpty {
                            Section("AI Agent 对话") {
                                ForEach(agentChats) { route in
                                    Button {
                                        activeChat = route
                                        dismiss()
                                    } label: {
                                        VStack(alignment: .leading, spacing: 5) {
                                            Text(route.title).font(.headline)
                                            HStack(spacing: 4) {
                                                ProjectIconView(icon: route.project.icon, fallback: String(route.project.name.prefix(1)), size: 11, fallbackSystemImage: route.project.type.symbol)
                                                Text(route.project.name)
                                            }
                                            .font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        }
                        if !chats.isEmpty {
                            Section("Markdown 对话与导出") {
                                ForEach(chats) { route in
                                    Button {
                                        activeDocument = route
                                        dismiss()
                                    } label: {
                                        VStack(alignment: .leading, spacing: 5) {
                                            Text(route.file.name.deletingPathExtension).font(.headline)
                                            HStack(spacing: 4) {
                                                ProjectIconView(icon: route.project.icon, fallback: String(route.project.name.prefix(1)), size: 11, fallbackSystemImage: route.project.type.symbol)
                                                Text(route.project.name)
                                            }
                                            .font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("对话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { showNewChat = true } label: { Image(systemName: "square.and.pencil") }
                        .disabled(store.projects.isEmpty)
                }
            }
            .alert("新建 AI 对话", isPresented: $showNewChat) {
                TextField("对话名称", text: $newChatName)
                Button("取消", role: .cancel) { newChatName = "" }
                Button("创建") { createChat() }
            } message: {
                Text("保存在当前项目；未选择项目时使用最近打开的项目。")
            }
        }
    }

    private func createChat() {
        let project = store.project(id: store.selectedProjectID) ?? store.recentProjects.first
        guard let project else { return }
        let rawName = newChatName.trimmingCharacters(in: .whitespacesAndNewlines)
        let timestamp = Date().formatted(.iso8601.year().month().day().dateSeparator(.dash))
        let name = rawName.isEmpty ? "对话 \(timestamp)" : rawName
        do {
            activeChat = try store.repository.createAgentSession(project: project, title: name)
            store.recordOpen(project)
            newChatName = ""
            dismiss()
        } catch {
            store.errorMessage = error.localizedDescription
        }
    }
}
