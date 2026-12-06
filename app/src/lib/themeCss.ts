// 各编辑器主题（Typora 原版移植）的 Markdown 域样式表。
// src/themes/*.css 由 Typora 主题原始 CSS 经作用域重写器生成：
//   :root 变量 → [data-eth][data-ethp] 编辑器窗格根；#write/body → .md-preview；
//   其余选择器统一限定在 .md-preview 内（Typora 界面控件选择器自然失效）。
// EditorPane 按当前 (themeId, paletteId) 注入对应文本到 <style id="eth-theme-css">。
// v0.10.57 起：键只含主题 id 的条目对该主题全部配色生效（原版 CSS 按 data-eth 限定）；
// 带配色 id 的条目（如 konayuki/dark）仅对应该配色（原版多配色主题，如 Lapis 夜版）。
import konayukiDefault from "../themes/konayuki-default.css?raw";
import konayukiDark from "../themes/konayuki-dark.css?raw";
import lapisDefault from "../themes/lapis-default.css?raw";
import lapisDark from "../themes/lapis-dark.css?raw";
import gitlabDefault from "../themes/gitlab-default.css?raw";
import draculaDefault from "../themes/dracula-default.css?raw";
import onedarkDefault from "../themes/onedark-default.css?raw";
import cobaltDefault from "../themes/cobalt-default.css?raw";
// —— 经典主题原版校准（v0.10.57）：找到原始 Typora 源码的一并复刻 ——
import nightCss from "../themes/night.css?raw";
import gothicCss from "../themes/gothic.css?raw";
import newsprintCss from "../themes/newsprint.css?raw";
import gruvboxCss from "../themes/gruvbox.css?raw";
import solarizedCss from "../themes/solarized.css?raw";
import dropboxCss from "../themes/dropbox.css?raw";

/** `${themeId}` 或 `${themeId}/${paletteId}` → 作用域 CSS 文本 */
export const EDITOR_THEME_CSS: Record<string, string> = {
  "konayuki/default": konayukiDefault,
  "konayuki/dark": konayukiDark,
  "lapis/default": lapisDefault,
  "lapis/dark": lapisDark,
  "gitlab/default": gitlabDefault,
  "dracula/default": draculaDefault,
  "onedark/default": onedarkDefault,
  "cobalt/default": cobaltDefault,
  night: nightCss,
  gothic: gothicCss,
  newsprint: newsprintCss,
  gruvbox: gruvboxCss,
  solarized: solarizedCss,
  dropbox: dropboxCss,
};
