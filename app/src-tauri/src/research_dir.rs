//! v0.13.13：项目内的 L2 研究元数据目录。
//!
//! 新路径是隐藏目录 `.research/`（桌面文件树与 iPad FileManager 扫描都会隐藏
//! dot 目录），旧路径 `_research/` 在项目打开时迁移；迁移完成前仍可兼容读取。

use std::fs;
use std::path::{Path, PathBuf};

pub const RESEARCH_DIR: &str = ".research";
pub const LEGACY_RESEARCH_DIR: &str = "_research";

/// 将旧 `_research/` 迁到 `.research/`，返回是否发现并处理了旧目录。
///
/// * 新目录不存在：直接把旧目录原子重命名为新目录。
/// * 两者都存在：按文件合并，不覆盖新目录已有内容；同名但内容不同的旧文件
///   移到 `.research/.legacy-conflicts/`，同名且内容相同的旧副本删除。
/// * 不处理旧目录不是目录的异常情况（返回错误，不静默丢数据）。
pub fn migrate_legacy_research(root: &str) -> Result<bool, String> {
    let root = Path::new(root);
    let old = root.join(LEGACY_RESEARCH_DIR);
    let new = root.join(RESEARCH_DIR);
    if !old.exists() {
        return Ok(false);
    }
    if !old.is_dir() {
        return Err(format!("旧研究目录不是目录：{}", old.display()));
    }
    if !new.exists() {
        fs::rename(&old, &new).map_err(|e| format!("迁移 _research → .research 失败：{e}"))?;
        return Ok(true);
    }
    if !new.is_dir() {
        return Err(format!("研究目录目标不是目录：{}", new.display()));
    }
    let conflicts = new.join(".legacy-conflicts");
    let mut conflict_count = 0u32;
    merge_tree(&old, &new, Path::new(""), &conflicts, &mut conflict_count)?;
    if old.exists() {
        fs::remove_dir_all(&old).map_err(|e| format!("清理旧 _research 目录失败：{e}"))?;
    }
    if conflict_count > 0 {
        // 不打断迁移；调用方失败兜底只依赖返回的 Result。
        eprintln!("_research 迁移：{conflict_count} 个冲突文件保留在 .research/.legacy-conflicts/");
    }
    Ok(true)
}

fn merge_tree(
    src: &Path,
    dst: &Path,
    rel: &Path,
    conflicts: &Path,
    conflict_count: &mut u32,
) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建 {} 失败：{e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取 {} 失败：{e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let name = entry.file_name();
        let to = dst.join(&name);
        let child_rel = rel.join(&name);
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        if ty.is_dir() {
            merge_tree(&from, &to, &child_rel, conflicts, conflict_count)?;
            let _ = fs::remove_dir(&from);
        } else if to.exists() {
            let old_bytes =
                fs::read(&from).map_err(|e| format!("读取 {} 失败：{e}", from.display()))?;
            let new_bytes =
                fs::read(&to).map_err(|e| format!("读取 {} 失败：{e}", to.display()))?;
            if old_bytes == new_bytes {
                // 完全相同的旧副本无需保存。
                fs::remove_file(&from)
                    .map_err(|e| format!("清理旧副本 {} 失败：{e}", from.display()))?;
            } else {
                let backup = next_conflict_path(conflicts, &child_rel);
                if let Some(parent) = backup.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("创建冲突备份目录失败：{e}"))?;
                }
                fs::rename(&from, &backup).map_err(|e| format!("保留冲突旧文件失败：{e}"))?;
                *conflict_count += 1;
            }
        } else {
            if let Some(parent) = to.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("创建 {} 失败：{e}", parent.display()))?;
            }
            fs::rename(&from, &to).map_err(|e| format!("迁移 {} 失败：{e}", from.display()))?;
        }
    }
    Ok(())
}

fn next_conflict_path(conflicts: &Path, rel: &Path) -> PathBuf {
    let base = conflicts.join(rel);
    if !base.exists() {
        return base;
    }
    let text = base.to_string_lossy();
    for i in 1u32.. {
        let candidate = PathBuf::from(format!("{text}.{i}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    base
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("rf-research-{tag}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn migration_renames_legacy_and_is_idempotent() {
        let root = temp_root("rename");
        let root_s = root.to_string_lossy().to_string();
        fs::create_dir_all(root.join("_research/proposals")).unwrap();
        fs::write(root.join("_research/reading-path.json"), "old-path").unwrap();
        fs::write(root.join("_research/proposals/a.json"), "{}").unwrap();

        assert!(migrate_legacy_research(&root_s).unwrap());
        assert!(!root.join("_research").exists());
        assert_eq!(
            fs::read_to_string(root.join(".research/reading-path.json")).unwrap(),
            "old-path"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/proposals/a.json")).unwrap(),
            "{}"
        );
        assert!(!migrate_legacy_research(&root_s).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn migration_merges_and_preserves_conflicting_legacy_files() {
        let root = temp_root("merge");
        let root_s = root.to_string_lossy().to_string();
        fs::create_dir_all(root.join("_research/proposals")).unwrap();
        fs::create_dir_all(root.join(".research")).unwrap();
        fs::write(root.join("_research/only-old.json"), "old-only").unwrap();
        fs::write(root.join("_research/same.txt"), "same").unwrap();
        fs::write(root.join("_research/conflict.txt"), "old").unwrap();
        fs::write(
            root.join("_research/proposals/old-proposal.json"),
            "old-proposal",
        )
        .unwrap();
        fs::write(root.join(".research/conflict.txt"), "new").unwrap();
        fs::write(root.join(".research/same.txt"), "same").unwrap();
        fs::write(root.join(".research/only-new.json"), "new-only").unwrap();

        assert!(migrate_legacy_research(&root_s).unwrap());
        assert!(!root.join("_research").exists());
        assert_eq!(
            fs::read_to_string(root.join(".research/only-old.json")).unwrap(),
            "old-only"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/only-new.json")).unwrap(),
            "new-only"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/conflict.txt")).unwrap(),
            "new"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/.legacy-conflicts/conflict.txt")).unwrap(),
            "old"
        );
        assert_eq!(
            fs::read_to_string(root.join(".research/proposals/old-proposal.json")).unwrap(),
            "old-proposal"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
