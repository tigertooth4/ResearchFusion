//! v0.13.0 PaperRead 借鉴 Phase 0：AI 提案箱（L2 受管目录 `_research/proposals/`）。
//!
//! AI 永不直接改用户文件：先落 `pending` 提案（before/after/diff/base_hash），
//! 审阅通过时在锁内复核 hash → 备份 → 二次复核 → tmp + rename 原子写回；
//! 目标在审阅期间被改过 → 标记 `conflict` 并保存最新 diff，绝不覆盖。
//!
//! 全部为纯文件操作（无 Tauri 依赖），可被桌面命令与 iOS 共享模块复用。

use crate::refanchor::EvidenceRef;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub const PROPOSAL_DIR: &str = "_research/proposals";
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Proposal {
    pub id: String,
    /// pending | accepted | rejected | conflict
    pub status: String,
    pub kind: String,
    pub target_rel: String,
    pub base_hash: String,
    pub before: String,
    pub after: String,
    pub diff: String,
    #[serde(default)]
    pub sources: Vec<EvidenceRef>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub usage: Option<serde_json::Value>,
    pub created: i64,
    #[serde(default)]
    pub decided: Option<i64>,
    /// 接受时发现目标已被改动：保存当前文件与提案 after 的差异。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_diff: Option<String>,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

fn new_id() -> String {
    let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    format!("{}-{:x}-{:x}", chrono::Utc::now().timestamp_millis(), std::process::id(), n)
}

fn proposal_dir(root: &str) -> PathBuf {
    Path::new(root).join(PROPOSAL_DIR)
}

/// 简单行级 diff（不依赖外部库）：公共前后缀保留，中间删/增用 -/+ 表示。
pub fn make_diff(before: &str, after: &str) -> String {
    if before == after {
        return String::new();
    }
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let mut pre = 0usize;
    while pre < a.len() && pre < b.len() && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0usize;
    while suf < a.len() - pre && suf < b.len() - pre
        && a[a.len() - 1 - suf] == b[b.len() - 1 - suf]
    {
        suf += 1;
    }
    let mut out = String::from("--- before\n+++ after\n");
    out.push_str(&format!("@@ -{} +{} @@\n", pre + 1, pre + 1));
    for l in &a[pre..a.len() - suf] {
        out.push('-');
        out.push_str(l);
        out.push('\n');
    }
    for l in &b[pre..b.len() - suf] {
        out.push('+');
        out.push_str(l);
        out.push('\n');
    }
    out
}

/// 目录锁守卫。持锁期间其它 decide 在超时前只会等待（不会并发写目标文件）。
struct DirLock {
    dir: PathBuf,
}

impl DirLock {
    fn acquire(root: &str, timeout_ms: u64) -> Result<Self, String> {
        let dir = Path::new(root).join(".researchfusion/.proposal-review.lock");
        if let Some(parent) = dir.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建锁目录失败：{e}"))?;
        }
        let start = Instant::now();
        loop {
            match fs::create_dir(&dir) {
                Ok(()) => return Ok(DirLock { dir }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if start.elapsed() >= Duration::from_millis(timeout_ms) {
                        return Err("提案审阅锁等待超时（15s）：可能有另一个审阅正在进行".into());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("获取提案审阅锁失败：{e}")),
            }
        }
    }
}

impl Drop for DirLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.dir);
    }
}

fn atomic_write(root: &str, dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp_dir = Path::new(root).join(".researchfusion/tmp");
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建 tmp 目录失败：{e}"))?;
    let tmp = tmp_dir.join(format!("proposal-{}-{}.tmp", std::process::id(), new_id()));
    fs::write(&tmp, bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败：{e}"))?;
    }
    fs::rename(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("替换目标文件失败：{e}")
    })
}

fn save_proposal(root: &str, p: &Proposal) -> Result<(), String> {
    let dir = proposal_dir(root);
    fs::create_dir_all(&dir).map_err(|e| format!("创建提案目录失败：{e}"))?;
    let json = serde_json::to_string_pretty(p).map_err(|e| e.to_string())?;
    atomic_write(root, &dir.join(format!("{}.json", p.id)), json.as_bytes())
}

fn load_proposal(path: &Path) -> Option<Proposal> {
    let s = fs::read_to_string(path).ok()?;
    serde_json::from_str(&s).ok()
}

/// 列出全部提案（损坏的文件跳过，不影响启动/其它提案）。
pub fn list_proposals(root: &str) -> Result<Vec<Proposal>, String> {
    let dir = proposal_dir(root);
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(&dir) else { return Ok(out) };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        if let Some(prop) = load_proposal(&p) {
            out.push(prop);
        }
    }
    out.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| a.id.cmp(&b.id)));
    Ok(out)
}

/// 生成提案；相同 pending（target/base_hash/after/kind）存在时直接复用，避免自动链接重复刷屏。
pub fn create_proposal(
    root: &str,
    kind: &str,
    target_rel: &str,
    before: &str,
    after: &str,
    sources: Vec<EvidenceRef>,
    model: Option<String>,
    usage: Option<serde_json::Value>,
) -> Result<Proposal, String> {
    let _lock = DirLock::acquire(root, 15_000)?;
    let base_hash = sha256_hex(before.as_bytes());
    let after_hash = sha256_hex(after.as_bytes());
    for p in list_proposals(root)? {
        if p.status == "pending"
            && p.kind == kind
            && p.target_rel == target_rel
            && p.base_hash == base_hash
            && sha256_hex(p.after.as_bytes()) == after_hash
        {
            return Ok(p);
        }
    }
    let p = Proposal {
        id: new_id(),
        status: "pending".into(),
        kind: kind.into(),
        target_rel: target_rel.into(),
        base_hash,
        before: before.into(),
        after: after.into(),
        diff: make_diff(before, after),
        sources,
        model,
        usage,
        created: now_secs(),
        decided: None,
        latest_diff: None,
    };
    save_proposal(root, &p)?;
    Ok(p)
}

/// 接受 / 拒绝提案。返回最终提案（可能是 conflict）。
pub fn decide_proposal(root: &str, id: &str, accept: bool) -> Result<Proposal, String> {
    let _lock = DirLock::acquire(root, 15_000)?;
    let path = proposal_dir(root).join(format!("{id}.json"));
    let mut p = load_proposal(&path).ok_or_else(|| format!("提案不存在：{id}"))?;
    if p.status != "pending" && p.status != "conflict" {
        return Err(format!("提案已是 {} 状态，不能再次审阅", p.status));
    }
    if !accept {
        p.status = "rejected".into();
        p.decided = Some(now_secs());
        save_proposal(root, &p)?;
        return Ok(p);
    }
    let abs = crate::proj_abs(root, &p.target_rel)?;
    let latest = fs::read_to_string(&abs).unwrap_or_default();
    if sha256_hex(latest.as_bytes()) != p.base_hash {
        p.status = "conflict".into();
        p.latest_diff = Some(make_diff(&latest, &p.after));
        p.decided = Some(now_secs());
        save_proposal(root, &p)?;
        return Ok(p);
    }
    // 先备份到 .researchfusion/trash，再二次复核 hash，通过后才原子替换。
    let trash = Path::new(root).join(".researchfusion/trash");
    fs::create_dir_all(&trash).map_err(|e| format!("创建 trash 失败：{e}"))?;
    let backup = trash.join(format!("proposal-{id}-{}", p.target_rel.replace('/', "_")));
    fs::write(&backup, latest.as_bytes()).map_err(|e| format!("提案备份失败：{e}"))?;
    let latest2 = fs::read_to_string(&abs).unwrap_or_default();
    if sha256_hex(latest2.as_bytes()) != p.base_hash {
        p.status = "conflict".into();
        p.latest_diff = Some(make_diff(&latest2, &p.after));
        p.decided = Some(now_secs());
        save_proposal(root, &p)?;
        return Ok(p);
    }
    atomic_write(root, &abs, p.after.as_bytes())?;
    p.status = "accepted".into();
    p.decided = Some(now_secs());
    save_proposal(root, &p)?;
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "rf-proposals-{tag}-{}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.md"), "before\n").unwrap();
        root
    }

    #[test]
    fn accept_writes_backup_and_target() {
        let root = tmp_root("accept");
        let p = create_proposal(
            root.to_str().unwrap(), "rewrite", "note.md", "before\n", "after\n",
            Vec::new(), None, None,
        ).unwrap();
        let got = decide_proposal(root.to_str().unwrap(), &p.id, true).unwrap();
        assert_eq!(got.status, "accepted");
        assert_eq!(fs::read_to_string(root.join("note.md")).unwrap(), "after\n");
        let backups: Vec<_> = fs::read_dir(root.join(".researchfusion/trash")).unwrap().flatten().collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read_to_string(backups[0].path()).unwrap(), "before\n");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn conflict_never_overwrites() {
        let root = tmp_root("conflict");
        let p = create_proposal(
            root.to_str().unwrap(), "rewrite", "note.md", "before\n", "after\n",
            Vec::new(), None, None,
        ).unwrap();
        fs::write(root.join("note.md"), "external edit\n").unwrap();
        let got = decide_proposal(root.to_str().unwrap(), &p.id, true).unwrap();
        assert_eq!(got.status, "conflict");
        assert!(got.latest_diff.unwrap().contains("external edit"));
        assert_eq!(fs::read_to_string(root.join("note.md")).unwrap(), "external edit\n");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reject_does_not_touch_target() {
        let root = tmp_root("reject");
        let p = create_proposal(
            root.to_str().unwrap(), "rewrite", "note.md", "before\n", "after\n",
            Vec::new(), None, None,
        ).unwrap();
        let got = decide_proposal(root.to_str().unwrap(), &p.id, false).unwrap();
        assert_eq!(got.status, "rejected");
        assert_eq!(fs::read_to_string(root.join("note.md")).unwrap(), "before\n");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn duplicate_pending_is_reused() {
        let root = tmp_root("dedupe");
        let root_s = root.to_str().unwrap();
        let p1 = create_proposal(root_s, "rewrite", "note.md", "before\n", "after\n", vec![], None, None).unwrap();
        let p2 = create_proposal(root_s, "rewrite", "note.md", "before\n", "after\n", vec![], None, None).unwrap();
        assert_eq!(p1.id, p2.id);
        assert_eq!(list_proposals(root_s).unwrap().len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn held_lock_times_out_and_is_released() {
        let root = tmp_root("lock");
        let lock = Path::new(&root).join(".researchfusion/.proposal-review.lock");
        fs::create_dir_all(&lock).unwrap();
        // 用一个短超时验证等待失败语义（生产 decide 用 15s）。
        assert!(DirLock::acquire(root.to_str().unwrap(), 150).is_err());
        fs::remove_dir(&lock).unwrap();
        assert!(DirLock::acquire(root.to_str().unwrap(), 150).is_ok());
        let _ = fs::remove_dir_all(&root);
    }
}
