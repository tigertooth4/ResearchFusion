/**
 * 选中文字高亮的 8 色浅色色卡。
 * 颜色同时用于阅读器/编辑器选区工具条、右键（iOS 为点按）换色板。
 * 始终保存实际写入 sidecar 的 hex；旧版默认色 #ffd400 会归到「柠檬黄」。
 */
export interface HighlightColor {
  id: string;
  name: string;
  value: string;
}

export const HIGHLIGHT_COLORS: HighlightColor[] = [
  { id: "lemon", name: "柠檬黄", value: "#ffe58a" },
  { id: "peach", name: "杏桃", value: "#ffd8b5" },
  { id: "coral", name: "珊瑚", value: "#ffc8b8" },
  { id: "rose", name: "蔷薇", value: "#ffc9e3" },
  { id: "lilac", name: "丁香", value: "#dacfff" },
  { id: "sky", name: "天青", value: "#c4e2ff" },
  { id: "mint", name: "薄荷", value: "#bdebcf" },
  { id: "stone", name: "砂岩", value: "#e4dfd7" },
];

export const DEFAULT_HIGHLIGHT_COLOR = HIGHLIGHT_COLORS[0].value;

const LEGACY_COLORS: Record<string, string> = {
  "#ffd400": "lemon",
  "#f19837": "peach",
  "#ff5252": "coral",
  "#e56eee": "rose",
  "#7c6ff0": "lilac",
  "#2ea8e5": "sky",
  "#5fb236": "mint",
  "#a6a6a6": "stone",
};

/** 找到与现有高亮色最接近的色卡；用于旧标注、Zotero 颜色和右键菜单的选中态。 */
export function highlightColorFor(color?: string | null): HighlightColor {
  const value = (color ?? "").trim().toLowerCase();
  if (!value) return HIGHLIGHT_COLORS[0];
  const exact = HIGHLIGHT_COLORS.find((c) => c.value.toLowerCase() === value);
  if (exact) return exact;
  const legacy = LEGACY_COLORS[value];
  if (legacy) return HIGHLIGHT_COLORS.find((c) => c.id === legacy) ?? HIGHLIGHT_COLORS[0];
  const rgb = parseHex(value);
  if (!rgb) return HIGHLIGHT_COLORS[0];
  let best = HIGHLIGHT_COLORS[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of HIGHLIGHT_COLORS) {
    const c = parseHex(candidate.value);
    if (!c) continue;
    const distance = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function parseHex(value: string): [number, number, number] | null {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value);
  if (!m) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}
