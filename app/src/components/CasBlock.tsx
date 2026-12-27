// CAS 代码块交互组件（P1 / C2）：注水挂载到 .cas-block 的输出区，订阅 casBlocks 状态机。
// 运行/停止按钮 + 文本输出原位展示；状态由模块级 execStates 驱动，跨重渲染/切视图保活。
// 按钮 onMouseDown preventDefault：预览面是 contenteditable，点按钮不能夺焦触发 blur 回写重渲染。
import { useCallback, useSyncExternalStore } from "react";
import { getCasState, runBlock, stopBlock, subscribeCas, type CasStatus } from "../lib/casBlocks";
import { kernelForLang } from "../lib/kernels";
import { loadSettings } from "../lib/settings";

interface Props {
  blockKey: string;
  root: string;
  rel: string;
  lang: string;
  code: string;
}

const STATUS_LABEL: Record<CasStatus, string> = {
  idle: "",
  running: "运行中…",
  done: "完成",
  error: "错误",
  cancelled: "已终止",
};

export function CasBlockControls({ blockKey, root, rel, lang, code }: Props) {
  const subscribe = useCallback((cb: () => void) => subscribeCas(blockKey, cb), [blockKey]);
  const snapshot = useCallback(() => getCasState(blockKey), [blockKey]);
  const state = useSyncExternalStore(subscribe, snapshot);
  const running = state.status === "running";

  // 内核路径在点击运行时按 lang 取最新设置：改设置后下一次运行即生效，无需重注水。
  const onRun = useCallback(() => {
    const kid = kernelForLang(lang)?.id ?? "wolfram";
    const path = loadSettings().kernelPaths?.[kid] ?? "";
    void runBlock({ key: blockKey, root, rel, lang, code, path });
  }, [blockKey, root, rel, lang, code]);
  const onStop = useCallback(() => {
    void stopBlock(blockKey);
  }, [blockKey]);
  const swallowFocus = useCallback((e: React.MouseEvent) => e.preventDefault(), []);

  return (
    <div className="cas-ui" contentEditable={false}>
      <div className="cas-bar">
        <span className="cas-kernel">{kernelForLang(lang)?.name ?? lang}</span>
        <button
          type="button"
          className={running ? "cas-btn cas-stop" : "cas-btn cas-run"}
          onMouseDown={swallowFocus}
          onClick={running ? onStop : onRun}
        >
          {running ? "停止" : "运行"}
        </button>
        {STATUS_LABEL[state.status] ? (
          <span className="cas-badge" data-status={state.status}>
            {STATUS_LABEL[state.status]}
          </span>
        ) : null}
      </div>
      {state.text ? (
        <pre className="cas-result" data-status={state.status}>
          {state.text}
        </pre>
      ) : null}
    </div>
  );
}