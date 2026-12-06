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

/** 围栏开启行解析：支持 `::: {.theorem}` / `::: theorem` / `::: {.theorem #thm:main}`
 *  / `::: {.theorem .cont}`（跨页续块）/ 中文裸词 `::: 定理`。
 * v0.10.65：冒号数 ≥3 即合法围栏（Pandoc 规则），返回 cols 供嵌套层级判断——外层须比内层长。 */
export function fenceKind(line: string): FenceInfo | null {
  const m = line.trim().match(/^(:{3,})\s*(?:\{\s*\.?\s*([A-Za-z]+)((?:\s*[.#][A-Za-z0-9_:-]+)*)\s*\}?\s*|\s*([A-Za-z一-龥]+)\s*$)/);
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
        if (lm) label = { type: lm[1], key: lm[2] };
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
