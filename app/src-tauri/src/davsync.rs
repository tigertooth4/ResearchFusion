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
pub struct SyncReport {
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

fn check_job(job: Option<&crate::jobs::JobToken>) -> Result<(), String> {
    job.map(crate::jobs::check).unwrap_or(Ok(()))
}

pub(crate) fn dav_sync_work(
    cfg: &DavConfig,
    root: &str,
    job: Option<&crate::jobs::JobToken>,
) -> Result<SyncReport, String> {
    cfg.ok()?;
    check_job(job)?;
    let root_path = crate::proj_abs(root, ".")?;
    // v0.10.71：详细诊断日志写到项目根 .webdav.log（已排除同步）；失败也留痕
    let log_path = root_path.join(".webdav.log");
    match dav_sync_run(cfg, &root_path, &log_path, job) {
        Ok(r) => Ok(r),
        Err(e) => {
            dav_log(&log_path, &format!("!! 同步失败：{e}"));
            Err(e)
        }
    }
}

fn dav_sync_run(
    cfg: &DavConfig,
    root_path: &Path,
    log_path: &Path,
    job: Option<&crate::jobs::JobToken>,
) -> Result<SyncReport, String> {
    check_job(job)?;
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
    // v0.11.61：MKCOL 失败必须立即显形——此前静默吞掉，随后 PROPFIND 404（远端根本没建上）
    // 让用户看到一条莫名其妙的报错（坚果云首同步实测）。
    {
        let mut acc = String::new();
        for seg in remote_dir.split('/') {
            check_job(job)?;
            if seg.is_empty() { continue; }
            if !acc.is_empty() { acc.push('/'); }
            acc.push_str(seg);
            match dav.mkcol(&acc) {
                Ok(()) => dav_log(log_path, &format!("MKCOL {acc} → ok/已存在")),
                Err(e) => {
                    dav_log(log_path, &format!("MKCOL {acc} → 失败：{e}"));
                    return Err(format!("创建远端目录 {acc} 失败（请检查 WebDAV 账号写权限与地址）：{e}"));
                }
            }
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
        check_job(job)?;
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

    for item in &items {
        check_job(job)?;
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
                check_job(job)?;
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
                check_job(job)?;
                std::fs::copy(&lpath, &conflict_path).map_err(|e| format!("留冲突副本失败：{e}"))?;
                let bytes = dav.get(&format!("{remote_dir}/{rel}"))
                    .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
                check_job(job)?;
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
    check_job(job)?;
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


// ---------- 方向同步（镜像）与应用设置同步 ----------

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum DirectionMode {
    Local,
    Remote,
}

impl DirectionMode {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "local" => Ok(Self::Local),
            "remote" => Ok(Self::Remote),
            _ => Err("同步方向无效：只支持 local 或 remote。".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
        }
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirectionPreview {
    mode: String,
    remote_dir: String,
    local_files: usize,
    remote_files: usize,
    uploads: Vec<String>,
    downloads: Vec<String>,
    delete_remote: Vec<String>,
    move_to_trash: Vec<String>,
    unchanged: usize,
    blocked: bool,
    block_reason: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DirectionReport {
    mode: String,
    pushed: Vec<String>,
    pulled: Vec<String>,
    deleted_remote: Vec<String>,
    moved_to_trash: Vec<String>,
    unchanged: usize,
    dirs_created: Vec<String>,
}

#[derive(Default)]
struct DirectionPlan {
    uploads: Vec<String>,
    downloads: Vec<String>,
    delete_remote: Vec<String>,
    move_to_trash: Vec<String>,
    unchanged: usize,
}

fn same_snapshot(
    rel: &str,
    state: &BTreeMap<String, FileState>,
    local: (i64, u64),
    remote: (i64, u64),
) -> bool {
    if local == remote {
        return true;
    }
    if local.1 != remote.1 {
        return false;
    }
    state.get(rel).map(|known| {
        known.local_mtime_ms == local.0
            && known.local_size == local.1
            && known.remote_mtime_ms == remote.0
            && known.remote_size == remote.1
    }).unwrap_or(false)
}

fn direction_plan(
    mode: DirectionMode,
    state: &BTreeMap<String, FileState>,
    local: &BTreeMap<String, (i64, u64)>,
    remote: &BTreeMap<String, (i64, u64)>,
) -> DirectionPlan {
    let mut rels = state.keys().chain(local.keys()).chain(remote.keys()).collect::<Vec<_>>();
    rels.sort();
    rels.dedup();
    let mut plan = DirectionPlan::default();
    for rel in rels {
        match (local.get(rel), remote.get(rel)) {
            (Some(&l), Some(&r)) => {
                if same_snapshot(rel, state, l, r) {
                    plan.unchanged += 1;
                } else {
                    match mode {
                        DirectionMode::Local => plan.uploads.push(rel.clone()),
                        DirectionMode::Remote => plan.downloads.push(rel.clone()),
                    }
                }
            }
            (Some(_), None) => match mode {
                DirectionMode::Local => plan.uploads.push(rel.clone()),
                DirectionMode::Remote => plan.move_to_trash.push(rel.clone()),
            },
            (None, Some(_)) => match mode {
                DirectionMode::Local => plan.delete_remote.push(rel.clone()),
                DirectionMode::Remote => plan.downloads.push(rel.clone()),
            },
            (None, None) => {}
        }
    }
    plan
}

fn deletion_block_reason(
    mode: DirectionMode,
    plan: &DirectionPlan,
    local_count: usize,
    remote_count: usize,
) -> Option<String> {
    let (deletions, target, target_name, action) = match mode {
        DirectionMode::Local => (plan.delete_remote.len(), remote_count, "远端", "删除"),
        DirectionMode::Remote => (plan.move_to_trash.len(), local_count, "本地", "移入回收站"),
    };
    if deletions > 0 && deletions.saturating_mul(2) > target {
        Some(format!(
            "本次将{action} {deletions} 个{target_name}文件，超过{target_name}文件总数 {target} 的 50%，已自动阻止。请检查项目和同步方向后再试。"
        ))
    } else {
        None
    }
}

fn collect_remote_allow_missing(
    dav: &DavClient,
    remote_dir: &str,
    allow_missing: bool,
) -> Result<BTreeMap<String, (i64, u64)>, String> {
    match collect_remote(dav, remote_dir) {
        Ok(files) => Ok(files),
        Err(error) if allow_missing && error.contains("HTTP 404") => Ok(BTreeMap::new()),
        Err(error) => Err(error),
    }
}

fn ensure_remote_path(dav: &DavClient, path: &str) -> Result<(), String> {
    let mut current = String::new();
    for segment in path.split('/').filter(|segment| !segment.is_empty()) {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(segment);
        dav.mkcol(&current)?;
    }
    Ok(())
}

fn ensure_remote_parent(dav: &DavClient, remote_dir: &str, rel: &str) -> Result<(), String> {
    if let Some(parent) = Path::new(rel).parent() {
        let parent = parent.to_string_lossy().replace('\\', "/");
        if !parent.is_empty() {
            ensure_remote_path(dav, &format!("{remote_dir}/{parent}"))?;
        }
    }
    Ok(())
}

fn project_remote_dir(root_path: &Path) -> String {
    let project_name = root_path
        .canonicalize()
        .ok()
        .and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "project".into());
    remote_dir_for(&project_name)
}

pub(crate) fn direction_preview_work(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
) -> Result<DirectionPreview, String> {
    cfg.ok()?;
    let mode = DirectionMode::parse(mode)?;
    let root_path = crate::proj_abs(root, ".")?;
    let remote_dir = project_remote_dir(&root_path);
    let dav = DavClient::new(cfg)?;
    let state = load_state(&root_path);
    let local = collect_local(&root_path)?;
    let remote = collect_remote_allow_missing(&dav, &remote_dir, mode == DirectionMode::Local)?;
    let plan = direction_plan(mode, &state.files, &local, &remote);
    let reason = deletion_block_reason(mode, &plan, local.len(), remote.len());
    Ok(DirectionPreview {
        mode: mode.as_str().into(),
        remote_dir,
        local_files: local.len(),
        remote_files: remote.len(),
        uploads: plan.uploads,
        downloads: plan.downloads,
        delete_remote: plan.delete_remote,
        move_to_trash: plan.move_to_trash,
        unchanged: plan.unchanged,
        blocked: reason.is_some(),
        block_reason: reason,
    })
}

fn save_direction_state(root: &Path, dav: &DavClient, remote_dir: &str) -> Result<(), String> {
    let local = collect_local(root)?;
    let remote = collect_remote(dav, remote_dir)?;
    let mut state = SyncState::default();
    for (rel, &(lm, ls)) in &local {
        if let Some(&(rm, rs)) = remote.get(rel) {
            state.files.insert(rel.clone(), FileState {
                local_mtime_ms: lm,
                local_size: ls,
                remote_mtime_ms: rm,
                remote_size: rs,
            });
        }
    }
    save_state(root, &state)
}

pub(crate) fn direction_execute_work(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
) -> Result<DirectionReport, String> {
    let preview = direction_preview_work(cfg, root, mode)?;
    // 删除比例超过 50% 只作为警告（blocked/blockReason 供 UI 提示），不再禁止：
    // 用户在预览面板确认后仍可执行。
    let mode = DirectionMode::parse(mode)?;
    let root_path = crate::proj_abs(root, ".")?;
    let log_path = root_path.join(".webdav.log");
    let dav = DavClient::new(cfg)?.with_log(&log_path);
    ensure_remote_path(&dav, &preview.remote_dir)?;

    let mut report = DirectionReport {
        mode: preview.mode.clone(),
        unchanged: preview.unchanged,
        ..DirectionReport::default()
    };

    if mode == DirectionMode::Local {
        for dir in collect_local_dirs(&root_path)? {
            let mut current = String::new();
            for segment in dir.split('/').filter(|segment| !segment.is_empty()) {
                if !current.is_empty() {
                    current.push('/');
                }
                current.push_str(segment);
                if dav.mkcol_created(&format!("{}/{current}", preview.remote_dir))? {
                    report.dirs_created.push(current.clone());
                }
            }
        }
    }

    for rel in &preview.uploads {
        let local_path = crate::proj_abs(root, rel)?;
        let bytes = std::fs::read(&local_path).map_err(|e| format!("读本地文件失败 {rel}: {e}"))?;
        ensure_remote_parent(&dav, &preview.remote_dir, rel)?;
        dav.put(&format!("{}/{rel}", preview.remote_dir), &bytes)
            .map_err(|e| format!("上传失败 {rel}: {e}"))?;
        dav_log(&log_path, &format!("  ↑ 方向同步上传 {rel}"));
        report.pushed.push(rel.clone());
    }
    for rel in &preview.downloads {
        let bytes = dav.get(&format!("{}/{rel}", preview.remote_dir))
            .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
        let local_path = crate::proj_abs(root, rel)?;
        if let Some(parent) = local_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建本地目录失败：{e}"))?;
        }
        std::fs::write(&local_path, bytes).map_err(|e| format!("写本地文件失败 {rel}: {e}"))?;
        dav_log(&log_path, &format!("  ↓ 方向同步拉取 {rel}"));
        report.pulled.push(rel.clone());
    }
    for rel in &preview.delete_remote {
        dav.delete(&format!("{}/{rel}", preview.remote_dir))?;
        dav_log(&log_path, &format!("  ✕ 方向同步删除远端 {rel}"));
        report.deleted_remote.push(rel.clone());
    }

    if !preview.move_to_trash.is_empty() {
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%.3f");
        let trash_dir = format!(".researchfusion/trash/{stamp}-{}", std::process::id());
        for rel in &preview.move_to_trash {
            let source = crate::proj_abs(root, rel)?;
            let trash_rel = format!("{trash_dir}/{rel}");
            let destination = crate::proj_abs(root, &trash_rel)?;
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建回收站目录失败：{e}"))?;
            }
            std::fs::rename(&source, &destination)
                .map_err(|e| format!("移入回收站失败 {rel}: {e}"))?;
            dav_log(&log_path, &format!("  ⇢ 移入回收站 {rel} → {trash_rel}"));
            report.moved_to_trash.push(format!("{rel} → {trash_rel}"));
        }
    }

    save_direction_state(&root_path, &dav, &preview.remote_dir)?;
    dav_log(
        &log_path,
        &format!(
            "方向同步完成（{}）：上传 {} / 拉取 {} / 删除远端 {} / 移入回收站 {} / 未变 {}",
            report.mode,
            report.pushed.len(),
            report.pulled.len(),
            report.deleted_remote.len(),
            report.moved_to_trash.len(),
            report.unchanged,
        ),
    );
    Ok(report)
}

// ---------- 同步前检查（只读）：本地较新 / 远端较新 / 双向修改 / 首次同步 ----------

/// FNV-1a 64：仅用于两端内容一致性比对，不做安全用途。
fn content_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// 同尺寸且至少一端变化时，超过此大小不再下载比对，直接按快照判定（避免大 PDF 反复拉取）。
const HASH_MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq)]
enum CheckStatus {
    InSync,
    LocalNewer,
    RemoteNewer,
    Conflict,
    LocalOnly,
    RemoteOnly,
    LocalMissing,
    RemoteMissing,
    Unknown,
}

/// 纯判定：基线 + 两端快照 (+ 可选的同内容证据) → 状态。便于单测。
fn classify(
    base: Option<&FileState>,
    local: Option<(i64, u64)>,
    remote: Option<(i64, u64)>,
    same_content: Option<bool>,
) -> CheckStatus {
    match (local, remote) {
        (Some(l), Some(r)) => match base {
            None => {
                if same_content == Some(true) {
                    CheckStatus::InSync
                } else {
                    CheckStatus::Unknown // 无基线：无法判断先后
                }
            }
            Some(b) => {
                let local_changed = b.local_mtime_ms != l.0 || b.local_size != l.1;
                let remote_changed = b.remote_mtime_ms != r.0 || b.remote_size != r.1;
                if !local_changed && !remote_changed {
                    return CheckStatus::InSync;
                }
                if same_content == Some(true) {
                    return CheckStatus::InSync; // 服务器改写 mtime 等噪声，内容其实一致
                }
                match (local_changed, remote_changed) {
                    (true, false) => CheckStatus::LocalNewer,
                    (false, true) => CheckStatus::RemoteNewer,
                    _ => CheckStatus::Conflict,
                }
            }
        },
        (Some(_), None) => {
            if base.is_some() {
                CheckStatus::RemoteMissing
            } else {
                CheckStatus::LocalOnly
            }
        }
        (None, Some(_)) => {
            if base.is_some() {
                CheckStatus::LocalMissing
            } else {
                CheckStatus::RemoteOnly
            }
        }
        (None, None) => CheckStatus::InSync,
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncCheckReport {
    pub remote_dir: String,
    /// 没有任何历史基线（第一次检查）
    pub first_sync: bool,
    pub baseline_files: usize,
    pub local_files: usize,
    pub remote_files: usize,
    /// 两端一致（含内容哈希相同、仅 mtime 漂移）
    pub in_sync: usize,
    /// 本地有修改、远端未变
    pub local_newer: Vec<String>,
    /// 远端有修改、本地未变
    pub remote_newer: Vec<String>,
    /// 两端都有修改（冲突，需人工处理）
    pub conflicts: Vec<String>,
    /// 本地新增（远端没有、无基线）
    pub local_only: Vec<String>,
    /// 远端新增（本地没有、无基线）
    pub remote_only: Vec<String>,
    /// 远端缺失（基线有、本地在）——删除未决，不自动传播
    pub remote_missing: Vec<String>,
    /// 本地缺失（基线有、远端在）——删除未决，不自动传播
    pub local_missing: Vec<String>,
    /// 首次同步且两端都有：无法判断先后
    pub unknown: Vec<String>,
    /// 为避免 mtime 噪声而实际下载比对的次数
    pub hashed: usize,
}

/// 检查的完整结果：给前端看的报告，加上做并发复核需要的两端快照。
struct CheckWork {
    report: SyncCheckReport,
    local: BTreeMap<String, (i64, u64)>,
    remote: BTreeMap<String, (i64, u64)>,
    in_sync: Vec<String>,
}

fn check_work(cfg: &DavConfig, root: &str) -> Result<CheckWork, String> {
    cfg.ok()?;
    let root_path = crate::proj_abs(root, ".")?;
    let remote_dir = project_remote_dir(&root_path);
    let dav = DavClient::new(cfg)?;
    let state = load_state(&root_path);
    let local = collect_local(&root_path)?;
    let remote = collect_remote_allow_missing(&dav, &remote_dir, true)?;
    let mut report = SyncCheckReport {
        remote_dir: remote_dir.clone(),
        first_sync: state.files.is_empty(),
        baseline_files: state.files.len(),
        local_files: local.len(),
        remote_files: remote.len(),
        ..SyncCheckReport::default()
    };
    let mut rels: Vec<&String> = state.files.keys().chain(local.keys()).chain(remote.keys()).collect();
    rels.sort();
    rels.dedup();
    let mut in_sync = Vec::new();
    for rel in rels {
        let l = local.get(rel).copied();
        let r = remote.get(rel).copied();
        let base = state.files.get(rel);
        // 模糊情形（有基线、两端都在、尺寸相同且至少一端变了）：下载远端比对内容，
        // 消除“服务器改写 mtime”造成的假变化；大文件跳过（按快照判定）。
        let mut same_content: Option<bool> = None;
        if let (Some(b), Some(&(_, ls)), Some(&(_, rs))) = (base, l.as_ref(), r.as_ref()) {
            let rc = b.remote_mtime_ms != r.as_ref().map(|x| x.0).unwrap_or(0)
                || b.remote_size != rs;
            // 仅远端有变化时才需要比对内容（本地变化时远端仍是基线内容，无需下载）
            if rc && ls == rs && ls <= HASH_MAX_BYTES {
                if let Ok(lb) = std::fs::read(root_path.join(rel)) {
                    if let Ok(rb) = dav.get(&format!("{remote_dir}/{rel}")) {
                        report.hashed += 1;
                        same_content = Some(content_hash(&lb) == content_hash(&rb));
                    }
                }
            }
        }
        match classify(base, l, r, same_content) {
            CheckStatus::InSync => {
                report.in_sync += 1;
                in_sync.push(rel.clone());
            }
            CheckStatus::LocalNewer => report.local_newer.push(rel.clone()),
            CheckStatus::RemoteNewer => report.remote_newer.push(rel.clone()),
            CheckStatus::Conflict => report.conflicts.push(rel.clone()),
            CheckStatus::LocalOnly => report.local_only.push(rel.clone()),
            CheckStatus::RemoteOnly => report.remote_only.push(rel.clone()),
            CheckStatus::RemoteMissing => report.remote_missing.push(rel.clone()),
            CheckStatus::LocalMissing => report.local_missing.push(rel.clone()),
            CheckStatus::Unknown => report.unknown.push(rel.clone()),
        }
    }
    Ok(CheckWork { report, local, remote, in_sync })
}

pub(crate) fn sync_check_work(cfg: &DavConfig, root: &str) -> Result<SyncCheckReport, String> {
    Ok(check_work(cfg, root)?.report)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncApplyReport {
    pub mode: String,
    pub pushed: Vec<String>,
    pub pulled: Vec<String>,
    /// 覆盖前备份到项目回收站的文件（本地路径或“远端/相对路径”）
    pub backed_up: Vec<String>,
    /// 冲突未处理（不自动覆盖）
    pub skipped_conflicts: Vec<String>,
    /// 一侧缺失未处理（删除不传播）
    pub skipped_missing: Vec<String>,
    /// 检查后被再次改动的文件（本轮跳过，不推进基线）
    pub skipped_changed: Vec<String>,
    /// 仍有未保存编辑内容、本轮不覆盖本地的文件
    pub skipped_dirty: Vec<String>,
    /// 逐文件失败信息（其余文件继续）
    pub errors: Vec<String>,
    /// 尚无共同基线，自动同步不会猜方向
    pub first_sync: bool,
    pub unchanged: usize,
}

/// 按检查结果做搬运（不删除任何文件）：
/// push / pull 是手动选择的方向（包含首次同步的 unknown）；auto 只处理无歧义的安全方向，
/// 首次同步、冲突、删除未决都不自动处理。覆盖本地前移入回收站，覆盖首次同步的远端前先备份远端内容。
/// hold_paths 是有未保存编辑的本地相对路径，本轮的 pull 不覆盖它们。
#[allow(dead_code)]
pub(crate) fn apply_check_work(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
) -> Result<SyncApplyReport, String> {
    apply_check_work_holds(cfg, root, mode, &[])
}

pub(crate) fn apply_check_work_holds(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
    hold_paths: &[String],
) -> Result<SyncApplyReport, String> {
    apply_check_work_holds_cancellable(cfg, root, mode, hold_paths, None)
}

pub(crate) fn apply_check_work_holds_cancellable(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
    hold_paths: &[String],
    job: Option<&crate::jobs::JobToken>,
) -> Result<SyncApplyReport, String> {
    cfg.ok()?;
    check_job(job)?;
    let (push, pull, auto) = match mode {
        "push" => (true, false, false),
        "pull" => (false, true, false),
        "auto" => (true, true, true),
        _ => return Err("检查同步方向无效：只支持 push、pull 或 auto。".into()),
    };
    let root_path = crate::proj_abs(root, ".")?;
    let log_path = root_path.join(".webdav.log");
    let dav = DavClient::new(cfg)?.with_log(&log_path);
    let checked = check_work(cfg, root)?;
    check_job(job)?;
    let check = checked.report;
    let mut report = SyncApplyReport {
        mode: mode.into(),
        unchanged: check.in_sync,
        first_sync: check.first_sync,
        skipped_conflicts: check.conflicts.clone(),
        skipped_missing: check
            .remote_missing
            .iter()
            .chain(check.local_missing.iter())
            .cloned()
            .collect(),
        ..SyncApplyReport::default()
    };
    // 第一次同步没有共同基线，两端都有时无法判断谁先谁后；自动模式绝不猜方向。
    if auto && check.first_sync {
        return Ok(report);
    }
    let unknown: std::collections::HashSet<String> = check.unknown.iter().cloned().collect();
    let mut push_files: Vec<String> = if push {
        let mut v: Vec<String> = check
            .local_newer
            .iter()
            .chain(check.local_only.iter())
            .cloned()
            .collect();
        if !auto {
            v.extend(check.unknown.iter().cloned());
        }
        v
    } else {
        Vec::new()
    };
    let mut pull_files: Vec<String> = if pull {
        let mut v: Vec<String> = check
            .remote_newer
            .iter()
            .chain(check.remote_only.iter())
            .cloned()
            .collect();
        if !auto {
            v.extend(check.unknown.iter().cloned());
        }
        v
    } else {
        Vec::new()
    };
    if !push_files.is_empty() || !pull_files.is_empty() {
        check_job(job)?;
        ensure_remote_path(&dav, &check.remote_dir)?;
    }

    // 写前复核：检查之后本地或远端又有变化时，跳过该文件而不是覆盖/上传旧内容。
    let local_now = collect_local(&root_path)?;
    let remote_now = collect_remote_allow_missing(&dav, &check.remote_dir, true)?;
    check_job(job)?;
    let mut ok_push = Vec::new();
    let mut ok_pull = Vec::new();
    push_files.retain(|rel| {
        if checked.local.get(rel) != local_now.get(rel) || checked.remote.get(rel) != remote_now.get(rel) {
            report.skipped_changed.push(rel.clone());
            false
        } else {
            true
        }
    });
    pull_files.retain(|rel| {
        if hold_paths.iter().any(|p| p.trim_start_matches('/') == rel.as_str()) {
            report.skipped_dirty.push(rel.clone());
            return false;
        }
        if checked.local.get(rel) != local_now.get(rel) || checked.remote.get(rel) != remote_now.get(rel) {
            report.skipped_changed.push(rel.clone());
            false
        } else {
            true
        }
    });

    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S%.3f").to_string();
    let trash_base = format!(".researchfusion/trash/{stamp}-{}", std::process::id());
    let tmp_dir = root_path.join(".researchfusion/tmp");
    check_job(job)?;
    std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    for rel in &push_files {
        check_job(job)?;
        let result = (|| -> Result<(), String> {
            let bytes = std::fs::read(root_path.join(rel))
                .map_err(|e| format!("读本地文件失败 {rel}: {e}"))?;
            // 首次同步且远端已有同名内容：先备份远端，再覆盖
            if unknown.contains(rel) {
                if let Ok(old) = dav.get(&format!("{}/{rel}", check.remote_dir)) {
                    let dest_rel = format!("{trash_base}/remote/{rel}");
                    let dest = root_path.join(&dest_rel);
                    if let Some(parent) = dest.parent() {
                        std::fs::create_dir_all(parent)
                            .map_err(|e| format!("创建回收站目录失败：{e}"))?;
                    }
                    std::fs::write(&dest, &old)
                        .map_err(|e| format!("备份远端文件失败 {rel}: {e}"))?;
                    report.backed_up.push(format!("远端 {rel} → {dest_rel}"));
                }
            }
            ensure_remote_parent(&dav, &check.remote_dir, rel)?;
            check_job(job)?;
            dav.put(&format!("{}/{rel}", check.remote_dir), &bytes)
                .map_err(|e| format!("上传失败 {rel}: {e}"))?;
            dav_log(&log_path, &format!("  ↑ 检查同步上传 {rel}"));
            Ok(())
        })();
        match result {
            Ok(()) => {
                report.pushed.push(rel.clone());
                ok_push.push(rel.clone());
            }
            Err(e) => report.errors.push(e),
        }
    }
    for rel in &pull_files {
        check_job(job)?;
        let result = (|| -> Result<(), String> {
            let bytes = dav.get(&format!("{}/{rel}", check.remote_dir))
                .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
            check_job(job)?;
            let target = root_path.join(rel);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("建本地目录失败：{e}"))?;
            }
            // 先写临时文件，确认未取消后才移走旧文件，避免取消留下缺失的目标文件。
            let tmp = tmp_dir.join(format!("{}-{}", std::process::id(), rel.replace('/', "_")));
            std::fs::write(&tmp, &bytes).map_err(|e| format!("写临时文件失败 {rel}: {e}"))?;
            check_job(job)?;
            if target.is_file() {
                let dest_rel = format!("{trash_base}/{rel}");
                let dest = root_path.join(&dest_rel);
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("创建回收站目录失败：{e}"))?;
                }
                std::fs::rename(&target, &dest)
                    .map_err(|e| format!("备份本地文件失败 {rel}: {e}"))?;
                report.backed_up.push(format!("本地 {rel} → {dest_rel}"));
            }
            std::fs::rename(&tmp, &target).map_err(|e| format!("写本地文件失败 {rel}: {e}"))?;
            dav_log(&log_path, &format!("  ↓ 检查同步拉取 {rel}"));
            Ok(())
        })();
        match result {
            Ok(()) => {
                report.pulled.push(rel.clone());
                ok_pull.push(rel.clone());
            }
            Err(e) => report.errors.push(e),
        }
    }

    // 逐文件推进基线：只有本轮确认一致/成功搬运的文件才写入新快照；
    // 冲突、删除未决、跳过与失败的文件保留旧基线，下一轮仍会被报告。
    let mut state = load_state(&root_path);
    let post = match (
        collect_local(&root_path),
        collect_remote_allow_missing(&dav, &check.remote_dir, true),
    ) {
        (Ok(l), Ok(r)) => Some((l, r)),
        (e, r) => {
            report.errors.push(format!("刷新同步基线失败：{}", e.err().or(r.err()).unwrap_or_default()));
            None
        }
    };
    if let Some((local_post, remote_post)) = &post {
        let apply_baseline = |rel: &String, state: &mut SyncState| {
            if let (Some(&(lm, ls)), Some(&(rm, rs))) = (local_post.get(rel), remote_post.get(rel)) {
                state.files.insert(rel.clone(), FileState {
                    local_mtime_ms: lm,
                    local_size: ls,
                    remote_mtime_ms: rm,
                    remote_size: rs,
                });
            }
        };
        for rel in &ok_push {
            apply_baseline(rel, &mut state);
        }
        for rel in &ok_pull {
            apply_baseline(rel, &mut state);
        }
        for rel in &checked.in_sync {
            // 若在写前复核之后又变了，不推进该文件基线（下一轮重新分类）。
            if checked.local.get(rel) == local_post.get(rel) && checked.remote.get(rel) == remote_post.get(rel) {
                apply_baseline(rel, &mut state);
            } else {
                report.skipped_changed.push(rel.clone());
            }
        }
    }
    report.skipped_changed.sort();
    report.skipped_changed.dedup();
    check_job(job)?;
    save_state(&root_path, &state)?;
    Ok(report)
}
const SETTINGS_REMOTE_DIR: &str = "ResearchFusion/.settings";
const SETTINGS_REMOTE_FILE: &str = "ResearchFusion/.settings/app-settings.json";

// ---------- 云端有而本地没有的项目 ----------

/// WebDAV `ResearchFusion/` 下的项目目录名：只取一级目录，排除隐藏目录（含 .settings）。
fn remote_project_names(entries: &[crate::dav::DavEntry]) -> Vec<String> {
    let mut names = entries
        .iter()
        .filter(|entry| entry.is_dir)
        .map(|entry| entry.href.trim_matches('/').to_string())
        .filter(|name| !name.is_empty() && !name.starts_with('.') && !name.contains('/') && name != "ResearchFusion")
        .collect::<Vec<_>>();
    names.sort();
    names.dedup();
    names
}

pub(crate) fn remote_projects_work(cfg: &DavConfig) -> Result<Vec<String>, String> {
    cfg.ok()?;
    let dav = DavClient::new(cfg)?;
    match dav.propfind("ResearchFusion") {
        Ok(entries) => Ok(remote_project_names(&entries)),
        // 远端还没有 ResearchFusion 目录 = 远端没有任何项目
        Err(error) if error.contains("HTTP 404") => Ok(Vec::new()),
        Err(error) => Err(format!("读取远端项目列表失败：{error}")),
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    root: String,
    name: String,
    pulled: Vec<String>,
    dirs: Vec<String>,
}

/// 远端相对路径必须落在项目目录内（服务器返回的 href 不可信）。
fn safe_rel(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.starts_with('/')
        && rel.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// 远端目录树：文件 rel → (mtime_ms, size) 与目录 rel 列表（含空目录）。
fn collect_remote_tree(
    dav: &DavClient,
    remote_dir: &str,
) -> Result<(BTreeMap<String, (i64, u64)>, Vec<String>), String> {
    let mut files = BTreeMap::new();
    let mut dirs = Vec::new();
    fn walk(
        dav: &DavClient,
        dir: &str,
        prefix: &str,
        files: &mut BTreeMap<String, (i64, u64)>,
        dirs: &mut Vec<String>,
    ) -> Result<(), String> {
        for ent in dav.propfind(dir)? {
            let rel = format!("{prefix}{}", ent.href);
            if !safe_rel(&rel) || excluded(&rel) {
                continue;
            }
            if ent.is_dir {
                dirs.push(rel.clone());
                walk(dav, &format!("{}/{}", dir.trim_matches('/'), ent.href), &format!("{rel}/"), files, dirs)?;
            } else {
                files.insert(rel, (ent.mtime_ms, ent.size));
            }
        }
        Ok(())
    }
    walk(dav, remote_dir, "", &mut files, &mut dirs)?;
    dirs.sort();
    Ok((files, dirs))
}

/// 把远端项目整包下载到 <parent>/<name>，并写好同步状态（之后与普通项目一样可双向同步）。
pub(crate) fn import_remote_project_work(cfg: &DavConfig, name: &str, parent: &str) -> Result<ImportReport, String> {
    cfg.ok()?;
    let name = name.trim();
    if name.is_empty() || name.starts_with('.') || name.contains('/') || name.contains('\\') {
        return Err("远端项目名无效。".into());
    }
    let parent_path = PathBuf::from(parent);
    if !parent_path.is_dir() {
        return Err(format!("保存位置不存在：{parent}"));
    }
    let root_path = parent_path.join(name);
    if root_path.exists() {
        return Err(format!("本地已存在同名目录：{}", root_path.display()));
    }
    let remote_dir = remote_dir_for(name);
    let dav = DavClient::new(cfg)?;
    let (files, dirs) = collect_remote_tree(&dav, &remote_dir)
        .map_err(|e| format!("读取远端项目 {name} 失败：{e}"))?;

    std::fs::create_dir_all(&root_path).map_err(|e| format!("创建本地项目目录失败：{e}"))?;
    let mut report = ImportReport {
        root: root_path.to_string_lossy().into_owned(),
        name: name.to_string(),
        ..ImportReport::default()
    };
    let downloaded = (|| -> Result<(), String> {
        for dir in &dirs {
            std::fs::create_dir_all(root_path.join(dir))
                .map_err(|e| format!("创建本地目录失败 {dir}：{e}"))?;
            report.dirs.push(dir.clone());
        }
        for rel in files.keys() {
            let bytes = dav
                .get(&format!("{remote_dir}/{rel}"))
                .map_err(|e| format!("拉取失败 {rel}: {e}"))?;
            let local = root_path.join(rel);
            if let Some(dir) = local.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("创建本地目录失败 {rel}：{e}"))?;
            }
            std::fs::write(&local, bytes).map_err(|e| format!("写本地文件失败 {rel}: {e}"))?;
            report.pulled.push(rel.clone());
        }
        save_direction_state(&root_path, &dav, &remote_dir)
    })();
    if let Err(error) = downloaded {
        // 半成品目录是本次新建的，失败就整体清掉，避免留下一个残缺项目
        let _ = std::fs::remove_dir_all(&root_path);
        return Err(error);
    }
    Ok(report)
}

fn settings_schema_version() -> u32 { 1 }
fn settings_default_appearance() -> String { "system".into() }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncedSettings {
    #[serde(default = "settings_schema_version")]
    schema_version: u32,
    #[serde(default = "settings_default_appearance")]
    appearance: String,
    #[serde(default)]
    oxr_url: String,
    #[serde(default)]
    oxr_api_key: String,
    #[serde(default)]
    zotero_user_id: String,
    #[serde(default)]
    zotero_api_key: String,
    #[serde(default)]
    llm_base_url: String,
    #[serde(default)]
    llm_model: String,
    #[serde(default)]
    llm_api_key: String,
    #[serde(default)]
    cse_cx: String,
    #[serde(default)]
    cse_api_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pdf_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    handwriting_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paddle_api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paddle_api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    llm_audit_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    llm_audit_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    embedding_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    embedding_api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_model: Option<String>,
}

impl SyncedSettings {
    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err(format!("不支持的应用设置版本：{}", self.schema_version));
        }
        if !["system", "light", "dark"].contains(&self.appearance.as_str()) {
            return Err("外观设置无效，只支持 system、light 或 dark。".into());
        }
        let base = [
            &self.oxr_url, &self.oxr_api_key, &self.zotero_user_id, &self.zotero_api_key,
            &self.llm_base_url, &self.llm_model, &self.llm_api_key, &self.cse_cx, &self.cse_api_key,
        ];
        let extra = [
            self.pdf_engine.as_deref().unwrap_or(""),
            self.handwriting_engine.as_deref().unwrap_or(""),
            self.paddle_api_url.as_deref().unwrap_or(""),
            self.paddle_api_key.as_deref().unwrap_or(""),
            self.llm_audit_model.as_deref().unwrap_or(""),
            self.embedding_model.as_deref().unwrap_or(""),
            self.embedding_api_key.as_deref().unwrap_or(""),
            self.image_base_url.as_deref().unwrap_or(""),
            self.image_api_key.as_deref().unwrap_or(""),
            self.image_model.as_deref().unwrap_or(""),
        ];
        if base.iter().any(|value| value.len() > 16 * 1024) || extra.iter().any(|value| value.len() > 16 * 1024) {
            return Err("设置字段过长，已拒绝同步。".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsReceipt {
    path: String,
    bytes: usize,
}

pub(crate) fn settings_upload_work(cfg: &DavConfig, settings_json: &str) -> Result<SettingsReceipt, String> {
    if settings_json.len() > 256 * 1024 {
        return Err("设置文件超过 256 KB，已拒绝上传。".into());
    }
    // 反序列化到固定结构再序列化：WebDAV 凭据等未知字段不会进入远端文件。
    let settings: SyncedSettings = serde_json::from_str(settings_json)
        .map_err(|e| format!("应用设置 JSON 无效：{e}"))?;
    settings.validate()?;
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| format!("设置编码失败：{e}"))?;
    let dav = DavClient::new(cfg)?;
    ensure_remote_path(&dav, SETTINGS_REMOTE_DIR)?;
    dav.put(SETTINGS_REMOTE_FILE, &bytes)?;
    Ok(SettingsReceipt { path: SETTINGS_REMOTE_FILE.into(), bytes: bytes.len() })
}

pub(crate) fn settings_download_work(cfg: &DavConfig) -> Result<serde_json::Value, String> {
    let dav = DavClient::new(cfg)?;
    let bytes = dav.get(SETTINGS_REMOTE_FILE)
        .map_err(|e| format!("读取远端设置失败（可能尚未推送过设置）：{e}"))?;
    if bytes.len() > 256 * 1024 {
        return Err("远端设置文件超过 256 KB，已拒绝读取。".into());
    }
    let settings: SyncedSettings = serde_json::from_slice(&bytes)
        .map_err(|e| format!("远端应用设置无效：{e}"))?;
    settings.validate()?;
    Ok(serde_json::json!({
        "path": SETTINGS_REMOTE_FILE,
        "settings": settings,
    }))
}

#[tauri::command]
pub async fn dav_sync_direction_preview(
    root: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
    mode: String,
) -> Result<DirectionPreview, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || direction_preview_work(&cfg, &root, &mode))
        .await
        .map_err(|e| format!("同步预览任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_sync_direction(
    root: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
    mode: String,
) -> Result<DirectionReport, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || direction_execute_work(&cfg, &root, &mode))
        .await
        .map_err(|e| format!("方向同步任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_settings_upload(
    settings_json: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<SettingsReceipt, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || settings_upload_work(&cfg, &settings_json))
        .await
        .map_err(|e| format!("设置上传任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_settings_download(
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<serde_json::Value, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || settings_download_work(&cfg))
        .await
        .map_err(|e| format!("设置拉取任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_remote_projects(
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<Vec<String>, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || remote_projects_work(&cfg))
        .await
        .map_err(|e| format!("读取远端项目任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_import_remote_project(
    name: String,
    parent: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<ImportReport, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || import_remote_project_work(&cfg, &name, &parent))
        .await
        .map_err(|e| format!("下载远端项目任务异常：{e}"))?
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
    // v0.13.3：同步也是长任务，写入统一 TaskRegistry（同一项目并发同步/60s 冷却由此兜底）。
    let job = crate::jobs::begin(&root, "sync", &root, "dav-sync")?;
    crate::jobs::update(&job, "syncing", 0, 0, "WebDAV 同步中");
    let worker_job = job.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        crate::jobs::start(&worker_job)?;
        dav_sync_work(&cfg, &root, Some(&worker_job))
    })
        .await
        .map_err(|e| format!("同步任务异常：{e}"));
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

#[tauri::command]
pub async fn dav_sync_check(
    root: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
) -> Result<SyncCheckReport, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    tauri::async_runtime::spawn_blocking(move || sync_check_work(&cfg, &root))
        .await
        .map_err(|e| format!("同步检查任务异常：{e}"))?
}

#[tauri::command]
pub async fn dav_sync_apply(
    root: String,
    mode: String,
    webdav_url: String,
    webdav_user: String,
    webdav_pass: String,
    hold_paths: Option<Vec<String>>,
) -> Result<SyncApplyReport, String> {
    let cfg = DavConfig { url: webdav_url, user: webdav_user, pass: webdav_pass };
    let holds = hold_paths.unwrap_or_default();
    let job = crate::jobs::begin(&root, "sync", &root, "dav-sync-apply")?;
    crate::jobs::update(&job, "applying", 0, 0, "执行同步决定");
    let worker_job = job.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        crate::jobs::start(&worker_job)?;
        apply_check_work_holds_cancellable(&cfg, &root, &mode, &holds, Some(&worker_job))
    })
        .await
        .map_err(|e| format!("同步执行任务异常：{e}"));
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

// ---------- 测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    fn st(lm: i64, ls: u64, rm: i64, rs: u64) -> FileState {
        FileState { local_mtime_ms: lm, local_size: ls, remote_mtime_ms: rm, remote_size: rs }
    }

    #[test]
    fn classify_check_states() {
        let base = st(10, 100, 20, 100);
        assert_eq!(classify(None, Some((1, 50)), Some((2, 50)), None), CheckStatus::Unknown);
        assert_eq!(classify(None, Some((1, 50)), Some((2, 50)), Some(true)), CheckStatus::InSync);
        assert_eq!(classify(Some(&base), Some((10, 100)), Some((20, 100)), None), CheckStatus::InSync);
        assert_eq!(classify(Some(&base), Some((11, 100)), Some((20, 100)), None), CheckStatus::LocalNewer);
        assert_eq!(classify(Some(&base), Some((10, 100)), Some((21, 100)), None), CheckStatus::RemoteNewer);
        assert_eq!(classify(Some(&base), Some((11, 100)), Some((21, 100)), None), CheckStatus::Conflict);
        assert_eq!(classify(Some(&base), Some((11, 100)), Some((21, 100)), Some(true)), CheckStatus::InSync);
        assert_eq!(classify(None, Some((1, 10)), None, None), CheckStatus::LocalOnly);
        assert_eq!(classify(None, None, Some((1, 10)), None), CheckStatus::RemoteOnly);
        assert_eq!(classify(Some(&base), Some((10, 100)), None, None), CheckStatus::RemoteMissing);
        assert_eq!(classify(Some(&base), None, Some((20, 100)), None), CheckStatus::LocalMissing);
    }

    #[test]
    fn content_hash_is_stable_and_sensitive() {
        assert_eq!(content_hash(b"hello"), content_hash(b"hello"));
        assert_ne!(content_hash(b"hello"), content_hash(b"hellp"));
        assert_eq!(content_hash(b"").len(), 16);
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
    fn direction_local_mirrors_and_protects_deletes() {
        let state = BTreeMap::from([("same.md".into(), st(1, 10, 1, 10))]);
        let local = BTreeMap::from([
            ("same.md".into(), (1, 10)),
            ("changed.md".into(), (2, 20)),
            ("new.md".into(), (3, 30)),
        ]);
        let remote = BTreeMap::from([
            ("same.md".into(), (1, 10)),
            ("changed.md".into(), (1, 10)),
            ("remote-only.md".into(), (4, 40)),
        ]);
        let plan = direction_plan(DirectionMode::Local, &state, &local, &remote);
        assert_eq!(plan.uploads, ["changed.md", "new.md"]);
        assert_eq!(plan.delete_remote, ["remote-only.md"]);
        assert!(plan.downloads.is_empty());
        assert!(plan.move_to_trash.is_empty());
        assert_eq!(plan.unchanged, 1);
        assert!(deletion_block_reason(DirectionMode::Local, &plan, local.len(), remote.len()).is_none());
    }

    #[test]
    fn direction_remote_mirrors_and_moves_local_extras_to_trash() {
        let local = BTreeMap::from([
            ("changed.md".into(), (1, 10)),
            ("local-only.md".into(), (2, 20)),
        ]);
        let remote = BTreeMap::from([
            ("changed.md".into(), (3, 30)),
            ("remote-only.md".into(), (4, 40)),
        ]);
        let plan = direction_plan(DirectionMode::Remote, &BTreeMap::new(), &local, &remote);
        assert_eq!(plan.downloads, ["changed.md", "remote-only.md"]);
        assert_eq!(plan.move_to_trash, ["local-only.md"]);
        assert!(plan.uploads.is_empty());
        assert!(plan.delete_remote.is_empty());
    }

    #[test]
    fn direction_deletion_guard_blocks_over_half_and_empty_authority() {
        let local = BTreeMap::from([
            ("a".into(), (1, 1)),
            ("b".into(), (1, 1)),
            ("c".into(), (1, 1)),
            ("d".into(), (1, 1)),
        ]);
        let mut remote = BTreeMap::new();
        for name in ["a", "b", "c", "d", "r1", "r2", "r3", "r4"] {
            remote.insert(name.into(), (1, 1));
        }
        let plan = direction_plan(DirectionMode::Local, &BTreeMap::new(), &local, &remote);
        assert!(deletion_block_reason(DirectionMode::Local, &plan, local.len(), remote.len()).is_none());
        remote.insert("r5".into(), (1, 1));
        let plan = direction_plan(DirectionMode::Local, &BTreeMap::new(), &local, &remote);
        assert!(deletion_block_reason(DirectionMode::Local, &plan, local.len(), remote.len()).is_some());
        let empty = DirectionPlan { move_to_trash: vec!["only.md".into()], ..DirectionPlan::default() };
        assert!(deletion_block_reason(DirectionMode::Remote, &empty, 1, 1).is_some());
    }

    #[test]
    fn synced_settings_drops_webdav_credentials_and_keeps_ocr_llm() {
        let raw = serde_json::json!({
            "schemaVersion": 1,
            "appearance": "dark",
            "oxrUrl": "https://somark.cn",
            "oxrApiKey": "oxr-secret",
            "llmBaseUrl": "https://example.com/v1",
            "llmModel": "model",
            "llmApiKey": "llm-secret",
            "pdfEngine": "oxr",
            "handwritingEngine": "paddleocr",
            "paddleApiKey": "paddle-secret",
            "webdavUrl": "https://must-not-sync.example",
            "webdavUser": "must-not-sync-user",
            "webdavPass": "must-not-sync-pass"
        }).to_string();
        let settings: SyncedSettings = serde_json::from_str(&raw).unwrap();
        settings.validate().unwrap();
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(!encoded.contains("webdav"));
        assert!(!encoded.contains("must-not-sync"));
        assert!(encoded.contains("oxr-secret"));
        assert!(encoded.contains("llm-secret"));
        assert!(encoded.contains("paddle-secret"));
    }

    #[test]
    fn remote_project_names_only_lists_top_level_dirs() {
        let entries = vec![
            crate::dav::DavEntry { href: "ProjA".into(), is_dir: true, size: 0, mtime_ms: 0 },
            crate::dav::DavEntry { href: "ProjB/".into(), is_dir: true, size: 0, mtime_ms: 0 },
            crate::dav::DavEntry { href: ".settings".into(), is_dir: true, size: 0, mtime_ms: 0 },
            crate::dav::DavEntry { href: "ResearchFusion".into(), is_dir: true, size: 0, mtime_ms: 0 },
            crate::dav::DavEntry { href: "ProjA/notes".into(), is_dir: true, size: 0, mtime_ms: 0 },
            crate::dav::DavEntry { href: "loose.md".into(), is_dir: false, size: 1, mtime_ms: 0 },
            crate::dav::DavEntry { href: "ProjA".into(), is_dir: true, size: 0, mtime_ms: 0 },
        ];
        assert_eq!(remote_project_names(&entries), ["ProjA", "ProjB"]);
    }

    #[test]
    fn safe_rel_rejects_escapes() {
        assert!(safe_rel("notes/a.md"));
        assert!(!safe_rel("../evil"));
        assert!(!safe_rel("/abs"));
        assert!(!safe_rel("a//b"));
        assert!(!safe_rel(""));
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
