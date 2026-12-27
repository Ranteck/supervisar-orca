import { readFileSync } from 'node:fs'
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import { LineDetail, LineSection, setupLine, shares } from '../src/linea-panel'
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

const baseSnapshot = (): Snapshot => ({
  projects: [{
    id: 'proj-huerta',
    name: 'huerta',
    questions: [question],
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

const lineGroup = (count?: number) => ({
  type: 'Collapsible',
  label: count === undefined ? 'Línea de tiempo' : `Línea de tiempo · ${count}`
})

test('shares rounds tiny positive segments up to 1 and always sums to 100', () => {
  assert.deepEqual(shares({ trabajando_s: 2, respuesta_s: 0, quieto_s: 0, sin_causa_s: 998 }), [1, 0, 0, 99])
  const tiny = shares({ trabajando_s: 2, respuesta_s: 2, quieto_s: 2, sin_causa_s: 994 })
  assert.equal(tiny[0], 1)
  assert.equal(tiny[1], 1)
  assert.equal(tiny[2], 1)
  assert.equal(tiny.reduce((a, b) => a + b, 0), 100)

  const riego = shares(fixture.filas[0].trabajo!.tiempos)
  assert.deepEqual(riego, [42, 25, 8, 25])
  assert.equal(riego.reduce((a, b) => a + b, 0), 100)

  assert.deepEqual(shares({ trabajando_s: 0, respuesta_s: 0, quieto_s: 0, sin_causa_s: 0 }), [0, 0, 0, 0])
  assert.deepEqual(shares({ trabajando_s: 1, respuesta_s: 0, quieto_s: 0, sin_causa_s: 0 }), [100, 0, 0, 0])
})

test('starts folded without requesting linea, fetches when opened and refreshes on linea.changed', async () => {
  const data = cloneFixture()
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: baseSnapshot, linea: () => data } })
  })
  try {
    const collapsed = ui.find(lineGroup())
    assert.ok(collapsed)
    assert.equal(collapsed.props.open, false)
    assert.equal(ui.host.calls.filter(call => call.method === 'plugin.request' && (call.params as { name?: string }).name === 'linea').length, 0)

    await ui.post('linea.changed', { ok: true })
    assert.equal(ui.host.calls.filter(call => call.method === 'plugin.request' && (call.params as { name?: string }).name === 'linea').length, 0)

    await ui.toggle(lineGroup())
    assert.equal(ui.host.calls.filter(call => call.method === 'plugin.request' && (call.params as { name?: string }).name === 'linea').length, 1)
    assert.ok(ui.find(lineGroup(4)))

    await ui.post('linea.changed', { ok: true })
    assert.equal(ui.host.calls.filter(call => call.method === 'plugin.request' && (call.params as { name?: string }).name === 'linea').length, 2)

    await ui.toggle(lineGroup(4))
    await ui.post('linea.changed', { ok: true })
    assert.equal(ui.host.calls.filter(call => call.method === 'plugin.request' && (call.params as { name?: string }).name === 'linea').length, 2)
  } finally {
    ui.unmount()
  }
})

test('renders fixture rows with legend, bar borders, duration, phase or closed age, blocked time, cost, marks and calculation time', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: baseSnapshot, linea: cloneFixture } })
  })
  try {
    await ui.toggle(lineGroup())
    // Calculation time visible
    const calcTime = ui.findAll({ type: 'RelativeTime' }).find(node => node.props.at === Date.parse(fixture.calculado!))
    assert.ok(calcTime, 'shows calculation RelativeTime')
    assert.ok(ui.find({ type: 'Text', text: /Calculado/ }))

    // Legend labels above first row
    const nodes = drawnNodes(ui.tree())
    const legendIdx = nodes.findIndex(n => n.type === 'Text' && n.children?.includes('espera respuesta'))
    const lineList = nodes.find(n => n.type === 'List' && n.props?.label === 'Línea de tiempo')
    const lineNodes = drawnNodes(lineList)
    const firstRowIdx = nodes.findIndex(n => n.type === 'ListItem' && JSON.stringify(n).includes('implementación'))
    assert.ok(legendIdx !== -1 && firstRowIdx !== -1 && legendIdx < firstRowIdx)
    for (const label of ['trabajando', 'espera respuesta', 'quieto', 'sin causa']) {
      assert.ok(nodes.some(n => n.type === 'Text' && n.children?.includes(label)), label)
    }

    // Open row (run_riego)
    const riegoRow = ui.find({ type: 'ListItem', text: /riego.*6 h/ })
    assert.ok(riegoRow)
    assert.match(riegoRow.text, /6 h/)
    assert.match(riegoRow.text, /implementación/)
    assert.match(riegoRow.text, /bloqueado 2 h/)
    assert.match(riegoRow.text, /USD 3,55/)
    assert.match(riegoRow.text, /parcial/)
    assert.match(riegoRow.text, /2 repetidos · 1 sin entregar/)
    // Single project -> project name omitted from row
    assert.equal(riegoRow.text.includes('huerta'), false)

    // Closed row (run_semillas) shows "cerrado" and RelativeTime of cerrado
    const semillasRow = ui.find({ type: 'ListItem', text: /semillas/ })
    assert.ok(semillasRow)
    assert.match(semillasRow.text, /4 h/)
    assert.match(semillasRow.text, /cerrado/)
    assert.equal(semillasRow.text.includes('terminado'), false)
    assert.match(semillasRow.text, /bloqueado 30 min/)
    assert.match(semillasRow.text, /USD 2,10/)
    assert.equal(semillasRow.text.includes('repetido'), false)
    assert.equal(semillasRow.text.includes('sin entregar'), false)
    assert.ok(ui.findAll({ type: 'RelativeTime' }).some(node => node.props.at === Date.parse(fixture.filas[1].cerrado!)))

    // Row with null consumption (run_compost) shows "sin datos", never 0 for cost
    const compostRow = ui.find({ type: 'ListItem', text: /compost/ })
    assert.ok(compostRow)
    assert.match(compostRow.text, /10 min/)
    assert.match(compostRow.text, /intent/)
    assert.match(compostRow.text, /bloqueado 0 s/)
    assert.match(compostRow.text, /sin datos/)
    assert.equal(compostRow.text.includes('USD 0'), false)

    // Error row (run_poda)
    const podaRow = ui.find({ type: 'ListItem', text: /poda/ })
    assert.ok(podaRow)
    assert.match(podaRow.text, /No se pudo calcular este trabajo/)
    assert.equal(podaRow.disabled, true)

    // Bar segments use tone background AND tone border
    const barBoxes = lineNodes.filter(n => n.type === 'Box' && typeof n.props?.width === 'string' && n.props.width.endsWith('%') && n.props.background !== undefined)
    assert.ok(barBoxes.some(b => b.props?.background === 'success' && b.props?.border === 'success'))
    assert.ok(barBoxes.some(b => b.props?.background === 'warning' && b.props?.border === 'warning'))
    assert.ok(barBoxes.some(b => b.props?.background === 'danger' && b.props?.border === 'danger'))
    assert.ok(barBoxes.some(b => b.props?.background === 'muted' && b.props?.border === true))

    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
  }
})

test('shows "calculando" when calculado is null with no rows and no error, and empty text once calculated', async () => {
  let state: Linea = { filas: [], calculado: null }
  const ui = await mount({ default: () => <LineSection />, setup: setupLine }, {
    host: mockHost({ requests: { linea: () => state } })
  })
  try {
    await ui.toggle(lineGroup())
    assert.ok(ui.find({ type: 'Spinner', label: /Calculando/ }))
    assert.equal(ui.find({ type: 'Text', text: /No hay trabajos/ }), null)

    state = { filas: [], calculado: '2026-03-10T18:00:00Z' }
    await ui.post('linea.changed', { ok: true })
    assert.equal(ui.find({ type: 'Spinner' }), null)
    assert.ok(ui.find({ type: 'Text', text: /No hay trabajos/ }))
  } finally {
    ui.unmount()
  }
})

test('omits bar when duracion_s is 0 and shows project name only when there are multiple projects', async () => {
  const zeroRow: LineaFila = {
    ...fixture.filas[3],
    project: 'proj-huerta',
    projectName: 'huerta',
    run: 'run_cero',
    intent: 'intent/cero/intent.md',
    trabajo: {
      ...fixture.filas[3].trabajo!,
      run: 'run_cero',
      intent: 'intent/cero/intent.md',
      duracion_s: 0,
      tiempos: { trabajando_s: 0, respuesta_s: 0, quieto_s: 0, sin_causa_s: 0, aproximado: false }
    }
  }
  const secondProjectRow: LineaFila = {
    ...fixture.filas[1],
    project: 'proj-taller',
    projectName: 'taller',
    run: 'run_banco',
    intent: 'intent/cero/intent.md'
  }
  const data: Linea = { filas: [zeroRow, secondProjectRow], calculado: '2026-03-10T18:00:00Z' }
  const ui = await mount({ default: () => <LineSection />, setup: setupLine }, {
    host: mockHost({ requests: { linea: () => data } })
  })
  try {
    await ui.toggle(lineGroup())
    const rows = ui.findAll({ type: 'ListItem', text: /cero/ })
    assert.equal(rows.length, 2)
    assert.match(rows[0].text, /huerta/)
    assert.match(rows[1].text, /taller/)
    // No bar segments drawn for zero duration (only run_banco has a bar: 3 positive segments)
    const barBoxes = drawnNodes(ui.tree()).filter(n => n.type === 'Box' && typeof n.props?.width === 'string' && n.props.width.endsWith('%') && n.props.background !== undefined)
    assert.equal(barBoxes.length, 3)
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
  }
})

test('row with error and cached trabajo shows both the job data and the error', async () => {
  const cachedWithError: LineaFila = {
    ...fixture.filas[0],
    error: 'El cálculo tardó demasiado y se canceló.'
  }
  const ui = await mount({ default: () => <LineSection />, setup: setupLine }, {
    host: mockHost({ requests: { linea: () => ({ filas: [cachedWithError], calculado: fixture.calculado }) } })
  })
  try {
    await ui.toggle(lineGroup())
    const row = ui.find({ type: 'ListItem', text: /riego/ })
    assert.ok(row)
    assert.equal(row.disabled, false)
    assert.match(row.text, /6 h/)
    assert.match(row.text, /USD 3,55/)
    assert.match(row.text, /El cálculo tardó demasiado y se canceló\./)
  } finally {
    ui.unmount()
  }
})

test('detail shows four times, tokens with cache separate, cost, phases, agents, labels, marks and no action buttons', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: baseSnapshot, linea: cloneFixture } })
  })
  try {
    await ui.toggle(lineGroup())
    await ui.press({ type: 'ListItem', text: /riego.*6 h/ })

    // Back button only — no button that acts on a job
    const buttons = ui.findAll({ type: 'Button' })
    assert.equal(buttons.length, 1)
    assert.match(buttons[0].text, /Volver/)
    assert.equal(ui.findAll({ type: 'IconButton' }).length, 0)

    const allText = drawnNodes(ui.tree())
      .filter(n => n.type === 'Text' || n.type === 'Heading' || n.type === 'Badge')
      .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
      .join('\n')

    // Four times
    assert.match(allText, /Trabajando/)
    assert.match(allText, /2 h 30 min/)
    assert.match(allText, /Espera respuesta/)
    assert.match(allText, /1 h 30 min/)
    assert.match(allText, /Quieto/)
    assert.match(allText, /30 min/)
    assert.match(allText, /Sin causa/)
    // Approximate time flag
    assert.match(allText, /aproximada/)
    // Tokens with cache separate and partial cost
    assert.match(allText, /78,1 mil \(761 mil de caché\)/)
    assert.match(allText, /USD 3,55 · parcial/)

    // Phases
    assert.match(allText, /intent/)
    assert.match(allText, /spec/)
    assert.match(allText, /plan/)
    assert.match(allText, /implementación/)
    assert.match(allText, /10 mar/)

    // Agents: roles, special labels, marks and sin datos
    assert.match(allText, /Orquestador · última sesión/)
    assert.match(allText, /entre altas/)
    assert.match(allText, /Consulta · sesión entera/)
    assert.match(allText, /válvulas por zona/)
    assert.match(allText, /arreglo del calendario/)
    assert.match(allText, /concilio del plan/)
    assert.match(allText, /sin datos/)

    // Badges for marks
    assert.equal(ui.findAll({ type: 'Badge', text: 'Sin entregar' }).length, 1)
    assert.equal(ui.findAll({ type: 'Badge', text: 'Repetido' }).length, 2)

    // sin_entregar agent does NOT repeat its state in words outside the badge
    const sensorItem = ui.find({ type: 'ListItem', text: /sensor de humedad/ })
    assert.ok(sensorItem)
    const sensorNode = drawnNodes(ui.tree()).find(n =>
      n.type === 'ListItem' && JSON.stringify(n).includes('sensor de humedad')
    )
    const nonBadgeSensorText = drawnNodes(sensorNode)
      .filter(n => n.type === 'Text')
      .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
      .join(' ')
    assert.equal(/sin[ _]entregar/i.test(nonBadgeSensorText), false)

    // Back returns to main panel with Línea de tiempo still open
    await ui.press({ type: 'Button', text: /Volver/ })
    assert.ok(ui.find(lineGroup(4)))
    assert.equal(ui.find(lineGroup(4))?.props.open, true)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
  }
})

test('LineDetail renders standalone with all-null consumo and null phase duration as sin datos', async () => {
  const ui = await mount(() => <LineDetail fila={fixture.filas[3]} />)
  try {
    const text = drawnNodes(ui.tree())
      .filter(n => n.type === 'Text' || n.type === 'Heading')
      .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
      .join('\n')
    assert.match(text, /compost/)
    assert.match(text, /sin datos/)
    assert.equal(text.includes('USD 0'), false)
    assert.equal(text.includes('0 tokens'), false)
    assert.equal(ui.findAll({ type: 'Button' }).filter(b => !/Volver/.test(b.text)).length, 0)
  } finally {
    ui.unmount()
  }
})

test('LineDetail treats partial null token sum as sin datos, never 0', async () => {
  const partialTokens: LineaFila = {
    ...fixture.filas[1],
    trabajo: {
      ...fixture.filas[1].trabajo!,
      consumo: { entrada: 1000, cache: 500, salida: null, costo_usd: null, parcial: true }
    }
  }
  const ui = await mount(() => <LineDetail fila={partialTokens} />)
  try {
    const text = drawnNodes(ui.tree())
      .filter(n => n.type === 'Text')
      .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
      .join('\n')
    assert.match(text, /sin datos \(500 de caché\)/)
    assert.equal(/\b1 mil\b/.test(text), false)
  } finally {
    ui.unmount()
  }
})

test('timeline errors leave questions and project groups untouched', async () => {
  const withRowError = await mount(panel, {
    host: mockHost({ requests: { pendientes: baseSnapshot, linea: cloneFixture } })
  })
  try {
    await withRowError.toggle(lineGroup())
    assert.ok(withRowError.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.ok(withRowError.find({ type: 'Heading', text: 'huerta · 1' }))
    assert.ok(withRowError.find({ type: 'ListItem', text: /¿Aprobamos el riego\?/ }))
    assert.ok(withRowError.find({ type: 'ListItem', text: /poda/ }))
  } finally {
    withRowError.unmount()
  }

  const withRequestError = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: baseSnapshot,
        linea: () => { throw hostError('action_failed', 'worker caído') }
      }
    })
  })
  try {
    await withRequestError.toggle(lineGroup())
    assert.ok(withRequestError.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.ok(withRequestError.find({ type: 'Heading', text: 'huerta · 1' }))
    assert.ok(withRequestError.find({ type: 'ListItem', text: /¿Aprobamos el riego\?/ }))
    assert.ok(withRequestError.find({ type: 'Callout', text: /worker caído/ }))
    assert.equal(withRequestError.find({ type: 'Callout', label: 'No se pudo actualizar' }), null)
  } finally {
    withRequestError.unmount()
  }
})

const mountSection = (data: () => Linea) => mount({ default: () => <LineSection />, setup: setupLine }, {
  host: mockHost({ requests: { linea: data } })
})
const textsOf = (tree: unknown) => drawnNodes(tree)
  .filter(n => n.type === 'Text' || n.type === 'Heading' || n.type === 'Badge')
  .map(n => (n.children ?? []).filter(c => typeof c === 'string').join(''))
const openRow = (): LineaFila => structuredClone(fixture.filas[0])

test('a read error without rows shows only the warning, with the sentence once as its title', async () => {
  const sentence = 'No se pudieron leer los proyectos de Orca.'
  const ui = await mountSection(() => ({ filas: [], calculado: '2026-03-10T18:00:00Z', error: sentence }))
  try {
    await ui.toggle(lineGroup())
    assert.ok(ui.find(lineGroup()), 'title carries no count')
    const callout = ui.find({ type: 'Callout' })
    assert.equal(callout?.props.title, sentence)
    assert.deepEqual(drawnNodes(ui.tree()).find(n => n.type === 'Callout')?.children ?? [], [])
    assert.equal(ui.find({ type: 'Text', text: /Calculado|No hay trabajos/ }), null)
  } finally {
    ui.unmount()
  }
})

test('a read error with rows keeps the count, the rows and the calculation time', async () => {
  const data: Linea = { ...cloneFixture(), error: 'No se pudo leer la línea de tiempo de: taller.' }
  const ui = await mountSection(() => data)
  try {
    await ui.toggle(lineGroup())
    assert.ok(ui.find(lineGroup(4)))
    assert.ok(ui.find({ type: 'ListItem', text: /riego/ }))
    assert.ok(ui.find({ type: 'Text', text: /Calculado/ }))
  } finally {
    ui.unmount()
  }
})

test('a failed request over earlier rows says they are the last reading', async () => {
  let fail = false
  const ui = await mountSection(() => {
    if (fail) throw hostError('action_failed', 'worker caído')
    return cloneFixture()
  })
  try {
    await ui.toggle(lineGroup())
    assert.equal(ui.find({ type: 'Text', text: /Mostrando la última lectura/ }), null)
    fail = true
    await ui.post('linea.changed', { ok: false })
    assert.ok(ui.find({ type: 'Text', text: 'Mostrando la última lectura.' }))
    assert.ok(ui.find({ type: 'ListItem', text: /riego/ }))
  } finally {
    ui.unmount()
  }
})

test('blocked time, agent titles and rows without data are never truncated; a row that opens keeps its name truncated', async () => {
  const ui = await mountSection(cloneFixture)
  try {
    await ui.toggle(lineGroup())
    const texts = drawnNodes(ui.tree()).filter(n => n.type === 'Text')
    const having = (part: string) => texts.filter(n => JSON.stringify(n.children).includes(part))
    assert.ok(having('bloqueado').length > 0)
    assert.ok(having('bloqueado').every(n => !n.props?.truncate))
    assert.ok(having('poda').every(n => !n.props?.truncate))
    assert.ok(having('riego').every(n => n.props?.truncate))
  } finally {
    ui.unmount()
  }
  const detail = await mount(() => <LineDetail fila={openRow()} />)
  try {
    const title = drawnNodes(detail.tree()).find(n => n.type === 'Text' && JSON.stringify(n.children).includes('sensor de humedad'))
    assert.ok(title)
    assert.ok(!title.props?.truncate)
  } finally {
    detail.unmount()
  }
})

test('detail marks the working time as approximate, not the total, under a level 1 heading', async () => {
  const ui = await mount(() => <LineDetail fila={openRow()} />)
  try {
    const texts = textsOf(ui.tree())
    assert.ok(texts.includes('2 h 30 min · aproximada'), texts.join('\n'))
    const summary = drawnNodes(ui.tree()).find(n => n.type === 'Text' && JSON.stringify(n.children).includes('calculado'))
    assert.ok(summary)
    assert.equal(JSON.stringify(summary.children).includes('aproximada'), false)
    assert.equal(ui.find({ type: 'Heading', text: 'riego' })?.props.level, 1)
    assert.equal(ui.find({ type: 'Heading', text: 'Fases' })?.props.level, 2)
    assert.equal(ui.find({ type: 'Heading', text: /Agentes/ })?.props.level, 2)
  } finally {
    ui.unmount()
  }
})

test('a null cost says sin datos, and parcial marks only the token totals', async () => {
  const fila = openRow()
  fila.trabajo!.consumo = { entrada: 1000, cache: 0, salida: 0, costo_usd: null, parcial: true }
  fila.trabajo!.agentes = [{ ...fila.trabajo!.agentes[0], consumo: { ...fila.trabajo!.consumo } }]
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    const texts = textsOf(ui.tree())
    assert.ok(texts.includes('sin datos'))
    assert.ok(texts.includes('1 mil (0 de caché) · parcial'), texts.join('\n'))
    assert.ok(texts.includes('1 mil · parcial · sin datos'), texts.join('\n'))
    assert.equal(texts.some(text => /sin datos\)? · parcial/.test(text)), false)
  } finally {
    ui.unmount()
  }
})

test('phases pending or not applicable show no duration; accepted or current ones without it say sin datos', async () => {
  const fila = openRow()
  fila.trabajo!.fases = [
    { fase: 'intent', estado: 'aceptada', fecha: null, duracion_s: null },
    { fase: 'spec', estado: 'en curso', fecha: null, duracion_s: null },
    { fase: 'plan', estado: 'pendiente', fecha: null, duracion_s: null },
    { fase: 'implementación', estado: 'no aplica', fecha: null, duracion_s: null }
  ]
  fila.trabajo!.agentes = []
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    assert.equal(textsOf(ui.tree()).filter(text => text === 'sin datos').length, 2)
  } finally {
    ui.unmount()
  }
})

test('rounding moves to the next unit: 59.6 s is 1 min and 999500 tokens is 1 M', async () => {
  const fila = openRow()
  fila.trabajo!.duracion_s = 59.6
  fila.trabajo!.consumo = { entrada: 999_500, cache: 0, salida: 0, costo_usd: 1, parcial: false }
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    const all = textsOf(ui.tree()).join('\n')
    assert.match(all, /1 min/)
    assert.match(all, /^1 M \(/m)
  } finally {
    ui.unmount()
  }
})

test('a row error is a warning when the row keeps its job and danger when it has none', async () => {
  const kept: LineaFila = { ...openRow(), error: 'viejo' }
  const bare: LineaFila = { ...structuredClone(fixture.filas[2]), error: 'sin nada' }
  const ui = await mountSection(() => ({ filas: [kept, bare], calculado: fixture.calculado }))
  try {
    await ui.toggle(lineGroup())
    assert.equal(ui.find({ type: 'Text', text: 'viejo' })?.props.tone, 'warning')
    assert.equal(ui.find({ type: 'Text', text: 'sin nada' })?.props.tone, 'danger')
  } finally {
    ui.unmount()
  }
})

test('an empty title counts as no title', async () => {
  const fila = openRow()
  fila.trabajo!.agentes = fila.trabajo!.agentes.map(agente => ({ ...agente, titulo: '' }))
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    const texts = textsOf(ui.tree())
    assert.ok(texts.includes('Orquestador · última sesión'), texts.join('\n'))
    assert.ok(texts.includes('Worker'))
    assert.equal(texts.some(text => text.startsWith('worker · ')), false)
  } finally {
    ui.unmount()
  }
})

test('detail shows the header counter next to Volver and follows the questions', async () => {
  let questions = [] as (typeof question)[]
  const snapshot = () => ({ ...baseSnapshot(), projects: [{ ...baseSnapshot().projects[0], questions }] })
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: snapshot, linea: cloneFixture } })
  })
  try {
    await ui.toggle(lineGroup())
    await ui.press({ type: 'ListItem', text: /riego/ })
    assert.equal(ui.find({ type: 'Text', text: /Te necesita/ }), null)

    questions = [question]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'Text', text: 'Te necesita 1' })?.props.tone, 'warning')

    questions = [question, { ...question, msg_id: 'msg_q2' }]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Te necesitan 2' }))
  } finally {
    if (ui.find({ type: 'Button', text: /Volver/ })) await ui.press({ type: 'Button', text: /Volver/ })
    ui.unmount()
  }
})

test('long names and titles, two projects and both badges draw without warnings or errors', async () => {
  const long = openRow()
  long.projectName = 'proyecto-' + 'x'.repeat(120)
  long.intent = `intent/${'segmento-largo-'.repeat(10)}/intent.md`
  long.trabajo!.agentes = [{ ...long.trabajo!.agentes[2], titulo: 'T'.repeat(500), marcas: ['repetido', 'sin_entregar'] }]
  const other: LineaFila = { ...structuredClone(fixture.filas[1]), project: 'proj-taller', projectName: 'taller' }
  const section = await mountSection(() => ({ filas: [long, other], calculado: fixture.calculado }))
  try {
    await section.toggle(lineGroup())
    assert.ok(section.find({ type: 'ListItem', text: /proyecto-xxx/ }))
    assert.deepEqual(section.warnings, [])
    assert.deepEqual(section.errors, [])
  } finally {
    section.unmount()
  }
  const detail = await mount(() => <LineDetail fila={long} showProject />)
  try {
    assert.ok(detail.find({ type: 'Badge', text: 'Repetido' }))
    assert.ok(detail.find({ type: 'Badge', text: 'Sin entregar' }))
    assert.deepEqual(detail.warnings, [])
    assert.deepEqual(detail.errors, [])
  } finally {
    detail.unmount()
  }
})

const oneAgent = (consumo: NonNullable<LineaFila['trabajo']>['consumo']): LineaFila => {
  const fila = openRow()
  fila.trabajo!.consumo = { ...consumo }
  fila.trabajo!.agentes = [{ ...fila.trabajo!.agentes[2], consumo: { ...consumo } }]
  return fila
}
const detailTexts = async (fila: LineaFila) => {
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    return textsOf(ui.tree())
  } finally {
    ui.unmount()
  }
}

test('an incomplete token total says parcial, once per line, and sin datos never does', async () => {
  const withNumbers = await detailTexts(oneAgent({ entrada: 600, cache: 0, salida: 400, costo_usd: null, parcial: true }))
  assert.ok(withNumbers.includes('1 mil (0 de caché) · parcial'), withNumbers.join('\n'))
  assert.ok(withNumbers.includes('1 mil · parcial · sin datos'), withNumbers.join('\n'))

  const priced = await detailTexts(oneAgent({ entrada: 600, cache: null, salida: 400, costo_usd: 1, parcial: true }))
  assert.ok(priced.includes('1 mil · parcial (caché: sin datos)'), priced.join('\n'))
  assert.ok(priced.includes('1 mil · USD 1,00 · parcial'), priced.join('\n'))

  const nothing = await detailTexts(oneAgent({ entrada: null, cache: null, salida: null, costo_usd: null, parcial: true }))
  assert.equal(nothing.some(text => text.includes('parcial')), false, nothing.join('\n'))

  const complete = await detailTexts(oneAgent({ entrada: 600, cache: 0, salida: 400, costo_usd: 1, parcial: false }))
  assert.equal(complete.some(text => text.includes('parcial')), false)
})

const lostWorkers = 'Orca ya no guarda los workers de este trabajo.'

test('an incomplete job says so in warning, in its row and above the agents, without the mark counters', async () => {
  const fila = openRow()
  fila.trabajo!.incompleto = true
  const section = await mountSection(() => ({ filas: [fila], calculado: fixture.calculado }))
  try {
    await section.toggle(lineGroup())
    assert.equal(section.find({ type: 'Text', text: lostWorkers })?.props.tone, 'warning')
    assert.equal(textsOf(section.tree()).some(text => /repetido|sin entregar/.test(text)), false)
  } finally {
    section.unmount()
  }
  const detail = await mount(() => <LineDetail fila={fila} />)
  try {
    assert.equal(detail.find({ type: 'Text', text: lostWorkers })?.props.tone, 'warning')
    const nodes = drawnNodes(detail.tree())
    const notice = nodes.findIndex(n => n.type === 'Text' && n.children?.includes(lostWorkers))
    const list = nodes.findIndex(n => n.type === 'List' && n.props?.label === 'Agentes')
    assert.ok(notice !== -1 && notice < list)
    assert.equal(textsOf(detail.tree()).some(text => /\d (repetidos?|sin entregar)/.test(text)), false)
  } finally {
    detail.unmount()
  }
  const complete = await detailTexts(openRow())
  assert.equal(complete.includes(lostWorkers), false)
})

test('sesión entera goes only with an untitled consultation', async () => {
  const fila = openRow()
  const consulta = fila.trabajo!.agentes[6]
  fila.trabajo!.agentes = [{ ...consulta, titulo: 'consulta del caudal' }, { ...consulta, id: 'z2', titulo: null }]
  const texts = await detailTexts(fila)
  assert.ok(texts.includes('consulta del caudal'), texts.join('\n'))
  assert.ok(texts.includes('Consulta · sesión entera'))
  assert.equal(texts.filter(text => text.includes('sesión entera')).length, 1)
})

test('the detail of a row kept from an earlier round says it is the last reading', async () => {
  const message = 'Datos de la última lectura buena.'
  const texts = await detailTexts({ ...openRow(), error: message })
  assert.ok(texts.includes(message), texts.join('\n'))
})

test('each of the four times sits in the row of its own label', async () => {
  const fila = openRow()
  fila.trabajo!.tiempos = { trabajando_s: 3600, respuesta_s: 120, quieto_s: 180, sin_causa_s: 240, aproximado: false }
  const ui = await mount(() => <LineDetail fila={fila} />)
  try {
    const rows = drawnNodes(ui.tree()).filter(n => n.type === 'Box').map(n => textsOf(n))
    for (const [label, value] of [['Trabajando', '1 h'], ['Espera respuesta', '2 min'], ['Quieto', '3 min'], ['Sin causa', '4 min']]) {
      assert.ok(rows.some(texts => texts.length === 2 && texts[0] === label && texts[1] === value), label)
    }
  } finally {
    ui.unmount()
  }
})

test('REQ-10: the calculation times mount again when their hour changes', async () => {
  const keyed = (tree: unknown, iso: string) => {
    const node = drawnNodes(tree).find(n => n.type === 'RelativeTime' && n.props?.at === Date.parse(iso))
    assert.equal(String(node?.key), String(Date.parse(iso)))
  }
  const section = await mountSection(() => ({ filas: [openRow()], calculado: fixture.calculado }))
  try {
    await section.toggle(lineGroup())
    keyed(section.tree(), fixture.calculado!)
  } finally { section.unmount() }
  const detail = await mount(() => <LineDetail fila={openRow()} />)
  try {
    keyed(detail.tree(), openRow().trabajo!.calculado)
  } finally { detail.unmount() }
})
