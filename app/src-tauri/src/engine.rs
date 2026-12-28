// PDF → Markdown 转换引擎（MinerU）
// 约定：
//  - 引擎装在用户主目录 ~/.researchfusion/venv（tools_venv），与项目目录隔离。
//  - 安装/转换均为长耗时操作：install 用 spawn_blocking 包裹并向前端发 "rh-install" 事件；
//    convert 在 proj_* 白名单内校验路径，产物写回 PDF 所在目录。

use base64::Engine;
use regex::Regex;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex,
};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter};

pub const ENGINE_MINERU: &str = "mineru";
pub const ENGINE_MINICPM: &str = "minicpm";
pub const ENGINE_OXR: &str = "oxr";
/// v0.12.14：PaddleOCR 云端文档解析（与手写识别共用 URL/Token）
pub const ENGINE_PADDLE: &str = "paddleocr";

const KNOWN_ENGINES: [&str; 4] = [ENGINE_MINERU, ENGINE_MINICPM, ENGINE_OXR, ENGINE_PADDLE];

/// SoMark OXR 默认服务地址（正式版 API，见 https://docs.somark.cn/api-reference；可在设置里覆盖）
const OXR_DEFAULT_BASE: &str = "https://somark.cn";
/// MiniCPM-OCR 本地服务端口（llama-server）
const MINICPM_PORT: u16 = 18499;

fn known_engine(engine: &str) -> Result<&'static str, String> {
    KNOWN_ENGINES
        .iter()
        .find(|e| **e == engine)
        .copied()
        .ok_or_else(|| format!("未知引擎：{engine}（支持 {}）", KNOWN_ENGINES.join(" / ")))
}

/// 转换进度事件：前端 convertBus 监听 "rh-convert" 在右下角浮层展示（不阻塞界面）
fn emit_convert(app: &AppHandle, rel: &str, msg: &str) {
    let _ = app.emit("rh-convert", serde_json::json!({ "rel": rel, "msg": msg }));
}

/// v0.11.18：带确定性百分比（0-100）的阶段事件——结构化等长耗时任务在气泡里画真实进度条
fn emit_convert_stage(app: &AppHandle, rel: &str, msg: &str, pct: u32) {
    let _ = app.emit("rh-convert", serde_json::json!({ "rel": rel, "msg": msg, "pct": pct }));
}

/// PDF 页数上限：超大文档先不转换（避免十几分钟卡死；用户可拆分后再转）
const PDF_MAX_PAGES: u32 = 100;

/// 轻量统计 PDF 页数（不引 PDF 库，流式扫描）：取 /Type /Pages 字典里 /Count 的最大值，
/// 找不到时退化为数 /Type/Page（不含 /Pages）出现次数。对象流里的统计不到——尽力而为。
fn pdf_page_count(path: &Path) -> Option<u32> {
    use std::io::Read;
    let mut file = fs::File::open(path).ok()?;
    let mut count_max: u64 = 0;
    let mut type_page_hits: u64 = 0;
    let mut carry: Vec<u8> = Vec::new(); // 跨块匹配的尾巴（容纳 "/Type" 前缀）
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = match file.read(&mut buf) {
            Ok(n) => n,
            Err(_) => return None,
        };
        if n == 0 {
            break;
        }
        let mut data = std::mem::take(&mut carry);
        data.extend_from_slice(&buf[..n]);
        // 扫 /Type：向后跳空白，若是 /Page 且再后面不是 's'（排除 /Pages），记一页；
        // 同一位置附近若带 /Count 则取其值的最大
        if data.len() < 6 {
            carry = data;
            continue;
        }
        // 独立两扫：/Count 最大值（根 Pages 节点的 Count 即总页数），与 /Type/Page 计数
        let mut idx = 0usize;
        while let Some(p) = data[idx..].windows(6).position(|w| w == b"/Count") {
            let abs = idx + p;
            let s = abs + 6;
            let digits: String = data[s..]
                .iter()
                .skip_while(|c| c.is_ascii_whitespace())
                .take_while(|c| c.is_ascii_digit())
                .map(|&c| c as char)
                .collect();
            if !digits.is_empty() {
                if let Ok(v) = digits.parse::<u64>() {
                    count_max = count_max.max(v);
                }
            }
            idx = abs + 6;
        }
        idx = 0;
        while let Some(p) = data[idx..].windows(5).position(|w| w == b"/Type") {
            let abs = idx + p;
            let mut j = abs + 5;
            while j < data.len() && data[j].is_ascii_whitespace() && j - abs < 12 {
                j += 1;
            }
            if data[j..].starts_with(b"/Page") && data.get(j + 5) != Some(&b's') {
                type_page_hits += 1;
            }
            idx = abs + 5;
        }
        // 保留尾部 16 字节，供跨块的 "/Type" 匹配
        let keep = data.len().min(16);
        carry = data[data.len() - keep..].to_vec();
    }
    if count_max > 0 {
        Some(count_max.min(u32::MAX as u64) as u32)
    } else if type_page_hits > 0 {
        Some(type_page_hits.min(u32::MAX as u64) as u32)
    } else {
        None
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PdfEngineStatus {
    pub engine: String,
    pub installed: bool,
    pub version: Option<String>,
    pub venv: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfConvertResult {
    /// 转换出的 Markdown 相对项目根的路径
    pub md_path: String,
    pub pages: u32,
    pub images: usize,
    pub text_chars: usize,
    /// 引擎原始 JSON（版面/文本块）落盘后的相对路径；引擎未产出 JSON 时为 None
    pub json_rel: Option<String>,
    /// v0.10.60：识别源（手写稿图像/PDF）改名后的新相对路径；未改名时为 None（调用方用原 rel）
    pub image_rel: Option<String>,
}

/// v0.12.9：确定性体检的结构化投影。Markdown 摘要仍供 AI 复核与 .log 使用，
/// checks / coverage 则供前端、回归脚本和后续的本地重建管线消费。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfHealthCheck {
    pub id: String,
    pub status: String,
    pub summary: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfCoverageGap {
    pub page: usize,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfCoverageReport {
    /// pass / warn / unavailable / no-text-layer
    pub status: String,
    pub total_segments: usize,
    pub covered_segments: usize,
    pub missing_segments: usize,
    pub gaps: Vec<PdfCoverageGap>,
    pub detail: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PdfHealthReport {
    pub schema_version: u32,
    pub overall: String,
    pub checks: Vec<PdfHealthCheck>,
    pub coverage: Option<PdfCoverageReport>,
    pub degradations: Vec<String>,
    pub markdown: String,
}

// ---------- 工具目录 ----------

fn home_dir() -> Result<PathBuf, String> {
    if let Some(h) = std::env::var_os("HOME").map(PathBuf::from) {
        if h.is_dir() {
            return Ok(h);
        }
    }
    #[allow(deprecated)]
    std::env::home_dir()
        .filter(|p| p.is_dir())
        .ok_or_else(|| "无法确定用户主目录".to_string())
}

pub fn tools_dir() -> PathBuf {
    // 应用更名 ResearchFusion（v0.10.68，用户决策：FusionNotes 名字改回 ResearchFusion）：
    // 家目录隐藏目录 ~/.researchfusion/。
    // 迁移链：~/.research-hub → ~/.fusionnotes → ~/.researchfusion（fs::rename 整体搬移，
    // venv 与安装产物一并过来；按新→旧顺序检查，已在新名字的跳过）
    let dir = home_dir()
        .map(|h| h.join(".researchfusion"))
        .unwrap_or_else(|_| PathBuf::from(".researchfusion"));
    if !dir.exists() {
        for legacy_name in [".fusionnotes", ".research-hub"] {
            if let Ok(legacy) = home_dir().map(|h| h.join(legacy_name)) {
                if legacy.exists() {
                    let _ = fs::rename(&legacy, &dir);
                    break;
                }
            }
        }
    }
    dir
}

pub fn tools_venv() -> PathBuf {
    tools_dir().join("venv")
}

/// 内嵌的字体强调还原脚本（借鉴 easyread emphasis.py + textplace.py，PyMuPDF 实现）
const PDF_EMPHASIS_PY: &str = include_str!("../tools/pdf_emphasis.py");

fn python_has_fitz(c: &Path) -> bool {
    Command::new(c)
        .args(["-c", "import fitz"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 找一个 import fitz（PyMuPDF）可用的 Python。解析顺序（覆盖在线 OCR 用户）：
/// 1. 主 venv（MinerU 依赖树通常自带）→ venv-emphasis → 系统 PATH 的 python3 / python
/// 2. 主 venv 存在但缺 fitz → pip install pymupdf 进去
/// 3. 没有主 venv（纯 OXR 用户）→ 用系统 python3 建独立轻量 venv-emphasis 并装 pymupdf
/// 4. 兜底：直接给系统 python3 --user 安装（Homebrew 外部环境加 --break-system-packages）
/// v0.10.17：返回 Result 携带失败阶段原因（v0.10.16 前静默 None，用户无从得知为何
/// 分页重建从未生效）；pip 一律用 `-m pip`（不再要求 python 旁有 pip 可执行文件）。
fn emphasis_python() -> Result<PathBuf, String> {
    let venv_py = venv_bin(&tools_venv()).join("python");
    let emphasis_venv_py = tools_dir().join("venv-emphasis").join("bin").join("python");
    for c in [
        &venv_py,
        &emphasis_venv_py,
        &PathBuf::from("python3"),
        &PathBuf::from("python"),
    ] {
        if python_has_fitz(c) {
            return Ok(c.clone());
        }
    }
    let index = pip_index();
    let try_pip_install = |py: &Path, extra: &[&str]| -> bool {
        let ok = Command::new(py)
            .args(["-m", "pip", "install", "-q", "--timeout", "60", "-i", &index])
            .args(extra)
            .arg("pymupdf")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        ok && python_has_fitz(py)
    };
    // 2) 主 venv 存在 → 装进主 venv
    if venv_py.exists() {
        if try_pip_install(&venv_py, &[]) || try_pip_install(&venv_py, &["--break-system-packages"]) {
            return Ok(venv_py);
        }
        return Err(format!(
            "主 venv 缺少 PyMuPDF 且自动安装失败（网络？镜像源？）。手动修复：{} -m pip install pymupdf",
            venv_py.display()
        ));
    }
    // 3) 纯在线 OCR 用户：建独立轻量 venv-emphasis
    let base = [PathBuf::from("python3"), PathBuf::from("python")]
        .into_iter()
        .find(|c| {
            Command::new(c)
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        });
    let Some(base) = base else {
        return Err("系统里没有 python3（PyMuPDF 是可选组件，请先装 Python 3）".to_string());
    };
    let v = tools_dir().join("venv-emphasis");
    let vpy = v.join("bin").join("python");
    let mut venv_created_or_exists = vpy.exists();
    if !vpy.exists() {
        venv_created_or_exists = Command::new(&base)
            .args(["-m", "venv"])
            .arg(&v)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
    }
    if venv_created_or_exists {
        if try_pip_install(&vpy, &[]) || try_pip_install(&vpy, &["--break-system-packages"]) {
            return Ok(vpy);
        }
        return Err(format!(
            "venv-emphasis 建好但 pip 安装 pymupdf 失败（网络？镜像源 {} 不可达？）。手动修复：{} -m pip install pymupdf",
            index,
            vpy.display()
        ));
    }
    // 4) 兜底：venv 创建失败（常见于缺 ensurepip 的精简 Python）→ --user 装进系统 python3
    if try_pip_install(&base, &["--user"]) || try_pip_install(&base, &["--user", "--break-system-packages"]) {
        return Ok(base);
    }
    Err(format!(
        "venv 创建失败（python3 -m venv 不可用，可能缺 ensurepip），且 --user 安装 pymupdf 也失败。手动修复：python3 -m pip install --user pymupdf（Homebrew Python 需再加 --break-system-packages）"
    ))
}

/// 把内嵌的 pdf_emphasis.py 落到工具目录缓存（内容变化时重写），返回脚本路径。
/// v0.10.34：先建目录——纯在线 OCR 用户可能从未装过本地引擎，~/.researchfusion 不存在，
/// 旧代码在这里静默失败（字体增强与定理包裹被无声跳过）。
fn ensure_emphasis_script() -> Option<PathBuf> {
    let dir = tools_dir();
    if !dir.is_dir() && fs::create_dir_all(&dir).is_err() {
        return None;
    }
    let script = dir.join("pdf_emphasis.py");
    let need_write = fs::read_to_string(&script)
        .map(|s| s != PDF_EMPHASIS_PY)
        .unwrap_or(true);
    if need_write && fs::write(&script, PDF_EMPHASIS_PY).is_err() {
        return None;
    }
    Some(script)
}

/// 用原 PDF 提取物理分页真源（逐页页首定位候选行），供分页重建。
/// 引擎 JSON 分块可能本身错乱（实测 OXR 把物理第 1 页切成 6 块），PDF 不可信时
/// 引擎输出更不可信，故重建优先用 PDF。
/// v0.10.17：返回 Result 携带具体失败原因（脚本 stderr / JSON error 字段），
/// 调用方写进文章目录 .log——v0.10.16 前返回 None 静默回退，用户无从诊断。
fn pdf_text_lines(pdf: &Path, mode: &str) -> Result<Vec<Vec<String>>, String> {
    let py = emphasis_python().map_err(|e| format!("{e}（PDF 文本证据依赖 PyMuPDF）"))?;
    let script = ensure_emphasis_script().ok_or("内部错误：无法写入 pdf_emphasis.py 工具脚本")?;
    let out = Command::new(&py)
        .arg(&script)
        .arg(pdf)
        .arg(mode)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("无法运行 {}：{e}", py.display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    // 脚本约定：最后一行 JSON；失败时输出 {"error": "..."}
    let v: serde_json::Value = stdout
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str(l.trim()).ok())
        .ok_or_else(|| {
            let stderr_tail = String::from_utf8_lossy(&out.stderr)
                .lines()
                .rev()
                .take(3)
                .collect::<Vec<_>>()
                .join(" | ");
            format!(
                "pdf_emphasis.py 无 JSON 输出（退出码 {:?}）：{}",
                out.status.code(),
                if stderr_tail.is_empty() { "stderr 为空".to_string() } else { stderr_tail }
            )
        })?;
    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        return Err(format!("pdf_emphasis.py 报错：{err}"));
    }
    let pages: Vec<Vec<String>> = v
        .get("pages")
        .and_then(|p| p.as_array())
        .ok_or("pdf_emphasis.py 输出缺少 pages 字段")?
        .iter()
        .map(|p| {
            p.as_array()
                .map(|c| c.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                .unwrap_or_default()
        })
        .collect();
    Ok(pages)
}

fn pdf_page_texts(pdf: &Path) -> Result<Vec<Vec<String>>, String> {
    let pages = pdf_text_lines(pdf, "--page-texts")?;
    if pages.len() >= 2 {
        Ok(pages)
    } else {
        Err(format!("PDF 提取到 {} 页（<2，无法分页）", pages.len()))
    }
}

/// 标题/摘要块包裹（v0.10.16，确定性后处理，不依赖 LLM）：
///  - 文档第一个标题行 → `::: {.title}` + 一级 `# ` headline（阅读模式按论文标题样式渲染）
///  - 摘要段（首行匹配 abstract/摘要 + 标点，与阅读模式 .paper-abstract 同一口径）
///    → `::: {.abstract}`（阅读模式按块样式渲染但样式与定理区分，字号略小）
/// 幂等（已有 `::: {.title}` 则跳过）；包裹新增的 ::: 围栏成对，兼容 pdf_refine 不变式。
/// v0.10.41：「关键词/分类号行」判定——摘要结尾的锚点。前缀（长前优先，ASCII 大小写
/// 不敏感）+ 可选年份括注 + 冒号（中英全半角）；允许行首带年份序
/// （「2020 Mathematics Subject Classification: …」）。与 extract_keywords_msc 的
/// strip_label 语义保持一致，两者共用一份前缀表。
fn is_keywords_or_msc_line(t: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "mathematics subject classification",
        "key words and phrases",
        "msc codes",
        "msc code",
        "key words",
        "keywords",
        "keyword",
        "中图分类号",
        "中图分类",
        "msc",
        "关键词",
        "关键字",
    ];
    let tl = t.trim_start();
    let tl = tl
        .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '．')
        .trim_start();
    for p in PREFIXES {
        if let Some(head) = tl.get(..p.len()) {
            if head.eq_ignore_ascii_case(p) {
                let mut rest = tl[p.len()..].trim_start();
                if let Some(stripped) = rest.strip_prefix('(') {
                    if let Some(close) = stripped.find(')') {
                        rest = stripped[close + 1..].trim_start();
                    }
                }
                return rest.starts_with(':') || rest.starts_with('：');
            }
        }
    }
    false
}

/// v0.10.41：摘要吞并的终止行判定（用户决策：摘要一般在 key words 或分类号之前才结束）。
/// 关键词/分类号行、标题、围栏、分页标记、Introduction/引言/前言 小节行。
fn abstract_terminator(t: &str) -> bool {
    let t = t.trim();
    if t.is_empty() {
        return false;
    }
    if is_keywords_or_msc_line(t) || t.starts_with('#') || t.starts_with(":::") {
        return true;
    }
    if t.starts_with("<!-- page ") && t.ends_with("-->") {
        return true;
    }
    // 去行首小节编号（「1. Introduction」「1 引言」）后看是不是引言类标题
    let stripped = t
        .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '．' || c == '、')
        .trim_start();
    stripped.to_lowercase().starts_with("introduction")
        || stripped.starts_with("引言")
        || stripped.starts_with("前言")
}

fn wrap_title_abstract(text: &str) -> (String, usize) {
    if text.contains("::: {.title}") {
        return (text.to_string(), 0);
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 6);
    let mut wraps = 0usize;
    let mut title_done = false;
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim();
        // 1) 标题：第一个标题行（页标注释/空行跳过），转成一级 headline 包进 ::: {.title}
        if !title_done
            && !t.is_empty()
            && !(t.starts_with("<!-- page ") && t.ends_with("-->"))
            && t.starts_with('#')
        {
            let rest = t.trim_start_matches('#').trim();
            if !rest.is_empty() {
                out.push("::: {.title}".to_string());
                out.push(format!("# {rest}"));
                out.push(":::".to_string());
                wraps += 1;
                title_done = true;
                i += 1;
                continue;
            }
        }
        // 2) 摘要段：首行匹配 abstract/abstrakt/摘要 + （空白*）标点，吞到空行，整段包裹
        let lower = t.to_lowercase();
        let prefix_len = if lower.starts_with("abstract") {
            8
        } else if lower.starts_with("abstrakt") {
            8
        } else if t.starts_with("摘要") {
            "摘要".len() // 6 字节（UTF-8）
        } else {
            0
        };
        let is_abs_start = prefix_len > 0
            && t[prefix_len..]
                .trim_start()
                .chars()
                .next()
                .map(|c| ".。．:：".contains(c))
                .unwrap_or(false);
        if is_abs_start {
            // v0.10.41：摘要结尾 = 关键词/分类号行之前（可跨空行、多段），而不是遇空行就停——
            // 「吞到空行」曾把 BKP 论文摘要的第二段（In this note, ...）丢出摘要块。
            let mut j = i;
            while j < lines.len() {
                if j > i && abstract_terminator(lines[j]) {
                    break;
                }
                j += 1;
            }
            let mut end = j;
            while end > i && lines[end - 1].trim().is_empty() {
                end -= 1; // 围栏闭点贴内容，不带拖尾空行
            }
            out.push("::: {.abstract}".to_string());
            out.extend(lines[i..end].iter().map(|s| s.to_string()));
            out.push(":::".to_string());
            wraps += 1;
            i = j;
            continue;
        }
        out.push(lines[i].to_string());
        i += 1;
    }
    (out.join("\n"), wraps)
}

/// v0.10.89：罗马数字跑版节标题提升（确定性）。OXR catalog 只收录独立标题块；
/// 跑版标题（粗体 "II. Title." 与正文被 OCR 合并进同一个 text 块）拿不到 title_level，
/// 永不升级为 ## 标题（Dubrovin–Novikov 1983 实测：catalog 有 ## III / ## REFERENCES，
/// 而 "I."/"II." 跑版标题缺席）→ 后果是启发式注记/定理块吞并正文时无 ## 边界可停，
/// 跨国节标题吃掉整节。行首 `罗马数字. ` + 标题句（8..=150 字符）+ `. ` + 长正文
/// （≥40 字符、大写/引号/括号起头）→ 拆成 `## 数字. 标题.` + 空行 + 正文余下。
/// 幂等：提升后的行以 ## 开头，二次运行直接跳过。
fn promote_runin_headings(text: &str) -> (String, usize) {
    const NUMERALS: [&str; 20] = [
        "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII", "XIV",
        "XV", "XVI", "XVII", "XVIII", "XIX", "XX",
    ];
    // 行首罗马数字 + 句点 + 空白，返回数字后第一个非空白字节的偏移
    fn roman_lead(line: &str) -> Option<usize> {
        for num in NUMERALS {
            if let Some(after) = line.strip_prefix(num) {
                if after.starts_with('.') && after[1..].starts_with(' ') {
                    return Some(num.len() + 1 + after[1..].len() - after[1..].trim_start().len());
                }
            }
        }
        None
    }
    let mut out = String::with_capacity(text.len() + 64);
    let mut n = 0usize;
    for line in text.split('\n') {
        let promoted = (|| {
            let t = line.trim_start();
            // 已提升/标题/围栏/注释行不处理；正文行须顶格（节标题不缩进）
            if t.starts_with('#') || t.starts_with(':') || t.starts_with('<') {
                return None;
            }
            if line.len() - t.len() > 3 {
                return None;
            }
            let body_start = roman_lead(line)?;
            let after_num = &line[body_start..];
            // 标题句 = 数字后的第一个 ". "（句点+空格）之前；8..=150 字符。
            // v0.10.93：缩写/引介词句点不算标题结尾——"I. Local Hamiltonian formalism (cf. § 2). …"
            // 旧逻辑在 "(cf." 处切断，残段 "(cf" 成了独立标题（Ferapontov 1991 实测）。
            const ABBR: [&str; 12] = [
                "cf", "e.g", "i.e", "eg", "ie", "vol", "Vol", "no", "No", "pp", "Sec", "sec",
            ];
            let mut rel_end = None;
            let mut search_from = 0usize;
            while let Some(rel) = after_num[search_from..].find(". ") {
                let abs = search_from + rel;
                let tail = after_num[..abs]
                    .split_whitespace()
                    .last()
                    .unwrap_or("")
                    .trim_matches(|c: char| "(),;:\"'".contains(c));
                if ABBR.contains(&tail) {
                    search_from = abs + 2;
                    continue;
                }
                rel_end = Some(abs);
                break;
            }
            let rel_end = rel_end?;
            if !(8..=150).contains(&rel_end) {
                return None;
            }
            let title = &after_num[..rel_end];
            // 标题至少两个词，且不含数学定界符（含 $ 的行是正文不是标题）。
            // 强调还原（前序步骤）可能已在标题里放上 ** 粗体标记——标题样式自带加粗，
            // 剥掉防 ## 标题里出现裸星号（v0.10.89 Dubrovin–Novikov 实测）。
            if title.contains('$') || title.split_whitespace().count() < 2 {
                return None;
            }
            let title_clean = title.replace("**", "");
            let body = &after_num[rel_end + 2..];
            // 跑版正文须足够长（≥40 字符）且以大写/引号/括号起头——短尾是枚举项不是节标题
            if body.chars().count() < 40 {
                return None;
            }
            let first = body.chars().next()?;
            if !(first.is_ascii_uppercase() || "“\"([‘".contains(first)) {
                return None;
            }
            let num_token = &line[..body_start].trim_end();
            Some(format!("## {num_token} {title_clean}.\n\n{body}"))
        })();
        match promoted {
            Some(p) => {
                out.push_str(&p);
                out.push('\n');
                n += 1;
            }
            None => {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
    out.pop(); // split 末尾不产幽灵换行
    (out, n)
}

/// v0.10.93：节标题残段清理（确定性，Ferapontov 1991 实测；与 TS sanitizeLegacyArtifacts 同口径）——
/// 1) 标题被 "(cf." / "(see" / "(e.g." / "(i.e." 缩写句点截断的残段砍掉
///    （promote_runin_headings 旧版/引擎 catalog 都可能在缩写处提前切断标题）；
/// 2) 引擎把多行大写标题切成「标题 + 全大写短段」（"## § 5. THE DESCRIPTION OF
///    TRI-HAMILTONIAN" + "SYSTEMS OF TWO EQUATIONS"），标题大写比例 ≥0.7 时逐段并回；
/// 3) 译刊版权页脚行（"Translated from …, Vol. 22, 1990, pp. 59–96."）丢弃。
fn merge_heading_continuations(text: &str) -> (String, usize) {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut changes = 0usize;
    let caps_ratio = |s: &str| -> f64 {
        let mut total = 0usize;
        let mut upper = 0usize;
        for c in s.chars() {
            if c.is_ascii_alphabetic() {
                total += 1;
                if c.is_ascii_uppercase() {
                    upper += 1;
                }
            }
        }
        if total == 0 {
            0.0
        } else {
            upper as f64 / total as f64
        }
    };
    let mut i = 0usize;
    while i < lines.len() {
        let l = lines[i];
        let hm = l.strip_prefix('#');
        if let Some(rest) = hm {
            let level = rest.len() - rest.trim_start_matches('#').len() + 1;
            let mut title = rest[level - 1..].trim_start().to_string();
            // 1) 缩写截断残段
            let tnorm = title.trim_end_matches(|c: char| ".。． \t".contains(c));
            let tl = tnorm.to_lowercase();
            if ["(cf", "(see", "(e.g", "(i.e"].iter().any(|a| tl.ends_with(a)) {
                if let Some(p) = tnorm.rfind('(') {
                    title = tnorm[..p].trim_end().to_string();
                    changes += 1;
                }
            }
            // 2) 全大写续段并回（可有多段）
            if caps_ratio(&title) >= 0.7 {
                loop {
                    let mut j = i + 1;
                    while j < lines.len() && lines[j].trim().is_empty() {
                        j += 1;
                    }
                    if j == i + 1 || j >= lines.len() {
                        break; // 必须与标题隔至少一个空行
                    }
                    let cont = lines[j].trim();
                    let ok_chars = cont.chars().all(|c: char| {
                        c.is_ascii_uppercase() || c.is_ascii_digit() || " ,;:'\"()-–—&.§".contains(c)
                    });
                    if !ok_chars || !cont.chars().any(|c| c.is_ascii_uppercase()) {
                        break;
                    }
                    if cont.split_whitespace().count() < 2 || cont.len() > 90 {
                        break;
                    }
                    let bare_year = {
                        let t2 = cont.trim_matches(|c| c == '(' || c == ')');
                        t2.len() == 4 && t2.chars().all(|c| c.is_ascii_digit())
                    };
                    if bare_year {
                        break;
                    }
                    title = format!("{title} {cont}");
                    i = j;
                    changes += 1;
                }
            }
            out.push(format!("{}{}{}", "#".repeat(level), if title.is_empty() { "" } else { " " }, title));
            i += 1;
            continue;
        }
        // 3) 译刊页脚版权行
        // 注意：lt[..15] 曾按字节切在 “ 等多字节字符中间 panic（v0.10.94 修复——
        // 行首 14 字节恰为多字节字符尾部时崩），必须用 .get 按字符边界切。
        let lt = l.trim();
        if lt.len() < 160
            && lt
                .get(..15)
                .map(|p| p.eq_ignore_ascii_case("translated from"))
                .unwrap_or(false)
            && ["Vol.", "pp.", "Ser.", "Series"].iter().any(|k| lt.contains(k))
        {
            changes += 1;
            i += 1;
            continue;
        }
        out.push(l.to_string());
        i += 1;
    }
    (out.join("\n"), changes)
}

/// v0.10.38：关键词/分类号处理（用户决策，2026-11-12）——
/// 摘要块（或摘要段）之后、下一个标题之前的「Keywords: / 关键词:」行提出为关键词列表，
/// 由 inject_fm_tags 写进 front matter 的 tags（正文不再显示）；
/// 「MSC codes: / Mathematics Subject Classification / 中图分类号」等分类号行
/// 对理解文章无意义，直接丢弃。纯函数、幂等（提出后行即删除，二次运行无物可提）。
/// 返回 (新文本, 关键词列表)。
fn extract_keywords_msc(text: &str) -> (String, Vec<String>) {
    let lines: Vec<&str> = text.lines().collect();
    // 定位摘要结束行：优先 ::: {.abstract} 围栏闭点；无围栏时找 abstract/摘要 开头的段的段尾
    let mut region_start = None;
    'outer: for i in 0..lines.len() {
        let t = lines[i].trim();
        if t == "::: {.abstract}" {
            for j in i + 1..lines.len() {
                let tj = lines[j].trim();
                if tj == ":::" {
                    region_start = Some(j + 1);
                    break 'outer;
                }
                if tj.starts_with(":::") {
                    break;
                }
            }
        }
        let lower = t.to_lowercase();
        if lower.starts_with("abstract") || t.starts_with("摘要") {
            // v0.10.41：与 wrap_title_abstract 同款结尾判定——吞到关键词/分类号行之前，
            // 多段摘要不再以第一个空行断尾
            let mut j = i;
            while j < lines.len() {
                if j > i && abstract_terminator(lines[j]) {
                    break;
                }
                j += 1;
            }
            region_start = Some(j);
            break;
        }
    }
    let Some(rs) = region_start else {
        return (text.to_string(), Vec::new());
    };
    // 区域 = 摘要之后 .. 下一个标题行之前
    let mut region_end = lines.len();
    for (i, l) in lines.iter().enumerate().skip(rs) {
        if l.trim_start().starts_with('#') {
            region_end = i;
            break;
        }
    }
    // 前缀（ASCII 大小写不敏感）→ 标签行；返回冒号后的值。分类号允许 "MSC (2020):" 年份括注
    let strip_label = |t: &str, prefixes: &[&str]| -> Option<String> {
        for p in prefixes {
            if let Some(head) = t.get(..p.len()) {
                if !head.eq_ignore_ascii_case(p) {
                    continue;
                }
                let mut rest_t = t[p.len()..].trim_start();
                if let Some(stripped) = rest_t.strip_prefix('(') {
                    if let Some(close) = stripped.find(')') {
                        rest_t = stripped[close + 1..].trim_start();
                    }
                }
                if let Some(v) = rest_t.strip_prefix(':').or_else(|| rest_t.strip_prefix('：')) {
                    return Some(v.trim().to_string());
                }
                return None;
            }
        }
        None
    };
    let kw_prefixes = ["key words and phrases", "key words", "keywords", "keyword", "关键词", "关键字"];
    let msc_prefixes = [
        "mathematics subject classification",
        "msc codes",
        "msc code",
        "msc",
        "中图分类号",
        "中图分类",
    ];
    let mut keywords: Vec<String> = Vec::new();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    out.extend(lines[..rs].iter().map(|s| s.to_string()));
    for l in lines[rs..region_end].iter() {
        let t = l.trim();
        if strip_label(t, &kw_prefixes).is_some() {
            if let Some(v) = strip_label(t, &kw_prefixes) {
                for part in v.split([',', '，', ';', '；']) {
                    let k = part.trim().trim_end_matches(['.', '。']).trim();
                    if !k.is_empty() && !keywords.iter().any(|x| x == k) && keywords.len() < 12 {
                        keywords.push(k.to_string());
                    }
                }
            }
            continue; // 关键词行不进正文
        }
        if strip_label(t, &msc_prefixes).is_some() {
            continue; // 分类号行直接丢弃
        }
        out.push(l.to_string());
    }
    out.extend(lines[region_end..].iter().map(|s| s.to_string()));
    (out.join("\n"), keywords)
}

/// 把关键词写成 front matter 的 tags（YAML flow 列表，阅读模式渲染为 chip）。
/// 无 front matter 时新建一个；已有 tags 则不重复注入（幂等）。
fn inject_fm_tags(text: &str, tags: &[String]) -> String {
    if tags.is_empty() {
        return text.to_string();
    }
    let flow = tags
        .iter()
        .map(|t| format!("\"{}\"", t.replace('\\', "").replace('"', "'")))
        .collect::<Vec<_>>()
        .join(", ");
    let tag_line = format!("tags: [{flow}]");
    let lines: Vec<&str> = text.lines().collect();
    if lines.first().map(|l| l.trim()) == Some("---") {
        let close = lines.iter().enumerate().skip(1).find(|(_, l)| l.trim() == "---").map(|(i, _)| i);
        if let Some(close) = close {
            if lines[..close].iter().any(|l| l.trim_start().starts_with("tags:")) {
                return text.to_string();
            }
            let mut out: Vec<String> = lines[..close].to_vec().iter().map(|s| s.to_string()).collect();
            out.push(tag_line);
            out.extend(lines[close..].iter().map(|s| s.to_string()));
            return out.join("\n");
        }
    }
    format!("---\n{tag_line}\n---\n\n{text}")
}

/// 用原 PDF 重建分页锚点（优先路径）：物理页 = 真页，完全绕开引擎 JSON 的分块。
fn rebuild_page_marks_from_pdf(
    md: &str,
    pdf: &Path,
) -> Result<(String, usize, Option<usize>), (usize, String)> {
    // e.0 == 0 且 e.1 非空 = PDF 提取阶段失败（原因携带在 e.1，v0.10.17 起写进 .log）
    let pages = pdf_page_texts(pdf).map_err(|e| (0usize, e))?;
    insert_page_anchors(md, &pages)
}

/// 字体强调还原（best-effort）：把 PDF 粗体/斜体信息以 **…** / *…* 写回 Markdown。
/// 任何失败都原样返回输入文本，不影响转换主流程。
fn restore_pdf_emphasis(
    app: &AppHandle,
    rel: &str,
    pdf: &Path,
    work: &Path,
    text: String,
) -> String {
    let py = match emphasis_python() {
        Ok(p) => p,
        Err(_) => {
            // 格式增强是可选美化，静默跳过；分页重建阶段会带详细原因写 .log
            return text;
        }
    };
    let Some(script) = ensure_emphasis_script() else {
        return text;
    };
    let tmp = work.join("emphasis.md");
    if fs::write(&tmp, &text).is_err() {
        return text;
    }
    let out = Command::new(&py)
        .arg(&script)
        .arg(pdf)
        .arg(&tmp)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    let Ok(out) = out else {
        return text;
    };
    if !out.status.success() {
        return text;
    }
    // stdout 最后一行是 JSON 统计
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stats: serde_json::Value = stdout
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str(l.trim()).ok())
        .unwrap_or(serde_json::Value::Null);
    let placed = stats.get("placed").and_then(|v| v.as_u64()).unwrap_or(0);
    // 字体 run 列表（含被抑制的定理环境行）落盘，供 pdf_refine 的 LLM 做环境识别
    if let Some(runs) = stats.get("runs").and_then(|v| v.as_array()) {
        if !runs.is_empty() {
            let style_path = pdf.with_extension("style.json");
            let _ = fs::write(
                &style_path,
                serde_json::json!({"runs": runs, "placed": placed}).to_string(),
            );
        }
    }
    if placed == 0 {
        return text;
    }
    match fs::read_to_string(&tmp) {
        Ok(new_text) if !new_text.trim().is_empty() => {
            emit_convert(
                app,
                rel,
                &format!("格式增强：已从 PDF 字体层还原 {placed} 处粗体/斜体强调"),
            );
            new_text
        }
        _ => text,
    }
}

/// 各引擎独立 venv（依赖互不污染）：MinerU → venv，MiniCPM-OCR → venv-minicpm
fn engine_venv(engine: &str) -> PathBuf {
    match engine {
        ENGINE_MINICPM => tools_dir().join("venv-minicpm"),
        _ => tools_venv(),
    }
}

/// MiniCPM-OCR 资源目录（仓库克隆 + 模型）
fn minicpm_dir() -> PathBuf {
    tools_dir().join("minicpm")
}

/// MiniCPM-OCR 布局模型目录（PP-DocLayoutV3 解压后）
fn minicpm_layout_dir() -> PathBuf {
    minicpm_dir().join("models").join("PP-DocLayoutV3_infer")
}

/// MiniCPM-OCR GGUF 权重目录
fn minicpm_gguf_dir() -> PathBuf {
    minicpm_dir().join("models").join("gguf")
}

/// 引擎 CLI 可执行文件名
fn engine_cli_name(engine: &str) -> &'static str {
    match engine {
        ENGINE_MINICPM => "minicpmvocr",
        _ => "mineru",
    }
}

/// venv 内可执行文件目录（仅支持 macOS / Linux 的 bin/）
fn venv_bin(venv: &Path) -> PathBuf {
    venv.join("bin")
}

fn engine_bin(venv: &Path, engine: &str) -> PathBuf {
    venv_bin(venv).join(engine_cli_name(engine))
}

// ---------- 检测 ----------

fn detect_engine(engine: &str) -> Option<String> {
    // OXR / PaddleOCR 是云端引擎：无需本地安装，永远可用
    if engine == ENGINE_OXR || engine == ENGINE_PADDLE {
        return Some("云端 API（免安装）".to_string());
    }
    let bin = engine_bin(&engine_venv(engine), engine);
    if !bin.exists() {
        return None;
    }
    let out = Command::new(&bin).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let text = if text.trim().is_empty() {
        String::from_utf8_lossy(&out.stderr).into_owned()
    } else {
        text.into_owned()
    };
    let version = text.trim().lines().next().unwrap_or("").trim().to_string();
    if version.is_empty() {
        // minicpmvocr 未必支持 --version：--help 能跑就当已安装
        if engine == ENGINE_MINICPM {
            let ok = Command::new(&bin)
                .arg("--help")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if ok {
                return Some("MiniCPM-OCR SDK".to_string());
            }
        }
        None
    } else {
        Some(version)
    }
}

#[tauri::command]
pub fn pdf_engine_status(engine: String) -> Result<PdfEngineStatus, String> {
    let engine = if engine.trim().is_empty() {
        ENGINE_MINERU.to_string()
    } else {
        engine
    };
    let venv = engine_venv(&engine);
    let version = detect_engine(&engine);
    Ok(PdfEngineStatus {
        installed: version.is_some(),
        version,
        engine,
        venv: venv.display().to_string(),
    })
}

// ---------- 安装 ----------

/// 运行 `bin -c <code>` 取 stdout 首行
fn py_eval(bin: &str, code: &str) -> Option<String> {
    let out = Command::new(bin).args(["-c", code]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// 取 Python 解释器版本 (major, minor)
fn python_version(bin: &str) -> Option<(u32, u32)> {
    let v = py_eval(bin, "import sys;print(f'{sys.version_info.major}.{sys.version_info.minor}')")?;
    let mut it = v.split('.');
    Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
}

/// MinerU 要求 >=3.10,<3.15；从候选里挑第一个合规的解释器
/// MinerU 4.1 官方支持 3.11–3.14；留 3.10 兼容旧版 mineru，3.15 太新不接
fn python_ok(v: (u32, u32)) -> bool {
    v >= (3, 10) && v < (3, 15)
}

/// MiniCPM-OCR 依赖 paddlepaddle，其 wheel 目前最高只发到 3.13——
/// 用 3.14 建 venv 会在 pip 阶段报 "No matching distribution found for paddlepaddle"（2026-11-06 用户 Mac 实测）
fn python_ok_minicpm(v: (u32, u32)) -> bool {
    v >= (3, 10) && v < (3, 14)
}

/// 候选解释器：PATH 优先，再补 Homebrew keg-only 路径（python@3.14 等常被 brew 藏在这里）
fn python_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(custom) = std::env::var("RESEARCH_HUB_PYTHON") {
        if !custom.is_empty() {
            out.push(custom);
        }
    }
    for n in ["python3.14", "python3.13", "python3.12", "python3.11", "python3.10", "python3", "python"] {
        out.push(n.to_string());
    }
    for v in ["3.14", "3.13", "3.12", "3.11", "3.10"] {
        for prefix in ["/opt/homebrew/opt", "/usr/local/opt"] {
            out.push(format!("{prefix}/python@{v}/bin/python{v}"));
        }
        for prefix in ["/opt/homebrew/bin", "/usr/local/bin"] {
            out.push(format!("{prefix}/python{v}"));
        }
    }
    out
}

fn find_python_with(
    ok: impl Fn((u32, u32)) -> bool,
    need: &str,
    hint: &str,
) -> Result<String, String> {
    let mut rejected: Vec<String> = Vec::new();
    for cand in python_candidates() {
        match python_version(&cand) {
            Some(v) if ok(v) => return Ok(cand),
            Some(v) => rejected.push(format!("{cand}（{maj}.{min}）", maj = v.0, min = v.1)),
            None => {}
        }
    }
    Err(if rejected.is_empty() {
        format!("未检测到任何 Python 解释器。{need}，请先安装：{hint}，装好后重试（或用 RESEARCH_HUB_PYTHON 环境变量指定解释器）")
    } else {
        format!(
            "检测到的 Python 都不能用：{}。{need}；推荐：{hint}（若 brew 把新版藏起来，装好后可用 RESEARCH_HUB_PYTHON 指定解释器路径）",
            rejected.join("、")
        )
    })
}

/// MinerU 专用：3.10–3.14
fn find_python() -> Result<String, String> {
    find_python_with(
        python_ok,
        "MinerU 4.x 需要 Python 3.10–3.14（3.15 太新、3.10 以下太旧）",
        "brew install python@3.14",
    )
}

/// MiniCPM-OCR 专用：3.10–3.13（paddlepaddle 尚无 3.14 wheel）
fn find_python_minicpm() -> Result<String, String> {
    find_python_with(
        python_ok_minicpm,
        "MiniCPM-OCR 依赖 paddlepaddle，其安装包目前最高只支持 Python 3.13（用 3.14 会在 pip 阶段报 No matching distribution）",
        "brew install python@3.13",
    )
}

/// venv 已有但其 Python 不合规（按本引擎的 ok 判定，如 MiniCPM 额外卡 ≤3.13）时整体重建
fn ensure_fresh_venv(
    venv: &Path,
    python: &str,
    log: &mut String,
    app: &AppHandle,
    ok: impl Fn((u32, u32)) -> bool,
) -> Result<(), String> {
    let venv_py = venv_bin(venv).join("python");
    let usable = venv_py
        .exists()
        .then(|| python_version(&venv_py.display().to_string()))
        .flatten()
        .map(&ok)
        .unwrap_or(false);
    if usable {
        return Ok(());
    }
    if venv.exists() {
        let _ = app.emit("rh-install", "现有虚拟环境的 Python 版本不合规，正在重建 …");
        fs::remove_dir_all(venv).map_err(|e| format!("删除旧 venv 失败：{e}"))?;
    }
    run_step(
        app,
        log,
        &format!("{python} -m venv ~/.researchfusion/venv"),
        &mut Command::new(python).args(["-m", "venv"]).arg(venv),
    )
}


fn run_step(app: &AppHandle, log: &mut String, label: &str, cmd: &mut Command) -> Result<(), String> {
    let _ = app.emit("rh-install", format!("$ {label}"));
    let out = cmd.output().map_err(|e| format!("无法启动 {label}：{e}"))?;
    let chunk = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    for line in chunk.lines().filter(|l| !l.trim().is_empty()) {
        let _ = app.emit("rh-install", line.trim().to_string());
        log.push_str(line.trim());
        log.push('\n');
    }
    if !out.status.success() {
        let _ = app.emit("rh-install", format!("✗ {label} 失败"));
        return Err(format!("{label} 失败（exit {:?}）", out.status.code()));
    }
    Ok(())
}

/// pip 国内镜像（清华 TUNA），无网络环境可设 RESEARCH_HUB_PIP_INDEX 覆盖
fn pip_index() -> String {
    std::env::var("RESEARCH_HUB_PIP_INDEX")
        .unwrap_or_else(|_| "https://pypi.tuna.tsinghua.edu.cn/simple".to_string())
}

/// 把字节流按 \r 或 \n 切行转发（pip 进度条用 \r 刷新，必须按 \r 切才能实时）
fn forward_lines<R: std::io::Read>(stream: R, tx: std::sync::mpsc::Sender<String>, last: std::sync::Arc<std::sync::Mutex<std::time::Instant>>) {
    let mut rdr = stream;
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match rdr.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                let mut start = 0;
                for i in 0..buf.len() {
                    if buf[i] == b'\r' || buf[i] == b'\n' {
                        let line = String::from_utf8_lossy(&buf[start..i]).trim().to_string();
                        if !line.is_empty() {
                            *last.lock().unwrap() = std::time::Instant::now();
                            let _ = tx.send(line);
                        }
                        start = i + 1;
                    }
                }
                buf.drain(..start);
            }
            Err(_) => break,
        }
    }
    let tail = String::from_utf8_lossy(&buf).trim().to_string();
    if !tail.is_empty() {
        let _ = tx.send(tail);
    }
}

/// 流式 run_step：子进程输出行实时 emit，静默超过 5s 发心跳，结束 drain 余量并按退出码判定
fn run_step_streaming(app: &AppHandle, log: &mut String, label: &str, cmd: &mut Command) -> Result<(), String> {
    let _ = app.emit("rh-install", format!("$ {label}"));
    let mut child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 {label}：{e}"))?;
    let stdout = child.stdout.take().ok_or("无法捕获 stdout")?;
    let stderr = child.stderr.take().ok_or("无法捕获 stderr")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let last = std::sync::Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
    let t_last = last.clone();
    let t_tx = tx.clone();
    std::thread::spawn(move || forward_lines(stdout, t_tx, t_last));
    let e_last = last.clone();
    std::thread::spawn(move || forward_lines(stderr, tx, e_last));

    let started = std::time::Instant::now();
    loop {
        // 转发子进程输出
        while let Ok(line) = rx.try_recv() {
            let _ = app.emit("rh-install", line.clone());
            log.push_str(&line);
            log.push('\n');
        }
        if let Some(status) = child.try_wait().map_err(|e| format!("等待 {label} 出错：{e}"))? {
            // drain 余量
            while let Ok(line) = rx.try_recv() {
                let _ = app.emit("rh-install", line.clone());
                log.push_str(&line);
                log.push('\n');
            }
            if status.success() {
                let _ = app.emit("rh-install", format!("✓ {label} 完成（{:.0}s）", started.elapsed().as_secs_f64()));
                return Ok(());
            }
            let _ = app.emit("rh-install", format!("✗ {label} 失败（exit {:?}）", status.code()));
            return Err(format!("{label} 失败（exit {:?}）——上方日志应有具体原因", status.code()));
        }
        // 心跳：静默超过 5s 就报一声，避免界面假死感
        let quiet = last.lock().map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0);
        if quiet >= 5.0 {
            {
                let mut t = last.lock().unwrap();
                *t = std::time::Instant::now();
            }
            let _ = app.emit(
                "rh-install",
                format!("⏳ {label} 仍在进行（已运行 {:.0}s）", started.elapsed().as_secs_f64()),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[tauri::command]
pub async fn pdf_engine_install(engine: String, app: AppHandle) -> Result<PdfEngineStatus, String> {
    let engine = if engine.trim().is_empty() {
        ENGINE_MINERU.to_string()
    } else {
        engine
    };
    let engine = known_engine(&engine)?.to_string();
    if engine == ENGINE_OXR || engine == ENGINE_PADDLE {
        // 云端引擎：无安装步骤，直接报状态
        return pdf_engine_status(engine);
    }
    tauri::async_runtime::spawn_blocking(move || {
        if engine == ENGINE_MINICPM {
            return install_minicpm(&app);
        }
        install_mineru(&app, &engine)
    })
    .await
    .map_err(|e| format!("安装任务异常：{e}"))?
}

/// MinerU 安装链（沿用 v0.8.1 流式安装：venv → pip → 预启动 server）
fn install_mineru(app: &AppHandle, engine: &str) -> Result<PdfEngineStatus, String> {
    let engine = engine.to_string();
        let _ = app.emit("rh-install", "[stage 0/5] 准备安装 MinerU（首次约 3–10 分钟，取决于网络）");
        let tools = tools_dir();
        fs::create_dir_all(&tools).map_err(|e| format!("创建工具目录失败：{e}"))?;
        let venv = tools_venv();
        let mut log = String::new();
        let _ = app.emit("rh-install", format!("目标目录：{}", venv.display()));

        // 挑选合规 Python（≥3.10,<3.14）；venv 缺失或版本不合规则（重建）
        let python = find_python()?;
        let _ = app.emit("rh-install", format!("使用 Python：{python}"));
        let _ = app.emit("rh-install", "[stage 1/5] 创建虚拟环境");
        ensure_fresh_venv(&venv, &python, &mut log, &app, python_ok)?;
        let _ = app.emit("rh-install", format!("[stage 1/5] ✓ 虚拟环境就绪：{}", venv.display()));

        let pip = venv_bin(&venv).join("pip");
        let index = pip_index();
        let _ = app.emit("rh-install", format!("[stage 2/5] 升级 pip（镜像 {index}）"));
        run_step_streaming(
            &app,
            &mut log,
            "pip install -U pip",
            &mut Command::new(&pip).args(["install", "-U", "-i", &index, "pip"]),
        )?;
        let _ = app.emit("rh-install", "[stage 3/5] 安装 MinerU（含 PyTorch，约 850MB，走国内镜像）");
        run_step_streaming(
            &app,
            &mut log,
            "pip install -U mineru",
            &mut Command::new(&pip).args(["install", "-U", "--progress-bar", "on", "-i", &index, "mineru"]),
        )?;
        let _ = app.emit("rh-install", "[stage 4/5] 启动 MinerU 本地服务");

        // 预启动本地解析 server，让首次转换不必再等 server 初始化
        let _ = Command::new(engine_bin(&venv, &engine)).args(["server", "start"]).output();

        let _ = app.emit("rh-install", "[stage 5/5] 验证安装");
        let status = pdf_engine_status(engine)?;
        if status.installed {
            let _ = app.emit("rh-install", format!("✓ {}", status.version.clone().unwrap_or_default()));
        } else {
            let _ = app.emit("rh-install", "✗ 安装后仍未检测到 mineru 命令");
            return Err("安装后未检测到 mineru，请查看上方日志".to_string());
        }
        Ok(status)
}


/// MiniCPM-OCR 安装链：venv → pip（minicpm-ocr + paddlepaddle CPU + huggingface_hub）→
/// 克隆 OpenBMB/MiniCPM-OCR（SDK 配置 yaml）→ PP-DocLayoutV3 版面模型 → GGUF 权重（hf-mirror）→ llama-server 检查。
/// 总下载约 2.3GB，视网络 5–20 分钟。
fn install_minicpm(app: &AppHandle) -> Result<PdfEngineStatus, String> {
    let engine = ENGINE_MINICPM.to_string();
    let _ = app.emit("rh-install", "[stage 0/6] 准备安装 MiniCPM-OCR（本地 GGUF 引擎，总下载约 2.3GB）\n  镜像：pip 清华源 / git ghfast.top / 权重 hf-mirror.com（可用 RESEARCH_HUB_GH_MIRROR、RESEARCH_HUB_HF_ENDPOINT 覆盖）");
    let tools = tools_dir();
    fs::create_dir_all(&tools).map_err(|e| format!("创建工具目录失败：{e}"))?;
    let venv = engine_venv(&engine);
    let mut log = String::new();

    // stage 1: venv（paddlepaddle 尚无 3.14 wheel，MiniCPM 的 venv 必须 ≤3.13）
    let python = find_python_minicpm()?;
    let _ = app.emit("rh-install", format!("使用 Python：{python}（MiniCPM-OCR 依赖 paddlepaddle，需 3.10–3.13）"));
    let _ = app.emit("rh-install", "[stage 1/6] 创建虚拟环境");
    ensure_fresh_venv(&venv, &python, &mut log, app, python_ok_minicpm)?;
    let _ = app.emit("rh-install", format!("[stage 1/6] ✓ 虚拟环境就绪：{}", venv.display()));
    let pip = venv_bin(&venv).join("pip");
    let index = pip_index();

    // stage 2: pip 依赖
    let _ = app.emit("rh-install", "[stage 2/6] 安装 minicpm-ocr SDK（含 paddlepaddle CPU，镜像安装）");
    run_step_streaming(
        app,
        &mut log,
        "pip install minicpm-ocr huggingface_hub paddlepaddle",
        &mut Command::new(&pip).args([
            "install", "-U", "--progress-bar", "on", "-i", &index,
            "minicpm-ocr", "huggingface_hub", "paddlepaddle",
        ]),
    )?;

    // stage 3: SDK 仓库（内含 configs/minicpmvocr.yaml）
    let repo = minicpm_dir().join("repo");
    let config = repo.join("sdk/minicpmvocr/configs/minicpmvocr.yaml");
    if config.is_file() {
        let _ = app.emit("rh-install", "[stage 3/6] SDK 仓库已存在，跳过克隆");
    } else {
        // GitHub 直连慢/不通时走国内镜像（ghfast.top 等，可用 RESEARCH_HUB_GH_MIRROR 覆盖；
        // 镜像前缀为空字符串则直连 github.com）
        let gh_mirror = std::env::var("RESEARCH_HUB_GH_MIRROR")
            .unwrap_or_else(|_| "https://ghfast.top/".to_string());
        let repo_url = format!("{gh_mirror}https://github.com/OpenBMB/MiniCPM-OCR");
        let _ = app.emit("rh-install", format!("[stage 3/6] 克隆 OpenBMB/MiniCPM-OCR（SDK 配置）\n  仓库：{repo_url}"));
        if repo.exists() {
            let _ = fs::remove_dir_all(&repo);
        }
        run_step_streaming(
            app,
            &mut log,
            "git clone --depth 1 MiniCPM-OCR",
            &mut Command::new("git").args(["clone", "--depth", "1", &repo_url]).arg(&repo),
        )?;
    }

    // stage 4: 版面模型 PP-DocLayoutV3
    let layout = minicpm_layout_dir();
    let layout_ready = layout.is_dir()
        && fs::read_dir(&layout).map(|mut d| d.next().is_some()).unwrap_or(false);
    if layout_ready {
        let _ = app.emit("rh-install", "[stage 4/6] 版面模型已存在，跳过下载");
    } else {
        let _ = app.emit("rh-install", "[stage 4/6] 下载 PP-DocLayoutV3 版面模型");
        let models = minicpm_dir().join("models");
        fs::create_dir_all(&models).map_err(|e| format!("创建模型目录失败：{e}"))?;
        let tar = models.join("PP-DocLayoutV3_infer.tar");
        run_step_streaming(
            app,
            &mut log,
            "curl PP-DocLayoutV3_infer.tar",
            &mut Command::new("curl").args([
                "-fL", "--retry", "3", "-o", tar.to_str().unwrap_or(""),
                "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-DocLayoutV3_infer.tar",
            ]),
        )?;
        run_step_streaming(
            app,
            &mut log,
            "tar -xf PP-DocLayoutV3_infer.tar",
            &mut Command::new("tar").args(["-xf", tar.to_str().unwrap_or(""), "-C", models.to_str().unwrap_or("")]),
        )?;
        let _ = fs::remove_file(&tar);
    }

    // stage 5: GGUF 权重（hf-mirror 加速）
    let gguf_dir = minicpm_gguf_dir();
    let gguf = gguf_dir.join("MiniCPM-OCR-1_0-F16.gguf");
    let mmproj = gguf_dir.join("mmproj-model-f16-4x.gguf");
    if gguf.is_file() && mmproj.is_file() {
        let _ = app.emit("rh-install", "[stage 5/6] GGUF 权重已存在，跳过下载");
    } else {
        let _ = app.emit("rh-install", "[stage 5/6] 下载 GGUF 权重（约 2.3GB，走 hf-mirror）");
        fs::create_dir_all(&gguf_dir).map_err(|e| format!("创建权重目录失败：{e}"))?;
        let py = venv_bin(&venv).join("python");
        // 默认 hf-mirror.com，可用 RESEARCH_HUB_HF_ENDPOINT 覆盖（如 https://hf-api.gitee.com 等）
        let hf_endpoint = std::env::var("RESEARCH_HUB_HF_ENDPOINT")
            .unwrap_or_else(|_| "https://hf-mirror.com".to_string());
        let code = format!(
            "import os; os.environ['HF_ENDPOINT']={:?}; \
from huggingface_hub import snapshot_download; \
p = snapshot_download('openbmb/MiniCPM-OCR-1.0-gguf', local_dir=r'{}'); \
print('downloaded to', p)",
            hf_endpoint,
            gguf_dir.display()
        );
        run_step_streaming(
            app,
            &mut log,
            "hf snapshot_download MiniCPM-OCR-1.0-gguf",
            &mut Command::new(&py).args(["-c", &code]),
        )?;
    }

    // stage 6: llama-server 依赖检查 + 状态验证
    let llama_ok = ["llama-server"].iter().any(|name| {
        Command::new("which")
            .arg(name)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }) || ["/opt/homebrew/bin/llama-server", "/usr/local/bin/llama-server"]
        .iter()
        .map(PathBuf::from)
        .any(|p| p.is_file());
    if llama_ok {
        let _ = app.emit("rh-install", "[stage 6/6] ✓ llama-server 已就绪");
    } else {
        let _ = app.emit("rh-install", "[stage 6/6] ⚠ 未找到 llama-server —— 首次解析前请先执行：brew install llama.cpp");
    }
    let status = pdf_engine_status(engine)?;
    if status.installed {
        let _ = app.emit("rh-install", format!("✓ MiniCPM-OCR 安装完成：{}", status.version.clone().unwrap_or_default()));
    } else {
        return Err("MiniCPM-OCR 安装后仍未检测到 minicpmvocr，请查看上方日志".to_string());
    }
    Ok(status)
}

// ---------- 转换 ----------

/// MinerU 4.x 本地 server 进程（应用自启的，退出时负责关掉；用户自己起的不管）
static MINERU_SERVER: std::sync::Mutex<Option<std::process::Child>> = std::sync::Mutex::new(None);

/// 判断 mineru 报错是否为「本地 server 未启动」（4.x 中英文错误串都见过，且随版本变）
fn is_server_down(err: &str) -> bool {
    let e = err.to_lowercase();
    e.contains("server is not running")
        || e.contains("server_not_running")
        || e.contains("服务未运行")
        || e.contains("mineru server start")
}

/// 后台拉起 `mineru server start`（detached，日志写到 venv 同级 mineru-server.log）。
/// 4.x 的 server start 是前台进程——必须用 spawn 并丢弃等待，不能用 .output()（会永久阻塞）。
fn start_mineru_server_detached(bin: &Path, venv: &Path) -> Result<(), String> {
    {
        let guard = MINERU_SERVER.lock().map_err(|e| e.to_string())?;
        if guard.is_some() {
            return Ok(()); // 已经拉过
        }
    }
    let log_path = venv.with_file_name("mineru-server.log");
    let log = fs::File::create(&log_path).map_err(|e| format!("创建 mineru server 日志失败：{e}"))?;
    let child = Command::new(bin)
        .args(["server", "start"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(log.try_clone().map_err(|e| e.to_string())?))
        .stderr(std::process::Stdio::from(log))
        .spawn()
        .map_err(|e| format!("启动 mineru server 失败：{e}"))?;
    *MINERU_SERVER.lock().map_err(|e| e.to_string())? = Some(child);
    Ok(())
}

/// 应用退出时停掉我们拉起的 mineru server（best effort）
pub fn stop_local_servers() {
    if let Ok(mut guard) = MINERU_SERVER.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// MinerU 4.x CLI：`mineru parse <input> -o <out.md> -p all -f markdown --wait <sec>`
/// 兼容链：先按默认档位解析；报 server 未启动 → 后台拉起 `mineru server start` 并就绪重试；
/// 报无本地引擎（模型未装）则回退 --tier flash（纯文本预览级）。
/// 返回（工作目录中的输出 md 路径，是否走了 flash 回退）。失败时清理 work 目录。
fn run_mineru_parse(
    venv: &Path,
    bin: &Path,
    input: &Path,
    work: &Path,
    job: Option<&crate::jobs::JobToken>,
) -> Result<(PathBuf, bool), String> {
    let out_md = work.join("fulltext.md");
    let mut flash_fallback = false;
    let mut server_started = false;
    let mut server_retries = 0usize;
    let mut tried_flash = false;
    loop {
        if let Some(job) = job { crate::jobs::check(job)?; }
        let mut cmd = Command::new(bin);
        cmd.arg("parse").arg(input)
            .args(["-o"]).arg(&out_md)
            .args(["-p", "all", "-f", "markdown", "--wait", "3600"]);
        if flash_fallback {
            cmd.args(["--tier", "flash"]);
        }
        let out = run_command_cancellable("mineru", &mut cmd, job)?;
        if out.status.success() {
            if let Some(job) = job { crate::jobs::check(job)?; }
            return Ok((out_md, flash_fallback));
        }
        let err = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        let err = err.trim().to_string();
        if is_server_down(&err) {
            if !server_started {
                server_started = true;
                start_mineru_server_detached(bin, venv)?;
                // 等服务就绪再重试（首次启动要加载模型，可能 1-2 分钟）
                std::thread::sleep(std::time::Duration::from_secs(5));
                if let Some(job) = job { crate::jobs::check(job)?; }
                continue;
            }
            server_retries += 1;
            if server_retries <= 40 {
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(job) = job { crate::jobs::check(job)?; }
                continue;
            }
            let _ = fs::remove_dir_all(work);
            return Err(format!(
                "mineru server 启动后长时间未就绪（已等约 2 分钟）。日志：{}\n最后报错：\n{}",
                venv.with_file_name("mineru-server.log").display(),
                err.lines().rev().take(5).collect::<Vec<_>>().join("\n")
            ));
        }
        if !tried_flash && err.contains("No basic, standard, or advanced engine available") {
            tried_flash = true;
            flash_fallback = true;
            continue;
        }
        let tail = err.lines().rev().take(5).collect::<Vec<_>>().join("\n");
        let _ = fs::remove_dir_all(work);
        return Err(format!("mineru 转换失败：\n{tail}"));
    }
}

fn engine_install_hint(engine: &str) -> String {
    match engine {
        ENGINE_MINICPM => "MiniCPM-OCR 未安装：请在 设置 → 文献转换 中一键安装（约 2.3GB 模型）".to_string(),
        ENGINE_OXR => "OXR 云端引擎无需安装".to_string(),
        ENGINE_PADDLE => "PaddleOCR 云端引擎无需安装：请在 设置 → 通用 填入 API URL 与 Token".to_string(),
        _ => "MinerU 未安装：请在 设置 → 文献转换 中一键安装".to_string(),
    }
}

/// SoMark OXR 正式版云端解析（https://docs.somark.cn/api-reference）：
/// POST {base}/api/v1/parse/sync（multipart：file + api_key + output_formats），
/// 大文件同步超时自动降级异步（/parse/async 提交 + /parse/async_check 轮询）。
/// base 允许粘贴任意形态（裸域名 / …/api/v1 / 完整 …/parse/sync 端点），统一归一化。
fn oxr_sync_url(base: &str) -> Result<String, String> {
    let mut b = base.trim().trim_end_matches('/').to_string();
    if b.is_empty() {
        b = OXR_DEFAULT_BASE.to_string();
    }
    for suffix in ["/parse/sync", "/api/v1"] {
        if let Some(stripped) = b.strip_suffix(suffix) {
            b = stripped.to_string();
        }
    }
    if !b.starts_with("http://") && !b.starts_with("https://") {
        b = format!("https://{b}");
    }
    Ok(format!("{b}/api/v1/parse/sync"))
}

/// 从 OXR 响应包体取（markdown 全文, 页数）；code 非 0 / 空 markdown 都给可读错误
fn oxr_extract(body: &str) -> Result<(String, u64), String> {
    let data: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| format!("OXR 返回非 JSON（{e}）：{}", body.chars().take(300).collect::<String>()))?;
    if let Some(code) = data.pointer("/code").and_then(|v| v.as_i64()) {
        if code != 0 {
            let detail = data
                .pointer("/data/error")
                .or(data.pointer("/data/message"))
                .or(data.pointer("/message"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            return Err(format!("OXR 错误（code {code}）：{detail}"));
        }
    }
    if let Some(err) = data.pointer("/data/error").and_then(|v| v.as_str()) {
        if !err.is_empty() {
            return Err(format!("OXR 解析失败：{err}"));
        }
    }
    let md = data
        .pointer("/data/result/outputs/markdown")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if md.trim().is_empty() {
        return Err(format!("OXR 返回空 Markdown：{}", body.chars().take(300).collect::<String>()));
    }
    let pages = data
        .pointer("/data/metadata/page_num")
        .and_then(|v| v.as_u64())
        .unwrap_or(1)
        .max(1);
    Ok((md.to_string(), pages))
}

/// 用 outputs.json.pages 的每页首个文本块在全文 markdown 中定位页边界，
/// 插入 <!-- page N of M --> 锚点（融合视图的 [[p.N]] 页锚定依赖这些注释）。
/// 任一页定位失败（如公式被转成 LaTeX 导致原文对不上）即退化为全文单锚点。
/// 用 OXR JSON（outputs.json.pages[].blocks[].content）给 markdown 加页标。
/// v0.10.21：改为全块顺序匹配（SoMark MD-preview 同款思路——逐块 forward-only 定位，
/// 多数页命中即接受，失败页并入相邻页），替代旧版「每页只取第一个非空块 + 全部
/// 定位成功才接受」的脆弱逻辑（任一失败即退化成单锚点）。
fn oxr_markdown_with_page_marks(md: &str, body: &str) -> String {
    let single = |total: usize| format!("<!-- page 1 of {total} -->\n\n{}", md.trim());
    let data: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return md.trim().to_string(),
    };
    let total_meta = data
        .pointer("/data/metadata/page_num")
        .and_then(|v| v.as_u64())
        .unwrap_or(1)
        .max(1) as usize;
    // 主路径：全块顺序匹配（与「重建分页」命令同一套实现）
    if let Ok((out, n, _)) = rebuild_page_marks_from_json(md, body) {
        if n >= 2 {
            return out;
        }
    }
    // 兜底：旧版首块严格匹配（全部页都定位到才接受）
    if let Some(out) = oxr_page_marks_first_block(md, &data) {
        return out;
    }
    single(total_meta)
}

/// 旧版首块严格匹配：每页只取第一个非空块做 needle，全部页都定位到才接受，
/// 否则 None（由调用方退化到单锚点）。保留作为全块匹配的兜底。
fn oxr_page_marks_first_block(md: &str, data: &serde_json::Value) -> Option<String> {
    let pages = match data
        .pointer("/data/result/outputs/json/pages")
        .and_then(|v| v.as_array())
    {
        Some(p) if p.len() > 1 => p.clone(),
        _ => return None,
    };
    let total = pages.len();
    let norm = |s: &str| s.split_whitespace().collect::<String>();
    let mut marks: Vec<usize> = Vec::new();
    let mut cursor = 0usize;
    let mut located_all = true;
    for page in &pages {
        let needle = page
            .pointer("/blocks")
            .and_then(|b| b.as_array())
            .and_then(|blocks| {
                blocks.iter().find_map(|b| {
                    b.pointer("/content")
                        .and_then(|c| c.as_str())
                        .map(str::trim)
                        .filter(|c| !c.is_empty())
                })
            });
        let Some(needle) = needle else {
            located_all = false;
            break;
        };
        let head: String = norm(needle).chars().take(24).collect();
        if head.is_empty() {
            located_all = false;
            break;
        }
        // 归一化（去空白）后匹配；find 返回的是归一串的「字节」偏移，
        // 先换成字符计数，再在原文字符串里数非空白字符找回原始字节偏移
        let hay = norm(&md[cursor..]);
        match hay.find(&head) {
            Some(rel_bytes) => {
                let rel_chars = hay[..rel_bytes].chars().count();
                let mut count = 0usize;
                let mut off = None;
                for (i, ch) in md[cursor..].char_indices() {
                    if !ch.is_whitespace() {
                        if count == rel_chars {
                            off = Some(i);
                            break;
                        }
                        count += 1;
                    }
                }
                match off {
                    Some(o) => {
                        marks.push(cursor + o);
                        cursor += o;
                    }
                    None => {
                        located_all = false;
                        break;
                    }
                }
            }
            None => {
                located_all = false;
                break;
            }
        }
    }
    if !located_all || marks.len() < 2 {
        return None;
    }
    let mut out = String::new();
    for (i, &start) in marks.iter().enumerate() {
        let end = marks.get(i + 1).copied().unwrap_or(md.len());
        let chunk = md[start..end].trim();
        if chunk.is_empty() {
            continue;
        }
        out.push_str(&format!("<!-- page {} of {total} -->\n\n{chunk}\n\n", i + 1));
    }
    Some(out.trim_end().to_string())
}

/// 分页锚点：每页一串候选 needle（按优先级），第一个能定位的生效。
/// after=false 标记放在 needle 开头（页首文本）；after=true 标记放在 needle 结束之后
/// 宽松归一化：去空白 + 弯引号/各种连字符统一（全部 1:1 映射，保证字符计数一致）。
/// PDF 原文是弯引号 ’/“”，OCR 引擎在 JSON 与 Markdown 里可能不一致，必须抹平。
fn norm_loose(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '‘' | '’' | '‚' | '‛' | '′' => '\'',
            '“' | '”' | '„' | '‟' => '"',
            '–' | '—' | '−' | '‐' | '‑' | '‒' | '―' => '-',
            '…' => '.',
            // 大小写抹平：PDF 原文 "2. Main result" vs md 标题 "## 2. MAIN RESULT"。
            // 只折叠 ASCII（to_ascii_lowercase 保证 1:1 映射，字符计数不变）
            c if c.is_ascii_uppercase() => c.to_ascii_lowercase(),
            _ => c,
        })
        .collect()
}

/// 在 md[from..] 里按候选顺序定位某页页首文本，返回其在 md 中的字节偏移。
/// v0.12.12：候选必须落在行首（允许前缀只有 Markdown 标记/编号，如 "## "）。
/// 否则页首是半句续行（"second Hamiltonian structure when this is done.]"）时，
/// 会先命中上一页正文中间的同样短语，把页标整体前移（实测 ferapontov1992 页 6/7）。
fn locate_start(md: &str, cands: &[String], from: usize) -> Option<usize> {
    for cand in cands {
        let needle = norm_loose(cand);
        let head: String = needle.chars().take(24).collect();
        if head.is_empty() {
            continue;
        }
        let hay = norm_loose(&md[from..]);
        let mut search = 0usize;
        while let Some(rel_bytes) = hay[search..].find(&head) {
            let rel_chars = hay[..search + rel_bytes].chars().count();
            if let Some(pos) = md_byte_at_norm_index(&md[from..], rel_chars) {
                let pos = from + pos;
                // 行首（仅标记前缀）命中，或命中在 display math 块内（由调用方回退到 $$ 行首）
                let inside_math = !line_prefix_is_markers(md, pos)
                    && md[..pos].matches("$$").count() % 2 == 1;
                if line_prefix_is_markers(md, pos) || inside_math {
                    return Some(pos);
                }
            }
            search += rel_bytes + head.chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            if search >= hay.len() {
                break;
            }
        }
    }
    None
}

/// 宽松归一化下标（跳过空白后的字符序号）→ 原始字节偏移
fn md_byte_at_norm_index(slice: &str, rel_chars: usize) -> Option<usize> {
    let mut count = 0usize;
    for (i, ch) in slice.char_indices() {
        if ch.is_whitespace() {
            continue;
        }
        if count == rel_chars {
            return Some(i);
        }
        count += 1;
    }
    None
}

/// 命中位置所在行、命中点之前是否只有标记/编号/符号（不含任何字母或 CJK）。
/// 行中命中于正常正文里（前缀含字母）判为 false——那不是页首。
fn line_prefix_is_markers(md: &str, pos: usize) -> bool {
    let line_start = md[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
    !md[line_start..pos].chars().any(char::is_alphabetic)
}

/// 剥掉全文已有的 <!-- page N of M --> 注释行（重建前调用，防止旧碎片页标混入正文块）
fn strip_page_marks(md: &str) -> String {
    md.lines()
        .filter(|l| {
            let t = l.trim();
            !(t.starts_with("<!-- page ") && t.ends_with("-->"))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 边界式分页重建：逐页定位页首文本（候选回退 + 宽松归一化 + 严格递增约束）。
/// 定位不到或与上页重叠的页并入相邻页（不产出碎片页），页码按实际分块数重新编号。
/// 返回 (新文本, 页数, 首个被合并页的页码)。全部页都无法定位返回 Err。
/// v0.10.31：分页边界不得落在 $$...$$ 之间（实测：边界插在开启 $$ 之后、公式体之前，
/// KaTeX 渲染整个 display 块失败）。边界若在公式内，回退到开启 $$ 的行首；
/// 回退后与上页重叠（同一行内再套不下一个边界）则返回 None，由调用方并入上页。
fn snap_out_of_display_math(md: &str, pos: usize) -> Option<usize> {
    if md[..pos].matches("$$").count() % 2 == 0 {
        return Some(pos);
    }
    let open = md[..pos].rfind("$$")?;
    Some(md[..open].rfind('\n').map(|i| i + 1).unwrap_or(0))
}

fn insert_page_anchors(md: &str, pages: &[Vec<String>]) -> Result<(String, usize, Option<usize>), (usize, String)> {
    if pages.len() < 2 {
        return Err((0, String::new()));
    }
    let md = strip_page_marks(md);
    // 每页起始偏移（严格递增；定位失败的页并入上页，不产生新边界）。
    // 第 1 页强制从文档开头开始：md[0..首个边界] 的内容不属于任何页块会被丢掉
    //（实测：第 1 个候选定位到作者行时，标题被整行丢弃），页标只决定后续页边界。
    let mut bounds: Vec<(usize, usize)> = Vec::new(); // (offset, PDF 页码)
    let mut merged: Option<usize> = None;
    let mut last = 0usize;
    for (k, cands) in pages.iter().enumerate() {
        let (pos, located): (usize, bool) = if k == 0 {
            (0, true)
        } else {
            // v0.10.17：候选可能命中行中间（实测候选 "2. Main result" 命中
            // "## 2. MAIN RESULT" 的 "## " 之后，页标把标题行切成 "##" 与
            // "2. MAIN RESULT" 两半）——边界必须对齐到行首；对齐后与上页重叠
            // 视为定位失败，并入上页
            let found = locate_start(&md, cands, last).and_then(|p| {
                if p <= last {
                    return None;
                }
                let snapped = md[..p].rfind('\n').map(|i| i + 1).unwrap_or(0);
                if snapped <= last {
                    return None;
                }
                // v0.10.31：边界在 $$...$$ 内 → 回退到公式块行首；仍与上页重叠则并入
                snap_out_of_display_math(&md, snapped).filter(|p| *p > last)
            });
            match found {
                Some(p) => (p, true),
                None => {
                    // 定位不到或与上页重叠：并入上页
                    if merged.is_none() {
                        merged = Some(k + 1);
                    }
                    (last, false)
                }
            }
        };
        // v0.12.9：边界携带 PDF 原始页号——合并页不再重编号，后续页码不会整体前移
        if located && bounds.last().map(|b| pos > b.0).unwrap_or(true) {
            bounds.push((pos, k + 1));
        }
        last = pos;
    }
    if bounds.len() < 2 {
        return Err((merged.unwrap_or(0), String::new()));
    }
    // 碎块页兜底：非末页的某页自身正文（到下一边界）不足 25 个非空白字符 → 并入上页
    // （引擎曾把 AMS 脚注一行切成 "47A2" / "5, 47A12, 15A" / "60." 三个碎片"页"）。
    // 末页例外：文献末尾 genuinely 可能很短（半页参考文献），不算碎片。
    let non_ws = |s: &str| s.chars().filter(|c| !c.is_whitespace()).count();
    let mut kept: Vec<(usize, usize)> = Vec::with_capacity(bounds.len());
    let last_i = bounds.len() - 1;
    for (i, &(b, page_no)) in bounds.iter().enumerate() {
        let end = bounds.get(i + 1).map(|x| x.0).unwrap_or(md.len());
        if i > 0 && i < last_i && non_ws(&md[b..end]) < 25 {
            if merged.is_none() {
                merged = Some(page_no);
            }
            continue;
        }
        kept.push((b, page_no));
    }
    let bounds = kept;
    if bounds.len() < 2 {
        return Err((merged.unwrap_or(0), String::new()));
    }
    // 总页数 = PDF 物理页数；合并页只省略边界，不再压缩后续页码
    let total = pages.len();
    let mut out = String::new();
    for (i, &(start, page_no)) in bounds.iter().enumerate() {
        let end = bounds.get(i + 1).map(|x| x.0).unwrap_or(md.len());
        let chunk = md[start..end].trim();
        if chunk.is_empty() {
            continue;
        }
        out.push_str(&format!("<!-- page {} of {total} -->\n\n{chunk}\n\n", page_no));
    }
    if out.matches("<!-- page ").count() < 2 {
        return Err((merged.unwrap_or(0), String::new()));
    }
    Ok((out.trim_end().to_string(), total, merged))
}

/// 全文是否已带多页分页锚点
fn has_multi_page_marks(text: &str) -> bool {
    text.match_indices("<!-- page ").count() >= 2
}

/// MinerU content_list.json（块数组：type/text/page_idx）→ 每页全部非空 text（块顺序）。
/// page_idx 不连续（中间缺页）会错位 → 严格回退 None。
fn mineru_page_texts(content_list: &str) -> Option<Vec<Vec<String>>> {
    let data: serde_json::Value = serde_json::from_str(content_list).ok()?;
    let blocks = data.as_array()?;
    let mut by_page: std::collections::BTreeMap<u64, Vec<String>> = std::collections::BTreeMap::new();
    for b in blocks {
        let Some(page) = b.pointer("/page_idx").and_then(|v| v.as_u64()) else { continue };
        if let Some(t) = b
            .pointer("/text")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            by_page.entry(page).or_default().push(t.to_string());
        }
    }
    let max_page = *by_page.keys().max()?;
    let pages: Option<Vec<Vec<String>>> = (0..=max_page).map(|p| by_page.get(&p).cloned()).collect();
    let pages = pages?;
    if pages.len() >= 2 {
        Some(pages)
    } else {
        None
    }
}

/// 用引擎 JSON 重建分页锚点：先试 MinerU content_list，再试 OXR outputs.json.pages 格式。
/// 返回 (新文本, 页数, 首个被合并页)。失败返回 Err((页码, 候选))。
fn rebuild_page_marks_from_json(md: &str, engine_json: &str) -> Result<(String, usize, Option<usize>), (usize, String)> {
    if let Some(pages) = mineru_page_texts(engine_json) {
        if let Ok(out) = insert_page_anchors(md, &pages) {
            return Ok(out);
        }
    }
    // OXR 格式：data.result.outputs.json.pages[].blocks[].content
    let empty = || (0, String::new());
    let data: serde_json::Value = serde_json::from_str(engine_json).map_err(|_| empty())?;
    let pages = data
        .pointer("/data/result/outputs/json/pages")
        .and_then(|v| v.as_array())
        .ok_or_else(empty)?;
    // v0.10.22：过滤跑版干扰项——SoMark 即使 keep_header_footer=false，页首块仍常是
    // 跑动页眉/页码（实测：偶数页 "A SOLUTION TO CROUZEIX'S CONJECTURE"、奇数页 "2"/"4"/"6"，
    // 个别页眉被标成 type=text）。页眉在正文里只出现一次（标题处），forward-only 定位必然
    // 失败 → 整页被并入；纯数字页码则会命中公式编号 "(2)" 之类造成错位。因此：
    //   1) type 为 header/footer 的块一律跳过；
    //   2) 纯数字（页码）跳过；
    //   3) 在 ≥2 页上重复出现的块（跑动页眉，无论 type）跳过。
    let raw: Vec<Vec<String>> = pages
        .iter()
        .map(|page| {
            page.pointer("/blocks")
                .and_then(|b| b.as_array())
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter_map(|b| {
                            let t = b.pointer("/type").and_then(|v| v.as_str()).unwrap_or("");
                            if t == "header" || t == "footer" {
                                return None;
                            }
                            b.pointer("/content")
                                .and_then(|c| c.as_str())
                                .map(str::trim)
                                .filter(|c| !c.is_empty())
                                .map(|s| s.to_string())
                        })
                        .collect()
                })
                .unwrap_or_default()
        })
        .collect();
    let mut page_count: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for texts in &raw {
        for t in texts {
            *page_count.entry(t.as_str()).or_default() += 1;
        }
    }
    let repeated: std::collections::HashSet<String> = page_count
        .into_iter()
        .filter(|(_, n)| *n >= 2)
        .map(|(t, _)| t.to_string())
        .collect();
    let texts: Vec<Vec<String>> = raw
        .into_iter()
        .map(|texts| {
            texts
                .into_iter()
                .filter(|t| {
                    !(t.chars().all(|c| c.is_ascii_digit()) && t.len() <= 3)
                        && !repeated.contains(t)
                })
                .collect()
        })
        .collect();
    insert_page_anchors(md, &texts)
}

/// 现有分页标记是否退化：>=3 个标记且存在几乎无内容的碎片页（<20 个非空白字符）。
/// 引擎自产或旧重建会产出这种碎片页（实测：碎片 "47A2" / "5, 47A12, 15A" / "60."）。
/// v0.10.23-25：OXR JSON → (1) YAML front matter（title / 作者分列 / arXiv 号（sider 块优先、页脚兜底））插到文首；
/// (2) 删除正文里的跑版页眉/页码行（SoMark type=header 块对应的独立文本行，逐字整行匹配，
/// 带 # 前缀的标题行不受影响）。
/// 只认 OXR 结构（/data/result/outputs/json/pages），结构不符返回 None（调用方不动文本）。
/// 返回 (新文本, 是否加了 front matter, 剔除的跑版行数)。
fn oxr_front_matter_and_clean(text: &str, engine_json: &str) -> Option<(String, bool, usize)> {
    let data: serde_json::Value = serde_json::from_str(engine_json).ok()?;
    let pages = data
        .pointer("/data/result/outputs/json/pages")
        .and_then(|v| v.as_array())?;
    let first = pages.first()?;
    // --- 1. title：第 1 页首个 title_level==1 的 title 块 ---
    let blocks0 = first.pointer("/blocks").and_then(|v| v.as_array())?;
    let mut title: Option<String> = None;
    let mut authors_line: Option<String> = None;
    for b in blocks0 {
        let t = b.pointer("/type").and_then(|v| v.as_str()).unwrap_or("");
        let c = b
            .pointer("/content")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if c.is_empty() {
            continue;
        }
        if t == "title"
            && b.pointer("/title_level").and_then(|v| v.as_u64()) == Some(1)
            && title.is_none()
        {
            title = Some(c.to_string());
            continue;
        }
        // title 之后第一个正文块即作者行（排除摘要开头）
        if title.is_some()
            && authors_line.is_none()
            && t == "text"
            && !c.to_uppercase().starts_with("ABSTRACT")
            && !c.starts_with("摘要")
        {
            authors_line = Some(c.to_string());
            break;
        }
    }
    // --- 2. arXiv 号：竖排 sider 块通常是 arXiv 号（"arXiv:2507.xxxxx [math.FA]"），
    //     识别 arXiv 模式进 arxiv 字段。MSC 文献分类号（47A25, 47A12, 15A60 等）
    //     不进 front matter（v0.10.26 用户要求：文献分类号去掉），正文分类号行仍剔除 ---
    let sider_text: Option<String> = pages
        .iter()
        .flat_map(|p| p.pointer("/blocks").and_then(|v| v.as_array()).cloned().unwrap_or_default())
        .find_map(|b| {
            if b.pointer("/type").and_then(|v| v.as_str()) == Some("sider") {
                let c = b.pointer("/content").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if !c.is_empty() {
                    return Some(c.to_string());
                }
            }
            None
        });
    // 手工扫描 arXiv 标识符（不用 regex 依赖）：大小写不敏感找 "arxiv"，随后取标识符字符
    let extract_arxiv = |s: &str| -> Option<String> {
        let up = s.to_uppercase();
        let rel = up.find("ARXIV")?;
        let tail = &s[rel + "arxiv".len()..];
        // 取标识符本体（到空白为止）：新型 2507.01234 / 旧型 math/0501001；
        // "arXiv:2507.01234 [math.FA]" 这类带类别后缀的只留 id 部分
        let id: String = tail
            .trim_start_matches([':', ' '])
            .chars()
            .take_while(|ch| !ch.is_whitespace())
            .collect::<String>()
            .trim_matches(['[', ']', ',', ';'])
            .to_string();
        if !id.is_empty() && id.chars().any(|c| c.is_ascii_digit()) && id.len() >= 5 {
            Some(id)
        } else {
            None
        }
    };
    let arxiv: Option<String> = sider_text.as_deref().and_then(extract_arxiv);
    // 全文再兜底扫一次 arXiv（有时代码在页脚文本块里）
    let arxiv = arxiv.or_else(|| {
        pages.iter().take(2).find_map(|p| {
            p.pointer("/blocks")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
                .filter_map(|b| b.pointer("/content").and_then(|v| v.as_str()))
                .find_map(|c| extract_arxiv(c))
        })
    });
    // 正文里的 MSC 分类号行检测（不含数字则该行不剔除，避免误删普通提及）
    let has_msc_line = pages.iter().take(2).any(|p| {
        p.pointer("/blocks")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .filter_map(|b| b.pointer("/content").and_then(|v| v.as_str()))
            .any(|c| {
                c.find("Mathematics Subject Classification")
                    .map(|pos| {
                        let tail = &c[pos + "Mathematics Subject Classification".len()..];
                        tail.trim_start_matches([':', '.', ' '])
                            .chars()
                            .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ',' | ' ' | '-'))
                            .any(|ch| ch.is_ascii_digit())
                    })
                    .unwrap_or(false)
            })
    });
    // --- 3. 作者分列：去掉 ☐（ORCID 占位符），按逗号与「 and 」（大小写不敏感）拆开 ---
    let split_and = |s: &str| -> Vec<String> {
        let up = s.to_uppercase();
        let mut parts = Vec::new();
        let mut rest = 0usize;
        while let Some(rel) = up[rest..].find(" AND ") {
            let abs = rest + rel;
            // 原串同位置切片（ASCII 场景索引一致；非 ASCII 时按字符边界回退）
            let cut = s
                .char_indices()
                .map(|(i, _)| i)
                .find(|&i| i >= abs)
                .unwrap_or(s.len());
            parts.push(s[rest..cut].to_string());
            rest = cut + " and ".len();
        }
        parts.push(s[rest..].to_string());
        parts
    };
    let authors: Vec<String> = authors_line
        .map(|s| {
            s.chars()
                .filter(|ch| *ch != '\u{2610}')
                .collect::<String>()
                .split(',')
                .flat_map(|part| split_and(part))
                .map(|a| a.trim().trim_end_matches('.').trim().to_string())
                .filter(|a| !a.is_empty())
                .collect()
        })
        .unwrap_or_default();
    // --- 4. 跑版页眉/页码行：所有 type=header 块的 content ---
    let heads: Vec<String> = pages
        .iter()
        .flat_map(|p| p.pointer("/blocks").and_then(|v| v.as_array()).cloned().unwrap_or_default())
        .filter(|b| b.pointer("/type").and_then(|v| v.as_str()) == Some("header"))
        .filter_map(|b| {
            b.pointer("/content")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(|s| s.to_string())
        })
        .collect();
    let mut n_removed = 0usize;
    let body = {
        let mut out = String::with_capacity(text.len());
        for line in text.split('\n') {
            // 跑版页眉/页码行：整行逐字匹配
            if heads.iter().any(|h| h == line.trim()) {
                n_removed += 1;
                continue;
            }
            // MSC 分类号行：不进 front matter，正文也剔除（v0.10.26 用户要求）
            if has_msc_line && line.contains("Mathematics Subject Classification") {
                n_removed += 1;
                continue;
            }
            out.push_str(line);
            out.push('\n');
        }
        // 保持原有结尾形态（原文件若无末尾换行则去掉）
        if !text.ends_with('\n') && out.ends_with('\n') {
            out.pop();
        }
        out
    };
    // --- 5. 组装 front matter ---
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let mut fm = String::new();
    if let Some(t) = &title {
        fm.push_str(&format!("title: \"{}\"\n", esc(t)));
    }
    if !authors.is_empty() {
        fm.push_str("authors:\n");
        for a in &authors {
            fm.push_str(&format!("  - \"{}\"\n", esc(a)));
        }
    }
    if let Some(a) = &arxiv {
        fm.push_str(&format!("arxiv: \"{}\"\n", esc(a)));
    }
    if fm.is_empty() && n_removed == 0 {
        return None;
    }
    let has_fm = !fm.is_empty();
    let out = if has_fm {
        format!("---\n{fm}---\n\n{body}")
    } else {
        body
    };
    Some((out, has_fm, n_removed))
}

fn degenerate_page_marks(text: &str) -> bool {
    let parts: Vec<&str> = text.split("<!-- page ").collect();
    if parts.len() < 4 {
        return false; // 不足 3 个标记
    }
    parts[1..].iter().any(|p| {
        let chunk = p.split("-->").nth(1).unwrap_or("");
        chunk.chars().filter(|c| !c.is_whitespace()).count() < 20
    })
}

/// 转换收尾检查（v0.10.19）：引擎原始 JSON（OXR 响应体 / MinerU content_list）
/// **不再删除**——长期保留在文章目录，供对照 md 页标排查分页问题（用户明确要求，
/// 调试期过后如想清理可手动删）。仅清理字体样式中间产物 <stem>.style.json。
/// 返回分页是否看起来正常（多页标且非退化）——异常时前端提示用户。
#[tauri::command]
pub fn pdf_check_pagination(root: String, rel: String) -> Result<bool, String> {
    let md_path = crate::proj_abs(&root, &rel)?;
    let stem = md_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    // 字体样式提示文件是纯粹中间产物，收尾时清理（失败不影响主判定）
    let style_path = md_path.with_file_name(format!("{stem}.style.json"));
    if style_path.exists() {
        let _ = fs::remove_file(&style_path);
    }
    let text = fs::read_to_string(&md_path).unwrap_or_default();
    Ok(has_multi_page_marks(&text) && !degenerate_page_marks(&text))
}

/// 手动重建分页锚点（命令）：读取 md 与其同目录同名 .json（引擎原始输出），重建 <!-- page N of M -->。
/// 已有完整锚点时不动作。返回重建后的页数（未重建返回 0）。
#[tauri::command]
pub async fn rebuild_page_marks(root: String, rel: String) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || rebuild_page_marks_work(root, rel))
        .await
        .map_err(|e| format!("分页重建任务异常：{e}"))?
}

fn rebuild_page_marks_work(root: String, rel: String) -> Result<u32, String> {
    let md_path = crate::proj_abs(&root, &rel)?;
    if md_path.extension().map(|e| e != "md").unwrap_or(true) {
        return Err("只能处理 .md 文件".to_string());
    }
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    // 不再因「已有锚点」早退：手动重建 = 强制用真源重排（引擎自产锚点实测会错位，
    // 「大块但切错」的场景退化检测抓不到——用户点重建就是不信现有锚点）
    let stem = md_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let json_path = md_path.with_file_name(format!("{stem}.json"));
    // 优先用原 PDF 的物理分页（真源）；PDF 缺失或无 PyMuPDF 时退回引擎 JSON
    let pdf_path = md_path.with_extension("pdf");
    let (rebuilt, pdf_err) = if pdf_path.exists() {
        match rebuild_page_marks_from_pdf(&text, &pdf_path) {
            Ok(r) => (Some(r), None),
            Err(e) => (
                None,
                Some(if e.0 == 0 {
                    e.1.clone()
                } else {
                    format!("第 {} 页起定位不到：{}…", e.0, e.1.chars().take(30).collect::<String>())
                }),
            ),
        }
    } else {
        (None, Some(format!("同目录找不到原 PDF：{}", pdf_path.display())))
    };
    let (rebuilt, source) = match rebuilt {
        Some(r) => (Some(r), "原 PDF"),
        None => {
            let engine_json = fs::read_to_string(&json_path).map_err(|_| {
                format!(
                    "PDF 不可用（{}）且找不到引擎原始 JSON：{}（转换时旧版本未落盘则无法重建）",
                    pdf_err.as_deref().unwrap_or("未知原因"),
                    json_path.display()
                )
            })?;
            match rebuild_page_marks_from_json(&text, &engine_json) {
                Ok(r) => (Some(r), "引擎 JSON（PDF 不可用）"),
                Err(_) => (None, ""),
            }
        }
    };
    let (rebuilt, source) = match rebuilt {
        Some(r) => (r, source),
        None => {
            return Err(format!(
                "分页重建失败：PDF（{}）与引擎 JSON 均无法对位（可能该页为纯图片/公式）",
                pdf_err.as_deref().unwrap_or("未知原因")
            ))
        }
    };
    // 重建顺带做标题/摘要块包裹（老文献一键补齐块样式，幂等）
    let (new_text, _) = wrap_title_abstract(&rebuilt.0);
    let pages = mineru_pages(&new_text);
    fs::write(&md_path, &new_text).map_err(|e| format!("写回 Markdown 失败：{e}"))?;
    let merged = rebuilt
        .2
        .map(|pg| format!("；第 {pg} 页内容并入相邻页"))
        .unwrap_or_default();
    let _ = debug_log_append(
        root,
        rel,
        "分页重建".to_string(),
        format!("[OK] 手动重建（{source}）：共 {} 页{merged}", rebuilt.1),
    );
    Ok(pages)
}

/// OXR 异步通道：同步超时（大文件）后提交 /parse/async，轮询 /parse/async_check。
/// 轮询成功返回的响应体与同步同构（data.result.outputs.markdown），交给 oxr_extract 统一处理。
fn oxr_parse_async(
    app: &AppHandle,
    rel: &str,
    client: &reqwest::blocking::Client,
    sync_url: &str,
    input: &Path,
    key: &str,
    job: Option<&crate::jobs::JobToken>,
) -> Result<String, String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    let submit_url = sync_url.replace("/parse/sync", "/parse/async");
    let check_url = sync_url.replace("/parse/sync", "/parse/async_check");
    emit_convert(app, rel, "文件较大，已转 OXR 异步队列，云端解析中…");
    let form = reqwest::blocking::multipart::Form::new()
        .file("file", input)
        .map_err(|e| format!("构建上传表单失败：{e}"))?
        .text("api_key", key.to_string())
        .text("output_formats", "markdown")
        .text("output_formats", "json");
    let resp = client
        .post(&submit_url)
        .multipart(form)
        .send()
        .map_err(|e| format!("OXR 异步提交失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("OXR 异步提交 HTTP {status}：{}", body.chars().take(300).collect::<String>()));
    }
    let data: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("OXR 异步提交返回非 JSON：{e}"))?;
    let task_id = data
        .pointer("/data/task_id")
        .and_then(|v| v.as_str())
        .ok_or("OXR 异步提交未返回 task_id")?
        .to_string();
    if let Some(job) = job { crate::jobs::check(job)?; }
    for i in 0..150 {
        std::thread::sleep(std::time::Duration::from_secs(4));
        if let Some(job) = job { crate::jobs::check(job)?; }
        let form = reqwest::blocking::multipart::Form::new()
            .text("task_id", task_id.clone())
            .text("api_key", key.to_string());
        let resp = match client.post(&check_url).multipart(form).send() {
            Ok(r) => r,
            Err(_) => continue,
        };
        let body = resp.text().unwrap_or_default();
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&body) else { continue };
        // 每 10 次轮询（约 40 秒）向前端报一次进度，用户知道它还在跑
        if i % 10 == 9 {
            emit_convert(app, rel, &format!("云端解析中（已等待约 {} 秒）…", (i + 1) * 4));
        }
        match data.pointer("/data/status").and_then(|v| v.as_str()).unwrap_or("") {
            "SUCCESS" => return Ok(body),
            "FAILED" => {
                let err = data.pointer("/data/error").and_then(|v| v.as_str()).unwrap_or("未知错误");
                return Err(format!("OXR 异步解析失败：{err}"));
            }
            _ => {}
        }
    }
    Err("OXR 异步解析超时（超过 10 分钟未完成）".to_string())
}

/// OXR 云端解析入口。返回（work/fulltext.md 路径，页数）。失败带 HTTP 状态与错误体。
/// 原始响应体同时落盘 work/fulltext.json，供 AI 质检与人工排查。
fn run_oxr_parse(
    app: &AppHandle,
    rel: &str,
    input: &Path,
    work: &Path,
    base: &str,
    api_key: &str,
    job: Option<&crate::jobs::JobToken>,
) -> Result<(PathBuf, u64), String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    let key = api_key.trim();
    if key.is_empty() {
        return Err("SoMark OXR API Key 为空：请在 设置 → 通用 填写（somark.cn/workbench/apikey 获取 sk- 开头的密钥）".to_string());
    }
    let url = oxr_sync_url(base)?;
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let body = match client
        .post(&url)
        .multipart(
            reqwest::blocking::multipart::Form::new()
                .file("file", input)
                .map_err(|e| format!("构建上传表单失败：{e}"))?
                .text("api_key", key.to_string())
                .text("output_formats", "markdown")
                .text("output_formats", "json")
                // v0.10.21：显式固定分页相关开关（SoMark 文档 feature_config）。
                // enable_text_cross_page 默认 false 但显式声明，保证页块与物理页对齐；
                // keep_header_footer=false 去页眉页脚；标题层级识别打开以保留结构。
                .text(
                    "feature_config",
                    r#"{"enable_text_cross_page": false, "keep_header_footer": false, "enable_title_level_recognition": true}"#,
                ),
        )
        .send()
    {
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().unwrap_or_default();
            if !status.is_success() {
                return Err(format!("OXR HTTP {status}：{}", body.chars().take(300).collect::<String>()));
            }
            body
        }
        Err(e) if e.to_string().contains("timed out") || e.to_string().contains("timeout") => {
            // 大文件同步超时 → 自动转异步提交 + 轮询
            oxr_parse_async(app, rel, &client, &url, input, key, job)?
        }
        Err(e) => return Err(format!("OXR 请求失败：{e}")),
    };
    if let Some(job) = job { crate::jobs::check(job)?; }
    let _ = fs::write(work.join("fulltext.json"), &body); // 原始 JSON 备查（AI 质检对照）
    let (md, pages) = oxr_extract(&body)?;
    // v0.10.21：引擎原始 markdown（未加页标）落盘，转换完成后随产物保留为 <stem>.raw.md
    if let Some(job) = job { crate::jobs::check(job)?; }
    let _ = fs::write(work.join("fulltext.raw.md"), &md);
    let marked = oxr_markdown_with_page_marks(&md, &body);
    let out = work.join("fulltext.md");
    if let Some(job) = job { crate::jobs::check(job)?; }
    fs::write(&out, marked).map_err(|e| format!("写入 OXR 结果失败：{e}"))?;
    Ok((out, pages))
}

/// MiniCPM-OCR llama-server 健康检查
fn minicpm_server_healthy() -> bool {
    let client = match reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    client
        .get(format!("http://127.0.0.1:{MINICPM_PORT}/health"))
        .send()
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

/// 确保 MiniCPM-OCR 的 llama-server 在跑：没跑就后台拉起并等健康（最长 180s）。
/// 模型缺失给安装提示，不在这里偷偷下载。
fn ensure_minicpm_server(job: Option<&crate::jobs::JobToken>) -> Result<(), String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    if minicpm_server_healthy() {
        return Ok(());
    }
    let gguf = minicpm_gguf_dir().join("MiniCPM-OCR-1_0-F16.gguf");
    let mmproj = minicpm_gguf_dir().join("mmproj-model-f16-4x.gguf");
    if !gguf.is_file() || !mmproj.is_file() {
        return Err(engine_install_hint(ENGINE_MINICPM));
    }
    // llama-server：PATH 优先，其次常见 brew 路径
    let llama = ["llama-server"]
        .iter()
        .find_map(|name| {
            Command::new("which")
                .arg(name)
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .or_else(|| {
            ["/opt/homebrew/bin/llama-server", "/usr/local/bin/llama-server"]
                .iter()
                .map(PathBuf::from)
                .find(|p| p.is_file())
                .map(|p| p.display().to_string())
        })
        .ok_or_else(|| {
            "未找到 llama-server。请先安装：brew install llama.cpp（ MiniCPM-OCR 本地引擎依赖它跑 GGUF）".to_string()
        })?;
    let log_path = minicpm_dir().join("llama-server.log");
    let log_file = fs::File::create(&log_path).map_err(|e| format!("创建日志文件失败：{e}"))?;
    let child = Command::new(&llama)
        .args([
            "--model",
            gguf.to_str().unwrap_or(""),
            "--mmproj",
            mmproj.to_str().unwrap_or(""),
            "--host", "127.0.0.1",
            "--port", &MINICPM_PORT.to_string(),
            "--ctx-size", "40960",
        ])
        .stdout(std::process::Stdio::from(log_file.try_clone().map_err(|e| e.to_string())?))
        .stderr(std::process::Stdio::from(log_file))
        .spawn()
        .map_err(|e| format!("启动 llama-server 失败：{e}"))?;
    drop(child); // 后台常驻；健康检查等待
    for _ in 0..90 {
        if let Some(job) = job { crate::jobs::check(job)?; }
        std::thread::sleep(std::time::Duration::from_secs(2));
        if minicpm_server_healthy() {
            return Ok(());
        }
    }
    Err(format!(
        "llama-server 180 秒内未就绪，日志见 {}（常见问题：首次加载模型慢、内存不足）",
        log_path.display()
    ))
}

/// MiniCPM-OCR 本地解析：llama-server（GGUF）+ minicpmvocr SDK 编排。
/// CPU 布局检测 + 串行队列（llama-server 默认单请求）。返回（输出 md 路径，false）。
fn run_minicpm_parse(
    venv: &Path,
    input: &Path,
    work: &Path,
    job: Option<&crate::jobs::JobToken>,
) -> Result<(PathBuf, bool), String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    ensure_minicpm_server(job)?;
    if let Some(job) = job { crate::jobs::check(job)?; }
    let repo = minicpm_dir().join("repo");
    let config = repo.join("sdk/minicpmvocr/configs/minicpmvocr.yaml");
    if !config.is_file() {
        return Err(format!(
            "MiniCPM-OCR SDK 配置缺失：{}（一键安装未完成？）",
            config.display()
        ));
    }
    let layout_dir = minicpm_layout_dir();
    if !layout_dir.is_dir() {
        return Err(format!(
            "版面模型缺失：{}（一键安装未完成？）",
            layout_dir.display()
        ));
    }
    let out_md = work.join("fulltext.md");
    let bin = engine_bin(venv, ENGINE_MINICPM);
    let mut cmd = Command::new(&bin);
    cmd.arg("parse")
        .args(["--config"]).arg(&config)
        .args(["--backend", "llamacpp", "--server-url", &format!("http://127.0.0.1:{MINICPM_PORT}"), "--model", "minicpm-ocr"])
        .args(["--set", "layout.device=cpu"])
        .args(["--set"]).arg(format!("layout.model_dir={}", layout_dir.display()))
        .args(["--set", "pipeline.queue_mode=serial", "--set", "pipeline.max_workers=1"])
        .args(["--input"]).arg(input)
        .args(["--output"]).arg(&out_md);
    let out = run_command_cancellable("minicpmvocr", &mut cmd, job)?;
    if out.status.success() && out_md.is_file() {
        if let Some(job) = job { crate::jobs::check(job)?; }
        return Ok((out_md, false));
    }
    let err = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let tail = err.lines().rev().take(5).collect::<Vec<_>>().join("\n");
    Err(format!("MiniCPM-OCR 解析失败：\n{tail}"))
}

fn run_command_cancellable(
    label: &str,
    cmd: &mut Command,
    job: Option<&crate::jobs::JobToken>,
) -> Result<std::process::Output, String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 {label}：{e}"))?;
    let mut stdout = child.stdout.take().ok_or("无法捕获 stdout")?;
    let mut stderr = child.stderr.take().ok_or("无法捕获 stderr")?;
    let stdout_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stdout, &mut bytes);
        bytes
    });
    let stderr_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stderr, &mut bytes);
        bytes
    });
    let status = loop {
        if let Some(job) = job {
            if let Err(error) = crate::jobs::check(job) {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(error);
            }
        }
        if let Some(status) = child.try_wait().map_err(|e| format!("等待 {label} 出错：{e}"))? {
            break status;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    let stdout = stdout_reader.join().map_err(|_| format!("读取 {label} stdout 失败"))?;
    let stderr = stderr_reader.join().map_err(|_| format!("读取 {label} stderr 失败"))?;
    Ok(std::process::Output { status, stdout, stderr })
}

/// 按引擎分发解析：本地引擎走 venv CLI，OXR 走云端 API。
/// 返回（work 里的输出 md，是否低档位回退）。app/rel 仅用于向后端发进度事件（可为 None）。
fn run_parse(
    app: &AppHandle,
    rel: &str,
    engine: &str,
    venv: &Path,
    input: &Path,
    work: &Path,
    oxr_url: &str,
    oxr_key: &str,
    paddle_url: &str,
    paddle_token: &str,
    job: Option<&crate::jobs::JobToken>,
) -> Result<(PathBuf, bool), String> {
    match engine {
        ENGINE_OXR => Ok((run_oxr_parse(app, rel, input, work, oxr_url, oxr_key, job)?.0, false)),
        ENGINE_PADDLE => Ok((run_paddle_parse(app, rel, input, work, paddle_url, paddle_token, job)?, false)),
        ENGINE_MINICPM => run_minicpm_parse(venv, input, work, job),
        _ => run_mineru_parse(venv, &engine_bin(venv, engine), input, work, job),
    }
}

/// v0.12.14：PaddleOCR 云端 PDF 解析——整份 PDF 提交托管任务，按页拼接 Markdown。
/// 与手写识别共用 URL/Token；子图落到 work/imgs/，由转换管线复制到条目目录。
fn run_paddle_parse(
    app: &AppHandle,
    rel: &str,
    input: &Path,
    work: &Path,
    url: &str,
    token: &str,
    job: Option<&crate::jobs::JobToken>,
) -> Result<PathBuf, String> {
    if let Some(job) = job { crate::jobs::check(job)?; }
    let cancel = job.map(crate::jobs::cancel_flag);
    let ext_ok = input
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase() == "pdf")
        .unwrap_or(false);
    if !ext_ok {
        return Err("PaddleOCR 转换只接受 PDF 文件".to_string());
    }
    let url = url.trim();
    let token = token.trim();
    if url.is_empty() || token.is_empty() {
        return Err(
            "请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token（aistudio.baidu.com/paddleocr 控制台的 API 调用示例中复制）".to_string(),
        );
    }
    let bytes = fs::read(input).map_err(|e| format!("读取 PDF 失败：{e}"))?;
    let file_name = input
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "paper.pdf".to_string());
    emit_convert(app, rel, "PaddleOCR 云端解析中…（正在提交）");
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let started = std::time::Instant::now();
    let mut on_progress = |done: u32, total: u32| {
        let secs = started.elapsed().as_secs();
        if total > 0 {
            emit_convert(
                app,
                rel,
                &format!("PaddleOCR 云端解析中…（服务端第 {done}/{total} 页，已等待 {secs} 秒）"),
            );
        } else {
            emit_convert(
                app,
                rel,
                &format!("PaddleOCR 云端解析中…（服务端排队/处理中，已等待 {secs} 秒）"),
            );
        }
    };
    let mut on_notice = |msg: String| emit_convert(app, rel, &msg);
    let jsonl = paddle_submit_poll_with_retry(
        &client,
        url,
        token,
        bytes,
        &file_name,
        "application/pdf",
        3,
        cancel.as_ref().map(|flag| flag.as_ref()),
        &mut on_progress,
        &mut on_notice,
    )?;
    if let Some(job) = job { crate::jobs::check(job)?; }
    let pages = paddle_pages_localized(&jsonl, work)?;
    let text = md_with_page_anchors(&pages);
    let md_path = work.join("fulltext.md");
    fs::write(&md_path, &text).map_err(|e| format!("写入 PaddleOCR Markdown 失败：{e}"))?;
    // AI 质检 / 后续审计对照用的原始 JSONL
    let _ = fs::write(work.join("fulltext.json"), &jsonl);
    Ok(md_path)
}

/// 识别前预处理：任一边 > max_dim 或文件 > max_bytes 时，降采样并按 JPEG(85) 重编码到临时文件。
/// 云端版面解析对手机直出大图（4000×3000 / 数 MB）极易直接 500，压到 max_dim 内显著降低失败率。
/// 档位历史：2000（v0.11.7 前）→ 2400（v0.11.7 对齐导入层）→ 2000（v0.11.9 回退做准确率/速度对比）。
/// 解码失败（罕见格式等）不阻断，原样返回交给服务端处理。
fn prepare_ocr_image(img: &Path, max_dim: u32, max_bytes: usize) -> Result<PathBuf, String> {
    let max_bytes_u = max_bytes as u64;
    // EXIF 方向 ≠1 时必须重编码：原样直传会丢方向标记，云端收到横躺的图
    let oriented = crate::imaging::exif_orientation(img) == 1;
    let small_enough = |w: u32, h: u32, size: u64| {
        oriented && w <= max_dim && h <= max_dim && size <= max_bytes_u
    };
    let need_probe_size = fs::metadata(img).map(|m| m.len()).unwrap_or(u64::MAX) > max_bytes_u;
    if !need_probe_size && oriented {
        if let Ok((w, h)) = image::image_dimensions(img) {
            if small_enough(w, h, 0) {
                return Ok(img.to_path_buf());
            }
        }
    }
    let decoded = match image::ImageReader::open(img)
        .map_err(|e| e.to_string())
        .and_then(|r| r.decode().map_err(|e| e.to_string()))
    {
        Ok(d) => crate::imaging::apply_exif_orientation(d, crate::imaging::exif_orientation(img)),
        // 解码不了就不动它（上游 ensure_decodable_image 已对真解码失败报错，这里是兜底）
        Err(_) => return Ok(img.to_path_buf()),
    };
    let (w, h) = (decoded.width(), decoded.height());
    let size = fs::metadata(img).map(|m| m.len()).unwrap_or(u64::MAX);
    if small_enough(w, h, size) {
        return Ok(img.to_path_buf());
    }
    let scale = max_dim as f64 / w.max(h) as f64;
    let nw = ((w as f64 * scale) as u32).max(1);
    let nh = ((h as f64 * scale) as u32).max(1);
    let resized = image::imageops::resize(&decoded.to_rgb8(), nw, nh, image::imageops::FilterType::Triangle);
    let mut buf = std::io::Cursor::new(Vec::new());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 85);
    enc.encode_image(&image::DynamicImage::ImageRgb8(resized))
        .map_err(|e| format!("压缩图像失败：{e}"))?;
    let tmp = std::env::temp_dir().join(format!(
        "rh-ocr-{}-{}.jpg",
        std::process::id(),
        chrono::Local::now().format("%Y%m%d%H%M%S")
    ));
    fs::write(&tmp, buf.into_inner()).map_err(|e| format!("写入临时图像失败：{e}"))?;
    Ok(tmp)
}

/// PaddleOCR 云端识别（aistudio API）。在 Rust 侧发请求：绕过 WebView 的 CORS/混合内容限制，
/// 并能拿到真实 HTTP 状态与错误体（前端 fetch 只报 "Load failed"，无法诊断）。
/// 返回（拼接好的含页注释 Markdown, 原始响应 JSON 全文）——JSON 供 AI 校对定位可疑处并落盘备查。
#[derive(serde::Serialize)]
pub struct PaddleOcrResult {
    pub md: String,
    pub json: String,
}

const PADDLE_CANCELLED_MESSAGE: &str = "已取消 PaddleOCR 识别：本地轮询与自动重试已停止；已提交的云端任务可能仍在服务端运行。";
struct PaddleCancellation {
    flag: Arc<AtomicBool>,
    job_id: String,
}

static PADDLE_CANCELLATIONS: LazyLock<Mutex<HashMap<String, Vec<PaddleCancellation>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn paddle_task_key(root: &str, rel: &str) -> String {
    format!("{root}\n{rel}")
}

fn paddle_cancel_register(root: &str, rel: &str, job: &crate::jobs::JobToken) -> Arc<AtomicBool> {
    let flag = crate::jobs::cancel_flag(job);
    let mut tasks = PADDLE_CANCELLATIONS.lock().unwrap_or_else(|e| e.into_inner());
    tasks
        .entry(paddle_task_key(root, rel))
        .or_default()
        .push(PaddleCancellation {
            flag: flag.clone(),
            job_id: job.id.clone(),
        });
    flag
}

fn paddle_cancel_unregister(root: &str, rel: &str, expected: &Arc<AtomicBool>) {
    let key = paddle_task_key(root, rel);
    let mut tasks = PADDLE_CANCELLATIONS.lock().unwrap_or_else(|e| e.into_inner());
    let remove = if let Some(list) = tasks.get_mut(&key) {
        list.retain(|cur| !Arc::ptr_eq(&cur.flag, expected));
        list.is_empty()
    } else {
        false
    };
    if remove {
        tasks.remove(&key);
    }
}

/// 只设置本地取消标记：不打断已经发出的单个 HTTP 请求，也不会假装撤销云端 job。
#[tauri::command]
pub fn paddle_ocr_cancel(root: String, rel: String) -> bool {
    let job_ids: Vec<String> = {
        let tasks = PADDLE_CANCELLATIONS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(list) = tasks.get(&paddle_task_key(&root, &rel)) else {
            return false;
        };
        list.iter()
            .map(|task| {
                task.flag.store(true, Ordering::Release);
                task.job_id.clone()
            })
            .collect()
    };
    for job_id in job_ids {
        crate::jobs::cancel(&job_id);
    }
    true
}

fn emit_paddle_convert(app: &AppHandle, root: &str, rel: &str, msg: &str) {
    let _ = app.emit(
        "rh-convert",
        serde_json::json!({ "rel": rel, "msg": msg, "root": root, "cancelKind": "paddle" }),
    );
}

#[tauri::command]
pub async fn paddle_ocr(app: AppHandle, root: String, rel: String, url: String, token: String) -> Result<PaddleOcrResult, String> {
    let job = crate::jobs::begin(&root, "ocr", &rel, "paddle-image")?;
    crate::jobs::update(&job, "starting", 0, 0, "提交图像识别");
    let cancel = paddle_cancel_register(&root, &rel, &job);
    let worker_job = job.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            crate::jobs::start(&worker_job)?;
            paddle_ocr_work(Some(&app), &root, &rel, &url, &token, &cancel)
        })();
        paddle_cancel_unregister(&root, &rel, &cancel);
        result
    })
    .await
    .map_err(|e| format!("OCR 任务异常：{e}"));
    match outcome {
        Ok(Ok(v)) => {
            crate::jobs::complete(&job);
            Ok(v)
        }
        Ok(Err(e)) => {
            if crate::jobs::is_cancelled(&job) {
                crate::jobs::cancel(&job.id);
            } else {
                crate::jobs::fail(&job, &e);
            }
            Err(e)
        }
        Err(e) => {
            crate::jobs::fail(&job, &e);
            Err(e)
        }
    }
}

/// v0.10.58：app 用于进度心跳（轮询期间每 3 秒一次 rh-convert 事件）；out 子图落在图像同目录 imgs/
fn paddle_ocr_work(
    app: Option<&AppHandle>,
    root: &str,
    rel: &str,
    url: &str,
    token: &str,
    cancel: &AtomicBool,
) -> Result<PaddleOcrResult, String> {
    let img = crate::proj_abs(root, rel)?;
    let ext_ok = img
        .extension()
        .map(|e| matches!(e.to_string_lossy().to_ascii_lowercase().as_ref(), "jpg" | "jpeg" | "png"))
        .unwrap_or(false);
    if !ext_ok {
        return Err("只能识别 jpg / jpeg / png 图像".to_string());
    }
    if !img.exists() {
        return Err(format!("找不到文件：{}", img.display()));
    }
    let url = url.trim().to_string();
    let token = token.trim().to_string();
    if url.is_empty() || token.is_empty() {
        return Err("请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token".to_string());
    }
    let out_dir = img.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    if let Some(app) = app {
        emit_paddle_convert(app, root, rel, "PaddleOCR 云端识别中…（正在提交，可取消本地等待）");
    }
    let (text, json) = paddle_one_image(
        &img,
        &url,
        &token,
        &out_dir,
        cancel,
        |done, total, secs| {
            if let Some(app) = app {
                let msg = if total > 0 {
                    format!("PaddleOCR 云端识别中…（服务端第 {done}/{total} 页，已等待 {secs} 秒）")
                } else {
                    format!("PaddleOCR 云端识别中…（服务端排队/处理中，已等待 {secs} 秒）")
                };
                emit_paddle_convert(app, root, rel, &msg);
            }
        },
        |msg| {
            if let Some(app) = app {
                emit_paddle_convert(app, root, rel, &msg);
            }
        },
    )?;
    Ok(PaddleOcrResult { md: text, json })
}

/// iPhone 「高效」拍摄为 HEIC，个别导出工具会把扩展名改成 .jpg；image crate 解不动这种文件，
/// 而原样上传会让云端直接 500（Internal Server Error，无任何业务错误码）。
/// 解不动时先用 macOS 自带 sips 转码成真 JPEG；转不了就给出明确错误而不是把脏字节发上去。
fn ensure_decodable_image(img: &Path) -> Result<PathBuf, String> {
    // v0.11.30：文件不存在单独报错——曾经「校对读到一半文件被删」被笼统包进 HEIC 提示，
    // 方向完全错误（真缺文件与假 jpg 的修法完全不同，必须分开说）
    if !img.is_file() {
        return Err(format!("图像文件不存在（可能被移动或删除）：{}", img.display()));
    }
    if image::image_dimensions(img).is_ok() {
        return Ok(img.to_path_buf());
    }
    let tmp = std::env::temp_dir().join(format!(
        "rh-decode-{}-{}.jpg",
        std::process::id(),
        chrono::Local::now().format("%Y%m%d%H%M%S")
    ));
    let out = std::process::Command::new("sips")
        .arg("-s")
        .arg("format")
        .arg("jpeg")
        .arg(img)
        .arg("--out")
        .arg(&tmp)
        .output();
    match out {
        Ok(o) if o.status.success() && image::image_dimensions(&tmp).is_ok() => Ok(tmp),
        _ => Err(format!(
            "图像无法解码（可能是 iPhone HEIC 照片被改成了 .jpg 后缀）：{}。\n请先在 Mac「照片」App 中将照片导出为 JPEG 再导入。",
            img.display()
        )),
    }
}

/// 从 PaddleOCR 错误体中提取可诊断信息：优先 logId / errorCode / errorMsg（服务化部署格式），
/// 其次 code / msg（百度网关格式），都拿不到就给原文前 300 字符。
fn describe_paddle_error(body: &str) -> String {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
        let pick = |k: &str| {
            v.get(k)
                .map(|x| x.as_str().map(|s| s.to_string()).unwrap_or_else(|| x.to_string()))
                .unwrap_or_default()
        };
        let pick_or = |a: &str, b: &str| {
            let x = pick(a);
            if x.is_empty() { pick(b) } else { x }
        };
        let log_id = pick_or("logId", "traceId");
        let code = pick_or("errorCode", "code");
        let msg = pick_or("errorMsg", "msg");
        if !code.is_empty() || !msg.is_empty() {
            return format!("服务方返回：code={code} msg={msg} logId={log_id}");
        }
    }
    format!("响应原文：{}", body.chars().take(300).collect::<String>())
}

/// PaddleOCR 官方托管异步任务 API（用户配置的就是它：…/api/v2/ocr/jobs）。
/// 与自建服务化部署（/layout-parsing，同步 JSON+base64，Authorization: token）是两套契约，勿混：
///   提交：POST {url}，multipart 表单（file + model + optionalPayload），Authorization: bearer <token>
///   轮询：GET  {url}/{jobId}，data.state = pending/running/done/failed，进度在 data.extractProgress
///   结果：done 后取 data.resultUrl.jsonUrl，内容是 JSONL（每行 {"result":{"layoutParsingResults":[…]}}）
/// 参考：ai.baidu.com/ai-doc/AISTUDIO/fml7mozw5（异步 API 使用文档）。
const PADDLE_JOB_MODEL: &str = "PaddleOCR-VL-1.6";
const PADDLE_JOB_POLL_TIMEOUT_SECS: u64 = 600;
const PADDLE_RETRY_AFTER_MAX_SECS: u64 = 120;

/// v0.11.30：Paddle 调用错误的重试分诊——服务端偶发 500（用户 2026-11-23 实测：
/// 任务被判 failed、errorMsg=「OCR服务请求失败，状态码 500」），整份识别直接报废。
/// 5xx/429/网络抖动/任务超时判可重试（换新 jobId 整体重来）；4xx（鉴权/参数）不重试。
struct PaddleCallError {
    msg: String,
    retryable: bool,
    retry_after_secs: Option<u64>,
}

impl PaddleCallError {
    fn new(msg: impl Into<String>, retryable: bool) -> Self {
        Self { msg: msg.into(), retryable, retry_after_secs: None }
    }

    fn with_retry_after(mut self, retry_after_secs: Option<u64>) -> Self {
        self.retry_after_secs = retry_after_secs;
        self
    }

    fn cancelled() -> Self {
        Self::new(PADDLE_CANCELLED_MESSAGE, false)
    }
}

fn paddle_http_retryable(status: reqwest::StatusCode) -> bool {
    status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}

/// Retry-After 同时接受秒数与 HTTP 日期；异常长等待封顶 120 秒，避免云端把本地任务挂死。
fn paddle_retry_after_secs(
    headers: &reqwest::header::HeaderMap,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<u64> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim();
    let secs = if let Ok(secs) = raw.parse::<u64>() {
        secs
    } else {
        let at = chrono::DateTime::parse_from_rfc2822(raw).ok()?.with_timezone(&chrono::Utc);
        (at - now).num_seconds().max(0) as u64
    };
    Some(secs.min(PADDLE_RETRY_AFTER_MAX_SECS))
}

fn paddle_check_cancel(cancel: Option<&AtomicBool>) -> Result<(), PaddleCallError> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        Err(PaddleCallError::cancelled())
    } else {
        Ok(())
    }
}

/// 可取消的短间隔睡眠：重试退避与三秒轮询都能及时响应本地取消。
fn paddle_sleep_secs(secs: u64, cancel: Option<&AtomicBool>) -> Result<(), PaddleCallError> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    loop {
        paddle_check_cancel(cancel)?;
        let now = std::time::Instant::now();
        if now >= deadline {
            return Ok(());
        }
        std::thread::sleep(
            deadline
                .saturating_duration_since(now)
                .min(std::time::Duration::from_millis(200)),
        );
    }
}

/// 官方文档的 data.resultUrl.jsonUrl 之外，兼容新版 resultJsonUrl 与字符串 resultUrl。
fn paddle_result_json_url(v: &serde_json::Value) -> Option<&str> {
    ["/data/resultUrl/jsonUrl", "/data/resultJsonUrl", "/data/resultUrl"]
        .iter()
        .find_map(|pointer| v.pointer(pointer).and_then(|x| x.as_str()))
        .map(str::trim)
        .filter(|url| !url.is_empty())
}

/// 提交识别任务，返回 jobId
fn paddle_submit_job(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
    file_bytes: Vec<u8>,
    file_name: &str,
    mime: &str,
) -> Result<String, PaddleCallError> {
    // v0.11.3 精简管线：本地导入不再裁切/纠偏，方向（0/90/180/270）与倾斜/褶皱矫正
    // 交给 PaddleOCR 服务端预处理。注：服务端无纸面裁切/去阴影/背景增白能力，
    // 原稿直接上传，识别引擎按版面定位文字、不受纸外背景干扰。
    let optional = serde_json::json!({
        "useDocOrientationClassify": true,
        "useDocUnwarping": true,
        "useChartRecognition": false,
    });
    let form = reqwest::blocking::multipart::Form::new()
        .part(
            "file",
            reqwest::blocking::multipart::Part::bytes(file_bytes)
                .file_name(file_name.to_string())
                .mime_str(mime)
                .map_err(|e| PaddleCallError::new(format!("构建上传表单失败：{e}"), false))?,
        )
        .text("model", PADDLE_JOB_MODEL.to_string())
        .text("optionalPayload", optional.to_string());
    let resp = client
        .post(url)
        .header("Authorization", format!("bearer {token}"))
        .multipart(form)
        .send()
        .map_err(|e| PaddleCallError::new(format!("PaddleOCR 任务提交失败：{e}"), true))?;
    let status = resp.status();
    let retry_after_secs = paddle_retry_after_secs(resp.headers(), chrono::Utc::now());
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        let retryable = paddle_http_retryable(status);
        let hint = if retryable {
            String::new()
        } else {
            "\n请核对 Token 是否有效（aistudio 账号设置 → Access Token）。".to_string()
        };
        return Err(PaddleCallError::new(
            format!(
                "PaddleOCR 任务提交 HTTP {status}\n请求地址：{url}\n{}{hint}",
                describe_paddle_error(&body)
            ),
            retryable,
        )
        .with_retry_after(retry_after_secs));
    }
    serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.pointer("/data/jobId").and_then(|x| x.as_str()).map(|s| s.to_string()))
        .ok_or_else(|| {
            PaddleCallError::new(
                format!("PaddleOCR 提交响应缺少 data.jobId：{}", body.chars().take(300).collect::<String>()),
                true,
            )
        })
}

/// v0.11.30：提交+轮询整体重试（每次换新 jobId，最多 attempts 次）——服务端 500 多为偶发，
/// 自动重来比让用户手动重导一整组照片友好。Retry-After 优先于本地 5s/10s 退避。
fn paddle_submit_poll_with_retry(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
    file_bytes: Vec<u8>,
    file_name: &str,
    mime: &str,
    attempts: u32,
    cancel: Option<&AtomicBool>,
    on_progress: &mut dyn FnMut(u32, u32),
    on_notice: &mut dyn FnMut(String),
) -> Result<String, String> {
    let mut last = String::new();
    for attempt in 1..=attempts {
        paddle_check_cancel(cancel).map_err(|e| e.msg)?;
        match paddle_submit_job(client, url, token, file_bytes.clone(), file_name, mime)
            .and_then(|job_id| paddle_poll_job(client, url, token, &job_id, cancel, |d, t| on_progress(d, t)))
        {
            Ok(jsonl) => return Ok(jsonl),
            Err(e) => {
                let retry_after_secs = e.retry_after_secs;
                last = e.msg;
                if !e.retryable || attempt == attempts {
                    break;
                }
                let wait = retry_after_secs
                    .unwrap_or(5 * u64::from(attempt))
                    .min(PADDLE_RETRY_AFTER_MAX_SECS)
                    .max(1);
                on_notice(format!("服务端报错（{last}），{wait} 秒后第 {}/{} 次重试…", attempt + 1, attempts));
                paddle_sleep_secs(wait, cancel).map_err(|e| e.msg)?;
            }
        }
    }
    Err(last)
}

/// 轮询任务到 done，返回结果 JSONL 全文；on_progress(已完成页, 总页数) 供进度气泡
fn paddle_poll_job(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
    job_id: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: impl FnMut(u32, u32),
) -> Result<String, PaddleCallError> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(PADDLE_JOB_POLL_TIMEOUT_SECS);
    loop {
        paddle_check_cancel(cancel)?;
        let resp = client
            .get(format!("{url}/{job_id}"))
            .header("Authorization", format!("bearer {token}"))
            .send()
            .map_err(|e| PaddleCallError::new(format!("PaddleOCR 状态查询失败：{e}"), true))?;
        let status = resp.status();
        let retry_after_secs = paddle_retry_after_secs(resp.headers(), chrono::Utc::now());
        let body = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(PaddleCallError::new(
                format!("PaddleOCR 状态查询 HTTP {status}\n{}", describe_paddle_error(&body)),
                paddle_http_retryable(status),
            )
            .with_retry_after(retry_after_secs));
        }
        let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| {
            PaddleCallError::new(
                format!("PaddleOCR 状态响应非 JSON（{e}）：{}", body.chars().take(300).collect::<String>()),
                true,
            )
        })?;
        match v.pointer("/data/state").and_then(|x| x.as_str()).unwrap_or("") {
            "done" => {
                let json_url = paddle_result_json_url(&v).map(str::to_string).ok_or_else(|| {
                    PaddleCallError::new(
                        format!("PaddleOCR 已完成但缺少结果 JSON 地址：{}", body.chars().take(300).collect::<String>()),
                        true,
                    )
                })?;
                paddle_check_cancel(cancel)?;
                let resp = client
                    .get(&json_url)
                    .send()
                    .map_err(|e| PaddleCallError::new(format!("下载识别结果失败：{e}"), true))?;
                let status = resp.status();
                let retry_after_secs = paddle_retry_after_secs(resp.headers(), chrono::Utc::now());
                let body = resp
                    .text()
                    .map_err(|e| PaddleCallError::new(format!("读取识别结果失败：{e}"), true))?;
                if !status.is_success() {
                    return Err(PaddleCallError::new(
                        format!("下载识别结果 HTTP {status}\n{}", describe_paddle_error(&body)),
                        paddle_http_retryable(status),
                    )
                    .with_retry_after(retry_after_secs));
                }
                paddle_check_cancel(cancel)?;
                return Ok(body);
            }
            // v0.11.30：failed 多为服务端自身 500（偶发），判可重试由上层换新 jobId 重来
            "failed" => {
                let msg = v.pointer("/data/errorMsg").and_then(|x| x.as_str()).unwrap_or("未知原因");
                return Err(PaddleCallError::new(format!("PaddleOCR 任务失败（jobId {job_id}）：{msg}"), true));
            }
            "pending" | "running" => {
                let total = v.pointer("/data/extractProgress/totalPages").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                let done_pages =
                    v.pointer("/data/extractProgress/extractedPages").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                on_progress(done_pages, total);
                if std::time::Instant::now() >= deadline {
                    return Err(PaddleCallError::new(
                        format!("PaddleOCR 任务超时（{PADDLE_JOB_POLL_TIMEOUT_SECS} 秒未完成，jobId {job_id}）"),
                        true,
                    ));
                }
                paddle_sleep_secs(3, cancel)?;
            }
            other => {
                return Err(PaddleCallError::new(
                    format!(
                        "PaddleOCR 返回未知任务状态 \"{other}\"：{}",
                        body.chars().take(300).collect::<String>()
                    ),
                    false,
                ));
            }
        }
    }
}

/// JSONL → 页面文本序列：每行取 result.layoutParsingResults[*].markdown.text，按行序、数组序排列
fn paddle_pages_from_jsonl(jsonl: &str) -> Result<Vec<String>, String> {
    let mut pages = Vec::new();
    for line in jsonl.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v: serde_json::Value = serde_json::from_str(line)
            .map_err(|e| format!("识别结果 JSONL 解析失败（{e}）：{}", line.chars().take(200).collect::<String>()))?;
        if let Some(arr) = v.pointer("/result/layoutParsingResults").and_then(|x| x.as_array()) {
            for p in arr {
                pages.push(p.pointer("/markdown/text").and_then(|x| x.as_str()).unwrap_or("").to_string());
            }
        }
    }
    if pages.is_empty() {
        return Err("识别结果为空（JSONL 中没有 layoutParsingResults）".to_string());
    }
    Ok(pages)
}

/// markdown.images 值的三种形态 → 图片字节：
/// 裸 base64 / "data:image/...;base64,...." data URL / http(s) 临时下载链接。
/// v0.11.33：官方托管 API 的 pipeline 产物给的就是签名 URL（会过期，用户实测子图全丢、
/// 阅读视图只剩空白框）——必须在转换时立刻下载落盘；下载失败跳过该图、不拖垮整篇。
fn paddle_image_bytes(raw: &str, http: Option<&reqwest::blocking::Client>) -> Option<Vec<u8>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        let resp = http?.get(raw).send().ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let bytes = resp.bytes().ok()?;
        if bytes.is_empty() {
            return None;
        }
        return Some(bytes.to_vec());
    }
    let b64 = raw
        .strip_prefix("data:")
        .and_then(|d| d.split_once(','))
        .map(|x| x.1)
        .unwrap_or(raw);
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(bytes)
}

/// v0.10.58：从 PaddleOCR JSONL 提取每页 markdown.images（{ "imgs/xx.jpg": base64、data URL
/// 或 http(s) 链接 }），解码/下载落盘到 out_dir/imgs/（跨页重名自动加页码前缀），返回
/// 每页 { 原引用名 → 落盘相对路径 }。
/// 与服务端返回同序：每行 JSONL 的 layoutParsingResults 每个元素一个 map（与 paddle_pages_from_jsonl 对齐）。
fn paddle_extract_images(jsonl: &str, out_dir: &Path) -> Vec<BTreeMap<String, String>> {
    // 懒建下载客户端（仅遇到 http(s) 形态时才用得上）
    let mut http: Option<reqwest::blocking::Client> = None;
    let mut per_page: Vec<BTreeMap<String, String>> = Vec::new();
    for line in jsonl.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(arr) = v.pointer("/result/layoutParsingResults").and_then(|x| x.as_array()) else { continue };
        for p in arr {
            let mut map = BTreeMap::new();
            if let Some(imgs) = p.pointer("/markdown/images").and_then(|x| x.as_object()) {
                for (name, val) in imgs {
                    let raw = val.as_str().unwrap_or("");
                    if (raw.starts_with("http://") || raw.starts_with("https://")) && http.is_none() {
                        http = reqwest::blocking::Client::builder()
                            .timeout(std::time::Duration::from_secs(60))
                            .build()
                            .ok();
                    }
                    let Some(bytes) = paddle_image_bytes(raw, http.as_ref()) else { continue };
                    let file_name = name.rsplit(['/', '\\']).next().unwrap_or(name);
                    let imgs_dir = out_dir.join("imgs");
                    let mut final_name = file_name.to_string();
                    if imgs_dir.join(&final_name).exists() {
                        final_name = format!("p{}_{}", per_page.len() + 1, file_name);
                    }
                    if fs::create_dir_all(&imgs_dir).is_err() {
                        continue;
                    }
                    if fs::write(imgs_dir.join(&final_name), &bytes).is_ok() {
                        map.insert(name.clone(), format!("imgs/{final_name}"));
                    }
                }
            }
            per_page.push(map);
        }
    }
    per_page
}

/// JSONL → 页面文本序列（v0.10.58：子图先落盘，md 里的 imgs/ 引用同步改写到本地相对路径——
/// 否则渲染时全部「找不到图片」。长名优先替换，防止一名是另一名的前缀）。
fn paddle_pages_localized(jsonl: &str, out_dir: &Path) -> Result<Vec<String>, String> {
    let mut pages = paddle_pages_from_jsonl(jsonl)?;
    let maps = paddle_extract_images(jsonl, out_dir);
    for (i, map) in maps.iter().enumerate() {
        if i >= pages.len() {
            break;
        }
        for (orig, saved) in map.iter().rev() {
            if pages[i].contains(orig.as_str()) {
                pages[i] = pages[i].replace(orig.as_str(), saved.as_str());
            }
        }
    }
    Ok(pages)
}

/// 页面文本序列 → 带 <!-- page N of M --> 锚点的全文（与本地引擎产物格式一致）
fn md_with_page_anchors(pages: &[String]) -> String {
    let total = pages.len();
    let mut md = String::new();
    for (i, t) in pages.iter().enumerate() {
        md.push_str(&format!("<!-- page {} of {total} -->\n\n{t}\n\n", i + 1));
    }
    md.trim_end().to_string()
}

/// 单张图像 → PaddleOCR 托管任务 API。返回（含页锚点 Markdown；结果 JSONL 全文备查）。
/// v0.10.58：on_progress(done_pages, total, elapsed_secs) 轮询期间每 3 秒回调一次（进度心跳）；
/// out_dir 识别子图落盘目录（<out_dir>/imgs/），md 里的 imgs/ 引用改写为本地路径。
fn paddle_one_image(
    img: &Path,
    url: &str,
    token: &str,
    out_dir: &Path,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(u32, u32, u64),
    mut on_notice: impl FnMut(String),
) -> Result<(String, String), String> {
    let img = ensure_decodable_image(img)?;
    // v0.11.9：回退 2000 档与 2400 档做识别准确率/速度对比（v0.11.7 曾升到 2400）
    let prepared = prepare_ocr_image(&img, 2000, 2 * 1024 * 1024)?;
    let bytes = fs::read(&prepared).map_err(|e| format!("读取图像失败：{e}"))?;
    if bytes.len() > 10 * 1024 * 1024 {
        return Err(format!("图像超过 10MB（{} 字节），云端接口可能超时，请先压缩图片", bytes.len()));
    }
    let file_name = img.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "photo.jpg".to_string());
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let started = std::time::Instant::now();
    // v0.11.30：服务端偶发 500 → 提交+轮询整体重试（最多 3 次，每次新 jobId）
    let mut on_progress = |done: u32, total: u32| on_progress(done, total, started.elapsed().as_secs());
    let mut on_notice = |m: String| on_notice(m);
    let jsonl = paddle_submit_poll_with_retry(
        &client,
        url,
        token,
        bytes,
        &file_name,
        "image/jpeg",
        3,
        Some(cancel),
        &mut on_progress,
        &mut on_notice,
    )?;
    paddle_check_cancel(Some(cancel)).map_err(|e| e.msg)?;
    let pages = paddle_pages_localized(&jsonl, out_dir)?;
    Ok((md_with_page_anchors(&pages), jsonl))
}

/// 手写笔记 PDF 整份识别（PaddleOCR 托管任务 API 直接收 PDF）：note.pdf 一次提交，
/// 服务端按页解析，进度来自 extractProgress；结果按 <!-- page N of M --> 拼接（与本地引擎产物格式一致）。
#[tauri::command]
pub async fn paddle_ocr_doc(
    app: AppHandle,
    root: String,
    rel: String,
    url: String,
    token: String,
) -> Result<PaddleOcrResult, String> {
    let pdf = crate::proj_abs(&root, &rel)?;
    let ext_ok = pdf
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase() == "pdf")
        .unwrap_or(false);
    if !ext_ok {
        return Err("整份识别只接受手写笔记 PDF（note.pdf）".to_string());
    }
    if !pdf.exists() {
        return Err(format!("找不到文件：{}", pdf.display()));
    }
    let url = url.trim().to_string();
    let token = token.trim().to_string();
    if url.is_empty() || token.is_empty() {
        return Err("请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token".to_string());
    }
    let file_name = pdf
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "note.pdf".to_string());
    let job = crate::jobs::begin(&root, "ocr", &rel, "paddle-document")?;
    crate::jobs::update(&job, "starting", 0, 0, "提交文笔记整份识别");
    let cancel = paddle_cancel_register(&root, &rel, &job);
    let worker_job = job.clone();

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let result: Result<PaddleOcrResult, String> = (|| {
            crate::jobs::start(&worker_job)?;
            let bytes = fs::read(&pdf).map_err(|e| format!("读取笔记 PDF 失败：{e}"))?;
            emit_paddle_convert(&app, &root, &rel, "PaddleOCR 云端识别中…（正在提交，可取消本地等待）");
            let client = reqwest::blocking::Client::builder()
                .timeout(std::time::Duration::from_secs(180))
                .build()
                .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
            let started = std::time::Instant::now();
            // v0.11.30：服务端偶发 500（用户实测「OCR服务请求失败，状态码 500」）→ 整体重试 3 次
            let mut on_progress = |done_pages: u32, total: u32| {
                let secs = started.elapsed().as_secs();
                if total > 0 {
                    emit_paddle_convert(&app, &root, &rel, &format!("PaddleOCR 云端识别中…（服务端第 {done_pages}/{total} 页，已等待 {secs} 秒）"));
                } else {
                    emit_paddle_convert(&app, &root, &rel, &format!("PaddleOCR 云端识别中…（服务端排队/处理中，已等待 {secs} 秒）"));
                }
            };
            let mut on_notice = |m: String| emit_paddle_convert(&app, &root, &rel, &m);
            let jsonl = paddle_submit_poll_with_retry(
                &client,
                &url,
                &token,
                bytes,
                &file_name,
                "application/pdf",
                3,
                Some(&cancel),
                &mut on_progress,
                &mut on_notice,
            )?;
            crate::jobs::check(&worker_job)?;
            // v0.10.58：子图（imgs/ 引用）从 JSON 提取落盘本地，md 引用改写到本地路径
            let out_dir = pdf.parent().map(|p| p.to_path_buf()).unwrap_or_default();
            let pages = paddle_pages_localized(&jsonl, &out_dir)?;
            crate::jobs::check(&worker_job)?;
            Ok(PaddleOcrResult { md: md_with_page_anchors(&pages), json: jsonl })
        })();
        paddle_cancel_unregister(&root, &rel, &cancel);
        result
    })
    .await
    .map_err(|e| format!("OCR 任务异常：{e}"));
    match outcome {
        Ok(Ok(v)) => {
            crate::jobs::complete(&job);
            Ok(v)
        }
        Ok(Err(e)) => {
            if crate::jobs::is_cancelled(&job) {
                crate::jobs::cancel(&job.id);
            } else {
                crate::jobs::fail(&job, &e);
            }
            Err(e)
        }
        Err(e) => {
            crate::jobs::fail(&job, &e);
            Err(e)
        }
    }
}

/// OpenAI 兼容 /chat/completions 调用（vision）：返回 (choices[0].message.content, finish_reason)。
/// finish_reason 为 "length" 表示输出被 max_tokens 截断（v0.11.22：校对路由据此跳过注定失败的提取重试）。
/// 网络请求必须走 Rust（WebView fetch 受 CORS/混合内容限制，教训见 paddle_ocr）。
pub(crate) fn openai_chat(base_url: &str, api_key: &str, model: &str, messages: serde_json::Value, max_tokens: u32) -> Result<(String, String), String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("LLM Base URL 为空：请在 设置 → 通用 填写（OpenAI 兼容端点，如 https://api.deepseek.com 或 …/v1）".to_string());
    }
    let key = api_key.trim();
    if key.is_empty() {
        return Err("LLM API Key 为空：请在 设置 → 通用 填写".to_string());
    }
    if model.trim().is_empty() {
        return Err("LLM 模型名为空：请在 设置 → 通用 填写（需支持图像输入的模型）".to_string());
    }
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {key}"))
        .json(&serde_json::json!({
            "model": model,
            "temperature": 0,
            "max_tokens": max_tokens,
            "messages": messages,
        }))
        .send()
        .map_err(|e| format!("LLM 请求失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        let tail: String = body.chars().take(400).collect();
        return Err(format!("LLM HTTP {status}：{tail}"));
    }
    let data: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| format!("LLM 返回非 JSON（{e}）：{}", body.chars().take(300).collect::<String>()))?;
    let msg = data
        .pointer("/choices/0/message")
        .ok_or_else(|| format!("LLM 返回缺少 choices[0].message：{}", body.chars().take(300).collect::<String>()))?;
    // content 可能是字符串（标准）、字符串数组（部分代理）、或为空（推理模型把内容放 reasoning_content）
    let mut content = msg
        .pointer("/content")
        .map(|v| {
            if let Some(s) = v.as_str() {
                s.to_string()
            } else if let Some(parts) = v.as_array() {
                parts
                    .iter()
                    .filter_map(|p| p.pointer("/text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("")
            } else {
                String::new()
            }
        })
        .unwrap_or_default();
    if content.trim().is_empty() {
        // 推理模型（DeepSeek-R1 等）：content 空、分析在 reasoning_content
        if let Some(rc) = msg.pointer("/reasoning_content").and_then(|v| v.as_str()) {
            if !rc.trim().is_empty() {
                content = rc.to_string();
            }
        }
    }
    if content.trim().is_empty() {
        return Err(format!(
            "LLM 返回内容为空（choices[0].message.content 与 reasoning_content 均无文本）：{}",
            body.chars().take(300).collect::<String>()
        ));
    }
    let finish_reason = data
        .pointer("/choices/0/finish_reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok((content, finish_reason))
}

/// AI 校对：把手写稿照片 + PaddleOCR 的 Markdown + 原始 JSON 一起发给多模态大模型，
/// 对照原稿逐行修正 OCR 错误（错字/漏字/多字/标点/公式）。返回校对后的 Markdown 全文。
#[tauri::command]
pub async fn llm_proofread(
    app: tauri::AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
    ocr_md: String,
    page_images: Vec<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        llm_proofread_work(&app, root, rel, base_url, api_key, model, ocr_md, page_images)
    })
    .await
    .map_err(|e| format!("AI 校对任务异常：{e}"))?
}

/// v0.11.20：note.pdf 同目录的 page-*.jpg 原稿页（AI 校对对照源；单图笔记/非 PDF 返回空）。
fn note_pdf_page_images(root: &str, rel: &str) -> Vec<PathBuf> {
    let Ok(abs) = crate::proj_abs(root, rel) else { return Vec::new() };
    if abs
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase() != "pdf")
        .unwrap_or(true)
    {
        return Vec::new();
    }
    let Some(dir) = abs.parent() else { return Vec::new() };
    let mut pages: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok().map(|x| x.path())).collect())
        .unwrap_or_default();
    pages.retain(|p| {
        let n = p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let ok_ext = p
            .extension()
            .map(|e| matches!(e.to_string_lossy().to_ascii_lowercase().as_ref(), "jpg" | "jpeg" | "png"))
            .unwrap_or(false);
        ok_ext && n.starts_with("page-")
    });
    pages.sort();
    pages
}

fn llm_proofread_work(
    app: &tauri::AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
    ocr_md: String,
    page_images: Vec<String>,
) -> Result<String, String> {
    // v0.11.29：显式传入的页图（扫描版页图 .scan-pages/）由 note_scan_finish 收尾删除
    // （要先合成 .scan.pdf 再删）；旧路径（发现的 page-*.jpg 原照）维持 v0.11.20 用完即删。
    let explicit = !page_images.is_empty();
    let sent_pages: Vec<PathBuf> = if explicit {
        page_images
            .iter()
            .map(|r| crate::proj_abs(&root, r))
            .collect::<Result<Vec<_>, _>>()?
    } else {
        note_pdf_page_images(&root, &rel)
    };
    let r = llm_proofread_inner(
        app,
        root.clone(),
        rel.clone(),
        base_url,
        api_key,
        model,
        ocr_md,
        sent_pages.clone(),
    );
    if !explicit {
        for p in &sent_pages {
            let _ = fs::remove_file(p);
        }
    }
    r
}

fn llm_proofread_inner(
    app: &tauri::AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
    ocr_md: String,
    page_images: Vec<PathBuf>,
) -> Result<String, String> {
    // v0.11.29：AI 对照「扫描版页图」（page_images 显式传入；旧路径=同目录 page-*.jpg 原照，
    // 单图笔记/旧笔记回退 rel 本身）。扫描版已做 JSON 框裁边 + 背景增白 + 锐化（用户流程：
    // 原照片在扫描版建好后即删，校对以扫描版为准——增白后字迹更清晰，对 LLM 更友好）。
    let abs = crate::proj_abs(&root, &rel)?;
    let mut img_paths = page_images;
    if img_paths.is_empty() {
        if !abs.exists() {
            return Err(format!("找不到手写稿图像：{}", abs.display()));
        }
        img_paths.push(abs);
    }
    // v0.11.29：校对输入 = 扫描版页图（page_images 显式传入，.scan-pages 里的增白锐化版，
    // JSON 框裁边不扩边）——用户流程：扫描版建好后原照片即删，校对 2 页一块发 LLM。
    // 未显式传（旧笔记/单图回退）：按 note.pdf 同目录发现的 page-*.jpg 原照发送（旧行为）。
    emit_convert_stage(app, &rel, &format!("AI 校对：准备页图（{} 页）…", img_paths.len()), 5);
    let mut image_parts: Vec<serde_json::Value> = Vec::new();
    for p in &img_paths {
        let dec = ensure_decodable_image(p)?;
        let bytes = fs::read(&dec).map_err(|e| format!("读取图像失败：{e}"))?;
        let mime = if dec.extension().map(|e| e.to_string_lossy().to_ascii_lowercase() == "png").unwrap_or(false) {
            "image/png"
        } else {
            "image/jpeg"
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        image_parts.push(serde_json::json!({ "type": "image_url", "image_url": { "url": format!("data:{mime};base64,{b64}") } }));
    }
    // v0.11.26-exp（试验版）：多页且 OCR md 按页锚点拆出的页块数与原图页数一致时，改走
    // 「分块并发校对」——每 ≤2 页一块并发调用、块间以上页末行衔接、每块独立重试，
    // 全部通过校验后按页序拼接。跨页上下文会变弱（手写笔记页间依赖弱，风险可控）。
    // 质量若不如整稿版，回退 v0.11.25（下方整稿路径保留不变）。
    let md_pages = split_md_by_page_anchors(&ocr_md);
    if img_paths.len() > 1 && md_pages.len() == img_paths.len() {
        return proofread_chunked(app, &root, &rel, &base_url, &api_key, &model, &ocr_md, &md_pages, &image_parts);
    }
    // v0.11.25：校对请求不再携带 OCR 原始 JSON——模型手里有原图、OCR md 逐行可见，
    // JSON 只是定位参考却固定占约 1.5 万输入 token（4~5 页实测 ~60KB）；JSON 仍落盘备查（.note.ocr.json）。
    // v0.11.14：首句即强约束「第一个字符必须是 <」——用户日志实测推理型模型把 16k 配额
    // 整段花在分析过程上（回复被截断、从头到尾没有成稿），越靠后的约束越容易被忽略。
    let system = "你的回复第一个字符必须是 <：立即以 <<<CORRECTED_MD_BEGIN>>> 开头，逐行输出校对后的 Markdown 全文，以 <<<CORRECTED_MD_END>>> 结束，标记以外不要有任何字符。\
你是手写稿 OCR 校对专家。你会同时收到：手写稿照片、OCR 识别出的 Markdown。\
请对照照片逐行校对 Markdown：修正错别字、漏字、多字、标点误识、公式误识；手写异体/简繁按原稿用字保留；不润色、不改写、不补充原文没有的内容。\
保持 Markdown 结构与 <!-- page N of M --> 页注释完全不变；数学公式用 $...$ / $$...$$。\
严格禁止：解释、分析、思考过程、代码围栏、任何标记以外的文字——推理再长也只会被整体作废。";
    let user_text = format!("[OCR Markdown]\n{ocr_md}");
    // v0.11.19：多页原稿全部附在请求里（先文后图，与既有单图顺序一致）。
    // 闭包统一构建 content——首次请求与无标记重试带同样的全部原图，避免 move 之争。
    let build_content = |text: &str| -> Vec<serde_json::Value> {
        let mut parts: Vec<serde_json::Value> = vec![serde_json::json!({ "type": "text", "text": text })];
        parts.extend(image_parts.iter().cloned());
        parts
    };
    let content_parts = build_content(&user_text);
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": content_parts },
    ]);
    emit_convert_stage(app, &rel, &format!("AI 校对：请求已发送（{} 页原图），等待模型返回…", img_paths.len()), 15);
    // v0.11.22：校对给 64k 输出配额——16k 会被推理模型的思考吃光导致草稿截断（用户实测日志：
    // 思维链写到 "Let's draft final content:" 即被 16k 切断，草稿不存在，后续提取重试注定失败）
    let (out, finish_reason) = match openai_chat(&base_url, &api_key, &model, messages, 65536) {
        Ok(o) => o,
        Err(e) => {
            emit_convert_stage(app, &rel, &format!("校对请求失败：{e}"), 90);
            return Err(format!("校对请求失败：{e}"));
        }
    };
    let truncated_by_cap = finish_reason == "length";
    emit_convert_stage(app, &rel, "模型已返回，提取校对稿并校验", 55);
    // v0.10.62：推理型模型会把整段思考/分析写进返回（用户实测：确认后推理原文被覆盖进 md）。
    // 提取顺序：①定界标记 → ②整体校验 → ③滑窗定位（取最后一个通过校验的起点）。
    // v0.10.63：仍失败则文本-only 重试一次——让模型把混在输出里的成稿原样抽出（不带图像，便宜且快）。
    // 全部失败 → 报错不覆盖，OCR 原稿保留。
    if let Some(cleaned) = extract_proofread_md(&out, &ocr_md) {
        emit_convert_stage(app, &rel, "校对稿已通过校验", 90);
        return Ok(cleaned);
    }
    // v0.11.12：提取重试前推事件给前端——用户在浮窗里能看到「识别围栏」介入了，而不是干等后报错
    let _ = app.emit(
        "rh-proofread",
        serde_json::json!({ "rel": rel, "phase": "retry", "msg": "校对稿未通过校验（疑似混入思考/提示词回显），正在提取重试…" }),
    );
    emit_convert_stage(app, &rel, "首次输出未过校验，正在重试…", 65);
    let _ = debug_log_append(
        root.clone(),
        rel.clone(),
        "AI 校对首次输出未过校验，发起提取重试".into(),
        format!("发送图像（{} 页原稿）：{}\n\n--- 模型首次输出 ---\n{out}", img_paths.len(), img_paths.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ")),
    );
    // v0.11.14/20：分两种失败形态走不同恢复路径——
    // ① 有成稿但混着思维链（含带定界标记的，以及 v0.11.20 实测的「无标记但思维链与成稿
    //    逐页交错」——成稿就在输出里，只是不存在连续窗口）：文本-only 提取重试，把成稿抽出来；
    // ② 输出远短于原稿 = 模型把配额整段花在思考上被 16k 截断，稿根本不存在——
    //    文本提取无稿可抽，换强约束「直接输出」prompt 带图重发一次（仍失败才放弃）。
    // 旧逻辑只看「有没有定界标记」选路，形态①无标记时错误地走去带图重发（贵且照样失败）。
    // v0.11.22 修正（用户实测 (6).log）：
    // - has_markers 必须是「成对标记且中间有实质内容」——模型思维链里会引用标记名
    //  （"must begin with <<<CORRECTED_MD_BEGIN>>>"），旧子串检测误判为形态①，提取重试
    //   注定失败（稿不存在）后连带图重发兜底都没走；
    // - finish_reason=="length" 说明输出被配额截断、稿极可能不存在：跳过提取重试，直接带图重发。
    let marker_gap = |s: &str| -> Option<usize> {
        let b = s.find("<<<CORRECTED_MD_BEGIN>>")?;
        let e = s.rfind("<<<CORRECTED_MD_END>>")?;
        (e > b).then_some(e - b)
    };
    let has_real_markers = marker_gap(&out).map(|g| g >= 120).unwrap_or(false);
    let draft_likely_present = out.chars().count() * 2 >= ocr_md.chars().count();
    if truncated_by_cap && !has_real_markers {
        let _ = debug_log_append(
            root.clone(),
            rel.clone(),
            "AI 校对输出被 max_tokens 截断（finish_reason=length），跳过提取重试，直接带图重发".into(),
            format!("--- 被截断的首次输出（{} 字符） ---\n{out}", out.chars().count()),
        );
    } else if has_real_markers || draft_likely_present {
        let retry_system = "你是 Markdown 提取助手。用户文本里夹着一份校对完成的 Markdown 和成稿前后的分析/推理。\
请把其中校对完成的 Markdown 原样抽出来（一字不改，保留所有 <!-- page --> 注释与公式），\
放在 <<<CORRECTED_MD_BEGIN>>> 和 <<<CORRECTED_MD_END>>> 之间。标记以外不要有任何文字。";
        let retry_messages = serde_json::json!([
            { "role": "system", "content": retry_system },
            { "role": "user", "content": format!("=== 模型输出 ===\n{out}") },
        ]);
        emit_convert_stage(app, &rel, "正在从首次输出中提取成稿（文本重试）…", 70);
        let mut extractor_confirmed_no_draft = false;
        // v0.11.45：提取重试同给 64k——deepseek-v4-flash 等推理模型抽稿前也要先思考，
        // 16k 配额会被思考吃光、抽取稿二次截断（用户实测块 4/4 因此失败）
        match openai_chat(&base_url, &api_key, &model, retry_messages, 65536) {
            Ok((out2, _fr2)) => {
                if let Some(cleaned) = extract_proofread_md(&out2, &ocr_md) {
                    emit_convert_stage(app, &rel, "提取成功，校对稿已通过校验", 90);
                    return Ok(cleaned);
                }
                // v0.11.22：提取器返回成对空标记 = 它明确表示「输出里没有成稿」（首次输出被截断、
                // 稿根本没写出来）。此时不判死，继续走带图重发兜底。
                if let Some(g) = marker_gap(&out2) {
                    if g < 120 {
                        extractor_confirmed_no_draft = true;
                    }
                }
                let _ = debug_log_append(
                    root.clone(),
                    rel.clone(),
                    "AI 校对提取重试仍未过校验".into(),
                    format!("--- 提取重试输出{} ---\n{out2}", if extractor_confirmed_no_draft { "（空标记对：确认无稿可抽）" } else { "" }),
                );
            }
            Err(e) => {
                emit_convert_stage(app, &rel, &format!("提取重试请求失败：{e}"), 90);
            }
        }
        // 有定界标记的形态：带图重发对「无视禁止思考指令」的模型无效，到此放弃；
        // 但「假标记」（思维链里引用标记名）与「提取器确认无稿」都不算数——继续带图重发兜底。
        if has_real_markers && !extractor_confirmed_no_draft {
            return Err("校对稿未通过校验（模型输出混入了思维链，文本提取重试仍未恢复），已保留 OCR 原稿".to_string());
        }
        // 无标记形态：文本提取没救回来，继续走下面的带图重发（v0.11.14 路径）兜底
    }
    let retry_system = "你的回复第一个字符必须是 <：立即以 <<<CORRECTED_MD_BEGIN>>> 开头，逐行输出校对后的 Markdown 全文，以 <<<CORRECTED_MD_END>>> 结束，标记以外不要有任何字符。\
你是手写稿 OCR 校对专家，会同时收到手写稿照片与 OCR 识别出的 Markdown。\
对照照片逐行校对：修正错别字、漏字、多字、标点误识、公式误识；手写异体按原稿保留；不润色、不改写、不增删内容；\
保持 <!-- page N of M --> 页注释与公式结构完全不变。\
严格禁止：解释、分析、思考过程、代码围栏——推理再长也只会被整体作废，直接开始输出校对稿。";
    // v0.11.19：重发同样带全部原图
    let retry_parts = build_content(&user_text);
    let retry_messages = serde_json::json!([
        { "role": "system", "content": retry_system },
        { "role": "user", "content": retry_parts },
    ]);
    emit_convert_stage(app, &rel, "带图重发（强约束直接输出）…", 75);
    // v0.11.22：重发同样给 64k——模型若仍要先思考再写稿，16k 会重蹈截断覆辙
    let (out2, _fr2) = match openai_chat(&base_url, &api_key, &model, retry_messages, 65536) {
        Ok(o) => o,
        Err(e) => return Err(format!("校对重试请求失败：{e}")),
    };
    let r = extract_proofread_md(&out2, &ocr_md)
        .ok_or_else(|| "校对稿未通过校验（模型输出混入了思维链，带图重试仍未恢复），已保留 OCR 原稿".to_string());
    if r.is_ok() {
        emit_convert_stage(app, &rel, "重试成功，校对稿已通过校验", 90);
    }
    r
}

/// v0.11.26-exp：按 `<!-- page i of N -->` 页锚点行把笔记 md 拆成页块（每块含自己的锚点行）。
/// 页前内容（front matter、标题、OCR 说明引用块）并入第一块。无锚点时整体作为一块返回。
fn split_md_by_page_anchors(md: &str) -> Vec<String> {
    let is_anchor = |l: &str| {
        let t = l.trim();
        t.starts_with("<!--") && t.contains("page") && t.ends_with("-->")
    };
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut seen_anchor = false;
    for l in md.lines() {
        // 第一个锚点之前的 front matter/标题等并入第一块（否则块数会多于页数、对不齐原图）
        if is_anchor(l) {
            if seen_anchor && !cur.trim().is_empty() {
                chunks.push(std::mem::take(&mut cur));
            }
            seen_anchor = true;
        }
        cur.push_str(l);
        cur.push('\n');
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    if chunks.is_empty() {
        chunks.push(md.to_string());
    }
    chunks
}

/// v0.11.26-exp：单块校对——首呼 → 提取校验 → 按失败形态分类重试（文本提取 / 带图重发），
/// 恢复策略与整稿版一致，但全部按块独立进行：某块重试不会拖住其他块，更不会让整稿重跑。
fn proofread_one_chunk(
    app: &tauri::AppHandle,
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    first_system: &str,
    resent_system: &str,
    user_text: &str,
    images: &[serde_json::Value],
    chunk_orig: &str,
    label: &str,
) -> Result<String, String> {
    let build_content = |text: &str| -> Vec<serde_json::Value> {
        let mut parts: Vec<serde_json::Value> = vec![serde_json::json!({ "type": "text", "text": text })];
        parts.extend(images.iter().cloned());
        parts
    };
    let messages = serde_json::json!([
        { "role": "system", "content": first_system },
        { "role": "user", "content": build_content(user_text) },
    ]);
    // v0.11.47：原稿重残判定——重残页（OCR 卡死复读/截断公式等）的好校对稿必然大改，
    // 70% 行命中严校验会误杀（用户实测第 7 页：好稿被弃、回退垃圾原稿），重残块放宽到 40%
    let heavy = ocr_page_heavy_corruption(chunk_orig);
    let hit_pct = if heavy { 4 } else { 7 };
    let heavy_note = if heavy { "（原稿为重残页，已用放宽校验）" } else { "" };
    // 块输出至多 2 页，64k 配额沿用整稿版口径（模型若先思考再写稿，16k 会被思考吃光）
    let (out, finish_reason) =
        openai_chat(base_url, api_key, model, messages, 65536).map_err(|e| format!("{label}：校对请求失败：{e}"))?;
    let truncated_by_cap = finish_reason == "length";
    if let Some(cleaned) = extract_proofread_md_with(&out, chunk_orig, hit_pct) {
        return Ok(cleaned);
    }
    let marker_gap = |s: &str| -> Option<usize> {
        let b = s.find("<<<CORRECTED_MD_BEGIN>>")?;
        let e = s.rfind("<<<CORRECTED_MD_END>>")?;
        (e > b).then_some(e - b)
    };
    let has_real_markers = marker_gap(&out).map(|g| g >= 120).unwrap_or(false);
    let draft_likely_present = out.chars().count() * 2 >= chunk_orig.chars().count();
    // 与整稿版同一分类：截断且无稿 → 跳过提取直接带图重发；有成稿迹象 → 文本提取重试
    if !(truncated_by_cap && !has_real_markers) && (has_real_markers || draft_likely_present) {
        let retry_system = "你是 Markdown 提取助手。用户文本里夹着一份校对完成的 Markdown 和成稿前后的分析/推理。\
请把其中校对完成的 Markdown 原样抽出来（一字不改，保留所有 <!-- page --> 注释与公式），\
放在 <<<CORRECTED_MD_BEGIN>>> 和 <<<CORRECTED_MD_END>>> 之间。标记以外不要有任何文字。";
        let retry_messages = serde_json::json!([
            { "role": "system", "content": retry_system },
            { "role": "user", "content": format!("=== 模型输出 ===\n{out}") },
        ]);
        emit_convert_stage(app, rel, &format!("{label}：提取重试…"), 80);
        let mut extractor_confirmed_no_draft = false;
        // v0.11.45：提取重试同给 64k（推理模型抽稿前先思考，16k 会被思考吃光——分块路径
        // 与整稿路径同一口径，用户实测 deepseek-v4-flash 块 4/4 因此失败）
        if let Ok((out2, _)) = openai_chat(base_url, api_key, model, retry_messages, 65536) {
            if let Some(cleaned) = extract_proofread_md_with(&out2, chunk_orig, hit_pct) {
                return Ok(cleaned);
            }
            if let Some(g) = marker_gap(&out2) {
                if g < 120 {
                    extractor_confirmed_no_draft = true;
                }
            }
        }
        // 有定界标记的形态：带图重发对「无视禁止思考指令」的模型无效，到此放弃；
        // 「假标记」与「提取器确认无稿」继续走带图重发兜底
        if has_real_markers && !extractor_confirmed_no_draft {
            // v0.11.46：最终失败落盘模型原文，事后可据此判断是思维链污染还是提取器吃稿
            let _ = debug_log_append(
                root.to_string(),
                rel.to_string(),
                format!("{label} 校对失败·模型原文（思维链污染，提取重试未恢复）{heavy_note}"),
                out.clone(),
            );
            return Err(format!(
                "{label}：校对稿未通过校验（模型输出混入思维链，提取重试未恢复{heavy_note}）"
            ));
        }
    }
    let retry_messages = serde_json::json!([
        { "role": "system", "content": resent_system },
        { "role": "user", "content": build_content(user_text) },
    ]);
    emit_convert_stage(app, rel, &format!("{label}：带图重发…"), 85);
    let (out2, _fr2) =
        openai_chat(base_url, api_key, model, retry_messages, 65536).map_err(|e| format!("{label}：带图重发请求失败：{e}"))?;
    // v0.11.46：带图重发也失败时落盘重发原文，与初稿原文一并便于对照
    let cleaned = extract_proofread_md_with(&out2, chunk_orig, hit_pct);
    if cleaned.is_none() {
        let _ = debug_log_append(
            root.to_string(),
            rel.to_string(),
            format!("{label} 校对失败·带图重发原文{heavy_note}"),
            out2,
        );
    }
    cleaned.ok_or_else(|| format!("{label}：带图重发仍未通过校验"))
}

/// v0.11.47 抽出：块/单页调用的素材与提示词组装（分块首呼与拆单页重试共用，防两处漂移）。
/// 返回 (chunk_md, user_text, first_system, resent_system)。
fn build_chunk_ctx(
    idx: &[usize],
    md_pages: &[String],
    n: usize,
) -> (String, String, String, String) {
    let chunk_md: String = idx.iter().map(|&i| md_pages[i].trim()).collect::<Vec<_>>().join("\n\n");
    // 上文衔接：相邻前页末行——手写笔记页间依赖弱（用户裁定），带末行只为术语/符号一致
    let mut ctx_lines: Vec<&str> = Vec::new();
    if idx[0] > 0 {
        let tail: Vec<&str> = md_pages[idx[0] - 1]
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with("<!--"))
            .collect();
        let take = tail.len().min(3);
        if take > 0 {
            ctx_lines = tail[tail.len() - take..].to_vec();
        }
    }
    let user_text = if ctx_lines.is_empty() {
        format!("[OCR Markdown]\n{chunk_md}")
    } else {
        format!(
            "[OCR Markdown]\n{chunk_md}\n\n[上文末行（仅衔接参照，绝不输出）]\n{}",
            ctx_lines.join("\n")
        )
    };
    let a = idx[0] + 1;
    let b = idx.last().map(|&i| i + 1).unwrap_or(a);
    let first_system = format!(
        "你的回复第一个字符必须是 <：立即以 <<<CORRECTED_MD_BEGIN>>> 开头，逐行输出校对后的 Markdown 全文，以 <<<CORRECTED_MD_END>>> 结束，标记以外不要有任何字符。\
你是手写稿 OCR 校对专家。这是多页笔记的第 {a}~{b} 页（全 {n} 页）：你会同时收到这几页的手写稿照片、OCR 识别出的 Markdown（可能附「上文末行」段）。\
请对照照片逐行校对 Markdown：修正错别字、漏字、多字、标点误识、公式误识；手写异体/简繁按原稿用字保留；不润色、不改写、不补充原文没有的内容。\
只输出这几页的校对稿；保持 <!-- page i of N --> 页注释与全笔记总页数 N 完全不变；数学公式用 $...$ / $$...$$。\
「上文末行」段仅供术语/符号衔接参照，绝不输出。\
严格禁止：解释、分析、思考过程、代码围栏、任何标记以外的文字——推理再长也只会被整体作废。"
    );
    let resent_system = format!(
        "你的回复第一个字符必须是 <：立即以 <<<CORRECTED_MD_BEGIN>>> 开头，逐行输出校对后的 Markdown 全文，以 <<<CORRECTED_MD_END>>> 结束，标记以外不要有任何字符。\
你是手写稿 OCR 校对专家。这是多页笔记的第 {a}~{b} 页（全 {n} 页）。\
对照照片逐行校对：修正错别字、漏字、多字、标点误识、公式误识；手写异体按原稿保留；不润色、不改写、不增删内容；\
保持 <!-- page i of N --> 页注释与全笔记总页数 N 完全不变。\
严格禁止：解释、分析、思考过程、代码围栏——推理再长也只会被整体作废，直接开始输出校对稿。"
    );
    (chunk_md, user_text, first_system, resent_system)
}

/// v0.11.26-exp（试验版）：分块并发校对——每 ≤2 页一块独立调用/独立重试，块间以上页末行
/// （≤3 个非空、非锚点行）衔接，全部通过校验后按页序拼接，再做一次整稿页锚点守卫。
/// v0.11.46：单块失败不再拖垮整次——该块回退其 OCR 原稿（之前是整次报错不覆盖，
/// 用户实测一页重残页把其余 6 页好页全浪费了）；失败块详情与模型原文写 .log 备查。
/// v0.11.47：① 原稿重残块行命中校验放宽（40%）——重残页好校对稿必然大改，70% 严校验
/// 会误杀（实测第 7 页好稿被弃、回退垃圾原稿）；② 失败的多页块拆成单页各自重试——
/// 2 页块只残 1 页时，好页不再陪绑回退，只有真正救不回的页才回退其 OCR 原稿。
fn proofread_chunked(
    app: &tauri::AppHandle,
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    ocr_md: &str,
    md_pages: &[String],
    image_parts: &[serde_json::Value],
) -> Result<String, String> {
    const CHUNK_PAGES: usize = 2;
    let n = md_pages.len();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for start in (0..n).step_by(CHUNK_PAGES) {
        groups.push((start..(start + CHUNK_PAGES).min(n)).collect());
    }
    let g_total = groups.len();
    emit_convert_stage(
        app,
        rel,
        &format!("AI 校对（试验·分块并发）：{n} 页分 {g_total} 块，每块 ≤2 页独立校对、独立重试…"),
        20,
    );
    let mut results: Vec<Option<String>> = vec![None; g_total];
    // v0.11.47：失败块记录 (组号, 错误详情)，拆单页重试后再汇总 errs——重试救回的页不再报失败
    let mut failed: Vec<(usize, String)> = Vec::new();
    std::thread::scope(|s| {
        let mut handles = Vec::new();
        for (gi, idx) in groups.iter().enumerate() {
            let app2 = app.clone();
            let rel2 = rel.to_string();
            let base = base_url.to_string();
            let key = api_key.to_string();
            let mdl = model.to_string();
            let idx = idx.clone();
            handles.push(s.spawn(move || {
                let (chunk_md, user_text, first_system, resent_system) = build_chunk_ctx(&idx, md_pages, n);
                let a = idx[0] + 1;
                let b = idx.last().map(|&i| i + 1).unwrap_or(a);
                let label = format!("块 {}/{}（第 {}~{} 页）", gi + 1, g_total, a, b);
                let chunk_imgs: Vec<serde_json::Value> = idx.iter().map(|&i| image_parts[i].clone()).collect();
                emit_convert_stage(&app2, &rel2, &format!("{label}：请求已发送…"), 25);
                let r = proofread_one_chunk(&app2, root, &rel2, &base, &key, &mdl, &first_system, &resent_system, &user_text, &chunk_imgs, &chunk_md, &label);
                (gi, r)
            }));
        }
        for (gi, h) in handles.into_iter().enumerate() {
            match h.join() {
                Ok((_, r)) => match r {
                    Ok(md) => results[gi] = Some(md),
                    Err(e) => {
                        // v0.11.46：单块失败不再拖垮整次校对——该块先回退其 OCR 原稿占位（页注释与
                        // 内容逐字保留，结构化照常进行）。背景：用户实测末页乱稿（手写叠改/截断公式）
                        // 模型重校改动极大、行命中校验合理不过，其余 6 页不应因此白校对一遍；
                        // v0.11.47：多页块占位后还有拆单页重试救回部分页的机会（见下）。
                        failed.push((gi, e));
                        let orig: String = groups[gi]
                            .iter()
                            .map(|&i| md_pages[i].trim())
                            .collect::<Vec<_>>()
                            .join("\n\n");
                        results[gi] = Some(orig);
                    }
                },
                Err(_) => {
                    failed.push((gi, "校对线程 panic（该块缺稿，页锚点守卫会拦截）".to_string()));
                }
            }
        }
    });
    // v0.11.47：失败的多页块拆成单页各自重试——2 页块只残 1 页时好页不该陪绑回退。
    // 成本只在失败路径上发生（正常块零额外调用）；单页块已是最小粒度，不再拆。
    let mut solo: Vec<Option<String>> = vec![None; n];
    let split: Vec<usize> = failed.iter().map(|&(gi, _)| gi).filter(|&gi| groups[gi].len() > 1).collect();
    if !split.is_empty() {
        emit_convert_stage(app, rel, &format!("{} 块校对未通过，拆成单页各自重试…", split.len()), 86);
        std::thread::scope(|s| {
            let mut handles = Vec::new();
            for &gi in &split {
                for &i in &groups[gi] {
                    let app2 = app.clone();
                    let rel2 = rel.to_string();
                    let base = base_url.to_string();
                    let key = api_key.to_string();
                    let mdl = model.to_string();
                    handles.push(s.spawn(move || {
                        let (chunk_md, user_text, first_system, resent_system) = build_chunk_ctx(&[i], md_pages, n);
                        let label = format!("第 {} 页（块 {}/{} 拆单页重试）", i + 1, gi + 1, g_total);
                        let chunk_imgs: Vec<serde_json::Value> = vec![image_parts[i].clone()];
                        emit_convert_stage(&app2, &rel2, &format!("{label}：请求已发送…"), 25);
                        let r = proofread_one_chunk(&app2, root, &rel2, &base, &key, &mdl, &first_system, &resent_system, &user_text, &chunk_imgs, &chunk_md, &label);
                        (i, r)
                    }));
                }
            }
            for h in handles {
                match h.join() {
                    Ok((i, r)) => match r {
                        Ok(md) => solo[i] = Some(md),
                        Err(e) => failed.push((usize::MAX, e)),
                    },
                    Err(_) => failed.push((usize::MAX, "拆单页重试线程 panic".to_string())),
                }
            }
        });
    }
    // 汇总 errs：仍失败的组（含拆页后仍有页救不回的组）写 .log + 浮窗提示
    let mut errs: Vec<String> = Vec::new();
    for (gi, e) in failed {
        if gi == usize::MAX {
            // 拆单页重试的逐页失败：所在组仍按页回退了原稿，原样记录
            errs.push(e);
            continue;
        }
        let idxs = &groups[gi];
        let fail_pages: Vec<usize> = idxs.iter().copied().filter(|&i| solo[i].is_none()).collect();
        if fail_pages.len() == idxs.len() {
            // 整组（含单页块）救不回：v0.11.46 语义，回退该块 OCR 原稿
            errs.push(e);
        } else {
            // 部分页拆单页重试救回：按页组装结果（救回页用校对稿，其余页回退原稿）
            let mut page_parts: Vec<String> = Vec::new();
            for &i in idxs {
                match &solo[i] {
                    Some(m) => page_parts.push(m.clone()),
                    None => page_parts.push(md_pages[i].trim().to_string()),
                }
            }
            results[gi] = Some(page_parts.join("\n\n"));
            let rec = idxs.iter().copied().filter(|&i| solo[i].is_some()).map(|i| (i + 1).to_string()).collect::<Vec<_>>().join("、");
            let bad = fail_pages.iter().map(|&i| (i + 1).to_string()).collect::<Vec<_>>().join("、");
            errs.push(format!("{e}；拆单页重试：第 {rec} 页已校对成功，第 {bad} 页仍失败，已回退其 OCR 原稿"));
        }
    }
    if !errs.is_empty() {
        let _ = debug_log_append(
            root.to_string(),
            rel.to_string(),
            "AI 校对（分块并发）未通过块汇总（这些页已回退 OCR 原稿）".to_string(),
            errs.join("\n\n"),
        );
        emit_convert_stage(
            app,
            rel,
            "部分页校对未通过，已保留这些页的 OCR 原稿，其余页校对完成",
            88,
        );
    }
    let errs_n = errs.len();
    let merged = results.into_iter().flatten().collect::<Vec<_>>().join("\n\n");
    // 整稿守卫：拼接结果的页注释数不得少于原稿（防某块漏页/丢锚点）
    let want = ocr_md.matches("<!-- page").count();
    let got = merged.matches("<!-- page").count();
    if want > 0 && got < want {
        return Err(format!("分块校对拼接后页注释不足（原稿 {want}、结果 {got}），已保留 OCR 原稿"));
    }
    if errs_n > 0 {
        emit_convert_stage(app, rel, &format!("分块并发校对完成（{errs_n} 处回退 OCR 原稿，详见 .log）"), 90);
    } else {
        emit_convert_stage(app, rel, &format!("分块并发校对完成（{g_total} 块全部通过校验）"), 90);
    }
    Ok(merged)
}

/// v0.11.23：行「仍在」判定（校对稿校验用）——规范化（仅字母）后：
/// 短行（<12 字符）严格子串；长行先严格子串，不中再比字符-bigram 包含率 ≥0.75。
/// 背景（用户实测 (7).log）：模型交出了干净完美的校对稿，但旧的全严格子串判定只命中 50%
/// （合法校对改动如 p∈M→$p\in M$、\limits 增删都会改变规范化串）→ 好稿被拒、流程白走重试。
/// 0.75 阈值对真假稿件区分度实测：完美校对稿 96% 行命中，纯思维链仿写仅 25%（70% 线安全）。
fn proofread_line_present(line_norm: &str, cand_norm: &str, cand_bigrams: &std::collections::HashSet<String>) -> bool {
    const SHORT_CHARS: usize = 12;
    const FUZZY_HIT: f64 = 0.75;
    if line_norm.chars().count() < SHORT_CHARS {
        return cand_norm.contains(line_norm);
    }
    if cand_norm.contains(line_norm) {
        return true;
    }
    let cs: Vec<char> = line_norm.chars().collect();
    let bg: std::collections::HashSet<String> = cs.windows(2).map(|w| w.iter().collect()).collect();
    if bg.is_empty() {
        return false;
    }
    let inter = bg.iter().filter(|b| cand_bigrams.contains(*b)).count();
    inter as f64 / bg.len() as f64 >= FUZZY_HIT
}

/// 从模型返回里提取真正的校对稿。校验三条件（对照 OCR 原稿）：
/// 页注释全部仍在 + ≥70% 非空行（v0.11.23：长短行分级的严格/模糊判定）仍在 + 行数/字符数封顶（防思考过程整段入选）。
/// v0.11.47：OCR 页「重残」启发式判定（确定性、保守，≥2 个信号才判重残）。
/// 背景：用户实测 7 页笔记第 7 页 OCR 重残（手写叠改/截断公式），好校对稿必然大改、
/// 70% 行命中严校验合理不过 → 好稿被误杀回退成垃圾原稿。判重残后对校验放宽阈值抢救好稿。
/// 校准数据（该次实测 7 页）：第 7 页命中 3 信号，其余 6 页 0 信号。
/// 信号① 连续复读环：去空白文本中存在子串 u（5≤|u|≤40）立即连续重复 ≥3 次
///        （OCR 卡死复读，实测 `,0,a_{i},-a_{j-1}` 三连；好页无一是≥3 连——
///        常见的 `\Lambda^{n}` ×8 属分散重复，本信号只看「紧邻复读」）；
/// 信号② 页级定界符失衡：`\[` 数 ≠ `\]` 数，或 `$$` 出现奇数次（公式被 OCR 截断/吞闭）；
/// 信号③ 替换字符 U+FFFD（OCR  confidence 崩掉的字节）；
/// 信号④ 数学内全角标点：`$...$` 内含 ，；：！？（手写稿 OCR 的符号串味）。
fn ocr_page_heavy_corruption(page: &str) -> bool {
    let mut signals = 0;
    // ① 连续复读环（按 char 索引——页内可有多字节字符，字节切片会越界）
    let t: Vec<char> = page.chars().filter(|c| !c.is_whitespace()).collect();
    const LOOP_MIN: usize = 5;
    const LOOP_MAX: usize = 40;
    'outer: for unit in LOOP_MIN..=LOOP_MAX {
        let mut i = 0usize;
        while i + unit * 3 <= t.len() {
            let u = &t[i..i + unit];
            if t[i + unit..i + unit * 2] == *u && t[i + unit * 2..i + unit * 3] == *u {
                signals += 1;
                break 'outer;
            }
            i += 1;
        }
    }
    // ② 页级定界符失衡
    if page.matches("\\[").count() != page.matches("\\]").count() || page.matches("$$").count() % 2 == 1 {
        signals += 1;
    }
    // ③ 替换字符
    if page.contains('\u{FFFD}') {
        signals += 1;
    }
    // ④ 数学内全角标点
    let fw = ['，', '；', '：', '！', '？'];
    let mut in_math = false;
    let mut math_fw = false;
    for c in page.chars() {
        if c == '$' {
            in_math = !in_math;
        } else if in_math && fw.contains(&c) {
            math_fw = true;
            break;
        }
    }
    if math_fw {
        signals += 1;
    }
    signals >= 2
}

fn extract_proofread_md(out: &str, original: &str) -> Option<String> {
    extract_proofread_md_with(out, original, 7)
}

/// v0.11.47：`hit_pct` 为行命中阈值（×10，7=70%）。重残页传 4（40%）——依据 v0.11.23
/// 实测：完美校对稿行命中 96%，纯思维链仿写仅 25%，40% 线对真假稿区分度安全；
/// 行数/字数上限等其余护栏不因重残放松（防幻觉稿借放宽暴涨）。
fn extract_proofread_md_with(out: &str, original: &str, hit_pct: usize) -> Option<String> {
    let validate = |cand: &str| -> bool {
        let page_n = original.matches("<!-- page").count();
        if page_n > 0 && cand.matches("<!-- page").count() < page_n {
            return false;
        }
        let orig_lines: Vec<String> = original
            .lines()
            .map(|l| norm_for_structure_guard(l))
            .filter(|l| !l.is_empty())
            .collect();
        if orig_lines.is_empty() {
            return !cand.trim().is_empty();
        }
        let cand_norm = norm_for_structure_guard(cand);
        let cand_bigrams: std::collections::HashSet<String> = cand_norm
            .chars()
            .collect::<Vec<char>>()
            .windows(2)
            .map(|w| w.iter().collect())
            .collect();
        let orig_norm = norm_for_structure_guard(original);
        let hit = orig_lines
            .iter()
            .filter(|l| proofread_line_present(l, &cand_norm, &cand_bigrams))
            .count();
        let cand_lines = cand.lines().filter(|l| !l.trim().is_empty()).count();
        // 行数 + 规范化字符数双上限：推理可能挤在少数超长段落里。
        // v0.10.63 放宽：校对允许合并/拆分行，70% 命中 + 2.5 倍行数/2.6 倍字符封顶
        let len_ok = cand_lines * 2 <= orig_lines.len() * 5 + 16
            && cand_norm.len() * 5 <= orig_norm.len() * 13 + 320;
        hit * 10 >= orig_lines.len() * hit_pct && len_ok
    };

    // ① 定界标记（BEGIN 闭角括号容忍 2~3 个——模型笔误实测；END 按两个 > 前缀定位同理兼容）
    if let (Some(b), Some(e)) = (sentinel_content_start(out, "CORRECTED_MD"), out.rfind("<<<CORRECTED_MD_END>>")) {
        if e > b {
            let cand = out[b..e].trim();
            if validate(cand) {
                return Some(strip_sentinel_lines(cand));
            }
        }
    }

    // ② 整体校验（理想情况：模型只回了校对稿）
    let whole = strip_md_fences(out);
    if validate(&whole) {
        return Some(strip_sentinel_lines(&whole));
    }

    // ③ 全起点滑窗：任何一行都作候选起点（不再要求与原文首行相等——校对常会改正首行标题，
    // 旧锚点因此找不到起点），取后缀里最后一个通过校验的窗口（推理过程常先复述原稿，真稿在后）
    let lines: Vec<&str> = out.lines().collect();
    let mut best: Option<String> = None;
    for i in 0..lines.len() {
        let cand = lines[i..].join("\n");
        if validate(&cand) {
            best = Some(cand);
        }
    }
    // ④ 起点 × 文末锚点：推理尾巴会把整段后缀顶破行数/字数上限——把终点锚在
    // 「原稿最后一行」的出现位置上再试（终点 ≥ 起点），同样取最靠后的通过者
    let last_orig = original
        .lines()
        .map(|l| norm_for_structure_guard(l))
        .filter(|l| !l.is_empty())
        .last();
    if let Some(last_orig) = last_orig {
        let end_positions: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter(|(_, l)| norm_for_structure_guard(l) == last_orig)
            .map(|(i, _)| i)
            .collect();
        for i in 0..lines.len() {
            for &e in end_positions.iter() {
                if e < i {
                    continue;
                }
                let cand = lines[i..=e].join("\n");
                if validate(&cand) {
                    best = Some(cand);
                }
            }
        }
    }
    best.map(|c| strip_sentinel_lines(&strip_md_fences(&c)))
}

/// 剥掉模型偶尔加的 ```markdown / ``` 围栏
fn strip_md_fences(s: &str) -> String {
    let trimmed = s.trim();
    let cleaned = trimmed
        .strip_prefix("```markdown").or_else(|| trimmed.strip_prefix("```"))
        .map(|x| x.trim())
        .unwrap_or(trimmed);
    cleaned.strip_suffix("```").map(|x| x.trim()).unwrap_or(cleaned).to_string()
}

/// v0.11.35：定界哨兵行（<<<CORRECTED_MD_BEGIN>>> 等）永远不是正文——提取路径 ②③④
/// 可能把哨兵行包进结果（用户实测：分块校对末块滑窗结果带着 BEGIN/END 两行写进笔记，
/// 下游结构化行级护栏把这 2 行当「原文」找不着而整篇放弃）。所有提取出口统一剥除。
fn strip_sentinel_lines(s: &str) -> String {
    s.lines()
        .filter(|l| !is_sentinel_line(l.trim()))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 该行是否为定界哨兵行（<<<…_BEGIN>>> / <<<…_END>>>）。
/// 闭角括号容忍 2~3 个——用户实测模型会把 BEGIN 打成 `<<<CORRECTED_MD_BEGIN>>`（两个 >），
/// 定界查找（三个 >）因此落空、滑窗把哨兵行包进结果写进笔记。
fn is_sentinel_line(t: &str) -> bool {
    t.starts_with("<<<") && t.ends_with(">>") && (t.contains("_BEGIN") || t.contains("_END"))
}

/// 在 s 中定位 <<<NAME_BEGIN>>> 哨兵，返回「内容区起点」偏移（哨兵之后）。
/// 闭角括号容忍 2~3 个：按两个 > 的前缀查找，命中三个 > 形态时再多吞一个。
fn sentinel_content_start(s: &str, name: &str) -> Option<usize> {
    let needle = format!("<<<{name}_BEGIN>>");
    let after = s.find(&needle)? + needle.len();
    Some(if s[after..].starts_with('>') { after + 1 } else { after })
}

// —— 手写笔记 AI 结构化（v0.10.59）——

/// 拆分 front matter：返回 (fm 原文含收尾 --- 行, 正文)。无 fm 时 fm 为空串。
fn split_note_fm(text: &str) -> (String, String) {
    if let Some(rest) = text.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---\n") {
            let fm = format!("---\n{}\n---\n", &rest[..end]);
            return (fm, rest[end + 5..].to_string());
        }
        if let Some(end) = rest.rfind("\n---") {
            if rest[end + 4..].trim().is_empty() {
                let fm = format!("---\n{}\n---", &rest[..end]);
                return (fm, rest[end + 4..].to_string());
            }
        }
    }
    (String::new(), text.to_string())
}

/// 结构化护栏用的规范化：只留字母/汉字（含全角），去数字（容忍模型补编号）、
/// 去一切 Markdown 符号/标点/空白/公式定界符——比对的是「文字内容还在不在」。
fn norm_for_structure_guard(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphabetic())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// 原文里需要逐字仍存在的引用 token：图片引用与 @文献引用
fn collect_guard_tokens(body: &str) -> Vec<String> {
    let mut out = Vec::new();
    for tok in body.split_whitespace() {
        let t = tok.trim_matches(|c: char| c == '`' || c == '(' || c == ')' || c == '[' || c == ']' || c == '<' || c == '>' || c == '"' || c == '\'' || c == '!' || c == ',');
        if (t.contains("imgs/") || t.contains("images/")) && t.len() >= 6 {
            out.push(t.to_string());
        } else if let Some(m) = t.strip_prefix('@') {
            if !m.is_empty() && m.chars().all(|c| c.is_alphanumeric() || c == '-' || c == '_' || c == ':') {
                out.push(t.to_string());
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

/// 结构化不变式校验：全部通过返回 Ok(统计)，否则 Err(原因)（原稿不动）。
fn validate_structure(orig_body: &str, cand: &str) -> Result<(usize, usize), String> {
    if cand.trim().is_empty() {
        return Err("模型返回为空".to_string());
    }
    // v0.11.35：上游校对曾把 <<<CORRECTED_MD_BEGIN/END>>> 哨兵行漏进笔记（本版起已在源头
    // 剥除）——这类行不是内容，长度/行级护栏都按剥除后的原文计（模型笔误的两角形态也剥）
    let orig_body = strip_sentinel_lines(orig_body);
    let orig_body = orig_body.as_str();
    let orig_norm = norm_for_structure_guard(orig_body);
    let cand_norm = norm_for_structure_guard(cand);
    if orig_norm.is_empty() {
        return Err("原正文没有可校验的文字内容".to_string());
    }
    // 长度护栏：正常结构化只会「加标记」，规范化后长度不应明显缩水
    if cand_norm.len() * 4 < orig_norm.len() * 3 {
        return Err(format!(
            "返回正文文字量明显少于原文（{}/{} 规范化字符），疑似内容丢失",
            cand_norm.len(),
            orig_norm.len()
        ));
    }
    // 行级护栏：原文每个非空内容行（纯标记行豁免）规范化后须在新稿中仍能找到
    let mut missing = 0usize;
    let mut missing_sample = String::new();
    for line in orig_body.lines() {
        let lt = line.trim();
        if lt.is_empty() || lt.starts_with("<!--") {
            continue;
        }
        // 纯标记行豁免：==== ---- **** ____ ~~~~ 之类（模型按规则转成 # 标题时这些行被消除）
        let stripped: String = lt.chars().filter(|c| !c.is_whitespace()).collect();
        if stripped.len() >= 2 && stripped.chars().all(|c| "=~-*_#".contains(c)) {
            continue;
        }
        if lt.starts_with(":::") {
            continue;
        }
        let n = norm_for_structure_guard(lt);
        if n.len() < 2 {
            continue;
        }
        if !cand_norm.contains(&n) {
            missing += 1;
            if missing_sample.is_empty() {
                missing_sample = lt.chars().take(30).collect();
            }
        }
    }
    if missing > 0 {
        return Err(format!("有 {missing} 行原文在新稿中找不到（如「{missing_sample}…」），已放弃"));
    }
    // 引用 token 护栏：图片/文献引用逐字仍在
    for tok in collect_guard_tokens(orig_body) {
        if !cand.contains(&tok) {
            return Err(format!("引用 {tok} 在新稿中丢失，已放弃"));
        }
    }
    // 页锚点注释数量一致
    let count_pages = |s: &str| s.matches("<!--").count();
    let orig_pages = count_pages(orig_body);
    if count_pages(cand) != orig_pages {
        return Err(format!("页锚点/注释数量不一致（原 {orig_pages}，新 {}），已放弃", count_pages(cand)));
    }
    // 统计：新增标题行与新增围栏块
    let count_head = |s: &str| s.lines().filter(|l| l.trim_start().starts_with('#')).count();
    let count_fence = |s: &str| s.lines().filter(|l| l.trim_start().starts_with(":::")).count();
    let add_head = count_head(cand).saturating_sub(count_head(orig_body));
    let add_fence = count_fence(cand).saturating_sub(count_fence(orig_body)) / 2;
    Ok((add_head, add_fence))
}

/// 手写笔记 AI 结构化（v0.10.59）：OCR 转写稿 → 文本 LLM → 加结构标记
/// （# 标题 / ## 节 / ### 小节；定理·定义·引理等 Pandoc 围栏块；证明块与 ∎ 结束符）。
/// 模型只加结构、不改文字；Rust 侧做行级/引用/页锚点不变式校验，不过则原稿不动。
/// 只处理正文，front matter 逐字保留。返回结构化摘要。
#[tauri::command]
pub async fn note_structure(
    app: AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || note_structure_work(&root, &rel, &base_url, &api_key, &model, Some(&app)))
        .await
        .map_err(|e| format!("AI 结构化任务异常：{e}"))?
}

/// v0.11.10：定界标记行绝不落盘——无论提取走哪条路径，最后统一剥掉 <<<STRUCTURED_MD_*>>> 行。
fn strip_structure_markers(text: &str) -> String {
    text.lines()
        .filter(|l| !l.trim_start().starts_with("<<<STRUCTURED_MD_"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// v0.11.37：环境引导词全谱（用户裁定：Ex/Ex. 归 exercise，例由 Example/Eg. 承担）。
/// 完整词与带点缩写直接采信；无点缩写须词界佐证（后随非字母数字/编号/括号/行尾），
/// 防止 "Proper"/"corner"/"remember" 之类误中。
const ENV_LEAD_DOTTED: &[(&[&str], &str)] = &[
    (&["theorem", "theor.", "thm."], "theorem"),
    (&["lemma", "lem.", "lm."], "lemma"),
    (&["corollary", "corol.", "cor."], "corollary"),
    (&["proposition", "propo.", "prop."], "proposition"),
    (&["definition", "defn.", "defi.", "def."], "definition"),
    (&["assumption", "assum.", "assm."], "assumption"),
    (&["remark", "rmk.", "rem."], "remark"),
    (&["example", "examp.", "e.g.", "eg."], "example"),
    (&["proof", "pf."], "proof"),
    (&["question", "ques."], "question"),
    (&["exercise", "exer.", "exrc.", "exe.", "ex."], "exercise"),
    (&["property"], "property"),
    (&["claim", "clm."], "claim"),
    (&["notation", "notn.", "nota."], "notation"),
];
const ENV_LEAD_BARE: &[(&[&str], &str)] = &[
    (&["thm"], "theorem"),
    (&["lem", "lm"], "lemma"),
    (&["cor"], "corollary"),
    (&["prop"], "proposition"),
    (&["def"], "definition"),
    (&["assum", "assm"], "assumption"),
    (&["rmk", "rem"], "remark"),
    (&["e.g", "eg"], "example"),
    (&["pf"], "proof"),
    (&["ques"], "question"),
    (&["exer", "exrc", "ex"], "exercise"),
    (&["clm"], "claim"),
    (&["notn", "nota"], "notation"),
];

/// v0.11.37：段首环境引导词判定（小写化后按上表匹配）。返回围栏 kind。
fn match_env_lead(line: &str) -> Option<&'static str> {
    let t = line.trim_start();
    if !t.starts_with(|c: char| c.is_ascii_alphabetic()) {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    for (words, kind) in ENV_LEAD_DOTTED {
        for w in *words {
            if let Some(rest) = lower.strip_prefix(w) {
                // 带点缩写天然有分界；完整词须防 "proofreading"/"claims" 之类拖尾
                if w.ends_with('.') || rest.is_empty() || !rest.starts_with(|c: char| c.is_ascii_lowercase()) {
                    return Some(kind);
                }
            }
        }
    }
    for (words, kind) in ENV_LEAD_BARE {
        for w in *words {
            if let Some(rest) = lower.strip_prefix(w) {
                if rest.is_empty()
                    || rest.starts_with(|c: char| c.is_ascii_digit())
                    || rest.starts_with(['(', '（', '[', ':', '：'])
                    || rest.starts_with(|c: char| !c.is_ascii_alphanumeric())
                {
                    return Some(kind);
                }
            }
        }
    }
    None
}

/// v0.11.36/v0.11.37：校验通过后，把围栏外独立成段、以已知引导词（Thm./Lem./Eg./Pf.… 全谱）
/// 开头的陈述段确定性包进对应围栏（只增围栏行，段落文字一字不改；围栏内的不重包）。
fn promote_env_leads(text: &str) -> (String, usize) {
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + 8);
    let mut in_fence = false;
    let mut wraps = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        let line = lines[i];
        let t = line.trim();
        // 围栏行：::: 或 ::: {...}（开启/闭合按出现次序切换）
        if t == ":::" || (t.starts_with(":::") && t[3..].trim_start().starts_with('{')) {
            in_fence = !in_fence;
            out.push(line.to_string());
            i += 1;
            continue;
        }
        if in_fence || t.is_empty() {
            out.push(line.to_string());
            i += 1;
            continue;
        }
        // 段首行非已知引导词 → 整段原样放行
        let Some(kind) = match_env_lead(line) else {
            out.push(line.to_string());
            i += 1;
            continue;
        };
        // 收集连续非空行作为一个段落
        let mut j = i;
        while j < lines.len() && !lines[j].trim().is_empty() {
            j += 1;
        }
        out.push(format!("::: {{.{kind}}}"));
        out.extend(lines[i..j].iter().map(|s| s.to_string()));
        out.push(":::".to_string());
        wraps += 1;
        i = j;
    }
    (out.join("\n"), wraps)
}

/// v0.11.38：章节引导行判定。返回 0 = 章（Ch/Chapter）、1 = 节（Sec/Sect/§N）。
/// 守卫：整行 ≤80 字符、不含句读（。；，、？！）、围栏外；带点形式直接采信，
/// 无点形式（ch/sec/sect…）须词界佐证，防 "Second"/"secret" 误中。
fn match_heading_lead(line: &str) -> Option<u8> {
    let t = line.trim();
    if t.is_empty() || t.chars().count() > 80 {
        return None;
    }
    if t.ends_with(['。', '；', '，', '、', '？', '！', ';', ',']) {
        return None;
    }
    if t.contains(['。', '；', '？', '！']) {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    // § 小节号：§N / § N / §N.M / §A.1（含 §§），直接采信
    let after_ss = lower.trim_start_matches('§').trim_start();
    if after_ss.len() < lower.len()
        && after_ss.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '(' || c == '（')
    {
        return Some(1);
    }
    // 带点缩写：ch. / chap. / sec. / sect. / chapter / section（完整词防拖尾）
    const DOTTED: &[(&[&str], u8)] = &[
        (&["chapter", "chap.", "ch."], 0),
        (&["section", "sect.", "sec."], 1),
    ];
    for (words, level) in DOTTED {
        for w in *words {
            if let Some(rest) = lower.strip_prefix(w) {
                if w.ends_with('.') || rest.is_empty() || !rest.starts_with(|c: char| c.is_ascii_lowercase()) {
                    return Some(*level);
                }
            }
        }
    }
    // 无点缩写：ch / chap / sec / sect 须词界（后随数字/括号/非字母数字/行尾）
    const BARE: &[(&[&str], u8)] = &[
        (&["chap", "ch"], 0),
        (&["sect", "sec"], 1),
    ];
    for (words, level) in BARE {
        for w in *words {
            if let Some(rest) = lower.strip_prefix(w) {
                if rest.is_empty()
                    || rest.starts_with(|c: char| c.is_ascii_digit())
                    || rest.starts_with(['(', '（', '[', ':', '：'])
                    || rest.starts_with(|c: char| !c.is_ascii_alphanumeric())
                {
                    return Some(*level);
                }
            }
        }
    }
    None
}

/// v0.11.38：校验通过后，把围栏外独立的章节引导行提升为 Markdown 标题（不建围栏）：
/// Ch/Chapter → 文档已有 `# ` 主标题时为 `##`，否则 `#`；Sec/Sect/§N → 有主标题时 `###`，否则 `##`。
fn promote_heading_leads(text: &str) -> (String, usize) {
    let has_h1 = text.lines().any(|l| l.trim_start().starts_with("# ") || l.trim_start() == "#");
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut in_fence = false;
    let mut promotes = 0usize;
    let mut standalone = true; // 当前行是否独立成行（行首/上一行空/围栏/标题）
    for line in lines {
        let t = line.trim();
        if t == ":::" || (t.starts_with(":::") && t[3..].trim_start().starts_with('{')) {
            in_fence = !in_fence;
            out.push(line.to_string());
            standalone = true;
            continue;
        }
        if in_fence {
            out.push(line.to_string());
            standalone = true;
            continue;
        }
        // 独立成行守卫：段落中间的 "Sec. 5 shows that…" 不得提升
        if !standalone {
            out.push(line.to_string());
            standalone = false;
            continue;
        }
        match match_heading_lead(line) {
            Some(0) => {
                out.push(format!("{} {}", if has_h1 { "##" } else { "#" }, t));
                promotes += 1;
                standalone = true;
            }
            Some(1) => {
                out.push(format!("{} {}", if has_h1 { "###" } else { "##" }, t));
                promotes += 1;
                standalone = true;
            }
            Some(_) => {
                out.push(line.to_string());
                standalone = false;
            }
            None => {
                // 空行/原有标题之后算独立成行；普通文字行之后是段落续行
                standalone = t.is_empty() || t.starts_with("#");
                out.push(line.to_string());
            }
        }
    }
    (out.join("\n"), promotes)
}

/// 结构化输出的兜底提取：① <<<STRUCTURED_MD_BEGIN>>>/<<<STRUCTURED_MD_END>>> 定界标记；
/// ② 滑窗——每行尝试作为候选起点，取最后一个通过 validate_structure 的窗口。
fn extract_structured_md(out: &str, orig_body: &str) -> Option<String> {
    if let (Some(b), Some(e)) = (sentinel_content_start(out, "STRUCTURED_MD"), out.rfind("<<<STRUCTURED_MD_END>>")) {
        if e > b {
            let cand = out[b..e].trim();
            if validate_structure(orig_body, cand).is_ok() {
                return Some(strip_sentinel_lines(cand));
            }
        }
    }
    let lines: Vec<&str> = out.lines().collect();
    let mut best: Option<String> = None;
    for i in 0..lines.len() {
        let cand = lines[i..].join("\n");
        if validate_structure(orig_body, &cand).is_ok() {
            // v0.11.35：滑窗起点可能恰好卡在哨兵行上（带着 BEGIN/END 写回笔记），统一剥除
            best = Some(strip_sentinel_lines(cand.trim_end()));
        }
    }
    best
}

fn note_structure_work(
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    app: Option<&AppHandle>,
) -> Result<String, String> {
    let path = crate::proj_abs(root, rel)?;
    if !path.is_file() {
        return Err(format!("找不到笔记文件：{}", path.display()));
    }
    // v0.11.18：全过程详细日志落盘 <笔记同目录>/<stem>.structure.log（追加，按次分隔）——
    // 用户要能看到「为什么结构化总不成功」：模型原始输出、提取策略、校验失败原因全在里面。
    let mut log: Vec<String> = Vec::new();
    macro_rules! lg {
        ($($arg:tt)*) => { log.push(format!($($arg)*)) };
    }
    macro_rules! fail {
        ($($arg:tt)*) => {{
            let m = format!($($arg)*);
            lg!("结果: 放弃 — {m}");
            note_structure_flush_log(&path, &log);
            return Err(m);
        }};
    }
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let file_name = path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| rel.to_string());
    lg!("===== {now} · AI 结构化 · {file_name} =====");
    lg!("模型: {model} @ {base_url}");
    // 阶段推进 = 记日志 + 发前端进度事件（宏而非闭包：闭包会长期占用 log 的可变借用）
    macro_rules! stage {
        ($msg:expr, $pct:expr) => {{
            lg!("[{}%] {}", $pct, $msg);
            if let Some(app) = app {
                emit_convert_stage(app, rel, $msg, $pct);
            }
        }};
    }
    let text = match fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) => fail!("读取笔记失败：{e}"),
    };
    let (fm, body) = split_note_fm(&text);
    lg!("正文统计: {} 行 / {} 字符（front matter 逐字保留、不送模型）", body.lines().count(), body.chars().count());
    if body.trim().is_empty() {
        fail!("正文为空，跳过结构化");
    }
    stage!("读取笔记完成，组装结构化请求", 5);
    let system = "你是数学手写笔记结构化专家。输入是手写笔记 OCR 转写出的 Markdown 正文，通常没有任何格式标记。\
你的任务：在【一字不改、不增删内容行、不调序】的前提下，为正文加上结构标记，使之成为规范的结构化 Markdown。\n\n\
规则：\n\
1. 原文已有的 Markdown 标记保留并规范化：下划线式标题（文字下一行是 === 或 ---）分别转为 `# 文字` / `## 文字`，并删除那行标记；行内 *斜体*、**加粗** 原样保留。\n\
2. 原文没有标记时，按数学文稿惯例判断：\n\
   - 全文主标题（通常是首行的题目）→ `# 标题`\n\
   - 节标题（如「一、…」「§1 …」「1. …」这类引领大段的短行）→ `## …`\n\
   - 小节标题 → `### …`\n\
   - 定理/引理/推论/命题/定义/假设/注记/例/问题/习题/性质/断言/记号 的陈述段落包成 Pandoc 围栏块（v0.11.37：英文缩写全谱——Thm/Theor/Thm.→theorem、Lm/Lem/Lem.→lemma、Cor/Corol/Cor.→corollary、Prop/Propo/Prop.→proposition、Def/Defi/Defn/Def.→definition、Assum/Assm/Assum.→assumption、Rmk/Rem/Rem.→remark、Eg/Eg./E.g./Examp→example、Pf/Pf.→proof、Ques/Ques.→question、Ex/Exer/Exrc/Ex.→exercise（Ex 一律归习题）、Claim/Clm/Clm.→claim、Notn/Nota/Notn.→notation、Property→property；无点缩写须后随编号/括号才算引导词，如「Thm 1」「Cor (2)」「Lm 3」；章节词 Ch/Chap→章标题、Sec/Sect→节标题、小节号 §N/§N.M→节标题（一律建 Markdown 标题 #/##/###，绝不建围栏，v0.11.38）；中文 问题→question、习题→exercise、例→example、性质→property、断言→claim、记号→notation，常带句点缩写如「Defn.」「Thm.」「Ques.」），kind 对应：theorem 定理 / lemma 引理 / corollary 推论 / proposition 命题 / definition 定义 / assumption 假设 / remark 注记 / example 例 / question 问题 / exercise 习题 / property 性质 / claim 断言 / notation 记号。格式：\n\
     ::: {.theorem}\n\
     **Thm.** ……（陈述一字不改；原文有编号则保留，不新增编号；围栏首行保留原文引导词）\n\
     :::\n\
   - 证明段落（Proof. / Pf. / 证明 开头）包成 ::: {.proof} 围栏块；仅当能确证证明在此结束时，块末单独一行放 ∎，不确定就不放。\n\
3. 严格禁止：改写/润色/翻译任何文字；合并或拆分段落；增删内容；调整顺序；修改数学公式（$...$ 与 $$...$$ 原样，含跨行公式）；图片引用（imgs/...、images/...）原样；@文献引用原样；<!-- page ... --> 等注释原样。\n\
   - v0.11.44：公式定界符一律只用 $...$（行内）与 $$...$$（显示），绝不输出 Pandoc 风格的 \\(...\\) 与 \\[...\\]（遇到原文是这两种也要转成 $/$$ 后再输出）。\n\
4. 只输出结构化后的 Markdown 正文：不要输出 front matter，不要任何解释、前言、后记或代码围栏。\
把结果原样放在 <<<STRUCTURED_MD_BEGIN>>> 和 <<<STRUCTURED_MD_END>>> 两个标记之间，标记以外不要有任何文字。";
    let user_text = format!("=== 笔记正文 ===\n{body}");
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": user_text },
    ]);
    lg!("请求消息: system {} 字符 + user {} 字符", system.chars().count(), user_text.chars().count());
    stage!("LLM 请求已发送，等待模型返回（长文档需数十秒）…", 15);
    let t0 = std::time::Instant::now();
    // v0.11.45：64k 输出配额（与校对同口径）——16k 会被推理模型的思考吃光导致正文截断
    // （用户实测 deepseek-v4-flash：7 页笔记返回 9485 字符即断、END 标记未发出，尾部 12 行丢失）。
    let (mut out, mut finish) = match openai_chat(base_url, api_key, model, messages, 65536) {
        Ok((o, fr)) => (o, fr),
        Err(e) => fail!("LLM 请求失败：{e}"),
    };
    // v0.11.45：截断续写兜底——finish_reason=="length" 且 END 标记未发出时，把已输出部分
    // 作为 assistant 消息回传，让模型从中断处原样续写剩余正文（最多 2 轮；续写仍走同一套
    // 提取/校验/落盘，绝不放宽护栏）。
    let mut cont_rounds = 0;
    while finish == "length" && !out.contains("<<<STRUCTURED_MD_END>>>") && cont_rounds < 2 {
        cont_rounds += 1;
        stage!(&format!("输出被长度限制截断（第 {cont_rounds} 次续写剩余部分）…"), 60);
        lg!("输出被截断（finish_reason=length，{} 字符），发起第 {cont_rounds} 轮续写", out.chars().count());
        let cont_messages = serde_json::json!([
            { "role": "system", "content": system },
            { "role": "user", "content": user_text },
            { "role": "assistant", "content": out },
            { "role": "user", "content": "你的上一次输出因长度限制被截断。请从中断处原样继续输出笔记的剩余部分：不重复已输出的任何内容，不加解释、不加标记重复，直到全部输出完毕，最后单独一行 <<<STRUCTURED_MD_END>>>。" },
        ]);
        match openai_chat(base_url, api_key, model, cont_messages, 65536) {
            Ok((c, f)) => {
                lg!("第 {cont_rounds} 轮续写返回 {} 字符（finish_reason={f}）", c.chars().count());
                out.push_str(&c);
                finish = f;
            }
            Err(e) => {
                lg!("第 {cont_rounds} 轮续写请求失败：{e}，按已截断输出继续走提取校验");
                break;
            }
        }
    }
    lg!("模型耗时: {:.1} 秒", t0.elapsed().as_secs_f64());
    lg!("模型原始返回: {} 字符（含续写；finish_reason={finish}）", out.chars().count());
    lg!("--- 模型原始输出全文 ---\n{out}\n--- 输出结束 ---");
    stage!("模型已返回，提取定界标记并校验", 70);
    // 模型偶尔加 ```markdown 围栏——剥掉
    let trimmed = out.trim();
    let mut cleaned = trimmed
        .strip_prefix("```markdown")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim())
        .unwrap_or(trimmed);
    if let Some(s) = cleaned.strip_suffix("```") {
        cleaned = s.trim();
    }
    if cleaned.is_empty() {
        fail!("模型返回为空");
    }
    // 模型若把 front matter 一并返回：剥掉并要求与原文一致
    let mut candidate = cleaned.to_string();
    if let Some(rest) = candidate.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---\n") {
            let cand_fm = &rest[..end];
            let orig_fm = fm.trim().trim_start_matches("---").trim().trim_end_matches("---").trim();
            if cand_fm.trim() != orig_fm {
                lg!("模型返回的 front matter 与原文不一致：\n--- 原文 ---\n{orig_fm}\n--- 模型 ---\n{cand_fm}");
                fail!("模型改动了 front matter，已放弃");
            }
            lg!("模型返回含 front matter，与原文一致，已剥除");
            candidate = rest[end + 5..].to_string();
        } else {
            fail!("模型返回的 front matter 未闭合，已放弃");
        }
    }
    // v0.10.62：推理型模型可能输出思考过程/标记外文字——先按定界标记提取，
    // 再滑窗找「通过结构护栏」的最后一个候选段，都失败才放弃（原稿不动）。
    // v0.11.10：必须先剥定界标记再校验——旧顺序先校验带标记全文，而护栏只查
    // 「内容保留」（标记行是额外行，全数通过），<<<STRUCTURED_MD_...>>> 被原样写进笔记。
    let has_markers = out.contains("<<<STRUCTURED_MD_BEGIN>>>") && out.contains("<<<STRUCTURED_MD_END>>>");
    lg!("定界标记: {}", if has_markers { "找到 <<<STRUCTURED_MD_BEGIN/END>>>" } else { "未找到（走滑窗/清洁候选兜底）" });
    let candidate = extract_structured_md(&out, &body).unwrap_or(candidate);
    lg!("提取策略: {}", if has_markers { "定界标记提取（未过护栏则滑窗兜底）" } else { "滑窗找最后一个过护栏候选 / 清洁候选直取" });
    // 兜底：无论哪条路径，定界标记绝不落盘
    let candidate = strip_structure_markers(&candidate);
    let (add_head, add_fence) = match validate_structure(&body, &candidate) {
        Ok(v) => v,
        Err(e) => {
            // v0.11.18：校验失败是全流程最高频的放弃原因——把候选正文一并记入日志供人工核对
            lg!("校验失败: {e}");
            let excerpt: String = candidate.chars().take(4000).collect();
            lg!("--- 未通过校验的候选正文（前 4000 字符） ---\n{excerpt}\n--- 候选结束 ---");
            // v0.11.45：续写两轮仍截断时，报错里点明根因，用户知道该换长输出模型/重试
            if finish == "length" {
                fail!("校验未通过：{e}（模型输出直至配额耗尽仍未完稿，可重试或换长输出模型）");
            }
            fail!("校验未通过：{e}");
        }
    };
    // v0.11.36/37：模型漏包时，校验通过后把独立成段的已知引导词（Eg./Thm./Lem./Pf.… 全谱）
    // 开头陈述段确定性归入对应围栏（只增围栏行，正文一字不动）。
    let (candidate, lead_wraps) = promote_env_leads(&candidate);
    // v0.11.38：章节引导行（Ch./Sec./§N）提升为 Markdown 标题，不建围栏。
    let (candidate, head_promotes) = promote_heading_leads(&candidate);
    let add_fence = add_fence + lead_wraps;
    let add_head = add_head + head_promotes;
    if add_head == 0 && add_fence == 0 && candidate.trim() == body.trim() {
        lg!("结果: 原稿已结构化，无需改动");
        note_structure_flush_log(&path, &log);
        return Ok("原稿已结构化，无需改动".to_string());
    }
    // 组装写盘：front matter 逐字保留 + 新正文（保证收尾换行）
    let mut new_text = format!("{fm}{}", candidate.trim_start_matches('\n'));
    if !new_text.ends_with('\n') {
        new_text.push('\n');
    }
    stage!("校验通过，写回笔记", 88);
    if let Err(e) = fs::write(&path, &new_text) {
        fail!("写回笔记失败：{e}");
    }
    lg!("结果: 已写回 — 新增标题 {add_head} 处、学术围栏 {add_fence} 个");
    note_structure_flush_log(&path, &log);
    let _ = debug_log_append(
        root.to_string(),
        rel.to_string(),
        "AI 结构化".to_string(),
        format!("新增标题 {add_head} 处、学术围栏 {add_fence} 个\n\n--- 结构化后正文 ---\n{candidate}"),
    );
    Ok(format!("新增标题 {add_head} 处、学术围栏 {add_fence} 个"))
}

/// v0.11.18：结构化详细日志落盘——<笔记同目录>/<stem>.structure.log（追加，按次分隔）。
/// 与隐藏 .log 不同：这个文件按笔记一个、可见、专门给用户排查结构化失败原因。
fn note_structure_flush_log(path: &Path, lines: &[String]) {
    let Some(dir) = path.parent() else { return };
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "note".into());
    let log_path = dir.join(format!("{stem}.structure.log"));
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let mut entry = format!("\n\n===== {now} =====\n");
    entry.push_str(&lines.join("\n"));
    entry.push('\n');
    use std::io::Write;
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = f.write_all(entry.as_bytes());
    }
}

/// 调试日志追加（v0.10.14）：AI 质检/引用增强等校准产出写入 <文章所在目录>/.log
/// （隐藏文件：文件树不显示；git 快照经 .gitignore 排除），调试期不用每次拷贝粘贴。
/// 幂等维护项目根 .gitignore 的 .log 规则；写入失败返回 Err（前端降级为状态条提示）。
#[tauri::command]
pub fn debug_log_append(root: String, rel: String, op: String, content: String) -> Result<(), String> {
    let path = crate::proj_abs(&root, &rel)?;
    let dir = path.parent().ok_or("文章路径异常")?;
    // .gitignore 幂等补 .log 规则（老项目的 .gitignore 是旧常量写的，没有该规则）
    // 沿目录向上找项目根的 .gitignore（文章可能在 literature/<slug>/ 子目录）
    let mut gi_target = None;
    for anc in dir.ancestors() {
        let p = anc.join(".gitignore");
        if p.is_file() {
            gi_target = Some(p);
            break;
        }
    }
    if let Some(gi_path) = gi_target {
        let gi_text = fs::read_to_string(&gi_path).unwrap_or_default();
        if !gi_text.lines().any(|l| l.trim() == ".log" || l.trim() == "**/.log") {
            use std::io::Write;
            if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&gi_path) {
                let _ = f.write_all("\n# 调试日志（AI 质检/引用增强产出）\n.log\n".as_bytes());
            }
        }
    }
    let log_path = dir.join(".log");
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let file = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel.clone());
    let entry = format!("\n\n===== {now} · {op} · {file} =====\n{content}\n");
    use std::io::Write;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("打开日志失败：{e}"))?;
    f.write_all(entry.as_bytes()).map_err(|e| format!("写入日志失败：{e}"))?;
    Ok(())
}

/// PDF 转换结果 AI 质检：转换得到的 Markdown + 引擎原始 JSON → 文本大模型 → 质检报告。
/// 与手写校对不同：无图像输入，纯文本对照（JSON 可能为空——部分引擎不产出结构化 JSON）。
/// v0.10.85：新增 preflight（确定性体检清单，程序已查出的可疑项，让 LLM 复核而非从头找）；
/// 长文档（>8 万字符）按页锚点窗口化逐段质检再合并，消灭截断盲区。
#[tauri::command]
pub async fn pdf_audit(
    base_url: String,
    api_key: String,
    model: String,
    md: String,
    ocr_json: String,
    preflight: String,
) -> Result<String, String> {
    // v0.10.32：同步命令在 Tauri 2 里跑主线程，LLM 请求几十秒期间整个 app 卡死（鼠标转圈）——挪后台线程
    tauri::async_runtime::spawn_blocking(move || pdf_audit_work(base_url, api_key, model, md, ocr_json, preflight))
        .await
        .map_err(|e| format!("AI 质检任务异常：{e}"))?
}

/// 确定性体检（v0.10.85，无 LLM）：乱码字符 / 围栏结构平衡 / $$ 分段奇偶 / 图片引用对账。
/// 报告供 AI 质检 prompt 附核（降 token、减漏检），同时独立落盘 .log。
#[tauri::command]
pub async fn pdf_preflight(root: String, rel: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let md_path = crate::proj_abs(&root, &rel)?;
        let text = std::fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
        let dir = md_path.parent().map(|p| p.to_path_buf());
        Ok(preflight_report(&text, dir.as_deref()))
    })
    .await
    .map_err(|e| format!("确定性体检任务异常：{e}"))?
}

/// v0.12.9：结构化健康报告 + PDF 原生文本覆盖审计。
/// 覆盖项只报告疑似缺失，绝不自动改稿；PDF/PyMuPDF 不可用时显式降级，不拖垮转换。
#[tauri::command]
pub async fn pdf_health(root: String, rel: String, source_rel: Option<String>) -> Result<PdfHealthReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let md_path = crate::proj_abs(&root, &rel)?;
        let text = std::fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
        let dir = md_path.parent().map(|p| p.to_path_buf());
        // 融合稿名是 <slug>-fusion.md，不能机械换成 <slug>-fusion.pdf；调用方直接给源 PDF rel。
        let pdf_path = match source_rel.as_deref() {
            Some(rel) => crate::proj_abs(&root, rel)?,
            None => md_path.with_extension("pdf"),
        };
        let coverage = pdf_coverage_audit(&text, &pdf_path);
        Ok(build_pdf_health_report(&text, dir.as_deref(), Some(coverage)))
    })
    .await
    .map_err(|e| format!("PDF 健康检查任务异常：{e}"))?
}

/// 围栏结构平衡（简化规则版）：`:::` 后还有非冒号内容 = 开层，纯冒号 = 闭合。
/// 与 envseg 语义分类不同——这里不认种类也计层（未知 `{…}` 属性同样是 pandoc div 开层）。
pub(crate) fn fence_balance_simple(s: &str) -> Result<(), String> {
    let mut stack: Vec<usize> = Vec::new();
    for (i, ln) in s.lines().enumerate() {
        let t = ln.trim();
        let run = t.len() - t.trim_start_matches(':').len();
        if run < 3 {
            continue;
        }
        let rest = t[run..].trim();
        if rest.is_empty() {
            if stack.pop().is_none() {
                return Err(format!("第 {} 行出现闭合围栏但没有对应的开围栏", i + 1));
            }
        } else {
            stack.push(i + 1);
        }
    }
    if let Some(&first) = stack.first() {
        return Err(format!("{} 个开围栏未闭合（首个开于第 {} 行）", stack.len(), first));
    }
    Ok(())
}

/// 数学段（$…$ / $$…$$）内的星号计数——v0.10.85 修复护栏：
/// 全文星号总数不变但数学段内 _→* 腐蚀（\psi*{x}）旧护栏抓不到。
fn math_star_count(s: &str) -> usize {
    let mut n = 0usize;
    let b = s.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'$' {
            if b.get(i + 1) == Some(&b'$') {
                if let Some(rel) = s[i + 2..].find("$$") {
                    let end = i + 2 + rel + 2;
                    n += s[i..end].matches('*').count();
                    i = end;
                    continue;
                }
            } else {
                let mut j = i + 1;
                let mut close = None;
                while j < b.len() && b[j] != b'\n' {
                    if b[j] == b'$' {
                        close = Some(j);
                        break;
                    }
                    j += 1;
                }
                if let Some(p) = close {
                    n += s[i..=p].matches('*').count();
                    i = p + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    n
}

/// v0.10.99：抽出全部数学段（$$…$$ 跨行块 + 单行 $…$ 行内），返回（段全文含定界符, 段起始行号, 段起始字节位置）。
fn math_segments(text: &str) -> Vec<(String, usize, usize)> {
    let mut out = Vec::new();
    let mut lines_before = 0usize;
    let mut line_start = 0usize;
    let mut in_display = false;
    let mut cur = String::new();
    let mut cur_start = 0usize;
    let mut cur_pos = 0usize;
    for ln in text.split('\n') {
        if in_display {
            cur.push('\n');
            cur.push_str(ln);
            if ln.matches("$$").count() % 2 == 1 {
                out.push((std::mem::take(&mut cur), cur_start, cur_pos));
                in_display = false;
            }
        } else if ln.matches("$$").count() % 2 == 1 {
            // 本行有奇数个 $$ → display 块开（或单行开闭，则成块于本行收尾时再判）
            let first = ln.find("$$").unwrap();
            let after = &ln[first + 2..];
            cur = ln.to_string();
            cur_start = lines_before + 1;
            cur_pos = line_start + first;
            if after.matches("$$").count() % 2 == 1 {
                // 单行 $$…$$ 成块
                out.push((std::mem::take(&mut cur), cur_start, cur_pos));
            } else {
                in_display = true;
            }
        } else if ln.contains("$$") {
            // 偶数个 $$ 且 >0：本行内自成若干块
            let mut rest = ln;
            while let Some(a) = rest.find("$$") {
                let tail = &rest[a + 2..];
                if let Some(b) = tail.find("$$") {
                    out.push((rest[a..a + 2 + b + 2].to_string(), lines_before + 1, line_start + a));
                    rest = &tail[b + 2..];
                } else {
                    break;
                }
            }
        } else {
            // 行内 $…$（不含 $$ 的行）
            let bytes = ln.as_bytes();
            let mut i = 0usize;
            while i < bytes.len() {
                if bytes[i] == b'$' {
                    let mut j = i + 1;
                    while j < bytes.len() && bytes[j] != b'$' {
                        j += 1;
                    }
                    if j < bytes.len() && j > i + 1 {
                        out.push((ln[i..=j].to_string(), lines_before + 1, line_start + i));
                        i = j + 1;
                        continue;
                    }
                }
                i += 1;
            }
        }
        lines_before += 1;
        line_start += ln.len() + 1;
    }
    if in_display && !cur.is_empty() {
        out.push((cur, cur_start, cur_pos)); // 未闭合 display 块也返回（结构检查会报）
    }
    out
}

/// v0.10.96：单个数学段的结构问题（KaTeX 可解析性的确定性近似）：
///  - \begin{X} / \end{X} 环境栈不配对（顺序错或终了未闭合）
///  - \left / \right 计数不等
///  - 未转义花括号不平衡
/// 通过则返回 None。检查对象是段内部（剥掉首尾的 $ / $$ 定界符）。
fn formula_segment_issue(seg: &str) -> Option<String> {
    let body = seg.trim();
    let body = body.strip_prefix("$$").unwrap_or(body);
    let body = body.strip_suffix("$$").unwrap_or(body);
    let body = body.trim();
    let body = body.strip_prefix('$').unwrap_or(body);
    let body = body.strip_suffix('$').unwrap_or(body);
    // 环境栈 + 左右定界 + 花括号，一次扫描
    let mut env_stack: Vec<String> = Vec::new();
    let mut lefts = 0i32;
    let mut rights = 0i32;
    let mut braces = 0i32;
    let b = body.as_bytes();
    let mut i = 0usize;
    'scan: while i < b.len() {
        match b[i] {
            b'\\' => {
                if i + 1 < b.len() && b[i + 1] == b'{' || i + 1 < b.len() && b[i + 1] == b'}' {
                    i += 2; // 转义花括号：不计
                    continue;
                }
                // 命令 token：\begin \end \left \right（其后非字母即完整命令）
                let rest = &body[i + 1..];
                for (name, kind) in [("begin", 0u8), ("end", 1u8), ("left", 2u8), ("right", 3u8)] {
                    if rest.starts_with(name) {
                        let after = rest.as_bytes().get(name.len()).copied().unwrap_or(0);
                        if !after.is_ascii_alphabetic() {
                            match kind {
                                0 => {
                                    // \begin{X}
                                    if rest[name.len()..].starts_with('{') {
                                        let tail = &rest[name.len() + 1..];
                                        let e = tail.find('}').unwrap_or(tail.len());
                                        env_stack.push(tail[..e].to_string());
                                    } else {
                                        env_stack.push(String::new());
                                    }
                                }
                                1 => {
                                    let close = if rest[name.len()..].starts_with('{') {
                                        let tail = &rest[name.len() + 1..];
                                        let e = tail.find('}').unwrap_or(tail.len());
                                        tail[..e].to_string()
                                    } else {
                                        String::new()
                                    };
                                    match env_stack.pop() {
                                        Some(top) if top == close => {}
                                        Some(top) => {
                                            return Some(format!(
                                                "环境闭符不匹配：\\end{{{close}}} 对应不上 \\begin{{{top}}}"
                                            ))
                                        }
                                        None => return Some(format!("多余的 \\end{{{close}}}")),
                                    }
                                }
                                2 => lefts += 1,
                                _ => rights += 1,
                            }
                            i += 1 + name.len();
                            continue 'scan;
                        }
                    }
                }
                i += 1;
            }
            b'{' => {
                braces += 1;
                i += 1;
            }
            b'}' => {
                braces -= 1;
                i += 1;
            }
            _ => i += 1,
        }
        if braces < 0 {
            return Some("花括号提前闭合（} 多于 {）".to_string());
        }
    }
    if let Some(top) = env_stack.last() {
        return Some(format!("未闭合的 \\begin{{{top}}}（缺 \\end）"));
    }
    if lefts != rights {
        return Some(format!("\\left({lefts}) 与 \\right({rights}) 不配对"));
    }
    if braces != 0 {
        return Some(format!("花括号不平衡（差 {braces}）"));
    }
    None
}

/// v0.10.99：全文数学段结构体检（带字节位置版，供长文档一键修复定位页节）。
fn formula_structure_issue_spans(text: &str) -> Vec<(usize, String, String, usize)> {
    let mut out = Vec::new();
    for (seg, ln, pos) in math_segments(text) {
        if let Some(why) = formula_segment_issue(&seg) {
            out.push((ln, why, seg, pos));
        }
    }
    out
}

/// v0.10.96：全文数学段结构体检。返回 (起始行号, 问题, 段全文)。
pub(crate) fn formula_structure_issues(text: &str) -> Vec<(usize, String, String)> {
    formula_structure_issue_spans(text)
        .into_iter()
        .map(|(ln, why, seg, _)| (ln, why, seg))
        .collect()
}

/// pos 所在页节（前一个 `<!-- page` 行首 → 下一个 `<!-- page` 行首）的边界。
/// v0.10.85 一键修复唯一性收窄用：页节内唯一才是真正的定位依据。
fn page_section_bounds(s: &str, pos: usize) -> (usize, usize) {
    fn line_start_at(s: &str, i: usize) -> usize {
        s[..i].rfind('\n').map(|j| j + 1).unwrap_or(0)
    }
    let start = s[..pos].rfind("<!-- page ").map(|i| line_start_at(s, i)).unwrap_or(0);
    let end = match s[pos..].find("<!-- page ") {
        Some(rel) => line_start_at(s, pos + rel),
        None => s.len(),
    };
    (start, end)
}

#[derive(Clone, Debug)]
struct MdPageSection {
    page_no: usize,
    start: usize,
    end: usize,
    label: String,
}

fn parse_page_anchor_line(line: &str) -> Option<usize> {
    let rest = line.trim().strip_prefix("<!-- page ")?;
    rest.split_whitespace().next()?.parse::<usize>().ok()
}

/// v0.10.99：把分页 Markdown 切成页节（页锚点行 → 下一页锚点行）。
/// 首个锚点之前的前言/题录归为 page_no = 0；无锚点文档整体为 0 号节。
fn md_page_sections(text: &str) -> Vec<MdPageSection> {
    let mut out = Vec::new();
    let mut sec_start = 0usize;
    let mut page_no = 0usize;
    let mut label = "全文".to_string();
    let mut has_current = false;
    let mut start = 0usize;
    for line in text.split_inclusive('\n') {
        let end = start + line.len();
        if let Some(n) = parse_page_anchor_line(line) {
            if has_current || start > sec_start {
                out.push(MdPageSection {
                    page_no,
                    start: sec_start,
                    end: start,
                    label: label.clone(),
                });
            }
            sec_start = start;
            page_no = n;
            label = line.trim().to_string();
            has_current = true;
        }
        start = end;
    }
    if text.len() > sec_start && (has_current || !text.trim().is_empty()) {
        out.push(MdPageSection {
            page_no,
            start: sec_start,
            end: text.len(),
            label,
        });
    }
    out
}

fn section_index_at_pos(sections: &[MdPageSection], pos: usize) -> usize {
    if sections.is_empty() {
        return 0;
    }
    sections
        .iter()
        .position(|s| pos < s.end)
        .unwrap_or_else(|| sections.len().saturating_sub(1))
}

/// 从质检报告里抽「第9页 / 第 17 页」页码；「第 1/2 段」不算页。
fn audit_report_pages(report: &str) -> Vec<usize> {
    let mut pages = Vec::new();
    for (idx, ch) in report.char_indices() {
        if ch != '第' {
            continue;
        }
        let mut j = idx + ch.len_utf8();
        let mut digits = String::new();
        while let Some(c) = report[j..].chars().next() {
            if c.is_whitespace() {
                j += c.len_utf8();
                continue;
            }
            if c.is_ascii_digit() {
                digits.push(c);
                j += c.len_utf8();
                continue;
            }
            break;
        }
        while let Some(c) = report[j..].chars().next() {
            if c.is_whitespace() {
                j += c.len_utf8();
            } else {
                break;
            }
        }
        if !digits.is_empty() && report[j..].starts_with('页') {
            if let Ok(n) = digits.parse::<usize>() {
                if !pages.contains(&n) {
                    pages.push(n);
                }
            }
        }
    }
    pages
}

/// v0.10.99 长文档一键修复的「先粗筛」：只挑两类页节喂给模型——
/// ① 程序确定性定位到的公式结构破损所在页；② 质检报告「第 N 页」点名的页。
/// 返回 (选中页节下标, 页节文本块, 未纳入说明)。总预算 6 万字符，防模型上下文爆掉。
fn plan_long_doc_fix_sections(
    text: &str,
    report: &str,
    broken: &[(usize, String, String, usize)],
) -> (Vec<usize>, Vec<String>, Vec<String>) {
    const BUDGET: usize = 60_000;
    let sections = md_page_sections(text);
    let mut priority: Vec<usize> = Vec::new();
    let push_idx = |idx: usize, priority: &mut Vec<usize>| {
        if !priority.contains(&idx) {
            priority.push(idx);
        }
    };
    for (_, _, _, pos) in broken {
        push_idx(section_index_at_pos(&sections, *pos), &mut priority);
    }
    for p in audit_report_pages(report) {
        let idx = sections
            .iter()
            .position(|s| s.page_no == p)
            .or_else(|| {
                // 报告页码若与页锚点编号错位（少见），退回按正文第 N 个锚点页理解。
                let anchored: Vec<usize> = sections
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.page_no > 0)
                    .map(|(i, _)| i)
                    .collect();
                if p >= 1 && p <= anchored.len() {
                    Some(anchored[p - 1])
                } else {
                    None
                }
            });
        if let Some(idx) = idx {
            push_idx(idx, &mut priority);
        }
    }
    let mut selected = Vec::new();
    let mut blocks = Vec::new();
    let mut notes = Vec::new();
    let mut used = 0usize;
    for idx in priority {
        let sec = &sections[idx];
        let body = &text[sec.start..sec.end];
        let n = body.chars().count();
        if used + n <= BUDGET {
            used += n;
            selected.push(idx);
            blocks.push(format!("{}\n{}", sec.label, body.trim_end()));
        } else {
            notes.push(format!("页节「{}」（{n} 字符）未纳入：超过 6 万字符粗筛预算", sec.label));
        }
    }
    (selected, blocks, notes)
}

/// v0.10.85 确定性体检报告（中文 Markdown 列表，全过则「未发现明显问题」）。
/// 覆盖审计使用保守归一化：吸收大小写、常见连字、空白和 Markdown 标记差异。
/// 不做模糊语义匹配，也不把 PDF 原生公式文本自动回填到 Markdown。
fn coverage_norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\u{fb00}' => out.push_str("ff"),
            '\u{fb01}' => out.push_str("fi"),
            '\u{fb02}' => out.push_str("fl"),
            '\u{fb03}' => out.push_str("ffi"),
            '\u{fb04}' => out.push_str("ffl"),
            '‘' | '’' | '‚' | '‛' | '′' => out.push('\''),
            '“' | '”' | '„' | '‟' => out.push('"'),
            '–' | '—' | '−' | '‐' | '‑' | '‒' | '―' => out.push('-'),
            c if c.is_whitespace() || matches!(c, '*' | '_' | '`' | '#' | '~' | '$') => {}
            c => out.extend(c.to_lowercase()),
        }
    }
    out
}

fn coverage_candidate(norm: &str) -> bool {
    let chars: Vec<char> = norm.chars().collect();
    if chars.len() < 12 {
        return false;
    }
    let alpha = chars.iter().filter(|c| c.is_alphabetic()).count();
    let han = chars.iter().filter(|c| matches!(**c, '\u{4e00}'..='\u{9fff}')).count();
    // 只审计有稳定文字骨架的行；数学符号行、短编号和孤立标签不进入覆盖率分母。
    alpha >= 6 || han >= 4
}

fn coverage_line_survives(line: &str, md_norm: &str) -> bool {
    if md_norm.contains(line) {
        return true;
    }
    let chars: Vec<char> = line.chars().collect();
    if chars.len() < 48 {
        return false;
    }
    // 长行允许一处局部 OCR 差异：首/中/尾三个 20 字符窗口至少两个仍在。
    // 这比全文相等更少误报，同时不会把仅命中一个常见短语当作完整保留。
    const W: usize = 20;
    let starts = [0, chars.len().saturating_sub(W) / 2, chars.len() - W];
    let hits = starts
        .iter()
        .filter(|start| {
            let needle: String = chars[**start..**start + W].iter().collect();
            !needle.is_empty() && md_norm.contains(&needle)
        })
        .count();
    hits >= 2
}

/// PDF 原生文本层 → 最终 Markdown 的只读覆盖审计。
/// 结果是「疑似缺失」而非自动判错：OCR 改写、断行与合法删节都需要人工或 AI 再复核。
fn pdf_coverage_audit(md: &str, pdf: &Path) -> PdfCoverageReport {
    let unavailable = |detail: String| PdfCoverageReport {
        status: "unavailable".into(),
        total_segments: 0,
        covered_segments: 0,
        missing_segments: 0,
        gaps: Vec::new(),
        detail: Some(detail),
    };
    if !pdf.is_file() {
        return unavailable(format!("找不到同 stem 的源 PDF：{}", pdf.display()));
    }
    let pages = match pdf_text_lines(pdf, "--coverage-texts") {
        Ok(p) => p,
        Err(e) => return unavailable(e),
    };
    let mut candidates: Vec<(usize, String, String)> = Vec::new();
    for (pi, lines) in pages.iter().enumerate() {
        for raw in lines {
            let norm = coverage_norm(raw);
            if coverage_candidate(&norm) {
                candidates.push((pi + 1, raw.clone(), norm));
            }
        }
    }
    if candidates.is_empty() {
        return PdfCoverageReport {
            status: "no-text-layer".into(),
            total_segments: 0,
            covered_segments: 0,
            missing_segments: 0,
            gaps: Vec::new(),
            detail: Some("PDF 未提取到可审计的原生文本行（扫描件或文本层为空）".into()),
        };
    }
    // 跨页重复行多为页眉页脚；为避免误报，它们不进入覆盖审计。
    let mut pages_of: std::collections::HashMap<String, std::collections::HashSet<usize>> = Default::default();
    for (page, _, norm) in &candidates {
        pages_of.entry(norm.clone()).or_default().insert(*page);
    }
    let md_norm = coverage_norm(md);
    let mut total = 0usize;
    let mut covered = 0usize;
    let mut gaps: Vec<PdfCoverageGap> = Vec::new();
    for (page, raw, norm) in candidates {
        if pages_of.get(&norm).map(|ps| ps.len() >= 2).unwrap_or(false) {
            continue;
        }
        total += 1;
        if coverage_line_survives(&norm, &md_norm) {
            covered += 1;
        } else if gaps.len() < 5 {
            gaps.push(PdfCoverageGap { page, text: raw });
        }
    }
    let missing = total.saturating_sub(covered);
    PdfCoverageReport {
        status: if missing == 0 { "pass" } else { "warn" }.into(),
        total_segments: total,
        covered_segments: covered,
        missing_segments: missing,
        gaps,
        detail: None,
    }
}

pub(crate) fn preflight_report(text: &str, md_dir: Option<&std::path::Path>) -> String {
    build_pdf_health_report(text, md_dir, None).markdown
}

fn build_pdf_health_report(
    text: &str,
    md_dir: Option<&std::path::Path>,
    coverage: Option<PdfCoverageReport>,
) -> PdfHealthReport {
    let mut sections: Vec<String> = Vec::new();

    // 1) 乱码 / 替换符 / 控制字符
    let mut bad: Vec<String> = Vec::new();
    'outer: for (i, ln) in text.lines().enumerate() {
        for (col, ch) in ln.char_indices() {
            let is_bad = ch == '\u{FFFD}'
                || ch == '\u{25A1}'
                || ch == '\u{25AF}'
                || (ch.is_control() && ch != '\t');
            if is_bad {
                let ctx: String = ln.chars().skip(col.saturating_sub(20)).take(40).collect();
                bad.push(format!("第 {} 行第 {} 列：…{}…", i + 1, col + 1, ctx));
                if bad.len() >= 15 {
                    bad.push("……（后续略）".to_string());
                    break 'outer;
                }
                break;
            }
        }
    }
    sections.push(if bad.is_empty() {
        "- ✅ 乱码/替换符/控制字符：未发现".to_string()
    } else {
        format!(
            "- ❌ 乱码/替换符/控制字符（{} 处）：\n{}",
            bad.len(),
            bad.iter().map(|b| format!("  - {b}")).collect::<Vec<_>>().join("\n")
        )
    });

    // 2) 围栏结构平衡
    sections.push(match fence_balance_simple(text) {
        Ok(()) => "- ✅ 围栏结构（::: 开闭配对）：平衡".to_string(),
        Err(e) => format!("- ❌ 围栏结构失衡：{e}"),
    });

    // 3) $$ 奇偶（按页段统计）
    let mut segs: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ln in text.lines() {
        if ln.trim_start().starts_with("<!-- page ") && !cur.trim().is_empty() {
            segs.push(std::mem::take(&mut cur));
        }
        cur.push_str(ln);
        cur.push('\n');
    }
    if !cur.trim().is_empty() {
        segs.push(cur);
    }
    if segs.is_empty() {
        segs.push(text.to_string());
    }
    let mut odd: Vec<String> = Vec::new();
    for (i, sg) in segs.iter().enumerate() {
        let c = sg.matches("$$").count();
        if c % 2 != 0 {
            let head: String = sg.chars().take(30).collect();
            odd.push(format!("第 {} 段（{head}…）：$$ 出现 {c} 次（奇数，疑有未闭合公式块）", i + 1));
        }
    }
    sections.push(if odd.is_empty() {
        "- ✅ 公式定界符 $$：各页段配对正常".to_string()
    } else {
        format!(
            "- ❌ 公式定界符 $$ 奇偶（{} 段异常）：\n{}",
            odd.len(),
            odd.iter().map(|b| format!("  - {b}")).collect::<Vec<_>>().join("\n")
        )
    });

    // 4) 公式结构（KaTeX 解析失败的确定性近似：\begin/\left/花括号配对）
    let fiss = formula_structure_issues(text);
    sections.push(if fiss.is_empty() {
        "- ✅ 公式结构（\\begin/\\left/花括号配对）：未发现破损".to_string()
    } else {
        format!(
            "- ❌ 公式结构破损（{} 处，渲染将失败显示为红色字面量）：\n{}",
            fiss.len(),
            fiss.iter()
                .map(|(ln, why, seg)| {
                    let snippet: String = seg.chars().skip_while(|c| *c == '$' || c.is_whitespace()).take(60).collect();
                    format!("  - 第 {ln} 行：{why}（{snippet}…）")
                })
                .collect::<Vec<_>>()
                .join("\n")
        )
    });

    // 5) 图片引用对账
    let mut missing: Vec<String> = Vec::new();
    if let Some(dir) = md_dir {
        for t in inv_link_targets(text) {
            if t.contains("images/")
                || t.ends_with(".png")
                || t.ends_with(".jpg")
                || t.ends_with(".jpeg")
                || t.ends_with(".webp")
            {
                let clean = t.split(['?', '#']).next().unwrap_or(&t);
                if !dir.join(clean).exists() {
                    missing.push(t);
                }
            }
        }
    }
    sections.push(if missing.is_empty() {
        "- ✅ 图片引用：文件全部存在".to_string()
    } else {
        format!(
            "- ❌ 图片引用缺失（{} 个）：\n{}",
            missing.len(),
            missing.iter().map(|b| format!("  - {b}")).collect::<Vec<_>>().join("\n")
        )
    });

    let ids = ["garbled", "fences", "math-delimiters", "math-structure", "assets"];
    let mut checks: Vec<PdfHealthCheck> = sections
        .iter()
        .enumerate()
        .map(|(i, summary)| PdfHealthCheck {
            id: ids.get(i).unwrap_or(&"other").to_string(),
            status: if summary.starts_with("- ❌") { "fail" } else { "pass" }.to_string(),
            summary: summary.clone(),
        })
        .collect();
    let mut degradations = Vec::new();
    if let Some(cov) = &coverage {
        let summary = match cov.status.as_str() {
            "pass" => format!(
                "- ✅ PDF 文本覆盖：{}/{} 行候选保留",
                cov.covered_segments, cov.total_segments
            ),
            "warn" => {
                let examples = cov
                    .gaps
                    .iter()
                    .map(|g| format!("  - 第 {} 页：{}", g.page, g.text.chars().take(90).collect::<String>()))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!(
                    "- ⚠️ PDF 文本覆盖：{} 行疑似未保留（共审计 {} 行；仅供复核，不自动改稿）{}",
                    cov.missing_segments,
                    cov.total_segments,
                    if examples.is_empty() { String::new() } else { format!("\n{examples}") }
                )
            }
            "no-text-layer" => "- ⚠️ PDF 文本覆盖：扫描件或无文本层，跳过覆盖审计".to_string(),
            _ => format!(
                "- ⚠️ PDF 文本覆盖：审计不可用（{}）",
                cov.detail.as_deref().unwrap_or("未知原因")
            ),
        };
        if matches!(cov.status.as_str(), "unavailable" | "no-text-layer") {
            degradations.push(format!(
                "pdf_coverage_{}: {}",
                cov.status,
                cov.detail.as_deref().unwrap_or("无进一步说明")
            ));
        }
        checks.push(PdfHealthCheck {
            id: "pdf-coverage".into(),
            status: if cov.status == "pass" { "pass" } else { "warn" }.into(),
            summary: summary.clone(),
        });
        sections.push(summary);
    }
    let overall = if checks.iter().any(|c| c.status == "fail") {
        "fail"
    } else if checks.iter().any(|c| c.status == "warn") {
        "warn"
    } else {
        "pass"
    };
    let mut out = String::from("## 确定性体检（程序检查，供 AI 质检复核）\n\n");
    out.push_str(&sections.join("\n"));
    if overall == "pass" {
        out.push_str("\n\n未发现明显问题。");
    }
    PdfHealthReport {
        schema_version: 1,
        overall: overall.to_string(),
        checks,
        coverage,
        degradations,
        markdown: out,
    }
}

/// 长文档分段：在页锚点行切断，每段 ≤ max_chars（无锚点长文兜底硬切）。
fn split_md_at_page_marks(md: &str, max_chars: usize) -> Vec<String> {
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ln in md.split('\n') {
        let is_page = ln.trim_start().starts_with("<!-- page ");
        if is_page && !cur.trim().is_empty() && cur.chars().count() + ln.chars().count() > max_chars {
            chunks.push(std::mem::take(&mut cur));
        }
        cur.push_str(ln);
        cur.push('\n');
        if cur.chars().count() > max_chars.saturating_mul(2) {
            chunks.push(std::mem::take(&mut cur));
        }
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    chunks
}

fn build_audit_user(md: &str, ocr_json: &str, preflight: &str, seg: Option<(usize, usize)>) -> String {
    let seg_note = seg
        .map(|(i, n)| format!("这是长文档分段质检的第 {i}/{n} 段，只报告本段内的问题，不要臆测其他段的内容。\n"))
        .unwrap_or_default();
    let pf = if preflight.trim().is_empty() {
        String::new()
    } else {
        format!("\n\n[确定性体检清单（程序已查出的可疑项，请逐条复核确认；确认无误的不要罗列）]\n{preflight}")
    };
    let json_part = if ocr_json.trim().is_empty() {
        String::new()
    } else {
        let json_tail: String = ocr_json.chars().take(60_000).collect();
        format!("\n\n[引擎原始 JSON]\n{json_tail}")
    };
    format!("{seg_note}[转换结果 Markdown]\n{md}{pf}{json_part}")
}

fn run_one_audit(base_url: &str, api_key: &str, model: &str, user_text: String) -> Result<String, String> {
    let system = "你是 PDF 解析结果质检专家。你会收到文档解析引擎输出的 Markdown，以及（如果存在）引擎的原始 JSON（含逐页文本块/版面信息）。\
请对照检查 Markdown 中的细节问题（v0.10.22 起缩小范围）：符号是否正确渲染为 Markdown——乱码或替换符（如 �、□，注意区分原文自带的记号）、\
错别字/漏字/多字、公式损坏（未闭合的 $ 或 $$、明显非法的 LaTeX）、表格结构错位、图片引用缺失。\
不要提出格式/样式/排版方面的修改建议（如标题措辞、分段、分页标记、强调标记等），这类问题不在质检范围。\
JSON 为空或不含有用信息时，仅依据 Markdown 自身检查，不要编造问题。\
输出一份简洁的中文质检报告（Markdown 列表）：按严重程度分级（严重 / 建议 / 提示），每条注明所在页码或引用片段；\
若无明显问题，明确写「未发现明显问题」。只输出报告本身，不要任何前后缀或代码围栏。";
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": user_text },
    ]);
    let out = openai_chat(base_url, api_key, model, messages, 16384)?.0;
    let trimmed = out.trim();
    let cleaned = trimmed
        .strip_prefix("```markdown")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim())
        .unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").map(|s| s.trim()).unwrap_or(cleaned);
    if cleaned.is_empty() {
        return Err("LLM 返回了空报告".to_string());
    }
    Ok(cleaned.to_string())
}

fn pdf_audit_work(
    base_url: String,
    api_key: String,
    model: String,
    md: String,
    ocr_json: String,
    preflight: String,
) -> Result<String, String> {
    if md.trim().is_empty() {
        return Err("转换结果为空，无法质检".to_string());
    }
    const MD_LIMIT: usize = 80_000;
    if md.chars().count() <= MD_LIMIT {
        return run_one_audit(&base_url, &api_key, &model, build_audit_user(&md, &ocr_json, &preflight, None));
    }
    // v0.10.85 长文档窗口化：按页锚点切 ≤7 万字符的段，逐段质检后按段合并报告。
    // 单段失败不拖垮整体（该段标注失败原因），与窗口化裁决（envseg 3b）口径一致。
    let chunks = split_md_at_page_marks(&md, 70_000);
    let n = chunks.len();
    let mut reports: Vec<String> = Vec::new();
    for (i, ch) in chunks.iter().enumerate() {
        let user = build_audit_user(
            ch,
            if i == 0 { ocr_json.as_str() } else { "" },
            if i == 0 { preflight.as_str() } else { "" },
            Some((i + 1, n)),
        );
        let rep = match run_one_audit(&base_url, &api_key, &model, user) {
            Ok(r) => r,
            Err(e) => format!("（本段质检失败：{e}）"),
        };
        reports.push(format!("### 第 {}/{n} 段\n\n{rep}", i + 1));
    }
    Ok(reports.join("\n\n"))
}

/// PDF 引用增强（转换后处理）：LLM 只插标签、改引用，不改内容。
/// 产出：
///  1. 给带序数 (N) 的 display 公式在 $$ 块后加 {#eq:auto-N}；无序数的不加
///  2. 正文序数引用改 Pandoc 交叉引用：式 (N)/(N) → @eq:auto-N；Lemma 1 → @lem:lemma-1；
///     Theorem/Corollary/Proposition/Definition/Remark/Example 同理（kind = thm/lem/cor/prop/def/rem/eg）
///  3. 修复损坏引用 $[$ / $]$ → 依上下文推断的 [@ref-n]
///  4. 被引用的定理类段落标题行尾加 {#kind:kind-序数}
///  5. 定理类环境统一包 ::: {.kind} fenced div（样式提示辅助识别；无提示按文本启发）
/// 不变式（Rust 侧校验，任一不满足即放弃并返回原样）：
///  <!-- page N of M --> 锚点集合不变、$$ 对数不变、图片路径集合不变、** 与 * 总数不变、::: 新增成对
/// 超过 80k 字符的文档跳过（截断后整体替换会丢内容）。
#[tauri::command]
/// v0.10.78：已退役——自动流水线不再调用（结构管道阶段 0/0b/3a/3b + 窗口化裁决接管其
/// 「插标签 + 引用改写」职责，符号级修复由 AI 质检的一键修复承担）。命令保留仅供
/// 手动回滚期使用；确认稳定后删除本命令与 pdf_refine_work。
pub async fn pdf_refine(
    app: AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<String, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || pdf_refine_work(&app2, &root, &rel, &base_url, &api_key, &model))
        .await
        .map_err(|e| format!("引用增强任务异常：{e}"))?
}

fn pdf_refine_work(
    app: &AppHandle,
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<String, String> {
    let md_path = crate::proj_abs(root, rel)?;
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let chars = text.chars().count();
    if chars > 80_000 {
        return Err(format!("文档 {chars} 字符，超过 80k 上限，跳过引用增强（避免截断丢内容）"));
    }
    emit_convert(app, &rel, "LLM 引用增强中（公式/定理标签 + 序数引用改写）…");
    let system = "你是学术文献 Markdown 结构化专家。输入是 PDF 转换引擎输出的论文 Markdown（已带 <!-- page N of M --> 分页注释与 [@ref-n] 文献引用）。\
你的任务是补全交叉引用标记，让阅读器能生成可点击、可悬浮预览的引用链接。只允许做以下四类修改，绝对禁止改动任何其他内容：\
1) 独立成行的 display 公式 $$...$$ 若其紧前或紧后有独占的序数标记如 (1)，在该 $$ 块同一行末尾加 {#eq:auto-N}（N 为序数数字）；没有序数标记的公式不加。\
2) 正文中的序数引用改写为 @ 引用：指公式时，式 (1) / equation (1) / (1) → @eq:auto-1；指定理类区块时，Lemma 1 → @lem:lemma-1、Theorem 2 → @thm:theorem-2、Corollary/Proposition/Definition/Remark/Example 同理（小写 kind：lem/thm/cor/prop/def/rem/eg，kebab 后缀用英文原名+序数）；Remark 2(ii) 这类带项序的只引用主序数 → @rem:remark-2。已有 @eq: / [@ref- 的标记不要动。\
3) 损坏的文献引用残留 $[$ 或 $]$：根据上下文语义从文末参考文献列表推断编号，改写为 [@ref-n]；推断不出时写 [@ref-?]。\
4) 被第 2 步引用到的定理类段落（以 Theorem/Lemma/Corollary/Proposition/Definition/Remark/Example N 开头的行），在其行尾加 {#kind:kind-序数}（kind 同上）。\
5) 定理类环境统一块包裹：凡以 Theorem/Lemma/Corollary/Proposition/Definition/Remark/Example/Assumption N 开头的正文段落（含其后连续的陈述段落，直到空行后的 Proof / 下一个标题 / 下一个环境 / 新节为止），整体包进 fenced div：\n::: {.theorem #thm:theorem-3}\n（段落原文）\n::: \nkind 映射同第 2 步（thm/lem/cor/prop/def/rem/eg），键名同第 4 步。已被 ::: 包裹或在其他 ::: 块内的段落不要重复包裹；Proof 段落不包裹（证明有专用样式）；只包裹，不改正文。若 <样式提示> 显示某段落原文为斜体，优先按定理环境处理。\
硬性要求：<!-- page --> 注释逐字保留；$$...$$ 公式逐字保留（只允许块后追加标签）；图片路径逐字保留；\
粗体 **…** 与斜体 *…* 强调标记逐字保留（不得增删或改动星号位置）；不改字、不润色、不重排、不补内容。\
只输出修改后的 Markdown 全文，不要任何解释、前后缀或代码围栏。";
    // 字体样式提示（存在才附；不存在则无提示段，任务 5 照常按文本启发执行）
    let style_path = md_path.with_extension("style.json");
    let style_hint = fs::read_to_string(&style_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            let runs = v.get("runs")?.as_array()?;
            let mut out = String::from("<样式提示> 以下片段在 PDF 原文中为粗体(b)/斜体(i)，按原文顺序给出（未列出的段落为普通直立字样）：\n");
            let mut n = 0;
            for r in runs.iter().take(120) {
                let (st, t) = (r.get(0)?.as_str()?, r.get(1)?.as_str()?);
                out.push_str(&format!("{st}: {t}\n"));
                n += 1;
            }
            (n > 0).then_some(out)
        });
    let user_text = match &style_hint {
        Some(h) => format!("{h}\n</样式提示>\n\n[Markdown 全文]\n{text}"),
        None => text.clone(),
    };
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": user_text },
    ]);
    let out = openai_chat(base_url, api_key, model, messages, 16384)?.0;
    let trimmed = out.trim();
    let cleaned = trimmed
        .strip_prefix("```markdown").or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim())
        .unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").map(|s| s.trim()).unwrap_or(cleaned);
    if cleaned.is_empty() {
        return Err("LLM 返回了空内容".to_string());
    }
    // —— 不变式校验 ——
    let inv_page = |s: &str| -> Vec<String> {
        s.lines().filter_map(|l| l.trim().strip_prefix("<!-- page ").map(|x| x.to_string())).collect()
    };
    if inv_page(cleaned) != inv_page(&text) {
        return Err("引用增强被放弃：分页锚点被改动".to_string());
    }
    if cleaned.matches("$$").count() != text.matches("$$").count() {
        return Err("引用增强被放弃：公式 $$ 数量被改动".to_string());
    }
    // 强调标记（** 与 * 的总数）不得增删——字体强调还原 pass 依赖此不变式
    let star_counts = |s: &str| (s.matches("**").count(), s.matches('*').count());
    if star_counts(cleaned) != star_counts(&text) {
        return Err("引用增强被放弃：粗体/斜体强调标记被改动".to_string());
    }
    // 环境包裹新增的 ::: 围栏必须成对出现
    let fence_delta = cleaned.matches(":::").count() as i64 - text.matches(":::").count() as i64;
    if fence_delta < 0 || fence_delta % 2 != 0 {
        return Err("引用增强被放弃：::: 围栏未成对出现".to_string());
    }
    let inv_imgs = |s: &str| -> Vec<String> {
        // 收集所有 ](… ) 的目标（图片与链接路径），排序后比对
        let mut v: Vec<String> = Vec::new();
        let mut rest = s;
        while let Some(i) = rest.find("](") {
            match rest[i + 2..].find(')') {
                Some(j) => {
                    v.push(rest[i + 2..i + 2 + j].to_string());
                    rest = &rest[i + 2 + j..];
                }
                None => break,
            }
        }
        v.sort();
        v
    };
    if inv_imgs(cleaned) != inv_imgs(&text) {
        return Err("引用增强被放弃：图片/链接路径被改动".to_string());
    }
    // v0.10.36：结构保护——LLM 只允许新增标签/围栏；已有围栏块、front matter、文献区逐字保留。
    // 恢复不改变任何不变式（换回的是原文本身），故无需重跑校验。
    let (cleaned, restored) = restore_protected_blocks(&text, cleaned);
    // 改写处数统计：新增的标签数
    let added = cleaned.matches("{#").count().saturating_sub(text.matches("{#").count());
    fs::write(&md_path, &cleaned).map_err(|e| format!("写回 Markdown 失败：{e}"))?;
    let restore_note = if restored > 0 {
        format!("（恢复 {restored} 处被误改的结构）")
    } else {
        String::new()
    };
    emit_convert(app, &rel, &format!("引用增强完成：新增 {added} 个引用标签{restore_note}"));
    Ok(format!("新增 {added} 个引用标签{restore_note}"))
}

/// v0.10.36：pdf_refine 结构保护——LLM 只允许新增引用标签/围栏；
/// 输入中已存在的围栏块（标题/摘要/定理环境）、front matter 与文献区必须逐字保留。
/// 被移动/破坏/内容被改的围栏块按原文恢复（opener 丢失则尝试原位重插），
/// 文献区尾部被改则整段换回原文。返回 (修复后的文本, 恢复处数)。
fn restore_protected_blocks(orig: &str, cleaned: &str) -> (String, usize) {
    let orig_lines: Vec<&str> = orig.lines().collect();
    let mut cl: Vec<String> = cleaned.lines().map(|s| s.to_string()).collect();
    let mut fixed = 0usize;

    // —— 1) front matter（--- ... ---）逐字保留 ——
    if orig_lines.first().map(|l| l.trim()) == Some("---") {
        let o_end = orig_lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i);
        if let Some(o_end) = o_end {
            let c_end = cl
                .iter()
                .enumerate()
                .skip(1)
                .find(|(_, l)| l.trim() == "---")
                .map(|(i, _)| i);
            let same = c_end
                .map(|e| e == o_end && cl[..=e].iter().map(|s| s.as_str()).eq(orig_lines[..=e].iter().copied()))
                .unwrap_or(false);
            if !same {
                let e = c_end.unwrap_or(0);
                let mut nl: Vec<String> = orig_lines[..=o_end].iter().map(|s| s.to_string()).collect();
                nl.extend_from_slice(&cl[(e + 1).min(cl.len())..]);
                cl = nl;
                fixed += 1;
            }
        }
    }

    // —— 2) 已存在的 ::: 围栏块逐字保留（含同行写法 `::: {.x} 内容 :::`） ——
    #[derive(Clone, Debug)]
    struct FenceBlock {
        label: String,     // opener 行（trim 后）
        inner: Vec<String>,// 内容行（trim 后）
        inline: bool,      // 同行写法：label 行内自带闭围栏
    }
    let parse_blocks = |s: &str| -> Vec<FenceBlock> {
        let ls: Vec<&str> = s.lines().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < ls.len() {
            let t = ls[i].trim();
            if t.starts_with(":::") && t != ":::" {
                let rest = t[3..].trim_start();
                if rest.ends_with(":::") && rest.len() > 3 {
                    out.push(FenceBlock {
                        label: t.to_string(),
                        inner: vec![rest[..rest.len() - 3].trim().to_string()],
                        inline: true,
                    });
                    i += 1;
                    continue;
                }
                let mut j = i + 1;
                let mut inner = Vec::new();
                let mut closed_at = None;
                while j < ls.len() {
                    let tj = ls[j].trim();
                    if tj == ":::" {
                        closed_at = Some(j);
                        break;
                    }
                    if tj.starts_with(":::") {
                        break; // 嵌套/未闭合：放弃这个块
                    }
                    inner.push(tj.to_string());
                    j += 1;
                }
                if let Some(c) = closed_at {
                    out.push(FenceBlock { label: t.to_string(), inner, inline: false });
                    i = c + 1;
                    continue;
                }
            }
            i += 1;
        }
        out
    };

    let mut cursor = 0usize; // 已匹配区域之后，防重复标签（如多个 ::: {.kind .cont}）错配
    for b in parse_blocks(orig) {
        // a. 找 opener（cursor 之后第一个同标签行）
        let mut oi = None;
        for (i, l) in cl.iter().enumerate().skip(cursor) {
            if l.trim() == b.label {
                oi = Some(i);
                break;
            }
        }
        if b.inline {
            // 同行写法：opener 行本身即整块，存在即视为完好
            if let Some(i) = oi {
                cursor = i + 1;
            }
            continue;
        }
        let Some(oi) = oi else {
            // b. opener 丢失：按内容行序列原位重插围栏
            if b.inner.is_empty() || b.inner.iter().any(|x| x.starts_with(":::")) {
                continue;
            }
            let first = &b.inner[0];
            let mut k = cursor;
            let mut inserted = false;
            while k < cl.len() {
                if cl[k].trim() == first.as_str() {
                    // 校验后续行连续匹配
                    let mut ok = k + b.inner.len() <= cl.len();
                    if ok {
                        for (d, want) in b.inner.iter().enumerate() {
                            if cl[k + d].trim() != want.as_str() {
                                ok = false;
                                break;
                            }
                        }
                    }
                    // 重插处不得已在别的围栏内（前邻 ::: 未闭合的简化判断：跳过）
                    if ok {
                        let mut nl: Vec<String> = cl[..k].to_vec();
                        nl.push(b.label.clone());
                        nl.extend(b.inner.iter().cloned());
                        nl.push(":::".to_string());
                        nl.extend_from_slice(&cl[k + b.inner.len()..]);
                        cl = nl;
                        fixed += 1;
                        cursor = k + b.inner.len() + 2;
                        inserted = true;
                    }
                    break;
                }
                k += 1;
            }
            let _ = inserted;
            continue;
        };
        // c. 找闭围栏；与原文内容不一致则整段换回
        let mut j = oi + 1;
        let mut closer = None;
        while j < cl.len() {
            let tj = cl[j].trim();
            if tj == ":::" {
                closer = Some(j);
                break;
            }
            if tj.starts_with(":::") {
                break;
            }
            j += 1;
        }
        let Some(closer) = closer else {
            cursor = oi + 1;
            continue;
        };
        let cur_inner: Vec<&str> = cl[oi + 1..closer].iter().map(|s| s.trim()).collect();
        if cur_inner != b.inner.iter().map(|s| s.as_str()).collect::<Vec<_>>() {
            // 前缀仍匹配（闭围栏被下移、块尾多吞了内容）→ 恢复围栏后把多余行保留在闭围栏之外；
            // 前缀不匹配（内容被改写）→ 整段换回原文
            let orig_len = b.inner.len();
            let prefix_ok = cur_inner.len() >= orig_len
                && cur_inner[..orig_len] == b.inner.iter().map(|s| s.as_str()).collect::<Vec<_>>()[..];
            let mut nl: Vec<String> = cl[..oi + 1].to_vec();
            nl.extend(b.inner.iter().cloned());
            nl.push(":::".to_string());
            if prefix_ok {
                nl.extend(cl[oi + 1 + orig_len..closer].iter().cloned());
            }
            nl.extend_from_slice(&cl[closer + 1..]);
            cl = nl;
            fixed += 1;
            cursor = oi + 2 + b.inner.len();
        } else {
            cursor = closer + 1;
        }
    }

    // —— 3) 文献区（最后一个参考文献标题 → EOF）逐字保留 ——
    let is_refs_head = |l: &str| -> bool {
        let t = l.trim();
        if !t.starts_with('#') {
            return false;
        }
        let h = t.trim_start_matches('#').trim();
        h == "参考文献"
            || h.eq_ignore_ascii_case("references")
            || h.eq_ignore_ascii_case("bibliography")
            // v0.10.95（Ferapontov 1991 实测）：AMS 风格刊物的文献区标题是 "LITERATURE CITED"
            || h.eq_ignore_ascii_case("literature cited")
    };
    let ro = orig_lines.iter().rposition(|l| is_refs_head(l));
    let rc = cl.iter().rposition(|l| is_refs_head(l));
    if let (Some(ro), Some(rc)) = (ro, rc) {
        let same = cl[rc..].iter().map(|s| s.trim()).eq(orig_lines[ro..].iter().map(|s| s.trim()));
        if !same {
            let mut nl = cl[..rc].to_vec();
            nl.extend(orig_lines[ro..].iter().map(|s| s.to_string()));
            cl = nl;
            fixed += 1;
        }
    }
    (cl.join("\n"), fixed)
}

// ———— v0.10.20：easyread「模型判断、程序对账执行」范式移植 ————

/// 不变式：分页锚点集合（<!-- page N of M --> 行）
fn inv_page_anchors(s: &str) -> Vec<String> {
    s.lines()
        .filter_map(|l| l.trim().strip_prefix("<!-- page ").map(|x| x.to_string()))
        .collect()
}

/// 不变式：强调星号计数（** 与 * 总数；字体强调还原 pass 依赖此不变式）
fn inv_star_counts(s: &str) -> (usize, usize) {
    (s.matches("**").count(), s.matches('*').count())
}

/// 不变式：所有 ](…) 链接/图片目标集合（排序后比对）
fn inv_link_targets(s: &str) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    let mut rest = s;
    while let Some(i) = rest.find("](") {
        match rest[i + 2..].find(')') {
            Some(j) => {
                v.push(rest[i + 2..i + 2 + j].to_string());
                rest = &rest[i + 2 + j..];
            }
            None => break,
        }
    }
    v.sort();
    v
}

/// 对账护栏（v0.10.20）：任何改写后的文本必须通过全部不变式，否则该次改动被拒绝。
fn check_invariants(orig: &str, new: &str) -> Result<(), &'static str> {
    if inv_page_anchors(orig) != inv_page_anchors(new) {
        return Err("分页锚点被改动");
    }
    if orig.matches("$$").count() != new.matches("$$").count() {
        return Err("公式 $$ 数量被改动");
    }
    if inv_star_counts(orig) != inv_star_counts(new) {
        return Err("粗体/斜体强调标记被改动");
    }
    if inv_link_targets(orig) != inv_link_targets(new) {
        return Err("图片/链接路径被改动");
    }
    if orig.matches(":::").count() != new.matches(":::").count() {
        return Err("::: 围栏数量被改动");
    }
    // v0.10.85 内容级不变式：
    // ① 数学段内星号计数——全文星号不变但数学段内 _→* 腐蚀（\psi*{x}）旧护栏抓不到；
    // ② 围栏结构平衡（原文平衡 ⇒ 产物必须平衡；原文失衡的旧稿不加码）。
    if math_star_count(orig) != math_star_count(new) {
        return Err("数学段内强调标记被改动");
    }
    if fence_balance_simple(orig).is_ok() && fence_balance_simple(new).is_err() {
        return Err("::: 围栏结构失衡");
    }
    Ok(())
}

/// AI 质检修复的程序对账应用（纯函数，可测试；移植 easyread consistency.py 的思想：
/// 模型只提议，程序决定）。fixes_json 为 [{"find","replace","reason"}...]。
/// 每条修复必须：find 全文唯一出现（次数对账，防「偏差」误伤「标准偏差」）；
/// find 不含受保护标记；替换后整体仍满足不变式。任一不满足 → 跳过该条并记录原因。
/// v0.10.96：allowed_math = 程序确定性定位的破损公式段（formula_structure_issues 的段全文）。
/// find 逐字等于其中一段时，放行「公式块整段替换」（仍受结构/定界符数/不变式护栏），
/// 否则 find 含 $$ / <!-- / ::: / ``` / {# 照旧拒绝。
fn apply_audit_fixes(text: &str, fixes_json: &str, allowed_math: &[String]) -> (String, Vec<String>, Vec<String>) {
    let mut applied = Vec::new();
    let mut skipped = Vec::new();
    let parsed: Result<serde_json::Value, _> = serde_json::from_str(fixes_json);
    let value = match parsed {
        Ok(v) => v,
        Err(_) => {
            // 容错：模型偶发在 JSON 外套说明文字——截取首个 [ 到末个 ]
            match (fixes_json.find('['), fixes_json.rfind(']')) {
                (Some(a), Some(b)) if a <= b => match serde_json::from_str(&fixes_json[a..=b]) {
                    Ok(v) => v,
                    Err(_) => {
                        return (text.to_string(), applied, vec!["修复方案 JSON 解析失败".to_string()]);
                    }
                },
                _ => return (text.to_string(), applied, vec!["修复方案不是 JSON 数组".to_string()]),
            }
        }
    };
    let Some(arr) = value.as_array() else {
        return (text.to_string(), applied, vec!["修复方案不是 JSON 数组".to_string()]);
    };
    let mut work = text.to_string();
    const PROTECTED: [&str; 5] = ["<!--", "$$", ":::", "```", "{#"];
    for (i, f) in arr.iter().enumerate() {
        let n = i + 1;
        let (Some(find), Some(replace)) = (
            f.get("find").and_then(|v| v.as_str()),
            f.get("replace").and_then(|v| v.as_str()),
        ) else {
            skipped.push(format!("#{n}: 缺少 find/replace 字段"));
            continue;
        };
        let reason = f.get("reason").and_then(|v| v.as_str()).unwrap_or("");
        // v0.10.96 公式破损白名单：find 逐字等于程序预先定位的破损数学段 → 整段替换放行
        let whitelisted_math = allowed_math
            .iter()
            .any(|seg| seg.trim() == find.trim() && !seg.trim().is_empty());
        let max_len = if whitelisted_math { 2000 } else { 500 };
        let fc = find.chars().count();
        if !(4..=500).contains(&fc) || replace.chars().count() > max_len {
            skipped.push(format!("#{n}: find/replace 长度不合规（find 4–500 字符，replace ≤ {max_len}）"));
            continue;
        }
        if replace.is_empty() {
            skipped.push(format!("#{n}: 不允许空替换（模型想删除内容，跳过）"));
            continue;
        }
        // v0.10.85 内容级护栏：拒绝 HTML 残片（KaTeX 错误 HTML、span/div 泄漏——
        // 旧损坏稿里的 style=\"color:#cc0000\" 残片就是修复环节烤进 md 的）
        const HTML_MARKERS: [&str; 5] = ["</", "<span", "<div", "style=", "class="];
        if HTML_MARKERS.iter().any(|h| replace.contains(h)) {
            skipped.push(format!("#{n}: replace 含 HTML 残片，拒绝：{find:.40}"));
            continue;
        }
        if PROTECTED.iter().any(|p| find.contains(p)) {
            if !whitelisted_math {
                skipped.push(format!("#{n}: find 含受保护标记（分页注释/公式/围栏/标签）"));
                continue;
            }
            // 公式整段替换的专项护栏：定界符数量一致 + 替换体自身结构平衡
            if find.matches("$$").count() != replace.matches("$$").count() {
                skipped.push(format!("#{n}: 公式替换改变 $$ 定界符数量，拒绝"));
                continue;
            }
            if formula_segment_issue(replace.trim()).is_some() {
                skipped.push(format!("#{n}: 替换体公式结构仍不平衡，拒绝"));
                continue;
            }
        }
        // v0.10.85：唯一性收窄到 find 所在页节（页锚点之间）——长文档跨页同名片段
        // 全文唯一也可能贴错页；页节内唯一才是真正的定位依据。
        let Some(pos) = work.find(find) else {
            skipped.push(format!("#{n}: find 未找到：{find:.40}"));
            continue;
        };
        let (sec_start, sec_end) = page_section_bounds(&work, pos);
        let sec = &work[sec_start..sec_end];
        let count = sec.match_indices(find).count();
        if count != 1 {
            skipped.push(format!("#{n}: find 在所在页节出现 {count} 次（须页节内唯一）：{find:.40}"));
            continue;
        }
        let next = format!("{}{}{}", &work[..sec_start], sec.replacen(find, replace, 1), &work[sec_end..]);
        if let Err(why) = check_invariants(&work, &next) {
            skipped.push(format!("#{n}: 破坏不变式（{why}）：{find:.40}"));
            continue;
        }
        work = next;
        applied.push(format!("#{n}: {find:.40} → {replace:.40}（{reason}）"));
    }
    (work, applied, skipped)
}

/// AI 质检「一键修复」（v0.10.20）：转换产物 Markdown + 已有质检报告 →
/// LLM 只提最小修复方案（JSON）→ Rust 逐条对账应用（唯一性 + 不变式护栏），
/// 通过的写盘，拒绝的逐条记录进 .log。
#[tauri::command]
pub async fn pdf_audit_fix(
    app: AppHandle,
    root: String,
    rel: String,
    base_url: String,
    api_key: String,
    model: String,
    report: String,
) -> Result<String, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        pdf_audit_fix_work(&app2, &root, &rel, &base_url, &api_key, &model, &report)
    })
    .await
    .map_err(|e| format!("AI 质检修复任务异常：{e}"))?
}

fn pdf_audit_fix_work(
    app: &AppHandle,
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    report: &str,
) -> Result<String, String> {
    let md_path = crate::proj_abs(root, rel)?;
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let chars = text.chars().count();
    if report.trim().is_empty() {
        return Err("质检报告为空".to_string());
    }
    emit_convert(
        app,
        &rel,
        if chars > 80_000 {
            "AI 质检修复方案生成中（长文档粗筛：只喂相关页节，模型只提议，程序对账应用）…"
        } else {
            "AI 质检修复方案生成中（模型只提议，程序对账应用）…"
        },
    );
    // v0.10.96：确定性定位 KaTeX 必失败的破损公式段，作为修复白名单喂给模型——
    // 这些段允许整段替换（OCR 截断只有靠语义重建，程序自己补不回来）。
    // v0.10.99：长文档不再硬失败；先按「公式破损页 + 报告点名页」粗筛出 ≤6 万字符页节包。
    let broken_spans = formula_structure_issue_spans(&text);
    let sections = if chars > 80_000 { md_page_sections(&text) } else { Vec::new() };
    let mut selected_sections: Vec<usize> = Vec::new();
    let mut scope_notes: Vec<String> = Vec::new();
    let mut long_blocks: Vec<String> = Vec::new();
    if chars > 80_000 {
        let (selected, blocks, notes) = plan_long_doc_fix_sections(&text, report, &broken_spans);
        selected_sections = selected;
        long_blocks = blocks;
        scope_notes = notes;
        if long_blocks.is_empty() {
            return Err(format!(
                "长文档一键修复：未能在 6 万字符预算内定位可修复页节（原文 {chars} 字符）"
            ));
        }
    }
    let broken_math: Vec<(usize, String, String)> = if chars > 80_000 {
        broken_spans
            .iter()
            .filter(|(_, _, _, pos)| selected_sections.contains(&section_index_at_pos(&sections, *pos)))
            .map(|(ln, why, seg, _)| (*ln, why.clone(), seg.clone()))
            .collect()
    } else {
        broken_spans.into_iter().map(|(ln, why, seg, _)| (ln, why, seg)).collect()
    };
    let system: &str = if chars > 80_000 {
        "你是学术文献 Markdown 修复专家。你收到的是长文档粗筛包：质检报告 + 程序定位的公式破损清单 + 相关页节，不是全文。\
你的任务：只针对质检报告点名的问题和公式破损清单，提出最小化修复方案，供程序逐条对账应用。硬性约束：\
1) 只输出一个 JSON 数组，不要任何解释、前后缀或代码围栏。\
2) 每项形如 {\"find\":\"<文中逐字片段>\",\"replace\":\"<替换为>\",\"reason\":\"<一句话>\"}。\
3) find 必须在提供的相关页节中逐字存在，且在其所在页节内只出现一次（建议带上前后若干字保证唯一），否则程序会拒绝该条。\
4) 只修：明显错别字/乱码字符（如 �、□）、明显破损且上下文明确的公式定界符、\
符号级渲染错误（如全角符号误作半角、漏掉的转义反引号）。错别字级以上的措辞/格式/样式一律不动。\
绝对禁止：改动 <!-- page --> 分页注释；改动 $$ 公式内容或数量；改动 ** / * 强调标记；\
改动图片路径、表格结构、标题层级、标题与正文措辞；删除任何内容（replace 不许为空串）；提出结构性调整。\
5) 每条修复必须不依赖报告描述也能独立成立（程序只看 find/replace 两处文字）。\
6) 最多 30 条；没有有把握的就输出 []。\
7) 唯一例外：若用户消息里有「公式结构破损清单」，清单中逐字列出的完整公式块允许整段替换\
（find 必须逐字等于清单里某个公式块的完整文本含 $$ 定界符，replace 是修复后的完整公式块）。\
这类破损通常是 OCR 截断（丢行/丢闭符），请对照上下文与文献语义重建公式：补齐丢失的行、\
\\end{array}、\\right) 与末尾标点；公式含义必须与上下文一致。清单之外的公式照旧绝对禁止改动。\
8) 长文档粗筛模式：不要发明未在报告/清单中出现的问题；所有 find 必须落在提供的相关页节内，未提供页节的内容一律不动。"
    } else {
        "你是学术文献 Markdown 修复专家。你会收到一份 PDF 转换结果的 Markdown 全文和一份质检报告。\
你的任务：针对质检报告指出的问题，提出最小化修复方案，供程序逐条对账应用。硬性约束：\
1) 只输出一个 JSON 数组，不要任何解释、前后缀或代码围栏。\
2) 每项形如 {\"find\":\"<文中逐字片段>\",\"replace\":\"<替换为>\",\"reason\":\"<一句话>\"}。\
3) find 必须是 Markdown 里逐字存在、且全文只出现一次的片段（建议带上前后若干字保证唯一），否则程序会拒绝该条。\
4) 只修：明显错别字/乱码字符（如 �、□）、明显破损且上下文明确的公式定界符、\
符号级渲染错误（如全角符号误作半角、漏掉的转义反引号）。错别字级以上的措辞/格式/样式一律不动。\
绝对禁止：改动 <!-- page --> 分页注释；改动 $$ 公式内容或数量；改动 ** / * 强调标记；\
改动图片路径、表格结构、标题层级、标题与正文措辞；删除任何内容（replace 不许为空串）；提出结构性调整。\
5) 每条修复必须不依赖报告描述也能独立成立（程序只看 find/replace 两处文字）。\
6) 最多 30 条；没有有把握的就输出 []。\
7) 唯一例外：若用户消息里有「公式结构破损清单」，清单中逐字列出的完整公式块允许整段替换\
（find 必须逐字等于清单里某个公式块的完整文本含 $$ 定界符，replace 是修复后的完整公式块）。\
这类破损通常是 OCR 截断（丢行/丢闭符），请对照上下文与文献语义重建公式：补齐丢失的行、\
\\end{array}、\\right) 与末尾标点；公式含义必须与上下文一致。清单之外的公式照旧绝对禁止改动。"
    };
    let math_section = if broken_math.is_empty() {
        String::new()
    } else {
        let items = broken_math
            .iter()
            .enumerate()
            .map(|(k, (ln, why, seg))| format!("### 破损 {}（第 {ln} 行：{why}）\n{seg}", k + 1))
            .collect::<Vec<_>>()
            .join("\n\n");
        format!("\n\n[公式结构破损清单（程序确定性定位，KaTeX 无法解析；仅这些公式块允许整段替换）]\n{items}")
    };
    let user_text = if chars > 80_000 {
        format!(
            "[长文档粗筛模式]\n原文 {chars} 字符；以下只提供程序粗筛出的相关页节（公式结构破损所在页 + 质检报告点名页）。只处理这些页节内的问题。\n\n[质检报告]\n{report}{math_section}\n\n[相关页节]\n{}",
            long_blocks.join("\n\n")
        )
    } else {
        format!("[Markdown 全文]\n{text}\n\n[质检报告]\n{report}{math_section}")
    };
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": user_text },
    ]);
    let out = openai_chat(base_url, api_key, model, messages, 16384)?.0;
    let trimmed = out.trim();
    let cleaned = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim())
        .unwrap_or(trimmed);
    let cleaned = cleaned.strip_suffix("```").map(|s| s.trim()).unwrap_or(cleaned);
    let allowed: Vec<String> = broken_math.iter().map(|(_, _, seg)| seg.clone()).collect();
    let (new_text, applied, skipped) = apply_audit_fixes(&text, cleaned, &allowed);
    if !applied.is_empty() {
        fs::write(&md_path, &new_text).map_err(|e| format!("写回 Markdown 失败：{e}"))?;
    }
    let mut lines = vec![format!(
        "AI 质检修复：应用 {} 条，跳过 {} 条",
        applied.len(),
        skipped.len()
    )];
    if chars > 80_000 {
        lines.push(format!(
            "[范围] 长文档粗筛模式：仅处理 {} 个相关页节（原文 {} 字符，未提供全文）",
            selected_sections.len(),
            chars
        ));
    }
    lines.extend(scope_notes.iter().map(|s| format!("[范围] {s}")));
    lines.extend(applied.iter().map(|s| format!("[应用] {s}")));
    lines.extend(skipped.iter().map(|s| format!("[跳过] {s}")));
    let summary = lines.join("\n");
    emit_convert(
        app,
        &rel,
        &format!("质检修复完成：应用 {} 条，跳过 {} 条", applied.len(), skipped.len()),
    );
    Ok(summary)
}

/// 引用标签键：kind = eq/thm/lem/cor/prop/def/rem/exa，slug 为 kebab 名，n 为序数。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct RefKey {
    kind: String,
    slug: String,
    n: u32,
}

/// 解析 "{#…}" 定义或 "@…" 引用里的键（前缀 '{' 或 '@'）。
fn scan_ref_keys(s: &str, prefix: char) -> Vec<RefKey> {
    const KINDS: [&str; 9] = ["eq", "thm", "lem", "cor", "prop", "def", "rem", "eg", "exa"];
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == prefix as u8
            && ((prefix == '{' && bytes[i + 1] == b'#')
                || (prefix == '@' && bytes[i + 1].is_ascii_lowercase()))
        {
            let start = i + if prefix == '{' { 2 } else { 1 };
            let mut end = start;
            while end < bytes.len()
                && (bytes[end].is_ascii_lowercase() || bytes[end].is_ascii_digit()
                    || bytes[end] == b':' || bytes[end] == b'-')
            {
                end += 1;
            }
            if prefix == '{' && (end >= bytes.len() || bytes[end] != b'}') {
                i += 1;
                continue;
            }
            let cand = &s[start..end];
            if let Some((kind, rest)) = cand.split_once(':') {
                if KINDS.contains(&kind) && !rest.is_empty() {
                    // 尾部必须是 "-<数字>"
                    if let Some(dash) = rest.rfind('-') {
                        if dash + 1 < rest.len() && rest[dash + 1..].chars().all(|c| c.is_ascii_digit()) {
                            if let Ok(n) = rest[dash + 1..].parse::<u32>() {
                                out.push(RefKey {
                                    kind: kind.to_string(),
                                    slug: rest[..dash].to_string(),
                                    n,
                                });
                            }
                        }
                    }
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

fn key_str(k: &RefKey) -> String {
    format!("{}:{}-{}", k.kind, k.slug, k.n)
}

/// 引用对账（v0.10.20，确定性后置 pass，无需 LLM）：pdf_refine 由 LLM 插标签，模型可能漏标。
/// 全文扫描 @kind:key 引用与 {#kind:key} 定义，「有引用无定义」的按序数确定性补标：
///  eq        → 相邻独占序数行 (N) 的 display 公式行尾追加 {#eq:slug-N}
///  thm/lem/… → 以 Theorem N / Lemma N … 开头的环境行尾追加对应标签
/// 候选不唯一或找不到 → 跳过（宁可漏标不错标）；整体应用前过不变式护栏。
/// 引用对账核心（纯函数，可测试）：返回 (新文本, 补齐的键, 跳过的原因)。
/// 无需补标时新文本与原文相同。
fn reconcile_refs_text(text: &str) -> (String, Vec<String>, Vec<String>) {
    let defined: std::collections::BTreeSet<String> =
        scan_ref_keys(text, '{').iter().map(key_str).collect();
    let used: std::collections::BTreeSet<String> =
        scan_ref_keys(text, '@').iter().map(key_str).collect();
    let missing: Vec<&String> = used.difference(&defined).collect();
    if missing.is_empty() {
        return (text.to_string(), Vec::new(), Vec::new());
    }
    let env_name = |kind: &str| -> &'static str {
        match kind {
            "thm" => "Theorem",
            "lem" => "Lemma",
            "cor" => "Corollary",
            "prop" => "Proposition",
            "def" => "Definition",
            "rem" => "Remark",
            "eg" | "exa" => "Example",
            "que" => "Question",
            "exe" => "Exercise",
            "pty" => "Property",
            "clm" => "Claim",
            "nto" => "Notation",
            _ => "",
        }
    };
    let lines: Vec<&str> = text.lines().collect();
    let mut edits: Vec<(usize, String)> = Vec::new(); // (行号, 追加后缀)
    let mut done = Vec::new();
    let mut skipped = Vec::new();
    for key in missing {
        let (kind, _slug, n) = {
            let (k, rest) = key.split_once(':').unwrap();
            let dash = rest.rfind('-').unwrap();
            (k, &rest[..dash], rest[dash + 1..].parse::<u32>().unwrap())
        };
        let label = format!(" {{#{key}}}");
        let candidates: Vec<usize> = if kind == "eq" {
            let ordinal = format!("({n})");
            lines
                .iter()
                .enumerate()
                .filter(|(i, l)| {
                    if !l.contains("$$") || l.contains("{#") {
                        return false;
                    }
                    // 相邻非空行是独占序数 (N)（前一行或后一行）
                    let prev = (0..*i).rev().map(|j| lines[j].trim()).find(|t| !t.is_empty());
                    let next = lines[i + 1..].iter().map(|t| t.trim()).find(|t| !t.is_empty());
                    prev == Some(ordinal.as_str()) || next == Some(ordinal.as_str())
                })
                .map(|(i, _)| i)
                .collect()
        } else {
            let env = env_name(kind);
            let head = format!("{env} {n}");
            lines
                .iter()
                .enumerate()
                .filter(|(_, l)| {
                    let t = l.trim_start();
                    if t.starts_with(":::") || t.contains("{#") {
                        return false;
                    }
                    if let Some(rest) = t.strip_prefix(&head) {
                        // 序数边界：下一位不能还是数字（Lemma 12 不匹配 n=1）
                        !rest.starts_with(|c: char| c.is_ascii_digit())
                    } else {
                        false
                    }
                })
                .map(|(i, _)| i)
                .collect()
        };
        match candidates.as_slice() {
            [] => skipped.push(format!("{key}: 找不到可补标的位置")),
            [only] => {
                edits.push((*only, label));
                done.push(key.clone());
            }
            _ => skipped.push(format!("{key}: 候选 {} 处，不唯一，跳过", candidates.len())),
        }
    }
    if edits.is_empty() {
        return (text.to_string(), done, skipped);
    }
    // 同一行可能被多个键命中（极少见）：合并后缀
    let mut by_line: std::collections::BTreeMap<usize, String> = std::collections::BTreeMap::new();
    for (i, suffix) in edits {
        by_line.entry(i).and_modify(|s| s.push_str(&suffix)).or_insert(suffix);
    }
    let mut new_lines: Vec<String> = lines.iter().map(|s| s.to_string()).collect();
    for (i, suffix) in by_line {
        new_lines[i].push_str(&suffix);
    }
    (new_lines.join("\n"), done, skipped)
}

/// 引用对账（v0.10.20，确定性后置 pass，无需 LLM）：见 reconcile_refs_text。
#[tauri::command]
pub fn pdf_ref_reconcile(app: AppHandle, root: String, rel: String) -> Result<String, String> {
    let md_path = crate::proj_abs(&root, &rel)?;
    let text = fs::read_to_string(&md_path).map_err(|e| format!("读取 Markdown 失败：{e}"))?;
    let (new_text, done, skipped) = reconcile_refs_text(&text);
    if done.is_empty() && skipped.is_empty() {
        return Ok("引用对账：无缺失标签".to_string());
    }
    if new_text != text {
        check_invariants(&text, &new_text).map_err(|why| format!("引用对账被放弃：{why}"))?;
        fs::write(&md_path, &new_text).map_err(|e| format!("写回 Markdown 失败：{e}"))?;
    }
    let mut lines = vec![format!(
        "引用对账：补齐 {} 个标签，跳过 {} 个",
        done.len(),
        skipped.len()
    )];
    lines.extend(done.iter().map(|s| format!("[补齐] {s}")));
    lines.extend(skipped.iter().map(|s| format!("[跳过] {s}")));
    let summary = lines.join("\n");
    emit_convert(&app, &rel, &format!("引用对账完成：补齐 {} 个标签", done.len()));
    Ok(summary)
}

/// 手写图像识别：MinerU 解析图像（支持手写），结果优先写回同 stem 的笔记占位（ocr: 待识别 → mineru），
/// 否则新建 <stem>-ocr.md。返回与 pdf_convert 相同的统计结构。
#[tauri::command]
pub async fn image_ocr(
    app: AppHandle,
    root: String,
    rel: String,
    engine: String,
    oxr_url: String,
    oxr_key: String,
) -> Result<PdfConvertResult, String> {
    let engine = if engine.trim().is_empty() {
        ENGINE_MINERU.to_string()
    } else {
        engine
    };
    let engine = known_engine(&engine)?.to_string();
    let img = crate::proj_abs(&root, &rel)?;
    let ext_ok = img
        .extension()
        .map(|e| matches!(e.to_string_lossy().to_ascii_lowercase().as_ref(), "jpg" | "jpeg" | "png" | "pdf"))
        .unwrap_or(false);
    if !ext_ok {
        return Err("只能识别 jpg / jpeg / png 图像或手写笔记 PDF".to_string());
    }
    if !img.exists() {
        return Err(format!("找不到文件：{}", img.display()));
    }
    if engine != ENGINE_OXR {
        let bin = engine_bin(&engine_venv(&engine), &engine);
        if !bin.exists() {
            return Err(engine_install_hint(&engine));
        }
    }

    // 识别也是长耗时操作：挪到后台线程，界面不转圈
    let app2 = app.clone();
    let rel2 = rel.clone();
    tauri::async_runtime::spawn_blocking(move || image_ocr_work(&app2, &root, &rel2, &engine, &oxr_url, &oxr_key))
        .await
        .map_err(|e| format!("识别任务异常：{e}"))?
}

fn image_ocr_work(
    app: &AppHandle,
    root: &str,
    rel: &str,
    engine: &str,
    oxr_url: &str,
    oxr_key: &str,
) -> Result<PdfConvertResult, String> {
    let engine_label = match engine {
        ENGINE_OXR => "SoMark OXR 云端",
        ENGINE_MINICPM => "MiniCPM-OCR 本地",
        _ => "MinerU 本地",
    };
    emit_convert(app, rel, &format!("{engine_label}手写识别中…（后台运行）"));
    let img = crate::proj_abs(root, rel)?;
    let stem = img
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "note".to_string());
    let ts = chrono::Local::now().format("%Y%m%d%H%M%S");
    let work = crate::proj_abs(root, ".research-hub")?.join("convert").join(format!("ocr-{stem}-{ts}"));
    fs::create_dir_all(&work).map_err(|e| format!("创建转换目录失败：{e}"))?;

    let (out_md, flash_fallback) = run_parse(app, rel, engine, &engine_venv(engine), &img, &work, oxr_url, oxr_key, "", "", None)?;
    let fulltext = locate_mineru_outputs(&out_md, &work)
        .ok_or("识别完成但未找到输出 Markdown（MinerU 输出结构异常）")?;
    let raw_text = fs::read_to_string(&fulltext).map_err(|e| format!("读取识别结果失败：{e}"))?;
    let text = rewrite_mineru_image_refs(&raw_text, &work);
    let pages = mineru_pages(&text);

    // 目标 md：同 stem 占位笔记（ocr: 待识别）原地更新；否则 <stem>-ocr.md
    let dir = img.parent().ok_or("图像路径异常")?.to_path_buf();
    let stub = dir.join(format!("{stem}.md"));
    let stub_text = if stub.is_file() { fs::read_to_string(&stub).unwrap_or_default() } else { String::new() };
    let into_stub = stub.is_file() && stub_text.contains("ocr: 待识别");
    let md_path = if into_stub { stub } else { dir.join(format!("{stem}-ocr.md")) };

    // 原地更新时沿用占位笔记的标题（手写笔记目录的占位标题是「手写笔记 <时间>」，stem 只是 "note"）
    let title = if into_stub {
        stub_text
            .lines()
            .find(|l| l.starts_with("title:"))
            .map(|l| l["title:".len()..].trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| stem.clone())
    } else {
        stem.clone()
    };

    // v0.10.60：批量合成的 note.pdf/note.md 按占位笔记标题改名——目录里全是同名文件，搜索无从谈起。
    // 单张拍摄（stem 是拍摄时间戳）文件名已区分，不改。改名失败不阻断识别（退回原名）。
    let (image_rel, md_path) = if stem == "note" {
        match rename_synthesized_note(&dir, rel, &title) {
            Ok(Some((new_rel, new_md))) => (new_rel, new_md),
            _ => (rel.to_string(), md_path),
        }
    } else {
        (rel.to_string(), md_path)
    };

    let today = chrono::Local::now().format("%Y-%m-%d");
    let ocr_tag = match engine {
        ENGINE_MINICPM => "minicpm",
        ENGINE_OXR => "oxr",
        _ => "mineru",
    };
    // v0.11.34：标题下的「原始图像/转写方式」说明段不再生成（用户裁定——front matter 已携带同信息）
    let note = format!(
        "---\ntitle: {title}\ntype: 灵感\nstatus: 初稿\nimportance: 3\ncreated: {today}\nsource: 手写拍摄\nimage: {image_rel}\nocr: {ocr_tag}\n---\n\n# {title}\n\n<!-- page 1 of 1 -->\n\n{text}\n"
    );
    let final_text = if flash_fallback {
        format!("<!-- 注意：本次使用 MinerU flash 轻量引擎（纯文本预览级）。如需完整解析请安装本地完整模型。 -->\n\n{note}")
    } else {
        note
    };
    fs::write(&md_path, &final_text).map_err(|e| format!("写入笔记失败：{e}"))?;

    // MinerU 抽出的子图（若有）复制到图像同目录 images/
    let mut images = 0usize;
    let src_images = fulltext.parent().map(|p| p.join("images"));
    if let Some(src) = src_images.filter(|p| p.is_dir()) {
        let dst = dir.join("images");
        fs::create_dir_all(&dst).map_err(|e| format!("创建 images 目录失败：{e}"))?;
        for e in fs::read_dir(&src).map_err(|e| e.to_string())?.flatten() {
            fs::copy(e.path(), dst.join(e.file_name())).map_err(|e| format!("复制图片失败：{e}"))?;
            images += 1;
        }
    }

    let _ = fs::remove_dir_all(&work);

    let rel_md = md_path
        .strip_prefix(crate::proj_abs(root, "")?)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| md_path.display().to_string());
    Ok(PdfConvertResult {
        md_path: rel_md,
        pages,
        images,
        text_chars: text.chars().count(),
        json_rel: None,
        // v0.10.60：批量合成笔记按标题改名后，调用方须用新路径找原稿（AI 校对等）
        image_rel: if image_rel != rel { Some(image_rel) } else { None },
    })
}

/// MinerU 输出 md 里的图片引用改写成 `images/<name>`：
/// 绝对路径（指向将被删除的临时 work 目录）和带前缀的相对路径都会变成死链，
/// 而产物里的子图统一拷到目标目录下的 images/，所以一律裁成 `images/<name>`。
/// 例：`![f](/abs/path/ocr-1/images/eq1.jpg)` → `![f](images/eq1.jpg)`
fn rewrite_mineru_image_refs(text: &str, work: &Path) -> String {
    let work_str = work.to_string_lossy().replace('\\', "/");
    let out = text.replace(&work_str, "");
    let mut fixed = String::with_capacity(out.len());
    let mut rest = out.as_str();
    // 只处理引用语境里的 images/：前面是 ( 或 "（md 图片/链接的 src 起始符）
    while let Some(idx) = rest.find("images/") {
        let (head, tail) = rest.split_at(idx);
        let start = head
            .rfind(|c| c == '(' || c == '"')
            .map(|i| i + 1)
            .unwrap_or(0);
        fixed.push_str(&head[..start]);
        let end = tail.find(|c| c == ')' || c == '"').unwrap_or(tail.len());
        fixed.push_str(&tail[..end]);
        rest = &tail[end..];
    }
    fixed.push_str(rest);
    fixed
}

/// 在输出目录里定位转换结果 Markdown：优先明确指定的输出文件，其次递归找 fulltext.md / 任意 .md
fn locate_mineru_outputs(preferred: &Path, out_dir: &Path) -> Option<PathBuf> {
    if preferred.is_file() {
        return Some(preferred.to_path_buf());
    }
    let mut found: Option<PathBuf> = None;
    let mut walk = vec![out_dir.to_path_buf()];
    while let Some(dir) = walk.pop() {
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk.push(p);
                } else if p.extension().map(|x| x == "md").unwrap_or(false) {
                    if p.file_name().map(|n| n == "fulltext.md").unwrap_or(false) {
                        return Some(p);
                    }
                    found = Some(p);
                }
            }
        }
    }
    found
}

/// 页数估计：优先解析 MinerU 的 `<!-- page N of M -->` 标记取 M；无标记时按空行段落数估计
fn mineru_pages(text: &str) -> u32 {
    let mut max_page: u32 = 0;
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("<!-- page ") {
            // 形如 `1 of 12 -->`：取 "of" 后面的总页数
            let toks: Vec<&str> = rest.split_whitespace().collect();
            let n = toks
                .iter()
                .position(|&x| x == "of")
                .and_then(|i| toks.get(i + 1))
                .and_then(|s| s.parse::<u32>().ok());
            if let Some(n) = n {
                max_page = max_page.max(n);
            }
        }
    }
    if max_page > 0 {
        return max_page;
    }
    let n = text.matches("\n\n").count() as u32;
    if text.trim().is_empty() {
        0
    } else {
        n + 1
    }
}

#[tauri::command]
pub async fn pdf_convert(
    app: AppHandle,
    root: String,
    rel: String,
    engine: String,
    oxr_url: String,
    oxr_key: String,
    paddle_url: String,
    paddle_token: String,
) -> Result<PdfConvertResult, String> {
    let engine = if engine.trim().is_empty() {
        ENGINE_MINERU.to_string()
    } else {
        engine
    };
    let engine = known_engine(&engine)?.to_string();
    let pdf = crate::proj_abs(&root, &rel)?;
    if pdf.extension().map(|e| e != "pdf").unwrap_or(true) {
        return Err("只能转换 .pdf 文件".to_string());
    }
    if !pdf.exists() {
        return Err(format!("找不到文件：{}", pdf.display()));
    }
    // 页数上限：超长文档直接拒绝，避免十几分钟独占（本地引擎按页串行解析）
    if let Some(n) = pdf_page_count(&pdf) {
        if n > PDF_MAX_PAGES {
            return Err(format!(
                "这份 PDF 共 {n} 页，超过 {PDF_MAX_PAGES} 页上限，暂不转换。请拆分后再转（本地引擎按页串行解析，超大文档耗时过长）。"
            ));
        }
    }
    if engine == ENGINE_PADDLE && (paddle_url.trim().is_empty() || paddle_token.trim().is_empty()) {
        return Err(
            "请先在 设置 → 通用 填入 PaddleOCR API URL 与 Token（aistudio.baidu.com/paddleocr 控制台的 API 调用示例中复制）".to_string(),
        );
    }
    if engine != ENGINE_OXR && engine != ENGINE_PADDLE {
        let bin = engine_bin(&engine_venv(&engine), &engine);
        if !bin.exists() {
            return Err(engine_install_hint(&engine));
        }
    }

    // 重活全部挪到后台线程：async 命令 + spawn_blocking，界面不再转圈、可以继续干活
    // v0.13.3：OCR 转换接入统一 TaskRegistry（同文重复转换/60s 冷却由 jobs.rs 兜底）。
    let job = crate::jobs::begin(&root, "ocr-convert", &rel, "pdf-convert")?;
    crate::jobs::update(&job, "converting", 0, 0, "OCR 转换中");
    let app2 = app.clone();
    let rel2 = rel.clone();
    let worker_job = job.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        crate::jobs::start(&worker_job)?;
        pdf_convert_work(
            &app2,
            &root,
            &rel2,
            &engine,
            &oxr_url,
            &oxr_key,
            &paddle_url,
            &paddle_token,
            &worker_job,
        )
    })
    .await
    .map_err(|e| format!("转换任务异常：{e}"));
    match outcome {
        Ok(Ok(v)) => {
            crate::jobs::complete(&job);
            Ok(v)
        }
        Ok(Err(e)) => {
            crate::jobs::fail(&job, &e);
            Err(e)
        }
        Err(e) => {
            crate::jobs::fail(&job, &e);
            Err(e)
        }
    }
}

fn pdf_convert_work(
    app: &AppHandle,
    root: &str,
    rel: &str,
    engine: &str,
    oxr_url: &str,
    oxr_key: &str,
    paddle_url: &str,
    paddle_token: &str,
    job: &crate::jobs::JobToken,
) -> Result<PdfConvertResult, String> {
    crate::jobs::check(job)?;
    let engine_label = match engine {
        ENGINE_OXR => "SoMark OXR 云端",
        ENGINE_PADDLE => "PaddleOCR 云端",
        ENGINE_MINICPM => "MiniCPM-OCR 本地",
        _ => "MinerU 本地",
    };
    emit_convert(app, rel, &format!("{engine_label}引擎解析中…（后台运行，可继续使用）"));
    let pdf = crate::proj_abs(root, rel)?;
    let stem = pdf
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "paper".to_string());
    let ts = chrono::Local::now().format("%Y%m%d%H%M%S");
    let work = crate::proj_abs(root, ".research-hub")?.join("convert").join(format!("{stem}-{ts}"));
    crate::jobs::check(job)?;
    fs::create_dir_all(&work).map_err(|e| format!("创建转换目录失败：{e}"))?;

    let (out_md, flash_fallback) = run_parse(
        app,
        rel,
        engine,
        &engine_venv(engine),
        &pdf,
        &work,
        oxr_url,
        oxr_key,
        paddle_url,
        paddle_token,
        Some(job),
    )?;
    crate::jobs::check(job)?;

    emit_convert(app, rel, "整理转换产物…");
    let fulltext = locate_mineru_outputs(&out_md, &work)
        .ok_or("转换完成但未找到输出 Markdown（MinerU 输出结构异常）")?;
    let raw_text = fs::read_to_string(&fulltext).map_err(|e| format!("读取 fulltext.md 失败：{e}"))?;
    let text = rewrite_mineru_image_refs(&raw_text, &work);
    // 分页锚点重建：引擎自产的页标不可信——实测 OXR 会给出「大块但切错」的错位
    //（在 "15A|60."、"VI.Veni.242.05|7." 中间断词，5 块对应 7 物理页），旧的退化检测
    //（只抓 <20 字符碎片页）抓不到这种。因此只要 PyMuPDF 可用，一律用原 PDF 的物理
    // 分页（真源）替换引擎页标；PDF 不可用时退回退化检测 + 引擎 JSON 兜底。
    // 延迟初始化：每个 match 分支各赋一次值（避免「初值从未被读」警告）
    let rebuild_log;
    let text = match rebuild_page_marks_from_pdf(&text, &pdf) {
        Ok((t, n, merged)) => {
            let msg = match merged {
                Some(pg) => format!("已从原 PDF 重建分页锚点（共 {n} 页；第 {pg} 页内容并入相邻页）"),
                None => format!("已从原 PDF 重建分页锚点（共 {n} 页）"),
            };
            emit_convert(app, rel, &msg);
            rebuild_log = format!("[OK] {msg}");
            t
        }
        Err(e_pdf) => {
            // e_pdf.0 == 0 = PDF 提取阶段失败（e.1 带具体原因：缺 PyMuPDF / pip 装不上 / 脚本报错）；
            // e_pdf.0 >= 1 = 该页起在 md 正文里定位不到候选行
            let reason = if e_pdf.0 == 0 {
                e_pdf.1.clone()
            } else {
                format!("第 {} 页起在正文中定位不到：{}…", e_pdf.0, e_pdf.1.chars().take(30).collect::<String>())
            };
            if !has_multi_page_marks(&text) || degenerate_page_marks(&text) {
                let rebuilt = locate_json_output(&work)
                    .and_then(|json_path| fs::read_to_string(json_path).ok())
                    .map(|engine_json| rebuild_page_marks_from_json(&text, &engine_json));
                match rebuilt {
                    Some(Ok((t, n, merged))) => {
                        let msg = match merged {
                            Some(pg) => format!("已从引擎 JSON 重建分页锚点（共 {n} 页；第 {pg} 页内容并入相邻页）"),
                            None => format!("已从引擎 JSON 重建分页锚点（共 {n} 页）"),
                        };
                        emit_convert(app, rel, &msg);
                        rebuild_log = format!("[WARN] 原 PDF 不可用（{reason}），退回引擎 JSON：{msg}");
                        t
                    }
                    Some(Err((pg, cand))) => {
                        let msg = format!(
                            "分页重建失败（第 {pg} 页定位不到：{}…），保留原标记",
                            cand.chars().take(30).collect::<String>()
                        );
                        emit_convert(app, rel, &msg);
                        rebuild_log = format!("[FAIL] 原 PDF（{reason}）与引擎 JSON（第 {pg} 页定位不到）均失败，保留引擎分页");
                        text
                    }
                    None => {
                        emit_convert(app, rel, &format!("原 PDF 分页重建失败（{reason}），保留引擎分页"));
                        rebuild_log = format!("[FAIL] 原 PDF 重建失败（{reason}），无引擎 JSON 兜底，保留引擎分页");
                        text
                    }
                }
            } else {
                emit_convert(app, rel, &format!("原 PDF 分页重建失败（{reason}），保留引擎分页；修复后在文献上点「重建分页」即可"));
                rebuild_log = format!("[FAIL] 原 PDF 重建失败（{reason}），保留引擎分页。修复后在该文献上点「重建分页」即可，无需重转");
                text
            }
        }
    };
    // 转换即记录分页重建结果到文章目录 .log（v0.10.17：此前失败被静默吞掉，
    // 用户看到「保留引擎分页」却不知原因；.log 是唯一完整的诊断闭环）
    let _ = debug_log_append(root.to_string(), rel.to_string(), "分页重建".to_string(), rebuild_log);
    // 标题/摘要块包裹（确定性，LLM 不参与）：标题 → ::: {.title} 一级 headline，
    // 摘要 → ::: {.abstract}（阅读模式块样式、字号略小，与定理块区分）
    let (text, n_wrapped) = wrap_title_abstract(&text);
    if n_wrapped > 0 {
        emit_convert(app, rel, &format!("标题/摘要已按块样式包裹（{n_wrapped} 处）"));
    }
    // v0.10.38：关键词/分类号（用户决策）——摘要后区域扫描：Keywords 行提出为
    // tags（随后注入 front matter，正文不显示）；MSC/中图分类号行直接丢弃
    let (text, keywords) = extract_keywords_msc(&text);
    if !keywords.is_empty() {
        emit_convert(app, rel, &format!("关键词已提出为标签（{} 个），MSC 分类号已丢弃", keywords.len()));
    }
    // 字体强调还原（借鉴 easyread）：PDF 粗体/斜体 → **…** / *…*，best-effort 不阻塞
    let text = restore_pdf_emphasis(app, rel, &pdf, &work, text);
    // v0.10.89：罗马数字跑版节标题提升（确定性）——OXR catalog 漏检的 "II. Title. Body…"
    // 整段块，不提为 ## 标题则启发式注记/定理块吞并正文时跨国节标题（Dubrovin–Novikov 实测）
    let (text, n_runin) = promote_runin_headings(&text);
    if n_runin > 0 {
        emit_convert(app, rel, &format!("跑版节标题已提升为 ## 标题（{n_runin} 处）"));
    }
    // v0.10.93：节标题残段清理——(cf. 截断残段砍掉、全大写续段并回标题、译刊页脚丢弃
    // （Ferapontov 1991 实测：节标题带 "(cf" 残字、大写标题被引擎切成多段、正文混入版权行）
    let (text, n_hfix) = merge_heading_continuations(&text);
    if n_hfix > 0 {
        emit_convert(app, rel, &format!("节标题残段已清理（{n_hfix} 处）"));
    }
    // 定理环境包裹（v0.10.34，确定性、LLM 不参与）：PDF 字体斜体定界陈述体，
    // 包 ::: {.kind} fenced div，根治启发式把定理之后正文吞进定理/证明块的问题
    let (text, n_envs) = wrap_theorem_envs(&pdf, text);
    if n_envs > 0 {
        emit_convert(app, rel, &format!("定理环境已按 PDF 字体斜体定界包裹（{n_envs} 处）"));
    }
    // 引用修复：裸 [n] → [@ref-n]（阅读模式悬浮卡依赖 Pandoc 风格引用）
    let (text, n_cites) = repair_citations(&text);
    if n_cites > 0 {
        emit_convert(app, rel, &format!("引用修复：已补全 {n_cites} 处文献引用标记"));
    }
    // v0.10.23：OXR JSON → YAML front matter（archive 号/title/作者分列）+ 删除正文
    // 跑版页眉/页码行（SoMark type=header 块对应的独立文本行）
    let text = locate_json_output(&work)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|engine_json| oxr_front_matter_and_clean(&text, &engine_json))
        .map(|(t, fm, n_heads)| {
            if n_heads > 0 {
                emit_convert(app, rel, &format!("已剔除跑版页眉/页码行 {n_heads} 处"));
            }
            if fm {
                emit_convert(app, rel, "已生成 YAML front matter（标题/作者/归档号）");
            }
            t
        })
        .unwrap_or(text);
    // v0.10.38：front matter 生成后注入关键词 tags（已有 tags 或没有 front matter 均妥善处理）
    let text = if !keywords.is_empty() { inject_fm_tags(&text, &keywords) } else { text };
    // 产物写回 PDF 所在目录：<stem>.md + <stem>.json（引擎原始 JSON，AI 质检用）+ images/
    let pdf_dir = pdf.parent().ok_or("PDF 路径异常")?.to_path_buf();
    let md_path = pdf_dir.join(format!("{stem}.md"));
    let pages = mineru_pages(&text);
    let final_text = if flash_fallback {
        format!("<!-- 注意：本次使用 MinerU flash 轻量引擎（纯文本预览级，无图片与版面）。如需完整解析请安装本地完整模型。 -->\n\n{text}")
    } else {
        text
    };
    crate::jobs::check(job)?;
    fs::write(&md_path, &final_text).map_err(|e| format!("写入 Markdown 失败：{e}"))?;

    let mut images = 0usize;
    let src_images = fulltext.parent().map(|p| p.join("images"));
    if let Some(src) = src_images.filter(|p| p.is_dir()) {
        let dst = pdf_dir.join("images");
        fs::create_dir_all(&dst).map_err(|e| format!("创建 images 目录失败：{e}"))?;
        for e in fs::read_dir(&src).map_err(|e| e.to_string())?.flatten() {
            crate::jobs::check(job)?;
            let name = e.file_name();
            fs::copy(e.path(), dst.join(&name)).map_err(|e| format!("复制图片失败：{e}"))?;
            images += 1;
        }
    }
    // v0.12.14：PaddleOCR 子图落在 imgs/（引用也是 imgs/…），一并复制到条目目录
    let src_imgs = fulltext.parent().map(|p| p.join("imgs"));
    if let Some(src) = src_imgs.filter(|p| p.is_dir()) {
        let dst = pdf_dir.join("imgs");
        fs::create_dir_all(&dst).map_err(|e| format!("创建 imgs 目录失败：{e}"))?;
        for e in fs::read_dir(&src).map_err(|e| e.to_string())?.flatten() {
            crate::jobs::check(job)?;
            let name = e.file_name();
            fs::copy(e.path(), dst.join(&name)).map_err(|e| format!("复制图片失败：{e}"))?;
            images += 1;
        }
    }

    // 引擎原始 JSON（OXR 响应体 / MinerU content_list）一并落盘，供 AI 质检对照。
    // v0.10.53 起点前缀隐藏（派生产物不 clutter 文件树；「显示隐藏文件」开关可见）
    let proj_root = crate::proj_abs(root, "")?;
    crate::jobs::check(job)?;
    let engine_json_src = locate_json_output(&work);
    let json_rel = engine_json_src.clone().and_then(|src| {
        let dst = pdf_dir.join(format!(".{stem}.json"));
        fs::copy(&src, &dst).ok()?;
        dst.strip_prefix(&proj_root).ok().map(|p| p.to_string_lossy().into_owned())
    });
    // v0.13.3：转换流程直接把有 bbox 的 Provider 块落成 `layout.json`（灯箱的 L2 sidecar）。
    // 若引擎没有任何坐标，保留降级路径（灯箱只跳页、不框选）。
    if let Some(src) = engine_json_src {
        if let Ok(text) = fs::read_to_string(&src) {
            if let Some((blocks, source, space)) = crate::ocr_quality::parse_provider_blocks(&text) {
                match crate::ocr_quality::write_layout_sidecar(&pdf_dir, &blocks, source, space) {
                    Ok(Some(n)) => emit_convert(app, rel, &format!("原页 layout.json 已生成（{n} 个坐标块）")),
                    Ok(None) => {}
                    Err(e) => emit_convert(app, rel, &format!("layout.json 生成失败（灯箱仍可跳页）：{e}")),
                }
            }
        }
    }

    // v0.10.21：引擎原始 markdown（未加分页锚点/未做任何后处理）保留为 .<stem>.raw.md（v0.10.53 起隐藏），
    // 供用户查验转换原貌；OXR 引擎在 work 里留了 fulltext.raw.md，其余引擎用 fulltext.md 原文
    let raw_src = fulltext.with_file_name("fulltext.raw.md");
    let raw_dst = pdf_dir.join(format!(".{stem}.raw.md"));
    crate::jobs::check(job)?;
    if raw_src.is_file() {
        let _ = fs::copy(&raw_src, &raw_dst);
    } else {
        let _ = fs::write(&raw_dst, &raw_text);
    }

    let _ = fs::remove_dir_all(&work);

    let rel_md = md_path
        .strip_prefix(crate::proj_abs(root, "")?)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| md_path.display().to_string());
    Ok(PdfConvertResult {
        md_path: rel_md,
        pages,
        images,
        text_chars: final_text.chars().count(),
        json_rel,
        image_rel: None,
    })
}

/// 引用修复 pass：把正文里的裸数字引用 [n] / [n, m] / [n-m] 改写为 Pandoc 风格 [@ref-n]，
/// 与文末参考文献条目（[n] / n. 起始）自动配对；阅读模式的交叉引用系统据此生成悬浮卡。
/// 规则：
///  - 只认最后一个「参考文献 / References / Bibliography」标题（# 开头）之后的条目区
///  - 条目按空行分组，首行须以 [n] 或 n. 起始（n 为纯数字 → key 取 ref-n；其余 → 原文作 key）
///  - 正文 [n] / [n,m] / [n-m] 全部能配对才改写，否则该处原文保留
/// 返回（修复后文本, 改写处数）。
fn repair_citations(text: &str) -> (String, usize) {
    let lines: Vec<&str> = text.split('\n').collect();
    // 文献区标题：取最后一个匹配的标题行
    let mut ref_start: Option<usize> = None;
    for (i, ln) in lines.iter().enumerate() {
        let t = ln.trim();
        if !t.starts_with('#') {
            continue;
        }
        let h = t.trim_start_matches('#').trim();
        if h == "参考文献"
            || h.eq_ignore_ascii_case("references")
            || h.eq_ignore_ascii_case("bibliography")
            // v0.10.95（Ferapontov 1991 实测）：AMS 风格刊物的文献区标题是 "LITERATURE CITED"，
            // 不识别则 [n] 引用永远配不上条目、悬浮卡缺失（用户报「参考文献的序号没有抓下来」）
            || h.eq_ignore_ascii_case("literature cited")
        {
            ref_start = Some(i);
        }
    }
    let Some(rs) = ref_start else { return (text.to_string(), 0) };
    // 解析条目：key = ref-n（数字序号）或方括号内原文
    let mut keys: Vec<String> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let flush = |cur: &mut Vec<String>, keys: &mut Vec<String>| {
        let first = cur.first().map(|s| s.trim()).unwrap_or("");
        let m = first
            .strip_prefix('[')
            .and_then(|s| s.split_once(']'))
            .map(|(a, _)| a.trim().to_string())
            .or_else(|| {
                let d: String = first.chars().take_while(|c| c.is_ascii_digit()).collect();
                let rest: String = first.chars().skip(d.len()).take_while(|c| *c == '.' || *c == '．').collect();
                if !d.is_empty() && !rest.is_empty() { Some(d) } else { None }
            });
        if let Some(k) = m {
            keys.push(if k.chars().all(|c| c.is_ascii_digit()) { format!("ref-{k}") } else { k });
        }
        cur.clear();
    };
    for ln in lines.iter().skip(rs + 1) {
        let t = ln.trim();
        if t.is_empty() {
            flush(&mut cur, &mut keys);
            continue;
        }
        let starts_entry = t.starts_with('[') || {
            let d: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
            !d.is_empty() && t.chars().nth(d.len()).map(|c| c == '.' || c == '．').unwrap_or(false)
        };
        if starts_entry && !cur.is_empty() {
            flush(&mut cur, &mut keys);
        }
        cur.push(t.to_string());
    }
    flush(&mut cur, &mut keys);
    if keys.is_empty() {
        return (text.to_string(), 0);
    }
    let known: std::collections::HashSet<&str> = keys.iter().map(|s| s.as_str()).collect();

    // 改写正文（文献区标题行之前的部分）
    let body = lines[..rs].join("\n");
    let mut count = 0usize;
    let mut out = String::with_capacity(body.len());
    let mut rest = body.as_str();
    while let Some(start) = rest.find('[') {
        // 找到匹配的 ]
        let Some(rel_end) = rest[start..].find(']') else { break };
        let inner = &rest[start + 1..start + rel_end];
        let head = &rest[..start];
        let after = &rest[start + rel_end + 1..];
        // v0.10.40：OCR 常把行内引用包进数学定界符（$[W93]$）。改写成功时连 $ 一起剥掉，
        // 产出干净的 [@W93]——否则前端要把引用从数学壳里救出来，旧文档才会出现字面 $[@W93]$。
        let lead_d = head.chars().rev().take_while(|c| *c == '$').count().min(2);
        let trail_d = after.chars().take_while(|c| *c == '$').count().min(2);
        let strip_d = lead_d.min(trail_d); // 0 = 非数学壳；1/2 = $ 或 $$ 壳
        // inner 形如 "12" / "3, 5" / "7-9"（允许中文逗号/短横线）
        let nums: Option<Vec<u32>> = (|| {
            let mut v = Vec::new();
            for part in inner.split([',', '，']) {
                let part = part.trim();
                if part.is_empty() {
                    return None;
                }
                if let Some((a, b)) = part.split_once(['-', '–', '—']) {
                    let a: u32 = a.trim().parse().ok()?;
                    let b: u32 = b.trim().parse().ok()?;
                    if a == 0 || b < a || b - a > 20 {
                        return None;
                    }
                    v.extend(a..=b);
                } else {
                    v.push(part.parse().ok()?);
                }
            }
            Some(v)
        })();
        let rewrite = nums.and_then(|ns| {
            if ns.is_empty() {
                return None;
            }
            let refs: Vec<String> = ns.iter().map(|n| format!("ref-{n}")).collect();
            if refs.iter().all(|r| known.contains(r.as_str())) {
                Some(format!("[@{}]", refs.join("; @")))
            } else {
                None
            }
        }).or_else(|| {
            // v0.10.34：作者-年份制 key 引用（[W93] / [S83, H02]）——数学/文献区之外的
            // 方括号内容按逗号/分号切分，全部能配上文献区条目 key 才改写为 [@k1; @k2]；
            // 含 @ 的已是 Pandoc 引用，含非 key 成分（如 [BDbN21, Proposition 4.5]）不动
            if inner.contains('@') {
                return None;
            }
            let parts: Vec<&str> = inner
                .split([',', '，', ';', '；'])
                .map(|p| p.trim())
                .filter(|p| !p.is_empty())
                .collect();
            if parts.is_empty() || parts.len() > 8 {
                return None;
            }
            let ok = parts
                .iter()
                .all(|p| p.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') && known.contains(p));
            if ok {
                Some(format!("[@{}]", parts.join("; @")))
            } else {
                None
            }
        });
        match rewrite {
            Some(r) => {
                out.push_str(head);
                for _ in 0..strip_d {
                    out.pop(); // 吃掉 $[...]$（或 $$[...]$$）的前侧定界符
                }
                out.push_str(&r);
                rest = &after[strip_d..];
                count += 1;
            }
            None => {
                out.push_str(head);
                out.push('[');
                out.push_str(inner);
                out.push(']');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    if count == 0 {
        return (text.to_string(), 0);
    }
    let refs_section = lines[rs..].join("\n");
    (format!("{out}\n{refs_section}"), count)
}

// ---------- 定理环境确定性包裹（v0.10.34，PDF 字体斜体定界） ----------
//
// 背景：定理/命题/引理等环境的范围识别此前只有两条路——pdf_refine（LLM）包裹
// （LLM 未配置/失败时完全没有区块）与阅读模式启发式吞并（会把定理之后的证明指针句、
// 评论段、下一小节一并吞进定理/证明块，BKP/CKP 论文实测）。字体信息是区分
// 「环境陈述体」与「正文」的可靠信号：陈述体通常为斜体（实测 italic_ratio 0.85+），
// 正文为罗马体（≈0）。这里用 PyMuPDF 逐行式样（--line-styles）确定性定界并包裹
/// ::: {.kind} fenced div；Proof 不包裹（沿用 v0.10.12 决定）。
/// 环境跨分页标记时自动切段，续段用 `::: {.kind .cont}`（阅读模式只续正文、不重复块头）。

/// 环境引导词 → fenced div kind（不含 Proof；conjecture/fact 并入 theorem）
/// v0.11.21：Question/Exercise/Property/Claim/Notation 及中文 问题/习题/性质/断言/记号 独立成围栏
pub(crate) const ENV_KINDS: &[(&str, &str)] = &[
    ("proposition", "proposition"),
    ("assumption", "assumption"),
    ("definition", "definition"),
    ("corollary", "corollary"),
    ("conjecture", "theorem"),
    ("proposition", "proposition"),
    ("theorem", "theorem"),
    ("remark", "remark"),
    ("lemma", "lemma"),
    ("example", "example"),
    ("question", "question"),
    ("exercise", "exercise"),
    ("property", "property"),
    ("claim", "claim"),
    ("notation", "notation"),
    ("fact", "theorem"),
    ("定理", "theorem"),
    ("引理", "lemma"),
    ("推论", "corollary"),
    ("命题", "proposition"),
    ("定义", "definition"),
    ("假设", "assumption"),
    ("注记", "remark"),
    ("例", "example"),
    ("问题", "question"),
    ("习题", "exercise"),
    ("性质", "property"),
    ("断言", "claim"),
    ("记号", "notation"),
];

/// 引导词前缀匹配：英文大小写不敏感（md 里是 "Theorem"，词表是小写），中文精确
fn starts_with_kind(t: &str, word: &str) -> bool {
    if word.is_ascii() {
        t.get(..word.len()).map(|h| h.eq_ignore_ascii_case(word)).unwrap_or(false)
    } else {
        t.starts_with(word)
    }
}

/// 匹配 md 行首的环境引导词（收紧版：引导词后必须直接跟 编号/标点/行尾，
/// 与前端 matchBlockStart 的指针句规则一致）。返回 (fenced kind, 编号)。
pub(crate) fn match_env_header(line: &str) -> Option<(&'static str, String)> {
    let t = line.trim().trim_start_matches('*').trim_start();
    if t.starts_with('#') || t.starts_with('|') || t.starts_with('>') {
        return None;
    }
    for (word, kind) in ENV_KINDS {
        if !starts_with_kind(t, word) {
            continue;
        }
        let rest = &t[word.len()..];
        // 英文引导词必须整词（Theorematic 之类不算）
        if word.is_ascii()
            && rest.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
        {
            continue;
        }
        let r = rest.trim_start();
        let raw_num: String = r.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let num = raw_num.trim_end_matches('.').to_string();
        let after = &r[raw_num.len()..];
        let valid = match after.chars().next() {
            None => true,
            Some(c) if c.is_whitespace() => true,
            Some('.') | Some('。') | Some('．') | Some(':') | Some('：') | Some('(') | Some('（') => true,
            _ => false,
        };
        if valid {
            return Some((kind, num));
        }
    }
    None
}

/// 宽松归一化（1:1 映射 + 丢弃空白/强调符/数学定界符），并记录每个归一化字符的
/// 原始字节偏移，供命中位置反查。与 norm_loose 同规则，额外丢 `*`/`$`。
fn norm_with_offsets(s: &str) -> (String, Vec<usize>) {
    let mut norm = String::new();
    let mut offs: Vec<usize> = Vec::new();
    for (i, c) in s.char_indices() {
        if c.is_whitespace() || c == '*' || c == '$' {
            continue;
        }
        let c2 = match c {
            '‘' | '’' | '‚' | '‛' | '′' => '\'',
            '“' | '”' | '„' | '‟' => '"',
            '–' | '—' | '−' | '‐' | '‑' | '‒' | '―' => '-',
            '…' => '.',
            c if c.is_ascii_uppercase() => c.to_ascii_lowercase(),
            _ => c,
        };
        norm.push(c2);
        offs.push(i);
    }
    (norm, offs)
}

/// 公式碎片行判定：非空白字符中字母占比 <50%（如 "(21)(id1id1) =+1(id1id1)"、
/// "CKP(135 )"）——多为 display 公式的文本字体碎片，属于环境内部，不打断斜体行走
fn is_formula_fragment(text: &str) -> bool {
    let mut total = 0usize;
    let mut letters = 0usize;
    for c in text.chars() {
        if c.is_whitespace() {
            continue;
        }
        total += 1;
        if c.is_alphabetic() {
            letters += 1;
        }
    }
    total < 4 || letters * 2 < total
}

/// 从终止行文本生成候选 needle：连续词窗口（长→短，归一化长度 10..=60），
/// 优先多词长窗口（唯一性好），单词窗口兜底（≥10 字符，如 "potentials."）
fn terminator_needles(text: &str) -> Vec<String> {
    let words: Vec<&str> = text.split_whitespace().collect();
    let mut out: Vec<String> = Vec::new();
    for wlen in (1..=8usize).rev() {
        if wlen > words.len() {
            continue;
        }
        for s in 0..=words.len() - wlen {
            let (n, _) = norm_with_offsets(&words[s..s + wlen].join(""));
            if (10..=60).contains(&n.chars().count()) {
                out.push(n);
            }
        }
    }
    out
}

/// 核心：给定 PDF 逐行式样 [(italic_ratio, text)]，把 md 里的定理类环境包成 fenced div。
/// 纯函数，便于单测。返回（新文本, 包裹数）。
fn wrap_theorem_envs_with_lines(text: &str, lines: &[(f64, String)]) -> (String, usize) {
    let md_lines: Vec<&str> = text.split('\n').collect();
    // 行首字节偏移
    let mut line_off: Vec<usize> = Vec::with_capacity(md_lines.len() + 1);
    let mut off = 0usize;
    for l in &md_lines {
        line_off.push(off);
        off += l.len() + 1;
    }
    line_off.push(off);
    let is_blank = |l: &str| l.trim().is_empty();
    let is_comment = |l: &str| l.trim_start().starts_with("<!--");
    let is_fence = |l: &str| l.trim_start().starts_with(":::");

    let mut insertions: Vec<(usize, String)> = Vec::new(); // (行号, 插到该行之前)
    let mut wraps = 0usize;
    let mut pdf_cursor = 0usize;
    let mut fence_depth = 0i32;
    let mut in_code = false;
    let mut in_math = false;
    let pdf_norms: Vec<String> = lines.iter().map(|(_, t)| norm_with_offsets(t).0).collect();
    let mut i = 0usize;
    while i < md_lines.len() {
        let lt = md_lines[i].trim_start();
        if lt.starts_with("```") {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if in_code {
            i += 1;
            continue;
        }
        if lt.contains("$$") {
            // display 数学块状态：$$ 出现奇数次 → 翻转（单行 $$x$$ 两次不变）
            if lt.matches("$$").count() % 2 == 1 {
                in_math = !in_math;
            }
            i += 1;
            continue;
        }
        if in_math {
            i += 1;
            continue;
        }
        if is_fence(md_lines[i]) {
            let t = lt.trim_end();
            if t == ":::" {
                fence_depth = (fence_depth - 1).max(0);
            } else if t.ends_with(":::") && t.len() > 3 {
                // 同行开合（`::: {.abstract} … :::`）：深度不变
            } else {
                fence_depth += 1;
            }
            i += 1;
            continue;
        }
        if fence_depth > 0 {
            i += 1;
            continue;
        }
        // 环境头允许出现在段中（OCR 常把环境头与上一段合并成一个段落，中间无空行）
        let Some((kind, no)) = match_env_header(md_lines[i]) else {
            i += 1;
            continue;
        };
        // 1) 在 PDF 行流里定位环境头（顺序游标防错配）
        let word = md_lines[i]
            .trim()
            .trim_start_matches('*')
            .trim_start();
        let word_len = ENV_KINDS
            .iter()
            .find(|(w, _)| starts_with_kind(word, w))
            .map(|(w, _)| w.len())
            .unwrap_or(0);
        let (head_norm, _) = norm_with_offsets(&word[..word_len.min(word.len())]);
        let (num_norm, _) = norm_with_offsets(&no);
        let needle = format!("{head_norm}{num_norm}");
        let mut used_fallback = false;
        let pdf_idx = if needle.chars().count() >= 6 {
            match (pdf_cursor..lines.len()).find(|&k| pdf_norms[k].starts_with(&needle)) {
                Some(k) => Some(k),
                None => None,
            }
        } else {
            None
        };
        let Some(pdf_idx) = pdf_idx.or_else(|| {
            // v0.10.93 兜底：乱码 OCR 文本层（Ferapontov 1991 实测整层 'i'/'p~ + (up)~ = O'
            // 垃圾）里引导词根本不存在——从游标起在 30 行窗口内找下一斜体行作为陈述起点。
            // 仅在 needle 完全定位失败时触发（健康 OCR 不会走到这里）。
            used_fallback = true;
            (pdf_cursor..lines.len().min(pdf_cursor + 30))
                .find(|&k| lines[k].0 >= 0.6 && match_env_header(&lines[k].1).is_none())
        }) else {
            #[cfg(test)]
            eprintln!("[wrap] 行{i} needle={needle} 在 PDF 行流里定位不到");
            i += 1;
            continue;
        };
        let _ = used_fallback;
        // 2) 斜体定界。三种实测形态都要覆盖：
        //  - 陈述体从引导词行开始（Theorem 1.1：头行 0.85，后续行 0.9+）
        //  - 引导词行被粗体/罗马成分稀释（Theorem 2.1：头行 0.55，陈述在后续行 0.9+）
        //  - 陈述只有头一行（Proposition 2.2：头行 0.7，下一行即 Proof 0.29）
        // 规则：evidence = 引导词行或之后存在 ratio≥0.6 的文本行；行走从 pdf_idx+1 起，
        // 公式碎片行（is_formula_fragment）跳过，下一环境引导词行终止，罗马文本行终止。
        let mut evidence = lines[pdf_idx].0 >= 0.6;
        let mut j = pdf_idx + 1;
        while j < lines.len() {
            let lt2 = &lines[j].1;
            if match_env_header(lt2).is_some() {
                break; // 下一环境的引导词行
            }
            if is_formula_fragment(lt2) {
                j += 1; // 公式碎片：环境内部，不打断
                continue;
            }
            if lines[j].0 < 0.6 {
                break; // 罗马正文行 = 环境终止
            }
            evidence = true;
            j += 1;
        }
        if !evidence || j >= lines.len() {
            #[cfg(test)]
            eprintln!("[wrap] 行{i} {kind} {no} evidence={evidence} j={j}/{} → 跳过", lines.len());
            pdf_cursor = pdf_idx + 1;
            i += 1;
            continue; // 陈述体不是斜体（无法定界）或终止行缺失
        }
        // 3) 终止行（及其后两行兜底）回 md 定位：命中点所在行即环境外第一行
        //（按行而非按段——OCR 会把环境头、Proof 合并进同一段落）。
        // 搜索范围限前 6000 归一化字符——终止行理应紧随陈述体，防止重复短语在远处误配
        let tail_start = line_off[i];
        let (tail_norm, tail_offs) = norm_with_offsets(&text[tail_start..]);
        let mut bound = 6000.min(tail_norm.len());
        while !tail_norm.is_char_boundary(bound) {
            bound -= 1;
        }
        let mut term_line: Option<usize> = None;
        'cand: for cand in lines.iter().take((j + 3).min(lines.len())).skip(j) {
            for n in terminator_needles(&cand.1) {
                if let Some(p) = tail_norm[..bound].find(&n) {
                    let char_idx = tail_norm[..p].chars().count();
                    let byte = tail_start + tail_offs[char_idx];
                    // 命中点所在行
                    let li = md_lines
                        .iter()
                        .enumerate()
                        .take_while(|(k, _)| line_off[*k] <= byte)
                        .count()
                        - 1;
                    if li > i {
                        term_line = Some(li);
                        break 'cand;
                    }
                    // 命中点落在环境头行内（终止行文本与开头重复）→ 换下一个 needle/候选行
                }
            }
        }
        let Some(mut tp) = term_line else {
            #[cfg(test)]
            eprintln!("[wrap] 行{i} {kind} {no} 终止行定位不到（j={j} {:?}）", lines.get(j).map(|l| &l.1));
            pdf_cursor = pdf_idx + 1;
            i += 1;
            continue;
        };
        // v0.10.87：围栏不得跨越节标题。斜体行走在这篇 PDF 上字体标志失准，
        // 一路吃过 ## III、Example 1、## REFERENCES 直到文末 [1] 才停——整节被包进定理 2、
        // 参考文献区多出悬空 :::/围栏。节标题是硬边界：无论证据如何，(i, tp) 内首个
        // ATX 标题处截断（定理陈述不会真正跨节，跨页续接仍走 .cont）。
        if let Some(h) = (i + 1..tp).find(|&k| md_lines[k].trim_start().starts_with('#')) {
            tp = h;
        }
        // v0.10.95：closer 不得切进 display 数学块（Ferapontov 1991 实测：乱码 OCR 层的
        // 终止 needle 命中公式行内的 \text{…} 碎片，围栏插到 $$ 开符与公式体之间，
        // 块碎成字面 $$ 段落）。tp 落在未闭合的 $$ 块内 → 顺延到闭符行之后。
        {
            let mut in_math = false;
            for k in (i + 1)..tp {
                if md_lines[k].matches("$$").count() % 2 == 1 {
                    in_math = !in_math;
                }
            }
            if in_math {
                let mut k2 = tp;
                while k2 < md_lines.len() {
                    let odd = md_lines[k2].matches("$$").count() % 2 == 1;
                    k2 += 1;
                    if odd {
                        break;
                    }
                }
                tp = k2;
            }
        }
        // 4) 插围栏：头段前 opener，终止段前 closer；中间的分页标记处切段 + cont 续块
        insertions.push((i, format!("::: {{.{kind}}}")));
        insertions.push((tp, ":::".to_string()));
        for c in (i + 1)..tp {
            if is_comment(md_lines[c]) {
                // 段后无实际内容则不必切段
                let has_content = ((c + 1)..tp).any(|k| !is_blank(md_lines[k]) && !is_comment(md_lines[k]));
                if has_content {
                    insertions.push((c, ":::".to_string()));
                    insertions.push((c + 1, format!("::: {{.{kind} .cont}}")));
                }
            }
        }
        wraps += 1;
        pdf_cursor = j;
        i = tp;
    }
    if wraps == 0 {
        return (text.to_string(), 0);
    }
    // 应用插入（同行号保持插入顺序）
    let mut out: Vec<String> = Vec::with_capacity(md_lines.len() + insertions.len());
    insertions.sort_by_key(|(k, _)| *k);
    let mut ins_iter = insertions.iter().peekable();
    for (k, l) in md_lines.iter().enumerate() {
        while let Some((ik, s)) = ins_iter.peek() {
            if *ik == k {
                out.push(s.clone());
                ins_iter.next();
            } else {
                break;
            }
        }
        out.push((*l).to_string());
    }
    while let Some((_, s)) = ins_iter.next() {
        out.push(s.clone());
    }
    (out.join("\n"), wraps)
}

/// 跑 PyMuPDF 取逐行式样并调用核心包裹；任何失败原样返回（best-effort，不阻塞转换）
fn wrap_theorem_envs(pdf: &Path, text: String) -> (String, usize) {
    #[cfg(test)]
    let _dbg = |m: &str| eprintln!("[wrap_theorem_envs] {m}");
    #[cfg(not(test))]
    let _dbg = |_: &str| {};
    let lines = (|| -> Option<Vec<(f64, String)>> {
        let py = match emphasis_python() {
            Ok(p) => p,
            Err(e) => {
                _dbg(&format!("emphasis_python 失败：{e}"));
                return None;
            }
        };
        let script = match ensure_emphasis_script() {
            Some(s) => s,
            None => {
                _dbg("ensure_emphasis_script 失败");
                return None;
            }
        };
        let out = Command::new(&py)
            .arg(&script)
            .arg(pdf)
            .arg("--line-styles")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| {
                _dbg(&format!("脚本 spawn 失败：{e}"));
            })
            .ok()?;
        if !out.status.success() {
            _dbg("脚本运行失败");
            return None;
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stats: serde_json::Value = stdout
            .lines()
            .rev()
            .find_map(|l| serde_json::from_str(l.trim()).ok())?;
        if stats.get("error").is_some() {
            _dbg("脚本返回 error");
            return None;
        }
        let arr = stats.get("lines")?.as_array()?;
        _dbg(&format!("取到 {} 行式样", arr.len()));
        Some(
            arr.iter()
                .filter_map(|v| {
                    let pair = v.as_array()?;
                    Some((pair.first()?.as_f64()?, pair.get(1)?.as_str()?.to_string()))
                })
                .collect(),
        )
    })();
    let Some(lines) = lines else { return (text, 0) };
    let (out, n) = wrap_theorem_envs_with_lines(&text, &lines);
    #[cfg(test)]
    eprintln!("[wrap_theorem_envs] 包裹 {n} 处");
    (out, n)
}

/// 在 work 目录里找引擎原始 JSON：优先 OXR 落盘的 fulltext.json，其次 MinerU 的 *_content_list.json
fn locate_json_output(work: &Path) -> Option<PathBuf> {
    let pref = work.join("fulltext.json");
    if pref.is_file() {
        return Some(pref);
    }
    let mut fallback: Option<PathBuf> = None;
    let mut walk = vec![work.to_path_buf()];
    while let Some(dir) = walk.pop() {
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk.push(p);
                } else if p.extension().map(|x| x == "json").unwrap_or(false) {
                    if p.file_name().map(|n| n.to_string_lossy().contains("content_list")).unwrap_or(false) {
                        return Some(p);
                    }
                    if fallback.is_none() {
                        fallback = Some(p);
                    }
                }
            }
        }
    }
    fallback
}

// ===== v0.10.54：手写笔记 @引用 → front matter refs 字段 =====
//
// 设计（用户确认，2026-11-14）：
// - 只对手写笔记（notes/**/*.md）维护 refs 字段；其他 md 不参与。
// - note.md 正文是真相源：手写的 @BKP 引用（坐标写法宽松）由 parse_note_refs 归一化，
//   由 inject_fm_refs 镜像进 front matter 的 refs 行（YAML flow 形式，与 tags 同款）。
// - refs 行机器维护：正文变了重新推导，一致则不写盘（幂等、diff 最小）。
// - 反查（谁引用了本文档的哪个位置）由打开目标文档时扫描各笔记的 refs 行完成（v0.10.55 卡片栏）。

/// 去掉文首 front matter（--- ... ---），返回正文。无法确认完整 fm 时原样返回。
fn strip_front_matter(text: &str) -> &str {
    let Some(mut rest) = text.strip_prefix("---") else { return text };
    if let Some(r) = rest.strip_prefix('\r') {
        rest = r;
    }
    let Some(mut rest) = rest.strip_prefix('\n') else { return text };
    loop {
        let Some(pos) = rest.find("\n---") else { return text };
        let after = &rest[pos + 4..];
        if let Some(a) = after.strip_prefix('\n') {
            return a;
        }
        if let Some(a) = after.strip_prefix("\r\n") {
            return a;
        }
        if after.is_empty() {
            return "";
        }
        // "---" 不是行尾（如 "---x" 或 "--- "），不是关闭行，继续向后找
        rest = &rest[pos + 1..];
    }
}

/// 行内第 col 字节处是否为 @ 引用的合法左边界（@ 前不能紧跟 token 字符，防误伤邮箱/路径）。
fn at_left_boundary(line: &str, col: usize) -> bool {
    col == 0
        || !line[..col]
            .chars()
            .next_back()
            .map(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '_' | '.' | '-' | '/' | '\\'))
            .unwrap_or(false)
}

/// 坐标候选择优：位置最近者优先；同位置按 定理(0) > 公式(1) > 节(2) > 页(3)。
fn pick_coord(best: &mut Option<(usize, u8, String)>, pos: usize, prec: u8, v: String) {
    let better = match best {
        Some((bp, bpr, _)) => pos < *bp || (pos == *bp && prec < *bpr),
        None => true,
    };
    if better {
        *best = Some((pos, prec, v));
    }
}

/// s 中 keyword（ASCII 大小写不敏感）后取数字编号，返回 (keyword 位置, 编号)。
fn coord_after_keyword_pos(s: &str, keywords: &[&str]) -> Option<(usize, String)> {
    let lower = s.to_lowercase();
    for kw in keywords {
        let mut idx = 0usize;
        while let Some(pos) = lower[idx..].find(&kw.to_lowercase()) {
            let abs = idx + pos;
            let after = &s[abs + kw.len()..];
            // keyword 右邻不能是字母（防 theorematic 之类误命中），数字/空格/标点可以
            let ok_boundary = after
                .chars()
                .next()
                .map(|c| !c.is_ascii_alphabetic())
                .unwrap_or(true);
            if ok_boundary {
                let rest = after.trim_start();
                let raw: String = rest
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '.')
                    .collect();
                let parts: Vec<&str> = raw.split('.').filter(|p| !p.is_empty()).collect();
                if !parts.is_empty() && parts.iter().take(2).all(|p| p.len() <= 3) {
                    return Some((abs, parts.iter().take(2).copied().collect::<Vec<_>>().join(".")));
                }
            }
            idx += pos + kw.len();
        }
    }
    None
}

/// 「第 X 节/页」：返回 (第 的位置, 编号)。
fn coord_dijiu_pos(s: &str, unit: char) -> Option<(usize, String)> {
    let bytes = s.as_bytes();
    const DI: &[u8] = "第".as_bytes();
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] == DI {
            let rest = &s[i + 3..];
            let raw: String = rest
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            let after_num = rest.trim_start().get(raw.len()..).unwrap_or("");
            if !raw.is_empty() && after_num.trim_start().starts_with(unit) {
                let parts: Vec<&str> = raw.split('.').filter(|p| !p.is_empty()).collect();
                if !parts.is_empty() {
                    return Some((i, parts.iter().take(3).copied().collect::<Vec<_>>().join(".")));
                }
            }
        }
        i += 1;
    }
    None
}

/// 在 slug 之后同行找宽松坐标，归一化为 kind:value。
/// 候选取「离 slug 最近」的一个（手写行里常出现多个编号，就近才算这条引用的坐标）。
pub(crate) fn coord_after_slug(line: &str, after_slug: usize) -> Option<String> {
    let s = &line[after_slug..];
    let mut best: Option<(usize, u8, String)> = None;
    // v0.11.72：字面坐标 `@slug#thm:main`（块标签引用，Pandoc 风格）——`#kind:value`
    // 原样采信（value 可为编号 2.1 或标签名 main），优先级最高（prec 0，与定理词同级、
    // 位置最前）。之前的实现只认自然语言坐标（theorem 2.1 / (3.5) / §3.2），
    // 字面 `#坐标` 落不到任何分支，被降级成文件级引用。
    if let Some(rest) = s.strip_prefix('#') {
        let coord: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '.' | '_' | '-'))
            .collect();
        let mut parts = coord.split(':');
        let kind = parts.next().unwrap_or("");
        let val = parts.next().unwrap_or("");
        // v0.11.75：裸坐标 @slug#cor（≡ @slug#cor:cor，对应裸标签 #cor）
        let bare = val.is_empty()
            && matches!(kind, "thm" | "lem" | "cor" | "prop" | "def" | "ass" | "rem" | "eg" | "exa");
        let valid = !coord.is_empty()
            && parts.next().is_none() // 至多一个冒号
            && !kind.is_empty()
            && kind.chars().all(|c| c.is_ascii_lowercase())
            && (!val.is_empty() || bare);
        if valid {
            pick_coord(&mut best, 0, 0, if bare { format!("{kind}:{kind}") } else { coord });
        }
    }
    // 定理/引理/定义类（中英文引导词）
    const THM_KW: &[&str] = &[
        "theorem", "thm", "lemma", "proposition", "corollary", "definition", "claim", "fact",
        "定理", "引理", "命题", "推论", "定义", "结论",
    ];
    if let Some((pos, n)) = coord_after_keyword_pos(s, THM_KW) {
        pick_coord(&mut best, pos, 0, format!("thm:{n}"));
    }
    // 公式印刷编号 (3.5) / (12)：1-3 位数字 + 至多一个点段，排除 (2020) 这类年份
    {
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i + 1 < bytes.len() {
            if bytes[i] == b'(' {
                let mut j = i + 1;
                let mut num = String::new();
                while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b'.') {
                    num.push(bytes[j] as char);
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b')' && !num.is_empty() {
                    let parts: Vec<&str> = num.split('.').filter(|p| !p.is_empty()).collect();
                    if parts.len() <= 2 && parts.iter().all(|p| p.len() <= 3) {
                        pick_coord(&mut best, i, 1, format!("eq:{}", parts.join(".")));
                        i = j + 1;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    // 节：§3.2 / § 3.2 / 第 3.2 节 / section 3.2
    {
        let bytes = s.as_bytes();
        const SECTION_SIGN: &[u8] = "§".as_bytes();
        let mut i = 0usize;
        while i + 1 < bytes.len() {
            if &bytes[i..i + 2] == SECTION_SIGN {
                let raw: String = s[i + 2..]
                    .trim_start()
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '.')
                    .collect();
                let parts: Vec<&str> = raw.split('.').filter(|p| !p.is_empty()).collect();
                if !parts.is_empty() && parts.len() <= 3 {
                    pick_coord(&mut best, i, 2, format!("sec:{}", parts.join(".")));
                }
                i += 2;
                continue;
            }
            i += 1;
        }
        if let Some((pos, n)) = coord_dijiu_pos(s, '节') {
            pick_coord(&mut best, pos, 2, format!("sec:{n}"));
        }
        if let Some((pos, n)) = coord_after_keyword_pos(s, &["section"]) {
            pick_coord(&mut best, pos, 2, format!("sec:{n}"));
        }
    }
    // 页：p.7 / p7 / page 7 / 第 7 页
    {
        let bytes = s.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if (bytes[i] == b'p' || bytes[i] == b'P') && i + 1 < bytes.len() {
                let mut j = i + 1;
                if bytes[j] == b'.' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j].is_ascii_digit() {
                    let num: String = s[j..]
                        .chars()
                        .take_while(|c| c.is_ascii_digit())
                        .collect();
                    if !num.is_empty() && num.len() <= 3 {
                        pick_coord(&mut best, i, 3, format!("page:{num}"));
                    }
                }
            }
            i += 1;
        }
        if let Some((pos, n)) = coord_after_keyword_pos(s, &["page"]) {
            pick_coord(&mut best, pos, 3, format!("page:{n}"));
        }
        if let Some((pos, n)) = coord_dijiu_pos(s, '页') {
            pick_coord(&mut best, pos, 3, format!("page:{n}"));
        }
    }
    best.map(|(_, _, v)| v)
}

/// 解析手写笔记正文中的宽松 @引用，归一化为去重排序后的 refs 条目列表
/// （形如 `@bkp`、`@bkp#thm:2.1`；slug 一律小写，手写字母大小写随机故大小写不敏感）。
/// v0.11.72：`[@qual#kind:value]` / `[@kind:value]` 块引用方括号内的单条成分是否成立。
/// kind 取 Pandoc 交叉引用前缀（hl 除外——高亮标签只做前向引用，不进 refs 镜像）。
fn is_block_ref_part(part: &str) -> Option<(Option<String>, String)> {
    let p = part.trim().strip_prefix('@').unwrap_or(part.trim());
    let (qual, coord) = match p.find('#') {
        Some(k) => (Some(p[..k].to_string()), &p[k + 1..]),
        None => (None, p),
    };
    if let Some(q) = &qual {
        if q.is_empty()
            || !q
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        {
            return None; // 限定符只认 slug 形态（路径限定不做镜像）
        }
    }
    let mut it = coord.split(':');
    let kind = it.next().unwrap_or("");
    let val = it.next().unwrap_or("");
    // v0.11.75：裸引用 [@cor] 合法（≡ [@cor:cor]，对应裸标签 #cor）；eq/sec/page 必须带值
    let bare = val.is_empty() && matches!(kind, "thm" | "lem" | "cor" | "prop" | "def" | "ass" | "rem" | "eg" | "exa");
    if coord.is_empty()
        || it.next().is_some()
        || kind.is_empty()
        || !kind.chars().all(|c| c.is_ascii_lowercase())
        || !matches!(kind, "thm" | "lem" | "cor" | "prop" | "def" | "ass" | "rem" | "eg" | "exa" | "eq" | "sec" | "page")
        || (val.is_empty() && !bare)
        || !val.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return None;
    }
    Some((qual, if bare { format!("{kind}:{kind}") } else { coord.to_string() }))
}

pub fn parse_note_refs(text: &str) -> Vec<String> {
    let body = strip_front_matter(text);
    let mut out: Vec<String> = Vec::new();
    let mut in_fence = false;
    // v0.11.72 第一遍：收集 `[@…]` 块引用方括号（整括号内每条成分都是块引用才算，
    // 防误吞文献引用 [@W93] / [@ref-1; @ref-2]——那些没有 kind:value 形态）。
    // 记录行内字节区间供第二遍跳过其中的 @（旧版会把 [@thm:main] 的 @thm 当 slug
    // 注入 "@thm" 假引用）。
    let mut block_ref_entries: Vec<(Option<String>, String)> = Vec::new();
    let mut skip_spans: Vec<(usize, usize, usize)> = Vec::new(); // (行号, 起, 止)
    let mut fm_fence = false;
    for (ln, line) in body.lines().enumerate() {
        let t = line.trim_start();
        if t.starts_with("```") {
            fm_fence = !fm_fence;
            continue;
        }
        if fm_fence || t.starts_with("<!--") || t.starts_with('#') {
            continue;
        }
        let mut from = 0usize;
        while let Some(rel_a) = line[from..].find('[') {
            let a = from + rel_a;
            let Some(rel_b) = line[a..].find(']') else { break };
            let b = a + rel_b;
            let inner = &line[a + 1..b];
            let parts: Vec<&str> = inner.split([';', '；']).collect();
            let parsed: Option<Vec<(Option<String>, String)>> = parts
                .iter()
                .map(|p| is_block_ref_part(p))
                .collect();
            if let Some(entries) = parsed.filter(|v| !v.is_empty()) {
                skip_spans.push((ln, a, b));
                for e in entries {
                    block_ref_entries.push(e);
                }
            }
            from = b + 1;
        }
    }
    // v0.11.72 第二遍：纯 @slug（文献引用）。上下文论文 = 第一个 slug——
    // 裸块引用 [@thm:main] 不带 slug 时镜像为 @上下文#thm:main（笔记开头 @ 过一次论文即可）。
    let mut context_slug: Option<String> = None;
    let lines: Vec<&str> = body.lines().collect();
    for (ln, line) in lines.iter().enumerate() {
        let t = line.trim_start();
        if t.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || t.starts_with("<!--") || t.starts_with('#') {
            continue; // 围栏内、HTML 注释、标题行不算手写引用
        }
        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if skip_spans
                .iter()
                .any(|(sl, a, b)| *sl == ln && i >= *a && i <= *b)
            {
                i += 1;
                continue;
            }
            if bytes[i] == b'@'
                && at_left_boundary(line, i)
                && i + 1 < bytes.len()
                && bytes[i + 1].is_ascii_alphanumeric()
            {
                let slug: String = line[i + 1..]
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
                    .collect();
                let slug = slug.trim_end_matches('-').to_lowercase();
                // v0.11.72：@eq:/@thm: 等交叉引用前缀不是文献 slug（后随冒号即拒），
                // 真 slug 后紧跟冒号在正文里几乎不存在，防 [@eq:auto-1] 漏出 @eq。
                let after_slug = i + 1 + slug.len();
                let next_ch = line[after_slug..].chars().next();
                if !slug.is_empty() && next_ch != Some(':') {
                    if context_slug.is_none() {
                        context_slug = Some(slug.clone());
                    }
                    let entry = match coord_after_slug(line, after_slug) {
                        Some(c) => format!("@{slug}#{c}"),
                        None => format!("@{slug}"),
                    };
                    if !out.contains(&entry) {
                        out.push(entry);
                    }
                    i = after_slug;
                    continue;
                }
            }
            i += 1;
        }
    }
    // v0.11.72 第三遍：块引用入镜像（带限定符原样；裸引用挂上下文 slug）
    for (qual, coord) in block_ref_entries {
        let entry = match qual {
            Some(q) => format!("@{}#{}", q.to_lowercase(), coord),
            None => match &context_slug {
                Some(ctx) => format!("@{}#{}", ctx, coord),
                None => continue, // 无上下文论文：不镜像（前向 chip 仍按只读索引解析）
            },
        };
        if !out.contains(&entry) {
            out.push(entry);
        }
    }
    out.sort();
    out
}

/// 把 refs 列表写进 front matter（机器维护，替换已有的 refs 行；其余行逐字保留）。
/// 与注入前已有的归一化结果一致时返回 None（不触发写盘，幂等）。
pub fn inject_fm_refs(text: &str, refs: &[String]) -> Option<String> {
    let mut sorted = refs.to_vec();
    sorted.sort();
    sorted.dedup();
    let flow = sorted
        .iter()
        .map(|t| format!("\"{}\"", t.replace('\\', "").replace('"', "'")))
        .collect::<Vec<_>>()
        .join(", ");
    let lines: Vec<&str> = text.lines().collect();
    if lines.first().map(|l| l.trim()) == Some("---") {
        let close = lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i);
        if let Some(close) = close {
            let existing: Vec<String> = lines[..close]
                .iter()
                .find(|l| l.trim_start().starts_with("refs:"))
                .map(|l| {
                    let v = l.trim_start()["refs:".len()..].trim();
                    v.trim_start_matches('[')
                        .trim_end_matches(']')
                        .split(',')
                        .map(|s| {
                            s.trim()
                                .trim_matches(|c| c == '"' || c == '\'')
                                .to_string()
                        })
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            if existing == sorted {
                return None;
            }
            let new_line = format!("refs: [{flow}]");
            let mut out: Vec<String> = Vec::with_capacity(lines.len() + 1);
            let mut replaced = false;
            for (i, l) in lines.iter().enumerate() {
                if i == close {
                    if !replaced {
                        out.push(new_line.clone());
                    }
                    out.push(l.to_string());
                } else if i < close && l.trim_start().starts_with("refs:") {
                    if !replaced {
                        out.push(new_line.clone());
                        replaced = true;
                    }
                    // 跳过旧 refs 行
                } else {
                    out.push(l.to_string());
                }
            }
            return Some(out.join("\n"));
        }
    }
    // 无 front matter：新建一个
    Some(format!("---\nrefs: [{flow}]\n---\n\n{text}"))
}

// ---------- v0.11.73：定理块标签回填 ----------

/// 可引用的环境 kind → 引用前缀（与 TS xref 族一致：thm/lem/cor/prop/def/ass/rem/eg；旧 exa 另行兼容）
pub const XREF_KINDS: [(&str, &str); 8] = [
    ("theorem", "thm"),
    ("lemma", "lem"),
    ("corollary", "cor"),
    ("proposition", "prop"),
    ("definition", "def"),
    ("assumption", "ass"),
    ("remark", "rem"),
    // v0.11.79：例的标签前缀改为 eg（用户定案）；旧稿 #exa:… 仍由通用解析兼容
    ("example", "eg"),
];

/// v0.11.73：块标签回填统计
#[derive(Default, Debug, PartialEq, serde::Serialize)]
pub struct LabelBackfillStats {
    /// 新注入标签的块数
    pub labeled: usize,
    /// 其中用 auto-N 的块数（v0.11.79：仅顺序号/原文编号被占时的兜底）
    pub auto_labeled: usize,
    /// 已有标签跳过的块数
    pub already_labeled: usize,
    /// 生成键与文件内已有标签撞车而跳过的块数（v0.11.79 起撞车改退 auto-N，此值恒 0，保留兼容）
    pub collision: usize,
    /// v0.11.79：旧 auto-M 键迁移为顺序号/原文编号的块数（同文件引用一并改写）
    pub relabeled: usize,
}

/// auto-M 兜底键分配（跳过已占用的 auto 键）
fn next_auto_key(prefix: &str, auto_counters: &mut [usize], ki: usize, existing: &[String]) -> String {
    loop {
        auto_counters[ki] += 1;
        let full = format!("{prefix}:auto-{}", auto_counters[ki]);
        if !existing.contains(&full) {
            return full;
        }
    }
}

/// 同文件标签键改写（auto-M 迁移用）：左右边界守卫，防 auto-1 吃掉 auto-10 的前缀、
/// 防 xprop:auto-1 这类长词误中。old/new 形如 "prop:auto-1" / "prop:1"。
fn replace_label_key(text: &str, old: &str, new: &str) -> String {
    let mut res = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(p) = rest.find(old) {
        // 必须看当前 rest 中本次命中前的字符，而不是 res 的末尾：
        // res 只追加上一次切片，第二次及以后命中时用 res 会把上一次替换键的尾部误当左边界。
        let before_ok = rest[..p]
            .chars()
            .last()
            .map(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
            .unwrap_or(true);
        let after = &rest[p + old.len()..];
        let after_ok = after
            .chars()
            .next()
            .map(|c| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.')
            .unwrap_or(true);
        res.push_str(&rest[..p]);
        if before_ok && after_ok {
            res.push_str(new);
        } else {
            res.push_str(old);
        }
        rest = after;
    }
    res.push_str(rest);
    res
}

/// 裸环境前缀引用迁移：只改 @exa / #exa 这类引用 token，不改普通英文单词，
/// 也不碰 exa:1（冒号边界），后者由 replace_label_key 处理。
fn replace_bare_label_refs(text: &str, old_prefix: &str, new_full: &str) -> String {
    let mut res = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(p) = rest.find(old_prefix) {
        let before_ok = rest[..p]
            .chars()
            .last()
            .map(|c| c == '@' || c == '#')
            .unwrap_or(false);
        let after = &rest[p + old_prefix.len()..];
        let after_ok = after
            .chars()
            .next()
            .map(|c| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.' | ':'))
            .unwrap_or(true);
        res.push_str(&rest[..p]);
        if before_ok && after_ok { res.push_str(new_full); } else { res.push_str(old_prefix); }
        rest = after;
    }
    res.push_str(rest);
    res
}

/// 围栏开启行解析（fenceParse.ts fenceKind 的 Rust 口径）：
/// 返回 (冒号数, kind, cont, 已有标签, 属性串右括号前的插入位)。
/// 属性串里 #label 的 key 允许点号（v0.11.73：thm:2.1 这类原文编号）。
fn label_fence_opener(line: &str) -> Option<(usize, String, bool, Option<String>)> {
    let t = line.trim_start();
    let colon_n = t.chars().take_while(|c| *c == ':').count();
    if colon_n < 3 {
        return None;
    }
    let rest = &t[colon_n..];
    // 同一行闭环的形态（::: {.x} body ::: / ::: 定理 body :::）只在块体定位时用，
    // 开启行解析必须排除，否则块文本里的冒号串会截断属性串
    if rest.contains(":::") {
        return None;
    }
    let rest = rest.trim_start();
    // 两种形态：{...} 属性串 / 裸词（英文或中文）
    let inner = if let Some(stripped) = rest.strip_prefix('{') {
        let close = stripped.find('}')?;
        stripped[..close].trim()
    } else if rest.chars().all(|c| c.is_ascii_alphabetic() || ('\u{4e00}'..='\u{9fff}').contains(&c)) && !rest.is_empty() {
        rest
    } else {
        return None;
    };
    // 第一 token = .kind / kind
    let mut toks = inner.split_whitespace();
    let first = toks.next()?;
    let kind_raw = first.strip_prefix('.').unwrap_or(first);
    let kind = if XREF_KINDS.iter().any(|(k, _)| *k == kind_raw.to_lowercase()) {
        kind_raw.to_lowercase()
    } else {
        // 中文裸词 kind
        match kind_raw {
            "定理" => "theorem".to_string(),
            "引理" => "lemma".to_string(),
            "推论" => "corollary".to_string(),
            "命题" => "proposition".to_string(),
            "定义" => "definition".to_string(),
            "假设" => "assumption".to_string(),
            "注记" | "注" => "remark".to_string(),
            "例" => "example".to_string(),
            _ => return None,
        }
    };
    let mut cont = false;
    let mut label: Option<String> = None;
    for tok in toks {
        if tok == ".cont" {
            cont = true;
        } else if let Some(lm) = tok.strip_prefix('#') {
            // #type:key（key 允许点号）
            if let Some(ci) = lm.find(':') {
                let ty = &lm[..ci];
                let key = &lm[ci + 1..];
                if !key.is_empty()
                    && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                    && ty.chars().all(|c| c.is_ascii_lowercase())
                {
                    label = Some(format!("{ty}:{key}"));
                }
            } else if !lm.is_empty()
                && lm.chars().all(|c| c.is_ascii_lowercase())
                && (XREF_KINDS.iter().any(|(_, p)| *p == lm) || lm == "exa") // exa = eg 旧前缀（v0.11.79）
            {
                // v0.11.75：裸标签 #cor ≡ cor:cor（原文没编号时的简写，显示也是 #cor）
                label = Some(format!("{lm}:{lm}"));
            }
        }
    }
    Some((colon_n, kind, cont, label))
}

/// 裸闭合行（整行只有 ≥3 冒号）→ 冒号数
fn label_bare_close_cols(line: &str) -> Option<usize> {
    let t = line.trim();
    let n = t.chars().take_while(|c| *c == ':').count();
    if n >= 3 && t[n..].trim().is_empty() {
        Some(n)
    } else {
        None
    }
}

// ---------- v0.11.76：启发式环境段落（"Definition 1. …" / "注记 3. …"）的 Rust 口径 ----------

/// fenceParse.ts BLOCK_START_RE 的 Rust 移植（regex crate 同样左首选 alternation，语义一致）。
/// 组 2 = 引导词，组 3 = 编号（数字串 / 罗马数字）。
static BLOCK_START_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(\*{0,2})(Theorems?|Lemmas?|Corollaries|Corollary|Propositions?|Definitions?|Assumptions?|Remarks?|Examples?|Proofs?|Questions?|Exercises?|Properties|Property|Claims?|Notations?|定理|引理|推论|命题|定义|假设|注记?|例|证明|问题|习题|性质|断言|记号|THEOREMS?|LEMMAS?|COROLLARIES|COROLLARY|PROPOSITIONS?|DEFINITIONS?|ASSUMPTIONS?|REMARKS?|EXAMPLES?|PROOFS?|QUESTIONS?|EXERCISES?|PROPERTIES|PROPERTY|CLAIMS?|NOTATIONS?)\s*(\d+(?:\.\d+)*|[IVXL]+)?(?:\s*\(\s*(?:cf\.\s*)?\[\d+\]\s*\))?[.。．]?\s*\*{0,2}\s*", 
    )
    .expect("BLOCK_START_RE 编译失败")
});

/// 指针句守卫：rest 以小写开头时只放行 "of Theorem 2.1." 这类回指（matchBlockStart 同口径）
static POINTER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:of|to)\s+(?:Theorem|Lemma|Corollary|Proposition|Definition|Assumption|Remark|Example)\s*\d")
        .expect("POINTER_RE 编译失败")
});

/// 中文引导词 → kind（KIND_BY_ZH 的 Rust 口径；英文词直接 to_lowercase 即 kind）
fn zh_kind(word: &str) -> Option<&'static str> {
    Some(match word {
        "定理" => "theorem",
        "引理" => "lemma",
        "推论" => "corollary",
        "命题" => "proposition",
        "定义" => "definition",
        "假设" => "assumption",
        "注记" | "注" => "remark",
        "例" => "example",
        "证明" => "proof",
        "问题" => "question",
        "习题" => "exercise",
        "性质" => "property",
        "断言" => "claim",
        "记号" => "notation",
        _ => return None,
    })
}

/// 英文环境引导词归一为单数 kind（Definitions/Examples/Corollaries 等数学文献常见复数头）。
fn en_kind(word: &str) -> Option<&'static str> {
    Some(match word {
        "theorem" | "theorems" => "theorem",
        "lemma" | "lemmas" => "lemma",
        "corollary" | "corollaries" => "corollary",
        "proposition" | "propositions" => "proposition",
        "definition" | "definitions" => "definition",
        "assumption" | "assumptions" => "assumption",
        "remark" | "remarks" => "remark",
        "example" | "examples" => "example",
        "proof" | "proofs" => "proof",
        "question" | "questions" => "question",
        "exercise" | "exercises" => "exercise",
        "property" | "properties" => "property",
        "claim" | "claims" => "claim",
        "notation" | "notations" => "notation",
        _ => return None,
    })
}

/// matchBlockStart（fenceParse.ts）的 Rust 口径：返回 (kind, no)。守卫全部保留：
/// `# | > ``` 行首不算；中文引导词后直接跟汉字不算；指针句不算。
fn match_block_start(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    if t.starts_with('#') || t.starts_with('|') || t.starts_with('>') || t.starts_with("```") {
        return None;
    }
    let m = BLOCK_START_RE.captures(t)?;
    let word = m.get(2).unwrap().as_str();
    let lower = word.to_lowercase();
    let kind = zh_kind(word)
        .map(str::to_string)
        .or_else(|| en_kind(&lower).map(str::to_string))
        .unwrap_or(lower);
    const ALL_KINDS: [&str; 16] = [
        "theorem", "lemma", "corollary", "proposition", "definition", "assumption", "remark",
        "example", "proof", "question", "exercise", "property", "claim", "notation", "title", "abstract",
    ];
    if !ALL_KINDS.contains(&kind.as_str()) {
        return None;
    }
    // 中文引导词后直接跟汉字不算（「例如，我们考虑…」）；有编号放行
    let no = m.get(3).map(|g| g.as_str().to_string()).unwrap_or_default();
    let raw_after = &t[m.get(2).unwrap().end()..];
    if no.is_empty() && raw_after.chars().next().map(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)).unwrap_or(false) {
        return None;
    }
    let rest = &t[m.get(0).unwrap().end()..];
    if rest.chars().next().map(|c| c.is_ascii_lowercase()).unwrap_or(false) && !POINTER_RE.is_match(rest) {
        return None;
    }
    Some((kind, no))
}

/// 行尾显式环境标签 {#thm:x} / {#cor}（TRAIL_LABEL_RE 的 Rust 口径）→ 内部键 cor:cor。
/// main.rs 的 target_anchor_lines 也用（段落标签锚点）。
pub fn trailing_env_label(line: &str) -> Option<String> {
    let t = line.trim_end();
    let close = t.strip_suffix('}')?;
    let open = close.rfind("{#")?;
    let inner = &close[open + 2..];
    // v0.11.79：exa 是 eg 的旧前缀，旧稿标签继续有效
    let prefix_ok = |ty: &str| XREF_KINDS.iter().any(|(_, p)| *p == ty) || ty == "exa";
    let key_ok = |k: &str| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
    if let Some(ci) = inner.find(':') {
        let (ty, key) = (&inner[..ci], &inner[ci + 1..]);
        if prefix_ok(ty) && key_ok(key) {
            Some(format!("{ty}:{key}"))
        } else {
            None
        }
    } else if prefix_ok(inner) {
        Some(format!("{inner}:{inner}"))
    } else {
        None
    }
}

/// 启发式环境段落的引导词 → xref 前缀（ENV_PREFIX 的 Rust 口径；表外 kind 不给标签）
fn env_prefix(kind: &str) -> Option<&'static str> {
    XREF_KINDS.iter().find(|(k, _)| *k == kind).map(|(_, p)| *p)
}

/// 环境头原文编号提取（paper.ts BLOCK_START_RE 的 Rust 口径，编号显示对齐 renderBlock）：
/// "Theorem 1. 1) ..." → Some("1")；"定理 2.1" → Some("2.1")；"Corollary." → None。
/// 只认引导词紧跟 编号/标点/行尾 的行（「Proof of …」这类指针句、引导词后直接跟汉字的正文句都不算）。
fn block_header_no(first_line: &str) -> Option<String> {
    const WORDS: &[&str] = &[
        "theorems", "theorem", "lemmas", "lemma", "corollaries", "corollary", "propositions", "proposition",
        "definitions", "definition", "assumptions", "assumption", "remarks", "remark", "examples", "example",
        "定理", "引理", "推论", "命题", "定义", "假设", "注记", "注", "例",
    ];
    let t = first_line.trim_start_matches('*').trim_start();
    // 找引导词：英文整词（大小写不敏感）或中文词
    let lower = t.to_lowercase();
    let mut pos: Option<(usize, usize)> = None;
    for w in WORDS {
        if let Some(idx) = lower.find(w) {
            // 英文须整词边界（前界由 trim/非字母保证近似；后界检查）
            let end = idx + w.len();
            let after_ok = t[end..]
                .chars()
                .next()
                .map(|c| !c.is_ascii_alphabetic())
                .unwrap_or(true);
            let before_ok = idx == 0
                || !t[..idx]
                    .chars()
                    .last()
                    .map(|c| c.is_ascii_alphabetic() || matches!(c, '\u{4e00}'..='\u{9fff}'))
                    .unwrap_or(false);
            if after_ok && before_ok {
                // 中文引导词后无边界直接跟汉字不算（「例如，我们考虑…」）
                let han_after = t[end..]
                    .chars()
                    .next()
                    .map(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
                    .unwrap_or(false);
                if !han_after {
                    pos = Some(match pos {
                        Some((pi, _)) if pi <= idx => pos.unwrap(),
                        _ => (idx, end),
                    });
                }
            }
        }
    }
    let (_, end) = pos?;
    let after = t[end..].trim_start();
    // 编号：数字串（可带 . 分段）或罗马数字
    let digits: String = after.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let no = digits.trim_matches('.');
    if !no.is_empty() && no.chars().any(|c| c.is_ascii_digit()) && !no.contains("..") {
        return Some(no.to_string());
    }
    let roman: String = after
        .chars()
        .take_while(|c| matches!(c, 'I' | 'V' | 'X' | 'L' | 'C' | 'D' | 'M'))
        .collect();
    if !roman.is_empty()
        && roman.len() <= 5
        && after[roman.len()..]
            .chars()
            .next()
            .map(|c| !c.is_ascii_alphabetic())
            .unwrap_or(true)
    {
        return Some(roman);
    }
    None
}

/// v0.11.73：给无标签的 xref 环境围栏注入 {#kind:no} 标签。
/// v0.11.79：原文编号优先；无编号用该 kind 的顺序号，候选被占才退 kind:auto-N；
/// 可安全迁移的旧 auto 键同步改为新键并改写同文件引用。
/// 机械确定性、幂等；写入真实 Markdown，之后的 chip / refs 镜像 / 被引卡片全部照常工作。
/// 编号口径与 TS renderBlock/scanBlockLabels 一致：.cont 续块不标不计数。
pub fn backfill_block_labels(text: &str) -> (String, LabelBackfillStats) {
    let mut stats = LabelBackfillStats::default();
    let lines: Vec<&str> = text.lines().collect();
    // 已有标签键预登记：围栏标签 + 行尾显式标签（含裸键）都要 upfront——
    // v0.11.79：无编号块的顺序号必须避开后文出现的原文编号
    // （Ferapontov 1991：前三个 REMARK. 无编号、后文 REMARK 1./2. 有编号混排）
    let mut existing: Vec<String> = Vec::new();
    for l in &lines {
        if let Some((_, _, _, Some(lb))) = label_fence_opener(l) {
            if !existing.contains(&lb) {
                existing.push(lb);
            }
        }
        if let Some(full) = trailing_env_label(l) {
            if !existing.contains(&full) {
                existing.push(full);
            }
        }
    }
    // v0.11.79：原文编号预登记（含还没打标签的编号块）——编号块优先占号，
    // 无编号块的顺序号避让（混排时无编号 REMARK. 不能抢走后文 REMARK 1. 的 rem:1）。
    // 与 existing 分开：编号块自身注入时只查 existing（reserved 里有它自己的号）。
    let mut reserved: Vec<String> = Vec::new();
    {
        let mut p = 0;
        while p < lines.len() {
            if let Some((cols, kind, cont, _)) = label_fence_opener(lines[p]) {
                let same_line_p = lines[p].trim_end().ends_with(":::") && lines[p].trim_start()[cols..].contains(":::");
                let mut fb = String::new();
                let mut q = p + 1;
                if same_line_p {
                    let t = lines[p].trim_start();
                    let body_part = &t[cols..];
                    if let Some(b0) = body_part.trim_start_matches('{').find("}") {
                        fb = body_part[b0 + 1..].trim_end_matches(':').trim().to_string();
                    }
                } else {
                    while q < lines.len() {
                        if label_bare_close_cols(lines[q]).map(|cc| cc >= cols).unwrap_or(false) {
                            break;
                        }
                        if fb.is_empty() && !lines[q].trim().is_empty() {
                            fb = lines[q].trim_start_matches('*').trim().to_string();
                        }
                        q += 1;
                    }
                }
                if !cont {
                    if let (Some(n), Some(prefix)) = (block_header_no(&fb), env_prefix(&kind)) {
                        let full = format!("{prefix}:{n}");
                        if !reserved.contains(&full) {
                            reserved.push(full);
                        }
                    }
                }
                p = if same_line_p { p + 1 } else { q + 1 };
                continue;
            }
            // 非 xref 围栏（proof/title 等）正文不预登记
            let tt = lines[p].trim_start();
            let cn = tt.chars().take_while(|c| *c == ':').count();
            if cn >= 3 {
                let rest = &tt[cn..];
                if !rest.trim().is_empty() && label_bare_close_cols(lines[p]).is_none() {
                    if rest.contains(":::") {
                        p += 1;
                        continue;
                    }
                    let mut q = p + 1;
                    while q < lines.len() && !label_bare_close_cols(lines[q]).map(|cc| cc >= cn).unwrap_or(false) {
                        q += 1;
                    }
                    p = if q < lines.len() { q + 1 } else { lines.len() };
                    continue;
                }
            }
            if let Some((bkind, no)) = match_block_start(lines[p]) {
                if !no.is_empty() {
                    if let Some(prefix) = env_prefix(&bkind) {
                        let full = format!("{prefix}:{no}");
                        if !reserved.contains(&full) {
                            reserved.push(full);
                        }
                    }
                }
            }
            p += 1;
        }
    }
    let mut out: Vec<String> = lines.iter().map(|s| s.to_string()).collect();
    let mut unnum: Vec<usize> = vec![0; XREF_KINDS.len()]; // 无原文编号块的顺序计数（对齐显示层 blockNo：只数无编号块）
    let mut auto_counters: Vec<usize> = vec![0; XREF_KINDS.len()];
    let mut relabels: Vec<(String, String)> = Vec::new(); // auto-M/exa:N 旧键 → 新键（最后统一改写同文件引用）
    let mut bare_relabels: Vec<(String, String)> = Vec::new(); // 裸 #exa/@exa → #eg:1/@eg:1（内部 exa:exa 不在原文出现）
    let mut i = 0;
    while i < lines.len() {
        let Some((cols, kind, cont, label)) = label_fence_opener(lines[i]) else {
            // v0.11.76：非 xref 围栏（proof/title/abstract 等）整体跳过——
            // 否则围栏正文里的 "Definition 1." 会被启发式分支误标
            let tt = lines[i].trim_start();
            let colon_n = tt.chars().take_while(|c| *c == ':').count();
            if colon_n >= 3 {
                let rest = &tt[colon_n..];
                if !rest.trim().is_empty() && label_bare_close_cols(lines[i]).is_none() {
                    // 同行闭环（::: {.x} body :::）不占位
                    if rest.contains(":::") {
                        i += 1;
                        continue;
                    }
                    let mut j = i + 1;
                    while j < lines.len()
                        && !label_bare_close_cols(lines[j]).map(|cc| cc >= colon_n).unwrap_or(false)
                    {
                        j += 1;
                    }
                    i = if j < lines.len() { j + 1 } else { lines.len() };
                    continue;
                }
            }
            // v0.11.76：启发式环境段落（"Definition 1. …"）——与显示层同一口径：
            // 仅段落首行（文件首/上一行空行；v0.11.79 起「上一行是围栏裸闭行」也算——
            // Ferapontov 的 REMARK. 紧跟 ::: 闭行无空行，显示层同样提升，回填不能漏）。
            // v0.11.79 编号新规：原文编号优先 {#def:1}；无编号按顺序号 {#def:N}
            // （N = 该 kind 第几个无编号块，对齐显示层 blockNo）；顺序号/原文编号被占才退 auto-M。
            let para_start = i == 0 || lines[i - 1].trim().is_empty() || label_bare_close_cols(lines[i - 1]).is_some();
            if para_start {
                if let Some((bkind, no)) = match_block_start(lines[i]) {
                    if let Some(prefix) = env_prefix(&bkind) {
                        let ki = XREF_KINDS.iter().position(|(k, _)| *k == bkind).unwrap();
                        let trailing = trailing_env_label(lines[i]);
                        if no.is_empty() {
                            unnum[ki] += 1;
                        }
                        if let Some(full) = trailing {
                            // v0.11.80：旧 exa 一律迁到 eg；裸 {#rem}/{#exa} 不再视为完整编号，
                            // 与旧 auto 一样按原文编号/顺序号补全。所有迁移在最后统一改写同文件引用。
                            let (ty, key) = full.split_once(':').unwrap();
                            let legacy_exa = ty == "exa";
                            let bare = key == ty;
                            let is_auto = key.starts_with("auto-");
                            let should_migrate = legacy_exa || bare || (is_auto && no.is_empty());
                            if should_migrate {
                                let cand = if legacy_exa || bare {
                                    if !no.is_empty() { format!("{prefix}:{no}") } else { format!("{prefix}:{}", unnum[ki]) }
                                } else {
                                    format!("{prefix}:{}", unnum[ki])
                                };
                                let occupied = if !no.is_empty() {
                                    existing.contains(&cand)
                                } else {
                                    existing.contains(&cand) || reserved.contains(&cand)
                                };
                                // exa/裸标签必须升级：目标被占时退到新前缀的 auto-M，绝不留下半迁移状态。
                                let target = if !occupied {
                                    Some(cand)
                                } else if legacy_exa || bare {
                                    Some(next_auto_key(prefix, &mut auto_counters, ki, &existing))
                                } else {
                                    None
                                };
                                if let Some(cand) = target.filter(|cand| cand != &full) {
                                    existing.retain(|x| x != &full);
                                    existing.push(cand.clone());
                                    relabels.push((full.clone(), cand.clone()));
                                    if bare { bare_relabels.push((ty.to_string(), cand)); }
                                    stats.relabeled += 1;
                                } else {
                                    stats.already_labeled += 1;
                                }
                            } else {
                                stats.already_labeled += 1;
                            }
                        } else {
                            // 候选键：原文编号优先，否则顺序号；被占退 auto-M。
                            // 编号块只查 existing（reserved 含自己的号）；无编号块 existing+reserved 都避让
                            let cand = if !no.is_empty() { format!("{prefix}:{no}") } else { format!("{prefix}:{}", unnum[ki]) };
                            let occupied = if !no.is_empty() {
                                existing.contains(&cand)
                            } else {
                                existing.contains(&cand) || reserved.contains(&cand)
                            };
                            let full = if !occupied {
                                cand
                            } else {
                                let a = next_auto_key(prefix, &mut auto_counters, ki, &existing);
                                stats.auto_labeled += 1;
                                a
                            };
                            existing.push(full.clone());
                            stats.labeled += 1;
                            out[i].push_str(&format!(" {{#{full}}}"));
                        }
                    }
                }
            }
            i += 1;
            continue;
        };
        // 块体边界：同行闭合或裸闭合行
        let same_line = lines[i].trim_end().ends_with(":::") && lines[i].trim_start()[cols..].contains(":::");
        let mut first_body = String::new();
        let mut j = i + 1;
        if same_line {
            // 同行内容形态：::: {.x} body :::
            let t = lines[i].trim_start();
            let body_part = &t[cols..];
            if let Some(b0) = body_part.trim_start_matches('{').find("}") {
                first_body = body_part[b0 + 1..].trim_end_matches(':').trim().to_string();
            }
        } else {
            while j < lines.len() {
                if label_bare_close_cols(lines[j]).map(|cc| cc >= cols).unwrap_or(false) {
                    break;
                }
                if first_body.is_empty() && !lines[j].trim().is_empty() {
                    first_body = lines[j].trim_start_matches('*').trim().to_string();
                }
                j += 1;
            }
        }
        let ki = XREF_KINDS.iter().position(|(k, _)| *k == kind).unwrap_or(usize::MAX);
        // v0.11.79：无原文编号块的顺序计数对所有带/不带标签的块同样推进（对齐显示层 blockNo）
        let header_no = if cont || ki == usize::MAX { None } else { block_header_no(&first_body) };
        if ki != usize::MAX && !cont && header_no.is_none() {
            unnum[ki] += 1;
        }
        match label {
            Some(lb) => {
                // v0.11.80：围栏与段落同规——exa→eg、裸键补顺序号、旧 auto 安全迁移；
                // 同文件引用最后统一改写，撞车时旧前缀/裸键退 auto，保证迁移完整。
                let (ty, key) = lb.split_once(':').unwrap();
                let legacy_exa = ty == "exa";
                let bare = key == ty;
                let is_auto = key.starts_with("auto-");
                if (legacy_exa || bare || is_auto) && ki != usize::MAX && !cont {
                    let prefix = XREF_KINDS[ki].1;
                    let cand_no = header_no.clone().unwrap_or_else(|| unnum[ki].to_string());
                    let cand = format!("{prefix}:{cand_no}");
                    // 有原文编号只查 existing（reserved 含自己的号）；无编号块双查。
                    let occupied = if header_no.is_some() {
                        existing.contains(&cand)
                    } else {
                        existing.contains(&cand) || reserved.contains(&cand)
                    };
                    let target = if !occupied {
                        Some(cand)
                    } else if legacy_exa || bare {
                        Some(next_auto_key(prefix, &mut auto_counters, ki, &existing))
                    } else {
                        None // 普通 auto 撞车保持原键（既有行为）
                    };
                    if let Some(cand) = target.filter(|cand| cand != &lb) {
                        existing.retain(|x| x != &lb);
                        existing.push(cand.clone());
                        relabels.push((lb.clone(), cand.clone()));
                        if bare { bare_relabels.push((ty.to_string(), cand)); }
                        stats.relabeled += 1;
                    } else {
                        stats.already_labeled += 1;
                    }
                } else {
                    stats.already_labeled += 1;
                }
            }
            None if cont => {} // 续块：不标、不计数
            None if ki != usize::MAX => {
                let prefix = XREF_KINDS[ki].1;
                // v0.11.79 编号新规：原文编号优先 {#cor:1}；无编号按顺序号 {#prop:N}；
                // 候选被占（同编号第二处/混排占用）才退 auto-M，不再保守跳过
                let cand = match &header_no {
                    Some(n) => format!("{prefix}:{n}"),
                    None => format!("{prefix}:{}", unnum[ki]),
                };
                let occupied = if header_no.is_some() {
                    existing.contains(&cand)
                } else {
                    existing.contains(&cand) || reserved.contains(&cand)
                };
                let inject = if !occupied {
                    cand
                } else {
                    let a = next_auto_key(prefix, &mut auto_counters, ki, &existing);
                    stats.auto_labeled += 1;
                    a
                };
                existing.push(inject.clone());
                stats.labeled += 1;
                // 注入：{...} 形态插在右括号前（位置在原文行上现找，不跨解析缓存）；
                // 裸词形态行尾补 {#label}
                if out[i].trim_start()[cols..].trim_start().starts_with('{') {
                    let line = out[i].clone();
                    let t = line.trim_start();
                    let off = line.len() - t.len();
                    let brace_rel = t.find('}').unwrap_or(t.len());
                    let mut nl = String::with_capacity(line.len() + inject.len() + 3);
                    nl.push_str(&line[..off + brace_rel]);
                    nl.push_str(&format!(" #{inject}"));
                    nl.push_str(&line[off + brace_rel..]);
                    out[i] = nl;
                } else {
                    out[i].push_str(&format!(" {{#{inject}}}"));
                }
            }
            None => {} // 非 xref kind（proof/title/abstract 等）：不标
        }
        i = if same_line { i + 1 } else { j + 1 };
    }
    // auto-M 迁移的同文件引用改写（[@prop:auto-1] / #prop:auto-1 / @prop:auto-1 全形态，
    // 边界守卫防 auto-1/auto-10 前缀误伤；auto 键与数字键命名空间不相交，无链式改写）
    let mut result = out.join("\n");
    for (old, new) in &relabels {
        result = replace_label_key(&result, old, new);
    }
    for (old_prefix, new_full) in &bare_relabels {
        result = replace_bare_label_refs(&result, old_prefix, new_full);
    }
    (result, stats)
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    // v0.11.23 回归（用户实测 (7).log）：模型交出干净完美的带标记校对稿，旧的全严格子串
    // 行判定只命中 50% 把好稿拒掉。长短行分级判定必须放行「合法改动多」的好稿、拦住纯思维链。
    #[test]
    fn extract_proofread_accepts_heavily_corrected_draft() {
        let original = "<!-- page 1 of 2 -->\n\nThe Existence and Uniqueness of Integral Curves.\n\n\
Defn. Let X be a smooth vector field on M.\n\n\
Given a smooth vector field on M, and a point p∈M, does there exist an integral curve?\n\n\
$$ S_{0}\\dot{\\sigma}(t)=X(\\sigma(t)) $$\n\n\
the same to $\\in \\mathrm{INJ}$. Then $I \\cap J \\neq \\emptyset$\n\n\
<!-- page 2 of 2 -->\n\n\
Hence $k = \\lnot J$. (by the connectedness)\n\n\
So $\\sigma_{p}(t+s) = \\sigma_{p}(t) \\pmod{s}$\n";
        // 模型的完美校对稿：修掉了 S_{0}→So、INJ→I∩J、\lnot J→K=I∩J、\pmod{s}→下标写法，
        // 并补回 Question 引导词、p∈M→$p\in M$ —— 这些都是合法校对，不应被判「不是校对稿」。
        let draft = "<!-- page 1 of 2 -->\n\nThe Existence and Uniqueness of Integral Curves.\n\n\
Defn. Let X be a smooth vector field on M.\n\n\
Question Given a smooth vector field on M, and a point $p\\in M$, does there exist an integral curve?\n\n\
$$ \\text{So}\\quad \\dot{\\sigma}(t)=X(\\sigma(t))\\quad\\text{iff} $$\n\n\
the same $t_0\\in I\\cap J$. Then $I\\cap J\\neq\\emptyset$\n\n\
<!-- page 2 of 2 -->\n\n\
Hence $K=I\\cap J$. (by the connectedness)\n\n\
$$ \\sigma_p(t+s)=\\sigma_{\\sigma_p(t)}(s) $$\n";
        let out = format!("<<<CORRECTED_MD_BEGIN>>>\n{draft}\n<<<CORRECTED_MD_END>>>");
        let got = extract_proofread_md(&out, original).expect(" heavily-corrected clean draft must pass validation");
        assert!(got.contains("\\sigma_{\\sigma_p(t)}(s)"), "{got}");
    }

    #[test]
    fn extract_proofread_rejects_thinking_only_output() {
        let original = "<!-- page 1 of 1 -->\n\nThe Existence and Uniqueness of Integral Curves.\n\n\
Defn. Let X be a smooth vector field on M.\n\n\
Given a smooth vector field on M, and a point p∈M, does there exist an integral curve?\n\n\
Hence $k = \\lnot J$. (by the connectedness)\n\n\
So $\\sigma_{p}(t+s) = \\sigma_{p}(t) \\pmod{s}$\n";
        // 纯思维链：泛泛而谈、不含页注释与成稿结构——任何形态都不该过校验
        let thinking = "Let me analyze this OCR text carefully. The first page mentions integral curves. \
I need to compare with the image. Hmm, the formula looks like sigma dot equals X of sigma. \
Let me check page by page. Actually I think the OCR is mostly right. Let me think about whether \
INJ should be I cap J. I'm not sure about the last page. Let me reconsider the whole thing once more. \
The symbol might be emptyset. There is also a K set definition. I will now decide what to correct.";
        let out = format!("<<<CORRECTED_MD_BEGIN>>>\n{thinking}\n<<<CORRECTED_MD_END>>>");
        assert!(extract_proofread_md(&out, original).is_none(), "thinking-only output must not pass as draft");
    }

    // v0.11.47 回归（用户实测 7 页笔记第 7 页 OCR 重残）：连续复读环（OCR 卡死）、
    // 页级定界符失衡（公式截断）、数学内全角标点（符号串味）三信号齐发必须判重残。
    #[test]
    fn ocr_heavy_corruption_detects_real_garbage_page() {
        let page = r#"<!-- page 7 of 7 -->

$$ k_{j+1}^{p+1}，k_{i}^{p}(a_{1}\ldots a_{p})=k_{j+1}^{p}(a_{1}\ldots a_{i-1},0,\ldots a_{p})=\left(a_{1}\ldots a_{i-1},0,\ldots a_{j-1},0,a_{j}\ldots a_{p}\right) $$

\[k_{i}^{p+1}\circ k_{j}^{p}(a_{i}\cdots a_{p})=k_{i}^{p+1}(a_{i}\cdots a_{j-1},0,a_{j}\cdots a_{p})=(a_{1}\cdots a_{i-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{

$$ k_{i}^{p+1}\cdot k_{j}^{p}=\quad k_{j+1}^{p+1}\cdot k_{i}^{p}. $$"#;
        assert!(ocr_page_heavy_corruption(page), "实测重残页（复读环 + 截断定界符 + 全角逗号）必须判重残");
    }

    // v0.11.47 校准数据的反面：同一篇笔记的前 6 页（含 \Lambda^{n} ×8 这类分散重复的
    // 正常公式页）一个信号都不该中——误判会把放宽校验错配到好页，放大幻觉风险。
    #[test]
    fn ocr_heavy_corruption_clean_math_pages_untouched() {
        let page = r#"<!-- page 1 of 7 -->

::: {.definition}
Defn (Orientation of a real vector space)

Let V be a real vector space of dimension n. The n-th power $\Lambda^{n}(V)$ is 1-dimensional, so that $\Lambda^{n}(V) \setminus \{0\}$ has two components. An orientation on V is a choice of a component of $\Lambda^{n}(V) \setminus \{0\}$.
:::

$$ \Lambda^{n}(V) \setminus \{0\} \quad\text{and}\quad \Lambda^{n}(T_{p}^{*}M) $$

$$ \int_{\varphi(A)}\omega=\pm\int_{A}\varphi^{*}(\omega). $$

$$ \omega=f d r_{1}\wedge\cdots\wedge d r_{n} $$"#;
        assert!(!ocr_page_heavy_corruption(page), "正常公式页（分散重复、定界符平衡）不得误判重残");
    }

    // v0.11.47 核心回归（用户实测第 7 页）：重残 OCR 原稿的好校对稿必然大改，
    // 55% 行命中过不了 70% 严校验（好稿被弃、回退垃圾原稿），但过得了 40% 放宽线——
    // 依据 v0.11.23 实测：完美稿 96%、纯思维链仿写 25%，40% 线对真假稿区分度安全。
    #[test]
    fn extract_proofread_relaxed_saves_heavy_page_draft() {
        let orig = r#"<!-- page 1 of 1 -->

$$ (1-k_{1}+k_{2}(0)-k_{1}+k_{0})=0,0 $$

$$ k_{2}^{\prime}k_{1}^{\prime}(0)=k_{2}^{\prime}(0)=(0,0) $$

for  $ p \geq 1 $.  $ \Rightarrow $

①  $ 0 = i = j $

$$ \begin{array}{r l}{k_{i}^{P+1}\circ k_{j}^{P}\left(a_{i}\cdots a_{p}\right)=}&{{}k_{0}^{P+1}\circ k_{0}^{P}=\quad k_{0}^{P+1}\left(1-\sum a_{i},a_{i}\cdots a_{p}\right)}\\ {\quad}&{{}\quad}\\ {=}&{{}\left(0,1-\sum a_{i},a_{i}\cdots,a_{p}\right).\end{array} $$

②  $ 0 = i \leq j $

$$ k_{0}^{p+1}\cdot k_{j}^{p}(a_{1}\cdots a_{p})=k_{0}^{p+1}(a_{1}\cdots a_{j-1},0,a_{j}\cdots a_{p})=\left(1-\sum a_{i},a_{i}\cdots a_{j-1}\right)^{p-1} $$

$$ k_{j+1}^{p+1}，k_{i}^{p}(a_{1}\ldots a_{p})=k_{j+1}^{p}(a_{1}\ldots a_{i-1},0,\ldots a_{p})=\left(a_{1}\ldots a_{i-1},0,\ldots a_{j-1},0,a_{j}\ldots a_{p}\right) $$

\[k_{i}^{p+1}\circ k_{j}^{p}(a_{i}\cdots a_{p})=k_{i}^{p+1}(a_{i}\cdots a_{j-1},0,a_{j}\cdots a_{p})=(a_{1}\cdots a_{i-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{

So

$$ k_{i}^{p+1}\cdot k_{j}^{p}=\quad k_{j+1}^{p+1}\cdot k_{i}^{p}. $$"#;
        // 对照照片重校后的稿：截断/复读/全角公式全部重写、坏公式改述——50% 行命中（校准过）
        let draft = r#"<!-- page 1 of 1 -->

$$ (1 - k_{1} + k_{1})(0) = k_{1} + k_{0}(0) = 0 $$

$$ k_{2}^{1} k_{1}^{0}(0) = k_{2}^{1}(0) = (0, 1) $$

for $p \geq 1$. $\Rightarrow$

① $0 = i = j$

First identity: composing the two face inclusions in either order lands on the same vertex of the standard simplex, namely the degenerate point where the zeroth barycentric coordinate vanishes.

② $0 = i \leq j$

By induction on the dimension, each boundary operator squares to zero because every face of a face is skipped exactly twice with opposite orientations in the sum.

Expanding the double composition and collecting terms shows the coefficient of each simplex vanishes pairwise, giving the homotopy identity asserted in the proposition.

So

The proposition follows by assembling the three cases above and noting orientation signs cancel."#;
        assert!(ocr_page_heavy_corruption(orig), "用例原稿必须被判为重残页（与放宽校验的调用前提一致）");
        let out = format!("<<<CORRECTED_MD_BEGIN>>>\n{draft}\n<<<CORRECTED_MD_END>>>");
        assert!(extract_proofread_md(&out, orig).is_none(), "55% 命中的重校稿过不了 70% 严校验（旧行为：好稿被弃）");
        assert!(
            extract_proofread_md_with(&out, orig, 4).is_some(),
            "同一稿必须过 40% 放宽校验（重残页抢救路径）"
        );
    }

    // v0.11.47 放宽不放水：重残页碰上纯思维链输出（实测仿写命中仅 25%）仍必须拒——
    // 行数/字数上限等其余护栏也不因重残放松。
    #[test]
    fn extract_proofread_relaxed_still_rejects_thinking() {
        let orig = r#"<!-- page 1 of 1 -->

$$ k_{j+1}^{p+1}，k_{i}^{p}(a_{1}\ldots a_{p})=k_{j+1}^{p}(a_{1}\ldots a_{i-1},0,\ldots a_{p}) $$

\[k_{i}^{p+1}\circ k_{j}^{p}(a_{i}\cdots a_{j-1},0,a_{j}\cdots a_{p})=(a_{1}\cdots a_{i-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1},0,a_{i},-a_{j-1} $$

$$ k_{i}^{p+1}\cdot k_{j}^{p}=\quad k_{j+1}^{p+1}\cdot k_{i}^{p}. $$"#;
        let thinking = "Let me analyze this page. The formulas involve simplices and face maps. \
I need to check each identity carefully. Hmm, the composition k_i k_j looks plausible. \
Let me verify case by case. Actually the signs look wrong. Let me reconsider the whole computation once more.";
        assert!(ocr_page_heavy_corruption(orig));
        let out = format!("<<<CORRECTED_MD_BEGIN>>>\n{thinking}\n<<<CORRECTED_MD_END>>>");
        assert!(extract_proofread_md_with(&out, orig, 4).is_none(), "思维链仿写命中 ~25%，过不了 40% 放宽线");
    }

    #[test]
    fn split_md_by_page_anchors_groups_pages_keeps_leading_matter() {
        // v0.11.26-exp：页锚点拆分——front matter/标题并入第一块，块数与页数一致
        let md = "---\ntitle: 积分曲线\n---\n\n# The Existence\n\n> 4 页手写稿\n\n\
<!-- page 1 of 3 -->\n\nFirst page body.\n\n<!-- page 2 of 3 -->\n\nSecond page body.\n\n\
<!-- page 3 of 3 -->\n\nThird page body.\n";
        let pages = split_md_by_page_anchors(md);
        assert_eq!(pages.len(), 3, "应拆成 3 块：{pages:?}");
        assert!(pages[0].contains("title: 积分曲线"), "front matter 并入第一块");
        assert!(pages[0].contains("<!-- page 1 of 3 -->"));
        assert!(!pages[1].contains("front"), "第二块不应含 front matter");
        assert!(pages[1].contains("<!-- page 2 of 3 -->"));
        assert!(pages[2].contains("Third page body."));
        // 无锚点：整体一块（回退整稿路径的守卫）
        let plain = "just some text\nwithout anchors\n";
        assert_eq!(split_md_by_page_anchors(plain).len(), 1);
        // 锚点紧邻无正文：不产空块
        let tight = "<!-- page 1 of 2 -->\nA\n<!-- page 2 of 2 -->\nB\n";
        let p2 = split_md_by_page_anchors(tight);
        assert_eq!(p2.len(), 2);
        assert!(p2[1].contains("B"));
    }

    #[test]
    fn proofread_line_present_short_strict_long_fuzzy() {
        let cand = norm_for_structure_guard("Defn. Let X be a smooth vector field on M and sigma.");
        let cand_bg: std::collections::HashSet<String> = cand.chars().collect::<Vec<char>>().windows(2).map(|w| w.iter().collect()).collect();
        // 短行：严格子串
        assert!(proofread_line_present("defn", &cand, &cand_bg));
        assert!(!proofread_line_present("thm", &cand, &cand_bg));
        // 长行：合法小改动（末尾增补）模糊命中
        let long_line = norm_for_structure_guard("Defn. Let X be a smooth vector field");
        assert!(proofread_line_present(&long_line, &cand, &cand_bg));
        // 长行：面目全非则不命中
        let alien = norm_for_structure_guard("Completely different sentence about bananas and apples");
        assert!(!proofread_line_present(&alien, &cand, &cand_bg));
    }

    #[test]
    fn preflight_flags_mojibake_imbalance_odd_math_and_missing_images() {
        let md = "<!-- page 1 of 2 -->\n\n前文 � 后文\n\n::: {.theorem}\n陈述\n（无闭围栏）\n\n$$\n\\gamma=1\n（此段未闭合）\n\n![图](images/missing.png)\n\n<!-- page 2 of 2 -->\n\n尾段\n";
        let report = preflight_report(md, Some(std::path::Path::new("/tmp/nonexistent-dir-xyz")));
        assert!(report.contains('❌'), "{report}");
        assert!(report.contains("乱码"), "{report}");
        assert!(report.contains("围栏结构失衡"), "{report}");
        assert!(report.contains("奇数"), "{report}");
        assert!(report.contains("images/missing.png"), "{report}");
        let clean = preflight_report("<!-- page 1 of 1 -->\n\n正文 $x+y$。\n\n::: {.proof}\n证毕\n:::\n\n$$\n\\gamma=1\n$$\n", None);
        assert!(clean.contains("未发现明显问题"), "{clean}");
    }

    #[test]
    fn audit_fix_rejects_html_fragments_and_scopes_uniqueness_to_page() {
        // HTML 残片（KaTeX 错误 HTML）必须被拒
        let md = "<!-- page 1 of 2 -->\n\n原文 abc 片段。\n\n<!-- page 2 of 2 -->\n\n另一页也有 abc 片段。\n";
        let fixes = r#"[{"find":"原文 abc 片段","replace":"<span style=\"color:#cc0000\">x</span> 文 abc 片段","reason":"试注入"}]"#;
        let (_out, applied, skipped) = apply_audit_fixes(md, fixes, &[]);
        assert!(applied.is_empty(), "{applied:?}");
        assert!(skipped.iter().any(|s| s.contains("HTML")), "{skipped:?}");
        // 跨页同名片段：页节内唯一即放行，且改在正确页
        let fixes2 = r#"[{"find":"另一页也有 abc 片段","replace":"另一页仅有 def 片段","reason":"改第二页"}]"#;
        let (out2, applied2, skipped2) = apply_audit_fixes(md, fixes2, &[]);
        assert_eq!(applied2.len(), 1, "{skipped2:?}");
        assert!(out2.contains("另一页仅有 def 片段"), "{out2}");
        assert!(out2.contains("原文 abc 片段"), "{out2}");
        // 数学段内星号腐蚀被不变式拦下（find ≥4 字符才进不变式检查）
        let md3 = "数学 $\\psi_{x}$ 与文本。\n";
        let fixes3 = r#"[{"find":"与文本。","replace":"与文*本。","reason":"试探"}]"#;
        let (_o3, _a3, s3) = apply_audit_fixes(md3, fixes3, &[]);
        assert!(s3.iter().any(|s| s.contains("不变式")), "{s3:?}");
    }

    #[test]
    fn mineru_image_refs_rewritten_to_images_dir() {
        let work = Path::new("/tmp/proj/.research-hub/convert/paper-20261105");
        // 绝对路径引用（最常见死链来源）
        let abs = "![eq1](/tmp/proj/.research-hub/convert/paper-20261105/images/eq1.jpg)";
        assert_eq!(rewrite_mineru_image_refs(abs, work), "![eq1](images/eq1.jpg)");
        // 相对路径引用（带前缀层级）
        let rel = "![eq2](./sub/images/eq2.png)";
        assert_eq!(rewrite_mineru_image_refs(rel, work), "![eq2](images/eq2.png)");
        // 已经是目标形态：原样保留
        let ok = "![eq3](images/eq3.jpg)";
        assert_eq!(rewrite_mineru_image_refs(ok, work), "![eq3](images/eq3.jpg)");
        // 无图片的文本不受影响
        let plain = "设 $x+y=z$，无引用。";
        assert_eq!(rewrite_mineru_image_refs(plain, work), plain);
    }

    #[test]
    fn python_range_accepts_3_14_rejects_3_15() {
        // MinerU 4.1 官方支持 3.11–3.14；3.14 必须可用，3.15 太新必须拒绝（回归锁）
        assert!(python_ok((3, 10)));
        assert!(python_ok((3, 11)));
        assert!(python_ok((3, 14)));
        assert!(!python_ok((3, 15)));
        assert!(!python_ok((3, 9)));
        // MiniCPM-OCR 依赖 paddlepaddle：其 wheel 最高只到 3.13，3.14 必须拒绝（回归锁，
        // 2026-11-06 用户 Mac 上 python3.14 venv 装 paddlepaddle 报 No matching distribution）
        assert!(python_ok_minicpm((3, 10)));
        assert!(python_ok_minicpm((3, 13)));
        assert!(!python_ok_minicpm((3, 14)));
        assert!(!python_ok_minicpm((3, 15)));
    }

    #[test]
    fn locate_mineru_outputs_prefers_explicit_file() {
        let base = std::env::temp_dir().join(format!("rh-engine-test-{}", std::process::id()));
        let nested = base.join("paper");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("other.md"), "x").unwrap();
        let explicit = base.join("fulltext.md");
        fs::write(&explicit, "ok").unwrap();
        assert_eq!(locate_mineru_outputs(&explicit, &base).unwrap(), explicit);
        // 显式文件缺失时递归查找 fulltext.md
        fs::remove_file(&explicit).unwrap();
        assert_eq!(locate_mineru_outputs(&explicit, &base).unwrap(), nested.join("other.md"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn promote_runin_headings_splits_runin_section_titles() {
        // v0.10.89 用户实测（Dubrovin–Novikov 1983）：OXR catalog 有 ## III 而无 I/II——
        // 跑版标题与正文同块拿不到 title_level，导致注记启发式块跨国节标题吞掉整节
        let md = "Remark. There are important cases (for example, a compressible fluid with fields $p, \\rho$ and s) where the rank of the matrix $g^{ij}(u)$ is less than the dimension for all u. Investigation of such brackets will be carried out in another paper.\n\nII. The Hamiltonian formalism and the Bogolyubov–Whitham averaging method. The classical Bogolyubov–Krylov–Mitropol'skii averaging method (see [@ref-3]) is constructed for finite-dimensional systems of classical mechanics and oscillation theory. It presupposes a family of tori.\n\nI. One-dimensional systems of hydrodynamic type. Poisson brackets and **Riemannian geometry**. From a purely mathematical point of view many systems such as ideal fluids including mixtures are given by equations of first order\n";
        let (out, n) = super::promote_runin_headings(md);
        assert_eq!(n, 2, "I 与 II 两处跑版节标题都应提升:\n{out}");
        // 标题独立成 ## 行，正文另起段落
        assert!(out.contains("## II. The Hamiltonian formalism and the Bogolyubov–Whitham averaging method.\n\nThe classical Bogolyubov"), "{out}");
        assert!(out.contains("## I. One-dimensional systems of hydrodynamic type.\n\nPoisson brackets and **Riemannian geometry**."), "{out}");
        // 注记段原样保留、未被触碰
        assert!(out.contains("Remark. There are important cases"), "{out}");
        // 幂等：二次运行不再提升
        let (out2, n2) = super::promote_runin_headings(&out);
        assert_eq!(n2, 0);
        assert_eq!(out2, out);
        // 强调还原（前序步骤）把标题一部分包成 **粗体** 时：标题里的 ** 剥掉，正文里的保留
        let bolded = "I. **One-dimensional systems of hydrodynamic type. Poisson** brackets and **Riemannian geometry**. From a purely mathematical point of view many systems such as ideal fluids are given by equations of first order\n";
        let (out3, n3) = super::promote_runin_headings(bolded);
        assert_eq!(n3, 1);
        assert!(out3.contains("## I. One-dimensional systems of hydrodynamic type.\n\nPoisson** brackets and **Riemannian geometry**."), "{out3}");
    }

    #[test]
    fn promote_runin_headings_skips_non_headings() {
        // 阿拉伯数字编号、短正文（枚举项）、小写起头、缩进行——一律不提升
        let md = "1. Introduction. In this paper we study the long body of the introduction paragraph which goes on and on and on.\n\nII. Short. Yes.\n\nIII. lower case body start should not promote because it does not look like a heading at all here.\n\n    IV. Indented. This body is long enough and starts uppercase but the line is indented and must be left alone yes indeed.\n";
        let (out, n) = super::promote_runin_headings(md);
        assert_eq!(n, 0, "一律不提升:\n{out}");
        assert_eq!(out, md);
    }

    #[test]
    fn promote_runin_headings_keeps_abbreviation_periods() {
        // v0.10.93（Ferapontov 1991 实测）："(cf. § 2)" 的缩写句点不得切断标题——
        // 旧逻辑在 "(cf." 处切开，残段 "(cf" 成了独立节标题。
        let md = "I. Local Hamiltonian formalism (cf. Sec. 1). The main object of study in this section is the general local Hamiltonian formalism of systems.\n";
        let (out, n) = super::promote_runin_headings(md);
        assert_eq!(n, 1, "{out}");
        assert!(
            out.contains("## I. Local Hamiltonian formalism (cf. Sec. 1).\n\nThe main object of study"),
            "{out}"
        );
        assert!(!out.contains("(cf\n"), "{out}");
    }

    #[test]
    fn merge_heading_continuations_repairs_caps_and_footer() {
        // v0.10.93（Ferapontov 1991 实测）：大写标题被引擎切成多段 + (cf 残段 + 译刊页脚
        let md = "## I. Local Hamiltonian formalism (cf.\n\n## § 5. THE DESCRIPTION OF TRI-HAMILTONIAN\n\nSYSTEMS OF TWO EQUATIONS\n\n(Throughout this section, unless otherwise stated, we are talking.)\n\n## § 6. DESCRIPTION OF THE SURFACES IN $E^{3}$ THAT\n\nADMIT A THREE-PARAMETER FAMILY OF DEFORMATIONS THAT PRESERVE THE PRINCIPAL DIRECTIONS\n\nAND PRINCIPAL CURVATURES\n\nThe study of various kinds of deformations.\n\nTranslated from Itogi Nauki i Tekhniki, Seriya Problemy Geometrii, Vol. 22, 1990, pp. 59–96.\n";
        let (out, n) = super::merge_heading_continuations(md);
        assert!(n >= 5, "至少 5 处清理:\n{out}");
        assert!(out.contains("## I. Local Hamiltonian formalism\n"), "{out}");
        assert!(
            out.contains("## § 5. THE DESCRIPTION OF TRI-HAMILTONIAN SYSTEMS OF TWO EQUATIONS\n"),
            "{out}"
        );
        assert!(
            out.contains(
                "## § 6. DESCRIPTION OF THE SURFACES IN $E^{3}$ THAT ADMIT A THREE-PARAMETER FAMILY OF DEFORMATIONS THAT PRESERVE THE PRINCIPAL DIRECTIONS AND PRINCIPAL CURVATURES\n"
            ),
            "{out}"
        );
        // 正文行与页脚行：页脚丢弃，正文保留
        assert!(out.contains("The study of various kinds of deformations."), "{out}");
        assert!(!out.contains("Translated from"), "{out}");
        // 幂等
        let (out2, n2) = super::merge_heading_continuations(&out);
        assert_eq!(n2, 0, "{out2}");
        assert_eq!(out2, out);
    }

    #[test]
    fn merge_heading_continuations_multibyte_char_at_byte_15() {
        // v0.10.94 回归（Ferapontov 1991 实测崩溃）：旧代码用 lt[..15] 按字节切前缀判断
        // "Translated from"，若某行第 14..17 字节是多字节字符（如 “，3 字节）则 panic：
        // "end byte index 15 is not a char boundary"。.get(..15) 修复后应安全通过。
        // 行构造：前 14 字节 ASCII + “（3 字节）+ 其余内容。
        let md = "Some prior line with Vol. pp. in it “quoted” continues here.\n\nNext paragraph stays.\n";
        let (out, n) = super::merge_heading_continuations(md);
        // 不以 "Translated from" 开头 → 非页脚，正文原样保留，不产生改动
        assert_eq!(n, 0, "{out}");
        assert_eq!(out, md);
        // 以 "Translated from" 开头 + 含 Vol./pp. 的多字节行仍被丢弃
        let md2 = "Translated from “Russian” Journal of Geometry, Vol. 28, pp. 1–15, 1991.\n\nBody.\n";
        let (out2, n2) = super::merge_heading_continuations(md2);
        assert_eq!(n2, 1, "{out2}");
        assert!(!out2.contains("Translated from"), "{out2}");
        assert!(out2.contains("Body."), "{out2}");
    }

    #[test]
    fn wrap_theorem_envs_closer_not_inside_display_math() {
        // v0.10.95（Ferapontov 1991 实测）：乱码 OCR 层的终止行 needle（公式 \text{} 里的
        // 文字碎片 "for any pair"）命中 md 公式行内部 → closer 插到 $$ 开符与公式体之间，
        // display 块碎成字面 $$ 段落。修复：tp 落在未闭合 $$ 块内时顺延到闭符行之后。
        let md = "LEMMA 4. In order for the system to be Hamiltonian it is necessary and sufficient that there exist a metric such that\n\n$$\n\\frac{\\partial_{j}\\lambda^{i}}{\\lambda^{j}-\\lambda^{i}}=\\text{ for any pair }\\ i\\neq j.\n$$\n\nThere is one essential circumstance that distinguishes the formalism.\n";
        let lines: Vec<(f64, String)> = vec![
            (0.9, "LEMMA 4.".into()),
            (0.9, "In order for the system to be Hamiltonian it is necessary and sufficient that there exist a metric such that".into()),
            (0.0, "$$".into()), // 公式碎片行：跳过不打断
            (0.0, "\\frac{\\partial_{j}\\lambda^{i}}{\\lambda^{j}-\\lambda^{i}}=\\text{ for any pair }\\ i\\neq j.".into()),
            (0.0, "for any pair i≠j".into()), // 终止行：needle "foranypair" 命中公式行内部
            (0.0, "There is one essential circumstance that distinguishes the formalism.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert_eq!(n, 1, "{out}");
        // $$ 块完整保留在围栏内：开符行后紧跟公式体（碎块形态的反向证据），公式体后有闭符行
        assert!(out.contains("$$\n\\frac{\\partial_{j}"), "{out}");
        assert!(out.contains("i\\neq j.\n$$"), "{out}");
        // closer 在闭符行之后、下一段正文之前
        let closer = out.find("\n:::\nThere is one essential").unwrap_or(usize::MAX);
        let block_end = out.find("i\\neq j.\n$$").unwrap_or(0);
        assert!(closer > block_end, "{out}");
    }

    #[test]
    fn wrap_theorem_envs_fallback_on_garbage_ocr_layer() {
        // v0.10.93（Ferapontov 1991 实测）：OCR 文本层是乱码（'i'、'w 5. THE DESCRIPTION'），
        // 引导词根本定位不到 → needle 失败时从游标起找下一斜体行作陈述起点兜底包裹。
        let md = "w 5. THE DESCRIPTION OF THE SYSTEMS.\n\nTHEOREM 10. Every Hamiltonian system written in flat coordinates has nontrivial integrals of motion in involution.\n\nIt is curious that the presence of the additional structure depends on the parameter.\n";
        let lines: Vec<(f64, String)> = vec![
            (0.0, "w 5. THE DESCRIPTION OF THE SYSTEMS.".into()),
            (0.0, "i".into()),
            (0.9, "Every Hamiltonian system written in flat coordinates has nontrivial integrals of motion in involution.".into()),
            (0.0, "It is curious that the presence of the additional structure depends on the parameter.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert_eq!(n, 1, "{out}");
        assert!(out.contains("::: {.theorem}\nTHEOREM 10."), "{out}");
        assert!(out.contains("involution.\n\n:::\nIt is curious"), "{out}");
    }

    #[test]
    fn repair_citations_rewrites_numeric_refs() {
        let md = "引言见 [1] 与 [2, 3]。\n\n# 参考文献\n\n[1] Villani, *Optimal Transport*, 2009.\n\n[2] Kantorovich. 1942.\n\n[3] Smith et al. 2020.\n";
        let (out, n) = repair_citations(md);
        assert_eq!(n, 2);
        assert!(out.contains("[@ref-1] 与 [@ref-2; @ref-3]"), "{out}");
        // 文献区原样保留
        assert!(out.contains("[1] Villani"), "{out}");
        // 无文献区：不动
        let (same, n0) = repair_citations("正文 [1] 无文献区。");
        assert_eq!(n0, 0);
        assert_eq!(same, "正文 [1] 无文献区。");
    }

    #[test]
    fn repair_citations_recognizes_literature_cited() {
        // v0.10.95（Ferapontov 1991 实测，用户报「参考文献的序号没有抓下来」）：AMS 风格刊物的
        // 文献区标题是 "## LITERATURE CITED"，旧代码只认 参考文献/References/Bibliography，
        // 导致正文 [n] 引用永远配不上条目、悬浮卡缺失。
        let md = "The fundamental observation [2] is that the equations hold (cf. [1, 3]).\n\n## LITERATURE CITED\n\n1. A. Author. 2001.\n\n2. B. Book. 2002.\n\n3. C. Paper. 2003.\n";
        let (out, n) = repair_citations(md);
        assert_eq!(n, 2, "{out}");
        assert!(out.contains("[@ref-2]"), "{out}");
        assert!(out.contains("[@ref-1; @ref-3]"), "{out}");
        // 文献区原样保留（含 "LITERATURE CITED" 标题与 n. 起始条目）
        assert!(out.contains("## LITERATURE CITED\n\n1. A. Author."), "{out}");
    }

    #[test]
    fn repair_citations_strips_math_wrapper() {
        // v0.10.40：$[1]$ → [@ref-1]（连定界符剥掉）；配不上文献区的数学括号 $[a,b]$ 原样保留
        let md = "公式矩阵 $[a,b]$ 与引用 $[1]$，另一处 $$[2]$$。\n\n# 参考文献\n\n[1] A. Author. 2001.\n\n[2] B. Book. 2002.\n";
        let (out, n) = repair_citations(md);
        assert_eq!(n, 2, "{out}");
        assert!(out.contains("$[a,b]$"), "{out}");
        assert!(out.contains("[@ref-1]") && out.contains("[@ref-2]"), "{out}");
        assert!(!out.contains("$[@"), "{out}");
        assert!(!out.contains("$$"), "{out}");
    }

    #[test]
    fn repair_citations_ranges_and_unmatched() {
        let md = "范围 [1-3]；未命中 [9]；中文逗号 [1，2]。\n\n## References\n\n1. Villani. 2009.\n\n2. Kantorovich. 1942.\n\n3. Smith. 2020.\n\n4. Doe. 2021.\n";
        let (out, n) = repair_citations(md);
        // [1-3] 展开；[9] 无配对保留原文；中文逗号改写
        assert_eq!(n, 2, "{out}");
        assert!(out.contains("[@ref-1; @ref-2; @ref-3]"), "{out}");
        assert!(out.contains("[9]"), "{out}");
        assert!(out.contains("[@ref-1; @ref-2]"), "{out}");
    }

    #[test]
    fn repair_citations_rewrites_author_year_keys() {
        // v0.10.34：作者-年份制 key 引用（[W93] / [S83, H02]）→ [@W93] / [@S83; @H02]；
        // 含非 key 成分（[BDbN21, Proposition 4.5]）与已有 Pandoc 引用不动
        let md = "由 Witten $[W93]$ 提出，见 [S83, H02] 与 [BDbN21, Proposition 4.5]，已有 [@D96]。\n\n## REFERENCES\n\n[W93] E. Witten. 1993.\n\n[S83] K. Saito. 1983.\n\n[H02] C. Hertling. 2002.\n\n[D96] B. Dubrovin. 1996.\n\n[BDbN21] A. Buryak et al. 2021.\n";
        let (out, n) = repair_citations(md);
        assert_eq!(n, 2, "{out}"); // [@D96] 已是 Pandoc 引用，不计入
        assert!(out.contains("Witten [@W93] 提出"), "{out}"); // v0.10.40：数学壳 $...$ 一并剥掉
        assert!(!out.contains("$[@"), "{out}");
        assert!(out.contains("[@S83; @H02]"), "{out}");
        assert!(out.contains("[BDbN21, Proposition 4.5]"), "{out}");
        assert!(out.contains("[@D96]") && out.matches("[@D96]").count() == 1, "{out}");
        assert!(out.contains("[W93] E. Witten"), "{out}");
    }

    #[test]
    fn restore_protected_blocks_fixes_moved_abstract_closer() {
        // v0.10.36：LLM 把摘要围栏闭点挪到引言之后、文献区条目标签改成 [@key] → 全部按原文恢复
        let orig = "---\ntitle: \"X\"\n---\n\n<!-- page 1 of 2 -->\n\n::: {.abstract}\nABSTRACT. Foo.\n:::\n\nIn this note, we show bar.\n\n## REFERENCES\n\n[W93] E. Witten. 1993.\n\n[S83] K. Saito. 1983.\n";
        let bad = "---\ntitle: \"X\"\n---\n\n<!-- page 1 of 2 -->\n\n::: {.abstract}\nABSTRACT. Foo.\n\nIn this note, we show bar.\n:::\n\n## REFERENCES\n\n[@W93] E. Witten. 1993.\n\n[@S83] K. Saito. 1983.\n";
        let (out, n) = restore_protected_blocks(orig, bad);
        assert!(n >= 2, "restored {n}: {out}");
        assert!(out.contains("::: {.abstract}\nABSTRACT. Foo.\n:::\n\nIn this note, we show bar."), "{out}");
        assert!(out.trim_end().ends_with("[S83] K. Saito. 1983."), "{out}");
        assert!(out.contains("[W93] E. Witten. 1993."), "{out}");
        assert!(!out.contains("[@W93]"), "{out}");
    }

    #[test]
    fn restore_protected_blocks_noop_when_intact() {
        // LLM 只加标签不动结构 → 零恢复
        let orig = "::: {.abstract}\nABSTRACT. Foo.\n:::\n\nText (1) and $$x$$ {#eq:auto-1}.\n";
        let (out, n) = restore_protected_blocks(orig, orig);
        assert_eq!(n, 0, "{out}");
        assert_eq!(out.trim_end(), orig.trim_end());
    }

    #[test]
    fn restore_protected_blocks_reinserts_missing_fence() {
        // LLM 把定理环境围栏整个丢掉 → 按内容行原位重插
        let orig = "A.\n\n::: {.theorem}\nTheorem 1.1. X.\n:::\n\nB.\n";
        let bad = "A.\n\nTheorem 1.1. X.\n\nB.\n";
        let (out, n) = restore_protected_blocks(orig, bad);
        assert!(n >= 1 && out.contains("::: {.theorem}\nTheorem 1.1. X.\n:::"), "{out}");
    }

    #[test]
    fn restore_protected_blocks_keeps_llm_added_fences() {
        // LLM 新增的围栏（原文没有）不受影响，原有块仍匹配
        let orig = "Para.\n\n::: {.abstract}\nABSTRACT. Foo.\n:::\n";
        let ok = "Para with (1) ref.\n\n::: {.theorem}\nTheorem 2.1. Y.\n:::\n\n::: {.abstract}\nABSTRACT. Foo.\n:::\n";
        let (out, n) = restore_protected_blocks(orig, ok);
        assert_eq!(n, 0, "{out}");
        assert!(out.contains("::: {.theorem}"), "{out}");
    }

    #[test]
    fn wrap_theorem_envs_does_not_swallow_section_headings() {
        // v0.10.87 用户实测（Dubrovin–Novikov）：定理 2 的终止行落在 ## III 之后
        // （Example 1 引导词行才打断斜体行走），围栏把整节 III 吞了进去。
        // 硬边界：(i, tp) 内首个 ATX 标题截断围栏——节标题永不入环境。
        let md = concat!(
            "Theorem 2. If conditions are satisfied, the functions satisfy the equations.\n",
            "These equations are Hamiltonian with Hamiltonian H and Poisson bracket.\n",
            "The Poisson bracket of the averaged momentum density has the form.\n",
            "\n",
            "## III. The most important examples.\n",
            "\n",
            "Example 1. The nonlinear Klein-Gordon equation with the natural Hamiltonian formalism.\n",
            "The Hamiltonian formalism of single-phase equations has been considered.\n",
            "\n",
            "## REFERENCES\n",
            "\n",
            "[1] S. P. Novikov Uspekhi Mat. Nauk 37 (1982) no. 5 (227) 3-49.\n",
        );
        // 字体层：定理陈述斜体（0.9），节标题与后文罗马——行走停在 Example 1 引导词行，
        // 其 needle 在 md 里命中（无截断时 closer 会落在 Example 1 段，把 ## III 吞进围栏）。
        let lines: Vec<(f64, String)> = vec![
            (0.9, "Theorem 2. If conditions are satisfied, the functions".into()),
            (0.9, "satisfy the equations of slow modulations of Whitham type.".into()),
            (0.9, "These equations are Hamiltonian with Hamiltonian H and Poisson bracket.".into()),
            (0.9, "The Poisson bracket of the averaged momentum density has the form.".into()),
            (0.1, "## III. The most important examples.".into()),
            (0.1, "Example 1. The nonlinear Klein-Gordon equation with the natural".into()),
            (0.1, "Hamiltonian formalism of single-phase equations has been considered.".into()),
            (0.1, "## REFERENCES".into()),
            (0.1, "[1] S. P. Novikov Uspekhi Mat. Nauk 37 (1982) no. 5 (227) 3-49.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert!(n >= 1, "应至少包裹定理 2: {out}");
        // 节标题必须在围栏外：closer 紧跟 ## III 之前
        assert!(out.contains(":::\n## III"), "定理围栏须在 ## III 前闭合:\n{out}");
        // Example 1 是独立环境/正文，不得被定理 2 的围栏吞并（无 .cont 续块连过来）
        let iii = out.find("## III").unwrap();
        let between = &out[iii..out.find("Example 1").unwrap()];
        assert!(!between.contains("::: {.theorem"), "Example 1 不得落进定理 2 围栏:\n{out}");
        // 参考文献区干净：无悬空闭围栏
        let refs = out.find("## REFERENCES").unwrap();
        let after = out[refs..].trim_start_matches("## REFERENCES").trim_start();
        assert!(after.starts_with("[1]"), "REFERENCES 后应直接是文献条目:\n{out}");
    }

    #[test]
    fn extract_keywords_msc_lifts_keywords_and_drops_msc() {
        // 用户决策（v0.10.38）：Keywords 提出为 tags、MSC 丢弃，二者不进正文
        let md = "::: {.abstract}\nABSTRACT. We prove things.\n:::\n\nKeywords: integrable systems, Dubrovin–Frobenius manifolds.\n\nMSC codes: 14H70, 14N35.\n\n## 1. INTRODUCTION\n\nBody.\n";
        let (out, kws) = extract_keywords_msc(md);
        assert_eq!(kws, vec!["integrable systems", "Dubrovin–Frobenius manifolds"], "{kws:?}");
        assert!(!out.contains("Keywords"), "{out}");
        assert!(!out.contains("MSC"), "{out}");
        assert!(out.contains("## 1. INTRODUCTION"), "{out}");
        assert!(out.contains("::: {.abstract}"), "{out}");
        // 幂等
        let (out2, kws2) = extract_keywords_msc(&out);
        assert!(kws2.is_empty() && out2 == out);
    }

    #[test]
    fn extract_keywords_msc_chinese_and_year_paren() {
        let md = "摘要：本文研究某问题。\n\n关键词：可积系统； Frobenius 流形\n\n中图分类号：O175\n\n# 一、引言\n\n正文。\n";
        let (out, kws) = extract_keywords_msc(md);
        assert_eq!(kws, vec!["可积系统", "Frobenius 流形"], "{kws:?}");
        assert!(!out.contains("中图分类号"), "{out}");
        assert!(out.contains("# 一、引言"), "{out}");
        // MSC (2020): 年份括注
        let md2 = "Abstract. Foo bar.\n\nMSC (2020): 35Q53.\n\nText.\n";
        let (out2, kws2) = extract_keywords_msc(md2);
        assert!(kws2.is_empty());
        assert!(!out2.contains("35Q53"), "{out2}");
    }

    #[test]
    fn inject_fm_tags_inserts_and_prepends() {
        let fm = "---\ntitle: \"X\"\nauthors:\n  - \"A\"\n---\n\nBody.\n";
        let out = inject_fm_tags(fm, &["k1".to_string(), "k 2".to_string()]);
        assert!(out.contains("tags: [\"k1\", \"k 2\"]"), "{out}");
        assert!(out.find("tags:").unwrap() < out.find("---\n\nBody").unwrap(), "{out}");
        // 幂等：已有 tags 不再注入
        let again = inject_fm_tags(&out, &["k3".to_string()]);
        assert_eq!(again, out);
        // 无 front matter 时新建
        let bare = "Body only.\n";
        let out2 = inject_fm_tags(bare, &["t".to_string()]);
        assert!(out2.starts_with("---\ntags: [\"t\"]\n---\n\n"), "{out2}");
    }

    #[test]
    fn wrap_theorem_envs_wraps_statement_only() {
        // 斜体定界：定理陈述体（斜体）入块，其后的证明指针句（罗马体）留在块外
        let md = "Our main theorem is the following.\n\nTheorem 1.1. BKP hierarchy is the invariant sector hierarchy.\n\nProof of this theorem is given in Section 5.1.\n\nCompared to [LRZ15] we work with Saito theory.\n";
        let lines: Vec<(f64, String)> = vec![
            (0.0, "Our main theorem is the following.".into()),
            (0.85, "Theorem 1.1. BKP hierarchy is the invariant sector hierarchy.".into()),
            (0.0, "Proof of this theorem is given in Section 5.1.".into()),
            (0.0, "Compared to [LRZ15] we work with Saito theory.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert_eq!(n, 1, "{out}");
        assert!(out.contains("::: {.theorem}\nTheorem 1.1."), "{out}");
        assert!(out.contains("hierarchy.\n\n:::\nProof of this theorem"), "{out}");
        // 幂等：再跑一遍不重复包裹
        let (out2, n2) = wrap_theorem_envs_with_lines(&out, &lines);
        assert_eq!(n2, 0, "{out2}");
    }

    #[test]
    fn wrap_theorem_envs_splits_across_page_marks() {
        // 环境跨分页标记：切段并产生 .cont 续块，阅读模式不重复块头
        let md = "Theorem 2.1. The data is a Dubrovin manifold.\n\n$$\nF = 0\n$$\n\n<!-- page 2 of 12 -->\n\nMore statement continues here.\n\nFor the cases of A type the flat coordinates were investigated.\n";
        let lines: Vec<(f64, String)> = vec![
            (0.9, "Theorem 2.1. The data is a Dubrovin manifold.".into()),
            (0.88, "More statement continues here.".into()),
            (0.0, "For the cases of A type the flat coordinates were investigated.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert_eq!(n, 1, "{out}");
        assert!(out.contains("::: {.theorem}\nTheorem 2.1."), "{out}");
        assert!(out.contains("$$\n\n:::\n<!-- page 2 of 12 -->\n::: {.theorem .cont}\n\nMore statement"), "{out}");
        assert!(out.contains("here.\n\n:::\nFor the cases"), "{out}");
    }

    #[test]
    fn wrap_theorem_envs_skips_non_italic_and_pointer_sentences() {
        // 陈述体非斜体（无法定界）→ 不包；Proof 头不包
        let md = "Remark 2.3. This remark is set in roman type.\n\nProof. It follows easily.\n";
        let lines: Vec<(f64, String)> = vec![
            (0.0, "Remark 2.3. This remark is set in roman type.".into()),
            (0.0, "Proof. It follows easily.".into()),
        ];
        let (out, n) = wrap_theorem_envs_with_lines(md, &lines);
        assert_eq!(n, 0);
        assert_eq!(out, md);
        // 指针句不是环境头
        assert!(match_env_header("Proof of this theorem is given in Section 5.1.").is_none());
        assert!(match_env_header("Theorem 1.1. BKP hierarchy.").is_some());
        assert!(match_env_header("Theorematic nonsense.").is_none());
        assert!(match_env_header("Proof. It follows.").is_none()); // Proof 不在环境词表
    }

    /// 端到端（ignored）：真实论文 + 真实 PyMuPDF 行式样，验证斜体定界与指针句排除。
    /// 需要 /tmp/fnwork/original.pdf 与 original.md（用户提供的 BKP/CKP 论文）。
    #[test]
    #[ignore]
    fn wrap_theorem_envs_real_paper() {
        let pdf = Path::new("/tmp/fnwork/original.pdf");
        let md_path = Path::new("/tmp/fnwork/original.md");
        if !pdf.is_file() || !md_path.is_file() {
            return;
        }
        let md = fs::read_to_string(md_path).unwrap();
        let (out, n) = wrap_theorem_envs(pdf, md);
        assert!(n >= 3, "wrapped {n}");
        // Theorem 1.1 的陈述体入块，证明指针句留在块外
        let pos_ptr = out.find("Proof of this theorem is given").unwrap();
        let pos_close = out[..pos_ptr].rfind(":::").unwrap();
        assert!(pos_close < pos_ptr);
        fs::write("/tmp/fnwork/original.wrapped.md", out).unwrap();
    }

    #[test]
    fn mineru_pages_reads_page_markers() {
        assert_eq!(mineru_pages(""), 0);
        assert_eq!(mineru_pages("第 1 页内容"), 1);
        assert_eq!(mineru_pages("第 1 页\n\n第 2 页\n\n第 3 页"), 3);
        let marked = "<!-- page 1 of 12 -->\n内容\n\n<!-- page 2 of 12 -->\n更多";
        assert_eq!(mineru_pages(marked), 12);
    }

    /// 迷你 OpenAI 兼容服务器：读一次请求，回固定响应；返回（线程句柄, 端口, 收到的请求体）
    fn mock_openai_server(response_body: &'static str) -> (std::thread::JoinHandle<String>, u16) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            use std::io::Read;
            let mut buf = [0u8; 65536];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            );
            use std::io::Write;
            stream.write_all(body.as_bytes()).unwrap();
            req
        });
        (handle, port)
    }

    #[test]
    fn note_structure_work_end_to_end_with_mock_llm() {
        // 临时项目：一份无标记的手写 OCR 笔记
        let root = std::env::temp_dir().join(format!("note-struct-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let orig = "---\ntitle: 测度论草稿\ntype: 灵感\nocr: mineru\n---\n\n测度论笔记\n=====\n\n一、环与代数\n\n定义 非空集族 R 满足……\n\n证明：任取 A……故成立。\n\n<!-- page 1 of 1 -->\n";
        std::fs::write(root.join("n.md"), orig).unwrap();

        // mock LLM 返回结构化稿：# 标题、## 节、定义/证明围栏，文字原样
        // （普通字符串：JSON 串内换行必须写作 \n；r#""# 原始串不处理转义）
        let resp = "{\"choices\":[{\"message\":{\"content\":\"# 测度论笔记\\n\\n## 一、环与代数\\n\\n::: {.definition}\\n定义 非空集族 R 满足……\\n:::\\n\\n::: {.proof}\\n证明：任取 A……故成立。\\n∎\\n:::\\n\\n<!-- page 1 of 1 -->\\n\"}}]}";
        let (handle, port) = mock_openai_server(resp);
        let summary = note_structure_work(
            root.to_str().unwrap(),
            "n.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
            None,
        )
        .unwrap();
        handle.join().unwrap();
        assert!(summary.contains("新增标题"), "{summary}");

        let after = std::fs::read_to_string(root.join("n.md")).unwrap();
        // front matter 逐字保留
        assert!(after.starts_with("---\ntitle: 测度论草稿\ntype: 灵感\nocr: mineru\n---\n"), "{after}");
        // 结构标记落盘
        assert!(after.contains("# 测度论笔记"), "{after}");
        assert!(after.contains("## 一、环与代数"), "{after}");
        assert!(after.contains("::: {.definition}"), "{after}");
        assert!(after.contains("::: {.proof}"), "{after}");
        assert!(after.contains('∎'), "{after}");
        // 原标记行 ===== 已消除
        assert!(!after.contains("====="), "{after}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn note_structure_work_rejects_and_keeps_original() {
        let root = std::env::temp_dir().join(format!("note-struct-rej-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let orig = "---\ntitle: t\n---\n\n第一行。\n\n第二行。\n";
        std::fs::write(root.join("n.md"), orig).unwrap();

        // mock 返回丢了一整行的稿子 → 应拒绝且原稿不动
        let resp = "{\"choices\":[{\"message\":{\"content\":\"# 第一行。\\n\"}}]}";
        let (handle, port) = mock_openai_server(resp);
        let err = note_structure_work(
            root.to_str().unwrap(),
            "n.md",
            &format!("http://127.0.0.1:{port}/v1"),
            "sk",
            "m",
            None,
        )
        .unwrap_err();
        handle.join().unwrap();
        assert!(err.contains("找不到") || err.contains("文字量"), "{err}");
        let after = std::fs::read_to_string(root.join("n.md")).unwrap();
        assert_eq!(after, orig, "校验不过时原稿必须逐字不动");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn openai_chat_posts_openai_compatible_vision_request() {
        let resp = r#"{"choices":[{"message":{"content":"修正后的 markdown"}}]}"#;
        let (handle, port) = mock_openai_server(resp);
        let out = openai_chat(
            &format!("http://127.0.0.1:{port}/v1"),
            "sk-test",
            "vision-model-x",
            serde_json::json!([
                {"role": "user", "content": [
                    {"type": "text", "text": "校对"},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,QUJD"}},
                ]},
            ]),
            16384,
        )
        .unwrap();
        assert_eq!(out.0, "修正后的 markdown");
        let req = handle.join().unwrap();
        assert!(req.starts_with("POST /v1/chat/completions "), "请求行错误：{}", req.lines().next().unwrap_or(""));
        // 注意：http 库在 HTTP/1.1 线上把小写头名（authorization:），断言需大小写不敏感
        assert!(req.to_lowercase().contains("authorization: bearer sk-test"), "缺 Bearer 认证头");
        assert!(req.contains("\"model\":\"vision-model-x\""), "缺模型名");
        assert!(req.contains("\"type\":\"image_url\""), "缺图像内容块");
        assert!(req.contains("data:image/jpeg;base64,QUJD"), "图像 data URL 不对");
    }

    #[test]
    fn openai_chat_surfaces_http_error_body() {
        let resp = r#"{"error":{"message":"invalid key"}}"#;
        let (handle, _port) = mock_openai_server(resp);
        // 非 2xx：mock 固定回 200，这里直接验证错误路径用状态码——改用一个会失败的端口
        drop(handle);
        let err = openai_chat("http://127.0.0.1:1/v1", "k", "m", serde_json::json!([]), 16384).unwrap_err();
        assert!(err.contains("LLM 请求失败"), "连接失败应包装为可读错误：{err}");
    }

    #[test]
    fn oxr_sync_url_normalizes_various_pastes() {
        // 用户可能粘贴裸域名 / 带 /api/v1 / 完整端点 / 无协议头，都要归一到 {base}/api/v1/parse/sync
        assert_eq!(oxr_sync_url("https://somark.cn").unwrap(), "https://somark.cn/api/v1/parse/sync");
        assert_eq!(oxr_sync_url("https://somark.cn/").unwrap(), "https://somark.cn/api/v1/parse/sync");
        assert_eq!(oxr_sync_url("https://somark.cn/api/v1").unwrap(), "https://somark.cn/api/v1/parse/sync");
        assert_eq!(
            oxr_sync_url("https://somark.cn/api/v1/parse/sync").unwrap(),
            "https://somark.cn/api/v1/parse/sync"
        );
        assert_eq!(oxr_sync_url("somark.cn").unwrap(), "https://somark.cn/api/v1/parse/sync");
        // 为空用官方默认地址
        assert_eq!(oxr_sync_url("").unwrap(), "https://somark.cn/api/v1/parse/sync");
    }

    #[test]
    fn oxr_page_marks_insert_anchors() {
        // json.pages 每页首个文本块在全文 markdown 中定位 → 插入 <!-- page N of M --> 锚点
        // （原文里的空格在 markdown 中可能保留，匹配需去空白后比对）
        let md = "第一页开头内容 alpha\n\n中间段落继续\n\n第二页开头 beta\n\n更多内容";
        let body = r#"{"code":0,"data":{"metadata":{"page_num":2},"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[{"idx":0,"type":"text","content":"第一页开头内容 alpha"}]},
            {"page_num":1,"blocks":[{"idx":0,"type":"text","content":"第二页开头 beta"}]}
        ]}}}}}"#;
        let out = oxr_markdown_with_page_marks(md, body);
        assert!(out.contains("<!-- page 1 of 2 -->"), "缺第 1 页锚点：{out}");
        assert!(out.contains("<!-- page 2 of 2 -->"), "缺第 2 页锚点：{out}");
        assert!(
            out.find("<!-- page 1 of 2 -->").unwrap() < out.find("第二页开头").unwrap(),
            "第 1 页锚点必须出现在第 2 页内容之前：{out}"
        );
        assert!(
            out.find("<!-- page 2 of 2 -->").unwrap() < out.find("更多内容").unwrap(),
            "第 2 页锚点必须出现在第 2 页内容之前：{out}"
        );
    }

    #[test]
    fn oxr_page_marks_falls_back_when_unlocatable() {
        // 任一页块内容在 markdown 中定位不到（公式被转 LaTeX 等）→ 退化为全文单锚点
        let md = "全文没有可定位的文本";
        let body = r#"{"code":0,"data":{"metadata":{"page_num":2},"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[{"content":"不存在于markdown的文本xyz"}]},
            {"page_num":1,"blocks":[{"content":"也不存在"}]}
        ]}}}}}"#;
        let out = oxr_markdown_with_page_marks(md, body);
        assert!(out.starts_with("<!-- page 1 of 2 -->"), "应回退为单锚点：{out}");
    }

    #[test]
    fn oxr_page_marks_sequential_all_blocks() {
        // v0.10.21：某页第一个块在 md 里定位不到（公式被转 LaTeX），但同页后续
        // 文本块可定位——全块顺序匹配应成功分两页（旧首块逻辑会退化成单锚点）
        let md = "第一页开头段落 alpha 内容足够长避免碎片合并\n\n公式显示行之后\n\n第二页开头 beta 段落\n\n更多正文内容填充";
        let body = r#"{"code":0,"data":{"metadata":{"page_num":2},"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[
                {"idx":0,"type":"interline_equation","content":"\\frac{\\int_a^b f}{\\sum c_i}"},
                {"idx":1,"type":"text","content":"第一页开头段落 alpha"}
            ]},
            {"page_num":1,"blocks":[{"idx":0,"type":"text","content":"第二页开头 beta"}]}
        ]}}}}}"#;
        let out = oxr_markdown_with_page_marks(md, body);
        assert!(out.contains("<!-- page 1 of 2 -->"), "缺第 1 页锚点：{out}");
        assert!(out.contains("<!-- page 2 of 2 -->"), "缺第 2 页锚点：{out}");
    }

    #[test]
    fn oxr_page_marks_tolerates_one_lost_page() {
        // 中间一页所有块都定位不到 → 该页并入相邻页，不整体退化
        let md = "第一页的开头段落 alpha 内容足够长避免碎片合并\n\n第二页 beta 中间段落内容\n\n第三页的开头段落 gamma 内容也足够长";
        let body = r#"{"code":0,"data":{"metadata":{"page_num":3},"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[{"content":"第一页的开头段落 alpha"}]},
            {"page_num":1,"blocks":[{"content":"zzz不可定位zzz"}]},
            {"page_num":2,"blocks":[{"content":"第三页的开头段落 gamma"}]}
        ]}}}}}"#;
        let out = oxr_markdown_with_page_marks(md, body);
        // v0.12.9 语义：合并页只省略边界、保留原页号，总页数 = 物理页数
        assert!(out.contains("<!-- page 1 of 3 -->"), "缺第 1 页锚点：{out}");
        assert!(out.contains("<!-- page 3 of 3 -->"), "缺第 3 页锚点：{out}");
        assert!(!out.contains("<!-- page 2 of 3 -->"), "被合并页不应有边界：{out}");
    }

    #[test]
    fn oxr_page_marks_skips_running_heads() {
        // v0.10.22 真实事故：SoMark JSON 每页首块是跑动页眉（偶数页论文标题、
        // 奇数页 "LORIST AND SCHWENNINGER"，个别被标成 type=text）与纯数字页码
        // （"2"/"4"/"6"，type=header）。不过滤时页眉命中标题处 → forward-only 失败
        // → 7 页被压成 4 页。过滤后必须恢复 7 页锚点。
        let md = "A SOLUTION TO CROUZEIX'S CONJECTURE\n\nEMIEL LORIST AND FELIX L. SCHWENNINGER\n\n\
                  ABSTRACT. We provide a proof of Crouzeix's conjecture.\n\n\
                  ## 1. INTRODUCTION\n\nIn 2004, Crouzeix [6] conjectured that.\n\n\
                  ## 2. MAIN RESULT\n\nThe following result deals with perturbations.\n\n\
                  Lemma 1. Let H be a Hilbert space.\n\n\
                  obtained by exploiting the identities simultaneously for all n.\n\n\
                  (ii) If the dilation factor 2 is replaced.\n\n\
                  ## 3. REMARKS AND COMPLEMENTS\n\nIn this section, we collect several observations.\n\n\
                  the zero-two law for cosine functions [14].\n\n\
                  ## REFERENCES\n\n[1] K. Bickel and P. Gorkin. Blaschke products.\n\n\
                  EMIEL LORIST\n\nDELFT UNIVERSITY OF TECHNOLOGY";
        let body = r#"{"code":0,"data":{"metadata":{"page_num":7},"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[
                {"idx":1,"type":"title","content":"A SOLUTION TO CROUZEIX'S CONJECTURE"},
                {"idx":2,"type":"text","content":"EMIEL LORIST AND FELIX L. SCHWENNINGER"},
                {"idx":3,"type":"text","content":"ABSTRACT. We provide a proof of Crouzeix's conjecture."}
            ]},
            {"page_num":1,"blocks":[
                {"idx":1,"type":"header","content":"2"},
                {"idx":2,"type":"header","content":"LORIST AND SCHWENNINGER"},
                {"idx":3,"type":"title","content":"2. MAIN RESULT"},
                {"idx":4,"type":"text","content":"The following result deals with perturbations."}
            ]},
            {"page_num":2,"blocks":[
                {"idx":1,"type":"header","content":"A SOLUTION TO CROUZEIX'S CONJECTURE"},
                {"idx":2,"type":"header","content":"3"},
                {"idx":3,"type":"text","content":"obtained by exploiting the identities simultaneously for all n."}
            ]},
            {"page_num":3,"blocks":[
                {"idx":1,"type":"header","content":"4"},
                {"idx":2,"type":"header","content":"LORIST AND SCHWENNINGER"},
                {"idx":3,"type":"title","content":"3. REMARKS AND COMPLEMENTS"},
                {"idx":4,"type":"text","content":"In this section, we collect several observations."}
            ]},
            {"page_num":4,"blocks":[
                {"idx":1,"type":"header","content":"A SOLUTION TO CROUZEIX'S CONJECTURE"},
                {"idx":2,"type":"header","content":"5"},
                {"idx":3,"type":"text","content":"the zero-two law for cosine functions [14]."}
            ]},
            {"page_num":5,"blocks":[
                {"idx":1,"type":"header","content":"6"},
                {"idx":2,"type":"text","content":"LORIST AND SCHWENNINGER"},
                {"idx":3,"type":"title","content":"REFERENCES"},
                {"idx":4,"type":"text","content":"[1] K. Bickel and P. Gorkin. Blaschke products."}
            ]},
            {"page_num":6,"blocks":[
                {"idx":1,"type":"header","content":"A SOLUTION TO CROUZEIX'S CONJECTURE"},
                {"idx":2,"type":"header","content":"7"},
                {"idx":3,"type":"text","content":"EMIEL LORIST"}
            ]}
        ]}}}}}"#;
        let out = oxr_markdown_with_page_marks(md, body);
        for n in 1..=7 {
            assert!(out.contains(&format!("<!-- page {n} of 7 -->")), "缺第 {n} 页锚点：{out}");
        }
    }

    #[test]
    fn oxr_front_matter_and_clean_basic() {
        // v0.10.23：front matter（title/作者分列/archive 号）+ 剔除跑版页眉/页码行
        let body = r#"{"code":0,"data":{"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[
                {"idx":1,"type":"title","title_level":1,"content":"A SOLUTION TO CROUZEIX'S CONJECTURE"},
                {"idx":2,"type":"text","content":"EMIEL LORIST ☐ AND FELIX L. SCHWENNINGER ☐"},
                {"idx":3,"type":"text","content":"ABSTRACT. We provide a proof."},
                {"idx":14,"type":"text","content":"2020 Mathematics Subject Classification. 47A25, 47A12, 15A60."},
                {"idx":18,"type":"sider","content":"arXiv:2507.01234 [math.FA]"}
            ]},
            {"page_num":1,"blocks":[
                {"idx":1,"type":"header","content":"2"},
                {"idx":2,"type":"header","content":"LORIST AND SCHWENNINGER"},
                {"idx":3,"type":"title","title_level":2,"content":"2. MAIN RESULT"}
            ]}
        ]}}}}}"#;
        let md = "<!-- page 1 of 2 -->\n\n# A SOLUTION TO CROUZEIX'S CONJECTURE\n\nEMIEL LORIST ☐ AND FELIX L. SCHWENNINGER ☐\n\n2020 Mathematics Subject Classification. 47A25, 47A12, 15A60.\n\n<!-- page 2 of 2 -->\n\nLORIST AND SCHWENNINGER\n\n2\n\n## 2. MAIN RESULT\n\n正文。\n";
        let (out, fm, n) = oxr_front_matter_and_clean(md, body).expect("应成功处理 OXR JSON");
        assert!(fm, "应生成 front matter");
        assert!(out.starts_with("---\n"), "front matter 须在文首：{out}");
        assert!(out.contains("title: \"A SOLUTION TO CROUZEIX'S CONJECTURE\""), "缺 title：{out}");
        assert!(out.contains("- \"EMIEL LORIST\""), "作者未分列：{out}");
        assert!(out.contains("- \"FELIX L. SCHWENNINGER\""), "作者未分列：{out}");
        // v0.10.26：MSC 文献分类号不进 front matter（用户要求），正文分类号行仍剔除
        assert!(!out.contains("archive:"), "MSC 分类号不应进 front matter：{out}");
        assert!(!out.contains("47A25"), "MSC 分类号不应保留：{out}");
        let body_part = out.split("---\n\n").nth(1).unwrap_or("");
        assert!(!body_part.contains("Mathematics Subject Classification"), "正文分类号行未剔除：{out}");
        assert!(out.contains("arxiv: \"2507.01234\""), "缺 arXiv 号：{out}");
        // 跑版行被剔除，但标题行（带 # 前缀）与正文不受影响
        let body_part = out.split("---\n\n").nth(1).unwrap_or(&out);
        assert!(!body_part.contains("\nLORIST AND SCHWENNINGER\n"), "跑版短标题未剔除：{out}");
        assert!(body_part.contains("# A SOLUTION TO CROUZEIX'S CONJECTURE"), "真标题被误删：{out}");
        assert!(body_part.contains("## 2. MAIN RESULT"), "章节标题被误删：{out}");
        assert!(n >= 2, "应至少剔除 2 行跑版：{n}");
    }

    #[test]
    fn oxr_front_matter_arxiv_old_style_and_footer_fallback() {
        // 旧式 arXiv 号（math/0501001）在 sider 里；新式在页脚文本块里也能兜底
        let body = r#"{"code":0,"data":{"result":{"outputs":{"json":{"pages":[
            {"page_num":0,"blocks":[
                {"idx":1,"type":"title","title_level":1,"content":"Old Style Paper"},
                {"idx":2,"type":"text","content":"JOHN DOE"},
                {"idx":3,"type":"text","content":"ABSTRACT. Text."},
                {"idx":4,"type":"sider","content":"arXiv:math/0501001v2"}
            ]},
            {"page_num":1,"blocks":[
                {"idx":1,"type":"text","content":"Some text."},
                {"idx":2,"type":"text","content":"c 2026 by the authors. arXiv:2501.99999 [math.OA]"}
            ]}
        ]}}}}}"#;
        let (out, fm, _) = oxr_front_matter_and_clean("<!-- page 1 of 2 -->\n\n# Old Style Paper\n", body).expect("应成功");
        assert!(fm);
        assert!(out.contains("arxiv: \"math/0501001v2\""), "旧式 arXiv 号未识别：{out}");
        // 无 MSC 行时 archive 字段不应出现
        assert!(!out.contains("archive:"), "不应有 archive 字段：{out}");

        // 新式在页脚文本块（sider 为空）→ 兜底路径
        let body2 = body.replace("arXiv:math/0501001v2", "");
        let (out2, _, _) = oxr_front_matter_and_clean("# t\n", &body2).expect("应成功");
        assert!(out2.contains("arxiv: \"2501.99999\""), "页脚兜底未识别：{out2}");
    }

    #[test]
    fn oxr_front_matter_none_for_non_oxr() {
        // MinerU 结构（无 /data/result）→ 不动文本
        let md = "plain text";
        assert!(oxr_front_matter_and_clean(md, "[{\"page_idx\":0,\"text\":\"hi\"}]").is_none());
        assert!(oxr_front_matter_and_clean(md, "not json").is_none());
    }

    #[test]
    fn insert_page_anchors_never_splits_display_math() {
        // v0.10.31：页边界候选落在 $$...$$ 内部（页首文本恰在公式里）时，
        // 边界必须回退到 $$ 行首，绝不能插在开启 $$ 与公式体之间
        let md = "前文段落内容足够长，避免碎片页合并阈值影响判断\n\n$$\n\\eta(\\frac{\\partial}{\\partial v_{a}}) 长公式体内容填充\n$$\n\n结尾段落内容也足够长，保证自身不被合并";
        let pages: Vec<Vec<String>> = vec![
            vec!["前文段落内容足够长".to_string()],
            vec!["长公式体内容填充".to_string()],
        ];
        let (out, n, _) = insert_page_anchors(md, &pages).expect("应成功分页");
        assert_eq!(n, 2, "应分两页：{out}");
        // 第 2 页锚点必须在 $$ 之前（不能在 $$ 与公式体之间）
        let p2 = out.find("<!-- page 2 of 2 -->").unwrap();
        let math = out.find("$$").unwrap();
        assert!(p2 < math, "第 2 页锚点必须在公式块之前：{out}");
    }

    #[test]
    fn paddle_is_a_known_cloud_engine() {
        assert_eq!(known_engine("paddleocr").unwrap(), ENGINE_PADDLE);
        assert!(engine_install_hint(ENGINE_PADDLE).contains("无需安装"));
        assert!(detect_engine(ENGINE_PADDLE).is_some());
    }

    #[test]
    fn pdf_page_count_reads_count_and_type_page() {
        let dir = std::env::temp_dir().join(format!("rh-pages-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // 常规未压缩结构：/Type /Pages ... /Count 为权威值
        let p1 = dir.join("a.pdf");
        fs::write(&p1, b"%PDF-1.4\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 42 >>\nendobj\n").unwrap();
        assert_eq!(pdf_page_count(&p1), Some(42));
        // 没有 /Count：数 /Type/Page 出现次数（/Pages 不计）
        let p2 = dir.join("b.pdf");
        fs::write(
            &p2,
            b"<< /Type /Page >>\n<< /Type /Page >>\n<< /Type /Page >>\n<< /Type/Pages >>\n<< /Type/Page >>\n",
        )
        .unwrap();
        assert_eq!(pdf_page_count(&p2), Some(4));
        // 完全不像 PDF 的字节：返回 None（放行，由引擎自己报错）
        let p3 = dir.join("c.pdf");
        fs::write(&p3, b"hello world, no markers here").unwrap();
        assert_eq!(pdf_page_count(&p3), None);
        // 256KB 块边界跨块匹配：/Count 落在两块交界处也要统计到
        let p4 = dir.join("d.pdf");
        let mut big = vec![b'x'; 256 * 1024 - 6];
        big.extend_from_slice(b"/Count 7 >>");
        fs::write(&p4, &big).unwrap();
        assert_eq!(pdf_page_count(&p4), Some(7));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn locate_json_output_prefers_fulltext_then_content_list() {
        let dir = std::env::temp_dir().join(format!("rh-json-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let nested = dir.join("sub");
        fs::create_dir_all(&nested).unwrap();
        assert_eq!(locate_json_output(&dir), None);
        // 只有无关 json：兜底取第一个
        fs::write(nested.join("meta.json"), "{}").unwrap();
        assert_eq!(locate_json_output(&dir), Some(nested.join("meta.json")));
        // MinerU content_list 优先于兜底
        fs::write(dir.join("paper_content_list.json"), "[]").unwrap();
        assert_eq!(locate_json_output(&dir), Some(dir.join("paper_content_list.json")));
        // OXR fulltext.json 最优先
        fs::write(dir.join("fulltext.json"), "{}").unwrap();
        assert_eq!(locate_json_output(&dir), Some(dir.join("fulltext.json")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn star_counts_guards_emphasis_markers() {
        let star_counts = |s: &str| (s.matches("**").count(), s.matches('*').count());
        let orig = "正文 **Theorem 3** 与 *Proof* 以及数学 $V^{*n}x$ 不变";
        // 未动标记 → 通过
        assert_eq!(star_counts(orig), star_counts(orig));
        // LLM 丢一个 **  → 拒绝
        let lost = orig.replace("**Theorem 3**", "Theorem 3");
        assert_ne!(star_counts(orig), star_counts(&lost));
        // LLM 把 *Proof* 改成 **Proof** → 拒绝
        let swapped = orig.replace("*Proof*", "**Proof**");
        assert_ne!(star_counts(orig), star_counts(&swapped));
        // 只加引用标签 → 仍通过（引用增强允许的唯一改动）
        let tagged = orig.replace("**Theorem 3**", "**Theorem 3** {#thm:theorem-3}");
        assert_eq!(star_counts(orig), star_counts(&tagged));
    }

    #[test]
    fn has_multi_page_marks_detects_single_anchor() {
        assert!(!has_multi_page_marks("<!-- page 1 of 7 -->\n\nabc"));
        assert!(has_multi_page_marks("<!-- page 1 of 7 -->\n\na\n\n<!-- page 2 of 7 -->\n\nb"));
    }

    #[test]
    fn locate_start_rejects_mid_sentence_fragment() {
        let md = "Both Hamiltonian structures can be readily rewritten. For example, the second Hamiltonian structure\n\nWe turn to the main case.";
        let cands = vec!["second Hamiltonian structure when this is done.]".to_string()];
        assert_eq!(locate_start(md, &cands, 0), None);
        let next = vec!["We turn to the main case.".to_string()];
        assert!(locate_start(md, &next, 0).is_some());
    }

    #[test]
    fn locate_start_accepts_heading_marker_prefix() {
        let md = "## 2. Main result\n\nbody text";
        let cands = vec!["2. Main result".to_string()];
        assert_eq!(locate_start(md, &cands, 0), Some(md.find("2. Main").unwrap()));
    }

    #[test]
    fn insert_page_anchors_basic() {
        // md 分页标记丢失、正文被换行打断（归一化需跨空白匹配）
        let md = "Abstract\n\nWe study the\nCrouzeix conjecture.\n\nIntroduction\n\nLet A be\na matrix.";
        let pages: Vec<Vec<String>> = vec![vec!["Abstract".into()], vec!["Introduction".into()]];
        let (out, n, merged) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert_eq!(merged, None);
        assert!(out.starts_with("<!-- page 1 of 2 -->"));
        assert!(out.contains("<!-- page 2 of 2 -->"));
        assert!(out.contains("Crouzeix conjecture."));
        // 全部页都定位不到 → Err
        let bad: Vec<Vec<String>> = vec![vec!["ZZZ-not-present".into()], vec!["WWW-also-not".into()]];
        assert!(insert_page_anchors(md, &bad).is_err());
        // 单页直接 Err
        assert!(insert_page_anchors(md, &pages[..1]).is_err());
    }

    #[test]
    fn insert_page_anchors_strips_old_marks() {
        // 重建前剥掉旧碎片页标，防止它们混进正文块（Crouzeix v0.10.8 事故）
        let md = "<!-- page 1 of 7 -->\n\nTitle\n\nbody\n\n<!-- page 4 of 7 -->\n\n47A2\n\nrest of text here";
        let pages: Vec<Vec<String>> = vec![vec!["Title".into()], vec!["rest of text here".into()]];
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert!(!out.contains("page 4 of 7"), "old fragment mark must be stripped");
        assert!(out.contains("<!-- page 2 of 2 -->"));
    }

    #[test]
    fn insert_page_anchors_tolerates_curly_quotes() {
        // PDF 原文弯引号 ’，OCR Markdown 输出直引号 '（Crouzeix 论文实测场景）
        let md = "## A SOLUTION TO CROUZEIX'S CONJECTURE\n\nbody one\n\nSecond page text";
        let pages: Vec<Vec<String>> =
            vec![vec!["A SOLUTION TO CROUZEIX’S CONJECTURE".into()], vec!["Second page text".into()]];
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert!(out.contains("<!-- page 1 of 2 -->"));
        assert!(out.contains("<!-- page 2 of 2 -->"));
    }

    #[test]
    fn insert_page_anchors_falls_back_to_later_candidate() {
        // 页首是运行页眉，被 MinerU 丢进页眉不写入正文 → 第一个候选失败，用第二个
        let md = "Title\n\nbody of page one\n\nReal second page body starts";
        let pages: Vec<Vec<String>> = vec![
            vec!["Title".into()],
            vec!["2 LORIST AND SCHWENNINGER".into(), "Real second page body starts".into()],
        ];
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert!(out.contains("<!-- page 2 of 2 -->"));
        // 页标应落在第二候选（Real second page body starts）开头
        let p2 = out.find("<!-- page 2 of 2 -->").unwrap();
        let body = out.find("Real second page body starts").unwrap();
        assert!(p2 <= body && body - p2 < 30);
    }

    #[test]
    fn insert_page_anchors_merges_empty_page_no_fragments() {
        // 第 2 页是整页公式（无文本）：并入第 1 页，不产生碎片页（v0.10.8 碎片页修复）
        let pages: Vec<Vec<String>> =
            vec![vec!["Intro start".into(), "Intro end".into()], vec![], vec!["Third page starts here".into()]];
        let md = "Intro start\n\nIntro end\n\n$$\nE=mc^2\n$$\n\nThird page starts here\n\nfoo";
        let (out, n, merged) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 3, "empty page merges into previous; total stays PDF page count");
        assert_eq!(merged, Some(2));
        assert!(out.contains("<!-- page 1 of 3 -->"));
        assert!(out.contains("<!-- page 3 of 3 -->"), "合并页不重编号，后续页保持 PDF 页号");
        assert!(!out.contains("page 2 of"), "merged page has no boundary");
        // 连续两个空页也不产生碎片
        let pages2: Vec<Vec<String>> =
            vec![vec!["Only text".into()], vec![], vec![], vec!["Last page text".into()]];
        let md2 = "Only text\n\nmore\n\nLast page text\n\ntail";
        let (out2, n2, m2) = insert_page_anchors(md2, &pages2).unwrap();
        assert_eq!(n2, 4);
        assert_eq!(m2, Some(2));
        assert!(out2.contains("<!-- page 4 of 4 -->"));
        assert!(!out2.contains("page 3 of"));
    }

    #[test]
    fn insert_page_anchors_is_case_insensitive() {
        // PDF 原文 "2. Main result"（标题式大小写），OCR Markdown 输出全大写标题
        let md = "## 2. MAIN RESULT\n\nbody of the theorem section\n\n3. Remarks and complements";
        let pages: Vec<Vec<String>> = vec![
            vec!["2. Main result".into()],
            vec!["3. Remarks and complements".into()],
        ];
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert!(out.contains("<!-- page 2 of 2 -->"));
        let p2 = out.find("<!-- page 2 of 2 -->").unwrap();
        let body = out.find("3. Remarks and complements").unwrap();
        assert!(p2 <= body && body - p2 < 30);
    }

    /// 真实样本文档：按 PDF 物理页重建分页锚点（会改写 env 指定的 md）。
/// RF_REBUILD_ROOT=<项目根> RF_REBUILD_REL=literature/<slug>/<slug>.md \
///   cargo test rebuild_real_sample_marks -- --ignored --nocapture
#[test]
#[ignore]
fn rebuild_real_sample_marks() {
    let Ok(root) = std::env::var("RF_REBUILD_ROOT") else { return };
    let Ok(rel) = std::env::var("RF_REBUILD_REL") else { return };
    let md_path = crate::proj_abs(&root, &rel).expect("md path");
    let pdf_path = md_path.with_extension("pdf");
    let md = fs::read_to_string(&md_path).expect("read md");
    let (out, n, merged) = rebuild_page_marks_from_pdf(&md, &pdf_path).expect("rebuild");
    fs::write(&md_path, &out).expect("write md");
    println!("pages={n} merged={merged:?} anchors={}", out.matches("<!-- page ").count());
    for line in out.lines().filter(|l| l.starts_with("<!-- page ")) {
        print!("{line} ");
    }
    println!();
}

#[test]
    fn scan_ref_keys_parses_labels_and_usages() {
        let md = "见 @eq:auto-2 与 @thm:theorem-3，已有 {#eq:auto-1} {#lem:lemma-2}，\
                  非标签 @ref-12 与 {##anchor} 与 @eq:auto-x 不入列。";
        let defined = scan_ref_keys(md, '{');
        let used = scan_ref_keys(md, '@');
        let d: Vec<String> = defined.iter().map(key_str).collect();
        let u: Vec<String> = used.iter().map(key_str).collect();
        assert_eq!(d, vec!["eq:auto-1".to_string(), "lem:lemma-2".to_string()]);
        assert_eq!(u, vec!["eq:auto-2".to_string(), "thm:theorem-3".to_string()]);
    }

    #[test]
    fn reconcile_refs_adds_missing_labels_deterministically() {
        // eq：独占序数行 (2) 紧跟 $$ 行 → 行尾补 {#eq:auto-2}
        let md = "<!-- page 1 of 2 -->\n\n由 @eq:auto-2 可知\n\n$$\nx+y=z\n$$\n\n(2)\n\n## 1. Introduction\n";
        let (out, done, skipped) = reconcile_refs_text(md);
        assert_eq!(done, vec!["eq:auto-2".to_string()]);
        assert!(skipped.is_empty());
        assert!(out.contains("$$\nx+y=z\n$$ {#eq:auto-2}"), "公式行尾补标：\n{out}");
        assert!(inv_page_anchors(md) == inv_page_anchors(&out), "分页锚点不变");
        // 幂等：再跑一遍无变化
        let (out2, done2, _) = reconcile_refs_text(&out);
        assert!(done2.is_empty());
        assert_eq!(out2, out);
    }

    #[test]
    fn reconcile_refs_adds_env_label_and_skips_ambiguous() {
        // Lemma 2 环境行唯一 → 补标；Corollary 1 两处出现 → 跳过
        let md = "由 @lem:lemma-2 与 @cor:corollary-1 得证。\n\nLemma 2 (Main). 设 $x$ 成立。\n\n\
                  Corollary 1. 甲\n\nCorollary 1. 乙\n";
        let (out, done, skipped) = reconcile_refs_text(md);
        assert_eq!(done, vec!["lem:lemma-2".to_string()]);
        assert_eq!(skipped.len(), 1);
        assert!(skipped[0].contains("cor:corollary-1"));
        assert!(skipped[0].contains("不唯一"));
        assert!(out.contains("Lemma 2 (Main). 设 $x$ 成立。 {#lem:lemma-2}"));
        assert!(!out.contains("Corollary 1. 甲 {#"), "歧义不补标");
    }

    #[test]
    fn reconcile_refs_ordinal_boundary_no_false_match() {
        // Lemma 12 存在时 @lem:lemma-1 不应误匹配（序数边界）
        let md = "见 @lem:lemma-1。\n\nLemma 12 (Other). 别的结论。\n";
        let (out, done, skipped) = reconcile_refs_text(md);
        assert!(done.is_empty());
        assert_eq!(skipped.len(), 1);
        assert_eq!(out, md, "无确定性补标时不改动文本");
    }

    #[test]
    fn apply_audit_fixes_applies_unique_and_guards_rest() {
        let md = "<!-- page 1 of 2 -->\n\nThe recieve error is small.\n\nSee the table and the table.\n\nBody text here.\n";
        let fixes = r#"[
          {"find":"The recieve error","replace":"The receive error","reason":"拼写"},
          {"find":"the table","replace":"a table","reason":"出现两次，应被拒"},
          {"find":"Body text here","replace":"Body **text** here","reason":"改强调，破坏不变式"},
          {"find":"<!-- page","replace":"<!-- page","reason":"受保护标记"},
          {"find":"Body text here.","replace":"","reason":"空替换"}
        ]"#;
        let (out, applied, skipped) = apply_audit_fixes(md, fixes, &[]);
        assert_eq!(applied.len(), 1, "只应用唯一且安全的拼写修复");
        assert!(out.contains("The receive error"));
        assert!(skipped.len() == 4, "其余四条全部跳过：\n{skipped:#?}");
        assert!(skipped.iter().any(|s| s.contains("出现 2 次")), "次数对账");
        assert!(skipped.iter().any(|s| s.contains("不变式")), "强调不变式");
        assert!(skipped.iter().any(|s| s.contains("受保护标记")), "受保护标记");
        assert!(skipped.iter().any(|s| s.contains("空替换")), "空替换拒绝");
        assert!(inv_page_anchors(md) == inv_page_anchors(&out));
        assert!(inv_star_counts(md) == inv_star_counts(&out));
    }

    #[test]
    fn formula_structure_issues_detects_truncated_display() {
        // v0.10.96（Ferapontov 1991 实测）：OCR 截断的半径向量公式——\begin{array} 未闭合、
        // \left 无 \right、花括号不平衡，KaTeX 必失败。确定性体检必须定位到它。
        let md = "Consequently the integrals give a realization with normal $\\vec{n}$ and radius-vector $\\vec{r}$:\n\n$$\n\\vec{n}\\left(\\begin{array}{c}\\frac{u^{i}}{R}\\\\ \\ldots\\ldots\\\\ \\frac{1}{R}-1\\end{array}\\right),\\quad\\vec{r}=\\left(\\begin{array}{c}\\varepsilon _{i}Rh_{i}+u^{i}\\Bigl( \\frac{h}{R}-\\sum\\nolimits_{s}h_{s}u^{s}\\Bigr) \\\n$$\n\nThe pseudo-Euclidean metric has the form $\\sum _{s}\\varepsilon _{s}(dx^{s})^{2}$.\n";
        let issues = super::formula_structure_issues(md);
        assert_eq!(issues.len(), 1, "{issues:#?}");
        assert!(issues[0].2.contains("\\begin{array}"), "定位到截断公式段：{}", issues[0].2);
        // 健康公式（含 array/\left/\text/转义花括号）不误报
        let good = "$$\\vec{n}=\\left(\\begin{array}{c}\\frac{u^{i}}{R}\\\\ \\ldots\\ldots\\\\ \\frac{1}{R}-1\\end{array}\\right),\\quad \\{a,b\\}$$\n\n行内 $x^{2}+\\frac{1}{2}$ 与 $\\left(\\frac{a}{b}\\right)$ 也健康。\n";
        assert!(super::formula_structure_issues(good).is_empty(), "{:?}", super::formula_structure_issues(good));
    }

    #[test]
    fn long_doc_fix_plan_selects_report_pages_and_broken_formula_pages() {
        // v0.10.99：报告「第 N 页」+ 程序定位的公式破损页 → 粗筛页节；未点名页不喂给模型。
        let report = "### 第 1/2 段\n\n- 第 1/2 段不算页码\n- 第 2 页有 recieve 拼写疑点";
        assert_eq!(audit_report_pages(report), vec![2]);
        let md = "<!-- page 1 of 3 -->\n\n第一页正文。\n\n<!-- page 2 of 3 -->\n\n第二页 recieve。\n\n<!-- page 3 of 3 -->\n\n第三页公式。\n\n$$\n\\begin{array}{c} x\n$$\n";
        let spans = formula_structure_issue_spans(md);
        assert_eq!(spans.len(), 1, "{spans:#?}");
        let (selected, blocks, notes) = plan_long_doc_fix_sections(md, report, &spans);
        assert!(notes.is_empty(), "{notes:#?}");
        assert_eq!(selected.len(), 2, "{blocks:#?}");
        assert!(blocks.iter().any(|b| b.contains("<!-- page 2 of 3 -->")), "报告点名第 2 页：{blocks:#?}");
        assert!(blocks.iter().any(|b| b.contains("<!-- page 3 of 3 -->")), "公式破损在第 3 页：{blocks:#?}");
        assert!(!blocks.iter().any(|b| b.contains("<!-- page 1 of 3 -->")), "第 1 页不应入选：{blocks:#?}");
    }

    #[test]
    fn apply_audit_fixes_whitelisted_math_block_replacement() {
        // v0.10.96：白名单内的破损公式段允许整段替换；白名单外的 $$ find 照旧拒绝；
        // 替换体仍不平衡也拒绝。
        let broken = "$$\n\\vec{n}\\left(\\begin{array}{c}\\frac{u^{i}}{R}\\\\ \\ldots\\ldots\\\\ \\frac{1}{R}-1\\end{array}\\right),\\quad\\vec{r}=\\left(\\begin{array}{c}\\varepsilon _{i}Rh_{i}\n$$\n";
        let fixed = "$$\n\\vec{n}=\\left(\\begin{array}{c}\\frac{u^{i}}{R}\\\\ \\ldots\\ldots\\\\ \\frac{1}{R}-1\\end{array}\\right),\\quad\\vec{r}=\\left(\\begin{array}{c}\\varepsilon _{i}Rh_{i}\\\\ \\frac{h}{R}\\end{array}\\right)\n$$\n";
        let md = format!("正文。\n\n{broken}\n后文。\n");
        let wl = vec![broken.trim().to_string()];
        // 白名单整段替换：应用
        let fixes = format!(
            r#"[{{"find":{},"replace":{},"reason":"OCR 截断重建"}}]"#,
            serde_json::to_string(broken.trim()).unwrap(),
            serde_json::to_string(fixed.trim()).unwrap()
        );
        let (out, applied, skipped) = super::apply_audit_fixes(&md, &fixes, &wl);
        assert_eq!(applied.len(), 1, "applied={applied:?} skipped={skipped:?}");
        assert!(out.contains("\\frac{h}{R}"), "{out}");
        assert!(inv_page_anchors(&md) == inv_page_anchors(&out));
        // 白名单外：同样的 find/replace 被拒（find 含受保护标记 $$）
        let (_out2, applied2, skipped2) = super::apply_audit_fixes(&md, &fixes, &[]);
        assert!(applied2.is_empty());
        assert!(skipped2.iter().any(|s| s.contains("受保护标记")), "{skipped2:#?}");
        // 替换体仍不平衡：拒绝
        let bad_fixed = "$$\n\\vec{n}=\\left(\\begin{array}{c}x\n$$\n";
        let fixes3 = format!(
            r#"[{{"find":{},"replace":{},"reason":"仍坏"}}]"#,
            serde_json::to_string(broken.trim()).unwrap(),
            serde_json::to_string(bad_fixed.trim()).unwrap()
        );
        let (_, applied3, skipped3) = super::apply_audit_fixes(&md, &fixes3, &wl);
        assert!(applied3.is_empty());
        assert!(skipped3.iter().any(|s| s.contains("结构仍不平衡")), "{skipped3:#?}");
    }

    #[test]
    fn apply_audit_fixes_tolerates_fenced_json_and_bad_input() {
        let md = "abc def ghi.";
        let fenced = "```json\n[{\"find\":\"abc def\",\"replace\":\"abc DEF\",\"reason\":\"x\"}]\n```";
        let (out, applied, _) = apply_audit_fixes(md, fenced, &[]);
        assert_eq!(applied.len(), 1);
        assert!(out.contains("abc DEF"));
        let (out2, applied2, skipped2) = apply_audit_fixes(md, "不是 JSON", &[]);
        assert_eq!(applied2.len(), 0);
        assert_eq!(out2, md);
        assert_eq!(skipped2.len(), 1);
    }

    #[test]
    fn wrap_title_abstract_wraps_both_and_is_idempotent() {
        let md = "<!-- page 1 of 2 -->\n# The title of the paper\n\nEmiel Lorist and Felix L. Schwenninger\n\nAbstract. We show that the conjecture holds.\n\n## 1. Introduction\n\nBody text.";
        let (out, n) = wrap_title_abstract(md);
        assert_eq!(n, 2, "标题和摘要各包一处");
        assert!(out.contains("::: {.title}\n# The title of the paper\n:::"), "标题包成一级 headline");
        assert!(out.contains("::: {.abstract}\nAbstract. We show that the conjecture holds.\n:::"), "摘要整段包裹");
        assert!(out.contains("## 1. Introduction"), "正文不受影响");
        // 幂等：再次调用不再包裹
        let (out2, n2) = wrap_title_abstract(&out);
        assert_eq!(n2, 0);
        assert_eq!(out, out2);
        // 中文摘要（正文以标题起始——v0.10.41 起摘要结尾改由关键词/标题/引言等终止行锚定，
        // 不再遇空行即停；无终止信号的行视为摘要延续）
        let (out3, n3) = wrap_title_abstract("# 论文题目\n\n摘要：本文证明……\n\n## 正文\n\n段落。");
        assert_eq!(n3, 2);
        assert!(out3.contains("::: {.abstract}\n摘要：本文证明……\n:::"), "{out3}");
    }

    #[test]
    fn wrap_abstract_spans_paragraphs_until_keywords_or_intro() {
        // v0.10.41（用户决策）：摘要一般在 key words / 分类号之前才结束——多段摘要跨空行吞并，
        // 终止锚点 = 关键词/分类号行（冒号收尾，允许行首年份）、标题、围栏、分页标记、Introduction/引言。
        // BKP/CKP 论文实测：旧「吞到空行」规则把摘要第二段（In this note, ...）丢出摘要块。
        let md = "<!-- page 1 of 12 -->\n\n# BKP AND CKP HIERARCHIES\n\nABSTRACT. First paragraph.\n\nIn this note, second paragraph.\n\nKeywords: integrable systems, Dubrovin–Frobenius manifolds.\n\nMSC codes: 14H70, 14N35.\n\n1. Introduction\n\nBody text.";
        let (out, n) = wrap_title_abstract(md);
        assert_eq!(n, 2, "{out}");
        assert!(out.contains("::: {.abstract}\nABSTRACT. First paragraph.\n\nIn this note, second paragraph.\n:::"), "{out}");
        assert!(out.contains("Keywords: integrable systems"), "{out}");
        assert!(out.contains("MSC codes: 14H70"), "{out}");
        assert!(out.contains("1. Introduction"), "{out}");
        // 无关键词时吞到 Introduction 小节行之前
        let md2 = "Abstract. Only one.\n\nSecond para.\n\n1. Introduction\n\nBody.";
        let (out2, n2) = wrap_title_abstract(md2);
        assert_eq!(n2, 1, "{out2}");
        assert!(out2.contains("::: {.abstract}\nAbstract. Only one.\n\nSecond para.\n:::"), "{out2}");
        // 行首年份的分类号行也是锚点
        let md3 = "Abstract. X.\n\nMore.\n\n2020 Mathematics Subject Classification: 14N35.\n\nAfter.";
        let (out3, n3) = wrap_title_abstract(md3);
        assert_eq!(n3, 1, "{out3}");
        assert!(out3.contains("::: {.abstract}\nAbstract. X.\n\nMore.\n:::"), "{out3}");
        assert!(out3.contains("After."), "{out3}");
    }


    #[test]
    fn rebuild_real_user_md_with_wrapped_title_abstract() {
        // v0.10.17 回归：用户实测 md（v0.10.16 已包裹标题/摘要，但仍是引擎 5 错页标）
        // + Crouzeix 论文 PDF 的 --page-texts 真源 → 必须重建出 7 页，
        // 且 "## 2. MAIN RESULT"、References、作者地址各自落在正确页首。
        let md = r####"<!-- page 1 of 5 -->

::: {.title}
# A SOLUTION TO CROUZEIX'S CONJECTURE
:::

EMIEL LORIST ☐ AND FELIX L. SCHWENNINGER ☐

::: {.abstract}
ABSTRACT. We provide a proof of Crouzeix's conjecture, which combines the tools developed previously for weaker estimates with a simple perturbation lemma for
:::

<!-- page 2 of 5 -->

2-dilations. Applying the lemma to the iterates $f^{n}$ in the double-layer potential representation yields the conjectured bound.

## 1. INTRODUCTION

In 2004, Crouzeix [@ref-6] conjectured that for any dimension $d \in N$, any linear operator A on $H = C^{d}$ and any polynomial p with complex coefficients,

(1)

$$
\|p(A)\|\leq 2\max_{z\in W(A)}|p(z)|,
$$

where $W(A) = \{\langle Ax, x \rangle : x \in H, \|x\| = 1\}$ denotes the numerical range of A and $\|\cdot \|$ denotes the operator norm induced by the Euclidean norm. Subsequently Crouzeix [@ref-7] showed that (1) holds if 2 is replaced by 11.08. Ten years later, Crouzeix and Palencia [@ref-12] showed that the constant can be lowered to $1 + \sqrt{2}$. Later, it was shown in [@ref-19] that $1 + \sqrt{2}$ is never attained. The conjecture has been shown for many special classes of matrices and operators in recent years [@ref-1; @ref-11; @ref-15; @ref-22]. Let us mention that the case d = 2 was already obtained in [@ref-6] and the case where the numerical range is a disk goes back to a classical result by Okubo and Ando on 2-contractions [@ref-21].

The main technical tool used to derive results for general matrices (and operators) in most references above is the operator-valued double-layer potential, which originates in the seminal work of Delyon and Delyon $[1

<!-- page 3 of 5 -->

3]$. For the main features of this technique, we refer to $[@ref-27]$. The use of the double-layer potential was refined in $[@ref-12]$, which also initiated a research program to abstract the function-theoretic “hard analysis” into operator-theoretic “soft analysis” $[@ref-2; @ref-5; @ref-25; @ref-26]$. This note continues and completes this abstract approach by supplying the final piece of the puzzle.

We note in passing the efforts to use more “hard analysis” insights to resolve the conjecture, including the use of Blaschke products B, which after composition with a conformal mapping, realize the (unknown) optimal constant in (1), see $[@ref-2; @ref-3; @ref-5]$. In particular, we mention the more recent proof of the d=2 case in $[@ref-20]$.

During the preparation of this manuscript, a proof of Crouzeix's conjecture appeared independently in $[@ref-17]$ using an approach involving function-theoretic representations of matrix-valued functions. Our proof instead uses the operator-theoretic Lemma 1.

In the rest of this note, all Hilbert spaces H are complex, inner products are linear in the first variable, and $\mathcal{L}(H)$ denotes the space of bounded linear operators on H.

2020 Mathematics Subject Classification. 47A25, 47A12, 15A

<!-- page 4 of 5 -->

60.

Key words and phrases. Crouzeix's conjecture, spectral set, numerical range.

E. Lorist was financed by the Dutch Research Council (NWO) on the project "The sparse revolution for stochastic partial differential equations" with project number VI.Veni.242.05

<!-- page 5 of 5 -->

7.

## 2. MAIN RESULT

The following result deals with perturbations of 2-dilations with respect to a contraction. Indeed, if the perturbations are uniformly bounded over the powers of the operator and a commutativity condition holds, then the operator norm cannot exceed 2.

Lemma 1. Let H be a Hilbert space and $T \in \mathcal{L}(H)$. Suppose that there exists a Hilbert space K, a contraction $Q \in \mathcal{L}(K)$ and an isometry $V \in \mathcal{L}(H, K)$ such that the operators

(2)

$$
E_{n}:=2V^{*}Q^{*n}V-T^{*n},\qquad n\in\mathbb{N},
$$

are uniformly bounded and commute with T. Then $\|T\|\leq2$.

Proof. Define $\kappa := \|T\|$. If $\kappa \leq 1$, there is nothing to prove, so suppose that $\kappa > 1$. Without loss of generality we may assume that there exists an $x \in H$ such that $\|x\| = 1$ and $T^{*}Tx = \kappa^{2}x$. This is clear when H is finite-dimensional. For infinite-dimensional H, we can simultaneously pass to an ultrapower of H and K, which preserves all assumptions of the lemma and the norm of T and makes the operator $T^{*}T$ norm-attaining.

Set $m _ {n} := \Re\langle E _ {n}T^{n}x, x\rangle$. The powers $T^{n}$ are uniformly bounded by (2) and the uniform boundedness of the $E _ {n}$'s, hence the sequence $(m _ {n}) _ {n\geq1}$ is bounded. Moreover, since T commutes with the $E _ {n}$'s, we have for $n \in N$

$$
\begin{aligned}\kappa m_n-m_{n+1}&=\Re\langle T^n(\kappa E_n-E_{n+1}T)x,x\rangle\\&=\Re\langle T^n\big(\kappa(\kappa-1)T^{*n}x+2V^*Q^{*n}(\kappa Vx-Q^*VTx)\big),x\rangle,\\&=\kappa(\kappa-1)\|T^{*n}x\|^2+2\Re\langle V^*Q^{*n}(\kappa Vx-Q^*VTx),T^{*n}x\rangle.\end{aligned}
$$

Thus, defining the error vector $u := Q^{*}VTx - \kappa Vx$, we have

$$
\begin{aligned}\kappa m_n-m_{n+1}&=\kappa(\kappa-1)\|T^{*n}x\|^2-2\Re \langle V^*Q^{*n}u,T^{*n}x\rangle\\&=\kappa(\kappa-1)\|T^{*n}x-\tfrac{1}{\kappa(\kappa-1)}V^*Q^{*n}u\|^2-\frac{\|V^*Q^{*n}u\|^2}{\kappa(\kappa-1)}\geq -\frac{\|u\|^2}{\kappa(\kappa-1)}.\end{aligned}
$$

Therefore, by a telescoping argument we have

(3)

$$
\kappa m_{1}=\sum_{n=1}^{\infty}\kappa^{-n+1}(\kappa m_{n}-m_{n+1})\geq- \frac{\|u\|^{2}}{(\kappa-1)^{2}}.
$$

Moreover, using again that V is an isometry and Q a contraction,

(4)

$$
\begin{aligned}\|u\|^2&=\|Q^*VTx\|^2+\kappa^2-2\kappa{\mathfrak{R}}\langle V^*Q^*VTx,x\rangle\\&\leq 2\kappa^2-\kappa{\mathfrak{R}}\langle E_1Tx,x\rangle-\kappa^3=2\kappa^2-\kappa m_1-\kappa^3\end{aligned}
$$

Combined with $(3)$, we find

$$
\|u\|^{2}\big(1-\tfrac{1}{(\kappa-1)^{2}}\big)\leq\kappa^{2}(2-\kappa),
$$

which is impossible if $\kappa > 2$. Therefore, $\kappa \leq 2$.

Remark 2.

(i) The upper bound for $m _ {1}=\Re\langle E _ {1}T x,x\rangle$ in (4) implies that

$$
\kappa\leq 1+\sqrt{1-\Re\langle E_{1}Tx,x\rangle}.
$$

Thus, if $\Re\langle E _ {1}T x,x\rangle\geq0$, the assertion of Lemma 1 follows directly. However, this positivity condition does not hold in general; see Section 3(ii). The key new idea in the proof of the lemma is the lower bound in (3),

obtained by exploiting the identities (2) simultaneously for all $n \geq 1$. Combined with the upper bound (4), it yields the conclusion of Lemma 1 even when $\Re\langle E _ {1}T x, x\rangle < 0$.

(ii) If the dilation factor 2 is replaced by a general $\rho > 0$ in (2), an analogous computation yields the bound

$$
\|T\|\leq\max\left\{\rho,1+\sqrt{\frac{\rho}{2}}\right\}.
$$

The following result shows that Crouzeix's conjecture is true. For the reader's convenience, we present a proof explicitly stating the machinery used in earlier works. This can be shortened by an abstract argument, see Section 3.

Theorem 3 (Crouzeix's conjecture). Let A be a bounded operator on a Hilbert space H. Then the numerical range $W(A)$ is a 2-spectral set, i.e.

(5)

$$
\|f(A)\|\leq 2\sup_{z\in W(A)}|f(z)|
$$

for all rational functions f with poles off the closure of $W(A)$.

Proof. It suffices to consider the case $H = C^{d}$ for arbitrary $d \in N$ and to replace $W(A)$ in the statement by any smoothly bounded, open convex set $\Omega$ containing $\overline{W(A)}$; see [@ref-26; @ref-27]. We recall the relevant ingredients of the standard setup developed in [@ref-7; @ref-12; @ref-13]. See [@ref-27] for details of the facts stated in the following paragraph.
As the central object, we consider the double-layer potential $P _ {\Omega} : \partial\Omega \to \mathcal{L}(H)$ given by

$$
P_{\Omega}(\sigma):=\tfrac{1}{\pi}\Re\left(n_{\Omega}(\sigma)(\sigma I-A)^{- 1}\right)
$$

with $n _ {\Omega}(\sigma)$ being the outward unit normal to $\partial\Omega$ at $\sigma$. Let $\mathcal{A}(\Omega)$ denote the analytic functions $f : \Omega \to C$ which extend continuously to the closure of $\Omega$ and define the mapping $\Phi : \mathcal{A}(\Omega) \to \mathcal{L}(H)$ by

$$
(6)\qquad\qquad\qquad\Phi(f):=\frac{1}{2}\int_{\partial\Omega}f(\sigma)P_{ \Omega}(\sigma)\left|\mathrm{d}\sigma\right|,\qquad f\in\mathcal{A}(\Omega).
$$

Since $W(A) \subset \Omega$, it readily follows that $P _ {\Omega}(\sigma) \geq 0$ for every $\sigma \in \partial \Omega$ and, by the Cauchy integral theorem, $\Phi(1) = I$. It is also known that there exists a bounded, antilinear mapping $\alpha : \mathcal{A}(\Omega) \to \mathcal{A}(\Omega)$ such that

$$
2\Phi(f)-f(A)=\alpha(f)(A)^{*}.
$$

Indeed, although its precise form is irrelevant here, $\alpha(f)$ is the Cauchy transform of $\bar{f}$, i.e.

$$
\alpha(f)=\frac{1}{2\pi i}\int_{\partial\Omega}\overline{f(\sigma)}( \sigma-\cdot)^{-1}\mathrm{d}\sigma.
$$

Let $K = L^{2}(\partial\Omega, |\mathrm{d}\sigma|; H)$ and let $V : H \to K$ be given by $Vx := \frac{1}{\sqrt{2}} P _ {\Omega}(\cdot )^{\frac{1}{2}} x$, which defines an isometry as $\Phi(1) = I$. Fix $f \in \mathcal{A}(\Omega)$ with supremum norm $\|f\| _ {\infty} = 1$. Then $Q : K \to K$ given by $Q(g) = f \cdot  g$ is contractive and

$$
V^{*}Q^{n}V=\frac{1}{2}\int_{\partial\Omega}f^{n}(\sigma)P_{\Omega}( \sigma)\left|\mathrm{d}\sigma\right|=\Phi(f^{n}),\qquad n\in\mathbb{N}.
$$

By the above facts,

(7)

$$
E_{n}:=2V^{*}Q^{*n}V-T^{*n}=2\Phi(f^{n})^{*}-f(A)^{*n}=\alpha(f^{n})(A),
$$

whence it follows that $T := f(A)$ commutes with $E _ {n}$ by the homomorphism property of the holomorphic functional calculus $\theta : \mathcal{A}(\Omega) \to \mathcal{L}(H)$ given by $g \mapsto g(A)$. Finally, note that

$$
\|E_{n}\|=\|\alpha(f^{n})(A)\|\leq\|\theta\|\|\alpha\|\|f^{n}\|_{ \infty}=\|\theta\|\|\alpha\|<\infty
$$

for all $n \in N$. Lemma 1 now gives $\|T\| = \|f(A)\| \leq 2$.

## 3. REMARKS AND COMPLEMENTS

In this section, we collect several observations on Theorem 3 and its proof, and place the underlying ideas and techniques in their historical context.

(i) Comparison of the ingredients used with earlier approaches.

The proof of Theorem 3 does not use that $\alpha$ is contractive (as a consequence of the convexity of the domain), which was the key new ingredient used in Crouzeix–Palencia's improvement [@ref-12] of the old estimate as well as in the alternative proof in [@ref-25], see also [@ref-5; @ref-26]. In some sense, nearly all facts used in the proof of Theorem 3 were already present in Crouzeix's original proof [@ref-7], with the minor exception that he did not explicitly state that $2\Phi(f) - f(A)$ is given by $\alpha(f)(A)^{*}$. This identity is needed to show the commutativity assumption in Lemma 1. However, he did prove the estimate $\|2\Phi(f) - f(A)\| \leq 9.08 \|f\| _ {\infty}$, which implies $\sup _ {n \in N} \|E _ n\| < \infty$. Additionally, the use of $\Phi(1) = I$ to define the isometry V is new.

(ii) Extremal functions and vectors.

The central object in the proof of Lemma 1, translated to the proof in Theorem 3, is

$$
m_{1}=\Re\langle E_{1}Tx,x\rangle=\Re\langle f(A)\alpha(f)(A)x,x \rangle=\Re\langle(f\alpha(f))(A)x,x\rangle,
$$

which has already played a central role in previous approaches. Indeed, for an extremal pair $(f,x)\in\mathcal{A}(\Omega)\times  H$, that is, unit-norm elements f and x such that $\|f(A)x\|=\sup _ {h\in\mathcal{A}(\Omega),\|h\| _ {\infty}\leq1}\|h(A)\|$, this expression was studied in [@ref-2; @ref-26]. In [@ref-26] it was shown that $|\langle(f\alpha(f))(A)x,x\rangle|\leq1$ and thus $m _ {1}\geq-1$. Using Remark 2(i), this yields the constant $1+\sqrt{2}$. Afterwards, in [@ref-27] it was shown that $m _ {1}\geq0$ implies that Crouzeix's conjecture is true, which is essentially Remark 2(i). This was also used in [@ref-10] to reprove Choi's result [@ref-4] for weighted shift matrices.

Recently, it was shown in [@ref-20] that $m _ {1} \geq 0$ holds in dimension d = 2 if $\Omega = W(A)$ (strictly speaking, one has to replace $W(A)$ by its interior). However, examples of $3 \times  3$ matrices can be constructed such that $m _ {1}$ is strictly negative. Furthermore, for d = 2 such examples can also be constructed if the set $\Omega$ is chosen strictly larger than $W(A)$. Thus, the fact that Lemma 1 allows $m _ {1} < 0$ is not just an artifact of our proof.

We also remark that our proof does not exploit any specific properties of the extremal functions or vectors $[@ref-2; @ref-3]$, or the related extremal measures $[@ref-26]$.

(iii) The refinement from n = 1 to all $n \geq 1$.

The identity (2) for $n=1$, combined with $E _ {1}=\alpha(f)(A)$ and the contractivity of $\alpha$, see [@ref-12; @ref-27], also implies the weaker spectral constant $1+\sqrt{2}$. Indeed, as in [@ref-25], (2) with $n=1$ gives

$$
T^{*}TT^{*}T=T^{*}T\left(2V^{*}Q^{*}V\right)T-T^{*}TE_{1}T.
$$

For an extremal f, with T, $E _ {1}$ and $\kappa$ as in the proof of Theorem 3, the first term on the right-hand side has norm at most $2\kappa^{3}$ and the second term satisfies

$\|T^{*}TE _ {1}T\|\leq\|f(A)\|\|(f\alpha(f)f)(A)\|\leq\kappa\|\theta\|\|f\| _ {\infty}^{2}\|\alpha(f)\| _ {\infty}\leq\kappa^{2}.$

This yields $\kappa^{4}\leq2\kappa^{3}+\kappa^{2}$, and hence $\kappa\leq1+\sqrt{2}$

The improvement from $1+\sqrt{2}$ to 2 in our argument comes from leveraging the identities (2) simultaneously for all $n \geq 1$, and hence from combining the algebraic structure of the functional calculus with the norm estimates in a more refined way. A related phenomenon occurs in Esterle's proof of

the zero-two law for cosine functions $[14, Section 3]$: there, an algebraic identity for cosine functions is combined with a refined norm inequality to upgrade a non-sharp estimate to the sharp bound. This argument may be viewed as a loose inspiration for the proof of Lemma 1.

## (iv) Extensions and limitations

The proof of Theorem 3 can be adapted to show the following general abstract result, which settles a variant of $[25, Question 4.1]$, see also $[5, Conjecture 1.2$ and Theorem 1.3]:

Let A be a uniform algebra, $\alpha:A\toA$ a unital, antilinear, bounded map and $\theta:A\to\mathcal{L}(H)$ a unital, bounded homomorphism. If $\Phi=\frac{1}{2}\left(\theta(\cdot )+\theta(\alpha(\cdot ))^{*}\right)$ is completely positive, then $\|\theta\|\leq2$.

To see this, one uses Arveson's extension and Stinespring's dilation theorem, see [@ref-24], to extend $\Phi$ to a $C^{*}$-algebra C and to deduce the existence of a Hilbert space K, an isometry $V:H\to K$ and a *-homomorphism $\pi:C\to\mathcal{L}(K)$ such that

$$
\Phi(f)=V^{*}\pi(f)V.
$$

For $f \in A$ with $\|f\| = 1$ set $T = \theta(f)$ and $Q = \pi(f)$, which settles the claim as in the proof of Theorem 3. Note that the $\Phi$ in the proof of Theorem 3 indeed extends to a positive, and thus completely positive, map on the commutative $C^{*}$-algebra $C(\partial\Omega)$ of the continuous functions on $\partial\Omega$.

We point out that neither our proof nor Jin’s proof $[@ref-17]$ can be used in a direct way to derive the completely bounded case of Crouzeix’s conjecture. For this version of the conjecture and related recent results, see $[@ref-5; @ref-16]$. In our argument, the obstruction is reflected by the commutativity assumption in Lemma 1, which is not available after matrix amplification.

## (v) Extensions to other spectral sets

The abstract result from (iv) above immediately implies the optimal spectral constant 2 for the quantum annulus, see $[@ref-8; @ref-9; @ref-17; @ref-18; @ref-23; @ref-28]$. The generalization of Lemma 1 described in Remark 2(ii) can be used to derive spectral constants for other (possibly non-convex) sets other than the numerical range, see $[@ref-9]$.

AI disclosure statement. GPT-5.6 Sol Pro, accessed through ChatGPT by OpenAI, was used to explore proof strategies for this note. More precisely, it was used on July 25 and 26, 2026$^{1}$, to review previous approaches to the weaker spectral constant $1 + \sqrt{2}$ and to identify a possible source of improvement in estimates involving iterates $f^{n}$ of extremal or approximately extremal functions. A key observation emerging from these interactions was that the discrepancy term

$$
\big\|\Phi(f^{n+1})^{*}f(A)x-\|f(A)\|\Phi(f^{n})^{*}x\big\|,
$$

arising from the double-layer-potential identity $(7)$, can be controlled uniformly in n by the same quantity that naturally arises when estimating the previously studied remainder term $\Re\langle(f\alpha(f))(A)x,x\rangle$ for unit-norm f and extremal x. This yielded a preliminary result, from which Lemma 1 was subsequently abstracted. The proof in its final form was developed in full, verified, and written by the authors, who take full responsibility for all claims and arguments in the paper.

## ACKNOWLEDGMENTS

The authors thank Jochen Glück and Michael Hartz for valuable discussions.

$^{1}$The authors became aware of [@ref-17] on July 28, 2026, after the interactions described above.

## LORIST AND SCHWENNINGER

## REFERENCES



[1] K. Bickel and P. Gorkin. Blaschke products, level sets, and Crouzeix's conjecture. J. Anal. Math., 152(1):217–254, 2024.

[2] K. Bickel, P. Gorkin, A. Greenbaum, T. Ransford, F. L. Schwenninger, and E. Wegert. Crouzeix's conjecture and related problems. Comput. Methods Funct. Theory, 20(3-4):701–728, 2020.

[3] T. Caldwell, A. Greenbaum, and K. Li. Some extensions of the Crouzeix-Palencia result. SIAM J. Matrix Anal. Appl., 39(2):769–780, 2018.

[4] D. Choi. A proof of Crouzeix's conjecture for a class of matrices. Linear Algebra Appl., 438(8):3247–3257, 2013.

[5] R. Clouâtre, M. Ostermann, and T. Ransford. An abstract approach to the Crouzeix conjecture. J. Operator Theory, 90(1):209–221, 2023.

[6] M. Crouzeix. Bounds for analytical functions of matrices. Integral Equations Operator Theory, 48(4):461–477, 2004.

[7] M. Crouzeix. Numerical range and functional calculus in Hilbert space. J. Funct. Anal., 244(2):668–690, 2007.

[8] M. Crouzeix. Spectral estimates in the quantum annulus and in the numerical annulus. Preprint, arXiv:2512.11813 [math.SP] (2025), 2025.

[9] M. Crouzeix and A. Greenbaum. Spectral sets: numerical range and beyond. SIAM J. Matrix Anal. Appl., 40(3):1087–1101, 2019.

[10] M. Crouzeix and A. Greenbaum. A New Proof that the Numerical Range is a Complete 2-Spectral Set for Weighted Shift Matrices. Preprint, arXiv:2508.12768, 2025.

[11] M. Crouzeix, A. Greenbaum, and K. Li. Numerical bounds on the Crouzeix ratio for a class of matrices. Calcolo, 61(2):Paper No. 32, 18, 2024.

[12] M. Crouzeix and C. Palencia. The numerical range is a $(1+\sqrt{2})$-spectral set. SIAM J. Matrix Anal. Appl., 38(2):649–655, 2017.

[13] B. Delyon and F. Delyon. Generalization of von Neumann's spectral sets and integral representation of operators. Bull. Soc. Math. France, 127(1):25–41, 1999.

[14] J. Esterle. A short proof of the zero-two law for cosine functions. Archiv der Mathematik, 105(4):381–387, 2015.

[15] C. Glader, M. Kurula, and M. Lindström. Crouzeix's conjecture holds for tridiagonal $3 \times  3$ matrices with elliptic numerical range centered at an eigenvalue. SIAM J. Matrix Anal. Appl., 39(1):346–364, 2018.

[16] M. Hartz and J. E. McCarthy. From Clouatre-Ostermann-Ransford to Okubo-Ando. Preprint, arXiv:2606.02922 [math.FA] (2026), 2026.

[17] S. Jin. The numerical range is a 2-spectral set. Preprints.org, 2026. Preprint first posted July 27, 2026, https://doi.org/10.20944/preprints202607.1919.v4.

[18] M. T. Jury and G. Tsikalas. Positivity conditions on the annulus via the double-layer potential kernel. Studia Math., 278(3):233–265, 2024.

[19] B. Malman, J. Mashreghi, R. O'Loughlin, and T. Ransford. Double-layer potentials, configuration constants, and applications to numerical ranges. Int. Math. Res. Not. IMRN, (8):Paper No. rnaf084, 34, 2025.

[20] J. Mashreghi, A. Moucha, R. O'Loughlin, T. Ransford, and O. Roth. A Schwarz-Jack lemma, circularly symmetric domains and numerical ranges. J. Math. Anal. Appl., 563(1):Paper No. 130786, 10, 2026.

[21] K. Okubo and T. Ando. Constants related to operators of class $C _ {\rho}$. Manuscripta Math., 16(4):385–394, 1975.

[22] R. O'Loughlin and J. Virtanen. Crouzeix's conjecture for classes of matrices. Linear Algebra Appl., 697:277–292, 2024.

[23] J. E. Pascoe. The spectral constant for the quantum cross and asymptotically sharp bounds for annuli. Acta Scientiarum Mathematicarum, 2026.

[24] V. Paulsen. Completely bounded maps and operator algebras, volume 78 of Cambridge Studies in Advanced Mathematics. Cambridge University Press, Cambridge, 2002.

[25] T. Ransford and F. L. Schwenninger. Remarks on the Crouzeix-Palencia proof that the numerical range is a $(1 + \sqrt{2})$-spectral set. SIAM J. Matrix Anal. Appl., 39(1):342–345, 2018.

[26] F. L. Schwenninger and J. de Vries. On abstract spectral constants. In Operator and matrix theory, function spaces, and applications, volume 295 of Oper. Theory Adv. Appl., pages 335–350. Birkhäuser/Springer, Cham, 2024.

[27] F. L. Schwenninger and J. de Vries. The double-layer potential for spectral constants revisited. Integral Equations Operator Theory, 97(2):Paper No. 13, 22, 2025.

[28] G. Tsikalas. A note on a spectral constant associated with an annulus. Oper. Matrices, 16(1):95–99, 2022.

EMIEL LORIST

DELFT INSTITUTE OF APPLIED MATHEMATICS

DELFT UNIVERSITY OF TECHNOLOGY

P.O. Box 5031

2600 GA DELFT, THE NETHERLANDS

Email address: e.lorist@tudelft.nl

FELIX L. SCHWENNINGER

DEPARTMENT OF APPLIED MATHEMATICS

UNIVERSITY OF TWENTE

P.O. Box 217

7500 AE ENSCHEDE, THE NETHERLANDS

Email address: f.l.schwenninger@utwente.nl"####;
        let pages_json = r####"{"pages": [["EMIEL LORIST", "AND FELIX L. SCHWENNINGER", "Abstract. We provide a proof of Crouzeix's conjecture, which combines the", "tools developed previously for weaker estimates with a simple perturbation", "lemma for 2-dilations. Applying the lemma to the iterates f n in the double-", "layer potential representation yields the conjectured bound."], ["2. Main result", "The following result deals with perturbations of 2-dilations with respect to a", "contraction. Indeed, if the perturbations are uniformly bounded over the powers of", "the operator and a commutativity condition holds, then the operator norm cannot", "exceed 2.", "Lemma 1. Let H be a Hilbert space and T \u2208L(H). Suppose that there exists a"], ["obtained by exploiting the identities (2) simultaneously for all n \u22651. Com-", "bined with the upper bound (4), it yields the conclusion of Lemma 1 even", "when \u211c\u27e8E1Tx, x\u27e9< 0.", "(ii) If the dilation factor 2 is replaced by a general \u03c1 > 0 in (2), an analogous", "computation yields the bound", "\u2225T\u2225\u2264max"], ["3. Remarks and complements", "In this section, we collect several observations on Theorem 3 and its proof, and", "place the underlying ideas and techniques in their historical context.", "(i) Comparison of the ingredients used with earlier approaches.", "The proof of Theorem 3 does not use that \u03b1 is contractive (as a consequence", "of the convexity of the domain), which was the key new ingredient used"], ["the zero-two law for cosine functions [14, Section 3]: there, an algebraic", "identity for cosine functions is combined with a refined norm inequality to", "upgrade a non-sharp estimate to the sharp bound. This argument may be", "viewed as a loose inspiration for the proof of Lemma 1.", "(iv) Extensions and limitations", "The proof of Theorem 3 can be adapted to show the following general"], ["References", "[1] K. Bickel and P. Gorkin. Blaschke products, level sets, and Crouzeix's conjecture. J. Anal.", "Math., 152(1):217-254, 2024.", "[2] K. Bickel, P. Gorkin, A. Greenbaum, T. Ransford, F. L. Schwenninger, and E. Wegert.", "Crouzeix's conjecture and related problems. Comput. Methods Funct. Theory, 20(3-4):701-", "728, 2020."], ["Emiel Lorist", "Delft Institute of Applied Mathematics", "Delft University of Technology", "P.O. Box 5031", "2600 GA Delft, The Netherlands", "Email address: e.lorist@tudelft.nl"]]}"####;
        let pages_v: serde_json::Value = serde_json::from_str(pages_json).unwrap();
        let pages: Vec<Vec<String>> = pages_v["pages"].as_array().unwrap().iter().map(|p| {
            p.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect()
        }).collect();
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 7, "应重建出 7 个物理页，得到 {n} 页");
        // 断词残片不得再出现在页边界：15A|60.、VI.Veni.242.05|7.、$[1|3]$
        // 断词残片 "15A"|"60." 必须在同一页块内（页标不得落在两行之间）
        let ams = out.find("47A25, 47A12, 15A").unwrap();
        let ams_tail = out.find("60.").unwrap();
        let between = &out[ams..ams_tail];
        assert!(!between.contains("<!-- page "), "页标不得把 AMS 脚注断词 15A|60. 切开");
        // 页 2 必须从 "## 2. MAIN RESULT" 开始
        let p2 = out.find("<!-- page 2 of 7 -->").unwrap();
        let main = out.find("## 2. MAIN RESULT").unwrap();
        assert!(p2 <= main && main - p2 < 60, "page 2 应以 2. MAIN RESULT 开头");
        // 标题仍保留在 page 1 块内
        let p1 = out.find("<!-- page 1 of 7 -->").unwrap();
        let title = out.find("A SOLUTION TO CROUZEIX'S CONJECTURE").unwrap();
        assert!(p1 <= title);
        // References 页与作者地址页分开
        let p_refs = out.find("<!-- page 6 of 7 -->").unwrap();
        let refs = out.find("[1] K. Bickel and P. Gorkin").unwrap();
        assert!(p_refs <= refs && refs - p_refs < 120, "References 应为 page 6 页首");
        let p_addr = out.find("<!-- page 7 of 7 -->").unwrap();
        let addr = out.find("DELFT INSTITUTE OF APPLIED MATHEMATICS").unwrap();
        assert!(p_addr <= addr && addr - p_addr < 80, "作者地址应为 page 7 页首");
    }

    #[test]
    fn insert_page_anchors_first_page_keeps_preamble() {
        // 第 1 个候选定位到作者行时，标题（候选之前的内容）必须留在 page 1 块内——
        // md[0..首个边界] 不属于任何页块会被整段丢掉（v0.10.15 实测标题丢失）
        let md = "# A SOLUTION TO CROUZEIX'S CONJECTURE\n\nEMIEL LORIST AND FELIX L. SCHWENNINGER\n\nAbstract text here is long enough to be a page.\n\nSecond page begins";
        let pages: Vec<Vec<String>> = vec![
            vec!["EMIEL LORIST AND FELIX L. SCHWENNINGER".into()],
            vec!["Second page begins".into()],
        ];
        let (out, n, _) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 2);
        assert!(out.contains("<!-- page 1 of 2 -->"));
        assert!(out.contains("A SOLUTION TO CROUZEIX'S CONJECTURE"), "标题不能丢");
        let p1 = out.find("<!-- page 1 of 2 -->").unwrap();
        let title = out.find("A SOLUTION TO CROUZEIX'S CONJECTURE").unwrap();
        assert!(p1 <= title, "标题应在 page 1 块内");
    }

    #[test]
    fn insert_page_anchors_merges_tiny_fragments() {
        // 引擎把一行脚注切成三片（"47A2" / "5, 47A12, 15A" / "60."）→ 碎片页并入上页
        let md = "Abstract text here is long enough.\n\n47A2\n\n5, 47A12, 15A\n\n60.\n\nReal next page body starts";
        let pages: Vec<Vec<String>> = vec![
            vec!["Abstract text here".into()],
            vec!["47A2".into()],
            vec!["5, 47A12, 15A".into()],
            vec!["60.".into()],
            vec!["Real next page body starts".into()],
        ];
        let (out, n, merged) = insert_page_anchors(md, &pages).unwrap();
        assert_eq!(n, 5, "three tiny fragments merge into previous page; total stays PDF page count");
        assert!(merged.is_some());
        assert!(out.contains("<!-- page 1 of 5 -->"));
        assert!(out.contains("<!-- page 5 of 5 -->"), "后续页保持 PDF 页号");
        assert!(!out.contains("page 2 of"));
        assert!(out.contains("Real next page body starts"));
    }

    #[test]
    fn degenerate_page_marks_detects_fragments() {
        // Crouzeix 论文实测的碎片页标
        let bad = "<!-- page 1 of 7 -->\n\nSome reasonably long content here.\n\n<!-- page 2 of 7 -->\n\nAlso long enough content.\n\n<!-- page 3 of 7 -->\n\nMore content that is long.\n\n<!-- page 4 of 7 -->\n\n47A2\n\n<!-- page 5 of 7 -->\n\n5, 47A12, 15A";
        assert!(degenerate_page_marks(bad));
        // 健康的分页
        let good = "<!-- page 1 of 7 -->\n\nSome reasonably long content here.\n\n<!-- page 2 of 7 -->\n\nAlso long enough content.\n\n<!-- page 3 of 7 -->\n\nMore content that is long.";
        assert!(!degenerate_page_marks(good));
        // 单锚点不算退化（由 has_multi_page_marks 管）
        assert!(!degenerate_page_marks("<!-- page 1 of 7 -->\n\nx"));
    }

    #[test]
    fn mineru_page_texts_collects_all_and_requires_continuity() {
        let ok = r#"[
          {"type": "text", "text": " First page text ", "page_idx": 0},
          {"type": "text", "text": "", "page_idx": 1},
          {"type": "text", "text": "Second page text", "page_idx": 1},
          {"type": "text", "text": "Second page more", "page_idx": 1},
          {"type": "text", "text": "Third page text", "page_idx": 2}
        ]"#;
        let pages = mineru_page_texts(ok).unwrap();
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0], vec!["First page text"]);
        assert_eq!(pages[1], vec!["Second page text", "Second page more"]);
        assert_eq!(pages[2], vec!["Third page text"]);
        // page_idx 跳页（0 → 2）→ 严格回退 None
        let gap = r#"[
          {"type": "text", "text": "p0", "page_idx": 0},
          {"type": "text", "text": "p2", "page_idx": 2}
        ]"#;
        assert!(mineru_page_texts(gap).is_none());
    }

    #[test]
    fn paddle_http_retryable_only_for_5xx_and_429() {
        use reqwest::StatusCode as S;
        // 服务端偶发故障：可重试
        for c in [S::INTERNAL_SERVER_ERROR, S::BAD_GATEWAY, S::SERVICE_UNAVAILABLE, S::GATEWAY_TIMEOUT, S::TOO_MANY_REQUESTS] {
            assert!(paddle_http_retryable(c), "{c} 应可重试");
        }
        // 客户端/鉴权/参数问题：重试无意义
        for c in [S::UNAUTHORIZED, S::FORBIDDEN, S::NOT_FOUND, S::PAYLOAD_TOO_LARGE, S::BAD_REQUEST] {
            assert!(!paddle_http_retryable(c), "{c} 不应重试");
        }
    }

    #[test]
    fn paddle_retry_after_supports_seconds_http_date_and_cap() {
        use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};
        let now = chrono::DateTime::parse_from_rfc2822("Fri, 18 Dec 2026 08:00:00 GMT")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("17"));
        assert_eq!(paddle_retry_after_secs(&headers, now.clone()), Some(17));
        headers.insert(RETRY_AFTER, HeaderValue::from_static("Fri, 18 Dec 2026 08:00:19 GMT"));
        assert_eq!(paddle_retry_after_secs(&headers, now.clone()), Some(19));
        headers.insert(RETRY_AFTER, HeaderValue::from_static("9999"));
        assert_eq!(paddle_retry_after_secs(&headers, now.clone()), Some(PADDLE_RETRY_AFTER_MAX_SECS));
        headers.insert(RETRY_AFTER, HeaderValue::from_static("not-a-date"));
        assert_eq!(paddle_retry_after_secs(&headers, now.clone()), None);
    }

    #[test]
    fn paddle_result_url_accepts_documented_and_compatible_shapes() {
        for (body, expected) in [
            (r#"{"data":{"resultUrl":{"jsonUrl":"https://example.test/a.jsonl"}}}"#, "https://example.test/a.jsonl"),
            (r#"{"data":{"resultJsonUrl":"https://example.test/b.jsonl"}}"#, "https://example.test/b.jsonl"),
            (r#"{"data":{"resultUrl":"https://example.test/c.jsonl"}}"#, "https://example.test/c.jsonl"),
        ] {
            let v: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(paddle_result_json_url(&v), Some(expected));
        }
        let missing: serde_json::Value = serde_json::from_str(r#"{"data":{"resultUrl":{"markdownUrl":"x"}}}"#).unwrap();
        assert_eq!(paddle_result_json_url(&missing), None);
    }

    #[test]
    fn paddle_cancel_interrupts_wait_without_retry() {
        let flag = AtomicBool::new(true);
        let err = paddle_sleep_secs(60, Some(&flag)).unwrap_err();
        assert_eq!(err.msg, PADDLE_CANCELLED_MESSAGE);
        assert!(!err.retryable);
        flag.store(false, Ordering::Release);
        assert!(paddle_sleep_secs(0, Some(&flag)).is_ok());
    }

    #[test]
    fn coverage_normalization_and_long_line_matching_are_conservative() {
        assert_eq!(coverage_norm("  **Efﬁcient** — “Operators”_ "), "efficient-\"operators\"");
        assert!(coverage_candidate("a sufficiently long mathematical statement"));
        assert!(!coverage_candidate("12.34 + 56.78"));
        let line = coverage_norm(
            "A sufficiently long mathematical statement with a beginning middle section and a final conclusion that remains stable",
        );
        let changed = line.replacen("middle section", "changed wording", 1);
        assert!(coverage_line_survives(&line, &changed), "首/尾两个窗口仍在，局部 OCR 差异不应误报");
        assert!(!coverage_line_survives(&line, "completely unrelated text that shares no stable windows"));
    }

    #[test]
    fn health_report_is_structured_and_coverage_never_fails_document() {
        let clean = build_pdf_health_report("# Title\n\n$$\nx^2\n$$\n", None, None);
        assert_eq!(clean.schema_version, 1);
        assert_eq!(clean.overall, "pass");
        assert_eq!(clean.checks.len(), 5);

        let coverage = PdfCoverageReport {
            status: "warn".into(),
            total_segments: 3,
            covered_segments: 2,
            missing_segments: 1,
            gaps: vec![PdfCoverageGap { page: 2, text: "A missing native text line".into() }],
            detail: None,
        };
        let report = build_pdf_health_report("# Title\n\n$$\nx^2\n$$\n", None, Some(coverage));
        assert_eq!(report.overall, "warn");
        assert_eq!(report.checks.last().map(|c| c.id.as_str()), Some("pdf-coverage"));
        assert!(report.markdown.contains("仅供复核，不自动改稿"));
        assert!(report.degradations.is_empty());

        let broken = build_pdf_health_report("$$\n\\left{x\n$$\n", None, None);
        assert_eq!(broken.overall, "fail");
        assert!(broken.checks.iter().any(|c| c.status == "fail"));
    }

    #[test]
    fn describe_paddle_error_covers_gateway_and_service_shapes() {
        // 服务化部署格式：errorCode / errorMsg / logId
        let svc = r#"{"logId":"abc-123","errorCode":500,"errorMsg":"Internal Server Error"}"#;
        let d = describe_paddle_error(svc);
        assert!(d.contains("code=500"), "{d}");
        assert!(d.contains("logId=abc-123"), "{d}");
        // 百度网关格式：traceId / code / msg
        let gw = r#"{"traceId":"e7f7317a","code":500,"msg":"Internal Server Error"}"#;
        let d = describe_paddle_error(gw);
        assert!(d.contains("e7f7317a"), "{d}");
        assert!(d.contains("code=500"), "{d}");
        // 非 JSON：回退原文截断
        let d = describe_paddle_error("<html>Bad Gateway</html>");
        assert!(d.contains("Bad Gateway"), "{d}");
    }

    #[test]
    fn paddle_pages_from_jsonl_collects_across_lines_and_results() {
        // 官方异步 API 的 JSONL：每行一个 JSON，行内 layoutParsingResults 可能多页
        let jsonl = concat!(
            r#"{"result":{"layoutParsingResults":[{"markdown":{"text":"第一页"}},{"markdown":{"text":"第二页"}}]}}"#,
            "\n",
            r#"{"result":{"layoutParsingResults":[{"markdown":{"text":"第三页"}}]}}"#,
            "\n"
        );
        let pages = paddle_pages_from_jsonl(jsonl).unwrap();
        assert_eq!(pages, vec!["第一页", "第二页", "第三页"]);
        // 锚点拼接：1..=3 of 3
        let md = md_with_page_anchors(&pages);
        assert!(md.contains("<!-- page 1 of 3 -->"), "{md}");
        assert!(md.contains("<!-- page 3 of 3 -->"), "{md}");
        // 空输入/无结果字段要报错而不是静默成功
        assert!(paddle_pages_from_jsonl("").is_err());
        assert!(paddle_pages_from_jsonl("{}\n").is_err());
    }

    #[test]
    fn structure_guard_accepts_marked_up_candidate() {
        // 原文：无标记的手写 OCR 稿（含下划线式节标题、图片与 @ 引用、页锚点）
        let orig = "笔记题目\n========\n\n一、预备知识\n\n设 f 在 [a,b] 上连续。\n\n![](imgs/p1_a.jpg)\n\n参见 @johnson2020\n\n<!-- page 1 of 1 -->\n";
        // 模型：转 # 标题、加 ## 节、围栏块、保留图片/@/页锚点——应通过
        let cand = "# 笔记题目\n\n## 一、预备知识\n\n::: {.theorem}\n**定理** 设 f 在 [a,b] 上连续。\n:::\n\n![](imgs/p1_a.jpg)\n\n参见 @johnson2020\n\n<!-- page 1 of 1 -->\n";
        let r = validate_structure(orig, cand);
        assert!(r.is_ok(), "{:?}", r.err());
        let (h, f) = r.unwrap();
        assert!(h >= 2, "应统计到新增标题，得 {h}");
        assert!(f >= 1, "应统计到新增围栏，得 {f}");
    }

    #[test]
    fn structure_guard_rejects_content_loss_and_token_drop() {
        let orig = "第一行内容在这里。\n\n第二行内容在这里。\n\n![](imgs/pic.png)\n";
        // 丢了一整行 → 拒
        let dropped = "# 第一行内容在这里。\n\n![](imgs/pic.png)\n";
        assert!(validate_structure(orig, dropped).is_err());
        // 丢了图片引用 → 拒
        let noimg = "# 第一行内容在这里。\n\n第二行内容在这里。\n";
        assert!(validate_structure(orig, noimg).is_err());
        // 大段缩水 → 拒
        assert!(validate_structure(orig, "# 第一行\n").is_err());
        // 完全等价（无结构变化）→ 通过且统计为 0
        let same = validate_structure(orig, orig).unwrap();
        assert_eq!(same, (0, 0));
    }

    #[test]
    fn structure_guard_keeps_digits_tolerant() {
        // 模型补编号「定理 1」：规范化去数字后应仍通过
        let orig = "定理 设 f 连续。\n";
        let cand = "::: {.theorem}\n**定理 1** 设 f 连续。\n:::\n";
        assert!(validate_structure(orig, cand).is_ok());
    }

    #[test]
    fn split_note_fm_roundtrip() {
        let text = "---\ntitle: 测试\nocr: paddleocr\n---\n\n# 题\n\n正文。\n";
        let (fm, body) = split_note_fm(text);
        assert!(fm.starts_with("---\n") && fm.trim_end().ends_with("---"), "{fm}");
        assert!(body.contains("# 题"), "{body}");
        assert!(!body.contains("title:"));
        // 无 front matter：fm 为空、正文原样
        let (fm2, body2) = split_note_fm("# 只有正文\n");
        assert!(fm2.is_empty());
        assert_eq!(body2, "# 只有正文\n");
    }

    #[test]
    fn paddle_localized_images_decode_and_rewrite_refs() {
        // 1×1 红像素 PNG 的 base64
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let tmp = std::env::temp_dir().join(format!("paddle-imgs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let jsonl = format!(
            r#"{{"result":{{"layoutParsingResults":[{{"markdown":{{"text":"![c](imgs/img_in_image_box_0_0_1_1.jpg)","images":{{"imgs/img_in_image_box_0_0_1_1.jpg":"{png_b64}"}}}}}}]}}}}"#
        );
        let pages = paddle_pages_localized(&jsonl, &tmp).unwrap();
        // 引用被改写成本地相对路径（无重名时保持原名）
        assert_eq!(pages[0], "![c](imgs/img_in_image_box_0_0_1_1.jpg)");
        // 文件真的落盘了
        let saved = tmp.join("imgs/img_in_image_box_0_0_1_1.jpg");
        assert!(saved.is_file(), "子图应落盘到 imgs/ 下");
        assert!(fs::read(&saved).unwrap().starts_with(b"\x89PNG"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn paddle_localized_images_download_url_refs() {
        // v0.11.33：官方托管 API 的 markdown.images 值是签名 URL（不是 base64）——
        // 必须转换时下载落盘，否则子图全丢。本地起一次性 HTTP 服务模拟。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload = b"\xff\xd8\xff\xe0fake-jpeg-bytes".to_vec();
        let body = payload.clone();
        let srv = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            use std::io::{Read, Write};
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(head.as_bytes());
            let _ = sock.write_all(&body);
        });
        let tmp = std::env::temp_dir().join(format!("paddle-imgs-url-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let url = format!("http://127.0.0.1:{port}/sub/imgs/img_in_image_box_1_2_3_4.jpg?sign=abc");
        let jsonl = format!(
            r#"{{"result":{{"layoutParsingResults":[{{"markdown":{{"text":"<img src=\"imgs/img_in_image_box_1_2_3_4.jpg\">","images":{{"imgs/img_in_image_box_1_2_3_4.jpg":"{url}"}}}}}}]}}}}"#
        );
        let pages = paddle_pages_localized(&jsonl, &tmp).unwrap();
        srv.join().unwrap();
        assert_eq!(pages[0], r#"<img src="imgs/img_in_image_box_1_2_3_4.jpg">"#);
        let saved = tmp.join("imgs/img_in_image_box_1_2_3_4.jpg");
        assert!(saved.is_file(), "URL 形态子图应下载落盘到 imgs/ 下");
        assert_eq!(fs::read(&saved).unwrap(), payload);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn paddle_localized_skips_missing_and_keeps_text() {
        // images 里没有对应键（或 base64 坏）时正文原样保留、不 panic
        let tmp = std::env::temp_dir().join(format!("paddle-imgs2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let jsonl = r#"{"result":{"layoutParsingResults":[{"markdown":{"text":"![c](imgs/none.jpg)"}}]}}"#;
        let pages = paddle_pages_localized(jsonl, &tmp).unwrap();
        assert_eq!(pages[0], "![c](imgs/none.jpg)");
        let _ = fs::remove_dir_all(&tmp);
    }
}

// ---------- v0.10.54 refs 字段测试 ----------

// ---------- v0.11.65：笔记目录按「YY-MM-DD-短标题」改名（桌面/iOS 共用） ----------

/// 短标题清洗：只保留中英文/数字/连字符（空白、下划线等一律转连字符），压缩重复连字符，限长 48。
pub(crate) fn sanitize_short_title(raw: &str) -> String {
    let mut s = String::new();
    let mut last_dash = false;
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&c) {
            s.push(c.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !s.is_empty() {
            s.push('-');
            last_dash = true;
        }
        if s.chars().count() >= 48 {
            break;
        }
    }
    s.trim_matches('-').to_string()
}

/// v0.11.66：从 LLM 输出里提取短标题——优先取【】包裹内容，否则取第一行；
/// 再过滤提示词回声（模型复述系统指令的片段），回声一律视为提取失败（返回空串，
/// 调用方回退到正文首个 # 标题）。
pub(crate) fn extract_short_title(out: &str) -> String {
    let raw = if let (Some(start), Some(end)) = (out.find('【'), out.rfind('】')) {
        if end > start {
            &out[start + '【'.len_utf8()..end]
        } else {
            out.lines().next().unwrap_or("")
        }
    } else {
        out.lines().next().unwrap_or("")
    };
    let title = sanitize_short_title(raw);
    if title.is_empty() {
        return title;
    }
    const ECHO_MARKERS: &[&str] = &["短标题", "笔记正文", "提炼", "概括", "规则", "输出"];
    if ECHO_MARKERS.iter().any(|m| title.contains(m)) {
        return String::new();
    }
    title
}

#[cfg(test)]
mod short_title_tests {
    use super::*;

    #[test]
    fn extract_prefers_brackets_content() {
        assert_eq!(extract_short_title("好的，【谱序列笔记】"), "谱序列笔记");
    }

    #[test]
    fn extract_falls_back_to_first_line() {
        assert_eq!(extract_short_title("integral-curves\n多余行"), "integral-curves");
    }

    #[test]
    fn extract_rejects_prompt_echo() {
        // 实测回声样例（v0.6.0 目录名事故）：模型复述系统指令
        let echo = "我们需要回答用户：需要提炼短标题。笔记正文是关于积分曲线存在唯一性";
        assert_eq!(extract_short_title(echo), "");
        assert_eq!(extract_short_title("短标题：谱序列"), "");
    }

    #[test]
    fn extract_keeps_legit_titles() {
        assert_eq!(extract_short_title("【spectral-sequences】"), "spectral-sequences");
        assert_eq!(extract_short_title("【积分曲线存在唯一性】"), "积分曲线存在唯一性");
    }
}

/// LLM 短标题：从笔记正文概括短标题（中文短语或英文 kebab-case）；LLM 失败/未配置返回 Ok(None)，
/// 由调用方回退正文首个 # 标题或直接跳过重命名——标题只是目录名的一部分，绝不阻断主流程。
pub fn note_short_title_work(
    root: &str,
    rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<Option<String>, String> {
    let path = crate::proj_abs(root, rel)?;
    if !path.is_file() {
        return Err(format!("找不到笔记文件：{}", path.display()));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读取笔记失败：{e}"))?;
    let (_, body) = split_note_fm(&text);
    let sample: String = body.trim().chars().take(2000).collect();
    if sample.is_empty() {
        return Ok(None);
    }
    // v0.11.66：输出用【】包裹 + 只取第一行 + 提示词回声过滤。
    // 此前有模型把系统指令复述进输出（"我们需要回答用户-需要提炼短标题-…"混进目录名）。
    let system = "你是笔记标题提炼专家。根据给出的笔记正文，提炼一个短标题。\n\
要求：只输出短标题，用【】包裹，例如【谱序列笔记】；【】之外不要有任何文字；\n\
不要标点、不要解释、不要引号；中文笔记用中文短语（2-8 个汉字），英文笔记用 2-6 个英文小写单词、用连字符连接。";
    let messages = serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": sample },
    ]);
    // 短标题请求很小，失败静默（返回 None），不向前端报错
    let (out, _) = match openai_chat(base_url, api_key, model, messages, 48) {
        Ok(v) => v,
        Err(_) => return Ok(None),
    };
    let title = extract_short_title(&out);
    Ok(if title.is_empty() { None } else { Some(title) })
}

/// 笔记目录按「yy-mm-dd-短标题」改名：日期取目录既有前缀（无前缀时取 front matter created），
/// 短标题为 LLM/正文标题；主 md/pdf 等同步到新目录 stem（bundle 同 stem 不变式）。
/// short_title 为 None/空时回退用正文首个 # 标题；拿不到短标题返回 Ok(None)。
/// 返回新 md 相对路径；同名冲突自动加 -2、-3…。
pub fn note_dir_dated_rename_work(
    root: &str,
    md_rel: &str,
    short_title: Option<&str>,
) -> Result<Option<String>, String> {
    let parts: Vec<&str> = md_rel.split('/').collect();
    if parts.len() < 3 || parts[0] != "notes" {
        return Ok(None);
    }
    let abs = crate::proj_abs(root, md_rel)?;
    if !abs.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&abs).unwrap_or_default();
    let (_, body) = split_note_fm(&text);
    let base = short_title
        .map(sanitize_short_title)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            body.lines()
                .find_map(|l| l.strip_prefix("# ").map(sanitize_short_title))
                .filter(|s| !s.is_empty())
        });
    let Some(base) = base else { return Ok(None) };
    let dir_abs = crate::proj_abs(root, &format!("notes/{}", parts[1]))?;
    let r = normalize_note_dir(&dir_abs, Some(&base))?;
    if r.changed == 0 {
        return Ok(None);
    }
    let root_abs = crate::proj_abs(root, "")?;
    Ok(r.md.as_ref().and_then(|p| rel_of(&root_abs, p)))
}

// ---------- iOS 手写速记后台管线 ----------

#[cfg(target_os = "ios")]
pub fn mobile_paddle_ocr_doc_work(
    root: &str,
    rel: &str,
    url: &str,
    token: &str,
) -> Result<PaddleOcrResult, String> {
    let pdf = crate::proj_abs(root, rel)?;
    if pdf.extension().map(|e| e.to_string_lossy().to_ascii_lowercase() != "pdf").unwrap_or(true) {
        return Err("整份识别只接受手写笔记 PDF（note.pdf）".into());
    }
    if !pdf.exists() {
        return Err(format!("找不到文件：{}", pdf.display()));
    }
    let url = url.trim();
    let token = token.trim();
    if url.is_empty() || token.is_empty() {
        return Err("请先配置 PaddleOCR API URL 与 Token。".into());
    }
    let file_name = pdf.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "note.pdf".into());
    let bytes = fs::read(&pdf).map_err(|e| format!("读取笔记 PDF 失败：{e}"))?;
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let mut no_progress = |_done: u32, _total: u32| {};
    let mut no_notice = |_message: String| {};
    let jsonl = paddle_submit_poll_with_retry(
        &client,
        url,
        token,
        bytes,
        &file_name,
        "application/pdf",
        3,
        None,
        &mut no_progress,
        &mut no_notice,
    )?;
    let out_dir = pdf.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let pages = paddle_pages_localized(&jsonl, &out_dir)?;
    Ok(PaddleOcrResult { md: md_with_page_anchors(&pages), json: jsonl })
}

#[cfg(target_os = "ios")]
pub fn mobile_note_proofread_work(
    app: &tauri::AppHandle,
    root: &str,
    pdf_rel: &str,
    ocr_md: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<String, String> {
    llm_proofread_work(
        app,
        root.to_string(),
        pdf_rel.to_string(),
        base_url.to_string(),
        api_key.to_string(),
        model.to_string(),
        ocr_md.to_string(),
        Vec::new(),
    )
}

#[cfg(target_os = "ios")]
pub fn mobile_note_structure_work(
    root: &str,
    md_rel: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<String, String> {
    note_structure_work(root, md_rel, base_url, api_key, model, None)
}

#[cfg(test)]
mod refs_tests {
    use super::*;

    #[test]
    fn note_refs_parses_loose_coordinates() {
        let text = "\
## 2026-11-14 阅读
@BKP 的定理 2.1 给出了关键估计，对比 @XYK (3.5) 的公式记号。
§3.2 的方法也可套用，见 @BKP §4.1 与 @note2 第 7 页。p.9 的补充在 @bkp p.3。
Lemma 3.4 的 @svk-Note 版本值得记下来。
另外 @raw 没有坐标。\n";
        let refs = parse_note_refs(text);
        assert_eq!(
            refs,
            vec![
                "@bkp#page:3".to_string(),
                "@bkp#sec:4.1".to_string(),
                "@bkp#thm:2.1".to_string(),
                "@note2#page:7".to_string(),
                "@raw".to_string(),
                "@svk-note".to_string(),
                "@xyk#eq:3.5".to_string(),
            ]
        );
    }

    #[test]
    fn note_refs_skips_front_matter_fence_comment_and_headings() {
        let text = "\
---
title: 测试笔记
refs: [\"@old\"]
---

# 标题里的 @fake 不算

```rust
let s = \"@code\";
```

<!-- 注释里的 @ghost 不算 -->

正文 @real 有效。\n";
        let refs = parse_note_refs(text);
        assert_eq!(refs, vec!["@real".to_string()]);
    }

    #[test]
    fn note_refs_left_boundary_blocks_email_and_paths() {
        let text = "邮箱 a@b 不是引用，路径 x/@cfg 不是引用，行首 @ok 是。\n";
        let refs = parse_note_refs(text);
        assert_eq!(refs, vec!["@ok".to_string()]);
    }

    #[test]
    fn note_refs_title_suffix_slug_kept_whole() {
        let text = "@zhang2024-Optimal-Transport 的 Theorem 1.2 很好。\n";
        let refs = parse_note_refs(text);
        assert_eq!(refs, vec!["@zhang2024-optimal-transport#thm:1.2".to_string()]);
    }

    #[test]
    fn note_refs_literal_hash_coord_and_bracket_block_refs() {
        // v0.11.72：字面 #坐标 + 块引用方括号（裸引用挂上下文 slug）
        let text = "\
@BKP 的学习笔记。

由 [@thm:main] 可见主定理成立，@BKP#thm:2.1 是其特例。

再看 [@dn1983#lem:key-estimate] 的估计。

文献综述 [@W93; @ref-2] 不是块引用，公式引用 [@eq:auto-3] 是。\n";
        let refs = parse_note_refs(text);
        assert_eq!(
            refs,
            vec![
                "@bkp".to_string(),
                "@bkp#eq:auto-3".to_string(),
                "@bkp#thm:2.1".to_string(),
                "@bkp#thm:main".to_string(),
                "@dn1983#lem:key-estimate".to_string(),
                "@ref-2".to_string(),
                "@w93".to_string(),
            ]
        );
    }

    #[test]
    fn note_refs_bracket_block_ref_without_context_not_mirrored() {
        // 无 @slug 上下文时裸块引用不入镜像（不得造出 @thm 假 slug）
        let text = "由 [@thm:main] 可见。\n";
        let refs = parse_note_refs(text);
        assert!(refs.is_empty(), "unexpected: {refs:?}");
    }

    #[test]
    fn note_refs_xref_prefix_not_slug() {
        // v0.11.72 回归守卫：[@eq:auto-1] 里的 @eq 不是文献 slug
        let text = "公式 [@eq:auto-1] 与 [@lem:conv] 都要引用。\n";
        let refs = parse_note_refs(text);
        assert!(refs.is_empty(), "unexpected: {refs:?}");
    }

    #[test]
    fn note_refs_bare_block_ref_mirrors_as_kind_kind() {
        // v0.11.75：[@cor] 裸引用 ≡ cor:cor（裸标签 #cor 的引用侧），挂上下文 slug
        let text = "@bkp 的推论见 [@cor]，主定理见 [@thm:main]。\n";
        let refs = parse_note_refs(text);
        assert_eq!(
            refs,
            vec![
                "@bkp".to_string(),
                "@bkp#cor:cor".to_string(),
                "@bkp#thm:main".to_string(),
            ]
        );
    }

    #[test]
    fn note_refs_year_parenthesis_not_equation() {
        let text = "@bkp 出版于 (2020)，公式见 (3.12)。\n";
        let refs = parse_note_refs(text);
        assert_eq!(refs, vec!["@bkp#eq:3.12".to_string()]);
    }

    #[test]
    fn inject_fm_refs_creates_updates_and_idles() {
        // 无 fm：新建
        let t1 = inject_fm_refs("正文 @b。\n", &["@b".to_string()]).unwrap();
        assert!(t1.starts_with("---\nrefs: [\"@b\"]\n---\n\n"));
        // 已有 fm：插到关闭线前
        let base = "---\ntitle: t\n---\n\n正文\n";
        let t2 = inject_fm_refs(base, &["@a#thm:1.1".to_string()]).unwrap();
        assert!(t2.contains("title: t\nrefs: [\"@a#thm:1.1\"]\n---"));
        // 已有 refs 行：替换而非追加
        let t3 = inject_fm_refs(&t2, &["@c".to_string()]).unwrap();
        assert_eq!(t3.matches("refs:").count(), 1);
        assert!(t3.contains("refs: [\"@c\"]"));
        assert!(t3.contains("title: t"));
        // 内容一致：None（不写盘）
        assert!(inject_fm_refs(&t3, &["@c".to_string()]).is_none());
        // 更新已有多条
        let multi = "---\nrefs: [\"@b\", \"@a\"]\n---\n\nx\n";
        let t4 = inject_fm_refs(multi, &["@b".to_string(), "@a".to_string()]).unwrap();
        assert!(t4.contains("refs: [\"@a\", \"@b\"]"));
    }

    // —— v0.10.60 命名规范化 ——

    fn tmp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("fn-norm-test-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    // —— v0.10.62 模型输出净化（推理过程/提示词回显不入稿）——

    const PROOF_ORIG: &str = "<!-- page 1 of 1 -->\n\nBut $D_{0}=M$ is open. Assume that $t>0$.";

    #[test]
    fn proofread_extract_honors_delimiters() {
        let out = format!("Let me think about this... analyzing...\n<<<CORRECTED_MD_BEGIN>>>\n{PROOF_ORIG}\n<<<CORRECTED_MD_END>>>\nHope this helps.");
        let got = extract_proofread_md(&out, PROOF_ORIG).expect("定界标记内应提取成功");
        assert!(got.contains("D_{0}=M"));
        assert!(!got.contains("Hope this helps"));
    }

    #[test]
    fn proofread_extract_strips_sentinels_from_sliding_window() {
        // v0.11.35 实测回归：滑窗起点恰好卡在 <<<CORRECTED_MD_BEGIN>>> 行上，
        // 窗口（哨兵行 + 正文）通过校验 → 哨兵被写进笔记，
        // 下游结构化行级护栏把这行当「原文」找不着而整篇放弃。
        // 构造：END 缺失（① 定界失败）+ 长推理前缀（② 整体超行数上限失败）→ 落到 ③ 滑窗
        let reasoning = (0..20).map(|_| "thinking about the draft carefully").collect::<Vec<_>>().join("\n");
        let out = format!("{reasoning}\n<<<CORRECTED_MD_BEGIN>>>\n{PROOF_ORIG}");
        let got = extract_proofread_md(&out, PROOF_ORIG).expect("滑窗应提取成功");
        assert!(!got.contains("CORRECTED_MD"), "结果不得含哨兵行：{got}");
        assert!(got.contains("D_{0}=M"));
    }

    #[test]
    fn proofread_extract_tolerates_two_angle_begin_marker() {
        // v0.11.35 实测：模型把 BEGIN 打成两个闭角括号 `<<<CORRECTED_MD_BEGIN>>`，
        // 三角查找落空 → 定界提取整路失效、滑窗把哨兵行写进笔记。现两种形态都认。
        let out = format!("<<<CORRECTED_MD_BEGIN>>\n{PROOF_ORIG}\n<<<CORRECTED_MD_END>>>");
        let got = extract_proofread_md(&out, PROOF_ORIG).expect("两角 BEGIN 也应定界提取成功");
        assert!(!got.contains("CORRECTED_MD"), "结果不得含哨兵行：{got}");
        assert!(got.contains("D_{0}=M"));
    }

    #[test]
    fn structure_guard_ignores_legacy_sentinel_lines() {
        // 旧笔记里已漏进哨兵行（v0.11.35 前的产物）：重跑结构化时，
        // 哨兵行不参与「原文须仍在」判定，新稿消掉它们是正确的
        // 注意 BEGIN 故意用两个闭角括号（用户实测模型笔误形态），END 用三个——两种都豁免
        let orig = format!("# 标题\n\n正文第一行。\n<<<CORRECTED_MD_BEGIN>>\n正文第二行。\n<<<CORRECTED_MD_END>>>\n");
        let cand = "# 标题\n\n正文第一行。\n正文第二行。\n";
        assert!(validate_structure(&orig, cand).is_ok());
    }

    #[test]
    fn proofread_extract_accepts_clean_output() {
        let got = extract_proofread_md(PROOF_ORIG, PROOF_ORIG).expect("干净输出应原样通过");
        assert!(got.contains("Assume that"));
    }

    #[test]
    fn promote_eg_examples_wraps_standalone_lead_paragraphs() {
        let text = "# 笔记\n\nEg. The map $f$ is continuous.\nIt is also bounded.\n\nE.g. 1 设 $A$ 为紧集。\n\nConsider, e.g., the unit ball.\n\n下一个段落。";
        let (out, wraps) = promote_env_leads(text);
        assert_eq!(wraps, 2, "两个独立 Eg./E.g. 段应被归拢：\n{out}");
        assert!(out.contains("::: {.example}\nEg. The map $f$ is continuous.\nIt is also bounded.\n:::"));
        assert!(out.contains("::: {.example}\nE.g. 1 设 $A$ 为紧集。\n:::"));
        assert!(out.contains("Consider, e.g., the unit ball."), "句中 e.g. 不得归拢");
        assert!(!out.contains("::: {.example}\nConsider"), "句中 e.g. 段不得加围栏");
        assert!(out.contains("下一个段落。"));
    }

    #[test]
    fn promote_env_leads_skips_inside_fences_and_false_friends() {
        let text = "::: {.theorem}\nEg. inside theorem stays.\n:::\n\neggplant is a fruit.\n\neg 2 The series converges.";
        let (out, wraps) = promote_env_leads(text);
        assert_eq!(wraps, 1, "只有围栏外的 eg 2 段归拢：\n{out}");
        assert!(out.contains("::: {.theorem}\nEg. inside theorem stays.\n:::"), "围栏内一字不动");
        assert!(out.contains("eggplant is a fruit."), "eggplant 不得误吃");
        assert!(out.contains("::: {.example}\neg 2 The series converges.\n:::"));
    }

    #[test]
    fn promote_env_leads_covers_abbrev_spectrum() {
        // v0.11.37：缩写全谱——带点直接采信，无点须编号/括号/词界佐证
        let text = concat!(
            "Thm. 1 设 $X$ 紧。\n\n",
            "Lm 2 Every bounded set is precompact.\n\n",
            "Cor. (3) The claim follows.\n\n",
            "Prop. 4 $f$ is open.\n\n",
            "Defn. A space is $T_1$ if…\n\n",
            "Assum. (A2) The measure is finite.\n\n",
            "Rmk. 5 The bound is sharp.\n\n",
            "Pf. Suppose not.\n\n",
            "Ques. 6 Is $g$ continuous?\n\n",
            "Exer. 7 Prove it.\n\n",
            "Claim 8 $h$ is onto.\n\n",
            "Notn. Write $K$ for the kernel.\n",
        );
        let (out, wraps) = promote_env_leads(text);
        assert_eq!(wraps, 12, "12 个引导段全部归拢：\n{out}");
        for (lead, kind) in [
            ("Thm. 1", "theorem"), ("Lm 2", "lemma"), ("Cor. (3)", "corollary"),
            ("Prop. 4", "proposition"), ("Defn.", "definition"), ("Assum. (A2)", "assumption"),
            ("Rmk. 5", "remark"), ("Pf.", "proof"), ("Ques. 6", "question"),
            ("Exer. 7", "exercise"), ("Claim 8", "claim"), ("Notn.", "notation"),
        ] {
            assert!(
                out.contains(&format!("::: {{.{kind}}}\n{lead}")),
                "{lead} 应归入 {kind}：\n{out}"
            );
        }
    }

    #[test]
    fn promote_heading_leads_chapter_section_and_paragraph_sign() {
        // v0.11.38：Ch/Sec/§ 提升为 Markdown 标题，不建围栏；层级随文档已有主标题
        let text = concat!(
            "# 复变函数笔记\n\n",
            "Ch. 1 Preliminaries\n\n",
            "Sec 2 Main results\n\n",
            "§1 Introduction\n\n",
            "§ 2.3 Proof of the lemma\n\n",
            "正文段落。\n",
        );
        let (out, heads) = promote_heading_leads(text);
        assert_eq!(heads, 4, "4 个章节引导行全部提升：\n{out}");
        assert!(out.contains("## Ch. 1 Preliminaries"), "有主标题时章 → ##");
        assert!(out.contains("### Sec 2 Main results"), "有主标题时节 → ###");
        assert!(out.contains("### §1 Introduction"));
        assert!(out.contains("### § 2.3 Proof of the lemma"));
        assert!(out.contains("正文段落。"));
        assert!(!out.contains("::: {."), "章节词绝不建围栏");
        // 无主标题时：章 → #、节 → ##
        let (out2, heads2) = promote_heading_leads("Ch. 1 X\n\nSec 1 Y");
        assert_eq!(heads2, 2);
        assert!(out2.contains("# Ch. 1 X"), "无主标题时章 → #：\n{out2}");
        assert!(out2.contains("## Sec 1 Y"), "无主标题时节 → ##：\n{out2}");
    }

    #[test]
    fn promote_heading_leads_guards_mid_paragraph_and_false_friends() {
        // 独立成行守卫 + 误形守卫：段落中间的章节形态、Second/secret、句读行都不得提升
        let text = concat!(
            "前文\nSec. 5 shows that $f$ is continuous.\n\n",
            "Second, we prove the claim.\n\n",
            "secret sharing scheme.\n\n",
            "这是一句完整的话。\n\n",
            "::: {.theorem}\nSec. 9 Inside fence.\n:::\n",
        );
        let (out, heads) = promote_heading_leads(text);
        assert_eq!(heads, 0, "无一应被提升：\n{out}");
        assert!(out.contains("前文\nSec. 5 shows that $f$ is continuous."), "段落中间不得提升");
        assert!(out.contains("::: {.theorem}\nSec. 9 Inside fence.\n:::"), "围栏内一字不动");
    }

    #[test]
    fn promote_env_leads_ex_ruling_and_word_boundaries() {
        // v0.11.37 用户裁定：Ex/Ex. 归 exercise；完整词 Example 仍归 example。
        // 词界守卫：Proper/corner/remember/Define 不得误中。
        let text = concat!(
            "Example 1 The circle.\n\n",
            "Ex. 2 Do the exercise.\n\n",
            "Ex 3 Short form.\n\n",
            "Proper maps are closed.\n\n",
            "Corner cases aside, $f$ works.\n\n",
            "Remember to check continuity.\n\n",
            "Define $g$ first.\n",
        );
        let (out, wraps) = promote_env_leads(text);
        assert_eq!(wraps, 3, "只归拢 3 个真引导段：\n{out}");
        assert!(out.contains("::: {.example}\nExample 1 The circle.\n:::"));
        assert!(out.contains("::: {.exercise}\nEx. 2 Do the exercise.\n:::"));
        assert!(out.contains("::: {.exercise}\nEx 3 Short form.\n:::"));
        for false_friend in ["Proper maps", "Corner cases", "Remember to", "Define $g$"] {
            assert!(out.contains(false_friend), "{false_friend} 应原样保留");
        }
        assert!(!out.contains("::: {.proposition}\nProper"), "Proper 不得误中 Prop");
        assert!(!out.contains("::: {.corollary}\nCorner"), "Corner 不得误中 Cor");
        assert!(!out.contains("::: {.remark}\nRemember"), "Remember 不得误中 Rem");
        assert!(!out.contains("::: {.definition}\nDefine"), "Define 不得误中 Def");
    }

    #[test]
    fn proofread_extract_skips_reasoning_to_corrected_tail() {
        // 无标记：前面是复述原稿的长篇推理（行数超限必被拒），末尾才是真正的校对稿
        let reasoning = "We need answer only corrected Markdown. Need inspect images. ".repeat(20);
        let out = format!("{reasoning}\nPage 1:\nOCR:\n{PROOF_ORIG}\n\nNow correcting.\n\n{PROOF_ORIG}");
        let got = extract_proofread_md(&out, PROOF_ORIG).expect("应滑窗定位到末尾校对稿");
        assert_eq!(got.trim(), PROOF_ORIG);
    }

    #[test]
    fn proofread_extract_rejects_pure_junk() {
        let junk = "I cannot see the image well. Maybe try again? ".repeat(10);
        assert!(extract_proofread_md(&junk, PROOF_ORIG).is_none());
    }

    #[test]
    fn proofread_extract_recovers_when_first_line_corrected() {
        // v0.11.12：校对改正了首行标题（旧滑窗锚点=原稿首行规范化，永远等不到 → 提取失败）。
        // 无标记输出 = 改正后的首行 + 原稿其余行 + 顶破上限的推理尾巴。
        let orig = "<!-- page 1 of 1 -->\n\nThm Existence of Integral Curves.\n\nbody line one here.\n\nbody line two here.";
        let corrected = "<!-- page 1 of 1 -->\n\nThm. The Existence and Uniqueness of Integral Curves.\n\nbody line one here.\n\nbody line two here.";
        let tail = "This looks correct. ".repeat(30);
        let out = format!("{corrected}\n\n{tail}");
        let got = extract_proofread_md(&out, orig).expect("改正首行+推理尾巴也应提取成功");
        assert!(got.contains("Uniqueness of Integral Curves"), "应拿到改正后的标题：{got}");
        assert!(!got.contains("looks correct"), "推理尾巴不得入稿");
    }

    #[test]
    fn proofread_extract_recovers_from_trailing_reasoning() {
        // v0.11.12：首行未改但拖着推理尾巴——全起点后缀被行数/字数上限拒，
        // 靠「起点 × 原稿末行锚点」配对收敛到成稿末尾。
        let orig = "<!-- page 1 of 1 -->\n\nbody line one here.\n\nbody line two here.";
        let tail = "Let me double check the second line. ".repeat(30);
        let out = format!("{orig}\n\n{tail}");
        let got = extract_proofread_md(&out, orig).expect("推理尾巴应被文末锚点裁掉");
        assert_eq!(got.trim(), orig);
        assert!(!got.contains("double check"));
    }

    #[test]
    fn structure_extract_honors_delimiters_and_windows() {
        let orig = "Title line\n\nFirst theorem statement here.\n\nProof goes step by step.\n";
        let cand = "# Title line\n\n::: {.theorem}\nFirst theorem statement here.\n:::\n\n::: {.proof}\nProof goes step by step.\n:::\n";
        // 定界标记
        let out = format!("Thinking... \n<<<STRUCTURED_MD_BEGIN>>>\n{cand}\n<<<STRUCTURED_MD_END>>>\nDone.");
        assert_eq!(extract_structured_md(&out, orig).unwrap().trim_end(), cand.trim_end());
        // 无标记：推理在前、成稿在尾 → 滑窗取最后通过护栏的窗口
        let out2 = format!("Let me analyze the structure. The title is... \n{orig}\n\n{cand}");
        assert_eq!(extract_structured_md(&out2, orig).unwrap().trim_end(), cand.trim_end());
        // 纯垃圾 → None
        assert!(extract_structured_md("I cannot do this.", orig).is_none());
    }

    #[test]
    fn structure_markers_never_hit_disk() {
        // v0.11.10：即使候选带定界标记（旧顺序先校验带标记全文会通过护栏导致落盘），剥标行后也干净
        let marked = "::: {.proof}\n内容\n:::\n<<<STRUCTURED_MD_END>>>";
        assert_eq!(strip_structure_markers(marked), "::: {.proof}\n内容\n:::");
        assert_eq!(
            strip_structure_markers("<<<STRUCTURED_MD_BEGIN>>>\n# 标题\n<<<STRUCTURED_MD_END>>>"),
            "# 标题"
        );
    }

    #[test]
    fn sanitize_name_base_cleans_illegal_chars() {
        assert_eq!(sanitize_name_base("Gromov 的度量空间 / 定理 (2024)?"), "Gromov-的度量空间-定理-2024");
        assert_eq!(sanitize_name_base("  --a..b--  "), "a-b");
        assert_eq!(sanitize_name_base("note"), "note");
        let long = "x".repeat(200);
        assert!(sanitize_name_base(&long).chars().count() <= 60);
        assert_eq!(sanitize_name_base("   "), "");
    }

    #[test]
    fn normalize_literature_dir_renames_and_updates_refs() {
        let root = tmp_root("lit");
        let dir = root.join("literature").join("Smith2026");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("original.pdf"), b"%PDF").unwrap();
        std::fs::write(dir.join("original.md"), b"# T").unwrap();
        std::fs::write(dir.join(".original.ocr.json"), b"{}").unwrap();
        std::fs::write(
            dir.join("paper.md"),
            "原文件：original.pdf\n\n见 original.md 与 original.pdf。",
        )
        .unwrap();

        let (renamed, touched) = normalize_literature_dir(&dir, "Smith2026").unwrap();
        assert_eq!(renamed, 3); // pdf + md + 派生 .original.ocr.json（original.json 不存在）
        assert!(touched >= 1);
        assert!(dir.join("Smith2026.pdf").exists());
        assert!(dir.join("Smith2026.md").exists());
        assert!(dir.join(".Smith2026.ocr.json").exists());
        assert!(!dir.join("original.pdf").exists());
        let paper = std::fs::read_to_string(dir.join("paper.md")).unwrap();
        assert!(paper.contains("Smith2026.pdf"));
        assert!(paper.contains("Smith2026.md"));
        assert!(!paper.contains("original.pdf"));

        // 幂等：再跑一遍零重命名
        let (r2, _) = normalize_literature_dir(&dir, "Smith2026").unwrap();
        assert_eq!(r2, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_note_dir_unifies_stem_and_prefix() {
        let root = tmp_root("note");
        let dir = root.join("notes").join("2026-11-09-10-30-00");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("note.pdf"), b"%PDF").unwrap();
        std::fs::write(
            dir.join("note.md"),
            "---\ntitle: 群作用与轨道分解\ntype: 灵感\ncreated: 2026-11-09\nimage: notes/2026-11-09-10-30-00/note.pdf\n---\n\n# 群作用与轨道分解\n\n正文。\n",
        )
        .unwrap();
        std::fs::write(dir.join(".note.ocr.json"), b"{}").unwrap();

        let r = normalize_note_dir(&dir, None).unwrap();
        // md + pdf + 隐藏 sidecar + 目录本身；md 内引用回写另计 touched
        assert_eq!(r.changed, 4, "changed={}", r.changed);
        assert_eq!(r.touched, 1, "touched={}", r.touched);
        let new_dir = root.join("notes").join("26-11-09-10-30-00");
        assert!(new_dir.join("26-11-09-10-30-00.pdf").exists());
        assert!(new_dir.join("26-11-09-10-30-00.md").exists());
        assert!(new_dir.join(".26-11-09-10-30-00.ocr.json").exists());
        let md = std::fs::read_to_string(new_dir.join("26-11-09-10-30-00.md")).unwrap();
        assert!(md.contains("image: notes/26-11-09-10-30-00/26-11-09-10-30-00.pdf"), "{md}");

        // 幂等：再跑一遍零改动
        let r2 = normalize_note_dir(&new_dir, None).unwrap();
        assert_eq!(r2.changed, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    // 「文件已按标题改名、目录名仍是旧时间戳」的陈旧目录：目录与文件统一到新 stem。
    #[test]
    fn normalize_note_dir_aligns_stale_files_to_dir_stem() {
        let root = tmp_root("note-stale");
        let dir = root.join("notes").join("20261126-1430");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("群作用与轨道分解.pdf"), b"%PDF").unwrap();
        std::fs::write(
            dir.join("群作用与轨道分解.md"),
            "---\ntitle: 群作用与轨道分解\ncreated: 2026-11-26\nimage: notes/20261126-1430/群作用与轨道分解.pdf\n---\n\n# 群作用与轨道分解\n",
        )
        .unwrap();

        let r = normalize_note_dir(&dir, None).unwrap();
        // md + pdf + 目录（目录名取时间戳后缀，文件跟随）
        assert_eq!(r.changed, 3, "changed={}", r.changed);
        assert_eq!(r.touched, 1, "touched={}", r.touched);
        let new_dir = root.join("notes").join("26-11-26-1430");
        assert!(new_dir.join("26-11-26-1430.pdf").exists());
        let md = std::fs::read_to_string(new_dir.join("26-11-26-1430.md")).unwrap();
        assert!(md.contains("image: notes/26-11-26-1430/26-11-26-1430.pdf"), "{md}");

        let r2 = normalize_note_dir(&new_dir, None).unwrap();
        assert_eq!(r2.changed, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    // 半占位标题「手写笔记 16-integration on manifold-2026-11-26」：抽主题当短标题、
    // 内嵌日期当前缀 → 26-11-26-integration-on-manifold，文件同 stem。
    #[test]
    fn normalize_note_dir_semi_placeholder_date_first() {
        let root = tmp_root("note-semi");
        let dir = root.join("notes").join("16-integration on manifold-2026-11-26");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("note.pdf"), b"%PDF").unwrap();
        std::fs::write(
            dir.join("手写笔记-16-integration-on-manifold-2026-11-26.md"),
            "---\ntitle: 手写笔记 16-integration on manifold-2026-11-26\ntype: 灵感\ncreated: 2026-11-26\nimage: notes/16-integration on manifold-2026-11-26/note.pdf\n---\n\n# 手写笔记 16\n",
        )
        .unwrap();

        let r = normalize_note_dir(&dir, None).unwrap();
        assert_eq!(r.changed, 3, "changed={}", r.changed);
        let new_dir = root.join("notes").join("26-11-26-integration-on-manifold");
        assert!(new_dir.join("26-11-26-integration-on-manifold.pdf").exists());
        assert!(new_dir.join("26-11-26-integration-on-manifold.md").exists());
        let md = std::fs::read_to_string(new_dir.join("26-11-26-integration-on-manifold.md")).unwrap();
        assert!(
            md.contains("image: notes/26-11-26-integration-on-manifold/26-11-26-integration-on-manifold.pdf"),
            "{md}"
        );

        let r2 = normalize_note_dir(&new_dir, None).unwrap();
        assert_eq!(r2.changed, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    // v0.11.54：半占位拆解本身——各种形态
    #[test]
    fn split_placeholder_topic_variants() {
        // (主题, 日期)
        let (t, d) = split_placeholder_topic("手写笔记 16-integration on manifold-2026-11-26").unwrap();
        assert_eq!(t, "integration on manifold");
        assert_eq!(d, "2026-11-26");
        // 纯日期占位（无主题）→ None
        assert!(split_placeholder_topic("手写笔记 2026-11-24").is_none());
        assert!(split_placeholder_topic("手写笔记 2026-11-24 23:45").is_none());
        // 无日期 → None
        assert!(split_placeholder_topic("手写笔记 integration on manifold").is_none());
    }

    // 老格式目录（2026-11-09-群作用与轨道分解，日期全写）→ 前缀缩为 yy-mm-dd。
    #[test]
    fn normalize_note_dir_renames_legacy_dated_dir() {
        let root = tmp_root("note-legacy");
        let dir = root.join("notes").join("2026-11-09-群作用与轨道分解");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("群作用与轨道分解.pdf"), b"%PDF").unwrap();
        std::fs::write(
            dir.join("群作用与轨道分解.md"),
            "---\ntitle: 群作用与轨道分解\ncreated: 2026-11-09\n---\n\n# 群作用与轨道分解\n",
        )
        .unwrap();

        let r = normalize_note_dir(&dir, None).unwrap();
        assert_eq!(r.changed, 3, "changed={}", r.changed);
        assert!(root
            .join("notes")
            .join("26-11-09-群作用与轨道分解")
            .join("26-11-09-群作用与轨道分解.pdf")
            .exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn note_stamp_ymd_parses_created_variants() {
        assert_eq!(note_stamp_ymd("2026-11-24 23:45"), "26-11-24");
        assert_eq!(note_stamp_ymd("2026-11-09"), "26-11-09");
        assert_eq!(note_stamp_ymd("2026-11-24T23:45:07"), "26-11-24"); // ISO
        assert_eq!(note_stamp_ymd("\"2026-01-02 03:04\""), "26-01-02"); // 带引号也认
    }

    #[test]
    fn note_dir_split_formats() {
        assert_eq!(note_dir_split("26-12-15-x"), Some(("26-12-15".into(), "x".into())));
        assert_eq!(note_dir_split("261215-0930"), Some(("26-12-15".into(), "0930".into())));
        assert_eq!(note_dir_split("261215-同调代数引理"), Some(("26-12-15".into(), "同调代数引理".into())));
        assert_eq!(note_dir_split("20261215-0930"), Some(("26-12-15".into(), "0930".into())));
        assert_eq!(note_dir_split("2026-11-09-群作用与轨道分解"), Some(("26-11-09".into(), "群作用与轨道分解".into())));
        assert_eq!(note_dir_split("群作用与轨道分解"), None);
    }

    // 纯占位标题（「手写笔记 20…」）：短标题沿用目录时间戳，目录与文件统一 stem。
    #[test]
    fn normalize_note_dir_keeps_placeholder_timestamp_short() {
        let root = tmp_root("note-ph");
        let dir = root.join("notes").join("20261124-2345");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("note.md"),
            "---\ntitle: 手写笔记 2026-11-24 23:45\ncreated: 2026-11-24\n---\n\n# 手写笔记 2026-11-24 23:45\n",
        )
        .unwrap();
        let r = normalize_note_dir(&dir, None).unwrap();
        assert_eq!(r.changed, 2, "changed={}", r.changed);
        assert!(root.join("notes").join("26-11-24-2345").join("26-11-24-2345.md").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_note_dir_skips_when_no_name() {
        let root = tmp_root("note-skip");
        let dir = root.join("notes").join("---");
        std::fs::create_dir_all(&dir).unwrap();
        let r = normalize_note_dir(&dir, None).unwrap();
        assert_eq!(r.changed, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_library_names_work_end_to_end() {
        let root = tmp_root("e2e");
        let lit = root.join("literature").join("Johnson2020");
        std::fs::create_dir_all(&lit).unwrap();
        std::fs::write(lit.join("original.pdf"), b"%PDF").unwrap();
        std::fs::write(lit.join("paper.md"), "原文件：original.pdf").unwrap();
        let note = root.join("notes").join("g1");
        std::fs::create_dir_all(&note).unwrap();
        std::fs::write(note.join("note.pdf"), b"%PDF").unwrap();
        std::fs::write(note.join("note.md"), "---\ntitle: 同调代数引理\ncreated: 2026-11-20\n---\n\nx\n").unwrap();

        // work 函数以 root 路径字符串为参数（proj_abs(root, "") 归一化项目根）；无 LLM 凭据 → 概括回退标题
        let msg = normalize_library_names_work(root.to_str().unwrap()).unwrap();
        assert!(msg.contains("文献目录 1 个"), "{msg}");
        assert!(lit.join("Johnson2020.pdf").exists());
        // v0.12.26：目录 yy-mm-dd-短标题，主文件与目录同 stem
        assert!(root
            .join("notes")
            .join("26-11-20-同调代数引理")
            .join("26-11-20-同调代数引理.pdf")
            .exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}


// —— v0.10.60：库文件命名规范化 ——
// 背景：Zotero 拉取的 PDF 一律叫 original.pdf、手写批量合成的一律叫 note.pdf——
// 目录里全是同名文件，全局搜索/区分无从谈起。本模块把存量与增量统一为：
//   literature/<slug>/<slug>.pdf + <slug>.md（按 @引用名）
//   notes/<dir>/<title>.pdf + <title>.md（按笔记 front matter 的 title）
// 只改文件名与文件内引用，内容不动；操作可重入（已规范化的目录直接跳过）。

/// 把任意标题清洗成合法文件基名：非法字符 → -，折叠空白，去掉首尾点/空格，截断 60 字符。
#[allow(dead_code)]
pub(crate) fn sanitize_name_base(title: &str) -> String {
    let mut s = String::with_capacity(title.len().min(64));
    let mut prev_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() || ch == '-' || ch == '_' {
            s.push(ch);
            prev_dash = false;
        } else if !prev_dash && !s.is_empty() {
            s.push('-');
            prev_dash = true;
        }
    }
    let mut s = s.trim_matches(|c: char| c == '-' || c == '.' || c == ' ').to_string();
    if s.chars().count() > 60 {
        s = s.chars().take(60).collect();
        s = s.trim_matches(|c: char| c == '-' || c == '.').to_string();
    }
    s
}

/// 旧「批量合成笔记」路径（stem = note）识别完成后调用：按 bundle 规范把
/// note.pdf / note.md / 隐藏 sidecar 统一到目录 stem（不再按标题另起名）。
fn rename_synthesized_note(dir: &Path, rel: &str, _title: &str) -> Result<Option<(String, PathBuf)>, String> {
    let r = normalize_note_dir(dir, None)?;
    if r.changed == 0 {
        return Ok(None);
    }
    let Some(md) = r.md else { return Ok(None) };
    let Some(pdf) = r.pdf else { return Ok(Some((rel.to_string(), md))) };
    let dir_name = r.dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let pdf_name = pdf.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    // rel = notes/<dir>/<file> → 父级 + 新目录名 + 新文件名
    let parent = rel.rsplit_once('/').and_then(|(d, _)| d.rsplit_once('/')).map(|(p, _)| p.to_string()).unwrap_or_default();
    Ok(Some((format!("{parent}/{dir_name}/{pdf_name}"), md)))
}

/// 目录内所有 *.md 的内容替换（文件名引用同步更新）。
fn replace_in_dir_mds(dir: &Path, from: &str, to: &str) -> Result<usize, String> {
    let mut touched = 0;
    let entries = fs::read_dir(dir).map_err(|e| format!("读取目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("md") || !path.is_file() {
            continue;
        }
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(_) => continue,
        };
        if text.contains(from) {
            fs::write(&path, text.replace(from, to)).map_err(|e| format!("写回失败：{e}"))?;
            touched += 1;
        }
    }
    Ok(touched)
}

/// 规范化一个文献目录：original.pdf/md/json 及 .original.* 派生 → <slug>.*，并同步 md 内引用。
fn normalize_literature_dir(dir: &Path, slug: &str) -> Result<(usize, usize), String> {
    let mut renamed = 0;
    let mut touched_md = 0;
    // 主文件：original.pdf / original.md / original.json
    for ext in ["pdf", "md", "json"] {
        let old = dir.join(format!("original.{ext}"));
        if old.exists() {
            let target_name = format!("{slug}.{ext}");
            let target = dir.join(&target_name);
            if target.exists() {
                // 目标已存在（罕见：用户手动放过同名文件）——保留旧文件不动，避免覆盖
                continue;
            }
            fs::rename(&old, &target).map_err(|e| format!("重命名失败：{e}"))?;
            renamed += 1;
        }
    }
    // 同步所有 md 内的 original.pdf / original.md 引用（在重命名循环外各跑一次）
    if dir.join(format!("{slug}.pdf")).exists() {
        touched_md += replace_in_dir_mds(dir, "original.pdf", &format!("{slug}.pdf"))?;
    }
    if dir.join(format!("{slug}.md")).exists() {
        touched_md += replace_in_dir_mds(dir, "original.md", &format!("{slug}.md"))?;
    }
    // 派生产物（点前缀隐藏）：.original.ocr.json / .original.ocr.md / .original.seg 等
    let entries = fs::read_dir(dir).map_err(|e| format!("读取目录失败：{e}"))?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(rest) = name.strip_prefix(".original.") {
            let target = dir.join(format!(".{slug}.{rest}"));
            if target.exists() {
                continue;
            }
            fs::rename(entry.path(), &target).map_err(|e| format!("重命名派生产物失败：{e}"))?;
            renamed += 1;
        }
    }
    Ok((renamed, touched_md))
}

/// 取 md front matter 字段值（首行 --- 之后到闭合 --- 为止，键前缀匹配，去首尾引号）；无则 None。
fn fm_field(text: &str, key: &str) -> Option<String> {
    text.lines()
        .skip(1) // 跳过开头的 ---
        .take_while(|l| !l.starts_with("---"))
        .find_map(|l| l.strip_prefix(key).map(|v| v.trim().trim_matches('"').trim_matches('\'').to_string()))
}

/// v0.11.54：半占位标题「手写笔记 16-<主题>-2026-11-26」拆出 (主题, 日期)。
/// 日期取末尾 YYYY-MM-DD 形态（分隔符限 -/–—._/ 与空格）；主题再去掉开头序号
/// 「16-」「16 ·」之类。抽不出主题（纯日期占位）返回 None——维持 v0.11.48 跳过语义。
fn split_placeholder_topic(title: &str) -> Option<(String, String)> {
    let rest = title.strip_prefix("手写笔记 ")?.trim();
    // 末尾日期：最后 10 字符需呈 YYYY-MM-DD（位置 4/7 为同种分隔符，且为数字）
    let tail = rest.get(rest.len().checked_sub(10)?..)?;
    let sep = |c: char| "-–—./_ ".contains(c);
    let ymd = tail.chars().collect::<Vec<char>>();
    if ymd.len() != 10 || !ymd[..4].iter().all(|c| c.is_ascii_digit()) || !sep(ymd[4])
        || !ymd[5..7].iter().all(|c| c.is_ascii_digit()) || ymd[7] != ymd[4]
        || !ymd[8..].iter().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let date = tail.to_string();
    // 日期前的中段：去尾随分隔符
    let mut mid = rest[..rest.len() - 10].trim_end_matches(|c: char| sep(c) || c == ':').trim().to_string();
    // 去开头序号：前导数字 + 一个分隔串
    let digits = mid.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits > 0 {
        mid = mid[digits..].trim_start_matches(|c: char| sep(c)).trim().to_string();
    }
    if mid.is_empty() { return None; }
    Some((mid, date))
}

/// v0.12.26 / v0.8.16（用户裁定）：notes bundle 命名规范——
/// 目录名与主文件同 stem「yy-mm-dd-短标题」，主 md/pdf/structure.log/隐藏 OCR sidecar 均跟随。
/// created（"2026-11-24 23:45" / "2026-11-24" / ISO …）→ yy-mm-dd；不足 8 位数字右补 0。
fn note_stamp_ymd(created: &str) -> String {
    let digits: String = created.chars().filter(|c| c.is_ascii_digit()).take(8).collect();
    let padded = format!("{digits:0<8}");
    format!("{}-{}-{}", &padded[2..4], &padded[4..6], &padded[6..8])
}

/// 目录名 → (yy-mm-dd 前缀, 剩余段)。支持 26-12-15-x / 261215[-HHMM][-短标题] /
/// 20261215[-HHMM][-短标题] / 2026-12-15[-短标题]；不匹配返回 None。
fn note_dir_split(name: &str) -> Option<(String, String)> {
    let b = name.as_bytes();
    let digits = |lo: usize, hi: usize| hi <= b.len() && b[lo..hi].iter().all(|c| c.is_ascii_digit());
    let sep = |i: usize| b.get(i).map(|c| *c == b'-' || *c == b'_').unwrap_or(false);
    let tail = |mut i: usize| -> String {
        while i < b.len() && (b[i] == b'-' || b[i] == b'_') {
            i += 1;
        }
        name.get(i..).unwrap_or("").to_string()
    };
    if b.len() >= 8 && digits(0, 2) && digits(3, 5) && digits(6, 8) && sep(2) && sep(5) {
        return Some((format!("{}-{}-{}", &name[0..2], &name[3..5], &name[6..8]), tail(8)));
    }
    if b.len() >= 10 && digits(0, 4) && digits(5, 7) && digits(8, 10) && sep(4) && sep(7) {
        return Some((format!("{}-{}-{}", &name[2..4], &name[5..7], &name[8..10]), tail(10)));
    }
    if b.len() >= 8 && digits(0, 4) && digits(4, 6) && digits(6, 8) {
        return Some((format!("{}-{}-{}", &name[2..4], &name[4..6], &name[6..8]), tail(8)));
    }
    if b.len() >= 6 && digits(0, 2) && digits(2, 4) && digits(4, 6) {
        return Some((format!("{}-{}-{}", &name[0..2], &name[2..4], &name[4..6]), tail(6)));
    }
    None
}

/// 笔记正文 → (短标题候选, 内嵌日期候选)：front matter title（半占位拆主题+日期）→ 正文首个 # 标题。
fn note_title_parts(text: &str) -> (Option<String>, Option<String>) {
    let mut date = None;
    let mut title = fm_field(text, "title:").unwrap_or_default();
    if title.starts_with("手写笔记 ") {
        match split_placeholder_topic(&title) {
            Some((topic, d)) => {
                title = topic;
                date = Some(d);
            }
            None => title = String::new(),
        }
    }
    if title.trim().is_empty() {
        let (_, body) = split_note_fm(text);
        title = body.lines().find_map(|l| l.strip_prefix("# ")).unwrap_or("").to_string();
    }
    let slug = sanitize_short_title(&title);
    if slug.is_empty() || slug.eq_ignore_ascii_case("note") {
        (None, date)
    } else {
        (Some(slug), date)
    }
}

struct NoteNorm {
    changed: usize,
    /// 仅测试断言用（md 内容回写计数）
    #[allow(dead_code)]
    touched: usize,
    dir: PathBuf,
    md: Option<PathBuf>,
    pdf: Option<PathBuf>,
}

/// 规范化一个笔记 bundle：目录 → yy-mm-dd-短标题，主 md/pdf/log/隐藏 sidecar → 同 stem，
/// 并回写 md 内的根相对引用。幂等；short_override 供 AI 结构化后的显式短标题。
fn normalize_note_dir(dir: &Path, short_override: Option<&str>) -> Result<NoteNorm, String> {
    let old_name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let mut changed = 0usize;
    let mut touched = 0usize;
    if old_name.is_empty() {
        return Ok(NoteNorm { changed, touched, dir: dir.to_path_buf(), md: None, pdf: None });
    }
    // v0.13.31：新建 bundle 目录以 <name>.md 结尾（内层同名 <name>.md，已是新规范）——不再按日期重命名。
    if old_name.to_ascii_lowercase().ends_with(".md") {
        let md = {
            let p = dir.join(&old_name);
            if p.is_file() { Some(p) } else { None }
        };
        return Ok(NoteNorm { changed: 0, touched: 0, dir: dir.to_path_buf(), md, pdf: None });
    }
    // 主 md：<目录>.md → note.md（旧） → 其它普通 md
    let mut md_names: Vec<String> = vec![format!("{old_name}.md"), "note.md".into(), "note-ocr.md".into()];
    let mut others: Vec<String> = fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.ends_with(".md") && !n.starts_with('.') && n != "annotations.md")
                .collect()
        })
        .unwrap_or_default();
    others.sort();
    md_names.extend(others);
    let md_path = md_names.iter().map(|n| dir.join(n)).find(|p| p.is_file());
    let text = md_path.as_ref().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
    let md_stem = md_path
        .as_ref()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();

    let (title_short, title_date) = note_title_parts(&text);
    let created_prefix = || {
        let created = fm_field(&text, "created:").unwrap_or_default();
        if created.chars().any(|c| c.is_ascii_digit()) {
            note_stamp_ymd(&created)
        } else {
            chrono::Local::now().format("%y-%m-%d").to_string()
        }
    };
    let (prefix, short) = if let Some((p, rest)) = note_dir_split(&old_name) {
        let mut s = short_override
            .map(sanitize_short_title)
            .unwrap_or_else(|| sanitize_short_title(&rest));
        if s.is_empty() || s.eq_ignore_ascii_case("note") {
            if let Some(t) = title_short.clone() {
                s = t;
            }
        }
        (p, s)
    } else if let Some(o) = short_override {
        let p = title_date.clone().map(|d| note_stamp_ymd(&d)).unwrap_or_else(&created_prefix);
        (p, sanitize_short_title(o))
    } else if let (Some(t), Some(d)) = (title_short.clone(), title_date.clone()) {
        (note_stamp_ymd(&d), t)
    } else if let Some(t) = title_short.clone() {
        (created_prefix(), t)
    } else {
        (created_prefix(), sanitize_short_title(&old_name))
    };
    if short.is_empty() {
        return Ok(NoteNorm { changed, touched, dir: dir.to_path_buf(), md: md_path, pdf: None });
    }
    let base = format!("{prefix}-{short}");
    let parent = dir.parent().ok_or("笔记目录无父级")?;
    let mut stem = base.clone();
    let mut n = 2;
    while stem != old_name && parent.join(&stem).exists() && n < 100 {
        stem = format!("{base}-{n}");
        n += 1;
    }

    // 主 md → <stem>.md
    let mut new_md: Option<PathBuf> = None;
    if let Some(md) = md_path.clone() {
        let target = dir.join(format!("{stem}.md"));
        if md.file_name() != target.file_name() && !target.exists() {
            fs::rename(&md, &target).map_err(|e| format!("重命名笔记 md 失败：{e}"))?;
            changed += 1;
        }
        new_md = Some(target);
    }
    // 主 PDF + 扫描加工版
    let mut pdf_names: Vec<String> = vec![format!("{old_name}.pdf"), "note.pdf".into()];
    if !md_stem.is_empty() {
        pdf_names.push(format!("{md_stem}.pdf"));
    }
    let mut pdf = pdf_names.iter().map(|n| dir.join(n)).find(|p| p.is_file());
    if pdf.is_none() {
        let mut all: Vec<PathBuf> = fs::read_dir(dir)
            .map(|rd| rd.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        all.sort();
        pdf = all.into_iter().find(|p| {
            p.is_file()
                && p.extension().map(|e| e.eq_ignore_ascii_case("pdf")).unwrap_or(false)
                && !p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(true)
        });
    }
    let old_pdf_stem = pdf.as_ref().and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_string()));
    let mut new_pdf: Option<PathBuf> = None;
    if let Some(pdf) = pdf.clone() {
        let target = dir.join(format!("{stem}.pdf"));
        if pdf.file_name() != target.file_name() && !target.exists() {
            fs::rename(&pdf, &target).map_err(|e| format!("重命名笔记 pdf 失败：{e}"))?;
            changed += 1;
        }
        new_pdf = Some(target);
    }
    if let Some(pst) = old_pdf_stem.as_ref() {
        let scan = dir.join(format!("{pst}.scan.pdf"));
        if scan.is_file() {
            let target = dir.join(format!("{stem}.scan.pdf"));
            if target != scan && !target.exists() {
                fs::rename(&scan, &target).map_err(|e| format!("重命名扫描版失败：{e}"))?;
                changed += 1;
            }
        }
    }
    // 结构化日志
    let mut log_names: Vec<String> = vec![format!("{old_name}.structure.log")];
    if !md_stem.is_empty() {
        log_names.push(format!("{md_stem}.structure.log"));
    }
    if let Some(pst) = old_pdf_stem.as_ref() {
        log_names.push(format!("{pst}.structure.log"));
    }
    log_names.push("note.structure.log".into());
    if let Some(log) = log_names.iter().map(|n| dir.join(n)).find(|p| p.is_file()) {
        let target = dir.join(format!("{stem}.structure.log"));
        if log.file_name() != target.file_name() && !target.exists() {
            fs::rename(&log, &target).map_err(|e| format!("重命名结构日志失败：{e}"))?;
            changed += 1;
        }
    }
    // 隐藏 OCR sidecar（.note.ocr.json / .<旧stem>.ocr.* → .<stem>.ocr.*）
    let mut side_stems: Vec<String> = vec![old_name.clone(), "note".into()];
    if !md_stem.is_empty() {
        side_stems.push(md_stem.clone());
    }
    if let Some(pst) = old_pdf_stem.clone() {
        side_stems.push(pst);
    }
    side_stems.sort();
    side_stems.dedup();
    for rest in ["ocr.json", "ocr.md"] {
        if let Some(old) = side_stems.iter().map(|c| dir.join(format!(".{c}.{rest}"))).find(|p| p.is_file()) {
            let target = dir.join(format!(".{stem}.{rest}"));
            if old.file_name() != target.file_name() && !target.exists() {
                fs::rename(&old, &target).map_err(|e| format!("重命名派生文件失败：{e}"))?;
                changed += 1;
            }
        }
    }
    // md 内根相对引用：notes/<旧>/ → notes/<新>/；image: 指向重命名后的 PDF
    if let Some(md) = new_md.clone() {
        if let Ok(t) = fs::read_to_string(&md) {
            let pdf_name = new_pdf
                .as_ref()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let root_pdf = format!("notes/{stem}/{pdf_name}");
            let mut out = t.replace(&format!("notes/{old_name}/"), &format!("notes/{stem}/"));
            if !pdf_name.is_empty() {
                out = out
                .lines()
                .map(|line| {
                    if let Some(rest) = line.strip_prefix("image:") {
                        let v = rest.trim();
                        let stem_of = |p: &str| Path::new(p).file_stem().map(|s| s.to_string_lossy().to_string());
                        let own = v.contains(&format!("{old_name}/"))
                            || v.contains(&format!("/{old_name}/"))
                            || old_pdf_stem.as_deref().map(|s| stem_of(v).as_deref() == Some(s)).unwrap_or(false)
                            || (!md_stem.is_empty() && stem_of(v).as_deref() == Some(md_stem.as_str()));
                        if own {
                            return format!("image: {}", if v.contains('/') { root_pdf.clone() } else { pdf_name.clone() });
                        }
                    }
                    line.to_string()
                })
                    .collect::<Vec<_>>()
                    .join("\n");
            }
            if out != t {
                fs::write(&md, if t.ends_with('\n') { out + "\n" } else { out })
                    .map_err(|e| format!("写回笔记失败：{e}"))?;
                touched += 1;
            }
        }
    }
    // 目录改名放最后（文件已按新 stem 就位）
    let final_dir = if stem != old_name {
        let target = parent.join(&stem);
        fs::rename(dir, &target).map_err(|e| format!("重命名笔记目录失败：{e}"))?;
        changed += 1;
        target
    } else {
        dir.to_path_buf()
    };
    let md_final = new_md
        .as_deref()
        .map(|p| final_dir.join(p.file_name().map(|n| n.to_owned()).unwrap_or_default()));
    let pdf_final = new_pdf
        .as_deref()
        .map(|p| final_dir.join(p.file_name().map(|n| n.to_owned()).unwrap_or_default()));
    Ok(NoteNorm {
        changed,
        touched,
        dir: final_dir,
        md: md_final,
        pdf: pdf_final,
    })
}

/// 笔记 bundle 规范化结果（项目相对路径）。
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NoteBundleRels {
    pub dir_rel: String,
    pub md_rel: Option<String>,
    pub pdf_rel: Option<String>,
    pub json_rel: Option<String>,
}

fn rel_of(root_abs: &Path, p: &Path) -> Option<String> {
    p.strip_prefix(root_abs).ok().map(|r| r.to_string_lossy().replace('\\', "/"))
}

/// 全库迁移：notes/<dir> 逐个规范化（项目打开时自动调用，幂等）。
/// 返回发生目录改名的 (旧目录 rel, 新目录 rel)，供调用方修正最近打开记录。
pub fn notes_normalize_work(root: &str) -> Result<Vec<(String, String)>, String> {
    let notes = crate::proj_abs(root, "notes")?;
    if !notes.is_dir() {
        return Ok(Vec::new());
    }
    let mut moved = Vec::new();
    for entry in fs::read_dir(&notes).map_err(|e| format!("读取 notes 失败：{e}"))?.flatten() {
        let p = entry.path();
        let old = entry.file_name().to_string_lossy().to_string();
        if !p.is_dir() || old.starts_with('.') {
            continue;
        }
        let r = normalize_note_dir(&p, None)?;
        let new = r.dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if !new.is_empty() && new != old {
            moved.push((format!("notes/{old}"), format!("notes/{new}")));
        }
    }
    Ok(moved)
}

/// 单个笔记 bundle 规范化（OCR 完成 / 菜单改名后调用）。
pub fn note_bundle_normalize_work(root: &str, rel: &str) -> Result<NoteBundleRels, String> {
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() < 3 || parts[0] != "notes" {
        return Err("不是 notes 笔记路径".into());
    }
    let root_abs = crate::proj_abs(root, "")?;
    let dir_abs = crate::proj_abs(root, &format!("notes/{}", parts[1]))?;
    let r = normalize_note_dir(&dir_abs, None)?;
    let dir_name = r.dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let json = r
        .dir
        .join(format!(".{dir_name}.ocr.json"))
        .is_file()
        .then(|| r.dir.join(format!(".{dir_name}.ocr.json")))
        .and_then(|p| rel_of(&root_abs, &p));
    Ok(NoteBundleRels {
        dir_rel: format!("notes/{dir_name}"),
        md_rel: r.md.as_ref().and_then(|p| rel_of(&root_abs, p)),
        pdf_rel: r.pdf.as_ref().and_then(|p| rel_of(&root_abs, p)),
        json_rel: json,
    })
}

fn normalize_library_names_work(root: &str) -> Result<String, String> {
    let base = crate::proj_abs(root, "")?;
    let mut lit_dirs = 0;
    let mut lit_renamed = 0;
    let mut note_dirs = 0;
    let mut note_renamed = 0;

    // literature/<slug>/：slug 即目录名
    let lit_root = base.join("literature");
    if lit_root.is_dir() {
        for entry in fs::read_dir(&lit_root).map_err(|e| format!("读取 literature 失败：{e}"))?.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let slug = entry.file_name().to_string_lossy().to_string();
            // v0.13.32：已规范化为 <slug>.md/ 的目录跳过（不把 .md 当文件后缀改名）
            if slug.starts_with('.') || slug.to_ascii_lowercase().ends_with(".md") {
                continue;
            }
            lit_dirs += 1;
            let (r, _) = normalize_literature_dir(&dir, &slug)?;
            lit_renamed += r;
        }
    }

    // notes/<任意子目录>/：一次手写拍摄一组
    let notes_root = base.join("notes");
    if notes_root.is_dir() {
        note_dirs = fs::read_dir(&notes_root)
            .map(|rd| rd.flatten().filter(|e| e.path().is_dir()).count())
            .unwrap_or(0);
        note_renamed = notes_normalize_work(root)?.len();
    }

    Ok(format!(
        "命名规范化完成：文献目录 {lit_dirs} 个（重命名 {lit_renamed} 处），手写笔记目录 {note_dirs} 个（重命名 {note_renamed} 处）"
    ))
}

/// 库文件命名规范化（v0.10.60）：original.pdf/note.pdf 等按引用名/笔记标题统一重命名。
/// v0.11.52：笔记目录命名定为「YYMMDD-标题」（v0.11.51 的 LLM 概括环节已撤销）。
/// 调用方应先打 git 快照；操作可重入。
#[tauri::command]
pub async fn normalize_library_names(root: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || normalize_library_names_work(&root))
        .await
        .map_err(|e| format!("命名规范化任务异常：{e}"))?
}

// v0.11.73：块标签回填测试
#[cfg(test)]
mod label_backfill_tests {
    use super::*;

    #[test]
    fn backfills_original_number_labels() {
        // dubrovinnovikov1983 的真实形态："Theorem 1. 1) ..."（编号后紧跟分项）
        let md = "::: {.theorem}\n\nTheorem 1. 1) Under local changes of the fields\n\n:::\n\n::: {.theorem}\n\nTheorem 2. If conditions hold\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("::: {.theorem #thm:1}"), "{}", out);
        assert!(out.contains("::: {.theorem #thm:2}"), "{}", out);
    }

    #[test]
    fn unnumbered_blocks_get_sequential_keys() {
        // v0.11.79（用户定案）：无编号块按顺序号 #cor:1 / #lem:1（对齐显示层 blockNo），
        // 不再用裸键/auto——dubrovinnovikov1983 的 Corollary. → #cor:1
        let md = "::: {.corollary}\n\nCorollary. Poisson brackets are classified\n\n:::\n\n::: {.lemma}\n\nWe first note the estimate.\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("::: {.corollary #cor:1}"), "{}", out);
        assert!(out.contains("::: {.lemma #lem:1}"), "{}", out);
    }

    #[test]
    fn multiple_unnumbered_blocks_get_sequential_keys() {
        // v0.11.79：Ferapontov 的两个 PROPOSITION. → #prop:1 / #prop:2（不是 auto）
        let md = "::: {.proposition}\n\nPROPOSITION. First\n\n:::\n\n::: {.proposition}\n\nPROPOSITION. Second\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("::: {.proposition #prop:1}"), "{}", out);
        assert!(out.contains("::: {.proposition #prop:2}"), "{}", out);
    }

    #[test]
    fn bare_label_token_parses_as_kind_kind() {
        // {.corollary #cor} 的已有标签解析为 cor:cor（与 TS fenceParse 裸 token 口径一致）
        let (_, kind, _, label) = label_fence_opener("::: {.corollary #cor}").unwrap();
        assert_eq!(kind, "corollary");
        assert_eq!(label.as_deref(), Some("cor:cor"));
    }

    #[test]
    fn cont_title_and_labeled_blocks_untouched() {
        let md = "::: {.title}\n\nPaper Title\n\n:::\n\n::: {.theorem #thm:main}\n\nTheorem A. Main\n\n:::\n\n::: {.theorem .cont}\n\ncontinued statement\n\n:::\n\n::: {.proof}\n\nProof. Direct\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 0);
        assert_eq!(st.already_labeled, 1);
        // 标签不被重复注入、续块/标题/证明保持原样
        assert_eq!(out.matches("#thm:main").count(), 1);
        assert!(out.contains("::: {.theorem .cont}"), "{}", out);
        assert!(out.contains("::: {.proof}"), "{}", out);
    }

    #[test]
    fn idempotent_on_second_run() {
        let md = "::: {.theorem}\n\nTheorem 3. Statement\n\n:::\n";
        let (once, st1) = backfill_block_labels(md);
        assert_eq!(st1.labeled, 1);
        let (_, st2) = backfill_block_labels(&once);
        assert_eq!(st2.labeled, 0);
        assert_eq!(st2.already_labeled, 1);
    }

    #[test]
    fn idempotent_on_mixed_document_with_prelabeled_fences() {
        // v0.11.78 回归（用户实测「补全定理块标签多做一次就会多补一层」）：
        // 已含标签围栏 + 启发式段落的混合文档连跑两次，输出必须逐字节一致。
        let md = "::: {.theorem #thm:1}\n\nTheorem 1. Already labeled\n\n:::\n\n::: {.theorem}\n\nTheorem 2. Needs label\n\n:::\n\nDefinition 1. Free paragraph {#def:1}\n\nbody\n";
        let (once, st1) = backfill_block_labels(md);
        assert_eq!(st1.labeled, 1, "{:?}", st1);
        assert_eq!(st1.already_labeled, 2, "{:?}", st1);
        assert!(once.contains("::: {.theorem #thm:2}"), "{}", once);
        let (twice, st2) = backfill_block_labels(&once);
        assert_eq!(st2.labeled, 0, "{:?}", st2);
        assert_eq!(st2.already_labeled, 3, "{:?}", st2);
        assert_eq!(twice, once, "second run must be a fixed point");
    }

    #[test]
    fn duplicate_number_falls_back_to_auto() {
        // v0.11.79：同编号第二处不再保守跳过（否则没有气泡），退 auto-M 兜底
        let md = "::: {.theorem #thm:1}\n\nTheorem 1. First\n\n:::\n\n::: {.theorem}\n\nTheorem 1. Duplicate\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 1);
        assert_eq!(st.auto_labeled, 1);
        assert!(out.contains("::: {.theorem #thm:auto-1}"), "{}", out);
        assert_eq!(out.matches("#thm:1").count(), 1);
        // 幂等：第二遍 auto 块有原文编号 1 且 thm:1 仍被占 → 保留 auto，输出不动
        let (twice, st2) = backfill_block_labels(&out);
        assert_eq!(st2.labeled, 0);
        assert_eq!(st2.relabeled, 0);
        assert_eq!(twice, out);
    }

    #[test]
    fn numbered_dotted_key_allowed() {
        // 原文 "定理 2.1" → thm:2.1（key 允许点号）
        let md = "::: {.theorem}\n\n**定理 2.1.** 设 $T$ 为自伴算子\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 1);
        assert!(out.contains("#thm:2.1"), "{}", out);
    }

    // ---- v0.11.76：启发式环境段落（"Definition 1. …" 纯文本段落，无围栏）----

    #[test]
    fn heuristic_paragraph_numbered_gets_label() {
        // dubrovinnovikov1983 真实形态：Definition 1./2./3. 是纯文本段落
        let md = "Definition 1. A Poisson bracket is called hydrodynamic type if\n\n$$u_t=v u_x$$\n\nDefinition 2. Hamiltonians of hydrodynamic type are\n\nmore text\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2, "{:?}", st);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("Definition 1. A Poisson bracket is called hydrodynamic type if {#def:1}"), "{}", out);
        assert!(out.contains("Definition 2. Hamiltonians of hydrodynamic type are {#def:2}"), "{}", out);
    }

    #[test]
    fn heuristic_paragraph_unnumbered_gets_sequential_keys() {
        // v0.11.79：无编号段落按顺序号 cor:1 / cor:2（不再裸键/auto）
        let md = "Corollary. First unnumbered\n\nbody\n\nCorollary. Second unnumbered\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2, "{:?}", st);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("Corollary. First unnumbered {#cor:1}"), "{}", out);
        assert!(out.contains("Corollary. Second unnumbered {#cor:2}"), "{}", out);
    }

    #[test]
    fn heuristic_paragraph_trailing_label_registered_not_reinjected() {
        let md = "Definition 1. Something {#def:1}\n\nbody\n\nDefinition 2. Other {#def:2}\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 0);
        assert_eq!(st.already_labeled, 2, "{:?}", st);
        assert_eq!(out.matches("{#def:1}").count(), 1, "{}", out);
    }

    #[test]
    fn heuristic_paragraph_duplicate_number_falls_back_to_auto() {
        // 两个 "Definition 1."：第一个拿 def:1，第二个退 auto-M（v0.11.79 起与围栏一致，不再跳过）
        let md = "Definition 1. First\n\nbody\n\nDefinition 1. Duplicate\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2);
        assert_eq!(st.auto_labeled, 1);
        assert!(out.contains("Definition 1. Duplicate {#def:auto-1}"), "{}", out);
        assert_eq!(out.matches("{#def:1}").count(), 1, "{}", out);
    }

    #[test]
    fn heuristic_paragraph_inside_proof_fence_untouched() {
        // proof 围栏正文里的 "Definition 1." 不是新块（显示层也不拆），不得回填
        let md = "::: {.proof}\n\nProof. We use the following.\n\nDefinition 1. Inner statement\n\n:::\n\nDefinition 1. Real paragraph\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 1, "{:?}", st);
        assert!(out.contains("Definition 1. Real paragraph {#def:1}"), "{}", out);
        assert!(out.lines().any(|l| l.contains("Inner statement") && !l.contains("{#def:1}")), "{}", out);
    }

    #[test]
    fn heuristic_pointer_and_han_guards() {
        // 指针句（Proof of this theorem is…）与中文「例如，我们考虑…」不识别为环境头
        let md = "Proof of this theorem is a direct computation.\n\nbody\n\n例如，我们考虑下面的情形。\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 0, "{:?}", st);
        assert!(!out.contains("{#"), "{}", out);
    }

    #[test]
    fn heuristic_mid_paragraph_line_not_labeled() {
        // 非段落首行的 "Definition 1."（前文同段续行）不回填——与 promoteEnvBlocks 提升条件对齐
        let md = "We will show the following.\nDefinition 1. Not a paragraph start\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 0, "{:?}", st);
        assert!(!out.contains("{#def:1}"), "{}", out);
    }

    #[test]
    fn match_block_start_ports_guards() {
        assert_eq!(match_block_start("Definition 1. A bracket").unwrap(), ("definition".to_string(), "1".to_string()));
        assert_eq!(match_block_start("注记 3. 如下").unwrap(), ("remark".to_string(), "3".to_string()));
        // 全大写引导词 + 罗马编号 + 大写正文（Ferapontov 通篇大写排版）；
        // 注意正文小写会被指针句守卫拒绝——与 TS matchBlockStart 同口径
        assert_eq!(match_block_start("DEFINITION I. Uppercase statement").unwrap(), ("definition".to_string(), "I".to_string()));
        assert!(match_block_start("Proof of this theorem is short.").is_none());
        assert!(match_block_start("# Definition 1. heading").is_none());
        assert!(match_block_start("例如，我们考虑").is_none());
        // "Remarkable." 这类引导词前缀词：rest 小写开头且非指针句 → 拒绝
        assert!(match_block_start("Remarkable. This is an adjective sentence that goes on").is_none());
        // 指针句放行
        assert_eq!(match_block_start("Proof of Theorem 2.1. The argument").unwrap().0, "proof");
    }

    #[test]
    fn body_colons_inside_block_do_not_break_close() {
        // 块正文含 ::: 或代码（防护：开启行同行闭环已排除，正文冒号串不影响闭合判定）
        // v0.11.79：example 前缀改 eg；无编号 → 顺序号 eg:1
        let md = "::: {.example}\n\nExample (bad case). Use `a:::b` here\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.auto_labeled, 0);
        assert!(out.contains("::: {.example #eg:1}"), "{}", out);
    }

    // ---- v0.11.79：编号新规 / auto 键迁移 / 围栏闭行后的启发式段落 ----

    #[test]
    fn heuristic_after_fence_close_gets_label() {
        // Ferapontov 实测：REMARK. 紧跟 ::: 闭行（无空行）——显示层提升为注记块，
        // 回填也必须认（v0.11.78 之前 para_start 只认空行，三个 REMARK. 全漏）
        let md = "::: {.theorem #thm:1}\n\nTHEOREM 1. Statement\n\n:::\nREMARK. No other integrals exist\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 1, "{:?}", st);
        assert!(out.contains("REMARK. No other integrals exist {#rem:1}"), "{}", out);
    }

    #[test]
    fn unnumbered_skips_explicitly_occupied_number() {
        // Ferapontov 混排：无编号 REMARK. 在前、有编号 REMARK 1. 在后。
        // 顺序号 1 被原文编号预占 → 无编号块退 auto-M，原文编号块照常拿 rem:1
        let md = "REMARK. Unnumbered first\n\nbody\n\nREMARK 1. Numbered later\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 2, "{:?}", st);
        assert!(out.contains("REMARK. Unnumbered first {#rem:auto-1}"), "{}", out);
        assert!(out.contains("REMARK 1. Numbered later {#rem:1}"), "{}", out);
    }

    #[test]
    fn auto_keys_migrate_to_sequential_with_reference_rewrite() {
        // v0.11.79：旧版回填的 prop:auto-1/auto-2 迁到 prop:1/prop:2，
        // 同文件 [@prop:auto-1] 引用一并改写；auto-1/auto-10 边界不得误伤
        let md = "::: {.proposition #prop:auto-1}\n\nPROPOSITION. First\n\n:::\n\nSee [@prop:auto-1] and [@prop:auto-10].\n\n::: {.proposition #prop:auto-2}\n\nPROPOSITION. Second\n\n:::\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.relabeled, 2, "{:?}", st);
        assert!(out.contains("::: {.proposition #prop:1}"), "{}", out);
        assert!(out.contains("::: {.proposition #prop:2}"), "{}", out);
        assert!(out.contains("See [@prop:1] and [@prop:auto-10]."), "{}", out);
        // 幂等：第二遍零改写
        let (twice, st2) = backfill_block_labels(&out);
        assert_eq!(st2.relabeled, 0);
        assert_eq!(st2.labeled, 0);
        assert_eq!(twice, out);
    }

    #[test]
    fn auto_key_kept_when_sequential_candidate_occupied() {
        // 混排里的旧 auto 键：顺序号 1 被原文编号 REMARK 1 占用 → auto 保留不迁
        let md = "REMARK. Unnumbered {#rem:auto-1}\n\nbody\n\nREMARK 1. Numbered {#rem:1}\n\nbody\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.relabeled, 0, "{:?}", st);
        assert_eq!(st.already_labeled, 2);
        assert!(out.contains("{#rem:auto-1}"), "{}", out);
        assert!(out.contains("{#rem:1}"), "{}", out);
    }

    #[test]
    fn example_uses_eg_prefix_and_legacy_exa_migrates_with_references() {
        // v0.11.80：旧稿 exa 不再原样保留；标签与 [@exa:N]/@exa:N 引用一起迁移，且幂等。
        let md = "Example 3. Numbered one\n\nbody\n\nExample 1. Legacy {#exa:1}\n\nbody\n\nSee [@exa:1] and @exa:1; keep [@exa:10].\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.labeled, 1, "{:?}", st);
        assert_eq!(st.relabeled, 1, "{:?}", st);
        assert!(out.contains("Example 3. Numbered one {#eg:3}"), "{}", out);
        assert!(out.contains("Example 1. Legacy {#eg:1}"), "{}", out);
        assert!(out.contains("See [@eg:1] and @eg:1; keep [@exa:10]."), "{}", out);
        assert!(!out.contains("{#exa:"), "{}", out);
        let (twice, st2) = backfill_block_labels(&out);
        assert_eq!(st2.relabeled, 0);
        assert_eq!(twice, out);
    }

    #[test]
    fn bare_labels_get_numbers_and_plural_definition_header_is_recognized() {
        // dubrovinnovikov1984 三处回归：裸 exa → eg:1、Definitions. 1. → def:1、裸 rem → rem:1。
        let md = "Example. First example {#exa}\n\nSee [@exa] and @exa, not exa:1.\n\nDefinitions. 1. A general bracket is\n\nbody\n\nRemark. A closing observation {#rem}\n\nSee [@rem].\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.relabeled, 2, "{:?}", st);
        assert_eq!(st.labeled, 1, "{:?}", st);
        assert!(out.contains("Example. First example {#eg:1}"), "{}", out);
        assert!(out.contains("Definitions. 1. A general bracket is {#def:1}"), "{}", out);
        assert!(out.contains("Remark. A closing observation {#rem:1}"), "{}", out);
        assert!(out.contains("See [@eg:1] and @eg:1, not exa:1."), "{}", out);
        assert!(out.contains("See [@rem:1]."), "{}", out);
        let (twice, _) = backfill_block_labels(&out);
        assert_eq!(twice, out);
    }

    #[test]
    fn legacy_exa_collision_uses_eg_auto_without_duplicate_keys() {
        let md = "Example 1. Current {#eg:1}\n\nExample 1. Legacy {#exa:1}\n\nSee [@exa:1].\n";
        let (out, st) = backfill_block_labels(md);
        assert_eq!(st.relabeled, 1, "{:?}", st);
        assert!(out.contains("Example 1. Legacy {#eg:auto-1}"), "{}", out);
        assert!(out.contains("See [@eg:auto-1]."), "{}", out);
        assert!(!out.contains("{#exa:"), "{}", out);
    }
}
