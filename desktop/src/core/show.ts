/**
 * Show model and simulator. A port of litebee/show.py: the same path model, segment by segment, so the numbers
 * match the Python simulator (desktop/tests/show.test.ts compares them with values exported from Python).
 *
 * Position is a QR-mat cell (code = col + 12 * row, 40 cm cells), heights are cm, step durations seconds.
 * Model assumptions, guesses and not measured: a drone starts under its first target cell on the ground, landing
 * takes the step's own seconds, a circle is centred between two cells and `count` is in half turns.
 */
export const CELL_CM = 40
export const GRID_W = 12
export const GRID_CELLS = GRID_W * GRID_W

export type StepKind = 'calibrate' | 'takeoff' | 'rgb' | 'code' | 'code_z' | 'set_z' | 'circle' | 'circle_z' | 'land' | 'buzz'

export interface Step {
  kind: StepKind
  seconds: number
  args: Record<string, any>
  line: number | null
}

export interface ShowData {
  name: string
  drones: Record<string, Step[]>
}

export type Vec3 = [number, number, number]

/** One straight (or circle-chord) piece of a drone's path: [t0, t1], from p0 to p1, made by step `step`. */
export interface Segment {
  t0: number
  t1: number
  p0: Vec3
  p1: Vec3
  kind: StepKind
  step: number
}

export type Rgb = [number, number, number]

/** Cell number to (x, y) in cm: x along the columns, y along the rows. */
export function cellXY(code: number): [number, number] {
  return [(code % GRID_W) * CELL_CM, Math.floor(code / GRID_W) * CELL_CM]
}

/** Cell under a point (cm), or null outside the mat. Midpoints go to the higher index on each axis. */
export function cellFromXY(x: number, y: number): number | null {
  const col = Math.round(x / CELL_CM)
  const row = Math.round(y / CELL_CM)
  return col >= 0 && col < GRID_W && row >= 0 && row < GRID_W ? col + GRID_W * row : null
}

export function droneDuration(steps: Step[]): number {
  return steps.reduce((sum, s) => sum + s.seconds, 0)
}

export function circleDirection(rotate: unknown): 'cw' | 'ccw' | null {
  if (rotate === 0 || rotate === false) return 'cw'
  if (rotate === 1 || rotate === true) return 'ccw'
  const direction = typeof rotate === 'string' ? rotate.toLowerCase() : null
  return direction === 'cw' || direction === 'ccw' ? direction : null
}

export const circleDirectionProblem = (line: number | null): string =>
  `Направление круга (строка ${line}) должно быть cw, ccw, 0 или 1`

export function circleGeometry(step: Step, x: number, y: number) {
  const direction = circleDirection(step.args.rotate)
  if (direction === null) throw new Error(circleDirectionProblem(step.line))
  const [ax, ay] = cellXY(step.args.cell1)
  const [bx, by] = cellXY(step.args.cell2)
  const cx = (ax + bx) / 2
  const cy = (ay + by) / 2
  const radius = Math.hypot(x - cx, y - cy)
  const sweep = (direction === 'cw' ? -1 : 1) * Math.PI * (step.args.count ?? 1)
  return { cx, cy, radius, sweep }
}

/** XY extrema inside the arc, between its endpoints. */
export function circleExtrema(step: Step, x: number, y: number): [number, number][] {
  const { cx, cy, radius, sweep } = circleGeometry(step, x, y)
  const start = Math.atan2(y - cy, x - cx)
  const turn = 2 * Math.PI
  const extrema: [number, number][] = []
  for (const angle of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
    const delta = sweep >= 0 ? angle - start : start - angle
    const offset = ((delta % turn) + turn) % turn
    if (offset <= Math.abs(sweep)) extrema.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)])
  }
  return extrema
}

/** Piecewise path of a drone, as in Drone.path(). */
export function dronePath(steps: Step[]): Segment[] {
  const first = steps.find((s) => 'cell' in s.args)
  let [x, y] = first ? cellXY(first.args.cell) : [0, 0]
  let z = 0
  let t = 0
  const out: Segment[] = []
  steps.forEach((s, idx) => {
    const t1 = t + s.seconds
    let nx = x
    let ny = y
    let nz = z
    if (s.kind === 'takeoff' || s.kind === 'set_z') {
      nz = s.args.z
    } else if (s.kind === 'code') {
      ;[nx, ny] = cellXY(s.args.cell)
    } else if (s.kind === 'code_z') {
      ;[nx, ny] = cellXY(s.args.cell)
      nz = s.args.z
    } else if (s.kind === 'land') {
      nz = 0
    } else if (s.kind === 'circle' || s.kind === 'circle_z') {
      // The centre is the midpoint of the two cells; `count` is in half turns, so the drone orbits through its
      // current position. Which way "cw" turns on the mat is a guess.
      const { cx, cy, radius: r, sweep } = circleGeometry(s, x, y)
      const aStart = Math.atan2(y - cy, x - cx)
      const dz = s.args.dz ?? 0
      const n = Math.max(8, Math.trunc(s.seconds * 10))
      for (let i = 0; i < n; i++) {
        const a0 = aStart + (sweep * i) / n
        const a1 = aStart + (sweep * (i + 1)) / n
        out.push({
          t0: t + (s.seconds * i) / n,
          t1: t + (s.seconds * (i + 1)) / n,
          p0: [cx + r * Math.cos(a0), cy + r * Math.sin(a0), z + (dz * i) / n],
          p1: [cx + r * Math.cos(a1), cy + r * Math.sin(a1), z + (dz * (i + 1)) / n],
          kind: s.kind,
          step: idx,
        })
      }
      x = cx + r * Math.cos(aStart + sweep)
      y = cy + r * Math.sin(aStart + sweep)
      z += dz
      t = t1
      return
    }
    out.push({ t0: t, t1, p0: [x, y, z], p1: [nx, ny, nz], kind: s.kind, step: idx })
    x = nx
    y = ny
    z = nz
    t = t1
  })
  return out
}

/** First index whose end time is >= t (Python's bisect_left over the segment ends). */
function firstEndAtOrAfter(path: Segment[], t: number): number {
  let lo = 0
  let hi = path.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (path[mid].t1 < t) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Index of the segment that holds time t (path.length once the show is over). */
export const segmentIndexAt = firstEndAtOrAfter

export function positionAt(path: Segment[], t: number): Vec3 {
  const last = path.at(-1)
  if (!last) return [0, 0, 0]
  if (t >= last.t1) return last.p1
  const i = firstEndAtOrAfter(path, t)
  return segmentPosition(path[i], t)
}

function segmentPosition({ t0, t1, p0, p1 }: LinearSegment, t: number): Vec3 {
  const k = t1 === t0 ? 0 : (t - t0) / (t1 - t0)
  return [p0[0] + (p1[0] - p0[0]) * k, p0[1] + (p1[1] - p0[1]) * k, p0[2] + (p1[2] - p0[2]) * k]
}

/** The step being executed at time t (null for an empty program). */
export function stepAt(steps: Step[], path: Segment[], t: number): Step | null {
  if (path.length === 0) return null
  const i = Math.min(firstEndAtOrAfter(path, t), path.length - 1)
  return steps[path[i].step]
}

/** LED colour at time t: [name, rgb]; the LED is off until the first rgb step. */
export function colorAt(steps: Step[], t: number): [string, Rgb] {
  let cur: [string, Rgb] = ['black', [0, 0, 0]]
  let now = 0
  for (const s of steps) {
    if (now > t) break
    if (s.kind === 'rgb') cur = [s.args.color, s.args.rgb]
    now += s.seconds
  }
  return cur
}

export interface DroneModel {
  number: number
  steps: Step[]
  path: Segment[]
  duration: number
}

export interface Show {
  name: string
  drones: DroneModel[]
  duration: number
  stepCount: number
}

export function buildShow(data: ShowData): Show {
  const drones = Object.entries(data.drones)
    .map(([key, steps]) => ({ number: Number(key), steps, path: dronePath(steps), duration: droneDuration(steps) }))
    .sort((a, b) => a.number - b.number)
  return {
    name: data.name,
    drones,
    duration: drones.reduce((m, d) => Math.max(m, d.duration), 0),
    stepCount: drones.reduce((n, d) => n + d.steps.length, 0),
  }
}

export function positionsAt(show: Show, t: number): Map<number, Vec3> {
  return new Map(show.drones.map((d) => [d.number, positionAt(d.path, t)]))
}

export interface Approach {
  distance: number
  t: number
  a: number
  b: number
}

type LinearSegment = Pick<Segment, 't0' | 't1' | 'p0' | 'p1'>
const TIME_EPSILON = 1e-9

function approachPath(path: Segment[], end: number) {
  const last = path.at(-1)
  const origin: Vec3 = [0, 0, 0]
  const start = path[0]?.p0 ?? origin
  const finish = last?.p1 ?? origin
  const segments: LinearSegment[] = path.filter((s) => s.t0 < s.t1)
  const t = last?.t1 ?? 0
  if (t < end) segments.push({ t0: t, t1: end, p0: finish, p1: finish })
  return { start, finish, segments }
}

const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

function pairApproach(pathA: ReturnType<typeof approachPath>, pathB: ReturnType<typeof approachPath>, endTime: number) {
  const initial = subtract(pathA.start, pathB.start)
  let bestSq = dot(initial, initial)
  let bestT = 0
  let i = 0, j = 0
  while (i < pathA.segments.length && j < pathB.segments.length) {
    const a = pathA.segments[i], b = pathB.segments[j]
    const lo = Math.max(a.t0, b.t0)
    const hi = Math.min(a.t1, b.t1)
    // Each shared interval compares the same side of every jump at its endpoints.
    if (hi - lo > TIME_EPSILON) {
      const start = subtract(segmentPosition(a, lo), segmentPosition(b, lo))
      const end = subtract(segmentPosition(a, hi), segmentPosition(b, hi))
      const delta = subtract(end, start)
      const lengthSq = dot(delta, delta)
      // Minimize the squared length of the relative position on the shared interval.
      const k = lengthSq ? Math.max(0, Math.min(1, -dot(start, delta) / lengthSq)) : 0
      const nearest: Vec3 = [start[0] + k * delta[0], start[1] + k * delta[1], start[2] + k * delta[2]]
      const distanceSq = dot(nearest, nearest)
      const t = lo + (hi - lo) * k
      if (distanceSq < bestSq || (distanceSq === bestSq && t < bestT)) {
        bestSq = distanceSq
        bestT = t
      }
    }
    if (a.t1 <= b.t1 + TIME_EPSILON) i++
    if (b.t1 <= a.t1 + TIME_EPSILON) j++
  }
  const final = subtract(pathA.finish, pathB.finish)
  const finalSq = dot(final, final)
  if (finalSq < bestSq) return { distance: Math.sqrt(finalSq), t: endTime }
  return { distance: Math.sqrt(bestSq), t: bestT }
}

/** Exact minimum on the linear paths. The step argument is retained for callers of the sampling API. */
export function closestApproaches(show: Show, _step = 0.1, top = 5): Approach[] {
  const paths = show.drones.map((d) => approachPath(d.path, show.duration))
  const best: Approach[] = []
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      best.push({ ...pairApproach(paths[i], paths[j], show.duration), a: show.drones[i].number, b: show.drones[j].number })
    }
  }
  // Ties (equal to a micrometre) go by time, then by drone numbers: floating-point noise must not decide the order.
  const key = (a: Approach) => Math.round(a.distance * 1e6)
  return best
    .sort((p, q) => key(p) - key(q) || p.t - q.t || p.a - q.a || p.b - q.b)
    .slice(0, top)
}
