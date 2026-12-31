import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { create, all } from 'mathjs'
// ResearchFusion 暂无 TinyTalk 的 Graphics3D 图元类型；本组件当前只使用 expr/grid 等字段。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GfxPrim = any

const math = create(all)
const GRID = 64
const BOX = 40  // 归一化后包围盒最长边

interface Props {
  /** 显式曲面 z = expr(x, y) */
  expr?: string
  x?: [number, number]
  y?: [number, number]
  /** 参数曲面 (fx, fy, fz)(u, v) —— ParametricPlot3D 双范围形式 */
  fx?: string
  fy?: string
  fz?: string
  u?: [number, number]
  v?: [number, number]
  /** 参数曲线 (fx, fy, fz)(t) —— ParametricPlot3D 单范围形式 */
  t?: [number, number]
  /** 内核数值网格（符号绘图体探针结果）：zs[j][i] = z(xs[i], ys[j])，跳过本地采样 */
  grid?: { xs: number[]; ys: number[]; zs: number[][] }
  /** Show[Plot3D[…], Plot3D[…]] 多层叠加：每层是表达式层或网格层 */
  layers?: { expr?: string; x?: [number, number]; y?: [number, number]; grid?: { xs: number[]; ys: number[]; zs: number[][] } }[]
  /** Show[Table[ParametricPlot3D[…]]] 多条三维曲线同场景（可与曲面层叠加） */
  curves?: { fx: string; fy: string; fz: string; t: [number, number] }[]
  /** Show[ParametricPlot3D[…, {t,a,b}, {u,c,d}]] 参数曲面组（同场景叠加） */
  paramSurfs?: { fx: string; fy: string; fz: string; u: [number, number]; v: [number, number] }[]
  /** Show[Graphics3D[…], …] 三维图元（含 2D 提升到 z=0 平面的内容） */
  prims?: GfxPrim[]
  height?: number
}

/** 生成文字标签精灵（用于坐标轴刻度数字） */
function makeLabel(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas')
  canvas.width = 128
  canvas.height = 48
  const ctx = canvas.getContext('2d')!
  ctx.font = '28px "Helvetica Neue", Arial, sans-serif'
  ctx.fillStyle = '#111'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, 64, 24)
  const tex = new THREE.CanvasTexture(canvas)
  tex.minFilter = THREE.LinearFilter
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: true }))
  sprite.scale.set(6.4, 2.4, 1)
  return sprite
}

/** 所有三维图元的数据坐标包围盒（移植自 Graphics3D，场景归一化用） */
function primBounds(prims: GfxPrim[]): [V3, V3] {
  const lo: V3 = [Infinity, Infinity, Infinity]
  const hi: V3 = [-Infinity, -Infinity, -Infinity]
  const eatB = (p: number[], r = 0) => {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], (p[k] ?? 0) - r)
      hi[k] = Math.max(hi[k], (p[k] ?? 0) + r)
    }
  }
  for (const p of prims) {
    switch (p.kind) {
      case 'sphere': eatB(p.center ?? [0, 0, 0], p.radius ?? 1); break
      case 'cuboid': {
        const [a, b] = p.corners ?? [[0, 0, 0], [1, 1, 1]]
        eatB(a); eatB(b); break
      }
      case 'cylinder':
      case 'cone': {
        const base = p.base ?? [0, 0, 0]
        const axis = p.axis ?? [0, 0, 1]
        eatB(base, p.radius ?? 1)
        eatB([base[0] + axis[0], base[1] + axis[1], base[2] + axis[2]], p.radius ?? 1)
        break
      }
      default:
        for (const q of p.pts ?? []) eatB(q)
    }
  }
  if (!Number.isFinite(lo[0])) { lo[0] = -1; lo[1] = -1; lo[2] = -1; hi[0] = 1; hi[1] = 1; hi[2] = 1 }
  return [lo, hi]
}

/** Mathematica 默认曲面配色：底部浅米 → 顶部橙色 */
function mmaColor(t: number, out: THREE.Color) {
  const stops = [
    [0xfb / 255, 0xe8 / 255, 0xc8 / 255],
    [0xf6 / 255, 0xbd / 255, 0x75 / 255],
    [0xee / 255, 0x8f / 255, 0x34 / 255],
  ]
  const seg = t < 0.5 ? 0 : 1
  const u = t < 0.5 ? t * 2 : (t - 0.5) * 2
  const a = stops[seg]
  const b = stops[seg + 1]
  out.setRGB(a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u)
}

function fmtTick(v: number): string {
  const r = Math.abs(v) < 1e-10 ? 0 : +v.toPrecision(3)
  return String(r)
}

type V3 = [number, number, number]

/**
 * Wolfram 原生风格三维渲染（Plot3D / ParametricPlot3D）：
 * 白色背景、黑色盒式坐标轴（带刻度与数值标签）、Mathematica 米黄→橙渐变
 * + 细网格线，鼠标拖拽旋转 / 滚轮缩放。参数曲线为蓝色线框。
 */
export default function WolframPlot3D({ expr, x, y, fx, fy, fz, u, v, t, grid, layers, curves, paramSurfs, prims, height = 320 }: Props) {
  const mountRef = useRef<HTMLDivElement>(null)
  /* 单曲线（curve3d）视为曲线组的一元情形，统一走多曲线路径 */
  const curveList = curves ?? (fx && fy && fz && t ? [{ fx, fy, fz, t }] : [])
  const deps = [expr, x, y, fx, fy, fz, u, v, t, grid, layers, curves, paramSurfs, prims, height]

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    // preserveDrawingBuffer：允许导出按钮对画布截图（toBlob）
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(mount.clientWidth, height)
    mount.appendChild(renderer.domElement)

    const scene3 = new THREE.Scene()
    scene3.background = new THREE.Color(0xffffff)
    const camera = new THREE.PerspectiveCamera(28, mount.clientWidth / height, 0.1, 4000)
    camera.position.set(70, 62, 108)

    scene3.add(new THREE.AmbientLight(0xffffff, 1.05))
    const dir = new THREE.DirectionalLight(0xffffff, 0.55)
    dir.position.set(40, 80, 20)
    scene3.add(dir)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true

    let disposed = false

    // 表达式编译失败等早期失败：就地卸载渲染器（此时 ResizeObserver 尚未创建）
    const fail = () => {
      disposed = true
      controls.dispose()
      renderer.dispose()
      if (renderer.domElement.parentNode === mount) mount!.removeChild(renderer.domElement)
      return undefined
    }

    // ---- 采样网格：positions[k] = 第 k 条曲线；posLayers = 显式曲面层；posParams = 参数曲面 ----
    const positions: V3[][] = []
    const posLayers: V3[][][] = []
    const posParams: V3[][][] = []
    let ranges: [number, number][] = [[Infinity, -Infinity], [Infinity, -Infinity], [Infinity, -Infinity]]
    const eat = (p: V3) => {
      for (let k = 0; k < 3; k++) {
        ranges[k][0] = Math.min(ranges[k][0], p[k])
        ranges[k][1] = Math.max(ranges[k][1], p[k])
      }
    }

    if (curveList.length) {
      // 参数曲线组：每条曲线稠密采样成一条折线（positions[k] = 第 k 条曲线）
      const NT = 600
      for (const c of curveList) {
        let cf: { evaluate: (s: Record<string, number>) => unknown }
        let cg: { evaluate: (s: Record<string, number>) => unknown }
        let ch: { evaluate: (s: Record<string, number>) => unknown }
        try {
          cf = math.compile(c.fx) as unknown as typeof cf
          cg = math.compile(c.fy) as unknown as typeof cg
          ch = math.compile(c.fz) as unknown as typeof ch
        } catch { return fail() }
        const [t0, t1] = c.t
        const row: V3[] = []
        for (let i = 0; i <= NT; i++) {
          const tv = t0 + (i / NT) * (t1 - t0)
          let p: V3 = [0, 0, 0]
          try {
            const a = Number(cf.evaluate({ t: tv }))
            const b = Number(cg.evaluate({ t: tv }))
            const cc = Number(ch.evaluate({ t: tv }))
            p = [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0, Number.isFinite(cc) ? cc : 0]
          } catch { /* 保持 0 */ }
          row.push(p)
          eat(p)
        }
        positions.push(row)
      }
    }
    // 参数曲面（单个 param3d 与 Show 场景的 paramSurfs 统一走这里）：采 (u, v) 网格
    const surfSpecs = [
      ...(fx && fy && fz && u && v ? [{ fx, fy, fz, u, v }] : []),
      ...(paramSurfs ?? []),
    ]
    for (const ps of surfSpecs) {
      let cf: { evaluate: (s: Record<string, number>) => unknown }
      let cg: { evaluate: (s: Record<string, number>) => unknown }
      let ch: { evaluate: (s: Record<string, number>) => unknown }
      try {
        cf = math.compile(ps.fx) as unknown as typeof cf
        cg = math.compile(ps.fy) as unknown as typeof cg
        ch = math.compile(ps.fz) as unknown as typeof ch
      } catch { return fail() }
      const [u0, u1] = ps.u
      const [v0, v1] = ps.v
      const gridPts: V3[][] = []
      for (let j = 0; j <= GRID; j++) {
        const row: V3[] = []
        const vv = v0 + (j / GRID) * (v1 - v0)
        for (let i = 0; i <= GRID; i++) {
          const uu = u0 + (i / GRID) * (u1 - u0)
          let p: V3 = [0, 0, 0]
          try {
            const a = Number(cf.evaluate({ u: uu, v: vv }))
            const b = Number(cg.evaluate({ u: uu, v: vv }))
            const c = Number(ch.evaluate({ u: uu, v: vv }))
            p = [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0, Number.isFinite(c) ? c : 0]
          } catch { /* 保持 0 */ }
          row.push(p)
          eat(p)
        }
        gridPts.push(row)
      }
      posParams.push(gridPts)
    }
    {
      // 显式曲面层（Show 叠加 or 单层）：每层是表达式层（本地采样）或内核数值网格层。
      // 与曲线/参数曲面相互独立——Show[Plot3D[…], Table[ParametricPlot3D[…]]] 可同场景叠加
      const layerSpecs = layers ?? (grid ? [{ grid }] : expr && x && y ? [{ expr, x, y }] : [])
      for (const layer of layerSpecs) {
        const lp: V3[][] = []
        if (layer.grid && layer.grid.xs.length >= 2 && layer.grid.ys.length >= 2) {
          // 内核数值网格：直接铺点（奇点已由探针侧置 0），不再本地采样
          for (let j = 0; j < layer.grid.ys.length; j++) {
            const row: V3[] = []
            for (let i = 0; i < layer.grid.xs.length; i++) {
              const z = layer.grid.zs[j]?.[i]
              row.push([layer.grid.xs[i], layer.grid.ys[j], typeof z === 'number' && Number.isFinite(z) ? z : 0])
            }
            lp.push(row)
          }
        } else if (layer.expr && layer.x && layer.y) {
          // 显式曲面 z = f(x, y)
          let compiled: { evaluate: (s: Record<string, number>) => unknown }
          try {
            compiled = math.compile(layer.expr) as unknown as typeof compiled
          } catch { return fail() }
          const [x0, x1] = layer.x
          const [y0, y1] = layer.y
          for (let j = 0; j <= GRID; j++) {
            const row: V3[] = []
            const yv = y0 + (j / GRID) * (y1 - y0)
            for (let i = 0; i <= GRID; i++) {
              const xv = x0 + (i / GRID) * (x1 - x0)
              let z = 0
              try {
                const val = Number(compiled.evaluate({ x: xv, y: yv }))
                z = Number.isFinite(val) ? val : 0
              } catch { z = 0 }
              row.push([xv, yv, z])
            }
            lp.push(row)
          }
        } else {
          return fail()
        }
        posLayers.push(lp)
        for (const row of lp) for (const p of row) eat(p)
      }
      // 图元不采样，但其包围盒要并入场景范围（坐标轴盒按全部内容计算）
      if (prims?.length) {
        const [lo, hi] = primBounds(prims)
        eat(lo); eat(hi)
      }
      if (!positions.length && !posLayers.length && !posParams.length && !prims?.length) return fail()
    }

    // 退化维度撑开，避免除零
    for (const rg of ranges) {
      if (Math.abs(rg[1] - rg[0]) < 1e-12) { rg[0] -= 1; rg[1] += 1 }
    }
    // 归一化：包围盒最长边 = BOX，XY 居中、Z 从 0 起
    const spans = ranges.map(rg => rg[1] - rg[0])
    const scale = BOX / Math.max(spans[0], spans[1], spans[2] * 1.4)
    const W = spans[0] * scale
    const D = spans[1] * scale
    const H = spans[2] * scale
    const px = (xv: number) => (xv - (ranges[0][0] + ranges[0][1]) / 2) * scale
    const py = (yv: number) => (yv - (ranges[1][0] + ranges[1][1]) / 2) * scale
    const pz = (zv: number) => (zv - ranges[2][0]) * scale
    const toScene = (p: V3): V3 => [px(p[0]), pz(p[2]), py(p[1])]

    if (positions.length) {
      // ---- 参数曲线组：仅折线（无标记点）；多曲线用调色板逐条区分，单曲线保持 Wolfram 蓝 ----
      const curvePalette = [0x2f6fdb, 0xd47f4a, 0x4ad48a, 0xb44ad4, 0x4a7fd4, 0xd4c44a, 0x4ad4c4, 0xd44a7f, 0x8a4ad4, 0x6ad44a, 0xd44a4a, 0x4a8ad4]
      const multi = positions.length > 1
      positions.forEach((row, ci) => {
        const col = multi ? curvePalette[ci % curvePalette.length] : 0x2f6fdb
        const pts: number[] = []
        for (const p of row) pts.push(...toScene(p))
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
        scene3.add(new THREE.Line(geo, new THREE.LineBasicMaterial({ color: col })))
      })
    }
    if (posLayers.length || posParams.length) {
      // ---- 曲面网格：显式层 + 参数曲面统一渲染（第 0 张 Mathematica 米黄→橙渐变，其余调色板半透明） ----
      const overlayPalette = [0x4a7fd4, 0xd47f4a, 0x4ad48a, 0xb44ad4]
      const allSurfs: V3[][][] = [...posLayers, ...posParams]
      allSurfs.forEach((lp, li) => {
        const flat: number[] = []
        const colors: number[] = []
        const color = new THREE.Color()
        const solid = new THREE.Color(overlayPalette[(li - 1 + overlayPalette.length) % overlayPalette.length])
        const rows = lp.length
        const cols = lp[0].length
        for (let j = 0; j < rows; j++) {
          for (let i = 0; i < cols; i++) {
            const p = lp[j][i]
            flat.push(...toScene(p))
            if (li === 0) {
              mmaColor((p[2] - ranges[2][0]) / spans[2], color)
            } else {
              color.copy(solid)
            }
            colors.push(color.r, color.g, color.b)
          }
        }
        const indices: number[] = []
        for (let j = 0; j < rows - 1; j++) {
          for (let i = 0; i < cols - 1; i++) {
            const a = j * cols + i
            indices.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1)
          }
        }
        const geo = new THREE.BufferGeometry()
        geo.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3))
        geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3))
        geo.setIndex(indices)
        geo.computeVertexNormals()
        const mesh = new THREE.Mesh(
          geo,
          new THREE.MeshPhongMaterial({
          vertexColors: true, side: THREE.DoubleSide, shininess: 18,
            transparent: li > 0, opacity: li > 0 ? 0.88 : 1,
            polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
          }),
        )
        scene3.add(mesh)

        // ---- Mathematica 风格的细网格线 ----
        const meshPts: number[] = []
        const step = 4  // 每 4 格一条网格线
        for (let j = 0; j < rows; j += step) {
          for (let i = 0; i < cols - 1; i++) {
            meshPts.push(...toScene(lp[j][i]), ...toScene(lp[j][i + 1]))
          }
        }
        for (let i = 0; i < cols; i += step) {
          for (let j = 0; j < rows - 1; j++) {
            meshPts.push(...toScene(lp[j][i]), ...toScene(lp[j + 1][i]))
          }
        }
        const meshGeo = new THREE.BufferGeometry()
        meshGeo.setAttribute('position', new THREE.Float32BufferAttribute(meshPts, 3))
        scene3.add(new THREE.LineSegments(
          meshGeo,
          new THREE.LineBasicMaterial({
            color: li === 0 ? 0x8a7a63 : solid,
            transparent: true,
            opacity: li === 0 ? 0.45 : 0.3,
          }),
        ))
      })
    }

    // ---- 三维图元（Show[Graphics3D[…]] 等）：与曲面/曲线同场景，几何尺寸随场景归一化 ----
    if (prims?.length) {
      const v3p = (a: number[]): V3 => [a[0] ?? 0, a[1] ?? 0, a[2] ?? 0]
      const matOf = (p: GfxPrim, fallback: number) => new THREE.MeshPhongMaterial({
        color: p.color ?? fallback,
        transparent: p.opacity !== undefined,
        opacity: p.opacity ?? 1,
        side: THREE.DoubleSide,
        shininess: 24,
      })
      try {
        for (const p of prims) {
          switch (p.kind) {
            case 'sphere': {
              const m = new THREE.Mesh(
                new THREE.SphereGeometry((p.radius ?? 1) * scale, 32, 24),
                matOf(p, 0xd9c9a8),
              )
              m.position.set(...toScene(v3p(p.center ?? [0, 0, 0])))
              scene3.add(m)
              break
            }
            case 'cuboid': {
              const [a, b] = p.corners ?? [[0, 0, 0], [1, 1, 1]]
              const size: V3 = [(b[0]! - a[0]!) * scale, (b[2]! - a[2]!) * scale, (b[1]! - a[1]!) * scale]
              const m = new THREE.Mesh(new THREE.BoxGeometry(...size), matOf(p, 0xd9c9a8))
              m.position.set(...toScene([(a[0]! + b[0]!) / 2, (a[1]! + b[1]!) / 2, (a[2]! + b[2]!) / 2]))
              scene3.add(m)
              break
            }
            case 'cylinder':
            case 'cone': {
              const base = v3p(p.base ?? [0, 0, 0])
              const axis = v3p(p.axis ?? [0, 0, 1])
              const h = Math.hypot(...axis) * scale
              const r = (p.radius ?? 1) * scale
              if (h < 1e-9 || r < 1e-9) break
              const geo = p.kind === 'cylinder'
                ? new THREE.CylinderGeometry(r, r, h, 32)
                : new THREE.ConeGeometry(r, h, 32)
              const m = new THREE.Mesh(geo, matOf(p, 0xd9c9a8))
              const tip: V3 = [base[0] + axis[0], base[1] + axis[1], base[2] + axis[2]]
              const dirV = new THREE.Vector3(...toScene(tip)).sub(new THREE.Vector3(...toScene(base))).normalize()
              m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dirV)
              m.position.copy(new THREE.Vector3(...toScene(base)).add(new THREE.Vector3(...toScene(tip))).multiplyScalar(0.5))
              scene3.add(m)
              break
            }
            case 'polygon': {
              const pts = (p.pts ?? []).map((q: number[]) => toScene(v3p(q)))
              if (pts.length < 3) break
              const flat: number[] = []
              for (let i = 1; i < pts.length - 1; i++) flat.push(...pts[0]!, ...pts[i]!, ...pts[i + 1]!)
              const geo = new THREE.BufferGeometry()
              geo.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3))
              geo.computeVertexNormals()
              scene3.add(new THREE.Mesh(geo, matOf(p, 0x4c78a8)))
              break
            }
            case 'line': {
              const flat: number[] = []
              for (const q of p.pts ?? []) flat.push(...toScene(v3p(q)))
              const geo = new THREE.BufferGeometry()
              geo.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3))
              scene3.add(new THREE.Line(geo, new THREE.LineBasicMaterial({
                color: p.color ?? 0x222222,
                transparent: p.opacity !== undefined,
                opacity: p.opacity ?? 1,
              })))
              break
            }
            case 'point': {
              const flat: number[] = []
              for (const q of p.pts ?? []) flat.push(...toScene(v3p(q)))
              const geo = new THREE.BufferGeometry()
              geo.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3))
              scene3.add(new THREE.Points(geo, new THREE.PointsMaterial({
                color: p.color ?? 0x222222, size: 5, sizeAttenuation: false,
                transparent: p.opacity !== undefined, opacity: p.opacity ?? 1,
              })))
              break
            }
            default: break
          }
        }
      } catch { return fail() }
    }

    // ---- 盒式坐标轴（Boxed -> True）：12 条黑边 ----
    const hx = W / 2; const hz = D / 2
    const corners = [
      [-hx, 0, -hz], [hx, 0, -hz], [hx, 0, hz], [-hx, 0, hz],
      [-hx, H, -hz], [hx, H, -hz], [hx, H, hz], [-hx, H, hz],
    ]
    const edges = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ]
    const boxPts: number[] = []
    for (const [a, b] of edges) boxPts.push(...corners[a], ...corners[b])
    const boxGeo = new THREE.BufferGeometry()
    boxGeo.setAttribute('position', new THREE.Float32BufferAttribute(boxPts, 3))
    scene3.add(new THREE.LineSegments(boxGeo, new THREE.LineBasicMaterial({ color: 0x222222 })))

    // ---- 刻度与数值标签（按数据实际范围） ----
    const N_TICKS = 5
    const tickPts: number[] = []
    const tick = (ax: number, ay: number, az: number, dx: number, dy: number, dz: number) => {
      tickPts.push(ax, ay, az, ax + dx, ay + dy, az + dz)
    }
    const labels: { pos: [number, number, number]; text: string }[] = []
    for (let i = 0; i < N_TICKS; i++) {
      const tt = i / (N_TICKS - 1)
      // x：底面前棱（z = +hz）
      const xv = ranges[0][0] + tt * spans[0]
      tick(px(xv), 0, hz, 0, -1.6, 0)
      labels.push({ pos: [px(xv), -4.2, hz], text: fmtTick(xv) })
      // y：底面右棱（x = +hx）
      const yv = ranges[1][0] + tt * spans[1]
      tick(hx, 0, py(yv), 1.6, 0, 0)
      labels.push({ pos: [hx + 4.2, 0, py(yv)], text: fmtTick(yv) })
      // z：前左竖棱（x = -hx, z = +hz）
      const zv = ranges[2][0] + tt * spans[2]
      tick(-hx, pz(zv), hz, -1.6, 0, 0)
      labels.push({ pos: [-hx - 4.6, pz(zv), hz], text: fmtTick(zv) })
    }
    const tickGeo = new THREE.BufferGeometry()
    tickGeo.setAttribute('position', new THREE.Float32BufferAttribute(tickPts, 3))
    scene3.add(new THREE.LineSegments(tickGeo, new THREE.LineBasicMaterial({ color: 0x222222 })))
    for (const l of labels) {
      const s = makeLabel(l.text)
      s.position.set(...l.pos)
      scene3.add(s)
    }

    ;(function loop() {
      if (disposed) return
      requestAnimationFrame(loop)
      controls.update()
      renderer.render(scene3, camera)
    })()

    const onResize = () => {
      camera.aspect = mount!.clientWidth / height
      camera.updateProjectionMatrix()
      renderer.setSize(mount!.clientWidth, height)
    }
    const ro = new ResizeObserver(onResize)
    ro.observe(mount)

    function cleanup() {
      disposed = true
      ro.disconnect()
      controls.dispose()
      renderer.dispose()
      if (renderer.domElement.parentNode === mount) mount!.removeChild(renderer.domElement)
    }
    return cleanup
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  return <div ref={mountRef} className="cas-plot3d" style={{ height }} />
}
