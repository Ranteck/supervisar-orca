import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { botRelay } from '../src/bot-worker'
import type { BotEvent, Question } from '../src/protocol'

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
    notes: [] as { item: number; at: number; text: string }[], handoffs: [] as Job[],
    prompts: new Map<string, string>(), canceled: new Set<number>(),
    // Faults: the next handoff to an item or chat fails; the n-th storage write from now throws.
    sendError: '' as '' | 'orca_command_failed' | 'orca_timeout', delivered: false, crashIn: 0, crashOn: ''
  }
  const id = (prefix: string) => prefix + ++seq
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
      w.notes.push({ item: item.number, at: ++seq, text: d.Comentario })
      return done()
    }
    if (job.subject === 'Enlazar pestaña') return done()
    event(item, { kind: 'commented', actor: 'bot' })
    if (job.subject === 'Cerrar ítem') item.status = 'done'
    w.notes.push({ item: item.number, at: ++seq, text: job.body })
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
      if (method === 'storage.set') { write(data.key); w.storage.set(data.key, structuredClone(data.value)); return {} }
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
          if (w.sendError) {
            if (w.delivered) w.jobs.push(job)
            result = { error: w.sendError }
            w.sendError = ''
          } else {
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
  const api = { host, log: () => {} } as unknown as OrcaWorkerApi
  const report = () => ({ questions: w.open ? [w.open] : [], conflicts: [], caidos: [], suspendidos: [] })
  const relay = () => botRelay(api, new Set(), async (_project, msg, _action, body) => {
    if (w.open?.msg_id !== msg) return { closed: 'replaced', answers: [] }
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
    w, ask, resolve, ownerAnswers, ownerComments, ownerCancels, botStep, drain, cycle, mark, pending,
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

type Faults = { followUps?: boolean; sends?: boolean; crashes?: boolean; cancels?: boolean; retries?: boolean; comments?: boolean }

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
        w.delivered = w.sendError === 'orca_timeout' && next() < 0.5
        done = `send fails ${w.sendError} delivered=${w.delivered}`
      }
    }
    else if (roll < 0.93) { if (faults.crashes) { w.crashIn = 1 + Math.floor(next() * 4); done = 'crash in ' + w.crashIn; await sim.cycle(); w.crashIn = 0; sim.restart() } }
    else if (roll < 0.96) { const msg = w.open?.msg_id
      if (faults.retries && msg) { done = 'retry ' + msg; await sim.retry(msg) } }
    else { const minutes = next() < 0.85 ? 2 : 11; mock.timers.tick(minutes * minute); done = `+${minutes}m` }
    if (done) trace.push(done)
  }
  w.sendError = ''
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
  for (const answer of w.answers) {
    if (w.replies.some(r => r.body === answer.text) || w.canceled.has(answer.item) || w.open?.msg_id === answer.msg) continue
    if (!w.notes.some(n => n.item === answer.item && n.at > answer.at)) found.push(`answer lost without notice: ${answer.msg}`)
  }
  for (const comment of w.comments) {
    const times = w.toTerm.filter(body => body === comment.text).length
    if (times > 1) found.push('comment sent twice')
    const item = w.items[comment.item - 1]
    if (!times && item.status === 'done' && !(comment.during && item.events.some(e => e.actor === 'owner' && e.answers === comment.during)) &&
      !w.notes.some(n => n.item === comment.item && n.at > comment.at)) found.push(`comment lost on a closed item`)
  }
  for (const item of w.items) {
    const msg = w.prompts.get(sim.pending(item)?.ask!.prompt ?? '')
    if (item.status === 'needs_you' && msg && w.closed.has(msg)) found.push(`item ${item.number} still asks the closed ${msg}`)
  }
  return found
}

// What must hold in every order of events. Lost answers and orphan items have their own tests below.
test('random sequences: no old or repeated answer, no repeated comment, the open question shows', { timeout: 60_000 }, async () => {
  const faults = { followUps: true, comments: true, cancels: true, sends: true, crashes: true, retries: true }
  for (let seed = 1; seed <= 60; seed++) {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T12:00:00Z') })
    try {
      const { sim, trace } = await run(seed, faults)
      const found = broken(sim).filter(line => !/lost without notice|still asks|comment lost/.test(line))
      assert.deepEqual(found, [], `seed ${seed}: ${trace.join(' | ')}`)
    } finally { mock.timers.reset() }
  }
})

// --- Failures: these fail on 89a64274 ---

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
  clocked(`an answer on the old item after an undelivered follow-up is not lost silently (${how})`, async () => {
    const sim = await undelivered(how)
    assert.equal(sim.w.items[0].status, 'needs_you') // still asking q1
    assert.ok(sim.ownerAnswers(1))
    await sim.settle()
    assert.deepEqual(broken(sim), [])
  })
}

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
