import type { ProjectMeta } from "../lib/types";

/** 顶部极简工具条（DESIGN.md §2）：面包屑 / 全库搜索。
    本地库状态与设置按钮位于右下角状态栏。 */
export default function TopBar({
  project,
  sidebarCollapsed,
}: {
  project: ProjectMeta | null;
  sidebarCollapsed: boolean;
}) {
  return (
    <header
      className={`notion-topbar flex h-11 shrink-0 items-center gap-2 px-3 ${sidebarCollapsed ? "pl-[78px]" : ""}`}
      role="banner"
    >
      <span className="notion-topbar-title">{project ? project.name : "ResearchFusion"}</span>
    </header>
  );
}
