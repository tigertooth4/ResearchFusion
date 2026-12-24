import type { FsItem } from "./types";

/** v0.13.2（Phase 2 / 3.3）：阅读路径与先修依赖图的纯数据函数。 */
export const READING_EDGE_KINDS = ["prerequisite", "extends", "contradicts", "compares"] as const;
export type ReadingEdgeKind = (typeof READING_EDGE_KINDS)[number];
export const READING_EDGE_LABELS: Record<ReadingEdgeKind, string> = {
  prerequisite: "前置",
  extends: "推进",
  contradicts: "对立",
  compares: "对照",
};

export interface ReadingNode {
  slug: string;
  title: string;
  paperRel: string;
}

export interface ReadingEdge {
  from: string;
  to: string;
  kind: ReadingEdgeKind;
}

export interface ReadingPathSaved {
  version: 1;
  order: string[];
  edges: ReadingEdge[];
}

function lower(s: string): string {
  return s.toLowerCase();
}

/** 从 literature 目录生成 bundle 级节点：主稿优先 `<slug>-fusion.md`，其后任意 md。 */
export function readingNodesFromTree(tree: FsItem[]): ReadingNode[] {
  const findLit = (items: FsItem[]): FsItem | null => {
    for (const it of items) {
      if (it.kind === "dir" && it.name === "literature") return it;
      if (it.children?.length) {
        const hit = findLit(it.children);
        if (hit) return hit;
      }
    }
    return null;
  };
  const lit = findLit(tree);
  if (!lit?.children) return [];
  const nodes: ReadingNode[] = [];
  for (const dir of lit.children) {
    if (dir.kind !== "dir") continue;
    const files = (dir.children ?? []).filter((f) => f.kind === "file" && f.rel.toLowerCase().endsWith(".md"));
    const fusion = files.find((f) => lower(f.name) === `${lower(dir.name)}-fusion.md`);
    const main = fusion ?? files.find((f) => lower(f.name) === "paper.md" || lower(f.name) === "note.md") ?? files[0];
    if (!main) continue;
    nodes.push({ slug: dir.name, title: dir.name, paperRel: main.rel });
  }
  return nodes;
}

/** 从 frontmatter 找标题；没有就退回 slug。 */
export function titleFromMarkdown(md: string, fallback: string): string {
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const m = fm[1].match(/^title\s*:\s*["']?(.+?)["']?\s*$/m);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  const h1 = md.match(/^#\s+(.+)$/m);
  return h1?.[1]?.trim() || fallback;
}

/** @slug 引用（排除 e-mail 等前置字符）；返回去重后的 slug。 */
export function extractCitationSlugs(md: string): string[] {
  const body = md.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  const out = new Set<string>();
  for (const m of body.matchAll(/(^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9_.-]*)/g)) {
    let slug = m[2] ?? "";
    slug = slug.replace(/[.]+$/, "");
    if (slug) out.add(slug);
  }
  return [...out];
}

/** 自动候选边：被引文献 → 引用它的文献（仅候选，不自动落定）。 */
export function buildReadingCandidates(nodes: ReadingNode[], bodies: Record<string, string>): ReadingEdge[] {
  const known = new Set(nodes.map((n) => n.slug));
  const out = new Map<string, ReadingEdge>();
  for (const n of nodes) {
    for (const ref of extractCitationSlugs(bodies[n.slug] ?? "")) {
      if (!known.has(ref) || ref === n.slug) continue;
      const e: ReadingEdge = { from: ref, to: n.slug, kind: "prerequisite" };
      out.set(`${e.from}\u0000${e.to}\u0000${e.kind}`, e);
    }
  }
  return [...out.values()].sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`));
}

export function addReadingEdge(edges: ReadingEdge[], edge: ReadingEdge): ReadingEdge[] {
  if (!edge.from || !edge.to || edge.from === edge.to) return edges;
  if (edges.some((e) => e.from === edge.from && e.to === edge.to && e.kind === edge.kind)) return edges;
  return [...edges, edge];
}

/** 保序 + 补充新增节点；丢弃已不存在的 slug。 */
export function normalizeReadingPath(saved: unknown, nodes: ReadingNode[]): { order: string[]; edges: ReadingEdge[] } {
  const known = new Set(nodes.map((n) => n.slug));
  const s = (saved ?? {}) as Partial<ReadingPathSaved>;
  const baseOrder = Array.isArray(s.order) ? s.order.filter((x): x is string => typeof x === "string" && known.has(x)) : [];
  const order = [...new Set(baseOrder), ...nodes.map((n) => n.slug).filter((x) => !baseOrder.includes(x))];
  const edgeList: ReadingEdge[] = [];
  for (const raw of Array.isArray(s.edges) ? s.edges : []) {
    const e = raw as Partial<ReadingEdge>;
    if (typeof e.from !== "string" || typeof e.to !== "string" || !known.has(e.from) || !known.has(e.to)) continue;
    if (!READING_EDGE_KINDS.includes(e.kind as ReadingEdgeKind)) continue;
    addReadingEdge(edgeList, { from: e.from, to: e.to, kind: e.kind as ReadingEdgeKind });
  }
  return { order, edges: edgeList };
}

export function moveInOrder(order: string[], slug: string, delta: -1 | 1): string[] {
  const i = order.indexOf(slug);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= order.length) return order;
  const next = [...order];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

export function readingPathJSON(order: string[], edges: ReadingEdge[]): string {
  const payload: ReadingPathSaved = {
    version: 1,
    order,
    edges: edges.map(({ from, to, kind }) => ({ from, to, kind })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
