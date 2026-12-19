//! v0.12.9：OCR 质检（阶段 1，桌面专用）——PDF 原生文本 vs 生成的 Markdown。
//! 借鉴 PaperForge-ocr 的「PDF 证据做确定性质检」思路：
//! - 抽 PDF 每页文本（lopdf，纯 Rust，无原生依赖），与 Markdown 分词后比较覆盖率；
//! - 分页锚点对齐、页数一致性、重复行（页眉页脚嫌疑）与结构计数；
//! - 结果写入条目目录隐藏文件 `.rfocr.json`（随 WebDAV 同步，iOS 只读展示）。
//! 默认只诊断、不改文稿。扫描件无文本层时标记 degraded 并跳过覆盖率。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OcrWarning {
    pub code: String,
    pub page: Option<u32>,
    pub detail: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PageCoverage {
    pub page: u32,
    pub ratio: f64,
    pub missing_tokens: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CoverageInfo {
    pub overall: f64,
    pub pages: Vec<PageCoverage>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StructureInfo {
    pub headings: u32,
    pub paragraphs: u32,
    pub formulas: u32,
    pub tables: u32,
    pub figure_captions: u32,
    pub table_captions: u32,
    pub repeated_lines: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfInfo {
    pub pages: u32,
    pub has_text_layer: bool,
    pub text_chars: usize,
    pub filesize: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RawBlock {
    pub page: u32,
    pub id: String,
    /// heading | paragraph | list_item | display_formula | code | table | figure_caption | table_caption | fenced_block
    pub kind: String,
    pub text: String,
    pub order: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlockSummary {
    pub total: u32,
    pub by_kind: HashMap<String, u32>,
}

/// v0.12.10：Provider 原始块（引擎 JSON 里的版面证据，含 bbox）。
/// `space` 标明坐标空间：`page_normalized`（[0,1]，OXR 用 page_size 归一化）
/// 或 `mineru_points`（MinerU content_list 原始坐标，无页尺寸时不参与阅读序）。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBlock {
    pub page: u32,
    pub id: String,
    pub kind: String,
    pub bbox: Option<[f64; 4]>,
    pub space: String,
    pub text: String,
    pub order: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    /// oxr | mineru（空串 = 没有可用的引擎 JSON）
    pub source: String,
    pub source_file: Option<String>,
    pub space: String,
    pub total: u32,
    pub pages: u32,
    pub with_bbox: u32,
    pub by_kind: HashMap<String, u32>,
}

/// v0.12.10：阅读序基线指标（阶段 3 XY-Cut 之前的确定性度量）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrderInfo {
    pub pages_checked: u32,
    pub two_column_pages: u32,
    pub backward_jumps: u32,
    pub backward_pages: u32,
    pub worst_page: Option<u32>,
    pub worst_page_jumps: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OcrHealth {
    pub version: u32,
    pub updated_at: String,
    pub engine: String,
    pub status: String, // ok | warn | fail | degraded
    pub pdf: PdfInfo,
    pub markdown: String,
    pub coverage: CoverageInfo,
    pub structure: StructureInfo,
    #[serde(default)]
    pub blocks: BlockSummary,
    #[serde(default)]
    pub provider: ProviderInfo,
    #[serde(default)]
    pub order: OrderInfo,
    pub raw_blocks_rel: Option<String>,
    #[serde(default)]
    pub provider_blocks_rel: Option<String>,
    pub warnings: Vec<OcrWarning>,
}

const HEALTH_FILE: &str = ".rfocr.json";
const BLOCKS_FILE: &str = ".rfocr.blocks.jsonl";
const PROVIDER_BLOCKS_FILE: &str = ".rfocr.provider.jsonl";

fn dir_of(root: &str, dir_rel: &str) -> Result<PathBuf, String> {
    crate::proj_abs(root, dir_rel)
}

fn pick_pdf(dir: &Path, slug: &str) -> Option<PathBuf> {
    let preferred = [format!("{slug}.pdf"), "original.pdf".into(), "scan.pdf".into(), "note.pdf".into()];
    for name in preferred {
        let p = dir.join(&name);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut pdfs: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().map(|e| e.eq_ignore_ascii_case("pdf")).unwrap_or(false))
        .collect();
    pdfs.sort();
    pdfs.into_iter().next()
}

fn pick_markdown(dir: &Path, slug: &str) -> Option<PathBuf> {
    let preferred = [format!("{slug}.md"), format!("{slug}-fusion.md"), "paper.md".into()];
    for name in preferred {
        let p = dir.join(&name);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut mds: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension().map(|e| e.eq_ignore_ascii_case("md")).unwrap_or(false)
                && !p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(true)
        })
        .collect();
    mds.sort();
    mds.into_iter().next()
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// 归一化分词：拉丁/数字连续串（长度≥2，小写）+ 单个 CJK 字符。
fn tokens(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut run = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() {
            run.push(c.to_ascii_lowercase());
        } else {
            if run.len() >= 2 {
                out.insert(std::mem::take(&mut run));
            } else {
                run.clear();
            }
            if is_cjk(c) {
                out.insert(c.to_string());
            }
        }
    }
    if run.len() >= 2 {
        out.insert(run);
    }
    out
}

fn strip_frontmatter(text: &str) -> &str {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.first().map(|l| l.trim()) == Some("---") {
        if let Some(end) = lines.iter().skip(1).position(|l| l.trim() == "---") {
            let consumed: usize = lines.iter().take(end + 2).map(|l| l.len() + 1).sum();
            return text.get(consumed..).unwrap_or("");
        }
    }
    text
}

/// 按 `<!-- page N of M -->` 切分；无锚点时整篇视为一页。
fn split_pages(body: &str) -> Vec<(u32, String)> {
    let mut pages: Vec<(u32, String)> = Vec::new();
    let mut current_no = 1u32;
    let mut buf = String::new();
    let mut started = false;
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("<!--") && trimmed.contains("page") && trimmed.contains("of") {
            if started && !buf.trim().is_empty() {
                pages.push((current_no, std::mem::take(&mut buf)));
            } else {
                buf.clear();
            }
            if let Some(num) = trimmed
                .split_whitespace()
                .skip_while(|w| *w != "page")
                .nth(1)
                .and_then(|s| s.parse::<u32>().ok())
            {
                current_no = num;
            }
            started = true;
            continue;
        }
        buf.push_str(line);
        buf.push('\n');
    }
    if started {
        if !buf.trim().is_empty() {
            pages.push((current_no, buf));
        }
    } else if !buf.trim().is_empty() {
        // 无分页锚点：整篇按一页计
        pages.push((1, buf));
    }
    pages
}

fn extract_pdf_text(path: &Path) -> Result<(u32, Vec<String>), String> {
    let doc = lopdf::Document::load(path).map_err(|e| format!("读取 PDF 失败：{e}"))?;
    let mut page_numbers: Vec<u32> = doc.get_pages().keys().copied().collect();
    page_numbers.sort_unstable();
    let total = page_numbers.len() as u32;
    let mut texts = Vec::with_capacity(page_numbers.len());
    for num in page_numbers {
        let text = doc.extract_text(&[num]).unwrap_or_default();
        texts.push(text);
    }
    Ok((total, texts))
}

fn analyze_structure(pages: &[(u32, String)]) -> StructureInfo {
    let mut headings = 0u32;
    let mut paragraphs = 0u32;
    let mut formulas = 0u32;
    let mut tables = 0u32;
    let mut figure_captions = 0u32;
    let mut table_captions = 0u32;
    let mut line_counts: HashMap<String, u32> = HashMap::new();
    let page_total = pages.len().max(1) as u32;
    let fig_re = regex::Regex::new(r"(?i)^\s*(figure|fig\.?)\s*\d+").ok();
    let tbl_re = regex::Regex::new(r"(?i)^\s*(table|tab\.?)\s*\d+").ok();
    let table_row_re = regex::Regex::new(r"^\s*\|.*\|\s*$").ok();
    let table_sep_re = regex::Regex::new(r"^\s*\|?[\s:|-]*-{2,}[\s:|-]*\|?\s*$").ok();

    for (_, text) in pages {
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.starts_with('#') {
                headings += 1;
                continue;
            }
            if trimmed.starts_with("$$") || trimmed.starts_with("\\[") || trimmed.contains("\\begin{equation}") {
                formulas += 1;
            }
            if let Some(re) = &table_row_re {
                if re.is_match(line) {
                    if let Some(sep) = &table_sep_re {
                        if sep.is_match(line) {
                            tables += 1;
                        }
                    }
                }
            }
            if !trimmed.starts_with('|') && !trimmed.starts_with("<!--") {
                paragraphs += 1;
            }
            if fig_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                figure_captions += 1;
            }
            if tbl_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                table_captions += 1;
            }
            if trimmed.len() <= 100 && trimmed.len() >= 4 {
                *line_counts.entry(trimmed.to_string()).or_insert(0) += 1;
            }
        }
    }
    let chrome_threshold = ((page_total as f64) * 0.35).ceil() as u32;
    let mut repeated: Vec<(String, u32)> = line_counts
        .into_iter()
        .filter(|(_, n)| *n >= chrome_threshold.max(3))
        .collect();
    repeated.sort_by(|a, b| b.1.cmp(&a.1));
    let repeated_lines: Vec<String> = repeated.into_iter().take(5).map(|(line, n)| format!("{line} ×{n}")).collect();

    StructureInfo {
        headings,
        paragraphs,
        formulas,
        tables,
        figure_captions,
        table_captions,
        repeated_lines,
    }
}

fn is_paragraph_break(trimmed: &str, fig_re: &Option<regex::Regex>, tbl_re: &Option<regex::Regex>) -> bool {
    if trimmed.is_empty() {
        return true;
    }
    let starts_special = trimmed.starts_with('#')
        || trimmed.starts_with("```")
        || trimmed.starts_with("$$")
        || trimmed.starts_with(":::")
        || trimmed.starts_with('|')
        || trimmed.starts_with("- ")
        || trimmed.starts_with("* ")
        || trimmed.starts_with("+ ")
        || trimmed.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) && trimmed.contains(". ");
    starts_special
        || fig_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false)
        || tbl_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false)
}

/// v0.12.9：把最终 Markdown 解析成结构化块 IR（阶段 2 第一切片：页/类型/顺序/文本；
/// bbox 等 Provider 证据待接入引擎 JSON 后补全）。供后续图表配对、阅读序与融合定位使用。
fn parse_blocks(pages: &[(u32, String)]) -> Vec<RawBlock> {
    let fig_re = regex::Regex::new(r"(?i)^\s*(figure|fig\.?)\s*\d+").ok();
    let tbl_re = regex::Regex::new(r"(?i)^\s*(table|tab\.?)\s*\d+").ok();
    let mut out: Vec<RawBlock> = Vec::new();
    for (page, text) in pages {
        let lines: Vec<&str> = text.lines().collect();
        let mut order = 0u32;
        let mut i = 0usize;
        while i < lines.len() {
            let trimmed = lines[i].trim();
            if trimmed.is_empty() {
                i += 1;
                continue;
            }
            let (kind, body, next) = if trimmed.starts_with("```") {
                let mut body = Vec::new();
                let mut j = i + 1;
                while j < lines.len() {
                    if lines[j].trim().starts_with("```") {
                        j += 1;
                        break;
                    }
                    body.push(lines[j]);
                    j += 1;
                }
                ("code", body.join("\n"), j)
            } else if trimmed.starts_with("$$") {
                let single = trimmed.len() > 4 && trimmed[2..].contains("$$");
                if single {
                    let inner = trimmed.trim_matches('$').trim().to_string();
                    ("display_formula", inner, i + 1)
                } else {
                    let mut body = Vec::new();
                    let first = trimmed.trim_start_matches('$').trim();
                    if !first.is_empty() {
                        body.push(first.to_string());
                    }
                    let mut j = i + 1;
                    while j < lines.len() {
                        let t = lines[j].trim();
                        if t.contains("$$") {
                            let before = t.split("$$").next().unwrap_or("").trim();
                            if !before.is_empty() {
                                body.push(before.to_string());
                            }
                            j += 1;
                            break;
                        }
                        body.push(lines[j].to_string());
                        j += 1;
                    }
                    ("display_formula", body.join("\n").trim().to_string(), j)
                }
            } else if trimmed.starts_with(":::") {
                let mut body = vec![trimmed.to_string()];
                let mut j = i + 1;
                while j < lines.len() {
                    body.push(lines[j].to_string());
                    if lines[j].trim() == ":::" {
                        j += 1;
                        break;
                    }
                    j += 1;
                }
                ("fenced_block", body.join("\n").trim().to_string(), j)
            } else if trimmed.starts_with('#') {
                ("heading", trimmed.to_string(), i + 1)
            } else if trimmed.starts_with('|') {
                let mut body = Vec::new();
                let mut j = i;
                while j < lines.len() && lines[j].trim().starts_with('|') {
                    body.push(lines[j].to_string());
                    j += 1;
                }
                ("table", body.join("\n").trim().to_string(), j)
            } else if fig_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                ("figure_caption", trimmed.to_string(), i + 1)
            } else if tbl_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                ("table_caption", trimmed.to_string(), i + 1)
            } else if trimmed.starts_with("- ") || trimmed.starts_with("* ") || trimmed.starts_with("+ ")
                || (trimmed.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) && trimmed.contains(". "))
            {
                ("list_item", trimmed.to_string(), i + 1)
            } else {
                let mut body = Vec::new();
                let mut j = i;
                while j < lines.len() && !is_paragraph_break(lines[j].trim(), &fig_re, &tbl_re) {
                    body.push(lines[j].trim().to_string());
                    j += 1;
                }
                if body.is_empty() {
                    body.push(trimmed.to_string());
                    j = i + 1;
                }
                ("paragraph", body.join(" "), j)
            };
            order += 1;
            out.push(RawBlock {
                page: *page,
                id: format!("p{}-b{}", page, order),
                kind: kind.to_string(),
                text: body,
                order,
            });
            i = next.max(i + 1);
        }
    }
    out
}

fn summarize_blocks(blocks: &[RawBlock]) -> BlockSummary {
    let mut by_kind: HashMap<String, u32> = HashMap::new();
    for block in blocks {
        *by_kind.entry(block.kind.clone()).or_insert(0) += 1;
    }
    BlockSummary {
        total: blocks.len() as u32,
        by_kind,
    }
}

/// 转换时落盘的引擎原始 JSON：`.<slug>.json`（见 engine.rs pdf_convert 产物）。
fn pick_engine_json(dir: &Path, slug: &str) -> Option<PathBuf> {
    let preferred = dir.join(format!(".{slug}.json"));
    if preferred.is_file() {
        return Some(preferred);
    }
    let mut others: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .map(|n| {
                        let n = n.to_string_lossy();
                        n.starts_with('.')
                            && n.ends_with(".json")
                            && !n.starts_with(".rfocr")
                            && !n.ends_with(".rfhl.json")
                            && !n.ends_with(".ocr.json")
                    })
                    .unwrap_or(false)
        })
        .collect();
    others.sort();
    others.into_iter().next()
}

fn parse_bbox(value: &serde_json::Value) -> Option<[f64; 4]> {
    let arr = value.as_array()?;
    let nums: Vec<f64> = arr.iter().filter_map(|v| v.as_f64()).collect();
    let bbox = if nums.len() >= 8 {
        // 多边形顶点 → 外接矩形
        let xs: Vec<f64> = nums.iter().step_by(2).copied().collect();
        let ys: Vec<f64> = nums.iter().skip(1).step_by(2).copied().collect();
        [
            xs.iter().copied().fold(f64::INFINITY, f64::min),
            ys.iter().copied().fold(f64::INFINITY, f64::min),
            xs.iter().copied().fold(f64::NEG_INFINITY, f64::max),
            ys.iter().copied().fold(f64::NEG_INFINITY, f64::max),
        ]
    } else if nums.len() >= 4 {
        [nums[0], nums[1], nums[2], nums[3]]
    } else {
        return None;
    };
    if !(bbox[2] > bbox[0] && bbox[3] > bbox[1]) {
        return None;
    }
    Some(bbox)
}

fn page_dimensions(page: &serde_json::Value) -> Option<(f64, f64)> {
    let size = page.get("page_size")?;
    if let Some(w) = size.get("w").and_then(|v| v.as_f64()) {
        let h = size.get("h").and_then(|v| v.as_f64())?;
        return (w > 0.0 && h > 0.0).then_some((w, h));
    }
    let arr = size.as_array()?;
    let w = arr.first()?.as_f64()?;
    let h = arr.get(1)?.as_f64()?;
    (w > 0.0 && h > 0.0).then_some((w, h))
}

fn normalize_bbox(bbox: [f64; 4], w: f64, h: f64) -> Option<[f64; 4]> {
    let clamp = |v: f64| v.clamp(0.0, 1.0);
    let out = [
        clamp(bbox[0] / w),
        clamp(bbox[1] / h),
        clamp(bbox[2] / w),
        clamp(bbox[3] / h),
    ];
    (out[2] > out[0] && out[3] > out[1]).then_some(out)
}

/// 解析引擎 JSON 为 Provider 原始块。OXR：`data.result.outputs.json.pages[].blocks[]`
/// （有 page_size，bbox 归一化）；MinerU：content_list 数组（`page_idx` + 原始 bbox）。
fn parse_provider_blocks(text: &str) -> Option<(Vec<ProviderBlock>, &'static str, &'static str)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    if let Some(pages) = value
        .pointer("/data/result/outputs/json/pages")
        .and_then(|p| p.as_array())
    {
        let mut out = Vec::new();
        for (index, page) in pages.iter().enumerate() {
            // OXR 的 page_num 为 0 基，统一成与页锚一致的 1 基页码
            let page_no = page
                .get("page_num")
                .and_then(|n| n.as_u64())
                .map(|n| n as u32 + 1)
                .unwrap_or(index as u32 + 1);
            let dims = page_dimensions(page);
            let Some(blocks) = page.get("blocks").and_then(|b| b.as_array()) else {
                continue;
            };
            let mut order = 0u32;
            for block in blocks {
                let content = block
                    .get("content")
                    .and_then(|c| c.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if content.is_empty() {
                    continue;
                }
                order += 1;
                out.push(ProviderBlock {
                    page: page_no,
                    id: format!("p{page_no}-b{order}"),
                    kind: block
                        .get("type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("unknown")
                        .to_string(),
                    bbox: block
                        .get("bbox")
                        .and_then(parse_bbox)
                        .and_then(|bb| dims.and_then(|(w, h)| normalize_bbox(bb, w, h))),
                    space: "page_normalized".into(),
                    text: content.to_string(),
                    order,
                });
            }
        }
        if !out.is_empty() {
            return Some((out, "oxr", "page_normalized"));
        }
    }
    if let Some(items) = value.as_array() {
        let mut out = Vec::new();
        let mut current_page = u32::MAX;
        let mut order = 0u32;
        for item in items {
            let Some(page_idx) = item.get("page_idx").and_then(|v| v.as_u64()) else {
                continue;
            };
            let text = item
                .get("text")
                .and_then(|t| t.as_str())
                .map(str::trim)
                .unwrap_or("");
            if text.is_empty() {
                continue;
            }
            let page_no = page_idx as u32 + 1;
            if page_no != current_page {
                current_page = page_no;
                order = 0;
            }
            order += 1;
            out.push(ProviderBlock {
                page: page_no,
                id: format!("p{page_no}-b{order}"),
                kind: item
                    .get("type")
                    .and_then(|t| t.as_str())
                    .unwrap_or("unknown")
                    .to_string(),
                bbox: item.get("bbox").and_then(parse_bbox),
                space: "mineru_points".into(),
                text: text.to_string(),
                order,
            });
        }
        if !out.is_empty() {
            return Some((out, "mineru", "mineru_points"));
        }
    }
    None
}

/// 阅读序基线：逐页按 bbox 聚类左右栏（区间无重叠且两侧都有块 → 双栏），
/// 再按「栏序 + y 升序」生成期望阅读序，统计 Provider 顺序中的倒退次数。
fn compute_order(blocks: &[ProviderBlock]) -> OrderInfo {
    let mut by_page: std::collections::BTreeMap<u32, Vec<&ProviderBlock>> =
        std::collections::BTreeMap::new();
    for block in blocks {
        if block.bbox.is_some() && block.space == "page_normalized" {
            by_page.entry(block.page).or_default().push(block);
        }
    }
    let mut info = OrderInfo::default();
    for (page, body) in by_page {
        let body: Vec<&ProviderBlock> = body
            .into_iter()
            .filter(|b| b.kind != "header" && b.kind != "footer")
            .collect();
        if body.len() < 3 {
            continue;
        }
        let bbox_of = |b: &ProviderBlock| b.bbox.unwrap();
        let width = |b: &ProviderBlock| {
            let bb = bbox_of(b);
            bb[2] - bb[0]
        };
        let center = |b: &ProviderBlock| {
            let bb = bbox_of(b);
            (bb[0] + bb[2]) / 2.0
        };
        let left: Vec<&ProviderBlock> = body.iter().copied().filter(|b| width(b) <= 0.55 && center(b) < 0.5).collect();
        let right: Vec<&ProviderBlock> = body.iter().copied().filter(|b| width(b) <= 0.55 && center(b) >= 0.5).collect();
        let left_max = left.iter().map(|b| bbox_of(b)[2]).fold(f64::NEG_INFINITY, f64::max);
        let right_min = right.iter().map(|b| bbox_of(b)[0]).fold(f64::INFINITY, f64::min);
        let two_column = left.len() >= 2 && right.len() >= 2 && left_max + 0.02 < right_min;

        info.pages_checked += 1;
        if two_column {
            info.two_column_pages += 1;
        }
        let rank = |b: &ProviderBlock| -> f64 {
            let bb = bbox_of(b);
            let column = if two_column && width(b) <= 0.55 {
                if center(b) < 0.5 {
                    0.0
                } else {
                    1.0
                }
            } else {
                0.0
            };
            column * 1000.0 + bb[1]
        };
        // 双栏页里横跨两栏的块（标题/整栏表格）不参与期望序，避免误报
        let seq: Vec<f64> = body
            .iter()
            .filter(|b| !(two_column && width(b) > 0.55))
            .map(|b| rank(b))
            .collect();
        let mut page_jumps = 0u32;
        for pair in seq.windows(2) {
            if pair[1] < pair[0] - 0.01 {
                page_jumps += 1;
            }
        }
        if page_jumps > 0 {
            info.backward_jumps += page_jumps;
            info.backward_pages += 1;
            if page_jumps > info.worst_page_jumps {
                info.worst_page_jumps = page_jumps;
                info.worst_page = Some(page);
            }
        }
    }
    info
}

fn summarize_provider(blocks: &[ProviderBlock], source: &str, space: &str, file: Option<String>) -> ProviderInfo {
    let mut by_kind: HashMap<String, u32> = HashMap::new();
    let mut pages: HashSet<u32> = HashSet::new();
    let mut with_bbox = 0u32;
    for block in blocks {
        *by_kind.entry(block.kind.clone()).or_insert(0) += 1;
        pages.insert(block.page);
        if block.bbox.is_some() {
            with_bbox += 1;
        }
    }
    ProviderInfo {
        source: source.to_string(),
        source_file: file,
        space: space.to_string(),
        total: blocks.len() as u32,
        pages: pages.len() as u32,
        with_bbox,
        by_kind,
    }
}

/// 审计 literature/<slug>：写 `.rfocr.json` 并返回结果。
pub fn audit(root: &str, dir_rel: &str) -> Result<OcrHealth, String> {
    let dir = dir_of(root, dir_rel)?;
    if !dir.is_dir() {
        return Err(format!("条目目录不存在：{dir_rel}"));
    }
    let slug = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let pdf_path = pick_pdf(&dir, &slug).ok_or_else(|| "条目目录里没有 PDF".to_string())?;
    let md_path = pick_markdown(&dir, &slug).ok_or_else(|| "条目目录里没有 Markdown".to_string())?;

    let markdown_text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let body = strip_frontmatter(&markdown_text);
    let md_pages = split_pages(body);
    let (pdf_total, pdf_page_texts) = extract_pdf_text(&pdf_path)?;
    let pdf_text_chars: usize = pdf_page_texts.iter().map(|t| t.chars().count()).sum();
    let has_text_layer = pdf_text_chars >= 50;

    let mut warnings: Vec<OcrWarning> = Vec::new();
    let mut coverage_pages: Vec<PageCoverage> = Vec::new();
    let mut overall_ratio = 1.0f64;

    if has_text_layer {
        // v0.12.9：合并页只省略边界、不重编号——页数一致性用「Markdown 最大页号」判断，
        // 而不是锚点个数（否则合法的合并页会被误报为丢页）。
        let md_max_page = md_pages.iter().map(|(n, _)| *n).max().unwrap_or(0);
        if pdf_total > 0 && md_max_page > 0 && pdf_total != md_max_page {
            warnings.push(OcrWarning {
                code: "page_count_mismatch".into(),
                page: None,
                detail: format!("PDF {} 页，Markdown 最大页号 {}", pdf_total, md_max_page),
            });
        }
        let mut all_pdf: HashSet<String> = HashSet::new();
        let mut all_md: HashSet<String> = HashSet::new();
        let md_by_page: HashMap<u32, &String> = md_pages.iter().map(|(n, t)| (*n, t)).collect();
        for (idx, pdf_text) in pdf_page_texts.iter().enumerate() {
            let page_no = (idx + 1) as u32;
            let pdf_tokens = tokens(pdf_text);
            if pdf_tokens.is_empty() {
                continue;
            }
            let md_text = md_by_page.get(&page_no).map(|s| s.as_str()).unwrap_or("");
            let md_tokens = tokens(md_text);
            let missing = pdf_tokens.difference(&md_tokens).count();
            let ratio = 1.0 - (missing as f64 / pdf_tokens.len() as f64);
            coverage_pages.push(PageCoverage {
                page: page_no,
                ratio: (ratio * 1000.0).round() / 1000.0,
                missing_tokens: missing as u32,
            });
            all_pdf.extend(pdf_tokens);
            all_md.extend(md_tokens);
        }
        if !all_pdf.is_empty() {
            let missing = all_pdf.difference(&all_md).count();
            overall_ratio = (1.0 - missing as f64 / all_pdf.len() as f64).clamp(0.0, 1.0);
        }
        if overall_ratio < 0.85 {
            warnings.push(OcrWarning {
                code: "low_text_coverage".into(),
                page: None,
                detail: format!("Markdown 对 PDF 文本覆盖率 {:.1}%（阈值 85%）", overall_ratio * 100.0),
            });
        }
        let worst = coverage_pages
            .iter()
            .filter(|p| p.ratio < 0.7)
            .max_by(|a, b| a.missing_tokens.cmp(&b.missing_tokens));
        if let Some(p) = worst {
            warnings.push(OcrWarning {
                code: "page_low_coverage".into(),
                page: Some(p.page),
                detail: format!("第 {} 页覆盖率 {:.0}%（缺 {} 个词）", p.page, p.ratio * 100.0, p.missing_tokens),
            });
        }
    } else {
        warnings.push(OcrWarning {
            code: "no_text_layer".into(),
            page: None,
            detail: "PDF 无可用文本层（扫描件），已跳过覆盖率检查".into(),
        });
    }

    let structure = analyze_structure(&md_pages);
    // v0.12.9 阶段 2 切片：结构化块 IR（页/类型/顺序/文本）写入 .rfocr.blocks.jsonl
    let blocks = parse_blocks(&md_pages);
    let block_summary = summarize_blocks(&blocks);
    let raw_blocks_rel = if blocks.is_empty() {
        None
    } else {
        let mut lines = String::new();
        for block in &blocks {
            if let Ok(line) = serde_json::to_string(block) {
                lines.push_str(&line);
                lines.push('\n');
            }
        }
        if let Err(e) = fs::write(dir.join(BLOCKS_FILE), lines) {
            warnings.push(OcrWarning {
                code: "blocks_write_failed".into(),
                page: None,
                detail: format!("写块 IR 失败：{e}"),
            });
        }
        Some(BLOCKS_FILE.to_string())
    };
    if !structure.repeated_lines.is_empty() {
        warnings.push(OcrWarning {
            code: "repeated_lines".into(),
            page: None,
            detail: format!("疑似页眉/页脚重复行：{}", structure.repeated_lines.join("；")),
        });
    }

    // v0.12.10 阶段 2 第二切片：Provider 原始块（含 bbox）+ 阅读序基线。
    // 只读诊断：读取转换时落盘的引擎 JSON，写 `.rfocr.provider.jsonl`，不改文稿。
    let mut provider = ProviderInfo::default();
    let mut order = OrderInfo::default();
    let mut provider_blocks_rel: Option<String> = None;
    if let Some(engine_path) = pick_engine_json(&dir, &slug) {
        let source_file = engine_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string());
        if let Ok(engine_text) = fs::read_to_string(&engine_path) {
            if let Some((blocks, source, space)) = parse_provider_blocks(&engine_text) {
                provider = summarize_provider(&blocks, source, space, source_file);
                if space == "page_normalized" {
                    order = compute_order(&blocks);
                }
                let mut lines = String::new();
                for block in &blocks {
                    if let Ok(line) = serde_json::to_string(block) {
                        lines.push_str(&line);
                        lines.push('\n');
                    }
                }
                match fs::write(dir.join(PROVIDER_BLOCKS_FILE), lines) {
                    Ok(()) => provider_blocks_rel = Some(PROVIDER_BLOCKS_FILE.to_string()),
                    Err(e) => warnings.push(OcrWarning {
                        code: "provider_blocks_write_failed".into(),
                        page: None,
                        detail: format!("写 Provider 块失败：{e}"),
                    }),
                }
                if order.backward_jumps > 0 {
                    warnings.push(OcrWarning {
                        code: "reading_order_backward".into(),
                        page: order.worst_page,
                        detail: format!(
                            "{} 个检查页中 {} 处块顺序倒退（双栏页 {}，最严重第 {} 页 {} 处）",
                            order.pages_checked,
                            order.backward_jumps,
                            order.two_column_pages,
                            order.worst_page.unwrap_or(0),
                            order.worst_page_jumps
                        ),
                    });
                }
            }
        }
    }

    let status = if md_pages.is_empty() || (pdf_total > 0 && md_pages.is_empty()) {
        "fail"
    } else if !has_text_layer {
        "degraded"
    } else if warnings.iter().any(|w| w.code == "page_count_mismatch") || overall_ratio < 0.6 {
        "fail"
    } else if !warnings.is_empty() {
        "warn"
    } else {
        "ok"
    };

    let health = OcrHealth {
        version: 2,
        updated_at: chrono::Local::now().to_rfc3339(),
        engine: "auto".into(),
        status: status.into(),
        pdf: PdfInfo {
            pages: pdf_total,
            has_text_layer,
            text_chars: pdf_text_chars,
            filesize: fs::metadata(&pdf_path).map(|m| m.len()).unwrap_or(0),
        },
        markdown: md_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        coverage: CoverageInfo {
            overall: (overall_ratio * 1000.0).round() / 1000.0,
            pages: coverage_pages,
        },
        structure,
        blocks: block_summary,
        provider,
        order,
        raw_blocks_rel,
        provider_blocks_rel,
        warnings,
    };

    let health_path = dir.join(HEALTH_FILE);
    let json = serde_json::to_string_pretty(&health).map_err(|e| e.to_string())?;
    fs::write(&health_path, json).map_err(|e| format!("写质检报告失败：{e}"))?;
    Ok(health)
}

/// 读取已有质检报告（不存在返回 None）。
pub fn read(root: &str, dir_rel: &str) -> Result<Option<OcrHealth>, String> {
    let dir = dir_of(root, dir_rel)?;
    let path = dir.join(HEALTH_FILE);
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读取质检报告失败：{e}"))?;
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|e| format!("解析质检报告失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_keep_words_and_cjk() {
        let t = tokens("Hamiltonian 系统 1991, $H=0$");
        assert!(t.contains("hamiltonian"));
        assert!(t.contains("1991"));
        assert!(t.contains("系"));
        assert!(t.contains("统"));
    }

    #[test]
    fn split_pages_follows_anchors() {
        let body = "a\n<!-- page 1 of 2 -->\nb\n<!-- page 2 of 2 -->\nc\n";
        let pages = split_pages(body);
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].0, 1);
        assert_eq!(pages[1].0, 2);
    }

    #[test]
    fn parse_blocks_classifies_markdown() {
        let body = "<!-- page 1 of 1 -->\n# Title\n\npara one\nline two\n\n$$\nx+y\n$$\n\nFigure 1 caption\n\n| a | b |\n| --- | --- |\n";
        let pages = split_pages(body);
        let blocks = parse_blocks(&pages);
        let kinds: Vec<&str> = blocks.iter().map(|b| b.kind.as_str()).collect();
        assert!(kinds.contains(&"heading"), "{kinds:?}");
        assert!(kinds.contains(&"paragraph"), "{kinds:?}");
        assert!(kinds.contains(&"display_formula"), "{kinds:?}");
        assert!(kinds.contains(&"figure_caption"), "{kinds:?}");
        assert!(kinds.contains(&"table"), "{kinds:?}");
        let para = blocks.iter().find(|b| b.kind == "paragraph").unwrap();
        assert!(para.text.contains("para one line two"), "{}", para.text);
    }

    #[test]
    fn provider_blocks_parse_oxr_with_normalized_bbox() {
        let json = r#"{"data":{"result":{"outputs":{"json":{"pages":[
          {"page_num":1,"page_size":{"w":1000,"h":2000},"blocks":[
            {"type":"header","bbox":[0,0,1000,40],"content":"running head"},
            {"type":"text","bbox":[100,200,400,260],"content":"left col"},
            {"type":"text","bbox":[600,180,900,240],"content":"right col"}
          ]}
        ]}}}}}"#;
        let (blocks, source, space) = parse_provider_blocks(json).unwrap();
        assert_eq!(source, "oxr");
        assert_eq!(space, "page_normalized");
        assert_eq!(blocks.len(), 3);
        let b = &blocks[1];
        assert_eq!(b.page, 2);
        assert_eq!(b.kind, "text");
        let bb = b.bbox.unwrap();
        assert!((bb[0] - 0.1).abs() < 1e-9, "{bb:?}");
        assert!((bb[3] - 0.13).abs() < 1e-9, "{bb:?}");
    }

    #[test]
    fn provider_blocks_parse_mineru_with_raw_bbox() {
        let json = r#"[{"type":"text","text":"a","page_idx":0,"bbox":[10,20,30,40]},
                        {"type":"title","text":"b","page_idx":1,"bbox":[1,2,3,4]}]"#;
        let (blocks, source, space) = parse_provider_blocks(json).unwrap();
        assert_eq!(source, "mineru");
        assert_eq!(space, "mineru_points");
        assert_eq!(blocks[1].page, 2);
        assert_eq!(blocks[0].bbox, Some([10.0, 20.0, 30.0, 40.0]));
        assert_eq!(compute_order(&blocks).pages_checked, 0);
    }

    fn pb(page: u32, order: u32, x0: f64, y0: f64, x1: f64, y1: f64) -> ProviderBlock {
        ProviderBlock {
            page,
            id: format!("p{page}-b{order}"),
            kind: "text".into(),
            bbox: Some([x0, y0, x1, y1]),
            space: "page_normalized".into(),
            text: "t".into(),
            order,
        }
    }

    #[test]
    fn order_metrics_flag_interleaved_columns() {
        let column_major = vec![
            pb(1, 1, 0.05, 0.10, 0.45, 0.15),
            pb(1, 2, 0.05, 0.30, 0.45, 0.35),
            pb(1, 3, 0.55, 0.10, 0.95, 0.15),
            pb(1, 4, 0.55, 0.30, 0.95, 0.35),
        ];
        let clean = compute_order(&column_major);
        assert_eq!(clean.pages_checked, 1);
        assert_eq!(clean.two_column_pages, 1);
        assert_eq!(clean.backward_jumps, 0, "{clean:?}");

        let interleaved = vec![
            pb(1, 1, 0.05, 0.10, 0.45, 0.15),
            pb(1, 2, 0.55, 0.10, 0.95, 0.15),
            pb(1, 3, 0.05, 0.30, 0.45, 0.35),
            pb(1, 4, 0.55, 0.30, 0.95, 0.35),
        ];
        let jumped = compute_order(&interleaved);
        assert!(jumped.backward_jumps > 0, "{jumped:?}");
        assert_eq!(jumped.worst_page, Some(1));
    }

    #[test]
    fn order_metrics_flag_y_regression_in_single_column() {
        let blocks = vec![
            pb(1, 1, 0.1, 0.50, 0.9, 0.55),
            pb(1, 2, 0.1, 0.20, 0.9, 0.25),
            pb(1, 3, 0.1, 0.60, 0.9, 0.65),
        ];
        let order = compute_order(&blocks);
        assert_eq!(order.two_column_pages, 0);
        assert_eq!(order.backward_jumps, 1);
        assert_eq!(order.backward_pages, 1);
    }
    /// RF_OCR_TEST_ROOT=<项目根> RF_OCR_TEST_DIR=literature/<slug> cargo test audit_real_sample -- --ignored --nocapture
    #[test]
    #[ignore]
    fn audit_real_sample() {
        let Ok(root) = std::env::var("RF_OCR_TEST_ROOT") else { return };
        let dir = std::env::var("RF_OCR_TEST_DIR").unwrap_or_else(|_| "literature/sample".into());
        let health = audit(&root, &dir).expect("audit");
        println!("{}", serde_json::to_string_pretty(&health).unwrap());
        if let Ok(dir_path) = dir_of(&root, &dir) {
            let slug = dir_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if let Some(pdf) = pick_pdf(&dir_path, &slug) {
                if let Ok((_, texts)) = extract_pdf_text(&pdf) {
                    let sample: String = texts.first().map(|t| t.chars().take(400).collect()).unwrap_or_default();
                    println!("--- PDF page1 sample ---\n{sample}");
                    println!("--- PDF page starts ---");
                    for (i, t) in texts.iter().enumerate() {
                        let first: String = t.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(70).collect();
                        println!("p{:02}: {}", i + 1, first);
                    }
                    if let Ok(md) = fs::read_to_string(dir_path.join(format!("{slug}.md"))) {
                        let pages = split_pages(strip_frontmatter(&md));
                        println!("--- MD pages: {} ---", pages.len());
                        println!("--- MD page starts ---");
                        for (no, body) in &pages {
                            let first: String = body.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(70).collect();
                            println!("m{:02}: {}", no, first);
                        }
                        if let Some((_, body)) = pages.first() {
                            println!("--- MD page1 sample ---\n{}", body.chars().take(400).collect::<String>());
                            let pt = tokens(&texts[0]);
                            let mt = tokens(body);
                            println!("pdf tokens={} md tokens={} inter={}", pt.len(), mt.len(), pt.intersection(&mt).count());
                        }
                    }
                }
            }
        }
        assert!(health.pdf.pages > 0);
    }
}