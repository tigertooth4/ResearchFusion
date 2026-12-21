// v0.12.0：统一 Bundle 模型——容器 Bundle（目录，可逐级进入）与内容 Bundle（条目，含 facets/aux）。
// 这是第一阶段标准化层：识别规则集中在此注册表，列表/卡片/菜单/导出共用同一份节点模型。
// 磁盘结构不动；旧的 bundle.ts 继续服务文件树，后续再迁移。

import type { FsItem } from "./types";

export type BundleKind =
  | "literature"
  | "note"
  | "aiChat"
  | "idea"
  | "computation"
  | "writing"
  | "animation"
  | "generic";

export type BundleNodeType = "container" | "item";

export type FacetKind = "markdown" | "pdf" | "image" | "video" | "audio" | "file";

export interface BundleFacet {
  id: string;
  label: string;
  kind: FacetKind;
  /** 项目相对路径 */
  rel: string;
}

export interface BundleAux {
  id: string;
  label: string;
  rel: string;
}

export interface BundleNode {
  rel: string;
  name: string;
  displayName: string;
  nodeType: BundleNodeType;
  kind: BundleKind;
  kindLabel: string;
  /** 容器：子项数量；条目：目录内直接文件数 */
  childCount: number;
  fileCount: number;
  /** 条目是否为目录型（单文件条目是文件型 Bundle） */
  isDir: boolean;
  /** 自身修改时间（Unix 秒） */
  modifiedAt?: number;
  /** 目录型条目递归取最早子孙文件时间；单文件条目等于自身 */
  earliestModifiedAt?: number;
  facets: BundleFacet[];
  aux: BundleAux[];
  /** 点击条目默认打开的 facet（文献/笔记默认 Markdown，缺失时回退第一个 facet） */
  defaultFacet: BundleFacet | null;
  /** 卡片优先展示的封面 facet（优先 PDF/图片/视频等视觉形态） */
  visualFacet: BundleFacet | null;
}

/** 项目标准分类目录：这些目录本身是容器 Bundle，不是内容条目 */
const CATEGORY_DIRS = new Set([
  "literature",
  "notes",
  "ai-chats",
  "ideas",
  "computation",
  "writing",
  "animations",
  "assets",
]);

const KIND_BY_TOP: Record<string, BundleKind> = {
  literature: "literature",
  notes: "note",
  "ai-chats": "aiChat",
  ideas: "idea",
  computation: "computation",
  writing: "writing",
  animations: "animation",
  assets: "generic",
};

const KIND_LABEL: Record<BundleKind, string> = {
  literature: "文献",
  note: "笔记",
  aiChat: "AI 问答",
  idea: "想法",
  computation: "计算",
  writing: "写作",
  animation: "动画",
  generic: "条目",
};

const lower = (n: string) => n.toLowerCase();
const hidden = (n: string) => n.startsWith(".");

function topOf(item: FsItem, parentRel: string): string {
  if (parentRel) return parentRel.split("/")[0];
  return item.rel.split("/")[0] || item.name;
}

/** 仅按项目相对路径第一段的 kind 推断（导入落 metadata 用） */
export function kindForRel(rel: string): BundleKind {
  return KIND_BY_TOP[rel.split("/")[0]] ?? "generic";
}

export function kindOf(item: FsItem, parentRel: string): BundleKind {
  return KIND_BY_TOP[topOf(item, parentRel)] ?? "generic";
}

/** 目录是否为「内容条目 Bundle」；分类目录与无文稿的普通目录仍是容器 */
export function isItemNode(item: FsItem, parentRel: string): boolean {
  if (item.kind === "file") return !hidden(item.name);
  // 标准分类目录无论出现在哪一级都保持容器语义（如 computation/assets/）
  if (CATEGORY_DIRS.has(item.name)) return false;
  const kind = kindOf(item, parentRel);
  if (kind === "literature" || kind === "note" || kind === "writing" || kind === "animation") return true;
  return (item.children ?? []).some((c) => c.kind === "file" && lower(c.name).endsWith(".md") && !hidden(c.name));
}

function prefer<T extends FsItem>(arr: T[], names: string[]): T | null {
  for (const name of names) {
    const hit = arr.find((c) => lower(c.name) === name);
    if (hit) return hit;
  }
  return arr[0] ?? null;
}

function facetKindFor(name: string): FacetKind {
  const n = lower(name);
  if (n.endsWith(".md")) return "markdown";
  if (n.endsWith(".pdf")) return "pdf";
  if (/\.(png|jpe?g|gif|webp|avif|heic)$/.test(n)) return "image";
  if (/\.(mp4|mov|webm|m4v)$/.test(n)) return "video";
  if (/\.(mp3|wav|m4a|flac|ogg)$/.test(n)) return "audio";
  return "file";
}

function isDerivateImage(name: string): boolean {
  return /\.(clean|enhanced|ink)\.png$/i.test(name);
}

function auxLabel(name: string, kind: BundleKind): string {
  const n = lower(name);
  if (n.endsWith(".bib")) return "BibTeX";
  if (n === "annotations.md") return "标注";
  if (n.endsWith(".typ")) return "Typst 源码";
  if (n.endsWith(".tex")) return "LaTeX 源码";
  if (n.endsWith(".json")) return "结构化数据";
  if (n.endsWith(".log")) return "日志";
  if (n.endsWith(".py")) return "Python 脚本";
  if (kind === "note" && /\.(png|jpe?g)$/.test(n)) return "页图";
  return "文件";
}

function earliestMtime(item: FsItem): number | undefined {
  let best = item.modifiedAt;
  for (const child of item.children ?? []) {
    const t = earliestMtime(child);
    if (t !== undefined && (best === undefined || t < best)) best = t;
  }
  return best;
}

/** v0.12.5：与 facet 同口径的「主文稿」选择（Fusion 高亮落点）——annotations.md 永不参与 */
export function mainMdItem(item: FsItem): FsItem | null {
  const files = item.kind === "dir" ? (item.children ?? []).filter((c) => c.kind === "file" && !hidden(c.name)) : [item];
  const mds = files.filter(
    (c) => lower(c.name).endsWith(".md") && !lower(c.name).endsWith(".raw.md") && lower(c.name) !== "annotations.md",
  );
  return prefer(mds, [`${lower(item.name)}-fusion.md`, `${lower(item.name)}.md`, "paper.md", "note.md", "main.md"]);
}

function itemNode(item: FsItem, parentRel: string): BundleNode {
  const kind = kindOf(item, parentRel);
  const files = item.kind === "dir" ? (item.children ?? []).filter((c) => c.kind === "file" && !hidden(c.name)) : [item];
  const dirs = item.kind === "dir" ? (item.children ?? []).filter((c) => c.kind === "dir") : [];

  const md = mainMdItem(item);
  const pdfs = files.filter((c) => lower(c.name).endsWith(".pdf"));
  const images = files
    .filter((c) => /\.(png|jpe?g|gif|webp|avif|heic)$/i.test(c.name) && !isDerivateImage(c.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const videos = files.filter((c) => /\.(mp4|mov|webm|m4v)$/i.test(c.name));
  const audios = files.filter((c) => /\.(mp3|wav|m4a|flac|ogg)$/i.test(c.name));

  // 注：md 的选择口径已收进 mainMdItem（annotations.md 恒为附加文件，不进 facet/主文稿候选）
  // v0.12.26：notes bundle 主 PDF 与目录同 stem（<目录>.pdf），其次旧命名
  const pdf = prefer(pdfs, [`${lower(item.name)}.pdf`, "original.pdf", "paper.pdf", "scan.pdf", "note.pdf"]);
  const image = images[0] ?? null;
  const video = videos[0] ?? null;
  const audio = audios[0] ?? null;

  const facets: BundleFacet[] = [];
  const facetRels = new Set<string>();
  const pushFacet = (id: string, label: string, file: FsItem | null) => {
    if (!file || facetRels.has(file.rel)) return;
    facetRels.add(file.rel);
    facets.push({ id, label, kind: facetKindFor(file.name), rel: file.rel });
  };

  // 视觉优先顺序：PDF/图片/视频/音频/Markdown。条目默认打开仍以 Markdown 优先。
  if (kind === "literature" || kind === "writing" || kind === "generic") {
    pushFacet("pdf", "PDF", pdf);
    pushFacet("image", "图片", image);
    pushFacet("video", "视频", video);
    pushFacet("audio", "音频", audio);
    pushFacet("markdown", "Markdown", md);
  } else if (kind === "note" || kind === "animation") {
    // notes 的“扫描版”：有 PDF 用 PDF，没有则取第一张页图
    if (pdf) pushFacet("scan", "扫描版", pdf);
    else pushFacet("scan", "扫描版", image);
    pushFacet("video", "视频", video);
    pushFacet("audio", "音频", audio);
    pushFacet("markdown", "Markdown", md);
  } else {
    pushFacet("markdown", "Markdown", md);
    pushFacet("pdf", "PDF", pdf);
    pushFacet("image", "图片", image);
    pushFacet("video", "视频", video);
    pushFacet("audio", "音频", audio);
  }
  // computation 的媒体输出优先展示，Markdown 其次（已在上方按 kind 处理：generic 分支视觉优先）
  // 未知类型单文件也至少是一个可打开 facet，避免「有文件却无从打开」
  if (facets.length === 0) pushFacet("file", "文件", files[0] ?? null);

  const aux: BundleAux[] = [];
  const auxIds = new Set<string>();
  for (const f of files) {
    if (facetRels.has(f.rel)) continue;
    if (lower(f.name).endsWith(".raw.md")) continue;
    let id = lower(f.name).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "file";
    if (auxIds.has(id)) id = `${id}-${aux.length}`;
    auxIds.add(id);
    aux.push({ id, label: auxLabel(f.name, kind), rel: f.rel });
  }

  const visualFacet = facets.find((f) => f.kind !== "markdown") ?? facets[0] ?? null;
  const defaultFacet = facets.find((f) => f.kind === "markdown") ?? facets[0] ?? null;
  // v0.12.26：隐去日期前缀（yy-mm-dd- / 旧 YYMMDD- / YYYYMMDD-）
  const displayName = kind === "note" ? item.name.replace(/^(?:\d{2}-\d{2}-\d{2}|\d{6}|\d{8})-/, "") : item.name;

  return {
    rel: item.rel,
    name: item.name,
    displayName,
    nodeType: "item",
    kind,
    kindLabel: KIND_LABEL[kind],
    childCount: dirs.length + files.length,
    fileCount: files.length,
    isDir: item.kind === "dir",
    modifiedAt: item.modifiedAt,
    earliestModifiedAt: earliestMtime(item),
    facets,
    aux,
    defaultFacet,
    visualFacet,
  };
}

function containerNode(item: FsItem, parentRel: string): BundleNode {
  const kind = kindOf(item, parentRel);
  const children = item.children ?? [];
  return {
    rel: item.rel,
    name: item.name,
    displayName: item.name,
    nodeType: "container",
    kind,
    kindLabel: KIND_LABEL[kind],
    childCount: children.length,
    fileCount: children.filter((c) => c.kind === "file").length,
    isDir: true,
    modifiedAt: item.modifiedAt,
    earliestModifiedAt: earliestMtime(item),
    facets: [],
    aux: [],
    defaultFacet: null,
    visualFacet: null,
  };
}

/** 把 projList 的某层 children 统一分成 容器 Bundle / 内容 Bundle / 普通文件条目 */
export function bundleNodes(children: FsItem[], dirRel: string): { containers: BundleNode[]; items: BundleNode[] } {
  const containers: BundleNode[] = [];
  const items: BundleNode[] = [];
  for (const it of children) {
    if (hidden(it.name)) continue;
    if (it.kind === "dir" && !isItemNode(it, dirRel)) containers.push(containerNode(it, dirRel));
    else items.push(itemNode(it, dirRel));
  }
  return { containers, items };
}

/** 统一打开动作：容器进入下一级，条目打开默认 facet */
export function openBundleTarget(node: BundleNode): string | null {
  return node.defaultFacet?.rel ?? null;
}
