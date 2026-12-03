import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import type { UpdateTarget } from '../src/main/updates'

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  showMessageBox: vi.fn(),
  showOpenDialog: vi.fn(),
  files: new Map<string, string>(),
  canonical: new Map<string, string>(),
  failWrite: false,
  adapters: [] as { name: string; ip: string }[],
  linkStart: vi.fn(),
  linkStarting: vi.fn<() => Promise<void>>(),
  linkShutdown: vi.fn(),
  packaged: false,
  getUpdateTarget: undefined as (() => UpdateTarget | undefined) | undefined,
  updateBlocked: undefined as (() => boolean) | undefined,
  exit: vi.fn(),
  flight: { armed: false, flying: false },
  emergency: vi.fn(),
  pending: [] as { ip: string; droneId: string }[],
  bridge: undefined as Pick<NonNullable<Window['litebee']>, 'recentProjects'> | undefined,
  invoke: vi.fn((channel: string, ...args: unknown[]): unknown => ipc.handlers.get(channel)?.({}, ...args)),
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { send: vi.fn(), setWindowOpenHandler: vi.fn() })
    close = vi.fn(() => {
      const event = { preventDefault: vi.fn() }
      this.emit('close', event)
      if (!event.preventDefault.mock.calls.length) this.emit('closed')
      return event
    })
    constructor() { super(); ipc.windows.push(this) }
    static fromWebContents = (contents: unknown) => ipc.windows.find((win) => win.webContents === contents)
    static getFocusedWindow = () => ipc.windows.at(-1)
    isDestroyed = () => false
    setEnabled = vi.fn()
    loadURL = vi.fn(async () => {})
  }
  const ipcMain = Object.assign(new EventEmitter(), { handle: (name: string, handler: (...args: any[]) => any) => ipc.handlers.set(name, handler) })
  const app = Object.assign(new EventEmitter(), { whenReady: async () => {}, getPath: () => '', exit: ipc.exit })
  Object.defineProperty(app, 'isPackaged', { get: () => ipc.packaged })
  return {
    app, BrowserWindow, ipcMain, dialog: { showMessageBox: ipc.showMessageBox, showOpenDialog: ipc.showOpenDialog }, nativeTheme: {},
    net: {}, protocol: { registerSchemesAsPrivileged() {}, handle() {} }, shell: {},
    contextBridge: { exposeInMainWorld: (_key: string, api: typeof ipc.bridge) => { ipc.bridge = api } },
    ipcRenderer: { invoke: async (channel: string, ...args: unknown[]) => ipc.invoke(channel, ...args) },
  }
})

vi.mock('../src/main/updates', () => ({
  registerUpdates: (getTarget: () => UpdateTarget | undefined, updateBlocked: () => boolean) => {
    ipc.getUpdateTarget = getTarget
    ipc.updateBlocked = updateBlocked
  },
}))

vi.mock('../src/main/allow', () => ({ loadAllowed: () => false, saveAllowed() {} }))
vi.mock('../src/main/link', async (importOriginal) => {
  const { Link } = await importOriginal<typeof import('../src/main/link')>()
  return {
    adapters: () => ipc.adapters,
    Link: class extends Link {
      private currentIp: string | null = null
      async start(ip: string) {
        if (this.currentIp) await this.shutdown()
        ipc.linkStart(ip)
        await ipc.linkStarting()
        this.currentIp = ip
      }
      async shutdown() { ipc.linkShutdown(); this.currentIp = null; await super.shutdown() }
      state() { return { ...super.state(), ...ipc.flight, pcIp: this.currentIp } }
      emergencyLand() { ipc.emergency(); return 1 }
      pendingLandings() { return ipc.pending }
      hasLandingWork() { return Boolean(ipc.pending.length) }
      hasActiveOperation() { return ipc.flight.armed || ipc.flight.flying || super.hasActiveOperation() }
    },
  }
})
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  readFileSync: (path: string) => {
    if (!ipc.files.has(path)) throw Object.assign(new Error('missing file'), { code: 'ENOENT' })
    return ipc.files.get(path)
  },
  writeFileSync: (path: string, text: string) => { ipc.files.set(path, text) },
  renameSync: (from: string, to: string) => {
    if (!ipc.files.has(from)) throw new Error('missing temporary file')
    ipc.files.set(to, ipc.files.get(from)!)
    ipc.files.delete(from)
  },
  unlinkSync: (path: string) => { ipc.files.delete(path) },
  existsSync: (path: string) => ipc.files.has(path),
  realpathSync: (path: string) => ipc.canonical.get(path) ?? path,
  statSync: (path: string) => ({ isFile: () => ipc.files.has(path) }),
}))
vi.mock('node:fs/promises', () => ({
  realpath: async (path: string) => ipc.canonical.get(path) ?? path,
  readFile: async (path: string) => ipc.files.get(path),
  writeFile: async (path: string, text: string) => {
    if (ipc.failWrite) {
      ipc.files.set(path, text.slice(0, 3))
      throw new Error('disk full')
    }
    ipc.files.set(path, text)
  },
  rename: async (from: string, to: string) => {
    ipc.files.set(to, ipc.files.get(from)!)
    ipc.files.delete(from)
  },
  unlink: async (path: string) => { ipc.files.delete(path) },
}))

const recentFile = 'recent-projects.json'

beforeEach(() => {
  vi.resetModules()
  ipc.files.clear()
  ipc.canonical.clear()
  ipc.windows.length = 0
  ipc.invoke.mockClear()
  ipc.showMessageBox.mockReset()
  ipc.adapters = []
  ipc.pending = []
  ipc.linkStart.mockClear()
  ipc.linkShutdown.mockClear()
  ipc.packaged = false
  ipc.getUpdateTarget = undefined
  ipc.exit.mockClear()
  ipc.flight = { armed: false, flying: false }
  ipc.emergency.mockClear()
})

afterEach(async () => {
  const { app, ipcMain } = await import('electron')
  app.removeAllListeners()
  ipcMain.removeAllListeners()
  vi.unstubAllGlobals()
})

it('05.05 keeps the window open while the operator waits for pending landings', async () => {
  await import('../src/main/index')
  const { ipcMain } = await import('electron')
  vi.useFakeTimers()
  try {
    const win = ipc.windows.at(-1)
    const sender = { sender: win.webContents }
    ipc.pending = [{ ip: '192.168.13.3', droneId: '80841a55' }]
    ipc.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    ipcMain.emit('project:close-ready', sender, true)
    expect(win.close().preventDefault).toHaveBeenCalledOnce()
    ipcMain.emit('project:close-response', sender, 1, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({
      buttons: ['Подождать ещё', 'Выйти'], detail: expect.stringContaining('192.168.13.3 / 80841a55'),
    }))
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(win.close().preventDefault).toHaveBeenCalledOnce()
    ipcMain.emit('project:close-response', sender, 2, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(win.close).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
}, 30_000)

it('05.13 starts polling after a drone network adapter appears', async () => {
  await import('../src/main/index')
  await ipc.handlers.get('link:allow')!({}, true)
  expect(ipc.linkStart).not.toHaveBeenCalled()
  ipc.adapters = [{ name: 'Drone Wi-Fi', ip: '192.168.13.100' }]
  await ipc.handlers.get('link:adapters')!()
  expect(ipc.linkStart).toHaveBeenCalledWith('192.168.13.100')
})

it.each(['armed', 'flying'] as const)('05.06 lands on Esc before the renderer learns the link is %s', async (status) => {
  await import('../src/main/index')
  const win = ipc.windows.at(-1)
  const event = { preventDefault: vi.fn() }
  const esc = { type: 'keyDown', key: 'Escape' }
  win.webContents.emit('before-input-event', event, esc)
  expect(ipc.emergency).not.toHaveBeenCalled()
  ipc.flight[status] = true
  win.webContents.emit('before-input-event', event, { ...esc, type: 'keyUp' })
  expect(ipc.emergency).not.toHaveBeenCalled()
  win.webContents.emit('before-input-event', event, esc)
  expect(ipc.emergency).toHaveBeenCalledOnce()
})

it('05.23 leaves migration available after a localStorage read error', async () => {
  await import('../src/main/index')
  const path = resolve('legacy.py')
  ipc.files.set(path, 'source')
  const legacy = [{ path, at: 7 }]
  vi.stubGlobal('localStorage', {
    getItem: vi.fn().mockImplementationOnce(() => { throw new Error('storage unavailable') }).mockReturnValue(JSON.stringify(legacy)),
    removeItem: vi.fn(),
  })
  await import('../src/preload/index')
  expect(await ipc.bridge!.recentProjects()).toEqual([])
  expect.soft(ipc.handlers.get('project:needs-recent-migration')!()).toBe(true)
  expect.soft(ipc.invoke.mock.calls.filter(([channel]) => channel === 'project:migrate-recents')).toHaveLength(0)
  vi.resetModules()
  await import('../src/preload/index')
  expect(await ipc.bridge!.recentProjects()).toEqual(legacy)
})

it('05.23 preserves the pending migration when a new recent project is saved', async () => {
  await import('../src/main/index')
  const legacy = resolve('legacy.py')
  const selected = resolve('new.py')
  ipc.files.set(legacy, 'old source')
  ipc.files.set(selected, 'new source')
  ipc.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
  vi.stubGlobal('localStorage', {
    getItem: vi.fn().mockImplementationOnce(() => { throw new Error('storage unavailable') })
      .mockReturnValue(JSON.stringify([{ path: legacy, at: 7 }])),
    removeItem: vi.fn(),
  })
  await import('../src/preload/index')
  expect(await ipc.bridge!.recentProjects()).toEqual([])
  expect(await ipc.handlers.get('project:open')!()).toMatchObject({ path: selected })
  vi.resetModules()
  await import('../src/main/index')
  await import('../src/preload/index')
  expect(await ipc.bridge!.recentProjects()).toMatchObject([{ path: selected }, { path: legacy }])
})

it('05.24 keeps an outstanding close request after the renderer crashes', async () => {
  vi.useFakeTimers()
  try {
    await import('../src/main/index')
    const { ipcMain } = await import('electron')
    const win = ipc.windows.at(-1)
    ipcMain.emit('project:close-ready', { sender: win.webContents }, true)
    expect(win.close().preventDefault).toHaveBeenCalledOnce()
    ipc.showMessageBox.mockResolvedValue({ response: 0 })
    win.webContents.emit('render-process-gone')
    await vi.advanceTimersByTimeAsync(3000)
    expect(ipc.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ message: 'Закрыть без сохранения?' }))
    expect(win.close).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('11 imports only existing absolute Python paths once, before any history is saved', async () => {
  await import('../src/main/index')
  const needed = ipc.handlers.get('project:needs-recent-migration')
  const migrate = ipc.handlers.get('project:migrate-recents')
  expect(needed?.()).toBe(true)
  const valid = Array.from({ length: 8 }, (_, n) => ({ path: resolve(`legacy-${n}.py`), at: 100 - n, name: 'old' }))
  for (const { path } of valid) ipc.files.set(path, 'source')
  const textFile = resolve('legacy.txt')
  ipc.files.set(textFile, 'source')
  const legacy = [
    { path: 'relative.py', at: 103 }, { path: resolve('missing.py'), at: 102 }, { path: textFile, at: 101 },
    { ...valid[0], at: null }, ...valid,
  ]
  const storage = { getItem: vi.fn(() => JSON.stringify(legacy)), removeItem: vi.fn() }
  vi.stubGlobal('localStorage', storage)
  await import('../src/preload/index')
  const expected = valid.slice(0, 6).map(({ path, at }) => ({ path, at }))
  expect(await ipc.bridge!.recentProjects()).toEqual(expected)
  expect(await ipc.bridge!.recentProjects()).toEqual(expected)
  expect(storage.getItem).toHaveBeenCalledExactlyOnceWith('litebee.recent')
  expect(storage.removeItem).toHaveBeenCalledExactlyOnceWith('litebee.recent')
  expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'project:migrate-recents')).toHaveLength(1)
  expect(needed?.()).toBe(false)
  expect(await migrate?.({}, [valid[7]])).toEqual(expected)
  vi.resetModules()
  await import('../src/main/index')
  await import('../src/preload/index')
  expect(await ipc.bridge!.recentProjects()).toEqual(expected)
  expect(storage.getItem).toHaveBeenCalledOnce()
  expect(ipc.handlers.get('project:needs-recent-migration')?.()).toBe(false)
})

it('20 reloads canonical dialog-approved recents from the final file with an empty cache', async () => {
  await import('../src/main/index')
  ipc.handlers.get('project:migrate-recents')!({}, [])
  const selected = resolve('selected.py')
  const canonical = resolve('canonical.py')
  ipc.canonical.set(selected, canonical)
  ipc.files.set(canonical, 'source from the dialog')
  ipc.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] })
  const open = ipc.handlers.get('project:open')!
  const read = ipc.handlers.get('project:read')!
  const recent = ipc.handlers.get('project:recents')
  expect.soft(await open()).toMatchObject({ text: 'source from the dialog' })
  expect.soft(await read({}, selected)).toMatchObject({ text: 'source from the dialog' })
  expect.soft(recent?.()).toMatchObject([{ path: canonical }])
  vi.resetModules()
  await import('../src/main/index')
  expect(ipc.handlers.get('project:recents')?.()).toMatchObject([{ path: canonical }])
  expect(JSON.parse(ipc.files.get(recentFile) ?? '[]')).toMatchObject([{ path: canonical }])
  expect([...ipc.files.keys()].filter((path) => path.endsWith('.tmp'))).toEqual([])
})

it('20 waits for the renderer before closing the main window', async () => {
  await import('../src/main/index')
  const { ipcMain } = await import('electron')
  const win = ipc.windows.at(-1)
  const sender = { sender: win.webContents }
  ipcMain.emit('project:close-ready', sender, true)
  const firstAttempt = win.close()
  expect.soft(firstAttempt.preventDefault).toHaveBeenCalledOnce()
  expect(win.webContents.send).toHaveBeenCalledWith('project:request-close', 1)
  ipcMain.emit('project:close-response', sender, 1, false)
  expect(win.close).toHaveBeenCalledTimes(1)
  win.close()
  ipcMain.emit('project:close-response', sender, 2, true)
  expect(win.close).toHaveBeenCalledTimes(3)
})

it('installs an update only after the project approves close and the link shuts down', async () => {
  ipc.packaged = true
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
  await import('../src/main/index')
  const { app, ipcMain } = await import('electron')
  const target = ipc.getUpdateTarget!()!
  const sender = { sender: target.win.webContents }
  const install = vi.fn(async () => {
    expect(ipc.linkShutdown).toHaveBeenCalledOnce()
    expect(ipc.getUpdateTarget!()).toBe(target)
    return true
  })
  ipcMain.emit('project:close-ready', sender, true)

  ipc.flight.armed = true
  expect(target.restart(install)).toBe(false)
  ipc.flight.armed = false
  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 1, false)
  expect(ipc.getUpdateTarget!()).toBe(target)
  expect(install).not.toHaveBeenCalled()

  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 2, true)
  expect(install).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(ipc.getUpdateTarget!()).toBeUndefined())
  expect(install).toHaveBeenCalledOnce()
  expect(ipc.exit).not.toHaveBeenCalled()
  const updaterQuit = { preventDefault: vi.fn() }
  app.emit('will-quit', updaterQuit)
  expect(updaterQuit.preventDefault).not.toHaveBeenCalled()
})

it('keeps the original project open if a pending link change starts drone work', async () => {
  ipc.packaged = true
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
  ipc.showMessageBox.mockResolvedValue({ response: 0 })
  let finishStarting!: () => void
  ipc.linkStarting.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { finishStarting = resolve })
    ipc.flight.armed = true
  })
  await import('../src/main/index')
  const { ipcMain } = await import('electron')
  const target = ipc.getUpdateTarget!()!
  const sender = { sender: target.win.webContents }
  const install = vi.fn(async () => true)
  ipcMain.emit('project:close-ready', sender, true)
  const wifi = { name: 'Drone Wi-Fi', ip: '192.168.13.100' }
  ipc.adapters = [wifi]
  const starting = ipc.handlers.get('link:start')!({}, wifi.ip)
  await vi.waitFor(() => expect(ipc.linkStart).toHaveBeenCalledWith(wifi.ip))

  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 1, true)
  finishStarting()
  await starting
  expect(ipc.getUpdateTarget!()).toBe(target)
  expect(install).not.toHaveBeenCalled()
  expect(ipc.linkShutdown).not.toHaveBeenCalled()

  ipc.flight.armed = false
  await vi.waitFor(() => expect(target.restart(install)).toBe(true))
  ipcMain.emit('project:close-response', sender, 2, false)
})

it('keeps the original project open and allows a retry when starting the installer fails', async () => {
  ipc.packaged = true
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
  ipc.showMessageBox.mockResolvedValue({ response: 0 })
  await import('../src/main/index')
  const { app, ipcMain } = await import('electron')
  const target = ipc.getUpdateTarget!()!
  const sender = { sender: target.win.webContents }
  const install = vi.fn(async () => false)
  ipcMain.emit('project:close-ready', sender, true)

  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 1, true)
  await vi.waitFor(() => expect(target.win.setEnabled).toHaveBeenLastCalledWith(true))
  expect(install).toHaveBeenCalledOnce()
  expect(ipc.getUpdateTarget!()).toBe(target)
  expect(ipc.exit).not.toHaveBeenCalled()

  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 2, false)
  expect(install).toHaveBeenCalledOnce()

  target.win.close()
  ipcMain.emit('project:close-response', sender, 3, true)
  app.emit('will-quit', { preventDefault: vi.fn() })
  await vi.waitFor(() => expect(ipc.exit).toHaveBeenCalledWith(0))
  expect(install).toHaveBeenCalledOnce()
})

it('blocks restart between drone uploads until the batch finishes or the renderer is lost', async () => {
  ipc.packaged = true
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
  await import('../src/main/index')
  const { ipcMain } = await import('electron')
  const target = ipc.getUpdateTarget!()!
  const sender = { sender: target.win.webContents }
  const install = vi.fn(async () => true)
  ipcMain.emit('project:close-ready', sender, true)
  const batch = ipc.handlers.get('link:upload-batch')!

  expect(await batch(sender, true)).toBe(true)
  expect(ipc.updateBlocked!()).toBe(true)
  expect(target.restart(install)).toBe(false)
  expect(await batch(sender, false)).toBe(true)
  expect(ipc.updateBlocked!()).toBe(false)

  expect(await batch(sender, true)).toBe(true)
  target.win.webContents.emit('render-process-gone')
  expect(ipc.updateBlocked!()).toBe(false)
  ipcMain.emit('project:close-ready', sender, true)
  expect(target.restart(install)).toBe(true)
  ipcMain.emit('project:close-response', sender, 1, false)
  expect(install).not.toHaveBeenCalled()
})

it('17 asks in the main process when a ready renderer stops answering close requests', async () => {
  vi.useFakeTimers()
  try {
    await import('../src/main/index')
    const { ipcMain } = await import('electron')
    const win = ipc.windows.at(-1)
    win.close.mockClear()
    ipc.showMessageBox.mockReset().mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 })
    ipcMain.emit('project:close-ready', { sender: win.webContents }, true)
    expect(win.close().preventDefault).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(2999)
    expect(ipc.showMessageBox).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(ipc.showMessageBox).toHaveBeenCalledWith(win, expect.objectContaining({ message: 'Закрыть без сохранения?', defaultId: 1 }))
    expect(win.close).toHaveBeenCalledTimes(1)
    expect(win.close().preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3000)
    expect(win.close).toHaveBeenCalledTimes(3)
    expect(win.close.mock.results.at(-1).value.preventDefault).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('22 preserves the previous file and removes the temporary file on a partial write', async () => {
  await import('../src/main/index')
  const save = ipc.handlers.get('project:save')!
  const path = resolve('project.py')
  ipc.files.set(path, 'previous')
  ipc.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path] })
  await ipc.handlers.get('project:open')!()
  ipc.failWrite = true
  try {
    await expect(save({}, { path, text: 'updated', suggested: path })).rejects.toThrow('disk full')
    expect(ipc.files.get(path)).toBe('previous')
    expect([...ipc.files.keys()].filter((path) => path.endsWith('.tmp'))).toEqual([])
  } finally {
    ipc.failWrite = false
  }
  await expect(save({}, { path, text: 'updated', suggested: path })).resolves.toEqual({ path })
  expect(ipc.files.get(path)).toBe('updated')
  expect([...ipc.files.keys()].filter((path) => path.endsWith('.tmp'))).toEqual([])
})


it('19 shuts down and resumes polling after the active adapter changes address', async () => {
  await import('../src/main/index')
  const wifi = { name: 'Drone Wi-Fi', ip: '192.168.13.100' }
  ipc.adapters = [wifi]
  await ipc.handlers.get('link:allow')!({}, true)
  await ipc.handlers.get('link:adapters')!()
  expect(ipc.linkStart).toHaveBeenCalledTimes(1)
  ipc.adapters = [{ ...wifi, ip: '192.168.13.101' }]
  await ipc.handlers.get('link:adapters')!()
  expect.soft(ipc.linkShutdown).toHaveBeenCalledOnce()
  expect.soft(ipc.linkStart).toHaveBeenLastCalledWith('192.168.13.101')
  expect(await ipc.handlers.get('link:state')!()).toMatchObject({ pcIp: '192.168.13.101', allowed: true })
})
