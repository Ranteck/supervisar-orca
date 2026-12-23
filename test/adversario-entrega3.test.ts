// Delivery 3 seen together: what the startup hold (task 16) does to the unattended free text watcher
// (task 15) and to a tap on a sleeping row (task 12).
import './isolated-orca.fixture.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, mock } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as rawMain from '../src/worker.ts'

const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-adve3-'))
const main = { ...rawMain, default: (orca: OrcaWorkerApi, estadoPath?: string) => rawMain.default(orca, estadoPath, stateDir) }
after(() => rmSync(stateDir, { recursive: true, force: true }))

const { alpha } = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const minute = 60_000

const frame = (key: string, data: unknown) =>
  [key + '_BEGIN', Buffer.from(JSON.stringify(data)).toString('base64'), key + '_END 0']

async function advanceAndFlush(ms: number) {
  mock.timers.tick(ms)
  for (let i = 0; i < 6; i += 1) await new Promise<void>(resolve => setImmediate(resolve))
}

/** A plugin that has just started: the supervisor tab is attached, the orchestrator tab maybe not yet. */
async function started(run: (h: ReturnType<typeof harness>) => Promise<void>) {
  const conversations = join(process.env.HOME!, '.claude/projects/alpha')
  mkdirSync(conversations, { recursive: true })
  writeFileSync(join(conversations, 'session-1.jsonl'), '')
  const now = 3_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const elapsed = mock.method(performance, 'now', () => Date.now() - now)
  const h = harness(now)
  try { await run(h) }
  finally {
    await h.cleanup()
    mock.timers.reset()
    elapsed.mock.restore()
  }
}

function harness(now: number) {
  const iso = (at: number) => new Date(at).toISOString()
  const job = { run: 'run_orq', msg_id: 'msg_alta', created_at: iso(now - 45 * minute), session: 'session-1',
    profile: 'claude', worktree: '/alpha', status: null, intent: 'intent/feature/intent.md', questions: [] }
  const mail = [
    { id: 'msg_alta', kind: 'alta', from: 'term_orq', to: 'run:run_alpha', run: 'run_orq',
      intent: 'intent/feature/intent.md', date: iso(now - 45 * minute), read: true },
    { id: 'msg_r1', kind: 'reply', from: 'term_sup', to: 'run:run_orq', thread: 'msg_question',
      date: iso(now - 20 * minute), created_at: iso(now - 20 * minute), read: true }
  ]
  const state = { attached: false, dormant: false, otherClosed: false }
  const sent: string[] = []
  let lines: string[] = []
  const tabs = () => ['term_sup', ...(state.attached ? ['term_orq'] : [])]
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: { dryRun: false } },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha', hostId: 'local',
        kind: 'worktree', branch: 'main', status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: now } }], truncated: false },
      'agents.list': () => ({ agents: tabs().map(terminalId => ({ terminalId, title: terminalId === 'term_sup' ? 'sup-alpha' : 'orq',
        agent: 'claude', state: 'waiting', stateStartedAt: now - 30 * minute })) }),
      'terminal.list': () => ({ terminals: tabs().map(id => ({ id })), truncated: false }),
      'terminal.create': ({ command }: { command: string }) => {
        const wake = command.match(/VIGIA_[0-9a-f]{32}/)?.[0]
        if (wake) {
          sent.push(command.match(/run:(run_[a-z]+)/)?.[1] ?? '')
          lines = [...frame(wake + '_0', { ok: true, result: { message: { id: 'msg_wake_' + sent.length } } }), wake + '_END 0']
          return { terminalId: 'term_wake' }
        }
        const inbox = command.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
        if (inbox) {
          lines = [...frame(inbox + '_0', mail), inbox + '_END 0']
          return { terminalId: 'term_inbox' }
        }
        const marker = command.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
        assert.ok(marker)
        lines = [...frame(marker + '_0', {
          questions: [{ ...alpha.questions[0], msg_id: 'msg_question', run: 'run_orq', free_text: 'x' }],
          conflicts: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' },
          // Until Orca attaches the tab, estado reports the live job as closed.
          caidos: [...(state.attached || state.dormant ? [] : [job]),
            ...(state.otherClosed ? [{ ...job, run: 'run_old', msg_id: 'msg_old' }] : [])],
          dormidas: state.dormant ? [{ ...job, terminal: 'term_orq' }] : []
        }), marker + '_END 0']
        return { terminalId: 'term_read' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'workspace.readContext': { workspaceId: 'other', branch: 'main', displayName: 'other', terminals: [] }
    }
  })
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  return {
    host, sent, state,
    mount: async () => { worker = await mountWorker(main, { host }) },
    request: (name: string, input?: Record<string, string>) => worker!.request(name, input),
    cleanup: async () => { await worker?.deactivate() }
  }
}

test('a free text answer is not reported as impossible to wake while the startup read is provisional', () => started(async h => {
  await h.mount()
  const view = await h.request('pendientes') as { checking?: boolean }
  assert.equal(view.checking, true)
  assert.deepEqual(h.sent, [], 'the provisional read already sent a watcher notice to: ' + h.sent.join(', '))
}))

test('the orchestrator that attaches after the startup read is woken for its unattended answer', () => started(async h => {
  await h.mount()
  await h.request('pendientes')
  h.state.attached = true
  for (let i = 0; i < 20; i += 1) await advanceAndFlush(minute)
  assert.equal(h.sent[0], 'run_orq', 'first watcher mail went to ' + (h.sent[0] ?? 'nobody') + ', all: ' + h.sent.join(', '))
}))

test('a sleeping row tapped during the startup read is told to try again in a few seconds', () => started(async h => {
  // Another job is closed, so the read is held; the sleeping row stays on the panel.
  h.state.dormant = true
  h.state.otherClosed = true
  await h.mount()
  const view = await h.request('pendientes') as { checking?: boolean; projects: { dormidas: unknown[] }[] }
  assert.equal(view.checking, true)
  assert.equal(view.projects[0].dormidas.length, 1)
  await assert.rejects(h.request('reabrir', { project: 'alpha', run: 'run_orq' }), /El plugin recién arranca y está comprobando las pestañas\. Probá en unos segundos\./)
}))
