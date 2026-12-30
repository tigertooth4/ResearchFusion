// v0.13.1 / v0.9.1：iPad 笔记抽屉复用桌面的 NoteCard / 选区评注算法。
// 桌面 main.rs 的同一逻辑以桌面为单一事实来源；这里仅做模块适配与 JSON FFI。
use crate::{engine, proj_abs, refanchor};
use chrono::Local;
use std::fs;
use std::path::{Path, PathBuf};

/// 手写笔记 = notes/ 下的 .md（refs 字段只在这类文件上维护）
fn is_note_md(rel: &str) -> bool {
    rel.to_lowercase().ends_with(".md") && (rel.starts_with("notes/") || rel.contains("/notes/"))
}

/** 递归收集项目内的 .md 文件（跳过 .git / .research-hub / node_modules / target） */
fn collect_md_files(dir: &std::path::Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_dir() {
            if matches!(name.as_str(), ".git" | ".researchfusion" | ".research-hub" | "node_modules" | "target" | "build" | "dist") {
                continue;
            }
            collect_md_files(&p, out);
        } else if name.ends_with(".md") {
            out.push(p);
        }
    }
}

/// 行尾的 (x.y) 印刷编号。
fn trailing_paren_number(s: &str) -> Option<String> {
    let s = s.trim_end_matches(['。', '.', ',', '，']);
    let inner = s.strip_suffix(')')?.rsplit('(').next()?.to_string();
    if inner.is_empty() || inner.len() > 7 || inner.split('.').count() > 2 {
        return None;
    }
    if inner.chars().all(|c| c.is_ascii_digit() || c == '.') && inner.chars().any(|c| c.is_ascii_digit()) {
        Some(inner)
    } else {
        None
    }
}

/// 定理围栏头（"Theorem 2.1 ..." / "定理 2.1 ..."）的编号。
fn env_header_coord(h: &str) -> Option<String> {
    const KWS: &[&str] = &[
        "theorem", "thm", "lemma", "proposition", "corollary", "definition", "claim", "fact",
        "定理", "引理", "命题", "推论", "定义", "结论",
    ];
    let lower = h.to_lowercase();
    for kw in KWS {
        if let Some(pos) = lower.find(&kw.to_lowercase()) {
            if pos == 0 {
                let after = &h[kw.len()..];
                if after.chars().next().map(|c| !c.is_ascii_alphabetic()).unwrap_or(true) {
                    let raw: String = after
                        .trim_start()
                        .chars()
                        .take_while(|c| c.is_ascii_digit() || *c == '.')
                        .collect();
                    let parts: Vec<&str> = raw.split('.').filter(|p| !p.is_empty()).collect();
                    if !parts.is_empty() {
                        return Some(parts.iter().take(2).copied().collect::<Vec<_>>().join("."));
                    }
                }
            }
        }
    }
    None
}

// ---------- v0.10.55 被引卡片：手写笔记 → 目标文档右侧卡片栏 ----------

#[derive(serde::Serialize)]
pub struct NoteCard {
  note_rel: String,
  /** 笔记 refs 里的原始条目（@slug 或 @slug#coord） */
  entry: String,
  /** 解析到的目标锚点（kind:value，如 thm:2.1）；None = 文件级引用（卡片置顶） */
  anchor: Option<String>,
  /** 锚点显示文本（定理 2.1 / §3.2 / (3.5) / 第 7 页） */
  anchor_label: String,
  /** 目标位置已变动（坐标未命中，按同号/文件顶降级） */
  drifted: bool,
  /** 引用所在块（≤12 行 markdown） */
  excerpt: String,
  /** v0.13.0 Phase 0：统一证据锚点（目标文档当前 block 的 quote/prefix/suffix/hash）。
   *  文件级引用与无法定位的引用为 None；旧 coord-only 引用在读取时按当前锚点行补齐。 */
  #[serde(skip_serializing_if = "Option::is_none")]
  evidence: Option<refanchor::EvidenceRef>,
}

/// 从 front matter 里解析已有 refs 行（与 inject_fm_refs 的写出格式同配）。
fn parse_fm_refs(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.lines().collect();
    if lines.first().map(|l| l.trim()) != Some("---") {
        return Vec::new();
    }
    let Some(close) = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, l)| l.trim() == "---")
        .map(|(i, _)| i)
    else {
        return Vec::new();
    };
    lines[..close]
        .iter()
        .find(|l| l.trim_start().starts_with("refs:"))
        .map(|l| {
            let v = l.trim_start()["refs:".len()..].trim();
            v.trim_start_matches('[')
                .trim_end_matches(']')
                .split(',')
                .map(|s| s.trim().trim_matches(|c| c == '"' || c == '\'').to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 目标文档的锚点表：coord(kind:value) → 行号。页/节/定理/公式。
fn target_anchor_lines(text: &str) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    let mut in_math = false;
    // v0.11.76：围栏态跟踪——段落尾显式标签只在围栏外登记（围栏内行尾 {#thm:x} 属于围栏属性）
    let mut in_fence = false;
    for (i, l) in text.lines().enumerate() {
        let t = l.trim();
        if t.starts_with(":::") {
            let colon_n = t.chars().take_while(|c| *c == ':').count();
            let rest = &t[colon_n..];
            if rest.trim().is_empty() {
                in_fence = false;
                continue;
            }
            // 同行闭环（::: {.x} body :::）不改变围栏态
            if !rest.contains(":::") {
                in_fence = true;
            }
        }
        if let Some(rest) = t.strip_prefix("<!-- page") {
            let n: String = rest.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
            if !n.is_empty() {
                out.push((format!("page:{n}"), i));
            }
            continue;
        }
        if t.starts_with("::: {.") {
            // v0.11.72：围栏标签锚点——`::: {.theorem #thm:main}` 的 #标签 本身就是
            // 可引用坐标（笔记写 @slug#thm:main 时被引卡片直接挂到这个块上）。
            // 栅栏内所有 #kind:value 词元都登记（fenceKind 取第一个，这里宽松全取）。
            {
                let mut rest = t;
                while let Some(h) = rest.find('#') {
                    let after = &rest[h + 1..];
                    let coord: String = after
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.'))
                        .collect();
                    let mut pit = coord.split(':');
                    let kind = pit.next().unwrap_or("");
                    let val = pit.next().unwrap_or("");
                    // v0.11.75：裸标签 #cor（≡ cor:cor）同样登记为可引用坐标
                    let bare = val.is_empty()
                        && matches!(kind, "thm" | "lem" | "cor" | "prop" | "def" | "ass" | "rem" | "eg" | "exa");
                    if pit.next().is_none() && (!val.is_empty() || bare)
                        && !kind.is_empty()
                        && kind.chars().all(|c| c.is_ascii_lowercase())
                        && val.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                    {
                        out.push((if bare { format!("{kind}:{kind}") } else { coord.to_string() }, i));
                    }
                    rest = after;
                }
            }
            // 定理环境围栏头（下一非空行）
            for j in i + 1..text.lines().count().min(i + 8) {
                let h = text.lines().nth(j).map(str::trim).unwrap_or("");
                if h.is_empty() {
                    continue;
                }
                if h.starts_with(":::") {
                    break;
                }
                if let Some(v) = env_header_coord(h) {
                    out.push((format!("thm:{v}"), i));
                }
                break;
            }
            continue;
        }
        if let Some(h) = t.strip_prefix('#') {
            let h2 = h.trim_start_matches('#').trim_start();
            let num: String = h2.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
            let num = num.trim_end_matches('.');
            let rest = h2.get(num.len()..).unwrap_or("").trim_start_matches(['.', '、', ' ']);
            if !num.is_empty() && !rest.is_empty() {
                out.push((format!("sec:{num}"), i));
            }
            continue;
        }
        // v0.11.76：启发式环境段落的行尾显式标签（回填写入的 {#def:1} / {#cor} 等）→ 锚点，
        // 被引卡片/跳转与围栏标签同一坐标系（裸标签已归一为 cor:cor）
        if !in_fence && !in_math {
            if let Some(full) = engine::trailing_env_label(l) {
                out.push((full, i));
                continue;
            }
        }
        let dollar_count = t.matches("$$").count();
        if dollar_count > 0 {
            let tail = t.rsplit("$$").next().unwrap_or("").trim();
            if !in_math && dollar_count % 2 == 1 {
                in_math = true;
            } else if in_math {
                in_math = false;
                if let Some(v) = trailing_paren_number(tail) {
                    out.push((format!("eq:{v}"), i));
                }
            } else if let Some(v) = trailing_paren_number(tail) {
                out.push((format!("eq:{v}"), i));
            }
        }
    }
    out
}

/// 大小写不敏感的 @slug 行内匹配（笔记手写大小写随机，refs 已归一化小写）。
fn line_has_ref_ci(line: &str, slug: &str) -> bool {
    let lower = line.to_lowercase();
    let needle = format!("@{slug}");
    let mut idx = 0usize;
    while let Some(pos) = lower[idx..].find(&needle) {
        let abs = idx + pos;
        let before_ok = abs == 0
            || !lower[..abs]
                .chars()
                .next_back()
                .map(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '_' | '.' | '-' | '/' | '\\'))
                .unwrap_or(false);
        if before_ok {
            return true;
        }
        idx = abs + needle.len();
    }
    false
}

/// 笔记里包含该引用的块（段落/列表/围栏内容），封顶 12 行；找不到行则取 refs 行后的首段。
fn excerpt_for_ref(text: &str, slug: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let fm_end = if lines.first().map(|l| l.trim()) == Some("---") {
        lines
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, l)| l.trim() == "---")
            .map(|(i, _)| i + 1)
            .unwrap_or(0)
    } else {
        0
    };
    let mut hit = None;
    for (i, l) in lines.iter().enumerate().skip(fm_end) {
        if line_has_ref_ci(l, slug) {
            hit = Some(i);
            break;
        }
    }
    let Some(i) = hit else {
        return String::new();
    };
    // 向上扩到块首（空行/标题/页锚/围栏界停）
    let boundary = |l: &str| {
        let t = l.trim_start();
        // v0.11.72：`[/]` 是引用区域的显式收尾标记（用户手写可选）——
        // 与空行/标题/页锚/围栏同级截断摘录区
        t.is_empty() || t == "[/]" || t.starts_with('#') || t.starts_with("<!--") || t.starts_with(":::")
    };
    let mut start = i;
    while start > fm_end && !boundary(lines[start - 1]) {
        start -= 1;
    }
    let mut end = i;
    while end + 1 < lines.len() && !boundary(lines[end + 1]) && end + 1 - start < 12 {
        end += 1;
    }
    lines[start..=end.min(start + 11)].join("\n")
}

/// 目录名 → bundle base（去尾部 .md，兼容 <name>.md/ 新目录）。
fn dir_base(dir: &str) -> String {
    dir.strip_suffix(".md")
        .or_else(|| dir.strip_suffix(".MD"))
        .unwrap_or(dir)
        .to_string()
}

/// 目标 rel 的可被 @ 引用的 slug 集合。
fn target_slugs(rel: &str) -> Vec<String> {
    let lower = rel.to_lowercase();
    if !lower.ends_with(".md") {
        return Vec::new();
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() == 3
        && parts[0] == "literature"
        && (parts[2].ends_with(".md") || parts[2].ends_with(".MD"))
    {
        return vec![dir_base(parts[1])];
    }
    if parts.len() == 3
        && parts[0] == "notes"
        && (parts[2].ends_with(".md") || parts[2].ends_with(".MD"))
    {
        return vec![dir_base(parts[1])];
    }
    rel.rsplit('/')
        .next()
        .and_then(|n| n.strip_suffix(".md").or_else(|| n.strip_suffix(".MD")))
        .map(|s| vec![s.to_string()])
        .unwrap_or_default()
}

/// 坐标 → 目标文档锚点（命中 / 同号跨类降级 / 未命中）；供被引卡片与融合气泡共用。
fn resolve_anchor(
    coord: &str,
    anchors: &[(String, usize)],
) -> (Option<String>, String, bool) {
    if anchors.iter().any(|(k, _)| k == coord) {
        return (Some(coord.to_string()), coord_label(coord), false);
    }
    let kind = coord.split(':').next().unwrap_or("");
    let num = coord.get(kind.len() + 1..).unwrap_or("");
    let cand = ["thm", "eq", "sec", "page"]
        .iter()
        .map(|k| format!("{k}:{num}"))
        .find(|key| anchors.iter().any(|(k, _)| k == key));
    match cand {
        Some(key) => (Some(key.clone()), format!("{}（位置已变动）", coord_label(&key)), true),
        None => (None, String::new(), true),
    }
}

/// 哪些手写笔记引用了本文档、引用位置解析为何（卡片栏数据源）。
/// 只扫各笔记的 front matter refs 行（正文不读全量逐行，refs 是归一化镜像）。
pub fn note_cards(root: String, rel: String) -> Result<Vec<NoteCard>, String> {
    let slugs = target_slugs(&rel);
    if slugs.is_empty() {
        return Ok(Vec::new());
    }
    let base = proj_abs(&root, "")?;
    let target_text = fs::read_to_string(base.join(&rel)).unwrap_or_default();
    let anchors = target_anchor_lines(&target_text);

    let mut note_files = Vec::new();
    let notes_dir = base.join("notes");
    if notes_dir.is_dir() {
        collect_md_files(&notes_dir, &mut note_files);
    }
    let mut out: Vec<NoteCard> = Vec::new();
    for p in note_files {
        let note_rel = p
            .strip_prefix(&base)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if note_rel == rel {
            continue; // 自己引自己不显示
        }
        let Ok(text) = fs::read_to_string(&p) else { continue };
        for entry in parse_fm_refs(&text) {
            let body = entry.trim_start_matches('@');
            let (slug, coord) = match body.find('#') {
                Some(k) => (&body[..k], Some(&body[k + 1..])),
                None => (body, None),
            };
            if slug.is_empty() || !slugs.iter().any(|s| s.eq_ignore_ascii_case(slug)) {
                continue;
            }
            let (anchor, anchor_label, drifted) = match coord {
                None => (None, String::new(), false),
                Some(c) => resolve_anchor(c, &anchors),
            };
            let evidence = anchor.as_deref().and_then(|a| {
                anchors
                    .iter()
                    .find(|(k, _)| k == a)
                    .and_then(|(_, ln)| refanchor::evidence_at_line(&rel, a, &target_text, *ln))
            });
            let excerpt = excerpt_for_ref(&text, slug);
            out.push(NoteCard {
                note_rel: note_rel.clone(),
                entry: entry.clone(),
                anchor,
                anchor_label,
                drifted,
                excerpt,
                evidence,
            });
        }
    }
    // v0.12.29：融合稿「读书笔记」自动块里的笔记气泡（notes_autolink 写入；笔记原文不动）
    for (note_rel, coord, excerpt, stored_evidence) in parse_fusion_bubbles(&target_text) {
        let (mut anchor, mut anchor_label, mut drifted) = match coord.clone() {
            Some(c) => resolve_anchor(&c, &anchors),
            None => (None, String::new(), false),
        };
        // v0.13.0 EvidenceRef：旧 coord 命中失败时，用 bubble 里保存的 quote 做重定位；
        // 重定位成功（Relocated）即把 anchor 刷到新位置，UI 不再显示「位置已变动」。
        let mut evidence = stored_evidence;
        if let Some(ev) = evidence.clone() {
            if anchor.is_none() {
                let r = refanchor::resolve_evidence(&target_text, &ev, &anchors);
                match r.status {
                    refanchor::RefStatus::Relocated => {
                        if let Some(nb) = r.refreshed.as_ref() {
                            anchor = Some(nb.block_id.clone());
                            anchor_label = coord_label(&nb.block_id);
                            drifted = false;
                        }
                    }
                    refanchor::RefStatus::Found => {
                        drifted = false;
                    }
                    refanchor::RefStatus::Drifted => {}
                }
            }
        }
        if evidence.is_none() {
            evidence = anchor.as_deref().and_then(|a| {
                anchors
                    .iter()
                    .find(|(k, _)| k == a)
                    .and_then(|(_, ln)| refanchor::evidence_at_line(&rel, a, &target_text, *ln))
            });
        }
        if out.iter().any(|x| x.note_rel == note_rel && x.anchor == anchor) {
            continue; // 与笔记 front matter refs 重复时只保留一份
        }
        out.push(NoteCard {
            note_rel,
            entry: "fusion".into(),
            anchor,
            anchor_label,
            drifted,
            excerpt,
            evidence,
        });
    }
    // 排序：有锚点的按锚点、文件级置后；同锚点按笔记路径
    out.sort_by(|a, b| {
        (a.anchor.is_none(), a.anchor.clone().unwrap_or_default(), &a.note_rel)
            .cmp(&(b.anchor.is_none(), b.anchor.clone().unwrap_or_default(), &b.note_rel))
    });
    Ok(out)
}

/// 锚点坐标的显示标签（定理 2.1 / §3.2 / (3.5) / 第 7 页）。
fn coord_label(full: &str) -> String {
    let kind = full.split(':').next().unwrap_or("");
    let v = full.split(':').nth(1).unwrap_or("");
    match kind {
        "thm" => format!("定理 {v}"),
        "lem" => format!("引理 {v}"),
        "cor" => format!("推论 {v}"),
        "prop" => format!("命题 {v}"),
        "def" => format!("定义 {v}"),
        "ass" => format!("假设 {v}"),
        "rem" => format!("注记 {v}"),
        "eg" => format!("例 {v}"),
        "exa" => format!("例题 {v}"),
        "sec" => format!("§{v}"),
        "eq" => format!("({v})"),
        "page" => format!("第 {v} 页"),
        _ => full.to_string(),
    }
}

/// 解析融合稿「读书笔记」段里的自动气泡（rf-note 注释 + 紧随的 > 引文块）。
fn parse_fusion_bubbles(text: &str) -> Vec<(String, Option<String>, String, Option<refanchor::EvidenceRef>)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let mut in_sec = false;
    let mut i = 0usize;
    while i < lines.len() {
        let t = lines[i].trim();
        if t == "## 读书笔记" {
            in_sec = true;
            i += 1;
            continue;
        }
        if in_sec && t.starts_with("## ") {
            in_sec = false;
        }
        if in_sec {
            if let Some(args) = t.strip_prefix("<!-- rf-note ").and_then(|r| r.strip_suffix("-->")) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(args.trim()) {
                    let note = v.get("note").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let coord = v.get("coord").and_then(|x| x.as_str()).map(str::to_string);
                    let evidence: Option<refanchor::EvidenceRef> = v
                        .get("evidence")
                        .and_then(|e| serde_json::from_value(e.clone()).ok());
                    let mut ex: Vec<String> = Vec::new();
                    let mut j = i + 1;
                    while j < lines.len() {
                        let lt = lines[j].trim_end();
                        if let Some(q) = lt.strip_prefix("> ") {
                            ex.push(q.to_string());
                        } else if lt == ">" {
                            ex.push(String::new());
                        } else {
                            break;
                        }
                        j += 1;
                    }
                    if !note.is_empty() {
                        out.push((note, coord, ex.join("\n"), evidence));
                    }
                    i = j;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

// ---------- v0.13.0 Phase 1：段落操作条 → 直接追加带 EvidenceRef 的读者评注 ----------

#[derive(serde::Serialize)]
pub struct ParagraphNoteAdded {
    note_rel: String,
    anchor: String,
}

/// 选区「加笔记」：不弹编辑器，直接把引用块 + 评注追加到当前论文的阅读笔记。
/// 优先沿用 `note_rel`（如果传入）或最近修改的引用该论文的手写笔记；没有则新建
/// `notes/<日期>-<slug>-reading.md`。同时写 `[@slug#anchor]`（供 refs 自动镜像）
/// 和隐藏的 `<!-- rf-evidence {...} -->`（可恢复的 EvidenceRef）。
pub fn paragraph_note_add(
    root: String,
    rel: String,
    anchor: String,
    quote: String,
    comment: String,
    note_rel: Option<String>,
) -> Result<ParagraphNoteAdded, String> {
    let quote = quote.trim();
    let comment = comment.trim();
    if quote.is_empty() {
        return Err("选区为空，无法添加评注".into());
    }
    if comment.is_empty() {
        return Err("读者评注不能为空".into());
    }
    let target_text = fs::read_to_string(proj_abs(&root, &rel)?).map_err(|e| format!("读取论文失败：{e}"))?;
    let anchors = target_anchor_lines(&target_text);
    let (_, line) = anchors
        .iter()
        .find(|(k, _)| k == &anchor)
        .ok_or_else(|| format!("未找到锚点 {anchor}"))?;
    let evidence = refanchor::evidence_at_line(&rel, &anchor, &target_text, *line)
        .ok_or_else(|| "该锚点位置无法生成 EvidenceRef".to_string())?;
    let slug = target_slugs(&rel)
        .into_iter()
        .next()
        .or_else(|| {
            Path::new(&rel)
                .file_stem()
                .map(|s| s.to_string_lossy().to_lowercase())
        })
        .ok_or_else(|| "无法确定论文 slug".to_string())?;
    let base = proj_abs(&root, "")?;

    // 目标笔记：显式传入 → 最近修改的、front matter refs 命中本文的 notes/*.md
    let mut note_rel = note_rel.filter(|r| is_note_md(r) && base.join(r).is_file());
    if note_rel.is_none() {
        let mut candidates: Vec<String> = note_cards(root.clone(), rel.clone())
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.entry != "fusion")
            .map(|c| c.note_rel)
            .collect();
        candidates.sort();
        candidates.dedup();
        candidates.sort_by_key(|r| {
            fs::metadata(base.join(r))
                .and_then(|m| m.modified())
                .ok()
                .map(|t| std::cmp::Reverse(t))
        });
        note_rel = candidates.into_iter().next();
    }

    let date = Local::now().format("%Y-%m-%d").to_string();
    let (used_rel, mut text) = match note_rel {
        Some(r) => {
            let t = fs::read_to_string(base.join(&r)).map_err(|e| format!("读取笔记失败：{e}"))?;
            (r, t)
        }
        None => {
            // 新建论文阅读笔记；同一天重名则加序号
            let mut r = format!("notes/{date}-{slug}-reading.md");
            let mut i = 2usize;
            while base.join(&r).exists() {
                r = format!("notes/{date}-{slug}-reading-{i}.md");
                i += 1;
            }
            let title = format!("阅读笔记 · {slug}");
            let t = format!(
                "---\ntitle: \"{title}\"\ntype: 灵感\nstatus: 草稿\nimportance: 3\ncreated: {date}\n---\n\n# {title}\n"
            );
            (r, t)
        }
    };

    let qblock = quote
        .lines()
        .map(|l| format!("> {}", l.trim_end()))
        .collect::<Vec<_>>()
        .join("\n");
    let ev_json = serde_json::to_string(&evidence).unwrap_or_else(|_| "{}".into());
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!(
        "\n{qblock}\n\n<!-- rf-evidence {ev_json} -->\n\n{comment}\n\n参见 [@{slug}#{anchor}]。\n"
    ));

    // 正文里的块引用自动镜像进 front matter refs（与普通笔记同一机制）。
    let refs = engine::parse_note_refs(&text);
    let final_text = engine::inject_fm_refs(&text, &refs).unwrap_or(text);
    let abs = proj_abs(&root, &used_rel)?;
    if let Some(p) = abs.parent() {
        fs::create_dir_all(p).map_err(|e| format!("创建笔记目录失败：{e}"))?;
    }
    fs::write(&abs, final_text).map_err(|e| format!("写入笔记失败：{e}"))?;
    Ok(ParagraphNoteAdded { note_rel: used_rel, anchor })
}

// ---------- v0.13.1 / v0.9.1：iPad NoteDrawer 的共用 Rust 数据 ----------

fn note_front_matter(text: &str) -> (Vec<(String, String)>, usize) {
    let lines: Vec<&str> = text.lines().collect();
    if lines.first().map(|l| l.trim()) != Some("---") {
        return (Vec::new(), 0);
    }
    let Some(close) = lines.iter().enumerate().skip(1).find(|(_, l)| l.trim() == "---").map(|(i, _)| i) else {
        return (Vec::new(), 0);
    };
    let mut out = Vec::new();
    for l in &lines[1..close] {
        if let Some((k, v)) = l.split_once(':') {
            out.push((k.trim().to_lowercase(), v.trim().trim_matches(['"', '\'']).to_string()));
        }
    }
    (out, close + 1)
}

/// 一条笔记的展示元数据：type/status/title，以及问题笔记是否已有回答。
pub fn note_meta(root: &str, note_rel: &str) -> Result<serde_json::Value, String> {
    let text = fs::read_to_string(proj_abs(root, note_rel)?).map_err(|e| format!("读取笔记失败：{e}"))?;
    let (fm, fm_end) = note_front_matter(&text);
    let get = |key: &str| {
        fm.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()).unwrap_or_default()
    };
    let typ = get("type");
    let status = get("status");
    let title = text
        .lines()
        .find(|l| l.trim_start().starts_with("# "))
        .map(|l| l.trim_start().trim_start_matches("# ").trim().to_string())
        .unwrap_or_default();
    let mut answered = matches!(
        status.to_lowercase().as_str(),
        "answered" | "resolved" | "done" | "已完成" | "已解决"
    );
    if !answered {
        let lines: Vec<&str> = text.lines().collect();
        let mut i = fm_end;
        while i < lines.len() {
            let h = lines[i].trim();
            let lower = h.to_lowercase();
            let is_answer = h.starts_with("## ")
                && (h.contains("回答") || h.contains("结论") || lower.contains("answer"));
            if !is_answer {
                i += 1;
                continue;
            }
            i += 1;
            while i < lines.len() && !lines[i].trim_start().starts_with("## ") {
                let body = lines[i].trim();
                if !body.is_empty() && !body.starts_with("<!--") && body != "[/]" {
                    answered = true;
                    break;
                }
                i += 1;
            }
            if answered {
                break;
            }
        }
    }
    Ok(serde_json::json!({
        "type": typ,
        "status": status,
        "title": title,
        "answered": answered,
    }))
}

/// NoteDrawer 一次拿全：NoteCard + 笔记元数据 + 全局提案箱（Rust 单一数据源）。
pub fn note_drawer(root: &str, rel: &str) -> Result<serde_json::Value, String> {
    let cards = note_cards(root.to_string(), rel.to_string())?;
    let mut metas = serde_json::Map::new();
    for c in &cards {
        if !metas.contains_key(&c.note_rel) {
            let meta = note_meta(root, &c.note_rel).unwrap_or_else(|_| serde_json::json!({}));
            metas.insert(c.note_rel.clone(), meta);
        }
    }
    let proposals = crate::proposals::list_proposals(root).unwrap_or_default();
    Ok(serde_json::json!({
        "notes": cards,
        "metas": metas,
        "proposals": proposals,
    }))
}

fn hl_sidecar_rel(md_rel: &str) -> String {
    if md_rel.len() >= 3 && md_rel[md_rel.len() - 3..].eq_ignore_ascii_case(".md") {
        format!("{}.rfhl.json", &md_rel[..md_rel.len() - 3])
    } else {
        format!("{md_rel}.rfhl.json")
    }
}

/// 读取 `.rfhl.json` 的 highlights 数组；首次划线尚无 sidecar 时返回空数组。
pub fn load_highlights(root: &str, rel: &str) -> Result<serde_json::Value, String> {
    let path = proj_abs(root, &hl_sidecar_rel(rel))?;
    if !path.exists() {
        return Ok(serde_json::json!([]));
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读取高亮失败：{e}"))?;
    let value: serde_json::Value = serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({}));
    Ok(value
        .get("highlights")
        .and_then(|h| h.as_array())
        .cloned()
        .map(serde_json::Value::Array)
        .unwrap_or_else(|| serde_json::json!([])))
}

/// 选区「划线」：与桌面 fusion.ts addHighlight 写同一 `.rfhl.json` 格式并去重。
/// 返回 `{added, highlights}`，前端无需再读一次 sidecar。
pub fn add_highlight(root: &str, rel: &str, quote: &str) -> Result<serde_json::Value, String> {
    add_highlight_color(root, rel, quote, "#ffe58a", None)
}

fn normalize_highlight_color(color: &str) -> Result<String, String> {
    let color = color.trim().to_ascii_lowercase();
    if color.is_empty() {
        return Ok("#ffe58a".to_string());
    }
    if color.len() == 7
        && color.starts_with('#')
        && color[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        return Ok(color);
    }
    Err("高亮颜色格式无效".to_string())
}

/// 带指定高亮背景色的「划线」（v0.13.38 三端色卡）。
pub fn add_highlight_color(
    root: &str,
    rel: &str,
    quote: &str,
    color: &str,
    locator_json: Option<&str>,
) -> Result<serde_json::Value, String> {
    let color = normalize_highlight_color(color)?;
    let q = quote.trim();
    let norm = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    let path = proj_abs(root, &hl_sidecar_rel(rel))?;
    let mut doc: serde_json::Value = if path.exists() {
        fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| serde_json::json!({}))
    } else {
        serde_json::json!({})
    };
    if !doc.is_object() {
        doc = serde_json::json!({});
    }
    let mut list: Vec<serde_json::Value> = doc
        .get("highlights")
        .and_then(|h| h.as_array())
        .cloned()
        .unwrap_or_default();
    let locator_val = locator_json
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .filter(|v| v.is_object());
    let dup = list.iter().any(|h| {
        if let Some(new_loc) = locator_val.as_ref() {
            if let Some(old_loc) = h.get("locator") {
                let same_loc = old_loc.get("start") == new_loc.get("start")
                    && old_loc.get("end") == new_loc.get("end")
                    && old_loc.get("textHash") == new_loc.get("textHash");
                return same_loc;
            }
        }
        h.get("quote")
            .and_then(|q| q.as_str())
            .map(|old| norm(old) == norm(q))
            .unwrap_or(false)
    });
    if norm(q).chars().count() < 4 || dup {
        return Ok(serde_json::json!({ "added": false, "highlights": list }));
    }
    let mut rec = serde_json::json!({
        "quote": q,
        "color": color,
        "type": "高亮",
        "ok": true,
    });
    if let Some(locator) = locator_val {
        rec["locator"] = locator;
    }
    list.push(rec);
    let version = doc.get("version").and_then(|v| v.as_u64()).unwrap_or(1);
    let source = doc.get("source").and_then(|v| v.as_str()).unwrap_or("selection").to_string();
    doc["version"] = serde_json::json!(version);
    doc["source"] = serde_json::json!(source);
    doc["fusedAt"] = serde_json::json!(chrono::Utc::now().to_rfc3339());
    doc["highlights"] = serde_json::Value::Array(list.clone());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建高亮目录失败：{e}"))?;
    }
    fs::write(&path, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入高亮失败：{e}"))?;
    Ok(serde_json::json!({ "added": true, "highlights": list }))
}

/// 高亮区域右键/点按换色：按去空白 quote 找到并改色，不增加或删除条目。
pub fn set_highlight_color(
    root: &str,
    rel: &str,
    quote: &str,
    color: &str,
) -> Result<serde_json::Value, String> {
    let color = normalize_highlight_color(color)?;
    let norm = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    let target = norm(quote);
    let path = proj_abs(root, &hl_sidecar_rel(rel))?;
    if target.is_empty() || !path.exists() {
        return Ok(serde_json::json!({ "updated": false, "highlights": [] }));
    }
    let mut doc: serde_json::Value = fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if !doc.is_object() {
        return Ok(serde_json::json!({ "updated": false, "highlights": [] }));
    }
    let mut list: Vec<serde_json::Value> = doc
        .get("highlights")
        .and_then(|h| h.as_array())
        .cloned()
        .unwrap_or_default();
    let mut updated = false;
    for h in list.iter_mut() {
        let same = h
            .get("quote")
            .and_then(|q| q.as_str())
            .map(|old| norm(old) == target)
            .unwrap_or(false);
        if same {
            h["color"] = serde_json::json!(color);
            h["ok"] = serde_json::json!(true);
            updated = true;
        }
    }
    if !updated {
        return Ok(serde_json::json!({ "updated": false, "highlights": list }));
    }
    doc["fusedAt"] = serde_json::json!(chrono::Utc::now().to_rfc3339());
    doc["highlights"] = serde_json::Value::Array(list.clone());
    fs::write(&path, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?)
        .map_err(|e| format!("写入高亮失败：{e}"))?;
    Ok(serde_json::json!({ "updated": true, "highlights": list }))
}

/// 取消划线：按去空白后的 quote 匹配，从 `.rfhl.json` 删除对应高亮并写回。
/// 返回 `{removed, highlights}`，前端据此重绘。
pub fn remove_highlight(root: &str, rel: &str, quote: &str) -> Result<serde_json::Value, String> {
    let norm = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
    let target = norm(quote);
    let path = proj_abs(root, &hl_sidecar_rel(rel))?;
    if target.is_empty() || !path.exists() {
        return Ok(serde_json::json!({ "removed": false, "highlights": serde_json::Value::Array(vec![]) }));
    }
    let mut doc: serde_json::Value = fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if !doc.is_object() {
        return Ok(serde_json::json!({ "removed": false, "highlights": serde_json::Value::Array(vec![]) }));
    }
    let list: Vec<serde_json::Value> = doc
        .get("highlights")
        .and_then(|h| h.as_array())
        .cloned()
        .unwrap_or_default();
    let before = list.len();
    let kept: Vec<serde_json::Value> = list
        .into_iter()
        .filter(|h| {
            h.get("quote")
                .and_then(|q| q.as_str())
                .map(|old| norm(old) != target)
                .unwrap_or(true)
        })
        .collect();
    let removed = kept.len() != before;
    if removed {
        doc["fusedAt"] = serde_json::json!(chrono::Utc::now().to_rfc3339());
        doc["highlights"] = serde_json::Value::Array(kept.clone());
        fs::write(&path, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?)
            .map_err(|e| format!("写入高亮失败：{e}"))?;
    }
    Ok(serde_json::json!({ "removed": removed, "highlights": kept }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    const PAPER_REL: &str = "literature/demo/demo-fusion.md";
    const PAPER: &str = "## 1 引言\n\n这里先介绍背景。\n\n::: {.theorem #thm:1.1}\nTheorem 1.1. 能量守恒成立。\n:::\n\n## 2 后文\n";
    const QUOTE: &str = "Theorem 1.1. 能量守恒成立。";

    fn temp_root(tag: &str) -> String {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "rf-noteindex-{tag}-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(root.join("literature/demo")).unwrap();
        fs::create_dir_all(root.join("notes")).unwrap();
        fs::write(root.join(PAPER_REL), PAPER).unwrap();
        root.to_string_lossy().into_owned()
    }

    #[test]
    fn note_drawer_reads_cards_after_paragraph_note_add() {
        let root = temp_root("drawer");
        let added = paragraph_note_add(
            root.clone(),
            PAPER_REL.into(),
            "thm:1.1".into(),
            QUOTE.into(),
            "这是一条选区评注".into(),
            None,
        )
        .unwrap();
        assert!(added.note_rel.starts_with("notes/"));
        assert!(added.note_rel.ends_with("-reading.md"));
        let note_text = fs::read_to_string(Path::new(&root).join(&added.note_rel)).unwrap();
        assert!(note_text.contains("这是一条选区评注"));
        assert!(note_text.contains("rf-evidence"));
        assert!(note_text.contains("demo#thm:1.1"));

        let drawer = note_drawer(&root, PAPER_REL).unwrap();
        let notes = drawer["notes"].as_array().unwrap();
        assert!(!notes.is_empty());
        let card = notes
            .iter()
            .find(|c| c["note_rel"].as_str() == Some(added.note_rel.as_str()))
            .unwrap();
        assert_eq!(card["anchor"].as_str(), Some("thm:1.1"));
        assert_eq!(card["drifted"].as_bool(), Some(false));
        assert!(card["evidence"]["text_hash"].as_str().is_some());
        assert!(drawer["metas"][&added.note_rel]["title"].as_str().is_some());
        assert!(drawer["proposals"].is_array());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn note_meta_detects_answer_and_drawer_keeps_question_type() {
        let root = temp_root("meta");
        let q_rel = "notes/question.md";
        fs::write(
            Path::new(&root).join(q_rel),
            "---\ntitle: \"为什么\"\ntype: question\nstatus: 草稿\nrefs: [@demo#thm:1.1]\n---\n\n# 为什么能量守恒？\n\n## 回答\n\n能量可逆转换。\n",
        )
        .unwrap();
        let meta = note_meta(&root, q_rel).unwrap();
        assert_eq!(meta["type"].as_str(), Some("question"));
        assert_eq!(meta["answered"].as_bool(), Some(true));
        let drawer = note_drawer(&root, PAPER_REL).unwrap();
        assert_eq!(drawer["metas"][q_rel]["type"].as_str(), Some("question"));
        assert!(drawer["notes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["note_rel"].as_str() == Some(q_rel)));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn add_highlight_dedups_whitespace_and_loads_from_the_sidecar() {
        let root = temp_root("highlight");
        let rel = "literature/demo/demo-fusion.md";
        let target = Path::new(&root).join(rel);
        assert_eq!(load_highlights(&root, rel).unwrap().as_array().unwrap().len(), 0);
        let first = add_highlight(&root, rel, "  能量 守恒  ").unwrap();
        assert_eq!(first["added"].as_bool(), Some(true));
        assert_eq!(first["highlights"].as_array().unwrap().len(), 1);
        assert_eq!(first["highlights"][0]["quote"].as_str(), Some("能量 守恒"));
        assert_eq!(first["highlights"][0]["color"].as_str(), Some("#ffe58a"));
        let again = add_highlight(&root, rel, "能量守恒").unwrap();
        assert_eq!(again["added"].as_bool(), Some(false));
        assert_eq!(again["highlights"].as_array().unwrap().len(), 1);
        let short = add_highlight(&root, rel, "ab").unwrap();
        assert_eq!(short["added"].as_bool(), Some(false));
        let loaded = load_highlights(&root, rel).unwrap();
        assert_eq!(loaded.as_array().unwrap().len(), 1);
        assert_eq!(loaded[0]["quote"].as_str(), Some("能量 守恒"));
        let sidecar = target.with_file_name("demo-fusion.rfhl.json");
        assert!(sidecar.is_file(), "highlight sidecar should be adjacent to the paper");
        let doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(&sidecar).unwrap()).unwrap();
        assert_eq!(doc["source"].as_str(), Some("selection"));
        assert_eq!(doc["version"].as_u64(), Some(1));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn remove_highlight_drops_matching_quote() {
        let root = temp_root("remove-highlight");
        let rel = "literature/demo/demo-fusion.md";
        add_highlight(&root, rel, "能量 守恒").unwrap();
        add_highlight(&root, rel, "另一段要高亮的文字").unwrap();
        let res = remove_highlight(&root, rel, "能量守恒").unwrap();
        assert_eq!(res["removed"].as_bool(), Some(true));
        let left = res["highlights"].as_array().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0]["quote"].as_str(), Some("另一段要高亮的文字"));
        assert_eq!(load_highlights(&root, rel).unwrap().as_array().unwrap().len(), 1);
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn add_highlight_color_and_set_highlight_color_round_trip() {
        let root = temp_root("highlight-color");
        let rel = "literature/demo/demo-fusion.md";
        let first = add_highlight_color(&root, rel, "  能量 守恒  ", "#C4E2FF", None).unwrap();
        assert_eq!(first["added"].as_bool(), Some(true));
        assert_eq!(first["highlights"][0]["color"].as_str(), Some("#c4e2ff"));

        let changed = set_highlight_color(&root, rel, "能量 守恒", "#ffc8b8").unwrap();
        assert_eq!(changed["updated"].as_bool(), Some(true));
        assert_eq!(changed["highlights"][0]["color"].as_str(), Some("#ffc8b8"));
        let loaded = load_highlights(&root, rel).unwrap();
        assert_eq!(loaded[0]["color"].as_str(), Some("#ffc8b8"));

        let missing = set_highlight_color(&root, rel, "不存在的引文", "#bdebcf").unwrap();
        assert_eq!(missing["updated"].as_bool(), Some(false));
        assert!(add_highlight_color(&root, rel, "另一段要高亮的文字", "not-a-color", None).is_err());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn add_highlight_with_locator_persists_semantic_formula() {
        let root = temp_root("highlight-locator");
        let rel = "literature/demo/demo-fusion.md";
        let locator = r#"{"version":1,"start":43,"end":44,"textHash":"811c9dc5","formula":{"formula":1,"start":1,"end":5,"tex":"a^{2} + b","display":true}}"#;
        let added = add_highlight_color(&root, rel, "$$\na^{2} + b\n$$", "#bdebcf", Some(locator)).unwrap();
        assert_eq!(added["added"].as_bool(), Some(true));
        assert_eq!(added["highlights"][0]["locator"]["formula"]["tex"].as_str(), Some("a^{2} + b"));
        let loaded = load_highlights(&root, rel).unwrap();
        assert_eq!(loaded[0]["locator"]["formula"]["start"].as_u64(), Some(1));
        assert_eq!(loaded[0]["locator"]["formula"]["end"].as_u64(), Some(5));
        fs::remove_dir_all(root).ok();
    }
}
