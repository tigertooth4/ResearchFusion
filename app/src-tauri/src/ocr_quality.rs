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

/// v0.12.11 阶段 3：图表 caption 所有权台账——每个图片/表格最多一个图注，
/// 未配对图注必须显式上报，不得静默丢失。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CaptionBrief {
    pub kind: String,
    pub label: Option<u32>,
    pub page: u32,
    pub block: String,
    pub reason: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CaptionInfo {
    /// provider | markdown（配对证据来源）
    pub source: String,
    pub figures: u32,
    pub tables: u32,
    pub matched: u32,
    pub unmatched: Vec<CaptionBrief>,
    pub duplicate_labels: Vec<String>,
    pub missing_numbers: Vec<String>,
    pub objects: u32,
    pub objects_without_caption: u32,
}

/// v0.12.11 阶段 3：页眉/页脚证据（Provider header/footer 块 + 最终稿残留检查）。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeInfo {
    pub header_footer_blocks: u32,
    pub repeated: Vec<String>,
    pub leftovers: Vec<String>,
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
    #[serde(default)]
    pub captions: CaptionInfo,
    #[serde(default)]
    pub chrome: ChromeInfo,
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
    // v0.13.29：OCR/转换原稿统一为 <slug>-orig.md；旧布局转换稿占 <slug>.md，回退兼容。
    let preferred = [format!("{slug}-orig.md"), format!("{slug}.md"), format!("{slug}-fusion.md"), "paper.md".into()];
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
            if trimmed.starts_with("<table") {
                tables += 1;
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
            if !trimmed.starts_with('|')
                && !trimmed.starts_with("<!--")
                && !trimmed.starts_with('<')
                && !trimmed.starts_with("![")
            {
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
        || trimmed.starts_with("![")
        || trimmed.starts_with("<img")
        || trimmed.starts_with("<table")
        || trimmed.starts_with("<figure")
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
            } else if trimmed.starts_with("<table") {
                let mut body = vec![trimmed.to_string()];
                let mut j = i + 1;
                if !trimmed.contains("</table>") {
                    while j < lines.len() {
                        body.push(lines[j].to_string());
                        let done = lines[j].contains("</table>");
                        j += 1;
                        if done {
                            break;
                        }
                    }
                }
                ("table", body.join("\n").trim().to_string(), j)
            } else if trimmed.starts_with("<figure") || trimmed.starts_with("<img") {
                let mut body = vec![trimmed.to_string()];
                let mut j = i + 1;
                if trimmed.starts_with("<figure") && !trimmed.contains("</figure>") {
                    while j < lines.len() {
                        body.push(lines[j].to_string());
                        let done = lines[j].contains("</figure>");
                        j += 1;
                        if done {
                            break;
                        }
                    }
                }
                ("image", body.join("\n").trim().to_string(), j)
            } else if fig_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                ("figure_caption", trimmed.to_string(), i + 1)
            } else if tbl_re.as_ref().map(|r| r.is_match(trimmed)).unwrap_or(false) {
                ("table_caption", trimmed.to_string(), i + 1)
            } else if trimmed.starts_with("![") {
                ("image", trimmed.to_string(), i + 1)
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
pub(crate) fn parse_provider_blocks(text: &str) -> Option<(Vec<ProviderBlock>, &'static str, &'static str)> {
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

/// v0.13.3：把引擎 ProviderBlock 的 bbox 写成原页灯箱直接消费的 `layout.json`。
///
/// 桌面转换结束时、以及对存量文献跑 OCR 质检时调用。只写有坐标的块；坐标统一为
/// 页面左上角原点的 0..1 归一化值。MinerU content_list 的 bbox 是 0..1000 的
/// 点坐标，没有页尺寸可靠反推，沿用 `originalPage.ts` 的既定约定按 1000 归一化。
pub fn write_layout_sidecar(
    dir: &Path,
    blocks: &[ProviderBlock],
    source: &str,
    space: &str,
) -> Result<Option<usize>, String> {
    let scale = if space.contains("normalized") { 1.0 } else { 1000.0 };
    let mut by_id = serde_json::Map::new();
    for b in blocks {
        let Some(bb) = b.bbox else { continue };
        let clamp = |v: f64| (v / scale).clamp(0.0, 1.0);
        let norm = [clamp(bb[0]), clamp(bb[1]), clamp(bb[2]), clamp(bb[3])];
        if !(norm[2] > norm[0] && norm[3] > norm[1]) {
            continue;
        }
        by_id.insert(
            b.id.clone(),
            serde_json::json!({
                "page": b.page,
                "box": norm,
                "text": b.text,
                "kind": b.kind,
            }),
        );
    }
    if by_id.is_empty() {
        return Ok(None);
    }
    let layout = serde_json::json!({
        "version": 1,
        "source": source,
        "blocks": by_id,
    });
    let path = dir.join("layout.json");
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&tmp, serde_json::to_string(&layout).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写 layout.json 失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| format!("替换 layout.json 失败：{e}"))?;
    Ok(Some(blocks.iter().filter(|b| b.bbox.is_some()).count()))
}

/// v0.12.13：XY-Cut 阅读序——在空白最宽处递归横/竖切分（标题等跨栏块会阻断竖切），
/// 叶节点按 y 升序。返回（期望阅读序的块下标, 是否出现过竖切/双栏）。
const XY_GAP_X: f64 = 0.015;
const XY_GAP_Y: f64 = 0.008;

/// 在区间集合里找最宽的空白（返回 gap 与切分坐标）
fn widest_span_gap(mut spans: Vec<(f64, f64)>, min_gap: f64) -> Option<(f64, f64)> {
    if spans.len() < 2 {
        return None;
    }
    spans.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut max_end = spans[0].1;
    let mut best: Option<(f64, f64)> = None;
    for &(start, end) in spans.iter().skip(1) {
        let gap = start - max_end;
        if gap >= min_gap && best.map(|(bg, _)| gap > bg).unwrap_or(true) {
            best = Some((gap, (max_end + start) / 2.0));
        }
        if end > max_end {
            max_end = end;
        }
    }
    best
}

/// 叶节点阅读序：先按 y 排，再把 y 差 ≤0.006 的块视为同一行、行内按 x 排。
/// （实测同一行左右并排的两个公式 y 差仅 0.002，直接按 y 排会误判倒退。）
fn line_sorted_positions(body: &[&ProviderBlock], positions: &[usize]) -> Vec<usize> {
    let mut idx = positions.to_vec();
    idx.sort_by(|a, b| {
        let ba = body[*a].bbox.unwrap();
        let bb = body[*b].bbox.unwrap();
        ba[1]
            .partial_cmp(&bb[1])
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(ba[0].partial_cmp(&bb[0]).unwrap_or(std::cmp::Ordering::Equal))
            .then(body[*a].order.cmp(&body[*b].order))
    });
    let mut out = Vec::with_capacity(idx.len());
    let mut i = 0usize;
    while i < idx.len() {
        let base_y = body[idx[i]].bbox.unwrap()[1];
        let mut j = i + 1;
        while j < idx.len() && body[idx[j]].bbox.unwrap()[1] - base_y <= 0.006 {
            j += 1;
        }
        let mut line: Vec<usize> = idx[i..j].to_vec();
        line.sort_by(|a, b| {
            let ba = body[*a].bbox.unwrap();
            let bb = body[*b].bbox.unwrap();
            ba[0]
                .partial_cmp(&bb[0])
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(body[*a].order.cmp(&body[*b].order))
        });
        out.extend(line);
        i = j;
    }
    out
}

fn xycut_order(body: &[&ProviderBlock], positions: &[usize], depth: u32) -> (Vec<usize>, bool) {
    if positions.len() <= 1 || depth == 0 {
        return (line_sorted_positions(body, positions), false);
    }
    let x_spans: Vec<(f64, f64)> = positions
        .iter()
        .map(|&p| {
            let bb = body[p].bbox.unwrap();
            (bb[0], bb[2])
        })
        .collect();
    let y_spans: Vec<(f64, f64)> = positions
        .iter()
        .map(|&p| {
            let bb = body[p].bbox.unwrap();
            (bb[1], bb[3])
        })
        .collect();
    let vertical = widest_span_gap(x_spans, XY_GAP_X);
    let horizontal = widest_span_gap(y_spans, XY_GAP_Y);
    let (split_x, cut) = match (vertical, horizontal) {
        (Some((vg, vc)), Some((hg, hc))) => {
            if vg >= hg {
                (true, vc)
            } else {
                (false, hc)
            }
        }
        (Some((_, vc)), None) => (true, vc),
        (None, Some((_, hc))) => (false, hc),
        (None, None) => return (line_sorted_positions(body, positions), false),
    };
    let mut first: Vec<usize> = Vec::new();
    let mut second: Vec<usize> = Vec::new();
    for &p in positions {
        let bb = body[p].bbox.unwrap();
        let center = if split_x {
            (bb[0] + bb[2]) / 2.0
        } else {
            (bb[1] + bb[3]) / 2.0
        };
        if center < cut {
            first.push(p);
        } else {
            second.push(p);
        }
    }
    if first.is_empty() || second.is_empty() {
        return (line_sorted_positions(body, positions), false);
    }
    let (left_order, left_vertical) = xycut_order(body, &first, depth - 1);
    let (right_order, right_vertical) = xycut_order(body, &second, depth - 1);
    let mut out = left_order;
    out.extend(right_order);
    (out, split_x || left_vertical || right_vertical)
}

/// 阅读序：逐页用 XY-Cut 生成期望阅读序，统计 Provider 顺序中的倒退次数。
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
        info.pages_checked += 1;
        let positions: Vec<usize> = (0..body.len()).collect();
        let (order, had_vertical) = xycut_order(&body, &positions, 8);
        if had_vertical {
            info.two_column_pages += 1;
        }
        let mut rank = vec![0usize; body.len()];
        for (position, &index) in order.iter().enumerate() {
            rank[index] = position;
        }
        let mut page_jumps = 0u32;
        for i in 1..rank.len() {
            if rank[i] < rank[i - 1] {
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

/// v0.12.11 阶段 3：图表 caption 配对 + 所有权台账。
/// 图片对象 = `image` 块或含图片的 `:::` 围栏；表格对象 = `table` 块。
/// 每个对象最多被一个同页图注认领（最近距离 ≤3 个块），未能认领的图注进
/// `unmatched`，重复编号与编号空洞分别上报，保证图注不静默丢失。
fn analyze_captions(blocks: &[RawBlock]) -> CaptionInfo {
    let Ok(num_re) = regex::Regex::new(r"(?i)^\s*(?:figure|fig\.?|table|tab\.?)\s*\.?\s*(\d+)") else {
        return CaptionInfo::default();
    };
    let is_figure_object = |b: &RawBlock| {
        b.kind == "image" || (b.kind == "fenced_block" && b.text.contains("!["))
    };
    let is_table_object = |b: &RawBlock| b.kind == "table";

    let mut info = CaptionInfo::default();
    info.source = "markdown".into();
    let mut owned: HashSet<usize> = HashSet::new();
    let mut label_counts: HashMap<(String, u32), u32> = HashMap::new();
    let mut figure_labels: Vec<u32> = Vec::new();
    let mut table_labels: Vec<u32> = Vec::new();

    info.objects = blocks
        .iter()
        .filter(|b| is_figure_object(b) || is_table_object(b))
        .count() as u32;

    for (index, block) in blocks.iter().enumerate() {
        let (kind, want_figure) = match block.kind.as_str() {
            "figure_caption" => ("figure", true),
            "table_caption" => ("table", false),
            _ => continue,
        };
        if want_figure {
            info.figures += 1;
        } else {
            info.tables += 1;
        }
        let label = num_re
            .captures(&block.text)
            .and_then(|caps| caps.get(1))
            .and_then(|m| m.as_str().parse::<u32>().ok());
        if let Some(number) = label {
            *label_counts.entry((kind.to_string(), number)).or_default() += 1;
            if want_figure {
                figure_labels.push(number);
            } else {
                table_labels.push(number);
            }
        }
        // 同页最近对象优先（caption 通常紧贴图片/表格上下），已被认领的对象不再重复归属
        let mut candidates: Vec<(usize, usize)> = Vec::new();
        for (other_index, other) in blocks.iter().enumerate() {
            if other.page != block.page || owned.contains(&other_index) {
                continue;
            }
            let is_object = if want_figure {
                is_figure_object(other)
            } else {
                is_table_object(other)
            };
            let distance = index.abs_diff(other_index);
            if is_object && distance <= 3 {
                candidates.push((distance, other_index));
            }
        }
        candidates.sort_unstable();
        match candidates.first() {
            Some((_, object_index)) => {
                owned.insert(*object_index);
                info.matched += 1;
            }
            None => info.unmatched.push(CaptionBrief {
                kind: kind.to_string(),
                label,
                page: block.page,
                block: block.id.clone(),
                reason: "no_neighbor_object".into(),
            }),
        }
    }

    for ((kind, number), count) in label_counts {
        if count > 1 {
            let name = if kind == "figure" { "Figure" } else { "Table" };
            info.duplicate_labels.push(format!("{name} {number} ×{count}"));
        }
    }
    for (kind, labels) in [("Figure", figure_labels), ("Table", table_labels)] {
        let Some(&max) = labels.iter().max() else { continue };
        let seen: HashSet<u32> = labels.into_iter().collect();
        for number in 1..=max {
            if !seen.contains(&number) {
                info.missing_numbers.push(format!("{kind} {number}"));
            }
        }
    }
    info.objects_without_caption = info.objects.saturating_sub(owned.len() as u32);
    info
}

fn normalize_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn bbox_gap(a: [f64; 4], b: [f64; 4]) -> f64 {
    let dx = if a[2] < b[0] {
        b[0] - a[2]
    } else if b[2] < a[0] {
        a[0] - b[2]
    } else {
        0.0
    };
    let dy = if a[3] < b[1] {
        b[1] - a[3]
    } else if b[3] < a[1] {
        a[1] - b[3]
    } else {
        0.0
    };
    (dx * dx + dy * dy).sqrt()
}

/// Provider 图注台账：以引擎块类型（figure/table + *_caption）为准，
/// 按 bbox 最近邻配对（无归一化坐标时退化为块序 ±3），每对象仅一个所有者。
fn analyze_provider_captions(provider: &[ProviderBlock]) -> CaptionInfo {
    let Ok(num_re) = regex::Regex::new(r"(?i)^\s*(?:figure|fig\.?|table|tab\.?)\s*\.?\s*(\d+)") else {
        return CaptionInfo::default();
    };
    let is_figure_object = |b: &ProviderBlock| {
        matches!(b.kind.as_str(), "figure" | "image" | "figure_image")
    };
    let is_table_object = |b: &ProviderBlock| b.kind == "table";
    let caption_is_figure = |b: &ProviderBlock| match b.kind.as_str() {
        "figure_caption" | "image_caption" | "figure_title" => Some(true),
        "table_caption" | "table_title" => Some(false),
        _ => None,
    };
    let normalized = provider.iter().any(|b| b.space == "page_normalized" && b.bbox.is_some());

    let mut info = CaptionInfo::default();
    info.source = "provider".into();
    let mut owned: HashSet<usize> = HashSet::new();
    let mut label_counts: HashMap<(String, u32), u32> = HashMap::new();
    let mut figure_labels: Vec<u32> = Vec::new();
    let mut table_labels: Vec<u32> = Vec::new();
    info.objects = provider
        .iter()
        .filter(|b| is_figure_object(b) || is_table_object(b))
        .count() as u32;

    for (index, block) in provider.iter().enumerate() {
        let Some(want_figure) = caption_is_figure(block) else {
            continue;
        };
        let kind = if want_figure { "figure" } else { "table" };
        if want_figure {
            info.figures += 1;
        } else {
            info.tables += 1;
        }
        let label = num_re
            .captures(&block.text)
            .and_then(|caps| caps.get(1))
            .and_then(|m| m.as_str().parse::<u32>().ok());
        if let Some(number) = label {
            *label_counts.entry((kind.to_string(), number)).or_default() += 1;
            if want_figure {
                figure_labels.push(number);
            } else {
                table_labels.push(number);
            }
        }
        let mut candidates: Vec<(f64, usize)> = Vec::new();
        for (other_index, other) in provider.iter().enumerate() {
            if other.page != block.page || owned.contains(&other_index) {
                continue;
            }
            let is_object = if want_figure {
                is_figure_object(other)
            } else {
                is_table_object(other)
            };
            if !is_object {
                continue;
            }
            let distance = if normalized {
                match (block.bbox, other.bbox) {
                    (Some(cb), Some(ob)) => bbox_gap(cb, ob),
                    _ => f64::INFINITY,
                }
            } else {
                index.abs_diff(other_index) as f64
            };
            let limit = if normalized { 0.30 } else { 3.0 };
            if distance <= limit {
                candidates.push((distance, other_index));
            }
        }
        candidates.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        match candidates.first() {
            Some((_, object_index)) => {
                owned.insert(*object_index);
                info.matched += 1;
            }
            None => info.unmatched.push(CaptionBrief {
                kind: kind.to_string(),
                label,
                page: block.page,
                block: block.id.clone(),
                reason: "no_nearby_object".into(),
            }),
        }
    }

    for ((kind, number), count) in label_counts {
        if count > 1 {
            let name = if kind == "figure" { "Figure" } else { "Table" };
            info.duplicate_labels.push(format!("{name} {number} ×{count}"));
        }
    }
    for (kind, labels) in [("Figure", figure_labels), ("Table", table_labels)] {
        let Some(&max) = labels.iter().max() else { continue };
        let seen: HashSet<u32> = labels.into_iter().collect();
        for number in 1..=max {
            if !seen.contains(&number) {
                info.missing_numbers.push(format!("{kind} {number}"));
            }
        }
    }
    info.objects_without_caption = info.objects.saturating_sub(owned.len() as u32);
    info
}

/// v0.12.11 阶段 3：页眉/页脚证据。Provider 标注的 header/footer 块里，
/// 在 ≥35% 页面重复出现（且 ≥3 页）的文本视为跑动页眉；若最终稿仍有这些
/// 独立行，即为「残留」——只报告，不自动删除。
fn analyze_chrome(provider: &[ProviderBlock], pages: &[(u32, String)]) -> ChromeInfo {
    let mut info = ChromeInfo::default();
    let total_pages = pages.len().max(1) as u32;
    let threshold = (((total_pages as f64) * 0.35).ceil() as u32).max(3);
    let mut page_sets: HashMap<String, HashSet<u32>> = HashMap::new();
    for block in provider {
        if block.kind != "header" && block.kind != "footer" {
            continue;
        }
        info.header_footer_blocks += 1;
        let text = normalize_line(&block.text);
        let len = text.chars().count();
        if len < 4 || len > 160 {
            continue;
        }
        page_sets.entry(text).or_default().insert(block.page);
    }
    let mut repeated: Vec<(String, usize)> = page_sets
        .into_iter()
        .filter(|(_, pages)| pages.len() as u32 >= threshold)
        .map(|(text, pages)| (text, pages.len()))
        .collect();
    repeated.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let md_lines: HashSet<String> = pages
        .iter()
        .flat_map(|(_, text)| text.lines())
        .map(normalize_line)
        .collect();
    for (text, _) in repeated.into_iter().take(5) {
        if md_lines.contains(&text) {
            info.leftovers.push(text.clone());
        }
        info.repeated.push(text);
    }
    info
}

/// 审计 literature/<slug>：写 `.rfocr.json` 并返回结果。
pub fn audit(root: &str, dir_rel: &str) -> Result<OcrHealth, String> {
    let dir = dir_of(root, dir_rel)?;
    if !dir.is_dir() {
        return Err(format!("条目目录不存在：{dir_rel}"));
    }
    let slug = {
        let raw = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        raw.strip_suffix(".md")
            .or_else(|| raw.strip_suffix(".MD"))
            .unwrap_or(&raw)
            .to_string()
    };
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
    let mut provider_blocks: Vec<ProviderBlock> = Vec::new();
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
                // v0.13.3：存量文献在质检时会重写 provider 块；顺手给灯箱补一份 layout.json。
                if let Err(e) = write_layout_sidecar(&dir, &blocks, source, space) {
                    warnings.push(OcrWarning {
                        code: "layout_write_failed".into(),
                        page: None,
                        detail: format!("写 layout.json 失败：{e}"),
                    });
                }
                provider_blocks = blocks;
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

    // v0.12.11 阶段 3：图表图注所有权 + 页眉/页脚残留（只报告，不改稿）
    // 有 Provider caption 块时以其为准（类型 + bbox 硬证据），否则退回 Markdown IR。
    let provider_captions = analyze_provider_captions(&provider_blocks);
    let captions = if provider_captions.figures + provider_captions.tables > 0 {
        provider_captions
    } else {
        analyze_captions(&blocks)
    };
    let chrome = analyze_chrome(&provider_blocks, &md_pages);
    if !captions.unmatched.is_empty() {
        let first = &captions.unmatched[0];
        let names: Vec<String> = captions
            .unmatched
            .iter()
            .take(3)
            .map(|c| {
                let kind = if c.kind == "figure" { "图" } else { "表" };
                match c.label {
                    Some(n) => format!("第{}页 {kind}{n}", c.page),
                    None => format!("第{}页 {kind}注", c.page),
                }
            })
            .collect();
        warnings.push(OcrWarning {
            code: "caption_unmatched".into(),
            page: Some(first.page),
            detail: format!(
                "{} 个图注未配对到图片/表格：{}",
                captions.unmatched.len(),
                names.join("；")
            ),
        });
    }
    if !captions.duplicate_labels.is_empty() {
        warnings.push(OcrWarning {
            code: "caption_duplicate_label".into(),
            page: None,
            detail: format!("图注编号重复：{}", captions.duplicate_labels.join("；")),
        });
    }
    if !chrome.leftovers.is_empty() {
        warnings.push(OcrWarning {
            code: "chrome_leftover".into(),
            page: None,
            detail: format!("页眉/页脚残留：{}", chrome.leftovers.join("；")),
        });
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
        captions,
        chrome,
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

/// v0.12.13：显式修复结果（只支持高置信操作：删除残留跑动页眉/页脚独立行）。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChromeFix {
    pub removed: Vec<String>,
    pub count: u32,
    pub health: OcrHealth,
}

/// 只删除与 chrome 文本完全相同的独立行（标题/正文中的同词不受影响）。
fn strip_chrome_lines(text: &str, targets: &HashSet<String>) -> (String, u32, Vec<String>) {
    let mut removed_texts: Vec<String> = Vec::new();
    let mut count = 0u32;
    let mut kept: Vec<&str> = Vec::new();
    for line in text.lines() {
        let norm = normalize_line(line);
        if !norm.is_empty() && targets.contains(&norm) {
            count += 1;
            if !removed_texts.contains(&norm) {
                removed_texts.push(norm);
            }
            continue;
        }
        kept.push(line);
    }
    let mut out = kept.join("\n");
    if text.ends_with('\n') {
        out.push('\n');
    }
    (out, count, removed_texts)
}

/// 应用「去页眉/页脚残留」：删除最终稿里雷同于跑动页眉/页脚的独立行，然后重新质检。
pub fn apply_chrome_fix(root: &str, dir_rel: &str) -> Result<ChromeFix, String> {
    let dir = dir_of(root, dir_rel)?;
    let slug = {
        let raw = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        raw.strip_suffix(".md")
            .or_else(|| raw.strip_suffix(".MD"))
            .unwrap_or(&raw)
            .to_string()
    };
    let health = read(root, dir_rel)?.ok_or_else(|| "还没有质检报告，请先运行质检".to_string())?;
    let targets: HashSet<String> = health
        .chrome
        .leftovers
        .iter()
        .map(|text| normalize_line(text))
        .filter(|text| !text.is_empty())
        .collect();
    if targets.is_empty() {
        return Ok(ChromeFix {
            removed: Vec::new(),
            count: 0,
            health,
        });
    }
    let md_path = pick_markdown(&dir, &slug).ok_or("条目目录里没有 Markdown")?;
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let (out, count, removed) = strip_chrome_lines(&text, &targets);
    if count == 0 {
        return Ok(ChromeFix {
            removed,
            count,
            health,
        });
    }
    fs::write(&md_path, out).map_err(|e| format!("写入 Markdown 失败：{e}"))?;
    let health = audit(root, dir_rel)?;
    Ok(ChromeFix {
        removed,
        count,
        health,
    })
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
        let body = "<!-- page 1 of 1 -->\n# Title\n\npara one\nline two\n\n![fig](a.jpg)\n\n$$\nx+y\n$$\n\nFigure 1 caption\n\n| a | b |\n| --- | --- |\n";
        let pages = split_pages(body);
        let blocks = parse_blocks(&pages);
        let kinds: Vec<&str> = blocks.iter().map(|b| b.kind.as_str()).collect();
        assert!(kinds.contains(&"heading"), "{kinds:?}");
        assert!(kinds.contains(&"paragraph"), "{kinds:?}");
        assert!(kinds.contains(&"display_formula"), "{kinds:?}");
        assert!(kinds.contains(&"figure_caption"), "{kinds:?}");
        assert!(kinds.contains(&"image"), "{kinds:?}");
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

    #[test]
    fn captions_pair_with_neighbor_objects() {
        let body = "<!-- page 1 of 1 -->\n![img](a.jpg)\n\nFigure 1: First\n\n| a | b |\n| --- | --- |\n\nTable 1: Second\n";
        let pages = split_pages(body);
        let info = analyze_captions(&parse_blocks(&pages));
        assert_eq!(info.figures, 1);
        assert_eq!(info.tables, 1);
        assert_eq!(info.matched, 2);
        assert!(info.unmatched.is_empty(), "{info:?}");
        assert_eq!(info.objects, 2);
        assert_eq!(info.objects_without_caption, 0);
    }

    #[test]
    fn captions_report_unmatched_duplicates_and_gaps() {
        let body = "<!-- page 1 of 2 -->\nFigure 1: One\n\nFigure 1: Duplicate\n\nFigure 3: Three\n<!-- page 2 of 2 -->\n![img](a.jpg)\n";
        let pages = split_pages(body);
        let info = analyze_captions(&parse_blocks(&pages));
        assert_eq!(info.figures, 3);
        assert_eq!(info.matched, 0);
        assert_eq!(info.unmatched.len(), 3);
        assert_eq!(info.duplicate_labels, vec!["Figure 1 ×2".to_string()]);
        assert_eq!(info.missing_numbers, vec!["Figure 2".to_string()]);
        assert_eq!(info.objects_without_caption, 1);
    }

    #[test]
    fn caption_ownership_allows_single_claim() {
        let body = "<!-- page 1 of 1 -->\n![img](a.jpg)\n\nFigure 1: A\n\nFigure 2: B\n";
        let pages = split_pages(body);
        let info = analyze_captions(&parse_blocks(&pages));
        assert_eq!(info.matched, 1);
        assert_eq!(info.unmatched.len(), 1);
        assert_eq!(info.unmatched[0].label, Some(2));
    }

    #[test]
    fn chrome_fix_removes_only_standalone_lines() {
        let text = "# Running head\nRunning head\nbody text\nRunning head\n";
        let targets: HashSet<String> = ["Running head".to_string()].into_iter().collect();
        let (out, count, removed) = strip_chrome_lines(text, &targets);
        assert_eq!(count, 2);
        assert_eq!(removed, vec!["Running head".to_string()]);
        assert_eq!(out, "# Running head\nbody text\n");
    }

    #[test]
    fn chrome_flags_repeated_running_head_left_in_markdown() {
        let pages: Vec<(u32, String)> = (1..=5)
            .map(|p| (p, if p == 1 { "Running head\nbody".to_string() } else { "body".to_string() }))
            .collect();
        let header = |page: u32, kind: &str, text: &str| ProviderBlock {
            page,
            id: format!("p{page}-{kind}"),
            kind: kind.to_string(),
            bbox: Some([0.0, 0.0, 1.0, 0.05]),
            space: "page_normalized".into(),
            text: text.to_string(),
            order: 1,
        };
        let mut provider = Vec::new();
        for page in 1..=5 {
            provider.push(header(page, "header", "Running head"));
            provider.push(header(page, "footer", "12"));
        }
        let info = analyze_chrome(&provider, &pages);
        assert_eq!(info.header_footer_blocks, 10);
        assert_eq!(info.repeated, vec!["Running head".to_string()]);
        assert_eq!(info.leftovers, vec!["Running head".to_string()]);
    }
        #[test]
    fn html_tables_are_counted_and_parsed() {
        let body = "<!-- page 1 of 1 -->\n<table><tr><td>a</td></tr></table>\n\npara body\n";
        let pages = split_pages(body);
        let structure = analyze_structure(&pages);
        assert_eq!(structure.tables, 1);
        let kinds: Vec<String> = parse_blocks(&pages).into_iter().map(|b| b.kind).collect();
        assert!(kinds.contains(&"table".to_string()), "{kinds:?}");
    }

    #[test]
    fn provider_captions_pair_by_bbox_and_keep_single_owner() {
        let block = |kind: &str, bbox: [f64; 4], text: &str, order: u32| ProviderBlock {
            page: 1,
            id: format!("p1-b{order}"),
            kind: kind.to_string(),
            bbox: Some(bbox),
            space: "page_normalized".into(),
            text: text.to_string(),
            order,
        };
        let provider = vec![
            block("figure", [0.1, 0.10, 0.9, 0.30], "image alt", 1),
            block("figure_caption", [0.1, 0.31, 0.9, 0.35], "Figure 1: first", 2),
            block("table", [0.1, 0.60, 0.9, 0.80], "table body", 3),
            block("table_caption", [0.1, 0.55, 0.9, 0.59], "Table 1: above", 4),
            block("table_caption", [0.1, 0.81, 0.9, 0.85], "Table 1: dup", 5),
        ];
        let info = analyze_provider_captions(&provider);
        assert_eq!(info.source, "provider");
        assert_eq!(info.figures, 1);
        assert_eq!(info.tables, 2);
        assert_eq!(info.matched, 2);
        assert_eq!(info.unmatched.len(), 1);
        assert_eq!(info.duplicate_labels, vec!["Table 1 ×2".to_string()]);
        assert_eq!(info.objects, 2);
        assert_eq!(info.objects_without_caption, 0);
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
            pb(1, 1, 0.05, 0.10, 0.45, 0.14),
            pb(1, 2, 0.05, 0.16, 0.45, 0.20),
            pb(1, 3, 0.55, 0.10, 0.95, 0.14),
            pb(1, 4, 0.55, 0.16, 0.95, 0.20),
        ];
        let clean = compute_order(&column_major);
        assert_eq!(clean.pages_checked, 1);
        assert_eq!(clean.two_column_pages, 1);
        assert_eq!(clean.backward_jumps, 0, "{clean:?}");

        let interleaved = vec![
            pb(1, 1, 0.05, 0.10, 0.45, 0.14),
            pb(1, 2, 0.55, 0.10, 0.95, 0.14),
            pb(1, 3, 0.05, 0.16, 0.45, 0.20),
            pb(1, 4, 0.55, 0.16, 0.95, 0.20),
        ];
        let jumped = compute_order(&interleaved);
        assert!(jumped.backward_jumps > 0, "{jumped:?}");
        assert_eq!(jumped.worst_page, Some(1));
    }

    #[test]
    fn xycut_reads_spanning_title_before_columns() {
        let title_first = vec![
            pb(1, 1, 0.05, 0.05, 0.95, 0.10),
            pb(1, 2, 0.05, 0.15, 0.45, 0.19),
            pb(1, 3, 0.05, 0.21, 0.45, 0.25),
            pb(1, 4, 0.55, 0.15, 0.95, 0.19),
            pb(1, 5, 0.55, 0.21, 0.95, 0.25),
        ];
        let clean = compute_order(&title_first);
        assert_eq!(clean.two_column_pages, 1);
        assert_eq!(clean.backward_jumps, 0, "{clean:?}");

        let interleaved = vec![
            pb(1, 1, 0.05, 0.05, 0.95, 0.10),
            pb(1, 2, 0.05, 0.15, 0.45, 0.19),
            pb(1, 3, 0.55, 0.15, 0.95, 0.19),
            pb(1, 4, 0.05, 0.21, 0.45, 0.25),
            pb(1, 5, 0.55, 0.21, 0.95, 0.25),
        ];
        let jumped = compute_order(&interleaved);
        assert!(jumped.backward_jumps > 0, "{jumped:?}");
        assert_eq!(jumped.two_column_pages, 1);
    }

    #[test]
    fn xycut_same_line_orders_by_x() {
        // 同一行左右并排的两个公式 y 差仅 0.002，不能误判为阅读序倒退
        let blocks = vec![
            pb(1, 1, 0.13, 0.100, 0.87, 0.200),
            pb(1, 2, 0.23, 0.228, 0.37, 0.250),
            pb(1, 3, 0.56, 0.226, 0.79, 0.250),
            pb(1, 4, 0.13, 0.310, 0.65, 0.330),
        ];
        let info = compute_order(&blocks);
        assert_eq!(info.backward_jumps, 0, "{info:?}");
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
    /// v0.12.15 阶段 4：回归基准（手动运行）。
    /// RF_OCR_BENCH_ROOT=<Test 根目录> cargo test ocr_quality::tests::ocr_benchmark -- --ignored --nocapture
    #[test]
    #[ignore]
    fn ocr_benchmark() {
        #[derive(serde::Deserialize)]
        struct Manifest {
            entries: Vec<Entry>,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Entry {
            project: String,
            dir: String,
            min_coverage: f64,
            max_backward_jumps: u32,
            max_chrome_leftovers: usize,
            exact_page_count: bool,
        }

        let Ok(root) = std::env::var("RF_OCR_BENCH_ROOT") else { return };
        let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../benchmarks/ocr/manifest.json");
        let text = fs::read_to_string(&manifest_path).expect("读取基准 manifest");
        let manifest: Manifest = serde_json::from_str(&text).expect("解析基准 manifest");

        println!("| entry | result | pages | coverage | backward | leftovers | captions |");
        println!("| --- | --- | --- | --- | --- | --- | --- |");
        let mut failures: Vec<String> = Vec::new();
        for entry in &manifest.entries {
            let project_root = format!("{root}/{}", entry.project);
            let health = match audit(&project_root, &entry.dir) {
                Ok(health) => health,
                Err(err) => {
                    failures.push(format!("{}: 审计失败：{err}", entry.dir));
                    continue;
                }
            };
            let md_max = health.coverage.pages.iter().map(|page| page.page).max().unwrap_or(0);
            let pages_ok = !entry.exact_page_count || md_max == health.pdf.pages;
            let coverage_ok = health.coverage.overall >= entry.min_coverage;
            let order_ok = health.order.backward_jumps <= entry.max_backward_jumps;
            let chrome_ok = health.chrome.leftovers.len() <= entry.max_chrome_leftovers;
            let ok = pages_ok && coverage_ok && order_ok && chrome_ok;
            println!(
                "| {} | {} | {}/{} | {:.1}% | {} | {} | {}/{} |",
                entry.dir,
                if ok { "ok" } else { "FAIL" },
                md_max,
                health.pdf.pages,
                health.coverage.overall * 100.0,
                health.order.backward_jumps,
                health.chrome.leftovers.len(),
                health.captions.matched,
                health.captions.matched + health.captions.unmatched.len() as u32
            );
            if !ok {
                failures.push(format!(
                    "{}: pages {md_max}/{}, coverage {:.3}, backward {}, leftovers {}",
                    entry.dir,
                    health.pdf.pages,
                    health.coverage.overall,
                    health.order.backward_jumps,
                    health.chrome.leftovers.len()
                ));
            }
        }
        assert!(failures.is_empty(), "OCR 基准失败：\n{}", failures.join("\n"));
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
            let slug = {
                let raw = dir_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                raw.strip_suffix(".md").or_else(|| raw.strip_suffix(".MD")).unwrap_or(&raw).to_string()
            };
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

    #[test]
    fn layout_sidecar_normalizes_boxes_and_skips_missing_coordinates() {
        let dir = std::env::temp_dir().join(format!(
            "rf-layout-{}-{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let blocks = vec![
            ProviderBlock {
                page: 3,
                id: "p3-b1".into(),
                kind: "text".into(),
                bbox: Some([100.0, 200.0, 500.0, 600.0]),
                space: "mineru_points".into(),
                text: "paragraph".into(),
                order: 1,
            },
            ProviderBlock {
                page: 3,
                id: "p3-b2".into(),
                kind: "text".into(),
                bbox: None,
                space: "mineru_points".into(),
                text: "no bbox".into(),
                order: 2,
            },
        ];
        assert_eq!(write_layout_sidecar(&dir, &blocks, "mineru", "mineru_points").unwrap(), Some(1));
        let layout: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("layout.json")).unwrap()).unwrap();
        let b = &layout["blocks"]["p3-b1"];
        assert_eq!(b["page"], 3);
        assert_eq!(b["box"][0].as_f64().unwrap(), 0.1);
        assert_eq!(b["box"][3].as_f64().unwrap(), 0.6);
        assert_eq!(b["text"], "paragraph");
        assert!(layout["blocks"].get("p3-b2").is_none());
        assert_eq!(layout["source"], "mineru");
        let _ = fs::remove_dir_all(&dir);
    }
}
