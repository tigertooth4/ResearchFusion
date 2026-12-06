import appIcon from "../assets/app-icon.png";

export default function Welcome({ onOpen, onNew }: { onOpen: () => void; onNew: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
      {/* 品牌徽标（v0.11.33：应用图标，取代 Fn 字母简化版） */}
      <img src={appIcon} alt="" className="h-16 w-16 rounded-2xl" aria-hidden />
      <h1 className="text-xl font-semibold">ResearchFusion</h1>
      <p className="max-w-md text-center text-[13px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
        一个项目 = 一个课题 / 一门课 / 一个自学专题。 文献、手写笔记、AI 问答、符号计算、写作输出，同库管理、互相打通。
      </p>
      <div className="flex gap-2">
        <button className="btn-primary whitespace-nowrap px-4 py-2 text-[13px]" onClick={onNew}>
          新建项目 ⌘N
        </button>
        <button className="btn-ghost whitespace-nowrap border px-4 py-2 text-[13px]" style={{ borderColor: "var(--hairline)" }} onClick={onOpen}>
          打开项目 ⌘O
        </button>
      </div>
    </div>
  );
}
