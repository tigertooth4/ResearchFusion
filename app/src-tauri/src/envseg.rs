//! v0.10.66 AI 语义环境识别（env_refine）
//!
//! 三阶段管线（用户定案 2026-11-16）：
//!   1. 确定性候选切割：编号/无编号环境头 + 已有围栏块（跨页 .cont 自动并块），高置信不送 LLM
//!   2. LLM 批改：只输出 JSON 操作脚本（reclassify/remove/adjust-end/discover），
//!      定位一律用「原文整行引用」锚点而非字符坐标
//!   3. 三重校验：行覆盖完整性 / 编号序列一致性 / 正文回指对账——不过即回退
//!      （先逐 op 反向丢弃，全丢仍不过则整体回退确定性结果）

use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::engine::{match_env_header, openai_chat, ENV_KINDS};

/// 围栏结构平衡（v0.10.85）：运行深度计数，非总数奇偶——15 开 7 闭这类实质失衡
/// 奇偶校验完全抓不到（总数 22 是偶数）。返回失衡描述（含行号），平衡返回 Ok。
pub(crate) fn fence_balance_report(s: &str) -> Result<(), String> {
    let mut stack: Vec<(usize, String)> = Vec::new();
    for (i, ln) in s.lines().enumerate() {
        match classify_fence(ln) {
            Some(FenceLine::Opener { same_line_close, .. }) => {
                if !same_line_close {
                    stack.push((i + 1, ln.trim().chars().take(40).collect()));
                }
            }
            Some(FenceLine::Closer { .. }) => {
                if stack.pop().is_none() {
                    return Err(format!("第 {} 行出现闭合围栏但没有对应的开围栏", i + 1));
                }
            }
            None => {}
        }
    }
    if let Some((ln0, first)) = stack.first() {
        return Err(format!(
            "{} 个开围栏未闭合（首个在第 {} 行：{}）",
            stack.len(),
            ln0,
            first
        ));
    }
    Ok(())
}

/// 参与语义识别的 fenced kind（title/abstract 是版面包裹，不是学术环境）
const SEG_KINDS: &[&str] = &[
    "theorem", "lemma", "corollary", "proposition", "definition", "assumption", "remark",
    "example", "proof", "question", "exercise", "property", "claim", "notation",
];

fn seg_kind_of(word: &str) -> Option<&'static str> {
    let w = word.trim_start_matches('.').to_lowercase();
    SEG_KINDS.iter().find(|k| **k == w).copied()
}

/// 围栏行分类（与前端 v0.10.65 冒号栈规则同构：≥3 个冒号，带种类属性的是开层）
#[derive(Debug, PartialEq)]
enum FenceLine {
    /// 开层：冒号数 + 种类（None = 不认识的属性，只参与深度跟踪）+ 同行闭合
    Opener { cols: usize, kind: Option<&'static str>, label: Option<String>, same_line_close: bool },
    /// 裸冒号闭合行
    Closer { cols: usize },
}

fn classify_fence(line: &str) -> Option<FenceLine> {
    let t = line.trim_start();
    let run = t.len() - t.trim_start_matches(':').len();
    if run < 3 {
        return None;
    }
    let rest = t[run..].trim();
    if rest.is_empty() {
        return Some(FenceLine::Closer { cols: run });
    }
    if rest.starts_with('{') {
        let inner_end = rest.find('}')?;
        let inner = &rest[1..inner_end];
        let first = inner.trim_start();
        let looks_kind = first.starts_with('.')
            || first.chars().next().map(|c| c.is_ascii_alphabetic() || ('\u{4e00}'..='\u{9fff}').contains(&c)).unwrap_or(false);
        if !looks_kind {
            return None; // 不认识的 {…} 围栏：不参与识别（调用方原样保留）
        }
        let mut kind: Option<&'static str> = None;
        let mut label: Option<String> = None;
        for tok in inner.split_whitespace() {
            if let Some(k) = seg_kind_of(tok) {
                kind = Some(k);
            } else if let Some(l) = tok.strip_prefix('#') {
                label = Some(l.to_string());
            }
        }
        let tail = rest[inner_end + 1..].trim();
        let same_line_close = tail.ends_with(":::");
        return Some(FenceLine::Opener { cols: run, kind, label, same_line_close });
    }
    // 裸词形式 `::: theorem`（整行仅此一词）
    if !rest.is_empty() && rest.chars().all(|c| c.is_alphabetic() || ('\u{4e00}'..='\u{9fff}').contains(&c)) {
        return Some(FenceLine::Opener { cols: run, kind: seg_kind_of(rest), label: None, same_line_close: false });
    }
    None
}

fn is_page_comment(t: &str) -> bool {
    let s = t.trim_start();
    s.starts_with("<!--") && s[4..].trim_start().starts_with("page")
}

/// 行归一化（锚点解析用）：去空白、去强调符/数学定界符/反引号
fn norm_line(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .filter(|c| !matches!(c, '*' | '$' | '`' | '~'))
        .collect()
}

/// 锚点 → 行号：归一化后逐字相等且**唯一**命中才返回（重复行拒绝，防错配）
fn resolve_anchor(lines: &[String], quote: &str) -> Option<usize> {
    let q = norm_line(quote);
    if q.chars().count() < 4 {
        return None;
    }
    let mut hit = None;
    for (i, l) in lines.iter().enumerate() {
        if norm_line(l) == q {
            if hit.is_some() {
                return None; // 不唯一
            }
            hit = Some(i);
        }
    }
    hit
}

#[derive(Clone, Debug, PartialEq)]
enum Conf {
    /// 编号头命中：种类/编号可靠，不进 LLM
    High,
    /// 无编号引导词：边界/种类都可能错，送 LLM 批改
    Low,
}

/// 候选段。pieces = 内容行区间（含端点）；fence_lines = 该段全部围栏行号（重打包时清除用）
#[derive(Clone, Debug)]
struct Segment {
    id: usize,
    kind: &'static str,
    no: String,
    start: usize,
    end: usize,
    conf: Conf,
    label: Option<String>,
    pieces: Vec<(usize, usize)>,
    fence_lines: HashSet<usize>,
}

struct OpenBlock {
    kind: Option<&'static str>,
    label: Option<String>,
    content_start: usize,
    fences: HashSet<usize>,
}

fn is_section_line(t: &str) -> bool {
    // 小节标题形态 "2.2. Frobenius potentials."
    let s = t.trim_start_matches('*');
    let mut seen_digit = false;
    for c in s.chars() {
        if c.is_ascii_digit() {
            seen_digit = true;
        } else if c == '.' {
            if seen_digit {
                return true;
            }
        } else {
            return false;
        }
    }
    false
}

/// 围栏块收尾：内容行 content_start..closer，取首个环境头行的编号，置信度按有无编号
fn finish_block(
    segs: &mut Vec<Segment>,
    next_id: &mut usize,
    lines: &[String],
    kind: &'static str,
    b: OpenBlock,
    closer: usize,
) {
    let content_start = b.content_start;
    if content_start >= closer {
        return; // 空块
    }
    let mut fences = b.fences;
    fences.insert(closer);
    let (no, conf) = lines[content_start..closer]
        .iter()
        .find_map(|l| match_env_header(l))
        .map(|(_, no)| {
            let conf = if no.is_empty() { Conf::Low } else { Conf::High };
            (no, conf)
        })
        .unwrap_or_else(|| (String::new(), Conf::Low));
    segs.push(Segment {
        id: *next_id,
        kind,
        no,
        start: content_start,
        end: closer - 1,
        conf,
        label: b.label,
        pieces: vec![(content_start, closer - 1)],
        fence_lines: fences,
    });
    *next_id += 1;
}

/// 阶段一：确定性候选切割
fn extract_candidates(lines: &[String]) -> Vec<Segment> {
    let mut segs: Vec<Segment> = Vec::new();
    let mut next_id = 0usize;
    let mut in_code = false;
    let mut in_math = false;
    let mut stack: Vec<usize> = Vec::new(); // 冒号长度栈
    let mut open: Vec<OpenBlock> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim();
        if t.starts_with("```") {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if in_code {
            i += 1;
            continue;
        }
        if t.matches("$$").count() % 2 == 1 {
            in_math = !in_math;
            i += 1;
            continue;
        }
        if in_math {
            i += 1;
            continue;
        }
        if let Some(fl) = classify_fence(&lines[i]) {
            match fl {
                FenceLine::Closer { cols } => {
                    // 关掉所有长度 ≤ cols 的开层（v0.10.65 嵌套规则）
                    while let Some(top) = stack.last().copied() {
                        if top > cols {
                            break;
                        }
                        stack.pop();
                        if let Some(b) = open.pop() {
                            if let Some(kind) = b.kind {
                                finish_block(&mut segs, &mut next_id, lines, kind, b, i);
                            }
                        }
                    }
                }
                FenceLine::Opener { cols, kind, label, same_line_close } => {
                    stack.push(cols);
                    let content_start = if same_line_close { i } else { i + 1 };
                    let b = OpenBlock { kind, label, content_start, fences: [i].into_iter().collect() };
                    if same_line_close {
                        stack.pop();
                        if let Some(kind) = b.kind {
                            finish_block(&mut segs, &mut next_id, lines, kind, b, i);
                        }
                    } else {
                        open.push(b);
                    }
                }
            }
            i += 1;
            continue;
        }
        // 栈空（围栏外）才做启发式环境头扫描
        if stack.is_empty() {
            if let Some((kind, no)) = match_env_header(&lines[i]) {
                let mut end = i;
                let mut j = i + 1;
                while j < lines.len() {
                    let t2 = lines[j].trim();
                    let t2s = t2.trim_start_matches('*');
                    if classify_fence(&lines[j]).is_some()
                        || t2.starts_with("```")
                        || t2.starts_with("<!--")
                        || t2.starts_with('#')
                        || match_env_header(&lines[j]).is_some()
                        || (kind != "proof" && t2s.to_ascii_lowercase().starts_with("proof"))
                        || is_section_line(t2)
                    {
                        break;
                    }
                    if !t2.is_empty() {
                        end = j;
                    }
                    j += 1;
                }
                let conf = if no.is_empty() { Conf::Low } else { Conf::High };
                segs.push(Segment {
                    id: next_id,
                    kind,
                    no,
                    start: i,
                    end,
                    conf,
                    label: None,
                    pieces: vec![(i, end)],
                    fence_lines: HashSet::new(),
                });
                next_id += 1;
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    merge_cont_pieces(&mut segs, lines);
    segs
}

/// 跨页并块：同种类、之间只有空行与分页注释的相邻围栏段合并为一个逻辑候选
///（wrap_theorem_envs 产物：主块 + N 个 {.kind .cont} 续块）
fn merge_cont_pieces(segs: &mut Vec<Segment>, lines: &[String]) {
    segs.sort_by_key(|s| s.start);
    let mut out: Vec<Segment> = Vec::new();
    for s in segs.drain(..) {
        if let Some(prev) = out.last_mut() {
            // 间隙允许：空行、分页注释、两段各自的围栏行（前块闭合 + 后块 .cont 开口）
            let mergeable = prev.kind == s.kind
                && prev.end < s.start
                && (prev.end + 1..s.start).all(|i| {
                    lines[i].trim().is_empty()
                        || is_page_comment(&lines[i])
                        || prev.fence_lines.contains(&i)
                        || s.fence_lines.contains(&i)
                });
            if mergeable {
                // 续块的环境头行（"Remark 2.3 (continued)"之类）保留为正文
                prev.pieces.push((s.start, s.end));
                prev.end = s.end;
                prev.fence_lines.extend(s.fence_lines);
                continue;
            }
        }
        out.push(s);
    }
    *segs = out;
}

// ---------- 阶段二：LLM 批改协议（JSON 操作脚本 + 原文行锚点） ----------

#[derive(Deserialize)]
struct OpsDoc {
    ops: Vec<Op>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
#[allow(dead_code)] // evidence = 模型给的操作理由，仅随 serde 读入用于将来报告，暂未消费
enum Op {
    Reclassify { id: usize, kind: String, #[serde(default)] evidence: String },
    Remove { id: usize, #[serde(default)] evidence: String },
    AdjustEnd { id: usize, last_line: String, #[serde(default)] evidence: String },
    Discover { kind: String, first_line: String, last_line: String, #[serde(default)] evidence: String },
}

struct ApplyResult {
    finals: Vec<Segment>,
    dropped: Vec<String>,
    /// v0.10.72：被 remove 操作撤掉的候选 id（覆盖检查要跳过它们）
    removed: HashSet<usize>,
}

fn apply_ops(lines: &[String], origs: &[Segment], ops: &[Op]) -> ApplyResult {
    let mut finals: Vec<Segment> = origs.to_vec();
    let mut removed: HashSet<usize> = HashSet::new();
    let mut dropped: Vec<String> = Vec::new();

    for (oi, op) in ops.iter().enumerate() {
        let drop = |dropped: &mut Vec<String>, why: String| {
            dropped.push(format!("op{oi} {why}"));
        };
        match op {
            Op::Reclassify { id, kind, .. } => {
                let Some(k) = seg_kind_of(kind) else {
                    drop(&mut dropped, format!("reclassify 种类非法：{kind}"));
                    continue;
                };
                match finals.iter_mut().find(|s| s.id == *id && !removed.contains(&s.id)) {
                    Some(s) => {
                        s.kind = k;

                    }
                    None => drop(&mut dropped, format!("reclassify id={id} 不存在或已移除")),
                }
            }
            Op::Remove { id, .. } => {
                if finals.iter().any(|s| s.id == *id) {
                    removed.insert(*id);

                } else {
                    drop(&mut dropped, format!("remove id={id} 不存在"));
                }
            }
            Op::AdjustEnd { id, last_line, .. } => {
                let Some(e) = resolve_anchor(lines, last_line) else {
                    drop(&mut dropped, format!("adjust-end id={id} 锚点定位失败或不唯一"));
                    continue;
                };
                let Some(pos) = finals.iter().position(|s| s.id == *id && !removed.contains(&s.id)) else {
                    drop(&mut dropped, format!("adjust-end id={id} 不存在或已移除"));
                    continue;
                };
                let s_start = finals[pos].start;
                if e < s_start {
                    drop(&mut dropped, format!("adjust-end id={id} 新尾行在头行之前"));
                    continue;
                }
                // 与现存其它段重叠 → 丢弃
                let overlap = finals.iter().any(|o| {
                    !removed.contains(&o.id) && o.id != *id && e >= o.start && o.start > s_start
                });
                if overlap {
                    drop(&mut dropped, format!("adjust-end id={id} 与他段重叠"));
                    continue;
                }
                finals[pos].end = e;
                finals[pos].pieces = vec![(s_start, e)];

            }
            Op::Discover { kind, first_line, last_line, .. } => {
                let Some(k) = seg_kind_of(kind) else {
                    drop(&mut dropped, format!("discover 种类非法：{kind}"));
                    continue;
                };
                let (Some(fs), Some(ls)) = (resolve_anchor(lines, first_line), resolve_anchor(lines, last_line))
                else {
                    drop(&mut dropped, "discover 锚点定位失败或不唯一".to_string());
                    continue;
                };
                if ls < fs {
                    drop(&mut dropped, "discover 末行在首行之前".to_string());
                    continue;
                }
                let overlap = finals.iter().any(|o| !removed.contains(&o.id) && fs <= o.end && ls >= o.start);
                if overlap {
                    drop(&mut dropped, "discover 与他段重叠".to_string());
                    continue;
                }
                let no = match_env_header(&lines[fs]).map(|(_, no)| no).unwrap_or_default();
                finals.push(Segment {
                    id: 100_000 + oi,
                    kind: k,
                    no,
                    start: fs,
                    end: ls,
                    conf: Conf::Low,
                    label: None,
                    pieces: vec![(fs, ls)],
                    fence_lines: HashSet::new(),
                });

            }
        }
    }
    finals.retain(|s| !removed.contains(&s.id));
    finals.sort_by_key(|s| s.start);
    ApplyResult { finals, dropped, removed }
}

// ---------- 阶段三：三重校验 ----------

fn parse_no(no: &str) -> Option<(String, u32)> {
    let no = no.trim_end_matches('.');
    if no.is_empty() {
        return None;
    }
    let (chapter, num) = match no.rfind('.') {
        Some(p) => (&no[..p], &no[p + 1..]),
        None => ("", no),
    };
    num.parse::<u32>().ok().map(|n| (chapter.to_string(), n))
}

/// 编号一致性：同一 (种类, 章) 内编号按文档顺序严格递增且不重复
fn check_numbering(finals: &[Segment]) -> Result<(), String> {
    let mut seen: HashMap<(String, String), (u32, String)> = HashMap::new();
    for s in finals {
        let Some((chapter, num)) = parse_no(&s.no) else { continue };
        let key = (s.kind.to_string(), chapter);
        if let Some((prev_no, prev_desc)) = seen.get(&key) {
            if num <= *prev_no {
                return Err(format!(
                    "编号冲突：{} {}（{}）接在 {} {} 之后",
                    s.kind, s.no, desc_line(s), s.kind, prev_desc
                ));
            }
        }
        seen.insert(key, (num, s.no.clone()));
    }
    Ok(())
}

fn desc_line(s: &Segment) -> String {
    format!("第 {}–{} 行", s.start + 1, s.end + 1)
}

/// 行覆盖完整性（v0.10.72 放宽为「环境头必须仍在」）：每个未被 remove 的原始候选段，
/// 其**环境头行**必须仍被某个最终段覆盖。adjust-end 收缩边界时释放的尾部正文行
/// 允许不被任何段覆盖——materialize 会原样保留为正文，内容绝不丢失。
/// （用户实测 dubrovinnovikov1983：旧的全覆盖检查把「模型修正吞并边界」的正确批改
/// 整体回退，文档纹丝不动；且回退时把唯一能修编号冲突的 reclassify 也丢了。）
fn check_coverage(
    origs: &[Segment],
    finals: &[Segment],
    removed: &HashSet<usize>,
    removed_note: &str,
) -> Result<(), String> {
    for o in origs {
        if removed.contains(&o.id) {
            continue;
        }
        let covered = finals.iter().any(|f| f.start <= o.start && o.start <= f.end);
        if !covered {
            return Err(format!(
                "覆盖缺口：原候选 {}（{} {}）的环境头行（第 {} 行）不再属于任何环境段{removed_note}",
                o.id,
                o.kind,
                o.no,
                o.start + 1
            ));
        }
    }
    Ok(())
}

/// 正文回指对账：段外正文里的 "Kind 编号" 引用，若编号属于某环境段则种类必须一致
fn check_references(lines: &[String], finals: &[Segment]) -> Result<(), String> {
    // 引导词 → fenced kind（去重）
    let mut kw: Vec<(&str, &str)> = Vec::new();
    for (w, k) in ENV_KINDS {
        if !kw.iter().any(|(w2, _)| w2 == w) {
            kw.push((w, k));
        }
    }
    for (li, line) in lines.iter().enumerate() {
        if finals.iter().any(|f| f.start <= li && li <= f.end) {
            continue; // 环境内部不算回指
        }
        let lower = line.to_lowercase();
        for &(w, k) in &kw {
            let hay = if w.is_ascii() { lower.as_str() } else { line.as_str() };
            let mut from = 0;
            while let Some(p) = hay[from..].find(w) {
                let abs = from + p;
                from = abs + w.len();
                // 引导词后跳过空白/标点取编号
                let after = &hay[from..];
                let num: String = after
                    .trim_start()
                    .trim_start_matches(|c| c == '.' || c == '。' || c == '．' || c == ':' || c == '：')
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '.')
                    .collect::<String>()
                    .trim_end_matches('.')
                    .to_string();
                if num.is_empty() {
                    continue;
                }
                let Some((chapter, _)) = parse_no(&num) else { continue };
                // 有同章同编号的环境段但种类不同 → 对账失败
                let same_no: Vec<&Segment> = finals
                    .iter()
                    .filter(|f| {
                        parse_no(&f.no)
                            .map(|(c, _)| c == chapter && f.no.trim_end_matches('.') == num)
                            .unwrap_or(false)
                    })
                    .collect();
                if let Some(mismatch) = same_no.iter().find(|f| f.kind != k) {
                    return Err(format!(
                        "回指对账失败：第 {} 行 \"{} {}\" 与第 {} 行处的 {} {} 种类不符",
                        li + 1,
                        w,
                        num,
                        mismatch.start + 1,
                        mismatch.kind,
                        mismatch.no
                    ));
                }
            }
        }
    }
    Ok(())
}

/// 三重校验（编号 + 覆盖 + 回指）。LLM 全退后（= 确定性原状）永远放行
fn validate(lines: &[String], origs: &[Segment], res: &ApplyResult) -> Result<(), String> {
    check_coverage(origs, &res.finals, &res.removed, "")?;
    check_numbering(&res.finals)?;
    check_references(lines, &res.finals)?;
    Ok(())
}

// ---------- 重打包：清除旧环境围栏，按最终段统一重裹 ----------

fn materialize(lines: &[String], origs: &[Segment], finals: &[Segment]) -> String {
    let mut delete: HashSet<usize> = HashSet::new();
    for o in origs {
        delete.extend(o.fence_lines.iter().copied());
    }
    let mut insert: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    let mut add = |at: usize, s: String| insert.entry(at).or_default().push(s);
    for f in finals {
        let mut label = String::new();
        if let Some(l) = &f.label {
            label = format!(" #{l}");
        }
        add(f.start, format!("::: {{.{}{label}}}", f.kind));
        add(f.end + 1, ":::".to_string());
        // 跨页切段（与 wrap_theorem_envs 同规则）：页注释后仍有内容才切
        for c in f.start..=f.end {
            if is_page_comment(&lines[c]) && (c + 1..=f.end).any(|k| !lines[k].trim().is_empty()) {
                add(c, ":::".to_string());
                add(c + 1, format!("::: {{.{} .cont}}", f.kind));
            }
        }
    }
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + insert.len() * 2);
    for k in 0..=lines.len() {
        if let Some(v) = insert.get(&k) {
            out.extend(v.iter().cloned());
        }
        if k < lines.len() && !delete.contains(&k) {
            out.push(lines[k].clone());
        }
    }
    out.join("\n")
}

// ---------- 入口：prompt → LLM → 应用 → 校验 → 回退 → 写盘 ----------

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

fn build_user_prompt(text: &str, lines: &[String], segs: &[Segment]) -> String {
    let mut cand = String::new();
    for s in segs {
        let first = serde_json::to_string(&truncate(&lines[s.start], 100)).unwrap();
        let last = serde_json::to_string(&truncate(&lines[s.end], 100)).unwrap();
        cand.push_str(&format!(
            "- id={} kind={} 编号={} 置信度={} 行{}-{} 首行={} 末行={}\n",
            s.id,
            s.kind,
            if s.no.is_empty() { "无" } else { &s.no },
            if s.conf == Conf::High { "高" } else { "低" },
            s.start + 1,
            s.end + 1,
            first,
            last
        ));
    }
    format!("[候选环境清单]\n{cand}\n[Markdown 全文]\n{text}")
}

const SYSTEM_PROMPT: &str = "你是数学论文定理环境识别专家。用户给你一篇 Markdown 论文和一份「候选环境清单」。\
清单由确定性规则提取，可能有三类问题：种类标错、边界过长/过短、漏掉了环境（尤其无编号环境）。\
你的任务是输出一个 JSON 操作脚本批改清单。\
v0.10.72 输出契约（最重要，违反即整体作废）：\
- 你的全部回复只有一个 JSON 对象，第一个字符必须是 {，最后一个字符必须是 }；\
- 禁止输出思考过程、分析或计划（包括英文自言自语如 \"We need ...\"、\"Let's parse ...\"）——思考在内部完成，直接给出最终 JSON；\
- 禁止输出 Markdown 围栏（```json）、禁止解释、禁止编号列表、禁止「Let me …」之类的任何其他文字；\
- 不要改写正文原文。\n\
允许的操作（全部可选，未提到的候选默认原样保留，不需要 keep 操作）：\n\
{\"op\":\"reclassify\",\"id\":<候选号>,\"kind\":\"<种类>\",\"evidence\":\"<原文引用>\"} — 改种类\n\
{\"op\":\"remove\",\"id\":<候选号>,\"evidence\":\"<原文引用>\"} — 撤销该候选（它不是独立环境）\n\
{\"op\":\"adjust-end\",\"id\":<候选号>,\"last_line\":\"<该环境最后一行的原文逐字引用>\",\"evidence\":\"<原文引用>\"} — 只调整结尾边界\n\
{\"op\":\"discover\",\"kind\":\"<种类>\",\"first_line\":\"<环境首行原文逐字引用>\",\"last_line\":\"<环境末行原文逐字引用>\",\"evidence\":\"<原文引用>\"} — 清单漏掉的环境\n\
种类只能是：theorem / lemma / corollary / proposition / definition / assumption / remark / example / proof / question / exercise / property / claim / notation。\n\
硬性规则：\n\
1. first_line / last_line 必须是 [Markdown 全文] 里逐字存在的一整行（可省略行首空格）；定位不到或不唯一的操作会被程序丢弃。\n\
2. evidence 必须是从原文复制的片段。\n\
3. 高置信度（编号头命中）候选的种类几乎不会错，除非证据非常明确，否则不要动它们。\n\
4. 重点关注：无编号环境的种类、把证明或后文吞进来的过长边界、漏识别的陈述段。\n\
5. 环境默认不含证明——Proof 开头即环境结束。\n\
输出示例（格式照此，内容随实际候选变化）：\n\
{\"ops\":[{\"op\":\"reclassify\",\"id\":2,\"kind\":\"lemma\",\"evidence\":\"由算子的有界性立得\"},{\"op\":\"adjust-end\",\"id\":5,\"last_line\":\"从而对任意 t 成立。\",\"evidence\":\"下一段已是证明\"}]}";

/// v0.10.68：从模型输出里抠 JSON——剥围栏；前后有散文时截取第一个 '{' 到最后一个 '}' 再试
fn parse_opsdoc(out: &str) -> Result<OpsDoc, String> {
    let trimmed = out.trim();
    let cleaned = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim())
        .unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").map(|s| s.trim()).unwrap_or(cleaned);
    if let Ok(d) = serde_json::from_str::<OpsDoc>(cleaned) {
        return Ok(d);
    }
    // 模型把解释写在 JSON 前/后：截取首个 { 至末个 }（OpsDoc 是扁平结构，不含嵌套大括号串扰的字符串场景极少）
    let start = cleaned.find('{');
    let end = cleaned.rfind('}');
    if let (Some(s), Some(e)) = (start, end) {
        if e > s {
            if let Ok(d) = serde_json::from_str::<OpsDoc>(&cleaned[s..=e]) {
                return Ok(d);
            }
        }
    }
    Err(String::new()) // 调用方决定报错文案
}

pub(crate) fn env_refine_work(
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<String, String> {
    let md_path = crate::proj_abs(root, rel)?;
    // v0.10.71：诊断日志写到文献所在目录 .llm-segment.log（已排除 WebDAV 同步），便于事后分析
    let log_path = md_path.parent().map(|p| p.join(".llm-segment.log"));
    let logln = |s: &str| {
        if let Some(lp) = &log_path {
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(lp) {
                use std::io::Write;
                let _ = writeln!(f, "{s}");
            }
        }
    };
    let raw_text = std::fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let json_text = std::fs::read_to_string(md_path.with_extension("json")).ok();
    let (text, rep) = struct_deterministic_pass(&raw_text, json_text.as_deref());
    if rep.norm_changes > 0 {
        logln(&format!("阶段 0：公式编号归一化改写 {} 处（孤儿编号/内联编号 → {{#eq:auto-N}} + @eq:auto-N）", rep.norm_changes));
    }
    if !rep.cite_conversions.is_empty() {
        logln(&format!("阶段 0b：引用改写 {} 处 → Pandoc @ 引用", rep.cite_conversions.len()));
        for c in &rep.cite_conversions {
            logln(&format!("  · {c}"));
        }
    }
    match &rep.evidence {
        Some(e) => logln(&format!(
            "阶段 1：OCR 证据对齐 —— 块 {}/{} 定位成功，display 公式行 {}",
            e.blocks_located, e.blocks_total, e.count_display_math_lines()
        )),
        None => logln("阶段 1：无 OXR JSON（或结构不符），降级为纯文本形态定级"),
    }
    {
        let high = rep.struct_cands.iter().filter(|c| c.conf == crate::segment::Conf::High).count();
        logln(&format!("阶段 2：结构候选 {} 个（高置信 {}）", rep.struct_cands.len(), high));
        for c in &rep.struct_cands {
            logln(&format!(
                "  · [{}|{}] 行 {}-{}：{}",
                c.channel, c.conf, c.start + 1, c.end + 1, c.evidence
            ));
        }
    }
    for w in &rep.wraps {
        logln(&format!("阶段 3a：{w}"));
    }
    // v0.10.77 P3+P4：阶段 3 结构裁决。
    // 3b：收集未决引用（阶段 0b 特意留下的 (N)）→ 聚窗口 → LLM 逐窗裁决（cite-resolve / eq-label）。
    // 本阶段 best-effort：LLM 失败只记日志，不使环境识别整体失败。
    let mut text = text;
    let evidence = rep.evidence;
    {
        // 3b：未决引用 → 窗口 → LLM
        let base: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
        let arbiter = crate::structpipe::build_arbiter(&base);
        let tasks = crate::adjudicate::collect_unresolved_cites(&text, &arbiter);
        if tasks.is_empty() {
            logln("阶段 3b：无未决引用，跳过窗口化裁决");
        } else {
            let wins = crate::adjudicate::build_windows(&base, &tasks);
            logln(&format!(
                "阶段 3b：未决引用 {} 个 → {} 窗口（display 公式行 {}）",
                tasks.len(),
                wins.len().min(crate::adjudicate::MAX_WINDOWS),
                evidence.as_ref().map(|e| e.count_display_math_lines()).unwrap_or(0)
            ));
            let mut all_ops: Vec<crate::adjudicate::AdjOp> = Vec::new();
            for (wi, w) in wins.iter().take(crate::adjudicate::MAX_WINDOWS).enumerate() {
                let user = crate::adjudicate::build_window_user_prompt(&base, &tasks, w, &arbiter);
                let messages = serde_json::json!([
                    { "role": "system", "content": crate::adjudicate::ADJ_SYSTEM_PROMPT },
                    { "role": "user", "content": user.clone() },
                ]);
                let parsed = match openai_chat(base_url, api_key, model, messages, 16384) {
                    Ok((out, _fr)) => match crate::adjudicate::parse_adj_opsdoc(&out) {
                        Ok(d) => Some(d),
                        Err(_) => {
                            // 与 envseg 同款：坏 JSON 回显重试一次
                            let retry = serde_json::json!([
                                { "role": "system", "content": crate::adjudicate::ADJ_SYSTEM_PROMPT },
                                { "role": "user", "content": user },
                                { "role": "assistant", "content": out },
                                { "role": "user", "content": "你刚才的输出不是合法 JSON。请只重发 {\"ops\":[...]} 本身，不要任何解释或 Markdown 围栏。" },
                            ]);
                            match openai_chat(base_url, api_key, model, retry, 16384) {
                                Ok((out2, _fr2)) => match crate::adjudicate::parse_adj_opsdoc(&out2) {
                                    Ok(d) => Some(d),
                                    Err(_) => {
                                        logln(&format!("!! 窗口 {wi} 两轮输出均非合法 JSON，跳过该窗口"));
                                        None
                                    }
                                },
                                Err(e) => {
                                    logln(&format!("!! 窗口 {wi} 重试请求失败：{e}"));
                                    None
                                }
                            }
                        }
                    },
                    Err(e) => {
                        logln(&format!("!! 窗口 {wi} LLM 请求失败：{e}"));
                        None
                    }
                };
                if let Some(d) = parsed {
                    logln(&format!("窗口 {wi}：模型返回 {} 个操作", d.ops.len()));
                    all_ops.extend(d.ops);
                }
            }
            if wins.len() > crate::adjudicate::MAX_WINDOWS {
                logln(&format!("!! 窗口总数 {} 超过上限 {}，余下任务留待下一轮", wins.len(), crate::adjudicate::MAX_WINDOWS));
            }
            if !all_ops.is_empty() {
                let res = crate::adjudicate::apply_adj_ops(&text, &all_ops, &arbiter);
                for a in &res.applied {
                    logln(&format!("裁决生效：{a}"));
                }
                for d in &res.dropped {
                    logln(&format!("裁决回退：{d}"));
                }
                text = res.text;
            }
        }
    }
    let chars = text.chars().count();
    logln(&format!(
        "==== 环境识别 @ {} ====\n文档 {rel}（{chars} 字符）\n模型 {model} @ {base_url}",
        chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
    ));
    if chars > 80_000 {
        logln(&format!("!! 超过 80k 上限（{chars} 字符），跳过"));
        return Err(format!("文档 {chars} 字符，超过 80k 上限，跳过环境识别（避免截断丢内容）"));
    }
    let lines: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
    let origs = extract_candidates(&lines);
    let high_cnt = origs.iter().filter(|s| s.conf == Conf::High).count();
    logln(&format!("候选 {} 段（高置信 {high_cnt} 段不走模型）", origs.len()));

    let log_rel = rel
        .rsplit_once('/')
        .map(|(d, _)| format!("{d}/.llm-segment.log"))
        .unwrap_or_else(|| ".llm-segment.log".to_string());
    let user = build_user_prompt(&text, &lines, &origs);
    let messages = serde_json::json!([
        { "role": "system", "content": SYSTEM_PROMPT },
        { "role": "user", "content": user },
    ]);
    let out = openai_chat(base_url, api_key, model, messages.clone(), 16384)
        .map_err(|e| { logln(&format!("!! 第 1 轮 LLM 请求失败：{e}")); e })?
        .0;
    logln(&format!("---- 第 1 轮原始输出（{} 字符）----", out.chars().count()));
    logln(&out);
    let opsdoc = match parse_opsdoc(&out) {
        Ok(d) => {
            logln("第 1 轮解析：OK");
            d
        }
        Err(_) => {
            logln("第 1 轮解析：失败，按契约重试一次");
            // v0.10.68：解析失败自动重试一次（与 pdf_audit 同款策略）——
            // 把模型的坏输出回显，要求只重发纯 JSON。仍失败才报错，且报错里带输出头部便于诊断。
            let retry_msgs = serde_json::json!([
                { "role": "system", "content": SYSTEM_PROMPT },
                { "role": "user", "content": user },
                { "role": "assistant", "content": out },
                { "role": "user", "content": "你刚才的输出不是合法 JSON。请只重发 JSON 操作脚本本身（{\"ops\":[...]}），不要任何解释、 Markdown 围栏或前后文字。" },
            ]);
            let out2 = openai_chat(base_url, api_key, model, retry_msgs, 16384)
                .map_err(|e| { logln(&format!("!! 重试轮 LLM 请求失败：{e}")); format!("LLM 输出不是合法 JSON，重试请求也失败：{e}") })?
                .0;
            logln(&format!("---- 第 2 轮（重试）原始输出（{} 字符）----", out2.chars().count()));
            logln(&out2);
            parse_opsdoc(&out2).map_err(|_| {
                logln("第 2 轮解析：仍失败，放弃");
                let head: String = out2.chars().take(160).collect();
                let tail: String = out2.chars().rev().take(160).collect::<String>().chars().rev().collect();
                format!(
                    "LLM 两轮输出都不是合法 JSON（剥围栏/截取后仍解析失败）。\n输出开头：{head}\n输出结尾：{tail}\n（结尾若戛然而止=被 max_tokens 截断；若全是散文=模型未遵守 JSON 契约）"
                )
            })
            .map_err(|e| format!("{e}\n诊断日志：{log_rel}（里面有模型完整原始输出；隐藏文件，Finder 按 ⌘⇧. 显示）"))?
        }
    };
    let ops = opsdoc.ops;
    logln(&format!("模型返回 {} 个操作", ops.len()));
    // v0.10.72：模型说「无需批改」不再提前返回——用户要的本就是「识别结果统一重裹 ::: 围栏」，
    // 即使模型零操作，也要继续走 apply/validate/materialize，把 Pandoc 围栏写进文档。
    // 上一轮这里直接返回，导致跑完全程文档一个围栏都没出现（用户反馈：和以前没区别）。

    // 应用 + 三重校验 + 贪心回退（从尾部逐个丢 op 直到校验通过）
    let mut used = ops.len();
    let mut res = apply_ops(&lines, &origs, &ops);
    let mut revert_note = String::new();
    loop {
        match validate(&lines, &origs, &res) {
            Ok(()) => break,
            Err(e) if used > 0 => {
                // v0.10.72：逐步记录校验失败原因（.llm-segment.log 可诊断回退链条）
                logln(&format!("校验未过（生效 {used}/{}）：{e} → 丢弃第 {} 个操作重试", ops.len(), used));
                used -= 1;
                res = apply_ops(&lines, &origs, &ops[..used]);
            }
            Err(e) => {
                // 0 op 仍不过 = 原文编号序列固有冲突，放行原状不阻断用户
                logln(&format!("校验未过（0 操作基线）：{e}"));
                revert_note = format!("；整体回退（原文可能有固有编号冲突：{e}）");
                break;
            }
        }
    }
    logln(&format!(
        "校验结果：生效 {used}/{} 个操作；丢弃无效 {} 处{}",
        ops.len(),
        res.dropped.len(),
        revert_note
    ));
    if !res.dropped.is_empty() {
        logln(&format!("丢弃明细：{}", res.dropped.join("；")));
    }
    // v0.10.72：ops 为空（模型零操作）不等于「校验没过」——继续往下重裹围栏；
    // 只有「模型提了操作但全部被回退丢光」才走旧语义
    if used == 0 && revert_note.is_empty() && !ops.is_empty() {
        logln("全部操作未通过校验，保留确定性结果");
        return Ok(format!(
            "环境识别：全部操作未通过校验，保留确定性结果，文档未改动\n诊断日志：{log_rel}（隐藏文件，Finder 按 ⌘⇧. 显示）"
        ));
    }
    if !revert_note.is_empty() {
        logln("整体回退，文档未改动");
        return Ok(format!(
            "环境识别：校验未通过{revert_note}，文档未改动\n诊断日志：{log_rel}（隐藏文件，Finder 按 ⌘⇧. 显示）"
        ));
    }

    let final_text = materialize(&lines, &origs, &res.finals);
    if final_text == text {
        // 环境无需改写，但阶段 0 归一化可能已改过原文——落盘归一化结果
        if rep.norm_changes > 0 {
            std::fs::write(&md_path, &final_text).map_err(|e| { logln(&format!("!! 写回归一化文本失败：{e}")); format!("写回 Markdown 失败：{e}") })?;
            logln(&format!("环境无需改写；归一化文本已落盘（{} 处）", rep.norm_changes));
            return Ok(format!(
                "公式编号归一化完成：{} 处已写入 Pandoc 标记（$$ {{#eq:auto-N}} / @eq:auto-N）；环境围栏本就完整，未再改动\n诊断日志：{log_rel}（隐藏文件，Finder 按 ⌘⇧. 显示）",
                rep.norm_changes
            ));
        }
        logln("识别结果与文档现状一致，无需改写");
        return Ok(format!(
            "环境识别完成：{} 段候选均已裹 ::: 围栏，文档未改动\n诊断日志：{log_rel}（隐藏文件，Finder 按 ⌘⇧. 显示）",
            origs.len()
        ));
    }
    // 不变式护栏（与 pdf_refine 同口径）
    let inv_page = |s: &str| -> Vec<String> {
        s.lines().filter_map(|l| l.trim().strip_prefix("<!-- page ").map(|x| x.to_string())).collect()
    };
    if inv_page(&final_text) != inv_page(&text) {
        logln("!! 放弃：分页锚点被改动");
        return Err("环境识别被放弃：分页锚点被改动".to_string());
    }
    if final_text.matches("$$").count() != text.matches("$$").count() {
        logln("!! 放弃：公式 $$ 数量被改动");
        return Err("环境识别被放弃：公式 $$ 数量被改动".to_string());
    }
    let star_counts = |s: &str| (s.matches("**").count(), s.matches('*').count());
    if star_counts(&final_text) != star_counts(&text) {
        logln("!! 放弃：粗体/斜体强调标记被改动");
        return Err("环境识别被放弃：粗体/斜体强调标记被改动".to_string());
    }
    // v0.10.85：围栏改查结构平衡（运行深度），非总数奇偶——奇偶抓不到 15 开 7 闭。
    // 原文平衡 ⇒ 产物必须平衡；原文本身失衡（旧损坏稿）时不加码（materialize 逐段写闭
    // 围栏，不会放大既有失衡；且另有总数不减护栏）。
    if fence_balance_report(&text).is_ok() {
        if let Err(why) = fence_balance_report(&final_text) {
            logln(&format!("!! 放弃：{why}"));
            return Err(format!("环境识别被放弃：{why}"));
        }
    }
    if final_text.matches(":::").count() < text.matches(":::").count() {
        logln("!! 放弃：::: 围栏总数减少");
        return Err("环境识别被放弃：::: 围栏总数减少".to_string());
    }

    std::fs::write(&md_path, &final_text).map_err(|e| { logln(&format!("!! 写回 Markdown 失败：{e}")); format!("写回 Markdown 失败：{e}") })?;
    let high = origs.iter().filter(|s| s.conf == Conf::High).count();
    let reclass = ops[..used].iter().filter(|o| matches!(o, Op::Reclassify { .. })).count();
    let removes = ops[..used].iter().filter(|o| matches!(o, Op::Remove { .. })).count();
    let adjusts = ops[..used].iter().filter(|o| matches!(o, Op::AdjustEnd { .. })).count();
    let discovers = ops[..used].iter().filter(|o| matches!(o, Op::Discover { .. })).count();
    let dropped_note = if res.dropped.is_empty() {
        String::new()
    } else {
        format!("；丢弃无效操作 {} 处（{}）", res.dropped.len(), res.dropped.join("；"))
    };
    let partial_note = if used < ops.len() {
        format!("；尾部 {} 个操作因校验回退", ops.len() - used)
    } else {
        String::new()
    };
    logln(&format!(
        "完成：候选 {} 段；生效 改类 {reclass} / 去框 {removes} / 调边界 {adjusts} / 新发现 {discovers}{dropped_note}{partial_note}",
        origs.len()
    ));
    let core = if ops.is_empty() {
        // v0.10.72：模型零操作时 emphasize 的是「重裹围栏」这个动作本身
        format!("环境识别完成：模型无需批改；已按识别结果把 {} 段候选统一重裹为 ::: 围栏", origs.len())
    } else {
        format!(
            "环境识别完成：候选 {} 段（高置信 {} 段不依赖模型）；模型批改生效 {reclass} 改类 / {removes} 去框 / {adjusts} 调边界 / {discovers} 新发现{dropped_note}{partial_note}",
            origs.len(),
            high
        )
    };
    Ok(format!("{core}\n诊断日志：{log_rel}（隐藏文件，Finder 按 ⌘⇧. 显示）"))
}

/// 确定性结构归一化（v0.10.78 抽出，供流水线与金标准测试共用）：
/// 阶段 0 公式编号归一化 → 0b 引用改写 → 1 证据对齐 → 2 三通道候选 → 3a 裸公式裹 $$。
/// 全程无 LLM、无磁盘 IO（JSON 由调用方读入）；返回新文本与各阶段报告。
pub(crate) struct DetReport {
    pub norm_changes: usize,
    pub cite_conversions: Vec<String>,
    pub evidence: Option<crate::evidence::EvidenceTable>,
    pub struct_cands: Vec<crate::segment::Candidate>,
    /// 阶段 3a 逐行日志（"裸公式行 k 裹 display（…）"）
    pub wraps: Vec<String>,
}

pub(crate) fn struct_deterministic_pass(text: &str, engine_json: Option<&str>) -> (String, DetReport) {
    // 阶段 0：公式编号归一化（Pandoc 标记落源码）——孤儿 (N) 行、块首内联编号、
    // 整行编号行内公式 → $$…$$ {#eq:auto-N}；正文 (N) → @eq:auto-N。
    // 归一化后的文本作为全流程基线（候选切割、校验护栏都以它为原文），
    // 因此「公式 $$ 数量被改动」等护栏天然允许行内公式提升带来的 $$ 增量。
    let (text, norm_changes) = normalize_equation_numbers(text);
    // 阶段 0b：确定性引用改写——仲裁表（公式标签 + 环境头 + 文献区）分类后，
    // 把正文残留的 (N) 引用改写为 Pandoc @ 引用；无法判定的保留原样（交给阶段 3b）。
    let (text, cite_conversions) = {
        let base: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
        let arbiter = crate::structpipe::build_arbiter(&base);
        let rw = crate::structpipe::rewrite_citations(&text, &arbiter);
        (rw.text, rw.conversions)
    };
    // 阶段 1+2：OCR 证据对齐 + 三通道结构候选。证据缺失则降级为纯文本形态定级。
    let (evidence, struct_cands) = {
        let ev = engine_json.and_then(|j| crate::evidence::build_evidence(&text, j));
        let lines0: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
        let cs = crate::segment::extract_struct_candidates(&lines0, ev.as_ref());
        (ev, cs)
    };
    // 阶段 3a：通道 B 确定性修——OXR 说是独行公式但文本是裸行 → 裹 $$…$$；
    // 剥到尾随 (N) 时贴 {#eq:auto-N}（阶段 0 漏网的行内编号形态）。
    let (text, wraps) = {
        let eq_lines: Vec<usize> = struct_cands
            .iter()
            .filter(|c| c.channel == crate::segment::Channel::Equation)
            .map(|c| c.start)
            .collect();
        let mut wraps: Vec<String> = Vec::new();
        if eq_lines.is_empty() {
            (text, wraps)
        } else {
            let mut ls: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
            for &li in &eq_lines {
                if li >= ls.len() {
                    continue;
                }
                let t = ls[li].trim().to_string();
                if t.is_empty() || t.contains("$$") || t.contains("{#eq:") {
                    continue;
                }
                let (body, no) = crate::adjudicate::strip_trailing_no(&t);
                let label = no.as_ref().map(|n| format!(" {{#eq:auto-{n}}}")).unwrap_or_default();
                ls[li] = format!("$${body}$${label}");
                wraps.push(format!(
                    "裸公式行 {} 裹 display（{}）",
                    li + 1,
                    ls[li].chars().take(60).collect::<String>()
                ));
            }
            if wraps.is_empty() {
                (text, wraps)
            } else {
                (ls.join("\n"), wraps)
            }
        }
    };
    (
        text,
        DetReport { norm_changes, cite_conversions, evidence, struct_cands, wraps },
    )
}

/// Tauri 命令入口（AI 语义环境识别）
#[tauri::command]
pub async fn env_refine(
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || env_refine_work(&root, &rel, &base_url, &api_key, &model))
        .await
        .map_err(|e| format!("环境识别任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines_of(s: &str) -> Vec<String> {
        s.split('\n').map(|x| x.to_string()).collect()
    }

    // v0.10.93：块内行尾/行内编号形态（Ferapontov 1991 实测 30/33 个编号靠它们）
    #[test]
    fn trailing_eq_no_shapes_labeled() {
        // A) \qquad 组行尾
        let (s, n) = strip_trailing_eq_no("\\partial_{1}a/a-b=3b\\mu\\qquad\\qquad\\qquad(28)");
        assert_eq!(n.as_deref(), Some("28"));
        assert!(s.ends_with("b\\mu"), "{s}");
        // A) \hskip 规格行尾
        let (s2, n2) = strip_trailing_eq_no("\\partial b/b-a=a/\\mu.\\hskip 50mm(29)");
        assert_eq!(n2.as_deref(), Some("29"));
        assert!(s2.ends_with("a/\\mu."), "{s2}");
        // A) 尾标点 "(21)."
        let (s3, n3) = strip_trailing_eq_no("x+y\\qquad(21).");
        assert_eq!(n3.as_deref(), Some("21"));
        assert_eq!(s3, "x+y");
        // B) \quad\text{(33)}
        let (s4, n4) = strip_trailing_eq_no("z=\\sqrt{a}\\quad\\text{(33)}");
        assert_eq!(n4.as_deref(), Some("33"));
        assert_eq!(s4, "z=\\sqrt{a}");
        // C) \end{array}(14)（行内，后面还拖 \\）
        let (s5, n5) = strip_trailing_eq_no("\\begin{array}{c}a=b\\end{array}(14)\\\\");
        assert_eq!(n5.as_deref(), Some("14"));
        assert_eq!(s5, "\\begin{array}{c}a=b\\end{array}\\\\");
        // 非编号形态不动："(see also (12))" 行尾、无 pad 的 (N)
        let (s6, n6) = strip_trailing_eq_no("we have (see also (12))");
        assert_eq!(n6, None);
        assert_eq!(s6, "we have (see also (12))");
        let (_s7, n7) = strip_trailing_eq_no("f(x)=(2)");
        assert_eq!(n7, None);
        // 归一化主函数端到端：多行块第二行行尾编号 → 闭块行贴标签
        let md = "$$\n\\partial_{1}a/a-b=3b\\mu\\qquad\\qquad\\qquad(28)\n$$";
        let (out, m) = normalize_equation_numbers(md);
        assert!(out.contains("$$ {#eq:auto-28}"), "{out}");
        assert!(!out.contains("(28)"), "{out}");
        assert!(m > 0);
        // 正文 (29) 引用同步改写
        let md2 = "由 (29) 可得\n\n$$\n\\partial b/b-a=a/\\mu.\\hskip 50mm(29)\n$$";
        let (out2, _) = normalize_equation_numbers(md2);
        assert!(out2.contains("(@eq:auto-29)"), "{out2}");
        assert!(out2.contains("{#eq:auto-29}"), "{out2}");
    }

    // v0.10.85：多行 $$ 块第二行的块首编号（例 1/例 2 的 (16)(19) 形态）剥壳贴标签
    #[test]
    fn second_line_block_leading_no_labeled() {
        let md = "前文\n\n$$\n(16)\\qquad\\qquad\\gamma^{ij}=1\n$$\n\n后文";
        let (out, n) = normalize_equation_numbers(md);
        assert!(out.contains("{#eq:auto-16}"), "{out}");
        assert!(!out.contains("(16)\\qquad"), "{out}");
        assert!(n > 0);
        // 正文 (16) 引用同步改写
        let md2 = "形如 (16) 的式子\n\n$$\n(16)\\qquad\\gamma^{ij}=1\n$$";
        let (out2, _) = normalize_equation_numbers(md2);
        assert!(out2.contains("(@eq:auto-16)"), "{out2}");
    }

    // v0.10.91：(N)$…$ 内联提升原位替换，上一行是正文时补空行——紧跟正文的 $$ 在
    // marked 里降级为段落内字面文本（红色 $$ 不渲染，Dubrovin–Novikov 1984 (24) 实测）
    #[test]
    fn inline_eq_promotion_inserts_blank_before_block() {
        let md = "so that any Hamiltonian generates equations of the form\n(24)$u _ {t}^{i}=v _ {j}^{i}$";
        let (out, _) = normalize_equation_numbers(md);
        assert!(
            out.contains("of the form\n\n$$\nu _ {t}^{i}=v _ {j}^{i}\n$$ {#eq:auto-24}"),
            "提升的 display 块前必须有空行:\n{out}"
        );
        // 上文已有空行时不重复补
        let md2 = "text\n\n(25)$x=y$";
        let (out2, _) = normalize_equation_numbers(md2);
        assert!(out2.contains("text\n\n$$\nx=y\n$$ {#eq:auto-25}"), "{out2}");
        // $$ 开块行紧跟正文同样补（(26) 由第二行探测剥掉贴标签，属既有行为）
        let md3 = "form\n$$\n(26)\\qquad x=y\n$$";
        let (out3, _) = normalize_equation_numbers(md3);
        assert!(out3.contains("form\n\n$$\nx=y\n$$ {#eq:auto-26}"), "{out3}");
    }

    // v0.10.87：(15') 撇号孤儿/块内撇号行——贴 auto-15' 标签（字符集已扩入撇号，
    // 与 (15) 不撞号）；用户实测 Theorem 2 的 (14') 必须可引用
    #[test]
    fn primed_orphan_labeled_with_prime() {
        let md = "$$\n\\{J,U\\}=\\delta\n$$ {#eq:auto-15}\n\n(15')\n\n$$\n\\{J,J\\}=0\n$$";
        let (out, _) = normalize_equation_numbers(md);
        assert!(out.contains("{#eq:auto-15'}"), "{out}");
        assert_eq!(out.matches("{#eq:auto-15}").count(), 1, "{out}");
        // 块内撇号行（(15') 独占块内一行）同样贴撇号标签
        let md2 = "$$\n(15')\n\\{J,J\\}=0\n$$";
        let (out2, _) = normalize_equation_numbers(md2);
        assert!(out2.contains("{#eq:auto-15'}"), "{out2}");
        assert!(!out2.contains("(15')"), "{out2}");
        // 行内形态 $14^{'})\quad…$：撇号在数学体内也要剥出来贴标签
        let md3 = "(14')\n\n$14^{'})\\quad \\gamma=B$";
        let (out3, _) = normalize_equation_numbers(md3);
        assert!(out3.contains("{#eq:auto-14'}"), "{out3}");
        assert!(!out3.contains("14^{'}"), "{out3}");
        // (N)$…$ 无空格形态
        let md4 = "(14)$\\{u,u\\}=\\delta$";
        let (out4, _) = normalize_equation_numbers(md4);
        assert!(out4.contains("{#eq:auto-14}"), "{out4}");
    }

    // v0.10.85：围栏运行平衡——15 开 7 闭（总数偶数）奇偶校验抓不到，平衡校验必抓
    #[test]
    fn fence_balance_catches_unpaired_opens() {
        let mut s = String::new();
        for i in 0..15 {
            s.push_str(&format!("::: {{.theorem}}\n陈述{i}\n"));
        }
        for _ in 0..7 {
            s.push_str(":::\n");
        }
        assert!(fence_balance_report(&s).is_err(), "15/7 应判失衡");
        assert!(crate::engine::fence_balance_simple(&s).is_err(), "15/7 应判失衡");
        let ok = "::: {.theorem}\n陈述\n::: {.proof}\n证毕\n:::\n:::";
        assert!(fence_balance_report(ok).is_ok(), "{ok}");
        assert!(crate::engine::fence_balance_simple(ok).is_ok(), "{ok}");
    }

    // P6 金标准：Crouzeix 形态论文的确定性管道端到端验收（无 LLM）。
    // 覆盖：分页锚点不动 / 孤儿 (N) 归一化 / 正文引用改写 / 裸公式裹 $$ /
    //       未决引用收集 / 围栏与标签幂等。
    #[test]
    fn golden_struct_pipeline_crouzeix_like() {
        // 模拟 OCR 后的真实形态：跑版页眉（OXR 仍会给）、孤儿编号行、
        // 块首内联编号、裸公式行（OXR 标 interline_equation）、混排中英文环境头、文献区
        let md = concat!(
            "<!-- page 1 of 3 -->\n\n",
            "A SOLUTION TO CROUZEIX'S CONJECTURE\n\n",
            "EMIEL LORIST AND FELIX L. SCHWENNINGER\n\n",
            "ABSTRACT. We provide a proof.\n\n",
            "(2.1)\n\n",
            "$$\\int_a^b f = 0$$\n\n",
            "The following result deals with perturbations.\n\n",
            "Theorem 2.1. For every bounded analytic function there exists a constant.\n",
            "Moreover the bound is uniform.\n\n",
            "Proof. By (2.1) and the definition we obtain the claim.\n\n",
            "<!-- page 2 of 3 -->\n\n",
            "$$(2.2)\\qquad \\sum c_i = 1$$\n\n",
            "Remark 2.2. The constant in Theorem 2.1 is sharp.\n\n",
            "由式 (2.2) 及 Theorem (2.1) 得证。另见某式 (9)。\n\n",
            "<!-- page 3 of 3 -->\n\n",
            "g(t) = \\exp(tA)\n\n",
            "# References\n\n",
            "[1] M. Crouzeix, Bounds for analytical functions, 2007.\n",
            "[2] T. Kato, Perturbation theory, 1980.\n",
        );
        // OXR JSON：含跑版页眉块（应被过滤）、裸公式行标 interline_equation
        let json = serde_json::json!({
            "data": {"result": {"outputs": {"json": {"pages": [
                {"blocks": [
                    {"type": "text", "content": "A SOLUTION TO CROUZEIX'S CONJECTURE"},
                    {"type": "text", "content": "EMIEL LORIST AND FELIX L. SCHWENNINGER"},
                    {"type": "text", "content": "ABSTRACT. We provide a proof."},
                    {"type": "text", "content": "Theorem 2.1. For every bounded analytic function there exists a constant."},
                    {"type": "text", "content": "Proof. By (2.1) and the definition we obtain the claim."},
                ]},
                {"blocks": [
                    {"type": "header", "content": "A SOLUTION TO CROUZEIX'S CONJECTURE"},
                    {"type": "text", "content": "Remark 2.2. The constant in Theorem 2.1 is sharp."},
                ]},
                {"blocks": [
                    {"type": "text", "content": "由式 (2.2) 及 Theorem (2.1) 得证。另见某式 (9)。"},
                    {"type": "interline_equation", "content": "g(t) = \\exp(tA)"},
                    {"type": "text", "content": "# References"},
                ]},
            ]}}}}
        })
        .to_string();

        let before_marks = md.matches("<!-- page ").count();
        let (out, rep) = struct_deterministic_pass(md, Some(&json));

        // 1) 分页锚点计数不变（任何阶段都不得动分页）
        assert_eq!(out.matches("<!-- page ").count(), before_marks, "{out}");

        // 2) 孤儿 (2.1) 行归一化：标签贴给前面的 display 块
        assert!(out.contains("$$\\int_a^b f = 0$$ {#eq:auto-2.1}"), "{out}");
        assert!(!out.lines().any(|l| l.trim() == "(2.1)"), "{out}");

        // 3) 块首内联编号 $$(2.2)\qquad…$$ 剥离贴标签（\qquad 留在公式体内，TS parity）
        assert!(out.contains("$$\\qquad \\sum c_i = 1$$ {#eq:auto-2.2}"), "{out}");

        // 4) 正文引用：公式引导 → eq，环境引导 → thm；（9) 无登记 → 未决收集
        assert!(out.contains("由式 (@eq:auto-2.2)"), "{out}");
        assert!(out.contains("(@thm:theorem-2-1)"), "{out}");
        assert!(out.contains("(9)"), "{out}");

        // 5) 裸公式行（OXR 证据 interline_equation）裹 $$；无编号则无标签
        assert!(out.contains("$$g(t) = \\exp(tA)$$"), "{out}");

        // 6) 报告：引用改写 ≥2，3a 包裹 ≥1，证据对齐成功（header 过滤后）
        assert!(rep.cite_conversions.len() >= 2, "{:?}", rep.cite_conversions);
        assert!(rep.wraps.len() >= 1, "{:?}", rep.wraps);
        let ev = rep.evidence.as_ref().expect("应有证据表");
        assert!(ev.blocks_total >= 6, "跑版页眉应被过滤：{}", ev.blocks_total);
        assert!(ev.blocks_located >= 5, "{}", ev.blocks_located);

        // 7) 幂等：重跑确定性管道，输出不变
        let (out2, rep2) = struct_deterministic_pass(&out, Some(&json));
        assert_eq!(out2, out, "第二次跑应幂等");
        assert_eq!(rep2.norm_changes, 0);
        assert!(rep2.cite_conversions.is_empty());
        assert!(rep2.wraps.is_empty());

        // 8) 未决引用恰好 1 个：(9)
        let base: Vec<String> = out.split('\n').map(|s| s.to_string()).collect();
        let arbiter = crate::structpipe::build_arbiter(&base);
        let tasks = crate::adjudicate::collect_unresolved_cites(&out, &arbiter);
        assert_eq!(tasks.len(), 1, "{tasks:?}");
        assert_eq!(tasks[0].no, "9");
    }

    // 1. 候选提取：编号启发式（高置信）、无编号（低置信）、围栏块、代码块内忽略
    #[test]
    fn extract_mixed_candidates() {
        let md = "前言段落。\n\nTheorem 3.2. 主定理内容。\n\nProof. 显然。\n\n```text\nTheorem 9.9. 代码里的不算\n```\n\n::: {.lemma}\nLemma 4.1. 引理内容\n:::\n\nRemark. 无编号注记\n";
        let lines = lines_of(md);
        let segs = extract_candidates(&lines);
        let kinds: Vec<(String, Conf, String)> = segs
            .iter()
            .map(|s| (s.kind.to_string(), s.conf.clone(), s.no.clone()))
            .collect();
        assert!(kinds.contains(&("theorem".into(), Conf::High, "3.2".into())), "{kinds:?}");
        assert!(kinds.contains(&("lemma".into(), Conf::High, "4.1".into())), "{kinds:?}");
        assert!(kinds.contains(&("remark".into(), Conf::Low, "".into())), "{kinds:?}");
        assert!(!kinds.iter().any(|(k, _, n)| k == "theorem" && n == "9.9"), "代码块内不应识别：{kinds:?}");
    }

    // 2. 跨页并块：主块 + page 注释 + .cont 续块 → 一个逻辑候选，两个 piece
    #[test]
    fn merge_cont_pieces_across_pages() {
        let md = "::: {.theorem}\nTheorem 2.1. 陈述开始\n:::\n<!-- page 2 of 3 -->\n::: {.theorem .cont}\n陈述续\n:::\n";
        let lines = lines_of(md);
        let segs = extract_candidates(&lines);
        assert_eq!(segs.len(), 1, "{segs:?}");
        assert_eq!(segs[0].pieces.len(), 2, "{:?}", segs[0].pieces);
        assert_eq!(segs[0].no, "2.1");
        assert_eq!(segs[0].conf, Conf::High);
    }

    // 3. 锚点唯一性：重复行拒绝
    #[test]
    fn anchor_requires_unique_match() {
        let lines = lines_of("令 x ∈ X 成立。\n这是中间内容行。\n令 x ∈ X 成立。");
        assert!(resolve_anchor(&lines, "令 x ∈ X 成立。").is_none());
        assert_eq!(resolve_anchor(&lines, "这是中间内容行。"), Some(1));
        assert_eq!(resolve_anchor(&lines, " 这是中间内容行。 "), Some(1)); // 空白不敏感
    }

    // 4. 操作应用：改类 / 去框 / 调边界 / 新发现
    #[test]
    fn apply_all_op_kinds() {
        let md = "Theorem 3.1. 主定理陈述完毕。\n\n后续正文段内容。\n\nLemma 3.2. 引理\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        assert_eq!(origs.len(), 2);
        let ops = vec![
            Op::Reclassify { id: origs[0].id, kind: "proposition".into(), evidence: String::new() },
            Op::AdjustEnd { id: origs[0].id, last_line: "Theorem 3.1. 主定理陈述完毕。".into(), evidence: String::new() },
            Op::Remove { id: origs[1].id, evidence: String::new() },
            Op::Discover { kind: "remark".into(), first_line: "后续正文段内容。".into(), last_line: "后续正文段内容。".into(), evidence: String::new() },
        ];
        let res = apply_ops(&lines, &origs, &ops);
        assert_eq!(res.dropped, Vec::<String>::new(), "{:?}", res.dropped);
        assert_eq!(res.finals.len(), 2);
        assert_eq!(res.finals[0].kind, "proposition");
        assert_eq!(res.finals[0].end, 0);
        assert_eq!(res.finals[1].kind, "remark");
    }

    // 5. 编号冲突 → 校验失败（两个 theorem 3.1）
    #[test]
    fn numbering_conflict_detected() {
        let a = Segment { id: 0, kind: "theorem", no: "3.1".into(), start: 0, end: 0, conf: Conf::High, label: None, pieces: vec![], fence_lines: HashSet::new() };
        let b = Segment { id: 1, kind: "theorem", no: "3.1".into(), start: 2, end: 2, conf: Conf::High, label: None, pieces: vec![], fence_lines: HashSet::new() };
        let r = ApplyResult { finals: vec![a, b], dropped: vec![], removed: HashSet::new() };
        assert!(validate(&lines_of("x\n\ny"), &[], &r).is_err());
    }

    // 6. 回指对账：环境头标 Theorem 3.1，正文回指却写 Definition 3.1 → 对账失败
    //（这类不一致多半来自 OCR 或作者笔误，校验如实报出，由回退机制决定是否放行）
    #[test]
    fn reference_mismatch_detected() {
        let md = "由 Definition 3.1 知成立。\n\nTheorem 3.1. 陈述\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        let res = apply_ops(&lines, &origs, &[]);
        assert!(validate(&lines, &origs, &res).is_err());
    }

    // 7. 覆盖缺口：调边界把原候选后半留在段外 → 失败（除非整段 remove）
    #[test]
    fn coverage_gap_detected() {
        // v0.10.72 语义更新：adjust-end 释放的尾部正文行**不再算覆盖缺口**
        //（materialize 原样保留为正文；用户实测 dubrovinnovikov1983 的正确批改曾被旧检查整体回退）。
        // 现在只要求「环境头行仍在」——本例头行保留 → 放行。
        let md = "Theorem 3.1. 陈述第一行\n陈述第二行\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        assert_eq!(origs.len(), 1);
        assert_eq!(origs[0].end, 1);
        let ops = vec![Op::AdjustEnd { id: origs[0].id, last_line: "Theorem 3.1. 陈述第一行".into(), evidence: String::new() }];
        let res = apply_ops(&lines, &origs, &ops);
        assert!(validate(&lines, &origs, &res).is_ok(), "释放尾行应放行");
        // 反例：把段挪走后连环境头行都不再覆盖 → 仍须报错（用人工段精确构造）
        let a = Segment { id: 0, kind: "theorem", no: "1".into(), start: 0, end: 0, conf: Conf::High, label: None, pieces: vec![], fence_lines: HashSet::new() };
        let b = Segment { id: 1, kind: "remark", no: String::new(), start: 3, end: 3, conf: Conf::Low, label: None, pieces: vec![], fence_lines: HashSet::new() };
        let r2 = ApplyResult { finals: vec![b], dropped: vec![], removed: HashSet::new() };
        assert!(validate(&lines, &[a], &r2).is_err(), "环境头行丢失必须报错");
    }

    // 8. 重打包往返：围栏输入（含跨页 cont + 标签）原样重现
    #[test]
    fn materialize_roundtrip() {
        let md = "::: {.theorem #thm:main}\nTheorem 2.1. 陈述\n:::\n<!-- page 2 of 3 -->\n::: {.theorem .cont}\n续\n:::\n\n尾段。\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        assert_eq!(origs.len(), 1, "{origs:?}");
        let out = materialize(&lines, &origs, &origs);
        assert_eq!(out, md, "\n--- got ---\n{out}");
    }

    // 9. 重打包去框：remove 后围栏消失、正文与分页注释保留
    #[test]
    fn materialize_remove_unwraps() {
        let md = "::: {.remark}\nRemark. 其实不是独立环境\n:::\n\n正文。\n\n<!-- page 2 of 3 -->\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        let out = materialize(&lines, &origs, &[]);
        assert!(!out.contains(":::"), "{out}");
        assert!(out.contains("其实不是独立环境"));
        assert!(out.contains("<!-- page 2 of 3 -->"));
    }

    // 10. 启发式段重打包：无围栏候选被裹上围栏
    #[test]
    fn materialize_wraps_heuristic_segment() {
        let md = "Theorem 3.1. 陈述\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        let out = materialize(&lines, &origs, &origs);
        assert!(out.starts_with("::: {.theorem}\nTheorem 3.1."), "{out}");
        assert!(out.trim_end().ends_with(":::"));
    }

    // 11. 贪心回退：制造编号冲突的尾部操作被丢掉，前面的好操作保留
    #[test]
    fn greedy_fallback_keeps_prefix() {
        let md = "Theorem 3.1. 陈述\n\nLemma 3.1. 引理\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        // op1 合法（lemma 3.1 → corollary 3.1）；op2 制造 theorem 3.1 重复 → 校验失败
        let ops = vec![
            Op::Reclassify { id: origs[1].id, kind: "corollary".into(), evidence: String::new() },
            Op::Reclassify { id: origs[1].id, kind: "theorem".into(), evidence: String::new() },
        ];
        let mut used = ops.len();
        let mut res = apply_ops(&lines, &origs, &ops);
        loop {
            match validate(&lines, &origs, &res) {
                Ok(()) => break,
                Err(_) if used > 0 => {
                    used -= 1;
                    res = apply_ops(&lines, &origs, &ops[..used]);
                }
                Err(_) => panic!("0-op baseline must validate"),
            }
        }
        assert_eq!(used, 1);
        assert_eq!(res.finals.iter().find(|s| s.no == "3.1" && s.kind != "theorem").unwrap().kind, "corollary");
    }

    /// v0.10.72 用户实测回归（dubrovinnovikov1983.md）：
    /// 1) adjust-end 收缩吞并边界、释放尾部正文行 → 旧全覆盖检查判「覆盖缺口」整体回退；
    /// 2) 原文两个 theorem 1（真定理 + "Theorem 1 is proved..."段）固有编号冲突，
    ///    只有模型的 reclassify→proof 能修，贪心回退却把它从尾部丢光。
    /// 新版：释放尾部放行 + reclassify 修编号 → 全部操作应生效。
    #[test]
    fn boundary_fix_ops_validate_and_survive() {
        // 人工构造三候选，复刻 dubrovinnovikov1983 的结构：
        //   id0 theorem 1 吞并正文（0-4）；id1 "Theorem 1 is proved..." 被错标 theorem 1；id2 theorem 2
        let md = "Theorem 1. 真定理陈述。\n中间被吞的正文。\n\nTheorem 1 is proved by direct verification.\n\nTheorem 2. 第二个定理。\n";
        let lines = lines_of(md);
        let seg = |id: usize, no: &str, kind: &'static str, start: usize, end: usize| Segment {
            id, kind, no: no.into(), start, end, conf: Conf::High, label: None,
            pieces: vec![(start, end)], fence_lines: HashSet::new(),
        };
        let origs = vec![seg(0, "1", "theorem", 0, 4), seg(1, "1", "theorem", 3, 3), seg(2, "2", "theorem", 5, 5)];
        let ops = vec![
            Op::AdjustEnd { id: 0, last_line: "Theorem 1. 真定理陈述。".into(), evidence: String::new() },
            Op::Reclassify { id: 1, kind: "proof".into(), evidence: String::new() },
        ];
        let mut used = ops.len();
        let mut res = apply_ops(&lines, &origs, &ops);
        loop {
            match validate(&lines, &origs, &res) {
                Ok(()) => break,
                Err(_) if used > 0 => {
                    used -= 1;
                    res = apply_ops(&lines, &origs, &ops[..used]);
                }
                Err(e) => panic!("0-op baseline must validate: {e}"),
            }
        }
        assert_eq!(used, 2, "边界收缩+改类两个操作都应生效");
        assert_eq!(res.finals.iter().find(|s| s.id == 1).unwrap().kind, "proof");
    }

    /// v0.10.72：remove 操作撤掉的候选不再要求覆盖（旧全覆盖检查让 remove 永远过不了校验）
    #[test]
    fn remove_ops_are_not_flagged_by_coverage() {
        let md = "Theorem 3.1. 陈述\n\nRemark. 其实不是独立环境\n";
        let lines = lines_of(md);
        let origs = extract_candidates(&lines);
        let remark = origs.iter().find(|s| s.kind == "remark").expect("remark 候选");
        let ops = vec![Op::Remove { id: remark.id, evidence: String::new() }];
        let res = apply_ops(&lines, &origs, &ops);
        assert!(res.dropped.is_empty(), "{:?}", res.dropped);
        validate(&lines, &origs, &res).expect("remove 后校验应通过");
    }

    // —— 端到端（mock OpenAI 服务器，模式抄 engine.rs） ——

    /// n = 预期请求数（v0.10.68 重试路径会连发两次）；每个请求都回同一 response_body，返回最后一个请求体
    fn mock_openai_server_n(response_body: &'static str, n: usize) -> (std::thread::JoinHandle<String>, u16) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut last_req = String::new();
            for _ in 0..n {
                let (mut stream, _) = listener.accept().unwrap();
                use std::io::Read;
                let mut buf = [0u8; 65536];
                let nr = stream.read(&mut buf).unwrap();
                last_req = String::from_utf8_lossy(&buf[..nr]).to_string();
                let body = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                );
                use std::io::Write;
                stream.write_all(body.as_bytes()).unwrap();
            }
            last_req
        });
        (handle, port)
    }

    fn mock_openai_server(response_body: &'static str) -> (std::thread::JoinHandle<String>, u16) {
        mock_openai_server_n(response_body, 1)
    }

    #[test]
    fn env_refine_end_to_end_reclassify() {
        let root = std::env::temp_dir().join(format!("envseg-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("p.md"),
            "Theorem 3.1. 陈述\n\n正文。\n\nRemark. 注记\n",
        )
        .unwrap();
        // 模型把 Theorem 3.1 判为 proposition（无编号冲突、无回指矛盾 → 应生效）
        let resp = "{\"choices\":[{\"message\":{\"content\":\"{\\\"ops\\\":[{\\\"op\\\":\\\"reclassify\\\",\\\"id\\\":0,\\\"kind\\\":\\\"proposition\\\",\\\"evidence\\\":\\\"陈述体是命题形态\\\"}]}\"}}]}";
        let (handle, port) = mock_openai_server(resp);
        let summary = env_refine_work(
            root.to_str().unwrap(),
            "p.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
        )
        .unwrap();
        handle.join().unwrap();
        assert!(summary.contains("1 改类"), "{summary}");
        let after = std::fs::read_to_string(root.join("p.md")).unwrap();
        assert!(after.contains("::: {.proposition}"), "{after}");
        assert!(after.contains("Theorem 3.1. 陈述"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn env_refine_garbage_json_keeps_original() {
        let root = std::env::temp_dir().join(format!("envseg-garbage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let orig = "Theorem 3.1. 陈述\n";
        std::fs::write(root.join("p.md"), orig).unwrap();
        let resp = "{\"choices\":[{\"message\":{\"content\":\"抱歉，我无法处理\"}}]}";
        let (handle, port) = mock_openai_server_n(resp, 2); // v0.10.68：解析失败会重试一次（两次都拿到垃圾才报错）
        let r = env_refine_work(
            root.to_str().unwrap(),
            "p.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
        );
        handle.join().unwrap();
        assert!(r.is_err(), "{r:?}");
        let after = std::fs::read_to_string(root.join("p.md")).unwrap();
        assert_eq!(after, orig);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn env_refine_prose_wrapped_json_extracted() {
        // v0.10.68：模型把 JSON 裹在解释文字里（首 { 前 / 末 } 后有散文）→ 截取后应正常解析
        let root = std::env::temp_dir().join(format!("envseg-prose-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("p.md"), "Theorem 3.1. 陈述\n\n正文。\n").unwrap();
        let resp = "{\"choices\":[{\"message\":{\"content\":\"好的，我的批改如下：{\\\"ops\\\":[{\\\"op\\\":\\\"reclassify\\\",\\\"id\\\":0,\\\"kind\\\":\\\"proposition\\\",\\\"evidence\\\":\\\"陈述\\\"}]}。以上。\"}}]}";
        let (handle, port) = mock_openai_server(resp);
        let summary = env_refine_work(
            root.to_str().unwrap(),
            "p.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
        )
        .unwrap();
        handle.join().unwrap();
        assert!(summary.contains("1 改类"), "{summary}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn env_refine_retry_rescues_bad_first_output() {
        // v0.10.68：首次输出非法 JSON → 自动重试，第二次输出合法 → 成功
        let root = std::env::temp_dir().join(format!("envseg-retry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("p.md"), "Theorem 3.1. 陈述\n\n正文。\n").unwrap();
        let bad = "{\"choices\":[{\"message\":{\"content\":\"这不是 JSON\"}}]}";
        let good = "{\"choices\":[{\"message\":{\"content\":\"{\\\"ops\\\":[{\\\"op\\\":\\\"reclassify\\\",\\\"id\\\":0,\\\"kind\\\":\\\"proposition\\\",\\\"evidence\\\":\\\"陈述\\\"}]}\"}}]}";
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for body in [bad, good] {
                let (mut stream, _) = listener.accept().unwrap();
                use std::io::Read;
                let mut buf = [0u8; 65536];
                let n = stream.read(&mut buf).unwrap();
                let _req = String::from_utf8_lossy(&buf[..n]).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                use std::io::Write;
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });
        let summary = env_refine_work(
            root.to_str().unwrap(),
            "p.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
        )
        .unwrap();
        handle.join().unwrap();
        assert!(summary.contains("1 改类"), "{summary}");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// v0.10.72：模型返回零操作不再提前返回——识别结果必须统一重裹 ::: 围栏（用户实测反馈：
    /// 上一轮提前返回导致跑完全程文档一个围栏都没有，「和以前没区别」）
    #[test]
    fn env_refine_empty_ops_still_wraps_fences() {
        let root = std::env::temp_dir().join(format!("envseg-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("p.md"), "Theorem 3.1. 陈述\n\n正文。\n").unwrap();
        let resp = "{\"choices\":[{\"message\":{\"content\":\"{\\\"ops\\\":[]}\"}}]}";
        let (handle, port) = mock_openai_server(resp);
        let summary = env_refine_work(
            root.to_str().unwrap(),
            "p.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
        )
        .unwrap();
        handle.join().unwrap();
        assert!(summary.contains("统一重裹"), "{summary}");
        let after = std::fs::read_to_string(root.join("p.md")).unwrap();
        assert!(after.contains("::: {.theorem}"), "{after}");
        let _ = std::fs::remove_dir_all(&root);
    }
}

// ---------- 阶段 0：公式编号归一化（v0.10.75，TS autoEquationRefs 的 Rust 移植） ----------
//
// 目标：公式编号以 Pandoc 标记落在源码里，不靠渲染模式临场解读——
//   1) 孤儿编号行（整行只有 (N)，跳空行后是 $$）→ 行删除，编号转给紧随的 display 公式，加 {#eq:auto-N}
//   2) $$ 块首内联编号（$$(6)\qquad…$$）→ 剥离并贴 {#eq:auto-N}
//   3) 整行编号行内公式 (N) $…$ / $(N)\quad…$（可带行尾 ::: 闭围栏）→ 提升为 display + 标签，::: 挪到下一行
//   4) 正文 (N) → (@eq:auto-N)（数学段内不动；紧跟区块词/数字后的 (N) 是引理/节/卷号引用，跳过）
// 无 regex 依赖：全部为行级手写解析（Cargo.toml 无 regex crate）。

/// (N) 编号：D{1,2}[.D{1,2}][小写字母]，如 (2)、(12)、(3a)、(2.1)、(12.3)。整串须恰好是 trimmed 行。
fn parse_orphan_number(t: &str) -> Option<String> {
    // (N) / (N.a 不适用) / (2.1) / (12.3) / (2.1a)：1-2 位数字 [+ "." 1-2 位数字] [+ 单小写字母]。
    // 年份 (2020) 天然排除（数字段上限 2 位后仍有剩余字符 → None）。
    let inner = t.strip_prefix('(')?.strip_suffix(')')?;
    let b = inner.as_bytes();
    let mut i = 0usize;
    let take_digits = |i: &mut usize| -> bool {
        let start = *i;
        while *i < b.len() && b[*i].is_ascii_digit() && *i - start < 2 {
            *i += 1;
        }
        *i > start
    };
    if !take_digits(&mut i) {
        return None;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        if !take_digits(&mut i) {
            return None; // "(2.)" 不是编号
        }
    }
    if i < b.len() && b[i].is_ascii_lowercase() {
        i += 1;
    }
    if i != b.len() {
        return None;
    }
    Some(inner.to_string())
}

/// 行尾标点（闭 $$ 之后、标签之前的可保留标点，与 TS 版同集）
fn trailing_punct(t: &str) -> Option<usize> {
    // 返回 t 末尾连续标点（≤2 个）的字节长度；只允许特定集合
    const PUNCT: [char; 16] = ['.', '，', ',', '．', ';', '；', ':', '：', '!', '！', '?', '？', '）', ')', '。', '、'];
    let mut count = 0;
    for c in t.chars().rev() {
        if count >= 2 {
            break;
        }
        if PUNCT.contains(&c) {
            count += 1;
        } else {
            break;
        }
    }
    if count == 0 {
        None
    } else {
        let byte_len: usize = t.chars().rev().take(count).map(|c| c.len_utf8()).sum();
        Some(byte_len)
    }
}

/// 整行编号行内公式：`(N) $...$` 或 `$(N)[\quad|\qquad]...$`，可带行尾 `:::`。返回 (N, tex, fence)。
fn parse_inline_eq_line(t: &str) -> Option<(String, String, String)> {
    // 形态 1：^\((N)(')?\)[ \t]*(\$[^$]+\$)[ \t]*(:::)?[ \t]*$（(N) 与 $ 间可无空格，v0.10.87）
    if let Some(rest) = t.strip_prefix('(') {
        if let Some(close) = rest.find(')') {
            let n_raw = &rest[..close];
            let (n, primed) = match n_raw.strip_suffix('\'') {
                Some(b) => (b, true),
                None => (n_raw, false),
            };
            if is_eq_no(n) {
                let n = if primed { format!("{n}'") } else { n.to_string() };
                let after = rest[close + 1..].trim();
                // after = "$...$" 或 "$...$ :::"
                let (core, fence) = split_trailing_fence(after);
                if core.len() >= 2 && core.starts_with('$') && core.ends_with('$') && !core[1..core.len() - 1].contains('$') {
                    return Some((n, core[1..core.len() - 1].to_string(), fence));
                }
            }
        }
    }
    // 形态 2：^\$\((N)((?:\^\{'\}|')?)\)[ \t]*(?:\\qquad|\\quad)?[ \t]*(内容)\$[ \t]*(:::)?[ \t]*$
    // v0.10.87：撇号两种排法都认——$(14')…$ 与 $14^{'})\quad…$（后者撇号在数学体里）
    if let Some(rest) = t.strip_prefix('$') {
        if let Some(rest) = rest.strip_prefix('(') {
            if let Some(close) = rest.find(')') {
                let n_raw = &rest[..close];
                let (n, primed) = match n_raw.strip_suffix("^{'}") {
                    Some(b) => (b, true),
                    None => match n_raw.strip_suffix('\'') {
                        Some(b) => (b, true),
                        None => (n_raw, false),
                    },
                };
                if is_eq_no(n) {
                    let n = if primed { format!("{n}'") } else { n.to_string() };
                    let mut after = rest[close + 1..].trim_start().to_string();
                    for q in ["\\qquad", "\\quad"] {
                        if let Some(stripped) = after.strip_prefix(q) {
                            after = stripped.trim_start().to_string();
                            break;
                        }
                    }
                    // after = "内容$" 或 "内容$ :::"
                    let (core, fence) = split_trailing_fence(&after);
                    if let Some(tex) = core.strip_suffix('$') {
                        if !tex.trim().is_empty() {
                            return Some((n, tex.to_string(), fence));
                        }
                    }
                }
            }
        }
    }
    // 形态 3：^\$(N)((?:\^\{'\}|')?)\)[ \t]*(?:\\qquad|\\quad)?[ \t]*(内容)\$[ \t]*(:::)?[ \t]*$
    // v0.10.87：OCR 丢开括号——`$14^{'})\quad…$`（Dubrovin–Novikov Theorem 2 实测）
    if let Some(rest) = t.strip_prefix('$') {
        if let Some(p) = rest.find(|c: char| !c.is_ascii_digit() && !c.is_ascii_lowercase()) {
            let digits = &rest[..p];
            let tail = &rest[p..];
            if is_eq_no(digits) {
                let primed_after: Option<(bool, &str)> = tail
                    .strip_prefix("^{'})")
                    .map(|a| (true, a))
                    .or_else(|| tail.strip_prefix("')").map(|a| (true, a)))
                    .or_else(|| tail.strip_prefix(')').map(|a| (false, a)));
                if let Some((primed, after_paren)) = primed_after {
                    let n = if primed { format!("{digits}'") } else { digits.to_string() };
                    let mut after = after_paren.trim_start().to_string();
                    for q in ["\\qquad", "\\quad"] {
                        if let Some(stripped) = after.strip_prefix(q) {
                            after = stripped.trim_start().to_string();
                            break;
                        }
                    }
                    let (core, fence) = split_trailing_fence(&after);
                    if let Some(tex) = core.strip_suffix('$') {
                        if !tex.trim().is_empty() {
                            return Some((n, tex.to_string(), fence));
                        }
                    }
                }
            }
        }
    }
    None
}

/// (N) 的 N 是否合法：1-2 位数字 + 可选单小写字母
fn is_eq_no(n: &str) -> bool {
    // D / DD / D a / DD a / D.D / D.DD / D.D a / DD.DD a——与 parse_orphan_number 同口径。
    // (2020) 排除：无小数点且数字段超过 2 位后仍有剩余。
    let b = n.as_bytes();
    let mut i = 0usize;
    let take_digits = |i: &mut usize| -> bool {
        let start = *i;
        while *i < b.len() && b[*i].is_ascii_digit() && *i - start < 2 {
            *i += 1;
        }
        *i > start
    };
    if !take_digits(&mut i) {
        return false;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        if !take_digits(&mut i) {
            return false;
        }
    }
    if i < b.len() && b[i].is_ascii_lowercase() {
        i += 1;
    }
    i == b.len()
}

/// 拆出行尾 `:::` 闭围栏（前导内容, fence）
fn split_trailing_fence(s: &str) -> (&str, String) {
    let t = s.trim_end();
    if let Some(core) = t.strip_suffix(":::") {
        (core.trim_end(), ":::".to_string())
    } else {
        (t, String::new())
    }
}

/// 从 "{#eq:XXX}" 形态里取标签 key（XXX = [A-Za-z0-9_-]+）
fn eq_label_of(s: &str) -> Option<String> {
    let inner = s.strip_prefix("{#eq:")?.strip_suffix('}')?;
    // 字符集须含 '.'：小节编号标签 {#eq:auto-2.1} 自带小数点；v0.10.87 含 '\''：撇号编号 auto-14'
    if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '\'') {
        Some(inner.to_string())
    } else {
        None
    }
}

/// 已有标签登记编号：auto-N 形态额外登记数字尾 N（正文 (N) 才得以转换——比 TS 版补的缺口）
/// v0.10.87：撇号编号 auto-N' 登记 (N') 与 (N) 两种形态
fn register_existing_label(eq_nums: &mut Vec<String>, key: &str) {
    eq_nums.push(key.to_string());
    if let Some(suffix) = key.strip_prefix("auto-") {
        match suffix.strip_suffix('\'') {
            Some(base) if is_eq_no(base) => {
                eq_nums.push(suffix.to_string());
                eq_nums.push(base.to_string());
            }
            _ if is_eq_no(suffix) => eq_nums.push(suffix.to_string()),
            _ => {}
        }
    }
}

/// 行内（任意位置）出现的第一个 {#eq:…} 标签 key
fn eq_label_on_line(t: &str) -> Option<String> {
    let pos = t.find("{#eq:")?;
    let rest = &t[pos..];
    let end = rest.find('}')?;
    eq_label_of(&rest[..=end])
}

/// 单行块判定：trim 后形如 $$…$$，闭符后可带已有 {#eq:…} 标签（幂等重入的关键）与 ≤2 个行尾标点。
/// 返回 (闭 $$ 的字节索引, 已有标签 key, 行尾标点字节长度)。close_idx≥2 才认（$$…$$ 之间必须有体）。
fn single_line_block_full(t: &str) -> Option<(usize, Option<String>, usize)> {
    if t.len() < 4 || !t.starts_with("$$") {
        return None;
    }
    let last = t.rfind("$$")?;
    if last < 2 {
        return None;
    }
    let tail = &t[last + 2..];
    // tail = [ws] [{#eq:…}] [ws] [punct≤2]——已有标签只认紧跟闭符的形态（其余内容不算单行块）
    let mut rest = tail.trim_start();
    let existing = if rest.starts_with("{#eq:") {
        match rest.find('}').and_then(|end| eq_label_of(&rest[..=end])) {
            Some(l) => {
                rest = rest[rest.find('}').unwrap() + 1..].trim_start();
                Some(l)
            }
            None => None,
        }
    } else {
        None
    };
    let punct_len = trailing_punct(rest).unwrap_or(0);
    if rest[..rest.len() - punct_len].trim().is_empty() {
        Some((last, existing, punct_len))
    } else {
        None
    }
}

/// 区段词守卫：这些词结尾的 (N) 是 引理/节 引用，不转公式引用
// v0.11.21：Question/问题 等引导词同样建围栏，(N) 守卫词同步扩展
const BLOCK_WORDS: [&str; 43] = [
    "Lemma", "Theorem", "Remark", "Corollary", "Proposition", "Definition", "Assumption", "Example",
    "Question", "Exercise", "Property", "Claim", "Notation",
    "Section", "Sec.", "Eq.", "式", "方程", "定理", "引理", "注记", "推论", "定义", "命题", "假设", "例", "节",
    "问题", "习题", "性质", "断言", "记号",
    "lemma", "theorem", "remark", "corollary", "proposition", "definition",
    "question", "exercise", "property", "claim", "notation",
];

/// 在 math 区段外执行替换（与 TS outsideMath 同口径：
/// math 段 = `\$\$[\s\S]*?\$\$`（非贪婪优先）或 `$[^$\n]*$`，段间与尾部文本才过 f）
fn replace_outside_math<F: FnMut(&str) -> String>(text: &str, mut f: F) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            if bytes.get(i + 1) == Some(&b'$') {
                // $$…$$ 非贪婪
                if let Some(rel) = text[i + 2..].find("$$") {
                    let end = i + 2 + rel;
                    out.push_str(&f(&text[last..i]));
                    out.push_str(&text[i..end + 2]);
                    last = end + 2;
                    i = last;
                    continue;
                }
            } else {
                // $…$（内部不许 $ 和换行）
                let j = i + 1;
                let close = loop {
                    match text[j..].find(['$', '\n']) {
                        Some(rel) => {
                            let p = j + rel;
                            if bytes[p] == b'$' {
                                break Some(p);
                            }
                            break None; // 换行先于闭符 → 非行内数学
                        }
                        None => break None,
                    }
                };
                if let Some(p) = close {
                    out.push_str(&f(&text[last..i]));
                    out.push_str(&text[i..p + 1]);
                    last = p + 1;
                    i = last;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&f(&text[last..]));
    out
}

/// v0.10.85：多行 $$ 块第二行的块首编号剥离（(16)\qquad…、编号独占一行）。
/// 闭括号必须显式匹配（可选撇号在闭括号之前），否则 "(16" 只剥一半留下 ")…"。
/// 返回 (编号, 剩余内容, 是否撇号形态)：撇号形态 (15') 剩余内容恒为空串——
/// 调用方整行吞掉、不贴标签（auto-N 字符集只容数字+单字母，且避免与 (15) 撞号）。
fn strip_block_leading_no(t: &str) -> Option<(String, String)> {
    // v0.10.92：array 单元格编号——`\begin{array}{ll}(23)&…`（Dubrovin–Novikov 1984 的
    // (3)/(23) 实测漏网）。编号是首行首列单元格：剥掉 (N) 保留 &（维持列对齐），
    // \begin{array} 前缀原样留在剩余内容里。
    if let Some(ba) = t.strip_prefix("\\begin{array}") {
        let close = ba.find('}')?;
        let spec_end = "\\begin{array}".len() + close + 1;
        let after = &t[spec_end..];
        let stripped = after.strip_prefix('(')?;
        let close = stripped.find(')')?;
        let inner = &stripped[..close];
        let (n, primed) = match inner.strip_suffix('\'') {
            Some(base) => (base, true),
            None => (inner, false),
        };
        if !is_eq_no(n) {
            return None;
        }
        let mut rest = stripped[close + 1..].to_string();
        // 单元格编号后必跟 &（编号独占首列）；吃掉 & 由调用方剩余内容保留列结构
        if let Some(r) = rest.strip_prefix('&') {
            rest = format!("{}&{}", &t[..spec_end], r);
        } else {
            rest = format!("{}{}", &t[..spec_end], rest.trim_start());
        }
        let n = if primed { format!("{n}'") } else { n.to_string() };
        return Some((n, rest));
    }
    let stripped = t.strip_prefix('(')?;
    let close = stripped.find(')')?;
    let inner = &stripped[..close];
    // v0.10.87：撇号并入编号（auto-N'），与 TS 版同口径；(14')/14') 都要可引用
    let (n, primed) = match inner.strip_suffix('\'') {
        Some(base) => (base, true),
        None => (inner, false),
    };
    if !is_eq_no(n) {
        return None;
    }
    let mut rest = stripped[close + 1..].trim_start().to_string();
    loop {
        if let Some(r) = rest.strip_prefix("\\qquad") {
            rest = r.trim_start().to_string();
        } else if let Some(r) = rest.strip_prefix("\\quad") {
            rest = r.trim_start().to_string();
        } else {
            break;
        }
    }
    let n = if primed { format!("{n}'") } else { n.to_string() };
    Some((n, rest))
}

/// v0.10.93：在 s[pos..] 开头解析印刷编号 (N)（1-2 位数字 + 可选单字母 + 可选撇号）。
/// 返回 (编号, 消费字节数)。
fn parse_paren_no_at(s: &str, pos: usize) -> Option<(String, usize)> {
    let b = s.as_bytes();
    if pos >= b.len() || b[pos] != b'(' {
        return None;
    }
    let mut i = pos + 1;
    let d0 = i;
    while i < b.len() && b[i].is_ascii_digit() && i - d0 < 2 {
        i += 1;
    }
    if i == d0 {
        return None;
    }
    if i < b.len() && b[i].is_ascii_lowercase() {
        i += 1;
    }
    if i < b.len() && b[i] == b'\'' {
        i += 1;
    }
    if i >= b.len() || b[i] != b')' {
        return None;
    }
    Some((s[pos + 1..i].to_string(), i + 1 - pos))
}

/// v0.10.93：块内行尾/行内编号形态剥离（Ferapontov 1991 实测，30/33 个编号靠这些形态）：
///  A) 行尾 pad + (N)：`\qquad\qquad…(28)` / `\hskip 50mm(29)`（可带尾标点 "(21)."、`\end{...}(14)\\`）
///  B) 行尾 `\quad\text{(33)}`
///  C) 行内 `\end{array|aligned|gathered|align|eqnarray|equation}(N)`
/// 返回（新行, 编号）。三种形态与 TS 版 stripTrailing 同口径。
fn strip_trailing_eq_no(t: &str) -> (String, Option<String>) {
    let s = t.trim_end();
    // ---- 形态 A：找行尾候选 (N)，其后只允许 [.。．] + \[,;!]? + 空白
    let mut cand: Option<(usize, String, usize)> = None; // ('(' 位置, 编号, '('到行尾长度)
    for pos in (0..s.len()).rev().filter(|&p| s.as_bytes()[p] == b'(') {
        if let Some((n, consumed)) = parse_paren_no_at(s, pos) {
            let rest = &s[pos + consumed..];
            let ok = {
                let mut r = rest.trim_start_matches([' ', '\t']);
                if let Some(x) = r.strip_prefix(['.', '。', '．']) {
                    r = x.trim_start_matches([' ', '\t']);
                }
                if let Some(x) = r.strip_prefix('\\') {
                    let x = x.trim_start_matches([',', ';', '!']);
                    r = x.trim_start_matches([' ', '\t']);
                }
                r.is_empty()
            };
            if ok {
                cand = Some((pos, n, s.len() - pos));
                break; // 从右往左第一个命中即最靠行尾的编号
            }
        }
    }
    if let Some((pos, n, _tail_len)) = cand {
        // pad 校验：'(' 之前（跳过空格）必须是 \qquad/\quad 组（≥1）或 \hskip 规格
        let before = s[..pos].trim_end_matches([' ', '\t']);
        // \qquad/\quad 组
        let mut p = before.len();
        let mut quads = 0usize;
        loop {
            if p >= 6 && s[..p].ends_with("\\qquad") {
                // 防 \qquad 的尾 quad 被重复计：\qquad 以 d 结尾，不与 \quad 冲突
                p -= 6;
                quads += 1;
                let q = s[..p].trim_end_matches([' ', '\t']);
                p = q.len();
            } else if p >= 5 && s[..p].ends_with("\\quad") {
                p -= 5;
                quads += 1;
                let q = s[..p].trim_end_matches([' ', '\t']);
                p = q.len();
            } else {
                break;
            }
        }
        if quads > 0 {
            return (s[..p].to_string(), Some(n));
        }
        // \hskip 规格：\hskip <空格> [-]digits[.digits] <空格> 单位字母*
        if let Some(hs) = before.rfind("\\hskip") {
            let spec = &before[hs + "\\hskip".len()..];
            let sp = spec.trim_start_matches([' ', '\t']);
            let num_end = sp
                .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
                .unwrap_or(sp.len());
            if num_end > 0 {
                let after_num = sp[num_end..].trim_start_matches([' ', '\t']);
                let unit_len = after_num
                    .find(|c: char| !c.is_ascii_lowercase())
                    .unwrap_or(after_num.len());
                let after_unit = &after_num[unit_len..];
                if after_unit.trim_start_matches([' ', '\t']).is_empty()
                    && sp[..num_end].chars().any(|c| c.is_ascii_digit())
                {
                    return (s[..hs].to_string(), Some(n));
                }
            }
        }
    }
    // ---- 形态 B：`\quad+\text{(N)}` 行尾
    if let Some(stripped) = s.strip_suffix('}') {
        if let Some(text_pos) = stripped.rfind("\\text{") {
            if let Some((n, consumed)) = parse_paren_no_at(stripped, text_pos + 6) {
                if text_pos + 6 + consumed == stripped.len() {
                    let before = stripped[..text_pos].trim_end_matches([' ', '\t']);
                    let mut p = before.len();
                    let mut quads = 0usize;
                    loop {
                        if p >= 6 && s[..p].ends_with("\\qquad") {
                            p -= 6;
                            quads += 1;
                            p = s[..p].trim_end_matches([' ', '\t']).len();
                        } else if p >= 5 && s[..p].ends_with("\\quad") {
                            p -= 5;
                            quads += 1;
                            p = s[..p].trim_end_matches([' ', '\t']).len();
                        } else {
                            break;
                        }
                    }
                    if quads > 0 {
                        return (s[..p].to_string(), Some(n));
                    }
                }
            }
        }
    }
    // ---- 形态 C：行内 `\end{env}(N)`
    if let Some(pos) = s.find("\\end{") {
        if let Some(rel) = s[pos..].find('}') {
            let env_name = &s[pos + 5..pos + rel];
            if matches!(env_name, "array" | "aligned" | "gathered" | "align" | "eqnarray" | "equation") {
                let env_end = pos + rel + 1;
                if let Some((n, consumed)) = parse_paren_no_at(s, env_end) {
                    let mut out = String::with_capacity(s.len());
                    out.push_str(&s[..env_end]);
                    out.push_str(&s[env_end + consumed..]);
                    return (out, Some(n));
                }
            }
        }
    }
    (t.to_string(), None)
}

/// 公式编号归一化主函数。返回 (新文本, 改写处数)。
/// (15') 撇号孤儿行：数字段 + 可选单字母 + 撇号 → 入 pending 贴 auto-N' 标签。
/// v0.10.87 起与 TS orphanPrime 同口径——可引用即贴（字符集已扩入撇号）。
fn parse_primed_orphan(t: &str) -> Option<String> {
    let inner = t.strip_prefix('(')?.strip_suffix(')')?;
    let base = inner.strip_suffix('\'')?;
    if is_eq_no(base) {
        Some(format!("{base}'"))
    } else {
        None
    }
}

pub(crate) fn normalize_equation_numbers(text: &str) -> (String, usize) {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut eq_nums: Vec<String> = vec![];
    let mut pending: Vec<String> = vec![]; // 孤儿编号，等待紧随的 $$ 块
    let mut label_after_close: Option<String> = None;
    let mut second_line_probe = false; // v0.10.85：多行开块后探测第二行的块首编号
    let mut in_math = false;
    let mut struct_changes = 0usize;

    for ln in &lines {
        let t = ln.trim();
        if !in_math {
            // 孤儿编号行（含撇号 (15')）
            if let Some(n) = parse_primed_orphan(t) {
                // v0.10.87：撇号编号入 pending 贴 auto-N' 标签（字符集已扩入撇号）
                pending.push(n);
                struct_changes += 1;
                continue;
            }
            if let Some(n) = parse_orphan_number(t) {
                pending.push(n);
                struct_changes += 1;
                continue;
            }
            if t.starts_with("$$") {
                // v0.10.91：display 块开口与上文之间补空行——紧跟正文的 $$ 在 marked 里
                // 降级为段落内字面文本（红色 $$ 不渲染；与 TS 版/内联提升同口径）
                if out.last().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                    out.push(String::new());
                }
                // 块首内联编号剥离：$$ (6) rest…（TS 版 ^\$\$ 锚定行首，只认从第 0 列开始的 $$）。
                // 同行已带 {#eq:…} 标签（上次归一化的产物）时不剥不贴，只登记编号——幂等重入。
                let mut label: Option<String> = None;
                let mut rest_str = ln.to_string();
                if let Some(after_open) = ln.strip_prefix("$$") {
                    if let Some(stripped) = after_open.trim_start().strip_prefix('(') {
                        if let Some(close) = stripped.find(')') {
                            let n = &stripped[..close];
                            if is_eq_no(n) && eq_label_on_line(after_open).is_none() {
                                let tail = stripped[close + 1..].trim_start();
                                label = Some(n.to_string());
                                eq_nums.push(n.to_string());
                                rest_str = format!("$${tail}");
                                struct_changes += 1;
                            }
                        }
                    }
                }
                // v0.10.92：开块同行紧跟 array 单元格编号——`$$\begin{array}{ll}(23)&…`
                if label.is_none() && !rest_str.contains("{#eq:") {
                    if let Some(pos) = rest_str.find("\\begin{array}") {
                        let after = &rest_str[pos..];
                        // 注意跳过 \begin{array} 自身的 }——列说明 } 在其后
                        if let Some(close) = after["\\begin{array}".len()..].find('}') {
                            let spec_end = pos + "\\begin{array}".len() + close + 1;
                            let after_spec = &rest_str[spec_end..];
                            if let Some(stripped) = after_spec.strip_prefix('(') {
                                if let Some(close) = stripped.find(')') {
                                    let n = &stripped[..close];
                                    if is_eq_no(n) {
                                        label = Some(n.to_string());
                                        eq_nums.push(n.to_string());
                                        let tail = &stripped[close + 1..];
                                        let tail = tail.strip_prefix('&').unwrap_or(tail);
                                        rest_str = format!(
                                            "{}{}&{}",
                                            &rest_str[..pos],
                                            &rest_str[pos..spec_end],
                                            tail
                                        );
                                        struct_changes += 1;
                                    }
                                }
                            }
                        }
                    }
                }
                if !pending.is_empty() {
                    // 孤儿编号转给本块；块已有标签（existing）时孤儿编号仍登记但不贴
                    eq_nums.extend(pending.iter().cloned());
                    if label.is_none() && eq_label_on_line(rest_str.trim()).is_none() {
                        label = pending.last().cloned();
                    }
                    pending.clear();
                }
                // 单行块（含已带标签形态）
                if let Some((close_idx, existing, punct_len)) = single_line_block_full(rest_str.trim()) {
                    let trimmed = rest_str.trim();
                    if let Some(ex) = existing {
                        // 幂等：原样保留（登记编号让正文引用照常转换）
                        register_existing_label(&mut eq_nums, &ex);
                        out.push(ln.to_string());
                    } else if let Some(lb) = label {
                        // 标签插在闭 $$ 之后、行尾标点之前
                        let core = &trimmed[..close_idx + 2];
                        let punct = &trimmed[close_idx + 2..close_idx + 2 + punct_len];
                        out.push(format!("{core} {{#eq:auto-{lb}}}{punct}"));
                        struct_changes += 1;
                    } else {
                        out.push(ln.to_string());
                    }
                    continue;
                }
                // 多行开块：开块行已带 {#eq:…}（反常但容忍）→ 登记
                if let Some(ex) = eq_label_on_line(rest_str.trim()) {
                    register_existing_label(&mut eq_nums, &ex);
                }
                out.push(rest_str.clone());
                // v0.10.85：开块行没带编号/标签时，探测下一行是否块首编号独占一行
                second_line_probe = label.is_none() && eq_label_on_line(rest_str.trim()).is_none();
                if label.is_some() {
                    label_after_close = label;
                    struct_changes += 1;
                }
                in_math = true;
                continue;
            }
            // 整行编号行内公式
            if let Some((n, tex, fence)) = parse_inline_eq_line(t) {
                eq_nums.extend(pending.iter().cloned());
                eq_nums.push(n.clone());
                let eff = pending.last().cloned().unwrap_or(n);
                pending.clear();
                // v0.10.91：提升出的 display 块与上文之间补空行——原位替换时上一行常是
                // 正文（"…of the form"），紧跟正文的 $$ 在 marked 里降级为段落内字面
                // 文本（红色 $$ 不渲染，Dubrovin–Novikov 1984 实测）。多行形态与引擎原生
                // display 块一致。
                if out.last().map(|s| !s.trim().is_empty()).unwrap_or(false) {
                    out.push(String::new());
                }
                out.push(format!("$$\n{tex}\n$$ {{#eq:auto-{eff}}}"));
                struct_changes += 1;
                if !fence.is_empty() {
                    out.push(fence);
                }
                continue;
            }
            if !pending.is_empty() && !t.is_empty() {
                for n in &pending {
                    out.push(format!("({n})"));
                }
                pending.clear();
            }
            out.push(ln.to_string());
            continue;
        }
        // inMath：先消耗第二行块首编号探测，再常规推入；闭块行 = trim 后以 $$ 开头
        //（闭符在行首，如 `$$ {#eq:auto-1}`）或以 $$ 结尾
        let mut cur: String = ln.to_string();
        if second_line_probe && !t.is_empty() {
            second_line_probe = false;
            if let Some((n, rest)) = strip_block_leading_no(t) {
                eq_nums.push(n.clone());
                // v0.10.87：撇号编号照贴标签（auto-N'，字符集已扩入撇号）
                if label_after_close.is_none() {
                    label_after_close = Some(n);
                }
                struct_changes += 1;
                if rest.is_empty() {
                    continue; // 纯编号行：整行吞掉
                }
                let ws_len = ln.len() - ln.trim_start().len();
                cur = format!("{}{}", &ln[..ws_len], rest);
            }
        } else {
            second_line_probe = false;
        }
        // v0.10.93：块内行尾/行内编号形态（Ferapontov 1991 实测 30/33 个编号 stripTrailing 同口径）——
        // \qquad…(N) 行尾 / \hskip 规格行尾 / \quad\text{(N)} / \end{array}(N)：
        // 剥编号登记，待贴标签在闭块行挂上。
        if label_after_close.is_none() {
            let (new_cur, tn) = strip_trailing_eq_no(&cur);
            if let Some(tn) = tn {
                eq_nums.push(tn.clone());
                label_after_close = Some(tn);
                struct_changes += 1;
                cur = new_cur;
            }
        }
        out.push(cur.clone());
        let ct = cur.trim();
        let closes = ct.starts_with("$$") || ct.ends_with("$$");
        if closes {
            in_math = false;
            if let Some(ex) = eq_label_on_line(ct) {
                // 闭行已带标签（幂等重入）：登记编号，丢弃待贴标签
                register_existing_label(&mut eq_nums, &ex);
                label_after_close = None;
            } else if let Some(lb) = label_after_close.take() {
                // 待贴标签插在闭 $$ 之后（闭符在行首或行尾，行尾追加即可）
                let last = out.len() - 1;
                out[last] = format!("{} {{#eq:auto-{lb}}}", cur);
                struct_changes += 1;
            }
        }
    }
    for n in &pending {
        out.push(format!("({n})"));
    }

    let mut text = out.join("\n");
    let mut changes = struct_changes;
    if eq_nums.is_empty() {
        return (text, changes);
    }
    // 正文 (N) → (@eq:auto-N)
    let uniq: Vec<String> = {
        let mut seen = std::collections::HashSet::new();
        eq_nums.into_iter().filter(|n| seen.insert(n.clone())).collect()
    };
    for n in &uniq {
        let needle = format!("({n})");
        let replacement = format!("(@eq:auto-{n})");
        let block_words = BLOCK_WORDS;
        let body_replacements = std::cell::Cell::new(0usize);
        text = replace_outside_math(&text, |seg| {
            let mut res = String::with_capacity(seg.len());
            let mut rest = seg;
            while let Some(pos) = rest.find(&needle) {
                let before = &rest[..pos];
                // 与 TS 版同口径：ctx 容忍尾部空白（/[0-9]\s*$/ 与 (…)\s*$）
                let ctx24: String = before.chars().rev().take(24).collect::<Vec<_>>().into_iter().rev().collect();
                let ctxt = ctx24.trim_end();
                let skip = block_words.iter().any(|w| ctxt.ends_with(w))
                    || ctxt.chars().last().map(|c| c.is_ascii_digit()).unwrap_or(false)
                    // (@eq:auto-N) 里的 "(auto-N)" 是引用本体，严禁再转（幂等）
                    || ctxt.ends_with("eq:auto-")
                    || before.chars().last().map(|c| c == '@').unwrap_or(false);
                res.push_str(before);
                if skip {
                    res.push_str(&needle);
                } else {
                    res.push_str(&replacement);
                    body_replacements.set(body_replacements.get() + 1);
                }
                rest = &rest[pos + needle.len()..];
            }
            res.push_str(rest);
            res
        });
        changes += body_replacements.get();
    }
    (text, changes)
}

// ---------- 阶段 0 归一化测试 ----------

#[cfg(test)]
mod eqnorm_tests {
    use super::*;

    #[test]
    fn orphan_number_goes_to_following_block() {
        // 孤儿 (2) 行 + 紧随 display 公式 → 标签贴到公式尾；正文引用同步转换
        let src = "前文\n\n(2)\n\n$$\nx^2+y^2=z^2\n$$\n\n由 (2) 可知结论成立。\n";
        let (out, changes) = normalize_equation_numbers(src);
        assert!(out.contains("$${#eq:auto-2}\n") || out.contains("$$ {#eq:auto-2}"), "{out}");
        assert!(!out.contains("\n(2)\n"), "{out}");
        assert!(out.contains("(@eq:auto-2)"), "{out}");
        assert!(changes >= 2, "{changes}");
    }

    #[test]
    fn block_leading_inline_number_stripped() {
        // TS  parity：$$ 块首剥离只去 (N) 与其后空白，\qquad 留在公式体内
        let src = "$$(6)\\qquad a+b=c$$\n\n由 (6) 得证。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("$$\\qquad a+b=c$$ {#eq:auto-6}"), "{out}");
        assert!(out.contains("(@eq:auto-6)"), "{out}");
    }

    #[test]
    fn multiline_block_label_after_close() {
        let src = "$$(3)\n\\int_0^1 f = 0\n$$\n\n根据 (3)。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("$$\n\\int_0^1 f = 0\n$$ {#eq:auto-3}"), "{out}");
    }

    #[test]
    fn inline_numbered_promoted_to_display() {
        // (7) $x+y$ 整行 → 提升为 display + 标签（v0.10.91：多行形态，与引擎原生 display 块一致）
        let src = "(7) $x+y=z$\n\n见 (7)。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("$$\nx+y=z\n$$ {#eq:auto-7}"), "{out}");
        assert!(out.contains("见 (@eq:auto-7)"), "{out}");
    }

    #[test]
    fn inline_promoted_fence_moves_to_next_line() {
        // 行尾 ::: 闭围栏挪到标签之后的新行
        let src = "::: {.proof}\n(4) $a=b$ :::\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("$$\na=b\n$$ {#eq:auto-4}\n:::"), "{out}");
    }

    #[test]
    fn block_word_reference_not_converted() {
        // Lemma 2 后的 (2) 是引理引用，不转公式引用
        let src = "$$\nx=1\n$$ {#eq:auto-2}\n\n由 Lemma 2 (2) 可知。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("Lemma 2 (2)"), "{out}");
    }

    #[test]
    fn journal_volume_not_converted() {
        let src = "$$\nx=1\n$$ {#eq:auto-1}\n\n见期刊 152(1) 期。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("152(1)"), "{out}");
        // 但单独的 (1) 引用仍应转换（行首非数字上下文）
        let src2 = "$$\nx=1\n$$ {#eq:auto-1}\n\n如 (1) 所示。\n";
        let (out2, _c2) = normalize_equation_numbers(src2);
        assert!(out2.contains("如 (@eq:auto-1) 所示"), "{out2}");
    }

    #[test]
    fn math_segments_untouched() {
        // 数学段内的 (5) 不转
        let src = "$$\nf(5)=0 \\text{ 见 (5) }\n$$ {#eq:auto-5}\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("\\text{ 见 (5) }"), "{out}");
    }

    #[test]
    fn orphan_flushed_when_no_formula_follows() {
        // 孤儿编号后面不是公式 → 原样还原
        let src = "(9)\n\n普通段落，没有公式。\n";
        let (out, changes) = normalize_equation_numbers(src);
        assert!(out.contains("(9)"), "{out}");
        assert!(changes < 2, "{changes}");
    }

    #[test]
    fn dollar_count_changes_only_via_promotion() {
        // 提升 (N) $…$ → $$…$$ 是预期内（护栏基线随归一化文本走）
        let src = "(7) $x+y=z$\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.matches("$$").count() == 2, "{out}");
    }

    #[test]
    fn idempotent_on_own_output_single_line() {
        // 上一轮产物：单行块 + 同行标签。重跑必须原样通过、不吞后续正文、不重复贴标签
        let src = "$$a+b=c$$ {#eq:auto-6}\n\n由 (@eq:auto-6) 得证。\n";
        let (out, c) = normalize_equation_numbers(src);
        assert_eq!(out, src, "{out}");
        assert_eq!(c, 0, "{c}");
    }

    #[test]
    fn idempotent_on_own_output_closer_with_label() {
        // 多行块闭行带标签 + 正文引用：重跑不再改写
        let src = "$$\nx=1\n$$ {#eq:auto-1}\n\n如 (@eq:auto-1) 所示。\n";
        let (out, c) = normalize_equation_numbers(src);
        assert_eq!(out, src, "{out}");
        assert_eq!(c, 0, "{c}");
    }

    #[test]
    fn closer_with_label_registers_number() {
        // 手写的 `$$ {#eq:auto-1}` 闭行：登记编号，正文 (1) 照常转换
        let src = "$$\nx=1\n$$ {#eq:auto-1}\n\n如 (1) 所示。\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("如 (@eq:auto-1) 所示"), "{out}");
    }

    #[test]
    fn orphan_before_close_labeled_block() {
        // 孤儿编号 + 闭行已带标签的块：孤儿登记但不重复贴标签
        let src = "(3)\n\n$$\nx=1\n$$ {#eq:auto-3}\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(!out.contains("(3)"), "{out}");
        assert_eq!(out.matches("{#eq:auto-3}").count(), 1, "{out}");
    }
    #[test]
    fn repro_1984_block1_qquad() {
        // v0.10.92 回归：多行块第二行 (N)\qquad\qquad\qquad 剥壳贴标签（Dubrovin–Novikov 1984 的 (1)）
        let md = "text\n\n$$\n(1)\\qquad\\qquad\\qquad u_{t}^{i}=v_{j}^{i\\alpha}(u)u_{\\alpha}^{j}\n$$\n\nmore (1) text";
        let (out, _n) = normalize_equation_numbers(md);
        assert!(out.contains("{#eq:auto-1}"), "{}", out);
        assert!(out.contains("(@eq:auto-1)"), "{}", out);
    }

    #[test]
    fn array_cell_no_second_line_labeled() {
        // v0.10.92：array 单元格编号——`\begin{array}{ll}(23)&…` 作块第二行时
        // 剥编号贴标签，保留 & 维持列对齐（Dubrovin–Novikov 1984 的 (23) 实测漏网）
        let src = "$$\n\\begin{array}{ll}(23)&\\{u^{i}(x),u^{j}(x)\\}=g^{ij}\\end{array}\n$$\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("{#eq:auto-23}"), "{out}");
        assert!(out.contains("\\begin{array}{ll}&\\{u^{i}"), "{out}");
        assert!(!out.contains("(23)&"), "{out}");
    }

    #[test]
    fn array_cell_no_opener_same_line_labeled() {
        // v0.10.92：开块同行紧跟 array 单元格编号——`$$\\begin{array}{ll}(3)&…`
        let src = "$$\\begin{array}{lllll}(3)&H=\\int h(u)\\,d^{n}x,\\end{array}\n$$\n";
        let (out, _c) = normalize_equation_numbers(src);
        assert!(out.contains("{#eq:auto-3}"), "{out}");
        assert!(out.contains("\\begin{array}{lllll}&H="), "{out}");
        assert!(!out.contains("(3)&"), "{out}");
    }
}
