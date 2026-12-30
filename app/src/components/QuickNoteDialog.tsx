import { useEffect, useRef, useState } from "react";
import {
  createBundle,
  handwritingImport,
  ocrImportedGroup,
  speechCancel,
  speechPoll,
  speechStart,
  speechStop,
  type SpeechEvent,
} from "../lib/bridge";
import { kindForRel } from "../lib/bundleModel";
import { stampImportedMetadata } from "../lib/bundleMeta";
import { convertFinish, convertProgress, convertStart } from "../lib/convertBus";
import { emitOcrDone } from "../lib/proofreadBus";
import type { ProjectMeta } from "../lib/types";

type QuickNoteMode = "text" | "voice" | "scan";
type VoicePhase = "idle" | "starting" | "recording" | "stopping";

interface Props {
  projects: ProjectMeta[];
  initialRoot: string;
  onClose: () => void;
  /** 三端速记统一落 `<项目>/ideas/速记 …/速记 ….md` 的 bundle。 */
  onCreated: (root: string, rel: string) => void;
  onMutate: () => void;
  onInfo: (message: string) => void;
  onError: (message: string) => void;
}

const MODES: { id: QuickNoteMode; label: string; icon: React.ReactNode }[] = [
  {
    id: "text",
    label: "文字",
    icon: (
      <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
        <path d="M4 5.5h12M4 10h9M4 14.5h7" />
      </svg>
    ),
  },
  {
    id: "voice",
    label: "语音",
    icon: (
      <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="7" y="2.8" width="6" height="10" rx="3" />
        <path d="M4.4 9.6a5.6 5.6 0 0 0 11.2 0M10 15.2v2M7.5 17.2h5" />
      </svg>
    ),
  },
  {
    id: "scan",
    label: "扫描",
    icon: (
      <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M3 7V4.5A1.5 1.5 0 0 1 4.5 3H7M13 3h2.5A1.5 1.5 0 0 1 17 4.5V7M17 13v2.5a1.5 1.5 0 0 1-1.5 1.5H13M7 17H4.5A1.5 1.5 0 0 1 3 15.5V13M5.5 10h9" />
      </svg>
    ),
  },
];

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function noteStamp(d: Date): string {
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
}

function appendSpeech(previous: string, next: string): string {
  const clean = next.trim();
  if (!clean) return previous;
  return previous.trim() ? `${previous.trimEnd()} ${clean}` : clean;
}

export default function QuickNoteDialog({ projects, initialRoot, onClose, onCreated, onMutate, onInfo, onError }: Props) {
  const [root, setRoot] = useState(initialRoot);
  const [mode, setMode] = useState<QuickNoteMode>("text");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
  const [voicePartial, setVoicePartial] = useState("");
  const voicePhaseRef = useRef<VoicePhase>("idle");
  const voiceEpochRef = useRef(0);
  const textRef = useRef<HTMLTextAreaElement | null>(null);

  const applyVoicePhase = (phase: VoicePhase) => {
    voicePhaseRef.current = phase;
    setVoicePhase(phase);
  };

  const cancelVoice = () => {
    voiceEpochRef.current += 1;
    applyVoicePhase("idle");
    setVoicePartial("");
    void speechCancel().catch(() => {});
  };

  useEffect(() => {
    return () => {
      voiceEpochRef.current += 1;
      void speechCancel().catch(() => {});
    };
  }, []);

  const switchMode = (next: QuickNoteMode) => {
    if (next === mode) return;
    if (voicePhaseRef.current !== "idle") cancelVoice();
    setError(null);
    setMode(next);
  };

  const close = () => {
    if (voicePhaseRef.current !== "idle") cancelVoice();
    onClose();
  };

  const beginVoice = async () => {
    if (voicePhaseRef.current !== "idle" || busy) return;
    setError(null);
    const epoch = ++voiceEpochRef.current;
    applyVoicePhase("starting");
    try {
      await speechStart();
    } catch (e) {
      if (voiceEpochRef.current === epoch) {
        applyVoicePhase("idle");
        setError(`语音输入启动失败：${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    while (voiceEpochRef.current === epoch) {
      let events: SpeechEvent[] = [];
      try {
        events = await speechPoll();
      } catch (e) {
        if (voiceEpochRef.current === epoch) {
          applyVoicePhase("idle");
          setVoicePartial("");
          setError(`语音输入失败：${e instanceof Error ? e.message : String(e)}`);
          void speechCancel().catch(() => {});
        }
        return;
      }
      for (const ev of events) {
        if (voiceEpochRef.current !== epoch) return;
        if (ev.event === "status") {
          if (ev.state === "recording" || ev.state === "stopping" || ev.state === "authorizing") {
            applyVoicePhase(ev.state === "authorizing" ? "starting" : ev.state);
          }
        } else if (ev.event === "partial") {
          setVoicePartial(ev.text);
        } else if (ev.event === "final") {
          setText((previous) => appendSpeech(previous, ev.text));
          if (!ev.text.trim()) setError("未识别到语音内容，请再试一次。");
          applyVoicePhase("idle");
          setVoicePartial("");
          return;
        } else if (ev.event === "error") {
          applyVoicePhase("idle");
          setVoicePartial("");
          setError(`语音输入失败：${ev.message}`);
          void speechCancel().catch(() => {});
          return;
        } else if (ev.event === "canceled") {
          applyVoicePhase("idle");
          setVoicePartial("");
          return;
        }
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
    }
  };

  const stopVoice = () => {
    if (voicePhaseRef.current !== "recording" && voicePhaseRef.current !== "starting") return;
    applyVoicePhase("stopping");
    void speechStop().catch((e) => {
      applyVoicePhase("idle");
      setError(`语音输入失败：${e instanceof Error ? e.message : String(e)}`);
    });
  };

  const save = async () => {
    if (busy || voicePhaseRef.current !== "idle") return;
    const clean = text.trim();
    if (!clean) {
      setError(mode === "voice" ? "请先录音，识别出文字后再保存。" : "请先写下速记内容。");
      return;
    }
    setBusy(true);
    setError(null);
    const now = new Date();
    const stamp = noteStamp(now);
    const prefix = mode === "voice" ? "语音速记" : "速记";
    const name = `${prefix} ${stamp}`;
    const body = mode === "voice"
      ? `> 语音速记 · ${now.toLocaleString("zh-CN", { hour12: false })}\n\n${clean}\n`
      : `${clean}\n`;
    try {
      const rel = await createBundle(root, "ideas", name, body);
      await stampImportedMetadata(root, rel, kindForRel(rel));
      onMutate();
      onCreated(root, rel);
      onClose();
    } catch (e) {
      setError(`保存速记失败：${e instanceof Error ? e.message : String(e)}`);
      setBusy(false);
    }
  };

  const scan = async () => {
    if (busy || voicePhaseRef.current !== "idle") return;
    setBusy(true);
    setError(null);
    let groups: Awaited<ReturnType<typeof handwritingImport>>["groups"];
    try {
      const result = await handwritingImport(root);
      if (result.groups.length === 0) {
        setError(result.skipped.length ? `导入失败：${result.skipped.length} 个文件无法读取拍摄时间。` : "没有可导入的照片。");
        setBusy(false);
        return;
      }
      groups = result.groups;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message !== "未选择文件") setError(`手写照片导入失败：${message}`);
      setBusy(false);
      return;
    }
    // 与停靠坞「导入手写笔记」完全相同：建笔记 bundle 后逐页 OCR，进度走全局转换条。
    onMutate();
    onClose();
    for (const group of groups) {
      onInfo(`已合成笔记 ${group.dir}（${group.pages.length} 页），开始逐页手写识别…`);
      convertStart(group.pdf, `手写识别中…（${group.dir}，整份识别 ${group.pages.length} 页）`);
      try {
        const output = await ocrImportedGroup(root, group, (idx, total) => convertProgress(group.pdf, `手写识别中…（${group.dir} 第 ${idx}/${total} 页）`), (msg) => convertProgress(group.pdf, msg));
        convertFinish(group.pdf, true, output.mdPath, root);
        onInfo(`手写识别完成：${output.mdPath}（${output.pages} 页，${output.textChars} 字）`);
        emitOcrDone({ root, imageRel: group.pdf, noteRel: output.mdPath, engine: output.engine, ocrMd: output.ocrMd, jsonRel: output.paddleJsonRel, scanPages: output.scanPages ?? [] });
        onMutate();
        onCreated(root, output.mdPath);
      } catch (e) {
        convertFinish(group.pdf, false, e instanceof Error ? e.message : String(e), root);
        onError(`${group.dir} 手写识别失败：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

  const voiceActive = voicePhase !== "idle";
  const canSave = !busy && !voiceActive && text.trim().length > 0;
  const voiceStatus = voicePhase === "starting"
    ? "正在请求麦克风与语音识别权限…"
    : voicePhase === "recording"
      ? "正在聆听…再次点击结束"
      : voicePhase === "stopping"
        ? "正在整理听写结果…"
        : "";

  return (
    <div
      className="quick-note-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="quick-note-dialog" role="dialog" aria-modal="true" aria-labelledby="quick-note-title">
        <header className="quick-note-head">
          <select
            className="quick-note-project"
            aria-label="速记所属项目"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            disabled={busy || voiceActive}
          >
            {projects.map((project) => (
              <option key={project.root} value={project.root}>{project.name}</option>
            ))}
          </select>
          <h2 id="quick-note-title">速记</h2>
          <button type="button" className="icon-button quick-note-close" onClick={close} aria-label="关闭速记" title="关闭">
            <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
              <path d="m5 5 10 10M15 5 5 15" />
            </svg>
          </button>
        </header>

        <div className="quick-note-modes" role="tablist" aria-label="速记方式">
          {MODES.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={mode === item.id}
              className={`quick-note-mode${mode === item.id ? " is-active" : ""}`}
              onClick={() => switchMode(item.id)}
              disabled={busy}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>

        <div className="quick-note-body">
          {mode === "text" && (
            <>
              <textarea
                ref={textRef}
                className="quick-note-text"
                autoFocus
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder="记录此刻的想法…"
                aria-label="速记内容"
                disabled={busy}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void save();
                }}
              />
              <p className="quick-note-hint">输入后按 ⌘↵ 保存；文件会存入所选项目。</p>
            </>
          )}

          {mode === "voice" && (
            <>
              <div className="quick-note-voice">
                <button
                  type="button"
                  className={`quick-note-mic${voicePhase === "recording" ? " is-recording" : ""}`}
                  aria-label={voicePhase === "recording" || voicePhase === "starting" ? "停止录音" : "开始录音"}
                  title={voicePhase === "recording" || voicePhase === "starting" ? "停止录音" : "开始录音"}
                  disabled={busy || voicePhase === "stopping"}
                  onClick={() => {
                    if (voicePhase === "recording" || voicePhase === "starting") stopVoice();
                    else void beginVoice();
                  }}
                >
                  <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <rect x="9" y="3" width="6" height="11" rx="3" />
                    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" />
                  </svg>
                </button>
                <div className="quick-note-voice-text" role="status" aria-live="polite">
                  <strong>{voiceStatus || (text.trim() ? "文字可继续修改，或点击麦克风开始说话" : "点击麦克风开始说话")}</strong>
                  <span>{voicePartial || "识别完成后可在这里继续修改文字，再保存为速记。"}</span>
                </div>
              </div>
              <textarea
                className="quick-note-text"
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder="识别出的文字会出现在这里，也可以直接输入…"
                aria-label="语音速记文字"
                disabled={busy || voiceActive}
              />
              <p className="quick-note-hint">语音识别使用 macOS 原生听写；结果保存在所选项目的 ideas/ 中。</p>
            </>
          )}

          {mode === "scan" && (
            <div className="quick-note-scan">
              <div className="quick-note-scan-icon" aria-hidden>
                <svg viewBox="0 0 32 32" width="44" height="44" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 11V7.5A2.5 2.5 0 0 1 7.5 5H11M21 5h3.5A2.5 2.5 0 0 1 27 7.5V11M27 21v3.5a2.5 2.5 0 0 1-2.5 2.5H21M11 27H7.5A2.5 2.5 0 0 1 5 24.5V21M8 16h16M13 11h6M13 21h6" />
                </svg>
              </div>
              <h3>扫描手写笔记</h3>
              <p>选择手写照片或扫描 PDF，先合成笔记 bundle，再逐页 OCR 成 Markdown，存入所选项目的 notes/ 目录。</p>
              <button type="button" className="btn-primary quick-note-scan-btn" onClick={() => void scan()} disabled={busy}>
                {busy ? "正在打开…" : "选择图片或 PDF"}
              </button>
              <p className="quick-note-hint">识别会使用「设置 → 文献转换」中的 OCR 配置，进度显示在主窗口下方。</p>
            </div>
          )}

          {error && <p className="quick-note-error" role="alert">{error}</p>}
        </div>

        {mode !== "scan" && (
          <footer className="quick-note-footer">
            <button type="button" className="btn-ghost quick-note-cancel" onClick={close} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn-primary quick-note-save" onClick={() => void save()} disabled={!canSave}>
              {busy ? "正在保存…" : mode === "voice" ? "保存语音速记" : "保存速记"}
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
