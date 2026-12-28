// v0.10.28：front matter 卡上的文献引用编号显示。
// 引用编号与 @补全插入的 slug 同源：literature/<slug>/ 目录名（重名续号后 slug 也与目录一致）。
// v0.12.42：目录列表里的 BundleNode.rel 是 `literature/<slug>`（无尾斜杠），同样要返回 @slug。
// v0.13.31：目录名 <slug>.md/ 时 slug 取去 .md 的 base。
import { bundleBase } from "./bundleNames";

/** literature/<slug> 目录或 literature/<slug>/ 下的文件 → @slug；其余返回 null */
export function citeKeyOfRel(rel: string): string | null {
  const m = rel.match(/(?:^|\/)literature\/([^/]+)(?:\/|$)/);
  return m ? `@${bundleBase(m[1])}` : null;
}
