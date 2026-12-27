import type { Preferences } from "./types";
import { resolveThemeColors, getFontStack, getEditorTheme, paperFontCss, noteFontCss } from "./editorThemes";

const KEY = "researchhub.settings.v1";

export const DEFAULT_SETTINGS: Preferences = {
  theme: "system",
  autoSnapshotMinutes: 10,
  autoSync: true,
  autolinkAsProposal: true,
  zoteroDir: "",
  projectLibrary: "",
  editorTheme: "claude-like",
  editorFont: "system",
  noteFont: "follow",
  editorFontSize: 15,
  codeWidth: 0,
  codeLineHeight: 0,
  handwritingEngine: "mineru",
  kernelPaths: {},
  llmAuditEnabled: true,
  apiKeys: {
    llmBaseUrl: "https://api.deepseek.com",
    llmApiKey: "",
    llmModel: "deepseek-chat",
    llmAuditModel: "",
    embeddingApiKey: "",
    embeddingModel: "",
    paddleApiKey: "",
    paddleApiUrl: "",
    oxrApiUrl: "https://somark.cn",
    oxrApiKey: "",
    imageBaseUrl: "https://api.openai.com/v1",
    imageApiKey: "",
    imageModel: "gpt-image-1",
    googleCseKey: "",
    googleCseCx: "",
    zoteroApiKey: "",
    zoteroUserId: "",
    webdavUrl: "",
    webdavUser: "",
    webdavPass: "",
  },
};

export function loadSettings(): Preferences {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(DEFAULT_SETTINGS);
    const parsed = JSON.parse(raw) as Partial<Preferences> & { kernelPath?: string };
    const { kernelPath: legacyPath, ...rest } = parsed;
    const merged: Preferences = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...rest,
      apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...(parsed.apiKeys ?? {}) },
    };
    // 迁移 P1 单内核路径 → 多内核映射的 wolfram 项（仅当未配置过 kernelPaths）
    if (legacyPath && !rest.kernelPaths) {
      merged.kernelPaths = { wolfram: legacyPath };
    }
    return merged;
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(s: Preferences) {
  localStorage.setItem(KEY, JSON.stringify(s));
}

/** 把浅色/深色模式与编辑器主题配色应用到 <html> 上。
 *  强调色不再独立配置——由选中的 Typora 主题调色板驱动全局。
 *  v0.10.56：暗色判据统一——应用深浅 OR 编辑器调色板本身为暗，任一成立则全局暗色，
 *  杜绝「中心栏暗、四周控件亮」的混色（用户决策：暗色主题下所有 UI 元素一律暗色系）。
 *  调色板为暗时钉住 data-theme="dark"（调色板选择优先于系统切换）；
 *  调色板为亮时维持原逻辑（system 模式不钉 dataset，跟随系统实时切换）。 */
export function applyAppearance(s: Preferences) {
  const el = document.documentElement;
  if (getEditorTheme(s.editorTheme).dark) {
    el.dataset.theme = "dark";
  } else if (s.theme === "system") {
    delete el.dataset.theme;
  } else {
    el.dataset.theme = s.theme;
  }

  const c = resolveThemeColors(s.editorTheme, s.palettes?.[s.editorTheme]);
  el.style.setProperty("--accent-light", c.accent);
  // 深色环境下强调色提亮一档，保证暗底可读
  el.style.setProperty("--accent-dark", mixWithWhite(c.accent, 0.22));

  // 编辑器字体/字号写到根上：cmTheme 通过 var(--editor-font/--editor-size) 读取，
  // 不依赖 EditorPane 内联样式（避免容器重建等场景失效）
  el.style.setProperty("--editor-font", getFontStack(s.editorFont).css || "inherit");
  // 阅读模式正文跟随主题字体（系统默认 → 纸张衬线）
  el.style.setProperty("--paper-font", paperFontCss(s.editorFont));
  // v0.11.55：手写笔记正文字体（空串 = 跟随编辑器字体；EditorPane 预览经 --note-font 读取）
  el.style.setProperty("--note-font", noteFontCss(s.noteFont));
  el.style.setProperty("--editor-size", `${s.editorFontSize ?? 15}px`);
  // v0.11.81：代码模式宽度默认跟随渲染编辑；行距默认与渲染正文的 1.7 一致。
  const codeWidth = Number(s.codeWidth ?? 0);
  el.style.setProperty("--code-max-width", Number.isFinite(codeWidth) && codeWidth >= 560 ? `${Math.round(codeWidth)}px` : "100%");
  const codeLineHeight = Number(s.codeLineHeight ?? 0);
  el.style.setProperty("--code-line-height", String(Number.isFinite(codeLineHeight) && codeLineHeight >= 1.2 ? codeLineHeight : 1.7));
}

/** 把 #rrggbb 与白色按 weight 混合，返回 #rrggbb */
function mixWithWhite(hex: string, weight: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const ch = (v: number) => Math.round(v + (255 - v) * weight);
  const r = ch((n >> 16) & 255), g = ch((n >> 8) & 255), b = ch(n & 255);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, "0")}`;
}
