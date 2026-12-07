import type { ProjectType } from "./types";

/** 六目录骨架（animations 为可选目录，不预建） */
export const PROJECT_DIRS = [
  "literature",
  "notes",
  "ai-chats",
  "ideas",
  "computation",
  "writing",
] as const;

export function projectMdTemplate(name: string, type: ProjectType, description: string): string {
  return `# ${name}

类型：${type}
创建时间：${new Date().toISOString().slice(0, 10)}

## 目标与要解决的问题

${description || "（在这里叙述这个项目要解决的问题和目标……）"}

## 常用参考文献

<!-- 每行一条：@短标签 → Zotero 条目（姓 年份 标题缩写）
     这是 @…@ 匹配的优先查找区，例如：
     Smith 2020 HGT = Smith, 2020, "Hyperbolic Geometry of Teichmüller space" -->
`;

}

export const GITIGNORE = `# ResearchFusion 派生数据与编译产物
.researchfusion/
.research-hub/
!.research-hub/skills/
**/build/
.DS_Store
node_modules/
# 调试日志（AI 质检/引用增强产出）
.log
`;
