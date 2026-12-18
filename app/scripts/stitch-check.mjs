// 未闭合 $$ 缝合规则回归验证（v0.12.8，GPUI/mdstitch 借鉴）
// 真源码 bundle → normalizeViaMdast + renderMdHtml → 断言 katex-display 出现/消失 与
// 「不吞稿」守卫。用法：node scripts/stitch-check.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.src ?? import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");

let entry = path.join(os.tmpdir(), `rf-stitch-${process.pid}.mjs`);
fs.writeFileSync(entry, `
export { normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
export { renderMdHtml } from ${JSON.stringify(path.join(appRoot, "src/lib/markdownRender.ts"))};
`);
const bundle = path.join(os.tmpdir(), `rf-stitch-${process.pid}.bundle.mjs`);
await esbuild.build({
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  logLevel: "silent",
  loader: { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" },
});
const { normalizeViaMdast, renderMdHtml } = await import(bundle);

const displays = (md) => (renderMdHtml(md).match(/katex-display/g) ?? []).length;
const errors = (md) => (renderMdHtml(md).match(/katex-error/g) ?? []).length;

let fails = 0;
const check = (name, cond, detail = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
};
// 守卫例的隔离口径：行首未闭合 $$ + 脏尾部的正解是「开栅栏转义成字面 $$、其余内容
// 原样保留」——断言渲染零 katex 错误且正文存活（micromark 不转义会把全文吞进公式体）。
const html = (md) => renderMdHtml(md);
const neutralized = (md) => normalizeViaMdast(md).split("\n").some((l) => /^[ \t]{0,3}\\\$\\\$/.test(l));

// 1. 块级开栅栏丢闭：公式体成 display 块
const c1 = "由定义得\n$$\n\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}";
check("块级丢闭缝合", displays(c1) === 1 && errors(c1) === 0, `display=${displays(c1)} err=${errors(c1)}`);

// 2. 段中开栅栏丢闭（公式体在开栅栏同一行直到文末）
const c2 = "故有 $$ x^2 + y^2 = z^2";
check("段中丢闭缝合", displays(c2) === 1 && errors(c2) === 0, `display=${displays(c2)} err=${errors(c2)}`);

// 3. 守卫：尾部含空行 + 正文 → 开栅栏转义、正文存活、零渲染错误
const c3 = "$$\nx^2 + 1\n\nThis prose must survive as a paragraph.";
check("守卫-空行不吞稿", errors(c3) === 0 && displays(c3) === 0 && html(c3).includes("This prose must survive"), `err=${errors(c3)} disp=${displays(c3)}`);

// 4. 守卫：尾部含标题 → 转义、标题存活
const c4 = "$$\nx^2 + 1\n## 参考文献\n[1] Foo.";
check("守卫-标题不吞稿", errors(c4) === 0 && displays(c4) === 0 && html(c4).includes("参考文献"), `err=${errors(c4)} disp=${displays(c4)}`);

// 5. 守卫：尾部含页锚注释 → 转义、页锚存活
const c5 = "$$\nx^2 + 1\n<!-- page 7 -->";
check("守卫-页锚不吞稿", errors(c5) === 0 && displays(c5) === 0 && html(c5).includes("page 7"), `err=${errors(c5)} disp=${displays(c5)}`);

// 6. 守卫：尾部不像公式 → 不缝
const c6 = "price is $$ five bucks";
check("守卫-非公式不缝", !neutralized(c6));

// 7. 公式体 + 尾行 {#eq:} 标签：缝合后标签跟在闭栅栏后（引擎原生形态），仍成 display 块
const c7 = "$$\nx^2+1\n{#eq:auto-2}";
check("标签剥离缝合", displays(c7) === 1 && errors(c7) === 0, `display=${displays(c7)} err=${errors(c7)}`);

// 7b. 段中开栅栏 + 尾行标签：前文独立成段，公式仍成 display 块
const c7b = "故有 $$ x^2 + y^2\n{#eq:auto-3}";
check("段中+标签缝合", displays(c7b) === 1 && errors(c7b) === 0, `display=${displays(c7b)} err=${errors(c7b)}`);

// 7c. 只剩标签行（连公式体都没有）→ 不开空公式块（转义为字面）
const c7c = "$$\n{#eq:auto-4}";
check("守卫-只剩标签行", neutralized(c7c) && displays(c7c) === 0);

// 8. 偶数 $$ 完全不受影响
const c8 = "$$\nx^2\n$$\n\nText $y$ here.";
check("偶数不受影响", displays(c8) === 1 && errors(c8) === 0, `display=${displays(c8)} err=${errors(c8)}`);

// 9. 围栏代码块内的 $$ 不参与计数（代码示例里奇数个也不缝）
const c9 = "```tex\n$$ unclosed in code\n$$\n```\n\nBody $x$ text.";
check("围栏内豁免", displays(c9) === 0 && errors(c9) === 0, `display=${displays(c9)} err=${errors(c9)}`);

// 10. 幂等：归一化两遍一致
const once1 = normalizeViaMdast(c1);
check("幂等-缝合例", normalizeViaMdast(once1) === once1);
const once2 = normalizeViaMdast(c2);
check("幂等-段中例", normalizeViaMdast(once2) === once2);
const once7 = normalizeViaMdast(c7);
check("幂等-标签例", normalizeViaMdast(once7) === once7);

// 11. 缝合后公式内容正确（无 katex 错误、体被保留）
check("缝合体完整", once1.includes("\\begin{aligned}") && once1.includes("\\end{aligned}"));
// 12. 段中缝合后前文仍是独立段落（没并进公式）
const h2 = renderMdHtml(c2);
check("段中前文保留", h2.includes("故有") && displays(c2) === 1);

fs.rmSync(entry, { force: true });
fs.rmSync(bundle, { force: true });
console.log(fails ? `\n${fails} 项失败` : "\n全部通过");
process.exit(fails ? 1 : 0);
