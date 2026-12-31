// AI 助理（v0.10.74）：对标 Obsidian Claudian 的库内 agent。
//  - 工具集：list_files / search_text / read_file（只读）+ write_file / run_python（变更，需放行）
//            + web_search / fetch_url（联网，Google CSE + 网页正文提取）
//  - LLM 走 OpenAI 兼容 /chat/completions 的工具调用循环（SSE 流式，token 事件转发前端）；
//  - 人工放行：变更类工具默认挂起，前端弹卡片征求用户同意；YOLO 模式全放行。
//  - 状态（messages + pending）序列化为 JSON 字符串随命令往返，后端无会话残留。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const MAX_ROUNDS: usize = 15;
const PY_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Serialize, Clone)]
pub struct AgentPendingAction {
    pub id: usize,
    pub tool: String,
    pub title: String,
    pub detail: String,
}

#[derive(Serialize)]
pub struct AgentResponse {
    pub kind: String, // final | approval | error
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<Vec<AgentPendingAction>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Deserialize)]
pub struct AgentApproval {
    pub id: usize,
    pub approve: bool,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Deserialize)]
pub struct AgentContext {
    /// 项目相对路径。文件内容由后端按项目边界读取，前端不直接传整篇文件。
    pub rel: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct AgentSource {
    rel: String,
    line: usize,
    snippet: String,
    kind: String,
}

#[derive(Serialize, Deserialize, Default)]
struct AgentState {
    messages: Vec<Value>,
    /// 待放行的变更类工具调用：{"idx":..,"call_id":..,"tool":..,"args":..}
    #[serde(default)]
    pending: Vec<Value>,
    /// 本轮已登记的证据来源（工具读取/检索命中的文件片段），按顺序对应 [S1]、[S2]…
    #[serde(default)]
    sources: Vec<AgentSource>,
}

const MAX_AGENT_SOURCES: usize = 24;

struct ToolCall {
    id: String,
    name: String,
    args: String,
}

fn emit_status(app: &AppHandle, label: &str) {
    let _ = app.emit("rh-agent-status", label);
}

fn emit_token(app: &AppHandle, delta: &str) {
    let _ = app.emit("rh-agent-token", delta);
}

/// 推理型模型的思考过程走独立通道：前端默认折叠，不污染回答流
fn emit_reasoning(app: &AppHandle, delta: &str) {
    let _ = app.emit("rh-agent-reasoning", delta);
}

/// 构造带 tool_calls 的 assistant 消息（v0.10.75 修复：此前漏了这条消息，
/// role=tool 无前置 tool_calls，DeepSeek 直接 400——首次提问即报错的主因）
fn assistant_tool_message(content: &str, tool_calls: &[ToolCall]) -> Value {
    json!({
        "role": "assistant",
        "content": if content.trim().is_empty() { Value::Null } else { Value::String(content.to_string()) },
        "tool_calls": tool_calls.iter().map(|tc| json!({
            "id": tc.id,
            "type": "function",
            "function": { "name": tc.name, "arguments": tc.args },
        })).collect::<Vec<_>>(),
    })
}

fn is_mutating_tool(name: &str) -> bool {
    matches!(name, "write_file" | "run_python")
}

/// 变更类工具的放行卡片标题与详情预览
fn describe_pending(pending: &[Value]) -> Vec<AgentPendingAction> {
    pending
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let tool = p["tool"].as_str().unwrap_or("").to_string();
            let args: Value = serde_json::from_str(p["args"].as_str().unwrap_or("{}")).unwrap_or(json!({}));
            let (title, detail) = match tool.as_str() {
                "write_file" => {
                    let path = args["path"].as_str().unwrap_or("?");
                    let mode = args["mode"].as_str().unwrap_or("overwrite");
                    let content = args["content"].as_str().unwrap_or("");
                    let mode_cn = if mode == "append" { "追加" } else { "覆盖" };
                    (
                        format!("写文件 {path}（{mode_cn}）"),
                        preview_str(content, 1200),
                    )
                }
                "run_python" => {
                    let code = args["code"].as_str().unwrap_or("");
                    ("运行 Python 脚本".to_string(), preview_str(code, 1500))
                }
                "propose_plan" => {
                    let plan = args["plan"].as_str().unwrap_or("");
                    ("执行计划审批".to_string(), preview_str(plan, 4000))
                }
                _ => (format!("执行 {tool}"), args.to_string().chars().take(600).collect()),
            };
            AgentPendingAction { id: p["idx"].as_u64().unwrap_or(i as u64) as usize, tool, title, detail }
        })
        .collect()
}

fn preview_str(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push_str("\n…（内容过长，已截断预览）");
    }
    out
}

fn push_tool_result(st: &mut AgentState, call_id: &str, name: &str, result: Result<String, String>) {
    let content = match result {
        Ok(t) => t,
        Err(e) => format!("错误：{e}"),
    };
    st.messages.push(json!({
        "role": "tool",
        "tool_call_id": call_id,
        "name": name,
        "content": content,
    }));
}

// ---------- 主入口 ----------

#[tauri::command]
pub async fn agent_chat(
    app: AppHandle,
    root: String,
    base_url: String,
    api_key: String,
    model: String,
    cse_key: String,
    cse_cx: String,
    state: Option<String>,
    message: Option<String>,
    contexts: Option<Vec<AgentContext>>,
    approvals: Option<Vec<AgentApproval>>,
    mode: String,
) -> Result<AgentResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        agent_work(
            &app, &root, &base_url, &api_key, &model, &cse_key, &cse_cx, state, message, contexts, approvals, &mode,
        )
    })
    .await
    .map_err(|e| format!("AI 助理任务异常：{e}"))?
}

fn agent_work(
    app: &AppHandle,
    root: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    cse_key: &str,
    cse_cx: &str,
    state: Option<String>,
    message: Option<String>,
    contexts: Option<Vec<AgentContext>>,
    approvals: Option<Vec<AgentApproval>>,
    mode: &str,
) -> Result<AgentResponse, String> {
    if base_url.trim().is_empty() || api_key.trim().is_empty() || model.trim().is_empty() {
        return Err("请先在 设置 → 通用 填写 LLM Base URL / API Key / 模型（OpenAI 兼容端点）。".to_string());
    }
    let mut st: AgentState = match &state {
        Some(s) if !s.trim().is_empty() => serde_json::from_str(s)
            .map_err(|e| format!("对话状态损坏（{e}），请清空对话重试。"))?,
        _ => AgentState {
            messages: vec![json!({"role": "system", "content": system_prompt(root)})],
            pending: vec![],
            sources: vec![],
        },
    };

    if let Some(msg) = message {
        let text = build_context_message(root, msg.trim(), contexts.as_deref())?;
        if text.is_empty() {
            return Err("消息为空。".to_string());
        }
        st.messages.push(json!({"role": "user", "content": text}));
    }

    // 放行/拒绝续跑：先兑现上一批挂起的变更操作
    if let Some(apprs) = approvals {
        let pending = std::mem::take(&mut st.pending);
        if pending.is_empty() {
            return Err("没有待放行的操作（状态可能已被处理过）。".to_string());
        }
        for p in &pending {
            let idx = p["idx"].as_u64().unwrap_or(usize::MAX as u64) as usize;
            let call_id = p["call_id"].as_str().unwrap_or("").to_string();
            let tool = p["tool"].as_str().unwrap_or("").to_string();
            let args = p["args"].as_str().unwrap_or("{}").to_string();
            let ap = apprs.iter().find(|a| a.id == idx);
            match ap {
                Some(a) if a.approve => {
                    emit_status(app, &format!("已放行：{tool}"));
                    let result = execute_tool_state(root, cse_key, cse_cx, &tool, &args, &mut st);
                    push_tool_result(&mut st, &call_id, &tool, result);
                }
                _ => {
                    let note = ap
                        .and_then(|a| a.note.as_deref())
                        .map(str::trim)
                        .filter(|n| !n.is_empty())
                        .map(|n| format!("（用户说明：{n}）"))
                        .unwrap_or_default();
                    let msg = if tool == "propose_plan" {
                        format!("用户未批准该计划{note}。请根据用户意见修订计划后重新调用 propose_plan，不要执行任何变更工具。")
                    } else {
                        format!("用户拒绝了此操作{note}。请调整方案：改用其他路径、先把内容输出到对话由用户自行保存，或向用户解释为什么需要这一步。")
                    };
                    push_tool_result(&mut st, &call_id, &tool, Ok(msg));
                }
            }
        }
    }

    for _round in 0..MAX_ROUNDS {
        emit_status(app, "正在思考…");
        let (content, tool_calls) = llm_chat_stream(app, base_url, api_key, model, &st.messages)?;
        if tool_calls.is_empty() {
            let answer = content.trim().to_string();
            if answer.is_empty() {
                return Err("模型返回了空回答，请重试或换个问法。".to_string());
            }
            let answer = finalize_answer(root, &answer, &st.sources);
            return Ok(AgentResponse {
                kind: "final".to_string(),
                state: serde_json::to_string(&st).unwrap_or_default(),
                answer: Some(answer),
                pending: None,
                message: None,
            });
        }
        // 关键：assistant 消息必须带 tool_calls 数组，否则下一轮 messages 里
        // role=tool 的消息没有对应的 tool_calls 前缀，DeepSeek/OpenAI 一律 400
        // （"Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"）
        st.messages.push(assistant_tool_message(&content, &tool_calls));
        // 先执行只读工具；变更类工具按放行档位挂起：
        //   strict 严格——写文件/跑 Python 都逐项确认（默认）
        //   lenient 宽松——写文件自动放行（git 快照可回滚），跑 Python 仍需确认
        //   yolo ——全部自动执行，不再询问
        let needs_approval = |name: &str| {
            if name == "propose_plan" {
                return mode != "yolo";
            }
            match mode {
                "yolo" => false,
                "lenient" => name == "run_python",
                _ => is_mutating_tool(name),
            }
        };
        let mut stash: Vec<Value> = vec![];
        for (i, tc) in tool_calls.iter().enumerate() {
            if is_mutating_tool(&tc.name) && needs_approval(&tc.name) {
                stash.push(json!({
                    "idx": i,
                    "call_id": tc.id,
                    "tool": tc.name,
                    "args": tc.args,
                }));
                continue;
            }
            emit_status(app, &format!("执行工具 {} …", tc.name));
            let result = execute_tool_state(root, cse_key, cse_cx, &tc.name, &tc.args, &mut st);
            push_tool_result(&mut st, &tc.id, &tc.name, result);
        }
        if !stash.is_empty() {
            st.pending = stash;
            emit_status(app, "等待放行");
            return Ok(AgentResponse {
                kind: "approval".to_string(),
                state: serde_json::to_string(&st).unwrap_or_default(),
                answer: None,
                pending: Some(describe_pending(&st.pending)),
                message: None,
            });
        }
    }
    Err("工具调用轮数达到上限（15 轮），已停止。建议把任务拆小后再问。".to_string())
}

/// 把 @ 选择的项目文件按需前置到本轮用户消息。只接受项目内 UTF-8 文本，
/// 限制文件数与长度，避免把整库/二进制塞进模型上下文。
fn build_context_message(root: &str, text: &str, contexts: Option<&[AgentContext]>) -> Result<String, String> {
    let Some(ctxs) = contexts else { return Ok(text.to_string()) };
    let mut blocks = Vec::new();
    for ctx in ctxs.iter().take(8) {
        let rel = ctx.rel.trim();
        if rel.is_empty() {
            continue;
        }
        let abs = crate::proj_abs(root, rel)?;
        if !abs.is_file() {
            return Err(format!("上下文文件不存在：{rel}"));
        }
        let raw = fs::read_to_string(&abs).map_err(|e| format!("读取上下文 {rel} 失败：{e}"))?;
        let mut body = preview_str(&raw, 24000);
        if body.trim().is_empty() {
            body = "（空文件）".to_string();
        }
        blocks.push(format!("【项目上下文：{rel}】\n{body}\n【上下文结束】"));
    }
    if blocks.is_empty() {
        return Ok(text.to_string());
    }
    Ok(format!("{}\n\n【用户问题】\n{}", blocks.join("\n\n"), text))
}

fn system_prompt(root: &str) -> String {
    let runs = crate::runs::recent_brief(root, 8);
    let skills = crate::skills::catalog_brief(root);
    format!(
        "你是 ResearchFusion（本地数学科研工作台）内置的 AI 助理，工作目录是用户的项目根目录，\
         里面是他的科研资料：Markdown 文献、手写笔记、BibTeX、Python 计算脚本等。\n\n\
         可用工具：\n\
         - list_files：列出项目文件（pattern 可过滤文件名，不区分大小写）\n\
         - search_text：库内全文检索（Markdown/Bib/TeX，返回命中文件与上下文片段）\n\
         - gather_context：统一 RAG 上下文（当前段 ±2 块 + 库内检索 + 读者笔记，返回带编号的来源）\n\
         - read_file：读文件全文或指定行段（offset/limit，1 起始行号）\n\
         - write_file：写文件（覆盖或追加，路径相对项目根目录）【需要放行】\n\
         - run_python：在项目根目录运行 Python 3 脚本（≤120 秒）【需要放行】\n\
         - propose_plan：提交多步执行计划，等待用户批准后再动手【需要审批】\n\
         - load_skill：读取某个技能的完整工作指引（先用技能目录里的 id 选择）\n\
         - web_search：联网搜索（Google，返回标题/链接/摘要）\n\
         - fetch_url：抓取网页正文（去掉 HTML 标签）\n\n\
         工作准则：\n\
         1. 回答库内问题时先用 list_files/search_text/gather_context 找依据，再 read_file 细读；\
            引用工具返回的来源编号写作 [S1]、[S2]…，只能使用工具结果里出现过的编号；\
            引用库内内容时同时给出相对路径（如 literature/x/x.md#L12）。\n\
         2. 遇到需要多步修改文件、批量整理或运行脚本的任务，必须先调用 propose_plan 提交完整计划\
            （目标、将改哪些文件/命令、风险与验证方式），得到用户批准后再调用变更工具；\
            简单只读问答不需要提交计划。\n\
         3. 批量任务优先写 Python 脚本交给 run_python；文件小改才用 write_file。\
         4. 联网问题用 web_search，需要细节再 fetch_url；回答附来源链接。\
         5. 引用历史运行记录写作 [运行 run-xxx](run:run-xxx)，只能引用下方清单中真实存在的 id；\
            数字与结论必须能对应到实际运行或原文，未核实就写「未核实」，不要编造。\n\
         6. 归纳/总结用结构化中文，公式用 $...$ / $$...$$。\n\
         7. 直接给结论，不要复述用户的问题。\n\
         8. 遇到与技能目录匹配的任务时，先调用 load_skill 读取完整指引再执行。\n\n\
         【可用技能（需要时用 load_skill 读取全文）】\n{skills}\n\
         【最近运行记录（可引用）】\n{runs}\n\n{}",
        crate::templates::system_prompt_suffix()
    )
}

// ---------- LLM 流式调用（SSE） ----------

fn tools_schema() -> Value {
    json!([
        {
            "type": "function",
            "function": {
                "name": "list_files",
                "description": "列出项目内文件（不含隐藏文件与图片资源目录）。pattern 按文件名过滤（不区分大小写，可空）。",
                "parameters": {
                    "type": "object",
                    "properties": { "pattern": { "type": "string", "description": "文件名包含的子串，可省略" } },
                    "required": []
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "search_text",
                "description": "在项目的 Markdown/Bib/TeX 文件里全文检索关键字，返回命中文件与上下文片段。",
                "parameters": {
                    "type": "object",
                    "properties": { "query": { "type": "string", "description": "要检索的字串（不区分大小写）" } },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "读取项目内文件内容，返回带行号的文本；支持 offset/limit 分段读大文件。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "项目相对路径" },
                        "offset": { "type": "integer", "description": "起始行号（1 起始，可省略）" },
                        "limit": { "type": "integer", "description": "最多读多少行（默认 400，上限 1500，可省略）" }
                    },
                    "required": ["path"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "写入项目内文件：mode=overwrite 覆盖（默认），mode=append 追加。父目录不存在会自动创建。【需要用户放行】",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "项目相对路径" },
                        "content": { "type": "string", "description": "文件内容" },
                        "mode": { "type": "string", "enum": ["overwrite", "append"], "description": "overwrite=覆盖（默认）/ append=追加" }
                    },
                    "required": ["path", "content"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "run_python",
                "description": "在项目根目录运行 Python 3 代码（≤120 秒），返回 stdout/stderr。适合批量统计、批量改名、格式整理等。【需要用户放行】",
                "parameters": {
                    "type": "object",
                    "properties": { "code": { "type": "string", "description": "完整 Python 脚本" } },
                    "required": ["code"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "gather_context",
                "description": "统一 RAG 上下文：当前段前后块 + 库内检索 + 读者笔记，返回内容与带 [S#] 编号的来源，适合项目问答/综述/定位证据。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "要检索的问题或关键词" },
                        "rel": { "type": "string", "description": "当前文档相对路径（可省略）" },
                        "line": { "type": "integer", "description": "当前行号（可省略）" }
                    },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "propose_plan",
                "description": "提交多步执行计划给用户审批。涉及多步修改文件、批量整理或运行脚本前必须先调用；批准后再执行变更工具。【需要审批】",
                "parameters": {
                    "type": "object",
                    "properties": { "plan": { "type": "string", "description": "Markdown 计划：目标、将修改的文件/将运行的命令、风险与验证方式" } },
                    "required": ["plan"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "load_skill",
                "description": "按 id 读取一个技能的完整工作指引（内置或项目 .research/skills 自定义技能）。",
                "parameters": {
                    "type": "object",
                    "properties": { "id": { "type": "string", "description": "技能 id（见系统提示的技能目录）" } },
                    "required": ["id"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "联网搜索（Google），返回前 10 条标题/链接/摘要。需要在设置里配置 Google CSE Key/CX。",
                "parameters": {
                    "type": "object",
                    "properties": { "query": { "type": "string", "description": "搜索词" } },
                    "required": ["query"]
                }
            }
        },
        {
            "type": "function",
            "function": {
                "name": "fetch_url",
                "description": "抓取网页正文（去除 HTML 标签，截取前约 3 万字符）。",
                "parameters": {
                    "type": "object",
                    "properties": { "url": { "type": "string", "description": "http(s) 链接" } },
                    "required": ["url"]
                }
            }
        }
    ])
}

struct PartialCall {
    id: String,
    name: String,
    args: String,
}

/// 流式 /chat/completions：返回 (content, tool_calls)。
/// content 增量经 rh-agent-token 事件转发前端做逐字渲染；tool_calls 增量在流内组装。
fn llm_chat_stream(
    app: &AppHandle,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &[Value],
) -> Result<(String, Vec<ToolCall>), String> {
    let base = base_url.trim().trim_end_matches('/');
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", api_key.trim()))
        .json(&serde_json::json!({
            "model": model,
            "temperature": 0.3,
            "max_tokens": 16384,
            "stream": true,
            "messages": messages,
            "tools": tools_schema(),
            "tool_choice": "auto",
        }))
        .send()
        .map_err(|e| format!("LLM 请求失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().unwrap_or_default();
        let tail: String = body.chars().take(400).collect();
        return Err(format!("LLM HTTP {status}：{tail}"));
    }

    let mut content = String::new();
    let mut calls: std::collections::BTreeMap<usize, PartialCall> = std::collections::BTreeMap::new();
    let reader = BufReader::new(resp);
    for line in reader.lines() {
        let line = line.map_err(|e| format!("读取 LLM 流失败：{e}"))?;
        let line = line.trim();
        if !line.starts_with("data:") {
            continue;
        }
        let payload = line[5..].trim();
        if payload == "[DONE]" {
            break;
        }
        let ev: Value = match serde_json::from_str(payload) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if let Some(err) = ev.pointer("/error/message").and_then(|m| m.as_str()) {
            return Err(format!("LLM 流式错误：{err}"));
        }
        let delta = &ev["choices"][0]["delta"];
        // 推理型模型（DeepSeek-R1 等）：思考过程走独立事件，前端默认折叠；最终答案只取 content
        if let Some(d) = delta.get("reasoning_content") {
            let text = delta_text(d);
            if !text.is_empty() {
                emit_reasoning(app, &text);
            }
        }
        if let Some(d) = delta.get("content") {
            let text = delta_text(d);
            if !text.is_empty() {
                content.push_str(&text);
                emit_token(app, &text);
            }
        }
        if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in tcs {
                let idx = tc["index"].as_u64().unwrap_or(0) as usize;
                let entry = calls.entry(idx).or_insert(PartialCall {
                    id: String::new(),
                    name: String::new(),
                    args: String::new(),
                });
                if let Some(id) = tc["id"].as_str() {
                    if !id.is_empty() {
                        entry.id = id.to_string();
                    }
                }
                if let Some(name) = tc.pointer("/function/name").and_then(|n| n.as_str()) {
                    if !name.is_empty() {
                        entry.name = name.to_string();
                    }
                }
                if let Some(args) = tc.pointer("/function/arguments").and_then(|a| a.as_str()) {
                    entry.args.push_str(args);
                }
            }
        }
    }
    let tool_calls = calls
        .into_iter()
        .filter(|(_, c)| !c.name.is_empty())
        .map(|(_, c)| ToolCall { id: c.id, name: c.name, args: c.args })
        .collect();
    Ok((content, tool_calls))
}

fn delta_text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        s.to_string()
    } else if let Some(parts) = v.as_array() {
        parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("")
    } else {
        String::new()
    }
}

// ---------- 工具实现 ----------

/// 登记一条证据来源（去重后返回 1-based [S#] 编号；超过上限返回 None）。
fn add_source(st: &mut AgentState, rel: &str, line: usize, snippet: &str, kind: &str) -> Option<usize> {
    let rel = rel.trim();
    if rel.is_empty() {
        return None;
    }
    let snip = snippet.trim().replace('\n', " ");
    if let Some(pos) = st.sources.iter().position(|s| s.rel == rel && s.line == line && s.kind == kind) {
        return Some(pos + 1);
    }
    if st.sources.len() >= MAX_AGENT_SOURCES {
        return None;
    }
    st.sources.push(AgentSource {
        rel: rel.to_string(),
        line: line.max(1),
        snippet: snip.chars().take(400).collect(),
        kind: kind.to_string(),
    });
    Some(st.sources.len())
}

fn source_mapping_line(st: &mut AgentState, rel: &str, line: usize, kind: &str, snippet: &str) -> Option<String> {
    let idx = add_source(st, rel, line, snippet, kind)?;
    Some(format!("[S{idx}] {rel}#L{line}"))
}

/// 执行工具并把读取/检索到的库内证据登记为 [S#] 来源；工具结果末尾附编号提示。
fn execute_tool_state(
    root: &str,
    cse_key: &str,
    cse_cx: &str,
    name: &str,
    args_json: &str,
    st: &mut AgentState,
) -> Result<String, String> {
    let args: Value = serde_json::from_str(args_json).unwrap_or(json!({}));
    let arg_str = |k: &str| args[k].as_str().map(str::trim).unwrap_or("").to_string();
    match name {
        "gather_context" => {
            let query = arg_str("query");
            let rel = args["rel"].as_str().map(str::trim).filter(|s| !s.is_empty());
            let line = args["line"].as_u64().map(|n| n as usize);
            let g = gather_context(root, &query, rel, line)?;
            let mut mapped = String::new();
            for s in &g.sources {
                if let Some(idx) = add_source(st, &s.rel, s.line, &s.snippet, &s.kind) {
                    mapped.push_str(&format!("[S{idx}] {}#L{} — {}\n", s.rel, s.line, preview_str(&s.snippet, 220)));
                }
            }
            Ok(format!("{}\n\n（本次来源编号，回答引用请使用对应 [S#]）\n{}", g.text, mapped))
        }
        "search_text" => {
            let out = tool_search_text(root, &arg_str("query"))?;
            let mut cur_rel = String::new();
            let mut mapped: Vec<String> = Vec::new();
            for line in out.lines() {
                if let Some(rel) = line.strip_prefix("◆ ") {
                    cur_rel = rel.trim().to_string();
                } else if let Some(rest) = line.trim_start().strip_prefix('L') {
                    if let Some((no, ctx)) = rest.split_once(':') {
                        if let Ok(line_no) = no.trim().parse::<usize>() {
                            if let Some(m) = source_mapping_line(st, &cur_rel, line_no, "search", ctx.trim_matches(|c| c == '…' || c == ' ')) {
                                mapped.push(m);
                            }
                        }
                    }
                }
            }
            if mapped.is_empty() {
                Ok(out)
            } else {
                Ok(format!("{}\n\n（命中来源编号，引用请用对应 [S#]）\n{}", out, mapped.join("\n")))
            }
        }
        "read_file" => {
            let path = arg_str("path");
            let offset = args["offset"].as_u64().map(|n| n as usize);
            let out = tool_read_file(
                root,
                &path,
                offset,
                args["limit"].as_u64().map(|n| n as usize),
            )?;
            let line = offset.unwrap_or(1).max(1);
            let snippet: String = out.lines().take(12).collect::<Vec<_>>().join(" ");
            match add_source(st, &path, line, &snippet, "read") {
                Some(idx) => Ok(format!("{out}\n（来源编号 [S{idx}]；引用链接：{path}#L{line}）")),
                None => Ok(out),
            }
        }
        "write_file" => tool_write_file(root, &arg_str("path"), args["content"].as_str().unwrap_or(""), &arg_str("mode")),
        "run_python" => tool_run_python(root, args["code"].as_str().unwrap_or("")),
        "propose_plan" => {
            let plan = args["plan"].as_str().unwrap_or("").trim();
            if plan.is_empty() {
                return Err("plan 为空：请给出完整计划。".to_string());
            }
            Ok("用户已批准该计划。请按计划执行；写文件/运行脚本仍按当前放行档位处理，不要偏离已批准的计划。".to_string())
        }
        "load_skill" => {
            let id = arg_str("id");
            let skill = crate::skills::get_skill(root, &id)
                .ok_or_else(|| format!("未找到技能：{id}"))?;
            Ok(format!(
                "【技能 {} · {}】\n{}\n\n{}",
                skill.id, skill.name, skill.description, skill.body
            ))
        }
        "web_search" => tool_web_search(cse_key, cse_cx, &arg_str("query")),
        "fetch_url" => tool_fetch_url(&arg_str("url")),
        _ => Err(format!("未知工具：{name}")),
    }
}

/// 回答收尾：把 [S#] 规范成可点击链接并附证据来源清单（越界标记 [S?]），
/// 同时校验运行引用 `run:<id>` 是否真实存在。
fn finalize_answer(root: &str, answer: &str, sources: &[AgentSource]) -> String {
    let mut out = answer.to_string();
    let has_cite = (1..=sources.len()).any(|n| out.contains(&format!("[S{n}]")));
    if has_cite {
        let pairs: Vec<(String, String)> = sources
            .iter()
            .map(|s| (format!("{}#L{}", s.rel, s.line), s.snippet.clone()))
            .collect();
        out = crate::templates::finalize_with_sources(&out, &pairs);
    }
    let (fixed, _missing) = crate::runs::validate_run_links(root, &out);
    fixed
}

/// list_files/search_text 跳过的目录：版本控制/依赖/构建产物/派生数据/图片资源
fn skip_dir(name: &str) -> bool {
    matches!(name, ".git" | "node_modules" | "target" | "dist" | "build" | ".researchfusion" | ".research-hub" | "__pycache__")
}

fn tool_list_files(root: &str, pattern: &str) -> Result<String, String> {
    let base = crate::proj_abs(root, "")?;
    let mut out: Vec<String> = vec![];
    let pat = pattern.trim().to_lowercase();
    let mut stack: Vec<PathBuf> = vec![base.clone()];
    while let Some(dir) = stack.pop() {
        if out.len() >= 400 {
            out.push("…（文件过多，已截断；可用 pattern 缩小范围）".to_string());
            break;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for e in items {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                if skip_dir(&name) || name == "imgs" {
                    continue;
                }
                stack.push(p);
            } else {
                if !pat.is_empty() && !name.to_lowercase().contains(&pat) {
                    continue;
                }
                let rel = p
                    .strip_prefix(&base)
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                out.push(rel);
            }
        }
    }
    out.sort();
    if out.is_empty() {
        return Ok(if pat.is_empty() {
            "项目里没有可见文件。".to_string()
        } else {
            format!("没有文件名匹配「{pat}」的文件。")
        });
    }
    Ok(out.join("\n"))
}

fn tool_search_text(root: &str, query: &str) -> Result<String, String> {
    if query.trim().is_empty() {
        return Err("查询字串为空。".to_string());
    }
    // v0.13.0：双语术语/同义词扩展（如 Schouten 括号 → Schouten bracket）。
    let terms: Vec<String> = crate::terms::expand_terms(query)
        .into_iter()
        .map(|t| t.to_lowercase())
        .collect();
    let base = crate::proj_abs(root, "")?;
    let mut files = vec![base.clone()];
    let mut results: Vec<String> = vec![];
    let mut total_hits = 0usize;
    while let Some(dir) = files.pop() {
        if total_hits >= 60 {
            results.push("…（命中过多，已截断；可换更精确的关键字）".to_string());
            break;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                if !skip_dir(&name) {
                    files.push(p);
                }
                continue;
            }
            let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
            if !matches!(ext.as_str(), "md" | "txt" | "bib" | "tex" | "csv") {
                continue;
            }
            let meta = match fs::metadata(&p) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > 1_000_000 {
                continue;
            }
            let text = match fs::read_to_string(&p) {
                Ok(t) => t,
                Err(_) => continue,
            };
            let lower = text.to_lowercase();
            let Some(hit_term) = terms.iter().find(|t| lower.contains(t.as_str())) else { continue };
            let rel = p
                .strip_prefix(&base)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            // 全部走 char 序列：小写化可能改变字节长度，按 char 索引切片不会越界
            let text_chars: Vec<char> = text.chars().collect();
            let lower_chars: Vec<char> = text_chars.iter().flat_map(|c| c.to_lowercase()).collect();
            let q_chars: Vec<char> = hit_term.chars().collect();
            let mut lines = vec![format!("◆ {rel}")];
            let mut pos = 0usize;
            let mut hits = 0usize;
            while hits < 3 {
                let Some(rel_pos) = find_sub(&lower_chars[pos..], &q_chars) else { break };
                let idx = pos + rel_pos;
                let line_no = text_chars[..idx.min(text_chars.len())].iter().filter(|&&c| c == '\n').count() + 1;
                let ctx_start = idx.saturating_sub(60);
                let ctx_end = (idx + 160).min(text_chars.len());
                let ctx: String = text_chars[ctx_start..ctx_end].iter().collect();
                let ctx = ctx.replace('\n', " ");
                lines.push(format!("  L{line_no}: …{ctx}…"));
                hits += 1;
                pos = idx + q_chars.len();
                if pos >= lower_chars.len() {
                    break;
                }
            }
            total_hits += hits;
            results.push(lines.join("\n"));
        }
    }
    if results.is_empty() {
        return Ok(format!("库内没有命中「{query}」。"));
    }
    Ok(results.join("\n"))
}

// ---------- v0.13.0：统一 RAG gather 组装 ----------

#[derive(Serialize, Clone)]
pub struct GatherSource {
    pub rel: String,
    pub snippet: String,
    /// current（当前段窗口）/ search（lexical 检索）/ note（该文读者笔记）
    pub kind: String,
    /// 1-based starting line for clickable [S#] source links.
    pub line: usize,
}

#[derive(Serialize)]
pub struct GatherResult {
    pub text: String,
    pub sources: Vec<GatherSource>,
}

/// 找出包含 target_line（1-based）的段落块，返回前后各 2 个块的行范围 [start,end)。
fn paragraph_window(lines: &[&str], target_line: usize) -> (usize, usize) {
    if lines.is_empty() {
        return (0, 0);
    }
    let mut blocks: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        while i < lines.len() && lines[i].trim().is_empty() {
            i += 1;
        }
        if i >= lines.len() {
            break;
        }
        let s = i;
        while i < lines.len() && !lines[i].trim().is_empty() {
            i += 1;
        }
        blocks.push((s, i));
    }
    if blocks.is_empty() {
        return (0, lines.len());
    }
    let target = target_line.max(1) - 1;
    let idx = blocks
        .iter()
        .position(|(s, e)| target >= *s && target < *e)
        .unwrap_or(blocks.len() - 1);
    let from = blocks[idx.saturating_sub(2)].0;
    let to = blocks[(idx + 2).min(blocks.len() - 1)].1;
    (from, to)
}

/// 1-based line number for an excerpt produced by search/snippet code.
fn snippet_line(content: &str, snippet: &str) -> usize {
    let plain = snippet.replace('⟦', "").replace('⟧', "");
    let needle: String = plain.trim_matches('…').trim().chars().take(24).collect();
    if needle.is_empty() {
        return 1;
    }
    content
        .find(&needle)
        .map(|pos| content[..pos].lines().count().max(1))
        .unwrap_or(1)
}

fn reader_notes_for(root: &str, stem: &str) -> Vec<(String, String, usize)> {
    let Ok(base) = crate::proj_abs(root, "") else { return Vec::new() };
    let Ok(notes) = crate::proj_abs(root, "notes") else { return Vec::new() };
    if !notes.is_dir() || stem.is_empty() {
        return Vec::new();
    }
    let mut stack = vec![notes];
    let mut out = Vec::new();
    while let Some(dir) = stack.pop() {
        if out.len() >= 3 {
            break;
        }
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            if p.is_dir() {
                if !skip_dir(&name) {
                    stack.push(p);
                }
                continue;
            }
            if p.extension().and_then(|x| x.to_str()).unwrap_or("") != "md" {
                continue;
            }
            let Ok(text) = fs::read_to_string(&p) else { continue };
            let Some(pos) = text.find(stem) else { continue };
            let start = text[..pos].char_indices().rev().nth(89).map(|(i, _)| i).unwrap_or(0);
            let snippet: String = text[start..].chars().take(180).collect();
            let rel = p
                .strip_prefix(&base)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            let line = text[..pos].lines().count().max(1);
            out.push((rel, snippet.replace('\n', " "), line));
            if out.len() >= 3 {
                break;
            }
        }
    }
    out
}

/// v0.13.0 RAG 上下文统一组装：当前段 ±2 块 + 词法检索（含双语术语扩展）≤10 + 该文读者笔记 ≤3。
/// 最终 sources 满足 ≤12；没有上下文时返回空引导文，不报错。
pub fn gather_context(
    root: &str,
    query: &str,
    rel: Option<&str>,
    line: Option<usize>,
) -> Result<GatherResult, String> {
    let mut sources: Vec<GatherSource> = Vec::new();
    let mut text = String::new();

    if let Some(rel) = rel.filter(|s| !s.trim().is_empty()) {
        let abs = crate::proj_abs(root, rel)?;
        if let Ok(md) = fs::read_to_string(&abs) {
            let lines: Vec<&str> = md.lines().collect();
            let target = line.unwrap_or(1).clamp(1, lines.len().max(1));
            let (s, e) = paragraph_window(&lines, target);
            if s < e {
                let ctx = lines[s..e].join("\n");
                text.push_str(&format!(
                    "【当前上下文】{rel} L{}–L{}\n{ctx}\n\n",
                    s + 1,
                    e
                ));
                sources.push(GatherSource {
                    rel: rel.to_string(),
                    snippet: ctx.chars().take(220).collect(),
                    kind: "current".into(),
                    line: s + 1,
                });
            }
        }
    }

    if !query.trim().is_empty() {
        if let Ok(hits) = crate::search::index_search_work(root.to_string(), query.to_string(), 10) {
            for h in hits {
                if sources.len() >= 10 {
                    break;
                }
                if rel == Some(h.rel.as_str()) && sources.iter().any(|s| s.kind == "current" && s.rel == h.rel) {
                    continue;
                }
                let hit_line = crate::proj_abs(root, &h.rel)
                    .ok()
                    .and_then(|p| fs::read_to_string(p).ok())
                    .map(|t| snippet_line(&t, &h.snippet))
                    .unwrap_or(1);
                text.push_str(&format!("【检索命中】{}\n{}\n\n", h.rel, h.snippet));
                sources.push(GatherSource {
                    rel: h.rel,
                    snippet: h.snippet,
                    kind: "search".into(),
                    line: hit_line,
                });
            }
        }
    }

    if let Some(rel) = rel {
        let stem = std::path::Path::new(rel)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .trim_end_matches("-fusion");
        for (nr, snip, line) in reader_notes_for(root, stem) {
            if sources.len() >= 12 {
                break;
            }
            text.push_str(&format!("【读者笔记】{nr}\n{snip}\n\n"));
            sources.push(GatherSource {
                rel: nr,
                snippet: snip,
                kind: "note".into(),
                line,
            });
        }
    }

    if sources.is_empty() {
        text.push_str("没有找到与查询相关的库内上下文。可以先用 index_search 重建索引后重试。");
    } else {
        text.push_str(&format!(
            "（共 {} 条来源；每条 JSON source 含 rel/snippet/kind，可用于跳转与引用）",
            sources.len()
        ));
    }
    Ok(GatherResult { text, sources })
}

/// char 子串查找（朴素实现，查询串短、每文件最多 3 次命中，足够快）
fn find_sub(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn tool_read_file(root: &str, path: &str, offset: Option<usize>, limit: Option<usize>) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("path 为空。".to_string());
    }
    let abs = crate::proj_abs(root, path)?;
    if !abs.is_file() {
        return Err(format!("{path} 不是文件（不存在或是个目录）。"));
    }
    let text = fs::read_to_string(&abs).map_err(|e| format!("读取 {path} 失败：{e}"))?;
    let lines: Vec<&str> = text.lines().collect();
    let start = offset.unwrap_or(1).max(1);
    let take = limit.unwrap_or(400).clamp(1, 1500);
    if start > lines.len() {
        return Ok(format!("{path} 共 {} 行，offset={start} 超出范围。", lines.len()));
    }
    let end = (start - 1 + take).min(lines.len());
    let mut out = String::new();
    for (i, l) in lines[start - 1..end].iter().enumerate() {
        out.push_str(&format!("{}|{}\n", start + i, l));
    }
    let mut note = format!("（{path} 第 {start}-{end} 行，共 {} 行）", lines.len());
    if end < lines.len() {
        note.push_str(&format!("，后续还有 {} 行未读，可加大 offset 续读", lines.len() - end));
    }
    Ok(format!("{note}\n{out}"))
}

fn tool_write_file(root: &str, path: &str, content: &str, mode: &str) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("path 为空。".to_string());
    }
    let abs = crate::proj_abs(root, path)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let mode_cn = if mode == "append" {
        let mut f = fs::OpenOptions::new().create(true).append(true).open(&abs)
            .map_err(|e| format!("打开 {path} 失败：{e}"))?;
        use std::io::Write;
        f.write_all(content.as_bytes()).map_err(|e| format!("追加写入失败：{e}"))?;
        "追加"
    } else {
        fs::write(&abs, content).map_err(|e| format!("写入 {path} 失败：{e}"))?;
        "覆盖"
    };
    Ok(format!("已{mode_cn}写入 {} 字节 → {path}", content.len()))
}

fn tool_run_python(root: &str, code: &str) -> Result<String, String> {
    if code.trim().is_empty() {
        return Err("代码为空。".to_string());
    }
    let cwd = crate::proj_abs(root, "")?;
    let child = Command::new("python3")
        .arg("-c")
        .arg(code)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 python3 失败：{e}（请确认已安装 Python 3）"))?;
    let pid = child.id();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let out = child.wait_with_output();
        let _ = tx.send(out);
    });
    let output = match rx.recv_timeout(PY_TIMEOUT) {
        Ok(o) => o.map_err(|e| format!("等待 python3 结束失败：{e}"))?,
        Err(_) => {
            // 超时：杀进程（先子进程本人；POSIX 下进程组处理交给 shell=-c 的场景较少，尽力而为）
            let _ = Command::new("kill").arg("-9").arg(pid.to_string()).output();
            return Err(format!("Python 脚本运行超过 {} 秒，已终止。", PY_TIMEOUT.as_secs()));
        }
    };
    let code_out = String::from_utf8_lossy(&output.stdout).into_owned();
    let code_err = String::from_utf8_lossy(&output.stderr).into_owned();
    let mut out = format!("退出码 {}\n", output.status.code().unwrap_or(-1));
    if !code_out.trim().is_empty() {
        out.push_str(&format!("--- stdout ---\n{}", tail_chars(&code_out, 4000)));
    }
    if !code_err.trim().is_empty() {
        out.push_str(&format!("--- stderr ---\n{}", tail_chars(&code_err, 4000)));
    }
    Ok(out)
}

fn tail_chars(s: &str, max: usize) -> String {
    let n = s.chars().count();
    if n <= max {
        s.to_string()
    } else {
        format!("…（输出过长，仅显示末尾 {max} 字符）\n{}", s.chars().skip(n - max).collect::<String>())
    }
}

fn tool_web_search(cse_key: &str, cse_cx: &str, query: &str) -> Result<String, String> {
    let key = cse_key.trim();
    let cx = cse_cx.trim();
    if key.is_empty() || cx.is_empty() {
        return Err("未配置联网搜索：请在 设置 → 通用 填写 Google CSE Key 与 CX。".to_string());
    }
    if query.trim().is_empty() {
        return Err("搜索词为空。".to_string());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .get("https://www.googleapis.com/customsearch/v1")
        .query(&[("key", key), ("cx", cx), ("q", query.trim()), ("num", "10")])
        .send()
        .map_err(|e| format!("搜索请求失败：{e}"))?;
    let status = resp.status();
    let body = resp.text().unwrap_or_default();
    if !status.is_success() {
        let tail: String = body.chars().take(300).collect();
        return Err(format!("搜索 HTTP {status}：{tail}"));
    }
    let data: Value = serde_json::from_str(&body).map_err(|e| format!("搜索结果非 JSON（{e}）"))?;
    let items = data["items"].as_array().cloned().unwrap_or_default();
    if items.is_empty() {
        return Ok(format!("「{query}」没有搜索到结果。"));
    }
    let mut out = String::new();
    for (i, it) in items.iter().enumerate() {
        let title = it["title"].as_str().unwrap_or("");
        let link = it["link"].as_str().unwrap_or("");
        let snippet = it["snippet"].as_str().unwrap_or("");
        out.push_str(&format!("{}. {}\n{}\n{}\n\n", i + 1, title, link, snippet));
    }
    Ok(out.trim_end().to_string())
}

fn tool_fetch_url(url: &str) -> Result<String, String> {
    let u = url.trim();
    if !u.starts_with("https://") && !u.starts_with("http://") {
        return Err("只允许 http(s) 链接。".to_string());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let resp = client
        .get(u)
        .header("User-Agent", "Mozilla/5.0 (ResearchFusion AI 助理)")
        .send()
        .map_err(|e| format!("抓取失败：{e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("抓取 HTTP {status}"));
    }
    let body = resp.text().unwrap_or_default();
    Ok(preview_str(&html_to_text(&body), 30_000))
}

/// 无依赖的 HTML → 纯文本：去 script/style/noscript，块级标签换行，解码常见实体，折叠空白。
/// '<'/'>' 是单字节 ASCII，UTF-8 中不可能出现在多字节字符内部，因此按字节定位标签再按切片取原文是安全的。
fn html_to_text(html: &str) -> String {
    let lower = html.to_lowercase();
    let bytes = html.as_bytes();
    let mut out = String::with_capacity(html.len() / 2);
    let mut i = 0usize;
    let mut text_start = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            if let Some(end_rel) = lower[i..].find('>') {
                let end = i + end_rel; // '>' 的字节位置
                out.push_str(&html[text_start..i]);
                let tag = &lower[i + 1..end];
                let tag_name: String = tag
                    .chars()
                    .skip_while(|c| !c.is_alphanumeric())
                    .take_while(|c| c.is_alphanumeric())
                    .collect();
                if matches!(
                    tag_name.as_str(),
                    "script" | "style" | "noscript" | "template" | "svg" | "head" | "header" | "footer" | "nav"
                ) {
                    // 跳过整段元素（到对应结束标签；找不到就跳过开标签本身）
                    let close = format!("</{tag_name}");
                    let from = end + 1;
                    i = lower[from..].find(&close).map(|rel| from + rel + close.len()).unwrap_or(from);
                    text_start = i;
                    continue;
                }
                if matches!(
                    tag_name.as_str(),
                    "br" | "p" | "div" | "li" | "tr" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "section" | "article" | "blockquote"
                ) {
                    out.push('\n');
                }
                i = end + 1;
                text_start = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&html[text_start..]);
    decode_entities(&out)
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
        .lines()
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&ldquo;", "“")
        .replace("&rdquo;", "”")
        .replace("&mdash;", "—")
}

// ---------- v0.11.65：AI 对话导出纯 Markdown（桌面/iOS 同构） ----------

/// 把一轮对话导出为纯 Markdown 存档：front matter（title/created/session）+
/// 「## 用户 / ## ResearchFusion AI」分节，写 ai-chats/<stem>.md/<stem>.md（bundle）。
/// 内容原样落盘（模型输出本就是 Markdown），不夹带任何 JSON 结构符号。
/// messages_json：[{"role":"user","content":"…"},{"role":"assistant","content":"…"}]
pub fn chat_export_markdown_work(root: &str, title: &str, messages_json: &str) -> Result<String, String> {
    #[derive(Deserialize)]
    struct Msg {
        role: String,
        content: String,
    }
    let messages: Vec<Msg> =
        serde_json::from_str(messages_json).map_err(|e| format!("对话消息 JSON 无效：{e}"))?;
    if messages.is_empty() {
        return Err("对话为空，无需导出。".into());
    }
    let dir = crate::proj_abs(root, "ai-chats")?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 ai-chats 目录失败：{e}"))?;
    // 文件名：标题清洗 + 首轮内容散列。hash 不能覆盖全部消息，否则每次续聊后
    // 都会生成新文件，无法满足「同一会话覆盖同一 bundle」。
    let base = crate::engine::sanitize_short_title(title);
    let base = if base.is_empty() { "ai-chat".to_string() } else { base };
    let mut hash: u32 = 5381;
    for b in format!("{}\n{}", title, messages[0].content).bytes() {
        hash = hash.wrapping_mul(33).wrapping_add(b as u32);
    }
    let stem = format!("{base}-{:08x}.md", hash);
    let rel = format!("ai-chats/{stem}/{stem}");
    let mut md = String::new();
    md.push_str("---\n");
    md.push_str(&format!(
        "title: \"{}\"\ncreated: {}\nagent_session: \"chat-{:08x}\"\n---\n\n",
        title.replace('"', "\\\""),
        chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%z"),
        hash
    ));
    md.push_str(&format!("# {}\n", title.trim()));
    for m in &messages {
        if m.content.trim().is_empty() {
            continue;
        }
        let who = if m.role == "assistant" { "ResearchFusion AI" } else { "用户" };
        md.push_str(&format!("\n\n## {}\n\n{}\n", who, m.content.trim()));
    }
    let abs = crate::proj_abs(root, &rel)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建对话 bundle 失败：{e}"))?;
    }
    fs::write(&abs, md).map_err(|e| format!("写入对话存档失败：{e}"))?;
    Ok(rel)
}

/// 把选区类快捷动作的回答写入当前文档 bundle 的 AI 批注源（`ai-notes.md`）。
/// 不写进 Zotero 会重写的 `annotations.md`；后续可由 fusion 读取此文件再注入显示稿。
pub fn chat_append_doc_note_work(
    root: &str,
    doc_rel: &str,
    action: &str,
    question: &str,
    answer: &str,
    selection: Option<&str>,
) -> Result<String, String> {
    if !doc_rel.to_ascii_lowercase().ends_with(".md") {
        return Err("文档 AI 批注只支持 Markdown 文档".to_string());
    }
    let dir = doc_rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    let rel = if dir.is_empty() {
        "ai-notes.md".to_string()
    } else {
        format!("{dir}/ai-notes.md")
    };
    let abs = crate::proj_abs(root, &rel)?;
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建文档批注目录失败：{e}"))?;
    }
    let mut text = fs::read_to_string(&abs).unwrap_or_default();
    if text.trim().is_empty() {
        let name = doc_rel.rsplit('/').next().unwrap_or(doc_rel);
        text = format!("# {} · AI 批注\n", name.trim_end_matches(".md"));
    }
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!(
        "\n## {} · {}\n\n来源：`{}`\n\n",
        chrono::Local::now().format("%Y-%m-%d %H:%M"),
        action.trim(),
        doc_rel
    ));
    if let Some(sel) = selection.map(str::trim).filter(|s| !s.is_empty()) {
        let quoted = sel.lines().map(|l| format!("> {l}")).collect::<Vec<_>>().join("\n");
        text.push_str(&quoted);
        text.push_str("\n\n");
    }
    if !question.trim().is_empty() {
        text.push_str(&format!("**提问**：{}\n\n", question.trim()));
    }
    text.push_str(answer.trim());
    text.push('\n');
    fs::write(&abs, text).map_err(|e| format!("写入文档 AI 批注失败：{e}"))?;
    Ok(rel)
}

#[tauri::command]
pub async fn chat_append_doc_note(
    root: String,
    doc_rel: String,
    action: String,
    question: String,
    answer: String,
    selection: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        chat_append_doc_note_work(&root, &doc_rel, &action, &question, &answer, selection.as_deref())
    })
    .await
    .map_err(|e| format!("文档批注任务异常：{e}"))?
}

#[tauri::command]
pub async fn chat_export_markdown(root: String, title: String, messages_json: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || chat_export_markdown_work(&root, &title, &messages_json))
        .await
        .map_err(|e| format!("对话导出任务异常：{e}"))?
}

// ---------- 测试 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutating_classification() {
        assert!(is_mutating_tool("write_file"));
        assert!(is_mutating_tool("run_python"));
        assert!(!is_mutating_tool("read_file"));
        assert!(!is_mutating_tool("search_text"));
        assert!(!is_mutating_tool("web_search"));
    }

    #[test]
    fn html_to_text_strips_scripts_and_tags() {
        let html = r#"<html><head><title>t</title><script>var a=1;</script></head>
<body><h1>标题</h1><p>Hello&nbsp;<b>world</b></p><style>.x{}</style><p>第二段</p></body></html>"#;
        let text = html_to_text(html);
        assert!(text.contains("标题"));
        assert!(text.contains("Hello world"));
        assert!(text.contains("第二段"));
        assert!(!text.contains("var a"));
        assert!(!text.contains(".x{}"));
        assert!(!text.contains("<b>"));
    }

    #[test]
    fn html_to_text_keeps_utf8_intact() {
        let html = "<p>数学 ∑∫ ≠ 𝑥² 测试</p>";
        let text = html_to_text(html);
        assert!(text.contains("数学 ∑∫ ≠ 𝑥² 测试"));
    }

    #[test]
    fn find_sub_works() {
        let hay: Vec<char> = "abc中文def".chars().collect();
        let needle: Vec<char> = "中文".chars().collect();
        assert_eq!(find_sub(&hay, &needle), Some(3));
        assert_eq!(find_sub(&hay, &vec![]), None);
    }

    #[test]
    fn describe_pending_write_file() {
        let pending = vec![json!({
            "idx": 0,
            "call_id": "call_1",
            "tool": "write_file",
            "args": r##"{"path":"notes/a.md","content":"# 你好\n","mode":"append"}"##,
        })];
        let d = describe_pending(&pending);
        assert_eq!(d[0].id, 0);
        assert!(d[0].title.contains("notes/a.md"));
        assert!(d[0].title.contains("追加"));
        assert!(d[0].detail.contains("# 你好"));
    }

    #[test]
    fn tools_schema_is_valid_openai_shape() {
        let s = tools_schema();
        let arr = s.as_array().unwrap();
        // list_files/search_text/read_file/write_file/run_python/gather_context/propose_plan/load_skill/web_search/fetch_url
        assert_eq!(arr.len(), 10);
        for t in arr {
            assert_eq!(t["type"], "function");
            assert!(t["function"]["name"].as_str().unwrap().len() > 1);
            assert!(t["function"]["parameters"]["type"] == "object");
        }
        let names: Vec<&str> = arr.iter().filter_map(|t| t["function"]["name"].as_str()).collect();
        for want in ["gather_context", "propose_plan", "load_skill"] {
            assert!(names.contains(&want), "missing tool {want}");
        }
    }

    #[test]
    fn preview_and_tail_caps() {
        let long: String = (0..5000).map(|i| (i % 10).to_string()).collect();
        assert!(preview_str(&long, 100).chars().count() < 140);
        assert!(tail_chars(&long, 100).chars().count() <= 100 + 40);
        let short = "abc";
        assert_eq!(preview_str(short, 100), "abc");
    }

    #[test]
    fn decode_entities_common() {
        assert_eq!(decode_entities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39;"), "a & b <c> \"d\" 'e'");
    }

    /// v0.10.75 回归：assistant 消息必须带 tool_calls（此前缺失导致 role=tool 无前置，DeepSeek 400）
    #[test]
    fn assistant_tool_message_shape() {
        let calls = vec![
            ToolCall { id: "call_1".into(), name: "search_text".into(), args: r#"{"query":"x"}"#.into() },
            ToolCall { id: "call_2".into(), name: "write_file".into(), args: "{}".into() },
        ];
        let m = assistant_tool_message("先看再写", &calls);
        assert_eq!(m["role"], "assistant");
        assert_eq!(m["content"], "先看再写");
        let tcs = m["tool_calls"].as_array().unwrap();
        assert_eq!(tcs.len(), 2);
        assert_eq!(tcs[0]["id"], "call_1");
        assert_eq!(tcs[0]["type"], "function");
        assert_eq!(tcs[0]["function"]["name"], "search_text");
        assert_eq!(tcs[1]["function"]["arguments"], "{}");
        // 空 content → Null（OpenAI 规范允许）
        let m2 = assistant_tool_message("", &calls);
        assert!(m2["content"].is_null());
    }

    /// 工具链端到端：临时项目目录上跑 write→read→list→search→python→append→越界拒绝
    #[test]
    fn tools_roundtrip_on_temp_project() {
        let dir = std::env::temp_dir().join(format!("rf-agent-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let r = tool_write_file(&root, "notes/a.md", "# 标题\n内容行\n", "overwrite").unwrap();
        assert!(r.contains("覆盖"), "{r}");
        let r = tool_read_file(&root, "notes/a.md", None, None).unwrap();
        assert!(r.contains("1|# 标题"), "{r}");
        assert!(tool_list_files(&root, "").unwrap().contains("notes/a.md"));
        assert!(tool_search_text(&root, "内容行").unwrap().contains("notes/a.md"));
        assert!(tool_run_python(&root, "print('hi')").unwrap().contains("hi"));
        let r = tool_write_file(&root, "notes/a.md", "追加行\n", "append").unwrap();
        assert!(r.contains("追加"), "{r}");
        assert!(tool_read_file(&root, "notes/a.md", None, None).unwrap().contains("追加行"));
        // 越界与目录当文件读
        assert!(tool_read_file(&root, "../outside.md", None, None).is_err());
        assert!(tool_read_file(&root, "notes", None, None).is_err());
        // python 报错也返回结构化结果（退出码非 0 + stderr）
        let r = tool_run_python(&root, "import sys; print('oops', file=sys.stderr); sys.exit(3)").unwrap();
        assert!(r.contains("退出码 3") && r.contains("oops"), "{r}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn execute_tool_state_registers_sources_and_finalize_links() {
        let dir = std::env::temp_dir().join(format!("rf-agent-sources-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.md"), "# T\n\nFirst line evidence.\nSecond line.\n").unwrap();
        let root = dir.to_string_lossy().into_owned();
        let mut st = AgentState::default();
        let out = execute_tool_state(&root, "", "", "read_file", r#"{"path":"a.md","offset":1,"limit":4}"#, &mut st).unwrap();
        assert!(out.contains("[S1]"), "{out}");
        assert_eq!(st.sources.len(), 1);
        assert_eq!(st.sources[0].rel, "a.md");
        let done = execute_tool_state(&root, "", "", "propose_plan", r#"{"plan":"1. edit"}"#, &mut st).unwrap();
        assert!(done.contains("已批准"));
        let fin = finalize_answer(&root, "结论 [S1]，缺失 [S9]，运行 [r](run:run-000-0-0)。", &st.sources);
        assert!(fin.contains("[S1](a.md#L1)"), "{fin}");
        assert!(fin.contains("## 证据来源"), "{fin}");
        assert!(fin.contains("[S9]"), "{fin}");
        assert!(fin.contains("缺少对应来源"), "{fin}");
        assert!(fin.contains("运行记录缺失：run-000-0-0"), "{fin}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gather_context_includes_current_window_and_caps_sources() {
        let _guard = crate::jobs::test_lock().lock().unwrap();
        let dir = std::env::temp_dir().join(format!("rf-agent-gather-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("literature")).unwrap();
        fs::create_dir_all(dir.join("notes")).unwrap();
        let paper = "# Intro\n\npara 1\n\npara 2\n\npara 3 with Schouten bracket\n\npara 4\n\npara 5\n\npara 6\n";
        fs::write(dir.join("literature/p-fusion.md"), paper).unwrap();
        fs::write(dir.join("notes/note.md"), "读 p 这篇论文：Schouten 括号 很关键").unwrap();
        let root = dir.to_string_lossy().into_owned();
        crate::search::index_rebuild_work(root.clone()).unwrap();
        let g = gather_context(&root, "Schouten 括号", Some("literature/p-fusion.md"), Some(7)).unwrap();
        assert!(g.sources.len() <= 12, "{}", g.sources.len());
        assert!(g.sources.iter().any(|s| s.kind == "current"));
        assert!(g.text.contains("【当前上下文】"));
        assert!(g.text.contains("【检索命中】"), "{}", g.text);
        assert!(g.sources.iter().any(|s| s.kind == "search"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_context_message_prepends_project_files_and_rejects_escape() {
        let dir = std::env::temp_dir().join(format!("rf-agent-context-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("literature")).unwrap();
        fs::write(dir.join("literature/p.md"), "# 摘要\n共享内容 Alpha").unwrap();
        let root = dir.to_string_lossy().into_owned();

        let contexts = vec![AgentContext { rel: "literature/p.md".into() }];
        let msg = build_context_message(&root, "这个问题", Some(&contexts)).unwrap();
        assert!(msg.contains("【项目上下文：literature/p.md】"), "{msg}");
        assert!(msg.contains("共享内容 Alpha"), "{msg}");
        assert!(msg.contains("【用户问题】\n这个问题"), "{msg}");
        // 只从项目根目录读取，不能借上下文入口越界。
        let escaped = vec![AgentContext { rel: "../escape.md".into() }];
        assert!(build_context_message(&root, "这个问题", Some(&escaped)).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_append_doc_note_creates_bundle_source_and_appends() {
        let dir = std::env::temp_dir().join(format!("rf-agent-docnote-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("literature/p")).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let rel = chat_append_doc_note_work(
            &root,
            "literature/p/p-fusion.md",
            "解释选中",
            "这句话是什么意思？",
            "这是第一段回答。",
            Some("第一行\n第二行"),
        )
        .unwrap();
        assert_eq!(rel, "literature/p/ai-notes.md");
        let text = fs::read_to_string(dir.join(&rel)).unwrap();
        assert!(text.contains("# p-fusion · AI 批注"), "{text}");
        assert!(text.contains("来源：`literature/p/p-fusion.md`"), "{text}");
        assert!(text.contains("> 第一行\n> 第二行"), "{text}");
        assert!(text.contains("**提问**：这句话是什么意思？"), "{text}");
        assert!(text.contains("这是第一段回答。"), "{text}");

        chat_append_doc_note_work(
            &root,
            "literature/p/p-fusion.md",
            "润色选中",
            "",
            "这是第二段回答。",
            None,
        )
        .unwrap();
        let text = fs::read_to_string(dir.join(&rel)).unwrap();
        assert!(text.contains("这是第一段回答。"), "{text}");
        assert!(text.contains("这是第二段回答。"), "{text}");
        assert_eq!(text.matches("# p-fusion · AI 批注").count(), 1, "{text}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_export_keeps_stable_bundle_for_same_conversation() {
        let dir = std::env::temp_dir().join(format!("rf-agent-export-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let first = r#"[
            {"role":"user","content":"第一问"},
            {"role":"assistant","content":"第一答"}
        ]"#;
        let second = r#"[
            {"role":"user","content":"第一问"},
            {"role":"assistant","content":"第一答"},
            {"role":"user","content":"继续"},
            {"role":"assistant","content":"第二答"}
        ]"#;
        let p1 = chat_export_markdown_work(&root, "会话标题", first).unwrap();
        let p2 = chat_export_markdown_work(&root, "会话标题", second).unwrap();
        assert_eq!(p1, p2);
        let text = fs::read_to_string(dir.join(&p1)).unwrap();
        assert!(text.contains("## 用户\n\n第一问"), "{text}");
        assert!(text.contains("## ResearchFusion AI\n\n第二答"), "{text}");
        assert!(!text.contains("第一答") || text.matches("第一答").count() == 1, "{text}");

        let _ = fs::remove_dir_all(&dir);
    }
}
