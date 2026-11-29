import { connect, Socket, type AddressInfo, type Server } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Link } from '../src/main/link'
import type { Step } from '../src/core/show'
import square from '../shows/quarter_square.json'
import { frame, parseFrames } from '../src/core/protocol'

// Use a system-assigned port, independent of any running copy of the app or OS port reservations.
vi.mock('../src/core/protocol', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/protocol')>(),
  TCP_PORT: 0,
}))

// A fake drone on the loopback address: nothing leaves this PC.
const telemetry = (x: number, y: number, z: number, volts: number, running = 0, checksum = 0, id = [0x80, 0x84, 0x1a, 0x55]) => {
  const d = Buffer.alloc(21)
  d.writeInt16LE(y, 0)
  d.writeInt16LE(x, 2)
  d.writeInt16LE(z, 4)
  d[6] = Math.round(volts * 10)
  d[7] = running
  d.writeUInt16LE(checksum, 8)
  d.set(id, 12)
  return frame([21, 0, 1, 8, ...d])
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const IP = '127.0.0.1'
const SECOND_IP = '127.0.0.2'
const START = 2 * 256 + 8
const LAND = 2 * 256 + 3
const steps = square.drones['1'] as Step[]
const moveTo = (cell: number): Step[] => [{ kind: 'code', seconds: 1, args: { cell }, line: 1 }]

describe('Link', () => {
  const link = new Link()
  const port = () => ((link as unknown as { server: Server }).server.address() as AddressInfo).port
  afterEach(async () => {
    vi.restoreAllMocks()
    await link.shutdown()
  })

  async function connectDrone({ ip = IP, x = 40, y = 40, initialChecksum = 0, answer = true, greet = true, id = undefined as number[] | undefined } = {}) {
    const drone = connect({ port: port(), host: IP, localAddress: ip })
    const seen: number[] = []
    const lastUploadFrame = vi.fn()
    let buf: Buffer = Buffer.alloc(0)
    drone.on('data', (chunk: Buffer) => {
      const parsed = parseFrames(Buffer.concat([buf, chunk]))
      buf = parsed.rest
      for (const f of parsed.frames) {
        seen.push(f.group * 256 + f.id)
        if (f.group === 3 && f.id === 0) checksum = 0
        if (f.group === 3 && f.id === 2) {
          checksum += f.data[6]
          if (f.data[0] === f.data[2]) {
            lastUploadFrame()
            if (answer) drone.write(telemetry(x, y, 0, 7.9, 0, checksum, id))
          }
        }
      }
    })
    let checksum = 0
    await new Promise((resolve, reject) => drone.once('connect', resolve).once('error', reject))
    if (greet) {
      drone.write(telemetry(x, y, 0, 7.9, 0, initialChecksum, id))
      await vi.waitFor(() => expect(link.state().drones.find((d) => d.ip === ip)).toMatchObject({ x, y, lost: false }))
    }
    return { drone, seen, lastUploadFrame }
  }

  async function loadPair() {
    await link.start(IP)
    const a = await connectDrone({ x: 60 })
    const b = await connectDrone({ ip: SECOND_IP, x: 120 })
    const results = await Promise.all([link.upload(IP, moveTo(13), 150), link.upload(SECOND_IP, moveTo(15), 150)])
    expect(results).toMatchObject([{ ok: true }, { ok: true }])
    expect(link.arm(true)).toBe(true)
    return [a, b] as const
  }

  it('answers a drone with the callback and heartbeats, and reports its telemetry', async () => {
    await link.start('127.0.0.1')
    expect(link.state().error).toBeNull()

    const drone = connect(port(), '127.0.0.1')
    const got: { group: number; id: number }[] = []
    let buf: Buffer = Buffer.alloc(0)
    drone.on('data', (c: Buffer) => {
      const p = parseFrames(Buffer.concat([buf, c]))
      buf = p.rest
      got.push(...p.frames)
    })
    await new Promise((r) => drone.once('connect', r))
    drone.write(telemetry(120, 80, 100, 7.5))
    await wait(250)

    expect(got[0]).toMatchObject({ group: 2, id: 1 }) // pilot callback first
    expect(got.some((f) => f.group === 0 && f.id === 3)).toBe(true) // then heartbeats

    const [d] = link.state().drones
    expect(d).toMatchObject({ ip: '127.0.0.1', batteryV: 7.5, x: 120, y: 80, z: 100, cell: 3 + 12 * 2, fix: true, lost: false })
    drone.destroy()
  })

  it('sends all_autoLand to connected drones on emergency', async () => {
    await link.start('127.0.0.1')
    const drone = connect(port(), '127.0.0.1')
    const seen: number[] = []
    drone.on('data', (c: Buffer) => parseFrames(c).frames.forEach((f) => seen.push(f.group * 256 + f.id)))
    await new Promise((r) => drone.once('connect', r))
    drone.write(telemetry(0, 0, 0, 7.9))
    await wait(100)
    expect(link.emergencyLand()).toBe(1)
    await wait(350)
    expect(seen.filter((k) => k === 2 * 256 + 3).length).toBeGreaterThanOrEqual(1)
    drone.destroy()
  })

  it('uploads, arms and starts a mission, watches it end and lands the drone after it', async () => {
    await link.start(IP)
    const { drone, seen } = await connectDrone()

    const up = await link.upload('127.0.0.1', steps, 150)
    expect(up).toMatchObject({ ok: true })
    expect(link.state().loaded).toEqual(['127.0.0.1'])

    expect(await link.launch(['127.0.0.1'], 150, async () => true)).toMatchObject({ ok: false }) // not armed
    expect(link.arm(true)).toBe(true)
    expect(await link.launch(['127.0.0.1'], 150, async () => false)).toMatchObject({ ok: false, message: 'Старт отменён' })
    expect(link.state().flying).toBe(false)

    expect(await link.launch(['127.0.0.1'], 150, async () => true)).toMatchObject({ ok: true })
    expect(link.state().flying).toBe(true)
    await wait(100)
    expect(seen).toContain(2 * 256 + 8) // the start frame
    drone.write(telemetry(40, 40, 100, 7.8, 1, 118)) // running
    await wait(250)
    drone.write(telemetry(40, 40, 0, 7.8, 0, 118)) // finished
    await wait(500)
    expect(link.state()).toMatchObject({ flying: false, armed: false, loaded: [] })
    expect(seen).toContain(2 * 256 + 3) // all_autoLand after the mission
    drone.destroy()
  })

  it('refuses to start when the battery has dropped, and land on an emergency in flight', async () => {
    await link.start(IP)
    const { drone, seen } = await connectDrone()
    expect(await link.upload(IP, steps, 150)).toMatchObject({ ok: true })
    link.arm(true)
    drone.write(telemetry(40, 40, 0, 6.5, 0, 118))
    await wait(150)
    expect((await link.launch(['127.0.0.1'], 150, async () => true)).message).toMatch(/Батарея/)

    drone.write(telemetry(40, 40, 0, 7.9, 0, 118))
    await wait(150)
    expect(await link.launch(['127.0.0.1'], 150, async () => true)).toMatchObject({ ok: true })
    link.emergencyLand()
    await wait(500)
    expect(seen.filter((k) => k === 2 * 256 + 3).length).toBeGreaterThanOrEqual(1)
    expect(link.state()).toMatchObject({ flying: false, armed: false })
    drone.destroy()
  })

  it('rejects an upload when only old telemetry has the right checksum', async () => {
    await link.start(IP)
    await connectDrone({ initialChecksum: 118, answer: false })
    expect(await link.upload(IP, steps, 150)).toMatchObject({ ok: false, message: expect.stringContaining('нет свежей телеметрии') })
    expect(link.state().loaded).toEqual([])
  })

  it('rejects a checksum from a replacement connection during upload', async () => {
    await link.start(IP)
    const { lastUploadFrame } = await connectDrone({ answer: false })
    const upload = link.upload(IP, moveTo(13), 150)
    await vi.waitFor(() => expect(lastUploadFrame).toHaveBeenCalled())
    await connectDrone({ initialChecksum: 3 })
    expect(await upload).toMatchObject({ ok: false, message: expect.stringContaining('потерял связь во время загрузки') })
    expect(link.state().loaded).toEqual([])
  })

  it('refuses the entire launch when a requested drone never received a mission', async () => {
    await link.start(IP)
    const { seen } = await connectDrone()
    await connectDrone({ ip: SECOND_IP, x: 120 })
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    const confirm = vi.fn(async () => true)
    expect(await link.launch([IP, SECOND_IP], 150, confirm)).toMatchObject({ ok: false, message: expect.stringContaining(SECOND_IP) })
    expect(confirm).not.toHaveBeenCalled()
    expect(seen).not.toContain(START)
  })

  it('refuses the entire launch when a requested drone is lost', async () => {
    const [a, b] = await loadPair()
    b.drone.destroy()
    await vi.waitFor(() => expect(link.state().drones.find((d) => d.ip === SECOND_IP)?.lost).toBe(true))
    const confirm = vi.fn(async () => true)
    expect(await link.launch([IP, SECOND_IP], 150, confirm)).toMatchObject({ ok: false, message: expect.stringContaining(SECOND_IP) })
    expect(confirm).not.toHaveBeenCalled()
    expect(a.seen).not.toContain(START)
  })

  it.each([false, true])('refuses stale telemetry before any start frame (during confirmation: %s)', async (duringConfirm) => {
    await link.start(IP)
    const { seen } = await connectDrone()
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    if (!duringConfirm) now += 3001
    const confirm = vi.fn(async () => {
      now += 3001
      return true
    })
    expect(await link.launch([IP], 150, confirm)).toMatchObject({ ok: false, message: expect.stringContaining('нет свежей телеметрии') })
    expect(confirm).toHaveBeenCalledTimes(duringConfirm ? 1 : 0)
    expect(seen).not.toContain(START)
  })

  it('checks the battery again after confirmation', async () => {
    await link.start(IP)
    const { drone, seen } = await connectDrone()
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    expect(await link.launch([IP], 150, async () => {
      drone.write(telemetry(40, 40, 0, 6.5, 0, 3))
      await vi.waitFor(() => expect(link.state().drones[0].batteryV).toBe(6.5))
      return true
    })).toMatchObject({ ok: false, message: expect.stringContaining('Батарея') })
    expect(seen).not.toContain(START)
  })

  it.each([[100, 'слишком близко'], [50, 'стоит ближе к клетке']])('rechecks the standing positions after confirmation', async (x, reason) => {
    const [a, b] = await loadPair()
    expect(await link.launch([IP, SECOND_IP], 150, async () => {
      b.drone.write(telemetry(x, 40, 0, 7.9, 0, 3))
      await vi.waitFor(() => expect(link.state().drones.find((d) => d.ip === SECOND_IP)?.x).toBe(x))
      return true
    })).toMatchObject({ ok: false, message: expect.stringContaining(reason) })
    expect(a.seen).not.toContain(START)
    expect(b.seen).not.toContain(START)
  })

  it('invalidates the mission and arming on reconnection and rejects launch after confirmation', async () => {
    await link.start(IP)
    const old = await connectDrone()
    const mission = moveTo(13)
    expect(await link.upload(IP, mission, 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    expect(await link.launch([IP], 150, async () => {
      const replacement = await connectDrone({ x: 41 })
      expect(link.state()).toMatchObject({ armed: false, loaded: [] })
      expect(await link.upload(IP, mission, 150)).toMatchObject({ ok: true })
      expect(link.arm(true)).toBe(true)
      expect(replacement.seen).not.toContain(START)
      return true
    })).toMatchObject({ ok: false, message: expect.stringContaining('переподключился') })
    expect(old.seen).not.toContain(START)
  })

  it('rejects a mission reuploaded during confirmation on the same connection', async () => {
    await link.start(IP)
    const { seen } = await connectDrone()
    const mission = moveTo(13)
    expect(await link.upload(IP, mission, 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    expect(await link.launch([IP], 150, async () => {
      expect(await link.upload(IP, mission, 150)).toMatchObject({ ok: true })
      expect(link.arm(true)).toBe(true)
      return true
    })).toMatchObject({ ok: false, message: expect.stringContaining('миссия не загружена или изменилась') })
    expect(seen).not.toContain(START)
  })

  it('lands drones already started when sending a later start fails', async () => {
    const [a, b] = await loadPair()
    const write = Socket.prototype.write
    vi.spyOn(Socket.prototype, 'write').mockImplementation(function (this: Socket, data, ...args: unknown[]) {
      if (this.remoteAddress === SECOND_IP && data instanceof Uint8Array && data[3] === 2 && data[4] === 8) {
        throw new Error('start write failed')
      }
      return Reflect.apply(write, this, [data, ...args]) as boolean
    })

    expect(await link.launch([IP, SECOND_IP], 150, async () => true)).toMatchObject({ ok: false, message: expect.stringContaining(SECOND_IP) })
    expect(link.state()).toMatchObject({ flying: false, armed: false, loaded: [] })
    await vi.waitFor(() => expect(a.seen).toContain(LAND))
    expect(a.seen.indexOf(START)).toBeLessThan(a.seen.indexOf(LAND))
    expect(a.seen).toContain(START)
    expect(b.seen).not.toContain(START)
  })

  it('sends pending landing frames as soon as a lost drone reconnects', async () => {
    await link.start(IP)
    const { drone } = await connectDrone()
    expect(await link.upload(IP, steps, 150)).toMatchObject({ ok: true })
    expect(link.arm(true)).toBe(true)
    expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
    drone.destroy()
    await vi.waitFor(() => expect(link.state().flying).toBe(false))
    const replacement = await connectDrone()
    await vi.waitFor(() => expect(replacement.seen.filter((id) => id === LAND)).toHaveLength(3))
  })

  it.each(['shutdown', 'adapter restart'])('writes landing frames before closing the sockets on %s', async (operation) => {
    const [a, b] = await loadPair()
    expect(await link.launch([IP, SECOND_IP], 150, async () => true)).toMatchObject({ ok: true })
    const closed = Promise.all([a, b].map(({ drone }) => new Promise((r) => drone.once('close', r))))
    if (operation === 'shutdown') await link.shutdown()
    else await link.start(SECOND_IP)
    await closed
    expect(a.seen.filter((id) => id === LAND)).toHaveLength(3)
    expect(b.seen.filter((id) => id === LAND)).toHaveLength(3)
    expect(link.state()).toMatchObject({
      pcIp: operation === 'shutdown' ? null : SECOND_IP, flying: false, armed: false, loaded: [],
    })
  })

  it('keeps a drone that went away until the archive is cleared', async () => {
    await link.start('127.0.0.1')
    const drone = connect(port(), '127.0.0.1')
    await new Promise((r) => drone.once('connect', r))
    drone.write(telemetry(40, 40, 0, 7.9))
    await wait(150)
    expect(link.state().drones).toHaveLength(1)
    drone.destroy()
    await wait(150)
    expect(link.state().drones[0]).toMatchObject({ lost: true })
    link.forgetLost()
    expect(link.state().drones).toHaveLength(0)
  })

  it.each(['moved', 'no fix', 'rollback'] as const)('05.01/03 rechecks the whole group and completes rollback (%s)', async (reason) => {
    const [a, b] = await loadPair()
    const write = Socket.prototype.write
    vi.spyOn(Socket.prototype, 'write').mockImplementation(function (this: Socket, data, ...args: unknown[]) {
      if (data instanceof Uint8Array && data[3] === 2 && data[4] === 8) {
        if (this.remoteAddress === IP && reason !== 'rollback') {
          const sent = Reflect.apply(write, this, [data]) as boolean
          const [x, y] = reason === 'moved' ? [75, 40] : [0, 0]
          a.drone.write(telemetry(x, y, 20, 7.9, 1, 3))
          void vi.waitFor(() => expect(link.state().drones[0]).toMatchObject({ running: true, x, y }))
            .then(() => (args[0] as () => void)())
          return sent
        }
        if (this.remoteAddress === SECOND_IP && reason === 'rollback') throw new Error('write failed')
      }
      return Reflect.apply(write, this, [data, ...args]) as boolean
    })
    const result = await link.launch([IP, SECOND_IP], 150, async () => true)
    const message = { moved: 'стоят слишком близко', 'no fix': 'нет позиции по коврику', rollback: SECOND_IP }[reason]
    expect.soft(result).toMatchObject({ ok: false, message: expect.stringContaining(message) })
    const closed = new Promise((resolve) => a.drone.once('close', resolve))
    await link.shutdown()
    await closed
    expect.soft(a.seen.filter((id) => id === LAND)).toHaveLength(3)
    expect(b.seen).not.toContain(START)
  })

  it('05.02 invalidates the loaded mission when its checksum changes after confirmation', async () => {
    await link.start(IP)
    const { drone, seen } = await connectDrone()
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    link.arm(true)
    const result = await link.launch([IP], 150, async () => {
      drone.write(telemetry(41, 40, 0, 7.9, 0, 0))
      await vi.waitFor(() => expect(link.state().drones[0].x).toBe(41))
      return true
    })
    expect.soft(result).toMatchObject({ ok: false, message: expect.stringContaining('контрольная сумма') })
    expect.soft(link.state()).toMatchObject({ armed: false, loaded: [] })
    expect(seen).not.toContain(START)
  })

  it('05.03 completes all landing writes when shutdown follows the watcher', async () => {
    await link.start(IP)
    const { drone, seen } = await connectDrone()
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    link.arm(true)
    expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
    drone.write(telemetry(40, 40, 10, 7.9, 1, 3))
    await wait(150)
    drone.write(telemetry(40, 40, 0, 7.9, 0, 3))
    await vi.waitFor(() => expect(seen).toContain(LAND), { interval: 5 })
    const closed = new Promise((resolve) => drone.once('close', resolve))
    await link.shutdown()
    await closed
    expect(seen.filter((id) => id === LAND)).toHaveLength(3)
  })

  it('05.04 waits for telemetry and lands only a matching drone on the reused IP', async () => {
    await link.start(IP)
    const id = [1, 23, 4, 5]
    const { drone } = await connectDrone({ id })
    expect(await link.upload(IP, moveTo(13), 150)).toMatchObject({ ok: true })
    link.arm(true)
    expect(await link.launch([IP], 150, async () => true)).toMatchObject({ ok: true })
    drone.destroy()
    await vi.waitFor(() => expect(link.state().flying).toBe(false))
    const other = await connectDrone({ greet: false })
    await wait(250)
    expect.soft(other.seen).not.toContain(LAND)
    other.drone.write(telemetry(40, 40, 0, 7.9, 0, 0, [12, 3, 4, 5]))
    await wait(250)
    expect.soft(other.seen).not.toContain(LAND)
    const matching = await connectDrone({ greet: false })
    await wait(250)
    expect.soft(matching.seen).not.toContain(LAND)
    matching.drone.write(telemetry(40, 40, 0, 7.9, 0, 0, id))
    await vi.waitFor(() => expect(matching.seen.filter((id) => id === LAND)).toHaveLength(3))
  })
})
