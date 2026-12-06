import { useEffect, useState } from "react";
import { gitStatus, isTauri } from "../lib/bridge";
import type { GitStatus, ProjectMeta } from "../lib/types";

/** v0.11.31（用户 UI 调整）：右下角聚齐三个全局控件——
    本地库状态（自顶栏迁入）、WebDAV 同步（自编辑器工具条迁入，旋转双箭头图标、无文字）、
    设置（齿轮与文件树同一组手绘图标：16×16 视窗 / 1.3 描边 / 圆头圆角，无文字）。 */
export default function StatusBar({
  project,
  onOpenSettings,
  davSyncing,
  onDavSync,
}: {
  project: ProjectMeta | null;
  onOpenSettings: () => void;
  davSyncing: boolean;
  onDavSync: () => void;
}) {
  const [git, setGit] = useState<GitStatus | null>(null);
  // 版本号构建时注入（vite define ← package.json），随每次发版自动更新
  const version = __APP_VERSION__;

  useEffect(() => {
    if (!project || !isTauri) {
      setGit(null);
      return;
    }
    let dead = false;
    const tick = () => {
      gitStatus(project.root).then((g) => {
        if (!dead) setGit(g);
      });
    };
    tick();
    const t = setInterval(tick, 5000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [project]);

  return (
    <footer
      className="status-surface flex h-8 shrink-0 items-center gap-4 px-3 text-[11px]"
      role="contentinfo"
    >
      <span style={{ color: "var(--ink-secondary)" }}>
        ResearchFusion v{version}
        {project ? ` · ${project.name}` : ""}
      </span>
      {git && (
        <span style={{ color: git.dirty ? "#d97706" : "var(--ink-secondary)" }}>
          {git.dirty ? "✎ 有未快照改动" : "● git 干净"}
          {git.totalCommits > 0 && ` · ${git.totalCommits} 次快照`}
        </span>
      )}
      <span className="ml-auto flex items-center gap-1">
        {/* 本地库状态（v0.11.31 自顶栏迁入） */}
        <span
          className="flex items-center gap-1.5 px-1.5 text-[11px]"
          style={{ color: "var(--ink-secondary)" }}
          title={isTauri ? "本地库就绪（权威副本）" : "浏览器演示模式"}
        >
          <span
            className="inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: isTauri ? "#34d399" : "#fbbf24" }}
            aria-hidden
          />
          {isTauri ? "本地库" : "演示"}
        </span>
        {/* WebDAV 双向同步（v0.11.31 自编辑器工具条迁入；旋转双箭头，同步中旋转） */}
        {isTauri && (
          <button
            className="btn-ghost flex h-6 w-6 items-center justify-center"
            style={{ color: davSyncing ? "var(--accent)" : "var(--ink-secondary)" }}
            title="项目目录 ↔ WebDAV 增量双向同步：md/PDF/bib 同步到远端（如坚果云），换设备拉回来；.researchfusion 派生索引不同步；删除不传播；冲突自动留 .conflict 副本"
            onClick={onDavSync}
            aria-label="与 WebDAV 同步"
          >
            <svg
              viewBox="0 0 16 16"
              width="13"
              height="13"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={davSyncing ? "animate-spin" : undefined}
              style={davSyncing ? { animationDirection: "reverse" } : undefined}
              aria-hidden
            >
              <path d="M13.2 6.3A5.4 5.4 0 0 0 4 4.7" />
              <path d="M3.6 1.9v2.9h2.9" />
              <path d="M2.8 9.7a5.4 5.4 0 0 0 9.2 1.6" />
              <path d="M12.4 14.1v-2.9H9.5" />
            </svg>
          </button>
        )}
        {/* 设置（⌘,）——v0.11.33：换 lucide settings 图标（24×24 视窗 / 2 描边），无文字 */}
        <button
          className="btn-ghost flex h-6 w-6 items-center justify-center"
          style={{ color: "var(--ink-secondary)" }}
          onClick={onOpenSettings}
          title="设置 (⌘,)"
          aria-label="设置"
        >
          <svg
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
      </span>
    </footer>
  );
}
