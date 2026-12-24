// v0.13.2 Phase 2（3.2）对照矩阵：受管块外逐字节保留、我的判断列不覆盖、记号冲突回归。
// 用法：node scripts/topic-matrix-check.mjs
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.src ?? import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");

const entry = path.join(os.tmpdir(), `rf-tm-${process.pid}.mjs`);
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(appRoot, "src/lib/topicMatrix.ts"))};`);
const bundle = path.join(os.tmpdir(), `rf-tm-${process.pid}.bundle.mjs`);
await esbuild.build({
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  logLevel: "silent",
});
const {
  MATRIX_START,
  MATRIX_END,
  MATRIX_COLUMNS,
  parseTopicMatrix,
  createMatrixBlock,
  proposeMatrixRow,
  updateJudgment,
  notationConflicts,
  parseRowInput,
  anchorFromCell,
  renderTable,
} = await import(bundle);

let fails = 0;
const check = (name, cond, detail = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
};

const before = "# 主题\n\n手写引言。\n";
const after = "\n手写尾注（必须原样保留）。\n";
const seed =
  before + MATRIX_START + "\n" +
  "| " + MATRIX_COLUMNS.join(" | ") + " |\n" +
  "| " + MATRIX_COLUMNS.map(() => "---").join(" | ") + " |\n" +
  "| [lsv](literature/lsv2024/lsv2024-fusion.md#thm:2.5) | Poisson 括号局部化 | Q_x | thm:2.5 | §3 | 假设未验证 | 我的判断A |\n" +
  MATRIX_END + after;

const parsed = parseTopicMatrix(seed);
check("解析：受管块与两行", parsed.hasBlock && parsed.rows.length === 1 && parsed.rows[0][6] === "我的判断A");
check("解析：块外字节原样", parsed.before === before && parsed.after === after);

check("无块：hasBlock=false 且 before=原文", parseTopicMatrix(before).hasBlock === false && parseTopicMatrix(before).before === before);
const created = createMatrixBlock(before);
check("无块：追加受管模板且前缀/后缀不丢", created.startsWith(before) && created.includes(MATRIX_START) && created.endsWith(MATRIX_END + "\n"));
check("无块：已有块幂等", createMatrixBlock(seed) === seed);

const input = parseRowInput("| [lsv](literature/lsv2024/lsv2024-fusion.md#thm:2.5) | Poisson 括号局部化（修订） | Q_x | thm:2.5 | §3 | 假设未验证 |\n");
check("parseRowInput：6 列、可少于 7", !!input && input.definition.includes("修订") && !("judgment" in input));
const updated = proposeMatrixRow(seed, input);
const updatedParsed = parseTopicMatrix(updated);
check("AI 更新同一论文：保留我的判断列且六列更新", updatedParsed.rows.length === 1 && updatedParsed.rows[0][1].includes("修订") && updatedParsed.rows[0][6] === "我的判断A");
check("AI 更新：块外逐字节不变", updated.startsWith(before) && updated.endsWith(after));

const added = proposeMatrixRow(seed, { ...input, paper: "[新论文](literature/new/new-fusion.md)", definition: "D2" });
const addedParsed = parseTopicMatrix(added);
check("AI 追加新行：行数+1 且判断列为空", addedParsed.rows.length === 2 && addedParsed.rows[1][6] === "" && addedParsed.rows[0][6] === "我的判断A");
check("AI 追加：块外逐字节不变", added.startsWith(before) && added.endsWith(after));

const judged = updateJudgment(seed, 0, "这个假设我不同意");
check("改我的判断：只替换第 7 列", parseTopicMatrix(judged).rows[0][6] === "这个假设我不同意" && parseTopicMatrix(judged).rows[0][1].includes("Poisson"));
check("改我的判断：块外逐字节不变", judged.startsWith(before) && judged.endsWith(after));
check("越界 updateJudgment：原样返回", updateJudgment(seed, 9, "x") === seed);

const twoRows = seed.replace(MATRIX_END, "| [other](literature/o/o-fusion.md) | 另一套定义 | Q_x | thm:9 | §9 | 其他风险 | 判断B |\n" + MATRIX_END);
const conflicts = notationConflicts(parseTopicMatrix(twoRows).rows);
check("记号冲突：同记号不同定义给出两侧定义", conflicts.length === 1 && conflicts[0].token === "Q_x" && conflicts[0].definitionA.includes("Poisson") && conflicts[0].definitionB.includes("另一套定义"));
const sameDef = twoRows.replace("另一套定义", "Poisson 括号局部化");
check("记号冲突：同定义不误报", notationConflicts(parseTopicMatrix(sameDef).rows).length === 0);

const link = anchorFromCell("[lsv](literature/lsv2024/lsv2024-fusion.md#thm:2.5)");
check("单元格链接解析：md 链接带锚点", !!link && link.rel === "literature/lsv2024/lsv2024-fusion.md" && link.anchor === "thm:2.5");
const at = anchorFromCell("@lsv#thm:2.5", { lsv: "literature/lsv2024/lsv2024-fusion.md" });
check("@slug#anchor 解析", !!at && at.rel === "literature/lsv2024/lsv2024-fusion.md" && at.anchor === "thm:2.5");
check("外部链接不产生本地跳转", anchorFromCell("[x](https://example.com/a.md)") === null);

const pipeInput = parseRowInput("| p | a \\| b | Q | t | § | g |");
check("parseRowInput：支持 \\| 转义", !!pipeInput && pipeInput.definition === "a | b");
check("renderTable：回归表头 7 列", renderTable([]).split("\n")[0].includes("我的判断"));

fs.rmSync(entry, { force: true });
fs.rmSync(bundle, { force: true });
console.log(fails ? `\n${fails} 项失败` : "\n全部通过");
process.exit(fails ? 1 : 0);
