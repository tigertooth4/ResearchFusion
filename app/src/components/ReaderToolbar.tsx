import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import TablerIcon from "./TablerIcon";
import { tablerValue } from "../lib/projectAppearance";
import type { PaperChrome, PaperTheme } from "../lib/paperChrome";

export type ResearchPanelKey = "paths" | "matrix" | "board";

/**
 * v0.13.5：桌面统一阅读工具栏。
 * 布局照 iPad 阅读顶栏：左工具 → 阅读/编辑 → 页面/连续 → 缩放 → 字号/主题 → 页码/更多。
 * 原先分属 PaperReader 与 notion-pathbar 的两套控件都收拢到这里；面包屑在下一行。
 */
export default function ReaderToolbar({
  chrome,
  readingActive,
  readMode,
  pageCount,
  outlineActive,
  canResearch,
  showOcr,
  ocrColor,
  ocrTitle,
  onToggleOutline,
  onFoldAll,
  canRebuildPages,
  canCompleteFm,
  onRebuildPages,
  onCompleteFm,
  onRead,
  onEdit,
  onPaged,
  onContinuous,
  onGotoPage,
  onOpenResearch,
  onProofAudit,
  onOpenPageMenu,
  onOpenOcr,
}: {
  chrome: PaperChrome;
  readingActive: boolean;
  readMode: boolean;
  pageCount: number;
  outlineActive: boolean;
  canResearch: boolean;
  showOcr: boolean;
  ocrColor: string;
  ocrTitle: string;
  onToggleOutline: () => void;
  onFoldAll: () => void;
  canRebuildPages: boolean;
  canCompleteFm: boolean;
  onRebuildPages: () => void;
  onCompleteFm: () => void;
  onRead: () => void;
  onEdit: () => void;
  onPaged: () => void;
  onContinuous: () => void;
  onGotoPage: (n: number) => void;
  onOpenResearch: (kind: ResearchPanelKey) => void;
  onProofAudit: (focus: string) => void;
  onOpenPageMenu: (anchor: HTMLElement) => void;
  onOpenOcr: (anchor: HTMLElement) => void;
}) {
  const [researchOpen, setResearchOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditFocus, setAuditFocus] = useState("");
  const researchRef = useRef<HTMLDivElement>(null);
  const auditInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!researchOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!researchRef.current?.contains(e.target as Node)) setResearchOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [researchOpen]);

  useEffect(() => {
    if (!auditOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAuditOpen(false);
    };
    window.addEventListener("keydown", onKey);
    const t = window.setTimeout(() => auditInputRef.current?.focus(), 40);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(t);
    };
  }, [auditOpen]);

  const themes: PaperTheme[] = ["paper", "sepia", "night"];
  const themeTitle: Record<PaperTheme, string> = { paper: "纸白", sepia: "护眼", night: "夜间" };
  const themeIcon: Record<PaperTheme, string> = { paper: "sun", sepia: "eye", night: "moon" };

  return (
    <>
      <div className="reader-toolbar" role="toolbar" aria-label="阅读与视图工具">
        <div className="reader-toolbar-group">
          <button
            type="button"
            className={`reader-tb-btn reader-tb-square${outlineActive ? " is-on" : ""}`}
            onClick={onToggleOutline}
            title="大纲导航"
            aria-label="目录"
            aria-expanded={outlineActive}
          >
            <TablerIcon icon={tablerValue("list-tree")} size={15} />
          </button>
          {readMode && (
            <>
              <button
                type="button"
                className={`reader-tb-btn reader-tb-square${chrome.noteDrawerOpen ? " is-on" : ""}`}
                onClick={() => chrome.setNoteDrawerOpen((v) => !v)}
                title="笔记抽屉：待回答的问题、待审 AI 提案、锚点漂移与全部本文笔记"
                aria-label="笔记"
                aria-expanded={chrome.noteDrawerOpen}
              >
                <TablerIcon icon={tablerValue("notebook")} size={15} />
              </button>
            </>
          )}
          {canResearch && (
            <div className="reader-tb-menu-wrap" ref={researchRef}>
              <button
                type="button"
                className={`reader-tb-btn reader-tb-square${researchOpen ? " is-on" : ""}`}
                onClick={() => setResearchOpen((v) => !v)}
                title="研究：阅读路径、对照矩阵、研究看板"
                aria-label="研究"
                aria-haspopup="menu"
                aria-expanded={researchOpen}
              >
                <TablerIcon icon={tablerValue("layout-grid")} size={15} />
              </button>
              {researchOpen && (
                <div className="notion-menu reader-tb-menu" role="menu">
                  <button className="notion-menu-item" role="menuitem" onClick={() => { setResearchOpen(false); onOpenResearch("paths"); }}>阅读路径</button>
                  <button className="notion-menu-item" role="menuitem" onClick={() => { setResearchOpen(false); onOpenResearch("matrix"); }}>对照矩阵</button>
                  <button className="notion-menu-item" role="menuitem" onClick={() => { setResearchOpen(false); onOpenResearch("board"); }}>研究看板</button>
                </div>
              )}
            </div>
          )}
          {canResearch && (
            <button
              type="button"
              className="reader-tb-btn reader-tb-square"
              onClick={() => { setResearchOpen(false); setAuditFocus(""); setAuditOpen(true); }}
              title="对当前 Markdown 论文做六维证明体检（结果进入 AI 提案箱）"
              aria-label="体检"
            >
              <TablerIcon icon={tablerValue("stethoscope")} size={15} />
            </button>
          )}
          {readMode && (
            <button
              type="button"
              className={`reader-tb-btn reader-tb-square${chrome.splitOn ? " is-on" : ""}`}
              onClick={() => chrome.setSplitOn((v) => !v)}
              title="并排联动：左侧论文、右侧我的笔记气泡，滚动同步 + 锚点连线"
              aria-label="并排联动"
              aria-pressed={chrome.splitOn}
            >
              <TablerIcon icon={tablerValue("columns")} size={15} />
            </button>
          )}
          {canRebuildPages && (
            <button
              type="button"
              className="reader-tb-btn reader-tb-square"
              onClick={onRebuildPages}
              title="用同目录引擎 JSON 重建 <!-- page N of M --> 分页锚点"
              aria-label="重建分页"
            >
              <TablerIcon icon={tablerValue("refresh")} size={15} />
            </button>
          )}
          {canCompleteFm && (
            <button
              type="button"
              className="reader-tb-btn reader-tb-square"
              onClick={onCompleteFm}
              title="用同目录引擎 JSON（<stem>.json，OXR 结构）补全缺失的 front matter 字段（authors / arXiv 等），已有字段不覆盖"
              aria-label="补全信息"
            >
              <TablerIcon icon={tablerValue("sparkles")} size={15} />
            </button>
          )}
        </div>

        <span className="reader-toolbar-sep" aria-hidden />
        <div className="reader-toolbar-group">
          <div className="notion-mode-capsule" role="group" aria-label="编辑与阅读模式">
            <button type="button" className={!readingActive ? "is-active" : ""} aria-pressed={!readingActive} onClick={onEdit} title="编辑 Markdown" aria-label="编辑">
              <TablerIcon icon={tablerValue("pencil")} size={15} />
            </button>
            <button type="button" className={readingActive ? "is-active" : ""} aria-pressed={readingActive} onClick={onRead} title="阅读（渲染视图）" aria-label="阅读">
              <TablerIcon icon={tablerValue("book")} size={15} />
            </button>
          </div>
        </div>
        <div className="reader-toolbar-group">
          <div className="notion-mode-capsule" role="group" aria-label="页面与连续阅读">
            <button type="button" className={readMode ? "is-active" : ""} aria-pressed={readMode} onClick={onPaged} title="页面（分页阅读）" aria-label="页面">
              <TablerIcon icon={tablerValue("book-2")} size={15} />
            </button>
            <button type="button" className={readingActive && !readMode ? "is-active" : ""} aria-pressed={readingActive && !readMode} onClick={onContinuous} title="连续（滚动阅读）" aria-label="连续">
              <TablerIcon icon={tablerValue("align-left")} size={15} />
            </button>
          </div>
        </div>

        <span className="reader-toolbar-sep" aria-hidden />
        <div className="reader-toolbar-group reader-tb-zoom">
          <button type="button" className="reader-tb-btn reader-tb-square" aria-label="页面缩小" onClick={() => chrome.applyZoom(chrome.pageZoom / 1.2)} title="页面缩小（整页等比缩放，字号不变；⌘/Ctrl + 滚轮亦可）"><TablerIcon icon={tablerValue("minus")} size={15} /></button>
          <button type="button" className="reader-tb-btn reader-tb-zoomval" aria-label={`页面缩放 ${Math.round(chrome.pageZoom * 100)}%`} onClick={() => chrome.applyZoom(1)} title={`页面缩放 ${Math.round(chrome.pageZoom * 100)}%（点击恢复 100%）`}>{Math.round(chrome.pageZoom * 100)}%</button>
          <button type="button" className="reader-tb-btn reader-tb-square" aria-label="页面放大" onClick={() => chrome.applyZoom(chrome.pageZoom * 1.2)} title="页面放大（整页等比缩放，字号不变；⌘/Ctrl + 滚轮亦可）"><TablerIcon icon={tablerValue("plus")} size={15} /></button>
          <button type="button" className="reader-tb-btn reader-tb-square" onClick={onFoldAll} title={chrome.allFolded ? "展开全部区块与章节" : "折叠全部区块与章节"} aria-pressed={chrome.allFolded}>
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              {chrome.allFolded ? (
                <>
                  <path d="M4 6.5 8 3.5l4 3" />
                  <path d="M4 9.5 8 12.5l4-3" />
                </>
              ) : (
                <>
                  <path d="M4 3.5 8 6.5l4-3" />
                  <path d="M4 12.5 8 9.5l4 3" />
                </>
              )}
            </svg>
          </button>
        </div>

        <div className="reader-toolbar-group reader-tb-font">
          <button type="button" className="reader-tb-btn reader-tb-square" onClick={() => chrome.setFontScale((s) => Math.max(0.8, +(s - 0.1).toFixed(2)))} title="缩小字号（重排，仅字号变）">A−</button>
          <button type="button" className="reader-tb-btn reader-tb-square" onClick={() => chrome.setFontScale((s) => Math.min(1.8, +(s + 0.1).toFixed(2)))} title="放大字号（重排，仅字号变）">A＋</button>
        </div>

        <div className="reader-toolbar-group reader-tb-theme" role="group" aria-label="纸面主题">
          {themes.map((t) => (
            <button
              type="button"
              key={t}
              className={`reader-tb-btn reader-tb-square${chrome.theme === t ? " is-on" : ""}`}
              onClick={() => chrome.chooseTheme(t)}
              title={themeTitle[t]}
              aria-label={themeTitle[t]}
              aria-pressed={chrome.theme === t}
            >
              <TablerIcon icon={tablerValue(themeIcon[t])} size={15} />
            </button>
          ))}
        </div>

        <div className="reader-toolbar-tail">
          {readMode && (
            <div className="reader-tb-pager" aria-label="页码跳转">
              <input
                className="paper-page-input reader-tb-page-input"
                placeholder="页码"
                inputMode="numeric"
                value={chrome.pageInput}
                onChange={(e) => {
                  const v = e.target.value.replace(/\D/g, "");
                  chrome.setPageInput(v);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const n = parseInt(chrome.pageInput, 10);
                    if (n >= 1 && n <= pageCount) onGotoPage(n);
                  }
                }}
                title="输入页码跳转"
              />
              <span className="paper-page-total">/ {pageCount}</span>
              <button
                type="button"
                className="reader-tb-btn reader-tb-square"
                onClick={() => {
                  const n = parseInt(chrome.pageInput, 10);
                  if (n >= 1 && n <= pageCount) onGotoPage(n);
                }}
                title="跳到该页"
                aria-label="跳到该页"
              >
                <TablerIcon icon={tablerValue("arrow-right")} size={15} />
              </button>
            </div>
          )}
          <button
            type="button"
            className="reader-tb-btn reader-tb-square reader-tb-more"
            aria-label="页面操作"
            title="页面操作"
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => onOpenPageMenu(event.currentTarget)}
          >⋯</button>
          {showOcr && (
            <button
              type="button"
              className="reader-tb-btn reader-tb-ocr"
              aria-label="OCR 质检"
              title={ocrTitle}
              onClick={(event) => onOpenOcr(event.currentTarget)}
            >
              <span className="reader-tb-ocr-dot" style={{ background: ocrColor }} aria-hidden />
              OCR
            </button>
          )}
        </div>
      </div>

      {auditOpen && createPortal(
        <div
          className="fixed inset-0 z-[95] flex items-center justify-center bg-black/30"
          onPointerDown={() => setAuditOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="证明体检"
        >
          <form
            className="w-[440px] max-w-[92vw] rounded-xl border p-4"
            style={{ background: "var(--bg-app)", borderColor: "var(--border)", boxShadow: "0 16px 50px rgba(0,0,0,.25)" }}
            onPointerDown={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              setAuditOpen(false);
              onProofAudit(auditFocus.trim());
            }}
          >
            <h3 className="text-[14px] font-semibold" style={{ color: "var(--ink)" }}>证明体检</h3>
            <p className="mt-1 text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
              对当前打开的 Markdown 论文做六维证明体检，结果会进入 AI 提案箱审阅。
            </p>
            <label className="mt-3 block text-[11px]" style={{ color: "var(--ink-secondary)" }} htmlFor="rf-audit-focus">
              特别焦点（可留空，例如：定理 2.3 的证明第 3 步）
            </label>
            <input
              id="rf-audit-focus"
              ref={auditInputRef}
              className="mt-1 w-full rounded-md border px-2 py-1.5 text-[12px] outline-none"
              style={{ background: "var(--bg)", borderColor: "var(--border)", color: "var(--ink)" }}
              value={auditFocus}
              onChange={(e) => setAuditFocus(e.target.value)}
              placeholder="留空则做全文整体体检"
              autoFocus
            />
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="notion-context-switch" onClick={() => setAuditOpen(false)}>取消</button>
              <button type="submit" className="notion-context-switch" style={{ borderColor: "var(--accent)", color: "var(--accent)" }}>开始体检</button>
            </div>
          </form>
        </div>,
        document.body,
      )}
    </>
  );
}
