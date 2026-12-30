import { renderPaper, postProcessPaper, type PaperPage, type PaperSymbols } from "../../app/src/lib/paper";
import { hydrateImages, renderMdHtml } from "../../app/src/lib/markdownRender";
import { frontMatterEditText, splitFrontMatter } from "../../app/src/lib/frontMatter";
import { citeKeyOfRel } from "../../app/src/lib/citeKey";
import { originalPdfPageDataUrl } from "./mobileBridge";
import { readMdSelection, type HighlightLocator, type MdSelection } from "../../app/src/lib/mdSelection";
import { mdHighlightAtPoint, mdHighlightRectAtPoint, setMdHighlightOverlay } from "../../app/src/lib/highlightOverlay";

interface RenderPayload {
  source: string;
  root: string;
  baseRel: string;
  dark: boolean;
  fontScale: number;
  /** 缺省也按页面模式处理，保证旧宿主升级资源后仍遵循桌面默认。 */
  paged?: boolean;
}

declare global {
  interface Window {
    renderMobileMarkdown(payload: RenderPayload): Promise<{ ok: boolean; error?: string }>;
    /** v0.9.1：文档笔记抽屉 → 正文锚点（滚动 + 闪两次，与桌面一致）。 */
    rfJumpToAnchor?(anchor: string): boolean;
    /** v0.9.3：原生翻页 → 跳转到指定页码（paged / continuous 均适用）。 */
    rfJumpToPage?(page: number): boolean;
  }
}

let symbols: PaperSymbols = { targets: new Map(), cites: new Map(), outline: [] };
let renderTicket = 0;
let documentIdentity = "";
let currentPaged = true;
const flippedPages = new Set<number>();

/// v0.8.2：定理/定义/注记等围栏的折叠状态（桌面在 React 里处理；移动端此前只有样式没有点击绑定）。
/// 键：优先用块 id（锚点），否则用「类型+序号」；重渲染/翻页后按此恢复。
const foldedKeys = new Set<string>();

function foldTargetOf(control: Element): HTMLElement | null {
  return control.closest<HTMLElement>(".pb-block, .fold-sec, .fold-code");
}

function foldKeyOf(block: HTMLElement): string {
  if (block.id) return `#${block.id}`;
  const group = block.classList.contains("pb-block")
    ? ".pb-block"
    : block.classList.contains("fold-sec")
      ? ".fold-sec"
      : ".fold-code";
  const list = Array.from(block.ownerDocument.querySelectorAll<HTMLElement>(group));
  return `${group}:${list.indexOf(block)}`;
}

function bindFoldToggles(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-fold-toggle], .fold-btn").forEach((control) => {
    control.addEventListener("click", (event) => {
      const target = foldTargetOf(event.currentTarget as Element);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      const folded = target.classList.toggle("is-folded");
      const key = foldKeyOf(target);
      if (folded) foldedKeys.add(key);
      else foldedKeys.delete(key);
    });
  });
}

function applyFoldedState(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>(".pb-block, .fold-sec, .fold-code").forEach((block) => {
    block.classList.toggle("is-folded", foldedKeys.has(foldKeyOf(block)));
  });
}
const pdfPageCache = new Map<string, string>();
const pdfPagePending = new Map<string, Promise<void>>();

function showCard(title: string, html: string) {
  const card = document.getElementById("xref-card")!;
  document.getElementById("xref-title")!.textContent = title;
  document.getElementById("xref-body")!.innerHTML = html;
  card.classList.add("visible");
  card.setAttribute("aria-hidden", "false");
}

function closeCard() {
  const card = document.getElementById("xref-card")!;
  card.classList.remove("visible");
  card.setAttribute("aria-hidden", "true");
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  if (target.closest("#xref-close")) {
    event.preventDefault();
    closeCard();
    return;
  }
  const xref = target.closest<HTMLElement>(".xref");
  if (xref) {
    const cite = xref.dataset.cite;
    if (cite) {
      const entries = cite.split(";").filter(Boolean).map((key) => {
        const item = symbols.cites.get(key);
        return item ? `<div class="citation-entry"><strong>[${item.no}]</strong> ${item.text}</div>` : "";
      }).filter(Boolean);
      if (entries.length) {
        event.preventDefault();
        showCard("参考文献", entries.join(""));
        return;
      }
    }
    const ref = xref.dataset.ref;
    const item = ref ? symbols.targets.get(ref) : undefined;
    if (ref && item) {
      event.preventDefault();
      const label = ref.startsWith("eq:") ? `公式 (${item.no})` : ref.startsWith("sec:") ? `章节 ${item.no}` : item.no;
      showCard(label, item.html);
      return;
    }
  }
  const mention = target.closest<HTMLElement>(".md-mention");
  if (mention) {
    event.preventDefault();
    const citeHandler = window.webkit?.messageHandlers?.rfCite;
    if (citeHandler) {
      citeHandler.postMessage(mention.dataset.mention ?? "");
      return;
    }
    showCard("项目引用", `<p>@${mention.dataset.mention ?? ""}</p><p class="muted">可从项目的「从 Zotero 导入」入口补齐文献。</p>`);
  }
});

function propertyKind(key: string, value: unknown): "list" | "date" | "id" | "link" | "text" {
  const k = key.toLowerCase();
  if (Array.isArray(value) || /tags?|authors?|refs?/.test(k)) return "list";
  if (/date|year|time|created|edited/.test(k)) return "date";
  if (/arxiv|doi|id|cite|ref/.test(k)) return "id";
  if (/url|link|site/.test(k)) return "link";
  return "text";
}

/** 与桌面 FrontMatterEditor 的 PropertyIcon 同款 20×20 线性图标。 */
function propertyIconSvg(kind: "list" | "date" | "id" | "link" | "text"): string {
  const paths: Record<string, string> = {
    list: '<path d="M7 5h9M7 10h9M7 15h9"/><path d="M3.5 5h.01M3.5 10h.01M3.5 15h.01" stroke-width="2.4"/>',
    date: '<rect x="3" y="4.5" width="14" height="12" rx="2"/><path d="M6.5 2.8v3.4M13.5 2.8v3.4M3 8.5h14"/>',
    id: '<path d="M5 3.5H3.5v13H5M15 3.5h1.5v13H15"/><path d="M8 6v8M11.5 6v8"/>',
    link: '<path d="m8.2 11.8 3.6-3.6M7 13.5l-1 1a2.8 2.8 0 0 1-4-4l3-3a2.8 2.8 0 0 1 4 0M13 6.5l1-1a2.8 2.8 0 0 1 4 4l-3 3a2.8 2.8 0 0 1-4 0" transform="translate(-.5 -.5) scale(.96)"/>',
    text: '<path d="M4 5V3.5h12V5M10 3.5v13M7 16.5h6"/>',
  };
  return `<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[kind]}</svg>`;
}

function appendFrontMatterRow(section: HTMLElement, key: string, value: unknown, cite = false) {
  const row = document.createElement("div");
  row.className = "md-fm-row";
  const icon = document.createElement("span");
  icon.className = "md-fm-icon";
  icon.innerHTML = propertyIconSvg(cite ? "id" : propertyKind(key, value));
  const name = document.createElement("span");
  name.className = "md-fm-key";
  name.textContent = key;
  const content = document.createElement("span");
  content.className = "md-fm-value";
  if (cite) {
    const chip = document.createElement("span");
    chip.className = "md-fm-chip md-fm-cite";
    chip.textContent = frontMatterEditText(value);
    content.appendChild(chip);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      const chip = document.createElement("span");
      chip.className = "md-fm-chip";
      chip.textContent = frontMatterEditText(item);
      content.appendChild(chip);
    }
  } else {
    content.textContent = frontMatterEditText(value);
  }
  row.append(icon, name, content);
  section.appendChild(row);
}

/** iOS 保持静态、安全的 Notion 式属性区；React 属性编辑器不进入 WKWebView。 */
function mobileFrontMatter(source: string, baseRel: string): HTMLElement | null {
  const data = splitFrontMatter(source);
  if (!data.present) return null;
  const section = document.createElement("section");
  section.className = "mobile-fm";
  if (data.error) appendFrontMatterRow(section, "Frontmatter", `解析失败：${data.error}`);
  for (const field of data.fields) appendFrontMatterRow(section, field.key, field.value);
  const citeKey = citeKeyOfRel(baseRel);
  if (citeKey) appendFrontMatterRow(section, "引用", citeKey, true);
  return section.childElementCount > 0 ? section : null;
}

function renderOutline() {
  const outline = document.getElementById("outline-list")!;
  outline.replaceChildren();
  for (const item of symbols.outline) {
    const link = document.createElement("a");
    link.href = `#${item.anchor}`;
    link.textContent = item.text;
    link.style.paddingLeft = `${Math.max(0, item.level - 1) * 12 + 12}px`;
    link.addEventListener("click", () => document.getElementById("reader-outline")!.classList.remove("visible"));
    outline.appendChild(link);
  }
  document.getElementById("outline-button")!.hidden = symbols.outline.length === 0;
}

async function hydrateImagesInBackground(
  rootEls: HTMLElement[],
  root: string,
  baseRel: string,
  ticket: number,
) {
  for (const el of rootEls) {
    if (ticket !== renderTicket) return;
    try {
      await hydrateImages(el, root, baseRel);
    } catch {
      // 单张图片失败不阻断其余页面。
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function pdfCacheKey(payload: RenderPayload, pageNo: number): string {
  return `${payload.root}\0${payload.baseRel}\0${pageNo}`;
}

function showPdfImage(article: HTMLElement, source: string, pageNo: number) {
  const back = article.querySelector<HTMLElement>(".paper-flip-back");
  if (!back) return;
  back.querySelector(".flip-back-message")?.remove();
  let image = back.querySelector<HTMLImageElement>(".flip-original-pdf");
  if (!image) {
    image = document.createElement("img");
    image.className = "flip-original-pdf";
    image.draggable = false;
    back.insertBefore(image, back.querySelector(".paper-page-foot"));
  }
  image.src = source;
  image.alt = `PDF 原稿第 ${pageNo} 页`;
}

async function ensurePdfPage(article: HTMLElement, payload: RenderPayload, pageNo: number) {
  const key = pdfCacheKey(payload, pageNo);
  const cached = pdfPageCache.get(key);
  if (cached) {
    showPdfImage(article, cached, pageNo);
    return;
  }
  const pending = pdfPagePending.get(key);
  if (pending) {
    // 深色/字号切换可能在新卡片上重渲染，而旧卡片的 PDF 请求尚未完成。
    // 挂到同一请求完成后，把缓存结果补到新卡片，避免永远停在“正在渲染”。
    return pending.then(() => {
      if (!article.isConnected) return;
      const source = pdfPageCache.get(key);
      if (source) showPdfImage(article, source, pageNo);
      else {
        const currentMessage = article.querySelector<HTMLElement>(".flip-back-message");
        if (currentMessage) currentMessage.textContent = "PDF 页面读取失败，请翻回 Markdown 后重试。";
      }
    });
  }
  const message = article.querySelector<HTMLElement>(".flip-back-message");
  if (message) message.textContent = `正在渲染 PDF 第 ${pageNo} 页…`;
  const task = (async () => {
    try {
      const source = await originalPdfPageDataUrl(payload.root, payload.baseRel, pageNo);
      pdfPageCache.set(key, source);
      if (article.isConnected) showPdfImage(article, source, pageNo);
    } catch (error) {
      const currentMessage = article.querySelector<HTMLElement>(".flip-back-message");
      if (currentMessage) {
        currentMessage.textContent = error instanceof Error ? error.message : String(error);
      }
    } finally {
      pdfPagePending.delete(key);
    }
  })();
  pdfPagePending.set(key, task);
  return task;
}

function updateFlipAccessibility(article: HTMLElement, pageNo: number) {
  const flipped = article.classList.contains("is-flipped");
  const button = article.querySelector<HTMLButtonElement>(".paper-flip-toggle");
  button?.setAttribute("aria-pressed", String(flipped));
  button?.setAttribute("aria-label", `第 ${pageNo} 页，${flipped ? "翻回 Markdown 阅读面" : "翻到 PDF 原稿面"}`);
  button?.setAttribute("title", flipped ? "翻回 Markdown" : "查看此页 PDF 原稿");
  article.querySelector(".paper-flip-front")?.setAttribute("aria-hidden", String(flipped));
  article.querySelector(".paper-flip-back")?.setAttribute("aria-hidden", String(!flipped));
}

function togglePageFlip(article: HTMLElement, payload: RenderPayload, pageNo: number) {
  if (article.classList.toggle("is-flipped")) flippedPages.add(pageNo);
  else flippedPages.delete(pageNo);
  updateFlipAccessibility(article, pageNo);
  if (article.classList.contains("is-flipped")) void ensurePdfPage(article, payload, pageNo);
}

function createPagedArticle(page: PaperPage, payload: RenderPayload): { article: HTMLElement; body: HTMLElement } {
  const article = document.createElement("article");
  article.className = "paper-page paper-flip-page";
  article.dataset.page = String(page.no);
  article.dataset.pageNo = String(page.no);
  if (flippedPages.has(page.no)) article.classList.add("is-flipped");

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "paper-flip-toggle";
  toggle.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5 10 3l7 3.5-7 3.4z"/><path d="m3 10 7 3.4 7-3.4M3 13.5l7 3.4 7-3.4"/></svg>';
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    togglePageFlip(article, payload, page.no);
  });
  article.appendChild(toggle);

  const stage = document.createElement("div");
  stage.className = "paper-flip-stage";
  const card = document.createElement("div");
  card.className = "paper-flip-card";
  const front = document.createElement("div");
  front.className = "paper-flip-face paper-flip-front";
  const body = document.createElement("div");
  body.className = "paper-page-body md-preview";
  body.innerHTML = page.html;
  front.appendChild(body);
  const frontFoot = document.createElement("footer");
  frontFoot.className = "paper-page-foot";
  frontFoot.textContent = `— ${page.no} —`;
  front.appendChild(frontFoot);

  const back = document.createElement("div");
  back.className = "paper-flip-face paper-flip-back";
  const label = document.createElement("div");
  label.className = "paper-flip-back-label";
  label.textContent = `PDF 原稿 · 第 ${page.no} 页`;
  back.appendChild(label);
  const message = document.createElement("div");
  message.className = "flip-back-message";
  message.textContent = "翻到此处后按需加载 PDF 原稿";
  back.appendChild(message);
  const backFoot = document.createElement("footer");
  backFoot.className = "paper-page-foot paper-flip-back-foot";
  backFoot.textContent = `— ${page.no} · PDF —`;
  back.appendChild(backFoot);

  card.append(front, back);
  stage.appendChild(card);
  article.appendChild(stage);
  updateFlipAccessibility(article, page.no);
  return { article, body };
}

// —— v0.8.27：融合稿右侧 note 气泡 + 锚点连线（对齐桌面 `note-card-rail` / 并排连线） ——

interface FusionBubble {
  note: string;
  coord: string | null;
  excerpt: string;
}

/** 与桌面 `parse_fusion_bubbles` 相同的数据源：只认 `## 读书笔记` 段内的 `<!-- rf-note {...} -->`。 */
function parseFusionBubbles(source: string): FusionBubble[] {
  const lines = source.split(/\r?\n/);
  const out: FusionBubble[] = [];
  let inSection = false;
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === "## 读书笔记") {
      inSection = true;
      i += 1;
      continue;
    }
    if (inSection && t.startsWith("## ")) inSection = false;
    if (inSection && t.startsWith("<!-- rf-note ") && t.endsWith("-->")) {
      try {
        const value = JSON.parse(t.slice("<!-- rf-note ".length, -3).trim()) as {
          note?: unknown;
          coord?: unknown;
        };
        const note = typeof value.note === "string" ? value.note : "";
        const coord = typeof value.coord === "string" ? value.coord : null;
        const excerpt: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const line = lines[j].trimEnd();
          if (line.startsWith("> ")) excerpt.push(line.slice(2));
          else if (line === ">") excerpt.push("");
          else break;
          j += 1;
        }
        if (note) out.push({ note, coord, excerpt: excerpt.join("\n") });
        i = j;
        continue;
      } catch {
        // 非法 JSON 的注释在桌面端同样被忽略。
      }
    }
    i += 1;
  }
  return out;
}

/** 给 节/定理/公式 锚点打 data-ref-anchor（页锚用 data-page-no / data-page-anchor）。 */
function annotateRefAnchors(scroller: HTMLElement) {
  for (const h of Array.from(scroller.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"))) {
    if (h.dataset.refAnchor) continue;
    const m = h.textContent?.trim().match(/^(\d+(?:\.\d+)*)\s*[.、]?\s+\S/);
    if (m) h.dataset.refAnchor = `sec:${m[1]}`;
  }
  for (const b of Array.from(scroller.querySelectorAll<HTMLElement>(".pb-block"))) {
    if (b.dataset.refAnchor) continue;
    const t = b.querySelector(".pb-block-title")?.textContent ?? "";
    const m = t.match(/^(?:定理|引理|命题|推论|定义|结论|Theorem|Lemma|Proposition|Corollary|Definition|Claim|Fact)\s*(\d+(?:\.\d+)*)/i);
    if (m) b.dataset.refAnchor = `thm:${m[1]}`;
  }
  for (const p of Array.from(scroller.querySelectorAll<HTMLElement>(".paper-page-body > p, .paper-page-body > div"))) {
    if (p.dataset.refAnchor) continue;
    const t = p.textContent?.trimEnd() ?? "";
    const m = t.match(/\((\d{1,3}(?:\.\d{1,3})?)\)\s*$/);
    if (m && (p.querySelector(".eqno") || p.querySelector(".katex-display"))) {
      p.dataset.refAnchor = `eq:${m[1]}`;
    }
  }
}

function noteAnchorLabel(coord: string): string {
  const kind = coord.split(":")[0] ?? "";
  const value = coord.split(":")[1] ?? "";
  const labels: Record<string, string> = {
    thm: "定理", lem: "引理", cor: "推论", prop: "命题", def: "定义", ass: "假设",
    rem: "注记", eg: "例", exa: "例题", sec: "§", eq: "", page: "第",
  };
  if (kind === "sec") return `§${value}`;
  if (kind === "eq") return `(${value})`;
  if (kind === "page") return `第 ${value} 页`;
  if (labels[kind]) return `${labels[kind]} ${value}`;
  return coord;
}

function findNoteAnchor(host: HTMLElement, key: string): HTMLElement | null {
  if (key.startsWith("page:")) {
    const no = key.slice(5);
    return host.querySelector<HTMLElement>(`.paper-page[data-page-no="${CSS.escape(no)}"]`)
      ?? host.querySelector<HTMLElement>(`[data-page-anchor="${CSS.escape(no)}"]`);
  }
  return host.querySelector<HTMLElement>(`[data-ref-anchor="${CSS.escape(key)}"]`)
    ?? host.querySelector<HTMLElement>(`[data-block-label="${CSS.escape(key)}"]`);
}

interface PlacedNoteGroup {
  key: string;
  label: string;
  drifted: boolean;
  anchor: HTMLElement;
  notes: FusionBubble[];
}

/**
 * 在融合稿右侧渲染气泡轨道：按锚点分组、绝对定位避免重叠、每个气泡用 SVG 曲线连回正文锚点。
 * 只读取 `payload.source` 里的 rf-note；不改动正文。
 */
function setupMobileNoteRail(host: HTMLElement, source: string): (() => void) | null {
  const bubbles = parseFusionBubbles(source);
  if (bubbles.length === 0) return null;

  const groupsByKey = new Map<string, PlacedNoteGroup>();
  const seen = new Set<string>();
  for (const bubble of bubbles) {
    if (!bubble.coord) continue;
    const direct = findNoteAnchor(host, bubble.coord);
    let key = bubble.coord;
    let anchor = direct;
    let drifted = false;
    if (!anchor) {
      const kind = bubble.coord.split(":")[0];
      const value = bubble.coord.split(":")[1];
      if (value) {
        for (const fallbackKind of ["thm", "eq", "sec", "page"]) {
          if (fallbackKind === kind) continue;
          const candidate = findNoteAnchor(host, `${fallbackKind}:${value}`);
          if (candidate) {
            key = `${fallbackKind}:${value}`;
            anchor = candidate;
            drifted = true;
            break;
          }
        }
      }
    }
    if (!anchor) continue;
    const dedupe = `${key}\u0000${bubble.note}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const existing = groupsByKey.get(key);
    if (existing) {
      existing.notes.push(bubble);
    } else {
      groupsByKey.set(key, {
        key, label: noteAnchorLabel(key), drifted, anchor, notes: [bubble],
      });
    }
  }
  if (groupsByKey.size === 0) return null;

  const rail = document.createElement("aside");
  rail.className = "mobile-note-rail";
  rail.setAttribute("aria-label", "我的笔记");
  const links = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  links.setAttribute("class", "mobile-note-links");
  links.setAttribute("aria-hidden", "true");
  rail.appendChild(links);
  for (const group of groupsByKey.values()) {
    const el = document.createElement("div");
    el.className = "mobile-note-group";
    el.dataset.anchorKey = group.key;
    const head = document.createElement("div");
    head.className = "mobile-note-anchor";
    head.textContent = group.drifted ? `${group.label}（位置已变动）` : group.label;
    el.appendChild(head);
    for (const bubble of group.notes.slice(0, 3)) {
      const card = document.createElement("div");
      card.className = "mobile-note-card";
      card.dataset.noteRel = bubble.note;
      const src = document.createElement("span");
      src.className = "mobile-note-src";
      src.textContent = `笔记 · ${bubble.note.split("/").slice(-2, -1)[0] ?? ""}`;
      const body = document.createElement("span");
      body.className = "mobile-note-body";
      body.innerHTML = renderMdHtml(bubble.excerpt);
      card.append(src, body);
      el.appendChild(card);
    }
    if (group.notes.length > 3) {
      const more = document.createElement("div");
      more.className = "mobile-note-more";
      more.textContent = `还有 ${group.notes.length - 3} 处引用`;
      el.appendChild(more);
    }
    rail.appendChild(el);
  }
  host.appendChild(rail);

  let layoutRaf = 0;
  const layout = () => {
    layoutRaf = 0;
    if (!rail.isConnected) return;
    const hostRect = host.getBoundingClientRect();
    let previousBottom = -8;
    for (const el of Array.from(rail.querySelectorAll<HTMLElement>(".mobile-note-group"))) {
      const group = groupsByKey.get(el.dataset.anchorKey ?? "");
      if (!group) continue;
      const anchorRect = group.anchor.getBoundingClientRect();
      const wanted = anchorRect.top - hostRect.top;
      const top = Math.max(0, wanted, previousBottom + 8);
      el.style.top = `${top}px`;
      previousBottom = top + el.offsetHeight;
    }
    links.replaceChildren();
    links.setAttribute("viewBox", `0 0 ${host.clientWidth} ${host.offsetHeight}`);
    links.setAttribute("width", String(host.clientWidth));
    links.setAttribute("height", String(host.offsetHeight));
    for (const el of Array.from(rail.querySelectorAll<HTMLElement>(".mobile-note-group"))) {
      const group = groupsByKey.get(el.dataset.anchorKey ?? "");
      if (!group) continue;
      const anchorRect = group.anchor.getBoundingClientRect();
      const x1 = anchorRect.right - hostRect.left;
      const y1 = anchorRect.top - hostRect.top + Math.min(anchorRect.height, 28) / 2;
      for (const card of Array.from(el.querySelectorAll<HTMLElement>(".mobile-note-card"))) {
        const rect = card.getBoundingClientRect();
        const x2 = rect.left - hostRect.left;
        const y2 = rect.top - hostRect.top + Math.min(rect.height, 48) / 2;
        if (x2 <= x1 + 2) continue;
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", `M ${x1} ${y1} C ${x1 + 24} ${y1}, ${x2 - 24} ${y2}, ${x2} ${y2}`);
        links.appendChild(path);
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", String(x1));
        dot.setAttribute("cy", String(y1));
        dot.setAttribute("r", "2.5");
        links.appendChild(dot);
      }
    }
  };
  const schedule = () => {
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(layout);
  };
  const applyWidth = () => {
    const wide = window.innerWidth >= 760;
    host.classList.toggle("has-note-rail", wide);
    rail.style.display = wide ? "" : "none";
    links.style.display = wide ? "" : "none";
    if (wide) schedule();
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(host);
  window.addEventListener("resize", applyWidth);
  applyWidth();
  schedule();

  return () => {
    cancelAnimationFrame(layoutRaf);
    observer.disconnect();
    window.removeEventListener("resize", applyWidth);
    host.classList.remove("has-note-rail");
    rail.remove();
  };
}

let disposeMobileNoteRail: (() => void) | null = null;

// ---------- v0.9.1：选区工具条（对齐桌面 v0.13.0 段落操作条） ----------

interface MobileHighlight {
  quote: string;
  color?: string;
  type?: string;
  ok?: boolean;
  locator?: HighlightLocator;
}

interface MobileSelection {
  quote: string;
  anchor: string;
  slug: string;
  context: string;
  rect: DOMRect;
  md?: MdSelection;
}

let currentReaderPayload: RenderPayload | null = null;
let selectionTimer: number | null = null;
let selectionToolbar: HTMLElement | null = null;

const MOBILE_HIGHLIGHT_COLORS = [
  { id: "lemon", name: "柠檬黄", value: "#ffe58a" },
  { id: "peach", name: "杏桃", value: "#ffd8b5" },
  { id: "coral", name: "珊瑚", value: "#ffc8b8" },
  { id: "rose", name: "蔷薇", value: "#ffc9e3" },
  { id: "lilac", name: "丁香", value: "#dacfff" },
  { id: "sky", name: "天青", value: "#c4e2ff" },
  { id: "mint", name: "薄荷", value: "#bdebcf" },
  { id: "stone", name: "砂岩", value: "#e4dfd7" },
] as const;
const MOBILE_LEGACY_HIGHLIGHT_COLORS: Record<string, string> = {
  "#ffd400": "lemon",
  "#f19837": "peach",
  "#ff5252": "coral",
  "#e56eee": "rose",
  "#7c6ff0": "lilac",
  "#2ea8e5": "sky",
  "#5fb236": "mint",
  "#a6a6a6": "stone",
};
let mobileHighlightPalette: HTMLElement | null = null;

function readerErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readerAction<T>(action: string, extra: Record<string, unknown> = {}): Promise<T> {
  const payload = currentReaderPayload;
  const handler = window.webkit?.messageHandlers?.rfReaderAction;
  if (!payload || !handler) throw new Error("iPad 阅读器桥不可用");
  let result = await handler.postMessage({
    action,
    root: payload.root,
    rel: payload.baseRel,
    ...extra,
  });
  // v0.9.1：Swift 侧为了保留 Rust 原始 JSON（含 snake_case）直接回传字符串。
  // 先兼容两种返回：已是对象（含 {error}）或 JSON 字符串 / 纯错误文本。
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      throw new Error(result);
    }
  }
  if (result && typeof result === "object" && "error" in result) {
    throw new Error(String((result as { error: unknown }).error));
  }
  return result as T;
}

function mobileNorm(value: string): string {
  return value.replace(/\s+/gu, "");
}

/** 与桌面 fusion.ts applyHighlights 同一算法：跨文本节点切段包裹 <mark class="rf-hl">。 */
function applyMobileHighlights(host: HTMLElement, highlights: MobileHighlight[]): void {
  if (!host.isConnected) return;
  host.querySelectorAll("mark.rf-hl").forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  });
  host.normalize();
  // 新式 locator 高亮用 overlay（不拆 KaTeX）；旧 Zotero/引文高亮沿用 mark 引文匹配。
  setMdHighlightOverlay(host, highlights);
  const items = highlights
    .filter((h) => !h.locator)
    .map((h) => ({ norm: mobileNorm(String(h.quote ?? "")), color: h.color || "#ffe58a", quote: String(h.quote ?? "").trim() }))
    .filter((h) => h.norm.length >= 4);
  if (!items.length) return;
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let node: Node | null = null;
  while ((node = walker.nextNode())) {
    const parent = (node as Text).parentElement;
    if (!parent || parent.closest("script,style,pre,code,.katex,textarea")) continue;
    nodes.push(node as Text);
  }
  if (!nodes.length) return;
  let norm = "";
  const map: { ni: number; off: number }[] = [];
  for (let ni = 0; ni < nodes.length; ni++) {
    const data = nodes[ni].data;
    for (let off = 0; off < data.length; off++) {
      if (/\s/.test(data[off])) continue;
      norm += data[off];
      map.push({ ni, off });
    }
  }
  if (!norm.length) return;
  const perNode = new Map<number, { s: number; e: number; color: string; quote: string }[]>();
  const addRange = (ni: number, s: number, e: number, color: string, quote: string) => {
    if (e - s < 2) return;
    const list = perNode.get(ni);
    if (list) list.push({ s, e, color, quote });
    else perNode.set(ni, [{ s, e, color, quote }]);
  };
  for (const it of items) {
    let from = 0;
    for (let k = 0; k < 8; k++) {
      const i = norm.indexOf(it.norm, from);
      if (i < 0) break;
      const start = map[i];
      const end = map[i + it.norm.length - 1];
      if (start.ni === end.ni) {
        addRange(start.ni, start.off, end.off + 1, it.color, it.quote);
      } else {
        let cur = start;
        while (cur.ni !== end.ni) {
          addRange(cur.ni, cur.off, nodes[cur.ni].data.length, it.color, it.quote);
          cur = { ni: cur.ni + 1, off: 0 };
        }
        addRange(end.ni, 0, end.off + 1, it.color, it.quote);
      }
      from = i + it.norm.length;
    }
  }
  for (const [ni, raw] of perNode) {
    raw.sort((a, b) => a.s - b.s || b.e - a.e);
    let prevEnd = 0;
    const live: { s: number; e: number; color: string; quote: string }[] = [];
    for (const r of raw) {
      const s = Math.max(r.s, prevEnd);
      if (r.e - s >= 2) live.push({ s, e: r.e, color: r.color, quote: r.quote });
      prevEnd = Math.max(prevEnd, r.e);
    }
    const text = nodes[ni];
    for (let k = live.length - 1; k >= 0; k--) {
      const r = live[k];
      const mid = text.splitText(r.s);
      mid.splitText(r.e - r.s);
      const mark = document.createElement("mark");
      mark.className = "rf-hl";
      mark.dataset.hlQuote = r.quote;
      mark.dataset.hlColor = r.color;
      // 与桌面一致：色卡是固定的浅色高亮底，直接使用，不再用 40% 透明混色。
      // 深色主题下也使用深墨色文字，保证浅底上的对比度。
      mark.style.background = r.color;
      mark.style.color = "#1c1a17";
      mid.parentNode?.replaceChild(mark, mid);
      mark.appendChild(mid);
    }
  }
}

async function loadMobileHighlights(host: HTMLElement, ticket: number): Promise<void> {
  try {
    const highlights = await readerAction<MobileHighlight[]>("highlights");
    if (ticket === renderTicket && host.isConnected && Array.isArray(highlights)) {
      applyMobileHighlights(host, highlights);
    }
  } catch {
    // 旧宿主或 sidecar 损坏时正文照常显示；不阻塞阅读。
  }
}

function mobileHighlightColorFor(color?: string | null): (typeof MOBILE_HIGHLIGHT_COLORS)[number] {
  const value = (color ?? "").trim().toLowerCase();
  const exact = MOBILE_HIGHLIGHT_COLORS.find((c) => c.value === value);
  if (exact) return exact;
  const legacyId = MOBILE_LEGACY_HIGHLIGHT_COLORS[value];
  if (legacyId) return MOBILE_HIGHLIGHT_COLORS.find((c) => c.id === legacyId) ?? MOBILE_HIGHLIGHT_COLORS[0];
  return MOBILE_HIGHLIGHT_COLORS[0];
}

function removeMobileHighlightPalette(): void {
  mobileHighlightPalette?.remove();
  mobileHighlightPalette = null;
}

function cancelPendingSelectionToolbar(): void {
  if (selectionTimer !== null) {
    window.clearTimeout(selectionTimer);
    selectionTimer = null;
  }
}

interface MobileHighlightPaletteOpts {
  rect: DOMRect;
  quote: string;
  /** 未提供表示从选区新建高亮；提供表示对已有 mark 点按换色/取消。 */
  existingColor?: string;
  locator?: HighlightLocator;
}

/** 8 色横向色卡：新建高亮选色；已有高亮时当前色 pressed，再点取消，点其它色即时切换。 */
function showMobileHighlightPalette(opts: MobileHighlightPaletteOpts): void {
  removeMobileHighlightPalette();
  removeSelectionToolbar();
  cancelPendingSelectionToolbar();
  const bar = document.createElement("div");
  bar.id = "rf-mobile-hl-colors";
  bar.className = "rf-mobile-hl-colors";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "高亮颜色");
  const existing = opts.existingColor !== undefined;
  const current = mobileHighlightColorFor(opts.existingColor);
  for (const c of MOBILE_HIGHLIGHT_COLORS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rf-mobile-hl-color";
    button.dataset.rfHighlightColor = c.id;
    button.dataset.color = c.value;
    button.setAttribute("aria-label", `${c.name}高亮颜色`);
    button.setAttribute("aria-pressed", existing && current.id === c.id ? "true" : "false");
    button.title = existing && current.id === c.id ? `${c.name} · 再次点击取消高亮` : c.name;
    const dot = document.createElement("span");
    dot.className = "rf-mobile-hl-dot";
    dot.style.background = c.value;
    button.appendChild(dot);
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void pickMobileHighlightColor(c, opts.quote, existing, existing && current.id === c.id, button, opts.locator);
    });
    bar.appendChild(button);
  }
  document.body.appendChild(bar);
  mobileHighlightPalette = bar;
  const width = bar.offsetWidth || 300;
  const height = bar.offsetHeight || 42;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, opts.rect.left + opts.rect.width / 2 - width / 2));
  const topAbove = opts.rect.top - height - 10;
  const top = topAbove >= 8 ? topAbove : Math.min(window.innerHeight - height - 8, opts.rect.bottom + 10);
  bar.style.left = `${left}px`;
  bar.style.top = `${Math.max(8, top)}px`;
}

async function pickMobileHighlightColor(
  color: (typeof MOBILE_HIGHLIGHT_COLORS)[number],
  quote: string,
  existing: boolean,
  remove: boolean,
  button: HTMLButtonElement,
  locator?: HighlightLocator,
): Promise<void> {
  const host = document.getElementById("paper-host");
  if (!host) return;
  button.disabled = true;
  try {
    let res: { highlights: MobileHighlight[]; added?: boolean; updated?: boolean; removed?: boolean };
    if (remove) {
      res = await readerAction<typeof res>("removeHighlight", { quote });
    } else if (existing) {
      res = await readerAction<typeof res>("setHighlightColor", { quote, color: color.value });
    } else {
      res = await readerAction<typeof res>("addHighlight", { quote, color: color.value, locator: locator ? JSON.stringify(locator) : "" });
      if (res.added === false) {
        // 选中的文字可能已经高亮：直接切换为这次选的颜色，而不是丢回「已划线」提示。
        res = await readerAction<typeof res>("setHighlightColor", { quote, color: color.value });
      }
    }
    applyMobileHighlights(host, res.highlights ?? []);
    showMobileToast(remove ? "已取消高亮" : existing ? `已切换为${color.name}` : `已高亮为${color.name}`);
    removeMobileHighlightPalette();
    window.getSelection()?.removeAllRanges();
  } catch (error) {
    showMobileToast(`高亮失败：${readerErrorText(error)}`);
    button.disabled = false;
  }
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  const mark = target?.closest?.("mark.rf-hl") as HTMLElement | null;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return;
  const hit = mark ? null : mdHighlightAtPoint(event.clientX, event.clientY);
  if (!mark && !hit) return;
  const quote = mark ? (mark.dataset.hlQuote ?? mark.textContent ?? "").trim() : hit!.quote;
  if (!quote) return;
  event.preventDefault();
  event.stopPropagation();
  showMobileHighlightPalette({
    rect: mark
      ? mark.getBoundingClientRect()
      : mdHighlightRectAtPoint(event.clientX, event.clientY) ?? new DOMRect(event.clientX, event.clientY, 1, 1),
    quote,
    existingColor: mark ? (mark.dataset.hlColor ?? "") : hit!.color,
    locator: hit?.locator,
  });
});

document.addEventListener("pointerdown", (event) => {
  const target = event.target as HTMLElement | null;
  if (!target?.closest?.("#rf-mobile-hl-colors")) removeMobileHighlightPalette();
}, true);

function selectionStartElement(range: Range): HTMLElement | null {
  const node = range.startContainer;
  return node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
}

function selectionAnchorFor(range: Range, startEl: HTMLElement): string {
  const host = document.getElementById("paper-host");
  if (!host) return "";
  const direct = startEl.closest<HTMLElement>("[data-ref-anchor],[data-block-label]");
  if (direct) {
    if (direct.dataset.refAnchor) return direct.dataset.refAnchor;
    if (direct.dataset.blockLabel) return direct.dataset.blockLabel;
  }
  if (startEl.closest(".paper-page[data-page-no]")) {
    const page = startEl.closest<HTMLElement>(".paper-page[data-page-no]");
    if (page?.dataset.pageNo) return `page:${page.dataset.pageNo}`;
  }
  let last: HTMLElement | null = null;
  for (const candidate of Array.from(
    host.querySelectorAll<HTMLElement>("[data-ref-anchor],[data-block-label],[data-page-anchor]"),
  )) {
    if (candidate.contains(range.startContainer)) {
      last = candidate;
      continue;
    }
    if (candidate.compareDocumentPosition(range.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING) {
      last = candidate;
    }
  }
  if (!last) return "";
  if (last.dataset.refAnchor) return last.dataset.refAnchor;
  if (last.dataset.blockLabel) return last.dataset.blockLabel;
  if (last.dataset.pageAnchor) return `page:${last.dataset.pageAnchor}`;
  return "";
}

function selectionContextFor(startEl: HTMLElement): string {
  const block = startEl.closest<HTMLElement>(
    "p,li,blockquote,h1,h2,h3,h4,h5,h6,pre,table,.pb-block,.katex-display",
  );
  if (!block) return "";
  const parent = block.parentElement;
  if (!parent) return (block.textContent ?? "").slice(0, 1600);
  const children = Array.from(parent.children).filter(
    (el) => !el.matches(".mobile-page-anchor,.paper-page-foot,.paper-flip-toggle,.note-rail"),
  );
  const at = children.indexOf(block);
  const from = Math.max(0, at - 2);
  const to = Math.min(children.length, at + 3);
  const scope = children.slice(from, to);
  if (scope.length) {
    try {
      const host = document.getElementById("paper-host");
      const r = document.createRange();
      r.setStartBefore(scope[0]);
      r.setEndAfter(scope[scope.length - 1]);
      const md = host ? readMdSelection(host, r) : null;
      if (md?.text) return md.text.slice(0, 1800);
    } catch {
      // 旧 DOM 结构回退到 textContent。
    }
  }
  return scope.map((el) => (el.textContent ?? "").trim()).join("\n").slice(0, 1800);
}

function mobileSelection(): MobileSelection | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const host = document.getElementById("paper-host");
  if (!host || !host.contains(range.commonAncestorContainer)) return null;
  const startEl = selectionStartElement(range);
  if (!startEl) return null;
  if (!startEl.closest(".paper-page-body")) return null;
  if (startEl.closest("button,input,textarea,select,.paper-flip-back,.paper-page-foot,.mobile-note-rail,.mobile-note-links")) return null;
  const md = readMdSelection(host, range);
  const quote = md?.text ?? range.toString().replace(/\s+/gu, " ").trim();
  if (quote.length < 2) return null;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const rel = currentReaderPayload?.baseRel ?? "";
  const slug = (citeKeyOfRel(rel) ?? "").replace(/^@/, "") || (rel.split("/").pop() ?? "").replace(/\.md$/i, "");
  return {
    quote,
    anchor: selectionAnchorFor(range, startEl),
    slug,
    context: selectionContextFor(startEl),
    rect,
    md: md ?? undefined,
  };
}

function removeSelectionToolbar(): void {
  selectionToolbar?.remove();
  selectionToolbar = null;
}

function showMobileToast(message: string): void {
  let el = document.getElementById("rf-mobile-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "rf-mobile-toast";
    el.className = "rf-mobile-toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add("visible");
  window.setTimeout(() => el?.classList.remove("visible"), 2400);
}

function flashMobileTarget(el: HTMLElement): void {
  el.classList.remove("flash-target-twice");
  void el.offsetWidth;
  el.classList.add("flash-target-twice");
  window.setTimeout(() => el.classList.remove("flash-target-twice"), 2000);
}

window.rfJumpToAnchor = (anchor: string): boolean => {
  const host = document.getElementById("paper-host");
  if (!host) return false;
  const el = findNoteAnchor(host, anchor);
  if (!el) return false;
  const page = el.closest<HTMLElement>(".paper-page[data-page-no]");
  if (page?.classList.contains("is-flipped")) {
    const pageNo = Number(page.dataset.pageNo);
    if (pageNo) togglePageFlip(page, payloadOfReader(), pageNo);
    window.setTimeout(() => {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      flashMobileTarget(el);
    }, 420);
  } else {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => flashMobileTarget(el), 420);
  }
  return true;
};

function askMobileNoteComment(sel: MobileSelection): Promise<string | null> {
  return new Promise((resolve) => {
    const old = document.getElementById("rf-mobile-note-prompt");
    old?.remove();
    const panel = document.createElement("div");
    panel.id = "rf-mobile-note-prompt";
    panel.className = "rf-mobile-note-prompt";
    const label = document.createElement("div");
    label.className = "rf-mobile-note-prompt-title";
    label.textContent = `加笔记 · ${sel.slug}#${sel.anchor}`;
    const quote = document.createElement("div");
    quote.className = "rf-mobile-note-prompt-quote";
    quote.textContent = sel.quote.slice(0, 220);
    const textarea = document.createElement("textarea");
    textarea.placeholder = "写一句评注…";
    textarea.rows = 3;
    const buttons = document.createElement("div");
    buttons.className = "rf-mobile-note-prompt-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "primary";
    add.textContent = "添加";
    buttons.append(cancel, add);
    panel.append(label, quote, textarea, buttons);
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      panel.remove();
      resolve(value);
    };
    cancel.addEventListener("click", () => finish(null));
    add.addEventListener("click", () => {
      const value = textarea.value.trim();
      if (!value) {
        textarea.focus();
        return;
      }
      finish(value);
    });
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Escape") finish(null);
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) add.click();
    });
    document.body.appendChild(panel);
    // 批注弹窗就近弹出：锚定选区，优先下方，不够则翻到上方，并限制在视口内。
    const width = Math.min(window.innerWidth * 0.92, 430);
    panel.style.width = `${width}px`;
    const ph = panel.offsetHeight || 220;
    const rect = sel.rect;
    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
    let top = rect.bottom + 10;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, rect.top - ph - 10);
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    window.setTimeout(() => textarea.focus(), 60);
  });
}

async function copySelectionCite(sel: MobileSelection): Promise<void> {
  const text = `${sel.quote} (${sel.slug}#${sel.anchor})`;
  await copyText(text, "已复制引文");
}

async function copyText(text: string, toast: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  showMobileToast(toast);
}

/** 与桌面 Tabler 线性图标同款；iPad 选区工具条只保留图标，`title`/`aria-label` 保留完整含义。 */
const SELECTION_ICON_PATHS: Record<string, string> = {
  // lucide: highlighter（与桌面 SelectionToolbar 同一枚图标）。
  highlight: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  note: '<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4"/><path d="M13.5 6.5l4 4"/><path d="M16 19h6"/><path d="M19 16v6"/>',
  ai: '<path d="M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2m-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6"/>',
  copy: '<path d="M7 9.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666"/><path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1"/>',
  copyText: '<path d="M9 5h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2h-2"/><path d="M9 5a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2"/>',
  lookup: '<path d="M19 4v16h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h12"/><path d="M19 16h-12a2 2 0 0 0 -2 2"/><path d="M9 8h6"/>',
  searchWeb: '<path d="M21 12a9 9 0 1 0 -9 9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h7.9"/><path d="M11.5 3a17 17 0 0 0 0 18"/><path d="M12.5 3a16.984 16.984 0 0 1 2.574 8.62"/><path d="M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M20.2 20.2l1.8 1.8"/>',
  translate: '<path d="M9 6.371c0 4.418 -2.239 6.629 -5 6.629"/><path d="M4 6.371h7"/><path d="M5 9c0 2.144 2.252 3.908 6 4"/><path d="M12 20l4 -9l4 9"/><path d="M19.1 18h-6.2"/><path d="M6.694 3l.793 .582"/>',
  share: '<path d="M3 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M15 6a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0"/><path d="M8.7 10.7l6.6 -3.4"/><path d="M8.7 13.3l6.6 3.4"/>',
  speak: '<path d="M15 8a5 5 0 0 1 0 8"/><path d="M17.7 5a9 9 0 0 1 0 14"/><path d="M6 15h-2a1 1 0 0 1 -1 -1v-4a1 1 0 0 1 1 -1h2l3.5 -4.5a.8 .8 0 0 1 1.5 .5v14a.8 .8 0 0 1 -1.5 .5l-3.5 -4.5"/>',
  original: '<path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4"/><path d="M5 21h14"/><path d="M5 18h14"/><path d="M5 15h14"/>',
  close: '<path d="M18 6l-12 12"/><path d="M6 6l12 12"/>',
};

function selectionIconSvg(kind: string): string {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SELECTION_ICON_PATHS[kind] ?? ""}</svg>`;
}

function showSelectionToolbar(): void {
  if (mobileHighlightPalette) return;
  removeSelectionToolbar();
  const sel = mobileSelection();
  if (!sel) return;
  const payload = currentReaderPayload;
  if (!payload) return;
  const bar = document.createElement("div");
  bar.id = "rf-mobile-sel-toolbar";
  bar.className = "rf-mobile-sel-toolbar";
  bar.setAttribute("role", "toolbar");
  const labels: [string, string, string][] = [
    ["highlight", "高亮", "highlight"],
    ["note", "加笔记", "note"],
    ["ai", "问 AI", "ai"],
    ["copy", "复制引用", "copy"],
    ["original", "看原页", "original"],
    ["copyText", "拷贝", "copyText"],
    ["lookup", "查询", "lookup"],
    ["translate", "翻译", "translate"],
    ["searchWeb", "搜索", "searchWeb"],
    ["share", "分享", "share"],
    ["speak", "朗读", "speak"],
  ];
  for (const [action, label, icon] of labels) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.action = action;
    button.innerHTML = selectionIconSvg(icon);
    button.setAttribute("aria-label", label);
    button.title = label;
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void runSelectionAction(action, sel, button);
    });
    bar.appendChild(button);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "rf-mobile-sel-close";
  close.innerHTML = selectionIconSvg("close");
  close.setAttribute("aria-label", "关闭选区工具条");
  close.title = "关闭";
  close.addEventListener("pointerdown", (event) => event.preventDefault());
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    removeSelectionToolbar();
    window.getSelection()?.removeAllRanges();
  });
  bar.appendChild(close);
  document.body.appendChild(bar);
  selectionToolbar = bar;
  const width = bar.offsetWidth || 320;
  const height = bar.offsetHeight || 42;
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, sel.rect.left + sel.rect.width / 2 - width / 2));
  const top = sel.rect.top >= height + 18
    ? sel.rect.top - height - 10
    : Math.min(window.innerHeight - height - 8, sel.rect.bottom + 10);
  bar.style.left = `${left}px`;
  bar.style.top = `${Math.max(8, top)}px`;
}

function scheduleSelectionToolbar(delay = 260): void {
  cancelPendingSelectionToolbar();
  if (mobileHighlightPalette) return;
  selectionTimer = window.setTimeout(() => {
    selectionTimer = null;
    if (mobileHighlightPalette) return;
    if (document.activeElement?.matches("textarea,input")) return;
    showSelectionToolbar();
  }, delay);
}

async function runSelectionAction(action: string, sel: MobileSelection, button: HTMLButtonElement): Promise<void> {
  const host = document.getElementById("paper-host");
  if (!host) return;
  if (action === "highlight") {
    showMobileHighlightPalette({ rect: sel.rect, quote: sel.quote, locator: sel.md?.locator });
    return;
  }
  if (action === "note") {
    if (!sel.anchor) {
      showMobileToast("这个位置没有可定位的锚点");
      return;
    }
    const comment = await askMobileNoteComment(sel);
    if (comment === null) return;
    button.disabled = true;
    try {
      const res = await readerAction<{ note_rel: string; anchor: string }>("paragraphNoteAdd", {
        anchor: sel.anchor,
        quote: sel.quote,
        comment,
      });
      showMobileToast(`已添加到 ${res.note_rel || "阅读笔记"}`);
      removeSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    } catch (error) {
      showMobileToast(`加笔记失败：${readerErrorText(error)}`);
      button.disabled = false;
    }
    return;
  }
  if (action === "ai") {
    const prompt = `请结合上下文解释下面这段内容：\n\n【来源文件】${currentReaderPayload?.baseRel ?? ""}\n【公式已按完整 LaTeX 语义单元提取】\n> ${sel.quote}\n\n${sel.context}\n\n（${sel.slug}#${sel.anchor}）`;
    try {
      await readerAction<void>("askAI", {
        prompt,
        quote: sel.quote,
        anchor: sel.anchor,
        context: sel.context,
        source: currentReaderPayload?.baseRel ?? "",
        md: sel.md,
      });
      removeSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    } catch (error) {
      showMobileToast(`无法打开问 AI：${readerErrorText(error)}`);
    }
    return;
  }
  if (action === "copy") {
    await copySelectionCite(sel);
    removeSelectionToolbar();
    window.getSelection()?.removeAllRanges();
    return;
  }
  if (action === "copyText") {
    await copyText(sel.quote, "已复制选区文字");
    removeSelectionToolbar();
    window.getSelection()?.removeAllRanges();
    return;
  }
  if (action === "lookup" || action === "translate" || action === "searchWeb" || action === "share" || action === "speak") {
    try {
      await readerAction<void>(action, { quote: sel.quote });
      removeSelectionToolbar();
      window.getSelection()?.removeAllRanges();
    } catch (error) {
      showMobileToast(`${action === "lookup" ? "查询" : action === "translate" ? "翻译" : action === "searchWeb" ? "搜索" : action === "share" ? "分享" : "朗读"}失败：${readerErrorText(error)}`);
    }
    return;
  }
  if (action === "original") {
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
    const startEl = range ? selectionStartElement(range) : null;
    const pageEl = startEl?.closest<HTMLElement>(".paper-page[data-page-no]");
    if (pageEl) {
      const pageNo = Number(pageEl.dataset.pageNo);
      try {
        await readerAction<void>("originalPage", { page: pageNo, quote: sel.quote });
      } catch (error) {
        showMobileToast(`无法打开原页：${readerErrorText(error)}`);
      }
      if (!pageEl.classList.contains("is-flipped")) togglePageFlip(pageEl, payloadOfReader(), pageNo);
      pageEl.scrollIntoView({ behavior: "smooth", block: "start" });
      flashMobileTarget(pageEl);
    } else {
      const anchorEl = startEl?.closest<HTMLElement>("[data-ref-anchor],[data-block-label]")
        ?? (sel.anchor ? findNoteAnchor(host, sel.anchor) : null);
      if (anchorEl) {
        anchorEl.scrollIntoView({ behavior: "smooth", block: "center" });
        flashMobileTarget(anchorEl);
      }
    }
    removeSelectionToolbar();
    window.getSelection()?.removeAllRanges();
  }
}

function payloadOfReader(): RenderPayload {
  if (!currentReaderPayload) throw new Error("阅读器尚未渲染");
  return currentReaderPayload;
}

document.addEventListener("selectionchange", () => {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) {
    if (selectionTimer !== null) {
      window.clearTimeout(selectionTimer);
      selectionTimer = null;
    }
    removeSelectionToolbar();
    return;
  }
  if (document.activeElement?.matches("textarea,input")) return;
  scheduleSelectionToolbar(260);
});
document.addEventListener("touchend", () => {
  if (window.getSelection() && !window.getSelection()!.isCollapsed) scheduleSelectionToolbar(80);
}, { passive: true });
document.addEventListener("mouseup", () => {
  if (window.getSelection() && !window.getSelection()!.isCollapsed) scheduleSelectionToolbar(80);
});
window.addEventListener("scroll", () => {
  removeSelectionToolbar();
  removeMobileHighlightPalette();
}, { passive: true });
window.addEventListener("resize", () => {
  removeSelectionToolbar();
  removeMobileHighlightPalette();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    removeSelectionToolbar();
    removeMobileHighlightPalette();
    document.getElementById("rf-mobile-note-prompt")?.remove();
  }
});

function currentVisiblePage(): number {
  const host = document.getElementById("paper-host");
  if (!host) return 1;
  const sel = currentPaged ? ".paper-page[data-page]" : ".mobile-page-anchor[data-page-anchor]";
  const attr = currentPaged ? "data-page" : "data-page-anchor";
  const els = Array.from(host.querySelectorAll<HTMLElement>(sel));
  if (!els.length) return 1;
  const anchorY = 120;
  let page = Number(els[0].getAttribute(attr)) || 1;
  for (const el of els) {
    if (el.getBoundingClientRect().top <= anchorY) page = Number(el.getAttribute(attr)) || page;
    else break;
  }
  return page;
}

let pageReportRaf = 0;
function reportCurrentPage(countOverride?: number): void {
  if (pageReportRaf) return;
  pageReportRaf = window.requestAnimationFrame(() => {
    pageReportRaf = 0;
    const host = document.getElementById("paper-host");
    const sel = currentPaged ? ".paper-page[data-page]" : ".mobile-page-anchor[data-page-anchor]";
    const count = countOverride ?? Math.max(1, host?.querySelectorAll(sel).length ?? 1);
    const page = currentVisiblePage();
    window.webkit?.messageHandlers?.rfPageChanged?.postMessage({ page, count });
    const input = document.getElementById("page-input") as HTMLInputElement | null;
    if (input && document.activeElement !== input) input.value = String(page);
  });
}

window.rfJumpToPage = (page: number): boolean => {
  const host = document.getElementById("paper-host");
  if (!host) return false;
  const safe = Math.max(1, Math.floor(page));
  const target = currentPaged
    ? host.querySelector<HTMLElement>(`.paper-page[data-page="${CSS.escape(String(safe))}"]`)
    : host.querySelector<HTMLElement>(`.mobile-page-anchor[data-page-anchor="${CSS.escape(String(safe))}"]`);
  if (!target) return false;
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  const input = document.getElementById("page-input") as HTMLInputElement | null;
  if (input) input.value = String(safe);
  reportCurrentPage();
  return true;
};

window.addEventListener("scroll", () => reportCurrentPage(), { passive: true });
window.addEventListener("resize", () => reportCurrentPage(), { passive: true });

window.renderMobileMarkdown = async (payload) => {
  const ticket = ++renderTicket;
  currentReaderPayload = payload;
  removeSelectionToolbar();
  removeMobileHighlightPalette();
  document.getElementById("rf-mobile-note-prompt")?.remove();
  if (selectionTimer !== null) {
    window.clearTimeout(selectionTimer);
    selectionTimer = null;
  }
  disposeMobileNoteRail?.();
  disposeMobileNoteRail = null;
  try {
    const identity = `${payload.root}\0${payload.baseRel}`;
    if (identity !== documentIdentity) {
      documentIdentity = identity;
      flippedPages.clear();
      foldedKeys.clear();
      pdfPageCache.clear();
      pdfPagePending.clear();
    }
    const paged = payload.paged !== false;
    const modeChanged = paged !== currentPaged;
    currentPaged = paged;
    document.body.dataset.theme = payload.dark ? "dark" : "light";
    const previousError = document.getElementById("reader-error")!;
    previousError.hidden = true;
    previousError.textContent = "";
    document.getElementById("reader-content")!.dataset.mode = paged ? "paged" : "continuous";
    document.documentElement.style.setProperty("--reader-scale", String(Math.min(1.6, Math.max(0.8, payload.fontScale || 1))));
    closeCard();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const doc = renderPaper(payload.source);
    const host = document.getElementById("paper-host")!;
    host.classList.toggle("is-continuous", !paged);
    const fragment = document.createDocumentFragment();
    const fm = mobileFrontMatter(payload.source, payload.baseRel);
    if (fm) fragment.appendChild(fm);
    const rootEls: HTMLElement[] = [];
    const flippedNow: HTMLElement[] = [];

    if (paged) {
      for (const page of doc.pages) {
        const { article, body } = createPagedArticle(page, payload);
        fragment.appendChild(article);
        rootEls.push(body);
        if (flippedPages.has(page.no)) flippedNow.push(article);
      }
    } else {
      const article = document.createElement("article");
      article.className = "paper-page paper-continuous";
      const body = document.createElement("div");
      body.className = "paper-page-body md-preview";
      // 连续模式也提供 page 锚点（桌面页锚用 data-page-no；这里补一个零高标记）。
      body.innerHTML = doc.pages
        .map((page) => `<div class="mobile-page-anchor" data-page-anchor="${page.no}" aria-hidden="true"></div>${page.html}`)
        .join("\n");
      article.appendChild(body);
      fragment.appendChild(article);
      rootEls.push(body);
    }

    symbols = postProcessPaper(doc, rootEls);
    renderOutline();
    host.replaceChildren(fragment);
    // v0.8.2：绑定围栏折叠点击，并按已记状态恢复（翻页/重渲染不丢失）
    bindFoldToggles(host);
    applyFoldedState(host);
    // v0.8.27：给 节/定理/公式 打锚点后，渲染融合稿右侧的 note 气泡与连线。
    annotateRefAnchors(host);
    disposeMobileNoteRail = setupMobileNoteRail(host, payload.source);
    const pageInput = document.getElementById("page-input") as HTMLInputElement;
    pageInput.max = String(Math.max(1, doc.pages.length));
    document.getElementById("page-form")!.hidden = !paged;
    if (ticket !== renderTicket) return { ok: true };
    document.getElementById("reader-loading")!.hidden = true;
    document.getElementById("reader-content")!.hidden = false;
    if (modeChanged) window.scrollTo({ top: 0, behavior: "instant" });
    for (const article of flippedNow) {
      void ensurePdfPage(article, payload, Number(article.dataset.page));
    }
    void hydrateImagesInBackground(rootEls, payload.root, payload.baseRel, ticket);
    void loadMobileHighlights(host, ticket);
    // 排版落位后回传当前页/总页数，供原生工具栏同步页码与翻页。
    window.setTimeout(() => {
      if (ticket === renderTicket) reportCurrentPage(doc.pages.length);
    }, 120);
    return { ok: true };
  } catch (error) {
    if (ticket === renderTicket) {
      document.getElementById("reader-loading")!.hidden = true;
      const failure = document.getElementById("reader-error")!;
      failure.hidden = false;
      failure.textContent = `阅读器渲染失败：${error instanceof Error ? error.message : String(error)}`;
    }
    return { ok: false, error: String(error) };
  }
};

document.getElementById("outline-button")!.addEventListener("click", () => {
  document.getElementById("reader-outline")!.classList.toggle("visible");
});
document.getElementById("outline-close")!.addEventListener("click", () => {
  document.getElementById("reader-outline")!.classList.remove("visible");
});
document.getElementById("page-form")!.addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.getElementById("page-input") as HTMLInputElement;
  const page = document.querySelector(`.paper-page[data-page="${CSS.escape(input.value)}"]`);
  page?.scrollIntoView({ behavior: "smooth", block: "start" });
});
