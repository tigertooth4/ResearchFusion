//! P2：三通道结构候选切分 —— 环境头 / display 公式 / 参考文献。
//!
//! 与 envseg::extract_candidates 的关系：envseg 负责「围栏候选 → LLM 批改 → 物化」，
//! 本模块负责「全文结构候选总表」，是 P3 窗口化裁决的输入：
//!   - 每个候选带通道、行区间、置信级（High/Med/Low）、一句话证据；
//!   - 置信级由「文本形态」与「OXR 证据」（evidence.rs）共同决定：
//!     文本命中 + 证据命中 → High；只文本命中 → Med；无编号/弱形态 → Low；
//!   - 跨页断块（page 注释夹在中间）合并为一个逻辑候选（与 envseg 的 .cont 机制同款）。
//!
//! 通道 B（display 公式）的职责边界：编号归一化已由 envseg 阶段 0 完成
//!（孤儿 (N) → $$ {#eq:auto-N}），本通道只标出「证据说是公式块但文本上没有 $$ 包裹」
//! 的错位行——这是阶段 0 处理不了、需要 LLM 裁决的形态。

use crate::evidence::EvidenceTable;
use crate::structpipe::{match_env_header_line, parse_reference_section, EnvKind};

/// 置信级（与 envseg::Conf 同语义，独立枚举避免跨模块耦合）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Conf {
    Low,
    Med,
    High,
}

impl std::fmt::Display for Conf {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Conf::Low => write!(f, "低"),
            Conf::Med => write!(f, "中"),
            Conf::High => write!(f, "高"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    /// A：定理/定义/引理…环境头
    Env,
    /// B：display 公式块
    Equation,
    /// C：参考文献区
    Reference,
}

impl std::fmt::Display for Channel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Channel::Env => write!(f, "环境"),
            Channel::Equation => write!(f, "公式"),
            Channel::Reference => write!(f, "文献"),
        }
    }
}

/// 结构候选（行区间含端点，0-based 行号）
#[derive(Debug, Clone)]
pub struct Candidate {
    pub channel: Channel,
    pub start: usize,
    pub end: usize,
    pub conf: Conf,
    /// 环境通道：命中的类别与编号（无编号为空串）
    ///（P3 裁决白名单/改类用；非测试构建里当前仅日志消费 Debug 形态）
    #[allow(dead_code)]
    pub kind: Option<(EnvKind, String)>,
    /// 给 LLM 裁决的一句话证据（文本形态 + OCR 证据）
    pub evidence: String,
}

impl Candidate {
    #[allow(dead_code)]
    pub fn line_count(&self) -> usize {
        self.end.saturating_sub(self.start) + 1
    }
}

fn is_page_mark(t: &str) -> bool {
    let t = t.trim();
    t.starts_with("<!-- page ") && t.ends_with("-->")
}

fn in_code_fence(lines: &[String], idx: usize) -> bool {
    // 简化判断：向前找最近的围栏行，奇数个 ``` 则在代码块内
    let mut n = 0;
    for l in lines[..=idx.min(lines.len().saturating_sub(1))].iter() {
        if l.trim_start().starts_with("```") {
            n += 1;
        }
    }
    n % 2 == 1
}

/// 主入口：全文切候选。evidence 可为 None（无 OXR JSON 时全部按文本形态定级）。
pub fn extract_struct_candidates(lines: &[String], evidence: Option<&EvidenceTable>) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();

    // —— 通道 A：环境头 ——
    for (i, ln) in lines.iter().enumerate() {
        if in_code_fence(lines, i) {
            continue;
        }
        if let Some((k, no)) = match_env_header_line(ln) {
            let ev_hit = evidence
                .and_then(|e| e.get(i))
                .map(|e| e.has_evidence())
                .unwrap_or(false);
            let conf = match (!no.is_empty(), ev_hit) {
                (true, true) => Conf::High,
                (true, false) => Conf::Med,
                (false, _) => Conf::Low,
            };
            let ev_txt = match (evidence.and_then(|e| e.get(i)).and_then(|e| e.page), ev_hit) {
                (Some(p), true) => format!("第 {p} 页有对应 OCR 块"),
                _ => "无 OCR 块对应（可能漏识别）".to_string(),
            };
            out.push(Candidate {
                channel: Channel::Env,
                start: i,
                end: env_body_end(lines, i),
                conf,
                kind: Some((k, no)),
                evidence: format!("文本形态命中{k:?}头行；{ev_txt}"),
            });
        }
    }

    // —— 通道 B：display 公式错位行 ——
    // 证据说是 interline_equation、但文本行既不在 $$ 块内也没有 {#eq:…} 标签 → 阶段 0 的漏网
    if let Some(ev) = evidence {
        let mut i = 0usize;
        while i < lines.len() {
            let e = ev.get(i);
            let is_disp = e.map(|e| e.is_display_math()).unwrap_or(false);
            if is_disp && !in_code_fence(lines, i) {
                let t = lines[i].trim();
                let wrapped = t.contains("$$") || t.contains("{#eq:");
                let page_mark = is_page_mark(t);
                if !wrapped && !page_mark && !t.is_empty() {
                    out.push(Candidate {
                        channel: Channel::Equation,
                        start: i,
                        end: i,
                        conf: Conf::High, // OCR 亲口说是公式块，证据最强
                        kind: None,
                        evidence: format!(
                            "OXR 第 {} 页块 #{} 标记为独行公式，但文本行无 $$ 包裹（阶段 0 未归一化）",
                            e.and_then(|e| e.page).map(|p| p.to_string()).unwrap_or_else(|| "?".into()),
                            e.map(|e| e.block_idx).unwrap_or(0),
                        ),
                    });
                }
            }
            i += 1;
        }
    }

    // —— 通道 C：参考文献区 ——
    let (refs, head) = parse_reference_section(lines);
    if let (Some(h), false) = (head, refs.is_empty()) {
        let end = refs.iter().map(|r| r.line).max().unwrap_or(h);
        out.push(Candidate {
            channel: Channel::Reference,
            start: h,
            end,
            conf: Conf::High,
            kind: None,
            evidence: format!("参考文献头行 + {} 个编号条目", refs.len()),
        });
    }

    // —— 跨页断块合并：候选之间只隔 page 注释/空行 → 合并为一个逻辑候选 ——
    merge_across_page_marks(&mut out, lines);
    out.sort_by_key(|c| (c.start, c.end));
    out
}

/// 环境体结束行：向后扫到空行/page 标记/下一个环境头（简单启发，LLM 可调边界）
fn env_body_end(lines: &[String], start: usize) -> usize {
    let mut end = start;
    let mut j = start + 1;
    while j < lines.len() {
        let t = lines[j].trim();
        if t.is_empty() {
            // 跨页段：空行 + page 注释 +（注释后可有多个空行）+ 非环境头内容 → 继续延伸。
            // 实际排版是 "content\n\n<!-- page -->\n\ncontent"（注释后还有空行），
            // 因此从注释行向后跳过所有空行再找续段。
            if lines.get(j + 1).map(|s| is_page_mark(s.trim())).unwrap_or(false) {
                let mut k = j + 2;
                while k < lines.len() && lines[k].trim().is_empty() {
                    k += 1;
                }
                let after = lines.get(k).map(|s| s.trim()).unwrap_or("");
                if !after.is_empty() && match_env_header_line(after).is_none() {
                    end = k;
                    j = k + 1;
                    continue;
                }
            }
            break;
        }
        if is_page_mark(t) || match_env_header_line(&lines[j]).is_some() {
            break;
        }
        end = j;
        j += 1;
    }
    end
}

/// 合并：A…page 注释…B（同通道、间隔 ≤3 行且中间只有 page 注释/空行）
fn merge_across_page_marks(cands: &mut Vec<Candidate>, lines: &[String]) {
    let mut merged: Vec<Candidate> = Vec::with_capacity(cands.len());
    for c in cands.drain(..) {
        if let Some(last) = merged.last_mut() {
            let gap_ok = c.start > last.end && c.start - last.end - 1 <= 4;
            let gap = &lines[last.end + 1..c.start.min(lines.len())];
            let only_marks = gap.iter().all(|l| {
                let t = l.trim();
                t.is_empty() || is_page_mark(t)
            });
            // 必须真的有 page 注释：否则两个被空行隔开的独立环境（Theorem 段 + Proof 段）
            // 会被误并成一个逻辑候选
            let has_page = gap.iter().any(|l| is_page_mark(l.trim()));
            if last.channel == c.channel && gap_ok && only_marks && has_page {
                last.end = c.end;
                last.conf = last.conf.max(c.conf);
                last.evidence.push_str(&format!("；跨页续块至行 {}", c.start + 1));
                continue;
            }
        }
        merged.push(c);
    }
    *cands = merged;
}

// ============================== 测试 ==============================

#[cfg(test)]
mod tests {
    use super::*;

    fn lines_of(s: &str) -> Vec<String> {
        s.split('\n').map(|x| x.to_string()).collect()
    }

    #[test]
    fn env_channel_with_and_without_evidence() {
        let md = "Theorem 2.1. 陈述。\n\nProof. 显然。\n";
        let ls = lines_of(md);
        // 无证据：编号头 Med，无编号头 Low
        let cs = extract_struct_candidates(&ls, None);
        let thm = cs.iter().find(|c| c.channel == Channel::Env && c.kind.as_ref().map(|(k, n)| *k == EnvKind::Theorem && n == "2.1").unwrap_or(false)).expect("应有 theorem 2.1");
        assert_eq!(thm.conf, Conf::Med);
        let proof = cs.iter().find(|c| c.kind.as_ref().map(|(k, _)| *k == EnvKind::Proof).unwrap_or(false)).expect("应有 proof");
        assert_eq!(proof.conf, Conf::Low);
    }

    #[test]
    fn equation_channel_flags_unwrapped_math_blocks() {
        // 文本无 $$，但证据说是公式块 → High 候选
        let ls = lines_of("正文。\n\nf(x) = y + z\n\n正文续。\n");
        let mut ev_lines = vec![crate::evidence::LineEvidence::default(); ls.len()];
        ev_lines[2] = crate::evidence::LineEvidence {
            page: Some(1),
            block_type: Some("interline_equation".into()),
            block_idx: 1,
        };
        let ev = EvidenceTable { lines: ev_lines, blocks_total: 1, blocks_located: 1 };
        let cs = extract_struct_candidates(&ls, Some(&ev));
        let eq = cs.iter().find(|c| c.channel == Channel::Equation).expect("应有公式候选");
        assert_eq!(eq.conf, Conf::High);
        assert_eq!(eq.start, 2);
    }

    #[test]
    fn reference_channel_high_conf() {
        let md = "正文。\n\n# References\n\n[1] A. Author, Title.\n\n[2] B. Bob, Paper.\n";
        let ls = lines_of(md);
        let cs = extract_struct_candidates(&ls, None);
        let r = cs.iter().find(|c| c.channel == Channel::Reference).expect("应有文献候选");
        assert_eq!(r.conf, Conf::High);
        assert!(r.end >= 5);
    }

    #[test]
    fn merge_across_page_breaks() {
        let md = "Theorem 2.1. 陈述开始\n\n<!-- page 2 of 3 -->\n\n陈述续行没有新头。\n";
        let ls = lines_of(md);
        let cs = extract_struct_candidates(&ls, None);
        assert_eq!(cs.len(), 1, "{cs:?}");
        assert_eq!(cs[0].end, 4); // 跨页注释 + 其后空行都跳过，延伸到续段末行
    }

    #[test]
    fn no_candidates_in_code_fence() {
        let md = "```text\nTheorem 9.9. 代码里的不算\n```\n";
        let ls = lines_of(md);
        let cs = extract_struct_candidates(&ls, None);
        assert!(cs.is_empty(), "{cs:?}");
    }
}
