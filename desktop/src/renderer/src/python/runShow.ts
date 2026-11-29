import type { ShowData } from '@core/show'

export const SHOW_TIMEOUT_MS = 5000

type WorkerResult = { ok: ShowData } | { error: string; line: number | null }
export type RunResult = WorkerResult | { stale: true }

export type WorkerRequest =
  | { type: 'init'; indexURL: string }
  | { type: 'run'; id: number; source: string; filename: string }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'init-error'; error: string }
  | { type: 'result'; id: number; result: WorkerResult }

function workerError(event: Event): string {
  const { message, error } = event as ErrorEvent
  if (message) return message
  const cause = error ?? (event as MessageEvent).data
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'string' && cause) return cause
  return event.type === 'messageerror' ? 'Не удалось прочитать сообщение от интерпретатора Python' : 'Ошибка рабочего потока Python'
}

/**
 * Runs Python show source and returns the show as data. The Python lives in a worker that is killed when the code runs
 * longer than the time limit (a loop that never ends) and started again for the next run. The first start of the
 * worker loads the interpreter; the limit counts only the user's code.
 */
export class Runner {
  private active: { worker: Worker; ready: Promise<string | null> } | null = null
  private pending: { source: string; filename: string; resolve: (result: RunResult) => void } | null = null
  private running = false
  private nextId = 1

  private start() {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    const ready = new Promise<string | null>((resolve) => {
      const finish = (error: string | null) => {
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        worker.removeEventListener('messageerror', onError)
        resolve(error)
      }
      const onMessage = ({ data }: MessageEvent<WorkerResponse>) => {
        if (data.type === 'ready') finish(null)
        if (data.type === 'init-error') finish(data.error)
      }
      const onError = (event: Event) => finish(workerError(event))
      worker.addEventListener('message', onMessage)
      worker.addEventListener('error', onError)
      worker.addEventListener('messageerror', onError)
      try {
        const indexURL = new URL('./pyodide/', document.baseURI).href
        worker.postMessage({ type: 'init', indexURL } satisfies WorkerRequest)
      } catch (e) {
        finish(e instanceof Error ? e.message : String(e))
      }
    })
    return { worker, ready }
  }

  /** Starts loading the interpreter before the first run needs it. */
  warm(): void {
    this.active ??= this.start()
  }

  run(source: string, filename: string): Promise<RunResult> {
    return new Promise((resolve) => {
      this.pending?.resolve({ stale: true })
      this.pending = { source, filename, resolve }
      if (!this.running) void this.drain()
    })
  }

  private async drain(): Promise<void> {
    this.running = true
    while (this.pending) {
      let request: Runner['pending'] = null
      try {
        const { worker, ready } = (this.active ??= this.start())
        const error = await ready
        request = this.pending
        this.pending = null
        if (error !== null) {
          const message = 'Не удалось загрузить интерпретатор Python'
          throw new Error(error ? `${message}: ${error}` : message)
        }
        request.resolve(await this.execute(worker, request.source, request.filename))
      } catch (e) {
        this.active?.worker.terminate()
        this.active = null
        if (!request) {
          request = this.pending
          this.pending = null
        }
        request?.resolve({ error: e instanceof Error ? e.message : String(e), line: null })
      }
    }
    this.running = false
  }

  private execute(worker: Worker, source: string, filename: string): Promise<WorkerResult> {
    const id = this.nextId++
    return new Promise<WorkerResult>((resolve) => {
      const finish = (result: WorkerResult) => {
        clearTimeout(timer)
        worker.removeEventListener('message', on)
        worker.removeEventListener('error', onError)
        worker.removeEventListener('messageerror', onError)
        resolve(result)
      }
      const restart = (error: string) => {
        finish({ error, line: null })
        worker.terminate()
        this.active = null
      }
      const onError = (event: Event) => restart(workerError(event))
      const on = ({ data }: MessageEvent<WorkerResponse>) => {
        if (data.type === 'result' && data.id === id) finish(data.result)
      }
      const timer = setTimeout(() => restart(
        `Шоу выполняется дольше ${SHOW_TIMEOUT_MS / 1000} с. Проверьте циклы в коде`,
      ), SHOW_TIMEOUT_MS)
      worker.addEventListener('message', on)
      worker.addEventListener('error', onError)
      worker.addEventListener('messageerror', onError)
      try {
        worker.postMessage({ type: 'run', id, source, filename } satisfies WorkerRequest)
      } catch (e) {
        restart(e instanceof Error ? e.message : String(e))
      }
    })
  }
}

export const runner = new Runner()
