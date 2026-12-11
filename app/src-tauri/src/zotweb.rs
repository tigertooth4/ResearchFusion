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
        return Err(format!("Zotero API HTTP {status}：{}", body.chars().take(300).collect::<String>()));
    }
    let info: KeyInfo = serde_json::from_str(&body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))?;
    info.user_id
        .map(|u| u.to_string())
        .ok_or_else(|| "Zotero API 响应缺少 userID".to_string())
}

fn zot_get(client: &reqwest::blocking::Client, api_key: &str, url: &str) -> Result<serde_json::Value, String> {
    let resp = client
        .get(url)
        .header("Zotero-API-Version", "3")
        .header("Authorization", format!("Bearer {api_key}"))
        .send()
        .map_err(|e| format!("Zotero API 请求失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Zotero API HTTP {status}（{url}）：{}", body.chars().take(300).collect::<String>()));
    }
    serde_json::from_str(&body).map_err(|e| format!("Zotero API 返回非 JSON：{e}"))
}

/// 分页拉取某查询的全部条目（limit 100 / 页）
fn fetch_all(client: &reqwest::blocking::Client, api_key: &str, base: &str) -> Result<Vec<serde_json::Value>, String> {
    let mut out = Vec::new();
    let mut start = 0usize;
    loop {
        let url = format!("{base}&start={start}&limit=100");
        let page = zot_get(client, api_key, &url)?;
        let arr = page.as_array().ok_or("Zotero API 返回不是数组")?;
        if arr.is_empty() {
            break;
        }
        out.extend(arr.iter().cloned());
        if arr.len() < 100 {
            break;
        }
        start += 100;
        if start > 50_000 {
            return Err("Zotero 库条目超过 50000，分页中止（请联系维护者分批）".into());
        }
    }
    Ok(out)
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

/// 列条目：顶层条目（排除附件/笔记）+ 附件子查询拼出 PDF key/文件名
pub(crate) fn zotero_web_list_work(cfg: &ZotWebConfig) -> Result<Vec<ZoteroItem>, String> {
    let client = api_client()?;
    let uid = resolve_user_id(cfg, &client)?;
    let base = format!("{}/users/{uid}/items?format=json", cfg.api_base);
    // 附件：parentItem → (pdf key, filename)
    let mut pdf_of: std::collections::HashMap<String, (String, String)> = std::collections::HashMap::new();
    for att in fetch_all(&client, &cfg.api_key, &format!("{base}&itemType=attachment"))? {
        let Some(parent) = att["data"]["parentItem"].as_str().map(|s| s.to_string()) else { continue };
        if att["data"]["contentType"].as_str() != Some("application/pdf") {
            continue;
        }
        let key = att["key"].as_str().unwrap_or("").to_string();
        let name = att["data"]["filename"].as_str().unwrap_or("paper.pdf").to_string();
        pdf_of.insert(parent, (key, name));
    }
    let mut out = Vec::new();
    for it in fetch_all(&client, &cfg.api_key, &format!("{base}&itemType=-attachment%20||%20-note"))? {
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
        });
    }
    Ok(out)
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
// WebDAV 备份里只有附件 zip，没有标题等元数据——列表只能给出 key/大小/修改时间；
// 标题、作者、年份在导入时从 zip 内 PDF 文件名解析（Zotero 默认命名：作者 - 年份 - 标题.pdf）。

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
    out.push(ZotDavItem { key, path, size: e.size, mtime_ms: e.mtime_ms });
}

/// 列出 WebDAV 上 Zotero 备份的全部附件 zip（按修改时间新→旧）。
/// 兼容两种布局：标准 zotero/<key>.zip 与本应用约定的 zotero/<uid>/<key>.zip。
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
    Ok(out)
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
    // 已导入判定在下载之前：paper.md front matter 里的 source 标记是唯一凭据
    // （slug 来自 zip 内 PDF 文件名，不下载无从得知，不能靠 slug 反查）
    let lit_root = crate::proj_abs(root, "literature")?;
    if lit_root.is_dir() {
        for entry in std::fs::read_dir(&lit_root).map_err(|e| format!("读取 literature 目录失败：{e}"))? {
            let Ok(entry) = entry else { continue };
            let paper = entry.path().join("paper.md");
            if !paper.is_file() {
                continue;
            }
            if let Ok(md) = std::fs::read_to_string(&paper) {
                if md.contains(&format!("zotero-webdav:{clean}")) {
                    let slug = entry.file_name().to_string_lossy().to_string();
                    let rel_dir = format!("literature/{slug}");
                    return Ok(ImportResult {
                        slug: slug.clone(),
                        rel_paper: format!("{rel_dir}/paper.md"),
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
    if crate::proj_abs(root, &lit_rel(&slug))?.is_dir() {
        let rel_dir = lit_rel(&slug);
        return Ok(ImportResult {
            slug: slug.clone(),
            rel_paper: format!("{rel_dir}/paper.md"),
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
    let meta_author = if author_raw.is_empty() { "（未知）".to_string() } else { author_raw.clone() };
    let paper_md = format!(
        "---\ntitle: \"{title}\"\nauthors: \"{author_raw}\"\nyear: \"{year}\"\nsource: \"zotero-webdav:{clean}\"\nimported: {today}\nstatus: 未转换\n---\n\n# {title}\n\n## 元信息\n\n- 作者：{meta_author}\n- 年份：{year}\n- 来源：WebDAV Zotero 备份（{clean}）\n\n## 全文\n\n<!-- PDF → Markdown 转换后填入（阶段 2 管线）；原文件：{final_slug}.pdf -->\n\n## 读书笔记\n\n"
    );
    std::fs::write(dir.join("paper.md"), paper_md).map_err(|e| e.to_string())?;

    if let Ok(project_md_path) = crate::proj_abs(root, "project.md") {
        if let Ok(mut pm) = std::fs::read_to_string(&project_md_path) {
            let short: String = title.chars().take(24).collect();
            pm.push_str(&format!("\n@{final_slug}（{author_raw} {year} {short}）\n"));
            let _ = std::fs::write(&project_md_path, pm);
        }
    }

    Ok(ImportResult {
        rel_paper: format!("{}/paper.md", lit_rel(&final_slug)),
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
    if crate::proj_abs(root, &lit_rel(&slug))?.is_dir() {
        let rel_dir = lit_rel(&slug);
        return Ok(ImportResult {
            slug: slug.clone(),
            rel_paper: format!("{rel_dir}/paper.md"),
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
    let paper_md = format!(
        "---\ntitle: \"{title}\"\nauthors: \"{creators_line}\"\nyear: \"{year}\"\ndoi: \"{doi}\"\nzotero_key: \"{key}\"\nimported: {today}\nstatus: 未转换\n---\n\n# {title}\n\n{pdf_note}## 元信息\n\n- 作者：{creators_line}\n- 年份：{year}\n- 类型：{item_type}\n- DOI：{doi}\n\n## 全文\n\n<!-- PDF → Markdown 转换后填入（阶段 2 管线）；原文件：{final_slug}.pdf -->\n\n## 读书笔记\n\n"
    );
    std::fs::write(dir.join("paper.md"), paper_md).map_err(|e| e.to_string())?;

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
        rel_paper: format!("{}/paper.md", lit_rel(&final_slug)),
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
    }

    impl MockServer {
        /// handlers: (path 前缀, 应答 body, content-type)
        fn start(
            handlers: Vec<(&'static str, Vec<u8>, &'static str)>,
        ) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let join = std::thread::spawn(move || {
                for (prefix, body, ctype) in handlers {
                    let (mut sock, _) = listener.accept().unwrap();
                    let mut buf = vec![0u8; 65536];
                    let n = sock.read(&mut buf).unwrap();
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let line = req.lines().next().unwrap_or("");
                    assert!(
                        line.contains(prefix),
                        "请求行 {line} 不匹配预期前缀 {prefix}\n请求：{req}"
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    sock.write_all(resp.as_bytes()).unwrap();
                    sock.write_all(&body).unwrap();
                }
            });
            MockServer { url: format!("http://{addr}"), join: Some(join) }
        }

        fn url(&self) -> String {
            self.url.clone()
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
        assert_eq!(r.rel_paper, format!("literature/{slug}/paper.md"));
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
        let srv = MockServer::start(vec![
            ("/zotero", DAV_TOP_XML.as_bytes().to_vec(), "application/xml"),
            ("/zotero/12345", DAV_SUB_XML.as_bytes().to_vec(), "application/xml"),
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
    }

    fn zip_with_named_pdf(name: &str, pdf_bytes: &[u8]) -> Vec<u8> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            w.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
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
        let md = std::fs::read_to_string(dir.join("paper.md")).unwrap();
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
}
