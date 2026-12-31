// CAS 渲染管线回归基线（P1 / F1）：不依赖沙箱临时文件或用户私有文献。
// 真源码 bundle → 核对 CAS 围栏识别、公式/围栏共存、缩略图静态降级、iOS 静态高亮卡、
// 稳定键 reconcile 与边界（未闭合 fence / 空块 / 非 CAS 语言）。
// 用法：node scripts/cas-regression.mjs；确需接受新行为时显式加 --update-baseline。
// DOM 相关项（fold-code 跳过、注水运行/停止、回写无损）由浏览器逐阶段测试覆盖，不在本 headless 脚本内。
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const iosReaderSrc = path.resolve(appRoot, "../ios/ReaderSrc");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const fixture = path.join(here, "fixtures", "cas-regression.md");
const baselinePath = path.join(here, "fixtures", "cas-regression.baseline.json");
const update = process.argv.includes("--update-baseline");

const loaders = { ".css": "empty", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".png": "empty" };
const banner = { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' };

// 桌面 bundle：markdownRender 走真实 bridge.ts（isMobileReader=false），CAS 交互岛生效。
const desktopEntry = path.join(os.tmpdir(), `rf-cas-desktop-${process.pid}.mjs`);
const desktopBundle = path.join(os.tmpdir(), `rf-cas-desktop-${process.pid}.bundle.mjs`);
fs.writeFileSync(desktopEntry, `
export { renderMdHtml, renderMdThumb, isCasLang } from ${JSON.stringify(path.join(appRoot, "src/lib/markdownRender.ts"))};
export { renderPaper } from ${JSON.stringify(path.join(appRoot, "src/lib/paper.ts"))};
export { normalizeViaMdast } from ${JSON.stringify(path.join(appRoot, "src/lib/mdastNormalize.ts"))};
export { assignCasKeys, casScope, disposeCasScope } from ${JSON.stringify(path.join(appRoot, "src/lib/casBlocks.ts"))};
export { prepareCasExecution, clearCasExecContext } from ${JSON.stringify(path.join(appRoot, "src/lib/casRuntime.ts"))};
`);

// iOS bundle：复刻 ios/ReaderSrc/build.mjs 的别名——markdownRender 的 ./bridge 换成 mobileBridge.ts
// （isMobileReader=true），CAS 围栏应退回 marked 默认代码块（零成本兼容，不注水）。
const iosEntry = path.join(os.tmpdir(), `rf-cas-ios-${process.pid}.mjs`);
const iosBundle = path.join(os.tmpdir(), `rf-cas-ios-${process.pid}.bundle.mjs`);
fs.writeFileSync(iosEntry, `
export { renderMdHtml, renderMdThumb } from ${JSON.stringify(path.join(appRoot, "src/lib/markdownRender.ts"))};
`);
const mobileBridgePlugin = {
  name: "mobile-image-bridge",
  setup(build) {
    build.onResolve({ filter: /^\.\/bridge$/ }, (args) => {
      if (args.importer.endsWith("markdownRender.ts")) {
        return { path: path.join(iosReaderSrc, "mobileBridge.ts") };
      }
      return undefined;
    });
  },
};

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const count = (s, re) => (s.match(re) ?? []).length;

try {
  await esbuild.build({ entryPoints: [desktopEntry], outfile: desktopBundle, bundle: true, platform: "node", format: "esm", logLevel: "silent", banner, loader: loaders });
  await esbuild.build({ entryPoints: [iosEntry], outfile: iosBundle, bundle: true, platform: "node", format: "esm", logLevel: "silent", banner, loader: loaders, plugins: [mobileBridgePlugin] });
  const desk = await import(desktopBundle);
  const ios = await import(iosBundle);
  const source = fs.readFileSync(fixture, "utf8");

  const html = desk.renderMdHtml(source);
  const normalized = desk.normalizeViaMdast(source);
  const twice = desk.normalizeViaMdast(normalized);
  const paperHtml = desk.renderPaper(source).pages.map((p) => p.html).join("\n");
  const thumb = desk.renderMdThumb(source);
  const iosHtml = ios.renderMdHtml(source);

  const actual = {
    schemaVersion: 1,
    sourceSha256: sha256(source),
    normalizedSha256: sha256(normalized),
    idempotent: twice === normalized,
    casBlocks: count(html, /class="cas-block"/g),
    casOutputDivs: count(html, /data-cas-output/g),
    casLangs: [...new Set([...html.matchAll(/data-cas-lang="([^"]+)"/g)].map((m) => m[1]))].sort(),
    wolframFencesPreserved: count(normalized, /```wolfram/g),
    theoremFence: normalized.includes("::: {.theorem}"),
    displayMath: count(html, /katex-display/g),
    katexErrors: count(html, /katex-error/g),
    paperCasBlocks: count(paperHtml, /class="cas-block"/g),
    paperKatexErrors: count(paperHtml, /katex-error/g),
  };

  if (update) {
    fs.writeFileSync(baselinePath, `${JSON.stringify(actual, null, 2)}\n`);
    console.log(`已更新固定基线：${path.basename(baselinePath)}（CAS 块 ${actual.casBlocks}，KaTeX 错误 ${actual.katexErrors}）`);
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

  const checks = [];
  const check = (name, ok) => { checks.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };

  // 非 CAS 语言交回 marked 默认代码块（带 language- 类），不产生交互岛。
  const jsHtml = desk.renderMdHtml('```javascript\nconsole.log("hi")\n```');
  check("nonCasFallback: javascript 围栏走默认代码块", !jsHtml.includes("cas-block") && jsHtml.includes("language-javascript"));
  check("isCasLang: 全部内核语言识别 / 非 CAS 拒绝",
    ["wolfram", "mathematica", "wl", "wolframscript", "mma", "python", "python3", "py", "sympy", "octave", "matlab", "fricas", "sagemath", "sage",
      "openscad", "scad", "lean", "magma", "singular", "gap", "manimgl", "manim-gl", "manimce", "manim", "manim-ce"].every((l) => desk.isCasLang(l)) && !desk.isCasLang("javascript") && !desk.isCasLang(""));

  // 缩略图静态降级：CAS 围栏退回默认代码块，无交互岛、无 KaTeX（公式降级为文本）。
  check("thumbDegrade: 缩略图无 CAS 交互岛", !thumb.includes("cas-block") && thumb.includes("<pre><code"));
  check("thumbDegrade: 缩略图不触发 KaTeX", !thumb.includes("katex-error") && !thumb.includes("katex-display"));
  // 降级开关作用域安全：thumb 渲染后普通 renderMdHtml 仍产出交互岛（开关已复位）。
  check("thumbScope: 降级后常规渲染恢复 CAS 岛", desk.renderMdHtml("```wolfram\n1+1\n```").includes("cas-block"));

  // iOS 阅读器：无执行/对话交互，但保留静态高亮 CAS 卡（多内核语言着色）。
  check(
    "iosGate: iOS 渲染为静态高亮 CAS 卡（无交互岛）",
    iosHtml.includes("cas-block cas-static") &&
      !iosHtml.includes("data-cas-actions") &&
      !iosHtml.includes("data-cas-output") &&
      iosHtml.includes('data-cas-lang="wolfram"') &&
      iosHtml.includes('class="tok-number"') &&
      iosHtml.includes('class="cas-lang" data-kernel="wolfram">WOLFRAM</span>'),
  );
  check("iosGate: iOS 缩略图同样无 CAS 岛", !ios.renderMdThumb(source).includes("cas-block"));

  // 稳定键 reconcile：同内容同 scope 复用键；改一块代码只换该块键，邻块键不动。
  const scope = desk.casScope("/tmp/demo", "note.md");
  const inputs = [{ lang: "wolfram", code: "2+2" }, { lang: "wolfram", code: "3*5" }];
  const k1 = desk.assignCasKeys(inputs, scope);
  const k2 = desk.assignCasKeys(inputs, scope);
  const k3 = desk.assignCasKeys([{ lang: "wolfram", code: "2+2" }, { lang: "wolfram", code: "9*9" }], scope);
  const k4 = desk.assignCasKeys([{ lang: "wolfram", code: "2+2" }, { lang: "wolfram", code: "9*9" }, { lang: "wolfram", code: "7+7" }], scope);
  check("reconcile: 同内容键稳定复用", JSON.stringify(k1) === JSON.stringify(k2));
  check("reconcile: 原位改代码键不变（输出状态保活）", k3[0] === k1[0] && k3[1] === k1[1]);
  check("reconcile: 追加新块得新键、旧块键不动", k4[0] === k3[0] && k4[1] === k3[1] && !k1.includes(k4[2]));
  desk.disposeCasScope(scope);

  // 边界：空 CAS 块仍成岛（代码为空）；未闭合 fence 不崩溃且保留代码文本。
  const emptyHtml = desk.renderMdHtml("```wolfram\n```");
  check("boundary: 空 CAS 块成岛且代码为空", emptyHtml.includes("cas-block") && /<pre class="cas-code"><code><\/code><\/pre>/.test(emptyHtml));
  const unclosed = desk.renderMdHtml("```wolfram\n2+2");
  check("boundary: 未闭合 fence 不崩溃且保留代码", typeof unclosed === "string" && unclosed.replace(/<[^>]+>/g, "").includes("2+2"));

  // 相邻代码围栏：闭合行必须被识别为围栏终点，不能吞掉下一个块的开头。
  // 回归：第二个 ```wolfram 的 Simplify[...] 漏到卡外、卡内为空、后面还多出空代码块。
  const twoWolfram = "```wolfram\n1+1\n```\n\n```wolfram\nSimplify[x^2 + 2 x y + y^2]\n```";
  const twoWolframHtml = desk.renderPaper(twoWolfram).pages.map((p) => p.html).join("\n");
  check("boundary: 相邻 CAS 围栏各自成块", count(twoWolframHtml, /class="cas-block"/g) === 2);
  check(
    "boundary: 第二个 CAS 块的代码保留在卡片内",
    /<pre class="cas-code"><code>(?:(?!<\/code>).)*Simplify(?:(?!<\/code>).)*<\/code><\/pre>/s.test(twoWolframHtml),
  );
  check(
    "boundary: 围栏内容不泄漏为正文或空代码块",
    !/<p(?:\s[^>]*)?>[\s\S]*Simplify/.test(twoWolframHtml) && !/<pre><code><\/code><\/pre>/.test(twoWolframHtml),
  );
  const twoPlain = "```javascript\nconst a = 1;\n```\n\n```javascript\nconst b = 2;\n```";
  const twoPlainHtml = desk.renderPaper(twoPlain).pages.map((p) => p.html).join("\n");
  check(
    "boundary: 相邻普通代码围栏也不互相吞并",
    count(twoPlainHtml, /language-javascript/g) === 2 && !/<p(?:\s[^>]*)?>/.test(twoPlainHtml) && !/<pre><code><\/code><\/pre>/.test(twoPlainHtml),
  );

  // TinyTalk 卡片结构：每块一个头部（语言标签 + 运行按钮挂载点），代码语法高亮，输出区常驻。
  check("card: 头部数量与 CAS 块一致", count(html, /class="cas-head"/g) === actual.casBlocks);
  check("card: 运行按钮挂载点与 CAS 块一致", count(html, /data-cas-actions/g) === actual.casBlocks);
  check("card: 语言标签大写呈现", html.includes('class="cas-lang" data-kernel="wolfram">WOLFRAM</span>'));
  check("card: 语言标签按内核着色（python→python）", html.includes('data-kernel="python">PYTHON</span>'));
  check("card: 非空代码语法高亮（数字 tok-number）", desk.renderMdHtml("```wolfram\n2 + 2\n```").includes('class="tok-number"'));
  check("card: 高亮不破坏代码原文（textContent 还原）", /<code>.*2.*\+.*2.*<\/code>/s.test(desk.renderMdHtml("```wolfram\n2 + 2\n```")));
  check("card: 空块不高亮（无 tok- span）", !emptyHtml.includes("tok-"));

  // 跨内核共享函数：已定义函数按目标内核原生语法注入，t_local 隔离并粘性保持，t_shared 恢复共享。
  const sharedScope = desk.casScope("/tmp/demo", "shared-regression.md");
  const pShared = desk.prepareCasExecution(sharedScope, "sagemath", "f(3)");
  desk.prepareCasExecution(sharedScope, "wolfram", "f[x_] := x^2 + 1");
  const pSage = desk.prepareCasExecution(sharedScope, "sagemath", "f(3)");
  const pOctave = desk.prepareCasExecution(sharedScope, "octave", "f(3)");
  check("shared: SageMath 注入 Wolfram 定义的共享函数", pSage.injected.includes("f") && /f\(x\)\s*=\s*x\^2\s*\+\s*1/.test(pSage.code));
  check("shared: Octave 注入同一函数的原生语法", pOctave.injected.includes("f") && /f\s*=\s*@\(x\)/.test(pOctave.code));
  check("shared: 定义块自身不注入自己", pShared.injected.length === 0);
  desk.clearCasExecContext(sharedScope);

  const localScope = desk.casScope("/tmp/demo", "local-regression.md");
  desk.prepareCasExecution(localScope, "wolfram", "(* t_local *) g[x_] := x + 2");
  const pLocalSage = desk.prepareCasExecution(localScope, "sagemath", "g(1)");
  const pLocalWolf = desk.prepareCasExecution(localScope, "wolfram", "g[5]");
  check("t_local: 不注入其他内核", !pLocalSage.injected.includes("g"));
  check("t_local: 回注同内核", pLocalWolf.injected.includes("g"));
  desk.prepareCasExecution(localScope, "wolfram", "g[x_] := x + 3");
  const pSticky = desk.prepareCasExecution(localScope, "sagemath", "g(1)");
  check("t_local: 后续同内核重定义仍保持 local", !pSticky.injected.includes("g"));
  desk.prepareCasExecution(localScope, "wolfram", "(* t_shared *) g[x_] := x + 4");
  const pSharedAgain = desk.prepareCasExecution(localScope, "sagemath", "g(1)");
  check("t_shared: 解除 local 后恢复跨内核共享", pSharedAgain.injected.includes("g"));
  desk.clearCasExecContext(localScope);

  // render:mathjs 前端图形通道：2D/3D 图形在发内核前截获；坏范围返回错误而不发内核。
  const renderScope = desk.casScope("/tmp/demo", "render-regression.md");
  const pPlot2 = desk.prepareCasExecution(renderScope, "wolfram", "(* render:mathjs *)\nPlot[Sin[x], {x,0,Pi}]");
  const pPlot3 = desk.prepareCasExecution(renderScope, "wolfram", "(* render:mathjs *)\nPlot3D[x^2 + y^2, {x,-1,1}, {y,-1,1}]");
  const pPlotSage = desk.prepareCasExecution(renderScope, "sagemath", "plot(x^2,(x,-1,1))");
  const pPlotBad = desk.prepareCasExecution(renderScope, "wolfram", "(* render:mathjs *)\nPlot[x^2,{x,0,0}]");
  check("render:mathjs: Wolfram Plot 解析为前端 2D 图", pPlot2.plot?.kind === "plot2d");
  check("render:mathjs: Wolfram Plot3D 解析为前端 3D 图", pPlot3.plot?.kind === "plot3d");
  check("render: SageMath plot 解析为前端 2D 图", pPlotSage.plot?.kind === "plot2d");
  check("render: 非法绘图范围返回错误而非静默发内核", Boolean(pPlotBad.error));
  desk.clearCasExecContext(renderScope);

  process.exitCode = failures.length || checks.some((ok) => !ok) ? 1 : 0;
} finally {
  for (const f of [desktopEntry, desktopBundle, iosEntry, iosBundle]) fs.rmSync(f, { force: true });
}
