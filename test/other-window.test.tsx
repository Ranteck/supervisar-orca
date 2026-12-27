import './isolated-orca.fixture.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, mock } from 'node:test'
import { set } from 'orca'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as panel from '../src/panel'
import type { ProjectView } from '../src/protocol'
import { until } from '../src/wait'
import * as main from '../src/worker'
import { mountStarted } from './started.fixture.ts'

const HINT = { type: 'Text', text: 'Si no ves la pestaña acá y tenés otra ventana de Orca, buscala ahí.' }
const since = '2020-01-01T00:00:00Z'
const asks = { terminal: 'term_asks', name: 'orq-exportar', kind: 'sin_mandar' as const, since }
const permit = { terminal: 'term_permit', name: 'orq-importar', kind: 'permiso' as const, since }
const askRow = { type: 'ListItem', text: /Te preguntó algo sin mandarlo/ }
const permitRow = { type: 'ListItem', text: /Frenada por un permiso/ }
const question = {
  msg_id: 'msg_one', question: '¿Seguimos?', orchestrator: 'orq-importar', created_at: since,
  options: [], options_text: '', recommended: null, context: '', summary: '', terminal: 'term_detail'
}
const project: ProjectView = { id: 'alpha', name: 'alpha', questions: [question], conflicts: [], caidos: [], suspendidos: [], avisos_pestana: [asks, permit] }
const pendientes = () => ({ incomplete: false, complete: true, projects: [project] })

// The panel's pauses run by hand, so a loaded machine cannot leave its wait unfinished. One step
// ends one pause, however long; PAST_WAIT steps outlast its 50.
const PAST_WAIT = 60
async function pauses(ui: Ui, count: number) {
  for (let step = 0; step < count; step++) {
    mock.timers.tick(1000)
    await ui.settled()
  }
}
// Real time, for a moment when a request is still out and ui.settled() would wait for it.
const realTimeout = setTimeout
const sleep = (ms: number) => new Promise<void>(resolve => realTimeout(resolve, ms))
beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }))
afterEach(() => mock.timers.reset())
// What Orca does to a workspace atom when this window changes project: the stored value, or the initial one.
const switchProject = (stored: object | null = null) => set(panel.windowMark, stored)

type Ui = Awaited<ReturnType<typeof mount>>

async function open(focus: () => { focused: boolean }, persisted?: Parameters<typeof mount>[1]) {
  return mount(panel, { ...persisted, host: mockHost({ requests: { pendientes, 'ir-a-pestana': focus } }) })
}

async function hinted(ui: Ui) {
  await pauses(ui, PAST_WAIT)
  assert.ok(ui.find(HINT))
}

// The panel only learns whether its own window changed project: the tab's window decides that.
for (const [panelWindow, tabWindow, follows, stored] of [
  ['main', 'main', true, null],
  ['main', 'secondary', false, null],
  ['secondary', 'main', false, null],
  ['secondary', 'secondary', true, {}]
] as const) {
  test(`panel in the ${panelWindow} window, tab in the ${tabWindow}: ${follows ? 'silent' : 'says to look in the other'}`, async () => {
    const ui = await open(() => {
      if (follows) setTimeout(() => switchProject(stored), 300)
      return { focused: true }
    })
    try {
      await ui.press(askRow)
      assert.equal(ui.find(HINT), null)
      await pauses(ui, 7)
      assert.equal(ui.find(HINT), null, 'never while the window may still follow')
      if (!follows) {
        await hinted(ui)
        assert.equal(ui.findAll(HINT).length, 1)
      }
      assert.deepEqual(ui.warnings, [])
      assert.deepEqual(ui.errors, [])
    } finally { ui.unmount() }
  })
}

for (const [name, focus] of [
  ['focused: false', () => ({ focused: false })],
  ['a failed call', () => { throw new Error('boom') }]
] as const) {
  test(`${name} keeps the error of today and never the hint`, async () => {
    const ui = await open(focus)
    try {
      await ui.press(askRow)
      assert.ok(ui.find({ type: 'Text', text: name === 'a failed call' ? 'boom' : 'No se pudo enfocar la pestaña.' }))
      await pauses(ui, PAST_WAIT)
      assert.equal(ui.find(HINT), null)
      assert.equal(ui.persisted.workspace.windowMark ?? null, null)
    } finally { ui.unmount() }
  })
}

test('a second jump in the middle leaves only its own row with the hint', async () => {
  const ui = await open(() => ({ focused: true }))
  try {
    await ui.press(askRow)
    await pauses(ui, 3)
    await ui.press(permitRow)
    await hinted(ui)
    assert.equal(ui.findAll(HINT).length, 1)
    assert.ok(ui.find(permitRow)!.text.includes(HINT.text))
    assert.ok(!ui.find(askRow)!.text.includes(HINT.text))
  } finally { ui.unmount() }
})

test('opening a question in the middle shows nothing, then or on the way back', async () => {
  const ui = await open(() => ({ focused: true }))
  try {
    await ui.press(askRow)
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await pauses(ui, PAST_WAIT)
    assert.equal(ui.find(HINT), null)
    await ui.press({ type: 'Button', text: '← Pendientes' })
    assert.equal(ui.find(HINT), null)
  } finally { ui.unmount() }
})

test('the button in a question says it too', async () => {
  const ui = await open(() => ({ focused: true }))
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.press({ type: 'Button', text: 'Ir a la pestaña' })
    await hinted(ui)
  } finally { ui.unmount() }
})

test('the hint leaves with the next project change and never comes back from storage', async () => {
  const ui = await open(() => ({ focused: true }))
  let stored: Record<string, unknown>
  try {
    await ui.press(askRow)
    await hinted(ui)
    stored = ui.persisted.workspace
    // Nothing about the jump reaches the disk.
    assert.deepEqual(stored.windowMark ?? {}, {})
    switchProject()
    await ui.settled()
    assert.equal(ui.find(HINT), null)
    switchProject(stored.windowMark as object)
    await ui.settled()
    assert.equal(ui.find(HINT), null, 'back on the first project')
  } finally { ui.unmount() }
  const reloaded = await open(() => ({ focused: true }), { persisted: { workspace: stored } })
  try {
    await pauses(reloaded, 1)
    assert.equal(reloaded.find(HINT), null)
  } finally { reloaded.unmount() }
})

test('a second tap once the window has followed says nothing: it is already on that project', async () => {
  let switching = true
  const ui = await open(() => {
    if (switching) setTimeout(() => switchProject(), 100)
    switching = false
    return { focused: true }
  })
  try {
    await ui.press(askRow)
    await pauses(ui, 4)
    await ui.press(askRow)
    await pauses(ui, PAST_WAIT)
    assert.equal(ui.find(HINT), null)
    // Once the window leaves that project the panel no longer knows.
    switchProject()
    await ui.press(askRow)
    await hinted(ui)
  } finally { ui.unmount() }
})

test('the sin_mandar row reaches terminal.focus through the worker and says it', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-window-state-'))
  const focused: unknown[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: { 'terminal.focus': (params: unknown) => { focused.push(params); return { focused: true } } }
  })
  const worker = await mountStarted(
    { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, undefined, stateDir) }, { host })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes, 'ir-a-pestana': input => worker.request('ir-a-pestana', input)
  } }) })
  try {
    await ui.press(askRow)
    await hinted(ui)
    assert.deepEqual(focused, [{ terminalId: 'term_asks' }])
    assert.ok(ui.find(askRow)!.text.includes(HINT.text))
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
    await worker.deactivate()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a jump that works clears the sent notice error at once, not after the wait', async () => {
  let focused = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes, responder: () => ({ ok: true }), 'ir-a-pestana': () => ({ focused })
  } }) })
  const jump = { type: 'IconButton', label: 'Ir a la pestaña contestada' }
  const failure = { type: 'Callout', text: /No se pudo enfocar la pestaña/ }
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'sí')
    await ui.press({ type: 'Button', text: 'Enviar' })
    await ui.press(jump)
    await pauses(ui, 1)
    assert.ok(ui.find(failure))
    focused = true
    await ui.press(jump)
    await pauses(ui, 1)
    assert.equal(ui.find(failure), null)
    await hinted(ui)
  } finally { ui.unmount() }
})

const reload = { type: 'IconButton', label: 'Actualizar' }
const tabButton = { type: 'Button', text: 'Ir a la pestaña' }
const answer = { type: 'Input', label: 'Respuesta' }

// The panel over one project whose reading the test can change between refreshes.
async function live(patch: () => Partial<ProjectView>, requests: Record<string, unknown> = {}) {
  return mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...project, questions: [], avisos_pestana: [], ...patch() }] }),
    'ir-a-pestana': () => ({ focused: true }),
    ...requests
  } as never }) })
}

async function reread(ui: Ui) {
  await ui.press(reload)
  await pauses(ui, 2)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

for (const [name, tapToLeave] of [['after the hint showed', PAST_WAIT], ['during the wait', 3]] as const) {
  test(`a tab notice that left ${name} comes back without the hint of the old tap`, async () => {
    let notices = [permit]
    const ui = await live(() => ({ avisos_pestana: notices }))
    try {
      await ui.press(permitRow)
      if (tapToLeave === PAST_WAIT) await hinted(ui)
      else await pauses(ui, tapToLeave)
      notices = []
      await reread(ui)
      assert.equal(ui.find(permitRow), null)
      notices = [{ ...permit, since: '2020-01-02T00:00:00Z' }]
      await reread(ui)
      assert.ok(ui.find(permitRow))
      await pauses(ui, PAST_WAIT)
      assert.equal(ui.find(HINT), null, 'nobody tapped the new notice')
    } finally { ui.unmount() }
  })
}

// REQ-6: the hint belongs to the cartel that was tapped, and another `since` is another cartel.
test('a reading with another cartel on the tapped tab drops the hint', async () => {
  let notices = [permit]
  const ui = await live(() => ({ avisos_pestana: notices }))
  try {
    await ui.press(permitRow)
    await hinted(ui)
    notices = [{ ...permit, since: '2020-01-02T00:00:00Z' }]
    await reread(ui)
    assert.ok(ui.find(permitRow))
    assert.equal(ui.find(HINT), null)
  } finally { ui.unmount() }
})

const emptyState = (ui: Ui) => ui.find({ type: 'EmptyState' })?.label

for (const [name, after] of [
  ['the tab is unblocked', []],
  ['the notice comes back', [permit]],
  ['another cartel shows up', [{ ...permit, since: '2020-01-02T00:00:00Z', tocado: true as const }]]
] as const) {
  test(`REQ-6: without its row the hint sits above the groups, and leaves when ${name}`, async () => {
    let notices: ProjectView['avisos_pestana'] = [permit]
    const ui = await live(() => ({ avisos_pestana: notices }))
    try {
      await ui.press(permitRow)
      notices = [{ ...permit, tocado: true }]
      await reread(ui)
      assert.equal(ui.find(permitRow), null)
      assert.equal(emptyState(ui), 'Nadie te necesita')
      await hinted(ui)
      assert.equal(ui.findAll(HINT).length, 1)
      assert.notEqual(emptyState(ui), 'Nadie te necesita')
      notices = [...after]
      await reread(ui)
      assert.equal(ui.find(HINT), null)
    } finally { ui.unmount() }
  })
}

test('REQ-6: the hint above the groups stays with other rows listed', async () => {
  let notices: ProjectView['avisos_pestana'] = [asks, permit]
  const ui = await live(() => ({ avisos_pestana: notices }))
  try {
    await ui.press(permitRow)
    notices = [asks, { ...permit, tocado: true }]
    await reread(ui)
    await hinted(ui)
    assert.equal(ui.find(permitRow), null)
    assert.equal(ui.findAll(HINT).length, 1)
    assert.ok(!ui.find(askRow)!.text.includes(HINT.text))
  } finally { ui.unmount() }
})

test('REQ-6: a failed reading brings the notice back without the hint', async () => {
  let fail = false
  let notices: ProjectView['avisos_pestana'] = [permit]
  const ui = await live(() => {
    if (fail) throw new Error('sin lectura')
    return { avisos_pestana: notices }
  })
  try {
    await ui.press(permitRow)
    notices = [{ ...permit, tocado: true }]
    await reread(ui)
    await hinted(ui)
    fail = true
    await reread(ui)
    assert.ok(ui.find(permitRow))
    assert.equal(ui.find(HINT), null)
  } finally { ui.unmount() }
})

test('the hint inside a row is xs, like the rest of the row', async () => {
  const ui = await live(() => ({ avisos_pestana: [permit] }))
  try {
    await ui.press(permitRow)
    await hinted(ui)
    assert.equal(ui.find(HINT)!.props.size, 'xs')
  } finally { ui.unmount() }
})

test('the real ui.hydrate of a project change silences the hint; a hydrate without workspace does not', async () => {
  const ui = await open(() => ({ focused: true }))
  // Orca sends both scopes of a readable panel state together, and neither when the read fails.
  const hydrate = async (payload: { workspace?: object }) => {
    // The host's own event: the plugin typings leave it out.
    await ui.emit('ui.hydrate' as 'theme', (payload.workspace ? { plugin: {}, ...payload } : payload) as never)
    await pauses(ui, 1)
  }
  try {
    // A project without data, and ones with the placeholder already stored.
    for (const workspace of [{}, { windowMark: { version: 1, value: {} } }, { windowMark: { version: 1, value: null } }]) {
      await ui.press(permitRow)
      await hydrate({ workspace })
      await pauses(ui, PAST_WAIT)
      assert.equal(ui.find(HINT), null, JSON.stringify(workspace))
      await hydrate({ workspace: {} })
    }
    // Panel state that could not be read: nothing is swapped.
    await ui.press(permitRow)
    await hydrate({})
    await hinted(ui)
    await hydrate({ workspace: {} })
    assert.equal(ui.find(HINT), null, 'leaving the project removes it')
  } finally { ui.unmount() }
})

const numbered = (id: string, text: string, terminal: string, options: string[] = []) =>
  ({ ...question, msg_id: id, question: text, terminal, options })
const two = [numbered('msg_one', '¿Uno?', 'term_one', ['a) si']), numbered('msg_two', '¿Dos?', 'term_two', ['a) si'])]

for (const [name, settle] of [
  ['uncertain', (send: ReturnType<typeof deferred>) => send.resolve({ ok: false, uncertain: true, message: 'timeout' })],
  ['with an error', (send: ReturnType<typeof deferred>) => send.reject(new Error('roto'))],
  ['well', (send: ReturnType<typeof deferred>) => send.resolve({ ok: true })]
] as const) {
  test(`a background send that ends ${name} keeps the hint of the jump made after it`, async () => {
    const send = deferred()
    const ui = await live(() => ({ questions: two }), { responder: () => send.promise })
    try {
      await ui.press({ type: 'ListItem', text: /¿Uno\?/ })
      void ui.press({ type: 'ListItem', text: /a\) si/ })
      await sleep(1200)
      assert.ok(ui.find({ type: 'Heading', text: '¿Dos?' }), 'advanced on its own')
      void ui.press(tabButton)
      await sleep(500)
      settle(send)
      await pauses(ui, 2)
      assert.ok(ui.find({ type: 'Heading', text: '¿Dos?' }))
      await hinted(ui)
    } finally { ui.unmount() }
  })
}

test('a jump that fails late keeps the hint of the jump made after it', async () => {
  const slow = deferred<{ focused: boolean }>()
  const ui = await live(() => ({ questions: two }), {
    'ir-a-pestana': ({ terminal }: { terminal: string }) => terminal === 'term_one' ? slow.promise : { focused: true }
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Uno\?/ })
    void ui.press(tabButton)
    await sleep(200)
    void ui.press({ type: 'IconButton', label: 'Siguiente' })
    await sleep(200)
    void ui.press(tabButton)
    await sleep(500)
    slow.resolve({ focused: false })
    await pauses(ui, 2)
    await hinted(ui)
  } finally { ui.unmount() }
})

test('each button in a question shows its own hint in the right place', async () => {
  const ui = await live(() => ({ questions: [question] }), {
    responder: () => ({ ok: false, uncertain: true, message: 'timeout' })
  })
  const uncertain = { type: 'Callout', text: /Puede que haya llegado/ }
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(answer, 'sí')
    await ui.press({ type: 'Button', text: 'Enviar' })
    await ui.press(ui.findAll(tabButton)[1])
    await hinted(ui)
    assert.equal(ui.findAll(HINT).length, 1)
    assert.ok(ui.find(uncertain)!.text.includes(HINT.text), 'under the button of the callout')
    await ui.press(ui.findAll(tabButton)[0])
    await hinted(ui)
    assert.equal(ui.findAll(HINT).length, 1)
    assert.ok(!ui.find(uncertain)!.text.includes(HINT.text), 'out of the callout: the header button says it below, by the answer box')
  } finally { ui.unmount() }
})

test('typing drops a hint already shown in a question', async () => {
  const ui = await live(() => ({ questions: [question] }))
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.press(tabButton)
    await hinted(ui)
    await ui.type(answer, 'x')
    assert.equal(ui.find(HINT), null)
  } finally { ui.unmount() }
})

test('reopening a job drops the hint of another row', async () => {
  const fallen = { intent: 'intent/caido/intent.md', run: 'run_lost', session: 'session-1', profile: 'claude-personal' }
  const ui = await live(() => ({ avisos_pestana: [permit], caidos: [fallen] as ProjectView['caidos'] }),
    { reabrir: () => ({ opened: true, focused: true }) })
  try {
    await ui.press(permitRow)
    await hinted(ui)
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
    assert.ok(ui.find(HINT), 'opening a fold keeps it')
    await ui.press({ type: 'ListItem', text: /run_lost/ })
    assert.equal(ui.find(HINT), null)
  } finally { ui.unmount() }
})

test('the wait gives up after 50 pauses of 100 ms, with one last look', async () => {
  let looks = 0
  const pauses: number[] = []
  assert.equal(await until(() => { looks++; return false }, async ms => { pauses.push(ms) }), false)
  assert.equal(looks, 51)
  assert.deepEqual(pauses, Array(50).fill(100))
})

// A tap on an option sends at once, and the hint arrives 5 s after the tap that asked for it.
// Finders only give leaf elements, so the first option's text stands for the list.
const firstOption = (ui: Ui) => ui.findAll({}).findIndex(element => element.type === 'Text' && element.text === 'a) si')
function typesAboveOptions(ui: Ui) {
  const list = firstOption(ui)
  assert.ok(list > 0)
  return ui.findAll({}).slice(0, list).map(element => element.type)
}

for (const [name, result, pick] of [
  ['the question header', undefined, 0],
  ['an uncertain send', { ok: false, uncertain: true, message: 'timeout' }, 1],
  ['a sent answer', { ok: true }, null]
] as const) {
  test(`the hint of ${name} adds nothing above the options`, async () => {
    const ui = await live(() => ({ questions: two }), { responder: () => result })
    try {
      await ui.press({ type: 'ListItem', text: /¿Uno\?/ })
      if (result) {
        await ui.type(answer, 'sí')
        await ui.press({ type: 'Button', text: 'Enviar' })
      }
      const before = typesAboveOptions(ui)
      await ui.press(pick === null
        ? { type: 'IconButton', label: 'Ir a la pestaña contestada' }
        : ui.findAll(tabButton)[pick])
      await hinted(ui)
      assert.deepEqual(typesAboveOptions(ui), before)
      assert.ok(ui.findAll({}).findIndex(element => element.text === HINT.text) > firstOption(ui), 'below the options')
    } finally { ui.unmount() }
  })
}
