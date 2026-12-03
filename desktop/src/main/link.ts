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
  requiredPositionProblem,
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

export type FlightOutcome = 'finished' | 'timeout' | 'aborted' | 'connection-lost'

export interface LinkState {
  /** the PC address we listen on; null while the link is off */
  pcIp: string | null
  error: string | null
  drones: LiveDrone[]
  /** IPs that hold an uploaded mission */
  loaded: string[]
  armed: boolean
  armedIps: string[]
  flying: boolean
  outcomes: Record<string, FlightOutcome>
  /** the person allowed polling the drones; off: nothing is sent to the network */
  allowed: boolean
}

interface Conn {
  ip: string
  sock: TcpSocket
  droneId: string | null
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

interface PendingLanding {
  ip: string
  droneId: string
}

const landingKey = (ip: string, droneId: string) => `${ip}/${droneId}`

const TELEMETRY_MAX_AGE_MS = 3000
const runningStartMessage = (ip: string) => `Дрон ${ip} выполняет миссию, старт отменён`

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
  private launchParticipants = new Set<Conn>()
  private pendingLand = new Map<string, PendingLanding>()
  private landings = new Map<Conn, Promise<void>>()
  private generation = 0
  private shuttingDown: Promise<void> | null = null
  /** the person allowed polling the drones; the link is only ever started while this is on (see main/index.ts) */
  allowed = false
  private armedIps: string[] = []
  private outcomes = new Map<string, FlightOutcome>()
  private flying = false
  private abort = false

  private get armed(): boolean { return this.armedIps.length > 0 }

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
    this.outcomes.clear()
    this.launchParticipants.clear()
    this.armedIps = []
    this.flying = false
    this.abort = true
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown
    this.shuttingDown = this.settleLandings().finally(() => {
      this.stop()
      this.shuttingDown = null
    })
    return this.shuttingDown
  }

  pendingLandings(): PendingLanding[] {
    return [...this.pendingLand.values()]
  }

  hasLandingWork(): boolean {
    return this.launchParticipants.size > 0 || this.landings.size > 0 || this.pendingLand.size > 0
  }

  hasActiveOperation(): boolean {
    return this.armed || this.flying || this.hasLandingWork() || [...this.conns.values()].some((c) => c.uploading)
  }

  async settleLandings(): Promise<void> {
    this.abort = true
    this.armedIps = []
    for (const c of this.launchParticipants) void this.land(c)
    this.launchParticipants.clear()
    if (this.landings.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 500) })
      while (this.landings.size > 0) {
        const delivered = await Promise.race([Promise.all(this.landings.values()).then(() => true), timeout])
        if (!delivered) break
      }
    } finally {
      clearTimeout(timer)
    }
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
      if (this.armedIps.includes(ip)) this.armedIps = []
      this.drop(previous)
    }
    let beat = 0
    const c: Conn = {
      ip,
      sock,
      droneId: null,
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
        if (this.armedIps.includes(ip)) this.armedIps = []
      }
    })
    sock.write(pilotCallbackFrame())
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
          if (c.droneId === null) {
            c.droneId = t.droneId
            if (this.pendingLand.has(landingKey(ip, t.droneId))) void this.land(c)
          }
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
    this.armedIps = []
    if (!this.isLive(c) || !c.telemetry || Date.now() - c.lastRx > TELEMETRY_MAX_AGE_MS) return { ok: false, message: `Дрон ${ip} не на связи` }
    if (c.telemetry.running === 1) return { ok: false, message: `Дрон ${ip} выполняет миссию, загрузка недоступна` }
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
            this.outcomes.delete(ip)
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

  /** Freeze the requested participants when all of them are ready. Disarming is always possible. */
  arm(on: boolean, ips = [...this.loaded.keys()]): boolean {
    if (!on) this.armedIps = []
    else if (!this.armed && !this.flying && !this.shuttingDown) {
      const requested = [...new Set(ips)]
      if (requested.every((ip) => {
        const conn = this.conns.get(ip)
        return this.loaded.has(ip) && this.isLive(conn) && conn.telemetry && Date.now() - conn.lastRx < TELEMETRY_MAX_AGE_MS
      })) this.armedIps = requested
    }
    return this.armed
  }

  private checkLaunch(
    ips: string[],
    maxHeightCm: number,
    confirmed?: LaunchTarget[],
    started = 0,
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
      if (i < started) {
        const problem = requiredPositionProblem(mission, t.x, t.y)
        if (problem) return { message: `Дрон ${ip}: ${problem}` }
      } else {
        const expected = missionChecksum(mission)
        if (t.checksum !== expected) {
          this.loaded.delete(ip)
          this.armedIps = []
          return { message: `Дрон ${ip}: контрольная сумма изменилась (ждали ${expected}, получили ${t.checksum}). Загрузите миссию ещё раз` }
        }
        if (t.running === 1) return { message: runningStartMessage(ip) }
        const problems = uploadProblems(mission, { batteryV: t.batteryV, x: t.x, y: t.y }, maxHeightCm)
        if (problems.length) return { message: `Дрон ${ip}: ${problems.join('; ')}` }
      }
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
    const armedIps = this.armedIps
    if (!this.armed) return { ok: false, message: 'Дрон не взведён, старт отменён' }
    if (requested.length !== armedIps.length || requested.some((ip) => !armedIps.includes(ip))) {
      return { ok: false, message: 'Состав группы изменился. Снимите взвод и взведите дронов заново' }
    }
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
    if (this.armedIps !== armedIps || this.flying || this.shuttingDown) {
      return { ok: false, message: 'Старт отменён: состояние изменилось' }
    }

    this.abort = false
    this.flying = true
    const generation = this.generation
    const pcTick = this.tick
    const rollback = () => {
      for (const c of this.launchParticipants) {
        void this.land(c)
        this.loaded.delete(c.ip)
      }
      this.launchParticipants.clear()
      this.flying = false
      this.armedIps = []
    }
    for (let i = 0; i < after.targets.length; i++) {
      const checked = this.checkLaunch(requested, maxHeightCm, after.targets, i)
      if ('message' in checked) {
        rollback()
        return { ok: false, message: checked.message }
      }
      const { conn, telemetry } = checked.targets[i]
      // Shutdown may run while the socket is still acknowledging the start write.
      this.launchParticipants.add(conn)
      const sent = await this.write(conn, startFrame(startTick(telemetry.clock, pcTick)))
      if (generation !== this.generation || this.shuttingDown) {
        return { ok: false, message: 'Старт отменён: состояние изменилось' }
      }
      if (!sent || !this.isLive(conn) || this.abort || !this.armed) {
        rollback()
        return { ok: false, message: `Не удалось завершить старт: дрон ${conn.ip}` }
      }
    }
    let left = after.targets.length
    for (const { conn, mission } of after.targets) {
      void this.watch(conn, mission, generation).then((outcome) => {
        if (generation !== this.generation) return
        this.outcomes.set(conn.ip, outcome)
        this.loaded.delete(conn.ip) // load again before the next flight
        if (--left === 0) {
          this.flying = false
          this.armedIps = [] // arming never survives a flight
        }
      })
    }
    return { ok: true, message: `Старт отправлен дронов: ${after.targets.length}` }
  }

  /** Send all_autoLand to one drone, three times (idempotent, a no-op on the ground). */
  private land(drone: Conn): Promise<void> {
    const { ip, droneId } = drone
    const key = droneId === null ? null : landingKey(ip, droneId)
    const c = this.conns.get(ip)
    const matching = this.isLive(c) && (c === drone || (droneId !== null && c.droneId === droneId))
    const inProgress = matching ? this.landings.get(c) : undefined
    if (inProgress) return inProgress
    const pending = key !== null && droneId !== null ? { ip, droneId } : null
    if (key !== null && pending) this.pendingLand.set(key, pending)
    if (!matching) return Promise.resolve()
    const landing = this.sendLanding(c).then((sent) => {
      if (sent && key !== null && this.pendingLand.get(key) === pending) this.pendingLand.delete(key)
    }).finally(() => { this.landings.delete(c) })
    this.landings.set(c, landing)
    return landing
  }

  private async sendLanding(c: Conn): Promise<boolean> {
    const sent = await Promise.all([0, 100, 200].map(async (ms) => {
      if (ms) await wait(ms)
      return this.write(c, ALL_AUTOLAND)
    }))
    return sent.some(Boolean)
  }

  private async watch(c: Conn, m: Mission, generation: number): Promise<FlightOutcome> {
    const flies = missionCanFly(m)
    const deadline = Date.now() + (flies ? missionSeconds(m) + 20 : 8) * 1000
    let seenRunning = false
    let outcome: FlightOutcome = flies ? 'timeout' : 'finished'
    try {
      while (Date.now() < deadline) {
        if (this.abort) return 'aborted'
        if (!this.isLive(c) || Date.now() - c.lastRx > TELEMETRY_MAX_AGE_MS) return 'connection-lost'
        if (c.telemetry) {
          const running = c.telemetry.running === 1
          seenRunning ||= running
          if (seenRunning && !running) {
            outcome = 'finished'
            break
          }
        }
        await wait(100)
      }
      if (!flies) void this.write(c, stopFrame())
      return outcome
    } finally {
      if (generation === this.generation && this.launchParticipants.delete(c)) {
        void this.land(c)
      }
    }
  }

  /** Forget the drones whose connection is closed (the archive of the page), so only the ones that came back stay. */
  forgetLost(): void {
    if (this.flying) return
    for (const [ip, c] of this.conns) {
      if (c.lost) {
        this.conns.delete(ip)
        this.loaded.delete(ip)
        this.outcomes.delete(ip)
      }
    }
  }

  /** Land every connected drone. Idempotent, safe on the ground. Returns how many drones the frame went to. */
  emergencyLand(): number {
    this.abort = true
    this.armedIps = []
    let sent = 0
    for (const c of this.conns.values()) {
      if (!this.isLive(c)) continue
      void this.land(c)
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
    return {
      pcIp: this.pcIp, error: this.error, drones, loaded: [...this.loaded.keys()],
      armed: this.armed, armedIps: [...this.armedIps], flying: this.flying,
      outcomes: Object.fromEntries(this.outcomes), allowed: this.allowed,
    }
  }
}
