import './isolated-orca.fixture.ts'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import * as rawMain from '../src/worker.ts'
import { updateQuestionsStatus, vigilar } from '../src/vigia-worker.ts'

const isolatedStateDir = mkdtempSync(join(tmpdir(), 'supervisar-vigia-state-'))
const main = { ...rawMain, default: (orca: OrcaWorkerApi, estadoPath?: string) => rawMain.default(orca, estadoPath, isolatedStateDir) }
after(() => rmSync(isolatedStateDir, { recursive: true, force: true }))

const { alpha } = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const minute = 60_000
const cases = [
  { name: 'notifies the supervisor and does not repeat at 30 minutes', state: 'waiting', question: true, target: 'run_alpha' },
  { name: 'schedules the first deadline without an agent event', state: 'waiting', age: 14,
    question: true, conflict: true, deadline: true, target: 'run_alpha' },
  { name: 'does not count or chase a question already answered with free text', state: 'waiting', question: true, freeText: true },
  { name: 'mails an orchestrator in an unfocused workspace once', state: 'waiting', target: 'run_orq' },
  { name: 'does not wake a working tab after 40 minutes', state: 'working', age: 40 },
  { name: 'routes a blocked tab to the supervisor', state: 'blocked', target: 'run_alpha' },
  { name: 'avoids a workspace reporting a permission dialog', state: 'waiting', permission: true },
  { name: 'avoids the plugin terminal', state: 'waiting', own: true, target: 'run_alpha' },
  { name: 'routes a disappeared tab to the supervisor', state: 'waiting', missing: true, target: 'run_alpha' },
  { name: 'sends no mail when both destination tabs have disappeared', state: 'waiting', missing: true, noSupervisor: true },
  { name: 'a failed send leaves the cause unmarked for retry', state: 'waiting', failed: true, target: 'run_orq' },
  { name: 'dry run logs the intended route', state: 'waiting', dryRun: true },
  { name: 'notifies of a fallen orchestrator on startup without events or requests',
    state: 'waiting', caido: true, target: 'run_alpha' },
  { name: 'dry run records the fallen orchestrator notice without sending',
    state: 'waiting', caido: true, dryRun: true },
  { name: 'keeps the fallen orchestrator in the panel when the supervisor tab is absent',
    state: 'waiting', caido: true, noSupervisor: true },
  { name: 'does not wake anyone about a suspended orchestrator', state: 'waiting', suspended: true }
] as const

for (const fixture of cases) {
  test(fixture.name, async () => {
    const age = 'age' in fixture ? fixture.age : 17
    const terminalId = 'own' in fixture ? 'term_read' : 'term_orq'
    const now = 3_000_000
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
    const elapsed = mock.method(performance, 'now', () => Date.now() - now)
    let lines: string[] = []
    const sent: { run: string; subject: string; evidence: string }[] = []
    let question = 'question' in fixture
    let conflict = 'conflict' in fixture
    const caido = 'caido' in fixture
    const fallenRow = caido || 'suspended' in fixture
    const mail = fallenRow ? [] : [
      { id: 'msg_alta', kind: 'alta', from: terminalId, to: 'run:run_alpha', run: 'run_orq',
        intent: 'intent/feature/intent.md', date: new Date(now - 45 * minute).toISOString(), read: true },
      ...question ? [] : [{ id: 'msg_reply', kind: 'reply', from: 'term_sup', to: 'run:run_orq',
        date: new Date(now - minute).toISOString(), read: false, thread: 'msg_question' }]
    ]
    const host = mockHost({
      capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
      results: {
        'settings.get': { settings: 'dryRun' in fixture ? {} : { dryRun: false } },
        'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
        'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha',
          hostId: 'local', kind: 'worktree', branch: 'main', status: { state: 'permission' in fixture ? 'permission' : 'active', unread: false, terminalCount: 2, lastActivityAt: now } }],
          truncated: false },
        'agents.list': { agents: [
          { terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: now },
          { terminalId, title: 'orq-feature', agent: 'claude', state: fixture.state, stateStartedAt: now - age * minute }
        ] },
        'terminal.create': ({ command }: { command: string }) => {
          const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
          if (wake) {
            assert.match(command, /orca.*orchestration.*send.*--type.*handoff/)
            const run = command.match(/run:(run_[a-z]+)/)?.[1]
            const evidence = fallenRow
              ? command.match(/run: run_lost sesión: sin sesión perfil: sin perfil/)?.[0]
              : command.match(/msg_(reply|question)/)?.[0]
            assert.ok(run && evidence)
            assert.match(command, fallenRow ? /vigía: orquestador caído/ : /vigía: espera vencida/)
            assert.equal(/private question|a\) CSV/.test(command), false)
            sent.push({ run, subject: fallenRow ? 'vigía: orquestador caído' : 'vigía: espera vencida', evidence })
            lines = [wake + ('failed' in fixture && sent.length === 1 ? '_END 1' : '_END 0')]
            return { terminalId: 'term_wake' }
          }
          const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
          if (inbox) {
            lines = [...frameMarker(inbox + '_0', mail), inbox + '_END 0']
            return { terminalId: 'term_inbox' }
          }
          const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
          assert.ok(marker)
          const lost = { run: 'run_lost', msg_id: 'msg_lost',
            created_at: new Date(now - age * minute).toISOString(), session: 'bad/session',
            profile: 'bad profile', worktree: '/alpha/lost', status: 'inactive',
            intent: alpha.caidos[0].intent, questions: alpha.caidos[0].questions }
          const frame = (key: string, data: unknown) => [
            key + '_BEGIN', Buffer.from(JSON.stringify(data)).toString('base64'), key + '_END 0'
          ]
          lines = [...frame(marker + '_0', { questions: question ? [{
            ...alpha.questions[0], msg_id: 'msg_question', orchestrator: 'orq-feature', created_at: new Date(now - age * minute).toISOString(),
            question: 'private question', run: 'run_orq', ...'freeText' in fixture && { free_text: 'consultalo mañana' }
          }] : [], conflicts: conflict ? [{
            ...alpha.questions[0], msg_id: 'msg_conflict',
            answers: [{ text: 'sí', origin: 'supervisor', label: null }, { text: 'no', origin: 'tab', label: null }]
          }] : [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
          caidos: caido ? [lost] : [], suspendidos: 'suspended' in fixture ? [lost] : [] }),
          marker + '_END 0']
          return { terminalId: 'term_read' }
        },
        'terminal.read': () => ({ lines, truncated: false }),
        'terminal.close': { closed: true },
        'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] },
        'terminal.list': ({ workspaceId }: { workspaceId: string }) => {
          assert.equal(workspaceId, 'ws')
          return { terminals: [...('noSupervisor' in fixture ? [] : [{ id: 'term_sup' }]),
            ...('missing' in fixture ? [] : [{ id: terminalId }])], truncated: false }
        }
      }
    })
    let worker = await mountStarted(main, { host, events: ['agent.status.changed'] })
    try {
      if (caido) {
        mock.timers.tick(5_000)
        // Drain the startup timer's async host calls without requesting the panel.
        await new Promise<void>(resolve => setImmediate(resolve))
      } else {
        await worker.request('pendientes')
      }
      assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
        id: 'preguntas', text: conflict ? '2 preguntas' : question && !('freeText' in fixture) ? '1 pregunta' : '0 preguntas',
        visible: (question && !('freeText' in fixture)) || conflict, tone: 'neutral'
      })
      const target = 'target' in fixture ? fixture.target : undefined
      assert.equal(worker.logs.some(line => line.includes('host_call_failed')), false, JSON.stringify(worker.logs))
      if ('deadline' in fixture) {
        assert.deepEqual(sent, [])
        mock.timers.tick(minute - 1)
        assert.equal(host.callsOf('project.list').length, 1)
        mock.timers.tick(1)
        await worker.request('pendientes')
        assert.equal(host.callsOf('project.list').length, 2)
      }
      assert.deepEqual(sent.map(call => call.run),
        target ? [target] : [], JSON.stringify(worker.logs))
      if (target) {
        assert.equal(sent[0].evidence, caido ? 'run: run_lost sesión: sin sesión perfil: sin perfil'
          : question ? 'msg_question' : 'msg_reply')
        assert.equal(Object.keys(host.data().storage).length, 'failed' in fixture ? 0 : 1)
        if ('failed' in fixture) assert.ok(worker.logs.some(line => line.includes('"exitCode":1')), JSON.stringify(worker.logs))
      } else {
        assert.deepEqual(host.data().storage, {})
      }
      if ('dryRun' in fixture) assert.ok(worker.logs.some(line => line.includes('dry_run') &&
        line.includes(caido ? 'run_lost' : 'msg_reply') && line.includes(caido ? '"condition":"f"' : 'run_orq')), JSON.stringify(worker.logs))
      mock.timers.tick(13 * minute)
      const view = await worker.request('pendientes')
      if ('suspended' in fixture) assert.deepEqual(view.projects[0].suspendidos.map(item => item.run), ['run_lost'])
      if (caido) {
        assert.deepEqual(view.projects[0].caidos.map(item => item.run), ['run_lost'])
        assert.equal(view.projects[0].caidos[0].questions.length, 1)
        assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
          id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral'
        })
      }
      assert.equal(host.callsOf('terminal.sendText').length, 0)
      assert.equal(sent.length, 'failed' in fixture ? 2 : target ? 1 : 0)
      if ('failed' in fixture) assert.equal(Object.keys(host.data().storage).length, 1)
      if (question && 'target' in fixture) {
        await worker.deactivate()
        worker = await mountStarted(main, { host })
        await worker.request('pendientes')
        assert.equal(sent.length, 1)
        question = false
        mock.timers.tick(minute)
        if (conflict) {
          await worker.request('pendientes')
          assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
            id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
          })
          conflict = false
          mock.timers.tick(minute)
        }
        const after = await worker.request('pendientes')
        assert.deepEqual(after.projects[0].questions, [])
        assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
          id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral'
        })
        assert.deepEqual(host.data().storage, {})
      }
    } finally {
      await worker.deactivate()
      mock.timers.reset()
      elapsed.mock.restore()
    }
  })
}

function frameMarker(key: string, data: unknown) {
  return [key + '_BEGIN', Buffer.from(JSON.stringify(data)).toString('base64'), key + '_END 0']
}

function mountQuietHarness(options: {
  dryRun?: boolean
  wakeExit?: number
  warnings?: unknown[]
  initialRead?: boolean
  state?: 'done' | 'waiting'
  closeFails?: boolean
  wakeTimeout?: boolean
  missingReceipt?: boolean
  failWakeStorage?: boolean
  invalidEpisode?: boolean
}) {
  const now = 3_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const elapsed = mock.method(performance, 'now', () => Date.now() - now)
  let lines: string[] = []
  let mail: Record<string, unknown>[] = [
    { id: 'msg_alta', kind: 'alta', from: 'term_orq', to: 'run:run_alpha', run: 'run_orq',
      intent: 'intent/feature/intent.md', date: new Date(now - 45 * minute).toISOString(), read: true },
    { id: 'msg_handoff', from: 'term_sup', to: 'run:run_orq', type: 'handoff', subject: 'paso 2',
      date: new Date(now - 5 * minute).toISOString(), created_at: new Date(now - 5 * minute).toISOString(),
      delivered_at: null, read: options.initialRead ?? false }
  ]
  const sent: { to: string; subject: string; body: string }[] = []
  let wakeSeq = 0
  let mailFailed = false
  let agentsFailed = false
  let missingOrchestrator = false
  let storageFailed = false
  const episodeKey = 'vigia:["g","run_orq"]'
  const storage = new Map<string, JsonValue>()
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    storage: options.invalidEpisode ? { [episodeKey]: { wakeAt: 'broken' } } : {},
    results: {
      ...(options.failWakeStorage && {
        'storage.keys': () => ({ keys: [...storage.keys()] }),
        'storage.get': ({ key }: { key: string }) => ({ value: storage.get(key) ?? null }),
        'storage.set': ({ key, value }: { key: string; value: JsonValue }) => {
          if (key === episodeKey && !storageFailed) {
            storageFailed = true
            throw new Error('fixture: storage unavailable')
          }
          storage.set(key, value)
          return { ok: true }
        }
      }),
      'settings.get': { settings: options.dryRun ? {} : { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha',
        hostId: 'local', kind: 'worktree', branch: 'main', status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: now } }],
        truncated: false },
      'agents.list': () => {
        if (agentsFailed) throw new Error('fixture: agents unavailable')
        return { agents: [
          { terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: now },
          { terminalId: 'term_orq', title: 'orq-feature', agent: 'claude', state: options.state ?? 'done', stateStartedAt: now - 20 * minute }
        ] }
      },
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        if (wake) {
          const to = command.match(/run:(run_[a-z]+)/)?.[1] ?? ''
          const subject = command.match(/vigía: [^\x27"]+/)?.[0] ?? ''
          const bodyMatch = command.match(/--body[\x27"\s]+([^\x27"]+)/)
          const body = bodyMatch?.[1] ?? ''
          sent.push({ to, subject, body })
          wakeSeq += 1
          const isOrqWake = to === 'run_orq'
          const exit = isOrqWake && options.wakeExit !== undefined ? options.wakeExit : 0
          if (exit === 0) {
            const msgId = 'msg_wake_' + wakeSeq
            lines = [...frameMarker(wake + '_0', {
              ok: true,
              result: {
                ...(isOrqWake && options.missingReceipt ? {} : { message: { id: msgId } }),
                ...(isOrqWake && options.warnings ? { warnings: options.warnings } : {})
              }
            }), wake + '_END 0']
          } else {
            lines = [wake + '_END ' + exit]
          }
          if (isOrqWake && options.wakeTimeout) lines = []
          return { terminalId: 'term_wake_' + wakeSeq }
        }
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (inbox) {
          lines = [
            ...(mailFailed ? [inbox + '_0_END 126'] : frameMarker(inbox + '_0', mail)),
            inbox + '_END 0'
          ]
          return { terminalId: 'term_inbox' }
        }
        const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
        assert.ok(marker)
        lines = [
          ...frameMarker(marker + '_0', {
            questions: [], conflicts: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' }, caidos: []
          }),
          marker + '_END 0'
        ]
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': ({ terminalId }: { terminalId: string }) => {
        if (options.closeFails && terminalId.startsWith('term_wake_')) throw new Error('close failed')
        return { closed: true }
      },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] },
      'terminal.list': () => ({
        terminals: [{ id: 'term_sup' }, ...(!missingOrchestrator ? [{ id: 'term_orq' }] : [])],
        truncated: false
      })
    }
  })
  return {
    host,
    sent,
    setMail: (next: Record<string, unknown>[]) => { mail = next },
    getMail: () => mail,
    setMailFailed: (value: boolean) => { mailFailed = value },
    setAgentsFailed: (value: boolean) => { agentsFailed = value },
    setMissingOrchestrator: (value: boolean) => { missingOrchestrator = value },
    cleanup: async (worker: Awaited<ReturnType<typeof mountWorker>>) => {
      await worker.deactivate()
      mock.timers.reset()
      elapsed.mock.restore()
    }
  }
}

async function advanceAndFlush(ms: number) {
  mock.timers.tick(ms)
  for (let i = 0; i < 6; i += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

test('wakes a quiet orchestrator on heartbeat without state events and notifies supervisor with leído after 2 min', async () => {
  const h = mountQuietHarness({ state: 'done' })
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    assert.deepEqual(h.sent, [])

    await advanceAndFlush(10 * minute)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].to, 'run_orq')
    assert.equal(h.sent[0].subject, 'vigía: orquestador quieto')

    h.setMail([
      ...h.getMail().map(m => ({ ...m, read: true })),
      { id: 'msg_wake_1', from: 'term_wake_1', to: 'run:run_orq', type: 'handoff',
        subject: 'vigía: orquestador quieto', date: new Date(Date.now()).toISOString(), read: true }
    ])
    await advanceAndFlush(2 * minute)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].to, 'run_alpha')
    assert.match(h.sent[1].body, /leído/)
    assert.equal(h.host.callsOf('terminal.sendText').length, 0)

    await advanceAndFlush(30 * minute)
    assert.equal(h.sent.length, 2)
    assert.deepEqual(h.host.data().storage, {})
  } finally {
    await h.cleanup(worker)
  }
})

test('reports retenido: borrador and structured hold reasons without writing to the tab, and sin efecto once per episode', async () => {
  for (const scenario of [
    { label: 'borrador', warnings: [{ code: 'recipient_delivery_held', recipient: 'run:run_orq',
      message: "Queued. run:run_orq's terminal has typed text that is not sent yet; delivery is held until it is sent or cleared." }],
      expected: /retenido: borrador/ },
    { label: 'prompt', warnings: [{ code: 'recipient_delivery_held', recipient: 'run:run_orq',
      reason: 'prompt', message: 'Queued. prompt open' }],
      expected: /retenido: prompt/ },
    { label: 'sin efecto', warnings: undefined, expected: /sin efecto/ }
  ]) {
    const h = mountQuietHarness({ state: 'done', warnings: scenario.warnings })
    const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
    try {
      await advanceAndFlush(5_000)
      await advanceAndFlush(10 * minute)
      assert.equal(h.sent.length, 1, scenario.label)
      if (!scenario.warnings) h.setMail([...h.getMail(), {
        id: 'msg_wake_1', from: 'term_wake_1', to: 'run:run_orq',
        subject: 'vigía: orquestador quieto', date: new Date(Date.now()).toISOString(), read: false
      }])
      await advanceAndFlush(2 * minute)
      assert.equal(h.sent.length, 2, scenario.label)
      assert.equal(h.sent[1].to, 'run_alpha')
      assert.match(h.sent[1].body, scenario.expected)
      assert.equal(h.host.callsOf('terminal.sendText').length, 0)

      await advanceAndFlush(30 * minute)
      assert.equal(h.sent.length, 2, scenario.label + ' must not repeat in same episode')
    } finally {
      await h.cleanup(worker)
    }
  }
})

test('sends a single supervisor notice even when the orchestrator wake fails', async () => {
  const h = mountQuietHarness({ state: 'done', wakeExit: 1 })
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(10 * minute)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[0].to, 'run_orq')
    assert.equal(h.sent[1].to, 'run_alpha')
    assert.match(h.sent[1].body, /no se pudo despertar/)
    await advanceAndFlush(20 * minute)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.cleanup(worker)
  }
})

test('dryRun true by default sends nothing for quiet orchestrators across heartbeats', async () => {
  const h = mountQuietHarness({ state: 'done', dryRun: true })
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(15 * minute)
    await advanceAndFlush(2 * minute)
    assert.deepEqual(h.sent, [])
    assert.deepEqual(h.host.data().storage, {})
    assert.equal(h.host.callsOf('terminal.sendText').length, 0)
    assert.ok(worker.logs.some(line => line.includes('dry_run') && line.includes('"condition":"g"')))
  } finally {
    await h.cleanup(worker)
  }
})

async function runRealMail(missingRun: boolean, readWake = false) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-vigia-real-'))
  const alphaDir = join(root, 'alpha')
  mkdirSync(alphaDir)
  execFileSync('git', ['init', '-q', alphaDir])
  mkdirSync(join(alphaDir, '.git/supervisar'))
  writeFileSync(join(alphaDir, '.git/supervisar/run'), 'run_alpha')
  writeFileSync(join(alphaDir, '.git/supervisar/terminal'), 'term_sup')
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), 'import json; print(json.dumps({"questions":[],"conflicts":[],"caidos":[]}))\n')

  const now = 3_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const elapsed = mock.method(performance, 'now', () => Date.now() - now)

  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const statePath = join(root, 'orca-state.json')
  writeFileSync(statePath, JSON.stringify({
    sent: [],
    missingRun,
    inbox: [
      { id: 'msg_alta', run_id: 'run_alpha', from_handle: 'term_orq', to_handle: 'run:run_alpha',
        subject: 'alta: intent/feature/intent.md', body: 'run: run_orq', type: 'status',
        thread_id: null, read: 1, created_at: new Date(now - 45 * minute).toISOString(), delivered_at: new Date(now - 45 * minute).toISOString() },
      { id: 'msg_worker_st', run_id: 'run_orq', from_handle: 'term_worker', to_handle: 'run:run_orq',
        subject: 'avance', body: 'ok', type: 'status',
        thread_id: null, read: 0, created_at: new Date(now - 30 * minute).toISOString(), delivered_at: null },
      { id: 'msg_worker_resource_st', run_id: 'run_orq', from_handle: 'term_worker_resource', to_handle: 'run:run_orq',
        subject: 'avance', body: 'ok', type: 'status',
        thread_id: null, read: 0, created_at: new Date(now - 30 * minute).toISOString(), delivered_at: null },
      // Old read vigía mail must not push the read_mail frame over the PTY limit.
      ...Array.from({ length: 300 }, (_, n) => ({ id: 'msg_vigia_old_' + n, run_id: 'run_orq', from_handle: 'term_plugin',
        to_handle: 'run:run_orq', subject: 'vigía: orquestador quieto', body: 'run_orq ' + 'x'.repeat(150), type: 'handoff',
        thread_id: null, read: 1, created_at: new Date(Date.UTC(2026, 11, 14, 13) - n * minute).toISOString(), delivered_at: null }))
    ]
  }))
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys
state_file = pathlib.Path(os.environ["ORCA_STATE"])
state = json.loads(state_file.read_text())
args = sys.argv[1:]
if args[:2] == ["terminal", "list"]:
    print(json.dumps({"ok": True, "result": {"terminals": [{"handle": "term_sup"}, {"handle": "term_orq"}, {"handle": "term_worker"}], "truncated": False}}))
elif args[:3] == ["orchestration", "inbox", "--full"]:
    print(json.dumps({"ok": True, "result": {"messages": state["inbox"], "truncated": False}}))
elif args[:2] == ["orchestration", "worker-list"]:
    limit = int(args[args.index("--limit") + 1])
    if limit > 100:
        print(json.dumps({"ok": False, "error": {"code": "invalid_argument",
            "message": "Too big: expected number to be <=100"}}))
        sys.exit(1)
    if state.get("missingRun"):
        print(json.dumps({"ok": False, "error": {"code": "run_not_found"}}))
        sys.exit(1)
    assert limit == 100 and "--full" in args
    if "--cursor" not in args:
        rows = [{"dispatchId": f"ctx_{n}"} for n in range(100)]
        page = {"total": 102, "hasMore": True, "nextCursor": "second"}
    else:
        assert args[args.index("--cursor") + 1] == "second"
        rows = [{"dispatchId": "ctx_w1", "agentTerminalHandle": "term_worker"},
                {"resource": {"terminalHandle": "term_worker_resource"}}]
        page = {"total": 102, "hasMore": False}
    print(json.dumps({"ok": True, "result": {"workers": rows, "page": page}}))
elif args[:2] == ["orchestration", "send"]:
    to = args[args.index("--to") + 1]
    subject = args[args.index("--subject") + 1]
    body = args[args.index("--body") + 1]
    msg_id = f"msg_sent_{len(state['sent']) + 1}"
    state["sent"].append({"to": to, "subject": subject, "body": body, "id": msg_id})
    state["inbox"].append({
        "id": msg_id, "run_id": to[4:], "from_handle": "term_plugin", "to_handle": to,
        "subject": subject, "body": body, "type": "handoff", "thread_id": None,
        "read": 0, "created_at": "2026-12-14 14:00:00", "delivered_at": None
    })
    state_file.write_text(json.dumps(state))
    warnings = []
    if to == "run:run_orq":
        warnings = [{"code": "recipient_delivery_held", "recipient": to,
                     "message": f"Queued. {to}'s terminal has typed text that is not sent yet; delivery is held until it is sent or cleared."}]
    print(json.dumps({"ok": True, "result": {"message": {"id": msg_id}, "warnings": warnings}}))
else:
    sys.exit(1)
`)
  chmodSync(join(binDir, 'orca'), 0o755)

  let lines: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: alphaDir, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: alphaDir, name: 'alpha',
        hostId: 'local', kind: 'worktree', branch: 'main', status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: now } }],
        truncated: false },
      'agents.list': { agents: [
        { terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: now },
        { terminalId: 'term_orq', title: 'orq-feature', agent: 'claude', state: 'done', stateStartedAt: now - 20 * minute }
      ] },
      'terminal.create': ({ command }: { command: string }) => {
        assert.ok(command.length <= 4096, 'Orca limit for terminal.create')
        lines = execFileSync('sh', ['-c', command], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, ORCA_STATE: statePath }
        }).trimEnd().split('\n')
        return { terminalId: 'term_tmp' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'terminal.list': () => ({ terminals: [{ id: 'term_sup' }, { id: 'term_orq' }], truncated: false })
    }
  })

  const customMain = { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) }
  const worker = await mountStarted(customMain, { host, events: ['agent.status.changed'] })
  try {
    // Only worker status unread -> should NOT wake the orchestrator on the first heartbeat,
    // unless the run is unknown to worker-list, so nothing identifies the sender as a worker.
    await advanceAndFlush(5_000)
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).sent.length, missingRun ? 1 : 0)
    if (missingRun) return

    // Now an unread handoff arrives without any agent.status.changed event; heartbeat catches it.
    const cur = JSON.parse(readFileSync(statePath, 'utf8'))
    cur.inbox.push({
      id: 'msg_handoff_real', run_id: 'run_orq', from_handle: 'term_sup', to_handle: 'run:run_orq',
      subject: 'paso 2', body: 'dale', type: 'handoff', thread_id: null, read: 0,
      created_at: new Date(Date.now() - 20 * minute).toISOString(), delivered_at: null
    })
    writeFileSync(statePath, JSON.stringify(cur))

    await advanceAndFlush(15 * minute)
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    const afterWake = state.sent
    assert.equal(afterWake.length, 1)
    assert.equal(afterWake[0].to, 'run:run_orq')

    if (readWake) {
      const wake = state.inbox.find((row: { id: string }) => row.id === afterWake[0].id)
      assert.ok(wake)
      wake.read = 1
      writeFileSync(statePath, JSON.stringify(state))
    }
    await advanceAndFlush(2 * minute)
    const afterNotice = JSON.parse(readFileSync(statePath, 'utf8')).sent
    assert.equal(afterNotice.length, 2)
    assert.equal(afterNotice[1].to, 'run:run_alpha')
    assert.match(afterNotice[1].body, readWake ? /leído/ : /retenido: borrador/)
    assert.equal(host.callsOf('terminal.sendText').length, 0)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    elapsed.mock.restore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('real read_mail and sendWake framing ignore worker status and report recipient_delivery_held draft', () => runRealMail(false))

test('real read_mail treats worker-list run_not_found as no workers', () => runRealMail(true))

test('real read_mail keeps a recent read wake with mixed date formats and 300 older read wakes', () => runRealMail(false, true))

test('a wake whose temporary terminal fails to close still counts as sent', async () => {
  const h = mountQuietHarness({ state: 'done', closeFails: true })
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(10 * minute)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].to, 'run_orq')
    await advanceAndFlush(2 * minute)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].to, 'run_alpha')
    await advanceAndFlush(30 * minute)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.cleanup(worker)
  }
})

test('a message that condition a already woke the run for does not wake it again as quiet', async () => {
  const h = mountQuietHarness({ state: 'waiting' })
  h.setMail([
    h.getMail()[0],
    { id: 'msg_reply', kind: 'reply', from: 'term_sup', to: 'run:run_orq', thread: 'msg_question',
      date: new Date(Date.now() - minute).toISOString(), read: false }
  ])
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(20 * minute)
    const wakes = h.sent.filter(msg => msg.to === 'run_orq')
    assert.deepEqual(wakes.map(msg => msg.subject), ['vigía: espera vencida'])
  } finally {
    await h.cleanup(worker)
  }
})

test('a held condition a wake opens a quiet episode without sending another wake', async () => {
  const h = mountQuietHarness({ state: 'waiting', warnings: [
    { code: 'recipient_delivery_held', recipient: 'run:run_orq', reason: 'draft' }
  ] })
  h.setMail([h.getMail()[0], {
    id: 'msg_reply', kind: 'reply', from: 'term_sup', to: 'run:run_orq', thread: 'msg_question',
    date: new Date(Date.now() - minute).toISOString(), read: false
  }])
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    assert.deepEqual(h.sent.map(msg => [msg.to, msg.subject]), [['run_orq', 'vigía: espera vencida']])
    h.setMail([...h.getMail(), {
      id: 'msg_wake_1', from: 'term_wake_1', to: 'run:run_orq', type: 'handoff',
      subject: 'vigía: espera vencida', date: new Date(Date.now()).toISOString(), delivered_at: null, read: false
    }])

    await advanceAndFlush(15 * minute)
    assert.equal(h.sent.length, 1)
    await advanceAndFlush(2 * minute)
    assert.deepEqual(h.sent.map(msg => [msg.to, msg.subject]), [
      ['run_orq', 'vigía: espera vencida'], ['run_alpha', 'vigía: orquestador quieto']
    ])
    assert.match(h.sent[1].body, /retenido: borrador/)
    assert.ok(worker.logs.some(line => line.includes('"phase":"aviso"') &&
      line.includes('"result":"retenido: borrador"') && line.includes('"outcome":"sent"')))
    assert.equal(h.host.callsOf('terminal.sendText').length, 0)
    await advanceAndFlush(30 * minute)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.cleanup(worker)
  }
})

test('a supervisor fallback for condition a does not suppress the orchestrator wake', async () => {
  const h = mountQuietHarness({ state: 'waiting' })
  h.setMissingOrchestrator(true)
  h.setMail([h.getMail()[0], {
    id: 'msg_reply', kind: 'reply', from: 'term_sup', to: 'run:run_orq', thread: 'msg_question',
    date: new Date(Date.now() - minute).toISOString(), read: false
  }])
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    assert.deepEqual(h.sent.map(msg => msg.to), ['run_alpha'])
    h.setMissingOrchestrator(false)
    await advanceAndFlush(15 * minute)
    assert.deepEqual(h.sent.map(msg => [msg.to, msg.subject]), [
      ['run_alpha', 'vigía: espera vencida'], ['run_orq', 'vigía: orquestador quieto']
    ])
  } finally {
    await h.cleanup(worker)
  }
})

test('an invalid stored episode is reported and does not prevent a fresh wake', async () => {
  const h = mountQuietHarness({ invalidEpisode: true })
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(10 * minute)
    assert.deepEqual(h.sent.map(msg => msg.to), ['run_orq'])
    assert.ok(worker.logs.some(line => line.includes('"event":"vigia.refresh"') &&
      line.includes('"outcome":"degraded"') && line.includes('"code":"invalid_episode"')))
  } finally {
    await h.cleanup(worker)
  }
})

for (const missingReceipt of [true, false]) {
  test(missingReceipt ? 'a successful wake without a message id reports unknown and logs the missing receipt'
    : 'a wake absent from complete mail reports unknown', async () => {
    const h = mountQuietHarness({ missingReceipt })
    const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
    try {
      await advanceAndFlush(5_000)
      await advanceAndFlush(10 * minute)
      assert.deepEqual(h.sent.map(msg => msg.to), ['run_orq'])
      await advanceAndFlush(2 * minute)
      assert.deepEqual(h.sent.map(msg => msg.to), ['run_orq', 'run_alpha'])
      assert.match(h.sent[1].body, /desconocido/)
      if (missingReceipt) {
        assert.ok(worker.logs.some(line => line.includes('"event":"vigia.refresh"') &&
          line.includes('"code":"wake_receipt_missing_id"')))
      }
    } finally {
      await h.cleanup(worker)
    }
  })
}

for (const scenario of [
  { wakeTimeout: true, code: 'terminal_timeout', operation: 'orca orchestration send' },
  { failWakeStorage: true, code: 'storage_write_failed', operation: 'storage.set' }
]) {
  test('a wake with ' + scenario.code + ' reports uncertain delivery and preserves the cause', async () => {
    const h = mountQuietHarness(scenario)
    const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
    try {
      await advanceAndFlush(5_000)
      await advanceAndFlush(10 * minute)
      if (scenario.wakeTimeout) {
        await advanceAndFlush(24_000)
        await delay(250)
      }
      assert.deepEqual(h.sent.map(msg => msg.to), ['run_orq', 'run_alpha'])
      assert.match(h.sent[1].body, new RegExp('desconocido.*' + scenario.code))
      const refresh = worker.logs.map(line => JSON.parse(line)).find(log =>
        log.event === 'vigia.refresh' && log.notices.some((notice: { code?: string }) => notice.code === scenario.code))
      assert.equal(refresh?.outcome, 'degraded')
      assert.ok(refresh.id)
      assert.ok(refresh.notices.some((notice: { operation?: string }) => notice.operation === scenario.operation))
      await advanceAndFlush(20 * minute)
      assert.equal(h.sent.length, 2)
    } finally {
      await h.cleanup(worker)
    }
  })
}

test('an incomplete inbox leaves an episode pending and retries the measurement', async () => {
  const h = mountQuietHarness({})
  const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
  try {
    await advanceAndFlush(5_000)
    await advanceAndFlush(10 * minute)
    assert.equal(h.sent.length, 1)
    h.setMailFailed(true)
    await advanceAndFlush(2 * minute)
    assert.equal(h.sent.length, 1)
    h.setMailFailed(false)
    h.setMail([...h.getMail(), {
      id: 'msg_wake_1', from: 'term_wake_1', to: 'run:run_orq',
      subject: 'vigía: orquestador quieto', date: new Date(Date.now()).toISOString(), read: true
    }])
    await advanceAndFlush(minute)
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1].body, /leído/)
  } finally {
    await h.cleanup(worker)
  }
})

for (const fault of ['setMailFailed', 'setAgentsFailed'] as const) {
  test('the quiet-run heartbeat recovers from ' + fault + ' without agent events', async () => {
    const h = mountQuietHarness({})
    const worker = await mountStarted(main, { host: h.host, events: ['agent.status.changed'] })
    try {
      await advanceAndFlush(5_000)
      assert.deepEqual(h.sent, [])
      h[fault](true)
      await advanceAndFlush(10 * minute)
      assert.deepEqual(h.sent, [])
      h[fault](false)
      await advanceAndFlush(minute)
      assert.deepEqual(h.sent.map(msg => msg.to), ['run_orq'])
    } finally {
      await h.cleanup(worker)
    }
  })
}

for (const [size, transport, count] of [[33700, 'process', 2], [50000, 'process', 1], [25000, 'terminal', 1], [0, 'terminal', 2], [0, 'process', 1], [0, 'terminal', 1]] as const) {
  test(size === 0 && transport === 'terminal' && count === 1
    ? 'terminal readMail exiting 126 reports operation "leer bandeja del vigía" instead of "leer estado"'
    : 'snapshot reads vigía mail of ' + size + ' bytes with ' + transport, async () => {
    const { snapshot } = await import('../src/fuentes.ts')
    const root = mkdtempSync(join(tmpdir(), 'supervisar-mail-frame-'))
    const bin = join(root, 'bin')
    mkdirSync(bin)
    execFileSync('git', ['init', '-q', root])
    mkdirSync(join(root, '.git/supervisar'))
    writeFileSync(join(root, '.git/supervisar/run'), 'run_alpha')
    const estado = join(root, 'estado')
    const report = { questions: count === 2 ? [{ ...alpha.questions[0], question: 'q'.repeat(transport === 'process' ? 400000 : 18000) }] : [], conflicts: [], caidos: [] }
    writeFileSync(estado, 'print(' + JSON.stringify(JSON.stringify(report)) + ')')
    const mail = { id: 'msg_alta', from_handle: 'run:run_alpha', to_handle: 'run:run_alpha',
      subject: 'x'.repeat(size), body: '', type: 'status', read: 0, created_at: '2026-12-22T00:00:00Z' }
    writeFileSync(join(bin, 'orca'), `#!/usr/bin/env python3
import sys
if sys.argv[1:3] == ["terminal", "list"]:
    print('{"ok":true,"result":{"terminals":[]}}')
elif sys.argv[1:3] == ["orchestration", "inbox"]:
    ${size === 0 && count === 1 ? 'sys.exit(99)' : 'print(' + JSON.stringify(JSON.stringify({ ok: true, result: { messages: [mail] } })) + ')'}
else:
    sys.exit(99)
`, { mode: 0o755 })
    let lines: string[] = []
    const calls: string[] = []
    const orca = { host: { async call(method: string, params: { command: string }) {
      calls.push(method)
      switch (method) {
        case 'project.list': return { projects: Array.from({ length: count }, (_, index) => ({ id: index ? 'beta' : 'alpha', name: 'project', path: root, kind: 'git', hostId: 'local' })) }
        case 'settings.get': return { settings: {} }
        case 'workspace.list': return { workspaces: [{ id: 'ws', projectId: 'alpha', hostId: 'local' }] }
        case 'terminal.create':
          lines = execFileSync('sh', ['-c', params.command], {
            encoding: 'utf8', env: { ...process.env, PATH: bin + ':/usr/bin:/bin' }
          }).trimEnd().slice(-32768).split('\n')
          return { terminalId: 'term_tmp' }
        case 'terminal.read': return { lines, truncated: false }
        case 'terminal.close': return { closed: true }
        default: throw new Error('unexpected host call: ' + method)
      }
    } } } as unknown as OrcaWorkerApi
    const failures: { operation: string; code: string }[] = []
    const timeouts: number[] = []
    const originalExecFile = childProcess.execFile
    const execMock = mock.method(childProcess, 'execFile', (...args: Parameters<typeof originalExecFile>) => {
      const options = args[2] as { timeout: number }
      timeouts.push(options.timeout)
      return Reflect.apply(originalExecFile, childProcess, args)
    })
    syncBuiltinESMExports()
    try {
      const result = await snapshot(orca, failures, [], new Set(), estado, transport === 'process' ? bin : null)
      if (transport === 'terminal' && count === 2) {
        assert.ok(result.view.projects[0].error)
        assert.deepEqual(result.view.projects[0].questions, [])
        assert.equal(result.view.projects[1].questions[0].question, report.questions[0].question)
        assert.deepEqual(failures, [{ operation: 'leer estado', code: 'invalid_frame' }])
        return
      }
      assert.equal(result.view.projects[0].error, undefined)
      if (size === 0 && transport === 'terminal') {
        assert.deepEqual(result.mail, [])
        assert.deepEqual(failures, [{ operation: 'leer bandeja del vigía', code: 'invalid_output' }])
        return
      }
      if (transport === 'process') {
        assert.ok(!calls.includes('terminal.create'))
        assert.deepEqual(timeouts, [23000 * count, 23000])
        if (size === 0) {
          assert.deepEqual(result.mail, [])
          assert.deepEqual(failures, [{ operation: 'leer bandeja del vigía', code: 'invalid_output' }])
          return
        }
        assert.deepEqual(failures, [])
        assert.equal(result.mail[0].subject, mail.subject)
        if (count === 2) {
          assert.equal(result.view.projects[1].questions[0].question, report.questions[0].question)
        }
      } else {
        assert.deepEqual(failures, [{ operation: 'leer bandeja del vigía', code: 'output_too_large' }])
      }
    } finally {
      execMock.mock.restore()
      syncBuiltinESMExports()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// --- REQ-19: the watcher cannot read ---

const notReadable = 'vigía: no puedo leer'
type Failure = 'ok' | 'fail' | 'missing' | 'skip' | 'missing-directory'

async function withReads(run: (h: ReturnType<typeof mountReadHarness>) => Promise<void>, options: { dryRun?: boolean } = {}) {
  const h = mountReadHarness(options)
  try {
    await h.mount()
    await run(h)
  } finally {
    await h.cleanup()
  }
}

/** Two supervised projects, each with its own supervisor tab; every `read` is exactly one refresh. */
function mountReadHarness({ dryRun = false }) {
  const now = 3_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const elapsed = mock.method(performance, 'now', () => Date.now() - now)
  const names = ['alpha', 'beta']
  const state = {
    // Per project: a frame exit code that breaks only its estado read.
    estado: {} as Record<string, Failure | 126 | 125>,
    estadoBatch: false,
    mail: false,
    dryRun,
    listFails: false,
    projects: names,
    notices: undefined as unknown[] | undefined,
    supervisor: 'waiting' as 'waiting' | 'working' | 'absent',
    wake: 'ok' as 'ok' | 'rejected' | 'lost'
  }
  const sent: { to: string; subject: string; body: string }[] = []
  let lines: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': () => ({ settings: state.dryRun ? {} : { dryRun: false } }),
      'project.list': () => {
        if (state.listFails) throw new Error('fixture: projects unavailable')
        return { projects: state.projects.map(name => ({ id: name, name, kind: 'git', path: '/' + name, hostId: 'local' })), truncated: false }
      },
      'workspace.list': () => ({ workspaces: state.projects.map(name => ({ id: 'ws_' + name, projectId: name, path: '/' + name,
        name, hostId: 'local', kind: 'worktree', branch: 'main',
        status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: now } })), truncated: false }),
      'agents.list': ({ workspaceId }: { workspaceId: string }) => ({ agents: state.supervisor === 'absent' ? [] : [
        { terminalId: 'term_' + workspaceId.slice(3), title: 'sup', agent: 'claude', state: state.supervisor, stateStartedAt: now }
      ] }),
      'terminal.list': ({ workspaceId }: { workspaceId: string }) => ({
        terminals: state.supervisor === 'absent' ? [] : [{ id: 'term_' + workspaceId.slice(3) }], truncated: false
      }),
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        if (wake) {
          sent.push({
            to: command.match(/run:(run_[a-z]+)/)?.[1] ?? '',
            subject: command.match(/vigía: [^\x27"]+/)?.[0] ?? '',
            body: command.match(/--body[\x27"\s]+([^\x27"]+)/)?.[1] ?? ''
          })
          lines = state.wake === 'rejected' ? [wake + '_END 1'] : state.wake === 'lost' ? [] : [wake + '_END 0']
          return { terminalId: 'term_wake' }
        }
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (inbox) {
          lines = [...(state.mail ? [inbox + '_0_END 126'] : frameMarker(inbox + '_0', [])), inbox + '_END 0']
          return { terminalId: 'term_inbox' }
        }
        const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
        assert.ok(marker)
        lines = state.estadoBatch ? [marker + '_END 1'] : [...state.projects.flatMap((name, index) => {
          const failure = state.estado[name] ?? 'ok'
          const key = marker + '_' + index
          if (failure === 'missing') return [key + '_END 127']
          if (typeof failure === 'number' || failure === 'skip' || failure === 'missing-directory') return [key + '_END ' + failure]
          return frameMarker(key, { questions: [], conflicts: [], caidos: [],
            vigia: { run: 'run_' + name, supervisor: 'term_' + name },
            ...(state.notices && { avisos_pestana: state.notices }) })
        }), marker + '_END 0']
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] }
    }
  })
  let worker: Awaited<ReturnType<typeof mountWorker>>
  const logs: string[] = []
  const unmount = async () => {
    logs.push(...worker.logs)
    await worker.deactivate()
  }
  return {
    host, sent, state,
    mount: async () => { worker = await mountStarted(main, { host }) },
    restart: async () => {
      await unmount()
      worker = await mountStarted(main, { host })
    },
    read: async (times = 1) => {
      for (let i = 0; i < times; i += 1) {
        await advanceAndFlush(minute)
        await worker.request('pendientes').catch(() => undefined)
      }
    },
    refreshes: () => host.callsOf('project.list').length,
    logs: () => [...logs, ...worker.logs],
    cleanup: async () => {
      await worker.deactivate()
      mock.timers.reset()
      elapsed.mock.restore()
    }
  }
}

test('two failed reads and a good one notify nobody and restart the count', () => withReads(async h => {
  h.state.mail = true
  await h.read(2)
  h.state.mail = false
  await h.read()
  h.state.mail = true
  await h.read(2)
  assert.deepEqual(h.sent, [])
}))

test('the third failed read notifies each supervisor once per failure, across restarts', () => withReads(async h => {
  await h.read()
  h.state.mail = true
  await h.read(3)
  assert.deepEqual(h.sent.map(msg => [msg.to, msg.subject, msg.body]), ['run_alpha', 'run_beta'].map(
    run => [run, notReadable, 'leer bandeja del vigía invalid_output']))
  await h.read()
  assert.equal(h.sent.length, 2)
  await h.restart()
  await h.read(4)
  assert.equal(h.sent.length, 2)
  h.state.mail = false
  await h.read()
  assert.deepEqual(h.host.data().storage, {})
  h.state.mail = true
  await h.read(3)
  assert.equal(h.sent.length, 4)
  assert.ok(h.logs().some(line => line.includes('"event":"vigia.refresh"') && line.includes('"condition":"lectura"') &&
    line.includes('leer bandeja del vigía') && line.includes('invalid_output') && line.includes('"outcome":"sent"')))
}))

test('a read that was not attempted does not move the count of the inbox', () => withReads(async h => {
  h.state.mail = true
  await h.read(2)
  h.state.estadoBatch = true
  await h.read()
  h.state.estadoBatch = false
  assert.deepEqual(h.sent, [])
  await h.read()
  assert.deepEqual(h.sent.map(msg => msg.body), Array(2).fill('leer bandeja del vigía invalid_output'))
}))

test('when every estado fails it notifies the last known supervisors and keeps rereading on its own', () => withReads(async h => {
  await h.read()
  h.state.estadoBatch = true
  await h.read()
  await advanceAndFlush(minute)
  await advanceAndFlush(minute)
  assert.equal(h.refreshes(), 4)
  assert.deepEqual(h.sent.map(msg => [msg.to, msg.body]),
    ['run_alpha', 'run_beta'].map(run => [run, 'leer estado terminal_command_failed']))
}))

test('estado failing since startup has no supervisor to notify', () => withReads(async h => {
  h.state.estadoBatch = true
  await h.read(4)
  assert.deepEqual(h.sent, [])
}))

test('each project reports its own code, and a new code is not a new failure', () => withReads(async h => {
  await h.read()
  h.state.estado = { alpha: 126, beta: 125 }
  await h.read(3)
  assert.deepEqual(h.sent.map(msg => [msg.to, msg.body]),
    [['run_alpha', 'leer estado invalid_output'], ['run_beta', 'leer estado output_too_large']])
  h.state.estado = { alpha: 125, beta: 126 }
  await h.read(3)
  assert.equal(h.sent.length, 2)
}))

for (const supervisor of ['working', 'absent'] as const) {
  test('a notice waits while the supervisor is ' + supervisor + ' and arrives later', () => withReads(async h => {
    await h.read()
    h.state.supervisor = supervisor
    h.state.mail = true
    await h.read(4)
    assert.deepEqual(h.sent, [])
    assert.deepEqual(h.host.data().storage, {})
    h.state.supervisor = 'waiting'
    await advanceAndFlush(minute)
    assert.equal(h.sent.length, 2)
  }))
}

test('a rejected notice is retried and an uncertain one is not repeated', async () => {
  await withReads(async h => {
    await h.read()
    h.state.wake = 'rejected'
    h.state.mail = true
    await h.read(3)
    assert.equal(h.sent.length, 2)
    assert.deepEqual(h.host.data().storage, {})
    h.state.wake = 'ok'
    await h.read()
    assert.equal(h.sent.length, 4)
    await h.read()
    assert.equal(h.sent.length, 4)
  })
  await withReads(async h => {
    h.state.projects = ['alpha']
    await h.read()
    h.state.wake = 'lost'
    h.state.mail = true
    await h.read(2)
    // The third read hangs on the send until the fake clock passes its deadline: do not await it.
    await advanceAndFlush(minute)
    await advanceAndFlush(24_000)
    await delay(250)
    h.state.wake = 'ok'
    await h.read(2)
    assert.equal(h.sent.length, 1)
    assert.equal(Object.keys(h.host.data().storage).length, 1)
  })
})

test('log-only mode sends and stores nothing and logs each failure once', () => withReads(async h => {
  await h.read()
  h.state.mail = true
  await h.read(6)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.host.data().storage, {})
  const lines = h.logs().filter(line => line.includes('"condition":"lectura"'))
  assert.equal(lines.length, 1, JSON.stringify(lines))
  assert.ok(lines[0].includes('dry_run') && lines[0].includes('invalid_output'))
}, { dryRun: true }))

test('a delivered notice survives the cleanup of a complete refresh that did not attempt that read', () => withReads(async h => {
  await h.read()
  h.state.estado = { beta: 126 }
  await h.read(3)
  h.state.estado = { beta: 'missing' }
  await h.read()
  assert.equal(Object.keys(h.host.data().storage).length, 1)
  h.state.estado = { beta: 126 }
  await h.read(3)
  assert.equal(h.sent.length, 1)
}))

test('a project removed from Orca leaves no failure and no rereading', () => withReads(async h => {
  h.state.supervisor = 'absent'
  h.state.estado = { beta: 126 }
  await h.read(3)
  h.state.projects = ['alpha']
  h.state.estado = {}
  await h.read()
  const before = h.refreshes()
  await advanceAndFlush(5 * minute)
  // Only the 4-minute notice poll: a failed-read retry would add one per minute.
  assert.equal(h.refreshes(), before + 1)
}))

test('a refresh that ends in an exception still rereads a pending failure', () => withReads(async h => {
  await h.read()
  h.state.mail = true
  await h.read()
  h.state.listFails = true
  const before = h.refreshes()
  await advanceAndFlush(minute)
  await advanceAndFlush(minute)
  assert.equal(h.refreshes(), before + 2)
}))

test('a logged failure asks for no rereading, and is notified once log-only is turned off', () => withReads(async h => {
  await h.read()
  h.state.mail = true
  await h.read(3)
  const before = h.refreshes()
  await advanceAndFlush(5 * minute)
  // Only the 4-minute notice poll: a failed-read retry would add one per minute.
  assert.equal(h.refreshes(), before + 1)
  h.state.dryRun = false
  h.state.supervisor = 'working'
  await h.read()
  h.state.supervisor = 'waiting'
  await advanceAndFlush(minute)
  assert.equal(h.sent.length, 2)
}, { dryRun: true }))

for (const gone of ['missing-directory', 'skip'] as const) {
  test('a project whose estado answers ' + gone + ' leaves no failure and no rereading', () => withReads(async h => {
    h.state.supervisor = 'absent'
    h.state.estado = { beta: 126 }
    await h.read(3)
    h.state.estado = { beta: gone }
    await h.read()
    const before = h.refreshes()
    await advanceAndFlush(5 * minute)
    // Only the 4-minute notice poll: a failed-read retry would add one per minute.
    assert.equal(h.refreshes(), before + 1)
  }))
}

// --- REQ-20, REQ-21, REQ-23: a free text answer read and left unattended ---

const unattended = 'vigía: respuesta sin atender'

function mountFreeHarness(options: { dryRun?: boolean } = {}) {
  const conversations = join(process.env.HOME!, '.claude/projects/alpha')
  mkdirSync(conversations, { recursive: true })
  writeFileSync(join(conversations, 'session-1.jsonl'), '')
  const now = 3_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const elapsed = mock.method(performance, 'now', () => Date.now() - now)
  const iso = (at: number) => new Date(at).toISOString()
  const answer = (id: string, at = now - 5 * minute, read = true): Record<string, unknown> =>
    ({ id, kind: 'reply', from: 'term_sup', to: 'run:run_orq', thread: 'msg_question', date: iso(at), created_at: iso(at), read })
  const alta = { id: 'msg_alta', kind: 'alta', from: 'term_orq', to: 'run:run_alpha', run: 'run_orq',
    intent: 'intent/feature/intent.md', date: iso(now - 45 * minute), read: true }
  const state = {
    open: true,
    mail: [alta, answer('msg_r1')] as Record<string, unknown>[],
    supervisor: 'waiting' as 'waiting' | 'working' | 'absent',
    orq: 'done' as 'done' | 'working' | 'waiting',
    orqTerminal: 'term_orq' as string | null,
    dormidas: [] as { terminal: string; worktree: string }[],
    unsafe: false,
    estadoFails: false,
    wake: 'ok' as 'ok' | 'rejected' | 'lost',
    notice: 'ok' as 'ok' | 'lost',
    questionTerminal: undefined as string | undefined,
    permission: false
  }
  const sent: { to: string; subject: string; body: string }[] = []
  let lines: string[] = []
  const tabs = () => [...(state.supervisor === 'absent' ? [] : ['term_sup']), ...(state.orqTerminal ? [state.orqTerminal] : [])]
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: options.dryRun ? {} : { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
      'workspace.list': () => ({ workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha', hostId: 'local',
        kind: 'worktree', branch: 'main', status: { state: state.permission ? 'permission' : 'active', unread: false, terminalCount: 2, lastActivityAt: now } }], truncated: false }),
      'agents.list': () => ({ agents: tabs().map(terminalId => ({ terminalId, title: terminalId === 'term_sup' ? 'sup-alpha' : 'orq',
        agent: 'claude', state: terminalId === 'term_sup' ? state.supervisor : state.orq, stateStartedAt: now - 20 * minute })) }),
      'terminal.list': () => ({ terminals: tabs().map(id => ({ id })), truncated: false }),
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        if (wake) {
          const to = command.match(/run:(run_[a-z]+)/)?.[1] ?? ''
          sent.push({ to, subject: command.match(/vigía: [^\x27"]+/)?.[0] ?? '', body: command.match(/--body[\x27"\s]+([^\x27"]+)/)?.[1] ?? '' })
          const outcome = to === 'run_orq' ? state.wake : state.notice
          lines = outcome === 'rejected' ? [wake + '_END 1'] : outcome === 'lost' ? []
            : [...frameMarker(wake + '_0', { ok: true, result: { message: { id: 'msg_wake_' + sent.length } } }), wake + '_END 0']
          return { terminalId: 'term_wake' }
        }
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (inbox) {
          lines = [...frameMarker(inbox + '_0', state.mail), inbox + '_END 0']
          return { terminalId: 'term_inbox' }
        }
        const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
        assert.ok(marker)
        lines = state.estadoFails ? [marker + '_0_END 126', marker + '_END 0'] : [...frameMarker(marker + '_0', {
          questions: state.open ? [{ ...alpha.questions[0], msg_id: 'msg_question', run: 'run_orq', free_text: 'private answer',
            ...(state.questionTerminal && { terminal: state.questionTerminal }) }] : [],
          conflicts: [], caidos: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
          ...(state.unsafe && { nivel: 'segundo-plano' }),
          dormidas: state.dormidas.map(row => ({ ...row, run: 'run_orq', msg_id: 'msg_alta', created_at: iso(now), session: 'session-1',
            profile: 'claude', status: null, intent: 'intent/feature/intent.md', questions: [] }))
        }), marker + '_END 0']
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] }
    }
  })
  let worker: Awaited<ReturnType<typeof mountWorker>>
  const logs: string[] = []
  return {
    host, sent, state, answer,
    routes: () => sent.map(msg => msg.to),
    mount: async () => { worker = await mountStarted(main, { host }) },
    restart: async () => {
      logs.push(...worker.logs)
      await worker.deactivate()
      worker = await mountStarted(main, { host })
    },
    // Only the plugin's own timers: no events and no panel requests.
    pass: async (minutes: number) => { for (let i = 0; i < minutes; i += 1) await advanceAndFlush(minute) },
    logs: () => [...logs, ...worker.logs],
    cleanup: async () => {
      await worker.deactivate()
      mock.timers.reset()
      elapsed.mock.restore()
    }
  }
}

function freeTest(name: string, run: (h: ReturnType<typeof mountFreeHarness>) => Promise<void>, options: { dryRun?: boolean } = {}) {
  test('free text: ' + name, async () => {
    const h = mountFreeHarness(options)
    try {
      await h.mount()
      await run(h)
    } finally {
      await h.cleanup()
    }
  })
}

freeTest('attended before the threshold, nothing is sent', async h => {
  await h.pass(5)
  h.state.open = false
  await h.pass(40)
  assert.deepEqual(h.sent, [])
})

freeTest('wakes once, then tells the supervisor once after another threshold', async h => {
  await h.pass(12)
  assert.deepEqual(h.sent, [{ to: 'run_orq', subject: unattended, body: 'run_orq msg_question msg_r1' }])
  await h.pass(10)
  assert.equal(h.sent.length, 1)
  await h.pass(8)
  assert.deepEqual(h.routes(), ['run_orq', 'run_alpha'])
  assert.equal(h.sent[1].subject, unattended)
  assert.match(h.sent[1].body, /^run_orq msg_question msg_r1 /)
  await h.pass(40)
  assert.equal(h.sent.length, 2)
  assert.equal(h.logs().some(line => line.includes('private answer')), false)
  h.state.open = false
  await h.pass(20)
  assert.deepEqual(h.host.data().storage, {})
})

freeTest('attended between the wake and the notice, no notice', async h => {
  await h.pass(12)
  h.state.open = false
  await h.pass(40)
  assert.deepEqual(h.routes(), ['run_orq'])
  assert.deepEqual(h.host.data().storage, {})
})

freeTest('a working orchestrator is not woken', async h => {
  h.state.orq = 'working'
  await h.pass(40)
  assert.deepEqual(h.sent, [])
})

freeTest('a newer unread answer says nothing, and once read it is another episode', async h => {
  h.state.mail = [...h.state.mail, h.answer('msg_r2', Date.now(), false)]
  await h.pass(12)
  assert.equal(h.sent.some(msg => msg.subject === unattended), false)
  h.state.mail = [h.state.mail[0], h.answer('msg_r1'), h.answer('msg_r2', Date.now())]
  await h.pass(20)
  assert.equal(h.sent.filter(msg => msg.subject === unattended && msg.body.includes('msg_r2')).length, 1)
})

freeTest('read after an expired-wait wake, it wakes again as unattended', async h => {
  h.state.mail = [h.state.mail[0], h.answer('msg_r1', undefined, false)]
  await h.pass(12)
  const before = h.sent.length
  assert.ok(before > 0)
  assert.equal(h.sent.some(msg => msg.subject === unattended), false)
  h.state.mail = [h.state.mail[0], h.answer('msg_r1')]
  await h.pass(16)
  assert.deepEqual(h.sent.slice(before).filter(msg => msg.to === 'run_orq').map(msg => msg.subject), [unattended])
})

freeTest('a quiet-mail wake in the same read leaves the unattended wake for the next one', async h => {
  h.state.mail = [...h.state.mail, { id: 'msg_hand', from: 'term_sup', to: 'run:run_orq', type: 'handoff', subject: 'paso 2',
    date: new Date(Date.now() - 5 * minute).toISOString(), read: false }]
  await h.pass(10)
  assert.deepEqual(h.sent.map(msg => msg.subject), ['vigía: orquestador quieto'])
  assert.equal(Object.keys(h.host.data().storage).some(key => key.startsWith('vigia:["h"')), false)
  await h.pass(1)
  assert.deepEqual(h.sent.map(msg => msg.subject).slice(0, 2), ['vigía: orquestador quieto', unattended])
})

freeTest('a dormant orchestrator is woken by mail at its new handle', async h => {
  h.state.orqTerminal = 'term_new'
  h.state.dormidas = [{ terminal: 'term_new', worktree: '/alpha/orq' }]
  await h.pass(12)
  assert.deepEqual(h.routes(), ['run_orq'])
})

freeTest('a blocked dormant orchestrator goes straight to the supervisor', async h => {
  h.state.unsafe = true
  h.state.dormidas = [{ terminal: 'term_orq', worktree: '/alpha/orq' }]
  await h.pass(12)
  assert.deepEqual(h.routes(), ['run_alpha'])
  await h.pass(30)
  assert.equal(h.sent.length, 1)
})

freeTest('without a tab it goes straight to the supervisor', async h => {
  h.state.orqTerminal = null
  await h.pass(12)
  assert.deepEqual(h.routes(), ['run_alpha'])
  assert.match(h.sent[0].body, /no se pudo despertar/)
})

freeTest('a rejected wake goes straight to the supervisor', async h => {
  h.state.wake = 'rejected'
  await h.pass(12)
  assert.deepEqual(h.routes(), ['run_orq', 'run_alpha'])
  assert.match(h.sent[1].body, /no se pudo despertar/)
  await h.pass(30)
  assert.equal(h.sent.length, 2)
})

freeTest('an uncertain wake counts as woken and is not repeated', async h => {
  h.state.wake = 'lost'
  await h.pass(10)
  await advanceAndFlush(24_000)
  await delay(250)
  assert.deepEqual(h.routes(), ['run_orq'])
  await h.pass(30)
  assert.deepEqual(h.routes(), ['run_orq', 'run_alpha'])
  assert.match(h.sent[1].body, /desconocido/)
})

freeTest('an unreadable project neither closes nor deletes the episode', async h => {
  await h.pass(12)
  h.state.estadoFails = true
  h.state.open = false
  await h.pass(2)
  assert.equal(Object.keys(h.host.data().storage).filter(key => key.startsWith('vigia:["h"')).length, 1)
})

for (const supervisor of ['working', 'absent'] as const) {
  freeTest('the notice waits while the supervisor is ' + supervisor + ', also across a restart', async h => {
    h.state.supervisor = supervisor
    await h.pass(35)
    assert.deepEqual(h.routes(), ['run_orq'])
    await h.restart()
    await h.pass(2)
    h.state.supervisor = 'waiting'
    await h.pass(2)
    assert.deepEqual(h.routes(), ['run_orq', 'run_alpha'])
    await h.restart()
    await h.pass(20)
    assert.equal(h.sent.length, 2)
  })
}

freeTest('log-only mode sends and stores nothing and logs it once', async h => {
  await h.pass(30)
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.host.data().storage, {})
  const lines = h.logs().filter(line => line.includes('"condition":"h"'))
  assert.equal(lines.length, 1, JSON.stringify(lines))
  assert.ok(lines[0].includes('dry_run') && lines[0].includes('msg_r1'))
}, { dryRun: true })

test('free text: the real inbox read brings the answers of a run whose tab is gone', async () => {
  const { snapshot } = await import('../src/fuentes.ts')
  const root = mkdtempSync(join(tmpdir(), 'supervisar-mail-free-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  execFileSync('git', ['init', '-q', root])
  mkdirSync(join(root, '.git/supervisar'))
  writeFileSync(join(root, '.git/supervisar/run'), 'run_alpha')
  const estado = join(root, 'estado')
  writeFileSync(estado, 'print(' + JSON.stringify(JSON.stringify({ conflicts: [], caidos: [],
    questions: [{ ...alpha.questions[0], msg_id: 'msg_question', run: 'run_orq', free_text: 'private answer' }] })) + ')')
  const row = (id: string, from_handle: string, to_handle: string, subject: string) => ({ id, from_handle, to_handle,
    subject, body: 'run: run_orq', type: 'status', thread_id: 'msg_question', read: 1, created_at: '2026-12-22T00:00:00Z' })
  const messages = [row('msg_alta', 'term_gone', 'run:run_alpha', 'alta: intent/feature/intent.md'),
    row('msg_r1', 'term_sup', 'run:run_orq', 'Re: question')]
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env python3
import sys
if sys.argv[1:3] == ["terminal", "list"]:
    print('{"ok":true,"result":{"terminals":[]}}')
else:
    print(${JSON.stringify(JSON.stringify({ ok: true, result: { messages } }))})
`, { mode: 0o755 })
  const orca = { host: { async call(method: string) {
    if (method === 'project.list') return { projects: [{ id: 'alpha', name: 'alpha', path: root, kind: 'git', hostId: 'local' }] }
    if (method === 'settings.get') return { settings: {} }
    if (method === 'workspace.list') return { workspaces: [{ id: 'ws', projectId: 'alpha', hostId: 'local' }] }
    throw new Error('unexpected host call: ' + method)
  } } } as unknown as OrcaWorkerApi
  try {
    const { mail } = await snapshot(orca, [], [], new Set(), estado, bin)
    assert.deepEqual(mail.map(item => [item.id, item.kind]), [['msg_alta', 'alta'], ['msg_r1', 'reply']])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a startup read does not report a fallen orchestrator until the window is over', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  let lines: string[] = []
  let notices = 0
  const lost = { run: 'run_lost', msg_id: 'msg_lost', created_at: '2026-12-22T00:00:00Z', session: 'session-1',
    profile: 'claude', worktree: '/alpha/lost', status: 'inactive', intent: alpha.caidos[0].intent, questions: [] }
  const frame = (key: string, data: unknown) => [key + '_BEGIN',
    Buffer.from(JSON.stringify(data)).toString('base64'), key + '_END 0']
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha',
        hostId: 'local', kind: 'worktree', branch: 'main', status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: 0 } }], truncated: false },
      'agents.list': { agents: [{ terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: 0 }] },
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (wake) {
          assert.match(command, /vigía: orquestador caído/)
          notices++
          lines = [wake + '_END 0']
        } else if (inbox) {
          lines = [...frameMarker(inbox + '_0', []), inbox + '_END 0']
        } else {
          const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)![0]
          lines = [...frame(marker + '_0', { questions: [], conflicts: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
            caidos: [lost] }), marker + '_END 0']
        }
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] },
      'terminal.list': { terminals: [{ id: 'term_sup' }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('pendientes')
    assert.equal(notices, 0)
    now = 31_000
    mock.timers.tick(15_000)
    const view = await worker.request('pendientes')
    for (let turn = 0; notices === 0 && turn < 100_000; turn++) await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(notices, 1)
    assert.equal(view.projects[0].caidos.length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
  }
})

freeTest('an orchestrator that woke with a new handle and sent no alta is still woken', async h => {
  h.state.orqTerminal = 'term_new'
  h.state.questionTerminal = 'term_new'
  await h.pass(12)
  assert.deepEqual(h.routes(), ['run_orq'])
})

const unsafeLines = (logs: string[], phase: string) =>
  logs.filter(line => line.includes('"condition":"h","phase":"' + phase + '"') && line.includes('no_safe_target'))

freeTest('a notice without a safe target is logged once', async h => {
  h.state.orqTerminal = null
  h.state.supervisor = 'working'
  await h.pass(40)
  assert.equal(unsafeLines(h.logs(), 'aviso').length, 1, JSON.stringify(h.logs()))
  assert.deepEqual(h.sent, [])
})

freeTest('a wake without a safe target is logged once', async h => {
  h.state.permission = true
  await h.pass(40)
  assert.equal(unsafeLines(h.logs(), 'despertar').length, 1, JSON.stringify(h.logs()))
  assert.deepEqual(h.sent, [])
})

freeTest('an uncertain notice to the supervisor is not repeated', async h => {
  h.state.orqTerminal = null
  h.state.notice = 'lost'
  await h.pass(10)
  await advanceAndFlush(24_000)
  await delay(250)
  assert.deepEqual(h.routes(), ['run_alpha'])
  await h.pass(30)
  assert.deepEqual(h.routes(), ['run_alpha'])
})

test('free text: an expired wait and an unattended answer of one run wake it once in the same read', async () => {
  const h = mountFreeHarness()
  try {
    const at = Date.now()
    h.state.orq = 'waiting'
    h.state.mail = [h.state.mail[0], h.answer('msg_r1', at - 30 * minute),
      { ...h.answer('msg_r9', at - 10 * minute, false), thread: 'msg_other' }]
    await h.mount()
    for (let turn = 0; h.sent.length === 0 && turn < 20; turn += 1) await advanceAndFlush(1_000)
    assert.deepEqual(h.sent.map(msg => msg.subject), ['vigía: espera vencida'])
  } finally {
    await h.cleanup()
  }
})

test('read failures with no known supervisor ask for no rereading', async () => {
  const { readRetryAt, vigilar } = await import('../src/vigia-worker.ts')
  const orca = { log: () => {}, host: { async call(method: string) {
    return method === 'storage.keys' ? { keys: [] } : {}
  } } } as unknown as OrcaWorkerApi
  const source = (reads: object[]) => ({ view: { projects: [] }, settings: {}, watched: [], projects: [], mail: [],
    complete: false, known: ['alpha'], reads }) as unknown as Parameters<typeof vigilar>[1]
  await vigilar(orca, source([{ project: 'alpha', read: 'estado', failure: { operation: 'estado', code: 'x' } }]),
    new Set(), () => true, 'id')
  assert.equal(readRetryAt(orca), Infinity)
})

test('a provisional read keeps a stored fallen mark and the notice is not repeated', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  let lines: string[] = []
  let notices = 0
  const lost = { run: 'run_lost', msg_id: 'msg_lost', created_at: '2026-12-22T00:00:00Z', session: 'session-1',
    profile: 'claude', worktree: '/alpha/lost', status: 'inactive', intent: alpha.caidos[0].intent, questions: [] }
  const frame = (key: string, data: unknown) => [...frameMarker(key, data)]
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha',
        hostId: 'local', kind: 'worktree', branch: 'main', status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: 0 } }], truncated: false },
      'agents.list': { agents: [{ terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: 0 }] },
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (wake) {
          notices++
          lines = [wake + '_END 0']
        } else if (inbox) {
          lines = [...frameMarker(inbox + '_0', []), inbox + '_END 0']
        } else {
          const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)![0]
          lines = [...frame(marker + '_0', { questions: [], conflicts: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
            caidos: [lost] }), marker + '_END 0']
        }
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] },
      'terminal.list': { terminals: [{ id: 'term_sup' }], truncated: false }
    }
  })
  let worker = await mountWorker(main, { host })
  const marks = () => Object.keys(host.data().storage).filter(key => key.startsWith('vigia:["f"')).length
  const recheck = async () => {
    now += 31_000
    mock.timers.tick(15_000)
    await worker.request('pendientes')
    for (let turn = 0; turn < 2_000; turn++) await new Promise<void>(resolve => setImmediate(resolve))
  }
  try {
    await worker.request('pendientes')
    await recheck()
    assert.equal(notices, 1)
    assert.equal(marks(), 1)
    await worker.deactivate()
    worker = await mountWorker(main, { host })
    const view = await worker.request('pendientes') as { checking?: boolean }
    assert.equal(view.checking, true)
    assert.equal(marks(), 1)
    await recheck()
    assert.equal(notices, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
  }
})

test('tab notices count in the status bar', () => withReads(async h => {
  h.state.projects = ['alpha']
  h.state.notices = [{ terminal: 'term_alpha', name: 'sup-alpha', kind: 'permiso', since: '2026-12-24T19:00:00Z' }]
  await h.read()
  assert.deepEqual(h.host.callsOf('statusBar.update').at(-1), {
    id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
  })
}))

test('with projects it reads again 4 minutes after the last read without events, after a failed one too', () => withReads(async h => {
  await h.read()
  const first = h.refreshes()
  await advanceAndFlush(4 * minute - 1)
  assert.equal(h.refreshes(), first)
  await advanceAndFlush(1)
  assert.equal(h.refreshes(), first + 1)
  h.state.listFails = true
  await advanceAndFlush(4 * minute)
  assert.equal(h.refreshes(), first + 2)
  await advanceAndFlush(4 * minute)
  assert.equal(h.refreshes(), first + 3)
}))

test('without projects it does not read again on its own', () => withReads(async h => {
  h.state.projects = []
  await h.read()
  const first = h.refreshes()
  await advanceAndFlush(20 * minute)
  assert.equal(h.refreshes(), first)
}))

test('REQ-3: the bar skips tapped tab notices, also one tapped while the watcher runs', async () => {
  const notice = { terminal: 'term_perm', name: 'orq-importar', kind: 'permiso' as const, since: '2026-12-24T19:00:00Z' }
  const view = (tocado?: true) => ({ checking: true, incomplete: true, complete: false, projects: [{
    id: 'alpha', name: 'alpha', questions: [], conflicts: [], caidos: [], suspendidos: [],
    avisos_pestana: [{ ...notice, ...(tocado && { tocado }) }]
  }] })
  const texts: string[] = []
  const orca = { log: () => {}, host: { call: async (_method: string, params: { text: string }) => { texts.push(params.text) } } }
  const source = { view: view(), settings: {}, watched: [], projects: [], known: [], reads: [], mail: [], complete: false }
  await updateQuestionsStatus(orca as never, view(true), true)
  await vigilar(orca as never, source as never, new Set(), () => true, 'id', () => view(true))
  assert.deepEqual(texts, ['0 preguntas', '0 preguntas'])
})
