import { useState } from "react";
import { isTauri } from "../lib/bridge";
import type { ProjectType } from "../lib/types";

interface Props {
  /** 项目库父文件夹（设置中配置）；项目创建为其子文件夹 */
  library: string;
  onChooseLibrary: () => Promise<void>;
  onCancel: () => void;
  onCreate: (parent: string, name: string, type: ProjectType, desc: string) => Promise<void>;
}

const TYPES: ProjectType[] = ["科研课题", "教学备课", "自学专题"];

export default function NewProjectDialog({ library, onChooseLibrary, onCancel, onCreate }: Props) {
  const [name, setName] = useState("");
  const [type, setType] = useState<ProjectType>("科研课题");
  const [desc, setDesc] = useState("");
  const [busy, setBusy] = useState(false);

  const valid = (isTauri ? !!library : true) && name.trim().length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.35)" }}
      onClick={onCancel}
    >
      <div
        className="card flex w-[520px] flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="新建项目"
      >
        <div className="border-b px-4 py-3" style={{ borderColor: "var(--hairline)" }}>
          <h2 className="text-[15px] font-semibold">新建项目</h2>
        </div>

        <div className="space-y-3 p-4">
          {isTauri && (
            <div className="flex items-start gap-2">
              <span className="w-20 shrink-0 pt-1 text-xs" style={{ color: "var(--ink-secondary)" }}>
                项目库
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2">
                  <code
                    className="min-w-0 flex-1 truncate rounded-md border px-2 py-1 text-[11px]"
                    style={{ borderColor: "var(--hairline)", color: library ? "var(--ink)" : "var(--ink-tertiary)" }}
                    title={library || undefined}
                  >
                    {library || "尚未设置项目库文件夹"}
                  </code>
                  <button
                    className="btn-ghost border px-2 py-1 text-xs"
                    style={{ borderColor: "var(--hairline)" }}
                    onClick={() => void onChooseLibrary()}
                  >
                    {library ? "更改…" : "选择…"}
                  </button>
                </div>
                <p className="text-[11px]" style={{ color: "var(--ink-tertiary)" }}>
                  项目将创建为项目库下的「{name.trim() || "项目名"}」子文件夹；可在 设置 → 常规 中修改项目库。
                </p>
              </div>
            </div>
          )}
          <label className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>名称</span>
            <input
              autoFocus
              className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1.5 text-[13px] outline-none"
              style={{ borderColor: "var(--hairline)" }}
              placeholder="Teichmüller 空间的几何"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-xs" style={{ color: "var(--ink-secondary)" }}>类型</span>
            <div className="flex gap-1">
              {TYPES.map((t) => (
                <button
                  key={t}
                  className="rounded-lg border px-3 py-1 text-[13px]"
                  style={{
                    borderColor: "var(--hairline)",
                    background: t === type ? "var(--accent)" : "transparent",
                    color: t === type ? "#fff" : "var(--ink)",
                  }}
                  onClick={() => setType(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
          <label className="block">
            <span className="mb-1 block text-xs" style={{ color: "var(--ink-secondary)" }}>
              目标与要解决的问题（写入 project.md，AI 将据此理解你的项目）
            </span>
            <textarea
              className="h-24 w-full resize-none rounded-md border bg-transparent px-2 py-1.5 text-[13px] outline-none"
              style={{ borderColor: "var(--hairline)" }}
              placeholder="这个项目要解决什么问题？预期产出什么？"
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
            />
          </label>
          <p className="text-[11px] leading-relaxed" style={{ color: "var(--ink-secondary)" }}>
            创建后将自动生成六目录骨架、project.md、.gitignore，并初始化 git 仓库。AI 项目图标将在 AI 接入后自动生成（阶段 2）。
          </p>
        </div>

        <div className="flex justify-end gap-2 border-t p-3" style={{ borderColor: "var(--hairline)" }}>
          <button className="btn-ghost px-3 py-1.5 text-[13px]" onClick={onCancel}>
            取消
          </button>
          <button
            className="btn-primary px-4 py-1.5 text-[13px]"
            disabled={!valid || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onCreate(library, name.trim(), type, desc.trim());
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "创建中…" : "创建"}
          </button>
        </div>
      </div>
    </div>
  );
}
