//! v0.13.0 PaperRead 借鉴 Phase 0：统一任务注册表（TaskRegistry）。
//!
//! 进程内注册表，状态机 `running → done | failed | cancelled`。快照持久化到
//! `.researchfusion/jobs.json`（L2 本机派生，不进 WebDAV）；重启后读回上次失败原因。
//! 去重键 `kind + scope + key`：同键有 running 任务时拒绝重复提交；
//! failed 的同一任务 60 秒内不重启（与 PaperRead tasks.py 一致）。
//! iOS 端按方案在 Swift JobCenter 镜像同一快照格式（后续实现）。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub kind: String,
    pub key: String,
    pub scope: String,
    /// running | done | failed | cancelled
    pub state: String,
    pub phase: String,
    pub done: u32,
    pub total: u32,
    pub message: String,
    pub created: i64,
    pub updated: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_reason: Option<String>,
    #[serde(default)]
    pub next_actions: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct JobToken {
    pub id: String,
}

struct State {
    root: Option<String>,
    jobs: Vec<Job>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State { root: None, jobs: Vec::new() }))
}

static NEXT: AtomicU64 = AtomicU64::new(0);

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn new_id() -> String {
    format!(
        "job-{}-{:x}-{:x}",
        chrono::Utc::now().timestamp_millis(),
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

fn snapshot_path(root: &str) -> PathBuf {
    PathBuf::from(root).join(".researchfusion/jobs.json")
}

fn load_from_disk(root: &str) -> Vec<Job> {
    let Ok(s) = fs::read_to_string(snapshot_path(root)) else { return Vec::new() };
    let Ok(mut jobs) = serde_json::from_str::<Vec<Job>>(&s) else { return Vec::new() };
    let now = now_secs();
    for j in jobs.iter_mut() {
        if j.state == "running" || j.state == "queued" {
            j.state = "failed".into();
            j.error_reason = Some("应用重启，上次任务未完成".into());
            j.message = "应用重启，上次任务未完成".into();
            j.updated = now;
        }
    }
    jobs
}

fn persist(root: &str, jobs: &[Job]) {
    let path = snapshot_path(root);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(s) = serde_json::to_string_pretty(jobs) {
        let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
        if fs::write(&tmp, s).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

/// 切换到某个项目：读取该项目的 jobs.json，并把上次遗留的 running 标 failed。
fn ensure_root(state: &mut State, root: &str) {
    if state.root.as_deref() == Some(root) {
        return;
    }
    state.root = Some(root.to_string());
    state.jobs = load_from_disk(root);
}

fn with_state<R>(f: impl FnOnce(&mut State) -> R) -> R {
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

/// 读取项目任务快照（重启后可见上次失败原因）。
pub fn list(root: &str) -> Vec<Job> {
    with_state(|s| {
        ensure_root(s, root);
        let mut v = s.jobs.clone();
        v.sort_by(|a, b| b.updated.cmp(&a.updated).then_with(|| a.id.cmp(&b.id)));
        v
    })
}

/// 提交任务。同 key 有 running 时返回 Err；失败后 60 秒内同 key 不重启。
pub fn begin(root: &str, kind: &str, scope: &str, key: &str) -> Result<JobToken, String> {
    with_state(|s| {
        ensure_root(s, root);
        let now = now_secs();
        if let Some(j) = s.jobs.iter().find(|j| {
            (j.state == "running" || j.state == "queued")
                && j.kind == kind
                && j.scope == scope
                && j.key == key
        }) {
            return Err(format!("同类任务正在运行（{}）", j.id));
        }
        if let Some(j) = s.jobs.iter().find(|j| {
            j.state == "failed"
                && j.kind == kind
                && j.scope == scope
                && j.key == key
                && now - j.updated < 60
        }) {
            return Err(format!(
                "该任务 60 秒内刚失败（{}），请稍后再试：{}",
                j.id,
                j.error_reason.clone().unwrap_or_default()
            ));
        }
        let id = new_id();
        let job = Job {
            id: id.clone(),
            kind: kind.into(),
            key: key.into(),
            scope: scope.into(),
            state: "running".into(),
            phase: "running".into(),
            done: 0,
            total: 0,
            message: String::new(),
            created: now,
            updated: now,
            error_reason: None,
            next_actions: Vec::new(),
        };
        s.jobs.push(job);
        // 只保留最近 200 条，避免 jobs.json 无限增长。
        if s.jobs.len() > 200 {
            let cut = s.jobs.len() - 200;
            s.jobs.drain(..cut);
        }
        persist(root, &s.jobs);
        Ok(JobToken { id })
    })
}

pub fn update(token: &JobToken, phase: &str, done: u32, total: u32, message: &str) {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == token.id) {
            if j.state == "running" {
                j.phase = phase.into();
                j.done = done;
                j.total = total;
                j.message = message.into();
                j.updated = now_secs();
                persist(&root, &s.jobs);
            }
        }
    });
}

pub fn complete(token: &JobToken) {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == token.id) {
            if j.state == "running" {
                j.state = "done".into();
                j.phase = "done".into();
                j.updated = now_secs();
                persist(&root, &s.jobs);
            }
        }
    });
}

pub fn fail(token: &JobToken, error: &str) {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == token.id) {
            if j.state == "running" {
                j.state = "failed".into();
                j.phase = "failed".into();
                j.error_reason = Some(error.to_string());
                j.message = error.to_string();
                j.updated = now_secs();
                persist(&root, &s.jobs);
            }
        }
    });
}

/// 标记取消（协作式：调用方在安全检查点看到 cancelled 后停止写盘）。
pub fn cancel(id: &str) -> bool {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return false };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == id) {
            if j.state == "running" || j.state == "queued" {
                j.state = "cancelled".into();
                j.phase = "cancelled".into();
                j.updated = now_secs();
                persist(&root, &s.jobs);
                return true;
            }
        }
        false
    })
}

pub fn is_cancelled(token: &JobToken) -> bool {
    with_state(|s| {
        s.jobs
            .iter()
            .find(|j| j.id == token.id)
            .map(|j| j.state == "cancelled")
            .unwrap_or(false)
    })
}

/// 仅供测试：清空内存状态并设置 root 为新空项目。
#[cfg(test)]
pub(crate) fn reset_for_tests(root: &str) {
    let mut s = state().lock().unwrap();
    s.root = Some(root.to_string());
    s.jobs.clear();
}

/// 仅供测试：把某任务时间拨回过去，跳过 60 秒失败冷却。
#[cfg(test)]
pub(crate) fn backdate_for_tests(id: &str, secs: i64) {
    let mut s = state().lock().unwrap();
    if let Some(j) = s.jobs.iter_mut().find(|j| j.id == id) {
        j.updated -= secs;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(tag: &str) -> PathBuf {
        let r = std::env::temp_dir().join(format!(
            "rf-jobs-{tag}-{}-{:x}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&r);
        fs::create_dir_all(&r).unwrap();
        r
    }

    #[test]
    fn dedupe_running_key() {
        let r = root("dedupe");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "autolink", "p", "notes").unwrap();
        assert!(begin(rs, "autolink", "p", "notes").is_err());
        // 不同 key/scope 可并行
        assert!(begin(rs, "autolink", "p", "notes2").is_ok());
        complete(&t);
        assert!(begin(rs, "autolink", "p", "notes").is_ok());
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn failure_throttle_60s_and_snapshot() {
        let r = root("fail");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "ocr", "p", "x").unwrap();
        fail(&t, "boom");
        assert!(begin(rs, "ocr", "p", "x").is_err());
        // 快照已落盘并可读回上次失败原因
        let from_disk = load_from_disk(rs);
        assert!(from_disk.iter().any(|j| j.state == "failed" && j.error_reason.as_deref() == Some("boom")));
        backdate_for_tests(&t.id, 61);
        assert!(begin(rs, "ocr", "p", "x").is_ok());
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn restart_marks_running_as_failed() {
        let r = root("restart");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "autolink", "p", "notes").unwrap();
        // 模拟重启：从磁盘读回（running 应被标 failed 并写原因）
        let mut state_guard = state().lock().unwrap();
        state_guard.root = None; // 强制 ensure_root 重新从盘上读
        ensure_root(&mut state_guard, rs);
        let j = state_guard.jobs.iter().find(|j| j.id == t.id).unwrap();
        assert_eq!(j.state, "failed");
        assert!(j.error_reason.as_deref().unwrap_or("").contains("重启"));
        drop(state_guard);
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn cancel_marks_and_blocks_update() {
        let r = root("cancel");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "audit", "p", "x").unwrap();
        assert!(cancel(&t.id));
        assert!(is_cancelled(&t));
        complete(&t); // cancelled 不应被 done 覆盖
        let j = list(rs).into_iter().find(|j| j.id == t.id).unwrap();
        assert_eq!(j.state, "cancelled");
        let _ = fs::remove_dir_all(&r);
    }
}
