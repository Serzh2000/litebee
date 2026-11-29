import { expect, it } from 'vitest'
import { migrateCells } from '../src/core/area'
import { addNote, setStartCell } from '../src/core/placement'
import { joinDrones, splitDrones } from '../src/core/sections'
import { buildShow } from '../src/core/show'

it.each(['100', 'max(100, 110)'])('17 rewrites only the cell in a short code_z starting move with height %s', (height) => {
  const source = `show = Show('test')\nd = show.drone(1)\nd.takeoff(80, 5)\nd.code_z(13, ${height}, 1)  # start\nd.code(26, 2)\n`
  const show = buildShow({ name: 'start', drones: { 1: [
    { kind: 'code_z', seconds: 1, args: { cell: 13, z: 110 }, line: 4 },
  ] } })
  expect(setStartCell(source, 1, 16, show)).toEqual({ source: source.replace('code_z(13', 'code_z(16') })
})

it('18 refuses to insert a timeline note at an executed loop line', () => {
  const source = "d = show.drone(1)\nfor cell in (13, 15):\n    d.code(cell, 1)\n"
  const step = { kind: 'code' as const, seconds: 1, line: 3 }
  const show = buildShow({
    name: 'repeat',
    drones: { 1: [{ ...step, args: { cell: 13 } }, { ...step, args: { cell: 15 } }] },
  })
  expect(addNote(source, show, 1, 1)).toMatchObject({ source, error: expect.stringContaining('несколько раз') })
})

it('19 shifts land_on together with the other cell commands', () => {
  expect(migrateCells("d.code(13, 1)\nd.land_on(13, 2, low=35)  # d.land_on(13)\n", 6, 0)).toMatchObject({
    source: "d.code(19, 1)\nd.land_on(19, 2, low=35)  # d.land_on(13)\n",
    changed: 2,
  })
})

it.each(['\n', '\r\n'])('13 keeps a line break between drone sections (%j)', (eol) => {
  const first = ['d = show.drone(1)', 'd.land()'].join(eol)
  const source = first + eol + 'd = show.drone(2)'
  expect(joinDrones(splitDrones(source)!, 1, first)).toBe(source)
})

it('14 refuses to add a note on a source line shared by two drones', () => {
  const source = 'for n in (1, 2):\n    d = show.drone(n)\n    d.code(13, 1)\n'
  const move = { kind: 'code' as const, seconds: 1, args: { cell: 13 }, line: 3 }
  const show = buildShow({ name: 'shared', drones: { 1: [move], 2: [move] } })
  expect(addNote(source, show, 1, 1)).toEqual({ source, error: expect.stringContaining('несколько раз') })
})

it('15 refuses to move a computed start cell even when a later move uses a literal', () => {
  const source = 'd = show.drone(1)\nstart = 13\nd.code(start, 1)\nd.code(26, 1)\n'
  const show = buildShow({ name: 'computed start', drones: { 1: [
    { kind: 'code', seconds: 1, args: { cell: 13 }, line: 3 },
    { kind: 'code', seconds: 1, args: { cell: 26 }, line: 4 },
  ] } })
  expect(setStartCell(source, 1, 16, show)).toEqual({ source, error: expect.stringContaining('числ') })
})

it.each([true, false])('05.17 protects a start line executed twice (shared drone: %s)', (shared) => {
  const source = 'd = show.drone(1)\ndef route(d):\n    d.code(13, 1)\nroute(d)\n'
    + (shared ? 'd = show.drone(2)\nroute(d)\n' : 'route(d)\n')
  const move = { kind: 'code' as const, seconds: 1, args: { cell: 13 }, line: 3 }
  const show = buildShow({ name: 'shared', drones: shared ? { 1: [move], 2: [move] } : { 1: [move, move] } })
  expect(setStartCell(source, 1, 16, show)).toMatchObject({ source, error: expect.stringContaining('несколько раз') })
})

it('05.18 inserts a note after the complete multiline statement', () => {
  const source = 'd = show.drone(1)\nd.code(\n    13, 1\n)  # start\nd.land()\n'
  const show = buildShow({ name: 'multiline', drones: {
    1: [{ kind: 'code', seconds: 1, args: { cell: 13 }, line: 2 }],
  } })
  expect(addNote(source, show, 1, 1)).toEqual({
    source: source.replace('d.land()', "d.buzz('C3', 0.5)\nd.land()"), line: 5,
  })
})
