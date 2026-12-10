import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "../../app");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const output = path.resolve(here, "../ResearchFusion/Resources/Reader");
fs.mkdirSync(output, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(here, "mobile-entry.ts")],
  outfile: path.join(output, "reader.bundle.js"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["safari16"],
  assetNames: "fonts/[name]-[hash]",
  loader: {
    ".woff": "file",
    ".woff2": "file",
    ".ttf": "file",
  },
  plugins: [{
    name: "mobile-image-bridge",
    setup(build) {
      build.onResolve({ filter: /^\.\/bridge$/ }, (args) => {
        if (args.importer.endsWith("markdownRender.ts")) {
          return { path: path.join(here, "mobileBridge.ts") };
        }
        return undefined;
      });
    },
  }],
  logLevel: "info",
});

for (const file of ["reader.html", "mobile.css"]) {
  fs.copyFileSync(path.join(here, file), path.join(output, file));
}

// 项目图标由原生 SwiftUI 与 Reader 共用；每次构建都从桌面唯一资源副本同步，
// 避免 Reader 重建后漏掉 Tabler 字体/目录而退回项目首字母。
for (const file of ["tabler-icons.json", "tabler-icons.ttf", "tabler-icons-LICENSE.txt"]) {
  fs.copyFileSync(path.join(appRoot, "src", "assets", file), path.join(output, file));
}

const required = [
  "reader.html",
  "mobile.css",
  "reader.bundle.js",
  "reader.bundle.css",
  "tabler-icons.json",
  "tabler-icons.ttf",
  "tabler-icons-LICENSE.txt",
];
for (const file of required) {
  const target = path.join(output, file);
  if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
    throw new Error(`阅读器资源缺失：${file}`);
  }
}
const html = fs.readFileSync(path.join(output, "reader.html"), "utf8");
if (/src=["']https?:|href=["']https?:/.test(html)) {
  throw new Error("离线阅读器不得引用网络脚本、样式或字体");
}
console.log(`离线阅读器已生成：${output}`);
