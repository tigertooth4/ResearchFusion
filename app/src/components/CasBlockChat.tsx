// CAS 卡片底部「临时 AI 对话」（对标 TinyTalk BlockChat）：折叠态显示模型标签 + 对话按钮，
// 展开态在卡片内原位问答，上下文为该块代码 + 最近运行输出。状态按稳定块键持久化（casChat），
// 跨重注水/切视图保活；块删除时随 casBlocks.cleanupKey 清理。回答走 Markdown/KaTeX 渲染。
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCasState, subscribeCas } from "../lib/casBlocks";
import { closeChat, getChat, sendChat, subscribeChat, toggleChat, type ChatMsg } from "../lib/casChat";
import { loadLlmConfig } from "../lib/bridge";
import { hydrateImages, normalizeEscapedLatex, renderMdHtml } from "../lib/markdownRender";

interface Props {
  blockKey: string;
  root: string;
  rel: string;
  lang: string;
  code: string;
}

const PROVIDER_HINTS: [string, string][] = [
  ["deepseek", "DeepSeek"],
  ["openai", "OpenAI"],
  ["moonshot", "Moonshot"],
  ["bigmodel", "智谱"],
  ["dashscope", "通义"],
  ["siliconflow", "SiliconFlow"],
  ["anthropic", "Anthropic"],
  ["generativelanguage", "Google"],
  ["localhost", "本地"],
  ["127.0.0.1", "本地"],
];

/** 模型标签：能从 Base URL 认出厂商时显示「厂商 · 模型」，否则只显示模型名（对标 TinyTalk）。 */
function modelLabel(): string {
  const cfg = loadLlmConfig();
  if (!cfg) return "未配置 LLM";
  let host = cfg.baseUrl;
  try {
    host = new URL(cfg.baseUrl).hostname;
  } catch {
    /* 非标准 URL 时直接用原始串匹配 */
  }
  const lower = host.toLowerCase();
  const name = PROVIDER_HINTS.find(([k]) => lower.includes(k))?.[1];
  return name ? `${name} · ${cfg.model}` : cfg.model;
}

/** 回答 Markdown 渲染（KaTeX 公式 + 项目图片注水），与 AI 助理面板同源。 */
function MdView({ md, root }: { md: string; root: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => renderMdHtml(normalizeEscapedLatex(md)), [md]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = html;
    void hydrateImages(el, root, "");
  }, [html, root]);
  // eslint-disable-next-line react/no-danger
  return <div ref={ref} className="cas-chat-md" />;
}

function Message({ m, root }: { m: ChatMsg; root: string }) {
  if (m.role === "user") {
    return (
      <div className="cas-chat-msg cas-chat-msg-user">
        <span className="cas-chat-bubble">{m.text}</span>
      </div>
    );
  }
  if (m.role === "sys") {
    return <p className="cas-chat-msg cas-chat-msg-sys">{m.text}</p>;
  }
  return (
    <div className="cas-chat-msg cas-chat-msg-ai">
      <MdView md={m.text} root={root} />
    </div>
  );
}

export function CasBlockChat({ blockKey, root, lang, code }: Props) {
  const subscribe = useCallback((cb: () => void) => subscribeChat(blockKey, cb), [blockKey]);
  const snapshot = useCallback(() => getChat(blockKey), [blockKey]);
  const chat = useSyncExternalStore(subscribe, snapshot);
  const casSub = useCallback((cb: () => void) => subscribeCas(blockKey, cb), [blockKey]);
  const casSnap = useCallback(() => getCasState(blockKey), [blockKey]);
  const casState = useSyncExternalStore(casSub, casSnap);

  const [input, setInput] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // 预览面是 contenteditable：点按钮不能夺焦触发 blur 回写重渲染（输入框本身需要聚焦，不拦截）。
  const swallow = useCallback((e: React.MouseEvent) => e.preventDefault(), []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.messages, chat.busy, chat.open]);

  useEffect(() => {
    if (!chat.open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 50);
    return () => window.clearTimeout(t);
  }, [chat.open]);

  const send = () => {
    const t = input.trim();
    if (!t || chat.busy) return;
    setInput("");
    void sendChat(blockKey, { lang, code, output: casState.text }, t);
  };

  const label = modelLabel();

  if (!chat.open) {
    return (
      <div className="cas-chat" contentEditable={false}>
        <div className="cas-chat-foot">
          <span className="cas-chat-model">{label}</span>
          <button
            type="button"
            className="cas-chat-toggle"
            onMouseDown={swallow}
            onClick={() => toggleChat(blockKey)}
            title="就这段代码与运行输出向 AI 提问"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            对话
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="cas-chat cas-chat-open" contentEditable={false}>
      <div className="cas-chat-head">
        <span className="cas-chat-model">{label}</span>
        <button
          type="button"
          className="cas-chat-collapse"
          onMouseDown={swallow}
          onClick={() => closeChat(blockKey)}
          title="收起对话"
          aria-label="收起对话"
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      <div className="cas-chat-msgs" ref={scrollRef} aria-live="polite">
        {chat.messages.length === 0 && !chat.busy && (
          <p className="cas-chat-empty">就这段代码及其运行输出向 AI 提问：解释含义、推导结果或排查错误。</p>
        )}
        {chat.messages.map((m, i) => (
          <Message key={i} m={m} root={root} />
        ))}
        {chat.busy && <p className="cas-chat-busy">AI 正在思考…</p>}
      </div>
      <div className="cas-chat-input">
        <input
          ref={inputRef}
          className="cas-chat-field"
          value={input}
          disabled={chat.busy}
          placeholder={chat.busy ? "AI 正在回答…" : "向 AI 提问…"}
          aria-label="向 AI 提问"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send();
          }}
        />
        <button
          type="button"
          className="cas-chat-send"
          onMouseDown={swallow}
          onClick={send}
          disabled={chat.busy || !input.trim()}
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
  );
}