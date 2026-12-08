import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const pkg = path.join(appRoot, "node_modules/@tabler/icons-webfont/dist");
const css = fs.readFileSync(path.join(pkg, "tabler-icons.css"), "utf8");
const re = /\.ti-([a-z0-9-]+):before\s*\{\s*content:\s*"\\([0-9a-f]+)";/g;
const icons = [];
for (const match of css.matchAll(re)) icons.push({ n: match[1], c: match[2] });
icons.sort((a, b) => a.n.localeCompare(b.n));
const payload = JSON.stringify({ version: 3, icons });
const appAssets = path.join(appRoot, "src/assets");
const iosReader = path.resolve(appRoot, "../ios/ResearchFusion/Resources/Reader");
fs.mkdirSync(appAssets, { recursive: true });
fs.mkdirSync(iosReader, { recursive: true });
for (const file of ["tabler-icons.json"]) {
  fs.writeFileSync(path.join(appAssets, file), payload);
  fs.writeFileSync(path.join(iosReader, file), payload);
}
fs.copyFileSync(path.join(pkg, "fonts/tabler-icons.ttf"), path.join(appAssets, "tabler-icons.ttf"));
fs.copyFileSync(path.join(pkg, "fonts/tabler-icons.ttf"), path.join(iosReader, "tabler-icons.ttf"));
for (const dir of [appAssets, iosReader]) {
  fs.copyFileSync(path.join(pkg, "..", "LICENSE"), path.join(dir, "tabler-icons-LICENSE.txt"));
}
console.log(`Tabler catalog: ${icons.length} icons`);
