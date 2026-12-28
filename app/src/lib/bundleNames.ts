// Bundle 内层文件命名统一规范（v0.13.29）：
//   bundle 目录名可为 <name> 或 <name>.md（新建用后者）；base = 目录名去掉尾部 .md。
//   显示/融合主稿 = <base>.md（默认打开）；OCR/转换原稿 = <base>-orig.md（不参与默认显示）。
//   旧命名兼容：<base>-fusion.md（旧显示稿）、paper.md；旧转换稿曾占用 <base>.md（迁移时先腾位）。
const lower = (s: string) => s.toLowerCase();

/** 目录名 → bundle base（去掉尾部 .md，兼容 <name>.md/ 新目录与 <name>/ 旧目录）。 */
export function bundleBase(dirName: string): string {
  return dirName.replace(/\.md$/i, "");
}

/** 显示/融合主稿文件名（与 base 同名）。 */
export function displayMdName(dirName: string): string {
  return `${bundleBase(dirName)}.md`;
}

/** OCR/转换原稿文件名。 */
export function origMdName(dirName: string): string {
  return `${bundleBase(dirName)}-orig.md`;
}

/** 旧显示稿（融合稿）文件名，仅迁移/兼容用。 */
export function legacyFusionName(dirName: string): string {
  return `${bundleBase(dirName)}-fusion.md`;
}

export function isOrigMd(fileName: string): boolean {
  return lower(fileName).endsWith("-orig.md");
}

/** 文件名是否为该目录的显示主稿（新命名）。 */
export function isDisplayMd(fileName: string, dirName: string): boolean {
  return lower(fileName) === lower(displayMdName(dirName));
}

/** 文件名是否为旧显示稿（融合稿/paper.md），兼容未迁移数据。 */
export function isLegacyDisplayMd(fileName: string, dirName: string): boolean {
  const n = lower(fileName);
  return n === lower(legacyFusionName(dirName)) || n === "paper.md";
}

/** 默认显示主稿选取：旧融合稿/paper 优先（旧布局下 <base>.md 仍是转换稿，不能抢）→
 *  再新同名 <base>.md → 再 note.md/main.md → 兜底；排除原稿 -orig / 派生物。 */
export function pickDisplayMd<T extends { name: string }>(files: T[], dirName: string): T | null {
  const mds = files.filter(
    (f) => lower(f.name).endsWith(".md") && !f.name.startsWith(".") && !isOrigMd(f.name) && !lower(f.name).endsWith(".raw.md") && lower(f.name) !== "annotations.md",
  );
  return (
    mds.find((f) => isLegacyDisplayMd(f.name, dirName)) ??
    mds.find((f) => isDisplayMd(f.name, dirName)) ??
    mds.find((f) => lower(f.name) === "note.md" || lower(f.name) === "main.md") ??
    mds[0] ??
    null
  );
}

/** rel 是否为 literature 的显示/融合主稿（新同名 .md，兼容旧 -fusion.md / paper.md）。 */
export function isLiteratureDisplayRel(rel: string): boolean {
  const m = rel.match(/^literature\/([^/]+)\/([^/]+)\.md$/i);
  if (!m) return false;
  const base = lower(bundleBase(m[1]));
  const f = lower(m[2]);
  return f === base || f === `${base}-fusion` || f === "paper";
}