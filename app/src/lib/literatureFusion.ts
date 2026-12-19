// v0.12.9：literature 条目「融合稿」——<slug>-fusion.md。
// - 原 paper.md 改名而来（一次性迁移，幂等）
// - 「## 元信息」段全部并入 frontmatter（type 等字段补齐）并从正文删除
// - 同目录的 <slug>.md（PDF 转换稿）正文粘贴进「## 全文」段（仅当该段为空/占位）
// 该文件是后续「原文 + 笔记融合显示」的主处理对象。
import { projList, projRead, projRemove, projWrite } from "./bridge";
import type { FsItem } from "./types";

export const FUSION_SUFFIX = "-fusion.md";

export function fusionRelFor(slug: string): string {
  return `${slug}${FUSION_SUFFIX}`;
}

function splitFrontmatter(text: string): { fm: string[]; body: string[] } {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { fm: [], body: lines };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) return { fm: [], body: lines };
  return { fm: lines.slice(0, end + 1), body: lines.slice(end + 1) };
}

export function stripFrontmatter(text: string): string {
  return splitFrontmatter(text).body.join("\n").replace(/^\n+/, "");
}

/** 把「## 元信息」条目并入 frontmatter 并删除该段。 */
function absorbMeta(fmLines: string[], bodyLines: string[]): { fmLines: string[]; bodyLines: string[] } {
  const start = bodyLines.findIndex((line) => /^##\s*元信息\s*$/.test(line.trim()));
  if (start < 0) return { fmLines, bodyLines };
  let end = start + 1;
  while (end < bodyLines.length && !/^##\s+/.test(bodyLines[end].trim())) end += 1;
  const fields: Record<string, string> = {};
  for (const line of bodyLines.slice(start + 1, end)) {
    const m = line.match(/^\s*-\s*([^：:]+)[：:]\s*(.+?)\s*$/);
    if (!m) continue;
    const key = m[1].trim();
    const value = m[2].trim();
    if (key === "作者") fields.authors = value;
    else if (key === "年份") fields.year = value;
    else if (key === "类型") fields.type = value;
    else if (key.toUpperCase() === "DOI") fields.doi = value;
  }
  const body = [...bodyLines.slice(0, start), ...bodyLines.slice(end)];
  let fm = [...fmLines];
  const hasKey = (k: string) => fm.some((line) => line.trim().toLowerCase().startsWith(`${k.toLowerCase()}:`));
  const missing = Object.entries(fields)
    .filter(([k]) => !hasKey(k))
    .map(([k, v]) => `${k}: ${/[:#]/.test(v) ? JSON.stringify(v) : v}`);
  if (missing.length && fm.length) {
    fm = [...fm.slice(0, -1), ...missing, fm[fm.length - 1]];
  }
  return { fmLines: fm, bodyLines: body };
}

/** 若「## 全文」段为空/占位，则把转换稿正文填入。 */
function fillFullText(bodyLines: string[], slugBody: string | null): string[] {
  if (!slugBody) return bodyLines;
  const lines = [...bodyLines];
  const start = lines.findIndex((line) => /^##\s*全文\s*$/.test(line.trim()));
  if (start < 0) return lines;
  let end = start + 1;
  // v0.12.19：段落边界只认融合稿的下一节「读书笔记」。正文里的 `## 1. Introduction`
  // 之类小节标题不能当边界——否则每次刷新只替换首节，其余全文被保留并反复叠加
  //（实测全部 fusion 文件重复成 10 倍以上）。
  while (end < lines.length && !/^##\s*读书笔记\s*$/.test(lines[end].trim())) end += 1;
  const content = lines.slice(start + 1, end).join("\n").trim();
  const placeholder =
    content === "" ||
    content.includes("PDF → Markdown 转换后填入") ||
    content.startsWith("<!-- 原 PDF 未取到") ||
    content.startsWith("<!-- 原 PDF 未找到") ||
    // v0.12.9：带页锚的全文视为机器生成——转换稿重排分页后同步刷新融合稿全文
    content.includes("<!-- page ");
  if (!placeholder) return lines;
  lines.splice(start + 1, end - start - 1, "", slugBody.trim(), "");
  return lines;
}

export function composeFusion(sourceText: string, slugBody: string | null): string {
  const { fm, body } = splitFrontmatter(sourceText);
  const absorbed = absorbMeta(fm, body);
  const lines = fillFullText(absorbed.bodyLines, slugBody);
  return [...absorbed.fmLines, ...lines].join("\n").replace(/\n{3,}/g, "\n\n");
}

function findDir(tree: FsItem[], rel: string): FsItem | null {
  const stack = [...tree];
  while (stack.length) {
    const item = stack.pop()!;
    if (item.rel === rel && item.kind === "dir") return item;
    if (item.children) stack.push(...item.children);
  }
  return null;
}

async function readMaybe(root: string, rel: string): Promise<string | null> {
  try {
    return await projRead(root, rel);
  } catch {
    return null;
  }
}

/**
 * 迁移/刷新整个项目的 literature 目录（幂等）：
 * - paper.md → <slug>-fusion.md（并合并元信息、粘贴转换稿正文）
 * - 已有 fusion 且转换稿刚生成（全文仍是占位）时补全全文
 * 返回是否有文件改动。
 */
export async function migrateLiteratureFusion(root: string): Promise<boolean> {
  const tree = await projList(root, true);
  const literature = findDir(tree, "literature");
  if (!literature) return false;
  let changed = false;

  for (const dir of literature.children ?? []) {
    if (dir.kind !== "dir") continue;
    const slug = dir.name;
    const files = dir.children ?? [];
    const fusionName = fusionRelFor(slug);
    const paper = files.find((f) => f.kind === "file" && f.name === "paper.md");
    const fusion = files.find((f) => f.kind === "file" && f.name === fusionName);
    const converted = files.find((f) => f.kind === "file" && f.name === `${slug}.md`);
    const slugBody = converted ? stripFrontmatter((await readMaybe(root, converted.rel)) ?? "") : null;

    // v0.12.9：Fusion 高亮 sidecar 跟随主文稿改名（<slug>.rfhl.json → <slug>-fusion.rfhl.json）
    const legacyHl = files.find((f) => f.kind === "file" && f.name === `${slug}.rfhl.json`);
    const fusedHlName = `${slug}-fusion.rfhl.json`;
    const fusedHlExists = files.some((f) => f.kind === "file" && f.name === fusedHlName);
    if (legacyHl && !fusedHlExists) {
      const hlText = await readMaybe(root, legacyHl.rel);
      if (hlText !== null) {
        await projWrite(root, `${dir.rel}/${fusedHlName}`, hlText);
        await projRemove(root, legacyHl.rel);
        changed = true;
      }
    }

    if (!fusion && paper) {
      const source = await readMaybe(root, paper.rel);
      if (source === null) continue;
      await projWrite(root, `${dir.rel}/${fusionName}`, composeFusion(source, slugBody));
      await projRemove(root, paper.rel);
      changed = true;
    } else if (fusion && slugBody !== null) {
      const current = await readMaybe(root, fusion.rel);
      if (current === null) continue;
      const next = composeFusion(current, slugBody);
      if (next !== current) {
        await projWrite(root, fusion.rel, next);
        changed = true;
      }
    }
  }
  return changed;
}