// 编辑器主题（Typora 风格移植）：只作用于编辑器区域，通过 CSS 变量覆盖实现
// 每个主题给出若干「配色」（第一个为默认配色）：背景 / 正文 / 次要文字 / 强调色 四元组 + 简短描述

import type { CSSProperties } from "react";

export interface ThemeSyntax {
  /** 注释 */
  comment: string;
  /** 关键字 / 控制流 */
  keyword: string;
  /** 数值 */
  number: string;
  /** 字符串 */
  string: string;
  /** 内建函数 / 调用 */
  function: string;
  /** 类型 / 常量偏好 */
  type: string;
  /** 变量 / 标识符 */
  variable: string;
  /** 运算符 */
  operator: string;
}

export interface ThemePalette {
  id: string;
  label: string;
  colors: {
    bg: string;
    ink: string;
    muted: string;
    accent: string;
  };
  /** 代码块底色（缺省跟随 bg） */
  codeBg?: string;
  /** 该配色的语法高亮色（缺省继承主题默认） */
  syntax?: ThemeSyntax;
}

export interface EditorTheme {
  id: string;
  /** 主题名 */
  label: string;
  desc: string;
  dark: boolean;
  /** 默认配色（与 palettes[0] 相同，便于快速取色） */
  colors: ThemePalette["colors"];
  /** 可选配色列表，第一项为默认 */
  palettes: ThemePalette[];
  /** 默认语法高亮配色（CAS 代码块 / 编辑器高亮共用） */
  syntax: ThemeSyntax;
}

const sx = (
  comment: string,
  keyword: string,
  number: string,
  string: string,
  fn: string,
  type: string,
  variable: string,
  operator: string,
): ThemeSyntax => ({ comment, keyword, number, string, function: fn, type, variable, operator });

function mkTheme(
  id: string,
  label: string,
  desc: string,
  dark: boolean,
  main: { label: string; bg: string; ink: string; muted: string; accent: string; codeBg: string; syntax: ThemeSyntax },
  extras: Array<{ id: string; label: string; bg: string; ink: string; muted: string; accent: string; codeBg?: string; syntax?: ThemeSyntax }> = [],
): EditorTheme {
  const toPalette = (
    pid: string,
    plabel: string,
    c: { bg: string; ink: string; muted: string; accent: string; codeBg?: string },
    syntax?: ThemeSyntax,
  ): ThemePalette => ({
    id: pid,
    label: plabel,
    colors: { bg: c.bg, ink: c.ink, muted: c.muted, accent: c.accent },
    codeBg: c.codeBg ?? c.bg,
    syntax,
  });
  const palettes = [toPalette("default", main.label, main, main.syntax), ...extras.map((e) => toPalette(e.id, e.label, e, e.syntax))];
  return { id, label, desc, dark, colors: palettes[0].colors, palettes, syntax: main.syntax };
}

export const EDITOR_THEMES: EditorTheme[] = [
  // —— 精选浅色 ——
  mkTheme("claude-like", "Claude-Like", "暖纸橘棕，奶油底温润耐读（默认）", false,
    { label: "陶土橘", bg: "#faf6ef", ink: "#33302b", muted: "#8f867a", accent: "#d97757", codeBg: "#f4eee4",
      syntax: sx("#9c9283", "#b4542f", "#8b5ea6", "#4c7a3a", "#2f6f8f", "#3a7d7c", "#3b3530", "#7a6a5c") },
    [
      { id: "ink-blue", label: "墨蓝", bg: "#f4f6f9", ink: "#26303c", muted: "#7b8794", accent: "#3b6ea5", codeBg: "#eaeff5",
        syntax: sx("#8792a0", "#2f5d8c", "#8a5a9e", "#3f7a56", "#2c7a8c", "#6a4e9e", "#2a3441", "#6e7b8a") },
      { id: "sage", label: "鼠尾草", bg: "#f5f6f0", ink: "#2d332a", muted: "#7f8875", accent: "#6b8e5a", codeBg: "#ecefe4",
        syntax: sx("#8a917f", "#4f7a3f", "#8c5fa0", "#3e7d63", "#3b7e86", "#7a5aa0", "#2e342b", "#6f7a66") },
    ]),
  mkTheme("flexoki-light", "Flexoki Light", "暖纸墨黑，赤陶红与靛蓝对撞", false,
    { label: "赤陶", bg: "#fffcf0", ink: "#100f0f", muted: "#6f6e69", accent: "#d14d41", codeBg: "#f2eee3",
      syntax: sx("#8d8a82", "#af3029", "#8b5ea6", "#66800b", "#205ea6", "#5e409d", "#282726", "#6e6b65") },
    [
      { id: "blue", label: "靛蓝", bg: "#fffcf0", ink: "#100f0f", muted: "#6f6e69", accent: "#205ea6", codeBg: "#f2eee3",
        syntax: sx("#8d8a82", "#205ea6", "#8b5ea6", "#66800b", "#af3029", "#5e409d", "#282726", "#6e6b65") },
    ]),
  mkTheme("catppuccin-latte", "Catppuccin Latte", "柔和奶咖色，紫粉蓝低饱和点缀", false,
    { label: "Latte", bg: "#eff1f5", ink: "#4c4f69", muted: "#7c7f93", accent: "#8839ef", codeBg: "#e6e9ef",
      syntax: sx("#8c8fa1", "#8839ef", "#fe640b", "#40a02b", "#1e66f5", "#df8e1d", "#4c4f69", "#7287fd") }),
  mkTheme("gruvbox-light", "GruvBox Light", "复古米黄纸感，棕红墨绿配色", false,
    { label: "暖黄", bg: "#fbf1c7", ink: "#3c3836", muted: "#7c6f64", accent: "#af3a03", codeBg: "#f2e5bc",
      syntax: sx("#928374", "#9d0006", "#8f3f71", "#79740e", "#076678", "#b57614", "#3c3836", "#7c6f64") }),
  mkTheme("github-light", "GitHub Light", "清爽纯白，蓝色强调与红绿语法", false,
    { label: "标准", bg: "#ffffff", ink: "#1f2328", muted: "#656d76", accent: "#0969da", codeBg: "#f6f8fa",
      syntax: sx("#6e7781", "#cf222e", "#0550ae", "#0a3069", "#8250df", "#953800", "#24292f", "#57606a") }),
  mkTheme("everforest-light", "Everforest Light", "森系柔绿，低对比护眼", false,
    { label: "林间", bg: "#fdf6e3", ink: "#5c6a72", muted: "#829181", accent: "#8da101", codeBg: "#f4f0d9",
      syntax: sx("#939f91", "#df584a", "#c96f9f", "#8da101", "#35a77c", "#dfa000", "#5c6a72", "#70908a") }),
  mkTheme("rose-pine-dawn", "Rosé Pine Dawn", "灰粉晨曦，雾蓝与玫瑰低语", false,
    { label: "Dawn", bg: "#faf4ed", ink: "#575279", muted: "#9893a5", accent: "#d7827e", codeBg: "#f2e9e1",
      syntax: sx("#9893a5", "#286983", "#ea9d34", "#56949f", "#907aa9", "#b4637a", "#575279", "#797593") }),
  mkTheme("solarized-light", "Solarized Light", "经典暖纸低刺激，青蓝点缀", false,
    { label: "暖纸", bg: "#fdf6e3", ink: "#586e75", muted: "#93a1a1", accent: "#268bd2", codeBg: "#eee8d5",
      syntax: sx("#93a1a1", "#859900", "#d33682", "#2aa198", "#268bd2", "#b58900", "#657b83", "#cb4b16") }),
  mkTheme("newsprint", "Newsprint", "报纸灰白，衬线阅读质感", false,
    { label: "深红", bg: "#f7f6f2", ink: "#1f1e1c", muted: "#7a776f", accent: "#8b0000", codeBg: "#f0eee9",
      syntax: sx("#7a776f", "#8b0000", "#6b4c8a", "#3d6b35", "#2f4b7c", "#7a5c1e", "#1f1e1c", "#5a564f") }),
  mkTheme("gothic", "Gothic", "Typora 经典：居中标题与哥特红", false,
    { label: "纸白", bg: "#fcfcfc", ink: "#111111", muted: "#777777", accent: "#990000", codeBg: "#f6f6f6",
      syntax: sx("#8a8a8a", "#990000", "#6d3fa0", "#2f6b3a", "#0b5cad", "#8a5a00", "#111111", "#555555") }),

  // —— 精选深色 ——
  mkTheme("phycat-neon", "Phycat Neon", "暗夜霓虹，高对比发光感", true,
    { label: "霓虹紫", bg: "#12071f", ink: "#e6dcff", muted: "#9a8fc0", accent: "#c084fc", codeBg: "#0d0517",
      syntax: sx("#7d6fa6", "#c084fc", "#f472b6", "#67e8f9", "#22d3ee", "#fbbf24", "#e6dcff", "#a78bfa") },
    [
      { id: "cyan", label: "电弧青", bg: "#071318", ink: "#d8f4ff", muted: "#8fb8c8", accent: "#22d3ee", codeBg: "#050e12",
        syntax: sx("#6c8ea8", "#22d3ee", "#f472b6", "#7dd3fc", "#38bdf8", "#fbbf24", "#d8f4ff", "#67e8f9") },
      { id: "rose", label: "脉冲玫红", bg: "#190710", ink: "#ffdcea", muted: "#c08fa4", accent: "#f472b6", codeBg: "#12050b",
        syntax: sx("#8f6b80", "#f472b6", "#e879f9", "#fda4af", "#fb7185", "#fbbf24", "#ffdcea", "#f9a8d4") },
    ]),
  mkTheme("catppuccin-mocha", "Catppuccin Mocha", "暗夜柔和粉彩，紫蓝薄荷相衬", true,
    { label: "Mocha", bg: "#1e1e2e", ink: "#cdd6f4", muted: "#7f849c", accent: "#cba6f7", codeBg: "#181825",
      syntax: sx("#6c7086", "#cba6f7", "#fab387", "#a6e3a1", "#89b4fa", "#f9e2af", "#cdd6f4", "#89dceb") }),
  mkTheme("tokyo-night", "Tokyo Night", "深夜靛蓝，霓虹紫与青电光", true,
    { label: "夜蓝", bg: "#1a1b26", ink: "#c0caf5", muted: "#565f89", accent: "#7aa2f7", codeBg: "#16161e",
      syntax: sx("#565f89", "#bb9af7", "#ff9e64", "#9ece6a", "#7aa2f7", "#e0af68", "#c0caf5", "#89ddfF") }),
  mkTheme("nord", "Nord", "北极灰蓝，冷淡克制的冰霜配色", true,
    { label: "极地", bg: "#2e3440", ink: "#d8dee9", muted: "#7b88a1", accent: "#88c0d0", codeBg: "#272c36",
      syntax: sx("#616e88", "#81a1c1", "#b48ead", "#a3be8c", "#88c0d0", "#8fbcbb", "#d8dee9", "#81a1c1") }),
  mkTheme("gruvbox", "GruvBox", "经典 GruvBox 复古暗色暖调", true,
    { label: "黄绿", bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#b8bb26", codeBg: "#1d2021",
      syntax: sx("#928374", "#fb4934", "#d3869b", "#b8bb26", "#fabd2f", "#8ec07c", "#ebdbb2", "#fe8019") },
    [
      { id: "orange", label: "橙", bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#fe8019", codeBg: "#1d2021",
        syntax: sx("#928374", "#fb4934", "#d3869b", "#b8bb26", "#fabd2f", "#8ec07c", "#ebdbb2", "#fe8019") },
      { id: "aqua", label: "青", bg: "#282828", ink: "#ebdbb2", muted: "#928374", accent: "#8ec07c", codeBg: "#1d2021",
        syntax: sx("#928374", "#fb4934", "#d3869b", "#b8bb26", "#fabd2f", "#8ec07c", "#ebdbb2", "#fe8019") },
    ]),
  mkTheme("dracula", "Dracula", "紫粉暗色高对比，经典夜行配色", true,
    { label: "Dracula", bg: "#282a36", ink: "#f8f8f2", muted: "#6272a4", accent: "#bd93f9", codeBg: "#21222c",
      syntax: sx("#6272a4", "#ff79c6", "#bd93f9", "#f1fa8c", "#50fa7b", "#8be9fd", "#f8f8f2", "#ffb86c") }),
  mkTheme("onedark", "One Dark", "Atom 灰蓝极简，柔和蓝紫点缀", true,
    { label: "One Dark", bg: "#282c34", ink: "#abb2bf", muted: "#5c6370", accent: "#61afef", codeBg: "#21252b",
      syntax: sx("#5c6370", "#c678dd", "#d19a66", "#98c379", "#61afef", "#e5c07b", "#abb2bf", "#56b6c2") }),
  mkTheme("everforest-dark", "Everforest Dark", "深林苔绿，柔和护眼不刺目", true,
    { label: "深林", bg: "#2d353b", ink: "#d3c6aa", muted: "#859289", accent: "#a7c080", codeBg: "#272e33",
      syntax: sx("#7a8478", "#e67e80", "#d699b6", "#a7c080", "#83c092", "#dbbc7f", "#d3c6aa", "#7fbbb3") }),
  mkTheme("kanagawa", "Kanagawa", "浮世绘墨蓝，金菊与藤紫", true,
    { label: "浪", bg: "#1f1f28", ink: "#dcd7ba", muted: "#727169", accent: "#7e9cd8", codeBg: "#16161d",
      syntax: sx("#727169", "#957fb8", "#d27e99", "#98bb6c", "#7e9cd8", "#e6c384", "#dcd7ba", "#7fb4ca") }),
  mkTheme("rose-pine", "Rosé Pine", "暮色梅紫，松绿与月金点缀", true,
    { label: "夜色", bg: "#191724", ink: "#e0def4", muted: "#6e6a86", accent: "#ebbcba", codeBg: "#1f1d2e",
      syntax: sx("#6e6a86", "#31748f", "#f6c177", "#9ccfd8", "#c4a7e7", "#eb6f92", "#e0def4", "#908caa") }),
  mkTheme("flexoki-dark", "Flexoki Dark", "暖墨近黑，赤陶红与藏蓝点缀", true,
    { label: "墨黑", bg: "#100f0f", ink: "#cecdc3", muted: "#878580", accent: "#d14d41", codeBg: "#1c1b1a",
      syntax: sx("#878580", "#ff6b5b", "#8b7ec8", "#879a39", "#4385be", "#d0a215", "#cecdc3", "#da702c") }),
  mkTheme("solarized", "Solarized Dark", "Solarized 暗色，深青底低刺激", true,
    { label: "青", bg: "#002b36", ink: "#93a1a1", muted: "#586e75", accent: "#2aa198", codeBg: "#073642",
      syntax: sx("#586e75", "#859900", "#d33682", "#2aa198", "#268bd2", "#b58900", "#839496", "#cb4b16") }),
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

/** 旧版主题 id → 新精选主题（老设置平滑迁移，避免回落到默认主题）。 */
const LEGACY_THEME_MAP: Record<string, string> = {
  claudette: "claude-like",
  "inkwell-blue": "tokyo-night",
  sylvan: "everforest-light",
  "graphite-void": "onedark",
  paperglow: "claude-like",
  "ivory-flow": "flexoki-light",
  dropbox: "github-light",
  whitney: "github-light",
  night: "tokyo-night",
  konayuki: "flexoki-light",
  lapis: "catppuccin-latte",
  gitlab: "github-light",
  cobalt: "catppuccin-mocha",
};

export function getEditorTheme(id: string | undefined): EditorTheme {
  const mapped = id && LEGACY_THEME_MAP[id] ? LEGACY_THEME_MAP[id] : id;
  return EDITOR_THEMES.find((t) => t.id === mapped) ?? EDITOR_THEMES.find((t) => t.id === DEFAULT_EDITOR_THEME)!;
}

/** 主题在指定配色下的有效语法配色（配色未覆盖则继承主题默认）。 */
export function resolveThemeSyntax(themeId: string | undefined, paletteId: string | undefined): ThemeSyntax {
  const t = getEditorTheme(themeId);
  const pl = paletteId ? t.palettes.find((p) => p.id === paletteId) : undefined;
  return pl?.syntax ?? t.syntax;
}

/** 主题在指定配色下的代码块底色。 */
export function resolveThemeCodeBg(themeId: string | undefined, paletteId: string | undefined): string {
  const t = getEditorTheme(themeId);
  const pl = paletteId ? t.palettes.find((p) => p.id === paletteId) : undefined;
  return pl?.codeBg ?? t.palettes[0].codeBg ?? resolveThemeColors(themeId, paletteId).bg;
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

/** 生成覆盖编辑器区域 CSS 变量的内联样式（--ink/--ink-secondary/--accent/--hairline/语法色及背景） */
export function editorThemeStyle(id: string | undefined, paletteId?: string): CSSProperties {
  const t = getEditorTheme(id);
  const c = resolveThemeColors(id, paletteId);
  const syn = resolveThemeSyntax(id, paletteId);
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
    ["--cas-code-bg" as string]: resolveThemeCodeBg(id, paletteId),
    // 主题级语法高亮色：CAS 代码块与编辑器内代码共用（旧 --syntax-* 令牌，主题 CSS 未定义时由此兜底）
    ["--syntax-comment" as string]: syn.comment,
    ["--syntax-keyword" as string]: syn.keyword,
    ["--syntax-number" as string]: syn.number,
    ["--syntax-string" as string]: syn.string,
    ["--syntax-variable-3" as string]: syn.function,
    ["--syntax-property" as string]: syn.type,
    ["--syntax-identifier" as string]: syn.variable,
    ["--syntax-variable-2" as string]: syn.variable,
    ["--syntax-operator" as string]: syn.operator,
  };
}
