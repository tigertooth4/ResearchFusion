// CAS 块注水（TinyTalk 卡片式）：遍历渲染容器里的 .cas-block，按文档顺序 reconcile 稳定键，
// 每块挂两个 root——头部 [data-cas-actions]（运行/停止）与底部 .cas-output（结果 + 临时 AI 对话）。
// 返回 Root[] 由调用方在重注水/切标签前 unmount。预览面与阅读面传同一 casScope(root, rel)，键与状态跨视图一致。
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { assignCasKeys, casArtifactDir, casScope, restoreCasState } from "./casBlocks";
import { CasRunButton, CasOutput } from "../components/CasBlock";

/** 注水容器内全部 CAS 块；无块时返回空数组（不触碰键池）。内核路径由组件运行时读设置，不在此传入。 */
export function hydrateCasBlocks(container: HTMLElement, root: string, rel: string): Root[] {
  const blocks = Array.from(container.querySelectorAll<HTMLElement>(".cas-block"));
  if (blocks.length === 0) return [];
  const inputs = blocks.map((b) => ({
    lang: b.getAttribute("data-cas-lang") ?? "",
    code: b.querySelector(".cas-code code")?.textContent ?? "",
  }));
  const keys = assignCasKeys(inputs, casScope(root, rel));
  const roots: Root[] = [];
  blocks.forEach((b, i) => {
    const key = keys[i];
    b.setAttribute("data-cas-key", key);
    const props = { blockKey: key, root, rel, lang: inputs[i].lang, code: inputs[i].code };
    const actions = b.querySelector<HTMLElement>("[data-cas-actions]");
    if (actions) {
      const r = createRoot(actions);
      r.render(createElement(CasRunButton, props));
      roots.push(r);
    }
    const out = b.querySelector<HTMLElement>(".cas-output");
    if (out) {
      const r = createRoot(out);
      r.render(createElement(CasOutput, props));
      roots.push(r);
    }
    // 跨重启/切文件回来：内存空闲时从 bundle 内 cas/<id>/output.txt 恢复上次结果。
    void restoreCasState(root, key, casArtifactDir(rel, inputs[i].lang, inputs[i].code));
  });
  return roots;
}

/** 卸载一批注水 root（容器可能已被 dangerouslySetInnerHTML 移除，unmount 仍安全）。 */
export function unmountCasRoots(roots: Root[]): void {
  for (const r of roots) {
    try {
      r.unmount();
    } catch {
      /* 容器已脱离文档等边界情况忽略 */
    }
  }
  roots.length = 0;
}