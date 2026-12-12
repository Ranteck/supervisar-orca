import { readFileSync } from 'node:fs'
import { mock } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'

const { alpha } = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const minute = 60_000
const cases = [
  { name: 'notifies the supervisor and does not repeat at 30 minutes', state: 'waiting', question: true, target: 'run_alpha' },
  { name: 'schedules the first deadline without an agent event', state: 'waiting', age: 14,
    question: true, conflict: true, deadline: true, target: 'run_alpha' },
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
    state: 'waiting', caido: true, noSupervisor: true }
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
    const mail = caido ? [] : [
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
            const evidence = caido
              ? command.match(/run: run_lost sesión: sin sesión perfil: sin perfil/)?.[0]
              : command.match(/msg_(reply|question)/)?.[0]
            assert.ok(run && evidence)
            assert.match(command, caido ? /vigía: orquestador caído/ : /vigía: espera vencida/)
            assert.equal(/private question|a\) CSV/.test(command), false)
            sent.push({ run, subject: caido ? 'vigía: orquestador caído' : 'vigía: espera vencida', evidence })
            lines = [wake + ('failed' in fixture && sent.length === 1 ? '_END 1' : '_END 0')]
            return { terminalId: 'term_wake' }
          }
          const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
          assert.ok(marker)
          const frame = (key: string, data: unknown) => [
            key + '_BEGIN', Buffer.from(JSON.stringify(data)).toString('base64'), key + '_END 0'
          ]
          lines = [...frame(marker + '_0', { questions: question ? [{
            ...alpha.questions[0], msg_id: 'msg_question', orchestrator: 'orq-feature', created_at: new Date(now - age * minute).toISOString(),
            question: 'private question', run: 'run_orq'
          }] : [], conflicts: conflict ? [{
            ...alpha.questions[0], msg_id: 'msg_conflict', supervisor_answers: ['sí'], tab_answers: ['no']
          }] : [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
          caidos: caido ? [{ run: 'run_lost', msg_id: 'msg_lost',
            created_at: new Date(now - age * minute).toISOString(), session: 'bad/session',
            profile: 'bad profile', worktree: '/alpha/lost', status: 'inactive',
            intent: alpha.caidos[0].intent, questions: alpha.caidos[0].questions }] : [] }),
          ...frame(marker + '_1', mail), marker + '_END 0']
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
    let worker = await mountWorker(main, { host, events: ['agent.status.changed'] })
    try {
      if (caido) {
        mock.timers.tick(5_000)
        // Drain the startup timer's async host calls without requesting the panel.
        await new Promise<void>(resolve => setImmediate(resolve))
      } else {
        await worker.request('pendientes')
      }
      assert.deepEqual(host.callsOf('statusBar.update').at(-1), {
        id: 'preguntas', text: conflict ? '2 preguntas' : question ? '1 pregunta' : '0 preguntas',
        visible: question || conflict, tone: 'neutral'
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
        worker = await mountWorker(main, { host })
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
