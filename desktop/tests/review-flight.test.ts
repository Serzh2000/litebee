import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { FULL } from '../src/core/area'
import { checkShow } from '../src/core/checks'
import { CMD, compileDrone, firstLegProblem, UploadUnsupported, uploadProblems } from '../src/core/mission'
import { cellFromXY, decodeTelemetry, frame, parseFrames } from '../src/core/protocol'
import { buildShow, closestApproaches, positionAt, type Step } from '../src/core/show'
import { Link } from '../src/main/link'

vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)) }))

const step = (kind: Step['kind'], seconds: number, args: Step['args'], line = 1): Step => ({ kind, seconds, args, line })
const show = (steps: Step[]) => buildShow({ name: 'test', drones: { 1: steps } })
const takeoff = (z: number) => step('takeoff', 1, { z })
const cell = (n: number, seconds = 1) => step('code', seconds, { cell: n })
const circle = (kind: Step['kind'], dz = 0) => step(kind, 1, { cell1: 13, cell2: 15, count: 1, dz, rotate: 'cw' }, 8)
const circleKinds = ['circle', 'circle_z'] as const

const IP = '127.0.0.1'
const LAND = 2 * 256 + 3
const START = 2 * 256 + 8
const CLEAR = 3 * 256

class DroneSocket extends EventEmitter {
  readonly writable = true
  destroyed = false
  seen: number[] = []
  onStart: (() => void) | null = null
  private checksum = 0

  constructor(readonly remoteAddress: string) { super() }

  write(bytes: Uint8Array, done?: () => void) {
    const [f] = parseFrames(Buffer.from(bytes)).frames
    this.seen.push(f.group * 256 + f.id)
    if (f.group * 256 + f.id === CLEAR) this.checksum = 0
    if (f.group === 3 && f.id === 2) {
      this.checksum += f.data[6]
      setTimeout(() => this.telemetry(0, this.checksum), 1)
    }
    if (f.group * 256 + f.id === START) this.onStart?.()
    done?.()
    return true
  }

  telemetry(running: number, checksum = this.checksum, { x = 40, battery = 80 } = {}) {
    const data = Buffer.alloc(21)
    data.writeInt16LE(x, 0)
    data.writeInt16LE(40, 2)
    data[6] = battery
    data[7] = running
    data.writeUInt16LE(checksum, 8)
    this.emit('data', Buffer.from(frame([21, 0, 1, 8, ...data])))
  }

  destroy() {
    this.destroyed = true
    this.emit('close')
  }
}

let link = new Link()
afterEach(() => {
  link.stop()
  link = new Link()
  vi.useRealTimers()
})

function connectDrone(running: number, ip = IP) {
  if (!vi.isFakeTimers()) vi.useFakeTimers()
  const socket = new DroneSocket(ip)
  ;(link as unknown as { accept: (socket: Socket) => void }).accept(socket as unknown as Socket)
  socket.telemetry(running)
  return socket
}

async function upload(ip = IP, steps = [takeoff(80)]) {
  const result = link.upload(ip, steps, 150)
  await vi.advanceTimersByTimeAsync(400)
  return result
}

it('02 lands when telemetry stops on an open connection', async () => {
  const drone = connectDrone(0)
  expect(await upload()).toMatchObject({ ok: true })
  link.arm(true)
  expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
  drone.telemetry(1)
  await vi.advanceTimersByTimeAsync(3300)
  expect(drone.destroyed).toBe(false)
  expect(drone.seen).toContain(LAND)
})

it('03 never clears a running mission', async () => {
  const drone = connectDrone(1)
  expect.soft(await upload()).toMatchObject({ ok: false })
  expect(drone.seen).not.toContain(CLEAR)
})

it('03 checks again for a running mission after confirmation', async () => {
  const drone = connectDrone(0)
  expect(await upload()).toMatchObject({ ok: true })
  link.arm(true)
  const result = await link.launch([IP], 150, async () => {
    drone.telemetry(1)
    return true
  })
  expect.soft(result).toMatchObject({ ok: false, message: expect.stringContaining('выполняет миссию') })
  expect(drone.seen).not.toContain(START)
})

it.each([
  ['running', 'выполняет миссию'],
  ['battery', 'Батарея 6.0 В ниже 7.0 В'],
  ['telemetry age', 'нет свежей телеметрии'],
  ['position', 'расстояние 300 см больше'],
])('20 rechecks a later drone’s %s after the previous start', async (change, reason) => {
  const a = connectDrone(0)
  const b = connectDrone(0, '127.0.0.2')
  expect(await upload(a.remoteAddress)).toMatchObject({ ok: true })
  expect(await upload(b.remoteAddress, [takeoff(80), cell(13)])).toMatchObject({ ok: true })
  link.arm(true)
  a.onStart = () => {
    if (change === 'running') b.telemetry(1)
    if (change === 'battery') b.telemetry(0, undefined, { battery: 60 })
    if (change === 'telemetry age') vi.setSystemTime(Date.now() + 3100)
    if (change === 'position') b.telemetry(0, undefined, { x: 340 })
  }
  const result = await link.launch([a.remoteAddress, b.remoteAddress], 150, async () => true)
  expect.soft(result).toMatchObject({ ok: false, message: expect.stringContaining(reason) })
  expect.soft(b.seen).not.toContain(START)
  expect.soft(b.seen).not.toContain(LAND)
  expect(a.seen).toContain(LAND)
})

it('3 shuts down by landing only the drone it started', async () => {
  const ours = connectDrone(0)
  const other = connectDrone(1, '127.0.0.2')
  expect(await upload()).toMatchObject({ ok: true })
  link.arm(true)
  expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
  const shutdown = link.shutdown()
  await vi.advanceTimersByTimeAsync(500)
  await shutdown
  expect(ours.seen).toContain(LAND)
  expect(other.seen).not.toContain(LAND)
})

it.each([0, 150])('4 lands on reconnect after restarting the link (wait %s ms before shutdown)', async (delay) => {
  const drone = connectDrone(0)
  expect(await upload()).toMatchObject({ ok: true })
  link.arm(true)
  expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
  drone.destroy()
  await vi.advanceTimersByTimeAsync(delay)
  const shutdown = link.shutdown()
  await vi.advanceTimersByTimeAsync(500)
  await shutdown
  expect(connectDrone(1).seen).toContain(LAND)
})

it('5 refuses a zero-duration first leg from a different position', () => {
  const mission = compileDrone([takeoff(80), cell(13, 0)])
  expect(firstLegProblem(mission, 40, 40)).toBeNull()
  expect(firstLegProblem(mission, 60, 40)).toContain('Первый перелёт к клетке 13')
})

it.each([0, 1])('6 compares both sides of a shared instantaneous move at t=%s', (seconds) => {
  const model = buildShow({ name: 'jump', drones: {
    1: [cell(13, seconds), cell(16, 0)],
    2: [cell(16, seconds), cell(19, 0)],
  } })
  expect(closestApproaches(model)[0]).toMatchObject({ distance: 120, t: 0 })
})

it('7 uses a linear number of time reads for thousands of instantaneous LED steps', () => {
  const light = step('rgb', 0, { rgb: [0, 0, 0] })
  const model = buildShow({ name: 'light', drones: {
    1: [cell(13), ...Array(5000).fill(light)],
    2: [cell(16), ...Array(5000).fill(light)],
  } })
  let reads = 0
  for (const drone of model.drones) {
    for (const segment of drone.path) {
      const { t0 } = segment
      Object.defineProperty(segment, 't0', { get: () => {
        if (++reads > 100_000) throw new Error('too many segment reads')
        return t0
      } })
    }
  }
  expect(closestApproaches(model)[0].distance).toBe(120)
})

it('8 rejects an out-of-range code_z height before packing', () => {
  const compile = () => compileDrone([step('code_z', 1, { cell: 13, z: 65536 }, 8)])
  expect.soft(compile).toThrow(UploadUnsupported)
  expect(compile).toThrow(/строка 8/)
})

it('9 identifies code_z as the start cell even when code follows it', () => {
  expect(checkShow(show([step('code_z', 1, { cell: 13, z: 80 }, 8), cell(26)]))).toContainEqual(expect.objectContaining({
    level: 'info', line: 8, message: expect.stringContaining('поставьте дрон на клетку 13'),
  }))
})

it('10 detects an arc leaving the mat between its chords', () => {
  const orbit = step('circle', 0.8, { cell1: 0, cell2: 55, count: 1, rotate: 'cw' }, 8)
  expect(checkShow(show([cell(0), orbit]), { area: FULL })).toContainEqual(expect.objectContaining({
    level: 'error', line: 8, message: expect.stringContaining('полёт выходит за рабочую область'),
  }))
})

it('07 finds the closest approach between samples', () => {
  const model = buildShow({ name: 'crossing', drones: {
    1: [cell(13, 0), takeoff(80), cell(15, 0.9)],
    2: [cell(27, 0), takeoff(124), cell(25, 0.9)],
  } })
  const [approach] = closestApproaches(model)
  expect(approach).toMatchObject({ a: 1, b: 2 })
  expect(approach.distance).toBeCloseTo(Math.hypot(40, 44), 8)
  expect(approach.t).toBeCloseTo(1.45, 8)
  expect(checkShow(model)).toContainEqual(expect.objectContaining({ level: 'warn', message: expect.stringContaining('сближаются') }))
})

it('07 minimizes over an orbit chord and the stationary tail of a shorter program', () => {
  const orbit = { ...circle('circle'), seconds: 0.9 }
  const model = buildShow({ name: 'chord', drones: { 1: [cell(13, 0), orbit], 2: [cell(26, 0)] } })
  const [approach] = closestApproaches(model)
  expect(approach.t).toBeCloseTo(0.45, 9)
  expect(approach.distance).toBeCloseTo(40 * (1 - Math.cos(Math.PI / 18)), 9)
})

it.each(circleKinds)('08 checks speed on %s', (kind) => {
  const orbit = circle(kind, kind === 'circle_z' ? 80 : 0)
  if (kind === 'circle_z') orbit.args.cell2 = 14 // Only the combined horizontal and vertical speed exceeds the limit.
  expect(checkShow(show([takeoff(70), cell(13), orbit]))).toContainEqual(expect.objectContaining({
    level: 'warn', line: orbit.line, message: expect.stringContaining('быстрее порога'),
  }))
})

it.each(circleKinds)('09 warns about %s before the first cell', (kind) => {
  expect(checkShow(show([takeoff(80), circle(kind), cell(13)]))).toContainEqual(expect.objectContaining({
    level: 'warn', line: 8, message: expect.stringContaining('круг без стартовой клетки'),
  }))
})

it.each(circleKinds)('09 prevents %s upload without a position fix', (kind) => {
  const mission = compileDrone([takeoff(80), circle(kind)])
  expect(uploadProblems(mission, { x: 0, y: 0, batteryV: 8 }, 150)).toContainEqual(expect.stringContaining('нет позиции по коврику'))
  expect(uploadProblems(mission, { x: 40, y: 40, batteryV: 8 }, 150)).toEqual([])
})

it.each([step('code_z', 1, { cell: 13, z: -1 }, 8), circle('circle_z', -81)])(
  '13 rejects negative altitude for $kind with the source line',
  (move) => {
    const steps = [takeoff(80), cell(13), move]
    expect.soft(() => compileDrone(steps)).toThrow(/строка 8/)
    expect(checkShow(show(steps))).toContainEqual(expect.objectContaining({ level: 'error', line: 8 }))
  },
)

it.each([[CMD.moveXYZ, 4], [CMD.circleAlt, 6]])('13 refuses negative altitude in packed command %s', (cmd, offset) => {
  const data = new Uint8Array(12)
  new DataView(data.buffer).setInt16(offset, -1, true)
  expect(uploadProblems([{ cmd, tEnd: 10, data }], { x: 40, y: 40, batteryV: 8 }, 150))
    .toContainEqual(expect.stringContaining('высота ниже 0 см'))
})

it('14 reports the source line on timeline overflow', () => {
  expect(() => compileDrone([step('calibrate', 6554, {}, 8)])).toThrow(/6553.*строка 8/)
})

it('26 builds legacy drone data with leading zeros in the key', () => {
  const steps = [takeoff(80)]
  expect(buildShow({ name: 'test', drones: { '01': steps } }).drones[0]).toMatchObject({ number: 1, steps })
})

it('05.14 treats accumulated times on both sides of a jump as the same boundary', () => {
  const model = buildShow({ name: 'jump', drones: {
    1: [cell(13, 0.3), cell(16, 0), cell(16, 1)],
    2: [cell(16, 0.1), cell(16, 0.2), cell(19, 0), cell(19, 1)],
  } })
  expect(closestApproaches(model)[0].distance).toBe(120)
})

it('05.15 applies every instantaneous move at the end of the show', () => {
  const model = show([cell(13, 1), cell(15, 0), cell(16, 0)])
  expect(positionAt(model.drones[0].path, model.duration)).toEqual([160, 40, 0])
})

it.each(['takeoff', 'set_z'] as const)('05.16 rejects negative and overflowing %s heights with a line', (kind) => {
  for (const z of [-65536, 65536]) {
    expect(() => compileDrone([step(kind, 1, { z }, 8)])).toThrow(/строка 8/)
  }
})


it('06 refuses to start a subset after an armed participant falls silent', async () => {
  const a = connectDrone(0)
  const b = connectDrone(0, '127.0.0.2')
  expect(await upload(a.remoteAddress)).toMatchObject({ ok: true })
  expect(await upload(b.remoteAddress)).toMatchObject({ ok: true })
  expect(link.arm(true)).toBe(true)
  await vi.advanceTimersByTimeAsync(3100)
  a.telemetry(0)
  const confirm = vi.fn(async () => true)
  expect(await link.launch([a.remoteAddress], 150, confirm)).toMatchObject({ ok: false })
  expect.soft(confirm).not.toHaveBeenCalled()
  expect.soft(a.seen).not.toContain(START)
  expect(b.destroyed).toBe(false)
})

it('09 exposes the outcome of a started drone that never reports running', async () => {
  const drone = connectDrone(0)
  expect(await upload()).toMatchObject({ ok: true })
  link.arm(true)
  expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
  for (let i = 0; i < 22; i++) {
    drone.telemetry(0)
    await vi.advanceTimersByTimeAsync(1000)
  }
  expect.soft(drone.seen.filter((f) => f === LAND)).toHaveLength(3)
  expect(link.state()).toMatchObject({ flying: false, armed: false, outcomes: { [IP]: 'timeout' } })
})

it('13 checks vertical distance during the first XYZ move', () => {
  const mission = compileDrone([takeoff(50), step('code_z', 1, { cell: 15, z: 130 })])
  expect(firstLegProblem(mission, 120, 40)).toBeNull()
  expect(firstLegProblem(mission, 40, 40)).toContain('113 см/с')
})

it.each(circleKinds)('14 uses the same direction in simulation and mission for %s', (kind) => {
  for (const [direction, wire] of [['CW', 0], ['CCW', 1], [0, 0], [1, 1]] as const) {
    const turn = circle(kind)
    turn.args.rotate = direction
    const steps = [takeoff(50), cell(13), turn]
    const model = show(steps)
    const mission = compileDrone(steps)
    expect(positionAt(model.drones[0].path, 2.5)[1]).toBeCloseTo(wire === 0 ? 80 : 0)
    expect(mission.at(-1)?.data[8]).toBe(wire)
  }
  const invalid = circle(kind)
  invalid.args.rotate = 'clockwise'
  expect(() => compileDrone([takeoff(50), cell(13), invalid])).toThrow(/строка 8/)
})

it.each([
  [20, 40, 13], [60, 40, 14], [40, 20, 13], [40, 60, 25],
  [-20, 440, 132], [440, -20, 11], [460, 40, null], [40, 460, null], [-21, 40, null], [40, -21, null],
])('16 assigns the same cell for telemetry (%s, %s)', (x, y, expected) => {
  const packet = Buffer.alloc(21)
  packet.writeInt16LE(y, 0)
  packet.writeInt16LE(x, 2)
  const telemetry = decodeTelemetry(packet)!
  expect(cellFromXY(telemetry.x, telemetry.y)).toBe(expected)
})
