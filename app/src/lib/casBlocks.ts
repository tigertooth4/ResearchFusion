// CAS 代码块执行状态层（P1 / B2）。
// 职责：
//  1) 跨编辑稳定的块键 reconcile（移植 TinyTalk blockKeys.ts）：代码改了键不变，运行输出/状态不丢；
//     按文档 scope 分池隔离，避免 B 文件的同语言块「接管」A 文件的键把输出串过去。
//  2) 模块级 execStates 状态机（idle/running/done/error/cancelled），供渲染后注水的 React 组件订阅。
//  3) runBlock/stopBlock 编排：稳定块键 ↔ 每次运行唯一 execKey 分离——
//     稳定键只作前端状态映射；execKey 每次运行新生成，传 kernelExec 作注册表登记 + 杀进程定位。
//     这样失败后的同 key 60s 冷却不会挡住「改代码立刻重跑」，去重由前端 running 守卫负责。
//  4) 切标签/块删除时清理状态并取消仍在跑的子进程，避免孤儿内核进程。
import { kernelExec, kernelKill, listJobs, cancelJob, projRead, runsList, type KernelOutput, type RunRecord } from "./bridge";
import { disposeChat } from "./casChat";
import { casBlockKey } from "./casIds";
import { clearCasExecContext, casSharedTarget, prepareCasExecution } from "./casRuntime";
import type { CasPlot } from "./casRender";

/** 该文档 CAS 产物目录（相对项目根）：<bundleDir>/cas/<块内容哈希>。根目录平铺 md 用 cas/<id>。
 *  目录名取内容哈希而非运行期稳定键，跨重启可复现，供 hydrate 恢复 output.txt。 */
export function casArtifactDir(rel: string, lang: string, code: string): string {
  const slash = rel.lastIndexOf("/");
  const bundleDir = slash >= 0 ? rel.slice(0, slash) : "";
  const id = casBlockKey(lang.trim().toLowerCase(), code);
  return bundleDir ? `${bundleDir}/cas/${id}` : `cas/${id}`;
}

/** 从落盘产物恢复该块结果（仅内存里尚无状态时）：读 output.txt + status.txt。
 *  跨重启/切文件回来时先 load 再显示；出错/缺失静默忽略（保持 idle）。 */
export async function restoreCasState(root: string, key: string, artifactDir: string): Promise<void> {
  if (!root || !artifactDir || getCasState(key).status !== "idle") return;
  try {
    let text = "";
    try {
      text = await projRead(root, `${artifactDir}/output.txt`);
    } catch {
      /* 纯图形块可能无 output.txt */
    }
    let artifacts: string[] = [];
    try {
      artifacts = (await projRead(root, `${artifactDir}/artifacts.txt`)).split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      /* 无媒体产物 */
    }
    if (!text && artifacts.length === 0) return;
    if (getCasState(key).status !== "idle") return; // 期间已运行
    let kind = "text";
    try {
      kind = (await projRead(root, `${artifactDir}/status.txt`)).trim();
    } catch {
      /* status 缺失按成功处理 */
    }
    let runId: string | undefined;
    try {
      runId = (await projRead(root, `${artifactDir}/run_id.txt`)).trim() || undefined;
    } catch {
      /* 旧版产物无 run_id.txt，回退按账本里的 artifactDir 反查 */
    }
    if (!runId) {
      try {
        const runs = await getRunsForRestore(root);
        runId = runs.find((r) => r.kind === "cas" && r.artifactDir === artifactDir)?.id;
      } catch {
        /* 账本不可用时仍恢复输出，仅不显示运行入口 */
      }
    }
    if (getCasState(key).status !== "idle") return; // 期间已运行
    setState(key, { status: kind === "error" ? "error" : "done", text, artifacts, runId });
  } catch {
    /* 尚无落盘结果 */
  }
}

/** 同一轮恢复里多个旧产物块只读一次运行账本（500 条 JSON 读取不应按块重复）。 */
const runListForRestore = new Map<string, { at: number; rows: Promise<RunRecord[]> }>();
function getRunsForRestore(root: string): Promise<RunRecord[]> {
  const now = Date.now();
  const hit = runListForRestore.get(root);
  if (hit && now - hit.at < 3000) return hit.rows;
  const rows = runsList(root, 500).catch(() => [] as RunRecord[]);
  runListForRestore.set(root, { at: now, rows });
  return rows;
}

export type CasStatus = "idle" | "running" | "done" | "error" | "cancelled";

/** 单个 CAS 块的执行状态。text 为输出文本或错误/终止提示；artifacts 为 cas/<id>/ 下的媒体产物相对路径。 */
export interface CasExecState {
  status: CasStatus;
  text: string;
  artifacts?: string[];
  /** 本次执行对应的运行账本 id（可点击查看运行详情/产物）。 */
  runId?: string;
  /** render:mathjs / 默认前端绘图管线解析出的图形；不落盘，由 CasPlotView 渲染。 */
  plot?: CasPlot;
}

const IDLE: CasExecState = { status: "idle", text: "" };

// 稳定块键 → 状态。状态对象整体替换（不可变），保证 useSyncExternalStore 快照引用稳定。
const states = new Map<string, CasExecState>();
// 稳定块键 → 订阅回调集合（每个注水组件只订阅自己那块，互不牵连重渲染）。
const listeners = new Map<string, Set<() => void>>();
// 稳定块键 → 当前运行信息（每次运行的 execKey + 登记用的 root/rel，供终止/清理定位）。
const running = new Map<string, { execKey: string; root: string; rel: string }>();
// 被用户主动终止的块键集合：runBlock 收尾据此区分「取消」与「普通错误」。
const killed = new Set<string>();
// 运行中被删除/切标签清理的块键：runBlock 续体据此跳过状态回写，避免向已清理的键「复活」状态。
// 仅在清理时仍有在飞运行时标记，runBlock 收尾即消费，集合不会无限增长。
const retired = new Set<string>();

function setState(key: string, s: CasExecState): void {
  states.set(key, s);
  const set = listeners.get(key);
  if (set) for (const fn of set) fn();
}

/** 读取某块当前状态；未运行过返回共享的 idle 单例（引用稳定）。 */
export function getCasState(key: string): CasExecState {
  return states.get(key) ?? IDLE;
}

/** 订阅某块状态变化，返回退订函数。配合 useSyncExternalStore(subscribe, () => getCasState(key))。 */
export function subscribeCas(key: string, cb: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(cb);
  return () => {
    const s = listeners.get(key);
    if (!s) return;
    s.delete(cb);
    if (s.size === 0) listeners.delete(key);
  };
}

let execCounter = 0;
function genExecKey(): string {
  execCounter += 1;
  return `cas_${Date.now().toString(36)}_${execCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 文档 scope 标识：root + rel 组合，不同文件的块键空间互相隔离。 */
export function casScope(root: string, rel: string): string {
  return `${root}\u0000${rel}`;
}

// ——— 跨编辑稳定键 reconcile（移植自 TinyTalk blockKeys.ts，按 scope 分池）———

export interface CasBlockInput {
  lang: string;
  code: string;
}
interface PrevEntry extends CasBlockInput {
  key: string;
  hash: string;
}

const prevPools = new Map<string, PrevEntry[]>();
let keyCounter = 0;

function contentHash(lang: string, code: string): string {
  const s = `${lang}\n${code}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function newKey(): string {
  keyCounter += 1;
  return `cb_${keyCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 清理某个块键的外挂状态；若仍在运行则取消子进程。块删除/切标签时调用。 */
function cleanupKey(key: string): void {
  const info = running.get(key);
  if (info) {
    retired.add(key); // 有在飞运行：标记退役，runBlock 收尾跳过回写
    void cancelExec(info);
  }
  running.delete(key);
  killed.delete(key);
  states.delete(key);
  listeners.delete(key);
  disposeChat(key);
}

/**
 * 给一版文档里的所有 CAS 块分配跨编辑稳定键。
 * 调用方一次性传入整版块（按文档顺序），对同一版重复调用幂等。
 * 三步 reconcile：① 内容不变按哈希复用原键；② 新增/修改按顺序距离就近接管未复用旧键；
 * ③ 没人接管的旧键视为块已删除，清理其状态。scope 须编辑区与预览区一致。
 */
export function assignCasKeys(next: CasBlockInput[], scope: string): string[] {
  const prevEntries = prevPools.get(scope) ?? [];
  const nextMeta = next.map((b, i) => ({ ...b, ordinal: i, hash: contentHash(b.lang, b.code) }));
  const usedPrev = new Set<number>();
  const keys: Array<string | undefined> = new Array(next.length);

  // ① 内容没变的块：按内容哈希复用（重复内容按队列消耗）
  const byHash = new Map<string, number[]>();
  prevEntries.forEach((p, i) => {
    const q = byHash.get(p.hash);
    if (q) q.push(i);
    else byHash.set(p.hash, [i]);
  });
  nextMeta.forEach((n, idx) => {
    const q = byHash.get(n.hash);
    if (!q) return;
    while (q.length && usedPrev.has(q[0])) q.shift();
    if (!q.length) return;
    const pi = q.shift()!;
    usedPrev.add(pi);
    keys[idx] = prevEntries[pi].key;
  });

  // ② 新增/修改的块：在未复用旧块里按顺序距离就近接管（改代码不丢状态）
  const availPrev = prevEntries.map((p, i) => ({ p, i, ordinal: i })).filter((x) => !usedPrev.has(x.i));
  nextMeta.forEach((n, idx) => {
    if (keys[idx]) return;
    let best = -1;
    let bestScore = Infinity;
    for (let a = 0; a < availPrev.length; a++) {
      const x = availPrev[a];
      if (x.i < 0) continue;
      const dist = Math.abs(x.ordinal - n.ordinal);
      const langPenalty = x.p.lang === n.lang ? 0 : 0.5;
      const score = dist + langPenalty;
      if (score < bestScore || (score === bestScore && best >= 0 && x.ordinal < availPrev[best].ordinal)) {
        best = a;
        bestScore = score;
      }
    }
    if (best >= 0) {
      const pi = availPrev[best].i;
      availPrev[best] = { ...availPrev[best], i: -1 };
      usedPrev.add(pi);
      keys[idx] = prevEntries[pi].key;
    } else {
      keys[idx] = newKey();
    }
  });

  // ③ 旧块中没人接管的键：块已删除，清理外挂状态
  for (let i = 0; i < prevEntries.length; i++) {
    if (!usedPrev.has(i)) cleanupKey(prevEntries[i].key);
  }

  prevPools.set(
    scope,
    nextMeta.map((n, idx) => ({ key: keys[idx]!, lang: n.lang, code: n.code, hash: n.hash })),
  );
  return keys.map((k) => k!);
}

/** 切标签/关闭文档：清理该 scope 全部块状态，取消仍在跑的子进程，释放键池。 */
export function disposeCasScope(scope: string): void {
  const pool = prevPools.get(scope);
  if (pool) for (const e of pool) cleanupKey(e.key);
  prevPools.delete(scope);
  clearCasExecContext(scope);
}

// ——— run / stop 编排 ———

/** 经任务注册表取消（置 cancelled 标志 → Rust watcher 杀进程 + worker 边界 check 丢弃结果），再兜底即时杀子进程。 */
async function cancelExec(info: { execKey: string; root: string; rel: string }): Promise<void> {
  try {
    const jobs = await listJobs(info.root);
    const job = jobs.find(
      (j) => j.kind === "kernel" && j.key === info.execKey && (j.state === "running" || j.state === "queued"),
    );
    if (job) await cancelJob(info.root, job.id);
  } catch {
    /* 注册表查询失败不影响兜底杀进程 */
  }
  await kernelKill(info.execKey);
}

export interface RunCasOptions {
  key: string; // 稳定块键
  root: string;
  rel: string;
  lang: string;
  code: string;
  path: string; // 内核可执行路径（设置项，空串走自动解析）
}

/** 运行一个 CAS 块。已在运行则直接返回（前端去重守卫，注册表去重为后端兜底）。 */
export async function runBlock(opts: RunCasOptions): Promise<void> {
  const { key, root, rel, lang, code, path } = opts;
  if (getCasState(key).status === "running") return;
  const execKey = genExecKey();
  running.set(key, { execKey, root, rel });
  killed.delete(key);
  setState(key, { status: "running", text: "" });

  let out: KernelOutput;
  try {
    const artifactDir = casArtifactDir(rel, lang, code);
    const target = casSharedTarget(lang);
    const prepared = target ? prepareCasExecution(casScope(root, rel), target, code) : null;
    if (prepared?.plot) {
      running.delete(key);
      setState(key, { status: "done", text: "", plot: prepared.plot });
      return;
    }
    if (prepared?.error) {
      running.delete(key);
      setState(key, { status: "error", text: prepared.error });
      return;
    }
    out = await kernelExec(root, rel, lang, prepared?.code ?? code, path, execKey, artifactDir);
  } catch (e) {
    out = { type: "error", text: String(e) };
  }
  running.delete(key);

  // 运行期间块被删除/切标签清理：键已退役，跳过回写（状态已被 cleanupKey 清空）。
  if (retired.delete(key)) return;

  const runId = out.runId ?? undefined;
  if (killed.delete(key)) {
    setState(key, { status: "cancelled", text: "已终止：内核进程已被强制结束", runId });
    return;
  }
  const artifacts = out.artifacts ?? [];
  if (out.type === "error") {
    // 注册表取消后 worker 边界 check 返回 CANCELLED_MESSAGE，据此区分取消与真错误。
    const cancelled = out.text.includes("任务已取消");
    setState(key, { status: cancelled ? "cancelled" : "error", text: out.text, artifacts, runId });
  } else {
    setState(key, { status: "done", text: out.text, artifacts, runId });
  }
}

/** 终止某块正在运行的内核进程；无运行则 no-op。状态收尾由 runBlock 在 kernelExec 返回后落定。 */
export async function stopBlock(key: string): Promise<void> {
  const info = running.get(key);
  if (!info) return;
  killed.add(key);
  await cancelExec(info);
}
