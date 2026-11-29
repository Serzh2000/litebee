/**
 * Editing the code of a show for what a person does on the map: stand a drone on another cell, or add one more drone.
 * Both work on the text of the Python file, so the code stays the one truth and Ctrl+Z undoes them.
 */
import { MAX_DRONES, START_HEIGHT_CM, nearbyCell, startCells } from './project'
import { joinDrones, splitDrones } from './sections'
import { FULL, cellInArea, splitArgs, type Area } from './area'
import type { Show } from './show'
import { pythonLanguage } from '@codemirror/lang-python'

export interface Edit {
  source: string
  /** a reason in Russian when nothing could be done */
  error?: string
}

const COLORS = ['green', 'blue', 'yellow', 'red', 'cyan', 'purple', 'white']
const CELL_MOVE = /^\s*[A-Za-z_]\w*\.(?:code|code_z|code_s|land_on)\s*\(/
const FIRST_MOVE = /^(\s*[A-Za-z_]\w*\.(code|code_z)\s*\(\s*(?:cell\s*=\s*)?)([+-]?\d+)\s*,(.*)/
const SECONDS_LITERAL = /^\s*(?:seconds\s*=\s*)?(\d+(?:\.\d*)?|\.\d+)\s*(?:\)|$)/
const TAKEOFF = /^([ \t]*)([A-Za-z_]\w*)\.takeoff\s*\(/
const RGB = /^([ \t]*)([A-Za-z_]\w*)\.rgb\s*\(/

function statementEnd(source: string, tree: ReturnType<typeof pythonLanguage.parser.parse>, start: number): number | null {
  let statement = tree.resolveInner(start, 1)
  while (statement.parent && statement.name !== 'ExpressionStatement') statement = statement.parent
  if (statement.name !== 'ExpressionStatement' || statement.from !== start) return null
  let valid = true
  statement.cursor().iterate((node) => { if (node.type.isError) valid = false })
  const nextLine = source.indexOf('\n', statement.to)
  const trailing = source.slice(statement.to, nextLine < 0 ? source.length : nextLine)
  return valid && /^\s*(?:#.*)?$/.test(trailing.trimEnd()) ? source.slice(0, statement.to).split('\n').length : null
}

function ownsLine(show: Show, number: number, line: number): boolean {
  const owners = show.drones.flatMap((d) => d.steps.filter((s) => s.line === line).map(() => d.number))
  return owners.length === 1 && owners[0] === number
}

/**
 * The cell that is free to stand on: inside the shown area and at least two cells (80 cm) from every start and every
 * route of the show; the lattice of starts is tried first, then any cell, then the one that is farthest.
 */
export function freeStartCell(show: Show, area: Area = FULL): number {
  // every route of the show, in cells: a new drone only stands, so it must stay clear of all of them
  const legs = show.drones.flatMap((d) => d.path.map((s) => [s.p0[0] / 40, s.p0[1] / 40, s.p1[0] / 40, s.p1[1] / 40] as const))
  const starts = show.drones.flatMap((d) => d.steps.filter((s) => s.kind === 'code' || s.kind === 'code_z').map((s) => [(Number(s.args.cell) % 12), Math.floor(Number(s.args.cell) / 12)] as const))
  const toLeg = (x: number, y: number, [x0, y0, x1, y1]: readonly [number, number, number, number]) => {
    const dx = x1 - x0
    const dy = y1 - y0
    const len = dx * dx + dy * dy
    const k = len === 0 ? 0 : Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len))
    return Math.hypot(x - (x0 + k * dx), y - (y0 + k * dy))
  }
  const gap = (c: number) => {
    const x = c % 12
    const y = Math.floor(c / 12)
    return Math.min(99, ...legs.map((l) => toLeg(x, y, l)), ...starts.map(([sx, sy]) => Math.hypot(x - sx, y - sy)))
  }
  const cells = Array.from({ length: 144 }, (_, c) => c).filter((c) => cellInArea(area, c))
  const lattice = startCells(144).find((c) => cellInArea(area, c) && gap(c) >= 2)
  if (lattice !== undefined) return lattice
  const clear = cells.find((c) => gap(c) >= 2)
  if (clear !== undefined) return clear
  // a crowded area: the cell of it that is farthest from every route (the checks warn if it is still too close)
  return cells.reduce((best, c) => (gap(c) > gap(best) ? c : best), cells[0] ?? 0)
}

/** One more drone after the last one: calibrates, takes off, shows a colour, stands on a free cell and lands. */
export function addDrone(source: string, show: Show, area: Area = FULL): Edit {
  const number = Math.max(0, ...show.drones.map((d) => d.number)) + 1
  if (show.drones.length >= MAX_DRONES) return { source, error: `В шоу уже ${MAX_DRONES} дронов: больше добавить нельзя` }
  const cell = freeStartCell(show, area)
  const block = [
    `d = show.drone(${number})`,
    'd.calibrate(5)',
    `d.takeoff(${START_HEIGHT_CM}, 5)`,
    `d.rgb('${COLORS[(number - 1) % COLORS.length]}')`,
    `d.code(${cell}, 1)`,
    `d.code(${nearbyCell(cell)}, 3)`,
    `d.code(${cell}, 3)`,
    `d.set_z(${START_HEIGHT_CM}, 2)`,
    "d.rgb('black')",
    'd.land()',
  ].join('\n')
  // a file written on Windows has \r\n at the ends of its lines: the new lines follow it
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const body = source.endsWith('\n') ? source : source + eol
  return { source: `${body}${eol}${block.replace(/\n/g, eol)}${eol}` }
}

/**
 * One more note for the buzzer of drone `number` at `time` (seconds on the score): `d.buzz('C3', 0.5)` goes on a line of
 * its own after the last step that is over by then (before the first step when it is earlier than all of them). The note
 * takes its seconds in the order of the steps, like every step, so what follows it starts later. `line` is where it landed.
 */
export function addNote(source: string, show: Show, number: number, time: number, note = 'C3', seconds = 0.5): Edit & { line?: number } {
  const drone = show.drones.find((d) => d.number === number)
  const placed = drone?.steps.filter((s) => s.line !== null) ?? []
  if (!drone || placed.length === 0) return { source, error: 'У дрона нет шагов в коде: сначала добавьте команды полёта' }
  let end = 0
  let after = -1
  placed.forEach((s, k) => {
    end += s.seconds
    if (end <= time + 1e-6) after = k
  })
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split('\n')
  const anchor = placed[Math.max(after, 0)].line as number
  if (!ownsLine(show, number, anchor)) {
    return { source, error: `Строка ${anchor} выполняется несколько раз. Добавьте ноту в коде вручную` }
  }
  const text = lines[anchor - 1] ?? ''
  const m = /^(\s*)([A-Za-z_]\w*)\./.exec(text)
  const ambiguous = { source, error: `Не удалось определить границы команды в строке ${anchor}. Добавьте ноту в коде вручную` }
  if (!m) return ambiguous
  const [, indent, name] = m
  const start = lines.slice(0, anchor - 1).reduce((offset, line) => offset + line.length + 1, indent.length)
  const endLine = statementEnd(source, pythonLanguage.parser.parse(source), start)
  if (endLine === null) return ambiguous
  const row = `${indent}${name}.buzz('${note}', ${seconds})${eol === '\r\n' ? '\r' : ''}`
  const at = after < 0 ? anchor - 1 : endLine
  lines.splice(at, 0, row)
  return { source: lines.join('\n'), line: at + 1 }
}

const CODE_CELL =/^(\s*[A-Za-z_]\w*\.code\(\s*)(\d+)/
const cellOf = (line: string): number | undefined => {
  const m = CODE_CELL.exec(line)
  return m ? Number(m[2]) : undefined
}
const setCell = (line: string, cell: number): string => line.replace(CODE_CELL, `$1${cell}`)

/**
 * Stands drone `number` on `cell`: the cell of its first short move is changed, or such a move is put right after the
 * take-off. A drone that is made by a loop (not by a plain `d = show.drone(N)` line) cannot be edited this way.
 */
export function setStartCell(source: string, number: number, cell: number, show?: Show): Edit {
  const split = splitDrones(source)
  const section = split?.sections.find((s) => s.number === number)
  if (!split || !section) return { source, error: 'Дрон создан не отдельным блоком d = show.drone(N): поменяйте клетку в коде руками' }
  const lines = section.text.split('\n')
  const name = section.variable
  const first = show?.drones.find((d) => d.number === number)?.steps.find((s) => s.kind === 'code' || s.kind === 'code_z')
  if (show && first?.line != null && !ownsLine(show, number, first.line)) {
    return { source, error: `Строка ${first.line} выполняется несколько раз. Измените клетку в коде вручную` }
  }
  const move = show ? (first?.line ?? 0) - section.line : lines.findIndex((l) => CELL_MOVE.test(l))
  if (first || move >= 0) {
    const m = FIRST_MOVE.exec(lines[move] ?? '')
    if (!m || (first && (m[2] !== first.kind || Number(m[3]) !== first.args.cell))) {
      return { source, error: 'Первая команда перемещения должна задавать клетку целым числом в d.code(...) или d.code_z(...). Измените клетку в коде' }
    }
    const [, prefix, kind, start, args] = m
    const secondsArg = splitArgs(args)[kind === 'code' ? 0 : 1]
    const seconds = secondsArg === undefined ? undefined : SECONDS_LITERAL.exec(secondsArg)?.[1]
    if (seconds !== undefined && Number(seconds) <= 1) {
      const was = Number(start)
      lines[move] = prefix + cell + lines[move].slice(prefix.length + start.length)
      // the demo flight of a new project (out to the next cell and back to the start) goes with the start: otherwise
      // the drone would fly back to the cell it was dragged from, across the drones that stand there
      const out = lines[move + 1]
      const back = lines[move + 2]
      if (kind === 'code' && out !== undefined && back !== undefined && cellOf(out) === nearbyCell(was) && cellOf(back) === was
        && (!show || (ownsLine(show, number, section.line + move + 1) && ownsLine(show, number, section.line + move + 2)))) {
        lines[move + 1] = setCell(out, nearbyCell(cell))
        lines[move + 2] = setCell(back, cell)
      }
      return { source: joinDrones(split, number, lines.join('\n')) }
    }
  }
  const takeoff = lines.findIndex((line) => TAKEOFF.test(line))
  if (takeoff < 0) return { source, error: 'У дрона нет взлёта: сначала добавьте d.takeoff(...)' }
  const indent = TAKEOFF.exec(lines[takeoff])![1]
  const tree = pythonLanguage.parser.parse(section.text)
  const end = (row: number) => {
    const offset = lines.slice(0, row).reduce((sum, line) => sum + line.length + 1, indent.length)
    return statementEnd(section.text, tree, offset)
  }
  const ambiguous = (row: number) => ({
    source, error: `Не удалось определить границы команды в строке ${section.line + row}. Измените клетку в коде вручную`,
  })
  let at = end(takeoff)
  if (at === null) return ambiguous(takeoff)
  // Keep the initial colour commands next to the take-off.
  while (at < lines.length) {
    const rgb = RGB.exec(lines[at])
    if (rgb?.[1] !== indent) break
    const next = end(at)
    if (next === null) return ambiguous(at)
    at = next
  }
  const cr = section.text.includes('\r\n') ? '\r' : ''
  lines.splice(at, 0, `${indent}${name}.code(${cell}, 1)${cr}`)
  return { source: joinDrones(split, number, lines.join('\n')) }
}
