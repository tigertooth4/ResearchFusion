// mdast 归一化层（v0.11.67，改进方案 P0）
// 思路：parse 一次成树（remark-parse + remark-math），在树上做规则改写，stringify 回标准 md，
// 再交给现有预处理链 / marked。旧链每一步都是「行级正则 / 行状态机」，而 $$...$$、代码围栏、
// Pandoc 围栏天然是跨行块结构——块结构用逐行状态机跟踪，边界组合持续漏（v0.11.39 两轮实证）。
// 本层让 parser 保证块边界，规则只在节点内部工作，那一类 bug 从机制上消失。
// 设计对齐 AFFiNE MarkdownAdapter：规则 = { name, run(tree, ctx) }，集中注册（mdastRules），
// 新增文献结构修复只加规则文件，不动管线。
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkMath from "remark-math";
import remarkStringify from "remark-stringify";
import type { Node, Parent, Root, RootContent, Paragraph, PhrasingContent } from "mdast";

// remark-math 节点的最小本地类型（@types/mdast 不带 math 扩展类型，避免依赖 augmentation 时序）
interface MathNode extends Node {
  type: "math";
  value: string;
  meta?: string;
}
interface InlineMathNode extends Node {
  type: "inlineMath";
  value: string;
}
interface Positioned {
  position?: { start: { offset?: number }; end: { offset?: number } };
}

// ---------- 开关（改进方案：localStorage 可回滚；默认开） ----------
let flagCache: boolean | null = null;
export function mdastNormalizeEnabled(): boolean {
  if (flagCache !== null) return flagCache;
  let v = true;
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("rf.mdastNorm") === "off") v = false;
  } catch {
    // 无 localStorage 的环境（Node repro）默认开
  }
  flagCache = v;
  return v;
}
/** 进程内覆盖开关（repro 脚本 / 调试），null 恢复 localStorage 口径 */
export function setMdastNormalizeOverride(v: boolean | null): void {
  flagCache = v;
}

// ---------- 规则运行时 ----------
export interface MdastRuleCtx {
  /** 原始 md（parse 出的 position.offset 都指向它） */
  source: string;
  /** 把一段 inline md 子解析成 phrasing 子节点（用于规则产出的片段回植；
   *  定界符 2→1 字符会位移，产物一律视为无 position） */
  parseInline(src: string): PhrasingContent[];
  /** 把一段 block md 子解析成块级子节点；baseOffset 给出该切片在全文里的起始
   *  偏移，子解析的 position 会平移回全文坐标系（后续规则才能继续按原文偏移工作） */
  parseBlocks(src: string, baseOffset?: number): RootContent[];
  /** 本轮规则累计的结构改写次数（>0 触发再来一遍，级联破损逐层修复） */
  mutations: number;
}

export interface MdastRule {
  name: string;
  run(tree: Root, ctx: MdastRuleCtx): void;
}

/** 规则注册表：新增加文献结构修复 = 往这里 push 一条规则，不动管线 */
export const mdastRules: MdastRule[] = [];
export function registerMdastRule(rule: MdastRule): void {
  mdastRules.push(rule);
}

// ---------- 通用工具 ----------

/** 带父指针/下标的浅收集（visit 期间不做修改，规则先收集后改写） */
interface Hit<T extends Node> {
  node: T;
  parent: Parent;
  index: number;
}
function collect<T extends Node = Node>(tree: Root, type: string): Hit<T>[] {
  const out: Hit<T>[] = [];
  const walk = (node: Node, parent: Parent, index: number) => {
    if (node.type === type) out.push({ node: node as T, parent, index });
    const kids = (node as Parent).children as Node[] | undefined;
    if (kids) for (let i = 0; i < kids.length; i++) walk(kids[i], node as Parent, i);
  };
  for (let i = 0; i < tree.children.length; i++) walk(tree.children[i], tree as unknown as Parent, i);
  return out;
}

/** 规则自产节点的 position 指向子解析源而非全文源——清掉，防止后续规则按错偏移读全文 */
function clearPositions(node: Node): void {
  delete (node as Positioned).position;
  const kids = (node as Parent).children as Node[] | undefined;
  if (kids) for (const k of kids) clearPositions(k);
}

/** 子解析产物 position 平移回全文坐标系（切片与全文源逐字节对应时才可用） */
function rebasePositions(node: Node, base: number): void {
  const p = (node as Positioned).position;
  if (p) {
    if (p.start.offset !== undefined) p.start.offset += base;
    if (p.end.offset !== undefined) p.end.offset += base;
  }
  const kids = (node as Parent).children as Node[] | undefined;
  if (kids) for (const k of kids) rebasePositions(k, base);
}

/** 找字符串里第一个「真」Pandoc 定界符（\ + [ ] ( ) 之一）。
 *  `\\[2pt]` 这类成对反斜杠残段前面紧挨奇数个反斜杠，是转义不是定界（v0.11.54 实证） */
function genuineDelimPos(s: string, ch: "[" | "]" | "(" | ")", from = 0): number {
  let i = s.indexOf("\\" + ch, from);
  while (i !== -1) {
    let bs = 0;
    for (let j = i - 1; j >= 0 && s[j] === "\\"; j--) bs++;
    if (bs % 2 === 0) return i;
    i = s.indexOf("\\" + ch, i + 2);
  }
  return -1;
}

const isInlineMath = (n: Node): n is InlineMathNode => n.type === "inlineMath";
const isPara = (n: Node | undefined): n is Paragraph => !!n && n.type === "paragraph";

/** inlineMath 的源码定界符是否 `$$`（remark-math 不记录开闭形态，只能从原文位置判定） */
function isDoubleDollarInline(node: InlineMathNode, ctx: MdastRuleCtx): boolean {
  const start = (node as Positioned).position?.start.offset;
  if (start === undefined) return false;
  return ctx.source.slice(start, start + 2) === "$$";
}

function makeMath(value: string): MathNode {
  // 掐掉值首尾的换行/空白：stringify 会再补 $$ 前后的换行，不掐会产出
  // 「$$ 空行 X 空行 $$」形态——marked 词法器在空行处切断段落，公式块直接不渲染（实测）。
  const m: MathNode = { type: "math", value: value.replace(/^\s+|\s+$/g, "") };
  clearPositions(m);
  return m;
}
function makePara(children: PhrasingContent[]): Paragraph {
  const p: Paragraph = { type: "paragraph", children };
  clearPositions(p);
  return p;
}

// ---------- 规则 1：Pandoc 显示定界符 \[...\] → $$...$$ ----------
// 旧 convertLatexDelims 的 inDisp 行状态机整体退役：段内开闭由 parser 保证，
// 跨段（块内空行）情形按兄弟节点顺序消费，闭后尾巴重新 parse 回植。
registerMdastRule({
  name: "pandoc-display-delims",
  run(tree, ctx) {
    for (const { node, parent } of collect<Paragraph>(tree, "paragraph")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const slice = ctx.source.slice(start, end);
      const o = genuineDelimPos(slice, "[");
      if (o === -1) continue;
      // 开栅栏同行的前文（如 "consider the following \["）拆成前置块（与旧行规则同口径）。
      // v0.11.85：前文必须切到 \[ 本身（slice.slice(0, o)）；此前误切到行首，
      // `还有 \[x\] 结束` 这类同行前缀会被整块丢弃（实测用户气泡只剩公式）。
      const before = slice.slice(0, o);
      const c = genuineDelimPos(slice, "]", o + 2);
      const blocks: RootContent[] = [];
      if (before.trim()) blocks.push(...ctx.parseBlocks(before, start));
      if (c !== -1) {
        blocks.push(makeMath(slice.slice(o + 2, c)) as unknown as RootContent);
        const tail = slice.slice(c + 2);
        if (tail.trim()) blocks.push(...ctx.parseBlocks(tail, start + c + 2));
        // 不 clearPositions：before/tail 的 rebase 位置要留给规则 2 接力
        //（同段「\(…\) 前文 + 段中 \[…」形态——before 里的 \( 靠位置切片找）。
        parent.children.splice(index, 1, ...(blocks as never[]));
        ctx.mutations++;
        continue;
      }
      // 跨段闭：向后消费兄弟块直到 genuine \]（旧 inDisp 吞块语义的 parser 锚定版）
      let endIdx = -1;
      let tail = "";
      let tailBase = start;
      const bodyParts: string[] = [slice.slice(o + 2)];
      for (let j = index + 1; j < parent.children.length; j++) {
        const sib = parent.children[j] as Node & Positioned;
        const ss = sib.position?.start.offset;
        const se = sib.position?.end.offset;
        if (ss === undefined || se === undefined) break;
        const sibSlice = ctx.source.slice(ss, se);
        const cc = genuineDelimPos(sibSlice, "]");
        if (cc !== -1) {
          bodyParts.push(sibSlice.slice(0, cc));
          tail = sibSlice.slice(cc + 2);
          tailBase = ss + cc + 2;
          endIdx = j;
          break;
        }
        bodyParts.push(sibSlice);
      }
      if (endIdx === -1) continue; // 闭栅栏缺席：保守不动（旧规则吞到文末同样出坏稿）
      blocks.push(makeMath(bodyParts.join("\n\n").replace(/\n{3,}/g, "\n\n")) as unknown as RootContent);
      if (tail.trim()) blocks.push(...ctx.parseBlocks(tail, tailBase));
      parent.children.splice(index, endIdx - index + 1, ...(blocks as never[]));
      ctx.mutations++;
    }
  },
});

// ---------- 规则 2：Pandoc 行内定界符 \(...\) → $...$ ----------
// markdown 转义解析会把 \( 的 value 吃掉，但 node.position 指向的原文切片仍保留
// 反斜杠——按切片定位、成对转换，转换结果作为 inline md 重新 parse 回植。
// 代码围栏 / 代码片在 mdast 里是 code 节点，天然豁免（旧规则为此维护 inCode 态）。
registerMdastRule({
  name: "pandoc-inline-delims",
  run(tree, ctx) {
    for (const { node, parent } of collect<Node & { value: string }>(tree, "text")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const slice = ctx.source.slice(start, end);
      if (genuineDelimPos(slice, "(") === -1) continue;
      let conv = "";
      let cur = 0;
      for (let guard = 0; guard < 50; guard++) {
        const o = genuineDelimPos(slice, "(", cur);
        if (o === -1) break;
        const c = genuineDelimPos(slice, ")", o + 2);
        if (c === -1) break;
        conv += slice.slice(cur, o) + "$" + slice.slice(o + 2, c) + "$";
        cur = c + 2;
      }
      if (!conv) continue;
      conv += slice.slice(cur);
      // 转换结果可能改变切片的 inline 结构（如转义配对），整体重新 parse 最稳
      const kids = ctx.parseInline(conv);
      kids.forEach(clearPositions);
      parent.children.splice(index, 1, ...(kids as never[]));
      ctx.mutations++;
    }
  },
});

// ---------- 规则 3：display 提升——段首/段中 $$...$$（inlineMath）拆成独立 math 块 ----------
// 旧 normalizeDisplayMath 的 $$ 同行开闭/尾随文字拆分整步退役：
// `$$ X $$ if $…$ …` 在 mdast 里是 inlineMath + 尾随 text 兄弟，天然分开；
// 段内多连块逐个提升。Pandoc 围栏区（::: 行存在的段）不拆——围栏正文是转换管线
// 要整段识别的文本，拆段会破坏 ::: 结构。
registerMdastRule({
  name: "display-math-promote",
  run(tree, ctx) {
    for (const { node, parent } of collect<Paragraph>(tree, "paragraph")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined || !node.children.length) continue;
      const kids = node.children as Node[];
      const dbl = (k: Node): k is InlineMathNode => isInlineMath(k) && isDoubleDollarInline(k, ctx);
      // 收窄守卫（v0.11.67）：只有「第一个 $$ 之前出现 ::: 行」的段才整体保留
      //（数学在围栏正文内部，拆段会把围栏结构打散）。::: 在 $$ 之后只是尾随闭
      // 围栏（`$$ X $$\n:::` 常见于环境末块），提升后 ::: 仍独占行，下游
      // fencesToHtml 照常识别——旧守卫把这类段也跳过，导致显示公式塌成行内。
      const dblIdx = kids.findIndex(dbl);
      if (dblIdx < 0) continue;
      const firstDblPos = (kids[dblIdx] as Positioned).position?.start.offset;
      if (firstDblPos !== undefined) {
        const before = ctx.source.slice(start, firstDblPos);
        if (/(^|\n)[ \t]*:{3,}/.test(before)) continue;
      }
      const blocks: RootContent[] = [];
      let buf: PhrasingContent[] = [];
      const flush = () => {
        if (!buf.length) return;
        // 拆分产生的段首/段尾空白清掉，避免原行内空格被误读为代码块缩进
        const first = buf[0];
        if (first.type === "text") first.value = first.value.replace(/^\s+/, "");
        const last = buf[buf.length - 1];
        if (last.type === "text") last.value = last.value.replace(/\s+$/, "");
        if (buf.some((k) => (k.type === "text" ? (k.value as string) !== "" : true))) {
          blocks.push(makePara(buf));
        }
        buf = [];
      };
      for (const k of kids) {
        if (dbl(k)) {
          flush();
          blocks.push(makeMath(k.value) as unknown as RootContent);
        } else {
          buf.push(k as PhrasingContent);
        }
      }
      flush();
      if (!blocks.length) continue;
      blocks.forEach(clearPositions);
      parent.children.splice(index, 1, ...(blocks as never[]));
      ctx.mutations++;
    }
  },
});

// ---------- 规则 4：display 块闭栅栏同行带内容（`\end{array} $$`）修复 ----------
// micromark 对「闭栅栏前有内容」的 display 块会把后文整段吞进 math 节点（实测），
// 必须修复：内容并回公式体，`$$` 之后的溢出文本重新 parse 成块插回。
// v0.11.39 根因之一的机制性修复：收尾行结构由 parser 保证，不再靠行状态机猜。
registerMdastRule({
  name: "math-close-fence-repair",
  run(tree, ctx) {
   // 吞稿怪物是链式的：A 修出的溢出里 B 吞到溢出尾，B 的溢出又有 C……
   // 单次快照扫描一遍只解一层，链深 = 怪物数，必须迭代到本规则零改写。
   for (let iter = 0; iter < 100; iter++) {
    const beforeIter = ctx.mutations;
    for (const { node, parent } of collect<MathNode>(tree, "math")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const slice = ctx.source.slice(start, end);
      const lines = slice.split("\n");
      if (lines.length < 2) continue;
      // 不能只看末行：「闭栅栏同行带内容」的块会把后文一路吞到文末（实测），
      // 若吞稿终点恰好是干净的 $$ 行，末行检查会误判「收尾规整」而跳过整段修复。
      // 所以从头扫到尾找第一个「内容 + 空格 + $$ + 行尾」的行——正规块的内部行
      // 在 parse 时就会被真闭栅栏截断，不可能以 ` $$` 结尾（micromark 流式闭栅栏
      // 要求独占行），故首个匹配必是真实闭栅栏。
      let splitIdx = -1;
      let contentBefore = "";
      let closeTag = ""; // v0.11.78：`$$ {#eq:x}` 连排闭行（标签紧跟闭栅栏）——micromark
      // 不认带尾随的闭栅栏，会把闭行一路吞进 math 节点值，stringify 时因值内含 $$ 而把
      // 栅栏升级成 $$$（ Ferapontov 1991 实测的大面积渲染错误根因之一）。这种闭行行首
      // 就是 $$（前面没有内容），旧的内容型正则够不着，单独识别：标签拆成独立段跟在块后。
      for (let i = 1; i < lines.length; i++) {
        const m = lines[i].match(/^(.*?)[ \t]+\$\$[ \t]*$/);
        if (m && m[1].trim() !== "") {
          splitIdx = i;
          contentBefore = m[1];
          break;
        }
        const tm = lines[i].match(/^\$\$[ \t]*(\{#eq:[^}]+\})[ \t]*$/);
        if (tm) {
          splitIdx = i;
          closeTag = tm[1];
          break;
        }
      }
      if (splitIdx === -1) continue; // 含末行在内的全扫描无匹配 = 真正规整
      // 末行若是独占 $$：它不是本块的闭栅栏（真闭栅栏在 splitIdx），而是 micromark
      // 从后文块「偷」来的开栅栏（怪物一路吞到下一个 $$ 独占行才停）——必须还回去：
      // 末行剔除出溢出，拼到下一块源码前重新 parse（同迭代的下轮会接着修里面的怪物）。
      const stolenCloser = /^ {0,3}\$\$$/.test(lines[lines.length - 1]);
      // 开稿行 `$$ \begin{aligned}` 的同行内容在 micromark 里进 meta——repair 把它并回公式体
      //（marked-katex 只认 `$$` 独占行的块；这正是旧 normalizeDisplayMath 的拆分职责）
      const openerContent = lines[0].replace(/^\$\$\s*/, "").trim();
      const parts = lines.slice(1, splitIdx);
      if (openerContent && !openerContent.startsWith("{#")) parts.unshift(openerContent);
      if (contentBefore) parts.push(contentBefore);
      node.value = parts.join("\n");
      node.meta = undefined;
      
      clearPositions(node); // 修复后 value 与原文位置不再对应，清 position 防下遍重复修复
      const spillEnd = stolenCloser ? lines.length - 1 : lines.length;
      const spill = lines.slice(splitIdx + 1, spillEnd).join("\n");
      ctx.mutations++;
      let spillCount = 0;
      if (closeTag) {
        // 标签独立成段紧跟公式块（与引擎原生输出 `$$\n…\n$$ {#eq:x}` 拆分后的形态一致）
        const tagPara = makePara([{ type: "text", value: closeTag }]);
        clearPositions(tagPara);
        parent.children.splice(index + 1, 0, tagPara as never);
        spillCount += 1;
      }
      if (spill.trim()) {
        // 溢出切片在全文里的起始偏移 = 节点起点 + 前 splitIdx+1 行（含换行）
        const spillBase = start + lines.slice(0, splitIdx + 1).join("\n").length + 1;
        const spillBlocks = ctx.parseBlocks(spill, spillBase);
        parent.children.splice(index + 1 + spillCount, 0, ...(spillBlocks as never[]));
        spillCount += spillBlocks.length;
      }
      if (stolenCloser) {
        // 把偷来的 $$ 开栅栏还给人家的块：与下一块的原文切片拼接重 parse 回植。
        // 被偷块的 opener 已丢，下一块（兄弟）的 position 仍指向原文，拼接即还原全貌。
        const sibIndex = index + 1 + spillCount;
        const sib = parent.children[sibIndex] as Node & Positioned;
        const ss = sib?.position?.start.offset;
        const se = sib?.position?.end.offset;
        if (sib && ss !== undefined && se !== undefined) {
          const stolenBase = start + lines.slice(0, lines.length - 1).join("\n").length + 1;
          const rebuilt = ctx.parseBlocks("$$\n" + ctx.source.slice(ss, se), stolenBase);
          parent.children.splice(sibIndex, 1, ...(rebuilt as never[]));
        }
      }
    }
    if (ctx.mutations === beforeIter) break; // 本规则收敛：没有需要再修的怪物
   }
  },
});

// ---------- 规则 3.5：math 节点 meta 并回公式体 ----------
// `$$ \begin{aligned}`（开稿行带内容）在 micromark 里进 meta；marked-katex 只认 `$$` 独占行，
// 必须并回公式体首行（与旧 normalizeDisplayMath 的「开栅栏同行内容拆行」同职责）。
// 不需 position：在闭栅栏修复（清 position）之后运行，专为正规收尾的 meta 块服务。
registerMdastRule({
  name: "math-meta-merge",
  run(tree) {
    for (const { node } of collect<MathNode & { meta?: string }>(tree, "math")) {
      const meta = (node as { meta?: string }).meta;
      if (!meta) continue;
      if (!meta.trim().startsWith("{#")) {
        node.value = node.value ? `${meta}\n${node.value}` : meta;
      }
      node.meta = undefined; // 幂等：下遍无 meta 即停，无需计突变
    }
  },
});

// ---------- 规则 5：旧稿红色 span 残尾 + 落单 $$ 的单线破损公式修复 ----------
// 旧 sanitizeLegacyArtifacts 规则 4 的跨行 $$ 开合态误判（v0.11.39 array 裸出根因）
// 在 mdast 层结构性消失：多行块是 math 节点、parser 保证开闭；本规则只修「残尾 +
// 整段首行的落单 $$」，段边界由 parser 保证，永不会把块内行误判进来。
registerMdastRule({
  name: "legacy-redspan-math-repair",
  run(tree, ctx) {
    for (const { node, parent } of collect<Paragraph>(tree, "paragraph")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const slice = ctx.source.slice(start, end);
      const redM = slice.match(/^[ \t]*[…¨·•]*[ \t]*"?\s*style="color:#[0-9a-fA-F]{3,6}"?>\s*/);
      if (!redM) continue;
      const rest = slice.slice(redM[0].length);
      const nl = rest.indexOf("\n");
      const firstLine = nl === -1 ? rest : rest.slice(0, nl);
      const tm = firstLine.match(/^([\s\S]*?)\$\$(\s*\{#eq:[^}]+\})?\s*$/);
      if (!tm) continue;
      let body2 = tm[1].trim();
      let num = "";
      const nm2 = body2.match(/^\((\d{1,2}[a-z]?'?)\)\s*/);
      if (nm2) {
        num = nm2[1];
        body2 = body2.slice(nm2[0].length);
      }
      body2 = body2.replace(/^(?:(?:\\qquad|\\quad)+\s*)+/, "");
      if (body2.length < 3 || !/[\\{}^_]/.test(body2)) continue; // 不像公式：保守不动（同旧守卫）
      body2 = body2.replace(/\*\{/g, "_{");
      body2 = body2.replace(
        /(\\begin\{[a-z]*matrix\})([\s\S]*?)(\\end\{[a-z]*matrix\})/g,
        (_a, b: string, mid: string, e: string) => b + mid.replace(/\\ /g, "\\\\") + e,
      );
      const tag = tm[2] ?? (num ? ` {#eq:auto-${num}}` : "");
      const blocks: RootContent[] = [makeMath(body2) as unknown as RootContent];
      if (tag.trim()) blocks.push(makePara([{ type: "text", value: tag.trim() }]));
      if (nl !== -1) {
        const follow = rest.slice(nl + 1);
        if (follow.trim()) blocks.push(...ctx.parseBlocks(follow, start + redM[0].length + nl + 1));
      }
      blocks.forEach(clearPositions);
      parent.children.splice(index, 1, ...(blocks as never[]));
      ctx.mutations++;
    }
  },
});

// ---------- 规则 6：落单闭栅栏单线稿（无红 span 残尾）→ display 块 ----------
// 旧 sanitizeLegacyArtifacts 规则 4 的另一半口径（Dubrovin–Novikov 1983 篇实测）：
// 早年转换稿整行就是「丢了开头 $$ 的公式体 + 落单收尾 $$ {#eq:…}」
// （如 `H=\int h(u),dx, $$ {#eq:auto-4}`），渲染成行内文本、公式不可见。
// 段内只此一个 $$（parser 已保证多行块成 math 节点，不可能混进来）时整段按
// 「公式体 + 标签」改写。守卫沿用旧规则：体长 ≥3 且含 /[\\{}^_]/ 之一直觉像公式；
// 行首印刷编号 (N) → {#eq:auto-N}；\qquad/\quad 前缀剥掉；*{_ → _{；pmatrix 内
// 被吃掉一杠的行分隔 '\ ' 补回 '\\'。标签独立成段（与引擎原生输出同格式）。
registerMdastRule({
  name: "orphan-close-display",
  run(tree, ctx) {
    for (const { node, parent } of collect<Paragraph>(tree, "paragraph")) {
      const index = parent.children.indexOf(node as never);
      if (index < 0) continue;
      const start = (node as Positioned).position?.start.offset;
      const end = (node as Positioned).position?.end.offset;
      if (start === undefined || end === undefined) continue;
      const slice = ctx.source.slice(start, end);
      if ((slice.match(/\$\$/g) ?? []).length !== 1) continue; // 只认整段唯一的落单 $$
      const m = slice.match(/^(.*?)\$\$([ \t]*\{#eq:[^}]+\})?[ \t]*$/);
      if (!m) continue;
      const head = m[1];
      const nl = head.lastIndexOf("\n");
      const before = nl === -1 ? "" : head.slice(0, nl + 1);
      let body = (nl === -1 ? head : head.slice(nl + 1)).trim();
      let num = "";
      const nm = body.match(/^\((\d{1,2}[a-z]?'?)\)\s*/);
      if (nm) {
        num = nm[1];
        body = body.slice(nm[0].length);
      }
      body = body.replace(/^(?:(?:\\qquad|\\quad)+\s*)+/, "");
      if (body.length < 3 || !(/[\\{}^_]/.test(body))) continue;
      body = body.replace(/\*\{/g, "_{");
      body = body.replace(
        /(\\begin\{[a-z]*matrix\})([\s\S]*?)(\\end\{[a-z]*matrix\})/g,
        (_a, b: string, mid: string, e: string) => b + mid.replace(/\\ /g, "\\\\") + e,
      );
      const tag = m[2]?.trim() ?? (num ? `{#eq:auto-${num}}` : "");
      const blocks: RootContent[] = [];
      if (before.trim()) blocks.push(...ctx.parseBlocks(before, start));
      blocks.push(makeMath(body) as unknown as RootContent);
      if (tag) blocks.push(makePara([{ type: "text", value: tag }]) as unknown as RootContent);
      parent.children.splice(index, 1, ...(blocks as never[]));
      ctx.mutations++;
    }
  },
});

// ---------- 缝合预处理：未闭合 $$ 开栅栏处置（Zed 生态 mdstitch 思路的离线版，v0.12.8） ----------
// OCR / AI 修复稿可能把 display 公式的闭栅栏 $$ 整行弄丢，全文 $$ 成奇数。实测 micromark
// 对行首未闭合的 $$ 会把其后全文（跨空行、页锚、标题）吞进 math 节点直到 EOF——
// 阅读模式整页标红。与其在解析后收拾坏状态，不如解析前把输入缝合成合法语法
// （mdstitch 哲学：中间态永远是 well-formed markdown），三种处置：
//  - 尾部是干净的公式体（守卫齐过）→ 补闭栅栏成 display 块；
//  - 行首开栅栏但尾部脏（有空行/页锚/标题/围栏/非公式）→ 开栅栏转义成字面 $$，
//    其余内容原样保留——降级原文原则，绝不让解析层吞稿；
//  - 段中开栅栏（同行前有字）：尾部干净则拆行缝合（段中未闭合 $$ micromark 只会当
//    字面文本，无吞稿风险），尾部脏则原样不动。
// 幂等：缝合后 $$ 成偶数；转义后 \$\$ 不再含 $$ 子串，第二遍不再触发。
function stitchUnclosedDisplayMath(md: string): string {
  try {
    const lines = md.split("\n");
    let inFence = false;
    let fenceCh = "";
    let total = 0;
    let lastLine = -1;
    for (let i = 0; i < lines.length; i++) {
      const fm = lines[i].match(/^ {0,3}(`{3,}|~{3,})/);
      if (fm) {
        if (!inFence) {
          inFence = true;
          fenceCh = fm[1][0];
        } else if (fm[1][0] === fenceCh) {
          inFence = false;
        }
        continue; // 围栏行自身不含 $$
      }
      if (inFence) continue;
      const n = (lines[i].match(/\$\$/g) ?? []).length;
      if (n > 0) {
        total += n;
        lastLine = i;
      }
    }
    if (total % 2 === 0 || lastLine < 0) return md;
    // 公式体 = 最后一个 $$ 同行后文 + 其后所有行（段中开栅栏的体在同一行上，
    // 只取后续行会误判「开栅栏后没有内容」）
    const lastCol = lines[lastLine].lastIndexOf("$$");
    const before = lines[lastLine].slice(0, lastCol);
    const rest = lines[lastLine].slice(lastCol + 2);
    const lineStart = /^[ \t]{0,3}$/.test(before); // 行首开栅栏才可能触发 flow 吞稿
    const tail = (rest.trim() ? [rest, ...lines.slice(lastLine + 1)] : lines.slice(lastLine + 1)).join("\n");
    // 尾行剥 {#eq:…} 标签（OCR 丢闭栅栏时常连标签一起留在体内）：缝合后标签跟在
    // 闭栅栏之后，与引擎原生输出 `$$\nX\n$$ {#eq:…}` 拆分形态一致，eqtag 照常吃
    let tag = "";
    let body = tail;
    const tagM = tail.match(/^([\s\S]*?)\n[ \t]*(\{#eq:[^}]+\})[ \t]*$/);
    if (tagM) {
      body = tagM[1];
      tag = tagM[2];
    }
    const tailClean =
      !!body.trim() &&
      !/^\s*\{#[^}]*\}\s*$/.test(tail) &&
      !/\n[ \t]*\n/.test(tail) && // 空行 = 后面可能还有正文，缝进去会吞稿
      !/<!--|(^|\n)#{1,6}[ \t]|:::/.test(tail); // 页锚/注释、ATX 标题、Pandoc 围栏
    const looksMath = body.trim().length >= 3 && /[\\{}^_]/.test(body);
    if (looksMath && tailClean) {
      if (tag) {
        // 剥出的标签行从原文里拿掉，待会儿跟在闭栅栏之后（留在体内会被吞进公式体）
        for (let i = lines.length - 1; i > lastLine; i--) {
          if (lines[i].trim()) {
            if (lines[i].trim() === tag) lines.splice(i, 1);
            break;
          }
        }
      }
      if (before.trim()) {
        // 段中开栅栏：前文拆成独立段，开栅栏顶到行首成 flow 块（同行补/行内跨行补
        // 闭法实测被 micromark 当字面文本——closing 前是 softbreak 的行内 $$ 不成立）
        lines[lastLine] = before.replace(/[ \t]+$/, "");
        lines.splice(lastLine + 1, 0, "$$", ...(rest.trim() ? [rest.trim()] : []));
      }
      return lines.join("\n") + "\n$$" + (tag ? `\n\n${tag}` : "");
    }
    if (lineStart) {
      // 行首未闭合 + 尾部不干净：micromark 会把其后全文吞进 math 节点直到 EOF（实测），
      // 页锚/标题/正文全进公式体大面积标红。转义开栅栏成字面 $$，其余内容原样保留。
      lines[lastLine] = before + "\\$\\$" + rest;
      return lines.join("\n");
    }
    return md; // 段中开栅栏 + 脏尾部：micromark 本就当字面文本渲染，零风险不动
  } catch {
    return md; // 缝合自身失败兜底：原样进解析，绝不吃稿
  }
}

// ---------- 入口 ----------
export function normalizeViaMdast(md0: string): string {
  if (!mdastNormalizeEnabled() || !md0.trim()) return md0;
  try {
    // v0.11.78：闭栅栏同行带 {#eq:x} 标签（autoEquationRefs/引擎原生输出形态）在 micromark
    // 里会被当成「带 meta 的开栅栏」——要么把标签吞进公式体（stringify 时栅栏升级成 $$$），
    // 要么整节点变成吞稿怪物：开栅栏吃掉后文直到下一个独占 $$（Ferapontov 1991 阅读模式
    // 大面积渲染错误根因，phantom 节点的 value 是整段散文）。标记前一律拆成 `$$\n{#eq:x}`，
    // 与 markdownRender.renderMdHtml 的 pre-fencesToHtml 拆分同口径，幂等。
    const md = stitchUnclosedDisplayMath(
      md0.replace(/^(\$\$)[ \t]*(\{#eq:[^}]+\})[ \t]*$/gm, "$1\n$2"),
    );
    const proc = unified().use(remarkParse).use(remarkMath);
    const tree = proc.parse(md) as Root;
    const ctx: MdastRuleCtx = {
      source: md,
      mutations: 0,
      parseInline(src) {
        const t = unified().use(remarkParse).use(remarkMath).parse(src) as Root;
        const first = t.children[0];
        return isPara(first) ? (first.children as PhrasingContent[]) : [{ type: "text", value: src }];
      },
      parseBlocks(src, baseOffset) {
        const kids = (unified().use(remarkParse).use(remarkMath).parse(src) as Root).children;
        if (baseOffset !== undefined) for (const k of kids) rebasePositions(k, baseOffset);
        return kids;
      },
    };
    // 级联破损（一个吞稿块修出来的溢出里还有下一个吞稿块）要多跑几遍，直到一轮零改写
    for (let pass = 0; pass < 12; pass++) {
    const m0 = ctx.mutations;
      for (const rule of mdastRules) rule.run(tree, ctx);
      if (ctx.mutations === m0) break;
    }
    // v0.11.76：remark-stringify 的防爆裂转义会把行内 [@ref-1] / [@thm:1] 的 `[` 加成
    // `\[`（后面存在 ] 即视为潜在链接标签）——下游 paper.ts inlineTokens 仍按 [@…] token 化，
    // 产出 `\<span class="xref…"`，marked 把 \< 当转义字面量，整段标签裸出成纯文本
    // （用户实测：分页阅读里参考文献引用显示成 <span class="xref xref-cite">… 代码）。
    // `\[` 后紧跟 @ 的一律还原（用户 md 里不会有「字面 [ 后正好 @」的正当用例）。
    return String(unified().use(remarkMath).use(remarkStringify).stringify(tree)).replace(/\\\[@/g, "[@");
  } catch {
    return md0; // 任何解析失败兜底：原样走旧链，绝不吃稿
  }
}
