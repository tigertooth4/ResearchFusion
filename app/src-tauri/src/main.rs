// ResearchFusion Tauri 后端（阶段 1：项目骨架 + 白名单文件操作 + git 快照 + macOS 菜单）
// 约定：
//  - 所有 proj_* 命令的路径必须经 proj_abs() 归一化并拒绝越界（含 ".."）。
//  - git 通过系统 git 二进制执行（macOS 自带），失败时返回结构化错误而非 panic。
//  - 快照策略：git add -A && git commit（有改动才提交），消息自动附时间与改动统计。

mod adjudicate;
mod agent;
mod audit;
mod dav;
mod davsync;
mod citation_verify;
mod engine;
mod envseg;
mod evidence;
mod imaging;
mod jobs;
mod kernel;
mod litsearch;
mod notepdf;
mod ocr_quality;
mod proposals;
mod refanchor;
mod research_dir;
mod runs;
mod search;
mod segment;
mod skills;
mod speech;
mod structpipe;
mod templates;
mod terms;
mod zotweb;

use chrono::Local;
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const PROJECT_DIRS: [&str; 6] = ["literature", "notes", "ai-chats", "ideas", "computation", "writing"];

const GITIGNORE: &str = "# ResearchFusion 派生数据与编译产物\n.researchfusion/\n.research-hub/\n!.research-hub/skills/\n**/build/\n.DS_Store\nnode_modules/\n# 调试日志（AI 质检/引用增强产出）\n.log\n# CAS 图形/输出产物（可重跑生成，不进 git 快照）\ncas/\n";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FsItem {
    id: String,
    name: String,
    rel: String,
    kind: String, // "dir" | "file"
    /// v0.12.1：内容修改时间（秒）。旧条目没有 .rfbundle.json 时作为「收录日期」的近似回退。
    #[serde(rename = "modifiedAt", skip_serializing_if = "Option::is_none")]
    modified_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<FsItem>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NoteCompareAssets {
    images: Vec<String>,
    pdf: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GitStatus {
    available: bool,
    dirty: bool,
    last_snapshot_at: Option<String>,
    total_commits: u32,
    current_branch: String,
}

// ---------- 路径白名单 ----------

pub(crate) fn proj_abs(root: &str, rel: &str) -> Result<PathBuf, String> {
    let base = PathBuf::from(root);
    let joined = if rel.is_empty() {
        base.clone()
    } else {
        base.join(rel)
    };
    let canon_base = base
        .canonicalize()
        .map_err(|e| format!("项目根目录无效: {e}"))?;
    let canon = if joined.exists() {
        joined.canonicalize().map_err(|e| e.to_string())?
    } else {
        // 不存在的路径：逐段归一化，仍要求位于 base 之下
        let mut acc = canon_base.clone();
        for part in Path::new(rel).components() {
            use std::path::Component::*;
            match part {
                Normal(p) => acc.push(p),
                ParentDir => {
                    return Err("路径不允许包含 ..".into());
                }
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

fn git(root: &str, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|e| format!("无法执行 git: {e}"))
}

fn git_stdout(root: &str, args: &[&str]) -> Result<String, String> {
    let out = git(root, args)?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

// ---------- 项目创建 ----------

#[tauri::command]
fn proj_create(parent: String, name: String, ptype: String, description: String) -> Result<String, String> {
    let root = PathBuf::from(&parent).join(&name);
    if root.exists() {
        return Err(format!("目录已存在: {}", root.display()));
    }
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    for d in PROJECT_DIRS {
        fs::create_dir_all(root.join(d)).map_err(|e| e.to_string())?;
    }
    fs::write(root.join(".gitignore"), GITIGNORE).map_err(|e| e.to_string())?;
    let today = Local::now().format("%Y-%m-%d");
    // frontmatter 为 AI 与索引管线提供结构化元数据（type/created/tags），正文保持人读优先
    let project_md = format!(
        "---\ntype: \"{ptype}\"\ncreated: {today}\nupdated: {today}\ntags: []\n---\n\n# {name}\n\n## 目标与要解决的问题\n\n{description}\n\n## 常用参考文献\n\n<!-- 每行一条：@短标签（姓 年份 标题缩写）→ Zotero 条目；@…@ 匹配优先查这里 -->\n"
    );
    fs::write(root.join("project.md"), project_md).map_err(|e| e.to_string())?;
    Ok(root.to_string_lossy().to_string())
}

// ---------- 文件树 ----------

fn scan_dir(base: &Path, dir: &Path, rel_prefix: &str, depth: usize, show_hidden: bool) -> Result<Vec<FsItem>, String> {
    if depth > 12 {
        return Ok(vec![]);
    }
    let mut items = Vec::new();
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .collect();
    entries.sort_by_key(|e| e.file_name());

    let mut dirs = Vec::new();
    let mut files = Vec::new();
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && !show_hidden {
            continue; // 跳过隐藏文件与 .git（「显示隐藏文件」开启后可见，淡显由前端处理）
        }
        // 封面只由外观 UI 改写：.cover.jpg 永不入树；旧版 cover.jpg（根目录）同样隐藏
        if name == imaging::COVER_REL || (depth == 0 && name == imaging::LEGACY_COVER_REL) {
            continue;
        }
        let path = e.path();
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let meta = e.metadata().map_err(|x| x.to_string())?;
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs());
        if meta.is_dir() {
            dirs.push(FsItem {
                id: rel.clone(),
                name,
                rel: rel.clone(),
                kind: "dir".into(),
                modified_at,
                children: Some(scan_dir(base, &path, &rel, depth + 1, show_hidden)?),
            });
        } else {
            files.push(FsItem {
                id: rel.clone(),
                name,
                rel,
                kind: "file".into(),
                modified_at,
                children: None,
            });
        }
    }
    items.extend(dirs);
    items.extend(files);
    let _ = base;
    Ok(items)
}

#[tauri::command]
fn proj_exists(root: String) -> bool {
    // 供启动时清理项目列表：磁盘上已不存在的项目（被删除/移动）自动移除
    PathBuf::from(&root).is_dir()
}

#[tauri::command]
fn proj_list(root: String, show_hidden: bool) -> Result<Vec<FsItem>, String> {
    let base = proj_abs(&root, "")?;
    scan_dir(&base, &base, "", 0, show_hidden)
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ac = a.chars().peekable();
    let mut bc = b.chars().peekable();
    while let (Some(x), Some(y)) = (ac.peek(), bc.peek()) {
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let mut an = String::new();
            let mut bn = String::new();
            while let Some(c) = ac.peek().filter(|c| c.is_ascii_digit()) {
                an.push(*c);
                ac.next();
            }
            while let Some(c) = bc.peek().filter(|c| c.is_ascii_digit()) {
                bn.push(*c);
                bc.next();
            }
            let at = an.trim_start_matches('0');
            let bt = bn.trim_start_matches('0');
            let ord = at.len().cmp(&bt.len()).then_with(|| at.cmp(bt));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
        } else {
            let ord = x.cmp(y);
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            ac.next();
            bc.next();
        }
    }
    ac.next().cmp(&bc.next())
}

fn front_matter_image(text: &str) -> Option<String> {
    let mut lines = text.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        if key.trim() == "image" {
            let value = value.trim().trim_matches('"').trim_matches('\'');
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn resolve_note_asset(root: &str, dir: &Path, value: &str) -> Option<PathBuf> {
    let value = value.trim().trim_matches('"').trim_matches('\'');
    if value.is_empty() {
        return None;
    }
    let p = Path::new(value);
    let direct = if p.is_absolute() { p.to_path_buf() } else { dir.join(p) };
    if direct.is_file() {
        return Some(direct);
    }
    proj_abs(root, value).ok().filter(|p| p.is_file())
}

fn image_ext(path: &Path) -> bool {
    path.extension()
        .map(|e| matches!(e.to_string_lossy().to_ascii_lowercase().as_ref(), "jpg" | "jpeg" | "png"))
        .unwrap_or(false)
}

fn pdf_ext(path: &Path) -> bool {
    path.extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case("pdf"))
        .unwrap_or(false)
}

/// 手写翻牌对照的页面资源：保留原图时逐页用图片，否则由前端按页渲染 PDF。
#[tauri::command]
fn note_compare_assets(root: String, rel: String) -> Result<NoteCompareAssets, String> {
    let abs = proj_abs(&root, &rel)?;
    if !abs.is_file() {
        return Err(format!("找不到：{rel}"));
    }
    let dir = abs.parent().ok_or("路径异常")?;
    let text = fs::read_to_string(&abs).unwrap_or_default();
    let referenced = front_matter_image(&text).and_then(|v| resolve_note_asset(&root, dir, &v));
    let stem = abs.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();

    let mut images: Vec<PathBuf> = Vec::new();
    let mut pdf: Option<PathBuf> = None;
    if let Some(path) = referenced.as_ref().filter(|p| pdf_ext(p)) {
        pdf = Some(path.clone());
    }

    let mut page_images: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
        .unwrap_or_default();
    page_images.retain(|p| {
        p.is_file()
            && image_ext(p)
            && p.file_name()
                .map(|n| n.to_string_lossy().starts_with("page-"))
                .unwrap_or(false)
    });
    page_images.sort_by(|a, b| natural_cmp(&a.file_name().unwrap_or_default().to_string_lossy(), &b.file_name().unwrap_or_default().to_string_lossy()));
    if !page_images.is_empty() {
        images.extend(page_images);
    } else {
        let scan_dir = dir.join(".scan-pages");
        let mut scan_pages: Vec<PathBuf> = fs::read_dir(&scan_dir)
            .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
            .unwrap_or_default();
        scan_pages.retain(|p| {
            p.is_file()
                && image_ext(p)
                && p.file_name()
                    .map(|n| n.to_string_lossy().starts_with("page-"))
                    .unwrap_or(false)
        });
        scan_pages.sort_by(|a, b| natural_cmp(&a.file_name().unwrap_or_default().to_string_lossy(), &b.file_name().unwrap_or_default().to_string_lossy()));
        if !scan_pages.is_empty() {
            images.extend(scan_pages);
        } else {
            if let Some(path) = referenced.as_ref().filter(|p| image_ext(p)) {
                images.push(path.clone());
            }
            for ext in ["jpg", "jpeg", "png"] {
                let p = dir.join(format!("{stem}.{ext}"));
                if p.is_file() {
                    images.push(p);
                }
            }
        }
    }
    images.sort_by(|a, b| natural_cmp(&a.file_name().unwrap_or_default().to_string_lossy(), &b.file_name().unwrap_or_default().to_string_lossy()));
    images.dedup_by(|a, b| a == b);

    if pdf.is_none() {
        let candidates = [
            dir.join("note.pdf"),
            dir.join(format!("{stem}.pdf")),
            dir.join("note.scan.pdf"),
            dir.join(format!("{stem}.scan.pdf")),
        ];
        pdf = candidates.into_iter().find(|p| p.is_file());
    }
    if pdf.is_none() {
        let mut pdfs: Vec<PathBuf> = fs::read_dir(dir)
            .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).collect())
            .unwrap_or_default();
        pdfs.retain(|p| p.is_file() && pdf_ext(p));
        pdfs.sort();
        pdf = pdfs.into_iter().next();
    }

    let base = proj_abs(&root, "")?;
    let to_rel = |p: &Path| -> Option<String> {
        p.strip_prefix(&base)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
    };
    Ok(NoteCompareAssets {
        images: images.iter().filter_map(|p| to_rel(p)).collect(),
        pdf: pdf.as_ref().and_then(|p| to_rel(p)),
    })
}

/// 复制副本：同目录生成「名字 副本.ext」（冲突时 -2、-3…），目录则递归复制
#[tauri::command]
fn proj_duplicate(root: String, rel: String) -> Result<String, String> {
    let src = proj_abs(&root, &rel)?;
    if !src.exists() {
        return Err(format!("找不到：{rel}"));
    }
    let parent = src.parent().ok_or("路径异常")?;
    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let ext = src.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let is_dir = src.is_dir();
    let ext = if is_dir { String::new() } else { ext };
    let mut dst = parent.join(format!("{stem} 副本{ext}"));
    let mut n = 2;
    while dst.exists() {
        dst = parent.join(format!("{stem} 副本-{n}{ext}"));
        n += 1;
    }
    if is_dir {
        copy_dir_recursive(&src, &dst)?;
    } else {
        fs::copy(&src, &dst).map_err(|e| format!("复制失败：{e}"))?;
    }
    dst.strip_prefix(crate::proj_abs(&root, "")?)
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建目录失败：{e}"))?;
    for e in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let s = e.path();
        let d = dst.join(e.file_name());
        if s.is_dir() {
            copy_dir_recursive(&s, &d)?;
        } else {
            fs::copy(&s, &d).map_err(|e| format!("复制失败：{e}"))?;
        }
    }
    Ok(())
}

/// 在访达中显示（macOS `open -R`）；其他平台退化为打开所在目录
#[tauri::command]
fn reveal_in_finder(root: String, rel: String) -> Result<(), String> {
    let path = proj_abs(&root, &rel)?;
    if !path.exists() {
        return Err(format!("找不到：{rel}"));
    }
    let out = std::process::Command::new("open")
        .arg("-R")
        .arg(&path)
        .output()
        .map_err(|e| format!("调用访达失败：{e}"))?;
    if !out.status.success() {
        return Err(format!("访达打开失败：{}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(())
}

#[tauri::command]
fn proj_read(root: String, rel: String) -> Result<String, String> {
    let path = proj_abs(&root, &rel)?;
    fs::read_to_string(&path).map_err(|e| format!("读取失败 {rel}: {e}"))
}

// —— 图像内联预览：读文件 → base64 data URL（前端 <img> 直接渲染） ——

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64_ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_ALPHABET[n as usize & 63] as char } else { '=' });
    }
    out
}

#[tauri::command]
fn image_data_url(root: String, rel: String) -> Result<String, String> {
    let path = proj_abs(&root, &rel)?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        _ => return Err(format!("不支持的图像类型：{rel}")),
    };
    let data = fs::read(&path).map_err(|e| format!("读取失败 {rel}: {e}"))?;
    Ok(format!("data:{mime};base64,{}", b64_encode(&data)))
}

/// v0.12.16：PDF 首页缩略图快速通道——macOS 走 ImageIO（sips），带磁盘缓存。
/// 前端卡片画廊优先用它（约 0.2 秒/张），失败再回退 pdf.js。
/// v0.12.17：异步命令 + spawn_blocking——同步命令在主线程执行，多卡片并发生成时
/// 会把 UI 卡住（实测点卡片数秒无响应）。
#[tauri::command]
async fn pdf_thumb_data_url(root: String, rel: String, max_px: Option<u32>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || pdf_thumb_work(&root, &rel, max_px))
        .await
        .map_err(|e| format!("缩略图任务异常：{e}"))?
}

fn pdf_thumb_work(root: &str, rel: &str, max_px: Option<u32>) -> Result<String, String> {
    let max_px = max_px.unwrap_or(460).clamp(160, 1024);
    let path = proj_abs(root, rel)?;
    if !path.is_file() {
        return Err(format!("找不到文件：{}", path.display()));
    }
    #[cfg(target_os = "macos")]
    {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let meta = fs::metadata(&path).map_err(|e| format!("读取文件信息失败：{e}"))?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let mut hasher = DefaultHasher::new();
        path.to_string_lossy().hash(&mut hasher);
        mtime.hash(&mut hasher);
        meta.len().hash(&mut hasher);
        max_px.hash(&mut hasher);
        let key = format!("{:016x}", hasher.finish());
        let cache_dir = engine::tools_dir().join("thumbs");
        fs::create_dir_all(&cache_dir).map_err(|e| format!("创建缩略图缓存目录失败：{e}"))?;
        let out = cache_dir.join(format!("{key}.jpg"));
        if !out.is_file() {
            // 并发渲染同一张时各写各的临时文件，再原子改名，避免读到半截 JPEG
            let tmp = cache_dir.join(format!("{key}.{}.tmp.jpg", std::process::id()));
            let status = std::process::Command::new("/usr/bin/sips")
                .args(["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z"])
                .arg(max_px.to_string())
                .arg(&path)
                .arg("--out")
                .arg(&tmp)
                .status()
                .map_err(|e| format!("调用 sips 失败：{e}"))?;
            if !status.success() || !tmp.is_file() {
                let _ = fs::remove_file(&tmp);
                return Err("sips 未能生成 PDF 缩略图".to_string());
            }
            let data = fs::read(&tmp).map_err(|e| format!("读取缩略图失败：{e}"))?;
            let _ = fs::rename(&tmp, &out);
            return Ok(format!("data:image/jpeg;base64,{}", b64_encode(&data)));
        }
        let data = fs::read(&out).map_err(|e| format!("读取缩略图失败：{e}"))?;
        return Ok(format!("data:image/jpeg;base64,{}", b64_encode(&data)));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = max_px;
        Err("当前平台没有原生 PDF 缩略图通道".to_string())
    }
}

/// v0.12.1：facet 视频缩略图取首帧用（mp4/webm/mov）。大文件直接拒绝，避免把长视频整体 base64 进内存。
const MAX_MEDIA_DATA_URL_BYTES: u64 = 32 * 1024 * 1024;
#[tauri::command]
fn media_data_url(root: String, rel: String) -> Result<String, String> {
    let path = proj_abs(&root, &rel)?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "m4v" => "video/mp4",
        "stl" => "model/stl",
        _ => return Err(format!("不支持的媒体类型：{rel}")),
    };
    let len = path.metadata().map_err(|e| e.to_string())?.len();
    if len > MAX_MEDIA_DATA_URL_BYTES {
        return Err("媒体文件超过 32MB，暂不加载".to_string());
    }
    let data = fs::read(&path).map_err(|e| format!("读取失败 {rel}: {e}"))?;
    Ok(format!("data:{mime};base64,{}", b64_encode(&data)))
}

#[tauri::command]
fn proj_write(root: String, rel: String, content: String) -> Result<(), String> {
    let path = proj_abs(&root, &rel)?;
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    fs::write(&path, &content).map_err(|e| format!("写入失败 {rel}: {e}"))?;
    // v0.10.54：手写笔记落盘即同步 front matter refs（幂等，一致则不重写）
    if is_note_md(&rel) {
        let _ = sync_note_refs(&path);
    }
    Ok(())
}

/// 手写笔记 = notes/ 下的 .md（refs 字段只在这类文件上维护）
fn is_note_md(rel: &str) -> bool {
    rel.to_lowercase().ends_with(".md") && (rel.starts_with("notes/") || rel.contains("/notes/"))
}

/// 解析正文 @引用并把归一化结果写进 front matter refs 行；有变化才写盘。
/// 返回 (refs 列表, 是否有变更)。
fn sync_note_refs(path: &std::path::Path) -> Option<(Vec<String>, bool)> {
    let text = fs::read_to_string(path).ok()?;
    let refs = engine::parse_note_refs(&text);
    let new_text = engine::inject_fm_refs(&text, &refs)?;
    fs::write(path, &new_text).ok()?;
    Some((refs, true))
}

#[derive(serde::Serialize)]
struct RefsSyncResult {
    refs: Vec<String>,
    changed: bool,
}

/// 手动同步某笔记的 refs 字段（树右键「同步引用」；正常落盘会自动同步，此为兜底/排查入口）
#[tauri::command]
fn refs_sync(root: String, rel: String) -> Result<RefsSyncResult, String> {
    let path = proj_abs(&root, &rel)?;
    if !is_note_md(&rel) {
        return Err("refs 同步只支持 notes/ 下的手写笔记".into());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读取失败 {rel}: {e}"))?;
    let refs = engine::parse_note_refs(&text);
    match engine::inject_fm_refs(&text, &refs) {
        Some(new_text) => {
            fs::write(&path, &new_text).map_err(|e| format!("写入失败 {rel}: {e}"))?;
            Ok(RefsSyncResult { refs, changed: true })
        }
        None => Ok(RefsSyncResult { refs, changed: false }),
    }
}

#[tauri::command]
fn proj_mkdir(root: String, rel: String) -> Result<(), String> {
    let path = proj_abs(&root, &rel)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn proj_rename(root: String, rel: String, new_name: String) -> Result<(), String> {
    if rel.is_empty() {
        return Err("不允许重命名项目根目录".into());
    }
    let name = new_name.trim();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    if name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return Err("名称不能包含路径分隔符".into());
    }
    let path = proj_abs(&root, &rel)?;
    if !path.exists() {
        return Err(format!("路径不存在: {rel}"));
    }
    let target = path
        .parent()
        .ok_or_else(|| "无父目录".to_string())?
        .join(name);
    if target.exists() {
        return Err(format!("已存在同名项: {name}"));
    }
    fs::rename(&path, &target).map_err(|e| format!("重命名失败 {rel}: {e}"))
}

#[tauri::command]
fn proj_move(root: String, from: String, to: String) -> Result<(), String> {
    if from.is_empty() || to.is_empty() {
        return Err("源路径和目标路径都不能为空".into());
    }
    if from == to {
        return Ok(());
    }
    let src = proj_abs(&root, &from)?;
    let dst = proj_abs(&root, &to)?;
    if !src.exists() {
        return Err(format!("路径不存在: {from}"));
    }
    if dst.starts_with(&src) {
        return Err("不能将条目移动到自身或其子目录".into());
    }
    if dst.exists() {
        return Err(format!("目标位置已存在同名项: {to}"));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }
    fs::rename(&src, &dst).map_err(|e| format!("移动失败 {from} → {to}: {e}"))
}

/// 将文件或整包目录移到项目内的 .researchfusion/trash，并返回可恢复的回收站相对路径。
#[tauri::command]
fn proj_trash(root: String, rel: String) -> Result<String, String> {
    if rel.is_empty() {
        return Err("不允许删除项目根目录".into());
    }
    let src = proj_abs(&root, &rel)?;
    if !src.exists() {
        return Err(format!("路径不存在: {rel}"));
    }
    let name = src.file_name().ok_or_else(|| "无法确定条目名称".to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest_rel = format!(".researchfusion/trash/{stamp}-{}/{}", std::process::id(), rel);
    let dest = proj_abs(&root, &dest_rel)?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建回收站目录失败: {e}"))?;
    }
    // 保留原文件名；undo 用原 rel 反填整个项目内路径，不使用这里的垃圾名。
    let _ = name;
    fs::rename(&src, &dest).map_err(|e| format!("移入回收站失败: {e}"))?;
    Ok(dest_rel)
}

#[tauri::command]
fn proj_remove(root: String, rel: String) -> Result<(), String> {
    if rel.is_empty() {
        return Err("不允许删除项目根目录".into());
    }
    let path = proj_abs(&root, &rel)?;
    if path.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| e.to_string())
    } else {
        fs::remove_file(&path).map_err(|e| e.to_string())
    }
}

/// 项目菜单的显式删除入口。与 proj_remove 分开，避免现有文件操作误删项目根目录。
#[tauri::command]
fn proj_delete(root: String) -> Result<(), String> {
    let path = proj_abs(&root, "")?;
    if path.parent().is_none() {
        return Err("不允许删除文件系统根目录".into());
    }
    if !path.is_dir() {
        return Err("项目根目录不是文件夹".into());
    }
    fs::remove_dir_all(&path).map_err(|e| format!("删除项目目录失败: {e}"))
}

// ---------- git ----------

#[tauri::command]
fn git_init(root: String) -> Result<(), String> {
    // 原则：git 初始化任何一步失败都不阻塞项目创建（前端已先行登记项目）。
    // 没有全局身份的新机器上 commit 会失败，这里给仓库补一个本地兜底身份。
    let _ = git_stdout(&root, &["init", "-b", "main"]);
    if git_stdout(&root, &["config", "user.email"]).is_err() {
        let _ = git_stdout(&root, &["config", "user.email", "research-hub@local"]);
        let _ = git_stdout(&root, &["config", "user.name", "FusionNotes"]);
    }
    // 首个空提交，保证 rev-list/状态始终有基线
    let _ = git_stdout(&root, &["commit", "--allow-empty", "-m", "ResearchFusion 初始化"]);
    Ok(())
}

fn status_of(root: &str) -> Result<GitStatus, String> {
    let version = git_stdout(root, &["--version"]);
    if version.is_err() {
        return Ok(GitStatus {
            available: false,
            dirty: false,
            last_snapshot_at: None,
            total_commits: 0,
            current_branch: "-".into(),
        });
    }
    let branch = git_stdout(root, &["branch", "--show-current"]).unwrap_or_else(|_| "main".into());
    let dirty = !git_stdout(root, &["status", "--porcelain"])?.is_empty();
    let total = git_stdout(root, &["rev-list", "--count", "HEAD"])
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let last = git_stdout(root, &["log", "-1", "--format=%cI"]).ok().filter(|s| !s.is_empty());
    Ok(GitStatus {
        available: true,
        dirty,
        last_snapshot_at: last,
        total_commits: total,
        current_branch: branch,
    })
}

#[tauri::command]
fn git_status(root: String) -> Result<GitStatus, String> {
    search::ensure_git_repo(&root)?;
    status_of(&root)
}

#[tauri::command]
fn git_snapshot(root: String, message: Option<String>) -> Result<GitStatus, String> {
    search::ensure_git_repo(&root)?;
    let st = status_of(&root)?;
    if !st.available {
        return Ok(st);
    }
    if st.dirty {
        let _ = git_stdout(&root, &["add", "-A"])?;
        let changed = git_stdout(&root, &["status", "--porcelain"])?.lines().count();
        let msg = message.unwrap_or_else(|| {
            format!(
                "快照 {} · {} 处改动",
                Local::now().format("%Y-%m-%d %H:%M"),
                changed
            )
        });
        let _ = git_stdout(&root, &["commit", "-m", &msg])?;
    }
    status_of(&root)
}

/// v0.13.32：老项目 .gitignore 幂等补 `cas/` 规则（CAS 产物可重跑生成，不进 git 快照）。
#[tauri::command]
fn ensure_gitignore_cas(root: String) -> Result<bool, String> {
    let gi = proj_abs(&root, ".gitignore")?;
    let text = fs::read_to_string(&gi).unwrap_or_default();
    if text.lines().any(|l| {
        let t = l.trim();
        t == "cas/" || t == "**/cas/" || t == "/cas/"
    }) {
        return Ok(false);
    }
    use std::io::Write;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&gi)
        .map_err(|e| e.to_string())?;
    let prefix = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
    f.write_all(format!("{prefix}# CAS 图形/输出产物（可重跑生成，不进 git 快照）\ncas/\n").as_bytes())
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CleanCasReport {
    removed: usize,
    bytes: u64,
}

fn dir_size(p: &Path) -> u64 {
    fn walk(dir: &Path, acc: &mut u64) {
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, acc);
                } else if let Ok(m) = e.metadata() {
                    *acc += m.len();
                }
            }
        }
    }
    let mut acc = 0;
    walk(p, &mut acc);
    acc
}

fn clean_cas_dir(cas_dir: &Path, removed: &mut usize, bytes: &mut u64) {
    let Ok(rd) = fs::read_dir(cas_dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        // 仅删我们创建的产物目录（含控制文件），避免误删用户同名 cas/ 目录里的自有文件
        let ours = ["status.txt", "output.txt", "artifacts.txt"]
            .iter()
            .any(|f| p.join(f).is_file());
        if !ours {
            continue;
        }
        *bytes += dir_size(&p);
        if fs::remove_dir_all(&p).is_ok() {
            *removed += 1;
        }
    }
    if fs::read_dir(cas_dir).map(|mut rd| rd.next().is_none()).unwrap_or(false) {
        let _ = fs::remove_dir(cas_dir);
    }
}

/// 清理项目内所有 CAS 产物目录（<bundle>/cas/<id>/ 与根 cas/<id>/），返回删除数量与释放字节。
#[tauri::command]
fn clean_cas_artifacts(root: String) -> Result<CleanCasReport, String> {
    let base = proj_abs(&root, "")?;
    let mut removed = 0usize;
    let mut bytes = 0u64;
    fn walk(dir: &Path, removed: &mut usize, bytes: &mut u64) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            if name == ".git" || name == ".researchfusion" || name == "node_modules" {
                continue;
            }
            if name == "cas" {
                clean_cas_dir(&p, removed, bytes);
                continue;
            }
            walk(&p, removed, bytes);
        }
    }
    walk(&base, &mut removed, &mut bytes);
    Ok(CleanCasReport { removed, bytes })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NormalizeBundlesReport {
    /// 被改名目录的 [旧rel, 新rel]（不带 .md 后缀的新旧目录相对路径，供最近打开/Tab 修正）
    renamed: Vec<[String; 2]>,
    /// 重写路径引用的文本文件数
    rewritten: usize,
}

fn rewrite_bundle_refs(base: &Path, pairs: &[(String, String)]) -> usize {
    fn walk(dir: &Path, pairs: &[(String, String)], count: &mut usize) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if p.is_dir() {
                if name == ".git" || name == ".researchfusion" || name == "node_modules" || name == "cas" {
                    continue;
                }
                walk(&p, pairs, count);
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if !(lower.ends_with(".md") || lower.ends_with(".json")) {
                continue;
            }
            let Ok(text) = fs::read_to_string(&p) else { continue };
            let mut next = text.clone();
            for (from, to) in pairs {
                if next.contains(from.as_str()) {
                    next = next.replace(from.as_str(), to.as_str());
                }
            }
            if next != text && fs::write(&p, next).is_ok() {
                *count += 1;
            }
        }
    }
    let mut count = 0;
    walk(base, pairs, &mut count);
    count
}

/// v0.13.32：可选目录规范化（用户手动触发，调用前应先 git 快照）——
/// 把 literature/<dir>/ 与 notes/<dir>/ 改名为 <dir>.md/，并重写 md/json 里的路径引用。
/// 幂等：已是 <dir>.md/ 的目录跳过；重名/失败不覆盖。
#[tauri::command]
fn normalize_bundle_dirs(root: String) -> Result<NormalizeBundlesReport, String> {
    let base = proj_abs(&root, "")?;
    let mut renamed: Vec<[String; 2]> = Vec::new();
    let mut pairs: Vec<(String, String)> = Vec::new();
    for top in ["literature", "notes"] {
        let container = base.join(top);
        let Ok(rd) = fs::read_dir(&container) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let old = e.file_name().to_string_lossy().to_string();
            if old.starts_with('.') || old.to_ascii_lowercase().ends_with(".md") {
                continue;
            }
            let new_name = format!("{old}.md");
            let dest = container.join(&new_name);
            if dest.exists() {
                continue;
            }
            if fs::rename(&p, &dest).is_err() {
                continue;
            }
            pairs.push((format!("{top}/{old}/"), format!("{top}/{new_name}/")));
            renamed.push([format!("{top}/{old}"), format!("{top}/{new_name}")]);
        }
    }
    let rewritten = if pairs.is_empty() { 0 } else { rewrite_bundle_refs(&base, &pairs) };
    Ok(NormalizeBundlesReport { renamed, rewritten })
}

// ---------- OCR 质检（v0.12.9，桌面） ----------

/// 对 literature/<slug> 做 PDF vs Markdown 质检并写 `.rfocr.json`。
#[tauri::command]
fn ocr_audit(root: String, dir_rel: String) -> Result<serde_json::Value, String> {
    let health = ocr_quality::audit(&root, &dir_rel)?;
    serde_json::to_value(health).map_err(|e| e.to_string())
}

/// 读取已有质检报告（无报告返回 None）。
#[tauri::command]
fn ocr_health(root: String, dir_rel: String) -> Result<Option<serde_json::Value>, String> {
    match ocr_quality::read(&root, &dir_rel)? {
        Some(health) => Ok(Some(serde_json::to_value(health).map_err(|e| e.to_string())?)),
        None => Ok(None),
    }
}

/// 显式修复：删除残留的跑动页眉/页脚独立行，并重新质检。
#[tauri::command]
fn ocr_apply_chrome_fix(root: String, dir_rel: String) -> Result<serde_json::Value, String> {
    let fix = ocr_quality::apply_chrome_fix(&root, &dir_rel)?;
    serde_json::to_value(fix).map_err(|e| e.to_string())
}

// ---------- Zotero 文献导入 ----------

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItem {
    key: String,
    title: String,
    year: String,
    creators: String, // "Last, First; Last2, First2"
    item_type: String,
    pdf_key: Option<String>,   // PDF 附件 item key（storage 目录名）
    pdf_name: Option<String>,  // 文件名（storage: 后的部分）
    // v0.6.19（iOS 先受益）：期刊/会议/书名与 DOI——API 返回里现成，此前解析时丢弃了
    publication_title: String,
    doi: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    slug: String,
    rel_dir: String,   // literature/<slug>
    rel_paper: String, // literature/<slug>/paper.md
    rel_bib: String,   // literature/<slug>/entry.bib
    /// v0.10.63：目标文献此前已拉取过——不重复入库，返回现有目录
    already: bool,
}

/// Zotero 快照：把 zotero.sqlite（连同 -wal）复制到临时文件再打开。
/// 这样无论 Zotero 是否在运行、持有何种锁，查询都不会再撞 database is locked；
/// 用完自动删除临时文件。WAL 帧带累积校验和，复制到一半的新帧会被自动忽略，安全。
struct ZotSnap(PathBuf);

impl Drop for ZotSnap {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(PathBuf::from(format!("{}-wal", self.0.display())));
    }
}

static SNAP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn zot_open(db: &Path) -> Result<(rusqlite::Connection, ZotSnap), String> {
    let seq = SNAP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let snap = std::env::temp_dir().join(format!(
        "research-hub-zotero-{}-{seq}.sqlite",
        std::process::id()
    ));
    let mut last_err = String::new();
    // 复制重试 2 次：万一撞上 Zotero checkpoint 重写主库（读到撕裂页），换个瞬间再试
    for _attempt in 0..2 {
        std::fs::copy(db, &snap)
            .map_err(|e| format!("无法复制 Zotero 数据库：{e}"))?;
        // 连 WAL 一起复制（若存在）：拿到的是最近一次 checkpoint 之后的最新已提交数据
        let wal = PathBuf::from(format!("{}-wal", db.display()));
        if wal.exists() {
            let _ = std::fs::copy(&wal, format!("{}-wal", snap.display()));
        }
        // 临时副本用读写模式打开：只读模式无法为 WAL 恢复创建 -shm
        match rusqlite::Connection::open(&snap) {
            Ok(conn) => {
                // 轻量探活：确认复制出来的库可读（捕获撕裂页/损坏）
                if let Err(e) = conn.query_row("SELECT 1 FROM items LIMIT 1", [], |_| Ok(())) {
                    last_err = format!("{e}");
                    continue;
                }
                return Ok((conn, ZotSnap(snap)));
            }
            Err(e) => last_err = format!("{e}"),
        }
    }
    Err(format!("无法打开 Zotero 数据库快照：{last_err}"))
}

fn zot_field(conn: &rusqlite::Connection, item_id: i64, field: &str) -> Option<String> {
    conn.query_row(
        "SELECT v.value FROM itemData d
         JOIN itemDataValues v ON v.valueID = d.valueID
         JOIN fields f ON f.fieldID = d.fieldID
         WHERE d.itemID = ?1 AND f.fieldName = ?2",
        rusqlite::params![item_id, field],
        |r| r.get(0),
    )
    .ok()
}

fn zot_creators(conn: &rusqlite::Connection, item_id: i64) -> Vec<(String, String)> {
    let mut stmt = match conn.prepare(
        "SELECT c.lastName, c.firstName FROM itemCreators ic
         JOIN creators c ON c.creatorID = ic.creatorID
         JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID
         WHERE ic.itemID = ?1 AND ct.creatorType = 'author'
         ORDER BY ic.orderIndex",
    ) {
        Ok(s) => s,
        Err(_) => return vec![],
    };
    let rows = stmt.query_map(rusqlite::params![item_id], |r| {
        Ok((r.get::<_, String>(0).unwrap_or_default(), r.get::<_, String>(1).unwrap_or_default()))
    });
    rows.map(|r| r.filter_map(|x| x.ok()).collect()).unwrap_or_default()
}

fn zot_year(date: &str) -> String {
    let bytes = date.as_bytes();
    for w in bytes.windows(4) {
        if w.iter().all(|b| b.is_ascii_digit()) {
            return String::from_utf8_lossy(w).to_string();
        }
    }
    String::new()
}

/// Zotero 数据目录解析：留空默认 ~/Zotero（与各 zotero_* 命令行为一致）
fn zot_dir_or_default(zotero_dir: &str) -> Result<PathBuf, String> {
    if zotero_dir.trim().is_empty() {
        let home = dirs_home().ok_or("无法确定主目录，请在设置中指定 Zotero 数据目录")?;
        Ok(home.join("Zotero"))
    } else {
        Ok(PathBuf::from(zotero_dir))
    }
}

#[tauri::command]
fn zotero_list(zotero_dir: String) -> Result<Vec<ZoteroItem>, String> {
    let db = zot_dir_or_default(&zotero_dir)?.join("zotero.sqlite");
    if !db.exists() {
        return Err(format!("找不到 Zotero 数据库：{}", db.display()));
    }
    let (conn, _snap) = zot_open(&db)?;
    // 单条 SQL 取全库条目（不再限最近 300/800 条）：标题/日期/作者/PDF 用标量子查询带出，
    //  author + editor 一并纳入作者串，保证按作者名能搜到所有文献
    let mut stmt = conn
        .prepare(
            "SELECT i.itemID, i.key, t.typeName,
                (SELECT v.value FROM itemData d
                   JOIN itemDataValues v ON v.valueID = d.valueID
                   JOIN fields f ON f.fieldID = d.fieldID
                  WHERE d.itemID = i.itemID AND f.fieldName = 'title') AS title,
                (SELECT v.value FROM itemData d
                   JOIN itemDataValues v ON v.valueID = d.valueID
                   JOIN fields f ON f.fieldID = d.fieldID
                  WHERE d.itemID = i.itemID AND f.fieldName = 'date') AS date,
                (SELECT GROUP_CONCAT(c.lastName ||
                          CASE WHEN c.firstName <> '' THEN ', ' || c.firstName ELSE '' END, '; ')
                   FROM itemCreators ic
                   JOIN creators c ON c.creatorID = ic.creatorID
                   JOIN creatorTypes ct ON ct.creatorTypeID = ic.creatorTypeID
                  WHERE ic.itemID = i.itemID
                    AND ct.creatorType IN ('author','editor')) AS authors,
                (SELECT i2.key || ':' || a.path
                   FROM itemAttachments a
                   JOIN items i2 ON i2.itemID = a.itemID
                  WHERE a.parentItemID = i.itemID AND a.contentType = 'application/pdf'
                    AND a.path LIKE 'storage:%' LIMIT 1) AS pdf
             FROM items i
             JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
             WHERE t.typeName NOT IN ('attachment','note','annotation')
               AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
             ORDER BY i.dateAdded DESC",
        )
        .map_err(|e| format!("Zotero 查询失败：{e}"))?;
    let rows = stmt
        .query_map([], |r| {
            let title: Option<String> = r.get(3)?;
            let date: Option<String> = r.get(4)?;
            let authors: Option<String> = r.get(5)?;
            let pdf: Option<String> = r.get(6)?;
            let (pdf_key, pdf_name) = pdf
                .and_then(|p| {
                    p.split_once(':')
                        .map(|(k, n)| (k.to_string(), n.trim_start_matches("storage:").to_string()))
                })
                .map(|(k, n)| (Some(k), Some(n)))
                .unwrap_or((None, None));
            Ok(ZoteroItem {
                key: r.get(1)?,
                title: title
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| "（无标题）".into()),
                year: date.map(|d| zot_year(&d)).unwrap_or_default(),
                creators: authors.unwrap_or_default(),
                item_type: r.get(2)?,
                pdf_key,
                pdf_name,
                // 桌面本地库路径：期刊/DOI 未随查询带出（桌面列表也不展示），留空
                publication_title: String::new(),
                doi: String::new(),
            })
        })
        .map_err(|e| format!("Zotero 查询失败：{e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("Zotero 查询失败：{e}"))?);
    }
    Ok(out)
}

/// v0.11.57：悬停未解析 @slug → 按引用名在 Zotero 本地库里精确找条目（悬停查 Zotero）。
/// 匹配口径与导入命名完全一致（lit_slug）：完整 slug 不区分大小写相等，或与无短标题的
/// 基段（作者+年份/nd）相等——手写笔记里的 @ 引用常省略 -短标题 尾巴。
/// 年份提示（基段末尾 4 位数字）先过滤候选，避免全库逐条算 slug；无本地库/找不到返回 Ok(None)。
#[tauri::command]
fn zotero_lookup(zotero_dir: String, key: String) -> Result<Option<ZoteroItem>, String> {
    let db = zot_dir_or_default(&zotero_dir)?.join("zotero.sqlite");
    if !db.exists() {
        return Ok(None);
    }
    let (conn, _snap) = zot_open(&db)?;
    let want = key.trim().trim_start_matches('@').to_lowercase();
    if want.is_empty() {
        return Ok(None);
    }
    zot_lookup_match(&conn, &want)
}

/// v0.11.57 起的匹配核心（v0.11.58 抽出复用）：在已打开的 Zotero 连接里按引用名找条目。
/// want 须已小写、去 @；命中规则 = lit_slug 完整 slug 或「作者+年份」基段，年份按尾部 4 位数字收窄。
fn zot_lookup_match(conn: &rusqlite::Connection, want: &str) -> Result<Option<ZoteroItem>, String> {
    let base = want.split('-').next().unwrap_or(want).to_string();
    let tail4: String = base.chars().rev().take(4).collect::<String>().chars().rev().collect();
    let year_hint = if tail4.len() == 4 && tail4.chars().all(|c| c.is_ascii_digit()) { tail4 } else { String::new() };
    let mut stmt = conn
        .prepare(
            "SELECT i.itemID, i.key, t.typeName,
                (SELECT v.value FROM itemData d
                   JOIN itemDataValues v ON v.valueID = d.valueID
                   JOIN fields f ON f.fieldID = d.fieldID
                  WHERE d.itemID = i.itemID AND f.fieldName = 'title') AS title,
                (SELECT v.value FROM itemData d
                   JOIN itemDataValues v ON v.valueID = d.valueID
                   JOIN fields f ON f.fieldID = d.fieldID
                  WHERE d.itemID = i.itemID AND f.fieldName = 'date') AS date,
                (SELECT i2.key || ':' || a.path
                   FROM itemAttachments a
                   JOIN items i2 ON i2.itemID = a.itemID
                  WHERE a.parentItemID = i.itemID AND a.contentType = 'application/pdf'
                    AND a.path LIKE 'storage:%' LIMIT 1) AS pdf
             FROM items i
             JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
             WHERE t.typeName NOT IN ('attachment','note','annotation')
               AND i.itemID NOT IN (SELECT itemID FROM deletedItems)",
        )
        .map_err(|e| format!("Zotero 查询失败：{e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|e| format!("Zotero 查询失败：{e}"))?;
    for row in rows {
        let (item_id, ikey, itype, title, date, pdf) =
            row.map_err(|e| format!("Zotero 查询失败：{e}"))?;
        let title = title.filter(|t| !t.is_empty());
        let Some(title) = title else { continue };
        let year = date.as_deref().map(zot_year).unwrap_or_default();
        if !year_hint.is_empty() && year != year_hint {
            continue;
        }
        let creators = zot_creators(&conn, item_id);
        let author_part = author_slug_part(&creators);
        let slug_base = format!("{author_part}{}", if year.is_empty() { "nd".to_string() } else { year.clone() });
        let slug = lit_slug(&author_part, &year, &title, zot_field(&conn, item_id, "shortTitle").as_deref());
        if slug.to_lowercase() == want || slug_base.to_lowercase() == want {
            let creators_str = creators
                .iter()
                .map(|(l, f)| if f.is_empty() { l.clone() } else { format!("{l}, {f}") })
                .collect::<Vec<_>>()
                .join("; ");
            let (pdf_key, pdf_name) = pdf
                .and_then(|p| p.split_once(':').map(|(k, n)| (k.to_string(), n.trim_start_matches("storage:").to_string())))
                .map(|(k, n)| (Some(k), Some(n)))
                .unwrap_or((None, None));
            return Ok(Some(ZoteroItem {
                key: ikey,
                title,
                year,
                creators: creators_str,
                item_type: itype,
                pdf_key,
                pdf_name,
                // 桌面本地库路径：期刊/DOI 留空（见 zotero_list 同注）
                publication_title: String::new(),
                doi: String::new(),
            }));
        }
    }
    Ok(None)
}

/// @ 锚点作者段：1 作者=姓；2 作者=姓-姓；≥3 作者=各姓首字母按序拼接（如 zwl）；无作者=ref
pub(crate) fn author_slug_part(creators: &[(String, String)]) -> String {
    let lasts: Vec<String> = creators
        .iter()
        .map(|(l, _)| slugify(l))
        .filter(|s| !s.is_empty())
        .collect();
    match lasts.len() {
        0 => "ref".into(),
        1 => lasts[0].clone(),
        // 用户范例：@SmithYoung2026-…（两姓直接相连，无连字符）
        2 => lasts.join(""),
        _ => lasts
            .iter()
            .map(|l| l.chars().next().unwrap_or('x').to_string())
            .collect::<Vec<_>>()
            .join(""),
    }
}

/// v0.11.51（用户裁定）：文献目录名 = 参考文献引用名-文章的短标题。
/// 短标题优先取 Zotero shortTitle 字段；没有则在主标题首个分隔符
///（:：,，.。—–-）处截断；只留 ascii 字母数字（与 author_slug_part 同口径），
/// 折叠连字符，限 30 字符；推不出（如纯中文书名）返回 ""——调用方就不加尾巴。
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

/// v0.11.51：文献目录引用名 = 作者部+年份（原 slug），再接 -短标题（推得出才接）。
pub(crate) fn lit_slug(author_part: &str, year: &str, title: &str, short_title: Option<&str>) -> String {
    let base = format!("{author_part}{}", if year.is_empty() { "nd".into() } else { year.to_string() });
    let short = short_title_part(title, short_title);
    if short.is_empty() {
        base
    } else {
        format!("{base}-{short}")
    }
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

// ---------- Zotero 标注拉取 ----------

struct ZotAnnotation {
    ann_type: String,
    text: Option<String>,
    comment: Option<String>,
    color: Option<String>,
    page_label: Option<String>,
}

/// 标注的挂载点：Zotero 的标注挂在 **PDF 附件条目**上（itemAnnotations.parentItemID = 附件 itemID），
/// 不是顶层 book/article 条目——这是此前拉取恒为 0 条的根因。
/// key 本身是 PDF 附件时直接用；否则找它的 PDF 附件子条目；都没有则退回条目自身（兜底）。
fn zot_ann_parent(conn: &rusqlite::Connection, item_id: i64) -> i64 {
    let self_att = conn
        .query_row(
            "SELECT itemID FROM itemAttachments WHERE itemID = ?1 AND contentType = 'application/pdf'",
            rusqlite::params![item_id],
            |r| r.get::<_, i64>(0),
        )
        .ok();
    if let Some(id) = self_att {
        return id;
    }
    conn.query_row(
        "SELECT itemID FROM itemAttachments WHERE parentItemID = ?1 AND contentType = 'application/pdf' ORDER BY itemID LIMIT 1",
        rusqlite::params![item_id],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(item_id)
}

/// 读取一条文献（或其 PDF 附件）上的全部内部标注（高亮/下划线/文本框/区域截图/笔记），
/// 按 sortIndex（页码|偏移|纵坐标 定长串，字典序即阅读顺序）排序。
/// isExternal 列是 Zotero 7 新增（EPUB/网页快照的外部标注）：列存在才过滤，Zotero 6 不炸。
/// 查询错误向上抛——不再静默返回空列表掩盖故障。
fn zot_annotations(conn: &rusqlite::Connection, item_id: i64) -> Result<Vec<ZotAnnotation>, String> {
    let parent = zot_ann_parent(conn, item_id);
    let has_external = conn
        .query_row(
            "SELECT 1 FROM pragma_table_info('itemAnnotations') WHERE name = 'isExternal'",
            [],
            |_| Ok(()),
        )
        .is_ok();
    let sql = if has_external {
        "SELECT type, text, comment, color, pageLabel FROM itemAnnotations
         WHERE parentItemID = ?1 AND isExternal = 0 ORDER BY sortIndex"
    } else {
        "SELECT type, text, comment, color, pageLabel FROM itemAnnotations
         WHERE parentItemID = ?1 ORDER BY sortIndex"
    };
    let mut stmt = conn.prepare(sql).map_err(|e| format!("标注查询失败（itemAnnotations 表结构不符，Zotero 版本过旧？）：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params![parent], |r| {
            Ok(ZotAnnotation {
                ann_type: r.get::<_, String>(0).unwrap_or_default(),
                text: r.get(1).ok(),
                comment: r.get(2).ok(),
                color: r.get(3).ok(),
                page_label: r.get(4).ok(),
            })
        })
        .map_err(|e| format!("标注读取失败：{e}"))?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

/// Zotero 颜色值 → 圆点符号（默认值表，未知颜色回落灰点）
fn color_dot(color: &Option<String>) -> &'static str {
    match color.as_deref() {
        Some(c) if c.contains("ffd400") => "🟡",
        Some(c) if c.contains("ff5252") => "🔴",
        Some(c) if c.contains("5fb236") => "🟢",
        Some(c) if c.contains("2ea8e5") => "🔵",
        Some(c) if c.contains("e56eee") => "🟣",
        Some(c) if c.contains("f19837") => "🟠",
        Some(_) => "⚪",
        None => "⚪",
    }
}

fn ann_type_label(t: &str) -> &str {
    match t {
        "highlight" => "高亮",
        "underline" => "下划线",
        "strikeout" => "删除线",
        "text" => "文本框",
        "image" => "区域截图",
        "note" => "笔记",
        "ink" => "墨迹",
        other => other,
    }
}

/// 渲染 annotations.md：frontmatter + 按页归组列表
fn render_annotations(zotero_key: &str, title: &str, anns: &[ZotAnnotation]) -> String {
    let today = Local::now().format("%Y-%m-%d");
    let mut md = format!(
        "---\ntype: annotations\nsource: zotero\nzotero_key: \"{zotero_key}\"\npulled: {today}\ncount: {}\n---\n\n# 标注 · {title}\n\n<!-- 从 Zotero 拉取，按页归组；圆点 = Zotero 标注颜色 -->\n",
        anns.len()
    );
    if anns.is_empty() {
        md.push_str("\n（Zotero 中此文献暂无标注）\n");
        return md;
    }
    let mut cur_page: Option<String> = None;
    for a in anns {
        let page = a.page_label.clone().unwrap_or_else(|| "?".into());
        if cur_page.as_deref() != Some(page.as_str()) {
            md.push_str(&format!("\n## p.{page}\n"));
            cur_page = Some(page);
        }
        md.push_str(&format!("\n- {} {}：", color_dot(&a.color), ann_type_label(&a.ann_type)));
        match (&a.text, a.ann_type.as_str()) {
            (Some(t), _) if !t.is_empty() => {
                let short: String = t.chars().take(200).collect();
                md.push_str(&format!("「{short}{}」", if t.chars().count() > 200 { "…" } else { "" }));
            }
            (None, "image") => md.push_str("（区域截图存于 Zotero，PDF 阅读器内可见）"),
            _ => md.push_str("（无文本内容）"),
        }
        if let Some(c) = &a.comment {
            if !c.trim().is_empty() {
                let cshort: String = c.chars().take(300).collect();
                md.push_str(&format!("\n  - 评论：{cshort}{}", if c.chars().count() > 300 { "…" } else { "" }));
            }
        }
        md.push('\n');
    }
    md
}

/// 在 literature/ 下按任一 .md frontmatter 的 zotero_key 反查目录（paper.md / original.md 等都认）
fn lit_dir_by_zot_key(root: &str, key: &str) -> Option<PathBuf> {
    let lit = proj_abs(root, "literature").ok()?;
    let rd = fs::read_dir(lit).ok()?;
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let mds = fs::read_dir(&p).ok()?.flatten().filter(|f| {
            f.path().extension().map_or(false, |x| x.eq_ignore_ascii_case("md"))
        });
        for f in mds {
            if let Ok(pm) = fs::read_to_string(f.path()) {
                for line in pm.lines().take(30) {
                    let line = line.trim();
                    if let Some(v) = line.strip_prefix("zotero_key:") {
                        let v = v.trim().trim_matches('"').trim_matches('\'');
                        if v == key {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

#[tauri::command]
fn zotero_pull_annotations(root: String, zotero_dir: String, key: String) -> Result<String, String> {
    let db = zot_dir_or_default(&zotero_dir)?.join("zotero.sqlite");
    if !db.exists() {
        return Err(format!("找不到 Zotero 数据库：{}", db.display()));
    }
    let (conn, _snap) = zot_open(&db)?;
    let (item_id, title): (i64, String) = conn
        .query_row(
            "SELECT i.itemID, COALESCE(
                (SELECT v.value FROM itemData d
                   JOIN itemDataValues v ON v.valueID = d.valueID
                   JOIN fields f ON f.fieldID = d.fieldID
                  WHERE d.itemID = i.itemID AND f.fieldName = 'title'), '（无标题）')
             FROM items i WHERE i.key = ?1",
            rusqlite::params![key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| format!("Zotero 中找不到条目：{key}"))?;
    let dir = lit_dir_by_zot_key(&root, &key).ok_or_else(|| {
        format!("本项目 literature/ 下找不到对应文献目录（请先从 Zotero 导入；或在该文献任一 .md 的 front matter 里加 zotero_key: \"{key}\"）")
    })?;
    let anns = zot_annotations(&conn, item_id)?;
    let n = anns.len();
    fs::write(dir.join("annotations.md"), render_annotations(&key, &title, &anns)).map_err(|e| e.to_string())?;
    Ok(format!("literature/{}/annotations.md（{n} 条标注）", dir.file_name().unwrap().to_string_lossy()))
}

#[tauri::command]
fn zotero_import(root: String, zotero_dir: String, key: String) -> Result<ImportResult, String> {
    let zdir = zot_dir_or_default(&zotero_dir)?;
    let db = zdir.join("zotero.sqlite");
    let (conn, _snap) = zot_open(&db)?;
    let (item_id, item_type): (i64, String) = conn
        .query_row(
            "SELECT i.itemID, t.typeName FROM items i
             JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
             WHERE i.key = ?1",
            rusqlite::params![key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| format!("Zotero 中找不到条目：{key}"))?;

    let title = zot_field(&conn, item_id, "title").ok_or("条目无标题")?;
    let date = zot_field(&conn, item_id, "date").unwrap_or_default();
    let year = zot_year(&date);
    let doi = zot_field(&conn, item_id, "DOI").unwrap_or_default();
    let creators = zot_creators(&conn, item_id);

    // @ 锚点命名规则（用户定）：1 作者=姓；2 作者=姓-姓；≥3=各姓首字母按序拼接；再接 -年代
    // 用户范例：作者部与年份不加分隔——@Smith2026-… / @SmithYoung2026-… / @SYS2026-…
    // v0.11.51（用户裁定）：目录名再接 -文章的短标题（Zotero shortTitle，或主标题首个分隔符前一段）。
    let short = zot_field(&conn, item_id, "shortTitle");
    let slug = lit_slug(&author_slug_part(&creators), &year, &title, short.as_deref());

    // PDF 附件定位与复制
    let pdf: Option<(String, String)> = conn
        .query_row(
            "SELECT i.key, a.path FROM itemAttachments a
             JOIN items i ON i.itemID = a.itemID
             WHERE a.parentItemID = ?1 AND a.contentType = 'application/pdf'
               AND a.path LIKE 'storage:%' LIMIT 1",
            rusqlite::params![item_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .ok()
        .map(|(k, p)| (k, p.trim_start_matches("storage:").to_string()));

    // 目标目录 literature/<slug>，重名时 -2/-3…
    let lit_rel = |s: &str| format!("literature/{s}");
    // v0.12.9：literature 条目的主文稿改为 <slug>-fusion.md（融合稿，详见迁移函数）
    let fusion_name = |s: &str| format!("{s}-fusion.md");
    // v0.10.63：同一文献已拉取过 → 不重复入库（保持一份），直接返回现有目录。
    // 放在命令内部而非仅 @拉取 预检，Zotero 面板/编辑器 @ 补全等所有入口统一受益。
    if proj_abs(&root, &lit_rel(&slug))?.is_dir() {
        let rel_dir = lit_rel(&slug);
        let dir = proj_abs(&root, &rel_dir)?;
        // 兼容尚未迁移的旧 paper.md
        let main_name = if dir.join(fusion_name(&slug)).exists() {
            fusion_name(&slug)
        } else if dir.join("paper.md").exists() {
            "paper.md".to_string()
        } else {
            fusion_name(&slug)
        };
        return Ok(ImportResult {
            slug: slug.clone(),
            rel_paper: format!("{rel_dir}/{main_name}"),
            rel_bib: format!("{rel_dir}/entry.bib"),
            rel_dir,
            already: true,
        });
    }
    let mut final_slug = slug.clone();
    for i in 2..50 {
        if !proj_abs(&root, &lit_rel(&final_slug))?.exists() {
            break;
        }
        final_slug = format!("{slug}-{i}");
    }
    let dir = proj_abs(&root, &lit_rel(&final_slug))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;

    let mut pdf_note = String::new();
    if let Some((pdf_key, pdf_name)) = &pdf {
        let src = zdir.join("storage").join(pdf_key).join(pdf_name);
        if src.exists() {
            // v0.10.60：PDF 按引用名命名（不再叫 original.pdf——目录/搜索无法区分）；
            // 转换产物 <slug>.md 与 PDF 同名
            fs::copy(&src, dir.join(format!("{final_slug}.pdf"))).map_err(|e| format!("复制 PDF 失败：{e}"))?;
        } else {
            pdf_note = format!("<!-- 原 PDF 未找到（{}），请从 Zotero 手动导出到此目录 -->\n", src.display());
        }
    }

    // entry.bib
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
    fs::write(dir.join("entry.bib"), bib).map_err(|e| e.to_string())?;

    // v0.12.9：融合稿骨架 <slug>-fusion.md——元信息全部进 frontmatter（含 type），
    // 正文只保留 全文 / 读书笔记；转换完成后把 <slug>.md 内容并入「## 全文」。
    let today = Local::now().format("%Y-%m-%d");
    let creators_line = creators
        .iter()
        .map(|(l, f)| if f.is_empty() { l.clone() } else { format!("{f} {l}") })
        .collect::<Vec<_>>()
        .join(", ");
    let paper_md = format!(
        "---\ntitle: \"{title}\"\nauthors: \"{creators_line}\"\nyear: \"{year}\"\ntype: {item_type}\ndoi: \"{doi}\"\nzotero_key: \"{key}\"\nimported: {today}\nstatus: 未转换\n---\n\n# {title}\n\n{pdf_note}## 全文\n\n<!-- PDF → Markdown 转换后填入（阶段 2 管线）；原文件：{final_slug}.pdf -->\n\n## 读书笔记\n\n"
    );
    fs::write(dir.join(fusion_name(&final_slug)), paper_md).map_err(|e| e.to_string())?;

    // Zotero 标注随导入一并拉取（annotations.md，重导入即刷新）；拉取失败不阻断导入
    let anns = zot_annotations(&conn, item_id).unwrap_or_default();
    fs::write(
        dir.join("annotations.md"),
        render_annotations(&key, &title, &anns),
    )
    .map_err(|e| e.to_string())?;

    // project.md 常用参考文献声明区追加 @短标签 行
    if let Ok(project_md_path) = proj_abs(&root, "project.md") {
        if let Ok(mut pm) = fs::read_to_string(&project_md_path) {
            let short = title.chars().take(24).collect::<String>();
            pm.push_str(&format!("\n@{final_slug}（{} {} {}）\n", creators.first().map(|(l, _)| l.as_str()).unwrap_or(""), year, short));
            let _ = fs::write(&project_md_path, pm);
        }
    }

    Ok(ImportResult {
        slug: final_slug.clone(),
        rel_dir: lit_rel(&final_slug),
        rel_paper: format!("literature/{final_slug}/{}", fusion_name(&final_slug)),
        rel_bib: format!("literature/{final_slug}/entry.bib"),
        already: false,
    })
}

// ---------- BibTeX 汇总 ----------

#[derive(serde::Serialize)]
struct BibConsolidateResult {
    rel_path: String,
    entries: usize,
    files: usize,
}

/// 提取 BibTeX 条目 key：@type{key, 中的 key
fn bib_entry_key(entry_start: &str) -> Option<String> {
    let open = entry_start.find('{')?;
    let rest = entry_start[open + 1..].trim_start();
    let key: String = rest.chars().take_while(|c| *c != ',' && !c.is_whitespace()).collect();
    if key.is_empty() { None } else { Some(key) }
}

/// 把 literature/*/entry.bib 汇总去重为项目根 references.bib
#[tauri::command]
fn bibtex_consolidate(root: String) -> Result<BibConsolidateResult, String> {
    let lit = proj_abs(&root, "literature")?;
    let mut blocks: Vec<(String, String)> = Vec::new(); // (来源 slug, 文本)
    if lit.is_dir() {
        let mut dirs: Vec<_> = fs::read_dir(&lit)
            .map_err(|e| format!("读取 literature 失败：{e}"))?
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();
        for d in dirs {
            let f = d.join("entry.bib");
            if let Ok(text) = fs::read_to_string(&f) {
                let slug = d.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
                blocks.push((slug, text));
            }
        }
    }

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out = String::new();
    let mut entries = 0usize;
    for (slug, text) in &blocks {
        // 按顶层 @ 切分条目（花括号计数，兼容跨行字段）
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'@' {
                let start = i;
                let mut depth = 0i32;
                let mut j = i;
                let mut first_brace = false;
                while j < bytes.len() {
                    match bytes[j] {
                        b'{' => { depth += 1; first_brace = true; }
                        b'}' => { depth -= 1; if first_brace && depth == 0 { j += 1; break; } }
                        _ => {}
                    }
                    j += 1;
                }
                let entry = &text[start..j.min(bytes.len())];
                i = j;
                if let Some(key) = bib_entry_key(entry) {
                    if seen.insert(key.clone()) {
                        entries += 1;
                        out.push_str(&format!("% source: literature/{slug}/entry.bib\n{entry}\n\n"));
                    }
                }
            } else {
                i += 1;
            }
        }
    }

    if entries == 0 {
        return Err("literature/ 下没有找到任何 entry.bib 条目".into());
    }
    let header = format!("% references.bib — 由 ResearchFusion 自 literature/*/entry.bib 汇总生成\n% 重新导入文献后请再点「汇总 BibTeX」\n% 共 {} 条（去重后）\n\n", entries);
    fs::write(lit.parent().unwrap().join("references.bib"), header.clone() + &out)
        .map_err(|e| format!("写入 references.bib 失败：{e}"))?;
    Ok(BibConsolidateResult { rel_path: "references.bib".into(), entries, files: blocks.len() })
}

// ---------- @…@ 文献自动拉取 ----------

#[derive(serde::Serialize, Default)]
struct RefsPullResult {
    scanned: usize,
    pulled: Vec<String>,  // 新导入 slug
    skipped: Vec<String>, // 已在 literature/
    missing: Vec<String>, // Zotero 未命中
}

fn is_ref_token_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':' | b'/')
}

/** 扫描成对 @token@：token 为 ASCII 标识（DOI / Zotero key / slug），不含空白与全角字符 */
fn scan_ref_tokens(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'@' {
            let mut j = i + 1;
            while j < b.len() && j - i <= 81 && b[j] != b'@' && is_ref_token_byte(b[j]) {
                j += 1;
            }
            if j < b.len() && b[j] == b'@' && j > i + 1 {
                out.push(text[i + 1..j].to_string());
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

/** 递归收集项目内的 .md 文件（跳过 .git / .research-hub / node_modules / target） */
fn collect_md_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_dir() {
            if matches!(name.as_str(), ".git" | ".researchfusion" | ".research-hub" | "node_modules" | "target" | "build" | "dist") {
                continue;
            }
            collect_md_files(&p, out);
        } else if name.ends_with(".md") {
            out.push(p);
        }
    }
}

/** 按 token 反查 Zotero 条目 key：先按 items.key，再按 DOI 字段精确匹配 */
fn zot_key_by_token(conn: &rusqlite::Connection, token: &str) -> Option<String> {
    if let Ok(k) = conn.query_row(
        "SELECT key FROM items WHERE key = ?1",
        rusqlite::params![token.to_uppercase()],
        |r| r.get::<_, String>(0),
    ) {
        return Some(k);
    }
    conn.query_row(
        "SELECT i.key FROM itemData d
           JOIN itemDataValues v ON v.valueID = d.valueID
           JOIN fields f ON f.fieldID = d.fieldID
          WHERE f.fieldName IN ('DOI','url') AND (v.value = ?1 OR v.value LIKE ('%' || ?1))
          LIMIT 1",
        rusqlite::params![token, token],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

/// 扫描项目内全部 Markdown 的成对 @token@ 引用，自动从 Zotero 拉取未入库文献
#[tauri::command]
fn refs_pull(root: String, zotero_dir: String) -> Result<RefsPullResult, String> {
    let mut md = Vec::new();
    collect_md_files(&proj_abs(&root, "")?, &mut md);
    let mut tokens: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for p in &md {
        if let Ok(text) = fs::read_to_string(p) {
            for t in scan_ref_tokens(&text) {
                tokens.insert(t);
            }
        }
    }

    let zdir = if zotero_dir.trim().is_empty() {
        let home = dirs_home().ok_or("无法确定主目录，请在设置中指定 Zotero 数据目录")?;
        home.join("Zotero").to_string_lossy().into_owned()
    } else {
        zotero_dir
    };
    let db = PathBuf::from(&zdir).join("zotero.sqlite");
    if !db.exists() {
        return Err(format!("找不到 Zotero 数据库：{}", db.display()));
    }
    let (conn, _snap) = zot_open(&db)?;

    let mut res = RefsPullResult { scanned: md.len(), ..Default::default() };
    for tok in tokens {
        if proj_abs(&root, &format!("literature/{tok}"))?.is_dir() {
            res.skipped.push(tok);
            continue;
        }
        match zot_key_by_token(&conn, &tok) {
            Some(key) => match zotero_import(root.clone(), zdir.clone(), key) {
                Ok(r) => res.pulled.push(r.slug),
                Err(e) => res.missing.push(format!("{tok}（导入失败：{e}）")),
            },
            None => res.missing.push(tok),
        }
    }
    Ok(res)
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

// ---------- v0.11.58 补全笔记中的缺失引用：扫描 @slug，批量从 Zotero 拉取 ----------

#[derive(serde::Serialize, Default)]
struct NoteRefsPullResult {
    scanned: usize,       // 扫描的 md 文档数
    found: usize,         // 去重后的 @ 引用数
    pulled: Vec<String>,  // 新导入 slug
    skipped: Vec<String>, // 已在项目中（literature/ 或 @ 可解析候选）
    missing: Vec<String>, // 本地 + Web 两源都未命中
}

#[derive(serde::Serialize, Default)]
struct PullTally {
    pulled: Vec<String>,
    skipped: Vec<String>,
    missing: Vec<String>,
}

fn is_slug_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')
}

/**
 * 扫描单行 @ 引用名（笔记里的 @Keller2024-finiteGroups 形态，不成对）：
 * @ 左侧须非 token 字符（排除邮箱 user@x.com），token = [A-Za-z0-9_-] ≥3 字符 ≤80，
 * 贪婪取到最长（@zhang2024-Optimal 整体作为一个引用名，查找端有基段匹配兜底）。
 */
fn scan_at_slugs(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'@' {
            let left_ok = i == 0 || !is_ref_token_byte(b[i - 1]);
            let mut j = i + 1;
            while j < b.len() && j - i <= 81 && is_slug_byte(b[j]) {
                j += 1;
            }
            // ≥3 字符且须含字母（lit_slug 必含作者段；纯数字/纯连字符噪声不命中）
            if left_ok && j >= i + 4 && text[i + 1..j].bytes().any(|c| c.is_ascii_alphabetic()) {
                out.push(text[i + 1..j].to_string());
            }
            i = j.max(i + 1);
            continue;
        }
        i += 1;
    }
    out
}

fn note_refs_pull_work(
    root: String,
    zotero_dir: String,
    web: Option<zotweb::ZotWebConfig>,
) -> Result<NoteRefsPullResult, String> {
    // 1) 扫描全部 md，收集 @ 引用名（小写去重）
    let mut md = Vec::new();
    collect_md_files(&proj_abs(&root, "")?, &mut md);
    let mut slugs: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for p in &md {
        if let Ok(text) = fs::read_to_string(p) {
            for s in scan_at_slugs(&text) {
                slugs.insert(s.to_lowercase());
            }
        }
    }

    // 2) 已在项目里的（@ 可解析候选：文献 slug / 笔记目录 / 其他 md 主名）→ skipped
    let in_project: std::collections::BTreeSet<String> = ref_candidates(root.clone())?
        .into_iter()
        .map(|c| c.slug.to_lowercase())
        .collect();
    let found = slugs.len(); // 去重后的 @ 引用总数
    let mut tally = PullTally::default();
    let mut todo: Vec<String> = Vec::new();
    for s in slugs {
        if in_project.contains(&s) {
            tally.skipped.push(s);
        } else {
            todo.push(s);
        }
    }

    // 3) 双数据源可用性
    let zdir = zot_dir_or_default(&zotero_dir)?;
    let db = zdir.join("zotero.sqlite");
    let local_ok = db.exists();
    if !local_ok && web.is_none() {
        return Err("Zotero 不可用：本地库里找不到 zotero.sqlite，且设置里未配置 Zotero Web API Key".into());
    }

    // 4) 本地 sqlite 批量查（库只打开一次）
    let mut hits: Vec<(String, ZoteroItem, bool)> = Vec::new(); // (slug, item, is_web)
    if local_ok {
        let (conn, _snap) = zot_open(&db)?;
        todo.retain(|s| match zot_lookup_match(&conn, s) {
            Ok(Some(it)) => {
                hits.push((s.clone(), it, false));
                false
            }
            Ok(None) => true,
            Err(_) => true, // 单个查询出错按未命中处理，交给 Web 兜底
        });
    }

    // 5) Web API 兜底（无年份线索的引用名 web 端会拒绝全库扫描，保持未命中）
    if let Some(cfg) = &web {
        todo.retain(|s| match zotweb::zotero_web_lookup_work(cfg, s) {
            Ok(Some(it)) => {
                hits.push((s.clone(), it, true));
                false
            }
            _ => true,
        });
    }

    // 6) 逐个导入
    for (slug, item, is_web) in hits {
        let r = if is_web {
            match &web {
                Some(cfg) => zotweb::zotero_web_import_work(cfg, &root, &item.key),
                None => continue,
            }
        } else {
            zotero_import(root.clone(), zdir.to_string_lossy().into_owned(), item.key.clone())
        };
        match r {
            Ok(ir) if ir.already => tally.skipped.push(slug),
            Ok(ir) => tally.pulled.push(ir.slug),
            Err(e) => tally.missing.push(format!("{slug}（导入失败：{e}）")),
        }
    }
    tally.missing.extend(todo); // 两源都未命中

    Ok(NoteRefsPullResult {
        scanned: md.len(),
        found,
        pulled: tally.pulled,
        skipped: tally.skipped,
        missing: tally.missing,
    })
}

/// 扫描所有笔记/文档里的 @ 引用名，把不在项目里、但 Zotero（本地 sqlite 优先、Web API 兜底）里有的批量拉取
/// 注意：不能加 pub——pub 命令在 crate 根会让 #[macro_export] 与 pub use 宏重名（E0255），pub 命令只放子模块
#[tauri::command]
async fn note_refs_pull(
    root: String,
    zotero_dir: String,
    api_key: String,
    user_id: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<NoteRefsPullResult, String> {
    let web = if api_key.trim().is_empty() {
        None
    } else {
        Some(zotweb::cfg_from(api_key, user_id, webdav_url, webdav_user, webdav_pass))
    };
    tauri::async_runtime::spawn_blocking(move || note_refs_pull_work(root, zotero_dir, web))
        .await
        .map_err(|e| format!("补全缺失引用任务异常：{e}"))?
}

// ---------- 反向链接（文献 → 笔记） ----------

#[derive(serde::Serialize)]
struct Backlink {
    rel: String,
    line: String,
}

/** 行内是否出现 @slug 引用（@ 左邻须非 token 字符、slug 右邻须非 token 字符，防误命中） */
fn line_has_ref(line: &str, slug: &str) -> bool {
    let needle = format!("@{slug}");
    let mut idx = 0usize;
    while let Some(pos) = line[idx..].find(&needle) {
        let abs = idx + pos;
        let before_ok = abs == 0
            || !line[..abs]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/'))
                .unwrap_or(false);
        // 右边界：token 字符不算边界；但 `-大写字母…` 视为标题后缀（@zhang2024-Optimal-Transport
        // 仍算引用 zhang2024），而 `-2` 这类重名续号 slug 的一部分不算
        let after_ok = match line[abs + needle.len()..].chars().next() {
            None => true,
            // 连字符：后随字母 = 标题后缀（算引用）；后随数字 = 重名续号 slug 的一部分（不算）
            Some('-') => line[abs + needle.len() + 1..]
                .chars()
                .next()
                .map(|c2| c2.is_ascii_alphabetic())
                .unwrap_or(false),
            Some(c) if !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '/')) => true,
            Some(_) => false,
        };
        if before_ok && after_ok {
            return true;
        }
        idx = abs + needle.len();
    }
    false
}

/// 哪些笔记引用了 literature/<slug>/ 这篇文献（排除文献目录自身）
#[tauri::command]
fn ref_backlinks(root: String, slug: String) -> Result<Vec<Backlink>, String> {
    if slug.is_empty() || slug.contains('/') || slug.contains("..") {
        return Err("非法 slug".into());
    }
    let mut md = Vec::new();
    collect_md_files(&proj_abs(&root, "")?, &mut md);
    let mut out = Vec::new();
    for p in md {
        let rel = p
            .strip_prefix(proj_abs(&root, "").unwrap_or(p.clone()))
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.to_string_lossy().into_owned());
        if rel.starts_with(&format!("literature/{slug}/")) || rel.starts_with(&format!("literature/{slug}.md/")) {
            continue; // 文献自身与它的附属文件不算反向链接
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        for line in text.lines() {
            if line_has_ref(line, &slug) {
                out.push(Backlink { rel, line: line.trim().chars().take(100).collect() });
                break; // 每个文件只记首个引用行
            }
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

// ---------- v0.10.54 @ 补全数据：可引用文件 + 锚点索引 ----------

#[derive(serde::Serialize)]
struct RefCandidate {
    slug: String,
    rel: String,
    title: String,
    kind: String,
}

/// 从文本前部提取标题：front matter 的 title 行，否则第一个一级标题。
fn title_of_text(text: &str) -> Option<String> {
    for (i, l) in text.lines().take(40).enumerate() {
        let t = l.trim();
        if i > 0 && t == "---" {
            break; // front matter 结束
        }
        if let Some(v) = t.strip_prefix("title:") {
            let v = v.trim().trim_matches(|c| c == '"' || c == '\'').trim();
            if !v.is_empty() {
                return Some(v.chars().take(60).collect());
            }
        }
        if let Some(h) = t.strip_prefix("# ") {
            let h = h.trim();
            if !h.is_empty() {
                return Some(h.chars().take(60).collect());
            }
        }
    }
    None
}

// ---------- v0.12.27：literature 容器导入 → 每个文档一个 bundle ----------

/// 按文件名 stem（小写）分组，保持首次出现顺序。
fn stem_groups(files: &[PathBuf]) -> Vec<(String, Vec<PathBuf>)> {
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, Vec<PathBuf>> = std::collections::HashMap::new();
    for p in files {
        let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let key = stem.to_lowercase();
        if !map.contains_key(&key) {
            order.push(key.clone());
        }
        map.entry(key).or_default().push(p.clone());
    }
    order
        .into_iter()
        .filter_map(|k| map.remove(&k).map(|v| (k, v)))
        .collect()
}

/// 目标名冲突时追加 -2/-3…（保留扩展名）。
fn dedup_target(dir: &Path, name: &str) -> PathBuf {
    let mut target = dir.join(name);
    if !target.exists() {
        return target;
    }
    let path = Path::new(name);
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = path.extension().map(|e| e.to_string_lossy().to_string());
    for i in 2..100 {
        let cand = match &ext {
            Some(e) if !e.is_empty() => dir.join(format!("{stem}-{i}.{e}")),
            _ => dir.join(format!("{stem}-{i}")),
        };
        if !cand.exists() {
            target = cand;
            break;
        }
    }
    target
}

/// literature 容器导入：同 stem 的 pdf/md/图片/附件收进 `literature/<slug>/`，
/// 主 pdf/md 统一为 `<slug>.pdf` / `<slug>.md`。返回导入后的项目相对路径（供转换管线）。
fn literature_import_work(root: &str, files: &[String]) -> Result<Vec<String>, String> {
    let lit = proj_abs(root, "literature")?;
    if !lit.is_dir() {
        return Err("literature 目录不存在".into());
    }
    let paths: Vec<PathBuf> = files.iter().map(PathBuf::from).collect();
    for p in &paths {
        if !p.is_file() {
            return Err(format!("源文件不存在: {}", p.display()));
        }
    }
    let mut out = Vec::new();
    for (_key, group) in stem_groups(&paths) {
        let display_stem = group
            .first()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let base = engine::sanitize_name_base(&display_stem);
        let base = if base.is_empty() {
            format!("import-{}", Local::now().format("%y%m%d-%H%M%S"))
        } else {
            base
        };
        let mut slug = base.clone();
        let mut i = 2;
        while lit.join(&slug).exists() && i < 100 {
            slug = format!("{base}-{i}");
            i += 1;
        }
        let dir = lit.join(&slug);
        fs::create_dir_all(&dir).map_err(|e| format!("创建文献目录失败：{e}"))?;
        for src in group {
            let ext = src.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            let desired = match ext.as_str() {
                "pdf" => format!("{slug}.pdf"),
                "md" => format!("{slug}.md"),
                "bib" => format!("{slug}.bib"),
                _ => src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            };
            let target = dedup_target(&dir, &desired);
            fs::copy(&src, &target).map_err(|e| format!("拷贝失败 {}: {e}", src.display()))?;
            let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            out.push(format!("literature/{slug}/{name}"));
        }
    }
    Ok(out)
}

#[tauri::command]
async fn literature_import_files(root: String, files: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || literature_import_work(&root, &files))
        .await
        .map_err(|e| format!("文献导入任务异常：{e}"))?
}

/// 修复历史平铺导入：literature 根层只有一组文档（pfd/md/图片，可带 imgs 等辅助目录）时，
/// 整体收进 `literature/<slug>/` 并统一主文件名。多组并存时不动（无法判定图片归属）。
/// 返回 [旧 rel, 新 rel] 映射，供修正最近打开记录。
fn literature_wrap_loose_work(root: &str) -> Result<Vec<(String, String)>, String> {
    let lit = proj_abs(root, "literature")?;
    if !lit.is_dir() {
        return Ok(Vec::new());
    }
    let mut files: Vec<PathBuf> = Vec::new();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for e in fs::read_dir(&lit).map_err(|e| format!("读取 literature 失败：{e}"))?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            dirs.push(p);
        } else if p.is_file() {
            files.push(p);
        }
    }
    if files.is_empty() {
        return Ok(Vec::new());
    }
    // 文档 stem：只认正文类扩展名；bib/json 等视为附件
    let mut doc_stems: Vec<String> = Vec::new();
    for f in &files {
        let ext = f.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        if matches!(ext.as_str(), "pdf" | "md" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "heic" | "avif" | "tex" | "typ" | "txt") {
            let stem = f.file_stem().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
            if !doc_stems.contains(&stem) {
                doc_stems.push(stem);
            }
        }
    }
    if doc_stems.len() != 1 {
        return Ok(Vec::new());
    }
    let target_stem = &doc_stems[0];
    let display_stem = files
        .iter()
        .find(|f| f.file_stem().map(|s| s.to_string_lossy().to_ascii_lowercase()) == Some(target_stem.clone()))
        .and_then(|f| f.file_stem())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let base = engine::sanitize_name_base(&display_stem);
    let base = if base.is_empty() {
        format!("import-{}", Local::now().format("%y%m%d-%H%M%S"))
    } else {
        base
    };
    let mut slug = base.clone();
    let mut i = 2;
    while lit.join(&slug).exists() && i < 100 {
        slug = format!("{base}-{i}");
        i += 1;
    }
    let bundle = lit.join(&slug);
    fs::create_dir_all(&bundle).map_err(|e| format!("创建文献目录失败：{e}"))?;
    let mut moved = Vec::new();
    for src in files {
        let ext = src.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        let desired = match ext.as_str() {
            "pdf" => format!("{slug}.pdf"),
            "md" => format!("{slug}.md"),
            _ => src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        };
        let target = dedup_target(&bundle, &desired);
        fs::rename(&src, &target).map_err(|e| format!("移动文献文件失败：{e}"))?;
        moved.push((
            format!("literature/{}", src.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()),
            format!("literature/{slug}/{}", target.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()),
        ));
    }
    for src in dirs {
        let name = src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let target = bundle.join(&name);
        if target.exists() {
            continue;
        }
        fs::rename(&src, &target).map_err(|e| format!("移动辅助目录失败：{e}"))?;
        moved.push((format!("literature/{name}"), format!("literature/{slug}/{name}")));
    }
    Ok(moved)
}

#[tauri::command]
fn literature_wrap_loose(root: String) -> Result<Vec<(String, String)>, String> {
    literature_wrap_loose_work(&root)
}

/// @ 补全候选：文献 slug、手写笔记、项目里其他 md（隐藏文件与索引库除外）。
#[tauri::command]
fn ref_candidates(root: String) -> Result<Vec<RefCandidate>, String> {
    let base = proj_abs(&root, "")?;
    let mut out = Vec::new();
    // literature/<slug>/<slug>-fusion.md（兼容旧 paper.md）
    let lit = base.join("literature");
    if let Ok(rd) = fs::read_dir(&lit) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() || p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(false) {
                continue;
            }
            let dir_name = e.file_name().to_string_lossy().to_string();
            let slug = bundle_base(&dir_name);
            let fusion = p.join(format!("{slug}-fusion.md"));
            let legacy = p.join("paper.md");
            let converted = p.join(format!("{slug}.md"));
            let (rel, md) = if fusion.exists() {
                (format!("literature/{dir_name}/{slug}-fusion.md"), fusion)
            } else if legacy.exists() {
                (format!("literature/{dir_name}/paper.md"), legacy)
            } else if converted.exists() {
                // v0.12.27：直接导入/转换的 bundle 以 <slug>.md 为主文稿
                (format!("literature/{dir_name}/{slug}.md"), converted)
            } else {
                continue;
            };
            let title = fs::read_to_string(&md)
                .ok()
                .and_then(|t| title_of_text(&t))
                .unwrap_or_else(|| slug.clone());
            out.push(RefCandidate {
                rel,
                slug,
                title,
                kind: "literature".into(),
            });
        }
    }
    // notes/<dir>/：主 md 与目录同 stem（v0.12.26；旧布局 note.md 兼容），slug = 目录名
    let notes = base.join("notes");
    if let Ok(rd) = fs::read_dir(&notes) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let dir = e.file_name().to_string_lossy().to_string();
            let dir_base = bundle_base(&dir);
            let md = [format!("{dir_base}.md"), "note.md".to_string()]
                .iter()
                .map(|n| p.join(n))
                .find(|f| f.is_file())
                .or_else(|| {
                    let mut cands: Vec<String> = fs::read_dir(&p)
                        .ok()?
                        .flatten()
                        .map(|x| x.file_name().to_string_lossy().to_string())
                        .filter(|n| n.ends_with(".md") && !n.starts_with('.') && n != "annotations.md")
                        .collect();
                    cands.sort();
                    cands.into_iter().map(|n| p.join(n)).find(|f| f.is_file())
                });
            let Some(md) = md else { continue };
            let title = fs::read_to_string(&md)
                .ok()
                .and_then(|t| title_of_text(&t))
                .unwrap_or_else(|| dir_base.clone());
            out.push(RefCandidate {
                rel: format!("notes/{dir}/{}", md.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()),
                slug: dir_base,
                title,
                kind: "note".into(),
            });
        }
    }
    // 项目里其余 md（根层与任意子目录；排除 literature/notes 内部、隐藏文件、.researchfusion）
    let mut mds = Vec::new();
    collect_md_files(&base, &mut mds);
    for p in mds {
        let rel = p
            .strip_prefix(&base)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if rel.starts_with("literature/") || rel.starts_with("notes/") || rel.starts_with(".researchfusion/") {
            continue;
        }
        let name = p.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }
        let stem = name.strip_suffix(".md").or_else(|| name.strip_suffix(".MD")).unwrap_or(&name).to_string();
        let title = fs::read_to_string(&p)
            .ok()
            .and_then(|t| title_of_text(&t))
            .unwrap_or_else(|| stem.clone());
        out.push(RefCandidate { slug: stem, rel, title, kind: "file".into() });
    }
    out.sort_by(|a, b| a.slug.to_lowercase().cmp(&b.slug.to_lowercase()));
    Ok(out)
}

#[derive(serde::Serialize)]
struct RefAnchor {
    kind: String, // page | sec | thm | eq
    value: String,
    label: String,
}

/// 提取文档锚点（@ 补全第二阶段：选定文件后列坐标）。
/// 页锚 <!-- page N of M -->；编号小节标题；定理环境围栏头；显示公式印刷编号。
#[tauri::command]
fn ref_anchors(root: String, rel: String) -> Result<Vec<RefAnchor>, String> {
    let text = fs::read_to_string(proj_abs(&root, &rel)?).map_err(|e| format!("读取失败 {rel}: {e}"))?;
    let mut out = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut in_math = false;
    let mut fence_env: Option<String> = None;
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim();
        // 页锚
        if let Some(rest) = t.strip_prefix("<!-- page") {
            if let Some(end) = rest.find("of") {
                let n: String = rest[..end].trim().chars().take_while(|c| c.is_ascii_digit()).collect();
                if !n.is_empty() && out.len() < 800 {
                    out.push(RefAnchor { kind: "page".into(), value: format!("page:{n}"), label: format!("第 {n} 页") });
                }
            }
            continue;
        }
        // 定理环境围栏：取围栏头下一非空行为锚
        if t.starts_with("::: {.") {
            fence_env = Some(t.trim_start_matches("::: {.").trim_end_matches('}').split('.').next().unwrap_or("theorem").to_string());
            for j in i + 1..lines.len() {
                let h = lines[j].trim();
                if h.is_empty() {
                    continue;
                }
                if h.starts_with(":::") {
                    break;
                }
                if out.len() < 800 {
                    if let Some(v) = env_header_coord(h) {
                        let label: String = h.chars().take(60).collect();
                        out.push(RefAnchor { kind: "thm".into(), value: format!("thm:{v}"), label });
                    }
                    // 无编号的环境头不进坐标补全（坐标必须可回指）
                }
                break;
            }
            continue;
        }
        if t == ":::" {
            fence_env = None;
            continue;
        }
        // 编号小节标题
        if let Some(h) = t.strip_prefix('#') {
            let h2 = h.trim_start_matches('#').trim_start();
            let num: String = h2.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
            let num = num.trim_end_matches('.');
            let rest = h2.get(num.len()..).unwrap_or("").trim_start_matches(['.', '、', ' ']);
            if !num.is_empty() && !rest.is_empty() && out.len() < 800 {
                out.push(RefAnchor {
                    kind: "sec".into(),
                    value: format!("sec:{num}"),
                    label: format!("§{num} {}", rest.chars().take(40).collect::<String>()).trim().to_string(),
                });
            }
            continue;
        }
        // 显示公式：$$ 开闭行尾的 (x.y)
        let dollar_count = t.matches("$$").count();
        if dollar_count > 0 {
            let tail = t.rsplit("$$").next().unwrap_or("").trim();
            if !in_math && dollar_count % 2 == 1 {
                in_math = true;
            } else if in_math {
                in_math = false;
                if let Some(v) = trailing_paren_number(tail) {
                    if out.len() < 800 {
                        out.push(RefAnchor { kind: "eq".into(), value: format!("eq:{v}"), label: format!("公式 ({v})") });
                    }
                }
            } else if let Some(v) = trailing_paren_number(tail) {
                // 单行 $$...$$ (x.y)
                if out.len() < 800 {
                    out.push(RefAnchor { kind: "eq".into(), value: format!("eq:{v}"), label: format!("公式 ({v})") });
                }
            }
        }
        let _ = &fence_env;
    }
    Ok(out)
}

/// 行尾的 (x.y) 印刷编号。
fn trailing_paren_number(s: &str) -> Option<String> {
    let s = s.trim_end_matches(['。', '.', ',', '，']);
    let inner = s.strip_suffix(')')?.rsplit('(').next()?.to_string();
    if inner.is_empty() || inner.len() > 7 || inner.split('.').count() > 2 {
        return None;
    }
    if inner.chars().all(|c| c.is_ascii_digit() || c == '.') && inner.chars().any(|c| c.is_ascii_digit()) {
        Some(inner)
    } else {
        None
    }
}

/// 定理围栏头（"Theorem 2.1 ..." / "定理 2.1 ..."）的编号。
fn env_header_coord(h: &str) -> Option<String> {
    const KWS: &[&str] = &[
        "theorem", "thm", "lemma", "proposition", "corollary", "definition", "claim", "fact",
        "定理", "引理", "命题", "推论", "定义", "结论",
    ];
    let lower = h.to_lowercase();
    for kw in KWS {
        if let Some(pos) = lower.find(&kw.to_lowercase()) {
            if pos == 0 {
                let after = &h[kw.len()..];
                if after.chars().next().map(|c| !c.is_ascii_alphabetic()).unwrap_or(true) {
                    let raw: String = after
                        .trim_start()
                        .chars()
                        .take_while(|c| c.is_ascii_digit() || *c == '.')
                        .collect();
                    let parts: Vec<&str> = raw.split('.').filter(|p| !p.is_empty()).collect();
                    if !parts.is_empty() {
                        return Some(parts.iter().take(2).copied().collect::<Vec<_>>().join("."));
                    }
                }
            }
        }
    }
    None
}

// ---------- v0.10.55 被引卡片：手写笔记 → 目标文档右侧卡片栏 ----------

#[derive(serde::Serialize)]
struct NoteCard {
  note_rel: String,
  /** 笔记 refs 里的原始条目（@slug 或 @slug#coord） */
  entry: String,
  /** 解析到的目标锚点（kind:value，如 thm:2.1）；None = 文件级引用（卡片置顶） */
  anchor: Option<String>,
  /** 锚点显示文本（定理 2.1 / §3.2 / (3.5) / 第 7 页） */
  anchor_label: String,
  /** 目标位置已变动（坐标未命中，按同号/文件顶降级） */
  drifted: bool,
  /** 引用所在块（≤12 行 markdown） */
  excerpt: String,
  /** v0.13.0 Phase 0：统一证据锚点（目标文档当前 block 的 quote/prefix/suffix/hash）。
   *  文件级引用与无法定位的引用为 None；旧 coord-only 引用在读取时按当前锚点行补齐。 */
  #[serde(skip_serializing_if = "Option::is_none")]
  evidence: Option<refanchor::EvidenceRef>,
}

/// 从 front matter 里解析已有 refs 行（与 inject_fm_refs 的写出格式同配）。
fn parse_fm_refs(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.lines().collect();
    if lines.first().map(|l| l.trim()) != Some("---") {
        return Vec::new();
    }
    let Some(close) = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, l)| l.trim() == "---")
        .map(|(i, _)| i)
    else {
        return Vec::new();
    };
    lines[..close]
        .iter()
        .find(|l| l.trim_start().starts_with("refs:"))
        .map(|l| {
            let v = l.trim_start()["refs:".len()..].trim();
            v.trim_start_matches('[')
                .trim_end_matches(']')
                .split(',')
                .map(|s| s.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 目标文档的锚点表：coord(kind:value) → 行号。页/节/定理/公式。
fn target_anchor_lines(text: &str) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    let mut in_math = false;
    // v0.11.76：围栏态跟踪——段落尾显式标签只在围栏外登记（围栏内行尾 {#thm:x} 属于围栏属性）
    let mut in_fence = false;
    for (i, l) in text.lines().enumerate() {
        let t = l.trim();
        if t.starts_with(":::") {
            let colon_n = t.chars().take_while(|c| *c == ':').count();
            let rest = &t[colon_n..];
            if rest.trim().is_empty() {
                in_fence = false;
                continue;
            }
            // 同行闭环（::: {.x} body :::）不改变围栏态
            if !rest.contains(":::") {
                in_fence = true;
            }
        }
        if let Some(rest) = t.strip_prefix("<!-- page") {
            let n: String = rest.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
            if !n.is_empty() {
                out.push((format!("page:{n}"), i));
            }
            continue;
        }
        if t.starts_with("::: {.") {
            // v0.11.72：围栏标签锚点——`::: {.theorem #thm:main}` 的 #标签 本身就是
            // 可引用坐标（笔记写 @slug#thm:main 时被引卡片直接挂到这个块上）。
            // 栅栏内所有 #kind:value 词元都登记（fenceKind 取第一个，这里宽松全取）。
            {
                let mut rest = t;
                while let Some(h) = rest.find('#') {
                    let after = &rest[h + 1..];
                    let coord: String = after
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.'))
                        .collect();
                    let mut pit = coord.split(':');
                    let kind = pit.next().unwrap_or("");
                    let val = pit.next().unwrap_or("");
                    // v0.11.75：裸标签 #cor（≡ cor:cor）同样登记为可引用坐标
                    let bare = val.is_empty()
                        && matches!(kind, "thm" | "lem" | "cor" | "prop" | "def" | "ass" | "rem" | "eg" | "exa");
                    if pit.next().is_none() && (!val.is_empty() || bare)
                        && !kind.is_empty()
                        && kind.chars().all(|c| c.is_ascii_lowercase())
                        && val.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                    {
                        out.push((if bare { format!("{kind}:{kind}") } else { coord.to_string() }, i));
                    }
                    rest = after;
                }
            }
            // 定理环境围栏头（下一非空行）
            for j in i + 1..text.lines().count().min(i + 8) {
                let h = text.lines().nth(j).map(str::trim).unwrap_or("");
                if h.is_empty() {
                    continue;
                }
                if h.starts_with(":::") {
                    break;
                }
                if let Some(v) = env_header_coord(h) {
                    out.push((format!("thm:{v}"), i));
                }
                break;
            }
            continue;
        }
        if let Some(h) = t.strip_prefix('#') {
            let h2 = h.trim_start_matches('#').trim_start();
            let num: String = h2.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
            let num = num.trim_end_matches('.');
            let rest = h2.get(num.len()..).unwrap_or("").trim_start_matches(['.', '、', ' ']);
            if !num.is_empty() && !rest.is_empty() {
                out.push((format!("sec:{num}"), i));
            }
            continue;
        }
        // v0.11.76：启发式环境段落的行尾显式标签（回填写入的 {#def:1} / {#cor} 等）→ 锚点，
        // 被引卡片/跳转与围栏标签同一坐标系（裸标签已归一为 cor:cor）
        if !in_fence && !in_math {
            if let Some(full) = engine::trailing_env_label(l) {
                out.push((full, i));
                continue;
            }
        }
        let dollar_count = t.matches("$$").count();
        if dollar_count > 0 {
            let tail = t.rsplit("$$").next().unwrap_or("").trim();
            if !in_math && dollar_count % 2 == 1 {
                in_math = true;
            } else if in_math {
                in_math = false;
                if let Some(v) = trailing_paren_number(tail) {
                    out.push((format!("eq:{v}"), i));
                }
            } else if let Some(v) = trailing_paren_number(tail) {
                out.push((format!("eq:{v}"), i));
            }
        }
    }
    out
}

/// 大小写不敏感的 @slug 行内匹配（笔记手写大小写随机，refs 已归一化小写）。
fn line_has_ref_ci(line: &str, slug: &str) -> bool {
    let lower = line.to_lowercase();
    let needle = format!("@{slug}");
    let mut idx = 0usize;
    while let Some(pos) = lower[idx..].find(&needle) {
        let abs = idx + pos;
        let before_ok = abs == 0
            || !lower[..abs]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '_' | '.' | '-' | '/' | '\\'))
                .unwrap_or(false);
        if before_ok {
            return true;
        }
        idx = abs + needle.len();
    }
    false
}

/// 笔记里包含该引用的块（段落/列表/围栏内容），封顶 12 行；找不到行则取 refs 行后的首段。
fn excerpt_for_ref(text: &str, slug: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let fm_end = if lines.first().map(|l| l.trim()) == Some("---") {
        lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i + 1)
            .unwrap_or(0)
    } else {
        0
    };
    let mut hit = None;
    for (i, l) in lines.iter().enumerate().skip(fm_end) {
        if line_has_ref_ci(l, slug) {
            hit = Some(i);
            break;
        }
    }
    let Some(i) = hit else {
        return String::new();
    };
    // 向上扩到块首（空行/标题/页锚/围栏界停）
    let boundary = |l: &str| {
        let t = l.trim_start();
        // v0.11.72：`[/]` 是引用区域的显式收尾标记（用户手写可选）——
        // 与空行/标题/页锚/围栏同级截断摘录区
        t.is_empty() || t == "[/]" || t.starts_with('#') || t.starts_with("<!--") || t.starts_with(":::")
    };
    let mut start = i;
    while start > fm_end && !boundary(lines[start - 1]) {
        start -= 1;
    }
    let mut end = i;
    while end + 1 < lines.len() && !boundary(lines[end + 1]) && end + 1 - start < 12 {
        end += 1;
    }
    lines[start..=end.min(start + 11)].join("\n")
}

/// bundle 目录名 → base（去尾部 .md，兼容 <name>.md/ 新目录与 <name>/ 旧目录）。
pub(crate) fn bundle_base(dir: &str) -> String {
    dir.strip_suffix(".md")
        .or_else(|| dir.strip_suffix(".MD"))
        .unwrap_or(dir)
        .to_string()
}

/// 目标 rel 的可被 @ 引用的 slug 集合。
fn target_slugs(rel: &str) -> Vec<String> {
    let lower = rel.to_lowercase();
    if !lower.ends_with(".md") {
        return Vec::new();
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() == 3
        && parts[0] == "literature"
        && (parts[2].ends_with(".md") || parts[2].ends_with(".MD"))
    {
        return vec![bundle_base(parts[1])];
    }
    if parts.len() == 3
        && parts[0] == "notes"
        && (parts[2].ends_with(".md") || parts[2].ends_with(".MD"))
    {
        return vec![bundle_base(parts[1])];
    }
    rel.rsplit('/')
        .next()
        .and_then(|n| n.strip_suffix(".md").or_else(|| n.strip_suffix(".MD")))
        .map(|s| vec![s.to_string()])
        .unwrap_or_default()
}

/// v0.11.73：给项目里无标签的定理类环境围栏注入 {#kind:no} 标签（原文编号优先，无编号 auto-N）。
/// rel = Some 只处理单个文件（转换完成后的自动补标用）；None = 全库扫描。
/// 机械确定性、幂等；返回累计统计供信息横幅展示。
#[tauri::command]
fn blocks_label_backfill(root: String, rel: Option<String>) -> Result<engine::LabelBackfillStats, String> {
    let base = proj_abs(&root, "")?;
    let mut files = Vec::new();
    if let Some(rel) = rel.as_deref().filter(|r| !r.is_empty()) {
        let p = proj_abs(&root, rel)?;
        if !p.is_file() {
            return Err(format!("文件不存在：{rel}"));
        }
        files.push(p);
    } else {
        collect_md_files(&base, &mut files);
    }
    let mut stats = engine::LabelBackfillStats::default();
    for p in files {
        // 转换原始稿（<stem>.raw.md）跳过：它是排查用快照，不进渲染链
        if p.file_name().map(|n| n.to_string_lossy().ends_with(".raw.md")).unwrap_or(false) {
            continue;
        }
        let text = match fs::read_to_string(&p) {
            Ok(t) => t,
            Err(_) => continue,
        };
        let (new_text, st) = engine::backfill_block_labels(&text);
        stats.labeled += st.labeled;
        stats.auto_labeled += st.auto_labeled;
        stats.already_labeled += st.already_labeled;
        stats.collision += st.collision;
        stats.relabeled += st.relabeled;
        if new_text != text {
            fs::write(&p, new_text).map_err(|e| format!("写回失败（{}）：{e}", p.display()))?;
        }
    }
    Ok(stats)
}

/// 坐标 → 目标文档锚点（命中 / 同号跨类降级 / 未命中）；供被引卡片与融合气泡共用。
fn resolve_anchor(
    coord: &str,
    anchors: &[(String, usize)],
) -> (Option<String>, String, bool) {
    if anchors.iter().any(|(k, _)| k == coord) {
        return (Some(coord.to_string()), coord_label(coord), false);
    }
    let kind = coord.split(':').next().unwrap_or("");
    let num = coord.get(kind.len() + 1..).unwrap_or("");
    let cand = ["thm", "eq", "sec", "page"]
        .iter()
        .map(|k| format!("{k}:{num}"))
        .find(|key| anchors.iter().any(|(k, _)| k == key));
    match cand {
        Some(key) => (Some(key.clone()), format!("{}（位置已变动）", coord_label(&key)), true),
        None => (None, String::new(), true),
    }
}

/// 哪些手写笔记引用了本文档、引用位置解析为何（卡片栏数据源）。
/// 只扫各笔记的 front matter refs 行（正文不读全量逐行，refs 是归一化镜像）。
#[tauri::command]
fn note_cards(root: String, rel: String) -> Result<Vec<NoteCard>, String> {
    let slugs = target_slugs(&rel);
    if slugs.is_empty() {
        return Ok(Vec::new());
    }
    let base = proj_abs(&root, "")?;
    let target_text = fs::read_to_string(base.join(&rel)).unwrap_or_default();
    let anchors = target_anchor_lines(&target_text);

    let mut note_files = Vec::new();
    let notes_dir = base.join("notes");
    if notes_dir.is_dir() {
        collect_md_files(&notes_dir, &mut note_files);
    }
    let mut out: Vec<NoteCard> = Vec::new();
    for p in note_files {
        let note_rel = p
            .strip_prefix(&base)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if note_rel == rel {
            continue; // 自己引自己不显示
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        for entry in parse_fm_refs(&text) {
            let body = entry.trim_start_matches('@');
            let (slug, coord) = match body.find('#') {
                Some(k) => (&body[..k], Some(&body[k + 1..])),
                None => (body, None),
            };
            if slug.is_empty() || !slugs.iter().any(|s| s.eq_ignore_ascii_case(slug)) {
                continue;
            }
            let (anchor, anchor_label, drifted) = match coord {
                None => (None, String::new(), false),
                Some(c) => resolve_anchor(c, &anchors),
            };
            let evidence = anchor.as_deref().and_then(|a| {
                anchors
                    .iter()
                    .find(|(k, _)| k == a)
                    .and_then(|(_, ln)| refanchor::evidence_at_line(&rel, a, &target_text, *ln))
            });
            let excerpt = excerpt_for_ref(&text, slug);
            out.push(NoteCard {
                note_rel: note_rel.clone(),
                entry: entry.clone(),
                anchor,
                anchor_label,
                drifted,
                excerpt,
                evidence,
            });
        }
    }
    // v0.12.29：融合稿「读书笔记」自动块里的笔记气泡（notes_autolink 写入；笔记原文不动）
    for (note_rel, coord, excerpt, stored_evidence) in parse_fusion_bubbles(&target_text) {
        let (mut anchor, mut anchor_label, mut drifted) = match coord.clone() {
            Some(c) => resolve_anchor(&c, &anchors),
            None => (None, String::new(), false),
        };
        // v0.13.0 EvidenceRef：旧 coord 命中失败时，用 bubble 里保存的 quote 做重定位；
        // 重定位成功（Relocated）即把 anchor 刷到新位置，UI 不再显示「位置已变动」。
        let mut evidence = stored_evidence;
        if let Some(ev) = evidence.clone() {
            if anchor.is_none() {
                let r = refanchor::resolve_evidence(&target_text, &ev, &anchors);
                match r.status {
                    refanchor::RefStatus::Relocated => {
                        if let Some(nb) = r.refreshed.as_ref() {
                            anchor = Some(nb.block_id.clone());
                            anchor_label = coord_label(&nb.block_id);
                            drifted = false;
                        }
                    }
                    refanchor::RefStatus::Found => {
                        drifted = false;
                    }
                    refanchor::RefStatus::Drifted => {}
                }
            }
        }
        if evidence.is_none() {
            evidence = anchor.as_deref().and_then(|a| {
                anchors
                    .iter()
                    .find(|(k, _)| k == a)
                    .and_then(|(_, ln)| refanchor::evidence_at_line(&rel, a, &target_text, *ln))
            });
        }
        if out.iter().any(|x| x.note_rel == note_rel && x.anchor == anchor) {
            continue; // 与笔记 front matter refs 重复时只保留一份
        }
        out.push(NoteCard {
            note_rel,
            entry: "fusion".into(),
            anchor,
            anchor_label,
            drifted,
            excerpt,
            evidence,
        });
    }
    // 排序：有锚点的按锚点、文件级置后；同锚点按笔记路径
    out.sort_by(|a, b| {
        (a.anchor.is_none(), a.anchor.clone().unwrap_or_default(), &a.note_rel)
            .cmp(&(b.anchor.is_none(), b.anchor.clone().unwrap_or_default(), &b.note_rel))
    });
    Ok(out)
}

// ---------- 融合视图锚点收集 ----------

#[derive(serde::Serialize)]
struct FusionAnchor {
    page: u32,
    /// 位置串（§x.y / (3.5) 原文，去掉前导 §）
    pos: Option<String>,
    /// 锚点所在行
    line: String,
    /// 所在块（段落/列表项）全文，封顶 12 行
    excerpt: String,
}

#[derive(serde::Serialize)]
struct FusionNote {
    rel: String,
    anchors: Vec<FusionAnchor>,
}

/// 解析行内 `[[p.N]]` / `[[p.N §x.y]]` / `[[p.N (3.5)]]` 锚点
fn parse_fusion_anchors(line: &str) -> Vec<(u32, Option<String>)> {
    let mut out = Vec::new();
    let mut rest = line;
    while let Some(start) = rest.find("[[p.") {
        let after = &rest[start + 4..];
        let digits = after.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            rest = after.get(1..).unwrap_or("");
            continue;
        }
        let Ok(num) = after[..digits].parse::<u32>() else {
            rest = after.get(digits..).unwrap_or("");
            continue;
        };
        let tail = &after[digits..];
        match tail.find("]]") {
            Some(end) => {
                let inner = tail[..end].trim();
                let pos = if inner.is_empty() {
                    None
                } else {
                    Some(inner.trim_start_matches(['§', ' ']).to_string())
                };
                out.push((num, pos));
                rest = tail.get(end..).unwrap_or("");
            }
            None => rest = tail.get(1..).unwrap_or(""),
        }
        if rest.is_empty() {
            break;
        }
    }
    out
}

/// 取行所在块（向上下扩到空行/标题/另一个锚点行为止，封顶 12 行）
fn block_excerpt(lines: &[&str], idx: usize) -> String {
    let is_break = |l: &str| {
        let t = l.trim();
        t.is_empty() || t.starts_with('#') || !parse_fusion_anchors(l).is_empty()
    };
    let mut lo = idx;
    while lo > 0 && !is_break(lines[lo - 1]) {
        lo -= 1;
    }
    let mut hi = idx;
    while hi + 1 < lines.len() && !is_break(lines[hi + 1]) {
        hi += 1;
    }
    let block = &lines[lo..=hi];
    if block.len() > 12 {
        let keep = 12;
        let half = keep / 2;
        lines[idx.saturating_sub(half).max(lo)..=(idx + half).min(hi)]
            .iter()
            .map(|s| s.trim_end())
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        block.iter().map(|s| s.trim_end()).collect::<Vec<_>>().join("\n")
    }
}

/// 融合视图数据：哪些笔记以 @slug 声明本篇 + 各自的 [[p.N]] 页锚点（无锚点的记为篇级相关，anchors 空）
#[tauri::command]
fn ref_fusion(root: String, slug: String) -> Result<Vec<FusionNote>, String> {
    if slug.is_empty() || slug.contains('/') || slug.contains("..") {
        return Err("非法 slug".into());
    }
    let base = proj_abs(&root, "")?;
    let mut md = Vec::new();
    collect_md_files(&base, &mut md);
    let mut out = Vec::new();
    for p in md {
        let rel = p
            .strip_prefix(&base)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.to_string_lossy().into_owned());
        if rel.starts_with(&format!("literature/{slug}/")) || rel.starts_with(&format!("literature/{slug}.md/")) {
            continue; // 文献自身不算
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        if !text.lines().any(|l| line_has_ref(l, &slug)) {
            continue; // 未声明本篇的笔记不参与融合
        }
        let lines: Vec<&str> = text.lines().collect();
        let mut anchors = Vec::new();
        for (i, l) in lines.iter().enumerate() {
            for (page, pos) in parse_fusion_anchors(l) {
                anchors.push(FusionAnchor {
                    page,
                    pos,
                    line: l.trim().chars().take(100).collect(),
                    excerpt: block_excerpt(&lines, i),
                });
            }
        }
        out.push(FusionNote { rel, anchors });
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

// ---------- v0.12.29 笔记自动链接（规则启发式：归属文献 + 编号锚点写回正文） ----------

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AutolinkNote {
    note_rel: String,
    paper: Option<String>,
    /// 写入融合稿的笔记气泡数
    bubbles: usize,
    /// 本次是否改动了融合稿
    changed: bool,
    /// v0.13.0：是否已转为待审提案（未直接写盘）
    proposed: bool,
    reason: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AutolinkReport {
    notes: Vec<AutolinkNote>,
    linked: usize,
    bubbles: usize,
    /// v0.13.0：本次生成/复用的待审提案数
    proposals: usize,
}

struct LitMeta {
    slug: String,
    title: String,
    year: String,
    /// 融合稿（<slug>-fusion.md）相对路径；不存在则 None
    fusion_rel: Option<String>,
    /// 读取标题/锚点表用的主文稿（融合稿优先）
    main_rel: String,
}

#[derive(Clone)]
struct Bubble {
    note_rel: String,
    coord: Option<String>,
    excerpt: String,
    /// v0.13.0：生成时的统一证据（写入 rf-note JSON；旧数据缺省 None，读取时按 coord 补齐）
    evidence: Option<refanchor::EvidenceRef>,
}

fn front_matter_field(text: &str, key: &str) -> Option<String> {
    let mut lines = text.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    let needle = format!("{key}:");
    for l in lines.take(40) {
        let t = l.trim();
        if t == "---" {
            break;
        }
        if let Some(v) = t.strip_prefix(&needle) {
            let v = v.trim().trim_matches(|c| c == '"' || c == '\'').trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn is_year4(s: &str) -> bool {
    s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit())
}

/// slug 的作者前缀与首个 4 位年份：`liuwang2026-an-ai` → ("liuwang", "2026")。
fn slug_author_year(slug: &str) -> (String, Option<String>) {
    let lower = slug.to_ascii_lowercase();
    let prefix: String = lower.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    let bytes = lower.as_bytes();
    let year = (0..bytes.len().saturating_sub(3))
        .find(|&i| bytes[i..i + 4].iter().all(|b| b.is_ascii_digit()))
        .map(|i| lower[i..i + 4].to_string());
    (prefix, year)
}

/// 项目文献元数据（标题/年份 + 主文稿路径），按 slug 排序。
fn literature_metas(root: &str) -> Result<Vec<LitMeta>, String> {
    let base = proj_abs(root, "")?;
    let lit = base.join("literature");
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(&lit) else { return Ok(out) };
    for e in rd.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let dir_name = e.file_name().to_string_lossy().to_string();
        if dir_name.starts_with('.') {
            continue;
        }
        // v0.13.32：目录可带 .md 后缀（<slug>.md/）；slug 取 base，主稿候选按 base 命名。
        let slug = bundle_base(&dir_name);
        let legacy_fusion = dir.join(format!("{slug}-fusion.md"));
        let display = dir.join(format!("{slug}.md"));
        let main = if legacy_fusion.is_file() {
            legacy_fusion.clone()
        } else if display.is_file() {
            display.clone()
        } else {
            let paper = dir.join("paper.md");
            if paper.is_file() {
                paper
            } else {
                continue;
            }
        };
        let text = fs::read_to_string(&main).unwrap_or_default();
        let title = front_matter_field(&text, "title")
            .or_else(|| title_of_text(&text))
            .unwrap_or_else(|| slug.clone());
        let year = front_matter_field(&text, "year")
            .filter(|y| is_year4(y))
            .or_else(|| slug_author_year(&slug).1)
            .unwrap_or_default();
        let main_rel = main
            .strip_prefix(&base)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        // fusion 稿：旧 <slug>-fusion.md 或新同名显示稿（<slug>.md / 目录 slug.md/ 内）
        let fusion_rel = (main == legacy_fusion || main == display).then(|| main_rel.clone());
        out.push(LitMeta { slug, title, year, fusion_rel, main_rel });
    }
    out.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(out)
}

/// 去掉非字母数字并转小写（吸收分隔符/大小写差异）。
fn squeeze_alnum(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// 规则推断笔记归属的文献 slug：标题整串命中 > 标题实词命中率 > 作者前缀+年份。
/// 只在唯一高置信候选时返回，模棱两可一律不猜。
fn infer_paper_slug(note_text: &str, metas: &[LitMeta]) -> Option<String> {
    let hay = note_text.to_ascii_lowercase();
    let sq = squeeze_alnum(&hay);
    let mut scored: Vec<(f64, usize)> = Vec::new();
    for (i, m) in metas.iter().enumerate() {
        let mut score = 0.0f64;
        let title_sq = squeeze_alnum(&m.title.to_ascii_lowercase());
        if title_sq.chars().count() >= 12 && sq.contains(&title_sq) {
            score += 100.0;
        } else {
            let lower = m.title.to_ascii_lowercase();
            let mut words: Vec<&str> = Vec::new();
            for w in lower.split(|c: char| !c.is_ascii_alphanumeric()) {
                if w.len() >= 5 && !words.contains(&w) {
                    words.push(w);
                }
            }
            if words.len() >= 2 {
                let hit = words.iter().filter(|w| hay.contains(**w)).count();
                let ratio = hit as f64 / words.len() as f64;
                if ratio >= 0.6 {
                    score += 60.0 * ratio;
                }
            }
        }
        let (prefix, slug_year) = slug_author_year(&m.slug);
        let year = if is_year4(&m.year) { m.year.clone() } else { slug_year.unwrap_or_default() };
        if is_year4(&year) && prefix.len() >= 5 && sq.contains(&prefix) && hay.contains(&year) {
            score += 50.0;
        }
        if score > 0.0 {
            scored.push((score, i));
        }
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let (best, idx) = *scored.first()?;
    if best < 50.0 {
        return None;
    }
    if let Some(second) = scored.get(1) {
        if second.0 + 20.0 > best {
            return None; // 两个候选太接近：保守不自动连
        }
    }
    Some(metas[idx].slug.clone())
}

/// 锚点坐标的显示标签（定理 2.1 / §3.2 / (3.5) / 第 7 页）。
fn coord_label(full: &str) -> String {
    let kind = full.split(':').next().unwrap_or("");
    let v = full.split(':').nth(1).unwrap_or("");
    match kind {
        "thm" => format!("定理 {v}"),
        "lem" => format!("引理 {v}"),
        "cor" => format!("推论 {v}"),
        "prop" => format!("命题 {v}"),
        "def" => format!("定义 {v}"),
        "ass" => format!("假设 {v}"),
        "rem" => format!("注记 {v}"),
        "eg" => format!("例 {v}"),
        "exa" => format!("例题 {v}"),
        "sec" => format!("§{v}"),
        "eq" => format!("({v})"),
        "page" => format!("第 {v} 页"),
        _ => full.to_string(),
    }
}

/// 篇级气泡的摘要：front matter 后第一个非空正文块（跳过标题/注释），≤6 行。
fn lead_excerpt(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = if lines.first().map(|l| l.trim()) == Some("---") {
        lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i + 1)
            .unwrap_or(0)
    } else {
        0
    };
    let mut out: Vec<&str> = Vec::new();
    for l in lines[start..].iter() {
        let t = l.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with("<!--") {
            if !out.is_empty() {
                break;
            }
            continue;
        }
        out.push(l.trim_end());
        if out.len() >= 6 {
            break;
        }
    }
    out.join("\n")
}

/// 笔记正文里可定位的行级坐标（跳过注释/代码/公式/围栏/标题/表格），坐标须在文献锚点表内。
fn collect_line_coords(
    text: &str,
    anchors: &std::collections::HashSet<String>,
) -> Vec<(usize, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let fm_close = if lines.first().map(|l| l.trim()) == Some("---") {
        lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i)
    } else {
        None
    };
    let mut out = Vec::new();
    let mut in_comment = false;
    let mut in_code = false;
    let mut in_colon = false;
    let mut in_math = false;
    for (i, raw) in lines.iter().enumerate() {
        if fm_close.map(|c| i <= c).unwrap_or(false) {
            continue;
        }
        let t = raw.trim_start();
        if in_comment {
            if t.contains("-->") {
                in_comment = false;
            }
            continue;
        }
        if t.starts_with("<!--") {
            if !t.contains("-->") {
                in_comment = true;
            }
            continue;
        }
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        if t.starts_with(":::") {
            if t == ":::" {
                in_colon = false;
            } else if t.matches(":::").count() < 2 {
                in_colon = true;
            }
            continue;
        }
        if in_colon {
            continue;
        }
        let dollars = raw.matches("$$").count();
        if in_math || dollars > 0 {
            if dollars % 2 == 1 {
                in_math = !in_math;
            }
            continue;
        }
        if t.starts_with('#') || t.starts_with('|') {
            continue;
        }
        if let Some(coord) = engine::coord_after_slug(raw, 0) {
            if anchors.contains(&coord) {
                out.push((i, coord));
            }
        }
    }
    out
}

/// 一篇笔记对一篇文献的气泡：显式 @slug#coord 优先，其次正文编号引用，都无则篇级一条。
fn bubbles_for(
    note_rel: &str,
    text: &str,
    slug: &str,
    anchors: &std::collections::HashSet<String>,
    paper_rel: &str,
    target_text: &str,
    anchor_lines: &[(String, usize)],
) -> Vec<Bubble> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<Bubble> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for entry in engine::parse_note_refs(text) {
        let body = entry.trim_start_matches('@');
        let (s, coord) = match body.find('#') {
            Some(k) => (&body[..k], Some(body[k + 1..].to_string())),
            None => (body, None),
        };
        if !s.eq_ignore_ascii_case(slug) {
            continue;
        }
        let Some(c) = coord else { continue };
        if seen.insert(c.clone()) {
            let evidence = anchor_lines
                .iter()
                .find(|(k, _)| *k == c)
                .and_then(|(_, ln)| refanchor::evidence_at_line(paper_rel, &c, target_text, *ln));
            out.push(Bubble {
                note_rel: note_rel.to_string(),
                coord: Some(c),
                excerpt: excerpt_for_ref(text, slug),
                evidence,
            });
        }
    }
    for (i, coord) in collect_line_coords(text, anchors) {
        if seen.insert(coord.clone()) {
            let evidence = anchor_lines
                .iter()
                .find(|(k, _)| *k == coord)
                .and_then(|(_, ln)| refanchor::evidence_at_line(paper_rel, &coord, target_text, *ln));
            out.push(Bubble {
                note_rel: note_rel.to_string(),
                coord: Some(coord),
                excerpt: block_excerpt(&lines, i),
                evidence,
            });
        }
    }
    if out.is_empty() {
        out.push(Bubble {
            note_rel: note_rel.to_string(),
            coord: None,
            excerpt: lead_excerpt(text),
            evidence: None,
        });
    }
    out
}

/// 融合稿「读书笔记」段的自动气泡块标记（重跑只替换标记之间，用户手写内容保留）。
const RF_BEGIN: &str = "<!-- rf-notes:auto:begin -->";
const RF_END: &str = "<!-- rf-notes:auto:end -->";

fn render_bubbles(bubbles: &[Bubble]) -> String {
    let mut s = String::new();
    for b in bubbles {
        let mut payload = serde_json::json!({ "note": b.note_rel, "coord": b.coord });
        if let Some(ev) = &b.evidence {
            payload["evidence"] = serde_json::to_value(ev).unwrap_or(serde_json::Value::Null);
        }
        s.push_str(&format!("<!-- rf-note {payload} -->\n"));
        for l in b.excerpt.lines() {
            if l.trim().is_empty() {
                s.push_str(">\n");
            } else {
                s.push_str(&format!("> {}\n", l.trim_end()));
            }
        }
        s.push('\n');
    }
    s.trim_end().to_string()
}

/// 替换融合稿里的自动气泡块（RF_BEGIN…RF_END）；无自动块时插到「## 读书笔记」段首，
/// 缺该段则文末新建。返回 (新文本, 是否有变化)。
fn update_reading_block(md: &str, block: &str) -> (String, bool) {
    let lines: Vec<&str> = md.lines().collect();
    let begin = lines.iter().position(|l| l.trim() == RF_BEGIN);
    let end = lines.iter().position(|l| l.trim() == RF_END);
    if block.is_empty() && begin.is_none() && end.is_none() {
        return (md.to_string(), false);
    }
    let keep_nl = md.ends_with('\n');
    let mut out: Vec<String> = Vec::new();
    match (begin, end) {
        (Some(b), Some(e)) if b <= e => {
            out.extend(lines[..b].iter().map(|s| s.to_string()));
            if !block.is_empty() {
                if !out.last().map(|s| s.trim().is_empty()).unwrap_or(true) {
                    out.push(String::new());
                }
                out.push(RF_BEGIN.to_string());
                out.extend(block.lines().map(|s| s.to_string()));
                out.push(RF_END.to_string());
            }
            out.extend(lines[e + 1..].iter().map(|s| s.to_string()));
        }
        _ => {
            let heading = lines.iter().position(|l| l.trim() == "## 读书笔记");
            let at = match heading {
                Some(h) => {
                    let mut at = h + 1;
                    while at < lines.len() && lines[at].trim().is_empty() {
                        at += 1;
                    }
                    at
                }
                None => lines.len(),
            };
            out.extend(lines[..at].iter().map(|s| s.to_string()));
            if heading.is_none() {
                if !out.last().map(|s| s.trim().is_empty()).unwrap_or(true) {
                    out.push(String::new());
                }
                out.push("## 读书笔记".to_string());
                out.push(String::new());
            }
            if !block.is_empty() {
                if !out.last().map(|s| s.trim().is_empty()).unwrap_or(true) {
                    out.push(String::new());
                }
                out.push(RF_BEGIN.to_string());
                out.extend(block.lines().map(|s| s.to_string()));
                out.push(RF_END.to_string());
                out.push(String::new());
            }
            out.extend(lines[at..].iter().map(|s| s.to_string()));
        }
    }
    let mut joined = out.join("\n");
    while joined.contains("\n\n\n") {
        joined = joined.replace("\n\n\n", "\n\n");
    }
    if keep_nl && !joined.ends_with('\n') {
        joined.push('\n');
    }
    let changed = joined != md;
    (joined, changed)
}

/// 解析融合稿「读书笔记」段里的自动气泡（rf-note 注释 + 紧随的 > 引文块）。
fn parse_fusion_bubbles(text: &str) -> Vec<(String, Option<String>, String, Option<refanchor::EvidenceRef>)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let mut in_sec = false;
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim();
        if t == "## 读书笔记" {
            in_sec = true;
            i += 1;
            continue;
        }
        if in_sec && t.starts_with("## ") {
            in_sec = false;
        }
        if in_sec {
            if let Some(args) = t.strip_prefix("<!-- rf-note ").and_then(|r| r.strip_suffix("-->")) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(args.trim()) {
                    let note = v.get("note").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let coord = v.get("coord").and_then(|x| x.as_str()).map(str::to_string);
                    let evidence: Option<refanchor::EvidenceRef> = v
                        .get("evidence")
                        .and_then(|e| serde_json::from_value(e.clone()).ok());
                    let mut ex: Vec<String> = Vec::new();
                    let mut j = i + 1;
                    while j < lines.len() {
                        let lt = lines[j].trim_end();
                        if let Some(q) = lt.strip_prefix("> ") {
                            ex.push(q.to_string());
                        } else if lt == ">" {
                            ex.push(String::new());
                        } else {
                            break;
                        }
                        j += 1;
                    }
                    if !note.is_empty() {
                        out.push((note, coord, ex.join("\n"), evidence));
                    }
                    i = j;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn notes_autolink_work(root: &str, only: Option<&str>) -> Result<AutolinkReport, String> {
    notes_autolink_work_mode(root, only, false, None)
}

fn notes_autolink_work_mode(
    root: &str,
    only: Option<&str>,
    as_proposal: bool,
    job: Option<&jobs::JobToken>,
) -> Result<AutolinkReport, String> {
    if let Some(job) = job { jobs::check(job)?; }
    let metas = literature_metas(root)?;
    let base = proj_abs(root, "")?;
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    if let Some(rel) = only {
        if !is_note_md(rel) {
            return Err("自动链接只支持 notes/ 下的手写笔记".into());
        }
        let p = proj_abs(root, rel)?;
        if !p.is_file() {
            return Err(format!("笔记不存在：{rel}"));
        }
        files.push((rel.to_string(), p));
    } else {
        let notes = base.join("notes");
        let mut md = Vec::new();
        if notes.is_dir() {
            collect_md_files(&notes, &mut md);
        }
        for p in md {
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if name.starts_with('.') {
                continue; // OCR 原始 sidecar（.*.ocr.md）不参与
            }
            let rel = p
                .strip_prefix(&base)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if !rel.is_empty() {
                files.push((rel, p));
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
    }
    // 汇总：每篇文献的气泡（全部笔记处理完再统一写融合稿，同一篇的多个笔记合并到一段）
    let mut agg: std::collections::BTreeMap<String, Vec<Bubble>> = std::collections::BTreeMap::new();
    let mut notes = Vec::new();
    let mut linked = 0usize;
    let mut bubbles_total = 0usize;
    let mut note_targets: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for (rel, path) in files {
        if let Some(job) = job { jobs::check(job)?; }
        let Ok(text) = fs::read_to_string(&path) else { continue };
        // 归属文献：显式 @引用 优先（可能多篇），否则规则推断（唯一高置信）
        let mut explicit: Vec<String> = Vec::new();
        for entry in engine::parse_note_refs(&text) {
            let body = entry.trim_start_matches('@');
            let slug = body.split('#').next().unwrap_or(body);
            if let Some(m) = metas.iter().find(|m| m.slug.eq_ignore_ascii_case(slug)) {
                if !explicit.contains(&m.slug) {
                    explicit.push(m.slug.clone());
                }
            }
        }
        let targets: Vec<String> = if explicit.is_empty() {
            infer_paper_slug(&text, &metas).into_iter().collect()
        } else {
            explicit
        };
        if targets.is_empty() {
            notes.push(AutolinkNote {
                note_rel: rel,
                paper: None,
                bubbles: 0,
                changed: false,
                proposed: false,
                reason: "未识别所属文献".into(),
            });
            continue;
        }
        linked += 1;
        let mut note_bubbles = 0usize;
        let mut no_fusion = false;
        for slug in &targets {
            if let Some(job) = job { jobs::check(job)?; }
            let Some(meta) = metas.iter().find(|m| &m.slug == slug) else { continue };
            if meta.fusion_rel.is_none() {
                no_fusion = true;
                continue;
            }
            let paper_text = fs::read_to_string(base.join(&meta.main_rel)).unwrap_or_default();
            let anchor_lines = target_anchor_lines(&paper_text);
            let anchor_set: std::collections::HashSet<String> =
                anchor_lines.iter().map(|(k, _)| k.clone()).collect();
            let bs = bubbles_for(&rel, &text, slug, &anchor_set, &meta.main_rel, &paper_text, &anchor_lines);
            note_bubbles += bs.len();
            agg.entry(slug.clone()).or_default().extend(bs);
        }
        bubbles_total += note_bubbles;
        note_targets.insert(rel.clone(), targets.clone());
        let reason = if no_fusion {
            "文献缺少融合稿（先打开项目生成 <slug>-fusion.md）".to_string()
        } else {
            format!("已写入融合稿（{note_bubbles} 处气泡；笔记原文未改动）")
        };
        notes.push(AutolinkNote {
            note_rel: rel,
            paper: targets.first().cloned(),
            bubbles: note_bubbles,
            changed: false,
            proposed: false,
            reason,
        });
    }
    // 写各篇融合稿的「读书笔记」自动块（只替换标记之间，用户手写内容保留）
    let mut changed_slugs: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut proposed_slugs: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (slug, mut bs) in agg {
        if let Some(job) = job { jobs::check(job)?; }
        let Some(meta) = metas.iter().find(|m| m.slug == slug) else { continue };
        let Some(frel) = meta.fusion_rel.as_ref() else { continue };
        let paper_text = fs::read_to_string(base.join(&meta.main_rel)).unwrap_or_default();
        let pos: std::collections::HashMap<String, usize> =
            target_anchor_lines(&paper_text).into_iter().collect();
        bs.sort_by(|x, y| {
            let px = x.coord.as_ref().and_then(|c| pos.get(c)).copied().unwrap_or(usize::MAX);
            let py = y.coord.as_ref().and_then(|c| pos.get(c)).copied().unwrap_or(usize::MAX);
            px.cmp(&py).then_with(|| x.note_rel.cmp(&y.note_rel))
        });
        let p = base.join(frel);
        let cur = fs::read_to_string(&p).map_err(|e| format!("读取融合稿失败 {frel}: {e}"))?;
        let (next, changed) = update_reading_block(&cur, &render_bubbles(&bs));
        if changed {
            if let Some(job) = job { jobs::check(job)?; }
            if as_proposal {
                // v0.13.0：AI 永不直接改文件；融合稿更新先进 `.research/proposals/` 待审。
                let sources: Vec<refanchor::EvidenceRef> =
                    bs.iter().filter_map(|b| b.evidence.clone()).collect();
                proposals::create_proposal(root, "autolink", frel, &cur, &next, sources, None, None)?;
                proposed_slugs.insert(slug);
            } else {
                fs::write(&p, &next).map_err(|e| format!("写回融合稿失败 {frel}: {e}"))?;
                changed_slugs.insert(slug);
            }
        }
    }
    for n in notes.iter_mut() {
        let changed = note_targets
            .get(&n.note_rel)
            .map(|ts| ts.iter().any(|s| changed_slugs.contains(s)))
            .unwrap_or(false);
        n.changed = changed;
        let proposed = note_targets
            .get(&n.note_rel)
            .map(|ts| ts.iter().any(|s| proposed_slugs.contains(s)))
            .unwrap_or(false);
        n.proposed = proposed;
        if proposed {
            n.reason = format!("已生成待审提案（{} 处气泡；笔记原文未改动）", n.bubbles);
        } else if n.paper.is_some() && !changed && n.reason.starts_with("已写入") {
            n.reason = format!("融合稿已是最新（{} 处气泡）", n.bubbles);
        }
    }
    Ok(AutolinkReport {
        notes,
        linked,
        bubbles: bubbles_total,
        proposals: proposed_slugs.len(),
    })
}

/// 规则自动链接：手写笔记 → 项目文献的融合稿。推断归属文献与坐标后，把气泡写进
/// `literature/<slug>/<slug>-fusion.md` 的「读书笔记」自动块（标记包裹、只替换块内，
/// 用户手写内容保留）；**笔记原文（OCR/结构化稿）不改动**。
#[tauri::command]
async fn notes_autolink(
    root: String,
    rel: Option<String>,
    as_proposal: Option<bool>,
) -> Result<AutolinkReport, String> {
    // v0.13.0：接入统一任务注册表（同 key 重入拒绝、失败 60s 冷却、快照可回溯）。
    let scope = rel.clone().unwrap_or_else(|| "all".into());
    let token = jobs::begin(&root, "autolink", &scope, "notes-autolink")?;
    jobs::update(&token, "linking", 0, 0, "正在扫描笔记并生成融合稿气泡…");
    let worker_token = token.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            jobs::start(&worker_token)?;
            notes_autolink_work_mode(
                &root,
                rel.as_deref(),
                as_proposal.unwrap_or(true),
                Some(&worker_token),
            )
        })();
        match result {
            Ok(report) => {
                jobs::complete(&worker_token);
                Ok(report)
            }
            Err(error) => {
                jobs::fail(&worker_token, &error);
                Err(error)
            }
        }
    })
    .await
    .map_err(|e| format!("自动链接任务异常：{e}"))?
}

#[tauri::command]
fn job_list(root: String) -> Vec<jobs::Job> {
    jobs::list(&root)
}

#[tauri::command]
fn job_cancel(root: String, id: String) -> bool {
    let _ = jobs::list(&root); // ensure_root：加载该项目的任务快照
    jobs::cancel(&id)
}

/// v0.13.33：清除已结束的任务记录（done/failed/cancelled），返回清除数量。
#[tauri::command]
fn jobs_clear(root: String) -> usize {
    jobs::clear_terminal(&root)
}

#[tauri::command]
fn research_dir_migrate(root: String) -> Result<bool, String> {
    research_dir::migrate_legacy_research(&root)
}

// ---------- v0.13.0 AI 提案箱命令 ----------

#[tauri::command]
fn proposal_list(root: String) -> Result<Vec<proposals::Proposal>, String> {
    proposals::list_proposals(&root)
}

#[tauri::command]
fn proposal_decide(root: String, id: String, accept: bool) -> Result<proposals::Proposal, String> {
    proposals::decide_proposal(&root, &id, accept)
}

#[tauri::command]
fn proposal_create(
    root: String,
    kind: String,
    target_rel: String,
    after: String,
    sources: Option<Vec<refanchor::EvidenceRef>>,
    model: Option<String>,
) -> Result<proposals::Proposal, String> {
    let abs = proj_abs(&root, &target_rel)?;
    let before = fs::read_to_string(&abs).unwrap_or_default();
    proposals::create_proposal(
        &root,
        &kind,
        &target_rel,
        &before,
        &after,
        sources.unwrap_or_default(),
        model,
        None,
    )
}

// ---------- v0.13.0 研究笔记模板与 Prompt 纪律 ----------

#[tauri::command]
fn note_templates() -> Vec<templates::NoteTemplate> {
    templates::NOTE_TEMPLATES.to_vec()
}

#[tauri::command]
fn note_template_skeleton(kind: String, title: String) -> Result<String, String> {
    templates::note_skeleton(&kind, &title).ok_or_else(|| format!("未知的笔记类型：{kind}"))
}

// ---------- v0.13.0 PaperRead 借鉴 Phase 1：证明体检（Proof Audit） ----------

/// 证明体检：读当前论文 → LLM 六维审查 → 结果作为提案进入 AI 提案箱（不直接改文件）。
fn proof_audit_work(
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
    let abs = proj_abs(root, rel)?;
    let md = fs::read_to_string(&abs).map_err(|e| format!("读取论文失败：{e}"))?;
    if md.trim().is_empty() {
        return Err("论文正文为空，无法做证明体检".into());
    }
    let token = jobs::begin(root, "proof-audit", rel, "proof-audit")?;
    jobs::start(&token)?;
    jobs::update(&token, "auditing", 0, 0, "正在逐维度审查论文（Proof Audit）…");
    jobs::check(&token)?;
    let mut run = runs::start(root, "proof-audit", &format!("证明体检 · {rel}"), rel);
    run.model = Some(model.to_string());
    let messages = audit::build_messages(rel, &md, focus);
    let reply = match engine::openai_chat(base_url, api_key, model, messages, 32768) {
        Ok((content, _finish)) => content,
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            return Err(e);
        }
    };
    jobs::check(&token)?;
    let source_items = audit::collect_sources(rel, &md);
    let sources: Vec<refanchor::EvidenceRef> = source_items.into_iter().map(|s| s.evidence).collect();
    let report = audit::finalize_report(&reply, &sources);
    let target_rel = audit::report_rel(rel);
    let target_abs = proj_abs(root, &target_rel)?;
    let before = fs::read_to_string(&target_abs).unwrap_or_default();
    jobs::check(&token)?;
    match proposals::create_proposal(
        root,
        "proof-audit",
        &target_rel,
        &before,
        &report,
        sources,
        Some(model.to_string()),
        None,
    ) {
        Ok(p) => {
            run.meta = serde_json::json!({"proposalId": p.id, "targetRel": p.target_rel});
            runs::finish(root, &mut run, "done", &report);
            jobs::complete(&token);
            Ok(p)
        }
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            Err(e)
        }
    }
}

#[tauri::command]
async fn proof_audit(
    root: String,
    rel: String,
    focus: Option<String>,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<proposals::Proposal, String> {
    tauri::async_runtime::spawn_blocking(move || {
        proof_audit_work(&root, &rel, focus.as_deref(), &base_url, &api_key, &model)
    })
    .await
    .map_err(|e| format!("证明体检任务失败：{e}"))?
}

/// v0.13.1：按六类研究笔记模板调 LLM 起草正文 → 只生成提案，用户接受后才写入 notes/。
fn note_draft_work(
    root: &str,
    kind: &str,
    title: &str,
    instruction: Option<&str>,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<proposals::Proposal, String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("请先填写研究笔记标题".into());
    }
    if templates::note_template(kind).is_none() {
        return Err(format!("未知的研究笔记类型：{kind}"));
    }
    let token = jobs::begin(root, "note-draft", title, "note-draft")?;
    jobs::start(&token)?;
    jobs::update(&token, "drafting", 0, 0, "正在检索库内证据并起草研究笔记…");
    jobs::check(&token)?;
    let kind_label = templates::note_template(kind).map(|t| t.label).unwrap_or(kind);
    let mut run = runs::start(root, "note-draft", &format!("{kind_label} · {title}"), "");
    run.model = Some(model.to_string());
    let gathered = match agent::gather_context(root, title, None, None) {
        Ok(g) => g,
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            return Err(e);
        }
    };
    jobs::check(&token)?;
    let pairs: Vec<(String, String)> = gathered
        .sources
        .iter()
        .map(|s| (s.rel.clone(), s.snippet.clone()))
        .collect();
    let messages = templates::note_draft_messages(kind, title, instruction, &pairs)
        .ok_or_else(|| format!("未知的研究笔记类型：{kind}"))?;
    let reply = match engine::openai_chat(base_url, api_key, model, messages, 8192) {
        Ok((content, _finish)) => content,
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            return Err(e);
        }
    };
    jobs::check(&token)?;
    let linked_sources: Vec<(String, String)> = gathered
        .sources
        .iter()
        .map(|s| (format!("{}#L{}", s.rel, s.line), s.snippet.clone()))
        .collect();
    let finalized = templates::finalize_with_sources(&reply, &linked_sources);
    let body = templates::assemble_note(kind, title, &finalized)
        .ok_or_else(|| format!("未知的研究笔记类型：{kind}"))?;
    let sources: Vec<refanchor::EvidenceRef> = gathered
        .sources
        .iter()
        .map(|s| {
            refanchor::make_ref(
                &s.rel,
                &format!("L{}", s.line),
                if s.kind == "note" { "note" } else { "text" },
                &s.snippet,
                "",
                "",
                None,
                None,
            )
        })
        .collect();
    let date = Local::now().format("%y-%m-%d");
    let mut stem = engine::sanitize_name_base(title);
    if stem.is_empty() {
        stem = "note".into();
    }
    let existing = proposals::list_proposals(root).unwrap_or_default();
    let mut target_rel = format!("notes/{date}-{stem}.md");
    let mut n = 2usize;
    loop {
        let target_taken = proj_abs(root, &target_rel)
            .map(|p| p.exists())
            .unwrap_or(false)
            || existing.iter().any(|p| {
                p.target_rel == target_rel && (p.status == "pending" || p.status == "conflict")
            });
        if !target_taken {
            break;
        }
        target_rel = format!("notes/{date}-{stem}-{n}.md");
        n += 1;
    }
    let target_abs = proj_abs(root, &target_rel)?;
    let before = fs::read_to_string(&target_abs).unwrap_or_default();
    jobs::check(&token)?;
    match proposals::create_proposal(
        root,
        kind,
        &target_rel,
        &before,
        &body,
        sources,
        Some(model.to_string()),
        None,
    ) {
        Ok(p) => {
            run.rel = target_rel.clone();
            run.meta = serde_json::json!({"proposalId": p.id, "targetRel": p.target_rel});
            runs::finish(root, &mut run, "done", &finalized);
            jobs::complete(&token);
            Ok(p)
        }
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            Err(e)
        }
    }
}

#[tauri::command]
async fn note_draft(
    root: String,
    kind: String,
    title: String,
    instruction: Option<String>,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<proposals::Proposal, String> {
    tauri::async_runtime::spawn_blocking(move || {
        note_draft_work(
            &root,
            &kind,
            &title,
            instruction.as_deref(),
            &base_url,
            &api_key,
            &model,
        )
    })
    .await
    .map_err(|e| format!("笔记起草任务失败：{e}"))?
}

// ---------- v0.13.52：研究复盘（Fresh-eyes Review）→ AI 提案箱 + 运行账本 ----------

fn review_work(
    root: &str,
    rel: Option<&str>,
    goal: Option<&str>,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<proposals::Proposal, String> {
    let rel = rel.map(str::trim).filter(|s| !s.is_empty());
    let md = match rel {
        Some(r) => {
            let abs = proj_abs(root, r)?;
            fs::read_to_string(&abs).ok()
        }
        None => None,
    };
    let title = goal
        .map(str::trim)
        .filter(|g| !g.is_empty())
        .map(|g| format!("研究复盘 · {}", g.chars().take(30).collect::<String>()))
        .unwrap_or_else(|| "研究复盘".to_string());
    let token = jobs::begin(root, "review", rel.unwrap_or("project"), "research-review")?;
    jobs::start(&token)?;
    jobs::update(&token, "reviewing", 0, 0, "正在用新鲜视角复盘研究进展…");
    jobs::check(&token)?;
    let mut run = runs::start(root, "review", &title, rel.unwrap_or(""));
    run.model = Some(model.to_string());
    let messages = audit::build_review_messages(root, goal, rel, md.as_deref());
    let reply = match engine::openai_chat(base_url, api_key, model, messages, 8192) {
        Ok((content, _finish)) => content,
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            return Err(e);
        }
    };
    jobs::check(&token)?;
    let doc_sources: Vec<refanchor::EvidenceRef> = match (rel, md.as_deref()) {
        (Some(r), Some(m)) => audit::collect_sources(r, m).into_iter().map(|s| s.evidence).collect(),
        _ => Vec::new(),
    };
    let report = audit::finalize_report(&reply, &doc_sources);
    let (report, _missing_runs) = runs::validate_run_links(root, &report);
    // 提案来源：文档证据 + 复盘中实际引用的运行记录（便于在提案箱中点击回看）。
    let mut sources = doc_sources;
    for r in runs::list(root, 20) {
        if r.id != run.id && report.contains(&r.id) {
            let quote = if r.summary.is_empty() { r.title.clone() } else { r.summary.clone() };
            sources.push(refanchor::make_ref(
                &format!(".researchfusion/runs/{}.json", r.id),
                &r.id,
                "run",
                &quote,
                "",
                "",
                None,
                None,
            ));
        }
    }
    let existing = proposals::list_proposals(root).unwrap_or_default();
    let base_target = audit::review_report_rel();
    let mut target_rel = base_target.clone();
    let mut n = 2usize;
    while proj_abs(root, &target_rel).map(|p| p.exists()).unwrap_or(false)
        || existing.iter().any(|p| p.target_rel == target_rel && (p.status == "pending" || p.status == "conflict"))
    {
        let stem = base_target.trim_end_matches(".md");
        target_rel = format!("{stem}-{n}.md");
        n += 1;
    }
    let target_abs = proj_abs(root, &target_rel)?;
    let before = fs::read_to_string(&target_abs).unwrap_or_default();
    jobs::check(&token)?;
    match proposals::create_proposal(
        root,
        "review",
        &target_rel,
        &before,
        &report,
        sources,
        Some(model.to_string()),
        None,
    ) {
        Ok(p) => {
            run.rel = rel.unwrap_or("").to_string();
            run.meta = serde_json::json!({"proposalId": p.id, "targetRel": p.target_rel});
            runs::finish(root, &mut run, "done", &report);
            jobs::complete(&token);
            Ok(p)
        }
        Err(e) => {
            runs::finish(root, &mut run, "error", &e);
            jobs::fail(&token, &e);
            Err(e)
        }
    }
}

#[tauri::command]
async fn research_review(
    root: String,
    rel: Option<String>,
    goal: Option<String>,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<proposals::Proposal, String> {
    tauri::async_runtime::spawn_blocking(move || {
        review_work(
            &root,
            rel.as_deref(),
            goal.as_deref(),
            &base_url,
            &api_key,
            &model,
        )
    })
    .await
    .map_err(|e| format!("研究复盘任务失败：{e}"))?
}

// ---------- v0.15.0：原生引用核验 ----------

#[tauri::command]
async fn citation_verify(references: Vec<String>) -> Result<citation_verify::CitationVerifyResult, String> {
    tauri::async_runtime::spawn_blocking(move || citation_verify::verify_references(&references))
        .await
        .map_err(|e| format!("引用核验任务失败：{e}"))?
}

// ---------- v0.13.52：文献在线检索 / 证据图落盘 / 外部链接 ----------

#[tauri::command]
async fn lit_search(
    query: String,
    limit: Option<usize>,
    sources: Option<Vec<String>>,
) -> Result<litsearch::LitSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        litsearch::search_literature(&query, limit.unwrap_or(10), sources.as_deref())
    })
    .await
    .map_err(|e| format!("文献检索任务失败：{e}"))
}

/// v0.16.0：问题驱动多轮文献检索 + BM25/覆盖度/时效/影响力融合评分（可选 LLM 查询规划与评分理由）。
#[tauri::command]
async fn lit_search_smart(
    query: String,
    limit: Option<usize>,
    budget: Option<String>,
    sources: Option<Vec<String>>,
    llm: Option<litsearch::LlmSearchConfig>,
) -> Result<litsearch::SmartLitSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        litsearch::search_literature_smart(
            &query,
            limit.unwrap_or(10),
            budget.as_deref().unwrap_or("balanced"),
            sources.as_deref(),
            llm.as_ref(),
        )
    })
    .await
    .map_err(|e| format!("智能文献检索任务失败：{e}"))
}

/// 把前端 canvas 裁剪出的 PNG data URL 保存为项目内证据图（如 `<bundle>/evidence/figure-p3-xxx.png`）。
#[tauri::command]
fn write_png_data_url(root: String, rel: String, data_url: String) -> Result<String, String> {
    let rel = rel.trim().replace('\\', "/");
    if !rel.to_ascii_lowercase().ends_with(".png") {
        return Err("证据图只允许 .png 路径".into());
    }
    if !data_url.starts_with("data:image/png;base64,") {
        return Err("仅支持 PNG data URL".into());
    }
    let abs = proj_abs(&root, &rel)?;
    let payload = data_url
        .split_once(',')
        .map(|(_, b)| b)
        .ok_or_else(|| "data URL 格式无效".to_string())?;
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("解码 PNG 失败：{e}"))?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("证据图过大（超过 25MB）".into());
    }
    // 校验确实是可解码的图片，避免写入损坏数据。
    image::load_from_memory(&bytes).map_err(|e| format!("不是有效图片：{e}"))?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建证据图目录失败：{e}"))?;
    }
    fs::write(&abs, &bytes).map_err(|e| format!("写入证据图失败：{e}"))?;
    Ok(rel)
}

/// 在系统浏览器中打开 http(s) 链接（文献检索结果等）。
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("只允许 http(s) 链接".into());
    }
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", ""]);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = Command::new("xdg-open");
    cmd.arg(u).spawn().map_err(|e| format!("打开链接失败：{e}"))?;
    Ok(())
}

// ---------- v0.13.52：运行账本 / 技能列表命令 ----------

#[tauri::command]
fn runs_list(root: String, limit: Option<usize>) -> Vec<runs::RunRecord> {
    runs::list(&root, limit.unwrap_or(50))
}

#[tauri::command]
fn runs_get(root: String, id: String) -> Option<runs::RunRecord> {
    runs::get(&root, &id)
}

#[tauri::command]
fn skill_list(root: String) -> Vec<skills::Skill> {
    skills::list_skills(&root)
}

#[tauri::command]
fn skill_get(root: String, id: String) -> Option<skills::Skill> {
    skills::get_skill(&root, &id)
}

// ---------- v0.13.0 RAG 上下文统一组装（当前段 ±2 块 + 检索 ≤10 + 读者笔记 ≤3） ----------

#[tauri::command]
fn rag_gather(
    root: String,
    query: String,
    rel: Option<String>,
    line: Option<usize>,
) -> Result<agent::GatherResult, String> {
    agent::gather_context(&root, &query, rel.as_deref(), line)
}

// ---------- v0.13.0 Phase 1：段落操作条 → 直接追加带 EvidenceRef 的读者评注 ----------

#[derive(serde::Serialize)]
struct ParagraphNoteAdded {
    note_rel: String,
    anchor: String,
}

/// 选区「加笔记」：不弹编辑器，直接把引用块 + 评注追加到当前论文的阅读笔记。
/// 优先沿用 `note_rel`（如果传入）或最近修改的引用该论文的手写笔记；没有则新建
/// `notes/<日期>-<slug>-reading.md`。同时写 `[@slug#anchor]`（供 refs 自动镜像）
/// 和隐藏的 `<!-- rf-evidence {...} -->`（可恢复的 EvidenceRef）。
#[tauri::command]
fn paragraph_note_add(
    root: String,
    rel: String,
    anchor: String,
    quote: String,
    comment: String,
    note_rel: Option<String>,
) -> Result<ParagraphNoteAdded, String> {
    let quote = quote.trim();
    let comment = comment.trim();
    if quote.is_empty() {
        return Err("选区为空，无法添加评注".into());
    }
    if comment.is_empty() {
        return Err("读者评注不能为空".into());
    }
    let target_text = fs::read_to_string(proj_abs(&root, &rel)?).map_err(|e| format!("读取论文失败：{e}"))?;
    let anchors = target_anchor_lines(&target_text);
    let (_, line) = anchors
        .iter()
        .find(|(k, _)| k == &anchor)
        .ok_or_else(|| format!("未找到锚点 {anchor}"))?;
    let evidence = refanchor::evidence_at_line(&rel, &anchor, &target_text, *line)
        .ok_or_else(|| "该锚点位置无法生成 EvidenceRef".to_string())?;
    let slug = target_slugs(&rel)
        .into_iter()
        .next()
        .or_else(|| {
            Path::new(&rel)
                .file_stem()
                .map(|s| s.to_string_lossy().to_lowercase())
        })
        .ok_or_else(|| "无法确定论文 slug".to_string())?;
    let base = proj_abs(&root, "")?;

    // 目标笔记：显式传入 → 最近修改的、front matter refs 命中本文的 notes/*.md
    let mut note_rel = note_rel.filter(|r| is_note_md(r) && base.join(r).is_file());
    if note_rel.is_none() {
        let mut candidates: Vec<String> = note_cards(root.clone(), rel.clone())
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.entry != "fusion")
            .map(|c| c.note_rel)
            .collect();
        candidates.sort();
        candidates.dedup();
        candidates.sort_by_key(|r| {
            fs::metadata(base.join(r))
                .and_then(|m| m.modified())
                .ok()
                .map(|t| std::cmp::Reverse(t))
        });
        note_rel = candidates.into_iter().next();
    }

    let date = Local::now().format("%Y-%m-%d").to_string();
    let (used_rel, mut text) = match note_rel {
        Some(r) => {
            let t = fs::read_to_string(base.join(&r)).map_err(|e| format!("读取笔记失败：{e}"))?;
            (r, t)
        }
        None => {
            // 新建论文阅读笔记；同一天重名则加序号
            let mut r = format!("notes/{date}-{slug}-reading.md");
            let mut i = 2usize;
            while base.join(&r).exists() {
                r = format!("notes/{date}-{slug}-reading-{i}.md");
                i += 1;
            }
            let title = format!("阅读笔记 · {slug}");
            let t = format!(
                "---\ntitle: \"{title}\"\ntype: 灵感\nstatus: 草稿\nimportance: 3\ncreated: {date}\n---\n\n# {title}\n"
            );
            (r, t)
        }
    };

    let qblock = quote
        .lines()
        .map(|l| format!("> {}", l.trim_end()))
        .collect::<Vec<_>>()
        .join("\n");
    let ev_json = serde_json::to_string(&evidence).unwrap_or_else(|_| "{}".into());
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!(
        "\n{qblock}\n\n<!-- rf-evidence {ev_json} -->\n\n{comment}\n\n参见 [@{slug}#{anchor}]。\n"
    ));

    // 正文里的块引用自动镜像进 front matter refs（与普通笔记同一机制）。
    let refs = engine::parse_note_refs(&text);
    let final_text = engine::inject_fm_refs(&text, &refs).unwrap_or(text);
    let abs = proj_abs(&root, &used_rel)?;
    if let Some(p) = abs.parent() {
        fs::create_dir_all(p).map_err(|e| format!("创建笔记目录失败：{e}"))?;
    }
    fs::write(&abs, final_text).map_err(|e| format!("写入笔记失败：{e}"))?;
    Ok(ParagraphNoteAdded { note_rel: used_rel, anchor })
}

// ---------- 转换质量核查 ----------

#[derive(serde::Serialize)]
struct AuditIssue {
    rel: String,
    kind: String,
    detail: String,
}

/** 解析 "<!-- page N of M -->"，返回 (n, m) */
fn parse_page_marker(comment: &str) -> Option<(u32, u32)> {
    let inner = comment.trim();
    let mut it = inner.split_whitespace();
    if it.next()? != "page" {
        return None;
    }
    let n: u32 = it.next()?.parse().ok()?;
    if it.next()? != "of" {
        return None;
    }
    let m: u32 = it.next()?.parse().ok()?;
    Some((n, m))
}

/// 结构核查：页锚点连续性 / 图片链接存在性（LLM 语义比对留待配置 key 后）
#[tauri::command]
fn convert_audit(root: String) -> Result<Vec<AuditIssue>, String> {
    let mut md = Vec::new();
    collect_md_files(&proj_abs(&root, "")?, &mut md);
    let mut issues = Vec::new();
    for p in md {
        let Ok(text) = fs::read_to_string(&p) else { continue };
        let rel = p
            .strip_prefix(proj_abs(&root, "").unwrap_or(p.clone()))
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| p.to_string_lossy().into_owned());
        let has_marker = text.contains("<!--");

        // 页锚点序列：M 恒定、N 严格 +1
        if has_marker && text.contains("page") {
            let mut total: Option<u32> = None;
            let mut prev: u32 = 0;
            let mut idx = 0usize;
            while let Some(start) = text[idx..].find("<!--") {
                let abs = idx + start;
                if let Some(end) = text[abs..].find("-->") {
                    let comment = &text[abs + 4..abs + end];
                    idx = abs + end + 3;
                    if let Some((n, m)) = parse_page_marker(comment) {
                        match total {
                            None => total = Some(m),
                            Some(t) if t != m => issues.push(AuditIssue {
                                rel: rel.clone(),
                                kind: "页锚点".into(),
                                detail: format!("第 {n} 页标记的总页数 {m} 与首标记 {t} 不一致"),
                            }),
                            _ => {}
                        }
                        if n != prev + 1 {
                            issues.push(AuditIssue {
                                rel: rel.clone(),
                                kind: "页锚点".into(),
                                detail: format!("页码跳变：第 {prev} 页后直接出现第 {n} 页"),
                            });
                        }
                        prev = n;
                    }
                } else {
                    break;
                }
            }
        }

        // 图片相对链接存在性
        let mut k = 0usize;
        while let Some(s) = text[k..].find("](") {
            let a = k + s + 2;
            if let Some(e) = text[a..].find(')') {
                let url = text[a..a + e].trim();
                k = a + e + 1;
                if url.is_empty()
                    || url.starts_with("http://")
                    || url.starts_with("https://")
                    || url.starts_with("data:")
                    || url.starts_with('#')
                {
                    continue;
                }
                let clean = url.split('#').next().unwrap_or("").split('?').next().unwrap_or("");
                if clean.is_empty() {
                    continue;
                }
                let target = p.parent().unwrap_or(Path::new("")).join(clean);
                if !target.exists() {
                    issues.push(AuditIssue {
                        rel: rel.clone(),
                        kind: "图片缺失".into(),
                        detail: format!("链接 `{url}` 指向的文件不存在"),
                    });
                }
            } else {
                break;
            }
        }
    }
    Ok(issues)
}

// ---------- 手写图像导入与扫描增强 ----------

#[derive(serde::Serialize)]
struct ImageEnhanceResult {
    rel_orig: String,
    rel_enhanced: String,
    /// 纠偏角度（度；不足阈值未纠偏则为 0）
    angle: f32,
    width: u32,
    height: u32,
    /// 同名笔记占位（.md）的相对路径；已存在则不重复创建
    note: Option<String>,
}

/// 为手写图像生成/复用同名 Markdown 占位（手写笔记管线的笔记载体）。
/// front matter 按 DESIGN.md 数据模型：source=手写拍摄、image 指向原图、ocr 待识别。
fn ensure_note_stub(root: &str, rel_orig: &str) -> Result<Option<String>, String> {
    let stem = match Path::new(rel_orig).file_stem() {
        Some(s) => s.to_string_lossy().into_owned(),
        None => return Ok(None),
    };
    let parent = Path::new(rel_orig)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .filter(|p| !p.is_empty())
        .unwrap_or_default();
    let rel_note = if parent.is_empty() {
        format!("{stem}.md")
    } else {
        format!("{parent}/{stem}.md")
    };
    let abs = proj_abs(root, &rel_note)?;
    if abs.exists() {
        return Ok(Some(rel_note)); // 已登记过，不覆盖手写内容
    }
    let title = stem.chars().take(40).collect::<String>();
    let today = Local::now().format("%Y-%m-%d");
    // v0.11.34：标题下的「原始图像/转写方式」说明段不再生成（用户裁定）
    let body = format!(
        "---\ntitle: {title}\ntype: 灵感\nstatus: 初稿\nimportance: 3\ncreated: {today}\nsource: 手写拍摄\nimage: {rel_orig}\nocr: 待识别\n---\n\n# {title}\n\n"
    );
    if let Some(p) = abs.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    fs::write(&abs, body).map_err(|e| format!("写入笔记占位失败：{e}"))?;
    Ok(Some(rel_note))
}

// ---------- v0.8.16 / v0.12.26：notes 命名规范（yy-mm-dd-short-title） ----------

/// 项目打开时自动迁移 notes bundle：目录与主文件统一 `yy-mm-dd-短标题` stem。幂等。
#[tauri::command]
fn notes_normalize(root: String) -> Result<serde_json::Value, String> {
    let dirs = engine::notes_normalize_work(&root)?;
    Ok(serde_json::json!({ "changed": dirs.len(), "dirs": dirs }))
}

/// 单个笔记 bundle 规范化（OCR 完成 / 菜单改名后调用）；返回新的项目相对路径。
#[tauri::command]
fn note_bundle_normalize(root: String, rel: String) -> Result<engine::NoteBundleRels, String> {
    engine::note_bundle_normalize_work(&root, &rel)
}

// ---------- 手写照片批量导入：按拍摄时间戳分组 → 笔记目录 + note.pdf ----------

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct NoteGroupResult {
    /// 笔记目录（相对项目根），如 notes/20261113-0930
    dir: String,
    /// 笔记占位 md（相对项目根）
    note: String,
    /// 合成 PDF（相对项目根），OCR 的输入
    pdf: String,
    /// 页面真相源（相对项目根），按拍摄顺序
    pages: Vec<String>,
    /// 各页实际纠偏角（度；不足阈值未纠偏则为 0）
    angles: Vec<f32>,
    /// 该组第一张照片的拍摄时间（本地，YYYY-MM-DD HH:MM）
    started_at: String,
}

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct HandwritingImportResult {
    groups: Vec<NoteGroupResult>,
    /// 读取时间戳失败被跳过的文件
    skipped: Vec<String>,
}

/// 按拍摄时间戳分组：相邻间隔 ≤ gap_secs 视为同一次拍摄（时间须已升序）。
/// 返回每组的 [起, 止) 下标区间。
fn group_by_time_gap(times: &[i64], gap_secs: i64) -> Vec<(usize, usize)> {
    if times.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut start = 0usize;
    for i in 1..times.len() {
        if times[i] - times[i - 1] > gap_secs {
            out.push((start, i));
            start = i;
        }
    }
    out.push((start, times.len()));
    out
}

/// 同名笔记目录去重：notes/20261113-0930、-2、-3…
fn unique_note_dir(root: &str, base: &str) -> Result<String, String> {
    let rel = format!("notes/{base}");
    if !proj_abs(root, &rel)?.exists() {
        return Ok(rel);
    }
    for i in 2..100 {
        let rel = format!("notes/{base}-{i}");
        if !proj_abs(root, &rel)?.exists() {
            return Ok(rel);
        }
    }
    Err("笔记目录去重失败（同名过多）".into())
}

/// 系统选图（可多选）→ 按拍摄时间戳分组（相邻 ≤5 分钟算同一次拍摄）→
/// 每组一个笔记目录（DESIGN 数据模型），目录名 yy-mm-dd-HHMM。v0.11.3 精简管线（用户裁定：本地不做任何图像增强）：
///   page-NN.jpg  真相源：EXIF 转正 + 分辨率归一化（短边≥736、长边≤2400）+ 转 JPG q90（保彩色）
///   <目录>.pdf   派生物：page-*.jpg 原稿逐页直接合成（不裁切/去噪/拉伸/美白/纠偏——
///                倾斜与倒置交给识别引擎的服务端预处理：PaddleOCR useDocOrientationClassify/useDocUnwarping）
///   <目录>.md    占位（ocr: 待识别，image 指向同名 PDF）
/// 耗时操作整体挪后台线程；导入完成后由前端自动对每份 note.pdf 发起手写识别。
/// app 传 None 时静默（单元测试无 AppHandle 可用）
fn handwriting_import_work(app: Option<&tauri::AppHandle>, root: &str, files: &[PathBuf]) -> Result<HandwritingImportResult, String> {
    // 拍摄时间（mtime 秒）升序；读不到时间戳的文件跳过并记录
    let mut seen: Vec<(i64, PathBuf)> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    for f in files {
        match fs::metadata(f).and_then(|m| m.modified()) {
            Ok(t) => {
                let secs = t
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0);
                seen.push((secs, f.clone()));
            }
            Err(_) => skipped.push(f.display().to_string()),
        }
    }
    if seen.is_empty() {
        return Err("所选文件均无法读取拍摄时间".into());
    }
    seen.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let times: Vec<i64> = seen.iter().map(|x| x.0).collect();
    let mut groups = Vec::new();
    for (s, e) in group_by_time_gap(&times, 300) {
        let first = &seen[s];
        let dt = chrono::DateTime::from_timestamp(first.0, 0)
            .map(|d| d.with_timezone(&Local))
            .unwrap_or_else(Local::now);
        let dir_rel = unique_note_dir(root, &dt.format("%y-%m-%d-%H%M").to_string())?;
        let srcs: Vec<PathBuf> = seen[s..e].iter().map(|x| x.1.clone()).collect();
        let group = build_note_group(
            app,
            root,
            &dir_rel,
            &dt.format("%Y-%m-%d %H:%M").to_string(),
            "手写拍摄",
            &srcs,
        )?;
        groups.push(group);
    }

    if let Some(app) = app {
        let _ = app.emit(
            "rh-convert",
            serde_json::json!({ "rel": "handwriting-import", "msg": format!("手写照片导入完成：{} 组合成 {} 份笔记", groups.len(), groups.len()) }),
        );
    }
    Ok(HandwritingImportResult { groups, skipped })
}

/// 单组笔记构建（照片组与扫描 PDF 拆页共用，v0.11.40 抽出）：笔记目录 +
/// page-NN.jpg（EXIF 转正 + 分辨率归一化 + 转 JPG q90）+ <目录>.pdf + <目录>.md 占位。
/// srcs 须已按页序排好；dHash 相邻剔重在内（连拍重复 / 扫描空白背页）。
fn build_note_group(
    app: Option<&tauri::AppHandle>,
    root: &str,
    dir_rel: &str,
    started_at: &str,
    source: &str,
    srcs: &[PathBuf],
) -> Result<NoteGroupResult, String> {
    let dir_abs = proj_abs(root, dir_rel)?;
    fs::create_dir_all(&dir_abs).map_err(|e| format!("创建笔记目录失败：{e}"))?;

    let mut page_rels = Vec::new();
    let mut pdf_pages: Vec<notepdf::PdfPage> = Vec::new();
    let mut angles = Vec::new();
    {
        // v0.11.25：导入前相邻重复照片剔除（dHash 汉明 ≤8）——同一张纸连拍不再白跑云端识别与 AI 校对。
        // 只比时间序相邻对（与 v0.11.22 文本判重同口径）；解码失败不剔，交给转码报错不误伤。
        let mut kept: Vec<&PathBuf> = Vec::new();
        let mut dup_photos = 0usize;
        for item in srcs {
            let is_dup = kept
                .last()
                .and_then(|prev| match (imaging::dhash(prev), imaging::dhash(item)) {
                    (Some(h1), Some(h2)) => Some((h1 ^ h2).count_ones() <= 8),
                    _ => None,
                })
                .unwrap_or(false);
            if is_dup {
                dup_photos += 1;
                continue;
            }
            kept.push(item);
        }
        if dup_photos > 0 {
            if let Some(app) = app {
                let _ = app.emit(
                    "rh-convert",
                    serde_json::json!({ "rel": "handwriting-import", "msg": format!("{}：已剔除 {} 张重复照片（dHash 判重，与前一页相同）", dir_rel, dup_photos) }),
                );
            }
        }
        let total_pages = kept.len();
        for (idx, src) in kept.into_iter().enumerate() {
            if let Some(app) = app {
                let _ = app.emit(
                    "rh-convert",
                    serde_json::json!({ "rel": "handwriting-import", "msg": format!("{}：处理第 {}/{} 页（EXIF 转正 + 分辨率归一化）…", dir_rel, idx + 1, total_pages) }),
                );
            }
            // v0.11.3 精简管线：page-*.jpg 即 OCR 就绪原稿（EXIF 转正 + 归一化，不裁切不增强）
            let page_rel = format!("{dir_rel}/page-{:02}.jpg", idx + 1);
            let (pw, ph) = imaging::transcode_jpeg(src, &proj_abs(root, &page_rel)?, 90)
                .map_err(|e| format!("转码 {} 失败：{e}", src.display()))?;
            // note.pdf 用刚入库的原稿直接合成——OCR 看到的就是 PDF 里的内容
            let jpeg = fs::read(proj_abs(root, &page_rel)?)
                .map_err(|e| format!("读取入库页面失败：{e}"))?;
            pdf_pages.push(notepdf::PdfPage { width: pw, height: ph, jpeg });
            // 本地不再纠偏（交给识别引擎服务端），角度恒为 0
            angles.push(0.0);
            page_rels.push(page_rel);
        }
    }

    // v0.12.26：主文件与目录同 stem（yy-mm-dd-短标题）
    let dir_stem = Path::new(dir_rel).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let pdf_rel = format!("{dir_rel}/{dir_stem}.pdf");
    notepdf::write_jpeg_pdf(&pdf_pages, &proj_abs(root, &pdf_rel)?)
        .map_err(|e| format!("合成笔记 PDF 失败：{e}"))?;

    let note_rel = format!("{dir_rel}/{dir_stem}.md");
    let title = format!("手写笔记 {}", started_at);
    // v0.11.34：标题下的「原始图像/转写方式」说明段不再生成（用户裁定）
    let body = format!(
        "---\ntitle: {title}\ntype: 灵感\nstatus: 初稿\nimportance: 3\ncreated: {today}\nsource: {source}\nimage: {pdf_rel}\nocr: 待识别\n---\n\n# {title}\n\n",
        today = Local::now().format("%Y-%m-%d"),
    );
    fs::write(proj_abs(root, &note_rel)?, body).map_err(|e| format!("写入笔记占位失败：{e}"))?;

    Ok(NoteGroupResult {
        dir: dir_rel.to_string(),
        note: note_rel,
        pdf: pdf_rel,
        pages: page_rels,
        angles,
        started_at: started_at.to_string(),
    })
}

/// v0.11.40：对话框选文件（图像 + 手写扫描 PDF）——只选不处理，
/// 前端按类型分流：图片走 handwriting_import_files，PDF 走 pdf.js 拆页 + handwriting_import_pdf。
/// v0.11.43 挂死修复：同步命令会在主线程执行，blocking_pick_files 把主线程钉在信号量上——
/// macOS 打开面板跑在独立进程（Open and Save Panel Service），浏览「Media/照片」等位置时
/// 面板服务要与 app 主线程往返通信，主线程已堵死 → 永久死锁彩虹球（用户实测堆栈）。
/// 改为 async 命令 + spawn_blocking，主线程事件循环全程空转，与 pick_folder 同模式。
#[tauri::command]
async fn handwriting_pick_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择手写笔记照片或扫描 PDF（可多选；照片按拍摄时间自动分组，PDF 逐页拆图）")
            .add_filter("图像 / PDF", &["png", "jpg", "jpeg", "pdf"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("打开文件选择窗口失败：{e}"))?;
    let files: Vec<String> = picked
        .map(|v| v.iter().map(|p| p.to_string()).collect())
        .ok_or("未选择文件")?;
    if files.is_empty() {
        return Err("未选择文件".into());
    }
    Ok(files)
}

/// v0.11.40：前端分流后的图片导入（对话框已在前置命令完成）
#[tauri::command]
async fn handwriting_import_files(app: tauri::AppHandle, root: String, files: Vec<String>) -> Result<HandwritingImportResult, String> {
    let paths: Vec<PathBuf> = files.iter().map(PathBuf::from).collect();
    let total = paths.len();
    let _ = app.emit(
        "rh-convert",
        serde_json::json!({ "rel": "handwriting-import", "msg": format!("手写照片导入中…（{total} 张，按拍摄时间分组）") }),
    );
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || handwriting_import_work(Some(&app2), &root, &paths))
        .await
        .map_err(|e| format!("导入任务失败：{e}"))?
}

/// v0.11.40：扫描 PDF 导入——前端 pdf.js 已逐页渲染为 JPEG（base64），
/// 这里落暂存后走与照片完全相同的 build_note_group 管线（归一化/剔重/合成 note.pdf/占位）。
#[tauri::command]
async fn handwriting_import_pdf(app: tauri::AppHandle, root: String, name: String, pages: Vec<String>) -> Result<HandwritingImportResult, String> {
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        let stem_raw = Path::new(&name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let stem = engine::sanitize_name_base(
            &stem_raw
                .chars()
                .map(|c| if "/\\:*?\"<>|".contains(c) { '-' } else { c })
                .collect::<String>(),
        );
        let date = Local::now().format("%y-%m-%d").to_string();
        let base = if stem.is_empty() {
            format!("{date}-{}", Local::now().format("%H%M"))
        } else {
            format!("{date}-{stem}")
        };
        let dir_rel = unique_note_dir(&root, &base)?;
        let tmp = std::env::temp_dir().join(format!("rf-pdfscan-{}", std::process::id()));
        fs::create_dir_all(&tmp).map_err(|e| format!("创建暂存目录失败：{e}"))?;
        let mut srcs: Vec<PathBuf> = Vec::new();
        for (i, b64) in pages.iter().enumerate() {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("第 {} 页图像解码失败：{e}", i + 1))?;
            let p = tmp.join(format!("page-{:03}.jpg", i + 1));
            fs::write(&p, &bytes).map_err(|e| format!("第 {} 页写盘失败：{e}", i + 1))?;
            srcs.push(p);
        }
        if srcs.is_empty() {
            let _ = fs::remove_dir_all(&tmp);
            return Err("PDF 没有可导入的页面".into());
        }
        let _ = app2.emit(
            "rh-convert",
            serde_json::json!({ "rel": "handwriting-import", "msg": format!("{name}：{} 页已拆图，并入笔记管线…", srcs.len()) }),
        );
        let label = if stem.is_empty() {
            Local::now().format("%Y-%m-%d %H:%M").to_string()
        } else {
            stem
        };
        let r = build_note_group(Some(&app2), &root, &dir_rel, &label, "手写扫描", &srcs);
        let _ = fs::remove_dir_all(&tmp);
        let group = r?;
        Ok(HandwritingImportResult { groups: vec![group], skipped: Vec::new() })
    })
    .await
    .map_err(|e| format!("PDF 导入任务失败：{e}"))?
}

/// 系统对话框刚选中的绝对路径文件 → base64（前端 pdf.js 拆页用）
#[tauri::command]
fn read_abs_file_b64(path: String) -> Result<String, String> {
    let data = fs::read(&path).map_err(|e| format!("读取失败 {path}: {e}"))?;
    Ok(b64_encode(&data))
}

/// 对项目中已有图像重新做扫描增强（树右键「扫描增强」）。
/// v0.11.0 mode（用户决策：增强保留色彩）："color" = 彩色版（.enhanced.png，去噪/去阴影/纠偏，保色）；
/// v0.11.1 mode："ink" = 提取笔迹（.ink.png，纸底色/阴影全透明，仅保留笔写颜色，RGBA 透明底 PNG）；
/// None/"gray" = 灰度清晰版（.clean.png，原行为，OCR 前置用）。
#[tauri::command]
fn cover_save_data_url(root: String, data_url: String) -> Result<String, String> {
    imaging::cover_set_data_url(&root, &data_url)
}

/// 读取项目封面 data URL；旧版 cover.jpg 会在此迁移为 .cover.jpg。无封面返回 null。
#[tauri::command]
fn cover_data_url(root: String) -> Result<Option<String>, String> {
    let Some(path) = imaging::cover_resolve(&root)? else {
        return Ok(None);
    };
    let data = fs::read(&path).map_err(|e| format!("读取封面失败：{e}"))?;
    Ok(Some(format!("data:image/jpeg;base64,{}", b64_encode(&data))))
}

#[tauri::command]
fn cover_clear(root: String) -> Result<(), String> {
    imaging::cover_clear(&root)
}

#[tauri::command]
async fn cover_generate_ai(
    root: String,
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        imaging::cover_generate_ai(&root, &base_url, &api_key, &model, &prompt)
    })
    .await
    .map_err(|e| format!("封面生成任务异常：{e}"))?
}

#[tauri::command]
fn image_enhance(root: String, rel: String, mode: Option<String>) -> Result<ImageEnhanceResult, String> {
    let color = matches!(mode.as_deref(), Some("color"));
    let ink = matches!(mode.as_deref(), Some("ink"));
    let suffix = if color {
        ".enhanced.png"
    } else if ink {
        ".ink.png"
    } else {
        ".clean.png"
    };
    if rel.ends_with(".clean.png") || rel.ends_with(".enhanced.png") || rel.ends_with(".ink.png") {
        return Err(format!("该文件已是增强产物（{suffix}）"));
    }
    let src = proj_abs(&root, &rel)?;
    let stem = Path::new(&rel)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .ok_or("非法文件名")?;
    let parent = Path::new(&rel)
        .parent()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .filter(|p| !p.is_empty())
        .unwrap_or_default();
    let rel_enhanced = if parent.is_empty() {
        format!("{stem}{suffix}")
    } else {
        format!("{parent}/{stem}{suffix}")
    };
    let enh_abs = proj_abs(&root, &rel_enhanced)?;
    let out = if color {
        imaging::enhance_color_file(&src, &enh_abs)?
    } else if ink {
        imaging::ink_extract_file(&src, &enh_abs)?
    } else {
        imaging::enhance_file(&src, &enh_abs)?
    };
    let note = ensure_note_stub(&root, &rel)?;
    Ok(ImageEnhanceResult {
        rel_orig: rel,
        rel_enhanced,
        angle: out.angle,
        width: out.width,
        height: out.height,
        note,
    })
}

/// v0.11.11 裁切管线（OCR 之后）：逐页彩色增强（透视矫正 → 纸面裁边 → 去噪 → 背景增白 →
/// 淡字补强 → 锐化 → 纠偏），用增强页原地重组合成 note.pdf——笔记/校对/阅读看到的都是
/// 干净版；单页增强失败回退该页原稿，全部失败保留原稿版 PDF。pages 之后由调用方删除。
#[derive(serde::Serialize)]
pub struct NoteFinishResult {
    pub enhanced: usize,
    pub fallback: usize,
}

fn note_finish_pdf_work(app: Option<&tauri::AppHandle>, root: &str, pdf_rel: &str, pages: &[String]) -> Result<NoteFinishResult, String> {
    let mut pdf_pages: Vec<notepdf::PdfPage> = Vec::new();
    let mut enhanced = 0usize;
    let mut fallback = 0usize;
    for (i, rel) in pages.iter().enumerate() {
        if let Some(app) = app {
            let _ = app.emit(
                "rh-convert",
                serde_json::json!({ "rel": pdf_rel, "msg": format!("裁切增强第 {}/{} 页…", i + 1, pages.len()) }),
            );
        }
        let abs = proj_abs(root, rel)?;
        match imaging::enhance_color_image(&abs) {
            Ok((rgb, _angle)) => {
                let jpeg = imaging::encode_jpeg_rgb(&rgb, 90)?;
                pdf_pages.push(notepdf::PdfPage { width: rgb.width(), height: rgb.height(), jpeg });
                enhanced += 1;
            }
            Err(_) => {
                // 单页失败：原稿页顶上，绝不让一页丢失；尺寸读不出时用归一化档的常见默认
                let jpeg = fs::read(&abs).map_err(|e| format!("读取原稿页失败 {rel}：{e}"))?;
                let (w, h) = image::image_dimensions(&abs).unwrap_or((1500, 2000));
                pdf_pages.push(notepdf::PdfPage { width: w, height: h, jpeg });
                fallback += 1;
            }
        }
    }
    if enhanced == 0 {
        // 一页都没增强成功：保留原稿版 PDF，原样返回
        return Ok(NoteFinishResult { enhanced, fallback });
    }
    // 先写临时文件再改名：中途崩了不损坏现有 note.pdf
    let tmp_rel = format!("{pdf_rel}.finish-tmp");
    notepdf::write_jpeg_pdf(&pdf_pages, &proj_abs(root, &tmp_rel)?)?;
    fs::rename(proj_abs(root, &tmp_rel)?, proj_abs(root, pdf_rel)?)
        .map_err(|e| format!("替换 note.pdf 失败：{e}"))?;
    Ok(NoteFinishResult { enhanced, fallback })
}

/// v0.11.29：扫描版页图（用户流程第 2 步）——按 OCR JSON 块框并集裁边（不扩边）+ 背景增白
/// + 锐化，逐页写入 <笔记目录>/.scan-pages/page-XX.jpg。隐藏目录名不随笔记文件改名变化，
/// 校对完成后由 note_scan_finish 合成 .scan.pdf 并删目录。
/// json_idx[i] = pages[i] 在 OCR JSON 里的页序（重复页剔除后索引错位，由前端传映射）；
/// 无 JSON（json_rel=None）→ 整页增白锐化不裁边；angle≠0 → 不套用坐标、整页增强。
#[derive(serde::Serialize)]
pub struct ScanPageInfo {
    pub rel: String,
    pub w: u32,
    pub h: u32,
    pub cropped: bool,
}

fn note_scan_build_work(
    app: Option<&tauri::AppHandle>,
    root: &str,
    pages: &[String],
    json_rel: Option<&str>,
    json_idx: &[usize],
    pre_oriented: bool,
) -> Result<Vec<ScanPageInfo>, String> {
    let json_text = match json_rel {
        Some(jr) => Some(
            fs::read_to_string(proj_abs(root, jr)?).map_err(|e| format!("读取 OCR JSON 失败：{e}"))?,
        ),
        None => None,
    };
    let dir = pages
        .first()
        .and_then(|p| p.rfind('/').map(|i| p[..i + 1].to_string()))
        .unwrap_or_default();
    let out_abs = proj_abs(root, &format!("{dir}.scan-pages"))?;
    fs::create_dir_all(&out_abs).map_err(|e| format!("创建 .scan-pages 失败：{e}"))?;
    let mut out: Vec<ScanPageInfo> = Vec::new();
    for (i, rel) in pages.iter().enumerate() {
        if let Some(app) = app {
            let _ = app.emit(
                "rh-convert",
                serde_json::json!({ "rel": rel, "msg": format!("生成扫描版页图（{}/{}）…", i + 1, pages.len()) }),
            );
        }
        let abs = proj_abs(root, rel)?;
        let img = imaging::open_with_orientation(&abs)?;
        let sp = imaging::build_scan_page(
            &img,
            json_text.as_deref(),
            json_idx.get(i).copied().unwrap_or(usize::MAX),
            pre_oriented,
        )?;
        let name = format!("page-{:02}.jpg", i + 1);
        fs::write(out_abs.join(&name), &sp.jpeg).map_err(|e| format!("写入扫描页失败：{e}"))?;
        out.push(ScanPageInfo { rel: format!("{dir}.scan-pages/{name}"), w: sp.w, h: sp.h, cropped: sp.cropped });
    }
    Ok(out)
}

/// v0.11.29：校对完成后收尾（用户流程第 4 步）——.<scan-pages> 按页序合成 <stem>.scan.pdf
/// （复用 write_jpeg_pdf），随后删除 .scan-pages。目录不存在（无扫描页/已收尾）→ Ok(None)，幂等。
fn note_scan_finish_work(root: &str, pdf_rel: &str) -> Result<Option<String>, String> {
    let abs = proj_abs(root, pdf_rel)?;
    let Some(dir_abs) = abs.parent() else { return Ok(None) };
    let sp_dir = dir_abs.join(".scan-pages");
    if !sp_dir.is_dir() {
        return Ok(None);
    }
    let mut files: Vec<PathBuf> = match fs::read_dir(&sp_dir) {
        Ok(rd) => rd.filter_map(|e| e.ok().map(|x| x.path())).collect(),
        Err(_) => Vec::new(),
    };
    if files.is_empty() {
        let _ = fs::remove_dir_all(&sp_dir);
        return Ok(None);
    }
    files.sort();
    let mut pdf_pages: Vec<notepdf::PdfPage> = Vec::new();
    for f in &files {
        let jpeg = fs::read(f).map_err(|e| format!("读取扫描页失败：{e}"))?;
        let (w, h) = image::image_dimensions(f).map_err(|e| format!("读取扫描页尺寸失败：{e}"))?;
        pdf_pages.push(notepdf::PdfPage { width: w, height: h, jpeg });
    }
    let dir_rel = pdf_rel.rfind('/').map(|i| pdf_rel[..i + 1].to_string()).unwrap_or_default();
    let stem = pdf_rel
        .rsplit('/')
        .next()
        .unwrap_or(pdf_rel)
        .strip_suffix(".pdf")
        .unwrap_or(pdf_rel);
    let scan_rel = format!("{dir_rel}{stem}.scan.pdf");
    let tmp_rel = format!("{scan_rel}.tmp");
    notepdf::write_jpeg_pdf(&pdf_pages, &proj_abs(root, &tmp_rel)?)?;
    fs::rename(proj_abs(root, &tmp_rel)?, proj_abs(root, &scan_rel)?)
        .map_err(|e| format!("写入扫描加工版失败：{e}"))?;
    let _ = fs::remove_dir_all(&sp_dir);
    // v0.11.35：原稿 note.pdf 用完即删（用户裁定——扫描加工版 .scan.pdf 保留即可，原照片
    // 早在扫描页建成后已删）。note.md front matter 的 image 先改指扫描版（防悬空引用），
    // 再删 PDF；只删 .pdf（单图流程的 imageRel 是用户库原图，绝不动——v0.11.29 裁定）。
    if pdf_rel.to_ascii_lowercase().ends_with(".pdf") {
        let md_rel = format!("{dir_rel}{stem}.md");
        if let Ok(md_abs) = proj_abs(root, &md_rel) {
            if let Ok(text) = fs::read_to_string(&md_abs) {
                let old_line = format!("image: {pdf_rel}");
                if text.contains(&old_line) {
                    let _ = fs::write(&md_abs, text.replacen(&old_line, &format!("image: {scan_rel}"), 1));
                }
            }
        }
        if let Ok(abs_pdf) = proj_abs(root, pdf_rel) {
            let _ = fs::remove_file(&abs_pdf);
        }
    }
    Ok(Some(scan_rel))
}

#[tauri::command]
async fn note_scan_build(
    app: tauri::AppHandle,
    root: String,
    pages: Vec<String>,
    json_rel: Option<String>,
    json_idx: Vec<usize>,
    pre_oriented: bool,
) -> Result<Vec<ScanPageInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        note_scan_build_work(Some(&app), &root, &pages, json_rel.as_deref(), &json_idx, pre_oriented)
    })
    .await
    .map_err(|e| format!("扫描页构建任务异常：{e}"))?
}

/// v0.11.30：OCR JSON 回来后的「转正回写」——服务端按内容检测方向（doc_preprocessor_res.
/// angle），导入时烘 EXIF 只能救带方向标签的照片；微信保存/导出的 iPhone 照片常被剥掉
/// EXIF，像素横躺，服务端却认得（用户 2026-11-23 实测：4 页全部 angle=90）。
/// 这里把 angle≠0 的 page-*.jpg 按角逆时针转正回写（临时文件+改名），并重建 note.pdf，
/// 让原稿版 PDF 与扫描版页图都是正立姿态。page 文件是导入转码产物（非用户库原图），
/// 原地改写安全。返回实际转正的页数（全 0 则无写入，PDF 不动）。
fn note_apply_orientation_work(
    app: Option<&tauri::AppHandle>,
    root: &str,
    pdf_rel: &str,
    pages: &[String],
    json_rel: &str,
    json_idx: &[usize],
) -> Result<u32, String> {
    let json_text = fs::read_to_string(proj_abs(root, json_rel)?).map_err(|e| format!("读取 OCR JSON 失败：{e}"))?;
    let mut rotated = 0u32;
    for (i, rel) in pages.iter().enumerate() {
        let angle = imaging::paddle_page_boxes(&json_text, json_idx.get(i).copied().unwrap_or(usize::MAX))
            .map(|p| p.angle)
            .unwrap_or(0);
        if angle == 0 {
            continue;
        }
        if let Some(app) = app {
            let _ = app.emit(
                "rh-convert",
                serde_json::json!({ "rel": rel, "msg": format!("按识别结果转正第 {} 页（逆时针 {angle}°）…", i + 1) }),
            );
        }
        let abs = proj_abs(root, rel)?;
        let img = imaging::open_with_orientation(&abs)?;
        let out = imaging::rotate_ccw(&img, angle);
        let rgb = out.to_rgb8();
        let tmp = abs.with_extension("orient-tmp.jpg");
        fs::write(&tmp, imaging::encode_jpeg_rgb(&rgb, 90)?).map_err(|e| format!("写入转正页失败：{e}"))?;
        fs::rename(&tmp, &abs).map_err(|e| format!("替换转正页失败：{e}"))?;
        rotated += 1;
    }
    if rotated > 0 {
        // 页图尺寸可能已交换（90/270°），note.pdf 必须用新字节/新尺寸重建
        note_rebuild_pdf_work(app, root, pdf_rel, pages)?;
    }
    Ok(rotated)
}

#[tauri::command]
async fn note_apply_orientation(
    app: tauri::AppHandle,
    root: String,
    pdf_rel: String,
    pages: Vec<String>,
    json_rel: String,
    json_idx: Vec<usize>,
) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        note_apply_orientation_work(Some(&app), &root, &pdf_rel, &pages, &json_rel, &json_idx)
    })
    .await
    .map_err(|e| format!("转正回写任务异常：{e}"))?
}

#[tauri::command]
async fn note_scan_finish(root: String, pdf_rel: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || note_scan_finish_work(&root, &pdf_rel))
        .await
        .map_err(|e| format!("扫描版收尾任务异常：{e}"))?
}

/// v0.11.65：手写笔记结构化完成后，目录按「YY-MM-DD-短标题」改名。
/// 短标题由 LLM 从正文概括（未配置/失败回退正文首个 # 标题）；改名后 note.md 的
/// image: 根相对路径自动回写。返回新 md 相对路径；无需改名（已是目标形态/无标题）返回 Ok(None)。
#[tauri::command]
async fn note_dated_rename(
    root: String,
    md_rel: String,
    base_url: String,
    api_key: String,
    model: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let title = if base_url.trim().is_empty() || api_key.trim().is_empty() || model.trim().is_empty() {
            None
        } else {
            engine::note_short_title_work(&root, &md_rel, &base_url, &api_key, &model)?
        };
        engine::note_dir_dated_rename_work(&root, &md_rel, title.as_deref())
    })
    .await
    .map_err(|e| format!("笔记改名任务异常：{e}"))?
}

/// v0.11.22：按现有 page 照片原地重组合成 note.pdf（无增强、无裁切，与导入时同口径）。
/// 供「相邻重复页剔除」后刷新 PDF 用——删了重复照片后 PDF 页数必须与合并稿页注释一致。
fn note_rebuild_pdf_work(app: Option<&tauri::AppHandle>, root: &str, pdf_rel: &str, pages: &[String]) -> Result<(), String> {
    let mut pdf_pages: Vec<notepdf::PdfPage> = Vec::new();
    for (i, rel) in pages.iter().enumerate() {
        if let Some(app) = app {
            let _ = app.emit(
                "rh-convert",
                serde_json::json!({ "rel": pdf_rel, "msg": format!("剔除重复页后重建 note.pdf（{}/{}）…", i + 1, pages.len()) }),
            );
        }
        let abs = proj_abs(root, rel)?;
        let jpeg = fs::read(&abs).map_err(|e| format!("读取页面失败 {rel}：{e}"))?;
        let (w, h) = image::image_dimensions(&abs).map_err(|e| format!("读取页面尺寸失败 {rel}：{e}"))?;
        pdf_pages.push(notepdf::PdfPage { width: w, height: h, jpeg });
    }
    // 先写临时文件再改名：中途崩了不损坏现有 note.pdf
    let tmp_rel = format!("{pdf_rel}.rebuild-tmp");
    notepdf::write_jpeg_pdf(&pdf_pages, &proj_abs(root, &tmp_rel)?)?;
    fs::rename(proj_abs(root, &tmp_rel)?, proj_abs(root, pdf_rel)?)
        .map_err(|e| format!("替换 note.pdf 失败：{e}"))?;
    Ok(())
}

#[tauri::command]
async fn note_rebuild_pdf(app: tauri::AppHandle, root: String, pdf_rel: String, pages: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || note_rebuild_pdf_work(Some(&app), &root, &pdf_rel, &pages))
        .await
        .map_err(|e| format!("重建 PDF 任务异常：{e}"))?
}

#[tauri::command]
async fn note_finish_pdf(app: tauri::AppHandle, root: String, pdf_rel: String, pages: Vec<String>) -> Result<NoteFinishResult, String> {
    tauri::async_runtime::spawn_blocking(move || note_finish_pdf_work(Some(&app), &root, &pdf_rel, &pages))
        .await
        .map_err(|e| format!("裁切增强任务异常：{e}"))?
}

/// v0.11.11 单张照片识别后的原位裁切增强：增强结果直接写回原文件（JPEG 按 q90，PNG 无损）。
/// 失败返回 enhanced=false，原图不动（调用方照常继续）。
#[tauri::command]
async fn image_finish(root: String, rel: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let abs = proj_abs(&root, &rel)?;
        if !abs.is_file() {
            return Err(format!("找不到图像：{rel}"));
        }
        let (rgb, _angle) = imaging::enhance_color_image(&abs)?;
        if rel.to_lowercase().ends_with(".png") {
            rgb.save(&abs).map_err(|e| format!("写回增强图像失败：{e}"))?;
        } else {
            let bytes = imaging::encode_jpeg_rgb(&rgb, 90)?;
            fs::write(&abs, bytes).map_err(|e| format!("写回增强图像失败：{e}"))?;
        }
        Ok(true)
    })
    .await
    .map_err(|e| format!("裁切增强任务异常：{e}"))?
}

/// PDF → data URL（应用内 pdf.js 浏览用）
#[tauri::command]
fn pdf_data_url(root: String, rel: String) -> Result<String, String> {
    let path = proj_abs(&root, &rel)?;
    let data = fs::read(&path).map_err(|e| format!("读取失败 {rel}: {e}"))?;
    Ok(format!("data:application/pdf;base64,{}", b64_encode(&data)))
}

// ---------- 目录选择 ----------

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle, dir: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_title("选择目录");
    if let Some(dir) = dir.filter(|value| !value.trim().is_empty()) {
        let path = PathBuf::from(dir);
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        }
    }
    let picked = dialog.blocking_pick_folder();
    Ok(picked.map(|p| p.to_string()))
}

// ---------- 子目录导入 / Bundle 导出（v0.11.94） ----------

/// v0.11.94：通用文件多选（子目录导入用；kind = pdf | image | pdf+image）
#[tauri::command]
async fn pick_files(app: tauri::AppHandle, kind: String) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app
            .dialog()
            .file()
            .set_title("选择要导入的文件（可多选；导入后自动渲染为 Markdown）");
        dialog = match kind.as_str() {
            "pdf" => dialog.add_filter("PDF 文献", &["pdf"]),
            "image" => dialog.add_filter("图像 / 手写稿", &["png", "jpg", "jpeg", "webp"]),
            _ => dialog.add_filter("PDF / 图像", &["pdf", "png", "jpg", "jpeg", "webp"]),
        };
        dialog.blocking_pick_files()
    })
    .await
    .map_err(|e| format!("打开文件选择窗口失败：{e}"))?;
    let files: Vec<String> = picked
        .map(|v| v.iter().map(|p| p.to_string()).collect())
        .ok_or("未选择文件")?;
    if files.is_empty() {
        return Err("未选择文件".into());
    }
    Ok(files)
}

/// v0.11.94：把外部文件拷贝进项目子目录（重名自动加 -2/-3 后缀），返回项目相对路径
#[tauri::command]
async fn proj_import_files(root: String, rel_dir: String, files: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dest_dir = proj_abs(&root, &rel_dir)?;
        if !dest_dir.is_dir() {
            return Err(format!("目标目录不存在: {rel_dir}"));
        }
        let mut imported = Vec::new();
        for src in &files {
            let src_path = PathBuf::from(src);
            if !src_path.is_file() {
                return Err(format!("源文件不存在: {src}"));
            }
            let name = src_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .ok_or_else(|| format!("路径异常: {src}"))?;
            // 重名避让：name.ext → name-2.ext → name-3.ext …
            let mut target = dest_dir.join(&name);
            if target.exists() {
                let stem = src_path
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| name.clone());
                let ext = src_path.extension().map(|e| e.to_string_lossy().into_owned());
                for i in 2.. {
                    let cand = match &ext {
                        Some(e) if !e.is_empty() => dest_dir.join(format!("{stem}-{i}.{e}")),
                        _ => dest_dir.join(format!("{stem}-{i}")),
                    };
                    if !cand.exists() {
                        target = cand;
                        break;
                    }
                }
            }
            fs::copy(&src_path, &target).map_err(|e| format!("拷贝失败 {src}: {e}"))?;
            let rel = if rel_dir.is_empty() {
                target
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            } else {
                format!("{rel_dir}/{}", target.file_name().map(|n| n.to_string_lossy()).unwrap_or_default())
            };
            imported.push(rel);
        }
        Ok(imported)
    })
    .await
    .map_err(|e| format!("导入任务失败：{e}"))?
}

/// v0.11.94：Bundle 导出——把条目目录内的选定形态拷贝到目标文件夹
/// format = md | pdf | images | bib | all
#[tauri::command]
async fn bundle_export(root: String, rel: String, format: String, dest: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src_dir = proj_abs(&root, &rel)?;
        if !src_dir.is_dir() {
            return Err(format!("条目不存在: {rel}"));
        }
        let dir_name = src_dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or("路径异常")?;
        let out_dir = PathBuf::from(&dest).join(&dir_name);
        fs::create_dir_all(&out_dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

        let want_md = matches!(format.as_str(), "md" | "all");
        let want_pdf = matches!(format.as_str(), "pdf" | "all");
        let want_images = matches!(format.as_str(), "images" | "all");
        let want_bib = matches!(format.as_str(), "bib" | "all");

        let mut copied = 0usize;
        for entry in fs::read_dir(&src_dir).map_err(|e| e.to_string())? {
            let path = entry.map_err(|e| e.to_string())?.path();
            if !path.is_file() {
                continue;
            }
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            // 隐藏文件与中间产物（. 开头 / 原始 JSON / raw.md）不导出
            if name.starts_with('.') || name.ends_with(".raw.md") {
                continue;
            }
            let lower = name.to_lowercase();
            let take = (want_md && lower.ends_with(".md"))
                || (want_pdf && lower.ends_with(".pdf"))
                || (want_bib && lower.ends_with(".bib"))
                || (want_images && image_ext(&path) && !lower.ends_with(".enhanced.png") && !lower.ends_with(".ink.png") && !lower.ends_with(".clean.png"));
            if take {
                fs::copy(&path, out_dir.join(&name)).map_err(|e| format!("导出失败 {name}: {e}"))?;
                copied += 1;
            }
        }
        Ok(format!("已导出 {copied} 个文件到 {}/{}", dest.trim_end_matches('/'), dir_name))
    })
    .await
    .map_err(|e| format!("导出任务失败：{e}"))?
}

/// v0.12.0：统一 Bundle 导出——按 facet / auxiliary 精确导出若干文件。
/// base_rel 是被导条目所在目录的项目相对路径；files 是相对 base_rel 的文件路径。
/// 输出到 dest/<out_name>/，保持 files 内部的相对层级；显式选择的文件不受隐藏/中间产物过滤影响。
#[tauri::command]
async fn bundle_export_selection(
    root: String,
    base_rel: String,
    files: Vec<String>,
    dest: String,
    out_name: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if files.is_empty() {
            return Err("没有可导出的文件".to_string());
        }
        let src_dir = proj_abs(&root, &base_rel)?;
        if !src_dir.is_dir() {
            return Err(format!("目录不存在: {base_rel}"));
        }
        let out_name = out_name.trim().replace(['/', '\\'], "-");
        if out_name.is_empty() {
            return Err("导出名称不能为空".to_string());
        }
        let out_dir = PathBuf::from(&dest).join(&out_name);
        fs::create_dir_all(&out_dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

        let canon_base = src_dir.canonicalize().map_err(|e| e.to_string())?;
        let mut copied = 0usize;
        for rel_file in &files {
            let rel_path = Path::new(rel_file);
            if rel_path.is_absolute() || rel_file.split('/').any(|p| p == "..") {
                return Err(format!("非法导出路径: {rel_file}"));
            }
            let src = src_dir.join(rel_path);
            let canon_src = src.canonicalize().map_err(|e| format!("待导出文件不可读 {rel_file}: {e}"))?;
            if !canon_src.starts_with(&canon_base) || !canon_src.is_file() {
                return Err(format!("待导出路径越界或不是文件: {rel_file}"));
            }
            let out = out_dir.join(rel_path);
            if let Some(parent) = out.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建导出子目录失败: {e}"))?;
            }
            fs::copy(&canon_src, &out).map_err(|e| format!("导出失败 {rel_file}: {e}"))?;
            copied += 1;
        }
        Ok(format!("已导出 {copied} 个文件到 {}/{}", dest.trim_end_matches('/'), out_name))
    })
    .await
    .map_err(|e| format!("导出任务失败：{e}"))?
}

// ---------- macOS 菜单 ----------

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_menu(app: &tauri::AppHandle) -> Result<tauri::menu::Menu<tauri::Wry>, String> {
    use tauri::menu::*;
    let rh = SubmenuBuilder::new(app, "ResearchFusion")
        .item(
            &MenuItemBuilder::with_id("settings", "设置…")
                .accelerator("CmdOrCtrl+,")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .item(
            &MenuItemBuilder::with_id("autolink", "自动链接笔记")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .item(
            &MenuItemBuilder::with_id("clean-cas", "清理 CAS 产物")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .item(
            &MenuItemBuilder::with_id("normalize-bundles", "规范化为 name.md 目录")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .separator()
        .item(&PredefinedMenuItem::about(app, Some("ResearchFusion"), None).map_err(|e| e.to_string())?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("退出 FusionNotes")).map_err(|e| e.to_string())?)
        .build()
        .map_err(|e| e.to_string())?;

    let file = SubmenuBuilder::new(app, "文件")
        .item(
            &MenuItemBuilder::with_id("new", "新建项目")
                .accelerator("CmdOrCtrl+N")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .item(
            &MenuItemBuilder::with_id("open", "打开项目…")
                .accelerator("CmdOrCtrl+O")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("snapshot", "手动打点")
                .accelerator("CmdOrCtrl+Shift+S")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .build()
        .map_err(|e| e.to_string())?;

    let edit = SubmenuBuilder::new(app, "编辑")
        .copy()
        .cut()
        .paste()
        .select_all()
        .undo()
        .redo()
        .build()
        .map_err(|e| e.to_string())?;

    let window = SubmenuBuilder::new(app, "窗口")
        .minimize()
        .fullscreen()
        .separator()
        // ⌘W 关闭当前标签页（前端处理，见 rh-menu "close-tab"）；⌘⇧W 才是关窗口
        .item(
            &MenuItemBuilder::with_id("close-tab", "关闭标签页")
                .accelerator("CmdOrCtrl+W")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .item(
            &MenuItemBuilder::with_id("close-window", "关闭窗口")
                .accelerator("CmdOrCtrl+Shift+W")
                .build(app)
                .map_err(|e| e.to_string())?,
        )
        .build()
        .map_err(|e| e.to_string())?;

    MenuBuilder::new(app)
        .items(&[&rh, &file, &edit, &window])
        .build()
        .map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let _ = &app; // 非 macOS 平台 setup 体为空，避免 unused 告警
            #[cfg(target_os = "macos")]
            {
                use tauri::Emitter;
                let menu = build_menu(&app.handle()).expect("构建菜单失败");
                app.set_menu(menu).expect("设置菜单失败");
                app.on_menu_event(|app, event| {
                    let _ = app.emit("rh-menu", event.id().0.clone());
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            kernel::kernel_exec,
            kernel::kernel_kill,
            kernel::kernel_detect,
            kernel::cas_block_chat,
            proj_create,
            proj_exists,
            proj_list,
            note_compare_assets,
            proj_read,
            proj_write,
            refs_sync,
            ref_candidates,
            notes_normalize,
            note_bundle_normalize,
            literature_import_files,
            literature_wrap_loose,
            ref_anchors,
            note_cards,
            proj_mkdir,
            proj_remove,
            proj_move,
            proj_trash,
            proj_delete,
            proj_rename,
            proj_duplicate,
            reveal_in_finder,
            git_init,
            git_status,
            git_snapshot,
            ensure_gitignore_cas,
            clean_cas_artifacts,
            normalize_bundle_dirs,
            zotero_list,
            zotero_lookup,
            zotero_import,
            zotero_pull_annotations,
            engine::pdf_engine_status,
            engine::pdf_engine_install,
            engine::pdf_convert,
            engine::image_ocr,
            engine::paddle_ocr,
            engine::paddle_ocr_doc,
            engine::paddle_ocr_cancel,
            engine::llm_proofread,
            engine::note_structure,
            engine::normalize_library_names,
            engine::pdf_audit,
            engine::pdf_preflight,
            engine::pdf_health,
            engine::pdf_refine,
            envseg::env_refine,
            zotweb::zotero_web_list,
            zotweb::zotero_web_lookup,
            zotweb::zotero_web_import,
            davsync::dav_sync,
            davsync::dav_sync_check,
            davsync::dav_sync_apply,
            davsync::dav_sync_direction_preview,
            davsync::dav_sync_direction,
            davsync::dav_remote_projects,
            davsync::dav_import_remote_project,
            davsync::dav_settings_upload,
            davsync::dav_settings_download,
            davsync::dav_test,
            engine::pdf_audit_fix,
            engine::pdf_ref_reconcile,
            engine::rebuild_page_marks,
            blocks_label_backfill,
            engine::pdf_check_pagination,
            engine::debug_log_append,
            search::index_rebuild,
            search::index_search,
            search::git_log,
            search::git_log_file,
            ocr_audit,
            ocr_health,
            ocr_apply_chrome_fix,
            search::git_show_names,
            search::git_show_file,
            search::git_restore_file,
            bibtex_consolidate,
            refs_pull,
            note_refs_pull,
            convert_audit,
            ref_backlinks,
            ref_fusion,
            notes_autolink,
            job_list,
            job_cancel,
            jobs_clear,
            research_dir_migrate,
            proposal_list,
            proposal_decide,
            proposal_create,
            note_templates,
            note_template_skeleton,
            proof_audit,
            note_draft,
            research_review,
            citation_verify,
            lit_search,
            lit_search_smart,
            write_png_data_url,
            open_external_url,
            runs_list,
            runs_get,
            skill_list,
            skill_get,
            rag_gather,
            paragraph_note_add,
            handwriting_pick_files,
            handwriting_import_files,
            handwriting_import_pdf,
            read_abs_file_b64,
            image_enhance,
            cover_save_data_url,
            cover_data_url,
            cover_clear,
            cover_generate_ai,
            note_finish_pdf,
            note_scan_build,
            note_scan_finish,
            note_apply_orientation,
            note_rebuild_pdf,
            image_finish,
            image_data_url,
            pdf_thumb_data_url,
            media_data_url,
            pdf_data_url,
            agent::agent_chat,
            agent::chat_export_markdown,
            agent::chat_append_doc_note,
            speech::speech_start,
            speech::speech_stop,
            speech::speech_cancel,
            speech::speech_poll,
            note_dated_rename,
            pick_files,
            proj_import_files,
            bundle_export,
            bundle_export_selection,
        ])
        .build(tauri::generate_context!())
        .expect("error while building FusionNotes")
        .run(|_app_handle, event| {
            // 退出时停掉应用拉起的本地解析 server（mineru server start 等常驻进程）
            if let tauri::RunEvent::Exit = event {
                engine::stop_local_servers();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{author_slug_part, b64_encode, bib_entry_key, ensure_note_stub, group_by_time_gap, handwriting_import_work, media_data_url, note_apply_orientation_work, note_finish_pdf_work, note_scan_build_work, note_scan_finish_work, parse_page_marker, proj_delete, scan_at_slugs, scan_ref_tokens};
    use crate::imaging;
    use crate::literature_import_work;
    use crate::literature_wrap_loose_work;
    use std::path::Path;

    #[test]
    fn media_data_url_serves_stl_for_the_3d_viewer() {
        let root = std::env::temp_dir().join(format!("rf-media-stl-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("model.stl"), b"solid demo\nendsolid demo\n").unwrap();
        let uri = media_data_url(root.to_string_lossy().to_string(), "model.stl".to_string()).unwrap();
        assert!(uri.starts_with("data:model/stl;base64,"), "实际：{uri}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn group_by_time_gap_rules() {
        // 间隔正好等于阈值仍算同组；超过才拆开
        assert!(group_by_time_gap(&[], 300).is_empty());
        assert_eq!(group_by_time_gap(&[1000], 300), vec![(0, 1)]);
        assert_eq!(group_by_time_gap(&[1000, 1299, 1300, 2000], 300), vec![(0, 3), (3, 4)]);
        assert_eq!(group_by_time_gap(&[1000, 2000, 3000], 300), vec![(0, 1), (1, 2), (2, 3)]);
    }

    /// v0.11.11 裁切管线：混合成功/失败页 → PDF 被增强版重写（%PDF 头、计数正确）；
    /// 全部失败 → 原稿版 PDF 一字不动
    #[test]
    fn note_finish_pdf_replaces_and_falls_back() {
        let root = std::env::temp_dir().join(format!("fn-note-finish-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        // 页 1：可解码的「纸面」JPEG（增强管线应成功）
        let rgb = image::RgbImage::from_pixel(800, 1000, image::Rgb([245u8, 245u8, 240u8]));
        let jpeg = imaging::encode_jpeg_rgb(&rgb, 90).unwrap();
        std::fs::write(root.join("page-01.jpg"), &jpeg).unwrap();
        // 页 2：损坏文件（增强失败 → 回退原稿字节）
        std::fs::write(root.join("page-02.jpg"), b"not a real jpeg").unwrap();
        std::fs::write(root.join("note.pdf"), b"%PDF-fake-original").unwrap();

        let pages = vec!["page-01.jpg".to_string(), "page-02.jpg".to_string()];
        let r = note_finish_pdf_work(None, root.to_str().unwrap(), "note.pdf", &pages).unwrap();
        assert_eq!(r.enhanced, 1, "正常页应增强成功");
        assert_eq!(r.fallback, 1, "损坏页应回退原稿");
        let data = std::fs::read(root.join("note.pdf")).unwrap();
        assert!(data.starts_with(b"%PDF"), "增强版应重写 PDF");
        assert!(!data.ends_with(b"original"), "不应保留原稿内容");

        // 全部失败：PDF 原样保留
        std::fs::write(root.join("page-01.jpg"), b"also broken").unwrap();
        let r2 = note_finish_pdf_work(None, root.to_str().unwrap(), "note.pdf", &pages).unwrap();
        assert_eq!(r2.enhanced, 0);
        assert_eq!(r2.fallback, 2);
        let data2 = std::fs::read(root.join("note.pdf")).unwrap();
        assert!(data2.starts_with(b"%PDF") && !data2.ends_with(b"original"), "全失败时保留上一版 PDF");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// v0.11.29 扫描页构建 + 收尾：两页（第一页框可裁、第二页 angle=90 整页增强）→
    /// .scan-pages 落两页 → finish 合成 note.scan.pdf 并删目录 → 原稿照片与 note.pdf 不动
    #[test]
    fn note_scan_build_and_finish_roundtrip() {
        let root = std::env::temp_dir().join(format!("fn-scan-bf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for p in ["page-01.jpg", "page-02.jpg"] {
            let rgb = image::RgbImage::from_pixel(450, 600, image::Rgb([200u8, 190, 170]));
            std::fs::write(root.join(p), imaging::encode_jpeg_rgb(&rgb, 90).unwrap()).unwrap();
        }
        std::fs::write(root.join("note.pdf"), b"%PDF-fake-original").unwrap();
        std::fs::write(
            root.join("note.md"),
            "---\ntitle: 手写笔记\nimage: note.pdf\nocr: 待识别\n---\n\n# 手写笔记\n",
        )
        .unwrap();
        let jsonl = concat!(
            r#"{"result":{"layoutParsingResults":["#,
            r#"{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[{"block_bbox":[200,760,1300,1020]}]}},"#,
            r#"{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":90},"parsing_res_list":[{"block_bbox":[100,100,1400,1900]}]}}"#,
            r#"]}}"#,
            "\n"
        );
        std::fs::write(root.join(".note.ocr.json"), jsonl).unwrap();

        let pages = vec!["page-01.jpg".to_string(), "page-02.jpg".to_string()];
        // v0.11.30：pre_oriented=false（未回写转正）时 angle≠0 页在构建内转正后裁切
        let built = note_scan_build_work(None, root.to_str().unwrap(), &pages, Some(".note.ocr.json"), &[0, 1], false).unwrap();
        assert_eq!(built.len(), 2);
        assert!(built[0].cropped, "第一页 angle=0 且框有效 → 裁切");
        assert!(built[1].cropped, "第二页 angle=90 → 构建内转正后裁切");
        // 450×600 转正后 600×450；框 (100,100)-(1400,1900)@1500×2000 ×(0.4,0.225) → (40,23)-(560,428) → 520×405
        assert_eq!((built[0].w, built[0].h), (330, 78), "裁切尺寸=框尺寸");
        assert_eq!((built[1].w, built[1].h), (520, 405), "转正后裁切尺寸=框尺寸");
        // pre_oriented=true（note_apply_orientation 已回写）：不得二次旋转
        let built2 = note_scan_build_work(None, root.to_str().unwrap(), &pages, Some(".note.ocr.json"), &[0, 1], true).unwrap();
        assert!(built2[1].cropped);
        assert_eq!((built2[1].w, built2[1].h), (390, 540), "预先转正后按原图直接裁：{}x{}", built2[1].w, built2[1].h);
        assert!(root.join(".scan-pages/page-01.jpg").exists());
        assert!(root.join(".scan-pages/page-02.jpg").exists());
        assert!(root.join("page-01.jpg").exists(), "构建阶段不删原照片（由前端随后删）");
        // 收尾：合成 scan.pdf + 删目录；v0.11.35 起原稿 note.pdf 用完即删、fm image 改指扫描版
        let scan = note_scan_finish_work(root.to_str().unwrap(), "note.pdf").unwrap();
        assert_eq!(scan.as_deref(), Some("note.scan.pdf"));
        assert!(root.join("note.scan.pdf").exists());
        assert!(!root.join(".scan-pages").exists(), "收尾后 .scan-pages 应删除");
        assert!(!root.join("note.pdf").exists(), "原稿 note.pdf 应用完即删");
        let md = std::fs::read_to_string(root.join("note.md")).unwrap();
        assert!(md.contains("image: note.scan.pdf"), "fm image 应改指扫描版：{md}");
        assert!(!md.contains("image: note.pdf\n"), "fm 不得再引用已删原稿：{md}");
        let scan_bytes = std::fs::read(root.join("note.scan.pdf")).unwrap();
        assert!(scan_bytes.starts_with(b"%PDF") && scan_bytes.len() > 1000);
        // 幂等：再来一次 → None
        assert!(note_scan_finish_work(root.to_str().unwrap(), "note.pdf").unwrap().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// v0.11.30：OCR JSON 报 angle=90 的页原地逆时针转正（尺寸交换），note.pdf 用新尺寸重建；
    /// 设计为每个 OCR 结果只调一次（重复 OCR 会重新提交已转正的页，服务端将回报 angle=0）。
    #[test]
    fn note_apply_orientation_rotates_pages_and_rebuilds_pdf() {
        let root = std::env::temp_dir().join(format!("fn-orient-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let p1 = image::RgbImage::from_pixel(450, 600, image::Rgb([200u8, 190, 170]));
        let p2 = image::RgbImage::from_pixel(450, 600, image::Rgb([180u8, 200, 210]));
        std::fs::write(root.join("page-01.jpg"), imaging::encode_jpeg_rgb(&p1, 90).unwrap()).unwrap();
        std::fs::write(root.join("page-02.jpg"), imaging::encode_jpeg_rgb(&p2, 90).unwrap()).unwrap();
        std::fs::write(root.join("note.pdf"), b"%PDF-fake").unwrap();
        let jsonl = concat!(
            r#"{"result":{"layoutParsingResults":["#,
            r#"{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":0},"parsing_res_list":[]}},"#,
            r#"{"prunedResult":{"width":1500,"height":2000,"doc_preprocessor_res":{"angle":90},"parsing_res_list":[]}}"#,
            r#"]}}"#,
            "\n"
        );
        std::fs::write(root.join(".note.ocr.json"), jsonl).unwrap();

        let pages = vec!["page-01.jpg".to_string(), "page-02.jpg".to_string()];
        let n = note_apply_orientation_work(None, root.to_str().unwrap(), "note.pdf", &pages, ".note.ocr.json", &[0, 1]).unwrap();
        assert_eq!(n, 1, "只有第二页 angle≠0");
        let (w1, h1) = image::image_dimensions(root.join("page-01.jpg")).unwrap();
        let (w2, h2) = image::image_dimensions(root.join("page-02.jpg")).unwrap();
        assert_eq!((w1, h1), (450, 600), "angle=0 页不动");
        assert_eq!((w2, h2), (600, 450), "angle=90 页逆时针转正，宽高交换");
        let pdf = std::fs::read(root.join("note.pdf")).unwrap();
        assert!(pdf.starts_with(b"%PDF") && pdf.len() > 1000 && pdf != b"%PDF-fake", "note.pdf 应按新尺寸重建");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 端到端：5 张照片（aa/bb 同内容模拟连拍重复、cc 另一页、dd 两小时后）→ 2 个笔记目录；
    /// 第一组应触发 v0.11.25 dHash 剔重（bb 被剔除，剩 2 页），各组 page-*.jpg + note.pdf + note.md 齐全
    #[test]
    fn handwriting_import_end_to_end() {
        use std::process::Command as Proc;
        let root = std::env::temp_dir().join(format!("fn-hw-import-{}", std::process::id()));
        let src_dir = root.join("incoming");
        std::fs::create_dir_all(&src_dir).unwrap();
        // 文件名乱序验证按时间戳而非名字排序；content_id 相同 = 同一张纸的重复拍摄
        let specs = [
            ("dd.jpg", "202611131145.00", 2u32),
            ("aa.jpg", "202611130930.00", 0u32),
            ("cc.jpg", "202611130938.00", 1u32),
            ("bb.jpg", "202611130934.00", 0u32), // 与 aa 同内容 → dHash 应剔除
        ];
        let mut files = Vec::new();
        for (name, stamp, content_id) in specs {
            let p = src_dir.join(name);
            let mut g = image::GrayImage::from_pixel(640, 900, image::Luma([235u8]));
            let off = content_id * 40;
            for y in (100..800u32).step_by(60) {
                for x in (60 + off)..(580 - off) {
                    for dy in 0..3u32 {
                        g.put_pixel(x, y + dy, image::Luma([40u8]));
                    }
                }
            }
            std::fs::write(&p, super::imaging::encode_jpeg(&g, 90).unwrap()).unwrap();
            assert!(Proc::new("touch").arg("-t").arg(stamp).arg(&p).status().unwrap().success());
            files.push(p);
        }
        let r = handwriting_import_work(None, root.to_str().unwrap(), &files).unwrap();
        assert_eq!(r.groups.len(), 2, "应分成 2 组：{r:?}");
        // 第一组 aa,bb,cc → bb 与 aa 同内容被剔除，剩 2 页
        assert_eq!(r.groups[0].pages.len(), 2, "第一组应剔除 1 张重复照片：{r:?}");
        assert_eq!(r.groups[1].pages.len(), 1);
        // 第一组页按拍摄顺序重命名 page-01..02（aa→cc，bb 已剔除）
        assert!(r.groups[0].pages[0].ends_with("page-01.jpg"));
        assert!(r.groups[0].pages[1].ends_with("page-02.jpg"));
        assert!(r.groups[0].started_at.contains("09:30"));
        for g in &r.groups {
            let pdf = std::fs::read(root.join(&g.pdf)).unwrap();
            assert!(pdf.starts_with(b"%PDF-1.4"), "PDF 头异常");
            assert!(pdf.windows(6).any(|w| w == b"/Count"), "缺 /Count");
            let note = std::fs::read_to_string(root.join(&g.note)).unwrap();
            assert!(note.contains("ocr: 待识别"));
            assert!(note.contains("title: 手写笔记 "));
            // v0.12.26：目录与主文件同 stem（yy-mm-dd-HHMM），image 指向同名 PDF
            let dir = Path::new(&g.note)
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap();
            assert_eq!(dir.len(), 13, "目录应为 yy-mm-dd-HHMM：{dir}");
            assert!(g.pdf.ends_with(&format!("{dir}.pdf")), "pdf={}", g.pdf);
            assert!(g.note.ends_with(&format!("{dir}.md")), "note={}", g.note);
            assert!(note.contains(&format!("image: notes/{dir}/{dir}.pdf")), "{note}");
            for p in &g.pages {
                assert!(root.join(p).is_file(), "缺页面 {p}");
            }
        }
        // v0.11.34：占位 note 不再生成「原始图像/转写方式」说明段（剔重信息改由气泡通知承担，
        // 见 import 事件里的 dHash 判重提示）；front matter 与标题保持完整即可
        let note0 = std::fs::read_to_string(root.join(&r.groups[0].note)).unwrap();
        assert!(!note0.contains("原始图像"), "占位 note 不应再有说明段：{note0}");
        assert!(!note0.contains("转写方式"), "占位 note 不应再有说明段：{note0}");
        assert!(note0.contains("# 手写笔记 "), "占位 note 标题应保留：{note0}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn literature_import_groups_same_stem_into_one_bundle() {
        let root = std::env::temp_dir().join(format!("rf-lit-import-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("literature")).unwrap();
        let src = root.join("incoming");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("Paper A.pdf"), b"%PDF").unwrap();
        std::fs::write(src.join("Paper A.md"), "---\ntitle: A\n---\n").unwrap();
        std::fs::write(src.join("Paper A.bib"), "@misc{a}").unwrap();
        std::fs::write(src.join("Other.pdf"), b"%PDF").unwrap();
        let files = vec![
            src.join("Paper A.pdf").to_string_lossy().into_owned(),
            src.join("Paper A.md").to_string_lossy().into_owned(),
            src.join("Paper A.bib").to_string_lossy().into_owned(),
            src.join("Other.pdf").to_string_lossy().into_owned(),
        ];
        let rels = literature_import_work(root.to_str().unwrap(), &files).unwrap();
        assert_eq!(rels.len(), 4, "{rels:?}");
        // 两个文档 → 两个 bundle，同 stem 的三件收进一个目录且主文件同名
        assert!(root.join("literature/Paper-A/Paper-A.pdf").is_file());
        assert!(root.join("literature/Paper-A/Paper-A.md").is_file());
        assert!(root.join("literature/Paper-A/Paper-A.bib").is_file());
        assert!(root.join("literature/Other/Other.pdf").is_file());
        assert!(!root.join("literature/Paper A.pdf").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn literature_wrap_loose_bundles_single_document_with_imgs() {
        let root = std::env::temp_dir().join(format!("rf-lit-wrap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let lit = root.join("literature");
        std::fs::create_dir_all(lit.join("imgs")).unwrap();
        std::fs::write(lit.join("A.pdf"), b"%PDF").unwrap();
        std::fs::write(lit.join("A.md"), "---\ntitle: A\n---\n\n![](imgs/x.jpg)\n").unwrap();
        std::fs::write(lit.join("imgs/x.jpg"), b"jpg").unwrap();
        std::fs::write(lit.join("entry.bib"), "@misc{a}").unwrap();

        let moved = literature_wrap_loose_work(root.to_str().unwrap()).unwrap();
        assert!(!moved.is_empty());
        assert!(root.join("literature/A/A.pdf").is_file());
        assert!(root.join("literature/A/A.md").is_file());
        assert!(root.join("literature/A/entry.bib").is_file());
        assert!(root.join("literature/A/imgs/x.jpg").is_file());
        assert!(!root.join("literature/A.pdf").exists());
        assert!(!root.join("literature/imgs").exists());
        // 幂等：目录已成形后无平铺文件，不再改动
        assert!(literature_wrap_loose_work(root.to_str().unwrap()).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn literature_wrap_loose_skips_ambiguous_multiple_docs() {
        let root = std::env::temp_dir().join(format!("rf-lit-ambiguous-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let lit = root.join("literature");
        std::fs::create_dir_all(&lit).unwrap();
        std::fs::write(lit.join("A.pdf"), b"%PDF").unwrap();
        std::fs::write(lit.join("B.pdf"), b"%PDF").unwrap();
        assert!(literature_wrap_loose_work(root.to_str().unwrap()).unwrap().is_empty());
        assert!(lit.join("A.pdf").is_file() && lit.join("B.pdf").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn author_slug_part_rules() {
        let one = vec![("Zhang".into(), "San".into())];
        assert_eq!(author_slug_part(&one), "zhang");
        let two = vec![("Zhang".into(), "".into()), ("Li".into(), "".into())];
        assert_eq!(author_slug_part(&two), "zhangli");
        let three = vec![("Zhang".into(), "".into()), ("Wang".into(), "".into()), ("Li".into(), "".into())];
        assert_eq!(author_slug_part(&three), "zwl");
        assert_eq!(author_slug_part(&vec![("Smith-Jones".into(), "".into())]), "smith-jones");
        assert_eq!(author_slug_part(&[]), "ref");
    }

    #[test]
    fn note_stub_created_once_with_front_matter() {
        let root = std::env::temp_dir().join(format!("rh-stub-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let root = root.to_string_lossy().into_owned();

        let rel = ensure_note_stub(&root, "notes/images/scan.jpg").unwrap().unwrap();
        assert_eq!(rel, "notes/images/scan.md");
        let text = std::fs::read_to_string(std::path::Path::new(&root).join("notes/images/scan.md")).unwrap();
        assert!(text.contains("source: 手写拍摄"));
        assert!(text.contains("image: notes/images/scan.jpg"));
        assert!(text.contains("ocr: 待识别"));

        // 幂等：已存在时不覆盖（写点内容进去再调一次）
        let abs = std::path::Path::new(&root).join("notes/images/scan.md");
        std::fs::write(&abs, "手写内容").unwrap();
        let rel2 = ensure_note_stub(&root, "notes/images/scan.jpg").unwrap().unwrap();
        assert_eq!(rel2, rel);
        assert_eq!(std::fs::read_to_string(&abs).unwrap(), "手写内容");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn zot_annotations_resolve_pdf_attachment_parent() {
        use super::{zot_ann_parent, zot_annotations};
        // Zotero 7 schema（含 isExternal）
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INT, key TEXT);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INT, contentType TEXT, path TEXT);
             CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT NOT NULL, type TEXT NOT NULL,
               authorName TEXT, text TEXT, comment TEXT, color TEXT, pageLabel TEXT,
               sortIndex TEXT NOT NULL, position TEXT NOT NULL, isExternal INT NOT NULL DEFAULT 0);
             INSERT INTO items VALUES (100,1,'ABCD1234'),(101,2,'XYZ99999');
             INSERT INTO itemAttachments VALUES (101,100,'application/pdf','storage:XYZ99999/a.pdf');
             INSERT INTO itemAnnotations (itemID,parentItemID,type,text,comment,color,pageLabel,sortIndex,position,isExternal) VALUES
               (1001,101,'highlight','关键引理',NULL,'#ffd400','3','00003|000502|00012','{}',0),
               (1002,101,'note',NULL,'可推广','#2ea8e5','5','00005|000002|00040','{}',0);",
        )
        .unwrap();
        // 顶层条目 id → 解析出 PDF 附件（101）→ 2 条标注。
        // 回归 v0.10.29 及之前的 bug：直接拿顶层 id 查 parentItemID 恒得 0 条
        let anns = zot_annotations(&conn, 100).unwrap();
        assert_eq!(anns.len(), 2);
        assert_eq!(anns[0].text.as_deref(), Some("关键引理"));
        assert_eq!(anns[1].comment.as_deref(), Some("可推广"));
        // key 本身就是 PDF 附件 → 直接命中自身
        assert_eq!(zot_ann_parent(&conn, 101), 101);
        // 顶层条目 → 解析到它的 PDF 附件子条目
        assert_eq!(zot_ann_parent(&conn, 100), 101);
        // Zotero 6 schema（无 isExternal 列）同样可读
        let conn6 = rusqlite::Connection::open_in_memory().unwrap();
        conn6
            .execute_batch(
                "CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT NOT NULL, type TEXT NOT NULL,
                   authorName TEXT, text TEXT, comment TEXT, color TEXT, pageLabel TEXT,
                   sortIndex TEXT NOT NULL, position TEXT NOT NULL);
                 INSERT INTO itemAnnotations (itemID,parentItemID,type,text,sortIndex,position)
                   VALUES (1001,101,'highlight','旧版高亮','00001|000001|00001','{}');",
            )
            .unwrap();
        let anns6 = zot_annotations(&conn6, 101).unwrap();
        assert_eq!(anns6.len(), 1);
        assert_eq!(anns6[0].text.as_deref(), Some("旧版高亮"));
        // 无 itemAttachments 表（兜底路径）→ 退回条目自身，不 panic
        assert_eq!(zot_ann_parent(&conn6, 101), 101);
    }

    #[test]
    fn base64_encodes_known_vectors() {
        assert_eq!(b64_encode(b""), "");
        assert_eq!(b64_encode(b"f"), "Zg==");
        assert_eq!(b64_encode(b"fo"), "Zm8=");
        assert_eq!(b64_encode(b"foo"), "Zm9v");
        assert_eq!(b64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(b64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(b64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn bib_key_parses_basic_and_nested() {
        assert_eq!(bib_entry_key("@article{zhang2024,"), Some("zhang2024".into()));
        assert_eq!(bib_entry_key("@book{   smith2020 ,"), Some("smith2020".into()));
        assert_eq!(bib_entry_key("@misc{no-key"), Some("no-key".into()));
        assert_eq!(bib_entry_key("没有花括号"), None);
    }

    #[test]
    fn ref_tokens_paired_ascii_only() {
        let text = "见 @10.1000/abc123@ 与 @zhang2024@，以及 @某人@ 不成对 @single 尾部";
        let toks = scan_ref_tokens(text);
        assert!(toks.contains(&"10.1000/abc123".to_string()));
        assert!(toks.contains(&"zhang2024".to_string()));
        assert!(!toks.iter().any(|t| t.contains("single")));
        assert!(!toks.iter().any(|t| t.contains('某')));
    }

    #[test]
    fn at_slugs_unpaired_scan() {
        // 基本命中：完整 slug 与基段
        let t1 = "由 @Keller2024-finiteGroups 定理与 @zhang2024 引理可得";
        let s1 = scan_at_slugs(t1);
        assert!(s1.contains(&"Keller2024-finiteGroups".to_string()));
        assert!(s1.contains(&"zhang2024".to_string()));
        // 邮箱不命中（左侧是 token 字符）
        let s2 = scan_at_slugs("联系 user@example.com 或 a.b@c-d.org");
        assert!(s2.is_empty(), "{s2:?}");
        // 成对 @key@ 只提取一次（尾部 @ 左邻 token 字符，不再起新匹配）
        let s3 = scan_at_slugs("见 @zhang2024@ 所述");
        assert_eq!(s3, vec!["zhang2024".to_string()]);
        // 中文紧贴边界、短 token、纯数字噪声
        let s4 = scan_at_slugs("价格@2元，@ab 太短，@123 数字");
        assert!(s4.is_empty(), "{s4:?}");
        // [@slug] 括号引用也算
        let s5 = scan_at_slugs("参见 [@Keller2024] 的证明");
        assert!(s5.contains(&"Keller2024".to_string()));
        // 下划线与续接标题尾巴整体贪婪
        let s6 = scan_at_slugs("用 @weyl_1946-spectral 方法");
        assert!(s6.contains(&"weyl_1946-spectral".to_string()));
    }

    #[test]
    fn page_marker_parses() {
        assert_eq!(parse_page_marker(" page 3 of 12 "), Some((3, 12)));
        assert_eq!(parse_page_marker("page 1 of 1"), Some((1, 1)));
        assert_eq!(parse_page_marker("title something"), None);
    }

    #[test]
    fn backlink_boundary() {
        use super::line_has_ref;
        assert!(line_has_ref("由 @zhang2024 定理可知", "zhang2024"));
        assert!(line_has_ref("引用 @zhang2024（张三 2024）", "zhang2024"));
        assert!(!line_has_ref("这是 @zhang2024b 的结论", "zhang2024"));
        assert!(!line_has_ref("邮箱 a@zhang2024 不算", "zhang2024"));
        assert!(!line_has_ref("@zhang2024x", "zhang2024"));
        // 标题后缀锚点（v0.6.8）：@zhang2024-Optimal-Transport 仍算引用 zhang2024；
        // 但 -2 这类重名续号 slug 的部分串不算
        assert!(line_has_ref("见 @zhang2024-Optimal-Transport（张三 2024）定理", "zhang2024"));
        assert!(line_has_ref("@zhang2024-Optimal-Transport", "zhang2024"));
        assert!(!line_has_ref("@zhang2024-2 的另一篇", "zhang2024"));
        assert!(line_has_ref("@zhang2024-2 的另一篇", "zhang2024-2"));
    }

    #[test]
    fn fusion_anchor_parsing() {
        use super::parse_fusion_anchors;
        // 纯页码
        assert_eq!(parse_fusion_anchors("见 [[p.12]] 的讨论"), vec![(12, None)]);
        // 页码 + 小节号
        assert_eq!(
            parse_fusion_anchors("@zhang2026 [[p.12 §3.5]] 关键步"),
            vec![(12, Some("3.5".to_string()))]
        );
        // 页码 + 公式号（圆括号写法）
        assert_eq!(
            parse_fusion_anchors("由 [[p.7 (3.5)]] 可得"),
            vec![(7, Some("(3.5)".to_string()))]
        );
        // 一行多锚点
        assert_eq!(
            parse_fusion_anchors("[[p.3]] 与 [[p.8]] 同构"),
            vec![(3, None), (8, None)]
        );
        // 非锚点不误伤
        assert!(parse_fusion_anchors("[[page.5]] 不是锚点").is_empty());
        assert!(parse_fusion_anchors("普通 [[链接]]").is_empty());
        assert!(parse_fusion_anchors("未闭合 [[p.9").is_empty());
    }

    #[test]
    fn fusion_block_excerpt() {
        use super::block_excerpt;
        let lines: Vec<&str> = "前文\n\n# 标题\n- 第一步\n- 第二步 [[p.4]] 关键\n- 第三步\n\n后文"
            .lines()
            .collect();
        let idx = lines.iter().position(|l| l.contains("[[p.4]]")).unwrap();
        let ex = block_excerpt(&lines, idx);
        // 块应取列表三项（标题/空行截断），不含前后文
        assert!(ex.contains("第一步"));
        assert!(ex.contains("第三步"));
        assert!(!ex.contains("前文"));
        assert!(!ex.contains("后文"));
    }

    #[test]
    fn notes_autolink_writes_fusion_bubbles_keeps_note_untouched() {
        use super::{note_cards, notes_autolink_work};
        let root = std::env::temp_dir().join(format!("fn-autolink-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("literature/lin2020")).unwrap();
        std::fs::create_dir_all(root.join("notes/26-12-22-test")).unwrap();
        let paper = "---\ntitle: Nonlinear Composite Waves\nauthors: Alice Lin\nyear: \"2020\"\n---\n\n\
                     <!-- page 3 of 10 -->\n\n### 2.1. Background\n\n\
                     ::: {.theorem #thm:main}\nTheorem 2.1. Statement.\n:::\n\n$$ x = y $$ (3.5)\n\n\
                     ## 读书笔记\n\n用户手写内容保留。\n";
        let fusion_abs = root.join("literature/lin2020/lin2020-fusion.md");
        std::fs::write(&fusion_abs, paper).unwrap();
        let note = "---\ntitle: 复合函数\ncreated: 2026-12-22\n---\n\n# 复合函数\n\n\
                    Lin 2020 discussed nonlinear composite waves in depth.\n\n\
                    由定理 2.1 可知结论成立。\n\n见 p.3 的讨论。\n";
        let note_abs = root.join("notes/26-12-22-test/26-12-22-test.md");
        std::fs::write(&note_abs, note).unwrap();

        let r = notes_autolink_work(root.to_str().unwrap(), None).unwrap();
        assert_eq!(r.linked, 1, "{:?}", r.notes.iter().map(|n| &n.reason).collect::<Vec<_>>());
        let n = &r.notes[0];
        assert_eq!(n.paper.as_deref(), Some("lin2020"));
        assert_eq!(n.bubbles, 2, "{}", n.reason);
        assert!(n.changed);
        // 笔记原文（OCR/结构化稿）不动
        assert_eq!(std::fs::read_to_string(&note_abs).unwrap(), note);

        // 气泡写进融合稿「读书笔记」段的自动块
        let fused = std::fs::read_to_string(&fusion_abs).unwrap();
        assert!(fused.contains("<!-- rf-notes:auto:begin -->"), "{fused}");
        assert!(fused.contains("<!-- rf-notes:auto:end -->"), "{fused}");
        assert!(fused.contains("\"coord\":\"thm:2.1\""), "{fused}");
        assert!(fused.contains("> 由定理 2.1 可知结论成立。"), "{fused}");
        assert!(fused.contains("> 见 p.3 的讨论。"), "{fused}");
        assert!(fused.contains("用户手写内容保留。"), "自动块不得覆盖段内用户内容：{fused}");

        // 右侧气泡数据源（note_cards）能从融合稿读到
        let cards = note_cards(root.to_str().unwrap().to_string(), "literature/lin2020/lin2020-fusion.md".into())
            .unwrap();
        let got: Vec<(String, Option<String>)> =
            cards.iter().map(|c| (c.note_rel.clone(), c.anchor.clone())).collect();
        assert_eq!(cards.len(), 2, "{got:?}");
        assert!(cards.iter().any(|c| c.anchor.as_deref() == Some("thm:2.1")), "{got:?}");
        assert!(cards.iter().any(|c| c.anchor.as_deref() == Some("page:3")), "{got:?}");

        // 幂等：第二次不再改盘
        let r2 = notes_autolink_work(root.to_str().unwrap(), None).unwrap();
        assert_eq!(r2.linked, 1);
        assert_eq!(r2.bubbles, 2);
        assert!(!r2.notes[0].changed, "{}", r2.notes[0].reason);
        assert_eq!(std::fs::read_to_string(&fusion_abs).unwrap(), fused);
        assert_eq!(std::fs::read_to_string(&note_abs).unwrap(), note);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn notes_autolink_proposal_mode_waits_for_accept() {
        use super::{note_cards, notes_autolink_work_mode, proposals};
        let root = std::env::temp_dir().join(format!("fn-autolink-proposal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("literature/lin2020")).unwrap();
        std::fs::create_dir_all(root.join("notes/26-12-22-test")).unwrap();
        let paper = "---\ntitle: Nonlinear Composite Waves\nauthors: Alice Lin\nyear: \"2020\"\n---\n\n\
                     <!-- page 3 of 10 -->\n\n### 2.1. Background\n\n\
                     ::: {.theorem #thm:main}\nTheorem 2.1. Statement.\n:::\n\n\
                     ## 读书笔记\n\n用户手写内容保留。\n";
        let fusion_abs = root.join("literature/lin2020/lin2020-fusion.md");
        std::fs::write(&fusion_abs, paper).unwrap();
        let note = "---\ntitle: 复合函数\ncreated: 2026-12-22\n---\n\n# 复合函数\n\n\
                    Lin 2020 discussed nonlinear composite waves in depth.\n\n\
                    由定理 2.1 可知结论成立。\n\n见 p.3 的讨论。\n";
        let note_abs = root.join("notes/26-12-22-test/26-12-22-test.md");
        std::fs::write(&note_abs, note).unwrap();
        let root_s = root.to_str().unwrap();

        let r = notes_autolink_work_mode(root_s, None, true, None).unwrap();
        assert_eq!(r.proposals, 1, "应生成 1 个待审提案：{:?}", r.notes.iter().map(|n| &n.reason).collect::<Vec<_>>());
        assert!(r.notes[0].proposed);
        assert!(!r.notes[0].changed);
        // 提案模式绝不直接改融合稿
        assert_eq!(std::fs::read_to_string(&fusion_abs).unwrap(), paper);
        let listed = proposals::list_proposals(root_s).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].status, "pending");
        assert_eq!(listed[0].target_rel, "literature/lin2020/lin2020-fusion.md");

        let decided = proposals::decide_proposal(root_s, &listed[0].id, true).unwrap();
        assert_eq!(decided.status, "accepted");
        let fused = std::fs::read_to_string(&fusion_abs).unwrap();
        assert!(fused.contains("<!-- rf-notes:auto:begin -->"), "{fused}");
        assert!(fused.contains("> 由定理 2.1 可知结论成立。"), "{fused}");
        assert!(fused.contains("用户手写内容保留。"), "{fused}");
        assert_eq!(std::fs::read_to_string(&note_abs).unwrap(), note);
        let cards = note_cards(root_s.to_string(), "literature/lin2020/lin2020-fusion.md".into()).unwrap();
        assert_eq!(cards.len(), 2);
        assert!(cards.iter().all(|c| c.evidence.is_some()), "note_cards 应带 EvidenceRef");
        // 已接受后再次自动链接不再生成提案
        let r2 = notes_autolink_work_mode(root_s, None, true, None).unwrap();
        assert_eq!(r2.proposals, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn notes_autolink_leaves_ambiguous_notes_alone() {
        use super::notes_autolink_work;
        let root = std::env::temp_dir().join(format!("fn-autolink-neg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("literature/lin2020")).unwrap();
        std::fs::create_dir_all(root.join("notes/memo")).unwrap();
        std::fs::write(
            root.join("literature/lin2020/lin2020-fusion.md"),
            "---\ntitle: Nonlinear Composite Waves\nyear: \"2020\"\n---\n\n<!-- page 2 of 5 -->\n",
        )
        .unwrap();
        let note = "---\ntitle: 杂记\n---\n\n# 杂记\n\n随手写的想法，没有任何文献线索。\n";
        let note_abs = root.join("notes/memo/memo.md");
        std::fs::write(&note_abs, note).unwrap();

        let r = notes_autolink_work(root.to_str().unwrap(), None).unwrap();
        assert_eq!(r.linked, 0);
        assert!(r.notes[0].paper.is_none());
        assert_eq!(std::fs::read_to_string(&note_abs).unwrap(), note);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn note_compare_assets_sorts_pages_and_falls_back_to_scan_pdf() {
        use super::note_compare_assets;
        let root = std::env::temp_dir().join(format!("fn-compare-assets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("notes/demo");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("note.md"),
            "---\ntitle: demo\nimage: notes/demo/note.pdf\n---\n\n<!-- page 1 of 2 -->\n",
        )
        .unwrap();
        std::fs::write(dir.join("page-10.jpg"), b"x").unwrap();
        std::fs::write(dir.join("page-2.jpg"), b"x").unwrap();
        std::fs::write(dir.join("note.scan.pdf"), b"x").unwrap();

        let assets = note_compare_assets(root.to_string_lossy().into_owned(), "notes/demo/note.md".into()).unwrap();
        assert_eq!(assets.images, vec!["notes/demo/page-2.jpg", "notes/demo/page-10.jpg"]);
        assert_eq!(assets.pdf.as_deref(), Some("notes/demo/note.scan.pdf"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn proj_delete_removes_project_directory_only_after_validation() {
        let base = std::env::temp_dir().join(format!("rf-proj-delete-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("demo-project");
        let sibling = base.join("keep-project");
        std::fs::create_dir_all(project.join("notes")).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(project.join("notes/note.md"), "delete me").unwrap();
        std::fs::write(sibling.join("keep.md"), "keep me").unwrap();

        proj_delete(project.to_string_lossy().into_owned()).unwrap();
        assert!(!project.exists());
        assert_eq!(std::fs::read_to_string(sibling.join("keep.md")).unwrap(), "keep me");
        assert!(proj_delete(project.to_string_lossy().into_owned()).is_err(), "不存在目录应报错，不能伪报成功");

        let file_path = base.join("not-a-directory");
        std::fs::write(&file_path, "keep me").unwrap();
        assert!(proj_delete(file_path.to_string_lossy().into_owned()).unwrap_err().contains("不是文件夹"));
        assert!(file_path.exists());
        std::fs::remove_dir_all(base).unwrap();
    }
}

// ---------- v0.10.55 note_cards 测试 ----------
#[cfg(test)]
mod note_cards_tests {
    use super::*;

    const TARGET: &str = "\
<!-- page 1 of 2 -->

## 3.2 主要估计

::: {.theorem}
Theorem 2.1 (主定理). 设 ...
:::

$$
E = mc^2
\\tag{3.5}
$$

<!-- page 2 of 2 -->

## 4 应用
";

    #[test]
    fn target_anchor_lines_finds_all_kinds() {
        let anchors = target_anchor_lines(TARGET);
        assert!(anchors.iter().any(|(k, _)| k == "page:1"));
        assert!(anchors.iter().any(|(k, _)| k == "page:2"));
        assert!(anchors.iter().any(|(k, _)| k == "sec:3.2"));
        assert!(anchors.iter().any(|(k, _)| k == "thm:2.1"));
    }

    #[test]
    fn target_anchor_lines_includes_fence_label_anchors() {
        // v0.11.72：围栏标签 `{#thm:main}` 本身是可引用坐标
        let text = "前言。\n\n::: {.theorem #thm:main}\nTheorem 2.1. 陈述。\n:::\n\n::: {.remark}\n注记无标签。\n:::\n";
        let anchors = target_anchor_lines(text);
        assert!(anchors.iter().any(|(k, _)| k == "thm:main"), "{anchors:?}");
        assert!(anchors.iter().any(|(k, _)| k == "thm:2.1"), "{anchors:?}");
    }

    #[test]
    fn target_anchor_lines_includes_paragraph_trailing_labels() {
        // v0.11.76：启发式环境段落的行尾显式标签（回填写入）也是可引用坐标；
        // 裸标签 #cor 归一为 cor:cor；围栏内的行尾标签不重复登记
        let text = "Definition 1. 陈述。 {#def:1}\n\nbody\n\nCorollary. 无编号 {#cor}\n\nbody\n\n::: {.theorem}\n定理头 {#thm:9}\n:::\n";
        let anchors = target_anchor_lines(text);
        assert!(anchors.iter().any(|(k, _)| k == "def:1"), "{anchors:?}");
        assert!(anchors.iter().any(|(k, _)| k == "cor:cor"), "{anchors:?}");
        // 围栏正文行（围栏态内）不登记为段落锚点——围栏标签锚点由 ::: {. 分支负责
        assert!(!anchors.iter().any(|(k, _)| k == "thm:9"), "{anchors:?}");
    }

    #[test]
    fn excerpt_stops_at_explicit_end_marker() {
        // v0.11.72：`[/]` 显式收尾：其后同块行不进摘录
        let note = "---\nrefs: [\"@bkp#thm:main\"]\n---\n\n这里 @BKP 的 [@thm:main] 开始，\n同属区域。\n[/]\n后面是别的内容但不空行。\n";
        let ex = excerpt_for_ref(note, "bkp");
        assert!(ex.contains("同属区域"), "{ex}");
        assert!(!ex.contains("别的内容"), "{ex}");
    }

    #[test]
    fn target_slugs_by_rel_kind() {
        assert_eq!(target_slugs("literature/bkp/paper.md"), vec!["bkp".to_string()]);
        assert_eq!(target_slugs("notes/20261113-2131/note.md"), vec!["20261113-2131".to_string()]);
        assert_eq!(target_slugs("drafts/idea.md"), vec!["idea".to_string()]);
        // v0.13.31：新建 <name>.md/ 目录与同名 md → slug 去 .md
        assert_eq!(target_slugs("notes/foo.md/foo.md"), vec!["foo".to_string()]);
        assert_eq!(target_slugs("literature/bar.md/bar.md"), vec!["bar".to_string()]);
        assert!(target_slugs("literature/bkp/paper.pdf").is_empty());
    }

    #[test]
    fn clean_cas_artifacts_removes_only_our_dirs() {
        let root = std::env::temp_dir().join(format!("rf-clean-cas-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let cas_id = root.join("notes/bundle/cas/abc123");
        fs::create_dir_all(&cas_id).unwrap();
        fs::write(cas_id.join("status.txt"), "text").unwrap();
        fs::write(cas_id.join("plot-1.png"), b"x").unwrap();
        let user_cas = root.join("notes/bundle/cas/userdir");
        fs::create_dir_all(&user_cas).unwrap();
        fs::write(user_cas.join("keep.txt"), "keep").unwrap();
        let rep = clean_cas_artifacts(root.to_string_lossy().to_string()).unwrap();
        assert_eq!(rep.removed, 1);
        assert!(!cas_id.exists());
        assert!(user_cas.join("keep.txt").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_bundle_dirs_renames_and_rewrites() {
        let root = std::env::temp_dir().join(format!("rf-norm-bundles-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let lit = root.join("literature/foo");
        fs::create_dir_all(&lit).unwrap();
        fs::write(lit.join("foo.md"), "# foo\n").unwrap();
        fs::write(lit.join("foo-orig.md"), "orig").unwrap();
        let notes = root.join("notes/my-note");
        fs::create_dir_all(&notes).unwrap();
        fs::write(notes.join("my-note.md"), "note").unwrap();
        fs::write(
            root.join("project.md"),
            "see [x](literature/foo/foo.md) and notes/my-note/my-note.md\n",
        )
        .unwrap();
        let rep = normalize_bundle_dirs(root.to_string_lossy().to_string()).unwrap();
        assert_eq!(rep.renamed.len(), 2);
        assert!(root.join("literature/foo.md/foo.md").is_file());
        assert!(root.join("notes/my-note.md/my-note.md").is_file());
        let proj = fs::read_to_string(root.join("project.md")).unwrap();
        assert!(proj.contains("literature/foo.md/foo.md"), "{proj}");
        assert!(proj.contains("notes/my-note.md/my-note.md"), "{proj}");
        // 规范化后：引用候选与文献元数据仍以 base 为 slug、以实际路径为主稿
        let cands = ref_candidates(root.to_string_lossy().to_string()).unwrap();
        assert!(cands.iter().any(|c| c.slug == "foo" && c.rel == "literature/foo.md/foo.md"));
        assert!(cands.iter().any(|c| c.slug == "my-note" && c.rel == "notes/my-note.md/my-note.md"));
        let metas = literature_metas(&root.to_string_lossy()).unwrap();
        assert!(metas.iter().any(|m| m.slug == "foo"
            && m.main_rel == "literature/foo.md/foo.md"
            && m.fusion_rel.as_deref() == Some("literature/foo.md/foo.md")));
        // 幂等：再跑一次无改名
        let rep2 = normalize_bundle_dirs(root.to_string_lossy().to_string()).unwrap();
        assert!(rep2.renamed.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_fm_refs_reads_flow_list() {
        let t = "---\ntitle: x\nrefs: [\"@bkp#thm:2.1\", \"@xyk\"]\n---\n\nbody\n";
        assert_eq!(parse_fm_refs(t), vec!["@bkp#thm:2.1".to_string(), "@xyk".to_string()]);
        assert!(parse_fm_refs("---\ntitle: x\n---\n").is_empty());
    }

    #[test]
    fn excerpt_expands_block_and_caps() {
        let note = "---\nrefs: [\"@bkp#thm:2.1\"]\n---\n\n第一段无干。\n\n这里提到 @BKP 的定理 2.1 很关键，\n继续同一块的第二行，\n第三行。\n\n下一块了。\n";
        let ex = excerpt_for_ref(note, "bkp");
        assert!(ex.contains("@BKP"));
        assert!(ex.contains("第二行"));
        assert!(!ex.contains("第一段"));
        assert!(!ex.contains("下一块"));
        // 12 行封顶
        let long = format!("---\nrefs: [\"@bkp\"]\n---\n\n{}\n@bkp 在这。\n", "垫行。\n".repeat(30));
        assert!(excerpt_for_ref(&long, "bkp").lines().count() <= 12);
    }

    #[test]
    fn excerpt_falls_back_empty_when_no_slug_line() {
        assert!(excerpt_for_ref("---\nrefs: [\"@bkp\"]\n---\n\n没有任何引用行。\n", "bkp").is_empty());
    }

    #[test]
    fn line_has_ref_ci_is_case_insensitive_and_bounded() {
        assert!(line_has_ref_ci("见 @BKP 的定理。", "bkp"));
        assert!(!line_has_ref_ci("路径 x/@bkp 不是引用。", "bkp"));
        assert!(!line_has_ref_ci("邮箱 a@bkp.com 不是。", "bkp"));
    }

    #[test]
    fn paragraph_note_add_appends_quote_evidence_and_ref() {
        use super::{note_cards, paragraph_note_add};
        let root = std::env::temp_dir().join(format!("rf-para-note-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let rel = "literature/lin2020/lin2020-fusion.md";
        std::fs::create_dir_all(root.join("literature/lin2020")).unwrap();
        let paper = "---\ntitle: Composite Waves\n---\n\n<!-- page 3 of 10 -->\n\n\
                     ### 2.1 Background\n\nTheorem 2.1. Statement here.\n\nNext paragraph.\n";
        std::fs::write(root.join(rel), paper).unwrap();
        let first = paragraph_note_add(
            root.to_string_lossy().to_string(),
            rel.to_string(),
            "page:3".to_string(),
            "Theorem 2.1. Statement here.".to_string(),
            "这里的假设需要核对。".to_string(),
            None,
        )
        .unwrap();
        assert!(first.note_rel.starts_with("notes/") && first.anchor == "page:3", "{}", first.note_rel);
        let note = std::fs::read_to_string(root.join(&first.note_rel)).unwrap();
        assert!(note.contains("> Theorem 2.1. Statement here."), "{note}");
        assert!(note.contains("<!-- rf-evidence {"), "{note}");
        assert!(note.contains("这里的假设需要核对。"), "{note}");
        assert!(note.contains("[@lin2020#page:3]"), "{note}");
        let fm_refs = super::parse_fm_refs(&note);
        assert!(fm_refs.iter().any(|r| r.contains("lin2020#page:3")), "{fm_refs:?}");

        // 第二次仍回到同一篇阅读笔记，而不是新建一份
        let second = paragraph_note_add(
            root.to_string_lossy().to_string(),
            rel.to_string(),
            "page:3".to_string(),
            "Next paragraph.".to_string(),
            "第二条评注。".to_string(),
            None,
        )
        .unwrap();
        assert_eq!(second.note_rel, first.note_rel);
        let note2 = std::fs::read_to_string(root.join(&second.note_rel)).unwrap();
        assert_eq!(note2.matches("<!-- rf-evidence {").count(), 2, "{note2}");
        assert!(note2.contains("第二条评注。"), "{note2}");

        // 右侧 note 卡片能解析出来，且带 EvidenceRef
        let cards = note_cards(root.to_string_lossy().to_string(), rel.to_string()).unwrap();
        assert!(
            cards.iter().any(|c| c.note_rel == first.note_rel
                && c.anchor.as_deref() == Some("page:3")
                && c.evidence.as_ref().is_some_and(|e| e.block_id == "page:3")),
            "{:?}",
            cards.iter().map(|c| (&c.note_rel, &c.anchor)).collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
