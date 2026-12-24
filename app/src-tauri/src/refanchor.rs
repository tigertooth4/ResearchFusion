//! v0.13.0 PaperRead 借鉴 Phase 0：统一证据锚点 EvidenceRef。
//!
//! 所有「引用一处原文」的地方（note 气泡、AI 回答 [S#]、Proof Audit 结论、
//! 对照矩阵单元格）共享本模块的 EvidenceRef 与重定位算法：
//! 1. 先按 block_id（thm:2.1 / sec:3.2 / page:10 …）精确匹配；
//! 2. 编号失效后按 quote + prefix/suffix 模糊重定位（Relocated）；
//! 3. 仍无法唯一定位时返回 Drifted，调用方保留数据并显示「位置已变动」。
//!
//! 本模块只做纯函数；来源 rel、quote、prefix/suffix 等由调用方提供，不读盘。

use serde::{Deserialize, Serialize};

fn default_v() -> u8 {
    1
}

/// 统一证据锚点（L1 便携元数据：内嵌 Markdown / frontmatter sidecar）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct EvidenceRef {
    #[serde(default = "default_v")]
    pub v: u8,
    #[serde(default)]
    pub source_rel: String,
    #[serde(default)]
    pub block_id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub quote: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub text_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox: Option<Vec<f64>>,
}

/// 解析结果状态（serde camelCase 供 TS / Swift 消费）。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RefStatus {
    Found,
    Relocated,
    Drifted,
}

/// resolve_evidence 的结果：命中行号 + 刷新后的证据（重定位成功时建议回写）。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RefResolution {
    pub status: RefStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refreshed: Option<EvidenceRef>,
}

/// FNV-1a 64-bit（与既有 note 气泡的 text_hash 约定一致）。
pub fn fnv1a64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

pub fn fnv1a_hex(s: &str) -> String {
    format!("{:016x}", fnv1a64(s))
}

fn take_tail(s: &str, n: usize) -> String {
    let mut chars: Vec<char> = s.chars().rev().take(n).collect();
    chars.reverse();
    chars.into_iter().collect()
}

fn take_head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 构造 EvidenceRef（v=1；text_hash 自动填）。
pub fn make_ref(
    source_rel: &str,
    block_id: &str,
    kind: &str,
    quote: &str,
    prefix: &str,
    suffix: &str,
    page: Option<u32>,
    bbox: Option<Vec<f64>>,
) -> EvidenceRef {
    EvidenceRef {
        v: 1,
        source_rel: source_rel.to_string(),
        block_id: block_id.to_string(),
        kind: if kind.is_empty() {
            block_id.split(':').next().unwrap_or("text").to_string()
        } else {
            kind.to_string()
        },
        quote: quote.to_string(),
        prefix: prefix.to_string(),
        suffix: suffix.to_string(),
        text_hash: fnv1a_hex(quote),
        page,
        bbox,
    }
}

fn page_from_block_id(block_id: &str) -> Option<u32> {
    let mut it = block_id.split(':');
    let kind = it.next().unwrap_or("");
    let val = it.next().unwrap_or("");
    if kind == "page" {
        val.parse::<u32>().ok()
    } else {
        None
    }
}

/// 从原文 `text` 的第 `line` 行锚点位置抽出一个块级片段，生成 EvidenceRef。
/// 用于 note_cards：读到旧版 coord-only 引用时，按当前原文补齐 quote/prefix/suffix。
pub fn evidence_at_line(source_rel: &str, block_id: &str, text: &str, line: usize) -> Option<EvidenceRef> {
    let lines: Vec<&str> = text.lines().collect();
    if line >= lines.len() {
        return None;
    }
    // `thm:` 等锚点常落在 `::: {.theorem #thm:2.1}` 这种围栏标签行上：
    // 标签的编号本身可能被重写，不能作为 quote；跳到紧随的正文首行。
    let mut line = line;
    while line < lines.len() && lines[line].trim().starts_with(":::") {
        line += 1;
    }
    if line >= lines.len() {
        return None;
    }
    // 锚点行本身常常是「结构标签」（::: {.theorem #thm:2.1} 或 <!-- page 10 -->）：
    // 重编号会改写标签，不能把标签放进 quote，否则 quote 回退必失败。跳过标签行，
    // 从紧随其后的第一行正文开始取块。
    let mut start_line = line;
    loop {
        let t = lines[start_line].trim();
        if t.starts_with(":::") || t.starts_with("<!-- page") {
            start_line += 1;
            if start_line >= lines.len() {
                return None;
            }
            while start_line < lines.len() && lines[start_line].trim().is_empty() {
                start_line += 1;
            }
            if start_line >= lines.len() {
                return None;
            }
        } else {
            break;
        }
    }
    // 以正文首行为起点，向下最多 14 行组成块；空行、标题、围栏、下一个页锚都截断。
    let max_end = (start_line + 14).min(lines.len());
    let mut end = start_line;
    let mut saw_nonempty = false;
    for i in start_line..max_end {
        let t = lines[i].trim();
        let is_break = i > start_line
            && (t.starts_with('#')
                || t.starts_with("<!-- page")
                || t.starts_with(":::")
                || (t.is_empty() && saw_nonempty));
        if is_break {
            break;
        }
        if !t.is_empty() {
            saw_nonempty = true;
        }
        end = i;
    }
    let block = lines[start_line..=end].join("\n");
    let block = block.trim();
    if block.is_empty() {
        return None;
    }
    // quote 过长会拖累模糊匹配：截到 320 个字符。
    let quote: String = block.chars().take(320).collect();
    // 用行偏移计算起点，避免 quote 在前文也有同样文本时 find 返回错误位置。
    let mut offset = 0usize;
    for l in lines.iter().take(start_line) {
        offset += l.len() + 1;
    }
    let raw_from_line = &text[offset.min(text.len())..];
    let lead = raw_from_line.find(quote.as_str())?;
    let start = offset + lead;
    let end_byte = start + quote.len();
    if !text.is_char_boundary(start) || !text.is_char_boundary(end_byte) {
        return None;
    }
    let prefix = take_tail(&text[..start], 80);
    // prefix/suffix 只取到下一个 / 上一个 heading 边界：笔记自动块等插入在
    // 标题之后的变更不应影响锚点的上下文指纹（notes_autolink 幂等要求）。
    let mut suffix = take_head(&text[end_byte..], 80);
    if let Some(i) = suffix.find("\n#") {
        suffix.truncate(i);
    }
    let page = page_from_block_id(block_id).or_else(|| {
        // 非页锚：取它之前最近的 <!-- page N … --> 标记。
        lines[..=line].iter().rev().find_map(|l| {
            let t = l.trim();
            let rest = t.strip_prefix("<!-- page")?;
            let num: String = rest
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            num.parse::<u32>().ok()
        })
    });
    Some(make_ref(
        source_rel,
        block_id,
        "",
        &quote,
        &prefix,
        &suffix,
        page,
        None,
    ))
}

/// 模糊重定位：在 text 中找 quote（允许空白折叠），用 prefix/suffix 在同分候选中决胜。
/// 返回命中的行号和替换后的 quote/prefix/suffix（新位置上下文）。
fn relocate_by_quote(text: &str, r: &EvidenceRef) -> Option<(usize, EvidenceRef)> {
    let needle = normalize_ws(&r.quote);
    if needle.is_empty() {
        return None;
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut candidates: Vec<(usize, i32)> = Vec::new();
    let first_line = normalize_ws(r.quote.lines().find(|l| !l.trim().is_empty()).unwrap_or(""));
    for (i, _) in lines.iter().enumerate() {
        // 只把「从 quote 首行真正出现的地方」当作候选起点，否则向前多行窗口也会包含整段
        // quote，造成大量假候选。
        if first_line.is_empty() || !normalize_ws(lines[i]).contains(&first_line) {
            continue;
        }
        // quote 可能跨多行（如 theorem 围栏块）：把从 i 行起的最多 14 行做空白归一后查找。
        let mut joined = String::new();
        let mut hit = false;
        for j in i..(i + 14).min(lines.len()) {
            if j > i {
                joined.push(' ');
            }
            joined.push_str(&normalize_ws(lines[j]));
            if joined.contains(&needle) {
                hit = true;
                break;
            }
            if joined.len() > needle.len() * 3 + 200 {
                break;
            }
        }
        if hit {
            let ctx_before = if i == 0 { String::new() } else { lines[i - 1].to_string() };
            let ctx_after = lines.get(i + 1).copied().unwrap_or("");
            let p_ok = !r.prefix.trim().is_empty() && ctx_before.contains(r.prefix.trim());
            let s_ok = !r.suffix.trim().is_empty() && ctx_after.contains(r.suffix.trim());
            let mut score = 0;
            if p_ok {
                score += 2;
            }
            if s_ok {
                score += 2;
            }
            if !r.prefix.trim().is_empty() && ctx_before.ends_with(r.prefix.trim()) {
                score += 1;
            }
            if !r.suffix.trim().is_empty() && ctx_after.starts_with(r.suffix.trim()) {
                score += 1;
            }
            candidates.push((i, score));
        }
    }
    if candidates.is_empty() {
        return None;
    }
    let best_score = candidates.iter().map(|c| c.1).max().unwrap_or(0);
    let best: Vec<usize> = candidates.iter().filter(|c| c.1 == best_score).map(|c| c.0).collect();
    // 多个同分候选 → 不猜，返回 Drifted（调用方保留数据并标「位置已变动」）。
    if best.len() != 1 {
        return None;
    }
    let line = best[0];
    let refreshed = evidence_at_line(&r.source_rel, &r.block_id, text, line);
    Some((line, refreshed.unwrap_or_else(|| r.clone())))
}

/// 统一重定位入口：先精确 block_id；失败后按 quote 模糊匹配。
/// `anchors` 为 `anchor_lines(text)` 的 (coord, line) 列表（由调用方传入，避免重复扫描）。
pub fn resolve_evidence(
    text: &str,
    r: &EvidenceRef,
    anchors: &[(String, usize)],
) -> RefResolution {
    if !r.block_id.is_empty() {
        if let Some((_, line)) = anchors.iter().find(|(k, _)| *k == r.block_id) {
            let refreshed = evidence_at_line(&r.source_rel, &r.block_id, text, *line);
            return RefResolution {
                status: RefStatus::Found,
                line: Some(*line),
                refreshed,
            };
        }
    }
    if let Some((line, new_ref)) = relocate_by_quote(text, r) {
        // 重定位成功：优先用该行上的新坐标刷新区块身份。
        let new_block_id = anchors
            .iter()
            .filter(|(_, l)| *l <= line && line - *l <= 3)
            .max_by_key(|(_, l)| *l)
            .map(|(k, _)| k.clone())
            .unwrap_or_else(|| r.block_id.clone());
        let mut out = new_ref;
        out.block_id = new_block_id.clone();
        out.kind = new_block_id.split(':').next().unwrap_or("text").to_string();
        return RefResolution {
            status: RefStatus::Relocated,
            line: Some(line),
            refreshed: Some(out),
        };
    }
    RefResolution {
        status: RefStatus::Drifted,
        line: None,
        refreshed: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fnv1a_matches_known_vectors() {
        assert_eq!(fnv1a_hex(""), "cbf29ce484222325");
        assert_eq!(fnv1a_hex("hello"), "a430d84680aabd0b");
        assert_eq!(make_ref("a.md", "thm:1.1", "", "x", "", "", None, None).text_hash, fnv1a_hex("x"));
    }

    #[test]
    fn found_by_anchor_and_relocated_by_quote() {
        let text = "## 1 前言\n\n这里先介绍背景。\n\n::: {.theorem #thm:1.1}\nTheorem 1.1. 能量守恒成立。\n:::\n\n## 2 后文\n";
        let anchors = vec![("thm:1.1".to_string(), 4usize)];
        let e = evidence_at_line("lit/x/x-fusion.md", "thm:1.1", text, 4).unwrap();
        let r = resolve_evidence(text, &e, &anchors);
        assert_eq!(r.status, RefStatus::Found);
        assert_eq!(r.line, Some(4));

        // 在前面插入段落 → 行号偏移，但 block_id 仍命中（Found）
        let shifted = format!("新插入的第一段。\n\n新插入的第二段。\n\n{text}");
        let shifted_anchors = vec![("thm:1.1".to_string(), 8usize)];
        let r2 = resolve_evidence(&shifted, &e, &shifted_anchors);
        assert_eq!(r2.status, RefStatus::Found);
        assert_eq!(r2.line, Some(8));

        // 重编号：旧坐标不存在，但 quote 还在 → Relocated
        let renumbered = text.replace("thm:1.1", "thm:9.9");
        let r3 = resolve_evidence(&renumbered, &e, &[("thm:9.9".to_string(), 4usize)]);
        assert_eq!(r3.status, RefStatus::Relocated);
        assert_eq!(r3.refreshed.as_ref().unwrap().block_id, "thm:9.9");
    }

    #[test]
    fn identical_quotes_without_context_become_drifted() {
        let a = "同一个句子。\n\n另一个无关段落。\n";
        let e0 = evidence_at_line("x.md", "thm:1", a, 0).unwrap();
        // 去掉 prefix/suffix 后，相同 quote 出现两次 → 歧义即 Drifted
        let ambiguous = "同一个句子。\n\n中间。\n\n同一个句子。\n";
        let mut e = e0.clone();
        e.prefix.clear();
        e.suffix.clear();
        let out = resolve_evidence(ambiguous, &e, &[]);
        assert_eq!(out.status, RefStatus::Drifted);
        assert!(out.line.is_none());
    }

    #[test]
    fn missing_quote_is_drifted_not_lost() {
        let e = make_ref("x.md", "thm:1", "thm", "已经删掉的一句话", "前", "后", None, None);
        let out = resolve_evidence("完全不同的一段文字。\n", &e, &[]);
        assert_eq!(out.status, RefStatus::Drifted);
        assert!(out.refreshed.is_none());
    }
}
