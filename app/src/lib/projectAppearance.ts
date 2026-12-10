import catalog from "../assets/tabler-icons.json";
import { projRead, projWrite } from "./bridge";

export interface TablerIconEntry {
  n: string;
  c: string;
}

export const TABLER_ICON_PREFIX = "tabler:";
export const PROJECT_ICON_FILE = ".project-icon.json";
export const COVER_FILE = ".cover.jpg";
/** v0.11.64 之前的可见封面名：读取时由后端迁移为 .cover.jpg */
export const LEGACY_COVER_FILE = "cover.jpg";

/** 项目根目录中的可同步元数据。旧文件没有 favorite 时保留本机原值，完成平滑迁移。 */
export interface ProjectFileMetadata {
  icon?: string | null;
  favorite?: boolean;
  [key: string]: unknown;
}

export async function readProjectFileMetadata(root: string): Promise<ProjectFileMetadata | null> {
  try {
    const parsed = JSON.parse(await projRead(root, PROJECT_ICON_FILE)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ProjectFileMetadata : null;
  } catch {
    return null;
  }
}

/** 合并写入而不是覆盖整个 JSON，避免更换图标时丢掉最爱，或改写未来的扩展字段。 */
export async function writeProjectFileMetadata(
  root: string,
  patch: Partial<ProjectFileMetadata>,
  fallback: ProjectFileMetadata = {},
): Promise<void> {
  const current = await readProjectFileMetadata(root) ?? fallback;
  await projWrite(root, PROJECT_ICON_FILE, JSON.stringify({ ...current, ...patch }, null, 2));
}

export const TABLER_ICONS = (catalog as { icons: TablerIconEntry[] }).icons;
const codepoints = new Map(TABLER_ICONS.map((icon) => [icon.n, icon.c]));

export function tablerName(icon: string | undefined | null): string | null {
  if (!icon?.startsWith(TABLER_ICON_PREFIX)) return null;
  const name = icon.slice(TABLER_ICON_PREFIX.length);
  return codepoints.has(name) ? name : null;
}

export function tablerCharacter(name: string): string | null {
  const cp = codepoints.get(name);
  return cp ? String.fromCodePoint(parseInt(cp, 16)) : null;
}

export function tablerValue(name: string): string {
  return `${TABLER_ICON_PREFIX}${name}`;
}

export interface CoverPreset {
  id: string;
  name: string;
  svg: (width: number, height: number) => string;
}

const svgDoc = (w: number, h: number, defs: string, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${defs}${body}</svg>`;

export const COVER_PRESETS: CoverPreset[] = [
  {
    id: "aurora",
    name: "极光",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#172a46"/><stop offset=".5" stop-color="#3e5c76"/><stop offset="1" stop-color="#9ab6a6"/></linearGradient><radialGradient id="r"><stop stop-color="#c7f9df" stop-opacity=".8"/><stop offset="1" stop-color="#c7f9df" stop-opacity="0"/></radialGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><ellipse cx="${w*.72}" cy="${h*.18}" rx="${w*.34}" ry="${h*.42}" fill="url(#r)"/><path d="M0 ${h*.72} Q ${w*.22} ${h*.38} ${w*.46} ${h*.7} T ${w} ${h*.52} V${h} H0Z" fill="#0d1b2a" opacity=".55"/>`) 
  },
  {
    id: "kraft",
    name: "牛皮纸",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#e8ddc5"/><stop offset="1" stop-color="#cbb894"/></linearGradient><pattern id="p" width="34" height="34" patternUnits="userSpaceOnUse"><path d="M0 17h34M17 0v34" stroke="#9e845d" stroke-opacity=".13"/></pattern></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><rect width="${w}" height="${h}" fill="url(#p)"/><circle cx="${w*.78}" cy="${h*.35}" r="${h*.3}" fill="none" stroke="#7c6849" stroke-opacity=".28" stroke-width="2"/>`)
  },
  {
    id: "grid",
    name: "坐标纸",
    svg: (w, h) => svgDoc(w, h,
      `<defs><pattern id="small" width="26" height="26" patternUnits="userSpaceOnUse"><path d="M26 0H0v26" fill="none" stroke="#9fb4a7" stroke-opacity=".26"/></pattern><pattern id="big" width="130" height="130" patternUnits="userSpaceOnUse"><rect width="130" height="130" fill="url(#small)"/><path d="M130 0H0v130" fill="none" stroke="#5e7a69" stroke-opacity=".36"/></pattern></defs>`,
      `<rect width="${w}" height="${h}" fill="#e9efe8"/><rect width="${w}" height="${h}" fill="url(#big)"/><circle cx="${w*.18}" cy="${h*.72}" r="${h*.2}" fill="#d7e5d9"/>`)
  },
  {
    id: "ink",
    name: "墨迹",
    svg: (w, h) => svgDoc(w, h,
      `<defs><radialGradient id="g"><stop stop-color="#33404a"/><stop offset="1" stop-color="#111820"/></radialGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><path d="M-30 ${h*.62} C ${w*.18} ${h*.22}, ${w*.32} ${h*.9}, ${w*.55} ${h*.44} S ${w*.9} ${h*.16}, ${w+40} ${h*.48}" fill="none" stroke="#b8cbd5" stroke-opacity=".32" stroke-width="${h*.11}" stroke-linecap="round"/><path d="M-20 ${h*.78} C ${w*.2} ${h*.46}, ${w*.45} ${h*.9}, ${w+20} ${h*.58}" fill="none" stroke="#f0f5f2" stroke-opacity=".12" stroke-width="2"/>`)
  },
  {
    id: "sunset",
    name: "暮色",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" y2="1"><stop stop-color="#e9b7a0"/><stop offset=".55" stop-color="#b9757a"/><stop offset="1" stop-color="#45364e"/></linearGradient><radialGradient id="sun"><stop stop-color="#ffe9b8"/><stop offset="1" stop-color="#ffe9b8" stop-opacity="0"/></radialGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w*.7}" cy="${h*.38}" r="${h*.38}" fill="url(#sun)"/><circle cx="${w*.7}" cy="${h*.38}" r="${h*.16}" fill="#ffe3a8" opacity=".85"/>`)
  },
  {
    id: "ocean",
    name: "深海",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x2="1"><stop stop-color="#06283d"/><stop offset="1" stop-color="#0f6a7a"/></linearGradient><pattern id="w" width="160" height="60" patternUnits="userSpaceOnUse"><path d="M0 30 Q40 0 80 30 T160 30" fill="none" stroke="#b8f1ee" stroke-opacity=".14" stroke-width="2"/></pattern></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><rect y="${h*.28}" width="${w}" height="${h*.72}" fill="url(#w)"/>`)
  },
  {
    id: "lavender",
    name: "雾紫",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#e7def2"/><stop offset="1" stop-color="#b9a7cf"/></linearGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w*.82}" cy="${h*.26}" r="${h*.36}" fill="#8f7bb5" opacity=".26"/><circle cx="${w*.64}" cy="${h*.7}" r="${h*.28}" fill="#fff" opacity=".18"/>`)
  },
  {
    id: "paper",
    name: "纸白",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" y2="1"><stop stop-color="#fbfaf6"/><stop offset="1" stop-color="#e9e5da"/></linearGradient><pattern id="l" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M0 31.5h32" stroke="#c9c3b4" stroke-opacity=".35"/></pattern></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><rect width="${w}" height="${h}" fill="url(#l)"/><path d="M${w*.08} 0v${h}" stroke="#d99b8f" stroke-opacity=".45" stroke-width="2"/>`)
  },
  {
    id: "forest",
    name: "森林",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" y2="1"><stop stop-color="#cbdcce"/><stop offset="1" stop-color="#52705b"/></linearGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><path d="M0 ${h*.72} L${w*.12} ${h*.42} L${w*.24} ${h*.7} L${w*.36} ${h*.34} L${w*.5} ${h*.72} L${w*.64} ${h*.46} L${w*.78} ${h*.7} L${w*.9} ${h*.4} L${w} ${h*.68} V${h}H0Z" fill="#274536" opacity=".6"/>`)
  },
  {
    id: "night",
    name: "星夜",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" y2="1"><stop stop-color="#111827"/><stop offset="1" stop-color="#28324b"/></linearGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><g fill="#e8eefc" opacity=".7">${Array.from({length: 46}, (_, i) => { const x=(i*137.5)%w; const y=(i*79.3)%h; const r=(i%3)+1; return `<circle cx="${x}" cy="${y}" r="${r}"/>`; }).join("")}</g><circle cx="${w*.76}" cy="${h*.32}" r="${h*.2}" fill="#f5e8c8" opacity=".86"/>`)
  },
  {
    id: "terracotta",
    name: "陶土",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#d9a38b"/><stop offset="1" stop-color="#a85746"/></linearGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><path d="M0 0h${w*.34}v${h}H0Z" fill="#f0d7c9" opacity=".32"/><path d="M${w*.34} 0 L${w*.6} ${h} L${w*.44} ${h} L${w*.2} 0Z" fill="#813d34" opacity=".24"/>`)
  },
  {
    id: "mint",
    name: "薄荷",
    svg: (w, h) => svgDoc(w, h,
      `<defs><linearGradient id="g" x2="1"><stop stop-color="#d9f2e5"/><stop offset="1" stop-color="#93cbb6"/></linearGradient><pattern id="d" width="56" height="56" patternUnits="userSpaceOnUse"><circle cx="28" cy="28" r="2" fill="#4d8c74" fill-opacity=".28"/></pattern></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#g)"/><rect width="${w}" height="${h}" fill="url(#d)"/><ellipse cx="${w*.8}" cy="${h*.5}" rx="${h*.55}" ry="${h*.28}" fill="#66a88f" opacity=".2"/>`)
  },
];

export async function renderPresetCover(preset: CoverPreset): Promise<string> {
  const width = 1800;
  const height = 600;
  const svg = preset.svg(width, height);
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) { reject(new Error("无法创建封面画布")); return; }
      ctx.drawImage(image, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", 0.9));
    };
    image.onerror = () => reject(new Error("封面样式渲染失败"));
    image.src = url;
  });
}
