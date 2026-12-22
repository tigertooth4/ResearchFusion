//! iOS 本地 Git：内嵌 libgit2，提供与桌面 `git_snapshot` 同形的状态 JSON。
//!
//! iOS 不能启动系统 `git`；这里只做本地快照，不涉及远程。提交对象由共享 Rust 核心
//! 管理，和 WebDAV 的同步判定完全无关（Design.md §6.1）。

use chrono::Local;
use git2::{IndexAddOption, Repository, RepositoryInitOptions, StatusOptions};
use serde::Serialize;

const DEFAULT_GITIGNORE: &str = "# ResearchFusion 派生数据与编译产物\n.researchfusion/\n.research-hub/\n!.research-hub/skills/\n**/build/\n.DS_Store\nnode_modules/\n# 调试日志（AI 质检/引用增强产出）\n.log\n";

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub available: bool,
    pub dirty: bool,
    pub last_snapshot_at: Option<String>,
    pub total_commits: u32,
    pub current_branch: String,
}

fn ensure_repo(root: &str) -> Result<Repository, String> {
    let root_path = std::path::Path::new(root);
    if !root_path.is_dir() {
        return Err(format!("项目目录不存在：{root}"));
    }
    let git_dir = root_path.join(".git");
    let repo = if git_dir.exists() {
        Repository::open(root_path).map_err(|e| format!("打开项目 git 仓库失败：{e}"))?
    } else {
        let mut opts = RepositoryInitOptions::new();
        opts.initial_head("main");
        Repository::init_opts(root_path, &opts)
            .map_err(|e| format!("初始化项目 git 仓库失败：{e}"))?
    };

    // 本地兜底身份：与桌面 git_init 一致，不要求用户配置过 git。
    {
        let config = repo.config().map_err(|e| e.to_string())?;
        if config.get_string("user.email").is_err() {
            let mut config = repo.config().map_err(|e| e.to_string())?;
            config
                .set_str("user.email", "research-hub@local")
                .map_err(|e| e.to_string())?;
        }
        if config.get_string("user.name").is_err() {
            let mut config = repo.config().map_err(|e| e.to_string())?;
            config
                .set_str("user.name", "FusionNotes")
                .map_err(|e| e.to_string())?;
        }
    }

    // 旧项目 / 手工导入项目没有 .gitignore 时补上，避免把缓存、回收站和日志提交进历史。
    let ignore = root_path.join(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, DEFAULT_GITIGNORE)
            .map_err(|e| format!("写入 .gitignore 失败：{e}"))?;
    }
    Ok(repo)
}

fn signature(repo: &Repository) -> Result<git2::Signature<'static>, String> {
    repo.signature()
        .map_err(|e| format!("读取 git 提交身份失败：{e}"))
        .map(|sig| sig.to_owned())
}

fn commit_count(repo: &Repository) -> u32 {
    let Ok(mut walk) = repo.revwalk() else { return 0 };
    if walk.push_head().is_err() {
        return 0;
    }
    walk.filter_map(Result::ok).count() as u32
}

fn status_of(repo: &Repository) -> Result<GitStatus, String> {
    let mut options = StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(false);
    let dirty = repo
        .statuses(Some(&mut options))
        .map(|statuses| !statuses.is_empty())
        .unwrap_or(false);

    let last = repo
        .head()
        .ok()
        .and_then(|head| head.peel_to_commit().ok())
        .and_then(|commit| {
            chrono::DateTime::<chrono::Utc>::from_timestamp(commit.time().seconds(), 0)
                .map(|time| time.to_rfc3339())
        });
    let branch = repo
        .head()
        .ok()
        .and_then(|head| head.shorthand().map(str::to_string))
        .unwrap_or_else(|| "main".into());

    Ok(GitStatus {
        available: true,
        dirty,
        last_snapshot_at: last,
        total_commits: commit_count(repo),
        current_branch: branch,
    })
}

/// 仅为新项目建立仓库并留下空基线提交（与桌面 git_init 等价）。
pub fn init_work(root: &str) -> Result<GitStatus, String> {
    let repo = ensure_repo(root)?;
    if repo.head().is_err() {
        let sig = signature(&repo)?;
        let empty_tree_id = repo
            .treebuilder(None)
            .map_err(|e| e.to_string())?
            .write()
            .map_err(|e| e.to_string())?;
        let tree = repo.find_tree(empty_tree_id).map_err(|e| e.to_string())?;
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "ResearchFusion 初始化",
            &tree,
            &[],
        )
        .map_err(|e| format!("创建初始化提交失败：{e}"))?;
    }
    status_of(&repo)
}

/// 有改动才提交：`add -A`（含删除）→ 写入树 → 以 HEAD 为父提交。
/// 无改动不产生空提交；message 为空时使用与桌面一致的「快照 时间 · N 处改动」。
pub fn snapshot_work(root: &str, message: Option<String>) -> Result<GitStatus, String> {
    let repo = ensure_repo(root)?;

    // 还没有任何提交时先落一个空基线，和桌面 git_init 的 --allow-empty 对齐。
    if repo.head().is_err() {
        let sig = signature(&repo)?;
        let empty_tree_id = repo
            .treebuilder(None)
            .map_err(|e| e.to_string())?
            .write()
            .map_err(|e| e.to_string())?;
        let tree = repo.find_tree(empty_tree_id).map_err(|e| e.to_string())?;
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "ResearchFusion 初始化",
            &tree,
            &[],
        )
        .map_err(|e| format!("创建初始化提交失败：{e}"))?;
    }

    let mut index = repo.index().map_err(|e| e.to_string())?;
    index
        .add_all(["*"].iter(), IndexAddOption::DEFAULT, None)
        .map_err(|e| format!("暂存改动失败：{e}"))?;
    // add_all 不负责从索引删除已从工作区消失的文件；update_all 补这一半。
    index
        .update_all(["*"].iter(), None)
        .map_err(|e| format!("暂存删除失败：{e}"))?;
    index.write().map_err(|e| e.to_string())?;
    let tree_id = index.write_tree().map_err(|e| e.to_string())?;
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;

    let head_commit = repo
        .head()
        .ok()
        .and_then(|head| head.peel_to_commit().ok());
    let head_tree_id = head_commit.as_ref().map(|commit| commit.tree_id());
    let changed = match head_tree_id {
        Some(old) => old != tree_id,
        None => true,
    };

    if changed {
        let diff = repo
            .diff_tree_to_tree(
                head_commit.as_ref().map(|commit| commit.tree().ok()).flatten().as_ref(),
                Some(&tree),
                None,
            )
            .map_err(|e| e.to_string())?;
        let changed_lines = diff.deltas().len();
        let sig = signature(&repo)?;
        let text = message
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "快照 {} · {} 处改动",
                    Local::now().format("%Y-%m-%d %H:%M"),
                    changed_lines
                )
            });
        let parents: Vec<&git2::Commit> = head_commit.iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, &text, &tree, &parents)
            .map_err(|e| format!("创建同步快照失败：{e}"))?;
    }
    status_of(&repo)
}

pub fn status_work(root: &str) -> Result<GitStatus, String> {
    let repo = ensure_repo(root)?;
    status_of(&repo)
}
