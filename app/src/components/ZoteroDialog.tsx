import { useCallback, useEffect, useState } from "react";
import { isTauri, pickFolder, zoteroImport, zoteroList, zoteroPullAnnotations } from "../lib/bridge";
import type { ImportResult, Preferences, ProjectMeta, ZoteroItem } from "../lib/types";

interface Props {
  project: ProjectMeta;
  prefs: Preferences;
  onSavePrefs: (p: Preferences) => void;
  /** 导入成功后：刷新树并打开 paper.md */
  onImported: (r: ImportResult) => void;
  onError: (msg: string) => void;
  /** 轻量成功提示（不关闭对话框），如标注已更新 */
  onSaved?: (msg: string) => void;
  /** 操作成功后刷新目录树（不关闭对话框） */
  onTreeChange?: () => void;
  onClose: () => void;
}

/** 阶段 2：Zotero 文献一键导入——读本地 zotero.sqlite，
    把 PDF + entry.bib + paper.md 骨架落进 literature/<slug>/，
    并回写 project.md 参考文献声明区。（PDF→MD 全文转换由后续管线完成） */
export default function ZoteroDialog({ project, prefs, onSavePrefs, onImported, onError, onSaved, onTreeChange, onClose }: Props) {
  const [dir, setDir] = useState(prefs.zoteroDir);
  const [items, setItems] = useState<ZoteroItem[] | null>(null);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  /** 列表加载错误（内联显示，不再只依赖背后横幅） */
  const [loadErr, setLoadErr] = useState<string | null>(null);
  /** 上次成功读取的时间戳（刷新失败后也保留，便于判断列表新旧） */
  const [loadedAt, setLoadedAt] = useState<string | null>(null);

  // 默认目录：设置里的 zoteroDir，否则 ~/Zotero
  useEffect(() => {
    if (dir || !isTauri) return;
    import("@tauri-apps/api/path")
      .then(({ homeDir }) => homeDir())
      .then((h) => setDir(`${h}/Zotero`))
      .catch(() => setDir("~/Zotero"));
  }, [dir]);

  const load = useCallback(
    async (d: string) => {
      if (!d.trim()) return;
      setLoading(true);
      setLoadErr(null);
      try {
        const list = await zoteroList(d.trim());
        setItems(list);
        setLoadedAt(new Date().toLocaleTimeString());
        onSavePrefs({ ...prefs, zoteroDir: d.trim() });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setLoadErr(msg);
        onError(`读取 Zotero 失败：${msg}`);
        // 失败时保留旧列表（若有），避免一次失败把已有结果清空
        setItems((prev) => prev ?? []);
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 打开即自动加载
  useEffect(() => {
    if (dir) void load(dir);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const chooseDir = async () => {
    const p = await pickFolder();
    if (p) {
      setDir(p);
      void load(p);
    }
  };

  const doImport = async (it: ZoteroItem) => {
    setImporting(it.key);
    try {
      const r = await zoteroImport(project.root, dir.trim(), it.key);
      onImported(r);
    } catch (e) {
      onError(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setImporting(null);
    }
  };

  /** 对已导入的条目一键重拉 Zotero 标注（annotations.md 原地刷新） */
  const doPullAnnotations = async (it: ZoteroItem) => {
    setImporting(it.key);
    try {
      const r = await zoteroPullAnnotations(project.root, dir.trim(), it.key);
      onSaved?.(`标注已更新：${r}`);
      onTreeChange?.();
    } catch (e) {
      onError(`拉取标注失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setImporting(null);
    }
  };

  const kw = filter.trim().toLowerCase();
  const matched = (items ?? []).filter(
    (it) =>
      !kw ||
      it.title.toLowerCase().includes(kw) ||
      it.creators.toLowerCase().includes(kw) ||
      it.year.includes(kw),
  );
  // 全库可能上万条：DOM 只渲染前 200 条（滚动即过滤），避免卡顿
  const RENDER_CAP = 200;
  const shown = matched.slice(0, RENDER_CAP);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onClick={onClose}
    >
      <div
        className="card flex max-h-[82vh] w-[640px] flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="从 Zotero 导入文献"
      >
        <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: "var(--hairline)" }}>
          <h2 className="text-[15px] font-semibold">从 Zotero 导入文献</h2>
          <button className="btn-ghost px-2 py-0.5 text-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="space-y-2 border-b p-3" style={{ borderColor: "var(--hairline)" }}>
          <div className="flex items-center gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1.5 font-mono text-[12px] outline-none"
              style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
              value={dir}
              placeholder="Zotero 数据目录（含 zotero.sqlite）"
              onChange={(e) => setDir(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void load(dir)}
            />
            <button className="btn-ghost border px-2 py-1.5 text-xs" style={{ borderColor: "var(--hairline)" }} onClick={() => void chooseDir()}>
              浏览…
            </button>
            <button className="btn-primary px-3 py-1.5 text-xs" onClick={() => void load(dir)} disabled={loading}>
              {loading ? "读取中…" : "刷新"}
            </button>
          </div>
          <input
            className="w-full rounded-md border bg-transparent px-2 py-1.5 text-[13px] outline-none"
            style={{ borderColor: "var(--hairline)", color: "var(--ink)" }}
            placeholder="按标题 / 作者 / 年份过滤…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        {loadErr && (
          <div
            className="mx-3 mb-2 rounded-md border px-3 py-2 text-[12px]"
            style={{ borderColor: "var(--accent)", color: "var(--ink)", background: "color-mix(in srgb, var(--accent) 10%, transparent)" }}
            role="alert"
          >
            读取失败：{loadErr}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {items === null && (
            <p className="px-2 py-6 text-center text-xs" style={{ color: "var(--ink-secondary)" }}>
              {loading ? "正在读取 Zotero 数据库…" : "点击「刷新」读取文献列表"}
            </p>
          )}
          {items !== null && shown.length === 0 && (
            <div className="px-2 py-6 text-center">
              <p className="text-xs" style={{ color: "var(--ink-secondary)" }}>
                {items.length === 0 ? "没有读到文献条目" : "没有匹配的文献"}
              </p>
              {items.length === 0 && !loadErr && (
                <p className="mt-1 text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  检查：该目录下是否存在 zotero.sqlite？Zotero 是否刚在该库中录入过文献？
                </p>
              )}
            </div>
          )}
          {matched.length > RENDER_CAP && (
            <p className="px-2 py-1.5 text-center text-[11px]" style={{ color: "var(--ink-secondary)" }}>
              匹配 {matched.length} 条，仅显示前 {RENDER_CAP} 条——继续输入关键词可缩小范围
            </p>
          )}
          {shown.map((it) => (
            <div
              key={it.key}
              className="flex items-center gap-2 rounded-lg px-2 py-2"
              style={{ borderBottom: "1px solid var(--hairline)" }}
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px]" style={{ color: "var(--ink)" }}>
                  {it.title}
                </p>
                <p className="mt-0.5 truncate text-[11px]" style={{ color: "var(--ink-secondary)" }}>
                  {it.creators || "（无作者）"} {it.year && `· ${it.year}`} · {it.itemType}
                </p>
              </div>
              {it.pdfKey ? (
                <span className="shrink-0 rounded border px-1.5 py-0.5 text-[10px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}>
                  PDF
                </span>
              ) : (
                <span className="shrink-0 text-[10px]" style={{ color: "var(--ink-secondary)" }}>
                  无 PDF
                </span>
              )}
              <button
                className="btn-ghost shrink-0 border px-2 py-1 text-[11px] disabled:opacity-50"
                style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
                disabled={importing !== null}
                title="对该条目重拉 Zotero 标注（需已导入到 literature/）"
                onClick={() => void doPullAnnotations(it)}
              >
                {importing === it.key ? "…" : "标注"}
              </button>
              <button
                className="btn-primary shrink-0 px-3 py-1 text-xs disabled:opacity-50"
                disabled={importing !== null}
                onClick={() => void doImport(it)}
              >
                {importing === it.key ? "导入中…" : "导入"}
              </button>
            </div>
          ))}
        </div>

        <p className="border-t px-4 py-2 text-[11px]" style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}>
          导入到 <code>literature/作者年份/</code>：PDF 按引用名命名（v0.10.60 起 <code>&lt;slug&gt;.pdf</code>，转换产物 <code>&lt;slug&gt;.md</code> 同名）+ entry.bib + <code>&lt;slug&gt;-fusion.md</code> 融合稿骨架 + annotations.md（Zotero 标注，随导入自动拉取），并在 project.md 参考文献声明区追加 @短标签。行内「标注」可对已导入条目重拉标注；全文 PDF→MD 转换由阶段 2 管线完成。
          {items !== null && (
            <span className="ml-2">
              共 {items.length} 条{loadedAt ? ` · 读取于 ${loadedAt}` : ""}
              {kw ? ` · 匹配 ${matched.length} 条` : ""}
            </span>
          )}
        </p>
      </div>
    </div>
  );
}
