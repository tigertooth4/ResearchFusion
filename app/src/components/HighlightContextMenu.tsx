import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { applyHighlights, loadHighlights, removeHighlight, setHighlightColor } from "../lib/fusion";
import { HIGHLIGHT_COLORS, highlightColorFor } from "../lib/highlightColors";
import { mdHighlightAtPoint, setMdHighlightOverlay } from "../lib/highlightOverlay";

interface Props {
  root: string;
  rel: string;
  /** 返回可能包含高亮 mark 的容器（阅读页、编辑器预览）。 */
  containers: () => Array<HTMLElement | null>;
  /** 阅读器滚动容器：overlay 高亮按坐标命中，并在换色/取消后重绘。 */
  overlayRoot?: () => HTMLElement | null;
  onInfo?: (message: string) => void;
}

interface MenuState {
  left: number;
  top: number;
  quote: string;
  color: string;
}

const MENU_W = 8 * 24 + 7 * 6 + 16;
const MENU_H = 40;

/**
 * 高亮区域上的右键色板（macOS / WKWebView 桌面端；iPhone/iPad 使用 mobile-entry 的 tap 色板）。
 * 当前颜色按 nearest 匹配为选中；点当前色 = 取消高亮，点其它色 = 就地换色。
 */
export default function HighlightContextMenu({ root, rel, containers, overlayRoot, onInfo }: Props) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [busy, setBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMenu(null);
  }, [root, rel]);

  useEffect(() => {
    const onContext = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const mark = target?.closest("mark.rf-hl") as HTMLElement | null;
      let quote = "";
      let color = "";
      if (mark && containers().some((el) => el?.contains(mark))) {
        quote = (mark.dataset.hlQuote ?? mark.textContent ?? "").trim();
        color = mark.dataset.hlColor ?? "";
      } else {
        if (!overlayRoot) return;
        const hit = mdHighlightAtPoint(event.clientX, event.clientY);
        if (!hit) return;
        quote = hit.quote;
        color = hit.color;
      }
      if (!quote) return;
      event.preventDefault();
      event.stopPropagation();
      const left = Math.max(8, Math.min(window.innerWidth - MENU_W - 8, event.clientX - MENU_W / 2));
      const below = event.clientY + 12;
      const top = below + MENU_H <= window.innerHeight - 8 ? below : Math.max(8, event.clientY - MENU_H - 12);
      setMenu({ left, top, quote, color });
    };
    document.addEventListener("contextmenu", onContext, true);
    return () => document.removeEventListener("contextmenu", onContext, true);
  }, [containers]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && menuRef.current?.contains(target)) return;
      setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    const onScroll = () => setMenu(null);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [menu]);

  const pick = async (color: string, active: boolean) => {
    if (busy || !menu) return;
    setBusy(true);
    try {
      if (active) await removeHighlight(root, rel, menu.quote);
      else await setHighlightColor(root, rel, menu.quote, color);
      const highlights = await loadHighlights(root, rel);
      for (const el of containers()) {
        if (el?.isConnected) applyHighlights(el, highlights);
      }
      if (overlayRoot) setMdHighlightOverlay(overlayRoot(), highlights);
      onInfo?.(active ? "已取消高亮" : "已更换高亮颜色");
      setMenu(null);
    } catch (error) {
      onInfo?.(`换色失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!menu) return null;
  const activeId = highlightColorFor(menu.color).id;
  return createPortal(
    <div
      ref={menuRef}
      className="rf-highlight-palette rf-highlight-context"
      data-rf-highlight-context
      role="toolbar"
      aria-label="高亮颜色"
      style={{ position: "fixed", left: menu.left, top: menu.top, zIndex: 1310, display: "flex" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {HIGHLIGHT_COLORS.map((c) => {
        const active = activeId === c.id;
        return (
          <button
            key={c.id}
            type="button"
            className="rf-highlight-swatch"
            data-rf-highlight-color={c.id}
            aria-label={`${c.name}高亮颜色`}
            aria-pressed={active}
            title={active ? `${c.name} · 再次点击取消高亮` : c.name}
            style={{ backgroundColor: c.value }}
            disabled={busy}
            onClick={() => void pick(c.value, active)}
          />
        );
      })}
    </div>,
    document.body,
  );
}
