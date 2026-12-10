import { readFileSync } from 'node:fs'
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'

const { alpha, beta } = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))

test('renders project questions and ages, separates conflicts, and updates when the worker posts', async () => {
  let answered = false
  const host = mockHost({
    requests: {
      pendientes: () => ({
        incomplete: false,
        projects: [
          { id: 'alpha', name: 'alpha', questions: answered ? [] : alpha.questions, conflicts: alpha.conflicts, caidos: alpha.caidos },
          { id: 'beta', name: 'beta', questions: beta.questions, conflicts: [], caidos: [] }
        ]
      })
    }
  })
  const ui = await mount(panel, { host })
  try {
    assert.ok(ui.find({ text: '¿Importamos los datos?' }))
    assert.ok(ui.find({ text: 'a) CSV · b) JSON' }))
    assert.ok(ui.find({ text: '¿Cuándo hacemos backup?' }))
    assert.ok(ui.find({ text: 'Conflictos' }))
    assert.ok(ui.find({ text: 'pestaña registrada ausente' }))
    assert.ok(ui.find({ text: 'run_lost · session-1 · claude' }))
    assert.deepEqual(ui.findAll({ type: 'RelativeTime' }).map(node => node.props.at), [
      Date.parse(alpha.questions[0].created_at),
      Date.parse(alpha.caidos[0].created_at),
      Date.parse(alpha.conflicts[0].created_at),
      Date.parse(beta.questions[0].created_at)
    ])
    answered = true
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find({ text: '¿Importamos los datos?' }), null)
    assert.ok(ui.find({ text: '¿Mostramos el aviso?' }))
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    ui.unmount()
  }
})
