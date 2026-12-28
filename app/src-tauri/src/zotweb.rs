//! v0.10.67 Zotero Web API 数据源（iPad/无本地库场景；桌面同样可用）
//! 元数据走 api.zotero.org（只依赖同步到官网的条目信息）；全文按用户设置走 WebDAV：
//! 用户 Zotero 附件不同步官网、全文在坚果云 WebDAV 上，布局 zotero/<userID>/<附件key>.zip。
//! 与本地 sqlite 数据源（main.rs zotero_list/zotero_import）同构：上层 @ 补全/导入流程不变。

use serde::Deserialize;
use std::io::Read;

use crate::dav::{DavClient, DavConfig};
use crate::{author_slug_part, ImportResult, ZoteroItem};

#[derive(Clone, Debug)]
pub struct ZotWebConfig {
    pub api_key: String,
    pub user_id: String, // 可为空 → 首次调用解析
    pub webdav: DavConfig,
    /// 测试用覆盖；正常使用走 cfg_from() 的默认 api.zotero.org
    pub api_base: String,
}

#[derive(Deserialize)]
struct KeyInfo {
    #[serde(rename = "userID")]
    user_id: Option<u64>,
}

fn api_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))
}

fn resolve_user_id(cfg: &ZotWebConfig, client: &reqwest::blocking::Client) -> Result<String, String> {
    let uid = cfg.user_id.trim().to_string();
    // v0.11.86：Zotero API 的 /users/{id} 只接受数字 userID。
    // 设置里误填邮箱或用户名（如 tigertooth4@gmail.com）时服务端返回 400 Invalid user ID，
    // 此时与留空一样，改用 API Key 调 /keys/{key} 自动解析出数字 userID。
    if !uid.is_empty() && uid.chars().all(|c| c.is_ascii_digit()) {
        return Ok(uid);
    }
    let key = cfg.api_key.trim();
    if key.is_empty() {
        return Err("Zotero API Key 为空：请在 设置 → 通用 填写（zotero.org → Settings → Feeds/API）".into());
    }
    let resp = client
        .get(format!("{}/keys/{key}", cfg.api_base))
        .header("Zotero-API-Version", "3")
        .send()
        .map_err(|e| format!("Zotero API 请求失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        // v0.6.20：403 给可操作提示（Key 被吊销/未授权读权限时常见）
        return Err(zot_err(status.as_u16(), "/keys/{key}", &body));
    }
    let info: KeyInfo = serde_json::from_str(&body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))?;
    info.user_id
        .map(|u| u.to_string())
        .ok_or_else(|| "Zotero API 响应缺少 userID".to_string())
}

/// v0.6.21：连接诊断日志。路径由调用方（iOS FFI）设置；未设置时完全不写盘。
/// 记录每次请求的 URL、状态码、耗时、重试与缓存命中事件，供排障（如分页中途 502）。
/// 文件超 512 KB 时截断保留尾部 128 KB，避免无限增长。日志不含 API Key。
static LOG_PATH: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

pub(crate) fn set_log_path(path: Option<std::path::PathBuf>) {
    *LOG_PATH.lock().unwrap() = path;
}

pub(crate) fn log_event(msg: &str) {
    let path = LOG_PATH.lock().unwrap().clone();
    let Some(path) = path else { return };
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 512 * 1024 {
            if let Ok(bytes) = std::fs::read(&path) {
                let keep = &bytes[bytes.len().saturating_sub(128 * 1024)..];
                let tail = String::from_utf8_lossy(keep);
                let _ = std::fs::write(&path, format!("……（早期日志已截断）……\n{tail}"));
            }
        }
    }
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let stamp = chrono::Local::now().format("%m-%d %H:%M:%S");
    let line = format!("[{stamp}] {msg}\n");
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = f.write_all(line.as_bytes());
    }
}

/// v0.6.21：底层 GET——条件请求头 + 限流/服务端错误退避 + 连接日志。
/// 429（Too Many Requests）与 5xx（如 502 Bad Gateway 临时网关故障）按 Retry-After
/// 退避重试（最多 2 次，缺省等待 2s/4s，单次封顶 8 秒）；
/// v0.6.22：分页拉取按官方建议的并发上限 4 路并行（见 fetch_all_cond），其余请求串行。
struct ZotRaw {
    status: u16,
    /// Last-Modified-Version 响应头（多对象请求才有）
    version: Option<u64>,
    /// Total-Results 响应头（多对象请求才有）——v0.6.22 用于预知总页数、并行拉取剩余页
    total: Option<u64>,
    body: String,
}

fn zot_get_raw(
    client: &reqwest::blocking::Client,
    api_key: &str,
    url: &str,
    if_version: Option<u64>,
) -> Result<ZotRaw, String> {
    let mut attempt = 0;
    loop {
        let mut req = client
            .get(url)
            .header("Zotero-API-Version", "3")
            .header("Authorization", format!("Bearer {api_key}"));
        if let Some(v) = if_version {
            req = req.header("If-Modified-Since-Version", v.to_string());
        }
        log_event(&format!(
            "→ GET {url}{}",
            if_version.map(|v| format!("（条件版本 {v}）")).unwrap_or_default()
        ));
        let t0 = std::time::Instant::now();
        let resp = match req.send() {
            Ok(r) => r,
            Err(e) => {
                log_event(&format!("✗ 请求失败（{}ms）：{e}", t0.elapsed().as_millis()));
                return Err(format!("Zotero API 请求失败：{e}"));
            }
        };
        let status = resp.status();
        // 429 限流与 5xx 服务端临时故障（如 502 网关错误）都值得退避重试
        if (status.as_u16() == 429 || status.is_server_error()) && attempt < 2 {
            let wait = resp
                .headers()
                .get("Retry-After")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(2 * (attempt + 1))
                .min(8);
            log_event(&format!(
                "… HTTP {}（{}ms），{wait} 秒后重试（第 {} 次）",
                status.as_u16(),
                t0.elapsed().as_millis(),
                attempt + 1
            ));
            std::thread::sleep(std::time::Duration::from_secs(wait));
            attempt += 1;
            continue;
        }
        let version = resp
            .headers()
            .get("Last-Modified-Version")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok());
        let total = resp
            .headers()
            .get("Total-Results")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<u64>().ok());
        let body = resp.text().unwrap_or_default();
        log_event(&format!(
            "← {} {url}（{}ms{}）",
            status.as_u16(),
            t0.elapsed().as_millis(),
            version.map(|v| format!("，库版本 {v}")).unwrap_or_default()
        ));
        return Ok(ZotRaw { status: status.as_u16(), version, total, body });
    }
}

/// v0.6.21：HTML 错误页（如 nginx 的 502 页）只提取 <title>，不把整段标签倒进错误文案
fn html_title(body: &str) -> Option<String> {
    let t = body.trim();
    if !t.starts_with('<') {
        return None;
    }
    let a = t.find("<title>")?;
    let b = t.find("</title>")?;
    let title = t[a + 7..b].trim();
    if title.is_empty() { None } else { Some(title.to_string()) }
}

/// 错误响应摘要：HTML 取 title，否则截断 300 字符
fn summarize_body(body: &str) -> String {
    if let Some(t) = html_title(body) {
        return t;
    }
    let t = body.trim();
    if t.starts_with('<') {
        return "（服务器返回 HTML 错误页）".to_string();
    }
    t.chars().take(300).collect()
}

/// v0.6.20：统一错误文案——403/429 给出可操作的中文提示；v0.6.21：5xx 去除原始 HTML
fn zot_err(status: u16, url: &str, body: &str) -> String {
    match status {
        403 => "Zotero API Key 无效或没有读取权限（HTTP 403）：请到 zotero.org → Settings → Feeds/API 检查 Key 是否仍有效、是否勾选读取权限".to_string(),
        429 => "Zotero API 请求过于频繁（HTTP 429），重试后仍被限流：请稍等片刻再下拉刷新".to_string(),
        500..=599 => {
            let detail = html_title(body).map(|t| format!(" {t}")).unwrap_or_default();
            format!("Zotero 服务器暂时故障（HTTP {status}{detail}）：已自动重试仍未恢复，这是 zotero.org 的服务端问题，请稍后下拉刷新重试")
        }
        _ => format!(
            "Zotero API HTTP {status}（{url}）：{}",
            summarize_body(body)
        ),
    }
}

fn zot_get(client: &reqwest::blocking::Client, api_key: &str, url: &str) -> Result<serde_json::Value, String> {
    let raw = zot_get_raw(client, api_key, url, None)?;
    if !(200..300).contains(&raw.status) {
        return Err(zot_err(raw.status, url, &raw.body));
    }
    serde_json::from_str(&raw.body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))
}

/// v0.6.20：分页拉取某查询的全部条目（limit 100 / 页）。
/// if_version 存在时首页带 If-Modified-Since-Version；库未变化（首页 304）返回 NotModified。
/// v0.6.22：首页满 100 条且响应带 Total-Results 时，剩余页按官方建议的并发上限 4 路并行拉取
/// （大库全量从几十秒压到约 1/4）；服务器不给 Total-Results（精简代理等）则退回串行逐页。
enum FetchAll {
    NotModified,
    Fetched(Vec<serde_json::Value>, Option<u64>),
}

/// 拉单页（第 pg 页，start = pg*100）——供串行回退与并行线程共用（参数均为可跨线程共享的引用）
fn fetch_page(
    client: &reqwest::blocking::Client,
    api_key: &str,
    base: &str,
    pg: usize,
) -> Result<Vec<serde_json::Value>, String> {
    let url = format!("{base}&start={}&limit=100", pg * 100);
    let raw = zot_get_raw(client, api_key, &url, None)?;
    if !(200..300).contains(&raw.status) {
        log_event(&format!("✗ 分页在 start={} 处失败（HTTP {}）", pg * 100, raw.status));
        return Err(zot_err(raw.status, &url, &raw.body));
    }
    let page: serde_json::Value =
        serde_json::from_str(&raw.body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))?;
    let arr = page.as_array().ok_or("Zotero API 返回不是数组")?;
    Ok(arr.clone())
}

fn fetch_all_cond(
    client: &reqwest::blocking::Client,
    api_key: &str,
    base: &str,
    if_version: Option<u64>,
) -> Result<FetchAll, String> {
    // 首页：带条件版本头；读 Total-Results 决定后续页并行还是串行
    let url0 = format!("{base}&start=0&limit=100");
    let raw0 = zot_get_raw(client, api_key, &url0, if_version)?;
    if raw0.status == 304 {
        log_event("库未变化（304），本次不再下载，直接使用缓存");
        return Ok(FetchAll::NotModified);
    }
    if !(200..300).contains(&raw0.status) {
        log_event(&format!("✗ 分页首页失败（HTTP {}）", raw0.status));
        return Err(zot_err(raw0.status, &url0, &raw0.body));
    }
    let version = raw0.version;
    let page0: serde_json::Value =
        serde_json::from_str(&raw0.body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))?;
    let arr0 = page0.as_array().ok_or("Zotero API 返回不是数组")?.clone();
    let mut out = arr0;
    if out.len() < 100 {
        log_event(&format!("分页拉取完成：共 {} 条（1 页）", out.len()));
        return Ok(FetchAll::Fetched(out, version));
    }
    match raw0.total {
        Some(total) if total > 100 => {
            let total = total as usize;
            if total > 50_000 {
                return Err("Zotero 库条目超过 50000，分页中止（请联系维护者分批）".into());
            }
            let pages = (total + 99) / 100; // 含首页
            log_event(&format!("首页已得，共约 {total} 条（{pages} 页），剩余页 4 路并行拉取"));
            // slots[i] = 第 i+1 页的结果；按 4 页一批起线程，批内并发、批间顺序（并发量恒 ≤ 4）
            let mut slots: Vec<Option<Vec<serde_json::Value>>> = (0..pages - 1).map(|_| None).collect();
            let mut first_err: Option<String> = None;
            let mut p = 1usize;
            while p < pages {
                let end = (p + 4).min(pages);
                let cell = &mut slots[p - 1..end - 1];
                std::thread::scope(|s| {
                    let handles: Vec<_> = (p..end)
                        .map(|pg| s.spawn(move || fetch_page(client, api_key, base, pg)))
                        .collect();
                    for (i, h) in handles.into_iter().enumerate() {
                        match h.join() {
                            Ok(Ok(items)) => cell[i] = Some(items),
                            Ok(Err(e)) => {
                                if first_err.is_none() {
                                    first_err = Some(e);
                                }
                            }
                            Err(_) => {
                                if first_err.is_none() {
                                    first_err = Some("分页线程异常退出".to_string());
                                }
                            }
                        }
                    }
                });
                if first_err.is_some() {
                    break;
                }
                p = end;
            }
            if let Some(e) = first_err {
                return Err(e);
            }
            for slot in slots {
                out.extend(slot.unwrap_or_default());
            }
            log_event(&format!("分页拉取完成：共 {} 条（{pages} 页，4 路并行）", out.len()));
        }
        _ => {
            // 无 Total-Results 的串行回退：拉满 100 条就继续下一页
            let mut start = 100usize;
            loop {
                let items = fetch_page(client, api_key, base, start / 100)?;
                let n = items.len();
                out.extend(items);
                if n < 100 {
                    break;
                }
                start += 100;
                if start > 50_000 {
                    return Err("Zotero 库条目超过 50000，分页中止（请联系维护者分批）".into());
                }
            }
            log_event(&format!("分页拉取完成：共 {} 条（{} 页，串行）", out.len(), start / 100 + 1));
        }
    }
    Ok(FetchAll::Fetched(out, version))
}

/// 分页拉取某查询的全部条目（limit 100 / 页）
fn fetch_all(client: &reqwest::blocking::Client, api_key: &str, base: &str) -> Result<Vec<serde_json::Value>, String> {
    match fetch_all_cond(client, api_key, base, None)? {
        FetchAll::Fetched(items, _) => Ok(items),
        FetchAll::NotModified => unreachable!("不带条件版本号不会收到 304"),
    }
}

fn year_of(date: &str) -> String {
    date.split(|c: char| !c.is_ascii_digit())
        .find(|s| s.len() == 4)
        .map(|s| {
            let y: u32 = s.parse().unwrap_or(0);
            if (1400..=2100).contains(&y) {
                s.to_string()
            } else {
                String::new()
            }
        })
        .unwrap_or_default()
}

fn creators_str(data: &serde_json::Value) -> String {
    data["creators"]
        .as_array()
        .map(|cs| {
            cs.iter()
                .filter(|c| {
                    c["creatorType"]
                        .as_str()
                        .map(|t| t == "author" || t == "editor")
                        .unwrap_or(false)
                })
                .map(|c| {
                    let last = c["lastName"].as_str().unwrap_or("");
                    let first = c["firstName"].as_str().unwrap_or("");
                    if first.is_empty() {
                        last.to_string()
                    } else {
                        format!("{last}, {first}")
                    }
                })
                .collect::<Vec<_>>()
                .join("; ")
        })
        .unwrap_or_default()
}

fn creators_pairs(data: &serde_json::Value) -> Vec<(String, String)> {
    data["creators"]
        .as_array()
        .map(|cs| {
            cs.iter()
                .filter(|c| {
                    c["creatorType"]
                        .as_str()
                        .map(|t| t == "author" || t == "editor")
                        .unwrap_or(false)
                })
                .map(|c| {
                    (
                        c["lastName"].as_str().unwrap_or("").to_string(),
                        c["firstName"].as_str().unwrap_or("").to_string(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// v0.6.19：出处名——期刊论文取 publicationTitle，会议论文退 proceedingsTitle，书章退 bookTitle
fn journal_of(data: &serde_json::Value) -> String {
    for k in ["publicationTitle", "proceedingsTitle", "bookTitle"] {
        if let Some(s) = data[k].as_str() {
            let s = s.trim();
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

/// v0.6.20：列表构建与获取分离——附件表 + 顶层条目表 → ZoteroItem 列表。
/// 纯函数：缓存命中（304）时用缓存的原始响应直接构建，不必走网络。
fn build_items_from_raw(atts: &[serde_json::Value], tops: &[serde_json::Value]) -> Vec<ZoteroItem> {
    // 附件：parentItem → (pdf key, filename)
    let mut pdf_of: std::collections::HashMap<String, (String, String)> = std::collections::HashMap::new();
    for att in atts {
        let Some(parent) = att["data"]["parentItem"].as_str().map(|s| s.to_string()) else { continue };
        if att["data"]["contentType"].as_str() != Some("application/pdf") {
            continue;
        }
        let key = att["key"].as_str().unwrap_or("").to_string();
        let name = att["data"]["filename"].as_str().unwrap_or("paper.pdf").to_string();
        pdf_of.insert(parent, (key, name));
    }
    let mut out = Vec::new();
    for it in tops {
        let data = &it["data"];
        let key = it["key"].as_str().unwrap_or("").to_string();
        if key.is_empty() {
            continue;
        }
        let (pdf_key, pdf_name) = pdf_of
            .get(&key)
            .map(|(k, n)| (Some(k.clone()), Some(n.clone())))
            .unwrap_or((None, None));
        out.push(ZoteroItem {
            key,
            title: data["title"].as_str().unwrap_or("（无标题）").to_string(),
            year: data["date"].as_str().map(year_of).unwrap_or_default(),
            creators: creators_str(data),
            item_type: data["itemType"].as_str().unwrap_or("").to_string(),
            pdf_key,
            pdf_name,
            publication_title: journal_of(data),
            doi: data["DOI"].as_str().unwrap_or("").to_string(),
        });
    }
    out
}

/// 列条目：顶层条目（排除附件/笔记）+ 附件子查询拼出 PDF key/文件名
pub(crate) fn zotero_web_list_work(cfg: &ZotWebConfig) -> Result<Vec<ZoteroItem>, String> {
    let client = api_client()?;
    let uid = resolve_user_id(cfg, &client)?;
    let base = format!("{}/users/{uid}/items?format=json", cfg.api_base);
    // v0.6.22：include=data 裁掉 meta/links 等字段（构建列表只用 key 与 data），减小大库传输量
    let atts = fetch_all(&client, &cfg.api_key, &format!("{base}&itemType=attachment&include=data"))?;
    // v0.6.23：顶层查询只带 `-attachment`——Zotero 服务器不接受 `||` 连接多个否定 itemType
    //（`itemType=-attachment || -note` 报 400 Invalid itemType '-note'）；笔记等子条目客户端剔除。
    let mut tops = fetch_all(&client, &cfg.api_key, &format!("{base}&itemType=-attachment&include=data"))?;
    drop_child_items(&mut tops);
    Ok(build_items_from_raw(&atts, &tops))
}

/// v0.6.20 / iOS：在线库列表缓存。
/// 缓存文件存两路原始响应 + 库版本号（Last-Modified-Version）。
/// v0.6.22 起缓存路径改用 ?since= 增量同步：只拉上次缓存版本之后修改过的条目 + /deleted 删除清单，
/// 本地按 key 合并——库没变时三个小请求即确认，变了也只传变化条目（日常增量从全量几十秒压到一两秒）；
/// 缓存读失败、增量请求失败（如缓存版本过旧，/deleted 只保留约 30 天）一律回退全量拉取，绝不影响正确性。
/// （fetch_all_cond 的条件请求头/304 机制保留备用，缓存路径不再使用。）
#[allow(dead_code)] // 增量缓存路径仅 iOS FFI 使用，桌面二进制无调用
#[derive(serde::Serialize, serde::Deserialize)]
struct ZotListCache {
    version: u64,
    attachments: Vec<serde_json::Value>,
    toplevel: Vec<serde_json::Value>,
    /// v0.6.23：两段式落盘的完整性标记——附件路先写 complete=false 的半成品（顶层路失败时
    /// 重试不必重下大附件表），顶层路补齐才 true；旧缓存（v0.6.20～0.6.22）无此字段按完整处理
    #[serde(default = "default_cache_complete")]
    complete: bool,
}

fn default_cache_complete() -> bool {
    true
}

/// v0.6.22：增量拉取——只取指定库版本之后修改过的条目（分页/并行复用 fetch_all_cond；since 请求不带条件头）
#[allow(dead_code)]
fn fetch_since(
    client: &reqwest::blocking::Client,
    api_key: &str,
    base: &str,
    since: u64,
) -> Result<(Vec<serde_json::Value>, Option<u64>), String> {
    match fetch_all_cond(client, api_key, &format!("{base}&since={since}"), None)? {
        FetchAll::Fetched(v, ver) => Ok((v, ver)),
        FetchAll::NotModified => unreachable!("不带条件版本号不会收到 304"),
    }
}

/// v0.6.22：since 版本之后被删除的条目 key 列表（/deleted 响应很小，只有 key 数组）
#[allow(dead_code)]
fn fetch_deleted_keys(
    client: &reqwest::blocking::Client,
    api_key: &str,
    api_base: &str,
    uid: &str,
    since: u64,
) -> Result<Vec<String>, String> {
    let url = format!("{api_base}/users/{uid}/deleted?since={since}");
    let raw = zot_get_raw(client, api_key, &url, None)?;
    if !(200..300).contains(&raw.status) {
        return Err(zot_err(raw.status, &url, &raw.body));
    }
    let json: serde_json::Value =
        serde_json::from_str(&raw.body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))?;
    Ok(json["items"]
        .as_array()
        .map(|a| a.iter().filter_map(|k| k.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default())
}

/// v0.6.23：剔除子条目（带 parentItem 的附件/笔记）——顶层查询只带 `-attachment` 即可，
/// 笔记等其余子条目由客户端过滤（Zotero 服务器不接受 `||` 连接多个否定 itemType，
/// 实测 `itemType=-attachment || -note` 报 400 Invalid itemType '-note'）
fn drop_child_items(items: &mut Vec<serde_json::Value>) {
    items.retain(|it| it["data"]["parentItem"].is_null());
}

/// v0.6.22：增量合并——先按键从两路缓存数组剔除（删除清单 ∪ 两路增量 key，
/// 一并剔除增量 key 是兼容条目类型在附件/顶层间迁移的极端情形），再把增量归回来路数组。
#[allow(dead_code)]
fn merge_delta(
    attachments: &mut Vec<serde_json::Value>,
    toplevel: &mut Vec<serde_json::Value>,
    da: Vec<serde_json::Value>,
    dt: Vec<serde_json::Value>,
    deleted: std::collections::HashSet<String>,
) {
    let mut gone = deleted;
    for it in da.iter().chain(dt.iter()) {
        if let Some(k) = it["key"].as_str() {
            gone.insert(k.to_string());
        }
    }
    attachments.retain(|it| !gone.contains(it["key"].as_str().unwrap_or("")));
    toplevel.retain(|it| !gone.contains(it["key"].as_str().unwrap_or("")));
    attachments.extend(da);
    toplevel.extend(dt);
}

#[allow(dead_code)]
pub(crate) fn zotero_web_list_cached_work(
    cfg: &ZotWebConfig,
    cache_path: &std::path::Path,
) -> Result<Vec<ZoteroItem>, String> {
    let client = api_client()?;
    let uid = resolve_user_id(cfg, &client)?;
    log_event(&format!("userID={uid}，开始读取在线库列表"));
    let base = format!("{}/users/{uid}/items?format=json", cfg.api_base);
    // include=data 裁掉 meta/links（构建列表只用 key 与 data），减小大库传输量
    let att_url = format!("{base}&itemType=attachment&include=data");
    // v0.6.23：顶层查询只带 `-attachment`——服务器不接受 `||` 连接多个否定类型
    // （报 400 Invalid itemType '-note'）；笔记等子条目由 drop_child_items 客户端剔除
    let top_url = format!("{base}&itemType=-attachment&include=data");
    let cached: Option<ZotListCache> = std::fs::read_to_string(cache_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let cached_version = cached.as_ref().map(|c| c.version);

    // v0.6.23：两段式落盘——附件路拉完先写 complete=false 的半成品（顶层路中途失败时
    // 重试不必重下大附件表），顶层路成功再补全；增量同步只信任完整缓存，
    // 半成品走「附件 since 增量 + 顶层全量补齐」
    let write_cache = |version: u64, atts: &[serde_json::Value], tops: &[serde_json::Value], complete: bool| {
        let cache = ZotListCache {
            version,
            attachments: atts.to_vec(),
            toplevel: tops.to_vec(),
            complete,
        };
        if let Ok(s) = serde_json::to_string(&cache) {
            if let Some(dir) = cache_path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if std::fs::write(cache_path, s).is_ok() {
                log_event(&format!(
                    "回写缓存：库版本 {version}{}",
                    if complete { "" } else { "（仅附件，待顶层补齐）" }
                ));
            }
        }
    };

    let full_atts = || -> Result<(Vec<serde_json::Value>, Option<u64>), String> {
        match fetch_all_cond(&client, &cfg.api_key, &att_url, None)? {
            FetchAll::Fetched(v, ver) => Ok((v, ver)),
            FetchAll::NotModified => unreachable!("不带条件版本号不会收到 304"),
        }
    };
    let full_tops = || -> Result<(Vec<serde_json::Value>, Option<u64>), String> {
        match fetch_all_cond(&client, &cfg.api_key, &top_url, None)? {
            FetchAll::Fetched(v, ver) => Ok((v, ver)),
            FetchAll::NotModified => unreachable!("不带条件版本号不会收到 304"),
        }
    };
    // 全量拉取（首次、半成品补齐失败或增量失败时回退）；附件路成功后先落半成品缓存
    let full = || -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>, Option<u64>), String> {
        let (a, va) = full_atts()?;
        if let Some(v) = va {
            write_cache(v, &a, &[], false);
        }
        let (mut t, vt) = full_tops()?;
        drop_child_items(&mut t);
        Ok((a, t, va.into_iter().chain(vt).max()))
    };

    let (atts, tops, new_version, dirty) = match cached {
        None => {
            log_event("本地缓存不存在或已损坏，全量拉取");
            let (a, t, v) = full()?;
            (a, t, v, true)
        }
        Some(c) if !c.complete => {
            // v0.6.23：半成品缓存——缓存里的附件表是完整的走 since 增量，顶层表不可信全量补齐
            log_event(&format!(
                "本地缓存不完整（上次顶层拉取中断）：库版本 {}，附件增量 + 顶层全量补齐",
                c.version
            ));
            let recover =
                || -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>, Option<u64>), String> {
                    let (da, va) = fetch_since(&client, &cfg.api_key, &att_url, c.version)?;
                    let deleted =
                        fetch_deleted_keys(&client, &cfg.api_key, &cfg.api_base, &uid, c.version)?;
                    let mut a = c.attachments.clone();
                    let mut scratch = Vec::new();
                    merge_delta(&mut a, &mut scratch, da, Vec::new(), deleted.into_iter().collect());
                    let (mut t, vt) = full_tops()?;
                    drop_child_items(&mut t);
                    Ok((a, t, va.into_iter().chain(vt).max()))
                };
            match recover() {
                Ok((a, t, v)) => (a, t, v, true),
                Err(e) => {
                    log_event(&format!("✗ 缓存补齐失败（{e}），回退全量拉取"));
                    let (a, t, v) = full()?;
                    (a, t, v, true)
                }
            }
        }
        Some(c) => {
            log_event(&format!(
                "本地缓存可用：库版本 {}（附件 {} 条 / 顶层 {} 条），增量同步",
                c.version,
                c.attachments.len(),
                c.toplevel.len()
            ));
            let incremental = || -> Result<(Vec<serde_json::Value>, Vec<serde_json::Value>, Option<u64>, bool), String> {
                let (da, va) = fetch_since(&client, &cfg.api_key, &att_url, c.version)?;
                let (dt, vt) = fetch_since(&client, &cfg.api_key, &top_url, c.version)?;
                let deleted = fetch_deleted_keys(&client, &cfg.api_key, &cfg.api_base, &uid, c.version)?;
                let version = va.into_iter().chain(vt).max().unwrap_or(c.version);
                if da.is_empty() && dt.is_empty() && deleted.is_empty() {
                    log_event("库无变化（增量为空），直接使用缓存");
                    return Ok((c.attachments.clone(), c.toplevel.clone(), Some(version), false));
                }
                log_event(&format!(
                    "库有变化：附件增量 {} 条 / 顶层增量 {} 条 / 删除 {} 条，本地合并",
                    da.len(),
                    dt.len(),
                    deleted.len()
                ));
                let mut a = c.attachments.clone();
                let mut t = c.toplevel.clone();
                merge_delta(&mut a, &mut t, da, dt, deleted.into_iter().collect());
                drop_child_items(&mut t);
                log_event(&format!("增量合并完成：附件 {} 条 / 顶层 {} 条", a.len(), t.len()));
                Ok((a, t, Some(version), true))
            };
            match incremental() {
                Ok(r) => r,
                Err(e) => {
                    log_event(&format!("✗ 增量同步失败（{e}），回退全量拉取"));
                    let (a, t, v) = full()?;
                    (a, t, v, true)
                }
            }
        }
    };

    // 有内容变化或版本号推进才回写完整缓存；纯「无变化」确认不动缓存文件
    if dirty || new_version != cached_version {
        if let Some(v) = new_version {
            write_cache(v, &atts, &tops, true);
        }
    }
    let items = build_items_from_raw(&atts, &tops);
    log_event(&format!("列表构建完成：{} 条文献", items.len()));
    Ok(items)
}

/// v0.11.57：悬停查 Zotero（Web API 数据源）——按引用名精确找条目。
/// 查询策略：q = 「短标题首词 + 年份」（有短标题尾巴时）或仅年份，命中项算 lit_slug
/// 与本地 zotero_lookup 同口径比对（完整 slug 或基段，不区分大小写）。找不到返回 Ok(None)。
pub(crate) fn zotero_web_lookup_work(cfg: &ZotWebConfig, key: &str) -> Result<Option<ZoteroItem>, String> {
    fn enc(s: &str) -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
                _ => format!("%{:02X}", b),
            })
            .collect()
    }
    let client = api_client()?;
    let uid = resolve_user_id(cfg, &client)?;
    let want = key.trim().trim_start_matches('@').to_lowercase();
    if want.is_empty() {
        return Ok(None);
    }
    let parts: Vec<&str> = want.split('-').collect();
    let base = parts[0];
    let tail4: String = base.chars().rev().take(4).collect::<String>().chars().rev().collect();
    if tail4.len() != 4 || !tail4.chars().all(|c| c.is_ascii_digit()) {
        return Ok(None); // 引用名里没有年份线索，不做全库扫描
    }
    // 查询词：优先「短标题首词 + 年」收窄；没有短标题尾巴则只用年
    let queries: Vec<String> = match parts.get(1) {
        Some(w) if !w.is_empty() => vec![format!("{w} {tail4}"), tail4.clone()],
        _ => vec![tail4.clone()],
    };
    for q in queries {
        let url = format!(
            "{}/users/{uid}/items?format=json&q={}&limit=100",
            cfg.api_base,
            enc(&q)
        );
        for it in fetch_all(&client, &cfg.api_key, &url)? {
            let data = &it["data"];
            let ikey = it["key"].as_str().unwrap_or("").to_string();
            if ikey.is_empty() || data["itemType"] == "attachment" || data["itemType"] == "note" {
                continue;
            }
            let title = data["title"].as_str().unwrap_or("").to_string();
            if title.is_empty() {
                continue;
            }
            let year = data["date"].as_str().map(year_of).unwrap_or_default();
            let creators = creators_pairs(data);
            let author_part = crate::author_slug_part(&creators);
            let slug_base = format!("{author_part}{}", if year.is_empty() { "nd".to_string() } else { year.clone() });
            let short = data["shortTitle"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let slug = crate::lit_slug(&author_part, &year, &title, short);
            if slug.to_lowercase() != want && slug_base.to_lowercase() != want {
                continue;
            }
            // 命中（附件信息不在此带出——导入时按 key 再查，浮窗无 PDF 提示对 Web 源从简）
            return Ok(Some(ZoteroItem {
                key: ikey,
                title,
                year,
                creators: creators_str(data),
                item_type: data["itemType"].as_str().unwrap_or("").to_string(),
                pdf_key: None,
                pdf_name: None,
                publication_title: journal_of(data),
                doi: data["DOI"].as_str().unwrap_or("").to_string(),
            }));
        }
    }
    Ok(None)
}

/// WebDAV 上取 Zotero 附件 zip 里的 PDF（Zotero 固定布局 zotero/<uid>/<key>.zip）
fn fetch_pdf_via_webdav(cfg: &ZotWebConfig, uid: &str, att_key: &str) -> Result<Vec<u8>, String> {
    let dav = DavClient::new(&cfg.webdav)?;
    let zip_bytes = dav.get(&format!("zotero/{uid}/{att_key}.zip"))?;
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).map_err(|e| format!("附件 zip 打不开：{e}"))?;
    for i in 0..archive.len() {
        let mut f = archive.by_index(i).map_err(|e| format!("读取 zip 成员失败：{e}"))?;
        let name = f.name().to_string();
        if name.to_lowercase().ends_with(".pdf") {
            let mut buf = Vec::with_capacity(f.size() as usize);
            f.read_to_end(&mut buf).map_err(|e| format!("解压 PDF 失败：{e}"))?;
            return Ok(buf);
        }
    }
    Err(format!("附件 zip 里没有 PDF：{att_key}.zip"))
}

// ---------- v0.11.87 / iOS v0.6.14：WebDAV 备份直取（不经 Zotero Web API） ----------
// 场景：条目没同步到 zotero.org（只有坚果云 WebDAV 附件备份），或 API Key 不可用。
// WebDAV 备份里只有附件 zip，没有标题等元数据；
// 标题、作者、年份在导入时从 zip 内 PDF 文件名解析（Zotero 默认命名：作者 - 年份 - 标题.pdf）。
// v0.11.90 / iOS v0.6.18：列表时经 HTTP Range 读每个 zip 末尾的中央目录，
// 直接拿到 zip 内 PDF 文件名——列表即可显示「作者 - 年份 - 标题」，不再只有 key。

/// WebDAV 备份里的一条附件 zip
#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ZotDavItem {
    /// 附件 key（zip 文件名去掉 .zip）
    pub key: String,
    /// 相对 WebDAV 根的路径（导入时按它取，不再猜布局）
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
    /// zip 内首个 PDF 的文件名（v0.11.90：列表时 Range 探得；服务器不支持 Range 或解析失败为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pdf_name: Option<String>,
}

fn push_zip_item(out: &mut Vec<ZotDavItem>, dir: &str, e: &crate::dav::DavEntry) {
    if e.is_dir || !e.href.to_lowercase().ends_with(".zip") {
        return;
    }
    let name = e.href.rsplit('/').next().unwrap_or(&e.href);
    let key = name[..name.len().saturating_sub(4)].to_string();
    if key.is_empty() {
        return;
    }
    let path = if dir.is_empty() { e.href.clone() } else { format!("{dir}/{}", e.href) };
    out.push(ZotDavItem { key, path, size: e.size, mtime_ms: e.mtime_ms, pdf_name: None });
}

/// 列出 WebDAV 上 Zotero 备份的全部附件 zip（按修改时间新→旧）。
/// 兼容两种布局：标准 zotero/<key>.zip 与本应用约定的 zotero/<uid>/<key>.zip。
/// 列表后经 Range 请求逐个探 zip 内 PDF 文件名填入 pdf_name（探不到不影响列表本身）。
/// 桌面界面暂未开放此入口（iOS FFI 使用），故标 allow(dead_code) 的只有桌面侧无调用时的告警。
#[allow(dead_code)]
pub(crate) fn zotero_dav_list_work(cfg: &ZotWebConfig) -> Result<Vec<ZotDavItem>, String> {
    let dav = DavClient::new(&cfg.webdav)?;
    let top = dav
        .propfind("zotero")
        .map_err(|e| format!("读取 WebDAV 上的 Zotero 备份目录失败：{e}"))?;
    let mut out = Vec::new();
    for e in &top {
        if e.is_dir {
            let dir = format!("zotero/{}", e.href);
            for s in &dav.propfind(&dir)? {
                push_zip_item(&mut out, &dir, s);
            }
        } else {
            push_zip_item(&mut out, "zotero", e);
        }
    }
    out.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));
    enrich_pdf_names(&dav, &mut out);
    Ok(out)
}

/// v0.11.90 / iOS v0.6.18：从 zip 文件末尾窗口解析中央目录，返回第一个 .pdf 成员的文件名。
/// tail 是文件最后 tail.len() 字节，total 是文件总大小；中央目录必须完整落在窗口内
/// （Zotero 附件 zip 是单文件 zip，中央目录只有几十~几百字节，16KB 窗口绰绰有余），
/// 落在窗口外或结构异常一律返回 None（调用方回退为不显示文件名）。
fn zip_pdf_name_from_tail(tail: &[u8], total: u64) -> Option<String> {
    // EOCD 记录：签名 PK\x05\x06 + 固定 22 字节（尾部可带注释，故从后往前找签名）
    let eocd = tail.windows(4).rposition(|w| w == b"PK\x05\x06")?;
    let rec = tail.get(eocd..eocd + 22)?;
    let cd_size = u32::from_le_bytes(rec[12..16].try_into().ok()?) as u64;
    let cd_off = u32::from_le_bytes(rec[16..20].try_into().ok()?) as u64;
    let base = total.checked_sub(tail.len() as u64)?;
    if cd_off < base || cd_off.checked_add(cd_size)? > total || cd_size == 0 {
        return None;
    }
    let mut p = (cd_off - base) as usize;
    let end = (cd_off + cd_size - base) as usize;
    while p + 46 <= end {
        if tail.get(p..p + 4) != Some(b"PK\x01\x02".as_slice()) {
            return None;
        }
        let name_len = u16::from_le_bytes(tail.get(p + 28..p + 30)?.try_into().ok()?) as usize;
        let extra_len = u16::from_le_bytes(tail.get(p + 30..p + 32)?.try_into().ok()?) as usize;
        let comment_len = u16::from_le_bytes(tail.get(p + 32..p + 34)?.try_into().ok()?) as usize;
        let raw = tail.get(p + 46..p + 46 + name_len)?;
        let name = String::from_utf8_lossy(raw).to_string();
        if name.to_lowercase().ends_with(".pdf") {
            return Some(name);
        }
        p += 46 + name_len + extra_len + comment_len;
    }
    None
}

/// v0.11.90 / iOS v0.6.18：列表每条 zip 发一个 Range 小请求（末尾 16KB）探 PDF 文件名，
/// 6 路并发；单条失败/服务器不支持 Range 只影响该条（pdf_name 留 None，界面回退显示 key）。
/// 只丰富最近 400 条（列表按修改时间新→旧排序），约束总请求数。
fn enrich_pdf_names(dav: &DavClient, items: &mut [ZotDavItem]) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    const TAIL: u64 = 16 * 1024;
    const CAP: usize = 400;
    let n = items.len().min(CAP);
    let next = AtomicUsize::new(0);
    let found: Mutex<Vec<(usize, String)>> = Mutex::new(Vec::new());
    {
        let items_ref: &[ZotDavItem] = items;
        std::thread::scope(|s| {
            for _ in 0..6.min(n) {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= n {
                        break;
                    }
                    let it = &items_ref[i];
                    if let Ok(Some(tail)) = dav.get_tail(&it.path, TAIL) {
                        if let Some(name) = zip_pdf_name_from_tail(&tail, it.size) {
                            found.lock().unwrap().push((i, name));
                        }
                    }
                });
            }
        });
    }
    for (i, name) in found.into_inner().unwrap() {
        items[i].pdf_name = Some(name);
    }
}

/// Zotero 默认附件命名「作者 - 年份 - 标题」三段解析；不满足则整段当标题。
/// 返回 (作者原文, 年份, 标题)。
fn parse_zotero_pdf_name(stem: &str) -> (String, String, String) {
    let parts: Vec<&str> = stem.splitn(3, " - ").map(str::trim).collect();
    if parts.len() == 3
        && parts[1].len() == 4
        && parts[1].chars().all(|c| c.is_ascii_digit())
        && !parts[0].is_empty()
        && !parts[2].is_empty()
    {
        (parts[0].to_string(), parts[1].to_string(), parts[2].to_string())
    } else {
        (String::new(), String::new(), stem.to_string())
    }
}

/// 从 WebDAV 备份直接导入一条附件：取 zip → 解出 PDF → 建 literature/<slug>/ 三件套。
/// 元数据只有 PDF 文件名能提供的部分；year/author 缺失时照样入库（slug 以 ref/nd 兜底）。
#[allow(dead_code)]
pub(crate) fn zotero_dav_import_work(cfg: &ZotWebConfig, root: &str, path: &str) -> Result<ImportResult, String> {
    let clean = path.trim().trim_matches('/');
    if clean.is_empty() || clean.contains("..") || !clean.to_lowercase().ends_with(".zip") {
        return Err(format!("附件路径不合法：{path}"));
    }
    // 已导入判定在下载之前：主文稿（<slug>-fusion.md，兼容旧 paper.md）front matter
    // 里的 source 标记是唯一凭据（slug 来自 zip 内 PDF 文件名，不下载无从得知，不能靠 slug 反查）
    let lit_root = crate::proj_abs(root, "literature")?;
    if lit_root.is_dir() {
        for entry in std::fs::read_dir(&lit_root).map_err(|e| format!("读取 literature 目录失败：{e}"))? {
            let Ok(entry) = entry else { continue };
            let dir_name = entry.file_name().to_string_lossy().to_string();
            let slug = crate::bundle_base(&dir_name);
            let fusion = entry.path().join(format!("{slug}-fusion.md"));
            let display = entry.path().join(format!("{slug}.md"));
            let legacy = entry.path().join("paper.md");
            let (name, path) = if fusion.is_file() {
                (format!("{slug}-fusion.md"), fusion)
            } else if legacy.is_file() {
                ("paper.md".to_string(), legacy)
            } else {
                (format!("{slug}.md"), display)
            };
            if !path.is_file() {
                continue;
            }
            if let Ok(md) = std::fs::read_to_string(&path) {
                if md.contains(&format!("zotero-webdav:{clean}")) {
                    let rel_dir = format!("literature/{dir_name}");
                    return Ok(ImportResult {
                        slug: slug.clone(),
                        rel_paper: format!("{rel_dir}/{name}"),
                        rel_bib: format!("{rel_dir}/entry.bib"),
                        rel_dir,
                        already: true,
                    });
                }
            }
        }
    }
    let dav = DavClient::new(&cfg.webdav)?;
    let zip_bytes = dav.get(clean)?;
    let mut archive =
        zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).map_err(|e| format!("附件 zip 打不开：{e}"))?;
    let mut pdf: Option<(String, Vec<u8>)> = None;
    for i in 0..archive.len() {
        let mut f = archive.by_index(i).map_err(|e| format!("读取 zip 成员失败：{e}"))?;
        let name = f.name().to_string();
        if name.to_lowercase().ends_with(".pdf") {
            let mut buf = Vec::with_capacity(f.size() as usize);
            f.read_to_end(&mut buf).map_err(|e| format!("解压 PDF 失败：{e}"))?;
            pdf = Some((name, buf));
            break;
        }
    }
    let Some((pdf_name, pdf_bytes)) = pdf else {
        return Err(format!("附件 zip 里没有 PDF：{clean}"));
    };
    let base = pdf_name.rsplit('/').next().unwrap_or(&pdf_name);
    let stem = if base.len() > 4 && base[base.len() - 4..].eq_ignore_ascii_case(".pdf") {
        &base[..base.len() - 4]
    } else {
        base
    };
    let (author_raw, year, title) = parse_zotero_pdf_name(stem.trim());
    if title.is_empty() {
        return Err("附件 PDF 文件名为空，无法生成条目标题".into());
    }
    // 作者部只取首个姓氏词（"Smith and Young" / "Smith et al." → smith）
    let first_last = author_raw
        .split([',', ' '])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let creators: Vec<(String, String)> = if first_last.is_empty() {
        Vec::new()
    } else {
        vec![(first_last, String::new())]
    };
    let slug = crate::lit_slug(&author_slug_part(&creators), &year, &title, None);
    let lit_rel = |s: &str| format!("literature/{s}");
    let existing_dir = [lit_rel(&slug), lit_rel(&format!("{slug}.md"))]
        .into_iter()
        .find(|r| crate::proj_abs(root, r).map(|p| p.is_dir()).unwrap_or(false));
    if let Some(rel_dir) = existing_dir {
        let dir = crate::proj_abs(root, &rel_dir)?;
        let name = if dir.join(format!("{slug}-fusion.md")).exists() {
            format!("{slug}-fusion.md")
        } else if dir.join(format!("{slug}.md")).exists() {
            format!("{slug}.md")
        } else {
            "paper.md".to_string()
        };
        return Ok(ImportResult {
            slug: slug.clone(),
            rel_paper: format!("{rel_dir}/{name}"),
            rel_bib: format!("{rel_dir}/entry.bib"),
            rel_dir,
            already: true,
        });
    }
    let mut final_slug = slug.clone();
    for i in 2..50 {
        if !crate::proj_abs(root, &lit_rel(&final_slug))?.exists() {
            break;
        }
        final_slug = format!("{slug}-{i}");
    }
    let dir = crate::proj_abs(root, &lit_rel(&final_slug))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
    std::fs::write(dir.join(format!("{final_slug}.pdf")), pdf_bytes).map_err(|e| format!("写 PDF 失败：{e}"))?;

    let mut bib = format!("@misc{{{final_slug},\n  title = {{{title}}},\n");
    if !author_raw.is_empty() {
        bib += &format!("  author = {{{author_raw}}},\n");
    }
    if !year.is_empty() {
        bib += &format!("  year = {{{year}}},\n");
    }
    bib += "}\n";
    std::fs::write(dir.join("entry.bib"), bib).map_err(|e| e.to_string())?;

    let today = chrono::Local::now().format("%Y-%m-%d");
    // v0.12.9：融合稿 <slug>-fusion.md（元信息全在 frontmatter，正文只留 全文/读书笔记）
    let paper_md = format!(
        "---\ntitle: \"{title}\"\nauthors: \"{author_raw}\"\nyear: \"{year}\"\nsource: \"zotero-webdav:{clean}\"\nimported: {today}\nstatus: 未转换\n---\n\n# {title}\n\n## 全文\n\n<!-- PDF → Markdown 转换后填入（阶段 2 管线）；原文件：{final_slug}.pdf -->\n\n## 读书笔记\n\n"
    );
    std::fs::write(dir.join(format!("{final_slug}-fusion.md")), paper_md).map_err(|e| e.to_string())?;

    if let Ok(project_md_path) = crate::proj_abs(root, "project.md") {
        if let Ok(mut pm) = std::fs::read_to_string(&project_md_path) {
            let short: String = title.chars().take(24).collect();
            pm.push_str(&format!("\n@{final_slug}（{author_raw} {year} {short}）\n"));
            let _ = std::fs::write(&project_md_path, pm);
        }
    }

    Ok(ImportResult {
        rel_paper: format!("{}/{}-fusion.md", lit_rel(&final_slug), final_slug),
        rel_bib: format!("{}/entry.bib", lit_rel(&final_slug)),
        rel_dir: lit_rel(&final_slug),
        slug: final_slug,
        already: false,
    })
}

/// 导入：元数据走 Web API，全文按用户配置走 WebDAV zip（失败不阻断，写占位注释）
pub(crate) fn zotero_web_import_work(cfg: &ZotWebConfig, root: &str, key: &str) -> Result<ImportResult, String> {
    let client = api_client()?;
    let uid = resolve_user_id(cfg, &client)?;
    let item = zot_get(
        &client,
        &cfg.api_key,
        &format!("{}/users/{uid}/items/{key}?format=json", cfg.api_base),
    )?;
    let data = &item["data"];
    let title = data["title"].as_str().unwrap_or("").to_string();
    if title.is_empty() {
        return Err("条目无标题".into());
    }
    let year = data["date"].as_str().map(year_of).unwrap_or_default();
    let doi = data["DOI"].as_str().unwrap_or("").to_string();
    let creators = creators_pairs(data);
    let item_type = data["itemType"].as_str().unwrap_or("").to_string();
    // PDF 子附件
    let children = zot_get(
        &client,
        &cfg.api_key,
        &format!("{}/users/{uid}/items/{key}/children?format=json&itemType=attachment", cfg.api_base),
    )?;
    let pdf_att = children
        .as_array()
        .map(|arr| {
            arr.iter()
                .find(|c| c["data"]["contentType"].as_str() == Some("application/pdf"))
                .map(|c| (c["key"].as_str().unwrap_or("").to_string(), c["data"]["filename"].as_str().unwrap_or("paper.pdf").to_string()))
        })
        .unwrap_or(None);

    // v0.11.51（用户裁定）：目录名 = 引用名-文章的短标题（shortTitle 或主标题首段），与本地 sqlite 导入同口径
    let slug = crate::lit_slug(
        &author_slug_part(&creators),
        &year,
        &title,
        data["shortTitle"].as_str().map(str::trim).filter(|s| !s.is_empty()),
    );
    let lit_rel = |s: &str| format!("literature/{s}");
    let existing_dir = [lit_rel(&slug), lit_rel(&format!("{slug}.md"))]
        .into_iter()
        .find(|r| crate::proj_abs(root, r).map(|p| p.is_dir()).unwrap_or(false));
    if let Some(rel_dir) = existing_dir {
        let dir = crate::proj_abs(root, &rel_dir)?;
        let name = if dir.join(format!("{slug}-fusion.md")).exists() {
            format!("{slug}-fusion.md")
        } else if dir.join(format!("{slug}.md")).exists() {
            format!("{slug}.md")
        } else {
            "paper.md".to_string()
        };
        return Ok(ImportResult {
            slug: slug.clone(),
            rel_paper: format!("{rel_dir}/{name}"),
            rel_bib: format!("{rel_dir}/entry.bib"),
            rel_dir,
            already: true,
        });
    }
    let mut final_slug = slug.clone();
    for i in 2..50 {
        if !crate::proj_abs(root, &lit_rel(&final_slug))?.exists() {
            break;
        }
        final_slug = format!("{slug}-{i}");
    }
    let dir = crate::proj_abs(root, &lit_rel(&final_slug))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;

    let mut pdf_note = String::new();
    if let Some((att_key, _name)) = &pdf_att {
        match fetch_pdf_via_webdav(cfg, &uid, att_key) {
            Ok(bytes) => {
                std::fs::write(dir.join(format!("{final_slug}.pdf")), bytes)
                    .map_err(|e| format!("写 PDF 失败：{e}"))?;
            }
            Err(e) => {
                pdf_note = format!("<!-- 原 PDF 未取到（{e}），请手动放到此目录并改名 {final_slug}.pdf -->\n");
            }
        }
    }

    let bib_type = match item_type.as_str() {
        "journalArticle" => "article",
        "book" | "bookSection" => "book",
        "conferencePaper" => "inproceedings",
        _ => "misc",
    };
    let author_bib = creators
        .iter()
        .map(|(l, f)| if f.is_empty() { l.clone() } else { format!("{l}, {f}") })
        .collect::<Vec<_>>()
        .join(" and ");
    let mut bib = format!("@{bib_type}{{{final_slug},\n  title = {{{title}}},\n");
    if !author_bib.is_empty() {
        bib += &format!("  author = {{{author_bib}}},\n");
    }
    if !year.is_empty() {
        bib += &format!("  year = {{{year}}},\n");
    }
    if !doi.is_empty() {
        bib += &format!("  doi = {{{doi}}},\n");
    }
    bib += "}\n";
    std::fs::write(dir.join("entry.bib"), bib).map_err(|e| e.to_string())?;

    let today = chrono::Local::now().format("%Y-%m-%d");
    let creators_line = creators
        .iter()
        .map(|(l, f)| if f.is_empty() { l.clone() } else { format!("{f} {l}") })
        .collect::<Vec<_>>()
        .join(", ");
    // v0.12.9：融合稿 <slug>-fusion.md（元信息全在 frontmatter，正文只留 全文/读书笔记）
    let paper_md = format!(
        "---\ntitle: \"{title}\"\nauthors: \"{creators_line}\"\nyear: \"{year}\"\ntype: {item_type}\ndoi: \"{doi}\"\nzotero_key: \"{key}\"\nimported: {today}\nstatus: 未转换\n---\n\n# {title}\n\n{pdf_note}## 全文\n\n<!-- PDF → Markdown 转换后填入（阶段 2 管线）；原文件：{final_slug}.pdf -->\n\n## 读书笔记\n\n"
    );
    std::fs::write(dir.join(format!("{final_slug}-fusion.md")), paper_md).map_err(|e| e.to_string())?;

    // project.md 常用参考文献声明区追加（与本地导入一致）
    if let Ok(project_md_path) = crate::proj_abs(root, "project.md") {
        if let Ok(mut pm) = std::fs::read_to_string(&project_md_path) {
            let short = title.chars().take(24).collect::<String>();
            pm.push_str(&format!(
                "\n@{final_slug}（{} {} {}）\n",
                creators.first().map(|(l, _)| l.as_str()).unwrap_or(""),
                year,
                short
            ));
            let _ = std::fs::write(&project_md_path, pm);
        }
    }

    Ok(ImportResult {
        rel_paper: format!("{}/{}-fusion.md", lit_rel(&final_slug), final_slug),
        rel_bib: format!("{}/entry.bib", lit_rel(&final_slug)),
        rel_dir: lit_rel(&final_slug),
        slug: final_slug,
        already: false,
    })
}

// ---------- Tauri 命令 ----------

pub(crate) fn cfg_from(api_key: String, user_id: String, webdav_url: String, webdav_user: String, webdav_pass: String) -> ZotWebConfig {
    ZotWebConfig {
        api_key: api_key.trim().to_string(),
        user_id: user_id.trim().to_string(),
        webdav: DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass },
        api_base: "https://api.zotero.org".into(),
    }
}

#[tauri::command]
pub async fn zotero_web_list(
    api_key: String,
    user_id: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<Vec<ZoteroItem>, String> {
    let cfg = cfg_from(api_key, user_id, webdav_url, webdav_user, webdav_pass);
    tauri::async_runtime::spawn_blocking(move || zotero_web_list_work(&cfg))
        .await
        .map_err(|e| format!("Zotero Web 列条目任务异常：{e}"))?
}

#[tauri::command]
pub async fn zotero_web_lookup(
    key: String,
    api_key: String,
    user_id: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<Option<ZoteroItem>, String> {
    let cfg = cfg_from(api_key, user_id, webdav_url, webdav_user, webdav_pass);
    tauri::async_runtime::spawn_blocking(move || zotero_web_lookup_work(&cfg, &key))
        .await
        .map_err(|e| format!("Zotero Web 查询任务异常：{e}"))?
}

#[tauri::command]
pub async fn zotero_web_import(
    root: String,
    key: String,
    api_key: String,
    user_id: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<ImportResult, String> {
    let cfg = cfg_from(api_key, user_id, webdav_url, webdav_user, webdav_pass);
    tauri::async_runtime::spawn_blocking(move || zotero_web_import_work(&cfg, &root, &key))
        .await
        .map_err(|e| format!("Zotero Web 导入任务异常：{e}"))?
}

// ---------- 测试：mock Zotero API + mock WebDAV，端到端走通 列条目 / 导入 ----------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// 极简顺序 HTTP 服务器：按预期请求数逐个应答（路由按 path+query 前缀匹配）
    struct MockServer {
        url: String,
        join: Option<std::thread::JoinHandle<()>>,
        /// v0.6.20：记录每个请求的原始文本（供断言条件请求头等）
        requests: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl MockServer {
        /// handlers: (path 前缀, 应答 body, content-type)
        fn start(
            handlers: Vec<(&'static str, Vec<u8>, &'static str)>,
        ) -> Self {
            Self::start_v2(handlers.into_iter().map(|(p, b, c)| (p, b, c, 200, Vec::new())).collect())
        }

        /// 带状态码的版本（v0.11.90：Range 探测需要 206/404 应答）；前缀 "" 表示接受任意请求
        fn start_full(
            handlers: Vec<(&'static str, Vec<u8>, &'static str, u16)>,
        ) -> Self {
            Self::start_v2(handlers.into_iter().map(|(p, b, c, s)| (p, b, c, s, Vec::new())).collect())
        }

        /// v0.6.20：再带自定义响应头（Last-Modified-Version / Retry-After 等）
        fn start_v2(
            handlers: Vec<(&'static str, Vec<u8>, &'static str, u16, Vec<(&'static str, &'static str)>)>,
        ) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let reqs = requests.clone();
            let join = std::thread::spawn(move || {
                for (prefix, body, ctype, status, headers) in handlers {
                    let (mut sock, _) = listener.accept().unwrap();
                    let mut buf = vec![0u8; 65536];
                    let n = sock.read(&mut buf).unwrap();
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let line = req.lines().next().unwrap_or("");
                    assert!(
                        line.contains(prefix),
                        "请求行 {line} 不匹配预期前缀 {prefix}\n请求：{req}"
                    );
                    reqs.lock().unwrap().push(req);
                    let extra: String =
                        headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                    let resp = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: {ctype}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    sock.write_all(resp.as_bytes()).unwrap();
                    sock.write_all(&body).unwrap();
                }
            });
            MockServer { url: format!("http://{addr}"), join: Some(join), requests }
        }

        fn url(&self) -> String {
            self.url.clone()
        }

        fn requests(&self) -> Vec<String> {
            self.requests.lock().unwrap().clone()
        }

        /// v0.6.22：并发 mock——每连接起一个线程，按前缀路由（最长前缀优先，避免 start=100 误配 start=1000）。
        /// 每条路由恰好应答一次，应答数 = 路由数；用于分页并行拉取测试（顺序 mock 承载不了并发请求）。
        fn start_concurrent(
            routes: Vec<(String, Vec<u8>, &'static str, Vec<(&'static str, &'static str)>)>,
        ) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let reqs = requests.clone();
            let routes = std::sync::Arc::new(routes);
            let expected = routes.len();
            let join = std::thread::spawn(move || {
                let mut workers = Vec::new();
                for _ in 0..expected {
                    let (mut sock, _) = listener.accept().unwrap();
                    let routes = routes.clone();
                    let reqs = reqs.clone();
                    workers.push(std::thread::spawn(move || {
                        let mut buf = vec![0u8; 65536];
                        let n = sock.read(&mut buf).unwrap();
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        let line = req.lines().next().unwrap_or("").to_string();
                        let mut best: Option<&(String, Vec<u8>, &'static str, Vec<(&'static str, &'static str)>)> = None;
                        for r in routes.iter() {
                            if line.contains(r.0.as_str())
                                && best.map(|b| r.0.len() > b.0.len()).unwrap_or(true)
                            {
                                best = Some(r);
                            }
                        }
                        let Some((prefix, body, ctype, headers)) = best else {
                            panic!("并发 mock 无路由匹配请求：{req}");
                        };
                        assert!(line.contains(prefix.as_str()));
                        reqs.lock().unwrap().push(req);
                        let extra: String =
                            headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
                        let resp = format!(
                            "HTTP/1.1 200 X\r\nContent-Type: {ctype}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        sock.write_all(resp.as_bytes()).unwrap();
                        sock.write_all(body).unwrap();
                    }));
                }
                for w in workers {
                    let _ = w.join();
                }
            });
            MockServer { url: format!("http://{addr}"), join: Some(join), requests }
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            if let Some(j) = self.join.take() {
                let _ = j.join();
            }
        }
    }

    fn zip_with_pdf(pdf_bytes: &[u8]) -> Vec<u8> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            w.start_file("paper.pdf", zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(pdf_bytes).unwrap();
            w.finish().unwrap();
        }
        cursor.into_inner()
    }

    const KEYS_JSON: &str = r#"{"userID":12345}"#;

    const ATTACHMENTS_JSON: &str = r#"[
      {"key":"ATT1","data":{"parentItem":"ITEM1","contentType":"application/pdf","filename":"Smith 2026 Optimal Transport.pdf"}}
    ]"#;

    const TOPLEVEL_JSON: &str = r#"[
      {"key":"ITEM1","data":{"itemType":"journalArticle","title":"Optimal Transport for Machine Learning","date":"2026-03-15",
        "creators":[{"creatorType":"author","lastName":"Smith","firstName":"Alice"},{"creatorType":"author","lastName":"Young","firstName":"Bob"}],
        "publicationTitle":"Journal of Machine Learning Research",
        "DOI":"10.1234/ot.2026"}}
    ]"#;

    const ITEM_JSON: &str = r#"{"key":"ITEM1","data":{"itemType":"journalArticle","title":"Optimal Transport for Machine Learning","date":"2026-03-15",
      "creators":[{"creatorType":"author","lastName":"Smith","firstName":"Alice"},{"creatorType":"author","lastName":"Young","firstName":"Bob"}],
      "DOI":"10.1234/ot.2026"}}"#;

    const CHILDREN_JSON: &str = r#"[
      {"key":"ATT1","data":{"parentItem":"ITEM1","contentType":"application/pdf","filename":"Smith 2026.pdf"}}
    ]"#;

    #[test]
    fn list_maps_items_with_pdf_attachments() {
        let srv = MockServer::start(vec![
            ("/keys/SECRET", KEYS_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json"),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: String::new(), // 走解析路径
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 1);
        let it = &items[0];
        assert_eq!(it.key, "ITEM1");
        assert_eq!(it.year, "2026");
        assert_eq!(it.creators, "Smith, Alice; Young, Bob");
        assert_eq!(it.pdf_key.as_deref(), Some("ATT1"));
        assert!(it.pdf_name.as_deref().unwrap().contains("Optimal"));
        // v0.6.19：期刊名与 DOI 从 API 数据中带出
        assert_eq!(it.publication_title, "Journal of Machine Learning Research");
        assert_eq!(it.doi, "10.1234/ot.2026");
    }

    #[test]
    fn journal_of_falls_back_across_venue_fields() {
        // v0.6.19：期刊论文 → publicationTitle；会议论文 → proceedingsTitle；书章 → bookTitle
        let journal = serde_json::json!({"publicationTitle":"J. Funct. Anal."});
        assert_eq!(journal_of(&journal), "J. Funct. Anal.");
        let conf = serde_json::json!({"proceedingsTitle":"Proc. ICML"});
        assert_eq!(journal_of(&conf), "Proc. ICML");
        let chapter = serde_json::json!({"bookTitle":"Lecture Notes"});
        assert_eq!(journal_of(&chapter), "Lecture Notes");
        let none = serde_json::json!({"itemType":"webpage"});
        assert_eq!(journal_of(&none), "");
        // publicationTitle 为空字符串时继续向后退
        let mixed = serde_json::json!({"publicationTitle":"  ","proceedingsTitle":"NeurIPS"});
        assert_eq!(journal_of(&mixed), "NeurIPS");
    }

    #[test]
    fn non_numeric_user_id_falls_back_to_key_resolution() {
        // v0.11.86：误填邮箱/用户名时必须走 /keys 解析，而不是把邮箱拼进 /users/{id}
        let srv = MockServer::start(vec![
            ("/keys/SECRET", KEYS_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json"),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "tigertooth4@gmail.com".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ITEM1");
    }

    #[test]
    fn import_fetches_pdf_zip_via_webdav() {
        let api = MockServer::start(vec![
            // userID 已在配置里 → 不发 /keys 请求；处理器按到达顺序消费
            ("/users/12345/items/ITEM1?format=json", ITEM_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items/ITEM1/children", CHILDREN_JSON.as_bytes().to_vec(), "application/json"),
        ]);
        let pdf_bytes = b"%PDF-1.4 fake content for test";
        let zip_bytes = zip_with_pdf(pdf_bytes);
        let dav = MockServer::start(vec![("/zotero/12345/ATT1.zip", zip_bytes, "application/zip")]);

        let root = std::env::temp_dir().join(format!("zotweb-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("project.md"), "# 项目\n").unwrap();

        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: dav.url(), user: "u".into(), pass: "p".into() },
            api_base: api.url(),
        };
        let r = zotero_web_import_work(&cfg, root.to_str().unwrap(), "ITEM1").unwrap();
        assert!(!r.already);
        // v0.11.51：目录名 = 引用名-文章的短标题（标题 slug 化限 30 字符）
        let slug = "smithyoung2026-optimal-transport-for-machine";
        assert_eq!(r.slug, slug);
        // v0.12.9：导入主文稿改名为融合稿 <slug>-fusion.md
        assert_eq!(r.rel_paper, format!("literature/{slug}/{slug}-fusion.md"));
        // PDF 从 zip 里解出来了
        let pdf = std::fs::read(root.join(format!("literature/{slug}/{slug}.pdf"))).unwrap();
        assert_eq!(pdf, pdf_bytes);
        // bib / paper.md / project.md 追加都在
        let bib = std::fs::read_to_string(root.join(format!("literature/{slug}/entry.bib"))).unwrap();
        assert!(bib.contains("@article"));
        assert!(bib.contains("Smith, Alice"));
        let pm = std::fs::read_to_string(root.join("project.md")).unwrap();
        assert!(pm.contains(&format!("@{slug}")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cached_list_unchanged_confirms_with_tiny_incremental_requests() {
        // v0.6.20：第一次完整拉取写缓存；
        // v0.6.22：第二次改用 ?since= 增量确认——库没变时三次小请求（两路 since + /deleted）即复用缓存
        let dir = std::env::temp_dir().join(format!("zotcache-same-{}", std::process::id()));
        let cache = dir.join("list.json");
        let mk_cfg = |base: String| ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: base,
        };
        let srv1 = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
        ]);
        let items = zotero_web_list_cached_work(&mk_cfg(srv1.url()), &cache).unwrap();
        assert_eq!(items.len(), 1);
        assert!(cache.exists());
        // 第二次：两路 since 均空 + 删除清单空 → 直接用缓存，不再全量下载
        let srv2 = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", b"[]".to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
            ("/users/12345/items?format=json&itemType=-attachment", b"[]".to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
            ("/users/12345/deleted", br#"{"collections":[],"items":[],"searches":[],"tags":[]}"#.to_vec(), "application/json", 200, vec![]),
        ]);
        let items2 = zotero_web_list_cached_work(&mk_cfg(srv2.url()), &cache).unwrap();
        assert_eq!(items2.len(), 1);
        assert_eq!(items2[0].key, "ITEM1");
        assert_eq!(items2[0].title, "Optimal Transport for Machine Learning");
        let reqs = srv2.requests();
        assert_eq!(reqs.len(), 3, "增量确认应为 3 个小请求：{reqs:?}");
        assert!(reqs[0].contains("since=100"), "应带增量参数：{}", reqs[0]);
        assert!(reqs[1].contains("since=100"), "应带增量参数：{}", reqs[1]);
        assert!(reqs[2].contains("/deleted?since=100"), "应查询删除清单：{}", reqs[2]);
        assert!(
            !reqs.iter().any(|r| r.to_lowercase().contains("if-modified-since-version")),
            "增量方案不再发条件请求头"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_list_merges_incremental_changes_and_deletions() {
        // v0.6.22：库变了 → 只拉增量并本地合并（修改覆盖、新增并入、删除剔除），回写新版本号
        let dir = std::env::temp_dir().join(format!("zotcache-delta-{}", std::process::id()));
        let cache = dir.join("list.json");
        std::fs::create_dir_all(&dir).unwrap();
        // 旧缓存：一条已被删除的顶层条目 GONE1 + 一条将被修改的旧标题 ITEM1
        std::fs::write(
            &cache,
            r#"{"version":100,"attachments":[],"toplevel":[
              {"key":"GONE1","data":{"itemType":"book","title":"Old Book"}},
              {"key":"ITEM1","data":{"itemType":"journalArticle","title":"Old Title","date":"2020"}}
            ]}"#,
        )
        .unwrap();
        let srv = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            ("/users/12345/deleted", br#"{"collections":[],"items":["GONE1"],"searches":[],"tags":[]}"#.to_vec(), "application/json", 200, vec![]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_cached_work(&cfg, &cache).unwrap();
        // GONE1 被剔除，ITEM1 用新数据覆盖，ATT1 附件挂上
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ITEM1");
        assert_eq!(items[0].title, "Optimal Transport for Machine Learning");
        assert_eq!(items[0].pdf_key.as_deref(), Some("ATT1"));
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        assert_eq!(saved["version"].as_u64(), Some(101));
        assert_eq!(saved["toplevel"].as_array().unwrap().len(), 1);
        assert_eq!(saved["attachments"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_list_falls_back_to_full_pull_when_incremental_fails() {
        // v0.6.22：缓存版本过旧（/deleted 只保留约 30 天，旧版本返回 400）→ 自动回退全量拉取而不是报错
        let dir = std::env::temp_dir().join(format!("zotcache-fallback-{}", std::process::id()));
        let cache = dir.join("list.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&cache, r#"{"version":50,"attachments":[],"toplevel":[]}"#).unwrap();
        let srv = MockServer::start_v2(vec![
            // 增量三请求：两路 since 正常返回空，/deleted 因版本过旧报错
            ("/users/12345/items?format=json&itemType=attachment", b"[]".to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            ("/users/12345/items?format=json&itemType=-attachment", b"[]".to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            ("/users/12345/deleted", b"Deleted data is only stored for 30 days".to_vec(), "text/plain", 400, vec![]),
            // 回退全量
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_cached_work(&cfg, &cache).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ITEM1");
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        assert_eq!(saved["version"].as_u64(), Some(101));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_top_query_uses_single_negation_and_drops_child_notes() {
        // v0.6.23：Zotero 服务器拒绝 `itemType=-attachment || -note`（400 Invalid itemType '-note'），
        // 顶层查询只带单个 `-attachment`，带 parentItem 的笔记等子条目由 drop_child_items 客户端剔除
        let toplevel_with_note = r#"[
          {"key":"ITEM1","data":{"itemType":"journalArticle","title":"Optimal Transport for Machine Learning","date":"2026-03-15",
            "creators":[{"creatorType":"author","lastName":"Smith"}],"publicationTitle":"JMLR"}},
          {"key":"NOTE1","data":{"itemType":"note","parentItem":"ITEM1","note":"<p>hello</p>"}}
        ]"#;
        let srv = MockServer::start(vec![
            ("/users/12345/items?format=json&itemType=attachment&include=data", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json"),
            ("/users/12345/items?format=json&itemType=-attachment&include=data", toplevel_with_note.as_bytes().to_vec(), "application/json"),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_work(&cfg).unwrap();
        // NOTE1 是带 parentItem 的笔记子条目，必须被剔除
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ITEM1");
        assert_eq!(items[0].pdf_key.as_deref(), Some("ATT1"));
        let reqs = srv.requests();
        let top = reqs.iter().find(|r| r.contains("itemType=-attachment")).expect("应有顶层请求");
        assert!(
            !top.contains("||") && !top.contains("%20||"),
            "顶层查询不得再拼接多个否定类型：{top}"
        );
    }

    #[test]
    fn cached_list_saves_partial_cache_when_top_pull_fails() {
        // v0.6.23：附件路拉完先落 complete=false 半成品缓存；顶层路失败（400 避开重试）后
        // 函数整体报错，但半成品已落盘——下次重试不必重下大附件表
        let dir = std::env::temp_dir().join(format!("zotcache-partial-{}", std::process::id()));
        let cache = dir.join("list.json");
        let srv = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment&include=data", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
            ("/users/12345/items?format=json&itemType=-attachment&include=data", b"Invalid itemType".to_vec(), "text/plain", 400, vec![]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let err = match zotero_web_list_cached_work(&cfg, &cache) {
            Err(e) => e,
            Ok(items) => panic!("顶层 400 时应报错而不是返回 {} 条", items.len()),
        };
        assert!(err.contains("400"), "应透出顶层 400 错误：{err}");
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        assert_eq!(saved["complete"].as_bool(), Some(false), "应落盘半成品缓存");
        assert_eq!(saved["version"].as_u64(), Some(100));
        assert_eq!(saved["attachments"].as_array().unwrap().len(), 1);
        assert_eq!(saved["toplevel"].as_array().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_list_recovers_from_partial_cache() {
        // v0.6.23：半成品缓存恢复——附件表可信走 since 增量，顶层表不可信全量补齐，
        // 成功后回写 complete=true
        let dir = std::env::temp_dir().join(format!("zotcache-recover-{}", std::process::id()));
        let cache = dir.join("list.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            &cache,
            r#"{"version":100,"complete":false,"attachments":[
              {"key":"ATT1","data":{"parentItem":"ITEM1","contentType":"application/pdf","filename":"Smith 2026.pdf"}}
            ],"toplevel":[]}"#,
        )
        .unwrap();
        let srv = MockServer::start_v2(vec![
            // 1) 附件 since 增量（空）
            ("/users/12345/items?format=json&itemType=attachment&include=data", b"[]".to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
            // 2) 删除清单（空）
            ("/users/12345/deleted", br#"{"collections":[],"items":[],"searches":[],"tags":[]}"#.to_vec(), "application/json", 200, vec![]),
            // 3) 顶层全量补齐（无 since=）
            ("/users/12345/items?format=json&itemType=-attachment&include=data", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "101")]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_cached_work(&cfg, &cache).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ITEM1");
        assert_eq!(items[0].pdf_key.as_deref(), Some("ATT1"));
        let reqs = srv.requests();
        assert_eq!(reqs.len(), 3, "恢复路径应恰好 3 个请求：{reqs:?}");
        assert!(reqs[0].contains("since=100"), "附件应走增量：{}", reqs[0]);
        assert!(reqs[1].contains("/deleted?since=100"), "应查删除清单：{}", reqs[1]);
        assert!(
            !reqs[2].contains("since="),
            "顶层必须全量补齐而非增量：{}",
            reqs[2]
        );
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cache).unwrap()).unwrap();
        assert_eq!(saved["complete"].as_bool(), Some(true), "恢复后缓存应补全");
        assert_eq!(saved["version"].as_u64(), Some(101));
        assert_eq!(saved["toplevel"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fetch_all_parallelizes_pages_when_total_known() {
        // v0.6.22：首页拿到 Total-Results 后剩余页并行拉取，结果按页序合并
        let page = |from: usize, n: usize| {
            let items: Vec<String> = (from..from + n)
                .map(|i| {
                    format!(
                        r#"{{"key":"A{i:04}","data":{{"parentItem":"P","contentType":"application/pdf","filename":"f{i}.pdf"}}}}"#
                    )
                })
                .collect();
            format!("[{}]", items.join(",")).into_bytes()
        };
        let srv = MockServer::start_concurrent(vec![
            (
                "/users/12345/items?format=json&itemType=attachment&include=data&start=0&limit=100".to_string(),
                page(0, 100),
                "application/json",
                vec![("Last-Modified-Version", "100"), ("Total-Results", "250")],
            ),
            (
                "/users/12345/items?format=json&itemType=attachment&include=data&start=100&limit=100".to_string(),
                page(100, 100),
                "application/json",
                vec![],
            ),
            (
                "/users/12345/items?format=json&itemType=attachment&include=data&start=200&limit=100".to_string(),
                page(200, 50),
                "application/json",
                vec![],
            ),
        ]);
        let client = api_client().unwrap();
        let base = format!("{}/users/12345/items?format=json&itemType=attachment&include=data", srv.url());
        let items = fetch_all(&client, "SECRET", &base).unwrap();
        assert_eq!(items.len(), 250, "三页应全部拉齐");
        assert_eq!(items[0]["key"], "A0000");
        assert_eq!(items[100]["key"], "A0100");
        assert_eq!(items[249]["key"], "A0249");
        assert_eq!(srv.requests().len(), 3, "三页各一次请求");
    }

    #[test]
    fn api_403_gives_actionable_message() {
        // v0.6.20：Key 失效/无权限时给出可操作的中文提示而不是裸状态码
        let srv = MockServer::start_full(vec![
            ("/users/12345/items", b"Forbidden".to_vec(), "text/plain", 403),
        ]);
        let cfg = ZotWebConfig {
            api_key: "BAD".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let err = zotero_web_list_work(&cfg).err().expect("403 应报错");
        assert!(err.contains("403"), "应含状态码：{err}");
        assert!(err.contains("权限"), "应含权限提示：{err}");
        assert!(err.contains("zotero.org"), "应指引导航：{err}");
    }

    #[test]
    fn api_429_waits_and_retries() {
        // v0.6.20：429 + Retry-After → 退避后重试成功
        let srv = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", b"Slow down".to_vec(), "text/plain", 429, vec![("Retry-After", "0")]),
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(srv.requests().len(), 3, "429 后应重试同一请求");
    }

    /// 涉及全局日志路径的测试串行执行（其余测试不设路径，log_event 为空操作）
    static LOG_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn api_502_retries_then_succeeds() {
        // v0.6.21：502 Bad Gateway（zotero.org 网关临时故障）也自动退避重试
        let html = b"<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>".to_vec();
        let srv = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", html, "text/html", 502, vec![("Retry-After", "0")]),
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(srv.requests().len(), 3, "502 后应重试同一请求");
    }

    #[test]
    fn err_502_strips_html_and_guides_retry() {
        // v0.6.21：重试耗尽的 502 不再把整段 HTML 倒进错误文案
        let html = "<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>";
        let err = zot_err(502, "https://api.zotero.org/users/1/items", html);
        assert!(err.contains("502"), "应含状态码：{err}");
        assert!(err.contains("Bad Gateway"), "应提取 title：{err}");
        assert!(err.contains("稍后"), "应给重试指引：{err}");
        assert!(!err.contains("<html>"), "不应残留 HTML：{err}");
        assert!(!err.contains("<center>"), "不应残留 HTML 标签：{err}");
    }

    #[test]
    fn log_records_connection_events() {
        // v0.6.21：连接日志记录请求/响应/库版本/缓存回写，供排障
        let _g = LOG_TEST_LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!("zotlog-{}", std::process::id()));
        let log = dir.join("api.log");
        let cache = dir.join("list.json");
        set_log_path(Some(log.clone()));
        let srv = MockServer::start_v2(vec![
            ("/users/12345/items?format=json&itemType=attachment", ATTACHMENTS_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
            ("/users/12345/items?format=json&itemType=-attachment", TOPLEVEL_JSON.as_bytes().to_vec(), "application/json", 200, vec![("Last-Modified-Version", "100")]),
        ]);
        let cfg = ZotWebConfig {
            api_key: "SECRET".into(),
            user_id: "12345".into(),
            webdav: DavConfig { url: "http://unused".into(), user: "u".into(), pass: "p".into() },
            api_base: srv.url(),
        };
        let items = zotero_web_list_cached_work(&cfg, &cache).unwrap();
        set_log_path(None);
        assert_eq!(items.len(), 1);
        let text = std::fs::read_to_string(&log).unwrap();
        assert!(text.contains("→ GET"), "应记录请求：{text}");
        assert!(text.contains("← 200"), "应记录响应：{text}");
        assert!(text.contains("库版本 100"), "应记录库版本：{text}");
        assert!(text.contains("回写缓存"), "应记录缓存回写：{text}");
        assert!(text.contains("列表构建完成：1 条文献"), "应记录构建结果：{text}");
        assert!(!text.contains("SECRET"), "日志不应含 API Key：{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn short_title_part_rules() {
        use crate::short_title_part;
        // 优先 shortTitle
        assert_eq!(short_title_part("Long Title: Sub", Some("Shorty")), "shorty");
        // 无 shortTitle：主标题首个分隔符前一段
        assert_eq!(short_title_part("Integration on Manifolds: A Course", None), "integration-on-manifolds");
        assert_eq!(short_title_part("群作用与轨道分解", None), ""); // 纯中文推不出 → 不加尾巴
        assert_eq!(short_title_part("A — B", None), "a");
        assert_eq!(short_title_part("Simple", None), "simple");
        // 30 字符截断
        let long = "Word ".repeat(12); // 60 字符
        assert!(short_title_part(&long, None).chars().count() <= 30);
    }

    #[test]
    fn year_of_picks_four_digit_year() {
        assert_eq!(year_of("2026-03-15"), "2026");
        assert_eq!(year_of("March 2025"), "2025");
        assert_eq!(year_of(""), "");
        assert_eq!(year_of("arXiv:1234.5678"), ""); // 1234 不在合理年份区间
    }

    // ---------- v0.11.87 / iOS v0.6.14：WebDAV 备份直取 ----------

    const DAV_TOP_XML: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/zotero/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/zotero/12345/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/zotero/TOP1.zip</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>999</d:getcontentlength>
    <d:getlastmodified>Thu, 10 Dec 2026 10:00:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;

    const DAV_SUB_XML: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/zotero/12345/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/zotero/12345/ATT1.zip</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1234</d:getcontentlength>
    <d:getlastmodified>Mon, 07 Dec 2026 08:30:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/zotero/12345/ATT2.zip</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>5678</d:getcontentlength>
    <d:getlastmodified>Tue, 08 Dec 2026 09:00:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#;

    #[test]
    fn dav_list_handles_both_layouts() {
        // 两种布局混排：zotero/<uid>/<key>.zip（子目录）与标准 zotero/<key>.zip（顶层）
        // 末尾三个 catch-all 404：v0.11.90 起列表会对每条 zip 发 Range 探测请求，
        // 服务器不支持时该条回退为无文件名（探测请求并发，先后不定，故用空前缀接受任意请求）
        let srv = MockServer::start_full(vec![
            ("/zotero", DAV_TOP_XML.as_bytes().to_vec(), "application/xml", 200),
            ("/zotero/12345", DAV_SUB_XML.as_bytes().to_vec(), "application/xml", 200),
            ("", Vec::new(), "text/plain", 404),
            ("", Vec::new(), "text/plain", 404),
            ("", Vec::new(), "text/plain", 404),
        ]);
        let cfg = ZotWebConfig {
            api_key: String::new(),
            user_id: String::new(),
            webdav: DavConfig { url: srv.url(), user: "u".into(), pass: "p".into() },
            api_base: "http://unused".into(),
        };
        let items = zotero_dav_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 3);
        // 按修改时间新→旧：TOP1(12-10) > ATT2(12-08) > ATT1(12-07)
        assert_eq!(items[0].key, "TOP1");
        assert_eq!(items[0].path, "zotero/TOP1.zip");
        assert_eq!(items[1].key, "ATT2");
        assert_eq!(items[1].path, "zotero/12345/ATT2.zip");
        assert_eq!(items[2].key, "ATT1");
        assert_eq!(items[2].size, 1234);
        // Range 探测被 404 回绝 → 全部回退为无文件名
        assert!(items.iter().all(|it| it.pdf_name.is_none()));
    }

    fn zip_with_named_pdf(name: &str, pdf_bytes: &[u8]) -> Vec<u8> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            // Stored 不压缩：尾部窗口解析测试需要文件真实足够长（deflate 会把填充内容压没）
            w.start_file(name, zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored)).unwrap();
            w.write_all(pdf_bytes).unwrap();
            w.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn dav_import_reads_pdf_and_builds_entry() {
        let pdf_bytes = b"%PDF-1.4 fake dav content";
        let zip_bytes = zip_with_named_pdf("Smith - 2026 - Optimal Transport.pdf", pdf_bytes);
        let dav = MockServer::start(vec![("/zotero/12345/ATT1.zip", zip_bytes, "application/zip")]);

        let root = std::env::temp_dir().join(format!("zotdav-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("project.md"), "# 项目\n").unwrap();

        let cfg = ZotWebConfig {
            api_key: String::new(), // 不需要 API Key
            user_id: String::new(),
            webdav: DavConfig { url: dav.url(), user: "u".into(), pass: "p".into() },
            api_base: "http://unused".into(),
        };
        let r = zotero_dav_import_work(&cfg, root.to_str().unwrap(), "zotero/12345/ATT1.zip").unwrap();
        assert!(!r.already);
        // 文件名三段解析：作者 Smith、年份 2026、标题 Optimal Transport
        assert_eq!(r.slug, "smith2026-optimal-transport");
        let dir = root.join(format!("literature/{}", r.slug));
        assert_eq!(std::fs::read(dir.join(format!("{}.pdf", r.slug))).unwrap(), pdf_bytes);
        let md = std::fs::read_to_string(dir.join(format!("{}-fusion.md", r.slug))).unwrap();
        assert!(md.contains("title: \"Optimal Transport\""));
        assert!(md.contains("status: 未转换"));
        assert!(md.contains("zotero-webdav:zotero/12345/ATT1.zip"));
        let bib = std::fs::read_to_string(dir.join("entry.bib")).unwrap();
        assert!(bib.contains("year = {2026}"));
        let pm = std::fs::read_to_string(root.join("project.md")).unwrap();
        assert!(pm.contains(&format!("@{}", r.slug)));
        // 再导入一次：source 标记命中 → already，不再发网络请求
        let r2 = zotero_dav_import_work(&cfg, root.to_str().unwrap(), "zotero/12345/ATT1.zip").unwrap();
        assert!(r2.already);
        assert_eq!(r2.slug, r.slug);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_zotero_pdf_name_rules() {
        assert_eq!(
            parse_zotero_pdf_name("Smith - 2026 - Optimal Transport"),
            ("Smith".to_string(), "2026".to_string(), "Optimal Transport".to_string())
        );
        // 不是三段或年份不是四位数字 → 整段当标题
        assert_eq!(
            parse_zotero_pdf_name("lecture notes"),
            (String::new(), String::new(), "lecture notes".to_string())
        );
        assert_eq!(
            parse_zotero_pdf_name("Smith - draft - Something"),
            (String::new(), String::new(), "Smith - draft - Something".to_string())
        );
    }

    // ---------- v0.11.90 / iOS v0.6.18：Range 探 zip 内 PDF 文件名 ----------

    #[test]
    fn zip_tail_peek_reads_pdf_name() {
        // PDF 内容填充到 5KB，保证 zip 总长远超 2KB 探测窗口
        let pdf_body = {
            let mut v = b"%PDF-1.4 fake".to_vec();
            v.resize(5000, b'0');
            v
        };
        let bytes = zip_with_named_pdf("Smith - 2026 - Optimal Transport.pdf", &pdf_body);
        let total = bytes.len() as u64;
        assert!(total > 4096);
        // 整文件作窗口
        assert_eq!(
            zip_pdf_name_from_tail(&bytes, total).as_deref(),
            Some("Smith - 2026 - Optimal Transport.pdf")
        );
        // 只取末尾 2KB（中央目录仍在窗口内）
        let tail = &bytes[bytes.len() - 2048..];
        assert_eq!(
            zip_pdf_name_from_tail(tail, total).as_deref(),
            Some("Smith - 2026 - Optimal Transport.pdf")
        );
        // 窗口只够盖住 EOCD、盖不住中央目录 → None（不硬解）
        let tiny = &bytes[bytes.len() - 30..];
        assert_eq!(zip_pdf_name_from_tail(tiny, total), None);

        // 多成员 zip：跳过非 PDF 成员
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            w.start_file("notes.txt", zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(b"hi").unwrap();
            w.start_file("Young - 2025 - Ricci Flow.pdf", zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(b"%PDF-1.4 y").unwrap();
            w.finish().unwrap();
        }
        let multi = cursor.into_inner();
        let mtotal = multi.len() as u64;
        assert_eq!(
            zip_pdf_name_from_tail(&multi, mtotal).as_deref(),
            Some("Young - 2025 - Ricci Flow.pdf")
        );

        // 无 PDF 成员 → None
        let nopdf = zip_with_named_pdf("readme.txt", b"hi");
        let ntotal = nopdf.len() as u64;
        assert_eq!(zip_pdf_name_from_tail(&nopdf, ntotal), None);
    }

    #[test]
    fn dav_list_enriches_pdf_name_via_range() {
        // 端到端：PROPFIND 列表 + Range 206 探测 → pdf_name 填上 zip 内 PDF 文件名
        let zip_bytes = zip_with_named_pdf("Smith - 2026 - Optimal Transport.pdf", b"%PDF-1.4 fake");
        let size = zip_bytes.len() as u64;
        let tail_len = 16384usize.min(zip_bytes.len());
        let tail = zip_bytes[zip_bytes.len() - tail_len..].to_vec();
        let top_xml = format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/zotero/</d:href>
    <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
  </d:response>
  <d:response><d:href>/zotero/ATT9.zip</d:href>
    <d:propstat><d:prop><d:resourcetype/><d:getcontentlength>{size}</d:getcontentlength>
    <d:getlastmodified>Thu, 10 Dec 2026 10:00:00 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
</d:multistatus>"#
        );
        let srv = MockServer::start_full(vec![
            ("/zotero", top_xml.into_bytes(), "application/xml", 200),
            ("/zotero/ATT9.zip", tail, "application/zip", 206),
        ]);
        let cfg = ZotWebConfig {
            api_key: String::new(),
            user_id: String::new(),
            webdav: DavConfig { url: srv.url(), user: "u".into(), pass: "p".into() },
            api_base: "http://unused".into(),
        };
        let items = zotero_dav_list_work(&cfg).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, "ATT9");
        assert_eq!(
            items[0].pdf_name.as_deref(),
            Some("Smith - 2026 - Optimal Transport.pdf")
        );
    }
}
