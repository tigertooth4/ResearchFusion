// CAS 表达式的轻量规范化：共享函数表只保存 mathjs 语法，渲染前也统一换算到 mathjs。
import { create, all } from "mathjs";

const math = create(all);

/** Wolfram 风格表达式 → mathjs（取自 TinyTalk 的成熟转换，保留常用函数映射）。 */
export function wolframToMathjs(src: string): string {
  let s = src.replace(/\(\*[\s\S]*?\*\)/g, " ");
  s = s.replace(/;+\s*$/, "").trim();
  const symMap: Record<string, string> = {
    Pi: "pi",
    E: "e",
    Infinity: "inf",
    Sin: "sin",
    Cos: "cos",
    Tan: "tan",
    Exp: "exp",
    Sqrt: "sqrt",
    Log: "log",
    Abs: "abs",
    ArcSin: "asin",
    ArcCos: "acos",
    ArcTan: "atan",
    Floor: "floor",
    Ceiling: "ceil",
  };
  for (const [k, v] of Object.entries(symMap)) {
    s = s.replace(new RegExp(`\\b${k}\\b`, "g"), v);
  }
  s = s.replace(/([A-Za-z_][A-Za-z0-9_]*)\s*\[/g, "$1(");
  s = s.replace(/\]/g, ")");
  // Wolfram 的 {a,b} 是列表，不是 mathjs 的对象字面量。
  s = s.replace(/\{/g, "[").replace(/\}/g, "]");
  return s;
}

/** 各内核的表达式写法 → mathjs。只做共享函数表/前端绘图必需的规范化。 */
export function mathjsExprFor(target: string, raw: string): string {
  const s = raw.trim().replace(/;+\s*$/, "");
  if (target === "wolfram") return wolframToMathjs(s);
  if (target === "octave") {
    return s.replace(/\.\*/g, "*").replace(/\.\//g, "/").replace(/\.\^/g, "^");
  }
  // Sage/Python 与 FriCAS 的 ** 都指向幂运算；Magma/GAP 同样接受 ^。
  return s.replace(/\*\*/g, "^");
}

export function mathjsCanCompile(expr: string): boolean {
  try {
    math.compile(expr);
    return true;
  } catch {
    return false;
  }
}

/** 用 mathjs 求一个数值常量（范围端点 / 数值常量赋值）。 */
export function evalMathjsNumber(expr: string): number | null {
  try {
    const v = math.evaluate(expr);
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
