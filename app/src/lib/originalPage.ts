import { projRead } from "./bridge";

/** A single normalized-on-page text block from an OCR / layout sidecar.
 *  Coordinates are [x0, y0, x1, y1], origin at the top-left, each value in 0..1. */
export interface LayoutBlock {
  page: number;
  box: [number, number, number, number];
  boxes?: [number, number, number, number][];
  text?: string;
  id?: string;
  kind?: string;
}

type Box = [number, number, number, number];

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asBox(value: unknown): Box | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const a = num(value[0]);
  const b = num(value[1]);
  const c = num(value[2]);
  const d = num(value[3]);
  if (a === null || b === null || c === null || d === null) return null;
  return [a, b, c, d];
}

/** MinerU content_list coordinates use 0..1000; OXR / layout.json use 0..1. */
function normalizeBox(box: Box, space: unknown): Box {
  const max = Math.max(...box.map(Math.abs));
  const scale = space && String(space).includes("normalized") ? 1 : max > 1.5 ? 1000 : 1;
  const [x0, y0, x1, y1] = box;
  const clamp = (v: number) => Math.max(0, Math.min(1, v / scale));
  return [clamp(x0), clamp(y0), clamp(x1), clamp(y1)];
}

function addBlock(
  out: LayoutBlock[],
  page: unknown,
  rawBox: unknown,
  rawBoxes: unknown,
  space: unknown,
  text: unknown,
  id: unknown,
  kind: unknown,
) {
  const p = typeof page === "number" ? page : Number(page);
  if (!Number.isFinite(p) || p < 1) return;
  const boxes: Box[] = [];
  if (Array.isArray(rawBoxes)) {
    for (const b of rawBoxes) {
      const got = asBox(b);
      if (got) boxes.push(normalizeBox(got, space));
    }
  }
  const first = asBox(rawBox);
  if (boxes.length === 0 && first) boxes.push(normalizeBox(first, space));
  if (boxes.length === 0) return;
  const block: LayoutBlock = { page: Math.round(p), box: boxes[0] };
  if (boxes.length > 1) block.boxes = boxes;
  if (typeof text === "string" && text) block.text = text;
  if (typeof id === "string" && id) block.id = id;
  if (typeof kind === "string" && kind) block.kind = kind;
  out.push(block);
}

/** Parse our compact `layout.json` (or a whole-document layout object) into flat blocks.
 *  Accepted shapes:
 *    { blocks: [{ page, box|boxes, text, ... }] }
 *    { blocks: { "<block id>": { page, box|boxes, text, ... } } }
 *    [{ page, box|boxes, text, ... }]
 *  Invalid entries are ignored rather than failing the whole lightbox. */
export function parseLayoutText(text: string): LayoutBlock[] {
  const out: LayoutBlock[] = [];
  const raw = text.trim();
  if (!raw) return out;
  const first = raw[0];
  if (first === "{" || first === "[") {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    if (value !== null) {
      const blocksValue = (value as { blocks?: unknown }).blocks;
      const list = Array.isArray(value)
        ? value
        : Array.isArray(blocksValue)
          ? blocksValue
          : blocksValue && typeof blocksValue === "object"
            ? Object.entries(blocksValue as Record<string, unknown>).map(([id, v]) =>
                v && typeof v === "object" ? { id, ...(v as object) } : v,
              )
            : null;
      if (list !== null) {
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const b = item as Record<string, unknown>;
          addBlock(out, b.page, b.box ?? b.bbox, b.boxes, b.space, b.text, b.id, b.kind);
        }
        return out;
      }
      // Not a layout container (e.g. a one-line provider block): fall through to JSONL.
    }
  }
  // JSONL provider sidecar (`.rfocr.provider.jsonl`): one block per line.
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let b: Record<string, unknown>;
    try {
      b = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    addBlock(out, b.page, b.bbox ?? b.box, b.boxes, b.space, b.text, b.id, b.kind);
  }
  return out;
}

/** Read layout coordinates without changing disk. Prefer an explicit `layout.json`;
 *  fall back to the provider block sidecar that OCR/quality already writes. */
export async function loadLayoutBlocks(root: string, rel: string): Promise<LayoutBlock[]> {
  const slash = rel.lastIndexOf("/");
  const dir = slash >= 0 ? rel.slice(0, slash) : "";
  const prefix = dir ? `${dir}/` : "";
  for (const name of ["layout.json", ".rfocr.provider.jsonl"]) {
    try {
      const text = await projRead(root, `${prefix}${name}`);
      const blocks = parseLayoutText(text);
      if (blocks.length > 0) return blocks;
    } catch {
      /* sidecar absent — try the next source */
    }
  }
  return [];
}

const squash = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\[(作|图|表|S)\d+\]/g, "")
    .replace(/[\s\u3000]+/g, "")
    .replace(/[^\p{L}\p{N}]/gu, "");

function quoteWindows(quote: string): string[] {
  const q = squash(quote);
  if (q.length < 12) return q ? [q] : [];
  const out = new Set<string>();
  // OCR often changes spaces, punctuation and math glyphs. Any two matching
  // 14-character windows are enough to recognize the paragraph without
  // accidentally painting unrelated text blocks.
  for (const pos of [0, Math.floor((q.length - 14) / 2), q.length - 14]) {
    out.add(q.slice(pos, pos + 14));
  }
  return [...out].filter((s) => s.length >= 10);
}

/** Find the layout block(s) that best cover a quote on a page.
 *  Returns [] when the page has no layout or nothing reasonably matches. */
export function matchLayoutBlocks(blocks: LayoutBlock[], page: number, quote?: string): LayoutBlock[] {
  const onPage = blocks.filter((b) => b.page === page);
  if (onPage.length === 0) return [];
  const q = squash(quote ?? "");
  if (q.length < 2) return [];
  const windows = quoteWindows(q);
  if (windows.length === 0) return [];
  const scored: Array<{ block: LayoutBlock; score: number }> = [];
  for (const block of onPage) {
    const t = squash(block.text ?? "");
    if (!t) continue;
    let score = 0;
    if (t.includes(q) || (q.length >= 24 && t.includes(q.slice(0, 24)))) score = 1000 + Math.min(q.length, 1000);
    else {
      let hits = 0;
      for (const w of windows) if (t.includes(w)) hits += 1;
      if (hits > 0) score = hits * 100;
    }
    if (score > 0) scored.push({ block, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.block.box[1] ?? 0) - (b.block.box[1] ?? 0));
  return scored.slice(0, 6).map((s) => s.block);
}

export function boxesOf(blocks: LayoutBlock[]): Box[] {
  const out: Box[] = [];
  for (const b of blocks) {
    if (b.boxes && b.boxes.length > 0) out.push(...b.boxes);
    else out.push(b.box);
  }
  return out;
}
