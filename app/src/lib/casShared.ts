/**
 * 跨内核共享对象层：类型化 IR + 各内核原生语法序列化。
 *
 * 设计：每种数学对象降维成一份与内核无关的中间表示（SharedObject），
 * 由各内核的「生产者」在解析定义语句时登记进 ExecContext.objects；
 * 「消费者」有两种——模拟内核直接查询/求值，真实内核在 execRemote 前
 * 把代码里引用到的共享对象序列化为目标内核的原生定义、前置注入。
 */
import { create, all } from 'mathjs'

/** ResearchFusion 的共享函数上下文（只取函数/常量层，后续可扩展共享对象）。 */
export interface ExecContext {
  functions: Map<string, { params: string[]; expr: string; origin: string }>
  objects: Map<string, SharedObject>
  symbolics?: Map<string, { code: string; origin: string }>
  locals?: Map<string, { code: string; origin: KernelTarget }>
  pendingSnapshots?: Map<string, { ident: string; origin: KernelTarget }>
}

/** 共享查询模块会返回文本/错误两类结果（RF 的 CasExecState 兼容这个形状）。 */
export type Output = { type: 'text' | 'error'; text: string }

// 独立 mathjs 实例（shared 被 simulated 引用，不能反向依赖 simulated 的那个）
const math = create(all)

// ---------- IR 定义 ----------

export type GroupData =
  // 命名群：循环群 C_n / 对称群 S_n / 交错群 A_n / 二面体群 D_n（阶 2n）
  | { form: 'named'; family: 'cyclic' | 'symmetric' | 'alternating' | 'dihedral'; n: number }
  // 置换群：度 + 生成元（循环记号，如 "(1,2,3)(4,5)"）
  | { form: 'permutation'; degree: number; generators: string[] }

// ---------- 李代数 / 根系：Cartan 类型 ----------

/** Cartan 类型（单李代数 / 不可约根系的分类）：系列 + 秩 */
export interface CartanType {
  series: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G'
  rank: number
}

export interface LieData {
  dim: number     // 单李代数维数
  roots: number   // 根总数
  coxeter: number // Coxeter 数 h
  weyl: number    // Weyl 群阶
}

/** 各 Cartan 类型的基本不变量（非法类型返回 null，同时充当合法性校验） */
export function lieData(ct: CartanType): LieData | null {
  const { series: s, rank: n } = ct
  switch (s) {
    case 'A':
      if (n < 1) return null
      return { dim: (n + 1) ** 2 - 1, roots: n * (n + 1), coxeter: n + 1, weyl: factorial(n + 1) }
    case 'B':
      if (n < 2) return null
      return { dim: n * (2 * n + 1), roots: 2 * n * n, coxeter: 2 * n, weyl: 2 ** n * factorial(n) }
    case 'C':
      if (n < 2) return null
      return { dim: n * (2 * n + 1), roots: 2 * n * n, coxeter: 2 * n, weyl: 2 ** n * factorial(n) }
    case 'D':
      if (n < 4) return null
      return { dim: n * (2 * n - 1), roots: 2 * n * (n - 1), coxeter: 2 * n - 2, weyl: 2 ** (n - 1) * factorial(n) }
    case 'E':
      if (n === 6) return { dim: 78, roots: 72, coxeter: 12, weyl: 51840 }
      if (n === 7) return { dim: 133, roots: 126, coxeter: 18, weyl: 2903040 }
      if (n === 8) return { dim: 248, roots: 240, coxeter: 30, weyl: 696729600 }
      return null
    case 'F':
      if (n !== 4) return null
      return { dim: 52, roots: 48, coxeter: 12, weyl: 1152 }
    case 'G':
      if (n !== 2) return null
      return { dim: 14, roots: 12, coxeter: 6, weyl: 12 }
  }
}

export function cartanName(ct: CartanType): string {
  return `${ct.series}${ct.rank}`
}

/**
 * Cartan 类型 → Bourbaki 编号的 ASCII Dynkin 图（等宽文本，节点编号另起一行）。
 * 双键 =>= 由长根指向短根（B 系列短根在右，C 系列在左），G2 三键写作 ≡。
 */
export function dynkinDiagram(ct: CartanType): string {
  const { series: s, rank: n } = ct
  const idx = (ks: number[], pad = 0) => ' '.repeat(pad) + ks.map(String).join('   ')
  switch (s) {
    case 'A':
      return `${Array.from({ length: n }, () => 'o').join('---')}\n${idx(Array.from({ length: n }, (_, i) => i + 1))}`
    case 'B':
      return n === 2 ? `o=>=o\n${idx([1, 2])}` : `${Array.from({ length: n - 1 }, () => 'o').join('---')}=>=o\n${idx(Array.from({ length: n }, (_, i) => i + 1))}`
    case 'C':
      return n === 2 ? `o=<=o\n${idx([1, 2])}` : `${Array.from({ length: n - 1 }, () => 'o').join('---')}=<=o\n${idx(Array.from({ length: n }, (_, i) => i + 1))}`
    case 'D': {
      // 链 1..n-2，节点 n-1 上叉、n 下叉（Bourbaki）
      const head = Array.from({ length: n - 2 }, () => 'o').join('---')
      return `${' '.repeat(4 * (n - 2))}o ${n - 1}\n${' '.repeat(4 * (n - 2) - 1)}/\n${head}\n${idx(Array.from({ length: n - 2 }, (_, i) => i + 1))}\n${' '.repeat(4 * (n - 2) - 1)}\\\n${' '.repeat(4 * (n - 2))}o ${n}`
    }
    case 'E': {
      // 链 1-3-4-5-...，节点 2 在节点 4（第 3 个链节点）上方（Bourbaki）
      const chainLen = s === 'E' ? (n === 6 ? 5 : n === 7 ? 6 : 7) : 5
      const chain = Array.from({ length: chainLen }, () => 'o').join('---')
      const chainNums = n === 6 ? [1, 3, 4, 5, 6] : n === 7 ? [1, 3, 4, 5, 6, 7] : [1, 3, 4, 5, 6, 7, 8]
      return `${' '.repeat(8)}o 2\n${' '.repeat(8)}|\n${chain}\n${idx(chainNums)}`
    }
    case 'F':
      return `o---o=>=o---o\n${idx([1, 2, 3, 4])}`
    case 'G':
      return `o≡>≡o\n${idx([1, 2])}（1 为短根）`
  }
}

/** 解析 Cartan 类型写法："A2" / 'G2' / ['A', 2] / ["E", 8]；非法返回 null */
export function parseCartan(raw: string): CartanType | null {
  // 先剥掉包裹整个记号的外层引号（"G2" → G2），再匹配 [系列, 秩] 或紧凑写法
  const s = raw.trim().replace(/^["']|["']$/g, '')
  const m = s.match(/^[([{]?\s*['"]?([A-Ga-g])['"]?\s*,?\s*(\d+)\s*[)\]}]?$/)
  if (!m) return null
  const ct: CartanType = { series: m[1].toUpperCase() as CartanType['series'], rank: parseInt(m[2], 10) }
  return lieData(ct) ? ct : null
}

/**
 * 解析 LieAlgebra(...) 的参数 → Cartan 类型与基域：
 * Sage `LieAlgebra(QQ, cartan_type=['A', 2])`（cartan_type="A2" 亦可）；
 * Magma `LieAlgebra("A2", Rationals())`（首参即类型）。
 */
export function parseLieAlgebraArgs(args: string): { ctype: CartanType; field: string } | null {
  const ctM =
    args.match(/cartan_type\s*=\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/) ??
    args.match(/^\s*(\[[^\]]*\]|"[^"]*"|'[^']*')\s*(?:,|$)/)
  const ctype = ctM ? parseCartan(ctM[1]) : null
  if (!ctype) return null
  const field = /GF\s*\(\s*(\d+)\s*\)/.exec(args)?.[1] ?? 'QQ'
  return { ctype, field }
}

/** 解析 GAP `SimpleLieAlgebra("A", 2, Rationals)` / `SimpleLieAlgebra("B", 3, GF(2))` 的参数 */
export function parseSimpleLieAlgebraArgs(args: string): { ctype: CartanType; field: string } | null {
  const m = args.match(/^\s*"([A-Ga-g])"\s*,\s*(\d+)\s*(?:,\s*([\s\S]+?))?\s*$/)
  if (!m) return null
  const ct: CartanType = { series: m[1].toUpperCase() as CartanType['series'], rank: parseInt(m[2], 10) }
  if (!lieData(ct)) return null
  const field = /GF\s*\(\s*(\d+)\s*\)/.exec(m[3] ?? '')?.[1] ?? 'QQ'
  return { ctype: ct, field }
}

export type SharedObject =
  | { kind: 'matrix'; rows: number[][]; origin: string }
  | { kind: 'vector'; data: number[]; origin: string }
  | { kind: 'ring'; field: string; vars: string[]; order: string; origin: string }
  | { kind: 'poly'; ring: string | null; vars: string[]; expr: string; origin: string }
  | { kind: 'ideal'; ring: string | null; gens: string[]; origin: string }
  | { kind: 'group'; group: GroupData; origin: string }
  | { kind: 'liealg'; ctype: CartanType; field: string; origin: string }
  | { kind: 'rootsys'; ctype: CartanType; origin: string }

export function numFmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : String(n)
}

// ---------- 有限群：置换运算与阶计算 ----------

/** 解析循环记号 "(1,2,3)(4,5)" → 0-based 置换映射数组；非法返回 null */
export function parsePermutation(s: string, degree?: number): number[] | null {
  const cycles: number[][] = []
  const re = /\(\s*([\d\s,]+)\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) {
    const cyc = m[1].split(',').map(t => parseInt(t.trim(), 10)).filter(n => Number.isFinite(n))
    if (cyc.length === 0) return null
    cycles.push(cyc)
  }
  if (cycles.length === 0) return null
  const deg = degree ?? Math.max(...cycles.flat())
  const perm = Array.from({ length: deg }, (_, i) => i)
  for (const cyc of cycles) {
    for (let i = 0; i < cyc.length; i++) {
      const a = cyc[i] - 1, b = cyc[(i + 1) % cyc.length] - 1
      if (a < 0 || a >= deg || b < 0 || b >= deg) return null
      perm[a] = b
    }
  }
  return perm
}

/** 置换复合：(p ∘ q)[i] = p[q[i]] */
function composePerm(p: number[], q: number[]): number[] {
  return q.map(i => p[i])
}

function permKey(p: number[]): string {
  return p.map(i => i + 1).join(',')
}

/** 置换转循环记号（用于元素列表展示） */
function permToCycles(p: number[]): string {
  const seen = new Set<number>()
  const parts: string[] = []
  for (let i = 0; i < p.length; i++) {
    if (seen.has(i) || p[i] === i) continue
    const cyc: number[] = []
    let j = i
    while (!seen.has(j)) { seen.add(j); cyc.push(j + 1); j = p[j] }
    parts.push(`(${cyc.join(',')})`)
  }
  return parts.length ? parts.join('') : '()'
}

const GROUP_ORDER_CAP = 10000

/** BFS 求置换群闭包的元素（循环记号），超过 cap 返回 null */
export function permutationElements(generators: string[], degree: number, cap = GROUP_ORDER_CAP): string[] | null {
  const gens = generators.map(g => parsePermutation(g, degree))
  if (gens.some(g => g === null)) return null
  const id = Array.from({ length: degree }, (_, i) => i)
  const seen = new Map<string, number[]>([[permKey(id), id]])
  const queue: number[][] = [id]
  while (queue.length) {
    const cur = queue.shift()!
    for (const g of gens as number[][]) {
      const nxt = composePerm(g, cur)
      const k = permKey(nxt)
      if (!seen.has(k)) {
        if (seen.size >= cap) return null
        seen.set(k, nxt)
        queue.push(nxt)
      }
    }
  }
  return [...seen.values()].map(permToCycles)
}

/**
 * 解析各内核的群构造表达式 → GroupData：
 * - 命名群：SymmetricGroup(4) / CyclicGroup(6) / CyclicPermutationGroup(6) / DihedralGroup(4) / AlternatingGroup(4)
 *   （Wolfram 方括号写法 SymmetricGroup[4] 同样接受）
 * - 置换群：Magma `PermutationGroup< 4 | (1,2,3), (1,2) >`、
 *   Sage `PermutationGroup(['(1,2,3)', '(1,2)'])`、
 *   Wolfram `PermutationGroup[{Cycles[{{1,2,3}}], Cycles[{{1,2}}]}]`
 */
export function parseGroupCtor(raw: string): GroupData | null {
  const s = raw.trim().replace(/;+\s*$/, '')
  // Magma：PermutationGroup< n | gens >
  let m = s.match(/^PermutationGroup\s*<\s*(\d+)\s*\|(.+)>$/)
  if (m) {
    const gens = m[2].split(/(?<=\))\s*,\s*(?=\()/).map(t => t.trim()).filter(Boolean)
    if (!gens.length) return null
    return { form: 'permutation', degree: parseInt(m[1], 10), generators: gens }
  }
  // Wolfram：PermutationGroup[{Cycles[{{1,2,3}}], ...}]
  m = s.match(/^PermutationGroup\s*\[\s*\{([\s\S]*)\}\s*\]$/)
  if (m && /Cycles\s*\[/.test(m[1])) {
    const gens: string[] = []
    for (const cm of m[1].matchAll(/Cycles\s*\[\s*\{([\s\S]*?)\}\s*\]/g)) {
      const cycles = [...cm[1].matchAll(/\{([\d\s,]+)\}/g)]
        .map(x => `(${x[1].split(',').map(t => t.trim()).filter(Boolean).join(',')})`)
      if (cycles.length) gens.push(cycles.join(''))
    }
    if (!gens.length) return null
    const deg = Math.max(...gens.flatMap(g => [...g.matchAll(/\(([\d,\s]+)\)/g)].flatMap(x => x[1].split(',').map(t => parseInt(t.trim(), 10)))))
    return { form: 'permutation', degree: deg, generators: gens }
  }
  // Sage：PermutationGroup(['(1,2,3)', '(1,2)'])
  m = s.match(/^PermutationGroup\s*\(\s*\[([\s\S]*)\]\s*\)$/)
  if (m) {
    const gens = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1])
    if (!gens.length) return null
    const deg = Math.max(...gens.flatMap(g => [...g.matchAll(/\(([\d,\s]+)\)/g)].flatMap(x => x[1].split(',').map(t => parseInt(t.trim(), 10)))))
    return { form: 'permutation', degree: deg, generators: gens }
  }
  // 命名群
  m = s.match(/^(SymmetricGroup|CyclicPermutationGroup|CyclicGroup|DihedralGroup|AlternatingGroup)\s*[(\[]\s*(\d+)\s*[)\]]$/)
  if (m) {
    const fam: Record<string, 'cyclic' | 'symmetric' | 'alternating' | 'dihedral'> = {
      SymmetricGroup: 'symmetric',
      CyclicPermutationGroup: 'cyclic',
      CyclicGroup: 'cyclic',
      DihedralGroup: 'dihedral',
      AlternatingGroup: 'alternating',
    }
    return { form: 'named', family: fam[m[1]], n: parseInt(m[2], 10) }
  }
  return null
}

/**
 * 解析 GAP 的群构造表达式 → GroupData。
 * 与 Sage/Magma 的差异：GAP 的 DihedralGroup(n) 参数是群阶（2n），
 * 置换群写作 Group((1,2,3), (1,2))；其余命名群约定相同。
 */
export function parseGapGroupExpr(expr: string): GroupData | null {
  const s = expr.trim().replace(/;+\s*$/, '')
  // GAP 原生置换群：Group((1,2,3,4), (1,3))
  let m = s.match(/^Group\s*\(\s*((?:\([^)]*\)\s*,?\s*)+)\)$/)
  if (m) {
    const gens = [...m[1].matchAll(/\([^)]*\)/g)].map(x => x[0].replace(/\s+/g, ''))
    if (!gens.length) return null
    const deg = Math.max(...gens.flatMap(g => [...g.matchAll(/\(([\d,\s]+)\)/g)].flatMap(x => x[1].split(',').map(t => parseInt(t.trim(), 10)))))
    return { form: 'permutation', degree: deg, generators: gens }
  }
  // DihedralGroup(n)：GAP 参数是群阶 → 内部约定存半数
  m = s.match(/^DihedralGroup\s*\(\s*(\d+)\s*\)$/)
  if (m) {
    const ord = parseInt(m[1], 10)
    if (ord % 2 !== 0 || ord < 4) return null
    return { form: 'named', family: 'dihedral', n: ord / 2 }
  }
  // 其余命名群与 Sage/Magma 同约定
  return parseGroupCtor(s)
}

/**
 * 若表达式的标识符全部落在某个共享多项式环的变量集内，返回该环（用于把
 * `f = x^2 + 2*x*y` 这类赋值识别为多项式而非数值常量）
 */
export function findRingForExpr(expr: string, ctx: ExecContext): { name: string; vars: string[] } | null {
  const ids = [...identifiersOf(expr)].filter(i => !MATH_FUNCS.includes(i) && i !== 'pi' && i !== 'e' && i !== 'inf')
  if (!ids.length) return null
  // 倒序遍历：优先匹配最近声明的环（多个环变量集相同时用后定义的那个）
  for (const [name, o] of [...ctx.objects].reverse()) {
    if (o.kind === 'ring' && ids.every(i => o.vars.includes(i))) return { name, vars: o.vars }
  }
  return null
}

/** 群的阶：命名群用公式，置换群用 BFS 闭包（超出规模上限返回 null） */
export function groupOrder(g: GroupData): number | null {
  if (g.form === 'named') {
    switch (g.family) {
      case 'cyclic': return g.n
      case 'symmetric': return factorial(g.n)
      case 'alternating': return factorial(g.n) / 2
      case 'dihedral': return 2 * g.n
    }
  }
  const els = permutationElements(g.generators, g.degree)
  return els ? els.length : null
}

function factorial(n: number): number {
  let r = 1
  for (let i = 2; i <= n; i++) r *= i
  return r
}

/** 群的元素列表（仅小规模；命名群太大时返回 null） */
export function groupElements(g: GroupData, cap = 120): string[] | null {
  if (g.form === 'permutation') return permutationElements(g.generators, g.degree, cap)
  return null
}

// ---------- 人类可读描述（裸名打印用） ----------

export function describeObject(name: string, o: SharedObject): string {
  switch (o.kind) {
    case 'matrix': {
      const rows = o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join('\n  ')
      return `${name} = [\n  ${rows}\n]（${o.rows.length}×${o.rows[0]?.length ?? 0} 矩阵，来自 ${o.origin}）`
    }
    case 'vector':
      return `${name} = [${o.data.map(numFmt).join(', ')}]（${o.data.length} 维向量，来自 ${o.origin}）`
    case 'ring':
      return `${name} = ${o.field}[${o.vars.join(', ')}]（多项式环，单项式序 ${o.order}，来自 ${o.origin}）`
    case 'poly':
      return `${name} = ${o.expr}（${o.ring ? `环 ${o.ring} 中的` : ''}多项式，变量 (${o.vars.join(', ')})，来自 ${o.origin}）`
    case 'ideal':
      return `${name} = <${o.gens.join(', ')}>（理想${o.ring ? `，环 ${o.ring}` : ''}，来自 ${o.origin}）`
    case 'group': {
      const ord = groupOrder(o.group)
      const ordText = ord === null ? '阶未知（规模超限）' : `阶 ${ord}`
      if (o.group.form === 'named') {
        const fam = { cyclic: '循环群', symmetric: '对称群', alternating: '交错群', dihedral: '二面体群' }[o.group.family]
        const sym = { cyclic: 'C', symmetric: 'S', alternating: 'A', dihedral: 'D' }[o.group.family]
        return `${name} = ${sym}_${o.group.n}（${fam}，${ordText}，来自 ${o.origin}）`
      }
      return `${name} = <${o.group.generators.join(', ')}> ≤ S_${o.group.degree}（置换群，${ordText}，来自 ${o.origin}）`
    }
    case 'liealg': {
      const d = lieData(o.ctype)!
      return `${name} = 单李代数 ${cartanName(o.ctype)}（域 ${o.field}，维数 ${d.dim}，秩 ${o.ctype.rank}，来自 ${o.origin}）`
    }
    case 'rootsys': {
      const d = lieData(o.ctype)!
      return `${name} = 根系 ${cartanName(o.ctype)}（${d.roots} 个根，${d.roots / 2} 个正根，秩 ${o.ctype.rank}，Weyl 群阶 ${d.weyl}，来自 ${o.origin}）`
    }
  }
}

// ---------- 群查询（各模拟内核共用） ----------

type LieLike = Extract<SharedObject, { kind: 'liealg' | 'rootsys' }>

function isLieLike(o: SharedObject | undefined): o is LieLike {
  return !!o && (o.kind === 'liealg' || o.kind === 'rootsys')
}

/**
 * 李代数 / 根系的不变量查询：
 * dim(L) / L.dimension()、rank(R)、cartan_type(L)、num_roots(R) / R.num_roots()、
 * num_positive_roots(R)、weyl_order(R) / R.weyl_group_order()、coxeter_number(R)。
 * 李代数与根系共用同一 Cartan 类型数据表（李代数的根系即其伴随根系）。
 */
function tryLieQuery(t: string, ctx: ExecContext): Output | null {
  const both = (fn: RegExp, meth: RegExp) => t.match(fn) ?? t.match(meth)
  let m = both(/^(?:dim|dimension|Dimension)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.(?:dim|dimension)\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    const val = o.kind === 'liealg' ? lieData(o.ctype)!.dim : o.ctype.rank
    return { type: 'text', text: `${t}\n= ${val}（${o.kind === 'liealg' ? '李代数维数' : '根系空间维数（秩）'}，${cartanName(o.ctype)}）` }
  }
  m = both(/^rank\s*\(\s*([A-Za-z_]\w*)\s*\)$/i, /^([A-Za-z_]\w*)\.rank\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= ${o.ctype.rank}（秩，${cartanName(o.ctype)}）` }
  }
  m = both(/^(?:cartan_type|CartanType|cartanType|Cartan_type)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.cartan_type\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= '${cartanName(o.ctype)}'（${describeObject(m[1], o)}）` }
  }
  m = both(/^(?:num_roots|number_of_roots|NumRoots|n_roots)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.(?:num_roots|number_of_roots|n_roots)\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= ${lieData(o.ctype)!.roots}（根总数，${cartanName(o.ctype)}）` }
  }
  m = both(/^(?:num_positive_roots|number_of_positive_roots|n_pos_roots)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.(?:num_positive_roots|number_of_positive_roots|n_pos_roots)\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= ${lieData(o.ctype)!.roots / 2}（正根数，${cartanName(o.ctype)}）` }
  }
  m = both(/^(?:weyl_order|weyl_group_order|WeylOrder|W_order)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.(?:weyl_order|weyl_group_order|W_order)\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= ${lieData(o.ctype)!.weyl}（Weyl 群阶，${cartanName(o.ctype)}）` }
  }
  m = both(/^(?:coxeter_number|coxeter|CoxeterNumber)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.coxeter_number\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\n= ${lieData(o.ctype)!.coxeter}（Coxeter 数，${cartanName(o.ctype)}）` }
  }
  // diagram(X) → ASCII Dynkin 图（Bourbaki 编号）
  m = both(/^(?:diagram|Diagram|dynkin)\s*\(\s*([A-Za-z_]\w*)\s*\)$/, /^([A-Za-z_]\w*)\.diagram\s*\(\s*\)$/)
  if (m) {
    const o = ctx.objects.get(m[1])
    if (!isLieLike(o)) return { type: 'error', text: `${m[1]} 不是已知的李代数/根系对象` }
    return { type: 'text', text: `${t}\nDynkin 图 ${cartanName(o.ctype)}：\n${dynkinDiagram(o.ctype)}` }
  }
  return null
}

/**
 * 识别群查询语句并作答：
 * order(G) / Order(G) / #G / GroupOrder(G) / G.order() / G.cardinality() / elements(G)
 * 不匹配返回 null，交给调用方后续处理。
 */
export function trySharedQuery(line: string, ctx: ExecContext): Output | null {
  const t = line.trim().replace(/;+\s*$/, '')
  // 李代数 / 根系不变量查询（dim / rank / cartan_type / num_roots / weyl_order / coxeter_number）
  const lieQ = tryLieQuery(t, ctx)
  if (lieQ) return lieQ
  // 归一化各种群的阶写法 → (name)
  const orderMatch =
    t.match(/^(?:order|Order|GroupOrder|cardinality|Size)\s*\(\s*([A-Za-z_]\w*)\s*\)$/) ??
    t.match(/^#\s*([A-Za-z_]\w*)$/) ??
    t.match(/^([A-Za-z_]\w*)\.(?:order|cardinality)\s*\(\s*\)$/)
  if (orderMatch) {
    const o = ctx.objects.get(orderMatch[1])
    if (!o || o.kind !== 'group') return { type: 'error', text: `${orderMatch[1]} 不是已知的群对象` }
    const ord = groupOrder(o.group)
    return {
      type: 'text',
      text: ord === null
        ? `${t}\n群规模超过计算上限（${GROUP_ORDER_CAP}），无法给出阶`
        : `${t}\n= ${ord}（${describeObject(orderMatch[1], o)}）`,
    }
  }
  const elsMatch = t.match(/^(?:elements|Elements)\s*\(\s*([A-Za-z_]\w*)\s*\)$/) ??
    t.match(/^([A-Za-z_]\w*)\.list\s*\(\s*\)$/) // Sage 原生：H.list()
  if (elsMatch) {
    const o = ctx.objects.get(elsMatch[1])
    if (!o || o.kind !== 'group') return { type: 'error', text: `${elsMatch[1]} 不是已知的群对象` }
    const els = groupElements(o.group)
    return {
      type: 'text',
      text: els === null
        ? `${t}\n（元素过多或命名群暂不支持枚举；可先用 order(${elsMatch[1]}) 查阶）`
        : `${t}\n= {${els.join(', ')}}（共 ${els.length} 个元素）`,
    }
  }
  // 裸名：打印共享对象
  const bare = t.match(/^([A-Za-z_]\w*)$/)
  if (bare) {
    const o = ctx.objects.get(bare[1])
    if (o) return { type: 'text', text: describeObject(bare[1], o) }
  }
  return null
}

// ---------- 各内核原生语法序列化（真实内核注入用） ----------

export type KernelTarget = 'wolfram' | 'sagemath' | 'octave' | 'python' | 'singular' | 'magma' | 'fricas' | 'gap' | 'openscad'

const MATH_FUNCS = ['sin', 'cos', 'tan', 'exp', 'log', 'sqrt', 'abs', 'asin', 'acos', 'atan', 'floor', 'ceil']

/** mathjs 表达式 → Wolfram 语法（已知函数首字母大写、圆括号配方括号） */
export function mathjsToWolfram(expr: string): string {
  /* mathjs 数组字面量 [a, b] 对应 Wolfram 列表 {a, b}，必须先做——
     共享表里经 wolframToMathjs 存储的列表函数体（f[s_]:={Cos[s],Sin[s],s} →
     [cos(s), sin(s), s]）回注 Wolfram 内核时若原样输出 f[s_] := [cos(s), …]，
     ToExpression 报 sntx 语法错误、整批 $Failed。
     在函数调用还原之前转换：mathjs 中 [ ] 只可能是数组/索引，( ) 才是调用；
     之后由下方两条 replace 生成的 [ ] 是函数调用括号，不受影响。 */
  let s = expr.replace(/\[/g, '{').replace(/\]/g, '}')
  const re = new RegExp(`\\b(${MATH_FUNCS.join('|')})\\s*\\(`, 'g')
  s = s.replace(re, (_, f) => `${f[0].toUpperCase()}${f.slice(1)}[`)
  // 其余标识符调用（Normal/Series/D/Solve/共享函数 f 等）在共享表里同样以圆括号存储
  // （wolframToMathjs 是「一律转换」）：回注 Wolfram 内核时一律还原为方括号，否则
  // wolframscript 报 ToExpression::sntx，整批求值 $Failed
  // （taylor[u_,v_]:=Normal[Series[f[x,y],…]] 经共享表往返后变成 Normal(Series(f(x,y),…)) 的 bug）
  s = s.replace(/([A-Za-z_]\w*)\s*\(/g, '$1[')
  s = s.replace(/\bpi\b/g, 'Pi').replace(/\be\b/g, 'E')
  // 把与已开方括号配对的右圆括号改成 ]：真括号栈，( 与 [ 都入栈
  const stack: string[] = []
  const out: string[] = []
  for (const ch of s) {
    if (ch === '[' || ch === '(') { stack.push(ch); out.push(ch) }
    else if (ch === ')') out.push(stack.pop() === '[' ? ']' : ')')
    else if (ch === ']') { // 表达式自带的 [ 保持配对弹出
      if (stack[stack.length - 1] === '[') stack.pop()
      out.push(ch)
    }
    else out.push(ch)
  }
  return out.join('')
}

/** mathjs 表达式 → 目标内核语法（幂、函数名差异） */
function exprFor(expr: string, target: KernelTarget): string {
  switch (target) {
    case 'python': return expr.replace(/\^/g, '**')
    case 'wolfram': return mathjsToWolfram(expr)
    default: return expr
  }
}

function fieldFor(field: string, target: KernelTarget): string {
  const f = field.trim()
  if (f === '0' || f === 'QQ' || /rationals/i.test(f)) {
    if (target === 'magma') return 'Rationals()'
    if (target === 'sagemath') return 'QQ'
    if (target === 'gap') return 'Rationals'
    return '0'
  }
  const mod = f.match(/^(?:ZZ?\/)?(\d+)(?:\/ZZ)?$/)
  if (mod) {
    return target === 'magma' || target === 'sagemath' || target === 'gap' ? `GF(${mod[1]})` : mod[1]
  }
  return f
}

/** 把一个共享对象序列化为目标内核的定义语句；该内核无对应概念时返回 null */
export function serializeObject(name: string, o: SharedObject, target: KernelTarget): string | null {
  switch (o.kind) {
    case 'matrix': {
      const flat = o.rows.flat().map(numFmt).join(', ')
      switch (target) {
        case 'wolfram': return `${name} = {${o.rows.map(r => `{${r.map(numFmt).join(', ')}}`).join(', ')}};`
        case 'sagemath': return `${name} = matrix(QQ, [${o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join(', ')}])`
        case 'octave': return `${name} = [${o.rows.map(r => r.map(numFmt).join(', ')).join('; ')}];`
        case 'python': return `${name} = [${o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join(', ')}]`
        case 'singular': return `matrix ${name}[${o.rows.length}][${o.rows[0]?.length ?? 0}] = ${flat};`
        case 'magma': return `${name} := Matrix(Rationals(), ${o.rows.length}, ${o.rows[0]?.length ?? 0}, [${flat}]);`
        case 'fricas': return `${name} := matrix [${o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join(', ')}]`
        case 'gap': return `${name} := [${o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join(', ')}];`
        // OpenSCAD 原生支持 list 变量；4×4 数值矩阵可直接给 multmatrix(M) 用
        case 'openscad': return `${name} = [${o.rows.map(r => `[${r.map(numFmt).join(', ')}]`).join(', ')}];`
      }
      break
    }
    case 'vector': {
      const items = o.data.map(numFmt).join(', ')
      switch (target) {
        case 'wolfram': return `${name} = {${items}};`
        case 'sagemath': return `${name} = vector(QQ, [${items}])`
        case 'octave': return `${name} = [${items}];`
        case 'python': return `${name} = [${items}]`
        case 'singular': return `intvec ${name} = ${items};`
        case 'magma': return `${name} := [${items}];`
        case 'fricas': return `${name} := vector([${items}])`
        case 'gap': return `${name} := [${items}];`
        case 'openscad': return `${name} = [${items}];`
      }
      break
    }
    case 'ring': {
      const vars = o.vars.join(', ')
      switch (target) {
        case 'sagemath': return `${name}.<${vars}> = PolynomialRing(${fieldFor(o.field, target)})`
        case 'singular': return `ring ${name} = ${fieldFor(o.field, target)}, (${vars}), ${o.order || 'dp'};`
        case 'magma': return `${name}<${vars}> := PolynomialRing(${fieldFor(o.field, target)}, ${o.vars.length});`
        default: return null // Wolfram / Octave / Python / FriCAS 无多项式环对象
      }
    }
    case 'poly': {
      const e = exprFor(o.expr, target)
      switch (target) {
        case 'sagemath': return `${name} = ${e}`
        case 'singular': return `poly ${name} = ${e};`
        case 'magma': return `${name} := ${e};`
        case 'wolfram': return `${name}[${o.vars.map(v => v + '_').join(', ')}] := ${e};`
        case 'octave': return `${name} = @(${o.vars.join(', ')}) ${e};`
        case 'python': return `${name} = lambda ${o.vars.join(', ')}: ${e}`
        case 'fricas': return `${name}(${o.vars.join(', ')}) == ${e}`
        default: return null // GAP 无便捷多项式语法，不注入
      }
      break
    }
    case 'ideal': {
      switch (target) {
        case 'sagemath': return `${name} = ideal([${o.gens.join(', ')}])`
        case 'singular': return `ideal ${name} = ${o.gens.join(', ')};`
        case 'magma': return o.ring ? `${name} := ideal< ${o.ring} | ${o.gens.join(', ')} >;` : null
        default: return null
      }
    }
    case 'group': {
      const g = o.group
      const named = (fam: { sage: string; magma: string; wolfram: string; gap: string }) =>
        target === 'sagemath' ? `${name} = ${fam.sage}` : target === 'magma' ? `${name} := ${fam.magma};` : target === 'wolfram' ? `${name} = ${fam.wolfram};` : target === 'gap' ? `${name} := ${fam.gap};` : null
      if (g.form === 'named') {
        switch (g.family) {
          case 'cyclic': return named({ sage: `CyclicPermutationGroup(${g.n})`, magma: `CyclicGroup(${g.n})`, wolfram: `CyclicGroup[${g.n}]`, gap: `CyclicGroup(${g.n})` })
          case 'symmetric': return named({ sage: `SymmetricGroup(${g.n})`, magma: `SymmetricGroup(${g.n})`, wolfram: `SymmetricGroup[${g.n}]`, gap: `SymmetricGroup(${g.n})` })
          case 'alternating': return named({ sage: `AlternatingGroup(${g.n})`, magma: `AlternatingGroup(${g.n})`, wolfram: `AlternatingGroup[${g.n}]`, gap: `AlternatingGroup(${g.n})` })
          // 注意 GAP 的 DihedralGroup 参数是群阶（2n），Sage/Magma/Wolfram 是 n（群阶 2n）
          case 'dihedral': return named({ sage: `DihedralGroup(${g.n})`, magma: `DihedralGroup(${g.n})`, wolfram: `DihedralGroup[${g.n}]`, gap: `DihedralGroup(${2 * g.n})` })
        }
      }
      // 置换群
      switch (target) {
        case 'sagemath': return `${name} = PermutationGroup([${g.generators.map(x => `'${x}'`).join(', ')}])`
        case 'magma': return `${name} := PermutationGroup< ${g.degree} | ${g.generators.join(', ')} >;`
        case 'gap': return `${name} := Group(${g.generators.join(', ')});` // GAP 原生：Group((1,2,3), (1,2))
        case 'wolfram': {
          const cycles = g.generators.map(x => {
            const cs = [...x.matchAll(/\(\s*([\d\s,]+)\s*\)/g)].map(m => `{${m[1].split(',').map(t => t.trim()).join(', ')}}`)
            return `Cycles[{${cs.join(', ')}}]`
          })
          return `${name} = PermutationGroup[{${cycles.join(', ')}}];`
        }
        default: return null
      }
    }
    case 'liealg': {
      // 单李代数：Sage / Magma / GAP 有原生对象
      switch (target) {
        case 'sagemath': return `${name} = LieAlgebra(${fieldFor(o.field, target)}, cartan_type=['${o.ctype.series}', ${o.ctype.rank}])`
        case 'magma': return `${name} := LieAlgebra("${cartanName(o.ctype)}", ${fieldFor(o.field, target)});`
        case 'gap': return `${name} := SimpleLieAlgebra("${o.ctype.series}", ${o.ctype.rank}, ${fieldFor(o.field, target)});`
        default: return null
      }
    }
    case 'rootsys': {
      switch (target) {
        case 'sagemath': return `${name} = RootSystem(['${o.ctype.series}', ${o.ctype.rank}])`
        case 'magma': return `${name} := RootSystem("${cartanName(o.ctype)}");`
        case 'gap': return `${name} := RootSystem(SimpleLieAlgebra("${o.ctype.series}", ${o.ctype.rank}, Rationals));`
        default: return null
      }
    }
  }
}

/** 把共享函数表条目序列化为目标内核定义 */
export function serializeFunction(name: string, f: { params: string[]; expr: string }, target: KernelTarget): string | null {
  if (f.params.length === 0) {
    // 常量
    switch (target) {
      case 'magma': return `${name} := ${f.expr};`
      case 'fricas': return `${name} := ${f.expr}`
      case 'sagemath': case 'octave': case 'python': return `${name} = ${exprFor(f.expr, target)}`
      case 'wolfram': return `${name} = ${exprFor(f.expr, target)};`
      case 'singular': return `number ${name} = ${f.expr};`
      case 'gap': return `${name} := ${f.expr};`
      case 'openscad': return `${name} = ${exprFor(f.expr, target)};`
    }
  }
  const e = exprFor(f.expr, target)
  const ps = f.params.join(', ')
  switch (target) {
    case 'wolfram': return `${name}[${f.params.map(p => p + '_').join(', ')}] := ${e};`
    case 'sagemath': return `${name}(${ps}) = ${e}`
    case 'octave': return `${name} = @(${ps}) ${e};`
    case 'python': return `${name} = lambda ${ps}: ${e}`
    case 'magma': return `${name} := func< ${ps} | ${e} >;`
    case 'fricas': return `${name}(${ps}) == ${e}`
    case 'singular': return null // Singular 无函数概念；多项式请用 poly 对象
    case 'gap': return `${name} := function(${ps}) return ${e}; end;`
    case 'openscad': return `function ${name}(${ps}) = ${e};`
  }
}

/** 形参名 → 实参表达式的文本代入（词边界，实参加括号防止运算优先级漂移） */
export function substParams(expr: string, params: string[], args: string[]): string {
  let s = expr
  params.forEach((p, i) => {
    if (args[i] && args[i] !== p) s = s.replace(new RegExp(`\\b${p}\\b`, 'g'), () => `(${args[i]})`)
  })
  return s
}

/** 按顶层逗号切分实参列表（容忍一层 ()/[] 嵌套，如 f((x+1)*2, y[1])） */
function splitArgs(s: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) parts.push(cur)
  return parts.map(p => p.trim())
}

/**
 * 把表达式里引用到的共享函数内联为各自的函数体快照，使 `0.3*himmelblau`、
 * `0.01*f[x, y]`、`f + g`、`Plot3D[f + 1, …]` 这类任意组合表达式变成自包含表达式。
 * - 调用点 name(实参…) → 实参代入函数体；
 * - 裸名引用 → 整个函数体（形参即自由变量，供绘图范围赋值）；
 * - 多轮扫描展开链式引用；自引用（递归）名字跳过，避免内联发散。
 */
export function inlineSharedFunctions(expr: string, ctx: ExecContext): string {
  let out = expr
  for (let pass = 0; pass < 4; pass++) {
    let changed = false
    for (const [n, f] of ctx.functions) {
      const body = f.expr.replace(/;+\s*$/, '').trim()
      if (new RegExp(`\\b${n}\\b`).test(body)) continue // 自引用：内联会无限发散，保持原样
      let next = out
      if (f.params.length > 0) {
        // 先处理调用点（实参允许一层括号嵌套），再处理裸名
        const callRe = new RegExp(`\\b${n}\\s*\\(((?:[^()]|\\([^()]*\\))*)\\)`, 'g')
        next = next.replace(callRe, (_m, argStr: string) => `(${substParams(body, f.params, splitArgs(argStr))})`)
      }
      next = next.replace(new RegExp(`\\b${n}\\b(?!\\s*\\()`, 'g'), `(${body})`)
      if (next !== out) { out = next; changed = true }
    }
    if (!changed) break
  }
  return out
}

/**
 * 符号别名注册：`peaksScaled = 1 peaks` / `g = 2 f + 1` 这类 rhs 引用共享函数的赋值。
 * 本地数值求值对未登记符号抛 "Undefined symbol"，以往被静默吞掉，导致名字永远进不了
 * 共享函数表——之后 Plot3D 查不到定义、`peaksScaled[0,0]` 发给真实内核时也无定义可注入。
 * 这里把 rhs 里引用到的共享函数名逐字替换为各自的函数体快照（常量替换为数值文本），
 * 以同名函数登记。params 继承自被引用的函数（要求所有被引用的函数形参一致；纯常量
 * 组合则登记为常量）。返回是否成功登记。
 */
export function registerSymbolicAlias(
  name: string,
  rhsRaw: string,
  ctx: ExecContext,
  origin: string,
  convert: (s: string) => string,
): boolean {
  const rhs = convert(rhsRaw).trim().replace(/;+\s*$/, '')
  if (!rhs) return false
  const ids = [...identifiersOf(rhs)].filter(i => i !== name && !MATH_FUNCS.includes(i) && ctx.functions.has(i))
  if (!ids.length) return false
  // 调用点出现（name(…)）的共享函数引用不做别名：把函数体贴在调用括号前会得到
  // (函数体)(x, y) 的垃圾表达式（如 crit = Solve({D(f(x,y),x)…}) 曾因此污染共享表）。
  // 只有「裸名引用」的代数组合（0.3*f、2 f + 1、h = f）才登记别名；
  // 把共享函数当【函数】调用的 rhs 应交给真实内核求值，由符号变量表维持跨块连续。
  if (ids.some(id => new RegExp(`\\b${id}\\b\\s*\\(`).test(rhs))) return false
  const bareRe = (id: string) => new RegExp(`\\b${id}\\b(?!\\s*\\()`, 'g')
  const bareIds = ids.filter(id => bareRe(id).test(rhs))
  if (!bareIds.length) return false
  const fnIds = bareIds.filter(i => ctx.functions.get(i)!.params.length > 0)
  const paramLists = new Set(fnIds.map(i => ctx.functions.get(i)!.params.join(',')))
  if (paramLists.size > 1) return false // 多个不同形参表的函数引用：无法确定别名形参，放弃
  const params = fnIds.length ? [...ctx.functions.get(fnIds[0])!.params] : []
  let expr = rhs
  for (const id of bareIds) {
    // 防御：被引用的函数体若带尾部分号（旧会话残留数据），内联前先剥掉
    const body = ctx.functions.get(id)!.expr.replace(/;+\s*$/, '').trim()
    expr = expr.replace(bareRe(id), `(${body})`)
  }
  expr = expr.replace(/\s+/g, ' ').trim()
  // 别名表达式必须能被 mathjs 编译：含 @@、/.、-> 等 Wolfram 运算符的 rhs
  // （T = Expand[taylor @@ pts[[1]]]）内联出 `Expand((…) @@ pts((1)))` 这类非法 mathjs——
  // 硬登记会污染共享函数表（后续注入与绘图解析连环出错）。编译不过就交给符号变量表，
  // 由它保存原始 Wolfram 代码、在同族内核里原样重注入。
  try { math.compile(expr) } catch { return false }
  ctx.functions.set(name, { params, expr, origin })
  return true
}

/** 检测代码块自身是否定义了某个名字（避免注入遮蔽块内定义） */
function definesInBlock(code: string, name: string): boolean {
  const re = new RegExp(`(^|[\\n;])\\s*(?:poly\\s+|ideal\\s+|matrix\\s+|intvec\\s+|ring\\s+|def\\s+)?${name}\\s*(<[^>]*>)?\\s*(\\[[^\\]]*\\]\\s*)?(:?=|==|=\\s*@|=\\s*lambda)`, 'm')
  return re.test(code)
}

/** 代码中出现的标识符 */
function identifiersOf(code: string): Set<string> {
  const ids = new Set<string>()
  for (const m of code.matchAll(/\b[A-Za-z_]\w*\b/g)) ids.add(m[0])
  return ids
}

/**
 * 真实内核注入：扫描代码里引用到、但块内未定义的共享对象/函数，
 * 按依赖顺序（环 → 矩阵/向量 → 多项式 → 理想 → 群 → 李代数/根系 → 函数/常量）序列化后前置。
 * 返回注入后的代码与被注入的名字列表（供 UI 提示）。
 */
export function sharedInjection(target: KernelTarget, code: string, ctx: ExecContext): { code: string; names: string[] } {
  const ids = identifiersOf(code)
  // 传递闭包：符号代码（H = D[f[x,y],…];）里引用的共享函数/对象也要注入——
  // 否则只发送内层名字（MatrixForm[H] 截获后发 "H"）时，符号代码内部的 f 不会被识别为引用，
  // wolframscript 里 f 未定义，D 只能返回 Derivative[1,0][f] 这类未求值结果。
  // 仅沿「代码引用到的」符号代码展开（wanted 的传递闭包），不相关符号不牵连。
  if (ctx.symbolics || ctx.locals) {
    let grew = true
    while (grew) {
      grew = false
      if (ctx.symbolics) {
        for (const [name, s] of ctx.symbolics) {
          if (s.origin !== target || !ids.has(name) || definesInBlock(code, name)) continue
          for (const id of identifiersOf(s.code)) {
            if (!ids.has(id)) { ids.add(id); grew = true }
          }
        }
      }
      // 私有对象（t_local）同样沿引用扩张闭包：local 函数体引用 local 常量/共享函数时都要能解析
      if (ctx.locals) {
        for (const [name, l] of ctx.locals) {
          if (l.origin !== target || !ids.has(name) || definesInBlock(code, name)) continue
          for (const id of identifiersOf(l.code)) {
            if (!ids.has(id)) { ids.add(id); grew = true }
          }
        }
      }
    }
  }
  const lines: string[] = []
  const seen = new Set<string>()
  const push = (name: string, s: string | null) => {
    if (s && !seen.has(name)) { seen.add(name); lines.push(s) }
  }
  const wanted = (name: string) => ids.has(name) && !definesInBlock(code, name)

  // 传递闭包同样沿共享函数体展开：taylor 的函数体里调用 f 时，只引用 taylor 的块
  // 若不连带注入 f，新 wolframscript 进程里 f 未定义（SetDelayed 定义本身不报错，
  // 但 taylor 求值退回未求值的 Series[…]）。与上面符号表的闭包同规则：仅沿 wanted 扩张。
  let grewFns = true
  while (grewFns) {
    grewFns = false
    for (const [name, f] of ctx.functions) {
      if (!wanted(name)) continue
      for (const id of identifiersOf(f.expr)) {
        if (!ids.has(id)) { ids.add(id); grewFns = true }
      }
    }
  }

  // 环先行（多项式/理想依赖环变量）；多项式/理想注入时连带其所属环
  const pushRing = (ringName: string | null) => {
    if (!ringName) return
    const r = ctx.objects.get(ringName)
    if (r && r.kind === 'ring' && !definesInBlock(code, ringName)) push(ringName, serializeObject(ringName, r, target))
  }
  for (const [name, o] of ctx.objects) {
    if (o.kind === 'ring' && wanted(name)) push(name, serializeObject(name, o, target))
  }
  for (const kind of ['matrix', 'vector', 'poly', 'ideal', 'group', 'liealg', 'rootsys'] as const) {
    for (const [name, o] of ctx.objects) {
      if (o.kind === kind && wanted(name)) {
        if (o.kind === 'poly' || o.kind === 'ideal') {
          if (o.ring) pushRing(o.ring)
          else if (o.kind === 'poly' && o.vars.length && (target === 'singular' || target === 'magma' || target === 'sagemath')) {
            // 无环名的多项式（如 Singular 默认环里的 poly）：补一个承载环
            push('__tt_ring', serializeObject('__tt_ring', { kind: 'ring', field: 'QQ', vars: o.vars, order: 'dp', origin: '' }, target))
          }
          if (o.kind === 'ideal') {
            // 理想生成元若是已登记的多项式对象，一并注入其定义（含所属环）
            for (const g of o.gens) {
              const ref = ctx.objects.get(g)
              if (ref && ref.kind === 'poly' && !definesInBlock(code, g)) {
                if (ref.ring) pushRing(ref.ring)
                push(g, serializeObject(g, ref, target))
              }
            }
          }
        }
        push(name, serializeObject(name, o, target))
      }
    }
  }
  for (const [name, f] of ctx.functions) {
    if (wanted(name)) push(name, serializeFunction(name, f, target))
  }
  // 符号变量（crit = Solve[…] 等真实内核求值过的符号赋值）：原始语法原样重注入。
  // 仅限同族内核——mathjs 无法表达规则列表等符号对象，跨语言目标注入只会报语法错。
  // 放在函数注入之后：符号代码里可以引用已注入的共享函数。
  if (ctx.symbolics) {
    for (const [name, s] of ctx.symbolics) {
      if (s.origin !== target) continue
      if (ctx.functions.has(name)) continue // 同名函数/常量登记优先
      if (!wanted(name)) continue
      push(name, s.code)
    }
  }
  // 私有对象（t_local）：定义行逐字重注入，仅限定义它的内核（origin === target）。
  // 故意排在所有共享注入之后、且不受 seen 去重限制——同名时本内核的 local 后赋值覆盖共享值。
  // 跨 CAS 不可见：其它内核 origin 过滤在这里一步挡掉，序列化器完全不触碰 locals。
  if (ctx.locals) {
    for (const [name, l] of ctx.locals) {
      if (l.origin !== target) continue
      if (!wanted(name)) continue
      // 本块已包含该私有行的原文：它会原位执行（顺序即用户书写顺序），
      // 再注入一份到块首会让非幂等语句（如 count = count + 1）执行两次
      if (code.includes(l.code.trim())) continue
      lines.push(l.code)
      seen.add(name)
    }
  }
  if (!lines.length) return { code, names: [] }
  // 各内核的注释语法（GAP 也用 #）
  const comment =
    target === 'python' || target === 'sagemath' || target === 'gap' ? '# TinyTalk 共享对象注入'
    : target === 'wolfram' ? '(* TinyTalk 共享对象注入 *)'
    : target === 'singular' || target === 'fricas' || target === 'openscad' ? '// TinyTalk 共享对象注入'
    : '% TinyTalk 共享对象注入'
  return { code: `${comment}\n${lines.join('\n')}\n${code}`, names: [...seen] }
}

/** 兼容包装：只要注入后的代码 */
export function injectShared(target: KernelTarget, code: string, ctx: ExecContext): string {
  return sharedInjection(target, code, ctx).code
}
