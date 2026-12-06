//! v0.10.67 项目目录 ↔ WebDAV 增量双向同步（iPad ↔ 桌面 FusionNotes 的通道；桌面也可用）
//! 约定：
//!  - 同步内容 = 项目里的 md / PDF / bib（源码即真源）；.researchfusion（SQLite FTS 派生索引）不同步；
//!  - 删除不做同步（v1）：一端删了只上报，不删另一端，避免误删文献；
//!  - WebDAV 无锁：两端都改了且尺寸相同 → 当作同一份跳过；否则本地保留 .conflict-<时间戳> 副本后拉远端；
//!  - 状态存 <root>/.researchfusion/dav-sync.json（rel → 本地/远端的 mtime+size），支持增量。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::dav::{DavClient, DavConfig};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub(crate) struct FileState {
    #[serde(rename = "lm")]
    local_mtime_ms: i64,
    #[serde(rename = "ls")]
    local_size: u64,
    #[serde(rename = "rm")]
    remote_mtime_ms: i64,
    #[serde(rename = "rs")]
    remote_size: u64,
}

#[derive(Serialize, Deserialize, Default)]
struct SyncState {
    #[serde(default)]
    files: BTreeMap<String, FileState>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SyncAction {
    Push,       // 本地新/更新 → 传远端
    Pull,       // 远端新/更新 → 拉回本地
    Conflict,   // 两端都改：留本地 .conflict- 副本，按远端为准
    SkipSame,   // 无变化
    SkipDelete, // 一端删除，仅上报不同步（v1 删除不传播）
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncPlanItem {
    rel: String,
    action: SyncAction,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncReport {
    pushed: Vec<String>,
    pulled: Vec<String>,
    conflicts: Vec<String>,
    skipped_deletes: Vec<String>,
    unchanged: usize,
    /// v0.10.75：本次在远端补建的目录（含本地空目录；mkcol 幂等，405=已存在不计入）
    dirs_created: Vec<String>,
}

/// 纯函数：给定三端快照做计划。files: rel → (mtime_ms, size)。便于单测。
pub(crate) fn plan(
    state: &BTreeMap<String, FileState>,
    local: &BTreeMap<String, (i64, u64)>,
    remote: &BTreeMap<String, (i64, u64)>,
) -> Vec<SyncPlanItem> {
    let mut rels: Vec<&String> = state.keys().chain(local.keys()).chain(remote.keys()).collect();
    rels.sort();
    rels.dedup();
    let mut out = Vec::new();
    for rel in rels {
        let l = local.get(rel);
        let r = remote.get(rel);
        match (l, r) {
            (None, None) => {} // 两边都没了：状态里清掉
            (None, Some(_)) => {
                if state.contains_key(rel) {
                    out.push(SyncPlanItem { rel: rel.clone(), action: SyncAction::SkipDelete });
                } else {
                    out.push(SyncPlanItem { rel: rel.clone(), action: SyncAction::Pull });
                }
            }
            (Some(_), None) => {
                if state.contains_key(rel) {
                    out.push(SyncPlanItem { rel: rel.clone(), action: SyncAction::SkipDelete });
                } else {
                    out.push(SyncPlanItem { rel: rel.clone(), action: SyncAction::Push });
                }
            }
            (Some(&(lm, ls)), Some(&(rm, rs))) => {
                let known = state.get(rel);
                let local_changed = known.map(|k| k.local_mtime_ms != lm || k.local_size != ls).unwrap_or(true);
                let remote_changed = known.map(|k| k.remote_mtime_ms != rm || k.remote_size != rs).unwrap_or(true);
                let action = match (local_changed, remote_changed) {
                    (false, false) => SyncAction::SkipSame,
                    (true, false) => SyncAction::Push,
                    (false, true) => SyncAction::Pull,
                    (true, true) => {
                        if ls == rs {
                            SyncAction::SkipSame // 两端都动过但同尺寸：大概率同一份（WebDAV 无锁的实用妥协）
                        } else {
                            SyncAction::Conflict
                        }
                    }
                };
                out.push(SyncPlanItem { rel: rel.clone(), action });
            }
        }
    }
    out
}

fn excluded(rel: &str) -> bool {
    rel.split('/').any(|seg| {
        seg == ".researchfusion" || seg == ".git" || seg == ".DS_Store" || seg.ends_with(".sync-conflict")
            || seg.starts_with(".conflict-") || seg.contains(".conflict.")
            // v0.10.71 诊断日志不同步：每次同步都会变，同步它会造成永远有一文件待传
            || seg == ".webdav.log" || seg == ".llm-segment.log"
    })
}

/// v0.10.75：收集本地全部目录（rel，去尾斜杠；含空目录；excluded 规则同文件）。
/// 空目录此前从不进同步计划，远端永远缺（用户发现「WebDAV 似乎没有上传空目录」）。
fn collect_local_dirs(root: &Path) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
        for ent in std::fs::read_dir(dir).map_err(|e| format!("读取目录失败 {}: {e}", dir.display()))? {
            let ent = ent.map_err(|e| e.to_string())?;
            let path = ent.path();
            let rel = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            if excluded(&rel) {
                continue;
            }
            if path.is_dir() {
                out.push(rel.clone());
                walk(base, &path, out)?;
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    out.sort();
    Ok(out)
}

/// v0.10.71：向 .webdav.log 追加一行（写失败不阻断同步）
fn dav_log(path: &Path, line: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        use std::io::Write;
        let _ = writeln!(f, "{line}");
    }
}

fn collect_local(root: &Path) -> Result<BTreeMap<String, (i64, u64)>, String> {
    let mut out = BTreeMap::new();
    fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<String, (i64, u64)>) -> Result<(), String> {
        for ent in std::fs::read_dir(dir).map_err(|e| format!("读取目录失败 {}: {e}", dir.display()))? {
            let ent = ent.map_err(|e| e.to_string())?;
            let path = ent.path();
            let rel = path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            if excluded(&rel) {
                continue;
            }
            let meta = ent.metadata().map_err(|e| e.to_string())?;
            if meta.is_dir() {
                walk(base, &path, out)?;
            } else if meta.is_file() {
                let mtime_ms = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64).unwrap_or(0);
                out.insert(rel, (mtime_ms, meta.len()));
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    Ok(out)
}

/// 远端递归遍历（PROPFIND Depth:1 逐级下钻），返回 rel（相对 remote_dir 根）→ (mtime_ms, size)
fn collect_remote(dav: &DavClient, remote_dir: &str) -> Result<BTreeMap<String, (i64, u64)>, String> {
    let mut out = BTreeMap::new();
    fn walk(
        dav: &DavClient,
        dir: &str,
        prefix: &str,
        out: &mut BTreeMap<String, (i64, u64)>,
    ) -> Result<(), String> {
        for ent in dav.propfind(dir)? {
            if ent.is_dir {
                // ent.href 相对当前 dir；递归时拼全路径并把前缀累积进 rel
                if !ent.href.is_empty() {
                    let sub = format!("{}/{}", dir.trim_matches('/'), ent.href);
                    walk(dav, &sub, &format!("{prefix}{}/", ent.href), out)?;
                }
            } else {
                let rel = format!("{prefix}{}", ent.href);
                if excluded(&rel) {
                    continue;
                }
                out.insert(rel, (ent.mtime_ms, ent.size));
            }
        }
        Ok(())
    }
    walk(dav, remote_dir, "", &mut out)?;
    Ok(out)
}

fn state_path(root: &Path) -> PathBuf {
    root.join(".researchfusion").join("dav-sync.json")
}

fn load_state(root: &Path) -> SyncState {
    std::fs::read_to_string(state_path(root))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(root: &Path, st: &SyncState) -> Result<(), String> {
    let p = state_path(root);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建状态目录失败：{e}"))?;
    }
    std::fs::write(&p, serde_json::to_string_pretty(st).unwrap()).map_err(|e| format!("写同步状态失败：{e}"))
}

/// 远端同步目录：<WebDAV 根>/ResearchFusion/<项目名>/（v0.10.70 用户裁定）
fn remote_dir_for(proj_name: &str) -> String {
    format!("ResearchFusion/{}", proj_name)
}

pub(crate) fn dav_sync_work(cfg: &DavConfig, root: &str) -> Result<SyncReport, String> {
    cfg.ok()?;
    let root_path = crate::proj_abs(root, ".")?;
    // v0.10.71：详细诊断日志写到项目根 .webdav.log（已排除同步）；失败也留痕
    let log_path = root_path.join(".webdav.log");
    match dav_sync_run(cfg, &root_path, &log_path) {
        Ok(r) => Ok(r),
        Err(e) => {
            dav_log(&log_path, &format!("!! 同步失败：{e}"));
            Err(e)
        }
    }
}

fn dav_sync_run(cfg: &DavConfig, root_path: &Path, log_path: &Path) -> Result<SyncReport, String> {
    dav_log(
        log_path,
        &format!("==== WebDAV 同步 @ {} ====", chrono::Local::now().format("%Y-%m-%d %H:%M:%S")),
    );
    dav_log(
        log_path,
        &format!("服务器 {} 用户 {}（密码略）", cfg.url.trim(), cfg.user.trim()),
    );
    let proj_name = root_path
        .canonicalize()
        .ok()
        .and_then(|c| c.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "project".into());
    // v0.10.70：同步目标统一为 <WebDAV 根>/ResearchFusion/<项目名>/
    let remote_dir = remote_dir_for(&proj_name);
    dav_log(log_path, &format!("远端目录 {remote_dir}"));
    let dav = DavClient::new(cfg)?.with_log(log_path);
    // 确保远端目录存在（逐级建，mkcol 幂等，405 视为已存在）
    {
        let mut acc = String::new();
        for seg in remote_dir.split('/') {
            if seg.is_empty() { continue; }
            if !acc.is_empty() { acc.push('/'); }
            acc.push_str(seg);
            let r = dav.mkcol(&acc);
            dav_log(log_path, &format!("MKCOL {acc} → {}", if r.is_ok() { "ok/已存在" } else { "失败（将在后续请求显形）" }));
            let _ = r;
        }
    }

    let mut state = load_state(&root_path);
    let local = collect_local(&root_path)?;
    dav_log(log_path, &format!("本地快照：{} 个文件", local.len()));
    let remote = collect_remote(&dav, &remote_dir)?;
    dav_log(log_path, &format!("远端快照：{} 个文件", remote.len()));

    // v0.10.75：空目录上传——本地每个目录（含没有文件的）都在远端补建。
    // 此前同步只跟文件，空目录永远到不了远端（用户发现「WebDAV 似乎没有上传空目录」）。
    let mut report = SyncReport::default();
    let local_dirs = collect_local_dirs(&root_path)?;
    dav_log(log_path, &format!("本地目录 {} 个（含空目录），逐项确保远端存在…", local_dirs.len()));
    for d in &local_dirs {
        // 逐级建（父级先建；mkcol 幂等，201=新建 405=已存在）
        let mut acc = String::new();
        let mut failed = false;
        for seg in d.split('/') {
            if seg.is_empty() { continue; }
            if !acc.is_empty() { acc.push('/'); }
            acc.push_str(seg);
            match dav.mkcol_created(&format!("{remote_dir}/{acc}")) {
                Ok(true) => {
                    dav_log(log_path, &format!("  📁 新建远端目录 {acc}"));
                    report.dirs_created.push(acc.clone());
                }
                Ok(false) => {}
                Err(e) => {
                    dav_log(log_path, &format!("  !! 目录补建失败 {acc}：{e}（后续请求会显形）"));
                    failed = true;
                    break;
                }
            }
        }
        if failed {
            dav_log(log_path, &format!("  !! 目录 {d} 补建中断"));
        }
    }

    let items = plan(&state.files, &local, &remote);
    dav_log(log_path, &format!("同步计划：{} 项", items.len()));
    for item in &items {
        dav_log(log_path, &format!("  计划 {:?} {}", item.action, item.rel));
    }

    let mut report = SyncReport::default();
    for item in &items {
        let rel = &item.rel;
        let lpath = root_path.join(rel);
        match item.action {
            SyncAction::Push => {
                let bytes = std::fs::read(&lpath).map_err(|e| format!("读本地文件失败 {rel}: {e}"))?;
                // 确保远端父目录存在
                if let Some(parent) = Path::new(rel).parent().map(|p| p.to_string_lossy().replace('\\', "/")) {
                    if !parent.is_empty() {
                        // 逐级建（mkcol 幂等，405 视为存在）
                        let mut acc = String::new();
                        for seg in parent.split('/') {
                            if seg.is_empty() { continue; }
                            if !acc.is_empty() { acc.push('/'); }
                            acc.push_str(seg);
                            let _ = dav.mkcol(&format!("{remote_dir}/{acc}"));
                        }
                    }
                }
                dav.put(&format!("{remote_dir}/{rel}"), &bytes)
                    .map_err(|e| format!("上传失败 {rel}: {e}"))?;
                dav_log(log_path, &format!("  ↑ 已上传 {rel} ({} 字节)", bytes.len()));
                report.pushed.push(rel.clone());
            }
            SyncAction::Pull => {
                let bytes = dav.get(&format!("{remote_dir}/{rel}"))
                    .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
                if let Some(parent) = lpath.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("建本地目录失败：{e}"))?;
                }
                std::fs::write(&lpath, bytes).map_err(|e| format!("写本地文件失败 {rel}: {e}"))?;
                dav_log(log_path, &format!("  ↓ 已拉取 {rel}"));
                report.pulled.push(rel.clone());
            }
            SyncAction::Conflict => {
                let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
                let conflict_name = if let (Some(stem), Some(ext)) = (lpath.file_stem(), lpath.extension()) {
                    format!("{}-{}.conflict.{}", stem.to_string_lossy(), ts, ext.to_string_lossy())
                } else {
                    format!("{}-{}.conflict", lpath.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), ts)
                };
                let conflict_path = lpath.with_file_name(conflict_name);
                std::fs::copy(&lpath, &conflict_path).map_err(|e| format!("留冲突副本失败：{e}"))?;
                let bytes = dav.get(&format!("{remote_dir}/{rel}"))
                    .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
                std::fs::write(&lpath, bytes).map_err(|e| format!("写本地文件失败 {rel}: {e}"))?;
                dav_log(log_path, &format!("  ⚡ 冲突 {rel}：本地副本存为 {}", conflict_path.display()));
                report.conflicts.push(rel.clone());
            }
            SyncAction::SkipDelete => {
                dav_log(log_path, &format!("  ✕ 删除不传播 {rel}（不再追踪）"));
                report.skipped_deletes.push(rel.clone());
                state.files.remove(rel); // 不再追踪：下次出现重新判定新文件
            }
            SyncAction::SkipSame => {
                report.unchanged += 1;
            }
        }
    }

    // 刷新状态：以「本次同步后的真实两端快照」为准，避免 push 后远端 mtime 变化被误判成远端修改
    let fresh_local = collect_local(&root_path)?;
    let fresh_remote = collect_remote(&dav, &remote_dir)?;
    state.files.retain(|rel, _| fresh_local.contains_key(rel) || fresh_remote.contains_key(rel));
    for (rel, _) in fresh_local.iter().chain(fresh_remote.iter()) {
        if let (Some(&(lm, ls)), Some(&(rm, rs))) = (fresh_local.get(rel), fresh_remote.get(rel)) {
            state.files.insert(rel.clone(), FileState { local_mtime_ms: lm, local_size: ls, remote_mtime_ms: rm, remote_size: rs });
        }
    }
    save_state(&root_path, &state)?;
    dav_log(
        log_path,
        &format!(
            "完成：上传 {} / 拉取 {} / 冲突 {} / 删除不传播 {} / 未变 {} / 新建目录 {}",
            report.pushed.len(),
            report.pulled.len(),
            report.conflicts.len(),
            report.skipped_deletes.len(),
            report.unchanged,
            report.dirs_created.len()
        ),
    );
    Ok(report)
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn dav_sync(
    root: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<SyncReport, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || dav_sync_work(&cfg, &root))
        .await
        .map_err(|e| format!("同步任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_test(webdav_url: String, webdav_user: String, webdav_pass: String) -> Result<Vec<String>, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || {
        let dav = DavClient::new(&cfg)?;
        let entries = dav.propfind("")?;
        Ok(entries
            .iter()
            .filter(|e| !e.href.is_empty())
            .take(50)
            .map(|e| {
                let tag = if e.is_dir { "📁" } else { "📄" };
                format!("{tag} {}（{}）", e.href, e.size)
            })
            .collect())
    })
    .await
    .map_err(|e| format!("连接测试任务异常：{e}"))?
}

// ---------- 测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    fn st(lm: i64, ls: u64, rm: i64, rs: u64) -> FileState {
        FileState { local_mtime_ms: lm, local_size: ls, remote_mtime_ms: rm, remote_size: rs }
    }

    #[test]
    fn remote_dir_under_researchfusion() {
        // 用户裁定（v0.10.70）：同步到坚果云 ResearchFusion/<项目名>/ 下
        assert_eq!(remote_dir_for("NonlocalHamilton"), "ResearchFusion/NonlocalHamilton");
        assert_eq!(remote_dir_for("proj"), "ResearchFusion/proj");
    }

    #[test]
    fn plan_push_pull_skip() {
        let mut state = BTreeMap::new();
        state.insert("a.md".into(), st(1, 10, 1, 10));
        state.insert("b.md".into(), st(2, 20, 2, 20));
        state.insert("c.md".into(), st(3, 30, 3, 30));
        let mut local = BTreeMap::new();
        local.insert("a.md".into(), (1, 10));   // 无变化
        local.insert("b.md".into(), (9, 20));   // 本地改了 → push
        local.insert("c.md".into(), (3, 30));   // 本地未动、远端改了 → pull
        local.insert("d.md".into(), (5, 50));   // 新文件 → push
        let mut remote = BTreeMap::new();
        remote.insert("a.md".into(), (1, 10));
        remote.insert("b.md".into(), (2, 20));  // 未动（本地改、远端没改 → push）
        remote.insert("c.md".into(), (8, 99));  // 远端改了 → pull
        remote.insert("e.md".into(), (6, 60));  // 远端新文件 → pull
        let items = plan(&state, &local, &remote);
        let act = |r: &str| items.iter().find(|i| i.rel == r).map(|i| i.action.clone()).unwrap();
        assert_eq!(act("a.md"), SyncAction::SkipSame);
        assert_eq!(act("b.md"), SyncAction::Push);
        assert_eq!(act("c.md"), SyncAction::Pull);
        assert_eq!(act("d.md"), SyncAction::Push);
        assert_eq!(act("e.md"), SyncAction::Pull);
    }

    #[test]
    fn plan_conflict_and_equal_size() {
        let mut state = BTreeMap::new();
        state.insert("x.md".into(), st(1, 10, 1, 10));
        state.insert("y.md".into(), st(1, 10, 1, 10));
        let mut local = BTreeMap::new();
        local.insert("x.md".into(), (5, 20)); // 两端都改、尺寸不同 → conflict
        local.insert("y.md".into(), (5, 10)); // 两端都改、同尺寸 → 跳过
        let mut remote = BTreeMap::new();
        remote.insert("x.md".into(), (6, 30));
        remote.insert("y.md".into(), (6, 10));
        let items = plan(&state, &local, &remote);
        let act = |r: &str| items.iter().find(|i| i.rel == r).map(|i| i.action.clone()).unwrap();
        assert_eq!(act("x.md"), SyncAction::Conflict);
        assert_eq!(act("y.md"), SyncAction::SkipSame);
    }

    #[test]
    fn plan_deletes_not_synced() {
        let mut state = BTreeMap::new();
        state.insert("gone.md".into(), st(1, 10, 1, 10));
        let local = BTreeMap::new(); // 本地删了
        let mut remote = BTreeMap::new();
        remote.insert("gone.md".into(), (1, 10));
        let items = plan(&state, &local, &remote);
        assert_eq!(items[0].action, SyncAction::SkipDelete);
        // 新出现在远端、状态里没有 → 拉取
        remote.insert("fresh.md".into(), (2, 20));
        let items = plan(&state, &local, &remote);
        let act = |r: &str| items.iter().find(|i| i.rel == r).map(|i| i.action.clone()).unwrap();
        assert_eq!(act("fresh.md"), SyncAction::Pull);
    }
}
