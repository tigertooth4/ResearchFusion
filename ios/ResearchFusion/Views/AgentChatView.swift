import SwiftUI

struct AgentChatView: View {
    @EnvironmentObject private var store: LibraryStore
    let route: AgentChatRoute

    @State private var session: AgentSession?
    @State private var input = ""
    @State private var isSending = false
    @State private var loadError: String?
    @State private var decisions: [Int: Bool] = [:]
    @State private var exportedDocument: DocumentRoute?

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
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button { exportMarkdown() } label: { Label("导出 Markdown", systemImage: "square.and.arrow.up") }
                        .disabled(session == nil)
                    Label("写操作：逐条审批", systemImage: "hand.raised.fill")
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .navigationDestination(item: $exportedDocument) { route in
            DocumentView(project: route.project, file: route.file)
        }
        .task { load() }
        .alert("操作未完成", isPresented: Binding(get: { loadError != nil }, set: { if !$0 { loadError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(loadError ?? "")
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("询问库内内容…", text: $input, axis: .vertical)
                .lineLimit(1...5)
                .textFieldStyle(.plain)
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16))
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
        .background(.bar)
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

    private var markdown: AttributedString {
        (try? AttributedString(markdown: message.content)) ?? AttributedString(message.content)
    }

    var body: some View {
        HStack {
            if message.role == .user { Spacer(minLength: 42) }
            Text(markdown)
                .font(.body)
                .lineSpacing(4)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .foregroundStyle(message.role == .user ? Color.white : Color.primary)
                .background(
                    message.role == .user ? Color.accentColor : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 17, style: .continuous)
                )
            if message.role == .assistant { Spacer(minLength: 30) }
        }
        .padding(.horizontal, 14)
    }
}
