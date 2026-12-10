// v0.11.76：启发式环境段落 → Pandoc 围栏的渲染期提升（纯渲染层规范化，不改磁盘 md）。
// 动因：转换稿里 Definition 1. / 例 2. / 注记. 这类环境头是普通段落——分页阅读视图
// （paper.ts）按启发式建块（带背景/块头/标签气泡），而 NotionPage 连续阅读与可编辑
// 预览走 renderMdHtml，此前原样渲染成无背景的普通段落（用户实测：定义围栏没有背景）。
// 这里在 marked 之前把「段落首行的环境头 + 其吞并范围」改写成 ::: {.kind #label} 围栏，
// 之后 fencesToHtml 的统一围栏渲染（背景/标签行/标签气泡/块引用锚点）全部自动生效。
// 可编辑视图（renderPreviewDoc / paper.ts 内部递归）必须传 { promoteEnv: false }——
// 提升是渲染期虚构，若经 editableHtmlToBody 回写会把 ::: 围栏写进用户 md（绝不允许）。
import { BLOCK_START_RE, ENV_PREFIX, fenceKind, bareCloseCols, matchBlockStart, envBlockEnd } from "./fenceParse";

/** 行尾已有的显式标签：{#def:1} / {#def}（裸形式 key===type） */
const TRAIL_LABEL_RE = /\{#(thm|lem|cor|prop|def|ass|rem|eg|exa)(?::([A-Za-z0-9_.-]+))?\}\s*$/;

/** v0.11.78：剥掉行首环境引导词（Definition 1. / THEOREM 1 ([@ref-5]). / 注记 3.）——
 *  promoteEnvBlocks 与 markdownRender 围栏首行剥离共用同一口径（与 paper.ts v0.10.88 一致，
 *  编号与种类由围栏标签行展示，正文以陈述开头）。不匹配时原样返回。 */
export function stripEnvLead(line: string): string {
  return line.replace(BLOCK_START_RE, "");
}

/**
 * 启发式环境段落提升。返回新 md；无任何提升时原样返回（幂等——已提升的围栏
 * fenceKind 命中后跳过，绝不会二次包裹）。
 */
export function promoteEnvBlocks(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 围栏交给 fencesToHtml，绝不进入提升（围栏正文里的环境头是正文，paper.ts inBlock 同口径）
    const fk = fenceKind(line);
    if (fk) {
      out.push(line);
      i++;
      // 吞到围栏闭合（同行闭合除外）
      const sameLine = line.trim().match(/^:{3,}\s*\{[^}]*\}\s*.+$/);
      if (!sameLine) {
        while (i < lines.length) {
          const cc = bareCloseCols(lines[i]);
          out.push(lines[i]);
          i++;
          if (cc !== null && cc >= fk.cols) break;
        }
      }
      continue;
    }
    // 段落首行（文件首、上一行空行或围栏闭行）且是环境头才提升；与 Rust 回填同口径。
    const paraStart = i === 0 || !lines[i - 1].trim() || bareCloseCols(lines[i - 1]) !== null;
    const bm = paraStart ? matchBlockStart(line) : null;
    if (!bm) {
      out.push(line);
      i++;
      continue;
    }
    // 标签：行尾显式标签优先；否则原文编号（Definition 1. → #def:1）；
    // 无编号不给标签（裸/auto 由回填写进 md 后走显式标签，显示与引用层不猜）
    const lm = line.match(TRAIL_LABEL_RE);
    const prefix = ENV_PREFIX[bm.kind];
    const label = lm
      ? { type: lm[1], key: lm[2] ?? lm[1] }
      : prefix && bm.no
        ? { type: prefix, key: bm.no }
        : null;
    // 终点与正文：envBlockEnd 与分页渲染端共享同一份吞并规则
    const j = envBlockEnd(lines, i, bm);
    // 剥掉行首环境引导词（v0.11.78 口径收进共用 stripEnvLead，与 markdownRender 围栏首行一致）
    const stripped = stripEnvLead(lm ? line.slice(0, lm.index) : line);
    const opener = `::: {.${bm.kind}${label ? ` #${label.type}${label.key === label.type ? "" : `:${label.key}`}` : ""}}`;
    out.push(opener);
    // 首行剥引导词后若仍有正文则保留（"Definition 1. A Poisson bracket…" → "A Poisson bracket…"）
    const bodyLines: string[] = [];
    if (stripped.trim()) bodyLines.push(stripped);
    for (let k = i + 1; k < j; k++) bodyLines.push(lines[k]);
    // 去尾部空行，防围栏闭合行与正文间悬空
    while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
    out.push(...bodyLines);
    out.push(":::");
    out.push("");
    i = j;
  }
  return out.join("\n");
}

// 供调试/测试：提升块数统计
export function countPromoted(md: string): number {
  return (promoteEnvBlocks(md).match(/^::: \{\.[a-z]+/gm) ?? []).length;
}
