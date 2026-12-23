import './isolated-orca.fixture.ts'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'

type Opt = { nivel?: string | null, chmod?: boolean, pausas?: string, rootIsWorktree?: boolean }
async function run(opt: Opt, action: (e: any) => Promise<void>) {
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH }
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'adv-')))
  const root = join(base, 'repo'), home = join(base, 'home'), wt = join(base, 'wt'), shim = join(base, 'shim')
  for (const d of [root, home, shim]) mkdirSync(d)
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x.test', ...a], { cwd: root })
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-qb', 'lost/orq', wt)
  mkdirSync(join(root, '.git/supervisar')); writeFileSync(join(root, '.git/supervisar/run'), 'run_sup\n')
  const ctl = join(home, '.local/state/supervisar-control/repos', createHash('sha256').update(join(root, '.git')).digest('hex'))
  mkdirSync(ctl, { recursive: true })
  const setNivel = (v: string) => writeFileSync(join(ctl, 'nivel'), v)
  if (opt.nivel != null) setNivel(opt.nivel)
  if (opt.chmod) chmodSync(join(ctl, 'nivel'), 0)
  if (opt.pausas !== undefined) writeFileSync(join(root, '.git/supervisar/pausas'), opt.pausas)
  mkdirSync(join(home, '.claude/projects/p'), { recursive: true }); writeFileSync(join(home, '.claude/projects/p/session-1.jsonl'), '')
  const at = new Date(Date.now() - 3600e3).toISOString()
  const inbox = { ok: true, result: { messages: [{ id: 'msg_alta', created_at: at, sequence: 1, subject: 'alta: intent/lost/intent.md',
    body: `run: run_lost · proyecto: ${wt} · rama: lost/orq · perfil: claude · sesión: session-1`, from_handle: 'term_dead', to_handle: 'run:run_sup', read: 1 }] } }
  const py = `#!/usr/bin/env python3
import json,sys
a=sys.argv[1:]
if a[:2]==["orchestration","inbox"]: r=json.loads(${JSON.stringify(JSON.stringify(inbox))})
elif a[:2]==["orchestration","task-list"]: r={"ok":True,"result":{"tasks":[]}}
elif a[:2]==["worktree","ps"]: r={"ok":True,"result":{"worktrees":[{"path":${JSON.stringify(wt)},"liveTerminalCount":0,"status":"inactive","displayName":"lost"}]}}
elif a[:2]==["terminal","list"]: r={"ok":True,"result":{"terminals":[]}}
else: r={"ok":False,"error":{"code":"nope"}}
print(json.dumps(r))`
  writeFileSync(join(shim, 'orca'), py, { mode: 0o755 })
  process.env.HOME = home; process.env.PATH = shim + ':' + prev.PATH
  const path = opt.rootIsWorktree ? wt : root
  const out = new Map<string, string[]>(); let n = 0
  const created: any[] = []
  const e: any = { created }
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'project.list': { projects: [{ id: 'alpha', path, name: 'alpha', kind: 'git', hostId: 'local' }], truncated: false },
      'workspace.list': () => ({ workspaces: [
        { id: 'main', projectId: 'alpha', hostId: 'local', path: root, kind: 'worktree', name: 'main', branch: 'main' },
        { id: 'lost', projectId: 'alpha', hostId: 'local', path: wt, kind: 'worktree', name: 'lost', branch: 'lost/orq' }], truncated: false }),
      'settings.get': { settings: {} }, 'storage.keys': { keys: [] }, 'storage.get': { value: null }, 'storage.set': {}, 'statusBar.update': {},
      'agents.list': { agents: [] }, 'terminal.list': { terminals: [], truncated: false },
      'terminal.create': ((args: any) => {
        const terminalId = 'term_' + (++n)
        if (args.title.startsWith('Supervisar · ')) {
          const r = spawnSync('sh', ['-c', args.command], { encoding: 'utf8', env: process.env })
          out.set(terminalId, r.stdout.split('\n'))
        } else created.push(args)
        return { terminalId }
      }) as any,
      'terminal.read': ({ terminalId }: any) => ({ lines: out.get(terminalId) ?? [], truncated: false }),
      'terminal.close': { closed: true }, 'terminal.focus': { focused: true }
    }
  })
  const worker = await mountStarted({ ...main, default: (orca: any) => main.default(orca, undefined, join(base, 'state')) }, { host })
  e.worker = worker; e.reopen = () => worker.request('reabrir', { project: 'alpha', run: 'run_lost' })
  try { await action(e) } finally {
    await worker.deactivate(); Object.assign(process.env, prev); rmSync(base, { recursive: true, force: true })
  }
}
const row = async (e: any) => (await e.worker.request('pendientes')).projects[0]
for (const nivel of [null, 'foco\n'])
  test('foco reopens ' + nivel, () => run({ nivel }, async e => {
    assert.deepEqual(await e.reopen(), { opened: true, focused: true }); assert.equal(e.created.length, 1)
  }))
for (const rootIsWorktree of [false, true])
  test('segundo-plano blocked, worktree=' + rootIsWorktree, () => run({ nivel: 'segundo-plano\n', rootIsWorktree }, async e => {
    assert.equal((await row(e)).caidos[0].blocked, 'segundo_plano')
    await assert.rejects(e.reopen(), /segundo plano/); assert.equal(e.created.length, 0)
  }))
test('invalid level must not reopen', () => run({ nivel: 'segundo plano\n' }, async e => {
  await e.reopen().catch(() => {}); assert.equal(e.created.length, 0, e.created[0]?.command)
}))
test('unreadable level must not reopen', () => run({ nivel: 'segundo-plano\n', chmod: true }, async e => {
  await e.reopen().catch(() => {}); assert.equal(e.created.length, 0, e.created[0]?.command)
}))
test('paused in foco is suspended, not fallen, and reopens', () => run({ nivel: 'foco\n', pausas: 'lost\n' }, async e => {
  const project = await row(e)
  assert.equal(project.caidos.length, 0); assert.equal(project.suspendidos.length, 1)
  await e.reopen(); assert.equal(e.created.length, 1)
}))
test('unreadable pauses must not reopen paused intent', () => run({ nivel: 'foco\n', pausas: 'lost\nmal slug\n' }, async e => {
  await e.reopen().catch(() => {}); assert.equal(e.created.length, 0)
}))
