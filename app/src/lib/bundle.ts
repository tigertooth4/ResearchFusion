// v0.11.94：Bundle（逻辑打包）——条目整体呈现，内部子文件默认隐藏。
// 磁盘结构不动：literature/<slug>/ 与 notes/<日期-标题>/ 本身就是自包含目录，
// 这里只定义「哪些目录算条目、条目的主文稿/扫描稿/图/日志是哪几个文件」。
import type { FsItem } from "./types";
import { bundleBase, pickDisplayMd } from "./bundleNames";

export interface BundleInfo {
  /** 条目目录 rel */
  rel: string;
  /** 目录名 */
  name: string;
  /** 展示名（notes 的 YYMMDD- 日期前缀在卡片上隐去，悬停可见全名） */
  displayName: string;
  /** 主文稿 md（优先与目录同名，其次第一个非隐藏 .md） */
  md: string | null;
  /** 扫描稿 PDF（优先 original.pdf / scan.pdf / note.pdf，其次第一个 .pdf） */
  scan: string | null;
  /** 页图（page-*.png/jpg，按文件名排序） */
  images: string[];
  /** 日志（*.log） */
  logs: string[];
  /** BibTeX（第一个 .bib） */
  bib: string | null;
  /** 目录内文件总数（含隐藏） */
  fileCount: number;
  /** 条目种类 */
  kind: "literature" | "note" | "generic";
}

/** 目录是否应作为「条目（Bundle）」整体呈现 */
export function isBundleDir(item: FsItem, parentRel: string): boolean {
  if (item.kind !== "dir") return false;
  const top = parentRel === "" ? item.name : parentRel.split("/")[0];
  if (top === "literature" || top === "notes") return true;
  // 其它位置的目录：内含 md 即视为条目（用户自建子目录里的笔记包）
  return (item.children ?? []).some((c) => c.kind === "file" && c.name.toLowerCase().endsWith(".md"));
}

/** 提取条目信息（基于 projList 返回的目录子节点，不再读盘） */
export function bundleInfo(item: FsItem): BundleInfo {
  const children = item.children ?? [];
  const files = children.filter((c) => c.kind === "file");
  const lower = (n: string) => n.toLowerCase();
  const hidden = (n: string) => n.startsWith(".");

  // v0.13.29：主文稿统一为「与目录 base 同名 .md」（旧 -fusion/paper 兼容），排除 -orig 原稿。
  const md = pickDisplayMd(files, item.name);

  const pdfs = files.filter((c) => lower(c.name).endsWith(".pdf"));
  // v0.12.26：notes 主 PDF 与目录同 stem（<目录>.pdf），其次旧命名；v0.13.29 base 去 .md 后缀
  const scan =
    pdfs.find((c) => lower(c.name) === `${lower(bundleBase(item.name))}.pdf`) ??
    pdfs.find((c) => ["original.pdf", "scan.pdf", "note.pdf"].includes(lower(c.name))) ??
    pdfs[0] ??
    null;

  const images = files
    .filter((c) => /\.(png|jpe?g)$/i.test(c.name) && !hidden(c.name))
    .filter((c) => !/\.(clean|enhanced|ink)\.png$/i.test(c.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((c) => c.rel);

  const logs = files.filter((c) => lower(c.name).endsWith(".log")).map((c) => c.rel);
  const bib = files.find((c) => lower(c.name).endsWith(".bib"))?.rel ?? null;

  const top = item.rel.split("/")[0];
  const kind: BundleInfo["kind"] = top === "literature" ? "literature" : top === "notes" ? "note" : "generic";

  // notes/26-11-13-0930-标题 → 卡片隐去日期前缀（yy-mm-dd- / 旧 YYMMDD-）；
  // v0.13.31：目录名 <name>.md/ 时先剥 .md 后缀显示
  const baseName = bundleBase(item.name);
  const displayName = kind === "note" ? baseName.replace(/^(?:\d{2}-\d{2}-\d{2}|\d{6}|\d{8})-/, "") : baseName;

  return {
    rel: item.rel,
    name: item.name,
    displayName,
    md: md?.rel ?? null,
    scan: scan?.rel ?? null,
    images,
    logs,
    bib,
    fileCount: files.length,
    kind,
  };
}
