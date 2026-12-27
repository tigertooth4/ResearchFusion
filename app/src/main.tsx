import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { applyAppearance, loadSettings } from "./lib/settings";
import "./index.css";
// P0：Notion 字体体系——Inter 只作为拉丁字母/数字的首选，中文仍回退系统字体。
// 只打包 latin 子集，避免把西里尔/希腊等未使用的 woff2 也带进安装包。
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
// v0.11.55：手写笔记字体（@font-face 随应用打包，离线可用；unicode-range 分包，只下载用到的切片）
import "lxgw-wenkai-webfont/lxgwwenkai-regular.css";
import "lxgw-wenkai-webfont/lxgwwenkai-bold.css";
import "@fontsource/caveat/400.css";
import "@fontsource/kalam/400.css";

applyAppearance(loadSettings());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
