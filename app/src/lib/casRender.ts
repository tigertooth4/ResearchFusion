// TinyTalk `render:mathjs` 的最小前端渲染入口。
// 共享函数已按 mathjs IR 保存，可以先内联为自包含表达式，再交给 mathjs 绘图组件。
import type { ExecContext } from "./casShared";
import { inlineSharedFunctions } from "./casShared";
import { evalMathjsNumber, mathjsCanCompile, mathjsExprFor, wolframToMathjs } from "./casMath";
import type { KernelTarget } from "./casShared";

export interface CasPlot2D {
  kind: "plot2d";
  expr?: string;
  x?: [number, number];
  fx?: string;
  fy?: string;
  t?: [number, number];
  label?: string;
}

export interface CasPlot3D {
  kind: "plot3d";
  expr: string;
  x: [number, number];
  y: [number, number];
}

export type CasPlot = CasPlot2D | CasPlot3D;

export interface CasRenderResult {
  plot?: CasPlot;
  error?: string;
}

/** 顶层逗号切分，忽略 () / [] / {} 内层的逗号。 */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stripWrapping(s: string, open: string, close: string): string | null {
  const t = s.trim();
  if (!t.startsWith(open) || !t.endsWith(close)) return null;
  return t.slice(open.length, -close.length).trim();
}

function prepareExpr(target: KernelTarget, raw: string, ctx: ExecContext): string | null {
  let expr = mathjsExprFor(target, raw).trim();
  if (!expr) return null;
  expr = inlineSharedFunctions(expr, ctx);
  return mathjsCanCompile(expr) ? expr : null;
}

function endpoint(raw: string, ctx: ExecContext): number | null {
  const expr = inlineSharedFunctions(mathjsExprFor("python", raw), ctx).trim();
  return evalMathjsNumber(expr);
}

function wolframEndpoint(raw: string, ctx: ExecContext): number | null {
  const expr = inlineSharedFunctions(wolframToMathjs(raw), ctx).trim();
  return evalMathjsNumber(expr);
}

function parseWolframRange(raw: string, ctx: ExecContext): { name: string; range: [number, number] } | null {
  const inside = stripWrapping(raw, "{", "}");
  if (!inside) return null;
  const parts = splitTop(inside);
  if (parts.length < 3) return null;
  const name = parts[0].trim();
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  const a = wolframEndpoint(parts[1], ctx);
  const b = wolframEndpoint(parts[2], ctx);
  if (a === null || b === null || a === b) return null;
  return { name, range: [a, b] };
}

function parseSageRange(raw: string, ctx: ExecContext): { name: string; range: [number, number] } | null {
  const inside = stripWrapping(raw, "(", ")");
  if (!inside) return null;
  const parts = splitTop(inside);
  if (parts.length < 3) return null;
  const name = parts[0].trim();
  if (!/^[A-Za-z_]\w*$/.test(name)) return null;
  const a = endpoint(parts[1], ctx);
  const b = endpoint(parts[2], ctx);
  if (a === null || b === null || a === b) return null;
  return { name, range: [a, b] };
}

function parseFricasRange(raw: string, ctx: ExecContext): { name: string; range: [number, number] } | null {
  const m = raw.trim().match(/^([A-Za-z_]\w*)\s*=\s*(.+?)\.\.(.+)$/);
  if (!m) return null;
  const a = endpoint(m[2], ctx);
  const b = endpoint(m[3], ctx);
  if (a === null || b === null || a === b) return null;
  return { name: m[1], range: [a, b] };
}

function listParts(raw: string): string[] | null {
  const inside = stripWrapping(raw, "{", "}") ?? stripWrapping(raw, "[", "]") ?? stripWrapping(raw, "(", ")");
  return inside === null ? null : splitTop(inside);
}

/**
 * 尝试把 `render:mathjs` 块的最后/唯一一条绘图语句解析为一份 CasPlot。
 * 没有识别到绘图语句返回 null（调用方回退给真实内核）；识别到但参数非法时返回 error。
 */
export function resolveCasRender(target: KernelTarget, code: string, ctx: ExecContext): CasRenderResult | null {
  const src = code.trim().replace(/;+\s*$/, "");
  if (!src) return null;

  if (target === "wolfram") {
    const p3 = src.match(/^Plot3D\s*\[([\s\S]+)\]$/);
    if (p3) {
      const args = splitTop(p3[1]);
      const rx = args[1] ? parseWolframRange(args[1], ctx) : null;
      const ry = args[2] ? parseWolframRange(args[2], ctx) : null;
      if (args.length < 3 || !rx || !ry) {
        return { error: "Plot3D 需要函数和两个合法范围，如 Plot3D[f, {x,-3,3}, {y,-3,3}]" };
      }
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) {
        return {
          error: `无法解析 Plot3D 的函数：${args[0]}（请先用 := 定义共享函数）`,
        };
      }
      return { plot: { kind: "plot3d", expr, x: rx.range, y: ry.range } };
    }

    const p = src.match(/^Plot\s*\[([\s\S]+)\]$/);
    if (p) {
      const args = splitTop(p[1]);
      const range = args[1] ? parseWolframRange(args[1], ctx) : null;
      if (args.length < 2 || !range) {
        return { error: "Plot 需要函数和合法范围，如 Plot[f, {x,-3,3}]" };
      }
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) {
        return { error: `无法解析 Plot 的函数：${args[0]}（请先用 := 定义共享函数）` };
      }
      return {
        plot: {
          kind: "plot2d",
          expr,
          x: range.range,
          label: args[0].trim(),
        },
      };
    }

    const pp = src.match(/^ParametricPlot\s*\[([\s\S]+)\]$/);
    if (pp) {
      const args = splitTop(pp[1]);
      const pair = args[0] ? listParts(args[0]) : null;
      const range = args[1] ? parseWolframRange(args[1], ctx) : null;
      if (!pair || pair.length !== 2 || !range) {
        return { error: "ParametricPlot 需要 {fx, fy} 与合法范围，如 ParametricPlot[{Cos[t], Sin[t]}, {t,0,2*Pi}]" };
      }
      const fx = prepareExpr(target, pair[0], ctx);
      const fy = prepareExpr(target, pair[1], ctx);
      if (!fx || !fy) return { error: "无法解析 ParametricPlot 的两个分量" };
      return {
        plot: {
          kind: "plot2d",
          fx,
          fy,
          t: range.range,
          label: `{${pair[0]}, ${pair[1]}}`,
        },
      };
    }
    return null;
  }

  if (target === "sagemath") {
    const p3 = src.match(/^plot3d\s*\(([\s\S]+)\)$/);
    if (p3) {
      const args = splitTop(p3[1]);
      const rx = args[1] ? parseSageRange(args[1], ctx) : null;
      const ry = args[2] ? parseSageRange(args[2], ctx) : null;
      if (!rx || !ry) return { error: "plot3d 需要函数和两个范围，如 plot3d(f, (x,-3,3), (y,-3,3))" };
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) return { error: `无法解析 plot3d 的函数：${args[0]}` };
      return { plot: { kind: "plot3d", expr, x: rx.range, y: ry.range } };
    }
    const p = src.match(/^plot\s*\(([\s\S]+)\)$/);
    if (p) {
      const args = splitTop(p[1]);
      const range = args[1] ? parseSageRange(args[1], ctx) : null;
      if (!range) return { error: "plot 需要函数和范围，如 plot(f, (x,-3,3))" };
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) return { error: `无法解析 plot 的函数：${args[0]}` };
      return { plot: { kind: "plot2d", expr, x: range.range, label: args[0].trim() } };
    }
    return null;
  }

  if (target === "octave") {
    const p3 = src.match(/^fsurf\s*\(([\s\S]+)\)$/);
    if (p3) {
      const args = splitTop(p3[1]);
      const bounds = args[1] ? listParts(args[1]) : null;
      if (!bounds || bounds.length < 4) return { error: "fsurf 需要函数和 [xmin,xmax,ymin,ymax] 范围" };
      const xa = endpoint(bounds[0], ctx), xb = endpoint(bounds[1], ctx);
      const ya = endpoint(bounds[2], ctx), yb = endpoint(bounds[3], ctx);
      if (xa === null || xb === null || ya === null || yb === null) return { error: "fsurf 的范围必须是数值" };
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) return { error: `无法解析 fsurf 的函数：${args[0]}` };
      return { plot: { kind: "plot3d", expr, x: [xa, xb], y: [ya, yb] } };
    }
    const p = src.match(/^fplot\s*\(([\s\S]+)\)$/);
    if (p) {
      const args = splitTop(p[1]);
      const bounds = args[1] ? listParts(args[1]) : null;
      if (!bounds || bounds.length < 2) return { error: "fplot 需要函数和 [a,b] 范围" };
      const a = endpoint(bounds[0], ctx), b = endpoint(bounds[1], ctx);
      if (a === null || b === null) return { error: "fplot 的范围必须是数值" };
      const expr = prepareExpr(target, args[0], ctx);
      if (!expr) return { error: `无法解析 fplot 的函数：${args[0]}` };
      return { plot: { kind: "plot2d", expr, x: [a, b], label: args[0].trim() } };
    }
    return null;
  }

  if (target === "fricas") {
    const d = src.match(/^draw\s*\(([\s\S]+)\)$/);
    if (!d) return null;
    const args = splitTop(d[1]);
    const r1 = args[1] ? parseFricasRange(args[1], ctx) : null;
    const r2 = args[2] ? parseFricasRange(args[2], ctx) : null;
    if (!r1) return { error: "draw 需要函数和范围，如 draw(f(x), x=-3..3)" };
    const expr = prepareExpr(target, args[0], ctx);
    if (!expr) return { error: `无法解析 draw 的函数：${args[0]}` };
    if (r2) {
      return { plot: { kind: "plot3d", expr, x: r1.range, y: r2.range } };
    }
    return { plot: { kind: "plot2d", expr, x: r1.range, label: args[0].trim() } };
  }

  return null;
}
