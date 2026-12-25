import { channelFixture } from './channel-fixture'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { Conflict, ProjectView, Question, ReplyInput, Snapshot } from '../src/protocol'

const baseQuestion: Question = {
  msg_id: 'msg_q1',
  orchestrator: 'orq-demo',
  created_at: '2026-12-10T10:00:00Z',
  question: '¿Aprobamos el cambio?',
  summary: '',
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
  caidos: [], suspendidos: [],
  ...overrides
})

const makeSnapshot = (projects: ProjectView[], overrides: Partial<Snapshot> = {}): Snapshot => ({
  projects,
  incomplete: false,
  complete: true,
  bot: { stale: [], pending: [] },
  ...overrides
})

const inputSel = { type: 'Input', label: 'Respuesta' }
const prevSel = { type: 'IconButton', label: 'Anterior' }
const nextSel = { type: 'IconButton', label: 'Siguiente' }
const backSel = { type: 'Button', text: '← Pendientes' }
const resolvedSel = { type: 'Button', text: 'Ya resuelta' }
const confirmResolvedSel = { type: 'Button', text: 'Sacar sin avisar' }

// --- Falla encontrada ---

test('REQ-7: answering a folded-group question opened from BotPending advances to an open expanded question even when the folded project is newer', async () => {
  const betaQ = makeQuestion('msg_beta', {
    orchestrator: 'orq-beta',
    question: '¿Seguimos en beta?',
    created_at: '2026-12-10T10:00:00Z'
  })
  const alphaQ = makeQuestion('msg_alpha', {
    orchestrator: 'orq-alpha',
    question: '¿Seguimos en alpha?',
    created_at: '2026-12-10T11:00:00Z'
  })
  const replies: ReplyInput[] = []
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([
        makeProject('beta', { questions: [betaQ] }),
        makeProject('alpha', { questions: [alphaQ] })
      ], {
        channels: channelFixture({ kind: 'bot' }),
        bot: { stale: [], pending: [{ msgId: alphaQ.msg_id, state: 'sin_chat' }] }
      }),
      responder: input => {
        replies.push(input)
        return { ok: true }
      }
    }
  })

  const ui = await mount(panel, {
    host,
    persisted: { plugin: { foldedProjects: ['alpha'] } }
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Seguimos en alpha\?/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Seguimos en alpha?' }))
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })

    assert.equal(replies.length, 1)
    assert.ok(
      ui.find({ type: 'Heading', text: '¿Seguimos en beta?' }),
      'Should advance to the open expanded question in beta instead of returning to the list'
    )
    assert.equal(ui.find({ type: 'Callout', text: /Ahora: orq-beta · 1 de 1$/ }), null)
    assert.ok(ui.find({ type: 'Text', text: '1 / 1' }))
  } finally {
    ui.unmount()
  }
})

// --- Ataques adicionales (pasan) ---

test('REQ-1 REQ-3 REQ-4: handles corrupt, non-array, non-string, duplicate, and unknown persisted foldedProjects cleanly', async () => {
  const alphaQ = makeQuestion('msg_a', { question: '¿Pregunta alpha?' })
  const betaQ = makeQuestion('msg_b', { question: '¿Pregunta beta?', created_at: '2026-12-10T11:00:00Z' })
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([
        makeProject('alpha', { questions: [alphaQ] }),
        makeProject('beta', { questions: [betaQ] })
      ])
    }
  })

  for (const corrupt of ['alpha', 123, null, { alpha: true }]) {
    const ui = await mount(panel, { host, persisted: { plugin: { foldedProjects: corrupt } } })
    try {
      assert.equal(ui.find({ type: 'Collapsible', label: 'alpha · 1' })?.props.open, true)
      assert.equal(ui.find({ type: 'Collapsible', label: 'beta · 1' })?.props.open, true)
      assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 2' }))
      await ui.toggle({ type: 'Collapsible', label: 'alpha · 1' })
      assert.deepEqual(ui.persisted.plugin.foldedProjects, ['alpha'])
    } finally {
      ui.unmount()
    }
  }

  const uiMixed = await mount(panel, {
    host,
    persisted: { plugin: { foldedProjects: ['alpha', 42, null, { id: 'beta' }, 'fantasma', 'alpha'] } }
  })
  try {
    assert.equal(uiMixed.find({ type: 'Collapsible', label: 'alpha · 1' })?.props.open, false)
    assert.equal(uiMixed.find({ type: 'Collapsible', label: 'beta · 1' })?.props.open, true)
    assert.ok(uiMixed.find({ type: 'Heading', text: 'Te necesita 1' }))

    // Unfolding alpha removes all duplicate entries of 'alpha'.
    await uiMixed.toggle({ type: 'Collapsible', label: 'alpha · 1' })
    assert.equal(uiMixed.find({ type: 'Collapsible', label: 'alpha · 1' })?.props.open, true)
    assert.ok(uiMixed.find({ type: 'Heading', text: 'Te necesitan 2' }))
    assert.equal((uiMixed.persisted.plugin.foldedProjects as string[]).includes('alpha'), false)
  } finally {
    uiMixed.unmount()
  }
})

test('REQ-3 REQ-4 REQ-5: folded project keeps its fold state across disappear, rename with same id, and resets with a new id', async () => {
  const alphaQ1 = makeQuestion('msg_a1', { question: '¿Alpha inicial?' })
  const alphaQ2 = makeQuestion('msg_a2', { question: '¿Alpha nueva?', created_at: '2026-12-10T12:00:00Z' })
  const betaQ = makeQuestion('msg_b1', { question: '¿Beta?', created_at: '2026-12-10T11:00:00Z' })
  let projects: ProjectView[] = [
    makeProject('alpha', { name: 'alfa', questions: [alphaQ1] }),
    makeProject('beta', { name: 'beta', questions: [betaQ] })
  ]

  const ui = await mount(panel, {
    host: mockHost({ requests: { pendientes: () => makeSnapshot(projects) } }),
    persisted: { plugin: { foldedProjects: ['alpha'] } }
  })
  try {
    assert.equal(ui.find({ type: 'Collapsible', label: 'alfa · 1' })?.props.open, false)

    // Alpha disappears completely; beta is folded while alpha is gone.
    projects = [makeProject('beta', { name: 'beta', questions: [betaQ] })]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'Collapsible', label: /^alfa/ }), null)
    await ui.toggle({ type: 'Collapsible', label: 'beta · 1' })
    assert.equal(ui.find({ type: 'Collapsible', label: 'beta · 1' })?.props.open, false)

    // Alpha returns with the same id, a new name, and a new question: stays folded.
    projects = [
      makeProject('alpha', { name: 'alfa-renombrado', questions: [alphaQ2] }),
      makeProject('beta', { name: 'beta', questions: [betaQ] })
    ]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'Collapsible', label: 'alfa-renombrado · 1' })?.props.open, false)
    assert.equal(ui.find({ type: 'ListItem', text: /¿Alpha nueva\?/ }), null)
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))

    // Returning with a new id starts expanded (Concerns REQ-4).
    projects = [
      makeProject('alpha-nuevo-id', { name: 'alfa-renombrado', questions: [alphaQ2] }),
      makeProject('beta', { name: 'beta', questions: [betaQ] })
    ]
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'Collapsible', label: 'alfa-renombrado · 1' })?.props.open, true)
    assert.ok(ui.find({ type: 'ListItem', text: /¿Alpha nueva\?/ }))
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesita 1' }))
  } finally {
    ui.unmount()
  }
})

test('REQ-1 REQ-2 REQ-6 REQ-7: conflicts in folded groups count in group header, stay excluded from title, and resolving last expanded conflict returns to list', async () => {
  const alphaQ = makeQuestion('msg_aq', { orchestrator: 'orq-a', question: '¿Alpha pregunta?' })
  const alphaConflict: Conflict = {
    ...makeQuestion('msg_ac', { orchestrator: 'orq-ac', question: '¿Alpha conflicto?', created_at: '2026-12-10T10:30:00Z' }),
    answers: [
      { text: 'a) Sí', origin: 'supervisor', label: 'a' },
      { text: 'b) No', origin: 'tab', label: 'b' }
    ]
  }
  const betaQ = makeQuestion('msg_bq', { orchestrator: 'orq-b', question: '¿Beta pregunta?', created_at: '2026-12-10T10:15:00Z' })
  const betaConflict: Conflict = {
    ...makeQuestion('msg_bc', { orchestrator: 'orq-bc', question: '¿Beta conflicto?', created_at: '2026-12-10T10:45:00Z' }),
    answers: [
      { text: 'a) Sí', origin: 'supervisor', label: 'a' },
      { text: 'b) No', origin: 'tab', label: 'b' }
    ]
  }
  const alpha = makeProject('alpha', {
    questions: [alphaQ],
    conflicts: [alphaConflict],
    caidos: [{
      run: 'run_1', msg_id: 'msg_caido', created_at: '2026-12-10T09:00:00Z',
      session: 's1', profile: 'claude', worktree: '/a', status: 'inactive', intent: 'i',
      questions: [makeQuestion('msg_caido_q', { question: '¿Caída?' })]
    }]
  })
  const beta = makeProject('beta', { questions: [betaQ], conflicts: [betaConflict] })

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([alpha, beta]),
        responder: () => ({ ok: true })
      }
    }),
    persisted: { plugin: { foldedProjects: ['alpha'] } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 2' }))
    assert.equal(ui.find({ type: 'Collapsible', label: 'alpha · 2' })?.props.open, false)
    assert.equal(ui.find({ type: 'Collapsible', label: 'Cerrada, no sigue sola · 1' })?.props.open, false)
    assert.equal(ui.find({ type: 'ListItem', text: /¿Alpha conflicto\?/ }), null)

    await ui.press({ type: 'ListItem', text: /¿Beta pregunta\?/ })
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Beta conflicto?' }))
    assert.equal(ui.find({ type: 'Callout', text: /Ahora: orq-bc · 1 de 1$/ }), null)

    await ui.press(resolvedSel)
    await ui.press(confirmResolvedSel)
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.equal(ui.find({ type: 'Collapsible', label: 'alpha · 2' })?.props.open, false)
    assert.equal(ui.find({ type: 'Callout', text: /Ahora:/ }), null)

    await ui.toggle({ type: 'Collapsible', label: 'alpha · 2' })
    assert.ok(ui.find({ type: 'Heading', text: 'Te necesitan 2' }))
    assert.ok(ui.find({ type: 'ListItem', text: /¿Alpha pregunta\?/ }))
    assert.ok(ui.find({ type: 'ListItem', text: /¿Alpha conflicto\?/ }))
  } finally {
    ui.unmount()
  }
})

test('REQ-7: Anterior and Siguiente skip folded groups, and opening a folded question via BotPending omits queue navigation and retains uncertain draft', async () => {
  const alphaQ = makeQuestion('msg_a', { orchestrator: 'orq-a', question: '¿Alpha?', created_at: '2026-12-10T10:00:00Z' })
  const betaQ = makeQuestion('msg_b', { orchestrator: 'orq-b', question: '¿Beta?', created_at: '2026-12-10T10:30:00Z' })
  const gammaQ = makeQuestion('msg_g', { orchestrator: 'orq-g', question: '¿Gamma?', created_at: '2026-12-10T11:00:00Z' })
  let projects: ProjectView[] = [
    makeProject('alpha', { questions: [alphaQ] }),
    makeProject('beta', { questions: [betaQ] }),
    makeProject('gamma', { questions: [gammaQ] })
  ]

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot(projects, {
          channels: channelFixture({ kind: 'bot' }),
          bot: { stale: [], pending: [{ msgId: betaQ.msg_id, state: 'sin_chat' }] }
        }),
        responder: () => ({ ok: false, uncertain: true, message: 'Sin confirmar.' })
      }
    }),
    persisted: { plugin: { foldedProjects: ['beta'] } }
  })
  try {
    await ui.press({ type: 'ListItem', text: /¿Alpha\?/ })
    assert.ok(ui.find({ type: 'Text', text: '1 / 2' }))
    assert.equal(ui.find(prevSel)?.disabled, true)
    assert.equal(ui.find(nextSel)?.disabled, false)

    await ui.press(nextSel)
    assert.ok(ui.find({ type: 'Heading', text: '¿Gamma?' }))
    assert.ok(ui.find({ type: 'Text', text: '2 / 2' }))
    assert.equal(ui.find(nextSel)?.disabled, true)

    await ui.press(prevSel)
    assert.ok(ui.find({ type: 'Heading', text: '¿Alpha?' }))
    await ui.press(backSel)

    // Open folded betaQ from BotPending.
    await ui.press({ type: 'ListItem', text: /¿Beta\?/ })
    assert.ok(ui.find({ type: 'Heading', text: '¿Beta?' }))
    assert.equal(ui.find(prevSel), null)
    assert.equal(ui.find(nextSel), null)
    assert.equal(ui.find({ type: 'Text', text: /^\d+ \/ \d+$/ }), null)

    await ui.type(inputSel, 'Borrador beta')
    await ui.press({ type: 'ListItem', text: /^a\) Sí/ })
    // REQ-13: the option moved the panel on; the folded question keeps its warning and opens from the list.
    assert.ok(ui.find({ type: 'Heading', text: '¿Alpha?' }))
    await ui.press(backSel)
    await ui.press({ type: 'ListItem', text: /¿Beta\?/ })
    assert.ok(ui.find({ type: 'Callout', text: /Sin confirmar\./ }))

    // Beta question disappears in background read while uncertain: detail stays open without queue nav.
    projects = [
      makeProject('alpha', { questions: [alphaQ] }),
      makeProject('beta', { questions: [] }),
      makeProject('gamma', { questions: [gammaQ] })
    ]
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Heading', text: '¿Beta?' }))
    assert.equal(ui.valueOf(inputSel), 'Borrador beta')
    assert.equal(ui.find(prevSel), null)
    assert.equal(ui.find(nextSel), null)
  } finally {
    ui.unmount()
  }
})

test('REQ-6 REQ-8: with all projects folded, BotPending retries and opens questions without unfolding or calling worker on fold toggles', async () => {
  const alphaQ = makeQuestion('msg_a', { question: '¿Retomamos el deploy?' })
  const retryCalls: unknown[] = []
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([makeProject('alpha', { questions: [alphaQ] })], {
        channels: channelFixture({ kind: 'bot' }),
        bot: { stale: [], pending: [{ msgId: alphaQ.msg_id, state: 'envio_sin_confirmar' }] }
      }),
      bot: input => {
        retryCalls.push(input)
        return { stale: [], pending: [] }
      }
    }
  })

  const ui = await mount(panel, {
    host,
    persisted: { plugin: { foldedProjects: ['alpha'] } }
  })
  try {
    assert.ok(ui.find({ type: 'Heading', text: 'Preguntas pendientes' }))
    assert.equal(ui.find({ type: 'EmptyState' }), null)
    assert.equal(ui.find({ type: 'Collapsible', label: 'alpha · 1' })?.props.open, false)
    assert.equal(ui.findAll({ type: 'ListItem', text: /¿Retomamos el deploy\?/ }).length, 1)

    await ui.press({ type: 'Button', text: 'Reintentar' })
    assert.deepEqual(retryCalls, [{ retry: alphaQ.msg_id }])
    assert.equal(ui.find({ type: 'Collapsible', label: 'alpha · 1' })?.props.open, false)

    const callsBeforeToggle = [...host.calls]
    await ui.toggle({ type: 'Collapsible', label: 'alpha · 1' })
    await ui.toggle({ type: 'Collapsible', label: 'alpha · 1' })
    assert.deepEqual(host.calls, callsBeforeToggle)
  } finally {
    ui.unmount()
  }
})
