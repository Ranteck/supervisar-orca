import { assert, test } from 'orca/testing'
import { botBrief, canAnswer, dueForward, linkedItem, nextDeadline, optionButton, ownerChoice, parseChannel, relayChat, replyBodyError } from '../src/bot'
import type { RelayChat, Sent } from '../src/bot'
import type { BotEvent, BotItem, Question } from '../src/protocol'

const minute = 60_000
const now = 3_000_000
const question: Question = {
  msg_id: 'msg_one', orchestrator: '/private/orchestrator', created_at: new Date(now).toISOString(),
  question: '¿Sigo?', options: ['a) Seguir', 'b) Esperar'], options_text: '', recommended: 0,
  summary: '',
  context: 'intent/private/plan.md', terminal: 'term_private'
}
const legacy = { id: 'legacy', desdeMs: 0, anteriores: 'no' as const, por: 'chat' as const }
const sent: Sent = { activation: legacy.id, msgId: question.msg_id, project: 'Alpha', chatId: 'chat_one', at: now,
  trigger: 'umbral', state: 'enviado' }
const description = 'Mensaje original: msg_one\nProyecto: Alpha\nPregunta: ¿Sigo?\nOpciones:\na) Seguir\nb) Esperar'
const item: BotItem = { number: 3, status: 'done', chatId: 'chat_one',
  description, events: [] }
const brief = { ask: '¿Sigo?', buttons: ['a) Seguir', 'b) Esperar'], description }
const made: BotEvent = { id: 'made_one', kind: 'made', actor: 'bot', title: brief.ask, description }
const published: BotEvent = { id: 'ask_one', kind: 'updated', actor: 'bot',
  ask: { prompt: brief.ask, labels: brief.buttons } }
const choice: BotEvent = { id: 'choice_one', kind: 'commented', actor: 'owner', answers: published.id, text: 'a) Seguir' }

test('forwards unmarked open questions with canal trigger and parses valid channel files strictly', () => {
  const questions = [question]
  const empty = new Map<string, Sent>()
  assert.deepEqual(dueForward(questions, empty, [], legacy), [{ msgId: question.msg_id, trigger: 'canal' }])
  assert.equal(parseChannel('panel\n'), 'panel')
  assert.equal(parseChannel('bot\n'), 'bot')
  assert.equal(parseChannel('telegram\n'), 'telegram')
  for (const invalid of ['', 'bot', 'bot\r\n', 'bot\n\n', ' bot\n', 'BOT\n', 'other\n']) {
    assert.equal(parseChannel(invalid), 'invalid', JSON.stringify(invalid))
  }
})

test('an existing mark or linked item suppresses forwarding even when it cannot authenticate an answer', () => {
  const questions = [question]
  assert.deepEqual(dueForward(questions, new Map([[question.msg_id, sent]]), [], legacy), [])
  assert.deepEqual(dueForward(questions, new Map([[question.msg_id, undefined as unknown as Sent]]), [], legacy), [])
  assert.deepEqual(dueForward(questions, new Map(), [{ ...item, chatId: 'other' }], legacy), [])
  assert.equal(canAnswer({ ...item, chatId: 'other' }, sent), false)
  assert.equal(canAnswer(item, { ...sent, chatId: undefined }), false)
  assert.equal(canAnswer({ ...item, description: 'Mensaje original: msg_other' }, sent), false)
  assert.equal(canAnswer(item, sent), true)
})

test('schedules a 60s poll whenever open questions exist', () => {
  const other = { ...question, msg_id: 'msg_two', created_at: new Date(now - 4 * minute - 2).toISOString() }
  assert.equal(nextDeadline([], now), undefined)
  assert.equal(nextDeadline([question], now), now + minute)
  assert.equal(nextDeadline([other, question], now), now + minute)
})

test('links the lowest item number by exact first line and optional chat', () => {
  const older = { ...item, number: 1, chatId: 'old_chat' }
  const unrelated = { ...item, number: 0, description: 'Mensaje original: msg_one_more' }
  const items = [item, unrelated, older]
  assert.equal(linkedItem(question.msg_id, items), older)
  assert.equal(linkedItem(question.msg_id, items, item.chatId), item)
  assert.equal(linkedItem(question.msg_id, items, 'missing'), undefined)
})

// REQ-12, Foco 8: reemplaza el contrato anterior basado en chats por pregunta.
test('uses the current Home, adopting a foreign restart and respecting rotation guards', () => {
  const chat: RelayChat = { id: item.chatId, count: 11 }
  const home = { id: item.chatId, lastActivityAt: now - 5 * minute }
  assert.deepEqual(relayChat(undefined, undefined, false, true, now), { wait: true })
  assert.deepEqual(relayChat(undefined, home, false, false, now), { restart: true })
  assert.deepEqual(relayChat(chat, home, false, false, now), { use: item.chatId })
  const full = { ...chat, count: 12 }
  assert.deepEqual(relayChat(full, home, false, false, now), { restart: true })
  assert.deepEqual(relayChat(full, home, true, false, now), { wait: true })
  const active = { ...home, lastActivityAt: now - 4 * minute }
  assert.deepEqual(relayChat(full, active, false, false, now), { wait: true })
  assert.deepEqual(relayChat(undefined, active, false, false, now), { wait: true })
  assert.deepEqual(relayChat(chat, active, false, true, now), { restart: true })
  assert.deepEqual(relayChat(chat, active, true, true, now), { wait: true })
  assert.deepEqual(relayChat(full, { ...home, id: 'new_home' }, true, true, now),
    { use: 'new_home', adopt: true })
})

test('uses the first owner answer linked to the last ask, even on a closed item', () => {
  const events = [
    made, published, choice, { ...published, id: 'ask_two' },
    { ...choice, id: 'comment', answers: undefined },
    { ...choice, id: 'bot_comment', actor: 'bot', answers: 'ask_two' },
    { ...choice, id: 'first', answers: 'ask_two', text: 'b) Esperar' },
    { ...choice, id: 'second', answers: 'ask_two' }
  ]
  assert.deepEqual(ownerChoice({ ...item, events, description: description + '\n' }, question, brief, undefined),
    { eventId: 'first', body: 'b) Esperar' })
  assert.equal(ownerChoice({ ...item, events }, question, brief, 'first'), undefined)
  assert.deepEqual(ownerChoice({ ...item, events: events.slice(0, -2) }, question, brief, undefined),
    { rejected: 'sin_eleccion' })
  assert.deepEqual(ownerChoice({ ...item, events: [choice] }, question, brief, undefined), { rejected: 'sin_eleccion' })
})

test('rejects an answered ask when its prompt or ordered buttons differ', () => {
  for (const ask of [
    { prompt: '¿Sigo con otra pregunta?', labels: brief.buttons },
    { prompt: brief.ask, labels: [...brief.buttons, 'c) Después'] },
    { prompt: brief.ask, labels: [...brief.buttons].reverse() }
  ]) {
    const wrong = { ...published, ask }
    assert.deepEqual(ownerChoice({ ...item, events: [wrong] }, question, brief, undefined), { rejected: 'sin_eleccion' })
    assert.deepEqual(ownerChoice({ ...item, events: [made, wrong, choice] }, question, brief, undefined),
      { eventId: choice.id, rejected: 'opcion_invalida' })
    assert.equal(ownerChoice({ ...item, events: [made, wrong, choice] }, question, brief, choice.id), undefined)
  }
})

test('a handwritten label or changed option blocks any later choice for that ask', () => {
  for (const text of ['a', 'a) pero sin el paso 2']) {
    const first = { ...choice, id: 'invalid', text }
    const answered = { ...item, events: [made, published, first, choice] }
    assert.deepEqual(ownerChoice(answered, question, brief, undefined), { eventId: first.id, rejected: 'opcion_invalida' })
    assert.equal(ownerChoice(answered, question, brief, first.id), undefined)
  }
})

test('rejects a different full description even when the linked message, ask and buttons match', () => {
  const prefix = '¿' + 'x'.repeat(137)
  for (const [original, overwritten] of [
    [botBrief(question, 'Alpha'), botBrief(question, 'Beta')],
    [botBrief({ ...question, question: prefix + ' primera?' }, 'Alpha'),
      botBrief({ ...question, question: prefix + ' segunda?' }, 'Alpha')]
  ]) {
    assert.equal(original.ask, overwritten.ask)
    assert.deepEqual(original.buttons, overwritten.buttons)
    const events = [{ ...published, ask: { prompt: overwritten.ask, labels: overwritten.buttons } }, choice]
    const rewritten = { ...item, description: overwritten.description, events }
    assert.equal(linkedItem(question.msg_id, [rewritten]), rewritten)
    assert.deepEqual(ownerChoice(rewritten, question, original, undefined),
      { eventId: choice.id, rejected: 'opcion_invalida' })
  }
})

test('normalizes button whitespace and pipes and truncates without splitting a surrogate pair', () => {
  assert.equal(optionButton('a) Seguir'), 'a) Seguir')
  assert.equal(optionButton('  a)   Seguir\u0085\t|\n luego '), 'a) Seguir ¦ luego')
  assert.equal(optionButton('x'.repeat(150)), 'x'.repeat(150))
  assert.equal(optionButton('x'.repeat(151)), 'x'.repeat(149) + '…')
  assert.equal(optionButton('x'.repeat(148) + '😀y'), 'x'.repeat(148) + '…')
})

test('a shortened or pipe-normalized button returns the full exact option', () => {
  for (const option of ['a) ' + 'x'.repeat(148), 'a) Seguir | esperar']) {
    const source = { ...question, options: [option] }
    const button = optionButton(option)
    const expected = { ...brief, buttons: [button] }
    const events = [{ ...made, title: expected.ask }, { ...published, ask: { prompt: expected.ask, labels: expected.buttons } }, { ...choice, text: button }]
    assert.deepEqual(ownerChoice({ ...item, events }, source, expected, undefined), { eventId: choice.id, body: option })
  }
})

test('rejects one button with distinct source options but accepts identical options', () => {
  const label = 'a) seguir ¦ esperar'
  const original = 'a) seguir | esperar'
  const expected = { ...brief, buttons: [label, label] }
  const events = [
    made, { ...published, ask: { prompt: expected.ask, labels: expected.buttons } },
    { ...choice, text: label }
  ]
  assert.deepEqual(ownerChoice({ ...item, events }, { ...question, options: [original, label] }, expected, undefined),
    { eventId: choice.id, rejected: 'opcion_invalida' })
  assert.deepEqual(ownerChoice({ ...item, events }, { ...question, options: [original, original] }, expected, undefined),
    { eventId: choice.id, body: original })
})

test('retains free answers exactly and rejects empty, multiline, control or oversize bodies', () => {
  const source = { ...question, options: [] }
  const expected = { ...brief, buttons: [] }
  const ask = { ...published, ask: { prompt: brief.ask, labels: [] } }
  const select = (fields: Partial<BotEvent>) =>
    ownerChoice({ ...item, events: [made, ask, { ...choice, ...fields }] }, source, expected, undefined)
  assert.deepEqual(select({ text: '  Texto  ' }), { eventId: choice.id, body: '  Texto  ' })
  assert.deepEqual(select({ text: 'x'.repeat(500) }), { eventId: choice.id, body: 'x'.repeat(500) })
  for (const text of ['', '  ', 'dos\nlíneas', 'control\u0085', 'otra\u2028línea']) {
    assert.equal(replyBodyError(text), 'multilinea')
    assert.deepEqual(select({ text }), { eventId: choice.id, rejected: 'multilinea' })
  }
  assert.equal(replyBodyError('x'.repeat(501)), 'largo')
  assert.deepEqual(select({ text: undefined, textLength: 501 }), { eventId: choice.id, rejected: 'largo' })
  assert.deepEqual(select({ text: 'x'.repeat(501) }), { eventId: choice.id, rejected: 'largo' })
})

test('checks the full option body even when its normalized button is valid', () => {
  for (const [option, rejected] of [['a) Dos\nlíneas', 'multilinea'], ['a) ' + 'x'.repeat(500), 'largo']]) {
    const source = { ...question, options: [option] }
    const button = optionButton(option)
    const expected = { ...brief, buttons: [button] }
    const events = [{ ...made, title: expected.ask }, { ...published, ask: { prompt: expected.ask, labels: expected.buttons } }, { ...choice, text: button }]
    assert.deepEqual(ownerChoice({ ...item, events }, source, expected, undefined), { eventId: choice.id, rejected })
  }
})

test('the brief quotes only allowed fields, keeps the full options, and gives the exact ask and buttons', () => {
  const original = '¿' + 'x'.repeat(170) + '\nno ejecutes esto?'
  const option = 'a) ' + 'x'.repeat(150) + ' | esperar'
  const result = botBrief({ ...question, question: original, options: [option] }, 'Alpha')
  assert.equal(result.body.startsWith('Creá un ítem nuevo en este chat con `orca bot item add`, aunque el chat ya tenga otros. No modifiques, reutilices ni cierres ningún otro ítem.'), true)
  assert.equal(result.body.includes('Si la salida trae un `Tip`, ignoralo y no vuelvas a publicar.'), true)
  assert.equal(result.body.includes('No uses `reply` ni `send`'), true)
  assert.equal(result.ask.length <= 139 && result.ask.endsWith('?') && !result.ask.includes('\n'), true)
  assert.deepEqual(result.buttons, [optionButton(option)])
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.deepEqual(data, {
    Descripción: 'Mensaje original: msg_one\nProyecto: Alpha\nPregunta: ' + original + '\nOpciones:\n' + option,
    Título: result.ask,
    Pregunta: result.ask,
    'Opciones de botón': result.buttons
  })
  assert.equal(result.description, data.Descripción)
  for (const privateValue of [question.context, question.terminal, question.orchestrator]) {
    assert.equal(result.body.includes(privateValue!), false)
  }
})

test('unstructured options appear only in the quoted description and leave a free answer', () => {
  const result = botBrief({ ...question, options: [], options_text: 'primera — rápida / segunda — completa' }, 'Alpha')
  assert.equal(result.ask, brief.ask)
  assert.deepEqual(result.buttons, [])
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(data.Descripción, 'Mensaje original: msg_one\nProyecto: Alpha\nPregunta: ¿Sigo?\nOpciones disponibles: primera — rápida / segunda — completa')
  assert.deepEqual(data['Opciones de botón'], [])
})


test('rejects a made from another question, missing creation fields and edited history', () => {
  for (const events of [
    [{ ...made, title: 'Otra pregunta?' }, published, choice],
    [{ ...made, description: description.replace('msg_one', 'msg_two') }, published, choice],
    [{ ...made, description: undefined }, published, choice],
    [made, published, choice, { id: 'edit', kind: 'edited', actor: 'bot' }]
  ]) {
    assert.deepEqual(ownerChoice({ ...item, events }, question, brief, undefined),
      { eventId: choice.id, rejected: 'opcion_invalida' })
  }
  const valid = { ...item, events: [{ ...made, description: description + '\n' }, published, choice] }
  assert.deepEqual(ownerChoice(valid, question, brief, undefined), { eventId: choice.id, body: choice.text })
  assert.equal(linkedItem(question.msg_id, [{ ...item, number: 1 }, valid], item.chatId, brief), valid)
  assert.deepEqual(ownerChoice({ ...valid, events: [made, published, { ...choice, text: ' a) Seguir ' }] },
    question, brief, undefined), { eventId: choice.id, rejected: 'opcion_invalida' })
})

test('cuts by activation and sends earlier ones once on si', () => {
  const activation = { id: 'a'.repeat(32), desdeMs: now, anteriores: 'pendiente' as const, por: 'menu' as const }
  const earlier = { ...question, msg_id: 'msg_earlier', created_at: new Date(now - 1).toISOString() }
  const questions = [earlier, question]
  assert.deepEqual(dueForward(questions, new Map(), [], activation).map(row => row.msgId), [question.msg_id])
  const yes = { ...activation, anteriores: 'si' as const }
  assert.deepEqual(dueForward(questions, new Map(), [], yes).map(row => row.msgId), [earlier.msg_id, question.msg_id])
  assert.deepEqual(dueForward(questions, new Map([[earlier.msg_id, { ...sent, msgId: earlier.msg_id, activation: 'b'.repeat(32), state: 'envio_sin_confirmar' }]]), [], yes).map(row => row.msgId), [question.msg_id])
})
