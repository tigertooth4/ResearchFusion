import { useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { pdfDataUrl } from "../lib/bridge";
import {
  boxesOf,
  loadLayoutBlocks,
  matchLayoutBlocks,
  type LayoutBlock,
} from "../lib/originalPage";

/** Original-PDF lightbox. Renders only the requested page through the same
 *  pdf.js pipeline as the flip view, then paints normalized layout boxes on
 *  top. Missing sidecars degrade to "page only" without blocking the page. */
export default function OriginalPageLightbox({
  root,
  rel,
  page,
  quote,
  pdfRel,
  onClose,
}: {
  root: string;
  rel: string;
  page: number;
  quote?: string;
  pdfRel: string | null;
  onClose: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [blocks, setBlocks] = useState<LayoutBlock[]>([]);
  const [layoutState, setLayoutState] = useState<"loading" | "ready" | "missing">("loading");
  const [zoom, setZoom] = useState(1);
  const [baseWidth, setBaseWidth] = useState(() =>
    Math.min(960, Math.max(340, (typeof window !== "undefined" ? window.innerWidth : 1200) - 140)),
  );

  useEffect(() => {
    const onResize = () =>
      setBaseWidth(Math.min(960, Math.max(340, window.innerWidth - 140)));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const targetBlocks = useMemo(
    () => (layoutState === "ready" && quote ? matchLayoutBlocks(blocks, page, quote) : []),
    [blocks, layoutState, page, quote],
  );
  const boxes = useMemo(() => boxesOf(targetBlocks), [targetBlocks]);

  // — Load the PDF page provider lazily (the lightbox is only mounted when open). —
  useEffect(() => {
    let dead = false;
    let loaded: PDFDocumentProxy | null = null;
    setDoc(null);
    setDocError(null);
    if (!pdfRel) {
      setDocError("这篇文稿没有关联的 PDF 原稿");
      return;
    }
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const dataUrl = await pdfDataUrl(root, pdfRel);
        const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        loaded = await pdfjs.getDocument({ data: bytes }).promise;
        if (dead) void loaded.destroy();
        else setDoc(loaded);
      } catch {
        if (!dead) setDocError("PDF 原稿读取失败");
      }
    })();
    return () => {
      dead = true;
      void loaded?.destroy();
    };
  }, [root, pdfRel]);

  // — Layout coordinates are optional: a missing `.rfocr.provider.jsonl` is normal for old imports. —
  useEffect(() => {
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
  }, [root, rel]);

  // — Render the PDF page to a high-DPI canvas. —
  useEffect(() => {
    if (!doc) return;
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
  }, [doc, page]);

  // — Center the first matched box after the PDF/image and layout have both arrived. —
  useEffect(() => {
    if (!doc || boxes.length === 0) return;
    const raf = requestAnimationFrame(() => {
      const sc = scrollRef.current;
      const stage = stageRef.current;
      if (!sc || !stage) return;
      const sr = sc.getBoundingClientRect();
      const pr = stage.getBoundingClientRect();
      const b = boxes[0];
      const cx = pr.left - sr.left + sc.scrollLeft + ((b[0] + b[2]) / 2) * pr.width;
      const cy = pr.top - sr.top + sc.scrollTop + ((b[1] + b[3]) / 2) * pr.height;
      sc.scrollTo({
        left: Math.max(0, cx - sc.clientWidth / 2),
        top: Math.max(0, cy - sc.clientHeight / 2),
        behavior: "smooth",
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [doc, boxes, zoom]);

  // — Esc closes; wheel zooms (keeps the pointer's page point stable). —
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const ratioX = sc.clientWidth > 0 ? (sc.scrollLeft + sc.clientWidth / 2) / sc.scrollWidth : 0.5;
      const ratioY = sc.clientHeight > 0 ? (sc.scrollTop + sc.clientHeight / 2) / sc.scrollHeight : 0.5;
      setZoom((z) => {
        const next = Math.max(0.5, Math.min(3, z * (e.deltaY > 0 ? 0.9 : 1.1)));
        requestAnimationFrame(() => {
          sc.scrollLeft = ratioX * sc.scrollWidth - sc.clientWidth / 2;
          sc.scrollTop = ratioY * sc.scrollHeight - sc.clientHeight / 2;
        });
        return next;
      });
    };
    sc.addEventListener("wheel", onWheel, { passive: false });
    return () => sc.removeEventListener("wheel", onWheel);
  }, []);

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
    layoutState === "missing"
      ? "这篇文稿缺少版面坐标，已降级为仅跳转到第 " + page + " 页"
      : layoutState === "ready" && quote && boxes.length === 0
        ? "本页版面中没有匹配到选段的坐标，已定位到第 " + page + " 页"
        : quote && boxes.length > 0
          ? "已在原页中框选对应位置"
          : null;

  return (
    <div
      className="op-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={"原页 · 第 " + page + " 页"}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="op-lb-window" onMouseDown={(e) => e.stopPropagation()}>
        <div className="op-lb-head">
          <span className="op-lb-title">原页 · 第 {page} 页</span>
          {notice && <span className="op-lb-notice">{notice}</span>}
          <span className="op-lb-spacer" />
          <button className="op-lb-btn" onClick={() => setZoom((z) => Math.max(0.5, z / 1.15))} title="缩小">
            −
          </button>
          <span className="op-lb-zoom">{Math.round(zoom * 100)}%</span>
          <button className="op-lb-btn" onClick={() => setZoom((z) => Math.min(3, z * 1.15))} title="放大">
            +
          </button>
          <button className="op-lb-btn op-lb-close" onClick={onClose} title="关闭 (Esc)">
            关闭
          </button>
        </div>
        <div
          className="op-lb-scroll"
          ref={scrollRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          {docError && <div className="op-lb-message">{docError}</div>}
          {!docError && !doc && <div className="op-lb-message">正在加载 PDF 原页…</div>}
          {doc && (
            <div
              className="op-lb-stage"
              ref={stageRef}
              style={{ width: Math.round(baseWidth * zoom) + "px" }}
            >
              <canvas ref={canvasRef} className="op-lb-canvas" aria-label={"PDF 原页第 " + page + " 页"} />
              {renderError && <div className="op-lb-message op-lb-on-canvas">{renderError}</div>}
              {rendering && <div className="op-lb-message op-lb-on-canvas">正在渲染第 {page} 页…</div>}
              {boxes.length > 0 && (
                <div className="op-lb-overlay" aria-hidden="true">
                  {boxes.map((b, i) => (
                    <div
                      key={i}
                      className="op-lb-box"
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
        <div className="op-lb-foot">滚轮缩放 · 拖动平移 · Esc / 点击背景关闭</div>
      </div>
    </div>
  );
}
