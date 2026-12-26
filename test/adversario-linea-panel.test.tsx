import { readFileSync } from 'node:fs'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import { LineDetail, shares } from '../src/linea-panel'
import type { Linea, LineaFila, Snapshot } from '../src/protocol'
import { channelFixture } from './channel-fixture'

const fixture: Linea = JSON.parse(readFileSync(new URL('./fixtures/linea.json', import.meta.url), 'utf8'))
const cloneFixture = (): Linea => JSON.parse(JSON.stringify(fixture))

const question = {
  msg_id: 'msg_q1',
  orchestrator: 'orq-riego',
  created_at: '2026-03-10T17:00:00Z',
  question: '¿Aprobamos el riego?',
  summary: '',
  options: ['a) Sí', 'b) No'],
  options_text: 'a) Sí · b) No',
  recommended: 0,
  context: '',
  terminal: 'term_q1'
}

const snapshotWith = (questions: (typeof question)[]): Snapshot => ({
  projects: [{
    id: 'proj-huerta',
    name: 'huerta',
    questions,
    conflicts: [],
    caidos: [],
    suspendidos: []
  }],
  incomplete: false,
  complete: true,
  channels: channelFixture({ kind: 'panel', defaulted: true }),
  bot: { stale: [], pending: [] }
})

type DrawnNode = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
const drawnNodes = (node: unknown): DrawnNode[] => {
  if (!node || typeof node !== 'object') return []
  const current = node as DrawnNode
  return [current, ...(current.children ?? []).flatMap(drawnNodes)]
}

const collectText = (node: unknown): string => drawnNodes(node)
  .filter(n => n.type === 'Text' || n.type === 'Heading' || n.type === 'Badge' || n.type === 'Callout' || n.type === 'Button')
  .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
  .join('\n')

const lineGroup = (count?: number) => ({
  type: 'Collapsible',
  label: count === undefined ? 'Línea de tiempo' : `Línea de tiempo · ${count}`
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// ── COVERAGE / INVARIANTS THAT SHOULD HOLD ───────────────────────────────────

test('linea.changed arriving mid-request triggers one follow-up fetch with fresh data', async () => {
  const first = deferred<Linea>()
  const firstStarted = deferred<void>()
  const fresh = cloneFixture()
  fresh.filas[0].trabajo!.duracion_s = 7200
  let callCount = 0
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => snapshotWith([]),
        linea: () => {
          callCount++
          if (callCount === 1) {
            firstStarted.resolve()
            return first.promise
          }
          return fresh
        }
      }
    })
  })
  try {
    const group = ui.find(lineGroup())
    let pending: Promise<unknown> | undefined
    if (group && group.props.open === false) {
      pending = ui.toggle(lineGroup())
    } else {
      pending = ui.post('linea.changed', { ok: true })
    }
    await firstStarted.promise
    assert.equal(callCount, 1)
    const c1 = ui.post('linea.changed', { ok: true })
    const c2 = ui.post('linea.changed', { ok: true })
    first.resolve(cloneFixture())
    await Promise.all([pending, c1, c2])
    await new Promise(r => setTimeout(r, 30))
    assert.equal(callCount, 2, 'coalesces multiple mid-flight events into one follow-up request')
    assert.match(collectText(ui.tree()), /2 h/)
  } finally {
    ui.unmount()
  }
})

test('folding and reopening mid-request re-fetches once the in-flight request completes', async () => {
  const first = deferred<Linea>()
  const firstStarted = deferred<void>()
  const fresh = cloneFixture()
  fresh.filas[0].trabajo!.duracion_s = 10800
  let callCount = 0
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => snapshotWith([]),
        linea: () => {
          callCount++
          if (callCount === 1) {
            firstStarted.resolve()
            return first.promise
          }
          return fresh
        }
      }
    })
  })
  try {
    const open = ui.find(lineGroup())
    let pending: Promise<unknown>
    if (open && open.props.open === false) {
      pending = ui.toggle(lineGroup())
    } else {
      pending = ui.post('linea.changed', { ok: true })
    }
    await firstStarted.promise
    // Fold then reopen while request 1 is in flight
    const fold = ui.toggle({ type: 'Collapsible', label: /Línea de tiempo/ })
    const reopen = ui.toggle({ type: 'Collapsible', label: /Línea de tiempo/ })
    first.resolve(cloneFixture())
    await Promise.all([pending, fold, reopen])
    await new Promise(r => setTimeout(r, 30))
    assert.equal(callCount, 2)
    assert.match(collectText(ui.tree()), /3 h/)
  } finally {
    ui.unmount()
  }
})

test('shares satisfies integer, non-zero positive and sum-100 invariants on 5000 generated inputs', () => {
  let seed = 0x12345678
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const pick = () => {
    const mode = Math.floor(rand() * 5)
    if (mode === 0) return 0
    if (mode === 1) return rand() * 0.01
    if (mode === 2) return Math.floor(rand() * 10)
    if (mode === 3) return Math.floor(rand() * 100_000)
    return rand() * 1e9
  }
  for (let i = 0; i < 5000; i++) {
    const tiempos = {
      trabajando_s: pick(),
      respuesta_s: pick(),
      quieto_s: pick(),
      sin_causa_s: pick()
    }
    const total = tiempos.trabajando_s + tiempos.respuesta_s + tiempos.quieto_s + tiempos.sin_causa_s
    const result = shares(tiempos)
    const vals = [tiempos.trabajando_s, tiempos.respuesta_s, tiempos.quieto_s, tiempos.sin_causa_s]
    if (total <= 0) {
      assert.deepEqual(result, [0, 0, 0, 0])
      continue
    }
    for (let k = 0; k < 4; k++) {
      assert.ok(Number.isInteger(result[k]), `case ${i}: non-integer ${result[k]}`)
      if (vals[k] > 0) assert.ok(result[k] >= 1, `case ${i}: positive input got 0 share`)
      else assert.equal(result[k], 0, `case ${i}: zero input got non-zero share`)
    }
    assert.equal(result[0] + result[1] + result[2] + result[3], 100, `case ${i}: sum != 100 (${result})`)
  }
})

test('very long job name, project name and agent title render cleanly without crashing', async () => {
  const longSegment = 'segmento-largo-'.repeat(15)
  const fila: LineaFila = {
    ...structuredClone(fixture.filas[0]),
    projectName: 'proyecto-' + 'x'.repeat(200),
    intent: `intent/${longSegment}/intent.md`,
    trabajo: {
      ...structuredClone(fixture.filas[0].trabajo!),
      intent: `intent/${longSegment}/intent.md`,
      agentes: [{
        ...structuredClone(fixture.filas[0].trabajo!.agentes[2]),
        titulo: 'T'.repeat(500)
      }]
    }
  }
  const ui = await mount(() => <LineDetail fila={fila} showProject />)
  try {
    const visible = collectText(ui.tree())
    assert.ok(visible.includes('proyecto-'))
    assert.ok(visible.includes('T'.repeat(20)))
  } finally {
    ui.unmount()
  }
})

