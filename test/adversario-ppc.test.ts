import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { botBrief, canAnswer, couldBelong, cutShort, legacyPublication, matchesItem, matchesPublication, mayBelong } from '../src/bot'
import type { Sent } from '../src/bot'
import { botRelay } from '../src/bot-worker'
import * as fuentes from '../src/fuentes'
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
          result = {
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

// ---------- Fake orca CLI helper for fuentes.readBotItems ----------
function createCliEnv(responses: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adv-ppc-cli-'))
  writeFileSync(join(root, 'responses.json'), JSON.stringify(responses))
  writeFileSync(join(root, 'orca'), `#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv[1:]
if args[:3] == ["bot", "item", "list"]:
    key = "page:" + (args[args.index("--cursor") + 1] if "--cursor" in args else "")
elif args[:3] == ["bot", "item", "show"]:
    key = "item:" + args[3]
else:
    key = " ".join(args[:2])
data = json.loads(pathlib.Path("responses.json").read_text())
resp = data.get(key, {"error": "not_found"})
if "error" in resp:
    print(json.dumps({"id": "00000000-0000-0000-0000-000000000001", "ok": False, "error": {"code": resp["error"], "message": "err"}}))
    sys.exit(1)
print(json.dumps({"id": "00000000-0000-0000-0000-000000000001", "ok": True, "result": resp["result"]}))
`)
  chmodSync(join(root, 'orca'), 0o755)
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(root, tool))
  let lines: string[] = []
  let lastCommandLength = 0
  const orca = {
    host: {
      async call(method: string, args: { command: string; maxLines: number }) {
        if (method === 'terminal.create') {
          lastCommandLength = args.command.length
          assert.ok(args.command.length <= 4096, `command exceeded 4096 chars: ${args.command.length}`)
          const out = execFileSync('/usr/bin/sh', ['-c', args.command], {
            cwd: root, encoding: 'utf8', env: { ...process.env, ...extraEnv, PATH: root }
          })
          lines = out.trimEnd().split('\n')
          return { terminalId: 'term_cli_adv' }
        }
        if (method === 'terminal.read') return { lines: lines.slice(-args.maxLines), truncated: false }
        if (method === 'terminal.close') return { closed: true }
        throw new Error('Unexpected host call: ' + method)
      }
    },
    log: () => {}
  } as unknown as OrcaWorkerApi
  return {
    orca,
    root,
    lastCommandLength: () => lastCommandLength,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

// ============================================================================
// FINDING 1: Whitespace-only description shadows doneMeans with another msg_id
// ============================================================================
test('ADV-1: whitespace-only description must not route msg_other answer to msg_alpha', async () => {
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

test('ADV-1b: itemText/matchesItem unit check for whitespace-only description', () => {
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

// ============================================================================
// FINDING 2: couldBelong ignores made.description naming another question
// ============================================================================
test('ADV-2: item whose made.description names msg_other must not pair with or notify msg_alpha', async () => {
  const q1 = makeQuestion('msg_alpha', { orchestrator: 'orq-uno' })
  const q2 = makeQuestion('msg_other', { orchestrator: 'orq-dos' })
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, {
    description: 'Resumen sin marca',
    madeDescription: botBrief(q2, 'Alpha').description,
    choice: { id: 'c9', text: 'a) Seguir' }
  })
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q1, brief1) },
    items: [item],
    questions: [q1]
  })
  try {
    await h.cycle()
    assert.deepEqual(h.replies, [])
    assert.deepEqual(h.notes, [], 'must not post item_distinto / reopen an item that belongs to msg_other')
  } finally { h.cleanup() }
})

// ============================================================================
// FINDING 3: Partial save in refuse() drops notice and later applies refused answer
// ============================================================================
test('ADV-3: crash between saving mark1 and mark2 in refuse() must not drop the notice or apply c9 later', async () => {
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

// ============================================================================
// FINDING 4: Ambiguous item gets marked recognized once sibling leaves waiting
// ============================================================================
test('ADV-4: item refused as ambiguous stays unlinked when sibling gets its own item', async () => {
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
  const h = createRelayHarness({
    storage: {
      'bot:sent:msg_uno': makeSent(q1, brief1),
      'bot:sent:msg_dos': makeSent(q2, brief2)
    },
    items: [ambig],
    questions: [q1, q2]
  })
  try {
    await h.cycle()
    assert.equal(h.notes.length, 1)
    assert.equal(h.readRecognized().reconocidas.includes('msg_dos'), false)
    const { item: realOne } = makeItem(10, q1, { description: brief1.description })
    h.setItems([ambig, realOne])
    await h.cycle()
    assert.deepEqual(h.replies, [])
    assert.equal(h.readRecognized().reconocidas.includes('msg_dos'), false,
      'msg_dos must not be reported recognized via a done item whose only answer was refused as ambiguous')
  } finally { h.cleanup() }
})

// ============================================================================
// FINDING 5: bot-reconocidas.json keeps deleted or reassigned items
// ============================================================================
test('ADV-5a: open question whose linked item returns not_found leaves bot-reconocidas.json', async () => {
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

test('ADV-5b: open question whose linked item now names msg_other leaves bot-reconocidas.json and unblocks msg_other', async () => {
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

// ============================================================================
// FINDING 6: cutShort bugs (CRLF, fake headers, missing end boundary)
// ============================================================================
test('ADV-6a: cutShort accepts intact item when question had CRLF normalized to LF', () => {
  const q = makeQuestion('msg_crlf', {
    question: 'Primera línea\r\n' + 'detalle largo '.repeat(45).trim()
  })
  const { item, brief } = makeItem(9, q, {
    doneMeans: botBrief(q, 'Alpha').description.replaceAll('\r\n', '\n')
  })
  assert.equal(cutShort(item, brief), false)
})

test('ADV-6b: cutShort rejects truncated free question containing fake "\\nOpciones:\\n"', () => {
  const q = makeQuestion('msg_fake_opts', {
    options: [],
    recommended: null,
    options_text: '',
    question: '¿Aplico?\nOpciones:\n' + 'detalle crítico '.repeat(45).trim()
  })
  const { item, brief } = makeItem(9, q, {
    doneMeans: 'Mensaje original: msg_fake_opts\nResumen corto'
  })
  assert.equal(cutShort(item, brief), true)
})

test('ADV-6c: cutShort does not treat fake "\\nOpciones disponibles: " inside a button question as text-only', () => {
  const q = makeQuestion('msg_fake_text_opts', {
    question: 'El texto decía\nOpciones disponibles: uno / dos\n¿Seguimos?',
    options: ['a) Sí', 'b) No'],
    recommended: 0
  })
  const { item, brief } = makeItem(9, q, {
    doneMeans: 'Mensaje original: msg_fake_text_opts\nResumen sin copiar el bloque'
  })
  assert.equal(cutShort(item, brief), false)
})

test('ADV-6d: cutShort rejects truncated legacy free question containing fake closing notice line', () => {
  const q = makeQuestion('msg_fake_closing', {
    options: [],
    recommended: null,
    options_text: '',
    question: '¿Aplico?\nSi comentás después de cerrado: texto\n' + 'detalle crítico '.repeat(45).trim()
  })
  const { item, brief } = makeItem(9, q, {
    legacy: true,
    doneMeans: 'Mensaje original: msg_fake_closing\nResumen corto'
  })
  assert.equal(cutShort(item, brief), true)
})

test('ADV-6e: cutShort rejects text-only item whose options line has extra trailing choices', () => {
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

// ============================================================================
// FINDING 7: list_items 100-item page overflows 24000-byte frame limit
// ============================================================================
test('ADV-7: bot item list with 100 valid 200-char titles fits inside the terminal frame limit', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    status: 'done',
    title: 'proyecto: ' + 'x'.repeat(190),
    description: 'Mensaje original: msg_' + String(i).padStart(4, '0') + '\nresto',
    doneMeans: '',
    chat: { id: 'chat_home_01' },
    lastEventId: 'evt_' + String(i).padStart(4, '0')
  }))
  const env = createCliEnv({ 'page:': { result: { items } } })
  try {
    const res = await fuentes.readBotItems(env.orca, 'ws', new Set(), 'Supervisor', { all: true, chatId: 'chat_home_01' })
    assert.equal(res.items.length, 100)
  } finally { env.cleanup() }
})

// ============================================================================
// FINDING 8: botRead command is within 102 chars of the 4096-byte terminal limit
// ============================================================================
test('ADV-8: botRead command stays under 4096 chars with a 120-char bot name or quoted name', async () => {
  const env = createCliEnv({ 'page:': { result: { items: [] } } })
  try {
    await fuentes.readBotItems(env.orca, 'ws', new Set(), 'B'.repeat(120), { all: true })
    assert.ok(env.lastCommandLength() <= 4096)
  } finally { env.cleanup() }
})

test('ADV-8b: botRead command stays under 4096 chars with a 120-char TMPDIR', async () => {
  const longTmp = mkdtempSync(join(tmpdir(), 'adv-tmp-' + 'd'.repeat(110) + '-'))
  const prevTmp = process.env.TMPDIR
  const env = createCliEnv({ 'page:': { result: { items: [] } } })
  try {
    process.env.TMPDIR = longTmp
    await fuentes.readBotItems(env.orca, 'ws', new Set(), 'Supervisor', { all: true })
    assert.ok(env.lastCommandLength() <= 4096)
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = prevTmp
    rmSync(longTmp, { recursive: true, force: true })
    env.cleanup()
  }
})

// ============================================================================
// Property / fuzz tests with fixed seed (keeps invariants checked)
// ============================================================================
function rng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('ADV-fuzz: randomized botBrief/cutShort/matchesPublication invariants (seed 20261229)', () => {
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

// ============================================================================
// Solid behaviors we tried to break and could not (kept as coverage)
// ============================================================================
test('ADV-ok: msg_alpha quoted on line 2 does not match when line 1 names msg_other', () => {
  const q1 = makeQuestion('msg_alpha')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, {
    doneMeans: 'Mensaje original: msg_other\nMensaje original: msg_alpha\nPregunta: ¿Seguimos?'
  })
  assert.equal(canAnswer(item, makeSent(q1, brief1)), false)
  assert.equal(couldBelong(item, makeSent(q1, brief1), brief1), false)
  assert.equal(matchesItem(item, brief1), false)
})

test('ADV-ok: same title/buttons in two chats pair independently without cross-delivery', async () => {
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

test('ADV-ok: equal made.at === sent.sentAt fails closed', () => {
  const q1 = makeQuestion('msg_uno')
  const brief1 = botBrief(q1, 'Alpha')
  const { item } = makeItem(9, q1, { doneMeans: 'Resumen', madeAt: baseTime })
  assert.equal(couldBelong(item, makeSent(q1, brief1, { at: baseTime + 5_000, sentAt: baseTime }), brief1), false)
})

test('ADV-ok: crash right after answerQuestion succeeds does not apply answer twice', async () => {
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

test('ADV-ok: edits after answer, by owner, touching title, or missing fields are rejected', () => {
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

// ============================================================================
// FINDING 9: pre-existing tmp file preserves loose mode on bot-reconocidas.json
// ============================================================================
test('ADV-9: bot-reconocidas.json enforces mode 0600 even if tmp file already existed with 0644', async () => {
  const q1 = makeQuestion('msg_alpha')
  const brief1 = botBrief(q1, 'Alpha')
  const h = createRelayHarness({
    storage: { 'bot:sent:msg_alpha': makeSent(q1, brief1, { item: 9, state: 'enviado' }) },
    items: [makeItem(9, q1, { doneMeans: brief1.description }).item],
    questions: [q1]
  })
  try {
    const tmp = join(h.stateDir, `bot-reconocidas.json.${process.pid}.tmp`)
    writeFileSync(tmp, 'stale', { mode: 0o644 })
    await h.cycle()
    assert.equal(statSync(join(h.stateDir, 'bot-reconocidas.json')).mode & 0o777, 0o600,
      'bot-reconocidas.json keeps mode 0600 even if tmp already existed with 0644')
  } finally { h.cleanup() }
})
