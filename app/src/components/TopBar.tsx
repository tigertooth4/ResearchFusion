import type { ProjectMeta } from "../lib/types";
import appIcon from "../assets/app-icon.png";

/** 顶部极简工具条（DESIGN.md §2）：面包屑 / 全库搜索。
    浮岛卡片语言：与三栏同款圆角卡片，高度压缩到一行。
    v0.11.31：本地库状态与设置按钮迁至右下角状态栏（用户 UI 调整）。 */
export default function TopBar({
  project,
  activeFile,
  onOpenPalette,
}: {
  project: ProjectMeta | null;
  /** 编辑器当前活动标签（相对路径）；无项目时为 null */
  activeFile: string | null;
  onOpenPalette: () => void;
}) {
  const fileName = activeFile ? (activeFile.split("/").pop() ?? activeFile) : null;
  return (
    <header
      className="card flex h-9 shrink-0 items-center gap-2 px-3"
      role="banner"
    >
      {/* 品牌徽标（v0.11.33：应用图标缩略图，取代 Fn 字母块） */}
      <img src={appIcon} alt="" className="h-5 w-5 shrink-0 rounded-md" aria-hidden />
      {/* 面包屑：项目 › 当前文件 */}
      <nav className="flex min-w-0 items-center gap-1.5 text-[12px]" aria-label="当前位置">
        <span className="shrink-0 font-semibold" style={{ color: "var(--ink)" }}>
          {project ? project.name : "ResearchFusion"}
        </span>
        {project && fileName && (
          <>
            <span style={{ color: "var(--ink-secondary)" }} aria-hidden>
              ›
            </span>
            <span className="truncate" style={{ color: "var(--ink-secondary)" }} title={activeFile ?? ""}>
              {fileName}
            </span>
          </>
        )}
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {/* 全库搜索（⌘K / ⌘⇧F 同入口） */}
        <button
          className="btn-ghost flex items-center gap-1.5 px-2 py-1 text-xs"
          onClick={onOpenPalette}
          title="全库搜索与命令 (⌘K)"
        >
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.5 10.5 14 14" />
          </svg>
          搜索
          <kbd
            className="rounded border px-1 text-[10px] leading-4"
            style={{ borderColor: "var(--hairline)", color: "var(--ink-secondary)" }}
          >
            ⌘K
          </kbd>
        </button>
      </div>
    </header>
  );
}
