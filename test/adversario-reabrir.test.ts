import './isolated-orca.fixture.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { sendPanelResponse } from '../src/fuentes'

const input = { project: 'alpha', run: 'run_lost' }
async function fixture(action: (env: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const env = await setup()
  try { await action(env) }
  finally {
    await env.worker.deactivate()
    process.env.HOME = env.previousHome
    rmSync(env.root, { recursive: true, force: true })
  }
}
async function setup() {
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
  const report = { questions: [], conflicts: [], caidos: [row] }
  const workspaces = [
    { id: 'main', projectId: 'alpha', hostId: 'local', path: root, kind: 'worktree', name: 'main', branch: 'main' },
    { id: 'lost', projectId: 'alpha', hostId: 'local', path: lost, kind: 'worktree', name: 'lost', branch: 'feat/lost' }
  ]
  const terminals: { id: string; workspace: string }[] = []
  const agents: { terminalId: string; sessionId: string; workspace: string }[] = []
  const created: { title: string; command: string; workspaceId: string }[] = []
  const focused: string[] = []
  let lines: string[] = []
  let onList: (() => void) | undefined
  let truncated = false
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'project.list': { projects: [{ id: 'alpha', path: root, name: 'alpha', kind: 'git', hostId: 'local' }], truncated: false },
      'workspace.list': () => ({ workspaces, truncated }),
      'settings.get': { settings: {} },
      'storage.keys': { keys: [] },
      'statusBar.update': {},
      'agents.list': ({ workspaceId }) => {
        onList?.()
        return { agents: agents.filter(agent => agent.workspace === workspaceId).map(agent => ({
          ...agent, agent: 'claude', title: 'orq-lost', state: 'working', stateStartedAt: 0
        })) }
      },
      'terminal.list': ({ workspaceId }) => ({ terminals: terminals.filter(terminal => terminal.workspace === workspaceId), truncated: false }),
      'terminal.create': (args) => {
        if (args.title === 'Supervisar · lectura') {
          const marker = args.command.match(/SUPERVISAR_[a-f0-9]{32}/)![0]
          lines = [marker + '_0_BEGIN', Buffer.from(JSON.stringify(report)).toString('base64'), marker + '_0_END 0', marker + '_END 0']
          return { terminalId: 'term_read' }
        }
        created.push(args)
        const id = 'term_new_' + created.length
        terminals.push({ id, workspace: args.workspaceId })
        return { terminalId: id }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'terminal.focus': ({ terminalId }) => {
        focused.push(terminalId)
        return { focused: true }
      }
    }
  })
  const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default(orca, undefined, join(root, 'state')) }, { host })
  return { root, lost, previousHome, worker, report, row, workspaces, terminals, agents, created, focused,
    reopen: (params: unknown = input) => worker.request('reabrir', params),
    truncate: () => { truncated = true }, onList: (callback: () => void) => { onList = callback } }
}
test('a remembered terminal running a different session must not be focused', () => fixture(async env => {
  await env.reopen()
  const oldTerminal = env.terminals[0].id
  // The user exited Claude and started a different session in the same shell tab.
  env.agents.push({ terminalId: oldTerminal, sessionId: 'session-other', workspace: 'lost' })
  await env.reopen()
  assert.equal(env.created.length, 2, 'the original session must be reopened')
  assert.equal(env.focused.at(-1), 'term_new_2')
}))

test('an incomplete workspace list cannot authorize another session', () => fixture(async env => {
  env.truncate()
  await assert.rejects(env.reopen())
  assert.equal(env.created.length, 0)
}))

test('a session already running in a workspace of another project is not duplicated', () => fixture(async env => {
  env.workspaces.push({ id: 'other', projectId: 'beta', hostId: 'local',
    path: join(env.root, 'other'), kind: 'worktree', name: 'other', branch: 'main' })
  env.agents.push({ terminalId: 'term_other', sessionId: 'session-1', workspace: 'other' })
  await env.reopen()
  assert.equal(env.created.length, 0)
  assert.deepEqual(env.focused, ['term_other'])
}))

test('seeded fallback paths survive shell quoting as a single resume prompt', () => fixture(async env => {
  const bin = join(env.root, 'bin')
  mkdirSync(bin)
  const capture = join(env.root, 'argv.json')
  writeFileSync(join(bin, 'claude'), '#!/usr/bin/python3\nimport json,sys,os\nwith open(os.environ["CAPTURE"],"w") as f: json.dump(sys.argv[1:],f)\n', { mode: 0o755 })
  let seed = 0x8dbd458
  const alphabet = ["'", '"', '$', ' ', '¿', '🦊', '-', '`', ';', '(', ')', '\\', 'a']
  for (let index = 0; index < 12; index++) {
    let suffix = ''
    for (let j = 0; j < 12; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      suffix += alphabet[seed % alphabet.length]
    }
    env.row.worktree = join(env.root, 'missing-' + suffix)
    env.terminals.length = 0
    await env.worker.request('pendientes', { refresh: true })
    await env.reopen()
    const command = env.created.at(-1)!.command
    execFileSync('/bin/sh', ['-c', command], { env: { PATH: bin, CAPTURE: capture } })
    const argv = JSON.parse(readFileSync(capture, 'utf8'))
    assert.deepEqual(argv.slice(0, -1), ['--resume', 'session-1', '--effort', 'medium', '--autocompact', '500k', '--'])
    // The message may reach a plain shell, so a path with shell characters is left out of it.
    assert.equal(argv.at(-1).includes(env.row.worktree), /^[\p{L}\p{N}/._ -]+$/u.test(env.row.worktree))
    assert.ok(argv.at(-1).endsWith('ya no está disponible: estás en la principal del proyecto.'))
  }
}))

test('a workspace appearing during reopen is checked before creating another session', () => fixture(async env => {
  let appeared = false
  env.onList(() => {
    if (appeared) return
    appeared = true
    env.workspaces.push({ id: 'new', projectId: 'alpha', hostId: 'local',
      path: join(env.root, 'new'), kind: 'worktree', name: 'new', branch: 'new' })
    env.agents.push({ terminalId: 'term_resumed', sessionId: 'session-1', workspace: 'new' })
  })
  await env.reopen()
  assert.equal(env.created.length, 0)
  assert.deepEqual(env.focused, ['term_resumed'])
}))

test('process response transports generated literal text and closes exactly its own terminal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reply-adversario-'))
  const bin = join(root, 'bin')
  const capture = join(root, 'calls.jsonl')
  const projectPath = join(root, "proyecto ' $ ñ")
  const previous = process.env.PATH
  mkdirSync(bin)
  mkdirSync(projectPath)
  execFileSync('/usr/bin/git', ['init', '-q', projectPath])
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/python3
import json,os,sys
with open(${JSON.stringify(capture)}, "a") as f:
    f.write(json.dumps({"args":sys.argv[1:], "sender":os.environ.get("ORCA_TERMINAL_HANDLE")})+"\\n")
print(json.dumps({"ok":True,"result":{"messageId":"msg_fixture"}}))
`, { mode: 0o755 })
  process.env.PATH = '/usr/bin:/bin'
  const calls: string[] = []
  const orca = {
    host: { call: async (method: string, params: { terminalId?: string }) => {
      if (method === 'terminal.create') return { terminalId: 'term_ours' }
      if (method === 'terminal.close') { calls.push(params.terminalId!); return { closed: true } }
      throw new Error('unexpected host call: ' + method)
    } }
  } as unknown as OrcaWorkerApi
  const alphabet = ["'", '"', '$', ' ', '¿', '🦊', '-', '`', ';', '(', ')', '\\', 'a']
  let seed = 0x7edacafe
  const expected: string[] = []
  try {
    for (let index = 0; index < 20; index++) {
      let body = index % 2 ? '-x' : 'respuesta'
      for (let j = 0; j < 24; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        body += alphabet[seed % alphabet.length]
      }
      expected.push(body)
      let delivered = 0
      await sendPanelResponse(orca, 'alpha', new Set(['term_foreign']), 'reply', 'msg_q1', body,
        undefined, () => { delivered++ }, 'panel', projectPath, bin)
      assert.equal(delivered, 1)
    }
    const records = readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(records, expected.map(body => ({
      args: ['orchestration', 'reply', '--id', 'msg_q1',
        ...(body.startsWith('-') ? ['--body=' + body] : ['--body', body]), '--json', '--full'],
      sender: 'term_ours'
    })))
    assert.deepEqual(calls, expected.map(() => 'term_ours'))
  } finally {
    process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('control characters in reply text and untrusted resume identifiers never reach the host sender', () => fixture(async env => {
  let seed = 0x55289
  for (const control of ['\n', '\r', '\u0000', '\u2028']) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const body = '-$' + seed.toString(16) + control + "' fin"
    await assert.rejects(env.worker.request('responder', {
      project: 'alpha', msg_id: 'msg_q1', action: 'reply', body
    }), { code: 'invalid_params' })
  }
  for (const run of ["run_$(touch marker)", "run_'quote", "run_\nnext", "run_ñ"]) {
    await assert.rejects(env.reopen({ ...input, run }), { code: 'invalid_params' })
  }
  for (const profile of ["claude'; echo injected", "claude\n", "-claude", "claude-ñ"]) {
    env.row.profile = profile
    const snapshot = await env.worker.request('pendientes', { refresh: true })
    assert.equal(snapshot.projects[0].caidos[0].blocked, 'sin_perfil')
    await assert.rejects(env.reopen())
  }
  assert.equal(env.created.length, 0)
}))
