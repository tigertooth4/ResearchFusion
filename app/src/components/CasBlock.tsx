// CAS 代码块交互组件（TinyTalk 卡片式）：拆成两个注水挂载点——
//  CasRunButton → 头部 [data-cas-actions]（运行/停止 + 状态徽标）；
//  CasOutput    → 底部 .cas-output（文本结果 + 临时 AI 对话 footer）。
// 两者订阅同一稳定块键的执行状态（casBlocks），跨重渲染/切视图保活。
// 按钮 onMouseDown preventDefault：预览面是 contenteditable，点按钮不能夺焦触发 blur 回写重渲染。
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { getCasState, runBlock, stopBlock, subscribeCas, type CasStatus } from "../lib/casBlocks";
import { imageDataUrl, mediaDataUrl } from "../lib/bridge";
import { kernelForLang } from "../lib/kernels";
import { loadSettings } from "../lib/settings";
import { CasBlockChat } from "./CasBlockChat";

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

function useCasState(blockKey: string) {
  const subscribe = useCallback((cb: () => void) => subscribeCas(blockKey, cb), [blockKey]);
  const snapshot = useCallback(() => getCasState(blockKey), [blockKey]);
  return useSyncExternalStore(subscribe, snapshot);
}

/** 头部右侧：实心 accent 运行按钮（运行中切停止）+ 状态徽标。 */
export function CasRunButton({ blockKey, root, rel, lang, code }: Props) {
  const state = useCasState(blockKey);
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
    <>
      {STATUS_LABEL[state.status] ? (
        <span className="cas-badge" data-status={state.status}>
          {STATUS_LABEL[state.status]}
        </span>
      ) : null}
      <button
        type="button"
        className={running ? "cas-btn cas-stop" : "cas-btn cas-run"}
        onMouseDown={swallowFocus}
        onClick={running ? onStop : onRun}
      >
        {running ? (
          <>
            <svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden>
              <rect x="6" y="6" width="12" height="12" rx="1.5" />
            </svg>
            停止
          </>
        ) : (
          <>
            <svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden>
              <path d="M7 5.5v13a1 1 0 0 0 1.5.87l11-6.5a1 1 0 0 0 0-1.74l-11-6.5A1 1 0 0 0 7 5.5z" />
            </svg>
            运行
          </>
        )}
      </button>
    </>
  );
}

const EMPTY_ARTIFACTS: string[] = [];
const VIDEO_RE = /\.(mp4|webm)$/i;

/** P3：CAS 产物媒体（图形/动画）——按项目相对路径加载为 data URL 并内嵌展示。 */
function CasMedia({ root, artifacts }: { root: string; artifacts: string[] }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const key = artifacts.join("\n");
  useEffect(() => {
    let dead = false;
    for (const rel of artifacts) {
      const load = VIDEO_RE.test(rel) ? mediaDataUrl : imageDataUrl;
      void load(root, rel)
        .then((u) => {
          if (!dead) setUrls((m) => ({ ...m, [rel]: u }));
        })
        .catch(() => {});
    }
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, key]);
  return (
    <div className="cas-media">
      {artifacts.map((rel) => {
        const url = urls[rel];
        if (!url) return null;
        return VIDEO_RE.test(rel) ? (
          <video key={rel} className="cas-media-item" src={url} controls playsInline />
        ) : (
          <img key={rel} className="cas-media-item" src={url} alt="" />
        );
      })}
    </div>
  );
}

/** 底部：文本输出（有结果时）+ 媒体产物 + 临时 AI 对话 footer（常驻）。 */
export function CasOutput({ blockKey, root, rel, lang, code }: Props) {
  const state = useCasState(blockKey);
  const artifacts = state.artifacts ?? EMPTY_ARTIFACTS;
  return (
    <div className="cas-ui" contentEditable={false}>
      {state.text ? (
        <pre className="cas-result" data-status={state.status}>
          {state.text}
        </pre>
      ) : null}
      {artifacts.length > 0 ? <CasMedia root={root} artifacts={artifacts} /> : null}
      <CasBlockChat blockKey={blockKey} root={root} rel={rel} lang={lang} code={code} />
    </div>
  );
}