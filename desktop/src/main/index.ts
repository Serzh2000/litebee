import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, protocol, shell } from 'electron'
import type { Step } from '../core/show'
import { setLang, tr } from '../core/i18n'
import { adapters, Link } from './link'
import { loadAllowed, saveAllowed } from './allow'
import { askToLaunch } from './confirmWindow'
import type { LaunchInfo } from './confirm'
import { registerUpdates, type UpdateTarget } from './updates'

// The window background is the desk colour, so a slow first paint does not flash white or black.
const DESK = '#EEF3F6'
const DESK_DARK = '#0F1519'

// Screenshot mode, for checking the interface at exact sizes without a screen grab:
//   LITEBEE_SHOT=out.png LITEBEE_SIZE=1440x900 LITEBEE_QUERY="select=4&t=30" electron .
const SHOT = process.env.LITEBEE_SHOT
const [SHOT_W, SHOT_H] = (process.env.LITEBEE_SIZE ?? '1440x900').split('x').map(Number)
const QUERY = process.env.LITEBEE_QUERY ?? ''
const CLOSE_TIMEOUT_MS = 3000
const projectDialogs = new WeakMap<BrowserWindow, number>()
const uploadBatches = new Set<Electron.WebContents>()
let updateTarget: UpdateTarget | undefined
let restartingForUpdate = false
let shutdownForUpdateComplete = false

async function projectDialog<T>(win: BrowserWindow | null | undefined, show: () => Promise<T>): Promise<T> {
  if (win) projectDialogs.set(win, (projectDialogs.get(win) ?? 0) + 1)
  try {
    return await show()
  } finally {
    if (win) projectDialogs.set(win, projectDialogs.get(win)! - 1)
  }
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: SHOT ? SHOT_W : 1440,
    height: SHOT ? SHOT_H : 900,
    useContentSize: true,
    minWidth: SHOT ? SHOT_W : 1100,
    minHeight: SHOT ? SHOT_H : 700,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? DESK_DARK : DESK,
    title: 'Litebee IDE',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'Escape') return
    // The renderer may still have the previous link state. Keep its Esc behavior for open panels.
    const { armed, flying } = link.state()
    if (armed || flying) link.emergencyLand()
  })

  let rendererReady = false
  let closeSequence = 0
  let awaitingClose: number | null = null
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let askingInMain = false
  let askingAboutLanding = false
  let closeApproved = false
  let installAfterClose: (() => Promise<boolean>) | undefined
  const resetClose = () => {
    clearTimeout(closeTimer)
    awaitingClose = null
    askingInMain = false
  }
  const closeNow = () => {
    closeApproved = true
    win.close()
  }
  const restartUnavailable = () => {
    if (!win.isDestroyed()) {
      void dialog.showMessageBox(win, {
        message: tr('Сейчас перезапуск недоступен. Повторите проверку позже.'),
      }).catch(() => undefined)
    }
  }
  const finishUpdate = async (install: () => Promise<boolean>) => {
    restartingForUpdate = true
    let stoppedIp: string | null = null
    try {
      win.setEnabled(false)
      await changingLink
      if (!rendererReady || win.isDestroyed() || hasDroneWork()) return
      if (link.allowed) stoppedIp = link.state().pcIp
      await link.shutdown()
      if (!await install()) return
      shutdownForUpdateComplete = true
    } catch (error) {
      console.warn('Litebee update restart:', error)
    } finally {
      if (!shutdownForUpdateComplete) {
        restartingForUpdate = false
        const ip = stoppedIp
        if (ip) void changeLink(() => link.start(ip)).catch((error) => console.warn('Litebee link:', error))
        restartUnavailable()
      }
      if (!win.isDestroyed()) win.setEnabled(true)
    }
    if (shutdownForUpdateComplete) closeNow()
  }
  const approveClose = () => {
    if (installAfterClose) {
      const install = installAfterClose
      installAfterClose = undefined
      if (hasDroneWork()) restartUnavailable()
      else void finishUpdate(install)
      return
    }
    if (askingAboutLanding) return
    if (!link.hasLandingWork()) {
      closeNow()
      return
    }
    askingAboutLanding = true
    void confirmPendingLandings(win).then((approved) => {
      askingAboutLanding = false
      if (approved && !win.isDestroyed()) closeNow()
    })
  }
  const waitForClose = (id: number) => {
    closeTimer = setTimeout(async () => {
      if (awaitingClose !== id) return
      if (projectDialogs.get(win)) {
        waitForClose(id)
        return
      }
      if (installAfterClose) {
        installAfterClose = undefined
        resetClose()
        restartUnavailable()
        return
      }
      askingInMain = true
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        message: tr('Закрыть без сохранения?'),
        buttons: [tr('Закрыть'), tr('Отмена')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      }).catch(() => null)
      if (awaitingClose !== id) return
      resetClose()
      if (answer?.response === 0) approveClose()
    }, CLOSE_TIMEOUT_MS)
  }
  const ready = (event: Electron.IpcMainEvent, listening: boolean) => {
    if (event.sender !== win.webContents) return
    rendererReady = listening === true
  }
  const response = (event: Electron.IpcMainEvent, id: number, approved: boolean) => {
    if (event.sender !== win.webContents || !rendererReady || awaitingClose !== id || askingInMain) return
    resetClose()
    if (approved === true) approveClose()
    else installAfterClose = undefined
  }
  ipcMain.on('project:close-ready', ready)
  ipcMain.on('project:close-response', response)
  const resetRenderer = () => {
    rendererReady = false
    uploadBatches.delete(win.webContents)
  }
  win.webContents.on('did-start-loading', resetRenderer)
  win.webContents.on('render-process-gone', resetRenderer)
  win.on('close', (event) => {
    if (closeApproved) return
    if (restartingForUpdate) {
      event.preventDefault()
      return
    }
    if (!rendererReady && awaitingClose === null && !askingAboutLanding && !link.hasLandingWork()) return
    event.preventDefault()
    if (awaitingClose !== null || askingAboutLanding) return
    if (!rendererReady) {
      approveClose()
      return
    }
    const id = ++closeSequence
    awaitingClose = id
    waitForClose(id)
    win.webContents.send('project:request-close', id)
  })
  const contents = win.webContents
  win.once('closed', () => {
    if (updateTarget?.win === win) updateTarget = undefined
    uploadBatches.delete(contents)
    resetClose()
    ipcMain.removeListener('project:close-ready', ready)
    ipcMain.removeListener('project:close-response', response)
  })

  updateTarget = {
    win,
    restart: (install) => {
      if (quitting || restartingForUpdate || !rendererReady || awaitingClose !== null || askingAboutLanding ||
          projectDialogs.get(win) || hasDroneWork()) return false
      installAfterClose = install
      win.close()
      return true
    },
  }

  // Links in the page open in the system browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const image = await win.webContents.capturePage()
        writeFileSync(SHOT, image.toPNG())
        app.quit()
      }, Number(process.env.LITEBEE_WAIT ?? 1500))
    })
  }

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${QUERY ? `?${QUERY}` : ''}`)
  } else {
    void win.loadURL(`app://litebee/index.html${QUERY ? `?${QUERY}` : ''}`)
  }
}

const filters = () => [{ name: tr('Шоу на Python'), extensions: ['py'] }]
type RecentProject = { path: string; at: number }
const openedProjects = new Set<string>()
const editableProjects = new Set<string>()
let recentProjects: RecentProject[] | undefined
let recentMigrationPending = false
const RECENT_LIMIT = 6
const recentFile = () => join(app.getPath('userData'), 'recent-projects.json')
const isProjectPath = (path: unknown): path is string =>
  typeof path === 'string' && isAbsolute(path) && extname(path).toLowerCase() === '.py'

function getRecentProjects(): RecentProject[] {
  if (!recentProjects) {
    try {
      const saved: unknown = JSON.parse(readFileSync(recentFile(), 'utf8'))
      const pending = saved && typeof saved === 'object' && 'legacyPending' in saved && saved.legacyPending === true
      recentMigrationPending = Boolean(pending)
      const entries = pending && 'projects' in saved ? saved.projects : saved
      recentProjects = Array.isArray(entries)
        ? entries.filter((r) => r && isProjectPath(r.path) && Number.isFinite(r.at)).slice(0, RECENT_LIMIT)
        : []
    } catch {
      recentProjects = []
    }
  }
  return recentProjects
}

function saveRecentProjects(next: RecentProject[], legacyPending = recentMigrationPending): boolean {
  recentProjects = next
  const file = recentFile()
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const contents = legacyPending ? { legacyPending: true, projects: next } : next
    writeFileSync(temporary, JSON.stringify(contents), { encoding: 'utf8', flag: 'wx' })
    renameSync(temporary, file)
    recentMigrationPending = legacyPending
    return true
  } catch {
    try { unlinkSync(temporary) } catch { /* the history is still kept in memory */ }
    return false
  }
}

function needsRecentMigration(): boolean {
  getRecentProjects()
  return recentMigrationPending || !existsSync(recentFile())
}

ipcMain.handle('project:needs-recent-migration', needsRecentMigration)
ipcMain.handle('project:migrate-recents', (_event, entries: unknown) => {
  if (!needsRecentMigration()) return getRecentProjects()
  const next = [...getRecentProjects()]
  const seen = new Set(next.map((entry) => entry.path))
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (next.length === RECENT_LIMIT) break
      if (!entry || !isProjectPath(entry.path) || !Number.isFinite(entry.at)) continue
      try {
        const path = realpathSync(entry.path)
        if (!isProjectPath(path) || seen.has(path) || !statSync(path).isFile()) continue
        seen.add(path)
        next.push({ path, at: entry.at })
      } catch {
        // A legacy entry can refer to a file that has been moved or deleted.
      }
    }
  }
  if (!saveRecentProjects(next, false)) throw new Error(tr('Не удалось сохранить список недавних проектов'))
  return next
})

function rememberProject(path: string): void {
  const rest = getRecentProjects().filter((r) => r.path !== path)
  saveRecentProjects([{ path, at: Date.now() }, ...rest].slice(0, RECENT_LIMIT), needsRecentMigration())
}

function canReadProject(path: string): boolean {
  return openedProjects.has(path) || getRecentProjects().some((r) => r.path === path)
}

/** A new file still has a canonical parent, so it can use the same path check as an existing file. */
async function projectSavePath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return join(await realpath(dirname(path)), basename(path))
  }
}

// the language of the page, so that the dialogs of the system speak it too
ipcMain.handle('app:lang', (_e, lang: string) => setLang(lang === 'en' ? 'en' : 'ru'))

// Files are read and written here, in the main process; the page only gets the text and the path back.
ipcMain.handle('project:open', async () => {
  const parent = BrowserWindow.getFocusedWindow() ?? undefined
  const options: Electron.OpenDialogOptions = { title: tr('Открыть проект'), filters: filters(), properties: ['openFile'] }
  const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || !picked.filePaths[0]) return null
  const path = await realpath(picked.filePaths[0])
  if (!isProjectPath(path)) return null
  const text = await readFile(path, 'utf8')
  openedProjects.add(path)
  rememberProject(path)
  return { path, text }
})

ipcMain.handle('project:recents', getRecentProjects)

ipcMain.handle('project:read', async (_e, path: string) => {
  if (!isProjectPath(path)) return null
  try {
    const canonical = await realpath(path)
    if (isProjectPath(canonical) && canReadProject(canonical)) {
      const text = await readFile(canonical, 'utf8')
      editableProjects.add(canonical)
      rememberProject(canonical)
      return { path: canonical, text }
    }
  } catch {
    // A stored project may have moved or been deleted.
  }
  const recent = getRecentProjects()
  if (recent.some((r) => r.path === path)) saveRecentProjects(recent.filter((r) => r.path !== path))
  return null
})

ipcMain.handle('project:confirm-unsaved', async (event) => {
  const parent = BrowserWindow.fromWebContents(event.sender)
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    message: tr('Сохранить изменения в проекте?'),
    buttons: [tr('Сохранить'), tr('Не сохранять'), tr('Отмена')],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  }
  const { response } = await projectDialog(parent, () => parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options))
  return response === 0 ? 'save' : response === 1 ? 'discard' : 'cancel'
})

ipcMain.handle('project:save', async (_e, args: { text: string; path: string | null; suggested: string }) => {
  let path = args.path
  const pickedInDialog = !path
  if (!path) {
    const parent = BrowserWindow.getFocusedWindow() ?? undefined
    const options: Electron.SaveDialogOptions = { title: tr('Сохранить проект'), defaultPath: args.suggested, filters: filters() }
    const picked = await projectDialog(parent, () => parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))
    if (picked.canceled || !picked.filePath) return null
    path = picked.filePath
  }
  if (!isProjectPath(path)) return null
  path = await projectSavePath(path)
  if (!isProjectPath(path) || (!pickedInDialog && !canReadProject(path) && !editableProjects.has(path))) return null
  const temporary = join(dirname(path), `.litebee-${randomUUID()}.tmp`)
  let written = false
  try {
    await writeFile(temporary, args.text, { encoding: 'utf8', flag: 'wx' })
    written = true
    await rename(temporary, path)
  } catch (e) {
    if (written || (e as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(temporary).catch(() => undefined)
    throw e
  }
  editableProjects.add(path)
  rememberProject(path)
  return { path }
})

// The link to the drones lives here; the page polls its state and asks it to start, stop or land.
const link = new Link()
const hasDroneWork = () => uploadBatches.size > 0 || link.hasActiveOperation()
ipcMain.handle('link:state', () => link.state())
// Polling the drones is off until the person allows it, and the choice is kept: with several computers on one router, each
// one that polls announces itself to the drones, so only the computer that flies should do it.
const allowFile = () => join(app.getPath('userData'), 'link-settings.json')
const allow = (on: boolean) => {
  link.allowed = on
  saveAllowed(allowFile(), on)
}
let changingLink = Promise.resolve()
let quitting = false
const changeLink = (change: () => Promise<void>) => {
  if (restartingForUpdate) return Promise.resolve(link.state())
  const next = changingLink.then(() => quitting ? undefined : change())
  changingLink = next.catch(() => undefined)
  return next.then(() => link.state())
}
async function startOnDroneNetwork(): Promise<void> {
  if (SHOT || !link.allowed) return
  const list = adapters()
  const { pcIp } = link.state()
  if (pcIp && list.some((a) => a.ip === pcIp)) return
  const droneAdapter = list.find((a) => a.ip.startsWith('192.168.13.'))
  if (droneAdapter) await link.start(droneAdapter.ip)
  else if (pcIp) await link.shutdown()
}
ipcMain.handle('link:adapters', async () => {
  if (link.allowed) await changeLink(startOnDroneNetwork)
  return adapters()
})
ipcMain.handle('link:allow', (_e, on: boolean) => changeLink(async () => {
  allow(on)
  if (!on) await link.shutdown()
  else await startOnDroneNetwork()
}))
ipcMain.handle('link:start', (_e, pcIp: string) => changeLink(async () => {
  if (!adapters().some((a) => a.ip === pcIp)) return
  allow(true)
  await link.start(pcIp)
}))
ipcMain.handle('link:stop', () => changeLink(async () => {
  allow(false)
  await link.shutdown()
}))
ipcMain.handle('link:upload-batch', ({ sender }, active: boolean) => {
  if (sender !== updateTarget?.win.webContents || (active && restartingForUpdate)) return false
  if (active) uploadBatches.add(sender)
  else uploadBatches.delete(sender)
  return true
})
const updateInProgress = () => ({ ok: false, message: tr('Идёт установка обновления Litebee IDE.') })
ipcMain.handle('link:upload', (_e, args: { ip: string; steps: Step[]; maxHeightCm: number }) =>
  restartingForUpdate ? updateInProgress() : link.upload(args.ip, args.steps, args.maxHeightCm),
)
ipcMain.handle('link:arm', (_e, on: boolean, ips: string[]) => (!on || !restartingForUpdate) && link.arm(on, ips))
ipcMain.handle('link:go', async (_e, args: { ips: string[]; maxHeightCm: number }) => {
  if (restartingForUpdate) return updateInProgress()
  const parent = BrowserWindow.getFocusedWindow() ?? undefined
  // The last word is a window of its own, outside the page: nothing in the page can answer it.
  const confirm = (info: LaunchInfo) => askToLaunch(parent, info, () => link.emergencyLand())
  return link.launch(args.ips, args.maxHeightCm, confirm)
})
ipcMain.handle('link:forget', () => {
  link.forgetLost()
  return link.state()
})
ipcMain.handle('link:emergency', () => link.emergencyLand())

let exitWithPendingLandings = false
async function confirmPendingLandings(parent?: BrowserWindow): Promise<boolean> {
  await link.settleLandings()
  const pending = link.pendingLandings()
  if (pending.length === 0 || exitWithPendingLandings) return true
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    message: tr('Команда посадки ещё не отправлена этим дронам'),
    detail: pending.map(({ ip, droneId }) => `${ip} / ${droneId}`).join('\n'),
    buttons: [tr('Подождать ещё'), tr('Выйти')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
  const answer = await (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)).catch(() => null)
  exitWithPendingLandings = answer?.response === 1
  return exitWithPendingLandings
}

app.on('will-quit', (event) => {
  if (shutdownForUpdateComplete) return
  event.preventDefault()
  if (quitting || restartingForUpdate) return
  quitting = true
  void changingLink.then(async () => {
    if (link.hasLandingWork() && !(await confirmPendingLandings())) {
      quitting = false
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      return
    }
    await link.shutdown()
    app.exit(0)
  })
})

// The built page is served from app://litebee/, not file://: the Python runtime (WebAssembly in a worker) needs fetch.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

app.whenReady().then(() => {
  const root = join(__dirname, '../renderer')
  protocol.handle('app', (request) => {
    try {
      const url = new URL(request.url)
      const file = join(root, decodeURIComponent(url.pathname))
      const offset = relative(root, file)
      if (url.hostname === 'litebee' && !isAbsolute(offset) && !offset.startsWith('..')) {
        return net.fetch(pathToFileURL(file).toString())
      }
    } catch {
      // Invalid URL or encoding.
    }
    return new Response('Not found', { status: 404 })
  })
  createWindow()
  if (!SHOT && app.isPackaged && process.platform === 'win32') {
    registerUpdates(() => updateTarget, () => restartingForUpdate || hasDroneWork())
  }
  // Only when the person has allowed polling: then, on the drone network (192.168.13.x), the link starts by itself, as
  // LiteBee Go does; elsewhere the person picks the adapter. Otherwise nothing is sent to the network.
  link.allowed = loadAllowed(allowFile())
  if (link.allowed && !SHOT) void changeLink(startOnDroneNetwork)
  app.on('activate', () => {
    if (!quitting && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
