// v0.11.71：Recent 区改为「最近访问的项目内文件」（最多 5 个，跨项目，持久化 localStorage）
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

/** v0.12.9：literature/<slug>/paper.md → literature/<slug>/<slug>-fusion.md */
export function remapFusedRel(rel: string): string {
  const m = rel.match(/^literature\/([^/]+)\/paper\.md$/);
  return m ? `literature/${m[1]}/${m[1]}-fusion.md` : rel;
}
