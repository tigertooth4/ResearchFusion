// Notion P1 app-shell guard. Run: node scripts/notion-p1-check.mjs
// P1 keeps the P0 tokens in charge of the everyday shells: sidebar, toolbars,
// AI popover, settings/sync dialogs and the directory gallery.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");
const css = read("src/index.css");
const pkg = JSON.parse(read("package.json"));
const settings = read("src/components/SettingsDialog.tsx");
const sync = read("src/components/SyncDialog.tsx");
const chat = read("src/components/ChatPanel.tsx");
const gallery = read("src/components/DirGallery.tsx");

let fails = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
};
const marker = css.indexOf("/* ===== ResearchFusion — Notion P1: application chrome =====");
const block = marker < 0 ? "" : css.slice(marker);
const has = (text) => block.includes(text);

check("P1 app-shell block exists at the end of index.css", marker > 0 && marker > css.indexOf("/* ===== ResearchFusion — Notion P0"));
check("blanket square-corner overrides are gone", !css.includes("body :where(button, input, select, textarea, .card, .floating-panel, [role=\"dialog\"]) { border-radius: 0; }") && !css.includes(".notion-app .native-field, .notion-app .btn-ghost, .notion-app .btn-primary { border-radius: 0; }") && !css.includes(".notion-ai-orb { border-radius: 50% !important; }"));
check("sidebar rows, active state and dock use shared roles", has(".notion-nav-row") && has(".notion-project-row.is-active") && has(".notion-project-tools.is-dock") && has("var(--rf-shadow-4)"));
check("reader/status toolbars use shared controls and hairline dividers", has(".reader-tb-btn.is-on") && has(".notion-tool-button.is-active") && has(".status-surface .btn-ghost") && has("border-top-color: var(--rf-color-hairline)"));
check("AI popover uses dialog surface, hairline, shadow and semantic quick actions", has(".notion-ai-popover") && has("var(--rf-radius-xl)") && has("var(--rf-shadow-4)") && has(".rf-quick-action-accent") && chat.includes("rf-quick-action-accent") && chat.includes("rf-quick-action"));
check("settings dialog owns its title/tabs/content/footer shell", settings.includes("rf-settings-dialog") && settings.includes("rf-settings-header") && settings.includes("rf-settings-tabs") && settings.includes("rf-settings-title") && settings.includes("rf-settings-content") && settings.includes("rf-settings-footer") && has(".rf-settings-tab.is-active"));
check("settings dialog is viewport-bounded at 760px", has("width: min(720px, calc(100vw - 48px))") && has("height: min(640px, calc(100vh - 48px))"));
check("sync dialog and gallery switch share the same shape language", sync.includes("sync-dialog-header") && sync.includes("sync-dialog-body") && sync.includes("sync-dialog-footer") && gallery.includes("dir-gallery-viewswitch-btn") && gallery.includes("is-active") && has(".sync-dialog") && has(".dir-gallery-viewswitch-btn.is-active"));
check("responsive reader toolbar keeps a compact 28px row", /@container notion-editor-pane \(max-width: 1030px\)[\s\S]*?\.reader-tb-btn \{ height: 28px/.test(block));
check("mobile quick-action transitions honor reduced motion", block.includes("@media (prefers-reduced-motion: reduce)") && block.includes(".rf-quick-action { transition: none; }"));
check("design checks run through both package test scripts", pkg.scripts?.["test:math"]?.includes("notion-p1-check.mjs") && pkg.scripts?.["test:design"]?.includes("notion-p1-check.mjs"));

const p1Files = ["src/components/Sidebar.tsx", "src/components/ReaderToolbar.tsx", "src/components/StatusBar.tsx", "src/components/ChatPanel.tsx", "src/components/SettingsDialog.tsx", "src/components/SyncDialog.tsx", "src/components/DirGallery.tsx"];
const rawHex = p1Files.flatMap((file) => [...read(file).matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => `${file}: ${m[0]}`));
check("P1 target components contain no raw hex colours", rawHex.length === 0, rawHex.slice(0, 4).join("; "));

if (fails) {
  console.error(`\n${fails} Notion P1 check(s) failed.`);
  process.exit(1);
}
console.log("\nNotion P1 app-shell checks passed.");
