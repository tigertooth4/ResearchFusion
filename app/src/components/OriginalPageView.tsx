import { useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  boxesOf,
  loadLayoutBlocks,
  matchLayoutBlocks,
  type LayoutBlock,
} from "../lib/originalPage";

/**
 * v0.13.6：原页查看器。
 * 翻面卡片与全屏原页共用这一份渲染/缩放/平移/坐标框实现；
 * PDF 文档由 PaperReader 持有，不再各自通过 pdfDataUrl 二次加载。
 */
export default function OriginalPageView({
  root,
  rel,
  page,
  quote,
  doc,
  active,
  focusToken,
  variant = "card",
  onExpand,
}: {
  root: string;
  rel: string;
  page: number;
  quote?: string;
  doc: PDFDocumentProxy | null;
  active: boolean;
  /** 同一段选文再次点「看原页」时也要重新居中；对象身份变化即可触发。 */
  focusToken?: unknown;
  variant?: "card" | "fullscreen";
  onExpand?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const lockedHeightRef = useRef<number | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<LayoutBlock[]>([]);
  const [layoutState, setLayoutState] = useState<"loading" | "ready" | "missing">("loading");
  const [zoom, setZoom] = useState(1);
  const [baseWidth, setBaseWidth] = useState(0);
  /** 卡片内放大后固定滚动视口高度；否则卡片会被放大后的 canvas 撑高，无法在内部拖动平移。 */
  const [lockedHeight, setLockedHeight] = useState<number | null>(null);

  const targetBlocks = useMemo(
    () => (layoutState === "ready" && quote ? matchLayoutBlocks(blocks, page, quote) : []),
    [blocks, layoutState, page, quote],
  );
  const boxes = useMemo(() => boxesOf(targetBlocks), [targetBlocks]);

  // — 换页/换文档：回到 100%，并回到未锁定的卡片高度。 —
  useEffect(() => {
    setZoom(1);
    setRenderError(null);
    setLockedHeight(null);
    lockedHeightRef.current = null;
  }, [root, rel, page]);

  // — 测量可用宽度。用 clientWidth（布局像素）而不是 getBoundingClientRect：
  //   .paper-scroll 带了 CSS zoom（页面缩放），getBoundingClientRect 会返回缩放后的
  //   宽度，再设置到同样被 zoom 的 stage 上就会二次缩小；clientWidth 不受 CSS zoom
  //   影响，页面缩放由外层统一负责。
  useEffect(() => {
    if (!active) return;
    const sc = scrollRef.current;
    if (!sc) return;
    const measure = () => {
      const cs = getComputedStyle(sc);
      const width =
        sc.clientWidth -
        (parseFloat(cs.paddingLeft) || 0) -
        (parseFloat(cs.paddingRight) || 0);
      if (width > 0) setBaseWidth(Math.max(240, Math.floor(width)));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(sc);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, variant]);

  // — 坐标是可选的：没有侧车时退化为只看原页。 —
  useEffect(() => {
    if (!active) return;
    let dead = false;
    setBlocks([]);
    setLayoutState("loading");
    void loadLayoutBlocks(root, rel)
      .then((next) => {
        if (dead) return;
        setBlocks(next);
        setLayoutState(next.length > 0 ? "ready" : "missing");
      })
      .catch(() => {
        if (!dead) {
          setBlocks([]);
          setLayoutState("missing");
        }
      });
    return () => {
      dead = true;
    };
  }, [root, rel, active]);

  // — 渲染当前页到 2x 画布；隐藏/翻回正面时取消任务。 —
  useEffect(() => {
    if (!active || !doc) {
      setRendering(false);
      return;
    }
    let dead = false;
    let task: { cancel: () => void } | null = null;
    let pdfPage: { cleanup: () => void } | null = null;
    setRendering(true);
    setRenderError(null);
    void (async () => {
      try {
        const p = await doc.getPage(page);
        pdfPage = p;
        if (dead) return;
        const viewport = p.getViewport({ scale: 2 });
        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const canvasContext = canvas.getContext("2d");
        if (!canvasContext) throw new Error("no 2d context");
        const t = p.render({ canvas, canvasContext, viewport });
        task = t;
        await t.promise;
        if (!dead) setRendering(false);
      } catch (e) {
        if (!dead && (e as { name?: string }).name !== "RenderingCancelledException") {
          setRenderError("第 " + page + " 页 PDF 渲染失败");
          setRendering(false);
        }
      } finally {
        if (pdfPage) pdfPage.cleanup();
      }
    })();
    return () => {
      dead = true;
      task?.cancel();
    };
  }, [doc, page, active]);

  // — PDF/坐标框到齐后居中；卡片还要等 0.48s 翻面动画结束再量位置。 —
  useEffect(() => {
    if (!active || !doc || boxes.length === 0) return;
    const sc = scrollRef.current;
    const stage = stageRef.current;
    if (!sc || !stage) return;
    const center = () => {
      const sr = sc.getBoundingClientRect();
      const pr = stage.getBoundingClientRect();
      if (pr.width === 0 || pr.height === 0) return;
      const b = boxes[0];
      const cx = pr.left - sr.left + sc.scrollLeft + ((b[0] + b[2]) / 2) * pr.width;
      const cy = pr.top - sr.top + sc.scrollTop + ((b[1] + b[3]) / 2) * pr.height;
      sc.scrollTo({
        left: Math.max(0, cx - sc.clientWidth / 2),
        top: Math.max(0, cy - sc.clientHeight / 2),
        behavior: "smooth",
      });
    };
    const raf = requestAnimationFrame(center);
    const timer = variant === "card" ? window.setTimeout(center, 540) : 0;
    return () => {
      cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
    };
  }, [active, doc, boxes, focusToken, zoom, baseWidth, variant]);

  /**
   * 改缩放。
   * 卡片内：大于 100% 时把滚动视口锁在放大前的高度，内部拖动/滚动才能平移；
   * 全屏下由 .opv-scroll 自己 flex 撑满，不需要锁高。
   */
  const applyZoom = (next: number) => {
    const z = Math.max(0.5, Math.min(3, next));
    if (variant === "card") {
      if (z > 1) {
        if (lockedHeightRef.current === null) {
          lockedHeightRef.current = scrollRef.current?.clientHeight ?? null;
          setLockedHeight(lockedHeightRef.current);
        }
      } else {
        lockedHeightRef.current = null;
        setLockedHeight(null);
      }
    }
    setZoom(z);
  };

  // — 滚轮缩放并保持鼠标指向的页内点不漂移。全屏滚轮直接缩放；卡片里用 ⌘/Ctrl+滚轮，
  //   普通滚轮仍留给正文滚动（放大后则自然滚动内部视口）。 —
  useEffect(() => {
    if (!active) return;
    const sc = scrollRef.current;
    if (!sc) return;
    const onWheel = (e: WheelEvent) => {
      if (variant === "card" && !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const ratioX = sc.clientWidth > 0 ? (sc.scrollLeft + sc.clientWidth / 2) / sc.scrollWidth : 0.5;
      const ratioY = sc.clientHeight > 0 ? (sc.scrollTop + sc.clientHeight / 2) / sc.scrollHeight : 0.5;
      const next = Math.max(0.5, Math.min(3, zoom * (e.deltaY > 0 ? 0.9 : 1.1)));
      applyZoom(next);
      requestAnimationFrame(() => {
        sc.scrollLeft = ratioX * sc.scrollWidth - sc.clientWidth / 2;
        sc.scrollTop = ratioY * sc.scrollHeight - sc.clientHeight / 2;
      });
    };
    sc.addEventListener("wheel", onWheel, { passive: false });
    return () => sc.removeEventListener("wheel", onWheel);
  });

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const sc = scrollRef.current;
    if (!sc) return;
    sc.setPointerCapture(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, left: sc.scrollLeft, top: sc.scrollTop, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const sc = scrollRef.current;
    if (!d || !sc) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    sc.scrollLeft = d.left - dx;
    sc.scrollTop = d.top - dy;
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (d && d.moved) e.preventDefault();
  };

  const notice =
    !active
      ? null
      : layoutState === "missing"
        ? "这篇文稿缺少版面坐标，已降级为仅跳转到第 " + page + " 页"
        : layoutState === "ready" && quote && boxes.length === 0
          ? "本页版面中没有匹配到选段的坐标，已定位到第 " + page + " 页"
          : quote && boxes.length > 0
            ? "已在原页中框选对应位置"
            : null;

  return (
    <div className={`opv opv-${variant}`}>
      <div className="opv-bar">
        {variant === "card" && <span className="opv-title">PDF 原稿 · 第 {page} 页</span>}
        {notice && <span className="opv-notice">{notice}</span>}
        <span className="opv-spacer" />
        <button
          type="button"
          className="opv-btn"
          onClick={() => applyZoom(zoom / 1.15)}
          title="缩小"
          aria-label="缩小原页"
        >
          −
        </button>
        <span className="opv-zoom">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="opv-btn"
          onClick={() => applyZoom(zoom * 1.15)}
          title="放大"
          aria-label="放大原页"
        >
          +
        </button>
        {zoom !== 1 && (
          <button type="button" className="opv-btn" onClick={() => applyZoom(1)} title="还原为适合宽度">
            100%
          </button>
        )}
        {onExpand && (
          <button type="button" className="opv-btn" onClick={onExpand} title="全屏查看原页">
            全屏
          </button>
        )}
      </div>
      <div
        className="opv-scroll"
        ref={scrollRef}
        style={variant === "card" && lockedHeight !== null ? { height: lockedHeight + "px" } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {!doc && <div className="opv-message">正在加载 PDF 原页…</div>}
        {doc && (
          <div className="opv-stage" ref={stageRef} style={{ width: Math.max(1, Math.round(baseWidth * zoom)) + "px" }}>
            <canvas ref={canvasRef} className="opv-canvas" aria-label={"PDF 原页第 " + page + " 页"} />
            {renderError && <div className="opv-message opv-on-canvas">{renderError}</div>}
            {rendering && <div className="opv-message opv-on-canvas">正在渲染第 {page} 页…</div>}
            {boxes.length > 0 && (
              <div className="opv-overlay" aria-hidden="true">
                {boxes.map((b, i) => (
                  <div
                    key={i}
                    className="opv-box"
                    style={{
                      left: b[0] * 100 + "%",
                      top: b[1] * 100 + "%",
                      width: Math.max(0, b[2] - b[0]) * 100 + "%",
                      height: Math.max(0, b[3] - b[1]) * 100 + "%",
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
