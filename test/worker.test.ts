import { mock } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import * as fuentes from '../src/fuentes.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

function fixtureWorker(root: string) {
  return { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado')) }
}

function setupBotEnv(responses: Record<string, { result?: unknown; error?: string }>, beforeCreate?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-bot-'))
  const callsPath = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'responses.json'), JSON.stringify(responses))
  writeFileSync(join(root, 'orca'), `#!/usr/bin/env python3
import json, pathlib, sys

args = sys.argv[1:]
body = sys.stdin.read() if "--body-file" in args else None
with pathlib.Path("calls.jsonl").open("a") as calls:
    calls.write(json.dumps(dict(args=args, body=body)) + "\\n")

if args[:3] == ["bot", "item", "list"]:
    key = "page:" + (args[args.index("--cursor") + 1] if "--cursor" in args else "")
elif args[:3] == ["bot", "item", "show"]:
    key = "item:" + args[3]
elif args[:2] == ["bot", "chats"]:
    key = "chats"
elif args[:2] == ["orchestration", "send"]:
    key = "send"
else:
    sys.exit(2)

response = json.loads(pathlib.Path("responses.json").read_text())[key]
request_id = "ab14229e-5d28-4238-8ce1-1ee900a7817a"
if "error" in response:
    print(json.dumps(dict(id=request_id, ok=False, error=dict(code=response["error"], message="private CLI error"))))
    sys.exit(1)
print(json.dumps(dict(id=request_id, ok=True, result=response["result"])))
`)
  chmodSync(join(root, 'orca'), 0o755)
  const logs: string[] = []
  let lines: string[]
  const orca = {
    host: {
      async call(method: string, args: { command: string; maxLines: number }) {
        switch (method) {
          case 'terminal.create':
            assert.ok(args.command.length <= 4096, 'Orca limit for terminal.create')
            beforeCreate?.()
            lines = execFileSync('sh', ['-c', args.command], {
              cwd: root, encoding: 'utf8', env: { ...process.env, PATH: root + ':' + process.env.PATH }
            }).trimEnd().split('\n')
            return { terminalId: 'term_bot_fixture' }
          case 'terminal.read': return { lines: lines.slice(-args.maxLines), truncated: lines.length > args.maxLines }
          case 'terminal.close': return { closed: true }
          default: throw new Error('Unexpected host call: ' + method)
        }
      }
    },
    log: (line: string) => logs.push(line)
  } as unknown as OrcaWorkerApi
  return {
    context: [orca, 'local-folder', new Set<string>()] as const,
    calls: () => readFileSync(callsPath, 'utf8').trimEnd().split('\n')
      .map((line: string) => JSON.parse(line) as { args: string[]; body: string | null }),
    logs,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('bot list projects 100 long descriptions inside the frame and follows the cursor', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1, status: 'done', description: 'Mensaje original: msg_' + i + '\n' + 'x'.repeat(2048),
    chat: { id: 'chat_a' }, events: [{ ignored: true }]
  }))
  const env = setupBotEnv({
    'page:': { result: { items, nextCursor: 'page 2' } },
    'page:page 2': { result: { items: [{ number: 101, status: 'needs_you', description: null }] } }
  })
  try {
    assert.deepEqual(await fuentes.readBotItems(...env.context, 'Supervisor', { chatId: 'chat_a', all: true }), {
      items: [...items.map(({ number, status, chat, description }) => ({
        number, status, chatId: chat.id, description: description.split('\n')[0], events: []
      })), { number: 101, status: 'needs_you', chatId: '', description: '', events: [] }],
      missing: []
    })
    const first = ['bot', 'item', 'list', '--bot', 'Supervisor', '--limit', '100', '--all', '--chat', 'chat_a']
    assert.deepEqual(env.calls().map(call => call.args), [[...first, '--json'], [...first, '--cursor', 'page 2', '--json']])
    const [log] = env.logs.map(line => JSON.parse(line))
    assert.equal(env.logs.length, 1)
    assert.equal(log.operation, 'orca bot item list')
    assert.equal(log.outcome, 'success')
    assert.ok(log.id)
    assert.equal(env.logs[0].includes('Mensaje original'), false)
  } finally {
    env.cleanup()
  }
})

test('bot show maps sibling events, keeps the full description and returns only not_found in missing', async () => {
  const description = 'Mensaje original: msg_9\r\nProyecto: alfa\nSegunda línea'
  const env = setupBotEnv({
    'item:8': { error: 'not_found' },
    'item:9': { result: {
      item: { number: 9, status: 'done', description, chat: { id: 'chat_a' }, events: ['ignored'] },
      events: [
        { id: 'e1', kind: 'commented', actor: { kind: 'bot', ignored: true }, data: {
          ask: { questions: [{ prompt: '¿Sigo?', options: [{ label: 'sí', extra: 1 }, { label: 'no' }] }] },
          text: 'a'.repeat(500), ignored: true
        } },
        { id: 'e2', kind: 'commented', actor: { kind: 'bot' }, data: { ask: { questions: [{}, {}] } } },
        { id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'e2', text: 'á'.repeat(501) } }
      ]
    } },
    'item:10': { error: 'backend_error' },
    'item:11': { result: { item: { number: 11, status: 'done', description: null }, events: [] } }
  })
  try {
    assert.deepEqual(await fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [8, 9, 11] }), {
      items: [{ number: 9, status: 'done', chatId: 'chat_a', description, events: [
        { id: 'e1', kind: 'commented', actor: 'bot', ask: { prompt: '¿Sigo?', labels: ['sí', 'no'] }, text: 'a'.repeat(500) },
        { id: 'e2', kind: 'commented', actor: 'bot', ask: { prompt: '', labels: [] } },
        { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', textLength: 501 }
      ] }, { number: 11, status: 'done', chatId: '', description: '', events: [] }], missing: [8]
    })
    await assert.rejects(() => fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [9, 10] }),
      { operation: 'orca bot item show', code: 'orca_command_failed' })
    const logs = env.logs.map(line => JSON.parse(line))
    assert.deepEqual(logs.map(log => log.outcome), ['success', 'error'])
    assert.equal(logs[1].requestId, 'ab14229e-5d28-4238-8ce1-1ee900a7817a')
    assert.ok(env.logs.every(line => !line.includes('¿Sigo?') && !line.includes('private CLI error')))
  } finally {
    env.cleanup()
  }
})

test('bot reads reject the full batch on a failed page or an oversized show frame', async () => {
  const item = { number: 1, status: 'done', description: 'Mensaje original: msg_1' }
  const env = setupBotEnv({
    'page:': { result: { items: [item], nextCursor: 'next' } },
    'page:next': { error: 'backend_error' },
    'item:1': { result: { item: { ...item, description: item.description + '\n' + 'á'.repeat(23000) }, events: [] } }
  })
  try {
    await assert.rejects(() => fuentes.readBotItems(...env.context, 'Supervisor', { all: true }),
      { operation: 'orca bot item list', code: 'orca_command_failed' })
    assert.equal(env.calls().length, 2)
    await assert.rejects(() => fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [1] }),
      { operation: 'orca bot item show', code: 'output_too_large' })
  } finally {
    env.cleanup()
  }
})

test('bot chat lookup requires a unique match and handles closed chats and truncated titles', async () => {
  const env = setupBotEnv({ chats: { result: { chats: [
    { id: 'a', title: 'From run · Subject A', closed: true, extra: 'private' },
    { id: 'b', title: 'From run · Subject B', closed: false },
    { id: 'c', title: 'From panel · Subject B', closed: true },
    { id: 'd', title: "your owner's agent: Subject C [prueba…", closed: false },
    { id: 'e', title: 'Subject A (older)', closed: false }
  ] } } })
  try {
    assert.deepEqual(await fuentes.findBotChat(...env.context, 'Supervisor', 'Subject A'), { id: 'a', open: false })
    assert.equal(await fuentes.findBotChat(...env.context, 'Supervisor', 'Subject B'), undefined)
    assert.deepEqual(await fuentes.findBotChat(...env.context, 'Supervisor', 'Subject C [prueba 0b]'), { id: 'd', open: true })
    assert.equal(await fuentes.findBotChat(...env.context, 'Supervisor', 'Missing'), undefined)
    assert.deepEqual(env.calls().map(call => call.args),
      Array.from({ length: 4 }, () => ['bot', 'chats', '--bot', 'Supervisor', '--all', '--json']))
  } finally {
    env.cleanup()
  }
})

test('bot sends handoffs to the requested chat or item, feeds the body to stdin and reports failure', async () => {
  const env = setupBotEnv({ send: { result: {} } })
  const failed = setupBotEnv({ send: { error: 'delivery_failed' } })
  const brief = "--help\n¿Sigo? Texto con 'comillas', `backticks` y $(exit 87).\n" +
    'Opción del orquestador con su explicación y contexto.\n'.repeat(42)
  try {
    await fuentes.sendToBot(...env.context, 'Supervisor', 'Un asunto', brief, 'new')
    await fuentes.sendToBot(...env.context, 'Supervisor', 'Otro asunto', brief, 'chat_a')
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, 'respondida')
    const [first, next, note] = env.calls()
    const send = ['orchestration', 'send', '--to', 'bot:Supervisor', '--type', 'handoff']
    assert.deepEqual(first, { args: [...send, '--chat', 'new', '--subject', 'Un asunto', '--body-file', '-', '--json'], body: brief })
    assert.deepEqual(next, { args: [...send, '--chat', 'chat_a', '--subject', 'Otro asunto', '--body-file', '-', '--json'], body: brief })
    assert.deepEqual(note.args, [...send, '--item', '9', '--subject', 'Cerrar ítem', '--body-file', '-', '--json'])
    assert.ok(note.body?.includes("--status done --comment 'respondida'"))
    assert.ok(note.body?.includes('No uses `reply` ni `send`'))
    await assert.rejects(() => fuentes.sendToBot(...failed.context, 'Supervisor', 'Un asunto', brief, 'new'),
      { operation: 'orca orchestration send', code: 'orca_command_failed' })
    assert.ok([...env.logs, ...failed.logs].every(line => !line.includes('¿Sigo?') && !line.includes('Un asunto')))
  } finally {
    env.cleanup()
    failed.cleanup()
  }
})

test('bot sends 20,000 characters through stdin and cleans private requests on success and failure', async () => {
  const tmp = mkdtempSync(join(tmpdir(), "supervisar bot's requests-"))
  const options = Array.from({ length: 350 }, (_, i) => createHash('sha256').update(String(i)).digest('hex'))
  const brief = ("¿Sigo? 'comillas', \"dobles\", `backticks` y $(exit 87).\n" + options.join('\n')).slice(0, 20_000)
  assert.equal(brief.length, 20_000)
  const checkRequestMode = () => {
    const dirs = readdirSync(tmp)
    assert.equal(dirs.length, 1)
    const dir = join(tmp, dirs[0])
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    const files = readdirSync(dir)
    assert.equal(files.length, 1)
    assert.equal(statSync(join(dir, files[0])).mode & 0o777, 0o600)
  }
  const sent = setupBotEnv({ send: { result: {} } }, checkRequestMode)
  const rejected = setupBotEnv({ send: { error: 'delivery_failed' } }, checkRequestMode)
  const terminalFailure = new Error('terminal unavailable')
  const unavailable = setupBotEnv({}, () => {
    checkRequestMode()
    throw terminalFailure
  })
  const previousTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  try {
    await fuentes.sendToBot(...sent.context, 'Supervisor', 'Un asunto', brief, 'new')
    const [call] = sent.calls()
    assert.deepEqual(call.args.slice(-3), ['--body-file', '-', '--json'])
    assert.equal(call.body, brief)
    assert.deepEqual(readdirSync(tmp), [])

    await assert.rejects(fuentes.sendToBot(...rejected.context, 'Supervisor', 'Un asunto', brief, 'new'),
      { code: 'orca_command_failed' })
    assert.deepEqual(readdirSync(tmp), [])

    await assert.rejects(fuentes.sendToBot(...unavailable.context, 'Supervisor', 'Un asunto', brief, 'new'),
      (error: unknown) => error instanceof fuentes.SourceError && error.code === 'terminal_host_error' && error.cause === terminalFailure)
    assert.deepEqual(readdirSync(tmp), [])
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
    sent.cleanup()
    rejected.cleanup()
    unavailable.cleanup()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('the manifest grants only the permissions Supervisar uses', () => {
  assert.deepEqual(manifest.capabilities.map(({ kind }: { kind: string }) => kind).sort(), capabilities.slice().sort())
  assert.equal(manifest.execution, 'trusted-worker')
  assert.ok(!manifest.contributes.settings.some(({ key }: { key: string }) => key === 'skillPath'))
  assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])
})

test('only the bot request transport may import filesystem APIs, and sources avoid direct process imports', () => {
  const sources = new URL('../src/', import.meta.url)
  for (const file of readdirSync(sources, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    const source = readFileSync(new URL(file, sources), 'utf8')
    const imports = source.match(/['"]node:(?:child_process|fs)(?:\/[^'"]*)?['"]/g) ?? []
    assert.deepEqual(imports, file === 'fuentes.ts' ? ["'node:fs/promises'"] : [], file)
  }
})

test('refresh reads the bundled estado even with a stale skill path', async () => {
  const missing = join(tmpdir(), 'supervisar-missing-project')
  const script = fileURLToPath(new URL('../scripts/estado', import.meta.url))
  let lines: string[] = []
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: { skillPath: './stale-checkout' } },
      'project.list': { projects: [{ id: 'gone', name: 'gone', kind: 'git', path: missing, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: tmpdir(),
        name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ command }: { command: string }) => {
        assert.ok(command.includes(script))
        assert.ok(!command.includes('stale-checkout'))
        lines = execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trimEnd().split('\n')
        return { terminalId: 'term_fixture' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('pendientes'), { projects: [], incomplete: false })
    assert.equal(host.callsOf('terminal.create').length, 1)
    assert.ok(worker.logs.some(line => line.includes('project_directory_missing')))
  } finally {
    await worker.deactivate()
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
      'settings.get': { settings: {} },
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
    const first = await mountWorker(fixtureWorker(root), { host, events: ['agent.status.changed'] })
    const view = await first.request('pendientes')
    assert.deepEqual(view.projects.map(row => row.name), ['alpha', 'broken', 'beta'])
    assert.deepEqual(view.projects.flatMap(row => row.questions.map(q => q.created_at)),
      ['2026-12-08T13:00:00Z', '2026-12-08T14:00:00Z'])
    assert.deepEqual(view.projects[0].questions[0].options, fixture.alpha.questions[0].options)
    assert.equal(view.projects[0].questions[0].options_text, fixture.alpha.questions[0].options_text)
    assert.equal(view.projects[0].questions[0].recommended, 1)
    assert.equal(view.projects[2].questions[0].options_text, fixture.beta.questions[0].options_text)
    assert.equal(view.projects[2].questions[0].recommended, null)
    assert.equal(view.projects[0].questions[0].context, fixture.alpha.questions[0].context)
    assert.equal(view.projects[0].questions[0].terminal, fixture.alpha.questions[0].terminal)
    assert.equal(view.projects[0].conflicts[0].question, fixture.alpha.conflicts[0].question)
    assert.deepEqual(view.projects[0].conflicts[0].options, fixture.alpha.conflicts[0].options)
    assert.equal(view.projects[0].conflicts[0].context, fixture.alpha.conflicts[0].context)
    assert.equal(view.projects[0].conflicts[0].terminal, fixture.alpha.conflicts[0].terminal)
    assert.deepEqual(view.projects[0].caidos, [{
      run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-08T11:00:00Z', session: 'session-1',
      profile: 'claude', worktree: '/alpha/lost', status: 'inactive', intent: 'intent/lost/intent.md',
      questions: [{
        msg_id: 'msg_lost', orchestrator: 'orq-lost', created_at: '2026-12-08T11:30:00Z',
        question: '¿Seguimos con la migración?', options: ['1) sí', '2) no'],
        options_text: '1) sí · 2) no', recommended: null, context: '', terminal: null
      }]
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

    const restarted = await mountWorker(fixtureWorker(root), { host })
    assert.deepEqual(await restarted.request('pendientes'), view)
    await restarted.deactivate()

    writeFileSync(join(root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    const updated = await mountWorker(fixtureWorker(root), { host })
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

function setupPanelEnv(supervisorRun = 'run_sup_alpha', includeMissing = false) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-panel-'))
  const alpha = join(root, 'alpha')
  mkdirSync(alpha)
  execFileSync('git', ['init', '-q', alpha])
  mkdirSync(join(alpha, '.git/supervisar'))
  writeFileSync(join(alpha, '.git/supervisar/run'), supervisorRun)
  writeFileSync(join(alpha, 'estado.json'), JSON.stringify(fixture.alpha))
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import pathlib, sys
assert sys.argv[1:] == ["--json"]
print(pathlib.Path("estado.json").read_text())
`)
  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const orcaLog = join(root, 'orca-commands.jsonl')
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys
body_index = sys.argv.index("--body") if "--body" in sys.argv else None
if sys.argv[1:3] == ["orchestration", "reply"] and body_index is not None and sys.argv[body_index + 1].startswith("--"):
    sys.exit(1)
pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit(int(os.environ.get("ORCA_EXIT", "0")))
`)
  chmodSync(join(binDir, 'orca'), 0o755)
  let sendExit = 0
  let failSendClose = false
  let beforeSend: (() => void) | undefined
  let closeFails = false
  let lines: string[] = []
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [
        { id: 'alpha', name: 'alpha', kind: 'git', path: alpha, hostId: 'local' },
        ...(includeMissing ? [{ id: 'gone', name: 'gone', kind: 'git', path: join(root, 'gone'), hostId: 'local' }] : [])
      ], truncated: false },
      'workspace.list': {
        workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }],
        truncated: false
      },
      'terminal.create': ({ command, title }: { command: string; title: string }) => {
        const sending = title === 'Supervisar · respuesta' || title === 'Supervisar · resuelta'
        if (sending) beforeSend?.()
        closeFails = sending && failSendClose
        lines = execFileSync('sh', ['-c', command], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, ORCA_LOG: orcaLog, ORCA_EXIT: String(sendExit) }
        }).trimEnd().split('\n')
        return { terminalId: 'term_tmp_' + Math.random().toString(16).slice(2, 8) }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': () => {
        if (closeFails) throw new Error('fixture: terminal close failed')
        return { closed: true }
      },
      'statusBar.update': {},
      'storage.keys': { keys: [] }
    }
  })
  const readCommands = () => {
    try {
      return readFileSync(orcaLog, 'utf8').trim().split('\n').filter(Boolean).map((line: string) => JSON.parse(line) as string[])
    } catch {
      return []
    }
  }
  return {
    root,
    alpha,
    host,
    setSendExit: (code: number) => { sendExit = code },
    failSendClose: () => { failSendClose = true },
    beforeSend: (callback: () => void) => { beforeSend = callback },
    readCommands,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('discards malformed question and conflict rows and reports their codes', async () => {
  const env = setupPanelEnv()
  const hiddenText = 'private invalid row text'
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha,
    questions: [null, { ...fixture.alpha.questions[0], msg_id: 'msg_bad_index', recommended: 2 }, ...fixture.alpha.questions],
    conflicts: [{ question: hiddenText }, ...fixture.alpha.conflicts]
  }))
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const { projects: [project] } = await worker.request('pendientes')
    assert.equal(project.error, undefined)
    assert.equal(project.questions.length, 1)
    assert.equal(project.conflicts.length, 1)
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.refresh')
    assert.equal(refresh.outcome, 'degraded')
    assert.deepEqual(refresh.failures.map(({ code }: { code: string }) => code), ['invalid_question', 'invalid_question', 'invalid_conflict'])
    assert.ok(refresh.failures.every(({ operation }: { operation: string }) => operation === 'interpretar estado'))
    assert.equal(worker.logs.some(line => line.includes(hiddenText)), false)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('skips a missing project directory without logging a project failure', async () => {
  const env = setupPanelEnv('run_sup_alpha', true)
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const { projects } = await worker.request('pendientes')
    assert.deepEqual(projects.map(({ id, error }) => ({ id, error })), [{ id: 'alpha', error: undefined }])
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.refresh')
    assert.equal(refresh.projects, 1)
    assert.equal(refresh.outcome, 'success')
    assert.deepEqual(refresh.failures, [])
    assert.deepEqual(refresh.skipped, [{ operation: 'localizar proyecto', code: 'project_directory_missing' }])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('reply reports success when delivery is confirmed but terminal cleanup fails', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    env.failSendClose()
    const result = await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV'
    }).catch((error: Error) => ({ error: error.message }))
    assert.equal(env.readCommands().length, 1)
    assert.deepEqual(result, { ok: true })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('reply sends plain text beginning with two hyphens as the body', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const result = await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: '--pendiente'
    }).catch((error: Error) => ({ error: error.message }))
    assert.deepEqual(result, { ok: true })
    assert.equal(env.readCommands().length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('reply updates the status bar as soon as the last question disappears', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, conflicts: [] }))
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV'
    })
    assert.deepEqual(env.host.callsOf('statusBar.update'), [
      { id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral' },
      { id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral' }
    ])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder rereads estado and rejects closed or conflicted questions without running commands', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].questions.length, 1)

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'conflict' && /no está abierta/i.test(err.message)
    )
    assert.deepEqual(env.readCommands(), [])

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [...fixture.alpha.conflicts, { ...fixture.alpha.questions[0], supervisor_answers: ['a'], tab_answers: ['b'] }]
    }))
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'conflict' && /conflicto/i.test(err.message)
    )
    assert.deepEqual(env.readCommands(), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const { label, detail, conflict, message, code } of [
  {
    label: 'supervisor reply', detail: { reason: 'answered', answers: ['a) respuesta del supervisor'] },
    message: 'Ya tiene respuesta: «a) respuesta del supervisor». La tuya no se envió.', code: 'already_closed'
  },
  {
    label: 'tab decision', detail: { reason: 'answered', answers: ['b) decisión de la pestaña'] },
    message: 'Ya tiene respuesta: «b) decisión de la pestaña». La tuya no se envió.', code: 'already_closed'
  },
  {
    label: 'conflicting answers', conflict: {
      ...fixture.alpha.questions[0], supervisor_answers: ['a) sí', 'b) no'], tab_answers: ['c) después', 'b) no']
    },
    message: 'Ya tiene respuestas en conflicto: «a) sí», «b) no», «c) después». La tuya no se envió.',
    code: 'question_conflict'
  },
  {
    label: 'orchestrator closure', detail: { reason: 'closed', answers: [] },
    message: 'El orquestador cerró la corrida sin responder la pregunta. La tuya no se envió.', code: 'already_closed'
  },
  {
    label: 'superseded run', detail: { reason: 'superseded', answers: [] },
    message: 'Otra corrida reemplazó a la original y la pregunta quedó sin respuesta. La tuya no se envió.',
    code: 'already_closed'
  },
  {
    label: 'archived intent', detail: { reason: 'archived', answers: [] },
    message: 'El intent se archivó y la pregunta quedó sin respuesta. La tuya no se envió.', code: 'already_closed'
  },
  {
    label: 'fallen orchestrator', detail: { reason: 'fallen', answers: [] },
    message: 'El orquestador ya no responde y la pregunta quedó sin respuesta. La tuya no se envió.', code: 'already_closed'
  },
  {
    label: 'panel resolution', detail: { reason: 'resolved', answers: [] },
    message: 'La pregunta ya se marcó como resuelta. La tuya no se envió.', code: 'already_closed'
  }
]) {
  test('responder explains rejection after ' + label + ' without sending or logging answers', async () => {
    const env = setupPanelEnv()
    const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
    try {
      writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
        ...fixture.alpha,
        questions: [],
        conflicts: conflict ? [conflict] : [],
        closed_questions: detail ? { msg_alpha: detail } : {}
      }))
      const body = 'mi respuesta sin enviar'
      await assert.rejects(
        () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body }),
        { code: 'conflict', message }
      )
      assert.deepEqual(env.readCommands(), [])
      const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.responder')
      assert.equal(events.length, 1)
      assert.deepEqual(Object.keys(events[0]).sort(), ['action', 'code', 'event', 'id', 'msg_id', 'operation', 'outcome'])
      assert.equal(events[0].code, code)
      const logs = worker.logs.join('\n')
      for (const answer of [body, ...(detail?.answers ?? []), ...(conflict?.supervisor_answers ?? []), ...(conflict?.tab_answers ?? [])]) {
        assert.equal(logs.includes(answer), false)
      }
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('responder reply sends reply, posts pendientes.changed, and hides msg_id even if estado still returns it', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    const postsBefore = worker.posts.length
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
    assert.deepEqual(res, { ok: true })
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV']])
    assert.deepEqual(worker.posts.slice(postsBefore), [{ event: 'pendientes.changed', payload: { ok: true } }])

    const cached = await worker.request('pendientes')
    assert.deepEqual(cached.projects[0].questions, [])

    now += 61_000
    const refreshed = await worker.request('pendientes')
    assert.deepEqual(refreshed.projects[0].questions, [])

    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'conflict'
    )
    assert.equal(env.readCommands().length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

test('responder keeps question open and returns Spanish error with code when Orca command fails', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    env.setSendExit(1)
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed' && /No se pudo enviar la respuesta/i.test(err.message)
    )
    const after = await worker.request('pendientes')
    assert.equal(after.projects[0].questions.length, 1)
    assert.equal(after.projects[0].questions[0].msg_id, 'msg_alpha')
    assert.equal(env.host.refusals.length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder resuelta sends decisión to supervisor run and nothing to orchestrator', async () => {
  const env = setupPanelEnv('run_sup_custom')
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' })
    assert.deepEqual(res, { ok: true })
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'send', '--to', 'run:run_sup_custom', '--subject', 'decisión: msg_alpha', '--body', 'ya resuelta (panel)']
    ])
    const after = await worker.request('pendientes')
    assert.deepEqual(after.projects[0].questions, [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder validates input and rejects control chars or over-limit text without running commands', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const invalidCases: Parameters<typeof worker.request<'responder'>>[1][] = [
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: '' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: '   ' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'linea1\nlinea2' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'con\rcarro' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'con\ttab' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'con\x00nulo' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'x'.repeat(501) },
      { project: 'alpha', msg_id: 'invalido', action: 'reply', body: 'ok' },
      { project: 'alpha', msg_id: 'msg_alpha', action: 'otro' as 'reply', body: 'ok' },
      { project: 'inexistente', msg_id: 'msg_alpha', action: 'reply', body: 'ok' }
    ]
    for (const payload of invalidCases) {
      await assert.rejects(
        () => worker.request('responder', payload),
        (err: unknown) => err instanceof Error && 'code' in err && err.code === 'invalid_params' && err.message.length > 0
      )
    }
    assert.equal(env.host.callsOf('terminal.create').length, 0)
    assert.deepEqual(env.readCommands(), [])

    const limitOk = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'x'.repeat(500) })
    assert.deepEqual(limitOk, { ok: true })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('panel.responder logs metadata and outcome without ever logging response text', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    const secretOk = 'secreto_panel_exitoso_123'
    const secretFail = 'secreto_panel_fallo_456'
    const secretInvalid = 'secreto_invalido\n789'

    await assert.rejects(() => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: secretInvalid }))

    env.setSendExit(1)
    await assert.rejects(() => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: secretFail }))

    env.setSendExit(0)
    await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: secretOk })

    const logs = worker.logs.map(line => JSON.parse(line) as Record<string, unknown>).filter(entry => entry.event === 'panel.responder')
    assert.equal(logs.length, 3)
    assert.deepEqual(
      logs.map(entry => ({ msg_id: entry.msg_id, action: entry.action, outcome: entry.outcome, code: entry.code, operation: entry.operation })),
      [
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'error', code: 'invalid_body', operation: 'validar respuesta' },
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'error', code: 'orca_command_failed', operation: 'orca orchestration reply' },
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'success', code: 'sent', operation: 'orca orchestration reply' }
      ]
    )
    const allLogs = worker.logs.join('\n')
    assert.equal(allLogs.includes(secretOk), false)
    assert.equal(allLogs.includes(secretFail), false)
    assert.equal(allLogs.includes('secreto_invalido'), false)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('ir-a-pestana focuses valid terminals and rejects invalid ones', async () => {
  let focusResult = true
  const host = mockHost({
    capabilities,
    results: {
      'terminal.focus': ({ terminalId }: { terminalId: string }) => {
        assert.equal(terminalId, 'term_alpha_orq')
        return { focused: focusResult }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('ir-a-pestana', { terminal: 'term_alpha_orq' }), { focused: true })
    focusResult = false
    assert.deepEqual(await worker.request('ir-a-pestana', { terminal: 'term_alpha_orq' }), { focused: false })
    assert.equal(host.callsOf('terminal.focus').length, 2)

    await assert.rejects(
      () => worker.request('ir-a-pestana', { terminal: 'invalid_handle' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'invalid_params'
    )
    assert.equal(host.callsOf('terminal.focus').length, 2)
    assert.equal(host.refusals.length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('responder passes --help body safely so orca CLI does not print help and exit 0 without sending', async () => {
  const env = setupPanelEnv()
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: '--help' })
    assert.deepEqual(res, { ok: true })
    const [argv] = env.readCommands()
    assert.ok(argv, 'expected an orca command to be executed')
    const cli = spawnSync('orca', argv, { input: '--help', encoding: 'utf8' })
    assert.notEqual(cli.status, 0, `orca CLI treated "--help" body as --help flag and exited 0:\n${cli.stdout}`)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder updates the status bar count immediately and hides it at zero', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, conflicts: [] }))
  const worker = await mountWorker(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
    })

    await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' })
    await worker.request('pendientes')
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral'
    })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})
