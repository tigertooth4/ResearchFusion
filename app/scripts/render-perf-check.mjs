// 大文档渲染提速回归：流式分页、分块切分安全、跳过重复归一化等价性、LRU 缓存。
// 用法：node scripts/render-perf-check.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const fixture = path.join(here, "fixtures", "math-regression.md");

const entry = path.join(os.tmpdir(), `rf-perf-check-${process.pid}.mjs`);
const bundle = path.join(os.tmpdir(), `rf-perf-check-${process.pid}.bundle.mjs`);
fs.writeFileSync(entry, `
export { renderPaper, streamPaper } from ${JSON.stringify(path.join(appRoot, "src/lib/paper.ts"))};
export { renderMdHtml, splitMarkdownChunks } from ${JSON.stringify(path.join(appRoot, "src/lib/markdownRender.ts"))};
export { normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
export { LruCache } from ${JSON.stringify(path.join(appRoot, "src/lib/lru.ts"))};
`);
const loaders = { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" };

const checks = [];
const check = (name, ok) => {
  checks.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
};

try {
  await esbuild.build({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    loader: loaders,
  });
  const { renderPaper, streamPaper, renderMdHtml, splitMarkdownChunks, normalizeViaMdast, LruCache } = await import(bundle);
  const source = fs.readFileSync(fixture, "utf8");

  // 1) 跳过重复归一化与常规路径结果一致（输入已归一化时）。
  const normalized = normalizeViaMdast(source);
  const direct = renderMdHtml(normalized);
  const skipped = renderMdHtml(normalized, { skipNormalize: true });
  check("skipNormalize: 已归一化输入跳过后输出一致", direct === skipped);

  // 2) 分页流式渲染：先首屏后补全，终态与同步 renderPaper 逐页一致（同时覆盖 LRU 缓存命中路径）。
  let firstDoc = null;
  let finalDoc = null;
  const handle = streamPaper(source, (doc, complete) => {
    if (!firstDoc) firstDoc = doc;
    if (complete) finalDoc = doc;
  });
  if (!firstDoc) firstDoc = handle.doc;
  const deadline = Date.now() + 5000;
  while (!finalDoc && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const syncDoc = renderPaper(source);
  check("streamPaper: 同步返回首屏文档", !!handle.doc && handle.doc.pages.length >= 1);
  check("streamPaper: 多页首屏只同步渲染第一页", handle.doc.pages.length === 1 && handle.doc.complete === false);
  check("streamPaper: 后台补齐后 total 页数一致", !!finalDoc && finalDoc.pages.length === syncDoc.pages.length);
  check(
    "streamPaper: 终态 HTML 与同步 renderPaper 逐页一致",
    !!finalDoc && finalDoc.pages.every((p, i) => p.html === syncDoc.pages[i].html),
  );
  check("streamPaper: 终态 complete=true", !!finalDoc && finalDoc.complete === true);
  // 缓存：同一文档再次 streamPaper 同步拿到完整文档。
  let cachedComplete = null;
  const h2 = streamPaper(source, (doc, complete) => {
    if (complete) cachedComplete = doc;
  });
  check("streamPaper: LRU 命中后同步返回完整文档", !!cachedComplete && h2.doc === cachedComplete && h2.doc.complete === true);

  // 3) 分块切分：拼接可还原原文，且不拆开代码围栏 / 公式块 / 原始 HTML 表格。
  const big = [
    "# 标题",
    "",
    ...Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段。${"内容 ".repeat(40)}\n`),
    "```wolfram",
    ...Array.from({ length: 80 }, (_, i) => `f${i}[x_] := x^${i} + ${i};`),
    "```",
    "",
    "$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$",
    "{#eq:auto-1}",
    "",
    "<table>",
    ...Array.from({ length: 30 }, (_, i) => `<tr><td>${i}</td><td>v</td></tr>\n`),
    "</table>",
    "",
    ...Array.from({ length: 60 }, (_, i) => `尾 ${i + 1} 段。${"内容 ".repeat(40)}\n`),
  ].join("\n");
  const chunks = splitMarkdownChunks(big, 2000);
  check("splitChunks: 产生多个块", chunks.length > 2);
  check("splitChunks: 拼接还原原文", chunks.join("\n") === big);
  check("splitChunks: 代码围栏不被拆开", chunks.every((c) => (c.match(/^```/gm) ?? []).length !== 1));
  check("splitChunks: display 公式与标签同块", chunks.some((c) => c.includes("\\int_0^1 x^2 dx") && c.includes("{#eq:auto-1}")));
  check("splitChunks: 原始 HTML 表格不被拆开", chunks.filter((c) => c.includes("<table>")).every((c) => c.includes("</table>")));

  // 4) 分块渲染与整篇渲染的正文文本一致（不丢内容）。
  const chunkHtml = chunks.map((c) => renderMdHtml(c)).join("\n");
  const wholeHtml = renderMdHtml(big);
  const strip = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  check("splitChunks: 分块渲染保留全部可见文本", strip(chunks.map((c) => renderMdHtml(c)).join("")) === strip(wholeHtml));

  // 5) LRU 缓存：命中刷新顺序、超限淘汰最旧项。
  const lru = new LruCache(2, 100);
  lru.set("a", 1, 10);
  lru.set("b", 2, 10);
  lru.get("a");
  lru.set("c", 3, 10);
  check("lru: 淘汰最久未使用", lru.get("b") === undefined && lru.get("a") === 1 && lru.get("c") === 3);
  lru.set("big", 4, 200);
  check("lru: 超过成本上限不写入", lru.get("big") === undefined);
} finally {
  for (const f of [entry, bundle]) fs.rmSync(f, { force: true });
}

process.exitCode = checks.some((ok) => !ok) ? 1 : 0;
