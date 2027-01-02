import SwiftUI
import UIKit

// MARK: - v0.9.19: desktop v0.15.0 / v0.16.0 research tools

private func citationVerdictTitle(_ verdict: String) -> String {
    switch verdict {
    case "verified": "已核实"
    case "needs_review": "需人工核对"
    default: "无法匹配"
    }
}

private func citationVerdictColor(_ verdict: String) -> Color {
    switch verdict {
    case "verified": RFTheme.success
    case "needs_review": RFTheme.warning
    default: RFTheme.error
    }
}

private func citationFieldTitle(_ field: String) -> String {
    switch field {
    case "title": "题名"
    case "authors": "作者"
    case "year": "年份"
    case "venue": "出处"
    case "volume": "卷"
    case "issue": "期"
    case "pages": "页码"
    case "doi": "DOI"
    case "arxiv": "arXiv"
    case "pmid": "PMID"
    default: field
    }
}

private func sourceDisplayName(_ source: String) -> String {
    switch source.lowercased() {
    case "arxiv": "arXiv"
    case "openalex": "OpenAlex"
    case "pubmed": "PubMed"
    case "crossref": "Crossref"
    case "datacite": "DataCite"
    default: source
    }
}

/// 从 Markdown 正文提取参考文献行；没有 References 标题时退化为含 DOI/arXiv/PMID 的行。
enum CitationReferenceExtractor {
    static func references(from text: String) -> [String] {
        let lines = text.components(separatedBy: .newlines)
        var inReferences = false
        var found: [String] = []
        for rawLine in lines {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            let plain = line.replacingOccurrences(of: "#", with: "")
                .trimmingCharacters(in: .whitespaces)
            let lower = plain.lowercased()
            if lower == "references" || lower == "bibliography" || plain == "参考文献" {
                inReferences = true
                continue
            }
            if inReferences && line.hasPrefix("#") { break }
            guard inReferences else { continue }
            let stripped = line.replacingOccurrences(
                of: #"^\s*(?:\[\d+\]|\(\d+\)|\d+[.)])\s*"#,
                with: "",
                options: .regularExpression
            ).trimmingCharacters(in: .whitespacesAndNewlines)
            if !stripped.isEmpty { found.append(stripped) }
        }
        if !found.isEmpty { return found }
        return lines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { line in
                let lower = line.lowercased()
                return line.count > 12 && (
                    lower.contains("doi.org/") || lower.contains("arxiv:") ||
                    lower.contains("pubmed") || lower.contains("pmid")
                )
            }
    }
}

struct CitationVerifySheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var input: String
    @State private var result: CitationVerifyResult?
    @State private var selectedFilter = "all"
    @State private var isRunning = false
    @State private var errorMessage: String?

    init(initialReferences: [String]) {
        _input = State(initialValue: initialReferences.joined(separator: "\n"))
    }

    private var references: [String] {
        input.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private var filteredReferences: [ReferenceVerification] {
        guard let result else { return [] }
        switch selectedFilter {
        case "verified": return result.references.filter { $0.verdict == "verified" }
        case "review": return result.references.filter { $0.verdict == "needs_review" }
        case "not_found": return result.references.filter { $0.verdict == "not_found" }
        default: return result.references
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if let result {
                    resultView(result)
                } else {
                    inputView
                }
            }
            .background(RFTheme.canvas)
            .navigationTitle("引用核验")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if result != nil {
                    ToolbarItem(placement: .primaryAction) {
                        Button("重新核验") {
                            self.result = nil
                            self.errorMessage = nil
                        }
                    }
                }
            }
            .alert("操作未完成", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("知道了", role: .cancel) {}
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private var inputView: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("每行一条参考文献。联网查 Crossref / OpenAlex / arXiv / PubMed / DataCite；不调用 LLM、不读取 Zotero 库。")
                .font(.footnote)
                .foregroundStyle(.secondary)
            TextEditor(text: $input)
                .font(.system(size: 13, design: .monospaced))
                .scrollContentBackground(.hidden)
                .padding(8)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(RFTheme.surfaceSoft, in: RoundedRectangle(cornerRadius: RFTheme.Radius.md))
                .overlay {
                    RoundedRectangle(cornerRadius: RFTheme.Radius.md)
                        .stroke(RFTheme.hairline, lineWidth: 1)
                }
            HStack(spacing: 12) {
                Text("\(references.count) 条（单次最多 500 条）")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button("开始核验") { runVerify() }
                    .buttonStyle(RFPrimaryButtonStyle())
                    .disabled(references.isEmpty || isRunning)
            }
            if isRunning {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("正在查询公开文献源并比对字段…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(16)
    }

    private func runVerify() {
        let batch = Array(references.prefix(500))
        guard !batch.isEmpty else {
            errorMessage = "请先输入至少一条参考文献。"
            return
        }
        isRunning = true
        errorMessage = nil
        Task {
            do {
                let value = try await CoreService.citationVerify(references: batch)
                await MainActor.run {
                    result = value
                    selectedFilter = "all"
                    isRunning = false
                }
            } catch {
                await MainActor.run {
                    errorMessage = error.localizedDescription
                    isRunning = false
                }
            }
        }
    }

    private func resultView(_ result: CitationVerifyResult) -> some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                Text("三态：已核实 / 需人工核对 / 无法匹配。已核实不代表绝对无误，请人工复核。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Picker("筛选", selection: $selectedFilter) {
                    Text("全部 \(result.total)").tag("all")
                    Text("已核实 \(result.verified)").tag("verified")
                    Text("需人工核对 \(result.needsReview)").tag("review")
                    Text("无法匹配 \(result.notFound)").tag("not_found")
                }
                .pickerStyle(.segmented)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(RFTheme.surface)
            Divider()
            if filteredReferences.isEmpty {
                ContentUnavailableView("此筛选下没有记录", systemImage: "checkmark.seal")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(filteredReferences, id: \.row) { reference in
                    NavigationLink {
                        CitationReferenceDetail(reference: reference)
                    } label: {
                        CitationReferenceRow(reference: reference)
                    }
                    .listRowBackground(RFTheme.canvas)
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(RFTheme.canvas)
            }
        }
    }
}

private struct CitationReferenceRow: View {
    let reference: ReferenceVerification

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Circle()
                .fill(citationVerdictColor(reference.verdict))
                .frame(width: 8, height: 8)
                .padding(.top, 5)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(reference.row). \(reference.parsed.title.isEmpty ? reference.raw : reference.parsed.title)")
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                Text(reference.raw)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                Text(citationVerdictTitle(reference.verdict))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(citationVerdictColor(reference.verdict))
            }
        }
        .padding(.vertical, 2)
    }
}

private struct CitationReferenceDetail: View {
    let reference: ReferenceVerification

    private var parsedFieldRows: [(String, String)] {
        let p = reference.parsed
        return [
            ("题名", p.title), ("作者", p.authors), ("年份", p.year), ("出处", p.venue),
            ("卷 / 期", [p.volume, p.issue].filter { !$0.isEmpty }.joined(separator: " / ")),
            ("页码", p.pages), ("DOI", p.doi), ("arXiv", p.arxiv), ("PMID", p.pmid),
            ("出版社", p.publisher), ("类型", p.kind),
        ].filter { !$0.1.isEmpty }
    }

    var body: some View {
        List {
            Section {
                HStack(spacing: 8) {
                    Circle()
                        .fill(citationVerdictColor(reference.verdict))
                        .frame(width: 8, height: 8)
                    Text(citationVerdictTitle(reference.verdict))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(citationVerdictColor(reference.verdict))
                    Spacer()
                    Text("第 \(reference.row) 条")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Text(reference.summary)
                    .font(.footnote)
                Text(reference.raw)
                    .font(.footnote.monospaced())
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
            } header: {
                Text("结论")
            }
            if !reference.issues.isEmpty {
                Section("提示") {
                    ForEach(reference.issues, id: \.self) { issue in
                        Text("• \(issue)").font(.footnote)
                    }
                }
            }
            Section("解析字段") {
                ForEach(parsedFieldRows, id: \.0) { field, value in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(field)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(width: 52, alignment: .leading)
                        Text(value).font(.footnote).textSelection(.enabled)
                    }
                }
            }
            ForEach(Array(reference.candidates.enumerated()), id: \.offset) { _, candidate in
                Section("候选记录 · \(sourceDisplayName(candidate.sources.first ?? ""))") {
                    CitationCandidateView(candidate: candidate)
                }
            }
            if !reference.checks.isEmpty {
                Section("查询轨迹") {
                    ForEach(Array(reference.checks.enumerated()), id: \.offset) { _, check in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(sourceDisplayName(check.source)).font(.caption.weight(.semibold))
                                Text(check.status).font(.caption).foregroundStyle(.secondary)
                                Spacer()
                                Text("\(check.count)").font(.caption.monospacedDigit())
                            }
                            Text(check.query).font(.caption.monospaced()).foregroundStyle(.secondary)
                            if let note = check.note, !note.isEmpty {
                                Text(note).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("第 \(reference.row) 条")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct CitationCandidateView: View {
    let candidate: CitationCandidate

    private var headerLine: String {
        [candidate.authors, candidate.year, candidate.venue]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(candidate.title)
                .font(.subheadline.weight(.semibold))
                .textSelection(.enabled)
            if !headerLine.isEmpty {
                Text(headerLine).font(.caption).foregroundStyle(.secondary)
            }
            Text("题名相似度 \(Int((candidate.titleSimilarity * 100).rounded()))% · \(candidate.strongMatch ? "强匹配" : "弱匹配")")
                .font(.caption)
                .foregroundStyle(candidate.strongMatch ? RFTheme.success : RFTheme.warning)
            Button("复制引用") {
                UIPasteboard.general.string = [
                    candidate.authors, "\(candidate.year).", candidate.title, candidate.venue,
                    candidate.doi.isEmpty ? candidate.url : "https://doi.org/\(candidate.doi)",
                ].filter { !$0.isEmpty }.joined(separator: " ")
            }
            .buttonStyle(RFGhostButtonStyle(compact: true))
            if let url = URL(string: candidate.url), !candidate.url.isEmpty {
                Button("打开链接") { UIApplication.shared.open(url) }
                    .buttonStyle(RFGhostButtonStyle(compact: true))
            }
            if !candidate.fields.isEmpty {
                VStack(spacing: 6) {
                    ForEach(Array(candidate.fields.enumerated()), id: \.offset) { _, check in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(citationFieldTitle(check.field))
                                    .font(.caption.weight(.semibold))
                                Text(check.status)
                                    .font(.caption)
                                    .foregroundStyle(check.status == "match" ? RFTheme.success : RFTheme.warning)
                            }
                            if !check.cited.isEmpty || !check.found.isEmpty {
                                Text("引用：\(check.cited)")
                                    .font(.caption)
                                Text("来源：\(check.found)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            if let note = check.note, !note.isEmpty {
                                Text(note).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            if !candidate.differences.isEmpty {
                Text("差异：\(candidate.differences.joined(separator: "；"))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if !candidate.missing.isEmpty {
                Text("缺失字段：\(candidate.missing.joined(separator: "、"))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

struct SmartLitSearchSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var query: String
    @State private var budget = "balanced"
    @State private var useLLM: Bool
    @State private var result: SmartLitSearchResult?
    @State private var isRunning = false
    @State private var errorMessage: String?

    init(initialQuery: String = "") {
        _query = State(initialValue: initialQuery)
        _useLLM = State(initialValue: AppSettings.llmConfiguration.isConfigured)
    }

    private var llmConfigured: Bool { AppSettings.llmConfiguration.isConfigured }

    var body: some View {
        NavigationStack {
            Group {
                if let result {
                    resultView(result)
                } else {
                    searchView
                }
            }
            .background(RFTheme.canvas)
            .navigationTitle("问题驱动文献检索")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if result != nil {
                    ToolbarItem(placement: .primaryAction) {
                        Button("重新检索") {
                            self.result = nil
                            self.errorMessage = nil
                        }
                    }
                }
            }
            .alert("检索未完成", isPresented: Binding(
                get: { errorMessage != nil },
                set: { if !$0 { errorMessage = nil } }
            )) {
                Button("知道了", role: .cancel) {}
            } message: {
                Text(errorMessage ?? "")
            }
        }
    }

    private var searchView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("查询规划 → 多轮扩检 → 跨源融合评分与理由")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                TextField("例如：高阶 Schouten 括号如何控制 Hamiltonian 算子的可积性？", text: $query, axis: .vertical)
                    .lineLimit(2...5)
                    .textFieldStyle(.roundedBorder)
                HStack(spacing: 12) {
                    Picker("检索预算", selection: $budget) {
                        Text("快速（2 轮）").tag("fast")
                        Text("平衡（3 轮）").tag("balanced")
                        Text("深度（4 轮）").tag("deep")
                    }
                    .pickerStyle(.menu)
                    Spacer(minLength: 0)
                    Button("开始检索") { runSearch() }
                        .buttonStyle(RFPrimaryButtonStyle())
                        .disabled(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isRunning)
                }
                if llmConfigured {
                    Toggle("LLM 规划与评分理由", isOn: $useLLM)
                } else {
                    Text("未配置 LLM：将只做本地查询规划与基于启发式的评分理由。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Text("评分为相关性判断而非质量认证；引用数只作影响力参考。检索源：arXiv / OpenAlex / PubMed。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if isRunning {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("正在规划并执行多轮文献检索…")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(16)
        }
    }

    private func runSearch() {
        let question = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty else {
            errorMessage = "请输入研究问题。"
            return
        }
        let llm = (llmConfigured && useLLM) ? AppSettings.llmConfiguration : nil
        isRunning = true
        errorMessage = nil
        Task {
            do {
                let value = try await CoreService.litSearchSmart(
                    query: question,
                    budget: budget,
                    limit: 10,
                    llm: llm
                )
                await MainActor.run {
                    result = value
                    isRunning = false
                }
            } catch {
                await MainActor.run {
                    errorMessage = error.localizedDescription
                    isRunning = false
                }
            }
        }
    }

    private func resultView(_ result: SmartLitSearchResult) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("候选 \(result.candidateCount) 篇 · \(result.steps.count) 轮查询 · \(result.usedLlm ? "LLM + 本地融合" : "本地规划 + 理由评分") · 预算 \(budgetLabel(result.budget))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                if !result.errors.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(result.errors, id: \.self) { err in
                            Text("• \(err)").font(.footnote).foregroundStyle(RFTheme.warning)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RFTheme.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: RFTheme.Radius.md))
                }
                if !result.steps.isEmpty {
                    DisclosureGroup("检索路径（\(result.steps.count) 轮查询）") {
                        VStack(alignment: .leading, spacing: 9) {
                            ForEach(Array(result.steps.enumerated()), id: \.offset) { _, step in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("\(step.iteration). \(step.action) · 新增 \(step.added) / 共 \(step.total)")
                                        .font(.caption.weight(.semibold))
                                    Text(step.query).font(.caption).textSelection(.enabled)
                                    if !step.purpose.isEmpty {
                                        Text(step.purpose).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            if !result.notes.isEmpty {
                                ForEach(result.notes, id: \.self) { note in
                                    Text("• \(note)").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .padding(.top, 6)
                    }
                    .font(.subheadline.weight(.semibold))
                }
                if result.hits.isEmpty {
                    ContentUnavailableView("没有找到相关文献", systemImage: "books.vertical")
                        .frame(maxWidth: .infinity)
                        .padding(.top, 30)
                } else {
                    ForEach(Array(result.hits.enumerated()), id: \.offset) { index, hit in
                        SmartLitHitCard(number: index + 1, hit: hit)
                    }
                }
            }
            .padding(16)
        }
    }

    private func budgetLabel(_ budget: String) -> String {
        switch budget {
        case "fast": "快速"
        case "deep": "深度"
        default: "平衡"
        }
    }
}

private struct SmartLitHitCard: View {
    let number: Int
    let hit: RankedLitHit

    private var metaLine: String {
        [sourceDisplayName(hit.source), hit.year, hit.venue]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    private var citedLine: String {
        hit.citedBy.map { " · 被引 \($0)" } ?? ""
    }

    private var citationText: String {
        var parts: [String] = []
        if !hit.authors.isEmpty { parts.append(hit.authors) }
        if !hit.year.isEmpty { parts.append("\(hit.year).") }
        if !hit.title.isEmpty { parts.append(hit.title) }
        if !hit.venue.isEmpty { parts.append(hit.venue) }
        if !hit.doi.isEmpty {
            parts.append("https://doi.org/\(hit.doi)")
        } else if !hit.url.isEmpty {
            parts.append(hit.url)
        }
        return parts.joined(separator: " ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(metaLine + citedLine)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Text("相关性 \(hit.score, specifier: "%.1f")/10")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(hit.score >= 7 ? RFTheme.success : RFTheme.warning)
            }
            Text("\(number) · \(hit.title)")
                .font(.subheadline.weight(.semibold))
                .textSelection(.enabled)
            if !hit.authors.isEmpty {
                Text(hit.authors).font(.caption)
            }
            if !hit.reasons.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(hit.reasons, id: \.self) { reason in
                        Text("· \(reason)").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RFTheme.surface, in: RoundedRectangle(cornerRadius: RFTheme.Radius.md))
            }
            if !hit.abstractText.isEmpty {
                Text(hit.abstractText).font(.footnote).lineLimit(4).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                if let url = URL(string: hit.url), !hit.url.isEmpty {
                    Button("打开链接") { UIApplication.shared.open(url) }
                        .buttonStyle(RFGhostButtonStyle(compact: true))
                }
                Button("复制引用") { UIPasteboard.general.string = citationText }
                    .buttonStyle(RFGhostButtonStyle(compact: true))
            }
            if !hit.doi.isEmpty {
                Text("DOI \(hit.doi)").font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        .padding(13)
        .background(RFTheme.surfaceSoft, in: RoundedRectangle(cornerRadius: RFTheme.Radius.lg))
        .overlay {
            RoundedRectangle(cornerRadius: RFTheme.Radius.lg)
                .stroke(RFTheme.hairline, lineWidth: 1)
        }
    }
}
