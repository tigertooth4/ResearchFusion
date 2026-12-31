// t_local / t_shared 私有性标记 —— 写在定义行的【注释】里，内核解析器不可见，无需剥壳改写。
//
// 为什么用注释而不是裸写关键字：GAP 的函数声明里 local 是关键字（function(x) local y; … end;），
// Lean 也有 local 修饰符——裸写前缀会让这两家的代码直接语法错。注释标记对全部内核构造性免疫；
// 且 t_local 经核查不在任何内核的关键词/内建表里，不会与用户变量名冲突（命中必须有注释符）。
//
// 位置规则（重要）：
// - Wolfram 注释成对出现，前缀式、行尾式都可以：(* t_local *) rg = 0.1; / rg = 0.1; (* t_local *)
// - 其余内核的注释一直延伸到行尾，前缀式会把整行变成注释、定义被吞掉——【只支持行尾式】：
//   rg = 0.1  # t_local（Python/Sage/GAP/Octave）、rg := 3; // t_local（Magma/Singular/OpenSCAD）、
//   rg = 5; -- t_local（FriCAS）、rg = 2; % t_local（Octave 也可）
// 防误判：注释内容必须【恰好是】t_local / t_shared 一词（正则锚到注释结尾），
//   "# t_local minimum here" 这类正常注释不会触发。

import type { ExecContext } from './casShared'
import type { KernelTarget } from './casShared'

export const LOCAL_MARK = 't_local'
export const SHARED_MARK = 't_shared'

type Directive = typeof LOCAL_MARK | typeof SHARED_MARK

/** 各内核行注释前缀（wolfram 用成对注释，单独处理） */
const LINE_COMMENT_PREFIX: Record<string, string[]> = {
  python: ['#'],
  sagemath: ['#'],
  gap: ['#'],
  octave: ['#', '%'],
  magma: ['//'],
  singular: ['//'],
  openscad: ['//'],
  fricas: ['--'],
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const WOLFRAM_MARK_RE = /\(\*\s*(t_local|t_shared)\s*\*\)/

// 每种内核的行尾标记正则（缓存，避免每行重建）
const lineMarkReCache = new Map<string, RegExp[]>()

function lineMarkRes(kernelId: string): RegExp[] {
  let res = lineMarkReCache.get(kernelId)
  if (!res) {
    res = (LINE_COMMENT_PREFIX[kernelId] ?? []).map(
      (p) => new RegExp(`${escapeRe(p)}\\s*(t_local|t_shared)\\s*$`),
    )
    lineMarkReCache.set(kernelId, res)
  }
  return res
}

/** 一行里的私有性标记（t_local / t_shared），无标记返回 null */
export function localDirective(line: string, kernelId: string): Directive | null {
  if (kernelId === 'wolfram') {
    const m = line.match(WOLFRAM_MARK_RE)
    return (m?.[1] as Directive) ?? null
  }
  for (const re of lineMarkRes(kernelId)) {
    const m = line.match(re)
    if (m) return m[1] as Directive
  }
  return null
}

/** 剥掉行内的标记注释（定义本体保留；wolfram 前缀/行尾都可剥，其余内核只剥行尾式） */
export function stripLocalMarker(line: string, kernelId: string): string {
  if (kernelId === 'wolfram') return line.replace(/\(\*\s*(?:t_local|t_shared)\s*\*\)\s*/g, '').trim()
  let out = line
  for (const p of LINE_COMMENT_PREFIX[kernelId] ?? []) {
    out = out.replace(new RegExp(`\\s*${escapeRe(p)}\\s*(?:t_local|t_shared)\\s*$`), '').trimEnd()
  }
  return out.trim()
}

/**
 * 定义行剥掉标记后的【定义名】——宽松匹配：前导标识符 + 行内含赋值运算符
 * （:= 或 =，排除 ==/<=/>=/!=）。f[x_] := …、R.<x,y> = …、R<x,y> := … 同规则。
 * 非定义行（表达式/查询/绘图指令）返回 null，标记对它们无效。
 */
export function definedNameOf(line: string, kernelId: string): string | null {
  const stripped = stripLocalMarker(line, kernelId).replace(/;+\s*$/, '').trim()
  const m = stripped.match(/^([A-Za-z_]\w*)/)
  if (!m) return null
  const rest = stripped.slice(m[0].length)
  if (!/(?::=|(?<![=<>!:])=(?!=))/.test(rest)) return null
  return m[1]
}

/** 右值为【裸标识符】的提取（local→共享 值快照的触发形状）：name = ident / name := ident */
export function bareIdentAssign(
  line: string,
  kernelId: string,
): { name: string; ident: string } | null {
  const stripped = stripLocalMarker(line, kernelId).replace(/;+\s*$/, '').trim()
  const m = stripped.match(/^([A-Za-z_]\w*)(?:\s*\[[^\]]*\])?\s*(?::=|=(?!=))\s*([A-Za-z_]\w*)\s*$/)
  return m ? { name: m[1], ident: m[2] } : null
}

/** 登记/更新私有对象：定义行逐字入池，同时清掉同名的共享/符号登记（防止旧共享值残留） */
export function setLocal(name: string, code: string, kernelId: KernelTarget, ctx: ExecContext): void {
  ;(ctx.locals ??= new Map()).set(name, { code: code.trim(), origin: kernelId })
  ctx.functions.delete(name)
  ctx.objects.delete(name)
  ctx.symbolics?.delete(name)
}

/** 该名在指定内核是否处于 local 粘性状态 */
export function isLocalName(ctx: ExecContext, kernelId: KernelTarget, name: string): boolean {
  return ctx.locals?.get(name)?.origin === kernelId
}

/** byStmt 内核（; 切分的 GAP/Singular/Magma）会把行尾标记注释切成独立碎片
 *  （"x := 5; # t_local" → "x := 5" + "# t_local"）——把纯标记碎片并回前一条语句再路由 */
export function mergeTrailingMarkerFragments(lines: string[], kernelId: string): string[] {
  const out: string[] = []
  for (const l of lines) {
    if (out.length && localDirective(l, kernelId) && !definedNameOf(l, kernelId)) {
      out[out.length - 1] = `${out[out.length - 1]};${l}`
      continue
    }
    out.push(l)
  }
  return out
}

// ---------- 渲染：代码区标记徽标（t_local / t_shared / render:*） ----------

/** 徽标覆盖的标记词：私有性标记 + 渲染管线指令 */
export const CODE_MARK_WORDS = /t_local|t_shared|render:(?:mathjs|kernel|wolfram)/

const LOCAL_WORDS = '(?:t_local|t_shared)'
const RENDER_WORD = 'render:(?:mathjs|kernel|wolfram)'

/** 三种匹配形态（g+m）：
 *  1. Wolfram 成对注释里的私有性标记（任意位置）：(* t_local *)
 *  2. 行尾式私有性标记（注释延伸到行尾，只能尾随）：x = 5 # t_local
 *  3. 渲染指令行（整行必须恰为指令注释，与 real.ts 的 RENDER_DIRECTIVE_RE 语义一致）：
 *     (* render:mathjs *) / # render:mathjs / % render:mathjs / -- render:mathjs */
const ANY_MARK_G = new RegExp(
  `(\\(\\*\\s*${LOCAL_WORDS}\\s*\\*\\))` +
  `|((?:#|//|--|%)\\s*${LOCAL_WORDS}\\s*$)` +
  `|(^\\s*(?:\\(\\*\\s*${RENDER_WORD}\\s*\\*\\)|(?:#|//|--|%)\\s*${RENDER_WORD})\\s*;*\\s*$)`,
  'gm',
)

/** 把代码按标记词拆段（mark=true 的段是标记词本体，供徽标包裹；delim=true 的段是 Wolfram 成对注释的定界符，需按注释样式渲染） */
export function splitLocalMarks(code: string): { text: string; mark: boolean; delim?: boolean }[] {
  const out: { text: string; mark: boolean; delim?: boolean }[] = []
  let last = 0
  for (let m = ANY_MARK_G.exec(code); m; m = ANY_MARK_G.exec(code)) {
    // 标记词本体（t_local / t_shared / render:xxx）在匹配里的位置与长度
    const wm = CODE_MARK_WORDS.exec(m[0])!
    const wordStart = m.index + wm.index
    const wordEnd = wordStart + wm[0].length
    const matchEnd = m.index + m[0].length
    // Wolfram 成对注释（两种形态）：(* 与 *) 各成一段（定界符），避免整段注释被拆开着色不一致
    const paired = m[0].trimStart().startsWith('(*')
    if (paired) {
      if (m.index > last) out.push({ text: code.slice(last, m.index), mark: false })
      out.push({ text: code.slice(m.index, wordStart), mark: false, delim: true })
    } else {
      if (wordStart > last) out.push({ text: code.slice(last, wordStart), mark: false })
    }
    out.push({ text: wm[0], mark: true })
    if (matchEnd > wordEnd) out.push({ text: code.slice(wordEnd, matchEnd), mark: false, delim: paired || undefined })
    last = matchEnd
  }
  if (last < code.length) out.push({ text: code.slice(last), mark: false })
  if (!out.length) out.push({ text: code, mark: false })
  return out
}
