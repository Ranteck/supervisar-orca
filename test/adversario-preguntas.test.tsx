import { projectOpen, toggleProject } from './project-fixture'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { ProjectView, Question, Snapshot } from '../src/protocol'

const question = (msg_id: string, text: string, hour = 10): Question => ({
  msg_id, orchestrator: 'orq-demo', created_at: `2026-12-10T${hour}:00:00Z`, question: text, summary: '',
  options: ['a) Sí', 'b) No'], options_text: 'a) Sí · b) No', recommended: 0, context: '', terminal: 'term_demo'
})
const project = (id: string, name: string, questions: Question[], extra: Partial<ProjectView> = {}): ProjectView =>
  ({ id, name, questions, conflicts: [], caidos: [], suspendidos: [], ...extra })
const snapshot = (projects: ProjectView[]): Snapshot =>
  ({ projects, incomplete: false, complete: true, bot: { stale: [], pending: [] } })

type Node = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
function pathTo(node: Node, match: (n: Node) => boolean, above: Node[] = []): Node[] | null {
  if (match(node)) return [...above, node]
  for (const child of node.children ?? []) {
    const found = child && typeof child === 'object' ? pathTo(child as Node, match, [...above, node]) : null
    if (found) return found
  }
  return null
}

// Orca draws Heading 3 as a bare <h4> and Row without min-width:0 on its items, so an unbroken name cannot
// shrink and pushes the fold button (the only way to fold) out of the panel: at 320 px its right edge lands
// at 414 px with this name (headless Chrome, Orca's own CSS). The old Collapsible title was truncated.
test('a long unbroken project name cannot push the fold button out of the panel', async () => {
  const name = 'mi_proyecto_de_observabilidad_con_nombre_largo'
  const host = mockHost({ requests: { pendientes: () => snapshot([project('p', name, [question('m', '¿Uno?')])]) } })
  const ui = await mount(panel, { host })
  try {
    const path = pathTo(ui.tree() as Node, n => n.type === 'Heading' && JSON.stringify(n.children ?? n.props).includes(' · 1'))
    assert.ok(path, 'project header not found')
    const heading = path!.at(-1)!
    const shortened = !JSON.stringify(heading.children ?? heading.props).includes(name)
    const canShrink = path!.slice(0, -1).some(n => n.type === 'Box' && n.props?.grow === true && n.props?.minWidth === 0)
    assert.ok(shortened || canShrink, 'the header neither shortens the name nor lets it shrink')
  } finally {
    ui.unmount()
  }
})

// --- Attacks that the panel survives ---

test('two projects with the same name fold separately, and a fold saved before the update is honoured', async () => {
  const host = mockHost({ requests: { pendientes: () => snapshot([
    project('a', 'Trabajos quietos', [question('m1', '¿Uno?', 10)]),
    project('b', 'Trabajos quietos', [question('m2', '¿Dos?', 11)])
  ]) } })
  const ui = await mount(panel, { host, persisted: { plugin: { foldedProjects: ['b'] } } })
  try {
    assert.ok(ui.find({ type: 'ListItem', text: /¿Uno\?/ }))
    assert.equal(ui.find({ type: 'ListItem', text: /¿Dos\?/ }), null)
    assert.ok(ui.find({ type: 'IconButton', label: 'Plegar Trabajos quietos' }))
    await ui.press({ type: 'IconButton', label: 'Desplegar Trabajos quietos' })
    assert.ok(ui.find({ type: 'ListItem', text: /¿Dos\?/ }))
    assert.deepEqual(ui.persisted.plugin.foldedProjects, [])
  } finally {
    ui.unmount()
  }
})

test('a new reading keeps the fold, its count and the failed project warning', async () => {
  let projects = [
    project('a', '🚀 demo', [question('m1', '¿Uno?')]),
    project('b', 'roto', [], { error: 'no se pudo leer' })
  ]
  const host = mockHost({ requests: { pendientes: () => snapshot(projects) } })
  const ui = await mount(panel, { host })
  try {
    await toggleProject(ui, '🚀 demo')
    projects = [project('a', '🚀 demo', [question('m1', '¿Uno?'), question('m2', '¿Dos?', 11)]), projects[1]]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(projectOpen(ui, '🚀 demo', 2), false)
    assert.ok(ui.find({ type: 'Text', text: /roto · no se pudo leer/ }))
    assert.ok(ui.find({ type: 'Text', text: /2 plegadas/ }))
  } finally {
    ui.unmount()
  }
})

test('folding the project while its answer is being sent sends once and leaves it folded', async () => {
  let finish: (value: { ok: true }) => void = () => {}
  let sends = 0
  const host = mockHost({ requests: {
    pendientes: () => snapshot([project('a', 'demo', [question('m1', '¿Uno?'), question('m2', '¿Dos?', 11)])]),
    responder: () => { sends++; return new Promise<{ ok: true }>(resolve => { finish = resolve }) }
  } })
  const ui = await mount(panel, { host })
  try {
    await ui.press({ type: 'ListItem', text: /¿Uno\?/ })
    const sending = ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    // A press waits for every request in flight, so the taps go unawaited while the send is pending.
    const tick = () => new Promise<void>(resolve => setImmediate(resolve))
    await tick()
    const back = ui.press({ type: 'Button', text: '← Pendientes' })
    await tick()
    const fold = toggleProject(ui, 'demo')
    await tick()
    assert.equal(projectOpen(ui, 'demo', 2), false)
    finish({ ok: true })
    await Promise.all([sending, back, fold])
    assert.equal(projectOpen(ui, 'demo', 1), false)
    assert.equal(sends, 1)
    assert.deepEqual(ui.persisted.plugin.foldedProjects, ['a'])
  } finally {
    ui.unmount()
  }
})
