// @ 文献补全弹窗的共享状态（v0.10.64）
// 为什么不用 React state：补全检测在 CodeMirror 的 ViewPlugin/keymap（编辑器扩展层）里跑，
// 而渲染模式弹窗在 React 层——两边都要读写同一份弹窗态（多选集合、高亮行、坐标），
// 走外部 store + useSyncExternalStore 订阅是最短的数据通路。
// 任一时间只有一个弹窗打开（源码/渲染两种编辑模式互斥），单例即可。

export type AtRowKind = "zotero" | "ref";

export interface AtRow {
  /** 行唯一键：zotero = zot:<itemKey>，项目文件 = ref:<slug>（多选取值/判重用它） */
  key: string;
  kind: AtRowKind;
  /** 主显示：@slug（citeLabel） */
  label: string;
  /** 第二行小字（标题；项目文件为「种类 · 标题」） */
  title: string;
  /** 应用该行时要用到的原始对象（ZoteroItem / RefCandidate） */
  extra: unknown;
}

export interface AtPopupState {
  open: boolean;
  /** code = CodeMirror 源码模式；preview = 渲染模式（决定应用/关闭路径） */
  mode: "code" | "preview";
  /** @ 后的过滤词（原文，可能含空格分隔的多关键词） */
  query: string;
  /** 展平候选（项目文件在前、Zotero 在后，与旧补全排序一致） */
  rows: AtRow[];
  /** loading = Zotero/项目文件缓存未就绪；empty = 就绪但无匹配；ready = 可选 */
  phase: "loading" | "empty" | "ready";
  /** 键盘高亮行（Enter 无选中时取它） */
  index: number;
  /** 多选集合（Space 切换；Enter 拉取全部） */
  selected: string[];
  /** 弹窗视口坐标（fixed 定位） */
  top: number;
  left: number;
  /** code 模式：@query 的文档区间（替换用） */
  codeFrom: number;
  codeTo: number;
  /** preview 模式：@query 所在文本节点与节点内偏移（原位替换用） */
  domNode: Text | null;
  domFrom: number;
}

const CLOSED: AtPopupState = {
  open: false,
  mode: "code",
  query: "",
  rows: [],
  phase: "loading",
  index: 0,
  selected: [],
  top: 0,
  left: 0,
  codeFrom: 0,
  codeTo: 0,
  domNode: null,
  domFrom: 0,
};

let state: AtPopupState = CLOSED;
const listeners = new Set<() => void>();

function emit(next: AtPopupState) {
  state = next;
  for (const l of listeners) l();
}

export function subscribeAtPopup(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function getAtPopup(): AtPopupState {
  return state;
}

export function openAtPopup(p: Omit<AtPopupState, "open">): void {
  emit({ ...p, open: true });
}

export function patchAtPopup(patch: Partial<AtPopupState>): void {
  if (!state.open) return;
  emit({ ...state, ...patch });
}

export function closeAtPopup(): void {
  if (!state.open) return;
  emit(CLOSED);
}

/** Space 切换选中：已选→取消，未选→加入（集合序 = 选取序，回车按此序拉取） */
export function toggleAtSelected(rowKey: string): void {
  if (!state.open) return;
  const sel = state.selected.includes(rowKey)
    ? state.selected.filter((k) => k !== rowKey)
    : [...state.selected, rowKey];
  emit({ ...state, selected: sel });
}
