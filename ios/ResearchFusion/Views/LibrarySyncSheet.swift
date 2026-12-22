import SwiftUI

/// 库级 WebDAV 同步模式：双向合并（不传播删除）或两个方向的镜像。
enum LibrarySyncMode: String, CaseIterable, Identifiable {
    case merge
    case mirrorLocal
    case mirrorRemote

    var id: String { rawValue }

    var title: String {
        switch self {
        case .merge: "双向合并"
        case .mirrorLocal: "以本地为准"
        case .mirrorRemote: "以远程为准"
        }
    }

    var detail: String {
        switch self {
        case .merge:
            "上传本地新增和修改，拉取远端新增和修改；删除不在两端之间传播，最安全。"
        case .mirrorLocal:
            "本地为权威端：上传本地全部新增和修改，覆盖远端同名文件，并删除远端多余文件。"
        case .mirrorRemote:
            "远端为权威端：拉取远端全部新增和修改，覆盖本地同名文件，本地多余文件移入回收站。"
        }
    }

    var mirrorMode: WebDAVMirrorMode? {
        switch self {
        case .merge: nil
        case .mirrorLocal: .mirrorLocal
        case .mirrorRemote: .mirrorRemote
        }
    }
}

/// 从首页 RF 菜单进入的整库同步面板：选定模式后可逐个同步项目，也可一键同步全部。
struct LibrarySyncSheet: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.dismiss) private var dismiss
    @AppStorage("rf.sync.mode") private var modeRaw = LibrarySyncMode.merge.rawValue

    @State private var busyProject: UUID?
    @State private var busyAll = false
    @State private var busyRemoteName: String?
    @State private var busyAllRemote = false
    @State private var loadingRemote = false
    @State private var remoteProjects: [String] = []
    @State private var remoteError: String?
    @State private var remoteDownloadError: String?
    @State private var progressTitle = "WebDAV 同步中…"
    @State private var results: [UUID: String] = [:]
    @State private var pendingPreview: PendingPreview?
    @State private var confirmSyncAll = false

    private struct PendingPreview: Identifiable {
        let project: ResearchProject
        let preview: WebDAVSyncPreview
        var id: UUID { project.id }
    }

    private var mode: LibrarySyncMode {
        LibrarySyncMode(rawValue: modeRaw) ?? .merge
    }

    private var webdavReady: Bool {
        !AppSettings.webdavURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !AppSettings.webdavUser.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !AppSettings.webdavPassword.isEmpty
    }

    private var anyBusy: Bool {
        store.syncInProgress || busyProject != nil || busyAll || busyRemoteName != nil || busyAllRemote
    }

    private var missingRemoteProjects: [String] {
        let localNames = Set(store.projects.map(\.name))
        return remoteProjects.filter { !localNames.contains($0) }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("同步模式", selection: $modeRaw) {
                        ForEach(LibrarySyncMode.allCases) { option in
                            Text(option.title).tag(option.rawValue)
                        }
                    }
                    .pickerStyle(.segmented)
                    .disabled(anyBusy)
                } footer: {
                    Text(mode.detail)
                }

                if !webdavReady {
                    Section {
                        Label("尚未配置 WebDAV，请先在「设置」中填写地址、账号和密码。", systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.orange)
                    }
                }

                Section {
                    Button {
                        if mode == .merge { syncAll() } else { confirmSyncAll = true }
                    } label: {
                        HStack {
                            if busyAll { ProgressView().controlSize(.small) }
                            Text(busyAll ? "正在同步全部项目…" : "同步全部（\(store.projects.count) 个项目）")
                        }
                    }
                    .disabled(!webdavReady || anyBusy || store.projects.isEmpty)
                } footer: {
                    Text("镜像模式会先逐项目检查变更，跳过已一致的项目；删除数量超过目标端 50% 的项目会被自动阻止。")
                }

                Section {
                    if loadingRemote {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("正在读取远端项目…").foregroundStyle(.secondary)
                        }
                    } else if let remoteError {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(remoteError, systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.orange)
                            Button("重试") { Task { await loadRemoteProjects() } }
                        }
                    } else {
                        if let remoteDownloadError {
                            Label(remoteDownloadError, systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.orange)
                        }
                        if missingRemoteProjects.isEmpty {
                            Text(remoteProjects.isEmpty
                                 ? "远端 ResearchFusion/ 下还没有项目。"
                                 : "远端项目均已在本机库中。")
                                .foregroundStyle(.secondary)
                        }
                        ForEach(missingRemoteProjects, id: \.self) { name in
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(name)
                                    Text("仅存在于远端，尚未下载到本机")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 0)
                                if busyRemoteName == name {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Button {
                                        downloadRemoteProject(name)
                                    } label: {
                                        Image(systemName: "arrow.down.circle")
                                    }
                                    .buttonStyle(.borderless)
                                    .accessibilityLabel("下载远端项目 \(name)")
                                }
                            }
                        }
                        if !missingRemoteProjects.isEmpty {
                            Button {
                                downloadAllRemoteProjects()
                            } label: {
                                HStack {
                                    if busyAllRemote { ProgressView().controlSize(.small) }
                                    Text(busyAllRemote
                                         ? "正在下载远端项目…"
                                         : "下载全部远端项目（\(missingRemoteProjects.count) 个）")
                                }
                            }
                            .disabled(anyBusy)
                        }
                    }
                } header: {
                    HStack {
                        Text("远端项目")
                        Spacer()
                        Button {
                            Task { await loadRemoteProjects() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .buttonStyle(.borderless)
                        .disabled(loadingRemote || anyBusy)
                    }
                } footer: {
                    Text("远端项目会在本机新建同名项目，并以远端为权威端下载全部内容。以本地为准模式不会自动下载，避免空项目覆盖远端。")
                }

                Section("逐个同步") {
                    if store.projects.isEmpty {
                        Text("还没有项目，请先在首页新建或导入。")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(store.projects) { project in
                        row(project)
                    }
                }
            }
            .navigationTitle("WebDAV 同步")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .overlay(alignment: .bottom) {
                if anyBusy {
                    HStack(spacing: 9) {
                        ProgressView().controlSize(.small)
                        Text(store.syncProgress ?? progressTitle)
                            .lineLimit(2)
                    }
                    .padding(.horizontal, 16).padding(.vertical, 12)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.bottom, 18)
                }
            }
            .sheet(item: $pendingPreview) { item in
                SyncPreviewSheet(preview: item.preview) {
                    let project = item.project
                    let preview = item.preview
                    pendingPreview = nil
                    executeMirror(project: project, mode: preview.mode)
                }
            }
            .confirmationDialog("同步全部项目", isPresented: $confirmSyncAll, titleVisibility: .visible) {
                Button(mode == .mirrorLocal ? "以本地覆盖全部远端" : "以远端覆盖全部本地", role: .destructive) { syncAll() }
                Button("取消", role: .cancel) {}
            } message: {
                Text(mode.detail)
            }
        }
        .task { await loadRemoteProjects() }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private func row(_ project: ResearchProject) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 7) {
                    ProjectIconView(icon: project.icon, fallback: String(project.name.prefix(1)), size: 18, fallbackSystemImage: project.type.symbol)
                    Text(project.name)
                }
                if let result = results[project.id] {
                    Text(result)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                } else if let pending = store.pendingSyncNotes[project.id] {
                    Text("自动同步暂停 · \(pending)")
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            if busyProject == project.id {
                ProgressView().controlSize(.small)
            } else {
                Button {
                    syncOne(project)
                } label: {
                    Image(systemName: "arrow.triangle.2.circlepath")
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("同步 \(project.name)")
            }
        }
        .disabled(!webdavReady || anyBusy)
        .contentShape(Rectangle())
    }

    // MARK: - 单个项目

    private func syncOne(_ project: ResearchProject) {
        guard !anyBusy else { return }
        if mode == .merge {
            runMerge(project)
        } else if let mirror = mode.mirrorMode {
            previewThenConfirm(project, mode: mirror)
        }
    }

    private func previewThenConfirm(_ project: ResearchProject, mode: WebDAVMirrorMode) {
        guard store.beginBackgroundSync("正在检查 \(project.name) 的变更…") else { return }
        busyProject = project.id
        progressTitle = "正在检查 \(project.name) 的变更…"
        Task {
            defer {
                busyProject = nil
                store.endBackgroundSync()
            }
            do {
                let preview = try await CoreService.previewMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                if preview.changeCount == 0 {
                    results[project.id] = "本地与远端已一致"
                } else {
                    pendingPreview = PendingPreview(project: project, preview: preview)
                }
            } catch {
                results[project.id] = error.localizedDescription
            }
        }
    }

    private func executeMirror(project: ResearchProject, mode: WebDAVMirrorMode) {
        guard store.beginBackgroundSync("\(project.name)：\(mode.title)同步中…") else { return }
        busyProject = project.id
        progressTitle = "\(project.name)：\(mode.title)同步中…"
        Task {
            defer {
                busyProject = nil
                store.endBackgroundSync()
            }
            do {
                let report = try await CoreService.executeMirror(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration,
                    mode: mode
                )
                results[project.id] = report.summary
                store.rebuildIndex(for: project)
                store.refreshProjectAppearances()
            } catch {
                results[project.id] = error.localizedDescription
            }
        }
    }

    private func runMerge(_ project: ResearchProject) {
        guard store.beginBackgroundSync("\(project.name)：双向合并中…") else { return }
        busyProject = project.id
        progressTitle = "\(project.name)：双向合并中…"
        Task {
            defer {
                busyProject = nil
                store.endBackgroundSync()
            }
            do {
                let report = try await CoreService.synchronize(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.webdavConfiguration
                )
                results[project.id] = report.summary
                store.rebuildIndex(for: project)
                store.refreshProjectAppearances()
            } catch {
                results[project.id] = error.localizedDescription
            }
        }
    }

    // MARK: - 远端项目发现与下载

    private func loadRemoteProjects() async {
        guard webdavReady, !loadingRemote else { return }
        loadingRemote = true
        remoteError = nil
        remoteDownloadError = nil
        do {
            remoteProjects = try await store.remoteProjectNames()
        } catch {
            remoteError = error.localizedDescription
        }
        loadingRemote = false
    }

    private func downloadRemoteProject(_ remoteName: String) {
        guard !anyBusy else { return }
        guard store.beginBackgroundSync("正在下载远端项目 \(remoteName)…") else { return }
        busyRemoteName = remoteName
        progressTitle = "正在下载远端项目 \(remoteName)…"
        Task {
            defer {
                busyRemoteName = nil
                store.endBackgroundSync()
            }
            do {
                let (project, summary) = try await store.importRemoteProject(named: remoteName)
                results[project.id] = summary
                remoteProjects.removeAll { $0 == remoteName }
                remoteDownloadError = nil
                store.notice = "已下载远端项目「\(project.name)」：\(summary)"
            } catch {
                remoteDownloadError = "下载「\(remoteName)」失败：\(error.localizedDescription)"
            }
        }
    }

    private func downloadAllRemoteProjects() {
        guard !anyBusy else { return }
        let names = missingRemoteProjects
        guard !names.isEmpty else { return }
        guard store.beginBackgroundSync("正在下载 \(names.count) 个远端项目…") else { return }
        busyAllRemote = true
        progressTitle = "正在下载 \(names.count) 个远端项目…"
        Task {
            defer {
                busyAllRemote = false
                store.endBackgroundSync()
            }
            var lines: [String] = []
            for name in names {
                do {
                    let (project, summary) = try await store.importRemoteProject(named: name)
                    remoteProjects.removeAll { $0 == name }
                    lines.append("「\(project.name)」：\(summary)")
                } catch {
                    lines.append("「\(name)」下载失败：\(error.localizedDescription)")
                }
            }
            store.notice = lines.isEmpty ? "没有需要下载的远端项目" : lines.joined(separator: "\n")
        }
    }

    // MARK: - 全部项目

    private func syncAll() {
        guard !anyBusy, webdavReady else { return }
        guard !store.projects.isEmpty else { return }
        guard store.beginBackgroundSync("正在同步全部项目…") else { return }
        busyAll = true
        progressTitle = "正在同步全部项目…"
        Task {
            let lines = await store.performLibrarySync(mode: mode)
            for line in lines {
                results[line.projectID] = line.text
            }
            store.notice = lines.isEmpty ? "全部项目已与远端一致" : lines.map(\.text).joined(separator: "\n")
            busyAll = false
            store.endBackgroundSync()
            await loadRemoteProjects()
        }
    }
}
