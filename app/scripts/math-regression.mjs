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
export { extractReferences } from ${JSON.stringify(path.join(appRoot, "src/lib/paper.ts"))};
export { normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
export { citeKeyOfRel } from ${JSON.stringify(path.join(appRoot, "src/lib/citeKey.ts"))};
export { renderRawHtmlMathText } from ${JSON.stringify(path.join(appRoot, "src/lib/markdownRender.ts"))};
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
  const { renderPaper, extractReferences, normalizeViaMdast, citeKeyOfRel, renderRawHtmlMathText } = await import(bundle);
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
  // v0.12.41：参考文献区后面的独立章节（融合稿「## 读书笔记」）不能被收成参考文献条目。
  const refTailSource = "# Paper\n\n## References\n\n[1] First.\n\n[2] Second.\n\n## 读书笔记\n\n<!-- rf-notes:auto:begin -->\n<!-- rf-note {\"coord\":\"page:1\",\"note\":\"notes/n.md\"} -->\n> my note\n<!-- rf-notes:auto:end -->\n";
  const refTail = extractReferences(refTailSource);
  const refTailHtml = renderPaper(refTailSource).pages.map((p) => p.html).join("\n");
  const refTailOk =
    refTail.entries.length === 2 &&
    refTail.entries.every((e) => !/读书笔记|rf-note/.test(e.text)) &&
    (refTail.tail ?? "").includes("## 读书笔记") &&
    (refTailHtml.match(/class="paper-ref"/g) ?? []).length === 2 &&
    refTailHtml.indexOf("读书笔记") > refTailHtml.lastIndexOf("</section>");
  console.log(`${refTailOk ? "PASS" : "FAIL"}  referenceTail: 参考文献后的读书笔记不是引用条目`);
  // v0.12.42：文献目录列表的 BundleNode.rel 是 literature/<slug>（无尾斜杠），
  // 关联笔记统计的 citeKeyOfRel 必须同时接受目录路径与目录内文件路径。
  const relatedKeyOk =
    citeKeyOfRel("literature/lsv2024") === "@lsv2024" &&
    citeKeyOfRel("literature/lsv2024/lsv2024-fusion.md") === "@lsv2024" &&
    citeKeyOfRel("literature") === null &&
    citeKeyOfRel("notes/26-12-22-demo/26-12-22-demo.md") === null;
  console.log(`${relatedKeyOk ? "PASS" : "FAIL"}  relatedNotesKey: literature/<slug> 目录也解析为 @slug`);
  // Raw HTML（MinerU 表格/表注）里的 $...$ 与漏写 $ 的 TeX 命令：
  // marked-katex 不进原始 HTML，由 renderRawHtmlMathText 兜底后应得到 KaTeX（而非字面量）。
  const rawHtmlTableMath = renderRawHtmlMathText("tensor on  $ \\mathbb{R}^{n+1} $ and $\\wedge$");
  const bareRawHtmlMath = renderRawHtmlMathText("decomposable bivector p = e \\wedge e'");
  const rawHtmlMathOk =
    rawHtmlTableMath.includes('class="katex"') &&
    !rawHtmlTableMath.includes("$ \\mathbb") &&
    bareRawHtmlMath.includes('class="katex"') &&
    !bareRawHtmlMath.includes("$\\wedge");
  console.log(`${rawHtmlMathOk ? "PASS" : "FAIL"}  rawHtmlMath: 原始 HTML 中的 $...$ 与漏写 $ 的 TeX 命令渲染为 KaTeX`);
  process.exitCode = failures.length || !refTailOk || !relatedKeyOk || !rawHtmlMathOk ? 1 : 0;
} finally {
  fs.rmSync(entry, { force: true });
  fs.rmSync(bundle, { force: true });
}
