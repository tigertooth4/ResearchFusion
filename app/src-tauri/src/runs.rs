//! 研究运行账本（Run Ledger）。
//!
//! 每次 CAS 执行、Proof Audit、笔记起草、研究复盘等长任务在 `.researchfusion/runs/<id>.json`
//! 留下一条可追溯记录（时间、来源、状态、摘要、产物、模型/内核、父运行）。
//! 放在 `.researchfusion/`（本机派生，不进 git / WebDAV），避免多端同步冲突；
//! 对话/笔记可通过 `[文本](run:<id>)` 引用某次运行，渲染为可点击的运行卡片。
//!
//! 全部为纯文件操作（无 Tauri 依赖），可被桌面命令与 iOS 共享模块复用。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const RUNS_DIR: &str = ".researchfusion/runs";
const MAX_RUNS: usize = 500;
const SUMMARY_CHARS: usize = 280;

static NEXT: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub id: String,
    /// cas | proof-audit | note-draft | review | ocr | convert | ...
    pub kind: String,
    pub title: String,
    /// running | done | error | cancelled
    pub state: String,
    /// 毫秒时间戳
    pub created: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub rel: String,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub code_hash: String,
    #[serde(default)]
    pub exec_key: String,
    #[serde(default)]
    pub artifact_dir: String,
    #[serde(default)]
    pub artifacts: Vec<String>,
    /// 输出/结论摘要（截断），不用重复存大段全文。
    #[serde(default)]
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 父运行（例如同一 CAS 块历史运行、复盘依据的运行）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub meta: serde_json::Value,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn new_id() -> String {
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    format!(
        "run-{}-{:x}-{:x}",
        chrono::Utc::now().timestamp_millis(),
        std::process::id(),
        n
    )
}

/// 运行 id 只允许文件安全字符（渲染/校验引用时也会检查）。
/// 输入短哈希（sha256 前 16 hex），用于代码/参数溯源而不存大段原文。
pub fn short_hash(s: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let full = format!("{:x}", h.finalize());
    full[..16].to_string()
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn runs_dir(root: &str) -> PathBuf {
    Path::new(root).join(RUNS_DIR)
}

fn record_path(root: &str, id: &str) -> PathBuf {
    runs_dir(root).join(format!("{id}.json"))
}

fn clip(s: &str, max: usize) -> String {
    let one = s.replace('\r', "").split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= max {
        return one;
    }
    let mut out: String = one.chars().take(max).collect();
    out.push('…');
    out
}

pub fn save(root: &str, rec: &RunRecord) -> Result<(), String> {
    if !valid_id(&rec.id) {
        return Err(format!("非法运行 id：{}", rec.id));
    }
    let dir = runs_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建运行账本目录失败：{e}"))?;
    let path = record_path(root, &rec.id);
    let text = serde_json::to_string_pretty(rec).map_err(|e| format!("序列化运行记录失败：{e}"))?;
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&tmp, text).map_err(|e| format!("写运行记录失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("落盘运行记录失败：{e}")
    })
}

/// 开始一条运行记录（`state = running`）。磁盘失败不打断主任务，只返回内存记录。
pub fn start(root: &str, kind: &str, title: &str, rel: &str) -> RunRecord {
    let rec = RunRecord {
        id: new_id(),
        kind: kind.to_string(),
        title: clip(title, 120),
        state: "running".to_string(),
        created: now_ms(),
        finished: None,
        duration_ms: None,
        rel: rel.to_string(),
        lang: String::new(),
        code_hash: String::new(),
        exec_key: String::new(),
        artifact_dir: String::new(),
        artifacts: Vec::new(),
        summary: String::new(),
        model: None,
        parent_id: None,
        meta: serde_json::Value::Null,
    };
    let _ = save(root, &rec);
    prune(root, MAX_RUNS);
    rec
}

/// 结束一条运行记录并落盘（best-effort，不返回错误以免掩盖主任务结果）。
pub fn finish(root: &str, rec: &mut RunRecord, state: &str, summary: &str) {
    let end = now_ms();
    rec.state = state.to_string();
    rec.finished = Some(end);
    rec.duration_ms = Some((end - rec.created).max(0) as u64);
    rec.summary = clip(summary, SUMMARY_CHARS);
    let _ = save(root, rec);
}

/// 把某个项目相对路径的产物复制进 `.researchfusion/runs/<run_id>/`，返回归档后的相对路径。
/// 用于保留历史运行的图像/代码产物（CAS 目录会被下一次运行清空覆盖）。
pub fn archive_artifact(root: &str, run_id: &str, artifact_rel: &str) -> Option<String> {
    if !valid_id(run_id) {
        return None;
    }
    let rel_path = Path::new(artifact_rel);
    if rel_path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir))
    {
        return None;
    }
    let name = rel_path.file_name()?.to_str()?;
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return None;
    }
    let src = Path::new(root).join(rel_path);
    if !src.is_file() {
        return None;
    }
    let dst_dir = runs_dir(root).join(run_id);
    fs::create_dir_all(&dst_dir).ok()?;
    let dst = dst_dir.join(name);
    fs::copy(&src, &dst).ok()?;
    Some(format!("{RUNS_DIR}/{run_id}/{name}"))
}

/// 读取单条运行记录。
pub fn get(root: &str, id: &str) -> Option<RunRecord> {
    if !valid_id(id) {
        return None;
    }
    let text = fs::read_to_string(record_path(root, id)).ok()?;
    serde_json::from_str(&text).ok()
}

/// 最近运行列表（按创建时间倒序）。
pub fn list(root: &str, limit: usize) -> Vec<RunRecord> {
    let dir = runs_dir(root);
    let Ok(rd) = fs::read_dir(&dir) else { return Vec::new() };
    let mut out: Vec<RunRecord> = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        if let Ok(rec) = serde_json::from_str::<RunRecord>(&text) {
            out.push(rec);
        }
    }
    out.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| b.id.cmp(&a.id)));
    out.truncate(limit.max(1));
    out
}

/// 只保留最近 `max` 条记录，清掉更旧的（以及残留的临时文件）。
pub fn prune(root: &str, max: usize) {
    let dir = runs_dir(root);
    let Ok(rd) = fs::read_dir(&dir) else { return };
    let mut files: Vec<(i64, PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if name.contains(".json.tmp-") {
            let _ = fs::remove_file(&p);
            continue;
        }
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let created = fs::metadata(&p)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        files.push((created, p));
    }
    if files.len() <= max {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    let kept_ids: std::collections::HashSet<String> = files
        .iter()
        .take(max)
        .filter_map(|(_, p)| p.file_stem().and_then(|s| s.to_str()).map(str::to_string))
        .collect();
    for (_, p) in files.into_iter().skip(max) {
        let _ = fs::remove_file(&p);
    }
    // 清理已被淘汰运行的归档产物目录（.researchfusion/runs/<id>/）
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                let name = e.file_name().to_string_lossy().to_string();
                if !kept_ids.contains(&name) {
                    let _ = fs::remove_dir_all(&p);
                }
            }
        }
    }
}

/// 文本里 `[label](run:<id>)` 形式的运行引用 → 校验存在性；
/// 找不到的记录改写为 `label（运行记录缺失：<id>）` 并返回缺失 id 列表。
pub fn validate_run_links(root: &str, text: &str) -> (String, Vec<String>) {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut missing: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut seg_start = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'[' {
            if let Some(close_rel) = text[i + 1..].find(']') {
                let close = i + 1 + close_rel;
                if text[close + 1..].starts_with("(run:") {
                    if let Some(rp) = text[close + 6..].find(')') {
                        let id = &text[close + 6..close + 6 + rp];
                        let label = &text[i + 1..close];
                        let next = close + 6 + rp + 1;
                        if valid_id(id) && get(root, id).is_some() {
                            i = next;
                            continue;
                        }
                        out.push_str(&text[seg_start..i]);
                        out.push_str(label);
                        out.push_str(&format!("（运行记录缺失：{id}）"));
                        if !missing.iter().any(|m| m == id) {
                            missing.push(id.to_string());
                        }
                        i = next;
                        seg_start = next;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out.push_str(&text[seg_start..]);
    (out, missing)
}

/// 给 AI 提示用的近期运行摘要（每行一条，含 run id 供引用）。
pub fn recent_brief(root: &str, limit: usize) -> String {
    let runs = list(root, limit);
    if runs.is_empty() {
        return "（暂无运行记录）".to_string();
    }
    let mut out = String::new();
    for r in runs {
        let rel = if r.rel.is_empty() { String::new() } else { format!(" · {}", r.rel) };
        let lang = if r.lang.is_empty() { String::new() } else { format!(" · {}", r.lang) };
        let sum = if r.summary.is_empty() { String::new() } else { format!(" — {}", clip(&r.summary, 120)) };
        let state = format_state(&r.state);
        let art = if r.artifacts.is_empty() {
            String::new()
        } else {
            format!(" · 产物 {}", r.artifacts.len())
        };
        out.push_str(&format!(
            "- {} · {}{}{} · {} · {}{}{}\n",
            r.id, r.kind, lang, rel, state, r.title, art, sum
        ));
    }
    out
}

fn format_state(s: &str) -> &str {
    match s {
        "done" => "成功",
        "error" => "失败",
        "cancelled" => "已取消",
        "running" => "运行中",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "rf-runs-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = fs::create_dir_all(&dir);
        dir.to_string_lossy().into_owned()
    }

    #[test]
    fn start_finish_list_and_get_round_trip() {
        let root = tmp_root("basic");
        let mut run = start(&root, "cas", "wolfram · note.md", "notes/note.md");
        run.lang = "wolfram".into();
        run.code_hash = "abc123".into();
        run.artifacts = vec!["cas/abc/plot-1.png".into()];
        finish(&root, &mut run, "done", "  42 \n  is the answer  ");
        let got = get(&root, &run.id).expect("record persisted");
        assert_eq!(got.state, "done");
        assert_eq!(got.lang, "wolfram");
        assert_eq!(got.artifacts, vec!["cas/abc/plot-1.png".to_string()]);
        assert_eq!(got.summary, "42 is the answer");
        assert!(got.duration_ms.is_some());
        let listed = list(&root, 10);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, run.id);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_run_links_flags_missing_and_keeps_existing() {
        let root = tmp_root("links");
        let mut run = start(&root, "cas", "demo", "a.md");
        finish(&root, &mut run, "done", "ok");
        let text = format!(
            "见 [运行 {id}](run:{id}) 与 [不存在](run:run-000-0-0)。",
            id = run.id
        );
        let (fixed, missing) = validate_run_links(&root, &text);
        assert!(fixed.contains(&format!("[运行 {}](run:{})", run.id, run.id)));
        assert!(fixed.contains("不存在（运行记录缺失：run-000-0-0）"));
        assert_eq!(missing, vec!["run-000-0-0".to_string()]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prune_keeps_newest_records() {
        let root = tmp_root("prune");
        let mut ids = Vec::new();
        for i in 0..6 {
            let mut r = start(&root, "cas", &format!("t{i}"), "a.md");
            r.created = 1000 + i;
            let _ = save(&root, &r);
            ids.push(r.id);
        }
        prune(&root, 3);
        let listed = list(&root, 10);
        assert_eq!(listed.len(), 3);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn archive_artifact_copies_into_run_dir() {
        let root = tmp_root("archive");
        fs::create_dir_all(Path::new(&root).join("bundle/cas/abc")).unwrap();
        fs::write(Path::new(&root).join("bundle/cas/abc/plot-1.png"), b"png-bytes").unwrap();
        let run = start(&root, "cas", "demo", "bundle/note.md");
        let archived = archive_artifact(&root, &run.id, "bundle/cas/abc/plot-1.png").expect("archived");
        assert_eq!(archived, format!(".researchfusion/runs/{}/plot-1.png", run.id));
        assert_eq!(fs::read(Path::new(&root).join(&archived)).unwrap(), b"png-bytes");
        assert!(archive_artifact(&root, &run.id, "../escape.png").is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_ids_are_rejected() {
        assert!(!valid_id("../x"));
        assert!(!valid_id(""));
        assert!(valid_id("run-123-ab-1"));
        assert!(get("/tmp", "../x").is_none());
    }
}
