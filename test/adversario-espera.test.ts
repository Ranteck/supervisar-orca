import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { botBrief, relayChat } from '../src/bot'
import { botRelay } from '../src/bot-worker'
import type { Question } from '../src/protocol'

const alpha = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8')).alpha
const question: Question = { ...alpha.questions[0], terminal: null }
const previous = { ...question, msg_id: 'msg_old3' }
const full = { id: 'home', count: 12 }
const held = { msgId: question.msg_id, state: 'retenida' }
const idle = { state: 'settled', at: 1 }
const busy = { state: 'open' }

// Run the embedded reader with only the fixture CLI on PATH, including the second Home read.
function fixture() {
  const root = mkdtempSync(join(process.env.HOME!, 'espera-'))
  const channel = (name: string) => writeFileSync(join(root, 'canal'), name + '\n')
  channel('bot')
  for (const name of ['python3', 'sh']) symlinkSync('/usr/bin/' + name, join(root, name))
  writeFileSync(join(root, 'orca'), `#!/usr/bin/python3
import json, pathlib, sys
args = sys.argv[1:]
data = json.loads(pathlib.Path("response").read_text())
result = data["result"]
if "--after" in args:
    result = {"events": []}
print(json.dumps(dict(ok=data["ok"], result=result)))
`, { mode: 0o755 })
  const storage: Record<string, JsonValue> = { 'bot:chat': full }
  const calls: string[] = []
  const env = {
    id: 'home', turn: idle as unknown, activity: Date.now(), reads: 0, paused: false,
    beforeRead: (_n: number) => {}, questions: [question], notices: [] as string[], sends: [] as string[],
    items: [] as { number: number; chat: { id: string }; status: string; description: string }[],
    // A restart invalidates unread handoffs, even when no turn has opened yet.
    unread: [] as string[], lost: [] as string[]
  }
  let lines: string[] = []
  const host = {
    async call(method: string, data: { command: string; key: string; value: JsonValue }) {
      if (method === 'storage.keys') return { keys: Object.keys(storage) }
      if (method === 'storage.get') return { value: storage[data.key] ?? null }
      if (method === 'storage.set') storage[data.key] = structuredClone(data.value)
      if (method === 'storage.delete') delete storage[data.key]
      if (method === 'terminal.create') {
        const command = data.command
        const path = command.match(/[^' ]+\/request\.json/)![0]
        const args = JSON.parse(readFileSync(path, 'utf8'))
        let result: unknown = {}
        let ok = true
        if (command.includes('orca bot chats')) {
          env.beforeRead(++env.reads)
          result = { chats: [{ id: env.id, home: true, homeOf: 'owner', closed: false,
            lastActivityAt: env.activity, lastTurn: env.turn }] }
        } else if (command.includes('orca bot new-chat')) {
          calls.push('restart')
          env.lost.push(...env.unread.splice(0))
          env.id = 'fresh'
        } else if (command.includes('orca bot list')) {
          result = { bots: [{ name: 'Supervisor', paused: env.paused }] }
        } else if (command.includes('orca bot item list')) {
          result = { items: env.items }
        } else if (command.includes('orca bot item show')) {
          const item = env.items.find(row => row.number === args[0])!
          const brief = botBrief(env.questions.find(q => q.msg_id === 'msg_old' + item.number)!, 'alpha')
          result = { item, events: [
            { id: 'made', kind: 'made', actor: { kind: 'bot' }, data: { title: brief.title, description: brief.description } },
            { id: 'ask', kind: 'commented', actor: { kind: 'bot' },
              data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } }
          ] }
        } else if (command.includes('orca orchestration dispatch')) {
          result = { runId: 'run_fake', taskId: 'task_fake', dispatch: { id: 'ctx_fake' } }
        } else if (command.includes('orca orchestration send')) {
          calls.push(args[0] + ':' + args[1])
          if (args[0] === '--item') {
            const outcome = env.notices.shift()
            ok = outcome !== 'rejected'
            if (ok) env.unread.push(args[3])
            if (outcome === 'timeout') throw new Error('unconfirmed')
          } else if (args[0] === '--chat' && env.sends.length) {
            const outcome = env.sends.shift()
            ok = outcome !== 'rejected'
            if (outcome === 'timeout') throw new Error('unconfirmed')
          }
        } else throw new Error('unexpected terminal')
        writeFileSync(join(root, 'response'), JSON.stringify({ ok, result }))
        lines = execFileSync('/usr/bin/sh', ['-c', command], {
          cwd: root, env: { PATH: root, HOME: root }, encoding: 'utf8'
        }).trimEnd().split('\n')
        return { terminalId: 'term_fake' }
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close' || method.startsWith('storage.')) return {}
      throw new Error(method)
    }
  }
  function notice(number = 9, kind = 'answer') {
    const q = { ...previous, msg_id: 'msg_old' + number }
    const { body, ...publication } = botBrief(q, 'alpha')
    env.questions.push(q)
    env.items.push({ number, chat: { id: 'home' }, status: kind === 'comment' ? 'canceled' : 'needs_you', description: publication.description })
    storage['bot:sent:' + q.msg_id] = { msgId: q.msg_id, project: 'alpha', chatId: 'home', trigger: 'umbral',
      at: Date.now(), state: 'enviado', item: number, publication, ...(kind === 'comment' ? { commentAt: Date.now(), commentState: 'enviando', commentEventId: 'ask' }
        : kind === 'link' ? {} : { answer: 'rechazada', reason: 'fallo_envio' }) }
    if (kind === 'link') q.terminal = 'term_new'
  }
  const api = { host, log: () => {} } as unknown as OrcaWorkerApi
  const relay = botRelay(api, new Set(), async () => { throw new Error('unexpected answer') },
    async () => ({ report: { questions: env.questions, conflicts: [], caidos: [], suspendidos: [] },
      workspaceId: 'ws', projectPath: '/alpha' }), new Set(), root)
  async function cycle(incomplete = false, retry?: string) {
    const project = { ...alpha, id: 'alpha', name: 'alpha', questions: env.questions, conflicts: [] }
    await relay.refresh({ view: { projects: [project], incomplete, complete: !incomplete },
      settings: {}, workspaceId: 'ws', unreadable: new Set<string>(), watched: [], projects: [], mail: [],
      complete: !incomplete, known: [], reads: [] }, 'cycle', retry)
    return relay.status().pending
  }
  return { env, channel, calls, storage, cycle, notice }
}

test('a notice stays unread on the next poll if the bot pauses before opening a turn', async () => {
  const { env, cycle, calls, notice } = fixture()
  notice()
  assert.ok((await cycle()).some(row => row.state === 'retenida'))
  assert.deepEqual(calls, ['--item:9'])
  assert.equal(env.unread.length, 1)
  env.paused = true
  await cycle()
  assert.equal(env.lost.length, 0)
})

test('disabling the channel during the second read leaves the old Home alone', async () => {
  const { env, channel, cycle, calls } = fixture()
  env.beforeRead = n => { if (n === 2) channel('panel') }
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(calls, [])
})

test('a partial project snapshot does not silently clear a held question', async () => {
  const { env, cycle, calls } = fixture()
  env.turn = busy
  assert.deepEqual(await cycle(), [held])
  assert.deepEqual(await cycle(true), [held])
  assert.deepEqual(calls, [])
})

test('a damaged chat mark keeps the delivery warning over the wait, then recovers once', async () => {
  const { env, storage, calls, cycle } = fixture()
  storage['bot:chat'] = { id: 'home', count: -1 }
  env.turn = busy
  assert.deepEqual(await cycle(), [{ msgId: question.msg_id, state: 'envio_sin_confirmar' }])
  env.turn = idle
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(calls, ['restart', '--chat:fresh'])
})

test('a batch keeps every held question, clears answered ones and sends the rest once', async () => {
  const { env, cycle, calls } = fixture()
  env.questions.push(previous)
  env.beforeRead = n => { if (n === 2) env.turn = {} }
  assert.deepEqual(await cycle(), [held, { msgId: previous.msg_id, state: 'retenida' }])
  env.questions.shift()
  env.turn = null
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(calls, ['restart', '--chat:fresh'])
})

test('an automatic retry adopts the new busy Home on reread and forgets the restart', async () => {
  const { env, storage, calls, cycle } = fixture()
  storage['bot:restart'] = 'count'
  storage['bot:chat'] = { id: 'home', count: 1 }
  env.beforeRead = n => {
    if (n === 2) {
      env.id = 'changed'
      env.turn = busy
    }
  }
  assert.deepEqual(await cycle(), [])
  assert.equal(storage['bot:restart'], undefined)
  assert.deepEqual(storage['bot:chat'], { id: 'changed', count: 1 })
  assert.deepEqual(calls, ['--chat:changed'])
})

test('only an automatic full Home waits for activity, including at the exact cutoff', () => {
  const now = 600_000
  const home = { id: 'home', lastActivityAt: now - 300_000, busy: true as const }
  assert.deepEqual(relayChat(full, home, false, false, now), { restart: true })
  assert.deepEqual(relayChat(full, { ...home, lastActivityAt: now - 299_999 }, false, false, now), { wait: true })
  assert.deepEqual(relayChat({ ...full, count: 11 }, home, false, false, now), { use: 'home' })
  assert.deepEqual(relayChat(full, { ...home, lastActivityAt: now }, false, true, now), { restart: true })
  assert.deepEqual(relayChat(full, home, true, true, now), { wait: true })
})

for (const kind of ['comment', 'link']) {
  test(kind + ' mail holds the batch until the bot has processed it', async () => {
    const { cycle, calls, notice, env } = fixture()
    notice(9, kind)
    assert.deepEqual(await cycle(), [held])
    assert.deepEqual(calls, ['--item:9'])
    assert.equal(env.unread.length, 1)
    env.unread.length = 0
    env.turn = { state: 'settled', at: Date.now() + 1 }
    await cycle()
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  })
}

for (const outcomes of [['timeout'], ['ok', 'rejected'], ['rejected']]) {
  test('automatic rotation after notices: ' + outcomes.join(', '), async () => {
    const { cycle, calls, notice, env } = fixture()
    env.notices.push(...outcomes)
    outcomes.forEach((_, i) => notice(9 + i))
    const pending = await cycle()
    const wait = outcomes.some(outcome => outcome !== 'rejected')
    assert.deepEqual(calls, [...outcomes.map((_, i) => '--item:' + (9 + i)), ...(wait ? [] : ['restart', '--chat:fresh'])])
    assert.equal(pending.some(row => row.state === 'retenida'), wait)
    assert.equal(env.lost.length, 0)
  })
}

const rejectedNotice = { msgId: 'msg_old9', state: 'rechazada', reason: 'fallo_envio' }

test('a turn settled after the notice allows the automatic restart', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixture()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    mock.timers.tick(10_000)
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    env.turn = { state: 'settled', at: origin + 1 }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('an unread notice stops holding the automatic restart at five minutes', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixture()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    mock.timers.tick(299_999)
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    mock.timers.tick(1)
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('without lastTurn.at an unread notice holds only the same pass', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixture()
    env.turn = { state: 'settled' }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

for (const [outcome, rotated] of [['timeout', false], ['rejected', true]] as const) {
  test('question 12 ' + outcome + ' followed by question 13: rotates=' + rotated, async () => {
    const { env, storage, cycle, calls } = fixture()
    storage['bot:chat'] = { id: 'home', count: 11 }
    env.questions.push(previous)
    env.sends.push(outcome)
    const pending = await cycle()
    assert.deepEqual(calls, rotated ? ['--chat:home', 'restart', '--chat:fresh'] : ['--chat:home'])
    assert.deepEqual(pending, rotated
      ? [{ msgId: question.msg_id, state: 'envio_sin_confirmar' }]
      : [{ msgId: question.msg_id, state: 'envio_sin_confirmar' }, { msgId: previous.msg_id, state: 'retenida' }])
  })
}

test('disabling the channel during the second read does not adopt a changed Home id', async () => {
  const { env, channel, storage, cycle, calls } = fixture()
  env.beforeRead = n => {
    if (n === 2) {
      env.id = 'changed'
      channel('panel')
    }
  }
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(calls, [])
  assert.deepEqual(storage['bot:chat'], full)
})

test('manual rotation waits for the unpublished item, then overrides a busy turn', async () => {
  const { env, cycle, calls, storage } = fixture()
  storage['bot:restart'] = 'manual'
  const { body, ...publication } = botBrief(previous, 'alpha')
  storage['bot:sent:' + previous.msg_id] = { msgId: previous.msg_id, project: 'alpha', chatId: 'home', publication,
    trigger: 'umbral', at: Date.now(), state: 'enviado' }
  env.turn = busy
  env.questions.push(previous)
  assert.deepEqual(await cycle(), [held])
  assert.equal(storage['bot:restart'], 'manual')
  assert.deepEqual(calls, [])
  env.items.push({ number: 3, status: 'needs_you', chat: { id: 'home' }, description: publication.description })
  assert.deepEqual(await cycle(), [])
  assert.equal(storage['bot:restart'], undefined)
  assert.deepEqual(calls, ['restart', '--chat:fresh'])
})

test('a malformed turn on reread fails closed for the whole batch, then recovers', async () => {
  const { env, cycle, calls } = fixture()
  env.questions.push(previous)
  env.beforeRead = n => { if (n === 2) env.turn = [] }
  assert.deepEqual(await cycle(), [question, previous].map(q => ({ msgId: q.msg_id, state: 'envio_sin_confirmar' })))
  assert.deepEqual(calls, [])
  env.turn = { state: null }
  assert.deepEqual(await cycle(), [held, { msgId: previous.msg_id, state: 'retenida' }])
  env.turn = idle
  assert.deepEqual(await cycle(), [])
  assert.deepEqual(calls, ['restart', '--chat:fresh', '--chat:fresh'])
})

// Second adversarial round: extended mutation-killing and combination tests.
function fixtureV2(options: { legacy?: boolean } = {}) {
  const root = mkdtempSync(join(process.env.HOME!, 'espera2-'))
  const canalesPath = join(root, 'canales.json')
  const canalPath = join(root, 'canal')
  const writeActivation = (id: string, anteriores: 'si' | 'no' = 'si') => {
    try { execFileSync('/usr/bin/rm', ['-f', canalPath]) } catch {}
    writeFileSync(canalesPath, JSON.stringify({
      version: 2,
      activos: { bot: { id, desde_ms: 0, anteriores, por: 'chat' } }
    }))
  }
  const setPanel = () => {
    try { execFileSync('/usr/bin/rm', ['-f', canalesPath]) } catch {}
    writeFileSync(canalPath, 'panel\n')
  }
  const setLegacyBot = () => {
    try { execFileSync('/usr/bin/rm', ['-f', canalesPath]) } catch {}
    writeFileSync(canalPath, 'bot\n')
  }
  const activation1 = '1'.repeat(32)
  if (options.legacy) setLegacyBot()
  else writeActivation(activation1)
  for (const name of ['python3', 'sh']) symlinkSync('/usr/bin/' + name, join(root, name))
  writeFileSync(join(root, 'orca'), `#!/usr/bin/python3
import json, pathlib, sys
args = sys.argv[1:]
data = json.loads(pathlib.Path("response").read_text())
result = data["result"]
if "--after" in args:
    result = {"events": []}
print(json.dumps(dict(ok=data["ok"], result=result)))
`, { mode: 0o755 })
  const storage: Record<string, JsonValue> = { 'bot:chat': full }
  const calls: string[] = []
  const logs: string[] = []
  const answered = new Set<string>()
  const env = {
    id: 'home', turn: idle as unknown, activity: Date.now(), reads: 0, paused: false,
    beforeRead: (_n: number) => {}, onSend: (_kind: string, _args: string[]) => {},
    restartOutcome: 'ok' as 'ok' | 'rejected' | 'timeout',
    restartNewId: 'fresh',
    questions: [question], notices: [] as string[], sends: [] as string[],
    items: [] as { number: number; chat: { id: string }; status: string; description: string; title?: string; events?: unknown[] }[],
    unread: [] as string[], lost: [] as string[],
    closedTerminal: null as string | null,
    homeChatsOverride: null as unknown[] | null
  }
  let lines: string[] = []
  const host = {
    async call(method: string, data: { command: string; key: string; value: JsonValue }) {
      if (method === 'storage.keys') return { keys: Object.keys(storage) }
      if (method === 'storage.get') return { value: storage[data.key] ?? null }
      if (method === 'storage.set') storage[data.key] = structuredClone(data.value)
      if (method === 'storage.delete') delete storage[data.key]
      if (method === 'terminal.create') {
        const command = data.command
        const path = command.match(/[^' ]+\/request\.json/)![0]
        const args = JSON.parse(readFileSync(path, 'utf8'))
        let result: unknown = {}
        let ok = true
        if (command.includes('orca bot chats')) {
          env.beforeRead(++env.reads)
          result = { chats: env.homeChatsOverride ?? [{ id: env.id, home: true, homeOf: 'owner', closed: false,
            lastActivityAt: env.activity, lastTurn: env.turn }] }
        } else if (command.includes('orca bot new-chat')) {
          calls.push('restart')
          if (env.restartOutcome === 'timeout') throw new Error('unconfirmed')
          if (env.restartOutcome === 'rejected') {
            ok = false
            result = {}
          } else {
            env.lost.push(...env.unread.splice(0))
            env.id = env.restartNewId
          }
        } else if (command.includes('orca bot list')) {
          result = { bots: [{ name: 'Supervisor', paused: env.paused }] }
        } else if (command.includes('orca bot item list')) {
          result = { items: env.items }
        } else if (command.includes('orca bot item show')) {
          const item = env.items.find(row => row.number === args[0])!
          if (item.events) {
            result = { item, events: item.events }
          } else {
            const brief = botBrief(env.questions.find(q => q.msg_id === 'msg_old' + item.number) ?? question, 'alpha')
            result = { item, events: [
              { id: 'made', kind: 'made', actor: { kind: 'bot' }, data: { title: brief.title, description: brief.description } },
              { id: 'ask', kind: 'commented', actor: { kind: 'bot' },
                data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } }
            ] }
          }
        } else if (command.includes('orca orchestration dispatch')) {
          result = { runId: 'run_fake', taskId: 'task_fake', dispatch: { id: 'ctx_fake' } }
        } else if (command.includes('orca orchestration send')) {
          env.onSend(args[0], args)
          calls.push(args[0] + ':' + args[1])
          if (args[0] === '--item') {
            const outcome = env.notices.shift()
            ok = outcome !== 'rejected'
            if (ok) env.unread.push(args[3])
            if (outcome === 'timeout') throw new Error('unconfirmed')
          } else if (args[0] === '--chat' && env.sends.length) {
            const outcome = env.sends.shift()
            ok = outcome !== 'rejected'
            if (outcome === 'timeout') throw new Error('unconfirmed')
          }
        } else throw new Error('unexpected terminal')
        writeFileSync(join(root, 'response'), JSON.stringify({ ok, result }))
        lines = execFileSync('/usr/bin/sh', ['-c', command], {
          cwd: root, env: { PATH: root, HOME: root }, encoding: 'utf8'
        }).trimEnd().split('\n')
        return { terminalId: 'term_fake' }
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close' || method.startsWith('storage.')) return {}
      throw new Error(method)
    }
  }
  function makeRelay() {
    const api = { host, log: (line: string) => logs.push(line) } as unknown as OrcaWorkerApi
    const relay = botRelay(api, new Set(), async () => { throw new Error('unexpected answer') },
      async (_project, msgId) => ({
        report: { questions: env.questions, conflicts: [], caidos: [], suspendidos: [] },
        closedQuestion: env.closedTerminal ? { reason: 'missing_tab', answers: [], terminal: env.closedTerminal } : undefined,
        workspaceId: 'ws', projectPath: '/alpha'
      }), answered, root)
    return relay
  }
  let relay = makeRelay()
  function notice(number = 9, kind: 'answer' | 'comment' | 'link' | 'comment_no_tab' = 'answer', activation = options.legacy ? '0'.repeat(32) : activation1) {
    const q = { ...previous, msg_id: 'msg_old' + number }
    const { body, ...publication } = botBrief(q, 'alpha')
    if (kind !== 'comment_no_tab') env.questions.push(q)
    const baseEvents = [
      { id: 'made', kind: 'made', actor: { kind: 'bot' }, data: { title: publication.title, description: publication.description } },
      { id: 'ask', kind: 'commented', actor: { kind: 'bot' },
        data: { ask: { questions: [{ prompt: publication.ask, options: publication.buttons.map(label => ({ label })) }] } } }
    ]
    const events = kind === 'comment_no_tab'
      ? [...baseEvents, { id: 'c1', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'nota' } }]
      : undefined
    env.items.push({ number, chat: { id: env.id }, status: kind === 'comment' || kind === 'comment_no_tab' ? 'canceled' : 'needs_you',
      description: publication.description, ...(events && { events }) })
    storage['bot:sent:' + q.msg_id] = { msgId: q.msg_id, activation, project: 'alpha', chatId: env.id, trigger: 'canal',
      at: Date.now(), state: 'enviado', item: number, publication,
      ...(kind === 'comment' ? { commentAt: Date.now(), commentState: 'enviando', commentEventId: 'ask' }
        : kind === 'comment_no_tab' ? { commentAt: Date.now(), commentEventId: 'ask', closedAt: Date.now() }
        : kind === 'link' ? {} : { answer: 'rechazada', reason: 'fallo_envio' }) }
    if (kind === 'link') q.terminal = 'term_new'
    return { q, publication }
  }
  async function cycle(incomplete = false, retry?: string, unreadable = new Set<string>(), extraProjects: { id: string; name: string; questions: Question[]; conflicts: [] }[] = []) {
    const project = { ...alpha, id: 'alpha', name: 'alpha', questions: env.questions, conflicts: [] }
    await relay.refresh({ view: { projects: [project, ...extraProjects], incomplete, complete: !incomplete && unreadable.size === 0 },
      settings: {}, workspaceId: 'ws', unreadable, watched: [], projects: [], mail: [],
      complete: !incomplete && unreadable.size === 0, known: [], reads: [] }, 'cycle', retry)
    return relay.status().pending
  }
  return { env, root, calls, logs, storage, answered, activation1, writeActivation, setPanel, setLegacyBot, notice, cycle,
    restartWorker: () => { relay = makeRelay() } }
}

test('unconfirmed notice without lastTurn.at holds the same pass, then rotates on the next pass', async () => {
  const { env, cycle, calls, notice } = fixtureV2()
  env.turn = { state: 'settled' }
  env.notices.push('timeout')
  notice()
  assert.deepEqual(await cycle(), [rejectedNotice, held])
  assert.deepEqual(calls, ['--item:9'])
  assert.deepEqual(await cycle(), [rejectedNotice])
  assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
})

test('a missing lastTurn.at clears lastMail so a later old lastTurn.at does not re-hold', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    // Pass 2 has no lastTurn.at on read 1 (clears lastMail), then busy on read 2 (defers restart).
    env.reads = 0
    env.beforeRead = n => { env.turn = n === 2 ? busy : { state: 'settled' } }
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    // Pass 3 restores an older lastTurn.at: because Pass 2 cleared lastMail, it must rotate immediately.
    env.beforeRead = () => {}
    env.turn = { state: 'settled', at: origin - 1000 }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('lastTurn.at equal to lastMail.at still holds; one ms later releases and clears lastMail', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    env.turn = { state: 'settled', at: origin }
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    // Release at origin + 1 on read 1 (clears lastMail), then busy with an old turn timestamp on read 2 (defers restart).
    env.reads = 0
    env.beforeRead = n => { env.turn = n === 2 ? { state: 'open', at: origin - 1000 } : { state: 'settled', at: origin + 1 } }
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    // Regress lastTurn.at on Pass 3: lastMail must already be gone, so it rotates immediately.
    env.beforeRead = () => {}
    env.turn = { state: 'settled', at: origin - 1000 }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('refuse notice for a cut item holds rotation until a turn after the notice', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, storage, cycle, calls } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    const q = { ...previous, msg_id: 'msg_old9', options: ['a) Uno', 'b) Dos'] }
    const { body, ...publication } = botBrief(q, 'alpha')
    env.questions.push(q)
    const cutDescription = 'Mensaje original: msg_old9\nProyecto: alpha\nPregunta: cortada'
    env.items.push({
      number: 9, chat: { id: 'home' }, status: 'needs_you', description: cutDescription,
      events: [
        { id: 'made', kind: 'made', actor: { kind: 'bot' }, data: { title: publication.title, description: cutDescription } },
        { id: 'ask', kind: 'commented', actor: { kind: 'bot' },
          data: { ask: { questions: [{ prompt: publication.ask, options: publication.buttons.map(label => ({ label })) }] } } },
        { id: 'ans1', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'ask', text: 'a) Uno' } }
      ]
    })
    storage['bot:sent:msg_old9'] = {
      msgId: 'msg_old9', activation: '1'.repeat(32), project: 'alpha', chatId: 'home', trigger: 'canal',
      at: origin - 11 * 60_000, state: 'enviado', item: 9,
      publication: { ...publication, buttons: ['a) Uno', 'b) Dos'], description: publication.description.replace('Opciones:', 'Opciones disponibles: a) Uno') }
    }
    assert.deepEqual(await cycle(), [{ msgId: 'msg_old9', state: 'envio_sin_confirmar' }, held])
    assert.deepEqual(calls, ['--item:9'])
    env.turn = { state: 'settled', at: origin + 1 }
    assert.deepEqual(await cycle(), [{ msgId: 'msg_old9', state: 'envio_sin_confirmar' }])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('comment_sin_pestana notice holds rotation until a turn after the notice', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    env.closedTerminal = null
    notice(9, 'comment_no_tab')
    assert.deepEqual(await cycle(), [held])
    assert.deepEqual(calls, ['--item:9'])
    assert.deepEqual(await cycle(), [held])
    env.turn = { state: 'settled', at: origin + 1 }
    assert.deepEqual(await cycle(), [])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('changing Home id clears lastMail so the new Home is not held for the old Home mail', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, storage, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    // New Home adopted with count=0, then filled to 12 with an old lastTurn.at: old mail must not hold it.
    env.id = 'other_home'
    storage['bot:chat'] = { id: 'other_home', count: 12 }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('waitingForMail holds before rereading Home, avoiding extra chats calls', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    await cycle()
    assert.equal(env.reads, 1)
    await cycle()
    assert.equal(env.reads, 2)
  } finally {
    mock.timers.reset()
  }
})

test('manual restart clears lastMail even when the Home id does not change', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, storage, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    env.restartNewId = 'home'
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    // Manual restart succeeds without changing the id; reject sendToBot so only restartHome can have cleared lastMail.
    storage['bot:restart'] = 'manual'
    env.sends.push('rejected')
    await cycle()
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:home'])
    // Fill the same Home back to 12 and send another question: pre-restart mail must not hold it.
    env.questions = [env.questions.find(q => q.msg_id === 'msg_old9')!, question, { ...question, msg_id: 'msg_after' }]
    storage['bot:chat'] = full
    assert.deepEqual(await cycle(), [rejectedNotice, { msgId: question.msg_id, state: 'envio_sin_confirmar' }])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:home', 'restart', '--chat:home'])
  } finally {
    mock.timers.reset()
  }
})

test('a second question in a held batch does not reread Home and overtake the first', async () => {
  const { env, cycle, calls } = fixtureV2()
  env.questions.push(previous)
  env.beforeRead = n => {
    if (n === 2) env.turn = busy
    if (n === 3) env.turn = idle
  }
  assert.deepEqual(await cycle(), [held, { msgId: previous.msg_id, state: 'retenida' }])
  assert.equal(env.reads, 2)
  assert.deepEqual(calls, [])
})

test('partial read retenida carryover respects activation, state, open, answered, corrupt and marks guards', async () => {
  const { env, storage, answered, activation1, writeActivation, cycle } = fixtureV2()
  const q2 = { ...previous, msg_id: 'msg_closed' }
  const q3 = { ...previous, msg_id: 'msg_ans' }
  const q4 = { ...previous, msg_id: 'msg_corrupt' }
  const q5 = { ...previous, msg_id: 'msg_marked' }
  env.questions = [question, q2, q3, q4, q5]
  env.turn = busy
  const initial = await cycle()
  assert.equal(initial.length, 5)
  assert.ok(initial.every(row => row.state === 'retenida'))

  // Close q2, mark q3 answered, corrupt q4, save mark for q5.
  env.questions = [question, q3, q4, q5]
  answered.add(q3.msg_id)
  storage['bot:sent:' + q4.msg_id] = { broken: true }
  storage['bot:sent:' + q5.msg_id] = { msgId: q5.msg_id, activation: activation1, project: 'alpha',
    chatId: 'home', trigger: 'canal', at: Date.now(), state: 'enviado' }
  const partial = await cycle(true)
  assert.deepEqual(partial, [{ msgId: q4.msg_id, state: 'envio_sin_confirmar' }, held])

  // Switching activation on a partial read must drop retenida from the previous activation.
  writeActivation('2'.repeat(32), 'si')
  assert.deepEqual(await cycle(true), [{ msgId: q4.msg_id, state: 'envio_sin_confirmar' }])
})

test('partial read does not carry over non-retenida transient state like sin_chat', async () => {
  const { env, cycle } = fixtureV2()
  env.items.push({ number: 5, chat: { id: 'other' }, status: 'needs_you',
    description: 'Mensaje original: ' + question.msg_id + '\nProyecto: alpha\nPregunta: x' })
  assert.deepEqual(await cycle(), [{ msgId: question.msg_id, state: 'sin_chat' }])
  assert.deepEqual(await cycle(true), [])
})

test('botHome rejects non-int lastTurn.at and id "new"', async () => {
  for (const badAt of [true, '999', 1.5]) {
    const { env, cycle, calls } = fixtureV2()
    env.homeChatsOverride = [{ id: 'home', home: true, homeOf: 'owner', closed: false,
      lastActivityAt: Date.now() - 60_000, lastTurn: { state: 'settled', at: badAt } }]
    assert.deepEqual(await cycle(), [{ msgId: question.msg_id, state: 'envio_sin_confirmar' }])
    assert.deepEqual(calls, [])
  }
  const { env, storage, cycle, calls } = fixtureV2()
  env.homeChatsOverride = [{ id: 'new', home: true, homeOf: 'owner', closed: false,
    lastActivityAt: Date.now() - 60_000, lastTurn: idle }]
  assert.deepEqual(await cycle(), [{ msgId: question.msg_id, state: 'envio_sin_confirmar' }])
  assert.deepEqual(storage['bot:chat'], full)
  assert.deepEqual(calls, [])
})

test('switching bot off and on preserves lastMail and clears retenida while off', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, setPanel, writeActivation, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    setPanel()
    assert.deepEqual(await cycle(), [])
    writeActivation('3'.repeat(32), 'si')
    assert.deepEqual(await cycle(), [held])
    assert.deepEqual(calls, ['--item:9'])
    env.turn = { state: 'settled', at: origin + 1 }
    assert.deepEqual(await cycle(), [])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('ok followed by rejected notice still protects rotation on the next pass', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    env.notices.push('ok', 'rejected')
    notice(9)
    notice(10)
    await cycle()
    assert.deepEqual(calls, ['--item:9', '--item:10'])
    mock.timers.tick(10_000)
    // Pass 2 retries rejected notice 10, and notice 9 (confirmed on Pass 1) still holds rotation.
    env.notices.push('rejected')
    assert.ok((await cycle()).some(row => row.state === 'retenida'))
    assert.deepEqual(calls, ['--item:9', '--item:10', '--item:10'])
    env.turn = { state: 'settled', at: origin + 1 }
    env.notices.push('rejected')
    await cycle()
    assert.deepEqual(calls, ['--item:9', '--item:10', '--item:10', '--item:10', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('a legacy bot pass without new questions still guards the unread notice when the next question arrives', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2({ legacy: true })
    env.turn = { state: 'settled', at: origin - 1000 }
    env.questions = []
    notice()
    await cycle()
    assert.deepEqual(calls, ['--item:9'])
    // Question arrives on the next pass: lastMail had chatId=undefined, so it must still guard Home.
    env.questions.push(question)
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    assert.deepEqual(calls, ['--item:9'])
    env.turn = { state: 'settled', at: origin + 1 }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('dropping lastTurn.at after it was set releases on the next pass per rule', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    notice()
    assert.deepEqual(await cycle(), [rejectedNotice, held])
    env.turn = { state: 'settled' }
    assert.deepEqual(await cycle(), [rejectedNotice])
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:fresh'])
  } finally {
    mock.timers.reset()
  }
})

test('retenida clears without duplicate send when an item for the question appears', async () => {
  const { env, cycle, calls } = fixtureV2()
  env.turn = busy
  assert.deepEqual(await cycle(), [held])
  env.items.push({ number: 5, chat: { id: 'home' }, status: 'needs_you',
    description: 'Mensaje original: ' + question.msg_id + '\nProyecto: alpha\nPregunta: x' })
  assert.deepEqual(await cycle(), [{ msgId: question.msg_id, state: 'sin_chat' }])
  assert.deepEqual(calls, [])
})

test('a failed manual restart on the same Home keeps manual restart and lastMail and sends the question once', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  try {
    const { env, storage, cycle, calls, notice } = fixtureV2()
    env.turn = { state: 'settled', at: origin - 1000 }
    env.restartOutcome = 'rejected'
    notice()
    await cycle()
    storage['bot:restart'] = 'manual'
    await cycle()
    assert.equal(storage['bot:restart'], 'manual')
    assert.deepEqual(calls, ['--item:9', 'restart', '--chat:home'])
    // Question 13 arrives while Home has count=13 and pre-failure mail is still unread: it must still wait.
    env.questions = [{ ...question, msg_id: 'msg_q13' }]
    env.restartOutcome = 'ok'
    storage['bot:restart'] = 'count'
    assert.ok((await cycle()).some(row => row.msgId === 'msg_q13' && row.state === 'retenida'))
  } finally {
    mock.timers.reset()
  }
})
