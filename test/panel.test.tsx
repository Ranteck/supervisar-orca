import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { ProjectView, Question, ReplyInput } from '../src/protocol'

const first: Question = {
  msg_id: 'msg_alpha', question: '¿Importamos los datos?\nLa pregunta completa incluye esta segunda línea.',
  orchestrator: 'orq-importar', created_at: '2026-12-08T13:00:00Z', options: ['a) CSV', 'b) JSON'],
  context: 'intent/importar/plan.md', terminal: 'term_orq'
}
const second: Question = {
  ...first, msg_id: 'msg_beta', question: '¿Cuándo hacemos backup?', options: [], terminal: null
}
const empty: ProjectView = { id: 'empty', name: 'Vacío', questions: [], conflicts: [], caidos: [] }
const alpha: ProjectView = {
  ...empty, id: 'alpha', name: 'alpha', questions: [first],
  conflicts: [{
    ...first, msg_id: 'msg_conflict', question: '¿Mostramos el aviso?',
    supervisor_answers: ['sí'], tab_answers: ['no']
  }],
  caidos: [{
    run: 'run_lost', msg_id: 'msg_lost', created_at: first.created_at,
    session: 'session-1', profile: 'claude', worktree: '/alpha/lost', status: 'inactive'
  }]
}
const beta: ProjectView = { ...empty, id: 'beta', name: 'beta', questions: [second] }
const firstRow = { type: 'Collapsible', label: /^¿Importamos los datos\?/ }
const secondRow = { type: 'Collapsible', label: /^¿Cuándo hacemos backup\?/ }
const tab = { type: 'Button', text: 'Ir a la pestaña' }

test('counts questions and conflicts across projects, leaves out empty groups and preserves listing errors', async () => {
  let projects = [alpha, beta, empty]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects, incomplete: true })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te esperan 3' }))
    assert.equal(ui.find({ type: 'Collapsible', label: /^Vacío/ }), null)
    projects = [{ ...empty, error: 'No se pudo consultar Vacío.' }]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Te esperan 0' }))
    assert.equal(ui.findAll({ type: 'EmptyState' }).length, 1)
    assert.equal(ui.findAll({ type: 'Collapsible' }).length, 0)
    assert.ok(ui.find({ text: 'Vacío · No se pudo consultar Vacío.' }))
    assert.ok(ui.find({ text: /lista incompleta/ }))
  } finally {
    ui.unmount()
  }
})

for (const { project, title, row, count } of [
  { project: { ...alpha, questions: [], caidos: [] }, title: 'alpha · 1 conflicto', row: '¿Mostramos el aviso?', count: 1 },
  { project: { ...alpha, questions: [], conflicts: [] }, title: 'alpha · 1 caído', row: 'run_lost · session-1 · claude', count: 0 }
]) {
  test('renders ' + title + ' without open questions', async () => {
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ projects: [project], incomplete: false })
    } }) })
    try {
      assert.ok(ui.find({ type: 'Collapsible', label: title }))
      assert.ok(ui.find({ text: row }))
      assert.ok(ui.find({ type: 'Heading', text: 'Te esperan ' + count }))
      assert.equal(ui.findAll({ type: 'EmptyState' }).length, 0)
    } finally {
      ui.unmount()
    }
  })
}

test('renders compact rows, remembers folded groups, and only expands one question', async () => {
  let answered = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, projects: [answered ? { ...alpha, questions: [] } : alpha, beta] })
  } }) })
  try {
    const project = { type: 'Collapsible', label: /^alpha · / }
    assert.equal(ui.find(project)?.props.title, 'alpha · 1 pregunta · 1 conflicto · 1 caído')
    assert.match(String(ui.find(firstRow)?.props.title), /^¿Importamos los datos\?.* · orq-importar · \d+ [mhd]$/)
    assert.ok(ui.find({ text: '¿Mostramos el aviso?' }))
    assert.ok(ui.find({ text: 'Supervisor · sí' }))
    assert.ok(ui.find({ text: 'Orquestador · no' }))
    assert.ok(ui.find({ text: 'pestaña registrada ausente' }))
    assert.ok(ui.find({ text: 'run_lost · session-1 · claude' }))
    await ui.toggle(project)
    assert.equal(ui.find(firstRow), null)
    assert.deepEqual(ui.persisted.plugin['proyectos-plegados'], ['alpha'])
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(firstRow), null)
    await ui.toggle(project)
    await ui.toggle(firstRow)
    assert.ok(ui.find({ text: /segunda línea/, type: 'Text' }))
    assert.ok(ui.find({ text: first.context }))
    assert.ok(ui.find({ text: first.orchestrator }))
    assert.deepEqual(ui.find({ type: 'RadioGroup' })?.props.options, [
      { value: 'a) CSV', label: 'a) CSV' }, { value: 'b) JSON', label: 'b) JSON' }
    ])
    await ui.toggle(secondRow)
    assert.equal(ui.find(firstRow)?.props.open, false)
    assert.equal(ui.find({ type: 'RadioGroup' }), null)
    assert.equal(ui.find(tab)?.disabled, true)
    assert.ok(ui.find({ type: 'Input', label: 'Respuesta' }))
    answered = true
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(firstRow), null)
    assert.ok(ui.find({ text: '¿Mostramos el aviso?' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    ui.unmount()
  }
})

test('sends the literal option, focuses the tab, and removes confirmed rows even with a stale snapshot', async () => {
  const replies: ReplyInput[] = []
  const terminals: string[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, projects: [alpha, beta] }),
    responder: input => { replies.push(input); return { ok: true } },
    'ir-a-pestana': ({ terminal }) => { terminals.push(terminal); return { focused: true } }
  } }) })
  try {
    await ui.toggle(firstRow)
    await ui.press(tab)
    assert.deepEqual(terminals, ['term_orq'])
    await ui.select({ type: 'RadioGroup' }, 'b) JSON')
    await ui.press({ type: 'Button', text: 'Enviar' })
    assert.deepEqual(replies, [{ project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }])
    assert.equal(ui.find(firstRow), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Te esperan 2' }))
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(firstRow), null)
    await ui.toggle(secondRow)
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    assert.deepEqual(replies[1], { project: 'beta', msg_id: 'msg_beta', action: 'resuelta' })
    assert.equal(ui.find(secondRow), null)
  } finally {
    ui.unmount()
  }
})

test('disables all question controls during a reply and retains the draft after rejection', async () => {
  let rejectReply!: (error: Error) => void
  let markRequested!: () => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, projects: [alpha] }),
    responder: input => {
      markRequested()
      assert.deepEqual(input, { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'CSV por ahora' })
      return new Promise((_resolve, reject) => { rejectReply = reject })
    }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.toggle(firstRow)
    const free = { type: 'Collapsible', label: 'Otra respuesta' }
    const input = { type: 'Input', label: 'Respuesta' }
    const send = { type: 'Button', text: 'Enviar respuesta' }
    await ui.toggle(free)
    assert.ok(ui.find({ text: 'El orquestador puede repreguntar.' }))
    await ui.type(input, 'CSV por ahora')
    sending = ui.press(send)
    await Promise.race([requested, sending])
    await new Promise<void>(resolve => setImmediate(resolve))
    for (const control of [firstRow, free, input, send, tab, { type: 'RadioGroup' },
      { type: 'Button', text: 'Enviar' }, { type: 'Button', text: 'Ya resuelta' }]) {
      assert.equal(ui.find(control)?.disabled, true, JSON.stringify(control))
    }
    rejectReply(new Error('La pregunta ya no está abierta.'))
    await sending
    assert.ok(ui.find({ type: 'Text', text: 'La pregunta ya no está abierta.' }))
    assert.equal(ui.valueOf(input), 'CSV por ahora')
    assert.equal(ui.find(send)?.disabled, false)
  } finally {
    rejectReply?.(new Error('Fin de la prueba'))
    await sending
    ui.unmount()
  }
})
