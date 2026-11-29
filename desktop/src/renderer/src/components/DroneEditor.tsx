import { useEffect, useImperativeHandle, useMemo, useRef, type Ref } from 'react'
import { joinDrones, splitDrones, type Sections } from '@core/sections'
import type { Project } from '../App'
import { CodeEditor, type CodeEditorHandle } from './CodeEditor'
import './DroneEditor.css'
import { tr } from '@core/i18n'

interface Props {
  project: Project
  drone: number | null
  historyDrone?: number | null
  marks: { line: number; level: 'error' | 'warning' | 'info'; message: string }[]
  /** the handle the rest of the app uses; its lines are lines of the whole text, this maps them onto the drone */
  editor: Ref<CodeEditorHandle>
  onSource: (text: string) => void
  now: { run: number[]; light: number[] }
  /** a line of the whole text to put the cursor on once this drone's code is on the screen */
  goto: number | null
  onGotoDone: () => void
}

/**
 * The editor shows a selected drone's section or the whole project when a section is unavailable.
 */
export function DroneEditor({ project, drone, historyDrone = drone, marks, editor, onSource, now, goto, onGotoDone }: Props) {
  const lastEdit = useRef<{ drone: number; source: string; split: Sections } | null>(null)
  const split = useMemo(() => {
    if (drone === null) return null
    const edit = lastEdit.current
    // A temporarily invalid header still belongs to the same section.
    if (edit?.drone === drone && edit.source === project.source) return edit.split
    return splitDrones(project.source)
  }, [drone, project.source])
  const section = split?.sections.find((s) => s.number === drone) ?? null
  const inner = useRef<CodeEditorHandle | null>(null)

  const shift = section ? section.line - 1 : 0
  const inView = (line: number) => !section || (line >= section.line && line < section.line + section.lines)

  const tabMarks = useMemo(
    () => marks.filter((m) => inView(m.line)).map((m) => ({ ...m, line: m.line - shift })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [marks, section],
  )
  const tabNow = useMemo(
    () => ({ run: now.run.filter(inView).map((l) => l - shift), light: now.light.filter(inView).map((l) => l - shift) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [now, section],
  )

  useImperativeHandle(editor, () => ({
    reveal: (line) => {
      if (inView(line)) inner.current?.reveal(line - shift)
    },
    replace: (text) => onSource(text),
  }))

  useEffect(() => {
    if (goto === null || !inView(goto)) return
    inner.current?.reveal(goto - shift)
    onGotoDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goto, section?.number, shift])

  const value = section ? section.text : project.source
  const sectionStart = useMemo(() => section
    ? project.source.split(/\r?\n/).slice(0, section.line - 1).reduce((offset, line) => offset + line.length + 1, 0)
    : undefined, [project.source, section])
  const change = (text: string) => {
    if (!section || !split) {
      lastEdit.current = null
      onSource(text)
      return
    }
    const source = joinDrones(split, section.number, text)
    const lines = text ? text.split('\n').length - Number(text.endsWith('\n')) : 0
    const delta = lines - section.lines
    const sections = split.sections.map((s) => s === section
      ? { ...s, text, lines }
      : { ...s, line: s.line > section.line ? s.line + delta : s.line })
    lastEdit.current = { drone: section.number, source, split: { ...split, sections } }
    onSource(source)
  }

  return (
    <div className="deditor" aria-label={drone === null ? tr('Код шоу на Python') : tr('Программа дрона {n}', { n: drone })}>
      {drone !== null && !section && <p className="deditor-note">{tr('Дроны этого шоу создаёт общий цикл, поэтому код показан целиком.')}</p>}
      <div className="deditor-box">
        <CodeEditor key={`${project.key}:${historyDrone}`} ref={inner} value={value} sectionStart={sectionStart} onChange={change} marks={tabMarks} now={tabNow} follow={drone !== null} />
      </div>
    </div>
  )
}
