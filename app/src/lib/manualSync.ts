import {
  davSync,
  davSyncDirection,
  davSyncDirectionPreview,
  gitSnapshot,
  loadDavConfig,
  type DavDirectionMode,
  type DavDirectionPreview,
} from "./bridge";
import { enqueueProjectSync, markManualSyncIntent } from "./syncCoordinator";
import type { ProjectMeta } from "./types";

export type ManualSyncMode = "merge" | DavDirectionMode;

export interface AllManualSyncResult {
  notice: string;
  errors: string[];
  cancelled?: boolean;
}

/** 手动同步与自动轮共用 FIFO；先声明用户意图，正在跑的自动轮就不自动写入。 */
export async function queueManualSync<T>(root: string, fn: () => Promise<T>): Promise<T> {
  markManualSyncIntent(root);
  return enqueueProjectSync(root, fn);
}

/** 任何真正写盘的同步前后各 git 快照一次（与旧同步中心同一安全语义）。 */
export async function withSyncSnapshot<T extends { pushed: string[]; pulled: string[] }>(
  root: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    await gitSnapshot(root);
  } catch (e) {
    throw new Error(`同步前 git 快照失败，本次未改动文件：${e instanceof Error ? e.message : String(e)}`);
  }
  const report = await fn();
  if (report.pushed.length || report.pulled.length) {
    try {
      await gitSnapshot(root, `同步快照：推送 ${report.pushed.length} / 拉取 ${report.pulled.length}`);
    } catch {
      // 同步已成功；快照失败不应把结果说成同步失败（下一次快照会补上工作区改动）。
    }
  }
  return report;
}

export function projectSyncChanges(p: DavDirectionPreview): number {
  return p.uploads.length + p.downloads.length + p.deleteRemote.length + p.moveToTrash.length;
}

export function manualSyncModeTitle(mode: ManualSyncMode): string {
  return mode === "merge" ? "双向合并" : mode === "local" ? "以本地为准" : "以远端为准";
}

/**
 * 侧栏「对全部项目同步」：三种方式点击菜单后直接开始（方向同步内部先读预览；
 * 仅当某个项目删除超过保护阈值时用 confirm 确认）。返回聚合提示，由 App 显示 toast。
 */
export async function runAllManualSync(
  cfg: NonNullable<ReturnType<typeof loadDavConfig>>,
  projects: ProjectMeta[],
  mode: ManualSyncMode,
  onProjectApplied: (root: string, pulled: string[]) => void,
): Promise<AllManualSyncResult> {
  const errors: string[] = [];
  if (mode === "merge") {
    let pushed = 0, pulled = 0, conflicts = 0, unchanged = 0;
    for (const item of projects) {
      try {
        const report = await queueManualSync(item.root, () =>
          withSyncSnapshot(item.root, () => davSync(cfg, item.root)),
        );
        pushed += report.pushed.length;
        pulled += report.pulled.length;
        conflicts += report.conflicts.length;
        unchanged += report.unchanged;
        onProjectApplied(item.root, report.pulled);
      } catch (e) {
        errors.push(`${item.name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return {
      notice: `全部项目双向合并完成：上传 ${pushed} · 拉取 ${pulled} · 冲突 ${conflicts} · 未变 ${unchanged}${errors.length ? ` · ${errors.length} 个失败` : ""}`,
      errors,
    };
  }

  const items: { project: ProjectMeta; preview: DavDirectionPreview }[] = [];
  for (const item of projects) {
    try {
      const preview = await queueManualSync(item.root, () =>
        davSyncDirectionPreview(cfg, item.root, mode),
      );
      items.push({ project: item, preview });
    } catch (e) {
      errors.push(`${item.name}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const warned = items.filter((item) => item.preview.blocked).length;
  if (warned > 0 && typeof window !== "undefined") {
    const ok = window.confirm(
      `有 ${warned} 个项目将删除超过 50% 的文件。删除保护已改为警告，仍要继续执行吗？`,
    );
    if (!ok) return { notice: "已取消全部项目方向同步（未改动文件）", errors, cancelled: true };
  }

  let pushed = 0, pulled = 0, deleted = 0, trashed = 0;
  for (const item of items) {
    if (projectSyncChanges(item.preview) === 0) continue;
    try {
      const root = item.project.root;
      const report = await queueManualSync(root, () =>
        withSyncSnapshot(root, () => davSyncDirection(cfg, root, mode)),
      );
      pushed += report.pushed.length;
      pulled += report.pulled.length;
      deleted += report.deletedRemote.length;
      trashed += report.movedToTrash.length;
      onProjectApplied(root, report.pulled);
    } catch (e) {
      errors.push(`${item.project.name}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const blocked = items.filter((item) => item.preview.blocked).length;
  return {
    notice: `全部项目${mode === "local" ? "以本地为准" : "以远端为准"}同步完成：上传 ${pushed} · 拉取 ${pulled} · 删除远端 ${deleted} · 移入回收站 ${trashed}${blocked ? ` · 删除警告 ${blocked}` : ""}${errors.length ? ` · ${errors.length} 个失败` : ""}`,
    errors,
  };
}
