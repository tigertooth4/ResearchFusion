import { useEffect, useMemo, useState } from "react";
import { createProposal, noteTemplateSkeleton, projList, projRead, projWrite } from "../lib/bridge";
import type { FsItem } from "../lib/types";
import {
  NOTE_STATUSES,
  NOTE_STATUS_LABELS,
  lifecycleSections,
  parseLifecycle,
  parseLifecycleHistory,
  transitionNote,
  type NoteStatus,
} from "../lib/noteLifecycle";

interface BoardCard {
  rel: string;
  md: string;
  type: string;
  status: NoteStatus;
  title: string;
  supersedes: string;
  next: string;
  history: ReturnType<typeof parseLifecycleHistory>;
}

function walk(items: FsItem[], out: FsItem[] = []): FsItem[] {
  for (const it of items) {
    if (it.kind === "file") out.push(it);
    if (it.children?.length) walk(it.children, out);
  }
  return out;
}

function makeCard(rel: string, md: string): BoardCard | null {
  const meta = parseLifecycle(md);
  if (!["topic", "question", "hypothesis"].includes(meta.type)) return null;
  return { rel, md, ...meta };
}

function dateSlug(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** v0.13.2 Phase 2（3.4）：topic → question → hypothesis 研究提案看板。
 *  frontmatter 是唯一真源；这是视图。拖拽/按钮是用户直接流转；AI 生成只能
 *  通过提案箱（本面板的新假说也是 proposal，不会绕过审阅）。 */
export default function ResearchBoardPanel({ root, onClose }: { root: string; onClose: () => void }) {
  const [cards, setCards] = useState<BoardCard[]>([]);
  const [allFiles, setAllFiles] = useState<FsItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragRel, setDragRel] = useState<string | null>(null);
  const [selectedRel, setSelectedRel] = useState("");

  const reload = async (keepSel?: string) => {
    setLoading(true);
    setError("");
    try {
      const tree = await projList(root, false);
      const files = walk(tree);
      setAllFiles(files);
      const targets = files.filter(
        (f) =>
          /\.md$/i.test(f.rel) &&
          (f.rel.startsWith("notes/") || f.rel.startsWith("ideas/") || f.rel.startsWith("writing/")),
      );
      const loaded: BoardCard[] = [];
      await Promise.all(
        targets.map(async (f) => {
          try {
            const c = makeCard(f.rel, await projRead(root, f.rel));
            if (c) loaded.push(c);
          } catch {
            /* skip files deleted mid-scan */
          }
        }),
      );
      loaded.sort((a, b) => a.rel.localeCompare(b.rel));
      setCards(loaded);
      setSelectedRel((old) => keepSel ?? (loaded.some((c) => c.rel === old) ? old : loaded[0]?.rel ?? ""));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const selected = cards.find((c) => c.rel === selectedRel) ?? cards[0] ?? null;
  const sections = useMemo(() => (selected ? lifecycleSections(selected.md) : []), [selected]);

  const move = async (rel: string, to: NoteStatus) => {
    const card = cards.find((c) => c.rel === rel);
    if (!card || card.status === to) return;
    setBusy(true);
    setError("");
    try {
      const after = transitionNote(card.md, to, "用户");
      await projWrite(root, rel, after);
      const fresh = makeCard(rel, after);
      if (fresh) setCards((cs) => cs.map((c) => (c.rel === rel ? fresh : c)));
      setNotice(`${card.title}：${NOTE_STATUS_LABELS[card.status]} → ${NOTE_STATUS_LABELS[to]}（用户流转，已写入笔记）。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setDragRel(null);
    }
  };

  const createHypothesisProposal = async () => {
    const title = window.prompt("新假设的标题（AI/模板起草只进入提案箱，不改真源）", "");
    if (!title || !title.trim()) return;
    const clean = title.trim();
    const slug = clean.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 44) || "hypothesis";
    let rel = `notes/${dateSlug()}-hypothesis-${slug}.md`;
    let n = 2;
    const existing = new Set(allFiles.map((f) => f.rel));
    while (existing.has(rel) || cards.some((c) => c.rel === rel)) {
      rel = `notes/${dateSlug()}-hypothesis-${slug}-${n++}.md`;
    }
    setBusy(true);
    setError("");
    try {
      const md = await noteTemplateSkeleton("hypothesis", clean);
      const p = await createProposal(root, "hypothesis-draft", rel, md);
      setNotice(`已把新假设 ${rel} 生成为提案 ${p.id.slice(0, 8)}…（默认 status: proposed）。请到「AI 提案」审阅后接受；不会直接写入。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="研究提案状态机看板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{ position: "fixed", inset: 0, zIndex: 71, background: "rgba(0,0,0,0.34)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
    >
      <div style={{ width: "min(1320px,97vw)", height: "min(880px,94vh)", background: "var(--bg-card, var(--bg-app))", color: "var(--ink)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "var(--shadow-floating, 0 18px 50px rgba(0,0,0,.3))", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px 10px", flexWrap: "wrap" }}>
          <strong style={{ fontSize: 15 }}>研究提案状态机</strong>
          <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
            topic → question → hypothesis · {cards.length} 条 · frontmatter 是唯一真源
          </span>
          <span style={{ flex: 1 }} />
          <button className="btn-ghost" disabled={busy} onClick={() => void createHypothesisProposal()} style={{ border: "1px solid var(--border)" }} title="生成一条新假设的提案（默认 proposed），需在 AI 提案中审阅接受">＋ 新假设提案</button>
          <button className="btn-ghost" disabled={busy} onClick={() => void reload(selectedRel)} style={{ border: "1px solid var(--border)" }}>刷新</button>
          <button className="btn-ghost" onClick={onClose} aria-label="关闭研究看板">✕</button>
        </div>

        {notice && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#15803d" }}>{notice}</div>}
        {error && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#b91c1c" }}>{error}</div>}
        <div style={{ padding: "0 18px 8px", fontSize: 11, color: "var(--ink-secondary)" }}>
          拖动卡片到列或点卡片下方的状态下拉框 = 用户直接流转（写入 frontmatter + 追加「状态流转历史」）。AI/模板只能生成提案，不能直接置为 active。
        </div>

        {loading ? (
          <div style={{ padding: 28, color: "var(--ink-secondary)" }}>正在读取 notes/ / ideas/ / writing/ 中的 topic、question、hypothesis…</div>
        ) : cards.length === 0 ? (
          <div style={{ padding: "28px 24px", fontSize: 13, color: "var(--ink-secondary)", lineHeight: 1.8 }}>
            还没有 type 为 topic / question / hypothesis 的笔记。点「＋ 新假设提案」会生成一条默认 <code>status: proposed</code> 的假设（走 AI 提案箱），接受后出现在此看板。
          </div>
        ) : (
          <div style={{ flex: 1, minHeight: 0, display: "flex", gap: 0 }}>
            <div style={{ flex: 1, minWidth: 0, display: "grid", gridTemplateColumns: "repeat(4,minmax(150px,1fr))", gap: 10, padding: "0 10px 12px 18px", overflow: "auto" }}>
              {NOTE_STATUSES.map((status) => {
                const col = cards.filter((c) => c.status === status);
                return (
                  <div
                    key={status}
                    className="rb-col"
                    onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const rel = e.dataTransfer.getData("text/rf-note-rel") || dragRel;
                      if (rel) void move(rel, status);
                    }}
                    style={{ minHeight: 160, borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-app)", display: "flex", flexDirection: "column", overflow: "hidden" }}
                  >
                    <div style={{ padding: "7px 8px", borderBottom: "1px solid var(--border)", fontSize: 12 }}>
                      <b>{NOTE_STATUS_LABELS[status]}</b>{" "}
                      <code style={{ fontSize: 10, color: "var(--ink-secondary)" }}>{status}</code>{" "}
                      <span style={{ color: "var(--ink-secondary)" }}>({col.length})</span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 7, padding: 8, overflow: "auto" }}>
                      {col.length === 0 && <span style={{ padding: 12, fontSize: 11, color: "var(--ink-secondary)" }}>拖到这里</span>}
                      {col.map((c) => (
                        <div
                          key={c.rel}
                          className="rb-card"
                          draggable={!busy}
                          onDragStart={(e) => {
                            setDragRel(c.rel);
                            e.dataTransfer.setData("text/rf-note-rel", c.rel);
                            e.dataTransfer.effectAllowed = "move";
                          }}
                          onDragEnd={() => setDragRel(null)}
                          onClick={() => setSelectedRel(c.rel)}
                          style={{ padding: "7px 8px", borderRadius: 6, border: selected?.rel === c.rel ? "1px solid #8a6d3b" : "1px solid var(--border)", background: "var(--bg-card)", cursor: "pointer", opacity: dragRel === c.rel ? 0.5 : 1 }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10, color: "var(--ink-secondary)" }}>
                            <span style={{ padding: "1px 4px", borderRadius: 4, background: "var(--bg-app)" }}>{c.type}</span>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.rel.split("/").slice(0, -1).join("/")}</span>
                          </div>
                          <div style={{ marginTop: 4, fontSize: 12, lineHeight: 1.45, fontWeight: 600 }}>{c.title}</div>
                          {(c.supersedes || c.next) && (
                            <div style={{ marginTop: 4, fontSize: 10, color: "var(--ink-secondary)", lineHeight: 1.4 }}>
                              {c.supersedes && <div>取代：{c.supersedes}</div>}
                              {c.next && <div>后续：{c.next}</div>}
                            </div>
                          )}
                          <select
                            aria-label={`${c.title} 的状态`}
                            value={c.status}
                            disabled={busy}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => void move(c.rel, e.target.value as NoteStatus)}
                            style={{ width: "100%", marginTop: 6, padding: "2px 3px", borderRadius: 4, border: "1px solid var(--border)", background: "var(--bg-app)", color: "var(--ink)", fontSize: 10 }}
                          >
                            {NOTE_STATUSES.map((s) => <option key={s} value={s}>{NOTE_STATUS_LABELS[s]} · {s}</option>)}
                          </select>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {selected && (
              <aside className="rb-detail" style={{ width: 370, flexShrink: 0, borderLeft: "1px solid var(--border)", overflow: "auto", padding: "4px 16px 14px" }}>
                <div style={{ fontSize: 10, color: "var(--ink-secondary)", wordBreak: "break-all" }}>{selected.rel}</div>
                <h3 style={{ margin: "5px 0", fontSize: 15 }}>{selected.title}</h3>
                <div style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
                  type: {selected.type} · status: {selected.status} · {NOTE_STATUS_LABELS[selected.status]}
                </div>
                <div style={{ display: "flex", gap: 6, margin: "7px 0" }}>
                  <button className="btn-ghost" style={{ border: "1px solid var(--border)", fontSize: 11 }} onClick={() => { window.dispatchEvent(new CustomEvent("rf-open-source", { detail: { rel: selected.rel, anchor: "" } })); onClose(); }}>打开笔记</button>
                </div>

                <div style={{ marginTop: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>依据 → 检验 → 结果</div>
                  {sections.length === 0 ? (
                    <div style={{ fontSize: 11, color: "var(--ink-secondary)", marginTop: 4 }}>这篇笔记暂无 ## 小节。</div>
                  ) : (
                    sections.map((s) => (
                      <details key={s.heading} open={["依据", "最小可行检验", "预期结果", "结果", "会削弱它的结果"].includes(s.heading)} style={{ marginTop: 7, fontSize: 11, lineHeight: 1.65 }}>
                        <summary style={{ cursor: "pointer", fontWeight: 600 }}>{s.heading}</summary>
                        <div style={{ whiteSpace: "pre-wrap", margin: "3px 0 0 8px", color: "var(--ink)" }}>{s.body || "（未填写）"}</div>
                      </details>
                    ))
                  )}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>状态流转历史</div>
                  {selected.history.length === 0 ? (
                    <div style={{ fontSize: 11, color: "var(--ink-secondary)", marginTop: 4 }}>尚无流转记录（创建时的初始 status 为 {selected.status}）。</div>
                  ) : (
                    <ol style={{ margin: "5px 0 0", paddingLeft: 18, fontSize: 11, lineHeight: 1.7, color: "var(--ink)" }}>
                      {selected.history.map((h, i) => (
                        <li key={i}>{h.when}：<b>{h.from}</b> → <b>{h.to}</b> <span style={{ color: "var(--ink-secondary)" }}>（{h.by}）</span></li>
                      ))}
                    </ol>
                  )}
                </div>
                <details style={{ marginTop: 12, fontSize: 11, lineHeight: 1.65 }}>
                  <summary style={{ cursor: "pointer", fontWeight: 600 }}>完整笔记 Markdown</summary>
                  <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", padding: 7, borderRadius: 6, background: "var(--bg-app)", fontSize: 10.5 }}>{selected.md}</pre>
                </details>
              </aside>
            )}
          </div>
        )}
        <div style={{ padding: "8px 18px 10px", borderTop: "1px solid var(--border)", fontSize: 11, color: "var(--ink-secondary)" }}>
          状态枚举固定：proposed / active / falsified / archived；supersedes / next 作为关系字段由用户或提案编辑。看板与文件树读同一份 Markdown 真源。
        </div>
      </div>
    </div>
  );
}
