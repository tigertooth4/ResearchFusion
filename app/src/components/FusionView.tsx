import { useEffect, useMemo, useRef } from "react";
import { hydrateImages, renderMdHtml } from "../lib/markdownRender";
import { citeKeyOfRel } from "../lib/citeKey";
import { splitFrontMatter } from "../lib/frontMatter";
import type { FusionNote } from "../lib/types";
import FrontMatterEditor from "./FrontMatterEditor";

/** 与 EditorPane 同款的 @引用气泡正则（渲染文献/笔记正文时高亮） */
const MENTION_RE = /(^|[^A-Za-z0-9@])@([A-Za-z0-9][A-Za-z0-9_-]*)(\uff08[^\uff09]*\uff09)?/g;

function renderMd(md: string): string {
  const html = renderMdHtml(md);
  return html.replace(
    MENTION_RE,
    (_all, pre: string, slug: string, label: string) =>
      `${pre}<span class="md-mention">@${slug}${label ?? ""}</span>`,
  );
}

interface PageSeg {
  page: number;
  md: string;
}

/** 按 MinerU 页锚点注释切分转存稿 */
function splitPages(text: string): PageSeg[] {
  const re = /<!--\s*page\s+(\d+)\s+of\s+(\d+)\s*-->/g;
  const segs: PageSeg[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) segs.push({ page: 0, md: text.slice(last, m.index) });
    segs.push({ page: Number(m[1]), md: "" });
    last = re.lastIndex;
  }
  if (last < text.length) segs.push({ page: 0, md: text.slice(last) });
  // 每个锚点行归并进前一个内容段
  const out: PageSeg[] = [];
  for (const s of segs) {
    if (s.page === 0) {
      const prev = out[out.length - 1];
      if (prev) prev.md += s.md;
      else if (s.md.trim()) out.push({ page: 0, md: s.md });
    } else {
      out.push({ page: s.page, md: "" });
    }
  }
  return out.filter((s) => s.md.trim() || s.page > 0);
}

interface Props {
  text: string;
  notes: FusionNote[];
  onOpenNote: (rel: string) => void;
  /** 项目根（图片注水为 data URL 用） */
  root: string;
  /** 文献转存稿的项目相对路径（原文图片相对它解析；笔记图片相对各自笔记路径） */
  baseRel: string;
  onChange: (markdown: string) => void;
}

/** 融合视图：文献原文按页分块渲染，我的笔记按 [[p.N]] 锚点插到对应页 */
export default function FusionView({ text, notes, onOpenNote, root, baseRel, onChange }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pages = useMemo(() => splitPages(splitFrontMatter(text).body), [text]);

  // 原文块图片：相对 baseRel 注水
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let dead = false;
    void hydrateImages(host, root, baseRel).then(() => dead);
    return () => {
      dead = true;
    };
  }, [root, baseRel, pages]);

  // 笔记块图片：相对各笔记 rel 注水（notes 在 literature/<slug>/notes/ 下）
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let dead = false;
    host.querySelectorAll<HTMLElement>("[data-note-rel]").forEach((card) => {
      const rel = card.getAttribute("data-note-rel") ?? "";
      void hydrateImages(card, root, rel).then(() => dead);
    });
    return () => {
      dead = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, pages, notes]);
  const byPage = useMemo(() => {
    const map = new Map<number, { rel: string; anchor: (typeof notes)[0]["anchors"][0] }[]>();
    const loose: FusionNote[] = [];
    for (const n of notes) {
      if (n.anchors.length === 0) {
        loose.push(n);
        continue;
      }
      for (const a of n.anchors) {
        const arr = map.get(a.page) ?? [];
        arr.push({ rel: n.rel, anchor: a });
        map.set(a.page, arr);
      }
    }
    return { map, loose };
  }, [notes]);

  const totalAnchored = notes.reduce((s, n) => s + n.anchors.length, 0);

  return (
    <div className="fusion-view" ref={hostRef}>
      <div className="fusion-head">
        融合视图 · 原文 <span className="fusion-badge fusion-badge-src">转存稿</span> 与
        我的笔记 <span className="fusion-badge fusion-badge-note">notes/</span> 按页锚点
        <span className="fusion-badge">[[p.N]]</span> 合并呈现，两侧源文件各自独立保存
      </div>

      <FrontMatterEditor markdown={text} citeKey={citeKeyOfRel(baseRel)} onChange={onChange} />

      {byPage.loose.length > 0 && (
        <div className="fusion-loose">
          <div className="fusion-loose-title">篇级相关笔记（未指定页码）</div>
          {byPage.loose.map((n) => (
            <button key={n.rel} className="fusion-chip" onClick={() => onOpenNote(n.rel)}>
              📓 {n.rel}
            </button>
          ))}
        </div>
      )}

      {totalAnchored === 0 && byPage.loose.length === 0 && (
        <div className="fusion-empty">
          还没有笔记锚定到本文。在 notes/ 的笔记里写上 <code>@本文slug</code> 和{" "}
          <code>[[p.页码]]</code>（如 <code>[[p.12 §3.5]]</code>），它们就会出现在对应页旁边。
        </div>
      )}

      {pages.map((seg, i) => {
        const anchored = seg.page > 0 ? (byPage.map.get(seg.page) ?? []) : [];
        return (
          <section key={i} className="fusion-page">
            {seg.page > 0 && (
              <div className="fusion-page-head">
                <span className="fusion-page-no">第 {seg.page} 页</span>
                {anchored.length > 0 && (
                  <span className="fusion-page-count">{anchored.length} 条笔记锚定此处</span>
                )}
              </div>
            )}
            {seg.md.trim() && (
              <div
                className="fusion-body md-preview"
                dangerouslySetInnerHTML={{ __html: renderMd(seg.md) }}
              />
            )}
            {anchored.map((a, j) => (
              <article key={`${a.rel}-${j}`} className="fusion-note" data-note-rel={a.rel}>
                <header className="fusion-note-head">
                  <span className="fusion-badge fusion-badge-note">我的笔记</span>
                  <button className="fusion-note-rel" onClick={() => onOpenNote(a.rel)}>
                    📓 {a.rel}
                  </button>
                  <span className="fusion-note-pos">
                    {a.anchor.pos ? `p.${seg.page} §${a.anchor.pos}` : `p.${seg.page}`}
                  </span>
                </header>
                <div
                  className="fusion-note-body md-preview"
                  dangerouslySetInnerHTML={{ __html: renderMd(a.anchor.excerpt) }}
                />
              </article>
            ))}
          </section>
        );
      })}

      {[...byPage.map.entries()]
        .filter(([page]) => !pages.some((s) => s.page === page))
        .map(([page, anchored]) => (
        <section key={`extra-${page}`} className="fusion-page">
          <div className="fusion-page-head">
            <span className="fusion-page-no">第 {page} 页</span>
            <span className="fusion-page-head-missing">（原文此页无内容块）</span>
            <span className="fusion-page-count">{anchored.length} 条笔记锚定此处</span>
          </div>
          {anchored.map((a, j) => (
            <article key={`${a.rel}-${j}`} className="fusion-note">
              <header className="fusion-note-head">
                <span className="fusion-badge fusion-badge-note">我的笔记</span>
                <button className="fusion-note-rel" onClick={() => onOpenNote(a.rel)}>
                  📓 {a.rel}
                </button>
                <span className="fusion-note-pos">
                  {a.anchor.pos ? `p.${page} §${a.anchor.pos}` : `p.${page}`}
                </span>
              </header>
              <div
                className="fusion-note-body md-preview"
                dangerouslySetInnerHTML={{ __html: renderMd(a.anchor.excerpt) }}
              />
            </article>
          ))}
        </section>
        ))}
    </div>
  );
}
