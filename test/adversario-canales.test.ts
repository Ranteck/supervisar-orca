import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { assert, mockHost, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import * as fuentes from '../src/fuentes.ts'
import { botBrief, legacyPublication, matchesPublication, ownerChoice } from '../src/bot.ts'
import type { BotEvent, BotItem, Question } from '../src/protocol.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

function makeWorker(root: string) {
  return { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) }
}

function setupWorkerEnv(options: {
  estadoScript?: string
  withCli?: boolean
  closeFails?: boolean
  forcedExitCode?: number
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-canales-'))
  const alphaPath = join(root, 'alpha')
  mkdirSync(alphaPath)
  execFileSync('git', ['init', '-q', alphaPath])
  mkdirSync(join(alphaPath, '.git/supervisar'))
  writeFileSync(join(alphaPath, '.git/supervisar/run'), 'run_sup_alpha')
  writeFileSync(join(alphaPath, 'estado.json'), JSON.stringify(fixture.alpha))

  const slowFile = join(root, 'slow')
  const startedFile = join(root, 'estado-started')
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), (options.estadoScript ?? `import pathlib, sys
print(pathlib.Path("estado.json").read_text())
`).replaceAll('__SLOW__', JSON.stringify(slowFile)).replaceAll('__STARTED__', JSON.stringify(startedFile)))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(root, '.local/state'), { recursive: true })
  symlinkSync(stateDir, join(root, '.local/state/supervisar'))
  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(binDir, tool))
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, sys
print(json.dumps({"ok": True, "result": {"chats": []}}))
`, { mode: 0o755 })

  const unmocked = join(root, 'unmocked-cli')
  const envCopy = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')))
  const previousHome = process.env.HOME
  const previousUserData = process.env.ORCA_USER_DATA_PATH
  process.env.HOME = root
  if (options.withCli) {
    symlinkSync(binDir, join(root, 'linux-orca-cli-shim'))
    process.env.ORCA_USER_DATA_PATH = root
  } else {
    delete process.env.ORCA_USER_DATA_PATH
  }

  let lines: string[] = []
  const failList = { value: false }
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': () => ({ settings: {} }),
      'project.list': () => {
        if (failList.value) throw new Error('host project.list failed')
        return { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: alphaPath, hostId: 'local' }], truncated: false }
      },
      'workspace.list': () => ({
        workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }],
        truncated: false
      }),
      'storage.get': () => ({ value: null }),
      'terminal.create': (args: { command: string }) => {
        if (options.forcedExitCode !== undefined && args.command.includes('CANALES_')) {
          const marker = args.command.match(/CANALES_[0-9a-f]+/)![0]
          lines = [`${marker}_END ${options.forcedExitCode}`]
          return { terminalId: 'term_adv_canal' }
        }
        lines = execFileSync('/usr/bin/sh', ['-c', args.command], {
          cwd: root, encoding: 'utf8', env: { ...envCopy, HOME: root, PATH: binDir, ORCA_UNMOCKED: unmocked }
        }).trimEnd().split('\n')
        return { terminalId: 'term_adv_canal' }
      },
      'terminal.read': (args: { maxLines: number }) => ({ lines: lines.slice(-args.maxLines), truncated: lines.length > args.maxLines }),
      'terminal.close': () => {
        if (options.closeFails) throw new Error('close failed')
        return { closed: true }
      }
    }
  })

  return {
    root,
    stateDir,
    host,
    failList,
    cleanup() {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = previousUserData
      const sawUnmocked = existsSync(unmocked)
      rmSync(root, { recursive: true, force: true })
      assert.equal(sawUnmocked, false, 'unexpected unmocked CLI call')
    }
  }
}

test('terminal transport logs transport=terminal and duration_ms for exit 0, 3, 4 and other non-zero, even when terminal.close fails', async () => {
  const cases = [
    { exit: 0, outcome: 'success', code: undefined, closeFails: true },
    { exit: 3, outcome: 'rejected', code: 'expired_activation', closeFails: true },
    { exit: 4, outcome: 'error', code: 'invalid_channels', closeFails: true },
    { exit: 7, outcome: 'error', code: 'canal_command_failed', closeFails: false }
  ] as const
  for (const item of cases) {
    const env = setupWorkerEnv({ withCli: false, forcedExitCode: item.exit, closeFails: item.closeFails })
    const worker = await mountStarted(makeWorker(env.root), { host: env.host })
    try {
      if (item.exit === 0) {
        const res = await worker.request('canales', { op: 'prender', canal: 'telegram' })
        assert.equal(res.kind, 'ok')
      } else {
        await assert.rejects(worker.request('canales', { op: 'prender', canal: 'telegram' }))
      }
      const events = worker.logs.map(line => JSON.parse(line))
      const channelEvent = events.find(event => event.event === 'panel.channels')
      assert.ok(channelEvent)
      assert.equal(channelEvent.transport, 'terminal')
      assert.equal(channelEvent.outcome, item.outcome)
      assert.equal(typeof channelEvent.duration_ms, 'number')
      assert.ok(channelEvent.duration_ms >= 0)
      if (item.code) assert.equal(channelEvent.code, item.code)
      if (item.closeFails) {
        assert.ok(events.some(event => event.event === 'panel.channels.cleanup' && event.outcome === 'degraded'))
      }
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('worker returns canales without waiting for an inflight read when recent has a view, and waits when recent is empty or errored', { timeout: 10_000 }, async () => {
  const env = setupWorkerEnv({
    withCli: true,
    estadoScript: `import pathlib, sys, time
flag = pathlib.Path(__SLOW__)
if flag.exists():
    pathlib.Path(__STARTED__).write_text("1")
    time.sleep(1.2)
print(pathlib.Path("estado.json").read_text())
`
  })
  const worker = await mountStarted(makeWorker(env.root), { host: env.host })
  try {
    // 1. With a valid recent view and a slow inflight read, canales finishes fast.
    const realNow = performance.now.bind(performance)
    let offset = 0
    const clock = mock.method(performance, 'now', () => realNow() + offset)
    try {
      await worker.request('pendientes', { refresh: true })
      writeFileSync(join(env.root, 'slow'), '1')
      offset += 60_000
      const inflightRead = worker.request('pendientes', { refresh: true })
      const startedPath = join(env.root, 'estado-started')
      while (!existsSync(startedPath)) await new Promise<void>(resolve => setTimeout(resolve, 20))
      const t0 = realNow()
      const fast = await worker.request('canales', { op: 'prender', canal: 'telegram' })
      const elapsedWithView = realNow() - t0
      assert.equal(fast.kind, 'ok')
      assert.ok(elapsedWithView < 800, `expected canales to return before the 1.2s read finished, got ${Math.round(elapsedWithView)}ms`)
      await inflightRead

      // 2. When the last read errored, canales waits for the slow read to complete.
      rmSync(join(env.root, 'slow'))
      env.failList.value = true
      offset += 60_000
      await assert.rejects(worker.request('pendientes', { refresh: true }))
      env.failList.value = false
      writeFileSync(join(env.root, 'slow'), '1')
      const t1 = realNow()
      const afterError = await worker.request('canales', { op: 'apagar', canal: 'telegram' })
      const elapsedAfterError = realNow() - t1
      assert.equal(afterError.kind, 'ok')
      assert.ok(elapsedAfterError >= 1000, `expected canales to wait for full read after an errored recent, got ${Math.round(elapsedAfterError)}ms`)
    } finally {
      clock.mock.restore()
    }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  // 3. With empty recent (fresh worker before any read), canales waits for the full read.
  const freshEnv = setupWorkerEnv({
    withCli: true,
    estadoScript: `import pathlib, time
time.sleep(1.0)
print(pathlib.Path("estado.json").read_text())
`
  })
  const freshWorker = await mountStarted(makeWorker(freshEnv.root), { host: freshEnv.host })
  try {
    const t2 = performance.now()
    const res = await freshWorker.request('canales', { op: 'prender', canal: 'bot' })
    const elapsedFresh = performance.now() - t2
    assert.equal(res.kind, 'ok')
    assert.ok(elapsedFresh >= 900, `expected canales to wait for full read when recent is empty, got ${Math.round(elapsedFresh)}ms`)
  } finally {
    await freshWorker.deactivate()
    freshEnv.cleanup()
  }
})

test('two concurrent canales requests preserve both updates via flock without corrupting canales.json', { timeout: 10_000 }, async () => {
  const env = setupWorkerEnv({ withCli: true })
  const worker = await mountStarted(makeWorker(env.root), { host: env.host })
  try {
    const [a, b] = await Promise.all([
      worker.request('canales', { op: 'prender', canal: 'bot' }),
      worker.request('canales', { op: 'prender', canal: 'telegram' })
    ])
    assert.equal(a.kind, 'ok')
    assert.equal(b.kind, 'ok')
    const saved = JSON.parse(readFileSync(join(env.stateDir, 'canales.json'), 'utf8'))
    assert.ok(saved.activos.bot)
    assert.ok(saved.activos.telegram)
    assert.ok(saved.activos.panel)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('process killed after writing canales.json fails with process_killed and leaves saved state readable by pendientes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-kill-'))
  try {
    const stateFile = join(root, 'saved.txt')
    const script = join(root, 'die.py')
    writeFileSync(script, `import os, pathlib, signal
pathlib.Path(${JSON.stringify(stateFile)}).write_text("saved")
os.kill(os.getpid(), signal.SIGKILL)
`)
    await assert.rejects(
      fuentes.runProcess(['python3', '-B', script], '/usr/bin', 'cambiar canales'),
      (error: unknown) => error instanceof fuentes.SourceError && error.code === 'process_killed'
    )
    assert.equal(readFileSync(stateFile, 'utf8'), 'saved')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runProcess reports process_timeout when the command exceeds timeout after writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-timeout-'))
  try {
    const stateFile = join(root, 'saved.txt')
    const script = join(root, 'hang.py')
    writeFileSync(script, `import pathlib, time
pathlib.Path(${JSON.stringify(stateFile)}).write_text("saved")
time.sleep(5)
`)
    await assert.rejects(
      fuentes.runProcess(['python3', '-B', script], '/usr/bin', 'cambiar canales', undefined, 150),
      (error: unknown) => error instanceof fuentes.SourceError && error.code === 'process_timeout'
    )
    assert.equal(readFileSync(stateFile, 'utf8'), 'saved')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('botBrief must keep Comentario <= 8000 without prepending a stray ellipsis when recipient fills the budget', () => {
  const q: Question = {
    msg_id: 'msg_long',
    orchestrator: 'o'.repeat(7950),
    created_at: '2026-12-29T12:00:00Z',
    question: '¿Seguimos?',
    options: ['a) Sí'],
    options_text: 'a) Sí',
    recommended: 0,
    summary: 'Resumen corto',
    context: 'Contexto extra',
    terminal: 'term_1'
  }
  const result = botBrief(q, 'Alpha')
  const data = JSON.parse(result.body.split('Datos citados (JSON):\n')[1])
  assert.equal(data.Comentario.startsWith('…'), false, 'fit(summary, <= 0) prepended a stray ellipsis')
  assert.ok(data.Comentario.length <= 8000, `Comentario exceeded 8000 chars (${data.Comentario.length})`)
})

test('botBrief keeps long summary + context + recipient within 8000 and preserves compatibility with legacyPublication and bot:sent marks', () => {
  const q: Question = {
    msg_id: 'msg_compat',
    orchestrator: 'orq-largo',
    created_at: '2026-12-29T12:00:00Z',
    question: '¿Aprobás el cambio?',
    options: ['a) Sí', 'b) No'],
    options_text: 'a) Sí · b) No',
    recommended: 0,
    summary: 'Resumen '.repeat(500).trim(),
    context: 'Contexto '.repeat(600).trim(),
    terminal: 'term_1'
  }
  const fresh = botBrief(q, 'Alpha')
  const data = JSON.parse(fresh.body.split('Datos citados (JSON):\n')[1])
  assert.ok(data.Comentario.length <= 8000)
  assert.ok(fresh.description.includes('Contexto: ' + q.context))
  assert.ok(data.Comentario.endsWith('Tu respuesta le llega a orq-largo, de Alpha. Si te contesta, llega en un ítem nuevo.'))

  // An item published before the recipient notice changed still matches its stored publication and legacyPublication.
  const oldPub = legacyPublication(q, 'Alpha')
  const events: BotEvent[] = [
    { id: 'made', kind: 'made', actor: 'bot', title: oldPub.ask, description: oldPub.description },
    { id: 'ask', kind: 'updated', actor: 'bot', ask: { prompt: oldPub.ask, labels: oldPub.buttons } },
    { id: 'ans', kind: 'commented', actor: 'owner', answers: 'ask', text: 'a) Sí' }
  ]
  const oldItem: BotItem = { number: 1, chatId: 'home', status: 'done', description: oldPub.description, events }
  assert.equal(matchesPublication(oldItem, oldPub), true)
  assert.deepEqual(ownerChoice(oldItem, q, oldPub, undefined), { eventId: 'ans', body: 'a) Sí' })
})

test('botBrief new recipient wording does not change publication fields compared by matchesPublication', () => {
  const q: Question = {
    msg_id: 'msg_pub',
    orchestrator: 'orq-uno',
    created_at: '2026-12-29T12:00:00Z',
    question: '¿Sigo?',
    options: ['a) Sí'],
    options_text: 'a) Sí',
    recommended: 0,
    summary: 'Detalle',
    context: 'Más detalle',
    terminal: 'term_1'
  }
  const fresh = botBrief(q, 'Alpha')
  const { body, ...publication } = fresh
  assert.equal('body' in publication, false)
  assert.equal(publication.description.includes('Si te contesta'), false)
  assert.equal(body.includes('Si te contesta, llega en un ítem nuevo.'), true)
  const events: BotEvent[] = [
    { id: 'made', kind: 'made', actor: 'bot', title: publication.title, description: publication.description },
    { id: 'ask', kind: 'updated', actor: 'bot', ask: { prompt: publication.ask, labels: publication.buttons } }
  ]
  const item: BotItem = { number: 2, chatId: 'home', status: 'needs_you', description: publication.description, events }
  assert.equal(matchesPublication(item, publication), true)
})
