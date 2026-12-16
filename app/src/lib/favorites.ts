// v0.12.7：收藏存储抽成共享模块——侧栏「收藏页面」区与画廊标题栏 ☆ 按钮读写同一份
// localStorage（按项目根目录分组），通过窗口事件保持两端即时同步。
// 形状与 v0.11.x 起一致：{ [projectRoot]: string[]（rel 列表，文件或目录） }

const FAV_KEY = "researchfusion.favorites.v1";

/** 收藏发生变化时广播的事件名（Sidebar / DirGallery 都监听） */
export const FAVS_CHANGED_EVENT = "researchfusion:favs-changed";

export function loadFavs(): Record<string, string[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) ?? "{}") as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
      }
      return out;
    }
  } catch { /* 坏数据当空 */ }
  return {};
}

export function saveFavs(all: Record<string, string[]>): void {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(all));
  } catch { /* 私密模式 */ }
}

/** 返回新的总表（不可变更新），调用方负责 setState + saveFavs + notifyFavsChanged */
export function toggleFavIn(all: Record<string, string[]>, root: string, rel: string): Record<string, string[]> {
  const cur = all[root] ?? [];
  const next = cur.includes(rel) ? cur.filter((r) => r !== rel) : [...cur, rel];
  return { ...all, [root]: next };
}

export function notifyFavsChanged(): void {
  window.dispatchEvent(new Event(FAVS_CHANGED_EVENT));
}
