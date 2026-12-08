import { renderPaper, postProcessPaper, type PaperSymbols } from "../../app/src/lib/paper";
import { hydrateImages } from "../../app/src/lib/markdownRender";

interface RenderPayload {
  source: string;
  root: string;
  baseRel: string;
  dark: boolean;
  fontScale: number;
}

declare global {
  interface Window {
    renderMobileMarkdown(payload: RenderPayload): Promise<{ ok: boolean; error?: string }>;
  }
}

let symbols: PaperSymbols = { targets: new Map(), cites: new Map(), outline: [] };
let renderTicket = 0;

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
    // v0.6.0：点 @引文 → 交给原生层（本地 literature/<slug>/ 直接打开；
    // 没有则自动从 Zotero 拉取 PDF→Markdown 后打开）。无原生桥时维持原提示卡。
    const citeHandler = window.webkit?.messageHandlers?.rfCite;
    if (citeHandler) {
      citeHandler.postMessage(mention.dataset.mention ?? "");
      return;
    }
    showCard("项目引用", `<p>@${mention.dataset.mention ?? ""}</p><p class="muted">可从项目的「从 Zotero 导入」入口补齐文献。</p>`);
  }
});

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
  // 正文先上屏，图片逐页注入；避免一次性解码大量 base64 图片阻塞滚动和翻页。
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

window.renderMobileMarkdown = async (payload) => {
  const ticket = ++renderTicket;
  try {
    document.body.dataset.theme = payload.dark ? "dark" : "light";
    document.documentElement.style.setProperty("--reader-scale", String(Math.min(1.6, Math.max(0.8, payload.fontScale || 1))));
    closeCard();
    // 先让加载提示完成一帧绘制，再做同步的 Markdown/KaTeX 排版。
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const doc = renderPaper(payload.source);
    const host = document.getElementById("paper-host")!;
    const fragment = document.createDocumentFragment();
    if (doc.fmHtml.trim()) {
      const fm = document.createElement("section");
      fm.className = "mobile-fm";
      fm.innerHTML = doc.fmHtml;
      fragment.appendChild(fm);
    }
    const rootEls: HTMLElement[] = [];
    for (const page of doc.pages) {
      const article = document.createElement("article");
      article.className = "paper-page";
      article.dataset.page = String(page.no);
      const body = document.createElement("div");
      body.className = "paper-page-body md-preview";
      body.innerHTML = page.html;
      article.appendChild(body);
      const footer = document.createElement("footer");
      footer.className = "paper-page-foot";
      footer.textContent = doc.hasPages ? `${page.no} / ${page.total}` : "";
      article.appendChild(footer);
      fragment.appendChild(article);
      rootEls.push(body);
    }
    symbols = postProcessPaper(doc, rootEls);
    renderOutline();
    host.replaceChildren(fragment);
    if (ticket !== renderTicket) return { ok: true };
    // 首屏可交互优先：图片在后台注水，不再阻塞正文显示。
    document.getElementById("reader-loading")!.hidden = true;
    document.getElementById("reader-content")!.hidden = false;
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
