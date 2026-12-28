import { useEffect, useMemo, useState } from "react";
import { createProposal, projList, projRead, projWrite } from "../lib/bridge";
import type { FsItem } from "../lib/types";
import { bundleBase, isLiteratureDisplayRel, isOrigMd } from "../lib/bundleNames";
import {
  MATRIX_COLUMNS,
  MATRIX_END,
  MATRIX_START,
  anchorFromCell,
  createMatrixBlock,
  notationConflicts,
  parseRowInput,
  parseTopicMatrix,
  proposeMatrixRow,
  renderTable,
  updateJudgment,
  type MatrixCellLink,
} from "../lib/topicMatrix";

interface TopicNote {
  rel: string;
  title: string;
  md: string;
}

function walkFiles(items: FsItem[], out: FsItem[] = []): FsItem[] {
  for (const it of items) {
    if (it.kind === "file") out.push(it);
    if (it.children?.length) walkFiles(it.children, out);
  }
  return out;
}

function frontType(md: string): string {
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return "";
  const m = fm[1].match(/^\s*type\s*:\s*(.+?)\s*$/m);
  return (m?.[1] ?? "").replace(/^['"]|['"]$/g, "").trim();
}

function headingOf(md: string, fallback: string): string {
  return md.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallback;
}

function fileStem(rel: string): string {
  return (rel.split("/").pop() ?? rel).replace(/\.md$/i, "");
}

/** v0.13.2 Phase 2（3.2）：主题级「概念 / 定理对照矩阵」。
 *  主题笔记是唯一真源；受管块外的内容只读不写；AI 行只走提案箱。 */
export default function TopicMatrixPanel({ root, onClose }: { root: string; onClose: () => void }) {
  const [topics, setTopics] = useState<TopicNote[]>([]);
  const [currentRel, setCurrentRel] = useState("");
  const [slugRel, setSlugRel] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = async (preferRel?: string) => {
    setLoading(true);
    setError("");
    try {
      const tree = await projList(root, false);
      const files = walkFiles(tree);
      const srel: Record<string, string> = {};
      for (const f of files) {
        const m = f.rel.match(/^literature\/([^/]+)\/([^/]+)\.md$/i);
        if (!m) continue;
        const slug = bundleBase(m[1]);
        if (isOrigMd(f.name)) continue;
        if (!srel[slug] || isLiteratureDisplayRel(f.rel)) srel[slug] = f.rel;
      }
      setSlugRel(srel);
      const noteFiles = files.filter(
        (f) =>
          /\.md$/i.test(f.rel) &&
          !f.rel.startsWith("literature/") &&
          !f.rel.startsWith(".researchfusion/") &&
          !f.rel.startsWith(".research/") &&
          !f.rel.startsWith("_research/"),
      );
      const loaded: TopicNote[] = [];
      await Promise.all(
        noteFiles.map(async (f) => {
          try {
            const md = await projRead(root, f.rel);
            if (frontType(md).toLowerCase() !== "topic") return;
            loaded.push({ rel: f.rel, title: headingOf(md, fileStem(f.rel)), md });
          } catch {
            /* a file removed during scan shouldn't break the whole panel */
          }
        }),
      );
      loaded.sort((a, b) => a.rel.localeCompare(b.rel));
      setTopics(loaded);
      setCurrentRel((old) => {
        if (preferRel && loaded.some((t) => t.rel === preferRel)) return preferRel;
        if (loaded.some((t) => t.rel === old)) return old;
        return loaded[0]?.rel ?? "";
      });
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

  const current = topics.find((t) => t.rel === currentRel) ?? topics[0];
  const md = current?.md ?? "";
  const parsed = useMemo(() => parseTopicMatrix(md), [md]);
  const conflicts = useMemo(() => notationConflicts(parsed.rows), [parsed.rows]);

  const writeTopic = async (next: string, msg: string) => {
    if (!current) return;
    setBusy(true);
    setError("");
    try {
      await projWrite(root, current.rel, next);
      setTopics((ts) => ts.map((t) => (t.rel === current.rel ? { ...t, md: next } : t)));
      setNotice(msg);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const insertManagedBlock = async () => {
    if (!current) return;
    await writeTopic(createMatrixBlock(md), "已在主题笔记末尾插入受管对照矩阵；块外原有内容保持不动。");
  };

  const submitRowProposal = async () => {
    if (!current) return;
    const input = parseRowInput(draft);
    if (!input) {
      setError("无法解析这一行：请粘贴至少 4 个用 | 分隔的单元格（论文 | 定义/假设 | 记号 | 主要定理 | 证明路径 | 缺口/疑问）。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const after = proposeMatrixRow(md, input);
      const p = await createProposal(root, "topic-matrix-row", current.rel, after);
      setDraft("");
      setNotice(`已生成 AI 提案 ${p.id.slice(0, 8)}…（目标：${current.rel}）。请到「AI 提案」审阅后接受；「我的判断」列不会被覆盖。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const editJudgment = async (i: number) => {
    if (!current) return;
    const cur = parsed.rows[i]?.[6] ?? "";
    const next = window.prompt("我的判断（仅改这一行的最后一列；留空可清除）", cur);
    if (next === null) return;
    await writeTopic(updateJudgment(md, i, next.trim()), "已保存我的判断（受管块外的内容保持原样）。");
  };

  const newTopic = async () => {
    const title = window.prompt("主题笔记的标题（将新建 notes/…-<slug>.md，frontmatter 写 type: topic）", "");
    if (!title || !title.trim()) return;
    const clean = title.trim();
    const slug = clean.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "topic";
    const d = new Date();
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    let rel = `notes/${date}-${slug}.md`;
    let n = 2;
    while (
      topics.some((t) => t.rel === rel) ||
      (await projRead(root, rel).then(
        () => true,
        () => false,
      ))
    ) {
      rel = `notes/${date}-${slug}-${n++}.md`;
    }
    const body = `---\ntype: topic\nstatus: active\ncreated: ${date}\n---\n\n# ${clean}\n\n## 对照矩阵\n\n${MATRIX_START}\n${renderTable([])}\n${MATRIX_END}\n`;
    setBusy(true);
    setError("");
    try {
      await projWrite(root, rel, body);
      setTopics((ts) => [...ts, { rel, title: clean, md: body }].sort((a, b) => a.rel.localeCompare(b.rel)));
      setCurrentRel(rel);
      setNotice(`已新建主题笔记 ${rel}（已含空对照矩阵）。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const openLink = (link: MatrixCellLink) => {
    window.dispatchEvent(new CustomEvent("rf-open-source", { detail: { rel: link.rel, anchor: link.anchor ?? "" } }));
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="概念与定理对照矩阵"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{ position: "fixed", inset: 0, zIndex: 71, background: "rgba(0,0,0,0.34)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
    >
      <div style={{ width: "min(1280px,97vw)", height: "min(860px,94vh)", background: "var(--bg-card, var(--bg-app))", color: "var(--ink)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "var(--shadow-floating, 0 18px 50px rgba(0,0,0,.3))", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px 10px", flexWrap: "wrap" }}>
          <strong style={{ fontSize: 15 }}>概念 / 定理对照矩阵</strong>
          <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>{topics.length} 篇主题笔记 · 主题真源为 notes/ideas frontmatter</span>
          <span style={{ flex: 1 }} />
          <button className="btn-ghost" disabled={busy} onClick={() => void newTopic()} style={{ border: "1px solid var(--border)" }}>新建主题</button>
          <button className="btn-ghost" disabled={busy} onClick={() => void reload()} style={{ border: "1px solid var(--border)" }}>刷新</button>
          <button className="btn-ghost" onClick={onClose} aria-label="关闭对照矩阵">✕</button>
        </div>

        {notice && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#15803d" }}>{notice}</div>}
        {error && <div style={{ padding: "0 18px 6px", fontSize: 11, color: "#b91c1c" }}>{error}</div>}

        {loading ? (
          <div style={{ padding: 28, color: "var(--ink-secondary)" }}>正在扫描 type: topic 的主题笔记…</div>
        ) : topics.length === 0 ? (
          <div style={{ padding: "28px 24px", fontSize: 13, color: "var(--ink-secondary)", lineHeight: 1.8 }}>
            还没有 <code>type: topic</code> 的主题笔记。点右上角「新建主题」即可创建一篇带受管矩阵的
            <code> notes/…md</code>，也可以给现有笔记的 frontmatter 加 <code>type: topic</code>。
          </div>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "0 18px 10px", flexWrap: "wrap" }}>
              <label style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                主题笔记{" "}
                <select value={current?.rel ?? ""} onChange={(e) => { setCurrentRel(e.target.value); setNotice(""); setError(""); }} style={{ maxWidth: 540, border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-app)", color: "var(--ink)", padding: "3px 6px" }}>
                  {topics.map((t) => <option key={t.rel} value={t.rel}>{t.title} — {t.rel}</option>)}
                </select>
              </label>
              {current && !parsed.hasBlock && (
                <button className="btn-ghost" disabled={busy} onClick={() => void insertManagedBlock()} style={{ border: "1px solid var(--border)" }}>插入受管矩阵模板</button>
              )}
              {current && (
                <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
                  块外手写内容完全保留；AI 行只生成提案；点击带链接的单元格可跳回原文。
                </span>
              )}
            </div>

            {current && !parsed.hasBlock ? (
              <div style={{ padding: "20px 24px", fontSize: 13, color: "var(--ink-secondary)", lineHeight: 1.8 }}>
                这篇主题笔记还没有受管矩阵块（<code>{MATRIX_START}</code> … <code>{MATRIX_END}</code>）。
                点「插入受管矩阵模板」会在文件末尾追加块，不会改动原有正文的任何字节。
              </div>
            ) : (
              <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "0 18px 10px" }}>
                {conflicts.length > 0 && (
                  <div className="tm-conflicts" style={{ marginBottom: 10 }}>
                    <strong>记号冲突待核对</strong>
                    {conflicts.map((c, k) => (
                      <div key={k} className="tm-conflict">
                        <span className="tm-conflict-token">{c.token}</span>
                        <span>第 {c.a + 1} 行：{c.definitionA || "（空定义）"}</span>
                        <span className="tm-conflict-vs">↔</span>
                        <span>第 {c.b + 1} 行：{c.definitionB || "（空定义）"}</span>
                      </div>
                    ))}
                  </div>
                )}
                {parsed.rows.length === 0 ? (
                  <div style={{ padding: "18px 6px", fontSize: 12, color: "var(--ink-secondary)" }}>矩阵还是空的。可以用下方「AI 提案加一行」提交首行。</div>
                ) : (
                  <table className="tm-table">
                    <thead>
                      <tr>
                        {MATRIX_COLUMNS.map((h) => <th key={h}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.rows.map((row, ri) => (
                        <tr key={ri}>
                          {row.slice(0, 7).map((cell, ci) => {
                            if (ci === 6) {
                              return (
                                <td key={ci} className="tm-judge-cell">
                                  <span>{cell || "—"}</span>
                                  <button className="tm-judge-btn" onClick={() => void editJudgment(ri)} title="编辑我的判断（AI 永不覆盖）">改</button>
                                </td>
                              );
                            }
                            const link = anchorFromCell(cell, slugRel);
                            return (
                              <td
                                key={ci}
                                className={link ? "tm-cell tm-cell-link" : "tm-cell"}
                                onClick={link ? () => openLink(link) : undefined}
                                title={link ? `跳到原文：${link.rel}${link.anchor ? "#" + link.anchor : ""}` : (cell || undefined)}
                              >
                                {cell || "—"}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}

                <div className="tm-ai-box">
                  <details>
                    <summary>AI 提案加一行 <span className="tm-ai-hint">（AI 只改提案；接受时才原子写回，我的判断列永不覆盖）</span></summary>
                    <p className="tm-ai-help">
                      把 AI 生成的一行粘贴到这里（<b>无需</b>最后一列「我的判断」）：<br />
                      示例：<code>| [lsv2024](literature/lsv2024/lsv2024-fusion.md) | Poisson 括号局部化 | Q_x | thm:2.5 | §3 | 假设未验证 |</code>
                      <br />同一「论文」已存在时会更新该行且保留「我的判断」；否则追加一行。
                    </p>
                    <textarea
                      className="tm-ai-input"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="论文 | 定义/假设 | 记号 | 主要定理 | 证明路径 | 缺口/疑问"
                      rows={2}
                    />
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
                      <button className="btn-ghost" disabled={busy || !draft.trim()} onClick={() => void submitRowProposal()} style={{ border: "1px solid var(--border)", fontWeight: 600 }}>
                        提交为 AI 提案
                      </button>
                      <span style={{ fontSize: 11, color: "var(--ink-secondary)" }}>
                        提案会出现在状态栏「AI 提案」中；拒绝不改文件，冲突不覆盖。
                      </span>
                    </div>
                  </details>
                </div>
              </div>
            )}
          </>
        )}
        <div style={{ padding: "8px 18px 10px", borderTop: "1px solid var(--border)", fontSize: 11, color: "var(--ink-secondary)" }}>
          固定 7 列：论文 / 定义·假设 / 记号 / 主要定理 / 证明路径 / 缺口·疑问 / 我的判断。受管块之外逐字节保留。
        </div>
      </div>
    </div>
  );
}
