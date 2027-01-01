import { useEffect, useMemo, useRef, useState } from "react";
import { indexSearch, projList, projRead } from "../lib/bridge";
import { loadFavs } from "../lib/favorites";
import { loadRecentFiles } from "../lib/recentFiles";
import type { FsItem } from "../lib/types";

interface Command {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 当前项目根；null 时只显示全局命令 */
  root: string | null;
  onOpenFile: (rel: string) => void;
  commands: Command[];
  /**
   * v0.11.72：选择器模式（块引用插入等）——设置后不再加载文件清单，
   * 列表改为这些条目（label 模糊过滤），分区标题用 picker.title
   */
  picker?: { title: string; items: Command[] } | null;
}

function flatten(items: FsItem[], prefix: string, out: string[]): string[] {
  for (const it of items) {
    const rel = prefix ? `${prefix}/${it.name}` : it.name;
    if (it.kind === "dir") flatten(it.children ?? [], rel, out);
    else out.push(rel);
  }
  return out;
}

/** 子序列模糊匹配：query 的每个字符按序出现在 target 中即命中 */
function fuzzyMatch(query: string, target: string): boolean {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  let i = 0;
  for (let j = 0; j < t.length && i < q.length; j++) {
    if (t[j] === q[i]) i++;
  }
  return i === q.length;
}

export default function CmdPalette({ open, onClose, root, onOpenFile, commands, picker }: Props) {
  const [q, setQ] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [pinned, setPinned] = useState<string[]>([]);
  const [contentHits, setContentHits] = useState<{ rel: string; snippet: string }[]>([]);
  const [searching, setSearching] = useState(false);
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // 打开时加载项目文件清单并复位（选择器模式下不加载文件）
  useEffect(() => {
    if (!open) return;
    setQ("");
    setIdx(0);
    setFiles([]);
    setRecent([]);
    setPinned([]);
    setContentHits([]);
    setSearching(false);
    inputRef.current?.focus();
    if (root && !picker) {
      let dead = false;
      projList(root).then((tree) => {
        if (dead) return;
        const list = flatten(tree, "", []);
        setFiles(list);
        const all = new Set(list);
        setRecent(loadRecentFiles().filter((f) => f.root === root && all.has(f.rel)).map((f) => f.rel));
        setPinned((loadFavs()[root] ?? []).filter((f) => all.has(f)));
      });
      return () => {
        dead = true;
      };
    }
  }, [open, root, picker]);

  // 首轮先用项目内全文索引（FTS5）；演示模式或索引无结果时回退为小范围本地检索。
  useEffect(() => {
    const term = q.trim();
    if (!open || picker || !root || !term) {
      setContentHits([]);
      setSearching(false);
      return;
    }
    let dead = false;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      let hits: { rel: string; snippet: string }[] = [];
      try {
        hits = await indexSearch(root, term, 12);
        if (hits.length === 0) {
          const candidates = files.filter((f) => /\.md$/i.test(f)).slice(0, 60);
          const local = await Promise.all(candidates.map(async (rel) => {
            try {
              const text = await projRead(root, rel);
              const low = text.toLowerCase();
              const at = low.indexOf(term.toLowerCase());
              if (at < 0) return null;
              const start = Math.max(0, at - 60);
              const end = Math.min(text.length, at + term.length + 100);
              const flat = text.slice(start, end).replace(/\s+/g, " ").trim().slice(0, 220);
              return { rel, snippet: flat };
            } catch {
              return null;
            }
          }));
          hits = local.filter((x): x is { rel: string; snippet: string } => x !== null).slice(0, 12);
        }
      } catch {
        hits = [];
      }
      if (!dead) {
        setContentHits(hits);
        setSearching(false);
      }
    }, 160);
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [open, root, picker, q, files]);

  const term = q.trim();
  const matchedCmds = useMemo(
    () => (term ? commands.filter((c) => fuzzyMatch(term, c.label)) : commands),
    [term, commands],
  );
  const pinnedShown = useMemo(
    () => (term ? pinned.filter((f) => fuzzyMatch(term, f)) : pinned.slice(0, 8)),
    [term, pinned],
  );
  const recentShown = useMemo(
    () => (term ? recent.filter((f) => fuzzyMatch(term, f)) : recent).filter((f) => !pinnedShown.includes(f)),
    [term, recent, pinnedShown],
  );
  const shownCore = useMemo(() => new Set([...pinnedShown, ...recentShown]), [pinnedShown, recentShown]);
  const matchedFiles = useMemo(
    () => (term ? files.filter((f) => fuzzyMatch(term, f)) : files).filter((f) => !shownCore.has(f)).slice(0, 50),
    [term, files, shownCore],
  );
  const shownFiles = useMemo(() => new Set(matchedFiles), [matchedFiles]);
  const matchedContent = useMemo(
    () => contentHits.filter((h) => !shownFiles.has(h.rel)).slice(0, 12),
    [contentHits, shownFiles],
  );
  const matchedPicker = useMemo(
    () =>
      picker
        ? q.trim()
          ? picker.items.filter((it) => fuzzyMatch(q.trim(), it.label))
          : picker.items
        : [],
    [q, picker],
  );

  // Flat runnable rows in the exact visual order (for keyboard navigation).
  const flat = useMemo<(() => void)[]>(() => {
    if (picker) return matchedPicker.map((it) => it.run);
    const out: (() => void)[] = [];
    for (const c of matchedCmds) out.push(c.run);
    for (const f of pinnedShown) out.push(() => onOpenFile(f));
    for (const f of recentShown) out.push(() => onOpenFile(f));
    for (const f of matchedFiles) out.push(() => onOpenFile(f));
    for (const h of matchedContent) out.push(() => onOpenFile(h.rel));
    return out;
  }, [picker, matchedPicker, matchedCmds, pinnedShown, recentShown, matchedFiles, matchedContent, onOpenFile]);
  const total = flat.length;

  useEffect(() => {
    setIdx(0);
  }, [q]);

  useEffect(() => {
    setIdx((i) => (total === 0 ? 0 : Math.min(i, total - 1)));
  }, [total]);

  if (!open) return null;

  const pick = (i: number) => {
    const run = flat[i];
    if (!run) return;
    onClose();
    run();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setIdx((i) => Math.min(i + 1, total - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === "PageDown") {
      e.preventDefault();
      setIdx((i) => Math.min(i + 8, total - 1));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      setIdx((i) => Math.max(i - 8, 0));
    } else if (e.key === "Home") {
      e.preventDefault();
      setIdx(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setIdx(Math.max(total - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(idx);
    }
  };

  let row = -1;
  const rowStyle = (i: number) => ({
    background: i === idx ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "transparent",
    color: "var(--ink)",
  });
  const sectionLabel = (text: string, key: string) => (
    <p key={key} className="px-3 pb-0.5 pt-1 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
      {text}
    </p>
  );
  const fileRow = (f: string, prefix = "", mono = true) => {
    row += 1;
    const i = row;
    return (
      <button
        key={`${prefix}:${f}`}
        data-palette-row="file"
        className="block w-full truncate px-3 py-1.5 text-left text-[12px]"
        style={{ ...rowStyle(i), fontFamily: mono ? "monospace" : undefined }}
        onMouseEnter={() => setIdx(i)}
        onClick={() => pick(i)}
      >
        {prefix}{f}
      </button>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[18vh]"
      style={{ background: "rgba(0,0,0,0.3)" }}
      onMouseDown={onClose}
    >
      <div
        className="card flex max-h-[60vh] w-[520px] flex-col"
        role="dialog"
        aria-label="命令面板"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="border-b bg-transparent px-4 py-3 text-[14px] outline-none"
          style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
          placeholder="搜索文件、标题、全文或命令（↑↓ / PgUp PgDn，回车打开）"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
        />
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {picker && (
            <>
              {sectionLabel(picker.title, "picker")}
              {matchedPicker.map((it) => {
                row += 1;
                const i = row;
                return (
                  <button
                    key={it.id}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px]"
                    style={rowStyle(i)}
                    onMouseEnter={() => setIdx(i)}
                    onClick={() => pick(i)}
                  >
                    <span>{it.label}</span>
                    {it.hint && <span className="ml-3 truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>{it.hint}</span>}
                  </button>
                );
              })}
            </>
          )}
          {!picker && matchedCmds.length > 0 && sectionLabel("命令", "cmds")}
          {!picker && matchedCmds.map((c) => {
            row += 1;
            const i = row;
            return (
              <button
                key={c.id}
                data-palette-row="command"
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px]"
                style={rowStyle(i)}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
              >
                <span>{c.label}</span>
                {c.hint && <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>{c.hint}</span>}
              </button>
            );
          })}
          {!picker && pinnedShown.length > 0 && sectionLabel("收藏", "pinned")}
          {!picker && pinnedShown.map((f) => fileRow(f, "★ "))}
          {!picker && recentShown.length > 0 && sectionLabel("最近", "recent")}
          {!picker && recentShown.map((f) => fileRow(f, "↺ "))}
          {!picker && matchedFiles.length > 0 && sectionLabel("文件", "files")}
          {!picker && matchedFiles.map((f) => fileRow(f))}
          {!picker && term && matchedContent.length > 0 && sectionLabel("全文", "content")}
          {!picker && matchedContent.map((h) => {
            row += 1;
            const i = row;
            return (
              <button
                key={`hit:${h.rel}`}
                data-palette-row="content"
                className="block w-full px-3 py-1.5 text-left"
                style={rowStyle(i)}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
              >
                <span className="block truncate font-mono text-[11px]" style={{ color: "var(--ink)" }}>{h.rel}</span>
                <span className="mt-0.5 block truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  {h.snippet.replace(/[⟦⟧]/g, "")}
                </span>
              </button>
            );
          })}
          {!picker && term && searching && total === 0 && (
            <p className="px-3 py-4 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>正在搜索全文…</p>
          )}
          {total === 0 && !searching && (
            <p className="px-3 py-4 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>无匹配项</p>
          )}
        </div>
        <div className="border-t px-3 py-1.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-tertiary)" }}>
          {total > 0 ? `${idx + 1} / ${total} · ` : ""}↑↓ 移动 · Enter 打开 · Esc 关闭
        </div>
      </div>
    </div>
  );
}
