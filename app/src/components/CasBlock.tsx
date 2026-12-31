// CAS 代码块交互组件（TinyTalk 卡片式）：拆成两个注水挂载点——
//  CasRunButton → 头部 [data-cas-actions]（运行/停止 + 状态徽标）；
//  CasOutput    → 底部 .cas-output（文本结果 + 临时 AI 对话 footer）。
// 两者订阅同一稳定块键的执行状态（casBlocks），跨重渲染/切视图保活。
// 按钮 onMouseDown preventDefault：预览面是 contenteditable，点按钮不能夺焦触发 blur 回写重渲染。
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import katex from "katex";
import { getCasState, runBlock, stopBlock, subscribeCas, type CasStatus } from "../lib/casBlocks";
import { imageDataUrl, mediaDataUrl, projRead } from "../lib/bridge";
import { kernelForLang } from "../lib/kernels";
import { loadSettings } from "../lib/settings";
import { CasBlockChat } from "./CasBlockChat";
import CasPlotView from "./CasPlotView";
import StlViewer from "./StlViewer";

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
const STL_RE = /\.stl$/i;
const MEDIA_RE = /\.(png|jpe?g|gif|webp|mp4|webm|stl)$/i;

function relFromMd(mdRel: string, artifactRel: string): string {
  const slash = mdRel.lastIndexOf("/");
  const dir = slash >= 0 ? mdRel.slice(0, slash) : "";
  return dir && artifactRel.startsWith(`${dir}/`) ? artifactRel.slice(dir.length + 1) : artifactRel;
}

/** P3：CAS 产物——图形/动画按 data URL 内嵌展示（可一键插入正文），代码产物折叠展示。 */
function CasMedia({ root, artifacts, mdRel, lang, code }: { root: string; artifacts: string[]; mdRel: string; lang: string; code: string }) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const key = artifacts.join("\n");
  useEffect(() => {
    let dead = false;
    for (const rel of artifacts) {
      if (MEDIA_RE.test(rel)) {
        const load = VIDEO_RE.test(rel) || STL_RE.test(rel) ? mediaDataUrl : imageDataUrl;
        void load(root, rel)
          .then((u) => {
            if (!dead) setUrls((m) => ({ ...m, [rel]: u }));
          })
          .catch(() => {});
      } else {
        void projRead(root, rel)
          .then((t) => {
            if (!dead) setTexts((m) => ({ ...m, [rel]: t }));
          })
          .catch(() => {});
      }
    }
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, key]);

  const insert = (artifactRel: string, isVideo: boolean) => {
    const mdImage = relFromMd(mdRel, artifactRel);
    window.dispatchEvent(
      new CustomEvent("rf-cas-insert-artifact", { detail: { rel: mdRel, lang, code, mdImage, isVideo } }),
    );
  };

  const stlParts = artifacts.flatMap((rel) =>
    STL_RE.test(rel) && urls[rel] ? [{ name: rel.split("/").pop() ?? rel, url: urls[rel] }] : [],
  );

  return (
    <div className="cas-media">
      {stlParts.length > 0 ? (
        <figure className="cas-media-fig cas-stl-fig">
          <StlViewer parts={stlParts} />
          <figcaption className="cas-media-cap">
            <span className="cas-media-name">
              {stlParts.length > 1 ? `${stlParts.length} 个 STL 部件` : stlParts[0].name}
            </span>
          </figcaption>
        </figure>
      ) : null}
      {artifacts.map((rel) => {
        const name = rel.split("/").pop() ?? rel;
        if (STL_RE.test(rel)) return null;
        if (!MEDIA_RE.test(rel)) {
          const txt = texts[rel];
          return (
            <details key={rel} className="cas-artifact-code">
              <summary>{name}</summary>
              <pre>{txt ?? "加载中…"}</pre>
            </details>
          );
        }
        const url = urls[rel];
        if (!url) return null;
        const isVideo = VIDEO_RE.test(rel);
        return (
          <figure key={rel} className="cas-media-fig">
            {isVideo ? (
              <video className="cas-media-item" src={url} controls playsInline />
            ) : (
              <img className="cas-media-item" src={url} alt={name} />
            )}
            <figcaption className="cas-media-cap">
              <span className="cas-media-name">{name}</span>
              <button
                type="button"
                className="cas-media-insert"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insert(rel, isVideo)}
                title="把该产物的引用插入正文"
              >
                插入
              </button>
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

/** 底部：文本输出（有结果时）+ 媒体/代码产物 + 临时 AI 对话 footer（常驻）。 */
export function CasOutput({ blockKey, root, rel, lang, code }: Props) {
  const state = useCasState(blockKey);
  const artifacts = state.artifacts ?? EMPTY_ARTIFACTS;
  const matrixTex = state.text && state.status !== "error" ? matrixToTex(state.text) : null;
  return (
    <div className="cas-ui" contentEditable={false}>
      {state.plot ? <CasPlotView plot={state.plot} /> : null}
      {state.text ? (
        matrixTex ? (
          <div
            className="cas-result cas-matrix"
            data-status={state.status}
            // eslint-disable-next-line react/no-danger
            dangerouslySetInnerHTML={{ __html: katex.renderToString(matrixTex, { displayMode: true, throwOnError: false }) }}
          />
        ) : (
          <pre className="cas-result" data-status={state.status}>
            {state.text}
          </pre>
        )
      ) : null}
      {artifacts.length > 0 ? <CasMedia root={root} artifacts={artifacts} mdRel={rel} lang={lang} code={code} /> : null}
      {state.runId ? (
        <div className="cas-run-meta">
          <button
            type="button"
            className="cas-run-link"
            title="查看本次运行记录（输入、输出摘要、产物）"
            onClick={() => window.dispatchEvent(new CustomEvent("rf-open-run", { detail: { runId: state.runId } }))}
          >
            运行 {state.runId}
          </button>
        </div>
      ) : null}
      <CasBlockChat blockKey={blockKey} root={root} rel={rel} lang={lang} code={code} />
    </div>
  );
}

/** 把 CAS 文本输出里的矩阵字面量转成 KaTeX pmatrix TeX；非矩阵/解析失败返回 null（回退纯文本）。 */
function matrixToTex(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  let cells: string[][] | null = null;
  if (t.startsWith("{{") && t.endsWith("}}")) cells = parseBracedMatrix(t);
  else if (/^Matrix\(\[/.test(t)) cells = parseSympyMatrix(t);
  if (!cells || cells.length === 0 || !cells[0] || cells[0].length === 0) return null;
  const body = cells.map((row) => row.join(" & ")).join(" \\\\ ");
  return `\\begin{pmatrix} ${body} \\end{pmatrix}`;
}

/** 解析 Wolfram 矩阵 `{{a, b}, {c, d}}` → 行列 cell 数组。 */
function parseBracedMatrix(t: string): string[][] | null {
  const inner = t.slice(1, -1); // "{a, b}, {c, d}"
  const rows: string[] = [];
  let i = 0;
  const n = inner.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(inner[i])) i++;
    if (i >= n) break;
    if (inner[i] !== "{") return null;
    let depth = 0;
    const start = i;
    for (; i < n; i++) {
      if (inner[i] === "{") depth++;
      else if (inner[i] === "}") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    if (depth !== 0) return null;
    rows.push(inner.slice(start + 1, i - 1));
  }
  if (!rows.length) return null;
  const cells = rows.map((r) => r.split(",").map((c) => c.trim()));
  const cols = cells[0].length;
  if (!cols || !cells.every((r) => r.length === cols)) return null;
  return cells;
}

/** 解析 SymPy 矩阵 `Matrix([[a, b], [c, d]])` → 行列 cell 数组。 */
function parseSympyMatrix(t: string): string[][] | null {
  const m = t.match(/^Matrix\(\[([\s\S]*)\]\)$/);
  if (!m) return null;
  const inner = m[1];
  const rows: string[] = [];
  let i = 0;
  const n = inner.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(inner[i])) i++;
    if (i >= n) break;
    if (inner[i] !== "[") return null;
    let depth = 0;
    const start = i;
    for (; i < n; i++) {
      if (inner[i] === "[") depth++;
      else if (inner[i] === "]") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    if (depth !== 0) return null;
    rows.push(inner.slice(start + 1, i - 1));
  }
  if (!rows.length) return null;
  const cells = rows.map((r) => r.split(",").map((c) => c.trim()));
  const cols = cells[0].length;
  if (!cols || !cells.every((r) => r.length === cols)) return null;
  return cells;
}
