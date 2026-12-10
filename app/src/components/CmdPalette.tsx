import { useEffect, useMemo, useRef, useState } from "react";
import { projList } from "../lib/bridge";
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
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // 打开时加载项目文件清单并复位（选择器模式下不加载文件）
  useEffect(() => {
    if (!open) return;
    setQ("");
    setIdx(0);
    setFiles([]);
    inputRef.current?.focus();
    if (root && !picker) {
      let dead = false;
      projList(root).then((tree) => {
        if (!dead) setFiles(flatten(tree, "", []));
      });
      return () => {
        dead = true;
      };
    }
  }, [open, root, picker]);

  const matchedCmds = useMemo(
    () => (q.trim() ? commands.filter((c) => fuzzyMatch(q.trim(), c.label)) : commands),
    [q, commands],
  );
  const matchedFiles = useMemo(
    () => (q.trim() ? files.filter((f) => fuzzyMatch(q.trim(), f)) : files).slice(0, 50),
    [q, files],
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
  const total = picker ? matchedPicker.length : matchedCmds.length + matchedFiles.length;

  useEffect(() => {
    setIdx(0);
  }, [q]);

  if (!open) return null;

  const pick = (i: number) => {
    if (picker) {
      const it = matchedPicker[i];
      if (it) {
        onClose();
        it.run();
      }
      return;
    }
    if (i < matchedCmds.length) {
      onClose();
      matchedCmds[i].run();
    } else {
      const f = matchedFiles[i - matchedCmds.length];
      if (f) {
        onClose();
        onOpenFile(f);
      }
    }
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
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(idx);
    }
  };

  let row = -1;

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
          placeholder="输入以过滤：命令 或 文件路径（↑↓ 选择，回车执行）"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
        />
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {picker && (
            <>
              <p className="px-3 pb-0.5 pt-1 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                {picker.title}
              </p>
              {matchedPicker.map((it) => {
                row += 1;
                const i = row;
                return (
                  <button
                    key={it.id}
                    className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px]"
                    style={{
                      background: i === idx ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "transparent",
                      color: "var(--ink)",
                    }}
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
          {!picker && matchedCmds.length > 0 && (
            <p className="px-3 pb-0.5 pt-1 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
              命令
            </p>
          )}
          {matchedCmds.map((c) => {
            row += 1;
            const i = row;
            return (
              <button
                key={c.id}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px]"
                style={{
                  background: i === idx ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "transparent",
                  color: "var(--ink)",
                }}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
              >
                <span>{c.label}</span>
                {c.hint && <span className="text-[11px]" style={{ color: "var(--ink-secondary)" }}>{c.hint}</span>}
              </button>
            );
          })}
          {matchedFiles.length > 0 && (
            <p className="px-3 pb-0.5 pt-1 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
              文件
            </p>
          )}
          {matchedFiles.map((f) => {
            row += 1;
            const i = row;
            return (
              <button
                key={f}
                className="block w-full truncate px-3 py-1.5 text-left font-mono text-[12px]"
                style={{
                  background: i === idx ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "transparent",
                  color: "var(--ink)",
                }}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
              >
                {f}
              </button>
            );
          })}
          {total === 0 && (
            <p className="px-3 py-4 text-center text-[12px]" style={{ color: "var(--ink-secondary)" }}>
              无匹配项
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
