/**
 * v0.12.39 无感同步协调层。
 *
 * - 同一项目的同步检查 / 执行 / git 快照进入同一个 FIFO 队列（单飞）；
 * - 活动计数供工具栏同步按钮显示旋转动画；
 * - 用户显式在同步中心发起操作时递增 manualIntent，正在跑的自动轮在检查后
 *   发现用户已介入就放弃自动执行，把手动选择让到前面。
 */
import type { DavSyncCheckReport } from "./bridge";

let activeCount = 0;
const activityListeners = new Set<() => void>();

function emitActivity() {
  for (const listener of activityListeners) listener();
}

export function subscribeSyncActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

/** 给 React.useSyncExternalStore 用：返回原始布尔值（稳定快照）。 */
export function getSyncActivitySnapshot(): boolean {
  return activeCount > 0;
}

export function beginSyncActivity(): () => void {
  activeCount += 1;
  emitActivity();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeCount = Math.max(0, activeCount - 1);
    emitActivity();
  };
}

export function withSyncActivity<T>(task: () => Promise<T>): Promise<T> {
  const end = beginSyncActivity();
  return Promise.resolve().then(task).finally(end);
}

const tails = new Map<string, Promise<unknown>>();

/** 同一项目的同步任务串行；不同项目互不阻塞。调用时立刻入队，返回该任务的结果。 */
export function enqueueProjectSync<T>(root: string, task: () => Promise<T>): Promise<T> {
  const prev = tails.get(root) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => withSyncActivity(task));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(root, tail);
  void tail.then(() => {
    if (tails.get(root) === tail) tails.delete(root);
  });
  return run;
}

const manualIntents = new Map<string, number>();

/** 同步中心里用户显式点了一个方向/手动动作时调用。 */
export function markManualSyncIntent(root: string): void {
  manualIntents.set(root, (manualIntents.get(root) ?? 0) + 1);
}

export function getManualSyncIntent(root: string): number {
  return manualIntents.get(root) ?? 0;
}

/** 需要用户决定（或首次同步）的条目数：用于状态碑点、不自动执行。 */
export function syncPendingCount(check: DavSyncCheckReport): number {
  let n =
    check.conflicts.length +
    check.localMissing.length +
    check.remoteMissing.length +
    check.unknown.length;
  if (check.firstSync) n += check.localOnly.length + check.remoteOnly.length;
  return n;
}

export interface ProjectSyncStatus {
  pending: number;
  lastAt: number | null;
  firstSync: boolean;
  error: string | null;
  /** 最近一次自动轮成功搬运的数量（供状态条 tooltip） */
  lastPushed: number;
  lastPulled: number;
}

export function emptySyncStatus(): ProjectSyncStatus {
  return { pending: 0, lastAt: null, firstSync: false, error: null, lastPushed: 0, lastPulled: 0 };
}
