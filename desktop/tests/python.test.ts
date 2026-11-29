import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import buzzerShow from '../../shows/quarter_buzzer_scale.py?raw'
import { Runner, SHOW_TIMEOUT_MS, type WorkerRequest, type WorkerResponse } from '../src/renderer/src/python/runShow'

it('runs a buzzer show in the Pyodide worker with both import paths', async () => {
  const postMessage = vi.fn()
  const worker = {
    postMessage,
    onmessage: vi.fn<(event: { data: WorkerRequest }) => Promise<void>>(),
  }
  vi.stubGlobal('self', worker)
  try {
    await import('../src/renderer/src/python/worker')
    const indexURL = dirname(createRequire(import.meta.url).resolve('pyodide/package.json'))
    const boot = worker.onmessage({ data: { type: 'init', indexURL } })
    expect(postMessage).not.toHaveBeenCalled()
    await boot
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ready' })

    for (const [id, source] of [buzzerShow, buzzerShow.replace('from litebee_show import Show', 'from litebee import Show, Drone')].entries()) {
      await worker.onmessage({ data: { type: 'run', id: id + 1, source, filename: 'quarter_buzzer_scale.py' } })
      expect(postMessage).toHaveBeenLastCalledWith({
        type: 'result',
        id: id + 1,
        result: { ok: expect.objectContaining({
          drones: expect.objectContaining({
            '1': expect.arrayContaining([expect.objectContaining({ kind: 'buzz' })]),
            '2': expect.arrayContaining([expect.objectContaining({ kind: 'buzz' })]),
          }),
        }) },
      })
    }

    await worker.onmessage({
      data: { type: 'run', id: 3, source: "from litebee_show import Show\nshow = Show('invalid')\nshow.drone('01')", filename: 'invalid.py' },
    })
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'result', id: 3,
      result: { error: 'ValueError: Номер дрона должен быть целым числом от 1 (строка 3)', line: 3 },
    })
  } finally {
    vi.unstubAllGlobals()
  }
}, 45_000) // Includes a cold WebAssembly runtime boot; Runner tests cover the source deadline.

describe('Runner', () => {
  const workers: FakeWorker[] = []
  const ok = { ok: { name: 'Show', drones: {} } }

  class FakeWorker extends EventTarget {
    postMessage = vi.fn<(request: WorkerRequest) => void>()
    terminate = vi.fn()

    constructor() {
      super()
      workers.push(this)
    }

    reply(data: WorkerResponse): void {
      this.dispatchEvent(new MessageEvent('message', { data }))
    }
  }

  beforeEach(() => {
    workers.length = 0
    vi.useFakeTimers()
    vi.stubGlobal('Worker', FakeWorker)
    vi.stubGlobal('document', { baseURI: 'file:///litebee/index.html' })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('warms the worker and waits for a slow interpreter before starting the execution timer', async () => {
    const runner = new Runner()
    runner.warm()
    const [worker] = workers
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'init', indexURL: 'file:///litebee/pyodide/' })

    const result = runner.run('source', 'show.py')
    await vi.advanceTimersByTimeAsync(SHOW_TIMEOUT_MS * 2)
    expect(vi.getTimerCount()).toBe(0)
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    expect(worker.terminate).not.toHaveBeenCalled()

    worker.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(SHOW_TIMEOUT_MS - 1)
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'run', id: 1, source: 'source', filename: 'show.py' })
    worker.reply({ type: 'result', id: 1, result: ok })
    await expect(result).resolves.toEqual(ok)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops slow user code and waits for the replacement interpreter on the next run', async () => {
    const runner = new Runner()
    const result = runner.run('while True: pass', 'show.py')
    const [worker] = workers
    worker.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    const next = runner.run('source', 'show.py')
    await vi.advanceTimersByTimeAsync(SHOW_TIMEOUT_MS - 1)
    expect(worker.terminate).not.toHaveBeenCalled()
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'run', id: 1, source: 'while True: pass', filename: 'show.py' })
    expect(worker.postMessage).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual({ error: 'Шоу выполняется дольше 5 с. Проверьте циклы в коде', line: null })
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(workers).toHaveLength(2)

    const replacement = workers[1]
    await vi.advanceTimersByTimeAsync(SHOW_TIMEOUT_MS * 2)
    expect(replacement.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'init', indexURL: 'file:///litebee/pyodide/' })
    expect(replacement.terminate).not.toHaveBeenCalled()
    replacement.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    expect(replacement.postMessage).toHaveBeenLastCalledWith({ type: 'run', id: 2, source: 'source', filename: 'show.py' })
    replacement.reply({ type: 'result', id: 2, result: ok })
    await expect(next).resolves.toEqual(ok)
  })

  it('returns a warmup failure as an error without starting an execution timer', async () => {
    const runner = new Runner()
    runner.warm()
    const [worker] = workers
    worker.reply({ type: 'init-error', error: 'Wasm unavailable' })

    await expect(runner.run('source', 'show.py')).resolves.toEqual({
      error: 'Не удалось загрузить интерпретатор Python: Wasm unavailable',
      line: null,
    })
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('24 completes overtaken requests immediately and runs only the newest waiting revision', async () => {
    const runner = new Runner()
    const first = runner.run('first', 'show.py')
    await vi.advanceTimersByTimeAsync(0)
    const [worker] = workers
    worker.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    const obsolete = vi.fn()
    void runner.run('obsolete', 'show.py').then(obsolete)
    const latest = runner.run('latest', 'show.py')
    await vi.advanceTimersByTimeAsync(0)
    expect.soft(obsolete).toHaveBeenCalledWith({ stale: true })
    worker.reply({ type: 'result', id: 1, result: ok })
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'run', id: 2, source: 'latest', filename: 'show.py' })
    worker.reply({ type: 'result', id: 2, result: ok })
    await expect(latest).resolves.toEqual(ok)
  })

  it('16 only executes the newest request queued during interpreter startup', async () => {
    const runner = new Runner()
    const first = runner.run('while True: pass', 'old.py')
    const second = runner.run('second', 'show.py')
    const latest = runner.run('latest', 'show.py')
    const [worker] = workers
    worker.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'run', id: 1, source: 'latest', filename: 'show.py' })
    worker.reply({ type: 'result', id: 1, result: ok })
    await expect(first).resolves.toEqual({ stale: true })
    await expect(second).resolves.toEqual({ stale: true })
    await expect(latest).resolves.toEqual(ok)
  })

  it.each(['error', 'messageerror'])('25 reports a worker %s immediately and restarts it', async (type) => {
    const runner = new Runner()
    const result = runner.run('show', 'show.py')
    await vi.advanceTimersByTimeAsync(0)
    const [worker] = workers
    worker.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    const reported = vi.fn()
    void result.then(reported)
    worker.dispatchEvent(Object.assign(new Event(type), { message: 'worker crashed' }))
    await vi.advanceTimersByTimeAsync(0)
    expect.soft(reported).toHaveBeenCalledWith({ error: 'worker crashed', line: null })
    expect.soft(worker.terminate).toHaveBeenCalledOnce()
    const next = runner.run('replacement', 'show.py')
    await vi.advanceTimersByTimeAsync(0)
    expect(workers).toHaveLength(2)
    const replacement = workers[1]
    replacement.reply({ type: 'ready' })
    await vi.advanceTimersByTimeAsync(0)
    replacement.reply({ type: 'result', id: 2, result: ok })
    await expect(next).resolves.toEqual(ok)
  })
})
