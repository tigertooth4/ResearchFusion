import SwiftUI
import PDFKit
import QuickLook

struct DocumentView: View {
    @EnvironmentObject private var store: LibraryStore
    @Environment(\.colorScheme) private var colorScheme
    let project: ResearchProject
    let file: FileNode

    @State private var content = ""
    @State private var savedContent = ""
    @State private var didLoadText = false
    @State private var isEditing = false
    @State private var fileURL: URL?
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var savedNotice = false
    @State private var fontScale = 1.0
    @State private var isConverting = false
    @State private var conversionResult: PDFConvertResult?
    @State private var convertedDocument: DocumentRoute?
    @State private var citeDocument: DocumentRoute?
    @State private var isPullingCite = false

    private var kind: DocumentKind { DocumentKind(filename: file.name) }
    private var hasChanges: Bool { content != savedContent }

    var body: some View {
        Group {
            if let loadError {
                ContentUnavailableView("无法打开文件", systemImage: "exclamationmark.doc", description: Text(loadError))
            } else {
                switch kind {
                case .markdown, .text:
                    textDocument
                case .pdf, .image, .other:
                    if let fileURL {
                        switch kind {
                        case .pdf: PDFDocumentView(url: fileURL).ignoresSafeArea(edges: .bottom)
                        case .image: ImageDocumentView(url: fileURL)
                        default: QuickLookDocumentView(url: fileURL).ignoresSafeArea(edges: .bottom)
                        }
                    } else {
                        ProgressView()
                    }
                }
            }
        }
        .navigationTitle(file.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if kind.supportsEditing {
                ToolbarItem(placement: .primaryAction) {
                    Button(isEditing ? "完成" : "编辑") {
                        if isEditing { save() }
                        isEditing.toggle()
                    }
                }
            }
            if kind == .markdown && !isEditing {
                ToolbarItem(placement: .secondaryAction) {
                    Button { fontScale = max(0.8, fontScale - 0.1) } label: { Label("缩小正文", systemImage: "textformat.size.smaller") }
                }
                ToolbarItem(placement: .secondaryAction) {
                    Button { fontScale = min(1.6, fontScale + 0.1) } label: { Label("放大正文", systemImage: "textformat.size.larger") }
                }
            }
            if kind == .pdf {
                ToolbarItem(placement: .secondaryAction) {
                    Button { convertPDF() } label: { Label("转换 Markdown", systemImage: "doc.text.magnifyingglass") }
                        .disabled(isConverting)
                }
            }
            if let fileURL {
                ToolbarItem(placement: .secondaryAction) {
                    ShareLink(item: fileURL) { Label("分享文件", systemImage: "square.and.arrow.up") }
                }
            }
        }
        .navigationDestination(item: $convertedDocument) { route in
            DocumentView(project: route.project, file: route.file)
        }
        .navigationDestination(item: $citeDocument) { route in
            DocumentView(project: route.project, file: route.file)
        }
        .task { await load() }
        .alert("操作未完成", isPresented: Binding(get: { actionError != nil }, set: { if !$0 { actionError = nil } })) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(actionError ?? "")
        }
        .alert("PDF 转换完成", isPresented: Binding(get: { conversionResult != nil }, set: { if !$0 { conversionResult = nil } })) {
            Button("打开 Markdown") {
                if let result = conversionResult {
                    let file = FileNode(
                        relativePath: result.mdPath,
                        name: URL(fileURLWithPath: result.mdPath).lastPathComponent,
                        isDirectory: false,
                        children: nil
                    )
                    convertedDocument = DocumentRoute(project: project, file: file)
                }
                conversionResult = nil
            }
            Button("留在 PDF", role: .cancel) { conversionResult = nil }
        } message: {
            if let result = conversionResult {
                Text("共 \(result.pages) 页，识别 \(result.textChars) 个字符、\(result.images) 张图片。分页和引用已按桌面管线处理。")
            }
        }
        .overlay(alignment: .bottom) {
            if savedNotice {
                Label("已保存", systemImage: "checkmark.circle.fill")
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(.regularMaterial, in: Capsule())
                    .padding(.bottom, 16)
                    .task {
                        try? await Task.sleep(for: .seconds(2))
                        savedNotice = false
                    }
            }
        }
        .overlay {
            if isConverting {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("SoMark 云端解析中…")
                    Text("之后将自动重建分页、front matter 和引用")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .padding(22)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
            }
        }
    }

    @ViewBuilder
    private var textDocument: some View {
        if isEditing {
            TextEditor(text: $content)
                .font(.system(.body, design: .monospaced))
                .scrollContentBackground(.hidden)
                .padding(12)
                .background(Color(uiColor: .systemBackground))
                .toolbar {
                    ToolbarItemGroup(placement: .keyboard) {
                        if hasChanges { Text("有未保存改动").font(.caption).foregroundStyle(.secondary) }
                        Spacer()
                        Button("保存") { save() }
                    }
                }
        } else if kind == .markdown, !didLoadText {
            ProgressView("正在加载笔记…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(uiColor: .systemBackground))
        } else if kind == .markdown, let root = try? store.repository.rootURL(for: project) {
            MarkdownReaderView(
                source: content,
                projectRoot: root,
                baseRel: file.relativePath,
                dark: colorScheme == .dark,
                fontScale: fontScale,
                onCite: openCite
            )
            .ignoresSafeArea(edges: .bottom)
        } else {
            ScrollView {
                Text(content)
                    .font(.system(.body, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            .background(Color(uiColor: .systemBackground))
        }
    }

    /// v0.6.0：点 @引文 → 本地 literature/<slug>/ 直接打开；没有则查 Zotero 并自动拉取（PDF→Markdown）后打开
    private func openCite(_ slug: String) {
        if let node = try? store.repository.citePaper(project: project, slug: slug) {
            store.recordPageOpen(project: project, file: node)
            citeDocument = DocumentRoute(project: project, file: node)
            return
        }
        guard !isPullingCite else { return }
        isPullingCite = true
        store.notice = "正在从 Zotero 拉取 @\(slug)…"
        Task {
            defer { isPullingCite = false }
            do {
                guard let item = try await CoreService.zoteroLookup(
                    configuration: AppSettings.zoteroConfiguration,
                    slug: slug
                ) else {
                    store.notice = "Zotero 中未找到 @\(slug) 对应条目"
                    return
                }
                let result = try await CoreService.importZotero(
                    project: project,
                    repository: store.repository,
                    configuration: AppSettings.zoteroConfiguration,
                    key: item.key
                )
                store.rebuildIndex(for: project)
                let file = FileNode(
                    relativePath: result.relPaper,
                    name: URL(fileURLWithPath: result.relPaper).lastPathComponent,
                    isDirectory: false,
                    children: nil
                )
                store.recordPageOpen(project: project, file: file)
                citeDocument = DocumentRoute(project: project, file: file)
                store.notice = "已从 Zotero 拉取：\(result.relDir)"
            } catch {
                store.notice = "拉取 @\(slug) 失败：\(error.localizedDescription)"
            }
        }
    }

    private func load() async {
        store.recordPageOpen(project: project, file: file)
        do {
            fileURL = try store.repository.fileURL(project: project, file: file)
            if kind.supportsEditing {
                let repository = store.repository
                let project = self.project
                let file = self.file
                let text = try await Task.detached(priority: .userInitiated) {
                    try repository.readText(project: project, file: file)
                }.value
                content = text
                savedContent = text
                didLoadText = true
            }
            loadError = nil
        } catch {
            didLoadText = true
            loadError = error.localizedDescription
        }
    }

    private func save() {
        do {
            try store.repository.writeText(project: project, file: file, content: content)
            savedContent = content
            savedNotice = true
            store.rebuildIndex(for: project)
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func convertPDF() {
        guard kind == .pdf, !isConverting else { return }
        isConverting = true
        actionError = nil
        Task {
            do {
                conversionResult = try await CoreService.convertPDF(
                    project: project,
                    file: file,
                    repository: store.repository,
                    configuration: AppSettings.oxrConfiguration
                )
                store.rebuildIndex(for: project)
            } catch {
                actionError = error.localizedDescription
            }
            isConverting = false
        }
    }
}

private enum DocumentKind {
    case markdown, text, pdf, image, other

    init(filename: String) {
        switch filename.pathExtension.lowercased() {
        case "md": self = .markdown
        case "txt", "bib", "tex", "json", "yaml", "yml", "log": self = .text
        case "pdf": self = .pdf
        case "png", "jpg", "jpeg", "heic", "gif", "webp": self = .image
        default: self = .other
        }
    }

    var supportsEditing: Bool { self == .markdown || self == .text }
}

private struct PDFDocumentView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.document = PDFDocument(url: url)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        if view.document?.documentURL != url { view.document = PDFDocument(url: url) }
    }
}

private struct ImageDocumentView: View {
    let url: URL
    @State private var scale: CGFloat = 1
    @State private var lastScale: CGFloat = 1

    var body: some View {
        GeometryReader { proxy in
            ScrollView([.horizontal, .vertical]) {
                if let data = try? Data(contentsOf: url), let image = UIImage(data: data) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(width: proxy.size.width * scale)
                        .padding(scale > 1 ? 20 : 0)
                } else {
                    ContentUnavailableView("图片解码失败", systemImage: "photo")
                }
            }
            .gesture(
                MagnifyGesture()
                    .onChanged { value in scale = min(max(lastScale * value.magnification, 1), 6) }
                    .onEnded { _ in lastScale = scale }
            )
            .onTapGesture(count: 2) {
                withAnimation { scale = scale > 1 ? 1 : 2; lastScale = scale }
            }
        }
        .background(Color(uiColor: .systemBackground))
    }
}

private struct QuickLookDocumentView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        controller.reloadData()
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        let url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}
