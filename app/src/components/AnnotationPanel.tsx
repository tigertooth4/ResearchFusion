import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  addAnnotationComment,
  loadAnnotations,
  setAnnotationResolved,
  type AnnotationComment,
  type FusionQuote,
} from "../lib/fusion";

interface Props {
  root: string;
  rel: string;
  onClose: () => void;
  onChanged?: () => void;
  onInfo?: (message: string) => void;
  onError?: (message: string) => void;
  /** 返回 false 时说明原引用/锚点已不能在当前正文中恢复；null 表示当前视图无法判断。 */
  liveCheck?: (annotation: FusionQuote) => boolean | null;
}

function formatTime(value: string | undefined): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function commentsOf(annotation: FusionQuote): AnnotationComment[] {
  return annotation.thread?.comments ?? [];
}

/**
 * v0.14.0：批注线程面板。正文仍是只读的 quote/locator/anchor 引用；
 * 讨论、回复、解决状态全部写在同一份 `.rfhl.json`（可同步）sidecar 中。
 */
export default function AnnotationPanel({
  root,
  rel,
  onClose,
  onChanged,
  onInfo,
  onError,
  liveCheck,
}: Props) {
  const [items, setItems] = useState<FusionQuote[]>([]);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadAnnotations(root, rel)
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch((error) => {
        if (alive) onError?.(`读取批注失败：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [root, rel, onError]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const changedCount = useMemo(
    () => items.filter((item) => item.ok === false || liveCheck?.(item) === false).length,
    [items, liveCheck],
  );

  const reply = async (index: number) => {
    const text = (drafts[index] ?? "").trim();
    const target = items[index];
    if (!text || !target || busy !== null) return;
    setBusy(index);
    try {
      const updated = await addAnnotationComment(root, rel, target, text);
      if (!updated) throw new Error("sidecar 中找不到这条批注（可能已在外部修改）");
      setItems((cur) => cur.map((it, i) => (i === index ? updated : it)));
      setDrafts((cur) => ({ ...cur, [index]: "" }));
      onChanged?.();
      onInfo?.("已添加批注回复");
    } catch (error) {
      onError?.(`写入批注失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const toggleResolved = async (index: number) => {
    const target = items[index];
    if (!target || busy !== null) return;
    const next = target.thread?.status !== "resolved";
    setBusy(index);
    try {
      const updated = await setAnnotationResolved(root, rel, target, next);
      if (!updated) throw new Error("sidecar 中找不到这条批注");
      setItems((cur) => cur.map((it, i) => (i === index ? updated : it)));
      onChanged?.();
      onInfo?.(next ? "批注已解决" : "批注已重新打开");
    } catch (error) {
      onError?.(`更新批注状态失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  return createPortal(
    <div
      className="rf-ann-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="rf-ann-panel"
        role="dialog"
        aria-modal="true"
        aria-label="批注与讨论"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="rf-ann-head">
          <div>
            <h2>批注与讨论</h2>
            <p>
              {items.length} 条批注
              {changedCount > 0 ? ` · ${changedCount} 条原文已变化` : ""}
              <span className="rf-ann-rel">{rel}</span>
            </p>
          </div>
          <button type="button" className="btn-ghost rf-ann-close" onClick={onClose} aria-label="关闭批注">
            ×
          </button>
        </header>

        <div className="rf-ann-body">
          {loading && <p className="rf-ann-empty">读取批注中…</p>}
          {!loading && items.length === 0 && (
            <p className="rf-ann-empty">
              还没有批注。在正文里选中文字后使用「高亮」或「加笔记」，即可在这里开始讨论。
            </p>
          )}
          {!loading &&
            items.map((item, index) => {
              const changed = item.ok === false || liveCheck?.(item) === false;
              const resolved = item.thread?.status === "resolved";
              return (
                <article
                  key={item.id ?? `${item.locator?.textHash ?? item.quote}:${index}`}
                  className={`rf-ann-card${resolved ? " is-resolved" : ""}`}
                >
                  <div className="rf-ann-card-head">
                    <span className="rf-ann-color" style={{ background: item.color }} aria-hidden />
                    <span className="rf-ann-anchor">{item.anchor || "文本引用"}</span>
                    {changed && <span className="rf-ann-changed">原文已变化</span>}
                    {resolved && <span className="rf-ann-resolved">已解决</span>}
                    <span className="rf-ann-time">
                      {formatTime(item.thread?.updatedAt ?? item.thread?.createdAt)}
                    </span>
                    <button
                      type="button"
                      className="btn-ghost rf-ann-toggle"
                      disabled={busy !== null}
                      onClick={() => void toggleResolved(index)}
                    >
                      {resolved ? "重新打开" : "标记已解决"}
                    </button>
                  </div>
                  <blockquote className="rf-ann-quote" title={item.quote}>
                    {item.quote}
                  </blockquote>
                  <div className="rf-ann-thread">
                    {commentsOf(item).map((comment) => (
                      <div className="rf-ann-comment" key={comment.id}>
                        <div className="rf-ann-comment-meta">
                          <span>{comment.author === "ai" ? "AI" : "我"}</span>
                          <time>{formatTime(comment.createdAt)}</time>
                        </div>
                        <p>{comment.text}</p>
                      </div>
                    ))}
                    {commentsOf(item).length === 0 && (
                      <p className="rf-ann-no-comment">这条高亮还没有讨论。写第一条批注，或者把它标记为已解决。</p>
                    )}
                  </div>
                  <div className="rf-ann-reply">
                    <textarea
                      aria-label={`回复批注：${item.quote.slice(0, 30)}`}
                      placeholder="写讨论、疑问或后续想法…"
                      rows={2}
                      value={drafts[index] ?? ""}
                      disabled={busy !== null}
                      onChange={(event) => setDrafts((cur) => ({ ...cur, [index]: event.target.value }))}
                      onKeyDown={(event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                          event.preventDefault();
                          void reply(index);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn-primary rf-ann-send"
                      disabled={busy !== null || !(drafts[index] ?? "").trim()}
                      onClick={() => void reply(index)}
                    >
                      {busy === index ? "写入中…" : "回复"}
                    </button>
                  </div>
                </article>
              );
            })}
        </div>
      </section>
    </div>,
    document.body,
  );
}
