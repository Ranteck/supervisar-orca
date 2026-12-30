import './isolated-orca.fixture.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { botBrief, legacyPublication, ownerChoice } from '../src/bot'
import { botRelay } from '../src/bot-worker'
import type { BotEvent, BotItem, Question } from '../src/protocol'

const freno: Question = {
  msg_id: 'msg_freno', orchestrator: 'orq-prueba', created_at: new Date(0).toISOString(),
  question: '¿Autorizás?', options: ['a) Autorizar', 'b) Rechazar'], options_text: '',
  recommended: null, summary: '', context: '', terminal: 'term_old'
}

function published(q: Question, old = false) {
  const brief = old ? legacyPublication(q, 'Alpha') : botBrief(q, 'Alpha')
  const { ask, buttons, description, title } = brief
  const events: BotEvent[] = [
    { id: 'made', kind: 'made', actor: 'bot', title: title ?? ask, description },
    { id: 'ask', kind: 'updated', actor: 'bot', ask: { prompt: ask, labels: buttons } }
  ]
  const item: BotItem = { number: 9, chatId: 'home', status: 'done', description, events }
  return { item, brief }
}

const answer = (id: string, text: string, answers = 'ask'): BotEvent =>
  ({ id, kind: 'commented', actor: 'owner', answers, text })
const comment = (id: string, rawText: string): BotEvent =>
  ({ id, kind: 'commented', actor: 'owner', rawText })

test('REQ-5/6/8: generated free replies preserve conditions at the UTF-16 boundary, including legacy asks', () => {
  for (const old of [true, false]) {
    const { item, brief } = published(freno, old)
    for (const length of [499, 500, 501]) {
      for (const token of ['á', '🧪', '👩‍💻', 'e\u0301']) {
        for (const gap of [' ', '  ', '\t', '\r\n', '\u2028', '\n  \n']) {
          const prefix = 'a) Autorizar, solo si '
          const size = length - prefix.length
          const suffix = token.repeat(Math.floor(size / token.length)) + 'x'.repeat(size % token.length)
          const text = '  ' + prefix.trimEnd() + gap + suffix + '\n'
          const events = [...item.events, answer('reply', text)]
          const result = ownerChoice({ ...item, events }, freno, brief, undefined)
          assert.deepEqual(result, length > 500 ? { eventId: 'reply', rejected: 'largo' }
            : { eventId: 'reply', body: prefix + suffix })
        }
      }
    }
  }
})

test('REQ-6/8: similar options, exact button, extra comment and colliding labels', () => {
  for (const old of [true, false]) {
    const options = ['a) Autorizar', 'a) Autorizar mañana', 'b) ' + 'y'.repeat(170), 'c) sí | no']
    const q = { ...freno, options }
    const { item, brief } = published(q, old)
    for (const [text, body] of [[brief.buttons[2], options[2]], [brief.buttons[3], options[3]],
      [options[1], options[1]],
      ['dale', 'dale'], ['a) Autorizar, pero mañana', 'a) Autorizar, pero mañana']]) {
      const events = [...item.events, answer('reply', text)]
      assert.deepEqual(ownerChoice({ ...item, events }, q, brief, undefined), { eventId: 'reply', body })
    }
    const ambiguous = { ...q, options: [options[2] + 'A', options[2] + 'B'] }
    const both = published(ambiguous, old)
    both.item.events.push(answer('ambiguous', both.brief.buttons[0]))
    assert.deepEqual(ownerChoice(both.item, ambiguous, both.brief, undefined),
      { eventId: 'ambiguous', rejected: 'opcion_invalida' })
  }
})

// Respond at the terminal frame boundary so a restart can reuse only the persisted mark.
function relayFixture() {
  const dir = process.env.HOME!
  writeFileSync(join(dir, 'canal'), 'bot\n')
  const { item, brief } = published(freno)
  const key = 'bot:sent:' + freno.msg_id
  const env = {
    item, open: true, terminal: 'term_new', freeText: '', fault: '', crash: '', answerFault: '', rejectNotice: false,
    replies: [] as string[], sends: [] as string[][], logs: [] as string[], shows: 0,
    mark: { msgId: freno.msg_id, project: 'alpha', chatId: item.chatId, item: item.number,
      trigger: 'umbral', state: 'enviado', at: Date.now(), tab: freno.terminal,
      publication: { ask: brief.ask, buttons: brief.buttons, description: brief.description, title: brief.title }
    } as Record<string, unknown>
  }
  let lines: string[] = []
  const extraStorage = new Map<string, unknown>()
  const host = {
    async call(method: string, data: { command: string; key: string; value: typeof env.mark }) {
      if (method === 'storage.keys') return { keys: [key, ...extraStorage.keys()] }
      if (method === 'storage.get') {
        return { value: structuredClone(data.key === key ? env.mark : extraStorage.get(data.key) ?? null) }
      }
      if (method === 'storage.set') {
        if (data.key !== key) {
          extraStorage.set(data.key, structuredClone(data.value))
          return {}
        }
        env.mark = structuredClone(data.value)
        if (env.crash && env.mark.commentEventId === env.crash && env.mark.commentState === 'enviando') {
          env.crash = ''
          throw new Error('restart')
        }
        return {}
      }
      if (method === 'storage.delete') {
        extraStorage.delete(data.key)
        return {}
      }
      if (method === 'terminal.create') {
        const marker = data.command.match(/SUPERVISAR_BOT_[a-f0-9]+/)![0]
        const path = data.command.match(/[^' ]+\/request\.json/)![0]
        const args = JSON.parse(readFileSync(path, 'utf8')) as string[]
        if (env.fault === 'unavailable' && data.command.includes('orchestration send')) {
          env.fault = ''
          throw Object.assign(new Error('offline'), { code: 'unavailable' })
        }
        if (data.command.includes('item show')) env.shows++
        // The relay already read the item: from here on, no request file can be written.
        if (env.fault === 'sin disco' && data.command.includes('item show')) process.env.TMPDIR = join(dir, 'no-existe')
        let value: unknown = { items: [item], missing: [] }
        if (data.command.includes('orchestration send')) {
          env.sends.push(args)
          value = {}
        } else if (data.command.includes('orchestration dispatch')) value = 'dispatch:ctx_new'
        const fail = (env.fault && data.command.includes(env.fault)) ||
          (env.rejectNotice && args[0] === '--item')
        if (fail) {
          env.fault = ''
          if (args[0] === '--item') env.rejectNotice = false
        }
        const result = fail ? { error: 'orca_command_failed' } : { value }
        lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(result)).toString('base64'),
          marker + '_0_END 0', marker + '_END 0']
        return { terminalId: 'term_fake' }
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close') return {}
      throw new Error(method)
    }
  }
  const api = { host, log: (line: string) => env.logs.push(line) } as unknown as OrcaWorkerApi
  async function cycle() {
    const question = { ...freno, terminal: env.terminal || null }
    const questions = env.open ? [question] : env.freeText ? [{ ...question, free_text: env.freeText }] : []
    const report = { questions, conflicts: [], caidos: [], suspendidos: [] }
    const relay = botRelay(api, new Set(), async (_project, _id, _action, body) => {
      if (env.answerFault === 'busy') return { busy: true }
      if (env.answerFault === 'preflight') throw Object.assign(new Error('read'), { answerAttempted: false })
      env.replies.push(body!)
      if (env.answerFault === 'rejected') throw Object.assign(new Error('rejected'), { beforeTerminal: true })
      if (env.answerFault === 'timeout') throw new Error('timeout')
      return { ok: true }
    }, async () => ({ report, workspaceId: 'ws', projectPath: '/alpha',
      closedQuestion: env.open || env.freeText ? undefined :
        { reason: 'answered' as const, origin: 'other' as const, answers: ['b) Rechazar'], terminal: env.terminal || undefined }
    }), new Set(), dir)
    await relay.refresh({ view: { projects: [{ ...report, id: 'alpha', name: 'Alpha' }], incomplete: false, complete: true },
      settings: {}, workspaceId: 'ws', unreadable: new Set<string>(), watched: [], projects: [], mail: [],
      complete: true, known: [], reads: [] }, 'cycle')
  }
  return { env, cycle }
}

test('REQ-7/10: two rejections, explicit handoff failure and tab transfer while replying', async () => {
  const { env, cycle } = relayFixture()
  const events = env.item.events
  env.fault = 'orchestration send'
  events.push(answer('long', 'x'.repeat(501)))
  await cycle()
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args.slice(0, 3)), Array(2).fill(['--item', '9', 'Reabrir ítem']))
  events.push({ ...events[1], id: 'ask2' }, answer('empty', ' \n ', 'ask2'))
  await cycle()
  assert.equal(env.sends.length, 3)
  assert.match(env.sends[2][3], /vacía/)
  events.push({ ...events[1], id: 'ask3' })
  env.item.status = 'needs_you'
  await cycle()
  assert.equal(env.sends[3][2], 'Enlazar pestaña')
  events.push(answer('valid', 'b) Rechazar', 'ask3'))
  env.terminal = 'term_next'
  await cycle()
  await cycle()
  assert.deepEqual(env.replies, ['b) Rechazar'])
  assert.equal(env.sends.length, 4)
})

test('REQ-12: restarting between comments warns for the uncertain one and delivers the next once', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'reply'
  env.crash = 'c1'
  env.item.events.push(answer('reply', 'b) Rechazar'), comment('c1', 'a) Autorizar'), comment('c2', 'después'))
  await cycle()
  assert.equal(env.mark.commentState, 'enviando')
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args[0]), ['--item', 'term_new'])
  assert.match(env.sends[0][3], /No se sabe/)
  assert.match(env.sends[1][2], /después$/)
  assert.deepEqual(env.replies, [])
  assert.ok(env.logs.every(line => !line.includes('después') && !line.includes('Autorizar')))
})

test('REQ-5/7: busy, failed preflight, explicit rejection and unknown delivery survive restarts', async () => {
  const { env, cycle } = relayFixture()
  env.item.events.push(answer('first', 'a) Autorizar, solo mañana'))
  env.answerFault = 'busy'
  await cycle()
  env.answerFault = 'preflight'
  await cycle()
  assert.deepEqual(env.replies, [])
  assert.deepEqual(env.sends, [])
  env.answerFault = 'rejected'
  await cycle()
  await cycle()
  assert.equal(env.sends.length, 1)
  assert.equal(env.sends[0][2], 'Reabrir ítem')
  env.item.events.push({ ...env.item.events[1], id: 'again' }, answer('second', 'no sé', 'again'))
  env.answerFault = 'timeout'
  await cycle()
  await cycle()
  assert.deepEqual(env.replies, ['a) Autorizar, solo mañana', 'no sé'])
  assert.equal(env.sends.length, 2)
  assert.equal(env.sends[1][2], 'Avisar en ítem')
  assert.match(env.sends[1][3], /No se sabe/)
})

test('REQ-12: a rejected notice cannot advance past two owner comments or reply to a freno', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'reply'
  env.item.events.push(answer('reply', 'b) Rechazar'), comment('first', 'a) Autorizar'),
    { id: 'bot', kind: 'commented', actor: 'bot', rawText: 'aviso' },
    { ...comment('second', 'revisar'), images: ['/tmp/prueba.png'] })
  env.fault = 'orchestration send'
  env.rejectNotice = true
  await cycle()
  env.terminal = 'term_next'
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args[0]), ['term_new', '--item', 'term_next', 'term_next'])
  assert.match(env.sends[2][2], /a\) Autorizar$/)
  assert.match(env.sends[3][2], /revisar[\s\S]*prueba\.png$/)
  assert.deepEqual(env.replies, [])
})

test('REQ-7: panel closure wins over a rejected reopen even if the host missed the previous read', async () => {
  const { env, cycle } = relayFixture()
  env.item.events.push(answer('long', 'x'.repeat(501)))
  env.fault = 'item show'
  await cycle()
  assert.deepEqual(env.sends, [])
  await cycle()
  assert.equal(env.sends[0][2], 'Reabrir ítem')
  env.open = false
  env.fault = 'orchestration send'
  await cycle()
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args[2]), ['Reabrir ítem', 'Cerrar ítem', 'Cerrar ítem'])
  assert.deepEqual(env.replies, [])
})

test('REQ-7/8: a legacy title and no saved publication still accept an answer after restart', async () => {
  const { env, cycle } = relayFixture()
  delete env.mark.publication
  delete env.mark.tab
  const legacy = published(freno, true)
  Object.assign(env.item, legacy.item)
  env.item.events.push(answer('first', 'a) Autorizar, con una condición'))
  await cycle()
  await cycle()
  assert.deepEqual(env.replies, ['a) Autorizar, con una condición'])
  assert.equal(env.sends.length, 0)
})

test('REQ-12: comments from an earlier ask stay behind the new answer even on a first poll', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'second'
  env.item.events.push(answer('first', 'x'.repeat(501)), comment('discarded', 'aclaro el primer intento'),
    { ...env.item.events[1], id: 'new' }, answer('second', 'b) Rechazar', 'new'),
    comment('current', 'este sí'))
  await cycle()
  await cycle()
  assert.equal(env.sends.length, 1)
  assert.equal(env.sends[0][0], 'term_new')
  assert.match(env.sends[0][2], /este sí$/)
})

test('REQ-12: a bot-only tail advances the cursor without losing the next owner comment', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'reply'
  env.item.events.push(answer('reply', 'b) Rechazar'),
    { id: 'notice', kind: 'commented', actor: 'bot', rawText: 'recibido' })
  env.item.lastEventId = 'notice'
  await cycle()
  assert.equal(env.shows, 1)
  await cycle()
  assert.equal(env.shows, 1)
  env.item.events.push(comment('owner', 'corrijo'))
  env.item.lastEventId = 'owner'
  await cycle()
  await cycle()
  assert.equal(env.shows, 2)
  assert.equal(env.sends.length, 1)
  assert.match(env.sends[0][2], /corrijo$/)
})

test('REQ-7/11: another message in the same chat cannot consume a corrected answer', async () => {
  const { env, cycle } = relayFixture()
  env.item.events.push(answer('bad', 'x'.repeat(501)))
  await cycle()
  const original = structuredClone(env.item)
  const other = published({ ...freno, msg_id: 'msg_other' }).item
  other.events.push(answer('unrelated', 'a) Autorizar'))
  Object.assign(env.item, other)
  await cycle()
  assert.equal(env.sends.length, 1)
  assert.deepEqual(env.replies, [])
  Object.assign(env.item, original)
  env.item.events.push({ ...env.item.events[1], id: 'again' }, answer('valid', 'b) Rechazar', 'again'))
  await cycle()
  await cycle()
  assert.deepEqual(env.replies, ['b) Rechazar'])
})

test('REQ-12: a free reply still has a live orchestrator for comments before and after handover', async () => {
  const { env, cycle } = relayFixture()
  env.freeText = 'mejor mañana'
  env.item.events.push(answer('reply', env.freeText))
  await cycle()
  assert.deepEqual(env.replies, [env.freeText])
  env.open = false
  // estado keeps a free reply among questions until the orchestrator follows up.
  env.item.events.push(comment('c1', 'primero'))
  await cycle()
  env.terminal = 'term_next'
  env.item.events.push(comment('c2', 'segundo'))
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args.slice(0, 2)), [
    ['term_new', 'comentario: ' + freno.msg_id], ['term_next', 'comentario: ' + freno.msg_id]
  ])
  assert.match(env.sends[0][2], /primero$/)
  assert.match(env.sends[1][2], /segundo$/)
  assert.deepEqual(env.replies, [env.freeText])
})

test('REQ-7: recover a reopen refused before terminal creation, after the host returns', async () => {
  const { env, cycle } = relayFixture()
  env.fault = 'unavailable'
  env.item.events.push(answer('long', 'x'.repeat(501)))
  await cycle()
  assert.deepEqual(env.sends, [])
  assert.ok(env.logs.some(line => line.includes('terminal_host_error')))
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args.slice(0, 3)), [['--item', '9', 'Reabrir ítem']])
  assert.deepEqual(env.replies, [])
})

test('REQ-12: a missing tab still gets one warning if the first notice cannot even open a terminal', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.terminal = ''
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'reply'
  env.fault = 'unavailable'
  env.item.events.push(answer('reply', 'b) Rechazar'), comment('c1', 'aclaración pendiente'))
  await cycle()
  assert.deepEqual(env.sends, [])
  assert.ok(env.logs.some(line => line.includes('terminal_host_error')))
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args.slice(0, 3)), [['--item', '9', 'Avisar en ítem']])
  assert.match(env.sends[0][3], /su pestaña ya no está/)
  assert.deepEqual(env.replies, [])
})

test('REQ-12: a comment whose request file could not be written is sent on the next cycle', async () => {
  const { env, cycle } = relayFixture()
  env.open = false
  env.mark.answer = 'respondida'
  env.mark.choiceEventId = 'reply'
  env.fault = 'sin disco'
  env.item.events.push(answer('reply', 'b) Rechazar'), comment('c1', 'aclaración'))
  const tmp = process.env.TMPDIR
  try {
    await cycle()
  } finally {
    if (tmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = tmp
  }
  assert.deepEqual(env.sends, [])
  assert.ok(env.logs.some(line => line.includes('request_file_failed')))
  env.fault = ''
  await cycle()
  await cycle()
  assert.deepEqual(env.sends.map(args => args[0]), ['term_new'])
  assert.match(env.sends[0][2], /aclaración$/)
})
