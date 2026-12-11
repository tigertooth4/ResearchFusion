import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "../../app");
const require = createRequire(path.join(appRoot, "package.json"));
const esbuild = require("esbuild");
const output = path.resolve(here, "../ResearchFusion/Resources/Reader");
fs.mkdirSync(output, { recursive: true });

// FUSE 挂载上 esbuild 并行写几十个小字体文件会偶发 resource temporarily unavailable，
// 两个 bundle 都先在本地临时目录构建，再逐个拷贝到 Resources/Reader。
const bridgePlugin = {
  name: "mobile-image-bridge",
  setup(build) {
    build.onResolve({ filter: /^\.\/bridge$/ }, (args) => {
      if (args.importer.endsWith("markdownRender.ts")) {
        return { path: path.join(here, "mobileBridge.ts") };
      }
      return undefined;
    });
  },
};

async function buildToStaging(entry, bundleName) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "rf-reader-build-"));
  await esbuild.build({
    entryPoints: [path.join(here, entry)],
    outfile: path.join(staging, bundleName),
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
    plugins: [bridgePlugin],
    logLevel: "info",
  });
  for (const entryFile of fs.readdirSync(staging, { recursive: true, withFileTypes: true })) {
    if (!entryFile.isFile()) continue;
    const source = path.join(entryFile.parentPath ?? entryFile.path, entryFile.name);
    const target = path.join(output, path.relative(staging, source));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  fs.rmSync(staging, { recursive: true, force: true });
}

await buildToStaging("mobile-entry.ts", "reader.bundle.js");
// v0.6.6：AI 问答气泡的独立小页面（复用同一 markdownRender 管线，KaTeX 离线可用；
// 字体与 reader 同哈希同名，重复拷贝内容一致）。
await buildToStaging("chat-entry.ts", "chat.bundle.js");

for (const file of ["reader.html", "mobile.css", "chat.html", "chat.css"]) {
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
  "chat.html",
  "chat.css",
  "chat.bundle.js",
  "chat.bundle.css",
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
for (const page of ["reader.html", "chat.html"]) {
  const html = fs.readFileSync(path.join(output, page), "utf8");
  if (/src=["']https?:|href=["']https?:/.test(html)) {
    throw new Error(`离线页面 ${page} 不得引用网络脚本、样式或字体`);
  }
}
console.log(`离线阅读器已生成：${output}`);
