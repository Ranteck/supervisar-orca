import { assert, test } from 'orca/testing'
import { evaluar } from '../src/vigia'

const now = 3_000_000
const past = now - 17 * 60_000
const sup = { terminalId: 'term_sup', title: 'sup-alpha', state: 'waiting' as const, stateStartedAt: now }
const orq = { terminalId: 'term_orq', title: 'orq-feature', state: 'waiting' as const, stateStartedAt: past }
const project = { id: 'alpha', name: 'alpha', run: 'run_alpha', supervisor: 'term_sup',
  questions: [], caidos: [], agents: [sup, orq] }
const message = { id: 'msg_one', from: 'term_orq', to: 'run:run_alpha', at: past, read: true }
const caido = { run: 'run_lost', msg_id: 'msg_alta', created_at: new Date(past).toISOString(),
  session: 'session-1', profile: 'claude' as const, worktree: '/alpha/lost', status: 'inactive' }
const cases = [
  { condition: 'a', project: { ...project, questions: [{ id: 'msg_one', run: 'run_orq' }] },
    mail: [{ ...message, kind: 'alta', run: 'run_orq', intent: 'intent/feature/intent.md' }],
    negative: { ...project, agents: [sup, { ...orq, state: 'working' as const }] } },
  { condition: 'b', project: { ...project, agents: [sup, { ...orq, title: 'sup-alpha' }] },
    mail: [], negative: project },
  { condition: 'c', project, mail: [{ ...message, kind: 'alta', to: 'run:run_old',
    run: 'run_orq', intent: 'intent/feature/intent.md' }], negative: { ...project, agents: [sup] } },
  { condition: 'd', project, mail: [{ ...message, read: false }],
    negative: { ...project, agents: [{ ...sup, state: 'working' as const }, orq] } },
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
