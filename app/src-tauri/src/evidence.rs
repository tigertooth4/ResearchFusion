//! P1：OCR 证据对齐 —— OXR JSON 的页/块结构映射回 Markdown 行。
//!
//! 为什么需要：环境围栏的置信度不该只看 Markdown 文本形态（"Theorem 2.1." 可能是
//! 正文里的一句反事实假设）。OXR 给的块类型（interline_equation / text / title…）
//! 和物理页码是独立证据源——块类型说「这是独行公式」比正则猜「这行像公式」可靠得多。
//!
//! 对齐策略与分页 v2（engine.rs insert_page_anchors）一致：
//!   - 块按阅读顺序、forward-only 游标定位（不允许回退，防 earlier 块误吃后文）；
//!   - 宽松归一化（抹空白/弯引号/破折号/ASCII 大小写）后取前 24 字符做 needle；
//!   - 块过滤沿用 v2 规则：header/footer 类型、纯数字（≤3 位，页码）、≥2 页重复块
//!     （跑动页眉）一律不进候选；
//!   - 定位失败的块不报错、不回退——该行证据为空（None），消费方按「无证据」降级处理。

use std::collections::{BTreeMap, HashMap, HashSet};

/// 行级证据（与 Markdown 行一一对应，按行号索引）
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LineEvidence {
    /// 物理页码（1-based）；未定位 → None
    pub page: Option<usize>,
    /// OXR 块类型：text / interline_equation / inline_equation / title / image …
    pub block_type: Option<String>,
    /// 该页内过滤后块序号（阅读顺序，跨页断块重建用）
    pub block_idx: usize,
}

impl LineEvidence {
    /// 该行属于 display 公式块（OXR 亲口说的，不靠猜）
    pub fn is_display_math(&self) -> bool {
        matches!(self.block_type.as_deref(), Some("interline_equation") | Some("display_equation"))
    }
    pub fn has_evidence(&self) -> bool {
        self.page.is_some()
    }
}

/// 证据表 + 定位统计（诊断日志用）
#[derive(Debug)]
pub struct EvidenceTable {
    pub lines: Vec<LineEvidence>,
    pub blocks_total: usize,
    pub blocks_located: usize,
}

impl EvidenceTable {
    /// 行号（0-based）→ 证据
    pub fn get(&self, line: usize) -> Option<&LineEvidence> {
        self.lines.get(line)
    }
    /// 统计某证据类型的行数（日志用）
    pub fn count_display_math_lines(&self) -> usize {
        self.lines.iter().filter(|l| l.is_display_math()).count()
    }
}

/// 宽松归一化（engine.rs norm_loose 的本地副本——1:1 字符映射，计数不变）
fn norm_loose(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '‘' | '’' | '‚' | '‛' | '′' => '\'',
            '“' | '”' | '„' | '‟' => '"',
            '–' | '—' | '−' | '‐' | '‑' | '‒' | '―' => '-',
            '…' => '.',
            c if c.is_ascii_uppercase() => c.to_ascii_lowercase(),
            _ => c,
        })
        .collect()
}

/// 每个块的内部表示
struct RawBlock {
    page: usize,
    #[allow(dead_code)]
    idx_in_page: usize,
    btype: String,
    content: String,
}

/// 主入口：md 文本 + OXR JSON 文本 → 证据表。JSON 结构不符（非 OXR）返回 None。
pub fn build_evidence(md: &str, engine_json: &str) -> Option<EvidenceTable> {
    let data: serde_json::Value = serde_json::from_str(engine_json).ok()?;
    let pages = data
        .pointer("/data/result/outputs/json/pages")
        .and_then(|v| v.as_array())?;
    if pages.len() < 1 {
        return None;
    }

    // —— 收集全部块 ——
    let mut raw: Vec<RawBlock> = Vec::new();
    for (pi, page) in pages.iter().enumerate() {
        let blocks = page.pointer("/blocks").and_then(|b| b.as_array());
        let Some(blocks) = blocks else { continue };
        for (bi, b) in blocks.iter().enumerate() {
            let btype = b.pointer("/type").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let Some(content) = b
                .pointer("/content")
                .and_then(|c| c.as_str())
                .map(str::trim)
                .filter(|c| !c.is_empty())
            else {
                continue;
            };
            raw.push(RawBlock { page: pi + 1, idx_in_page: bi, btype, content: content.to_string() });
        }
    }

    // —— 过滤（分页 v2 同款规则） ——
    // 1) header/footer 类型；2) 纯数字（≤3 位）页码；3) ≥2 页重复块（跑动页眉）
    let mut page_of_text: HashMap<&str, HashSet<usize>> = HashMap::new();
    for rb in &raw {
        page_of_text.entry(rb.content.as_str()).or_default().insert(rb.page);
    }
    // 拥有化后再 move raw：page_of_text 借用了 raw，直接 into_iter 会 E0505
    let repeated: HashSet<String> = page_of_text
        .iter()
        .filter(|(_, ps)| ps.len() >= 2)
        .map(|(t, _)| t.to_string())
        .collect();
    drop(page_of_text);
    let filtered: Vec<RawBlock> = raw
        .into_iter()
        .filter(|rb| {
            if rb.btype == "header" || rb.btype == "footer" {
                return false;
            }
            if rb.content.chars().all(|c| c.is_ascii_digit()) && rb.content.len() <= 3 {
                return false;
            }
            if repeated.contains(rb.content.as_str()) {
                return false;
            }
            true
        })
        .collect();
    let blocks_total = filtered.len();

    // —— 行起始偏移表（md 偏移 → 行号） ——
    let mut line_starts: Vec<usize> = vec![0];
    for (i, b) in md.as_bytes().iter().enumerate() {
        if *b == b'\n' {
            line_starts.push(i + 1);
        }
    }
    let line_of_offset = |off: usize| -> usize {
        match line_starts.binary_search(&off) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        }
    };

    // —— forward-only 定位 ——
    let mut lines = vec![LineEvidence::default(); line_starts.len()];
    let mut cursor = 0usize; // md 字节偏移
    let mut located = 0usize;
    // 每页过滤后块序号重排（供跨页断块判断）
    let mut idx_by_page: BTreeMap<usize, usize> = BTreeMap::new();
    for rb in &filtered {
        let c = idx_by_page.entry(rb.page).or_insert(0);
        let idx = *c;
        *c += 1;

        let needle = norm_loose(&rb.content);
        let head: String = needle.chars().take(24).collect();
        if head.is_empty() {
            continue;
        }
        // needle 在原 md（cursor 之后）里找：先归一化 hay 再映射回字节偏移
        let hay = norm_loose(&md[cursor..]);
        let Some(rel_chars) = hay.find(&head).map(|b| hay[..b].chars().count()) else {
            continue;
        };
        let mut count = 0usize;
        let mut start_abs = None;
        for (i, ch) in md[cursor..].char_indices() {
            if ch.is_whitespace() {
                continue;
            }
            if count == rel_chars {
                start_abs = Some(cursor + i);
                break;
            }
            count += 1;
        }
        let Some(start) = start_abs else { continue };
        // 块跨度：以非空白字符数近似（norm_loose 是 1:1 映射）
        let span_chars = rb.content.chars().filter(|c| !c.is_whitespace()).count().max(1);
        let start_line = line_of_offset(start);
        // 行内前进 span_chars 个非空白字符估算结束行
        let mut end_line = start_line;
        let mut remaining = span_chars;
        for (li, &ls) in line_starts.iter().enumerate().skip(start_line) {
            let le = line_starts.get(li + 1).copied().unwrap_or(md.len());
            let non_ws = md[ls..le.min(md.len())].chars().filter(|c| !c.is_whitespace()).count();
            if remaining <= non_ws {
                end_line = li;
                break;
            }
            remaining -= non_ws;
            end_line = li;
        }
        for li in start_line..=end_line.min(lines.len().saturating_sub(1)) {
            // 后定位的块不覆盖已有证据（防重复块误标）
            if lines[li].page.is_none() {
                lines[li] = LineEvidence {
                    page: Some(rb.page),
                    block_type: Some(rb.btype.clone()),
                    block_idx: idx,
                };
            }
        }
        // 游标前进到块尾（按字符位置近似：起始 + 块原文长度，防下一块误命中本块内部）
        cursor = (start + rb.content.len()).min(md.len());
        located += 1;
    }

    Some(EvidenceTable { lines, blocks_total, blocks_located: located })
}

// ============================== 测试 ==============================

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造最小 OXR JSON：pages[].blocks[].type/content
    fn oxr(pages: &[&[(&str, &str)]]) -> String {
        let ps: Vec<serde_json::Value> = pages
            .iter()
            .map(|blocks| {
                let bs: Vec<serde_json::Value> = blocks
                    .iter()
                    .map(|(t, c)| serde_json::json!({"type": t, "content": c}))
                    .collect();
                serde_json::json!({"blocks": bs})
            })
            .collect();
        serde_json::json!({"data": {"result": {"outputs": {"json": {"pages": ps}}}}}).to_string()
    }

    #[test]
    fn aligns_blocks_to_lines_with_page_and_type() {
        let json = oxr(&[
            &[("text", "第一段 alpha 内容"), ("interline_equation", "f(x) = y"), ("text", "第二段 gamma")],
            &[("text", "第二页开头 delta"), ("interline_equation", "g(t) = z")],
        ]);
        let md = "第一段 alpha 内容\n\n$$f(x) = y$$\n(2)\n\n第二段 gamma\n\n<!-- page 2 of 2 -->\n\n第二页开头 delta\n\n$$g(t) = z$$\n";
        let ev = build_evidence(md, &json).expect("应产出证据表");
        assert_eq!(ev.blocks_total, 5);
        assert_eq!(ev.blocks_located, 5);
        // 第一页文本块
        assert_eq!(ev.get(0).and_then(|l| l.page), Some(1));
        assert_eq!(ev.get(0).and_then(|l| l.block_type.as_deref()), Some("text"));
        // display 公式块（含编号行）
        assert!(ev.get(2).map(|l| l.is_display_math()).unwrap_or(false), "{:?}", ev.get(2));
        assert_eq!(ev.get(2).and_then(|l| l.page), Some(1));
        // 第二页文本块
        assert_eq!(ev.get(9).and_then(|l| l.page), Some(2));
        assert_eq!(ev.get(9).and_then(|l| l.block_type.as_deref()), Some("text"));
        assert!(ev.count_display_math_lines() >= 2);
    }

    #[test]
    fn filters_running_heads_and_page_numbers() {
        let json = oxr(&[
            &[("text", "A SOLUTION TO CONJECTURE"), ("text", "2"), ("text", "正文第一页 alpha")],
            &[("header", "A SOLUTION TO CONJECTURE"), ("text", "正文第二页 beta")],
        ]);
        let md = "标题\n\n<!-- page 2 of 2 -->\n\n正文第一页 alpha 然后足够长的内容行\n\n正文第二页 beta 同样足够长的内容行\n";
        let ev = build_evidence(md, &json).expect("应产出证据表");
        // "A SOLUTION TO CONJECTURE" 出现 2 页 → 被过滤；"2" 纯数字 → 被过滤
        assert_eq!(ev.blocks_total, 2);
    }

    #[test]
    fn forward_only_cursor_no_backtrack() {
        // 两个内容相同的块：第二个不应回退命中第一个
        let json = oxr(&[
            &[("text", "重复句 omega"), ("text", "中间内容 iota"), ("text", "重复句 omega")],
        ]);
        let md = "重复句 omega\n\n中间内容 iota\n\n后面重复句 omega 结尾\n";
        let ev = build_evidence(md, &json).expect("应产出证据表");
        let paged: Vec<usize> = ev.lines.iter().enumerate().filter(|(_, l)| l.page.is_some()).map(|(i, _)| i).collect();
        assert!(paged.contains(&0) && paged.contains(&2) && paged.contains(&4), "{paged:?}");
    }

    #[test]
    fn non_oxr_json_returns_none() {
        assert!(build_evidence("x", "{}").is_none());
        assert!(build_evidence("x", "{\"data\":{\"result\":{}}}").is_none());
    }

    #[test]
    fn unlocatable_blocks_leave_no_evidence() {
        // md 与 JSON 完全无关：全部块定位失败，行证据为空但不报错
        let json = oxr(&[&[("text", "完全不存在的文本 zzzqqq")], &[("text", "另一段不存在的 yyy")]]);
        let ev = build_evidence("实际内容一\n\n实际内容二\n", &json).expect("应产出证据表");
        assert_eq!(ev.blocks_located, 0);
        assert!(ev.lines.iter().all(|l| l.page.is_none()));
    }
}
