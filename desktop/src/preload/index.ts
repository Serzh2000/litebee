import { contextBridge, ipcRenderer } from 'electron'

async function migrateRecentProjects(): Promise<void> {
  if (!(await ipcRenderer.invoke('project:needs-recent-migration'))) return
  const key = 'litebee.recent'
  // A failed read is retried the next time the page loads.
  const saved = localStorage.getItem(key)
  let legacy: unknown = []
  if (saved !== null) {
    try {
      legacy = JSON.parse(saved)
    } catch {
      // A corrupt list has no entries to migrate.
    }
  }
  await ipcRenderer.invoke('project:migrate-recents', legacy)
  localStorage.removeItem(key)
}

const recentMigration = migrateRecentProjects().catch(() => undefined)
const afterRecentMigration = (channel: string, ...args: unknown[]) =>
  recentMigration.then(() => ipcRenderer.invoke(channel, ...args))

// The renderer reaches the machine only through this object.
contextBridge.exposeInMainWorld('litebee', {
  platform: process.platform,
  openProject: () => afterRecentMigration('project:open'),
  setLang: (lang: string) => ipcRenderer.invoke('app:lang', lang),
  readProject: (path: string) => afterRecentMigration('project:read', path),
  recentProjects: () => afterRecentMigration('project:recents'),
  saveProject: (args: { text: string; path: string | null; suggested: string }) => afterRecentMigration('project:save', args),
  confirmUnsaved: () => ipcRenderer.invoke('project:confirm-unsaved'),
  onCloseRequest: (decide: () => Promise<boolean>) => {
    const listener = async (_event: Electron.IpcRendererEvent, id: number) => {
      const approved = await decide().catch(() => false)
      ipcRenderer.send('project:close-response', id, approved)
    }
    ipcRenderer.on('project:request-close', listener)
    ipcRenderer.send('project:close-ready', true)
    return () => {
      ipcRenderer.off('project:request-close', listener)
      ipcRenderer.send('project:close-ready', false)
    }
  },
  link: {
    adapters: () => ipcRenderer.invoke('link:adapters'),
    state: () => ipcRenderer.invoke('link:state'),
    allow: (on: boolean) => ipcRenderer.invoke('link:allow', on),
    start: (pcIp: string) => ipcRenderer.invoke('link:start', pcIp),
    stop: () => ipcRenderer.invoke('link:stop'),
    uploadBatch: (active: boolean) => ipcRenderer.invoke('link:upload-batch', active),
    upload: (args: unknown) => ipcRenderer.invoke('link:upload', args),
    arm: (on: boolean, ips: string[]) => ipcRenderer.invoke('link:arm', on, ips),
    go: (args: { ips: string[]; maxHeightCm: number }) => ipcRenderer.invoke('link:go', args),
    forget: () => ipcRenderer.invoke('link:forget'),
    emergency: () => ipcRenderer.invoke('link:emergency'),
  },
})
