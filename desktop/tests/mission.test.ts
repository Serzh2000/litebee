import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { compileDrone, crowdedStarts, firstLegProblem, missionChecksum, missionFrames, missionMaxHeight, missionMaxHover, unprovenSteps, swappedStarts, UploadUnsupported, uploadProblems } from '@core/mission'
import type { Step } from '@core/show'
import square from '../shows/quarter_square.json'
import dream from '../shows/my_dream.json'

const drone = (data: { drones: Record<string, unknown> }, n: string) => data.drones[n] as Step[]

describe('mission', () => {
  it('packs a drone the same bytes as litebee/mission.py', () => {
    const m = compileDrone(drone(square, '1'))
    expect(m).toHaveLength(10)
    expect(missionChecksum(m)).toBe(118)
    expect(missionMaxHeight(m)).toBe(100)
    expect(missionMaxHover(m)).toBe(0)
    const all = Buffer.concat(missionFrames(m))
    expect(all.toString('hex').slice(0, 64)).toBe('fa130003020a000100320000000000000000000000000000d130fa130003020a')
    // the whole upload, hashed in Python: md5 of the 10 concatenated frames
    expect(createHash('md5').update(all).digest('hex')).toBe('f05fdeeea9487a037396bac2d75fd03a')
  })

  const step = (kind: string, seconds: number, args: Record<string, unknown>): Step => ({ kind, seconds, args, line: 1 }) as Step
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

  it('packs circle and code_z as step_packers.py (the packers of LiteBee Go) does', () => {
    // values printed by step_packers.step_circle / step_move_xyz_cell
    const [c1] = compileDrone([step('circle', 13, { count: 2, cell1: 66, cell2: 77, rotate: 'cw' })])
    expect([c1.cmd, c1.tEnd, hex(c1.data)]).toEqual([12, 260, 'dc00dc008200020000000000']) // lasts count x TIME
    const [c2] = compileDrone([step('circle', 2.5, { count: 3, cell1: 66, cell2: 77, rotate: 'ccw' })])
    expect([c2.cmd, c2.tEnd, hex(c2.data)]).toEqual([12, 75, 'dc00dc001900030001000000'])
    const [z1] = compileDrone([step('code_z', 2, { cell: 85, z: 130 })])
    expect([z1.cmd, z1.tEnd, hex(z1.data)]).toEqual([10, 20, '180128008200000000000000'])
    const [z2] = compileDrone([step('code_z', 0.3, { cell: 13, z: 90 })])
    expect([z2.cmd, z2.tEnd, hex(z2.data)]).toEqual([10, 3, '280028005a00000000000000'])
  })

  it('packs circle_z as circleAlt: an absolute height (the current one plus dz), one half turn per step, flown 2026-11-25', () => {
    const [, c] = compileDrone([step('takeoff', 5, { z: 100 }), step('circle_z', 8, { cell1: 14, cell2: 16, dz: 30, rotate: 'cw' })])
    expect([c.cmd, c.tEnd, hex(c.data)]).toEqual([13, 130, '2800780050008200' + '00000000'])
    const [, ccw] = compileDrone([step('takeoff', 5, { z: 100 }), step('circle_z', 8, { cell1: 14, cell2: 16, dz: 30, rotate: 'ccw' })])
    expect(hex(ccw.data)).toBe('2800780050008200' + '01000000')
    expect(() => compileDrone([step('circle_z', 8, { cell1: 14, cell2: 16, dz: 30, rotate: 'cw' })])).toThrow(/взлёт/)
  })

  it('compiles the whole of My Dream and flags no step as unflown (code_z and circle have flown)', () => {
    for (const n of Object.keys(dream.drones)) {
      const m = compileDrone(drone(dream, n))
      expect(unprovenSteps(m)).toEqual([])
    }
    expect(unprovenSteps(compileDrone(drone(square, '1')))).toEqual([])
  })

  it('still refuses what has no known layout (circle_z)', () => {
    expect(() => compileDrone([step('circle_z', 3, { cell1: 1, cell2: 2, dz: 20, rotate: 'cw' })])).toThrow(UploadUnsupported)
    expect(() => compileDrone([step('circle', 3, { count: 0, cell1: 1, cell2: 2, rotate: 'cw' })])).toThrow(/полуоборотов/)
  })

  it('judges the battery, the height and the standing place before an upload', () => {
    const m = compileDrone(drone(square, '1')) // first move: cell 13 (40, 40)
    expect(uploadProblems(m, { batteryV: 7.9, x: 40, y: 40 })).toEqual([])
    expect(uploadProblems(m, { batteryV: 6.9, x: 40, y: 40 })[0]).toMatch(/Батарея 6,9|Батарея 6.9/)
    expect(uploadProblems(m, { batteryV: 7.9, x: 0, y: 0 })[0]).toMatch(/нет позиции/)
    expect(uploadProblems(m, { batteryV: 7.9, x: 440, y: 440 })[0]).toMatch(/Переставьте дрон/)
    expect(uploadProblems(m, { batteryV: 7.9, x: 40, y: 40 }, 80)[0]).toMatch(/больше лимита 80/)
  })
})

describe('the start on the real mat', () => {
  // as the masterclass: take-off, then 1 s to the own cell 13 (40, 40)
  const m = compileDrone([
    { kind: 'calibrate', seconds: 5, args: {}, line: 1 },
    { kind: 'takeoff', seconds: 5, args: { z: 100 }, line: 2 },
    { kind: 'code', seconds: 1, args: { cell: 13 }, line: 3 },
    { kind: 'code', seconds: 3, args: { cell: 16 }, line: 4 },
  ] as Step[])

  it('lets a drone that stands on its cell or near it go', () => {
    expect(firstLegProblem(m, 40, 40)).toBeNull()
    expect(firstLegProblem(m, 80, 40)).toBeNull() // one cell off: 40 cm in 1 s
    expect(uploadProblems(m, { batteryV: 7.9, x: 80, y: 40 })).toEqual([])
  })

  it('stops a drone that would rush to its cell faster than the checks allow', () => {
    // three cells off: within the 200 cm of the distance rule, but 120 cm in 1 s
    expect(firstLegProblem(m, 160, 40)).toMatch(/120 см за 1 с.*быстрее 100/)
    expect(uploadProblems(m, { batteryV: 7.9, x: 160, y: 40 })).toHaveLength(1)
  })

  it('finds two drones put on the places of each other', () => {
    // drone a must start on 13 (40, 40), drone b on 16 (160, 40)
    const right = [
      { ip: 'a', x: 40, y: 40, firstCell: 13 },
      { ip: 'b', x: 160, y: 40, firstCell: 16 },
    ]
    expect(swappedStarts(right)).toEqual([])
    const swapped = [
      { ip: 'a', x: 160, y: 40, firstCell: 13 },
      { ip: 'b', x: 40, y: 40, firstCell: 16 },
    ]
    expect(swappedStarts(swapped)).toHaveLength(2)
    expect(swappedStarts(swapped)[0]).toMatch(/Дрон a стоит ближе к клетке 16/)
  })

  it('does not blame a drone without a position or a cell move', () => {
    expect(swappedStarts([
      { ip: 'a', x: 0, y: 0, firstCell: 13 },
      { ip: 'b', x: 40, y: 40, firstCell: 16 },
      { ip: 'c', x: 40, y: 40, firstCell: null },
    ])).toEqual([])
  })
})

describe('crowded starts', () => {
  const a = { ip: 'a', x: 60, y: 40, firstCell: 13 }
  const b = { ip: 'b', x: 100, y: 40, firstCell: 15 }

  it('names each crowded pair once, with its actual distance', () => {
    expect(crowdedStarts([a, b])).toEqual(['Дроны a и b стоят слишком близко: 40.0 см. Разведите дроны по своим клеткам'])
  })

  it('allows 60 cm of separation and plans with closer cells', () => {
    expect(crowdedStarts([a, { ...b, x: 120 }])).toEqual([])
    expect(crowdedStarts([a, { ...b, firstCell: 14 }])).toEqual([])
  })

  it('requires a position and a planned start for each drone', () => {
    expect(crowdedStarts([a, { ...b, x: 0, y: 0 }])).toEqual([])
    expect(crowdedStarts([a, { ...b, firstCell: null }])).toEqual([])
  })
})

describe('two-drone examples', () => {
  const pairs = import.meta.glob('../shows/quarter_pair_*.json', { eager: true, import: 'default' }) as Record<string, { drones: Record<string, unknown> }>
  it('every one has two drones and uploads with nothing but proven steps', () => {
    expect(Object.keys(pairs)).toHaveLength(8)
    for (const [file, show] of Object.entries(pairs)) {
      expect(Object.keys(show.drones), file).toHaveLength(2)
      for (const n of Object.keys(show.drones)) expect(unprovenSteps(compileDrone(show.drones[n] as Step[])), `${file} ${n}`).toEqual([])
    }
  })
})

describe('hover limit', () => {
  const hold = (seconds: number): Step[] => [
    { kind: 'calibrate', seconds: 5, args: {}, line: 1 },
    { kind: 'takeoff', seconds: 5, args: { z: 100 }, line: 2 },
    { kind: 'set_z', seconds, args: { z: 100 }, line: 3 },
    { kind: 'land', seconds: 3, args: {}, line: 4 },
  ] as Step[]
  it('lets a drone wait 18 s for the others, as the official shows do, but not 70 s', () => {
    const ok = { batteryV: 7.9, x: 0, y: 0 }
    expect(uploadProblems(compileDrone(hold(18)), ok)).toEqual([])
    expect(uploadProblems(compileDrone(hold(70)), ok)[0]).toMatch(/Зависание 70 с больше лимита 60 с/)
  })
})

describe('five to eight drones in a quarter', () => {
  const many = import.meta.glob('../shows/quarter_{five,six,seven,eight}_*.json', { eager: true, import: 'default' }) as Record<string, { drones: Record<string, unknown> }>
  it('upload with proven steps only and stay inside the six by six cells of the quarter', () => {
    expect(Object.keys(many)).toHaveLength(6)
    for (const [file, show] of Object.entries(many)) {
      const n = Object.keys(show.drones).length
      expect(n, file).toBeGreaterThanOrEqual(5)
      expect(n, file).toBeLessThanOrEqual(8)
      for (const k of Object.keys(show.drones)) {
        const steps = show.drones[k] as Step[]
        expect(unprovenSteps(compileDrone(steps)), `${file} ${k}`).toEqual([])
        for (const s of steps) if (s.kind === 'code') expect((s.args.cell % 12) <= 5 && Math.floor(s.args.cell / 12) <= 5, `${file} ${k}`).toBe(true)
      }
    }
  })
})

describe('the gallery', () => {
  const gallery = import.meta.glob('../shows/gallery/*.json', { eager: true, import: 'default' }) as Record<string, { drones: Record<string, unknown> }>
  it('compiles for upload: only steps that have flown, nothing over five minutes', () => {
    const files = Object.keys(gallery)
    expect(files.length).toBeGreaterThanOrEqual(100)
    for (const [file, show] of Object.entries(gallery)) {
      for (const k of Object.keys(show.drones)) {
        const steps = show.drones[k] as Step[]
        const mission = compileDrone(steps)
        const unproven = unprovenSteps(mission)
        expect(unproven, `${file} ${k}`).toEqual([]) // circle and code_z have flown
        expect(missionChecksum(mission), `${file} ${k}`).toBeGreaterThan(0)
        expect(mission[mission.length - 1].tEnd / 10, `${file} ${k}`).toBeLessThanOrEqual(310)
      }
    }
  })
})
