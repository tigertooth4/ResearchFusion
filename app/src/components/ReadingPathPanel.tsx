import { useEffect, useMemo, useRef, useState } from "react";
import { isTauri, projList, projRead, projWrite } from "../lib/bridge";
import {
  READING_EDGE_KINDS,
  READING_EDGE_LABELS,
  addReadingEdge,
  buildReadingCandidates,
  moveInOrder,
  normalizeReadingPath,
  readingNodesFromTree,
  readingPathJSON,
  titleFromMarkdown,
  type ReadingEdge,
  type ReadingEdgeKind,
  type ReadingNode,
} from "../lib/readingPath";

/** v0.13.2（Phase 2 / 3.3）：阅读路径与先修依赖图。数据只写 `.research/reading-path.json`，frontmatter 仍为文献真源。 */
export default function ReadingPathPanel({ root, onClose }: { root: string; onClose: () => void }) {
  const [nodes, setNodes] = useState<ReadingNode[]>([]);
  const [candidates, setCandidates] = useState<ReadingEdge[]>([]);
  const [edges, setEdges] = useState<ReadingEdge[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  const [tab, setTab] = useState<"graph" | "list">("graph");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [newFrom, setNewFrom] = useState("");
  const [newTo, setNewTo] = useState("");
  const [newKind, setNewKind] = useState<ReadingEdgeKind>("prerequisite");
  const [dragOff, setDragOff] = useState<Record<string, { x: number; y: number }>>({});
  const dragRef = useRef<{ slug: string; startX: number; startY: number; moved: boolean } | null>(null);
  const draggedRef = useRef(false);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  useEffect(() => {
    let dead = false;
    void (async () => {
      setLoading(true);
      setError("");
      try {
        const tree = await projList(root, false);
        let ns = readingNodesFromTree(tree);
        const bodies: Record<string, string> = {};
        await Promise.all(ns.map(async (n) => {
          try {
            const md = await projRead(root, n.paperRel);
            bodies[n.slug] = md;
            n = { ...n, title: titleFromMarkdown(md, n.title) };
          } catch {
            /* 单篇稿件读失败不致命 */
          }
        }));
        ns = ns.map((n) => ({ ...n, title: titleFromMarkdown(bodies[n.slug] ?? "", n.title) }));
        const cs = buildReadingCandidates(ns, bodies);
        let saved: unknown = null;
        try { saved = JSON.parse(await projRead(root, ".research/reading-path.json")); } catch {
          try { saved = JSON.parse(await projRead(root, "_research/reading-path.json")); } catch { /* 尚未迁移的旧项目，读旧路径兜底 */ }
        }
        const base = normalizeReadingPath(saved, ns);
        if (dead) return;
        setNodes(ns);
        setCandidates(cs);
        setEdges(base.edges);
        setOrder(base.order);
        setNewFrom(ns[0]?.slug ?? "");
        setNewTo(ns.find((n) => n.slug !== ns[0]?.slug)?.slug ?? "");
        setDragOff({});
      } catch (e) {
        if (!dead) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!dead) setLoading(false);
      }
    })();
    return () => { dead = true; };
  }, [root]);

  const nodeBySlug = useMemo(() => new Map(nodes.map((n) => [n.slug, n])), [nodes]);
  const candidateRows = candidates.filter((c) => !edges.some((e) => e.from === c.from && e.to === c.to && e.kind === c.kind));

  // —— 图布局：按阅读顺序排在椭圆上，拖动只改屏幕坐标；顺序在列表态保存。——
  const W = 820;
  const H = 430;
  const base = useMemo(() => {
    const n = Math.max(order.length, 1);
    return order.map((slug, i) => {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
      return { slug, x: W / 2 + Math.cos(a) * 310, y: H / 2 + Math.sin(a) * 150 };
    });
  }, [order]);
  const pos = base.map((p) => ({
    ...p,
    x: Math.max(60, Math.min(W - 60, p.x + (dragOff[p.slug]?.x ?? 0))),
    y: Math.max(26, Math.min(H - 26, p.y + (dragOff[p.slug]?.y ?? 0))),
  }));
  const posMap = new Map(pos.map((p) => [p.slug, p]));

  const save = async () => {
    try {
      await projWrite(root, ".research/reading-path.json", readingPathJSON(order, edges));
      setNotice("已保存到 .research/reading-path.json");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openNode = (slug: string) => {
    const n = nodeBySlug.get(slug);
    if (!n) return;
    window.dispatchEvent(new CustomEvent("rf-open-source", { detail: { rel: n.paperRel, anchor: "" } }));
    onClose();
  };

  const svgPoint = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * W) / r.width, y: ((e.clientY - r.top) * H) / r.height };
  };

  const edgeColor = (k: ReadingEdgeKind) =>
    k === "extends" ? "#15803d" : k === "contradicts" ? "#b91c1c" : k === "compares" ? "#7c3aed" : "#2563eb";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="阅读路径"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 70, background: "rgba(0,0,0,0.34)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
    >
      <div style={{ width: "min(1080px,96vw)", height: "min(780px,92vh)", background: "var(--bg-card, var(--bg-app))", color: "var(--ink)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "var(--shadow-floating, 0 18px 50px rgba(0,0,0,.3))", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px 10px" }}>
          <strong style={{ fontSize: 15 }}>阅读路径与先修依赖图</strong>
          <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>{nodes.length} 篇文献 · {edges.length} 条已定边 · {candidateRows.length} 条候选</span>
          <span style={{ flex: 1 }} />
          <div role="group" aria-label="视图切换" style={{ display: "flex", gap: 2 }}>
            <button className={`btn-ghost ${tab === "graph" ? "is-active" : ""}`} onClick={() => setTab("graph")} style={{ fontWeight: tab === "graph" ? 600 : 400 }}>图</button>
            <button className={`btn-ghost ${tab === "list" ? "is-active" : ""}`} onClick={() => setTab("list")} style={{ fontWeight: tab === "list" ? 600 : 400 }}>列表 / 排序</button>
          </div>
          <button className="btn-ghost" onClick={() => void save()} style={{ border: "1px solid var(--border)" }}>保存</button>
          <button className="btn-ghost" onClick={onClose} aria-label="关闭阅读路径">✕</button>
        </div>
        {notice && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#15803d" }}>{notice}</div>}
        {error && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#b91c1c" }}>{error}</div>}
        {loading ? (
          <div style={{ padding: 28, color: "var(--ink-secondary)" }}>正在扫描 literature 与 @引用…</div>
        ) : tab === "graph" ? (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 14px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, padding: "2px 4px 8px", fontSize: 11, color: "var(--ink-secondary)" }}>
              {READING_EDGE_KINDS.map((k) => <span key={k}><span style={{ color: edgeColor(k), fontWeight: 700 }}>—</span> {READING_EDGE_LABELS[k]}</span>)}
              <span>· 点击节点打开文献；可拖动节点（布局不落盘）</span>
            </div>
            <svg
              ref={svgRef}
              viewBox={`0 0 ${W} ${H}`}
              style={{ width: "100%", height: "auto", display: "block", borderRadius: 8, background: "color-mix(in srgb, var(--ink) 2%, transparent)", touchAction: "none" }}
              onPointerMove={(e) => {
                const d = dragRef.current;
                if (!d) return;
                const p = svgPoint(e);
                const dx = p.x - d.startX;
                const dy = p.y - d.startY;
                if (Math.abs(dx) + Math.abs(dy) > 3) { d.moved = true; draggedRef.current = true; }
                setDragOff((prev) => ({ ...prev, [d.slug]: { x: (prev[d.slug]?.x ?? 0) + dx, y: (prev[d.slug]?.y ?? 0) + dy } }));
                d.startX = p.x;
                d.startY = p.y;
              }}
              onPointerUp={() => { dragRef.current = null; }}
              onPointerLeave={() => { dragRef.current = null; }}
            >
              <defs>
                {READING_EDGE_KINDS.map((k) => (
                  <marker key={k} id={`rp-arrow-${k}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 z" fill={edgeColor(k)} />
                  </marker>
                ))}
              </defs>
              {edges.map((e, i) => {
                const a = posMap.get(e.from);
                const b = posMap.get(e.to);
                if (!a || !b) return null;
                return (
                  <line
                    key={`${e.from}-${e.to}-${e.kind}-${i}`}
                    x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                    stroke={edgeColor(e.kind)} strokeWidth={1.4} strokeOpacity={0.72}
                    markerEnd={`url(#rp-arrow-${e.kind})`}
                  >
                    <title>{`${nodeBySlug.get(e.from)?.title ?? e.from} → ${nodeBySlug.get(e.to)?.title ?? e.to}（${READING_EDGE_LABELS[e.kind]}）`}</title>
                  </line>
                );
              })}
              {pos.map((p) => {
                const n = nodeBySlug.get(p.slug);
                const title = n?.title ?? p.slug;
                const short = title.length > 15 ? `${title.slice(0, 15)}…` : title;
                return (
                  <g
                    key={p.slug}
                    transform={`translate(${p.x - 66},${p.y - 18})`}
                    style={{ cursor: "grab" }}
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      const q = svgPoint(e as unknown as React.PointerEvent<SVGSVGElement>);
                      draggedRef.current = false;
                      dragRef.current = { slug: p.slug, startX: q.x, startY: q.y, moved: false };
                    }}
                    onClick={() => { if (!draggedRef.current) openNode(p.slug); }}
                  >
                    <rect width={132} height={36} rx={9} fill="var(--bg-card, #fff)" stroke="var(--border, #ccc)" strokeWidth={1.1} />
                    <text x={10} y={22} fontSize={11.5} fill="var(--ink, #111)" pointerEvents="none">{short}</text>
                    <title>{`${title}\n${p.slug}`}</title>
                  </g>
                );
              })}
            </svg>
            {nodes.length === 0 && <div style={{ padding: 20, color: "var(--ink-secondary)" }}>literature/ 目录里还没有可用的 Markdown 文献稿。</div>}
          </div>
        ) : (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 18px 18px" }}>
            <section style={{ marginTop: 8 }}>
              <h3 style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>阅读顺序（从先读到后读；↑↓ 调整）</h3>
              {order.length === 0 && <p style={{ fontSize: 12, color: "var(--ink-secondary)" }}>没有文献节点。</p>}
              {order.map((slug, i) => (
                <div key={slug} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", borderBottom: "1px solid var(--hairline)" }}>
                  <span style={{ width: 22, fontSize: 11, color: "var(--ink-tertiary)" }}>{i + 1}</span>
                  <button className="btn-ghost" onClick={() => openNode(slug)} style={{ textAlign: "left", flex: 1, fontSize: 12 }} title={`打开 ${slug}`}>
                    {nodeBySlug.get(slug)?.title ?? slug} <span style={{ color: "var(--ink-tertiary)", fontSize: 10 }}>{slug}</span>
                  </button>
                  <button className="btn-ghost" disabled={i === 0} onClick={() => setOrder((o) => moveInOrder(o, slug, -1))} aria-label="上移">↑</button>
                  <button className="btn-ghost" disabled={i === order.length - 1} onClick={() => setOrder((o) => moveInOrder(o, slug, 1))} aria-label="下移">↓</button>
                </div>
              ))}
            </section>

            <section style={{ marginTop: 18 }}>
              <h3 style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>已定边（手动增删改，保存后生效）</h3>
              {edges.length === 0 && <p style={{ fontSize: 12, color: "var(--ink-secondary)" }}>还没有确认的边。可从下方候选采纳，或手动添加。</p>}
              {edges.map((e, i) => (
                <div key={`${e.from}-${e.to}-${e.kind}-${i}`} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", borderBottom: "1px solid var(--hairline)", fontSize: 12 }}>
                  <span style={{ flex: 1 }}>{nodeBySlug.get(e.from)?.title ?? e.from} <span style={{ color: edgeColor(e.kind) }}>→</span> {nodeBySlug.get(e.to)?.title ?? e.to}</span>
                  <select aria-label="边类型" value={e.kind} onChange={(ev) => setEdges((es) => es.map((x, j) => j === i ? { ...x, kind: ev.target.value as ReadingEdgeKind } : x))} style={{ fontSize: 11 }}>
                    {READING_EDGE_KINDS.map((k) => <option key={k} value={k}>{READING_EDGE_LABELS[k]}</option>)}
                  </select>
                  <button className="btn-ghost" onClick={() => setEdges((es) => es.filter((_, j) => j !== i))} aria-label="删除边">删除</button>
                </div>
              ))}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginTop: 8, fontSize: 11 }}>
                <select aria-label="边的起点" value={newFrom} onChange={(ev) => setNewFrom(ev.target.value)}>
                  {nodes.map((n) => <option key={n.slug} value={n.slug}>{n.title}</option>)}
                </select>
                <span style={{ color: edgeColor(newKind) }}>→</span>
                <select aria-label="边的终点" value={newTo} onChange={(ev) => setNewTo(ev.target.value)}>
                  {nodes.map((n) => <option key={n.slug} value={n.slug}>{n.title}</option>)}
                </select>
                <select aria-label="新边类型" value={newKind} onChange={(ev) => setNewKind(ev.target.value as ReadingEdgeKind)}>
                  {READING_EDGE_KINDS.map((k) => <option key={k} value={k}>{READING_EDGE_LABELS[k]}</option>)}
                </select>
                <button className="btn-ghost" style={{ border: "1px solid var(--border)" }} onClick={() => setEdges((es) => addReadingEdge(es, { from: newFrom, to: newTo, kind: newKind }))}>添加边</button>
              </div>
            </section>

            <section style={{ marginTop: 18 }}>
              <h3 style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>自动候选（来自 @引用；不会自动落定）</h3>
              {candidateRows.length === 0 && <p style={{ fontSize: 12, color: "var(--ink-secondary)" }}>没有待处理的候选边。</p>}
              {candidateRows.map((c, i) => (
                <div key={`${c.from}-${c.to}-${i}`} style={{ display: "flex", alignItems: "center", gap: 8, padding: "3px 0", fontSize: 12 }}>
                  <span style={{ flex: 1 }}>{nodeBySlug.get(c.from)?.title ?? c.from} <span style={{ color: "var(--ink-tertiary)" }}>被引于</span> {nodeBySlug.get(c.to)?.title ?? c.to}</span>
                  <button className="btn-ghost" style={{ border: "1px solid var(--border)" }} onClick={() => setEdges((es) => addReadingEdge(es, c))}>采纳</button>
                </div>
              ))}
            </section>
          </div>
        )}
        <div style={{ padding: "8px 18px 10px", borderTop: "1px solid var(--hairline)", fontSize: 10, color: "var(--ink-tertiary)" }}>
          边：{READING_EDGE_KINDS.map((k) => READING_EDGE_LABELS[k]).join(" / ")} · 数据写入 `.research/reading-path.json`；引用自动扫描仅生成候选
          {!isTauri && " · 浏览器演示模式不会读盘"}
        </div>
      </div>
    </div>
  );
}
