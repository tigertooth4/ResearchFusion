import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { agentChat, isTauri, loadLlmConfig, type AgentPendingAction } from "../lib/bridge";
import { loadSettings } from "../lib/settings";
import { renderMdHtml, hydrateImages } from "../lib/markdownRender";

/** AI 助理面板（对标 Obsidian Claudian）：
    库内问答/读写/联网归纳 + Python 生成执行；写文件与跑 Python 走人工放行，
    档位三档下拉（严格/宽松/YOLO，v0.10.79）；思考过程默认折叠（v0.10.79）。 */

const WIDTH_KEY = "researchhub.chatWidth";
const MODE_KEY = "researchhub.chatApprovalMode";
const DEFAULT_WIDTH = 320;
const MIN_WIDTH = 240;
const MAX_WIDTH = 640;

/** 放行档位（v0.10.79 三档下拉，替代原 YOLO 复选框） */
type ApprovalMode = "strict" | "lenient" | "yolo";
const MODE_OPTIONS: { value: ApprovalMode; label: string; title: string }[] = [
  { value: "strict", label: "严格", title: "写文件、跑 Python 都逐项确认后执行" },
  { value: "lenient", label: "宽松", title: "写文件自动放行（git 快照可回滚）；运行 Python 仍需确认" },
  { value: "yolo", label: "YOLO", title: "全部自动执行，不再询问" },
];

function loadMode(): ApprovalMode {
  const v = localStorage.getItem(MODE_KEY);
  return v === "lenient" || v === "yolo" ? v : "strict";
}

interface ChatMsg {
  role: "user" | "assistant" | "sys";
  text: string;
}

interface Decision {
  approvals: { id: number; approve: boolean; note?: string }[];
}

function loadWidth(): number {
  const n = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(n) && n >= MIN_WIDTH && n <= MAX_WIDTH ? n : DEFAULT_WIDTH;
}

/** Markdown 渲染（KaTeX 公式 + 项目图片注水） */
function MarkdownView({ md, root }: { md: string; root: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMdHtml(md), [md]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = html;
    void hydrateImages(el, root, "");
  }, [html, root]);
  // eslint-disable-next-line react/no-danger
  return <div ref={ref} className="chat-md" />;
}

export default function ChatPanel({ root, projectOpen }: { root: string; projectOpen: boolean }) {
  const [collapsed, setCollapsed] = useState(false);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [width, setWidth] = useState(loadWidth);
  const [mode, setMode] = useState<ApprovalMode>(loadMode);
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [showReasoning, setShowReasoning] = useState(false); // 默认折叠思考过程
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<AgentPendingAction[] | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const panelRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const agentStateRef = useRef<string | null>(null);
  const decideRef = useRef<((d: Decision) => void) | null>(null);

  useEffect(() => {
    localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);

  useEffect(() => {
    localStorage.setItem(MODE_KEY, mode);
  }, [mode]);

  // 助理事件：状态行 + 逐字流（仅在忙时接收，避免串会话）
  useEffect(() => {
    if (!isTauri) return;
    let unStatus: (() => void) | undefined;
    let unToken: (() => void) | undefined;
    let unReasoning: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      if (cancelled) return;
      unStatus = await listen<string>("rh-agent-status", (e) => {
        if (busyRef.current) setStatus(e.payload);
      });
      unToken = await listen<string>("rh-agent-token", (e) => {
        if (busyRef.current) setStream((s) => s + e.payload);
      });
      // 思考过程流：默认折叠，仅累计字符数，点开才看全文
      unReasoning = await listen<string>("rh-agent-reasoning", (e) => {
        if (busyRef.current) setReasoning((s) => s + e.payload);
      });
    })();
    return () => {
      cancelled = true;
      unStatus?.();
      unToken?.();
      unReasoning?.();
    };
  }, []);

  // 新内容自动滚到底
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, stream, status, pending]);

  const append = useCallback((role: ChatMsg["role"], text: string) => {
    setMessages((m) => [...m, { role, text }]);
  }, []);

  const waitDecision = useCallback((actions: AgentPendingAction[]) => {
    setPending(actions);
    setChecked(actions.map((a) => a.id));
    setNote("");
    return new Promise<Decision>((resolve) => {
      decideRef.current = (d) => {
        decideRef.current = null;
        setPending(null);
        resolve(d);
      };
    });
  }, []);

  const runAgent = useCallback(
    async (start: { message?: string; approvals?: Decision["approvals"] }) => {
      if (!isTauri || !root || !projectOpen) return;
      const cfg = loadLlmConfig();
      if (!cfg) {
        append("sys", "请先在 设置（⌘,）→ 通用 里填写 LLM Base URL / API Key / 模型后再使用 AI 助理。");
        return;
      }
      const k = loadSettings().apiKeys;
      busyRef.current = true;
      setBusy(true);
      setStream("");
      setStatus(null);
      setReasoning("");
      setShowReasoning(false); // 每轮提问重新折叠思考过程
      let state = agentStateRef.current ?? undefined;
      let msg = start.message;
      let approvals = start.approvals;
      try {
        // 一轮命令内部最多 15 次工具调用；审批回合最多 6 轮
        for (let guard = 0; guard < 6; guard++) {
          const resp = await agentChat({
            root,
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            model: cfg.model,
            cseKey: k.googleCseKey,
            cseCx: k.googleCseCx,
            state,
            message: msg,
            approvals,
            mode,
          });
          state = resp.state;
          agentStateRef.current = resp.state;
          msg = undefined;
          approvals = undefined;
          setStream("");
          setStatus(null);
          if (resp.kind === "final") {
            append("assistant", resp.answer ?? "（空回答）");
            return;
          }
          if (resp.kind === "approval" && resp.pending && resp.pending.length > 0) {
            const d = await waitDecision(resp.pending);
            approvals = d.approvals;
            continue;
          }
          append("sys", resp.message ?? "助理出错了，请重试。");
          return;
        }
        append("sys", "审批回合过多，已停止。建议把任务拆小后再问。");
      } catch (e) {
        setStream("");
        setStatus(null);
        append("sys", `助理出错：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        busyRef.current = false;
        setBusy(false);
        setStatus(null);
      }
    },
    [root, projectOpen, mode, append, waitDecision],
  );

  const send = () => {
    const text = input.trim();
    if (!text || busy || !projectOpen) return;
    setInput("");
    append("user", text);
    void runAgent({ message: text });
  };

  const decide = (approveAll: boolean | "checked") => {
    if (!pending || !decideRef.current) return;
    const n = note.trim() || undefined;
    if (approveAll === true) {
      // 「全部放行」同时把档位切到 YOLO：本对话后续操作不再询问
      setMode("yolo");
      decideRef.current({ approvals: pending.map((a) => ({ id: a.id, approve: true, note: n })) });
      return;
    }
    decideRef.current({
      approvals: pending.map((a) => ({ id: a.id, approve: approveAll === "checked" && checked.includes(a.id), note: n })),
    });
  };

  const clearChat = () => {
    if (busy) return;
    setMessages([]);
    setStream("");
    setStatus(null);
    setPending(null);
    agentStateRef.current = null;
  };

  // 拖左边缘调宽：指针捕获，拖动期间屏蔽文本选择
  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const handle = e.currentTarget;
      handle.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startWidth = panelRef.current?.getBoundingClientRect().width ?? width;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";

      const onMove = (ev: PointerEvent) => {
        const next = Math.round(startWidth + (startX - ev.clientX));
        setWidth(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, next)));
      };
      const onUp = () => {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [width],
  );

  if (collapsed) {
    return (
      <button
        className="card flex w-8 shrink-0 items-center justify-center text-xs"
        style={{ writingMode: "vertical-rl", color: "var(--ink-secondary)" }}
        onClick={() => setCollapsed(false)}
        title="展开 AI 助理"
      >
        AI 助理
      </button>
    );
  }

  const toggleCheck = (id: number) =>
    setChecked((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  return (
    <div className="flex shrink-0 self-stretch">
      {/* 拖拽手柄：默认不可见，悬停才显形的 1px 细分割线（拖它调宽，双击复位） */}
      <div
        role="separator"
        aria-orientation="vertical"
        title="拖拽调整宽度，双击复位"
        onPointerDown={startDrag}
        onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
        className="group relative w-2 shrink-0 cursor-col-resize"
      >
        <div
          className="absolute top-0 bottom-0 left-1/2 w-px -translate-x-1/2 bg-[color-mix(in_srgb,var(--accent)_55%,transparent)] opacity-0 transition-opacity duration-150 group-hover:opacity-100"
          aria-hidden
        />
      </div>
      <section
        ref={panelRef}
        className="card flex shrink-0 flex-col overflow-hidden"
        style={{ width, minWidth: MIN_WIDTH, maxWidth: MAX_WIDTH }}
      >
        <div
          className="flex items-center justify-between gap-2 border-b px-3 py-2"
          style={{ borderColor: "var(--hairline)" }}
        >
          <span className="text-[13px] font-semibold">AI 助理</span>
          <div className="flex items-center gap-1.5">
            <select
              className="cursor-pointer rounded border bg-transparent px-1 py-0.5 text-[11px] outline-none"
              style={{ borderColor: "var(--hairline)", color: mode === "yolo" ? "var(--accent)" : "var(--ink-secondary)" }}
              value={mode}
              onChange={(e) => setMode(e.target.value as ApprovalMode)}
              title={MODE_OPTIONS.find((o) => o.value === mode)?.title}
            >
              {MODE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value} title={o.title}>
                  {o.label}
                </option>
              ))}
            </select>
            {/* v0.11.34：文字按钮改 lucide 图标（清空=trash-2，收拢=chevrons-right），悬停提示保留 */}
            <button className="btn-ghost flex items-center px-1.5 py-1" onClick={clearChat} disabled={busy} title="清空对话">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" x2="10" y1="11" y2="17" />
                <line x1="14" x2="14" y1="11" y2="17" />
              </svg>
            </button>
            <button className="btn-ghost flex items-center px-1.5 py-1" onClick={() => setCollapsed(true)} title="收拢面板">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="m6 17 5-5-5-5" />
                <path d="m13 17 5-5-5-5" />
              </svg>
            </button>
          </div>
        </div>

        <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {messages.length === 0 && !busy && (
            <p className="text-xs leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
              向库中资料提问：问答、归纳、联网搜索、读/写文件、生成并运行 Python（批量改名、统计等）。
              写文件和运行脚本前会先给你看方案，同意后才会执行；右上角可切换放行档位（严格/宽松/YOLO）。
            </p>
          )}
          {messages.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="flex justify-end">
                <div
                  className="max-w-[92%] rounded-xl rounded-br-sm px-2.5 py-1.5 text-[13px] leading-relaxed"
                  style={{ background: "color-mix(in srgb, var(--accent) 16%, transparent)", color: "var(--ink)" }}
                >
                  {m.text}
                </div>
              </div>
            ) : (
              <div key={i} className="text-[13px] leading-relaxed" style={{ color: "var(--ink)" }}>
                {m.role === "sys" && (
                  <div className="mb-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                    系统
                  </div>
                )}
                {m.role === "sys" ? (
                  <p className="text-xs" style={{ color: "var(--ink-secondary)" }}>
                    {m.text}
                  </p>
                ) : (
                  <MarkdownView md={m.text} root={root} />
                )}
              </div>
            ),
          )}

          {/* 思考过程：默认折叠为一条胶囊，点开才看全文 */}
          {busy && reasoning && (
            <div className="rounded-lg border p-2" style={{ borderColor: "var(--hairline)" }}>
              <button
                className="flex w-full items-center justify-between text-[11px]"
                style={{ color: "var(--ink-secondary)" }}
                onClick={() => setShowReasoning((v) => !v)}
              >
                <span>思考过程（{reasoning.length} 字）{showReasoning ? "▾" : "▸"}</span>
                <span>{showReasoning ? "点击折叠" : "点击展开"}</span>
              </button>
              {showReasoning && (
                <pre
                  className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap text-[11px] leading-snug"
                  style={{ color: "var(--ink-secondary)" }}
                >
                  {reasoning}
                </pre>
              )}
            </div>
          )}

          {/* 逐字流式输出（思考/回答过程中的实时文本） */}
          {busy && stream && (
            <div className="text-[13px] leading-relaxed" style={{ color: "var(--ink)" }}>
              <MarkdownView md={stream} root={root} />
            </div>
          )}
          {busy && status && (
            <p className="text-[11px] animate-pulse" style={{ color: "var(--ink-secondary)" }}>
              {status}
            </p>
          )}

          {/* 放行卡片：写文件 / 跑 Python 等变更操作 */}
          {pending && (
            <div
              className="rounded-xl border p-2.5"
              style={{ borderColor: "color-mix(in srgb, var(--accent) 45%, transparent)", background: "color-mix(in srgb, var(--accent) 7%, transparent)" }}
            >
              <p className="mb-2 text-[12px] font-semibold" style={{ color: "var(--ink)" }}>
                请求放行（{pending.length} 项操作）
              </p>
              <div className="mb-2 space-y-1.5">
                {pending.map((a) => (
                  <div key={a.id}>
                    <label className="flex cursor-pointer items-start gap-1.5 text-[12px]" style={{ color: "var(--ink)" }}>
                      <input
                        type="checkbox"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        checked={checked.includes(a.id)}
                        onChange={() => toggleCheck(a.id)}
                      />
                      <span className="min-w-0">
                        <span className="font-medium">{a.title}</span>
                        <pre
                          className="mt-0.5 max-h-28 overflow-auto rounded bg-black/5 p-1.5 text-[11px] leading-snug whitespace-pre-wrap"
                          style={{ color: "var(--ink-secondary)" }}
                        >
                          {a.detail}
                        </pre>
                      </span>
                    </label>
                  </div>
                ))}
              </div>
              <input
                className="mb-2 w-full rounded border bg-transparent px-2 py-1 text-[12px] outline-none"
                style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
                placeholder="给助理留言（可选，拒绝时说明原因）"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <div className="flex flex-wrap gap-1.5">
                <button className="btn-primary px-2.5 py-1 text-[12px]" onClick={() => decide("checked")}>
                  放行所选
                </button>
                <button className="btn-ghost px-2.5 py-1 text-[12px]" onClick={() => decide(false)}>
                  拒绝
                </button>
                <button
                  className="btn-ghost px-2.5 py-1 text-[12px]"
                  style={{ color: "var(--accent)" }}
                  onClick={() => decide(true)}
                  title="之后本对话的所有操作都不再询问，自动执行"
                >
                  全部放行（YOLO）
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="border-t p-2" style={{ borderColor: "var(--hairline)" }}>
          {!projectOpen && (
            <p className="mb-1.5 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              打开项目后可用。
            </p>
          )}
          <div className="flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-lg border bg-transparent px-2 py-1.5 text-[13px] outline-none"
              style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
              placeholder={busy ? "助理正在工作…" : "问点什么，例如：帮我归纳 literature 里关于 XXX 的文献"}
              value={input}
              disabled={busy}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") send();
              }}
            />
            <button className="btn-primary flex items-center px-2.5 py-1.5" onClick={send} disabled={busy || !projectOpen} title="发送 (Enter)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="m22 2-7 20-4-9-9-4z" />
                <path d="M22 2 11 13" />
              </svg>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
