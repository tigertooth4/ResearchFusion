// CAS 块注水（P1 / C2/C3 共用）：遍历渲染容器里的 .cas-block，按文档顺序 reconcile 稳定键，
// 给每块输出区 createRoot 挂载 CasBlockControls。返回 Root[] 由调用方在重注水/切标签前 unmount。
// 预览面（EditorPane）与阅读面（paper.postProcessPaper）传同一 casScope(root, rel)，键与状态跨视图一致。
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { assignCasKeys, casScope } from "./casBlocks";
import { CasBlockControls } from "../components/CasBlock";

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
    const out = b.querySelector<HTMLElement>(".cas-output");
    if (!out) return;
    const r = createRoot(out);
    r.render(createElement(CasBlockControls, { blockKey: key, root, rel, lang: inputs[i].lang, code: inputs[i].code }));
    roots.push(r);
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