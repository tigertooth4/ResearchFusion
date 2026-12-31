//! 项目技能（Skills）：内置研究技能 + 项目自定义 `SKILL.md`。
//!
//! 目录约定：`.research/skills/<id>/SKILL.md`（随项目 git / WebDAV 同步）。
//! 文件格式：
//! ```markdown
//! ---
//! name: 文献综述
//! description: 按主题综述项目内文献，逐条给出证据
//! ---
//! 正文（给模型的工作指引）...
//! ```
//! 系统提示只注入技能目录（id + 名称 + 描述），模型需要时通过 `load_skill` 读取正文；
//! 项目同名 id 覆盖内置技能。全部为纯文件操作，可被桌面与 iOS 共享模块复用。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

pub const SKILLS_DIR: &str = ".research/skills";
const MAX_SKILL_CHARS: usize = 12_000;
const MAX_SKILLS: usize = 50;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    /// builtin | project
    pub source: String,
    pub body: String,
}

fn builtin(id: &str, name: &str, description: &str, body: &str) -> Skill {
    Skill {
        id: id.to_string(),
        name: name.to_string(),
        description: description.to_string(),
        source: "builtin".to_string(),
        body: body.trim().to_string(),
    }
}

fn builtin_skills() -> Vec<Skill> {
    vec![
        builtin(
            "research-review",
            "研究复盘",
            "以新鲜视角审查项目进展：结果是否真实、离目标远近、下一步建议",
            "你是没有参与过这项工作的独立审稿人，请用新鲜视角复盘项目当前进展：\n\
             1. 目前最可信的结果/结论是什么？检查证据是否来自实际运行或原文，有无噪声、循环论证或未说明的假设。\n\
             2. 最近一步是否让工作更接近目标？如果停滞，原因是什么？\n\
             3. 最强且尚未尝试的想法是什么？\n\
             4. 给出一个明确建议（细化 / 转向 / 提高标准 / 等待在跑任务 / 停止）及下一步具体动作。\n\n\
             规则：每条判断必须引用实际证据（文件相对路径 + 行号 [S#]，或 [运行 run-xxx](run:run-xxx)）；\
             只使用工具结果或最近运行清单中真实存在的来源与 run id；没有证据写「未核实」；不要编造数字。",
        ),
        builtin(
            "lit-review",
            "文献综述",
            "围绕主题检索并综合项目内文献，比较观点与假设并给出来源",
            "围绕用户给出的主题做一次文献综述：\n\
             1. 先用 gather_context / search_text 找到相关文献与笔记，再 read_file 精读关键段落（不要只看摘要）。\n\
             2. 按主题或方法组织，不按论文逐篇罗列；明确每篇的假设、主要结论与适用范围。\n\
             3. 比较不同工作的共同点、关键差异与未解决问题；指出证据不足之处。\n\
             4. 每条事实性断言后标 [S#]（来自工具返回的来源编号），末尾保留来源清单。",
        ),
        builtin(
            "proof-check",
            "证明体检",
            "逐条检查定义、假设、关键步骤与跳跃，给出可定位的问题清单",
            "对用户指定的论文或笔记做证明体检：\n\
             1. 检查定义/假设/符号是否齐全、有无循环定义或未声明符号。\n\
             2. 逐条核对定理陈述与证明步骤是否对应，每个条件是否被使用。\n\
             3. 列出关键步骤依赖（引理、外部定理、记号借用），指出跳跃、隐含条件、循环论证。\n\
             4. 检查退化情形与最小例子；无法验证时写「未报告」。\n\
             5. 每个问题给出位置 [S#] → 问题 → 原因 → 可能修补或所需假设。",
        ),
        builtin(
            "cas-verify",
            "CAS 复算核验",
            "用 Python/SymPy 复算数值或符号结果，并引用可追溯的运行记录",
            "核对用户给出的公式、数值或 CAS 输出：\n\
             1. 明确要验证的断言与输入记号，列出假设。\n\
             2. 优先用 run_python（SymPy）做独立复算或数值特例检验；脚本要简短、可复现，打印关键中间量。\n\
             3. 说明计算结果与原文/CAS 输出是一致还是不一致，不一致时给出差异来源与可能原因。\n\
             4. 引用时写明运行记录（[运行 run-xxx](run:run-xxx)）或来源 [S#]；没有实际运行不要声称已验证。",
        ),
        builtin(
            "note-organize",
            "笔记整理",
            "把手写/零散内容整理成类型化研究笔记，保留引用与证据",
            "把用户指定的零散内容或选区整理成结构清晰的研究笔记：\n\
             1. 先 read_file 读取相关文件与上下文，不要丢失原始引用 [@slug] 与公式。\n\
             2. 按「问题 → 定义/假设 → 主要结果 → 证据 → 未解决」组织；区分原文证据与推断。\n\
             3. 保留原有数学记号与公式，不要擅自改写定理编号。\n\
             4. 涉及需要落盘的大改动用 propose_plan 先给出计划；引用事实带 [S#]。",
        ),
    ]
}

pub fn valid_skill_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 解析 SKILL.md：读取 `---` frontmatter 的 name/description，其余作为正文。
pub fn parse_skill_md(id: &str, text: &str, source: &str) -> Option<Skill> {
    if !valid_skill_id(id) {
        return None;
    }
    let mut name = String::new();
    let mut description = String::new();
    let mut body: String = text.trim().to_string();
    let trimmed = text.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed.strip_prefix("---") {
        let rest = rest.strip_prefix('\n').or_else(|| rest.strip_prefix("\r\n"));
        if let Some(rest) = rest {
            if let Some(end) = rest.find("\n---") {
                let fm = &rest[..end];
                for line in fm.lines() {
                    let line = line.trim();
                    if let Some((k, v)) = line.split_once(':') {
                        let v = v.trim().trim_matches('"').trim_matches('\'');
                        match k.trim() {
                            "name" => name = v.to_string(),
                            "description" => description = v.to_string(),
                            _ => {}
                        }
                    }
                }
                body = rest[end + 4..].trim_start_matches(|c| c == '-' || c == '\r' || c == '\n').trim().to_string();
            }
        }
    }
    if body.is_empty() {
        return None;
    }
    // 没有 frontmatter 时：用一级标题当名称、正文首句当前描述
    if name.is_empty() {
        if let Some(first) = body.lines().find(|l| l.trim_start().starts_with('#')) {
            name = first.trim_start().trim_start_matches('#').trim().to_string();
            let rest_lines: Vec<&str> = body
                .lines()
                .skip_while(|l| !l.trim_start().starts_with('#'))
                .skip(1)
                .collect();
            body = rest_lines.join("\n").trim().to_string();
        }
    }
    if name.is_empty() {
        name = id.to_string();
    }
    if description.is_empty() {
        description = body
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .unwrap_or("项目自定义技能")
            .chars()
            .take(80)
            .collect();
    }
    if body.is_empty() {
        return None;
    }
    let body: String = body.chars().take(MAX_SKILL_CHARS).collect();
    Some(Skill {
        id: id.to_string(),
        name: name.chars().take(60).collect(),
        description: description.chars().take(120).collect(),
        source: source.to_string(),
        body,
    })
}

fn load_project_skills(root: &str) -> Vec<Skill> {
    let dir = Path::new(root).join(SKILLS_DIR);
    let Ok(rd) = fs::read_dir(&dir) else { return Vec::new() };
    let mut out: Vec<Skill> = Vec::new();
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        if out.len() >= MAX_SKILLS {
            break;
        }
        let p = e.path();
        let stem = e.file_name().to_string_lossy().to_string();
        let (id, file) = if p.is_dir() {
            (stem.clone(), p.join("SKILL.md"))
        } else if stem.ends_with(".md") {
            (stem.trim_end_matches(".md").to_string(), p.clone())
        } else {
            continue;
        };
        if !valid_skill_id(&id) {
            continue;
        }
        let Ok(meta) = fs::metadata(&file) else { continue };
        if !meta.is_file() || meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(text) = fs::read_to_string(&file) else { continue };
        if let Some(skill) = parse_skill_md(&id, &text, "project") {
            out.push(skill);
        }
    }
    out
}

/// 列出可用技能：内置在前，项目自定义同名覆盖内置。
pub fn list_skills(root: &str) -> Vec<Skill> {
    let mut merged: Vec<Skill> = builtin_skills();
    let mut index: HashMap<String, usize> = merged
        .iter()
        .enumerate()
        .map(|(i, s)| (s.id.clone(), i))
        .collect();
    for skill in load_project_skills(root) {
        if let Some(&i) = index.get(&skill.id) {
            merged[i] = skill;
        } else {
            index.insert(skill.id.clone(), merged.len());
            merged.push(skill);
        }
    }
    merged
}

pub fn get_skill(root: &str, id: &str) -> Option<Skill> {
    let id = id.trim();
    if !valid_skill_id(id) {
        return None;
    }
    list_skills(root).into_iter().find(|s| s.id == id)
}

/// 系统提示里的技能目录（只放 id/名称/描述，正文由 load_skill 按需读取）。
pub fn catalog_brief(root: &str) -> String {
    let skills = list_skills(root);
    if skills.is_empty() {
        return "（暂无可用技能）".to_string();
    }
    let mut out = String::new();
    for s in skills {
        let tag = if s.source == "project" { "项目" } else { "内置" };
        out.push_str(&format!("- {}（{}，{}）：{}\n", s.id, s.name, tag, s.description));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!(
            "rf-skills-test-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = fs::create_dir_all(&dir);
        dir.to_string_lossy().into_owned()
    }

    #[test]
    fn parses_frontmatter_and_plain_markdown() {
        let a = parse_skill_md("my-skill", "---\nname: 自定义\ndescription: 说明\n---\n正文内容\n", "project").unwrap();
        assert_eq!(a.name, "自定义");
        assert_eq!(a.description, "说明");
        assert_eq!(a.body, "正文内容");
        let b = parse_skill_md("plain", "# 标题技能\n\n第一行说明。\n", "project").unwrap();
        assert_eq!(b.name, "标题技能");
        assert!(b.description.contains("第一行说明"));
        assert!(parse_skill_md("../bad", "x", "project").is_none());
        assert!(parse_skill_md("empty", "---\nname: x\n---\n", "project").is_none());
    }

    #[test]
    fn project_skill_overrides_builtin_and_lists() {
        let root = tmp_root("override");
        fs::create_dir_all(Path::new(&root).join(SKILLS_DIR).join("lit-review")).unwrap();
        fs::write(
            Path::new(&root).join(SKILLS_DIR).join("lit-review/SKILL.md"),
            "---\nname: 项目综述\ndescription: 覆盖内置\ndescription2: x\n---\n项目自定义正文\n",
        )
        .unwrap();
        fs::create_dir_all(Path::new(&root).join(SKILLS_DIR).join("extra")).unwrap();
        fs::write(
            Path::new(&root).join(SKILLS_DIR).join("extra/SKILL.md"),
            "新技能正文：按用户要求检查引用完整性。",
        )
        .unwrap();
        let list = list_skills(&root);
        let lit = list.iter().find(|s| s.id == "lit-review").unwrap();
        assert_eq!(lit.source, "project");
        assert_eq!(lit.name, "项目综述");
        assert_eq!(lit.body, "项目自定义正文");
        assert!(list.iter().any(|s| s.id == "extra" && s.source == "project"));
        assert!(list.iter().any(|s| s.id == "research-review" && s.source == "builtin"));
        let catalog = catalog_brief(&root);
        assert!(catalog.contains("lit-review（项目综述，项目）"));
        assert!(!catalog.contains("项目自定义正文"), "目录不应包含正文");
        assert_eq!(get_skill(&root, "extra").unwrap().name, "extra");
        let _ = fs::remove_dir_all(&root);
    }
}
