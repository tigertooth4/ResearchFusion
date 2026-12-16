import { useEffect, useRef, useState } from "react";

/**
 * v0.11.95：AI 助理圆形悬浮按钮——替代 v0.11.94 侧栏底部「AI 助理」行。
 * 可拖到窗口任意位置（Pointer Capture），位置以「距右/距下」偏移持久化到
 * localStorage，窗口缩放后仍保持在可视区内；拖动与点按以 5px 阈值区分。
 * 点击 = 展开/收起 AI 助理面板（等价 ⌘J 与停靠坞「问 AI」）。
 */

const POS_KEY = "researchfusion.aiFab.pos";
const BTN = 48; // 按钮直径

type Pos = { right: number; bottom: number };

function loadPos(): Pos {
  try {
    const raw = localStorage.getItem(POS_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Pos;
      if (typeof p.right === "number" && typeof p.bottom === "number") return p;
    }
  } catch { /* 忽略坏数据 */ }
  return { right: 20, bottom: 96 };
}

function clampPos(p: Pos): Pos {
  const maxRight = Math.max(8, window.innerWidth - BTN - 8);
  const maxBottom = Math.max(8, window.innerHeight - BTN - 8);
  return {
    right: Math.min(Math.max(8, p.right), maxRight),
    bottom: Math.min(Math.max(8, p.bottom), maxBottom),
  };
}

export default function AiFab({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const [pos, setPos] = useState<Pos>(loadPos);
  const dragRef = useRef<{ startX: number; startY: number; base: Pos; moved: boolean } | null>(null);
  const posRef = useRef(pos);
  posRef.current = pos;

  // 窗口缩放后重新钳制，防跑出可视区
  useEffect(() => {
    const onResize = () => setPos((p) => clampPos(p));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const persist = (p: Pos) => {
    try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch { /* 私密模式等 */ }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startY: e.clientY, base: posRef.current, moved: false };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 5) return; // 5px 阈值内算点按
    d.moved = true;
    // 指针右移 → 距右减小
    const next = clampPos({ right: d.base.right - dx, bottom: d.base.bottom - dy });
    setPos(next);
  };

  const onPointerUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    if (d.moved) {
      persist(posRef.current);
    } else {
      onToggle(); // 未拖动 → 点按
    }
  };

  return (
    <button
      className={`rf-ai-fab${open ? " rf-ai-fab-open" : ""}`}
      style={{ right: pos.right, bottom: pos.bottom }}
      title="AI 助理（可拖动到任意位置；点击展开/收起，⌘J 同效）"
      aria-label="AI 助理"
      aria-pressed={open}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => { dragRef.current = null; }}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" />
        <path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />
      </svg>
    </button>
  );
}
