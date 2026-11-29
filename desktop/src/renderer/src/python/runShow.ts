import type { ShowData } from '@core/show'

export const SHOW_TIMEOUT_MS = 5000

export type RunResult = { ok: ShowData } | { error: string; line: number | null }

export type WorkerRequest =
  | { type: 'init'; indexURL: string }
  | { type: 'run'; id: number; source: string; filename: string }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'init-error'; error: string }
  | { type: 'result'; id: number; result: RunResult }

/**
 * Runs Python show source and returns the show as data. The Python lives in a worker that is killed when the code runs
 * longer than the time limit (a loop that never ends) and started again for the next run. The first start of the
 * worker loads the interpreter; the limit counts only the user's code.
 */
export class Runner {
  private active: { worker: Worker; ready: Promise<string | null> } | null = null
  private pending: Promise<RunResult | void> = Promise.resolve()
  private nextId = 1

  private start() {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    const ready = new Promise<string | null>((resolve) => {
      const finish = (error: string | null) => {
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        resolve(error)
      }
      const onMessage = ({ data }: MessageEvent<WorkerResponse>) => {
        if (data.type === 'ready') finish(null)
        if (data.type === 'init-error') finish(data.error)
      }
      const onError = (event: ErrorEvent) => finish(event.message ?? '')
      worker.addEventListener('message', onMessage)
      worker.addEventListener('error', onError)
    })
    const indexURL = new URL('./pyodide/', document.baseURI).href
    worker.postMessage({ type: 'init', indexURL } satisfies WorkerRequest)
    return { worker, ready }
  }

  /** Starts loading the interpreter before the first run needs it. */
  warm(): void {
    this.active ??= this.start()
  }

  run(source: string, filename: string): Promise<RunResult> {
    // The worker runs one show at a time. Start each timer when that show can run.
    const result = this.pending.then(() => this.execute(source, filename))
    this.pending = result.catch(() => {})
    return result
  }

  private async execute(source: string, filename: string): Promise<RunResult> {
    const { worker, ready } = (this.active ??= this.start())
    const error = await ready
    if (error !== null) {
      worker.terminate()
      this.active = null
      const message = 'Не удалось загрузить интерпретатор Python'
      return { error: error ? `${message}: ${error}` : message, line: null }
    }

    const id = this.nextId++
    return new Promise<RunResult>((resolve) => {
      const timer = setTimeout(() => {
        worker.removeEventListener('message', on)
        worker.terminate()
        this.active = null
        resolve({ error: `Шоу выполняется дольше ${SHOW_TIMEOUT_MS / 1000} с. Проверьте циклы в коде`, line: null })
      }, SHOW_TIMEOUT_MS)
      const on = ({ data }: MessageEvent<WorkerResponse>) => {
        if (data.type !== 'result' || data.id !== id) return
        clearTimeout(timer)
        worker.removeEventListener('message', on)
        resolve(data.result)
      }
      worker.addEventListener('message', on)
      worker.postMessage({ type: 'run', id, source, filename } satisfies WorkerRequest)
    })
  }
}

export const runner = new Runner()
