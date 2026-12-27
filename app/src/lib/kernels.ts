// CAS 多内核目录（P2）：内核 id / 显示名 / 语言标签 / 默认路径占位 / 安装提示。
// 前端渲染门（isCasLang）、CasBlock 按 lang 取路径、设置「内核」页共用此目录；
// Rust kernel.rs 按 lang 独立路由到各内核适配，两侧语言标签集合保持一致。
export interface KernelInfo {
  id: string;
  name: string;
  langs: string[];
  defaultPath: string;
  hint: string;
}

export const KERNELS: KernelInfo[] = [
  {
    id: "wolfram",
    name: "Wolfram",
    langs: ["wolfram", "mathematica", "wl", "wolframscript", "mma"],
    defaultPath: "/usr/local/bin/wolframscript",
    hint: "WolframScript（Wolfram Engine / Mathematica 自带）",
  },
  {
    id: "python",
    name: "Python / SymPy",
    langs: ["python", "python3", "py", "sympy"],
    defaultPath: "/opt/homebrew/bin/python3",
    hint: "python3；符号计算需 pip install sympy",
  },
  {
    id: "octave",
    name: "GNU Octave",
    langs: ["octave", "matlab"],
    defaultPath: "/opt/homebrew/bin/octave",
    hint: "brew install octave",
  },
  {
    id: "fricas",
    name: "FriCAS",
    langs: ["fricas"],
    defaultPath: "/opt/homebrew/bin/fricas",
    hint: "brew install fricas",
  },
  {
    id: "sagemath",
    name: "SageMath",
    langs: ["sagemath", "sage"],
    defaultPath: "/usr/local/bin/sage",
    hint: "SageMath（指向 .app 包会自动解析到包内命令行 sage）",
  },
];

const LANG_TO_KERNEL = new Map<string, KernelInfo>();
for (const k of KERNELS) for (const l of k.langs) LANG_TO_KERNEL.set(l, k);

/** 所有可执行 CAS 语言标签（fence 的 ```lang 命中即视为可执行块）。 */
export const CAS_LANGS = new Set(LANG_TO_KERNEL.keys());

export function isCasLang(lang: string): boolean {
  return LANG_TO_KERNEL.has(lang.trim().toLowerCase());
}

/** 语言标签 → 内核信息；未知语言返回 undefined。 */
export function kernelForLang(lang: string): KernelInfo | undefined {
  return LANG_TO_KERNEL.get(lang.trim().toLowerCase());
}