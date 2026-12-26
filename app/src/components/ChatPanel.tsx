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
  chatExportMarkdown,
  isTauri,
  loadLlmConfig,
  noteDraft,
  noteTemplates,
  proofAudit,
  type AgentPendingAction,
  type NoteTemplate,
} from "../lib/bridge";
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
    if (!href || /^(?:[a-z]+:|\/\/|#)/i.test(href)) return;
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

export default function ChatPanel({ root, projectOpen, open, onClose, focusSignal, getActiveDoc }: { root: string; projectOpen: boolean; open: boolean; onClose: () => void; /** v0.11.94：外部「问 AI」入口的信号——递增时展开并聚焦输入框 */ focusSignal: number; /** v0.11.94：读取编辑器当前文档（供「总结当前文档」快捷指令） */ getActiveDoc?: () => { rel: string; name: string } | null }) {
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [mode, setMode] = useState<ApprovalMode>(loadMode);
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState("");
  const [reasoning, setReasoning] = useState("");
  const [showReasoning, setShowReasoning] = useState(false); // 默认折叠思考过程
  const [status, setStatus] = useState<string | null>(null);
  const [noteTpls, setNoteTpls] = useState<NoteTemplate[]>([]);
  const [noteKind, setNoteKind] = useState<NoteTemplate["kind"]>("concept");
  const [pending, setPending] = useState<AgentPendingAction[] | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [note, setNote] = useState("");
  const [popoverRect, setPopoverRect] = useState<PopoverRect | null>(null);
  const [popoverPlacement, setPopoverPlacement] = useState<PopoverPlacement>("above");
  const popoverAnchorRef = useRef<PopoverAnchor | null>(null);
  const popoverBoundsRef = useRef<PopoverBounds | null>(null);
  const popoverSizeRef = useRef({ width: ASK_POPOVER_W, height: ASK_POPOVER_H });
  // 打开期间用户拖动过气泡后，后续窗口尺寸变化只把它钳制在新边界内，不再拉回按钮上方。
  const popoverMovedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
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
      window.setTimeout(() => inputRef.current?.focus(), 80);
    };
    window.addEventListener("rf-ask-ai", onAskAi);
    return () => window.removeEventListener("rf-ask-ai", onAskAi);
  }, []);

  const append = useCallback((role: ChatMsg["role"], text: string) => {
    setMessages((m) => {
      const next = [...m, { role, text }];
      messagesRef.current = next;
      return next;
    });
  }, []);

  /** v0.11.65：导出当前对话为纯 Markdown 存档（ai-chats/，同一会话覆盖同一文件） */
  const exportChat = useCallback(() => {
    if (!isTauri || !root || messagesRef.current.length === 0) return;
    const msgs = messagesRef.current.filter((m) => m.role !== "sys");
    if (msgs.length === 0) return;
    void chatExportMarkdown(
      root,
      chatTitleRef.current,
      msgs.map((m) => ({ role: m.role, content: m.text })),
    )
      .then((rel) => setStatus(`已存为 Markdown：${rel}`))
      .catch((e) => setStatus(`导出失败：${e instanceof Error ? e.message : String(e)}`));
  }, [root]);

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
            // v0.11.65：一轮完整回答落定（无待审批）→ 自动存纯 Markdown 存档
            const snapshot = messagesRef.current.filter((m) => m.role !== "sys");
            if (snapshot.length > 0) {
              void chatExportMarkdown(
                root,
                chatTitleRef.current,
                snapshot.map((m) => ({ role: m.role, content: m.text })),
              ).catch(() => {});
            }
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
    if (messagesRef.current.length === 0) chatTitleRef.current = text.slice(0, 20);
    append("user", text);
    void runAgent({ message: text });
  };

  // v0.11.94：快捷指令——AI 按钮独立出来后的一键入口（填入输入框，可改后再发）
  const QUICK_ACTIONS: { label: string; title: string; build: () => string | null }[] = [
    {
      label: "项目问答",
      title: "基于整个项目库的资料问答",
      build: () => "请基于本项目库中的资料回答：",
    },
    {
      label: "解释选中",
      title: "解释编辑器中选中的内容（先在正文里选中文字/公式）",
      build: () => {
        const sel = window.getSelection()?.toString().trim();
        if (!sel) return null;
        return `请解释以下内容（给出直觉解释与必要的严格定义）：\n\n${sel}`;
      },
    },
    {
      label: "润色选中",
      title: "润色编辑器中选中的文字（保持语义与记号不变）",
      build: () => {
        const sel = window.getSelection()?.toString().trim();
        if (!sel) return null;
        return `请润色以下文字（保持数学记号与引用标记不变，只改进表达）：\n\n${sel}`;
      },
    },
    {
      label: "总结当前文档",
      title: "概括编辑器当前打开的文档",
      build: () => {
        const doc = getActiveDoc?.();
        if (!doc) return null;
        return `请阅读项目中的 ${doc.rel} 并给出结构化摘要（主题、主要结果、关键定义/定理）。`;
      },
    },
    {
      label: "头脑风暴",
      title: "围绕当前课题头脑风暴研究思路",
      build: () => "请阅读项目库背景，帮我头脑风暴：这个课题可以有哪些切入点和后续方向？",
    },
  ];

  const runQuickAction = (build: () => string | null) => {
    const text = build();
    if (!text) {
      setStatus("请先选中正文内容，或先打开一个文档");
      return;
    }
    setInput(text);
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
    if (busy) return;
    setMessages([]);
    messagesRef.current = [];
    chatTitleRef.current = "AI 对话";
    setStream("");
    setStatus(null);
    setPending(null);
    agentStateRef.current = null;
  };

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
          <div
            className="notion-ai-popover-drag"
            onPointerDown={startPopoverMove}
            title="按住拖动，移动气泡"
          >
            <span className="text-[13px] font-semibold" style={{ color: "var(--ink)" }}>问 AI</span>
          </div>
          <div className="ml-auto flex items-center gap-1">
            <select
              className="native-field cursor-pointer px-2 py-1 text-[11px] outline-none"
              style={{ color: mode === "yolo" ? "var(--accent)" : "var(--ink-secondary)" }}
              value={mode}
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
            <button className="icon-button" onClick={exportChat} disabled={busy || messages.length === 0} title="存为 Markdown（ai-chats/，每轮回答后自动保存）" aria-label="存为 Markdown">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
                <path d="M14 2v6h6" />
                <path d="M12 18v-6" />
                <path d="m9 15 3 3 3-3" />
              </svg>
            </button>
            <button className="icon-button" onClick={clearChat} disabled={busy} title="清空对话" aria-label="清空对话">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" x2="10" y1="11" y2="17" />
                <line x1="14" x2="14" y1="11" y2="17" />
              </svg>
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
                style={{ background: "color-mix(in oklab, var(--accent) 12%, transparent)", color: "var(--accent)" }}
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
                  style={{ background: "color-mix(in srgb, var(--accent) 16%, transparent)", color: "var(--ink)" }}
                >
                  {/* v0.11.85：用户气泡同样走 Markdown/KaTeX 渲染，粘贴的 $...$ / $$...$$ 公式直接成稿 */}
                  <MarkdownView md={m.text} root={root} />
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
          {/* v0.11.94：快捷指令条——AI 独立入口的一键操作 */}
          {projectOpen && (
            <div className="mb-2 flex flex-wrap gap-1">
              {QUICK_ACTIONS.map((a) => (
                <button
                  key={a.label}
                  className="rounded-full border px-2 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
                  title={a.title}
                  disabled={busy}
                  onClick={() => runQuickAction(a.build)}
                >
                  {a.label}
                </button>
              ))}
              <button
                className="rounded-full border px-2 py-0.5 text-[11px]"
                style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                title="对当前打开的 Markdown 论文做六维证明体检，结果进入 AI 提案箱审阅"
                disabled={busy}
                onClick={() => void runProofAudit()}
              >
                证明体检
              </button>
            </div>
          )}
          {projectOpen && (
            <div className="mb-2 flex items-center gap-1">
              <select
                aria-label="研究笔记模板"
                className="native-field min-w-0 flex-1 px-2 py-1 text-[11px]"
                value={noteKind}
                disabled={busy || noteTpls.length === 0}
                title={
                  noteTpls.find((t) => t.kind === noteKind)?.guidance ??
                  "选择研究笔记模板"
                }
                onChange={(e) => setNoteKind(e.target.value as NoteTemplate["kind"])}
              >
                {noteTpls.map((t) => (
                  <option key={t.kind} value={t.kind}>
                    {t.label}
                  </option>
                ))}
              </select>
              <button
                className="rounded-full border px-2 py-0.5 text-[11px]"
                style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                title="AI 按所选模板起草研究笔记，生成草稿提案；接受前不写入"
                disabled={busy || noteTpls.length === 0}
                onClick={() => void runNoteDraft()}
              >
                AI 起草笔记
              </button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              ref={inputRef}
              className="native-field min-w-0 flex-1 px-3 py-2 text-[13px]"
              placeholder={busy ? "助理正在工作…" : "向 AI 助理提问…"}
              aria-label="向 AI 助理提问"
              value={input}
              disabled={busy}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") send();
              }}
            />
            <button
              className="btn-primary flex h-8 w-8 shrink-0 items-center justify-center"
              onClick={send}
              disabled={busy || !projectOpen}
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
