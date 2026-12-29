//! v0.13.36 P2: macOS 原生语音输入桥。
//!
//! 语音识别由随应用构建的 Swift helper（Speech.framework + AVAudioEngine）完成；
//! 这里只负责一次性子进程的生命周期与事件读取。每次按住输入框创建新进程，
//! 松开后发送 `stop` 并继续通过 `speech_poll` 接收最终识别文本。
//! 不使用 WKWebView 的 Web Speech API（macOS 上它并不可用）。

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::{Mutex, OnceLock};
use std::thread;

struct SpeechProcess {
    child: Child,
    stdin: ChildStdin,
    events: Receiver<Value>,
}

impl Drop for SpeechProcess {
    fn drop(&mut self) {
        let _ = writeln!(self.stdin, "cancel");
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn slot() -> &'static Mutex<Option<SpeechProcess>> {
    static SLOT: OnceLock<Mutex<Option<SpeechProcess>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "macos")]
const HELPER_BYTES: &[u8] = include_bytes!(env!("RF_SPEECH_HELPER_BIN"));

#[cfg(target_os = "macos")]
fn helper_path() -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    // 每次修改 Swift helper 后都会被编译成不同的二进制；把它写入带内容指纹的缓存路径，
    // 避免开发时误复用「同版本号」下旧的 helper。
    let digest = Sha256::digest(HELPER_BYTES);
    let fingerprint = digest[..8]
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    let dir = std::env::temp_dir().join("researchfusion-speech");
    fs::create_dir_all(&dir).map_err(|e| format!("创建语音缓存目录失败：{e}"))?;
    let path = dir.join(format!("helper-{fingerprint}"));
    if !path.is_file() {
        let tmp = dir.join(format!(".helper-{}-{}.tmp", fingerprint, std::process::id()));
        fs::write(&tmp, HELPER_BYTES).map_err(|e| format!("写入语音 helper 失败：{e}"))?;
        let mut perms = fs::metadata(&tmp)
            .map_err(|e| format!("读取语音 helper 权限失败：{e}"))?
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&tmp, perms).map_err(|e| format!("设置语音 helper 权限失败：{e}"))?;
        fs::rename(&tmp, &path).map_err(|e| format!("启用语音 helper 失败：{e}"))?;
    }
    Ok(path)
}

#[tauri::command]
pub fn speech_start() -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        return Err("语音输入目前仅支持 macOS 原生语音识别".into());
    }

    #[cfg(target_os = "macos")]
    {
        let mut guard = slot().lock().map_err(|_| "语音状态锁失败".to_string())?;
        if guard.is_some() {
            return Err("语音输入已经开始".into());
        }
        let path = helper_path()?;
        let mut child = Command::new(&path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("启动语音服务失败：{e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "语音服务缺少 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "语音服务缺少 stdout".to_string())?;
        let (tx, rx) = mpsc::channel::<Value>();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<Value>(&line) {
                    if tx.send(value).is_err() {
                        break;
                    }
                }
            }
        });
        *guard = Some(SpeechProcess {
            child,
            stdin,
            events: rx,
        });
        Ok(())
    }
}

/// 结束本轮录音；Swift helper 会返回 partial 最终值并通过 final 事件落定。
/// 幂等：没有活动会话时调用也不报错。
#[tauri::command]
pub fn speech_stop() -> Result<(), String> {
    let mut guard = slot().lock().map_err(|_| "语音状态锁失败".to_string())?;
    let Some(process) = guard.as_mut() else {
        return Ok(());
    };
    if writeln!(process.stdin, "stop").is_ok() {
        let _ = process.stdin.flush();
    }
    Ok(())
}

/// 立即取消（上滑、Esc、关闭气泡、切项目）。杀掉 helper 并等待回收。
#[tauri::command]
pub fn speech_cancel() -> Result<(), String> {
    let mut guard = slot().lock().map_err(|_| "语音状态锁失败".to_string())?;
    let _ = guard.take();
    Ok(())
}

/// 前端在录音中高频轮询事件；一次返回自上次轮询以来的所有事件。
#[tauri::command]
pub fn speech_poll() -> Result<Vec<Value>, String> {
    let mut guard = slot().lock().map_err(|_| "语音状态锁失败".to_string())?;
    let mut out: Vec<Value> = Vec::new();
    let mut terminal = false;
    let mut disconnected = false;
    if let Some(process) = guard.as_ref() {
        loop {
            match process.events.try_recv() {
                Ok(event) => {
                    match event.get("event").and_then(Value::as_str) {
                        Some("final") | Some("error") | Some("canceled") => terminal = true,
                        _ => {}
                    }
                    out.push(event);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }
    }
    if terminal || disconnected {
        // 无论正常 final 还是异常退出，进程都已无需保留；Drop 会确保回收。
        let _ = guard.take();
    }
    if !terminal && disconnected {
        out.push(json!({ "event": "error", "message": "语音服务意外退出，请重试" }));
    }
    Ok(out)
}
