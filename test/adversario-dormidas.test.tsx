import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import { channelFixture } from './channel-fixture'
import type { Fallen, Snapshot } from '../src/protocol'

const first: Fallen = {
  run: 'run_first', msg_id: 'msg_first', created_at: '2026-12-22T00:00:00Z',
  session: 'session-1', profile: 'claude', worktree: '/alpha/first',
  status: 'inactive', intent: 'intent/first/intent.md', effort: 'medium', blocked: null, questions: []
}
const second = { ...first, run: 'run_second', msg_id: 'msg_second', session: 'session-2', intent: 'intent/second/intent.md' }
test('two failed resume messages keep separate actionable notices after both rows disappear', async () => {
  let suspended = [first, second]
  const snapshot = (): Snapshot => ({
    projects: [{ id: 'alpha', name: 'alpha', questions: [], conflicts: [], caidos: [], suspendidos: suspended }],
    complete: true, incomplete: false, channels: channelFixture({ kind: 'panel', defaulted: true }), bot: { stale: [], pending: [] }
  })
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: snapshot,
    reabrir: ({ run }) => {
      suspended = suspended.filter(row => row.run !== run)
      return { opened: false, focused: run === first.run, notified: false }
    }
  } }) })
  try {
    await ui.toggle({ type: 'Collapsible', label: 'Suspendido · 2' })
    await ui.press({ type: 'ListItem', text: /run_first/ })
    await ui.post('pendientes.changed', { ok: true })
    assert.ok(ui.find({ type: 'Callout', text: /no se confirmó el mensaje/ }))
    assert.equal(ui.find({ type: 'ListItem', text: /run_first/ }), null)
    if (!ui.find({ type: 'ListItem', text: /run_second/ })) {
      await ui.toggle({ type: 'Collapsible', label: 'Suspendido · 1' })
    }
    await ui.press({ type: 'ListItem', text: /run_second/ })
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ type: 'ListItem', text: /run_second/ }), null)
    assert.ok(ui.find({ type: 'Callout', text: /no se pudo ir a ella/ }))
    assert.ok(ui.find({ type: 'Callout', text: /no se confirmó el mensaje/ }), 'the first unresolved warning was overwritten')
  } finally { ui.unmount() }
})
