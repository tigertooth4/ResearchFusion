// Notion P0 design-token guard. Run: node scripts/notion-p0-check.mjs
// Keeps the app chrome on the shared token layer without touching the paper /
// editor themes (those still own their reading surfaces and local CSS vars).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");
const css = read("src/index.css");
const settings = read("src/lib/settings.ts");
const main = read("src/main.tsx");
const pkg = JSON.parse(read("package.json"));

let fails = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
};
const rule = (selector) => {
  const mark = `\n${selector} {`;
  const at = css.indexOf(mark);
  if (at < 0) return "";
  const end = css.indexOf("\n}", at);
  return end < 0 ? "" : css.slice(at, end + 2);
};
const allHex = (name) => [...css.matchAll(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`, "g"))].map((m) => m[1].toLowerCase());
const hex = (name, last = false) => {
  const values = allHex(name);
  return last ? values.at(-1) : values[0];
};
const lum = (h) => {
  const channels = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};
const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

check("radius scale is 4 / 6 / 8 / 12 / 16 / 20 / 24 / full", ["4px", "6px", "8px", "12px", "16px", "20px", "24px", "9999px"].every((v, i) => rule(":root").includes(`--rf-radius-${["xs", "sm", "md", "lg", "xl", "xxl", "xxxl", "full"][i]}: ${v};`)));
check("legacy radius aliases no longer collapse the UI to square corners", !/--radius(?:-panel|-control)?:\s*0\s*;/.test(css) && rule(":root").includes("--radius: var(--rf-radius-lg);"));
check("primary / surfaces / elevation / spacing / type tokens exist", ["--rf-color-primary", "--rf-color-canvas", "--rf-color-hairline", "--rf-color-ink", "--rf-shadow-0", "--rf-shadow-4", "--rf-space-md", "--rf-type-body-sm"].every((name) => css.includes(`${name}:`)));
check("body uses the Notion font stack, not the old hard-coded system list", /body \{[\s\S]*?font-family: var\(--rf-font-sans\);/.test(css) && !/font-family:\s*\n\s*-apple-system, BlinkMacSystemFont, "SF Pro Text"/.test(css));
check("Inter 400/500/600 latin subsets are bundled and imported", Boolean(pkg.dependencies?.["@fontsource/inter"]) && ["400", "500", "600"].every((w) => main.includes(`@fontsource/inter/latin-${w}.css`)));

check("primary CTA uses the global accent and a real pressed state", rule(".btn-primary").includes("var(--accent)") && rule(".btn-primary:hover:not(:disabled)").includes("var(--accent)") && !rule(".btn-primary:hover:not(:disabled)").includes("opacity"));
check("disabled controls no longer fake disabled with opacity", !rule(".btn-primary:disabled").includes("opacity") && !rule(".btn-ghost:disabled").includes("opacity") && !rule(".icon-button:disabled").includes("opacity"));
check("native fields use canvas / strong hairline / 2px accent focus ring", rule(".native-field").includes("var(--rf-color-canvas)") && rule(".native-field").includes("var(--rf-color-hairline-strong)") && rule(".native-field:focus").includes("var(--accent)") && rule(".native-field:focus").includes("box-shadow: 0 0 0 1px var(--accent)"));
check("focus ring uses the global accent", rule(":focus-visible").includes("outline: 2px solid var(--accent)"));
check("cards are border-first (no legacy soft shadow by default)", rule(".card").includes("border-radius: var(--rf-radius-lg)") && rule(".card").includes("box-shadow: var(--rf-shadow-0)"));
check("old five-accent data-scheme CSS is retired", !css.includes("data-scheme"));
check("editor theme drives the global accent variables", settings.includes("resolveThemeColors") && settings.includes("--accent-light") && settings.includes("--accent-dark") && settings.includes("mixWithWhite"));
check("helper copy matches the editor-theme accent contract", read("src/components/SettingsDialog.tsx").includes("全局强调色由本页选中的 Typora 主题调色板决定"));

check("light primary / white CTA contrast >= 4.5", contrast(hex("rf-color-primary"), hex("rf-color-on-primary")) >= 4.5, `${contrast(hex("rf-color-primary"), hex("rf-color-on-primary")).toFixed(2)}:1`);
check("dark primary / on-primary contrast >= 4.5", contrast(hex("rf-color-primary", true), hex("rf-color-on-primary", true)) >= 4.5, `${contrast(hex("rf-color-primary", true), hex("rf-color-on-primary", true)).toFixed(2)}:1`);
check("light tertiary text / surface contrast >= 4.5", contrast(hex("rf-color-ink-tertiary"), hex("rf-color-surface")) >= 4.5, `${contrast(hex("rf-color-ink-tertiary"), hex("rf-color-surface")).toFixed(2)}:1`);
check("dark tertiary text / surface contrast >= 4.5", contrast(hex("rf-color-ink-tertiary", true), hex("rf-color-surface", true)) >= 4.5, `${contrast(hex("rf-color-ink-tertiary", true), hex("rf-color-surface", true)).toFixed(2)}:1`);
check("both dark entry points (system + data-theme) exist", (css.match(/--rf-color-canvas: #191919;/g) ?? []).length === 2 && css.includes(":root[data-theme=\"dark\"]") && css.includes("@media (prefers-color-scheme: dark)"));

const chromeFiles = ["src/App.tsx", "src/components/Sidebar.tsx", "src/components/ChatPanel.tsx", "src/components/ReaderToolbar.tsx", "src/components/SettingsDialog.tsx"];
const rawHex = chromeFiles.flatMap((file) => [...read(file).matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => `${file}: ${m[0]}`));
check("P0 chrome components contain no raw hex colors", rawHex.length === 0, rawHex.slice(0, 4).join("; "));

if (fails) {
  console.error(`\n${fails} Notion P0 check(s) failed.`);
  process.exit(1);
}
console.log("\nNotion P0 token checks passed.");
