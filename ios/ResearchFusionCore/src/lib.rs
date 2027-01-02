use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use std::ffi::{c_char, CStr, CString};
use std::path::PathBuf;
use std::process::Command;

// 让桌面源码中的 tauri::{AppHandle, Emitter} 与 tauri::async_runtime 在无 Tauri
// 运行时的 iOS 静态库中编译。移动端由 Swift 后台任务调用 C ABI，不使用桌面事件。
extern crate self as tauri;

#[derive(Clone, Copy, Debug, Default)]
pub struct AppHandle;

pub trait Emitter {
    fn emit<S: Serialize + Clone>(&self, _event: &str, _payload: S) -> Result<(), String> {
        Ok(())
    }
}

impl Emitter for AppHandle {}

pub mod async_runtime {
    // 仅用于编译保留下来的桌面 async 命令包装。移动端实际入口是下面的同步 work 函数，
    // 由 Swift DispatchQueue 在后台执行，因此这里不需要引入 Tokio。
    pub async fn spawn_blocking<F, R>(work: F) -> Result<R, String>
    where
        F: FnOnce() -> R,
    {
        Ok(work())
    }
}

// 与桌面端 main.rs 相同的路径白名单：拒绝 .. 和越出项目根目录的路径。
pub(crate) fn proj_abs(root: &str, rel: &str) -> Result<PathBuf, String> {
    let base = PathBuf::from(root);
    let joined = if rel.is_empty() { base.clone() } else { base.join(rel) };
    let canon_base = base.canonicalize().map_err(|e| format!("项目根目录无效: {e}"))?;
    let canon = if joined.exists() {
        joined.canonicalize().map_err(|e| e.to_string())?
    } else {
        let mut acc = canon_base.clone();
        for part in std::path::Path::new(rel).components() {
            use std::path::Component::*;
            match part {
                Normal(p) => acc.push(p),
                ParentDir => return Err("路径不允许包含 ..".into()),
                _ => {}
            }
        }
        acc
    };
    if !canon.starts_with(&canon_base) {
        return Err("路径越出项目目录，已拒绝".into());
    }
    Ok(canon)
}

/// 与桌面 main.rs 一致：bundle 目录名 → base（去尾部 .md，兼容 <name>.md/ 目录）。
pub(crate) fn bundle_base(dir: &str) -> String {
    dir.strip_suffix(".md")
        .or_else(|| dir.strip_suffix(".MD"))
        .unwrap_or(dir)
        .to_string()
}

// search.rs 还保留桌面 git 历史函数；同一源码可在共享核心完整编译。
pub(crate) fn git_stdout(root: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("无法执行 git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

// 以下类型与 slug 规则逐字保持桌面 main.rs 的 Zotero Web 导入约定。
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItem {
    key: String,
    title: String,
    year: String,
    creators: String,
    item_type: String,
    pdf_key: Option<String>,
    pdf_name: Option<String>,
    // v0.6.19：列表补充期刊/会议/书名与 DOI（与桌面 main.rs 的 ZoteroItem 保持一致）
    publication_title: String,
    doi: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    slug: String,
    rel_dir: String,
    rel_paper: String,
    rel_bib: String,
    already: bool,
}

fn slugify(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    out.trim_matches('-').to_string()
}

pub(crate) fn author_slug_part(creators: &[(String, String)]) -> String {
    let lasts: Vec<String> = creators
        .iter()
        .map(|(l, _)| slugify(l))
        .filter(|s| !s.is_empty())
        .collect();
    match lasts.len() {
        0 => "ref".into(),
        1 => lasts[0].clone(),
        2 => lasts.join(""),
        _ => lasts
            .iter()
            .map(|l| l.chars().next().unwrap_or('x').to_string())
            .collect::<Vec<_>>()
            .join(""),
    }
}

pub(crate) fn short_title_part(title: &str, short_title: Option<&str>) -> String {
    let head: String = short_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let cut = title
                .find(|c| [':', '：', ',', '，', '.', '。', '—', '–', '-'].contains(&c))
                .unwrap_or(title.len());
            title[..cut].trim().to_string()
        });
    let mut out = String::with_capacity(head.len().min(36));
    let mut prev_dash = false;
    for ch in head.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.chars().count() > 30 {
        out.chars().take(30).collect::<String>().trim_matches('-').to_string()
    } else {
        out
    }
}

pub(crate) fn lit_slug(author_part: &str, year: &str, title: &str, short_title: Option<&str>) -> String {
    let base = format!("{author_part}{}", if year.is_empty() { "nd".into() } else { year.to_string() });
    let short = short_title_part(title, short_title);
    if short.is_empty() { base } else { format!("{base}-{short}") }
}

pub mod search {
    include!(concat!(env!("OUT_DIR"), "/shared_search.rs"));
}

// v0.15.0 / v0.9.19：桌面引文核验与问题驱动多轮文献检索直接复用同一份算法。
pub mod litsearch {
    include!(concat!(env!("OUT_DIR"), "/shared_litsearch.rs"));
}

pub mod citation_verify {
    include!(concat!(env!("OUT_DIR"), "/shared_citation_verify.rs"));
}

pub mod dav {
    include!(concat!(env!("OUT_DIR"), "/shared_dav.rs"));
}

pub mod davsync {
    include!(concat!(env!("OUT_DIR"), "/shared_davsync.rs"));
    include!("mobile_davsync.rs");
}

// v0.12.39：iOS 用内嵌 libgit2 生成本地快照；WebDAV 传输仍走上面的共享 davsync。
pub mod ios_git;

pub mod zotweb {
    include!(concat!(env!("OUT_DIR"), "/shared_zotweb.rs"));
}

pub mod imaging {
    include!(concat!(env!("OUT_DIR"), "/shared_imaging.rs"));
}

pub mod engine {
    include!(concat!(env!("OUT_DIR"), "/shared_engine.rs"));

    pub(crate) fn mobile_pdf_convert_oxr(
        root: &str,
        rel: &str,
        oxr_url: &str,
        oxr_key: &str,
    ) -> Result<PdfConvertResult, String> {
        let pdf = crate::proj_abs(root, rel)?;
        if pdf.extension().map(|e| e != "pdf").unwrap_or(true) {
            return Err("只能转换 .pdf 文件".to_string());
        }
        if !pdf.exists() {
            return Err(format!("找不到文件：{}", pdf.display()));
        }
        if let Some(n) = pdf_page_count(&pdf) {
            if n > PDF_MAX_PAGES {
                return Err(format!(
                    "这份 PDF 共 {n} 页，超过 {PDF_MAX_PAGES} 页上限，请拆分后再转换。"
                ));
            }
        }
        // v0.13.3 起桌面端把 OCR 转换接入统一 TaskRegistry；iPad 沿用同一任务记录。
        let job = crate::jobs::begin(root, "ocr-convert", rel, "pdf-convert")?;
        crate::jobs::update(&job, "converting", 0, 0, "OCR 转换中");
        let result = (|| -> Result<PdfConvertResult, String> {
            crate::jobs::start(&job)?;
            pdf_convert_work(&AppHandle, root, rel, ENGINE_OXR, oxr_url, oxr_key, "", "", &job)
        })();
        let result = match result {
            Ok(v) => {
                crate::jobs::complete(&job);
                v
            }
            Err(e) => {
                crate::jobs::fail(&job, &e);
                return Err(e);
            }
        };
        // 桌面端在转换完成事件中调用同一补标算法；iOS 在共享核心内收尾，避免遗漏。
        // 转换产物已经落盘，补标的 best-effort 失败不把成功转换改报为失败。
        let _ = crate::mobile_blocks_label_backfill_work(root, Some(&result.md_path));
        Ok(result)
    }
}

pub mod templates {
    include!(concat!(env!("OUT_DIR"), "/shared_templates.rs"));
}

pub mod terms {
    include!(concat!(env!("OUT_DIR"), "/shared_terms.rs"));
}

// v0.13.1 / v0.9.1：桌面 Phase 0/1 的纯文件算法直接共享给 iPad。
pub mod refanchor {
    include!(concat!(env!("OUT_DIR"), "/shared_refanchor.rs"));
}

pub mod proposals {
    include!(concat!(env!("OUT_DIR"), "/shared_proposals.rs"));
}

pub mod jobs {
    include!(concat!(env!("OUT_DIR"), "/shared_jobs.rs"));
}

pub mod audit {
    include!(concat!(env!("OUT_DIR"), "/shared_audit.rs"));
}

// v0.13.13 / v0.9.7：旧 `_research/` → 隐藏 `.research/` 的共享迁移逻辑。
pub mod research_dir {
    include!(concat!(env!("OUT_DIR"), "/shared_research_dir.rs"));
}

pub mod ocr_quality {
    include!(concat!(env!("OUT_DIR"), "/shared_ocr_quality.rs"));
}

// v0.13.52：研究运行账本（Run Ledger）共享给桌面与 iOS。
pub mod runs {
    include!(concat!(env!("OUT_DIR"), "/shared_runs.rs"));
}

// v0.13.52：项目技能（Skills）共享给桌面与 iOS。
pub mod skills {
    include!(concat!(env!("OUT_DIR"), "/shared_skills.rs"));
}

pub mod noteindex;

pub mod agent {
    include!(concat!(env!("OUT_DIR"), "/shared_agent.rs"));

    pub(crate) fn mobile_agent_work(
        root: &str,
        base_url: &str,
        api_key: &str,
        model: &str,
        cse_key: &str,
        cse_cx: &str,
        state: Option<String>,
        message: Option<String>,
        mut approvals: Option<Vec<AgentApproval>>,
        mode: &str,
    ) -> Result<AgentResponse, String> {
        // iOS 不开放本地进程执行。即使用户伪造 yolo 模式或审批数据，run_python 也只能被拒绝，
        // 不会落到 Command::new("python3")；写文件仍按桌面审批协议处理。
        let mobile_mode = if cfg!(target_os = "ios") { "strict" } else { mode };
        let mut mobile_state = state;
        if cfg!(target_os = "ios") {
            if let Some(raw) = mobile_state.as_deref() {
                if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(raw) {
                    let pending_tools = value["pending"]
                        .as_array()
                        .map(|items| {
                            items
                                .iter()
                                .filter(|item| item["tool"].as_str() == Some("run_python"))
                                .filter_map(|item| item["idx"].as_u64())
                                .map(|id| id as usize)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    if let Some(items) = approvals.as_mut() {
                        for approval in items.iter_mut() {
                            if pending_tools.contains(&approval.id) {
                                approval.approve = false;
                                approval.note = Some("iOS 版不支持在项目内运行 Python，已自动拒绝。".into());
                            }
                        }
                    }
                    if let Some(system) = value["messages"][0]["content"].as_str() {
                        value["messages"][0]["content"] = json!(format!(
                            "{system}\n\n当前为 iOS 版：run_python 不可用，不要建议或调用它；批量任务改用 write_file 或直接在回答中给出步骤。"
                        ));
                        mobile_state = Some(value.to_string());
                    }
                }
            } else {
                let prompt = format!(
                    "{}\n\n当前为 iOS 版：run_python 不可用，不要建议或调用它；批量任务改用 write_file 或直接在回答中给出步骤。",
                    system_prompt(root)
                );
                mobile_state = Some(
                    json!({"messages": [{"role": "system", "content": prompt}], "pending": [], "sources": []})
                        .to_string(),
                );
            }
        }
        agent_work(
            &AppHandle,
            root,
            base_url,
            api_key,
            model,
            cse_key,
            cse_cx,
            mobile_state,
            message,
            None,
            approvals,
            mobile_mode,
        )
    }
}

/// 与桌面 main.rs 相同的递归 Markdown 收集范围；派生索引和构建目录不进入全库补标。
fn mobile_collect_md_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if matches!(name.as_str(), ".git" | ".researchfusion" | ".research-hub" | "node_modules" | "target" | "build" | "dist") {
                continue;
            }
            mobile_collect_md_files(&path, out);
        } else if name.ends_with(".md") {
            out.push(path);
        }
    }
}

/// 单篇或全库补全环境标签；直接调用桌面 engine.rs 的最新实现（含 exa→eg 与编号迁移）。
pub(crate) fn mobile_blocks_label_backfill_work(
    root: &str,
    rel: Option<&str>,
) -> Result<engine::LabelBackfillStats, String> {
    let base = proj_abs(root, "")?;
    let mut files = Vec::new();
    if let Some(rel) = rel.filter(|rel| !rel.is_empty()) {
        let path = proj_abs(root, rel)?;
        if !path.is_file() {
            return Err(format!("文件不存在：{rel}"));
        }
        files.push(path);
    } else {
        mobile_collect_md_files(&base, &mut files);
    }
    let mut total = engine::LabelBackfillStats::default();
    for path in files {
        if path.file_name().map(|name| name.to_string_lossy().ends_with(".raw.md")).unwrap_or(false) {
            continue;
        }
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let (new_text, stats) = engine::backfill_block_labels(&text);
        total.labeled += stats.labeled;
        total.auto_labeled += stats.auto_labeled;
        total.already_labeled += stats.already_labeled;
        total.collision += stats.collision;
        total.relabeled += stats.relabeled;
        if new_text != text {
            std::fs::write(&path, new_text)
                .map_err(|error| format!("写回失败（{}）：{error}", path.display()))?;
        }
    }
    Ok(total)
}

fn mobile_is_note_md(rel: &str) -> bool {
    rel.to_lowercase().ends_with(".md") && (rel.starts_with("notes/") || rel.contains("/notes/"))
}

/// 与桌面 proj_write 同口径：文本落盘，notes/ Markdown 同步维护 front matter refs。
/// 返回实际写入内容，便于 Swift 编辑器立即采用机器补全的 refs 行。
pub(crate) fn mobile_text_save_work(root: &str, rel: &str, content: &str) -> Result<String, String> {
    let path = proj_abs(root, rel)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let saved = if mobile_is_note_md(rel) {
        let refs = engine::parse_note_refs(content);
        engine::inject_fm_refs(content, &refs).unwrap_or_else(|| content.to_string())
    } else {
        content.to_string()
    };
    std::fs::write(&path, &saved).map_err(|error| format!("写入失败 {rel}: {error}"))?;
    Ok(saved)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DavRequest {
    url: String,
    user: String,
    pass: String,
}

impl DavRequest {
    fn config(&self) -> dav::DavConfig {
        dav::DavConfig {
            url: self.url.clone(),
            user: self.user.clone(),
            pass: self.pass.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZoteroRequest {
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    webdav_url: String,
    #[serde(default)]
    webdav_user: String,
    #[serde(default)]
    webdav_pass: String,
    /// v0.6.20：在线库列表条件请求缓存文件路径；空串 = 不缓存（行为同旧版）
    #[serde(default)]
    cache_path: String,
    /// v0.6.21：连接诊断日志文件路径；空串 = 不记录
    #[serde(default)]
    log_path: String,
}

impl ZoteroRequest {
    fn config(self) -> zotweb::ZotWebConfig {
        zotweb::cfg_from(
            self.api_key,
            self.user_id,
            self.webdav_url,
            self.webdav_user,
            self.webdav_pass,
        )
    }
}

/// v0.6.21：安装连接日志路径（空串 = 关闭）。日志含每次请求的 URL/状态/耗时/重试，不含 Key。
fn install_zotero_log(log_path: &str) {
    zotweb::set_log_path(if log_path.is_empty() {
        None
    } else {
        Some(std::path::PathBuf::from(log_path))
    });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OxrRequest {
    #[serde(default)]
    oxr_url: String,
    #[serde(default)]
    oxr_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PaddleRequest {
    #[serde(default)]
    url: String,
    #[serde(default)]
    token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LlmRequest {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImageGenRequest {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRequest {
    base_url: String,
    api_key: String,
    model: String,
    #[serde(default)]
    cse_key: String,
    #[serde(default)]
    cse_cx: String,
    state: Option<String>,
    message: Option<String>,
    approvals: Option<Vec<agent::AgentApproval>>,
    #[serde(default = "default_agent_mode")]
    mode: String,
}

fn default_agent_mode() -> String {
    "strict".into()
}

fn string_arg(value: *const c_char) -> Result<String, String> {
    if value.is_null() {
        return Err("收到空字符串指针".into());
    }
    unsafe { CStr::from_ptr(value) }
        .to_str()
        .map(str::to_owned)
        .map_err(|e| e.to_string())
}

fn json_arg<T: DeserializeOwned>(value: *const c_char) -> Result<T, String> {
    let text = string_arg(value)?;
    serde_json::from_str(&text).map_err(|e| format!("请求 JSON 无效：{e}"))
}

fn json_value<T: Serialize>(value: T) -> Result<serde_json::Value, String> {
    serde_json::to_value(value).map_err(|e| format!("结果编码失败：{e}"))
}

fn into_raw(value: Result<serde_json::Value, String>) -> *mut c_char {
    let payload = match value {
        Ok(value) => value,
        Err(error) => json!({ "error": error }),
    };
    CString::new(payload.to_string())
        .unwrap_or_else(|_| CString::new("{\"error\":\"结果包含 NUL 字符\"}").unwrap())
        .into_raw()
}

fn ffi_json<F>(work: F) -> *mut c_char
where
    F: FnOnce() -> Result<serde_json::Value, String>,
{
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
        .unwrap_or_else(|_| Err("共享核心发生内部错误，操作已中止。".into()));
    into_raw(result)
}

#[no_mangle]
pub extern "C" fn rf_search_json(root: *const c_char, query: *const c_char, limit: u32) -> *mut c_char {
    ffi_json(|| {
        // 桌面端同名 async command 是把同步 work 函数放到后台线程；iOS 的 FFI 包装
        // 仍在后台 Task 中调用，因此直接调用 work 版本，不嵌套 runtime。
        let hits = search::index_search_work(string_arg(root)?, string_arg(query)?, limit)?;
        Ok(json!({ "hits": hits }))
    })
}

#[no_mangle]
pub extern "C" fn rf_rebuild_index_json(root: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let stats = search::index_rebuild_work(string_arg(root)?)?;
        Ok(json!({ "files": stats.files, "docs": stats.docs }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IosSmartLitSearchRequest {
    query: String,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    budget: Option<String>,
    #[serde(default)]
    sources: Option<Vec<String>>,
    #[serde(default)]
    llm: Option<litsearch::LlmSearchConfig>,
}

#[no_mangle]
pub extern "C" fn rf_citation_verify_json(references_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let references: Vec<String> = json_arg(references_json)?;
        let result = citation_verify::verify_references(&references)?;
        json_value(result)
    })
}

#[no_mangle]
pub extern "C" fn rf_lit_search_smart_json(request_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: IosSmartLitSearchRequest = json_arg(request_json)?;
        let budget = request.budget.as_deref().unwrap_or("balanced");
        let result = litsearch::search_literature_smart(
            &request.query,
            request.limit.unwrap_or(10),
            budget,
            request.sources.as_deref(),
            request.llm.as_ref(),
        );
        json_value(result)
    })
}

#[no_mangle]
pub extern "C" fn rf_webdav_test_json(config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: DavRequest = json_arg(config_json)?;
        let client = dav::DavClient::new(&request.config())?;
        let entries = client.propfind("")?;
        let values = entries
            .iter()
            .filter(|entry| !entry.href.is_empty())
            .take(50)
            .map(|entry| {
                json!({
                    "href": entry.href,
                    "isDir": entry.is_dir,
                    "size": entry.size,
                    "mtimeMs": entry.mtime_ms,
                })
            })
            .collect::<Vec<_>>();
        Ok(json!({ "entries": values }))
    })
}

#[no_mangle]
pub extern "C" fn rf_webdav_sync_json(root: *const c_char, config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: DavRequest = json_arg(config_json)?;
        let report = davsync::dav_sync_work(&request.config(), &root, None)?;
        json_value(report)
    })
}

#[no_mangle]
pub extern "C" fn rf_webdav_remote_projects_json(config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: DavRequest = json_arg(config_json)?;
        let projects = davsync::mobile_remote_projects_work(&request.config())?;
        Ok(json!({ "projects": projects }))
    })
}

#[no_mangle]
pub extern "C" fn rf_webdav_mirror_preview_json(
    root: *const c_char,
    config_json: *const c_char,
    mode: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: DavRequest = json_arg(config_json)?;
        let mode = string_arg(mode)?;
        let preview = davsync::mobile_mirror_preview_work(&request.config(), &root, &mode)?;
        json_value(preview)
    })
}

#[no_mangle]
pub extern "C" fn rf_webdav_mirror_execute_json(
    root: *const c_char,
    config_json: *const c_char,
    mode: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: DavRequest = json_arg(config_json)?;
        let mode = string_arg(mode)?;
        let report = davsync::mobile_mirror_execute_work(&request.config(), &root, &mode)?;
        json_value(report)
    })
}

#[no_mangle]
pub extern "C" fn rf_settings_upload_json(
    config_json: *const c_char,
    settings_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let request: DavRequest = json_arg(config_json)?;
        let settings = string_arg(settings_json)?;
        let receipt = davsync::mobile_settings_upload_work(&request.config(), &settings)?;
        json_value(receipt)
    })
}

#[no_mangle]
pub extern "C" fn rf_settings_download_json(config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: DavRequest = json_arg(config_json)?;
        davsync::mobile_settings_download_work(&request.config())
    })
}

/// v0.12.39 无感同步：只读检查（不写文件）——给 iOS 返回与桌面 `dav_sync_check` 相同的报告。
#[no_mangle]
pub extern "C" fn rf_webdav_sync_check_json(
    root: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: DavRequest = json_arg(config_json)?;
        let report = davsync::sync_check_work(&request.config(), &root)?;
        json_value(report)
    })
}

/// v0.12.39 无感同步：mode 为 push / pull / auto；auto 处理无歧义方向，
/// hold_paths_json 是未保存编辑的相对路径 JSON 数组（可为空串），这些文件不拉取。
#[no_mangle]
pub extern "C" fn rf_webdav_sync_apply_json(
    root: *const c_char,
    config_json: *const c_char,
    mode: *const c_char,
    hold_paths_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: DavRequest = json_arg(config_json)?;
        let mode = string_arg(mode)?;
        let hold_text = string_arg(hold_paths_json)?;
        let holds: Vec<String> = if hold_text.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&hold_text)
                .map_err(|e| format!("未保存文件列表格式不正确：{e}"))?
        };
        let report = davsync::apply_check_work_holds(&request.config(), &root, &mode, &holds)?;
        json_value(report)
    })
}

/// v0.12.39：iOS 本地 git 初始化（已有仓库则只补配置并返回状态）。
#[no_mangle]
pub extern "C" fn rf_git_init_json(root: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        json_value(ios_git::init_work(&root)?)
    })
}

/// v0.12.39：有改动才提交；message 传空串时使用默认快照消息。
#[no_mangle]
pub extern "C" fn rf_git_snapshot_json(
    root: *const c_char,
    message: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let message = string_arg(message)?;
        let message = if message.trim().is_empty() { None } else { Some(message) };
        json_value(ios_git::snapshot_work(&root, message)?)
    })
}

#[no_mangle]
pub extern "C" fn rf_git_status_json(root: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        json_value(ios_git::status_work(&root)?)
    })
}

#[no_mangle]
pub extern "C" fn rf_zotero_list_json(config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: ZoteroRequest = json_arg(config_json)?;
        // v0.6.20：传了缓存路径就走条件请求（304 时秒开）；空路径保持全量拉取
        let cache_path = request.cache_path.clone();
        let log_path = request.log_path.clone();
        install_zotero_log(&log_path);
        let cfg = request.config();
        let items = if cache_path.is_empty() {
            zotweb::zotero_web_list_work(&cfg)?
        } else {
            zotweb::zotero_web_list_cached_work(&cfg, std::path::Path::new(&cache_path))?
        };
        Ok(json!({ "items": items }))
    })
}

#[no_mangle]
pub extern "C" fn rf_zotero_import_json(
    root: *const c_char,
    config_json: *const c_char,
    key: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: ZoteroRequest = json_arg(config_json)?;
        let key = string_arg(key)?;
        let result = zotweb::zotero_web_import_work(&request.config(), &root, &key)?;
        json_value(result)
    })
}

/// v0.6.14：列出 WebDAV 上 Zotero 备份的附件 zip（不经 Zotero Web API）
#[no_mangle]
pub extern "C" fn rf_zotero_dav_list_json(config_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let request: ZoteroRequest = json_arg(config_json)?;
        let items = zotweb::zotero_dav_list_work(&request.config())?;
        Ok(json!({ "items": items }))
    })
}

/// v0.6.14：从 WebDAV 备份直接导入一条附件 zip（path 来自 rf_zotero_dav_list_json）
#[no_mangle]
pub extern "C" fn rf_zotero_dav_import_json(
    root: *const c_char,
    config_json: *const c_char,
    path: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: ZoteroRequest = json_arg(config_json)?;
        let path = string_arg(path)?;
        let result = zotweb::zotero_dav_import_work(&request.config(), &root, &path)?;
        json_value(result)
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn rf_paddle_ocr_doc_json(
    root: *const c_char,
    pdf_rel: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let pdf_rel = string_arg(pdf_rel)?;
        let config: PaddleRequest = json_arg(config_json)?;
        let result = engine::mobile_paddle_ocr_doc_work(&root, &pdf_rel, &config.url, &config.token)?;
        Ok(json!({ "md": result.md, "json": result.json }))
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn rf_note_proofread_json(
    root: *const c_char,
    pdf_rel: *const c_char,
    ocr_md: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let pdf_rel = string_arg(pdf_rel)?;
        let ocr_md = string_arg(ocr_md)?;
        let config: LlmRequest = json_arg(config_json)?;
        let corrected = engine::mobile_note_proofread_work(
            &AppHandle,
            &root,
            &pdf_rel,
            &ocr_md,
            &config.base_url,
            &config.api_key,
            &config.model,
        )?;
        Ok(json!({ "markdown": corrected }))
    })
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn rf_note_structure_json(
    root: *const c_char,
    md_rel: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let md_rel = string_arg(md_rel)?;
        let config: LlmRequest = json_arg(config_json)?;
        let summary = engine::mobile_note_structure_work(
            &root,
            &md_rel,
            &config.base_url,
            &config.api_key,
            &config.model,
        )?;
        Ok(json!({ "summary": summary }))
    })
}

// ---------- v0.6.0：短标题改名 / @引文查 Zotero / 对话导出 ----------

/// LLM 短标题：失败返回 {"title": null}（调用方回退 # 标题或跳过重命名）
#[no_mangle]
pub extern "C" fn rf_note_title_json(
    root: *const c_char,
    md_rel: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let md_rel = string_arg(md_rel)?;
        let config: LlmRequest = json_arg(config_json)?;
        let title = engine::note_short_title_work(
            &root,
            &md_rel,
            &config.base_url,
            &config.api_key,
            &config.model,
        )?;
        Ok(json!({ "title": title }))
    })
}

/// 笔记目录按「YY-MM-DD-短标题」改名；title_json 为 JSON 字符串或 "null"。
/// 返回 {"rel": 新 md 相对路径} 或 {"rel": null}（无需改名）。
#[no_mangle]
pub extern "C" fn rf_note_rename_dated_json(
    root: *const c_char,
    md_rel: *const c_char,
    title_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let md_rel = string_arg(md_rel)?;
        let raw = string_arg(title_json)?;
        let title: Option<String> = serde_json::from_str(&raw).unwrap_or(None);
        let rel = engine::note_dir_dated_rename_work(&root, &md_rel, title.as_deref())?;
        Ok(json!({ "rel": rel }))
    })
}

/// @引文查 Zotero（Web API，与桌面 v0.11.57 悬停查询同口径）：
/// 返回 {"item": ZoteroItem} 或 {"item": null}（未命中）。
#[no_mangle]
pub extern "C" fn rf_zotero_lookup_json(
    config_json: *const c_char,
    slug: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let request: ZoteroRequest = json_arg(config_json)?;
        let slug = string_arg(slug)?;
        install_zotero_log(&request.log_path);
        let item = zotweb::zotero_web_lookup_work(&request.config(), &slug)?;
        Ok(json!({ "item": item }))
    })
}

#[no_mangle]
pub extern "C" fn rf_text_save_json(
    root: *const c_char,
    rel: *const c_char,
    content: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let content = string_arg(content)?;
        let saved = mobile_text_save_work(&root, &rel, &content)?;
        Ok(json!({ "content": saved }))
    })
}

#[no_mangle]
pub extern "C" fn rf_blocks_label_backfill_json(
    root: *const c_char,
    rel: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let stats = mobile_blocks_label_backfill_work(&root, Some(&rel))?;
        Ok(json!({
            "labeled": stats.labeled,
            "autoLabeled": stats.auto_labeled,
            "alreadyLabeled": stats.already_labeled,
            "collision": stats.collision,
            "relabeled": stats.relabeled,
        }))
    })
}

#[no_mangle]
pub extern "C" fn rf_cover_save_base64_json(root: *const c_char, data_url: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let data = string_arg(data_url)?;
        let rel = imaging::cover_set_data_url(&root, &data)?;
        Ok(json!({ "rel": rel }))
    })
}

#[no_mangle]
pub extern "C" fn rf_cover_clear_json(root: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        imaging::cover_clear(&root)?;
        Ok(json!({ "ok": true }))
    })
}

#[no_mangle]
pub extern "C" fn rf_cover_generate_ai_json(
    root: *const c_char,
    config_json: *const c_char,
    prompt: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let config: ImageGenRequest = json_arg(config_json)?;
        let prompt = string_arg(prompt)?;
        let rel = imaging::cover_generate_ai(
            &root,
            &config.base_url,
            &config.api_key,
            &config.model,
            &prompt,
        )?;
        Ok(json!({ "rel": rel }))
    })
}

#[no_mangle]
pub extern "C" fn rf_pdf_convert_json(
    root: *const c_char,
    rel: *const c_char,
    config_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let request: OxrRequest = json_arg(config_json)?;
        let result = engine::mobile_pdf_convert_oxr(&root, &rel, &request.oxr_url, &request.oxr_key)?;
        json_value(result)
    })
}

#[no_mangle]
pub extern "C" fn rf_agent_chat_json(root: *const c_char, request_json: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let request: AgentRequest = json_arg(request_json)?;
        let response = agent::mobile_agent_work(
            &root,
            &request.base_url,
            &request.api_key,
            &request.model,
            &request.cse_key,
            &request.cse_cx,
            request.state,
            request.message,
            request.approvals,
            &request.mode,
        )?;
        json_value(response)
    })
}

#[no_mangle]
pub extern "C" fn rf_note_drawer_json(root: *const c_char, rel: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        noteindex::note_drawer(&root, &rel)
    })
}

/// v0.13.13：迁移旧 `_research/` 到 `.research/`；返回 `{"migrated": bool}`。
#[no_mangle]
pub extern "C" fn rf_migrate_research_dir_json(root: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let moved = research_dir::migrate_legacy_research(&root)?;
        json_value(serde_json::json!({ "migrated": moved }))
    })
}

#[no_mangle]
pub extern "C" fn rf_paragraph_note_add_json(
    root: *const c_char,
    rel: *const c_char,
    anchor: *const c_char,
    quote: *const c_char,
    comment: *const c_char,
    note_rel: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let anchor = string_arg(anchor)?;
        let quote = string_arg(quote)?;
        let comment = string_arg(comment)?;
        let note_rel = if note_rel.is_null() { None } else { Some(string_arg(note_rel)?) };
        let result = noteindex::paragraph_note_add(root, rel, anchor, quote, comment, note_rel)?;
        json_value(result)
    })
}

#[no_mangle]
pub extern "C" fn rf_highlights_json(root: *const c_char, rel: *const c_char) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        noteindex::load_highlights(&root, &rel)
    })
}

#[no_mangle]
pub extern "C" fn rf_add_highlight_json(
    root: *const c_char,
    rel: *const c_char,
    quote: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let quote = string_arg(quote)?;
        noteindex::add_highlight(&root, &rel, &quote)
    })
}

#[no_mangle]
pub extern "C" fn rf_add_highlight_color_json(
    root: *const c_char,
    rel: *const c_char,
    quote: *const c_char,
    color: *const c_char,
    locator_json: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let quote = string_arg(quote)?;
        let color = string_arg(color)?;
        let locator = if locator_json.is_null() {
            None
        } else {
            Some(string_arg(locator_json)?)
        };
        noteindex::add_highlight_color(&root, &rel, &quote, &color, locator.as_deref())
    })
}

#[no_mangle]
pub extern "C" fn rf_set_highlight_color_json(
    root: *const c_char,
    rel: *const c_char,
    quote: *const c_char,
    color: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let quote = string_arg(quote)?;
        let color = string_arg(color)?;
        noteindex::set_highlight_color(&root, &rel, &quote, &color)
    })
}

#[no_mangle]
pub extern "C" fn rf_remove_highlight_json(
    root: *const c_char,
    rel: *const c_char,
    quote: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let quote = string_arg(quote)?;
        noteindex::remove_highlight(&root, &rel, &quote)
    })
}

#[no_mangle]
pub extern "C" fn rf_proposal_decide_json(
    root: *const c_char,
    id: *const c_char,
    accept: i32,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let id = string_arg(id)?;
        let proposal = proposals::decide_proposal(&root, &id, accept != 0)?;
        json_value(proposal)
    })
}

/// iPad Proof Audit：共享桌面端 audit/templates/refanchor/proposals 算法，
/// 生成「待审报告提案」而不是直接写到 notes/。
fn mobile_proof_audit_work(
    root: &str,
    rel: &str,
    focus: Option<&str>,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<proposals::Proposal, String> {
    if rel.trim().is_empty() {
        return Err("请先打开一篇论文再开始证明体检".into());
    }
    let md = std::fs::read_to_string(proj_abs(root, rel)?)
        .map_err(|e| format!("读取论文失败：{e}"))?;
    if md.trim().is_empty() {
        return Err("论文正文为空，无法做证明体检".into());
    }
    let token = jobs::begin(root, "proof-audit", rel, "proof-audit")?;
    jobs::update(&token, "auditing", 0, 0, "正在逐维度审查论文（Proof Audit）…");
    let work = (|| -> Result<proposals::Proposal, String> {
        let messages = audit::build_messages(rel, &md, focus);
        let reply = engine::openai_chat(base_url, api_key, model, messages, 32768)?.0;
        let sources: Vec<refanchor::EvidenceRef> = audit::collect_sources(rel, &md)
            .into_iter()
            .map(|s| s.evidence)
            .collect();
        let report = audit::finalize_report(&reply, &sources);
        let target_rel = audit::report_rel(rel);
        let target_abs = proj_abs(root, &target_rel)?;
        let before = std::fs::read_to_string(&target_abs).unwrap_or_default();
        proposals::create_proposal(
            root,
            "proof-audit",
            &target_rel,
            &before,
            &report,
            sources,
            Some(model.to_string()),
            None,
        )
    })();
    match work {
        Ok(proposal) => {
            jobs::complete(&token);
            Ok(proposal)
        }
        Err(e) => {
            jobs::fail(&token, &e);
            Err(e)
        }
    }
}

#[no_mangle]
pub extern "C" fn rf_proof_audit_json(
    root: *const c_char,
    rel: *const c_char,
    focus: *const c_char,
    base_url: *const c_char,
    api_key: *const c_char,
    model: *const c_char,
) -> *mut c_char {
    ffi_json(|| {
        let root = string_arg(root)?;
        let rel = string_arg(rel)?;
        let focus = if focus.is_null() { None } else { Some(string_arg(focus)?) };
        let base_url = string_arg(base_url)?;
        let api_key = string_arg(api_key)?;
        let model = string_arg(model)?;
        let proposal = mobile_proof_audit_work(
            &root,
            &rel,
            focus.as_deref(),
            &base_url,
            &api_key,
            &model,
        )?;
        json_value(proposal)
    })
}

#[no_mangle]
pub extern "C" fn rf_free_string(value: *mut c_char) {
    if !value.is_null() {
        unsafe { drop(CString::from_raw(value)) };
    }
}

#[cfg(test)]
mod mobile_tests {
    use super::*;
    use std::fs;

    #[test]
    fn ffi_search_roundtrip_and_free() {
        let root = std::env::temp_dir().join(format!("rf-mobile-ffi-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::write(root.join("notes/test.md"), "微分流形中的 Stokes 定理").unwrap();
        let root_c = CString::new(root.display().to_string()).unwrap();
        let query = CString::new("Stokes").unwrap();
        let pointer = rf_search_json(root_c.as_ptr(), query.as_ptr(), 20);
        let text = unsafe { CStr::from_ptr(pointer) }.to_str().unwrap();
        assert!(text.contains("Stokes"), "{text}");
        assert!(text.contains("notes/test.md"), "{text}");
        rf_free_string(pointer);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ffi_reports_instead_of_panicking() {
        let root = CString::new("/definitely/not/a/researchfusion/project").unwrap();
        let query = CString::new("test").unwrap();
        let pointer = rf_search_json(root.as_ptr(), query.as_ptr(), 20);
        let text = unsafe { CStr::from_ptr(pointer) }.to_str().unwrap();
        assert!(text.contains("error"), "{text}");
        rf_free_string(pointer);
    }

    #[test]
    fn invalid_service_json_is_an_error_not_a_crash() {
        let invalid = CString::new("not-json").unwrap();
        let pointer = rf_webdav_test_json(invalid.as_ptr());
        let text = unsafe { CStr::from_ptr(pointer) }.to_str().unwrap();
        assert!(text.contains("请求 JSON 无效"), "{text}");
        assert!(!text.contains("pass"), "错误不得回显配置");
        rf_free_string(pointer);
    }

    #[test]
    fn zotero_slug_matches_desktop_rules() {
        let creators = vec![("Smith".into(), "Ann".into()), ("Young".into(), "Bo".into())];
        assert_eq!(author_slug_part(&creators), "smithyoung");
        assert_eq!(
            lit_slug("smithyoung", "2026", "Nonlocal Hamiltonians: A Survey", None),
            "smithyoung2026-nonlocal-hamiltonians"
        );
    }

    /// v0.6.0：笔记目录「YY-MM-DD-短标题」改名——目录迁移 + front matter image: 路径回写
    #[test]
    fn note_dated_rename_moves_dir_and_rewrites_image() {
        let root = std::env::temp_dir().join(format!("rf-dated-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("notes/扫描 12-08 10-00-00");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("note.md"),
            "---\ntitle: 测试\nimage: notes/扫描 12-08 10-00-00/note.pdf\nocr: paddleocr\n---\n\n# 谱理论笔记\n\n正文\n",
        )
        .unwrap();
        let new_rel = engine::note_dir_dated_rename_work(
            root.to_str().unwrap(),
            "notes/扫描 12-08 10-00-00/note.md",
            Some("Spectral Theory Notes"),
        )
        .unwrap()
        .expect("应返回新路径");
        let new_dir = new_rel.rsplit_once('/').unwrap().0;
        assert!(new_dir.starts_with("notes/"), "unexpected: {new_rel}");
        let name = &new_dir["notes/".len()..];
        assert!(
            name.len() > "00-00-00-".len()
                && name[..8].chars().enumerate().all(|(i, c)| {
                    c.is_ascii_digit() || (i == 2 || i == 5) && c == '-'
                })
                && name[8..] == *"-spectral-theory-notes",
            "unexpected dir name: {name}"
        );
        let text = std::fs::read_to_string(root.join(&new_rel)).unwrap();
        assert!(
            text.contains(&format!("image: {new_dir}/note.pdf")),
            "{text}"
        );
        assert!(!root.join("notes/扫描 12-08 10-00-00").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn mobile_text_save_mirrors_block_refs_into_front_matter() {
        let root = std::env::temp_dir().join(format!("rf-mobile-save-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("notes/demo")).unwrap();
        let source = "---\ntitle: 测试\n---\n\n@DEMO1984 的 [@thm:main] 与 [@cor]，另见 [@other#eg:2]。\n";
        let saved = mobile_text_save_work(
            root.to_str().unwrap(),
            "notes/demo/note.md",
            source,
        )
        .unwrap();
        assert!(saved.contains("refs: [\"@demo1984\", \"@demo1984#cor:cor\", \"@demo1984#thm:main\", \"@other#eg:2\"]"), "{saved}");
        assert!(!saved.contains("\"@thm\""), "{saved}");
        assert_eq!(fs::read_to_string(root.join("notes/demo/note.md")).unwrap(), saved);
        let twice = mobile_text_save_work(root.to_str().unwrap(), "notes/demo/note.md", &saved).unwrap();
        assert_eq!(twice, saved, "refs 同步必须幂等");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn mobile_backfill_migrates_legacy_example_and_is_idempotent() {
        let root = std::env::temp_dir().join(format!("rf-mobile-backfill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("literature/demo")).unwrap();
        let rel = "literature/demo/paper.md";
        let source = "Example. First example {#exa}\n\nSee [@exa] and @exa, not exa:1.\n\nDefinitions. 1. A general bracket is\n\nbody\n\nRemark. A closing observation {#rem}\n";
        fs::write(root.join(rel), source).unwrap();
        fs::write(root.join("literature/demo/paper.raw.md"), "Theorem 1. Raw snapshot\n").unwrap();
        let first = mobile_blocks_label_backfill_work(root.to_str().unwrap(), Some(rel)).unwrap();
        assert!(first.labeled > 0 || first.relabeled > 0);
        let once = fs::read_to_string(root.join(rel)).unwrap();
        assert!(once.contains("Example. First example {#eg:1}"), "{once}");
        assert!(once.contains("Definitions. 1. A general bracket is {#def:1}"), "{once}");
        assert!(once.contains("{#rem:1}"), "{once}");
        assert!(once.contains("See [@eg:1] and @eg:1, not exa:1."), "{once}");
        assert!(!once.contains("{#exa"), "{once}");
        assert_eq!(fs::read_to_string(root.join("literature/demo/paper.raw.md")).unwrap(), "Theorem 1. Raw snapshot\n");
        let second = mobile_blocks_label_backfill_work(root.to_str().unwrap(), Some(rel)).unwrap();
        assert_eq!(second.labeled, 0);
        assert_eq!(second.relabeled, 0);
        assert_eq!(fs::read_to_string(root.join(rel)).unwrap(), once);
        let _ = fs::remove_dir_all(root);
    }
}
