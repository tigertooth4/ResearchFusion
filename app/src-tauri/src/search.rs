// 派生索引（SQLite FTS5 trigram）+ 库内搜索
// 约定：
//  - 索引库放 <项目>/.research-hub/index.db（已被 .gitignore 排除）。
//  - trigram 分词器支持中日韩子串匹配（SQLite ≥3.34，bundled 满足）；
//    查询过短 / MATCH 报错时回退 LIKE 扫描，保证任何关键词都有结果。
//  - 索引只读项目文本（md/txt/bib/tex），单文件 2MB 上限，跳过 .git/.research-hub/node_modules。

use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

const INDEXED_EXTS: [&str; 4] = ["md", "txt", "bib", "tex"];
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStats {
    pub files: usize,
    pub docs: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub rel: String,
    pub snippet: String,
}

// v0.13.3：无联网依赖的本地“轻量向量”检索——字符二元组特征哈希成 128 维向量，
// 再用余弦相似度做同义词/词形之外的模糊召回；与 FTS 词法结果用 RRF(k=60) 融合。
// 这不是神经网络 embedding，但离线、可复现、毫秒级，符合方案“不得引入联网依赖”的底线。
fn semantic_vector(text: &str) -> Vec<f32> {
    let chars: Vec<char> = text.chars().filter(|c| c.is_alphanumeric()).flat_map(|c| c.to_lowercase()).collect();
    let mut v = vec![0.0f32; 128];
    if chars.len() < 2 {
        return v;
    }
    for pair in chars.windows(2) {
        let mut h: u64 = 0xcbf29ce484222325;
        for c in pair {
            h ^= *c as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        let i = (h as usize) % v.len();
        v[i] += if (h >> 63) == 0 { 1.0 } else { -1.0 };
    }
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        for x in &mut v {
            *x /= norm;
        }
    }
    v
}

fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn semantic_rows(conn: &Connection, q: &str, limit: i64) -> Result<Vec<(String, String, f32)>, String> {
    let qv = semantic_vector(q);
    if qv.iter().all(|x| *x == 0.0) {
        return Ok(vec![]);
    }
    let mut stmt = conn.prepare("SELECT path, content FROM docs").map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut scored: Vec<(String, String, f32)> = Vec::new();
    for row in rows.flatten() {
        let score = cosine(&qv, &semantic_vector(&row.1));
        if score > 0.05 {
            scored.push((row.0, row.1, score));
        }
    }
    scored.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit.max(1) as usize);
    Ok(scored)
}

fn index_db(root: &str) -> Result<std::path::PathBuf, String> {
    let dir = crate::proj_abs(root, ".researchfusion")?;
    // 旧版 .research-hub/index.db 自动迁移
    if !dir.exists() {
        if let Ok(legacy) = crate::proj_abs(root, ".research-hub") {
            if legacy.exists() {
                let _ = std::fs::rename(&legacy, &dir);
            }
        }
    }
    Ok(dir.join("index.db"))
}

fn open_db(root: &str) -> Result<Connection, String> {
    let path = index_db(root)?;
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(path UNINDEXED, content, tokenize='trigram');",
    )
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

fn is_indexable(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| INDEXED_EXTS.contains(&e))
        .unwrap_or(false)
}

/// 递归收集项目内可索引文本文件（跳过 .git / .research-hub / node_modules / build）
fn collect_files(root: &Path) -> Vec<std::path::PathBuf> {
    let skip = [".git", ".researchfusion", ".research-hub", "node_modules", "build", "target"];
    let mut out = Vec::new();
    let mut walk = vec![root.to_path_buf()];
    while let Some(dir) = walk.pop() {
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                let name = e.file_name();
                let name = name.to_string_lossy();
                if skip.iter().any(|s| name == *s) {
                    continue;
                }
                if p.is_dir() {
                    walk.push(p);
                } else if is_indexable(&p) {
                    out.push(p);
                }
            }
        }
    }
    out.sort();
    out
}

pub fn index_rebuild_work(root: String) -> Result<IndexStats, String> {
    let job = crate::jobs::begin(&root, "index", &root, "index-rebuild")?;
    crate::jobs::start(&job)?;
    crate::jobs::update(&job, "indexing", 0, 0, "重建本地检索索引");
    let result: Result<IndexStats, String> = (|| {
        crate::jobs::check(&job)?;
        let mut conn = open_db(&root)?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch("DELETE FROM docs;").map_err(|e| e.to_string())?;
        let root_abs = crate::proj_abs(&root, "")?;
        let files = collect_files(&root_abs);
        let mut docs = 0usize;
        {
            let mut stmt = tx
                .prepare("INSERT INTO docs (path, content) VALUES (?1, ?2)")
                .map_err(|e| e.to_string())?;
            for p in &files {
                crate::jobs::check(&job)?;
                let meta = fs::metadata(p);
                let too_big = meta.as_ref().map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true);
                if too_big {
                    continue;
                }
                let Ok(text) = fs::read_to_string(p) else {
                    continue; // 二进制或非法 UTF-8，跳过
                };
                let rel = p.strip_prefix(&root_abs).unwrap_or(p).to_string_lossy().into_owned();
                stmt.execute(params![rel, text]).map_err(|e| e.to_string())?;
                docs += 1;
                crate::jobs::update(&job, "indexing", docs as u32, files.len() as u32, &format!("已索引 {docs}/{} 个文件", files.len()));
            }
        }
        crate::jobs::check(&job)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(IndexStats { files: files.len(), docs })
    })();
    match result {
        Ok(v) => {
            crate::jobs::complete(&job);
            Ok(v)
        }
        Err(e) => {
            crate::jobs::fail(&job, &e);
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn index_rebuild(root: String) -> Result<IndexStats, String> {
    tauri::async_runtime::spawn_blocking(move || index_rebuild_work(root))
        .await
        .map_err(|e| format!("索引重建任务异常：{e}"))?
}

/// 截出首个命中位置前 40 字符、后 120 字符的摘要（命中词加 ⟦⟧ 标记）
fn make_snippet(content: &str, needle: &str) -> String {
    let lower = content.to_lowercase();
    let lower_byte = lower.find(&needle.to_lowercase()).unwrap_or(0);
    let byte_pos = content
        .char_indices()
        .nth(lower[..lower_byte].chars().count())
        .map(|(i, _)| i)
        .unwrap_or(0);
    let start_char = content[..byte_pos].chars().count().saturating_sub(40);
    let start_idx = content
        .char_indices()
        .nth(start_char)
        .map(|(i, _)| i)
        .unwrap_or(0);
    let prefix = if start_char > 0 { "…" } else { "" };
    let body: String = content[start_idx..].chars().take(160).collect();
    let suffix = if content[start_idx..].chars().count() > 160 { "…" } else { "" };
    let marked = body.replacen(needle, &format!("⟦{needle}⟧"), 1);
    format!("{prefix}{marked}{suffix}")
}

pub fn index_search_work(root: String, query: String, limit: u32) -> Result<Vec<SearchHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let conn = open_db(&root)?;
    // 表为空则自动重建一次
    let n: i64 = conn
        .query_row("SELECT count(*) FROM docs", [], |r| r.get(0))
        .unwrap_or(0);
    if n == 0 {
        drop(conn);
        index_rebuild_work(root.clone())?;
        return index_search_work(root, query, limit);
    }
    let limit = limit.clamp(1, 100) as i64;

    // v0.13.0：先按原查询，再按双语术语组扩展；去重后保持原查询优先。
    let mut hits: Vec<SearchHit> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for term in crate::terms::expand_terms(q) {
        if hits.len() >= limit as usize {
            break;
        }
        for (rel, content) in lexical_rows(&conn, &term, limit)? {
            if hits.len() >= limit as usize {
                break;
            }
            if seen.insert(rel.clone()) {
                hits.push(SearchHit {
                    snippet: make_snippet(&content, &term),
                    rel,
                });
            }
        }
    }
    let lexical = hits;
    let semantic = semantic_rows(&conn, q, limit)?;
    // RRF：词法命中优先，轻量向量补召回；同一 rel 只出现一次，分数相加。
    let mut scores: HashMap<String, f64> = HashMap::new();
    for (i, h) in lexical.iter().enumerate() {
        *scores.entry(h.rel.clone()).or_insert(0.0) += 1.0 / (60.0 + i as f64 + 1.0);
    }
    let mut fused = lexical;
    let mut fused_rels: HashSet<String> = fused.iter().map(|h| h.rel.clone()).collect();
    for (i, (rel, content, _)) in semantic.iter().enumerate() {
        *scores.entry(rel.clone()).or_insert(0.0) += 0.7 / (60.0 + i as f64 + 1.0);
        if fused_rels.insert(rel.clone()) {
            fused.push(SearchHit { rel: rel.clone(), snippet: make_snippet(content, q) });
        }
    }
    fused.sort_by(|a, b| {
        scores.get(&b.rel).copied().unwrap_or(0.0).partial_cmp(&scores.get(&a.rel).copied().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal)
    });
    fused.truncate(limit as usize);
    Ok(fused)
}

#[tauri::command]
pub async fn index_search(root: String, query: String, limit: u32) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || index_search_work(root, query, limit))
        .await
        .map_err(|e| format!("索引搜索任务异常：{e}"))?
}

/// 单个查询词：先 FTS5 MATCH（trigram 支持 CJK 子串）；报错或无果回退 LIKE。
fn lexical_rows(conn: &Connection, q: &str, limit: i64) -> Result<Vec<(String, String)>, String> {
    let quoted = q.replace('"', "\"\"");
    let fts_sql = format!("SELECT path, content FROM docs WHERE docs MATCH '\"{quoted}\"' LIMIT {limit}");
    let rows: Result<Vec<(String, String)>, rusqlite::Error> = conn.prepare(&fts_sql).and_then(|mut s| {
        let it = s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        it.collect()
    });

    let rows = match rows.map_err(|e| e.to_string()) {
        Ok(rs) if !rs.is_empty() => rs,
        _ => {
            let like = format!("%{}%", q.replace('%', "\\%").replace('_', "\\_"));
            let mut s = conn
                .prepare("SELECT path, content FROM docs WHERE content LIKE ?1 ESCAPE '\\' LIMIT ?2")
                .map_err(|e| e.to_string())?;
            let it = s
                .query_map(params![like, limit], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            it.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        }
    };
    Ok(rows)
}

// ---------- git 历史（阶段 1 欠账：历史查看与单文件恢复） ----------

/// v0.12.8：快照/历史前确保项目自带 `.git`（导入项目、旧项目可能没有，
/// 或项目位于其它仓库内部但自身未初始化）。缺失时按项目创建同一规范初始化
/// （本地身份兜底 + 空基线提交），避免“not a git repository”或误操作父仓库。
pub(crate) fn ensure_git_repo(root: &str) -> Result<(), String> {
    let git_dir = std::path::Path::new(root).join(".git");
    if git_dir.exists() {
        return Ok(());
    }
    let _ = crate::git_stdout(root, &["init", "-b", "main"]);
    if crate::git_stdout(root, &["config", "user.email"]).is_err() {
        let _ = crate::git_stdout(root, &["config", "user.email", "research-hub@local"]);
        let _ = crate::git_stdout(root, &["config", "user.name", "FusionNotes"]);
    }
    let _ = crate::git_stdout(root, &["commit", "--allow-empty", "-m", "ResearchFusion 初始化"]);
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub time: String,
    pub message: String,
}

/// 快照列表（新→旧）
#[tauri::command]
pub fn git_log(root: String, limit: u32) -> Result<Vec<GitCommit>, String> {
    ensure_git_repo(&root)?;
    let out = crate::git_stdout(
        &root,
        &[
            "log",
            "--pretty=format:%h%x09%ci%x09%s",
            &format!("-{}", limit.clamp(1, 500)),
        ],
    )?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            Some(GitCommit {
                hash: it.next()?.to_string(),
                time: it.next()?.to_string(),
                message: it.next()?.to_string(),
            })
        })
        .collect())
}

/// 某篇文档（包括改名前的路径）的快照列表。`--follow` 让文档重命名后历史不断档。
#[tauri::command]
pub fn git_log_file(root: String, rel: String, limit: u32) -> Result<Vec<GitCommit>, String> {
    ensure_git_repo(&root)?;
    crate::proj_abs(&root, &rel)?;
    let out = crate::git_stdout(
        &root,
        &[
            "log",
            "--follow",
            "--pretty=format:%h%x09%ci%x09%s",
            &format!("-{}", limit.clamp(1, 500)),
            "--",
            &rel,
        ],
    )?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            Some(GitCommit {
                hash: it.next()?.to_string(),
                time: it.next()?.to_string(),
                message: it.next()?.to_string(),
            })
        })
        .collect())
}

/// 某次快照的文件清单（git diff-tree）
#[tauri::command]
pub fn git_show_names(root: String, rev: String) -> Result<Vec<String>, String> {
    // rev 必须是 git 输出给我们的哈希前缀（十六进制），拒绝其他字符防注入
    if !rev.chars().all(|c| c.is_ascii_hexdigit()) || rev.len() < 4 {
        return Err("非法的提交号".to_string());
    }
    let out = crate::git_stdout(&root, &["diff-tree", "--no-commit-id", "--name-only", "-r", &rev])?;
    Ok(out.lines().map(|s| s.to_string()).filter(|s| !s.is_empty()).collect())
}

/// 取某次快照中某个文件的内容
#[tauri::command]
pub fn git_show_file(root: String, rev: String, rel: String) -> Result<String, String> {
    if !rev.chars().all(|c| c.is_ascii_hexdigit()) || rev.len() < 4 {
        return Err("非法的提交号".to_string());
    }
    crate::proj_abs(&root, &rel)?; // 白名单校验（拒绝越界）
    crate::git_stdout(&root, &["show", &format!("{rev}:{rel}")])
}

/// 把某文件恢复到指定快照版本（工作区 + 暂存区）
#[tauri::command]
pub fn git_restore_file(root: String, rev: String, rel: String) -> Result<(), String> {
    if !rev.chars().all(|c| c.is_ascii_hexdigit()) || rev.len() < 4 {
        return Err("非法的提交号".to_string());
    }
    crate::proj_abs(&root, &rel)?;
    crate::git_stdout(&root, &["checkout", &rev, "--", &rel])?;
    Ok(())
}

// ---------- 单元测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snippet_marks_match_window() {
        let content = format!("{}目标词{}", "前".repeat(100), "后".repeat(100));
        let s = make_snippet(&content, "目标词");
        assert!(s.contains("⟦目标词⟧"));
        assert!(s.starts_with('…'));
        assert!(s.chars().count() <= 170);
    }

    #[test]
    fn search_rebuild_roundtrip() {
        let _guard = crate::jobs::test_lock().lock().unwrap();
        let base = std::env::temp_dir().join(format!("rh-search-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("notes")).unwrap();
        fs::write(base.join("notes/a.md"), "有限域上的椭圆曲线\n\n第二段提到 Gamma 函数").unwrap();
        fs::write(base.join("notes/b.md"), "The Schouten bracket measures the failure of a bivector.").unwrap();
        fs::write(base.join("project.md"), "项目声明区").unwrap();
        let root = base.display().to_string();
        let st = index_rebuild_work(root.clone()).unwrap();
        assert_eq!(st.docs, 3);
        // 中文子串
        let hits = index_search_work(root.clone(), "椭圆曲线".into(), 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].rel, "notes/a.md");
        assert!(hits[0].snippet.contains("椭圆曲线"));
        // 单字走 LIKE 回退
        let hits2 = index_search_work(root.clone(), "域".into(), 10).unwrap();
        assert_eq!(hits2.len(), 1);
        // v0.13.0：中文查询「Schouten 括号」经双语术语扩展命中英文正文
        let hits3 = index_search_work(root, "Schouten 括号".into(), 10).unwrap();
        assert!(hits3.iter().any(|h| h.rel == "notes/b.md"), "{hits3:?}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn semantic_vectors_match_shared_bigrams() {
        let q = semantic_vector("椭圆曲线");
        let d = semantic_vector("研究椭圆曲线上的几何性质");
        assert!(cosine(&q, &d) > 0.05);
        let en = semantic_vector("Schouten bracket");
        let en_doc = semantic_vector("bracket Schouten");
        assert!(cosine(&en, &en_doc) > 0.3);
    }

    #[test]
    fn git_log_file_follows_rename() {
        let _guard = crate::jobs::test_lock().lock().unwrap();
        let base = std::env::temp_dir().join(format!("rh-git-file-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("notes")).unwrap();
        let root = base.display().to_string();
        ensure_git_repo(&root).unwrap();
        let _ = crate::git_stdout(&root, &["config", "user.email", "test@local"]);
        let _ = crate::git_stdout(&root, &["config", "user.name", "Tester"]);

        fs::write(base.join("notes/a.md"), "one").unwrap();
        crate::git_stdout(&root, &["add", "notes/a.md"]).unwrap();
        crate::git_stdout(&root, &["commit", "-m", "first"]).unwrap();
        crate::git_stdout(&root, &["mv", "notes/a.md", "notes/b.md"]).unwrap();
        crate::git_stdout(&root, &["commit", "-m", "rename"]).unwrap();
        fs::write(base.join("notes/b.md"), "two").unwrap();
        crate::git_stdout(&root, &["add", "notes/b.md"]).unwrap();
        crate::git_stdout(&root, &["commit", "-m", "update"]).unwrap();

        let log = git_log_file(root, "notes/b.md".into(), 10).unwrap();
        assert!(log.iter().any(|c| c.message == "update"), "{log:?}");
        assert!(log.iter().any(|c| c.message == "rename"), "{log:?}");
        assert!(log.iter().any(|c| c.message == "first"), "{log:?}");
        let _ = fs::remove_dir_all(&base);
    }
}
