// 编辑器主题（Typora 风格移植）：只作用于编辑器区域，通过 CSS 变量覆盖实现
// 每个主题给出若干「配色」（第一个为默认配色）：背景 / 正文 / 次要文字 / 强调色 四元组 + 简短描述

import type { CSSProperties } from "react";

export interface ThemePalette {
  id: string;
  label: string;
  colors: {
    bg: string;
    ink: string;
    muted: string;
    accent: string;
  };
}

export interface EditorTheme {
  id: string;
  /** 主题名（沿用 Typora 主题名） */
  label: string;
  desc: string;
  dark: boolean;
  /** 默认配色（与 palettes[0] 相同，便于快速取色） */
  colors: ThemePalette["colors"];
  /** 可选配色列表，第一项为默认 */
  palettes: ThemePalette[];
}

function p(id: string, label: string, c: ThemePalette["colors"]): ThemePalette {
  return { id, label, colors: c };
}

export const EDITOR_THEMES: EditorTheme[] = [
  { id: "phycat-neon", label: "Phycat Neon", desc: "暗夜霓虹紫，高对比发光感", dark: true,
    colors: { bg: "#12071f", ink: "#e6dcff", muted: "#9a8fc0", accent: "#c084fc" },
    palettes: [
      p("default", "霓虹紫", { bg: "#12071f", ink: "#e6dcff", muted: "#9a8fc0", accent: "#c084fc" }),
      p("cyan", "电弧青", { bg: "#071318", ink: "#d8f4ff", muted: "#8fb8c8", accent: "#22d3ee" }),
      p("rose", "脉冲玫红", { bg: "#190710", ink: "#ffdcea", muted: "#c08fa4", accent: "#f472b6" }),
    ] },
  { id: "claudette", label: "Claudette", desc: "Claude 风格暖米灰，柔和纸感", dark: false,
    colors: { bg: "#f5f1ea", ink: "#2b2620", muted: "#8a8074", accent: "#c96442" },
    palettes: [
      p("default", "陶土橘", { bg: "#f5f1ea", ink: "#2b2620", muted: "#8a8074", accent: "#c96442" }),
      p("olive", "橄榄绿", { bg: "#f3f2ea", ink: "#272a1e", muted: "#7f846e", accent: "#6b7f3a" }),
      p("indigo", "墨蓝", { bg: "#f0f1f0", ink: "#20242c", muted: "#7c8494", accent: "#3f5e8c" }),
    ] },
  { id: "claude-like", label: "Claude-Like", desc: "奶油底橘棕强调，温润耐看", dark: false,
    colors: { bg: "#faf6ef", ink: "#33302b", muted: "#8f867a", accent: "#d97757" },
    palettes: [
      p("default", "橘棕", { bg: "#faf6ef", ink: "#33302b", muted: "#8f867a", accent: "#d97757" }),
      p("sage", "鼠尾草绿", { bg: "#f7f7f0", ink: "#2e322a", muted: "#868d7a", accent: "#7d9b76" }),
      p("mist", "雾蓝", { bg: "#f5f7f8", ink: "#2c3036", muted: "#828e97", accent: "#6b8cae" }),
    ] },
  { id: "inkwell-blue", label: "Inkwell Blue", desc: "深蓝墨水，沉静专注", dark: true,
    colors: { bg: "#0e1726", ink: "#d7e3f4", muted: "#7f93ad", accent: "#5aa2e8" },
    palettes: [
      p("default", "冰蓝", { bg: "#0e1726", ink: "#d7e3f4", muted: "#7f93ad", accent: "#5aa2e8" }),
      p("teal", "青碧", { bg: "#0c1a1c", ink: "#d5f0ee", muted: "#7fa39f", accent: "#2dd4bf" }),
      p("lavender", "薰衣草", { bg: "#141226", ink: "#e2dcf4", muted: "#948cb4", accent: "#a78bfa" }),
    ] },
  { id: "sylvan", label: "Sylvan", desc: "林间晨雾绿，清新自然", dark: false,
    colors: { bg: "#f2f6f0", ink: "#24332a", muted: "#6f8476", accent: "#3f8f5f" },
    palettes: [
      p("default", "苔绿", { bg: "#f2f6f0", ink: "#24332a", muted: "#6f8476", accent: "#3f8f5f" }),
      p("umber", "暖棕", { bg: "#f6f3ee", ink: "#332a20", muted: "#84796a", accent: "#8a6642" }),
      p("pine", "青灰松绿", { bg: "#f0f5f5", ink: "#223330", muted: "#6e8580", accent: "#4a7d8c" }),
    ] },
  { id: "graphite-void", label: "Graphite Void", desc: "极暗黑灰，极简主义者", dark: true,
    colors: { bg: "#101012", ink: "#e2e2e6", muted: "#82828c", accent: "#a8a8b8" },
    palettes: [
      p("default", "石墨银", { bg: "#101012", ink: "#e2e2e6", muted: "#82828c", accent: "#a8a8b8" }),
      p("snow", "冷白", { bg: "#121214", ink: "#ececf0", muted: "#8c8c96", accent: "#d8d8e2" }),
      p("rust", "暗红", { bg: "#130f0f", ink: "#efe2e2", muted: "#968484", accent: "#c26d6d" }),
    ] },
  { id: "paperglow", label: "Paperglow", desc: "暖纸微光，长时间写作友好", dark: false,
    colors: { bg: "#fbf7ee", ink: "#3a352c", muted: "#948b7a", accent: "#b8860b" },
    palettes: [
      p("default", "金赭", { bg: "#fbf7ee", ink: "#3a352c", muted: "#948b7a", accent: "#b8860b" }),
      p("brick", "砖红", { bg: "#faf5ee", ink: "#3a2f28", muted: "#947f6e", accent: "#a0522d" }),
      p("moss", "松绿", { bg: "#f7f8f0", ink: "#33382a", muted: "#8b927a", accent: "#5f7f4f" }),
    ] },
  { id: "ivory-flow", label: "Ivory Flow", desc: "象牙白极简，排版清爽", dark: false,
    colors: { bg: "#fffdf8", ink: "#2e2c28", muted: "#8f8b82", accent: "#4f7cac" },
    palettes: [
      p("default", "钢蓝", { bg: "#fffdf8", ink: "#2e2c28", muted: "#8f8b82", accent: "#4f7cac" }),
      p("berry", "浆果红", { bg: "#fffdfa", ink: "#322c2e", muted: "#948a8c", accent: "#a0455a" }),
      p("moss", "苔绿", { bg: "#fdfef9", ink: "#2d322a", muted: "#8e9382", accent: "#6b8f5f" }),
    ] },
  { id: "gruvbox", label: "GruvBox", desc: "经典 GruvBox 复古暗色", dark: true,
    colors: { bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#b8bb26" },
    palettes: [
      p("default", "黄绿", { bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#b8bb26" }),
      p("orange", "橙", { bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#fe8019" }),
      p("aqua", "青", { bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#8ec07c" }),
    ] },
  { id: "solarized", label: "Solarized", desc: "Solarized 暗色，低刺激护眼", dark: true,
    colors: { bg: "#002b36", ink: "#839496", muted: "#586e75", accent: "#2aa198" },
    palettes: [
      p("default", "青", { bg: "#002b36", ink: "#839496", muted: "#586e75", accent: "#2aa198" }),
      p("yellow", "黄", { bg: "#002b36", ink: "#93a1a1", muted: "#657b83", accent: "#b58900" }),
      p("orange", "橙", { bg: "#002b36", ink: "#93a1a1", muted: "#657b83", accent: "#cb4b16" }),
    ] },
  { id: "dropbox", label: "Dropbox", desc: "清爽蓝白，干净利落", dark: false,
    colors: { bg: "#ffffff", ink: "#1b2733", muted: "#6b7a89", accent: "#0061ff" },
    palettes: [
      p("default", "蓝", { bg: "#ffffff", ink: "#1b2733", muted: "#6b7a89", accent: "#0061ff" }),
      p("graphite", "石墨", { bg: "#ffffff", ink: "#1f242c", muted: "#6e7882", accent: "#333a45" }),
      p("teal", "青碧", { bg: "#ffffff", ink: "#1c2b2b", muted: "#6b8282", accent: "#0e8a8a" }),
    ] },
  { id: "gothic", label: "Gothic", desc: "Typora 默认 Gothic：Century Gothic 字体，居中标题", dark: false,
    colors: { bg: "#fcfcfc", ink: "#111111", muted: "#777777", accent: "#990000" },
    palettes: [
      p("default", "纸白", { bg: "#fcfcfc", ink: "#111111", muted: "#777777", accent: "#990000" }),
      p("ivory", "暖白", { bg: "#faf8f3", ink: "#1a1a1a", muted: "#7d7d7d", accent: "#8a1f1f" }),
    ] },
  { id: "whitney", label: "Whitney", desc: "纯白编辑体验，零干扰", dark: false,
    colors: { bg: "#ffffff", ink: "#222222", muted: "#8a8a8a", accent: "#333333" },
    palettes: [
      p("default", "炭黑", { bg: "#ffffff", ink: "#222222", muted: "#8a8a8a", accent: "#333333" }),
      p("royal", "宝蓝", { bg: "#ffffff", ink: "#20242c", muted: "#888e99", accent: "#2456a6" }),
      p("wine", "酒红", { bg: "#ffffff", ink: "#2b2024", muted: "#94888d", accent: "#7a2434" }),
    ] },
  { id: "night", label: "Night", desc: "纯夜黑，码字夜航模式", dark: true,
    colors: { bg: "#0b0e14", ink: "#c5d1e0", muted: "#6b7a90", accent: "#61afef" },
    palettes: [
      p("default", "天蓝", { bg: "#0b0e14", ink: "#c5d1e0", muted: "#6b7a90", accent: "#61afef" }),
      p("violet", "紫", { bg: "#0d0b14", ink: "#cec5e0", muted: "#766b90", accent: "#c678dd" }),
      p("green", "绿", { bg: "#0b110d", ink: "#c8d6c5", muted: "#6e8a70", accent: "#98c379" }),
    ] },
  { id: "newsprint", label: "Newsprint", desc: "报纸灰白，衬线阅读感", dark: false,
    colors: { bg: "#f7f6f2", ink: "#1f1e1c", muted: "#7a776f", accent: "#8b0000" },
    palettes: [
      p("default", "深红", { bg: "#f7f6f2", ink: "#1f1e1c", muted: "#7a776f", accent: "#8b0000" }),
      p("ink", "墨黑", { bg: "#f7f6f2", ink: "#1a1a1a", muted: "#787672", accent: "#22201d" }),
      p("indigo", "靛蓝", { bg: "#f5f6f7", ink: "#1e2126", muted: "#767b82", accent: "#2f4b7c" }),
    ] },
  // —— v0.10.57：GitHub 精选 Typora 主题原版移植（Ocean-H1/typora-themes 推荐清单）——
  // 每款附带原始 CSS 的作用域复刻（src/themes/，经 rewrite.py 重写），
  // 标题字号、表格、代码块、引用块等细节与原主题一致（字体文件不打包，回退系统字体栈）。
  { id: "konayuki", label: "Konayuki", desc: "雪：暖纸蓝链，双色（雪/夜雪）", dark: false,
    colors: { bg: "#fffdf8", ink: "#2c3e50", muted: "#7f8c8d", accent: "#4a90e2" },
    palettes: [
      p("default", "雪", { bg: "#fffdf8", ink: "#2c3e50", muted: "#7f8c8d", accent: "#4a90e2" }),
      p("dark", "夜雪", { bg: "#1a1b26", ink: "#e5e9f0", muted: "#9aa5ce", accent: "#7aa2f7" }),
    ] },
  { id: "lapis", label: "Lapis", desc: "青金：天青蓝强调， justify 排版", dark: false,
    colors: { bg: "#ffffff", ink: "#40464f", muted: "#6e7681", accent: "#4870ac" },
    palettes: [
      p("default", "青金", { bg: "#ffffff", ink: "#40464f", muted: "#6e7681", accent: "#4870ac" }),
      p("dark", "暗青", { bg: "#1e222a", ink: "#e4e4e4", muted: "#7d8694", accent: "#8393ad" }),
    ] },
  { id: "gitlab", label: "Gitlab", desc: "GitLab 文档风：紫链 Open Sans", dark: false,
    colors: { bg: "#ffffff", ink: "#2e2e2e", muted: "#777777", accent: "#393894" },
    palettes: [
      p("default", "GitLab 紫", { bg: "#ffffff", ink: "#2e2e2e", muted: "#777777", accent: "#393894" }),
    ] },
  { id: "dracula", label: "Dracula", desc: "Dracula 官方：紫粉暗色高对比", dark: true,
    colors: { bg: "#282a36", ink: "#f8f8f2", muted: "#6272a4", accent: "#ff79c6" },
    palettes: [
      p("default", "Dracula", { bg: "#282a36", ink: "#f8f8f2", muted: "#6272a4", accent: "#ff79c6" }),
    ] },
  { id: "onedark", label: "One Dark", desc: "Atom One Dark：灰蓝极简", dark: true,
    colors: { bg: "#282c34", ink: "#abb2bf", muted: "#5c6370", accent: "#61afef" },
    palettes: [
      p("default", "One Dark", { bg: "#282c34", ink: "#abb2bf", muted: "#5c6370", accent: "#61afef" }),
    ] },
  { id: "cobalt", label: "Cobalt", desc: "钴蓝暖金：Nunito 圆感暗色", dark: true,
    colors: { bg: "#141d28", ink: "#a9aaab", muted: "#7f8ea3", accent: "#efb752" },
    palettes: [
      p("default", "钴蓝", { bg: "#141d28", ink: "#a9aaab", muted: "#7f8ea3", accent: "#efb752" }),
    ] },
];

// —— 编辑器字体栈 ——

export interface FontStack {
  id: string;
  label: string;
  /** CSS font-family 值；"system" 用空串表示继承 body 默认栈 */
  css: string;
  /** 示例文字渲染用的同族回退（预览卡片） */
  sample: string;
}

export const FONT_STACKS: FontStack[] = [
  { id: "system", label: "系统默认", css: "", sample: "系统默认 System" },
  { id: "serif", label: "衬线 Serif", css: 'Georgia, "Times New Roman", "Songti SC", "SimSun", serif', sample: "衬线 Serif 数学笔记" },
  { id: "sans", label: "无衬线 Sans", css: '"Helvetica Neue", Arial, "PingFang SC", "Microsoft YaHei", sans-serif', sample: "无衬线 Sans 清爽排版" },
  { id: "mono", label: "等宽 Mono", css: '"SF Mono", Menlo, Consolas, "Courier New", monospace', sample: "等宽 Mono code-like" },
];

export const FONT_SIZES = [13, 14, 15, 16, 17, 18];

export function getFontStack(id: string | undefined): FontStack {
  return FONT_STACKS.find((f) => f.id === id) ?? FONT_STACKS[0];
}

/** 阅读模式默认纸张衬线栈（「系统默认」字体时保留纸张观感） */
export const PAPER_SERIF_STACK =
  '"Source Serif 4", "Charter", "Iowan Old Style", "Noto Serif SC", "Songti SC", serif';

// —— 手写笔记正文字体（v0.11.55；网络字体在 main.tsx 全局引入 @font-face）——

export interface NoteFont {
  id: string;
  label: string;
  /** CSS font-family；首项是随应用打包的字体，后跟系统回退。空串 = 跟随编辑器字体 */
  css: string;
  /** 设置面板预览文字 */
  sample: string;
}

export const NOTE_FONTS: NoteFont[] = [
  { id: "follow", label: "跟随编辑器字体", css: "", sample: "与上方编辑器字体一致" },
  { id: "lxgw", label: "霞鹜文楷", css: '"LXGW WenKai", "Kaiti SC", KaiTi, "Songti SC", serif',
    sample: "数学笔记 手写稿 ∫σ ω 顺滑" },
  { id: "caveat", label: "Caveat 手写", css: 'Caveat, "LXGW WenKai", "Kaiti SC", cursive',
    sample: "Stokes theorem · 斯托克斯定理" },
  { id: "kalam", label: "Kalam 手写", css: 'Kalam, "LXGW WenKai", "Kaiti SC", cursive',
    sample: "Integration on manifolds 流形" },
  { id: "serif", label: "衬线 Serif", css: 'Georgia, "Times New Roman", "Songti SC", "SimSun", serif',
    sample: "衬线 Serif 数学笔记" },
  { id: "sans", label: "无衬线 Sans", css: '"Helvetica Neue", Arial, "PingFang SC", "Microsoft YaHei", sans-serif',
    sample: "无衬线 Sans 清爽排版" },
];

export function noteFontCss(id: string | undefined): string {
  return NOTE_FONTS.find((f) => f.id === id)?.css ?? "";
}

/** 阅读模式正文用字体：选中具体字体栈则用之，「系统默认」回退纸张衬线 */
export function paperFontCss(id: string | undefined): string {
  return getFontStack(id).css || PAPER_SERIF_STACK;
}

export const DEFAULT_EDITOR_THEME = "claude-like";

export function getEditorTheme(id: string | undefined): EditorTheme {
  return EDITOR_THEMES.find((t) => t.id === id) ?? EDITOR_THEMES.find((t) => t.id === DEFAULT_EDITOR_THEME)!;
}

/** 解析主题在指定配色下的实际颜色；paletteId 无效或缺省时回退默认配色 */
export function resolveThemeColors(
  themeId: string | undefined,
  paletteId: string | undefined,
): ThemePalette["colors"] {
  const t = getEditorTheme(themeId);
  if (!paletteId) return t.colors;
  return t.palettes.find((pl) => pl.id === paletteId)?.colors ?? t.colors;
}

/** 生成覆盖编辑器区域 CSS 变量的内联样式（--ink/--ink-secondary/--accent/--hairline 及背景） */
export function editorThemeStyle(id: string | undefined, paletteId?: string): CSSProperties {
  const t = getEditorTheme(id);
  const c = resolveThemeColors(id, paletteId);
  return {
    background: c.bg,
    color: c.ink,
    ["--ink" as string]: c.ink,
    ["--ink-secondary" as string]: c.muted,
    ["--accent" as string]: c.accent,
    ["--hairline" as string]: t.dark ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.10)",
    ["--bg-card" as string]: c.bg,
    // v0.10.43：编辑器内浮层（图像视图/补全弹窗/标签底）引用的 --bg 此前是未定义变量
    ["--bg" as string]: c.bg,
  };
}
