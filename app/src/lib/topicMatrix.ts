/** v0.13.2 Phase 2（3.2）：主题笔记内的受管「概念 / 定理对照矩阵」。
 *
 *  Storage truth: the managed block lives in the topic note itself. Everything
 *  before START and after END is never touched by update helpers — this mirrors
 *  PaperRead's managed-block contract. AI edits must go through a proposal
 *  (callers create the proposal around `proposeMatrixRow`). The final
 *  「我的判断」 column is always preserved for existing rows and left blank for
 *  new AI rows.
 */

export const MATRIX_START = "<!-- rf:topic-matrix:start -->";
export const MATRIX_END = "<!-- rf:topic-matrix:end -->";
export const MATRIX_COLUMNS = ["论文", "定义/假设", "记号", "主要定理", "证明路径", "缺口/疑问", "我的判断"] as const;

export type MatrixRow = string[];
export const MATRIX_WIDTH = MATRIX_COLUMNS.length;

export interface ParsedTopicMatrix {
  hasBlock: boolean;
  rows: MatrixRow[];
  before: string;
  after: string;
}

export interface MatrixRowInput {
  paper: string;
  definition: string;
  notation: string;
  theorem: string;
  proofPath: string;
  gap: string;
}

function splitCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function padCells(cells: string[]): MatrixRow {
  return Array.from({ length: MATRIX_WIDTH }, (_, i) => cells[i] ?? "");
}

function isSeparator(cells: string[]): boolean {
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseTable(text: string): MatrixRow[] {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes("|")) continue;
    const head = splitCells(lines[i]);
    if (!head.includes("论文") || !lines[i + 1].includes("|")) continue;
    const sep = splitCells(lines[i + 1]);
    if (!isSeparator(sep)) continue;
    const rows: MatrixRow[] = [];
    for (let j = i + 2; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim() || !line.includes("|")) break;
      rows.push(padCells(splitCells(line)));
    }
    return rows;
  }
  return [];
}

export function parseTopicMatrix(md: string): ParsedTopicMatrix {
  const s = md.indexOf(MATRIX_START);
  const e = s >= 0 ? md.indexOf(MATRIX_END, s + MATRIX_START.length) : -1;
  if (s < 0 || e < 0) return { hasBlock: false, rows: [], before: md, after: "" };
  const body = md.slice(s + MATRIX_START.length, e);
  return {
    hasBlock: true,
    rows: parseTable(body),
    before: md.slice(0, s),
    after: md.slice(e + MATRIX_END.length),
  };
}

function escapeCell(c: string): string {
  return c.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

export function renderTable(rows: MatrixRow[]): string {
  const out: string[] = [];
  out.push("| " + MATRIX_COLUMNS.join(" | ") + " |");
  out.push("| " + MATRIX_COLUMNS.map(() => "---").join(" | ") + " |");
  for (const row of rows) {
    out.push("| " + padCells(row).map(escapeCell).join(" | ") + " |");
  }
  return out.join("\n");
}

/** Replace only the bytes between the two managed markers (markers included). */
export function replaceMatrix(md: string, rows: MatrixRow[]): string {
  const parsed = parseTopicMatrix(md);
  const block = MATRIX_START + "\n" + renderTable(rows) + "\n" + MATRIX_END;
  if (parsed.hasBlock) {
    const s = md.indexOf(MATRIX_START);
    const e = md.indexOf(MATRIX_END, s + MATRIX_START.length);
    return md.slice(0, s) + block + md.slice(e + MATRIX_END.length);
  }
  const sep = md.endsWith("\n\n") ? "" : md.endsWith("\n") ? "\n" : "\n\n";
  return md + sep + block + "\n";
}

export function createMatrixBlock(md: string): string {
  if (parseTopicMatrix(md).hasBlock) return md;
  return replaceMatrix(md, []);
}

/** Convert a markdown row (without outer formatting) into the six AI-controlled fields. */
export function parseRowInput(text: string): MatrixRowInput | null {
  const trimmed = text.trim().replace(/^\|/, "").replace(/\|$/, "");
  if (!trimmed) return null;
  const cells = splitCells(trimmed);
  if (cells.length < 4) return null;
  const p = padCells(cells);
  return { paper: p[0], definition: p[1], notation: p[2], theorem: p[3], proofPath: p[4], gap: p[5] };
}

/**
 * Build the proposed full note after an AI row. If rowIndex is omitted we
 * update the first row with the same 「论文」 cell; otherwise append a new
 * row. Existing 「我的判断」 is never overwritten, and every byte outside the
 * managed markers is preserved exactly.
 */
export function proposeMatrixRow(md: string, input: MatrixRowInput, rowIndex?: number): string {
  const parsed = parseTopicMatrix(md);
  const rows = parsed.rows.map((r) => padCells(r));
  const six = [input.paper, input.definition, input.notation, input.theorem, input.proofPath, input.gap];
  let idx = rowIndex;
  if (idx === undefined || idx < 0 || idx >= rows.length) {
    idx = rows.findIndex((r) => r[0].replace(/\s+/g, " ").trim() === input.paper.replace(/\s+/g, " ").trim());
    if (idx < 0) idx = undefined;
  }
  if (idx !== undefined) {
    const judgment = rows[idx][6] ?? "";
    rows[idx] = [...six, judgment];
  } else {
    rows.push([...six, ""]);
  }
  return replaceMatrix(md, rows);
}

export function updateJudgment(md: string, rowIndex: number, judgment: string): string {
  const parsed = parseTopicMatrix(md);
  if (rowIndex < 0 || rowIndex >= parsed.rows.length) return md;
  const rows = parsed.rows.map((r) => padCells(r));
  rows[rowIndex][6] = judgment;
  return replaceMatrix(md, rows);
}

export interface NotationConflict {
  token: string;
  a: number;
  b: number;
  definitionA: string;
  definitionB: string;
}

function symbolsOf(cell: string): string[] {
  const seen = new Set<string>();
  for (const raw of cell.split(/[,，、;；\n]/)) {
    const t = raw.trim().replace(/^`|`$/g, "").trim();
    if (t.length >= 1) seen.add(t);
  }
  return [...seen];
}

/** Surface likely notation clashes: the same notation token appears in two
 *  rows with different definition prose. The caller must show both definitions. */
export function notationConflicts(rows: MatrixRow[]): NotationConflict[] {
  const out: NotationConflict[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = symbolsOf(rows[i][2] ?? "");
      const b = new Set(symbolsOf(rows[j][2] ?? ""));
      const shared = a.filter((t) => b.has(t));
      if (shared.length === 0) continue;
      const da = (rows[i][1] ?? "").replace(/\s+/g, " ").trim();
      const db = (rows[j][1] ?? "").replace(/\s+/g, " ").trim();
      if (da === db) continue;
      out.push({ token: shared[0], a: i, b: j, definitionA: da, definitionB: db });
    }
  }
  return out;
}

export interface MatrixCellLink {
  rel: string;
  anchor?: string;
}

/** Resolve a markdown link or @slug#anchor inside a cell into a source anchor. */
export function anchorFromCell(cell: string, slugRel?: Record<string, string>): MatrixCellLink | null {
  const md = cell.match(/\[[^\]]*\]\(([^)\s]+)\)/);
  if (md) {
    const href = md[1].trim();
    if (/^(https?:|mailto:)/i.test(href)) return null;
    const hash = href.indexOf("#");
    let rel = hash >= 0 ? href.slice(0, hash) : href;
    let anchor = hash >= 0 ? href.slice(hash + 1) : undefined;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      /* keep raw */
    }
    if (!rel) return null;
    if (anchor) {
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        /* keep raw */
      }
    }
    if (!/\.[a-z0-9]+$/i.test(rel)) rel += ".md";
    return { rel, anchor };
  }
  const ref = cell.match(/@([A-Za-z0-9_-]+)(?:#([^\s，。；;、)\]]+))?/);
  if (ref && slugRel) {
    const rel = slugRel[ref[1]];
    if (rel) return { rel, anchor: ref[2] };
  }
  return null;
}

export function firstCellLink(rows: MatrixRow[], slugRel?: Record<string, string>): MatrixCellLink | null {
  for (const row of rows) {
    for (const cell of row) {
      const got = anchorFromCell(cell, slugRel);
      if (got) return got;
    }
  }
  return null;
}
