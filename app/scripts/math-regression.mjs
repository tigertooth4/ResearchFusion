// 固定数学文献回归基线（v0.12.9）：不依赖沙箱临时文件或用户私有文献。
// 真源码 bundle → mdast 归一化 + renderPaper → 对基线核对结构、KaTeX 错误、正文与幂等性。
// 用法：node scripts/math-regression.mjs；确需接受新行为时显式加 --update-baseline。
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const fixture = path.join(here, "fixtures", "math-regression.md");
const baselinePath = path.join(here, "fixtures", "math-regression.baseline.json");
const update = process.argv.includes("--update-baseline");

const entry = path.join(os.tmpdir(), `rf-math-regression-${process.pid}.mjs`);
const bundle = path.join(os.tmpdir(), `rf-math-regression-${process.pid}.bundle.mjs`);
fs.writeFileSync(entry, `
export { renderPaper } from ${JSON.stringify(path.join(appRoot, "src/lib/paper.ts"))};
export { normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
`);

try {
  await esbuild.build({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    banner: {
      js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
    },
    loader: { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" },
  });
  const { renderPaper, normalizeViaMdast } = await import(bundle);
  const source = fs.readFileSync(fixture, "utf8");
  const normalized = normalizeViaMdast(source);
  const twice = normalizeViaMdast(normalized);
  const doc = renderPaper(source);
  const html = doc.pages.map((p) => p.html).join("\n");
  const sha256 = (s) => createHash("sha256").update(s).digest("hex");
  const matches = (s, re) => s.match(re) ?? [];
  const requiredProse = [
    "This opening paragraph must survive every normalization pass",
    "The conclusion of Theorem 1.1 remains ordinary prose",
    "The sentence after the aligned environment must remain visible",
    "This paragraph follows a Pandoc display delimiter",
    "and this trailing sentence stays outside the display block",
    "The final page contains a citation",
  ];
  const actual = {
    schemaVersion: 1,
    sourceSha256: sha256(source),
    normalizedSha256: sha256(normalized),
    idempotent: twice === normalized,
    pages: doc.pages.length,
    pageAnchors: matches(source, /<!--\s*page\s+\d+\s+of\s+\d+\s*-->/g).length,
    headings: matches(html, /<h[1-6][ >]/g).length,
    displayMath: matches(html, /katex-display/g).length,
    katexErrors: matches(html, /katex-error/g).length,
    equationLabels: matches(normalized, /\{#eq:[^}]+\}/g).sort(),
    equationReferences: matches(normalized, /\[@eq:[^\]]+\]/g),
    theoremFences: matches(normalized, /^:::\s*\{\.theorem\}\s*$/gm).length,
    preservedProse: Object.fromEntries(requiredProse.map((text) => [text, html.includes(text)])),
  };

  if (update) {
    fs.writeFileSync(baselinePath, `${JSON.stringify(actual, null, 2)}\n`);
    console.log(`已更新固定基线：${path.basename(baselinePath)}（公式块 ${actual.displayMath}，KaTeX 错误 ${actual.katexErrors}）`);
    process.exit(0);
  }
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`缺少基线 ${baselinePath}；确认当前行为后用 --update-baseline 生成`);
  }
  const expected = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])];
  const failures = keys.filter((key) => JSON.stringify(expected[key]) !== JSON.stringify(actual[key]));
  for (const key of keys) {
    const ok = !failures.includes(key);
    console.log(`${ok ? "PASS" : "FAIL"}  ${key}: ${JSON.stringify(actual[key])}${ok ? "" : `（基线 ${JSON.stringify(expected[key])}）`}`);
  }
  process.exitCode = failures.length ? 1 : 0;
} finally {
  fs.rmSync(entry, { force: true });
  fs.rmSync(bundle, { force: true });
}
