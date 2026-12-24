import { useEffect, useMemo, useState } from "react";
import { listProposals, projRead, type NoteCard, type Proposal } from "../lib/bridge";
import { renderMdHtml } from "../lib/markdownRender";

type Filter = "question" | "proposal" | "drift" | "all";

interface NoteMeta {
  type: string;
  status: string;
  title: string;
  answered: boolean;
}

const TYPE_LABEL: Record<string, string> = {
  topic: "主题",
  concept: "概念",
  question: "问题",
  hypothesis: "假设",
  "paper-note": "论文笔记",
  comparison: "对照",
};

/** 只从笔记自身的 front matter / 标题 / 「## 回答」段落读取抽屉所需元信息，不修改文件。 */
function parseNoteMeta(md: string): NoteMeta {
  const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  let type = "";
  let status = "";
  for (const line of (fm?.[1] ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*(type|status)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    const v = m[2].replace(/^['"]|['"]$/g, "");
    if (m[1] === "type") type = v;
    else status = v;
  }
  const heading = md.match(/^#\s+(.+)$/m);
  let answered = ["answered", "resolved", "done"].includes(status.toLowerCase());
  if (!answered) {
    const body = fm ? md.slice(fm[0].length) : md;
    const hi = body.search(/^##\s*(?:回答|结论|answer)\s*$/im);
    if (hi >= 0) {
      const rest = body.slice(hi).replace(/^##[^\n]*\n?/, "");
      const stop = rest.search(/^##\s/m);
      const section = stop >= 0 ? rest.slice(0, stop) : rest;
      answered = section.trim().length > 0;
    }
  }
  return { type, status, title: heading?.[1]?.trim() ?? "", answered };
}

function patchOf(p: Proposal): string {
  return (p.diff || p.latest_diff || "")
    .split("\n")
    .filter((line) => line.startsWith("+") || line.startsWith("-"))
    .slice(0, 3)
    .join("\n")
    .slice(0, 220);
}

/**
 * v0.13.0 Phase 1（2.2）：阅读器右侧「待处理」抽屉。
 * 数据：既有 note cards（NoteCard.evidence/drifted）、本机命题列表 + 笔记 front matter；
 * 点击笔记条目由父组件负责锚点滚动并闪烁，点击 AI 提案交给全局提案箱处理。
 */
export default function NoteDrawer({
  root,
  notes,
  onJumpAnchor,
  onOpenNote,
  onClose,
}: {
  root: string;
  notes: NoteCard[];
  onJumpAnchor: (anchor: string) => void;
  onOpenNote: (noteRel: string) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [metas, setMetas] = useState<Record<string, NoteMeta>>({});
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [proposalError, setProposalError] = useState<string | null>(null);

  useEffect(() => {
    let dead = false;
    const rels = Array.from(new Set(notes.map((n) => n.note_rel)));
    if (rels.length === 0) {
      setMetas({});
      return;
    }
    void (async () => {
      const next: Record<string, NoteMeta> = {};
      await Promise.all(
        rels.map(async (r) => {
          try {
            next[r] = parseNoteMeta(await projRead(root, r));
          } catch {
            /* 笔记在扫描后被移走：当作普通笔记，不阻塞抽屉 */
          }
        }),
      );
      if (!dead) setMetas(next);
    })();
    return () => {
      dead = true;
    };
  }, [notes, root]);

  useEffect(() => {
    let dead = false;
    const load = () => {
      listProposals(root)
        .then((xs) => {
          if (!dead) {
            setProposals(xs);
            setProposalError(null);
          }
        })
        .catch((e) => {
          if (!dead) setProposalError(e instanceof Error ? e.message : String(e));
        });
    };
    load();
    window.addEventListener("rf:proposals-changed", load);
    return () => {
      dead = true;
      window.removeEventListener("rf:proposals-changed", load);
    };
  }, [root]);

  const questions = useMemo(() => {
    const seen = new Map<string, NoteCard>();
    for (const c of notes) {
      const meta = metas[c.note_rel];
      if (meta?.type !== "question" || meta.answered) continue;
      const prev = seen.get(c.note_rel);
      if (!prev || (!prev.anchor && c.anchor)) seen.set(c.note_rel, c);
    }
    return Array.from(seen.values());
  }, [notes, metas]);
  const drifted = useMemo(() => notes.filter((c) => c.drifted), [notes]);
  const pending = useMemo(
    () => proposals.filter((p) => p.status === "pending" || p.status === "conflict"),
    [proposals],
  );

  const noteItem = (c: NoteCard, i: number, tag?: string) => {
    const meta = metas[c.note_rel];
    const typeLabel = TYPE_LABEL[meta?.type ?? ""] ?? "笔记";
    const title = meta?.title || c.note_rel.split("/").pop() || c.note_rel;
    return (
      <button
        key={`${tag ?? "n"}-${c.note_rel}-${i}`}
        className="note-drawer-item"
        onClick={() => {
          if (c.anchor) onJumpAnchor(c.anchor);
          else onOpenNote(c.note_rel);
        }}
        title={c.anchor ? "跳到原文位置并高亮" : "篇级引用：打开这篇笔记"}
      >
        <span className="note-drawer-item-head">
          <span className="note-drawer-kind">{typeLabel}</span>
          <span className="note-drawer-title">{title}</span>
        </span>
        <span className="note-drawer-meta">
          {c.anchor_label || (c.anchor ? c.anchor : "篇级引用（未指定位置）")}
          {c.drifted && <span className="note-drawer-badge is-warn">锚点漂移</span>}
          {meta?.type === "question" && !meta.answered && <span className="note-drawer-badge">待回答</span>}
        </span>
        <span
          className="note-drawer-excerpt"
          dangerouslySetInnerHTML={{ __html: renderMdHtml(c.excerpt) }}
        />
      </button>
    );
  };

  const proposalItem = (p: Proposal) => (
    <button
      key={`p-${p.id}`}
      className="note-drawer-item note-drawer-proposal"
      onClick={() => window.dispatchEvent(new Event("rf-open-proposals"))}
      title="打开 AI 提案箱审阅"
    >
      <span className="note-drawer-item-head">
        <span className="note-drawer-kind">AI 提案 · {p.kind}</span>
        <span className={`note-drawer-badge${p.status === "conflict" ? " is-warn" : ""}`}>
          {p.status === "conflict" ? "冲突" : "待审"}
        </span>
      </span>
      <span className="note-drawer-meta">{p.target_rel}</span>
      <span className="note-drawer-diff">{patchOf(p) || "（无行级差异预览）"}</span>
    </button>
  );

  const emptyText: Record<Filter, string> = {
    question:
      "还没有待回答的问题。新建 type: question 的笔记（「新建 → 问题」）后，它会出现在这里。",
    proposal: "没有待审 AI 提案。问 AI、自动链接或「证明体检」生成改动后，会先在这里等你审阅。",
    drift: "没有漂移的锚点。证据引文仍能在原文中匹配到时，这里保持为空。",
    all: "这篇论文还没有关联笔记或提案。选中正文段落可划线、加笔记或问 AI。",
  };

  const chips: { key: Filter; label: string; count: number }[] = [
    { key: "question", label: "待回答", count: questions.length },
    { key: "proposal", label: "待审提案", count: pending.length },
    { key: "drift", label: "锚点漂移", count: drifted.length },
    { key: "all", label: "全部", count: notes.length + pending.length },
  ];

  return (
    <aside className="note-drawer" role="dialog" aria-label="笔记与待处理抽屉">
      <div className="note-drawer-head">
        <strong>笔记抽屉</strong>
        <button className="note-drawer-close" onClick={onClose} aria-label="关闭笔记抽屉" title="关闭 (Esc)">
          ×
        </button>
      </div>
      <div className="note-drawer-chips" role="tablist" aria-label="笔记抽屉筛选">
        {chips.map((chip) => (
          <button
            key={chip.key}
            role="tab"
            aria-selected={filter === chip.key}
            className={`note-drawer-chip${filter === chip.key ? " is-on" : ""}`}
            onClick={() => setFilter(chip.key)}
          >
            {chip.label} {chip.count}
          </button>
        ))}
      </div>
      <div className="note-drawer-list">
        {proposalError && filter === "proposal" && (
          <div className="note-drawer-empty">读取提案失败：{proposalError}</div>
        )}
        {filter === "question" && questions.map((c, i) => noteItem(c, i, "q"))}
        {filter === "drift" && drifted.map((c, i) => noteItem(c, i, "d"))}
        {filter === "proposal" && pending.map(proposalItem)}
        {filter === "all" && (
          <>
            {pending.map(proposalItem)}
            {notes.map((c, i) => noteItem(c, i, "a"))}
          </>
        )}
        {filter !== "proposal" &&
          ((filter === "question" && questions.length === 0) ||
            (filter === "drift" && drifted.length === 0) ||
            (filter === "all" && notes.length === 0 && pending.length === 0)) && (
            <div className="note-drawer-empty">{emptyText[filter]}</div>
          )}
        {filter === "proposal" && pending.length === 0 && !proposalError && (
          <div className="note-drawer-empty">{emptyText.proposal}</div>
        )}
      </div>
    </aside>
  );
}
