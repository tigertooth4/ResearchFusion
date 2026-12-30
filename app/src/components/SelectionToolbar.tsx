import { useEffect, useState } from "react";
import { Highlighter } from "lucide-react";
import TablerIcon from "./TablerIcon";
import { HIGHLIGHT_COLORS } from "../lib/highlightColors";
import type { MdSelection } from "../lib/mdSelection";
import { tablerValue } from "../lib/projectAppearance";

/** 阅读器/文本编辑器选区快照：坐标是视口坐标（来自 Range.getBoundingClientRect）。 */
export interface SelectionInfo {
  quote: string;
  /** 论文/文档 slug，用于「引文 (slug#anchor)」 */
  slug: string;
  anchor: string;
  context: string;
  x: number;
  top: number;
  bottom: number;
  pageNo?: number;
  /** 语义选区；高亮/问 AI 用它（公式为完整 LaTeX，不是 DOM 文本）。 */
  md?: MdSelection;
}

interface Props {
  sel: SelectionInfo;
  onHighlight: (color: string) => void | Promise<void | boolean>;
  onAddNote: () => void | Promise<void | boolean>;
  onAskAi: () => void;
  onViewOriginal?: () => void;
  onClose: () => void;
}

/**
 * v0.13.0 Phase 1（2.1 段落操作条）：选区上方（视口不够时翻到下方）的浮动工具条。
 * 动作：划线 / 加笔记 / 问 AI / 复制引用 / 看原页；Esc 或点击空白关闭。
 */
export default function SelectionToolbar({
  sel,
  onHighlight,
  onAddNote,
  onAskAi,
  onViewOriginal,
  onClose,
}: Props) {
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    setBusy(null);
    setCopied(false);
    setMsg(null);
    setPaletteOpen(false);
  }, [sel.quote, sel.anchor, sel.pageNo]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (t?.closest("[data-rf-selection-toolbar]")) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [onClose]);

  const buttonCount = onViewOriginal ? 5 : 4;
  const W = buttonCount * 30 + 10;
  const H = 38;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const left = Math.max(8, Math.min(vw - W - 8, sel.x - W / 2));
  let top = sel.top - H - 8;
  if (top < 6) top = sel.bottom + 8;
  top = Math.max(6, Math.min(vh - H - 8, top));
  const paletteW = HIGHLIGHT_COLORS.length * 24 + (HIGHLIGHT_COLORS.length - 1) * 6 + 16;
  const paletteLeft = Math.max(8, Math.min(vw - paletteW - 8, left + 4));
  const paletteTop = top + H + 8 + 38 <= vh - 8
    ? top + H + 8
    : Math.max(8, top - 38 - 8);

  const run = async (name: string, fn: () => void | Promise<void | boolean>) => {
    if (busy) return;
    setBusy(name);
    setMsg(null);
    try {
      const acted = await fn();
      if (acted === false) {
        setBusy(null);
        return;
      }
      setMsg(name === "highlight" ? "✓ 已高亮" : name === "note" ? "✓ 已写入笔记" : "✓");
      window.setTimeout(onClose, name === "highlight" || name === "note" ? 550 : 0);
    } catch (e) {
      setBusy(null);
      setMsg(`失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div
      data-rf-selection-toolbar
      className="rf-selection-toolbar"
      style={{
        position: "fixed",
        left,
        top,
        zIndex: 1300,
        display: "flex",
        alignItems: "center",
        gap: 2,
        width: W,
        height: H,
        padding: "0 4px",
        background: "var(--paper, #fbf7ec)",
        border: "1px solid var(--line, #d8d1bf)",
        borderRadius: 10,
        boxShadow: "0 6px 24px rgba(60,48,20,0.18), 0 1px 3px rgba(0,0,0,0.12)",
        color: "var(--ink, #3c3324)",
        fontSize: 12,
        userSelect: "none",
      }}
      onMouseDown={(e) => e.preventDefault()}
      role="toolbar"
      aria-label="选区操作"
    >
      <button
        type="button"
        className="rf-seltb-btn rf-seltb-icon"
        aria-label="高亮"
        aria-expanded={paletteOpen}
        aria-haspopup="true"
        disabled={!!busy}
        title="选择高亮颜色"
        onClick={() => {
          if (busy) return;
          setMsg(null);
          setPaletteOpen((open) => !open);
        }}
      >
        {busy === "highlight" ? "…" : <Highlighter size={17} strokeWidth={1.75} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="rf-seltb-btn rf-seltb-icon"
        aria-label="加笔记"
        disabled={!!busy}
        title="直接向阅读笔记追加引用块与评注"
        onClick={() => void run("note", onAddNote)}
      >
        {busy === "note" ? "…" : <TablerIcon icon={tablerValue("pencil-plus")} size={17} />}
      </button>
      <button
        type="button"
        className="rf-seltb-btn rf-seltb-icon"
        aria-label="问 AI"
        disabled={!!busy}
        title="打开 AI 对话并带上当前段落上下文"
        onClick={() => {
          onAskAi();
          onClose();
        }}
      >
        <TablerIcon icon={tablerValue("sparkles")} size={17} />
      </button>
      <button
        type="button"
        className="rf-seltb-btn rf-seltb-icon"
        aria-label="复制引用"
        disabled={!!busy}
        title="复制「引文 (slug#anchor)」"
        onClick={async () => {
          try {
            await copyToClipboard(citeLine(sel.quote, sel.slug, sel.anchor));
            setCopied(true);
            setMsg("✓ 已复制");
            window.setTimeout(onClose, 700);
          } catch (e) {
            setCopied(false);
            setMsg(`复制失败：${e instanceof Error ? e.message : String(e)}`);
          }
        }}
      >
        {copied ? (
          <TablerIcon icon={tablerValue("check")} size={17} />
        ) : (
          <TablerIcon icon={tablerValue("copy")} size={17} />
        )}
      </button>
      {onViewOriginal && (
        <button
          type="button"
          className="rf-seltb-btn rf-seltb-icon"
          aria-label="看原页"
          disabled={!!busy}
          title="翻到原页并滚动到锚点"
          onClick={() => {
            onViewOriginal();
            onClose();
          }}
        >
          <TablerIcon icon={tablerValue("file-stack")} size={17} />
        </button>
      )}
      {msg && (
        <div
          style={{
            position: "absolute",
            left: 8,
            top: -6,
            transform: "translateY(-100%)",
            padding: "3px 7px",
            borderRadius: 6,
            background: msg.startsWith("失败") || msg.startsWith("复制失败") ? "#7f1d1d" : "#3c3324",
            color: "#fffdf5",
            fontSize: 11,
            whiteSpace: "nowrap",
            maxWidth: 320,
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {msg}
        </div>
      )}
      {paletteOpen && (
        <div
          data-rf-highlight-palette
          className="rf-highlight-palette"
          role="group"
          aria-label="高亮颜色"
          style={{ position: "fixed", left: paletteLeft, top: paletteTop, zIndex: 1310 }}
        >
          {HIGHLIGHT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              className="rf-highlight-swatch"
              data-rf-highlight-color={c.id}
              aria-label={`${c.name}高亮颜色`}
              title={c.name}
              style={{ backgroundColor: c.value }}
              disabled={!!busy}
              onClick={() => {
                setPaletteOpen(false);
                void run("highlight", () => onHighlight(c.value));
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/** 供阅读器/编辑器统一生成「引文 (slug#anchor)」文本；不依赖 DOM 选择。 */
export function citeLine(quote: string, slug: string, anchor: string): string {
  const clean = quote.replace(/[ \t]+\n/g, "\n").trim();
  return `${clean} (${slug}#${anchor})`;
}
