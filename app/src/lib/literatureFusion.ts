// literature 条目「融合/显示主稿」——v0.13.29 起统一为 <base>.md（base=目录名去 .md 后缀）。
// - 旧 <base>-fusion.md / paper.md 一次性迁移改名而来（幂等）
// - 「## 元信息」段全部并入 frontmatter（type 等字段补齐）并从正文删除
// - 同目录的 <base>-orig.md（PDF 转换/OCR 原稿）正文粘贴进「## 全文」段（仅当该段为空/占位）
// 该文件是后续「原文 + 笔记融合显示」的主处理对象，也是 bundle 默认打开的文稿。
import { projList, projRead, projRemove, projRename, projWrite } from "./bridge";
import type { FsItem } from "./types";
import { bundleBase, legacyFusionName, origMdName } from "./bundleNames";

/** 显示/融合主稿文件名（与目录 base 同名）。 */
export function fusionRelFor(slug: string): string {
  return `${bundleBase(slug)}.md`;
}

/** OCR/转换原稿文件名。 */
export function origRelFor(slug: string): string {
  return origMdName(slug);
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
 * - 旧布局 <base>.md(转换稿)+<base>-fusion.md → <base>-orig.md + <base>.md（先腾位再改名）
 * - 仅有 <base>-fusion.md → <base>.md；paper.md → composeFusion 落到 <base>.md
 * - 高亮 sidecar <base>-fusion.rfhl.json → <base>.rfhl.json
 * - 已有显示稿且原稿刚生成（全文仍是占位）时补全全文
 * 返回是否有文件改动。
 */
export async function migrateLiteratureFusion(root: string): Promise<boolean> {
  const tree = await projList(root, true);
  const literature = findDir(tree, "literature");
  if (!literature) return false;
  let changed = false;

  for (const dir of literature.children ?? []) {
    if (dir.kind !== "dir") continue;
    const base = bundleBase(dir.name);
    const display = `${base}.md`;
    const orig = origMdName(dir.name);
    const legacyFusion = legacyFusionName(dir.name);
    const names = new Set((dir.children ?? []).filter((f) => f.kind === "file").map((f) => f.name));
    const rename = async (from: string, to: string) => {
      if (!names.has(from) || names.has(to)) return;
      await projRename(root, `${dir.rel}/${from}`, to);
      names.delete(from);
      names.add(to);
      changed = true;
    };

    // 旧布局：转换稿占用显示稿同名（同目录另有 fusion 或 paper 显示稿），先改原稿腾位
    if ((names.has(legacyFusion) || names.has("paper.md")) && names.has(display) && !names.has(orig)) {
      await rename(display, orig);
    }
    if (names.has(legacyFusion)) await rename(legacyFusion, display);
    // 高亮 sidecar 跟随显示稿名
    await rename(`${base}-fusion.rfhl.json`, `${base}.rfhl.json`);

    const origBody = names.has(orig) ? stripFrontmatter((await readMaybe(root, `${dir.rel}/${orig}`)) ?? "") : null;
    if (!names.has(display) && names.has("paper.md")) {
      const source = await readMaybe(root, `${dir.rel}/paper.md`);
      if (source === null) continue;
      await projWrite(root, `${dir.rel}/${display}`, composeFusion(source, origBody));
      await projRemove(root, `${dir.rel}/paper.md`);
      names.delete("paper.md");
      names.add(display);
      changed = true;
    } else if (names.has(display) && origBody !== null) {
      const current = await readMaybe(root, `${dir.rel}/${display}`);
      if (current === null) continue;
      const next = composeFusion(current, origBody);
      if (next !== current) {
        await projWrite(root, `${dir.rel}/${display}`, next);
        changed = true;
      }
    }
  }
  return changed;
}