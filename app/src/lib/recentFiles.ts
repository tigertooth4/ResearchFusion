// v0.11.71：Recent 区改为「最近访问的项目内文件」（最多 5 个，跨项目，持久化 localStorage）
import { bundleBase } from "./bundleNames";
export interface RecentFile {
  /** 所属项目根目录 */
  root: string;
  /** 项目内相对路径 */
  rel: string;
  /** 访问时间戳 */
  at: number;
}

const KEY = "researchfusion.recentFiles.v1";
const MAX = 5;

export function loadRecentFiles(): RecentFile[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]") as RecentFile[];
    if (!Array.isArray(raw)) return [];
    return raw.filter((f) => typeof f?.root === "string" && typeof f?.rel === "string").slice(0, MAX);
  } catch {
    return [];
  }
}

export function saveRecentFiles(list: RecentFile[]) {
  localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
}

/** 记录一次文件访问：去重置顶，截断到 5 个 */
export function pushRecentFile(list: RecentFile[], root: string, rel: string): RecentFile[] {
  return [{ root, rel, at: Date.now() }, ...list.filter((f) => !(f.root === root && f.rel === rel))].slice(0, MAX);
}

/** 旧主稿 rel（paper.md / <slug>-fusion.md）→ 统一显示稿 literature/<slug>/<base>.md */
export function remapFusedRel(rel: string): string {
  const m = rel.match(/^literature\/([^/]+)\/(paper|[^/]+-fusion)\.md$/i);
  return m ? `literature/${m[1]}/${bundleBase(m[1])}.md` : rel;
}
