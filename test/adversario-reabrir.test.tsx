import { channelFixture } from './channel-fixture'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { Fallen, Question, ProjectView, Snapshot } from '../src/protocol'

const row: Fallen = {
  run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-22T00:00:00Z',
  session: 'session-1', profile: 'claude', worktree: '/alpha/lost',
  status: 'inactive', intent: 'intent/lost/intent.md', effort: 'medium', blocked: null, questions: []
}
const project: ProjectView = { id: 'alpha', name: 'alpha', questions: [], conflicts: [], caidos: [row] }
const view = (project: ProjectView): Snapshot => ({
  projects: [project], complete: true, incomplete: false,
  channels: channelFixture({ kind: 'panel', defaulted: true }),
  bot: { stale: [], pending: [] }
})
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const rowSelector = { type: 'ListItem', text: /run_lost/ }

test('a fallen row returning before its request settles still shows Abriendo and reports the outcome', async () => {
  let visible = true
  let reject!: (cause: Error) => void
  let requests = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => view({ ...project, caidos: visible ? [row] : [] }),
    reabrir: () => { requests++; return new Promise((_resolve, fail) => { reject = fail }) }
  } }) })
  const pending: Promise<void>[] = []
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Pestaña cerrada · 1' })
    pending.push(ui.press(rowSelector))
    await tick()
    assert.match(ui.find(rowSelector)?.text ?? '', /Abriendo/)
    visible = false
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    assert.equal(ui.find(rowSelector), null)
    visible = true
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    if (!ui.find(rowSelector)) {
      pending.push(ui.toggle({ type: 'Collapsible', label: 'Pestaña cerrada · 1' }))
      await tick()
    }
    pending.push(ui.press(rowSelector))
    await tick()
    assert.equal(requests, 1)
    const opening = ui.find(rowSelector)?.text ?? ''
    reject(new Error('No pudo conectarse'))
    await Promise.all(pending)
    assert.match(opening, /Abriendo/)
    assert.match(ui.find(rowSelector)?.text ?? '', /No pudo conectarse/)
  } finally {
    reject?.(new Error('cleanup'))
    await Promise.allSettled(pending)
    ui.unmount()
  }
})

const question: Question = {
  msg_id: 'msg_q1', orchestrator: 'orq-uno', question: '¿Primera?', created_at: '2026-12-22T00:00:00Z',
  options: ['a) Sí', 'b) No'], options_text: 'a) Sí · b) No', recommended: 0, summary: '', context: '', terminal: 'term_old'
}
test('confirmed reply omits a tab that closed while reply was in flight', async () => {
  let first = question
  const second = { ...question, msg_id: 'msg_q2', question: '¿Segunda?', orchestrator: 'orq-dos', terminal: 'term_second' }
  let resolve!: (value: { ok: true }) => void
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => view({ ...project, caidos: [], questions: [first, second] }),
    responder: () => new Promise(done => { resolve = done })
  } }) })
  const pending: Promise<void>[] = []
  try {
    await ui.press({ type: 'ListItem', text: /¿Primera\?/ })
    pending.push(ui.press({ type: 'ListItem', text: /^a\) Sí/ }))
    await tick()
    first = { ...first, terminal: null }
    pending.push(ui.post('pendientes.changed', { ok: true }))
    await tick()
    resolve({ ok: true })
    await Promise.all(pending)
    const notice = ui.find({ type: 'Callout', text: /Enviado a orq-uno/ })
    assert.ok(notice)
    assert.equal(notice.text.includes('Ir a la pestaña'), false)
  } finally {
    resolve?.({ ok: true })
    await Promise.allSettled(pending)
    ui.unmount()
  }
})

test('remounting a panel while reopen is pending keeps the row visibly opening', async () => {
  const resolvers: ((value: { opened: boolean; focused: boolean }) => void)[] = []
  const host = () => mockHost({ requests: {
    pendientes: () => view(project),
    reabrir: () => new Promise(resolve => { resolvers.push(resolve) })
  } })
  const original = await mount(panel, { host: host() })
  await original.toggle({ type: 'Collapsible', label: 'Pestaña cerrada · 1' })
  const originalPress = original.press(rowSelector)
  await tick()
  assert.match(original.find(rowSelector)?.text ?? '', /Abriendo/)
  original.unmount()
  const remounted = await mount(panel, { host: host() })
  try {
    await remounted.toggle({ type: 'Collapsible', label: 'Pestaña cerrada · 1' })
    assert.match(remounted.find(rowSelector)?.text ?? '', /Abriendo/)
  } finally {
    resolvers.forEach(resolve => resolve({ opened: true, focused: true }))
    await Promise.allSettled([originalPress])
    remounted.unmount()
  }
})
