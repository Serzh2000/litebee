import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { checkShow, DEFAULT_MAX_HEIGHT_CM, HARD_MAX_HEIGHT_CM, type Finding } from '@core/checks'
import { detectArea, FULL, migrateCells, QUARTERS, sameArea, type Area } from '@core/area'
import { groupFindings } from '@core/groups'
import { linesAt } from '@core/now'
import { AreaBar } from './components/AreaBar'
import { newProject, newSource, projectFileName } from '@core/project'
import { buildShow, type Show, type ShowData } from '@core/show'
import { DroneEditor } from './components/DroneEditor'
import type { CodeEditorHandle } from './components/CodeEditor'
import { NewProjectWizard } from './components/NewProjectWizard'
import { StartScreen } from './components/StartScreen'
import { localizeSource } from './lib/localize'
import { useLang } from './state/useLang'
import { lazy, Suspense } from 'react'
import { fitMap, MatChart } from './components/MatChart'

const Mat3D = lazy(() => import('./components/Mat3D').then((m) => ({ default: m.Mat3D })))
import { MAX_DRONES } from '@core/project'
import { joinDrones, sectionAt, splitDrones } from '@core/sections'
import { addDrone, addNote, freeStartCell, setStartCell, type Edit } from '@core/placement'
import { assignRole, autoRoles, missionsReady, resolveRoles, rolesFrozen, startCell, type Upload } from '@core/roles'
import { batteryLevel, fmtVolts, useLink } from './state/useLink'
import { compileDrone, unprovenSteps, UploadUnsupported } from '@core/mission'
import { Inspector } from './components/Inspector'
import { Sidebar } from './components/Sidebar'
import { RightPanel, type Tab } from './components/RightPanel'
import { Reference } from './components/Reference'
import { Checks } from './components/SidePanel'
import { Timetable } from './components/Timetable'
import { LivePanel } from './components/LivePanel'
import { Transport } from './components/Transport'
import { TopBar } from './components/TopBar'
import { tail } from './components/LivePanel'
import { SHOWS } from './data/shows'
import { baseName, confirmUnsaved, openProjectFile, saveProjectFile } from './lib/files'
import { runner } from './python/runShow'
import { honestyNotes, preflight } from './state/preflight'
import { usePlayback } from './state/usePlayback'
import { useSize } from './state/useSize'
import './App.css'
import './styles/studio.css'
import { tr } from '@core/i18n'

/** The tool strip is one row pinned 16 px inside the well's top-left corner: 16 above, 28 of controls. */
const STRIP_H = 48
/** The most the strip can be wide (px, 16 from the left edge included): a map whose grid starts to the right of it needs no row of its own. */
const STRIP_W = 372

interface Report {
  findings: Finding[]
  limit: number
}

/** Start state from the address (?show=my_dream&select=4&t=30&mode=map): a deep link, and how screenshots reach a state. */
const PARAMS = new URLSearchParams(window.location.search)
const START = {
  show: PARAMS.get('show'),
  select: PARAMS.get('select') ? Number(PARAMS.get('select')) : null,
  t: PARAMS.get('t') ? Number(PARAMS.get('t')) : 0,
  mode: PARAMS.get('mode') === 'map' ? ('map' as const) : ('code' as const),
  side: PARAMS.get('side') === 'ref' ? ('ref' as const) : ('checks' as const),
}

export type Mode = 'code' | 'map'

/** The last run of the source: running, fine, or failed with a message and the line it points at. */
export interface RunState {
  state: 'running' | 'ok' | 'error'
  error?: string
  line?: number | null
}

/**
 * The open project is a Python show: the source is the truth, `data` is what its last good run made of it (the map
 * and the count sheet are drawn from `data`), `path` is where the file lives (null until saved).
 */
export interface Project {
  key: number
  revision: number
  source: string
  data: ShowData
  /** the file name shown while there is no path: the example's file or a new project's name */
  label: string
  path: string | null
  saved: boolean
  run: RunState
}

export interface ProjectActions {
  onNew: (name: string, drones: number) => void
  onOpen: () => void
  onSave: (asNew: boolean) => void
  onExample: (id: string) => void
  /** the wizard of a new project */
  onWizard: () => void
  /** the start window */
  onHome: () => void
  onOpenPath: (path: string) => Promise<void>
}

interface WorkspaceProps {
  project: Project
  actions: ProjectActions
  onSource: (text: string) => void
  note: string
  first: boolean
  inactive: boolean
}

function ownLimit(show: Show): number {
  const peak = Math.max(0, ...show.drones.flatMap((d) => d.path.flatMap((s) => [s.p0[2], s.p1[2]])))
  return peak > DEFAULT_MAX_HEIGHT_CM ? Math.min(Math.ceil(peak / 10) * 10, HARD_MAX_HEIGHT_CM) : DEFAULT_MAX_HEIGHT_CM
}

const LEVEL = { error: 'error', warn: 'warning', info: 'info' } as const

function Workspace({ project, actions, onSource, note, first, inactive }: WorkspaceProps) {
  const show = useMemo(() => buildShow(project.data), [project.data])
  const playback = usePlayback(show.duration, first ? START.t : 0)
  const [selected, setSelected] = useState<number | null>(first ? START.select : null)
  const [hoverCell, setHoverCell] = useState<number | null>(null)
  const [mapTags, setMapTags] = useState(false)
  const [mapRoutes, setMapRoutes] = useState(true)
  const [hint, setHint] = useState<string | null>(null)
  // a drone that waits for a click on the map to be put on the cell
  const [view, setViewState] = useState<'2d' | '3d'>(() => {
    try {
      return (PARAMS.get('view') ?? localStorage.getItem('litebee.view')) === '3d' ? '3d' : '2d'
    } catch {
      return '2d'
    }
  })
  const setView = (v: '2d' | '3d') => {
    setViewState(v)
    try {
      localStorage.setItem('litebee.view', v)
    } catch {
      /* the choice is simply not remembered */
    }
  }
  const [placing, setPlacing] = useState<number | null>(null)
  const [mode, setMode] = useState<Mode>('map')
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1100)
  // A show that was made to fly as it is (an imported one) opens with a limit that is its own highest point.
  const [maxHeight, setMaxHeight] = useState(() => ownLimit(show))
  const [report, setReport] = useState<Report | null>(null)
  const [notice, setNotice] = useState('')
  const link = useLink()
  const [matRef, mat] = useSize<HTMLDivElement>()
  const [tab, setTab] = useState<Tab>(() => {
    const asked = PARAMS.get('tab') ?? (START.side === 'ref' ? 'ref' : null)
    if (first && (asked === 'score' || asked === 'code' || asked === 'fleet' || asked === 'checks' || asked === 'ref')) return asked
    return first && START.select !== null ? 'code' : 'score'
  })
  const editor = useRef<CodeEditorHandle | null>(null)
  const [gotoLine, setGotoLine] = useState<number | null>(null)
  const [recovering, setRecovering] = useState(false)
  const [wholeCode, setWholeCode] = useState(false)
  const lastErrorLine = useRef<number | null>(null)
  const runState = project.run.state
  const runtimeError = runState === 'error' ? tr(project.run.error ?? '') : ''
  const errorLine = project.run.line ?? null
  const fullSource = show.drones.length === 0 || runState === 'error' || (recovering && runState === 'running')
  useEffect(() => {
    if (fullSource) {
      setTab('code')
      setInspectorOpen(true)
    }
    if (runState === 'ok') {
      setRecovering(false)
      lastErrorLine.current = null
    } else if (runState === 'error') {
      setRecovering(true)
      if (errorLine !== null && lastErrorLine.current !== errorLine) {
        setGotoLine(errorLine)
        lastErrorLine.current = errorLine
      }
    }
  }, [fullSource, runState, errorLine])
  // The working area follows the show until the person picks one: a show written for a quarter opens on that quarter.
  const [area, setArea] = useState<Area>(() => detectArea(project.data))
  const areaChosen = useRef(false)
  useEffect(() => {
    if (areaChosen.current || show.drones.length === 0) return
    areaChosen.current = true
    setArea(detectArea(project.data))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show])
  const chooseArea = (a: Area) => {
    areaChosen.current = true
    setArea(a)
  }

  const runCheck = useCallback(() => {
    if (runState === 'ok') setReport({ findings: checkShow(show, { maxHeightCm: maxHeight, area }), limit: maxHeight })
  }, [show, maxHeight, area, runState])

  // Every new run of the source is checked again, so the list and the underlines follow what is typed.
  useEffect(() => {
    runCheck()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, area, runState])

  // The quarter the show is written for: the chosen area when it is a quarter, else the quarter its cells fit in.
  const fromArea = useMemo(() => {
    const own = QUARTERS.find((q) => sameArea(q.area, area))?.area
    if (own) return own
    const found = detectArea(project.data)
    return sameArea(found, FULL) ? null : found
  }, [area, project.data])

  const migrate = (to: Area) => {
    if (!fromArea) {
      setNotice(tr('Шоу занимает больше одной четверти: переносить некуда. Выберите четверть, в которой оно написано.'))
      return
    }
    try {
      const moved = migrateCells(project.source, to.col0 - fromArea.col0, to.row0 - fromArea.row0)
      if (moved.changed === 0) {
        setNotice(
          moved.skipped
            ? tr(
                'Номера клеток в коде записаны не числами (переменные, списки): перенести их автоматически нельзя. Впишите клетки числами или поправьте вручную.',
              )
            : tr('В коде нет номеров клеток, которые можно сдвинуть.'),
        )
        return
      }
      if (editor.current) editor.current.replace(moved.source)
      else onSource(moved.source)
      chooseArea(to)
      setNotice(
        tr('Шоу перенесено: {n} клеток сдвинуты', { n: moved.changed }) +
          (moved.skipped ? tr(', {n} аргументов не числа, проверьте их вручную', { n: moved.skipped }) : '') +
          '.',
      )
    } catch (e) {
      setNotice(e instanceof Error ? tr(e.message) : tr('Не удалось перенести шоу.'))
    }
  }

  /** A change of the code made by the app (a drone added, a drone moved): it goes through the editor, so Ctrl+Z takes it back. */
  const apply = (edit: Edit): boolean => {
    if (edit.error) {
      setNotice(tr(edit.error))
      return false
    }
    if (editor.current) editor.current.replace(edit.source)
    else onSource(edit.source)
    return true
  }

  const addOne = () => {
    const number = Math.max(0, ...show.drones.map((d) => d.number)) + 1
    const cell = freeStartCell(show, area)
    if (!apply(addDrone(project.source, show, area))) return
    setSelected(number)
    setNotice(tr('Дрон {n} добавлен на клетку {c}. Поставьте его туда на коврике.', { n: number, c: cell }))
  }

  /** A note on the score: the line goes into the code of the drone and the editor opens with the piano under it. */
  const addNoteAt = (number: number, time: number) => {
    const edit = addNote(project.source, show, number, time)
    if (!apply(edit)) return
    setSelected(number)
    if (edit.line) setGotoLine(edit.line)
    setTab('code')
    setNotice(tr('Нота добавлена дрону {n}: выберите её на пианино под строкой.', { n: number }))
  }

  const placeAt = (cell: number) => {
    if (placing === null) return
    const number = placing
    setPlacing(null)
    standOn(number, cell)
  }

  const togglePlace = () => {
    if (placing !== null) {
      setPlacing(null)
      setNotice('')
    } else if (selected === null) {
      setNotice(tr('Сначала выберите дрона: нажмите его фишку или самого дрона на карте.'))
    } else {
      setPlacing(selected)
      setNotice(tr('Нажмите клетку на карте, куда поставить дрон {n}. Esc отменяет.', { n: selected }))
    }
  }

  const standOn = (number: number, cell: number) => {
    setSelected(number)
    if (project.run.state !== 'ok') {
      setNotice(tr(project.run.state === 'error' ? 'Исправьте ошибку Python, чтобы задать стартовую клетку' : 'Дождитесь пересчёта шоу'))
      return
    }
    if (apply(setStartCell(project.source, number, cell, show))) setNotice(tr('Дрон {n} теперь стартует с клетки {c}.', { n: number, c: cell }))
  }

  useEffect(() => {
    runner.warm()
  }, [])

  const stopPlayback = playback.stop
  const stopLocalFlight = useCallback(() => {
    stopPlayback()
    if (placing !== null) {
      setPlacing(null)
      setNotice('')
    }
  }, [placing, stopPlayback])

  const emergency = useCallback(() => {
    stopLocalFlight()
    const report = (n: number) => setNotice(n > 0
      ? tr('Аварийная посадка: команда отправлена дронам: {n}.', { n })
      : tr('Аварийная посадка: дронов на связи нет, остановлена симуляция.'))
    if (link.available) void link.emergency().then(report)
    else report(0)
  }, [stopLocalFlight, link])

  useEffect(() => {
    // Electron handles network landing using the main process's current state.
    const onEscape = (e: KeyboardEvent) => { if (e.key === 'Escape') stopLocalFlight() }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [stopLocalFlight])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      const k = e.key.toLowerCase()
      if (k === 's') actions.onSave(e.shiftKey)
      else if (k === 'o') actions.onOpen()
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [actions])

  const groups = useMemo(() => (report ? groupFindings(report.findings, report.limit) : null), [report])
  const errors = groups?.filter((g) => g.level === 'error').length ?? 0
  const check = !report ? null : report.limit !== maxHeight || runState !== 'ok' ? 'stale' : errors > 0 ? 'errors' : 'ok'
  // Which drone of the show each drone on the link is. The person chooses; nothing is uploaded to a drone without a role.
  // What the person picked wins; a drone they left alone gets its number from the cell it stands on.
  const [manual, setManual] = useState<Record<string, number | null>>({})
  const [loading, setLoading] = useState(false)
  // Numbers from cells are read on the ground before the upload only: after it, and in flight, the drones change
  // cells and every number would move to another drone at once. The last numbers stay until the missions are done.
  const frozen = rolesFrozen(link.state) || loading
  const lastAuto = useRef<Record<string, number>>({})
  const auto = useMemo(() => {
    if (!frozen) lastAuto.current = autoRoles(show, link.active)
    return lastAuto.current
  }, [show, link.active, frozen])
  const roles = useMemo(() => resolveRoles(manual, auto, link.active.map((d) => d.ip)), [manual, auto, link.active])
  const [uploads, setUploads] = useState<Record<string, Upload>>({})
  const uploadContext = useRef<{ revision: number; maxHeight: number } | null>(null)
  useLayoutEffect(() => {
    uploadContext.current = { revision: project.revision, maxHeight }
    setUploads({})
    return () => { uploadContext.current = null }
  }, [project.revision, maxHeight])
  const assigned = link.active.filter((d) => roles[d.ip])
  const loadBlock = useMemo(() => {
    if (project.run.state === 'error') return 'Исправьте ошибку Python, чтобы загрузить шоу'
    if (project.run.state === 'running') return 'Дождитесь пересчёта шоу'
    if (!link.connected) return link.state && !link.state.allowed ? 'Опрос дронов выключен: включите его в панели «Связь с дронами»' : 'Нет дронов на связи'
    if (assigned.length === 0) return 'Назначьте бортам дроны на связи в расписании'
    for (const d of assigned) {
      const model = show.drones.find((m) => m.number === roles[d.ip])
      if (!model) return `В шоу нет дрона ${roles[d.ip]}`
      try {
        compileDrone(model.steps)
      } catch (e) {
        if (e instanceof UploadUnsupported) return `Дрон ${model.number}: ${e.message}`
        throw e
      }
    }
    return null
  }, [project.run.state, link.connected, link.state?.allowed, assigned, roles, show])
  const onBoard = new Set(link.state?.loaded ?? [])
  const loaded = !loadBlock && !loading && missionsReady(link.active.map((d) => d.ip), roles, uploads, onBoard, project.revision)
  const armed = Boolean(link.state?.armed)
  const flying = Boolean(link.state?.flying)
  const armedIps = link.state?.armedIps ?? []
  const assignedIps = assigned.map((d) => d.ip)
  const missing = armedIps.find((ip) => !link.active.some((d) => d.ip === ip))
  const startBlock = !armed ? null
    : missing ? `Дрон ${missing}: нет свежей телеметрии, старт отменён`
    : assignedIps.length !== armedIps.length || assignedIps.some((ip) => !armedIps.includes(ip))
      ? 'Состав группы изменился. Снимите взвод и взведите дронов заново' : null

  const load = async () => {
    const context = uploadContext.current
    const bridge = window.litebee?.link
    if (loadBlock || loading || flying || !bridge || !context) return
    setLoading(true)
    setNotice('')
    let done = 0
    let batchStarted = false
    try {
      batchStarted = await bridge.uploadBatch(true)
      if (!batchStarted || uploadContext.current !== context) return
      for (const d of assigned) {
        const role = roles[d.ip]
        const model = show.drones.find((m) => m.number === role)!
        const r = await bridge.upload({ ip: d.ip, steps: model.steps, maxHeightCm: context.maxHeight })
        if (uploadContext.current !== context) return
        setUploads((u) => ({ ...u, [d.ip]: { ...r, role, revision: context.revision } }))
        if (r.ok) done++
      }
      setNotice(
        done === assigned.length
          ? tr('Миссия загружена в дронов: {n}.', { n: done })
          : tr('Загружено {a} из {b}: смотрите причины в списке дронов.', { a: done, b: assigned.length }),
      )
    } finally {
      if (batchStarted) void bridge.uploadBatch(false)
      link.refresh()
      setLoading(false)
    }
  }

  const arm = async () => {
    if (!armed && (!loaded || flying)) return
    const didArm = await link.arm(!armed, assignedIps)
    setNotice(armed ? tr('Взвод снят.') : didArm ? tr('Дроны взведены. Старт спросит подтверждение.')
      : tr('Взвод недоступен. Проверьте связь и загрузку миссии.'))
  }

  const go = async () => {
    if (!loaded || !armed || flying || startBlock) return
    const r = await link.go(armedIps, maxHeight)
    if (r) setNotice(tr(r.message))
  }

  const onStep = (i: number) => {
    if (i === 1) void load()
    else if (i === 2) void arm()
    else if (i === 3) void go()
  }

  // A drone whose steps cannot be compiled yet (code_z and the like) counts as unproven too.
  const unproven = useMemo(
    () =>
      show.drones.filter((d) => {
        try {
          return unprovenSteps(compileDrone(d.steps)).length > 0
        } catch {
          return true
        }
      }).length,
    [show],
  )
  const notes = honestyNotes(unproven)
  const { steps, reason } = preflight({ check, errors, connected: link.connected, loadBlock, loading, loaded, armed, flying, startBlock })

  // Underlines in the code: the error of the run first, then one per finding that points at a line.
  const marks = useMemo(() => {
    const out: { line: number; level: 'error' | 'warning' | 'info'; message: string }[] = []
    if (errorLine !== null && runtimeError) out.push({ line: errorLine, level: 'error', message: runtimeError })
    for (const f of check === 'stale' ? [] : report?.findings ?? []) {
      if (f.line && f.level !== 'info') out.push({ line: f.line, level: LEVEL[f.level], message: tr(f.message) })
    }
    return out
  }, [check, errorLine, report, runtimeError])

  /** a drone picked on the scene opens its program in the right window */
  const pickOnMap = (n: number | null) => {
    setSelected(n)
    if (n !== null) setTab('code')
  }

  const jump = (f: Finding) => {
    if (f.drone !== null) setSelected(f.drone)
    if (f.t !== null) playback.seek(f.t)
    if (f.line) {
      // the code of the drone that owns the line opens and the cursor goes to it
      const split = splitDrones(project.source)
      const owner = split ? sectionAt(split, f.line) : null
      if (owner) setSelected(owner.number)
      setGotoLine(f.line)
      setTab('code')
    }
  }

  // Which lines of the code are in effect at the time on the timetable: the editor lights them.
  const now = useMemo(() => linesAt(show, playback.t, selected), [show, playback.t, selected])

  // The person's choice of the drone on the link that flies drone `number`: whoever had that number gives it up.
  const assign = (number: number, ip: string | null) => setManual((m) => assignRole(m, roles, number, ip))

  // The one finding of the screen, read first under the title: what most needs attention before a flight.
  const weak = link.active
    .map((d) => ({ d, level: batteryLevel(d.batteryV) }))
    .filter((x) => x.level !== 'ok')
    .sort((a, b) => (a.level === b.level ? a.d.batteryV - b.d.batteryV : a.level === 'low' ? -1 : 1))[0]
  const timedOut = Object.entries(link.state?.outcomes ?? {}).filter(([, outcome]) => outcome === 'timeout')
    .map(([ip]) => tr('Дрон {ip}: истекло время ожидания подтверждения завершения полёта', { ip }))
  const finding: { tone: 'warning' | 'negative' | 'info' | 'next'; text: string } =
    runtimeError && (!inspectorOpen || tab !== 'code')
      ? { tone: 'negative', text: runtimeError }
      : timedOut.length ? { tone: 'negative', text: timedOut.join(' · ') }
      : startBlock && !flying ? { tone: 'negative', text: tr(startBlock) }
      : check === 'errors'
      ? { tone: 'negative', text: tr(reason) }
      : weak
        ? {
            tone: weak.level === 'low' ? 'negative' : 'warning',
            text: tr(weak.level === 'low' ? 'Дрон {ip}: батарея {v}, взлёт запрещён' : 'Дрон {ip}: батарея {v}, лучше заменить', {
              ip: tail(weak.d.ip),
              v: fmtVolts(weak.d.batteryV),
            }),
          }
        : notes[0]
          ? { tone: 'info', text: tr(notes[0]) }
          : { tone: 'next', text: tr(reason) }

  // The map takes the well. The tools are a row over its top-left corner: when the map is centred and its grid starts to
  // the right of them (a wide well) it has the whole height, otherwise it sits under the row.
  const full = fitMap(area, mat.width, mat.height)
  const stripHeight = mat.width < 430 ? 88 : STRIP_H
  const clear = (mat.width - full.gridW) / 2 >= STRIP_W + 16
  const mapSize = clear ? { width: mat.width, height: mat.height } : { width: mat.width, height: Math.max(mat.height - stripHeight, 0) }
  const matPad = clear ? undefined : { paddingTop: stripHeight }

  const well = (
    <div className="well">
      <AreaBar
        area={area}
        onArea={chooseArea}
        from={fromArea}
        onMigrate={migrate}
        maxHeight={maxHeight}
        onMaxHeight={setMaxHeight}
        view={view}
        onView={setView}
        tags={mapTags}
        onTags={() => setMapTags((value) => !value)}
        routes={mapRoutes}
        onRoutes={() => setMapRoutes((value) => !value)}
      />
      {selected !== null && view === '2d' && placing === null && (
        <p className="well-hint">{tr('Перетащите дрона на другую клетку')}</p>
      )}
      <div className="mat-box" ref={matRef} style={matPad}>
        {view === '3d' ? (
          <Suspense fallback={<div className="scene-loading" role="status">{tr('Загрузка 3D-сцены…')}</div>}>
            <Mat3D show={show} t={playback.t} selected={selected} onSelect={pickOnMap} area={area} live={link.drones} roles={roles} onMove={standOn} size={mapSize} />
          </Suspense>
        ) : (
          <MatChart
            area={area}
            show={show}
            t={playback.t}
            selected={selected}
            onSelect={pickOnMap}
            live={link.drones}
            hoverCell={hoverCell}
            onHoverCell={setHoverCell}
            onPick={placing !== null ? placeAt : undefined}
            onMove={standOn}
            roles={roles}
            size={mapSize}
            showTags={mapTags}
            showRoutes={mapRoutes}
          />
        )}
      </div>
      {view === '2d' && <div className="map-caption" aria-hidden="true"><span>{tr('Клетка: 40 × 40 см')}</span><span>{area.cols * 40} × {area.rows * 40} {tr('см')}</span></div>}
    </div>
  )

  const insertReference = (code: string, context: string) => {
    const split = selected === null ? null : splitDrones(project.source)
    const section = split?.sections.find((s) => s.number === selected)
    const text = section?.text ?? project.source
    if (section && context === 'drone') {
      code = code.replace(/^([ \t]*)d(?=\.[A-Za-z_]\w*\()/gm, (_, indent: string) => indent + section.variable)
    }
    const eol = project.source.includes('\r\n') ? '\r\n' : '\n'
    const trailing = /(?:\r?\n[ \t]*)+$/.exec(text)
    const before = text.slice(0, trailing?.index ?? text.length)
    const next = `${before}${before ? eol : ''}${code.replace(/\r?\n/g, eol)}${trailing?.[0] ?? eol}`
    onSource(split && section ? joinDrones(split, section.number, next) : next)
    if (selected === null) setWholeCode(true)
    setGotoLine((section?.line ?? 1) + (before ? before.split('\n').length : 0))
    setTab('code')
    setInspectorOpen(true)
  }

  const inspector = (
    <Inspector
      show={show}
      t={playback.t}
      selected={fullSource ? null : selected}
      hoverCell={hoverCell}
      start={selected === null ? null : startCell(show.drones.find((d) => d.number === selected)?.steps ?? [])}
      placing={placing !== null}
      onPlace={togglePlace}
      notice={runtimeError || tr(notice || note)}
      editor={
        selected === null && !fullSource && !wholeCode ? null : (
          <DroneEditor
            project={project}
            drone={fullSource ? null : selected}
            historyDrone={selected}
            marks={marks}
            editor={editor}
            onSource={onSource}
            now={now}
            goto={gotoLine}
            onGotoDone={() => setGotoLine(null)}
          />
        )
      }
    />
  )



  return (
    <div className="app" data-mode={mode} data-inspector={inspectorOpen} inert={inactive}>
      <Sidebar project={project} actions={actions} mode={mode} onMode={setMode} reference={tab === 'ref' && inspectorOpen} onReference={() => { setTab('ref'); setInspectorOpen(true) }} link={link} />
      <TopBar
        mode={mode}
        project={project}
        actions={actions}
        steps={steps}
        onCheck={runCheck}
        onStep={onStep}
        onEmergency={emergency}
        status={flying ? 'flying' : armed ? 'armed' : 'sim'}
        finding={hint && !runtimeError && timedOut.length === 0 && !startBlock ? { tone: 'info', text: hint } : finding}
        onSave={() => actions.onSave(false)}
        inspectorOpen={inspectorOpen}
        onInspector={() => setInspectorOpen((open) => !open)}
      />
      <main className="sheet">
        <div className="stage">
          <div className="work">{well}</div>
          {inspectorOpen && (
            <RightPanel
              tab={tab}
              onTab={setTab}
              fleetCount={link.active.length}
              transport={
                <Transport
                  t={playback.t}
                  duration={show.duration}
                  playing={playback.playing}
                  speed={playback.speed}
                  onToggle={playback.toggle}
                  onSpeed={playback.setSpeed}
                  onSeek={playback.seek}
                />
              }
              score={
                <Timetable
                  show={show}
                  t={playback.t}
                  selected={selected}
                  onSelect={setSelected}
                  onSeek={playback.seek}
                  onHover={setHint}
                  onAdd={show.drones.length < MAX_DRONES ? addOne : null}
                  onNote={addNoteAt}
                />
              }
              code={inspector}
              checks={<Checks groups={groups} stale={check === 'stale'} onJump={jump} />}
              reference={<Reference onInsert={insertReference} />}
              fleet={
                link.active.length === 0 && link.archive.length === 0 ? (
                  <p className="rp-none">{tr('Включите дроны: они найдут компьютер сами.')}</p>
                ) : (
                  <div className="rp-fleet">
                    <LivePanel
                      active={link.active}
                      archive={link.archive}
                      numbers={show.drones.map((d) => d.number)}
                      roles={roles}
                      autoIps={new Set(Object.keys(roles).filter((ip) => roles[ip] && !(ip in manual)))}
                      onRole={(ip, n) => (n === null ? assign(roles[ip] ?? -1, null) : assign(n, ip))}
                      uploads={Object.fromEntries(Object.entries(uploads).filter(([ip, u]) => u.revision === project.revision && u.role === roles[ip]))}
                      onForget={() => void link.forget()}
                    />
                  </div>
                )
              }
            />
          )}
        </div>
      </main>
    </div>
  )
}

const EMPTY: ShowData = { name: '', drones: {} }
type ProjectFile = Pick<Project, 'source' | 'data' | 'label' | 'path' | 'saved'>

export default function App() {
  const firstShow = SHOWS.find((s) => s.id === START.show) ?? SHOWS.find((s) => s.id === 'my_dream') ?? SHOWS[0]
  const [project, setProject] = useState<Project>({
    key: 0,
    revision: 0,
    source: firstShow.source,
    data: firstShow.data ?? EMPTY,
    label: firstShow.file,
    path: null,
    saved: true,
    run: { state: 'running' },
  })
  const currentProject = useRef(project)
  const updateProject = useCallback((update: (current: Project) => Project) => {
    const next = update(currentProject.current)
    if (next === currentProject.current) return
    currentProject.current = next
    setProject(next)
  }, [])
  useLang() // the whole page redraws when the language changes
  // the start window greets a launch without an address that points at a show
  const [home, setHome] = useState(START.show === null)
  const [wizard, setWizard] = useState(PARAMS.get('wizard') === '1')
  const [wizardTab, setWizardTab] = useState<'example' | 'blank'>('example')
  const [opened, setOpened] = useState(0) // projects opened by the user; the start state only belongs to the first one
  const [note, setNote] = useState('')
  const saving = useRef<Promise<boolean> | null>(null)
  const leaving = useRef(false)

  // The source runs in Python a moment after the last keystroke; a run that is overtaken by a newer one is dropped.
  useEffect(() => {
    const { key, revision, source, path } = project
    const timer = setTimeout(
      async () => {
        const result = await runner.run(source, path ? baseName(path) : 'show.py')
        if ('stale' in result) return
        updateProject((p) => {
          if (p.key !== key || p.revision !== revision) return p
          return 'ok' in result ? { ...p, data: result.ok, run: { state: 'ok' } } : { ...p, run: { state: 'error', error: result.error, line: result.line } }
        })
      },
      revision === 0 ? 0 : 450,
    )
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.revision])

  const save = useCallback((asNew: boolean) => {
    const { key, revision, source, data } = currentProject.current
    const write = async () => {
      const current = currentProject.current
      if (current.key !== key) return false
      try {
        const done = await saveProjectFile(source, asNew ? null : current.path, data.name || 'show')
        if (!done) return false
        updateProject((p) => p.key === key ? { ...p, path: done.path, saved: p.revision === revision } : p)
        if (currentProject.current.key === key) setNote(tr('Сохранено: {name}', { name: baseName(done.path) }))
        return true
      } catch (e) {
        if (currentProject.current.key === key) {
          setNote(e instanceof Error ? tr('Не удалось сохранить: {why}', { why: e.message }) : tr('Не удалось сохранить файл.'))
        }
        return false
      }
    }
    const result = saving.current ? saving.current.then(write) : write()
    saving.current = result
    void result.then(() => {
      if (saving.current === result) saving.current = null
    })
    return result
  }, [updateProject])

  const mayLeave = useCallback(async () => {
    const { key, revision, saved } = currentProject.current
    if (saved) return true
    const choice = await confirmUnsaved()
    const sameRevision = () => currentProject.current.key === key && currentProject.current.revision === revision
    if (choice === 'cancel' || !sameRevision()) return false
    if (choice === 'discard') return true
    return await save(false) && sameRevision() && currentProject.current.saved
  }, [save])

  useEffect(() => window.litebee?.onCloseRequest(async () => {
    if (leaving.current) return false
    leaving.current = true
    try {
      return await mayLeave()
    } finally {
      leaving.current = false
    }
  }), [mayLeave])

  const replace = async (load: () => ProjectFile | null | Promise<ProjectFile | null>) => {
    if (leaving.current) return
    leaving.current = true
    try {
      const { key, revision } = currentProject.current
      if (!(await mayLeave())) return
      const next = await load()
      if (!next || currentProject.current.key !== key || currentProject.current.revision !== revision) return
      updateProject((p) => ({ ...next, key: p.key + 1, revision: p.revision + 1, run: { state: 'running' } }))
      setOpened((n) => n + 1)
      setNote('')
      setHome(false)
      setWizard(false)
    } catch (e) {
      setNote(e instanceof Error ? e.message : tr('Не удалось открыть файл.'))
    } finally {
      leaving.current = false
    }
  }
  const openedFile = (file: { text: string; path: string }): ProjectFile => ({
    source: file.text, data: EMPTY, label: baseName(file.path), path: file.path, saved: true,
  })
  const actions: ProjectActions = {
    onNew: (name, drones) => replace(() => {
      const title = tr(name.trim() || 'Новый проект')
      return { source: newSource(title, drones), data: newProject(title, drones), label: projectFileName(name || 'новый', 'py'), path: null, saved: false }
    }),
    onExample: (id) => replace(() => {
      const s = SHOWS.find((x) => x.id === id)
      return s ? { source: localizeSource(s.source), data: s.data ?? EMPTY, label: s.file, path: null, saved: true } : null
    }),
    onOpen: () => replace(async () => {
      await saving.current
      const file = await openProjectFile()
      return file ? openedFile(file) : null
    }),
    onOpenPath: (path) => replace(async () => {
      await saving.current
      const file = await window.litebee?.readProject(path)
      if (file) return openedFile(file)
      setNote(tr('Файл не найден: {name}', { name: baseName(path) }))
      return null
    }),
    onSave: save,
    onWizard: () => setWizard(true),
    onHome: () => setHome(true),
  }

  return (
    <>
      <Workspace
        key={project.key}
        project={project}
        actions={actions}
        onSource={(text) => updateProject((p) => p.key !== project.key || p.source === text ? p : {
          ...p, source: text, revision: p.revision + 1, saved: false, run: { state: 'running' },
        })}
        note={note}
        first={opened === 0}
        inactive={home || wizard}
      />
      {home && (
        <StartScreen
          inactive={wizard}
          onWizard={(tab) => {
            setWizardTab(tab)
            setWizard(true)
          }}
          onOpen={actions.onOpen}
          onOpenRecent={actions.onOpenPath}
          onExample={actions.onExample}
          onContinue={() => setHome(false)}
          projectName={project.data.name}
        />
      )}
      {wizard && (
        <NewProjectWizard
          initialTab={wizardTab}
          onCancel={() => setWizard(false)}
          onBlank={actions.onNew}
          onExample={actions.onExample}
        />
      )}
    </>
  )
}
