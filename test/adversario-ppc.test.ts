import './isolated-orca.fixture.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { botBrief, canAnswer, couldBelong, cutShort, legacyPublication, matchesItem, matchesPublication, mayBelong } from '../src/bot'
import type { Sent } from '../src/bot'
import { botRelay } from '../src/bot-worker'
import type { BotEvent, BotItem, Question } from '../src/protocol'

const activationA = 'a'.repeat(32)
const baseTime = 1_798_500_000_000

function makeQuestion(id: string, overrides: Partial<Question> = {}): Question {
  return {
    msg_id: id,
    orchestrator: 'orq-uno',
    created_at: new Date(baseTime - 60_000).toISOString(),
    question: '¿Seguimos?',
    summary: 'Resumen breve.',
    options: ['a) Seguir', 'b) Esperar'],
    options_text: '',
    recommended: 0,
    context: '',
    terminal: 'term_uno',
    ...overrides
  }
}

function makeItem(number: number, q: Question, opts: {
  chatId?: string
  status?: string
  title?: string
  description?: string
  doneMeans?: string
  madeAt?: number
  madeDescription?: string
  madeDoneMeans?: string
  events?: BotEvent[]
  choice?: { id: string; text: string }
  project?: string
  legacy?: boolean
} = {}): { item: BotItem; brief: ReturnType<typeof botBrief> } {
  const project = opts.project ?? 'Alpha'
  const brief = opts.legacy
    ? { ...legacyPublication(q, project), title: legacyPublication(q, project).ask, body: '' }
    : botBrief(q, project)
  const title = opts.title ?? brief.title
  const ask: BotEvent = { id: 'ask_' + number, kind: 'commented', actor: 'bot', ask: { prompt: brief.ask, labels: brief.buttons } }
  const made: BotEvent = {
    id: 'made_' + number,
    kind: 'made',
    actor: 'bot',
    title,
    at: opts.madeAt ?? baseTime + 1_000,
    ...(opts.madeDescription !== undefined && { description: opts.madeDescription }),
    ...(opts.madeDoneMeans !== undefined && { doneMeans: opts.madeDoneMeans })
  }
  const events: BotEvent[] = opts.events ?? [
    made,
    ask,
    ...(opts.choice ? [{ id: opts.choice.id, kind: 'commented', actor: 'owner', answers: ask.id, text: opts.choice.text }] : [])
  ]
  return {
    brief,
    item: {
      number,
      status: opts.status ?? (opts.choice ? 'done' : 'needs_you'),
      chatId: opts.chatId ?? 'home',
      title,
      description: opts.description ?? '',
      doneMeans: opts.doneMeans ?? '',
      events
    }
  }
}

function makeSent(q: Question, brief: ReturnType<typeof botBrief>, overrides: Partial<Sent> = {}): Sent {
  return {
    msgId: q.msg_id,
    activation: activationA,
    project: 'alpha',
    chatId: 'home',
    publication: { ask: brief.ask, buttons: brief.buttons, description: brief.description, title: brief.title },
    orchestrator: q.orchestrator,
    at: baseTime,
    trigger: 'canal',
    state: 'envio_sin_confirmar',
    ...overrides
  }
}

function createRelayHarness(opts: {
  storage?: Record<string, JsonValue>
  items?: BotItem[]
  missing?: number[]
  failedItems?: number[]
  failedChats?: string[]
  questions?: Question[]
  closed?: Record<string, { reason: 'answered' | 'replaced'; answers: string[]; origin?: 'other' | 'tab' }>
  botActive?: boolean
  activation?: string
  onStorageSet?: (key: string, value: JsonValue) => void
  onNote?: (itemNumber: number, args: string[]) => 'ok' | 'reject' | 'timeout'
  onAnswer?: (msgId: string, body: string | undefined) => 'ok' | 'throw_after' | 'throw_before'
}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'adv-ppc-state-'))
  const activacion = opts.activation ?? activationA
  const active = opts.botActive ?? true
  writeFileSync(join(stateDir, 'canales.json'), JSON.stringify({
    version: 2,
    activos: active ? { bot: { id: activacion, desde_ms: 0, anteriores: 'no', por: 'menu' } } : {}
  }))
  const storage = new Map<string, JsonValue>(Object.entries(structuredClone(opts.storage ?? {})))
  let currentItems = opts.items ?? []
  let currentMissing = opts.missing ?? []
  let currentFailed = opts.failedItems ?? []
  let currentQuestions = opts.questions ?? []
  const replies: Array<[string, string | undefined]> = []
  const notes: Array<[string, string[]]> = []
  const logs: string[] = []
  const sends: string[][] = []
  let lines: string[] = []
  const host = {
    async call(method: string, data: Record<string, unknown>) {
      if (method === 'storage.keys') return { keys: [...storage.keys()] }
      if (method === 'storage.get') return { value: structuredClone(storage.get(String(data.key)) ?? null) }
      if (method === 'storage.set') {
        const key = String(data.key)
        const value = structuredClone(data.value as JsonValue)
        opts.onStorageSet?.(key, value)
        storage.set(key, value)
        return {}
      }
      if (method === 'storage.delete') {
        storage.delete(String(data.key))
        return {}
      }
      if (method === 'terminal.create') {
        const command = String(data.command)
        const marker = command.match(/SUPERVISAR_BOT_[a-f0-9]+/)![0]
        const reqPath = command.match(/[^' ]+\/request\.json/)![0]
        const params = JSON.parse(readFileSync(reqPath, 'utf8'))
        let result: unknown
        if (command.includes('orca bot chats')) {
          result = { value: { id: 'home', lastActivityAt: baseTime - 600_000 } }
        } else if (command.includes('orca bot list')) {
          result = { value: false }
        } else if (command.includes('orca bot item list')) {
          const filtered = params?.chatId ? currentItems.filter(item => item.chatId === params.chatId) : currentItems
          result = opts.failedChats?.includes(params?.chatId) ? { error: 'orca_command_failed' } : {
            value: {
              items: filtered.map(item => ({
                number: item.number,
                status: item.status,
                chatId: item.chatId,
                title: item.title,
                description: item.description.split(/\r\n?|\n/, 1)[0],
                doneMeans: item.doneMeans.split(/\r\n?|\n/, 1)[0],
                lastEventId: item.lastEventId,
                events: []
              })),
              missing: []
            }
          }
        } else if (command.includes('orca bot item show')) {
          const numbers = params as number[]
          if (numbers.some(n => currentFailed.includes(n))) {
            result = { error: 'orca_command_failed' }
          } else {
            result = {
              value: {
                items: currentItems.filter(item => numbers.includes(item.number)),
                missing: numbers.filter(n => currentMissing.includes(n) || !currentItems.some(item => item.number === n))
              }
            }
          }
        } else if (command.includes('orca orchestration send')) {
          const args = params as string[]
          sends.push(args)
          if (args[0] === '--item') {
            notes.push([args[1], args])
            const mode = opts.onNote?.(Number(args[1]), args) ?? 'ok'
            result = mode === 'reject' ? { error: 'orca_command_failed' }
              : mode === 'timeout' ? { error: 'orca_timeout' }
                : { value: {} }
          } else {
            result = { value: {} }
          }
        } else if (command.includes('orca orchestration dispatch')) {
          result = { value: 'dispatch:ctx_adv_1' }
        } else {
          throw new Error('Unexpected bot command: ' + command)
        }
        lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(result)).toString('base64'),
          marker + '_0_END 0', marker + '_END 0']
        return { terminalId: 'term_adv_bot' }
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close') return { closed: true }
      throw new Error('Unexpected host call: ' + method)
    }
  }
  const api = { host, log: (line: string) => logs.push(line) } as unknown as OrcaWorkerApi
  const relay = botRelay(
    api,
    new Set(),
    async (_project, msgId, _action, body) => {
      const mode = opts.onAnswer?.(msgId, body) ?? 'ok'
      if (mode === 'throw_before') throw Object.assign(new Error('preflight'), { answerAttempted: false })
      replies.push([msgId, body])
      if (mode === 'throw_after') throw new Error('uncertain')
      return { ok: true }
    },
    async (_project, msgId) => ({
      report: { questions: currentQuestions.filter(q => q.msg_id === msgId), conflicts: [], caidos: [], suspendidos: [] },
      closedQuestion: opts.closed?.[msgId],
      workspaceId: 'local-folder',
      projectPath: '/alpha'
    }),
    new Set(),
    stateDir
  )
  const cycle = (retry?: string) => relay.refresh({
    view: {
      projects: [{ id: 'alpha', name: 'Alpha', questions: currentQuestions, conflicts: [], caidos: [], suspendidos: [] }],
      incomplete: false,
      complete: true
    },
    settings: {},
    workspaceId: 'local-folder',
    unreadable: new Set<string>(),
    watched: [],
    projects: [],
    mail: [],
    complete: true
  }, 'adv-cycle', retry)
  const readRecognized = () => {
    const file = join(stateDir, 'bot-reconocidas.json')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
  }
  return {
    stateDir, storage, replies, notes, logs, sends, cycle, readRecognized,
    setItems: (items: BotItem[]) => { currentItems = items },
    setMissing: (missing: number[]) => { currentMissing = missing },
    setFailed: (failed: number[]) => { currentFailed = failed },
    setQuestions: (questions: Question[]) => { currentQuestions = questions },
    cleanup: () => rmSync(stateDir, { recursive: true, force: true })
  }
}

test('whitespace-only description does not route another question answer', async () => {
  const q1 = makeQuestion('msg_alpha', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_other', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const otherText = botBrief(q2, 'Alpha').description
  const { item } = makeItem(9, q2, {
    description: ' ',
    doneMeans: otherText,
    madeDescription: ' ',
    madeDoneMeans: otherText,
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q1, brief1) },
    items: [item],
    questions: [q1]
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies, [], 'answer on msg_other item must never reach msg_alpha')
  } finally { h.cleanup() }
})

test('itemText and matchesItem ignore whitespace-only description', () => {
  const q1 = makeQuestion('msg_alpha', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_other', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const otherText = botBrief(q2, 'Alpha').description
  const { item } = makeItem(9, q2, {
    description: ' ',
    doneMeans: otherText,
    madeDescription: ' ',
    madeDoneMeans: otherText,
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  assert.equal(mayBelong(item, makeSent(q1, brief1), brief1), false)
  assert.equal(couldBelong(item, makeSent(q1, brief1), brief1), false)
  assert.equal(matchesItem(item, brief1), false)
})

test('partial save crash in refuse still delivers the notice and blocks the answer', async () => {
  const q1 = makeQuestion('msg_uno', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_dos', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const brief2 = botBrief(q2, 'Alpha')
  const { item: ambig } = makeItem(9, q1, {
    description: '',
    doneMeans: 'Resumen sin marca',
    madeDoneMeans: 'Resumen sin marca',
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  let failSecondSave = true
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, brief1),
      'bot:sent:msg_dos': makeSent(q2, brief2)
    },
    items: [ambig],
    questions: [q1, q2],
    onStorageSet: (key, value) => {
      if (failSecondSave && key === 'bot:sent:msg_dos' && typeof value === 'object' && value && 'refused' in value) {
        failSecondSave = false
        throw new Error('simulated crash mid-refuse')
      }
    }
  })
  try {
    await h.cycle()
    await h.cycle()
    const notesAfterCrash = h.notes.length
    // Later msg_uno gets its own real item with Mensaje original: msg_uno.
    const { item: realOne } = makeItem(10, q1, { description: brief1.description })
    h.setItems([ambig, realOne])
    await h.cycle()
    assert.deepEqual(
      { notes: notesAfterCrash, replies: h.replies },
      { notes: 1, replies: [] },
      'after partial save crash in refuse(), notice must still be delivered and c9 must not apply to msg_dos'
    )
  } finally { h.cleanup() }
})

test('open question whose linked item is missing leaves bot-reconocidas.json', async () => {
  const q1 = makeQuestion('msg_alpha')
  const brief1 = botBrief(q1, 'Alpha')
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q1, brief1, { item: 9, state: 'enviado' }) },
    items: [],
    missing: [9],
    questions: [q1]
  })
  try {
    await h.cycle()
    assert.equal(h.readRecognized().reconocidas.includes('msg_alpha'), false,
      'deleted item (not_found) must not keep msg_alpha recognized in bot-reconocidas.json')
  } finally { h.cleanup() }
})

test('open question whose linked item names another question leaves bot-reconocidas.json and unblocks the other', async () => {
  const q1 = makeQuestion('msg_alpha', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_other', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const brief2 = botBrief(q2, 'Alpha')
  const { item: reassigned } = makeItem(9, q2, {
    description: brief2.description,
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_alpha': makeSent(q1, brief1, { item: 9, state: 'enviado' }),
      'bot:sent:msg_other': makeSent(q2, brief2)
    },
    items: [reassigned],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    assert.equal(h.readRecognized().reconocidas.includes('msg_alpha'), false,
      'msg_alpha must not stay recognized on an item that names msg_other')
    assert.deepEqual(h.replies, [['msg_other', 'a) Seguir']],
      'msg_other must not be deadlocked by msg_alpha still holding item 9')
  } finally { h.cleanup() }
})

test('answered open question keeps its linked item and sends no note when the item names another question', async () => {
  const q1 = makeQuestion('msg_alpha', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_other', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const brief2 = botBrief(q2, 'Alpha')
  const { item: reassigned } = makeItem(9, q2, {
    description: brief2.description,
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_alpha': makeSent(q1, brief1, { item: 9, state: 'enviado', answer: 'respondida', choiceEventId: 'c9' }),
      'bot:sent:msg_other': makeSent(q2, brief2)
    },
    items: [reassigned],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    assert.equal((h.storage.get('bot:sent:msg_alpha') as Sent).item, 9)
    assert.equal(h.readRecognized().reconocidas.includes('msg_alpha'), true)
    assert.deepEqual(h.notes, [])
    assert.deepEqual(h.replies, [])
  } finally { h.cleanup() }
})

test('cutShort accepts an intact item when the question had CRLF normalized to LF', () => {
  const q = makeQuestion('msg_crlf', {
    question: 'Primera línea\r\n' + 'detalle largo '.repeat(45).trim()
  })
  const { item, brief } = makeItem(9, q, {
    doneMeans: botBrief(q, 'Alpha').description.replaceAll('\r\n', '\n')
  })
  assert.equal(cutShort(item, brief), false)
})

test('cutShort rejects a text-only item whose options line has extra trailing choices', () => {
  const q = makeQuestion('msg_prefix_opts', {
    options: [],
    recommended: null,
    options_text: 'a / b'
  })
  const { item, brief } = makeItem(9, q, {
    doneMeans: botBrief(q, 'Alpha').description.replace('Opciones disponibles: a / b', 'Opciones disponibles: a / b / c')
  })
  assert.equal(cutShort(item, brief), true)
})

function rng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('randomized botBrief/cutShort/matchesPublication invariants (seed 20261229)', () => {
  const next = rng(20261229)
  const pick = <T>(arr: readonly T[]) => arr[Math.floor(next() * arr.length)]
  const fragments = [
    '¿Seguimos?', 'con calma', 'texto largo '.repeat(12), 'línea1\nlínea2', 'línea1\r\nlínea2',
    'a | b', 'Opciones:\nfake', 'Opciones disponibles: x', 'Pregunta: fake',
    'Si comentás después de cerrado: fake', '(reemplaza a msg_prev)', 'palabra '.repeat(55)
  ]
  const optFragments = ['sí', 'no', 'a | b', 'x'.repeat(160), 'opción\nmultilínea', 'primera\r\nsegunda']
  let intactAccepted = 0
  let wrongMsgRejected = 0
  const failures: string[] = []
  for (let i = 0; i < 400; i++) {
    const numOpts = Math.floor(next() * 4)
    const options = Array.from({ length: numOpts }, (_, k) => `${String.fromCharCode(97 + k)}) ${pick(optFragments)}`)
    const options_text = numOpts === 0 && next() < 0.5 ? `${pick(['rojo', 'a'])} / ${pick(['verde', 'b'])}` : ''
    const q = makeQuestion(`msg_f${i}`, {
      question: [pick(fragments), ...(next() < 0.4 ? [pick(fragments)] : [])].join('\n'),
      options,
      options_text,
      recommended: numOpts > 0 ? 0 : null
    })
    const brief = botBrief(q, 'Alpha')
    const field: 'description' | 'doneMeans' = next() < 0.5 ? 'description' : 'doneMeans'
    const normalized = brief.description.replaceAll('\r\n', '\n')
    const shown: BotItem = {
      number: i + 1, status: 'done', chatId: 'home', title: brief.title,
      description: field === 'description' ? normalized : '',
      doneMeans: field === 'doneMeans' ? normalized : '',
      events: [
        { id: 'm', kind: 'made', actor: 'bot', title: brief.title, [field]: normalized, at: baseTime + 10 },
        { id: 'a', kind: 'commented', actor: 'bot', ask: { prompt: brief.ask, labels: brief.buttons } },
        { id: 'c', kind: 'commented', actor: 'owner', answers: 'a', text: 'ok' }
      ]
    }
    if (!matchesPublication(shown, brief)) {
      failures.push(`case ${i}: intact normalized item rejected (field=${field}, numOpts=${numOpts}, hasCRLF=${brief.description.includes('\r\n')})`)
    } else {
      intactAccepted++
    }
    // Wrong msg_id in line 1 must never match.
    const wrong = normalized.replace(`Mensaje original: msg_f${i}`, `Mensaje original: msg_other${i}`)
    const wrongItem: BotItem = {
      ...shown,
      description: field === 'description' ? wrong : '',
      doneMeans: field === 'doneMeans' ? wrong : '',
      events: [{ id: 'm', kind: 'made', actor: 'bot', title: brief.title, [field]: wrong, at: baseTime + 10 }, ...shown.events.slice(1)]
    }
    if (matchesPublication(wrongItem, brief) || couldBelong(wrongItem, makeSent(q, brief), brief)) {
      failures.push(`case ${i}: wrong msg_id accepted`)
    } else {
      wrongMsgRejected++
    }
  }
  assert.equal(failures.length, 0, `${failures.length} fuzz failures (first 5):\n` + failures.slice(0, 5).join('\n'))
  assert.ok(intactAccepted > 0 && wrongMsgRejected > 0)
})

test('msg_alpha quoted on line 2 does not match when line 1 names msg_other', () => {
  const q1 = makeQuestion('msg_alpha')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, {
    doneMeans: 'Mensaje original: msg_other\nMensaje original: msg_alpha\nPregunta: ¿Seguimos?'
  })
  assert.equal(canAnswer(item, makeSent(q1, brief1)), false)
  assert.equal(couldBelong(item, makeSent(q1, brief1), brief1), false)
  assert.equal(matchesItem(item, brief1), false)
})

test('same title and buttons in two chats pair independently without cross-delivery', async () => {
  const q1 = makeQuestion('msg_uno', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_dos', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const brief2 = botBrief(q2, 'Alpha')
  const { item: i1 } = makeItem(9, q1, { chatId: 'chat_a', doneMeans: 'Resumen A', madeDoneMeans: 'Resumen A', choice: { id: 'c1', text: 'a) Seguir' } })
  const { item: i2 } = makeItem(10, q2, { chatId: 'chat_b', doneMeans: 'Resumen B', madeDoneMeans: 'Resumen B', choice: { id: 'c2', text: 'b) Esperar' } })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, brief1, { chatId: 'chat_a' }),
      'bot:sent:msg_dos': makeSent(q2, brief2, { chatId: 'chat_b' })
    },
    items: [i1, i2],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies.sort(), [['msg_dos', 'b) Esperar'], ['msg_uno', 'a) Seguir']])
  } finally { h.cleanup() }
})

test('equal made.at === sent.sentAt fails closed', () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, { doneMeans: 'Resumen', madeAt: baseTime })
  assert.equal(couldBelong(item, makeSent(q1, brief1, { at: baseTime + 5_000, sentAt: baseTime }), brief1), false)
})

test('crash right after answerQuestion succeeds does not apply answer twice', async () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, { doneMeans: brief1.description, madeDoneMeans: brief1.description, choice: { id: 'c1', text: 'a) Seguir' } })
  let crashSave = true
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_uno': makeSent(q1, brief1) },
    items: [item],
    questions: [q1],
    onStorageSet: (key, value) => {
      if (crashSave && key === 'bot:sent:msg_uno' && typeof value === 'object' && value && (value as Sent).answer === 'respondida') {
        crashSave = false
        throw new Error('simulated crash after reply')
      }
    }
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies, [['msg_uno', 'a) Seguir']])
    await h.cycle()
    assert.deepEqual(h.replies, [['msg_uno', 'a) Seguir']], 'must not resend after crash')
  } finally { h.cleanup() }
})

test('edits after answer, by owner, touching title, or missing fields are rejected', () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const made: BotEvent = { id: 'm', kind: 'made', actor: 'bot', title: brief1.title, doneMeans: brief1.description }
  const ask: BotEvent = { id: 'a', kind: 'commented', actor: 'bot', ask: { prompt: brief1.ask, labels: brief1.buttons } }
  const ans: BotEvent = { id: 'c', kind: 'commented', actor: 'owner', answers: 'a', text: 'a) Seguir' }
  for (const bad of [
    [made, ask, ans, { id: 'e', kind: 'edited', actor: 'bot', fields: ['doneMeans'] }],
    [made, { id: 'e', kind: 'edited', actor: 'owner', fields: ['doneMeans'] }, ask, ans],
    [made, { id: 'e', kind: 'edited', actor: 'bot', fields: ['title'] }, ask, ans],
    [made, { id: 'e', kind: 'edited', actor: 'bot' }, ask, ans]
  ] as BotEvent[][]) {
    const { item } = makeItem(9, q1, { doneMeans: brief1.description, events: bad })
    assert.equal(matchesItem(item, brief1), false)
  }
})

test('matchesItem rejects an edited event without fields before the answer', () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const made: BotEvent = { id: 'm', kind: 'made', actor: 'bot', title: brief1.title, doneMeans: brief1.description }
  const edited: BotEvent = { id: 'e', kind: 'edited', actor: 'bot' }
  const ask: BotEvent = { id: 'a', kind: 'commented', actor: 'bot', ask: { prompt: brief1.ask, labels: brief1.buttons } }
  const ans: BotEvent = { id: 'c', kind: 'commented', actor: 'owner', answers: 'a', text: 'a) Seguir' }
  const { item } = makeItem(9, q1, { doneMeans: brief1.description, events: [made, edited, ask, ans] })
  assert.equal(matchesItem(item, brief1), false)
})

test('couldBelong compares made.at against sent.sentAt rather than sent.at', () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, { doneMeans: 'Resumen sin marca', madeAt: baseTime + 5_000 })
  const sent = makeSent(q1, brief1, { at: baseTime, sentAt: baseTime + 10_000 })
  assert.equal(couldBelong(item, sent, brief1), false)
})

test('refuse rolls back refused marks when the notice is not delivered', async () => {
  const q1 = makeQuestion('msg_uno', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_dos', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const brief2 = botBrief(q2, 'Alpha')
  const { item: ambig } = makeItem(9, q1, {
    doneMeans: 'Resumen sin marca',
    madeDoneMeans: 'Resumen sin marca',
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  let rejectOnce = true
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, brief1),
      'bot:sent:msg_dos': makeSent(q2, brief2)
    },
    items: [ambig],
    questions: [q1, q2],
    onNote: () => {
      if (!rejectOnce) return 'ok'
      rejectOnce = false
      return 'reject'
    }
  })
  try {
    await h.cycle()
    assert.equal(h.notes.length, 1)
    assert.equal((h.storage.get('bot:sent:msg_uno') as Sent).refused, undefined)
    assert.equal((h.storage.get('bot:sent:msg_dos') as Sent).refused, undefined)
    await h.cycle()
    assert.equal(h.notes.length, 2)
    assert.deepEqual((h.storage.get('bot:sent:msg_uno') as Sent).refused, ['c9'])
    assert.deepEqual((h.storage.get('bot:sent:msg_dos') as Sent).refused, ['c9'])
  } finally { h.cleanup() }
})

test('possibleMarks does not pair an item when another candidate failed to read', async () => {
  const q1 = makeQuestion('msg_uno', { orchestrator: 'orq-uno' })
  const brief1 = botBrief(q1, 'Alpha')
  const { item: readable } = makeItem(9, q1, {
    doneMeans: 'Resumen sin marca',
    madeDoneMeans: 'Resumen sin marca',
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  const { item: unreadable } = makeItem(10, q1, {
    doneMeans: 'Resumen sin marca',
    madeDoneMeans: 'Resumen sin marca'
  })
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_uno': makeSent(q1, brief1) },
    items: [readable, unreadable],
    failedItems: [10],
    questions: [q1]
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies, [])
  } finally { h.cleanup() }
})

const unmarked = 'Resumen sin marca'
const changedButtons = (q: Question) => makeQuestion(q.msg_id, { options: ['a) Otra', 'b) Distinta'] })

test('an unmarked item that asks again with other buttons gets one note and stops being recognized', async () => {
  const q = makeQuestion('msg_alpha')
  const { item } = makeItem(9, changedButtons(q), { doneMeans: unmarked, choice: { id: 'c9', text: 'a) Otra' } })
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q, botBrief(q, 'Alpha'), { item: 9, state: 'enviado' }) },
    items: [item],
    questions: [q]
  })
  try {
    await h.cycle()
    await h.cycle()
    assert.deepEqual(h.replies, [])
    assert.equal(h.notes.length, 1)
    assert.equal(h.readRecognized().reconocidas.includes('msg_alpha'), false)
  } finally { h.cleanup() }
})

test('an answered question keeps its unmarked item even if the buttons changed', async () => {
  const q = makeQuestion('msg_alpha')
  const { item } = makeItem(9, changedButtons(q), { doneMeans: unmarked, choice: { id: 'c9', text: 'a) Otra' } })
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q, botBrief(q, 'Alpha'), { item: 9, state: 'enviado', answer: 'respondida', choiceEventId: 'c9' }) },
    items: [item],
    questions: [q]
  })
  try {
    await h.cycle()
    assert.equal((h.storage.get('bot:sent:msg_alpha') as Sent).item, 9)
    assert.deepEqual(h.notes, [])
  } finally { h.cleanup() }
})

test('a failed item read in another chat does not stop pairing', async () => {
  const q1 = makeQuestion('msg_uno')
  const q2 = makeQuestion('msg_dos', { question: '¿Otra cosa?', summary: 'Otro resumen.' })
  const { item: mine } = makeItem(9, q1, { doneMeans: unmarked, choice: { id: 'c9', text: 'a) Seguir' } })
  const { item: theirs } = makeItem(10, q2, { chatId: 'other', doneMeans: unmarked })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, botBrief(q1, 'Alpha')),
      'bot:sent:msg_dos': makeSent(q2, botBrief(q2, 'Alpha'), { chatId: 'other' })
    },
    items: [mine, theirs],
    failedItems: [10],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies, [['msg_uno', 'a) Seguir']])
  } finally { h.cleanup() }
})

test('a failed item list in another chat does not stop pairing', async () => {
  const q1 = makeQuestion('msg_uno')
  const q2 = makeQuestion('msg_dos', { question: '¿Otra cosa?', summary: 'Otro resumen.' })
  const { item: mine } = makeItem(9, q1, { doneMeans: unmarked, choice: { id: 'c9', text: 'a) Seguir' } })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, botBrief(q1, 'Alpha')),
      'bot:sent:msg_dos': makeSent(q2, botBrief(q2, 'Alpha'), { chatId: 'other' })
    },
    items: [mine],
    failedChats: ['other'],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    await h.cycle()
    assert.deepEqual(h.replies, [['msg_uno', 'a) Seguir']])
  } finally { h.cleanup() }
})

test('a comment note names the asker read from doneMeans', async () => {
  const q = makeQuestion('msg_alpha', { orchestrator: 'orq-texto' })
  const brief = botBrief(q, 'Alpha')
  const { item } = makeItem(9, q, { status: 'done', doneMeans: brief.description })
  item.events.push({ id: 'com_9', kind: 'commented', actor: 'owner', text: 'Gracias', rawText: 'Gracias' })
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_alpha': makeSent(q, brief, { item: 9, state: 'enviado', orchestrator: undefined, answer: 'respondida',
        closedAt: Date.now(), commentAt: Date.now(), commentEventId: 'ask_9' })
    },
    items: [item],
    questions: []
  })
  try {
    await h.cycle()
    assert.equal(h.notes.length, 1)
    assert.ok(h.notes[0]![1].join(' ').includes('orq-texto'), h.notes[0]![1].join(' '))
  } finally { h.cleanup() }
})

test('an unmarked item linked before it was answered still replies once after a restart', async () => {
  const q = makeQuestion('msg_alpha')
  const storage = { 'bot:sent:msg_alpha': makeSent(q, botBrief(q, 'Alpha')) }
  const { item: open } = makeItem(9, q, { doneMeans: unmarked })
  const first = createRelayHarness({ storage, items: [open], questions: [q] })
  let linked: Record<string, JsonValue>
  try {
    await first.cycle()
    assert.deepEqual(first.replies, [])
    linked = Object.fromEntries(first.storage)
    assert.equal((linked['bot:sent:msg_alpha'] as Sent).item, 9)
  } finally { first.cleanup() }
  const { item: chosen } = makeItem(9, q, { doneMeans: unmarked, choice: { id: 'c9', text: 'a) Seguir' } })
  const second = createRelayHarness({ storage: linked, items: [chosen], questions: [q] })
  try {
    await second.cycle()
    await second.cycle()
    assert.deepEqual(second.replies, [['msg_alpha', 'a) Seguir']])
  } finally { second.cleanup() }
})

test('a retry keeps the time of the first send', async () => {
  const q = makeQuestion('msg_alpha')
  const firstAt = Date.now() - 60_000
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_alpha': makeSent(q, botBrief(q, 'Alpha'), { at: firstAt }),
      'bot:chat': { id: 'home', count: 1 }
    },
    questions: [q]
  })
  try {
    await h.cycle(q.msg_id)
    assert.ok((h.storage.get('bot:sent:msg_alpha') as Sent).at > firstAt, 'the retry must have sent again')
    const { item } = makeItem(9, q, { doneMeans: unmarked, madeAt: firstAt + 30_000, choice: { id: 'c9', text: 'a) Seguir' } })
    h.setItems([item])
    await h.cycle()
    assert.deepEqual(h.replies, [['msg_alpha', 'a) Seguir']])
  } finally { h.cleanup() }
})
