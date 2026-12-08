// ResearchFusion iOS：镜像同步预览／执行与独立应用设置同步。
// 本文件与桌面 davsync.rs 在同一模块中编译，因此直接复用其快照、排除规则和状态格式。

use serde_json::json;

const MOBILE_SETTINGS_REMOTE_DIR: &str = "ResearchFusion/.settings";
const MOBILE_SETTINGS_REMOTE_FILE: &str = "ResearchFusion/.settings/app-settings.json";

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum MobileMirrorMode {
    Local,
    Remote,
}

impl MobileMirrorMode {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "mirrorLocal" => Ok(Self::Local),
            "mirrorRemote" => Ok(Self::Remote),
            _ => Err("同步模式无效：只支持 mirrorLocal 或 mirrorRemote。".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Local => "mirrorLocal",
            Self::Remote => "mirrorRemote",
        }
    }
}

#[derive(Default)]
struct MobileMirrorPlan {
    uploads: Vec<String>,
    downloads: Vec<String>,
    delete_remote: Vec<String>,
    move_to_trash: Vec<String>,
    unchanged: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileSyncPreview {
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileSyncReport {
    mode: String,
    pushed: Vec<String>,
    pulled: Vec<String>,
    deleted_remote: Vec<String>,
    moved_to_trash: Vec<String>,
    unchanged: usize,
    dirs_created: Vec<String>,
}

fn same_file(
    rel: &str,
    state: &BTreeMap<String, FileState>,
    local: (i64, u64),
    remote: (i64, u64),
) -> bool {
    if local != remote && local.1 != remote.1 {
        return false;
    }
    if local == remote {
        return true;
    }
    // WebDAV 上传后服务器 mtime 可能与本机不同。只有尺寸相同、且两端都与上次
    // 成功快照一致时才跳过；尺寸不同的历史冲突在镜像模式下仍会按权威端覆盖。
    state.get(rel).map(|known| {
        known.local_mtime_ms == local.0
            && known.local_size == local.1
            && known.remote_mtime_ms == remote.0
            && known.remote_size == remote.1
    }).unwrap_or(false)
}

fn mobile_mirror_plan(
    mode: MobileMirrorMode,
    state: &BTreeMap<String, FileState>,
    local: &BTreeMap<String, (i64, u64)>,
    remote: &BTreeMap<String, (i64, u64)>,
) -> MobileMirrorPlan {
    let mut rels = state.keys().chain(local.keys()).chain(remote.keys()).collect::<Vec<_>>();
    rels.sort();
    rels.dedup();
    let mut plan = MobileMirrorPlan::default();
    for rel in rels {
        match (local.get(rel), remote.get(rel)) {
            (Some(&l), Some(&r)) => {
                if same_file(rel, state, l, r) {
                    plan.unchanged += 1;
                } else {
                    match mode {
                        MobileMirrorMode::Local => plan.uploads.push(rel.clone()),
                        MobileMirrorMode::Remote => plan.downloads.push(rel.clone()),
                    }
                }
            }
            (Some(_), None) => match mode {
                MobileMirrorMode::Local => plan.uploads.push(rel.clone()),
                MobileMirrorMode::Remote => plan.move_to_trash.push(rel.clone()),
            },
            (None, Some(_)) => match mode {
                MobileMirrorMode::Local => plan.delete_remote.push(rel.clone()),
                MobileMirrorMode::Remote => plan.downloads.push(rel.clone()),
            },
            (None, None) => {}
        }
    }
    plan
}

fn mobile_deletion_block_reason(
    mode: MobileMirrorMode,
    plan: &MobileMirrorPlan,
    local_count: usize,
    remote_count: usize,
) -> Option<String> {
    let (deletions, target, target_name, action) = match mode {
        MobileMirrorMode::Local => (plan.delete_remote.len(), remote_count, "远端", "删除"),
        MobileMirrorMode::Remote => (plan.move_to_trash.len(), local_count, "本地", "移入回收站"),
    };
    if deletions > 0 && deletions.saturating_mul(2) > target {
        Some(format!(
            "本次将{action}{deletions} 个{target_name}文件，超过{target_name}文件总数 {target} 的 50%，已自动阻止。请检查项目和同步模式后再试。"
        ))
    } else {
        None
    }
}

fn mobile_preview_from_plan(
    mode: MobileMirrorMode,
    remote_dir: String,
    local_count: usize,
    remote_count: usize,
    plan: MobileMirrorPlan,
) -> MobileSyncPreview {
    let reason = mobile_deletion_block_reason(mode, &plan, local_count, remote_count);
    MobileSyncPreview {
        mode: mode.as_str().into(),
        remote_dir,
        local_files: local_count,
        remote_files: remote_count,
        uploads: plan.uploads,
        downloads: plan.downloads,
        delete_remote: plan.delete_remote,
        move_to_trash: plan.move_to_trash,
        unchanged: plan.unchanged,
        blocked: reason.is_some(),
        block_reason: reason,
    }
}

/// 返回 (远端文件表, 远端目录是否存在)。坚果云对不存在目录的 PROPFIND 返回 404：
/// 一律视为「空远端」而不是报错；目录不存在这个事实交给调用方决定如何处理
/// （本地为准＝全量上传；远端为准＝阻止，绝不能用空远端把本地清进回收站）。
fn mobile_collect_remote(
    dav: &DavClient,
    remote_dir: &str,
) -> Result<(BTreeMap<String, (i64, u64)>, bool), String> {
    match collect_remote(dav, remote_dir) {
        Ok(files) => Ok((files, true)),
        Err(error) if error.contains("HTTP 404") => Ok((BTreeMap::new(), false)),
        Err(error) => Err(error),
    }
}

/// 远端目录不存在时的镜像预览处理（v0.5.2）：
/// - 以本地为准：维持计划（全量上传），符合「首次同步」直觉；
/// - 以远端为准：清空计划并阻止，附下一步指引，而不是抛出整段 XML 404。
fn mobile_preview_for_missing_remote(
    mode: MobileMirrorMode,
    mut preview: MobileSyncPreview,
) -> MobileSyncPreview {
    if mode == MobileMirrorMode::Remote {
        preview.uploads.clear();
        preview.downloads.clear();
        preview.move_to_trash.clear();
        preview.delete_remote.clear();
        preview.blocked = true;
        preview.block_reason = Some(format!(
            "远端目录 {} 不存在，不能用空远端覆盖本地。若是首次同步，请先用「双向合并」或「以本地为准」把项目上传到 WebDAV。",
            preview.remote_dir
        ));
    }
    preview
}

pub(crate) fn mobile_mirror_preview_work(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
) -> Result<MobileSyncPreview, String> {
    cfg.ok()?;
    let mode = MobileMirrorMode::parse(mode)?;
    let root_path = crate::proj_abs(root, ".")?;
    let project_name = root_path
        .canonicalize()
        .ok()
        .and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "project".into());
    let remote_dir = remote_dir_for(&project_name);
    let dav = DavClient::new(cfg)?;
    let state = load_state(&root_path);
    let local = collect_local(&root_path)?;
    let (remote, remote_existed) = mobile_collect_remote(&dav, &remote_dir)?;
    let plan = mobile_mirror_plan(mode, &state.files, &local, &remote);
    let preview = mobile_preview_from_plan(mode, remote_dir, local.len(), remote.len(), plan);
    Ok(if remote_existed { preview } else { mobile_preview_for_missing_remote(mode, preview) })
}

fn mobile_ensure_remote_path(dav: &DavClient, path: &str) -> Result<(), String> {
    let mut current = String::new();
    for segment in path.split('/').filter(|segment| !segment.is_empty()) {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(segment);
        // 405=已存在；真正的权限／网络错误必须显形。
        dav.mkcol(&current)?;
    }
    Ok(())
}

fn mobile_ensure_remote_parent(dav: &DavClient, remote_dir: &str, rel: &str) -> Result<(), String> {
    if let Some(parent) = Path::new(rel).parent() {
        let parent = parent.to_string_lossy().replace('\\', "/");
        if !parent.is_empty() {
            mobile_ensure_remote_path(dav, &format!("{remote_dir}/{parent}"))?;
        }
    }
    Ok(())
}

fn mobile_save_mirror_state(root: &Path, dav: &DavClient, remote_dir: &str) -> Result<(), String> {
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

pub(crate) fn mobile_mirror_execute_work(
    cfg: &DavConfig,
    root: &str,
    mode: &str,
) -> Result<MobileSyncReport, String> {
    // 执行时重新读取两端并应用 50% 删除保护，不能信任旧预览或客户端伪造参数。
    let preview = mobile_mirror_preview_work(cfg, root, mode)?;
    if preview.blocked {
        return Err(preview.block_reason.unwrap_or_else(|| "镜像同步已被安全规则阻止。".into()));
    }
    let mode = MobileMirrorMode::parse(mode)?;
    let root_path = crate::proj_abs(root, ".")?;
    let log_path = root_path.join(".webdav.log");
    let dav = DavClient::new(cfg)?.with_log(&log_path);
    mobile_ensure_remote_path(&dav, &preview.remote_dir)?;

    let mut report = MobileSyncReport {
        mode: preview.mode.clone(),
        pushed: Vec::new(),
        pulled: Vec::new(),
        deleted_remote: Vec::new(),
        moved_to_trash: Vec::new(),
        unchanged: preview.unchanged,
        dirs_created: Vec::new(),
    };

    if mode == MobileMirrorMode::Local {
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

    // 先复制权威端内容，再清理目标端多余文件；中途网络失败时尽量少产生删除。
    for rel in &preview.uploads {
        let local_path = crate::proj_abs(root, rel)?;
        let bytes = std::fs::read(&local_path).map_err(|e| format!("读本地文件失败 {rel}: {e}"))?;
        mobile_ensure_remote_parent(&dav, &preview.remote_dir, rel)?;
        dav.put(&format!("{}/{rel}", preview.remote_dir), &bytes)
            .map_err(|e| format!("上传失败 {rel}: {e}"))?;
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
        report.pulled.push(rel.clone());
    }
    for rel in &preview.delete_remote {
        dav.delete(&format!("{}/{rel}", preview.remote_dir))?;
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
            report.moved_to_trash.push(format!("{rel} → {trash_rel}"));
        }
    }

    mobile_save_mirror_state(&root_path, &dav, &preview.remote_dir)?;
    Ok(report)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileSettings {
    #[serde(default = "mobile_settings_version")]
    schema_version: u32,
    #[serde(default = "mobile_default_appearance")]
    appearance: String,
    #[serde(default = "mobile_default_oxr_url")]
    oxr_url: String,
    #[serde(default)]
    oxr_api_key: String,
    #[serde(default)]
    zotero_user_id: String,
    #[serde(default)]
    zotero_api_key: String,
    #[serde(default = "mobile_default_llm_url")]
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
    paddle_api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paddle_api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_model: Option<String>,
}

fn mobile_settings_version() -> u32 { 1 }
fn mobile_default_appearance() -> String { "system".into() }
fn mobile_default_oxr_url() -> String { "https://somark.cn".into() }
fn mobile_default_llm_url() -> String { "https://api.openai.com/v1".into() }

impl MobileSettings {
    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err(format!("不支持的应用设置版本：{}", self.schema_version));
        }
        if !["system", "light", "dark"].contains(&self.appearance.as_str()) {
            return Err("外观设置无效，只支持 system、light 或 dark。".into());
        }
        let fields = [
            &self.oxr_url, &self.oxr_api_key, &self.zotero_user_id, &self.zotero_api_key,
            &self.llm_base_url, &self.llm_model, &self.llm_api_key, &self.cse_cx, &self.cse_api_key,
        ];
        let extras = [
            self.image_base_url.as_deref().unwrap_or(""),
            self.image_api_key.as_deref().unwrap_or(""),
            self.image_model.as_deref().unwrap_or(""),
            self.paddle_api_url.as_deref().unwrap_or(""),
            self.paddle_api_key.as_deref().unwrap_or(""),
        ];
        if fields.iter().any(|value| value.len() > 16 * 1024) || extras.iter().any(|value| value.len() > 16 * 1024) {
            return Err("设置字段过长，已拒绝同步。".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MobileSettingsReceipt {
    path: String,
    bytes: usize,
}

fn remote_project_names(entries: &[crate::dav::DavEntry]) -> Vec<String> {
    let mut names = entries
        .iter()
        .filter(|entry| entry.is_dir)
        .map(|entry| entry.href.trim_matches('/').to_string())
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with('.')
                && !name.contains('/')
                && name != "ResearchFusion"
        })
        .collect::<Vec<_>>();
    names.sort();
    names.dedup();
    names
}

/// 列出 WebDAV `ResearchFusion/` 下的远端项目目录；.settings 与隐藏目录被排除。
pub(crate) fn mobile_remote_projects_work(cfg: &DavConfig) -> Result<Vec<String>, String> {
    cfg.ok()?;
    let dav = DavClient::new(cfg)?;
    match dav.propfind("ResearchFusion") {
        Ok(entries) => Ok(remote_project_names(&entries)),
        Err(error) if error.contains("HTTP 404") => Ok(Vec::new()),
        Err(error) => Err(format!("读取远端项目列表失败：{error}")),
    }
}

pub(crate) fn mobile_settings_upload_work(
    cfg: &DavConfig,
    settings_json: &str,
) -> Result<MobileSettingsReceipt, String> {
    if settings_json.len() > 256 * 1024 {
        return Err("设置文件超过 256 KB，已拒绝上传。".into());
    }
    // 反序列化到固定结构再序列化：未知字段（包括 WebDAV 凭据）不会进入远端文件。
    let settings: MobileSettings = serde_json::from_str(settings_json)
        .map_err(|e| format!("应用设置 JSON 无效：{e}"))?;
    settings.validate()?;
    let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| format!("设置编码失败：{e}"))?;
    let dav = DavClient::new(cfg)?;
    mobile_ensure_remote_path(&dav, MOBILE_SETTINGS_REMOTE_DIR)?;
    dav.put(MOBILE_SETTINGS_REMOTE_FILE, &bytes)?;
    Ok(MobileSettingsReceipt { path: MOBILE_SETTINGS_REMOTE_FILE.into(), bytes: bytes.len() })
}

pub(crate) fn mobile_settings_download_work(cfg: &DavConfig) -> Result<serde_json::Value, String> {
    let dav = DavClient::new(cfg)?;
    let bytes = dav.get(MOBILE_SETTINGS_REMOTE_FILE)?;
    if bytes.len() > 256 * 1024 {
        return Err("远端设置文件超过 256 KB，已拒绝读取。".into());
    }
    let settings: MobileSettings = serde_json::from_slice(&bytes)
        .map_err(|e| format!("远端应用设置无效：{e}"))?;
    settings.validate()?;
    Ok(json!({
        "path": MOBILE_SETTINGS_REMOTE_FILE,
        "settings": settings,
    }))
}

#[cfg(test)]
mod mobile_sync_tests {
    use super::*;

    fn state_item(lm: i64, ls: u64, rm: i64, rs: u64) -> FileState {
        FileState { local_mtime_ms: lm, local_size: ls, remote_mtime_ms: rm, remote_size: rs }
    }

    #[test]
    fn mirror_local_uploads_and_deletes_remote_extras() {
        let state = BTreeMap::from([("same.md".into(), state_item(1, 10, 1, 10))]);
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
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &state, &local, &remote);
        assert_eq!(plan.uploads, ["changed.md", "new.md"]);
        assert_eq!(plan.delete_remote, ["remote-only.md"]);
        assert!(plan.downloads.is_empty());
        assert!(plan.move_to_trash.is_empty());
        assert_eq!(plan.unchanged, 1);
    }

    #[test]
    fn mirror_remote_downloads_and_moves_local_extras_to_trash() {
        let state = BTreeMap::new();
        let local = BTreeMap::from([
            ("changed.md".into(), (1, 10)),
            ("local-only.md".into(), (2, 20)),
        ]);
        let remote = BTreeMap::from([
            ("changed.md".into(), (3, 30)),
            ("remote-only.md".into(), (4, 40)),
        ]);
        let plan = mobile_mirror_plan(MobileMirrorMode::Remote, &state, &local, &remote);
        assert_eq!(plan.downloads, ["changed.md", "remote-only.md"]);
        assert_eq!(plan.move_to_trash, ["local-only.md"]);
        assert!(plan.uploads.is_empty());
        assert!(plan.delete_remote.is_empty());
    }

    #[test]
    fn deletion_guard_blocks_only_over_half() {
        let local = BTreeMap::from([
            ("a".into(), (1, 1)), ("b".into(), (1, 1)),
            ("c".into(), (1, 1)), ("d".into(), (1, 1)),
        ]);
        let mut remote = BTreeMap::new();
        for name in ["a", "b", "c", "d", "remote-1", "remote-2"] {
            remote.insert(name.into(), (1, 1));
        }
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &BTreeMap::new(), &local, &remote);
        // 2 / 6 = 33%，允许。
        assert!(mobile_deletion_block_reason(MobileMirrorMode::Local, &plan, local.len(), remote.len()).is_none());
        remote.insert("remote-3".into(), (1, 1));
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &BTreeMap::new(), &local, &remote);
        // 3 / 7 = 43%，仍允许。
        assert!(mobile_deletion_block_reason(MobileMirrorMode::Local, &plan, local.len(), remote.len()).is_none());
        remote.insert("remote-4".into(), (1, 1));
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &BTreeMap::new(), &local, &remote);
        // 4 / 8 = 50%，严格按“超过 50% 才阻止”。
        assert!(mobile_deletion_block_reason(MobileMirrorMode::Local, &plan, local.len(), remote.len()).is_none());
        remote.insert("remote-5".into(), (1, 1));
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &BTreeMap::new(), &local, &remote);
        assert!(mobile_deletion_block_reason(MobileMirrorMode::Local, &plan, local.len(), remote.len()).is_some());
    }

    #[test]
    fn empty_authoritative_side_cannot_mass_delete_target() {
        let local = BTreeMap::new();
        let remote = BTreeMap::from([("only.md".into(), (1, 1))]);
        let plan = mobile_mirror_plan(MobileMirrorMode::Local, &BTreeMap::new(), &local, &remote);
        let reason = mobile_deletion_block_reason(MobileMirrorMode::Local, &plan, 0, 1).unwrap();
        assert!(reason.contains("超过"));
        assert!(reason.contains("50%"));
    }

    #[test]
    fn remote_project_names_filters_settings_files_and_nested_paths() {
        let entry = |href: &str, is_dir: bool| crate::dav::DavEntry {
            href: href.into(),
            is_dir,
            size: 0,
            mtime_ms: 0,
        };
        let names = remote_project_names(&[
            entry("Alpha", true),
            entry("Beta/", true),
            entry(".settings", true),
            entry("paper.md", false),
            entry("nested/Project", true),
            entry("Alpha/", true),
        ]);
        assert_eq!(names, ["Alpha", "Beta"]);
    }

    #[test]
    fn settings_schema_drops_webdav_credentials() {
        let raw = json!({
            "schemaVersion": 1,
            "appearance": "dark",
            "oxrUrl": "https://somark.cn",
            "oxrApiKey": "oxr-secret",
            "llmBaseUrl": "https://example.com/v1",
            "llmModel": "model",
            "llmApiKey": "llm-secret",
            "webdavUrl": "https://must-not-sync.example",
            "webdavUser": "must-not-sync-user",
            "webdavPass": "must-not-sync-pass"
        }).to_string();
        let settings: MobileSettings = serde_json::from_str(&raw).unwrap();
        settings.validate().unwrap();
        let encoded = serde_json::to_string(&settings).unwrap();
        assert!(!encoded.contains("webdav"));
        assert!(!encoded.contains("must-not-sync"));
        assert!(encoded.contains("oxr-secret"));
        assert!(encoded.contains("llm-secret"));
    }
}

#[cfg(test)]
mod missing_remote_tests {
    use super::*;

    fn sample_preview(mode: MobileMirrorMode) -> MobileSyncPreview {
        MobileSyncPreview {
            mode: mode.as_str().to_string(),
            remote_dir: "ResearchFusion/test".into(),
            local_files: 3,
            remote_files: 0,
            uploads: vec!["a.md".into(), "b.md".into()],
            downloads: vec![],
            delete_remote: vec![],
            move_to_trash: vec!["a.md".into(), "b.md".into(), "c.md".into()],
            unchanged: 0,
            blocked: false,
            block_reason: None,
        }
    }

    /// 坚果云首同步实测：远端目录不存在时 PROPFIND 404。
    /// 以本地为准＝维持全量上传；以远端为准＝清空计划并阻止（空远端绝不允许覆盖本地）。
    #[test]
    fn missing_remote_blocks_remote_mirror_but_keeps_local_mirror() {
        let local = mobile_preview_for_missing_remote(MobileMirrorMode::Local, sample_preview(MobileMirrorMode::Local));
        assert!(!local.blocked);
        assert!(local.block_reason.is_none());
        assert_eq!(local.uploads.len(), 2);

        let remote = mobile_preview_for_missing_remote(MobileMirrorMode::Remote, sample_preview(MobileMirrorMode::Remote));
        assert!(remote.blocked);
        assert!(remote.uploads.is_empty());
        assert!(remote.downloads.is_empty());
        assert!(remote.delete_remote.is_empty());
        assert!(remote.move_to_trash.is_empty());
        let reason = remote.block_reason.unwrap_or_default();
        assert!(reason.contains("远端目录 ResearchFusion/test 不存在"), "{reason}");
        assert!(reason.contains("首次同步"), "{reason}");
    }
}
