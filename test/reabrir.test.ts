import './isolated-orca.fixture.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { mock } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { reopener } from '../src/reabrir'
import type { Dormant, Snapshot } from '../src/protocol'

const input = { project: 'alpha', run: 'run_lost' }
async function fixture(action: (env: Awaited<ReturnType<typeof setup>>) => Promise<void>, mount = mountStarted) {
  const env = await setup(mount)
  try { await action(env) }
  finally {
    env.releaseAll()
    await env.worker.deactivate()
    process.env.HOME = env.previousHome
    rmSync(env.root, { recursive: true, force: true })
  }
}
async function setup(mount: typeof mountStarted) {
  const previousHome = process.env.HOME!
  const root = mkdtempSync(join(tmpdir(), 'reopen-'))
  process.env.HOME = root
  const lost = join(root, 'lost')
  mkdirSync(lost)
  mkdirSync(join(root, '.claude/projects/fixture'), { recursive: true })
  writeFileSync(join(root, '.claude/projects/fixture/session-1.jsonl'), '')
  const row = { run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-22T00:00:00Z',
    session: 'session-1', profile: 'claude', worktree: lost, status: 'inactive',
    intent: 'intent/lost/intent.md', effort: 'medium', questions: [] }
  const report = { questions: [], conflicts: [], caidos: [row], suspendidos: [] as (typeof row)[] }
  const workspaces = [
    { id: 'main', projectId: 'alpha', hostId: 'local', path: root, kind: 'worktree', name: 'main', branch: 'main' },
    { id: 'lost', projectId: 'alpha', hostId: 'local', path: lost, kind: 'worktree', name: 'lost', branch: 'feat/lost' }
  ]
  const terminals: { id: string; workspace: string; title?: string }[] = []
  const agents: { terminalId: string | null; sessionId?: string; workspace: string; title?: string }[] = []
  const reads: string[] = []
  const sent: { terminalId: string; text: string; enter?: boolean }[] = []
  const active: string[] = []
  const pauses: number[] = []
  let onWake: (() => void) | undefined
  let onWait: ((count: number) => void) | undefined
  let send: () => { accepted: boolean } = () => ({ accepted: true })
  const created: { title: string; command: string; workspaceId: string }[] = []
  const focused: string[] = []
  let lines: string[] = []
  let failList = false
  let truncateWorkspaces = false
  let truncateTerminals = false
  let beforeRead: (() => void) | undefined
  const gates: Record<string, Promise<void> | undefined> = {}
  const held: string[] = []
  const releases: (() => void)[] = []
  async function pass(method: string) {
    if (!gates[method]) return
    held.push(method)
    await gates[method]
  }
  let failCreate = false
  let focusResult = true
  let focusThrows = false
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'project.list': { projects: [{ id: 'alpha', path: root, name: 'alpha', kind: 'git', hostId: 'local' }], truncated: false },
      'workspace.list': () => ({ workspaces, truncated: truncateWorkspaces }),
      'settings.get': { settings: {} },
      'storage.keys': { keys: [] },
      'statusBar.update': async () => { await pass('statusBar.update'); return {} },
      'agents.list': ({ workspaceId }) => {
        if (failList && workspaceId === 'main') throw new Error('listing failed')
        return { agents: agents.filter(agent => agent.workspace === workspaceId).map(agent => ({
          agent: 'claude', title: 'orq-lost', state: 'working', stateStartedAt: 0, ...agent
        })) }
      },
      'terminal.list': ({ workspaceId }) => ({ terminals: terminals.filter(terminal => terminal.workspace === workspaceId), truncated: truncateTerminals }),
      'terminal.create': (args) => {
        if (args.title === 'Supervisar · lectura') {
          beforeRead?.()
          const marker = args.command.match(/SUPERVISAR_[a-f0-9]{32}/)![0]
          lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(report)).toString('base64'), marker + '_0_END 0', marker + '_END 0']
          return { terminalId: 'term_read' }
        }
        created.push(args)
        if (failCreate) throw Object.assign(new Error('create timed out'), { code: 'timeout' })
        const id = 'term_new_' + created.length
        terminals.push({ id, workspace: args.workspaceId, title: args.title })
        return { terminalId: id }
      },
      'terminal.read': async ({ terminalId }) => {
        if (terminalId !== 'term_read') {
          reads.push(terminalId)
          onWake?.()
          return { lines: ['SECRETO DE LA TERMINAL'], truncated: false }
        }
        const read = lines; await pass('terminal.read'); return { lines: read, truncated: false }
      },
      'workspace.readContext': () => ({ branch: 'feat/lost', displayName: 'lost', terminals: active.map(id => ({ id })) }),
      'terminal.sendText': (args) => { sent.push(args); return send() },
      'terminal.close': { closed: true },
      'terminal.focus': ({ terminalId }) => {
        focused.push(terminalId)
        if (focusThrows) throw Object.assign(new Error('focus failed'), { code: 'timeout' })
        return { focused: focusResult }
      }
    }
  })
  const worker = await mount({ ...main, default: (orca: OrcaWorkerApi) => main.default(orca, undefined, join(root, 'state'),
    async (ms: number) => { pauses.push(ms); onWait?.(pauses.length) }) }, { host })
  return { root, lost, previousHome, worker, report, row, workspaces, terminals, agents, created, focused,
    reopen: (params: unknown = input) => worker.request('reabrir', params),
    reads, sent, active, pauses, onWake: (callback: () => void) => { onWake = callback },
    onWait: (callback: (count: number) => void) => { onWait = callback },
    onSend: (callback: () => { accepted: boolean }) => { send = callback },
    onRead: (callback: () => void) => { beforeRead = callback },
    releaseAll: () => { for (const open of releases) open() },
    hold: (method: 'terminal.read' | 'statusBar.update') => {
      let open!: () => void
      gates[method] = new Promise<void>(resolve => { open = resolve })
      releases.push(open)
      return {
        reached: async () => {
          const deadline = process.hrtime.bigint() + 30_000_000_000n
          while (!held.includes(method)) {
            if (process.hrtime.bigint() > deadline) throw new Error('fixture: the read never reached ' + method)
            await new Promise<void>(resolve => setImmediate(resolve))
          }
        },
        release: () => { gates[method] = undefined; open() }
      }
    },
    truncateWorkspaces: () => { truncateWorkspaces = true }, truncateTerminals: () => { truncateTerminals = true },
    failListing: () => { failList = true }, failCreation: () => { failCreate = true },
    unfocused: () => { focusResult = false }, failFocus: () => { focusThrows = true } }
}
test('reabrir creates the original session in its workspace, focuses it and logs the outcome', () => fixture(async env => {
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.equal(env.created.length, 1)
  assert.equal(env.created[0].workspaceId, 'lost')
  assert.equal(env.created[0].title, 'orq-lost')
  assert.match(env.created[0].command, /'claude' '--resume' 'session-1' '--effort' 'medium' '--autocompact' '500k' '--'/)
  assert.match(env.created[0].command, /orca orchestration run-use --id run_lost.*supervisar.*mensajes sin leer.*alta de nuevo/)
  assert.deepEqual(env.focused, ['term_new_1'])
  assert.ok(env.worker.logs.some(line => line.includes('panel.reopen') && line.includes('"opened":true') && line.includes('"focused":true')))
}))
test('focused reopen removes only the selected fallen row until the next read', () => fixture(async env => {
  const { mock } = await import('node:test')
  env.report.caidos.push({ ...env.row, run: 'run_other' })
  const runs = async () => (await env.worker.request('pendientes')).projects[0].caidos.map(row => row.run)
  assert.deepEqual(await runs(), ['run_lost', 'run_other'])
  const postsBefore = env.worker.posts.length
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.deepEqual(await runs(), ['run_other'])
  assert.ok(env.worker.posts.slice(postsBefore).some(post => post.event === 'pendientes.changed' && post.payload.ok))
  const now = performance.now()
  const clock = mock.method(performance, 'now', () => now + 61_000)
  try {
    assert.deepEqual(await runs(), ['run_lost', 'run_other'])
  } finally { clock.mock.restore() }
}))

test('focusing a live session publishes the cached removal without another read', () => fixture(async env => {
  const { readAfterBotRefresh } = await import('./bot-refresh.fixture.ts')
  await readAfterBotRefresh(env.worker)
  env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'main' })
  const postsBefore = env.worker.posts.length
  const readsBefore = env.worker.logs.filter(line => line.includes('"event":"panel.refresh"')).length
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.worker.posts.slice(postsBefore), [{ event: 'pendientes.changed', payload: { ok: true } }])
  assert.equal((await env.worker.request('pendientes')).projects[0].caidos.length, 0)
  assert.equal(env.worker.logs.filter(line => line.includes('"event":"panel.refresh"')).length, readsBefore)
}))

test('unfocused reopen keeps the fallen row', () => fixture(async env => {
  env.unfocused()
  assert.deepEqual(await env.reopen(), { opened: true, focused: false })
  assert.deepEqual((await env.worker.request('pendientes')).projects[0].caidos.map(row => row.run), ['run_lost'])
}))

test('simultaneous same-run requests share the result and aliases share the terminal', () => fixture(async env => {
  env.report.caidos.push({ ...env.row, run: 'run_alias' })
  const results = await Promise.all([env.reopen(), env.reopen(), env.reopen({ ...input, run: 'run_alias' })])
  assert.deepEqual(results.slice(0, 2), [{ opened: true, focused: true }, { opened: true, focused: true }])
  assert.equal(env.created.length, 1)
}))
test('focuses a live session in the main workspace without creating', () => fixture(async env => {
  env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'main' })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.focused, ['term_live'])
  assert.equal(env.created.length, 0)
}))
test('false focus does not recreate; a removed remembered terminal does', () => fixture(async env => {
  env.unfocused()
  assert.deepEqual(await env.reopen(), { opened: true, focused: false })
  assert.deepEqual(await env.reopen(), { opened: false, focused: false })
  assert.equal(env.created.length, 1)
  env.terminals.length = 0
  assert.deepEqual(await env.reopen(), { opened: true, focused: false })
  assert.equal(env.created.length, 2)
}))
test('a stale fallen row is rejected after rereading', () => fixture(async env => {
  await env.worker.request('pendientes')
  env.report.caidos.length = 0
  await assert.rejects(env.reopen(), /Este trabajo cambió desde la última lectura\. Actualizá \(⟳\)\./)
  assert.equal(env.created.length, 0)
}))
test('missing worktree falls back to the main workspace and tells the session', () => fixture(async env => {
  rmSync(env.lost, { recursive: true })
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.equal(env.created[0].workspaceId, 'main')
  assert.ok(env.created[0].command.includes('Tu carpeta ' + env.lost + ' ya no está disponible'))
}))
for (const [session, profile, blocked] of [
  [null, null, 'sin_sesion'], ['session-1', null, 'sin_perfil'], ['missing', 'claude', 'sin_conversacion'],
  ['session-1', 'claude-personal', 'sin_conversacion']
] as const) {
  test('blocked ' + blocked + ' for ' + profile, () => fixture(async env => {
    Object.assign(env.row, { session, profile })
    const view = await env.worker.request('pendientes')
    assert.equal(view.projects[0].caidos[0].blocked, blocked)
    await assert.rejects(env.reopen())
    assert.equal(env.created.length, 0)
  }))
}
test('a background project never reopens from the panel, where the tab would run unisolated', () => fixture(async env => {
  await env.worker.request('pendientes')
  // The level changed after the panel read the row: only the fresh read knows.
  Object.assign(env.report, { nivel: 'segundo-plano' })
  await assert.rejects(env.reopen(), /segundo plano/)
  const view = await env.worker.request('pendientes', { refresh: true })
  assert.equal(view.projects[0].caidos[0].blocked, 'segundo_plano')
  await assert.rejects(env.reopen(), /segundo plano/)
  assert.equal(env.created.length, 0)
}))
test('an unknown level never reopens', () => fixture(async env => {
  Object.assign(env.report, { nivel: 'otro' })
  await assert.rejects(env.reopen())
  assert.equal(env.created.length, 0)
}))
test('a project in focus reopens', () => fixture(async env => {
  Object.assign(env.report, { nivel: 'foco' })
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
}))
test('old estado uses high effort without breaking the project', () => fixture(async env => {
  delete (env.row as Partial<typeof env.row>).effort
  const view = await env.worker.request('pendientes')
  assert.equal(view.projects[0].caidos[0].effort, 'high')
  assert.equal(view.projects[0].caidos[0].blocked, null)
  await env.reopen()
  assert.match(env.created[0].command, /'--effort' 'high'/)
}))
test('invalid request fields and ids are rejected before creating', () => fixture(async env => {
  for (const params of [{ ...input, extra: true }, { ...input, run: 'bad' }, { ...input, project: '\n' }]) {
    await assert.rejects(env.reopen(params), (error: any) => error.code === 'invalid_params')
  }
  assert.equal(env.created.length, 0)
}))
test('listing failure prevents creation', () => fixture(async env => {
  env.failListing()
  await assert.rejects(env.reopen(), /listar/i)
  assert.equal(env.created.length, 0)
}))
test('ambiguous creation failure asks to check before retrying', () => fixture(async env => {
  env.failCreation()
  await assert.rejects(env.reopen(), /antes de reintentar/i)
  assert.equal(env.created.length, 1)
}))

test('simultaneous aliases never repeat an unconfirmed creation', () => fixture(async env => {
  env.report.caidos.push({ ...env.row, run: 'run_alias' })
  env.failCreation()
  const results = await Promise.allSettled([env.reopen(), env.reopen({ ...input, run: 'run_alias' })])
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected'])
  assert.equal(env.created.length, 1)
}))

test('a profile lookup error is reported instead of missing conversation', () => fixture(async env => {
  rmSync(join(env.root, '.claude/projects'), { recursive: true })
  writeFileSync(join(env.root, '.claude/projects'), '')
  const view = await env.worker.request('pendientes')
  assert.match(view.projects[0].error, /comprobar la conversación/i)
  assert.ok(env.worker.logs.some(line => line.includes('conversation_read_failed')))
  await assert.rejects(env.reopen(), /No se pudo comprobar el estado del trabajo\. Actualizá \(⟳\) y probá de nuevo\./)
  assert.equal(env.created.length, 0)
}))

test('remembered shell expires after startup unless an agent occupies it', () => fixture(async env => {
  const now = Date.now
  const start = now()
  try {
    await env.reopen()
    Date.now = () => start + 61_000
    env.agents.push({ terminalId: 'term_new_1', workspace: 'lost' })
    assert.deepEqual(await env.reopen(), { opened: false, focused: true })
    env.agents.length = 0
    await assert.rejects(env.reopen(), /Cerrala en Orca/)
    assert.deepEqual(env.reads, ['term_new_1'])
    assert.equal(env.pauses.length, 30)
    assert.equal(env.created.length, 1)
  } finally { Date.now = now }
}))

test('unconfirmed creation blocks retry unless the session is visible', () => fixture(async env => {
  await env.worker.request('pendientes')
  env.failCreation()
  await assert.rejects(env.reopen(), (error: any) => error.code === 'timeout')
  await assert.rejects(env.reopen(), (error: any) => error.code === 'timeout')
  assert.equal(env.created.length, 1)
  assert.ok(env.worker.logs.some(line => line.includes('"cause_code":"timeout"')))
  env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'lost' })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
}))

test('focus exception after opening degrades but existing tab focus still rejects', () => fixture(async env => {
  env.failFocus()
  assert.deepEqual(await env.reopen(), { opened: true, focused: false })
  assert.ok(env.worker.logs.some(line => line.includes('"outcome":"degraded"') && line.includes('"operation":"terminal.focus"') && line.includes('"code":"timeout"')))
  await assert.rejects(env.reopen(), /No se pudo ir a la pestaña\./)
  assert.equal(env.created.length, 1)
}))

test('real readEstado projection preserves effort and readProjectState propagates conversation errors', () => fixture(async env => {
  const { execFileSync } = await import('node:child_process')
  const { readProjectState } = await import('../src/fuentes.ts')
  execFileSync('git', ['init', '-q', env.root])
  mkdirSync(join(env.root, '.git/supervisar'))
  writeFileSync(join(env.root, '.git/supervisar/run'), 'run_sup')
  const estado = join(env.root, 'estado')
  writeFileSync(estado, 'print(' + JSON.stringify(JSON.stringify(env.report)) + ')')
  const shim = join(env.root, 'shim')
  mkdirSync(shim)
  const orca = { host: { call: async (method: string) => {
    if (method === 'project.list') return { projects: [{ id: 'alpha', path: env.root, name: 'alpha', kind: 'git', hostId: 'local' }], truncated: false }
    if (method === 'workspace.list') return { workspaces: env.workspaces, truncated: false }
    if (method === 'settings.get') return { settings: {} }
    throw new Error(method)
  } } } as unknown as OrcaWorkerApi
  const read = () => readProjectState(orca, 'alpha', 'msg_alta', new Set(), estado, shim)
  assert.equal((await read()).report.caidos[0].effort, 'medium')
  writeFileSync(estado, 'print(' + JSON.stringify(JSON.stringify({ ...env.report, nivel: 'segundo-plano' })) + ')')
  assert.equal((await read()).report.caidos[0].blocked, 'segundo_plano')
  writeFileSync(estado, 'print(' + JSON.stringify(JSON.stringify(env.report)) + ')')
  const python = join(shim, 'python3')
  for (const [command, code] of [
    ['kill -TERM $$', 'process_killed'],
    ['exec /usr/bin/head -c 2000000 /dev/zero', 'output_too_large']
  ]) {
    writeFileSync(python, '#!/bin/sh\n' + command, { mode: 0o755 })
    await assert.rejects(read(), (error: any) => error.code === code)
  }
  rmSync(python)
  const previousPath = process.env.PATH
  try {
    process.env.PATH = shim
    await assert.rejects(read(), (error: any) => error.code === 'command_not_found')
  } finally { process.env.PATH = previousPath }
  rmSync(join(env.root, '.claude/projects'), { recursive: true })
  writeFileSync(join(env.root, '.claude/projects'), '')
  await assert.rejects(read(), (error: any) => error.code === 'conversation_read_failed')
}))


test('active session without terminal prevents creation', () => fixture(async env => {
  env.agents.push({ terminalId: null, sessionId: 'session-1', workspace: 'main' })
  await assert.rejects(env.reopen(), /La sesión ya está abierta, pero Orca no dice en qué pestaña\. Buscala en Orca\./)
  assert.equal(env.created.length, 0)
}))

test('session starting during fresh state read is focused', () => fixture(async env => {
  await env.worker.request('pendientes')
  env.onRead(() => env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'lost' }))
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.focused, ['term_live'])
  assert.equal(env.created.length, 0)
}))

for (const [field, value] of [['session', 'session-2'], ['profile', 'claude-personal']] as const) {
  test('fresh row with changed ' + field + ' prevents creation', () => fixture(async env => {
    await env.worker.request('pendientes')
    mkdirSync(join(env.root, '.claude-personal/projects/x'), { recursive: true })
    writeFileSync(join(env.root, '.claude-personal/projects/x/session-1.jsonl'), '')
    writeFileSync(join(env.root, '.claude/projects/fixture/session-2.jsonl'), '')
    env.row[field] = value
    await assert.rejects(env.reopen(), /Este trabajo cambió desde la última lectura\. Actualizá \(⟳\)\./)
    assert.equal(env.created.length, 0)
  }))
}

test('truncated workspace listing prevents creation', () => fixture(async env => {
  await env.worker.request('pendientes')
  env.truncateWorkspaces()
  await assert.rejects(env.reopen(), /listar todos los workspaces/)
  assert.equal(env.created.length, 0)
}))

test('truncated terminal listing without remembered terminal prevents recreation', () => fixture(async env => {
  await env.reopen()
  env.terminals.length = 0
  env.truncateTerminals()
  await assert.rejects(env.reopen(), /listar todas las pestañas/)
  assert.equal(env.created.length, 1)
}))

test('personal profile resumes with the personal executable', () => fixture(async env => {
  mkdirSync(join(env.root, '.claude-personal/projects/x'), { recursive: true })
  writeFileSync(join(env.root, '.claude-personal/projects/x/session-1.jsonl'), '')
  env.row.profile = 'claude-personal'
  await env.reopen()
  assert.match(env.created[0].command, /^'claude-personal' '--resume'/)
}))

test('remembered row no longer fallen still focuses live session', () => fixture(async env => {
  const { mock } = await import('node:test')
  await env.reopen()
  env.agents.push({ terminalId: 'term_new_1', sessionId: 'session-1', workspace: 'lost' })
  env.report.caidos.length = 0
  const now = performance.now()
  const clock = mock.method(performance, 'now', () => now + 61_000)
  try {
    const view = await env.worker.request('pendientes')
    assert.equal(view.projects[0].caidos.length, 0)
    assert.deepEqual(await env.reopen(), { opened: false, focused: true })
    assert.equal(env.created.length, 1)
  } finally { clock.mock.restore() }
}))

const question = { msg_id: 'msg_q1', orchestrator: 'orq-lost', created_at: '2026-12-22T00:00:00Z', question: '¿Sigo?',
  summary: '', options: [], options_text: '', recommended: null, context: '', terminal: null }

for (const [stage, method] of [['snapshot', 'terminal.read'], ['vigilar', 'statusBar.update']] as const) {
  test('a read already in ' + stage + ' cannot bring a reopened row back; a later one can', () => fixture(async env => {
    const { mock } = await import('node:test')
    const { readAfterBotRefresh } = await import('./bot-refresh.fixture.ts')
    await readAfterBotRefresh(env.worker)
    env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'main' })
    const now = performance.now()
    let elapsed = 61_000
    const clock = mock.method(performance, 'now', () => now + elapsed)
    try {
      const gate = env.hold(method)
      const stale = env.worker.request('pendientes')
      await gate.reached()
      // The test kit answers panel requests in order, so the held read goes first.
      const reopened = env.reopen()
      while (!env.worker.logs.some(line => line.includes('"event":"panel.reopen"'))) await new Promise<void>(resolve => setImmediate(resolve))
      await new Promise<void>(resolve => setImmediate(resolve))
      gate.release()
      assert.deepEqual(await reopened, { opened: false, focused: true })
      assert.equal((await stale).projects[0].caidos.length, 0)
      assert.equal((await env.worker.request('pendientes')).projects[0].caidos.length, 0)
      elapsed = 122_000
      assert.deepEqual((await env.worker.request('pendientes')).projects[0].caidos.map(row => row.run), ['run_lost'])
    } finally { clock.mock.restore() }
  }))
}

test('reopening a live session schedules the read that brings its questions back', () => fixture(async env => {
  const { mock } = await import('node:test')
  const { readAfterBotRefresh } = await import('./bot-refresh.fixture.ts')
  Object.assign(env.row, { questions: [question] })
  await readAfterBotRefresh(env.worker)
  env.agents.push({ terminalId: 'term_live', sessionId: 'session-1', workspace: 'main' })
  const reads = () => env.worker.logs.filter(line => line.includes('"event":"panel.refresh"')).length
  const before = reads()
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await env.reopen()
    Object.assign(env.report, { caidos: [], questions: [question] })
    mock.timers.tick(60_000)
    for (let turn = 0; reads() === before && turn < 1000; turn++) await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(reads(), before + 1)
    const view = await env.worker.request('pendientes')
    assert.deepEqual(view.projects[0].questions.map(item => item.msg_id), ['msg_q1'])
  } finally { mock.timers.reset() }
}))

const suspend = (env: { report: { caidos: unknown[]; suspendidos: unknown[] } }) => {
  env.report.suspendidos.push(...env.report.caidos.splice(0))
}

test('a suspended job reopens and leaves its list', () => fixture(async env => {
  suspend(env)
  assert.equal((await env.worker.request('pendientes')).projects[0].suspendidos.length, 1)
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.equal(env.created.length, 1)
  assert.equal((await env.worker.request('pendientes')).projects[0].suspendidos.length, 0)
}))

test('a job paused between the two reads is still reopenable', () => fixture(async env => {
  await env.worker.request('pendientes')
  suspend(env)
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.equal(env.created.length, 1)
}))

test('a suspended job keeps the same blocks', () => fixture(async env => {
  suspend(env)
  Object.assign(env.report, { nivel: 'segundo-plano' })
  await assert.rejects(env.reopen(), /segundo plano/)
  assert.equal((await env.worker.request('pendientes', { refresh: true })).projects[0].suspendidos[0].blocked, 'segundo_plano')
  assert.equal(env.created.length, 0)
}))

type Env = Awaited<ReturnType<typeof setup>>
const asleep = (env: Env, id = 'term_asleep', workspace = 'lost', title = 'orq-lost') =>
  env.terminals.push({ id, workspace, title })
// Orca gives a woken tab a new terminal id.
const wakes = (env: Env, workspace = 'lost') => env.onWake(() => {
  env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', workspace })
  env.active.push('term_awake')
})
const wakesUnseen = (env: Env) => env.onWake(() => env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', workspace: 'lost' }))
const reopenLog = (env: Env) => JSON.parse(env.worker.logs.filter(line => line.includes('"event":"panel.reopen"')).at(-1)!)
const notReturned = /La pestaña de este trabajo sigue en Orca, pero no volvió\. Cerrala en Orca\./

test('a sleeping tab is woken, focused and told once to resume', () => fixture(async env => {
  asleep(env)
  wakes(env)
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.reads, ['term_asleep'])
  assert.deepEqual(env.focused, ['term_awake'])
  assert.equal(env.created.length, 0)
  assert.equal(env.sent.length, 1)
  assert.equal(env.sent[0].terminalId, 'term_awake')
  assert.equal(env.sent[0].enter, true)
  assert.match(env.sent[0].text, /^El usuario reabrió tu pestaña.*run-use --id run_lost.*seguí con lo pendiente\.$/)
  const log = reopenLog(env)
  assert.deepEqual([log.outcome, log.woke, log.notified, log.opened], ['success', true, true, false])
  assert.ok(env.worker.logs.every(line => !line.includes('SECRETO') && !line.includes('El usuario reabrió')))
}))

test('a sleeping tab in the main workspace is told that its folder is gone', () => fixture(async env => {
  rmSync(env.lost, { recursive: true })
  asleep(env, 'term_asleep', 'main')
  wakes(env, 'main')
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.ok(env.sent[0].text.includes('Tu carpeta ' + env.lost + ' ya no está disponible'))
}))

test('tabs with another title or another session are not candidates', () => fixture(async env => {
  asleep(env, 'term_alike', 'lost', 'orq-lost-2')
  asleep(env, 'term_other')
  env.agents.push({ terminalId: 'term_other', sessionId: 'session-9', workspace: 'lost' })
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.deepEqual(env.reads, [])
  assert.equal(env.created.length, 1)
}))

test('several candidate tabs: none is woken and nothing is created', () => fixture(async env => {
  asleep(env)
  asleep(env, 'term_asleep_2')
  await assert.rejects(env.reopen(), /Hay varias pestañas de este trabajo en Orca\. Cerrá las que sobran\./)
  assert.deepEqual(env.reads, [])
  assert.equal(env.created.length, 0)
}))

test('a truncated tab listing neither wakes nor creates', () => fixture(async env => {
  asleep(env)
  env.truncateTerminals()
  await assert.rejects(env.reopen(), /listar todas las pestañas/)
  assert.deepEqual(env.reads, [])
  assert.equal(env.created.length, 0)
}))

test('a tab that never comes back is left alone after 30 one-second waits', () => fixture(async env => {
  asleep(env)
  await assert.rejects(env.reopen(), notReturned)
  assert.deepEqual(env.pauses, Array(30).fill(1000))
  assert.equal(env.created.length, 0)
  assert.equal(env.sent.length, 0)
  assert.equal(reopenLog(env).code, 'wake_timeout')
}))

test('a tab that cannot be read is left alone', () => fixture(async env => {
  asleep(env)
  env.onWake(() => { throw Object.assign(new Error('read failed'), { code: 'action_failed' }) })
  await assert.rejects(env.reopen(), notReturned)
  assert.equal(env.created.length, 0)
  const log = reopenLog(env)
  assert.deepEqual([log.code, log.cause_code], ['wake_failed', 'action_failed'])
}))

test('a tab that wakes with another session is not touched and the right one is created', () => fixture(async env => {
  asleep(env)
  env.onWake(() => env.agents.push({ terminalId: 'term_wrong', sessionId: 'session-9', workspace: 'lost' }))
  assert.deepEqual(await env.reopen(), { opened: true, focused: true })
  assert.deepEqual(env.focused, ['term_new_1'])
  assert.equal(env.sent.length, 0)
  assert.deepEqual([reopenLog(env).woke, reopenLog(env).woke_other], [true, true])
}))

test('a session that was already in another tab with that title does not count as the woken one', () => fixture(async env => {
  asleep(env)
  env.agents.push({ terminalId: 'term_old', sessionId: 'session-9', workspace: 'lost' })
  env.onWait(count => {
    if (count !== 2) return
    env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', workspace: 'lost' })
    env.active.push('term_awake')
  })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.focused, ['term_awake'])
}))

test('the message waits until the workspace is active', () => fixture(async env => {
  asleep(env)
  wakesUnseen(env)
  env.onWait(count => { if (count === 3) env.active.push('term_awake') })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.equal(env.sent.length, 1)
}))

for (const [name, arrange, focused, operation, code] of [
  ['the workspace never becomes active', wakesUnseen, true, 'workspace.readContext', 'workspace_not_active'],
  ['focus is refused', (env: Env) => { wakes(env); env.unfocused() }, false, 'terminal.focus', 'not_focused'],
  ['focus fails', (env: Env) => { wakes(env); env.failFocus() }, false, 'terminal.focus', 'timeout'],
  ['sendText fails', (env: Env) => { wakes(env); env.onSend(() => { throw Object.assign(new Error('no'), { code: 'action_failed' }) }) }, true, 'terminal.sendText', 'action_failed'],
  ['sendText is not accepted', (env: Env) => { wakes(env); env.onSend(() => ({ accepted: false })) }, true, 'terminal.sendText', 'not_accepted']
] as const) {
  test('a woken tab reports an unconfirmed message when ' + name, () => fixture(async env => {
    asleep(env)
    arrange(env)
    assert.deepEqual(await env.reopen(), { opened: false, focused, notified: false })
    assert.equal(env.created.length, 0)
    assert.equal(env.sent.length, operation === 'terminal.sendText' ? 1 : 0)
    const log = reopenLog(env)
    assert.deepEqual([log.outcome, log.woke, log.notified, log.operation, log.code], ['degraded', true, false, operation, code])
    assert.ok(env.worker.logs.every(line => !line.includes('El usuario reabrió')))
  }))
}

test('a second tap after a failed message only focuses the live session', () => fixture(async env => {
  asleep(env)
  wakes(env)
  env.onSend(() => ({ accepted: false }))
  await env.reopen()
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.equal(env.sent.length, 1)
  assert.equal(env.reads.length, 1)
}))

test('two taps share one wake-up, one message and one session', () => fixture(async env => {
  asleep(env)
  wakes(env)
  const results = await Promise.all([env.reopen(), env.reopen()])
  assert.deepEqual(results, [{ opened: false, focused: true }, { opened: false, focused: true }])
  assert.deepEqual([env.reads.length, env.sent.length, env.created.length], [1, 1, 0])
}))

test('an agent with another title that shows up while waking does not stop the wait', () => fixture(async env => {
  asleep(env)
  env.onWake(() => env.agents.push({ terminalId: 'term_else', sessionId: 'session-7', workspace: 'lost', title: 'orq-else' }))
  env.onWait(count => {
    if (count !== 2) return
    env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', workspace: 'lost' })
    env.active.push('term_awake')
  })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual([env.focused.length, env.sent.length, env.created.length], [1, 1, 0])
}))

test('a session that changed before typing is reported and nothing is typed', () => fixture(async env => {
  asleep(env)
  wakesUnseen(env)
  env.onWait(count => {
    if (count !== 3) return
    env.agents[0].sessionId = 'session-9'
    env.active.push('term_awake')
  })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true, notified: false })
  assert.equal(env.sent.length, 0)
  assert.equal(reopenLog(env).code, 'session_changed')
}))

test('a tab that wakes late gets the message once, even when it is not confirmed', () => fixture(async env => {
  asleep(env)
  await assert.rejects(env.reopen(), notReturned)
  assert.equal(reopenLog(env).woke, true)
  env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', workspace: 'lost' })
  env.active.push('term_awake')
  env.onSend(() => ({ accepted: false }))
  assert.deepEqual(await env.reopen(), { opened: false, focused: true, notified: false })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.equal(env.sent.length, 1)
  assert.match(env.sent[0].text, /run-use --id run_lost/)
}))

test('the message has no backticks and keeps an ordinary folder path', () => fixture(async env => {
  rmSync(env.lost, { recursive: true })
  asleep(env, 'term_asleep', 'main')
  wakes(env, 'main')
  await env.reopen()
  assert.ok(!env.sent[0].text.includes('`'))
  assert.ok(env.sent[0].text.includes('Tu carpeta ' + env.lost + ' ya no'))
}))

test('a folder path with shell characters is left out of the message', () => fixture(async env => {
  env.row.worktree = env.lost + '-$(x)'
  asleep(env, 'term_asleep', 'main')
  wakes(env, 'main')
  await env.reopen()
  assert.ok(env.sent[0].text.includes(' Tu carpeta ya no está disponible: estás en la principal del proyecto.'))
}))

test('the root intent tab is named after the folder, not the visible project name', () => fixture(async env => {
  env.row.intent = 'intent/intent.md'
  asleep(env, 'term_asleep', 'lost', 'orq-' + basename(env.root))
  wakes(env)
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.deepEqual(env.reads, ['term_asleep'])
  assert.equal(env.created.length, 0)
}))

// Sleeping tabs are woken through the CLI: a fake `orca` answers `terminal list` and `terminal send`.
const fakeCli = `#!/usr/bin/python3
import json, pathlib, sys
here = pathlib.Path(__file__).parent
state = json.loads((here / "state.json").read_text())
args = sys.argv[1:]
with (here / "calls.jsonl").open("a") as calls:
    calls.write(json.dumps(args) + "\\n")
def fail(code):
    print(json.dumps({"ok": False, "error": {"code": code, "message": "private detail"}}))
    sys.exit(1)
if args[:2] == ["terminal", "list"]:
    if state.get("listError"):
        fail(state["listError"])
    print(json.dumps({"ok": True, "result": {"terminals": state["tabs"], "truncated": state["truncated"]}}))
elif args[:2] == ["terminal", "send"]:
    if state["after"] is not None:
        state["tabs"] = state["after"]
        (here / "state.json").write_text(json.dumps(state))
    if state["send"] == "stale":
        fail("terminal_handle_stale")
    if state["send"] == "garbage":
        print("not json")
    else:
        print(json.dumps({"ok": True, "result": {"send": {"handle": args[3], "accepted": state["send"] == "ok", "bytesWritten": 1}}}))
else:
    sys.exit(99)
`
const sleepingTab = (handle = 'term_sleep', leafId = 'leaf') => ({ handle, tabId: 'tab', leafId, title: 'orq-lost',
  ptyId: null as string | null, connected: true, verdict: 'exited' })
const awakeTab = (handle = 'term_sleep', leafId?: string) => ({ ...sleepingTab(handle, leafId), ptyId: 'pty', connected: false, verdict: 'unverifiable' })

async function dormant(action: (env: ReturnType<typeof setupDormant>) => Promise<void>) {
  const { mock } = await import('node:test')
  let now = Date.now()
  const clock = mock.method(Date, 'now', () => now)
  const env = setupDormant(ms => { now += ms })
  try { await action(env) }
  finally {
    clock.mock.restore()
    rmSync(env.root, { recursive: true, force: true })
  }
}
function setupDormant(advance: (ms: number) => void) {
  const root = mkdtempSync(join(tmpdir(), 'wake-'))
  const conversations = join(process.env.HOME!, '.claude/projects/wake')
  mkdirSync(conversations, { recursive: true })
  writeFileSync(join(conversations, 'session-wake.jsonl'), '')
  writeFileSync(join(root, 'orca'), fakeCli, { mode: 0o755 })
  const cli = { tabs: [sleepingTab('term_twin', 'twin'), sleepingTab()], truncated: false, send: 'ok', after: null as null | object[],
    listError: '' }
  cli.after = [cli.tabs[0], awakeTab()]
  const save = () => writeFileSync(join(root, 'state.json'), JSON.stringify(cli))
  save()
  const calls = () => existsSync(join(root, 'calls.jsonl'))
    ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) : []
  const row: Dormant = {
    run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-22T00:00:00Z', session: 'session-wake', profile: 'claude',
    worktree: root, status: 'inactive', intent: 'intent/lost/intent.md', effort: 'medium', blocked: null,
    questions: [], terminal: 'term_sleep'
  }
  const project = { id: 'alpha', name: 'alpha', questions: [], conflicts: [], caidos: [], suspendidos: [], dormidas: [row] }
  const snapshot: Snapshot = { projects: [project], complete: true, incomplete: false }
  // Orca lists the session of a sleeping tab too.
  const agents = [{ terminalId: 'term_sleep', sessionId: 'session-wake' }, { terminalId: 'term_twin', sessionId: 'session-twin' }]
  // Agents of a second workspace, listed only when a test adds some.
  const elsewhere: typeof agents = []
  const events: string[] = []
  const sent: { terminalId: string; text: string; enter?: boolean }[] = []
  const logs: string[] = []
  let accepted = true
  let onWait = () => {}
  let onFocus = () => {}
  let onRefresh = () => {}
  const orca = { log: (line: string) => logs.push(line), host: { call: async (method: string, args: any) => {
    switch (method) {
      case 'project.list': return { projects: [{ id: 'alpha', hostId: 'local', kind: 'git', path: root, name: 'alpha' }], truncated: false }
      case 'workspace.list': return { workspaces: ['main', ...(elsewhere.length ? ['other'] : [])].map(id =>
        ({ id, projectId: 'alpha', hostId: 'local', path: root, kind: 'worktree' })), truncated: false }
      case 'agents.list': events.push('agents'); return { agents: args.workspaceId === 'other' ? elsewhere : agents }
      case 'terminal.focus': events.push('focus ' + args.terminalId); onFocus(); return { focused: true }
      case 'workspace.readContext': return { terminals: [{ id: 'term_sleep' }, { id: 'term_new' }] }
      case 'terminal.sendText': events.push('sendText'); sent.push(args); return { accepted }
      default: throw new Error('unexpected host method: ' + method)
    }
  } } } as unknown as OrcaWorkerApi
  let directory: string | null = root
  let reopen: ReturnType<typeof reopener> | undefined
  return { root, cli, save, calls, row, project, agents, elsewhere, events, sent, logs,
    bytes: () => calls().filter(args => args[1] === 'send'),
    withoutCli: () => { directory = null },
    reject: () => { accepted = false },
    onWait: (fn: () => void) => { onWait = fn }, onFocus: (fn: () => void) => { onFocus = fn },
    onRefresh: (fn: () => void) => { onRefresh = fn },
    reopen: (run = 'run_lost') => (reopen ??= reopener(orca, async () => snapshot, async () => { onRefresh(); return snapshot },
      async ms => { advance(ms); onWait() }, directory))({ project: 'alpha', run }) }
}

test('two taps and a second row of the same session wake the row tab once and send one message', () => dormant(async env => {
  env.project.dormidas.push({ ...env.row, run: 'run_alias' })
  const results = await Promise.all([env.reopen(), env.reopen(), env.reopen('run_alias')])
  assert.deepEqual(results[0], { opened: false, focused: true })
  assert.deepEqual(env.bytes(), [['terminal', 'send', '--terminal', 'term_sleep', '--text', '\x15', '--json']])
  assert.equal(env.sent.length, 1)
  assert.equal(env.sent[0].terminalId, 'term_sleep')
  assert.match(env.sent[0].text, /run-use --id run_lost.*supervisar/)
  // The session is checked before going to the tab and again before typing.
  assert.ok(env.events.indexOf('agents') < env.events.indexOf('focus term_sleep'))
  assert.deepEqual(env.events.slice(-3), ['focus term_sleep', 'agents', 'sendText'])
  assert.ok(env.logs.every(line => !line.includes(env.root) && !line.includes('run-use')))
}))

test('a tab that wakes with a new handle gets the message there', () => dormant(async env => {
  env.cli.after = [awakeTab('term_new')]
  env.save()
  env.onWait(() => { env.agents[0].terminalId = 'term_new' })
  await env.reopen()
  assert.deepEqual(env.sent.map(item => item.terminalId), ['term_new'])
}))

test('a tab that does not return in 30 seconds gets no message, and owes it for the next tap', () => dormant(async env => {
  env.cli.after = null
  env.save()
  const before = Date.now()
  await assert.rejects(env.reopen(), /no volvió/)
  assert.ok(Date.now() - before >= 30_000 && Date.now() - before < 32_000)
  assert.equal(env.bytes().length, 1)
  assert.equal(env.sent.length, 0)
  assert.ok(env.logs.at(-1)!.includes('"code":"wake_timeout"'))
  // It came back late, on a new handle, and the fresh read no longer lists it.
  env.cli.tabs = [awakeTab('term_new')]
  env.save()
  env.agents[0].terminalId = 'term_new'
  env.project.dormidas.length = 0
  await env.reopen()
  await env.reopen().catch(() => undefined)
  assert.equal(env.bytes().length, 1)
  assert.deepEqual(env.sent.map(item => item.terminalId), ['term_new'])
}))

test('a tab that already returned is only focused', () => dormant(async env => {
  env.cli.tabs = [awakeTab()]
  env.save()
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  env.project.dormidas.length = 0
  await env.reopen()
  assert.equal(env.bytes().length, 0)
  assert.equal(env.sent.length, 0)
}))

test('a conversation already awake in another tab is only focused there', () => dormant(async env => {
  env.elsewhere.push({ terminalId: 'term_other', sessionId: 'session-wake' })
  env.cli.tabs = [sleepingTab(), awakeTab('term_other', 'other')]
  env.save()
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.equal(env.bytes().length, 0)
  assert.equal(env.sent.length, 0)
  assert.deepEqual(env.events.filter(event => event !== 'agents'), ['focus term_other'])
}))

test('with the conversation also asleep in another tab, only the row tab is woken', () => dormant(async env => {
  env.elsewhere.push({ terminalId: 'term_other', sessionId: 'session-wake' })
  env.cli.tabs = [sleepingTab(), sleepingTab('term_other', 'other')]
  env.cli.after = [env.cli.tabs[1], awakeTab()]
  env.save()
  await env.reopen()
  assert.deepEqual(env.bytes().map(args => args[3]), ['term_sleep'])
  assert.deepEqual(env.sent.map(item => item.terminalId), ['term_sleep'])
}))

test('another conversation in the row tab before waking gets nothing', () => dormant(async env => {
  env.agents[0].sessionId = 'session-other'
  await assert.rejects(env.reopen(), /otra conversación/)
  assert.equal(env.bytes().length, 0)
  assert.deepEqual(env.events.filter(event => event !== 'agents'), [])
  assert.ok(env.logs.at(-1)!.includes('"code":"session_changed"'))
}))

test('a tab that returns with another conversation is not visited or written to', () => dormant(async env => {
  env.cli.after = null
  env.save()
  env.onWait(() => {
    env.cli.tabs = [awakeTab()]
    env.save()
    env.agents[0].sessionId = 'session-other'
  })
  await assert.rejects(env.reopen(), /otra conversación/)
  assert.deepEqual(env.events.filter(event => event !== 'agents'), [])
}))

test('a conversation that changes while focusing gets no Enter', () => dormant(async env => {
  env.onFocus(() => { env.agents[0].sessionId = 'session-other' })
  assert.deepEqual(await env.reopen(), { opened: false, focused: true, notified: false })
  assert.equal(env.sent.length, 0)
}))

for (const blocked of ['segundo_plano', 'control_ilegible'] as const) {
  test('a sleeping tab is not woken with ' + blocked, () => dormant(async env => {
    env.row.blocked = blocked
    await assert.rejects(env.reopen())
    assert.equal(env.calls().length, 0)
    assert.equal(env.sent.length, 0)
  }))
}

test('without the Orca CLI a sleeping tab is not woken and the row says why', () => dormant(async env => {
  env.withoutCli()
  await assert.rejects(env.reopen(), /CLI de Orca/)
  assert.equal(env.events.length, 0)
  assert.ok(env.logs.at(-1)!.includes('"code":"no_cli"'))
}))

for (const [name, change] of [
  ['a missing row', (cli: any) => { cli.tabs = [] }],
  ['a truncated list', (cli: any) => { cli.truncated = true }],
  ['a row without ptyId', (cli: any) => { delete cli.tabs[1].ptyId }],
  ['a closed tab', (cli: any) => { cli.tabs[1].connected = false }]
] as const) {
  test(name + ' is not woken', () => dormant(async env => {
    change(env.cli)
    env.save()
    await assert.rejects(env.reopen(), /comprobar la pestaña/)
    assert.equal(env.bytes().length, 0)
    assert.equal(env.sent.length, 0)
  }))
}

test('a rejected wake byte is not repeated in the tap and owes no message', () => dormant(async env => {
  env.cli.send = 'rejected'
  env.cli.after = null
  env.save()
  await assert.rejects(env.reopen(), /no aceptó/)
  assert.equal(env.bytes().length, 1)
  assert.ok(env.logs.at(-1)!.includes('"code":"send_failed"'))
  env.cli.tabs = [awakeTab()]
  env.save()
  await env.reopen()
  assert.equal(env.sent.length, 0)
}))

test('an uncertain wake byte is not resent and the return is still awaited', () => dormant(async env => {
  env.cli.send = 'garbage'
  env.save()
  assert.deepEqual(await env.reopen(), { opened: false, focused: true })
  assert.equal(env.bytes().length, 1)
  assert.equal(env.sent.length, 1)
}))

test('an unaccepted resume message is not sent again', () => dormant(async env => {
  env.reject()
  assert.deepEqual(await env.reopen(), { opened: false, focused: true, notified: false })
  await env.reopen()
  assert.equal(env.sent.length, 1)
  assert.equal(env.bytes().length, 1)
}))

test('a row that the fresh read brings as blocked is not woken', () => dormant(async env => {
  env.onRefresh(() => { env.row.blocked = 'segundo_plano' })
  await assert.rejects(env.reopen(), /segundo plano/)
  assert.equal(env.bytes().length, 0)
  assert.equal(env.sent.length, 0)
}))

test('a row that estado no longer lists is not woken while its tab sleeps', () => dormant(async env => {
  env.onRefresh(() => { env.project.dormidas.length = 0 })
  await assert.rejects(env.reopen(), /cambió desde la última lectura/)
  assert.equal(env.bytes().length, 0)
  assert.equal(env.sent.length, 0)
}))

test('a failed tab list logs the code Orca returned and nothing else', () => dormant(async env => {
  env.cli.listError = 'runtime_unavailable'
  env.save()
  await assert.rejects(env.reopen(), /comprobar la pestaña/)
  assert.ok(env.logs.at(-1)!.includes('"cause_code":"runtime_unavailable"'), env.logs.at(-1))
  assert.ok(env.logs.every(line => !line.includes('private detail')))
}))

test('a rejected wake byte logs the code Orca returned', () => dormant(async env => {
  env.cli.send = 'stale'
  env.cli.after = null
  env.save()
  await assert.rejects(env.reopen(), /no aceptó/)
  assert.ok(env.logs.at(-1)!.includes('"cause_code":"terminal_handle_stale"'), env.logs.at(-1))
  assert.ok(env.logs.every(line => !line.includes('private detail')))
}))

// The fake clock starts before the worker activates: 30 s of startup are measured from there.
async function startup(action: (env: Awaited<ReturnType<typeof setup>>, advance: (ms: number) => void,
  nextRead: () => Promise<void>) => Promise<void>) {
  let now = 1_000
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const advance = (ms: number) => { now += ms; mock.timers.tick(ms) }
  try {
    await fixture(env => {
      const reads = () => env.worker.logs.filter(line => line.includes('"event":"panel.refresh"')).length
      let seen = 0
      return action(env, advance, async () => {
        for (let turn = 0; reads() === seen && turn < 100_000; turn++) await new Promise<void>(resolve => setImmediate(resolve))
        assert.equal(reads(), seen + 1)
        seen = reads()
        await new Promise<void>(resolve => setImmediate(resolve))
      })
    }, mountWorker)
  } finally {
    mock.timers.reset()
    clock.mock.restore()
  }
}

const lostRows = (env: { row: Awaited<ReturnType<typeof setup>>['row'] }) =>
  [1, 2, 3, 4, 5, 6].map(number => ({ ...env.row, run: 'run_lost_' + number }))

test('a startup read with six closed tabs is provisional and the next one finds them alive', () => startup(async (env, advance, nextRead) => {
  env.report.caidos = lostRows(env)
  const first = await env.worker.request('pendientes')
  await nextRead()
  assert.deepEqual(first.projects[0].caidos, [])
  assert.equal(first.incomplete, true)
  assert.equal(first.complete, false)
  env.report.caidos = []
  advance(15_000)
  await nextRead()
  const view = await env.worker.request('pendientes')
  assert.deepEqual(view.projects[0].caidos, [])
  assert.equal(view.incomplete, false)
  assert.equal(view.complete, true)
}))

const shown = async (env: { worker: Awaited<ReturnType<typeof setup>>['worker'] }) =>
  (await env.worker.request('pendientes')).projects[0].caidos.map(row => row.run)

test('a tab really closed at startup shows up once a read starts after the first 30 seconds', () => startup(async (env, advance, nextRead) => {
  assert.deepEqual(await shown(env), [])
  await nextRead()
  const log = env.worker.logs.map(line => JSON.parse(line)).find(row => row.event === 'panel.refresh')
  assert.equal(log.outcome, 'degraded')
  assert.equal(log.caidos, 1)
  assert.deepEqual(log.skipped, [{ operation: 'comprobar pestañas', code: 'provisional_read' }])
  advance(15_000)
  await nextRead()
  assert.deepEqual(await shown(env), [])
  advance(15_000)
  await nextRead()
  assert.deepEqual(await shown(env), ['run_lost'])
  assert.equal((await env.worker.request('pendientes')).incomplete, false)
}))

test('a tab closed after the first 30 seconds shows up at once', () => startup(async (env, advance, nextRead) => {
  advance(30_000)
  assert.deepEqual(await shown(env), ['run_lost'])
  await nextRead()
}))

test('a paused job without a tab also makes the startup read provisional', () => startup(async (env, _advance, nextRead) => {
  suspend(env)
  const view = await env.worker.request('pendientes')
  await nextRead()
  assert.deepEqual(view.projects[0].suspendidos, [])
  assert.equal(view.checking, true)
}))

test('reabrir during the startup recheck creates nothing', () => startup(async (env, _advance, nextRead) => {
  await env.worker.request('pendientes')
  await nextRead()
  await assert.rejects(env.reopen(), /El plugin recién arranca y está comprobando las pestañas\. Probá en unos segundos\./)
  assert.deepEqual(env.created, [])
}))

test('status changes and refresh requests do not postpone the startup recheck', () => startup(async (env, advance, nextRead) => {
  const event = { workspaceId: null, paneKey: 'fixture:pane', state: 'waiting' as const, receivedAt: 1 }
  await env.worker.request('pendientes')
  await nextRead()
  for (let second = 0; second < 14; second++) {
    advance(1_000)
    await env.worker.emit('agent.status.changed', event)
    await env.worker.request('pendientes', { refresh: true })
  }
  env.report.caidos = []
  advance(1_000)
  await nextRead()
}))

test('stopping during the startup recheck leaves no read scheduled', () => startup(async (env, advance, nextRead) => {
  await env.worker.request('pendientes')
  await nextRead()
  await env.worker.deactivate()
  const lines = env.worker.logs.length
  advance(10 * 60_000)
  for (let turn = 0; turn < 100; turn++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(env.worker.logs.length, lines)
}))

test('a failed startup recheck is retried 15 s later, and not after the first 30 seconds', () => startup(async (env, advance, nextRead) => {
  await env.worker.request('pendientes')
  await nextRead()
  // Not a per-project failure: the whole read throws.
  env.workspaces.push(null as never)
  advance(15_000)
  await nextRead()
  advance(15_000)
  await nextRead()
  const outcomes = () => env.worker.logs.map(line => JSON.parse(line))
    .filter(row => row.event === 'panel.refresh').map(row => row.outcome)
  assert.deepEqual(outcomes(), ['degraded', 'error', 'error'])
  advance(15_000)
  for (let turn = 0; turn < 100; turn++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(outcomes().length, 3)
}))
