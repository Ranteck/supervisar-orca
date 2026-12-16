import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { BotStatus, Conflict, ProjectView, Question, ReplyInput, Snapshot } from '../src/protocol'

const baseQuestion: Question = {
  msg_id: 'msg_q1',
  orchestrator: 'orq-demo',
  created_at: '2026-12-10T10:00:00Z',
  question: '¿Aprobamos el cambio?',
  options: ['a) Sí', 'b) No'],
  options_text: 'a) Sí · b) No',
  recommended: 0,
  context: '',
  terminal: 'term_demo'
}

const makeQuestion = (msg_id: string, overrides: Partial<Question> = {}): Question => ({
  ...baseQuestion,
  msg_id,
  ...overrides
})

const makeProject = (id: string, overrides: Partial<ProjectView> = {}): ProjectView => ({
  id,
  name: id,
  questions: [],
  conflicts: [],
  caidos: [],
  ...overrides
})

const makeSnapshot = (projects: ProjectView[], overrides: Partial<Snapshot> = {}): Snapshot => ({
  projects,
  incomplete: false,
  complete: true,
  bot: { away: false, thresholdMinutes: 0, pending: [] },
  ...overrides
})

const inputSel = { type: 'Input', label: 'Respuesta' }
const sendSel = { type: 'Button', text: 'Enviar' }
const sendingSel = { type: 'Button', text: 'Enviando…' }
const resolvedSel = { type: 'Button', text: 'Ya resuelta' }
const confirmResolvedSel = { type: 'Button', text: 'Sacar sin avisar' }
const tabSel = { type: 'Button', text: 'Ir a la pestaña' }
const prevSel = { type: 'IconButton', label: 'Anterior' }
const nextSel = { type: 'IconButton', label: 'Siguiente' }
const backSel = { type: 'Button', text: '← Pendientes' }
const botCollapsible = { type: 'Collapsible', label: 'Bot del celular' }
const awaySwitch = { type: 'Switch', label: 'Fuera de la PC' }
const backOnlineBtn = { type: 'Button', text: 'Volví' }
const restartBotBtn = { type: 'Button', text: 'Reiniciar chat del bot' }

const hasLoneSurrogate = (text: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)
const controlChars = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const closedNoticeCallout = (ui: Awaited<ReturnType<typeof mount>>) =>
  ui.findAll({ type: 'Callout' }).find(node => node.props.title === 'Se cerró en otro lado') ?? null

// --- REQ-2 & REQ-9 ---

test('REQ-2 REQ-9: double tap while in flight sends once, and taps at 999 ms vs 1000 ms after auto-advance behave correctly', { timeout: 3000 }, async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-alpha', question: '¿Primera?' })
  const q2 = makeQuestion('msg_2', { orchestrator: 'orq-beta', question: '¿Segunda?', created_at: '2026-12-10T10:01:00Z' })
  const q3 = makeQuestion('msg_3', { orchestrator: 'orq-gamma', question: '¿Tercera?', created_at: '2026-12-10T10:02:00Z' })
  const replies: ReplyInput[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [q1, q2, q3] })]),
        responder: async input => {
          replies.push(input)
          if (replies.length === 1) await firstGate
          return { ok: true }
        }
      }
    })
  })
  const realNow = Date.now
  let now = 100_000
  Date.now = () => now
  let inFlight: Promise<void> | undefined
  try {
    await ui.press({ type: 'ListItem', text: /¿Primera\?/ })
    const optA = { type: 'ListItem', text: /^a\) Sí/ }

    inFlight = ui.press(optA)
    await new Promise<void>(resolve => setImmediate(resolve))
    const sendingOpt = ui.find({ type: 'ListItem', text: 'Enviando…' })
    assert.ok(sendingOpt)
    assert.equal(sendingOpt.disabled, false)
    assert.equal(ui.find({ type: 'ListItem', text: 'b) No' })?.disabled, true)
    assert.equal(ui.find(sendingSel), null)
    assert.equal(ui.find(sendSel)?.disabled, true)

    // Second tap on the enabled option while still sending must not trigger a duplicate send.
    const secondTap = ui.press({ type: 'ListItem', text: 'Enviando…' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(replies.length, 1)

    releaseFirst()
    await Promise.all([inFlight, secondTap])

    // Auto-advanced to q2 at t = 100_000.
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))

    // At 999 ms: neither option tap, Enter submit, nor Enviar button may send to orq-beta.
    now = 100_999
    await ui.press(optA)
    await ui.type(inputSel, 'Texto rápido', { submit: true })
    await ui.press(sendSel)
    assert.equal(replies.length, 1)
    assert.ok(ui.find({ type: 'Heading', text: '¿Segunda?' }))
    assert.equal(ui.valueOf(inputSel), 'Texto rápido')

    // At 1000 ms: option tap sends to orq-beta and advances to q3.
    now = 101_000
    await ui.press(optA)
    assert.equal(replies.length, 2)
    assert.deepEqual(replies[1], { project: 'alpha', msg_id: 'msg_2', action: 'reply', body: 'a) Sí' })
    assert.ok(ui.find({ type: 'Heading', text: '¿Tercera?' }))
  } finally {
    releaseFirst?.()
    await inFlight
    Date.now = realNow
    ui.unmount()
  }
})

test('REQ-9: sending a draft matching an option text marks only footer Enviar as Enviando… and keeps options disabled', { timeout: 3000 }, async () => {
  const q1 = makeQuestion('msg_1', { options: ['a) Sí', 'a) Sí'] })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const replies: ReplyInput[] = []

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [q1] })]),
        responder: async input => {
          replies.push(input)
          await gate
          return { ok: true }
        }
      }
    })
  })
  let pending: Promise<void> | undefined
  try {
    await ui.press({ type: 'ListItem', text: /¿Aprobamos/ })
    await ui.type(inputSel, 'a) Sí')
    pending = ui.press(sendSel)
    await new Promise<void>(resolve => setImmediate(resolve))

    const sendingButtons = ui.findAll(sendingSel)
    assert.equal(sendingButtons.length, 1)
    assert.equal(ui.findAll({ type: 'ListItem', text: 'Enviando…' }).length, 0)
    const optionItems = ui.findAll({ type: 'ListItem', text: /^a\) Sí/ })
    assert.equal(optionItems.length, 2)
    assert.equal(optionItems[0].disabled, true)
    assert.equal(optionItems[1].disabled, true)

    release()
    await pending
    assert.deepEqual(replies, [{ project: 'alpha', msg_id: 'msg_1', action: 'reply', body: 'a) Sí' }])
    assert.ok(ui.find({ type: 'Callout', text: 'Listo Enviado a orq-demo: «a) Sí»' }))
  } finally {
    release?.()
    await pending
    ui.unmount()
  }
})

test('REQ-2: manual navigation clears the 1 s guard and answering the last queue item shows list notice without delaying next manual open', { timeout: 3000 }, async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-alpha', question: '¿Uno?' })
  const q2 = makeQuestion('msg_2', { orchestrator: 'orq-beta', question: '¿Dos?', created_at: '2026-12-10T10:01:00Z' })
  const q3 = makeQuestion('msg_3', { orchestrator: 'orq-gamma', question: '¿Tres?', created_at: '2026-12-10T10:02:00Z' })
  let current = [q1, q2, q3]
  const replies: ReplyInput[] = []

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: current })]),
        responder: input => {
          replies.push(input)
          return { ok: true }
        }
      }
    })
  })
  const realNow = Date.now
  let now = 200_000
  Date.now = () => now
  try {
    await ui.press({ type: 'ListItem', text: /¿Uno\?/ })
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Dos?' }))

    // Manual navigation (Next then Prev) within 0 ms resets autoAdvancedAt.
    await ui.press(nextSel)
    await ui.press(prevSel)
    await ui.press({ type: 'ListItem', text: 'b) No' })
    assert.equal(replies.length, 2)
    assert.ok(ui.find({ type: 'Heading', text: '¿Tres?' }))

    // Answering the last remaining item (after 1 s guard elapses) returns to list with destination notice.
    now += 1000
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    assert.equal(replies.length, 3)
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    const notice = ui.find({ type: 'Callout', text: 'Listo Enviado a orq-gamma: «a) Sí»' })
    assert.equal(notice?.props.tone, 'success')

    // New question arrives; opening manually at the same timestamp sends immediately.
    const q4 = makeQuestion('msg_4', { orchestrator: 'orq-delta', question: '¿Cuatro?', created_at: '2026-12-10T10:03:00Z' })
    current = [q4]
    await ui.post('pendientes.changed', { ok: true })
    await ui.press({ type: 'ListItem', text: /¿Cuatro\?/ })
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    assert.equal(replies.length, 4)
  } finally {
    Date.now = realNow
    ui.unmount()
  }
})

// --- REQ-10 ---

test('REQ-10: uncertain responder result preserves draft on option tap, survives question removal, and distinguishes Ya resuelta timeout', async () => {
  const q1 = makeQuestion('msg_1', { terminal: 'term_1' })
  let live = [q1]
  let mode: 'uncertain' | 'confirmed' = 'uncertain'

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: live })]),
        responder: input => {
          if (input.action === 'resuelta') {
            throw hostError('timeout', 'El supervisor no confirmó a tiempo.')
          }
          if (mode === 'uncertain') return { ok: false, uncertain: true, message: 'Entrega sin confirmar.' }
          throw hostError('action_failed', 'Falla confirmada.')
        }
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Aprobamos/ })
    await ui.type(inputSel, 'Borrador importante')

    // Uncertain result after touching an option must keep the draft and stay on q1.
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    let callout = ui.find({ type: 'Callout', text: /Entrega sin confirmar\./ })
    assert.equal(callout?.props.title, 'Puede que haya llegado')
    assert.equal(callout?.props.tone, 'warning')
    assert.ok(callout?.text.includes('Ir a la pestaña'))
    assert.equal(ui.valueOf(inputSel), 'Borrador importante')

    // Background refresh removing q1 (because the uncertain reply actually arrived) must keep q1 open with the warning & draft.
    live = []
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Aprobamos el cambio?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador importante')
    assert.equal(closedNoticeCallout(ui), null)

    // Timeout on Ya resuelta must NOT say "Puede que haya llegado" or erase draft.
    await ui.press(resolvedSel)
    await ui.press(confirmResolvedSel)
    callout = ui.find({ type: 'Callout', text: /El supervisor no confirmó a tiempo\./ })
    assert.equal(callout?.props.title, 'No se pudo marcar como resuelta')
    assert.equal(callout?.props.tone, 'danger')
    assert.equal(callout?.text.includes('Ir a la pestaña'), false)
    assert.equal(ui.valueOf(inputSel), 'Borrador importante')

    // Confirmed failure stays "No se envió" (danger) with draft intact.
    mode = 'confirmed'
    await ui.press(sendSel)
    callout = ui.find({ type: 'Callout', text: /Falla confirmada\./ })
    assert.equal(callout?.props.title, 'No se envió')
    assert.equal(callout?.props.tone, 'danger')
    assert.equal(ui.valueOf(inputSel), 'Borrador importante')
  } finally {
    ui.unmount()
  }
})

// --- REQ-11 ---

test('REQ-11: partial, statusTruncated (complete: false), and error reads preserve detail and draft when question returns', async () => {
  const q1 = makeQuestion('msg_1', { question: '¿Seguimos?' })
  let snap: Snapshot = makeSnapshot([makeProject('alpha', { questions: [q1] })])
  let fail = false

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => {
          if (fail) throw new Error('Error de red')
          return snap
        }
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Borrador en vuelo')

    // Incomplete false but complete false (e.g. workspace statusTruncated): must NOT treat as closed.
    snap = makeSnapshot([makeProject('alpha', { questions: [] })], { incomplete: false, complete: false })
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador en vuelo')
    assert.equal(closedNoticeCallout(ui), null)

    // Read error: detail and draft must stay intact.
    fail = true
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador en vuelo')

    // Question comes back: full detail restored with draft.
    fail = false
    snap = makeSnapshot([makeProject('alpha', { questions: [q1] })])
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador en vuelo')
    assert.equal(closedNoticeCallout(ui), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-11: complete read persists closed notice across reload until dismissed, including after a confirmed failed send', async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-demo', question: '¿Seguimos?' })
  let live = [q1]
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([makeProject('alpha', { questions: live })]),
      responder: () => { throw hostError('action_failed', 'Error confirmado.') }
    }
  })
  const ui = await mount(panel, { host })
  let persisted
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Borrador guardado')

    // Confirmed failed own send followed by complete read removing q1 -> returns to list with warning citing draft.
    await ui.press(sendSel)
    assert.ok(ui.find({ type: 'Callout', text: /Error confirmado\./ }))
    live = []
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.ok(ui.find({ type: 'Callout', text: /La pregunta de orq-demo ya no está en la cola\. Tu borrador no se envió: «Borrador guardado»/ }))
    assert.equal(closedNoticeCallout(ui)?.props.title, 'Se cerró en otro lado')
    assert.equal((ui.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_1'])], 'Borrador guardado')
  } finally {
    ui.unmount()
  }

  // Fresh question closing elsewhere without own send -> persists warning across reload until dismissed.
  live = [q1]
  const ui2 = await mount(panel, { host })
  try {
    await ui2.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui2.type(inputSel, 'Borrador persistido')
    live = []
    await ui2.post('pendientes.changed', { ok: true })
    assert.ok(ui2.find({ type: 'Callout', text: /Tu borrador no se envió: «Borrador persistido»/ }))
    persisted = ui2.persisted
  } finally {
    ui2.unmount()
  }

  const reopened = await mount(panel, { host, persisted })
  try {
    assert.ok(reopened.find({ type: 'Callout', text: /Tu borrador no se envió: «Borrador persistido»/ }))
    await reopened.press({ type: 'Button', text: 'Cerrar' })
    assert.equal(closedNoticeCallout(reopened), null)
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_1'])], undefined)
  } finally {
    reopened.unmount()
  }
})

test('REQ-11: reopening panel after selected question closed while unmounted shows warning with draft or common notice without draft', async () => {
  const q1 = makeQuestion('msg_1', { question: '¿Primera?' })
  const q2 = makeQuestion('msg_2', { question: '¿Segunda?', created_at: '2026-12-10T11:00:00Z' })
  let live = [q1, q2]
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([makeProject('alpha', { questions: live })])
    }
  })

  // With draft.
  const uiDraft = await mount(panel, { host })
  let persistedDraft
  try {
    await uiDraft.press({ type: 'ListItem', text: /¿Primera\?/ })
    await uiDraft.type(inputSel, 'Mi borrador')
    persistedDraft = uiDraft.persisted
  } finally {
    uiDraft.unmount()
  }
  live = [q2]
  const reopenedDraft = await mount(panel, { host, persisted: persistedDraft })
  try {
    const notice = reopenedDraft.find({ type: 'Callout', text: /La pregunta que tenías abierta ya no está en la cola\. Tu borrador no se envió: «Mi borrador»/ })
    assert.equal(notice?.props.tone, 'warning')
    assert.equal(notice?.props.title, 'Se cerró en otro lado')
    assert.equal(reopenedDraft.persisted.plugin.selected, null)
    assert.equal((reopenedDraft.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_1'])], 'Mi borrador')
    await reopenedDraft.press({ type: 'Button', text: 'Cerrar' })
    assert.equal(closedNoticeCallout(reopenedDraft), null)
    assert.equal((reopenedDraft.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_1'])], undefined)
  } finally {
    reopenedDraft.unmount()
  }

  // Without draft.
  live = [q1, q2]
  const uiNoDraft = await mount(panel, { host })
  let persistedNoDraft
  try {
    await uiNoDraft.press({ type: 'ListItem', text: /¿Primera\?/ })
    persistedNoDraft = uiNoDraft.persisted
  } finally {
    uiNoDraft.unmount()
  }
  live = [q2]
  const reopenedNoDraft = await mount(panel, { host, persisted: persistedNoDraft })
  try {
    assert.equal(closedNoticeCallout(reopenedNoDraft), null)
    assert.deepEqual(reopenedNoDraft.persisted.plugin.closedNotices ?? [], [])
    const notice = reopenedNoDraft.find({ type: 'Callout', text: 'Pregunta cerrada La pregunta que tenías abierta se cerró en otro lado.' })
    assert.equal(notice?.props.tone, 'neutral')
    assert.equal(notice?.props.title, 'Pregunta cerrada')
    await reopenedNoDraft.press({ type: 'ListItem', text: /¿Segunda\?/ })
    await reopenedNoDraft.press(backSel)
    assert.equal(reopenedNoDraft.find({ type: 'Callout', text: /se cerró en otro lado/ }), null)
  } finally {
    reopenedNoDraft.unmount()
  }
})

test('REQ-11: complete read omitting the open question project keeps selection and detail open', async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-alpha', question: '¿Seguimos en alpha?' })
  const q2 = makeQuestion('msg_2', { orchestrator: 'orq-beta', question: '¿Seguimos en beta?', created_at: '2026-12-10T11:00:00Z' })
  let projects = [
    makeProject('alpha', { questions: [q1] }),
    makeProject('beta', { questions: [q2] })
  ]
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot(projects, { complete: true })
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos en alpha\?/ })
    await ui.type(inputSel, 'Borrador en proyecto faltante')

    // Project alpha skipped by fuentes.ts (e.g. missing-directory), complete remains true.
    projects = [makeProject('beta', { questions: [q2] })]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos en alpha?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador en proyecto faltante')
    assert.equal(closedNoticeCallout(ui), null)
    assert.equal((ui.persisted.plugin.selected as { id: string }).id, JSON.stringify(['alpha', 'msg_1']))

    // When alpha returns with the question, detail and draft are still intact.
    projects = [makeProject('alpha', { questions: [q1] }), makeProject('beta', { questions: [q2] })]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos en alpha?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador en proyecto faltante')

    // Once alpha returns without q1, closed notice appears.
    projects = [makeProject('alpha', { questions: [] }), makeProject('beta', { questions: [q2] })]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /La pregunta de orq-alpha ya no está en la cola\. Tu borrador no se envió: «Borrador en proyecto faltante»/ }))
    assert.equal(closedNoticeCallout(ui)?.props.title, 'Se cerró en otro lado')
  } finally {
    ui.unmount()
  }
})

test('REQ-11: failed Ir a la pestaña does not suppress closed-elsewhere detection when the question disappears', async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-demo', question: '¿Seguimos?', terminal: 'term_1' })
  let live = [q1]

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: live })]),
        'ir-a-pestana': () => ({ focused: false })
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Mi borrador')
    await ui.press(tabSel)
    assert.ok(ui.find({ type: 'Callout', text: /No se pudo enfocar la pestaña\./ }))

    // Question is now answered elsewhere and disappears in a complete read.
    // There was NO own send attempt — only a failed tab focus.
    live = []
    await ui.post('pendientes.changed', { ok: true })

    assert.ok(
      ui.find({ type: 'Heading', text: 'Preguntas pendientes' }),
      'Should return to the list when the question closes elsewhere after a failed tab focus'
    )
    assert.ok(
      ui.find({ type: 'Callout', text: /La pregunta de orq-demo ya no está en la cola\. Tu borrador no se envió: «Mi borrador»/ }),
      'Should display the closed-elsewhere warning citing the draft'
    )
    assert.equal(closedNoticeCallout(ui)?.props.title, 'Se cerró en otro lado')
  } finally {
    ui.unmount()
  }
})

test('REQ-11: dismissing a stale closed-elsewhere warning after the question returns preserves the live question draft', async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-demo', question: '¿Seguimos?' })
  let project = makeProject('alpha', { questions: [q1] })

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([project])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Borrador inicial')

    // Question closes elsewhere in a complete read -> closedNotices is recorded.
    project = makeProject('alpha', { questions: [] })
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /Tu borrador no se envió: «Borrador inicial»/ }))

    // Question comes back (e.g. enters conflict after a second reply on another channel).
    const conflict: Conflict = {
      ...q1,
      answers: [
        { text: 'a) Sí', origin: 'supervisor', label: 'a' },
        { text: 'b) No', origin: 'tab', label: 'b' }
      ]
    }
    project = makeProject('alpha', { questions: [], conflicts: [conflict] })
    await ui.post('pendientes.changed', { ok: true })

    // User opens the live question, updates their draft, and returns to the list.
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Borrador nuevo para conflicto', { replace: true })
    await ui.press(backSel)

    // User dismisses the stale closed warning.
    const closeBtn = ui.find({ type: 'Button', text: 'Cerrar' })
    assert.ok(closeBtn)
    await ui.press(closeBtn)

    // Reopening the live conflict must still have the user's live draft!
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    assert.equal(
      ui.valueOf(inputSel),
      'Borrador nuevo para conflicto',
      'Dismissing an old closed notice must not delete the draft of a live returning question'
    )
  } finally {
    ui.unmount()
  }
})

test('REQ-11: closing the same question again without a draft removes its stale closedNotices warning and shows the common notice', async () => {
  const q1 = makeQuestion('msg_1', { orchestrator: 'orq-demo', question: '¿Seguimos?' })
  let project = makeProject('alpha', { questions: [q1] })

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([project])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, 'Borrador viejo')

    project = makeProject('alpha', { questions: [] })
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(closedNoticeCallout(ui)?.props.title, 'Se cerró en otro lado')

    project = makeProject('alpha', { questions: [q1] })
    await ui.post('pendientes.changed', { ok: true })
    await ui.press({ type: 'ListItem', text: /¿Seguimos\?/ })
    await ui.type(inputSel, '', { replace: true })

    project = makeProject('alpha', { questions: [] })
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(closedNoticeCallout(ui), null)
    assert.deepEqual(ui.persisted.plugin.closedNotices, [])
    assert.equal((ui.persisted.plugin.drafts as Record<string, string>)[JSON.stringify(['alpha', 'msg_1'])], undefined)
    const notice = ui.find({ type: 'Callout', text: 'Pregunta cerrada La pregunta de orq-demo se cerró en otro lado.' })
    assert.equal(notice?.props.tone, 'neutral')
    assert.equal(notice?.props.title, 'Pregunta cerrada')
  } finally {
    ui.unmount()
  }
})

// --- REQ-14 ---

function makeRng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function generateReq14Inputs(count: number, seed = 20261215): string[] {
  const rng = makeRng(seed)
  const controls = ['\x00', '\x07', '\t', '\n', '\x0b', '\x0c', '\r', '\x1f', '\x7f', '\x85', '\x9f', '\u2028', '\u2029']
  const tokens = ['a', 'b', 'hola', 'sí', ' ', '  ', '😀', '🚀', 'ñ', ...controls]
  const pick = <T,>(arr: T[]) => arr[Math.floor(rng() * arr.length)]
  const out: string[] = [
    'sí\npero primero X',
    'a  b',
    'a \n b',
    'a\n \nb',
    'a\t \rb',
    'x'.repeat(449),
    'x'.repeat(450),
    'x'.repeat(499) + '😀',
    'a'.repeat(498) + '😀😀',
    'x'.repeat(500) + '\ny',
    '  doble  espacio  '
  ]
  while (out.length < count) {
    const mode = rng()
    if (mode < 0.3) {
      // Near 450 or 500 boundary
      const targetLen = 445 + Math.floor(rng() * 70)
      let s = ''
      while (s.length < targetLen) s += pick(tokens)
      out.push(s)
    } else {
      const parts = 1 + Math.floor(rng() * 18)
      let s = ''
      for (let i = 0; i < parts; i++) s += pick(tokens)
      if (!s.trim()) s += 'ok'
      out.push(s)
    }
  }
  return out
}

function expectedCleaned(raw: string): string {
  // Replace any sequence of spaces and control chars containing at least one control char with a single space,
  // preserving deliberate multi-space runs not touching control chars, without splitting surrogate pairs at 500.
  const collapsed = raw.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029 ]+/g, match =>
    controlChars.test(match) ? ' ' : match
  )
  const sliced = collapsed.slice(0, 500)
  return /[\ud800-\udbff]$/.test(sliced) && /[\udc00-\udfff]/.test(collapsed.charAt(500))
    ? sliced.slice(0, -1)
    : sliced
}

test('REQ-14: property-based invariants over control chars, spaces, unicode, and 450-500 lengths', { timeout: 5000 }, async () => {
  const replies: ReplyInput[] = []
  const inputs = generateReq14Inputs(35)
  const failures: string[] = []
  const questions = inputs.map((_raw, idx) => makeQuestion(`msg_p_${idx}`, {
    question: `Pregunta ${idx}`,
    created_at: `2026-12-10T10:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`,
    options: [],
    options_text: ''
  }))
  const uiBatch = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions })]),
        responder: input => {
          replies.push(input)
          return { ok: true }
        }
      }
    })
  })
  try {
    const realNow = Date.now
    let now = 300_000
    Date.now = () => now
    try {
      await uiBatch.press({ type: 'ListItem', text: /^Pregunta 0/ })
      for (let i = 0; i < inputs.length; i++) {
        const raw = inputs[i]
        now += 2000
        await uiBatch.type(inputSel, raw, { replace: true })
        const shown = uiBatch.valueOf(inputSel) as string
        const counterVisible = uiBatch.find({ type: 'Text', text: /^\d+\/500$/ })
        if (shown.length >= 450 && counterVisible?.text !== `${shown.length}/500`) {
          failures.push(`case ${i}: counter mismatch len=${shown.length}`)
        }
        if (shown.length < 450 && counterVisible !== null) {
          failures.push(`case ${i}: unexpected counter below 450 len=${shown.length}`)
        }
        if (!shown.trim()) {
          await uiBatch.press(nextSel)
          continue
        }
        const before = replies.length
        await uiBatch.press(sendSel)
        assert.equal(replies.length, before + 1)
        const sentBody = replies.at(-1)!.body!
        if (controlChars.test(sentBody)) {
          failures.push(`case ${i}: control char leaked`)
        }
        if (hasLoneSurrogate(sentBody)) {
          failures.push(`case ${i}: lone UTF-16 surrogate at 500 boundary (input ${JSON.stringify(raw.slice(-12))})`)
        }
        const want = expectedCleaned(raw)
        if (sentBody !== want) {
          failures.push(`case ${i}: got ${JSON.stringify(sentBody)} !== want ${JSON.stringify(want)} for input ${JSON.stringify(raw)}`)
        }
      }
    } finally {
      Date.now = realNow
    }
    assert.deepEqual(failures, [])
  } finally {
    uiBatch.unmount()
  }
})

// --- REQ-5 ---

test('REQ-5: handles 200/201 char questions with and without periods, newlines, and no spaces without losing or duplicating text', async () => {
  const exact200NoDot = 'x'.repeat(200)
  const exact200WithDot = 'Primera parte larga. ' + 'x'.repeat(179)
  assert.equal(exact200WithDot.length, 200)
  const q201NoSpace = 'y'.repeat(201)
  const q201WithSpace = 'a'.repeat(180) + ' ' + 'b'.repeat(20)
  assert.equal(q201WithSpace.length, 201)
  const q201WithDotUpper = 'Primera oración larga. ' + 'Segunda ' + 'z'.repeat(170)
  const qMultiline = '¿Aplicamos?\n\n- Uno\n- Dos'

  const items = [exact200NoDot, exact200WithDot, q201NoSpace, q201WithSpace, q201WithDotUpper, qMultiline].map((q, idx) =>
    makeQuestion(`msg_r5_${idx}`, {
      question: q,
      created_at: `2026-12-10T11:0${idx}:00Z`,
      options: [],
      options_text: '',
      context: ''
    })
  )

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: items })])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /^xxxx/ })
    assert.equal(ui.find({ type: 'Heading' })?.text, exact200NoDot)
    assert.equal(ui.find({ type: 'Card' }), null)

    await ui.press(nextSel)
    assert.equal(ui.find({ type: 'Heading' })?.text, exact200WithDot)
    assert.equal(ui.find({ type: 'Card' }), null)

    await ui.press(nextSel)
    const h201Ns = ui.find({ type: 'Heading' })?.text ?? ''
    const md201Ns = ui.find({ type: 'Markdown' })?.props.content as string
    assert.equal(h201Ns, 'y'.repeat(199) + '…')
    assert.equal(md201Ns, 'yy')

    await ui.press(nextSel)
    const h201Ws = ui.find({ type: 'Heading' })?.text ?? ''
    const md201Ws = ui.find({ type: 'Markdown' })?.props.content as string
    assert.equal(h201Ws, 'a'.repeat(180) + '…')
    assert.equal(md201Ws, 'b'.repeat(20))

    await ui.press(nextSel)
    assert.equal(ui.find({ type: 'Heading' })?.text, 'Primera oración larga.')
    assert.equal(ui.find({ type: 'Markdown' })?.props.content, 'Segunda ' + 'z'.repeat(170))

    await ui.press(nextSel)
    assert.equal(ui.find({ type: 'Heading' })?.text, '¿Aplicamos?')
    assert.equal(ui.find({ type: 'Markdown' })?.props.content, '- Uno\n- Dos')
  } finally {
    ui.unmount()
  }
})

test('REQ-5: splitQuestion does not split a UTF-16 surrogate pair across Heading and Card', async () => {
  const withEmojiAtSplit = 'a'.repeat(198) + '😀' + 'b'.repeat(5)
  const q = makeQuestion('msg_surr', { question: withEmojiAtSplit, options: [], options_text: '', context: '' })
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [q] })])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /^aaaa/ })
    const heading = ui.find({ type: 'Heading' })?.text ?? ''
    const md = (ui.find({ type: 'Markdown' })?.props.content as string | undefined) ?? ''
    assert.equal(hasLoneSurrogate(heading), false, 'Heading must not end with an unpaired surrogate')
    assert.equal(hasLoneSurrogate(md), false, 'Card Markdown must not start with an unpaired surrogate')
    assert.equal(heading.replace(/…$/, '') + md, withEmojiAtSplit)
  } finally {
    ui.unmount()
  }
})

// --- REQ-12 & REQ-13 ---

test('REQ-12: preserves project order on equal timestamps and reorders cleanly when oldest moves', async () => {
  const p1q1 = makeQuestion('msg_p1_1', { question: 'Primero P1', created_at: '2026-12-10T10:00:00Z' })
  const p1q2 = makeQuestion('msg_p1_2', { question: 'Segundo P1', created_at: '2026-12-10T12:00:00Z' })
  const p2q1 = makeQuestion('msg_p2_1', { question: 'Primero P2', created_at: '2026-12-10T10:00:00Z' })

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([
          makeProject('alpha', { questions: [p1q1, p1q2] }),
          makeProject('beta', { questions: [p2q1] })
        ]),
        responder: () => ({ ok: true })
      }
    })
  })
  try {
    assert.deepEqual(ui.findAll({ type: 'List' }).map(node => node.label), ['alpha', 'beta'])
    await ui.press({ type: 'ListItem', text: /Primero P1/ })
    assert.ok(ui.find({ text: '1 / 3' }))
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    // After p1q1 is answered, alpha's oldest is 12:00 while beta's is 10:00 -> beta moves first.
    assert.ok(ui.find({ type: 'Heading', text: 'Primero P2' }))
    assert.ok(ui.find({ text: '1 / 2' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-13: matches uppercase labels case-insensitively and moves ambiguous/unmatched answers to KeyValue', async () => {
  const conflict: Conflict = {
    ...baseQuestion,
    msg_id: 'msg_c_upper',
    options: ['A) CSV', 'B) JSON'],
    answers: [
      { text: 'a) CSV', origin: 'supervisor', label: 'A' },
      { text: 'B', origin: 'tab', label: 'b' },
      { text: 'depende', origin: 'other', label: null }
    ]
  }
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [], conflicts: [conflict] })])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Aprobamos/ })
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor' }))
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
    const kv = ui.find({ type: 'KeyValue' })
    assert.deepEqual(kv?.props.items, [{ label: 'Otro canal', value: 'depende' }])
  } finally {
    ui.unmount()
  }
})

test('REQ-13: shows full conflict answer text with origin below option when answer adds text beyond label or option text', async () => {
  const conflict: Conflict = {
    ...baseQuestion,
    msg_id: 'msg_c_extra',
    options: ['a) CSV', 'b) JSON', 'c) TSV'],
    answers: [
      { text: 'a) CSV', origin: 'supervisor', label: 'a' },
      { text: 'b, pero solo si el build pasa', origin: 'other', label: 'b' },
      { text: 'b) JSON', origin: 'tab', label: 'b' },
      { text: 'TSV', origin: 'supervisor', label: 'c' }
    ]
  }
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [], conflicts: [conflict] })])
      }
    })
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Aprobamos/ })
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Supervisor' }))
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Pestaña' }))
    assert.ok(ui.find({ type: 'Text', text: 'Elegida por Otro canal: «b, pero solo si el build pasa»' }))
    assert.equal(ui.find({ type: 'Text', text: 'Elegida por Pestaña y Otro canal' }), null)
    assert.equal(ui.findAll({ type: 'Text', text: /^Elegida por / }).length, 4)
  } finally {
    ui.unmount()
  }
})

// --- REQ-6 to REQ-8 ---

test('REQ-6 to REQ-8: Switch and restart errors stay inside collapsible while Volví errors stay at top, and Switch stays unchecked on failure', async () => {
  let botState: BotStatus = { away: false, thresholdMinutes: 10, pending: [] }
  let failBot = true

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [baseQuestion] })], { bot: botState }),
        bot: input => {
          if (failBot) throw new Error('Error del bot.')
          if (input.away !== undefined) botState = { ...botState, away: input.away }
          return { ...botState }
        }
      }
    })
  })
  try {
    await ui.toggle(botCollapsible)
    await ui.toggle(awaySwitch)
    assert.equal(ui.valueOf(awaySwitch), false)
    assert.ok(ui.find({ type: 'Callout', text: /Error del bot\./ }))
    await ui.toggle(botCollapsible)
    assert.equal(ui.find({ type: 'Callout', text: /Error del bot\./ }), null)
    await ui.toggle(botCollapsible)

    failBot = false
    await ui.toggle(awaySwitch)
    assert.equal(ui.valueOf(awaySwitch), true)
    assert.ok(ui.find(backOnlineBtn))

    failBot = true
    await ui.press(restartBotBtn)
    assert.ok(ui.find({ type: 'Callout', text: /Error del bot\./ }))
    await ui.toggle(botCollapsible)
    assert.equal(ui.find({ type: 'Callout', text: /Error del bot\./ }), null)

    await ui.press(backOnlineBtn)
    assert.ok(ui.find({ type: 'Callout', text: /Error del bot\./ }))
  } finally {
    ui.unmount()
  }
})

test('REQ-6: failing Switch or restart reopens Bot del celular when collapsed while request was in flight', { timeout: 3000 }, async () => {
  let rejectBot!: (err: Error) => void
  const botGate = () => new Promise<never>((_resolve, reject) => { rejectBot = reject })
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [baseQuestion] })], {
          bot: { away: false, thresholdMinutes: 10, pending: [] }
        }),
        bot: botGate
      }
    })
  })
  let pending: Promise<void> | undefined
  let collapse: Promise<void> | undefined
  try {
    await ui.toggle(botCollapsible)
    pending = ui.toggle(awaySwitch)
    await new Promise<void>(resolve => setImmediate(resolve))
    collapse = ui.toggle(botCollapsible)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(botCollapsible)?.props.open, false)

    rejectBot(hostError('conflict', 'El plugin está leyendo; probá de nuevo en unos segundos.'))
    await Promise.all([pending, collapse])
    assert.equal(ui.find(botCollapsible)?.props.open, true)
    assert.ok(ui.find({ type: 'Callout', text: /El plugin está leyendo/ }))

    await ui.toggle(botCollapsible)
    assert.equal(ui.find(botCollapsible)?.props.open, false)
    await ui.toggle(botCollapsible)
    pending = ui.press(restartBotBtn)
    await new Promise<void>(resolve => setImmediate(resolve))
    collapse = ui.toggle(botCollapsible)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(ui.find(botCollapsible)?.props.open, false)

    rejectBot(hostError('action_failed', 'No se pudo reiniciar.'))
    await Promise.all([pending, collapse])
    assert.equal(ui.find(botCollapsible)?.props.open, true)
    assert.ok(ui.find({ type: 'Callout', text: /No se pudo reiniciar\./ }))
  } finally {
    rejectBot?.(new Error('cleanup'))
    await Promise.allSettled([pending, collapse])
    ui.unmount()
  }
})
