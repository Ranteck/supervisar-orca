import { assert, test } from 'orca/testing'
import { evaluar, hasQuietOrchestrator, type Mail } from '../src/vigia'

const now = 3_000_000
const past = now - 17 * 60_000
const sup = { terminalId: 'term_sup', title: 'sup-alpha', state: 'waiting' as const, stateStartedAt: now }
const orq = { terminalId: 'term_orq', title: 'orq-feature', state: 'waiting' as const, stateStartedAt: past }
const project = { id: 'alpha', name: 'alpha', run: 'run_alpha', supervisor: 'term_sup',
  questions: [], caidos: [], agents: [sup, orq] }
const message = { id: 'msg_one', from: 'term_orq', to: 'run:run_alpha', at: past, read: true }
const caido = { run: 'run_lost', msg_id: 'msg_alta', created_at: new Date(past).toISOString(),
  session: 'session-1', profile: 'claude' as const, worktree: '/alpha/lost', status: 'inactive', intent: 'intent/lost/intent.md', questions: [] }
const cases = [
  { condition: 'a', project: { ...project, questions: [{ id: 'msg_one', run: 'run_orq' }] },
    mail: [{ ...message, kind: 'alta', run: 'run_orq', intent: 'intent/feature/intent.md' }],
    negative: { ...project, agents: [sup, { ...orq, state: 'working' as const }] } },
  { condition: 'b', project: { ...project, agents: [sup, { ...orq, title: 'sup-alpha' }] },
    mail: [], negative: project },
  { condition: 'c', project, mail: [{ ...message, kind: 'alta', to: 'run:run_old',
    run: 'run_orq', intent: 'intent/feature/intent.md' }], negative: { ...project, agents: [sup] } },
  { condition: 'e', project, mail: [{ ...message, from: 'term_sup', to: 'run:run_beta' }],
    negative: { ...project, supervisor: 'term_other', agents: [orq] } },
  { condition: 'f', project: { ...project, caidos: [caido] }, mail: [],
    negative: { ...project, agents: [], caidos: [caido] } }
] as const

for (const fixture of cases) {
  test('detects and deduplicates condition ' + fixture.condition, () => {
    const beta = { ...project, id: 'beta', name: 'beta', run: 'run_beta', supervisor: 'term_beta', agents: [] }
    const snapshot = { projects: [fixture.project, beta], mail: fixture.mail, thresholdMs: 900_000 }
    const output = evaluar(snapshot, now, new Set())
    assert.deepEqual(output.map(finding => finding.condition), [fixture.condition])
    if (fixture.condition === 'f') {
      assert.equal(output[0].key, JSON.stringify(['f', 'run_lost', 'msg_alta']))
      assert.equal(output[0].target, 'term_sup')
      assert.deepEqual(output[0].evidence, ['run: run_lost', 'sesión: session-1', 'perfil: claude'])
    }
    assert.deepEqual(evaluar(snapshot, now, new Set(output.map(finding => finding.key))), [])
    assert.deepEqual(evaluar({ ...snapshot, projects: [fixture.negative, beta] }, now, new Set()), [])
  })
}

test('a suspended job is not reported as fallen', () => {
  const paused = { ...project, suspendidos: [caido] }
  assert.deepEqual(evaluar({ projects: [paused], mail: [], thresholdMs: 900_000 }, now, new Set()), [])
})

test('uses the latest registration when a live tab changes supervisor', () => {
  const alta = { ...message, kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const mail = [{ ...alta, to: 'run:run_old' }, { ...alta, id: 'msg_latest', at: past + 1 }]
  assert.deepEqual(evaluar({ projects: [project], mail, thresholdMs: 900_000 }, now, new Set()), [])
})

test('reports replies to the same thread from distinct handles once', () => {
  const alta = { ...message, kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const reply = { ...message, kind: 'reply' as const, to: 'run:run_orq', thread: 'msg_question' }
  const mail = [alta, { ...reply, id: 'msg_old', from: 'term_old' }, { ...reply, id: 'msg_new', from: 'term_sup' }]
  const snapshot = { projects: [project], mail, thresholdMs: 900_000 }
  assert.deepEqual(evaluar(snapshot, now, new Set()).map(finding => finding.evidence), [['msg_question']])
})

test('an overdue unread question to the current supervisor only triggers condition a', () => {
  const alta = { ...message, id: 'msg_alta', kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const snapshot = { projects: [{ ...project, questions: [{ id: message.id, run: 'run_orq' }] }],
    mail: [alta, { ...message, read: false }], thresholdMs: 900_000 }
  assert.deepEqual(evaluar(snapshot, now, new Set()).map(finding => finding.condition), ['a'])
})

test('unread mail in the previous supervisor run triggers condition d after a handoff', () => {
  const old = { ...message, kind: 'alta' as const, id: 'msg_old', from: 'term_historical',
    to: 'run:run_old', at: past - 1, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const current = { ...old, id: 'msg_current', from: orq.terminalId, to: message.to, at: past + 1 }
  const unread = { ...message, from: old.from, to: old.to, read: false }
  const unrelated = { ...unread, id: 'msg_unrelated', from: 'term_unknown' }
  const snapshot = { projects: [project], mail: [old, current, unread, unrelated], thresholdMs: 900_000 }
  assert.deepEqual(evaluar(snapshot, now, new Set()).map(finding => [finding.condition, finding.evidence, finding.target]),
    [['d', [unread.id], project.supervisor]])
  assert.deepEqual(evaluar(snapshot, now, new Set([JSON.stringify(['d', unread.id])])), [])
  const working = { ...project, agents: [{ ...sup, state: 'working' as const }, orq] }
  assert.deepEqual(evaluar({ ...snapshot, projects: [working] }, now, new Set()), [])
})

test('a question without a registered terminal cannot use an unbound agent', () => {
  const unrelated = { ...orq, terminalId: null }
  const snapshot = { projects: [{ ...project, questions: [{ id: 'msg_one', run: 'run_missing' }],
    agents: [sup, unrelated] }], mail: [], thresholdMs: 900_000 }
  assert.deepEqual(evaluar(snapshot, now, new Set()), [])
})

test('detects a quiet orchestrator in done or waiting using max(message, stateStartedAt) + threshold', () => {
  const alta = { ...message, id: 'msg_alta', kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const handoff = { id: 'msg_hand', from: 'term_sup', to: 'run:run_orq', at: past, createdAt: past,
    read: false, type: 'handoff', subject: 'seguí con paso 2' }
  for (const state of ['done', 'waiting'] as const) {
    const quietOrq = { ...orq, state, stateStartedAt: past }
    const snapshot = { projects: [{ ...project, agents: [sup, quietOrq] }], mail: [alta, handoff], thresholdMs: 900_000 }
    const findings = evaluar(snapshot, now, new Set())
    assert.deepEqual(findings.map(f => [f.condition, f.target, f.targetRun, f.evidence]),
      [['g', 'term_orq', 'run_orq', ['msg_hand']]])
    assert.deepEqual(evaluar(snapshot, now, new Set(findings.map(f => f.key))), [])
  }
  const recentMsg = { ...handoff, at: now - 5 * 60_000, createdAt: now - 5 * 60_000 }
  const doneLong = { ...orq, state: 'done' as const, stateStartedAt: past }
  assert.deepEqual(evaluar({ projects: [{ ...project, agents: [sup, doneLong] }],
    mail: [alta, recentMsg], thresholdMs: 900_000 }, now, new Set()), [])
  assert.equal(evaluar({ projects: [{ ...project, agents: [sup, doneLong] }],
    mail: [alta, recentMsg], thresholdMs: 900_000 }, now + 10 * 60_000, new Set()).length, 1)

  const recentState = { ...orq, state: 'done' as const, stateStartedAt: now - 5 * 60_000 }
  assert.deepEqual(evaluar({ projects: [{ ...project, agents: [sup, recentState] }],
    mail: [alta, handoff], thresholdMs: 900_000 }, now, new Set()), [])
  assert.equal(evaluar({ projects: [{ ...project, agents: [sup, recentState] }],
    mail: [alta, handoff], thresholdMs: 900_000 }, now + 10 * 60_000, new Set()).length, 1)
})

test('ignores vigía notices, own worker status, and working or blocked orchestrators for quiet detection', () => {
  const alta = { ...message, id: 'msg_alta', kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
  const doneOrq = { ...orq, state: 'done' as const, stateStartedAt: past }
  const vigiaMsg = { id: 'msg_vig', from: 'term_tmp', to: 'run:run_orq', at: past, read: false,
    type: 'handoff', subject: 'vigía: orquestador quieto' }
  const workerStatus = { id: 'msg_st', from: 'term_w1', to: 'run:run_orq', at: past, read: false,
    type: 'status', subject: 'progreso', fromWorker: true }
  const workerDone = { id: 'msg_wd', from: 'term_w1', to: 'run:run_orq', at: past, read: false,
    type: 'worker_done', subject: 'listo', fromWorker: true }
  assert.deepEqual(evaluar({ projects: [{ ...project, agents: [sup, doneOrq] }],
    mail: [alta, vigiaMsg, workerStatus], thresholdMs: 900_000 }, now, new Set()), [])
  assert.deepEqual(evaluar({ projects: [{ ...project, agents: [sup, doneOrq] }],
    mail: [alta, vigiaMsg, workerStatus, workerDone], thresholdMs: 900_000 }, now, new Set()).map(f => f.evidence), [['msg_wd']])
  for (const state of ['working', 'blocked'] as const) {
    assert.deepEqual(evaluar({ projects: [{ ...project, agents: [sup, { ...orq, state }] }],
      mail: [alta, workerDone], thresholdMs: 900_000 }, now, new Set()), [])
    assert.equal(hasQuietOrchestrator({ projects: [{ ...project, agents: [sup, { ...orq, state }] }], mail: [alta] }), false)
  }
  assert.equal(hasQuietOrchestrator({ projects: [{ ...project, agents: [sup, doneOrq] }], mail: [alta] }), true)
})

// --- REQ-20: free text read and left unattended ---

const freeAlta = { ...message, id: 'msg_alta', kind: 'alta' as const, run: 'run_orq', intent: 'intent/feature/intent.md' }
const freeReply = { id: 'msg_r1', kind: 'reply' as const, from: 'term_sup', to: 'run:run_orq', thread: 'msg_q',
  at: past, createdAt: past, read: true }
const free = { ...project, libres: [{ id: 'msg_q', run: 'run_orq' }] }
const freeSnapshot = (over: object = {}, mail: Mail[] = [freeAlta, freeReply]) =>
  ({ projects: [{ ...free, ...over }], mail, thresholdMs: 900_000 })
const onlyH = (snapshot: ReturnType<typeof freeSnapshot>, at = now) =>
  evaluar(snapshot, at, new Set()).filter(finding => finding.condition === 'h')

test('condition h names the question, its newest answer and the orchestrator tab', () => {
  const later = { ...freeReply, id: 'msg_r2', at: past + 1, createdAt: past + 1 }
  const [finding] = onlyH(freeSnapshot({}, [freeAlta, later, freeReply]))
  assert.deepEqual([finding.key, finding.evidence, finding.target, finding.targetRun],
    [JSON.stringify(['h', 'msg_q', 'msg_r2']), ['msg_q', 'msg_r2'], 'term_orq', 'run_orq'])
})

test('condition h counts from the later of the answer and the start of the quiet', () => {
  const agents = [sup, { ...orq, state: 'done' as const, stateStartedAt: now - 5 * 60_000 }]
  assert.deepEqual(onlyH(freeSnapshot({ agents })), [])
  assert.equal(onlyH(freeSnapshot({ agents }), now + 10 * 60_000).length, 1)
})

test('condition h needs every answer read, an answer in sight and a quiet orchestrator', () => {
  const unread = { ...freeReply, id: 'msg_r2', read: false }
  const vigia = { ...freeReply, subject: 'vigía: respuesta sin atender' }
  for (const mail of [[freeAlta], [freeAlta, freeReply, unread], [freeAlta, vigia],
    [freeAlta, { ...freeReply, thread: 'msg_other' }], [freeAlta, { ...freeReply, to: 'run:run_other' }]]) {
    assert.deepEqual(onlyH(freeSnapshot({}, mail)), [])
  }
  for (const state of ['working', 'blocked'] as const) {
    assert.deepEqual(onlyH(freeSnapshot({ agents: [sup, { ...orq, state }] })), [])
  }
})

test('condition h follows a dormant tab to its new handle and has no target without a tab', () => {
  const awake = { ...orq, terminalId: 'term_new', state: 'done' as const }
  const dormidas = [{ run: 'run_orq', terminal: 'term_new', blocked: null }]
  assert.equal(onlyH(freeSnapshot({ agents: [sup, awake], dormidas }))[0].target, 'term_new')
  assert.equal(onlyH(freeSnapshot({ agents: [sup], dormidas: [] }))[0].target, '')
  const blocked = [{ run: 'run_orq', terminal: 'term_orq', blocked: 'segundo_plano' as const }]
  assert.equal(onlyH(freeSnapshot({ dormidas: blocked }))[0].target, '')
})

test('condition h finds the orchestrator by the tab estado reports on the question', () => {
  const libres = [{ id: 'msg_q', run: 'run_orq', terminal: 'term_new' }]
  const awake: Agent = { terminalId: 'term_new', title: 'orq', state: 'done', stateStartedAt: 0 }
  assert.equal(onlyH(freeSnapshot({ agents: [sup, awake], libres }))[0].target, 'term_new')
})
