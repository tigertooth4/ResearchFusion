import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  agentChat,
  chatAppendDocNote,
  chatExportMarkdown,
  isTauri,
  loadLlmConfig,
  noteDraft,
  noteTemplates,
  projList,
  proofAudit,
  researchReview,
  skillList,
  speechCancel,
  speechPoll,
  speechStart,
  speechStop,
  type AgentContext,
  type AgentPendingAction,
  type NoteTemplate,
  type Skill,
  type SpeechEvent,
} from "../lib/bridge";
import type { FsItem } from "../lib/types";
import { loadSettings } from "../lib/settings";
import { normalizeEscapedLatex, renderMdHtml, hydrateImages } from "../lib/markdownRender";

/** AI 助理面板（对标 Obsidian Claudian）：
    库内问答/读写/联网归纳 + Python 生成执行；写文件与跑 Python 走人工放行，
    档位三档下拉（严格/宽松/YOLO，v0.10.79）；思考过程默认折叠（v0.10.79）。 */

const MODE_KEY = "researchhub.chatApprovalMode";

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
  /** 快捷动作的展示标签；气泡只展示用户补充的问题，不显示拼好的完整提示词。 */
  actionLabel?: string;
  /** 实际发送给 AI 的提示词（含动作前缀与选区快照），可在气泡内折叠查看。 */
  prompt?: string;
}

interface QuickActionChoice {
  label: string;
  prefix: string;
  route: "chats" | "document";
  doc?: { rel: string; name: string };
  selection?: string;
}

type TurnRoute =
  | { kind: "chats" }
  | { kind: "document"; doc: { rel: string; name: string }; action: string; selection?: string; question: string };

const CONTEXT_EXTENSIONS = /\.(md|markdown|txt|tex|typ|bib|json|csv|py|r|jl|m|scad|lean|wl)$/i;
const MAX_CONTEXT_FILES = 8;

/** 在光标前的当前 @片段上找到可替换范围；支持中文文件名和路径里的 / - . _。 */
function mentionAt(value: string, caret: number): { start: number; end: number; query: string } | null {
  const before = value.slice(0, caret);
  const m = before.match(/(^|\s)@([^\s@]*)$/);
  if (!m) return null;
  return { start: caret - m[2].length - 1, end: caret, query: m[2] };
}

function flattenTextFiles(items: FsItem[], out: { rel: string; name: string }[] = []): { rel: string; name: string }[] {
  for (const item of items) {
    if (item.kind === "dir") {
      if (item.children) flattenTextFiles(item.children, out);
    } else if (CONTEXT_EXTENSIONS.test(item.rel)) {
      out.push({ rel: item.rel, name: item.name });
    }
  }
  return out;
}

interface Decision {
  approvals: { id: number; approve: boolean; note?: string }[];
}

/** Markdown 渲染（KaTeX 公式 + 项目图片注水） */
function MarkdownView({ md, root, ai = false }: { md: string; root: string; ai?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMdHtml(normalizeEscapedLatex(md)), [md]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = html;
    void hydrateImages(el, root, "");
  }, [html, root]);
  // v0.13.1：AI 证据引用 [S#] 链接 `rel.md#L12` / `#audit:12` / `#thm:1.2`
  // 不当作外部网址导航，改为打开来源文件并跳到对应位置。
  const openCitation = (e: ReactMouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (!href) return;
    if (href.startsWith("run:")) {
      e.preventDefault();
      e.stopPropagation();
      window.dispatchEvent(new CustomEvent("rf-open-run", { detail: { runId: href.slice(4) } }));
      return;
    }
    if (/^(?:[a-z]+:|\/\/|#)/i.test(href)) return;
    const hashAt = href.indexOf("#");
    let rel = hashAt >= 0 ? href.slice(0, hashAt) : href;
    let anchor = hashAt >= 0 ? href.slice(hashAt + 1) : "";
    try {
      rel = decodeURIComponent(rel);
      anchor = decodeURIComponent(anchor);
    } catch {
      /* keep raw href if it contains malformed escapes */
    }
    if (!/\.md$/i.test(rel)) return;
    e.preventDefault();
    e.stopPropagation();
    window.dispatchEvent(
      new CustomEvent("rf-open-source", { detail: { rel, anchor } }),
    );
  };
  // eslint-disable-next-line react/no-danger
  return <div ref={ref} className={`chat-md${ai ? " chat-md-ai" : ""}`} onClick={openCitation} />;
}

type PopoverBounds = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type PopoverRect = { left: number; top: number; width: number; height: number };
type PopoverAnchor = { left: number; top: number; width: number; height: number };
type PopoverPlacement = "above" | "below";
type Corner = "nw" | "ne" | "sw" | "se";

const ASK_POPOVER_W = 740;
const ASK_POPOVER_H = 520;
const ASK_POPOVER_MIN_W = 360;
const ASK_POPOVER_MIN_H = 280;
const ASK_POPOVER_GAP = 10;
const ASK_POPOVER_INSET = 12;
const CORNERS: Corner[] = ["nw", "ne", "sw", "se"];
const CORNER_LABELS: Record<Corner, string> = {
  nw: "拖动左上角调整问 AI 窗口大小",
  ne: "拖动右上角调整问 AI 窗口大小",
  sw: "拖动左下角调整问 AI 窗口大小",
  se: "拖动右下角调整问 AI 窗口大小",
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** v0.13.21：气泡优先在问 AI 按钮正上方弹出；上方不够时放到下方，窄窗口自动收进主工作区。 */
function placeAskPopover(anchor: PopoverAnchor, bounds: PopoverBounds, preferred: { width: number; height: number }): { rect: PopoverRect; placement: PopoverPlacement } {
  const maxWidth = Math.max(0, bounds.width);
  const maxHeight = Math.max(0, bounds.height);
  const width = Math.min(preferred.width, maxWidth);
  const aboveSpace = Math.max(0, anchor.top - ASK_POPOVER_GAP - bounds.top);
  const belowSpace = Math.max(0, bounds.bottom - (anchor.top + anchor.height) - ASK_POPOVER_GAP);
  const placement: PopoverPlacement =
    aboveSpace >= preferred.height || aboveSpace >= belowSpace ? "above" : "below";
  const space = placement === "above" ? aboveSpace : belowSpace;
  const height = Math.min(preferred.height, maxHeight, Math.max(space, Math.min(ASK_POPOVER_MIN_H, maxHeight)));
  const top = placement === "above"
    ? anchor.top - ASK_POPOVER_GAP - height
    : anchor.top + anchor.height + ASK_POPOVER_GAP;
  const left = anchor.left + anchor.width / 2 - width / 2;
  return {
    rect: {
      left: Math.round(clamp(left, bounds.left, Math.max(bounds.left, bounds.right - width))),
      top: Math.round(clamp(top, bounds.top, Math.max(bounds.top, bounds.bottom - height))),
      width: Math.round(width),
      height: Math.round(height),
    },
    placement,
  };
}

/** 当前文档批注源的完整相对路径（与 chat_append_doc_note_work 的落盘路径一致）。 */
function docAiNotesRel(docRel: string): string {
  const slash = docRel.lastIndexOf("/");
  return slash >= 0 ? `${docRel.slice(0, slash)}/ai-notes.md` : "ai-notes.md";
}

/** 回答里的 [S#] 证据来源数（按编号去重，兼容后接链接地址的 [S1](...) 形式）。 */
function evidenceRefCount(text: string): number {
  return new Set(text.match(/\[S\d+\]/g) ?? []).size;
}

type VoicePhase = "idle" | "arming" | "authorizing" | "recording" | "stopping";

export default function ChatPanel({ root, projectOpen, open, onClose, focusSignal, getActiveDoc }: { root: string; projectOpen: boolean; open: boolean; onClose: () => void; /** v0.11.94：外部「问 AI」入口的信号——递增时展开并聚焦输入框 */ focusSignal: number; /** v0.11.94：读取编辑器当前文档（供「总结当前文档」快捷指令） */ getActiveDoc?: () => { rel: string; name: string } | null }) {
  const [input, setInput] = useState("");
  const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
  const [voicePartial, setVoicePartial] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [mode, setMode] = useState<ApprovalMode>(loadMode);
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [showReasoning, setShowReasoning] = useState(false); // 默认折叠思考过程
  const [status, setStatus] = useState<string | null>(null);
  const [noteTpls, setNoteTpls] = useState<NoteTemplate[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [noteKind, setNoteKind] = useState<NoteTemplate["kind"]>("concept");
  const [pending, setPending] = useState<AgentPendingAction[] | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const [pickedAction, setPickedAction] = useState<QuickActionChoice | null>(null);
  const [contextRefs, setContextRefs] = useState<{ rel: string; name: string }[]>([]);
  const [saveCandidate, setSaveCandidate] = useState<TurnRoute | null>(null);
  const [saveConfirm, setSaveConfirm] = useState<TurnRoute | null>(null);
  const [projectFiles, setProjectFiles] = useState<{ rel: string; name: string }[]>([]);
  const [mention, setMention] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [popoverRect, setPopoverRect] = useState<PopoverRect | null>(null);
  const [popoverPlacement, setPopoverPlacement] = useState<PopoverPlacement>("above");
  const popoverAnchorRef = useRef<PopoverAnchor | null>(null);
  const popoverBoundsRef = useRef<PopoverBounds | null>(null);
  const popoverSizeRef = useRef({ width: ASK_POPOVER_W, height: ASK_POPOVER_H });
  // 打开期间用户拖动过气泡后，后续窗口尺寸变化只把它钳制在新边界内，不再拉回按钮上方。
  const popoverMovedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const voicePhaseRef = useRef<VoicePhase>("idle");
  const voiceTimerRef = useRef<number | null>(null);
  const voicePointerRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const voiceBaseRef = useRef<{ value: string; start: number; end: number } | null>(null);
  const voiceEpochRef = useRef(0);
  const voiceCaretRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const agentStateRef = useRef<string | null>(null);
  const decideRef = useRef<((d: Decision) => void) | null>(null);
  // v0.11.65：对话 Markdown 存档用的消息快照与标题（标题 = 首条用户消息前 20 字）
  const messagesRef = useRef<ChatMsg[]>([]);
  const chatTitleRef = useRef("AI 对话");

  useEffect(() => {
    localStorage.setItem(MODE_KEY, mode);
  }, [mode]);

  // v0.13.1：类型化研究笔记模板（六类）供 AI 起草入口选择。
  useEffect(() => {
    if (!isTauri) return;
    let cancelled = false;
    void noteTemplates()
      .then((ts) => {
        if (cancelled) return;
        setNoteTpls(ts);
        setNoteKind((k) =>
          ts.some((t) => t.kind === k) ? k : ts[0]?.kind ?? "concept",
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // v0.13.52：项目技能列表（内置 + .research/skills 自定义），供 / 菜单与 load_skill 使用。
  useEffect(() => {
    if (!isTauri || !projectOpen || !root) {
      setSkills([]);
      return;
    }
    let cancelled = false;
    void skillList(root)
      .then((list) => {
        if (!cancelled) setSkills(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [root, projectOpen]);

  // v0.13.35 P1：@ 取当前项目里的文本文件；只构建一次清单，打开项目时刷新。
  useEffect(() => {
    if (!isTauri || !projectOpen || !root) {
      setProjectFiles([]);
      return;
    }
    let cancelled = false;
    void projList(root)
      .then((items) => {
        if (!cancelled) setProjectFiles(flattenTextFiles(items));
      })
      .catch(() => {
        if (!cancelled) setProjectFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [root, projectOpen]);

  // 切换项目时，上一项目的 @ 取文件和动作草稿不应延续。
  useEffect(() => {
    setContextRefs([]);
    setPickedAction(null);
    setMention(null);
    setSaveConfirm(null);
    setSlashDismissed(false);
  }, [root]);

  // 多行输入框按内容自动增高，最多约 5 行。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(120, Math.max(38, el.scrollHeight))}px`;
  }, [input, open]);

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

  // v0.11.94：外部「问 AI」入口（侧栏/停靠坞/⌘J）→ 聚焦输入框
  useEffect(() => {
    if (focusSignal > 0) {
      const t = window.setTimeout(() => inputRef.current?.focus(), 60);
      return () => window.clearTimeout(t);
    }
  }, [focusSignal]);

  // v0.13.0 Phase 1：选区工具条的「问 AI」→ 预填「解释选中段落」并在展开后聚焦。
  useEffect(() => {
    const onAskAi = (e: Event) => {
      const prompt = (e as CustomEvent<{ prompt?: string }>).detail?.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) return;
      setInput(prompt);
      setPickedAction(null);
      setSaveConfirm(null);
      setMention(null);
      window.setTimeout(() => inputRef.current?.focus(), 80);
    };
    window.addEventListener("rf-ask-ai", onAskAi);
    return () => window.removeEventListener("rf-ask-ai", onAskAi);
  }, []);

  const append = useCallback((role: ChatMsg["role"], text: string, meta?: { actionLabel?: string; prompt?: string }) => {
    // 同步更新 ref：回答落定后的保存候选与用户气泡不依赖下一次 React 渲染。
    const next = [...messagesRef.current, { role, text, ...meta }];
    messagesRef.current = next;
    setMessages(next);
  }, []);

  /** v0.13.35 P0：不再自动写盘；用户明确点“保存到笔记”后再确认目标。 */
  const requestSave = useCallback(() => {
    if (!isTauri || !root || messagesRef.current.length === 0) return;
    setSaveConfirm(saveCandidate ?? { kind: "chats" });
  }, [root, saveCandidate]);

  const confirmSave = useCallback(async () => {
    const target = saveConfirm;
    if (!target || !isTauri || !root) return;
    const msgs = messagesRef.current.filter((m) => m.role !== "sys");
    if (msgs.length === 0) {
      setStatus("当前没有可保存的对话");
      setSaveConfirm(null);
      return;
    }
    try {
      if (target.kind === "document") {
        const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
        if (!lastAssistant) {
          setStatus("还没有 AI 回答可写入文档批注");
          return;
        }
        const rel = await chatAppendDocNote(
          root,
          target.doc.rel,
          target.action,
          target.question,
          lastAssistant.text,
          target.selection,
        );
        setStatus(`已写入文档 AI 批注：${rel}`);
      } else {
        const rel = await chatExportMarkdown(
          root,
          chatTitleRef.current,
          msgs.map((m) => ({ role: m.role, content: m.role === "user" ? (m.prompt ?? m.text) : m.text })),
        );
        setStatus(`已保存到笔记：${rel}`);
      }
      setSaveConfirm(null);
    } catch (e) {
      setStatus(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [root, saveConfirm]);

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
    async (start: { message?: string; approvals?: Decision["approvals"]; contexts?: AgentContext[]; route: TurnRoute }) => {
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
      let contexts = start.contexts;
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
            contexts: msg === undefined ? undefined : contexts,
            approvals,
            mode,
          });
          state = resp.state;
          agentStateRef.current = resp.state;
          msg = undefined;
          approvals = undefined;
          contexts = undefined;
          setStream("");
          setStatus(null);
          if (resp.kind === "final") {
            append("assistant", resp.answer ?? "（空回答）");
            // v0.13.35 P0：答题完成只设置“保存到笔记”的目标，不自动写盘。
            setSaveCandidate(start.route);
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
    const action = pickedAction;
    if ((!text && !action) || busy || !projectOpen || voicePhaseRef.current !== "idle") return;
    const prompt = action
      ? [
          action.prefix,
          action.doc ? `【来源文件】${action.doc.rel}` : "",
          action.selection ? `【选中内容】\n${action.selection}` : "",
          text ? `【我的问题】\n${text}` : "",
        ].filter(Boolean).join("\n\n")
      : text;
    const route: TurnRoute = action?.route === "document" && action.doc
      ? {
          kind: "document",
          doc: action.doc,
          action: action.label,
          selection: action.selection,
          question: text || action.label,
        }
      : { kind: "chats" };
    setInput("");
    setMention(null);
    setSlashIndex(0);
    setPickedAction(null);
    setSaveConfirm(null);
    setSaveCandidate(null);
    if (messagesRef.current.length === 0) chatTitleRef.current = (text || action?.label || "AI 对话").slice(0, 20);
    append("user", text || action?.label || "AI 对话", action ? { actionLabel: action.label, prompt } : undefined);
    const nextContexts: AgentContext[] = contextRefs.map((c) => ({ rel: c.rel }));
    setContextRefs([]);
    void runAgent({ message: prompt, route, contexts: nextContexts.length ? nextContexts : undefined });
  };

  // v0.13.35 P0：快捷指令是“动作”，不是问题。点击后变成待发送动作 chip，可继续补充问题再发。
  const QUICK_ACTIONS: { label: string; title: string; build: () => QuickActionChoice | null }[] = [
    {
      label: "项目问答",
      title: "基于整个项目库的资料问答",
      build: () => ({
        label: "项目问答",
        prefix: "请基于本项目库中的资料回答我的问题。",
        route: "chats",
      }),
    },
    {
      label: "解释选中",
      title: "解释编辑器中选中的内容（先在正文里选中文字/公式）",
      build: () => {
        const sel = window.getSelection()?.toString().trim();
        const doc = getActiveDoc?.();
        if (!sel || !doc) return null;
        return {
          label: "解释选中",
          prefix: "请解释以下选中的内容（给出直觉解释与必要的严格定义）。",
          route: "document",
          doc,
          selection: sel,
        };
      },
    },
    {
      label: "润色选中",
      title: "润色编辑器中选中的文字（保持语义与记号不变）",
      build: () => {
        const sel = window.getSelection()?.toString().trim();
        const doc = getActiveDoc?.();
        if (!sel || !doc) return null;
        return {
          label: "润色选中",
          prefix: "请润色以下选中的文字（保持数学记号与引用标记不变，只改进表达）。",
          route: "document",
          doc,
          selection: sel,
        };
      },
    },
    {
      label: "总结当前文档",
      title: "概括编辑器当前打开的文档",
      build: () => {
        const doc = getActiveDoc?.();
        if (!doc) return null;
        return {
          label: "总结当前文档",
          prefix: `请阅读项目中的 ${doc.rel} 并给出结构化摘要（主题、主要结果、关键定义/定理）。`,
          route: "chats",
        };
      },
    },
    {
      label: "头脑风暴",
      title: "围绕当前课题头脑风暴研究思路",
      build: () => ({
        label: "头脑风暴",
        prefix: "请阅读项目库背景，帮我头脑风暴：这个课题可以有哪些切入点和后续方向？",
        route: "chats",
      }),
    },
  ];

  const runQuickAction = (build: () => QuickActionChoice | null) => {
    const choice = build();
    if (!choice) {
      setStatus("请先选中正文内容，或先打开一个文档");
      return;
    }
    setPickedAction(choice);
    setStatus(null);
    setSaveConfirm(null);
    inputRef.current?.focus();
  };

  /** v0.13.0（PaperRead 借鉴 Phase 1）：证明体检 → AI 提案箱。 */
  const runProofAudit = async (focusOverride?: string) => {
    if (busy || !projectOpen) return;
    const doc = getActiveDoc?.();
    if (!doc) {
      setStatus("请先在编辑器打开一篇 Markdown 论文，再做证明体检");
      return;
    }
    const rel = doc.rel.split("#")[0];
    if (!/\.md$/i.test(rel)) {
      setStatus("证明体检目前只支持 Markdown 论文");
      return;
    }
    const cfg = loadLlmConfig();
    if (!cfg) {
      setStatus("请先在设置中配置 LLM（Base URL / API Key / 模型）");
      return;
    }
    const focus = focusOverride ?? "";
    setBusy(true);
    setStatus(`正在做证明体检：${doc.name}…`);
    try {
      const p = await proofAudit(root, rel, focus.trim() || undefined, cfg);
      setStatus(`证明体检完成，已生成提案，请到状态栏「AI 提案」审阅：${p.target_rel}`);
      window.dispatchEvent(new Event("rf:proposals-changed"));
    } catch (e) {
      setStatus(`证明体检失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  /** v0.13.52：研究复盘（Fresh-eyes Review）→ AI 提案箱 + 运行账本。 */
  const runResearchReview = async (goalOverride?: string) => {
    if (busy || !projectOpen) return;
    const cfg = loadLlmConfig();
    if (!cfg) {
      setStatus("请先在设置中配置 LLM（Base URL / API Key / 模型）");
      return;
    }
    const doc = getActiveDoc?.();
    const rel = doc?.rel.split("#")[0];
    const goal = goalOverride ?? window.prompt("研究复盘：本轮目标或要回答的问题（可留空，按项目当前进展复盘）", "");
    if (goal === null) return;
    setBusy(true);
    setStatus("正在用新鲜视角复盘研究进展…");
    try {
      const p = await researchReview(
        root,
        rel && /\.md$/i.test(rel) ? rel : undefined,
        goal.trim() || undefined,
        cfg,
      );
      setStatus(`研究复盘完成，已生成提案，请到状态栏「AI 提案」审阅：${p.target_rel}`);
      window.dispatchEvent(new Event("rf:proposals-changed"));
    } catch (e) {
      setStatus(`研究复盘失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const useSkill = (sk: Skill) => {
    setPickedAction({
      label: `技能 · ${sk.name}`,
      prefix: `请先调用 load_skill("${sk.id}") 读取技能「${sk.name}」的完整指引，再按指引完成任务。`,
      route: "chats",
    });
    setStatus(null);
    setSaveConfirm(null);
    inputRef.current?.focus();
  };

  // v0.13.35 P1：/ 命令菜单与 @ 文件菜单都完全在本地，不弹系统窗口。
  const slashQuery = /^\/([^\s]*)$/.exec(input)?.[1] ?? null;
  const slashOptions = slashQuery === null || slashDismissed
    ? []
    : [
        ...QUICK_ACTIONS.map((a) => ({ label: a.label, hint: a.title, kind: "action" as const, build: a.build })),
        { label: "证明体检", hint: "对当前文档做六维证明体检，生成 AI 提案", kind: "proof" as const, build: null },
        { label: "研究复盘", hint: "以新鲜视角四问复盘项目进展，生成 AI 提案", kind: "review" as const, build: null },
        ...skills.map((sk) => ({
          label: `技能 · ${sk.name}`,
          hint: `${sk.source === "project" ? "项目" : "内置"}技能 · ${sk.description}`,
          kind: "skill" as const,
          skill: sk,
          build: null,
        })),
        { label: "帮助", hint: "查看快捷动作与 @ 文件上下文用法", kind: "help" as const, build: null },
      ].filter((o) => o.label.includes(slashQuery));
  const helpText = [
    "可用命令：/项目问答 /解释选中 /润色选中 /总结当前文档 /头脑风暴 /证明体检 /研究复盘 /技能名 /帮助。",
    "技能：内置技能直接输入 / 选择；自定义技能放在项目 .research/skills/<id>/SKILL.md（name/description frontmatter + 正文指引）。",
    "在输入框输入 @ 可选择当前项目文件作为本轮上下文（最多 8 个）；Enter 发送，Shift+Enter 换行。",
  ].join("\n");

  const mentionOptions = mention
    ? projectFiles
        .filter((f) => {
          const q = mention.query.toLowerCase();
          return f.name.toLowerCase().includes(q) || f.rel.toLowerCase().includes(q);
        })
        .slice(0, 8)
    : [];

  const chooseSlash = (index: number) => {
    const option = slashOptions[index];
    if (!option) return;
    setInput("");
    setSlashDismissed(false);
    setSlashIndex(0);
    setMention(null);
    if (option.kind === "help") {
      append("sys", helpText);
      inputRef.current?.focus();
      return;
    }
    if (option.kind === "proof") {
      void runProofAudit();
      return;
    }
    if (option.kind === "review") {
      void runResearchReview();
      return;
    }
    if (option.kind === "skill") {
      useSkill(option.skill);
      return;
    }
    runQuickAction(option.build);
  };

  const addContextFile = (file: { rel: string; name: string }) => {
    if (!mention) return;
    setContextRefs((refs) => {
      if (refs.some((r) => r.rel === file.rel)) return refs;
      if (refs.length >= MAX_CONTEXT_FILES) {
        setStatus(`最多添加 ${MAX_CONTEXT_FILES} 个文件作为本轮上下文`);
        return refs;
      }
      return [...refs, file];
    });
    const next = input.slice(0, mention.start) + input.slice(mention.end);
    setInput(next);
    setMention(null);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(mention.start, mention.start);
    });
  };

  // v0.13.5：统一阅读工具栏的「体检」已用应用内对话框收集焦点，这里只负责执行。
  useEffect(() => {
    const onProofAudit = (ev: Event) => {
      const focus = (ev as CustomEvent<{ focus?: string }>).detail?.focus;
      void runProofAudit(typeof focus === "string" ? focus : undefined);
    };
    window.addEventListener("rf-proof-audit", onProofAudit);
    return () => window.removeEventListener("rf-proof-audit", onProofAudit);
  }, [runProofAudit]);

  /** v0.13.1（PaperRead 借鉴 M1）：按六类模板 AI 起草研究笔记 → AI 提案箱。 */
  const runNoteDraft = async () => {
    if (busy || !projectOpen) return;
    const cfg = loadLlmConfig();
    if (!cfg) {
      setStatus("请先在设置中配置 LLM（Base URL / API Key / 模型）");
      return;
    }
    const title = window.prompt("研究笔记标题（例如：弱非局部 Schouten 括号的局部性）", "");
    if (title === null) return;
    if (!title.trim()) {
      setStatus("研究笔记标题不能为空");
      return;
    }
    const instruction = window.prompt(
      "补充要求（可留空，例如：只写反对证据；比较定理 2.3 与 3.1 的假设）",
      "",
    );
    if (instruction === null) return;
    setBusy(true);
    setStatus("正在检索库内证据并按模板起草研究笔记…");
    try {
      const p = await noteDraft(
        root,
        noteKind,
        title.trim(),
        instruction.trim() || undefined,
        cfg,
      );
      setStatus(`笔记草稿已生成提案，请到状态栏「AI 提案」审阅：${p.target_rel}`);
      window.dispatchEvent(new Event("rf:proposals-changed"));
    } catch (e) {
      setStatus(`AI 起草笔记失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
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
    if (busy || voicePhaseRef.current !== "idle") return;
    setMessages([]);
    messagesRef.current = [];
    chatTitleRef.current = "AI 对话";
    setStream("");
    setStatus(null);
    setPending(null);
    agentStateRef.current = null;
    setPickedAction(null);
    setContextRefs([]);
    setMention(null);
    setSaveCandidate(null);
    setSaveConfirm(null);
    setSlashIndex(0);
    setSlashDismissed(false);
  };

  // v0.13.36 P2：macOS 原生语音输入（按住说话，松开结束，上滑/Esc 取消）。
  const applyVoicePhase = (phase: VoicePhase) => {
    voicePhaseRef.current = phase;
    setVoicePhase(phase);
  };

  const cancelVoice = () => {
    voiceEpochRef.current += 1;
    if (voiceTimerRef.current !== null) {
      window.clearTimeout(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    voicePointerRef.current = null;
    voiceBaseRef.current = null;
    voiceCaretRef.current = null;
    setVoicePartial("");
    applyVoicePhase("idle");
    void speechCancel().catch(() => {});
  };

  const finishVoice = (text: string) => {
    const base = voiceBaseRef.current;
    voiceEpochRef.current += 1;
    voiceBaseRef.current = null;
    voicePointerRef.current = null;
    if (voiceTimerRef.current !== null) {
      window.clearTimeout(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    setVoicePartial("");
    if (base) {
      const current = inputRef.current?.value ?? base.value;
      const start = Math.min(base.start, current.length);
      const end = Math.min(Math.max(base.end, start), current.length);
      const clean = text.trim();
      if (clean) {
        setInput(current.slice(0, start) + clean + current.slice(end));
        voiceCaretRef.current = start + clean.length;
      } else {
        setStatus("未识别到语音内容，请再试一次");
      }
    }
    applyVoicePhase("idle");
  };

  const failVoice = (message: string) => {
    cancelVoice();
    setStatus(message);
  };

  const beginVoice = async () => {
    if (!isTauri || busyRef.current || !projectOpen || voicePhaseRef.current !== "arming") return;
    const el = inputRef.current;
    if (!el) {
      applyVoicePhase("idle");
      return;
    }
    voiceBaseRef.current = {
      value: el.value,
      start: el.selectionStart ?? el.value.length,
      end: el.selectionEnd ?? el.value.length,
    };
    applyVoicePhase("authorizing");
    const epoch = ++voiceEpochRef.current;
    try {
      await speechStart();
    } catch (e) {
      if (voiceEpochRef.current === epoch) {
        failVoice(`语音输入启动失败：${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }
    while (voiceEpochRef.current === epoch) {
      let events: SpeechEvent[] = [];
      try {
        events = await speechPoll();
      } catch (e) {
        if (voiceEpochRef.current === epoch) {
          failVoice(`语音输入失败：${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      }
      for (const ev of events) {
        if (voiceEpochRef.current !== epoch) return;
        if (ev.event === "status") {
          if (ev.state === "recording") applyVoicePhase("recording");
          else if (ev.state === "stopping") applyVoicePhase("stopping");
          else if (ev.state === "authorizing") applyVoicePhase("authorizing");
        } else if (ev.event === "partial") {
          setVoicePartial(ev.text);
        } else if (ev.event === "final") {
          finishVoice(ev.text);
          return;
        } else if (ev.event === "error") {
          failVoice(ev.message);
          return;
        } else if (ev.event === "canceled") {
          finishVoice("");
          return;
        }
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
    }
  };

  const stopVoice = () => {
    const phase = voicePhaseRef.current;
    if (phase !== "recording" && phase !== "authorizing") return;
    applyVoicePhase("stopping");
    void speechStop().catch((e) => {
      failVoice(`语音输入失败：${e instanceof Error ? e.message : String(e)}`);
    });
  };

  const startVoicePress = (event: React.PointerEvent<HTMLElement>, fromText: boolean) => {
    if (!isTauri || event.button !== 0 || busyRef.current || !projectOpen || voicePhaseRef.current !== "idle") return;
    if (fromText) {
      const el = inputRef.current;
      // 已有文字时输入区的长按仍是文字选择；长按只挂在麦克风按钮上。
      if (!el || el.value.length > 0) return;
    }
    voicePointerRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    voiceBaseRef.current = null;
    applyVoicePhase("arming");
    if (voiceTimerRef.current !== null) window.clearTimeout(voiceTimerRef.current);
    voiceTimerRef.current = window.setTimeout(() => {
      voiceTimerRef.current = null;
      void beginVoice();
    }, 350);
  };

  // 录音只在按住期间存在：松开结束、上滑取消、Esc 取消。
  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      const press = voicePointerRef.current;
      if (!press || press.id !== event.pointerId) return;
      if (voicePhaseRef.current === "arming") {
        if (voiceTimerRef.current !== null) {
          window.clearTimeout(voiceTimerRef.current);
          voiceTimerRef.current = null;
        }
        voicePointerRef.current = null;
        applyVoicePhase("idle");
      } else if (voicePhaseRef.current === "recording" || voicePhaseRef.current === "authorizing") {
        voicePointerRef.current = null;
        stopVoice();
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      const press = voicePointerRef.current;
      if (!press || press.id !== event.pointerId) return;
      if (voicePhaseRef.current === "recording" && press.y - event.clientY > 44) {
        cancelVoice();
      }
    };
    const onVoiceKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && voicePhaseRef.current !== "idle") {
        event.preventDefault();
        event.stopPropagation();
        cancelVoice();
      }
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("keydown", onVoiceKeyDown, true);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("keydown", onVoiceKeyDown, true);
    };
  });

  // 录音结束后把光标放回插入点（voiceCaretRef 只由 finishVoice 设置，普通输入不受影响）。
  useEffect(() => {
    const caret = voiceCaretRef.current;
    if (caret === null) return;
    const el = inputRef.current;
    if (!el) return;
    voiceCaretRef.current = null;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [input]);

  // 关闭气泡或组件卸载时拒绝继续占用麦克风。
  useEffect(() => {
    if (!open && voicePhaseRef.current !== "idle") cancelVoice();
  }, [open]);
  useEffect(() => () => {
    voiceEpochRef.current += 1;
    if (voiceTimerRef.current !== null) window.clearTimeout(voiceTimerRef.current);
    void speechCancel().catch(() => {});
  }, []);

  // v0.13.21：问 AI 是停靠坞上方的气泡浮窗，不再占右侧第三列。
  // 打开时贴着问 AI 按钮重新定位；窗口/主区尺寸变化时重新贴靠，保留用户调好的大小。
  useLayoutEffect(() => {
    if (!open) return;
    const host = document.querySelector<HTMLElement>(".notion-editor-host");
    if (!host) return;
    // 每次打开都重新贴靠「问 AI」按钮；上次的手动位置不跨打开保留。
    popoverMovedRef.current = false;
    popoverAnchorRef.current = null;
    popoverBoundsRef.current = null;
    let frame = 0;
    const measure = () => {
      const hostRect = host.getBoundingClientRect();
      const bounds: PopoverBounds = {
        left: hostRect.left + ASK_POPOVER_INSET,
        top: hostRect.top + ASK_POPOVER_INSET,
        right: hostRect.right - ASK_POPOVER_INSET,
        bottom: hostRect.bottom - ASK_POPOVER_INSET,
        width: Math.max(0, hostRect.width - ASK_POPOVER_INSET * 2),
        height: Math.max(0, hostRect.height - ASK_POPOVER_INSET * 2),
      };
      const button = document.querySelector<HTMLElement>("[data-ask-ai-anchor]");
      const buttonRect = button?.getBoundingClientRect();
      const anchor: PopoverAnchor = buttonRect && buttonRect.width > 0
        ? { left: buttonRect.left, top: buttonRect.top, width: buttonRect.width, height: buttonRect.height }
        : { left: bounds.left + bounds.width / 2, top: bounds.bottom - 36, width: 0, height: 0 };
      const previousAnchor = popoverAnchorRef.current;
      const previousBounds = popoverBoundsRef.current;
      const anchorSame = !!previousAnchor &&
        Math.abs(previousAnchor.left - anchor.left) < 0.5 &&
        Math.abs(previousAnchor.top - anchor.top) < 0.5 &&
        Math.abs(previousAnchor.width - anchor.width) < 0.5 &&
        Math.abs(previousAnchor.height - anchor.height) < 0.5;
      const boundsSame = !!previousBounds &&
        Math.abs(previousBounds.left - bounds.left) < 0.5 &&
        Math.abs(previousBounds.top - bounds.top) < 0.5 &&
        Math.abs(previousBounds.right - bounds.right) < 0.5 &&
        Math.abs(previousBounds.bottom - bounds.bottom) < 0.5;
      popoverAnchorRef.current = anchor;
      popoverBoundsRef.current = bounds;
      // 窗口缩放时停靠坞有 180ms 的 left/top 过渡。打开期间每帧轻量量一次锚点，
      // 只在锚点或主区真的移动后重新放置；用户拖四角时锚点没动，不会打断尺寸调整。
      if (anchorSame && boundsSame) return;
      if (popoverMovedRef.current) {
        // 用户已经手动拖到一个位置：窗口/锚点变化时只保证它仍完整位于主区内。
        setPopoverRect((previous) => {
          if (!previous) return placeAskPopover(anchor, bounds, popoverSizeRef.current).rect;
          const width = Math.min(popoverSizeRef.current.width, bounds.width);
          const height = Math.min(popoverSizeRef.current.height, bounds.height);
          const left = Math.round(clamp(previous.left, bounds.left, Math.max(bounds.left, bounds.right - width)));
          const top = Math.round(clamp(previous.top, bounds.top, Math.max(bounds.top, bounds.bottom - height)));
          if (left === previous.left && top === previous.top && width === previous.width && height === previous.height) {
            return previous;
          }
          return { left, top, width: Math.round(width), height: Math.round(height) };
        });
        return;
      }
      const placed = placeAskPopover(anchor, bounds, popoverSizeRef.current);
      setPopoverPlacement(placed.placement);
      setPopoverRect(placed.rect);
    };
    measure();
    const followAnchor = () => {
      measure();
      frame = window.requestAnimationFrame(followAnchor);
    };
    frame = window.requestAnimationFrame(followAnchor);
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(host);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [open]);

  if (!open || !popoverRect) return null;

  const startPopoverMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    const start = popoverRect;
    const bounds = popoverBoundsRef.current;
    if (!bounds) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const minLeft = bounds.left;
    const maxLeft = Math.max(bounds.left, bounds.right - start.width);
    const minTop = bounds.top;
    const maxTop = Math.max(bounds.top, bounds.bottom - start.height);
    let moved = false;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "grabbing";
    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (dx === 0 && dy === 0) return;
      moved = true;
      popoverMovedRef.current = true;
      const left = Math.round(clamp(start.left + dx, minLeft, maxLeft));
      const top = Math.round(clamp(start.top + dy, minTop, maxTop));
      setPopoverRect((previous) => previous && previous.left === left && previous.top === top
        ? previous
        : previous ? { ...previous, left, top } : previous);
    };
    const finish = () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (!moved) popoverMovedRef.current = false;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const toggleCheck = (id: number) =>
    setChecked((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const startPopoverResize = (corner: Corner, event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const start = popoverRect;
    const bounds = popoverBoundsRef.current;
    if (!bounds) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const rightEdge = start.left + start.width;
    const bottomEdge = start.top + start.height;
    const horizontallyFromLeft = corner.includes("w");
    const verticallyFromTop = corner.includes("n");
    const maxWidth = Math.max(0, horizontallyFromLeft ? rightEdge - bounds.left : bounds.right - start.left);
    const maxHeight = Math.max(0, verticallyFromTop ? bottomEdge - bounds.top : bounds.bottom - start.top);
    const minWidth = Math.min(ASK_POPOVER_MIN_W, maxWidth);
    const minHeight = Math.min(ASK_POPOVER_MIN_H, maxHeight);
    const cursor = corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize";
    event.currentTarget.setPointerCapture?.(event.pointerId);
    document.body.style.userSelect = "none";
    document.body.style.cursor = cursor;

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      let left = start.left;
      let top = start.top;
      let width = start.width;
      let height = start.height;
      if (corner.includes("e")) width = clamp(start.width + dx, minWidth, maxWidth);
      if (horizontallyFromLeft) {
        width = clamp(start.width - dx, minWidth, maxWidth);
        left = rightEdge - width;
      }
      if (corner.includes("s")) height = clamp(start.height + dy, minHeight, maxHeight);
      if (verticallyFromTop) {
        height = clamp(start.height - dy, minHeight, maxHeight);
        top = bottomEdge - height;
      }
      const next = {
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(width),
        height: Math.round(height),
      };
      popoverSizeRef.current = { width: next.width, height: next.height };
      setPopoverRect(next);
    };
    const finish = () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };

  const anchor = popoverAnchorRef.current;
  const voiceActive = voicePhase !== "idle";
  const voiceStatusText =
    voicePhase === "arming"
      ? "继续按住说话…"
      : voicePhase === "authorizing"
        ? "正在请求麦克风与语音识别权限…"
        : voicePhase === "recording"
          ? `正在聆听…${voicePartial ? ` ${voicePartial}` : " 松开结束 · 上滑取消"}`
          : voicePhase === "stopping"
            ? "正在整理听写结果…"
            : "";
  const projectName = root.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "项目";
  let arrowSide: PopoverPlacement | null = null;
  let arrowLeft: number | null = null;
  if (anchor) {
    const anchorCenter = anchor.left + anchor.width / 2;
    const anchorTop = anchor.top;
    const anchorBottom = anchor.top + anchor.height;
    const gap = popoverPlacement === "above"
      ? anchorTop - (popoverRect.top + popoverRect.height)
      : popoverRect.top - anchorBottom;
    if (Math.abs(gap - ASK_POPOVER_GAP) < 2 && anchorCenter > popoverRect.left + 22 && anchorCenter < popoverRect.left + popoverRect.width - 22) {
      arrowSide = popoverPlacement;
      arrowLeft = Math.round(anchorCenter - popoverRect.left);
    }
  }

  return (
    <div
      className="notion-ai-popover-shell"
      style={{
        left: popoverRect.left,
        top: popoverRect.top,
        width: popoverRect.width,
        height: popoverRect.height,
      }}
    >
      {arrowSide !== null && arrowLeft !== null && (
        <span
          className={`notion-ai-popover-arrow notion-ai-popover-arrow-${arrowSide}`}
          style={{ left: arrowLeft }}
          aria-hidden
        />
      )}
      <section className="notion-chat-panel notion-ai-popover" role="dialog" aria-label="问 AI">
        <div className="notion-chat-header flex shrink-0 items-center gap-2 px-3">
          <div className="notion-ai-popover-drag" onPointerDown={startPopoverMove} title="按住拖动，移动气泡">
            <span className="notion-ai-drag-title">{projectName}</span>
            <span className="notion-ai-drag-sub">问 AI</span>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <button className="notion-ai-header-action" onClick={clearChat} disabled={busy} title="清空对话" aria-label="清空对话">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" x2="10" y1="11" y2="17" />
                <line x1="14" x2="14" y1="11" y2="17" />
              </svg>
              <span>清空</span>
            </button>
            <button className="icon-button notion-ai-popover-close" onClick={onClose} title="关闭问 AI" aria-label="关闭问 AI">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
        </div>

        <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3" aria-live="polite">
          {messages.length === 0 && !busy && (
            <div className="flex flex-col items-start gap-3 px-1 py-2">
              <span
                className="notion-ai-empty-icon"
                aria-hidden
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" />
                  <path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
                </svg>
              </span>
              <div>
                <p className="text-[13px] font-medium" style={{ color: "var(--ink)" }}>向库中资料提问</p>
                <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
                  问答、归纳、联网搜索，或让助理读写文件、运行 Python。写文件和执行脚本前会先向你确认。
                </p>
              </div>
            </div>
          )}
          {messages.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="flex justify-end">
                <div
                  className="notion-chat-message notion-chat-message-reader max-w-[92%] px-2.5 py-1.5 text-[13px] leading-relaxed"
                >
                  {m.actionLabel && <div className="notion-ai-action-tag">{m.actionLabel}</div>}
                  {/* v0.11.85：用户气泡同样走 Markdown/KaTeX 渲染，粘贴的 $...$ / $$...$$ 公式直接成稿 */}
                  <MarkdownView md={m.text} root={root} />
                  {m.prompt && m.prompt !== m.text && (
                    <details className="notion-ai-prompt-details">
                      <summary>查看实际提示词</summary>
                      <pre>{m.prompt}</pre>
                    </details>
                  )}
                </div>
              </div>
            ) : (
              <div
                key={i}
                className={`${m.role === "assistant" ? "notion-chat-message-ai " : ""}text-[13px] leading-relaxed`}
                style={{ color: "var(--ink)" }}
              >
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
                  <MarkdownView md={m.text} root={root} ai />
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
              <MarkdownView md={stream} root={root} ai />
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

        <div className="panel-divider shrink-0 border-t p-3">
          {!projectOpen && (
            <p className="mb-2 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              打开项目后可用。
            </p>
          )}
          {/* P0：动作、笔记/权限/模板设置收进「选项」，输入区保持干净。 */}
          {projectOpen && (
            <details className="notion-ai-options">
              <summary>选项 · 放行档位 / 研究笔记模板</summary>
              <div className="notion-ai-options-body">
                <div className="notion-ai-options-line">
                  <span>写文件 / 运行 Python 时</span>
                  <select
                    className="native-field min-w-0 flex-1 px-2 py-1 text-[11px]"
                    value={mode}
                    disabled={busy}
                    onChange={(e) => setMode(e.target.value as ApprovalMode)}
                    title={MODE_OPTIONS.find((o) => o.value === mode)?.title}
                    aria-label="AI 操作放行档位"
                  >
                    {MODE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value} title={o.title}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="notion-ai-options-line">
                  <select
                    aria-label="研究笔记模板"
                    className="native-field min-w-0 flex-1 px-2 py-1 text-[11px]"
                    value={noteKind}
                    disabled={busy || noteTpls.length === 0}
                    title={noteTpls.find((t) => t.kind === noteKind)?.guidance ?? "选择研究笔记模板"}
                    onChange={(e) => setNoteKind(e.target.value as NoteTemplate["kind"])}
                  >
                    {noteTpls.map((t) => (
                      <option key={t.kind} value={t.kind}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <button
                    className="rf-quick-action rf-quick-action-accent"
                    title="AI 按所选模板起草研究笔记，生成草稿提案；接受前不写入"
                    disabled={busy || noteTpls.length === 0}
                    onClick={() => void runNoteDraft()}
                  >
                    AI 起草笔记
                  </button>
                </div>
              </div>
            </details>
          )}
          {projectOpen && (
            <div className="mb-2 flex flex-wrap items-center gap-1">
              {QUICK_ACTIONS.map((a) => (
                <button
                  key={a.label}
                  className={`rf-quick-action${pickedAction?.label === a.label ? " is-active" : ""}`}
                  title={a.title}
                  disabled={busy}
                  onClick={() => runQuickAction(a.build)}
                >
                  {a.label}
                </button>
              ))}
              <button
                className="rf-quick-action rf-quick-action-accent"
                title="对当前打开的 Markdown 论文做六维证明体检，结果进入 AI 提案箱审阅"
                disabled={busy}
                onClick={() => void runProofAudit()}
              >
                证明体检
              </button>
              <button
                className="rf-quick-action notion-ai-save-trigger"
                title="把这一轮回答保存到笔记库；选区类动作可写入当前文档的 AI 批注"
                disabled={busy || messages.length === 0}
                onClick={requestSave}
              >
                保存到笔记
              </button>
            </div>
          )}
          {status && !busy && (
            <p className="notion-ai-status" role="status">
              {status}
            </p>
          )}
          {saveConfirm && (
            <div className="notion-ai-save-confirm" role="alertdialog" aria-label="确认保存">
              <p>
                {saveConfirm.kind === "document"
                  ? <>保存到文档 AI 批注源 <code>{docAiNotesRel(saveConfirm.doc.rel)}</code>？（含 {evidenceRefCount([...messages].reverse().find((m) => m.role === "assistant")?.text ?? "")} 处证据引用）</>
                  : <>保存到笔记库的 <code>ai-chats/</code> 对话存档？</>}
              </p>
              <div className="flex gap-1.5">
                <button className="btn-primary px-2.5 py-1 text-[12px]" onClick={() => void confirmSave()}>
                  确认保存
                </button>
                <button className="btn-ghost px-2.5 py-1 text-[12px]" onClick={() => setSaveConfirm(null)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {pickedAction && (
            <div className="notion-ai-chip-row">
              <span className="notion-ai-chip-label">动作</span>
              <span className="notion-ai-action-chip" title={pickedAction.prefix}>
                {pickedAction.label}
              </span>
              <button
                className="notion-ai-chip-x"
                aria-label="取消动作"
                title="取消动作"
                onClick={() => setPickedAction(null)}
              >
                ×
              </button>
            </div>
          )}
          {contextRefs.length > 0 && (
            <div className="notion-ai-chip-row">
              <span className="notion-ai-chip-label">上下文</span>
              {contextRefs.map((c) => (
                <span key={c.rel} className="notion-ai-context-chip" title={c.rel}>
                  @{c.name}
                  <button
                    className="notion-ai-chip-x"
                    aria-label={`移除上下文 ${c.name}`}
                    title="移除此文件"
                    onClick={() => setContextRefs((refs) => refs.filter((r) => r.rel !== c.rel))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {voiceActive && (
            <div className={`notion-ai-voice-status notion-ai-voice-status-${voicePhase}`} role="status" aria-live="polite">
              <span className="notion-ai-voice-pulse" aria-hidden />
              <span>{voiceStatusText}</span>
            </div>
          )}
          <div className="notion-ai-composer">
            {slashOptions.length > 0 && (
              <div className="notion-ai-suggestion-menu" role="listbox" aria-label="斜杠命令">
                {slashOptions.map((option, i) => (
                  <button
                    key={option.label}
                    type="button"
                    role="option"
                    aria-selected={i === slashIndex}
                    className={`notion-ai-suggestion${i === slashIndex ? " is-active" : ""}`}
                    onMouseEnter={() => setSlashIndex(i)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      chooseSlash(i);
                    }}
                  >
                    <span className="notion-ai-suggestion-label">/{option.label}</span>
                    <span className="notion-ai-suggestion-hint">{option.hint}</span>
                  </button>
                ))}
              </div>
            )}
            {mentionOptions.length > 0 && (
              <div className="notion-ai-suggestion-menu" role="listbox" aria-label="文件上下文">
                {mentionOptions.map((f, i) => (
                  <button
                    key={f.rel}
                    type="button"
                    role="option"
                    aria-selected={i === mentionIndex}
                    className={`notion-ai-suggestion${i === mentionIndex ? " is-active" : ""}`}
                    onMouseEnter={() => setMentionIndex(i)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      addContextFile(f);
                    }}
                  >
                    <span className="notion-ai-suggestion-label">@{f.name}</span>
                    <span className="notion-ai-suggestion-hint">{f.rel}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex items-end gap-2">
              <textarea
                ref={inputRef}
                rows={1}
                className="native-field notion-ai-input min-w-0 flex-1 resize-none px-3 py-2 text-[13px]"
                placeholder={
                  busy
                    ? "助理正在工作…"
                    : pickedAction
                      ? `为「${pickedAction.label}」补充问题（可留空），Enter 发送`
                      : "向 AI 提问… 输入 / 选动作，@ 添加文件上下文"
                }
                aria-label="向 AI 助理提问"
                value={input}
                disabled={busy}
                readOnly={voicePhase === "authorizing" || voicePhase === "recording" || voicePhase === "stopping"}
                onPointerDown={(e) => startVoicePress(e, true)}
                onChange={(e) => {
                  const value = e.target.value;
                  setInput(value);
                  setSlashDismissed(false);
                  setSlashIndex(0);
                  setMention(mentionAt(value, e.target.selectionStart ?? value.length));
                  setMentionIndex(0);
                }}
                onSelect={(e) => {
                  const el = e.currentTarget;
                  setMention(mentionAt(el.value, el.selectionStart ?? el.value.length));
                }}
                onKeyDown={(e) => {
                  if (mentionOptions.length > 0) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const dir = e.key === "ArrowDown" ? 1 : -1;
                      setMentionIndex((i) => (i + dir + mentionOptions.length) % mentionOptions.length);
                      return;
                    }
                    if (e.key === "Enter" || e.key === "Tab") {
                      e.preventDefault();
                      addContextFile(mentionOptions[mentionIndex] ?? mentionOptions[0]);
                      return;
                    }
                  }
                  if (slashOptions.length > 0) {
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const dir = e.key === "ArrowDown" ? 1 : -1;
                      setSlashIndex((i) => (i + dir + slashOptions.length) % slashOptions.length);
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      chooseSlash(slashIndex);
                      return;
                    }
                  }
                  if (e.key === "Escape" && (mention || slashQuery !== null)) {
                    e.preventDefault();
                    setMention(null);
                    setSlashDismissed(true);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    if ((e.nativeEvent as KeyboardEvent).isComposing) return;
                    e.preventDefault();
                    send();
                  }
                }}
              />
              <button
                type="button"
                className={`notion-ai-voice-btn${voiceActive ? " is-active" : ""}`}
                onPointerDown={(e) => startVoicePress(e, false)}
                disabled={busy || !projectOpen}
                aria-label="按住说话"
                aria-pressed={voiceActive}
                title="按住说话（松开结束，上滑取消）"
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0" />
                  <path d="M12 18v3" />
                </svg>
              </button>
              <button
                className="btn-primary flex h-8 w-8 shrink-0 items-center justify-center"
                onClick={send}
                disabled={busy || !projectOpen || voiceActive || (!input.trim() && !pickedAction)}
                title="发送 (Enter)"
                aria-label="发送"
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="m22 2-7 20-4-9-9-4z" />
                  <path d="M22 2 11 13" />
                </svg>
              </button>
            </div>
          </div>
          <p className="notion-ai-composer-hint">Enter 发送 · Shift+Enter 换行 · / 选动作 · @ 添加文件上下文 · 按住输入框/麦克风说话</p>
        </div>
      </section>
      {CORNERS.map((corner) => (
        <div
          key={corner}
          className={`notion-ai-popover-handle notion-ai-popover-handle-${corner}`}
          role="separator"
          aria-label={CORNER_LABELS[corner]}
          title="拖动调整问 AI 窗口大小"
          onPointerDown={(event) => startPopoverResize(corner, event)}
        />
      ))}
    </div>
  );
}
