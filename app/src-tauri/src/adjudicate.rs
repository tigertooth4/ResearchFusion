//! P3：窗口化结构裁决 —— 只对「未决项」发问，用窗口代替全文。
//! P4：新操作类型：EqLabel / CiteResolve / MergeCandidates / SplitCandidate。
//!
//! 与 envseg 主流程（全文候选 + 批改）的关系：主流程管「环境候选的裹/改/删」，
//! 本模块管主流程确定性阶段处理不了的两类尾巴——
//!   1. 未决引用：阶段 0b 改写时仲裁表判不下归属、特意保留的 (N)；
//!   2. 未编号公式的贴标（通道 B 由阶段 3a 确定性裹 $$ 处理，LLM 只负责已裹块的贴标）。
//! 窗口化：未决项按行距聚成窗口，每窗只看骨架（行号+截断）+ ◇ 任务行全文，
//! 单窗 ≤4000 字符，全文只进系统提示的白名单——免费模型也能裁决长文档
//! （全文 80k 上限由此可在后续版本解除，届时 envseg 主流程也迁窗口）。

use serde::Deserialize;
use crate::structpipe::{guarded_context, split_math_segments, Arbiter};

// ============================== P4：操作协议 ==============================

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum AdjOp {
    /// 给 display 公式块补编号标签 {#eq:auto-N}（单行块贴同行，多行块贴闭行）
    EqLabel { first_line: String, no: String, #[allow(dead_code)] #[serde(default)] evidence: String },
    /// 把未决 (N) 解析为白名单里的 key；"none" = 确认不转（记账不改文）
    CiteResolve { line: String, no: String, key: String, #[allow(dead_code)] #[serde(default)] evidence: String },
    /// 合并两个候选（候选表操作，校验锚点后记账；文本无直接变化）
    MergeCandidates { first_line_a: String, first_line_b: String, #[allow(dead_code)] #[serde(default)] evidence: String },
    /// 在 at_line 处拆分候选（候选表操作，校验锚点后记账；文本无直接变化）
    SplitCandidate { first_line: String, at_line: String, #[allow(dead_code)] #[serde(default)] evidence: String },
}

#[derive(Deserialize)]
pub struct AdjOpsDoc {
    pub ops: Vec<AdjOp>,
}

/// 与 envseg parse_opsdoc 同款：剥 ```json 围栏 → 直解析 → 截取首个 { 至末个 } 兜底
pub fn parse_adj_opsdoc(out: &str) -> Result<AdjOpsDoc, String> {
    let trimmed = out.trim();
    let cleaned = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").map(str::trim).unwrap_or(cleaned);
    if let Ok(d) = serde_json::from_str::<AdjOpsDoc>(cleaned) {
        return Ok(d);
    }
    let start = cleaned.find('{');
    let end = cleaned.rfind('}');
    if let (Some(s), Some(e)) = (start, end) {
        if e > s {
            if let Ok(d) = serde_json::from_str::<AdjOpsDoc>(&cleaned[s..=e]) {
                return Ok(d);
            }
        }
    }
    Err(String::new())
}

// ============================== P3：未决引用收集 ==============================

/// 待裁决的 (N) 引用
#[derive(Debug, Clone)]
pub struct CiteTask {
    /// 行号（0-based，收集时的文本）
    pub line: usize,
    pub no: String,
    pub line_text: String,
}

/// 收集阶段 0b 留下的未决 (N)：在数学段外、非 @ 前缀、未被守卫，
/// 且仲裁表 classify 返回 None（公式/环境都说不准）的项。
/// 只收集不改写——改不改、改成什么 key 由窗口裁决定。
pub fn collect_unresolved_cites(text: &str, arbiter: &Arbiter) -> Vec<CiteTask> {
    let mask = split_math_segments(text);
    let bytes = text.as_bytes();
    let mut tasks = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' && !mask.get(i).copied().unwrap_or(false) {
            // 与 structpipe 同款扫描：1-2 位数字 [+ "." 1-2 位] [+ 单小写字母]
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
                    j = dot;
                }
            }
            if j < bytes.len() && bytes[j].is_ascii_lowercase() && k > 0 {
                no.push(bytes[j] as char);
                j += 1;
            }
            if !no.is_empty() && j < bytes.len() && bytes[j] == b')' {
                let ctx: String = text[..i].chars().rev().take(24).collect::<Vec<_>>().into_iter().rev().collect();
                let prev_char = text[..i].chars().last();
                let inside_ref = prev_char == Some('@');
                if !inside_ref && !guarded_context(ctx.trim_end()) && arbiter.classify(&no, &ctx).is_none() {
                    let ln = text[..i].matches('\n').count();
                    let line_text = text.lines().nth(ln).unwrap_or("").to_string();
                    tasks.push(CiteTask { line: ln, no, line_text });
                }
                i = j + 1;
                continue;
            }
        }
        // 前进一个字符（UTF-8 安全）
        let b = bytes[i];
        i += if b < 0x80 { 1 } else if b >> 5 == 0b110 { 2 } else if b >> 4 == 0b1110 { 3 } else { 4 };
    }
    tasks
}

// ============================== 窗口构造 ==============================

/// 相邻任务行距 ≤ 此值并入同一窗口
pub const WINDOW_GAP: usize = 25;
/// 窗口覆盖任务行的前后文行数
pub const WINDOW_CONTEXT: usize = 6;
/// 单窗最大窗口数（防长文档打爆免费额度；超出的任务留待下轮）
pub const MAX_WINDOWS: usize = 8;
/// 骨架行截断长度
pub const SKELETON_CHARS: usize = 48;

#[derive(Debug, Clone)]
pub struct Window {
    pub first_task: usize, // tasks 下标
    pub last_task: usize,  // 含
    pub first_line: usize,
    pub last_line: usize,
}

/// 按行距把任务聚成窗口
pub fn build_windows(_lines: &[String], tasks: &[CiteTask]) -> Vec<Window> {
    let mut wins = Vec::new();
    if tasks.is_empty() {
        return wins;
    }
    let mut cur_first = 0usize;
    for t in 1..tasks.len() {
        if tasks[t].line.saturating_sub(tasks[t - 1].line) > WINDOW_GAP {
            wins.push(Window {
                first_task: cur_first,
                last_task: t - 1,
                first_line: tasks[cur_first].line.saturating_sub(WINDOW_CONTEXT),
                last_line: tasks[t - 1].line + WINDOW_CONTEXT,
            });
            cur_first = t;
        }
    }
    wins.push(Window {
        first_task: cur_first,
        last_task: tasks.len() - 1,
        first_line: tasks[cur_first].line.saturating_sub(WINDOW_CONTEXT),
        last_line: tasks[tasks.len() - 1].line + WINDOW_CONTEXT,
    });
    wins
}

/// 仲裁表全量候选键（LLM 的 key 只能从这里选，不许发明）
pub fn arbiter_keys(arbiter: &Arbiter) -> Vec<String> {
    // EqAnchor.key 存的是 "auto-N"（{#eq:…} 内部），白名单键要补回 eq: 前缀
    let mut keys: Vec<String> = arbiter.equations.values().map(|e| format!("eq:{}", e.key)).collect();
    keys.extend(arbiter.envs.values().map(|a| a.key()));
    keys.extend(arbiter.refs_by_key.keys().cloned());
    keys.sort();
    keys.dedup();
    keys
}

/// 渲染窗口文本：任务行全量（行首 ◇），骨架行截断
pub fn render_window(lines: &[String], tasks: &[CiteTask], w: &Window) -> String {
    let mut out = String::new();
    let task_lines: std::collections::HashSet<usize> =
        tasks[w.first_task..=w.last_task].iter().map(|t| t.line).collect();
    for (i, ln) in lines.iter().enumerate().take(w.last_line + 1).skip(w.first_line) {
        if task_lines.contains(&i) {
            out.push_str(&format!("◇ {:>4} | {ln}\n", i + 1));
        } else {
            let trunc: String = ln.chars().take(SKELETON_CHARS).collect();
            out.push_str(&format!("  {:>4} | {trunc}\n", i + 1));
        }
    }
    out
}

/// 系统提示：只许四种操作、key 只许白名单、不确定用 none、只输出 JSON
pub const ADJ_SYSTEM_PROMPT: &str = r#"你是数学论文 Markdown 的「结构裁决器」。输入是文档骨架（行号 | 内容，◇ = 待裁决行）与待裁决任务清单。对每个任务输出恰好一个 JSON 操作，全部操作包在 {"ops":[...]} 里，不许输出任何其他文字。

操作类型（op 字段）：
- {"op":"cite-resolve","line":"<任务行的完整原文>","no":"<N>","key":"<白名单键或 none>","evidence":"<一句话理由>"}
  把未决引用 (N) 判给白名单里的键；确定不是引用/无法确定时用 "none"。
- {"op":"eq-label","first_line":"<display 公式块首行的完整原文>","no":"<N>","evidence":"..."}
  给已用 $$ 包裹的 display 公式补编号标签。行内还没有 $$ 的裸公式不要动（由别的阶段处理）。
- {"op":"merge-candidates","first_line_a":"...","first_line_b":"...","evidence":"..."} —— 两个候选实属一段时
- {"op":"split-candidate","first_line":"...","at_line":"...","evidence":"..."} —— 一个候选混了两段时

硬规则：
1. key 只能从候选键列表里挑，绝不发明新键；
2. (N) 在数学段 $$...$$ 内、或紧跟 @ 时不是引用，输出 none；
3. 期刊卷号（前文以数字结尾，如 "152(1)"）与年份 "(2020)" 不是引用，输出 none；
4. line/first_line 必须逐字复制骨架里的 ◇ 行原文，不许改写；
5. 没有任务的行一律不输出操作。"#;

/// 单个窗口的用户提示：骨架 + 任务清单 + 候选键白名单
pub fn build_window_user_prompt(
    lines: &[String],
    tasks: &[CiteTask],
    w: &Window,
    arbiter: &Arbiter,
) -> String {
    let mut s = String::new();
    s.push_str(&render_window(lines, tasks, w));
    s.push_str("\n【待裁决任务】\n");
    for (ti, t) in tasks[w.first_task..=w.last_task].iter().enumerate() {
        let ctx: String = t.line_text.chars().take(60).collect();
        s.push_str(&format!("T{}: 行 {} 的 ({}) —— {ctx}\n", ti + 1, t.line + 1, t.no));
    }
    let keys = arbiter_keys(arbiter);
    if keys.is_empty() {
        s.push_str("\n【候选键】（本窗口无登记键，未决引用大概率应判 none）\n");
    } else {
        s.push_str(&format!("\n【候选键】（{} 个）\n", keys.len()));
        for k in keys.iter().take(80) {
            s.push_str(&format!("  {k}\n"));
        }
        if keys.len() > 80 {
            s.push_str(&format!("  …其余 {} 个省略\n", keys.len() - 80));
        }
    }
    s
}

// ============================== 应用（带校验） ==============================

#[derive(Debug)]
pub struct AdjApplyResult {
    pub text: String,
    pub applied: Vec<String>,
    pub dropped: Vec<String>,
}

/// 行锚点：trim + 折叠内部空白后唯一匹配（与 envseg resolve_anchor 同语义）
fn norm_anchor(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_unique_line(lines: &[String], quote: &str) -> Option<usize> {
    let q = norm_anchor(quote);
    if q.is_empty() {
        return None;
    }
    let mut hit: Option<usize> = None;
    for (i, l) in lines.iter().enumerate() {
        if norm_anchor(l) == q {
            if hit.is_some() {
                return None; // 重复行拒绝
            }
            hit = Some(i);
        }
    }
    hit
}

fn count_page_marks(t: &str) -> usize {
    t.match_indices("<!-- page ").count()
}

/// 剥尾随 "(N)"（阶段 3a 用）：返回 (主体, 编号)。主体后的尾随标点原样保留在主体上。
pub fn strip_trailing_no(t: &str) -> (String, Option<String>) {
    let t = t.trim_end();
    let Some(open) = t.rfind('(') else { return (t.to_string(), None) };
    let valid = t.ends_with(')')
        && open + 1 < t.len() - 1; // 括号里有内容
    if !valid {
        return (t.to_string(), None);
    }
    let inner = &t[open + 1..t.len() - 1];
    // (N)：首字符数字；后续数字 / 单个小写字母 / 一个小数点（小节编号 2.1、12.3）。
    // 数字段 ≤2 位 + 点 + ≤2 位 + 字母 = 最长 6 字符；(2020) 无点且 4 位数字 → 排除
    let inner_ok = !inner.is_empty()
        && inner.len() <= 6
        && inner.matches('.').count() <= 1
        && inner.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
        && !inner.ends_with('.')
        && inner.chars().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase() || c == '.');
    if !inner_ok {
        return (t.to_string(), None);
    }
    // 括号前须有内容且非空白；前一个非空白字符不能是运算符（"= (2)" 是数学括号，不动）
    let body = t[..open].trim_end();
    let prev_ok = body
        .chars()
        .last()
        .map(|c| c.is_alphanumeric() || c == ')' || c == '$' || ('\u{4e00}'..='\u{9fff}').contains(&c))
        .unwrap_or(false);
    if body.is_empty() || !prev_ok {
        return (t.to_string(), None);
    }
    (body.to_string(), Some(inner.to_string()))
}

/// 在一行内找 (no)（inline $ 之外、非 @ 前缀），返回字节区间
fn find_paren_no_in_line(line: &str, no: &str) -> Option<(usize, usize)> {
    let target = format!("({no})");
    let mut search_from = 0usize;
    while let Some(rel) = line[search_from..].find(&target) {
        let start = search_from + rel;
        let end = start + target.len();
        // 前一个字符不是 @
        let prev_ok = line[..start].chars().last() != Some('@');
        // inline $ 之外：起始前 $ 出现次数为偶
        let dollars_before = line[..start].matches('$').count();
        let outside_math = dollars_before % 2 == 0;
        if prev_ok && outside_math {
            return Some((start, end));
        }
        search_from = end;
    }
    None
}

/// 应用裁决操作。逐操作校验（锚点唯一、key 白名单、幂等），
/// 全局不变量（page 锚点计数）在每次文本变更后复核，违例即回退该操作。
pub fn apply_adj_ops(text: &str, ops: &[AdjOp], arbiter: &Arbiter) -> AdjApplyResult {
    let keys = arbiter_keys(arbiter);
    let base_marks = count_page_marks(text);
    let mut cur = text.to_string();
    let mut applied: Vec<String> = Vec::new();
    let mut dropped: Vec<String> = Vec::new();

    for (oi, op) in ops.iter().enumerate() {
        let drop = |dropped: &mut Vec<String>, why: String| {
            dropped.push(format!("op{oi} {why}"));
        };
        match op {
            AdjOp::EqLabel { first_line, no, .. } => {
                let key = format!("eq:auto-{no}");
                if cur.contains(&format!("{{#eq:{key}}}")) {
                    drop(&mut dropped, format!("eq-label 标签 {key} 已存在（幂等跳过）"));
                    continue;
                }
                let lines: Vec<String> = cur.split('\n').map(|s| s.to_string()).collect();
                let Some(li) = find_unique_line(&lines, first_line) else {
                    drop(&mut dropped, "eq-label 锚点找不到或不唯一".to_string());
                    continue;
                };
                let line = &lines[li];
                if !line.contains("$$") {
                    // 锚点可能是块内行（模型未必引用开块行）：向上找开块行、向下找闭行
                    let mut open = None;
                    for k in (li.saturating_sub(10)..li).rev() {
                        if lines[k].trim_start().starts_with("$$") {
                            open = Some(k);
                            break;
                        }
                    }
                    let Some(open) = open else {
                        drop(&mut dropped, "eq-label 行内无 $$ 且 10 行内找不到开块行（裸公式归阶段 3a）".to_string());
                        continue;
                    };
                    let mut out_lines = lines.clone();
                    let mut found = false;
                    for k in open..out_lines.len() {
                        if out_lines[k].trim_end().ends_with("$$") {
                            if out_lines[k].contains("{#eq:") {
                                break;
                            }
                            out_lines[k] = format!("{} {{#{key}}}", out_lines[k]);
                            found = true;
                            break;
                        }
                    }
                    if !found {
                        drop(&mut dropped, "eq-label 找不到闭行".to_string());
                        continue;
                    }
                    let new_text = out_lines.join("\n");
                    if count_page_marks(&new_text) != base_marks {
                        drop(&mut dropped, "eq-label 改动影响分页锚点，回退".to_string());
                        continue;
                    }
                    cur = new_text;
                    applied.push(format!("公式贴标 {key}（锚点为块内行 {}）", li + 1));
                    continue;
                }
                if line.contains("{#eq:") {
                    drop(&mut dropped, "eq-label 行已有 {#eq:…} 标签".to_string());
                    continue;
                }
                let candidate = if line.trim_start().starts_with("$$") && line.trim_end().ends_with("$$") && line.trim().len() > 4 {
                    // 单行块：行尾贴标签（key 已含 eq: 前缀）。整行重建，别只保留这一行！
                    let mut out_lines = lines.clone();
                    out_lines[li] = format!("{} {{#{key}}}", out_lines[li]);
                    Some(out_lines.join("\n"))
                } else {
                    // 多行块：找闭行（向后首个 trim 后以 $$ 结尾的行）
                    let mut out_lines = lines.clone();
                    let mut found = false;
                    for k in li..out_lines.len() {
                        if out_lines[k].trim_end().ends_with("$$") {
                            if out_lines[k].contains("{#eq:") {
                                break;
                            }
                            out_lines[k] = format!("{} {{#{key}}}", out_lines[k]);
                            found = true;
                            break;
                        }
                    }
                    if found { Some(out_lines.join("\n")) } else { None }
                };
                let Some(new_text) = candidate else {
                    drop(&mut dropped, "eq-label 找不到闭行".to_string());
                    continue;
                };
                if count_page_marks(&new_text) != base_marks {
                    drop(&mut dropped, "eq-label 改动影响分页锚点，回退".to_string());
                    continue;
                }
                cur = new_text;
                applied.push(format!("公式贴标 {key} @行 {}", li + 1));
            }
            AdjOp::CiteResolve { line, no, key, .. } => {
                if key != "none" && !keys.contains(key) {
                    drop(&mut dropped, format!("cite-resolve key 不在白名单：{key}"));
                    continue;
                }
                let lines: Vec<String> = cur.split('\n').map(|s| s.to_string()).collect();
                let Some(li) = find_unique_line(&lines, line) else {
                    drop(&mut dropped, format!("cite-resolve 锚点找不到或不唯一（key={key}）"));
                    continue;
                };
                if key == "none" {
                    match find_paren_no_in_line(&lines[li], no) {
                        Some(_) => applied.push(format!("({no}) 确认不转 @行 {}", li + 1)),
                        None => drop(&mut dropped, format!("cite-resolve(none) 行内找不到 ({no})")),
                    }
                    continue;
                }
                let Some((s, e)) = find_paren_no_in_line(&lines[li], no) else {
                    drop(&mut dropped, format!("cite-resolve 行内找不到 ({no})"));
                    continue;
                };
                let new_line = format!("{}(@{key}){}", &lines[li][..s], &lines[li][e..]);
                if new_line == lines[li] {
                    drop(&mut dropped, "cite-resolve 无变化".to_string());
                    continue;
                }
                let mut out_lines = lines;
                out_lines[li] = new_line;
                let new_text = out_lines.join("\n");
                if count_page_marks(&new_text) != base_marks {
                    drop(&mut dropped, "cite-resolve 改动影响分页锚点，回退".to_string());
                    continue;
                }
                cur = new_text;
                applied.push(format!("({no}) → (@{key}) @行 {}", li + 1));
            }
            AdjOp::MergeCandidates { first_line_a, first_line_b, .. } => {
                let lines: Vec<String> = cur.split('\n').map(|s| s.to_string()).collect();
                if find_unique_line(&lines, first_line_a).is_none() || find_unique_line(&lines, first_line_b).is_none() {
                    drop(&mut dropped, "merge-candidates 锚点找不到或不唯一".to_string());
                    continue;
                }
                // 候选表操作：校验锚点后记账，文本无直接变化（物化迁 segment 表后消费）
                applied.push("合并候选（记账）".to_string());
            }
            AdjOp::SplitCandidate { first_line, at_line, .. } => {
                let lines: Vec<String> = cur.split('\n').map(|s| s.to_string()).collect();
                match (find_unique_line(&lines, first_line), find_unique_line(&lines, at_line)) {
                    (Some(a), Some(b)) if b > a => applied.push("拆分候选（记账）".to_string()),
                    _ => drop(&mut dropped, "split-candidate 锚点找不到/不唯一/顺序颠倒".to_string()),
                }
            }
        }
    }
    AdjApplyResult { text: cur, applied, dropped }
}

// ============================== 测试 ==============================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::structpipe::build_arbiter;

    fn ls(s: &str) -> Vec<String> {
        s.split('\n').map(|x| x.to_string()).collect()
    }

    #[test]
    fn ops_parse_kebab_with_fence_and_junk() {
        let out = "```json\n{\"ops\":[{\"op\":\"cite-resolve\",\"line\":\"由 (3) 知\",\"no\":\"3\",\"key\":\"eq:auto-3\"},{\"op\":\"eq-label\",\"first_line\":\"$$x=1$$\",\"no\":\"3\"}]}\n```";
        let d = parse_adj_opsdoc(out).expect("应解析");
        assert_eq!(d.ops.len(), 2);
        let out2 = "前言 {\"ops\":[{\"op\":\"merge-candidates\",\"first_line_a\":\"A\",\"first_line_b\":\"B\"}]} 后记";
        let d2 = parse_adj_opsdoc(out2).expect("应解析");
        assert!(matches!(d2.ops[0], AdjOp::MergeCandidates { .. }));
        assert!(parse_adj_opsdoc("不是 JSON").is_err());
    }

    #[test]
    fn collect_unresolved_only_ambiguous() {
        let md = "$$\nx=1\n$$ {#eq:auto-2}\n\nTheorem 2. Text.\n\n由式 (2) 知；另见 (2)。\n";
        let a = build_arbiter(&ls(md));
        let tasks = collect_unresolved_cites(md, &a);
        // (2) 公式与环境都有归属（classify 有结果）→ 阶段 0b 已转，不在未决里
        assert!(tasks.is_empty(), "{tasks:?}");
        // 完全没有登记的 (5) 才进未决
        let md2 = "正文 (5) 与 (2020) 年。\n";
        let a2 = build_arbiter(&ls(md2));
        let t2 = collect_unresolved_cites(md2, &a2);
        assert_eq!(t2.len(), 1, "{t2:?}");
        assert_eq!(t2[0].no, "5");
        // (2020) 被守卫（数字结尾 ctx）→ 不收集
    }

    #[test]
    fn windows_group_by_gap() {
        let tasks = vec![
            CiteTask { line: 10, no: "3".into(), line_text: "a".into() },
            CiteTask { line: 40, no: "4".into(), line_text: "b".into() },
            CiteTask { line: 50, no: "5".into(), line_text: "c".into() },
        ];
        let wins = build_windows(&[], &tasks);
        assert_eq!(wins.len(), 2);
        assert_eq!(wins[0].first_task, 0);
        assert_eq!(wins[0].last_task, 0);
        assert_eq!(wins[1].first_task, 1);
        assert_eq!(wins[1].last_task, 2);
    }

    #[test]
    fn render_window_marks_task_lines() {
        let lines = ls("a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no");
        let tasks = vec![CiteTask { line: 7, no: "2".into(), line_text: "h".into() }];
        let wins = build_windows(&lines, &tasks);
        let r = render_window(&lines, &tasks, &wins[0]);
        assert!(r.contains("◇    8 | h"), "{r}");
        // 窗口首行 = 7-6 = 1（0-based）→ 渲染从第 2 行开始，第 1 行不出现在窗口里
        assert!(r.contains("     2 | b"), "{r}");
        assert!(r.chars().count() < 1200);
    }

    #[test]
    fn apply_cite_resolve_whitelist_and_none() {
        let md = "$$\nx=1\n$$ {#eq:auto-2}\n\n正文 (5) 待判。\n";
        let a = build_arbiter(&ls(md));
        let ops = vec![
            AdjOp::CiteResolve { line: "正文 (5) 待判。".into(), no: "5".into(), key: "eq:auto-2".into(), evidence: String::new() },
            AdjOp::CiteResolve { line: "正文 (5) 待判。".into(), no: "5".into(), key: "none".into(), evidence: String::new() },
        ];
        let r = apply_adj_ops(md, &ops, &a);
        assert!(r.text.contains("(@eq:auto-2)"), "{r:?}");
        assert!(!r.text.contains("(5)"), "{r:?}");
        assert_eq!(r.applied.len(), 1);
        assert_eq!(r.dropped.len(), 1); // none 在白名单检查前就被第二轮判为已改 → 行内找不到 (5)
    }

    #[test]
    fn apply_rejects_key_not_in_whitelist() {
        let md = "正文 (5) 待判。\n";
        let a = build_arbiter(&ls(md));
        let ops = vec![AdjOp::CiteResolve { line: "正文 (5) 待判。".into(), no: "5".into(), key: "eq:auto-9".into(), evidence: String::new() }];
        let r = apply_adj_ops(md, &ops, &a);
        assert_eq!(r.text, md);
        assert_eq!(r.dropped.len(), 1);
    }

    #[test]
    fn apply_eq_label_single_and_multiline() {
        let md = "$$x=1$$\n\n$$\ny=2\n$$\n";
        let a = build_arbiter(&ls(md));
        let ops = vec![
            AdjOp::EqLabel { first_line: "$$x=1$$".into(), no: "3".into(), evidence: String::new() },
            AdjOp::EqLabel { first_line: "y=2".into(), no: "4".into(), evidence: String::new() }, // 锚点为块内行
        ];
        let r = apply_adj_ops(md, &ops, &a);
        assert!(r.text.contains("$$x=1$$ {#eq:auto-3}"), "{r:?}");
        assert!(r.text.lines().any(|l| l.contains("$$ {#eq:auto-4}")), "{r:?}");
        assert_eq!(r.applied.len(), 2, "{:?}", r.dropped);
        // 幂等：重复贴同号被拒
        let ops2 = vec![AdjOp::EqLabel { first_line: "$$x=1$$ {#eq:auto-3}".into(), no: "3".into(), evidence: String::new() }];
        let r2 = apply_adj_ops(&r.text, &ops2, &a);
        assert_eq!(r2.dropped.len(), 1);
    }

    #[test]
    fn apply_merge_split_validated() {
        let md = "Theorem 2.1. 头\n中间行\n定理续\n";
        let a = build_arbiter(&ls(md));
        let ops = vec![
            AdjOp::MergeCandidates { first_line_a: "Theorem 2.1. 头".into(), first_line_b: "定理续".into(), evidence: String::new() },
            AdjOp::SplitCandidate { first_line: "Theorem 2.1. 头".into(), at_line: "中间行".into(), evidence: String::new() },
            AdjOp::SplitCandidate { first_line: "中间行".into(), at_line: "Theorem 2.1. 头".into(), evidence: String::new() },
        ];
        let r = apply_adj_ops(md, &ops, &a);
        assert_eq!(r.applied.len(), 2, "{:?}", r.dropped);
        assert_eq!(r.dropped.len(), 1); // 顺序颠倒的 split
        assert_eq!(r.text, md); // 记账操作不改文
    }

    #[test]
    fn strip_trailing_no_cases() {
        let (b, n) = strip_trailing_no("f(x) = y (2)");
        assert_eq!(b, "f(x) = y");
        assert_eq!(n.as_deref(), Some("2"));
        let (b2, n2) = strip_trailing_no("f(x) = y");
        assert_eq!(b2, "f(x) = y");
        assert!(n2.is_none());
        let (b3, n3) = strip_trailing_no("f(x) = (2)");
        assert_eq!(b3, "f(x) = (2)");
        assert!(n3.is_none()); // 括号前无内容 → 不动（数学括号）
    }
}
