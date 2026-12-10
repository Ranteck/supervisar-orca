import { mock } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

test('the manifest grants only the permissions Supervisar uses', () => {
  assert.deepEqual(manifest.capabilities.map(({ kind }: { kind: string }) => kind).sort(), capabilities.slice().sort())
  assert.equal(manifest.execution, 'trusted-worker')
  assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])
})

test('plugin sources avoid direct process and filesystem imports', () => {
  const sources = new URL('../src/', import.meta.url)
  for (const file of readdirSync(sources, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    const source = readFileSync(new URL(file, sources), 'utf8')
    assert.equal(source.match(/['"]node:(?:child_process|fs)(?:\/[^'"]*)?['"]/), null, file)
  }
})

test('reads questions, times and conflicts, isolates failures, and reconstructs after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-orca-'))
  const projects = ['alpha', 'broken', 'beta', 'unregistered', 'folder'].map(name => {
    const path = join(root, name)
    mkdirSync(path)
    const kind = name === 'folder' ? 'folder' : 'git'
    if (kind === 'git') execFileSync('git', ['init', '-q', path])
    if (!['folder', 'unregistered'].includes(name)) {
      mkdirSync(join(path, '.git/supervisar'))
      writeFileSync(join(path, '.git/supervisar/run'), 'run_fixture')
    }
    return { id: name, name, kind, path, hostId: 'local' }
  })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import pathlib, sys
assert sys.argv[1:] == ["--json"]
if pathlib.Path.cwd().name == "broken":
    sys.exit(7)
print(pathlib.Path("estado.json").read_text())
`)
  for (const name of ['alpha', 'beta']) {
    writeFileSync(join(root, name, 'estado.json'), JSON.stringify(fixture[name]))
  }
  let lines: string[]
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: { skillPath: root } },
      'project.list': { projects, truncated: false },
      'workspace.list': { workspaces: [
        { id: 'remote', projectId: null, path: root, name: 'remote', kind: 'folder', branch: null, hostId: 'ssh:fixture' },
        { id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }
      ], truncated: false },
      'terminal.create': ({ command, workspaceId }: { command: string; workspaceId: string }) => {
        assert.equal(workspaceId, 'local-folder')
        lines = execFileSync('sh', ['-c', command], { cwd: root, encoding: 'utf8' }).trimEnd().split('\n')
        return { terminalId: 'fixture-terminal' }
      },
      'terminal.read': () => ({ lines: ['shell startup', ...lines], truncated: false }),
      'terminal.close': { closed: true }
    }
  })
  try {
    const first = await mountWorker(main, { host, events: ['agent.status.changed'] })
    const view = await first.request('pendientes')
    assert.deepEqual(view.projects.map(row => row.name), ['alpha', 'broken', 'beta'])
    assert.deepEqual(view.projects.flatMap(row => row.questions.map(q => q.created_at)),
      ['2026-12-08T13:00:00Z', '2026-12-08T14:00:00Z'])
    assert.equal(view.projects[0].questions[0].options, fixture.alpha.questions[0].options)
    assert.equal(view.projects[0].conflicts[0].question, fixture.alpha.conflicts[0].question)
    assert.deepEqual(view.projects[0].caidos, [{
      run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-08T11:00:00Z', session: 'session-1',
      profile: 'claude', worktree: '/alpha/lost', status: 'inactive'
    }])
    assert.equal(JSON.stringify(view).includes('mensaje ajeno'), false)
    assert.ok(view.projects[1].error)
    assert.match(view.projects[1].error, /estado.*7/i)
    assert.equal(host.callsOf('terminal.close').length, 1)
    assert.equal(first.refusals.length, 0)
    assert.equal(first.logs.some(line => line.includes('degraded') && line.includes('estado_exit')), true)
    assert.deepEqual(await first.request('pendientes'), view)
    assert.equal(host.callsOf('terminal.create').length, 1)
    await first.deactivate()

    const restarted = await mountWorker(main, { host })
    assert.deepEqual(await restarted.request('pendientes'), view)
    await restarted.deactivate()

    writeFileSync(join(root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    const updated = await mountWorker(main, { host })
    const next = await updated.request('pendientes')
    assert.deepEqual(next.projects[0].questions, [])
    assert.deepEqual(next.projects[0].conflicts, view.projects[0].conflicts)
    assert.deepEqual(host.data().storage, {})
    await updated.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('debounces agent events and coalesces refresh requests within one minute', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const host = mockHost({
    capabilities,
    results: {
      'project.list': { projects: [], truncated: false },
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host, events: ['agent.status.changed'] })
  const event = { workspaceId: null, paneKey: 'fixture:pane', state: 'waiting' as const, receivedAt: 1 }
  const advance = (ms: number) => {
    now += ms
    mock.timers.tick(ms)
  }
  try {
    await worker.emit('agent.status.changed', event)
    advance(3000)
    await worker.emit('agent.status.changed', event)
    advance(4999)
    assert.equal(host.callsOf('project.list').length, 0)
    advance(1)
    await worker.request('pendientes')
    assert.equal(host.callsOf('project.list').length, 1)
    await worker.request('pendientes', { refresh: true })
    await worker.emit('agent.status.changed', event)
    advance(59999)
    assert.equal(host.callsOf('project.list').length, 1)
    advance(1)
    await worker.request('pendientes')
    assert.equal(host.callsOf('project.list').length, 2)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
  }
})
