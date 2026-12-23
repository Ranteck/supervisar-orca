import './isolated-orca.fixture.ts'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { reopener } from '../src/reabrir'
import type { Fallen, Snapshot } from '../src/protocol'
import { channelFixture } from './channel-fixture'

async function fixture(action: (env: ReturnType<typeof setup>) => Promise<void>) {
  const env = setup()
  try { await action(env) }
  finally { rmSync(env.root, { recursive: true, force: true }) }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'dormidas-'))
  const conversation = join(process.env.HOME!, '.claude/projects/dormidas')
  mkdirSync(conversation, { recursive: true })
  writeFileSync(join(conversation, 'session-1.jsonl'), '')
  const row: Fallen = {
    run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-22T00:00:00Z',
    session: 'session-1', profile: 'claude', worktree: root, status: 'inactive',
    intent: 'intent/lost/intent.md', effort: 'medium', blocked: null, questions: []
  }
  const project = { id: 'alpha', name: 'alpha', questions: [], conflicts: [], caidos: [row], suspendidos: [] as Fallen[] }
  const snapshot: Snapshot = { projects: [project], complete: true, incomplete: false,
    channels: channelFixture({ kind: 'panel', defaulted: true }), bot: { stale: [], pending: [] } }
  const workspaces = [
    { id: 'main', projectId: 'alpha', hostId: 'local', path: root, kind: 'worktree' },
    { id: 'other', projectId: 'alpha', hostId: 'local', path: join(root, 'other'), kind: 'worktree' }
  ]
  const terminals = [{ id: 'term_asleep', title: 'orq-lost' }]
  const agents: { terminalId: string; sessionId: string; title: string; workspace: string }[] = []
  const created: string[] = []
  const reads: string[] = []
  const sent: { terminalId: string; text: string; session?: string }[] = []
  const logs: string[] = []
  let onRead = () => {}
  let onFocus = () => {}
  let onWait = () => {}
  let onRefresh = () => {}
  const orca = { log: (line: string) => logs.push(line), host: { call: async (method: string, args: Record<string, string>) => {
    switch (method) {
      case 'project.list': return { projects: [{ id: 'alpha', hostId: 'local', kind: 'git', path: root, name: 'alpha' }], truncated: false }
      case 'workspace.list': return { workspaces, truncated: false }
      case 'agents.list': return { agents: agents.filter(agent => agent.workspace === args.workspaceId) }
      case 'terminal.list': return { terminals: args.workspaceId === 'main' ? terminals : [], truncated: false }
      case 'terminal.read': reads.push(args.terminalId); onRead(); return { lines: ['SECRET_SCREEN'], truncated: false }
      case 'terminal.create': created.push(args.command); return { terminalId: 'term_created' }
      case 'terminal.focus': onFocus(); return { focused: true }
      case 'workspace.readContext': return { terminals }
      case 'terminal.sendText':
        sent.push({ terminalId: args.terminalId, text: args.text, session: agents.find(agent => agent.terminalId === args.terminalId)?.sessionId })
        return { accepted: true }
      default: throw new Error('unexpected host method: ' + method)
    }
  } } } as unknown as OrcaWorkerApi
  const reopen = reopener(orca, async () => snapshot, async () => { onRefresh(); return snapshot }, async () => onWait())
  function wake(session = 'session-1') {
    terminals.splice(0, terminals.length, { id: 'term_awake', title: 'orq-lost' })
    agents.push({ terminalId: 'term_awake', sessionId: session, title: 'orq-lost', workspace: 'main' })
  }
  return { root, row, project, terminals, agents, created, reads, sent, logs, wake,
    onRead: (fn: () => void) => { onRead = fn }, onFocus: (fn: () => void) => { onFocus = fn },
    onWait: (fn: () => void) => { onWait = fn }, onRefresh: (fn: () => void) => { onRefresh = fn },
    reopen: (run = row.run) => reopen({ project: 'alpha', run }) }
}

test('the resumed message must not reach a different Claude session during workspace activation', () => fixture(async env => {
  env.onRead(() => env.wake())
  env.onFocus(() => { env.agents[0].sessionId = 'session-other' })
  await env.reopen()
  assert.deepEqual(env.sent.filter(item => item.session !== 'session-1'), [])
}))

test('another workspace gets the requested session while a sleeping tab wakes with an old session', () => fixture(async env => {
  env.onRead(() => {
    env.wake('session-old')
    env.agents.push({ terminalId: 'term_real', sessionId: 'session-1', title: 'orq-lost', workspace: 'other' })
  })
  await env.reopen()
  assert.equal(env.created.length, 0, 'session-1 is already running in another workspace')
  assert.equal(env.sent.length, 0)
}))

test('the fallback directory in the wake message cannot introduce a shell command', () => fixture(async env => {
  env.row.worktree = join(env.root, 'missing-$(printf INJECTED >&2)')
  env.onRead(() => env.wake())
  await env.reopen()
  assert.equal(env.sent.length, 1)
  // Stub both the initial command and Orca's run-use substitution. Only the harmless
  // printf in the synthetic path could write the marker; no real CLI can run.
  const shell = spawnSync('/bin/sh', ['-c', 'orca() { :; }; El() { :; }; ' + env.sent[0].text], {
    env: { PATH: env.root }, encoding: 'utf8'
  })
  assert.ok(!shell.stderr.includes('INJECTED'), 'the old path executed a shell substitution')
}))

test('concurrent suspended and fallen aliases of one session wake and send only once', () => fixture(async env => {
  env.project.suspendidos.push({ ...env.row, run: 'run_alias' })
  env.onRead(() => env.wake())
  await Promise.all([env.reopen(), env.reopen('run_alias')])
  assert.deepEqual(env.reads, ['term_asleep'])
  assert.equal(env.sent.length, 1)
  assert.equal(env.created.length, 0)
  assert.ok(env.logs.every(line => !line.includes('SECRET_SCREEN') && !line.includes(env.root)))
}))

test('a session returning after the wake deadline still needs its resume message on retry', () => fixture(async env => {
  env.onRead(() => {
    env.terminals.splice(0, env.terminals.length, { id: 'term_awake', title: 'orq-lost' })
  })
  await assert.rejects(env.reopen(), /no volvió/)
  assert.equal(env.created.length, 0)
  assert.equal(env.sent.length, 0)
  env.agents.push({ terminalId: 'term_awake', sessionId: 'session-1', title: 'orq-lost', workspace: 'main' })
  const result = await env.reopen()
  assert.equal(env.created.length, 0)
  assert.ok(env.sent.length === 1 || result.notified === false, 'the late session was focused without resuming it or warning the user')
}))

test('a row moving to Suspendido during preflight retains the newly read block', () => fixture(async env => {
  env.onRefresh(() => {
    env.project.caidos.length = 0
    env.project.suspendidos.push({ ...env.row, blocked: 'control_ilegible' })
  })
  await assert.rejects(env.reopen())
  assert.equal(env.reads.length, 0)
  assert.equal(env.created.length, 0)
  assert.equal(env.sent.length, 0)
}))
