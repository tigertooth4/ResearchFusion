import SwiftUI

extension Notification.Name {
    /// iPad 自定义悬浮层面板关闭（无 popover dismiss 环境）。
    static let padPanelClose = Notification.Name("rf.padPanelClose")
    /// v0.9.1：iPad 阅读器选区「问 AI」→ 打开 PadAskAIPanel 并预填提示词。
    static let padAskAIWithPrompt = Notification.Name("rf.padAskAIWithPrompt")
}
import AVFoundation
import PDFKit
import Photos
import PhotosUI
import VisionKit

// 首页左下角快捷工具：搜索、问 AI、速记。均以底部抽屉（sheet + medium/large 停靠）呈现。

enum QuickTool: String, Identifiable {
    case search
    case askAI
    case quickNote

    var id: String { rawValue }
    var title: String {
        switch self {
        case .search: "搜索"
        case .askAI: "问 AI"
        case .quickNote: "速记"
        }
    }
    var symbol: String {
        switch self {
        case .search: "magnifyingglass"
        case .askAI: "sparkles"
        case .quickNote: "bolt.fill"
        }
    }
}

// MARK: - 项目选择器（抽屉内共用）

struct ProjectPicker: View {
    @EnvironmentObject private var store: LibraryStore
    @Binding var selection: ResearchProject?
    @State private var showSheet = false

    var body: some View {
        // v0.5.9 曾改用 Menu 自绘，但 iPhone 上 Menu 以 action sheet 形式弹出，
        // 行标签被压平——tabler 图标（私有区码位）丢字体变乱码（v0.6.1 实测复发）。
        // 改为按钮 + sheet 自绘列表：与首页同一视图层级，图标/名称渲染完全可靠。
        Button {
            showSheet = true
        } label: {
            HStack(spacing: 8) {
                Text("所属项目")
                    .foregroundStyle(.secondary)
                Spacer()
                if let project = selection {
                    ProjectIconView(icon: project.icon, fallback: String(project.name.prefix(1)), size: 16, fallbackSystemImage: project.type.symbol)
                    Text(project.name)
                        .lineLimit(1)
                } else {
                    Image(systemName: "folder")
                        .font(.system(size: 14))
                        .frame(width: 20, height: 20)
                        .foregroundStyle(.secondary)
                    Text("选择项目")
                        .foregroundStyle(.secondary)
                }
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(store.projects.isEmpty)
        .sheet(isPresented: $showSheet) {
            ProjectPickerSheet(selection: $selection)
                .environmentObject(store)
        }
    }
}

/// v0.6.1：项目选择弹层（sheet 内 List 渲染，图标字体不再被系统弹窗压平）。
private struct ProjectPickerSheet: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    @Binding var selection: ResearchProject?

    var body: some View {
        NavigationStack {
            List {
                Button {
                    selection = nil
                    dismiss()
                } label: {
                    pickerRow(icon: nil, name: "不指定项目", checked: selection == nil)
                }
                ForEach(store.sortedProjects) { project in
                    Button {
                        selection = project
                        dismiss()
                    } label: {
                        pickerRow(
                            icon: project.icon,
                            name: project.name,
                            systemImage: project.type.symbol,
                            checked: selection?.id == project.id
                        )
                    }
                }
            }
            .navigationTitle("选择项目")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }

    private func pickerRow(icon: String?, name: String, systemImage: String = "folder", checked: Bool) -> some View {
        HStack(spacing: 10) {
            ProjectIconView(
                icon: icon,
                fallback: String(name.prefix(1)),
                size: 18,
                fallbackSystemImage: systemImage
            )
            Text(name)
                .lineLimit(1)
            Spacer()
            if checked {
                Image(systemName: "checkmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
            }
        }
        .foregroundStyle(.primary)
    }
}

// MARK: - 搜索抽屉

struct QuickSearchSheet: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    let onOpen: (DocumentRoute) -> Void

    @State private var text = ""
    @State private var hits: [ProjectSearchHit] = []
    @State private var isSearching = false
    @State private var errorMessage: String?
    @State private var searchTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // 不在 medium sheet 里使用 .searchable：其焦点/导航栏联动会在部分 iOS 版本卡死。
                // 普通 TextField 保留相同输入体验，并明确控制清除、提交和键盘收起。
                HStack(spacing: 9) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索库内内容…", text: $text)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { searchDebounced(immediate: true) }
                    if !text.isEmpty {
                        Button {
                            text = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("清空搜索")
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                Group {
                    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        ContentUnavailableView("搜索整个文库", systemImage: "magnifyingglass", description: Text("输入关键词，跨所有项目搜索 Markdown、BibTeX 等文本文件。"))
                    } else if isSearching && hits.isEmpty {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text("正在搜索全部项目…").foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if !isSearching && hits.isEmpty {
                        ContentUnavailableView("没有找到内容", systemImage: "magnifyingglass", description: Text("试试更短的关键词；中文支持子串匹配。"))
                    } else {
                        List(hits) { result in
                            Button {
                                onOpen(DocumentRoute(project: result.project, file: FileNode(
                                    relativePath: result.hit.rel,
                                    name: URL(fileURLWithPath: result.hit.rel).lastPathComponent,
                                    isDirectory: false,
                                    children: nil
                                )))
                                dismiss()
                            } label: {
                                VStack(alignment: .leading, spacing: 5) {
                                    HStack(spacing: 5) {
                                        ProjectIconView(
                                            icon: result.project.icon,
                                            fallback: String(result.project.name.prefix(1)),
                                            size: 12,
                                            tint: .accentColor,
                                            fallbackSystemImage: result.project.type.symbol
                                        )
                                        Text(result.project.name)
                                    }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Color.accentColor)
                                    Text(result.hit.rel).font(.subheadline.weight(.semibold)).lineLimit(2)
                                    Text(result.hit.snippet.replacingOccurrences(of: "⟦", with: "").replacingOccurrences(of: "⟧", with: ""))
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(3)
                                }
                            }
                        }
                        .listStyle(.plain)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("搜索")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            }
            .onChange(of: text) { _, _ in searchDebounced() }
            .onDisappear { searchTask?.cancel() }
            .alert("搜索失败", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("知道了", role: .cancel) { errorMessage = nil }
            } message: { Text(errorMessage ?? "") }
        }
    }

    private func searchDebounced(immediate: Bool = false) {
        searchTask?.cancel()
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { hits = []; isSearching = false; return }
        isSearching = true
        let repository = store.repository
        let projects = store.projects
        searchTask = Task {
            do {
                if !immediate { try await Task.sleep(for: .milliseconds(280)) }
                try Task.checkCancellation()
                var collected: [ProjectSearchHit] = []
                for project in projects {
                    try Task.checkCancellation()
                    let found = try await SearchService.search(project: project, repository: repository, query: query)
                    collected.append(contentsOf: found.map { ProjectSearchHit(project: project, hit: $0) })
                }
                try Task.checkCancellation()
                self.hits = collected
                self.isSearching = false
            } catch is CancellationError {
                return
            } catch {
                self.errorMessage = error.localizedDescription
                self.isSearching = false
            }
        }
    }
}

// MARK: - 问 AI 抽屉

struct AskAIContent: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    let onOpen: (AgentChatRoute) -> Void

    @State private var project: ResearchProject?
    @State private var input = ""
    @State private var isSending = false
    @State private var errorMessage: String?
    @StateObject private var voiceInput = VoiceInputController()

    var body: some View {
        Form {
            Section {
                ProjectPicker(selection: $project)
            } header: {
                Text("所属项目")
            } footer: {
                Text("AI 可检索、读取该项目文件；写文件必须经过你的审批。")
            }
            Section("问题") {
                HStack(alignment: .top, spacing: 10) {
                    TextField("询问当前研究项目…", text: $input, axis: .vertical)
                        .lineLimit(2...6)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    // v0.6.6：语音提问——点按开始说话，实时转写进输入框；再点一次结束
                    Button {
                        voiceInput.toggle()
                    } label: {
                        Image(systemName: voiceInput.isRecording ? "stop.circle.fill" : "mic.circle")
                            .font(.system(size: 22))
                            .foregroundStyle(voiceInput.isRecording ? Color.red : Color.accentColor)
                            .symbolEffect(.pulse, isActive: voiceInput.isRecording)
                    }
                    .buttonStyle(.plain)
                    .disabled(isSending)
                    .accessibilityLabel(voiceInput.isRecording ? "结束语音输入" : "语音提问")
                }
                if voiceInput.isRecording {
                    Text(voiceInput.transcript.isEmpty ? "正在聆听…" : voiceInput.transcript)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            Section {
                Button {
                    send()
                } label: {
                    HStack {
                        Spacer()
                        if isSending {
                            ProgressView().controlSize(.small)
                            Text("AI 正在检索项目并生成回答…")
                        } else {
                            Label("发送并打开对话", systemImage: "paperplane.fill")
                        }
                        Spacer()
                    }
                }
                .disabled(isSending || project == nil || input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .alert("发送失败", isPresented: .constant(errorMessage != nil)) {
            Button("知道了", role: .cancel) { errorMessage = nil }
        } message: { Text(errorMessage ?? "") }
        .onChange(of: voiceInput.transcript) { _, text in
            if voiceInput.isRecording || !text.isEmpty {
                input = text
            }
        }
        .onChange(of: voiceInput.errorMessage) { _, message in
            if let message {
                errorMessage = message
                voiceInput.errorMessage = nil
            }
        }
        .onDisappear {
            if voiceInput.isRecording { voiceInput.stop() }
        }
    }

    private func send() {
        guard let project else { return }
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        isSending = true
        let repository = store.repository
        let title = String(text.prefix(20))
        Task {
            do {
                let route = try repository.createAgentSession(project: project, title: title)
                var session = try repository.loadAgentSession(route: route)
                session.messages.append(AgentMessage(role: .user, content: text))
                let request = AppSettings.agentRequest(state: session.state, message: text, approvals: nil)
                let response = try await CoreService.chat(project: project, repository: repository, request: request)
                session.state = response.state
                session.pending = response.pending ?? []
                if let answer = response.answer, !answer.isEmpty {
                    session.messages.append(AgentMessage(role: .assistant, content: answer))
                }
                session.updatedAt = .now
                try repository.saveAgentSession(session, project: project)
                // v0.6.0：问答自动存纯 Markdown 存档（ai-chats/，同一会话覆盖同一文件）
                if session.pending.isEmpty {
                    _ = try? repository.exportAgentSession(session, project: project)
                }
                store.rebuildIndex(for: project)
                await MainActor.run {
                    isSending = false
                    onOpen(route)
                    dismiss()
                }
            } catch {
                await MainActor.run {
                    isSending = false
                    errorMessage = error.localizedDescription
                }
            }
        }
    }
}

struct AskAISheet: View {
    @Environment(\.dismiss) private var dismiss
    let onOpen: (AgentChatRoute) -> Void
    var body: some View {
        NavigationStack {
            AskAIContent(onOpen: onOpen)
                .navigationTitle("问 AI")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                }
        }
    }
}

// MARK: - 速记抽屉

// v0.6.11：去掉「AI 对话」选项卡——主页/项目页已有独立的「问 AI」入口，速记只留文字/语音/扫描。
private enum QuickNoteMode: String, CaseIterable, Identifiable {
    case text, voice, scan
    var id: String { rawValue }
    var title: String {
        switch self {
        case .text: "文字"
        case .voice: "语音"
        case .scan: "扫描"
        }
    }
}

struct QuickNoteSheet: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: LibraryStore
    let onOpen: (DocumentRoute) -> Void

    @State private var project: ResearchProject?

    /// 从项目页进入时预选所属项目；首页进入时不传，由用户选择。
    init(initialProject: ResearchProject? = nil, onOpen: @escaping (DocumentRoute) -> Void) {
        self.onOpen = onOpen
        _project = State(initialValue: initialProject)
    }
    @State private var mode: QuickNoteMode = .text
    @State private var text = ""
    @State private var isSaving = false
    @State private var errorMessage: String?
    @StateObject private var recorder = VoiceRecorder()
    @State private var showScanner = false
    @State private var scanPhotoItems: [PhotosPickerItem] = []
    /// v0.6.7：设置 → 速记与扫描「扫描照片备份到系统相册」；只备份拍摄所得，相册多选不重复备份
    @AppStorage("rf.scan.backupToPhotos") private var backupScanToPhotos = true

    var body: some View {
        NavigationStack {
            noteBody
        }
    }

    private var noteBody: some View {
        VStack(spacing: 0) {
            Picker("速记方式", selection: $mode) {
                ForEach(QuickNoteMode.allCases) { m in
                    Label(m.title, systemImage: m.symbol).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.top, 8)

            Form {
                Section {
                    ProjectPicker(selection: $project)
                }

                switch mode {
                case .text:
                    Section("内容") {
                        TextEditor(text: $text)
                            .frame(minHeight: 120)
                            .textInputAutocapitalization(.never)
                    }
                case .voice:
                    Section {
                        VStack(spacing: 14) {
                            Image(systemName: recorder.isRecording ? "waveform" : "mic.fill")
                                .font(.system(size: 34))
                                .foregroundStyle(recorder.isRecording ? .red : .secondary)
                            if recorder.isRecording {
                                Text(recorder.elapsedString).font(.title3.monospacedDigit())
                            } else {
                                Text("点下方按钮开始录音，停止后自动保存到所选项目的 ideas 目录，并生成一条笔记。")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            Button(recorder.isRecording ? "停止并保存" : "开始录音") {
                                recorder.isRecording ? stopRecording() : startRecording()
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(recorder.isRecording ? .red : .accentColor)
                            .disabled(project == nil)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                    }
                case .scan:
                    Section {
                        VStack(spacing: 12) {
                            Image(systemName: "doc.viewfinder")
                                .font(.system(size: 34))
                                .foregroundStyle(.secondary)
                            Text("拍摄或选择手写图片，存入所选项目的 notes 目录；保存后后台执行 OCR、AI 校对与结构化，最终生成 Markdown。")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                            Button("开始扫描") { showScanner = true }
                                .buttonStyle(.borderedProminent)
                                .disabled(project == nil)
                            // v0.6.0：一次可多选（最多 20 张），所选照片合成同一份扫描笔记
                            PhotosPicker(selection: $scanPhotoItems, maxSelectionCount: 20, matching: .images) {
                                Label("从相册选择手写图片（可多选）", systemImage: "photo.on.rectangle")
                            }
                            .disabled(project == nil)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                    }
                }
            }
        }
        .navigationTitle("速记")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
            if mode == .text {
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { saveTextNote() }.disabled(project == nil || isSaving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .disabled(isSaving)
        .overlay {
            if isSaving { ProgressView("保存中…") }
        }
        .alert("速记失败", isPresented: .constant(errorMessage != nil)) {
            Button("知道了", role: .cancel) { errorMessage = nil }
        } message: { Text(errorMessage ?? "") }
        .fullScreenCover(isPresented: $showScanner) {
            DocumentScannerRepresentable { images in
                saveScannedImages(images, fromCamera: true)
            }
            .ignoresSafeArea()
        }
        // v0.6.0：相册多选——全部加载后合成一份扫描笔记（保持所选顺序）
        .onChange(of: scanPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let picked = items
            scanPhotoItems = []
            Task {
                var images: [UIImage] = []
                for item in picked {
                    if let data = try? await item.loadTransferable(type: Data.self),
                       let image = UIImage(data: data) {
                        images.append(image)
                    }
                }
                if images.isEmpty {
                    await MainActor.run { errorMessage = "无法读取所选图片。" }
                } else {
                    // 相册里的图片本身已有原件，fromCamera: false 不重复备份
                    await MainActor.run { saveScannedImages(images, fromCamera: false) }
                }
            }
        }
    }

    private var stamp: String {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH-mm-ss"
        return formatter.string(from: .now)
    }

    private func saveTextNote() {
        guard let project else { return }
        isSaving = true
        do {
            let node = try store.repository.createNote(
                project: project,
                name: "速记 \(stamp)",
                directory: "ideas",
                content: text.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            onOpen(DocumentRoute(project: project, file: node))
            dismiss()
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    private func startRecording() {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            if !recorder.start() { errorMessage = "无法启动录音，请检查麦克风权限。" }
        case .denied:
            errorMessage = "请在系统设置中允许 ResearchFusion 使用麦克风。"
        case .undetermined:
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    if granted {
                        if !recorder.start() { errorMessage = "无法启动录音，请检查麦克风权限。" }
                    } else {
                        errorMessage = "请在系统设置中允许 ResearchFusion 使用麦克风。"
                    }
                }
            }
        @unknown default:
            break
        }
    }

    private func stopRecording() {
        guard let project, let data = recorder.stop() else { return }
        isSaving = true
        do {
            let audioName = "语音速记 \(stamp).m4a"
            let audio = try store.repository.importData(project: project, data: data, filename: audioName, directory: "ideas")
            let note = try store.repository.createNote(
                project: project,
                name: "语音速记 \(stamp)",
                directory: "ideas",
                content: "\n\n录制于 \(DateFormatter.localizedString(from: .now, dateStyle: .medium, timeStyle: .short))。\n\n[播放录音](\(audio.name))\n"
            )
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            onOpen(DocumentRoute(project: project, file: note))
            dismiss()
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    private func saveScannedImages(_ images: [UIImage], fromCamera: Bool) {
        guard let project, !images.isEmpty else { return }
        // v0.6.7：拍摄所得在进 OCR 管线之前先备份到系统相册（可在设置里关闭）；
        // 相册多选的图片本身已有原件，不再重复备份。
        if fromCamera && backupScanToPhotos {
            backupScannedImagesToPhotos(images)
        }
        isSaving = true
        do {
            let result = try store.repository.createScannedNote(project: project, stamp: stamp, images: images)
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            dismiss()
            store.processScannedNote(project: project, noteRel: result.note.relativePath, pdfRel: result.pdf.relativePath)
            store.notice = "手写速记已保存到 notes，后台 OCR 与 AI 校对已开始…"
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    /// v0.6.7：把拍摄所得照片写入系统相册（PhotoKit，addOnly 权限）。
    /// 失败或被拒都不阻塞扫描流程，只用气泡提示一次。
    private func backupScannedImagesToPhotos(_ images: [UIImage]) {
        let run: @Sendable () -> Void = {
            PHPhotoLibrary.shared().performChanges {
                for image in images {
                    PHAssetChangeRequest.creationRequestForAsset(from: image)
                }
            } completionHandler: { success, error in
                if !success {
                    let message = error?.localizedDescription ?? "未知错误"
                    Task { @MainActor in
                        self.store.notice = "照片未能备份到系统相册：\(message)"
                    }
                }
            }
        }
        switch PHPhotoLibrary.authorizationStatus(for: .addOnly) {
        case .authorized, .limited:
            run()
        case .notDetermined:
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                if status == .authorized || status == .limited {
                    run()
                } else {
                    Task { @MainActor in
                        self.store.notice = "未获得相册写入权限，本次未留备份（可在系统设置中开启）。"
                    }
                }
            }
        default:
            store.notice = "未获得相册写入权限，本次未留备份（可在系统设置中开启）。"
        }
    }
}

private extension QuickNoteMode {
    var symbol: String {
        switch self {
        case .text: "text.alignleft"
        case .voice: "mic.fill"
        case .scan: "doc.viewfinder"
        }
    }
}

// MARK: - 语音录制器

final class VoiceRecorder: ObservableObject {
    @Published private(set) var isRecording = false
    @Published private(set) var elapsed: TimeInterval = 0

    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var url: URL?

    var elapsedString: String {
        let minutes = Int(elapsed) / 60
        let seconds = Int(elapsed) % 60
        return String(format: "%02d:%02d", minutes, seconds)
    }

    @discardableResult
    func start() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .default)
            try session.setActive(true)
        } catch {
            return false
        }
        let destination = FileManager.default.temporaryDirectory.appendingPathComponent("rf-voice-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 44100,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
        ]
        guard let recorder = try? AVAudioRecorder(url: destination, settings: settings) else { return false }
        recorder.record()
        self.recorder = recorder
        self.url = destination
        isRecording = true
        elapsed = 0
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.elapsed += 1 }
        }
        return true
    }

    func stop() -> Data? {
        recorder?.stop()
        timer?.invalidate()
        timer = nil
        recorder = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false)
        guard let url else { return nil }
        self.url = nil
        return try? Data(contentsOf: url)
    }
}

// MARK: - 文档扫描（VisionKit）

struct DocumentScannerRepresentable: UIViewControllerRepresentable {
    let onScan: ([UIImage]) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let controller = VNDocumentCameraViewController()
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {}

    final class Coordinator: NSObject, VNDocumentCameraViewControllerDelegate {
        let parent: DocumentScannerRepresentable
        init(_ parent: DocumentScannerRepresentable) { self.parent = parent }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
            var images: [UIImage] = []
            for index in 0..<scan.pageCount {
                images.append(scan.imageOfPage(at: index))
            }
            if !images.isEmpty { parent.onScan(images) }
            parent.dismiss()
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
            parent.dismiss()
        }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
            parent.dismiss()
        }
    }
}

// MARK: - v0.8.2 iPad 速记原位面板

/// iPad 专用速记面板（popover，从停靠坞「速记」按钮处按工具坞方向弹出）：
/// 顶部左侧关闭、中间标题、右侧项目选择（默认当前主视图项目）；
/// 底部从左到右：扫描 / 长条输入（短按文字、长按语音、右端轻点唤出键盘、右端长按显示麦克风与波形）/ 发送。
/// 仅在 iPhone 上应用 sheet detents；iPad popover 完全不受 detent 尺寸影响。
private struct PadPanelSheetChrome: ViewModifier {
    let isPad: Bool
    let detents: Set<PresentationDetent>

    func body(content: Content) -> some View {
        if isPad {
            content
        } else {
            content
                .presentationDetents(detents)
                .presentationDragIndicator(.visible)
        }
    }
}

/// v0.8.10：速记/问 AI 面板的共享会话缓存——关闭 popover 后重新打开仍保留上一次问答。
@MainActor
final class PadAskAICache {
    static let shared = PadAskAICache()
    var sessions: [UUID: AgentSession] = [:]
    var drafts: [UUID: String] = [:]
    /// v0.9.1：选区工具条「问 AI」在面板出现前暂存的提示词；消费后清空。
    var pendingPrompt: String?
}

/// v0.8.10：把宽度/高度拖拽手柄放到「远离停靠工具条」的两条邻边上。
/// 底部停靠 → 上边 + 右边；顶部 → 下边 + 右边；左侧 → 上边 + 右边；右侧 → 上边 + 左边。
private struct PanelEdgeHandles: View {
    let barEdge: PadBarEdge
    @Binding var width: CGFloat
    @Binding var height: CGFloat
    var minWidth: CGFloat = 520
    var maxWidth: CGFloat = 1280
    var minHeight: CGFloat = 180
    var maxHeight: CGFloat = 720
    @State private var widthBase: CGFloat?
    @State private var heightBase: CGFloat?

    private var horizontalAlignment: Alignment { barEdge == .right ? .leading : .trailing }
    private var verticalAlignment: Alignment { barEdge == .top ? .bottom : .top }

    var body: some View {
        ZStack {
            Color.clear
                .allowsHitTesting(false)
                .overlay(alignment: horizontalAlignment) { widthHandle }
                .overlay(alignment: verticalAlignment) { heightHandle }
        }
    }

    private var widthHandle: some View {
        Capsule()
            .fill(Color.secondary.opacity(0.28))
            .frame(width: 5, height: 44)
            .padding(horizontalAlignment == .leading ? .leading : .trailing, 2)
            .contentShape(Rectangle().size(width: 22, height: 60))
            .gesture(
                DragGesture(minimumDistance: 1)
                    .onChanged { value in
                        if widthBase == nil { widthBase = width }
                        let delta = horizontalAlignment == .trailing ? value.translation.width : -value.translation.width
                        width = min(max((widthBase ?? width) + delta, minWidth), maxWidth)
                    }
                    .onEnded { _ in widthBase = nil }
            )
            .accessibilityLabel("拖动调整宽度")
    }

    private var heightHandle: some View {
        Capsule()
            .fill(Color.secondary.opacity(0.28))
            .frame(width: 44, height: 5)
            .padding(verticalAlignment == .bottom ? .bottom : .top, 2)
            .contentShape(Rectangle().size(width: 60, height: 22))
            .gesture(
                DragGesture(minimumDistance: 1)
                    .onChanged { value in
                        if heightBase == nil { heightBase = height }
                        let delta = verticalAlignment == .bottom ? value.translation.height : -value.translation.height
                        height = min(max((heightBase ?? height) + delta, minHeight), maxHeight)
                    }
                    .onEnded { _ in heightBase = nil }
            )
            .accessibilityLabel("拖动调整高度")
    }
}

struct PadQuickNotePanel: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let barEdge: PadBarEdge
    let onOpen: (DocumentRoute) -> Void

    @State private var project: ResearchProject?
    @State private var text = ""
    @State private var isSaving = false
    @State private var errorMessage: String?
    @StateObject private var recorder = VoiceRecorder()
    @State private var showScanner = false
    @FocusState private var inputFocused: Bool
    /// v0.8.2：语音起始时间——过短（误触/未长按）直接丢弃，不落盘。
    @State private var voiceStartedAt: Date?
    /// v0.8.2：长按录音 + 上滑到圆弧按钮（左取消 / 右保存）
    @State private var recorderStarted = false
    @State private var armWork: DispatchWorkItem?
    @State private var holdStart: Date?
    @State private var finger: CGPoint = .zero
    @State private var inputSize: CGSize = .zero
    @State private var voiceSelection: VoiceArcSelection?
    @State private var panelWidth: CGFloat = 820
    @State private var panelHeight: CGFloat = 360
    @AppStorage("rf.scan.backupToPhotos") private var backupScanToPhotos = true

    private enum VoiceArcSelection { case cancel, save }

    init(initialProject: ResearchProject?, barEdge: PadBarEdge = .bottom, onOpen: @escaping (DocumentRoute) -> Void) {
        self.barEdge = barEdge
        self.onOpen = onOpen
        _project = State(initialValue: initialProject)
    }

    var body: some View {
        GeometryReader { geo in
            VStack(alignment: .leading, spacing: 12) {
                header
                // v0.8.2：长按录音后，抽屉上方出现「取消 / 保存」两个圆弧按钮，
                // 手指划到左侧取消、划到右侧保存（按钮随手势高亮）。
                if recorderStarted || voiceSelection != nil {
                    arcStrip
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                }
                Spacer(minLength: 8)
                inputRow
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
        }
        .padding(14)
        .frame(
            width: UIDevice.current.userInterfaceIdiom == .pad ? panelWidth : nil,
            height: UIDevice.current.userInterfaceIdiom == .pad ? panelHeight : nil
        )
        .frame(maxWidth: UIDevice.current.userInterfaceIdiom == .pad ? nil : .infinity)
        .overlay {
            if UIDevice.current.userInterfaceIdiom == .pad {
                PanelEdgeHandles(barEdge: barEdge, width: $panelWidth, height: $panelHeight)
            }
        }
        .modifier(PadPanelSheetChrome(isPad: UIDevice.current.userInterfaceIdiom == .pad, detents: [.height(260), .medium, .large]))
        .animation(.easeOut(duration: 0.15), value: recorderStarted)
        .disabled(isSaving)
        .overlay {
            if isSaving { ProgressView("保存中…") }
        }
        .onAppear {
            if project == nil { project = store.sortedProjects.first }
        }
        .onDisappear {
            cancelVoiceArm()
            if recorder.isRecording { _ = recorder.stop() }
            voiceStartedAt = nil
            recorderStarted = false
        }
        .fullScreenCover(isPresented: $showScanner) {
            DocumentScannerRepresentable { images in saveScannedImages(images) }
                .ignoresSafeArea()
        }
        .alert("速记失败", isPresented: .constant(errorMessage != nil)) {
            Button("知道了", role: .cancel) { errorMessage = nil }
        } message: { Text(errorMessage ?? "") }
    }

    /// v0.8.18：顶部左侧项目选择、右侧关闭（用户定案），标题保持居中。
    private var header: some View {
        ZStack {
            Text("速记").font(.headline)
            HStack(spacing: 10) {
                projectMenu
                Spacer(minLength: 0)
                closeButton
            }
        }
    }

    private var projectMenu: some View {
        Menu {
            ForEach(store.sortedProjects) { item in
                Button { project = item } label: {
                    HStack(spacing: 8) {
                        if let image = ProjectIconRenderer.menuImage(icon: item.icon, systemImage: item.type.symbol) {
                            Image(uiImage: image)
                        }
                        Text(item.name)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                if let project,
                   let image = ProjectIconRenderer.menuImage(icon: project.icon, systemImage: project.type.symbol, size: 12) {
                    Image(uiImage: image)
                }
                Text(project?.name ?? "选择项目")
            }
            .font(.system(size: 12))
            .lineLimit(1)
        }
        .menuOrder(.fixed)
        .accessibilityLabel("所属项目")
    }

    private var closeButton: some View {
        Button {
            dismiss()
            NotificationCenter.default.post(name: .padPanelClose, object: nil)
        } label: {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .semibold))
                .frame(width: 26, height: 26)
                .background(Color(uiColor: .tertiarySystemFill), in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("关闭速记")
    }

    private var inputRow: some View {
        HStack(spacing: 8) {
            Button { showScanner = true } label: {
                Image(systemName: "doc.viewfinder")
                    .font(.system(size: 17, weight: .medium))
                    .frame(width: 40, height: 40)
                    .background(Color(uiColor: .tertiarySystemFill), in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(project == nil || isSaving)
            .accessibilityLabel("扫描")

            ZStack(alignment: .trailing) {
                if recorder.isRecording {
                    HStack(spacing: 8) {
                        Image(systemName: "mic.fill").foregroundStyle(.red)
                        WaveformBars()
                        Text(recorder.elapsedString)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 38)
                    }
                    .padding(.horizontal, 12)
                } else {
                    TextField("短按文字，长按语音", text: $text, axis: .vertical)
                        .lineLimit(1...3)
                        .focused($inputFocused)
                        .padding(.horizontal, 12)
                        .padding(.trailing, 40)
                }
                // 右端：轻点 → 唤出键盘（系统“地球”切换中英文）；长按 → 语音（波形随录音显示）
                Button { inputFocused = true } label: {
                    Image(systemName: recorder.isRecording ? "mic.fill" : "keyboard")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(recorder.isRecording ? .red : .secondary)
                        .frame(width: 38, height: 34)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(recorder.isRecording ? "正在录音" : "显示键盘")
            }
            .frame(minHeight: 40)
            .background(Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { inputSize = proxy.size }
                        .onChange(of: proxy.size) { _, newSize in inputSize = newSize }
                }
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            // v0.8.2：按住输入框：0.35s 后开始录音并出现上方的取消/保存圆弧；
            // 手指划到左弧（选中）松手＝取消，划到右弧（选中）松手＝保存；未划入任一侧松手＝保存。
            .simultaneousGesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .local)
                    .onChanged { value in
                        if holdStart == nil {
                            holdStart = .now
                            scheduleVoiceArm()
                        }
                        finger = value.location
                        if recorderStarted {
                            voiceSelection = arcSelection(at: value.location)
                        } else if hypot(value.translation.width, value.translation.height) > 40 {
                            cancelVoiceArm()
                        }
                    }
                    .onEnded { value in
                        cancelVoiceArm()
                        holdStart = nil
                        guard recorderStarted else {
                            voiceSelection = nil
                            return
                        }
                        let selection = arcSelection(at: value.location)
                        recorderStarted = false
                        voiceSelection = nil
                        switch selection {
                        case .cancel:
                            cancelRecording()
                        case .save, .none:
                            finishVoice()
                        }
                    }
            )
            .disabled(project == nil || isSaving)

            Button { saveTextNote() } label: {
                Image(systemName: "paperplane.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .frame(width: 40, height: 40)
                    .background(Color.accentColor, in: Circle())
                    .foregroundStyle(.white)
            }
            .buttonStyle(.plain)
            .disabled(project == nil || isSaving || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("发送")
        }
    }

    private struct WaveformBars: View {
        var body: some View {
            TimelineView(.animation) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                HStack(spacing: 2) {
                    ForEach(0..<12, id: \.self) { index in
                        let level = 4 + abs(sin(t * 6 + Double(index) * 0.7)) * 14
                        RoundedRectangle(cornerRadius: 1)
                            .fill(Color.red.opacity(0.7))
                            .frame(width: 2.5, height: level)
                    }
                }
            }
        }
    }

    private var stamp: String {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH-mm-ss"
        return formatter.string(from: .now)
    }

    private func saveTextNote() {
        guard let project else { return }
        isSaving = true
        do {
            let node = try store.repository.createNote(
                project: project,
                name: "速记 \(stamp)",
                directory: "ideas",
                content: text.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            onOpen(DocumentRoute(project: project, file: node))
            dismiss()
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    // MARK: v0.8.2 录音圆弧交互

    private var arcStrip: some View {
        HStack {
            Spacer(minLength: 0)
            voiceArc(.cancel, symbol: "xmark", title: "取消")
            Spacer(minLength: 0)
            voiceArc(.save, symbol: "checkmark", title: "保存")
            Spacer(minLength: 0)
        }
        .frame(height: 66)
    }

    private func voiceArc(_ kind: VoiceArcSelection, symbol: String, title: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .semibold))
                .frame(width: 52, height: 52)
                .background(
                    voiceSelection == kind ? Color.accentColor : Color(uiColor: .tertiarySystemFill),
                    in: Circle()
                )
                .foregroundStyle(voiceSelection == kind ? Color.white : Color.secondary)
            Text(title)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .animation(.easeOut(duration: 0.12), value: voiceSelection == kind)
    }

    /// 手势坐标（输入框本地坐标）→ 是否选中了某个圆弧按钮；上滑到输入框上方才参与判定。
    private func arcSelection(at point: CGPoint) -> VoiceArcSelection? {
        guard inputSize.width > 0, point.y < -8 else { return nil }
        let centerY: CGFloat = -46
        let radius: CGFloat = 56
        let left = CGPoint(x: inputSize.width * 0.25, y: centerY)
        let right = CGPoint(x: inputSize.width * 0.75, y: centerY)
        let dl = hypot(point.x - left.x, point.y - left.y)
        let dr = hypot(point.x - right.x, point.y - right.y)
        if dl < radius, dl <= dr { return .cancel }
        if dr < radius { return .save }
        return nil
    }

    private func scheduleVoiceArm() {
        armWork?.cancel()
        let work = DispatchWorkItem {
            guard holdStart != nil, project != nil, !recorder.isRecording else { return }
            startVoice()
            recorderStarted = true
        }
        armWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    private func cancelVoiceArm() {
        armWork?.cancel()
        armWork = nil
    }

    private func cancelRecording() {
        if recorder.isRecording { _ = recorder.stop() }
        voiceStartedAt = nil
    }

    private func startVoice() {
        guard project != nil, !recorder.isRecording else { return }
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            if recorder.start() { voiceStartedAt = .now }
            else { errorMessage = "无法启动录音，请检查麦克风权限。" }
        case .denied:
            errorMessage = "请在系统设置中允许 ResearchFusion 使用麦克风。"
        case .undetermined:
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    if granted {
                        if recorder.start() { voiceStartedAt = .now }
                        else { errorMessage = "无法启动录音，请检查麦克风权限。" }
                    } else {
                        errorMessage = "请在系统设置中允许 ResearchFusion 使用麦克风。"
                    }
                }
            }
        @unknown default:
            break
        }
    }

    private func finishVoice() {
        guard recorder.isRecording else { return }
        let elapsed = Date().timeIntervalSince(voiceStartedAt ?? Date())
        guard let project, let data = recorder.stop() else { voiceStartedAt = nil; return }
        voiceStartedAt = nil
        // 短于 0.8s 视为误触（短按/滑动取消），直接丢弃，不创建语音记录
        guard elapsed >= 0.8, !data.isEmpty else { return }
        isSaving = true
        do {
            let audioName = "语音速记 \(stamp).m4a"
            let audio = try store.repository.importData(project: project, data: data, filename: audioName, directory: "ideas")
            let note = try store.repository.createNote(
                project: project,
                name: "语音速记 \(stamp)",
                directory: "ideas",
                content: "\n\n录制于 \(DateFormatter.localizedString(from: .now, dateStyle: .medium, timeStyle: .short))。\n\n[播放录音](\(audio.name))\n"
            )
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            onOpen(DocumentRoute(project: project, file: note))
            dismiss()
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    private func saveScannedImages(_ images: [UIImage]) {
        guard let project, !images.isEmpty else { return }
        if backupScanToPhotos {
            backupScannedImagesToPhotos(images)
        }
        isSaving = true
        do {
            let result = try store.repository.createScannedNote(project: project, stamp: stamp, images: images)
            store.recordOpen(project)
            store.rebuildIndex(for: project)
            isSaving = false
            dismiss()
            store.processScannedNote(project: project, noteRel: result.note.relativePath, pdfRel: result.pdf.relativePath)
            store.notice = "手写速记已保存到 notes，后台 OCR 与 AI 校对已开始…"
        } catch {
            isSaving = false
            errorMessage = error.localizedDescription
        }
    }

    private func backupScannedImagesToPhotos(_ images: [UIImage]) {
        let run: @Sendable () -> Void = {
            PHPhotoLibrary.shared().performChanges {
                for image in images {
                    PHAssetChangeRequest.creationRequestForAsset(from: image)
                }
            } completionHandler: { success, error in
                if !success {
                    let message = error?.localizedDescription ?? "未知错误"
                    Task { @MainActor in
                        self.store.notice = "照片未能备份到系统相册：\(message)"
                    }
                }
            }
        }
        switch PHPhotoLibrary.authorizationStatus(for: .addOnly) {
        case .authorized, .limited:
            run()
        case .notDetermined:
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                if status == .authorized || status == .limited {
                    run()
                } else {
                    Task { @MainActor in
                        self.store.notice = "未获得相册写入权限，本次未留备份（可在系统设置中开启）。"
                    }
                }
            }
        default:
            store.notice = "未获得相册写入权限，本次未留备份（可在系统设置中开启）。"
        }
    }
}

// MARK: - v0.8.2 iPad「问 AI」原位聊天面板

/// iPad 专用问 AI 面板（popover）：顶部关闭 / 清空 / 项目选择；中间问答气泡；
/// 底部 保存聊天 | 长按语音/短按文字的输入框 | 发送。尺寸可用右/下拖拽手柄调整。
struct PadAskAIPanel: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    let barEdge: PadBarEdge
    let onOpen: (DocumentRoute) -> Void

    @State private var project: ResearchProject?
    @State private var session: AgentSession?
    @State private var input = ""
    @State private var isSending = false
    @State private var errorMessage: String?
    @State private var panelWidth: CGFloat = 820
    @State private var panelHeight: CGFloat = 460
    @StateObject private var voice = VoiceInputController()
    @FocusState private var inputFocused: Bool
    @State private var recorderStarted = false
    @State private var armWork: DispatchWorkItem?
    @State private var holdStart: Date?
    @State private var inputSize: CGSize = .zero
    @State private var voiceSelection: AIVoiceArc?
    @State private var typeTask: Task<Void, Never>?

    private enum AIVoiceArc { case cancel, transcribe }

    init(initialProject: ResearchProject?, barEdge: PadBarEdge = .bottom, onOpen: @escaping (DocumentRoute) -> Void) {
        self.barEdge = barEdge
        self.onOpen = onOpen
        _project = State(initialValue: initialProject)
    }

    var body: some View {
        VStack(spacing: 8) {
            header
            chatArea
            if recorderStarted || voiceSelection != nil {
                arcStrip
                    .transition(.scale(scale: 0.85).combined(with: .opacity))
            }
            inputRow
        }
        .padding(UIDevice.current.userInterfaceIdiom == .pad ? 10 : 12)
        .frame(
            width: UIDevice.current.userInterfaceIdiom == .pad ? panelWidth : nil,
            height: UIDevice.current.userInterfaceIdiom == .pad ? panelHeight : nil
        )
        .frame(maxWidth: UIDevice.current.userInterfaceIdiom == .pad ? nil : .infinity, maxHeight: UIDevice.current.userInterfaceIdiom == .pad ? nil : .infinity)
        .modifier(PadPanelSheetChrome(isPad: UIDevice.current.userInterfaceIdiom == .pad, detents: [.medium, .large]))
        .animation(.easeOut(duration: 0.15), value: recorderStarted)
        .overlay {
            if UIDevice.current.userInterfaceIdiom == .pad {
                PanelEdgeHandles(barEdge: barEdge, width: $panelWidth, height: $panelHeight, minHeight: 300, maxHeight: 760)
            }
        }
        .onAppear {
            if project == nil { project = store.sortedProjects.first }
            restoreCachedChat()
            applyPendingPromptIfNeeded()
            #if DEBUG
            if ProcessInfo.processInfo.environment["RF_DEBUG_ASKAI_DEMO"] == "1", session == nil {
                var demo = AgentSession(title: "demo")
                demo.messages = [
                    AgentMessage(role: .user, content: "请解释 **Hamiltonian 系统** 与公式 $H(u,p)=0$。"),
                    AgentMessage(role: .assistant, content: #"""
### 要点

- 行内公式：$\int_0^1 x^2\,dx=\frac13$
- 向量：$\vec v=(u^1,u^2)$
- 文献引用：`[@Rog69]`

展示公式：

$$\mathcal{H}=\frac12\sum_{k=0}^{n}\left(u_k^2+v_k^2\right)$$

双反斜杠容错：$$\\int_0^{\\infty} e^{-x^2}\\,\\mathrm{d}x = \\frac{\\sqrt{\\pi}}{2}$$

> 这是一段引用块，**粗体**、*斜体* 与 `代码` 都应正常渲染。
"""#),
                ]
                session = demo
            }
            #endif
        }
        .onChange(of: project) { oldValue, newValue in
            if let oldValue { saveCachedChat(projectID: oldValue.id) }
            session = newValue.flatMap { PadAskAICache.shared.sessions[$0.id] }
            input = newValue.flatMap { PadAskAICache.shared.drafts[$0.id] } ?? ""
            applyPendingPromptIfNeeded()
        }
        .onDisappear {
            saveCachedChat(projectID: project?.id)
            cancelVoiceArm()
            if voice.isRecording { voice.stop() }
            typeTask?.cancel()
        }
        .alert("问 AI 失败", isPresented: .constant(errorMessage != nil)) {
            Button("知道了", role: .cancel) { errorMessage = nil }
        } message: { Text(errorMessage ?? "") }
    }

    // MARK: 顶部

    /// v0.8.18：顶部左侧项目选择、右侧关闭（用户定案），清空保持居中。
    private var header: some View {
        ZStack {
            Button { clearChat() } label: {
                Label("清空", systemImage: "trash")
                    .font(.system(size: 12, weight: .medium))
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .accessibilityLabel("清空本次聊天")
            HStack(spacing: 10) {
                projectMenu
                Spacer(minLength: 0)
                closeButton
            }
        }
    }

    private var projectMenu: some View {
        Menu {
            ForEach(store.sortedProjects) { item in
                Button { project = item } label: {
                    HStack(spacing: 8) {
                        if let image = ProjectIconRenderer.menuImage(icon: item.icon, systemImage: item.type.symbol) {
                            Image(uiImage: image)
                        }
                        Text(item.name)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                if let project,
                   let image = ProjectIconRenderer.menuImage(icon: project.icon, systemImage: project.type.symbol, size: 12) {
                    Image(uiImage: image)
                }
                Text(project?.name ?? "选择项目")
            }
            .font(.system(size: 12))
            .lineLimit(1)
        }
        .menuOrder(.fixed)
        .accessibilityLabel("所属项目")
    }

    private var closeButton: some View {
        Button {
            dismiss()
            NotificationCenter.default.post(name: .padPanelClose, object: nil)
        } label: {
            Image(systemName: "xmark")
                .font(.system(size: 12, weight: .semibold))
                .frame(width: 26, height: 26)
                .background(Color(uiColor: .tertiarySystemFill), in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("关闭问 AI")
    }

    // MARK: 聊天区

    private struct MessageRow: View {
        let message: AgentMessage
        @Environment(\.colorScheme) private var colorScheme
        /// v0.8.11：气泡改用离线 chat 页面渲染 Markdown/KaTeX，高度由 rfChatHeight 回传。
        @State private var contentHeight: CGFloat = 22

        var body: some View {
            let isUser = message.role == .user
            HStack(alignment: .top, spacing: 8) {
                if isUser { Spacer(minLength: 24) }
                if !isUser {
                    avatar(symbol: "cpu.fill", background: Color(uiColor: .secondarySystemGroupedBackground))
                }
                ChatMarkdownView(
                    source: message.content,
                    dark: colorScheme == .dark,
                    onAccent: isUser,
                    contentHeight: $contentHeight
                )
                .frame(height: contentHeight)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    isUser ? Color.accentColor : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                if isUser {
                    avatar(symbol: "person.crop.circle.fill", background: Color.accentColor.opacity(0.18))
                } else {
                    Spacer(minLength: 24)
                }
            }
        }

        private func avatar(symbol: String, background: Color) -> some View {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .semibold))
                .frame(width: 28, height: 28)
                .background(background, in: Circle())
                .foregroundStyle(symbol == "cpu.fill" ? Color.secondary : Color.accentColor)
        }
    }

    private var chatArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if session?.messages.isEmpty ?? true, !isSending {
                        Text("向当前项目提问，AI 引用资料会以气泡显示在这里。")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                    }
                    ForEach(session?.messages ?? []) { message in
                        MessageRow(message: message)
                            .id(message.id)
                    }
                    if isSending {
                        HStack(spacing: 8) {
                            Image(systemName: "cpu.fill")
                                .font(.system(size: 16, weight: .semibold))
                                .frame(width: 28, height: 28)
                                .background(Color(uiColor: .secondarySystemGroupedBackground), in: Circle())
                                .foregroundStyle(.secondary)
                            ProgressView().controlSize(.small)
                            Text("AI 正在检索项目并生成回答…")
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                            Spacer(minLength: 0)
                        }
                        .id("thinking")
                    }
                }
                .padding(.vertical, 4)
            }
            .onChange(of: session?.messages.count ?? 0) { _, _ in
                if let last = session?.messages.last {
                    withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(last.id, anchor: .bottom) }
                }
            }
            .onChange(of: isSending) { _, sending in
                if sending { withAnimation { proxy.scrollTo("thinking", anchor: .bottom) } }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(8)
        .background(Color(uiColor: .tertiarySystemFill).opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: 底部输入

    private var inputRow: some View {
        HStack(spacing: 8) {
            Button { saveChat() } label: {
                Image(systemName: "tray.and.arrow.down")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 40, height: 40)
                    .background(Color(uiColor: .tertiarySystemFill), in: Circle())
            }
            .buttonStyle(.plain)
            .disabled(project == nil || isSending || (session?.messages.isEmpty ?? true))
            .accessibilityLabel("保存聊天为 Markdown")

            ZStack(alignment: .trailing) {
                if recorderStarted {
                    HStack(spacing: 8) {
                        Image(systemName: "mic.fill").foregroundStyle(.red)
                        AIWaveBars()
                        Text(voice.transcript.isEmpty ? "正在聆听…" : String(voice.transcript.suffix(18)))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 34)
                    }
                    .padding(.horizontal, 12)
                } else {
                    TextField("短按文字，长按语音", text: $input, axis: .vertical)
                        .lineLimit(1...3)
                        .focused($inputFocused)
                        .padding(.horizontal, 12)
                        .padding(.trailing, 38)
                }
                Button { inputFocused = true } label: {
                    Image(systemName: recorderStarted ? "mic.fill" : "keyboard")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(recorderStarted ? .red : .secondary)
                        .frame(width: 36, height: 34)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(recorderStarted ? "正在录音" : "显示键盘")
            }
            .frame(minHeight: 40)
            .background(Color(uiColor: .tertiarySystemFill), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { inputSize = proxy.size }
                        .onChange(of: proxy.size) { _, newSize in inputSize = newSize }
                }
            )
            .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .simultaneousGesture(voiceGesture)
            .disabled(project == nil || isSending)

            Button { send() } label: {
                Image(systemName: "paperplane.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .frame(width: 40, height: 40)
                    .background(Color.accentColor, in: Circle())
                    .foregroundStyle(.white)
            }
            .buttonStyle(.plain)
            .disabled(project == nil || isSending || input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("发送")
        }
    }

    private var voiceGesture: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { value in
                if holdStart == nil {
                    holdStart = .now
                    scheduleVoiceArm()
                }
                if recorderStarted {
                    voiceSelection = arcSelection(at: value.location)
                } else if hypot(value.translation.width, value.translation.height) > 40 {
                    cancelVoiceArm()
                }
            }
            .onEnded { value in
                cancelVoiceArm()
                holdStart = nil
                guard recorderStarted else {
                    voiceSelection = nil
                    return
                }
                let selection = arcSelection(at: value.location)
                recorderStarted = false
                voiceSelection = nil
                let text = voice.stop()
                switch selection {
                case .cancel:
                    break
                case .transcribe, .none:
                    if !text.isEmpty { typewrite(text) }
                }
            }
    }

    private var arcStrip: some View {
        HStack {
            Spacer(minLength: 0)
            voiceArc(.cancel, symbol: "xmark", title: "取消")
            Spacer(minLength: 0)
            voiceArc(.transcribe, symbol: "text.alignleft", title: "转文字")
            Spacer(minLength: 0)
        }
        .frame(height: 62)
    }

    private func voiceArc(_ kind: AIVoiceArc, symbol: String, title: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .frame(width: 50, height: 50)
                .background(
                    voiceSelection == kind ? Color.accentColor : Color(uiColor: .tertiarySystemFill),
                    in: Circle()
                )
                .foregroundStyle(voiceSelection == kind ? Color.white : Color.secondary)
            Text(title)
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .animation(.easeOut(duration: 0.12), value: voiceSelection == kind)
    }

    private func arcSelection(at point: CGPoint) -> AIVoiceArc? {
        guard inputSize.width > 0, point.y < -8 else { return nil }
        let centerY: CGFloat = -44
        let radius: CGFloat = 54
        let left = CGPoint(x: inputSize.width * 0.25, y: centerY)
        let right = CGPoint(x: inputSize.width * 0.75, y: centerY)
        let dl = hypot(point.x - left.x, point.y - left.y)
        let dr = hypot(point.x - right.x, point.y - right.y)
        if dl < radius, dl <= dr { return .cancel }
        if dr < radius { return .transcribe }
        return nil
    }

    private func scheduleVoiceArm() {
        armWork?.cancel()
        let work = DispatchWorkItem {
            guard holdStart != nil, project != nil, !voice.isRecording else { return }
            voice.start()
            recorderStarted = true
        }
        armWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    private func cancelVoiceArm() {
        armWork?.cancel()
        armWork = nil
    }

    /// 右滑转文字：打字机效果写入输入框。
    private func typewrite(_ text: String) {
        typeTask?.cancel()
        input = ""
        let characters = Array(text)
        typeTask = Task { @MainActor in
            for (index, character) in characters.enumerated() {
                if Task.isCancelled { return }
                input.append(character)
                if index % 2 == 0 {
                    try? await Task.sleep(nanoseconds: 12_000_000)
                }
            }
        }
    }

    private struct AIWaveBars: View {
        var body: some View {
            TimelineView(.animation) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                HStack(spacing: 2) {
                    ForEach(0..<10, id: \.self) { index in
                        let level = 4 + abs(sin(t * 6 + Double(index) * 0.7)) * 12
                        RoundedRectangle(cornerRadius: 1)
                            .fill(Color.red.opacity(0.7))
                            .frame(width: 2.5, height: level)
                    }
                }
            }
        }
    }

    // MARK: 发送 / 保存 / 清空

    private func send() {
        guard let project else { return }
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !isSending else { return }
        input = ""
        isSending = true
        Task {
            do {
                var current: AgentSession
                if let existing = session {
                    current = existing
                } else {
                    let route = try store.repository.createAgentSession(project: project, title: String(text.prefix(20)))
                    current = try store.repository.loadAgentSession(route: route)
                }
                current.messages.append(AgentMessage(role: .user, content: text))
                let request = AppSettings.agentRequest(state: current.state, message: text, approvals: nil)
                let response = try await CoreService.chat(project: project, repository: store.repository, request: request)
                current.state = response.state
                current.pending = response.pending ?? []
                if let answer = response.answer, !answer.isEmpty {
                    current.messages.append(AgentMessage(role: .assistant, content: answer))
                }
                current.updatedAt = .now
                try store.repository.saveAgentSession(current, project: project)
                session = current
                store.rebuildIndex(for: project)
            } catch {
                errorMessage = error.localizedDescription
            }
            isSending = false
        }
    }

    private func saveChat() {
        guard let project, let session, !session.messages.isEmpty else { return }
        do {
            let file = try store.repository.exportAgentSession(session, project: project)
            store.rebuildIndex(for: project)
            store.notice = "聊天已保存为 \(file.name)"
            self.session = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func restoreCachedChat() {
        guard let project else { return }
        if session == nil { session = PadAskAICache.shared.sessions[project.id] }
        if input.isEmpty { input = PadAskAICache.shared.drafts[project.id] ?? "" }
    }

    /// v0.9.1：把阅读器选区送来的提示词放进输入框——不自动发送，由读者确认后发送。
    private func applyPendingPromptIfNeeded() {
        guard project != nil, let prompt = PadAskAICache.shared.pendingPrompt else { return }
        PadAskAICache.shared.pendingPrompt = nil
        input = prompt
        DispatchQueue.main.async { inputFocused = true }
    }

    private func saveCachedChat(projectID: UUID?) {
        guard let projectID else { return }
        PadAskAICache.shared.sessions[projectID] = session
        PadAskAICache.shared.drafts[projectID] = input
    }

    private func clearChat() {
        session = nil
        input = ""
        typeTask?.cancel()
        if let project {
            PadAskAICache.shared.sessions[project.id] = nil
            PadAskAICache.shared.drafts[project.id] = nil
        }
    }
}
