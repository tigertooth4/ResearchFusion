import { useEffect, useState } from "react";
import { gitStatus, isTauri } from "../lib/bridge";
import type { GitStatus, ProjectMeta } from "../lib/types";
import type { ProjectSyncStatus } from "../lib/syncCoordinator";
import TaskCapsule from "./TaskCapsule";
import ReadingPathPanel from "./ReadingPathPanel";
import TopicMatrixPanel from "./TopicMatrixPanel";
import ResearchBoardPanel from "./ResearchBoardPanel";

/** v0.11.31（用户 UI 调整）：右下角聚齐三个全局控件——
    本地库状态（自顶栏迁入）、WebDAV 同步（自编辑器工具条迁入，旋转双箭头图标、无文字）、
    设置（齿轮与文件树同一组手绘图标：16×16 视窗 / 1.3 描边 / 圆头圆角，无文字）。 */
export default function StatusBar({
  project,
  onOpenSettings,
  onOpenSync,
  onOpenProposals,
  proposalCount = 0,
  syncBusy = false,
  syncStatus,
}: {
  project: ProjectMeta | null;
  onOpenSettings: () => void;
  onOpenSync: () => void;
  onOpenProposals?: () => void;
  proposalCount?: number;
  /** v0.12.39：任一的 WebDAV 检查/执行/git 快照期间为 true */
  syncBusy?: boolean;
  syncStatus?: ProjectSyncStatus;
}) {
  const [git, setGit] = useState<GitStatus | null>(null);
  const [pathOpen, setPathOpen] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [boardOpen, setBoardOpen] = useState(false);
  // 版本号构建时注入（vite define ← package.json），随每次发版自动更新
  const version = __APP_VERSION__;
  const pending = syncStatus?.pending ?? 0;
  const syncTitle = syncBusy
    ? "正在后台同步…（不阻塞编辑；点击打开同步中心）"
    : syncStatus?.error
      ? `上轮同步出错：${syncStatus.error}`
      : pending > 0
        ? `WebDAV：有 ${pending} 项需要你处理（冲突 / 删除未决 / 首次同步）——点击打开同步中心`
        : syncStatus?.lastAt
          ? `WebDAV：已同步检查 ${new Date(syncStatus.lastAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
          : "WebDAV 同步：选项与手动方向选择";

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

  // v0.13.5：统一阅读工具栏的「研究」菜单 → 打开对应面板。
  useEffect(() => {
    const onOpenResearch = (ev: Event) => {
      const kind = (ev as CustomEvent<{ kind?: string }>).detail?.kind;
      if (kind === "paths") setPathOpen(true);
      else if (kind === "matrix") setMatrixOpen(true);
      else if (kind === "board") setBoardOpen(true);
    };
    window.addEventListener("rf-open-research", onOpenResearch);
    return () => window.removeEventListener("rf-open-research", onOpenResearch);
  }, []);

  return (
    <>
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
        {!syncBusy && pending > 0 && (
          <span
            className="rounded-full px-2 text-[10px] font-medium"
            style={{ background: "rgba(217,119,6,0.14)", color: "#b45309" }}
            title="有冲突 / 删除未决 / 首次同步等待你在同步中心决定"
          >
            待处理 {pending}
          </span>
        )}
        {!syncBusy && syncStatus?.error && (
          <span
            className="text-[10px]"
            style={{ color: "#b45309" }}
            title={syncStatus.error}
          >
            同步异常
          </span>
        )}
        <TaskCapsule root={project?.root ?? null} />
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
        {/* WebDAV 同步中心：项目三向同步 + OCR / LLM 设置同步 */}
        {isTauri && onOpenProposals && (
          <button
            className="btn-ghost flex h-6 items-center gap-1 px-1.5 text-[10px]"
            style={{ color: proposalCount > 0 ? "#b45309" : "var(--ink-secondary)" }}
            title="AI 提案箱：审阅自动链接/改写提案的差异，接受后才写回"
            onClick={onOpenProposals}
            aria-label={`AI 提案箱${proposalCount > 0 ? `，${proposalCount} 个待处理` : ""}`}
          >
            AI 提案
            {proposalCount > 0 && (
              <span
                className="rounded-full px-1.5 py-0 text-[10px] font-medium"
                style={{ background: "rgba(217,119,6,0.14)", color: "#b45309" }}
              >
                {proposalCount}
              </span>
            )}
          </button>
        )}
        {isTauri && project && (
          <button
            className="btn-ghost flex h-6 items-center gap-1 px-1.5 text-[10px]"
            style={{ color: "var(--ink-secondary)" }}
            title="阅读路径：梳理文献前置、推进、对立、对照关系，自动 @ 引用只作为候选"
            onClick={() => setPathOpen(true)}
            aria-label="阅读路径与先修依赖图"
          >
            阅读路径
          </button>
        )}
        {isTauri && project && (
          <button
            className="btn-ghost flex h-6 items-center gap-1 px-1.5 text-[10px]"
            style={{ color: "var(--ink-secondary)" }}
            title="概念与定理对照矩阵：7 列主题真源；受管块外手写内容不动；AI 只提案加行"
            onClick={() => setMatrixOpen(true)}
            aria-label="概念与定理对照矩阵"
          >
            对照矩阵
          </button>
        )}
        {isTauri && project && (
          <button
            className="btn-ghost flex h-6 items-center gap-1 px-1.5 text-[10px]"
            style={{ color: "var(--ink-secondary)" }}
            title="研究提案状态机：topic → question → hypothesis 看板；拖拽流转并保留状态历史"
            onClick={() => setBoardOpen(true)}
            aria-label="研究提案状态机看板"
          >
            研究看板
          </button>
        )}
        {isTauri && (
          <button
            className={`btn-ghost flex h-6 w-6 items-center justify-center${syncBusy ? " is-spinning" : ""}`}
            style={{ color: pending > 0 || syncStatus?.error ? "#b45309" : "var(--ink-secondary)" }}
            title={syncTitle}
            onClick={onOpenSync}
            aria-label={syncBusy ? "正在后台同步，打开 WebDAV 同步中心" : "打开 WebDAV 同步"}
            aria-busy={syncBusy}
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
    {pathOpen && project && (
      <ReadingPathPanel root={project.root} onClose={() => setPathOpen(false)} />
    )}
    {matrixOpen && project && (
      <TopicMatrixPanel root={project.root} onClose={() => setMatrixOpen(false)} />
    )}
    {boardOpen && project && (
      <ResearchBoardPanel root={project.root} onClose={() => setBoardOpen(false)} />
    )}
    </>
  );
}
