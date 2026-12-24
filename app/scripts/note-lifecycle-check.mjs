// v0.13.2 Phase 2（3.4）研究提案状态机：frontmatter 真源、流转历史与「只加历史」回归。
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.src ?? import.meta.url));
const appRoot = path.resolve(here, "..");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");

const entry = path.join(os.tmpdir(), `rf-life-${process.pid}.mjs`);
fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(appRoot, "src/lib/noteLifecycle.ts"))};`);
const bundle = path.join(os.tmpdir(), `rf-life-${process.pid}.bundle.mjs`);
await esbuild.build({ entryPoints: [entry], outfile: bundle, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
const {
  transitionNote,
  parseLifecycle,
  parseLifecycleHistory,
  setLifecycleRelation,
  lifecycleSections,
  NOTE_STATUSES,
} = await import(bundle);

let fails = 0;
const check = (name, cond, detail = "") => {
  if (!cond) fails++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
};

const base = [
  "---",
  "type: hypothesis",
  "status: proposed",
  "tags: []",
  "---",
  "",
  "# Poisson 结构的局部性是否可由弱非局部括号检验",
  "",
  "## 依据",
  "",
  "已有局部化的计算路线。",
  "",
  "## 最小可行检验",
  "",
  "算出两个括号之差。",
  "",
  "## 预期结果",
  "",
  "非零项完全抵消。",
  "",
  "## 会削弱它的结果",
  "",
  "若出现不可约的 B_x 项，则假设被削弱。",
  "",
].join("\n");

const when = new Date(2026, 11, 24, 21, 30);
const a1 = transitionNote(base, "active", "用户", when);
const p1 = parseLifecycle(a1);
check("状态枚举固定为四个", NOTE_STATUSES.join(",") === "proposed,active,falsified,archived");
check("proposed → active：更新 frontmatter 的 status", p1.status === "active" && a1.includes("status: active"));
check("追加第一条状态流转历史", p1.history.length === 1 && p1.history[0].from === "proposed" && p1.history[0].to === "active" && p1.history[0].by === "用户");
check("历史带日期", p1.history[0].when === "2026-12-24 21:30");
check("正文依据/检验/预期/削弱结果仍完整", ["## 依据", "已有局部化的计算路线。", "## 最小可行检验", "## 会削弱它的结果"].every((s) => a1.includes(s)));

const a2 = transitionNote(a1, "falsified", "用户", new Date(2026, 11, 24, 21, 31));
const p2 = parseLifecycle(a2);
check("active → falsified：两条历史顺序保留", p2.history.length === 2 && p2.history[1].from === "active" && p2.history[1].to === "falsified");
check("历史块只有一份且位于正文之后", (a2.match(/rf:lifecycle-log:start/g) ?? []).length === 1 && a2.endsWith("<!-- rf:lifecycle-log:end -->\n"));
check("正文未改动（除 frontmatter/历史）", a2.includes("## 最小可行检验\n\n算出两个括号之差。"));

const same = transitionNote(a2, "falsified", "用户", when);
check("同状态不重复记账", same === a2);
const archived = transitionNote(a2, "archived", "用户", when);
check("canonical status 可直接写入", parseLifecycle(archived).status === "archived");
const rel = setLifecycleRelation(a2, "supersedes", "ideas/old-hypothesis.md");
check("supersedes 关系写入 frontmatter 且不改状态", rel.includes("supersedes: ideas/old-hypothesis.md") && parseLifecycle(rel).status === "falsified" && parseLifecycle(rel).supersedes === "ideas/old-hypothesis.md");

const nofm = transitionNote("# 临时假设\n", "active", "用户", when);
check("无 frontmatter 也能补 status", parseLifecycle(nofm).status === "active" && nofm.startsWith("---\nstatus: active\n---\n"));

const secs = lifecycleSections(base);
check("详情分节：依据/检验/结果/削弱结果", ["依据", "最小可行检验", "预期结果", "会削弱它的结果"].every((h) => secs.some((s) => s.heading === h && s.body.length > 0)));

fs.rmSync(entry, { force: true });
fs.rmSync(bundle, { force: true });
console.log(fails ? `\n${fails} 项失败` : "\n全部通过");
process.exit(fails ? 1 : 0);
