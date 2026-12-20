import { renderPaper, postProcessPaper, type PaperPage, type PaperSymbols } from "../../app/src/lib/paper";
import { hydrateImages } from "../../app/src/lib/markdownRender";
import { frontMatterEditText, splitFrontMatter } from "../../app/src/lib/frontMatter";
import { citeKeyOfRel } from "../../app/src/lib/citeKey";
import { originalPdfPageDataUrl } from "./mobileBridge";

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

window.renderMobileMarkdown = async (payload) => {
  const ticket = ++renderTicket;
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
      body.innerHTML = doc.pages.map((page) => page.html).join("\n");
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
