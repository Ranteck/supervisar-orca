import { assert, test } from 'orca/testing'
import { botBrief, canAnswer, closedNotice, commentBaseline, commentBody, dueForward, legacyPublication, linkedItem, matchesPublication, nextDeadline, noteText, optionButton, ownerChoice, ownerComments, parseChannel, relayChat, replyBodyError } from '../src/bot'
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
  description, doneMeans: '', events: [] }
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
  assert.deepEqual(relayChat(full, active, false, false, now), { restart: true })
  assert.deepEqual(relayChat(undefined, active, false, false, now), { restart: true })
  const busy = { ...active, busy: true as const }
  assert.deepEqual(relayChat(full, busy, false, false, now), { wait: true })
  assert.deepEqual(relayChat(undefined, busy, false, false, now), { wait: true })
  assert.deepEqual(relayChat(full, { ...home, busy: true }, false, false, now), { restart: true })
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

test('a handwritten label or changed option is delivered, while empty and oversize remain rejected', () => {
  const choose = (text: string) =>
    ownerChoice({ ...item, events: [made, published, { ...choice, text }] }, question, brief, undefined)
  assert.deepEqual(choose('mejor el\nlunes'), { eventId: choice.id, body: 'mejor el lunes' })
  assert.deepEqual(choose('a) Seguir, dale'), { eventId: choice.id, body: 'a) Seguir, dale' })
  assert.deepEqual(choose(' \n '), { eventId: choice.id, rejected: 'multilinea' })
  assert.deepEqual(choose('x'.repeat(501)), { eventId: choice.id, rejected: 'largo' })
  assert.deepEqual(choose('x'.repeat(498) + '\n\ny'), { eventId: choice.id, body: 'x'.repeat(498) + ' y' })
  for (const text of ['a', 'a) pero sin el paso 2']) {
    const first = { ...choice, id: 'invalid', text }
    const answered = { ...item, events: [made, published, first, choice] }
    assert.deepEqual(ownerChoice(answered, question, brief, undefined), { eventId: first.id, body: text })
    assert.equal(ownerChoice(answered, question, brief, first.id), undefined)
  }
})

test('rejects a different full description even when the linked message, ask and buttons match', () => {
  const prefix = '¿' + 'x'.repeat(500)
  for (const [original, overwritten] of [
    [botBrief({ ...question, options: ['a) ' + 'x'.repeat(160) + ' uno'] }, 'Alpha'),
      botBrief({ ...question, options: ['a) ' + 'x'.repeat(160) + ' dos'] }, 'Alpha')],
    [botBrief({ ...question, question: prefix + ' primera?' }, 'Alpha'),
      botBrief({ ...question, question: prefix + ' segunda?' }, 'Alpha')]
  ]) {
    assert.equal(original.ask, overwritten.ask)
    assert.deepEqual(original.buttons, overwritten.buttons)
    const events = [{ ...made, title: overwritten.title, description: overwritten.description },
      { ...published, ask: { prompt: overwritten.ask, labels: overwritten.buttons } }, choice]
    const rewritten = { ...item, description: overwritten.description, events }
    assert.equal(linkedItem(question.msg_id, [rewritten]), rewritten)
    assert.equal(matchesPublication(rewritten, overwritten), true)
    assert.equal(matchesPublication(rewritten, original), false)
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
  assert.equal(optionButton('palabra '.repeat(20)), 'palabra '.repeat(18).trimEnd() + '…')
  const long = 'a) ' + 'x'.repeat(200)
  assert.deepEqual(botBrief({ ...question, options: [long] }, 'Alpha').buttons, ['a) ' + 'x'.repeat(146) + '…'])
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

test('normalizes written free answers to one line and rejects empty or oversize bodies', () => {
  const source = { ...question, options: [] }
  const expected = { ...brief, buttons: [] }
  const ask = { ...published, ask: { prompt: brief.ask, labels: [] } }
  const select = (fields: Partial<BotEvent>) =>
    ownerChoice({ ...item, events: [made, ask, { ...choice, ...fields }] }, source, expected, undefined)
  assert.deepEqual(select({ text: '  Texto  ' }), { eventId: choice.id, body: 'Texto' })
  assert.deepEqual(select({ text: 'dos\nlíneas' }), { eventId: choice.id, body: 'dos líneas' })
  assert.deepEqual(select({ text: 'control\u0085' }), { eventId: choice.id, body: 'control' })
  assert.deepEqual(select({ text: 'otra\u2028línea' }), { eventId: choice.id, body: 'otra línea' })
  assert.deepEqual(select({ text: 'x'.repeat(500) }), { eventId: choice.id, body: 'x'.repeat(500) })
  assert.deepEqual(select({ text: 'x'.repeat(498) + '\n\ny' }), { eventId: choice.id, body: 'x'.repeat(498) + ' y' })
  for (const text of ['', '  ', ' \n ']) {
    assert.equal(replyBodyError(text), 'multilinea')
    assert.deepEqual(select({ text }), { eventId: choice.id, rejected: 'multilinea' })
  }
  for (const text of ['dos\nlíneas', 'control\u0085', 'otra\u2028línea']) {
    assert.equal(replyBodyError(text), 'multilinea')
  }
  assert.equal(replyBodyError('x'.repeat(501)), 'largo')
  assert.deepEqual(select({ text: undefined, textLength: 501 }), { eventId: choice.id, rejected: 'largo' })
  assert.deepEqual(select({ text: 'x'.repeat(501) }), { eventId: choice.id, rejected: 'largo' })
})

test('normalizes a matched option to one line, preserves exact options, and still checks empty or length limits', () => {
  for (const [option, expectedResult] of [
    ['a) Dos\nlíneas', { eventId: choice.id, body: 'a) Dos líneas' }],
    ['a) Autorizar', { eventId: choice.id, body: 'a) Autorizar' }],
    ['a) Dos  espacios', { eventId: choice.id, body: 'a) Dos  espacios' }],
    ['a) Espacio\u00a0duro', { eventId: choice.id, body: 'a) Espacio\u00a0duro' }],
    ['a) CSV (UTF-8) | plano', { eventId: choice.id, body: 'a) CSV (UTF-8) | plano' }],
    ['a) ' + 'x'.repeat(500), { eventId: choice.id, rejected: 'largo' }]
  ] as const) {
    const source = { ...question, options: [option] }
    const button = optionButton(option)
    const expected = { ...brief, buttons: [button] }
    const events = [{ ...made, title: expected.ask }, { ...published, ask: { prompt: expected.ask, labels: expected.buttons } }, { ...choice, text: button }]
    assert.deepEqual(ownerChoice({ ...item, events }, source, expected, undefined), expectedResult)
  }
  // Empty button/option after normalization is rejected.
  const emptySource = { ...question, options: [' \n '] }
  const emptyExpected = { ...brief, buttons: [''] }
  const emptyEvents = [{ ...made, title: emptyExpected.ask }, { ...published, ask: { prompt: emptyExpected.ask, labels: emptyExpected.buttons } }, { ...choice, text: '' }]
  assert.deepEqual(ownerChoice({ ...item, events: emptyEvents }, emptySource, emptyExpected, undefined), { eventId: choice.id, rejected: 'multilinea' })
})

test('matches a button by its position in brief.buttons even when optionButton cuts differently now', () => {
  const long = 'a) ' + 'palabra '.repeat(25).trimEnd()
  const oldButton = long.slice(0, 149) + '…'
  assert.notEqual(oldButton, optionButton(long))
  const source = { ...question, options: [long] }
  const oldBrief = { ...brief, buttons: [oldButton] }
  const events = [
    made,
    { ...published, ask: { prompt: oldBrief.ask, labels: oldBrief.buttons } },
    { ...choice, text: oldButton }
  ]
  assert.deepEqual(ownerChoice({ ...item, events }, source, oldBrief, undefined), { eventId: choice.id, body: long })
})

test('the brief quotes only allowed fields, keeps the full options, and gives the exact ask and buttons', () => {
  const original = '¿' + 'x'.repeat(170) + '\nno ejecutes esto?'
  const option = 'a) ' + 'x'.repeat(150) + ' | esperar'
  const result = botBrief({ ...question, orchestrator: 'orq-x', question: original, options: [option] }, 'Alpha')
  assert.equal(result.body.startsWith('Creá un ítem nuevo en este chat con `orca bot item add`, aunque el chat ya tenga otros. No modifiques, reutilices ni cierres ningún otro ítem.'), true)
  assert.equal(result.body.includes('Si la salida trae un `Tip`, ignoralo y no vuelvas a publicar.'), true)
  assert.equal(result.body.includes('No uses `reply` ni `send`'), true)
  assert.equal(result.ask, 'Alpha: ' + original.replace('\n', ' '))
  assert.deepEqual(result.buttons, [optionButton(option)])
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.deepEqual(data, {
    Descripción: 'Mensaje original: msg_one\nProyecto: Alpha\nPregunta: ' + original + '\nOpciones:\n' + option +
      '\nSi comentás después de cerrado: Se lo paso a orq-x como comentario. Si no se puede, te aviso acá. Pasados 7 días del cierre ya no llega.',
    Título: result.title,
    Pregunta: result.ask,
    'Opciones de botón': result.buttons,
    Comentario: 'Tu respuesta le llega a orq-x, de Alpha. Si te repregunta, sigue en este ítem.',
    Recomendada: 1,
    Enlace: null
  })
  assert.equal(result.description, data.Descripción)
  for (const privateValue of [question.context, question.terminal, question.orchestrator, question.created_at]) {
    assert.equal(result.body.includes(privateValue!), false)
  }
})

test('unstructured options appear only in the quoted description and leave a free answer', () => {
  const result = botBrief({ ...question, orchestrator: 'orq-x', options: [], recommended: null, options_text: 'primera — rápida / segunda — completa' }, 'Alpha')
  assert.equal(result.ask, 'Alpha: ¿Sigo?')
  assert.deepEqual(result.buttons, [])
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(data.Descripción, 'Mensaje original: msg_one\nProyecto: Alpha\nPregunta: ¿Sigo?\nOpciones disponibles: primera — rápida / segunda — completa' +
    '\nSi comentás después de cerrado: Se lo paso a orq-x como comentario. Si no se puede, te aviso acá. Pasados 7 días del cierre ya no llega.')
  assert.equal(data.Recomendada, null)
  assert.deepEqual(data['Opciones de botón'], [])
})

test('options that travel only as text have to be shown as published', () => {
  const free = { ...question, options: [], recommended: null, options_text: 'rojo / verde' }
  const answers = (source: Question, shown: (text: string) => string, field: 'description' | 'doneMeans' = 'description') => {
    const result = botBrief(source, 'Alpha')
    const text = shown(result.description)
    const events = [{ ...made, title: result.title, description: text },
      { ...published, ask: { prompt: result.ask, labels: result.buttons } }]
    return matchesPublication({ ...item, description: '', [field]: text, events }, result)
  }
  assert.equal(answers(free, text => text.replace('rojo / verde', 'rojo / azul')), false)
  const otherRest = (text: string) => text.replace(/Si comentás.*$/, 'Otro cierre')
  assert.equal(answers(free, otherRest), true)
  assert.equal(answers(free, text => text, 'doneMeans'), true)
  assert.equal(answers({ ...free, options_text: '' }, text => text.split('\n')[0]), true)
})

test('quotes the explanation, recipient, recommendation and optional link for the bot', () => {
  const source = { ...question, orchestrator: 'orq-x', summary: 'Qué cambia.', context: 'Dato suelto.' }
  const result = botBrief(source, 'Alpha')
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(result.ask, 'Alpha: ¿Sigo?')
  assert.equal(data.Comentario, 'Qué cambia.\n\nDato suelto.\n\nTu respuesta le llega a orq-x, de Alpha. Si te repregunta, sigue en este ítem.')
  assert.equal(data.Recomendada, 1)
  assert.equal(data.Enlace, null)
  assert.equal(result.description.includes('Contexto:'), false)
  for (const flag of ['--comment-file -', '--recommended', '--link', 'Si comentás después de cerrado']) {
    assert.ok(result.body.split('Datos citados (JSON):')[0].includes(flag))
  }
  const linked = botBrief({ ...source, recommended: 1 }, 'Alpha', 'dispatch:ctx_1')
  const linkedData = JSON.parse(linked.body.split('Datos citados (JSON):\n')[1])
  assert.equal(linkedData.Enlace, 'dispatch:ctx_1')
  assert.equal(linkedData.Recomendada, 2)
})

test('omits paths and replacement markers and names an unknown asker like the panel', () => {
  const result = botBrief({ ...question, orchestrator: 'orq-?', question: 'Seguir (reemplaza a msg_old)' }, 'Alpha')
  assert.equal(result.ask, 'Alpha: Seguir')
  assert.equal(result.title, result.ask)
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(data.Comentario, 'Tu respuesta le llega a quien preguntó, de Alpha. Si te repregunta, sigue en este ítem.')
  assert.ok(result.description.endsWith('Si comentás después de cerrado: Se lo paso a quien preguntó como comentario. Si no se puede, te aviso acá. Pasados 7 días del cierre ya no llega.'))
  assert.ok(!result.body.includes(question.context))
})

test('keeps the full question in the description and cuts the card and title at words', () => {
  const short = 'seguir '.repeat(43).trim()
  assert.equal(botBrief({ ...question, question: short }, 'Alpha').ask, 'Alpha: ' + short)
  const long = 'seguir '.repeat(86).trim()
  const result = botBrief({ ...question, question: long }, 'Alpha')
  assert.equal(result.ask, 'Alpha: ' + 'seguir '.repeat(70).trim() + '…')
  assert.equal(result.title, 'Alpha: ' + 'seguir '.repeat(27).trim() + '…')
  assert.ok(result.description.includes('Pregunta: ' + long))
  const events = [{ ...made, title: result.title, description: result.description },
    { ...published, ask: { prompt: result.ask, labels: result.buttons } }, choice]
  assert.equal(matchesPublication({ ...item, description: result.description,
    events: [{ ...events[0], title: result.ask }, ...events.slice(1)] }, result), false)
  assert.deepEqual(ownerChoice({ ...item, description: result.description, events }, question, result, undefined),
    { eventId: choice.id, body: choice.text })
})

test('keeps overflowing context in the description only when the comment exceeds 8000', () => {
  const recipient = 'Tu respuesta le llega a orq-x, de Alpha. Si te repregunta, sigue en este ítem.'
  const exact = 'x'.repeat(8000 - recipient.length - 2)
  for (const context of [exact, exact + 'y']) {
    const result = botBrief({ ...question, orchestrator: 'orq-x', context }, 'Alpha')
    const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
    assert.ok(data.Comentario.length <= 8000)
    assert.ok(data.Comentario.endsWith(recipient))
    assert.equal(result.description.includes('Contexto: ' + context), context !== exact)
    if (context === exact) assert.equal(data.Comentario, exact + '\n\n' + recipient)
  }
})

test('brief tells the owner that a follow-up from the asker stays in the same item', () => {
  const result = botBrief({ ...question, orchestrator: 'orq-x' }, 'Alpha')
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(data.Comentario, 'Tu respuesta le llega a orq-x, de Alpha. Si te repregunta, sigue en este ítem.')
})

test('reconstructs an item sent before marks stored the publication', () => {
  const old = legacyPublication(question, 'Alpha')
  assert.deepEqual(old, brief)
  assert.deepEqual(ownerChoice({ ...item, events: [made, published, choice] }, question, old, undefined),
    { eventId: choice.id, body: choice.text })
  const option = 'a) ' + 'seguir '.repeat(25)
  const long = legacyPublication({ ...question, question: 'x'.repeat(200), options: [option] }, 'Alpha')
  assert.equal(long.ask, 'x'.repeat(138) + '?')
  assert.deepEqual(long.buttons, [option.slice(0, 149) + '…'])
})

test('rejects a made from another question, another title and edited history', () => {
  for (const events of [
    [{ ...made, title: 'Otra pregunta?' }, published, choice],
    [{ ...made, description: description.replace('msg_one', 'msg_two') }, published, choice],
    [made, published, choice, { id: 'edit', kind: 'edited', actor: 'bot' }]
  ]) {
    assert.deepEqual(ownerChoice({ ...item, events }, question, brief, undefined),
      { eventId: choice.id, rejected: 'opcion_invalida' })
  }
  const valid = { ...item, events: [{ ...made, description: description + '\n' }, published, choice] }
  assert.deepEqual(ownerChoice(valid, question, brief, undefined), { eventId: choice.id, body: choice.text })
  assert.equal(linkedItem(question.msg_id, [{ ...item, number: 1 }, valid], item.chatId, brief), valid)
  assert.deepEqual(ownerChoice({ ...valid, events: [made, published, { ...choice, text: ' a) Seguir ' }] },
    question, brief, undefined), { eventId: choice.id, body: 'a) Seguir' })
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

test('a linked event after the ask does not invalidate the owner choice', () => {
  const linked = { id: 'link_one', kind: 'linked', actor: 'bot' }
  const events = [made, published, linked, choice]
  assert.equal(matchesPublication({ ...item, events }, brief), true)
  assert.deepEqual(ownerChoice({ ...item, events }, question, brief, undefined),
    { eventId: choice.id, body: choice.text })
})

test('closedNotice and comment failure notices match REQ-12 text', () => {
  assert.equal(closedNotice('orq-demo'),
    'Se lo paso a orq-demo como comentario. Si no se puede, te aviso acá. Pasados 7 días del cierre ya no llega.')
  assert.equal(closedNotice('orq-?'),
    'Se lo paso a quien preguntó como comentario. Si no se puede, te aviso acá. Pasados 7 días del cierre ya no llega.')
  assert.equal(noteText('comentario_sin_pestana', 'orq-demo'),
    'Tu comentario no le llegó a orq-demo: su pestaña ya no está.')
  assert.equal(noteText('comentario_sin_confirmar', 'orq-demo'),
    'No se sabe si tu comentario le llegó a orq-demo. No se volvió a mandar: fijate en su pestaña.')
})

test('commentBody keeps the full text and one line per screenshot path', () => {
  const longText = 'l'.repeat(600) + '\nsegunda línea'
  assert.equal(commentBody(12, longText, ['/tmp/a.png', '/tmp/b.png']),
    'Comentario en el ítem 12, ya cerrado. No es una respuesta ni autoriza nada.\n\n' +
    longText + '\n\nCaptura: /tmp/a.png\nCaptura: /tmp/b.png')
  assert.equal(commentBody(12, '', ['/tmp/solo.png']),
    'Comentario en el ítem 12, ya cerrado. No es una respuesta ni autoriza nada.\n\nCaptura: /tmp/solo.png')
  assert.equal(commentBody(12, 'solo texto', []),
    'Comentario en el ítem 12, ya cerrado. No es una respuesta ni autoriza nada.\n\nsolo texto')
})

test('ownerComments returns only owner comments after cursor and skips bot events and reopened answers', () => {
  const botAck: BotEvent = { id: 'e6', kind: 'commented', actor: 'bot', text: 'ok' }
  const ask2: BotEvent = { id: 'e4', kind: 'commented', actor: 'bot', ask: { prompt: brief.ask, labels: brief.buttons } }
  const answer2: BotEvent = { id: 'e5', kind: 'commented', actor: 'owner', answers: 'e4', text: 'b) Esperar' }
  const c1: BotEvent = { id: 'e7', kind: 'commented', actor: 'owner', rawText: 'primero' }
  const c2: BotEvent = { id: 'e8', kind: 'commented', actor: 'owner', images: ['/tmp/shot.png'] }
  const empty: BotEvent = { id: 'e9', kind: 'commented', actor: 'owner', rawText: '   \n  ' }
  const reopened: BotItem = { ...item, events: [made, published, choice, ask2, answer2, botAck, c1, empty, c2] }
  assert.equal(commentBaseline(reopened), 'e5')
  assert.deepEqual(ownerComments(reopened, 'e5'), [c1, c2])
  assert.deepEqual(ownerComments(reopened, 'e7'), [c2])
  assert.deepEqual(ownerComments(reopened, 'e8'), [])
  // Comment posted before the bot ack on the first watch cycle is still caught.
  const raced: BotItem = { ...item, events: [made, published, choice, c1, botAck] }
  assert.equal(commentBaseline(raced), 'choice_one')
  assert.deepEqual(ownerComments(raced, 'choice_one'), [c1])
  // Loose comment before the owner answered is skipped by baseline.
  const loose: BotEvent = { id: 'e2b', kind: 'commented', actor: 'owner', rawText: 'antes' }
  const withLoose: BotItem = { ...item, events: [made, published, loose, choice, c1] }
  assert.equal(commentBaseline(withLoose), 'choice_one')
  assert.deepEqual(ownerComments(withLoose, 'choice_one'), [c1])
  // A comment made before the first question starts the cursor at the beginning.
  const early: BotEvent = { id: 'e0b', kind: 'commented', actor: 'owner', rawText: 'temprano' }
  const withEarly: BotItem = { ...item, events: [made, early, published, loose, choice] }
  assert.equal(commentBaseline(withEarly), '')
  assert.deepEqual(ownerComments(withEarly, ''), [early, loose])
  // Unknown cursor returns nothing instead of replaying old comments.
  assert.deepEqual(ownerComments(reopened, 'missing_id'), [])
})

// The shape of an item whose text the bot stored in doneMeans: no description, made carries doneMeans.
const madeDone: BotEvent = { id: 'made_one', kind: 'made', actor: 'bot', title: brief.ask, doneMeans: description }
const misplaced = (text: string, events: BotEvent[] = [{ ...madeDone, doneMeans: text }, published, choice]): BotItem =>
  ({ ...item, description: '', doneMeans: text, events })
const applied = { eventId: choice.id, body: choice.text }
const refused = { eventId: choice.id, rejected: 'opcion_invalida' }
const decide = (shown: BotItem) => ownerChoice(shown, question, brief, undefined)

test('recognizes an item by the text it shows, wherever the bot stored it', () => {
  const other = description.replace('msg_one', 'msg_two')
  assert.equal(linkedItem(question.msg_id, [misplaced(description)])?.number, item.number)
  assert.equal(canAnswer(misplaced(description), sent), true)
  assert.deepEqual(dueForward([question], new Map(), [misplaced(description)], legacy), [])
  assert.deepEqual(decide(misplaced(description)), applied)
  // The message line of this question is enough: the rest of the text may differ.
  assert.deepEqual(decide(misplaced('Mensaje original: msg_one\nOtro resumen')), applied)
  assert.equal(canAnswer(misplaced(other), sent), false)
  assert.deepEqual(decide(misplaced(other)), refused)
  // A message id quoted further down does not identify the question.
  assert.equal(canAnswer(misplaced('Resumen\nMensaje original: msg_one'), sent), false)
  // The description wins over doneMeans whenever it has text.
  assert.equal(canAnswer({ ...misplaced(description), description: other }, sent), false)
})

test('an edit by the bot before the answer is judged by the current text; any other edit is rejected', () => {
  const bare = { ...madeDone, doneMeans: undefined }
  const edit: BotEvent = { id: 'edit', kind: 'edited', actor: 'bot', fields: ['description', 'doneMeans'] }
  const shown = (events: BotEvent[], text = description) => ({ ...item, description: text, doneMeans: '', events })
  assert.deepEqual(decide(shown([bare, edit, published, choice])), applied)
  assert.deepEqual(decide(shown([bare, published, edit, choice])), applied)
  assert.deepEqual(decide(shown([bare, edit, published, choice], description.replace('msg_one', 'msg_two'))), refused)
  for (const events of [
    [bare, published, choice, edit],
    [bare, { ...edit, actor: 'owner' }, published, choice],
    [bare, { ...edit, fields: ['title'] }, published, choice]
  ]) assert.deepEqual(decide(shown(events)), refused)
})

test('a cut question or button needs the whole published block in the item text', () => {
  for (const source of [
    { ...question, options: ['a) ' + 'x'.repeat(200), 'b) Esperar'] },
    { ...question, question: 'seguir '.repeat(90).trim() }
  ]) {
    const full = botBrief(source, 'Alpha')
    const events: BotEvent[] = [{ ...madeDone, title: full.title, doneMeans: full.description },
      { ...published, ask: { prompt: full.ask, labels: full.buttons } }, { ...choice, text: 'b) Esperar' }]
    const shows = (text: string) => ownerChoice(misplaced(text, events), source, full, undefined)
    assert.deepEqual(shows(full.description), { eventId: choice.id, body: 'b) Esperar' })
    assert.deepEqual(shows('Mensaje original: msg_one\nResumen'), refused)
    assert.deepEqual(shows('Resumen sin la marca'), refused)
  }
})
