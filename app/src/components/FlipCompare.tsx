import { useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { imageDataUrl, noteCompareAssets, pdfDataUrl } from "../lib/bridge";
import { hydrateImages } from "../lib/markdownRender";
import { postProcessPaper, renderPaper } from "../lib/paper";
import type { NoteCompareAssets } from "../lib/types";
import FrontMatterEditor from "./FrontMatterEditor";
import { citeKeyOfRel } from "../lib/citeKey";

interface Props {
  md: string;
  root: string;
  rel: string;
  appDark?: boolean;
  onChange?: (markdown: string) => void;
}

function ImagePageBack({ root, rel, active }: { root: string; rel: string; active: boolean }) {
  const [src, setSrc] = useState("");
  const [error, setError] = useState(false);
  useEffect(() => {
    let dead = false;
    setError(false);
    if (!active) return;
    void imageDataUrl(root, rel)
      .then((url) => {
        if (!dead) setSrc(url);
      })
      .catch(() => {
        if (!dead) setError(true);
      });
    return () => {
      dead = true;
    };
  }, [root, rel, active]);
  if (error) return <div className="flip-back-message">原图读取失败</div>;
  if (!src) return <div className="flip-back-message">正在加载原图…</div>;
  return <img className="flip-original-image" src={src} alt={`手写原图第 ${rel.match(/page-(\d+)/)?.[1] ?? ""} 页`} />;
}

export function PdfPageBack({ doc, pageNo, active }: { doc: PDFDocumentProxy; pageNo: number; active: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!active || !canvasRef.current || !wrapRef.current) return;
    let dead = false;
    let renderTask: { cancel: () => void } | null = null;
    setError(false);
    setLoading(true);
    void (async () => {
      const canvas = canvasRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !wrap) return;
      try {
        const page = await doc.getPage(pageNo);
        if (dead) {
          page.cleanup();
          return;
        }
        const base = page.getViewport({ scale: 1 });
        const width = Math.max(120, wrap.clientWidth - 32);
        const scale = Math.min(3, (width / base.width) * (window.devicePixelRatio || 1));
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${viewport.width / (window.devicePixelRatio || 1)}px`;
        canvas.style.height = `${viewport.height / (window.devicePixelRatio || 1)}px`;
        const task = page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport });
        renderTask = task;
        await task.promise;
        page.cleanup();
        if (!dead) setLoading(false);
      } catch (e) {
        if (!dead && (e as Error).name !== "RenderingCancelledException") {
          setError(true);
          setLoading(false);
        }
      }
    })();
    return () => {
      dead = true;
      renderTask?.cancel();
    };
  }, [doc, pageNo, active]);

  if (error) return <div className="flip-back-message">PDF 第 {pageNo} 页读取失败</div>;
  return (
    <div ref={wrapRef} className="flip-pdf-page">
      <canvas ref={canvasRef} aria-label={`PDF 第 ${pageNo} 页`} style={{ opacity: loading ? 0 : 1 }} />
      {loading && <div className="flip-back-message flip-pdf-loading">正在渲染第 {pageNo} 页…</div>}
    </div>
  );
}

export default function FlipCompare({ md, root, rel, appDark, onChange }: Props) {
  const doc = useMemo(() => renderPaper(md), [md]);
  const [assets, setAssets] = useState<NoteCompareAssets>({ images: [], pdf: null });
  const [assetError, setAssetError] = useState(false);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfError, setPdfError] = useState(false);
  const [flipped, setFlipped] = useState<Set<number>>(new Set());
  const frontRefs = useRef<(HTMLDivElement | null)[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const processedDocRef = useRef<typeof doc | null>(null);

  useEffect(() => {
    let dead = false;
    setAssetError(false);
    setAssets({ images: [], pdf: null });
    void noteCompareAssets(root, rel)
      .then((next) => {
        if (!dead) setAssets(next);
      })
      .catch(() => {
        if (!dead) setAssetError(true);
      });
    return () => {
      dead = true;
    };
  }, [root, rel]);

  useEffect(() => {
    let dead = false;
    let loaded: PDFDocumentProxy | null = null;
    setPdfDoc(null);
    setPdfError(false);
    if (!assets.pdf) return;
    void (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const dataUrl = await pdfDataUrl(root, assets.pdf!);
        const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        loaded = await pdfjs.getDocument({ data: bytes }).promise;
        if (!dead) setPdfDoc(loaded);
      } catch {
        if (!dead) setPdfError(true);
      }
    })();
    return () => {
      dead = true;
      void loaded?.destroy();
    };
  }, [root, assets.pdf]);

  useEffect(() => {
    setFlipped(new Set());
  }, [rel, md]);

  useEffect(() => {
    const els = frontRefs.current.filter((el): el is HTMLDivElement => !!el);
    if (els.length === 0) return;
    if (processedDocRef.current !== doc) {
      postProcessPaper(doc, els);
      els.forEach((el) => {
        el.querySelectorAll<HTMLElement>(".is-folded").forEach((node) => node.classList.remove("is-folded"));
        el.dataset.pp = "1";
      });
      processedDocRef.current = doc;
    }
    if (scrollRef.current) void hydrateImages(scrollRef.current, root, rel);
  }, [doc, root, rel]);

  const toggle = (pageNo: number) => {
    setFlipped((prev) => {
      const next = new Set(prev);
      if (next.has(pageNo)) next.delete(pageNo);
      else next.add(pageNo);
      return next;
    });
  };

  const allFlipped = flipped.size === doc.pages.length;
  const setAll = (value: boolean) => setFlipped(value ? new Set(doc.pages.map((p) => p.no)) : new Set());

  return (
    <div className={`flip-compare paper-reader ${appDark ? "theme-night" : "theme-paper"} md-notebody-scope`}>
      <div className="flip-toolbar">
        <div className="flip-title">
          <strong>翻牌对照</strong>
          <span>{doc.pages.length} 页 · 点击卡片翻面</span>
        </div>
        <div className="flip-actions">
          <button type="button" onClick={() => setAll(true)} disabled={allFlipped}>全部看原图</button>
          <button type="button" onClick={() => setAll(false)} disabled={flipped.size === 0}>全部看识别稿</button>
        </div>
      </div>
      {(assetError || pdfError) && (
        <div className="flip-notice">
          {assetError ? "未能读取笔记目录，原图对照暂不可用。" : "PDF 原稿加载失败，可先查看识别稿。"}
        </div>
      )}
      <div ref={scrollRef} className="flip-scroll">
        {doc.pages.map((page, index) => {
          const isFlipped = flipped.has(page.no);
          const imageRel = assets.images[index];
          return (
            <section className="flip-page" key={page.no}>
              <div className="flip-page-head">
                <span>第 {page.no} / {page.total} 页</span>
                <span>{isFlipped ? "手写原图" : "Markdown 识别稿"}</span>
              </div>
              <div
                className="flip-stage"
                tabIndex={0}
                role="button"
                aria-label={`第 ${page.no} 页，点击${isFlipped ? "查看识别稿" : "查看手写原图"}`}
                aria-pressed={isFlipped}
                onClick={(event) => {
                  const target = event.target as HTMLElement;
                  const foldControl = target.closest("[data-fold-toggle], .fold-btn");
                  if (foldControl) {
                    event.preventDefault();
                    event.stopPropagation();
                    foldControl.closest(".pb-block, .fold-sec, .fold-code")?.classList.toggle("is-folded");
                    return;
                  }
                  if (target.closest("a,button,input,textarea,select,[data-no-flip]")) return;
                  toggle(page.no);
                }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    toggle(page.no);
                  }
                }}
              >
                <div className={`flip-card ${isFlipped ? "is-flipped" : ""}`}>
                  <div className="flip-face flip-front paper-page">
                    <div className="flip-face-scroll">
                      {index === 0 && (
                        <div className="flip-front-matter">
                          <FrontMatterEditor markdown={md} citeKey={citeKeyOfRel(rel)} onChange={(next) => onChange?.(next)} />
                        </div>
                      )}
                      <div
                        ref={(el) => {
                          frontRefs.current[index] = el;
                        }}
                        className="paper-page-body md-preview"
                        dangerouslySetInnerHTML={{ __html: page.html }}
                      />
                    </div>
                    <div className="paper-page-foot"><span>— {page.no} —</span></div>
                  </div>
                  <div className="flip-face flip-back paper-page">
                    <div className="flip-back-label">{imageRel ? "原图" : assets.pdf ? "PDF 原稿" : "无原图"}</div>
                    {imageRel ? (
                      <ImagePageBack root={root} rel={imageRel} active={isFlipped} />
                    ) : pdfDoc && page.no <= pdfDoc.numPages ? (
                      <PdfPageBack doc={pdfDoc} pageNo={page.no} active={isFlipped} />
                    ) : (
                      <div className="flip-back-message">
                        {assets.pdf && !pdfDoc && !pdfError ? "正在加载 PDF 原稿…" : "此页没有可对照的原图或 PDF 页面"}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
