// Adversario del conjunto 447e175..fb7231b: el comentario que viaja con una opción y el texto de la pregunta.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { ReplyInput } from '../src/protocol'

const item = {
  msg_id: 'msg_a', question: '¿Mergeamos?', summary: '', orchestrator: 'orq-a', created_at: '2026-12-22T10:00:00Z',
  options: ['a) Sí — con prueba antes', 'b) No'], options_text: '', recommended: null, context: '', terminal: 'term_a'
}
const project = { id: 'p', name: 'p', conflicts: [], caidos: [] }
const input = { type: 'Input', label: 'Respuesta' }
const yes = { type: 'ListItem', text: /^a\) Sí/ }
const no = { type: 'ListItem', text: /^b\) No/ }

async function open(questions: typeof item[], responder: (reply: ReplyInput) => unknown = () => ({ ok: true })) {
  const calls: ReplyInput[] = []
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ incomplete: false, complete: true, projects: [{ ...project, questions }] }),
    responder: (reply: ReplyInput) => { calls.push(reply); return responder(reply) }
  } }) })
  await ui.press({ type: 'ListItem', text: new RegExp(questions[0]!.question.slice(1, 8)) })
  return { ui, calls }
}

// ' — comentario: ' mide 15 y la opción 'b) No' 5: 480 es el comentario más largo que entra.
for (const [length, sent] of [[480, true], [481, false]] as const) {
  test(`ADV2-8 comentario de ${length}: el tope de 500 es justo y no se recorta`, async () => {
    const { ui, calls } = await open([item])
    try {
      await ui.type(input, 'x'.repeat(length))
      await ui.press(no)
      assert.deepEqual(calls.map(call => call.body), sent ? ['b) No — comentario: ' + 'x'.repeat(length)] : [])
      if (!sent) assert.equal(ui.valueOf(input), 'x'.repeat(length))
    } finally { ui.unmount() }
  })
}

test('ADV2-9 comentario con comillas, « · », saltos de línea y otro rótulo viaja en una línea con la opción tocada', async () => {
  const { ui, calls } = await open([item])
  try {
    await ui.type(input, 'b) no · "ojo"\n — comentario: \'x\'')
    await ui.press(yes)
    assert.deepEqual(calls.map(call => call.body),
      ['a) Sí — con prueba antes — comentario: b) no · "ojo" — comentario: \'x\''])
  } finally { ui.unmount() }
})

test('ADV2-10 el comentario escrito en una pregunta no viaja con la opción de otra', async () => {
  const other = { ...item, msg_id: 'msg_b', question: '¿Publicamos?', created_at: '2026-12-22T11:00:00Z' }
  const { ui, calls } = await open([item, other])
  try {
    await ui.type(input, 'solo para la primera')
    await ui.press({ type: 'IconButton', label: 'Siguiente' })
    assert.equal(ui.valueOf(input), '')
    await ui.press(no)
    assert.deepEqual(calls, [{ project: 'p', msg_id: 'msg_b', action: 'reply', body: 'b) No' }])
  } finally { ui.unmount() }
})

test('ADV2-11 tras un envío incierto, reintentar con la opción no duplica el comentario', async () => {
  const { ui, calls } = await open([item], () => ({ ok: false, uncertain: true, message: 'Sin confirmar.' }))
  try {
    await ui.type(input, 'ojo')
    await ui.press(no)
    await ui.press(no)
    assert.deepEqual(calls.map(call => call.body), ['b) No — comentario: ojo', 'b) No — comentario: ojo'])
    assert.equal(ui.valueOf(input), 'ojo')
    assert.ok(ui.find({ type: 'Callout', text: /Sin confirmar/ }))
  } finally { ui.unmount() }
})

test('ADV2-12 una pregunta que cita «reemplaza a msg_…» como tema conserva su texto', async () => {
  const question = '¿La frase reemplaza a msg_viejo debe ir en el asunto?'
  const { ui } = await open([{ ...item, question }])
  try {
    assert.equal(ui.find({ type: 'Heading' })?.text, question)
  } finally { ui.unmount() }
})
