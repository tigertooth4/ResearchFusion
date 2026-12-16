// v0.12.1：Bundle 元数据与目录视图状态——
// .rfbundle.json 只保存不可推导信息（kind/importedAt/人工覆盖 authors/citationKey）；
// .rfview.json 保存当前目录的视图、排序与手动顺序；作者/日期回退与关联笔记数均为派生展示，不污染源文件。

import { projRead, projWrite } from "./bridge";
import { splitFrontMatter } from "./frontMatter";
import { citeKeyOfRel } from "./citeKey";
import type { BundleKind, BundleNode } from "./bundleModel";
import type { FsItem } from "./types";

export type ViewMode = "list" | "cards";
export type SortKey = "manual" | "name" | "related" | "date" | "authors";
export type SortDir = "asc" | "desc";
export interface SortSpec { key: SortKey; dir: SortDir }

export interface DirectoryViewState {
  view?: ViewMode;
  sort?: SortSpec;
  order?: string[];
}

// —— v0.12.7：具名视图（AppFlowy 借鉴）——
// .rfviews.json 是桌面专用的具名视图注册表 {version, active, views[]}；
// 兼容策略：.rfview.json 永远只写「当前激活视图」的 iOS 形状（view/sort/order），
// iOS 与旧版桌面照常读写它；具名列表 / 激活指针 / 列表栏配置只进 .rfviews.json，
// 旧版与 iOS 见到未知文件直接忽略，互不干扰。

/** 列表栏配置：hidden=隐藏的栏 id；order=中间三栏（related/date/authors）的显示顺序 */
export interface ColsSpec {
  hidden?: string[];
  order?: string[];
}

export interface NamedView {
  id: string;
  name: string;
  view: ViewMode;
  sort: SortSpec;
  order: string[];
  cols?: ColsSpec;
}

export interface NamedViewsFile {
  version: number;
  active: string;
  views: NamedView[];
}

export const DEFAULT_VIEW_ID = "default";

export function defaultNamedView(): NamedView {
  return { id: DEFAULT_VIEW_ID, name: "默认", view: "list", sort: { key: "manual", dir: "asc" }, order: [] };
}

export function namedViewsRelForDir(dirRel: string): string {
  return dirRel ? `${dirRel}/.rfviews.json` : ".rfviews.json";
}

function normalizeNamedViews(json: Record<string, unknown> | null): NamedViewsFile | null {
  if (!json) return null;
  const rawViews = json.views;
  if (!Array.isArray(rawViews) || rawViews.length === 0) return null;
  const views: NamedView[] = [];
  for (const rv of rawViews as unknown[]) {
    if (!rv || typeof rv !== "object") continue;
    const v = rv as Record<string, unknown>;
    if (typeof v.id !== "string" || !v.id) continue;
    const sort = v.sort && typeof v.sort === "object" ? (v.sort as Record<string, unknown>) : null;
    const key = sort?.key;
    const cols = v.cols && typeof v.cols === "object" ? (v.cols as Record<string, unknown>) : null;
    views.push({
      id: v.id,
      name: typeof v.name === "string" && v.name.trim() ? v.name.trim() : "视图",
      view: v.view === "cards" || v.view === "list" ? v.view : "list",
      sort: key === "manual" || key === "name" || key === "related" || key === "date" || key === "authors"
        ? { key, dir: sort?.dir === "desc" ? "desc" : "asc" }
        : { key: "manual", dir: "asc" },
      order: Array.isArray(v.order) ? v.order.filter((x): x is string => typeof x === "string") : [],
      cols: cols
        ? {
            hidden: Array.isArray(cols.hidden) ? cols.hidden.filter((x): x is string => typeof x === "string") : [],
            order: Array.isArray(cols.order) ? cols.order.filter((x): x is string => typeof x === "string") : [],
          }
        : undefined,
    });
  }
  if (views.length === 0) return null;
  if (!views.some((v) => v.id === DEFAULT_VIEW_ID)) views.unshift(defaultNamedView());
  const active = typeof json.active === "string" && views.some((v) => v.id === json.active)
    ? json.active
    : DEFAULT_VIEW_ID;
  return { version: 1, active, views };
}

export async function readNamedViews(root: string, dirRel: string): Promise<NamedViewsFile | null> {
  try {
    return normalizeNamedViews(safeJson(await projRead(root, namedViewsRelForDir(dirRel))));
  } catch {
    return null;
  }
}

export async function writeNamedViews(root: string, dirRel: string, file: NamedViewsFile): Promise<void> {
  await projWrite(root, namedViewsRelForDir(dirRel), `${JSON.stringify({ version: 1, active: file.active, views: file.views }, null, 2)}\n`);
}

export interface BundleMetaFile {
  version?: number;
  kind?: BundleKind | string;
  importedAt?: string;
  dateSource?: string;
  citationKey?: string;
  title?: string;
  authors?: string[] | string;
}

export interface BundleExtra {
  citationKey: string;
  dateLabel: string;
  dateTitle: string;
  dateSort: number;
  authors: string[];
  authorTitle: string;
  importedAt: string | null;
  metaPath: string;
  relatedNotes: string[];
}

function parentRelOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function childNameOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? rel : rel.slice(i + 1);
}

/** 目录型条目：<dir>/.rfbundle.json；文件型条目：<dir>/.<文件名>.rfbundle.json */
export function metaRelForNode(node: BundleNode): string {
  return node.isDir
    ? `${node.rel}/.rfbundle.json`
    : `${parentRelOf(node.rel)}/.${childNameOf(node.rel)}.rfbundle.json`;
}

/** 每个目录一个视图状态文件（项目根目录为 .rfview.json） */
export function viewRelForDir(dirRel: string): string {
  return dirRel ? `${dirRel}/.rfview.json` : ".rfview.json";
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function readViewState(root: string, dirRel: string): Promise<DirectoryViewState | null> {
  try {
    const json = safeJson(await projRead(root, viewRelForDir(dirRel)));
    if (!json) return null;
    const sort = json.sort && typeof json.sort === "object" ? (json.sort as Record<string, unknown>) : null;
    const key = sort?.key;
    const dir = sort?.dir;
    return {
      view: json.view === "cards" || json.view === "list" ? json.view : undefined,
      sort: key === "manual" || key === "name" || key === "related" || key === "date" || key === "authors"
        ? { key, dir: dir === "desc" ? "desc" : "asc" }
        : undefined,
      order: Array.isArray(json.order) ? json.order.filter((x): x is string => typeof x === "string") : undefined,
    };
  } catch {
    return null;
  }
}

export async function writeViewState(root: string, dirRel: string, state: DirectoryViewState): Promise<void> {
  await projWrite(root, viewRelForDir(dirRel), `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`);
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string") {
    return value.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function fmFieldValue(text: string, keys: string[]): unknown {
  const fm = splitFrontMatter(text);
  for (const key of keys) {
    const hit = fm.fields.find((f) => f.key.toLowerCase() === key.toLowerCase());
    if (hit) return hit.value;
  }
  return undefined;
}

/** 从 BibTeX 的 author = {...} 中提取作者列表（容错解析，不追求完整 BibTeX 语法）。 */
export function parseBibAuthors(bib: string): string[] {
  const m = bib.match(/author\s*=\s*[{"]([\s\S]*?)[}"]\s*,?\s*(?:\n\s*[a-zA-Z]+\s*=|\n?\s*})/i) ?? bib.match(/author\s*=\s*[{"]([\s\S]*?)[}"],/i);
  if (!m) return [];
  return m[1]
    .split(/\s+and\s+/i)
    .map((s) => s.replace(/[{}]/g, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** 笔记关联识别：front matter refs + 正文 @slug；排除 eq/fig/thm 等内部坐标前缀。 */
export function noteRefsOf(text: string): string[] {
  const refs = new Set<string>();
  const fm = splitFrontMatter(text);
  for (const raw of toStringList(fm.fields.find((f) => f.key.toLowerCase() === "refs")?.value)) {
    for (const m of raw.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)) refs.add(m[1].toLowerCase());
  }
  const body = fm.body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ");
  for (const m of body.matchAll(/(?:^|[^A-Za-z0-9@])@(?!eq:|fig:|tbl:|sec:|thm:|lem:|cor:|prop:|def:|ass:|rem:|eg:|exa:|hl:)([A-Za-z0-9][A-Za-z0-9_-]*)/g)) {
    refs.add(m[1].toLowerCase());
  }
  return [...refs];
}

function walkFs(items: FsItem[]): FsItem[] {
  const out: FsItem[] = [];
  const stack = [...items];
  while (stack.length) {
    const it = stack.pop()!;
    out.push(it);
    stack.push(...(it.children ?? []));
  }
  return out;
}

/** 计算当前内容 Bundle 被哪些 notes 引用（按不同笔记文件数统计）。 */
export async function computeRelatedNotes(root: string, projectTree: FsItem[], nodes: BundleNode[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const citeNodes = nodes.filter((n) => citeKeyOfRel(n.rel));
  if (citeNodes.length === 0) return result;
  const noteRels = walkFs(projectTree)
    .filter((it) => it.kind === "file" && it.rel.startsWith("notes/") && it.rel.toLowerCase().endsWith(".md") && !it.rel.toLowerCase().endsWith(".raw.md"))
    .map((it) => it.rel);
  const pairs: [string, string[]][] = await Promise.all(noteRels.map(async (rel): Promise<[string, string[]]> => {
    try {
      return [rel, noteRefsOf(await projRead(root, rel))];
    } catch {
      return [rel, []];
    }
  }));
  for (const node of citeNodes) {
    const slug = (citeKeyOfRel(node.rel) ?? "").slice(1).toLowerCase();
    if (!slug) continue;
    result.set(node.rel, pairs.filter(([, refs]) => refs.includes(slug)).map(([rel]) => rel));
  }
  return result;
}

function dateLabel(ms: number, approximate: boolean): { label: string; title: string } {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return {
    label: `${yyyy}-${mm}-${dd}`,
    title: approximate ? "未记录导入时间，按最早文件时间近似显示" : "导入日期",
  };
}

async function readMeta(root: string, node: BundleNode): Promise<BundleMetaFile | null> {
  try {
    return safeJson(await projRead(root, metaRelForNode(node))) as BundleMetaFile | null;
  } catch {
    return null;
  }
}

/** 汇总列表/卡片所需展示元数据：日期（meta → 最早文件时间回退）、作者（meta → bib → front matter）、关联笔记。 */
export async function loadBundleExtra(root: string, node: BundleNode, relatedNotes: string[]): Promise<BundleExtra> {
  const meta = await readMeta(root, node);
  const importedMs = meta?.importedAt ? Date.parse(meta.importedAt) : NaN;
  const fallbackSec = node.earliestModifiedAt ?? node.modifiedAt;
  const hasImported = Number.isFinite(importedMs);
  const d = hasImported
    ? dateLabel(importedMs, false)
    : fallbackSec
      ? dateLabel(fallbackSec * 1000, true)
      : { label: "未记录", title: "没有导入日期，也读不到文件时间" };

  let authors = toStringList(meta?.authors);
  let authorSource = meta?.authors ? "人工覆盖" : "";
  const bibRel = node.aux.find((a) => a.label === "BibTeX")?.rel;
  if (authors.length === 0 && bibRel) {
    try {
      authors = parseBibAuthors(await projRead(root, bibRel));
      authorSource = "BibTeX";
    } catch { /* 忽略单文件读取失败 */ }
  }
  const mdRel = node.defaultFacet?.kind === "markdown" ? node.defaultFacet.rel : node.facets.find((f) => f.kind === "markdown")?.rel;
  if (authors.length === 0 && mdRel) {
    try {
      authors = toStringList(fmFieldValue(await projRead(root, mdRel), ["authors", "author"]));
      authorSource = "front matter";
    } catch { /* 忽略单文件读取失败 */ }
  }

  return {
    citationKey: meta?.citationKey || (node.kind === "literature" ? node.name : node.displayName),
    dateLabel: d.label,
    dateTitle: d.title,
    dateSort: hasImported ? importedMs : fallbackSec ? fallbackSec * 1000 : 0,
    authors,
    authorTitle: authors.length ? `作者来源：${authorSource || "自动识别"}` : "未识别到作者",
    importedAt: hasImported ? new Date(importedMs).toISOString() : null,
    metaPath: metaRelForNode(node),
    relatedNotes,
  };
}

/** 新导入文件写入精确 importedAt；不覆盖已有 metadata。 */
export async function stampImportedMetadata(root: string, rel: string, kind: BundleKind, isDir = false): Promise<void> {
  const node = {
    rel,
    name: childNameOf(rel),
    displayName: childNameOf(rel),
    nodeType: "item" as const,
    kind,
    kindLabel: "",
    childCount: 0,
    fileCount: 0,
    isDir,
    facets: [],
    aux: [],
    defaultFacet: null,
    visualFacet: null,
  };
  try {
    await projRead(root, metaRelForNode(node));
    return; // 已有 metadata，保留原导入时间
  } catch { /* 不存在则创建 */ }
  const payload: BundleMetaFile = {
    version: 1,
    kind,
    importedAt: new Date().toISOString(),
    dateSource: "imported",
  };
  await projWrite(root, metaRelForNode(node), `${JSON.stringify(payload, null, 2)}\n`);
}
