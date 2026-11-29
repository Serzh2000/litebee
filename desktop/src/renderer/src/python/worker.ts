/// <reference lib="webworker" />
import { loadPyodide, type PyodideInterface } from 'pyodide'
import type { WorkerRequest, WorkerResponse } from './runShow'
// The show DSL and its dependencies run here unchanged.
import buzzerPy from '../../../../../litebee/buzzer.py?raw'
import missionPy from '../../../../../litebee/mission.py?raw'
import protocolPy from '../../../../../litebee/protocol.py?raw'
import showPy from '../../../../../litebee/show.py?raw'

/**
 * Runs show source (Python) in Pyodide inside a worker, so a runaway loop in the user's code is stopped by
 * terminating the worker. Mirrors litebee.loader.run_show_source: `from litebee_show import Show` keeps working.
 */
const RUNNER = `
import json, sys, types

def run(source, filename):
    import litebee.show as show_module
    alias = types.ModuleType("litebee_show")
    alias.__dict__.update(show_module.__dict__)
    sys.modules["litebee_show"] = alias
    ns = {"__name__": "litebee_show_program", "__file__": filename}
    try:
        exec(compile(source, filename, "exec"), ns)
    except SyntaxError as e:
        return json.dumps({"error": f"Синтаксическая ошибка в строке {e.lineno}: {e.msg}", "line": e.lineno})
    except BaseException as e:
        line, tb = None, e.__traceback__
        while tb:
            if tb.tb_frame.f_code.co_filename == filename:
                line = tb.tb_lineno
            tb = tb.tb_next
        where = f" (строка {line})" if line else ""
        message = str(e)
        if message.endswith(where):
            where = ""
        return json.dumps({"error": f"{type(e).__name__}: {message}{where}", "line": line})
    finally:
        sys.modules.pop("litebee_show", None)
    show = ns.get("show")
    if not isinstance(show, show_module.Show):
        return json.dumps({"error": "В файле нет переменной show = Show('имя')", "line": None})
    if show.step_count > show_module.MAX_SHOW_STEPS:
        return json.dumps({"error": str(show_module.ShowTooLarge()), "line": None})
    drones = {str(n): [{"kind": s.kind, "seconds": s.seconds, "args": s.args, "line": s.line} for s in d.steps]
              for n, d in sorted(show.drones.items())}
    return json.dumps({"ok": {"name": str(show.name), "drones": drones}}, default=str)
`

async function boot(indexURL: string): Promise<PyodideInterface> {
  const py = await loadPyodide({ indexURL })
  py.FS.mkdir('/litebee')
  py.FS.writeFile('/litebee/__init__.py', 'from .show import Drone, Show\n')
  py.FS.writeFile('/litebee/protocol.py', protocolPy)
  py.FS.writeFile('/litebee/mission.py', missionPy)
  py.FS.writeFile('/litebee/show.py', showPy)
  py.FS.writeFile('/litebee/buzzer.py', buzzerPy)
  py.runPython("import sys; sys.path.insert(0, '/')")
  py.runPython(RUNNER)
  return py
}

let py: PyodideInterface | null = null

self.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === 'init') {
    try {
      py = await boot(data.indexURL)
      self.postMessage({ type: 'ready' } satisfies WorkerResponse)
    } catch (err) {
      self.postMessage({ type: 'init-error', error: err instanceof Error ? err.message : String(err) } satisfies WorkerResponse)
    }
    return
  }

  if (!py) return
  const { id, source, filename } = data
  try {
    const run = py.globals.get('run')
    const text = run(source, filename) as string
    run.destroy()
    self.postMessage({ type: 'result', id, result: JSON.parse(text) } satisfies WorkerResponse)
  } catch (err) {
    self.postMessage({
      type: 'result',
      id,
      result: { error: `Внутренняя ошибка Python: ${err instanceof Error ? err.message : String(err)}`, line: null },
    } satisfies WorkerResponse)
  }
}
