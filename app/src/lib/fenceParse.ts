// v0.11.17：Pandoc 围栏块（::: {.theorem} … :::）语义解析的唯一事实来源。
// 此前 paper.ts（阅读模式卡片）与 markdownRender.ts（可编辑预览结构 div）各有一套
// 平行的开/闭围栏判定，v0.11.16 跨页围栏修复只落在 paper.ts 一侧——重复实现必然漂移。
// 本模块只放「解析」（行 → 结构），渲染各自保留（卡片 vs 可编辑 div）。

// ---------- 区块类型（中英对照） ----------

export const BLOCK_KINDS: Record<string, { zh: string; cls: string; fold: boolean }> = {
  theorem: { zh: "定理", cls: "theorem", fold: false },
  lemma: { zh: "引理", cls: "lemma", fold: false },
  corollary: { zh: "推论", cls: "corollary", fold: false },
  proposition: { zh: "命题", cls: "proposition", fold: false },
  definition: { zh: "定义", cls: "definition", fold: false },
  assumption: { zh: "假设", cls: "assumption", fold: false },
  remark: { zh: "注记", cls: "remark", fold: false },
  example: { zh: "例", cls: "example", fold: false },
  proof: { zh: "证明", cls: "proof", fold: true },
  // v0.11.21：Question/问题 等引导词同样建围栏（用户：question. 问题. 等等这些关键词对应的部分也建立围栏）
  question: { zh: "问题", cls: "question", fold: false },
  exercise: { zh: "习题", cls: "exercise", fold: false },
  property: { zh: "性质", cls: "property", fold: false },
  claim: { zh: "断言", cls: "claim", fold: false },
  notation: { zh: "记号", cls: "notation", fold: false },
  // v0.10.16：标题/摘要块（转换管线 ::: {.title} / ::: {.abstract} 包裹）
  title: { zh: "标题", cls: "title", fold: false },
  abstract: { zh: "摘要", cls: "abstract", fold: false },
};
export const KIND_BY_ZH: Record<string, string> = {};
for (const [k, v] of Object.entries(BLOCK_KINDS)) KIND_BY_ZH[v.zh] = k;

export interface FenceLabel { type: string; key: string }
export interface FenceInfo { kind: string; label?: FenceLabel; cont?: boolean; cols: number }

/** 可引用块前缀（xref 族；裸词 #cor 这类简写只认这些） */
export const XREF_TYPES = ["thm", "lem", "cor", "prop", "def", "ass", "rem", "eg", "exa"]; // exa = eg 旧前缀（v0.11.79）

/** v0.11.75：围栏标签的展示文本——#cor 简写（key===type）显示 #cor，其余 #type:key */
export function fenceLabelText(label: FenceLabel): string {
  return label.key === label.type ? `#${label.type}` : `#${label.type}:${label.key}`;
}

// ---------- 环境头（启发式段落块）解析：v0.11.76 从 paper.ts 迁入，与围栏解析同源 ----------

/** 环境 kind（英文 kind 名）→ 可引用前缀（xref 族）。不在表内的 kind（proof/question 等）不给标签。 */
export const ENV_PREFIX: Record<string, string> = {
  theorem: "thm", lemma: "lem", corollary: "cor", proposition: "prop",
  definition: "def", assumption: "ass", remark: "rem", example: "eg", // v0.11.79：例前缀 eg（旧稿 exa 由通用解析兼容）
};

// v0.10.93：环境头补全大写形态（Ferapontov 1991 通篇大写排版，转换期 wrap_theorem_envs
// 漏裹的 LEMMA/DEFINITION/REMARK/THEOREM 靠渲染期启发式建块）+ 引用括注 "([5])" 与
// 罗马数字编号（Definition I.）。编号仍是一个捕获组（m[3]），括注用非捕获组不进索引。


export interface BlockMatch { kind: string; no: string; rest: string }

/** 环境头引导词前缀的剥离正则（paper.ts renderBlock 去引导词用）——v0.11.76 随 matchBlockStart 一并迁出 */
export const BLOCK_START_RE = /^(\*{0,2})(Theorems?|Lemmas?|Corollaries|Corollary|Propositions?|Definitions?|Assumptions?|Remarks?|Examples?|Proofs?|Questions?|Exercises?|Properties|Property|Claims?|Notations?|定理|引理|推论|命题|定义|假设|注记?|例|证明|问题|习题|性质|断言|记号|THEOREMS?|LEMMAS?|COROLLARIES|COROLLARY|PROPOSITIONS?|DEFINITIONS?|ASSUMPTIONS?|REMARKS?|EXAMPLES?|PROOFS?|QUESTIONS?|EXERCISES?|PROPERTIES|PROPERTY|CLAIMS?|NOTATIONS?)\s*[.。．]?\s*(\d+(?:\.\d+)*|[IVXL]+)?(?:\s*\(\s*(?:cf\.\s*)?\[\d+\]\s*\))?[.。．]?\s*\*{0,2}\s*/;

/** 英文环境引导词归一为单数 kind；兼容数学文献常见的 Definitions. 1. / Examples. 等复数头。 */
const KIND_BY_EN_WORD: Record<string, string> = {
  theorem: "theorem", theorems: "theorem", lemma: "lemma", lemmas: "lemma",
  corollary: "corollary", corollaries: "corollary", proposition: "proposition", propositions: "proposition",
  definition: "definition", definitions: "definition", assumption: "assumption", assumptions: "assumption",
  remark: "remark", remarks: "remark", example: "example", examples: "example",
  proof: "proof", proofs: "proof", question: "question", questions: "question",
  exercise: "exercise", exercises: "exercise", property: "property", properties: "property",
  claim: "claim", claims: "claim", notation: "notation", notations: "notation",
};

/** v0.11.76：从 paper.ts 原样迁入。判定一行是否是环境开头（"Definition 1. …" / "注记 3. …"）。
 *  守卫：# | > ``` 行首不算；中文引导词后直接跟汉字不算（「例如，我们考虑…」）；
 *  指针句（"Proof of this theorem is…" 小写正文）不算，"Proof of Theorem 2.1." 放行。 */
export function matchBlockStart(line: string): BlockMatch | null {
  const t = line.trim();
  const m = t.match(BLOCK_START_RE);
  if (!m || t.startsWith("#") || t.startsWith("|") || t.startsWith(">") || t.startsWith("```")) return null;
  const word = m[2].toLowerCase();
  // v0.12.28：中文期刊常写「注1」（单字），KIND_BY_ZH 只有「注记」——单字同样建 remark 块
  const kind = KIND_BY_ZH[m[2]] ?? (m[2] === "注" ? "remark" : undefined) ?? KIND_BY_EN_WORD[word] ?? word;
  if (!BLOCK_KINDS[kind]) return null;
  const rest = t.slice(m[0].length);
  {
    const rawAfter = t.slice((m[1]?.length ?? 0) + m[2].length);
    if (rawAfter && !m[3] && /^\p{Script=Han}/u.test(rawAfter)) return null;
  }
  if (rest && /^[a-z]/.test(rest)) {
    if (!/^(?:of|to)\s+(?:Theorem|Lemma|Corollary|Proposition|Definition|Assumption|Remark|Example)\s*\d/i.test(rest)) {
      return null;
    }
  }
  return { kind, no: m[3] ?? "", rest };
}

/** v0.11.76：环境头段落块的终点（不含）——paper.ts renderSegment 吞并规则的共享实现。
 *  从 startIdx（环境头行）起，返回块后第一行的下标。规则与渲染端逐一对应：
 *  分页标记/围栏/标题/参考文献区/新环境头/证明段/回指评论段/小节号段/罗马节标题/
 *  空行后新句子（实质 ≥60 字符且不满足续行形态）为止。 */
export function envBlockEnd(lines: string[], startIdx: number, bm: BlockMatch): number {
  let j = startIdx + 1;
  while (j < lines.length) {
    const t = lines[j].trim();
    if (t.startsWith("<!--") || t.startsWith(":::")) break;
    if (/^#{1,6}\s/.test(t)) break;
    if (/^#{1,6}\s*(参考文献|References?|Bibliography|Literature\s+Cited)\s*$/i.test(t)) break;
    if (matchBlockStart(lines[j])) break;
    if (bm.kind !== "proof" && /^\*{0,2}Proof\b/i.test(t)) break;
    if (/^(?:The|This|These)\s+(?:proof|theorem|lemma|proposition|corollary|remark|example|construction|argument|formula|equation|notation|definition|claim|result|conclusion)\b/i.test(t)) break;
    if (/^\d+(?:\.\d+)+\.?\s+\S/.test(t)) break;
    if (/^[IVX]{1,5}\.\s+\S/.test(t) && t.length >= 60) break;
    if (!t) {
      let k2 = j + 1;
      while (k2 < lines.length && !lines[k2].trim()) k2++;
      const nxt = k2 < lines.length ? lines[k2].trim() : "";
      const substance = lines.slice(startIdx + 1, j).join(" ").trim().length >= 60
        || lines[startIdx].trim().length >= 60;
      const capsSection =
        /^\d{1,2}\.\s+\S/.test(nxt) &&
        (nxt.replace(/[^A-Z]/g, "").length / Math.max(1, nxt.replace(/[^A-Za-z]/g, "").length)) >= 0.7;
      const continues =
        !nxt ||
        /^[a-z(]/.test(nxt) ||
        nxt.startsWith("$$") ||
        nxt.startsWith("\\(") ||
        nxt.startsWith("\\[") ||
        nxt.startsWith("\\begin") ||
        /^\d{1,2}[.)]\s/.test(nxt) ||
        /^[a-z]\)\s/.test(nxt) ||
        /^\([a-z0-9]+\)\s/.test(nxt) ||
        capsSection === false && /^[IVX]{1,5}\.\s+\S/.test(nxt) ||
        nxt.startsWith("<!--") ||
        nxt.startsWith(":::") ||
        /^#{1,6}\s/.test(nxt) ||
        (k2 < lines.length && matchBlockStart(lines[k2]) !== null);
      if (substance && !continues) break;
    }
    j++;
  }
  return j;
}

/** 围栏开启行解析：支持 `::: {.theorem}` / `::: theorem` / `::: {.theorem #thm:main}`
 *  / `::: {.theorem .cont}`（跨页续块）/ 中文裸词 `::: 定理`。
 * v0.10.65：冒号数 ≥3 即合法围栏（Pandoc 规则），返回 cols 供嵌套层级判断——外层须比内层长。 */
export function fenceKind(line: string): FenceInfo | null {
  // v0.11.73：标签 token 允许点号（回填的原文编号 thm:2.1 这类）
  const m = line.trim().match(/^(:{3,})\s*(?:\{\s*\.?\s*([A-Za-z]+)((?:\s*[.#][A-Za-z0-9_.:-]+)*)\s*\}?\s*|\s*([A-Za-z一-龥]+)\s*$)/);
  if (!m) return null;
  // 组 1 = 冒号串（长度 ≥3），组 2 = {.kind} 种类，组 3 = 属性串，组 4 = 裸词形式
  const raw = (m[2] ?? m[4] ?? "").trim();
  const kind = BLOCK_KINDS[raw.toLowerCase()] ? raw.toLowerCase() : (KIND_BY_ZH[raw] ?? null);
  if (!kind) return null;
  let label: FenceLabel | undefined;
  let cont = false;
  const rest = (m[3] ?? "").trim();
  if (rest) {
    for (const tok of rest.split(/\s+/)) {
      if (tok === ".cont") cont = true;
      else if (tok.startsWith("#")) {
        const lm = tok.slice(1).match(/^([a-z]+)[-_:](.+)$/);
        // v0.11.75：裸词简写 #cor ≡ #cor:cor（无编号环境的标签，引用写 [@cor]）
        if (lm) label = { type: lm[1], key: lm[2] };
        else if (XREF_TYPES.includes(tok.slice(1))) label = { type: tok.slice(1), key: tok.slice(1) };
      }
    }
  }
  const r: FenceInfo = { kind, cols: m[1].length };
  if (label) r.label = label;
  if (cont) r.cont = true;
  return r;
}

/** 裸闭合行（整行只有 ≥3 个冒号）→ 冒号数；否则 null。供「吃掉闭合行」的循环使用。 */
export function bareCloseCols(line: string): number | null {
  const m = line.match(/^\s*(:{3,})\s*$/);
  return m ? m[1].length : null;
}

/** 行首冒号串（不管后面跟什么）→ 冒号数；否则 null。
 * 仅用于冒号栈嵌套解析中「开层判定失败后的闭合候选」——未知种类开启行按原文保留，
 * 这里负责把 `::: xxx` 这类行识别为闭合候选。 */
export function colonRunAtStart(line: string): number | null {
  const m = line.match(/^[ \t]*(:{3,})/);
  return m ? m[1].length : null;
}

/** FenceInfo → 开启行原文（::: {.theorem .cont #thm:main}）。normalizeCrossPageFences 重开用。 */
export function fenceOpenerString(f: FenceInfo): string {
  return `${":".repeat(f.cols)} {.${f.kind}${f.cont ? " .cont" : ""}${f.label ? ` #${f.label.type}:${f.label.key}` : ""}}`;
}

/** FenceInfo → data-fence-kind 属性串（kind 在前，.cont / #label 随后，空格分隔）。
 * 编辑回写（markdownEdit.editableHtmlToBody）按此无损还原 ::: 开启行。 */
export function fenceAttrString(f: FenceInfo): string {
  return `${f.kind}${f.cont ? " .cont" : ""}${f.label ? ` #${f.label.type}:${f.label.key}` : ""}`;
}
