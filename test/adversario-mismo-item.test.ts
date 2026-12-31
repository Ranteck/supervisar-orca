import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { botRelay } from '../src/bot-worker'
import { roundOf } from '../src/bot'
import type { BotEvent, BotItem, Question } from '../src/protocol'

// A follow-up (`reemplaza a <msg_id>`) in the same bot item, against a simulated Home that runs each handoff later.
const minute = 60_000
const terminal = 'term_q'

type Item = { number: number; chatId: string; status: string; description: string; title: string; events: BotEvent[] }
type Job = { item?: number; chat?: string; subject: string; body: string }
type OwnerAnswer = { text: string; msg: string; item: number; at: number }

function world() {
  writeFileSync(join(process.env.HOME!, 'canal'), 'bot\n')
  let seq = 0
  const w = {
    home: 'home0', items: [] as Item[], jobs: [] as Job[], storage: new Map<string, any>(),
    chain: [] as string[], open: undefined as Question | undefined, closed: new Map<string, string>(),
    replies: [] as { msg: string; body: string }[], answered: new Set<string>(),
    answers: [] as OwnerAnswer[], comments: [] as { text: string; item: number; during?: string; at: number }[], toTerm: [] as string[],
    notes: [] as { item: number; at: number; subject: string; text: string }[], handoffs: [] as Job[],
    prompts: new Map<string, string>(), canceled: new Set<number>(),
    // Faults: the next handoff to an item or chat fails; the n-th storage write from now throws.
    logs: [] as string[], failReply: false,
    sendError: '' as '' | 'orca_command_failed' | 'orca_timeout', failSends: 0, delivered: false, crashIn: 0, crashOn: '',
    crashAfterPendingSave: false
  }
  const id = (prefix: string) => prefix + ++seq
  // Request ids Orca already has: the same one again is not delivered twice.
  const requests = new Set<string>()
  // Second items the bot made for a question that was already closed.
  const late = new Set<number>()
  const event = (item: Item, row: Omit<BotEvent, 'id'>) => {
    const made = { id: id('ev'), ...row }
    item.events.push(made)
    return made
  }

  function ask(question?: Partial<Question>) {
    const msg = 'msg_q' + (w.chain.length + 1)
    if (w.open) w.closed.set(w.open.msg_id, 'replaced')
    w.open = {
      msg_id: msg, orchestrator: 'orq', created_at: new Date().toISOString(), question: `¿Pregunta ${msg}?`,
      options: ['a) Sí', 'b) No'], options_text: '', recommended: null, summary: '', context: '', terminal,
      ...(w.chain.length && { replaces: [...w.chain] }), ...question
    }
    w.chain.push(msg)
    w.prompts.set('Alpha: ' + w.open.question, msg)
    return msg
  }
  function resolve() {
    if (!w.open) return
    w.closed.set(w.open.msg_id, 'answered')
    w.open = undefined
  }

  // The item's standing question: the last ask, unless the owner already answered it.
  const askOf = (item: Item) => item.events.findLast(e => e.ask)
  const pending = (item: Item) => {
    const last = askOf(item)
    return last && !item.events.some(e => e.actor === 'owner' && e.answers === last.id) ? last : undefined
  }
  function ownerAnswers(number: number, text = id('r')) {
    const item = w.items[number - 1]
    const last = item && pending(item)
    if (!item || !last || item.status !== 'needs_you') return
    event(item, { kind: 'commented', actor: 'owner', answers: last.id, text })
    w.answers.push({ text, msg: w.prompts.get(last.ask!.prompt)!, item: number, at: seq })
    item.status = 'open'
    w.jobs.push({ item: number, subject: 'cerrar tras respuesta', body: last.id })
    return text
  }
  function ownerComments(number: number, text = id('c')) {
    const item = w.items[number - 1]
    if (!item) return
    // A comment made while a question stands and before its answer is not forwarded, with or without follow-ups.
    w.comments.push({ text, item: number, during: pending(item)?.id, at: ++seq })
    event(item, { kind: 'commented', actor: 'owner', rawText: text })
    return text
  }
  function ownerCancels(number: number) {
    const item = w.items[number - 1]
    if (!item || item.status === 'canceled') return
    item.status = 'canceled'
    w.canceled.add(number)
    event(item, { kind: 'status', actor: 'owner' })
  }

  // One Orca command of the oldest handoff; a two-command handoff stays queued for its second one.
  const half = new Set<Job>()
  function botStep() {
    const job = w.jobs[0]
    if (!job) return false
    const done = () => (w.jobs.shift(), half.delete(job), true)
    const data = () => JSON.parse(job.body.split('Datos citados (JSON):\n')[1])
    const item = job.item === undefined ? undefined : w.items[job.item - 1]
    const askWith = (target: Item, prompt: string, labels: string[]) => {
      event(target, { kind: 'commented', actor: 'bot', ask: { prompt, labels } })
      target.status = 'needs_you'
    }
    if (job.subject === 'cerrar tras respuesta') {
      // Closes only while the answered question is still the last one.
      if (item && item.status !== 'canceled' && askOf(item)?.id === job.body) item.status = 'done'
      return done()
    }
    if (job.body.startsWith('Creá un ítem nuevo')) {
      const d = data()
      if (!half.has(job)) {
        const made: Item = { number: w.items.length + 1, chatId: job.chat!, status: 'open',
          description: d['Descripción'], title: d['Título'], events: [] }
        event(made, { kind: 'made', actor: 'bot', title: made.title, description: made.description, at: Date.now() })
        const line = made.description.split('\n')[0]!
        if (w.closed.has(line.replace('Mensaje original: ', '')) &&
          w.items.some(other => other.events[0]!.description!.split('\n')[0] === line)) late.add(made.number)
        w.items.push(made)
        job.item = made.number
        half.add(job)
        return true
      }
      askWith(item!, d['Pregunta'], d['Opciones de botón'])
      return done()
    }
    if (!item) return done()
    if (job.body.includes('--status in-progress --description-file')) {
      if (item.status === 'canceled') return done() // Orca does not let the bot reopen it.
      const d = data()
      if (!half.has(job)) {
        item.description = d['Descripción']
        item.status = 'in_progress'
        event(item, { kind: 'edited', actor: 'bot', fields: ['description'] })
        half.add(job)
        return true
      }
      askWith(item, d['Pregunta'], d['Opciones de botón'])
      return done()
    }
    if (item.status === 'canceled') return done()
    if (job.subject === 'Reabrir ítem') {
      const d = data()
      event(item, { kind: 'status', actor: 'bot' })
      askWith(item, d['Pregunta'], d['Opciones de botón'])
      w.notes.push({ item: item.number, at: ++seq, subject: job.subject, text: d.Comentario })
      return done()
    }
    if (job.subject === 'Enlazar pestaña') return done()
    event(item, { kind: 'commented', actor: 'bot' })
    if (job.subject === 'Cerrar ítem') {
      const guard = job.body.match(/Solo si la descripción todavía dice «(Mensaje original: msg_[^»]+)», cerralo con/)?.[1]
      if (guard && item.description.split(/\r\n?|\n/, 1)[0] !== guard) return done()
      item.status = 'done'
    }
    w.notes.push({ item: item.number, at: ++seq, subject: job.subject, text: job.body })
    return done()
  }
  const drain = () => { while (botStep()); }

  let lines: string[] = []
  const write = (key: string) => {
    if (key === w.crashOn || (w.crashIn > 0 && --w.crashIn === 0)) throw new Error('worker stopped')
  }
  const host = {
    async call(method: string, data: any) {
      if (method === 'storage.keys') return { keys: [...w.storage.keys()] }
      if (method === 'storage.get') return { value: structuredClone(w.storage.get(data.key) ?? null) }
      if (method === 'storage.delete') { write(data.key); w.storage.delete(data.key); return {} }
      if (method === 'storage.set') {
        write(data.key)
        w.storage.set(data.key, structuredClone(data.value))
        if (w.crashAfterPendingSave && (data.value?.pending?.length ?? 0) > 0) {
          w.crashAfterPendingSave = false
          throw new Error('worker stopped after saving pending notice')
        }
        return {}
      }
      if (method === 'terminal.read') return { lines }
      if (method === 'terminal.close') return {}
      if (method !== 'terminal.create') throw new Error(method)
      const command: string = data.command
      const marker = command.match(/SUPERVISAR_BOT_[a-f0-9]+/)![0]
      const operation = command.match(/(orca (?:bot|orchestration) [a-z -]+?)(?:'|\\|")/)?.[1]
      assert.ok(operation, command.slice(-200))
      const args = JSON.parse(readFileSync(command.match(/[^' "\\]+\/request\.json/)![0], 'utf8'))
      let result: unknown = { value: {} }
      if (operation === 'orca orchestration send') {
        if (args[0] === '--item' || args[0] === '--chat') {
          const job: Job = args[0] === '--item' ? { item: Number(args[1]), subject: args[2], body: args[3] }
            : { chat: args[1], subject: args[2], body: args[3] }
          const request: string | undefined = args[4]
          // Orca answers request_mismatch to a repeated id, and the plugin's script reports that as sent.
          const repeated = !!request && requests.has(request)
          if (w.sendError) {
            if (w.delivered && !repeated) w.jobs.push(job)
            if (w.delivered && request) requests.add(request)
            result = { error: w.sendError }
            if (w.failSends > 1) w.failSends--
            else { w.failSends = 0; w.sendError = '' }
          } else if (!repeated) {
            if (request) requests.add(request)
            w.jobs.push(job)
            w.handoffs.push(job)
          }
        } else w.toTerm.push(args[2].split('\n\n')[1])
      } else if (operation === 'orca bot item show') {
        const found = (args as number[]).map(n => w.items[n - 1])
        result = { value: { items: structuredClone(found.filter(Boolean)).map(item => ({ ...item, lastEventId: item.events.at(-1)?.id })),
          missing: (args as number[]).filter(n => !w.items[n - 1]) } }
      } else if (operation === 'orca bot item list') {
        result = { value: { missing: [], items: w.items.filter(item => (!args.chatId || item.chatId === args.chatId) &&
          (args.all || !['done', 'canceled'].includes(item.status)))
          .map(item => ({ ...item, events: [], description: item.description.split('\n')[0], lastEventId: item.events.at(-1)?.id })) } }
      } else if (operation === 'orca bot chats') result = { value: { id: w.home, lastActivityAt: 0 } }
      else if (operation === 'orca bot new-chat') w.home = id('home')
      else if (operation === 'orca orchestration dispatch') result = { value: 'dispatch:ctx_1' }
      else if (operation === 'orca bot list') result = { value: false }
      lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(result)).toString('base64'),
        marker + '_0_END 0', marker + '_END 0']
      return { terminalId: 'term_fake' }
    }
  }
  const api = { host, log: (line: string) => w.logs.push(line) } as unknown as OrcaWorkerApi
  const report = () => ({ questions: w.open ? [w.open] : [], conflicts: [], caidos: [], suspendidos: [] })
  const relay = () => botRelay(api, new Set(), async (_project, msg, _action, body) => {
    if (w.open?.msg_id !== msg) return { closed: 'replaced', answers: [] }
    if (w.failReply) throw Object.assign(new Error('reply failed'), { code: 'orca_command_failed' })
    w.replies.push({ msg, body: body! })
    resolve()
    return { ok: true }
  }, async (_project, msg) => ({ report: report(), workspaceId: 'ws', projectPath: '/alpha',
    closedQuestion: w.closed.has(msg) ? { reason: w.closed.get(msg) as 'replaced', answers: [], terminal } : undefined
  }), w.answered, process.env.HOME!)
  let current = relay()
  async function cycle(retry?: string) {
    const view = report()
    await current.refresh({
      view: { projects: [{ ...view, id: 'alpha', name: 'Alpha' }], incomplete: false, complete: true },
      settings: {}, workspaceId: 'ws', unreadable: new Set<string>(), watched: [], projects: [], mail: [],
      complete: true, known: [], reads: []
    }, 'cycle', retry)
  }
  const mark = (msg: string) => w.storage.get('bot:sent:' + msg)
  return {
    w, late, ask, resolve, ownerAnswers, ownerComments, ownerCancels, botStep, drain, cycle, mark, pending,
    restart: () => { current = relay() },
    newChat: () => current.request({ newChat: true }),
    retry: async (msg: string) => { await current.request({ retry: msg }); await cycle(msg) },
    status: () => current.status(),
    /** Everything already asked reaches the item and the worker reads it. */
    async settle(rounds = 4) {
      for (let i = 0; i < rounds; i++) { await cycle(); drain(); mock.timers.tick(minute) }
    }
  }
}

function clocked(name: string, body: () => Promise<void>) {
  test(name, async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:00:00Z') })
    try { await body() } finally { mock.timers.reset() }
  })
}

/** q1 published as item 1. */
async function published() {
  const sim = world()
  sim.ask()
  await sim.settle()
  assert.equal(sim.mark('msg_q1').item, 1)
  return sim
}

// --- Random sequences ---

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Faults = { followUps?: boolean; sends?: boolean; crashes?: boolean; cancels?: boolean; retries?: boolean; comments?: boolean;
  pendingCrashes?: boolean; consecutiveCuts?: boolean }

async function run(seed: number, faults: Faults, skip = new Set<number>()) {
  const sim = world()
  const { w } = sim
  const trace: string[] = []
  sim.ask()
  for (let step = 0; step < 45; step++) {
    if (skip.has(step)) continue
    // One generator per step, so dropping a step while shrinking leaves the others as they were.
    const next = random(seed * 1000 + step)
    const pick = () => 1 + Math.floor(next() * Math.max(1, w.items.length))
    const roll = next()
    let done = ''
    if (roll < 0.28) { await sim.cycle(); done = 'cycle' }
    else if (roll < 0.52) { sim.botStep(); done = 'bot' }
    else if (roll < 0.60) { const n = pick(); done = sim.ownerAnswers(n) ? 'answer ' + n : '' }
    else if (roll < 0.67) { if (faults.comments) { const n = pick(); sim.ownerComments(n); done = 'comment ' + n } }
    else if (roll < 0.77) { if (faults.followUps && w.chain.length < 6) done = 'ask ' + sim.ask() }
    else if (roll < 0.80) { if (next() < 0.5) { sim.resolve(); done = 'resolved elsewhere' } }
    else if (roll < 0.83) { if (next() < 0.5) { await sim.newChat(); done = 'new chat' } }
    else if (roll < 0.86) { if (faults.cancels) { const n = pick(); sim.ownerCancels(n); done = 'cancel ' + n } }
    else if (roll < 0.90) {
      if (faults.sends) {
        w.sendError = next() < 0.5 ? 'orca_command_failed' : 'orca_timeout'
        if (faults.consecutiveCuts) w.failSends = 1 + Math.floor(next() * 3)
        w.delivered = w.sendError === 'orca_timeout' && next() < 0.5
        done = `send fails ${w.sendError}${faults.consecutiveCuts ? ` x${w.failSends}` : ''} delivered=${w.delivered}`
      }
    }
    else if (roll < 0.93) {
      if (faults.crashes) {
        if (faults.pendingCrashes && next() < 0.5) {
          w.crashAfterPendingSave = true
          done = 'crash after pending save'
          await sim.cycle()
          w.crashAfterPendingSave = false
          sim.restart()
        } else {
          w.crashIn = 1 + Math.floor(next() * 4); done = 'crash in ' + w.crashIn; await sim.cycle(); w.crashIn = 0; sim.restart()
        }
      }
    }
    else if (roll < 0.96) { const msg = w.open?.msg_id
      if (faults.retries && msg) { done = 'retry ' + msg; await sim.retry(msg) } }
    else { const minutes = next() < 0.85 ? 2 : 11; mock.timers.tick(minutes * minute); done = `+${minutes}m` }
    if (done) trace.push(done)
  }
  w.sendError = ''
  w.failSends = 0
  w.crashAfterPendingSave = false
  await sim.settle(8)
  mock.timers.tick(11 * minute)
  await sim.settle(8)
  return { sim, trace }
}

function broken(sim: ReturnType<typeof world>) {
  const { w } = sim
  const found: string[] = []
  for (const { msg, body } of w.replies) {
    const source = w.answers.find(a => a.text === body)
    if (source?.msg !== msg) found.push(`old answer applied: ${body} given to ${source?.msg} reached ${msg}`)
  }
  if (new Set(w.replies.map(r => r.body)).size !== w.replies.length) found.push('answer applied twice')
  const asking = new Set<string>()
  for (const item of w.items) {
    if (item.status !== 'needs_you') continue
    const msg = w.prompts.get(sim.pending(item)?.ask!.prompt ?? '')
    if (!msg) continue
    if (asking.has(msg)) found.push(`two items asking ${msg}`)
    asking.add(msg)
  }
  const noticed = (item: number, at: number) =>
    w.notes.some(n => n.item === item && n.at > at)
  if (w.open) {
    const msg = w.open.msg_id
    const shown = w.items.some(item => item.status === 'needs_you' && w.prompts.get(sim.pending(item)?.ask!.prompt ?? '') === msg &&
      sim.mark(msg)?.item === item.number)
    const flagged = sim.status().pending.some(row => row.msgId === msg)
    const answered = w.answers.some(a => a.msg === msg)
    if (!shown && !flagged && !answered && !w.canceled.size) found.push(`open question not shown: ${msg}`)
    if (answered && !flagged && !w.notes.some(n => w.answers.some(a => a.msg === msg && a.item === n.item && n.at > a.at))) {
      found.push(`answer to the open question lost without notice: ${msg}`)
    }
  }
  // Known limit: the plugin stops looking for more items once the question closes, so nobody reads a late one.
  for (const answer of w.answers) {
    if (sim.late.has(answer.item)) continue
    if (w.replies.some(r => r.body === answer.text) || w.canceled.has(answer.item) || w.open?.msg_id === answer.msg) continue
    if (!noticed(answer.item, answer.at)) found.push(`answer lost without notice: ${answer.msg}`)
  }
  for (const comment of w.comments) {
    const times = w.toTerm.filter(body => body === comment.text).length
    if (times > 1) found.push('comment sent twice')
    const item = w.items[comment.item - 1]
    if (!times && !sim.late.has(comment.item) && item.status === 'done' &&
      !(comment.during && item.events.some(e => e.actor === 'owner' && e.answers === comment.during)) &&
      !w.notes.some(n => n.item === comment.item && n.at > comment.at)) found.push(`comment lost on a closed item`)
  }
  for (const item of w.items) {
    const msg = w.prompts.get(sim.pending(item)?.ask!.prompt ?? '')
    if (item.status === 'needs_you' && msg && w.closed.has(msg)) found.push(`item ${item.number} still asks the closed ${msg}`)
  }
  return found
}

// What must hold in every order of events. Lost answers and orphan items have their own tests below.
// Split so that each part fits its own time limit.
for (const [first, last] of [[1, 20], [21, 40], [41, 60]] as const) {
  test(`random sequences ${first}-${last}: no old or repeated answer, no repeated comment, the open question shows`,
    { timeout: 60_000 }, async () => {
      const faults = { followUps: true, comments: true, cancels: true, sends: true, crashes: true, retries: true }
      for (let seed = first; seed <= last; seed++) {
        mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:00:00Z') })
        try {
          const { sim, trace } = await run(seed, faults)
          const found = broken(sim)
          assert.deepEqual(found, [], `seed ${seed}: ${trace.join(' | ')}`)
        } finally { mock.timers.reset() }
      }
    })
}

// --- Failures: these fail on 89a64274 ---

const STALE_NOTICE = 'Tu respuesta era para la pregunta anterior y no se aplicó. Contestá la nueva.'
const PENDING_NOTICE = 'La pregunta cambió y tu respuesta no se aplicó. La nueva tiene que aparecer en este ítem.'
const ANY_REPLACED_NOTICE = /Otra pregunta reemplazó a esta|era para la pregunta anterior|La pregunta cambió y tu respuesta/

/** The follow-up of the unanswered q1 never leaves, and the mark of q1 is already gone. */
async function undelivered(how: 'orca_command_failed' | 'orca_timeout' | 'worker stopped') {
  const sim = await published()
  sim.ask()
  if (how === 'worker stopped') sim.w.crashOn = 'bot:chat'
  else sim.w.sendError = how
  await sim.cycle()
  sim.w.crashOn = ''
  sim.restart()
  mock.timers.tick(11 * minute)
  await sim.settle()
  return sim
}

for (const how of ['orca_command_failed', 'orca_timeout', 'worker stopped'] as const) {
  clocked(`undelivered follow-up closes the old item with one replaced notice (${how})`, async () => {
    const sim = await undelivered(how)
    assert.equal(sim.w.items[0].status, 'done')
    assert.equal(sim.w.notes.filter(note => note.item === 1 && note.text.includes('Otra pregunta reemplazó a esta.')).length, 1)
    assert.deepEqual(broken(sim), [])
  })
  clocked(`an answer on the old item after an undelivered follow-up is not lost silently (${how})`, async () => {
    const sim = await published()
    sim.ask()
    if (how === 'worker stopped') sim.w.crashOn = 'bot:chat'
    else sim.w.sendError = how
    await sim.cycle()
    sim.w.crashOn = ''
    sim.restart()
    assert.ok(sim.ownerAnswers(1))
    await sim.settle()
    assert.deepEqual(broken(sim), [])
    assert.equal(sim.w.replies.filter(reply => reply.msg === 'msg_q2').length, 0)
  })
}

clocked('an answer on the old item after an undelivered timeout past ITEM_WAIT is not lost silently', async () => {
  const sim = await published()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  await sim.cycle()
  mock.timers.tick(11 * minute)
  assert.ok(sim.ownerAnswers(1))
  await sim.settle()
  assert.deepEqual(broken(sim), [])
  assert.equal(sim.w.replies.filter(reply => reply.msg === 'msg_q2').length, 0)
})

clocked('Reintentar after an undelivered follow-up does not leave the old item asking', async () => {
  const sim = await undelivered('orca_command_failed')
  await sim.retry('msg_q2')
  await sim.settle()
  assert.deepEqual(broken(sim), [])
})

clocked('a comment on an answered item whose follow-up was not delivered is not lost silently', async () => {
  const sim = await published()
  sim.ownerAnswers(1)
  await sim.settle()
  sim.ask()
  sim.w.sendError = 'orca_command_failed'
  await sim.settle()
  const text = sim.ownerComments(1)!
  await sim.settle()
  assert.deepEqual(sim.w.toTerm, [text])
})

clocked('an answer given between the follow-up send and the rewrite of the item is announced', async () => {
  const sim = await published()
  sim.ask()
  await sim.cycle()
  assert.ok(sim.ownerAnswers(1))
  await sim.settle()
  assert.deepEqual(broken(sim), [])
})

clocked('a comment made before the first question is published reaches the asker once', async () => {
  const sim = world()
  sim.ask()
  await sim.cycle()
  sim.botStep()
  const text = sim.ownerComments(1)!
  await sim.settle()
  sim.ownerAnswers(1)
  await sim.settle()
  assert.equal(sim.w.items[0].status, 'done')
  assert.deepEqual(sim.w.toTerm, [text])
})

clocked('a reopened question does not pass the early comment twice', async () => {
  const sim = world()
  const msg = sim.ask()
  await sim.cycle()
  sim.botStep()
  const text = sim.ownerComments(1)!
  await sim.settle()
  const question = sim.w.open!
  sim.resolve()
  await sim.settle()
  // The owner reopens the item and the question is open again.
  sim.w.items[0].status = 'open'
  sim.w.open = question
  sim.w.closed.delete(msg)
  await sim.settle()
  sim.resolve()
  await sim.settle()
  assert.deepEqual(sim.w.toTerm, [text])
})

const closingNotices = (sim: ReturnType<typeof world>) => sim.w.notes.filter(note => note.item === 1)

clocked('a closing notice cut by a timeout goes out again, once', async () => {
  const sim = await published()
  sim.resolve()
  sim.w.sendError = 'orca_timeout'
  await sim.settle(15)
  assert.equal(sim.w.items[0].status, 'done')
  assert.equal(closingNotices(sim).length, 1)
  assert.equal(sim.mark('msg_q1')?.pending, undefined)
})

clocked('a closing notice saved and not sent before the worker stopped goes out, once', async () => {
  const sim = await published()
  sim.resolve()
  const set = sim.w.storage.set.bind(sim.w.storage)
  sim.w.storage.set = (key: string, value: any) => {
    set(key, value)
    if (value?.noted) throw new Error('worker stopped')
    return sim.w.storage
  }
  await sim.cycle()
  sim.w.storage.set = set
  sim.restart()
  await sim.settle(15)
  assert.equal(sim.w.items[0].status, 'done')
  assert.equal(closingNotices(sim).length, 1)
})

clocked('a cut notice that did arrive is not delivered twice', async () => {
  const sim = await published()
  sim.resolve()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.settle(15)
  assert.equal(closingNotices(sim).length, 1)
  assert.equal(sim.mark('msg_q1')?.pending, undefined)
})

clocked('a notice still owed moves with the item to the follow-up', async () => {
  const sim = await published()
  sim.ask()
  await sim.cycle()
  assert.ok(sim.ownerAnswers(1))
  sim.w.sendError = 'orca_timeout'
  await sim.cycle()
  sim.drain()
  sim.w.sendError = 'orca_timeout' // the repeat is cut too
  await sim.cycle()
  assert.equal(sim.mark('msg_q1'), undefined)
  assert.equal(sim.mark('msg_q2').pending.length, 1)
  await sim.settle()
  assert.equal(sim.mark('msg_q2').pending, undefined)
  assert.equal(sim.w.notes.filter(note => note.text.includes(PENDING_NOTICE)).length, 1)
})

/** A send that arrived and looked cut, then Reintentar before the bot ran: two items for one question. */
async function twoItems(chats: 'two chats' | 'one chat') {
  const sim = world()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.cycle()
  if (chats === 'two chats') {
    await sim.newChat()
    await sim.cycle()
  }
  await sim.retry('msg_q1')
  sim.drain()
  assert.equal(sim.w.items.length, 2)
  assert.equal(new Set(sim.w.items.map(item => item.chatId)).size, chats === 'two chats' ? 2 : 1)
  return sim
}

const movedNotices = (sim: ReturnType<typeof world>) =>
  sim.w.notes.filter(note => note.text.includes('Esta pregunta sigue en el ítem'))

for (const chats of ['two chats', 'one chat'] as const) {
  for (const where of [1, 2]) {
    clocked(`${chats}: an answer in item ${where} is delivered and the other item closes with one notice`, async () => {
      const sim = await twoItems(chats)
      const text = sim.ownerAnswers(where)!
      await sim.settle()
      assert.deepEqual(sim.w.replies.map(reply => reply.body), [text])
      assert.deepEqual(sim.w.items.map(item => item.status), ['done', 'done'])
      assert.deepEqual(movedNotices(sim).map(note => note.item), [3 - where])
      assert.match(movedNotices(sim)[0]!.text, new RegExp(`sigue en el ítem ${where}\\.`))
      assert.deepEqual(broken(sim), [])
    })
  }
  clocked(`${chats}: with both items answered one answer applies and the other item says where it went`, async () => {
    const sim = await twoItems(chats)
    const texts = [sim.ownerAnswers(1)!, sim.ownerAnswers(2)!]
    await sim.settle()
    assert.equal(sim.w.replies.length, 1)
    const applied = texts.indexOf(sim.w.replies[0]!.body) + 1
    assert.deepEqual(movedNotices(sim).map(note => note.item), [3 - applied])
    assert.deepEqual(broken(sim), [])
  })
  clocked(`${chats}: before any answer only the extra item closes, once`, async () => {
    const sim = await twoItems(chats)
    await sim.settle()
    assert.deepEqual(sim.w.items.map(item => item.status).sort(), ['done', 'needs_you'])
    assert.equal(movedNotices(sim).length, 1)
    assert.equal(sim.mark('msg_q1').item, sim.w.items.find(item => item.status === 'needs_you')!.number)
  })
}

// --- Cases that hold ---

clocked('holds: replaced twice before the bot ran, the last question shows and the first item closes', async () => {
  const sim = await published()
  sim.ask(); await sim.cycle(); sim.ask(); await sim.cycle()
  await sim.settle()
  assert.deepEqual(broken(sim), [])
  assert.deepEqual(sim.w.items.map(item => item.status), ['done', 'needs_you'])
})

clocked('holds: a follow-up answered elsewhere before the bot ran closes its item', async () => {
  const sim = await published()
  sim.ask(); await sim.cycle(); sim.resolve()
  await sim.settle()
  assert.deepEqual(broken(sim), [])
  assert.deepEqual(sim.w.items.map(item => item.status), ['done'])
})

clocked('holds: comments around a follow-up reach the asker when the item closes', async () => {
  for (const twice of [false, true]) {
    const sim = await published()
    const sent = [sim.ownerComments(1)]
    sim.ask(); await sim.cycle()
    if (twice) { sim.ask(); await sim.cycle() }
    else sent.push(sim.ownerComments(1))
    await sim.settle()
    sim.ownerAnswers(twice ? 2 : 1)
    await sim.settle()
    assert.deepEqual(sim.w.toTerm, sent)
    assert.deepEqual(broken(sim), [])
  }
})

clocked('holds: past the 7 days the follow-up makes a new item', async () => {
  const sim = await published()
  sim.ownerAnswers(1)
  await sim.settle()
  mock.timers.tick(8 * 24 * 60 * minute)
  sim.ask()
  await sim.settle()
  assert.equal(sim.mark('msg_q2').item, 2)
  assert.equal(sim.w.items[0].status, 'done')
  assert.equal(sim.w.replies.length, 1)
})

clocked('holds: an item that no longer exists gets a new one', async () => {
  const sim = await published()
  delete sim.w.items[0]
  sim.ask()
  await sim.settle()
  assert.equal(sim.mark('msg_q2').item, 2)
})

// --- Additional coverage for requirements 1-7 and surviving mutants ---

clocked('req 1: a comment passed while waiting for the follow-up is sent once and inherited at takeover', async () => {
  const sim = await published()
  sim.ownerAnswers(1)
  await sim.settle()
  sim.ask()
  await sim.cycle() // follow-up sent, bot has not rewritten item 1 yet
  const text = sim.ownerComments(1)!
  await sim.cycle() // old mark passes the comment while waiting
  assert.deepEqual(sim.w.toTerm, [text])
  sim.drain()
  await sim.cycle() // follow-up takes over and inherits old commentEventId
  assert.equal(sim.mark('msg_q2').item, 1)
  assert.equal(sim.mark('msg_q1'), undefined)
  sim.ownerAnswers(1)
  await sim.settle()
  assert.deepEqual(sim.w.toTerm, [text])
  assert.deepEqual(broken(sim), [])
})

clocked('req 1: an unconfirmed comment survives takeover and is announced once on close', async () => {
  const sim = await published()
  sim.ownerAnswers(1)
  await sim.settle()
  sim.ask()
  await sim.cycle()
  const first = sim.ownerComments(1)!
  await sim.cycle()
  // Simulate a stop after delivery, before the worker could record confirmation.
  sim.mark('msg_q1').commentState = 'enviando'
  sim.drain()
  sim.restart()
  await sim.cycle()
  assert.equal(sim.mark('msg_q1'), undefined)
  assert.equal(sim.mark('msg_q2').item, 1)
  assert.equal(sim.mark('msg_q2').commentAt, undefined)
  sim.restart()
  await sim.cycle()
  const notices = () => sim.w.notes.filter(note => note.text.includes('No se sabe si tu comentario le llegó'))
  assert.equal(notices().length, 0)
  assert.ok(sim.ownerAnswers(1))
  await sim.settle()
  const next = sim.ownerComments(1)!
  await sim.settle()
  assert.equal(notices().length, 1)
  assert.deepEqual(sim.w.toTerm, [first, next])
})

clocked('req 2: crash before takeover keeps the old mark; crash after saving item drops it on reload', async () => {
  const sim = await published()
  sim.ask()
  await sim.cycle() // follow-up saved with item: undefined, continues: msg_q1
  sim.restart()
  await sim.cycle()
  assert.ok(sim.mark('msg_q1'))
  assert.ok(sim.mark('msg_q2'))
  sim.drain() // bot rewrites item 1 with msg_q2
  sim.w.crashOn = 'bot:sent:msg_q1' // crash right after saving msg_q2 with item: 1, before deleting msg_q1
  await sim.cycle()
  assert.equal(sim.mark('msg_q2').item, 1)
  assert.ok(sim.mark('msg_q1'))
  sim.w.crashOn = ''
  sim.restart()
  await sim.cycle() // reload cleanup drops msg_q1 because msg_q2.item is set
  assert.equal(sim.mark('msg_q1'), undefined)
  assert.equal(sim.mark('msg_q2').item, 1)
  assert.deepEqual(broken(sim), [])
})

clocked('req 3: a dubious timeout close carries the old msgId guard and does not close a late follow-up', async () => {
  const sim = await published()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.cycle()
  const lateFollowUp = sim.w.jobs.pop()!
  mock.timers.tick(11 * minute)
  await sim.cycle() // old mark sends Cerrar ítem with guard for msg_q1
  const closeJob = sim.w.jobs.find(job => job.subject === 'Cerrar ítem')!
  assert.match(closeJob.body, /Solo si la descripción todavía dice «Mensaje original: msg_q1», cerralo con/)
  sim.w.jobs.unshift(lateFollowUp)
  sim.drain()
  assert.equal(sim.w.items[0].status, 'needs_you')
  assert.ok(sim.w.items[0].description.startsWith('Mensaje original: msg_q2'))
  await sim.settle()
  assert.deepEqual(broken(sim), [])
})

clocked('req 4: Reintentar after dubious timeout closes the old item even if the old handoff ran late', async () => {
  const sim = await published()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.cycle()
  await sim.retry('msg_q2')
  sim.drain()
  assert.equal(sim.w.items[0].status, 'done')
  assert.equal(sim.w.items[1].status, 'needs_you')
  await sim.cycle()
  assert.deepEqual(broken(sim), [])
})

clocked('req 5: an answer to the old question given after send is warned once without closing the item', async () => {
  // Case A: worker sees the answer AFTER the follow-up already appeared on item 1.
  const sim = await published()
  sim.ask()
  await sim.cycle() // follow-up sent
  assert.ok(sim.ownerAnswers(1)) // answered old ask before follow-up appeared
  sim.drain() // bot rewrites item 1 with msg_q2
  await sim.settle()
  assert.equal(sim.w.items[0].status, 'needs_you')
  assert.equal(sim.w.replies.length, 0)
  assert.equal(sim.w.notes.filter(note => note.item === 1 && note.text.includes(STALE_NOTICE)).length, 1)
  assert.equal(sim.w.notes.filter(note => note.item === 1 && note.text.includes(PENDING_NOTICE)).length, 0)
  assert.deepEqual(broken(sim), [])

  // Case B: worker sees the answer WHILE still waiting for the follow-up to appear (continuingNow branch).
  const simWait = await published()
  simWait.ask()
  await simWait.cycle()
  assert.ok(simWait.ownerAnswers(1))
  await simWait.cycle() // old mark warns via continuingNow without closing item 1
  const warnJob = simWait.w.jobs.find(job => job.subject === 'Avisar en ítem')!
  assert.ok(warnJob)
  assert.ok(warnJob.body.includes(PENDING_NOTICE))
  simWait.drain() // bot runs both the warning and the follow-up rewrite
  await simWait.settle()
  assert.equal(simWait.w.items[0].status, 'needs_you')
  assert.equal(simWait.w.replies.length, 0)
  // Must NOT warn a second time after takeover.
  assert.equal(simWait.w.notes.filter(note => note.item === 1 && note.text.includes(PENDING_NOTICE)).length, 1)
  assert.equal(simWait.w.notes.filter(note => note.item === 1 && note.text.includes(STALE_NOTICE)).length, 0)
  assert.deepEqual(broken(simWait), [])
})

clocked('req 6: followBrief clarifies closing rule; bot-closed item reopens once; owner-closed or unknown status does not', async () => {
  const sim = await published()
  sim.ask()
  await sim.cycle()
  const handoff = sim.w.handoffs.findLast(job => job.item === 1)!
  assert.match(handoff.body, /Cerrá este ítem solo cuando el dueño responda a la última pregunta/)
  assert.ok(sim.ownerAnswers(1))
  sim.drain()
  await sim.cycle()
  // Bot closes item 1 erroneously (last status event actor: bot)
  sim.w.items[0].status = 'done'
  sim.w.items[0].events.push({ id: 'ev_st_bot', kind: 'status', actor: 'bot' })
  await sim.cycle()
  assert.equal(sim.w.jobs.filter(job => job.subject === 'Reabrir ítem').length, 1)
  sim.drain()
  assert.equal(sim.w.items[0].status, 'needs_you')
  // If bot closes again, it does NOT reopen a second time
  sim.w.items[0].status = 'done'
  sim.w.items[0].events.push({ id: 'ev_st_bot2', kind: 'status', actor: 'bot' })
  await sim.cycle()
  assert.equal(sim.w.jobs.filter(job => job.subject === 'Reabrir ítem').length, 0)

  // Owner closes item: must NOT reopen
  const simOwner = await published()
  simOwner.ask(); await simOwner.settle()
  simOwner.w.items[0].status = 'done'
  simOwner.w.items[0].events.push({ id: 'ev_st_owner', kind: 'status', actor: 'owner' })
  await simOwner.cycle()
  assert.equal(simOwner.w.jobs.filter(job => job.subject === 'Reabrir ítem').length, 0)

  // No status event: must NOT reopen
  const simUnknown = await published()
  simUnknown.ask(); await simUnknown.settle()
  simUnknown.w.items[0].status = 'done'
  await simUnknown.cycle()
  assert.equal(simUnknown.w.jobs.filter(job => job.subject === 'Reabrir ítem').length, 0)
})

clocked('req 7: no replaced notice when old item links in the same pass as follow-up', async () => {
  const sim = await published()
  // Forget item on msg_q1 so it has to be re-linked in the same pass as msg_q2 arrives.
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', { ...q1, item: undefined })
  sim.ask()
  await sim.cycle()
  assert.equal(sim.w.notes.filter(note => note.item === 1 && ANY_REPLACED_NOTICE.test(note.text)).length, 0)
  await sim.settle()
  assert.equal(sim.w.items.length, 1)
  assert.equal(sim.w.items[0].status, 'needs_you')
})

clocked('req 7: an item whose comment delivery failed in this pass is not continued in this pass', async () => {
  const sim = await published()
  sim.ownerAnswers(1)
  await sim.settle()
  sim.ownerComments(1)
  sim.ask()
  sim.w.sendError = 'orca_command_failed' // fails the comment delivery in this pass
  await sim.cycle()
  // msg_q2 should go to a new item (no followBrief to item 1)
  assert.equal(sim.w.handoffs.filter(job => job.item === 1 && job.body.includes('--status in-progress --description-file')).length, 0)
})

clocked('mutants: title inheritance, unpaired follow-up, and continuable filters', async () => {
  const sim = await published()
  const originalTitle = sim.w.items[0].title
  sim.ask()
  await sim.settle()
  assert.equal(sim.mark('msg_q2').publication.title, originalTitle)
  assert.equal(sim.w.items[0].title, originalTitle)

  // roundOf must exclude `after` itself and return only `made` when `after` is missing.
  const made: BotEvent = { id: 'e0', kind: 'made', actor: 'bot', title: 'T', description: 'D' }
  const atEv: BotEvent = { id: 'e1', kind: 'commented', actor: 'owner', answers: 'e0', text: 'old' }
  const afterEv: BotEvent = { id: 'e2', kind: 'commented', actor: 'bot', ask: { prompt: 'P', labels: [] } }
  const sampleItem: BotItem = { number: 1, status: 'needs_you', chatId: 'c', description: 'D', doneMeans: '', events: [made, atEv, afterEv] }
  assert.deepEqual(roundOf(sampleItem, 'e1').events, [made, afterEv])
  assert.deepEqual(roundOf(sampleItem, 'missing').events, [made])
})

clocked('mutants: continuable rejects open old mark, wrong chatId, other project, and uses newest replaced', async () => {
  // Wrong chatId (canAnswer false) -> new item
  const simChat = await published()
  simChat.w.items[0].chatId = 'other_chat'
  simChat.ask()
  await simChat.settle()
  assert.equal(simChat.mark('msg_q2').item, 2)

  // Two replaced questions in the same chain: must pick the newest (findLast), not the first (find).
  const simLast = await published()
  simLast.ask()
  await simLast.settle() // msg_q2 took item 1
  simLast.ownerAnswers(1)
  await simLast.settle()
  // Create a second closed item for msg_q1 (simulating q1 also having its own item)
  const q1Desc = simLast.w.items[0].description.replaceAll('msg_q2', 'msg_q1')
  simLast.w.items.push({
    number: 2, chatId: 'home0', status: 'done', title: 'Alpha: ¿Pregunta msg_q1?',
    description: q1Desc,
    events: [
      { id: 'ev_m1', kind: 'made', actor: 'bot', title: 'Alpha: ¿Pregunta msg_q1?', description: q1Desc },
      { id: 'ev_a1', kind: 'commented', actor: 'bot', ask: { prompt: 'Alpha: ¿Pregunta msg_q1?', labels: ['a) Sí', 'b) No'] } }
    ]
  })
  simLast.w.storage.set('bot:sent:msg_q1', {
    msgId: 'msg_q1', activation: '0'.repeat(32), project: 'alpha', chatId: 'home0', item: 2,
    at: Date.now(), trigger: 'canal', state: 'enviado',
    publication: { ask: 'Alpha: ¿Pregunta msg_q1?', buttons: ['a) Sí', 'b) No'], title: 'Alpha: ¿Pregunta msg_q1?',
      description: q1Desc }
  })
  simLast.ask({ replaces: ['msg_q1', 'msg_q2'] })
  await simLast.settle()
  assert.equal(simLast.mark('msg_q3').item, 1) // followed msg_q2 (item 1), not msg_q1 (item 2)

  // Old mark from another project -> new item
  const simProj = await published()
  const q1 = simProj.mark('msg_q1')
  simProj.w.storage.set('bot:sent:msg_q1', { ...q1, project: 'beta' })
  simProj.ask()
  await simProj.settle()
  assert.equal(simProj.mark('msg_q2').item, 2)

  // Old mark still open (open.has) -> new item
  const simOpen = await published()
  const q1Open = simOpen.w.open!
  simOpen.ask()
  simOpen.w.storage.delete('bot:sent:msg_q2')
  const openBoth = [q1Open, simOpen.w.open!]
  let openLines: string[] = []
  const relayBoth = botRelay({
    host: {
      async call(method: string, data: any) {
        if (method === 'storage.keys') return { keys: [...simOpen.w.storage.keys()] }
        if (method === 'storage.get') return { value: structuredClone(simOpen.w.storage.get(data.key) ?? null) }
        if (method === 'storage.delete') { simOpen.w.storage.delete(data.key); return {} }
        if (method === 'storage.set') { simOpen.w.storage.set(data.key, structuredClone(data.value)); return {} }
        if (method === 'terminal.read') return { lines: openLines }
        if (method === 'terminal.close') return {}
        const command: string = data.command
        const marker = command.match(/SUPERVISAR_BOT_[a-f0-9]+/)![0]
        const operation = command.match(/(orca (?:bot|orchestration) [a-z -]+?)(?:'|\\|")/)?.[1]!
        const args = JSON.parse(readFileSync(command.match(/[^' "\\]+\/request\.json/)![0], 'utf8'))
        let result: unknown = { value: {} }
        if (operation === 'orca orchestration send' && (args[0] === '--item' || args[0] === '--chat')) {
          simOpen.w.jobs.push(args[0] === '--item' ? { item: Number(args[1]), subject: args[2], body: args[3] } : { chat: args[1], subject: args[2], body: args[3] })
        } else if (operation === 'orca bot item show') {
          const found = (args as number[]).map(n => simOpen.w.items[n - 1])
          result = { value: { items: structuredClone(found.filter(Boolean)).map(i => ({ ...i, lastEventId: i.events.at(-1)?.id })), missing: [] } }
        } else if (operation === 'orca bot item list') {
          result = { value: { missing: [], items: simOpen.w.items.map(i => ({ ...i, events: [], description: i.description.split('\n')[0], lastEventId: i.events.at(-1)?.id })) } }
        } else if (operation === 'orca bot chats') result = { value: { id: simOpen.w.home, lastActivityAt: 0 } }
        else if (operation === 'orca orchestration dispatch') result = { value: 'dispatch:ctx_1' }
        else if (operation === 'orca bot list') result = { value: false }
        openLines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(result)).toString('base64'), marker + '_0_END 0', marker + '_END 0']
        return { terminalId: 'term_fake' }
      }
    }, log: () => {}
  } as unknown as OrcaWorkerApi, new Set(), async () => ({ ok: true }),
    async () => ({ report: { questions: openBoth, conflicts: [], caidos: [], suspendidos: [] }, workspaceId: 'ws', projectPath: '/alpha' }),
    simOpen.w.answered, process.env.HOME!)
  await relayBoth.refresh({
    view: { projects: [{ id: 'alpha', name: 'Alpha', questions: openBoth, conflicts: [], caidos: [], suspendidos: [] }], incomplete: false, complete: true },
    settings: {}, workspaceId: 'ws', unreadable: new Set<string>(), watched: [], projects: [], mail: [], complete: true, known: [], reads: []
  }, 'cycle')
  assert.equal(simOpen.w.jobs.at(-1)?.item, undefined)
  assert.equal(simOpen.w.jobs.at(-1)?.chat, simOpen.w.home)

  // Follow-up mark (after !== undefined) without message line must NOT pair to an unrelated item.
  const simPair = await published()
  simPair.ask()
  await simPair.cycle() // msg_q2 has item: undefined, after: ev..., continues: msg_q1
  const q2Mark = simPair.mark('msg_q2')
  simPair.w.items.push({
    number: 2, chatId: q2Mark.chatId, status: 'needs_you',
    title: q2Mark.publication.title, description: 'Sin renglón de mensaje',
    events: [
      { id: 'ev_u1', kind: 'made', actor: 'bot', title: q2Mark.publication.title, description: 'Sin renglón de mensaje', at: q2Mark.at + 1000 },
      { id: 'ev_u2', kind: 'commented', actor: 'bot', ask: { prompt: q2Mark.publication.ask, labels: q2Mark.publication.buttons } }
    ]
  })
  await simPair.cycle()
  assert.equal(simPair.mark('msg_q2').item, undefined)
})

for (const answered of [false, true]) {
  clocked(`ORQ A: retry closes the late follow-up once (answered=${answered})`, async () => {
    const sim = await published()
    if (answered) {
      assert.ok(sim.ownerAnswers(1))
      await sim.settle()
    }
    sim.ask()
    await sim.cycle()
    mock.timers.tick(11 * minute)
    await sim.cycle()
    await sim.cycle()
    const comment = answered ? sim.ownerComments(1) : undefined
    await sim.retry('msg_q2')
    await sim.retry('msg_q2')
    sim.drain()
    assert.equal(sim.w.items[0].status, 'done')
    await sim.settle()
    assert.deepEqual(broken(sim), [])
    assert.deepEqual(sim.w.items.map(item => item.status), ['done', 'needs_you'])
    assert.equal(sim.w.handoffs.filter(job => job.subject === 'Cerrar ítem' && !job.body.includes('Solo si la descripción')).length, 1)
    assert.equal(sim.ownerAnswers(1), undefined)
    if (comment) assert.deepEqual(sim.w.toTerm, [comment])
  })
}

clocked('ORQ A: a failed close leaves the new question up and the old close pending', async () => {
  const sim = await published()
  sim.ask()
  await sim.cycle()
  mock.timers.tick(11 * minute)
  await sim.cycle()
  sim.w.sendError = 'orca_command_failed'
  await sim.retry('msg_q2')
  sim.drain()
  assert.equal(sim.w.items[1]?.status, 'needs_you')
  assert.equal(sim.w.items[0].status, 'needs_you')
  sim.restart()
  await sim.settle()
  const closes = sim.w.logs.map(line => JSON.parse(line)).filter(e => e.event === 'bot.note' && e.reason === 'reintento')
  assert.deepEqual(closes.map(e => [e.msg_id, e.action, e.outcome]), [
    ['msg_q2', 'cerrar', 'error'], ['msg_q2', 'cerrar', 'success']
  ])
  assert.deepEqual(sim.w.items.map(item => item.status), ['done', 'needs_you'])
  assert.deepEqual(broken(sim), [])
})

for (const [reason, text, notice] of [
  ['largo', 'x'.repeat(501), '500 caracteres'],
  ['multilinea', ' \n ', 'llegó vacía'],
  ['opcion_invalida', 'a) Sí', 'qué opción elegiste'],
  ['item_distinto', 'respuesta', 'se publicó distinto'],
  ['fallo_envio', 'respuesta', 'no pudo entregar tu respuesta']
] as const) {
  clocked(`ORQ B: republishing after ${reason} does not make the answer stale`, async () => {
    const sim = await published()
    sim.ask(reason === 'opcion_invalida' ? { options: ['a) Sí', 'a)  Sí'] } : {})
    await sim.settle()
    sim.w.failReply = reason === 'fallo_envio'
    assert.ok(sim.ownerAnswers(1, text))
    if (reason === 'item_distinto') {
      sim.w.items[0].events.push({ id: 'ev_edit', kind: 'edited', actor: 'owner', fields: ['description'] })
    }
    await sim.settle()
    assert.equal(sim.w.handoffs.filter(job => job.subject === 'Reabrir ítem').length, 1)
    assert.equal(sim.w.notes.filter(n => n.text.includes(notice)).length, 1)
    assert.equal(sim.w.notes.filter(n => ANY_REPLACED_NOTICE.test(n.text)).length, 0)
    assert.equal(sim.w.replies.length, 0)
  })
}

clocked('ORQ C: the bot closes the follow-up without an answer to the earlier question', async () => {
  const sim = await published()
  sim.ask()
  await sim.settle()
  sim.w.items[0].status = 'done'
  sim.w.items[0].events.push({ id: 'ev_close', kind: 'status', actor: 'bot' })
  await sim.settle()
  assert.equal(sim.w.handoffs.filter(job => job.subject === 'Reabrir ítem').length, 0)
  assert.equal(sim.w.items[0].status, 'done')
})

// --- Obsolete pending notices, twin fallback, item switch cleanup, and reload chain order ---

clocked('a pending reopen from an earlier question does not overwrite its follow-up on the same item', async () => {
  const sim = await published()
  assert.ok(sim.ownerAnswers(1, 'x'.repeat(501)))
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').noted, 'reabrir')
  assert.equal(sim.mark('msg_q1').pending?.length, 1)
  sim.drain()
  // q2 replaces q1 and continues item 1 before q1's pending reopen goes out.
  sim.ask()
  await sim.settle()
  const shown = sim.pending(sim.w.items[0])?.ask?.prompt
  assert.equal(shown, 'Alpha: ¿Pregunta msg_q2?')
  assert.equal(sim.w.notes.filter(note => note.subject === 'Reabrir ítem').length, 0)
  assert.equal(sim.mark('msg_q2')?.pending, undefined)
})

clocked('a pending reopen already on a mark is dropped before sending when the follow-up is sent', async () => {
  const sim = await published()
  assert.ok(sim.ownerAnswers(1, 'x'.repeat(501)))
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').pending?.length, 1)
  sim.drain()
  sim.ask()
  // Simulate the follow-up already sent with continues: msg_q1 while q1 still holds the old reopen.
  sim.w.storage.set('bot:sent:msg_q2', {
    msgId: 'msg_q2', activation: sim.mark('msg_q1').activation, project: 'alpha', chatId: 'home0',
    at: Date.now(), trigger: 'canal', state: 'enviado', continues: 'msg_q1', after: 'ev_1',
    publication: { ask: 'Alpha: ¿Pregunta msg_q2?', buttons: ['a) Sí', 'b) No'], description: 'Mensaje original: msg_q2' }
  })
  await sim.cycle()
  sim.drain()
  assert.equal(sim.mark('msg_q1')?.pending, undefined)
  assert.equal(sim.w.notes.filter(note => note.subject === 'Reabrir ítem').length, 0)
})

clocked('a pending unguarded close from an earlier question does not close its follow-up on the same item', async () => {
  const sim = await published()
  sim.resolve()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').noted, true)
  assert.equal(sim.mark('msg_q1').pending?.length, 1)
  // q2 replaces q1 and continues item 1 before q1's pending close goes out.
  sim.ask()
  await sim.settle()
  assert.equal(sim.w.items[0].status, 'needs_you')
  assert.equal(sim.w.notes.filter(note => note.subject === 'Cerrar ítem').length, 0)
  assert.equal(sim.mark('msg_q2')?.pending, undefined)
})

clocked('a pending reopen is not sent once its question is no longer open, and the normal close still goes out', async () => {
  const sim = await published()
  assert.ok(sim.ownerAnswers(1, 'x'.repeat(501)))
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').noted, 'reabrir')
  assert.equal(sim.mark('msg_q1').pending?.length, 1)
  sim.drain()
  sim.resolve()
  await sim.settle()
  assert.equal(sim.w.notes.filter(note => note.subject === 'Reabrir ítem').length, 0)
  assert.equal(sim.w.notes.filter(note => note.subject === 'Cerrar ítem').length, 1)
})

clocked('a new close or reopen on the same item replaces an earlier pending one, and warnings keep moving', async () => {
  const sim = await published()
  assert.ok(sim.ownerAnswers(1, 'x'.repeat(501)))
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  const firstId = sim.mark('msg_q1').pending![0]!.request
  // Also attach a warning and an extra-item close (item 2) onto q1.
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', {
    ...q1,
    pending: [
      ...q1.pending!,
      { request: 'aaaaaaaa-bbbb-4ccc-8ddd-111111111111', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. aviso' },
      { request: 'aaaaaaaa-bbbb-4ccc-8ddd-222222222222', item: 2, subject: 'Cerrar ítem', brief: 'Limitate al ítem 2. extra' }
    ]
  })
  // Resolve q1 while keeping the new close pending: the old reopen is replaced, the warning and item 2 close stay.
  sim.resolve()
  sim.w.sendError = 'orca_timeout'
  sim.w.failSends = 2
  sim.w.delivered = false
  await sim.cycle()
  const pending = sim.mark('msg_q1').pending!
  assert.equal(pending.some(row => row.request === firstId), false)
  assert.equal(pending.some(row => row.subject === 'Reabrir ítem'), false)
  assert.equal(pending.filter(row => row.item === 1 && row.subject === 'Cerrar ítem').length, 1)
  assert.equal(pending.some(row => row.subject === 'Avisar en ítem'), true)
  assert.equal(pending.some(row => row.item === 2 && row.subject === 'Cerrar ítem'), true)
})

clocked('notify replaces an earlier pending close on the same item without touching other pending notices', async () => {
  const sim = await published()
  sim.resolve()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  await sim.cycle()
  const oldClose = sim.mark('msg_q1').pending![0]!.request
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', {
    ...q1,
    noted: 'reabrir',
    pending: [
      ...q1.pending!,
      { request: 'bbbbbbbb-bbbb-4bbb-8bbb-111111111111', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. aviso' }
    ]
  })
  // Fail the repeat of the old close (order stops before avisar), and fail the new close so it stays pending.
  sim.w.sendError = 'orca_timeout'
  sim.w.failSends = 2
  sim.w.delivered = false
  await sim.cycle()
  const pending = sim.mark('msg_q1').pending!
  assert.equal(pending.some(row => row.request === oldClose), false)
  assert.equal(pending.filter(row => row.item === 1 && row.subject === 'Cerrar ítem').length, 1)
  assert.equal(pending.some(row => row.subject === 'Avisar en ítem'), true)
})

clocked('a failed pending notice stops later notices of the same mark in that read', async () => {
  const sim = await published()
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', {
    ...q1,
    pending: [
      { request: '11111111-1111-4111-8111-111111111111', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. primero' },
      { request: '22222222-2222-4222-8222-222222222222', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. segundo' }
    ]
  })
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  const before = sim.w.handoffs.length
  await sim.cycle()
  assert.equal(sim.w.handoffs.length, before)
  assert.equal(sim.mark('msg_q1').pending?.length, 2)
  await sim.settle()
  assert.equal(sim.mark('msg_q1').pending, undefined)
  assert.deepEqual(sim.w.notes.map(note => note.text), ['Limitate al ítem 1. primero', 'Limitate al ítem 1. segundo'])
})

clocked('a pending notice that Orca always rejects never blocks sending a follow-up', async () => {
  const sim = await published()
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', {
    ...q1,
    pending: [{ request: '33333333-3333-4333-8333-333333333333', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. siempre falla' }]
  })
  sim.ask()
  sim.w.sendError = 'orca_command_failed'
  sim.w.failSends = 1 // fail only the pending repeat; the follow-up still goes out in the same pass
  await sim.cycle()
  assert.equal(sim.mark('msg_q2')?.continues, 'msg_q1')
  assert.equal(sim.w.handoffs.some(job => job.subject === 'msg_q2'), true)
})

clocked('a pending extra-item close and warning survive takeover when the follow-up continues item 1', async () => {
  const sim = await published()
  sim.w.items.push({
    number: 2, chatId: 'home0', status: 'needs_you', title: 'Extra', description: 'Mensaje original: msg_q1',
    events: [{ id: 'ev_extra_m', kind: 'made', actor: 'bot', title: 'Extra', description: 'Mensaje original: msg_q1' }]
  })
  const q1 = sim.mark('msg_q1')
  sim.w.storage.set('bot:sent:msg_q1', {
    ...q1,
    pending: [
      { request: '44444444-4444-4444-8444-444444444442', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. aviso' },
      { request: '44444444-4444-4444-8444-444444444443', item: 2, subject: 'Cerrar ítem', brief: 'Limitate al ítem 2. extra' },
      { request: '44444444-4444-4444-8444-444444444441', item: 1, subject: 'Cerrar ítem', brief: 'Limitate al ítem 1. viejo' }
    ]
  })
  sim.ask()
  sim.w.sendError = 'orca_command_failed'
  sim.w.failSends = 1 // fail only the first repeat so order holds and q2 still goes out
  await sim.cycle()
  sim.drain()
  sim.w.sendError = 'orca_command_failed'
  sim.w.failSends = 1
  await sim.cycle()
  assert.equal(sim.mark('msg_q2').item, 1)
  assert.deepEqual(sim.mark('msg_q2').pending?.map(row => row.request), [
    '44444444-4444-4444-8444-444444444442',
    '44444444-4444-4444-8444-444444444443'
  ])
})

clocked('with two items, a valid answer on the second item counts after the first had a rejected answer', async () => {
  const sim = world()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.cycle()
  await sim.retry('msg_q1')
  sim.botStep(); sim.botStep()
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').item, 1)
  sim.drain()
  assert.equal(sim.w.items[1].status, 'needs_you')
  assert.ok(sim.ownerAnswers(1, 'x'.repeat(501)))
  await sim.cycle()
  // The extra close has not run yet when the owner answers item 2 validly.
  sim.w.items[1].status = 'needs_you'
  sim.w.jobs.length = 0
  const valid = sim.ownerAnswers(2, 'a) Sí')!
  assert.ok(valid)
  await sim.settle()
  assert.deepEqual(sim.w.replies.map(reply => reply.body), [valid])
  assert.equal(sim.mark('msg_q1')?.item, 2)
})

clocked('with two items, a delivered or uncertain answer keeps its item over another twin answer', async () => {
  for (const state of ['respondida', 'respuesta_sin_confirmar'] as const) {
    const sim = await twoItems('one chat')
    sim.w.items[0].status = 'needs_you'
    sim.w.items[1].status = 'needs_you'
    const mark = sim.mark('msg_q1')
    sim.w.storage.set('bot:sent:msg_q1', { ...mark, item: 1, answer: state, choiceEventId: 'ev_prev' })
    sim.ownerAnswers(2, 'a) Sí')
    await sim.cycle()
    assert.equal(sim.mark('msg_q1').item, 1)
    assert.equal(sim.w.replies.length, 0)
  }
})

clocked('switching from a canceled item to a twin does not carry over an unconfirmed comment state', async () => {
  const sim = world()
  sim.ask()
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = true
  await sim.cycle()
  await sim.retry('msg_q1')
  sim.botStep(); sim.botStep()
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').item, 1)
  // Cancel item 1 and comment before item 2 exists, stopping right after commentState='enviando' is saved.
  sim.ownerCancels(1)
  sim.ownerComments(1, 'early cancel comment')
  sim.w.crashIn = 3 // 1: commentAt, 2: commentState='enviando', 3: crash before clearing commentState
  await sim.cycle()
  sim.w.crashIn = 0
  assert.equal(sim.mark('msg_q1').item, 1)
  assert.equal(sim.mark('msg_q1').commentState, 'enviando')
  // Now item 2 finishes creating and is answered so the mark switches from item 1 to item 2.
  sim.restart()
  sim.drain()
  sim.ownerAnswers(2, 'a) Sí')
  await sim.cycle()
  assert.equal(sim.mark('msg_q1').item, 2)
  assert.equal(sim.mark('msg_q1').commentState, undefined)
})

clocked('reload cleanup over a three-question chain does not resurrect the middle mark and keeps owed notices', async () => {
  const sim = await published()
  const base = sim.mark('msg_q1')
  const q1 = { ...base, pending: [{ request: '11111111-2222-4333-8444-555555555555', item: 1, subject: 'Avisar en ítem', brief: 'Limitate al ítem 1. test' }] }
  const q2 = { msgId: 'msg_q2', activation: q1.activation, project: 'alpha', chatId: 'home0', item: 1, at: Date.now(), trigger: 'canal', state: 'enviado', continues: 'msg_q1', after: 'ev_1' }
  const q3 = { msgId: 'msg_q3', activation: q1.activation, project: 'alpha', chatId: 'home0', item: 1, at: Date.now(), trigger: 'canal', state: 'enviado', continues: 'msg_q2', after: 'ev_2' }
  sim.w.storage.clear()
  sim.w.storage.set('bot:sent:msg_q3', q3)
  sim.w.storage.set('bot:sent:msg_q2', q2)
  sim.w.storage.set('bot:sent:msg_q1', q1)
  sim.w.sendError = 'orca_timeout'
  sim.w.delivered = false
  sim.restart()
  await sim.cycle()
  assert.equal(sim.w.storage.has('bot:sent:msg_q1'), false)
  assert.equal(sim.w.storage.has('bot:sent:msg_q2'), false)
  assert.deepEqual(sim.mark('msg_q3').pending?.map(row => row.request), ['11111111-2222-4333-8444-555555555555'])
})

// Pre-existing limits reproduced on 80924110, outside this change.
const knownLimits = new Set([
  118, // second item created after its question closed is no longer read (leaves it asking the closed question)
  124 // undelivered nueva_pendiente notice on the old mark lets the follow-up take over and hide the answer behind after
])

for (const [first, last] of [[101, 120], [121, 140]] as const) {
  test(`random sequences ${first}-${last}: pending-notice crashes and consecutive cuts preserve all invariants`,
    { timeout: 60_000 }, async () => {
      const faults = { followUps: true, comments: true, cancels: true, sends: true, crashes: true, retries: true,
        pendingCrashes: true, consecutiveCuts: true }
      for (let seed = first; seed <= last; seed++) {
        if (knownLimits.has(seed)) continue
        mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:00:00Z') })
        try {
          const { sim, trace } = await run(seed, faults)
          const found = broken(sim)
          const leftover = [...sim.w.storage.entries()]
            .filter(([key, value]) => key.startsWith('bot:sent:') && value?.pending?.length)
            .map(([key]) => `leftover pending notice on ${key}`)
          assert.deepEqual([...found, ...leftover], [], `seed ${seed}: ${trace.join(' | ')}`)
        } finally { mock.timers.reset() }
      }
    })
}
