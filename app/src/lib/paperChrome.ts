import { useCallback, useEffect, useRef, useState } from "react";

/** 论文阅读外观：纸白 / 护眼 / 夜间。 */
export type PaperTheme = "paper" | "sepia" | "night";

export const PAPER_FOLD_KEY = (rel: string) => `rh.paper.fold.${rel}`;
export const PAPER_ZOOM_KEY = "rh.paper.zoom";

function loadPaperZoom(): number {
  try {
    const v = parseFloat(localStorage.getItem(PAPER_ZOOM_KEY) ?? "");
    return v >= 0.5 && v <= 3 ? v : 1;
  } catch {
    return 1;
  }
}

/** 稳定的折叠键：区块用 id；章节用标题文本+同级序号；代码块用页码+页内序号 */
export function paperFoldKeyOf(el: Element): string {
  if (el.classList.contains("pb-block")) return `blk:${el.id}`;
  if (el.classList.contains("fold-sec")) {
    const h = el.firstElementChild;
    const txt = h?.textContent?.trim().slice(0, 40) ?? "?";
    const lvl = el.getAttribute("data-lvl") ?? "0";
    let idx = 0;
    let sib = el.previousElementSibling;
    while (sib) {
      if (sib.classList?.contains("fold-sec") && sib.getAttribute("data-lvl") === lvl) idx++;
      sib = sib.previousElementSibling;
    }
    return `sec:${lvl}:${idx}:${txt}`;
  }
  if (el.classList.contains("fold-code")) {
    const page = el.closest("[data-page-no]")?.getAttribute("data-page-no") ?? "?";
    let idx = 0;
    let sib = el.previousElementSibling;
    while (sib) {
      if (sib.classList?.contains("fold-code")) idx++;
      sib = sib.previousElementSibling;
    }
    return `code:${page}:${idx}`;
  }
  return "";
}

/**
 * 跨模式的论文阅读外观状态。
 * 这些状态原先都住在 PaperReader 里；现在工具栏搬到 EditorPane（编辑/连续/分页共用），
 * 因此提升到这里，让父工具栏和阅读体共享同一份真源。
 */
export function usePaperChrome(root: string, rel: string, appDark?: boolean) {
  const [theme, setTheme] = useState<PaperTheme>(appDark ? "night" : "paper");
  const themeManualRef = useRef(false);
  useEffect(() => {
    if (themeManualRef.current) return;
    setTheme(appDark ? "night" : "paper");
  }, [appDark]);
  const chooseTheme = useCallback((next: PaperTheme) => {
    themeManualRef.current = true;
    setTheme(next);
  }, []);

  const [fontScale, setFontScale] = useState(1);
  const [pageZoom, setPageZoom] = useState(loadPaperZoom);
  const applyZoom = useCallback((z: number) => {
    const next = Math.max(0.5, Math.min(3, z));
    setPageZoom(next);
    try {
      localStorage.setItem(PAPER_ZOOM_KEY, String(next));
    } catch {
      /* 隐私模式下写失败无碍 */
    }
  }, []);

  const [outlineOpen, setOutlineOpen] = useState(false);
  const [pageInput, setPageInput] = useState("");
  const [allFolded, setAllFolded] = useState(false);
  useEffect(() => setAllFolded(false), [rel]);
  const [splitOn, setSplitOn] = useState(false);
  const [noteDrawerOpen, setNoteDrawerOpen] = useState(false);
  useEffect(() => {
    setNoteDrawerOpen(false);
  }, [root, rel]);

  return {
    theme,
    chooseTheme,
    fontScale,
    setFontScale,
    pageZoom,
    applyZoom,
    outlineOpen,
    setOutlineOpen,
    pageInput,
    setPageInput,
    allFolded,
    setAllFolded,
    splitOn,
    setSplitOn,
    noteDrawerOpen,
    setNoteDrawerOpen,
  };
}

export type PaperChrome = ReturnType<typeof usePaperChrome>;
