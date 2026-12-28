import './isolated-orca.fixture.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { botBrief } from '../src/bot'
import { botRelay } from '../src/bot-worker'
import type { BotEvent, BotItem, Question } from '../src/protocol'

// REQ-12: the owner cancels the item while its question is still open, then comments on it.
const freno: Question = {
  msg_id: 'msg_freno', orchestrator: 'orq-prueba', created_at: new Date(0).toISOString(),
  question: '¿Autorizás?', options: ['a) Autorizar', 'b) Rechazar'], options_text: '',
  recommended: null, summary: '', context: '', terminal: 'term_a'
}
const key = 'bot:sent:' + freno.msg_id
const day = 24 * 60 * 60_000

const comment = (id: string, rawText: string): BotEvent => ({ id, kind: 'commented', actor: 'owner', rawText })

function fixture() {
  const dir = process.env.HOME!
  const channel = (name: 'bot' | 'panel') => writeFileSync(join(dir, 'canal'), name + '\n')
  channel('bot')
  const { ask, buttons, description, title } = botBrief(freno, 'Alpha')
  const item: BotItem = { number: 9, chatId: 'home', status: 'canceled', description, events: [
    { id: 'made', kind: 'made', actor: 'bot', title, description },
    { id: 'ask', kind: 'updated', actor: 'bot', ask: { prompt: ask, labels: buttons } }
  ] }
  const env = {
    item, open: true, gone: false, workspaceId: 'ws' as string | undefined, paused: false,
    sendError: '', crash: false, channel,
    sends: [] as string[][], replies: [] as string[],
    storage: new Map<string, any>([[key, {
      msgId: freno.msg_id, project: 'alpha', chatId: 'home', item: 9, trigger: 'canal', state: 'enviado',
      at: Date.now(), tab: freno.terminal, publication: { ask, buttons, description, title }
    }]]),
    mark: () => env.storage.get(key),
    toTab: () => env.sends.filter(args => args[0] === 'term_a').map(args => args[2].split('\n\n')[1]),
    notices: () => env.sends.filter(args => args[0] === '--item'),
    published: () => env.sends.filter(args => args[0] === '--chat')
  }
  let lines: string[] = []
  const host = {
    async call(method: string, data: any) {
      if (method === 'storage.keys') return { keys: [...env.storage.keys()] }
      if (method === 'storage.get') return { value: structuredClone(env.storage.get(data.key) ?? null) }
      if (method === 'storage.delete') { env.storage.delete(data.key); return {} }
      if (method === 'storage.set') {
        env.storage.set(data.key, structuredClone(data.value))
        if (env.crash && data.value.commentState === 'enviando') {
          env.crash = false
          throw new Error('restart')
        }
        return {}
      }
      if (method === 'terminal.create') {
        const command: string = data.command
        const marker = command.match(/SUPERVISAR_BOT_[a-f0-9]+/)![0]
        const args = JSON.parse(readFileSync(command.match(/[^' ]+\/request\.json/)![0], 'utf8'))
        let result: unknown = { value: {} }
        if (command.includes('orchestration send')) {
          env.sends.push(args)
          if (env.sendError && args[0].startsWith('term_')) {
            result = { error: env.sendError }
            env.sendError = ''
          }
        } else if (command.includes('bot item show')) result = { value: { items: [item], missing: [] } }
        // Like `orca bot item list`: closed items only with --all.
        else if (command.includes('bot item list')) {
          result = { value: { items: args.all || !['done', 'canceled'].includes(item.status) ? [item] : [], missing: [] } }
        } else if (command.includes('bot chats')) result = { value: { id: 'home', lastActivityAt: 0 } }
        else if (command.includes('bot list')) result = { value: env.paused }
        else if (command.includes('orchestration dispatch')) result = { value: 'dispatch:ctx_1' }
        lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(result)).toString('base64'),
          marker + '_0_END 0', marker + '_END 0']
        return { terminalId: 'term_fake' }
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close') return {}
      throw new Error(method)
    }
  }
  const api = { host, log: () => {} } as unknown as OrcaWorkerApi
  async function cycle() {
    const report = { questions: env.open && !env.gone ? [freno] : [], conflicts: [], caidos: [], suspendidos: [] }
    const relay = botRelay(api, new Set(), async (_project, _id, _action, body) => {
      env.replies.push(body!)
      return { ok: true }
    }, async () => ({ report, workspaceId: 'ws', projectPath: '/alpha',
      closedQuestion: env.open ? undefined : { reason: 'fallen' as const, answers: [], terminal: 'term_a' }
    }), new Set(), dir)
    await relay.refresh({
      view: { projects: env.gone ? [] : [{ ...report, id: 'alpha', name: 'Alpha' }], incomplete: false, complete: true },
      settings: {}, workspaceId: env.workspaceId, unreadable: new Set<string>(), watched: [], projects: [], mail: [],
      complete: true, known: [], reads: []
    }, 'cycle')
  }
  // The item is canceled, the first comment arrives and reaches the asker.
  async function watched() {
    item.events.push(comment('c1', 'uno'))
    await cycle()
    assert.deepEqual(env.toTab(), ['uno'])
  }
  return { env, cycle, watched }
}

// --- Failures ---

test('FALLA 1: a delivered comment is sent again after the question falls and is resumed', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.open = false
  await cycle()
  env.open = true
  await cycle()
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos'])
})

test('FALLA 2: a canceled question that falls and is resumed is published again', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.open = false
  await cycle()
  env.open = true
  await cycle()
  await cycle()
  assert.equal(env.published().length, 0)
})

test('FALLA 3: a project missing for one cycle drops the watch, resends and republishes', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.gone = true
  await cycle()
  env.gone = false
  await cycle()
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos'])
  assert.equal(env.published().length, 0)
})

test('FALLA 4: with the bot channel off and the bot paused, an open canceled item is not reread', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.channel('panel')
  env.paused = true
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos'])
})

test('FALLA 5: a comment from before the answer, on the restored item, is sent after answering', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.item.status = 'needs_you'
  env.item.events.push({ ...env.item.events[1], id: 'ask2' }, comment('c2', 'antes de contestar'),
    { id: 'reply', kind: 'commented', actor: 'owner', answers: 'ask2', text: 'b) Rechazar' })
  env.item.status = 'done'
  await cycle()
  assert.deepEqual(env.replies, ['b) Rechazar'])
  env.open = false
  await cycle()
  await cycle()
  // Without the earlier cancel it stays behind the answer (commentBaseline).
  assert.deepEqual(env.toTab(), ['uno'])
})

test('FALLA 6: without workspaceId, a missing project leaves an old commentAt and the 7 days end early', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.mark().commentAt -= 8 * day // the question stayed open for 8 days
  env.workspaceId = undefined
  env.gone = true
  await cycle()
  env.gone = false
  env.open = false
  env.workspaceId = 'ws'
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos'])
})

// --- Cases that hold ---

test('holds: restart between saving and sending warns once and never resends', async () => {
  const { env, cycle } = fixture()
  env.item.events.push(comment('c1', 'uno'))
  env.crash = true
  await cycle()
  assert.equal(env.mark().commentState, 'enviando')
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), [])
  assert.equal(env.notices().length, 1)
  assert.match(env.notices()[0][3], /No se sabe/)
})

test('holds: a rejected send or an unconfirmed one is not repeated, and warns once', async () => {
  for (const [error, text] of [['orca_command_failed', /no pudo entregar/], ['orca_timeout', /No se sabe/]] as const) {
    const { env, cycle } = fixture()
    env.sendError = error
    env.item.events.push(comment('c1', 'uno'))
    await cycle()
    await cycle()
    await cycle()
    assert.equal(env.sends.filter(args => args[0] === 'term_a').length, 1)
    assert.equal(env.notices().length, 1)
    assert.match(env.notices()[0][3], text)
  }
})

test('holds: comments that look like an answer never answer, reopen or publish', async () => {
  const { env, cycle } = fixture()
  env.item.events.push(comment('c1', 'a) Autorizar'), comment('c2', 'b) Rechazar'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['a) Autorizar', 'b) Rechazar'])
  assert.deepEqual(env.replies, [])
  assert.equal(env.notices().length, 0)
  assert.equal(env.published().length, 0)
})

test('holds: an old mark without publication, closedAt or commentAt delivers once', async () => {
  const { env, cycle } = fixture()
  delete env.mark().publication
  delete env.mark().tab
  // Old marks were published with the legacy brief, which botBrief does not reproduce.
  const description = ['Mensaje original: msg_freno', 'Proyecto: Alpha', 'Pregunta: ¿Autorizás?',
    'Opciones:', ...freno.options].join('\n')
  env.item.description = description
  env.item.events[0] = { ...env.item.events[0], title: freno.question, description }
  env.item.events[1] = { ...env.item.events[1], ask: { prompt: freno.question, labels: freno.options } }
  env.item.events.push(comment('c1', 'uno'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno'])
})

test('holds: no workspaceId or bot channel off delays or delivers, without repeating', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.workspaceId = undefined
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  env.workspaceId = 'ws'
  await cycle()
  env.channel('panel')
  env.item.events.push(comment('c3', 'tres'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos', 'tres'])
})

test('holds: a question closing with a new comment delivers it once and expires 7 days later', async () => {
  const { env, cycle, watched } = fixture()
  await watched()
  env.open = false
  env.item.events.push(comment('c2', 'dos'))
  await cycle()
  await cycle()
  assert.deepEqual(env.toTab(), ['uno', 'dos'])
  env.mark().commentAt -= 7 * day
  await cycle()
  assert.equal(env.mark(), undefined)
  assert.equal(env.published().length, 0)
})
