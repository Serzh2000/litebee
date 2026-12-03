import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import { app, dialog, Menu, MenuItem, net, shell, type BrowserWindow } from 'electron'
import { NsisUpdater } from 'electron-updater'
import { subscribeLang, tr } from '../core/i18n'
import { availableRelease, LATEST_RELEASE_API } from './release'

export type UpdateTarget = {
  win: BrowserWindow
  restart: (install: () => Promise<boolean>) => boolean
}

async function verifyInstaller(path: string, sha256: string): Promise<void> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== sha256) throw new Error('Installer does not match the GitHub release digest')
}

export function registerUpdates(getTarget: () => UpdateTarget | undefined, flightActive: () => boolean): void {
  const portable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE)
  const updater = portable ? null : new NsisUpdater()
  if (updater) {
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.allowPrerelease = false
    updater.disableWebInstaller = true
    updater.on('error', (error) => console.warn('Litebee update:', error))
  }

  let busy = false
  let downloaded: { path: string; sha256: string } | undefined
  const inform = (win: BrowserWindow, message: string) => dialog.showMessageBox(win, { message, noLink: true })

  async function check(manual: boolean): Promise<void> {
    const target = getTarget()
    if (!target || busy) return
    const { win } = target
    if (flightActive()) {
      if (manual) await inform(win, tr('Проверьте обновления после завершения работы с дронами.'))
      return
    }
    busy = true
    let interactive = manual
    try {
      const response = await net.fetch(LATEST_RELEASE_API, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(12_000),
      })
      if (!response.ok && response.status !== 404) throw new Error(`GitHub Releases returned HTTP ${response.status}`)
      const release = response.status === 404 ? null : availableRelease(await response.json(), app.getVersion(), portable)
      if (win.isDestroyed() || flightActive()) return
      if (!release) {
        if (manual) await inform(win, tr('У вас последняя версия Litebee IDE.'))
        return
      }

      if (!updater || downloaded?.sha256 !== release.sha256 ||
          !downloaded || basename(downloaded.path) !== release.installer) {
        const answer = await dialog.showMessageBox(win, {
          message: tr('Доступна версия Litebee IDE {version}', { version: release.version }),
          buttons: [updater ? tr('Скачать обновление') : tr('Открыть выпуск на GitHub'), tr('Позже')],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        })
        if (answer.response !== 0 || win.isDestroyed() || flightActive()) return
        interactive = true
        if (!updater) {
          await shell.openExternal(release.url)
          return
        }

        const result = await updater.checkForUpdates()
        const info = result?.updateInfo
        const files = info?.files
        if (!result?.isUpdateAvailable || !info || info.version !== release.version ||
            !('tag' in info) || info.tag !== release.tag || ('packages' in info && info.packages != null) ||
            files?.length !== 1 || files[0].url !== release.installer) {
          throw new Error(`Invalid update manifest for ${release.version}`)
        }
        if (win.isDestroyed() || flightActive()) return
        const [path] = await updater.downloadUpdate()
        if (!path || basename(path) !== release.installer || !release.sha256) {
          throw new Error(`Missing verified installer for ${release.version}`)
        }
        await verifyInstaller(path, release.sha256)
        downloaded = { path, sha256: release.sha256 }
      }

      if (!downloaded || win.isDestroyed() || flightActive()) return
      const { path, sha256 } = downloaded
      const answer = await dialog.showMessageBox(win, {
        message: tr('Обновление Litebee IDE {version} скачано', { version: release.version }),
        buttons: [tr('Перезапустить и установить'), tr('Позже')],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      if (answer.response !== 0 || win.isDestroyed() || flightActive()) return
      if (!target.restart(async () => {
        try {
          await verifyInstaller(path, sha256)
        } catch (error) {
          downloaded = undefined
          throw error
        }
        // The per-user offline NSIS installer waits for Litebee to exit. Wait for the process to start first.
        const installer = spawn(path, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' })
        await once(installer, 'spawn')
        installer.unref()
        return true
      })) {
        await inform(win, tr('Сейчас перезапуск недоступен. Повторите проверку позже.'))
      }
    } catch (error) {
      console.warn('Litebee update:', error)
      if (interactive && !win.isDestroyed() && !flightActive()) {
        await inform(win, tr('Не удалось получить обновление. Проверьте подключение к интернету и попробуйте ещё раз.'))
      }
    } finally {
      busy = false
    }
  }

  const menu = Menu.getApplicationMenu() ?? new Menu()
  const help = menu.items.find((item) => item.role === 'help') ?? new MenuItem({ role: 'help', submenu: [] })
  if (!menu.items.includes(help)) menu.append(help)
  const checkItem = new MenuItem({ label: tr('Проверить обновления…'), click: () => check(true) })
  help.submenu?.insert(0, checkItem)
  const setMenu = () => {
    help.label = tr('Справка')
    checkItem.label = tr('Проверить обновления…')
    Menu.setApplicationMenu(menu)
  }
  setMenu()
  subscribeLang(setMenu)

  setTimeout(() => void check(false), 5000).unref()
}
