// 新式高亮的绘制层：不向正文插 <mark>，按 locator 还原 Range 后把 client rects 画成
// 多个背景块。这样跨 KaTeX、跨行内标签的选区不会拆碎公式，也不会破坏 DOM 结构。

import type { FusionQuote } from "./fusion";
import { rangeFromLocator } from "./mdSelection";

let activeRoot: HTMLElement | null = null;
let activeHighlights: FusionQuote[] = [];
let layer: HTMLDivElement | null = null;
let scheduled = 0;
let listening = false;
let resizeObserver: ResizeObserver | null = null;

function ensureLayer(): HTMLDivElement | null {
  if (typeof document === "undefined") return null;
  if (layer?.isConnected) return layer;
  layer = document.createElement("div");
  layer.className = "rf-hl-overlay";
  layer.setAttribute("aria-hidden", "true");
  document.body.appendChild(layer);
  return layer;
}

function ensureListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  // scroll 不冒泡，但捕获阶段能在任何滚动容器（阅读区）上收到。
  window.addEventListener("scroll", schedulePaint, true);
  window.addEventListener("resize", schedulePaint);
}

function schedulePaint() {
  if (scheduled || !activeRoot) return;
  scheduled = window.requestAnimationFrame(() => {
    scheduled = 0;
    paint();
  });
}

function intersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
) {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

function mergedRects(
  rects: DOMRect[],
  clip: { left: number; top: number; right: number; bottom: number },
): Array<{ left: number; top: number; width: number; height: number }> {
  const clipped = rects
    .map((r) => intersect(r, clip))
    .filter((r) => r.right - r.left > 0.5 && r.bottom - r.top > 0.5)
    .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: typeof clipped = [];
  for (const r of clipped) {
    // Range.getClientRects() returns a separate rect for every inline box in
    // a line (notably each piece of KaTeX).  If only overlapping rects are
    // joined, a highlighted sentence still has holes at every formula.  A
    // highlight is a line background, so join *every* piece on the same
    // visual line: from the leftmost text/fragment to the rightmost one.
    const prev = [...merged].reverse().find((m) => {
      const overlap = Math.min(m.bottom, r.bottom) - Math.max(m.top, r.top);
      return overlap >= Math.min(m.bottom - m.top, r.bottom - r.top) * 0.55;
    });
    if (prev) {
      prev.right = Math.max(prev.right, r.right);
      prev.left = Math.min(prev.left, r.left);
      prev.top = Math.min(prev.top, r.top);
      prev.bottom = Math.max(prev.bottom, r.bottom);
      continue;
    }
    merged.push({ ...r });
  }
  return merged.map((r) => ({ left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top }));
}

function paint() {
  if (!layer) return;
  layer.replaceChildren();
  if (!activeRoot || !activeRoot.isConnected) return;
  const rootClip = activeRoot.getBoundingClientRect();
  // 移动端 #paper-host 是整篇长文（不是滚动容器）：必须再裁到可视窗口，避免滚动后
  // 的 rect 画到 sticky 工具栏 / 视口外面。
  const clip = {
    left: Math.max(rootClip.left, 0),
    top: Math.max(rootClip.top, 0),
    right: Math.min(rootClip.right, window.innerWidth),
    bottom: Math.min(rootClip.bottom, window.innerHeight),
  };
  if (clip.right <= clip.left || clip.bottom <= clip.top) return;

  activeHighlights.forEach((h, index) => {
    if (!h?.locator) return;
    const range = rangeFromLocator(activeRoot!, h.locator);
    if (!range) return;
    for (const r of mergedRects(Array.from(range.getClientRects()), clip)) {
      const seg = document.createElement("div");
      seg.className = "rf-hl-overlay-seg";
      seg.dataset.rfHlIndex = String(index);
      seg.style.left = `${r.left}px`;
      seg.style.top = `${r.top}px`;
      seg.style.width = `${r.width}px`;
      seg.style.height = `${r.height}px`;
      seg.style.backgroundColor = h.color;
      layer!.appendChild(seg);
    }
  });
}

/** 阅读器渲染后调用；root 是滚动容器（坐标用 client rects，故层是 fixed）。 */
export function setMdHighlightOverlay(root: HTMLElement | null, highlights: FusionQuote[]): void {
  activeRoot = root;
  activeHighlights = highlights;
  if (!root) {
    clearMdHighlightOverlay();
    return;
  }
  ensureLayer();
  ensureListeners();
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver?.disconnect();
    resizeObserver = new ResizeObserver(schedulePaint);
    resizeObserver.observe(root);
  }
  schedulePaint();
}

export function clearMdHighlightOverlay(root?: HTMLElement | null): void {
  if (root && activeRoot !== root) return;
  if (scheduled) window.cancelAnimationFrame(scheduled);
  scheduled = 0;
  activeRoot = null;
  activeHighlights = [];
  resizeObserver?.disconnect();
  resizeObserver = null;
  layer?.remove();
  layer = null;
}

/** 右键 / iOS 点按命中：overlay pointer-events:none，只能按坐标查 rect。 */
export function mdHighlightAtPoint(x: number, y: number): FusionQuote | null {
  if (!layer) return null;
  const segs = Array.from(layer.querySelectorAll<HTMLElement>(".rf-hl-overlay-seg"));
  for (let i = segs.length - 1; i >= 0; i--) {
    const r = segs[i].getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      const index = Number(segs[i].dataset.rfHlIndex);
      if (Number.isFinite(index)) return activeHighlights[index] ?? null;
    }
  }
  return null;
}

/** 命中的背景段视口矩形；供选色板锚定（iOS 等 point 事件无 mark 元素可用）。 */
export function mdHighlightRectAtPoint(x: number, y: number): DOMRect | null {
  if (!layer) return null;
  const segs = Array.from(layer.querySelectorAll<HTMLElement>(".rf-hl-overlay-seg"));
  for (let i = segs.length - 1; i >= 0; i--) {
    const r = segs[i].getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return r;
  }
  return null;
}
