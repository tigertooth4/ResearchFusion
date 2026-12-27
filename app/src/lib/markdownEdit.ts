// Notion 式块编辑支撑：渲染面（contenteditable HTML）↔ Markdown 双向转换 + 输入即转换规则
import TurndownService from "turndown";
// @ts-expect-error turndown-plugin-gfm 无类型声明
import { gfm } from "turndown-plugin-gfm";
import { renderMdHtml } from "./markdownRender";

const td = new TurndownService({
  headingStyle: "atx",
  hr: "---",
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  fence: "```",
  emDelimiter: "*",
  strongDelimiter: "**",
  linkStyle: "inlined",
});
td.use(gfm); // 表格 / 删除线 / 任务列表回写
// 渲染模式是「所见即所得的活 Markdown」：行首 # 就是标题、_x_/_x_ 就是斜体——
// 回写时绝不做反斜杠转义（turndown 默认会把 \#、\_ 写进 .md，下次渲染标题/强调全丢）。
// 代价：字面量恰好形如标记符的文本会在重渲染时被解释（Obsidian 活预览同款语义）。
td.escape = (s: string) => s;

/** 页锚点占位：`<!-- page N of M -->` 在渲染面里变成零宽 span（浏览器 contenteditable 会丢注释节点；marked 输出后常紧贴下一个块，故不加行锚） */
const PAGE_RE = /<!--\s*page\s+(\d+)\s+of\s+(\d+)\s*-->/g;

/** Markdown body → 可编辑 HTML（页锚点注释转零宽 span） */
export function bodyToEditableHtml(markdownBody: string): string {
  return markdownBody.replace(PAGE_RE, (_m, n: string, t: string) =>
    `<span data-rh-page="${n}" data-rh-total="${t}" class="md-page-anchor" contenteditable="false"></span>`,
  );
}

/** 可编辑 HTML → Markdown body（span 还原为页锚点注释；@气泡 还原为纯文本） */
export function editableHtmlToBody(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  // v0.11.49：列表控制符揭示标记是纯视觉装饰，回写前剥掉（否则字面 "- "/“N. ”会进 md）
  clone.querySelectorAll(".md-li-mark").forEach((el) => el.remove());
  // CAS 代码块还原：剥掉注水挂载的运行按钮/输出（React 内容不得进 md），
  // 用 data-cas-lang + .cas-code 原文拼回 ```lang 围栏。须在 turndown 循环前替换为文本节点。
  clone.querySelectorAll(".cas-block").forEach((el) => {
    const lang = (el.getAttribute("data-cas-lang") ?? "").trim();
    const code = el.querySelector(".cas-code code")?.textContent ?? "";
    el.replaceWith(document.createTextNode("```" + lang + "\n" + code + "\n```"));
  });
  // KaTeX 公式还原：annotation 里存着原始 TeX，用它替换整个 .katex 结构
  // （.katex-display → $$…$$ 块级；行内 .katex → $…$）
  clone.querySelectorAll(".katex").forEach((el) => {
    const katexEl = el as HTMLElement;
    const display = katexEl.closest(".katex-display") != null || katexEl.classList.contains("katex-display");
    const ann = katexEl.querySelector("annotation[encoding='application/x-tex']");
    const tex = (ann?.textContent ?? "").trim();
    if (!tex) return;
    const wrapper = document.createElement("span");
    wrapper.textContent = display ? `$$${tex}$$` : `$${tex}$`;
    katexEl.replaceWith(wrapper);
  });
  // 注水图片还原：data URL 不得回写进 md——src 恢复为 data-rh-img 的项目相对路径
  clone.querySelectorAll("img[data-rh-img]").forEach((el) => {
    const img = el as HTMLImageElement;
    img.setAttribute("src", img.getAttribute("data-rh-img") ?? "");
  });
  // @引用气泡 → 纯文本（保留 @slug（标签） 原文）
  clone.querySelectorAll(".md-mention").forEach((el) => {
    el.replaceWith(document.createTextNode(el.textContent ?? ""));
  });
  // v0.10.73：公式编号/引用可视化 span → 还原为 md 标签原文（data-eq-src 存的就是原文）
  clone.querySelectorAll(".md-eqref, .md-eqtag").forEach((el) => {
    el.replaceWith(document.createTextNode(el.getAttribute("data-eq-src") ?? el.textContent ?? ""));
  });
  // v0.11.72：块引用 chip → 还原为 [@…] 原文（data-thm-src 存的就是原文）
  clone.querySelectorAll(".md-thmref").forEach((el) => {
    el.replaceWith(document.createTextNode(el.getAttribute("data-thm-src") ?? el.textContent ?? ""));
  });
  // v0.11.72：高亮标签 strong → **文字** {#hl:key}（turndown 转 strong 前先拼回标签文本，
  // 否则 data-hl-label 属性被丢弃，标签就丢了）
  clone.querySelectorAll("strong[data-hl-label]").forEach((el) => {
    const k = el.getAttribute("data-hl-label") ?? "";
    const frag = document.createDocumentFragment();
    const s = document.createElement("strong");
    s.textContent = el.textContent ?? "";
    frag.appendChild(s);
    frag.appendChild(document.createTextNode(` {#hl:${k}}`));
    el.replaceWith(frag);
  });
  // 零宽页锚点 span → 注释文本节点
  clone.querySelectorAll(".md-page-anchor").forEach((el) => {
    el.replaceWith(document.createTextNode(`<!-- page ${el.getAttribute("data-rh-page")} of ${el.getAttribute("data-rh-total")} -->`));
  });
  // v0.11.15：Pandoc 围栏块结构 div → 还原 ::: {.kind …} … ::: 原文。
  // 注意 querySelectorAll 是文档序：外层先还原、内层（嵌套围栏）随子节点上移后仍会被遍历到。
  clone.querySelectorAll(".md-fence").forEach((el) => {
    const kindAttr = (el.getAttribute("data-fence-kind") ?? "").trim();
    const body = el.querySelector(".md-fence-body");
    const frag = document.createDocumentFragment();
    if (kindAttr && body) {
      // v0.11.17：按空格分词还原——首词是 kind，.cont / #label 原样保留。
      // （v0.11.15 的全局 replace 会把 "theorem .cont" 变成 "theorem ..cont" 双点，.cont 失效）
      const toks = kindAttr.split(/\s+/).filter(Boolean);
      frag.appendChild(document.createTextNode(`::: {.${toks.join(" ")}}`));
      for (const ch of Array.from(body.childNodes)) frag.appendChild(ch);
      frag.appendChild(document.createTextNode(":::"));
    } else if (body) {
      // 缺 kind 标记时不猜，剥壳保留内容
      for (const ch of Array.from(body.childNodes)) frag.appendChild(ch);
    }
    el.replaceWith(frag);
  });
  const parts: string[] = [];
  for (const node of Array.from(clone.childNodes)) {
    if (node.nodeType === Node.COMMENT_NODE) {
      const v = (node.nodeValue ?? "").trim();
      if (v) parts.push(`<!-- ${v} -->`);
      continue;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const v = (node.textContent ?? "").trim();
      if (v) parts.push(v);
      continue;
    }
    if (node instanceof HTMLElement) {
      // turndown 对「作为根传入的元素」不应用自身规则（只处理其子节点）——包一层再转
      const wrap = document.createElement("div");
      wrap.appendChild(node);
      const md = td.turndown(wrap).trimEnd();
      if (md) parts.push(md);
    }
  }
  // 零宽占位符（行内标题空正文用）与不换行空格（contenteditable 会把行首空格转成 \xa0）不能进 .md
  return parts.join("\n\n").replace(/\u200B/g, "").replace(/\u00A0/g, " ") + "\n";
}

// —— Notion 式输入规则：标记符 + 空格 即转换 ——

const BLOCK_TAGS = new Set(["P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "PRE"]);

function caretBlock(root: HTMLElement): { block: HTMLElement; before: string; after: string } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode) return null;
  const node = sel.anchorNode;
  if (!root.contains(node)) return null;
  let el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  while (el && el !== root && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement;
  if (!el || el === root || el.tagName === "PRE") return null;
  const r = document.createRange();
  r.selectNodeContents(el);
  try {
    r.setEnd(sel.anchorNode, sel.anchorOffset);
  } catch {
    return null;
  }
  const before = r.toString();
  const full = el.textContent ?? "";
  return { block: el, before, after: full.slice(before.length) };
}

function placeCaret(el: HTMLElement, offset: number) {
  const root = el.closest<HTMLElement>("[contenteditable]") ?? el;
  root.focus();
  const target = el.firstChild ?? el;
  const pos = Math.min(offset, target.textContent?.length ?? offset);
  // React 合成事件会在 keydown 派发后恢复旧选区——延迟到事件结束后设，避免被覆盖
  setTimeout(() => {
    const sel = window.getSelection();
    if (!sel) return;
    for (let i = 0; i < 2; i++) {
      sel.removeAllRanges();
      sel.collapse(target, pos);
      const a = sel.anchorNode;
      if (a === target || (a instanceof HTMLElement && (a === el || el.contains(a)))) return;
    }
  }, 0);
}

function replaceBlock(block: HTMLElement, newTag: string, keepHtml: string): HTMLElement {
  const el = document.createElement(newTag);
  el.innerHTML = keepHtml || "<br>";
  block.replaceWith(el);
  return el;
}

/**
 * 空格键按下时调用：块首标记符 → 标题/列表/引用/分割线。
 * 返回 true 表示已消费（阻止默认空格插入）。
 * 注意：空块必须留 <br> 占位——Chrome 对无 <br> 的空块输入会错落到前一文本块。
 */
export function applySpaceRule(root: HTMLElement): boolean {
  const hit = caretBlock(root);
  if (!hit) return false;
  const { block, before, after } = hit;
  const rest = () => (after.startsWith(" ") ? after.slice(1) : after);
  const fill = (el: HTMLElement): HTMLElement => {
    el.innerHTML = rest() || "<br>";
    return el;
  };
  const containingLi = block.closest("LI") as HTMLElement | null;

  if (/^[-+*]$/.test(before) || /^\d{1,9}\.$/.test(before)) {
    // 已处在列表项内、整项只有这个标记 → 直接剥掉（对应 Notion：列表项里再打序号无意义）
    const liParent = block.tagName === "LI" ? block.parentElement : null;
    if (liParent && (liParent.tagName === "UL" || liParent.tagName === "OL") && (block.textContent ?? "").trim() === before) {
      block.innerHTML = rest() || "<br>";
      placeCaret(block, 0);
      return true;
    }
    const tag = /^[-+*]$/.test(before) ? "UL" : "OL";
    const list = document.createElement(tag);
    if (tag === "OL") (list as HTMLOListElement).start = parseInt(before, 10);
    const li = fill(document.createElement("LI"));
    list.appendChild(li);
    if (containingLi) {
      // 列表项内 → 就地嵌套子列表
      block.textContent = "";
      containingLi.appendChild(list);
    } else {
      block.replaceWith(list);
    }
    placeCaret(li, 0);
    return true;
  }
  if (/^#{1,6}$/.test(before)) {
    // Obsidian 活预览式行内标题：# 变灰保留在原文里、不换行、不重建块（光标绝不落空），
    // 空格后的文字按级别放大显示；回写时 span 被 turndown 剥掉，md 里就是 "# 标题" 原文。
    const level = before.length;
    const restText = rest();
    const styled = buildInlineHeading(level, restText);
    if (containingLi) {
      const list = containingLi.closest("UL, OL")!;
      detachMarkerBlock(block, containingLi);
      list.insertAdjacentElement("afterend", styled);
    } else {
      block.replaceWith(styled);
    }
    // v0.11.50：同 applyInlinePair——键入态行内标题立即登记，光标移开才收起成 Hn
    revealedMap.set(root, styled);
    placeCaret(styled.querySelector(".md-hbody") as HTMLElement, 1); // 空格之后（空格在正文 span 内）
    return true;
  }
  if (before === ">") {
    const el = document.createElement("BLOCKQUOTE");
    const p = fill(document.createElement("P"));
    el.appendChild(p);
    if (containingLi) {
      const list = containingLi.closest("UL, OL")!;
      detachMarkerBlock(block, containingLi);
      list.insertAdjacentElement("afterend", el);
    } else {
      block.replaceWith(el);
    }
    placeCaret(p, 0);
    return true;
  }
  if (before === "---") {
    const hr = document.createElement("HR");
    const p = fill(document.createElement("P"));
    if (containingLi) {
      const list = containingLi.closest("UL, OL")!;
      detachMarkerBlock(block, containingLi);
      list.insertAdjacentElement("afterend", hr);
      hr.insertAdjacentElement("afterend", p);
    } else {
      block.replaceWith(hr, p);
    }
    placeCaret(p, 0);
    return true;
  }
  return false;
}

/** 构造行内标题块：灰色 # 标记 + 原级别字号的正文 span。
 * 空格放进正文 span 内部（回写 textContent 拼起来仍是 "## 标题"）；
 * 空正文时塞「空格+零宽占位」，光标落在空格后——零宽-only 节点 Blink 会重定位光标，不能踩。 */
function buildInlineHeading(level: number, restText: string): HTMLElement {
  const p = document.createElement("P");
  // v0.11.50：键入态行内标题也进活预览状态机（光标离开 → 收成真 Hn、# 隐去）
  p.classList.add("md-inline-h");
  const mark = document.createElement("span");
  // v0.11.48：带级别类名——# 标记字号与正文标题同字号（md-hmark-N 与 md-hbody-N 同尺寸）
  mark.className = `md-hmark md-hmark-${level}`;
  mark.textContent = "#".repeat(level);
  const body = document.createElement("span");
  body.className = `md-hbody md-hbody-${level}`;
  body.textContent = restText ? ` ${restText}` : " \u200B";
  p.append(mark, body);
  return p;
}

/** 移除仅含标记符的块；若列表项因此空置则一并移除 */
function detachMarkerBlock(block: HTMLElement, containingLi: HTMLElement) {
  if (block === containingLi) containingLi.remove();
  else {
    block.remove();
    if (!(containingLi.textContent ?? "").trim() && containingLi.children.length === 0) containingLi.remove();
  }
}

/**
 * 回车键按下时调用：空标题/引用块 回车 → 退回普通段落（Notion 行为）。
 */
export function applyEnterRule(root: HTMLElement): boolean {
  const hit = caretBlock(root);
  if (!hit) return false;
  const { block } = hit;
  if (!/^(H1|H2|H3|H4|H5|H6|BLOCKQUOTE)$/.test(block.tagName)) return false;
  if ((block.textContent ?? "").trim() !== "") return false;
  const p = replaceBlock(block, "P", "");
  placeCaret(p, 0);
  return true;
}

// —— 成对标识符行内即时渲染（Obsidian 活预览式）：_斜体_ *斜体* **粗体** ~~删除线~~ ——

const PAIR_STYLES: Record<string, { cls: string; minRun: number; maxRun: number }> = {
  "*": { cls: "md-pair-em", minRun: 1, maxRun: 2 },
  _: { cls: "md-pair-em", minRun: 1, maxRun: 2 },
  "~": { cls: "md-pair-del", minRun: 2, maxRun: 2 },
  // v0.11.49：行内代码反引号也走成对界定符即时渲染（灰显 `，正文等宽）
  "`": { cls: "md-pair-code", minRun: 1, maxRun: 1 },
};

/**
 * 每次输入后调用：光标前刚敲完一个收尾界定符且前面存在匹配的开启界定符时，
 * 把「开符 + 内容 + 闭符」包进 .md-pair（界定符灰显、内容按语义加样式）。
 * 纯视觉包裹——span 在回写时被 turndown 剥掉，md 原文不变。
 * 返回 true 表示本次完成了包裹（调用方视需要触发回写）。
 */
export function applyInlinePair(root: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
  const node = sel.anchorNode;
  if (!node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) return false;
  const parentEl = node.parentElement;
  if (!parentEl) return false;
  // 已在成对样式内（继续打字/刚包完）或代码块内：不动
  if (parentEl.closest(".md-pair, PRE, CODE")) return false;
  const text = (node as Text).data;
  const caret = sel.anchorOffset;
  const upto = text.slice(0, caret);
  // v0.11.49：字符类含反引号——`code` 也走成对即时渲染
  const tail = upto.match(/([*_~`])\1{0,1}(?!\1)$/);
  if (!tail) return false;
  const delim = tail[1];
  const runLen = tail[0].length;
  const spec = PAIR_STYLES[delim];
  if (runLen < spec.minRun || runLen > spec.maxRun) return false;
  const bodyStart = upto.length - runLen;
  // 从右往左找开启界定串：长度相同、串内不含界定符、内容非空白且不含界定符/换行
  let openAt = -1;
  for (let i = bodyStart - 1; i >= 0; i--) {
    if (text[i] !== delim) continue;
    const runEnd = i + runLen;
    if (runEnd > bodyStart) continue; // 与闭符重叠
    if (i - 1 >= 0 && text[i - 1] === delim) continue; // 属于更长的串
    if (runLen === 2 && text[i + 1] !== delim) continue; // ~~ 必须成对
    const content = text.slice(i + runLen, bodyStart);
    if (!content.trim() || content.includes(delim) || content.includes("\n")) continue;
    openAt = i;
    break;
  }
  if (openAt < 0) return false;
  // 视觉上与强调同级的粗体：* / _ 的双串用强样式（反引号恒用自身的 code 样式）
  const strong = delim !== "~" && delim !== "`" && runLen === 2;
  const mk = (cls: string, contentText: string): HTMLElement => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = contentText;
    return s;
  };
  const pair = document.createElement("span");
  pair.className = "md-pair";
  pair.append(
    mk("md-pair-mark", delim.repeat(runLen)),
    mk(strong ? "md-pair-strong" : spec.cls, text.slice(openAt + runLen, bodyStart)),
    mk("md-pair-mark", delim.repeat(runLen)),
  );
  const before = document.createTextNode(text.slice(0, openAt));
  const after = document.createTextNode(text.slice(caret));
  const frag = document.createDocumentFragment();
  frag.append(before, pair, after);
  (node as Text).replaceWith(frag);
  // 光标落到 pair 之后（闭符已敲完，继续打字应是普通文本——在 pair 内部 Blink 回车会克隆 span 结构）
  const parent = pair.parentNode!;
  const boundary = Array.prototype.indexOf.call(parent.childNodes, pair) + 1;
  // v0.11.50：包完立即登记为「当前开着的键入态」——否则首次光标移开时
  // revealedMap 里查无此 pair，updateLiveReveal 收不起它（波浪线永久晾在版面上的主因之一）
  revealedMap.set(root, pair);
  setTimeout(() => {
    const s = window.getSelection();
    if (!s || !root.contains(pair)) return;
    s.removeAllRanges();
    s.collapse(parent, boundary);
  }, 0);
  return true;
}

/**
 * 回车前调用：光标所在块若含行内样式 span（.md-pair / .md-hbody / .md-hmark），
 * 展开成纯文本并手动干净分行（当前块保留光标前文本，光标后文本进新段落）。
 * 否则 Blink/WebKit 的 InsertParagraphSeparator 会「穿过」行内 span 分裂，
 * 把样式结构克隆到下一段（下一段莫名继承斜体/标题字号，md 原文也被拆散）。
 * 返回 true 表示已处理（调用方须 preventDefault，不要再让浏览器默认分行）。
 */
export function unwrapStyledSpans(root: HTMLElement): boolean {
  const hit = caretBlock(root);
  if (!hit) return false;
  const { block, before, after } = hit;
  if (!block.querySelector(".md-pair, .md-hbody, .md-hmark")) return false;
  const beforeText = before;
  const afterText = after;
  block.querySelectorAll(".md-pair, .md-hbody, .md-hmark").forEach((el) => {
    el.replaceWith(document.createTextNode(el.textContent ?? ""));
  });
  block.normalize();
  if (block.tagName === "LI") {
    // 列表项内：只展开样式，分行交给浏览器（新 LI 不带样式克隆）
    let rest = beforeText.length;
    for (const node of Array.from(block.childNodes)) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const len = (node.textContent ?? "").length;
      if (rest <= len) {
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.collapse(node, rest);
        }
        return true;
      }
      rest -= len;
    }
    return true;
  }
  block.textContent = beforeText;
  if (!beforeText) block.innerHTML = "<br>";
  const next = document.createElement("P");
  next.textContent = afterText;
  if (!afterText) next.innerHTML = "<br>";
  block.after(next);
  placeCaret(next, 0);
  return true;
}

/** 粘贴纯文本（拦截富文本，避免外部样式污染） */
export function installPlainPaste(el: HTMLElement) {
  el.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") ?? "";
    document.execCommand("insertText", false, text);
  });
}

// —— Obsidian 活预览（live reveal）：光标进入特殊渲染元素 → 就地展开为带控制字符的源码；
//    光标离开 → 重新渲染回排版形态。目标元素：$…$ / $$…$$ 公式、#…###### 标题、_…_ / *…* / **…** / ~~…~~ / `…` 强调。
//    v0.11.50 起「文件载入渲染产物」（KaTeX / 真 Hn / em·strong·del / code）与「行内键入产物」
//    （.md-pair / .md-inline-h，见 applyInlinePair / buildInlineHeading）同处一个状态机：
//    光标在作用域内（含紧邻闭符之后）→ 控制符灰显；移开 → 一律收回排版形态
//    （界定符完好则重建语义元素，被改坏则摊平成纯文本——删光 ~~ 后样式残留即此修复）。
//    每个渲染根用 revealedMap 记住当前开着的元素（键入/揭示都会登记，至多一个）。 ——

const revealedMap = new WeakMap<HTMLElement, HTMLElement | null>();

/** (node, offset) 相对于 boundary 起点的文本字符偏移 */
function textOffsetWithin(boundary: HTMLElement, node: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(boundary);
  try {
    range.setEnd(node, offset);
  } catch {
    return 0;
  }
  return range.toString().length;
}

/** 把光标放到 el 内文本第 offset 个字符处 */
function placeCaretTextOffset(el: HTMLElement, offset: number) {
  const root = el.closest<HTMLElement>("[contenteditable]") ?? el;
  root.focus();
  let rest = offset;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode() as Text | null;
  let target: Node | null = null;
  let pos = 0;
  while (node) {
    const len = node.data.length;
    if (rest <= len) {
      target = node;
      pos = rest;
      break;
    }
    rest -= len;
    node = walker.nextNode() as Text | null;
  }
  if (!target) {
    target = el;
    pos = 0;
  }
  setTimeout(() => {
    const sel = window.getSelection();
    if (!sel) return;
    sel.removeAllRanges();
    sel.collapse(target, pos);
  }, 0);
}

// —— 揭示（rendered → source） ——

/** KaTeX → `$…$` / `$$…$$` 源码 span（.md-reveal-math） */
function revealMath(_root: HTMLElement, katexEl: HTMLElement): HTMLElement | null {
  const displayEl = katexEl.closest(".katex-display") as HTMLElement | null;
  const host = displayEl ?? katexEl;
  const ann = katexEl.querySelector("annotation[encoding='application/x-tex']");
  const tex = (ann?.textContent ?? "").trim();
  if (!tex) return null;
  const sel = window.getSelection();
  if (!sel || !sel.anchorNode) return null;
  const offset = textOffsetWithin(host, sel.anchorNode, sel.anchorOffset);
  const span = document.createElement("span");
  // v0.11.50：块级/行内分开打类——块级独占一行，行内与后续文字同排（此前用
  // 「p 唯一子元素」启发式判块级，把「行内公式独占一行的段落」误判成块级，虚线框挤断整行）
  span.className = displayEl ? "md-reveal-math md-reveal-math-display" : "md-reveal-math";
  span.textContent = displayEl ? `$$${tex}$$` : `$${tex}$`;
  host.replaceWith(span);
  placeCaretTextOffset(span, Math.min(offset, span.textContent?.length ?? offset));
  return span;
}

/** H1–H6 → 行内标题形态（灰 # 标记 + 原级别正文 span，textContent 拼起来仍是 "# 标题"） */
function revealHeading(_root: HTMLElement, block: HTMLElement): HTMLElement | null {
  const level = Number(block.tagName[1]);
  if (!(level >= 1 && level <= 6)) return null;
  const sel = window.getSelection();
  if (!sel || !sel.anchorNode) return null;
  const offset = textOffsetWithin(block, sel.anchorNode, sel.anchorOffset);
  const p = document.createElement("p");
  p.className = "md-reveal-h";
  const mark = document.createElement("span");
  // v0.11.48：带级别类名（同 buildInlineHeading，两处类名必须同步）
  mark.className = `md-hmark md-hmark-${level}`;
  mark.contentEditable = "false";
  mark.textContent = "#".repeat(level);
  const body = document.createElement("span");
  body.className = `md-hbody md-hbody-${level}`;
  const hadLeadingSpace = (block.textContent ?? "").startsWith(" ");
  if (!hadLeadingSpace) body.appendChild(document.createTextNode(" "));
  while (block.firstChild) body.appendChild(block.firstChild);
  if (!body.textContent) body.textContent = " \u200B";
  p.append(mark, body);
  block.replaceWith(p);
  // 正文前补了一个空格 → 光标偏移 +1（落在原位置）
  placeCaretTextOffset(p, Math.min(offset + (hadLeadingSpace ? 0 : 1), p.textContent?.length ?? 0));
  return p;
}

/** em / strong / del / code → .md-pair 形态（界定符灰显，textContent 仍是 _…_ 原文） */
function revealPair(_root: HTMLElement, el: HTMLElement): HTMLElement | null {
  const tag = el.tagName;
  // v0.11.49：CODE（行内代码）揭示为灰反引号成对形态
  const delim = tag === "EM" ? "*" : tag === "STRONG" ? "**" : tag === "CODE" ? "`" : "~~";
  const sel = window.getSelection();
  if (!sel || !sel.anchorNode) return null;
  const offset = textOffsetWithin(el, sel.anchorNode, sel.anchorOffset);
  const span = document.createElement("span");
  span.className = "md-pair md-reveal";
  const mk = (cls: string, text: string): HTMLElement => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    return s;
  };
  const bodyCls = tag === "EM" ? "md-pair-em" : tag === "STRONG" ? "md-pair-strong" : tag === "CODE" ? "md-pair-code" : "md-pair-del";
  const body = mk(bodyCls, "");
  while (el.firstChild) body.appendChild(el.firstChild);
  span.append(mk("md-pair-mark", delim), body, mk("md-pair-mark", delim));
  el.replaceWith(span);
  placeCaretTextOffset(span, offset + delim.length);
  return span;
}

// —— 收回（source → rendered） ——

/** 揭示态元素 → 纯文本（结构已被用户改坏时的兜底；textContent 与 md 原文一致） */
function unwrapToText(el: HTMLElement) {
  el.replaceWith(document.createTextNode(el.textContent ?? ""));
}

/** .md-reveal-math：重新 KaTeX 渲染；TeX 已坏则留作纯文本 */
function collapseMath(el: HTMLElement) {
  const src = el.textContent ?? "";
  if (!/^\$\$?[\s\S]*?\$\$?$/.test(src)) {
    unwrapToText(el);
    return;
  }
  const tmp = document.createElement("div");
  tmp.innerHTML = renderMdHtml(src);
  const hasErr = tmp.querySelector(".katex-error") != null;
  const kx = tmp.querySelector(".katex");
  if (hasErr || !kx) {
    unwrapToText(el);
    return;
  }
  // marked 会外包 <p>——剥掉，保持原处行内/块内位置
  const produced = tmp.children.length === 1 && tmp.firstElementChild?.tagName === "P"
    ? Array.from(tmp.firstElementChild.childNodes)
    : Array.from(tmp.childNodes);
  el.replaceWith(...produced);
}

/** .md-reveal-h：标记完好 → 恢复 Hn；标记被改坏 → 普通段落（textContent 即原文） */
function collapseHeading(el: HTMLElement) {
  const mark = el.querySelector(":scope > .md-hmark");
  const body = el.querySelector(":scope > .md-hbody");
  const markText = mark?.textContent ?? "";
  if (body && /^#{1,6}$/.test(markText) && el.children.length === 2) {
    const h = document.createElement(`H${markText.length}`);
    while (body.firstChild) h.appendChild(body.firstChild);
    // 去掉揭示时补在正文前的空格
    const first = h.firstChild;
    if (first && first.nodeType === Node.TEXT_NODE) {
      const t = (first as Text).data;
      if (t.startsWith(" ")) {
        if (t.length > 1) (first as Text).data = t.slice(1);
        else h.removeChild(first);
      }
    }
    el.replaceWith(h);
  } else {
    unwrapToText(el);
  }
}

/** .md-pair.md-reveal：两界定符完好且相等 → 恢复 em/strong/del；否则纯文本 */
function collapsePair(el: HTMLElement) {
  const kids = Array.from(el.children);
  if (
    kids.length === 3 &&
    kids[0].classList.contains("md-pair-mark") &&
    kids[2].classList.contains("md-pair-mark") &&
    kids[0].textContent === kids[2].textContent &&
    kids[0].textContent
  ) {
    const delim = kids[0].textContent!;
    // v0.11.49：反引号收回为 <code>（行内代码）；其余同前
    const tag = delim === "**" ? "STRONG" : delim === "~~" ? "DEL" : delim === "`" ? "CODE" : "EM";
    const inner = document.createElement(tag);
    while (kids[1].firstChild) inner.appendChild(kids[1].firstChild);
    el.replaceWith(inner);
  } else {
    unwrapToText(el);
  }
}

function collapseReveal(el: HTMLElement) {
  if (!el.isConnected) return;
  if (el.classList.contains("md-reveal-math")) collapseMath(el);
  // v0.11.50：键入态（.md-inline-h 行内标题 / 无 .md-reveal 的 .md-pair）与揭示态同收
  else if (el.classList.contains("md-reveal-h") || el.classList.contains("md-inline-h")) collapseHeading(el);
  else if (el.classList.contains("md-reveal") || el.classList.contains("md-pair")) collapsePair(el);
}

/** 光标处的可揭示元素（无则 null） */
function revealTargetAt(root: HTMLElement, sel: Selection): HTMLElement | null {
  const node = sel.anchorNode;
  if (!node) return null;
  const offset = sel.anchorOffset;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  if (!el) return null;
  // 已在揭示态里（含刚敲入的文本节点，其父链上有揭示 span）
  const inside = el.closest(".md-reveal-math, .md-reveal-h, .md-reveal") as HTMLElement | null;
  if (inside && root.contains(inside)) return inside;
  // v0.11.50：键入态行内标题（#+空格 输入产物）——光标在其内即视为目标
  const ih = el.closest(".md-inline-h") as HTMLElement | null;
  if (ih && root.contains(ih)) return ih;
  // v0.11.50：键入态成对标识符（_x_ / ~~x~~ / `x` 输入产物）——光标在其内即视为目标
  const tp = el.closest(".md-pair") as HTMLElement | null;
  if (tp && root.contains(tp)) return tp;
  // v0.11.50：光标紧邻 .md-pair 之后（元素边界 offset 或后随文本 offset 0）——
  // Obsidian 语义：贴着闭符仍算在作用域内，不收起；再移开才收起
  if (node.nodeType === Node.ELEMENT_NODE && offset > 0) {
    const prevSib = (node as HTMLElement).childNodes[offset - 1];
    if (prevSib instanceof HTMLElement && prevSib.classList.contains("md-pair") && root.contains(prevSib))
      return prevSib;
  } else if (node.nodeType === Node.TEXT_NODE && offset === 0) {
    const ps = node.previousSibling;
    if (ps instanceof HTMLElement && ps.classList.contains("md-pair") && root.contains(ps)) return ps;
  }
  const kx = el.closest(".katex") as HTMLElement | null;
  if (kx && root.contains(kx)) return kx;
  // 标题：光标所在块（向上找块级），是 Hn 才揭示
  let block: HTMLElement | null = el;
  while (block && block !== root && !/^(P|DIV|H1|H2|H3|H4|H5|H6|LI|BLOCKQUOTE|PRE)$/.test(block.tagName)) {
    block = block.parentElement;
  }
  if (block && root.contains(block) && /^H[1-6]$/.test(block.tagName)) return block;
  const pair = el.closest("em, strong, del, s") as HTMLElement | null;
  if (pair && root.contains(pair)) return pair;
  // v0.11.49：行内代码（pre 内的代码块不揭示——块级围栏原文太长，光标进去看 KaTeX/文本即可）
  const code = el.closest("code") as HTMLElement | null;
  if (code && !code.closest("pre") && root.contains(code)) return code;
  return null;
}

/**
 * 光标移动后调用（onKeyUp / onClick）：
 * 光标进入特殊渲染元素 → 揭示为源码；离开已揭示元素 → 重新渲染。
 * 只在光标折叠且位于 root 内时动作。
 */
export function updateLiveReveal(root: HTMLElement): void {
  const sel = window.getSelection();
  const prev = revealedMap.get(root) ?? null;
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !sel.anchorNode || !root.contains(sel.anchorNode)) {
    if (prev && prev.isConnected && document.activeElement !== root) return; // blur 时由 collapseAllReveals 处理
    return;
  }
  // v0.11.49：光标进/出列表项 → 灰显「- 」/「N. 」控制符（如 # 标记同款）
  syncScopeMarkers(root, sel.anchorNode);
  const target = revealTargetAt(root, sel);
  // 注意：target 与 prev 同为 null 时不能提前返回——晾着的键入态还需下面的兜底清扫
  if (target && target === prev) return;
  // 先收回上一个揭示（光标已不在其中）
  if (prev && prev.isConnected && !prev.contains(sel.anchorNode)) {
    collapseReveal(prev);
    if (revealedMap.get(root) === prev) revealedMap.set(root, null);
  }
  if (!target) {
    // v0.11.50 全局不变量：键入态控制符只在光标作用域内可见。走到这里说明光标已不在
    // 任何 .md-pair/.md-inline-h 内或紧邻（revealTargetAt 返回 null）——晾着的全部收起，
    // 不依赖 revealedMap 登记（登记丢失/绕过紧邻接触的跳跃也能收干净，双保险）。
    root.querySelectorAll<HTMLElement>(".md-pair, .md-inline-h").forEach((el) => collapseReveal(el));
    return;
  }
  let revealed: HTMLElement | null = null;
  // v0.11.50：键入态（.md-pair / .md-inline-h）本就处于源码形态，登记即可，不重新揭示
  if (
    target.classList.contains("md-reveal-math") ||
    target.classList.contains("md-reveal-h") ||
    target.classList.contains("md-reveal") ||
    target.classList.contains("md-pair") ||
    target.classList.contains("md-inline-h")
  ) {
    revealed = target; // 已在揭示/键入态
  } else if (target.classList.contains("katex")) {
    revealed = revealMath(root, target);
  } else if (/^H[1-6]$/.test(target.tagName)) {
    revealed = revealHeading(root, target);
  } else {
    revealed = revealPair(root, target);
  }
  revealedMap.set(root, revealed);
}

/**
 * v0.11.49：列表/引用控制符的光标揭示（与 # 标记同款灰色，如 # 那样）。
 * 光标进入 li → 行首插 contentEditable=false 的灰「- 」/「N. 」标记 span；离开即移除。
 * 标记只是视觉装饰：editableHtmlToBody 回写前必须剥掉（否则字面 "- "会进 md）。
 */
export function syncScopeMarkers(root: HTMLElement, caretNode: Node | null): void {
  root.querySelectorAll(".md-li-mark").forEach((el) => el.remove());
  if (!caretNode || !root.contains(caretNode)) return;
  const el = caretNode.nodeType === Node.ELEMENT_NODE ? (caretNode as HTMLElement) : caretNode.parentElement;
  const li = el?.closest("li") as HTMLElement | null;
  if (!li || !root.contains(li)) return;
  // 已有揭示标记（重复触发）则跳过
  if (li.querySelector(":scope > .md-li-mark")) return;
  const list = li.parentElement;
  const mark = document.createElement("span");
  mark.className = "md-li-mark";
  mark.contentEditable = "false";
  if (list?.tagName === "OL") {
    // 序号 = 在同级 li 中的位次（OL 的 start 属性一并计入）
    const start = parseInt(list.getAttribute("start") ?? "1", 10) || 1;
    const idx = Array.from(list.children).filter((c) => c.tagName === "LI").indexOf(li);
    mark.textContent = `${start + Math.max(idx, 0)}. `;
  } else {
    mark.textContent = "- ";
  }
  li.insertBefore(mark, li.firstChild);
}

/**
 * v0.11.48：揭示态标题的 # 个数被改动后，立即按新级别同步正文/标记的字号类
 * （md-hbody-N / md-hmark-N）——此前要等光标离开（collapse→重建 Hn）才反映，
 * 用户裁定「鼠标离开即更新」，输入时与 mouseleave 时都调本函数，即时生效。
 * 标记被改坏（非 1~6 个 #）时不动：交给 collapseHeading 兜底判段落。
 */
export function syncRevealHeadingLevel(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".md-reveal-h").forEach((el) => {
    if (!el.isConnected) return;
    const mark = el.querySelector(":scope > .md-hmark");
    const body = el.querySelector<HTMLElement>(":scope > .md-hbody");
    const markText = mark?.textContent ?? "";
    if (!body || !/^#{1,6}$/.test(markText)) return;
    const level = markText.length;
    const bodyCls = `md-hbody md-hbody-${level}`;
    if (body.className !== bodyCls) body.className = bodyCls;
    if (mark && mark.className !== `md-hmark md-hmark-${level}`) {
      mark.className = `md-hmark md-hmark-${level}`;
    }
  });
}

/** 失焦/切走时调用：收回全部揭示，保持渲染面是干净的排版形态 */
export function collapseAllReveals(root: HTMLElement): void {
  syncScopeMarkers(root, null); // v0.11.49：光标离开，列表控制符标记一并撤掉
  const prev = revealedMap.get(root);
  if (prev && prev.isConnected) collapseReveal(prev);
  revealedMap.set(root, null);
  // 兜底：任何残留的揭示/键入态元素一并收回（如节点被外部重建过）。
  // v0.11.50：键入态 .md-pair / .md-inline-h 也在其列——此前失焦只收 .md-reveal*，
  // 键入态界定符永远晾在版面上、样式残留（删光 ~~ 后删除线还在）只有切模式才消失。
  root
    .querySelectorAll<HTMLElement>(".md-reveal-math, .md-reveal-h, .md-reveal, .md-pair, .md-inline-h")
    .forEach((el) => collapseReveal(el));
}
