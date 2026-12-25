import { useEffect } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import OriginalPageView from "./OriginalPageView";

/**
 * v0.13.6：全屏原页只是翻面卡片的同款查看器。
 * PDF 文档/渲染/缩放/平移/坐标框都来自 OriginalPageView；这里只负责全屏外壳与 Esc/背景关闭。
 */
export default function OriginalPageLightbox({
  root,
  rel,
  page,
  quote,
  doc,
  focusToken,
  onClose,
}: {
  root: string;
  rel: string;
  page: number;
  quote?: string;
  doc: PDFDocumentProxy | null;
  focusToken?: unknown;
  onClose: () => void;
}) {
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
          <span className="op-lb-spacer" />
          <button className="op-lb-btn op-lb-close" onClick={onClose} title="关闭 (Esc)">
            关闭
          </button>
        </div>
        <OriginalPageView
          root={root}
          rel={rel}
          page={page}
          quote={quote}
          doc={doc}
          active
          focusToken={focusToken}
          variant="fullscreen"
        />
        <div className="op-lb-foot">滚轮缩放 · 拖动平移 · Esc / 点击背景关闭</div>
      </div>
    </div>
  );
}
