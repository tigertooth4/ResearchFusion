// CAS 代码块「临时 AI 对话」状态层：按稳定块键持久化 open/messages/busy，跨重注水/切视图保活。
// 与执行状态（casBlocks）分离：对话只读 getCasState 的输出文本作上下文，不反向影响执行。
// 块删除/切标签时由 casBlocks.cleanupKey 调 disposeChat 清理，避免向已删除块复活对话。
import { casBlockChat, loadLlmConfig } from "./bridge";

export interface ChatMsg {
  role: "user" | "assistant" | "sys";
  text: string;
}

export interface CasChatState {
  open: boolean;
  busy: boolean;
  messages: ChatMsg[];
}

const EMPTY: CasChatState = { open: false, busy: false, messages: [] };
const chats = new Map<string, CasChatState>();
const listeners = new Map<string, Set<() => void>>();

export function getChat(key: string): CasChatState {
  return chats.get(key) ?? EMPTY;
}

function setChat(key: string, s: CasChatState): void {
  chats.set(key, s);
  const set = listeners.get(key);
  if (set) for (const fn of set) fn();
}

export function subscribeChat(key: string, cb: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(cb);
  return () => {
    const s = listeners.get(key);
    if (!s) return;
    s.delete(cb);
    if (s.size === 0) listeners.delete(key);
  };
}

export function toggleChat(key: string): void {
  const c = getChat(key);
  setChat(key, { ...c, open: !c.open });
}

export function closeChat(key: string): void {
  const c = getChat(key);
  if (c.open) setChat(key, { ...c, open: false });
}

/** 块删除/切标签清理：释放对话状态与订阅。 */
export function disposeChat(key: string): void {
  chats.delete(key);
  listeners.delete(key);
}

export interface ChatContext {
  lang: string;
  code: string;
  output: string;
}

/** 发送一条提问：未配置 LLM 时就地提示；忙时忽略。回答/错误追加进同一块对话。 */
export async function sendChat(key: string, ctx: ChatContext, question: string): Promise<void> {
  const q = question.trim();
  if (!q) return;
  const c = getChat(key);
  if (c.busy) return;
  const cfg = loadLlmConfig();
  if (!cfg) {
    setChat(key, {
      ...c,
      messages: [
        ...c.messages,
        { role: "user", text: q },
        { role: "sys", text: "请先在 设置（⌘,）→ 通用 填写 LLM Base URL / API Key / 模型后再使用块内对话。" },
      ],
    });
    return;
  }
  const history = c.messages
    .filter((m) => m.role !== "sys")
    .map((m) => ({ role: m.role, content: m.text }));
  setChat(key, { ...c, busy: true, messages: [...c.messages, { role: "user", text: q }] });
  try {
    const answer = await casBlockChat({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      lang: ctx.lang,
      code: ctx.code,
      output: ctx.output,
      history,
      question: q,
    });
    const cur = getChat(key);
    setChat(key, { ...cur, busy: false, messages: [...cur.messages, { role: "assistant", text: answer }] });
  } catch (e) {
    const cur = getChat(key);
    setChat(key, {
      ...cur,
      busy: false,
      messages: [...cur.messages, { role: "sys", text: `对话出错：${e instanceof Error ? e.message : String(e)}` }],
    });
  }
}