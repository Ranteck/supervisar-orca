import { channelFixture } from './channel-fixture'
import { projectOpen, toggleProject } from './project-fixture'
import { mock } from 'node:test'
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { BotStatus, Channel, ChannelsView, ReplyInput } from '../src/protocol'

const first = {
  msg_id: 'msg_alpha', question: '¿Importamos los datos?\nLa pregunta completa incluye esta segunda línea.',
  orchestrator: 'orq-importar', created_at: '2026-12-08T13:00:00Z', options: ['a) CSV', 'b) JSON'],
  options_text: 'a) CSV · b) JSON', recommended: 1, context: 'intent/importar/plan.md', terminal: 'term_orq'
}
const second = {
  ...first, msg_id: 'msg_beta', question: '¿Cuándo hacemos backup?', options: [], options_text: 'Hoy o coordinamos mañana', recommended: null, context: 'Consultá el calendario antes de decidir.', terminal: null
}
const empty = { id: 'empty', name: 'Vacío', questions: [], conflicts: [], caidos: [], suspendidos: [] }
const alpha = {
  ...empty, id: 'alpha', name: 'alpha', questions: [first],
  conflicts: [{
    ...first, msg_id: 'msg_conflict', question: '¿Mostramos el aviso?',
    answers: [
      { text: 'sí', origin: 'supervisor' as const, label: null },
      { text: 'quizás', origin: 'other' as const, label: null },
      { text: 'no', origin: 'tab' as const, label: null }
    ]
  }],
  caidos: [{
    run: 'run_lost', msg_id: 'msg_lost', created_at: first.created_at,
    session: 'session-1', profile: 'claude' as const, worktree: '/alpha/lost', status: 'inactive', intent: 'lost',
    questions: [{ ...first, msg_id: 'msg_offline', question: '¿Retomamos la migración?' }]
  }],
  suspendidos: []
}
const beta = { ...empty, id: 'beta', name: 'beta', questions: [second] }
const firstRow = { type: 'ListItem', text: /¿Importamos los datos\?/ }
const secondRow = { type: 'ListItem', text: /¿Cuándo hacemos backup\?/ }
const tab = { type: 'Button', text: 'Ir a la pestaña' }
const firstTitle = '¿Importamos los datos?'
const sendingButton = { type: 'Button', text: 'Enviando…' }
const previous = { type: 'IconButton', label: 'Anterior' }
const nextButton = { type: 'IconButton', label: 'Siguiente' }
type Found = { props: Readonly<Record<string, unknown>> } | null
const hasItems = (nodes: Found[], items: unknown) =>
  nodes.some(node => JSON.stringify(node?.props.items) === JSON.stringify(items))

const projectSnapshot = () => ({ projects: [alpha, beta], incomplete: false, complete: true })
const foldedAlpha = { plugin: { foldedProjects: ['alpha'] } }
const projectHost = () => mockHost({ requests: { pendientes: projectSnapshot } })

test('a project header hides its questions and conflicts and restores both on the next tap', async () => {
  const ui = await mount(panel, { host: projectHost() })
  const conflictRow = { type: 'ListItem', text: /¿Mostramos el aviso\?/ }
  try {
    await toggleProject(ui, 'alpha')
    assert.equal(projectOpen(ui, 'alpha', 2), false)
    assert.equal(ui.find(firstRow), null)
    assert.equal(ui.find(conflictRow), null)
    assert.ok(ui.find(secondRow))
    await toggleProject(ui, 'alpha')
    assert.ok(ui.find(firstRow))
    assert.ok(ui.find(conflictRow))
    assert.ok(ui.find(secondRow))
  } finally { ui.unmount() }
})

for (const count of [1, 3]) {
  test('list separates folded entry count from expanded title: ' + count, async () => {
    const projects = [
      { ...alpha, questions: count === 1 ? [] : [first, { ...first, msg_id: 'msg_alpha_extra' }] },
      { ...beta, questions: [second, { ...second, msg_id: 'msg_beta_extra' }] }
    ]
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ projects, incomplete: false, complete: true })
    } }) })
    const hidden = { type: 'Text', text: /^\d+ plegadas?$/ }
    try {
      assert.equal(ui.find(hidden), null)
      projectOpen(ui, 'alpha', count)
      await toggleProject(ui, 'alpha')
      assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 2' }))
      assert.equal(ui.find(hidden)?.text, count === 1 ? '1 plegada' : '3 plegadas')
      assert.equal(ui.find(hidden)?.props.muted, true)
      assert.equal(ui.find(hidden)?.props.size, 'xs')
      await toggleProject(ui, 'alpha')
      assert.equal(ui.find(hidden), null)
    } finally { ui.unmount() }
  })
}

test('all project groups start expanded with no saved fold state', async () => {
  const ui = await mount(panel, { host: projectHost() })
  try {
    assert.equal(projectOpen(ui, 'alpha', 2), true)
    assert.equal(projectOpen(ui, 'beta', 1), true)
    assert.ok(ui.find(firstRow))
    assert.ok(ui.find(secondRow))
  } finally { ui.unmount() }
})

test('remount restores the project folded by the user and leaves the other project expanded', async () => {
  const host = projectHost()
  const ui = await mount(panel, { host })
  let persisted
  try {
    await toggleProject(ui, 'alpha')
    persisted = ui.persisted
  } finally { ui.unmount() }
  const reopened = await mount(panel, { host, persisted })
  try {
    assert.equal(projectOpen(reopened, 'alpha', 2), false)
    assert.equal(reopened.find(firstRow), null)
    assert.ok(reopened.find(secondRow))
    await toggleProject(reopened, 'alpha')
    assert.deepEqual(reopened.persisted.plugin.foldedProjects, [])
  } finally { reopened.unmount() }
})

test('a fresh read increases the count of a folded project without expanding it', async () => {
  const incoming = { ...first, msg_id: 'msg_new', question: '¿Actualizamos el índice?' }
  let projects = [alpha, beta]
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => ({ ...projectSnapshot(), projects }) } }),
    persisted: foldedAlpha
  })
  try {
    projects = [{ ...alpha, questions: [...alpha.questions, incoming] }, beta]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(projectOpen(ui, 'alpha', 3), false)
    assert.equal(ui.find({ type: 'ListItem', text: /¿Actualizamos el índice\?/ }), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
  } finally { ui.unmount() }
})

test('the title counts only questions and conflicts in expanded projects', async () => {
  const ui = await mount(panel, { host: projectHost(), persisted: foldedAlpha })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    await toggleProject(ui, 'alpha')
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 3' }))
  } finally { ui.unmount() }
})

test('all projects folded shows the pending heading and project count without the empty state', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => ({ ...projectSnapshot(), projects: [alpha] }) } }),
    persisted: foldedAlpha
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(projectOpen(ui, 'alpha', 2), false)
    assert.equal(ui.find({ type: 'EmptyState' }), null)
  } finally { ui.unmount() }
})

test('a parked answer says it is saved and unread, and what to do', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...projectSnapshot(), projects: [beta, { ...alpha, conflicts: [], caidos: [] }] }),
    responder: () => ({ ok: true, waiting: true })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    const callout = ui.find({ type: 'Callout', text: /Quedó guardada/ })
    assert.ok(callout)
    assert.equal(callout.props.tone, 'warning')
    assert.equal(callout.props.title, 'Todavía sin leer')
    assert.equal(callout.text, 'Todavía sin leer Enviado a orq-importar: «a) CSV». Quedó guardada, pero Orca todavía no le avisó. Si no reacciona, abrí su pestaña; si está cerrada, reabrila desde «Trabajos quietos» o pedile al supervisor que lo retome')
  } finally { ui.unmount() }
})

test('reply advances and numbers only expanded questions, then dismissing the last returns to the list', async () => {
  const start = { ...first, msg_id: 'msg_start', question: '¿Empezamos el backup?', created_at: '2026-12-08T12:00:00Z' }
  const finish = { ...second, created_at: '2026-12-08T14:00:00Z' }
  const ui = await mount(panel, {
    host: mockHost({ requests: {
      pendientes: () => ({ ...projectSnapshot(), projects: [alpha, { ...beta, questions: [start, finish] }] }),
      responder: () => ({ ok: true })
    } }),
    persisted: foldedAlpha
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Empezamos el backup\?/ })
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    assert.ok(ui.find({ type: 'Heading', text: finish.question }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-importar: «a) CSV»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
    assert.ok(ui.find({ type: 'Text', text: '1 / 1' }))
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(projectOpen(ui, 'alpha', 2), false)
  } finally { ui.unmount() }
})

test('folding and expanding project groups sends no requests to the worker', async () => {
  const host = projectHost()
  const ui = await mount(panel, { host })
  try {
    const calls = [...host.calls]
    await toggleProject(ui, 'alpha')
    await toggleProject(ui, 'alpha')
    assert.deepEqual(host.calls, calls)
  } finally { ui.unmount() }
})

test('a saved selection in a folded project still opens its question', async () => {
  const ui = await mount(panel, {
    host: projectHost(),
    persisted: { plugin: {
      ...foldedAlpha.plugin, selected: { id: JSON.stringify([alpha.id, first.msg_id]), at: Date.now() }
    } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    await ui.press({ type: 'Button', text: '← Pendientes' })
    assert.equal(projectOpen(ui, 'alpha', 2), false)
    assert.equal(ui.find(firstRow), null)
  } finally { ui.unmount() }
})

test('a bot notice can open a question in a folded project', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => ({
      ...projectSnapshot(),
      channels: channelFixture({ kind: 'bot' }),
      bot: { stale: [], pending: [{ msgId: first.msg_id, state: 'sin_chat' }] }
    }) } }),
    persisted: foldedAlpha
  })
  try {
    assert.equal(ui.findAll(firstRow).length, 1, 'Only the bot notice shows the folded question')
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
  } finally { ui.unmount() }
})

test('REQ-7: replying to the last question of a project skips folded groups and numbers only the expanded queue', async () => {
  const last = { ...first, msg_id: 'msg_last', question: '¿Terminamos la importación?', created_at: '2026-12-08T13:15:00Z' }
  const followUp = { ...first, msg_id: 'msg_gamma', question: '¿Revisamos el informe?', created_at: '2026-12-08T14:00:00Z' }
  const gamma = { ...empty, id: 'gamma', name: 'gamma', questions: [followUp] }
  for (const foldedAt of ['2026-12-08T13:30:00Z', '2026-12-08T12:00:00Z']) {
    const projects = [
      { ...alpha, questions: [first, last], conflicts: [] },
      { ...beta, questions: [{ ...second, created_at: foldedAt }] },
      gamma
    ]
    const ui = await mount(panel, {
      host: mockHost({ requests: {
        pendientes: () => ({ ...projectSnapshot(), projects }),
        responder: () => ({ ok: true })
      } }),
      persisted: { plugin: { foldedProjects: [beta.id] } }
    })
    try {
      assert.equal(projectOpen(ui, 'beta', 1), false)
      await ui.press({ type: 'ListItem', text: /¿Terminamos la importación\?/ })
      await ui.press({ type: 'ListItem', text: 'a) CSV' })
      assert.ok(ui.find({ type: 'Heading', text: followUp.question }), `Expected gamma with beta created at ${foldedAt}`)
      assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-importar: «a) CSV»' })?.props.tone, 'success')
      assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
    } finally { ui.unmount() }
  }
})

test('REQ-7: replying from the bot notice returns to the list when every project is folded', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: {
      pendientes: () => ({
        ...projectSnapshot(), projects: [alpha],
        channels: channelFixture({ kind: 'bot' }),
        bot: { stale: [], pending: [{ msgId: first.msg_id, state: 'sin_chat' }] }
      }),
      responder: () => ({ ok: true })
    } }),
    persisted: foldedAlpha
  })
  try {
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    assert.equal(ui.find({ type: 'Text', text: /^\d+ \/ \d+$/ }), null)
    assert.equal(ui.find(previous), null)
    assert.equal(ui.find(nextButton), null)
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(projectOpen(ui, 'alpha', 1), false)
    assert.equal(ui.find({ type: 'Callout', text: /^Listo Enviado a orq-importar: «a\) CSV»$/ })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
  } finally { ui.unmount() }
})

test('REQ-7: a saved folded question has no queue navigation and resolving it starts at the first expanded question', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: {
      pendientes: () => ({ ...projectSnapshot(), projects: [alpha, {
        ...beta, questions: [{ ...second, created_at: '2026-12-08T12:00:00Z' }]
      }] }),
      responder: () => ({ ok: true })
    } }),
    persisted: { plugin: {
      ...foldedAlpha.plugin, selected: { id: JSON.stringify([alpha.id, first.msg_id]), at: Date.now() }
    } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    assert.equal(ui.find({ type: 'Text', text: /^\d+ \/ \d+$/ }), null)
    assert.equal(ui.find(previous), null)
    assert.equal(ui.find(nextButton), null)
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    assert.ok(ui.find({ type: 'Callout', text: / · 1 de 1$/ }))
  } finally { ui.unmount() }
})

test('counts questions and conflicts across projects, leaves out empty groups and preserves listing errors', async () => {
  let projects = [alpha, beta, empty]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects, incomplete: true, complete: false })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 3' }))
    assert.equal(ui.find({ type: 'Heading', text: /^Vacío/ }), null)
    projects = [{ ...empty, error: 'No se pudo consultar Vacío.' }]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.findAll({ type: 'EmptyState' }).length, 0)
    assert.deepEqual(ui.findAll({ type: 'Collapsible' }).map(node => node.props.title), ['Línea de tiempo'])
    assert.ok(ui.find({ text: 'Vacío · No se pudo consultar Vacío.' }))
    assert.ok(ui.find({ text: /lista incompleta/ }))
  } finally {
    ui.unmount()
  }
})

test('sends the literal option once on touch, focuses the tab, and removes confirmed rows even with a stale snapshot', async () => {
  const replies: ReplyInput[] = []
  const terminals: string[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] }),
    responder: input => { replies.push(input); return { ok: true } },
    'ir-a-pestana': ({ terminal }) => { terminals.push(terminal); return { focused: true } }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press(tab)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.deepEqual(terminals, ['term_orq'])
    assert.deepEqual(replies, [{ project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }],
      'Touching the option must send exactly one reply')
    assert.ok(ui.find({ type: 'Heading', text: '¿Mostramos el aviso?' }))
    await ui.post('pendientes.changed', { ok: true })
    await ui.press(nextButton)
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.deepEqual(replies[1], { project: 'beta', msg_id: 'msg_beta', action: 'resuelta' })
    assert.equal(ui.find(secondRow), null)
    assert.equal(ui.find(firstRow), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
  } finally {
    ui.unmount()
  }
})

test('sends the touched option with the composer draft as a comment', async () => {
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'CSV por ahora')
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.deepEqual(replies, [{ project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON — comentario: CSV por ahora' }],
      'Touching the option must send its full text and comment when a draft exists')
  } finally {
    ui.unmount()
  }
})

for (const [label, body, message] of [
  ['over 500 characters', 'b) ' + 'x'.repeat(498), 'La opción y tu comentario suman 529 caracteres y el máximo es 500. Acortá el comentario en 29.'],
  ['with a tab', 'b) dos\tpalabras', 'La respuesta debe ser de una sola línea sin caracteres de control.']
]) {
  test('rejects an option ' + label + ' with comment and preserves the draft', async () => {
    const replies: ReplyInput[] = []
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, questions: [{ ...first, options: [body] }] }] }),
      responder: input => {
        replies.push(input)
        throw new Error(message)
      }
    } }) })
    try {
      await ui.press(firstRow)
      const input = { type: 'Input', label: 'Respuesta' }
      await ui.type(input, 'CSV por ahora')
      await ui.press({ type: 'ListItem', text: /^b\) / })
      if (label !== 'over 500 characters') {
        // REQ-13: a worker rejection stays on the original question after advancing.
        await ui.press({ type: 'Button', text: '← Pendientes' })
        await ui.press(firstRow)
      }
      assert.ok(ui.find({ type: 'Text', text: message }))
      assert.equal(ui.valueOf(input), 'CSV por ahora')
      assert.deepEqual(replies, label === 'over 500 characters' ? [] : [{ project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: body + ' — comentario: CSV por ahora' }])
    } finally {
      ui.unmount()
    }
  })
}

test('shows a failed option send and retries when touched again', async () => {
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha] }),
    responder: input => {
      replies.push(input)
      if (replies.length === 1) throw new Error('Orca rechazó el envío.')
      return { ok: true }
    }
  } }) })
  try {
    await ui.press(firstRow)
    const option = { type: 'ListItem', text: /^b\) JSON/ }
    const reply = { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }
    const failure = { type: 'Callout', text: /Orca rechazó el envío\./ }
    await ui.press(option)
    // REQ-13: the panel moved on to the next question; the error waits on the one that failed.
    await ui.press({ type: 'Button', text: '← Pendientes' })
    await ui.press(firstRow)
    assert.ok(ui.find(failure), 'A rejected option send must display its error')
    assert.deepEqual(replies, [reply])
    assert.equal(ui.find(option)?.disabled, false)
    await ui.press(option)
    assert.deepEqual(replies, [reply, reply])
    assert.equal(ui.find(failure), null)
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-importar: «b) JSON»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-13: touching an option moves to the next question before the send is confirmed and a failure stays on the first', async () => {
  const replies: ReplyInput[] = []
  let rejectReply!: (error: Error) => void
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
    responder: input => {
      replies.push(input)
      return new Promise((_resolve, reject) => { rejectReply = reject })
    }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(firstRow)
    sending = ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(ui.find({ type: 'Heading', text: '¿Cuándo hacemos backup?' }), 'The panel must not wait for the confirmation')
    assert.equal(replies.length, 1)
    // The same question cannot be sent twice while the first send is in flight.
    const taps = [ui.press(previous)]
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find({ type: 'ListItem', text: 'Enviando…' })?.disabled, false)
    assert.equal(ui.find({ type: 'ListItem', text: /^a\) CSV/ })?.disabled, true)
    taps.push(ui.press({ type: 'ListItem', text: 'Enviando…' }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(replies.length, 1)
    rejectReply(new Error('Orca rechazó el envío.'))
    await Promise.all([sending, ...taps])
    const failure = { type: 'Callout', text: /Orca rechazó el envío\./ }
    assert.ok(ui.find(failure), 'The failed question shows its error')
    assert.equal(ui.find({ type: 'ListItem', text: /^b\) JSON/ })?.disabled, false)
    await ui.press({ type: 'Button', text: '← Pendientes' })
    assert.ok(ui.find(firstRow), 'The failed question stays in the list')
  } finally {
    rejectReply?.(new Error('cleanup'))
    await sending
    ui.unmount()
  }
})

test('REQ-8: a successful option send after the panel moved on shows a success notice with its tab button', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Cuándo hacemos backup?' }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-importar: «b) JSON»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-13: a failed option send after the panel moved on is announced on the next question with a way back', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
    responder: () => { throw new Error('Orca rechazó el envío.') }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Cuándo hacemos backup?' }))
    const warning = ui.find({ type: 'Callout', text: /¿Importamos los datos\?.*Orca rechazó el envío\./ })
    assert.equal(warning?.props.tone, 'danger')
    await ui.press({ type: 'Button', text: 'Volver a esa pregunta' })
    assert.ok(ui.find({ type: 'Callout', text: /Orca rechazó el envío\./ }))
    assert.equal(ui.find({ type: 'Button', text: 'Volver a esa pregunta' }), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-13: the failed-send warning survives typing, navigating and a later send, and goes away when dismissed or retried', async () => {
  let fail = true
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
    responder: () => { if (fail) throw new Error('Orca rechazó el envío.'); return { ok: true } }
  } }) })
  const warning = { type: 'Callout', text: /¿Importamos los datos\?.*Orca rechazó el envío\./ }
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.ok(ui.find(warning))
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'borrador')
    assert.ok(ui.find(warning), 'typing must not clear it')
    fail = false
    // Moving between questions ends the double-tap guard that follows an automatic advance.
    await ui.press(previous)
    await ui.press(nextButton)
    assert.ok(ui.find(warning), 'navigating must not clear it')
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'borrador')
    await ui.press({ type: 'Button', text: 'Enviar' })
    assert.ok(ui.find({ type: 'Callout', text: /^Listo/ }))
    assert.ok(ui.find(warning), 'a later successful send must not replace it')
    await ui.press({ type: 'Button', text: 'Volver a esa pregunta' })
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.equal(ui.find(warning), null, 'retrying that question removes the warning')
  } finally {
    ui.unmount()
  }
})

test('REQ-13: a failed-send warning can be dismissed', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
    responder: () => { throw new Error('Orca rechazó el envío.') }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    await ui.press({ type: 'Button', text: 'Cerrar aviso' })
    assert.equal(ui.find({ type: 'Callout', text: /Orca rechazó el envío\./ }), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-13: the successor of a folded question skips an earlier question whose send is still in flight', async () => {
  const ask = { ...first, options: ['a) Sí'], options_text: 'a) Sí', recommended: null }
  const b1 = { ...ask, msg_id: 'msg_b1', question: '¿B uno?', created_at: '2026-12-08T13:00:00Z' }
  const b2 = { ...ask, msg_id: 'msg_b2', question: '¿B dos?', created_at: '2026-12-08T13:05:00Z' }
  const a1 = { ...ask, msg_id: 'msg_a1', question: '¿A uno?', created_at: '2026-12-08T13:10:00Z' }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, channels: channelFixture({ kind: 'bot' as const }),
      bot: { stale: [], pending: [{ msgId: 'msg_a1', state: 'sin_chat' as const }] },
      projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [a1] }, { ...empty, id: 'beta', name: 'beta', questions: [b1, b2] }] }),
    responder: async input => { if (input.msg_id === 'msg_b1') await gate; return { ok: true } }
  } }), persisted: foldedAlpha })
  let sendingB1: Promise<void> | undefined
  try {
    await ui.press({ type: 'ListItem', text: /¿B uno\?/ })
    sendingB1 = ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    await new Promise<void>(resolve => setImmediate(resolve))
    // A press waits for every request in flight, so the taps go unawaited while the first send is pending.
    const taps: Promise<void>[] = []
    for (const control of [{ type: 'Button', text: '← Pendientes' }, { type: 'ListItem', text: /¿A uno\?/ }, { type: 'ListItem', text: /^a\) Sí/ }]) {
      taps.push(ui.press(control))
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    assert.ok(ui.find({ type: 'Heading', text: '¿B dos?' }), 'must not go back to the question still sending')
    release()
    await Promise.all([sendingB1, ...taps])
  } finally {
    release()
    ui.unmount()
  }
})

test('disables all question controls during a reply and retains the draft after rejection', async () => {
  let rejectReply!: (error: Error) => void
  let markRequested!: () => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha] }),
    responder: input => {
      markRequested()
      assert.deepEqual(input, { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'CSV por ahora' })
      return new Promise((_resolve, reject) => { rejectReply = reject })
    }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(firstRow)
    const input = { type: 'Input', label: 'Respuesta' }
    const send = { type: 'Button', text: 'Enviar' }
    await ui.type(input, 'CSV por ahora')
    sending = ui.press(send)
    await Promise.race([requested, sending])
    await new Promise<void>(resolve => setImmediate(resolve))
    for (const control of [input, sendingButton, { type: 'Button', text: '← Pendientes' }, { type: 'Button', text: 'Ya resuelta' }]) {
      assert.equal(ui.find(control)?.disabled, true, JSON.stringify(control))
    }
    assert.equal(ui.find(tab)?.disabled, false)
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

test('keeps the pending and rejected reply visible when a refresh removes the question', async () => {
  let projects = [alpha]
  let rejectReply!: (error: Error) => void
  let markRequested!: () => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects }),
    responder: input => {
      markRequested()
      assert.deepEqual(input, { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'CSV por ahora' })
      return new Promise((_resolve, reject) => { rejectReply = reject })
    }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(firstRow)
    const input = { type: 'Input', label: 'Respuesta' }
    const send = { type: 'Button', text: 'Enviar' }
    await ui.type(input, 'CSV por ahora')
    sending = ui.press(send)
    await Promise.race([requested, sending])
    await new Promise<void>(resolve => setImmediate(resolve))
    projects = [empty]
    const refreshing = ui.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    for (const control of [input, sendingButton, { type: 'Button', text: '← Pendientes' }, { type: 'Button', text: 'Ya resuelta' }]) {
      assert.equal(ui.find(control)?.disabled, true, JSON.stringify(control))
    }
    assert.equal(ui.find(tab)?.disabled, false)
    rejectReply(new Error('La pregunta ya no está abierta.'))
    await sending
    await refreshing
    assert.ok(ui.find({ type: 'Text', text: 'La pregunta ya no está abierta.' }))
    assert.equal(ui.valueOf(input), 'CSV por ahora')
    assert.equal(ui.find(send)?.disabled, false)
  } finally {
    rejectReply?.(new Error('Fin de la prueba'))
    await sending
    ui.unmount()
  }
})

for (const timing of ['during the send', 'after rejection']) {
  test('keeps the reply draft and both answers when a conflict arrives ' + timing, async () => {
    const conflict = {
      ...first,
      answers: [
        { text: 'a) CSV', origin: 'supervisor' as const, label: 'a' },
        { text: 'b) JSON', origin: 'tab' as const, label: 'b' }
      ]
    }
    let projects = [alpha]
    let rejectReply!: (error: Error) => void
    let markRequested!: () => void
    const requested = new Promise<void>(resolve => { markRequested = resolve })
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects }),
      responder: () => new Promise((_resolve, reject) => {
        rejectReply = reject
        markRequested()
      })
    } }) })
    const input = { type: 'Input', label: 'Respuesta' }
    const send = { type: 'Button', text: 'Enviar' }
    const rejection = 'Ya tiene respuestas en conflicto. La tuya no se envió.'
    let sending: Promise<void> | undefined
    let refreshing: Promise<void> | undefined
    try {
      await ui.press(firstRow)
      await ui.type(input, 'CSV por ahora')
      sending = ui.press(send)
      await Promise.race([requested, sending])
      projects = [{ ...alpha, questions: [], conflicts: [conflict] }]
      if (timing === 'during the send') {
        refreshing = ui.post('pendientes.changed', { ok: true })
        await new Promise<void>(resolve => setImmediate(resolve))
        assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor' }))
        assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
        assert.equal(ui.find(input)?.disabled, true)
        assert.equal(ui.find(sendingButton)?.disabled, true)
      }
      rejectReply(new Error(rejection))
      await sending
      await (refreshing ?? ui.post('pendientes.changed', { ok: true }))
      assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor' }))
      assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
      assert.ok(ui.find({ type: 'Text', text: rejection }))
      assert.equal(ui.valueOf(input), 'CSV por ahora')
      assert.equal(ui.find(send)?.disabled, false)
    } finally {
      rejectReply?.(new Error('Fin de la prueba'))
      await sending
      await refreshing
      ui.unmount()
    }
  })
}

test('renders a compact list and opens details for questions and conflicts', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [alpha, beta], incomplete: false, complete: true })
  } }) })
  try {
    projectOpen(ui, 'alpha', 2)
    assert.equal(ui.findAll({ type: 'ListItem' }).length, 3)
    assert.equal(ui.find(firstRow)?.props.title, undefined)
    assert.equal(ui.find({ type: 'Text', text: '¿Importamos los datos? La pregunta completa incluye esta segunda línea.' })?.props.truncate, undefined)
    assert.ok(ui.findAll({ type: 'RelativeTime' }).some(node =>
      node.props.format === 'duration' && node.props.tone === 'warning'))
    assert.ok(ui.find({ type: 'Badge', text: 'Conflicto' }))
    assert.equal(ui.find({ type: 'KeyValue' }), null)
    const fallen = { type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' }
    assert.equal(ui.find(fallen)?.props.open, false)
    await ui.toggle(fallen)
    assert.ok(ui.find({ text: '¿Retomamos la migración?' }))
    assert.ok(ui.find({ type: 'Text', text: reopenHint }))
    assert.ok(ui.find({ type: 'Text', text: 'Sus preguntas no le llegan a nadie hasta que se retome.' }))
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 3' }))
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    assert.equal(ui.find({ type: 'Badge', text: 'Te necesita' }), null)
    assert.ok(ui.find({ type: 'Text', text: /alpha · orq-importar/ }))
    assert.ok(hasItems(ui.findAll({ type: 'KeyValue' }), [{ label: 'Contexto', value: first.context, code: true }]))
    const optionList = ui.find({ type: 'List', label: 'Opciones: elegir una la envía' })
    assert.ok(optionList)
    const csv = ui.find({ type: 'ListItem', text: 'a) CSV' })
    const json = ui.find({ type: 'ListItem', text: /^b\) JSON/ })
    assert.ok(csv)
    assert.ok(json)
    assert.ok(ui.find({ type: 'Text', text: 'b) JSON' }))
    assert.equal(csv.props.icon, undefined)
    assert.equal(json.props.icon, 'star')
    assert.ok(ui.find({ type: 'Text', text: 'Recomendada' }))
    const optionField = ui.find({ type: 'Field', label: 'Elegí una: se envía a orq-importar al instante' })
    assert.ok(optionField)
    assert.notEqual(optionField.props.muted, true)
    assert.equal(ui.find({ type: 'Text', text: /Elegí una: se envía a/ }), null)
    assert.equal(JSON.stringify(ui.tree()).match(/Elegí una: se envía a/g)?.length, 1)
    assert.ok(ui.find({ text: '1 / 3' }))
    await ui.press(nextButton)
    assert.ok(hasItems(ui.findAll({ type: 'KeyValue' }), [
      { label: 'Supervisor', value: 'sí' },
      { label: 'Otro canal', value: 'quizás' },
      { label: 'Pestaña', value: 'no' }
    ]))
    assert.ok(ui.find({ text: '2 / 3' }))
    await ui.press(nextButton)
    assert.ok(ui.find({ text: second.options_text }))
    assert.ok(ui.findAll({ type: 'Markdown' }).some(node => node.props.content === second.context))
    assert.equal(ui.find(tab)?.disabled, true)
    await ui.press(previous)
    assert.ok(ui.find({ text: '2 / 3' }))
    await ui.press({ type: 'Button', text: '← Pendientes' })
    assert.ok(ui.find(firstRow))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    ui.unmount()
  }
})

test('submits the edited single-line draft on Enter', async () => {
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...beta }], incomplete: false, complete: true }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  try {
    await ui.press(secondRow)
    const input = { type: 'Input', label: 'Respuesta' }
    assert.equal(ui.find(input)?.props.maxLength, 500)
    await ui.type(input, 'Mañana\tpor la tarde', { submit: true })
    assert.deepEqual(replies, [{ project: 'beta', msg_id: 'msg_beta', action: 'reply', body: 'Mañana por la tarde' }])
    assert.equal(ui.findAll({ type: 'EmptyState' }).length, 1)
  } finally {
    ui.unmount()
  }
})

test('F1 rows put the question first and the orchestrator without orq- in muted small text', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [beta], incomplete: false, complete: true })
  } }) })
  try {
    const row = ui.find(secondRow)
    assert.ok(row)
    assert.match(row.text, /^¿Cuándo hacemos backup\?.*importar/)
    assert.doesNotMatch(row.text, /orq-|●/)
    const who = ui.find({ type: 'Text', text: 'importar' })
    assert.equal(who?.props.muted, true)
    assert.equal(who?.props.size, 'xs')
    assert.equal(who?.props.truncate, true)
    assert.equal(ui.find({ type: 'Text', text: '¿Cuándo hacemos backup?' })?.props.truncate, undefined)
  } finally {
    ui.unmount()
  }
})

test('F5 shows no empty state when a read failed or the list is incomplete', async () => {
  let snapshot = { projects: [{ ...empty, error: 'No se pudo consultar Vacío.' }], incomplete: false, complete: false }
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot } }) })
  try {
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    const callout = ui.find({ type: 'Callout', text: /Vacío · No se pudo consultar Vacío\./ })
    assert.equal(callout?.props.tone, 'warning')
    assert.equal(callout?.props.title, 'No pude leer todo')
    snapshot = { projects: [empty], incomplete: true, complete: false }
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.ok(ui.find({ type: 'Callout', text: /lista incompleta/ }))
    snapshot = { projects: [empty], incomplete: false, complete: true }
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'Callout' }), null)
    assert.equal(ui.findAll({ type: 'EmptyState' }).length, 1)
  } finally {
    ui.unmount()
  }
})

test('F9 F18 says Te necesita with one and shows a single titled empty state with zero', async () => {
  let projects = [beta]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects, incomplete: false, complete: true })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    projects = [empty]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'Heading', text: /Te necesita/ }), null)
    const states = ui.findAll({ type: 'EmptyState' })
    assert.equal(states.length, 1)
    assert.equal(states[0].label, 'Nadie te necesita')
    assert.equal(states[0].props.icon, 'check')
    assert.ok(states[0].props.description)
  } finally {
    ui.unmount()
  }
})

test('F14 orders each project by creation time with conflicts included', async () => {
  const late = { ...first, msg_id: 'msg_late', question: 'Tarde', created_at: '2026-12-08T15:00:00Z' }
  const early = { ...first, msg_id: 'msg_early', question: 'Temprano', created_at: '2026-12-08T11:00:00Z' }
  const middle = {
    ...first, msg_id: 'msg_middle', question: 'Medio', created_at: '2026-12-08T13:00:00Z',
    answers: [{ text: 'sí', origin: 'supervisor' as const, label: null }, { text: 'no', origin: 'tab' as const, label: null }]
  }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'o', name: 'o', questions: [late, early], conflicts: [middle] }] })
  } }) })
  try {
    assert.deepEqual(ui.findAll({ type: 'ListItem' }).map(row => row.text.split(' ')[0]), ['Temprano', 'Medio', 'Tarde'])
    const conflictBadge = ui.find({ type: 'Badge', text: 'Conflicto' })
    assert.equal(conflictBadge?.props.tone, 'danger')
  } finally {
    ui.unmount()
  }
})

test('F26 Ya resuelta asks for confirmation, can be cancelled, and changing question cancels it', async () => {
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  const resolved = { type: 'Button', text: 'Ya resuelta' }
  const confirm = { type: 'Button', text: 'Sacar sin avisar' }
  const cancel = { type: 'Button', text: 'Cancelar' }
  try {
    await ui.press(secondRow)
    assert.equal(ui.find(resolved)?.props.tooltip, 'La saca del panel y del supervisor; el orquestador no recibe nada')
    assert.ok(ui.find({ type: 'Separator' }))
    await ui.press(resolved)
    assert.deepEqual(replies, [])
    assert.equal(ui.find(resolved), null)
    const warning = ui.find({ type: 'Callout', text: 'Sacar sin avisar orq-importar no recibe nada. Si todavía espera, sigue bloqueado y la pregunta deja de aparecer acá.' })
    assert.equal(warning?.props.tone, 'warning')
    assert.equal(ui.find(confirm)?.props.tone, 'danger')
    assert.equal(ui.find(cancel)?.props.variant, 'ghost')
    assert.deepEqual(ui.findAll({ type: 'Button', text: /^(Sacar sin avisar|Cancelar)$/ }).map(node => node.text),
      ['Sacar sin avisar', 'Cancelar'])
    await ui.press(cancel)
    assert.ok(ui.find(resolved))
    assert.equal(ui.find(confirm), null)
    await ui.press(resolved)
    await ui.press(previous)
    await ui.press(nextButton)
    assert.ok(ui.find(resolved))
    assert.equal(ui.find(confirm), null)
    await ui.press(resolved)
    await ui.press(confirm)
    assert.deepEqual(replies, [{ project: 'beta', msg_id: 'msg_beta', action: 'resuelta' }])
  } finally {
    ui.unmount()
  }
})

test('F27 confirms a sent reply and a resolved question on the next screen until the next action', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    const sentNotice = ui.find({ type: 'Callout', text: 'Listo Enviado a orq-importar: «b) JSON»' })
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
    assert.equal(sentNotice?.props.tone, 'success')
    assert.ok(ui.find({ type: 'Heading', text: '¿Mostramos el aviso?' }))
    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Callout', text: /Enviado a/ }), null)
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Marcada como resuelta: «¿Cuándo hacemos backup?»' })?.props.tone, 'success')
  } finally {
    ui.unmount()
  }
})

for (const action of ['option', 'draft', 'resolved']) {
  test('already answered is a dismissible notice after ' + action, async () => {
    const message = 'Ya tenía una respuesta registrada.'
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, beta] }),
      responder: () => ({ ok: false, answered: true, message })
    } }) })
    const draftKey = JSON.stringify(['alpha', first.msg_id])
    try {
      await ui.press(firstRow)
      await ui.type({ type: 'Input', label: 'Respuesta' }, 'Mi borrador')
      if (action === 'option') {
        await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
        assert.ok(ui.find({ type: 'Heading', text: second.question }))
        assert.ok(ui.find({ type: 'Callout', text: /Se cerró en otro lado.*Mi borrador/ }))
        await ui.press({ type: 'Button', text: '← Pendientes' })
      } else if (action === 'draft') {
        await ui.press({ type: 'Button', text: 'Enviar' })
      } else {
        await ui.press({ type: 'Button', text: 'Ya resuelta' })
        await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
      }
      const text = 'orq-importar, «¿Importamos los datos? La pregunta completa incluye esta segunda línea.»: ' + message + ' Tu borrador: «Mi borrador»'
      assert.equal(ui.find({ type: 'Callout', text: 'Se cerró en otro lado ' + text + ' Cerrar' })?.props.tone, 'warning')
      assert.equal(ui.find(firstRow), null)
      assert.ok(ui.find(secondRow))
      assert.ok(ui.findAll({ type: 'Callout' }).every(node => !['danger', 'success'].includes(String(node.props.tone))))
      assert.equal((ui.persisted.plugin.drafts as Record<string, string>)[draftKey], 'Mi borrador')
      await ui.press({ type: 'Button', text: 'Cerrar' })
      assert.equal(ui.find({ type: 'Callout', text: /Se cerró en otro lado/ }), null)
      assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey], undefined)
    } finally { ui.unmount() }
  })
}

for (const outcome of ['success', 'failure', 'answered', 'too long', 'unlabelled', 'no comment', 'conflict', 'display']) {
  test('option explanation and optional comment: ' + outcome, async () => {
    const option = outcome === 'unlabelled' ? 'CSV — Formato plano' : 'a) CSV (local) — Formato plano: compatible'
    const comment = outcome === 'too long' ? 'x'.repeat(500) : outcome === 'no comment' ? '' : 'Con revisión (mañana): sí — urgente'
    const item = { ...first, question: '¿Elegimos?', options: [option], recommended: null }
    const calls: ReplyInput[] = []
    const draftKey = JSON.stringify(['alpha', item.msg_id])
    const ui = await mount(panel, {
      host: mockHost({ requests: {
        pendientes: () => ({ incomplete: false, complete: true, projects: [{
          ...alpha, questions: outcome === 'conflict' ? [] : ['too long', 'unlabelled'].includes(outcome) ? [item, second] : [item], caidos: [], suspendidos: [],
          conflicts: outcome === 'conflict' ? [{ ...item, answers: alpha.conflicts[0].answers }] : []
        }] }),
        responder: (input: ReplyInput) => {
          calls.push(input)
          if (outcome === 'failure') throw new Error('No llegó')
          if (outcome === 'answered') return { ok: false, answered: true, message: 'Ya tenía respuesta.' }
          return { ok: true }
        }
      } }),
      persisted: outcome === 'answered' ? { plugin: { closedNotices: [{ id: draftKey, text: 'Aviso anterior' }] } } : undefined
    })
    try {
      await ui.press({ type: 'ListItem', text: /¿Elegimos\?/ })
      const [label, explanation] = option.split(' — ')
      if (outcome === 'display') {
        assert.ok(ui.find({ type: 'Text', text: label }))
        const detail = ui.find({ type: 'Text', text: explanation })
        assert.equal(detail?.props.size, 'sm')
        assert.equal(detail?.props.muted, true)
        assert.equal(ui.find({ type: 'Input', label: 'Respuesta' })?.props.placeholder, 'Comentario opcional, u otra respuesta')
        return
      }
      if (comment) await ui.type({ type: 'Input', label: 'Respuesta' }, comment)
      await ui.press({ type: 'ListItem', text: new RegExp(label.startsWith('a)') ? '^a\\)' : '^CSV') })
      if (outcome === 'too long' || outcome === 'unlabelled') {
        assert.deepEqual(calls, [])
        assert.ok(ui.find({ type: 'Heading', text: '¿Elegimos?' }))
        assert.ok(ui.find({ type: 'Callout', text: outcome === 'too long' ? /el máximo es 500/ : /Esta opción no admite comentario\. Borrá el texto para elegirla, o mandalo como respuesta con Enviar\./ }))
        assert.equal(ui.valueOf({ type: 'Input', label: 'Respuesta' }), comment)
      } else {
        assert.deepEqual(calls, [{ project: 'alpha', msg_id: item.msg_id, action: 'reply',
          body: comment ? option + ' — comentario: ' + comment : option }])
        if (outcome === 'failure') {
          assert.ok(ui.find({ type: 'Callout', text: /No llegó/ }))
          assert.equal(ui.valueOf({ type: 'Input', label: 'Respuesta' }), comment)
        } else if (outcome === 'answered') {
          assert.equal(ui.findAll({ type: 'Callout', text: /Se cerró en otro lado/ }).length, 1)
          const notice = ui.find({ type: 'Callout', text: /Ya tenía respuesta/ })
          assert.equal(notice?.text.split(comment).length, 2)
          assert.equal(ui.find({ text: 'Aviso anterior' }), null)
        } else {
          assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey], undefined)
        }
      }
    } finally { ui.unmount() }
  })
}

test('F28 F29 F30 shows sending, titled errors and a conflict explanation with a secondary tab button', async () => {
  let rejectReply!: (error: Error) => void
  let markRequested!: () => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha] }),
    responder: () => new Promise((_resolve, reject) => { rejectReply = reject; markRequested() }),
    'ir-a-pestana': () => ({ focused: false })
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'CSV')
    sending = ui.press({ type: 'Button', text: 'Enviar' })
    await Promise.race([requested, sending])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(ui.find(sendingButton))
    rejectReply(new Error('Orca rechazó el envío.'))
    await sending
    const failed = ui.find({ type: 'Callout', text: /Orca rechazó el envío\./ })
    assert.equal(failed?.props.tone, 'danger')
    assert.equal(failed?.props.title, 'No se envió')
    assert.equal(ui.find(tab)?.props.variant, 'ghost')
    assert.equal(ui.find(tab)?.props.icon, 'terminal')
    await ui.press(tab)
    assert.equal(ui.find({ type: 'Callout', text: /No se pudo enfocar la pestaña\./ })?.props.title, 'No se pudo ir a la pestaña')
    await ui.press(nextButton)
    const explained = ui.find({ type: 'Callout', label: 'Respondieron distinto' }) ??
      ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Respondieron distinto') ?? null
    assert.equal(explained?.props.tone, 'warning')
    assert.equal(ui.find(tab)?.props.variant, 'ghost')
  } finally {
    rejectReply?.(new Error('Fin de la prueba'))
    await sending
    ui.unmount()
  }
})

test('F6 F7 F8 F12 F13 F16 F19 refresh chrome, read errors, fallen description, last opened row and long titles', async () => {
  const long = { ...second, msg_id: 'msg_long', question: 'Una pregunta muy larga sin puntuación que sigue y sigue con muchas palabras para pasar el tope de noventa caracteres del título' }
  let fail = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (fail) throw new Error('Orca no respondió.')
      return { incomplete: false, complete: true, projects: [alpha, { ...beta, questions: [second, long] }] }
    }
  } }) })
  try {
    assert.equal(ui.find({ type: 'Spinner' }), null)
    const refresh = ui.find({ type: 'IconButton', label: 'Actualizar' })
    assert.equal(refresh?.props.icon, 'refresh')
    assert.ok(ui.find({ type: 'Text', text: /^Actualizado/ }))
    assert.equal(ui.find({ type: 'RelativeTime' })?.props.muted, true)
    assert.ok(ui.find({ type: 'List', label: 'alpha' }))
    const fallen = { type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' }
    assert.equal(ui.find(fallen)?.props.description, 'Los mensajes esperan hasta que la abras.')
    await ui.toggle(fallen)
    const meta = ui.find({ type: 'Text', text: 'alpha · run_lost · session-1 · claude' })
    assert.equal(meta?.props.muted, true)
    assert.equal(meta?.props.size, 'xs')
    await ui.press({ type: 'ListItem', text: /^Una pregunta muy larga/ })
    const heading = ui.find({ type: 'Heading' })
    assert.equal(heading?.props.level, 2)
    assert.equal(heading?.text, long.question)
    assert.equal(ui.findAll({ type: 'Markdown' }).some(node => node.props.content === long.question), false)
    await ui.press({ type: 'Button', text: '← Pendientes' })
    assert.equal(ui.find({ type: 'ListItem', text: /^Una pregunta muy larga/ })?.props.current, true)
    assert.notEqual(ui.find(firstRow)?.props.current, true)
    fail = true
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    const failed = ui.find({ type: 'Callout', text: /Orca no respondió\./ })
    assert.equal(failed?.props.tone, 'danger')
    assert.equal(failed?.props.title, 'No se pudo actualizar')
    assert.match(failed.text, /Mostrando la última lectura/)
    assert.ok(ui.find(firstRow))
    assert.deepEqual(ui.warnings, [])
  } finally {
    ui.unmount()
  }
})

for (const [intent, name] of [['intent/menu-canales/intent.md', 'menu-canales'], ['intent/intent.md', 'alpha']]) {
  test('fallen orchestrator without questions shows its intent: ' + intent, async () => {
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{
        ...alpha, caidos: [{ ...alpha.caidos[0], intent, questions: [] }]
      }] })
    } }) })
    try {
      await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
      assert.equal(ui.find({ type: 'Text', text: name })?.props.weight, 'medium')
      assert.ok(ui.find({ type: 'Text', text: reopenHint }))
      assert.equal(ui.find({ type: 'Text', text: 'Sus preguntas no le llegan a nadie hasta que se retome.' }), null)
      assert.ok(ui.find({ type: 'Text', text: 'alpha · run_lost · session-1 · claude' }))
    } finally { ui.unmount() }
  })
}

const titleCases = [
  ['1. ¿Apruebo el plan?\n2. …', '1. ¿Apruebo el plan?'],
  ['1. ¿Apruebo el plan? 2. …', '1. ¿Apruebo el plan? 2. …'],
  ['¿Publico la versión nueva (p. ej. hoy a la tarde) o espero al lunes?'],
  ['Plan de claude-marketplace, rev. 3: ¿lo apruebo?'],
  ['¿Seguimos? · reemplaza a msg_uno, msg_dos y msg_tres', '¿Seguimos?'],
  ['¿Seguimos? (REEMPLAZA A MSG_UNO MSG_DOS)', '¿Seguimos?'],
  ['¿Seguimos? — reemplaza a msg_uno', '¿Seguimos?']
]

for (const [question, expected = question] of titleCases) {
  test('R1 keeps the complete title for ' + question, async () => {
    const project = { ...alpha, questions: [{ ...first, question }], conflicts: [] }
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [project] })
    } }) })
    try {
      if (question !== expected && /reemplaza a/i.test(question)) {
        assert.ok(ui.find({ type: 'Text', text: expected }))
        assert.equal(ui.find({ type: 'Text', text: /reemplaza a/i }), null)
      }
      await ui.press({ type: 'ListItem' })
      assert.equal(ui.find({ type: 'Heading' })?.text, expected)
    } finally { ui.unmount() }
  })
}

test('detail shows the summary before context, and omits it when empty', async () => {
  const summary = 'Migrar los datos evita mantener dos sistemas.'
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [
      { ...alpha, questions: [{ ...first, summary }], conflicts: [], caidos: [], suspendidos: [] },
      { ...beta, questions: [{ ...second, summary: '' }] }
    ] })
  } }) })
  try {
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Text', text: summary }))
    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Text', text: summary }), null)
    assert.equal(ui.find({ type: 'Text', text: '' }), null)
  } finally { ui.unmount() }
})

test('R3 opens the live list when a saved selection is 30 minutes old', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => snapshot([a]) } }),
    persisted: { plugin: { selected: { id: JSON.stringify(['demo', a.msg_id]), at: Date.now() - 30 * 60_000 } } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    await ui.press(row(a))
    assert.ok(ui.find(heading(a)))
  } finally { ui.unmount() }
})

test('F36 keeps the selection in the named plugin atom the capture scenarios seed', async () => {
  const id = JSON.stringify(['beta', 'msg_beta'])
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] }) } }),
    persisted: { plugin: { selected: { id, at: Date.now() } } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    await ui.press(previous)
    const saved = ui.persisted.plugin.selected as { id: string; at: number }
    assert.equal(saved.id, JSON.stringify(['alpha', 'msg_conflict']))
    assert.ok(saved.at <= Date.now() && saved.at > Date.now() - 30 * 60_000)
  } finally {
    ui.unmount()
  }
})

const question = (msg_id: string, minute: string) => ({
  msg_id, question: 'Pregunta ' + msg_id, orchestrator: 'orq-' + msg_id,
  created_at: '2026-12-12T13:' + minute + ':00Z', options: [], context: '', terminal: null
})
const a = question('msg_a', '00')
const b = question('msg_b', '01')
const c = question('msg_c', '02')
const snapshot = (questions = [a, b, c]) => ({
  incomplete: false, complete: true, projects: [{ id: 'demo', name: 'Demo', questions, conflicts: [], caidos: [], suspendidos: [] }]
})
const row = (item: typeof a) => ({ type: 'ListItem', text: new RegExp(item.question) })
const heading = (item: typeof a) => ({ type: 'Heading', text: item.question })
const button = (text: string) => ({ type: 'Button', text })
const input = { type: 'Input', label: 'Respuesta' }
const confirm = button('Sacar sin avisar')

test('F26 a background refresh cancels the pending confirmation', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot() } }) })
  try {
    await ui.press(row(a))
    await ui.press(button('Ya resuelta'))
    assert.ok(ui.find(confirm))
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(Boolean(ui.find(confirm)), false, 'Confirmar sigue habilitado tras releer')
  } finally { ui.unmount() }
})

test('F26 starting a reply cancels confirmation even when the reply fails', async () => {
  const calls: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot(),
    responder: (request) => { calls.push(request); throw new Error('Orca no respondió') }
  } }) })
  try {
    await ui.press(row(a))
    await ui.type(input, 'Mi respuesta')
    await ui.press(button('Ya resuelta'))
    await ui.press(button('Enviar'))
    assert.deepEqual(calls, [{ project: 'demo', msg_id: 'msg_a', action: 'reply', body: 'Mi respuesta' }])
    assert.equal(ui.valueOf(input), 'Mi respuesta')
    assert.equal(Boolean(ui.find(confirm)), false, 'Confirmar reaparece habilitado tras el rechazo')
  } finally { ui.unmount() }
})

test('REQ-15 advances to the next live question when the original successor closes mid-send', async () => {
  let questions = [a, b, c]
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const calls: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot(questions),
    responder: async request => { calls.push(request); await pending; return { ok: true } }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(row(b))
    await ui.type(input, 'Borrador para B')
    await ui.press({ type: 'IconButton', label: 'Anterior' })
    await ui.type(input, 'Respuesta para A')
    sending = ui.press(button('Enviar'))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find({ type: 'IconButton', label: 'Anterior' })?.disabled, true)
    assert.equal(ui.find({ type: 'IconButton', label: 'Siguiente' })?.disabled, true)
    questions = [a, c]
    const refreshing = ui.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    finish()
    await sending
    await refreshing
    assert.deepEqual(calls, [{ project: 'demo', msg_id: 'msg_a', action: 'reply', body: 'Respuesta para A' }])
    assert.ok(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-msg_a: «Respuesta para A». Ahora: orq-msg_c · 1 de 1' }))
    assert.equal(Boolean(ui.find(heading(c))), true, 'Avanza a C que sigue abierta')
  } finally { finish(); await sending; ui.unmount() }
})

test('F36 reopening with a missing persisted selection displays the live list', async () => {
  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => snapshot([c]) } }),
    persisted: { plugin: { selected: { id: JSON.stringify(['demo', a.msg_id]), at: Date.now() } } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    await ui.press(row(c))
    assert.ok(ui.find(heading(c)))
  } finally { ui.unmount() }
})

test('R3/F36 recent remount preserves a typed draft alongside the selected question', async () => {
  const host = mockHost({ requests: { pendientes: () => snapshot() } })
  const first = await mount(panel, { host })
  let persisted
  try {
    await first.press(row(a))
    await first.type(input, 'Borrador sin enviar')
    persisted = first.persisted
  } finally { first.unmount() }
  const reopened = await mount(panel, { host, persisted })
  try {
    assert.ok(reopened.find(heading(a)))
    assert.equal(reopened.valueOf(input), 'Borrador sin enviar')
  } finally { reopened.unmount() }
})

test('F27 toggling the fallen group clears the success notice', async () => {
  const view = snapshot([a])
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...view, projects: view.projects.map(project => ({
      ...project, caidos: [{ run: 'run_offline', msg_id: 'msg_offline', session: null, profile: null, intent: 'intent/intent.md' }]
    })) }),
    responder: () => ({ ok: true })
  } }) })
  const notice = { type: 'Callout', text: /Enviado a/ }
  try {
    await ui.press(row(a))
    await ui.type(input, 'A')
    await ui.press(button('Enviar'))
    assert.ok(ui.find(notice))
    await ui.toggle({ type: 'Collapsible' })
    assert.equal(Boolean(ui.find(notice)), false, 'El aviso sigue en pantalla al desplegar los caídos')
  } finally { ui.unmount() }
})

test('R6 back control uses the arrow text from the approved mock', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot() } }) })
  try {
    await ui.press(row(a))
    const back = ui.find({ type: 'Button', text: /Pendientes/ })
    assert.ok(back)
    assert.equal(back.props.label ?? back.text, '← Pendientes')
    assert.equal(back.props.icon, undefined)
  } finally { ui.unmount() }
})

test('F26 confirmation does not return when an incomplete refresh temporarily removes the selected project', async () => {
  let reading = snapshot()
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => reading } }) })
  try {
    await ui.press(row(a))
    await ui.press(button('Ya resuelta'))
    reading = { incomplete: true, complete: false, projects: [] }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find(heading(a)))
    assert.equal(ui.find(confirm), null)
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    reading = snapshot()
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find(heading(a)))
    assert.equal(Boolean(ui.find(confirm)), false, 'El detalle vuelve con Sacar sin avisar armado')
  } finally { ui.unmount() }
})

test('REQ-6 drafts stay with their questions and navigation is labelled', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot() } }) })
  const prev = { type: 'IconButton', label: 'Anterior' }
  const next = { type: 'IconButton', label: 'Siguiente' }
  try {
    assert.ok(ui.find({ type: 'List', label: 'Demo' }))
    assert.ok(ui.find({ type: 'IconButton', label: 'Actualizar' }))
    await ui.press(row(b))
    assert.ok(ui.find({ type: 'Toolbar', label: 'Navegación' }))
    await ui.type(input, 'Solo para B')
    await ui.press(prev)
    assert.equal(ui.valueOf(input), '')
    await ui.type(input, 'Solo para A')
    await ui.press(next)
    assert.equal(ui.valueOf(input), 'Solo para B')
    await ui.press(prev)
    assert.equal(ui.valueOf(input), 'Solo para A')
    assert.deepEqual(ui.warnings, [])
  } finally { ui.unmount() }
})

test('REQ-15 advances when the worker refresh already omits the sent question', async () => {
  let questions = [a, b, c]
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot(questions),
    responder: async () => { await pending; return { ok: true } }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press(row(b))
    await ui.type(input, 'Respuesta para B')
    sending = ui.press(button('Enviar'))
    await new Promise<void>(resolve => setImmediate(resolve))
    questions = [a, c]
    const refreshing = ui.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    finish()
    await sending
    await refreshing
    assert.ok(ui.find(heading(c)))
  } finally { finish(); await sending; ui.unmount() }
})

for (const action of ['Enviar', 'Ya resuelta']) {
  test('F36 clears only the completed draft after ' + action, async () => {
    const host = mockHost({ requests: {
      pendientes: () => snapshot([a, b]),
      responder: () => ({ ok: true })
    } })
    const ui = await mount(panel, { host })
    let persisted
    try {
      await ui.press(row(b))
      await ui.type(input, 'Borrador para B')
      await ui.press({ type: 'IconButton', label: 'Anterior' })
      await ui.type(input, 'Borrador para A')
      await ui.press(button(action))
      if (action === 'Ya resuelta') await ui.press(confirm)
      persisted = ui.persisted
    } finally { ui.unmount() }
    const reopened = await mount(panel, { host, persisted })
    try {
      assert.equal(reopened.valueOf(input), 'Borrador para B')
      await reopened.press({ type: 'IconButton', label: 'Anterior' })
      assert.equal(reopened.valueOf(input), '')
    } finally { reopened.unmount() }
  })
}

const settingsButton = { type: 'IconButton', label: 'Configuración' }
const restartButton = button('Reiniciar chat del bot')
const retryBotButton = button('Reintentar')

test('REQ-5 REQ-7 REQ-10 shows Avisos por line, hides away controls and channel selector, and warns on invalid or stalled telegram', async () => {
  let channel: import('../src/protocol').ChannelStatus = { kind: 'panel', defaulted: true }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture(channel), bot: { stale: [], pending: [{ msgId: 'msg_a', state: 'envio_sin_confirmar' }] } })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Ventana en el chat del supervisor' }))
    assert.ok(ui.find(row(a)))
    assert.equal(ui.find({ type: 'Switch' }), null)
    assert.equal(ui.find({ type: 'Select' }), null)
    assert.equal(ui.find(button('Volví')), null)
    assert.equal(ui.find(restartButton), null)
    assert.equal(ui.find(retryBotButton), null)
    assert.equal(ui.find({ type: 'Callout' }), null)

    channel = { kind: 'panel', defaulted: false }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Ventana en el chat del supervisor' }))
    assert.equal(ui.find({ type: 'Callout' }), null)

    channel = { kind: 'telegram', delivering: true }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Telegram' }))
    assert.ok(ui.find(row(a)))
    assert.equal(ui.find({ type: 'Callout' }), null)
    assert.equal(ui.find(restartButton), null)

    channel = { kind: 'telegram', delivering: false }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Telegram' }))
    assert.ok(ui.find(row(a)))
    assert.equal(ui.find({ type: 'Callout', title: 'Telegram no está entregando' })?.props.tone, 'warning')
    assert.equal(ui.find(restartButton), null)

    channel = { kind: 'invalid' }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Sin avisos' }))
    assert.ok(ui.find(row(a)))
    assert.equal(ui.find({ type: 'Callout', title: 'Canal de avisos inválido' })?.props.tone, 'warning')
    assert.equal(ui.find(restartButton), null)

    channel = { kind: 'bot' }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Bot de Orca' }))
    await ui.press(settingsButton)
    assert.ok(ui.find(restartButton))
    assert.ok(ui.find(retryBotButton))
  } finally { ui.unmount() }
})

test('REQ-6: all bot pending items and retries disappear when bot is off', async () => {
  let channel: import('../src/protocol').ChannelStatus = { kind: 'telegram', delivering: true }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture(channel), bot: { stale: [], pending: [
      { msgId: 'msg_a', state: 'rechazada', reason: 'respondida' },
      { msgId: 'msg_other', state: 'envio_sin_confirmar' }
    ] } })
  } }) })
  try {
    assert.equal(ui.find({ type: 'Callout', title: 'El bot necesita que revises 1 pregunta' }), null)
    assert.equal(ui.find(retryBotButton), null)
    assert.equal(ui.find(restartButton), null)

    channel = { kind: 'bot' }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', title: 'El bot necesita que revises 2 preguntas' }))
    assert.ok(ui.find(retryBotButton))
  } finally { ui.unmount() }
})

test('retained questions get their own notice without retry, apart from the ones to review', async () => {
  let channel: import('../src/protocol').ChannelStatus = { kind: 'bot' }
  let pending: BotStatus['pending'] = [{ msgId: 'msg_a', state: 'retenida' }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture(channel), bot: { stale: [], pending } })
  } }) })
  const titles = () => ui.findAll({ type: 'Callout' }).map(node => node.props.title)
  try {
    assert.deepEqual(titles(), ['1 pregunta todavía no llegó al bot'])
    assert.ok(ui.find({ text: 'Sale cuando el bot termine lo que está haciendo. También podés contestarla acá.' }))
    assert.equal(ui.find(retryBotButton), null)

    pending = [{ msgId: 'msg_a', state: 'retenida' }, { msgId: 'msg_b', state: 'retenida' },
      { msgId: 'msg_c', state: 'envio_sin_confirmar' }]
    await ui.post('pendientes.changed', { ok: true })
    assert.deepEqual(titles(), ['El bot necesita que revises 1 pregunta', '2 preguntas todavía no llegaron al bot'])
    assert.ok(ui.find({ text: 'Salen cuando el bot termine lo que está haciendo. También podés contestarlas acá.' }))
    assert.equal(ui.findAll(retryBotButton).length, 1)

    channel = { kind: 'panel', defaulted: false }
    await ui.post('pendientes.changed', { ok: true })
    assert.deepEqual(titles(), [])
  } finally { ui.unmount() }
})

test('A7: warns that the bot is not delivering when the relay found no open Home', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot', delivering: false }), bot: { stale: [], pending: [] } })
  } }) })
  try {
    assert.equal(ui.find({ type: 'Callout', title: 'El bot no está entregando' })?.props.tone, 'warning')
    assert.ok(ui.find(row(a)))
  } finally { ui.unmount() }
})

test('requests a Home restart when bot channel is active and shows request errors', async () => {
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending: [] } }),
    bot: input => {
      requests.push(input)
      if (requests.length === 1) throw new Error('No se pudo actualizar el bot.')
      return { stale: [], pending: [] }
    }
  } }) })
  try {
    await ui.press(settingsButton)
    await ui.press(restartButton)
    assert.ok(ui.find({ text: 'No se pudo actualizar el bot.' }))
    await ui.press(restartButton)
    assert.equal(ui.find({ text: 'No se pudo actualizar el bot.' }), null)
    assert.ok(ui.find({ text: /^Reinicio pedido:/ }))
    assert.deepEqual(requests, [{ newChat: true }, { newChat: true }])
  } finally { ui.unmount() }
})

test('shows all pending bot states and only retries an unconfirmed forward', async () => {
  const bot: BotStatus = { stale: [], pending: [
    { msgId: 'msg_a', state: 'envio_sin_confirmar' },
    { msgId: 'msg_b', state: 'respuesta_sin_confirmar', reason: 'fallo_envio' },
    { msgId: 'msg_c', state: 'rechazada', reason: 'multilinea' },
    { msgId: 'msg_unlinked', state: 'sin_chat' }
  ] }
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels: channelFixture({ kind: 'bot' }), bot }),
    bot: input => {
      requests.push(input)
      return { ...bot, pending: bot.pending.filter(item => item.msgId !== input.retry) }
    }
  } }) })
  try {
    const warning = ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'El bot necesita que revises 4 preguntas')
    assert.equal(warning?.props.tone, 'warning')
    const botList = ui.find({ type: 'List', label: 'Pendientes del bot' })
    assert.ok(botList)
    for (const label of ['Envío sin confirmar', 'Respuesta sin confirmar', 'Elección rechazada', 'Ítem en otro chat']) {
      assert.ok(ui.find({ text: label }), label)
    }
    assert.ok(ui.find({ text: 'Falló el envío.' }))
    assert.ok(ui.find({ text: 'La respuesta tiene más de una línea o caracteres de control.' }))
    assert.ok(ui.find({ text: 'El ítem apareció en un chat distinto del que recibió la pregunta: respondé en la PC.' }))
    assert.equal(ui.findAll(retryBotButton).length, 1)
    await ui.press(retryBotButton)
    assert.deepEqual(requests, [{ retry: 'msg_a' }])
    assert.equal(ui.find(retryBotButton), null)
    assert.ok(ui.findAll({ type: 'Callout' }).some(node => node.props.title === 'El bot necesita que revises 3 preguntas'))
    assert.ok(ui.find({ text: 'Respuesta sin confirmar' }))
  } finally { ui.unmount() }
})

test('review 5: the panel applies channel and bot status even if its change event arrives during the project request', async () => {
  const initial = { ...snapshot(), channels: channelFixture({ kind: 'panel' as const, defaulted: true }), bot: { stale: [], pending: [] } }
  const gate = Promise.withResolvers<typeof initial>()
  const entered = Promise.withResolvers<void>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (++reads === 2) {
        entered.resolve()
        return gate.promise
      }
      return reads > 2
        ? { ...initial, channels: channelFixture({ kind: 'bot' as const }), bot: { stale: [], pending: [] } }
        : initial
    }
  } }) })
  try {
    const projectsChanged = ui.post('pendientes.changed', { ok: true })
    await entered.promise
    const botChanged = ui.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    gate.resolve(initial)
    await Promise.all([projectsChanged, botChanged])
    assert.equal(reads, 3)
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Bot de Orca' }))
    await ui.press(settingsButton)
    assert.ok(ui.find(restartButton))
  } finally {
    gate.resolve(initial)
    ui.unmount()
  }
})

test('REQ-1 REQ-3 REQ-4 conflict detail acts as a normal question with origins, secondary tab, and resolves by option, text, or confirm', async () => {
  const c1 = {
    ...first, msg_id: 'msg_c1', question: '¿Qué formato usamos?', created_at: '2026-12-08T12:00:00Z',
    answers: [
      { text: 'a) CSV', origin: 'supervisor' as const, label: 'a' },
      { text: 'prefiero TSV', origin: 'other' as const, label: null },
      { text: 'b) JSON', origin: 'tab' as const, label: 'b' }
    ]
  }
  const c2 = {
    ...second, msg_id: 'msg_c2', question: '¿Cuándo desplegamos?', created_at: '2026-12-08T12:01:00Z',
    options_text: 'Hoy o mañana',
    answers: [{ text: 'hoy', origin: 'other' as const, label: null }, { text: 'mañana', origin: 'tab' as const, label: null }]
  }
  const c3 = {
    ...first, msg_id: 'msg_c3', question: '¿Cerramos el PR?', created_at: '2026-12-08T12:02:00Z',
    answers: [{ text: 'sí', origin: 'supervisor' as const, label: null }, { text: 'no', origin: 'tab' as const, label: null }]
  }
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', conflicts: [c1, c2, c3] }] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  const back = { type: 'Button', text: '← Pendientes' }
  const resolved = button('Ya resuelta')
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 3' }))
    await ui.press({ type: 'ListItem', text: /¿Qué formato usamos\?/ })

    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor' }))
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
    assert.ok(hasItems(ui.findAll({ type: 'KeyValue' }), [
      { label: 'Otro canal', value: 'prefiero TSV' }
    ]))
    const explanation = ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Respondieron distinto')
    assert.equal(explanation?.props.tone, 'warning')
    assert.doesNotMatch(explanation?.text ?? '', /pestaña/i)
    assert.equal(ui.find(tab)?.props.variant, 'ghost')
    assert.equal(ui.find(tab)?.disabled, false)
    const option = { type: 'ListItem', text: /^b\) JSON/ }
    assert.equal(ui.find(option)?.disabled, false)
    assert.equal(ui.find(input)?.disabled, false)
    assert.equal(ui.find(resolved)?.disabled, false)

    await ui.press(option)
    assert.deepEqual(replies[0], { project: 'alpha', msg_id: 'msg_c1', action: 'reply', body: 'b) JSON' })
    await ui.press(back)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 2' }))
    assert.equal(ui.find({ type: 'ListItem', text: /¿Qué formato usamos\?/ }), null)

    await ui.press({ type: 'ListItem', text: /¿Cuándo desplegamos\?/ })
    assert.ok(ui.find({ text: 'Hoy o mañana' }))
    await ui.type(input, 'mejor el lunes')
    await ui.press(button('Enviar'))
    assert.deepEqual(replies[1], { project: 'alpha', msg_id: 'msg_c2', action: 'reply', body: 'mejor el lunes' })
    await ui.press(back)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.equal(ui.find({ type: 'ListItem', text: /¿Cuándo desplegamos\?/ }), null)

    await ui.press({ type: 'ListItem', text: /¿Cerramos el PR\?/ })
    await ui.press(resolved)
    await ui.press(button('Cancelar'))
    assert.equal(replies.length, 2)
    assert.ok(ui.find(resolved))
    await ui.press(back)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.ok(ui.find({ type: 'ListItem', text: /¿Cerramos el PR\?/ }))

    await ui.press({ type: 'ListItem', text: /¿Cerramos el PR\?/ })
    await ui.press(resolved)
    await ui.press(confirm)
    assert.deepEqual(replies[2], { project: 'alpha', msg_id: 'msg_c3', action: 'resuelta' })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'ListItem', text: /¿Cerramos el PR\?/ }), null)
  } finally {
    ui.unmount()
  }
})

test('adversarial: normal question answered from panel reappears if a refresh returns it as a conflict', async () => {
  let conflicted = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({
      incomplete: false,
      complete: true,
      projects: [{
        ...empty,
        id: 'alpha',
        name: 'alpha',
        questions: conflicted ? [] : [first],
        conflicts: conflicted ? [{
          ...first,
          answers: [
            { text: 'a) CSV', origin: 'other' as const, label: 'a' },
            { text: 'b) JSON', origin: 'tab' as const, label: 'b' }
          ]
        }] : []
      }]
    }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))

    conflicted = true
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    assert.ok(ui.find({ type: 'Badge', text: 'Conflicto' }))
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
  } finally {
    ui.unmount()
  }
})

test('uncertain responder result keeps question open, preserves draft, and shows the message', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] }),
    responder: () => ({ ok: false, uncertain: true, message: 'La terminal no confirmó el envío a tiempo.' })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type(input, 'CSV por ahora')
    await ui.press(button('Enviar'))
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    assert.equal(ui.valueOf(input), 'CSV por ahora')
    assert.ok(ui.find({ type: 'Text', text: 'La terminal no confirmó el envío a tiempo.' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-14 F21 replaces control-character runs with one space, keeps deliberate spaces, and shows counter from 450 to 500', async () => {
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot([a, b]),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  try {
    await ui.press(row(a))
    await ui.type(input, 'sí\npero primero X', { submit: true })
    assert.deepEqual(replies, [{ project: 'demo', msg_id: 'msg_a', action: 'reply', body: 'sí pero primero X' }])

    await ui.type(input, 'a \n b', { replace: true })
    assert.equal(ui.valueOf(input), 'a b')
    await ui.type(input, 'a  b', { replace: true })
    assert.equal(ui.valueOf(input), 'a  b')

    await ui.type(input, 'x'.repeat(449), { replace: true })
    assert.equal(ui.find({ type: 'Text', text: /\/500$/ }), null)
    await ui.type(input, 'x'.repeat(450), { replace: true })
    assert.ok(ui.find({ type: 'Text', text: '450/500' }))
    await ui.type(input, 'x'.repeat(505), { replace: true })
    assert.equal((ui.valueOf(input) as string).length, 500)
    assert.ok(ui.find({ type: 'Text', text: '500/500' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-2 keeps the success notice after an automatic advance and on the list after the last question', async () => {
  const q1 = { ...first, msg_id: 'msg_q1', orchestrator: 'orq-demo', question: '¿Primera pregunta?', options: ['a) Sí', 'b) No'], recommended: null, context: '' }
  const q2 = { ...q1, msg_id: 'msg_q2', orchestrator: 'orq-beta', question: '¿Segunda pregunta?', created_at: '2026-12-08T14:00:00Z' }
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q1, q2] }] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  const realNow = Date.now
  let now = 10_000
  Date.now = () => now
  try {
    await ui.press({ type: 'ListItem', text: /Primera/ })
    await ui.press({ type: 'ListItem', text: 'a) Sí' })
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-demo: «a) Sí»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))

    now += 1000
    await ui.press({ type: 'ListItem', text: 'b) No' })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-beta: «b) No»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
    assert.equal(replies.length, 2)
  } finally {
    Date.now = realNow
    ui.unmount()
  }
})

test('REQ-2 guards auto-advance for 1 s without delaying manual navigation', async () => {
  const q1 = { ...first, msg_id: 'msg_q1', orchestrator: 'orq-demo', question: '¿Primera?', options: ['a) Uno'], recommended: null, context: '' }
  const q2 = { ...q1, msg_id: 'msg_q2', orchestrator: 'orq-beta', question: '¿Segunda?', created_at: '2026-12-08T14:00:00Z' }
  const q3 = { ...q1, msg_id: 'msg_q3', orchestrator: 'orq-gamma', question: '¿Tercera?', created_at: '2026-12-08T15:00:00Z' }
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q1, q2, q3] }] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  const realNow = Date.now
  let now = 50_000
  Date.now = () => now
  try {
    await ui.press({ type: 'ListItem', text: /Primera/ })
    await ui.press({ type: 'ListItem', text: 'a) Uno' })
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))

    now += 999
    await ui.press({ type: 'ListItem', text: 'a) Uno' })
    await ui.type(input, 'Borrador')
    await ui.press(button('Enviar'))
    assert.equal(replies.length, 1)
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))

    now += 1
    await ui.press({ type: 'ListItem', text: 'a) Uno' })
    assert.equal(replies.length, 2)
    assert.ok(ui.find({ type: 'Heading', text: '¿Tercera?' }))

    await ui.press(button('← Pendientes'))
    await ui.press({ type: 'ListItem', text: /Tercera/ })
    await ui.press({ type: 'ListItem', text: 'a) Uno' })
    assert.equal(replies.length, 3)
  } finally {
    Date.now = realNow
    ui.unmount()
  }
})

test('REQ-3 renders bordered option ListItems with literal text and accessible List and Field labels', async () => {
  const q = { ...first, msg_id: 'msg_opts', orchestrator: 'orq-demo', options: ['a) Opción alpha', 'b) Opción beta'], recommended: 0, context: '' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q] }] })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /Importamos/ })
    const field = ui.find({ type: 'Field', label: 'Elegí una: se envía a orq-demo al instante' })
    assert.ok(field)
    assert.notEqual(field.props.muted, true)
    assert.equal(ui.find({ type: 'Text', text: /Elegí una: se envía a/ }), null)
    assert.equal(JSON.stringify(ui.tree()).match(/Elegí una: se envía a/g)?.length, 1)
    assert.equal(ui.findAll({ type: 'Stack' }).some(node => node.props.align === 'stretch'), false)
    const list = ui.find({ type: 'List', label: 'Opciones: elegir una la envía' })
    assert.ok(list)
    type TreeNode = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
    const scrollChildren = (ui.tree() as { children: { children: TreeNode[] }[] }).children[0].children
    const fieldTree = scrollChildren.find(node => node.type === 'Field')
    const borderBox = fieldTree?.children?.[0] as TreeNode | undefined
    assert.equal(borderBox?.type, 'Box')
    assert.equal(borderBox?.props?.border, true)
    assert.equal(borderBox?.props?.radius, 'md')
    assert.equal((borderBox?.children?.[0] as TreeNode | undefined)?.type, 'List')
    const optA = ui.find({ type: 'ListItem', text: /^a\) Opción alpha/ })
    const optB = ui.find({ type: 'ListItem', text: 'b) Opción beta' })
    assert.ok(optA)
    assert.ok(optB)
    assert.ok(ui.find({ type: 'Text', text: 'a) Opción alpha' }))
    assert.equal(optA.props.icon, 'star')
    assert.equal(optB.props.icon, undefined)
    assert.ok(ui.find({ type: 'Text', text: 'Recomendada' }))
    const hasButtonInsideListItem = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false
      const item = node as { type?: string; children?: unknown[] }
      if (item.type === 'ListItem') return JSON.stringify(item).includes('"Button"')
      return Array.isArray(item.children) && item.children.some(hasButtonInsideListItem)
    }
    assert.equal(hasButtonInsideListItem(ui.tree()), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-3 keeps long (>100 char) option text complete in ListItem with Recomendada on a separate row below', async () => {
  const longOption = 'a) Importar el histórico completo de facturación de los últimos ocho años ahora mismo aunque duplique la base y extienda seis horas el corte'
  assert.ok(longOption.length > 100)
  const q = { ...first, msg_id: 'msg_long_opt', orchestrator: 'orq-demo', options: [longOption, 'b) Últimos doce meses'], recommended: 0, context: '' }
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q] }] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /Importamos/ })
    const optItem = ui.find({ type: 'ListItem', text: new RegExp('^' + longOption.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) })
    assert.ok(optItem)
    assert.equal(optItem.props.icon, 'star')
    const optionTextNode = ui.find({ type: 'Text', text: longOption })
    assert.ok(optionTextNode)
    assert.equal(optionTextNode.props.truncate, undefined)
    assert.ok(optItem.text.includes(longOption))

    type TreeNode = { type?: string; props?: Record<string, unknown>; children?: (TreeNode | string)[] }
    const findListItems = (node: unknown): TreeNode[] => {
      if (!node || typeof node !== 'object') return []
      const n = node as TreeNode
      const here = n.type === 'ListItem' ? [n] : []
      return [...here, ...(Array.isArray(n.children) ? n.children.flatMap(findListItems) : [])]
    }
    const longItemTree = findListItems(ui.tree()).find(item => JSON.stringify(item).includes(longOption))
    assert.ok(longItemTree)
    const contentBox = longItemTree.children?.[0] as TreeNode
    assert.equal(contentBox.type, 'Box')
    assert.notEqual(contentBox.props?.direction, 'row')
    assert.equal((contentBox.children?.[0] as TreeNode).type, 'Text')
    assert.deepEqual((contentBox.children?.[0] as TreeNode).children, [longOption])
    const metaRow = contentBox.children?.[1] as TreeNode
    assert.equal(metaRow.type, 'Row')
    assert.ok(JSON.stringify(metaRow).includes('Recomendada'))
    assert.equal(JSON.stringify(metaRow).includes(longOption), false)

    await ui.press(optItem)
    assert.deepEqual(replies, [{ project: 'alpha', msg_id: 'msg_long_opt', action: 'reply', body: longOption }])
  } finally {
    ui.unmount()
  }
})

test('REQ-5 splits long or multiline questions below Heading outside the 240 px context Box', async () => {
  const single180 = '¿Querés que migremos ahora el esquema de usuarios y pedidos a la tabla nueva antes de desplegar? Esto implica parar el worker cinco minutos mientras corre la copia de seguridad.'
  const long300 = ('palabra '.repeat(40)).trim().slice(0, 300)
  const noSpace300 = 'x'.repeat(300)
  const multiline = '¿Aplicamos el cambio?\n\n- **Paso 1**\n- Paso 2'
  const longWithContext = {
    ...second,
    msg_id: 'msg_long_ctx',
    question: '¿Confirmamos la migración del esquema?\n\nRevisá si conviene correrla ahora o después del cierre.',
    context: 'Detalle extenso '.repeat(30),
    options: []
  }
  const longWithPath = {
    ...second,
    msg_id: 'msg_long_path',
    question: '¿Aprobamos el plan?\n\nRevisá el paso 2 antes de confirmar.',
    context: 'intent/migracion/plan.md',
    options: []
  }
  const shortWithContext = { ...second, msg_id: 'msg_ctx', question: '¿Seguimos?', context: 'Detalle extenso '.repeat(30), options: [] }
  const items = [
    { ...second, msg_id: 'msg_180', question: single180, context: '' },
    { ...second, msg_id: 'msg_300', question: long300, context: '' },
    { ...second, msg_id: 'msg_ns', question: noSpace300, context: '' },
    { ...second, msg_id: 'msg_md', question: multiline, context: '' },
    longWithContext,
    longWithPath,
    shortWithContext
  ]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: items }] })
  } }) })
  const find240Box = () => ui.findAll({ type: 'Box' }).find(node => node.props.maxHeight === 240 && node.props.scroll === 'y')
  try {
    await ui.press({ type: 'ListItem', text: /migremos ahora/ })
    assert.equal(ui.find({ type: 'Heading' })?.text, single180)
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(find240Box(), undefined)
    assert.equal(ui.find({ type: 'Markdown' }), null)

    await ui.press(nextButton)
    const h300 = ui.find({ type: 'Heading' })?.text ?? ''
    assert.ok(h300.length <= 200 && h300.endsWith('…'))
    const prefix300 = h300.slice(0, -1)
    const md300 = ui.find({ type: 'Markdown' })?.props.content as string
    assert.equal(prefix300 + ' ' + md300, long300)
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(find240Box(), undefined)

    await ui.press(nextButton)
    const hNs = ui.find({ type: 'Heading' })?.text ?? ''
    assert.equal(hNs.length, 200)
    assert.ok(hNs.endsWith('…'))
    const mdNs = ui.find({ type: 'Markdown' })?.props.content as string
    assert.equal(hNs.slice(0, -1) + mdNs, noSpace300)
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(find240Box(), undefined)

    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Heading' })?.text, '¿Aplicamos el cambio?')
    assert.equal(ui.find({ type: 'Markdown' })?.props.content, '- **Paso 1**\n- Paso 2')
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(find240Box(), undefined)

    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Heading' })?.text, '¿Confirmamos la migración del esquema?')
    const tree = ui.tree() as { children: { children: { type: string; props?: Record<string, unknown> }[] }[] }
    const scrollChildren = tree.children[0].children
    const headingIndex = scrollChildren.findIndex(node => node.type === 'Heading')
    const restIndex = scrollChildren.findIndex(node => node.type === 'Markdown' && node.props?.content === 'Revisá si conviene correrla ahora o después del cierre.')
    const metaIndex = scrollChildren.findIndex(node => node.type === 'Row')
    const sepIndex = scrollChildren.findIndex(node => node.type === 'Separator')
    const contextIndex = scrollChildren.findIndex(node => node.type === 'Box' && node.props?.maxHeight === 240)
    assert.ok(headingIndex !== -1 && restIndex === headingIndex + 1 && metaIndex > restIndex && sepIndex > metaIndex && contextIndex > sepIndex)
    const longContextBox = find240Box()
    assert.ok(longContextBox)
    assert.equal(longContextBox.props.shrink, false)
    assert.ok(JSON.stringify(longContextBox).includes(longWithContext.context.trim()))
    assert.equal(JSON.stringify(longContextBox).includes('Revisá si conviene'), false)

    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Heading' })?.text, '¿Aprobamos el plan?')
    assert.equal(ui.find({ type: 'Markdown' })?.props.content, 'Revisá el paso 2 antes de confirmar.')
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(find240Box(), undefined)
    assert.ok(hasItems(ui.findAll({ type: 'KeyValue' }), [{ label: 'Contexto', value: 'intent/migracion/plan.md', code: true }]))

    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Heading' })?.text, '¿Seguimos?')
    const scrollBox = find240Box()
    assert.ok(scrollBox)
    assert.ok(ui.find({ type: 'Card' }))
    assert.equal(ui.findAll({ type: 'Markdown' }).length, 1)
  } finally {
    ui.unmount()
  }
})

test('REQ-9 identifies sending option by position, keeps it enabled without duplicate sends, and marks footer only for draft', async () => {
  const dup = { ...first, msg_id: 'msg_dup', question: '¿Cuál elegís?', options: ['Misma opción', 'Misma opción'], recommended: null, context: '' }
  let finish!: () => void
  let gate = new Promise<void>(resolve => { finish = resolve })
  const calls: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [dup] }] }),
    responder: async input => { calls.push(input); await gate; return { ok: true } }
  } }) })
  let pending: Promise<void> | undefined
  try {
    await ui.press({ type: 'ListItem', text: /Cuál elegís/ })
    const entryId = JSON.stringify(['alpha', 'msg_dup'])
    const optionItems = ui.findAll({ type: 'ListItem', text: 'Misma opción' })
    assert.equal(optionItems.length, 2)
    assert.ok(ui.findAll({ type: 'ListItem' }).some(node => node.key === `${entryId}:0`))
    assert.ok(ui.findAll({ type: 'ListItem' }).some(node => node.key === `${entryId}:1`))

    pending = ui.press(optionItems[1])
    await new Promise<void>(resolve => setImmediate(resolve))
    const sendingItems = ui.findAll({ type: 'ListItem', text: 'Enviando…' })
    assert.equal(sendingItems.length, 1)
    assert.equal(sendingItems[0].disabled, false)
    assert.equal(ui.find({ type: 'ListItem', text: 'Misma opción' })?.disabled, true)
    assert.equal(ui.find(sendingButton), null)
    assert.equal(ui.find({ type: 'Button', text: 'Sacando…' }), null)
    assert.equal(ui.find(button('Ya resuelta'))?.disabled, true)
    const footerSend = ui.find({ type: 'Button', text: 'Enviar' })
    assert.ok(footerSend)
    assert.equal(footerSend.disabled, true)

    const secondPress = ui.press(sendingItems[0])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls.length, 1)

    finish()
    await Promise.all([pending, secondPress])
  } finally {
    finish?.()
    await pending
    ui.unmount()
  }

  let finishDraft!: () => void
  gate = new Promise<void>(resolve => { finishDraft = resolve })
  const ui2 = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [dup] }] }),
    responder: async input => { calls.push(input); await gate; return { ok: true } }
  } }) })
  let pendingDraft: Promise<void> | undefined
  try {
    await ui2.press({ type: 'ListItem', text: /Cuál elegís/ })
    await ui2.type(input, 'Texto propio')
    pendingDraft = ui2.press(button('Enviar'))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui2.findAll(sendingButton).length, 1)
    assert.equal(ui2.findAll({ type: 'ListItem', text: 'Enviando…' }).length, 0)
    assert.equal(ui2.find({ type: 'Button', text: 'Sacando…' }), null)
    assert.equal(ui2.find(button('Ya resuelta'))?.disabled, true)
    for (const opt of ui2.findAll({ type: 'ListItem', text: 'Misma opción' })) {
      assert.equal(opt.disabled, true)
    }
    finishDraft()
    await pendingDraft
  } finally {
    finishDraft?.()
    await pendingDraft
    ui2.unmount()
  }
})

test('REQ-10 shows Puede que haya llegado on uncertain or timeout, keeps draft and offers tab, and No se envió on confirmed failure', async () => {
  let mode: 'uncertain' | 'timeout' | 'fail' = 'uncertain'
  let q = { ...first }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q] }] }),
    responder: () => {
      if (mode === 'uncertain') return { ok: false, uncertain: true, message: 'No hubo confirmación.' }
      if (mode === 'timeout') throw hostError('timeout', 'Se venció el pedido.')
      throw hostError('action_failed', 'Error definitivo.')
    }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type(input, 'Borrador guardado')

    await ui.press(button('Enviar'))
    let callout = ui.find({ type: 'Callout', text: /No hubo confirmación\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.equal(callout?.props.tone, 'warning')
    assert.equal(ui.valueOf(input), 'Borrador guardado')
    assert.ok(ui.find({ type: 'Heading', text: firstTitle }))
    assert.ok(callout && callout.text.includes('Ir a la pestaña'))

    mode = 'timeout'
    q = { ...first, terminal: null }
    await ui.post('pendientes.changed', { ok: true })
    await ui.press(button('Enviar'))
    callout = ui.find({ type: 'Callout', text: /Se venció el pedido\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.equal(callout?.props.tone, 'warning')
    assert.equal(ui.valueOf(input), 'Borrador guardado')
    assert.ok(callout && callout.text.includes('Pestaña cerrada'))

    mode = 'fail'
    await ui.press(button('Enviar'))
    callout = ui.find({ type: 'Callout', text: /Error definitivo\./ })
    assert.equal(callout?.props.title, 'No se envió')
    assert.equal(callout?.props.tone, 'danger')
    assert.equal(/volver a enviar/i.test(callout?.text ?? ''), false)
    assert.equal(callout?.text.includes('Ir a la pestaña'), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-11 persists closed-elsewhere warning with draft until dismissed and keeps detail on partial, error, or own send', async () => {
  let current = { incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [a, b] }] }
  let failRead = false
  const host = mockHost({ requests: {
    pendientes: () => {
      if (failRead) throw new Error('Fallo temporal')
      return current
    }
  } })
  const ui = await mount(panel, { host })
  let persisted
  try {
    await ui.press(row(a))
    await ui.type(input, 'Mi borrador completo')

    current = { incomplete: true, complete: false, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [b] }] }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find(heading(a)))
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)

    failRead = true
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find(heading(a)))
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)

    failRead = false
    current = { incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [b] }] }
    await ui.post('pendientes.changed', { ok: true })
    const closedCallout = ui.find({ type: 'Callout', text: 'Se cerró en otro lado La pregunta de orq-msg_a ya no está en la cola. Tu borrador no se envió: «Mi borrador completo» Cerrar' })
    assert.equal(closedCallout?.props.tone, 'warning')
    assert.equal(closedCallout?.props.title, 'Se cerró en otro lado')
    persisted = ui.persisted
  } finally {
    ui.unmount()
  }

  const reopened = await mount(panel, { host, persisted })
  try {
    const callout = reopened.find({ type: 'Callout', text: /Tu borrador no se envió: «Mi borrador completo»/ })
    assert.equal(callout?.props.tone, 'warning')
    assert.equal(callout?.props.title, 'Se cerró en otro lado')
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_a'])], 'Mi borrador completo')
    await reopened.press(button('Cerrar'))
    assert.equal(reopened.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_a'])], undefined)
  } finally {
    reopened.unmount()
  }

  let live = [a, b]
  let releaseSend!: () => void
  const pendingSend = new Promise<void>(resolve => { releaseSend = resolve })
  const uiOwn = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: live }] }),
    responder: async () => { await pendingSend; return { ok: true } }
  } }) })
  let sendingOwn: Promise<void> | undefined
  try {
    await uiOwn.press(row(a))
    await uiOwn.type(input, 'Propio')
    sendingOwn = uiOwn.press(button('Enviar'))
    await new Promise<void>(resolve => setImmediate(resolve))
    live = [b]
    const refreshingOwn = uiOwn.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(uiOwn.find(heading(a)))
    assert.equal(uiOwn.find({ type: 'Callout', text: /se cerró en otro lado/ }), null)
    releaseSend()
    await Promise.all([sendingOwn, refreshingOwn])
    assert.equal(uiOwn.find({ type: 'Callout', text: /se cerró en otro lado/ }), null)

    live = []
    await uiOwn.post('pendientes.changed', { ok: true })
    assert.equal(uiOwn.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    assert.deepEqual(uiOwn.persisted.plugin.closedNotices ?? [], [])
    const noDraftNotice = uiOwn.find({
      type: 'Callout',
      text: 'Listo Enviado a orq-msg_a: «Propio». Ahora: orq-msg_b · 1 de 1. La pregunta de orq-msg_b se cerró en otro lado.'
    })
    assert.equal(noDraftNotice?.props.tone, 'success')
    assert.equal(noDraftNotice?.props.title, 'Listo')
    await uiOwn.press({ type: 'IconButton', label: 'Actualizar' })
    assert.equal(uiOwn.find({ type: 'Callout', text: /se cerró en otro lado/ }), null)
  } finally {
    releaseSend()
    await sendingOwn
    uiOwn.unmount()
  }
})

test('REQ-13 shows which origins chose each conflict option and keeps unmatched answers in KeyValue', async () => {
  const conflict = {
    ...first,
    msg_id: 'msg_c_labels',
    options: ['a) CSV', 'b) JSON', 'c) TSV'],
    answers: [
      { text: 'a) CSV', origin: 'supervisor' as const, label: 'a' },
      { text: 'a', origin: 'other' as const, label: 'a' },
      { text: 'b) JSON', origin: 'tab' as const, label: 'b' },
      { text: 'prefiero XML', origin: 'other' as const, label: null },
      { text: 'd) Otra', origin: 'supervisor' as const, label: 'd' }
    ]
  }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', conflicts: [conflict] }] })
  } }) })
  try {
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor y Otro canal' }))
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
    assert.equal(ui.findAll({ type: 'Text', text: /^Elegida por / }).length, 2)
    assert.ok(hasItems(ui.findAll({ type: 'KeyValue' }), [
      { label: 'Otro canal', value: 'prefiero XML' },
      { label: 'Supervisor', value: 'd) Otra' }
    ]))
  } finally {
    ui.unmount()
  }
})

test('REQ-15 shows Pestaña cerrada next to disabled Ir a la pestaña when terminal is null', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha, beta] })
  } }) })
  try {
    await ui.press(firstRow)
    assert.equal(ui.find(tab)?.disabled, false)
    assert.equal(ui.find({ type: 'Text', text: 'Pestaña cerrada' }), null)

    await ui.press(button('← Pendientes'))
    await ui.press(secondRow)
    assert.equal(ui.find(tab)?.disabled, true)
    const closedText = ui.find({ type: 'Text', text: 'Pestaña cerrada' })
    assert.ok(closedText)
    assert.equal(closedText.props.muted, true)
    assert.equal(closedText.props.size, 'sm')
  } finally {
    ui.unmount()
  }
})

test('REQ-4 renders two-line rows with up to 76 characters without truncate and metadata below', async () => {
  const long90 = '¿Querés que migremos ahora el esquema de usuarios y pedidos a la tabla nueva antes de desplegar la aplicación?'
  const oldTime = new Date(Date.now() - 25 * 3_600_000).toISOString()
  const conflict = {
    ...first,
    msg_id: 'msg_long_90',
    question: long90,
    orchestrator: 'orq-demo',
    created_at: oldTime,
    answers: [{ text: 'sí', origin: 'supervisor' as const, label: null }]
  }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', conflicts: [conflict] }] })
  } }) })
  try {
    const rowNode = ui.find({ type: 'ListItem', text: /¿Querés que migremos/ })
    assert.ok(rowNode)
    const rowTitle = ui.find({ type: 'Text', text: /^¿Querés que migremos.*…$/ })
    assert.ok(rowTitle)
    assert.ok(rowTitle.text.length <= 76)
    assert.equal(rowTitle.props.truncate, undefined)
    const who = ui.find({ type: 'Text', text: 'demo' })
    assert.equal(who?.props.muted, true)
    assert.equal(who?.props.size, 'xs')
    assert.equal(who?.props.truncate, true)
    assert.equal(ui.find({ type: 'Badge', text: 'Conflicto' })?.props.tone, 'danger')
    const rel = ui.findAll({ type: 'RelativeTime' }).find(node => node.props.format === 'duration')
    assert.equal(rel?.props.tone, 'warning')
    const tree = ui.tree() as { children: unknown[] }
    const listItem = JSON.stringify(tree).indexOf(rowTitle.text)
    const metaPos = JSON.stringify(tree).indexOf('"demo"')
    assert.ok(listItem !== -1 && metaPos > listItem)
    await ui.press(rowNode)
    assert.ok(ui.find({ type: 'Heading', text: long90 }))
  } finally {
    ui.unmount()
  }
})

test('configuration is beside refresh and opens above the queue', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending: [] } })
  } }) })
  try {
    const buttons = ui.findAll({ type: 'IconButton' })
    assert.deepEqual(buttons.map(node => node.props.label), ['Actualizar', 'Configuración', 'Plegar Demo'])
    assert.equal(ui.find(restartButton), null)
    await ui.press(settingsButton)
    assert.equal(ui.findAll({ type: 'Switch' }).length, 3)
    assert.ok(ui.find(restartButton))
    assert.equal(ui.find({ text: /Al celular:/ }), null)
    assert.ok(ui.find(row(a)))
  } finally { ui.unmount() }
})

test('shows top retry error above the queue even when collapsible is closed', async () => {
  let failRetry = true
  const bot: BotStatus = { stale: [], pending: [{ msgId: 'msg_a', state: 'envio_sin_confirmar' }] }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot' }), bot }),
    bot: () => {
      if (failRetry) throw new Error('Sin conexión con el bot.')
      return { stale: [], pending: [] }
    }
  } }) })
  try {
    assert.equal(ui.find(restartButton), null)
    await ui.press(retryBotButton)
    const errCallout = ui.find({ type: 'Callout', text: /Sin conexión con el bot\./ })
    assert.equal(errCallout?.props.tone, 'danger')
    assert.ok(ui.find(retryBotButton))

    failRetry = false
    await ui.press(retryBotButton)
    assert.equal(ui.find({ type: 'Callout', text: /Sin conexión con el bot\./ }), null)
    assert.equal(ui.find(retryBotButton), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-7 uses singular title for one pending item, opens queued items only, and keeps retry outside ListItem', async () => {
  const bot: BotStatus = { stale: [], pending: [
    { msgId: 'msg_a', state: 'envio_sin_confirmar' },
    { msgId: 'msg_gone', state: 'rechazada', reason: 'opcion_invalida' }
  ] }
  let currentBot = bot
  let failRetry = false
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot' }), bot: currentBot }),
    bot: input => {
      requests.push(input)
      if (failRetry) throw new Error('No se pudo reintentar.')
      currentBot = { ...currentBot, pending: currentBot.pending.filter(item => item.msgId !== input.retry) }
      return { ...currentBot }
    }
  } }) })
  try {
    const botList = ui.find({ type: 'List', label: 'Pendientes del bot' })
    assert.ok(botList)
    assert.equal(ui.findAll(retryBotButton).length, 1)
    const hasButtonInsideListItem = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false
      const item = node as { type?: string; children?: unknown[] }
      if (item.type === 'ListItem') return JSON.stringify(item).includes('"Button"')
      return Array.isArray(item.children) && item.children.some(hasButtonInsideListItem)
    }
    assert.equal(hasButtonInsideListItem(ui.tree()), false)
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
    const goneItem = ui.find({ type: 'ListItem', text: /Elección rechazada/ })
    assert.ok(goneItem)
    assert.equal(goneItem.props.onPress, undefined)
    await assert.rejects(() => ui.press(goneItem))
    assert.ok(ui.find({ text: 'La elección no coincide con una opción válida.' }))

    const queuedItem = ui.find({ type: 'ListItem', text: /Envío sin confirmar/ })
    assert.ok(queuedItem)
    assert.ok(queuedItem.props.onPress)
    await ui.press(queuedItem)
    assert.ok(ui.find(heading(a)))
    await ui.press(button('← Pendientes'))

    failRetry = true
    await ui.press(retryBotButton)
    assert.equal(ui.find({ type: 'Callout', text: /No se pudo reintentar\./ })?.props.tone, 'danger')
    failRetry = false
    await ui.press(retryBotButton)
    assert.deepEqual(requests, [{ retry: 'msg_a' }, { retry: 'msg_a' }])
    assert.ok(ui.findAll({ type: 'Callout' }).some(node => node.props.title === 'El bot necesita que revises 1 pregunta'))
  } finally {
    ui.unmount()
  }
})

test('REQ-8 shows restart tooltip and distinguishes saved, timeout, and failed restart responses', async () => {
  let mode: 'saved' | 'timeout' | 'error' = 'saved'
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending: [] } }),
    bot: () => {
      if (mode === 'timeout') throw hostError('timeout', 'El plugin aún no pudo confirmar el cambio del bot.')
      if (mode === 'error') throw new Error('Error al reiniciar.')
      return { stale: [], pending: [] }
    }
  } }) })
  try {
    await ui.press(settingsButton)
    const btn = ui.find(restartButton)
    assert.ok(btn)
    const tip = String(btn.props.tooltip ?? '')
    assert.match(tip, /chat nuevo/i)
    assert.match(tip, /contexto/i)
    assert.match(tip, /ninguna pregunta espera/i)
    assert.match(tip, /chat anterior.*siguen respondiendo/i)

    await ui.press(restartButton)
    assert.equal(ui.find({ type: 'Callout', text: /^Reinicio pedido:/ })?.props.tone, 'success')

    mode = 'timeout'
    await ui.press(restartButton)
    const timeoutCallout = ui.find({ type: 'Callout', text: /El plugin aún no pudo confirmar el cambio del bot\./ })
    assert.equal(timeoutCallout?.props.tone, 'danger')
    assert.equal(timeoutCallout?.props.title, 'No se pudo completar la acción del bot')
    assert.equal(ui.find({ type: 'Callout', text: /^Reinicio pedido:/ }), null)

    mode = 'error'
    await ui.press(restartButton)
    assert.equal(ui.find({ type: 'Callout', text: /Error al reiniciar\./ })?.props.tone, 'danger')
    assert.equal(ui.find({ type: 'Callout', text: /El plugin aún no pudo confirmar/ }), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-12 orders project groups by oldest question and updates next item and i / n after reply', async () => {
  const q1 = { ...first, msg_id: 'msg_1', orchestrator: 'orq-alpha', question: 'Primera alpha', created_at: '2026-12-08T12:00:00Z', options: ['a) Sí'], recommended: null, context: '' }
  const q3 = { ...q1, msg_id: 'msg_3', question: 'Segunda alpha', created_at: '2026-12-08T14:00:00Z' }
  const q2 = { ...q1, msg_id: 'msg_2', orchestrator: 'orq-beta', question: 'Única beta', created_at: '2026-12-08T13:00:00Z' }
  const pAlpha = { ...empty, id: 'alpha', name: 'alpha', questions: [q3, q1] }
  const pBeta = { ...empty, id: 'beta', name: 'beta', questions: [q2] }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [pBeta, pAlpha] }),
    responder: () => ({ ok: true })
  } }) })
  try {
    assert.deepEqual(ui.findAll({ type: 'ListItem' }).map(node => node.text.split(' ')[0]), ['Primera', 'Segunda', 'Única'])
    await ui.press({ type: 'ListItem', text: /Primera alpha/ })
    assert.ok(ui.find({ text: '1 / 3' }))
    await ui.press({ type: 'ListItem', text: 'a) Sí' })
    assert.ok(ui.find({ type: 'Heading', text: 'Única beta' }))
    assert.ok(ui.find({ text: '1 / 2' }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-alpha: «a) Sí»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
  } finally {
    ui.unmount()
  }
})

test('N1 sets shrink={false} on the 240 px context scroll Box without wrapping question rest inside it', async () => {
  const withContext = { ...second, msg_id: 'msg_n1_ctx', question: '¿Seguimos con el despliegue?', context: 'Detalle extenso '.repeat(30) }
  const multilineOnly = { ...second, msg_id: 'msg_n1_rest', question: '¿Aplicamos?\n\nPaso 1\nPaso 2', context: '' }
  const longWithContext = { ...second, msg_id: 'msg_n1_both', question: '¿Aplicamos?\n\nPaso 1\nPaso 2', context: 'Detalle extenso '.repeat(30) }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [withContext, multilineOnly, longWithContext] }] })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos con el despliegue\?/ })
    let contextBox = ui.findAll({ type: 'Box' }).find(node => node.props.maxHeight === 240 && node.props.scroll === 'y')
    assert.ok(contextBox)
    assert.equal(contextBox.props.shrink, false)

    await ui.press(nextButton)
    contextBox = ui.findAll({ type: 'Box' }).find(node => node.props.maxHeight === 240 && node.props.scroll === 'y')
    assert.equal(contextBox, undefined)
    assert.equal(ui.find({ type: 'Card' }), null)
    assert.equal(ui.find({ type: 'Markdown' })?.props.content, 'Paso 1\nPaso 2')

    await ui.press(nextButton)
    contextBox = ui.findAll({ type: 'Box' }).find(node => node.props.maxHeight === 240 && node.props.scroll === 'y')
    assert.ok(contextBox)
    assert.equal(contextBox.props.shrink, false)
    assert.equal(JSON.stringify(contextBox).includes('Paso 1'), false)
  } finally {
    ui.unmount()
  }
})

test('N4 keys the scrollable detail Box by question id so each question opens with a fresh scroll container', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot([a, b]) } }) })
  try {
    await ui.press(row(a))
    const detailScrollA = ui.findAll({ type: 'Box' }).find(node => node.props.grow === true && node.props.scroll === 'y')
    assert.equal(detailScrollA?.key, JSON.stringify(['demo', 'msg_a']))

    await ui.press(nextButton)
    const detailScrollB = ui.findAll({ type: 'Box' }).find(node => node.props.grow === true && node.props.scroll === 'y')
    assert.equal(detailScrollB?.key, JSON.stringify(['demo', 'msg_b']))
    assert.notEqual(detailScrollB?.key, detailScrollA?.key)
  } finally {
    ui.unmount()
  }
})

test('N5 labels Reintentar with the question title whenever the bot has multiple pending items, even with one retryable', async () => {
  let pending: BotStatus['pending'] = [{ msgId: 'msg_a', state: 'envio_sin_confirmar' }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a, b]), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending } })
  } }) })
  try {
    const findRetryRow = () => {
      type TreeNode = { type?: string; props?: Record<string, unknown>; children?: (TreeNode | string)[] }
      const rows: TreeNode[] = []
      const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return
        const n = node as TreeNode
        if (n.type === 'Row' && JSON.stringify(n).includes('"Reintentar"')) rows.push(n)
        if (Array.isArray(n.children)) n.children.forEach(walk)
      }
      walk(ui.tree())
      return rows[0] ?? null
    }
    const singleRow = findRetryRow()
    assert.equal(singleRow?.props?.justify, 'start')
    assert.equal(JSON.stringify(singleRow).includes('Pregunta msg_a'), false)

    pending = [
      { msgId: 'msg_a', state: 'envio_sin_confirmar' },
      { msgId: 'msg_b', state: 'respuesta_sin_confirmar', reason: 'fallo_envio' }
    ]
    await ui.post('pendientes.changed', { ok: true })
    const multiRow = findRetryRow()
    assert.equal(multiRow?.props?.justify, 'between')
    assert.ok(JSON.stringify(multiRow).includes('Pregunta msg_a'))
  } finally {
    ui.unmount()
  }
})

test('N7 sets descriptive Callout titles Listo, Se cerró en otro lado, and Sacar sin avisar without repeating them in body text', async () => {
  let questions = [a, b]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot(questions),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press(row(a))
    await ui.press(button('Ya resuelta'))
    const confirmBody = ui.find({ type: 'Text', text: /^orq-msg_a no recibe nada\./ })
    const confirmCallout = ui.find({ type: 'Callout', text: /orq-msg_a no recibe nada\./ })
    assert.equal(confirmCallout?.props.title, 'Sacar sin avisar')
    assert.equal(confirmCallout?.props.tone, 'warning')
    assert.ok(confirmBody)
    assert.equal(/sacar sin avisar/i.test(confirmBody.text), false)

    await ui.press(confirm)
    const noticeBody = ui.find({ type: 'Text', text: /^Marcada como resuelta:/ })
    const noticeCallout = ui.find({ type: 'Callout', text: /Marcada como resuelta:/ })
    assert.equal(noticeCallout?.props.title, 'Listo')
    assert.equal(noticeCallout?.props.tone, 'success')
    assert.ok(noticeBody)
    assert.equal(/listo/i.test(noticeBody.text), false)

    await ui.type(input, 'Borrador N7')
    questions = []
    await ui.post('pendientes.changed', { ok: true })
    const closedBody = ui.find({ type: 'Text', text: 'La pregunta de orq-msg_b ya no está en la cola. Tu borrador no se envió: «Borrador N7»' })
    const closedCallout = ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado')
    assert.ok(closedCallout)
    assert.equal(closedCallout.props.tone, 'warning')
    assert.ok(closedBody)
    assert.equal(/se cerró en otro lado/i.test(closedBody.text), false)
  } finally {
    ui.unmount()
  }
})

test('N2 joins lines and cuts list row titles at 76 chars on a word boundary with ellipsis without stopping at sentence ends, while keeping REQ-5 detail headings unchanged', async () => {
  const affirmation = {
    ...second,
    msg_id: 'msg_n2_afirma',
    orchestrator: 'orq-afirma',
    question: 'El informe ya está en main (abc1234). Cuando vuelvas con los cambios revisados de la rama, ¿cómo te fue?',
    created_at: '2026-12-08T13:00:00Z'
  }
  const longAffirmation = {
    ...second,
    msg_id: 'msg_n2_long',
    orchestrator: 'orq-largo',
    question: 'El informe ya está en main (abc1234). ' +
      'Cuando vuelvas con los cambios revisados, necesito que verifiques todas las pruebas de integración pendientes en el entorno local antes de cerrar la rama, ¿cómo te fue?',
    created_at: '2026-12-08T13:30:00Z'
  }
  const multiline = {
    ...second,
    msg_id: 'msg_n2_multi',
    question: 'Terminé la limpieza de ramas viejas.\n¿Borro los tres worktrees y las dos ramas remotas?',
    created_at: '2026-12-08T14:00:00Z'
  }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [affirmation, longAffirmation, multiline] }] })
  } }) })
  try {
    const expectedShortRow = 'El informe ya está en main (abc1234). Cuando vuelvas con los cambios…'
    assert.ok(expectedShortRow.length <= 76)
    const afirmaText = ui.find({ type: 'Text', text: expectedShortRow })
    assert.ok(afirmaText)
    assert.equal(afirmaText.props.truncate, undefined)
    // Both rows share their first 76 characters.
    assert.equal(ui.findAll({ type: 'Text', text: expectedShortRow }).length, 2)
    assert.ok(ui.find({ type: 'Text', text: 'Terminé la limpieza de ramas viejas. ¿Borro los tres worktrees y las dos…' }))

    await ui.press({ type: 'ListItem', text: /afirma/ })
    assert.equal(ui.find({ type: 'Heading' })?.text, affirmation.question)

    await ui.press(nextButton)
    assert.equal(ui.find({ type: 'Heading' })?.text, 'El informe ya está en main (abc1234).')
    assert.equal(
      ui.find({ type: 'Markdown' })?.props.content,
      'Cuando vuelvas con los cambios revisados, necesito que verifiques todas las pruebas de integración pendientes en el entorno local antes de cerrar la rama, ¿cómo te fue?'
    )
  } finally {
    ui.unmount()
  }
})

test('N6 shows Sacando… during Ya resuelta and disables Reiniciar chat del bot while botBusy', async () => {
  let resolveResponder!: () => void
  const responderGate = new Promise<void>(resolve => { resolveResponder = resolve })
  let resolveBot!: () => void
  const botGate = new Promise<void>(resolve => { resolveBot = resolve })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a, b]), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending: [] } }),
    responder: async () => { await responderGate; return { ok: true } },
    bot: async () => {
      await botGate
      return { stale: [], pending: [] }
    }
  } }) })
  let botPending: Promise<void> | undefined
  let resolvePending: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    botPending = ui.press(restartButton)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(restartButton)?.disabled, true)
    assert.equal(ui.find({ type: 'Text', text: 'Guardando…' }), null)
    resolveBot()
    await botPending
    assert.equal(ui.find(restartButton)?.disabled, false)
    assert.ok(ui.find({ type: 'Callout', text: /^Reinicio pedido:/ }))

    await ui.press(row(a))
    await ui.press(button('Ya resuelta'))
    resolvePending = ui.press(confirm)
    await new Promise<void>(resolve => setImmediate(resolve))
    const sacando = ui.find({ type: 'Button', text: 'Sacando…' })
    assert.ok(sacando)
    assert.equal(sacando.disabled, true)
    assert.equal(ui.find(button('Ya resuelta')), null)
    assert.equal(ui.find(confirm), null)
    resolveResponder()
    await resolvePending
    assert.ok(ui.find(heading(b)))
  } finally {
    resolveBot?.()
    resolveResponder?.()
    await Promise.allSettled([botPending, resolvePending])
    ui.unmount()
  }
})

test('N8 guides the user under Puede que haya llegado depending on whether the tab is open or closed', async () => {
  let q = { ...first }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q] }] }),
    responder: () => ({ ok: false, uncertain: true, message: 'No hubo confirmación.' })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type(input, 'Mi respuesta')
    await ui.press(button('Enviar'))
    let callout = ui.find({ type: 'Callout', text: /No hubo confirmación\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.ok(callout?.text.includes('Fijate en la pestaña si llegó antes de volver a enviar.'))
    assert.equal(callout?.text.includes('Volvé a Pendientes y actualizá: si ya no está, no la reenvíes.'), false)

    q = { ...first, terminal: null }
    await ui.post('pendientes.changed', { ok: true })
    await ui.press(button('Enviar'))
    callout = ui.find({ type: 'Callout', text: /No hubo confirmación\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.ok(callout?.text.includes('Volvé a Pendientes y actualizá: si ya no está, no la reenvíes.'))
    assert.equal(callout?.text.includes('Fijate en la pestaña'), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-12 puts the last project first when it holds the oldest question', async () => {
  const newer = { ...first, msg_id: 'msg_new', question: 'Más nueva', created_at: '2026-12-08T15:00:00Z', context: '' }
  const older = { ...first, msg_id: 'msg_old', question: 'Más vieja', created_at: '2026-12-08T10:00:00Z', context: '' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [
      { ...empty, id: 'alpha', name: 'alpha', questions: [newer] },
      { ...empty, id: 'beta', name: 'beta', questions: [older] }
    ] })
  } }) })
  try {
    assert.deepEqual(ui.findAll({ type: 'List' }).map(node => node.label), ['beta', 'alpha'])
    assert.deepEqual(ui.findAll({ type: 'ListItem' }).map(node => node.text.split(' ').slice(0, 2).join(' ')), ['Más vieja', 'Más nueva'])
    await ui.press({ type: 'ListItem', text: /Más vieja/ })
    assert.ok(ui.find({ text: '1 / 2' }))
  } finally {
    ui.unmount()
  }
})

test('restart in configuration preserves ghost button and hides when menu closes', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture({ kind: 'bot' }), bot: { stale: [], pending: [] } })
  } }) })
  try {
    assert.equal(ui.find(restartButton), null)
    await ui.press(settingsButton)
    assert.equal(ui.find({ type: 'Row', text: 'Reiniciar chat del bot' })?.props.justify, 'end')
    assert.equal(ui.find(restartButton)?.props.variant, 'ghost')
    assert.equal(ui.find(restartButton)?.props.icon, undefined)
    await ui.press(settingsButton)
    assert.equal(ui.find(restartButton), null)
  } finally { ui.unmount() }
})

test('REQ-11 (A): closed question without draft or with whitespace-only draft shows Pregunta cerrada common notice without warning', async () => {
  let questions = [a, b]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => snapshot(questions)
  } }) })
  try {
    await ui.press(row(a))
    questions = [b]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    const emptyDraftCallout = ui.find({ type: 'Callout', text: 'Pregunta cerrada La pregunta de orq-msg_a se cerró en otro lado.' })
    assert.ok(emptyDraftCallout)
    assert.equal(emptyDraftCallout.props.title, 'Pregunta cerrada')
    assert.equal(emptyDraftCallout.props.tone, 'neutral')

    await ui.press(row(b))
    await ui.type(input, '   ')
    questions = []
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    assert.deepEqual(ui.persisted.plugin.closedNotices ?? [], [])
    assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[JSON.stringify(['demo', 'msg_b'])], undefined)
    const spaceDraftCallout = ui.find({ type: 'Callout', text: 'Pregunta cerrada La pregunta de orq-msg_b se cerró en otro lado.' })
    assert.ok(spaceDraftCallout)
    assert.equal(spaceDraftCallout.props.title, 'Pregunta cerrada')
    assert.equal(spaceDraftCallout.props.tone, 'neutral')
  } finally {
    ui.unmount()
  }
})

test('REQ-11 (B): closing the auto-advanced question without draft appends the closed notice to the sent notice', async () => {
  const q1 = { ...first, msg_id: 'msg_b1', orchestrator: 'orq-uno', question: '¿Primera?', options: ['a) Sí'], recommended: null, context: '' }
  const q2 = { ...first, msg_id: 'msg_b2', orchestrator: 'orq-dos', question: '¿Segunda?', created_at: '2026-12-08T14:00:00Z', options: ['a) No'], recommended: null, context: '' }
  let questions = [q1, q2]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions }] }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /¿Primera\?/ })
    await ui.press({ type: 'ListItem', text: 'a) Sí' })
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))
    assert.equal(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-uno: «a) Sí»' })?.props.tone, 'success')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))

    questions = []
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.ok(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-uno: «a) Sí». La pregunta de orq-dos se cerró en otro lado.' }))
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
  } finally {
    ui.unmount()
  }
})
test('REQ-7: while Reiniciar chat del bot is in flight, button is disabled without Guardando… and hides if channel leaves bot', async () => {
  let resolveRestart!: () => void
  const restartGate = new Promise<void>(resolve => { resolveRestart = resolve })
  let channel: import('../src/protocol').ChannelStatus = { kind: 'bot' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot([a]), channels: channelFixture(channel), bot: { stale: [], pending: [] } }),
    bot: async () => {
      await restartGate
      return { stale: [], pending: [] }
    }
  } }) })
  let restartPending: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    restartPending = ui.press(restartButton)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(restartButton)?.disabled, true)
    assert.equal(ui.find({ type: 'Text', text: 'Guardando…' }), null)
    assert.equal(ui.find({ type: 'Button', text: 'Guardando…' }), null)

    resolveRestart()
    await restartPending
    assert.equal(ui.find(restartButton)?.disabled, false)
    assert.ok(ui.find({ type: 'Callout', text: /^Reinicio pedido:/ }))

    channel = { kind: 'telegram', delivering: true }
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(restartButton), null)
    assert.equal(ui.find(restartButton), null)
  } finally {
    resolveRestart?.()
    await Promise.allSettled([restartPending])
    ui.unmount()
  }
})

test('REQ-10 (D): uncertain delivery without an open tab tells user to return to Pendientes and refresh', async () => {
  const closedTab = { ...first, msg_id: 'msg_no_tab', terminal: null }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [closedTab] }] }),
    responder: () => ({ ok: false, uncertain: true, message: 'No hubo confirmación.' })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /¿Importamos/ })
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    const callout = ui.find({ type: 'Callout', text: /No hubo confirmación\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.equal(callout?.props.tone, 'warning')
    assert.ok(callout?.text.includes('Volvé a Pendientes y actualizá: si ya no está, no la reenvíes.'))
    assert.equal(callout?.text.includes('Actualizá antes de volver a enviar.'), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-11 (E): successful reply on a returning question clears its stale closedNotices warning', async () => {
  let projects = [{ ...empty, id: 'alpha', name: 'alpha', questions: [a], conflicts: [] as typeof alpha.conflicts }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press(row(a))
    await ui.type(input, 'Borrador que luego se envía')

    projects = [{ ...empty, id: 'alpha', name: 'alpha', questions: [], conflicts: [] }]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /Tu borrador no se envió: «Borrador que luego se envía»/ }))

    const conflict = {
      ...a,
      answers: [
        { text: 'a) CSV', origin: 'supervisor' as const, label: 'a' },
        { text: 'b) JSON', origin: 'tab' as const, label: 'b' }
      ]
    }
    projects = [{ ...empty, id: 'alpha', name: 'alpha', questions: [], conflicts: [conflict] }]
    await ui.post('pendientes.changed', { ok: true })

    await ui.press(row(a))
    assert.equal(ui.valueOf(input), 'Borrador que luego se envía')
    await ui.press(button('Enviar'))

    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado'), undefined)
    assert.equal(ui.find({ type: 'Callout', text: /Tu borrador no se envió/ }), null)
    assert.deepEqual(ui.persisted.plugin.closedNotices ?? [], [])
  } finally {
    ui.unmount()
  }
})

test('menu opens from more button; saved switches and keyboard-operable controls follow header order', async () => {
  const channels = channelView('panel', 'telegram')
  channels.entrega.telegram = 'no'
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels })
  } }) })
  try {
    assert.equal(ui.find({ type: 'Switch' }), null)
    const more = { type: 'IconButton', label: 'Configuración' }
    assert.equal(ui.find(more)?.props.icon, 'more')
    await ui.press(more)
    const switches = ui.findAll({ type: 'Switch' })
    assert.deepEqual(switches.map(node => [node.props.label, node.props.checked]), [
      ['Ventana en el chat del supervisor', true], ['Bot de Orca', false], ['Telegram', true]
    ])
    assert.ok(ui.find({ text: 'Avisos por: Ventana en el chat del supervisor, Telegram' }))
    assert.ok(ui.find({ text: 'Entrega: sí' }))
    assert.ok(ui.find({ text: 'Entrega: no' }))
    assert.equal(ui.find({ type: 'Collapsible', label: 'Bot del celular' }), null)
    assert.equal(ui.find(restartButton), null)
    await ui.press(more)
    assert.equal(ui.find({ type: 'Switch' }), null)
  } finally { ui.unmount() }
})

test('switch shows saved state and reverts on failure with notice', async () => {
  let channels = channelView('panel')
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels }),
    canales: input => {
      requests.push(input)
      if (requests.length === 1) throw hostError('action_failed', 'No se pudo guardar.')
      channels = input.op === 'apagar' ? channelView('panel') : channelView('panel', 'bot')
      return channels
    }
  } }) })
  const botSwitch = { type: 'Switch', label: 'Bot de Orca' }
  try {
    await ui.press({ type: 'IconButton', label: 'Configuración' })
    await ui.toggle(botSwitch)
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    assert.ok(ui.find({ text: 'No se pudo guardar.' }))
    await ui.toggle(botSwitch)
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.ok(ui.find(restartButton))
    await ui.toggle(botSwitch)
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    assert.equal(ui.find(restartButton), null)
    assert.deepEqual(requests, [{ op: 'prender', canal: 'bot' }, { op: 'prender', canal: 'bot' }, { op: 'apagar', canal: 'bot' }])
  } finally { ui.unmount() }
})

test('menu hides earlier question prompt when zero are waiting', async () => {
  const channels = channelView('telegram')
  channels.pendientes = [{ canal: 'telegram', id: 'telegram-activation', cantidad: 0 }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels })
  } }) })
  try {
    await ui.press(settingsButton)
    assert.ok(ui.find({ type: 'Switch', label: 'Telegram' }))
    assert.equal(ui.find({ type: 'Text', text: /anteriores/ }), null)
    assert.equal(ui.find(button('Sí')), null)
    assert.equal(ui.find(button('No')), null)
  } finally { ui.unmount() }
})

for (const canal of ['telegram', 'bot'] as const) {
  test('menu actions heading follows bot activation: ' + canal, async () => {
    const channels = channelView(canal)
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ ...snapshot(), channels })
    } }) })
    try {
      await ui.press(settingsButton)
      assert.equal(Boolean(ui.find({ type: 'Heading', text: 'Acciones' })), canal === 'bot')
      assert.equal(Boolean(ui.find(restartButton)), canal === 'bot')
    } finally { ui.unmount() }
  })
}

test('menu shows earlier question prompt when one is waiting', async () => {
  const channels = channelView('telegram')
  channels.pendientes = [{ canal: 'telegram', id: 'telegram-activation', cantidad: 1 }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels })
  } }) })
  try {
    await ui.press(settingsButton)
    assert.ok(ui.find({ type: 'Text', text: '¿Mandar a Telegram la pregunta que ya estaba abierta?' }))
    assert.ok(ui.find(button('Sí')))
    assert.ok(ui.find(button('No')))
  } finally { ui.unmount() }
})

test('menu shows earlier question prompt when two are waiting', async () => {
  const channels = channelView('telegram')
  channels.pendientes = [{ canal: 'telegram', id: 'telegram-activation', cantidad: 2 }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels })
  } }) })
  try {
    await ui.press(settingsButton)
    assert.ok(ui.find({ type: 'Text', text: '¿Mandar a Telegram las 2 preguntas que ya estaban abiertas?' }))
    assert.ok(ui.find(button('Sí')))
    assert.ok(ui.find(button('No')))
  } finally { ui.unmount() }
})

test('menu asks about earlier questions without an unknown count', async () => {
  const channels = channelView('telegram')
  channels.pendientes = [{ canal: 'telegram', id: 'telegram-activation', cantidad: null }]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels })
  } }) })
  try {
    await ui.press(settingsButton)
    assert.ok(ui.find({ type: 'Text', text: '¿Mandar a Telegram las preguntas que ya estaban abiertas?' }))
    assert.ok(ui.find(button('Sí')))
    assert.ok(ui.find(button('No')))
  } finally { ui.unmount() }
})

test('pending earlier question answers si and no with activation id', async () => {
  const channels = channelView('bot', 'telegram')
  channels.pendientes = [{ canal: 'bot', id: 'bot-activation', cantidad: 2 }, { canal: 'telegram', id: 'telegram-activation', cantidad: 3 }]
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels }),
    canales: input => {
      requests.push(input)
      channels.pendientes = channels.pendientes.filter(p => p.canal !== input.canal)
      return { ...channels }
    }
  } }) })
  try {
    await ui.press({ type: 'IconButton', label: 'Configuración' })
    assert.ok(ui.find({ type: 'Text', text: '¿Mandar al bot de Orca las 2 preguntas que ya estaban abiertas?' }))
    await ui.press({ type: 'Button', testId: 'bot-activation:si' })
    assert.ok(ui.find({ text: '¿Mandar a Telegram las 3 preguntas que ya estaban abiertas?' }))
    await ui.press({ type: 'Button', testId: 'telegram-activation:no' })
    assert.deepEqual(requests, [
      { op: 'anteriores', canal: 'bot', id: 'bot-activation', respuesta: 'si' },
      { op: 'anteriores', canal: 'telegram', id: 'telegram-activation', respuesta: 'no' }
    ])
  } finally { ui.unmount() }
})

test('stale line retries only when bot is on; legacy canal warning and sin avisos line', async () => {
  let channels = channelView('bot')
  channels.legacyWritten = true
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels, bot: { stale: ['msg_a'], pending: [] } }),
    bot: input => { requests.push(input); return { stale: [], pending: [] } }
  } }) })
  try {
    assert.ok(ui.find({ text: /skill vieja/i }))
    await ui.press({ type: 'IconButton', label: 'Configuración' })
    assert.ok(ui.find({ text: '1 no se reenvió: envío anterior sin confirmar' }))
    await ui.press(retryBotButton)
    assert.deepEqual(requests, [{ retry: 'msg_a' }])
    channels = channelView()
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ text: 'Sin avisos' }))
    assert.equal(ui.find(restartButton), null)
    assert.equal(ui.find(retryBotButton), null)
    assert.ok(ui.find(row(a)))
  } finally { ui.unmount() }
})

function channelView(...active: Channel[]): Extract<ChannelsView, { kind: 'ok' }> {
  return {
    kind: 'ok',
    activos: Object.fromEntries(active.map(canal => [canal, { id: canal + '-activation', desdeMs: 0, anteriores: 'no', por: 'menu' }])),
    legacyWritten: false,
    entrega: {},
    pendientes: []
  }
}

test('expired earlier question refreshes without enabling the channel and reports venció', async () => {
  let channels = channelView('telegram')
  channels.pendientes = [{ canal: 'telegram', id: 'telegram-activation', cantidad: 1 }]
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels }),
    canales: input => {
      requests.push(input)
      channels = channelView()
      throw hostError('conflict', 'La pregunta de anteriores venció.')
    }
  } }) })
  try {
    await ui.press(settingsButton)
    await ui.press({ type: 'Button', testId: 'telegram-activation:si' })
    assert.ok(ui.find({ text: 'La pregunta de anteriores venció.' }))
    assert.equal(ui.find({ type: 'Switch', label: 'Telegram' })?.props.checked, false)
    assert.equal(ui.find(button('Sí')), null)
    assert.deepEqual(requests, [{ op: 'anteriores', canal: 'telegram', id: 'telegram-activation', respuesta: 'si' }])
  } finally { ui.unmount() }
})

test('a late menu reply must not overwrite a newer refresh after an external disable', { timeout: 4000 }, async () => {
  const gate = Promise.withResolvers<ChannelsView>()
  const started = Promise.withResolvers<void>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [], incomplete: false, complete: true, channels: ++reads === 1 ? channelView('panel') : channelView() }),
    canales: async () => {
      started.resolve()
      return gate.promise
    }
  } }) })
  const bot = { type: 'Switch', label: 'Bot de Orca' }
  try {
    await ui.press({ type: 'IconButton', label: 'Configuración' })
    const changing = ui.toggle(bot)
    await started.promise
    // canal command read the on state, then chat turned it off before the response arrived.
    const refreshed = ui.post('pendientes.changed', { ok: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(reads, 2)
    assert.ok(ui.find({ text: 'Sin avisos' }))
    assert.equal(ui.find(bot)?.props.checked, false)
    gate.resolve(channelView('bot'))
    await Promise.all([changing, refreshed])
    assert.equal(ui.find(bot)?.props.checked, false)
  } finally { gate.resolve(channelView('bot')); ui.unmount() }
})

test('switch shows worker reply and stays usable before reread finishes', { timeout: 4000 }, async () => {
  let reads = 0
  const rereadStarted = Promise.withResolvers<void>()
  const rereadGate = Promise.withResolvers<ChannelsView>()
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel') }
      rereadStarted.resolve()
      return { ...snapshot(), channels: await rereadGate.promise }
    },
    canales: input => {
      requests.push(input)
      return input.op === 'prender' ? channelView('panel', 'bot') : channelView('panel')
    }
  } }) })
  const botSwitch = { type: 'Switch', label: 'Bot de Orca' }
  let firstToggle: Promise<void> | undefined
  let secondToggle: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    firstToggle = ui.toggle(botSwitch)
    await new Promise<void>(resolve => setImmediate(resolve))
    const posted = ui.post('pendientes.changed', { ok: true })
    await rereadStarted.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.equal(Boolean(ui.find(botSwitch)?.props.disabled), false)
    assert.ok(ui.find({ type: 'Text', text: /^Avisos por:.*Bot de Orca/ }))
    secondToggle = ui.toggle(botSwitch)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    assert.deepEqual(requests, [{ op: 'prender', canal: 'bot' }, { op: 'apagar', canal: 'bot' }])
    rereadGate.resolve(channelView('panel'))
    await Promise.all([firstToggle, secondToggle, posted])
  } finally {
    rereadGate.resolve(channelView('panel'))
    await Promise.allSettled([firstToggle, secondToggle])
    ui.unmount()
  }
})

test('switch and Avisos por use Ventana en el chat del supervisor', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels: channelView('panel', 'telegram') })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Text', text: 'Avisos por: Ventana en el chat del supervisor, Telegram' }))
    await ui.press(settingsButton)
    assert.equal(ui.find({ type: 'Switch', label: 'Ventana en el chat del supervisor' })?.props.checked, true)
    assert.equal(ui.find({ type: 'Switch', label: 'Diálogo en la PC' }), null)
  } finally { ui.unmount() }
})

for (const [name, result, warning] of [
  ['failed send', () => { throw new Error('Orca rechazó el envío.') }, /Orca rechazó el envío\./],
  ['already answered', () => ({ ok: false as const, answered: true as const, message: 'Ya tenía respuesta.' }), /Ya tenía respuesta\./]
] as const) {
  test('a late ' + name + ' warning shows below the options without pushing them', async () => {
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }, { ...beta, questions: [{ ...second, options: ['a) Hoy'] }] }] }),
      responder: result
    } }) })
    try {
      await ui.press(firstRow)
      await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
      assert.ok(ui.find({ type: 'ListItem', text: /^a\) Hoy/ }))
      assert.ok(ui.find({ type: 'Callout', text: warning }))
      const optionsContainer = (ui.tree() as { children: unknown[] }).children[0]
      assert.doesNotMatch(JSON.stringify(optionsContainer), warning)
    } finally { ui.unmount() }
  })
}

test('the options label says the typed comment goes along', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [alpha] })
  } }) })
  const plain = { type: 'Field', label: 'Elegí una: se envía a orq-importar al instante' }
  const withComment = { type: 'Field', label: 'Elegí una: se envía a orq-importar al instante con tu comentario. Para mandar solo el texto, usá Enviar' }
  const input = { type: 'Input', label: 'Respuesta' }
  try {
    await ui.press(firstRow)
    assert.ok(ui.find(plain))
    await ui.type(input, '   ')
    assert.ok(ui.find(plain), 'blank text is no comment')
    await ui.type(input, 'CSV por ahora')
    assert.ok(ui.find(withComment))
  } finally { ui.unmount() }
})

test('a local comment error keeps the unconfirmed send warning and goes away on editing', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], questions: [{ ...first, options: ['Otra cosa'] }] }] }),
    responder: () => ({ ok: false, uncertain: true, message: 'No se pudo confirmar si llegó.' })
  } }) })
  const input = { type: 'Input', label: 'Respuesta' }
  const uncertain = { type: 'Callout', text: /No se pudo confirmar si llegó\./ }
  const local = { type: 'Callout', text: /Esta opción no admite comentario/ }
  try {
    await ui.press(firstRow)
    await ui.type(input, 'por ahora')
    await ui.press({ type: 'Button', text: 'Enviar' })
    await ui.press({ type: 'ListItem', text: 'Otra cosa' })
    assert.equal(ui.find(local)?.props.title, 'No se pudo enviar')
    assert.equal(ui.find(local)?.props.tone, 'danger')
    assert.equal(ui.find(uncertain)?.props.title, 'Puede que haya llegado')
    assert.equal(ui.findAll({ type: 'Button', text: 'Ir a la pestaña' }).length, 2)
    await ui.type(input, 'otro texto')
    assert.equal(ui.find(local), null)
    assert.ok(ui.find(uncertain))
    assert.equal(ui.findAll({ type: 'Button', text: 'Ir a la pestaña' }).length, 2)
  } finally { ui.unmount() }
})

test('the 500 character limit says how much to cut from the comment', async () => {
  const option = 'b) ' + 'x'.repeat(470)
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, questions: [{ ...first, options: [option] }] }] })
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'y'.repeat(40))
    await ui.press({ type: 'ListItem', text: /^b\) / })
    assert.ok(ui.find({ type: 'Text', text: 'La opción y tu comentario suman 528 caracteres y el máximo es 500. Acortá el comentario en 28.' }))
  } finally { ui.unmount() }
})

test('REQ-7: Ir a la pestaña stays active while sending, focuses without repeating responder, and other controls stay disabled', async () => {
  let resolveReply!: (value: { ok: true }) => void
  let markRequested!: () => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const replies: ReplyInput[] = []
  const focused: string[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha, conflicts: [], caidos: [], suspendidos: [] }] }),
    responder: input => {
      replies.push(input)
      markRequested()
      return new Promise(resolve => { resolveReply = resolve })
    },
    'ir-a-pestana': ({ terminal }) => { focused.push(terminal); return { focused: true } }
  } }) })
  let sending: Promise<void> | undefined
  let tabPress: Promise<void> | undefined
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'Respuesta en vuelo')
    sending = ui.press({ type: 'Button', text: 'Enviar' })
    await Promise.race([requested, sending])
    await new Promise<void>(resolve => setImmediate(resolve))

    assert.equal(ui.find(tab)?.disabled, false)
    assert.equal(ui.find({ type: 'ListItem', text: /^a\) CSV/ })?.disabled, true)
    assert.equal(ui.find({ type: 'ListItem', text: /^b\) JSON/ })?.disabled, true)
    assert.equal(ui.find(sendingButton)?.disabled, true)
    assert.equal(ui.find({ type: 'Button', text: 'Ya resuelta' })?.disabled, true)

    // ui.press waits for every request in flight, so trigger tab focus without awaiting until responder resolves.
    tabPress = ui.press(tab)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(focused, ['term_orq'])
    assert.equal(replies.length, 1)

    resolveReply({ ok: true })
    await Promise.all([sending, tabPress])
  } finally {
    resolveReply?.({ ok: true })
    await Promise.all([sending, tabPress])
    ui.unmount()
  }
})

test('REQ-8: after auto-advance confirmation shows Enviado a below the options with Ir a la pestaña for the answered question', async () => {
  const q1 = { ...first, msg_id: 'msg_q1', orchestrator: 'orq-uno', question: '¿Primera?', terminal: 'term_one', created_at: '2026-12-08T13:00:00Z' }
  const q2 = { ...first, msg_id: 'msg_q2', orchestrator: 'orq-dos', question: '¿Segunda?', terminal: 'term_two', created_at: '2026-12-08T13:05:00Z' }
  let resolveReply!: (value: { ok: true }) => void
  const replies: ReplyInput[] = []
  const focused: string[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q1, q2] }] }),
    responder: input => {
      replies.push(input)
      return new Promise(resolve => { resolveReply = resolve })
    },
    'ir-a-pestana': ({ terminal }) => { focused.push(terminal); return { focused: true } }
  } }) })
  let sending: Promise<void> | undefined
  try {
    await ui.press({ type: 'ListItem', text: /¿Primera\?/ })
    sending = ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))

    resolveReply({ ok: true })
    await sending

    const callout = ui.find({ type: 'Callout', text: /Enviado a orq-uno: «b\) JSON»/ })
    assert.ok(callout)
    assert.equal(callout.props.tone, 'success')
    assert.equal(callout.props.title, 'Listo')
    assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))

    const serialized = JSON.stringify(ui.tree())
    assert.ok(serialized.indexOf('Opciones: elegir una la envía') < serialized.indexOf('Enviado a orq-uno'), 'Notice must render below the options')

    assert.equal(ui.findAll(tab).length, 1)
    await ui.press({ type: 'IconButton', label: 'Ir a la pestaña contestada' })
    assert.deepEqual(focused, ['term_one'])
    assert.equal(replies.length, 1)
  } finally {
    resolveReply?.({ ok: true })
    await sending
    ui.unmount()
  }
})

test('reply confirmation uses a compact terminal icon and focuses the answered tab', async () => {
  const focused: string[] = []
  const question = { ...first, orchestrator: 'orq-migracion-historica-de-facturacion-y-contabilidad' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [question] }] }),
    responder: () => ({ ok: true }),
    'ir-a-pestana': ({ terminal }) => { focused.push(terminal); return { focused: true } }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.press({ type: 'ListItem', text: /^a\) CSV/ })
    assert.ok(ui.find({ type: 'Callout', text: /Enviado a orq-migracion-historica/ }))
    const icon = { type: 'IconButton', label: 'Ir a la pestaña contestada' }
    assert.equal(ui.find(icon)?.props.icon, 'terminal')
    assert.equal(ui.find(icon)?.props.variant, 'ghost')
    assert.equal(ui.find({ type: 'Button', text: 'Ir a la pestaña contestada' }), null)
    await ui.press(icon)
    assert.deepEqual(focused, ['term_orq'])
  } finally { ui.unmount() }
})

test('REQ-8: confirmed reply without terminal omits the tab button, and failed send shows no success notice', async () => {
  const q1 = { ...first, msg_id: 'msg_q1', orchestrator: 'orq-uno', question: '¿Sin pestaña?', terminal: null, created_at: '2026-12-08T13:00:00Z' }
  const q2 = { ...first, msg_id: 'msg_q2', orchestrator: 'orq-dos', question: '¿Con pestaña?', terminal: 'term_two', created_at: '2026-12-08T13:05:00Z' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q1, q2] }] }),
    responder: () => ({ ok: true })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /¿Sin pestaña\?/ })
    await ui.press({ type: 'ListItem', text: /^a\) CSV/ })
    const callout = ui.find({ type: 'Callout', text: /Enviado a orq-uno: «a\) CSV»/ })
    assert.ok(callout)
    assert.equal(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }), null)
    assert.equal(ui.findAll(tab).length, 1)
  } finally {
    ui.unmount()
  }

  const failingUi = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [q1, q2] }] }),
    responder: () => { throw new Error('Falló el envío') }
  } }) })
  try {
    await failingUi.press({ type: 'ListItem', text: /¿Sin pestaña\?/ })
    await failingUi.press({ type: 'ListItem', text: /^a\) CSV/ })
    assert.ok(failingUi.find({ type: 'Heading', text: '¿Con pestaña?' }))
    assert.equal(failingUi.find({ type: 'Callout', text: /^Listo/ }), null)
    assert.equal(failingUi.find({ type: 'Callout', text: /Enviado a/ }), null)
  } finally {
    failingUi.unmount()
  }
})

const reopenHint = 'Tocá para reabrirla: retoma el trabajo sola y gasta cuota. Sale de la lista a los 7 días.'
const makeFallen = (run: string, fields: Record<string, unknown> = {}) => ({
  run, msg_id: `msg_${run}`, created_at: first.created_at,
  session: `session-${run}`, profile: 'claude' as const, worktree: `/alpha/${run}`,
  status: 'inactive', intent: `intent/${run}/intent.md`,
  effort: 'medium' as const, blocked: null as 'sin_sesion' | 'sin_perfil' | 'sin_conversacion' | 'segundo_plano' | 'control_ilegible' | null,
  questions: [], ...fields
})

test('REQ-1/REQ-3: touching a fallen row sends reabrir once on double-tap, shows Abriendo…, and keeps other rows active', async () => {
  const calls: Array<{ project: string; run: string }> = []
  const resolvers = new Map<string, (value: { opened: boolean; focused: boolean }) => void>()
  const one = makeFallen('run_one', { questions: [{ ...first, msg_id: 'msg_q_one', question: '¿Seguimos uno?' }] })
  const two = makeFallen('run_two')
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', caidos: [one, two] }] }),
    reabrir: input => {
      calls.push(input)
      return new Promise(resolve => { resolvers.set(input.run, resolve) })
    }
  } }) })
  const fallenToggle = { type: 'Collapsible', label: 'Cerrada, no sigue sola · 2' }
  const rowOne = { type: 'ListItem', text: /run_one/ }
  const rowTwo = { type: 'ListItem', text: /run_two/ }
  let firstPress: Promise<void> | undefined
  let secondPress: Promise<void> | undefined
  let thirdPress: Promise<void> | undefined
  let otherPress: Promise<void> | undefined
  try {
    await ui.toggle(fallenToggle)
    const lists = ui.findAll({ type: 'List' })
    const fallenList = lists.find(node => typeof node.props.label === 'string' && node.props.label.length > 0 && /cerrada|caíd/i.test(node.props.label))
    assert.ok(fallenList, 'Fallen rows must live inside a List with an accessible label')
    const itemOne = ui.find(rowOne)
    const itemTwo = ui.find(rowTwo)
    assert.ok(itemOne)
    assert.ok(itemTwo)
    assert.ok(itemOne.text.includes(reopenHint))
    assert.ok(itemOne.text.includes('Sus preguntas no le llegan a nadie hasta que se retome.'))
    assert.ok(itemOne.text.includes('¿Seguimos uno?'))
    assert.ok(itemOne.text.includes('alpha · run_one · session-run_one · claude'))

    // Two synchronous presses before a re-render must only trigger one request.
    firstPress = ui.press(rowOne)
    secondPress = ui.press(rowOne)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [{ project: 'alpha', run: 'run_one' }])
    assert.ok(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.path.startsWith(ui.find(rowOne)!.path))
    assert.equal(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.props.labelHidden, undefined)
    assert.equal(ui.find(rowOne)?.text.includes(reopenHint), false)

    // Tapping again while Abriendo… is rendered still sends nothing extra.
    thirdPress = ui.press(rowOne)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls.length, 1)

    // Another row remains active while run_one is opening.
    assert.equal(ui.find(rowTwo)?.disabled, false)
    otherPress = ui.press(rowTwo)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [
      { project: 'alpha', run: 'run_one' },
      { project: 'alpha', run: 'run_two' }
    ])
    assert.equal(ui.findAll({ type: 'Spinner', label: 'Abriendo…' }).length, 2)
    assert.ok(ui.findAll({ type: 'Spinner', label: 'Abriendo…' }).some(node => node.path.startsWith(ui.find(rowTwo)!.path)))

    resolvers.get('run_one')?.({ opened: true, focused: true })
    resolvers.get('run_two')?.({ opened: true, focused: true })
    await Promise.all([firstPress, secondPress, thirdPress, otherPress])
    assert.equal(ui.findAll({ type: 'Spinner', label: 'Abriendo…' }).length, 0)
  } finally {
    resolvers.forEach(resolve => resolve({ opened: true, focused: true }))
    await Promise.allSettled([firstPress, secondPress, thirdPress, otherPress].filter(Boolean))
    ui.unmount()
  }
})

test('REQ-5: blocked fallen rows are disabled, show the reason text, and never call reabrir', async () => {
  const cases: Array<['sin_sesion' | 'sin_perfil' | 'sin_conversacion' | 'segundo_plano' | 'control_ilegible', string]> = [
    ['sin_sesion', 'No se puede reabrir desde acá: no quedó guardada su sesión. Pedile al supervisor que lo retome.'],
    ['sin_perfil', 'No se puede reabrir desde acá: no se sabe con qué perfil corría. Pedile al supervisor que lo retome.'],
    ['sin_conversacion', 'No se puede reabrir desde acá: su conversación ya no está en el disco. Pedile al supervisor que lo retome.'],
    ['segundo_plano', 'No se puede reabrir desde acá: está en segundo plano y tiene que correr aislado. Pedile al supervisor que lo retome.'],
    ['control_ilegible', 'No se puede reabrir desde acá: no se pudo leer el nivel o las pausas de su proyecto. Pedile al supervisor que lo revise.']
  ]
  const calls: Array<{ project: string; run: string }> = []
  const caidos = cases.map(([blocked], idx) => makeFallen(`run_b${idx}`, {
    blocked,
    session: blocked === 'sin_sesion' ? null : `session-${idx}`,
    profile: blocked === 'sin_perfil' ? null : 'claude'
  }))
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', caidos }] }),
    reabrir: input => { calls.push(input); return { opened: true, focused: true } }
  } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 5' })
    for (let idx = 0; idx < cases.length; idx++) {
      const [, expected] = cases[idx]
      const rowSel = { type: 'ListItem', text: new RegExp(`run_b${idx}`) }
      const item = ui.find(rowSel)
      assert.ok(item, `Expected ListItem for run_b${idx}`)
      assert.equal(item.disabled, true, `Blocked row run_b${idx} must be disabled`)
      assert.ok(item.text.includes(expected), `Expected reason text for run_b${idx}: got ${item.text}`)
      assert.equal(item.text.includes(reopenHint), false)
      await ui.press(rowSel).catch(() => {})
    }
    assert.deepEqual(calls, [])
  } finally {
    ui.unmount()
  }
})

test('REQ-3/REQ-1: reabrir error stays on that row and tapping it again retries', async () => {
  const calls: Array<{ project: string; run: string }> = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{
      ...empty, id: 'alpha', name: 'alpha', caidos: [makeFallen('run_err'), makeFallen('run_ok')]
    }] }),
    reabrir: input => {
      calls.push(input)
      if (input.run === 'run_err' && calls.filter(call => call.run === 'run_err').length === 1) {
        throw hostError('action_failed', 'Falló Orca al abrir.')
      }
      return { opened: true, focused: true }
    }
  } }) })
  const errRow = { type: 'ListItem', text: /run_err/ }
  const okRow = { type: 'ListItem', text: /run_ok/ }
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 2' })
    await ui.press(errRow)
    assert.equal(calls.length, 1)
    assert.ok(ui.find({ type: 'Text', text: 'Falló Orca al abrir.' }))
    assert.equal(ui.find(errRow)?.disabled, false)
    assert.equal(ui.find(okRow)?.text.includes('Falló Orca al abrir.'), false)
    assert.ok(ui.find(okRow)?.text.includes(reopenHint))

    await ui.press(errRow)
    assert.deepEqual(calls, [
      { project: 'alpha', run: 'run_err' },
      { project: 'alpha', run: 'run_err' }
    ])
    assert.equal(ui.find(errRow)?.text.includes('Falló Orca al abrir.'), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-3: timeout error says the tab may have opened and asks to check before tapping again', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{
      ...empty, id: 'alpha', name: 'alpha', caidos: [makeFallen('run_to')]
    }] }),
    reabrir: () => { throw hostError('timeout', 'Se venció el pedido.') }
  } }) })
  const rowSel = { type: 'ListItem', text: /run_to/ }
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
    await ui.press(rowSel)
    const text = ui.find(rowSel)?.text ?? ''
    assert.ok(text.includes('Orca no confirmó la apertura: puede que la pestaña se haya abierto. Fijate antes de tocar otra vez.'))
    assert.match(text, /antes de tocar otra vez/i)
    assert.equal(text.includes(reopenHint), false)
    assert.equal(text.includes('Tocá para reintentar'), false)
  } finally {
    ui.unmount()
  }
})

test('REQ-1: focused false shows a non-error notice without inviting to open another tab', async () => {
  for (const [opened, expected] of [
    [true, /Se abrió la pestaña.*no se pudo ir/i],
    [false, /ya estaba abierta.*no se pudo ir/i]
  ] as const) {
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{
        ...empty, id: 'alpha', name: 'alpha', caidos: [makeFallen('run_nf')]
      }] }),
      reabrir: () => ({ opened, focused: false })
    } }) })
    const rowSel = { type: 'ListItem', text: /run_nf/ }
    try {
      await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
      await ui.press(rowSel)
      const item = ui.find(rowSel)
      assert.ok(item)
      assert.match(item.text, expected)
      assert.ok(item.text.includes('Tocá de nuevo para ir.'))
      assert.equal(item.text.includes(reopenHint), false)
      assert.equal(item.text.includes('Tocá para reintentar'), false)
      assert.equal(item.text.includes('No se pudo reabrir'), false)
    } finally {
      ui.unmount()
    }
  }
})

test('REQ-3: refresh preserves opening and error states, and removing a row cleans its state', async () => {
  let snapshotMode: 'both' | 'only-err' | 'incomplete-empty' | 'empty' = 'both'
  const calls: Array<{ project: string; run: string }> = []
  let rejectOpen!: (error: Error) => void
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (snapshotMode === 'incomplete-empty') return { incomplete: true, complete: false, projects: [] }
      if (snapshotMode === 'empty') return { incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', caidos: [], suspendidos: [] }] }
      const caidos = snapshotMode === 'only-err'
        ? [makeFallen('run_err')]
        : [makeFallen('run_open'), makeFallen('run_err')]
      return { incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', caidos }] }
    },
    reabrir: input => {
      calls.push(input)
      if (input.run === 'run_err') throw hostError('action_failed', 'Error persistente.')
      return new Promise((_resolve, reject) => { rejectOpen = reject })
    }
  } }) })
  const openRow = { type: 'ListItem', text: /run_open/ }
  const errRow = { type: 'ListItem', text: /run_err/ }
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const pending: Array<Promise<void>> = []
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 2' })
    await ui.press(errRow)
    assert.ok(ui.find(errRow)?.text.includes('Error persistente.'))

    pending.push(ui.press(openRow))
    await tick()
    assert.ok(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.path.startsWith(ui.find(openRow)!.path))

    // Refresh while rows are still present keeps both Abriendo… and the error.
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.ok(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.path.startsWith(ui.find(openRow)!.path))
    assert.ok(ui.find(errRow)?.text.includes('Error persistente.'))
    pending.push(ui.press(openRow))
    await tick()
    assert.equal(calls.filter(call => call.run === 'run_open').length, 1)

    // Incomplete refresh without the project keeps error and opening states.
    snapshotMode = 'incomplete-empty'
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    snapshotMode = 'both'
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.ok(ui.find(errRow)?.text.includes('Error persistente.'))
    assert.ok(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.path.startsWith(ui.find(openRow)!.path))

    // Removing run_open cleans its state; a late failure must not resurrect it when it returns.
    snapshotMode = 'only-err'
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.equal(ui.find(openRow), null)
    rejectOpen(new Error('Fallo tardío'))
    await Promise.all(pending)
    snapshotMode = 'both'
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    assert.ok(ui.find(openRow)?.text.includes(reopenHint))
    assert.equal(ui.find({ type: 'Spinner', label: 'Abriendo…' }), null)
    assert.equal(ui.find(openRow)?.text.includes('Fallo tardío'), false)

    // Complete refresh removing both cleans run_err too.
    snapshotMode = 'empty'
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    snapshotMode = 'both'
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    assert.ok(ui.find(errRow)?.text.includes(reopenHint))
    assert.equal(ui.find(errRow)?.text.includes('Error persistente.'), false)
  } finally {
    rejectOpen?.(new Error('cleanup'))
    await Promise.allSettled(pending)
    ui.unmount()
  }
})

for (const during of [false, true]) {
  test('failed tab focus preserves the reply confirmation ' + (during ? 'after sending' : 'from notice'), async () => {
    let finishFocus!: (value: { focused: boolean }) => void
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [first] }] }),
      responder: () => ({ ok: true }),
      'ir-a-pestana': () => new Promise(resolve => { finishFocus = resolve })
    } }) })
    let focusing: Promise<void> | undefined
    let sending: Promise<void> | undefined
    try {
      await ui.press(firstRow)
      if (during) {
        focusing = ui.press(tab)
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      sending = ui.press({ type: 'ListItem', text: /^a\) CSV/ })
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!during) await sending
      if (!during) {
        focusing = ui.press({ type: 'IconButton', label: 'Ir a la pestaña contestada' })
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      finishFocus({ focused: false })
      await Promise.all([focusing, sending])
      assert.ok(ui.find({ type: 'Callout', text: /Enviado a/ }))
      assert.ok(ui.find({ type: 'IconButton', label: 'Ir a la pestaña contestada' }))
      assert.ok(ui.find({ type: 'Callout', text: /No se pudo enfocar la pestaña/ }))
    } finally {
      finishFocus?.({ focused: false })
      await Promise.all([focusing, sending])
      ui.unmount()
    }
  })
}

test('a 500 character reply is sent whole but truncated to 90 characters in the notice', async () => {
  const body = 'x'.repeat(500)
  const replies: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [first] }] }),
    responder: input => { replies.push(input); return { ok: true } }
  } }) })
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, body)
    await ui.press({ type: 'Button', text: 'Enviar' })
    assert.equal(replies[0]?.body, body)
    assert.ok(ui.find({ type: 'Text', text: 'Enviado a orq-importar: «' + 'x'.repeat(89) + '…»' }))
  } finally { ui.unmount() }
})

const suspendedHint = 'Tocá para reabrirla: retoma el trabajo sola y gasta cuota. Sigue en pausa hasta que se la saques desde el supervisor.'
const suspendedRow = { ...alpha.caidos[0], run: 'run_paused', intent: 'intent/pausado/intent.md', questions: [] }

test('suspended jobs have their own foldable group and reopen like a closed tab', async () => {
  const requests: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, suspendidos: [suspendedRow] }] }),
    reabrir: (input: unknown) => { requests.push(input); return { opened: true, focused: true } }
  } }) })
  try {
    const group = { type: 'Collapsible', label: 'Suspendido · 1' }
    assert.equal(ui.find(group)?.props.open, false)
    assert.equal(ui.find({ type: 'Collapsible', label: /^Cerrada, no sigue sola/ }), null)
    await ui.toggle(group)
    assert.ok(ui.find({ type: 'Text', text: suspendedHint }))
    await ui.press({ type: 'ListItem', text: /^pausado/ })
    assert.deepEqual(requests, [{ project: empty.id, run: 'run_paused' }])
    assert.deepEqual(ui.warnings, [])
  } finally { ui.unmount() }
})

test('a blocked suspended job cannot be pressed and keeps its state when the group folds apart', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...alpha,
      suspendidos: [{ ...suspendedRow, blocked: 'sin_sesion' as const }] }] })
  } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Suspendido · 1' })
    assert.equal(ui.find({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })?.props.open, false)
    assert.equal(ui.find({ type: 'ListItem', text: /^pausado/ })?.props.disabled, true)
    assert.ok(ui.find({ type: 'Text', text: /no quedó guardada su sesión/ }))
    assert.equal(ui.find({ type: 'Text', text: suspendedHint }), null)
  } finally { ui.unmount() }
})

for (const [focused, text] of [
  [true, 'la pestaña volvió, pero no se confirmó el mensaje para que retome. Fijate si lo recibió; si no, escribile «seguí».'],
  [false, 'la pestaña volvió, pero no se pudo ir a ella ni pedirle que retome. Buscala en Orca y escribile «seguí».']
] as const) {
  for (const group of ['caidos', 'suspendidos'] as const) {
    test('an unconfirmed resume message stays above the list, ' + group + ' row ' + (focused ? 'gone' : 'still there') + ', focused ' + focused, async () => {
      let gone = false
      const host = mockHost({ requests: {
        pendientes: () => ({ incomplete: false, complete: true, projects: [{
          ...empty, id: 'alpha', name: 'alpha', [group]: gone ? [] : [makeFallen('run_nap')]
        }] }),
        reabrir: () => { gone = focused; return { opened: false, focused, notified: false } }
      } })
      const ui = await mount(panel, { host })
      try {
        await ui.toggle({ type: 'Collapsible', label: (group === 'caidos' ? 'Cerrada, no sigue sola' : 'Suspendido') + ' · 1' })
        await ui.press({ type: 'ListItem', text: /run_nap/ })
        await ui.post('pendientes.changed', { ok: true })
        const callout = ui.find({ type: 'Callout', text: /la pestaña volvió/ })
        assert.ok(callout?.text.includes(text))
        assert.equal(callout.props.tone, 'warning')
        assert.ok(!ui.find({ type: 'Text', text: /pero no se pudo ir a ella\. Tocá de nuevo/ }))
        const request = host.callsOf('plugin.request').find((call: any) => call.name === 'reabrir') as { timeoutMs?: number }
        assert.equal(request.timeoutMs, 90_000)
      } finally { ui.unmount() }
    })
  }
}

test('an unconfirmed resume warning survives remount until dismissed', async () => {
  let gone = false
  const host = mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha',
      caidos: gone ? [] : [makeFallen('run_remount')] }] }),
    reabrir: () => { gone = true; return { opened: false, focused: true, notified: false } }
  } })
  const warning = { type: 'Callout', text: /run_remount: la pestaña volvió/ }
  const ui = await mount(panel, { host })
  let persisted
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
    await ui.press({ type: 'ListItem', text: /run_remount/ })
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find(warning))
    persisted = ui.persisted
  } finally { ui.unmount() }
  const reopened = await mount(panel, { host, persisted })
  try {
    assert.ok(reopened.find(warning), 'the unconfirmed resume warning disappeared on remount')
    await reopened.press({ type: 'Button', text: 'Cerrar aviso' })
    assert.equal(reopened.find(warning), null)
    persisted = reopened.persisted
  } finally { reopened.unmount() }
  const dismissed = await mount(panel, { host, persisted })
  try {
    assert.equal(dismissed.find(warning), null)
  } finally { dismissed.unmount() }
})

test('the resume warning appears when the row left before the answer, and closes on its own button', async () => {
  let gone = false
  let answer!: (value: { opened: boolean; focused: boolean; notified: false }) => void
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha',
      caidos: gone ? [] : [makeFallen('run_late')] }] }),
    reabrir: () => new Promise(resolve => { answer = resolve })
  } }) })
  // A post only settles once the pending tap does, so it is collected and not awaited.
  const pending: Promise<void>[] = []
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
    pending.push(ui.press({ type: 'ListItem', text: /run_late/ }))
    await tick()
    gone = true
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.equal(ui.find({ type: 'ListItem', text: /run_late/ }), null)
    answer({ opened: false, focused: true, notified: false })
    await Promise.all(pending)
    assert.ok(ui.find({ type: 'Callout', text: /run_late: la pestaña volvió/ }))
    await ui.press({ type: 'Button', text: 'Cerrar aviso' })
    assert.equal(ui.find({ type: 'Callout', text: /la pestaña volvió/ }), null)
  } finally {
    answer?.({ opened: false, focused: true, notified: false })
    await Promise.allSettled(pending)
    ui.unmount()
  }
})

test('a suspended row keeps Abriendo… through a refresh and then shows its failure', async () => {
  let fail!: (error: Error) => void
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, suspendidos: [suspendedRow] }] }),
    reabrir: () => new Promise((_resolve, reject) => { fail = reject })
  } }) })
  const pending: Promise<void>[] = []
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const row = { type: 'ListItem', text: /^pausado/ }
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Suspendido · 1' })
    pending.push(ui.press(row))
    await tick()
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.ok(ui.find({ type: 'Spinner', label: 'Abriendo…' })?.path.startsWith(ui.find(row)!.path))
    fail(hostError('action_failed', 'Falló Orca al abrir.'))
    await Promise.all(pending)
    assert.ok(ui.find(row)?.text.includes('Falló Orca al abrir.'))
  } finally {
    fail?.(new Error('cleanup'))
    await Promise.allSettled(pending)
    ui.unmount()
  }
})

const goNew = { type: 'Button', text: 'Ir a la nueva' }
const oldKey = JSON.stringify(['alpha', first.msg_id])
const newKey = JSON.stringify(['alpha', 'msg_new'])
const replacedCallout = { type: 'Callout', text: /La reemplazó otra pregunta/ }
const replacement = { ...first, msg_id: 'msg_new', question: '¿Importamos todo?', replaces: [first.msg_id] }
const answerBox = { type: 'Input', label: 'Respuesta' }

async function replacing(persisted?: { plugin: Record<string, unknown> }) {
  const calls: ReplyInput[] = []
  const state: { questions: (typeof first)[]; other: (typeof first)[]; answered: boolean } =
    { questions: [first], other: [], answered: false }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [
      { ...alpha, questions: state.questions, conflicts: [], caidos: [] }, { ...beta, questions: state.other }
    ] }),
    responder: (input: ReplyInput) => {
      calls.push(input)
      return state.answered ? { ok: false, answered: true, message: 'Ya estaba cerrada.' } : { ok: true }
    }
  } }), persisted })
  const read = async (questions: (typeof first)[], other: (typeof first)[] = []) => {
    state.questions = questions
    state.other = other
    await ui.post('pendientes.changed', { ok: true })
  }
  const drafts = () => (ui.persisted.plugin.drafts ?? {}) as Record<string, string>
  return { ui, calls, state, read, drafts }
}

for (const draft of ['Mi borrador', '']) {
  test('a replaced question offers the new one, draft: ' + Boolean(draft), async () => {
    const { ui, calls, read, drafts } = await replacing()
    try {
      await ui.press(firstRow)
      if (draft) await ui.type(answerBox, draft)
      await read([replacement])
      assert.ok(ui.find(replacedCallout))
      await ui.press(goNew)
      assert.ok(ui.find({ type: 'Heading', text: replacement.question }))
      assert.equal(ui.valueOf(answerBox), draft)
      assert.equal(ui.find(replacedCallout), null)
      assert.equal(ui.find(goNew), null)
      assert.equal(drafts()[oldKey], undefined)
      assert.deepEqual(calls, [])
    } finally { ui.unmount() }
  })
}

test('going to a replacement with its own draft keeps it and leaves the old text in sight', async () => {
  const { ui, calls, read, drafts } = await replacing({ plugin: { drafts: { [newKey]: 'Lo nuevo' } } })
  try {
    await ui.press(firstRow)
    await ui.type(answerBox, 'Mi borrador')
    await read([replacement])
    await ui.press(goNew)
    assert.equal(ui.valueOf(answerBox), 'Lo nuevo')
    assert.ok(ui.find({ type: 'Callout', text: /La reemplazó otra pregunta.*Mi borrador/ }))
    assert.equal(drafts()[newKey], 'Lo nuevo')
    assert.equal(drafts()[oldKey], 'Mi borrador')
    assert.deepEqual(calls, [])
  } finally { ui.unmount() }
})

test('the replacement button is hidden while its own draft is open and returns when cleared', async () => {
  const { ui, read } = await replacing({ plugin: { drafts: { [newKey]: 'Lo nuevo' } } })
  try {
    await ui.press(firstRow)
    await ui.type(answerBox, 'Mi borrador')
    await read([replacement])
    await ui.press(goNew)
    assert.equal(ui.find(goNew), null)
    await ui.type(answerBox, '', { replace: true })
    assert.ok(ui.find(goNew))
    await ui.press(goNew)
    assert.equal(ui.valueOf(answerBox), 'Mi borrador')
  } finally { ui.unmount() }
})

test('a rejected send gets the button once the read brings the replacement', async () => {
  const { ui, calls, state, read } = await replacing()
  try {
    await ui.press(firstRow)
    await ui.type(answerBox, 'Mi borrador')
    state.answered = true
    await ui.press({ type: 'Button', text: 'Enviar' })
    assert.ok(ui.find({ type: 'Callout', text: /Se cerró en otro lado.*Mi borrador/ }))
    assert.equal(ui.find(goNew), null)
    await read([replacement])
    assert.ok(ui.find(replacedCallout))
    await ui.press(goNew)
    assert.equal(ui.valueOf(answerBox), 'Mi borrador')
    assert.equal(calls.length, 1)
  } finally { ui.unmount() }
})

test('the button follows a chain of replacements and goes away with the last one', async () => {
  const { ui, calls, read } = await replacing()
  const last = { ...first, msg_id: 'msg_last', question: '¿Importamos o no?', replaces: [first.msg_id, 'msg_new'] }
  try {
    await ui.press(firstRow)
    await ui.type(answerBox, 'Mi borrador')
    await read([replacement])
    await read([last])
    await ui.press(goNew)
    assert.ok(ui.find({ type: 'Heading', text: last.question }))
    assert.equal(ui.valueOf(answerBox), 'Mi borrador')
    assert.deepEqual(calls, [])
  } finally { ui.unmount() }
})

for (const gone of ['closed', 'other project', 'old estado']) {
  test('no button to a replacement: ' + gone, async () => {
    const { ui, calls, read } = await replacing()
    try {
      await ui.press(firstRow)
      await ui.type(answerBox, 'Mi borrador')
      if (gone === 'closed') {
        await read([replacement])
        await read([])
      } else if (gone === 'other project') await read([], [replacement])
      else {
        // An older estado omits the field; the host rejects an explicit undefined.
        const { replaces: _, ...bare } = replacement
        await read([bare as typeof first])
      }
      assert.ok(ui.find({ type: 'Callout', text: /Se cerró en otro lado.*Mi borrador/ }))
      assert.equal(ui.find(goNew), null)
      assert.deepEqual(calls, [])
    } finally { ui.unmount() }
  })
}

test('sleeping jobs have their own folded group outside the count and wake on press', async () => {
  const requests: unknown[] = []
  const sleeping = { ...suspendedRow, run: 'run_asleep', intent: 'intent/dormido/intent.md', terminal: 'term_sleep' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, dormidas: [sleeping] }] }),
    reabrir: (input: unknown) => { requests.push(input); return { opened: false, focused: true } }
  } }) })
  try {
    const group = { type: 'Collapsible', label: 'Dormida, se despierta sola · 1' }
    assert.equal(ui.find(group)?.props.open, false)
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    await ui.toggle(group)
    assert.ok(ui.find({ type: 'Text', text: 'Tocá para despertarla: retoma el trabajo sola y gasta cuota.' }))
    await ui.press({ type: 'ListItem', text: /^dormido/ })
    assert.deepEqual(requests, [{ project: empty.id, run: 'run_asleep' }])
    assert.deepEqual(ui.warnings, [])
  } finally { ui.unmount() }
})

test('a sleeping row shows Despertando… while waking', async () => {
  let finish!: (result: { opened: boolean; focused: boolean }) => void
  const sleeping = { ...suspendedRow, run: 'run_asleep', intent: 'intent/dormido/intent.md', terminal: 'term_sleep' }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, dormidas: [sleeping] }] }),
    reabrir: () => new Promise(resolve => { finish = resolve })
  } }) })
  let pending: Promise<void> | undefined
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Dormida, se despierta sola · 1' })
    const row = { type: 'ListItem', text: /^dormido/ }
    pending = ui.press(row)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(ui.find({ type: 'Spinner', label: 'Despertando…' })?.path.startsWith(ui.find(row)!.path))
  } finally {
    finish?.({ opened: false, focused: true })
    await pending
    ui.unmount()
  }
})

test('a startup read says it is checking the tabs, without an empty state or a truncated list warning', async () => {
  let project: typeof empty & { error?: string } = empty
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [project], incomplete: true, complete: false, checking: true })
  } }) })
  try {
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.equal(ui.find({ type: 'Callout' })?.props.tone, 'neutral')
    assert.ok(ui.find({ type: 'Callout', text: /antes de dar una pestaña por cerrada/ }))
    assert.equal(ui.find({ type: 'Callout', text: /lista incompleta/ }), null)
    project = { ...empty, error: 'No se pudo consultar Vacío.' }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /Vacío · No se pudo consultar Vacío\./ }))
    assert.equal(ui.find({ type: 'Callout', text: /lista incompleta/ }), null)
  } finally {
    ui.unmount()
  }
})

test('with a read error in sight, the panel does not also say it is checking the tabs', async () => {
  let fail = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (fail) throw new Error('Orca no respondió.')
      return { projects: [empty], incomplete: true, complete: false, checking: true }
    }
  } }) })
  try {
    assert.ok(ui.find({ type: 'Callout', text: /Comprobando las pestañas|antes de dar una pestaña por cerrada/ }))
    fail = true
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    assert.ok(ui.find({ type: 'Callout', text: /Orca no respondió\./ }))
    assert.equal(ui.find({ type: 'Callout', text: /antes de dar una pestaña por cerrada/ }), null)
  } finally {
    ui.unmount()
  }
})

const exporting = { run: 'run_wait', intent: 'intent/exportar/intent.md', waiting: 'Espera hasta que finalice la revisión' }
const rootJob = { run: 'run_root', intent: 'intent/intent.md', waiting: 'No avisó qué espera' }
const longWait = {
  run: 'run_long', intent: 'intent/migrar/intent.md',
  waiting: 'Espera tu respuesta: ¿Importamos el histórico completo de facturación de los últimos ocho años desde el sistema viejo de contabilidad hacia la base nueva o solamente los últimos doce meses activos? (y 2 más)'
}
const exportingRow = { type: 'ListItem', text: /hasta que finalice la revisión/ }
type DrawnNode = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
const drawnNodes = (node: unknown): DrawnNode[] => !node || typeof node !== 'object' ? []
  : [node as DrawnNode, ...((node as DrawnNode).children ?? []).flatMap(drawnNodes)]
const drawnGroup = (tree: unknown, title: string) =>
  drawnNodes(tree).find(node => node.type === 'Collapsible' && String(node.props?.title).startsWith(title))
// Project labels and foldable groups, in the order they are drawn.
const groupTitles = (tree: unknown) => drawnNodes(tree).flatMap(node => node.type === 'Collapsible' ? [String(node.props?.title)]
  : node.type === 'Heading' && node.props?.level === 3 && textOf(node) !== 'Trabajos quietos' ? [textOf(node)] : [])
const textOf = (node: DrawnNode) => (node.children ?? []).filter(child => typeof child === 'string').join('')
const projectList = (tree: unknown, name: string) =>
  drawnNodes(tree).find(node => node.type === 'List' && node.props?.label === name)

test('REQ-1: waiting jobs sit in a folded group before the closed tabs, each a name and a text with nothing to tap', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    incomplete: false, complete: true, projects: [
      { ...alpha, en_espera: [exporting, rootJob] },
      { ...beta, en_espera: [longWait] }
    ]
  }) } }) })
  try {
    const group = { type: 'Collapsible', label: 'En espera · 3' }
    assert.equal(ui.find(group)?.props.open, false)
    assert.equal(ui.find(exportingRow), null)
    const titles = groupTitles(ui.tree())
    assert.equal(titles.indexOf('En espera · 3') + 1, titles.indexOf('Cerrada, no sigue sola · 1'))

    await ui.toggle(group)
    const item = ui.find(exportingRow)
    assert.ok(item)
    assert.equal(item.props.onPress, undefined)
    assert.equal(item.props.disabled, undefined)
    await assert.rejects(() => ui.press(item))
    assert.equal(ui.find({ type: 'Text', text: 'exportar' })?.props.weight, 'medium')
    assert.equal(ui.find({ type: 'Text', text: exporting.waiting })?.props.truncate, undefined)
    // The root intent has no folder of its own, so the project names it.
    assert.ok(ui.find({ type: 'ListItem', text: /alpha.*No avisó qué espera/s }))
    assert.equal(ui.find({ type: 'Text', text: longWait.waiting })?.props.truncate, undefined)

    const drawn = drawnNodes(drawnGroup(ui.tree(), 'En espera'))
    assert.equal(drawn.filter(node => node.type === 'ListItem').length, 3)
    assert.deepEqual(drawn.map(node => node.type).filter(type => /Button|Link|Input|Switch/.test(type ?? '')), [])
    assert.equal(drawn.filter(node => node.type !== 'Collapsible').some(node => node.props?.onPress), false)
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
  }
})

test('REQ-7: Dormida reads and wakes the same next to the waiting list, blocked or not', async () => {
  const dormant = { ...alpha.caidos[0], intent: 'intent/exportar/intent.md', run: 'run_wait', terminal: 'term_sleep', questions: [] }
  const blocked = { ...dormant, run: 'run_root', intent: 'intent/intent.md', blocked: 'segundo_plano' as const }
  let extra: { en_espera?: typeof exporting[] } = {}
  const woken: unknown[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({
      incomplete: false, complete: true,
      projects: [{ ...empty, id: 'alpha', name: 'alpha', dormidas: [dormant, blocked], ...extra }]
    }),
    reabrir: input => { woken.push(input); return { opened: false, focused: true } }
  } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Dormida, se despierta sola · 2' })
    const before = JSON.stringify(drawnGroup(ui.tree(), 'Dormida'))
    extra = { en_espera: [exporting, rootJob] }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Collapsible', label: 'En espera · 2' }))
    assert.equal(JSON.stringify(drawnGroup(ui.tree(), 'Dormida')), before)
    assert.equal(ui.find({ type: 'ListItem', text: /segundo plano/ })?.props.disabled, true)
    await ui.press({ type: 'ListItem', text: /run_wait/ })
    assert.deepEqual(woken, [{ project: 'alpha', run: 'run_wait' }])
  } finally {
    ui.unmount()
  }
})

test('REQ-7: an estado without en_espera, or with none waiting, draws no group and no warning', async () => {
  let extra: { en_espera?: typeof exporting[] } = {}
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    incomplete: false, complete: true, projects: [{ ...alpha, ...extra }]
  }) } }) })
  try {
    const before = groupTitles(ui.tree())
    assert.deepEqual(before, ['alpha · 2', 'Cerrada, no sigue sola · 1', 'Línea de tiempo'])
    assert.equal(ui.find({ type: 'Callout' }), null)
    extra = { en_espera: [] }
    await ui.post('pendientes.changed', { ok: true })
    assert.deepEqual(groupTitles(ui.tree()), before)
    assert.equal(ui.find({ type: 'Callout' }), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-9: waiting jobs add nothing to the counter and leave Nadie te necesita in place', async () => {
  let project: typeof empty & { en_espera: typeof exporting[] } = { ...beta, en_espera: [exporting, rootJob] }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [project], incomplete: false, complete: true })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    project = { ...empty, en_espera: [exporting] }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'Heading', text: /Te necesita/ }), null)
    assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Nadie te necesita')
    assert.ok(ui.find({ type: 'Collapsible', label: 'En espera · 1' }))
  } finally {
    ui.unmount()
  }
})

const asked = { ...first, msg_id: 'msg_asked', question: '¿Corriste el script?' }
const answeredElsewhere = { ...first, msg_id: 'msg_free', question: '¿Cambiamos la fecha?', free_text: 'El lunes' }
const marked = makeFallen('run_marked', {
  waiting: 'Espera tu respuesta: ¿Corriste el script? (y 1 más)', te_toca: true, waiting_msg: asked.msg_id,
  questions: [asked, answeredElsewhere]
})
const reasonAt = '2025-12-30T08:15:00Z'
const paused = makeFallen('run_reason', { waiting: 'Espera la revisión', waiting_at: reasonAt })
const groupsWith = (rows: unknown[], waitingRows: unknown[]) => mockHost({ requests: { pendientes: () => ({
  incomplete: false, complete: true, projects: [{
    ...empty, id: 'alpha', name: 'alpha', caidos: rows, suspendidos: rows,
    dormidas: rows.map(item => ({ ...(item as object), terminal: 'term_sleep' })), en_espera: waitingRows
  }]
}) } })

test('REQ-4: each group title says how many marks it has, folded or open', async () => {
  const ui = await mount(panel, { host: groupsWith([marked, paused], [{ ...exporting, te_toca: true }, rootJob]) })
  try {
    const titles = ['En espera · 2 · te toca 1', 'Cerrada, no sigue sola · 2 · te toca 1', 'Suspendido · 2 · te toca 1', 'Dormida, se despierta sola · 2 · te toca 1']
    assert.deepEqual(groupTitles(ui.tree()), [...titles, 'Línea de tiempo'])
    for (const label of titles) await ui.toggle({ type: 'Collapsible', label })
    assert.deepEqual(groupTitles(ui.tree()), [...titles, 'Línea de tiempo'])
  } finally {
    ui.unmount()
  }
})

test('REQ-1/REQ-2/REQ-3: a closed row says what it waits for, marks its turn and does not repeat the named question', async () => {
  const ui = await mount(panel, { host: groupsWith([marked, paused], [{ ...exporting, te_toca: true }, rootJob]) })
  try {
    for (const name of ['En espera', 'Cerrada, no sigue sola', 'Suspendido', 'Dormida, se despierta sola']) {
      await ui.toggle({ type: 'Collapsible', label: `${name} · 2 · te toca 1` })
    }
    // One badge per marked row: the word carries the mark, not only its color.
    assert.equal(ui.findAll({ type: 'Badge', text: 'Te toca' }).length, 4)
    const rows = ui.findAll({ type: 'ListItem', text: /run_marked/ })
    assert.equal(rows.length, 3)
    for (const item of rows) {
      assert.ok(item.text.includes(marked.waiting as string))
      assert.equal(item.text.split('¿Corriste el script?').length, 2)
      assert.match(item.text, /Contestada: ¿Cambiamos la fecha\?/)
    }
    const times = ui.findAll({ type: 'RelativeTime' })
    const reasons = ui.findAll({ type: 'ListItem', text: /run_reason/ })
    assert.equal(reasons.length, 3)
    for (const item of reasons) {
      assert.ok(item.text.includes('Espera la revisión'))
      assert.deepEqual(times.filter(node => node.path.startsWith(item.path)).map(node => node.props.at),
        [Date.parse(reasonAt)])
    }
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    ui.unmount()
  }
})

test('REQ-3: under the longer unread lead a row hides only the question it shows whole, quotes and count included', async () => {
  const quoted = '¿Corremos «migrar --todo» y "limpiar"? '
  const cases = [
    { question: quoted + 'x'.repeat(200 - quoted.length), whole: true },
    { question: quoted + 'x'.repeat(201 - quoted.length), whole: false }
  ]
  for (const { question, whole } of cases) {
    const shown = whole ? question : question.slice(0, 199) + '…'
    for (const [field, label, lead] of [
      ['caidos', 'Cerrada, no sigue sola · 1 · te toca 1', 'Nadie leyó tu respuesta, hay que reabrir el trabajo'],
      ['dormidas', 'Dormida, se despierta sola · 1 · te toca 1', 'Nadie leyó tu respuesta, hay que despertar la pestaña']
    ] as const) {
      const row = makeFallen('run_cut', { te_toca: true, waiting_msg: asked.msg_id, questions: [{ ...asked, question }],
        waiting: `${lead}: ${shown} (y 2 más)`,
        ...(field === 'dormidas' ? { terminal: 'term_sleep' } : {}) })
      const ui = await mount(panel, { host: field === 'caidos'
        ? groupsWith([row], [])
        : mockHost({ requests: { pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...empty, dormidas: [row] }] }) } }) })
      try {
        await ui.toggle({ type: 'Collapsible', label })
        assert.equal(ui.find({ type: 'Text', text: question }) === null, whole, `${field}:${question.length}`)
      } finally {
        ui.unmount()
      }
    }
  }
})

test('FallenRow warns that questions reach no one only when at least one has no free_text', async () => {
  const warning = 'Sus preguntas no le llegan a nadie hasta que se retome.'
  const answered = { ...asked, msg_id: 'msg_ans', question: '¿Seguimos con esto?', free_text: 'sí, dale' }
  const unanswered = { ...asked, msg_id: 'msg_open', question: '¿Cuál elegís?' }
  for (const [name, questions, expected] of [
    ['all answered', [answered], false],
    ['one unanswered and one answered', [answered, unanswered], true]
  ] as const) {
    const ui = await mount(panel, { host: groupsWith([makeFallen('run_q', { questions })], []) })
    try {
      await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })
      assert.equal(ui.find({ type: 'Text', text: warning }) !== null, expected, name)
    } finally {
      ui.unmount()
    }
  }
})

test('REQ-3: a row does not repeat a question with a replacement mark or newline when it is shown whole', async () => {
  const cases = [
    { name: 'replacement mark', question: '¿Corremos la migración? (reemplaza a msg_old)', shown: '¿Corremos la migración?' },
    { name: 'newline', question: '¿Corremos la migración?\nCon cuidado', shown: '¿Corremos la migración? Con cuidado' }
  ]
  for (const { name, question, shown } of cases) {
    const row = makeFallen('run_dup', { te_toca: true, waiting_msg: asked.msg_id, questions: [{ ...asked, question }],
      waiting: `Espera tu respuesta: ${shown}` })
    const ui = await mount(panel, { host: groupsWith([row], []) })
    try {
      await ui.toggle({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1 · te toca 1' })
      const item = ui.find({ type: 'ListItem', text: /run_dup/ })
      assert.ok(item, name)
      assert.equal(item.text.split(shown).length, 2, name)
    } finally {
      ui.unmount()
    }
  }
})

test('REQ-10: rows without the new fields keep today\'s titles and content', async () => {
  const ui = await mount(panel, { host: groupsWith([makeFallen('run_old', { questions: [asked] })], [exporting]) })
  try {
    const titles = ['En espera · 1', 'Cerrada, no sigue sola · 1', 'Suspendido · 1', 'Dormida, se despierta sola · 1']
    assert.deepEqual(groupTitles(ui.tree()), [...titles, 'Línea de tiempo'])
    for (const label of titles) await ui.toggle({ type: 'Collapsible', label })
    assert.equal(ui.find({ type: 'Badge' }), null)
    assert.equal(ui.findAll({ type: 'ListItem', text: /¿Corriste el script\?/ }).length, 3)
    assert.equal(ui.find({ type: 'ListItem', text: /Contestada/ }), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-9: marked rows below replace Nadie te necesita without changing the heading', async () => {
  const cases = [
    { name: 'cerrada', extra: { caidos: [marked] } },
    { name: 'suspendida', extra: { suspendidos: [marked] } },
    { name: 'dormida', extra: { dormidas: [{ ...marked, terminal: 'term_sleep' }] } },
    { name: 'en espera', extra: { en_espera: [{ ...exporting, te_toca: true }] } }
  ]
  for (const item of cases) {
    const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
      incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', ...item.extra }]
    }) } }) })
    try {
      assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }), item.name)
      assert.equal(ui.find({ type: 'Heading', text: /Te necesita/ }), null, item.name)
      const state = ui.find({ type: 'EmptyState' })
      assert.equal(state?.label, 'Te toca algo más abajo', item.name)
      assert.equal(state?.props.description, 'Abrí los grupos que dicen «te toca».', item.name)
      assert.notEqual(state?.props.icon, 'check', item.name)
    } finally {
      ui.unmount()
    }
  }
  const clean = await mount(panel, { host: groupsWith([paused], [exporting]) })
  try {
    const state = clean.find({ type: 'EmptyState' })
    assert.equal(state?.label, 'Nadie te necesita')
    assert.equal(state?.props.icon, 'check')
  } finally {
    clean.unmount()
  }
})

test('TurnLine labels waiting_at as Avisado and FallenRow hints are muted and xs', async () => {
  const ui = await mount(panel, { host: groupsWith([paused], []) })
  try {
    for (const label of ['Cerrada, no sigue sola · 1', 'Suspendido · 1', 'Dormida, se despierta sola · 1']) {
      await ui.toggle({ type: 'Collapsible', label })
    }
    const avisados = ui.findAll({ type: 'Text', text: /^Avisado / })
    assert.equal(avisados.length, 3)
    for (const node of avisados) {
      assert.equal(node.props.muted, true)
      assert.equal(node.props.size, 'xs')
    }
    for (const hint of [reopenHint, suspendedHint, 'Tocá para despertarla: retoma el trabajo sola y gasta cuota.']) {
      const node = ui.find({ type: 'Text', text: hint })
      assert.equal(node?.props.muted, true, hint)
      assert.equal(node?.props.size, 'xs', hint)
    }
  } finally {
    ui.unmount()
  }
})

test('answering or dismissing the last question hides its en_espera row before pendientes resolves', async () => {
  const waitingRow = { ...exporting, waiting: 'Espera tu respuesta: ¿Corriste el script?', te_toca: true, waiting_msg: asked.msg_id }
  const snapshot = () => ({
    incomplete: false, complete: true,
    projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [asked], en_espera: [waitingRow] }]
  })
  for (const mode of ['reply', 'resuelta'] as const) {
    let reads = 0
    let resolveNext: ((value: ReturnType<typeof snapshot>) => void) | undefined
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ++reads === 1 ? snapshot() : new Promise(resolve => { resolveNext = resolve }),
      responder: () => ({ ok: true })
    } }) })
    try {
      await ui.press({ type: 'ListItem', text: /¿Corriste el script\?/ })
      if (mode === 'reply') {
        await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
      } else {
        await ui.press({ type: 'Button', text: 'Ya resuelta' })
        await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
      }
      assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Nadie te necesita', mode)
      assert.equal(drawnGroup(ui.tree(), 'En espera'), undefined, mode)
      assert.equal(ui.find({ type: 'Collapsible', label: /En espera/ }), null, mode)
    } finally {
      resolveNext?.(snapshot())
      ui.unmount()
    }
  }
})

test('already-answered reply shows its notice without waiting for an unresolved pendientes read', async () => {
  const waitingRow = { ...exporting, waiting: 'Espera tu respuesta: ¿Corriste el script?', te_toca: true, waiting_msg: asked.msg_id }
  const snapshot = () => ({
    incomplete: false, complete: true,
    projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [asked], en_espera: [waitingRow] }]
  })
  let reads = 0
  let resolveNext: ((value: ReturnType<typeof snapshot>) => void) | undefined
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ++reads === 1 ? snapshot() : new Promise(resolve => { resolveNext = resolve }),
    responder: () => ({ ok: false, answered: true, message: 'Ya la habías respondido en su pestaña.' })
  } }) })
  try {
    await ui.press({ type: 'ListItem', text: /¿Corriste el script\?/ })
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.ok(ui.find({ type: 'Callout', text: /Ya la habías respondido/ }))
    assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Nadie te necesita')
    assert.equal(drawnGroup(ui.tree(), 'En espera'), undefined)
    resolveNext?.({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', en_espera: [] }] })
  } finally {
    resolveNext?.({ incomplete: false, complete: true, projects: [{ ...empty, id: 'alpha', name: 'alpha', en_espera: [] }] })
    ui.unmount()
  }
})

test('en_espera row stays when a conflict with the same msg_id remains visible, and returns on a read without the question', async () => {
  const waitingRow = { ...exporting, waiting: 'Espera tu respuesta: ¿Corriste el script?', te_toca: true, waiting_msg: asked.msg_id }
  const conflict = {
    ...asked,
    question: '¿Mostramos el aviso?',
    answers: [
      { text: 'sí', origin: 'supervisor' as const, label: null },
      { text: 'no', origin: 'tab' as const, label: null }
    ]
  }
  let current: { incomplete: boolean; complete: boolean; projects: Record<string, unknown>[] } = {
    incomplete: false, complete: true,
    projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [asked], conflicts: [], en_espera: [waitingRow] }]
  }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => current,
    responder: () => ({ ok: true })
  } }) })
  try {
    // Answering the question hides its en_espera row immediately while the question is still in the current view.
    await ui.press({ type: 'ListItem', text: /¿Corriste el script\?/ })
    await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
    assert.equal(drawnGroup(ui.tree(), 'En espera'), undefined)
    // A read bringing a conflict on the same msg_id keeps the en_espera row visible (sent only hides the question).
    current = {
      incomplete: false, complete: true,
      projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [asked], conflicts: [conflict], en_espera: [waitingRow] }]
    }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Collapsible', label: 'En espera · 1 · te toca 1' }))
    // A new read that still names waiting_msg without the question or conflict shows the row again.
    current = {
      incomplete: false, complete: true,
      projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: [], conflicts: [], en_espera: [waitingRow] }]
    }
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Collapsible', label: 'En espera · 1 · te toca 1' }))
    assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Te toca algo más abajo')
  } finally {
    ui.unmount()
  }
})

test('En espera keeps the order of the projects, whichever has the oldest question', async () => {
  const row = (run: string) => ({ ...exporting, run, intent: `intent/${run}/intent.md`, waiting: 'Espera la revisión' })
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    incomplete: false, complete: true, projects: [
      { ...empty, id: 'alpha', name: 'alpha', en_espera: [row('primero')] },
      { ...empty, id: 'beta', name: 'beta', questions: [asked], en_espera: [row('segundo')] }
    ]
  }) } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'En espera · 2' })
    const drawn = JSON.stringify(ui.tree())
    assert.ok(drawn.includes('primero') && drawn.indexOf('primero') < drawn.indexOf('segundo'))
  } finally {
    ui.unmount()
  }
})

const quietBox = (tree: unknown) => drawnNodes(tree).filter(node => node.type === 'Box' && node.props?.background === 'muted')
const quietRow = { ...exporting, te_toca: true as const }
const closedRow = { ...alpha.caidos[0], questions: [] }
const quietGroups = [
  ['en_espera', 'En espera', [exporting]],
  ['caidos', 'Cerrada, no sigue sola', [closedRow]],
  ['suspendidos', 'Suspendido', [closedRow]],
  ['dormidas', 'Dormida, se despierta sola', [{ ...closedRow, terminal: 'term_sleep' }]]
] as const
const quietHost = (...projects: object[]) => mockHost({ requests: {
  pendientes: () => ({ projects, incomplete: false, complete: true })
} })

for (const [field, name, rows] of quietGroups) {
  test('REQ-11: with questions, ' + field + ' alone sits in the quiet jobs box, under them', async () => {
    const ui = await mount(panel, { host: quietHost(beta, { ...empty, [field]: rows }) })
    try {
      assert.equal(ui.findAll({ type: 'Heading', text: 'Trabajos quietos' }).length, 1)
      const boxes = quietBox(ui.tree())
      assert.equal(boxes.length, 1)
      const { background, border, radius, paddingX, paddingY, gap } = boxes[0].props!
      assert.deepEqual({ background, border, radius, paddingX, paddingY, gap },
        { background: 'muted', border: true, radius: 'md', paddingX: 'md', paddingY: 'lg', gap: 'md' })
      const first = boxes[0].children![0] as DrawnNode
      assert.equal(first.type, 'Heading')
      assert.equal(first.props?.level, 3)
      assert.deepEqual(groupTitles(boxes[0]), [name + ' · 1'])
      assert.deepEqual(groupTitles(ui.tree()), ['beta · 1', name + ' · 1', 'Línea de tiempo'])
      assert.deepEqual(ui.warnings, [])
      assert.deepEqual(ui.errors, [])
    } finally { ui.unmount() }
  })
}

test('REQ-11: with all four groups at once there is one box, one heading, and the four titles in order', async () => {
  const ui = await mount(panel, { host: quietHost({
    ...empty,
    en_espera: [exporting],
    caidos: [closedRow],
    suspendidos: [closedRow],
    dormidas: [{ ...closedRow, terminal: 'term_sleep' }]
  }) })
  try {
    assert.equal(ui.findAll({ type: 'Heading', text: 'Trabajos quietos' }).length, 1)
    const boxes = quietBox(ui.tree())
    assert.equal(boxes.length, 1)
    assert.deepEqual(groupTitles(boxes[0]), [
      'En espera · 1',
      'Cerrada, no sigue sola · 1',
      'Suspendido · 1',
      'Dormida, se despierta sola · 1'
    ])
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally { ui.unmount() }
})

test('REQ-11: with none of the four groups there is no title and no box', async () => {
  const ui = await mount(panel, { host: quietHost(empty) })
  try {
    assert.equal(ui.find({ type: 'Heading', text: 'Trabajos quietos' }), null)
    assert.deepEqual(quietBox(ui.tree()), [])
    assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Nadie te necesita')
  } finally { ui.unmount() }
})

test('REQ-11: the empty state that points below stays outside the box', async () => {
  const ui = await mount(panel, { host: quietHost({ ...empty, en_espera: [quietRow] }) })
  try {
    assert.equal(ui.find({ type: 'EmptyState' })?.label, 'Te toca algo más abajo')
    const [box] = quietBox(ui.tree())
    assert.ok(box)
    assert.equal(drawnNodes(box).some(node => node.type === 'EmptyState'), false)
  } finally { ui.unmount() }
})

test('REQ-12: the closed and sleeping groups say whether they go on by themselves', async () => {
  const rows = [{ ...closedRow, te_toca: true as const }, { ...closedRow, run: 'run_two' }, { ...closedRow, run: 'run_three' }]
  const ui = await mount(panel, { host: quietHost({ ...empty, caidos: rows,
    dormidas: rows.map(row => ({ ...row, terminal: 'term_sleep' })) }) })
  try {
    const texts = ['Cerrada, no sigue sola', 'Dormida, se despierta sola'].map(name => {
      const group = drawnGroup(ui.tree(), name)
      return [group?.props?.title, group?.props?.description]
    })
    assert.deepEqual(texts, [
      ['Cerrada, no sigue sola · 3 · te toca 1', 'Los mensajes esperan hasta que la abras.'],
      ['Dormida, se despierta sola · 3 · te toca 1', 'Sigue cuando le llega un mensaje.']
    ])
  } finally { ui.unmount() }
})

const since = '2026-12-08T12:00:00Z'
const tabNotices = [
  { terminal: 'term_perm', name: 'orq-importar', kind: 'permiso' as const, since },
  { terminal: 'term_auto', name: 'sup-alpha', kind: 'auto_mode' as const, since },
  { terminal: 'term_text', name: 'orq-exportar', kind: 'sin_mandar' as const, since }
]
const permissionRow = { type: 'ListItem', text: /Frenada por un permiso/ }

test('header details and every text in a quiet group are 12 px', async () => {
  const rows = [
    { ...paused, te_toca: true as const, questions: [first] },
    makeFallen('run_blocked', { blocked: 'sin_sesion' })
  ]
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, channels: channelFixture({ kind: 'panel', defaulted: true }), projects: [{
      ...empty, id: 'alpha', name: 'alpha', caidos: rows, suspendidos: rows,
      dormidas: rows.map(item => ({ ...item, terminal: 'term_sleep' })), en_espera: [{ ...exporting, te_toca: true as const }]
    }] }),
    reabrir: () => ({ opened: true, focused: false })
  } }) })
  const sizes = (node: unknown) => drawnNodes(node).filter(item => item.type === 'Text').map(item => item.props?.size)
  try {
    for (const text of [/^Actualizado/, /^Avisos por:/]) assert.equal(ui.find({ type: 'Text', text })?.props.size, 'xs')
    for (const label of ['En espera · 1 · te toca 1', 'Cerrada, no sigue sola · 2 · te toca 1', 'Suspendido · 2 · te toca 1',
      'Dormida, se despierta sola · 2 · te toca 1']) await ui.toggle({ type: 'Collapsible', label })
    const check = (minimum: number) => {
      const found = sizes(quietBox(ui.tree())[0])
      assert.ok(found.length >= minimum, String(found.length))
      assert.deepEqual(found, found.map(() => 'xs'))
    }
    check(30)
    await ui.press({ type: 'ListItem', text: /run_reason/ })
    assert.ok(ui.find({ type: 'Text', text: /no se pudo ir a ella/ }))
    check(30)
  } finally { ui.unmount() }
})

// The project name is an 11 px label (Heading 3), so the question can be 14 px and the rest of the row 12 px.
test('a project list draws the question or notice at 14 px and every other text, age included, at 12 px', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...alpha, avisos_pestana: tabNotices.slice(0, 1) }], incomplete: false, complete: true }),
    'ir-a-pestana': () => ({ focused: false })
  } }) })
  try {
    await ui.press(permissionRow)
    const list = drawnNodes(ui.tree()).find(node => node.type === 'List' && node.props?.label === 'alpha')
    const rows = drawnNodes(list).filter(node => node.type === 'ListItem')
    assert.equal(rows.length, 3)
    for (const row of rows) {
      const texts = drawnNodes(row).filter(node => node.type === 'Text')
      assert.ok(texts.length >= 3)
      assert.deepEqual(texts.map(node => node.props?.size), texts.map((_, i) => i ? 'xs' : 'sm'))
      const ages = drawnNodes(row).filter(node => node.type === 'RelativeTime')
      assert.equal(ages.length, 1)
      assert.ok(texts.some(node => drawnNodes(node).includes(ages[0])), 'the age takes its size from a Text around it')
    }
  } finally { ui.unmount() }
})

test('tab notices head their project list with a "?" badge and add to every counter', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    projects: [{ ...alpha, avisos_pestana: tabNotices }, beta], incomplete: false, complete: true
  }) } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 6' }))
    projectOpen(ui, 'alpha', 5)
    const drawn = drawnNodes(projectList(ui.tree(), 'alpha'))
    const rows = drawn.filter(node => node.type === 'ListItem').map(node => JSON.stringify(node))
    assert.equal(rows.length, 5)
    for (const [index, text, name] of [
      [0, 'Frenada por un permiso', 'importar'],
      [1, 'Frenada por el cartel de modo automático', 'sup-alpha'],
      [2, 'Te preguntó algo sin mandarlo', 'exportar']
    ] as const) {
      assert.ok(rows[index].includes(text), rows[index])
      assert.ok(rows[index].includes(name), rows[index])
    }
    assert.equal(ui.findAll({ type: 'Badge', text: '?' }).length, 3)
    await toggleProject(ui, 'alpha')
    assert.equal(ui.find(permissionRow), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    assert.equal(ui.find({ type: 'Text', text: /plegadas/ })?.text, '5 plegadas')
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally { ui.unmount() }
})

test('tab notices go from oldest to newest and place their project by the oldest one', async () => {
  const [perm, auto] = tabNotices
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    projects: [alpha, { ...empty, avisos_pestana: [
      { ...perm, since: '2020-01-02T12:00:00Z' }, { ...auto, since: '2020-01-01T12:00:00Z' }
    ] }], incomplete: false, complete: true
  }) } }) })
  try {
    assert.equal(groupTitles(ui.tree())[0], 'Vacío · 2')
    const rows = drawnNodes(projectList(ui.tree(), 'Vacío')).filter(node => node.type === 'ListItem').map(node => JSON.stringify(node))
    assert.match(rows[0], /Frenada por el cartel de modo automático/)
    assert.match(rows[1], /Frenada por un permiso/)
    assert.match(rows[0], /sup-alpha · ir a la pestaña/)
  } finally { ui.unmount() }
})

test('tapping a tab notice goes to its tab and a failed focus is shown on the row', async () => {
  const focused: unknown[] = []
  let result: boolean | Error = false
  let at = since
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...empty, avisos_pestana: [{ ...tabNotices[0], since: at }] }], incomplete: false, complete: true }),
    'ir-a-pestana': input => {
      focused.push(input)
      if (result instanceof Error) throw result
      return { focused: result }
    }
  } }) })
  const failure = { type: 'Text', text: 'No se pudo enfocar la pestaña.' }
  try {
    await ui.press(permissionRow)
    assert.deepEqual(focused, [{ terminal: 'term_perm', since }])
    assert.equal(ui.find(failure)?.props.tone, 'danger')
    // Without an agent in sight, estado dates the notice at each read.
    at = '2026-12-08T12:04:00Z'
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(failure)?.props.tone, 'danger')
    result = true
    await ui.press(permissionRow)
    assert.equal(ui.find(failure), null)
    result = new Error('Orca no respondió.')
    await ui.press(permissionRow)
    assert.ok(ui.find({ type: 'Text', text: 'Orca no respondió.' }))
  } finally { ui.unmount() }
})

test('a project with only tab notices replaces Nadie te necesita, and without them nothing changes', async () => {
  let extra: { avisos_pestana?: typeof tabNotices } = {}
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...empty, ...extra }], incomplete: false, complete: true })
  } }) })
  try {
    const before = JSON.stringify(drawnNodes(ui.tree()).map(node => node.type))
    assert.ok(ui.find({ type: 'EmptyState' }))
    extra = { avisos_pestana: [] }
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(JSON.stringify(drawnNodes(ui.tree()).map(node => node.type)), before)
    extra = { avisos_pestana: tabNotices.slice(0, 1) }
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
    projectOpen(ui, 'Vacío', 1)
    assert.ok(ui.find(permissionRow))
  } finally { ui.unmount() }
})

test('a tab notice beside a "te toca" row replaces the empty state and stays outside the quiet box', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    projects: [{ ...empty, avisos_pestana: tabNotices.slice(0, 1), en_espera: [{
      run: 'run_wait', intent: 'intent/exportar/intent.md', waiting: 'Espera tu respuesta: ¿Seguimos?', te_toca: true as const
    }] }], incomplete: false, complete: true
  }) } }) })
  try {
    const check = () => {
      assert.equal(ui.find({ type: 'EmptyState' }), null)
      const box = drawnNodes(ui.tree()).find(node => node.type === 'Box' && node.props?.background === 'muted')
      assert.ok(JSON.stringify(box).includes('Trabajos quietos'))
      assert.ok(!JSON.stringify(box).includes('Frenada por un permiso'))
    }
    check()
    assert.ok(ui.find(permissionRow))
    await toggleProject(ui, 'Vacío')
    check()
  } finally { ui.unmount() }
})

test('a failed project beside a folded one with only a tab notice keeps the quiet box and claims nothing', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({ projects: [
    { ...empty, avisos_pestana: tabNotices.slice(0, 1), en_espera: [{ run: 'run_wait', intent: 'intent/exportar/intent.md', waiting: 'No avisó qué espera' }] },
    { ...empty, id: 'rota', name: 'Rota', error: 'No se pudo leer' }
  ], incomplete: false, complete: true }) } }) })
  try {
    await toggleProject(ui, 'Vacío')
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.ok(ui.find({ type: 'Text', text: '1 plegada' }))
    assert.ok(ui.find({ type: 'Callout', text: /Rota · No se pudo leer/ }))
    assert.ok(ui.find({ type: 'Heading', text: 'Trabajos quietos' }))
  } finally { ui.unmount() }
})

test('a project is a small label with its count and a button that folds it; tapping the name does nothing', async () => {
  const ui = await mount(panel, { host: projectHost() })
  try {
    const label = ui.find({ type: 'Heading', text: 'alpha · 2' })
    assert.equal(label?.props.level, 3)
    assert.equal(label?.props.onPress, undefined)
    const drawn = (name: string) => {
      const button = ui.find({ type: 'IconButton', label: name })
      return [button?.props.icon, button?.props.size, button?.props.variant]
    }
    assert.deepEqual(drawn('Plegar alpha'), ['collapse', 'sm', 'ghost'])
    await toggleProject(ui, 'alpha')
    assert.deepEqual(drawn('Desplegar alpha'), ['expand', 'sm', 'ghost'])
    assert.deepEqual(ui.persisted.plugin.foldedProjects, ['alpha'])
    assert.equal(projectList(ui.tree(), 'alpha'), undefined)
    assert.ok(projectList(ui.tree(), 'beta'))
  } finally { ui.unmount() }
})

test('a question row has the agent icon and a tab notice row the terminal icon, with its "?" at the right of the first line', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    projects: [{ ...beta, avisos_pestana: tabNotices.slice(0, 1) }], incomplete: false, complete: true
  }) } }) })
  try {
    assert.equal(ui.find(secondRow)?.props.icon, 'agent')
    assert.equal(ui.find(permissionRow)?.props.icon, 'terminal')
    const row = drawnNodes(ui.tree()).find(node => node.type === 'ListItem' && node.props?.icon === 'terminal')
    const [text, mark] = drawnNodes(row).filter(node => node.type === 'Box' && node.props?.direction === 'row')[0].children as DrawnNode[]
    // The text takes the free space and can shrink, so a long one wraps instead of pushing the mark out.
    assert.deepEqual([text.props?.grow, text.props?.minWidth, textOf(drawnNodes(text)[1])], [true, 0, 'Frenada por un permiso'])
    assert.deepEqual([mark.props?.shrink, drawnNodes(mark)[1].type], [false, 'Badge'])
  } finally { ui.unmount() }
})

test('a line separates the header from the list', async () => {
  const ui = await mount(panel, { host: projectHost() })
  try {
    const top = (ui.tree() as DrawnNode).children as DrawnNode[]
    const header = top.findIndex(node => drawnNodes(node).some(child => child.type === 'IconButton' && child.props?.label === 'Actualizar'))
    assert.ok(header >= 0)
    assert.equal(top[header + 1]?.type, 'Separator')
  } finally { ui.unmount() }
})

test('the project groups share one widely spaced stack, which is not drawn without groups', async () => {
  const stacks = (tree: unknown) => drawnNodes(tree).filter(node => node.type === 'Stack' && node.props?.gap === 'lg')
  const ui = await mount(panel, { host: projectHost() })
  try {
    const [stack, ...others] = stacks(ui.tree())
    assert.equal(others.length, 0)
    assert.equal(stack?.children?.length, 2)
    for (const name of ['alpha', 'beta']) assert.ok(projectList(stack, name))
  } finally { ui.unmount() }
  const empty = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({ projects: [], incomplete: false, complete: true }) } }) })
  try {
    assert.equal(stacks(empty.tree()).length, 0)
  } finally { empty.unmount() }
})

test('a long name with nowhere to wrap is shortened in the project label only', async () => {
  const unbroken = 'mi_proyecto_de_observabilidad_con_nombre_largo'
  const hyphenated = 'mi-proyecto-de-observabilidad-con-nombre-largo'
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    incomplete: false, complete: true, projects: [{ ...alpha, name: unbroken }, { ...beta, name: hyphenated }]
  }) } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'mi_proyecto_de_observab… · 2' }))
    assert.ok(ui.find({ type: 'IconButton', label: `Plegar ${unbroken}` }))
    assert.ok(projectList(ui.tree(), unbroken))
    assert.ok(ui.find({ type: 'Heading', text: `${hyphenated} · 1` }))
  } finally { ui.unmount() }
})

test('REQ-7: question and notice rows have no air of their own above the text; quiet rows keep theirs', async () => {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({
    incomplete: false, complete: true, projects: [{
      ...beta, avisos_pestana: tabNotices.slice(0, 1), en_espera: [exporting], caidos: [closedRow], suspendidos: [closedRow],
      dormidas: [{ ...closedRow, terminal: 'term_sleep' }]
    }]
  }) } }) })
  try {
    for (const name of ['En espera', 'Cerrada, no sigue sola', 'Suspendido', 'Dormida, se despierta sola']) {
      await ui.toggle({ type: 'Collapsible', label: name + ' · 1' })
    }
    const rows = drawnNodes(ui.tree()).filter(node => node.type === 'ListItem')
    assert.equal(rows.length, 6)
    const boxes = rows.map(row => row.children?.[0] as DrawnNode)
    assert.deepEqual(boxes.map(box => box.props?.paddingY), [undefined, undefined, 'xs', 'xs', 'xs', 'xs'])
    for (const box of boxes.slice(0, 2)) {
      assert.equal(box.props?.padding, undefined)
      // The air between rows goes under the text, with the same height as before: the box gap plus this.
      const last = box.children?.at(-1) as DrawnNode
      assert.deepEqual([last.type, last.props?.height], ['Box', 4])
    }
    // Centered, the badge would push the first line below the icon.
    assert.equal((boxes[0].children?.[0] as DrawnNode).props?.align, 'start')
  } finally { ui.unmount() }
})

test('REQ-1: a permission notice says what it asks for, and without it the text of today', async () => {
  const [perm] = tabNotices
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({ projects: [{ ...empty, avisos_pestana: [
    { ...perm, pide: 'correr git push' }, { ...perm, terminal: 'term_plain', since: '2026-12-08T12:01:00Z' }
  ] }], incomplete: false, complete: true }) } }) })
  try {
    assert.ok(ui.find({ type: 'ListItem', text: /Pide permiso para correr git push/ }))
    assert.equal(ui.findAll(permissionRow).length, 1)
  } finally { ui.unmount() }
})

test('REQ-3: a tapped notice is out of the list and the counts until a reading fails', async () => {
  const [perm, auto] = tabNotices
  let fail = false
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => {
    if (fail) throw new Error('sin lectura')
    return { projects: [{ ...alpha, avisos_pestana: [{ ...perm, tocado: true as const }, auto] }, beta], incomplete: false, complete: true }
  } } }) })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 4' }))
    projectOpen(ui, 'alpha', 3)
    assert.equal(ui.find(permissionRow), null)
    fail = true
    await ui.post('pendientes.changed', { ok: false })
    assert.ok(ui.find(permissionRow))
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 5' }))
  } finally { ui.unmount() }
})

test('REQ-8: only the list row cuts the question at 76; the rest stays at 90', async () => {
  const words = (count: number) => Array(count).fill('palabra').join(' ') + '…'
  const item = { ...second, question: Array(20).fill('palabra').join(' ') }
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...beta, questions: [item] }], incomplete: false, complete: true }),
    responder: () => ({ ok: true })
  } }) })
  try {
    assert.ok(ui.find({ type: 'Text', text: words(9) }))
    await ui.press({ type: 'ListItem', text: /palabra/ })
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.ok(ui.find({ type: 'Text', text: `Marcada como resuelta: «${words(11)}»` }))
  } finally { ui.unmount() }
})

const unnamed = { ...first, orchestrator: 'orq-?' }
const unnamedHost = (responder: (input: ReplyInput) => unknown, live = () => [unnamed, { ...unnamed, msg_id: 'msg_otra', question: '¿Otra?' }]) =>
  mockHost({ requests: {
    pendientes: () => ({ projects: [{ ...empty, id: 'alpha', name: 'alpha', questions: live(),
      avisos_pestana: [{ terminal: 'term_perm', name: 'orq-?', kind: 'permiso' as const, since: first.created_at }] }],
    incomplete: false, complete: true }),
    responder: responder as never
  } })
const neverShown = (ui: { tree: () => unknown }) => assert.doesNotMatch(JSON.stringify(ui.tree()), /orq-\?|"\?[ "]· ir/)

test('REQ-9: a question with no job written down says so in the list, the detail and the send texts', async () => {
  const ui = await mount(panel, { host: unnamedHost(() => ({ ok: true })) })
  try {
    assert.ok(ui.find({ type: 'Text', text: 'Sin trabajo anotado' }))
    assert.ok(ui.find({ type: 'Text', text: 'Sin trabajo anotado · ir a la pestaña' }))
    neverShown(ui)
    await ui.press(firstRow)
    assert.ok(ui.find({ type: 'Text', text: /alpha · Sin trabajo anotado/ }))
    assert.ok(ui.find({ type: 'Field', label: 'Elegí una: se envía a quien preguntó al instante' }))
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    assert.ok(ui.find({ type: 'Callout', text: /Quien preguntó no recibe nada\./ }))
    await ui.press({ type: 'Button', text: 'Cancelar' })
    neverShown(ui)
    await ui.press({ type: 'ListItem', text: 'a) CSV' })
    assert.ok(ui.find({ type: 'Callout', text: /Enviado a quien preguntó: «a\) CSV»/ }))
    neverShown(ui)
  } finally { ui.unmount() }
})

test('REQ-9: the next one in the queue and an already answered one name whoever asked in words', async () => {
  let answered = false
  const ui = await mount(panel, { host: unnamedHost(() =>
    answered ? { ok: false, answered: true, message: 'Ya tenía respuesta.' } : { ok: true }) })
  try {
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'Listo', { submit: true })
    assert.ok(ui.find({ type: 'Callout', text: /Enviado a quien preguntó: «Listo»\. Ahora: quien preguntó · / }))
    neverShown(ui)
    answered = true
    // Not a reply: one sent right after the auto-advance is ignored as a double tap.
    await ui.press({ type: 'Button', text: 'Ya resuelta' })
    await ui.press({ type: 'Button', text: 'Sacar sin avisar' })
    assert.ok(ui.find({ type: 'Callout', text: /Quien preguntó, «¿Otra\?»: Ya tenía respuesta\./ }))
    neverShown(ui)
  } finally { ui.unmount() }
})

test('REQ-9: a question that closes elsewhere, and a notice saved before, never show orq-?', async () => {
  let live = [unnamed]
  const saved = [
    { id: 'gone_1', text: 'La pregunta de orq-? ya no está en la cola.' },
    { id: 'gone_2', text: 'orq-?, «¿Vieja?»: Ya tenía respuesta. Tu borrador: «La pregunta de orq-?»' }
  ]
  const ui = await mount(panel, { host: unnamedHost(() => ({ ok: true }), () => live),
    persisted: { plugin: { closedNotices: saved } } })
  try {
    assert.ok(ui.find({ type: 'Callout', text: /La pregunta que tenías abierta ya no está en la cola\./ }))
    // What Denis typed is shown as typed.
    assert.ok(ui.find({ type: 'Text', text: 'Quien preguntó, «¿Vieja?»: Ya tenía respuesta. Tu borrador: «La pregunta de orq-?»' }))
    await ui.press(firstRow)
    await ui.type({ type: 'Input', label: 'Respuesta' }, 'Mi borrador')
    live = []
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /La pregunta que tenías abierta ya no está en la cola\. Tu borrador no se envió: «Mi borrador»/ }))
  } finally { ui.unmount() }
})

test('REQ-10: a new hour mounts its relative time again, so it starts from the current clock', async () => {
  const at = first.created_at
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => ({ incomplete: false, complete: true,
    projects: [{ ...beta, avisos_pestana: [{ ...tabNotices[0], since: at }],
      en_espera: [{ ...exporting, te_toca: true, waiting_at: at }],
      suspendidos: [{ ...closedRow, waiting_at: at }] }] }) } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Suspendido · 1' })
    const times = drawnNodes(ui.tree()).filter(node => node.type === 'RelativeTime')
    assert.ok(times.length >= 4, String(times.length))
    assert.deepEqual(times.map(node => String(node.key)), times.map(node => String(node.props?.at)))
  } finally { ui.unmount() }
})

for (const below of [true, false]) {
  test(`the hint of a tapped notice only silences Nadie te necesita, with ${below ? 'a' : 'no'} turn below`, async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const permit = { terminal: 'term_permit', name: 'orq-importar', kind: 'permiso' as const, since: reasonAt }
    let notices: object[] = [permit]
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ incomplete: false, complete: true, projects: [
        { ...empty, id: 'alpha', name: 'alpha', caidos: below ? [marked] : [], avisos_pestana: notices }
      ] }),
      'ir-a-pestana': () => ({ focused: true })
    } }) })
    try {
      await ui.press(permissionRow)
      notices = [{ ...permit, tocado: true }]
      await ui.press({ type: 'IconButton', label: 'Actualizar' })
      // One step ends one of the panel's pauses; 60 outlast its wait for the window.
      for (let step = 0; step < 60; step++) {
        mock.timers.tick(1000)
        await ui.settled()
      }
      assert.ok(ui.find({ type: 'Text', text: 'Si no ves la pestaña acá y tenés otra ventana de Orca, buscala ahí.' }))
      assert.equal(ui.find({ type: 'EmptyState' })?.label, below ? 'Te toca algo más abajo' : undefined)
    } finally {
      ui.unmount()
      mock.timers.reset()
    }
  })
}
