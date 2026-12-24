/** v0.13.2 Phase 2（3.4）：研究提案状态机（topic → question → hypothesis）。
 *
 *  The Markdown frontmatter is the single source of truth. The board is only a
 *  view. Every status transition appends one line to a managed history block
 *  so a hypothesis can show 依据 → 检验 → 结果 → 状态流转 without leaving the note.
 *  AI edits must still go through the proposal box; only direct user actions
 *  (drag / click) call transitionNote on the actual document.
 */

export const NOTE_STATUSES = ["proposed", "active", "falsified", "archived"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export const NOTE_STATUS_LABELS: Record<NoteStatus, string> = {
  proposed: "待验证",
  active: "验证中",
  falsified: "已证伪",
  archived: "已归档",
};
export const LIFECYCLE_TYPES = ["topic", "question", "hypothesis"] as const;
export type LifecycleType = (typeof LIFECYCLE_TYPES)[number];

export const LIFECYCLE_LOG_START = "<!-- rf:lifecycle-log:start -->";
export const LIFECYCLE_LOG_END = "<!-- rf:lifecycle-log:end -->";

export interface LifecycleTransition {
  when: string;
  from: string;
  to: string;
  by: string;
}

function fmLines(md: string): { lines: string[]; head: string; tail: string; block: string } | null {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!m) return null;
  return { lines: m[1].split(/\r?\n/), head: md.slice(0, m[0].length), tail: md.slice(m[0].length), block: m[0] };
}

function fmField(md: string, key: string): string {
  const fm = fmLines(md);
  if (!fm) return "";
  const found = fm.lines.find((l) => new RegExp(`^\\s*${key}\\s*:`).test(l));
  if (!found) return "";
  return found
    .replace(new RegExp(`^\\s*${key}\\s*:\\s*`), "")
    .trim()
    .replace(/^['"]|['"]$/g, "");
}

function replaceField(md: string, key: string, value: string): string {
  const fm = fmLines(md);
  const clean = value.replace(/\r?\n/g, " ").trim();
  if (!fm) {
    return `---\n${key}: ${clean}\n---\n\n` + md;
  }
  const idx = fm.lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*:`).test(l));
  if (idx >= 0) {
    const old = fm.lines[idx];
    const pre = old.slice(0, old.indexOf(":") + 1);
    fm.lines[idx] = `${pre} ${clean}`;
  } else {
    fm.lines.push(`${key}: ${clean}`);
  }
  const eol = fm.block.includes("\r\n") ? "\r\n" : "\n";
  return "---" + eol + fm.lines.join(eol) + eol + "---" + fm.block.slice(fm.block.indexOf("---", 3) + 3) + fm.tail;
}

export function isNoteStatus(v: string): v is NoteStatus {
  return (NOTE_STATUSES as readonly string[]).includes(v);
}

export function parseLifecycle(md: string): {
  type: string;
  status: NoteStatus;
  title: string;
  supersedes: string;
  next: string;
  history: LifecycleTransition[];
} {
  const rawStatus = fmField(md, "status").toLowerCase();
  return {
    type: fmField(md, "type").toLowerCase(),
    status: isNoteStatus(rawStatus) ? rawStatus : "proposed",
    title: md.match(/^#\s+(.+)$/m)?.[1]?.trim() || "（未命名）",
    supersedes: fmField(md, "supersedes"),
    next: fmField(md, "next"),
    history: parseLifecycleHistory(md),
  };
}

export function setLifecycleStatus(md: string, status: NoteStatus): string {
  return replaceField(md, "status", status);
}

export function setLifecycleRelation(md: string, key: "supersedes" | "next", rel: string): string {
  return replaceField(md, key, rel);
}

function stampText(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function parseLifecycleHistory(md: string): LifecycleTransition[] {
  const s = md.indexOf(LIFECYCLE_LOG_START);
  if (s < 0) return [];
  const e = md.indexOf(LIFECYCLE_LOG_END, s + LIFECYCLE_LOG_START.length);
  if (e < 0) return [];
  const out: LifecycleTransition[] = [];
  for (const line of md.slice(s + LIFECYCLE_LOG_START.length, e).split(/\r?\n/)) {
    const trimmed = line.replace(/^\s*[-*]\s*/, "").trim();
    if (!trimmed) continue;
    const parts = trimmed.split("·").map((x) => x.trim());
    const flow = (parts[1] ?? "").match(/^(.+?)\s*(?:→|->)\s*(.+)$/);
    if (parts.length >= 2 && flow) {
      out.push({ when: parts[0], from: flow[1].trim(), to: flow[2].trim(), by: parts.slice(2).join(" · ") || "用户" });
    }
  }
  return out;
}

/** User status change: update frontmatter + append history, with no other edits. */
export function transitionNote(md: string, to: NoteStatus, by = "用户", now = new Date()): string {
  const before = parseLifecycle(md);
  if (before.status === to) return md;
  const when = stampText(now);
  const line = `- ${when} · ${before.status} → ${to} · ${by}`;
  const withStatus = setLifecycleStatus(md, to);
  const s = withStatus.indexOf(LIFECYCLE_LOG_START);
  const e = s >= 0 ? withStatus.indexOf(LIFECYCLE_LOG_END, s + LIFECYCLE_LOG_START.length) : -1;
  if (s >= 0 && e >= 0) {
    const insertAt = e;
    const prefix = withStatus.slice(0, insertAt).replace(/\s*$/, "");
    return prefix + "\n" + line + "\n" + withStatus.slice(e);
  }
  const sep = withStatus.endsWith("\n\n") ? "" : withStatus.endsWith("\n") ? "\n" : "\n\n";
  const heading = /^##\s+状态流转历史\s*$/m.test(withStatus) ? "" : "## 状态流转历史\n\n";
  return withStatus + sep + heading + LIFECYCLE_LOG_START + "\n" + line + "\n" + LIFECYCLE_LOG_END + "\n";
}

/** Split the body into `## 标题` sections for the detail view. */
export function lifecycleSections(md: string): { heading: string; body: string }[] {
  const out: { heading: string; body: string }[] = [];
  const lines = md.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^##\s+(.+?)\s*$/);
    if (!m) { i++; continue; }
    const heading = m[1];
    const start = i + 1;
    i = start;
    while (i < lines.length && !/^##\s+/.test(lines[i])) i++;
    if (heading !== "状态流转历史") out.push({ heading, body: lines.slice(start, i).join("\n").trim() });
  }
  return out;
}
