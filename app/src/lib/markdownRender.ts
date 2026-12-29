// Markdown → HTML 渲染统一入口：KaTeX 公式 + 项目内图片懒加载（data-rh-img 占位 → data URL 注水）
// 约定：
//  - 公式语法 `$...$` / `$$...$$`（MinerU/Pandoc 通用子集），KaTeX 渲染，失败降级原文红色显示
//  - 项目内图片：renderer 只输出 `data-rh-img="<原始相对路径>"`，src 留空；
//    由 hydrateImages() 异步换成 data URL。这样回写 md 时（editableHtmlToBody 还原 src）不会把
//    巨大的 base64 数据 URL 写进 .md 文件。
import { marked } from "marked";
import markedKatex from "marked-katex-extension";
import katex from "katex";
import "katex/dist/katex.min.css";
import { imageDataUrl, isMobileReader } from "./bridge";
import { isCasLang, kernelForLang } from "./kernels";
import { highlightCas } from "./casHighlight";
import { casBlockKey } from "./casIds";
import { mdastNormalizeEnabled, normalizeViaMdast } from "./mdastNormalize";
// v0.11.76：启发式环境段落提升（连续阅读视图与分页视图块样式一致）
import { promoteEnvBlocks, stripEnvLead } from "./envBlocks";
// v0.11.17：围栏开/闭判定与阅读模式卡片同源（fenceParse.ts），不再各自维护正则
import { fenceKind, bareCloseCols, fenceAttrString, fenceLabelText, BLOCK_KINDS } from "./fenceParse";

marked.use(
  markedKatex({
    nonStandard: true, // 允许 `$x$紧挨中文` 这类非标准紧邻
    throwOnError: false,
    strict: false,
    output: "htmlAndMathml",
  }),
);

// 项目内图片：占位 src，真实路径存 data-rh-img，等 hydrateImages 注水
marked.use({
  renderer: {
    image({ href, title, text }: { href: string; title?: string | null; text?: string }) {
      const safe = String(href).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      const t = (text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
      return `<img src="" data-rh-img="${safe}" alt="${t}"${title ? ` title="${String(title).replace(/"/g, "&quot;")}"` : ""}>`;
    },
    // marked-katex 不进入原始 HTML 节点（MinerU 的表格/表注常见）：给 raw HTML 容器
    // 打临时标记，parse 后只在这些节点里局部跑 KaTeX，不碰普通 Markdown 文本。
    html({ text }: { text: string }) {
      return markRawHtmlMathContainers(text);
    },
    // CAS 代码块（Wolfram 等）：命中内核语言标记时输出 TinyTalk 式卡片占位——
    // 头部（语言标签 + 运行按钮挂载点）→ 高亮代码 → 输出区（结果 + 临时 AI 对话挂载点）。
    // 运行/结果/对话由渲染后注水挂载；非 CAS 语言 return false 交回 marked 默认渲染。
    code({ text, lang }: { text: string; lang?: string | null }) {
      const l = (lang ?? "").trim().toLowerCase();
      // 缩略图（thumbDegrade）不做交互：交回 marked 默认代码块。
      if (!isCasLang(l) || thumbDegrade) return false;
      // 裁掉围栏内首尾空行（` ```lang\n\ncode\n\n``` ` 常由回写/粘贴带入）：渲染与回写都不留多余空行。
      const body = (text ?? "").replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
      const safeLang = l.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
      const kid = kernelForLang(l)?.id ?? l;
      // iOS 阅读器：无执行/对话交互，但保留静态高亮代码卡（多内核语言着色）。
      if (isMobileReader) {
        return (
          `<div class="cas-block cas-static" data-cas-lang="${safeLang}" data-cas-key="${casBlockKey(l, body)}">` +
          `<div class="cas-head"><span class="cas-lang" data-kernel="${kid}">${escapeHtmlText(l.toUpperCase())}</span></div>` +
          `<pre class="cas-code"><code>${highlightCas(body, l)}</code></pre>` +
          `</div>`
        );
      }
      return (
        `<div class="cas-block" data-cas-lang="${safeLang}" data-cas-key="${casBlockKey(l, body)}" contenteditable="false">` +
        `<div class="cas-head"><span class="cas-lang" data-kernel="${kid}">${escapeHtmlText(l.toUpperCase())}</span>` +
        `<span class="cas-head-actions" data-cas-actions></span></div>` +
        `<pre class="cas-code"><code>${highlightCas(body, l)}</code></pre>` +
        `<div class="cas-output" data-cas-output></div>` +
        `</div>`
      );
    },
  },
});

const RAW_HTML_MATH_ATTR = "data-rf-raw-math";
const RAW_HTML_MATH_SCOPE = `[${RAW_HTML_MATH_ATTR}]`;

function markRawHtmlMathContainers(text: string): string {
  // fencesToHtml 已经递归 renderMdHtml 了自己内部的数学；不要再把整棵 md-fence 当 raw HTML 重跑。
  if (/^<div[^>]*class=["'][^"']*md-fence/.test(text.trimStart())) return text;
  return text.replace(/<(table|figure|figcaption|div)(?=[\s>])/gi, `<$1 ${RAW_HTML_MATH_ATTR}`);
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** CAS 语言判定来自多内核目录（kernels.ts）；re-export 供渲染管线消费方与回归脚本使用。 */
export { isCasLang } from "./kernels";

// 缩略图静态降级开关：renderMdThumb 同步渲染期间置 true，CAS 围栏退回默认代码块（不挂交互岛）。
// renderMdHtml 全同步（marked.parse async:false），递归子渲染继承同一开关，作用域安全。
let thumbDegrade = false;

/** 原始 HTML 表格里 MinerU 偶有 `$` 漏写的 TeX 命令（如 `z \in` / `e \wedge e'`）：
 *  只兜底明显的 `\command` 片段，不猜结构，交 KaTeX 渲染；修不了的内容仍按原文显示。 */
function wrapBareLatexCommands(text: string): string {
  const re = /\\[A-Za-z]+/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > 0 && text[m.index - 1] === "\\") continue; // 保留 `\\` 换行，不当命令
    out += `${text.slice(last, m.index)}$${m[0]}$`;
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

/** 先给 math 之外漏写 $ 的裸 TeX 命令补定界符；已有 `$...$` / `$$...$$` 原样保留。 */
function repairBareLatexInHtmlText(text: string): string {
  const re = /\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out += wrapBareLatexCommands(text.slice(last, m.index)) + m[0];
    last = re.lastIndex;
  }
  return out + wrapBareLatexCommands(text.slice(last));
}

function renderMathInHtmlText(text: string): string {
  const re = /\$\$([\s\S]*?)\$\$|\$([^$\n]+?)\$/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out += escapeHtmlText(text.slice(last, m.index));
    const display = m[1] !== undefined;
    out += katex.renderToString((m[1] ?? m[2] ?? "").trim(), {
      displayMode: display,
      throwOnError: false,
      strict: false,
      output: "htmlAndMathml",
    });
    last = re.lastIndex;
  }
  return out + escapeHtmlText(text.slice(last));
}

/** 给 raw HTML 容器里的单个 text 内容做「裸命令补定界符 → KaTeX」。导出以便 Node 回归测试。 */
export function renderRawHtmlMathText(text: string): string {
  return renderMathInHtmlText(repairBareLatexInHtmlText(text));
}

/** marked.parse 之后：仅在 raw HTML 容器的 text node 中渲染 KaTeX（兼容 Node 测试环境）。 */
export function renderMathInRawHtml(html: string): string {
  if (typeof document === "undefined" || !html.includes(RAW_HTML_MATH_ATTR)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  const root = template.content;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  for (const node of nodes) {
    const parent = node.parentElement;
    if (!parent || !parent.closest(RAW_HTML_MATH_SCOPE)) continue;
    if (parent.closest("pre, code, script, style, .katex, .katex-display, .katex-error, math")) continue;
    const text = node.nodeValue ?? "";
    if (!text.includes("$") && !/\\[A-Za-z]/.test(text)) continue;
    const holder = document.createElement("span");
    holder.innerHTML = renderRawHtmlMathText(text);
    node.replaceWith(...Array.from(holder.childNodes));
  }
  root.querySelectorAll(RAW_HTML_MATH_SCOPE).forEach((el) => el.removeAttribute(RAW_HTML_MATH_ATTR));
  return template.innerHTML;
}

/** v0.11.15：Pandoc 围栏块（::: {.theorem} … :::，AI 结构化/环境识别产物）kind → 中文标签 */
const FENCE_LABEL: Record<string, string> = {
  theorem: "定理",
  lemma: "引理",
  corollary: "推论",
  proposition: "命题",
  definition: "定义",
  assumption: "假设",
  remark: "注记",
  example: "例",
  proof: "证明",
  // v0.11.21
  question: "问题",
  exercise: "习题",
  property: "性质",
  claim: "断言",
  notation: "记号",
};

/** v0.11.15：marked 不支持 Pandoc fenced div，原文漏出就是一堆 ::: 字样
 * （用户实测「Defn/Thm 的围栏生成了却像没生效」——其实是根本没被渲染）。
 * 这里把围栏块转成带标签的结构 div；编辑回写时 editableHtmlToBody 按 data-fence-kind 还原。
 * v0.11.17：开/闭判定改用 fenceParse 共享解析（与阅读模式卡片同源），data-fence-kind 用
 * fenceAttrString 生成（.cont / #label 无损携带），修复 v0.11.15 回写 ::: {.theorem ..cont} 双点问题。 */
function fencesToHtml(md: string): string {
  // v0.11.78：围栏正文首行的环境引导词（"THEOREM 1." / "Definition 1."）剥除——
  // 与分页渲染（paper.ts v0.10.88）同口径：编号/种类由块头标签行展示。
  // 必须在递归渲染之前剥，否则递归里的 promoteEnvBlocks 会把正文段再提升成
  // 同标签内层围栏（用户实测「补全定理块标签多做一次多补一层」的双层定理块）。
  const stripFirstLead = (inner: string[]): string[] => {
    const idx = inner.findIndex((l) => l.trim());
    if (idx < 0) return inner;
    const copy = inner.slice();
    copy[idx] = stripEnvLead(copy[idx]);
    return copy;
  };
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const fk = fenceKind(lines[i]);
    if (!fk) {
      out.push(lines[i]);
      i++;
      continue;
    }
    const kind = fk.kind;
    // 同行开闭（`::: {.abstract} ABSTRACT. … :::`，paper.ts renderSegment 同款写法）：
    // 取 `}` 之后、行尾 `:::` 之前的内容，单块渲染
    const sameLine = lines[i].trim().match(/^:{3,}\s*\{[^}]*\}\s*(.+)$/);
    if (sameLine) {
      const innerText = sameLine[1].replace(/\s*:::\s*$/, "");
      const label = FENCE_LABEL[kind] ?? BLOCK_KINDS[kind]?.zh ?? kind;
      const cont = !!fk.cont;
      // v0.11.72：带 #标签 的围栏加 id 锚点（本文件块引用跳转目标；回写按 data-fence-kind 还原，id 派生无损）
      const idAttr = fk.label ? ` id="blk-${fk.label.type}-${fk.label.key}"` : "";
      out.push(
        `<div class="md-fence md-fence-${kind}${cont ? " md-fence-cont" : ""}"${idAttr} data-fence-kind="${fenceAttrString(fk)}">` +
          // v0.11.75：带标签的围栏在名字旁出 #标签 气泡（与阅读视图口径一致）
          `<div class="md-fence-label" contenteditable="false">${label}${cont ? " · 续" : ""}` +
          (fk.label ? `<span class="md-fence-tag">${fenceLabelText(fk.label)}</span>` : "") +
          `</div>` +
          `<div class="md-fence-body">${renderMdHtml(stripFirstLead([innerText]).join("\n"), { promoteEnv: false })}</div></div>`,
      );
      out.push("");
      i++;
      continue;
    }
    const inner: string[] = [];
    i++;
    let closed = false;
    while (i < lines.length) {
      // v0.11.17：冒号数 ≥ 开层才闭合（Pandoc 规则）；更短的裸冒号行是内层闭合，保留给递归渲染
      const cc = bareCloseCols(lines[i]);
      if (cc !== null && cc >= fk.cols) {
        closed = true;
        i++;
        break;
      }
      inner.push(lines[i]);
      i++;
    }
    if (!closed) {
      // 未闭合的围栏原样放过，绝不吃稿
      out.push(lines[i - inner.length - 1], ...inner);
      continue;
    }
    const label = FENCE_LABEL[kind] ?? BLOCK_KINDS[kind]?.zh ?? kind;
    const cont = !!fk.cont;
    // 递归渲染内部（公式/图片/嵌套围栏都走同一管线）；v0.11.78：围栏正文不再做
    // 启发式环境提升（正文里的环境头是正文，paper.ts inBlock 同口径），首行引导词
    // 已在上方剥除——否则带标签围栏（{.theorem #thm:1}）会被正文段二次提升成内层同款围栏
    const innerHtml = renderMdHtml(stripFirstLead(inner).join("\n"), { promoteEnv: false });
    // v0.11.72：带 #标签 的围栏加 id 锚点（同上行内注释）
    const idAttr = fk.label ? ` id="blk-${fk.label.type}-${fk.label.key}"` : "";
    out.push(
      `<div class="md-fence md-fence-${kind}${cont ? " md-fence-cont" : ""}"${idAttr} data-fence-kind="${fenceAttrString(fk)}">` +
        // v0.11.75：带标签的围栏在名字旁出 #标签 气泡（与阅读视图口径一致）
        `<div class="md-fence-label" contenteditable="false">${label}${cont ? " · 续" : ""}` +
        (fk.label ? `<span class="md-fence-tag">${fenceLabelText(fk.label)}</span>` : "") +
        `</div>` +
        `<div class="md-fence-body">${innerHtml}</div></div>`,
    );
    out.push(""); // 与后文空行隔开，保证 marked 把上面的 div 识别为独立 HTML 块
  }
  return out.join("\n");
}

/** v0.11.44：AI 结构化（尤其英文稿）常产出 Pandoc 风格 LaTeX 定界符——行内 `\(...\)`、
 * 显示 `\[...\]`（独立行 / 跨行块 / 单行带尾随文字）。渲染层只认 `$`/`$$`，遇到 `\[` 会从
 * 该处起整段裸出（用户实测：同一篇笔记前两页 `$$` 正常、后两页 `\[...\]` 全错）。
 * 这里在进渲染前转成 `$`/`$$`：代码围栏内不动；显示块内部的 `\(` 不碰；行内定界只在该行
 * `\(` 与 `\)` 个数配平时转换（配不齐保守跳过）；显示块形态与 normalizeDisplayMath 的
 * `$$` 口径一一对应（独立开/闭行、单行 `\[ X \] 尾随`、开/闭栅栏同行带内容）。
 * v0.11.54：定界符一律经 findGenuineDelim 真假甄别——`\\[2pt]`/`\\(` 这类成对反斜杠
 * 残段不当定界（此前 `\begin{array}` 里的 `\\[6pt]` 被当成 `\[`，整块公式裸出）。
 * 纯渲染层规范化，不改磁盘上的 md。 */
/** v0.11.54：找行内第一个「真」Pandoc 定界符（\ + [ ] ( ) 之一）。`\\[2pt]` 这类
 * 数组换行间距里也有 `\[` 两字序列，但它前面是偶数个反斜杠（成对转义），绝不能
 * 当显示公式开栅栏（用户实测：Stokes 笔记 `\begin{array}` 块整块裸出）。规则：
 * 定界反斜杠前面紧挨的反斜杠个数为偶数 → 真；奇数 → 是 `\\` 转义残段，跳过。 */
function findGenuineDelim(line: string, ch: "[" | "]" | "(" | ")", from = 0): number {
  let i = line.indexOf("\\" + ch, from);
  while (i !== -1) {
    let bs = 0;
    for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) bs++;
    if (bs % 2 === 0) return i;
    i = line.indexOf("\\" + ch, i + 2);
  }
  return -1;
}
function countGenuineDelim(line: string, ch: "[" | "]" | "(" | ")"): number {
  let n = 0, from = 0;
  for (;;) {
    const i = findGenuineDelim(line, ch, from);
    if (i === -1) return n;
    n++;
    from = i + 2;
  }
}

export function convertLatexDelims(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inCode = false;
  let inDisp = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^(```|~~~)/.test(t)) {
      inCode = !inCode;
      out.push(ln);
      continue;
    }
    if (inCode) {
      out.push(ln);
      continue;
    }
    if (!inDisp) {
      // 行内 \(...\) → $...$（仅当该行真 \( 与真 \) 个数相等；逐对真定界符替换，
      // `\\(` 这类转义残段永不入选）
      const opens = countGenuineDelim(ln, "(");
      const closes = countGenuineDelim(ln, ")");
      let line = ln;
      if (opens > 0 && opens === closes) {
        for (let guard = 0; guard < 100; guard++) {
          const o = findGenuineDelim(line, "(", 0);
          if (o === -1) break;
          const c = findGenuineDelim(line, ")", o + 2);
          if (c === -1) break;
          line = line.slice(0, o) + "$" + line.slice(o + 2, c) + "$" + line.slice(c + 2);
        }
      }
      const tt = line.trim();
      if (tt === "\\[") {
        inDisp = true;
        // 注意：String.replace 里 "$$" 是转义序列（插入一个字面 $），必须用函数形式
        out.push(line.replace(/\\\[\s*$/, () => "$$"));
        continue;
      }
      const so = findGenuineDelim(line, "[");
      const sc = findGenuineDelim(line, "]");
      if (so !== -1 && sc > so) {
        // 单行 `\[ X \]`（可带尾随文字）→ 独立 display 块 + 尾随行
        const body = line.slice(so + 2, sc).trim();
        const before = line.slice(0, so).replace(/[ \t]+$/, "");
        if (before) out.push(before);
        out.push("$$");
        if (body) out.push(body);
        out.push("$$");
        const tail = line.slice(sc + 2).replace(/^[ \t]+/, "");
        if (tail) out.push(tail);
        continue;
      }
      if (so !== -1) {
        // 开 `\[` 同行带内容未闭合：拆出独立开栅栏行
        const before = line.slice(0, so).replace(/[ \t]+$/, "");
        if (before) out.push(before);
        out.push("$$");
        const rest = line.slice(so + 2).replace(/^[ \t]+/, "");
        if (rest) out.push(rest);
        inDisp = true;
        continue;
      }
      out.push(line);
      continue;
    }
    // inDisp：闭 `\]` 同行带内容 / 独立闭行（同样只认真定界，防 `\\]` 误闭）
    const sc = findGenuineDelim(ln, "]");
    if (sc !== -1) {
      const before = ln.slice(0, sc).replace(/[ \t]+$/, "");
      if (before.trim()) out.push(before);
      out.push("$$");
      const tail = ln.slice(sc + 2).replace(/^[ \t]+/, "");
      if (tail) out.push(tail);
      inDisp = false;
      continue;
    }
    // 块内行原样（含 \(…\) 不转换）
    out.push(ln);
  }
  return out.join("\n");
}

/** v0.11.33：显示公式栅栏规范化——marked-katex 只认「$$ 独占一行」的多行块，
 * OCR/校对常产出 `$$ \begin{aligned}`（开栅栏同行带内容）与 `… \end{aligned} $$`
 * （闭栅栏同行带内容），整个块降级成段落纯文本（`\\` 被 markdown 转义成 `\`，
 * 就是用户实测的「公式错乱」）。这里把同行内容拆到相邻行；单行块 `$$…$$` 本就能
 * 渲染，原样保留；代码围栏内不动。纯渲染层规范化，不改磁盘上的 md。 */
function normalizeDisplayMath(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inMath = false;
  let inCode = false;
  // 单行块：`$$…$$`（允许行尾标点与 {#eq:…} 标签），与 paper.ts autoEquationRefs 同口径
  const singleLine = /\$\$([.，,．;；:：!！?？）)]{0,2})[ \t]*(?:\{#eq:[^}]+\})?[ \t]*$/;
  for (const ln of lines) {
    const t = ln.trim();
    if (/^(```|~~~)/.test(t)) {
      inCode = !inCode;
      out.push(ln);
      continue;
    }
    if (inCode) {
      out.push(ln);
      continue;
    }
    if (!inMath) {
      if (t === "$$" || /^\$\$[ \t]*\{#eq:[^}]+\}[ \t]*$/.test(t)) {
        inMath = true;
        out.push(ln);
        continue;
      }
      if (t.startsWith("$$") && t.length > 2 && !singleLine.test(t)) {
        const afterOpen = ln.slice(ln.indexOf("$$") + 2);
        const closeIdx = afterOpen.indexOf("$$");
        if (closeIdx !== -1) {
          // v0.11.39：单行 `$$ X $$ 尾随文字`（如 `$$ … $$ if $ω∈…$ can be written as…`）——
          // 拆成独立 display 块 + 尾随行；{#eq:…} 标签贴闭栅栏。
          const mathBody = afterOpen.slice(0, closeIdx).trim();
          let trailing = afterOpen.slice(closeIdx + 2);
          let label = "";
          const lm = trailing.match(/^[ \t]*(\{#eq:[^}]+\})/);
          if (lm) {
            label = lm[1];
            trailing = trailing.slice(lm[0].length);
          }
          out.push("$$");
          if (mathBody) out.push(mathBody);
          out.push(`$$${label ? " " + label : ""}`);
          const tail = trailing.replace(/^[ \t]+/, "");
          if (tail) out.push(tail);
          continue;
        }
        // 开栅栏同行带内容：拆出独立开栅栏行
        out.push("$$");
        const rest = ln.slice(ln.indexOf("$$") + 2).replace(/^[ \t]+/, "");
        if (rest) out.push(rest);
        inMath = true;
        continue;
      }
      out.push(ln);
      continue;
    }
    // inMath：闭栅栏同行带内容（`… \end{aligned} $$`、`… $$ {#eq:x}`、
    // v0.11.39 追加「闭合后还有尾随文字」形态）拆出独立闭栅栏行
    const close = ln.match(/^(.*?)[ \t]*\$\$([ \t]*\{#eq:[^}]+\})?(.*)$/);
    if (close && close[1].trim()) {
      out.push(close[1].replace(/[ \t]+$/, ""));
      out.push(`$$${close[2] ?? ""}`);
      const tail = (close[3] ?? "").replace(/^[ \t]+/, "");
      if (tail) out.push(tail);
      inMath = false;
      continue;
    }
    if (t === "$$" || /^\$\$[ \t]*\{#eq:[^}]+\}[ \t]*$/.test(t)) {
      inMath = false;
      out.push(ln);
      continue;
    }
    out.push(ln);
  }
  return out.join("\n");
}

/** v0.12.25：AI 偶发把 LaTeX 命令写成 `\\int`（双反斜杠），KaTeX 会把 `\\` 当换行。
 *  仅在数学段内把「双反斜杠 + 字母」收敛为单反斜杠；真实换行 `\\` 后通常不是字母。 */
export function normalizeEscapedLatex(src: string): string {
  return src.replace(/(\$\$[\s\S]*?\$\$|\$[^$\n]*\$)/g, (math) => math.replace(/\\\\(?=[A-Za-z])/g, "\\"));
}

/** Markdown body → HTML（marked + KaTeX + 图片占位 + Pandoc 围栏块） */
/** v0.11.76：promoteEnv=false 的调用方（paper.ts 内部、renderPreviewDoc 可编辑视图）——
 *  提升是渲染期虚构，绝不允许经 editableHtmlToBody 回写进用户 md */
export function renderMdHtml(md: string, opts?: { promoteEnv?: boolean; skipNormalize?: boolean }): string {
  // v0.11.67：mdast 归一化层开启时，\(...\)/\[...\] 转换与 $$ 同行规范化整体在
  // 树上完成（parse 一次成树，替代下行级状态机）；关闭（rf.mdastNorm=off）时走旧两pass。
  const mdastOn = mdastNormalizeEnabled();
  // 调用方已对整篇做过归一化（如 paper.ts 按页分段渲染）时跳过重复 parse/stringify，
  // 大文献可省掉每页一次 mdast 往返。
  const useMdast = mdastOn && !opts?.skipNormalize;
  // v0.11.44：`\(...\)` / `\[...\]`（Pandoc 风格 LaTeX 定界符）→ `$`/`$$`，最先做
  const preConv = opts?.skipNormalize ? md : useMdast ? normalizeViaMdast(md) : convertLatexDelims(md);
  // v0.11.10：PaddleOCR 的图块是原始 HTML（<div><img src="imgs/..."></div>），不经过
  // md 图片 renderer，相对 src 会按应用源解析而裂图——先把相对 src 换成 data-rh-img
  // 占位，与 md 图片统一走 hydrateImages 注水；回写时 editableHtmlToBody 会还原 src。
  const pre0 = preConv.replace(/<img\b[^>]*>/gi, (tag) => {
    const m = tag.match(/\bsrc\s*=\s*"([^"]*)"/i) ?? tag.match(/\bsrc\s*=\s*'([^']*)'/i);
    if (!m) return tag;
    const src = m[1].trim();
    if (!src || /^(https?:|data:)/i.test(src)) return tag;
    const safe = src.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return tag.replace(/\bsrc\s*=\s*("[^"]*"|'[^']*')/i, `src="" data-rh-img="${safe}"`);
  });
  // v0.11.33：`$$ 同行内容` 显示公式拆行规范化（在图片/围栏之前，围栏内递归会再套一层，幂等）
  const pre00 = useMdast || opts?.skipNormalize ? pre0 : normalizeDisplayMath(pre0);
  // v0.11.76：启发式环境段落（Definition 1. …）→ 围栏提升，连续阅读视图与分页视图同款式
  const pre000 = opts?.promoteEnv === false ? pre00 : promoteEnvBlocks(pre00);
  // v0.11.78：marked-katex 只认「闭栅栏独占一行」——`$$ {#eq:x}` 连排闭行会让整个
  // display 块退化成字面段落（多篇相邻时 $$ 还会灾难性错配，整段吞进公式体大面积标红，
  // Ferapontov 1991 实测）。标签拆到独立行，eqtag pass 照常把 {#eq:auto-N} 转成 (N) 编号；
  // mdast 层（规则 4）已把吞进 math 节点的同款闭行剥出，这里兜住非 mdast 回退路径与
  // 一切绕过归一化层的输入。函数式 replacer——$ 在替换串里是转义，绝不能直写。
  const pre000b = pre000.replace(
    /^(\$\$)[ \t]*(\{#eq:[^}]+\})[ \t]*$/gm,
    (_a, fence: string, tag: string) => `${fence}\n${tag}`,
  );
  // v0.11.15：Pandoc 围栏块 → 结构 div（先转换，内部递归走同一渲染）
  const pre = fencesToHtml(pre000b);
  return renderMathInRawHtml(marked.parse(pre, { async: false }) as string);
}

/**
 * v0.12.18：卡片缩略图专用轻量渲染——只取文首（约 3.6KB），公式降级为普通文本、
 * 不触发 KaTeX，图片语法剥离。卡片正反面都会挂载缩略图，整篇论文全量渲染（上百公式）
 * 会在首屏同步占满主线程，导致点击长时间无响应。
 */
export function renderMdThumb(md: string, limit = 3600): string {
  let head = md.slice(0, limit);
  const cut = head.lastIndexOf("\n");
  if (cut > 0) head = head.slice(0, cut);
  // 未闭合的 ::: 围栏补全，避免把后续内容吞进环境块
  if (((head.match(/^:::/gm) ?? []).length) % 2 === 1) head += "\n:::";
  // 图片只留 alt 文本：缩略图最高 30px，不值得解码原图
  head = head
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<img\b[^>]*>/gi, "");
  // 公式：保留为普通文本（HTML 实体避免 markdown 再解析），不跑 KaTeX
  const asText = (tex: string) =>
    tex.trim().replace(/[&<>*_\[\]`]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const withMath = head
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, tex: string) => `\n\n<span class="rf-thumb-eq">${asText(tex)}</span>\n\n`)
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, tex: string) => `\n\n<span class="rf-thumb-eq">${asText(tex)}</span>\n\n`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_m, tex: string) => `<span class="rf-thumb-eq">${asText(tex)}</span>`)
    .replace(/\$([^$\n]+?)\$/g, (_m, tex: string) => `<span class="rf-thumb-eq">${asText(tex)}</span>`)
    // 截断可能留下未闭合公式定界符：全部转义，确保不会触发 KaTeX
    .replace(/\$/g, "&#36;");
  thumbDegrade = true;
  try {
    return renderMdHtml(withMath, { promoteEnv: false });
  } finally {
    thumbDegrade = false;
  }
}

// 图片 data URL 小缓存：重渲染/切换视图时同一图片不再反复跨 IPC 读取（LRU 64 条）。
const IMG_DATA_CACHE = new Map<string, string>();
const IMG_DATA_CACHE_MAX = 64;
function cacheImageDataUrl(key: string, url: string): void {
  IMG_DATA_CACHE.set(key, url);
  while (IMG_DATA_CACHE.size > IMG_DATA_CACHE_MAX) {
    const oldest = IMG_DATA_CACHE.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    IMG_DATA_CACHE.delete(oldest);
  }
}

/**
 * 把容器内 `<img data-rh-img>` 的 src 注成 data URL（异步，逐项失败不阻塞整体）。
 * @param baseRel 当前 md 文件的项目相对路径（图片相对它解析）
 */
export async function hydrateImages(el: HTMLElement, root: string, baseRel: string): Promise<void> {
  const slash = baseRel.lastIndexOf("/");
  const baseDir = slash >= 0 ? baseRel.slice(0, slash) : "";
  const imgs = Array.from(el.querySelectorAll<HTMLImageElement>("img[data-rh-img]"));
  await Promise.all(
    imgs.map(async (img) => {
      if (img.dataset.rfHydrated === "1") return;
      const raw = (img.getAttribute("data-rh-img") ?? "").trim();
      if (!raw) return;
      if (/^(https?:|data:)/i.test(raw)) {
        img.setAttribute("src", raw);
        img.dataset.rfHydrated = "1";
        return;
      }
      const rel = baseDir ? `${baseDir}/${raw.replace(/^\.\//, "")}` : raw.replace(/^\.\//, "");
      const cacheKey = `${root}\u0000${rel}`;
      const cached = IMG_DATA_CACHE.get(cacheKey);
      if (cached) {
        img.setAttribute("src", cached);
        img.dataset.rfHydrated = "1";
        return;
      }
      try {
        const u = await imageDataUrl(root, rel);
        cacheImageDataUrl(cacheKey, u);
        img.setAttribute("src", u);
        img.dataset.rfHydrated = "1";
      } catch {
        // 图缺失：标个样式，别留下裂图
        img.classList.add("md-img-missing");
        img.setAttribute("alt", `${raw}（找不到图片）`);
      }
    }),
  );
}

/**
 * 按顶层块边界把 Markdown 切成若干块（借鉴 Oryx prefix cut：首屏先渲染前缀，其余后台补全）。
 * 只在代码围栏 / ::: 围栏 / $$ 公式 / 原始 HTML 容器之外切分；优先落在分页标记行前，
 * 其次落在安全空行处，避免把跨块结构拆到两个块里。
 */
export function splitMarkdownChunks(md: string, target = 48_000): string[] {
  if (md.length <= target) return [md];
  const lines = md.split("\n");
  const out: string[] = [];
  let startLine = 0;
  let acc = 0;
  let fenceCh = "";
  let fenceRun = 0;
  const colonStack: number[] = [];
  let mathOpen = false;
  let htmlDepth = 0;
  let prevNonEmpty = "";
  const PAGE_MARK = /^<!--\s*page\s+\d+\s+of\s+\d+\s*-->$/;
  const flush = (cutLine: number) => {
    if (cutLine <= startLine) return;
    const text = lines.slice(startLine, cutLine).join("\n");
    if (text.trim()) out.push(text);
    startLine = cutLine;
    acc = 0;
    prevNonEmpty = "";
  };
  const nextNonEmpty = (from: number): string => {
    for (let j = from; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t) return t;
    }
    return "";
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const statesClosed = !fenceCh && colonStack.length === 0 && !mathOpen && htmlDepth === 0;

    // 分页标记是天然的安全切分点：累计到目标的半程即可切，页面块不会拆散跨页结构。
    if (statesClosed && PAGE_MARK.test(trimmed) && acc >= target * 0.5 && i > startLine) {
      flush(i);
    }

    // 更新围栏 / 冒号围栏 / 显示公式 / 原始 HTML 状态（代码围栏内不做其余判定）
    if (!fenceCh) {
      const fm = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (fm) {
        const ch = fm[1][0];
        const run = fm[1].length;
        if (!fenceCh) {
          fenceCh = ch;
          fenceRun = run;
        } else if (ch === fenceCh && run >= fenceRun && fm[2].trim() === "") {
          fenceCh = "";
          fenceRun = 0;
        }
      }
    } else {
      const fm = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (fm && fm[1][0] === fenceCh && fm[1].length >= fenceRun) {
        fenceCh = "";
        fenceRun = 0;
      }
    }
    if (!fenceCh) {
      // ::: 围栏（Pandoc fenced div）：与 paper.ts 同规则——带属性行开层、裸冒号行按长度关层
      const fk = fenceKind(line);
      if (fk && !line.trim().endsWith(":::")) {
        colonStack.push(fk.cols);
      } else {
        const cc = bareCloseCols(line);
        if (cc !== null) {
          while (colonStack.length && colonStack[colonStack.length - 1] <= cc) colonStack.pop();
        }
      }
      // $$ 显示公式：按出现次数奇偶翻转（单行 $$x$$ 计 2 次，不改变状态）
      const dbl = (line.match(/\$\$/g) ?? []).length;
      if (dbl % 2 === 1) mathOpen = !mathOpen;
      // 原始 HTML 容器（表格/图/折叠块/div/pre 可跨空行）
      const tagRe = /<(\/)?(table|figure|details|div|pre)\b[^>]*?(\/)?>/gi;
      let tm: RegExpExecArray | null;
      while ((tm = tagRe.exec(line))) {
        if (tm[3]) continue;
        if (tm[1]) htmlDepth = Math.max(0, htmlDepth - 1);
        else htmlDepth++;
      }
    }

    acc += line.length + 1;

    // 安全空行切分：所有结构闭合，且边界不落在列表/表格/公式标签接续处
    if (trimmed === "" && statesClosed && acc >= target && i > startLine) {
      const next = nextNonEmpty(i + 1);
      const listRe = /^\s*(?:[-*+]|\d+[.)])\s/;
      const unsafe =
        !next ||
        /^\s/.test(lines[i + 1] ?? "") ||
        next.startsWith("|") ||
        prevNonEmpty.startsWith("|") ||
        (listRe.test(prevNonEmpty) && listRe.test(next)) ||
        prevNonEmpty.endsWith("$$") ||
        next.startsWith("{#eq");
      if (!unsafe) {
        flush(i);
        continue;
      }
    }
    if (trimmed) prevNonEmpty = trimmed;
  }
  if (startLine < lines.length) {
    const tail = lines.slice(startLine).join("\n");
    if (tail.trim()) out.push(tail);
  }
  return out.length ? out : [md];
}
