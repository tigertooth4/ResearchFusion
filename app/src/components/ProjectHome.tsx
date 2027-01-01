import { useEffect, useMemo, useState } from "react";
import { coverDataUrl, projList, projRead } from "../lib/bridge";
import { splitFrontMatter } from "../lib/frontMatter";
import { renderMdThumb } from "../lib/markdownRender";
import { tablerName } from "../lib/projectAppearance";
import type { FsItem, ProjectMeta } from "../lib/types";
import TablerIcon from "./TablerIcon";

interface ProjectHomeProps {
  root: string;
  project: ProjectMeta;
  refreshTree: number;
  onOpenFile: (rel: string) => void;
  onOpenGallery: (rel: string) => void;
  onOpenPalette: () => void;
  onEditAppearance?: (tab: "icon" | "cover") => void;
  onError: (message: string) => void;
}

type HomeView = "cards" | "list";
type HomeSort = "manual" | "recent" | "name" | "count";

interface PreviewDoc {
  rel: string;
  title: string;
  html: string;
}

const HOME_PREF_PREFIX = "researchfusion.projectHome.";
const HOME_PREF_VIEW = `${HOME_PREF_PREFIX}view`;
const HOME_PREF_SORT = `${HOME_PREF_PREFIX}sort`;

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return allowed.includes(value as T) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* localStorage can be unavailable in privacy-restricted webviews */
  }
}

function collectMarkdown(item: FsItem, out: FsItem[] = []): FsItem[] {
  if (item.kind === "file") {
    if (/\.md$/i.test(item.name)) out.push(item);
    return out;
  }
  for (const child of item.children ?? []) collectMarkdown(child, out);
  return out;
}

function latestModified(item: FsItem): number {
  let latest = item.modifiedAt ?? 0;
  for (const child of item.children ?? []) latest = Math.max(latest, latestModified(child));
  return latest;
}

function shortDate(seconds?: number): string {
  if (!seconds) return "—";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function stripMarkdownTitle(text: string): string {
  return text
    .replace(/[`*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function makePreview(markdown: string, fallbackTitle: string): { title: string; html: string } {
  const fm = splitFrontMatter(markdown);
  const titleField = fm.fields.find((field) => field.key.toLowerCase() === "title")?.value;
  const titleFromField = typeof titleField === "string" ? stripMarkdownTitle(titleField) : "";
  const heading = fm.body.match(/^#\s+(.+)$/m)?.[1] ?? "";
  const title = titleFromField || stripMarkdownTitle(heading) || stripMarkdownTitle(fallbackTitle.replace(/\.md$/i, ""));
  let html = "";
  try {
    html = renderMdThumb(fm.body, 1800);
  } catch {
    html = "";
  }
  return { title: title || "未命名文档", html };
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2Z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="m16 16 4 4" />
    </svg>
  );
}

function CardsIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.5"} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1" />
    </svg>
  );
}

function ListIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth={active ? "1.9" : "1.5"} strokeLinecap="round" aria-hidden>
      <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
    </svg>
  );
}

export default function ProjectHome({
  root,
  project,
  refreshTree,
  onOpenFile,
  onOpenGallery,
  onOpenPalette,
  onEditAppearance,
  onError,
}: ProjectHomeProps) {
  const prefView = `${HOME_PREF_VIEW}.${root}`;
  const prefSort = `${HOME_PREF_SORT}.${root}`;
  const [view, setViewState] = useState<HomeView>(() => readPref(prefView, ["cards", "list"] as const, "cards"));
  const [sort, setSortState] = useState<HomeSort>(() => readPref(prefSort, ["manual", "recent", "name", "count"] as const, "manual"));
  const [tree, setTree] = useState<FsItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [previews, setPreviews] = useState<Record<string, PreviewDoc[]>>({});
  const [previewsLoading, setPreviewsLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [cover, setCover] = useState<string | null>(null);

  const setView = (next: HomeView) => {
    setViewState(next);
    writePref(prefView, next);
  };
  const setSort = (next: HomeSort) => {
    setSortState(next);
    writePref(prefSort, next);
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLocalError(null);
    void projList(root, false)
      .then((items) => {
        if (!alive) return;
        setTree(items);
      })
      .catch((error) => {
        if (!alive) return;
        const message = error instanceof Error ? error.message : String(error);
        setLocalError(`读取项目目录失败：${message}`);
        onError(`读取项目目录失败：${message}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [root, refreshTree, onError]);

  useEffect(() => {
    let alive = true;
    void coverDataUrl(root)
      .then((url) => {
        if (alive) setCover(url);
      })
      .catch(() => {
        if (alive) setCover(null);
      });
    return () => {
      alive = false;
    };
  }, [root, refreshTree]);

  const folders = useMemo(() => tree.filter((item) => item.kind === "dir"), [tree]);
  const files = useMemo(() => tree.filter((item) => item.kind === "file"), [tree]);

  const orderedFolders = useMemo(() => {
    const items = [...folders];
    if (sort === "name") return items.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
    if (sort === "count") return items.sort((a, b) => (b.children?.length ?? 0) - (a.children?.length ?? 0));
    if (sort === "recent") return items.sort((a, b) => latestModified(b) - latestModified(a));
    return items;
  }, [folders, sort]);

  useEffect(() => {
    let alive = true;
    setPreviewsLoading(true);
    const jobs = folders.map(async (folder) => {
      const docs = collectMarkdown(folder)
        .sort((a, b) => (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0))
        .slice(0, 3);
      const rows = await Promise.all(
        docs.map(async (doc) => {
          try {
            const text = await projRead(root, doc.rel);
            const preview = makePreview(text, doc.name);
            return { rel: doc.rel, title: preview.title, html: preview.html } satisfies PreviewDoc;
          } catch {
            return { rel: doc.rel, title: doc.name.replace(/\.md$/i, ""), html: "" } satisfies PreviewDoc;
          }
        }),
      );
      return [folder.rel, rows] as const;
    });
    void Promise.all(jobs)
      .then((rows) => {
        if (alive) setPreviews(Object.fromEntries(rows));
      })
      .finally(() => {
        if (alive) setPreviewsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [root, folders]);

  const totalItems = folders.reduce((sum, item) => sum + (item.children?.length ?? 0), 0) + files.length;
  const hasContent = folders.length > 0 || files.length > 0;

  return (
    <div className="rf-home">
      <div className="rf-home-toolbar">
        <div className="rf-home-toolbar-actions">
          <button type="button" className="rf-home-tool" onClick={onOpenGallery.bind(null, "")}>
            全部内容
          </button>
          <button type="button" className="rf-home-search" onClick={onOpenPalette}>
            <SearchIcon />
            <span>搜索当前项目</span>
            <kbd>⌘K</kbd>
          </button>
        </div>
      </div>

      <div className="rf-home-scroll">
        <div
          className={`rf-home-cover ${cover ? "has-cover" : ""}`}
          style={cover ? { backgroundImage: `url(${cover})` } : undefined}
        >
          {!cover && (
            <>
              <div className="notion-banner-orbit notion-banner-orbit-one" />
              <div className="notion-banner-orbit notion-banner-orbit-two" />
              <div className="notion-banner-grid" />
              <span className="notion-banner-caption">RESEARCH · CONNECT · DISCOVER</span>
            </>
          )}
          {onEditAppearance && (
            <button
              type="button"
              className="rf-home-cover-edit"
              onClick={() => onEditAppearance("cover")}
            >
              更换背景
            </button>
          )}
        </div>
        <div className="rf-home-page">
          <header className="rf-home-head">
            <div className="rf-home-title-row">
              <div className="rf-home-identity">
                <button
                  type="button"
                  className="rf-home-icon"
                  onClick={() => onEditAppearance?.("icon")}
                  title={onEditAppearance ? "更换项目图标" : project.name}
                  aria-label={onEditAppearance ? "更换项目图标" : project.name}
                >
                  {tablerName(project.icon) ? (
                    <TablerIcon icon={project.icon} size={26} />
                  ) : (
                    project.icon || project.name.slice(0, 1).toUpperCase()
                  )}
                </button>
                <h1 className="rf-home-title">{project.name}</h1>
              </div>
              <div className="rf-home-controls">
                <div className="rf-home-viewswitch" role="group" aria-label="目录显示方式">
                  <button type="button" aria-label="卡片视图" aria-pressed={view === "cards"} className={view === "cards" ? "is-active" : ""} onClick={() => setView("cards")}>
                    <CardsIcon active={view === "cards"} />
                  </button>
                  <button type="button" aria-label="列表视图" aria-pressed={view === "list"} className={view === "list" ? "is-active" : ""} onClick={() => setView("list")}>
                    <ListIcon active={view === "list"} />
                  </button>
                </div>
                <select className="rf-home-sort" aria-label="排序方式" value={sort} onChange={(event) => setSort(event.target.value as HomeSort)}>
                  <option value="manual">默认排序</option>
                  <option value="recent">最近修改</option>
                  <option value="name">名称</option>
                  <option value="count">条目数</option>
                </select>
              </div>
            </div>
            <p className="rf-home-meta">
              {loading ? "正在读取项目…" : `${folders.length} 个目录 · ${files.length} 个根目录文件 · ${totalItems} 个条目`}
              {project.favorite ? " · 已收藏" : ""}
            </p>
          </header>

          {localError && <div className="rf-home-error" role="alert">{localError}</div>}

          {loading ? (
            <div className="rf-home-loading" aria-label="正在读取项目">正在整理项目内容…</div>
          ) : !hasContent ? (
            <div className="rf-home-empty">
              <strong>这个项目还没有内容</strong>
              <span>从底部停靠坞新建速记或 Markdown，或者打开目录导入文件。</span>
            </div>
          ) : view === "cards" ? (
            <div className="rf-home-grid" aria-label="项目目录">
              {orderedFolders.map((folder) => {
                const count = folder.children?.length ?? 0;
                const docs = previews[folder.rel] ?? [];
                const layers = docs;
                return (
                  <button
                    key={folder.rel}
                    type="button"
                    className="rf-home-card"
                    onClick={() => onOpenGallery(folder.rel)}
                    aria-label={`${folder.name}，${count} 个条目，打开目录`}
                  >
                    <div className={`rf-home-stack${layers.length ? "" : " is-empty"}`} aria-hidden>
                      {layers.length > 0 ? (
                        layers.map((doc, index) => (
                          <div key={doc.rel} className="rf-home-sheet" data-layer={2 - index}>
                            {doc.html ? (
                              <div className="rf-md-thumb" dangerouslySetInnerHTML={{ __html: doc.html }} />
                            ) : (
                              <span className="rf-home-sheet-fallback">{doc.title}</span>
                            )}
                          </div>
                        ))
                      ) : (
                        <div className="rf-home-stack-empty">
                          <FolderIcon />
                          <span>{previewsLoading ? "读取预览…" : count ? `${count} 个条目` : "空目录"}</span>
                        </div>
                      )}
                    </div>
                    <div className="rf-home-card-foot">
                      <span className="rf-home-card-name">{folder.name}</span>
                      <span className="rf-home-card-count">{count} 个条目</span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="rf-home-list" aria-label="项目目录">
              <div className="rf-home-list-head" aria-hidden>
                <span>名称</span>
                <span>条目</span>
                <span>最近修改</span>
              </div>
              {orderedFolders.map((folder) => (
                <button key={folder.rel} type="button" className="rf-home-row" onClick={() => onOpenGallery(folder.rel)}>
                  <span className="rf-home-row-main">
                    <FolderIcon />
                    <span>{folder.name}</span>
                  </span>
                  <span>{folder.children?.length ?? 0}</span>
                  <span>{shortDate(latestModified(folder))}</span>
                </button>
              ))}
            </div>
          )}

          {!loading && files.length > 0 && (
            <section className="rf-home-files" aria-label="根目录文件">
              <h2>根目录文件</h2>
              <div className="rf-home-filegrid">
                {files.map((file) => (
                  <button key={file.rel} type="button" className="rf-home-file" onClick={() => onOpenFile(file.rel)}>
                    <span>{file.name}</span>
                    <span>{shortDate(file.modifiedAt)}</span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
