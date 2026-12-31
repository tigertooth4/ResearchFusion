// TinyTalk 共享函数表的 ResearchFusion 运行时适配层。
// - 每个文档 scope 持有一份 ExecContext（函数 + t_local 私有池）；
// - 每次执行前登记当前块的新定义，再调用 sharedInjection 生成注入后的代码；
// - `render:mathjs` 的图形语句在发内核前截获给前端 mathjs 渲染器。
import type { ExecContext, KernelTarget } from "./casShared";
import { registerSymbolicAlias, sharedInjection } from "./casShared";
import {
  definedNameOf,
  isLocalName,
  localDirective,
  setLocal,
  stripLocalMarker,
} from "./casLocalMarker";
import { kernelForLang } from "./kernels";
import { evalMathjsNumber, mathjsCanCompile, mathjsExprFor, wolframToMathjs } from "./casMath";
import { resolveCasRender, type CasPlot } from "./casRender";

const SHAREABLE_TARGETS = new Set<string>([
  "wolfram",
  "sagemath",
  "octave",
  "python",
  "singular",
  "magma",
  "fricas",
  "gap",
  "openscad",
]);

const ORIGIN: Record<KernelTarget, string> = {
  wolfram: "Wolfram(本机)",
  sagemath: "SageMath(本机)",
  octave: "Octave(本机)",
  python: "Python(本机)",
  singular: "Singular(本机)",
  magma: "Magma(本机)",
  fricas: "FriCAS(本机)",
  gap: "GAP(本机)",
  openscad: "OpenSCAD(本机)",
};

/** 把 Markdown 的语言标签映射到共享函数表支持的 KernelTarget；Lean/Manim 暂不参与共享。 */
export function casSharedTarget(lang: string): KernelTarget | null {
  const id = kernelForLang(lang)?.id;
  return id && SHAREABLE_TARGETS.has(id) ? (id as KernelTarget) : null;
}

const contexts = new Map<string, ExecContext>();

/** 取（必要时新建）某文档 scope 的共享执行上下文。 */
export function casExecContext(scope: string): ExecContext {
  let ctx = contexts.get(scope);
  if (!ctx) {
    ctx = { functions: new Map(), objects: new Map() };
    contexts.set(scope, ctx);
  }
  return ctx;
}

/** 关闭文档/切标签时清空共享函数表与 t_local 私有池。 */
export function clearCasExecContext(scope: string): void {
  contexts.delete(scope);
}

function addFunction(ctx: ExecContext, name: string, params: string[], expr: string, origin: string): void {
  const e = expr.trim().replace(/;+\s*$/, "");
  if (!e || !mathjsCanCompile(e)) return;
  ctx.functions.set(name, { params: params.filter(Boolean), expr: e, origin });
  ctx.symbolics?.delete(name);
}

function addConstant(
  ctx: ExecContext,
  name: string,
  raw: string,
  origin: string,
  convert: (s: string) => string,
): void {
  const e = convert(raw).trim().replace(/;+\s*$/, "");
  const n = evalMathjsNumber(e);
  if (n !== null && Number.isFinite(n)) {
    addFunction(ctx, name, [], String(Math.round(n * 1e6) / 1e6), origin);
    return;
  }
  // `g = 2 f + 1` 这类引用共享函数的代数组合：登记为别名函数/常量。
  try {
    registerSymbolicAlias(name, raw, ctx, origin, convert);
  } catch {
    /* 本地登记只是快照，不阻塞真实内核执行 */
  }
}

function paramsOf(raw: string, wolfram = false): string[] {
  return raw
    .split(",")
    .map((p) => {
      const t = p.trim();
      return wolfram ? t.replace(/_.*$/, "") : t;
    })
    .filter(Boolean);
}

function addPyStyleFunctions(code: string, ctx: ExecContext, origin: string): void {
  const defRe = /^[ \t]*def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*\n((?:[ \t]+\S.*\n?)*)/gm;
  for (const m of code.matchAll(defRe)) {
    const ret = m[3].match(/^\s*return\s+(.+?)\s*$/m);
    if (!ret) continue;
    const expr = mathjsExprFor("python", ret[1]);
    addFunction(ctx, m[1], paramsOf(m[2]), expr, origin);
  }
  for (const line of code.split(/\r?\n/)) {
    const lam = line
      .trim()
      .match(/^([A-Za-z_]\w*)\s*=(?!=)\s*lambda\s*([^:]*?)\s*:\s*(.+?)\s*;?$/);
    if (!lam) continue;
    addFunction(ctx, lam[1], paramsOf(lam[2]), mathjsExprFor("python", lam[3]), origin);
  }
}

/** 把当前块里的函数/常量登记到共享表；遇到 t_local/t_shared 时按 TinyTalk 的粘性规则路由。 */
export function registerCasDefinitions(target: KernelTarget, code: string, ctx: ExecContext): void {
  const origin = ORIGIN[target];
  const lines = code.split(/\r?\n/);

  // Python / Sage 的 def、lambda 可以跨行，先按整段代码登记。
  if (target === "python" || target === "sagemath") {
    const pyCode = lines
      .map((line) => {
        const dir = localDirective(line, target);
        if (dir === "t_local") return "";
        return dir ? stripLocalMarker(line, target) : line;
      })
      .join("\n");
    addPyStyleFunctions(pyCode, ctx, origin);
  }

  // Singular 的 poly 定义依赖 ring ... = ..., (x,y), dp 里的变量表。
  let ringVars: string[] = [];
  if (target === "singular") {
    const ring = code.match(/ring\s+\w+\s*=\s*[^,]+,\s*\(([^)]*)\)/);
    ringVars = ring ? ring[1].split(",").map((v) => v.trim()).filter(Boolean) : [];
  }

  for (const raw of lines) {
    let t = raw.trim();
    if (!t) continue;
    const dir = localDirective(t, target);
    if (dir === "t_local") {
      const nm = definedNameOf(t, target);
      if (nm) setLocal(nm, t, target, ctx);
      continue;
    }
    if (dir === "t_shared") {
      const nm = definedNameOf(t, target);
      if (nm) ctx.locals?.delete(nm);
      t = stripLocalMarker(t, target);
    } else {
      const sticky = definedNameOf(t, target);
      if (sticky && isLocalName(ctx, target, sticky)) {
        setLocal(sticky, t, target, ctx);
        continue;
      }
    }
    if (!t) continue;

    const converted = (s: string) => mathjsExprFor(target, s);

    if (target === "wolfram") {
      const dm = t.match(/^([A-Za-z_]\w*)\s*\[\s*([^\]]+)\]\s*:=\s*(.+)$/);
      if (dm) {
        addFunction(ctx, dm[1], paramsOf(dm[2], true), wolframToMathjs(dm[3]), origin);
        continue;
      }
      const am = t.match(/^([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/);
      if (am) addConstant(ctx, am[1], am[2], origin, wolframToMathjs);
      continue;
    }

    if (target === "sagemath") {
      const dm = t.match(/^([A-Za-z_]\w*)\s*\(\s*([^)]*)\)\s*=(?!=)\s*(.+)$/);
      if (dm) {
        addFunction(ctx, dm[1], paramsOf(dm[2]), converted(dm[3]), origin);
        continue;
      }
      const am = t.match(/^([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/);
      if (am) addConstant(ctx, am[1], am[2], origin, converted);
      continue;
    }

    if (target === "python") {
      const am = t.match(/^([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/);
      if (am) addConstant(ctx, am[1], am[2], origin, converted);
      continue;
    }

    if (target === "octave") {
      const fn = t.match(/^([A-Za-z_]\w*)\s*=\s*@\s*\(\s*([^)]*)\)\s*(.+)$/);
      if (fn) {
        addFunction(ctx, fn[1], paramsOf(fn[2]), converted(fn[3]), origin);
        continue;
      }
      const am = t.match(/^([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/);
      if (am) addConstant(ctx, am[1], am[2], origin, converted);
      continue;
    }

    if (target === "fricas") {
      const dm = t.match(/^([A-Za-z_]\w*)\s*\(\s*([^)]*)\)\s*(?:==|:=)\s*(.+)$/);
      if (dm) addFunction(ctx, dm[1], paramsOf(dm[2]), converted(dm[3]), origin);
      continue;
    }

    if (target === "magma") {
      const fn = t.match(/^([A-Za-z_]\w*)\s*:=\s*func\s*<\s*([^>|]+?)\s*\|\s*(.+?)\s*>\s*;?\s*$/);
      if (fn) addFunction(ctx, fn[1], paramsOf(fn[2]), converted(fn[3]), origin);
      continue;
    }

    if (target === "gap") {
      const fn = t.match(
        /^([A-Za-z_]\w*)\s*:=\s*function\s*\(\s*([^)]*)\)\s*(?:local\s+\w+(?:\s*,\s*\w+)*\s*;\s*)?return\s+(.+?)\s*;?\s*end\s*;?\s*$/,
      );
      if (fn) addFunction(ctx, fn[1], paramsOf(fn[2]), converted(fn[3]), origin);
      continue;
    }

    if (target === "singular") {
      const poly = t.match(/^poly\s+([A-Za-z_]\w*)\s*=\s*(.+?)\s*;?\s*$/);
      if (poly && ringVars.length) {
        let expr = converted(poly[2]);
        for (const v of ringVars) {
          expr = expr.replace(new RegExp(`\\b${v}(\\d+)\\b`, "g"), `${v}^$1`);
        }
        addFunction(ctx, poly[1], ringVars, expr, origin);
      }
      continue;
    }

    if (target === "openscad") {
      const fn = t.match(
        /^function\s+([A-Za-z_]\w*)\s*\(\s*([^)]*)\)\s*=\s*(.+?)\s*;?\s*$/,
      );
      if (fn) addFunction(ctx, fn[1], paramsOf(fn[2]), converted(fn[3]), origin);
      continue;
    }
  }
}

/** 剥离 render 指令，返回最后一个指令设定的管线；支持独占行与行内前缀。 */
function extractRenderDirectives(
  code: string,
  target: KernelTarget,
): { mode: "pipeline" | "kernel" | null; code: string } {
  const directive: Partial<Record<KernelTarget, RegExp>> = {
    wolfram: /^\(\*\s*render\s*:\s*(mathjs|kernel|wolfram)\s*\*\)\s*;*$/i,
    sagemath: /^#\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*$/i,
    octave: /^(?:\/\/|#|%)\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*$/i,
    fricas: /^--\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*$/i,
  };
  const prefix: Partial<Record<KernelTarget, RegExp>> = {
    wolfram: /^\(\*\s*render\s*:\s*(mathjs|kernel|wolfram)\s*\*\)\s*;*/i,
    sagemath: /^#\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*/i,
    octave: /^(?:\/\/|#|%)\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*/i,
    fricas: /^--\s*render\s*:\s*(mathjs|kernel|wolfram)\s*;*/i,
  };
  const re = directive[target];
  const pre = prefix[target];
  if (!re || !pre) return { mode: null, code };

  let mode: "pipeline" | "kernel" | null = null;
  const kept: string[] = [];
  for (const line of code.split(/\r?\n/)) {
    const t = line.trim().replace(/;+\s*$/, "");
    const m = t ? t.match(re) : null;
    if (m) {
      mode = m[1].toLowerCase() === "mathjs" ? "pipeline" : "kernel";
      continue;
    }
    const lead = line.trim().match(pre);
    if (lead) {
      mode = lead[1].toLowerCase() === "mathjs" ? "pipeline" : "kernel";
      const rest = line.trim().slice(lead[0].length);
      if (rest.trim()) kept.push(rest);
      continue;
    }
    kept.push(line);
  }
  return { mode, code: kept.join("\n") };
}

export interface PreparedCasExecution {
  code: string;
  injected: string[];
  plot?: CasPlot;
  error?: string;
}

/** 执行前：登记共享定义 → 尝试 render:mathjs → 否则返回注入后的内核代码。 */
export function prepareCasExecution(
  scope: string,
  target: KernelTarget,
  code: string,
): PreparedCasExecution {
  const ctx = casExecContext(scope);
  const directive = extractRenderDirectives(code, target);
  let effective = directive.code;

  registerCasDefinitions(target, effective, ctx);

  const defaultPipeline = target === "sagemath" || target === "octave" || target === "fricas";
  if (directive.mode === "pipeline" || (directive.mode === null && defaultPipeline)) {
    const rendered = resolveCasRender(target, effective, ctx);
    if (rendered?.plot) return { code: effective, injected: [], plot: rendered.plot };
    if (rendered?.error) return { code: effective, injected: [], error: rendered.error };
  }

  const injection = sharedInjection(target, effective, ctx);
  effective = injection.code;
  return { code: effective, injected: injection.names };
}
