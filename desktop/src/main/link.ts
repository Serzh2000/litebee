import type { LaunchInfo } from './confirm'
import { createSocket, type Socket } from 'node:dgram'
import { createServer, type Server, type Socket as TcpSocket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import {
  clearMissionFrame,
  compileDrone,
  crowdedStarts,
  firstMoveCell,
  swappedStarts,
  type Mission,
  missionCanFly,
  missionChecksum,
  missionFrames,
  missionMaxHeight,
  missionSeconds,
  UploadUnsupported,
  unprovenSteps,
  uploadProblems,
} from '../core/mission'
import type { Step } from '../core/show'
import {
  ALL_AUTOLAND,
  announceFrame,
  cellFromXY,
  decodeTelemetry,
  hasFix,
  heartbeatFrame,
  parseFrames,
  pilotCallbackFrame,
  startFrame,
  startTick,
  stopFrame,
  TCP_PORT,
  TELEMETRY_GROUP,
  TELEMETRY_ID,
  timesyncFrame,
  UDP_LOCAL,
  UDP_REMOTE,
  type Telemetry,
} from '../core/protocol'

/** What the page gets: one record per drone that has connected, the latest numbers it reported. */
export interface LiveDrone {
  ip: string
  droneId: string
  batteryV: number
  x: number
  y: number
  z: number
  /** mat cell under the drone; null without a position fix or off the mat */
  cell: number | null
  fix: boolean
  running: boolean
  /** the TCP connection is closed */
  lost: boolean
  /** ms since the last telemetry */
  silentMs: number
}

export interface LinkState {
  /** the PC address we listen on; null while the link is off */
  pcIp: string | null
  error: string | null
  drones: LiveDrone[]
  /** IPs that hold an uploaded mission */
  loaded: string[]
  armed: boolean
  flying: boolean
  /** the person allowed polling the drones; off: nothing is sent to the network */
  allowed: boolean
}

interface Conn {
  ip: string
  sock: TcpSocket
  telemetry: Telemetry | null
  lastRx: number
  telemetryCount: number
  uploading: boolean
  lost: boolean
  beat: ReturnType<typeof setInterval>
}

interface LaunchTarget {
  conn: Conn
  mission: Mission
  telemetry: Telemetry
  firstCell: number | null
}

const TELEMETRY_MAX_AGE_MS = 3000

export interface UploadResult {
  ok: boolean
  /** Russian text for the person: what happened, or why it did not go */
  message: string
}

export interface Adapter {
  name: string
  ip: string
}

/** IPv4 addresses of this PC that could be on the drones' network. The drone network (192.168.13.x) comes first. */
export function adapters(): Adapter[] {
  const out: Adapter[] = []
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push({ name, ip: a.address })
  }
  return out.sort((p, q) => Number(q.ip.startsWith('192.168.13.')) - Number(p.ip.startsWith('192.168.13.')))
}

/**
 * Listens to drones the way LiteBee Go does: announces the PC address by UDP (once a second) with a time sync (ten
 * times a second), accepts the drone's TCP connection, answers with the pilot callback, then heartbeats every 50 ms and
 * keeps the latest telemetry of each drone. It also uploads, launches, and lands missions on request.
 */
export class Link {
  private pcIp: string | null = null
  private error: string | null = null
  private server: Server | null = null
  private udp: Socket | null = null
  private ticker: ReturnType<typeof setInterval> | null = null
  private tick = 0
  private conns = new Map<string, Conn>()
  /** the mission that is on board each drone, as it was uploaded */
  private loaded = new Map<string, Mission>()
  private pendingLand = new Set<string>()
  private generation = 0
  private shuttingDown: Promise<void> | null = null
  /** the person allowed polling the drones; the link is only ever started while this is on (see main/index.ts) */
  allowed = false
  private armed = false
  private flying = false
  private abort = false

  async start(pcIp: string): Promise<void> {
    await this.shutdown()
    this.error = null
    const server = createServer((sock) => this.accept(sock))
    try {
      await new Promise<void>((ok, fail) => {
        server.once('error', fail)
        server.listen(TCP_PORT, pcIp, () => ok())
      })
    } catch (e) {
      const busy = (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
      this.error = busy
        ? `Порт ${TCP_PORT} занят: закройте старое приложение Litebee или LiteBee Go`
        : `Не удалось слушать ${pcIp}: ${(e as Error).message}`
      server.close()
      return
    }
    this.server = server
    this.pcIp = pcIp
    server.on('error', () => undefined)

    const udp = createSocket('udp4')
    udp.on('error', () => undefined)
    // Sending does not need port 6000; when something else holds it, any port will do.
    const bind = (port: number) => new Promise<void>((ok, fail) => udp.once('error', fail).bind(port, pcIp, ok))
    try {
      await bind(UDP_LOCAL)
    } catch {
      await bind(0).catch(() => undefined)
    }
    try {
      udp.setBroadcast(true)
    } catch {
      /* no broadcast: the drones will not find us, the page shows nobody connected */
    }
    this.udp = udp
    const bcast = `${pcIp.split('.').slice(0, 3).join('.')}.255`
    const announce = announceFrame(pcIp)
    this.tick = 0
    let n = 0
    this.ticker = setInterval(() => {
      if (n++ % 10 === 0) udp.send(announce, UDP_REMOTE, bcast, () => undefined)
      this.tick += 1
      udp.send(timesyncFrame(this.tick), UDP_REMOTE, bcast, () => undefined)
    }, 100)
  }

  stop(): void {
    this.generation++
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
    try {
      this.udp?.close()
    } catch {
      /* already closed */
    }
    this.udp = null
    for (const c of this.conns.values()) this.drop(c)
    this.conns.clear()
    this.server?.close()
    this.server = null
    this.pcIp = null
    this.loaded.clear()
    this.pendingLand.clear()
    this.armed = false
    this.flying = false
    this.abort = true
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown
    if (!this.flying) {
      this.stop()
      return
    }
    this.abort = true
    this.armed = false
    let timer: ReturnType<typeof setTimeout>
    this.shuttingDown = Promise.race([
      Promise.all([...this.conns.values()].filter((c) => this.isLive(c)).map((c) => this.sendLanding(c))),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 500) }),
    ]).finally(() => {
      clearTimeout(timer)
      this.stop()
      this.shuttingDown = null
    }).then(() => undefined)
    return this.shuttingDown
  }

  private isLive(c: Conn | undefined): c is Conn {
    return Boolean(c && this.conns.get(c.ip) === c && !c.lost && !c.sock.destroyed && c.sock.writable)
  }

  private write(c: Conn, frame: Uint8Array): Promise<boolean> {
    if (!this.isLive(c)) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => c.sock.write(frame, (error) => resolve(!error))).catch(() => false)
  }

  private drop(c: Conn): void {
    c.lost = true
    clearInterval(c.beat)
    c.sock.destroy()
  }

  private accept(sock: TcpSocket): void {
    const ip = (sock.remoteAddress ?? '').replace(/^::ffff:/, '')
    const previous = this.conns.get(ip)
    if (previous) {
      this.loaded.delete(ip)
      this.armed = false
      this.drop(previous)
    }
    let beat = 0
    const c: Conn = {
      ip,
      sock,
      telemetry: null,
      lastRx: 0,
      telemetryCount: 0,
      uploading: false,
      lost: false,
      beat: setInterval(() => sock.write(heartbeatFrame(beat++ % 256), () => undefined), 50),
    }
    this.conns.set(ip, c)
    sock.on('error', () => undefined)
    sock.on('close', () => {
      c.lost = true
      clearInterval(c.beat)
      // a drone that went away holds nothing we can vouch for, and arming does not survive a loss
      if (this.conns.get(ip) === c) {
        this.loaded.delete(ip)
        this.armed = false
      }
    })
    sock.write(pilotCallbackFrame())
    if (this.pendingLand.has(ip)) this.land(ip)
    let buf: Buffer = Buffer.alloc(0)
    sock.on('data', (chunk: Buffer) => {
      const parsed = parseFrames(Buffer.concat([buf, chunk]))
      buf = parsed.rest
      for (const f of parsed.frames) {
        if (f.group !== TELEMETRY_GROUP || f.id !== TELEMETRY_ID) continue
        const t = decodeTelemetry(f.data)
        if (t) {
          c.telemetry = t
          c.lastRx = Date.now()
          c.telemetryCount++
        }
      }
    })
  }

  /**
   * Put the program of one show drone on board: compile it, run the safety rules against the drone's own latest
   * telemetry (battery, standing place), clear the old mission, send the steps and compare the checksum the drone
   * reports. Nothing is started: the motors do not spin.
   */
  async upload(ip: string, steps: Step[], maxHeightCm: number): Promise<UploadResult> {
    if (this.flying || this.shuttingDown) return { ok: false, message: 'Идёт полёт: загрузка недоступна' }
    const c = this.conns.get(ip)
    if (c?.uploading) return { ok: false, message: `Дрон ${ip}: загрузка уже идёт` }
    this.loaded.delete(ip)
    this.armed = false
    if (!this.isLive(c) || !c.telemetry || Date.now() - c.lastRx > TELEMETRY_MAX_AGE_MS) return { ok: false, message: `Дрон ${ip} не на связи` }
    let mission
    try {
      mission = compileDrone(steps)
    } catch (e) {
      if (e instanceof UploadUnsupported) return { ok: false, message: e.message }
      throw e
    }
    const t = c.telemetry
    const problems = uploadProblems(mission, { batteryV: t.batteryV, x: t.x, y: t.y }, maxHeightCm)
    if (problems.length) return { ok: false, message: problems.join('; ') }

    const disconnected = { ok: false, message: `Дрон ${ip} потерял связь во время загрузки. Проверьте питание и повторите` }
    c.uploading = true
    try {
      if (!(await this.write(c, clearMissionFrame()))) return disconnected
      await wait(300)
      const frames = missionFrames(mission)
      for (const [i, f] of frames.entries()) {
        if (!(await this.write(c, f))) return disconnected
        if (i < frames.length - 1) await wait(20)
      }
      // Count only packets received after the last write, including packets in the same millisecond.
      const afterWrite = c.telemetryCount
      const expected = missionChecksum(mission)
      const deadline = performance.now() + TELEMETRY_MAX_AGE_MS
      let got: number | undefined
      while (this.isLive(c)) {
        if (c.telemetryCount > afterWrite) {
          got = c.telemetry?.checksum
          if (got === expected) {
            this.loaded.set(ip, mission)
            return { ok: true, message: `Дрон ${ip}: миссия загружена, контрольная сумма ${expected} совпала` }
          }
        }
        if (performance.now() >= deadline) break
        await wait(25)
      }
      if (!this.isLive(c)) return disconnected
      return got === undefined
        ? { ok: false, message: `Дрон ${ip}: после загрузки нет свежей телеметрии. Проверьте связь и повторите` }
        : { ok: false, message: `Дрон ${ip}: миссия не принята. Ждали контрольную сумму ${expected}, получили ${got}. Загрузите ещё раз` }
    } finally {
      c.uploading = false
    }
  }

  /** Arm: only with a mission on board a drone that is on the link. Disarming is always possible. */
  arm(on: boolean): boolean {
    if (!on) this.armed = false
    else if (!this.flying && !this.shuttingDown && [...this.loaded.keys()].some((ip) => this.isLive(this.conns.get(ip)))) this.armed = true
    return this.armed
  }

  private checkLaunch(
    ips: string[],
    maxHeightCm: number,
    confirmed?: LaunchTarget[],
  ): { targets: LaunchTarget[] } | { message: string } {
    const targets: LaunchTarget[] = []
    for (const [i, ip] of ips.entries()) {
      const conn = this.conns.get(ip)
      if (!this.isLive(conn)) return { message: `Дрон ${ip} не на связи` }
      if (confirmed && confirmed[i].conn !== conn) return { message: `Дрон ${ip} переподключился, старт отменён` }
      const mission = this.loaded.get(ip)
      if (!mission || (confirmed && confirmed[i].mission !== mission)) {
        return { message: `Дрон ${ip}: миссия не загружена или изменилась, старт отменён` }
      }
      const t = conn.telemetry
      if (!t || Date.now() - conn.lastRx > TELEMETRY_MAX_AGE_MS) {
        return { message: `Дрон ${ip}: нет свежей телеметрии, старт отменён` }
      }
      const problems = uploadProblems(mission, { batteryV: t.batteryV, x: t.x, y: t.y }, maxHeightCm)
      if (problems.length) return { message: `Дрон ${ip}: ${problems.join('; ')}` }
      targets.push({ conn, mission, telemetry: t, firstCell: firstMoveCell(mission) })
    }
    const places = targets.map(({ conn, telemetry, firstCell }) => ({
      ip: conn.ip, x: telemetry.x, y: telemetry.y, firstCell,
    }))
    const problems = [...swappedStarts(places), ...crowdedStarts(places)]
    if (problems.length) return { message: problems[0] }
    return { targets }
  }

  /**
   * Start the missions that are on board. Every rule is checked again against the drones' latest telemetry, nothing
   * starts unless all drones pass, and `confirm` (a native dialog) must say yes. After the start each drone is watched
   * until its mission ends; a lost link, an abort or any error lands it, and a landing frame follows every mission.
   */
  async launch(
    ips: string[],
    maxHeightCm: number,
    confirm: (info: LaunchInfo) => Promise<boolean>,
  ): Promise<UploadResult> {
    if (this.flying) return { ok: false, message: 'Полёт уже идёт' }
    if (ips.length === 0) return { ok: false, message: 'Миссия не загружена, старт отменён' }
    const requested = [...new Set(ips)]
    const before = this.checkLaunch(requested, maxHeightCm)
    if ('message' in before) return { ok: false, message: before.message }
    if (!this.armed) return { ok: false, message: 'Дрон не взведён, старт отменён' }
    const flies = before.targets.some(({ mission }) => missionCanFly(mission))
    const drones = before.targets.map(({ conn, mission, telemetry, firstCell }) => ({
      ip: conn.ip,
      checksum: missionChecksum(mission),
      maxHeightCm: missionMaxHeight(mission),
      limitCm: maxHeightCm,
      seconds: missionSeconds(mission),
      cell: hasFix(telemetry) ? cellFromXY(telemetry.x, telemetry.y) : null,
      firstCell,
      unproven: unprovenSteps(mission),
    }))
    if (!(await confirm({ flies, drones }))) return { ok: false, message: 'Старт отменён' }
    const after = this.checkLaunch(requested, maxHeightCm, before.targets)
    if ('message' in after) return { ok: false, message: after.message }
    if (!this.armed || this.flying || this.shuttingDown) return { ok: false, message: 'Старт отменён: состояние изменилось' }

    this.abort = false
    this.flying = true
    const generation = this.generation
    const pcTick = this.tick
    const started: string[] = []
    for (const { conn, telemetry } of after.targets) {
      const sent = await this.write(conn, startFrame(startTick(telemetry.clock, pcTick)))
      if (generation !== this.generation || this.shuttingDown) {
        return { ok: false, message: 'Старт отменён: состояние изменилось' }
      }
      if (!sent || !this.isLive(conn) || this.abort || !this.armed) {
        for (const ip of [...started, conn.ip]) {
          this.land(ip)
          this.loaded.delete(ip)
        }
        this.flying = false
        this.armed = false
        return { ok: false, message: `Не удалось завершить старт: дрон ${conn.ip}` }
      }
      started.push(conn.ip)
    }
    let left = started.length
    for (const { conn, mission } of after.targets) {
      void this.watch(conn, mission, generation).finally(() => {
        if (generation !== this.generation) return
        this.loaded.delete(conn.ip) // load again before the next flight
        if (--left === 0) {
          this.flying = false
          this.armed = false // arming never survives a flight
        }
      })
    }
    return { ok: true, message: `Старт отправлен дронов: ${started.length}` }
  }

  /** Send all_autoLand to one drone, three times (idempotent, a no-op on the ground). */
  private land(ip: string): void {
    const c = this.conns.get(ip)
    if (!this.isLive(c)) {
      this.pendingLand.add(ip)
      return
    }
    this.pendingLand.delete(ip)
    const generation = this.generation
    void this.sendLanding(c).then((sent) => {
      if (sent || generation !== this.generation) return
      const current = this.conns.get(ip)
      if (current !== c && this.isLive(current)) this.land(ip)
      else this.pendingLand.add(ip)
    })
  }

  private async sendLanding(c: Conn): Promise<boolean> {
    const sent = await Promise.all([0, 100, 200].map(async (ms) => {
      if (ms) await wait(ms)
      return this.write(c, ALL_AUTOLAND)
    }))
    return sent.some(Boolean)
  }

  private async watch(c: Conn, m: Mission, generation: number): Promise<void> {
    const flies = missionCanFly(m)
    const deadline = Date.now() + (flies ? missionSeconds(m) + 20 : 8) * 1000
    let seenRunning = false
    try {
      while (Date.now() < deadline) {
        if (!this.isLive(c) || this.abort) return
        if (c.telemetry) {
          const running = c.telemetry.running === 1
          seenRunning ||= running
          if (seenRunning && !running) break
        }
        await wait(100)
      }
      if (!flies) void this.write(c, stopFrame())
    } finally {
      if (generation === this.generation && !this.shuttingDown) this.land(c.ip)
    }
  }

  /** Forget the drones whose connection is closed (the archive of the page), so only the ones that came back stay. */
  forgetLost(): void {
    if (this.flying) return
    for (const [ip, c] of this.conns) {
      if (c.lost) {
        this.conns.delete(ip)
        this.loaded.delete(ip)
      }
    }
  }

  /** Land every connected drone. Idempotent, safe on the ground. Returns how many drones the frame went to. */
  emergencyLand(): number {
    this.abort = true
    this.armed = false
    let sent = 0
    for (const c of this.conns.values()) {
      if (!this.isLive(c)) continue
      this.land(c.ip)
      sent++
    }
    return sent
  }

  state(): LinkState {
    const now = Date.now()
    const drones = [...this.conns.values()]
      .filter((c) => c.telemetry)
      .map((c): LiveDrone => {
        const t = c.telemetry!
        const fix = hasFix(t)
        return {
          ip: c.ip,
          droneId: t.droneId,
          batteryV: t.batteryV,
          x: t.x,
          y: t.y,
          z: t.z,
          cell: fix ? cellFromXY(t.x, t.y) : null,
          fix,
          running: t.running === 1,
          lost: c.lost,
          silentMs: now - c.lastRx,
        }
      })
      .sort((p, q) => p.ip.localeCompare(q.ip, undefined, { numeric: true }))
    return { pcIp: this.pcIp, error: this.error, drones, loaded: [...this.loaded.keys()], armed: this.armed, flying: this.flying, allowed: this.allowed }
  }
}
