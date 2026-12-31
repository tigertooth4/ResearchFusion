import { useMemo } from 'react'
import { create, all } from 'mathjs'

const math = create(all)

const W = 560
const H = 260
const PAD = 28
/** 初始均匀网格：先粗采，再按曲率递归细分——曲线「动作」集中在大区间的一小段时
 * （如 ParametricPlot 范围 {t,-50,50} 而曲线只在 |t|≲3 活动），均匀采样会把
 * 样本浪费在尾部、活动区只剩几十个折点（用户截图的多边形锯齿即由此产生） */
const COARSE = 160
const MAX_DEPTH = 14
const MAX_PTS = 8000

type Pt = [number, number]
/** 统一的取点函数：expr(x) 或 {fx(t), fy(t)}；非有限值/求值异常返回 null（笔触抬起） */
type EvalFn = (u: number) => Pt | null

function makeEval(expr?: string, fx?: string, fy?: string): EvalFn | null {
  if (fx && fy) {
    const cf = math.compile(fx)
    const cg = math.compile(fy)
    return (t) => {
      try {
        const x = Number(cf.evaluate({ t }))
        const y = Number(cg.evaluate({ t }))
        return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null
      } catch {
        return null
      }
    }
  }
  if (expr) {
    const c = math.compile(expr)
    return (x) => {
      try {
        const y = Number(c.evaluate({ x }))
        return Number.isFinite(y) ? [x, y] : null
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * 自适应采样：COARSE 点均匀网格起步，对「弦中点偏差 > tol」的区间递归二分。
 * tol 为数据单位的像素级容差（由粗采样包围盒估计），细分深度与总点数都有保险。
 */
function sampleAdaptive(f: EvalFn, u0: number, u1: number, tol: number): (Pt | null)[] {
  const out: (Pt | null)[] = [f(u0)]
  const refine = (a: number, b: number, pa: Pt | null, pb: Pt | null, depth: number): void => {
    if (out.length > MAX_PTS) { out.push(pb); return }
    if (pa && pb && depth < MAX_DEPTH) {
      const pm = f((a + b) / 2)
      if (pm) {
        const dx = pb[0] - pa[0], dy = pb[1] - pa[1]
        const chord = Math.hypot(dx, dy)
        // 中点到弦的距离 = |叉积| / 弦长；弦本身已短于 tol 的区间不再细分
        const dev = chord > 1e-12 ? Math.abs(dx * (pa[1] - pm[1]) - dy * (pa[0] - pm[0])) / chord : 0
        if (chord > tol && dev > tol) {
          const m = (a + b) / 2
          refine(a, m, pa, pm, depth + 1)
          refine(m, b, pm, pb, depth + 1)
          return
        }
      }
    }
    out.push(pb)
  }
  const step = (u1 - u0) / COARSE
  let prev = out[0] as Pt | null
  for (let i = 1; i <= COARSE; i++) {
    const pu = f(u0 + i * step)
    refine(u0 + (i - 1) * step, u0 + i * step, prev, pu, 0)
    prev = pu
  }
  return out
}

interface Props {
  /** 函数曲线：expr(x)，x ∈ x */
  expr?: string
  x?: [number, number]
  /** 参数曲线：fx(t), fy(t)，t ∈ t */
  fx?: string
  fy?: string
  t?: [number, number]
  /** 散点/折线：数据点集（ListPlot / ListLinePlot） */
  points?: [number, number][]
  join?: boolean
  /** 左上角标注（缺省为表达式本身） */
  label?: string
}

/** 轻量 SVG 二维图像：函数曲线 / 参数曲线 / 散点折线 */
export default function Plot2D({ expr, x, fx, fy, t, points, join, label }: Props) {
  const { path, dots, text, box } = useMemo(() => {
    try {
      // 1) 采样/收集数据点
      let pts: (Pt | null)[]
      if (points) {
        pts = points
      } else {
        const f = makeEval(expr, fx, fy)
        const range: [number, number] | null = t ?? x ?? null
        if (!f || !range) {
          return { path: '', dots: [] as string[], text: '', box: null as [number, number, number, number] | null }
        }
        // 粗采样估计包围盒 → 容差 = 盒对角尺度的 0.4%（约 1~2 个屏幕像素）
        let cx0 = Infinity, cx1 = -Infinity, cy0 = Infinity, cy1 = -Infinity
        for (let i = 0; i <= COARSE; i++) {
          const p = f(range[0] + (i / COARSE) * (range[1] - range[0]))
          if (!p) continue
          cx0 = Math.min(cx0, p[0]); cx1 = Math.max(cx1, p[0])
          cy0 = Math.min(cy0, p[1]); cy1 = Math.max(cy1, p[1])
        }
        const tol = Math.max(cx1 - cx0, cy1 - cy0, 1e-9) * 0.004
        pts = sampleAdaptive(f, range[0], range[1], tol)
      }

      // 2) 数据包围盒（退化时撑开；一个有限点都没有时给默认框只画坐标架）
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity
      for (const p of pts) {
        if (!p) continue
        xMin = Math.min(xMin, p[0]); xMax = Math.max(xMax, p[0])
        yMin = Math.min(yMin, p[1]); yMax = Math.max(yMax, p[1])
      }
      if (!Number.isFinite(xMin)) { xMin = -1; xMax = 1; yMin = -1; yMax = 1 }
      if (Math.abs(xMax - xMin) < 1e-12) { xMax += 1; xMin -= 1 }
      if (Math.abs(yMax - yMin) < 1e-12) { yMax += 1; yMin -= 1 }
      const sx = (v: number) => PAD + ((v - xMin) / (xMax - xMin)) * (W - 2 * PAD)
      const sy = (v: number) => H - PAD - ((v - yMin) / (yMax - yMin)) * (H - 2 * PAD)
      const toPx = (p: Pt) => `${sx(p[0]).toFixed(1)},${sy(p[1]).toFixed(1)}`

      // 3) 曲线路径：函数/参数曲线恒连接，非有限点处抬笔（M 重新落笔）——
      // 旧版把失败采样画成 y=0 的尖刺（tan 类间断函数会被横线贯穿）
      const wantLine = !points || join
      let path = ''
      if (wantLine) {
        let pen = false
        for (const p of pts) {
          if (!p) { pen = false; continue }
          path += `${pen ? 'L' : 'M'}${toPx(p)} `
          pen = true
        }
      }
      const dots = points ? pts.map(p => (p ? toPx(p) : '')).filter(Boolean) : []
      const text = label ?? expr ?? (fx && fy ? `{${fx}, ${fy}}` : '')
      const box: [number, number, number, number] = [xMin, xMax, yMin, yMax]
      return { path, dots, text, box }
    } catch {
      return { path: '', dots: [] as string[], text: '', box: null as [number, number, number, number] | null }
    }
  }, [expr, x, fx, fy, t, points, join, label])

  if (!box) return null
  const [xMin, xMax, yMin, yMax] = box
  const r = (v: number) => String(Math.abs(v) < 1e-10 ? 0 : +v.toPrecision(3))

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="cas-plot2d">
      {/* 坐标轴框 + 刻度标注 */}
      <rect x={PAD} y={PAD} width={W - 2 * PAD} height={H - 2 * PAD} fill="none" stroke="currentColor" strokeOpacity="0.25" />
      <text x={PAD} y={H - 8} fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="monospace">{r(xMin)}</text>
      <text x={W - PAD} y={H - 8} textAnchor="end" fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="monospace">{r(xMax)}</text>
      <text x={4} y={PAD + 10} fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="monospace">{r(yMax)}</text>
      <text x={4} y={H - PAD} fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="monospace">{r(yMin)}</text>
      {path && <path d={path} fill="none" stroke="var(--accent, #4f9cf9)" strokeWidth="2" />}
      {dots.map((d, i) => {
        const [a, b] = d.split(',')
        return <circle key={i} cx={a} cy={b} r="2.6" fill="var(--accent, #4f9cf9)" />
      })}
      {text && (
        <text x={PAD + 6} y={PAD - 8} fill="currentColor" fillOpacity="0.5" fontSize="11" fontFamily="monospace">
          {text}
        </text>
      )}
    </svg>
  )
}
