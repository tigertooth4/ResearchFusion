// Bundle 内层命名与默认显示选取回归（v0.13.29）：真源码 bundle 后核对
// bundleBase / displayMdName / origMdName / pickDisplayMd / isLiteratureDisplayRel 与 bundleInfo/mainMdItem 选取。
// 用法：node scripts/bundle-naming-check.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const entry = path.join(os.tmpdir(), `rf-bn-${process.pid}.mjs`);
const bundle = path.join(os.tmpdir(), `rf-bn-${process.pid}.bundle.mjs`);
fs.writeFileSync(
  entry,
  `
export * from ${JSON.stringify(path.join(appRoot, "src/lib/bundleNames.ts"))};
export { bundleInfo } from ${JSON.stringify(path.join(appRoot, "src/lib/bundle.ts"))};
export { mainMdItem } from ${JSON.stringify(path.join(appRoot, "src/lib/bundleModel.ts"))};
`,
);
const loaders = { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" };
const banner = { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' };

let pass = 0;
let fail = 0;
const check = (name, ok) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
};

try {
  await esbuild.build({ entryPoints: [entry], outfile: bundle, bundle: true, platform: "node", format: "esm", logLevel: "silent", banner, loader: loaders });
  const m = await import(bundle);

  check("bundleBase 去 .md 后缀（新目录）", m.bundleBase("foo.md") === "foo");
  check("bundleBase 旧目录不变", m.bundleBase("26-12-28-标题") === "26-12-28-标题");
  check("displayMdName", m.displayMdName("foo.md") === "foo.md" && m.displayMdName("slug") === "slug.md");
  check("origMdName", m.origMdName("foo.md") === "foo-orig.md" && m.origMdName("slug") === "slug-orig.md");

  const F = (name) => ({ kind: "file", name, rel: `literature/s/${name}` });
  check("pickDisplayMd 新布局仅同名+orig 选同名", m.pickDisplayMd([F("s-orig.md"), F("s.md")], "s")?.name === "s.md");
  check("pickDisplayMd 旧布局 fusion 优先于转换稿同名", m.pickDisplayMd([F("slug.md"), F("slug-fusion.md")], "slug")?.name === "slug-fusion.md");
  check("pickDisplayMd 排除 -orig", m.pickDisplayMd([F("s-orig.md"), F("s-fusion.md")], "s")?.name === "s-fusion.md");
  check("pickDisplayMd 仅 orig 时返回 null", m.pickDisplayMd([F("s-orig.md")], "s") === null);
  check("pickDisplayMd paper.md 兜底", m.pickDisplayMd([F("paper.md")], "slug")?.name === "paper.md");
  check("pickDisplayMd 新目录 foo.md/ 选 foo.md", m.pickDisplayMd([F("foo.md"), F("foo-orig.md")], "foo.md")?.name === "foo.md");

  check("isLiteratureDisplayRel 新同名", m.isLiteratureDisplayRel("literature/s/s.md"));
  check("isLiteratureDisplayRel 旧 fusion", m.isLiteratureDisplayRel("literature/s/s-fusion.md"));
  check("isLiteratureDisplayRel 旧 paper", m.isLiteratureDisplayRel("literature/s/paper.md"));
  check("isLiteratureDisplayRel 排除 orig", !m.isLiteratureDisplayRel("literature/s/s-orig.md"));
  check("isLiteratureDisplayRel 非 literature", !m.isLiteratureDisplayRel("notes/x/x.md"));

  const dir = (slug, names) => ({
    kind: "dir",
    name: slug,
    rel: `literature/${slug}`,
    children: names.map((n) => ({ kind: "file", name: n, rel: `literature/${slug}/${n}` })),
  });
  check("bundleInfo 新布局选 s.md", m.bundleInfo(dir("s", ["s.pdf", "s-orig.md", "s.md"])).md === "literature/s/s.md");
  check("bundleInfo 旧布局选 s-fusion.md", m.bundleInfo(dir("s", ["s.pdf", "s.md", "s-fusion.md"])).md === "literature/s/s-fusion.md");
  check("mainMdItem 新目录 foo.md/ 选 foo.md", m.mainMdItem(dir("foo.md", ["foo.md", "foo-orig.md"])).name === "foo.md");

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
} finally {
  for (const f of [entry, bundle]) fs.rmSync(f, { force: true });
}
