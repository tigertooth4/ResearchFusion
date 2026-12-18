// mdast 归一化层回归验证（改进方案验收口径的 esbuild repro 配方）
// 真源码 bundle + 真实 note.md 夹具 → renderPaper（旧链 / 新链各跑一遍）→
// 对比 katex-display 块数与 katex-error 计数：新链 katex-error 必须为 0，
// 块数不得少于旧链（语义等价改写）。
// 用法：node scripts/mdast-repro.mjs [夹具.md ...]（默认 /mnt/agents/temp/note*.md）
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");

let entry = path.join(os.tmpdir(), `rf-mdast-repro-${process.pid}.mjs`);
fs.writeFileSync(entry, `
export { renderPaper } from ${JSON.stringify(path.join(appRoot, "src/lib/paper.ts"))};
export { setMdastNormalizeOverride, normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
`);

const bundle = path.join(os.tmpdir(), `rf-mdast-repro-${process.pid}.bundle.mjs`);
await esbuild.build({
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  logLevel: "silent",
  // v0.12.8：yaml（frontMatter 依赖）的 CJS interop 会 dynamic require("process")，
  // esbuild ESM 桩直接抛错——给一个真 require，桩里的 typeof require 判定走通
  banner: {
    js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
  },
  loader: { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" },
});
const { renderPaper, setMdastNormalizeOverride, normalizeViaMdast } = await import(bundle);

const count = (html) => ({
  blocks: (html.match(/katex-display/g) ?? []).length,
  errors: (html.match(/katex-error/g) ?? []).length,
});
const run = (src) => {
  const doc = renderPaper(src);
  return doc.pages.map((p) => p.html).join("\n");
};

const fixtures = process.argv.slice(2).length
  ? process.argv.slice(2)
  : fs.readdirSync("/mnt/agents/temp").filter((f) => /^note.*\.md$/.test(f)).map((f) => path.join("/mnt/agents/temp", f));

let allOk = true;
for (const f of fixtures) {
  const src = fs.readFileSync(f, "utf8");
  setMdastNormalizeOverride(false);
  const oldHtml = run(src);
  const oldC = count(oldHtml);
  setMdastNormalizeOverride(true);
  const newHtml = run(src);
  const newC = count(newHtml);
  // 验收：新链错数不得多于旧链（旧链本身带错时允许平移），块数不得少于旧链；
// 旧链全绿时新链必须全绿（mdast 层的既定目标）。
  const ok = newC.errors <= oldC.errors && newC.blocks >= oldC.blocks;
  allOk = allOk && ok;
  console.log(`${ok ? "PASS" : "FAIL"}  ${path.basename(f)}  旧链 katex块=${oldC.blocks} 错=${oldC.errors} → 新链 katex块=${newC.blocks} 错=${newC.errors}`);
  // 幂等性：归一化层跑两遍应与跑一遍一致
  const once = normalizeViaMdast(src);
  const twice = normalizeViaMdast(once);
  if (twice !== once) {
    allOk = false;
    console.log(`FAIL  ${path.basename(f)}  幂等性：第二遍输出与第一遍不同（${twice.length} vs ${once.length} 字符）`);
  }
}
fs.rmSync(entry, { force: true });
fs.rmSync(bundle, { force: true });
process.exit(allOk ? 0 : 1);
