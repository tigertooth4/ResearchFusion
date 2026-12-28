//! v0.13.0 PaperRead 借鉴 Phase 0：统一任务注册表（TaskRegistry）。
//!
//! 进程内注册表，状态机 `queued → running → done | failed | cancelled`。快照持久化到
//! `.researchfusion/jobs.json`（L2 本机派生，不进 WebDAV）；重启后读回上次失败原因。
//! 去重键 `kind + scope + key`：同键有 queued/running 任务时拒绝重复提交；
//! failed 的同一任务 60 秒内不重启（与 PaperRead tasks.py 一致）。
//! iOS 端按方案在 Swift JobCenter 镜像同一快照格式（后续实现）。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub kind: String,
    pub key: String,
    pub scope: String,
    /// queued | running | done | failed | cancelled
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
    cancelled: Arc<AtomicBool>,
}

pub const CANCELLED_MESSAGE: &str = "任务已取消";

struct State {
    root: Option<String>,
    jobs: Vec<Job>,
    cancel_flags: std::collections::HashMap<String, Arc<AtomicBool>>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State {
        root: None,
        jobs: Vec::new(),
        cancel_flags: std::collections::HashMap::new(),
    }))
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

/// 清除已结束的任务记录（done/failed/cancelled），返回清除数量；活动任务（running/queued）保留。
pub fn clear_terminal(root: &str) -> usize {
    with_state(|s| {
        ensure_root(s, root);
        let before = s.jobs.len();
        let removed: Vec<String> = s
            .jobs
            .iter()
            .filter(|j| j.state != "running" && j.state != "queued")
            .map(|j| j.id.clone())
            .collect();
        s.jobs.retain(|j| j.state == "running" || j.state == "queued");
        for id in &removed {
            s.cancel_flags.remove(id);
        }
        let n = before - s.jobs.len();
        if n > 0 {
            persist(root, &s.jobs);
        }
        n
    })
}

/// 提交任务。同 key 有 queued/running 时返回 Err；失败后 60 秒内同 key 不重启。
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
            return Err(format!("同类任务正在运行或排队（{}）", j.id));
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
        let cancelled = Arc::new(AtomicBool::new(false));
        s.cancel_flags.insert(id.clone(), cancelled.clone());
        let job = Job {
            id: id.clone(),
            kind: kind.into(),
            key: key.into(),
            scope: scope.into(),
            state: "queued".into(),
            phase: "queued".into(),
            done: 0,
            total: 0,
            message: "等待启动".into(),
            created: now,
            updated: now,
            error_reason: None,
            next_actions: Vec::new(),
        };
        s.jobs.push(job);
        // 只保留最近 200 条终态记录，避免 jobs.json 无限增长；活动任务不得被裁剪。
        if s.jobs.len() > 200 {
            let mut excess = s.jobs.len() - 200;
            let mut removed = Vec::new();
            let mut kept = Vec::with_capacity(s.jobs.len());
            for job in s.jobs.drain(..) {
                if excess > 0 && job.state != "running" && job.state != "queued" {
                    removed.push(job.id);
                    excess -= 1;
                } else {
                    kept.push(job);
                }
            }
            s.jobs = kept;
            for id in removed {
                s.cancel_flags.remove(&id);
            }
        }
        persist(root, &s.jobs);
        Ok(JobToken { id, cancelled })
    })
}

/// queued → running。取消发生在启动前时，任务不得再开始执行。
pub fn start(token: &JobToken) -> Result<(), String> {
    if token.cancelled.load(Ordering::Acquire) {
        return Err(CANCELLED_MESSAGE.into());
    }
    with_state(|s| {
        let Some(root) = s.root.clone() else { return Err(CANCELLED_MESSAGE.into()) };
        let Some(job) = s.jobs.iter_mut().find(|j| j.id == token.id) else {
            return Err(CANCELLED_MESSAGE.into());
        };
        match job.state.as_str() {
            "queued" => {
                job.state = "running".into();
                job.phase = "running".into();
                job.updated = now_secs();
                persist(&root, &s.jobs);
                Ok(())
            }
            "running" => Err("任务已经开始".into()),
            "cancelled" => Err(CANCELLED_MESSAGE.into()),
            _ => Err("任务已结束，无法启动".into()),
        }
    })
}

/// 在耗时操作和任何写盘/提案副作用之前调用。
pub fn check(token: &JobToken) -> Result<(), String> {
    if token.cancelled.load(Ordering::Acquire) {
        Err(CANCELLED_MESSAGE.into())
    } else {
        Ok(())
    }
}

pub(crate) fn cancel_flag(token: &JobToken) -> Arc<AtomicBool> {
    token.cancelled.clone()
}

pub fn update(token: &JobToken, phase: &str, done: u32, total: u32, message: &str) {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == token.id) {
            if j.state == "running" || j.state == "queued" {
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
                s.cancel_flags.remove(&token.id);
                persist(&root, &s.jobs);
            }
        }
    });
}

pub fn fail(token: &JobToken, error: &str) {
    with_state(|s| {
        let Some(root) = s.root.clone() else { return };
        if let Some(j) = s.jobs.iter_mut().find(|j| j.id == token.id) {
            if j.state == "running" || j.state == "queued" {
                j.state = "failed".into();
                j.phase = "failed".into();
                j.error_reason = Some(error.to_string());
                j.message = error.to_string();
                j.updated = now_secs();
                s.cancel_flags.remove(&token.id);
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
                if let Some(flag) = s.cancel_flags.get(id) {
                    flag.store(true, Ordering::Release);
                }
                s.cancel_flags.remove(id);
                j.state = "cancelled".into();
                j.phase = "cancelled".into();
                j.message = CANCELLED_MESSAGE.into();
                j.updated = now_secs();
                persist(&root, &s.jobs);
                return true;
            }
        }
        false
    })
}

pub fn is_cancelled(token: &JobToken) -> bool {
    token.cancelled.load(Ordering::Acquire)
}

/// 仅供测试：清空内存状态并设置 root 为新空项目。
#[cfg(test)]
pub(crate) fn reset_for_tests(root: &str) {
    let mut s = state().lock().unwrap();
    s.root = Some(root.to_string());
    s.jobs.clear();
    s.cancel_flags.clear();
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
pub(crate) fn test_lock() -> &'static Mutex<()> {
    static TEST_LOCK: Mutex<()> = Mutex::new(());
    &TEST_LOCK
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
        let _guard = test_lock().lock().unwrap();
        let r = root("dedupe");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "autolink", "p", "notes").unwrap();
        assert!(begin(rs, "autolink", "p", "notes").is_err());
        // 不同 key/scope 可并行
        assert!(begin(rs, "autolink", "p", "notes2").is_ok());
        start(&t).unwrap();
        complete(&t);
        assert!(begin(rs, "autolink", "p", "notes").is_ok());
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn clear_terminal_removes_failed_keeps_running() {
        let _guard = test_lock().lock().unwrap();
        let r = root("clear-terminal");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let failed = begin(rs, "kernel", "p", "k1").unwrap();
        start(&failed).unwrap();
        fail(&failed, "boom");
        let running = begin(rs, "kernel", "p", "k2").unwrap();
        start(&running).unwrap();
        let n = clear_terminal(rs);
        assert_eq!(n, 1);
        let jobs = list(rs);
        assert!(jobs.iter().all(|j| j.key == "k2" && j.state == "running"), "{jobs:?}");
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn failure_throttle_60s_and_snapshot() {
        let _guard = test_lock().lock().unwrap();
        let r = root("fail");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "ocr", "p", "x").unwrap();
        start(&t).unwrap();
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
        let _guard = test_lock().lock().unwrap();
        let r = root("restart");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "autolink", "p", "notes").unwrap();
        start(&t).unwrap();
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
    fn queued_starts_only_once_and_can_be_cancelled_before_start() {
        let _guard = test_lock().lock().unwrap();
        let r = root("queued");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "audit", "p", "x").unwrap();
        assert_eq!(list(rs)[0].state, "queued");
        start(&t).unwrap();
        assert_eq!(list(rs)[0].state, "running");
        assert!(start(&t).is_err());

        let queued = begin(rs, "audit", "p", "y").unwrap();
        assert!(cancel(&queued.id));
        assert_eq!(start(&queued).unwrap_err(), CANCELLED_MESSAGE);
        assert!(is_cancelled(&queued));
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn retention_never_drops_active_jobs() {
        let _guard = test_lock().lock().unwrap();
        let r = root("retention");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let active = begin(rs, "audit", "p", "active").unwrap();
        start(&active).unwrap();
        for i in 0..200 {
            let token = begin(rs, "audit", "p", &format!("done-{i}")).unwrap();
            start(&token).unwrap();
            complete(&token);
        }
        assert_eq!(list(rs).len(), 200);
        assert!(list(rs).iter().any(|j| j.id == active.id && j.state == "running"));
        assert!(cancel(&active.id));
        assert!(is_cancelled(&active));
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn cancellation_check_prevents_following_write() {
        let _guard = test_lock().lock().unwrap();
        let r = root("cancel-write");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "audit", "p", "x").unwrap();
        start(&t).unwrap();
        let output = r.join("output.md");
        fs::write(&output, "original").unwrap();
        cancel(&t.id);
        let result = (|| {
            check(&t)?;
            fs::write(&output, "cancelled").map_err(|e| e.to_string())
        })();
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(output).unwrap(), "original");
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn cancel_running_blocks_update_complete_and_fail() {
        let _guard = test_lock().lock().unwrap();
        let r = root("cancel");
        let rs = r.to_str().unwrap();
        reset_for_tests(rs);
        let t = begin(rs, "audit", "p", "x").unwrap();
        start(&t).unwrap();
        assert!(cancel(&t.id));
        assert_eq!(check(&t).unwrap_err(), CANCELLED_MESSAGE);
        update(&t, "writing", 9, 10, "不应写盘");
        complete(&t);
        fail(&t, "boom");
        let j = list(rs).into_iter().find(|j| j.id == t.id).unwrap();
        assert_eq!(j.state, "cancelled");
        assert_eq!(j.done, 0);
        assert_eq!(j.message, CANCELLED_MESSAGE);
        let _ = fs::remove_dir_all(&r);
    }
}
