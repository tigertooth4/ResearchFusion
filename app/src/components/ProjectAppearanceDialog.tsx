import { useEffect, useMemo, useRef, useState } from "react";
import {
  coverClear,
  coverDataUrl,
  coverGenerateAi,
  coverSaveDataUrl,
  imageDataUrl,
  isTauri,
  loadImageGenConfig,
  projList,
  projRead,
} from "../lib/bridge";
import {
  COVER_FILE,
  COVER_PRESETS,
  LEGACY_COVER_FILE,
  TABLER_ICONS,
  renderPresetCover,
  writeProjectFileMetadata,
  tablerName,
  tablerValue,
} from "../lib/projectAppearance";
import type { FsItem, ProjectMeta } from "../lib/types";
import TablerIcon from "./TablerIcon";

interface Props {
  project: ProjectMeta;
  initialTab: "icon" | "cover";
  onClose: () => void;
  onIconChange: (icon: string | null) => void;
  onCoverChanged: () => void;
  onError: (message: string) => void;
  onInfo: (message: string) => void;
}

const IMAGE_RE = /\.(png|jpe?g)$/i;

function flattenImages(items: FsItem[]): FsItem[] {
  const out: FsItem[] = [];
  const walk = (list: FsItem[]) => {
    for (const item of list) {
      if (item.kind === "dir") walk(item.children ?? []);
      else if (IMAGE_RE.test(item.name) && item.rel !== COVER_FILE && item.rel !== LEGACY_COVER_FILE) out.push(item);
    }
  };
  walk(items);
  return out.sort((a, b) => {
    const an = a.rel.startsWith("notes/") ? 0 : 1;
    const bn = b.rel.startsWith("notes/") ? 0 : 1;
    return an - bn || a.rel.localeCompare(b.rel);
  });
}

function ProjectImageButton({ root, item, onPick }: { root: string; item: FsItem; onPick: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    imageDataUrl(root, item.rel).then((url) => { if (!dead) setSrc(url); }).catch(() => {});
    return () => { dead = true; };
  }, [root, item.rel]);
  return (
    <button className="appearance-image-card" onClick={onPick} title={item.rel}>
      {src ? <img src={src} alt="" loading="lazy" /> : <span className="appearance-image-empty" />}
      <span>{item.name}</span>
    </button>
  );
}

export default function ProjectAppearanceDialog({
  project,
  initialTab,
  onClose,
  onIconChange,
  onCoverChanged,
  onInfo,
}: Props) {
  const [tab, setTab] = useState<"icon" | "cover">(initialTab);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(320);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [images, setImages] = useState<FsItem[]>([]);
  const [currentCover, setCurrentCover] = useState<string | null>(null);
  const [imageLoading, setImageLoading] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? TABLER_ICONS.filter((icon) => icon.n.includes(q)) : TABLER_ICONS;
  }, [query]);
  const icons = filtered.slice(0, limit);
  const selectedName = tablerName(project.icon);

  useEffect(() => {
    setLimit(320);
  }, [query]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  useEffect(() => {
    if (tab !== "cover") return;
    let dead = false;
    setImageLoading(true);
    coverDataUrl(project.root).then((url) => { if (!dead) setCurrentCover(url); }).catch(() => { if (!dead) setCurrentCover(null); });
    projList(project.root, false).then((items) => { if (!dead) setImages(flattenImages(items).slice(0, 80)); }).catch(() => {});
    projRead(project.root, "project.md").then((text) => {
      if (dead) return;
      const body = text.replace(/^---[\s\S]*?---\s*/, "");
      const hint = body.split("\n").filter((line) => line.trim() && !line.startsWith("#")).slice(0, 8).join(" ").slice(0, 800);
      setAiPrompt(`${project.name}${hint ? `：${hint}` : ""}`);
    }).catch(() => setAiPrompt(project.name));
    setImageLoading(false);
    return () => { dead = true; };
  }, [tab, project.root, project.name]);

  const finishWith = (message: string) => {
    onInfo(message);
    onCoverChanged();
    onClose();
  };

  const saveIcon = async (name: string) => {
    setError(null);
    setBusy(`icon:${name}`);
    try {
      await writeProjectFileMetadata(
        project.root,
        { icon: tablerValue(name) },
        { icon: project.icon ?? null, favorite: !!project.favorite },
      );
      onIconChange(tablerValue(name));
      onClose();
    } catch (e) {
      setError(`保存图标失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const clearIcon = async () => {
    setBusy("icon:clear");
    setError(null);
    try {
      await writeProjectFileMetadata(
        project.root,
        { icon: null },
        { icon: project.icon ?? null, favorite: !!project.favorite },
      );
      onIconChange(null);
      onClose();
    } catch (e) {
      setError(`清除图标失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const saveDataUrl = async (dataUrl: string, label: string) => {
    setBusy(label);
    setError(null);
    try {
      await coverSaveDataUrl(project.root, dataUrl);
      finishWith("封面已更新");
    } catch (e) {
      setError(`保存封面失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const pickFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") void saveDataUrl(reader.result, "上传封面…");
    };
    reader.onerror = () => setError("读取本地图片失败");
    reader.readAsDataURL(file);
  };

  const pickProjectImage = async (rel: string) => {
    setBusy("复制手稿图片…");
    setError(null);
    try {
      const dataUrl = await imageDataUrl(project.root, rel);
      await coverSaveDataUrl(project.root, dataUrl);
      finishWith("已使用手稿图片作为封面");
    } catch (e) {
      setError(`设置封面失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const applyPreset = async (presetId: string) => {
    const preset = COVER_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setBusy("生成风格封面…");
    setError(null);
    try {
      const dataUrl = await renderPresetCover(preset);
      await coverSaveDataUrl(project.root, dataUrl);
      finishWith(`已应用「${preset.name}」封面`);
    } catch (e) {
      setError(`生成封面失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const generateAi = async () => {
    const cfg = loadImageGenConfig();
    if (!cfg) {
      setError("请先在 设置 → AI 服务 配置图像生成 Base URL、API Key 与模型。");
      return;
    }
    setBusy("AI 正在生成封面…");
    setError(null);
    try {
      const prompt = `Create a wide 3:1 editorial cover illustration for a research project. Theme: ${aiPrompt.trim()}. Abstract, elegant, refined, no text, no letters, no logos, cohesive muted or scientific color palette, suitable as a subtle project banner background.`;
      await coverGenerateAi(project.root, cfg, prompt);
      finishWith("AI 封面已生成");
    } catch (e) {
      setError(`AI 封面生成失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const removeCover = async () => {
    setBusy("移除封面…");
    setError(null);
    try {
      await coverClear(project.root);
      finishWith("封面已移除");
    } catch (e) {
      setError(`移除封面失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  if (!isTauri) {
    return (
      <div className="sync-overlay" onClick={onClose}>
        <div className="card p-5 text-[13px]" onClick={(event) => event.stopPropagation()}>
          浏览器演示模式不支持修改项目图标与封面。
        </div>
      </div>
    );
  }

  return (
    <div className="sync-overlay" onClick={() => { if (!busy) onClose(); }}>
      <div className="appearance-dialog" role="dialog" aria-modal="true" aria-label="项目图标与封面" onClick={(event) => event.stopPropagation()}>
        <header className="appearance-header">
          <div>
            <h2>项目外观</h2>
            <p className="inline-flex items-center gap-1"><TablerIcon icon={project.icon} size={12} />{project.name}</p>
          </div>
          <div className="appearance-tabs">
            <button className={tab === "icon" ? "is-active" : ""} onClick={() => setTab("icon")}>图标</button>
            <button className={tab === "cover" ? "is-active" : ""} onClick={() => setTab("cover")}>封面</button>
          </div>
          <button className="icon-button" onClick={onClose} disabled={!!busy} aria-label="关闭">×</button>
        </header>

        {tab === "icon" ? (
          <>
            <div className="appearance-toolbar">
              <input
                className="native-field"
                autoFocus
                value={query}
                placeholder={`搜索 ${TABLER_ICONS.length} 个 Tabler 图标…`}
                onChange={(event) => setQuery(event.target.value)}
              />
              <span>{filtered.length} 个结果</span>
              {project.icon && <button className="btn-ghost px-2 py-1 text-xs" onClick={() => void clearIcon()} disabled={!!busy}>移除图标</button>}
            </div>
            <div className="appearance-icon-grid">
              {icons.map((icon) => (
                <button
                  key={icon.n}
                  className={`appearance-icon-cell ${selectedName === icon.n ? "is-active" : ""}`}
                  title={icon.n}
                  disabled={!!busy}
                  onClick={() => void saveIcon(icon.n)}
                >
                  <span className="tabler-icon" style={{ fontSize: 22 }}>{String.fromCodePoint(parseInt(icon.c, 16))}</span>
                </button>
              ))}
            </div>
            {limit < filtered.length && (
              <button className="appearance-more" onClick={() => setLimit((n) => n + 400)}>显示更多</button>
            )}
          </>
        ) : (
          <div className="appearance-cover-body">
            <div
              className="appearance-cover-preview"
              style={currentCover ? { backgroundImage: `url(${currentCover})` } : undefined}
            >
              {!currentCover && <span>尚未设置封面</span>}
            </div>

            <section className="appearance-section">
              <h3>从设备上传</h3>
              <input ref={fileInput} type="file" accept="image/png,image/jpeg" hidden onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) pickFile(file);
                event.currentTarget.value = "";
              }} />
              <button className="btn-ghost border px-3 py-1.5 text-[13px]" onClick={() => fileInput.current?.click()} disabled={!!busy}>选择本地图片…</button>
            </section>

            <section className="appearance-section">
              <h3>项目手稿 / 图片</h3>
              {imageLoading && <p className="sync-muted">正在读取项目图片…</p>}
              {!imageLoading && images.length === 0 && <p className="sync-muted">项目中没有 PNG / JPEG 图片。</p>}
              <div className="appearance-image-grid">
                {images.map((item) => (
                  <ProjectImageButton key={item.rel} root={project.root} item={item} onPick={() => void pickProjectImage(item.rel)} />
                ))}
              </div>
            </section>

            <section className="appearance-section">
              <h3>风格封面</h3>
              <div className="appearance-preset-grid">
                {COVER_PRESETS.map((preset) => (
                  <button key={preset.id} className="appearance-preset" onClick={() => void applyPreset(preset.id)} disabled={!!busy}>
                    <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(preset.svg(600, 200))}`} alt="" />
                    <span>{preset.name}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="appearance-section">
              <h3>AI 生成</h3>
              <p className="sync-muted">根据项目主题与说明生成 3:1 封面。需要配置支持 /images/generations 的服务。</p>
              <textarea
                className="native-field appearance-ai-prompt"
                value={aiPrompt}
                onChange={(event) => setAiPrompt(event.target.value)}
                placeholder="描述希望呈现的项目主题、风格与色调"
              />
              <div className="flex justify-end">
                <button className="btn-primary px-3 py-1.5 text-[13px]" onClick={() => void generateAi()} disabled={!!busy || !aiPrompt.trim()}>
                  {busy === "AI 正在生成封面…" ? "AI 生成中…" : "AI 生成封面"}
                </button>
              </div>
            </section>

            {currentCover && (
              <div className="flex justify-end">
                <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={() => void removeCover()} disabled={!!busy}>移除封面</button>
              </div>
            )}
          </div>
        )}

        {busy && <div className="appearance-busy"><span className="animate-spin">↻</span> {busy}</div>}
        {error && <div className="sync-danger m-3">{error}</div>}
        <button className="appearance-close" onClick={onClose} disabled={!!busy}>关闭</button>
      </div>
    </div>
  );
}