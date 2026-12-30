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
