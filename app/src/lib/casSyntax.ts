/**
 * 多内核语言语法高亮：共享分词器。
 * 同一份词法规则既驱动 CodeMirror 的 StreamLanguage（编辑器），
 * 也驱动预览栏代码块的 <span> 着色（preview），保证两处观感一致。
 */

import { KERNEL_COMMANDS } from './casCommands'

export type TokenType =
  | 'kw'      // 关键字
  | 'builtin' // 内置函数 / 命令
  | 'num'     // 数字
  | 'str'     // 字符串
  | 'comment'
  | 'op'      // 运算符
  | 'var'     // 标识符（含 $fn、x_ 模式变量）
  | 'type'    // 大写开头的类型 / Wolfram 内置符号
  | 'plain'

export interface Token {
  text: string
  type: TokenType
}

export interface LangSpec {
  keywords?: string[]
  builtins?: string[]
  /** 大写开头标识符的类型：Wolfram 全是内置符号；FriCAS 多为类型 */
  capitalized?: 'type' | 'builtin'
  lineComment?: string[]
  blockComment?: [string, string]
  /** OpenSCAD 的特殊变量 $fn / $fa / $fs / $t */
  dollarVars?: boolean
  /** 单引号字符串（仅 Python 系；Octave 的 ' 是转置、FriCAS 的 'x 是引用，不能当字符串） */
  singleQuoteStrings?: boolean
}

const IDENT = /^[A-Za-z_][\w]*/
const NUMBER = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/
const OPERATOR = /^[+\-*/^=<>!&|~%?:#@.,;()[\]{}\\]+/

/** 逐行分词；inBlock 表示行首是否处于块注释内，返回行尾状态供下一行续用 */
export function tokenizeLine(line: string, inBlock: boolean, spec: LangSpec): { tokens: Token[]; inBlock: boolean } {
  const tokens: Token[] = []
  const kw = new Set(spec.keywords ?? [])
  const bi = new Set(spec.builtins ?? [])
  let i = 0
  let block = inBlock

  const push = (text: string, type: TokenType) => {
    if (!text) return
    const last = tokens[tokens.length - 1]
    if (last && last.type === type) last.text += text
    else tokens.push({ text, type })
  }

  while (i < line.length) {
    const rest = line.slice(i)
    if (block) {
      const close = spec.blockComment ? rest.indexOf(spec.blockComment[1]) : -1
      if (close === -1) { push(rest, 'comment'); i = line.length; continue }
      push(rest.slice(0, close + spec.blockComment![1].length), 'comment')
      i += close + spec.blockComment![1].length
      block = false
      continue
    }
    // 行注释
    const lc = spec.lineComment?.find(c => rest.startsWith(c))
    if (lc) { push(rest, 'comment'); break }
    // 块注释起点
    if (spec.blockComment && rest.startsWith(spec.blockComment[0])) {
      const close = rest.indexOf(spec.blockComment[1], spec.blockComment[0].length)
      if (close === -1) { push(rest, 'comment'); block = true; break }
      push(rest.slice(0, close + spec.blockComment[1].length), 'comment')
      i += close + spec.blockComment[1].length
      continue
    }
    // 字符串（含转义）
    if (rest[0] === '"') {
      let j = 1
      while (j < rest.length && rest[j] !== '"') j += rest[j] === '\\' ? 2 : 1
      push(rest.slice(0, Math.min(j + 1, rest.length)), 'str')
      i += Math.min(j + 1, rest.length)
      continue
    }
    if (rest[0] === "'" && spec.singleQuoteStrings) {
      let j = 1
      while (j < rest.length && rest[j] !== "'") j += rest[j] === '\\' ? 2 : 1
      push(rest.slice(0, Math.min(j + 1, rest.length)), 'str')
      i += Math.min(j + 1, rest.length)
      continue
    }
    // OpenSCAD 特殊变量 $fn 等
    if (spec.dollarVars && rest[0] === '$') {
      const m = rest.match(/^\$[A-Za-z_]\w*/)
      if (m) { push(m[0], 'builtin'); i += m[0].length; continue }
    }
    // 数字
    const nm = rest.match(NUMBER)
    if (nm) { push(nm[0], 'num'); i += nm[0].length; continue }
    // 标识符 / 关键字
    const im = rest.match(IDENT)
    if (im) {
      const word = im[0]
      let type: TokenType = 'var'
      if (kw.has(word)) type = 'kw'
      else if (bi.has(word)) type = 'builtin'
      else if (spec.capitalized && /^[A-Z]/.test(word)) type = spec.capitalized
      push(word, type)
      i += word.length
      continue
    }
    // 运算符 / 括号
    const om = rest.match(OPERATOR)
    if (om) { push(om[0], 'op'); i += om[0].length; continue }
    // 空白与其他
    push(rest[0], 'plain')
    i++
  }
  return { tokens, inBlock: block }
}

/** 整段代码分词（跨行维护块注释状态） */
export function tokenize(code: string, spec: LangSpec): Token[] {
  const out: Token[] = []
  let inBlock = false
  const lines = code.split('\n')
  lines.forEach((line, idx) => {
    const r = tokenizeLine(line, inBlock, spec)
    inBlock = r.inBlock
    out.push(...r.tokens)
    if (idx < lines.length - 1) out.push({ text: '\n', type: 'plain' })
  })
  return out
}

// ---- 各内核语言定义 ----

const PYTHON_KW = [
  'def', 'class', 'import', 'from', 'return', 'if', 'elif', 'else', 'for', 'while', 'in', 'not',
  'and', 'or', 'lambda', 'with', 'as', 'try', 'except', 'finally', 'raise', 'pass', 'break',
  'continue', 'yield', 'global', 'nonlocal', 'assert', 'del', 'is', 'None', 'True', 'False',
]
const PYTHON_BI = [
  'print', 'len', 'range', 'enumerate', 'zip', 'map', 'filter', 'sum', 'min', 'max', 'abs',
  'int', 'float', 'str', 'list', 'dict', 'tuple', 'set', 'open', 'super', 'self',
]

const pythonFamily: LangSpec = {
  keywords: PYTHON_KW,
  builtins: [...PYTHON_BI, ...KERNEL_COMMANDS.python],
  lineComment: ['#'],
  singleQuoteStrings: true,
}

export const LANG_SPECS: Record<string, LangSpec> = {
  python: pythonFamily,
  // SageMath 是 Python 方言；Manim 脚本也是 Python
  sagemath: {
    keywords: PYTHON_KW,
    builtins: [...PYTHON_BI, ...KERNEL_COMMANDS.sagemath],
    lineComment: ['#'],
    singleQuoteStrings: true,
  },
  manimgl: {
    keywords: PYTHON_KW,
    builtins: [...PYTHON_BI, 'Scene', 'Text', 'Tex', 'MathTex', 'Circle', 'Square', 'Arrow', 'Line', 'Dot', 'NumberPlane', 'Axes', 'Write', 'FadeIn', 'FadeOut', 'Create', 'Transform', 'ReplacementTransform', 'Play', 'wait', 'add', 'remove', 'move_to', 'shift', 'scale', 'rotate', 'set_color', 'animate'],
    lineComment: ['#'],
    singleQuoteStrings: true,
  },
  wolfram: {
    keywords: ['If', 'While', 'For', 'Do', 'Module', 'Block', 'With', 'Function', 'Return', 'True', 'False', 'Null'],
    capitalized: 'type',
    blockComment: ['(*', '*)'],
  },
  openscad: {
    keywords: ['module', 'function', 'let', 'if', 'else', 'for', 'each', 'echo', 'assert', 'use', 'include', 'true', 'false', 'undef'],
    builtins: [
      'cube', 'sphere', 'cylinder', 'polyhedron', 'circle', 'square', 'polygon', 'text',
      'translate', 'rotate', 'scale', 'mirror', 'multmatrix', 'color', 'hull', 'minkowski',
      'union', 'difference', 'intersection', 'linear_extrude', 'rotate_extrude', 'render',
      'children', 'surface', 'import', 'projection', 'offset', 'resize', 'intersection_for',
      'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sqrt', 'abs', 'floor', 'ceil',
      'round', 'exp', 'log', 'ln', 'pow', 'min', 'max', 'len', 'str', 'concat',
    ],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
    dollarVars: true,
  },
  lean: {
    keywords: [
      'theorem', 'lemma', 'def', 'axiom', 'example', 'by', 'sorry', 'admit', 'import', 'open',
      'namespace', 'end', 'section', 'variable', 'universe', 'inductive', 'structure', 'class',
      'instance', 'where', 'fun', 'match', 'with', 'if', 'then', 'else', 'let', 'in', 'do',
      'have', 'show', 'from', 'calc', 'exact', 'apply', 'intro', 'intros', 'rw', 'simp',
      'cases', 'induction', 'constructor', 'rfl', 'omega', 'ring', 'linarith', 'assumption',
      'trivial', 'contradiction', 'noncomputable', 'abbrev', 'opaque', 'deriving',
    ],
    lineComment: ['--'],
    blockComment: ['/-', '-/'],
  },
  fricas: {
    keywords: ['if', 'then', 'else', 'for', 'while', 'in', 'repeat', 'return', 'break', 'iterate', 'draw', 'by', 'step', 'until'],
    builtins: [...KERNEL_COMMANDS.fricas],
    capitalized: 'type',
    lineComment: ['--', '++'],
  },
  magma: {
    keywords: [
      'func', 'function', 'procedure', 'end', 'print', 'printf', 'if', 'then', 'else', 'elif',
      'for', 'while', 'do', 'return', 'break', 'continue', 'intrinsic', 'where', 'assigned',
      'exists', 'forall', 'not', 'and', 'or', 'in', 'true', 'false', 'load', 'require',
    ],
    builtins: [...KERNEL_COMMANDS.magma],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
  },
  gap: {
    keywords: [
      'function', 'end', 'local', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'do', 'od',
      'return', 'break', 'continue', 'repeat', 'until', 'and', 'or', 'not', 'in', 'true', 'false',
      'QUIT', 'Print', 'Display',
    ],
    builtins: [...KERNEL_COMMANDS.gap],
    capitalized: 'type', // GAP 库函数均为大驼峰：Order / Size / Elements / SimpleLieAlgebra ...
    lineComment: ['#'],
  },
  singular: {
    keywords: [
      'ring', 'poly', 'int', 'intvec', 'intmat', 'number', 'ideal', 'module', 'matrix', 'list',
      'proc', 'string', 'if', 'else', 'for', 'while', 'return', 'break', 'continue', 'subst',
      'reduce', 'std', 'groebner', 'slimgb', 'lift', 'diff', 'var', 'par', 'print', 'LIB',
      'setting', 'export', 'import', 'def', 'map', 'minpoly', 'charstr', 'varstr', 'parstr',
    ],
    builtins: [...KERNEL_COMMANDS.singular],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
  },
  octave: {
    keywords: [
      'function', 'endfunction', 'end', 'if', 'else', 'elseif', 'for', 'while', 'do', 'until',
      'return', 'break', 'continue', 'global', 'persistent', 'try', 'catch', 'switch', 'case',
      'otherwise', 'unwind_protect', 'classdef', 'properties', 'methods', 'true', 'false',
    ],
    builtins: [
      'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sqrt', 'abs', 'exp', 'log',
      'log10', 'disp', 'fprintf', 'sprintf',
      ...KERNEL_COMMANDS.octave,
    ],
    lineComment: ['%'],
    blockComment: ['%{', '%}'],
  },
}

/** 语言标注别名 → LANG_SPECS 键 */
const ALIAS: Record<string, string> = {
  py: 'python',
  sage: 'sagemath',
  manim: 'manimgl',
  'manim-ce': 'manimgl',
  manimce: 'manimgl',
  mathematica: 'wolfram',
  wl: 'wolfram',
  scad: 'openscad',
  lean4: 'lean',
  matlab: 'octave',
}

export function specForLang(lang: string): LangSpec | null {
  const key = lang.toLowerCase()
  return LANG_SPECS[key] ?? LANG_SPECS[ALIAS[key] ?? ''] ?? null
}

/** CM StreamLanguage 的 token 名映射 */
export const CM_TOKEN: Record<TokenType, string | null> = {
  kw: 'keyword',
  builtin: 'builtin',
  num: 'number',
  str: 'string',
  comment: 'comment',
  op: 'operator',
  var: 'variableName',
  type: 'typeName',
  plain: null,
}
