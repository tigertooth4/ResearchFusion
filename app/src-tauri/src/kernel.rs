//! CAS 内核子进程运行底座：与内核无关的进程管道 + 执行键 PID 登记/终止。
//! 内核特定包装与 Tauri command 在后续阶段接入。移植自 TinyTalk kernel_manager.rs，
//! 按本项目 std::process 范式改写（engine.rs 同款），不引入 tokio 依赖。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::jobs;

/// 执行键 → 正在运行的子进程 PID（前端「终止」按钮按执行键定位进程）
static RUNNING_PIDS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();

fn running_pids() -> &'static Mutex<HashMap<String, u32>> {
    RUNNING_PIDS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(unix)]
fn kill_pid(pid: u32) {
    let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/F", "/T"])
        .status();
}

/// 按执行键强制结束正在运行的内核进程；无登记进程时返回 false。
pub fn kill_exec(exec_key: &str) -> bool {
    let pid = match running_pids().lock().unwrap().get(exec_key) {
        Some(&p) => p,
        None => return false,
    };
    kill_pid(pid);
    true
}

fn dirs_home() -> Option<String> {
    std::env::var("HOME").ok()
}

/// GUI 应用（Finder 启动）PATH 只有系统目录；前置可执行文件自身目录、Homebrew 与用户本地 bin，
/// 让内核依赖的外部工具（ffmpeg/python 等）可被找到。
fn augmented_path(bin_dir: Option<&Path>) -> String {
    let mut dirs: Vec<String> = Vec::new();
    if let Some(d) = bin_dir {
        dirs.push(d.to_string_lossy().to_string());
    }
    if let Some(home) = dirs_home() {
        dirs.push(format!("{home}/.local/bin"));
        dirs.push(format!("{home}/miniforge3/condabin"));
        dirs.push(format!("{home}/miniconda3/condabin"));
        dirs.push(format!("{home}/anaconda3/condabin"));
        dirs.push(format!("{home}/.elan/bin"));
    }
    for d in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"] {
        dirs.push(d.to_string());
    }
    dirs.push(std::env::var("PATH").unwrap_or_default());
    dirs.join(":")
}

/// 在增补后的 PATH 目录里查找可执行文件，返回首个命中的绝对路径（供内核自动解析与探测）。
fn find_on_path(name: &str) -> Option<String> {
    for dir in augmented_path(None).split(':') {
        if dir.is_empty() {
            continue;
        }
        let cand = Path::new(dir).join(name);
        if cand.is_file() {
            return Some(cand.to_string_lossy().to_string());
        }
    }
    None
}

/// 临时脚本文件唯一序号：并发运行时避免同名 .m/.sage 互相覆盖。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_script(ext: &str) -> std::path::PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("rf_cas_{}_{}.{}", std::process::id(), seq, ext))
}

/// 运行一个进程：可选喂入 stdin，独立线程读走 stdout/stderr（防管道死锁），
/// 超时杀进程并宽限收集残存输出。exec_key 用于登记 PID 供终止按钮查找。
/// 同步函数，调用方应在 spawn_blocking 内执行。
pub fn run_process_at(
    prog: &str,
    args: &[&str],
    stdin_data: Option<&str>,
    dur: Duration,
    cwd: Option<&Path>,
    exec_key: Option<&str>,
) -> Result<Output, String> {
    let mut cmd = Command::new(prog);
    cmd.args(args)
        .stdin(if stdin_data.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PATH", augmented_path(Path::new(prog).parent()));
    // macOS GUI 由 launchd 启动，缺 LANG/LC_*：wolframscript 据此推断字符集，
    // 非 ASCII 会乱码。父进程缺省时补 UTF-8 locale（已显式设置则尊重原值）。
    for var in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if std::env::var_os(var).is_none() {
            cmd.env(var, "en_US.UTF-8");
        }
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    let mut child = cmd.spawn().map_err(|e| format!("无法启动 {prog}: {e}"))?;

    if let Some(k) = exec_key {
        running_pids().lock().unwrap().insert(k.to_string(), child.id());
    }
    let cleanup = || {
        if let Some(k) = exec_key {
            running_pids().lock().unwrap().remove(k);
        }
    };

    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
    let (err_tx, err_rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = out_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        let _ = out_tx.send(buf);
    });
    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = err_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        let _ = err_tx.send(buf);
    });

    if let (Some(mut stdin), Some(data)) = (child.stdin.take(), stdin_data) {
        if let Err(e) = stdin.write_all(data.as_bytes()) {
            let _ = child.kill();
            let _ = child.wait();
            cleanup();
            return Err(format!("写入 stdin 失败: {e}"));
        }
        // stdin 句柄离开作用域即关闭 = EOF，子进程才会结束读取
    }

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Ok(s),
            Ok(None) => {
                if start.elapsed() >= dur {
                    break Err(());
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                cleanup();
                return Err(format!("进程异常: {e}"));
            }
        }
    };

    let result = match status {
        Ok(status) => {
            let stdout = out_rx.recv().unwrap_or_default();
            let stderr = err_rx.recv().unwrap_or_default();
            Ok(Output { status, stdout, stderr })
        }
        Err(()) => {
            let _ = child.kill();
            let _ = child.wait();
            // 宽限 2 秒收集残存输出（孙子进程可能仍占着管道，不能无限等）
            let grace = Duration::from_secs(2);
            let stdout = out_rx.recv_timeout(grace).unwrap_or_default();
            let stderr = err_rx.recv_timeout(grace).unwrap_or_default();
            let produced = [
                String::from_utf8_lossy(&stdout).trim().to_string(),
                String::from_utf8_lossy(&stderr).trim().to_string(),
            ]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
            let tail = if produced.is_empty() {
                String::new()
            } else {
                format!("\n超时前进程已产生的输出：\n{produced}")
            };
            Err(format!("执行超时（{} 秒），进程已终止{tail}", dur.as_secs()))
        }
    };
    cleanup();
    result
}

/// 把进程输出整理成文本：成功取 stdout（空则「无输出」），失败附退出码与 stderr。
#[allow(dead_code)]
pub fn output_text(out: &Output) -> String {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        if stdout.is_empty() { "（无输出）".into() } else { stdout }
    } else {
        format!("退出码 {:?}\n{}\n{}", out.status.code(), stdout, stderr)
    }
}

// ——— Wolfram 内核适配（P1：纯文本输出；图形导出留待后续阶段）———

/// 内核执行结果：type=text 正常输出，type=error 错误（前端在输出区原位展示，不抛异常）。
/// artifacts：本次执行落入 cas/<id>/ 的媒体产物（项目相对路径，png/gif/mp4 等），供卡片内展示。
#[derive(Serialize)]
pub struct KernelOutput {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
    pub artifacts: Vec<String>,
}

impl KernelOutput {
    fn text(t: String) -> Self {
        Self { kind: "text".into(), text: t, artifacts: Vec::new() }
    }
    fn error(t: String) -> Self {
        Self { kind: "error".into(), text: t, artifacts: Vec::new() }
    }
}

/// 产物目录内可展示的媒体文件（图形/动画）。
fn is_media_artifact(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".webm"]
        .iter()
        .any(|e| n.ends_with(e))
}

/// 产物目录内内核写出的代码/文本产物（展示用；不含 output/status/artifacts 控制文件）。
fn is_code_artifact(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".wl", ".wls", ".nb", ".py", ".m", ".sage", ".spad", ".sh", ".js", ".ts", ".c", ".cpp", ".java", ".ti"]
        .iter()
        .any(|e| n.ends_with(e))
}

/// 内核可用性探测结果：resolved 为自动解析后的可执行路径，exists 表示是否找到。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelDetect {
    pub path: String,
    pub resolved: String,
    pub exists: bool,
}

fn is_wolfram_lang(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "wolfram" | "mathematica" | "wl" | "wolframscript" | "mma"
    )
}

fn expand_home(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        dirs_home().map(|h| format!("{h}/{rest}")).unwrap_or_else(|| path.to_string())
    } else {
        path.to_string()
    }
}

/// 解析 wolframscript：配置路径（含 ~/ 展开）存在则用之；否则探测常见安装位置。
/// 推荐指向 WolframScript（识别 -code 后输出即退出）；指向 WolframKernel（REPL）时 -code 被忽略。
fn resolve_wolfram_cli(path: &str) -> String {
    let expanded = expand_home(path);
    if Path::new(&expanded).exists() {
        return expanded;
    }
    for c in [
        "/usr/local/bin/wolframscript",
        "/opt/homebrew/bin/wolframscript",
        "/Applications/Wolfram Desktop.app/Contents/MacOS/wolframscript",
        "/Applications/Wolfram Engine.app/Contents/MacOS/wolframscript",
        "/Applications/Mathematica.app/Contents/MacOS/wolframscript",
    ] {
        if Path::new(c).exists() {
            return c.to_string();
        }
    }
    expanded
}

/// 跟踪 ()[]{}、字符串、嵌套注释的状态机，供 Wolfram 语句拆分/抑制判断共用
struct WolframScan {
    chars: Vec<char>,
    depth: i32,
    comment: i32,
    in_str: bool,
}

impl WolframScan {
    fn new(s: &str) -> Self {
        WolframScan { chars: s.chars().collect(), depth: 0, comment: 0, in_str: false }
    }
    /// 从 i 消费一个字符并更新状态；返回新的下标。调用方保证 i < len
    fn step(&mut self, i: usize) -> usize {
        let n = self.chars.len();
        let c = self.chars[i];
        if self.in_str {
            if c == '\\' && i + 1 < n {
                return i + 2;
            }
            if c == '"' {
                self.in_str = false;
            }
            return i + 1;
        }
        if self.comment > 0 {
            if c == '(' && i + 1 < n && self.chars[i + 1] == '*' {
                self.comment += 1;
                return i + 2;
            }
            if c == '*' && i + 1 < n && self.chars[i + 1] == ')' {
                self.comment -= 1;
                return i + 2;
            }
            return i + 1;
        }
        match c {
            '"' => self.in_str = true,
            '(' if i + 1 < n && self.chars[i + 1] == '*' => self.comment = 1,
            '(' | '[' | '{' => self.depth += 1,
            ')' | ']' | '}' => {
                if self.depth > 0 {
                    self.depth -= 1;
                }
            }
            _ => {}
        }
        i + 1
    }
}

/// 行尾运算符 → 续行；下一行以中缀符开头 → 续行（内核对换行的续行判定近似）
fn wolfram_line_continues(line: &str, chars: &[char], mut j: usize, n: usize) -> bool {
    let last = match line.trim_end().chars().last() {
        Some(c) => c,
        None => return false,
    };
    if matches!(last, '+' | '-' | '*' | '/' | '^' | '=' | '<' | '>' | '&' | '|' | '@' | ':' | ',' | '?' | '!' | '#' | '~') {
        return true;
    }
    while j < n && (chars[j] == ' ' || chars[j] == '\t' || chars[j] == '\r') {
        j += 1;
    }
    if j < n {
        let c = chars[j];
        if matches!(c, '+' | '-' | '*' | '/' | '^' | '=' | '<' | '>' | '&' | '|' | '@' | ':' | ',' | '?' | '~' | '.') {
            return true;
        }
    }
    false
}

/// 语句去掉注释后是否还有实际代码字符。纯注释段不能成为语句：
/// 包装成 `ttR1 = ( (* … *) );` 后括号内为空，`()` 不是合法表达式，会让整批求值 $Failed
fn wolfram_stmt_has_code(stmt: &str) -> bool {
    let mut sc = WolframScan::new(stmt);
    let n = sc.chars.len();
    let mut i = 0usize;
    while i < n {
        let c = sc.chars[i];
        let comment_start = c == '(' && i + 1 < n && sc.chars[i + 1] == '*';
        if !sc.in_str && sc.comment == 0 && c != '"' && !comment_start && !c.is_whitespace() {
            return true;
        }
        i = sc.step(i);
    }
    false
}

/// 按 Mathematica 笔记本的逐行语义把整段代码拆成顶层语句：
/// 括号/字符串/注释内不拆；行尾运算符或下一行以中缀符开头时视为续行；
/// 一行内多个表达式（分号连接）保持为一条语句，求值时只留最后一个值——与原生一致。
fn split_wolfram_statements(code: &str) -> Vec<String> {
    let mut sc = WolframScan::new(code);
    let n = sc.chars.len();
    let mut out: Vec<String> = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < n {
        let c = sc.chars[i];
        if c != '\n' || sc.depth > 0 || sc.in_str || sc.comment > 0 {
            i = sc.step(i);
            continue;
        }
        let line: String = sc.chars[start..i].iter().collect();
        if wolfram_line_continues(&line, &sc.chars, i + 1, n) {
            i += 1;
            continue;
        }
        let t = line.trim();
        if wolfram_stmt_has_code(t) {
            out.push(t.to_string());
        }
        i += 1;
        start = i;
    }
    let tail: String = sc.chars[start..n].iter().collect();
    let t = tail.trim();
    if wolfram_stmt_has_code(t) {
        out.push(t.to_string());
    }
    out
}

/// 语句最后一个「代码字符」（字符串与注释之外）是分号 → 按原生语义该语句无输出
fn wolfram_stmt_suppressed(stmt: &str) -> bool {
    let mut sc = WolframScan::new(stmt);
    let n = sc.chars.len();
    let mut last_code: Option<char> = None;
    let mut i = 0usize;
    while i < n {
        let c = sc.chars[i];
        if !sc.in_str && sc.comment == 0 && c != '"' && !(c == '(' && i + 1 < n && sc.chars[i + 1] == '*') {
            last_code = Some(c);
        }
        i = sc.step(i);
    }
    last_code == Some(';')
}

/// 逐语句求值、逐条输出，模拟 Mathematica 笔记本按行输出：每个顶层语句独立求值，
/// 结果非 Null 则 Print（Null 与行尾 ; 按原生语义抑制）。包装语句自身以 ; 结尾，
/// wrapper 的值不会混进输出。P1 不做图形导出——Graphics 对象按文本打印（-Graphics-）。
fn wrap_wolfram_code(code: &str) -> String {
    let stmts = split_wolfram_statements(code);
    let mut out = String::new();
    for (idx, s) in stmts.iter().enumerate() {
        let v = format!("ttR{}", idx + 1);
        out.push_str(&format!("{v} = ( {s} );\n"));
        if wolfram_stmt_suppressed(s) {
            continue;
        }
        out.push_str(&format!("If[{v} =!= Null, Print[{v}]];\n"));
    }
    out.push_str("Null;\n");
    out
}

/// P3：带图形/动画捕获的 Wolfram 包装——语句结果为 Graphics/Graphics3D/Image 就 Export 成
/// plot-N.png，Animation 就 Export anim-N.gif（写入 cwd = cas/<id>/）；导出失败回退文本打印。
fn wrap_wolfram_code_capture(code: &str) -> String {
    let stmts = split_wolfram_statements(code);
    let mut out = String::new();
    for (idx, s) in stmts.iter().enumerate() {
        let n = idx + 1;
        let v = format!("ttR{n}");
        let g = format!("ttG{n}");
        out.push_str(&format!("{v} = ( {s} );\n"));
        if wolfram_stmt_suppressed(s) {
            continue;
        }
        out.push_str(&format!("{g} = False;\n"));
        out.push_str(&format!(
            "If[{v} =!= Null && MatchQ[{v}, _Graphics | _Graphics3D | _Image], Quiet[Check[Export[\"plot-{n}.png\", {v}]; {g} = True, Null]]];\n"
        ));
        out.push_str(&format!(
            "If[{v} =!= Null && MatchQ[{v}, _Animation], Quiet[Check[Export[\"anim-{n}.gif\", {v}]; {g} = True, Null]]];\n"
        ));
        out.push_str(&format!("If[{v} =!= Null && !{g}, Print[{v}]];\n"));
    }
    out.push_str("Null;\n");
    out
}
fn clean_wolfram(text: &str) -> String {
    let mut lines: Vec<&str> = text
        .lines()
        .filter(|l| {
            let t = l.trim();
            !(t.starts_with("Wolfram ") && t.contains("Kernel")
                || t.starts_with("Copyright")
                || t.starts_with("In[")
                || t.is_empty())
        })
        .collect();
    while lines.last().is_some_and(|l| l.trim() == "Null") {
        lines.pop();
    }
    lines.join("\n")
}

/// 执行一段 Wolfram 代码（同步，调用方在 spawn_blocking 内运行）。
/// cwd 为项目绝对路径，代码内相对路径读写落在项目内；exec_key 供终止按钮定位进程。
fn exec_wolfram(lang: &str, code: &str, path: &str, cwd: Option<&str>, exec_key: Option<&str>, capture: bool) -> KernelOutput {
    if !is_wolfram_lang(lang) {
        return KernelOutput::error(format!("暂不支持的内核：{lang}（当前仅 Wolfram）"));
    }
    let resolved = resolve_wolfram_cli(path);
    if resolved.is_empty() || !Path::new(&resolved).exists() {
        return KernelOutput::error("Wolfram 内核未找到（设置 → 内核路径配置 wolframscript）".into());
    }
    let cwd_path = cwd.map(std::path::PathBuf::from).filter(|p| p.is_dir());
    let wrapped = if capture { wrap_wolfram_code_capture(code) } else { wrap_wolfram_code(code) };
    // -charset UTF8：GUI 子进程无终端语言环境，非 ASCII 输出默认会被转义成乱码，显式锁定 UTF-8
    let args = ["-code", wrapped.as_str(), "-charset", "UTF8"];
    match run_process_at(&resolved, &args, None, Duration::from_secs(120), cwd_path.as_deref(), exec_key) {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let cleaned = clean_wolfram(&stdout);
            if !out.status.success() {
                let mut msg = cleaned;
                if !stderr.is_empty() {
                    if !msg.is_empty() {
                        msg.push('\n');
                    }
                    msg.push_str(&stderr);
                }
                if msg.is_empty() {
                    msg = format!("Wolfram 内核退出码 {:?}", out.status.code());
                }
                return KernelOutput::error(msg);
            }
            if !cleaned.is_empty() {
                return KernelOutput::text(cleaned);
            }
            if stdout.lines().any(|l| l.trim_start().starts_with("In[")) {
                // 原始输出有 In[…] 提示符：路径多半指向 WolframKernel（REPL），-code 被忽略
                return KernelOutput::text("（无输出——若路径配置为 WolframKernel 请改用 WolframScript）".into());
            }
            // cleaned 为空：所有语句都被 ; 抑制（纯定义块），如实返回空文本
            KernelOutput::text(String::new())
        }
        Err(e) => KernelOutput::error(e),
    }
}

// ——— 多内核注册表（P2）：lang → 内核路由 + 各内核路径解析/包装/清洗 ———
// 纯文本输出、进程独立（每次运行新起子进程），不做图形导出与跨内核共享状态。

/// 内核语言标签 → 内核 id。未知语言返回 None（前端渲染门已拦截，此处为后端兜底）。
fn kernel_id_for_lang(lang: &str) -> Option<&'static str> {
    match lang.trim().to_ascii_lowercase().as_str() {
        "wolfram" | "mathematica" | "wl" | "wolframscript" | "mma" => Some("wolfram"),
        "python" | "python3" | "py" | "sympy" => Some("python"),
        "octave" | "matlab" => Some("octave"),
        "fricas" => Some("fricas"),
        "sagemath" | "sage" => Some("sagemath"),
        _ => None,
    }
}

/// 内核显示名（错误提示用）。
fn kernel_name(id: &str) -> &'static str {
    match id {
        "wolfram" => "Wolfram",
        "python" => "Python/SymPy",
        "octave" => "Octave",
        "fricas" => "FriCAS",
        "sagemath" => "SageMath",
        _ => "未知",
    }
}

/// 通用路径解析：配置路径（含 ~/ 展开）存在则用之；否则按候选安装位置探测；再否则 PATH 搜索。
/// 全部落空返回空串（调用方据此报「未找到」）。
fn resolve_cli(path: &str, candidates: &[&str], bin: &str) -> String {
    let expanded = expand_home(path);
    if Path::new(&expanded).exists() {
        return expanded;
    }
    for c in candidates {
        if Path::new(c).exists() {
            return c.to_string();
        }
    }
    find_on_path(bin).unwrap_or_default()
}

fn resolve_python_cli(path: &str) -> String {
    resolve_cli(path, &["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"], "python3")
}

fn resolve_octave_cli(path: &str) -> String {
    resolve_cli(path, &["/opt/homebrew/bin/octave", "/usr/local/bin/octave", "/usr/bin/octave"], "octave")
}

fn resolve_fricas_cli(path: &str) -> String {
    resolve_cli(path, &["/opt/homebrew/bin/fricas", "/usr/local/bin/fricas"], "fricas")
}

/// SageMath：macOS 的 SageMath-x.x.app 主程序是弹终端的 GUI 启动器，真正 CLI 在包内。
/// 配置指向 .app 或包内 GUI 可执行文件时自动解析到包内 sage；否则探测常见位置与 PATH。
fn resolve_sage_cli(path: &str) -> String {
    let expanded = expand_home(path);
    let p = Path::new(&expanded);
    let bundle: Option<std::path::PathBuf> = if expanded.ends_with(".app") && p.is_dir() {
        Some(p.to_path_buf())
    } else if expanded.ends_with("/Contents/MacOS/SageMath") {
        p.parent().and_then(|m| m.parent()).and_then(|c| c.parent()).map(|a| a.to_path_buf())
    } else {
        None
    };
    if let Some(app) = bundle {
        let fixed = [
            app.join("sage"),
            app.join("Contents/Frameworks/Sage.framework/Versions/Current/sage"),
        ];
        for c in fixed {
            if c.exists() {
                return c.to_string_lossy().to_string();
            }
        }
        let versions = app.join("Contents/Frameworks/Sage.framework/Versions");
        if let Ok(rd) = std::fs::read_dir(&versions) {
            let mut dirs: Vec<std::path::PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|d| d.is_dir() && d.file_name().map(|n| n != "Current").unwrap_or(false))
                .collect();
            dirs.sort();
            for d in dirs.iter().rev() {
                let c = d.join("sage");
                if c.exists() {
                    return c.to_string_lossy().to_string();
                }
            }
        }
        return expanded;
    }
    if p.exists() {
        return expanded;
    }
    for c in ["/usr/local/bin/sage", "/opt/homebrew/bin/sage", "/usr/bin/sage"] {
        if Path::new(c).exists() {
            return c.to_string();
        }
    }
    if let Ok(rd) = std::fs::read_dir("/Applications") {
        let mut apps: Vec<String> = rd
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("SageMath") && n.ends_with(".app"))
            .collect();
        apps.sort();
        for name in apps.iter().rev() {
            let app_path = format!("/Applications/{name}");
            let resolved = resolve_sage_cli(&app_path);
            if !resolved.is_empty() && resolved != app_path {
                return resolved;
            }
        }
    }
    find_on_path("sage").unwrap_or_default()
}

fn resolve_kernel(id: &str, path: &str) -> String {
    match id {
        "wolfram" => resolve_wolfram_cli(path),
        "python" => resolve_python_cli(path),
        "octave" => resolve_octave_cli(path),
        "fricas" => resolve_fricas_cli(path),
        "sagemath" => resolve_sage_cli(path),
        _ => String::new(),
    }
}

/// 通用进程输出 → KernelOutput：成功取 stdout（trim），失败附退出码与 stderr。
fn plain_output(out: &Output) -> KernelOutput {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        KernelOutput::text(stdout)
    } else {
        let mut msg = stdout;
        if !stderr.is_empty() {
            if !msg.is_empty() {
                msg.push('\n');
            }
            msg.push_str(&stderr);
        }
        if msg.is_empty() {
            msg = format!("退出码 {:?}", out.status.code());
        }
        KernelOutput::error(msg)
    }
}

/// Python/SymPy：预导入 math，sympy 可选（装了则 `from sympy import *`，未装也能跑普通 Python）；
/// 末行是裸表达式（非 print/import/赋值）时包 print 让结果可见。
fn wrap_python(code: &str) -> String {
    let mut lines: Vec<String> = code.lines().map(|s| s.to_string()).collect();
    if let Some(last) = lines.last_mut() {
        let t = last.trim();
        if !t.is_empty() && !t.starts_with("print") && !t.starts_with("import") && !t.starts_with("from") && !t.contains('=') {
            *last = format!("print({})", t);
        }
    }
    format!("import math\ntry:\n    from sympy import *\nexcept ImportError:\n    pass\n{}", lines.join("\n"))
}

/// SageMath 脚本模式不回显裸表达式：最后一个非注释行是裸表达式时包 print。
fn wrap_sage(code: &str) -> String {
    let mut lines: Vec<String> = code.lines().map(|s| s.to_string()).collect();
    if let Some(idx) = lines.iter().rposition(|l| {
        let t = l.trim();
        !t.is_empty() && !t.starts_with('#')
    }) {
        let t = lines[idx].trim();
        let bare = !t.starts_with("print")
            && !t.starts_with("import")
            && !t.starts_with("from")
            && !t.starts_with("def")
            && !t.starts_with("class")
            && !t.starts_with("if")
            && !t.starts_with("for")
            && !t.starts_with("while")
            && !t.starts_with("return")
            && !t.ends_with(':')
            && !t.contains('=');
        if bare {
            lines[idx] = format!("print({})", t);
        }
    }
    lines.join("\n")
}

/// P3：带图形/动画捕获的 Sage 包装——最后一个裸表达式若是 Graphics/Graphics3d 就 save 成
/// plot-1.png，Animation 就 save 成 anim-1.gif（写入 cwd）；否则保持 print 回显。
fn wrap_sage_capture(code: &str) -> String {
    let mut lines: Vec<String> = code.lines().map(|s| s.to_string()).collect();
    if let Some(idx) = lines.iter().rposition(|l| {
        let t = l.trim();
        !t.is_empty() && !t.starts_with('#')
    }) {
        let t = lines[idx].trim().to_string();
        let bare = !t.starts_with("print")
            && !t.starts_with("import")
            && !t.starts_with("from")
            && !t.starts_with("def")
            && !t.starts_with("class")
            && !t.starts_with("if")
            && !t.starts_with("for")
            && !t.starts_with("while")
            && !t.starts_with("return")
            && !t.ends_with(':')
            && !t.contains('=');
        if bare {
            lines[idx] = format!(
                "_rf = ({t})\ntry:\n    _c = type(_rf).__name__\n    if _c == 'Animation' and hasattr(_rf, 'save'):\n        _rf.save('anim-1.gif')\n    elif _c in ('Graphics', 'Graphics3d') and hasattr(_rf, 'save'):\n        _rf.save('plot-1.png')\n    else:\n        print(_rf)\nexcept Exception:\n    try:\n        print(_rf)\n    except Exception:\n        pass",
                t = t
            );
        }
    }
    lines.join("\n")
}

fn exec_python(code: &str, resolved: &str, cwd: Option<&Path>, exec_key: Option<&str>, capture: bool) -> KernelOutput {
    let wrapped = if capture { wrap_python_capture(code) } else { wrap_python(code) };
    match run_process_at(resolved, &["-I", "-c", wrapped.as_str()], None, Duration::from_secs(60), cwd, exec_key) {
        Ok(out) => plain_output(&out),
        Err(e) => KernelOutput::error(e),
    }
}

/// P3：Python/SymPy 图形捕获——强制 matplotlib 无头 Agg 后端（须在 pyplot 导入前），
/// 执行后若有图窗则 savefig 成 plot-N.png（写入 cwd = cas/<id>/）；无 matplotlib/无图静默。
fn wrap_python_capture(code: &str) -> String {
    let mut out = String::new();
    out.push_str("try:\n    import matplotlib\n    matplotlib.use('Agg')\nexcept Exception:\n    pass\n");
    out.push_str(&wrap_python(code));
    out.push_str(
        "\ntry:\n    import matplotlib.pyplot as _rf_plt\n    for _rf_i, _rf_num in enumerate(_rf_plt.get_fignums()):\n        _rf_plt.figure(_rf_num)\n        _rf_plt.savefig(f'plot-{_rf_i+1}.png', bbox_inches='tight')\nexcept Exception:\n    pass\n",
    );
    out
}

fn exec_octave(code: &str, resolved: &str, cwd: Option<&Path>, exec_key: Option<&str>, capture: bool) -> KernelOutput {
    let src = temp_script("m");
    let mut body = code.to_string();
    if capture {
        // P3：执行后若有图窗则把当前图导出为 png（写入 cwd = cas/<id>/）；无图或导出失败静默。
        body.push_str("\ntry\n  _rfh = gcf();\n  if (ishandle(_rfh) && !isempty(get(_rfh, 'children')))\n    print(_rfh, '-dpng', '-r150', 'plot-1.png');\n  endif\ncatch\nend_try_catch\n");
    }
    if let Err(e) = std::fs::write(&src, body) {
        return KernelOutput::error(format!("写临时文件失败: {e}"));
    }
    let out = run_process_at(resolved, &["--no-gui", "--quiet", src.to_str().unwrap_or("")], None, Duration::from_secs(120), cwd, exec_key);
    let _ = std::fs::remove_file(&src);
    match out {
        Ok(out) => plain_output(&out),
        Err(e) => KernelOutput::error(e),
    }
}

fn exec_sagemath(code: &str, resolved: &str, configured: &str, cwd: Option<&Path>, exec_key: Option<&str>, capture: bool) -> KernelOutput {
    let src = temp_script("sage");
    let body = if capture { wrap_sage_capture(code) } else { wrap_sage(code) };
    if let Err(e) = std::fs::write(&src, body) {
        return KernelOutput::error(format!("写临时文件失败: {e}"));
    }
    let out = run_process_at(resolved, &[src.to_str().unwrap_or("")], None, Duration::from_secs(180), cwd, exec_key);
    let _ = std::fs::remove_file(&src);
    match out {
        Ok(out) => {
            let mut ko = plain_output(&out);
            let app_switched = configured.ends_with(".app") || configured.ends_with("/Contents/MacOS/SageMath");
            if app_switched && resolved != configured && ko.kind == "text" {
                ko.text.push_str(&format!("\n（已自动改用 .app 包内的命令行 sage：{resolved}）"));
            }
            ko
        }
        Err(e) => KernelOutput::error(e),
    }
}

fn exec_fricas(code: &str, resolved: &str, cwd: Option<&Path>, exec_key: Option<&str>) -> KernelOutput {
    let script = format!("{code}\n");
    match run_process_at(resolved, &["-nosman"], Some(&script), Duration::from_secs(60), cwd, exec_key) {
        Ok(out) => {
            let cleaned = clean_fricas(&String::from_utf8_lossy(&out.stdout));
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if out.status.success() {
                KernelOutput::text(cleaned)
            } else {
                let mut msg = cleaned;
                if !stderr.is_empty() {
                    if !msg.is_empty() {
                        msg.push('\n');
                    }
                    msg.push_str(&stderr);
                }
                if msg.is_empty() {
                    msg = format!("FriCAS 退出码 {:?}", out.status.code());
                }
                KernelOutput::error(msg)
            }
        }
        Err(e) => KernelOutput::error(e),
    }
}

/// 滤掉 FriCAS 批处理输出的启动横幅、提示符行、空行和收尾噪声，只保留结果（移植自 TinyTalk）。
fn clean_fricas(text: &str) -> String {
    const NOISE: &[&str] = &[
        "Checking for foreign routines",
        "FRICAS=",
        "spad-lib=",
        "foreign routines found",
        "openServer",
        "FriCAS Computer Algebra System",
        "Version:",
        "Timestamp:",
        "Issue )",
        "Closing interpreter",
        "checking source file",
    ];
    let filtered: Vec<&str> = text
        .lines()
        .filter(|l| {
            let t = l.trim();
            if t.is_empty() || t.chars().all(|c| c == '-') {
                return false;
            }
            if NOISE.iter().any(|p| t.starts_with(p)) {
                return false;
            }
            if t.contains("Cellar/fricas") || t.contains("/lib/fricas/") || t.starts_with("apple-") {
                return false;
            }
            // 提示符行 "(1) -> ..."（结果行 "(1) = ..." 不受影响）
            if t.starts_with('(') {
                let digits: String = t[1..].chars().take_while(|c| c.is_ascii_digit()).collect();
                if !digits.is_empty() {
                    let rest = t[1 + digits.len()..].trim_start();
                    if rest.starts_with(')') && rest[1..].trim_start().starts_with("->") {
                        return false;
                    }
                }
            }
            true
        })
        .collect();
    filtered.join("\n")
}

/// 多内核统一执行入口：lang → id → 解析路径 → 各内核适配。同步，调用方在 spawn_blocking 内运行。
fn exec_kernel(lang: &str, code: &str, path: &str, cwd: Option<&str>, exec_key: Option<&str>, capture: bool) -> KernelOutput {
    let id = match kernel_id_for_lang(lang) {
        Some(id) => id,
        None => return KernelOutput::error(format!("暂不支持的内核语言：{lang}")),
    };
    let resolved = resolve_kernel(id, path);
    if resolved.is_empty() || !Path::new(&resolved).exists() {
        return KernelOutput::error(format!("{} 内核未找到（设置 → 内核 配置路径，或安装后重试）", kernel_name(id)));
    }
    let cwd_path = cwd.map(std::path::PathBuf::from).filter(|p| p.is_dir());
    let cwd_ref = cwd_path.as_deref();
    match id {
        "wolfram" => exec_wolfram(lang, code, path, cwd, exec_key, capture),
        "python" => exec_python(code, &resolved, cwd_ref, exec_key, capture),
        "octave" => exec_octave(code, &resolved, cwd_ref, exec_key, capture),
        "fricas" => exec_fricas(code, &resolved, cwd_ref, exec_key),
        "sagemath" => exec_sagemath(code, &resolved, &expand_home(path), cwd_ref, exec_key, capture),
        _ => KernelOutput::error(format!("暂不支持的内核：{id}")),
    }
}

#[tauri::command]
pub async fn kernel_exec(
    root: String,
    rel: String,
    lang: String,
    code: String,
    path: String,
    exec_key: String,
    artifact_dir: String,
) -> KernelOutput {
    // 接入统一任务注册表：同 key 重入拒绝、失败 60s 冷却、快照可回溯
    let token = match jobs::begin(&root, "kernel", &rel, &exec_key) {
        Ok(t) => t,
        Err(e) => return KernelOutput::error(e),
    };
    jobs::update(&token, "executing", 0, 0, "正在执行代码…");
    let worker_token = token.clone();
    let watch_token = token.clone();
    let watch_key = exec_key.clone();
    let root_for_cwd = root.clone();
    let artifact_rel = artifact_dir.trim().to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        // 取消监听：内核执行是单次阻塞等待，无法在其中调 check；任务被 cancel 时
        // 由本线程杀掉子进程，让 run_process_at 返回，worker 再在阶段边界 check 抛错丢弃结果。
        let done = Arc::new(AtomicBool::new(false));
        let watch_done = done.clone();
        thread::spawn(move || {
            while !watch_done.load(Ordering::Relaxed) {
                if jobs::is_cancelled(&watch_token) {
                    kill_exec(&watch_key);
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
        });
        // v0.13.30：CAS 产物落盘——bundle 内 cas/<id>/ 作 cwd，内核相对写文件落入其中；
        // 文本输出写 output.txt(+status.txt) 供跨重启恢复。artifact_dir 为空则回退 root（旧行为）。
        let artifact_abs = if artifact_rel.is_empty() {
            None
        } else {
            crate::proj_abs(&root_for_cwd, &artifact_rel).ok()
        };
        let cwd = match &artifact_abs {
            Some(p) => {
                // 每次运行清空产物目录，避免上一次的图形/输出残留被当作本次结果。
                let _ = std::fs::remove_dir_all(p);
                let _ = std::fs::create_dir_all(p);
                p.to_string_lossy().to_string()
            }
            None => root_for_cwd.clone(),
        };
        let capture = artifact_abs.is_some();
        let result = (|| -> Result<KernelOutput, String> {
            jobs::start(&worker_token)?;
            let mut out = exec_kernel(&lang, &code, &path, Some(&cwd), Some(&exec_key), capture);
            if let Some(dir) = &artifact_abs {
                // 扫描本次落入 cas/<id>/ 的媒体产物（图形/动画），回传项目相对路径并落盘供跨重启恢复。
                let mut names: Vec<String> = std::fs::read_dir(dir)
                    .map(|rd| {
                        rd.flatten()
                            .filter_map(|e| e.file_name().into_string().ok())
                            .filter(|n| is_media_artifact(n) || is_code_artifact(n))
                            .collect()
                    })
                    .unwrap_or_default();
                names.sort();
                let prefix = artifact_rel.trim_end_matches('/');
                out.artifacts = names.into_iter().map(|n| format!("{prefix}/{n}")).collect();
                let _ = std::fs::write(dir.join("output.txt"), &out.text);
                let _ = std::fs::write(dir.join("status.txt"), &out.kind);
                let _ = std::fs::write(dir.join("artifacts.txt"), out.artifacts.join("\n"));
            }
            jobs::check(&worker_token)?;
            Ok(out)
        })();
        done.store(true, Ordering::Relaxed);
        match result {
            Ok(out) => {
                if out.kind == "error" {
                    jobs::fail(&worker_token, &out.text);
                } else {
                    jobs::complete(&worker_token);
                }
                out
            }
            Err(e) => {
                // start/check 抛错（多为取消）：cancel 已置 cancelled，fail 自动 no-op
                jobs::fail(&worker_token, &e);
                KernelOutput::error(e)
            }
        }
    })
    .await;
    match res {
        Ok(out) => out,
        Err(e) => KernelOutput::error(format!("执行任务异常：{e}")),
    }
}

#[tauri::command]
pub fn kernel_kill(exec_key: String) -> bool {
    kill_exec(&exec_key)
}

#[tauri::command]
pub fn kernel_detect(id: String, path: String) -> KernelDetect {
    let resolved = resolve_kernel(&id, &path);
    KernelDetect { exists: Path::new(&resolved).exists(), resolved, path }
}

/// 单个 CAS 代码块的临时 AI 对话：把代码 + 最近一次运行输出作为上下文，就用户提问作答。
/// 复用 engine::openai_chat（Rust 侧发请求，避开 WebView CORS/混合内容限制）；非流式。
/// history 为旧→新的 {role, content} 列表，仅取最近 8 条控制上下文长度。
#[tauri::command]
pub async fn cas_block_chat(
    base_url: String,
    api_key: String,
    model: String,
    lang: String,
    code: String,
    output: String,
    history: Vec<serde_json::Value>,
    question: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut messages: Vec<serde_json::Value> = Vec::new();
        messages.push(serde_json::json!({
            "role": "system",
            "content": "你是 ResearchFusion 的 CAS 代码助手。用户会就一个可运行的计算代码块（Wolfram / Python SymPy / GNU Octave / FriCAS / SageMath）提问。请结合给出的代码与运行输出，用简洁中文解释数学含义、推导结果、排查错误或给出改进建议。回答可用 Markdown 与 LaTeX（$...$ / $$...$$）。不要编造未给出的运行输出。"
        }));
        let out_desc = if output.trim().is_empty() { "（尚未运行或无输出）".to_string() } else { output };
        messages.push(serde_json::json!({
            "role": "user",
            "content": format!("当前代码块（语言：{lang}）：\n```{lang}\n{code}\n```\n最近一次运行输出：\n{out_desc}")
        }));
        messages.push(serde_json::json!({
            "role": "assistant",
            "content": "好的，我已了解这段代码及其输出，请提问。"
        }));
        let start = history.len().saturating_sub(8);
        for h in &history[start..] {
            messages.push(h.clone());
        }
        messages.push(serde_json::json!({ "role": "user", "content": question }));
        let (content, _finish) = crate::engine::openai_chat(
            &base_url,
            &api_key,
            &model,
            serde_json::Value::Array(messages),
            2048,
        )?;
        Ok(content)
    })
    .await
    .map_err(|e| format!("AI 对话任务异常：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn echo_subprocess_collects_stdout() {
        let out = run_process_at("echo", &["hello cas"], None, Duration::from_secs(5), None, Some("test-echo"))
            .expect("echo 应成功");
        assert!(out.status.success());
        assert_eq!(output_text(&out), "hello cas");
        assert!(!kill_exec("test-echo"));
    }

    #[test]
    fn stdin_is_fed_to_process() {
        let out = run_process_at("cat", &[], Some("line1\nline2"), Duration::from_secs(5), None, None)
            .expect("cat 应成功");
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "line1\nline2");
    }

    #[test]
    fn timeout_kills_and_reports() {
        let err = run_process_at("sleep", &["5"], None, Duration::from_millis(300), None, Some("test-sleep"))
            .expect_err("应超时");
        assert!(err.contains("超时"));
        assert!(!kill_exec("test-sleep"));
    }

    #[test]
    fn wolfram_split_statements() {
        assert_eq!(split_wolfram_statements("1+1\n2+2;\n(* 注释 *)\n3+3"), vec!["1+1", "2+2;", "3+3"]);
        assert_eq!(split_wolfram_statements("1 +\n2"), vec!["1 +\n2"]);
        assert_eq!(split_wolfram_statements("f[\n1,\n2\n]"), vec!["f[\n1,\n2\n]"]);
    }

    #[test]
    fn wolfram_wrap_prints_and_suppresses() {
        let w = wrap_wolfram_code("1+1\n2+2;");
        assert!(w.contains("ttR1 = ( 1+1 );"));
        assert!(w.contains("If[ttR1 =!= Null, Print[ttR1]];"));
        assert!(w.contains("ttR2 = ( 2+2; );"));
        assert!(!w.contains("Print[ttR2]"));
        assert!(w.ends_with("Null;\n"));
        assert_eq!(wrap_wolfram_code("(* 仅注释 *)"), "Null;\n");
        // P3 捕获包装：Graphics 导出 png、Animation 导出 gif，抑制语句仍不导出
        let cap = wrap_wolfram_code_capture("Plot[x, {x, 0, 1}]\n1+1;\nAnimate[Plot[x,{x,0,1}],{t,0,1}]");
        assert!(cap.contains("Export[\"plot-1.png\""));
        assert!(cap.contains("_Graphics | _Graphics3D | _Image"));
        assert!(cap.contains("Export[\"anim-3.gif\""));
        assert!(!cap.contains("If[ttR2"), "行尾 ; 抑制的语句不应打印/导出");
    }

    #[test]
    fn wolfram_clean_strips_banner_and_null() {
        let raw = "Wolfram 15.0.0 Kernel for macOS\nCopyright 1988-2024 Wolfram Research, Inc.\n2\nNull";
        assert_eq!(clean_wolfram(raw), "2");
        assert_eq!(clean_wolfram("Null\nNull"), "");
        assert_eq!(clean_wolfram("In[1]:= 2\n3"), "3");
    }

    #[test]
    fn wolfram_suppressed_detection() {
        assert!(wolfram_stmt_suppressed("x = 1;"));
        assert!(!wolfram_stmt_suppressed("1+1"));
        assert!(!wolfram_stmt_suppressed("Print[\";\"]"));
    }

    #[test]
    fn home_expansion_when_home_set() {
        if dirs_home().is_some() {
            assert!(!expand_home("~/bin/wolframscript").starts_with("~/"));
        }
        assert_eq!(expand_home("/usr/local/bin/wolframscript"), "/usr/local/bin/wolframscript");
    }

    /// 真实内核集成测试（需本机 wolframscript）：默认 ignore，cargo test -- --ignored 运行
    #[test]
    #[ignore]
    fn wolfram_real_exec() {
        let out = exec_wolfram("wolfram", "1+1", "", None, Some("test-wl-real"), false);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert_eq!(out.text.trim(), "2");
        let multi = exec_wolfram("wolfram", "2+2\n3+3;\n4+4", "", None, None, false);
        assert_eq!(multi.kind, "text");
        assert_eq!(multi.text.lines().collect::<Vec<_>>(), vec!["4", "8"]);
        let def = exec_wolfram("wolfram", "x = 5;", "", None, None, false);
        assert_eq!(def.kind, "text");
        assert_eq!(def.text, "");
    }

    /// A3 取消链路：cancel 置标志 → 监听线程杀子进程 → run_process_at 提前返回（非正常退出）
    #[test]
    fn kernel_cancel_kills_subprocess() {
        let root = std::env::temp_dir().join(format!("rf-kernel-cancel-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root_str = root.to_string_lossy().to_string();
        jobs::reset_for_tests(&root_str);

        let token = jobs::begin(&root_str, "kernel", "a.md", "cancel-key").unwrap();
        jobs::start(&token).unwrap();

        let done = Arc::new(AtomicBool::new(false));
        let watch_done = done.clone();
        let watch_token = token.clone();
        let watch_key = "cancel-key".to_string();
        thread::spawn(move || {
            while !watch_done.load(Ordering::Relaxed) {
                if jobs::is_cancelled(&watch_token) {
                    kill_exec(&watch_key);
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
        });

        let proc_key = "cancel-key".to_string();
        let started = Instant::now();
        let handle = thread::spawn(move || {
            run_process_at("sleep", &["5"], None, Duration::from_secs(10), None, Some(&proc_key))
        });
        thread::sleep(Duration::from_millis(300));
        assert!(jobs::cancel(&token.id));
        let out = handle.join().unwrap().expect("被杀进程应返回退出态");
        done.store(true, Ordering::Relaxed);

        assert!(!out.status.success(), "子进程应被 kill 而非自然结束");
        assert!(started.elapsed() < Duration::from_secs(3), "取消后应迅速返回，而非等满 5s");
        assert!(jobs::check(&token).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn lang_routes_to_kernel() {
        assert_eq!(kernel_id_for_lang("wolfram"), Some("wolfram"));
        assert_eq!(kernel_id_for_lang("Mathematica"), Some("wolfram"));
        assert_eq!(kernel_id_for_lang("python"), Some("python"));
        assert_eq!(kernel_id_for_lang("sympy"), Some("python"));
        assert_eq!(kernel_id_for_lang("octave"), Some("octave"));
        assert_eq!(kernel_id_for_lang("matlab"), Some("octave"));
        assert_eq!(kernel_id_for_lang("fricas"), Some("fricas"));
        assert_eq!(kernel_id_for_lang("sage"), Some("sagemath"));
        assert_eq!(kernel_id_for_lang("sagemath"), Some("sagemath"));
        assert_eq!(kernel_id_for_lang("javascript"), None);
    }

    #[test]
    fn python_wrap_imports_and_autoprints() {
        let w = wrap_python("x = 2\nx**10");
        assert!(w.starts_with("import math\n"));
        assert!(w.contains("from sympy import *"));
        assert!(w.contains("print(x**10)"));
        assert!(!wrap_python("x = 2").contains("print("));
        assert_eq!(wrap_python("print(1)").matches("print(").count(), 1);
    }

    #[test]
    fn sage_wrap_autoprints_last_bare() {
        assert!(wrap_sage("x = 2\nfactor(x^2 - 1)").contains("print(factor(x^2 - 1))"));
        assert!(!wrap_sage("x = 2").contains("print("));
        assert!(!wrap_sage("# comment\n").contains("print("));
    }

    #[test]
    fn fricas_clean_strips_banner_and_prompt() {
        let raw = "FriCAS Computer Algebra System\nVersion: 1.3\n(1) -> 2+2\n(1) = 4\nClosing interpreter";
        assert_eq!(clean_fricas(raw), "(1) = 4");
        assert_eq!(clean_fricas(""), "");
    }

    #[test]
    fn find_on_path_locates_sh() {
        assert!(find_on_path("sh").is_some());
        assert!(find_on_path("rf_definitely_missing_bin_xyz").is_none());
    }

    /// 真实 Python 集成测试（需本机 python3；sympy 可选）：默认 ignore
    #[test]
    #[ignore]
    fn python_real_exec() {
        let out = exec_kernel("python", "2+2", "", None, Some("test-py-real"), false);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert_eq!(out.text.trim(), "4");
    }

    /// 真实 SymPy 集成测试（需本机 python3 + sympy）：默认 ignore
    #[test]
    #[ignore]
    fn sympy_real_exec() {
        let sym = exec_kernel("sympy", "factor(x**2 - 1)", "", None, Some("test-sympy-real"), false);
        assert_eq!(sym.kind, "text", "错误：{}", sym.text);
        assert!(sym.text.contains("(x - 1)*(x + 1)"), "实际：{}", sym.text);
    }

    /// 真实 Octave 集成测试（需本机 octave）：默认 ignore
    #[test]
    #[ignore]
    fn octave_real_exec() {
        let out = exec_kernel("octave", "disp(2+2)", "", None, Some("test-oct-real"), false);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(out.text.contains('4'), "实际：{}", out.text);
    }

    /// 真实 FriCAS 集成测试（需本机 fricas）：默认 ignore
    #[test]
    #[ignore]
    fn fricas_real_exec() {
        let out = exec_kernel("fricas", "2+2", "", None, Some("test-fri-real"), false);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(out.text.contains('4'), "实际：{}", out.text);
    }

    /// 真实 SageMath 集成测试（需本机 sage）：默认 ignore
    #[test]
    #[ignore]
    fn sagemath_real_exec() {
        let out = exec_kernel("sage", "factor(x^2 - 1)", "", None, Some("test-sage-real"), false);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(out.text.contains("(x + 1)") && out.text.contains("(x - 1)"), "实际：{}", out.text);
    }

    #[test]
    fn wrap_capture_variants() {
        // Python 图形捕获：前置 Agg 后端 + 末尾 savefig，且保留末行裸表达式回显
        let py = wrap_python_capture("x = 1");
        assert!(py.contains("matplotlib.use('Agg')"));
        assert!(py.contains("savefig("));
        let py2 = wrap_python_capture("2+2");
        assert!(py2.contains("print(2+2)"));
        // Sage 捕获：末个裸表达式包 try 保存/回退 print
        let sg = wrap_sage_capture("plot(sin(x))");
        assert!(sg.contains("_rf = (plot(sin(x)))"));
        assert!(sg.contains("_rf.save('plot-1.png')"));
        assert!(sg.contains("print(_rf)"));
        // 产物分类
        assert!(is_media_artifact("plot-1.png") && is_media_artifact("anim-1.gif") && is_media_artifact("clip.mp4"));
        assert!(!is_media_artifact("code.wl"));
        assert!(is_code_artifact("code.wl") && is_code_artifact("gen.py") && is_code_artifact("x.m"));
        assert!(!is_code_artifact("output.txt"));
    }

    fn plot_tmp(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("rf-plot-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// P3 真实图形捕获（需本机 python3 + matplotlib）：plot → plot-1.png
    #[test]
    #[ignore]
    fn python_plot_captures_png() {
        let dir = plot_tmp("py");
        let d = dir.to_string_lossy().to_string();
        let out = exec_kernel(
            "python",
            "import matplotlib.pyplot as plt\nplt.plot([0, 1], [0, 1])",
            "",
            Some(&d),
            Some("test-py-plot"),
            true,
        );
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(dir.join("plot-1.png").is_file(), "应导出 plot-1.png，实际输出：{}", out.text);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// P3 真实图形捕获（需本机 wolframscript）：Plot → plot-1.png
    #[test]
    #[ignore]
    fn wolfram_plot_captures_png() {
        let dir = plot_tmp("wl");
        let d = dir.to_string_lossy().to_string();
        let out = exec_kernel("wolfram", "Plot[Sin[x], {x, 0, 2 Pi}]", "", Some(&d), Some("test-wl-plot"), true);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(dir.join("plot-1.png").is_file(), "应导出 plot-1.png，实际输出：{}", out.text);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// P3 真实图形捕获（需本机 octave）：plot → plot-1.png
    #[test]
    #[ignore]
    fn octave_plot_captures_png() {
        let dir = plot_tmp("oct");
        let d = dir.to_string_lossy().to_string();
        let out = exec_kernel("octave", "x = 0:0.1:6.28;\nplot(x, sin(x));", "", Some(&d), Some("test-oct-plot"), true);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(dir.join("plot-1.png").is_file(), "应导出 plot-1.png，实际输出：{}", out.text);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// P3 真实图形捕获（需本机 sage）：plot → plot-1.png
    #[test]
    #[ignore]
    fn sage_plot_captures_png() {
        let dir = plot_tmp("sage");
        let d = dir.to_string_lossy().to_string();
        let out = exec_kernel("sage", "plot(sin(x), (x, 0, 2*pi))", "", Some(&d), Some("test-sage-plot"), true);
        assert_eq!(out.kind, "text", "错误：{}", out.text);
        assert!(dir.join("plot-1.png").is_file(), "应导出 plot-1.png，实际输出：{}", out.text);
        let _ = std::fs::remove_dir_all(&dir);
    }
}