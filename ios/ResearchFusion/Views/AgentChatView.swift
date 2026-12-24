import SwiftUI

/** v0.7.4：快捷指令——一键填入输入框（AI 独立入口的固定招式） */
private let QUICK_PROMPTS: [String] = [
    "请基于本项目库中的资料回答：",
    "请阅读项目背景，帮我头脑风暴研究思路与可能的切入点。",
    "请梳理项目里各篇文献的主题脉络，写一段文献综述草稿。",
    "请检查项目库中最近的笔记，列出未解决的疑问和待办。",
]

/// 胶囊上显示的前 8 个字
private func promptPrefix(_ prompt: String) -> String {
    let trimmed = prompt.trimmingCharacters(in: .whitespaces)
    return String(trimmed.prefix(8))
}

struct AgentChatView: View {
    @EnvironmentObject private var store: LibraryStore
    let route: AgentChatRoute
    /// v0.8.2：全局悬浮条（由 HomeView 显式下发）。
    var padBar: PadBarChrome? = nil
    /// v0.8.2：侧栏开关。
    var padSidebar: PadSidebarControl? = nil

    @State private var session: AgentSession?
    @State private var input = ""
    @State private var isSending = false
    @State private var loadError: String?
    @State private var decisions: [Int: Bool] = [:]
    @State private var exportedDocument: DocumentRoute?
    @StateObject private var voiceInput = VoiceInputController()

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 14) {
                    if let session {
                        if session.messages.isEmpty && session.pending.isEmpty {
                            ContentUnavailableView(
                                "询问当前研究项目",
                                systemImage: "bubble.left.and.bubble.right",
                                description: Text("AI 可检索、读取项目文件；写文件必须经过你的审批。")
                            )
                            .padding(.top, 60)
                        }
                        ForEach(session.messages) { message in
                            MessageBubble(message: message)
                                .id(message.id)
                        }
                        if !session.pending.isEmpty {
                            approvalCard(session.pending)
                        }
                    } else if let loadError {
                        ContentUnavailableView("无法打开对话", systemImage: "exclamationmark.bubble", description: Text(loadError))
                    } else {
                        ProgressView().padding(.top, 60)
                    }
                    if isSending {
                        HStack {
                            ProgressView().controlSize(.small)
                            Text("AI 正在检索项目并生成回答…")
                                .font(.footnote).foregroundStyle(.secondary)
                            Spacer()
                        }
                        .padding(.horizontal, 18)
                    }
                }
                .padding(.vertical, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: session?.messages.count) { _, _ in
                if let id = session?.messages.last?.id {
                    withAnimation { proxy.scrollTo(id, anchor: .bottom) }
                }
            }
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle(session?.title ?? route.title)
        .navigationBarTitleDisplayMode(.inline)
        .overlay {
            if let padBar {
                PadBarHost(chrome: padBar)
            }
        }
        .modifier(PadSidebarToolbar(control: padSidebar))
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { exportMarkdown() } label: { Label("导出 Markdown", systemImage: "square.and.arrow.up") }
                        .disabled(session == nil)
                    Label("写操作：逐条审批", systemImage: "hand.raised.fill")
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .frame(width: 30, height: 30)
                        .contentShape(Rectangle())
                }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationDestination(item: $exportedDocument) { route in
            DocumentView(project: route.project, file: route.file, padBar: padBar, padSidebar: padSidebar)
        }
        .task { load() }
        .alert("操作未完成", isPresented: Binding(get: { loadError != nil }, set: { if !$0 { loadError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(loadError ?? "")
        }
    }

    private var composer: some View {
        VStack(spacing: 6) {
            // v0.7.4：快捷指令——AI 独立入口的一键操作（填入输入框，可改后再发）
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(QUICK_PROMPTS, id: \.self) { prompt in
                        Button {
                            input = prompt
                        } label: {
                            Text(promptPrefix(prompt))
                                .font(.system(size: 11, weight: .medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(Color(uiColor: .tertiarySystemGroupedBackground), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isSending || session == nil)
                    }
                }
                .padding(.horizontal, 14)
            }
            HStack(alignment: .bottom, spacing: 10) {
            TextField("询问库内内容…", text: $input, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.plain)
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
            // v0.6.6：语音提问——点按开始说话，实时转写进输入框；再点一次结束，确认后发送
            Button {
                voiceInput.toggle()
            } label: {
                Image(systemName: voiceInput.isRecording ? "stop.circle.fill" : "mic.circle.fill")
                    .font(.system(size: 34))
                    .foregroundStyle(voiceInput.isRecording ? Color.red : Color.accentColor)
                    .symbolEffect(.pulse, isActive: voiceInput.isRecording)
            }
            .disabled(isSending || session == nil)
            .accessibilityLabel(voiceInput.isRecording ? "结束语音输入" : "语音提问")
            Button {
                send()
            } label: {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 34))
            }
            .disabled(isSending || input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || session == nil)
            .accessibilityLabel("发送")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        }
        .background(.bar)
        .onChange(of: voiceInput.transcript) { _, text in
            // 实时转写直接映到输入框，结束（transcript 停止变化）后可再编辑
            if voiceInput.isRecording || !text.isEmpty {
                input = text
            }
        }
        .onChange(of: voiceInput.errorMessage) { _, message in
            if let message {
                loadError = message
                voiceInput.errorMessage = nil
            }
        }
        .onDisappear {
            if voiceInput.isRecording { voiceInput.stop() }
        }
    }

    @ViewBuilder
    private func approvalCard(_ pending: [AgentPendingAction]) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("AI 请求修改项目", systemImage: "hand.raised.fill")
                .font(.headline).foregroundStyle(.orange)
            ForEach(pending) { action in
                VStack(alignment: .leading, spacing: 8) {
                    Text(action.title).font(.subheadline.weight(.semibold))
                    Text(action.detail)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if action.tool == "run_python" {
                        Text("iOS 不支持本地 Python，提交时会自动拒绝。")
                            .font(.caption).foregroundStyle(.orange)
                    }
                    HStack(spacing: 12) {
                        Button {
                            decisions[action.id] = true
                        } label: {
                            Label("允许", systemImage: "checkmark")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(decisions[action.id] == true ? .green : .gray)
                        .disabled(action.tool == "run_python")
                        Button {
                            decisions[action.id] = false
                        } label: {
                            Label("拒绝", systemImage: "xmark")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(decisions[action.id] == false ? .red : .primary)
                    }
                }
                .padding(12)
                .background(Color(uiColor: .tertiarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
            }
            Button("提交审批并继续") { submitApprovals() }
                .buttonStyle(.borderedProminent)
                .frame(maxWidth: .infinity)
                .disabled(isSending || pending.contains { decisions[$0.id] == nil })
        }
        .padding(15)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
        .padding(.horizontal, 14)
    }

    private func load() {
        do {
            session = try store.repository.loadAgentSession(route: route)
            decisions = Dictionary(uniqueKeysWithValues: (session?.pending ?? []).map { ($0.id, false) })
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func send() {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, session != nil else { return }
        input = ""
        session?.messages.append(AgentMessage(role: .user, content: text))
        session?.updatedAt = .now
        try? store.repository.saveAgentSession(session!, project: route.project)
        perform(message: text, approvals: nil)
    }

    private func submitApprovals() {
        guard let pending = session?.pending else { return }
        let approvals = pending.map { action in
            AgentApproval(
                id: action.id,
                approve: action.tool == "run_python" ? false : (decisions[action.id] ?? false),
                note: action.tool == "run_python" ? "iOS 版不支持本地 Python。" : nil
            )
        }
        perform(message: nil, approvals: approvals)
    }

    private func perform(message: String?, approvals: [AgentApproval]?) {
        guard var current = session else { return }
        isSending = true
        loadError = nil
        let request = AppSettings.agentRequest(state: current.state, message: message, approvals: approvals)
        Task {
            do {
                let response = try await CoreService.chat(project: route.project, repository: store.repository, request: request)
                current = session ?? current
                current.state = response.state
                current.pending = response.pending ?? []
                if let answer = response.answer, !answer.isEmpty {
                    current.messages.append(AgentMessage(role: .assistant, content: answer))
                }
                current.updatedAt = .now
                try store.repository.saveAgentSession(current, project: route.project)
                session = current
                decisions = Dictionary(uniqueKeysWithValues: current.pending.map { ($0.id, false) })
                if current.pending.isEmpty {
                    decisions = [:]
                    // v0.6.0：无待审批操作 → 自动存纯 Markdown 存档（同一会话覆盖同一文件）
                    _ = try? store.repository.exportAgentSession(current, project: route.project)
                    store.rebuildIndex(for: route.project)
                }
                if approvals != nil { store.rebuildIndex(for: route.project) }
            } catch {
                loadError = error.localizedDescription
            }
            isSending = false
        }
    }

    private func exportMarkdown() {
        guard let session else { return }
        do {
            let file = try store.repository.exportAgentSession(session, project: route.project)
            store.rebuildIndex(for: route.project)
            exportedDocument = DocumentRoute(project: route.project, file: file)
        } catch {
            loadError = error.localizedDescription
        }
    }
}

private struct MessageBubble: View {
    let message: AgentMessage

    @Environment(\.colorScheme) private var colorScheme
    /// Web 渲染完成后由 rfChatHeight 回报；初值为单行估算高度，避免首次布局跳动过大。
    @State private var contentHeight: CGFloat = 22

    var body: some View {
        HStack(alignment: .top) {
            if message.role == .user { Spacer(minLength: 42) }
            VStack(alignment: .leading, spacing: 4) {
                // v0.9.2（2.4 视觉分离）：AI 回复加显式标签，读者消息仍靠右且使用强调色。
                if message.role == .assistant {
                    Text("AI")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .padding(.leading, 4)
                }
                ChatMarkdownView(
                    source: message.content,
                    dark: colorScheme == .dark,
                    onAccent: message.role == .user,
                    contentHeight: $contentHeight
                )
                .frame(height: contentHeight)
                // v0.6.6：Markdown/KaTeX 由离线 chat 页面渲染（与阅读器同一管线），
                // 替代原先 AttributedString(markdown:)——后者不认 $...$ / $$...$$。
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .background(
                    message.role == .user ? Color.accentColor : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 17, style: .continuous)
                )
                .overlay(alignment: .leading) {
                    Capsule()
                        .fill(message.role == .assistant ? Color.teal : Color.white.opacity(0.8))
                        .frame(width: 3)
                        .padding(.vertical, 11)
                        .offset(x: 5)
                }
            }
            if message.role == .assistant { Spacer(minLength: 30) }
        }
        .padding(.horizontal, 14)
    }
}
