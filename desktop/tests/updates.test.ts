import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { availableRelease, LATEST_RELEASE_API, RELEASES_URL } from '../src/main/release'
import { registerUpdates } from '../src/main/updates'

const electron = vi.hoisted(() => ({
  fetch: vi.fn(),
  showMessageBox: vi.fn(),
  openExternal: vi.fn(),
  insert: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  spawnInstaller: vi.fn(),
  unref: vi.fn(),
}))

vi.mock('node:child_process', () => ({ spawn: electron.spawnInstaller }))

vi.mock('electron', () => {
  class MenuItem {
    submenu = { insert: electron.insert }
    click?: () => void
    constructor(options: { click?: () => void }) { this.click = options.click }
  }
  return {
    app: { getVersion: () => '0.3.9' },
    dialog: { showMessageBox: electron.showMessageBox },
    net: { fetch: electron.fetch },
    shell: { openExternal: electron.openExternal },
    Menu: class {
      items: MenuItem[] = []
      append(item: MenuItem) { this.items.push(item) }
      static getApplicationMenu = () => null
      static setApplicationMenu = vi.fn()
    },
    MenuItem,
  }
})

vi.mock('electron-updater', () => ({
  NsisUpdater: class {
    on = vi.fn()
    checkForUpdates = electron.checkForUpdates
    downloadUpdate = electron.downloadUpdate
  },
}))

const version = '0.3.10'
const setup = `Litebee-IDE-Setup-${version}.exe`
const portable = `Litebee-IDE-${version}.exe`
const releaseUrl = `${RELEASES_URL}/tag/v${version}`
const setupBytes = 'The published Litebee installer'
const setupDigest = 'sha256:' + createHash('sha256').update(setupBytes).digest('hex')
const uploaded = (name: string) => ({ name, state: 'uploaded', digest: setupDigest })
const release = {
  draft: false,
  prerelease: false,
  tag_name: `v${version}`,
  html_url: 'https://example.com/untrusted-release-url',
  assets: [uploaded(setup), uploaded(portable), uploaded('latest.yml')],
}
const manifest = { isUpdateAvailable: true, updateInfo: { tag: `v${version}`, version, files: [{ url: setup }] } }

describe('GitHub release metadata', () => {
  it('compares versions numerically and derives the destination from the official repository', () => {
    expect(availableRelease(release, '0.3.9', false)).toMatchObject({ version, installer: setup, url: releaseUrl })
    expect(availableRelease(release, '0.3.9', true)).toMatchObject({ version, installer: portable, url: releaseUrl })
    expect(availableRelease(release, version, false)).toBeNull()
    expect(availableRelease(release, '0.10.0', false)).toBeNull()
  })

  it.each([{ draft: true }, { prerelease: true }, { tag_name: 'v0.4.0-beta.1' }, { tag_name: '0.4.0' }])(
    'ignores a release outside the stable channel (%j)',
    (overrides) => expect(availableRelease({ ...release, ...overrides }, '0.3.9', false)).toBeNull(),
  )

  it('requires the uploaded artifacts for the running distribution', () => {
    const portableOnly = { ...release, assets: [uploaded(portable)] }
    expect(availableRelease(portableOnly, '0.3.9', true)?.installer).toBe(portable)
    expect(() => availableRelease(portableOnly, '0.3.9', false)).toThrow('Missing Windows update assets')
    const pendingSetup = { ...release, assets: [{ name: setup, state: 'open' }, uploaded('latest.yml')] }
    expect(() => availableRelease(pendingSetup, '0.3.9', false)).toThrow('Missing Windows update assets')
  })

  it('requires an independent installer digest for in-app updates', () => {
    const unsigned = { ...release, assets: [{ ...uploaded(setup), digest: null }, uploaded('latest.yml')] }
    expect(() => availableRelease(unsigned, '0.3.9', false)).toThrow('installer digest')
  })
})

describe('desktop updater', () => {
  const win = { isDestroyed: () => false } as BrowserWindow
  const flightActive = vi.fn<() => boolean>()
  const restart = vi.fn<(install: () => Promise<boolean>) => boolean>()
  let downloadDir: string
  let downloadedSetup: string

  function register() {
    registerUpdates(() => ({ win, restart }), flightActive)
    const item = electron.insert.mock.lastCall?.[1] as { click: () => Promise<void> }
    return async () => {
      await item.click()
    }
  }

  beforeEach(async () => {
    downloadDir = await mkdtemp(join(tmpdir(), 'litebee-update-test-'))
    downloadedSetup = join(downloadDir, setup)
    await writeFile(downloadedSetup, setupBytes)
    vi.resetAllMocks()
    vi.useFakeTimers()
    vi.stubEnv('PORTABLE_EXECUTABLE_FILE', undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    flightActive.mockReturnValue(false)
    restart.mockReturnValue(true)
    electron.fetch.mockImplementation(async () => Response.json(release))
    electron.showMessageBox.mockResolvedValue({ response: 0 })
    electron.checkForUpdates.mockResolvedValue(manifest)
    electron.downloadUpdate.mockResolvedValue([downloadedSetup])
    electron.spawnInstaller.mockImplementation(() => {
      const installer = Object.assign(new EventEmitter(), { unref: electron.unref })
      queueMicrotask(() => installer.emit('spawn'))
      return installer
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.useRealTimers()
    await rm(downloadDir, { recursive: true, force: true })
  })

  it('opens the portable release in the browser only after confirmation', async () => {
    vi.stubEnv('PORTABLE_EXECUTABLE_FILE', 'C:\\Litebee-IDE.exe')
    const check = register()
    electron.showMessageBox.mockResolvedValueOnce({ response: 1 })
    await check()
    expect(electron.openExternal).not.toHaveBeenCalled()
    await check()
    expect(electron.fetch).toHaveBeenCalledWith(LATEST_RELEASE_API, expect.anything())
    expect(electron.openExternal).toHaveBeenCalledWith(releaseUrl)
    expect(electron.checkForUpdates).not.toHaveBeenCalled()
  })

  it('restarts via the application close flow after downloading and asking', async () => {
    const check = register()
    electron.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    await check()
    expect(electron.downloadUpdate).toHaveBeenCalledOnce()
    expect(restart).not.toHaveBeenCalled()
    await check()
    expect(electron.downloadUpdate).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledOnce()
    expect(electron.spawnInstaller).not.toHaveBeenCalled()
    await expect(restart.mock.lastCall![0]()).resolves.toBe(true)
    expect(electron.spawnInstaller).toHaveBeenCalledWith(
      downloadedSetup, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' },
    )
    expect(electron.unref).toHaveBeenCalledOnce()
  })

  it.each([
    { version: '0.4.0', files: [{ url: setup }] },
    { version, files: [{ url: `https://example.com/${setup}` }] },
    { version, files: [{ url: setup }, { url: portable }] },
  ])('refuses to download a manifest that disagrees with the release (%j)', async (updateInfo) => {
    electron.checkForUpdates.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { tag: `v${version}`, ...updateInfo } })
    await register()()
    expect(electron.downloadUpdate).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
    expect(electron.showMessageBox).toHaveBeenLastCalledWith(win, expect.objectContaining({
      message: expect.stringContaining('Не удалось получить обновление'),
    }))
  })

  it('rejects a manifest that points to another release tag', async () => {
    electron.checkForUpdates.mockResolvedValue({
      ...manifest, updateInfo: { ...manifest.updateInfo, tag: 'v0.2.0' },
    })
    await register()()
    expect(electron.downloadUpdate).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })

  it('refuses to install a download that does not match the published installer digest', async () => {
    await writeFile(downloadedSetup, 'Different installer with a matching manifest')
    await register()()
    expect(electron.downloadUpdate).toHaveBeenCalledOnce()
    expect(restart).not.toHaveBeenCalled()
    expect(electron.showMessageBox).toHaveBeenLastCalledWith(win, expect.objectContaining({
      message: expect.stringContaining('Не удалось получить обновление'),
    }))
  })

  it('refuses to start an installer that changed after download verification', async () => {
    await register()()
    await writeFile(downloadedSetup, 'Replaced installer')
    await expect(restart.mock.lastCall![0]()).rejects.toThrow('GitHub release digest')
    expect(electron.spawnInstaller).not.toHaveBeenCalled()
  })

  it('reports an installer spawn error to the application close flow', async () => {
    await register()()
    electron.spawnInstaller.mockImplementationOnce(() => {
      const installer = new EventEmitter()
      queueMicrotask(() => installer.emit('error', new Error('Access denied')))
      return installer
    })
    await expect(restart.mock.lastCall![0]()).rejects.toThrow('Access denied')
    expect(electron.unref).not.toHaveBeenCalled()
  })

  it('rechecks flight activity after the restart prompt returns', async () => {
    electron.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockImplementationOnce(async () => {
      flightActive.mockReturnValue(true)
      return { response: 0 }
    })
    await register()()
    expect(restart).not.toHaveBeenCalled()
    expect(electron.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('skips the startup request while a drone operation is active', async () => {
    flightActive.mockReturnValue(true)
    register()
    await vi.advanceTimersByTimeAsync(5000)
    expect(electron.fetch).not.toHaveBeenCalled()
    expect(electron.showMessageBox).not.toHaveBeenCalled()
  })

  it('keeps startup quiet when GitHub is unavailable and allows a manual retry', async () => {
    electron.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    const check = register()
    await vi.advanceTimersByTimeAsync(5000)
    expect(electron.showMessageBox).not.toHaveBeenCalled()
    await check()
    expect(electron.fetch).toHaveBeenCalledTimes(2)
    expect(electron.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('suppresses an update prompt when a drone operation starts during the request', async () => {
    electron.fetch.mockImplementationOnce(async () => {
      flightActive.mockReturnValue(true)
      return Response.json(release)
    })
    await register()()
    expect(electron.fetch).toHaveBeenCalledOnce()
    expect(electron.showMessageBox).not.toHaveBeenCalled()
    expect(electron.downloadUpdate).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()
  })
})
