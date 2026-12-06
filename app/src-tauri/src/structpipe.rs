// v0.10.76 结构化管线（structpipe）——按 2026-11-17 规划落地。
// 本模块承载确定性部分（P0.3 建库 / P2 渲染 / 文献区 / P5 引用改写），
// 与 envseg（环境切割 + LLM 批改）协同；P1/P3 在本版后续接入。
//
// 设计要点（用户定案）：
//  - 分页是机械的：LLM 任何操作触碰 <!-- page --> 即整体作废（envseg 已有不变式）
//  - 公式标记落源码：独行公式 $$ {#eq:…} + 正文 (N) → @eq:…（不靠渲染模式临场解读）
//  - 引用改写推迟到环境确认后（本模块 P5），由引用仲裁表决定公式引用还是环境引用
//  - 全程幂等：对输出再跑一遍零改写

use std::collections::BTreeMap;

// ============================== 数据类型 ==============================

/// 环境种类（与 envseg SEG_KINDS 对齐；slug 前缀与 @ 引用前缀一致）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EnvKind {
    Theorem,
    Lemma,
    Corollary,
    Proposition,
    Definition,
    Assumption,
    Remark,
    Example,
    Proof,
    Question,
    Exercise,
    Property,
    Claim,
    Notation,
}

impl EnvKind {
    /// 围栏 kind（Pandoc attribute 的 .kind 部分）
    pub fn slug(self) -> &'static str {
        match self {
            EnvKind::Theorem => "theorem",
            EnvKind::Lemma => "lemma",
            EnvKind::Corollary => "corollary",
            EnvKind::Proposition => "proposition",
            EnvKind::Definition => "definition",
            EnvKind::Assumption => "assumption",
            EnvKind::Remark => "remark",
            EnvKind::Example => "example",
            EnvKind::Proof => "proof",
            EnvKind::Question => "question",
            EnvKind::Exercise => "exercise",
            EnvKind::Property => "property",
            EnvKind::Claim => "claim",
            EnvKind::Notation => "notation",
        }
    }
    /// 引导词（含常见缩写/中文），用于正文 (N) 引用的归属判定。
    /// v0.11.37 缩写全谱扩充；用户裁定 Ex/Ex. 归 exercise（例由 Example/Eg. 承担）。
    pub fn lead_words(self) -> &'static [&'static str] {
        match self {
            EnvKind::Theorem => &["Theorem", "theorem", "Theor.", "Theor", "Thm.", "Thm", "定理"],
            EnvKind::Lemma => &["Lemma", "lemma", "Lem.", "Lem", "Lm.", "Lm", "引理"],
            EnvKind::Corollary => &["Corollary", "corollary", "Corol.", "Corol", "Cor.", "Cor", "推论"],
            EnvKind::Proposition => &["Proposition", "proposition", "Propo.", "Propo", "Prop.", "Prop", "命题"],
            EnvKind::Definition => &["Definition", "definition", "Defn.", "Defn", "Defi.", "Defi", "Def.", "Def", "定义"],
            EnvKind::Assumption => &["Assumption", "assumption", "Assum.", "Assum", "Assm.", "Assm", "假设"],
            EnvKind::Remark => &["Remark", "remark", "Rmk.", "Rmk", "Rem.", "Rem", "注记", "注"],
            EnvKind::Example => &["Example", "example", "Examp.", "Examp", "E.g.", "Eg.", "Eg", "例"],
            EnvKind::Proof => &["Proof", "proof", "Pf.", "Pf", "证明"],
            // v0.11.21：Question/问题 等引导词同样建围栏
            EnvKind::Question => &["Question", "question", "Ques.", "Ques", "问题"],
            EnvKind::Exercise => &["Exercise", "exercise", "Exer.", "Exer", "Exrc.", "Exrc", "Exe.", "Ex.", "Ex", "习题"],
            EnvKind::Property => &["Property", "property", "性质"],
            EnvKind::Claim => &["Claim", "claim", "Clm.", "Clm", "断言"],
            EnvKind::Notation => &["Notation", "notation", "Notn.", "Notn", "Nota.", "Nota", "记号"],
        }
    }
    /// 从围栏/Pandoc 属性词解析（P3/P4 窗口化裁决接入后使用）
    #[allow(dead_code)]
    pub fn from_slug(s: &str) -> Option<Self> {
        Some(match s {
            "theorem" | "thm" => EnvKind::Theorem,
            "lemma" | "lem" => EnvKind::Lemma,
            "corollary" | "cor" => EnvKind::Corollary,
            "proposition" | "prop" => EnvKind::Proposition,
            "definition" | "def" => EnvKind::Definition,
            "assumption" | "ass" => EnvKind::Assumption,
            "remark" | "rem" => EnvKind::Remark,
            "example" | "exa" | "ex" => EnvKind::Example,
            "proof" => EnvKind::Proof,
            "question" | "ques" | "que" => EnvKind::Question,
            "exercise" | "exer" | "exe" => EnvKind::Exercise,
            "property" | "pty" => EnvKind::Property,
            "claim" | "clm" => EnvKind::Claim,
            "notation" | "nto" => EnvKind::Notation,
            _ => return None,
        })
    }
    /// 从环境头引导词解析（最长匹配优先，避免 "Pro" 误中 "Proposition"）
    #[allow(dead_code)]
    pub fn from_lead(s: &str) -> Option<Self> {
        for k in [
            EnvKind::Proposition, EnvKind::Assumption, EnvKind::Definition, EnvKind::Corollary,
            EnvKind::Theorem, EnvKind::Remark, EnvKind::Lemma, EnvKind::Example, EnvKind::Proof,
            EnvKind::Question, EnvKind::Exercise, EnvKind::Property, EnvKind::Claim, EnvKind::Notation,
        ] {
            for w in k.lead_words() {
                if s.starts_with(w) {
                    return Some(k);
                }
            }
        }
        None
    }
}

/// 环境锚点：环境里发现的一个「种类 + 编号」组合（一行可有多个：Remark 2(ii) 的 kind 引用主序）
#[derive(Debug, Clone)]
pub struct EnvAnchor {
    pub kind: EnvKind,
    /// 序数（"2"、"2.1"、"2.3"——带小节的保留点，slug 里转连字符；P3 裁决改类消费）
    #[allow(dead_code)]
    pub no: String,
    /// 行号（0 起始；P3 窗口化裁决消费）
    #[allow(dead_code)]
    pub line: usize,
}

impl EnvAnchor {
    /// Pandoc 标签 key：thm:theorem-2-1（与现有 pdf_refine 命名一致；P3 裁决键白名单消费）
    pub fn key(&self) -> String {
        format!("{}:{}-{}", short(self.kind), self.kind.slug(), self.no.replace('.', "-"))
    }
}

fn short(k: EnvKind) -> &'static str {
    match k {
        EnvKind::Theorem => "thm",
        EnvKind::Lemma => "lem",
        EnvKind::Corollary => "cor",
        EnvKind::Proposition => "prop",
        EnvKind::Definition => "def",
        EnvKind::Assumption => "ass",
        EnvKind::Remark => "rem",
        EnvKind::Example => "exa",
        EnvKind::Proof => "prf",
        EnvKind::Question => "que",
        EnvKind::Exercise => "exe",
        EnvKind::Property => "pty",
        EnvKind::Claim => "clm",
        EnvKind::Notation => "nto",
    }
}

/// 公式锚点：带编号的 display 公式（编号来自 P0 已贴的 {#eq:auto-N} 或头行内联编号）。
/// 字段为 P3 窗口化裁决预留（当前消费方只用 map 键）。
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct EqAnchor {
    /// 显示编号 "3"、"12a"（不带括号）
    pub no: String,
    /// Pandoc key：auto-3 / euler 等（P0 归一化产物是 auto-N）
    pub key: String,
    pub line: usize,
}

/// 参考文献条目（通道 C）
#[derive(Debug, Clone)]
pub struct RefEntry {
    /// 引用 key：numbered 形态存 "ref-1"；keyed 形态存 "@W93" 的 W93
    pub key: String,
    /// 显示编号（numbered 形态："1"；keyed 形态：无编号显示，空串）
    pub no: String,
    #[allow(dead_code)]
    pub line: usize,
}

/// 引用归属判定结果（P5 仲裁用）
#[derive(Debug, Clone, PartialEq)]
pub enum CiteClass {
    /// 数学公式引用 → (@eq:auto-N)
    Equation,
    /// 环境引用 → (@thm:theorem-2)
    Environment(EnvKind),
}

/// 编号仲裁表：同一序数可能同时是公式号和环境号（罕见），按引导词区分；无引导词不转
#[derive(Debug, Default)]
pub struct Arbiter {
    /// 序数 → 公式锚点
    pub equations: BTreeMap<String, EqAnchor>,
    /// (kind, 序数) → 环境锚点；另有 序数 → 全部环境锚点 的索引用于无 kind 引导时检索
    pub envs: BTreeMap<(EnvKind, String), EnvAnchor>,
    pub env_by_no: BTreeMap<String, Vec<EnvAnchor>>,
    /// 文献：显示编号 → 条目；key → 条目
    ///（v0.10.76：已随 build_arbiter 填充；消费方在 P3 窗口化裁决阶段接入，暂时只写不读）
    #[allow(dead_code)]
    pub refs_by_no: BTreeMap<String, RefEntry>,
    #[allow(dead_code)]
    pub refs_by_key: BTreeMap<String, RefEntry>,
}

impl Arbiter {
    /// 判定正文 (N) 的归属：引导词优先公式（式/equation/Eq.），其次环境；歧义无引导词 → None
    pub fn classify(&self, no: &str, before24: &str) -> Option<CiteClass> {
        // 公式引导词（与 TS autoEquationRefs 守卫互补：现有守卫只挡环境词，这里正向识别公式词）
        let t = before24.trim_end();
        if t.ends_with("式") || t.ends_with("方程") || t.to_ascii_lowercase().ends_with("equation")
            || t.ends_with("Eq.") || t.ends_with("eq.") {
            return self.equations.get(no).map(|_| CiteClass::Equation);
        }
        // 环境引导词：从末尾向前匹配最长种类词
        if let Some(k) = match_trailing_kind(t) {
            return self.envs.get(&(k, no.to_string())).map(|e| CiteClass::Environment(e.kind));
        }
        // 无引导词：公式号优先（公式引用远比环境引用常见），若该序数也是环境号且非公式号 → 环境
        if let Some(eq) = self.equations.get(no) {
            // 若同时是环境号且前文恰好是环境头重复（如 "Theorem 2 (2)"），环境里已判，不会到这
            let _ = eq;
            return Some(CiteClass::Equation);
        }
        if let Some(v) = self.env_by_no.get(no) {
            if v.len() == 1 {
                return Some(CiteClass::Environment(v[0].kind));
            }
            // 多个环境同序数（Theorem 2 / Lemma 2 并存）——无法判定，不转
        }
        None
    }
}

/// 从 ctx 末尾匹配种类引导词（返回最长命中的种类）
fn match_trailing_kind(t: &str) -> Option<EnvKind> {
    for k in [
        EnvKind::Proposition, EnvKind::Assumption, EnvKind::Definition, EnvKind::Corollary,
        EnvKind::Theorem, EnvKind::Remark, EnvKind::Lemma, EnvKind::Example, EnvKind::Proof,
    ] {
        for w in k.lead_words() {
            if t.ends_with(w) {
                return Some(k);
            }
        }
    }
    None
}

// ============================== 环境头解析 ==============================

/// 环境头形态："Theorem 2.1." / "**Lemma 2**." / "Definition 2.3 (compactness)." / "定理 2.1."
/// 返回 (kind, 序数)。序数 = 第一段数字串（含点），去尾随点。
pub fn match_env_header_line(t: &str) -> Option<(EnvKind, String)> {
    let s = t.trim_start_matches('*').trim_start();
    if s.len() < 4 || s.len() > 120 {
        return None;
    }
    // 找种类词（行首开始，最长优先）
    let mut kind: Option<EnvKind> = None;
    let mut rest: &str = s;
    let mut best_len = 0usize;
    for k in [
        EnvKind::Proposition, EnvKind::Assumption, EnvKind::Definition, EnvKind::Corollary,
        EnvKind::Theorem, EnvKind::Remark, EnvKind::Lemma, EnvKind::Example, EnvKind::Proof,
    ] {
        for w in k.lead_words() {
            if let Some(stripped) = s.strip_prefix(w) {
                // 词界校验：后随空白/点/数字（避免 "Theorematic" 误中）
                let boundary_ok = stripped
                    .chars()
                    .next()
                    .map(|c| c.is_whitespace() || c == '.' || c.is_ascii_digit() || c == '（' || c == '(')
                    .unwrap_or(true);
                if boundary_ok && w.len() > best_len {
                    kind = Some(k);
                    rest = stripped;
                    best_len = w.len();
                }
            }
        }
    }
    let k = kind?;
    // 序数：去掉引导空白与可选 "."，取第一段 [0-9.]+（含小节号 2.1.3，去尾随点）。
    // 附录编号 "A.1"：允许单个大写字母 + '.' 前缀（保留进序数，slug 时转连字符）。
    let r = rest.trim_start_matches([' ', '.', '　']);
    let mut no = String::new();
    let mut seen_digit = false;
    let mut chars = r.chars().peekable();
    if let Some(&c) = chars.peek() {
        if c.is_ascii_uppercase() && r[c.len_utf8()..].starts_with('.') {
            no.push(c);
            no.push('.');
            chars.next();
            chars.next();
        }
    }
    for c in chars {
        if c.is_ascii_digit() {
            no.push(c);
            seen_digit = true;
        } else if c == '.' && seen_digit {
            if no.ends_with('.') {
                break;
            }
            no.push(c);
        } else if c.is_ascii_lowercase() && seen_digit && no.len() <= 3 {
            // (3a) 形态：编号后单个小写字母
            no.push(c);
            break;
        } else if seen_digit || !c.is_whitespace() {
            break;
        }
    }
    let no = no.trim_end_matches('.').to_string();
    if !seen_digit || no.is_empty() {
        // 无编号环境（"Definition."）：不登记序数（Low 置信，由 LLM 判）
        return Some((k, String::new()));
    }
    Some((k, no))
}

/// 扫描全文建仲裁表（P0.3）
///  - 公式：闭行带 {#eq:KEY} 的 display 块（KEY=auto-N 时显示编号取 N）
///  - 环境：match_env_header_line 命中的头行（去重：同 kind+no 只记首个）
///  - 文献：parse_reference_section 的结果
pub fn build_arbiter(lines: &[String]) -> Arbiter {
    let mut a = Arbiter::default();
    // —— 公式：扫 $$ 块的闭行标签（单行/多行统一处理：找 $$ {#eq:…} 与闭行模式） ——
    let mut in_math = false;
    for (i, ln) in lines.iter().enumerate() {
        let t = ln.trim();
        if !in_math {
            if t.starts_with("$$") {
                // 单行块：开闭同行且带标签
                if let Some((key, no)) = label_on_closer_line(t) {
                    a.equations.insert(no.clone(), EqAnchor { no, key, line: i });
                }
                // 开块行带标签（罕见：$$ {#eq:x} 在多行开块第一行）→ 也登记（闭行无标签时）
                if let Some((key2, _tight)) = eq_label_of_line(t) {
                    let no2 = key2.strip_prefix("auto-").filter(|s| !s.is_empty()).unwrap_or(&key2).to_string();
                    if !a.equations.contains_key(&no2) {
                        a.equations.insert(no2.clone(), EqAnchor { no: no2, key: key2, line: i });
                    }
                }
                in_math = !t[2..].contains("$$");
            }
        } else if t.starts_with("$$") || t.ends_with("$$") {
            // 闭行：$$ {#eq:KEY} 或 …$$ {#eq:KEY}
            if let Some((key, no)) = label_on_closer_line(t) {
                a.equations.insert(no.clone(), EqAnchor { no, key, line: i });
            }
            in_math = false;
        }
    }
    // —— 环境头 ——
    for (i, ln) in lines.iter().enumerate() {
        if let Some((k, no)) = match_env_header_line(ln) {
            if !no.is_empty() {
                let anchor = EnvAnchor { kind: k, no: no.clone(), line: i };
                // 去重：同 kind+no 只记首个（envs 与 env_by_no 同步去重）
                if !a.envs.contains_key(&(k, no.clone())) {
                    a.envs.insert((k, no.clone()), anchor.clone());
                    a.env_by_no.entry(no).or_default().push(anchor);
                }
            }
        }
    }
    // —— 文献区 ——
    let (refs, _) = parse_reference_section(lines);
    for r in refs {
        a.refs_by_no.insert(r.no.clone(), r.clone());
        a.refs_by_key.insert(r.key.clone(), r);
    }
    a
}

/// 闭行提取 {#eq:KEY} 且解析显示编号（auto-N → N）
fn label_on_closer_line(t: &str) -> Option<(String, String)> {
    let key = eq_label_of_line(t)?.0;
    let no = key.strip_prefix("auto-").filter(|s| !s.is_empty()).unwrap_or(&key).to_string();
    Some((key, no))
}

/// 行内 {#eq:KEY} → (KEY, 是否紧跟 $$ 闭符/开块)
fn eq_label_of_line(t: &str) -> Option<(String, bool)> {
    let pos = t.find("{#eq:")?;
    let rest = &t[pos..];
    let end = rest.find('}')?;
    let inner = &rest[5..end];
    // 字符集须含 '.'：小节编号标签 {#eq:auto-2.1} 自带小数点
    if inner.is_empty() || !inner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') {
        return None;
    }
    // 标签前必须是 $$（开块或闭块行首/行尾），否则不算公式标签行
    let before = t[..pos].trim_end();
    let tight = before.ends_with("$$");
    Some((inner.to_string(), tight))
}

/// 文献区解析（通道 C）。返回 (refs, section_line)；未找到返回空。
/// 标题形态：'#'/'**' 包裹的 References / REFERENCES / Bibliography / 参考文献。
/// 条目形态：'[1] …' / '[W93] …'（续行——OXR 常把长条目折行——并入上一条）。
pub fn parse_reference_section(lines: &[String]) -> (Vec<RefEntry>, Option<usize>) {
    let strip_head = |ln: &str| -> Option<String> {
        let t = ln.trim();
        let t = t.trim_start_matches('#').trim();
        let t = t.trim_start_matches("**").trim_end_matches("**").trim();
        let bare = t.trim_matches(|c: char| c.is_ascii_punctuation() || c.is_whitespace()).to_string();
        if bare.eq_ignore_ascii_case("references")
            || bare.eq_ignore_ascii_case("bibliography")
            || bare == "参考文献"
        {
            Some(bare)
        } else {
            None
        }
    };
    let start = lines.iter().enumerate().find_map(|(i, ln)| strip_head(ln).map(|_| i));
    let Some(s) = start else { return (vec![], None) };
    let mut refs: Vec<RefEntry> = Vec::new();
    for (i, ln) in lines.iter().enumerate().skip(s + 1) {
        let t = ln.trim();
        if t.is_empty() {
            continue;
        }
        // 新标题（# 开头）→ 文献区结束（附录等）
        if ln.trim_start().starts_with('#') {
            break;
        }
        if let Some((inside, e)) = t.strip_prefix('[').and_then(|r| r.find(']').map(|e| (&r[..e], e + 1))) {
            let no = inside.trim();
            if no.is_empty() {
                continue;
            }
            // 混合编号条目 "[3] [W93] …"：第二个括号组是引用 key（author-year 风格 OCR 常见）
            //（e 是 r=t[1..] 内的偏移，']' 后字符在 t 的 1+e 处）
            let rest = t[e + 1..].trim_start();
            if let Some(key2) = rest
                .strip_prefix('[')
                .and_then(|r| r.find(']').map(|x| r[..x].trim()))
                .filter(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            {
                refs.push(RefEntry { key: key2.to_string(), no: key2.to_string(), line: i });
                continue;
            }
            refs.push(RefEntry { key: format!("ref-{no}"), no: no.to_string(), line: i });
        }
        // 非 [N] 起点的行 = 上一条的续行（折行），无需记录——引用解析只用到条目首行
    }
    if refs.is_empty() {
        (vec![], None)
    } else {
        (refs, Some(s))
    }
}

// ============================== P5 引用改写 ==============================

/// 引用改写结果
#[derive(Debug)]
pub struct CiteRewrite {
    pub text: String,
    /// 转换明细，供报告/日志
    pub conversions: Vec<String>,
}

/// 引用守卫（不转的上下文）：与 TS autoEquationRefs 守卫互补，覆盖中文区号词
pub(crate) fn guarded_context(t: &str) -> bool {
    // 期刊卷号 "152(1)"：ctx 以数字结尾
    if t.chars().last().map(|c| c.is_ascii_digit()).unwrap_or(false) {
        return true;
    }
    // 中文区块词（classify 的 match_trailing_kind 已处理种类词；这里挡 "第…节" 类节引用尾词）
    // "式 (1)" 的 "式" 是公式引导词（classify 正向识别），不在这里挡
    false
}

/// 数学段切分：与 envseg::replace_outside_math 同口径（$$…$$ 优先非贪婪，$…$ 单行）
pub(crate) fn split_math_segments(text: &str) -> Vec<bool> {
    // 返回每字节索引是否在数学段内——改为返回分段列表更实用
    // 这里用与 envseg 相同的扫描器复制（保持零依赖；两处共享可后续抽到 util）
    let mut segs: Vec<(usize, usize)> = Vec::new(); // 数学段 (start,end) 字节区间
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            if bytes.get(i + 1) == Some(&b'$') {
                if let Some(rel) = text[i + 2..].find("$$") {
                    let end = i + 2 + rel;
                    segs.push((i, end + 2));
                    i = end + 2;
                    continue;
                }
            } else {
                let j = i + 1;
                let close = loop {
                    match text[j..].find(['$', '\n']) {
                        Some(rel) => {
                            let p = j + rel;
                            if bytes[p] == b'$' {
                                break Some(p);
                            }
                            break None;
                        }
                        None => break None,
                    }
                };
                if let Some(p) = close {
                    segs.push((i, p + 1));
                    i = p + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    // 输出字节掩码
    let mut mask = vec![false; bytes.len()];
    let mlen = mask.len();
    for (s, e) in segs {
        for m in mask.iter_mut().take(e.min(mlen)).skip(s) {
            *m = true;
        }
    }
    mask
}

/// P5 主入口：把正文 (N) 引用改写为 Pandoc @ 引用。
/// arbiter：build_arbiter 的产物（公式 + 环境编号表）。
/// 幂等：已转换的 (@eq:auto-N) / (@thm:…) 不再动；不在表内的 (N) 不猜。
pub fn rewrite_citations(text: &str, arbiter: &Arbiter) -> CiteRewrite {
    let mask = split_math_segments(text);
    let mut out = String::with_capacity(text.len() + 64);
    let mut conversions: Vec<String> = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' && !mask.get(i).copied().unwrap_or(false) {
            // 尝试读 (N)：1-2 位数字 [+ "." 1-2 位数字（小节编号 2.1）] [+ 单小写字母]，紧跟 ')'
            let mut j = i + 1;
            let mut no = String::new();
            let mut k = 0;
            while j < bytes.len() && bytes[j].is_ascii_digit() && k < 2 {
                no.push(bytes[j] as char);
                j += 1;
                k += 1;
            }
            if k > 0 && j < bytes.len() && bytes[j] == b'.' {
                let dot = j;
                j += 1;
                let mut k2 = 0;
                let mut dotted = String::new();
                while j < bytes.len() && bytes[j].is_ascii_digit() && k2 < 2 {
                    dotted.push(bytes[j] as char);
                    j += 1;
                    k2 += 1;
                }
                if k2 > 0 {
                    no.push('.');
                    no.push_str(&dotted);
                } else {
                    j = dot; // "(2.)" 回退，按非编号处理
                }
            }
            if j < bytes.len() && bytes[j].is_ascii_lowercase() && k > 0 {
                no.push(bytes[j] as char);
                j += 1;
            }
            if !no.is_empty() && j < bytes.len() && bytes[j] == b')' {
                // 命中 (N) 形态
                let ctx: String = text[..i].chars().rev().take(24).collect::<Vec<_>>().into_iter().rev().collect();
                // 幂等守卫：(@eq:…)/( 前是 @ → 跳过
                let prev_char = text[..i].chars().last();
                let inside_ref = prev_char == Some('@');
                if inside_ref {
                    out.push('(');
                    out.push_str(&no);
                    out.push(')');
                    i = j + 1;
                    continue;
                }
                if guarded_context(ctx.trim_end()) {
                    out.push('(');
                    out.push_str(&no);
                    out.push(')');
                    i = j + 1;
                    continue;
                }
                match arbiter.classify(&no, &ctx) {
                    Some(CiteClass::Equation) => {
                        out.push_str(&format!("(@eq:auto-{no})"));
                        conversions.push(format!("({eq}) → (@eq:auto-{no})", eq = no));
                        i = j + 1;
                        continue;
                    }
                    Some(CiteClass::Environment(k)) => {
                        let key = format!("{}:{}-{}", short(k), k.slug(), no.replace('.', "-"));
                        out.push_str(&format!("(@{key})"));
                        conversions.push(format!("({no}) → (@{key})"));
                        i = j + 1;
                        continue;
                    }
                    None => {
                        // 无法判定：原样保留，不猜
                        out.push('(');
                        out.push_str(&no);
                        out.push(')');
                        i = j + 1;
                        continue;
                    }
                }
            }
        }
        // 普通字符
        let ch_len = utf8_len(bytes[i]);
        out.push_str(&text[i..i + ch_len]);
        i += ch_len;
    }
    CiteRewrite { text: out, conversions }
}

fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >> 5 == 0b110 {
        2
    } else if b >> 4 == 0b1110 {
        3
    } else {
        4
    }
}

/// 环境围栏渲染（P5 物化的一部分；与 envseg materialize 的职责边界：
/// 这里负责「已知段集合 → ::: 文本」，envseg 负责「候选 → 段集合」）。
/// 当前由物化层测试消费；候选物化迁到 segment 表后由 P3 裁决结果驱动。
#[allow(dead_code)]
/// 渲染 ::: 围栏开/闭两行。
/// 开围栏行尾贴 {#kind:kind-no} 标签（有编号时）；无编号只带 .kind。
pub fn render_fence(kind: EnvKind, no: &str, label: Option<&str>) -> (String, String) {
    let attr = match (no.is_empty(), label) {
        (true, _) => format!("{{.{}}}", kind.slug()),
        (false, Some(l)) if !l.is_empty() => format!("{{.{k} #{l}}}", k = kind.slug(), l = l),
        (false, _) => format!("{{.{k} #{p}-{n}}}", k = kind.slug(), p = kind.slug(), n = no.replace('.', "-")),
    };
    (format!("::: {attr}"), ":::".to_string())
}

// ============================== 测试 ==============================

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &str) -> Vec<String> {
        s.split('\n').map(|x| x.to_string()).collect()
    }

    #[test]
    fn env_header_variants() {
        assert_eq!(match_env_header_line("Theorem 2.1. For every bounded …"), Some((EnvKind::Theorem, "2.1".into())));
        assert_eq!(match_env_header_line("**Lemma 2.** Let $f$ be …"), Some((EnvKind::Lemma, "2".into())));
        assert_eq!(match_env_header_line("Definition 2.3 (compactness). A set …"), Some((EnvKind::Definition, "2.3".into())));
        assert_eq!(match_env_header_line("定理 2.1. 对任意有界算子…"), Some((EnvKind::Theorem, "2.1".into())));
        assert_eq!(match_env_header_line("Proposition A.1. Suppose …"), Some((EnvKind::Proposition, "A.1".into())));
        assert_eq!(match_env_header_line("Remark."), Some((EnvKind::Remark, String::new())));
        assert_eq!(match_env_header_line("Theorematic approaches"), None);
        assert_eq!(match_env_header_line("By Theorem 2 we know"), None); // 非行首
    }

    #[test]
    fn arbiter_collects_equations_from_labels() {
        let ls = lines("$$\nx+y=z\n$$ {#eq:auto-2}\n\n$$\na=b\n$$\n\n单独 (3) 行\n\n$$\np=q\n$$ {#eq:auto-3}\n");
        let a = build_arbiter(&ls);
        assert!(a.equations.contains_key("2"), "{:?}", a.equations.keys().collect::<Vec<_>>());
        assert!(a.equations.contains_key("3"));
        assert!(!a.equations.contains_key("1"));
    }

    #[test]
    fn arbiter_collects_env_anchors_dedup() {
        let ls = lines("Theorem 2.1. text\nLemma 2.2. text\nTheorem 2.1. dup\n");
        let a = build_arbiter(&ls);
        assert_eq!(a.envs.len(), 2, "{:?}", a.envs);
        assert_eq!(a.env_by_no["2.1"].len(), 1); // dup 只记首个
        assert_eq!(a.envs[&(EnvKind::Theorem, "2.1".to_string())].key(), "thm:theorem-2-1");
    }

    #[test]
    fn classify_equation_vs_environment() {
        let ls = lines(
            "$$\nx=1\n$$ {#eq:auto-2}\n\nTheorem 2. Let $T$ be …\n\n由式 (2) 可知。由 Theorem 2 可知。另见 (2)。\n",
        );
        let a = build_arbiter(&ls);
        let c1 = a.classify("2", "…由式 ");
        assert_eq!(c1, Some(CiteClass::Equation));
        let c2 = a.classify("2", "…由 Theorem ");
        assert_eq!(c2, Some(CiteClass::Environment(EnvKind::Theorem)));
        let c3 = a.classify("2", "…另见 "); // 无引导词：公式号优先
        assert_eq!(c3, Some(CiteClass::Equation));
    }

    #[test]
    fn classify_ambiguous_env_no_not_converted() {
        // 同一序数两个环境 → 无引导词不转
        let ls = lines("Theorem 2. A\nLemma 2. B\n正文 (2)。\n");
        let a = build_arbiter(&ls);
        assert_eq!(a.classify("2", "正文 "), None);
        // 有引导词 → 唯一环境
        assert_eq!(a.classify("2", "由 Lemma "), Some(CiteClass::Environment(EnvKind::Lemma)));
    }

    #[test]
    fn ref_section_parses_numbered_entries() {
        let ls = lines("# Paper\n\n正文 [@ref-1]。\n\n## References\n\n[1] W. Arveson, *A short course*, 2002.\n[2] J. Conway,\n    *A course in functional analysis*, 1990.\n[3] [W93] M. W93 风格条目\n");
        let (refs, head) = parse_reference_section(&ls);
        assert_eq!(head, Some(4));
        assert_eq!(refs.len(), 3, "{refs:?}");
        assert_eq!(refs[0].key, "ref-1");
        assert_eq!(refs[2].no, "W93");
    }

    #[test]
    fn ref_section_none_when_absent() {
        let ls = lines("# Paper\n\n没有文献区。\n");
        let (refs, head) = parse_reference_section(&ls);
        assert!(refs.is_empty());
        assert!(head.is_none());
    }

    #[test]
    fn rewrite_converts_and_guards() {
        let ls = lines("$$\nx=1\n$$ {#eq:auto-2}\n\nTheorem 2. Text.\n\n由式 (2) 得证；由 Theorem (2) 得证；卷号 152(1) 不动；日期 (2020) 不动。\n");
        let a = build_arbiter(&ls);
        let r = rewrite_citations(&ls.join("\n"), &a);
        assert!(r.text.contains("由式 (@eq:auto-2) 得证"), "{r:?}");
        assert!(r.text.contains("由 Theorem (@thm:theorem-2) 得证"), "{r:?}");
        assert!(r.text.contains("152(1) 不动"), "{r:?}");
        assert!(r.text.contains("(2020) 不动"), "{r:?}");
        assert!(r.conversions.len() >= 2);
    }

    #[test]
    fn rewrite_idempotent_and_math_untouched() {
        let ls = lines("$$\nx=1\n$$ {#eq:auto-2}\n\n由式 (@eq:auto-2) 得证，数学段内 (2) 不动：$$f(2)=0$$。\n");
        let a = build_arbiter(&ls);
        let r1 = rewrite_citations(&ls.join("\n"), &a);
        // 幂等：已转换的不重复包装；数学段内的 (2) 不转
        let r2 = rewrite_citations(&r1.text, &a);
        assert_eq!(r2.text, r1.text, "{r2:?}");
        assert!(r1.text.contains("$$f(2)=0$$"), "{r1:?}");
        assert!(!r1.text.contains("f(@eq:auto-2)=0"), "{r1:?}");
    }

    #[test]
    fn rewrite_never_converts_unknown_numbers() {
        let ls = lines("没有任何编号登记。\n\n正文 (5) 与 (7a) 都不转。\n");
        let a = build_arbiter(&ls);
        let r = rewrite_citations(&ls.join("\n"), &a);
        assert!(r.text.contains("(5)"), "{r:?}");
        assert!(r.text.contains("(7a)"), "{r:?}");
        assert!(r.conversions.is_empty());
    }

    #[test]
    fn fence_render_labels() {
        let (o, c) = render_fence(EnvKind::Theorem, "2.1", None);
        assert_eq!(o, "::: {.theorem #theorem-2-1}");
        assert_eq!(c, ":::");
        let (o2, _) = render_fence(EnvKind::Remark, "", None);
        assert_eq!(o2, "::: {.remark}");
        let (o3, _) = render_fence(EnvKind::Lemma, "3", Some("lem:key-lemma"));
        assert_eq!(o3, "::: {.lemma #lem:key-lemma}");
    }

    #[test]
    fn slug_and_key_formats() {
        assert_eq!(EnvAnchor { kind: EnvKind::Corollary, no: "2.3".into(), line: 0 }.key(), "cor:corollary-2-3");
        assert_eq!(EnvAnchor { kind: EnvKind::Proposition, no: "A.1".into(), line: 0 }.key(), "prop:proposition-A-1");
    }
}
