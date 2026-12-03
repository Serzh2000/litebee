import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import { undo } from '@codemirror/commands'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { setLang } from '../src/core/i18n'
import type { Project, ProjectActions } from '../src/renderer/src/App'

type Effect = () => void | (() => void)
type RefBox = { current: unknown }
type NodeProps = Record<string, any>
type Node = ReactElement<NodeProps>

// Shallow rendering keeps the component callbacks and effects under test, without a browser or a canvas.
const hooks = vi.hoisted(() => {
  let active: unknown[], index = 0
  let layout: Effect[], passive: Effect[]
  const effect = (queue: Effect[], fn: Effect, deps?: unknown[]) => {
    const at = index++
    const last = active[at] as { deps?: unknown[]; clean?: () => void } | undefined
    if (deps && last?.deps?.length === deps.length && deps.every((v, i) => Object.is(v, last.deps![i]))) return
    const next = { deps, clean: undefined as (() => void) | undefined }
    active[at] = next
    queue.push(() => { last?.clean?.(); next.clean = fn() || undefined })
  }
  return {
    begin(state: unknown[]) { active = state; index = 0; layout = []; passive = [] },
    suspend() {
      const frame = { active, index, layout, passive }
      return () => { ({ active, index, layout, passive } = frame) }
    },
    finish() { [...layout, ...passive].forEach((fn) => fn()) },
    state(init: unknown) {
      const at = index++, owner = active
      if (!(at in owner)) owner[at] = typeof init === 'function' ? init() : init
      return [owner[at], (value: unknown) => { owner[at] = typeof value === 'function' ? value(owner[at]) : value }]
    },
    ref(value: unknown) { const at = index++; return active[at] ?? (active[at] = { current: value }) },
    layout(fn: Effect, deps?: unknown[]) { effect(layout, fn, deps) },
    passive(fn: Effect, deps?: unknown[]) { effect(passive, fn, deps) },
    handle(ref: RefBox | null, init: () => unknown) { if (ref) layout.push(() => { ref.current = init() }) },
  }
})

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: hooks.state, useRef: hooks.ref, useLayoutEffect: hooks.layout, useEffect: hooks.passive, useImperativeHandle: hooks.handle,
  useMemo: (fn: () => unknown) => fn(), useCallback: (fn: unknown) => fn, useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
}))

const runner = vi.hoisted(() => ({ warm: vi.fn(), run: vi.fn() }))
vi.mock('../src/renderer/src/python/runShow', () => ({ runner }))
const sceneHarness = vi.hoisted(() => ({
  renderer: vi.fn(), model: vi.fn(), rendered: vi.fn(),
}))
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal<typeof import('three')>(),
  WebGLRenderer: class {
    constructor() { sceneHarness.renderer() }
    domElement = { addEventListener() {}, removeEventListener() {} }
    setPixelRatio() {}
    setSize() {}
    dispose() {}
    render = sceneHarness.rendered
  },
}))
vi.mock('three/examples/jsm/controls/OrbitControls.js', async () => {
  const { Vector3 } = await import('three')
  return { OrbitControls: class { target = new Vector3(); update() {}; dispose() {} } }
})
vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class { loadAsync = sceneHarness.model },
}))
vi.mock('../src/renderer/src/data/shows', () => ({
  CATALOG: [],
  SHOWS: [{
    id: 'quarter_square',
    file: 'quarter_square.py',
    source: "from litebee_show import Show\nshow = Show('Square')\n",
    data: { name: 'Square', drones: {} },
  }],
}))

vi.mock('@codemirror/view', async (importOriginal) => {
  const original = await importOriginal<typeof import('@codemirror/view')>()
  return {
    ...original,
    EditorView: new Proxy(original.EditorView, {
      construct(_, [{ state: initialState }]: [{ state: EditorState }]) {
        let state = initialState
        return {
          get state() { return state },
          destroy() {},
          focus() {},
          dispatch(spec: TransactionSpec) {
            const transaction = state.update(spec)
            state = transaction.state
            for (const listener of state.facet(original.EditorView.updateListener)) {
              listener({ state, docChanged: transaction.docChanged, transactions: [transaction] } as never)
            }
          },
        }
      },
    }),
  }
})

import { CodeEditor } from '../src/renderer/src/components/CodeEditor'
import { DroneEditor } from '../src/renderer/src/components/DroneEditor'
import { Inspector } from '../src/renderer/src/components/Inspector'
import { RightPanel } from '../src/renderer/src/components/RightPanel'
import { TopBar } from '../src/renderer/src/components/TopBar'
import { NewProjectWizard } from '../src/renderer/src/components/NewProjectWizard'
import { Timetable } from '../src/renderer/src/components/Timetable'
import { Reference } from '../src/renderer/src/components/Reference'
import { FULL } from '../src/core/area'
import { buildShow } from '../src/core/show'

const location = { search: '?show=quarter_square' }
const bridge = {
  openProject: vi.fn(), readProject: vi.fn(), saveProject: vi.fn(), confirmUnsaved: vi.fn(), setLang: vi.fn(),
  onCloseRequest: vi.fn(),
}
let App: typeof import('../src/renderer/src/App').default
let MatChart: typeof import('../src/renderer/src/components/MatChart').MatChart
let Mat3D: typeof import('../src/renderer/src/components/Mat3D').Mat3D
let LinkChip: typeof import('../src/renderer/src/components/LinkChip').LinkChip
let useLink: typeof import('../src/renderer/src/state/useLink').useLink

function stubWindow() {
  vi.stubGlobal('location', location)
  vi.stubGlobal('window', { location, innerWidth: 1440, litebee: bridge, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('document', { documentElement: {} })
}

beforeAll(async () => {
  stubWindow()
  App = (await import('../src/renderer/src/App')).default
  MatChart = (await import('../src/renderer/src/components/MatChart')).MatChart
  Mat3D = (await import('../src/renderer/src/components/Mat3D')).Mat3D
  LinkChip = (await import('../src/renderer/src/components/LinkChip')).LinkChip
  useLink = (await import('../src/renderer/src/state/useLink')).useLink
  vi.unstubAllGlobals()
}, 30000)

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  stubWindow()
})

afterEach(() => {
  setLang('ru')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function find(tree: ReactNode, type: unknown): Node | undefined {
  if (!isValidElement<NodeProps>(tree)) return
  if (tree.type === type) return tree
  for (const child of Children.toArray(tree.props.children)) {
    const result = find(child, type)
    if (result) return result
  }
}

function render(component: () => ReactNode, state: unknown[]) {
  hooks.begin(state)
  const tree = component()
  if (isValidElement<NodeProps>(tree) && tree.type === 'div' && tree.props.ref) {
    tree.props.ref.current ??= {}
  }
  hooks.finish()
  return tree
}

function session() {
  const state: unknown[] = []
  const flush = () => Children.toArray((render(App, state) as Node).props.children)[0] as Node
  const current = () => flush().props as { project: Project; actions: ProjectActions; onSource: (source: string) => void }
  return { current, workspace: flush }
}

const head = "from litebee_show import Show\nshow = Show('Test')\n"
const first = 'd = show.drone(1)\nd.code(13, 1)\n\n'
const second = 'd = show.drone(2)\nd.code(15, 1)\n'
const noHighlights = { run: [], light: [] }

const chartProps = {
  show: buildShow({
    name: 'Two drones',
    drones: {
      '1': [{ kind: 'code', seconds: 1, args: { cell: 13 }, line: 1 }],
      '2': [{ kind: 'code', seconds: 1, args: { cell: 20 }, line: 2 }],
    },
  }),
  t: 0, area: FULL, size: { width: 518, height: 516 },
  selected: null, onSelect: vi.fn(), hoverCell: null, onHoverCell: vi.fn(),
}

it('marks a live approach between fresh assigned drones', () => {
  const drone = { droneId: '1', batteryV: 8, y: 40, z: 70, cell: 13, fix: true, running: true, lost: false, silentMs: 100 }
  const live = [{ ...drone, ip: 'first', x: 40 }, { ...drone, ip: 'second', x: 70 }]
  const renderChart = (drones: LiveDrone[]) => render(() => MatChart({
    ...chartProps, live: drones, roles: { first: 1, second: 2 },
  }), [])
  const actualDanger = (tree: ReactNode) => Children.toArray((tree as Node).props.children)
    .filter((child) => (child as Node).props.stroke === 'var(--danger)')
  expect(actualDanger(renderChart(live))).toHaveLength(1)
  expect(actualDanger(renderChart([live[0], { ...live[1], silentMs: 3000 }]))).toHaveLength(0)
  expect(actualDanger(renderChart([live[0], { ...live[1], ip: 'unassigned' }]))).toHaveLength(0)
})

it('draws a hovered cell as a rectangle and picks row 11 on the top edge', () => {
  const onPick = vi.fn()
  const tree = render(() => MatChart({ ...chartProps, hoverCell: 132, onPick }), []) as Node
  const highlight = Children.toArray(tree.props.children).find((child) => (child as Node).props.opacity === 0.55) as Node
  expect.soft(highlight.props).toMatchObject({ x: 0, y: 0, width: 40, height: 40 })
  tree.props.onClick({ clientX: 31, clientY: 6, currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) } })
  expect(onPick).toHaveBeenCalledWith(132)
})

it('keeps a very long show ruler bounded by its measured width', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const props = {
    show: { ...chartProps.show, duration: 1_000_000 }, t: 0, selected: null,
    onSelect: vi.fn(), onSeek: vi.fn(), onHover: vi.fn(), onAdd: null, onNote: vi.fn(),
  }
  const state: unknown[] = []
  const draw = () => render(() => Timetable(props), state) as Node
  const ruler = (tree: Node) => tree.props.children[0].props.children[1].props
  ruler(draw()).ref({ clientWidth: 600, clientHeight: 25 })
  draw()
  const ticks = ruler(draw()).children as Node[]
  expect.soft(ticks.length).toBeLessThan(100)
  expect(ticks.filter((tick) => tick.props['data-num']).length).toBeGreaterThan(1)
})

it('updates adapters periodically when idle and again when the link menu opens', async () => {
  const wifi = [{ name: 'Drone Wi-Fi', ip: '192.168.13.100' }]
  const adapters = vi.fn().mockResolvedValueOnce([]).mockResolvedValue(wifi)
  const state = vi.fn().mockResolvedValue({ allowed: false, pcIp: null, drones: [] })
  vi.stubGlobal('window', { location, litebee: { link: { adapters, state } } })
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  const hookState: unknown[] = []
  const drawLink = () => {
    hooks.begin(hookState)
    const link = useLink()
    hooks.finish()
    return link
  }
  drawLink()
  await vi.advanceTimersByTimeAsync(10_000)
  const link = drawLink()
  expect.soft(link.adapters).toEqual(wifi)
  const calls = adapters.mock.calls.length
  const chipState: unknown[] = []
  const drawChip = () => render(() => LinkChip({ link }), chipState) as Node
  drawChip().props.children[0].props.onClick()
  drawChip()
  expect(adapters).toHaveBeenCalledTimes(calls + 1)
})

it('filters the reference by the translated summary after a language change', () => {
  const state: unknown[] = []
  const draw = () => render(() => Reference({ onInsert: vi.fn() }), state) as Node
  draw().props.children[2].props.children[1].props.onChange({ target: { value: 'position module' } })
  const matches = (tree: Node) => Children.toArray(tree.props.children[3].props.children[0])
  expect(matches(draw())).toHaveLength(0)
  setLang('en')
  expect(matches(draw()).length).toBeGreaterThan(0)
})

it('renders the return-to-2D guidance if the WebGL renderer cannot start', () => {
  sceneHarness.renderer.mockImplementation(() => { throw new Error('WebGL2 unavailable') })
  const state: unknown[] = []
  const draw = () => render(() => Mat3D(chartProps), state) as Node
  draw()
  expect(draw().props.children[0].props.children).toContain('Переключитесь в 2D')
})

it('releases an expired marker and a removed drone without disposing shared model resources', async () => {
  const THREE = await import('three')
  const model = new THREE.Group()
  const geometry = new THREE.BoxGeometry()
  const material = new THREE.MeshStandardMaterial({ name: 'Opal LED diffuser' })
  model.add(new THREE.Mesh(geometry, material))
  const sharedGeo = vi.spyOn(geometry, 'dispose')
  const sharedMat = vi.spyOn(material, 'dispose')
  sceneHarness.model.mockResolvedValue({ scene: model })
  const host = { appendChild() {}, removeChild() {} }
  const canvas = { getContext: () => new Proxy({}, { get: () => () => undefined }) }
  vi.stubGlobal('document', { documentElement: {}, createElement: () => canvas })
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }))
  vi.stubGlobal('Path2D', class {})
  let frame!: () => void
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { frame = fn; return 1 })
  const live = [{ ip: 'marker', x: 40, y: 40, z: 70, batteryV: 8, fix: true, lost: false, silentMs: 100 }] as LiveDrone[]
  const hookState: unknown[] = []
  const draw = (props: Parameters<typeof Mat3D>[0]) => {
    hooks.begin(hookState)
    const tree = Mat3D(props) as Node
    tree.props.ref.current = host
    hooks.finish()
  }
  draw({ ...chartProps, live })
  await Promise.resolve()
  await Promise.resolve()
  frame()
  const scene = sceneHarness.rendered.mock.lastCall![0] as import('three').Scene
  const marker = scene.children.find((group) => group.children.length === 4)!
  const tag = marker.children[3] as import('three').Sprite
  const markerTexture = vi.spyOn(tag.material.map!, 'dispose')
  const markerGeo = vi.spyOn((marker.children[0] as import('three').Mesh).geometry, 'dispose')
  const drone = scene.children.find((group) => group.children[1] instanceof THREE.Sprite && group !== marker)!
  const plate = drone.children[1] as import('three').Sprite
  const plateMat = vi.spyOn(plate.material, 'dispose')
  const plateTexture = vi.spyOn(plate.material.map!, 'dispose')
  draw({ ...chartProps, show: { ...chartProps.show, drones: [] } })
  frame()
  expect.soft(scene.children).not.toContain(marker)
  expect.soft(scene.children).not.toContain(drone)
  for (const spy of [markerTexture, markerGeo, plateMat, plateTexture]) expect.soft(spy).toHaveBeenCalledOnce()
  expect(sharedGeo).not.toHaveBeenCalled()
  expect(sharedMat).not.toHaveBeenCalled()
})

function drawCode(props: NodeProps, state: unknown[], ref: RefBox | null = null) {
  const tree = render(
    () => (CodeEditor as unknown as { render: (props: NodeProps, ref: RefBox | null) => ReactNode }).render(props, ref),
    state,
  ) as Node
  return tree.props.ref.current.editorView as { state: EditorState; dispatch: (spec: TransactionSpec) => void }
}

function workspaceScreen(project: Partial<Project> = {}) {
  const workspace = session().workspace()
  const state: unknown[] = []
  const onSource = vi.fn()
  const draw = (overrides: Partial<Project> = {}) => render(() => (workspace.type as (props: NodeProps) => ReactNode)({
    ...workspace.props, project: { ...workspace.props.project, ...project, ...overrides }, onSource,
  }), state) as Node
  return { draw, onSource }
}

it('01 stops simulation even when a wizard consumes Esc', async () => {
  vi.stubGlobal('HTMLElement', class {})
  runner.run.mockResolvedValue({ stale: true })
  const emergency = vi.fn().mockResolvedValue(1)
  const link = { adapters: vi.fn().mockResolvedValue([]), emergency,
    state: vi.fn().mockResolvedValue({ armed: true, loaded: [], drones: [] }) }
  const add = vi.fn()
  const remove = vi.fn()
  Object.assign(window, { litebee: { ...bridge, link }, addEventListener: add, removeEventListener: remove })
  vi.stubGlobal('requestAnimationFrame', vi.fn())
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const screen = workspaceScreen()
  const drawTransport = () => find(screen.draw(), RightPanel)!.props.transport.props
  drawTransport().onToggle()
  await vi.advanceTimersByTimeAsync(0)
  expect(drawTransport().playing).toBe(true)
  const wizard = vi.fn()
  render(() => NewProjectWizard({ onCancel: wizard, onBlank: vi.fn(), onExample: vi.fn() }), [])
  const captures = add.mock.calls.filter(([event, fn, capture]) => event === 'keydown' && capture === true &&
    !remove.mock.calls.some((call) => call[1] === fn))
  const key = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() }
  for (const [, handler] of captures) handler(key)
  expect(wizard).toHaveBeenCalledOnce()
  expect(drawTransport().playing).toBe(false)
  expect(emergency).not.toHaveBeenCalled()
})

it('05.19 shows a runner error without a line and marks the old report stale', () => {
  const screen = workspaceScreen()
  screen.draw({ run: { state: 'ok' } })
  const tree = screen.draw({ run: { state: 'error', error: 'Python не ответил' } })
  const panel = find(tree, RightPanel)!
  expect.soft(panel.props.code.props.notice).toBe('Python не ответил')
  expect(panel.props.checks.props.stale).toBe(true)
})

it('05.20 keeps the edit history when a broken section opens the whole file', () => {
  const droneState: unknown[] = []
  const editor = { current: null }
  const project = session().current().project
  let source = head + first + second
  let drone: number | null = 1
  let key: Node['key'] = null
  let editorState: unknown[] = []
  const draw = () => {
    const child = find(render(() => DroneEditor({
      project: { ...project, source }, drone, historyDrone: 1, marks: [], editor,
      onSource: (s) => { source = s }, now: noHighlights, goto: null, onGotoDone() {},
    } as Parameters<typeof DroneEditor>[0]), droneState), CodeEditor)!
    if (child.key !== key) editorState = []
    key = child.key
    return drawCode(child.props, editorState)
  }
  const section = draw()
  const at = first.indexOf('code(13, 1)') + 'code(13, 1'.length
  section.dispatch({ changes: { from: at, to: at + 1 }, userEvent: 'delete.backward' })
  expect(source).toBe(head + first.replace('code(13, 1)', 'code(13, 1') + second)
  drone = null
  const whole = draw()
  expect(whole.state.doc.toString()).toBe(source)
  expect(undo(whole)).toBe(true)
  expect(source).toBe(head + first + second)
})

it.each(['ok', 'error'] as const)('05.21 inserts a reference example in the selected section when the run is %s', (state) => {
  const data = { name: 'Test', drones: { '1': [], '2': [] } }
  const tail = state === 'error' ? second.replace('15, 1)', '15, 1') : second
  const screen = workspaceScreen({ source: head + first + tail, data, run: { state } })
  const score = find(screen.draw(), RightPanel)!
  score.props.score.props.onSelect(1)
  score.props.onTab('ref')
  const ref = find(screen.draw(), RightPanel)!
  expect(ref.props.tab).toBe('ref')
  ref.props.reference.props.onInsert("d.rgb('red')", 'drone')
  expect.soft(screen.onSource).toHaveBeenCalledWith(head + first.trimEnd() + "\nd.rgb('red')\n\n" + tail)
  expect(find(screen.draw(), RightPanel)!.props.tab).toBe('code')
})

it('15 preserves the head and other drones across successive edits of a broken section header', () => {
  const state: unknown[] = []
  const codeState: unknown[] = []
  let source = head + first + second
  const editor = { current: null }
  const project = session().current().project
  const renderSection = () => find(render(() => DroneEditor({
    project: { ...project, source }, drone: 1, marks: [], editor,
    onSource: (text) => { source = text }, now: noHighlights, goto: null, onGotoDone() {},
  }), state), CodeEditor)!.props
  const type = (from: string, to: string) => {
    const view = drawCode(renderSection(), codeState)
    const at = view.state.doc.toString().indexOf(from)
    view.dispatch({ changes: { from: at, to: at + from.length, insert: to } })
  }
  type('show.drone(1)', 'show.drone(1')
  type('code(13', 'code(14')
  expect(source).toBe(head + first.replace('show.drone(1)', 'show.drone(1').replace('code(13', 'code(14') + second)
})

it('15 loads external source updates into CodeMirror without echoing them back as edits', () => {
  const state: unknown[] = []
  const onChange = vi.fn()
  const props = { value: first, onChange, marks: [], now: noHighlights, follow: false }
  drawCode(props, state)
  const whole = head + first.replace('code(13', 'code(16') + second
  const view = drawCode({ ...props, value: whole }, state)
  expect(view.state.doc.toString()).toBe(whole)
  expect(onChange).not.toHaveBeenCalled()
})

it('16 opens the whole-file editor at the error in an opened invalid project', async () => {
  const app = session()
  bridge.openProject.mockResolvedValue({ path: 'invalid.py', text: head + 'd = show.drone(\n' })
  runner.run.mockResolvedValue({ error: 'Синтаксическая ошибка', line: 3 })
  await app.current().actions.onOpen()
  app.current()
  await vi.advanceTimersByTimeAsync(450)
  const workspace = app.workspace()
  const state: unknown[] = []
  const draw = () => render(() => (workspace.type as (props: NodeProps) => ReactNode)(workspace.props), state)
  draw()
  const panel = find(draw(), RightPanel)!
  expect.soft(panel.props.tab).toBe('code')
  const inspector = panel.props.code as Node
  const editor = find(Inspector(inspector.props as Parameters<typeof Inspector>[0]), DroneEditor)
  expect(editor?.props).toMatchObject({ drone: null, goto: 3 })
  hooks.begin([])
  const child = find(DroneEditor(editor!.props as Parameters<typeof DroneEditor>[0]), CodeEditor)!
  const resumeParent = hooks.suspend()
  const view = drawCode(child.props, [], child.props.ref as RefBox)
  resumeParent()
  hooks.finish()
  expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from)
})

it.each(['onNew', 'onExample', 'onOpen', 'onOpenPath'] as const)('20 keeps dirty source when %s is cancelled', async (action) => {
  const app = session()
  app.current().onSource('unsaved')
  bridge.confirmUnsaved.mockResolvedValue('cancel')
  bridge.openProject.mockResolvedValue({ path: 'opened.py', text: 'replacement' })
  bridge.readProject.mockResolvedValue({ path: 'recent.py', text: 'replacement' })
  const actions = app.current().actions
  if (action === 'onNew') await actions.onNew('Replacement', 1)
  else if (action === 'onExample') await actions.onExample('quarter_square')
  else if (action === 'onOpen') await actions.onOpen()
  else await actions.onOpenPath('recent.py')
  expect.soft(bridge.confirmUnsaved).toHaveBeenCalledOnce()
  expect(app.current().project).toMatchObject({ source: 'unsaved', saved: false })
})

it.each(['save', 'discard', 'cancel'] as const)('20 handles %s when the window asks to close', async (choice) => {
  const app = session()
  app.current().onSource('unsaved')
  const close = bridge.onCloseRequest.mock.calls[0][0] as () => Promise<boolean>
  bridge.confirmUnsaved.mockResolvedValue(choice)
  bridge.saveProject.mockResolvedValue({ path: 'saved.py' })
  expect(await close()).toBe(choice !== 'cancel')
  expect(bridge.saveProject).toHaveBeenCalledTimes(choice === 'save' ? 1 : 0)
  expect(app.current().project.saved).toBe(choice === 'save')
})

it('20 keeps the window open when the save dialog is cancelled', async () => {
  const app = session()
  app.current().onSource('unsaved')
  const close = bridge.onCloseRequest.mock.calls[0][0] as () => Promise<boolean>
  bridge.confirmUnsaved.mockResolvedValue('save')
  bridge.saveProject.mockResolvedValue(null)
  expect(await close()).toBe(false)
  expect(app.current().project).toMatchObject({ source: 'unsaved', saved: false })
})

it('20 reopens the freshly saved source when opening the same file', async () => {
  const app = session()
  const path = 'existing.py'
  let disk = 'previous'
  bridge.openProject.mockImplementation(async () => ({ path, text: disk }))
  await app.current().actions.onOpen()
  app.current().onSource('edited')
  bridge.confirmUnsaved.mockResolvedValue('save')
  bridge.saveProject.mockImplementation(async ({ text }: { text: string }) => {
    disk = text
    return { path }
  })
  await app.current().actions.onOpen()
  expect(app.current().project).toMatchObject({ source: 'edited', path, saved: true })
})

it.each(['onOpen', 'onOpenPath'] as const)('12 waits for a save already in progress before %s reads the same file', async (action) => {
  const app = session()
  const path = 'existing.py'
  let disk = 'previous'
  bridge.openProject.mockImplementation(async () => ({ path, text: disk }))
  bridge.readProject.mockImplementation(async () => ({ path, text: disk }))
  await app.current().actions.onOpen()
  app.current().onSource('edited')
  bridge.confirmUnsaved.mockResolvedValue('discard')
  let complete!: () => void
  bridge.saveProject.mockImplementation(({ text }: { text: string }) => new Promise((resolve) => {
    complete = () => { disk = text; resolve({ path }) }
  }))
  const save = app.current().actions.onSave(false)
  const open = action === 'onOpen' ? app.current().actions.onOpen() : app.current().actions.onOpenPath(path)
  await vi.advanceTimersByTimeAsync(0)
  expect.soft(bridge.openProject).toHaveBeenCalledOnce()
  expect.soft(bridge.readProject).not.toHaveBeenCalled()
  complete()
  await Promise.all([save, open])
  expect(app.current().project).toMatchObject({ source: 'edited', path, saved: true })
})

it.each([false, true])('21 applies a completed save only to its original snapshot (replace: %s)', async (replace) => {
  const app = session()
  app.current().onSource('to save')
  let complete!: (file: { path: string }) => void
  bridge.saveProject.mockImplementation(() => new Promise((resolve) => { complete = resolve }))
  const save = app.current().actions.onSave(true)
  if (replace) {
    bridge.confirmUnsaved.mockResolvedValue('discard')
    await app.current().actions.onNew('Replacement', 1)
  } else {
    app.current().onSource('newer edit')
  }
  complete({ path: 'old.py' })
  await save
  expect(app.current().project).toMatchObject({ saved: false, path: replace ? null : 'old.py' })
})

it('23 escapes a Cyrillic project title with an apostrophe once in English', async () => {
  setLang('en')
  const app = session()
  await app.current().actions.onNew("Шоу O'Brien", 1)
  expect(app.current().project.source.split('\n')[2]).toBe("show = Show('Шоу O\\'Brien')")
})


it.each(['idle', 'armed', 'flying'])('01 handles renderer Esc locally while %s', async (status) => {
  vi.stubGlobal('HTMLElement', class {})
  runner.run.mockResolvedValue({ stale: true })
  const emergency = vi.fn().mockResolvedValue(1)
  const link = { adapters: vi.fn().mockResolvedValue([]), emergency,
    state: vi.fn().mockResolvedValue({ [status]: true, loaded: [], drones: [] }) }
  const add = vi.fn()
  const remove = vi.fn()
  Object.assign(window, { litebee: { ...bridge, link }, addEventListener: add, removeEventListener: remove })
  const screen = workspaceScreen()
  screen.draw()
  await vi.advanceTimersByTimeAsync(0)
  screen.draw()
  const active = add.mock.calls.filter(([event, fn]) => event === 'keydown' &&
    !remove.mock.calls.some((call) => call[1] === fn))
  for (const [, handle] of active) handle({ key: 'Escape' })
  expect(emergency).not.toHaveBeenCalled()
})

it('19 refreshes adapters while the link is listening', async () => {
  const wifi = { name: 'Drone Wi-Fi', ip: '192.168.13.100' }
  const adapters = vi.fn().mockResolvedValue([wifi])
  const state = vi.fn().mockResolvedValue({ pcIp: wifi.ip, allowed: true, drones: [] })
  vi.stubGlobal('window', { location, litebee: { link: { adapters, state } } })
  const hooksState: unknown[] = []
  render(() => useLink() as unknown as ReactNode, hooksState)
  await vi.advanceTimersByTimeAsync(0)
  render(() => useLink() as unknown as ReactNode, hooksState)
  adapters.mockClear()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(adapters).toHaveBeenCalledTimes(2)
})

it('22 inserts drone commands using the binding in the selected section', () => {
  const tail = second.replaceAll('d.', 'bee.').replace('d =', 'bee =')
  const screen = workspaceScreen({ source: head + first + tail, data: { name: 'Test', drones: { 1: [], 2: [] } }, run: { state: 'ok' } })
  const score = find(screen.draw(), RightPanel)!
  score.props.score.props.onSelect(2)
  score.props.onTab('ref')
  find(screen.draw(), RightPanel)!.props.reference.props.onInsert("d.rgb('green')", 'drone')
  expect(screen.onSource).toHaveBeenCalledWith(head + first + tail.trimEnd() + "\nbee.rgb('green')" + tail.slice(tail.trimEnd().length))
})


it('01 closes the link panel with Esc and keeps the explicit landing button available', async () => {
  runner.run.mockResolvedValue({ stale: true })
  const add = vi.fn()
  const emergency = vi.fn().mockResolvedValue(1)
  Object.assign(window, { litebee: { ...bridge, link: {
    adapters: vi.fn().mockResolvedValue([]), state: vi.fn().mockResolvedValue({ loaded: [], drones: [] }), emergency,
  } } })
  vi.stubGlobal('document', { documentElement: {}, addEventListener: add, removeEventListener: vi.fn() })
  const hookState: unknown[] = []
  const readLink = () => render(() => useLink() as unknown as ReactNode, hookState) as unknown as ReturnType<typeof useLink>
  const chipState: unknown[] = []
  const drawMenu = () => render(() => LinkChip({ link: readLinkValue }), chipState) as Node
  const readLinkValue = readLink()
  find(drawMenu(), 'button')!.props.onClick()
  expect(find(drawMenu(), 'button')!.props['aria-expanded']).toBe(true)
  const [, esc] = add.mock.calls.find(([event]) => event === 'keydown')!
  esc({ key: 'Escape' })
  expect(find(drawMenu(), 'button')!.props['aria-expanded']).toBe(false)
  expect(emergency).not.toHaveBeenCalled()
  find(workspaceScreen().draw(), TopBar)!.props.onEmergency()
  expect(emergency).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(0)
})

it('06 keeps the start disabled when an armed member falls silent', async () => {
  runner.run.mockResolvedValue({ stale: true })
  const a = '127.0.0.1'
  const b = '127.0.0.2'
  const drone = (ip: string, cell: number, x: number): LiveDrone =>
    ({ ip, cell, x, y: 40, z: 0, droneId: ip, batteryV: 8, running: false, lost: false, silentMs: 0, fix: true })
  const state: LinkState = {
    pcIp: '127.0.0.1', allowed: true, error: null, loaded: [], armed: false, armedIps: [], flying: false,
    outcomes: {}, drones: [drone(a, 13, 40), drone(b, 15, 120)],
  }
  const link = {
    adapters: vi.fn().mockResolvedValue([]), state: vi.fn(async () => structuredClone(state)),
    uploadBatch: vi.fn().mockResolvedValue(true),
    upload: vi.fn(async ({ ip }: { ip: string }) => { state.loaded.push(ip); return { ok: true, message: 'ok' } }),
    arm: vi.fn(async (on: boolean, ips: string[]) => {
      state.armed = on
      state.armedIps = ips
      return on
    }),
    go: vi.fn().mockResolvedValue({ ok: true, message: 'ok' }),
  }
  Object.assign(window, { litebee: { ...bridge, link } })
  const steps = (cell: number) => [{ kind: 'code' as const, seconds: 1, args: { cell }, line: 1 }]
  const screen = workspaceScreen({ data: { name: 'Pair', drones: { 1: steps(13), 2: steps(15) } }, run: { state: 'ok' } })
  const top = () => find(screen.draw(), TopBar)!.props
  top().onCheck()
  await vi.advanceTimersByTimeAsync(0)
  top().onStep(1)
  await vi.advanceTimersByTimeAsync(0)
  expect(link.uploadBatch.mock.calls).toEqual([[true], [false]])
  top().onStep(2)
  await vi.advanceTimersByTimeAsync(0)
  expect(link.arm).toHaveBeenCalledWith(true, [a, b])
  expect(top().steps[3].state).toBe('current')
  state.drones[1].silentMs = 3100
  await vi.advanceTimersByTimeAsync(500)
  expect(top().steps[3]).toMatchObject({ state: 'next', why: expect.stringContaining(b) })
  expect(top().steps[2].word).toBe('взведён')
  top().onStep(3)
  expect(link.go).not.toHaveBeenCalled()
  state.drones[1].silentMs = 0
  await vi.advanceTimersByTimeAsync(500)
  top().onStep(3)
  expect(link.go).toHaveBeenCalledWith({ ips: [a, b], maxHeightCm: 150 })
})

it('09 shows the timed-out boards in the operator status', async () => {
  runner.run.mockResolvedValue({ stale: true })
  setLang('en')
  Object.assign(window, { litebee: { ...bridge, link: {
    adapters: vi.fn().mockResolvedValue([]),
    state: vi.fn().mockResolvedValue({ loaded: [], drones: [], outcomes: { '127.0.0.1': 'finished', '127.0.0.2': 'timeout' } }),
  } } })
  const screen = workspaceScreen()
  screen.draw()
  await vi.advanceTimersByTimeAsync(0)
  expect(find(screen.draw(), TopBar)!.props.finding).toEqual({
    tone: 'negative', text: 'Drone 127.0.0.2: timed out waiting for flight completion',
  })
})
