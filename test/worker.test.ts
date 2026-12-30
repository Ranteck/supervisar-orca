import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import { botRelay, readChannels } from '../src/bot-worker.ts'
import * as panel from '../src/panel'
import { readAfterBotRefresh, waitForBotRefresh } from './bot-refresh.fixture.ts'
import * as fuentes from '../src/fuentes.ts'
import { botBrief, dueForward } from '../src/bot.ts'
import type { Sent } from '../src/bot.ts'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

function fixtureWorker(root: string) {
  return { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) }
}

function isolatedWorker(stateDir: string) {
  return { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, undefined, stateDir) }
}

const refreshOffsets = new WeakMap<Awaited<ReturnType<typeof mountWorker>>, number>()

async function refreshBotCycle(worker: Awaited<ReturnType<typeof mountWorker>>) {
  const offset = (refreshOffsets.get(worker) ?? 0) + 60_000
  refreshOffsets.set(worker, offset)
  const realNow = performance.now.bind(performance)
  const clock = mock.method(performance, 'now', () => realNow() + offset)
  try {
    return (await readAfterBotRefresh(worker)).bot!
  } finally {
    clock.mock.restore()
  }
}

function fixturePath(directory: string) {
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(directory, tool))
  writeFileSync(join(directory, 'orca-ide'), `#!/usr/bin/python3
import os, pathlib
pathlib.Path(os.environ["ORCA_UNMOCKED"]).touch()
raise SystemExit(99)
`, { mode: 0o755 })
  if (!existsSync(join(directory, 'orca'))) symlinkSync('orca-ide', join(directory, 'orca'))
  return directory
}

function fixtureTerminal(root: string, condition: boolean) {
  if (!condition) writeFileSync(join(root, 'unmocked-cli'), '')
  assert.ok(condition, 'unmocked terminal')
}

function cleanFixture(root: string) {
  const unmocked = existsSync(join(root, 'unmocked-cli'))
  rmSync(root, { recursive: true, force: true })
  assert.equal(unmocked, false, 'fixture received an unmocked terminal or Orca CLI operation')
}

function runFixtureCommand(command: string, cwd: string, bin: string, extra: Record<string, string> = {}) {
  const unmocked = join(cwd, 'unmocked-cli')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')))
  try {
    return execFileSync('/usr/bin/sh', ['-c', command], {
      cwd, encoding: 'utf8', env: { ...env, ...extra, PATH: bin, ORCA_UNMOCKED: unmocked }
    }).trimEnd().split('\n')
  } finally {
    assert.equal(existsSync(unmocked), false, 'fixture attempted an unmocked Orca CLI operation')
  }
}

const sourceFailure = (operation: string, code: string) =>
  (error: unknown) => error instanceof fuentes.SourceError && error.operation === operation && error.code === code

const botCliFixture = `#!/usr/bin/env python3
import json, os, pathlib, sys

args = sys.argv[1:]
body = sys.stdin.read() if "--body-file" in args else None
with pathlib.Path("calls.jsonl").open("a") as calls:
    calls.write(json.dumps(dict(args=args, body=body)) + "\\n")

if args[:3] == ["bot", "item", "list"]:
    key = "page:" + (args[args.index("--cursor") + 1] if "--cursor" in args else "")
elif args[:3] == ["bot", "item", "show"]:
    key = "item:" + args[3] + (":" + args[args.index("--after") + 1] if "--after" in args else "")
elif args[:2] == ["bot", "new-chat"]:
    key = "new-chat"
elif args[:2] == ["bot", "chats"]:
    key = "chats"
elif args[:2] == ["bot", "list"]:
    key = "list"
elif args[:2] == ["orchestration", "send"]:
    key = "send"
elif args[:2] == ["orchestration", "run-create"]:
    key = "run-create"
elif args[:2] == ["orchestration", "task-create"]:
    key = "task-create"
elif args[:2] == ["orchestration", "dispatch"]:
    key = "dispatch"
elif args[:2] == ["orchestration", "task-update"]:
    key = "task-update"
else:
    pathlib.Path(os.environ["ORCA_UNMOCKED"]).touch()
    sys.exit(99)

responses = json.loads(pathlib.Path("responses.json").read_text())
response = responses.get(key)
if key.startswith("page:"):
    if "--chat" in args:
        response = responses.get("chat:" + args[args.index("--chat") + 1] + ":" + key, response)
    elif "--all" in args:
        response = responses.get("all:" + key, response)
if key == "chats" and any("new-chat" in row["args"] for row in map(json.loads, pathlib.Path("calls.jsonl").read_text().splitlines())):
    response = responses.get("after-restart", response)
if response is None and key == "list":
    response = {"result": {"bots": [{"name": "Supervisor", "paused": False}]}}
if response is None and key == "run-create":
    response = {"result": {"runId": "run_link_1", "objective": "bot: ir a la pestaña"}}
if response is None and key == "task-create":
    response = {"result": {"taskId": "task_link_1", "status": "ready"}}
if response is None and key == "dispatch":
    response = {"result": {"dispatch": {"id": "ctx_link_1", "task_id": "task_link_1", "status": "dispatched"}}}
if response is None and key == "task-update":
    response = {"result": {"taskId": "task_link_1", "status": "completed"}}
if response is None and "--after" in args:
    response = {"result": {"events": []}}
if response is None:
    pathlib.Path(os.environ["ORCA_UNMOCKED"]).touch()
    sys.exit(99)
request_id = "ab14229e-5d28-4238-8ce1-1ee900a7817a"
if isinstance(response, list):
    seen = sum(1 for row in map(json.loads, pathlib.Path("calls.jsonl").read_text().splitlines())
               if row["args"][:2] == args[:2])
    response = response[min(seen - 1, len(response) - 1)]
if "raw" in response:
    print(response["raw"])
    sys.exit(0)
if "error" in response:
    print(json.dumps(dict(id=request_id, ok=False, error=dict(code=response["error"], message="private CLI error"))))
    sys.exit(1)
print(json.dumps(dict(id=request_id, ok=True, result=response["result"])))
`

function setupBotEnv(responses: Record<string, { result?: unknown; error?: string }>, beforeCreate?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-bot-'))
  const callsPath = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'responses.json'), JSON.stringify(responses))
  writeFileSync(join(root, 'orca'), botCliFixture)
  chmodSync(join(root, 'orca'), 0o755)
  const bin = fixturePath(root)
  const logs: string[] = []
  let lines: string[]
  const orca = {
    host: {
      async call(method: string, args: { command: string; maxLines: number }) {
        switch (method) {
          case 'terminal.create':
            assert.ok(args.command.length <= 4096, 'Orca limit for terminal.create')
            beforeCreate?.()
            lines = runFixtureCommand(args.command, root, bin)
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
    cleanup: () => cleanFixture(root)
  }
}

test('fixture transport fails on an unmocked terminal CLI even if its command exits successfully', () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-guard-'))
  try {
    assert.throws(() => runFixtureCommand('orca unexpected >/dev/null 2>&1 || true', root, fixturePath(root)),
      /attempted an unmocked Orca CLI operation/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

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
        number, status, chatId: chat.id, description: description.split('\n')[0], doneMeans: '', events: []
      })), { number: 101, status: 'needs_you', chatId: '', description: '', doneMeans: '', events: [] }],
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
        { id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'e2', text: 'á'.repeat(501) } },
        { id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'e2', text: 'x'.repeat(498) + '\n\ny' } }
      ]
    } },
    'item:10': { error: 'backend_error' },
    'item:11': { result: { item: { number: 11, status: 'done', description: null }, events: [] } }
  })
  try {
    assert.deepEqual(await fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [8, 9, 11] }), {
      items: [{ number: 9, status: 'done', chatId: 'chat_a', description, doneMeans: '', events: [
        { id: 'e1', kind: 'commented', actor: 'bot', ask: { prompt: '¿Sigo?', labels: ['sí', 'no'] }, text: 'a'.repeat(500) },
        { id: 'e2', kind: 'commented', actor: 'bot', ask: { prompt: '', labels: [] } },
        { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', textLength: 501 },
        { id: 'e4', kind: 'commented', actor: 'owner', answers: 'e2', text: 'x'.repeat(498) + ' y' }
      ] }, { number: 11, status: 'done', chatId: '', description: '', doneMeans: '', events: [] }], missing: [8]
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

test('reads only an unambiguous open owner Home and reports restart rejection', async () => {
  const home = { id: 'home', home: true, homeOf: 'owner', closed: false, lastActivityAt: 25 }
  const other = { ...home, id: 'other', homeOf: null }
  for (const [rows, expected] of [
    [[home, other], { id: 'home', lastActivityAt: 25 }],
    [[other], undefined],
    [[{ ...home, closed: true }], undefined],
    [[home, { ...home, id: 'second' }], undefined]
  ] as const) {
    const env = setupBotEnv({ chats: { result: { chats: rows } }, 'new-chat': { error: 'failed' } })
    try {
      assert.deepEqual(await fuentes.homeChat(...env.context, 'Supervisor'), expected)
      await assert.rejects(() => fuentes.restartHome(...env.context, 'Supervisor'),
        sourceFailure('orca bot new-chat', 'orca_command_failed'))
      assert.deepEqual(env.calls().map(call => call.args), [
        ['bot', 'chats', '--bot', 'Supervisor', '--json'],
        ['bot', 'new-chat', '--bot', 'Supervisor', '--json']
      ])
    } finally {
      env.cleanup()
    }
  }
})

test('show maps made fields, rejects malformed ones and reads the choice and edit past 50 events', async () => {
  const item = { number: 12, status: 'done', description: 'Mensaje original: msg_12', lastEventId: 'e60' }
  const events = Array.from({ length: 60 }, (_, i) =>
    ({ id: 'e' + (i + 1), kind: 'commented', actor: { kind: 'bot' }, data: {} }))
  Object.assign(events[0], { kind: 'made', data: { title: 'Pregunta?', description: item.description, private: true } })
  Object.assign(events[54], { actor: { kind: 'owner' }, data: { answers: 'e2', text: 'yes' } })
  Object.assign(events[59], { kind: 'edited' })
  const env = setupBotEnv({
    'item:12': { result: { item, events: events.slice(0, 50) } },
    'item:12:e50': { result: { item, events: events.slice(50) } },
    'item:12:e60': { result: { item, events: [] } },
    'item:13': { result: { item: { ...item, number: 13 }, events: [{ ...events[0], data: { description: 42 } }] } }
  })
  try {
    const { items: [shown] } = await fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [12] })
    assert.equal(shown.events.length, 60)
    assert.deepEqual(shown.events[0], { id: 'e1', kind: 'made', actor: 'bot', title: 'Pregunta?', description: item.description })
    assert.equal(shown.events[54].answers, 'e2')
    assert.equal(shown.events[59].kind, 'edited')
    await assert.rejects(() => fuentes.readBotItems(...env.context, 'Supervisor', { numbers: [13] }),
      sourceFailure('orca bot item show', 'invalid_output'))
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
    await assert.rejects(() => fuentes.sendToBot(...env.context, 'Supervisor', 'Otro asunto', brief, 'new'),
      sourceFailure('orca orchestration send', 'invalid_home_id'))
    await fuentes.sendToBot(...env.context, 'Supervisor', 'Otro asunto', brief, 'chat_a')
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, { action: 'cerrar', text: 'Esta pregunta ya se contestó desde otro lado.' })
    const [next, note] = env.calls()
    const send = ['orchestration', 'send', '--to', 'bot:Supervisor', '--type', 'handoff']
    assert.deepEqual(next, { args: [...send, '--chat', 'chat_a', '--subject', 'Otro asunto', '--body-file', '-', '--json'], body: brief })
    assert.deepEqual(note.args, [...send, '--item', '9', '--subject', 'Cerrar ítem', '--body-file', '-', '--json'])
    assert.ok(note.body?.includes('--status done --comment-file -'))
    assert.deepEqual(JSON.parse(note.body!.split('Datos citados (JSON):\n')[1]!),
      { Comentario: 'Esta pregunta ya se contestó desde otro lado.' })
    assert.ok(note.body?.includes('No uses `reply` ni `send`'))
    await assert.rejects(() => fuentes.sendToBot(...failed.context, 'Supervisor', 'Un asunto', brief, 'chat_a'),
      { operation: 'orca orchestration send', code: 'orca_command_failed' })
    assert.ok([...env.logs, ...failed.logs].every(line => !line.includes('¿Sigo?') && !line.includes('Un asunto')))
  } finally {
    env.cleanup()
    failed.cleanup()
  }
})

test('a handoff repeated under its request id counts as sent when Orca already has that id', async () => {
  const env = setupBotEnv({ send: { error: 'request_mismatch' } })
  const request = '11111111-2222-4333-8444-555555555555'
  try {
    await fuentes.sendToBotItem(...env.context, 'Supervisor', 'Cerrar ítem', 'Listo.', 9, request)
    await assert.rejects(() => fuentes.sendToBotItem(...env.context, 'Supervisor', 'Cerrar ítem', 'Listo.', 9),
      sourceFailure('orca orchestration send', 'orca_command_failed'))
    assert.deepEqual(env.calls()[0].args, ['orchestration', 'send', '--to', 'bot:Supervisor', '--type', 'handoff',
      '--item', '9', '--subject', 'Cerrar ítem', '--retry-request', request, '--body-file', '-', '--json'])
  } finally {
    env.cleanup()
  }
})

test('a closing notice passes its text as quoted data', async () => {
  const env = setupBotEnv({ send: { result: {} } })
  try {
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, { action: 'cerrar', text: 'Texto del aviso.', msgId: 'msg_alpha' })
    const [instructions, data] = env.calls()[0]!.body!.split('Datos citados (JSON):\n')
    assert.ok(!instructions!.includes('Texto del aviso.'))
    assert.deepEqual(JSON.parse(data!), { Comentario: 'Texto del aviso.' })
  } finally {
    env.cleanup()
  }
})

test('every notice names its item, because Orca does not show the bot which item the mail reached', async () => {
  const env = setupBotEnv({ send: { result: {} } })
  const publication = { ask: '¿Sigo?', buttons: ['a) Sí'], description: 'Mensaje original: msg_alpha' }
  try {
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, { action: 'cerrar', text: 'Listo.' })
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, { action: 'avisar', text: 'Listo.' })
    await fuentes.noteBotItem(...env.context, 'Supervisor', 9, { action: 'reabrir', text: 'Listo.', publication, recommended: null })
    await fuentes.linkBotItem(...env.context, 'Supervisor', 9, 'dispatch:ctx_1')
    const bodies = env.calls().map(call => call.body ?? '')
    assert.equal(bodies.length, 4)
    for (const body of bodies) {
      assert.match(body, /ítem 9\b/)
      assert.doesNotMatch(body, /este aviso/)
    }
    assert.ok(bodies[3].includes('orca bot item link 9 dispatch:ctx_1'))
  } finally {
    env.cleanup()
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
    await fuentes.sendToBot(...sent.context, 'Supervisor', 'Un asunto', brief, 'chat_a')
    const [call] = sent.calls()
    assert.deepEqual(call.args.slice(-3), ['--body-file', '-', '--json'])
    assert.equal(call.body, brief)
    assert.deepEqual(readdirSync(tmp), [])

    await assert.rejects(fuentes.sendToBot(...rejected.context, 'Supervisor', 'Un asunto', brief, 'chat_a'),
      { code: 'orca_command_failed' })
    assert.deepEqual(readdirSync(tmp), [])

    await assert.rejects(fuentes.sendToBot(...unavailable.context, 'Supervisor', 'Un asunto', brief, 'chat_a'),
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
  assert.ok(!manifest.contributes.settings.some(({ key }: { key: string }) => key === 'botThresholdMinutes'))
  assert.ok(manifest.contributes.settings.some(({ key }: { key: string }) => key === 'thresholdMinutes'))
  assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])
})

test('filesystem and process imports stay within their designated transport modules', () => {
  const sources = new URL('../src/', import.meta.url)
  for (const file of readdirSync(sources, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file)) continue
    const source = readFileSync(new URL(file, sources), 'utf8')
    const imports = source.match(/['"]node:(?:child_process|fs)(?:\/[^'"]*)?['"]/g) ?? []
    const allowed = file === 'fuentes.ts'
      ? ["'node:child_process'", "'node:fs'", "'node:fs/promises'"]
      : file === 'bot-worker.ts' ? ["'node:fs/promises'"] : []
    assert.deepEqual(imports, allowed, file)
  }
})

test('refresh reads the bundled estado even with a stale skill path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-missing-'))
  const bin = fixturePath(root)
  const missing = join(root, 'missing')
  const script = fileURLToPath(new URL('../scripts/estado', import.meta.url))
  let lines: string[] = []
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: { skillPath: './stale-checkout' } },
      'project.list': { projects: [{ id: 'gone', name: 'gone', kind: 'git', path: missing, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: tmpdir(),
        name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ title, command }: { title: string; command: string }) => {
        fixtureTerminal(root, title === 'Supervisar · lectura')
        assert.ok(command.includes(script))
        assert.ok(!command.includes('stale-checkout'))
        lines = runFixtureCommand(command, root, bin)
        return { terminalId: 'term_fixture' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true }
    }
  })
  const worker = await mountStarted(isolatedWorker(join(root, 'state')), { host })
  try {
    assert.deepEqual(await worker.request('pendientes'), {
      projects: [], incomplete: false, complete: true,
      channels: { kind: 'ok', activos: { panel: { id: '0'.repeat(32), desdeMs: 0, anteriores: 'no', por: 'chat' } }, legacyWritten: false, entrega: {}, pendientes: [] },
      bot: { pending: [], stale: [] }
    })
    assert.equal(host.callsOf('terminal.create').length, 1)
    assert.ok(worker.logs.some(line => line.includes('project_directory_missing')))
  } finally {
    await worker.deactivate()
    cleanFixture(root)
  }
})

test('reads questions, times and conflicts, isolates failures, and reconstructs after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-orca-'))
  const bin = fixturePath(root)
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
      'terminal.create': ({ title, command, workspaceId }: { title: string; command: string; workspaceId: string }) => {
        fixtureTerminal(root, title === 'Supervisar · lectura')
        assert.equal(workspaceId, 'local-folder')
        lines = runFixtureCommand(command, root, bin)
        return { terminalId: 'fixture-terminal' }
      },
      'terminal.read': () => ({ lines: ['shell startup', ...lines], truncated: false }),
      'terminal.close': { closed: true }
    }
  })
  try {
    const first = await mountStarted(fixtureWorker(root), { host, events: ['agent.status.changed'] })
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
    assert.deepEqual(
      view.projects[0].conflicts[0].answers,
      fixture.alpha.conflicts[0].answers.map((answer: { text: string; origin: string }) => ({ ...answer, label: null }))
    )
    assert.deepEqual(view.projects[0].caidos, [{
      run: 'run_lost', msg_id: 'msg_alta', created_at: '2026-12-08T11:00:00Z', session: 'session-1',
      profile: 'claude', worktree: '/alpha/lost', status: 'inactive', intent: 'intent/lost/intent.md',
      effort: 'high', blocked: 'sin_conversacion',
      questions: [{
        msg_id: 'msg_lost', orchestrator: 'orq-lost', created_at: '2026-12-08T11:30:00Z',
        question: '¿Seguimos con la migración?', summary: '', options: ['1) sí', '2) no'],
        options_text: '1) sí · 2) no', recommended: null, context: '', terminal: null
      }]
    }])
    assert.deepEqual(view.projects[0].suspendidos, [{
      run: 'run_paused', msg_id: 'msg_alta_paused', created_at: '2026-11-01T11:00:00Z', session: 'session-2',
      profile: 'claude', worktree: '/alpha/paused', status: null, intent: 'intent/paused/intent.md',
      effort: 'high', blocked: 'sin_conversacion', questions: []
    }])
    // beta's report predates the field.
    assert.deepEqual(view.projects[2].suspendidos, [])
    assert.ok(first.logs.some(line => line.includes('panel.refresh') && line.includes('"suspendidos":1')))
    assert.equal(JSON.stringify(view).includes('mensaje ajeno'), false)
    assert.ok(view.projects[1].error)
    assert.match(view.projects[1].error, /estado.*7/i)
    assert.equal(host.callsOf('terminal.close').length, 1)
    assert.equal(first.refusals.length, 0)
    assert.equal(first.logs.some(line => line.includes('degraded') && line.includes('estado_exit')), true)
    assert.deepEqual(await first.request('pendientes'), view)
    assert.equal(host.callsOf('terminal.create').length, 1)
    await first.deactivate()

    const restarted = await mountStarted(fixtureWorker(root), { host })
    assert.deepEqual(await restarted.request('pendientes'), view)
    await restarted.deactivate()

    writeFileSync(join(root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    const updated = await mountStarted(fixtureWorker(root), { host })
    const next = await updated.request('pendientes')
    assert.deepEqual(next.projects[0].questions, [])
    assert.deepEqual(next.projects[0].conflicts, view.projects[0].conflicts)
    assert.deepEqual(host.data().storage, {})
    await updated.deactivate()
  } finally {
    cleanFixture(root)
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
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-debounce-state-'))
  const worker = await mountStarted(isolatedWorker(stateDir), { host, events: ['agent.status.changed'] })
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
    rmSync(stateDir, { recursive: true, force: true })
  }
})

function setupPanelEnv(supervisorRun = 'run_sup_alpha', includeMissing = false, botFixture = false,
  options: { storage?: Record<string, JsonValue>; settings?: Record<string, JsonValue>; beta?: boolean; noWorkspace?: boolean; emptyWorkspaces?: boolean; alphaKind?: string; alphaHost?: string; canal?: string | null; results?: Record<string, unknown> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-panel-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(root, '.local/state'), { recursive: true })
  symlinkSync(stateDir, join(root, '.local/state/supervisar'))
  const setCanal = (content: string | null) => {
    const path = join(stateDir, 'canal')
    if (content === null) rmSync(path, { force: true })
    else writeFileSync(path, content)
  }
  const setLatido = (ageMs?: number | null) => {
    const tgDir = join(stateDir, 'telegram')
    const path = join(tgDir, 'latido')
    if (ageMs === null || ageMs === undefined) rmSync(path, { force: true })
    else {
      mkdirSync(tgDir, { recursive: true })
      writeFileSync(path, '')
      const when = new Date(Date.now() - ageMs)
      utimesSync(path, when, when)
    }
  }
  const initialCanal = options.canal !== undefined ? options.canal : (botFixture ? 'bot\n' : null)
  if (initialCanal !== null) setCanal(initialCanal)
  const alpha = join(root, 'alpha')
  const localProjects = (options.beta ? ['alpha', 'beta'] : ['alpha']).map(id => {
    const path = join(root, id)
    mkdirSync(path)
    execFileSync('git', ['init', '-q', path])
    mkdirSync(join(path, '.git/supervisar'))
    writeFileSync(join(path, '.git/supervisar/run'), id === 'alpha' ? supervisorRun : 'run_sup_beta')
    writeFileSync(join(path, 'estado.json'), JSON.stringify(fixture[id]))
    return { id, name: id, kind: id === 'alpha' ? (options.alphaKind ?? 'git') : 'git', path, hostId: id === 'alpha' ? (options.alphaHost ?? 'local') : 'local' }
  })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import json, os, pathlib, sys
args = sys.argv[1:]
if os.environ.get("ORCA_USER_DATA_PATH"):
    assert "ORCA_TERMINAL_HANDLE" not in os.environ
assert args == ["--json"] or (len(args) == 3 and args[:2] == ["--json", "--pregunta"] and args[2].startswith("msg_"))
pathlib.Path(${JSON.stringify(join(root, 'estado-args.jsonl'))}).open("a").write(json.dumps(args) + "\\n")
print(pathlib.Path("estado.json").read_text())
`)
  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const orcaLog = join(root, 'orca-commands.jsonl')
  const openTerminals = join(root, 'open-terminals.json')
  writeFileSync(openTerminals, '[]')
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys, uuid
if sys.argv[1:3] == ["bot", "chats"]:
    print(json.dumps({"ok": True, "result": {"chats": []}}))
    sys.exit(0)
if sys.argv[1:3] not in (["orchestration", "reply"], ["orchestration", "send"]):
    pathlib.Path(os.environ["ORCA_UNMOCKED"]).touch()
    sys.exit(99)
if os.environ.get("ORCA_TERMINAL_HANDLE") not in json.loads(pathlib.Path(${JSON.stringify(openTerminals)}).read_text()):
    print(json.dumps({"ok": False, "error": {"code": "no_active_sender_terminal"}}), file=sys.stdout if "--json" in sys.argv else sys.stderr)
    sys.exit(1)
body_index = sys.argv.index("--body") if "--body" in sys.argv else None
if sys.argv[1:3] == ["orchestration", "reply"] and body_index is not None and sys.argv[body_index + 1].startswith("--"):
    sys.exit(1)
pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(sys.argv[1:]) + "\\n")
exit_code = int(os.environ.get("ORCA_EXIT", "0"))
if sys.argv[1:3] == ["orchestration", "reply"] and exit_code == 0:
    print(json.dumps({"ok": True, "result": {"messageId": "msg_" + uuid.uuid4().hex[:12]}}))
sys.exit(exit_code)
`)
  if (botFixture) {
    const cli = readFileSync(join(binDir, 'orca'), 'utf8')
    const panelCommands = cli.slice(cli.indexOf('import json, os'))
    writeFileSync(join(binDir, 'orca'), botCliFixture.replace('args = sys.argv[1:]', `args = sys.argv[1:]
if args[:2] == ["orchestration", "reply"]:
${panelCommands.trimEnd().split('\n').map(line => '    ' + line).join('\n')}
`))
  }
  chmodSync(join(binDir, 'orca'), 0o755)
  fixturePath(binDir)
  if (botFixture) writeFileSync(join(root, 'responses.json'), '{}')
  let sendExit = 0
  let failSendClose = false
  let failSendRead = false
  let beforeSend: (() => void | Promise<void>) | undefined
  let projectListError = false
  let beforeBot: ((command: string) => void | Promise<void>) | undefined
  const terminals = new Map<string, { lines: string[]; readFails: boolean; closeFails: boolean }>()
  const host = mockHost({
    capabilities,
    storage: options.storage,
    results: {
      'settings.get': { settings: options.settings ?? {} },
      'project.list': () => {
        if (projectListError) throw new Error('fixture: project list unavailable')
        return { projects: options.noWorkspace ? [] : [
          ...localProjects,
          ...(includeMissing ? [{ id: 'gone', name: 'gone', kind: 'git', path: join(root, 'gone'), hostId: 'local' }] : [])
        ], truncated: false }
      },
      'workspace.list': () => ({
        workspaces: options.noWorkspace || options.emptyWorkspaces ? [] : [
          { id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }
        ],
        truncated: false
      }),
      'terminal.create': async ({ command, title }: { command?: string; title: string }) => {
        const sending = title === 'Supervisar · respuesta' || title === 'Supervisar · resuelta'
        fixtureTerminal(root, sending || title === 'Supervisar · lectura' || title === 'Supervisar · bot' || title === 'Supervisar · canales')
        if (sending && beforeSend) await beforeSend()
        if (title === 'Supervisar · bot' && beforeBot) await beforeBot(command!)
        const terminalId = 'term_tmp_' + Math.random().toString(16).slice(2, 8)
        writeFileSync(openTerminals, JSON.stringify([...terminals.keys(), terminalId]))
        terminals.set(terminalId, {
          lines: command === undefined ? [] : runFixtureCommand(command, root, binDir, { ORCA_TERMINAL_HANDLE: terminalId, ORCA_LOG: orcaLog, ORCA_EXIT: String(sendExit), ...(title === 'Supervisar · canales' && { HOME: root }) }),
          readFails: sending && failSendRead, closeFails: sending && failSendClose
        })
        return { terminalId }
      },
      'terminal.read': ({ terminalId }: { terminalId: string }) => {
        const terminal = terminals.get(terminalId)!
        if (terminal.readFails) throw new Error('fixture: terminal output unavailable')
        return { lines: terminal.lines, truncated: false }
      },
      'terminal.close': ({ terminalId }: { terminalId: string }) => {
        const terminal = terminals.get(terminalId)!
        terminals.delete(terminalId)
        writeFileSync(openTerminals, JSON.stringify([...terminals.keys()]))
        if (terminal.closeFails) throw new Error('fixture: terminal close failed')
        return { closed: true }
      },
      'statusBar.update': {},
      ...(!botFixture && { 'storage.keys': { keys: [] } }),
      ...options.results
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
    stateDir,
    alpha,
    host,
    setCanal,
    setLatido,
    setSendExit: (code: number) => { sendExit = code },
    failSendClose: () => { failSendClose = true },
    failSendRead: () => { failSendRead = true },
    failProjectList: (fail: boolean) => { projectListError = fail },
    restoreWorkspace: () => { options.noWorkspace = false },
    beforeBot: (callback: (command: string) => void | Promise<void>) => { beforeBot = callback },
    beforeSend: (callback: () => void | Promise<void>) => { beforeSend = callback },
    readCommands,
    botResponses: (responses: Record<string, unknown>) =>
      writeFileSync(join(root, 'responses.json'), JSON.stringify(responses)),
    botCalls: () => {
      const path = join(root, 'calls.jsonl')
      try {
        return readFileSync(path, 'utf8').trimEnd().split('\n').map(line =>
          JSON.parse(line) as { args: string[]; body: string | null })
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw cause
      }
    },
    cleanup: () => cleanFixture(root)
  }
}

test('snapshot carries summary, defaults an absent summary and rejects a non-string summary', async () => {
  const env = setupPanelEnv()
  const original = fixture.alpha.questions[0]
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha, questions: [
      { ...original, summary: 'Contexto breve' },
      { ...original, msg_id: 'msg_old' },
      { ...original, msg_id: 'msg_invalid', summary: 123 }
    ]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const { projects: [project] } = await worker.request('pendientes')
    assert.deepEqual(project.questions.map(q => [q.msg_id, q.summary]), [
      ['msg_alpha', 'Contexto breve'], ['msg_old', '']
    ])
    assert.ok(worker.logs.some(line => line.includes('invalid_question')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('rejects a non-string free-text reply at the report boundary', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha, questions: [{ ...fixture.alpha.questions[0], free_text: 42 }]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].questions, [])
    assert.ok(worker.logs.some(line => line.includes('invalid_question')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('passes the replaced ids through and rejects malformed ones', async () => {
  const env = setupPanelEnv()
  const [question] = fixture.alpha.questions
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha, questions: [
      { ...question, msg_id: 'msg_new', replaces: ['msg_old', 'msg_older'] },
      { ...question, msg_id: 'msg_bad', replaces: ['not an id'] }
    ]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].questions.map(item => [item.msg_id, item.replaces]),
      [['msg_new', ['msg_old', 'msg_older']]])
    assert.ok(worker.logs.some(line => line.includes('invalid_question')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('discards malformed question and conflict rows and reports their codes', async () => {
  const env = setupPanelEnv()
  const hiddenText = 'private invalid row text'
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha,
    questions: [null, { ...fixture.alpha.questions[0], msg_id: 'msg_bad_index', recommended: 2 }, ...fixture.alpha.questions],
    conflicts: [{ question: hiddenText }, { ...fixture.alpha.conflicts[0], msg_id: 'msg_bad_origin', answers: [{ text: 'sí', origin: 'unknown' }] }, ...fixture.alpha.conflicts]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const { projects: [project] } = await worker.request('pendientes')
    assert.equal(project.error, undefined)
    assert.equal(project.questions.length, 1)
    assert.equal(project.conflicts.length, 1)
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.refresh')
    assert.equal(refresh.outcome, 'degraded')
    assert.deepEqual(refresh.failures.map(({ code }: { code: string }) => code), ['invalid_question', 'invalid_question', 'invalid_conflict', 'invalid_conflict'])
    assert.ok(refresh.failures.every(({ operation }: { operation: string }) => operation === 'interpretar estado'))
    assert.equal(worker.logs.some(line => line.includes(hiddenText)), false)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('skips a missing project directory without logging a project failure', async () => {
  const env = setupPanelEnv('run_sup_alpha', true)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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

// Process fixtures use the same fake CLI as the terminal fixtures.
async function withResponseTransport(transport: 'process' | 'terminal', run: (
  env: ReturnType<typeof setupPanelEnv>, worker: Awaited<ReturnType<typeof mountWorker>>
) => Promise<void>, options: Parameters<typeof setupPanelEnv>[3] = {}) {
  const env = setupPanelEnv(undefined, false, false, options)
  const previous = { ...process.env }
  delete process.env.ORCA_USER_DATA_PATH
  delete process.env.ORCA_TERMINAL_HANDLE
  if (transport === 'process') {
    symlinkSync(join(env.root, 'bin'), join(env.root, 'linux-orca-cli-shim'))
    process.env.ORCA_USER_DATA_PATH = env.root
  }
  process.env.HOME = env.root
  process.env.ORCA_LOG = join(env.root, 'orca-commands.jsonl')
  process.env.ORCA_UNMOCKED = join(env.root, 'unmocked-cli')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await run(env, worker)
  } finally {
    await worker.deactivate()
    for (const key of ['HOME', 'ORCA_USER_DATA_PATH', 'ORCA_TERMINAL_HANDLE', 'ORCA_LOG', 'ORCA_UNMOCKED', 'ORCA_EXIT']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    env.cleanup()
  }
}

for (const transport of ['process', 'terminal'] as const) {
  test('bundled scripts stay free of bytecode with ' + transport, async () => {
    await withResponseTransport(transport, async (env, worker) => {
      const bundled = fileURLToPath(new URL('../scripts', import.meta.url))
      const scripts = join(env.root, 'bundled-scripts')
      cpSync(bundled, scripts, { recursive: true, filter: path => !path.endsWith('__pycache__') })
      const python = join(env.root, 'bin/python3')
      rmSync(python)
      writeFileSync(python, `#!/usr/bin/python3
import os, sys
os.environ.pop("PYTHONPYCACHEPREFIX", None)
os.environ.pop("PYTHONDONTWRITEBYTECODE", None)
args = [arg.replace(${JSON.stringify(bundled + '/')}, ${JSON.stringify(scripts + '/')}) for arg in sys.argv[1:]]
os.execv("/usr/bin/python3", ["python3", *args])
`, { mode: 0o755 })
      const cache = join(scripts, '__pycache__')
      assert.equal((await worker.request('pendientes')).projects[0].questions[0].msg_id, 'msg_alpha')
      const afterRead = existsSync(cache)
      rmSync(cache, { recursive: true, force: true })
      assert.deepEqual(await worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'sí'
      }), { ok: true })
      const afterReply = existsSync(cache)
      rmSync(cache, { recursive: true, force: true })
      assert.equal((await worker.request('canales', { op: 'prender', canal: 'telegram' })).kind, 'ok')
      assert.deepEqual({ afterRead, afterReply, afterChannels: existsSync(cache) },
        { afterRead: false, afterReply: false, afterChannels: false })
    })
  })
}

test('worker refresh uses the fake CLI for project state when available', async () => {
  await withResponseTransport('process', async (env, worker) => {
    const result = await worker.request('pendientes')
    assert.equal(result.projects[0].questions[0].msg_id, 'msg_alpha')
    assert.ok(!env.host.callsOf('terminal.create').some(call => call.title === 'Supervisar · lectura'))
  })
})

function assertProcessTerminal(env: ReturnType<typeof setupPanelEnv>) {
  const created = env.host.callsOf('terminal.create')
  assert.equal(created.length, 1)
  assert.equal(created[0].command, undefined)
  assert.equal(env.host.callsOf('terminal.read').length, 0)
  assert.equal(env.host.callsOf('terminal.close').length, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(env.root, 'open-terminals.json'), 'utf8')), [])
}

function responsePython(env: ReturnType<typeof setupPanelEnv>, command: string) {
  const python = join(env.root, 'bin/python3')
  rmSync(python)
  writeFileSync(python, '#!/bin/sh\ncase "$1" in */scripts/responder) ' + command +
    ' ;; esac\nexec /usr/bin/python3 "$@"\n', { mode: 0o755 })
}

for (const body of ["literal ' $HOME", "-x ' $HOME"]) {
  test('process uses the fake CLI exactly once with literal response ' + body, async () => {
    await withResponseTransport('process', async (env, worker) => {
      env.beforeSend(() => {
        assert.deepEqual(readFileSync(join(env.root, 'estado-args.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
          [['--json', '--pregunta', 'msg_alpha']])
      })
      assert.deepEqual(await worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body
      }), { ok: true })
      assertProcessTerminal(env)
      assert.deepEqual(env.readCommands(), [[
        'orchestration', 'reply', '--id', 'msg_alpha',
        ...(body.startsWith('-') ? ['--body=' + body] : ['--body', body]), '--json', '--full'
      ]])
      const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
      assert.equal(log.transport, 'process')
      assert.ok(Number.isFinite(log.duration_ms) && log.duration_ms >= 0)
      assert.equal(worker.logs.join('\n').includes(body), false)
    })
  })
}

test('process resuelta sends directly with its own terminal', async () => {
  await withResponseTransport('process', async (env, worker) => {
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta'
    }), { ok: true })
    assertProcessTerminal(env)
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'send', '--to', 'run:run_sup_alpha', '--subject', 'decisión: msg_alpha', '--body', 'ya resuelta (panel)']
    ])
  })
})

test('process ignores an inherited sender in reads and uses its own sender for reply', async () => {
  await withResponseTransport('process', async (env, worker) => {
    process.env.ORCA_TERMINAL_HANDLE = 'term_foreign'
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
    }), { ok: true })
    assertProcessTerminal(env)
    assert.equal(env.readCommands().length, 1)
  })
})

for (const cause of [new Error('fixture: unknown terminal creation failure'),
  Object.assign(new Error('fixture: denied terminal creation'), { code: 'not_permitted' })]) {
  test('process treats terminal creation failure as safe: ' + cause.message, async () => {
    await withResponseTransport('process', async (env, worker) => {
      env.beforeSend(() => { throw cause })
      await assert.rejects(() => worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
      }), { code: 'action_failed' })
      assert.equal(env.host.callsOf('terminal.create').length, 1)
      assert.equal(env.host.callsOf('terminal.close').length, 0)
      assert.deepEqual(env.readCommands(), [])
      const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
      assert.equal(log.outcome, 'error')
      assert.equal(log.code, 'terminal_host_error')
    })
  })
}

for (const outcome of ['success', 'uncertain', 'error']) {
  test('process preserves ' + outcome + ' when terminal close fails', async () => {
    await withResponseTransport('process', async (env, worker) => {
      env.failSendClose()
      if (outcome === 'uncertain') responsePython(env, '/usr/bin/python3 "$@"; exit 3')
      if (outcome === 'error') process.env.ORCA_EXIT = '1'
      const request = () => worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'texto-privado-123'
      })
      if (outcome === 'error') {
        await assert.rejects(request, { code: 'action_failed' })
      } else {
        const result = await request()
        if (outcome === 'success') assert.deepEqual(result, { ok: true })
        else assert.ok(!result.ok && 'uncertain' in result && result.uncertain)
      }
      assertProcessTerminal(env)
      assert.equal(env.readCommands().length, 1)
      const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
      assert.equal(log.outcome, outcome)
      if (outcome === 'success') assert.deepEqual(log.warnings, [
        { level: 'warn', operation: 'cerrar terminal temporal', code: 'terminal_close_failed' }
      ])
      else if (outcome === 'uncertain') assert.equal(log.cause_code, 'terminal_close_failed')
      else assert.equal(log.code, 'orca_command_failed')
      assert.equal(worker.logs.join('\n').includes('texto-privado-123'), false)
    })
  })
}

test('process logs the Orca code and request id of a failed reply and nothing free-form', async () => {
  await withResponseTransport('process', async (env, worker) => {
    await worker.request('pendientes')
    writeFileSync(join(env.root, 'bin/orca'), '#!/bin/sh\nprintf \'%s\\n\' \'{"id":"req_abc-1","ok":false,"error":{"code":"message_not_found","message":"texto-libre-de-orca","data":{"effectsApplied":false}}}\'\nexit 1\n')
    await assert.rejects(() => worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'texto-privado-123'
    }), { code: 'action_failed' })
    const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
    assert.deepEqual([log.outcome, log.code, log.cause_code, log.orca_request_id],
      ['error', 'orca_command_failed', 'message_not_found', 'req_abc-1'])
    assert.doesNotMatch(worker.logs.join('\n'), /texto-libre-de-orca|texto-privado-123/)
  })
})

for (const stderr of ['{"orca_code":"texto libre","orca_request_id":{"id":"req_1"}}', 'Traceback: texto libre']) {
  test('process drops a responder stderr line without safe ids: ' + stderr, async () => {
    await withResponseTransport('process', async (env, worker) => {
      await worker.request('pendientes')
      responsePython(env, "echo '" + stderr + "' >&2; exit 1")
      await assert.rejects(() => worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
      }), { code: 'action_failed' })
      const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
      assert.equal(log.code, 'orca_command_failed')
      assert.ok(!('cause_code' in log) && !('orca_request_id' in log))
      assert.doesNotMatch(worker.logs.join('\n'), /texto libre/)
    })
  })
}

for (const closeFails of [false, true]) {
  test('process tells the owner the asking tab is gone' + (closeFails ? ' even when terminal close fails' : ''), async () => {
    await withResponseTransport('process', async (env, worker) => {
      await worker.request('pendientes')
      if (closeFails) env.failSendClose()
      responsePython(env, 'echo \'{"code":"tab_gone_without_run","orca_code":"terminal_not_found","detail":"texto-de-stderr"}\' >&2; exit 1')
      await assert.rejects(() => worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
      }), { code: 'action_failed', message: 'La pestaña que preguntó ya no existe. Pedile al supervisor que retome ese trabajo y repita la pregunta.' })
      const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
      assert.deepEqual([log.outcome, log.code, log.cause_code], ['error', 'tab_gone_without_run', 'terminal_not_found'])
      assert.doesNotMatch(worker.logs.join('\n'), /texto-de-stderr/)
    })
  })
}

test('process says the question was already closed and logs that code', async () => {
  await withResponseTransport('process', async (env, worker) => {
    await worker.request('pendientes')
    responsePython(env, 'echo \'{"code":"question_closed","orca_code":"terminal_not_found"}\' >&2; exit 1')
    await assert.rejects(() => worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
    }), { code: 'action_failed', message: 'La pregunta ya está respondida, anulada o reemplazada; no se envió nada.' })
    const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
    assert.deepEqual([log.outcome, log.code, log.cause_code], ['error', 'question_closed', 'terminal_not_found'])
  })
})

test('process reports a parked answer as waiting and logs the Orca code', async () => {
  await withResponseTransport('process', async (env, worker) => {
    await worker.request('pendientes')
    responsePython(env, 'echo \'{"reply_id":"msg_sent","canal":"panel","recorded":true,"en_espera":"recipient_delivery_held"}\'; exit 0')
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
    }), { ok: true, waiting: true })
    const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
    assert.deepEqual([log.outcome, log.code, log.warnings[0]],
      ['success', 'sent', { level: 'warn', operation: 'orca orchestration', code: 'recipient_delivery_held' }])
  })
})

test('process refuses an already answered question without a reply or terminal', async () => {
  await withResponseTransport('process', async (env, worker) => {
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha, questions: [], conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: ['previa'], origin: 'tab' } }
    }))
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'nueva'
    }), { ok: false, answered: true,
      message: 'Ya la habías respondido en su pestaña: «previa». No hacía falta responder de nuevo; tu respuesta de ahora no se envió.' })
    assert.deepEqual(env.readCommands(), [])
    assert.equal(env.host.callsOf('terminal.create').length, 0)
  })
})

test('process timeout during envio is uncertain without terminal fallback', async () => {
  await withResponseTransport('process', async (env, worker) => {
    await worker.request('pendientes')
    const terminalCount = env.host.callsOf('terminal.create').length
    responsePython(env, 'if [ -z "$ORCA_USER_DATA_PATH" ]; then exit 3; fi; /usr/bin/python3 "$@"; exec /usr/bin/sleep 60')
    const result = await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
    })
    assert.equal(result.ok, false)
    assert.ok('uncertain' in result && result.uncertain)
    assert.equal(env.host.callsOf('terminal.create').length, terminalCount + 1)
    assert.equal(env.readCommands().filter(args => args[1] === 'reply').length, 1)
    const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
    assert.equal(log.cause_code, 'process_timeout')
    assert.ok(log.duration_ms >= 23_000)
  })
})

for (const transport of ['process', 'terminal'] as const) {
  test(transport + ' treats responder exit 3 as uncertain', async () => {
    await withResponseTransport(transport, async (env, worker) => {
      responsePython(env, 'exit 3')
      const result = await worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
      })
      assert.equal(result.ok, false)
      assert.ok('uncertain' in result && result.uncertain)
    })
  })
}

for (const [label, command] of [
  ['signal', 'kill -TERM $$'],
  ['unexpected exit', 'exit 42'],
  ['unreadable receipt', 'printf invalid; exit 0'],
  ['free text as waiting code', 'echo \'{"reply_id":null,"canal":"panel","recorded":false,"en_espera":"texto libre"}\'; exit 0']
]) {
  test('process handles ' + label + ' as uncertain without retrying', async () => {
    await withResponseTransport('process', async (env, worker) => {
      responsePython(env, command)
      const result = await worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
      })
      assert.ok(!result.ok && 'uncertain' in result && result.uncertain)
      assertProcessTerminal(env)
    })
  })
}

test('CLI detection requires an executable file in the shim directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-cli-'))
  try {
    const directory = join(root, 'linux-orca-cli-shim')
    const env = { ORCA_USER_DATA_PATH: root }
    assert.equal(fuentes.orcaCliDirectory({}), null)
    assert.equal(fuentes.orcaCliDirectory(env), null)
    mkdirSync(directory)
    const cli = join(directory, 'orca')
    mkdirSync(cli)
    assert.equal(fuentes.orcaCliDirectory(env), null)
    rmSync(cli, { recursive: true })
    writeFileSync(cli, '#!/bin/sh\n', { mode: 0o644 })
    assert.equal(fuentes.orcaCliDirectory(env), null)
    chmodSync(cli, 0o755)
    assert.equal(fuentes.orcaCliDirectory(env), directory)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('without CLI directory uses the two temporary terminals and logs transport and duration', async () => {
  await withResponseTransport('terminal', async (env, worker) => {
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta'
    }), { ok: true })
    assert.deepEqual(env.host.callsOf('terminal.create').map(call => call.title),
      ['Supervisar · lectura', 'Supervisar · respuesta'])
    const log = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.responder')
    assert.equal(log.transport, 'terminal')
    assert.ok(Number.isFinite(log.duration_ms) && log.duration_ms >= 0)
  })
})

test('reply reports success when delivery is confirmed but terminal cleanup fails', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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

test('responder rereads estado and rejects closed questions without running commands', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].questions.length, 1)

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'conflict' && /no está abierta/i.test(err.message)
    )
    assert.deepEqual(env.readCommands(), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const { label, detail, message, code } of [
  {
    label: 'supervisor reply', detail: { reason: 'answered', answers: ['a) respuesta del supervisor'], origin: 'supervisor' },
    message: 'Ya tenía respuesta, por otro canal o de un envío anterior: «a) respuesta del supervisor». No hacía falta responder de nuevo; tu respuesta de ahora no se envió.', code: 'already_closed'
  },
  {
    label: 'tab decision', detail: { reason: 'answered', answers: ['b) decisión de la pestaña'], origin: 'tab' },
    message: 'Ya la habías respondido en su pestaña: «b) decisión de la pestaña». No hacía falta responder de nuevo; tu respuesta de ahora no se envió.', code: 'already_closed'
  },
  {
    label: 'other reply', detail: { reason: 'answered', answers: ['otro texto'], origin: 'other' },
    message: 'Ya tenía respuesta, por otro canal o de un envío anterior: «otro texto». No hacía falta responder de nuevo; tu respuesta de ahora no se envió.', code: 'already_closed'
  },
  {
    label: 'multiple responses', detail: { reason: 'answered', answers: ['respuesta uno', 'respuesta dos'] },
    message: 'Ya tiene respuestas en conflicto: «respuesta uno», «respuesta dos». La tuya no se envió.', code: 'already_closed'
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
    label: 'replaced question', detail: { reason: 'replaced', answers: [] },
    message: 'Otra pregunta reemplazó a esta y quedó sin respuesta. La tuya no se envió.', code: 'already_closed'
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
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
        ...fixture.alpha,
        questions: [],
        conflicts: [],
        closed_questions: { msg_alpha: detail }
      }))
      const body = 'mi respuesta sin enviar'
      const request = () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body })
      if (detail.reason === 'answered' && detail.answers.length === 1) {
        assert.deepEqual(await request(), { ok: false, answered: true, message })
      } else {
        await assert.rejects(request, { code: 'conflict', message })
      }
      assert.deepEqual(env.readCommands(), [])
      const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.responder')
      assert.equal(events.length, 1)
      assert.deepEqual(Object.keys(events[0]).sort(), ['action', 'code', 'duration_ms', 'event', 'id', 'msg_id', 'operation', 'outcome', 'transport'])
      assert.equal(events[0].code, code)
      assert.equal(events[0].outcome, 'rejected')
      const logs = worker.logs.join('\n')
      for (const answer of [body, ...detail.answers]) {
        assert.equal(logs.includes(answer), false)
      }
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('responder explains that an already answered question did not need resolving', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha, questions: [], conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: ['registered'], origin: 'tab' } }
    }))
    assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' }), {
      ok: false, answered: true, message: 'Ya la habías respondido en su pestaña: «registered». No hacía falta sacarla.'
    })
    assert.deepEqual(env.readCommands(), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder rejects a single closed answer with missing or invalid origin', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    for (const origin of [undefined, 'unknown']) {
      writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
        ...fixture.alpha, questions: [], conflicts: [],
        closed_questions: { msg_alpha: { reason: 'answered', answers: ['registered'], origin } }
      }))
      await assert.rejects(() => worker.request('responder', {
        project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'new'
      }), /informe inválido/)
    }
    assert.deepEqual(env.readCommands(), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder reply sends reply, posts pendientes.changed, and hides msg_id even if estado still returns it', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    const postsBefore = worker.posts.length
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
    assert.deepEqual(res, { ok: true })
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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
      logs.map(entry => ({
        msg_id: entry.msg_id, action: entry.action, outcome: entry.outcome, code: entry.code, operation: entry.operation,
        ...(entry.definitive !== undefined ? { definitive: entry.definitive } : {})
      })),
      [
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'error', code: 'invalid_body', operation: 'validar respuesta' },
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'error', code: 'orca_command_failed', operation: 'orca orchestration reply', definitive: false },
        { msg_id: 'msg_alpha', action: 'reply', outcome: 'success', code: 'sent', operation: 'orca orchestration reply', definitive: false }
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
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-focus-state-'))
  const worker = await mountStarted(isolatedWorker(stateDir), { host })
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
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('responder passes --help body safely so orca CLI does not print help and exit 0 without sending', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: '--help' })
    assert.deepEqual(res, { ok: true })
    const [argv] = env.readCommands()
    assert.ok(argv, 'expected an orca command to be executed')
    assert.deepEqual(argv, ['orchestration', 'reply', '--id', 'msg_alpha', '--body=--help', '--json', '--full'])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder updates the status bar count immediately and hides it at zero', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, conflicts: [] }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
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


const alphaQuestion = fixture.alpha.questions[0]
const home = { id: 'home', home: true, homeOf: 'owner', closed: false, lastActivityAt: 0 }
const chatList = (id: string) => ({ result: { chats: [{ ...home, id }] } })
type ItemEventFixture = {
  id: string
  kind: string
  actor: { kind: string }
  data: {
    title?: string
    description?: string
    ask?: { questions: { prompt: string; options: { label: string }[] }[] }
    text?: string
    answers?: string
    images?: { name: string; path: string; bytes: number }[]
  }
}
const mockItem = (question = alphaQuestion, chat = 'home', number = 9, choice?: string, status = 'needs_you', project = 'alpha') => {
  const brief = botBrief(question, project)
  const events: ItemEventFixture[] = [
    { id: 'e1', kind: 'made', actor: { kind: 'bot' }, data: { title: brief.ask, description: brief.description } },
    { id: 'e2', kind: 'commented', actor: { kind: 'bot' },
      data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } }
  ]
  if (choice !== undefined) {
    events.push({ id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { text: choice, answers: 'e2' } })
  }
  return { item: { number, chat: { id: chat }, status, description: brief.description }, events }
}
const page = (...items: { item: unknown }[]) => ({ result: { items: items.map(row => row.item) } })
const sendOk = { result: {} }
const commands = (env: ReturnType<typeof setupPanelEnv>, part: string) =>
  env.botCalls().filter(call => call.args.includes(part))

for (const blocked of ['initial read', 'refresh', 'refresh failure', 'retry refresh', 'storage.set', 'storage.set failure'] as const) {
  test(`bot bounds the wait with ${blocked} blocked`, { timeout: 4000 }, async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-bot-wait-'))
    writeFileSync(join(stateDir, 'canal'), 'bot\n')
    const firstRead = Promise.withResolvers<void>()
    const blockedWork = Promise.withResolvers<void>()
    const workStarted = Promise.withResolvers<void>()
    const isRetry = blocked === 'retry refresh'
    const slowRefresh = blocked === 'refresh' || blocked === 'refresh failure' || isRetry
    const slowStorage = blocked === 'storage.set' || blocked === 'storage.set failure'
    let reads = 0
    const host = mockHost({ capabilities, results: {
      'project.list': { projects: [], truncated: false },
      'workspace.list': { workspaces: [], truncated: false }
    } })
    const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
      ...orca,
      host: { ...orca.host, async call(method, params, options) {
        // Keep the gates outside mockHost, which drains its calls before returning a panel reply.
        if (method === 'project.list') {
          if (++reads === 1 && !slowStorage) await firstRead.promise
          if (reads === 2 && slowRefresh) {
            workStarted.resolve()
            await blockedWork.promise
            if (blocked === 'refresh failure') throw new Error('private refresh failure')
          }
        } else if (method === 'storage.set' && slowStorage) {
          workStarted.resolve()
          await blockedWork.promise
          if (blocked === 'storage.set failure') {
            throw Object.assign(new Error('private storage failure'), { code: 'unavailable' })
          }
        }
        return orca.host.call(method, params, options)
      } }
    }, undefined, stateDir) }, { host })
    if (slowStorage) await readAfterBotRefresh(worker)
    const initial = slowStorage ? undefined : worker.request('pendientes')
    let response: unknown
    const request = worker.request('bot', isRetry ? { retry: 'msg_alpha' } : { newChat: true }).then(
      status => { response = status }, error => { response = error })
    const flush = () => new Promise<void>(resolve => setImmediate(resolve))
    try {
      await flush()
      if (slowRefresh) {
        assert.equal(host.data().storage['bot:restart'], undefined)
        mock.timers.tick(11_999)
        firstRead.resolve()
        await initial
      }
      if (blocked !== 'initial read') await workStarted.promise
      mock.timers.tick(slowRefresh ? 8_000 : blocked === 'initial read' ? 11_999 : 19_999)
      await flush()
      assert.equal(response, undefined)
      mock.timers.tick(1)
      await flush()
      if (slowRefresh) {
        assert.deepEqual(response, { pending: [], stale: [] })
        assert.equal(host.data().storage['bot:restart'], isRetry ? undefined : 'manual')
        blockedWork.resolve()
        if (blocked === 'refresh failure') await assert.rejects(() => worker.request('pendientes'))
        else {
          await worker.request('pendientes')
          await waitForBotRefresh(worker)
        }
        assert.equal(reads, 2)
      } else {
        assert.ok(response instanceof Error, `the panel must return an error while ${blocked} is blocked`)
        assert.equal(response.code, blocked === 'initial read' ? 'conflict' : 'timeout')
        assert.equal(response.message, blocked === 'initial read'
          ? 'El plugin está leyendo; probá de nuevo en unos segundos.'
          : 'El plugin aún no pudo confirmar el cambio del bot.')
        assert.equal(host.data().storage['bot:restart'], undefined)
        if (blocked === 'initial read') {
          firstRead.resolve()
          await initial
          await waitForBotRefresh(worker)
          assert.equal(host.data().storage['bot:restart'], undefined)
          assert.equal(reads, 1)
        } else {
          blockedWork.resolve()
          await flush()
          if (blocked === 'storage.set failure') {
            assert.equal(reads, 1)
            assert.equal(host.data().storage['bot:restart'], undefined)
          } else {
            await waitForBotRefresh(worker)
            assert.equal(reads, 2)
            assert.equal(host.data().storage['bot:restart'], 'manual')
          }
        }
      }
      const events = worker.logs.map(line => JSON.parse(line))
      const panelEvents = events.filter(row => row.event === 'panel.bot')
      assert.deepEqual(panelEvents.map(row => row.outcome), [slowRefresh ? 'degraded' : slowStorage ? 'error' : 'busy'])
      const correlated = events.filter(row => row.id === panelEvents[0].id)
      if (blocked === 'refresh failure') {
        assert.deepEqual(correlated.map(({ event, outcome }) => ({ event, outcome })), [
          { event: 'panel.bot', outcome: 'degraded' }, { event: 'panel.refresh', outcome: 'error' }
        ])
        assert.equal(worker.logs.some(line => line.includes('private refresh failure')), false)
      } else if (slowRefresh) {
        assert.deepEqual(correlated.map(row => row.event), ['panel.bot', 'panel.refresh', 'vigia.refresh', 'bot.refresh'])
      }
      if (blocked === 'initial read') assert.equal(panelEvents[0].code, 'bot_read_busy')
      if (blocked === 'storage.set failure') {
        assert.deepEqual(correlated.map(({ event, code }) => ({ event, code })), [
          { event: 'panel.bot', code: 'bot_save_pending' }, { event: 'bot.storage', code: 'unavailable' }
        ])
        assert.equal(worker.logs.some(line => line.includes('private storage failure')), false)
      }
    } finally {
      firstRead.resolve()
      blockedWork.resolve()
      await Promise.allSettled([initial, request])
      await worker.deactivate()
      mock.timers.reset()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
}

test('a retry after a bot save timeout cannot start a second pending restart', { timeout: 4000 }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  let holdRead = false
  let writes = 0
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [], truncated: false },
    'workspace.list': { workspaces: [], truncated: false }
  } })
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-bot-timeout-'))
  writeFileSync(join(stateDir, 'canal'), 'bot\n')
  const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      if (method === 'project.list' && holdRead) {
        reading.resolve()
        await releaseRead.promise
      }
      if (method === 'storage.set' && params && 'key' in params && params.key === 'bot:restart') {
        writes++
        writing.resolve()
        await release.promise
      }
      return orca.host.call(method, params, options)
    } }
  }, undefined, stateDir) }, { host })
  let retry: Promise<unknown> | undefined
  let retryDuringRead: Promise<unknown> | undefined
  let concurrentRead: Promise<unknown> | undefined
  try {
    await readAfterBotRefresh(worker)
    const request = assert.rejects(() => worker.request('bot', { newChat: true }), { code: 'timeout' })
    await writing.promise
    mock.timers.tick(20_000)
    await request
    let retryResponse: unknown
    retry = worker.request('bot', { newChat: true }).then(
      status => { retryResponse = status }, error => { retryResponse = error })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(writes, 1, 'a timed-out save must still block the retry')
    assert.match(String(retryResponse), /todavía está guardando/)

    holdRead = true
    now = 60_001
    concurrentRead = worker.request('pendientes')
    await reading.promise
    retryDuringRead = worker.request('bot', { newChat: true }).then(
      status => { retryResponse = status }, error => { retryResponse = error })
    retryResponse = undefined
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.match(String(retryResponse), /todavía está guardando/, 'a concurrent read must not defer the busy reply')
    assert.deepEqual(worker.logs.map(line => JSON.parse(line)).filter(row => row.event === 'panel.bot')
      .map(({ outcome, code }) => ({ outcome, code })), [
      { outcome: 'error', code: 'bot_save_pending' }, { outcome: 'busy', code: 'bot_save_busy' },
      { outcome: 'busy', code: 'bot_save_busy' }
    ])
    releaseRead.resolve()
    await concurrentRead
    release.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    await waitForBotRefresh(worker)
    assert.equal(host.data().storage['bot:restart'], 'manual')
    assert.equal(writes, 1)
  } finally {
    release.resolve()
    releaseRead.resolve()
    await Promise.allSettled([retry, retryDuringRead, concurrentRead])
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('bot logs each panel outcome once with the id of the refresh it starts and rejects away', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-bot-logs-'))
  writeFileSync(join(stateDir, 'canal'), 'bot\n')
  let failProjectList = false
  const host = mockHost({ capabilities, results: {
    'project.list': () => {
      if (failProjectList) throw new Error('fixture: project list unavailable')
      return { projects: [], truncated: false }
    },
    'workspace.list': { workspaces: [], truncated: false }
  } })
  const worker = await mountStarted(isolatedWorker(stateDir), { host })
  try {
    await worker.request('bot')
    await worker.request('bot', { newChat: true })
    await assert.rejects(() => worker.request('bot', { away: true } as unknown as { newChat?: true }), { code: 'invalid_params' })
    await assert.rejects(() => worker.request('bot', { unexpected: 'private input' } as unknown as { newChat?: true }), { code: 'invalid_params' })
    failProjectList = true
    assert.deepEqual(await worker.request('bot', { newChat: true }), { pending: [], stale: [] })
    assert.equal(host.data().storage['bot:restart'], 'manual')

    const events = worker.logs.map(line => JSON.parse(line))
    const requests = events.filter(row => row.event === 'panel.bot')
    assert.deepEqual(requests.map(row => row.outcome), ['success', 'success', 'error', 'error', 'degraded'])
    assert.equal(new Set(requests.map(row => row.id)).size, requests.length)
    assert.deepEqual(requests.map(request => events.filter(row => row.id === request.id).map(row => row.event)), [
      ['panel.bot'], ['panel.refresh', 'vigia.refresh', 'bot.refresh', 'panel.bot'], ['panel.bot'], ['panel.bot'], ['panel.refresh', 'panel.bot']
    ])
    assert.equal(requests[2].code, 'invalid_input')
    assert.equal(requests[3].code, 'invalid_input')
    assert.equal(requests[4].operation, 'actualizar estado del bot')
    assert.equal(requests[4].code, 'refresh_failed')
    assert.equal(requests[4].timeout_ms, undefined)
    const refresh = events.find(row => row.event === 'panel.refresh' && row.id === requests[4].id)
    assert.equal(refresh.outcome, 'error')
    assert.equal(refresh.code, 'snapshot_failed')
    assert.equal(worker.logs.some(line => line.includes('private input')), false)
    assert.equal(worker.logs.some(line => line.includes('fixture: project list unavailable')), false)
  } finally {
    await worker.deactivate()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('a saved bot change is degraded when shutdown prevents refresh', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-bot-stop-'))
  writeFileSync(join(stateDir, 'canal'), 'bot\n')
  const saving = Promise.withResolvers<void>()
  const releaseSave = Promise.withResolvers<void>()
  const host = mockHost({ capabilities, results: {
    'project.list': { projects: [], truncated: false },
    'workspace.list': { workspaces: [], truncated: false }
  } })
  const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      if (method === 'storage.set') {
        saving.resolve()
        await releaseSave.promise
      }
      return orca.host.call(method, params, options)
    } }
  }, undefined, stateDir) }, { host })
  const request = worker.request('bot', { newChat: true })
  try {
    await saving.promise
    await main.deactivate()
    releaseSave.resolve()
    assert.deepEqual(await request, { pending: [], stale: [] })
    assert.equal(host.data().storage['bot:restart'], 'manual')
    const events = worker.logs.map(line => JSON.parse(line))
    const panel = events.findLast(row => row.event === 'panel.bot')
    assert.equal(events.some(row => row.event === 'panel.refresh' && row.id === panel.id), false)
    assert.equal(panel.outcome, 'degraded')
    assert.equal(panel.code, 'worker_stopped')
    assert.equal(panel.timeout_ms, undefined)
  } finally {
    releaseSave.resolve()
    await Promise.allSettled([request])
    await worker.deactivate()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('forwards open questions only when canal is bot, ignores panel/telegram/invalid, and reconciles done items after restart', async () => {
  const env = setupPanelEnv(undefined, false, true, { canal: null })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'done')
  env.botResponses({ 'page:': page(), chats: chatList('home'), 'new-chat': sendOk, send: sendOk })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual(activeChannels((await readAfterBotRefresh(worker)).channels), ['panel'])
    assert.equal(commands(env, 'handoff').length, 0)

    for (const content of ['panel\n', 'telegram\n', 'bot', 'bot\r\n', 'otro\n', '']) {
      env.setCanal(content)
      const view = await (async () => { await refreshBotCycle(worker); return worker.request('pendientes') })()
      assert.equal(commands(env, 'handoff').length, 0, JSON.stringify(content))
      if (content === 'panel\n') assert.deepEqual(activeChannels(view.channels), ['panel'])
      else if (content === 'telegram\n') {
        assert.deepEqual(activeChannels(view.channels), ['telegram'])
        assert.equal(view.channels?.entrega.telegram, 'no')
      } else assert.equal(view.channels?.kind, 'invalid')
    }

    env.setCanal('bot\n')
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    const [handoff] = commands(env, 'handoff')
    assert.deepEqual(handoff.args, ['orchestration', 'send', '--to', 'bot:Supervisor', '--type', 'handoff',
      '--chat', 'home', '--subject', 'msg_alpha', '--body-file', '-', '--json'])
    assert.ok(handoff.body?.includes('a) CSV'))
    assert.ok(handoff.body?.includes('b) JSON'))
    assert.equal(handoff.body?.includes('intent/importar/plan.md'), false)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.forward"') && log.includes('"trigger":"canal"')))
    await worker.deactivate()

    env.botResponses({ 'page:': page(item), 'item:9': { result: item }, send: sendOk })
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    const updated = await readAfterBotRefresh(worker)
    assert.deepEqual(activeChannels(updated.channels), ['bot'])
    assert.equal(updated.projects[0].questions.length, 0)
    assert.equal(env.readCommands().filter(args => args.includes('reply')).length, 1)
    assert.ok(env.readCommands()[0].includes('b) JSON'))
    assert.equal(commands(env, 'handoff').length, 1)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.answer"') && log.includes('"outcome":"success"')))
    assert.ok(worker.logs.every(log => !log.includes('b) JSON')))
    assert.equal(worker.logs.some(log => log.includes('panel.responder')), false)
    sourceState(env, { ...fixture.alpha, questions: [], conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: ['b) JSON'], origin: 'other' } } })
    const before = env.readCommands()
    assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }), {
      ok: false, answered: true,
      message: 'Ya tenía respuesta, por otro canal o de un envío anterior: «b) JSON». No hacía falta responder de nuevo; tu respuesta de ahora no se envió.'
    })
    assert.deepEqual(env.readCommands(), before)
    assert.ok(worker.logs.every(log => !log.includes('b) JSON') && !log.includes('a) CSV')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('fresh worker hides free-text replies from panel and bot without discarding the preflight row', async () => {
  const env = setupPanelEnv(undefined, false, true)
  const free = { ...alphaQuestion, free_text: 'Consultalo mañana' }
  sourceState(env, { ...fixture.alpha, questions: [free], conflicts: [] })
  env.botResponses({ 'page:': page(), chats: chatList('home'), 'new-chat': sendOk, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(view.projects[0].questions, [])
    assert.equal(commands(env, 'handoff').length, 0)
    assert.equal((await worker.request('responder', { project: 'alpha', msg_id: free.msg_id, action: 'resuelta' })).ok, true)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('Home failure is visible, creates no sent mark and recovers at the following read', async () => {
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses({ 'page:': page(), chats: { error: 'not_found' } })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending,
      [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(env.host.data().storage['bot:sent:msg_alpha'], undefined)
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.refresh"') && log.includes('"operation":"orca bot chats"')))
    await worker.deactivate()

    env.botResponses({ 'page:': page(), chats: chatList('home'), 'new-chat': sendOk, send: sendOk })
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [])
    assert.equal(commands(env, 'handoff').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})


const hour = 3_600_000
const betaQuestion = fixture.beta.questions[0]
const markFor = (question = alphaQuestion, options: {
  project?: string; chatId?: string; at?: number; item?: number; state?: string; answer?: string;
  closedAt?: number; choiceEventId?: string; reason?: string; noted?: boolean; tab?: string
} = {}) => {
  const { body: _body, ...publication } = botBrief(question, options.project ?? 'alpha')
  const { tab: givenTab, ...rest } = options
  const tab = 'tab' in options ? givenTab : question.terminal ?? undefined
  return { msgId: question.msg_id, project: 'alpha', chatId: 'home', trigger: 'umbral', at: Date.now(),
    state: 'enviado', publication, ...(tab !== undefined && { tab }), ...rest }
}
const key = 'bot:sent:msg_alpha'
const openHome = { 'page:': page(), chats: chatList('home'), 'new-chat': sendOk, send: sendOk }
const sourceState = (env: ReturnType<typeof setupPanelEnv>, report: unknown, project = 'alpha') =>
  writeFileSync(join(env.root, project, 'estado.json'), JSON.stringify(report))
const closedAlpha = {
  ...fixture.alpha, questions: [], closed_questions: { msg_alpha: { reason: 'answered', answers: ['a) CSV'], origin: 'other' } }
}

test('with open questions under panel, 60s polling forwards once after switching to bot and never resends on return', async () => {
  const env = setupPanelEnv(undefined, false, true, { canal: null })
  const origin = Date.now()
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, created_at: new Date(origin).toISOString() }] })
  env.botResponses(openHome)
  const clock = mock.method(performance, 'now', () => Date.now() - origin)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    mock.timers.tick(5_000)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 0)

    env.setCanal('bot\n')
    mock.timers.tick(59_999)
    assert.equal(env.host.callsOf('project.list').length, 1)
    mock.timers.tick(1)
    assert.equal(env.host.callsOf('project.list').length, 2)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal((env.host.data().storage[key] as { trigger: string }).trigger, 'canal')

    env.setCanal('telegram\n')
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)

    env.setCanal('bot\n')
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

test('A7: with the bot chosen and no open Home, the channel status says the bot is not delivering until Home returns', async () => {
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses({ 'page:': page(), chats: { error: 'not_found' } })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const unverified = await readAfterBotRefresh(worker)
    assert.deepEqual(activeChannels(unverified.channels), ['bot'])
    assert.equal(unverified.channels?.entrega.bot, 'sin verificar')

    env.botResponses({ 'page:': page(), chats: { result: { chats: [] } } })
    await refreshBotCycle(worker)
    const unavailable = await worker.request('pendientes')
    assert.deepEqual(activeChannels(unavailable.channels), ['bot'])
    assert.equal(unavailable.channels?.entrega.bot, 'no')
    await worker.deactivate()

    env.botResponses({ 'page:': page(), chats: chatList('home'), 'new-chat': sendOk, send: sendOk })
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    const recovered = await readAfterBotRefresh(worker)
    assert.deepEqual(activeChannels(recovered.channels), ['bot'])
    assert.equal(recovered.channels?.entrega.bot, 'si')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('two questions share the re-read Home and choices from distinct projects return to their own threads', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true })
  env.botResponses({ ...openHome, 'after-restart': chatList('fresh') })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args.slice(6, 10)),
      [['--chat', 'fresh', '--subject', 'msg_alpha'], ['--chat', 'fresh', '--subject', 'msg_beta']])
    assert.equal((env.host.data().storage[key] as { chatId: string }).chatId, 'fresh')
    await worker.deactivate()
    const first = mockItem(alphaQuestion, 'fresh', 9)
    const second = mockItem(betaQuestion, 'fresh', 10, '  El lunes  ', 'done', 'beta')
    env.botResponses({ 'page:': page(first, second), 'item:9': { result: first }, 'item:10': { result: second } })
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    await readAfterBotRefresh(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_beta', '--body', 'El lunes', '--json', '--full']])
    const chosen = mockItem(alphaQuestion, 'fresh', 9, 'a) CSV')
    // A comment and a later correction cannot supersede the first linked owner answer.
    chosen.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'b) JSON', answers: 'e2' } })
    env.botResponses({ 'item:9': { result: chosen }, 'item:10': { result: second } })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands().map(args => args.slice(3)), [
      ['msg_beta', '--body', 'El lunes', '--json', '--full'], ['msg_alpha', '--body', 'a) CSV', '--json', '--full']
    ])
    assert.equal(commands(env, '--item').length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('T1: a canal switch to telegram after the first send stops the loop before the second question', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: { 'bot:chat': { id: 'home', count: 0 } } })
  env.botResponses(openHome)
  env.beforeBot(command => { if (command.includes('orca orchestration send')) env.setCanal('telegram\n') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args[9]), ['msg_alpha'])
    assert.ok(env.host.data().storage['bot:sent:msg_alpha'])
    assert.equal(env.host.data().storage['bot:sent:msg_beta'], undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('rotation at 12 preserves answers for the previous Home and waits for an in-flight item', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    'bot:chat': { id: 'home', count: 12 }, [key]: markFor()
  } })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
    env.botResponses({ ...openHome, 'after-restart': chatList('fresh'), 'page:': page(item), 'item:9': { result: item } })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(commands(env, 'handoff')[0].args[7], 'fresh')
    assert.equal(env.readCommands()[0][3], 'msg_alpha')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('adopts a foreign Home and exposes an expired handoff without resending it', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    'bot:chat': { id: 'home', count: 12 }, [key]: markFor(alphaQuestion, { at: Date.now() - hour })
  } })
  env.botResponses({ ...openHome, chats: chatList('foreign') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(commands(env, 'new-chat').length, 0)
    const [forward] = commands(env, 'handoff')
    assert.deepEqual(forward.args.slice(6, 10), ['--chat', 'foreign', '--subject', 'msg_beta'])
    assert.deepEqual(env.host.data().storage['bot:chat'], { id: 'foreign', count: 1 })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a manual restart bypasses active Home and a failed restart sends to the re-read Home', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 1 } } })
  env.botResponses({ ...openHome, chats: { result: { chats: [{ ...home, lastActivityAt: Date.now() }] } },
    'new-chat': { error: 'failed' }, 'after-restart': chatList('re-read') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('bot', { newChat: true })
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, 'chats').length, 2)
    assert.equal(commands(env, 'handoff')[0].args[7], 're-read')
    assert.equal((env.host.data().storage[key] as { chatId: string }).chatId, 're-read')
    assert.equal(env.host.data().storage['bot:restart'], 'manual')
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.chat"') && log.includes('"outcome":"restart_failed"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('manual retry validates msg_id and reconciles open items and the marked chat before sending to the current Home', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { state: 'enviando' }) } })
  env.botResponses({ ...openHome, chats: chatList('current'), 'after-restart': chatList('current') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(commands(env, 'handoff').length, 0)
    await assert.rejects(() => worker.request('bot', { retry: 'invalid' }),
      error => error instanceof Error && 'code' in error && error.code === 'invalid_params')
    assert.deepEqual((await worker.request('bot', { retry: 'msg_alpha' })).pending, [])
    const lists = env.botCalls().filter(call => call.args.includes('list'))
    const global = lists.filter(call => !call.args.includes('--chat'))
    assert.ok(global.length > 0 && global.every(call => !call.args.includes('--all')))
    assert.ok(lists.some(call => call.args.includes('--all') && call.args[call.args.indexOf('--chat') + 1] === 'home'))
    assert.equal((env.host.data().storage[key] as { chatId: string }).chatId, 'current')
    assert.deepEqual(commands(env, 'handoff')[0].args.slice(6, 10), ['--chat', 'current', '--subject', 'msg_alpha'])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('interrupted reply reconciles answered estado and never repeats an unconfirmed open response', async () => {
  for (const closed of [false, true]) {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, {
      item: 9, answer: 'respondiendo', choiceEventId: 'e3'
    }) } })
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
    env.botResponses({ 'item:9': { result: item }, send: sendOk })
    if (closed) sourceState(env, closedAlpha)
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, closed ? []
        : [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
      assert.equal((env.host.data().storage[key] as { answer: string }).answer,
        closed ? 'respondida' : 'respuesta_sin_confirmar')
      assert.equal(env.readCommands().length, 0)
      assert.equal(commands(env, 'handoff').length, closed ? 0 : 1)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('an incomplete item page or unreadable project causes no effects and a later read processes the choice once', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: { [key]: markFor() } })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'done')
  env.botResponses({ ...openHome, 'page:': { result: { items: [], nextCursor: 'broken' } },
    'page:broken': { error: 'failed' }, 'item:9': { result: item } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    const initial = env.host.data().storage[key]
    sourceState(env, { ...fixture.alpha, questions: 1 })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 0)
    assert.deepEqual(env.host.data().storage[key], initial)
    sourceState(env, fixture.alpha)
    env.botResponses({ ...openHome, 'page:': page(item), 'item:9': { result: item } })
    await refreshBotCycle(worker)
    env.botResponses({ 'page:': page(item), 'item:9': { result: item }, 'item:10': { error: 'not_found' } })
    await refreshBotCycle(worker)
    assert.equal(env.readCommands().filter(args => args.includes('msg_alpha')).length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a PC answer followed by an app choice gets one closure note and an expired mark is removed', async () => {
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'done')
  for (const elapsed of [hour, 25 * hour]) {
    const origin = Date.now()
    mock.timers.enable({ apis: ['Date'], now: origin })
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, {
      item: 9, closedAt: origin - elapsed, reason: 'respondida'
    }) } })
    sourceState(env, closedAlpha)
    env.botResponses({ 'page:': page(item), 'item:9': { result: item }, send: sendOk })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      await refreshBotCycle(worker)
      const notes = commands(env, '--item')
      assert.equal(notes.length, elapsed === hour ? 1 : 0)
      if (notes.length) {
        assert.match(notes[0].body ?? '', /Esta pregunta ya se contestó desde otro lado./)
        assert.ok(env.host.data().storage[key], 'mark stays 7 days after the item closes to watch comments')
        mock.timers.tick(7 * 24 * hour)
        await refreshBotCycle(worker)
      }
      assert.equal(env.host.data().storage[key], undefined)
      assert.equal(env.readCommands().length, 0)
    } finally {
      await worker.deactivate()
      mock.timers.reset()
      env.cleanup()
    }
  }
})

test('links the first valid publication on retry and never relays a rewritten item to an identical question', async () => {
  const second = { ...alphaQuestion, msg_id: 'msg_second' }
  const valid = mockItem(alphaQuestion, 'home', 10, 'b) JSON')
  const invalid = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  invalid.events[0].data.description = botBrief(second, 'alpha').description
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { state: 'envio_sin_confirmar' }) } })
  env.botResponses({ ...openHome, 'page:': page(invalid, valid), 'item:9': { result: invalid }, 'item:10': { result: valid } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('bot', { retry: 'msg_alpha' })
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
    assert.equal(commands(env, 'handoff').length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  for (const edited of [false, true]) {
    const other = setupPanelEnv(undefined, false, true, { storage: {
      [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida', choiceEventId: 'e3' }),
      'bot:sent:msg_second': markFor(second, { at: Date.now() - hour })
    } })
    sourceState(other, { ...fixture.alpha, questions: [alphaQuestion, second] })
    const rewritten = mockItem(second, 'home', 9, 'a) CSV')
    rewritten.events[0].data.description = botBrief(alphaQuestion, 'alpha').description
    if (edited) rewritten.events.push({ id: 'e4', kind: 'edited', actor: { kind: 'bot' }, data: {} })
    other.botResponses({ 'page:': page(rewritten), 'item:9': { result: rewritten } })
    const secondWorker = await mountStarted(fixtureWorker(other.root), { host: other.host })
    try {
      const pending = (await readAfterBotRefresh(secondWorker)).bot?.pending
      assert.ok(pending?.some(row => row.msgId === 'msg_second' &&
        row.state === 'envio_sin_confirmar' && row.reason === 'opcion_invalida'))
      assert.equal(commands(other, 'handoff').length, 0)
      assert.equal(other.readCommands().length, 0)
    } finally {
      await secondWorker.deactivate()
      other.cleanup()
    }
  }
})

test('a loose comment does not relay, and an invalid free answer is preserved with one note', async () => {
  for (const [text, reason] of [[' \n ', 'multilinea'], ['a'.repeat(501), 'largo']]) {
    const free = { ...alphaQuestion, options: [], options_text: '', recommended: null }
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(free, { item: 9 }) } })
    sourceState(env, { ...fixture.alpha, questions: [free] })
    const comment = mockItem(free, 'home', 9, 'loose')
    delete comment.events[2].data.answers
    env.botResponses({ 'item:9': { result: comment } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [])
      assert.equal(env.readCommands().length, 0)
      const choice = mockItem(free, 'home', 9, text)
      env.botResponses({ 'item:9': { result: choice }, send: sendOk })
      assert.deepEqual((await refreshBotCycle(worker)).pending,
        [{ msgId: 'msg_alpha', state: 'rechazada', reason }], worker.logs.join('\n'))
      await refreshBotCycle(worker)
      assert.equal(commands(env, '--item').length, 1)
      assert.ok(commands(env, '--item')[0].body?.includes(reason === 'largo' ? 'Tu respuesta pasa de 500 caracteres y no se mandó. Escribila más corta.' : 'Tu respuesta llegó vacía y no se mandó.'))
      assert.equal(env.readCommands().length, 0)
      assert.equal(choice.events[2].data.text, text)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('bot preflight does not relay a choice after free text arrives during its refresh', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON')
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  env.beforeBot(() => sourceState(env, {
    ...fixture.alpha, questions: [{ ...alphaQuestion, free_text: 'Consultalo mañana' }]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(env.readCommands(), [])
    assert.equal(commands(env, '--item').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a panel reply in progress defers the owner choice and the next read only notes the PC answer', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON')
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  const { promise: waiting, resolve: inProgress } = Promise.withResolvers<void>()
  const { promise: hold, resolve: release } = Promise.withResolvers<void>()
  env.beforeSend(() => { inProgress(); return hold })
  const { promise: refreshed, resolve: refreshComplete } = Promise.withResolvers<void>()
  const fixture = fixtureWorker(env.root)
  const worker = await mountStarted({
    ...fixture,
    default: (orca: OrcaWorkerApi) => fixture.default({ ...orca, log(line) {
      orca.log(line)
      if (JSON.parse(line).event === 'bot.refresh') refreshComplete()
    } })
  }, { host: env.host })
  const panel = worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
  try {
    await Promise.race([waiting, panel.then(() => assert.fail('panel already finished'))])
    const poll = worker.request('pendientes')
    await refreshed
    const choiceWasDeferred = (env.host.data().storage[key] as { choiceEventId?: string }).choiceEventId === undefined
    release()
    assert.deepEqual(await panel, { ok: true })
    await poll
    assert.equal(choiceWasDeferred, true)
    sourceState(env, closedAlpha)
    const status = await refreshBotCycle(worker)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'respondida' }])
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    assert.equal(commands(env, '--item').length, 1)
  } finally {
    release()
    await panel.catch(() => undefined)
    await worker.deactivate()
    env.cleanup()
  }
})

test('a close elsewhere without an owner choice is noted once while an expired open item loses its mark', async () => {
  const item = mockItem(alphaQuestion)
  const env = setupPanelEnv(undefined, false, true, { storage: {
    [key]: markFor(alphaQuestion, { item: 9, closedAt: Date.now() - 25 * hour, reason: 'respondida', noted: true })
  } })
  sourceState(env, closedAlpha)
  env.botResponses({ 'item:9': { result: item } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.host.data().storage[key], undefined)
    assert.equal(commands(env, '--item').length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  const external = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  sourceState(external, closedAlpha)
  external.botResponses({ 'item:9': { result: item }, send: sendOk })
  const second = await mountStarted(fixtureWorker(external.root), { host: external.host })
  try {
    await readAfterBotRefresh(second)
    await refreshBotCycle(second)
    assert.equal(commands(external, '--item').length, 1)
    assert.equal(typeof (external.host.data().storage[key] as { closedAt: number }).closedAt, 'number')
  } finally {
    await second.deactivate()
    external.cleanup()
  }
})

test('a failed bot reply is recorded and never retried or logged with its body', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON')
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  env.setSendExit(8)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending,
      [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'fallo_envio' }])
    await refreshBotCycle(worker)
    assert.equal(env.readCommands().length, 1)
    assert.equal(commands(env, '--item').length, 1)
    assert.ok(commands(env, '--item')[0].body?.includes('Orca no pudo entregar tu respuesta. Contestá de nuevo.'))
    assert.match(commands(env, '--item')[0].body ?? '', /--status needs-you/)
    assert.ok(worker.logs.every(line => !line.includes('b) JSON')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('an item in another chat blocks the forward but never authorizes an owner choice', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { state: 'enviando' }) } })
  const fake = mockItem(alphaQuestion, 'unauthorized', 9, 'b) JSON')
  env.botResponses({ ...openHome, 'page:': page(fake), 'chat:home:page:': page() })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await worker.request('bot', { retry: 'msg_alpha' })).pending,
      [{ msgId: 'msg_alpha', state: 'sin_chat' }])
    assert.equal(commands(env, 'handoff').length, 0)
    assert.equal(env.readCommands().length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('an item read that fails after publication leaves the mark for the next scheduled cycle', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { error: 'backend_error' } })
  const origin = Date.now()
  const clock = mock.method(performance, 'now', () => Date.now() - origin)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 0)
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
    env.botResponses({ 'item:9': { result: item } })
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 1)
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})


test('a forged choice cannot consume the first real choice that arrives later', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor() } })
  const invalid = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  invalid.events[0].data.description = botBrief({ ...alphaQuestion, msg_id: 'msg_other' }, 'alpha').description
  const valid = mockItem(alphaQuestion, 'home', 10, 'b) JSON')
  env.botResponses({ 'page:': page(invalid), 'item:9': { result: invalid }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending,
      [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'opcion_invalida' }])
    assert.equal(env.readCommands().length, 0)
    env.botResponses({ 'page:': page(invalid, valid), 'item:9': { result: invalid }, 'item:10': { result: valid }, send: sendOk })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
    const notes = commands(env, '--item')
    assert.equal(notes.length, 1)
    assert.ok(notes[0].args.includes('9'))
    assert.ok(notes[0].body?.includes('Este ítem se publicó distinto de la pregunta y no puede llevar tu respuesta. Contestá en la pestaña de orq-importar.'))
    assert.equal((env.host.data().storage[key] as { noted?: boolean }).noted, undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a failed Home handoff sees the durable mark and does not send again automatically', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 2 } } })
  env.botResponses({ ...openHome, send: { error: 'delivery_failed' } })
  const preSend: unknown[] = []
  env.beforeBot(command => {
    if (command.includes('orca orchestration send')) preSend.push(env.host.data().storage[key])
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(preSend.length, 1)
    assert.equal((preSend[0] as { chatId: string; state: string }).state, 'enviando')
    assert.equal((preSend[0] as { chatId: string; state: string }).chatId, 'home')
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('recent Home activity defers automatic restart and a failed top-level snapshot keeps polling', async () => {
  const env = setupPanelEnv(undefined, false, true)
  const origin = Date.now()
  env.botResponses({ ...openHome, chats: { result: { chats: [{ ...home, lastActivityAt: origin - 4 * 60_000, lastTurn: { state: 'open' } }] } } })
  const clock = mock.method(performance, 'now', () => Date.now() - origin)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 0)
    assert.equal(commands(env, 'new-chat').length, 0)
    env.botResponses(openHome)
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    env.failProjectList(true)
    mock.timers.tick(60_000)
    await assert.rejects(() => worker.request('pendientes'), /No se pudieron leer/)
    const calls = env.host.callsOf('project.list').length
    env.failProjectList(false)
    mock.timers.tick(60_000)
    assert.equal(env.host.callsOf('project.list').length, calls + 1)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

const homeTurn = (state?: string, ago = 36_000, id = 'home') => ({ result: { chats: [{ ...home, id,
  lastActivityAt: Date.now() - ago, ...(state !== undefined && { lastTurn: { state } }) }] } })
const rotating = (chats: unknown, storage: Record<string, JsonValue> = {}) => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 12 }, ...storage } })
  env.botResponses({ ...openHome, chats, 'after-restart': chatList('fresh') })
  return env
}

test('homeChat reports busy only while the last turn has not settled', async () => {
  const row = { id: 'home', home: true, homeOf: 'owner', closed: false, lastActivityAt: 25 }
  const free = { id: 'home', lastActivityAt: 25 }
  for (const [lastTurn, expected] of [
    [{ state: 'open' }, { ...free, busy: true }],
    [{ state: 'something-new' }, { ...free, busy: true }],
    [{ state: 'settled' }, free],
    [null, free],
    [undefined, free]
  ] as const) {
    const env = setupBotEnv({ chats: { result: { chats: [{ ...row, lastTurn }] } } })
    try {
      assert.deepEqual(await fuentes.homeChat(...env.context, 'Supervisor'), expected)
    } finally {
      env.cleanup()
    }
  }
})

test('a full Home that already settled restarts and sends on the first read despite recent activity', async () => {
  const env = rotating(homeTurn('settled'))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.deepEqual(view.bot?.pending, [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('an open turn holds the question as retenida and sends it once within a minute of settling', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: origin })
  const clock = mock.method(performance, 'now', () => Date.now() - origin)
  const env = rotating(homeTurn('open'))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [{ msgId: 'msg_alpha', state: 'retenida' }])
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    assert.equal(env.host.data().storage[key], undefined)
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.refresh')
    assert.equal(refresh?.held, 1)
    env.botResponses({ ...openHome, chats: homeTurn('settled'), 'after-restart': chatList('fresh') })
    mock.timers.tick(60_000)
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [])
    assert.equal(commands(env, 'handoff').length, 1)
    mock.timers.tick(60_000)
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(commands(env, 'new-chat').length, 1)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

for (const [name, chats] of [
  ['open for more than 5 minutes', () => homeTurn('open', 6 * 60_000)],
  ['without lastTurn', () => homeTurn()]
] as const) {
  test('a full Home ' + name + ' restarts and sends', async () => {
    const env = rotating(chats())
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      assert.equal(commands(env, 'new-chat').length, 1)
      assert.equal(commands(env, 'handoff').length, 1)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const [name, second, pending, sent] of [
  ['opened a turn', () => homeTurn('open'), 'retenida', 0],
  ['cannot be read', () => ({ error: 'not_found' }), 'envio_sin_confirmar', 0],
  ['changed id', () => homeTurn('open', 36_000, 'foreign'), undefined, 1]
] as const) {
  test('the Home is read again before an automatic restart and it ' + name, async () => {
    const env = rotating([homeTurn('settled'), second()])
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const view = await readAfterBotRefresh(worker)
      assert.equal(commands(env, 'chats').length, 2)
      assert.equal(commands(env, 'new-chat').length, 0)
      assert.equal(commands(env, 'handoff').length, sent)
      if (sent) assert.equal(commands(env, 'handoff')[0].args[7], 'foreign')
      assert.deepEqual(view.bot?.pending, pending ? [{ msgId: 'msg_alpha', state: pending }] : [])
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const [name, send] of [['confirmed', sendOk], ['unconfirmed', { raw: 'cut' }]] as const) {
  test('a ' + name + ' notice to the bot delays the automatic restart to the next read', async () => {
    const second = { ...alphaQuestion, msg_id: 'msg_second' }
    const item = mockItem(alphaQuestion, 'home', 9)
    const env = rotating(homeTurn('settled'), { [key]: markFor(alphaQuestion, { item: 9, tab: undefined }) })
    sourceState(env, { ...fixture.alpha, questions: [alphaQuestion, second] })
    env.botResponses({ ...openHome, chats: homeTurn('settled'), 'after-restart': chatList('fresh'),
      'page:': page(item), 'item:9': { result: item }, send: [send, sendOk] })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const view = await readAfterBotRefresh(worker)
      assert.equal(commands(env, '--item').length, 1)
      assert.equal(commands(env, 'new-chat').length, 0)
      assert.deepEqual(view.bot?.pending, [{ msgId: 'msg_second', state: 'retenida' }])
      await refreshBotCycle(worker)
      assert.equal(commands(env, 'new-chat').length, 1)
      assert.equal(commands(env, '--chat').length, 1)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('a question behind an unpublished item is retenida', async () => {
  const second = { ...alphaQuestion, msg_id: 'msg_second' }
  const env = rotating(homeTurn('settled'), { 'bot:chat': { id: 'home', count: 11 } })
  sourceState(env, { ...fixture.alpha, questions: [alphaQuestion, second] })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [{ msgId: 'msg_second', state: 'retenida' }])
    assert.equal(commands(env, '--chat').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a retry that falls in the wait keeps envio_sin_confirmar', async () => {
  const env = rotating(homeTurn('open'), { [key]: markFor(alphaQuestion, { state: 'envio_sin_confirmar' }) })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const view = await worker.request('bot', { retry: 'msg_alpha' })
    assert.deepEqual(view.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 1: a removed project closes its linked item as caida, keeps the mark for 24h, and deletes it at 24h', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  const item = mockItem(alphaQuestion, 'home', 9, undefined, 'needs_you', 'gone')
  const env = setupPanelEnv(undefined, false, true, { storage: {
    [key]: markFor(alphaQuestion, { project: 'gone', item: 9 })
  } })
  sourceState(env, closedAlpha)
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    const kept = env.host.data().storage[key] as { closedAt?: number; noted?: boolean } | undefined
    assert.equal(typeof kept?.closedAt, 'number')
    assert.equal(kept?.noted, undefined)
    assert.equal(commands(env, '--item').length, 0)
    assert.ok(worker.logs.every(line => !line.includes('unknown_project')))

    mock.timers.tick(24 * hour)
    await refreshBotCycle(worker)
    assert.equal(env.host.data().storage[key], undefined)
    assert.deepEqual(commands(env, '--item').map(call => call.args[7]), ['9'])
    assert.match(commands(env, '--item')[0].body ?? '', /quien preguntó ya no espera esta respuesta\./)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    env.cleanup()
  }
})

test('review 2: a reply sent without readable confirmation stays unconfirmed and gets one warning', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
  env.failSendRead()
  env.failSendClose()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const status = await refreshBotCycle(worker)
    assert.equal(env.readCommands().length, 1)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
    const notes = commands(env, '--item')
    assert.equal(notes.length, 1)
    assert.ok(notes[0].body?.includes('No se sabe si tu respuesta le llegó a orq-importar. No se volvió a mandar: fijate en su pestaña.'))
    assert.doesNotMatch(notes[0].body ?? '', /--status/)
    assert.ok(worker.logs.some(line => line.includes('"event":"bot.answer"') && line.includes('"code":"terminal_close_failed"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 3: two large item histories get separate terminal commands and both choices are delivered', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    [key]: markFor(alphaQuestion, { item: 9 }),
    'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10 })
  } })
  const alpha = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  const beta = mockItem(betaQuestion, 'home', 10, 'El lunes', 'needs_you', 'beta')
  // Each history fits the terminal frame, but both together exceed its limit.
  for (const item of [alpha, beta]) {
    item.events.unshift(...Array.from({ length: 48 }, (_, i) => ({
      id: 'extra' + i, kind: 'commented', actor: { kind: 'bot' }, data: { text: 'x'.repeat(300) }
    })))
  }
  env.botResponses({ 'item:9': { result: alpha }, 'item:10': { result: beta } })
  let showCommands = 0
  env.beforeBot(command => { if (command.includes("'orca bot item show'")) showCommands++ })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands().map(args => args[3]), ['msg_alpha', 'msg_beta'])
    assert.equal(showCommands, 2)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 4: closed item history cannot overflow the global read before forwarding', async () => {
  const env = setupPanelEnv(undefined, false, true)
  const closed = Array.from({ length: 450 }, (_, i) => ({
    number: i + 1, status: 'done', chat: { id: 'old-home' }, description: 'Mensaje original: msg_' + 'x'.repeat(40) + i
  }))
  const history = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [
    'all:page:' + (i || ''), { result: { items: closed.slice(100 * i, 100 * (i + 1)), nextCursor: i < 4 ? String(i + 1) : null } }
  ]))
  env.botResponses({ ...openHome, ...history })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.ok(env.botCalls().some(call => call.args.includes('list') && !call.args.includes('--all') && !call.args.includes('--chat')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 5: project refresh publishes and resolves while bot I/O is blocked, then publishes bot status', async () => {
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses({ ...openHome, chats: { error: 'not_found' } })
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  env.beforeBot(async () => {
    entered.resolve()
    await gate.promise
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  const request = worker.request('pendientes')
  try {
    await entered.promise
    const view = await Promise.race([request, new Promise<undefined>(resolve => setImmediate(resolve))])
    assert.equal(view?.projects[0].questions[0].msg_id, 'msg_alpha')
    assert.deepEqual(worker.posts, [{ event: 'pendientes.changed', payload: { ok: true } }])
    const refreshed = worker.request('pendientes', { refresh: true })
    gate.resolve()
    await refreshed
    const limit = performance.now() + 2000
    while (worker.posts.length < 2 && performance.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(worker.posts.length, 2)
    assert.deepEqual((await worker.request('pendientes')).bot?.pending,
      [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(commands(env, 'chats').length, 1)
  } finally {
    gate.resolve()
    await request
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 6: a failed restart of the same Home sends there, preserves the count and retries on the next batch', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 12 } } })
  env.botResponses({ ...openHome, 'new-chat': { error: 'failed' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args[7]), ['home'])
    assert.deepEqual(env.host.data().storage['bot:chat'], { id: 'home', count: 13 })
    assert.equal(env.host.data().storage['bot:restart'], 'count')

    const second = { ...alphaQuestion, msg_id: 'msg_second' }
    const item = mockItem(alphaQuestion)
    sourceState(env, { ...fixture.alpha, questions: [alphaQuestion, second] })
    env.botResponses({ ...openHome, 'new-chat': { error: 'failed' }, 'chat:home:page:': page(item), 'item:9': { result: item } })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 2)
    assert.deepEqual(env.host.data().storage['bot:chat'], { id: 'home', count: 14 })
    assert.equal(env.host.data().storage['bot:restart'], 'count')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 7: a corrupt mark remains visible for an open question and is removed after a complete closed snapshot', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: { broken: true } } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await refreshBotCycle(worker)).pending,
      [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    sourceState(env, { ...fixture.alpha, questions: 1 })
    assert.deepEqual((await refreshBotCycle(worker)).pending,
      [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.deepEqual(env.host.data().storage[key], { broken: true })
    sourceState(env, closedAlpha)
    assert.deepEqual((await refreshBotCycle(worker)).pending, [])
    assert.equal(env.host.data().storage[key], undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 3 and 4: one item exceeding the frame limit does not block another choice', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    [key]: markFor(alphaQuestion, { item: 9 }),
    'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10 })
  } })
  const tooLarge = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  tooLarge.item.description += '\n' + 'á'.repeat(23000)
  env.botResponses({ 'item:9': { result: tooLarge },
    'item:10': { result: mockItem(betaQuestion, 'home', 10, 'El lunes', 'needs_you', 'beta') } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands().map(args => args[3]), ['msg_beta'])
    assert.deepEqual(env.host.data().storage[key] && (env.host.data().storage[key] as { item: number }).item, 9)
    assert.ok(worker.logs.some(line => line.includes('"event":"bot.refresh"') && line.includes('"code":"output_too_large"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const noWorkspace of [false, true]) {
  const unavailable = noWorkspace ? 'no workspace' : 'an oversized item'
  test('review 2.3: keeps a removed project mark with ' + unavailable + ' until caida can be sent and for 24 hours', async () => {
    const origin = Date.now()
    mock.timers.enable({ apis: ['Date'], now: origin })
    const env = setupPanelEnv(undefined, false, true, { noWorkspace, storage: {
      [key]: markFor(alphaQuestion, { project: 'gone', item: 9, state: 'envio_sin_confirmar' })
    } })
    sourceState(env, closedAlpha)
    const item = mockItem(alphaQuestion, 'home', 9, undefined, 'needs_you', 'gone')
    item.item.description += '\n' + 'á'.repeat(23000)
    env.botResponses({ 'item:9': { result: item } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await refreshBotCycle(worker)
      assert.ok(env.host.data().storage[key])
      assert.equal(commands(env, '--item').length, 0)

      env.restoreWorkspace()
      env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, undefined, 'needs_you', 'gone') }, send: sendOk })
      await refreshBotCycle(worker)
      const kept = env.host.data().storage[key] as { closedAt?: number; noted?: boolean } | undefined
      assert.equal(typeof kept?.closedAt, 'number')
      assert.equal(kept?.noted, undefined)
      assert.equal(commands(env, '--item').length, 0)

      mock.timers.tick(24 * hour)
      await refreshBotCycle(worker)
      assert.equal(env.host.data().storage[key], undefined)
      assert.equal(commands(env, '--item').length, 1)
      assert.match(commands(env, '--item')[0].body ?? '', /quien preguntó ya no espera esta respuesta\./)
    } finally {
      await worker.deactivate()
      mock.timers.reset()
      env.cleanup()
    }
  })

  test('review 2.3: expires a removed project mark with ' + unavailable + ' after 24 hours', async () => {
    const env = setupPanelEnv(undefined, false, true, { noWorkspace, storage: {
      [key]: markFor(alphaQuestion, { project: 'gone', item: 9, closedAt: Date.now() - 24 * hour })
    } })
    sourceState(env, closedAlpha)
    const item = mockItem(alphaQuestion, 'home', 9, undefined, 'needs_you', 'gone')
    item.item.description += '\n' + 'á'.repeat(23000)
    env.botResponses({ 'item:9': { result: item } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await refreshBotCycle(worker)
      assert.equal(env.host.data().storage[key], undefined)
      assert.equal(commands(env, '--item').length, 0)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const unavailable of ['missing directory', 'null estado', 'unreadable estado']) {
  test('review 2.1: keeps a listed project mark with ' + unavailable + (unavailable === 'unreadable estado' ? '' : ' for 24h after caida'), async () => {
    const origin = Date.now()
    mock.timers.enable({ apis: ['Date'], now: origin })
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    const item = mockItem(alphaQuestion)
    const run = join(env.alpha, '.git/supervisar/run')
    if (unavailable === 'missing directory') renameSync(env.alpha, env.alpha + '-offline')
    else if (unavailable === 'null estado') renameSync(run, run + '-offline')
    else sourceState(env, { ...fixture.alpha, questions: 1 })
    env.botResponses({ ...openHome, 'item:9': { result: item }, send: sendOk })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await refreshBotCycle(worker)
      if (unavailable === 'unreadable estado') {
        assert.ok(env.host.data().storage[key])
        assert.equal(commands(env, '--item').length, 0)
        sourceState(env, fixture.alpha)
        await refreshBotCycle(worker)
        assert.equal(commands(env, 'handoff').length, 0)
      } else {
        const noted = env.host.data().storage[key] as { closedAt?: number; noted?: boolean } | undefined
        assert.equal(typeof noted?.closedAt, 'number')
        assert.equal(noted?.noted, undefined)
        assert.equal(commands(env, '--item').length, 0)

        mock.timers.tick(23 * hour)
        await refreshBotCycle(worker)
        assert.ok(env.host.data().storage[key])
        assert.equal(commands(env, '--item').length, 0)

        if (unavailable === 'missing directory') renameSync(env.alpha + '-offline', env.alpha)
        else renameSync(run + '-offline', run)
        await refreshBotCycle(worker)
        assert.equal(commands(env, '--chat').length, 0)
        assert.equal(commands(env, 'handoff').length, 0)
        assert.ok(env.host.data().storage[key])

        if (unavailable === 'missing directory') renameSync(env.alpha, env.alpha + '-offline')
        else renameSync(run, run + '-offline')
        await refreshBotCycle(worker)
        assert.ok(env.host.data().storage[key])
        mock.timers.tick(24 * hour)
        await refreshBotCycle(worker)
        assert.equal(env.host.data().storage[key], undefined)
        assert.equal(commands(env, '--item').length, 1)
        assert.match(commands(env, '--item')[0].body ?? '', /orq-importar ya no espera esta respuesta\./)
      }
    } finally {
      await worker.deactivate()
      mock.timers.reset()
      env.cleanup()
    }
  })
}

test('review 2.1: keeps a missing-directory mark for 24h even when the bot item is already closed', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  renameSync(env.alpha, env.alpha + '-offline')
  env.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion, 'home', 9, undefined, 'done') } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.ok(env.host.data().storage[key])
    assert.equal(commands(env, '--item').length, 0)

    renameSync(env.alpha + '-offline', env.alpha)
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 0)

    renameSync(env.alpha, env.alpha + '-offline')
    await refreshBotCycle(worker)
    mock.timers.tick(24 * hour)
    await refreshBotCycle(worker)
    assert.equal(env.host.data().storage[key], undefined)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    env.cleanup()
  }
})

for (const createFails of [true, false]) {
  const failure = createFails ? 'terminal creation fails' : 'reply exits nonzero and terminal close fails'
  test('review 2.2: reports ' + (createFails ? 'respuesta_sin_confirmar' : 'fallo_envio') + ' when ' + failure, async () => {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
    if (createFails) env.beforeSend(() => { throw new Error('fixture: terminal creation failed') })
    else {
      env.setSendExit(1)
      env.failSendClose()
    }
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const status = await refreshBotCycle(worker)
      assert.equal(env.readCommands().length, createFails ? 0 : 1)
      if (createFails) {
        assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
        assert.equal(commands(env, '--item').length, 1)
      } else {
        assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'fallo_envio' }])
        assert.equal(commands(env, '--item').length, 1)
        assert.match(commands(env, '--item')[0].body ?? '', /Orca no pudo entregar tu respuesta. Contestá de nuevo./)
      }
      const code = createFails ? 'terminal_host_error' : 'orca_command_failed'
      assert.ok(worker.logs.some(line => line.includes('"event":"bot.answer"') && line.includes('"code":"' + code + '"')))
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('review 2.4: attempts only one restart when the first restart and handoff fail in a batch', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 12 } } })
  const second = { ...alphaQuestion, msg_id: 'msg_second' }
  sourceState(env, { ...fixture.alpha, questions: [alphaQuestion, second] })
  env.botResponses({ ...openHome, 'new-chat': { error: 'failed' }, send: { error: 'unavailable' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(env.host.data().storage['bot:restart'], 'count')

    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 2)
    assert.equal(commands(env, 'handoff').length, 2)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const unavailable of ['missing directory', 'null estado', 'non-local', 'non-git'] as const) {
  test('review 3.1: starts retention, expires after 24h, and notes caida when readable for listed ' + unavailable + ' project', async () => {
    const origin = Date.now()
    mock.timers.enable({ apis: ['Date'], now: origin })
    const options = {
      ...(unavailable === 'non-local' && { alphaHost: 'ssh:dev' }),
      ...(unavailable === 'non-git' && { alphaKind: 'folder' }),
      storage: { [key]: markFor(alphaQuestion, { item: 9 }) }
    }
    const env = setupPanelEnv(undefined, false, true, options)
    const run = join(env.alpha, '.git/supervisar/run')
    if (unavailable === 'missing directory') renameSync(env.alpha, env.alpha + '-offline')
    else if (unavailable === 'null estado') renameSync(run, run + '-offline')
    const oversized = mockItem(alphaQuestion)
    oversized.item.description += '\n' + 'á'.repeat(23000)
    env.botResponses({ ...openHome, 'item:9': { result: oversized } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await refreshBotCycle(worker)
      const stamped = env.host.data().storage[key] as { closedAt?: number } | undefined
      assert.equal(typeof stamped?.closedAt, 'number')
      assert.equal(commands(env, '--item').length, 0)

      env.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion) }, send: sendOk })
      await refreshBotCycle(worker)
      const kept = env.host.data().storage[key] as { closedAt?: number; noted?: boolean } | undefined
      assert.equal(kept?.closedAt, stamped?.closedAt)
      assert.equal(kept?.noted, undefined)
      assert.equal(commands(env, '--item').length, 0)

      mock.timers.tick(24 * hour)
      await refreshBotCycle(worker)
      assert.equal(env.host.data().storage[key], undefined)
      assert.equal(commands(env, '--item').length, 1)
      assert.match(commands(env, '--item')[0].body ?? '', /quien preguntó ya no espera esta respuesta\./)
    } finally {
      await worker.deactivate()
      mock.timers.reset()
      env.cleanup()
    }
  })

  test('review 3.1: drops expired mark after 24h for listed ' + unavailable + ' project when item stays unreadable', async () => {
    const options = {
      ...(unavailable === 'non-local' && { alphaHost: 'ssh:dev' }),
      ...(unavailable === 'non-git' && { alphaKind: 'folder' }),
      storage: { [key]: markFor(alphaQuestion, { item: 9, closedAt: Date.now() - 24 * hour }) }
    }
    const env = setupPanelEnv(undefined, false, true, options)
    const run = join(env.alpha, '.git/supervisar/run')
    if (unavailable === 'missing directory') renameSync(env.alpha, env.alpha + '-offline')
    else if (unavailable === 'null estado') renameSync(run, run + '-offline')
    const oversized = mockItem(alphaQuestion)
    oversized.item.description += '\n' + 'á'.repeat(23000)
    env.botResponses({ ...openHome, 'item:9': { result: oversized } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await refreshBotCycle(worker)
      assert.equal(env.host.data().storage[key], undefined)
      assert.equal(commands(env, '--item').length, 0)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('review 3.1: expires listed non-local project mark after 24h when no workspace is available', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    alphaHost: 'ssh:dev',
    emptyWorkspaces: true,
    storage: { [key]: markFor(alphaQuestion, { item: 9 }) }
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await refreshBotCycle(worker)
    assert.equal(typeof (env.host.data().storage[key] as { closedAt?: number } | undefined)?.closedAt, 'number')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
  const expiredEnv = setupPanelEnv(undefined, false, true, {
    alphaHost: 'ssh:dev',
    emptyWorkspaces: true,
    storage: { [key]: markFor(alphaQuestion, { item: 9, closedAt: Date.now() - 24 * hour }) }
  })
  const expiredWorker = await mountStarted(fixtureWorker(expiredEnv.root), { host: expiredEnv.host })
  try {
    await refreshBotCycle(expiredWorker)
    assert.equal(expiredEnv.host.data().storage[key], undefined)
  } finally {
    await expiredWorker.deactivate()
    expiredEnv.cleanup()
  }
})

for (const cause of ['tab_gone_without_run', 'question_closed'])
test('a bot reply that fails with ' + cause + ' is rejected, not left unconfirmed', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
  symlinkSync(join(env.root, 'bin'), join(env.root, 'linux-orca-cli-shim'))
  const previous = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = env.root
  const logs = { ORCA_LOG: join(env.root, 'orca-commands.jsonl'), ORCA_UNMOCKED: join(env.root, 'unmocked-cli') }
  const inherited = { ...process.env }
  Object.assign(process.env, logs)
  responsePython(env, 'echo \'{"code":"' + cause + '","orca_code":"terminal_not_found"}\' >&2; exit 1')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const status = await refreshBotCycle(worker)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'fallo_envio' }])
  } finally {
    await worker.deactivate()
    if (previous === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = previous
    for (const name of Object.keys(logs)) {
      if (inherited[name] === undefined) delete process.env[name]
      else process.env[name] = inherited[name]
    }
    env.cleanup()
  }
})

test('review 3.2: treats terminal.create failure during bot reply as respuesta_sin_confirmar with one warning', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
  env.beforeSend(() => { throw new Error('fixture: terminal creation failed') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const status = await refreshBotCycle(worker)
    assert.equal(env.readCommands().length, 0)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
    assert.equal(commands(env, '--item').length, 1)
    assert.ok(worker.logs.some(line => line.includes('"event":"bot.answer"') && line.includes('"code":"terminal_host_error"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('review 3.2: treats unknown non-orca_command_failed reply error as respuesta_sin_confirmar and pre-terminal error as fallo_envio', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
  // Simulate an unexpected error thrown during sendPanelResponse after terminal creation
  env.beforeSend(() => { throw Object.assign(new TypeError('unexpected failure after terminal request'), { code: undefined }) })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const status = await refreshBotCycle(worker)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
    assert.equal(commands(env, '--item').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
  // Pre-terminal failure in sendPanelResponse (before terminal.create) is marked beforeTerminal
  await assert.rejects(
    () => fuentes.sendPanelResponse(
      { host: { call: () => { throw new Error('unexpected host call') } }, log: () => {}, panels: { post: () => {} } } as unknown as OrcaWorkerApi,
      'local-folder', new Set(), 'resuelta', 'msg_alpha', undefined, undefined, () => {}, 'panel', '/tmp/alpha'
    ),
    (err: unknown) => err instanceof fuentes.SourceError && err.code === 'missing_supervisor_run' && err.beforeTerminal === true && err.uncertainDelivery === false
  )

  // botRelay treats beforeTerminal errors as fallo_envio and unknown errors as respuesta_sin_confirmar
  for (const beforeTerminal of [true, false]) {
    const relayEnv = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    relayEnv.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
    const relay = botRelay(
      {
        host: {
          call: async (method: string, params: unknown) => {
            if (method === 'storage.get') return { value: relayEnv.host.data().storage[(params as { key: string }).key] ?? null }
            if (method === 'storage.set') {
              const { key: k, value } = params as { key: string; value: JsonValue }
              relayEnv.host.data().storage[k] = value
              return {}
            }
            if (method === 'storage.delete') {
              delete relayEnv.host.data().storage[(params as { key: string }).key]
              return {}
            }
            if (method === 'storage.keys') return { keys: Object.keys(relayEnv.host.data().storage) }
            if (method === 'terminal.create') {
              const { title, command } = params as { title: string; command: string }
              return { terminalId: (() => {
                const id = 'term_tmp_' + Math.random().toString(16).slice(2, 8)
                const lines = runFixtureCommand(command, relayEnv.root, join(relayEnv.root, 'bin'))
                ;(relayEnv as unknown as { _terms?: Map<string, string[]> })._terms ??= new Map()
                ;(relayEnv as unknown as { _terms: Map<string, string[]> })._terms.set(id, lines)
                assert.equal(title, 'Supervisar · bot')
                return id
              })() }
            }
            if (method === 'terminal.read') {
              return { lines: (relayEnv as unknown as { _terms: Map<string, string[]> })._terms.get((params as { terminalId: string }).terminalId)!, truncated: false }
            }
            if (method === 'terminal.close') return { closed: true }
            throw new Error('unexpected host call: ' + method)
          }
        },
        log: () => {},
        panels: { post: () => {} }
      } as unknown as OrcaWorkerApi,
      new Set(),
      async () => {
        const err = new fuentes.SourceError('orca orchestration reply', 'pre_terminal_error', 'pre-terminal failure')
        err.beforeTerminal = beforeTerminal
        throw err
      },
      () => { throw new Error('unexpected readState') },
      new Set(),
      relayEnv.stateDir
    )
    try {
      await relay.refresh({
        view: { projects: [{ id: 'alpha', name: 'alpha', questions: [alphaQuestion], conflicts: [], caidos: [] }], incomplete: false, complete: true },
        settings: {},
        watched: [],
        workspaceId: 'local-folder',
        unreadable: new Set(),
        projects: [],
        mail: [],
        complete: true
      }, 'run_test')
      if (beforeTerminal) {
        assert.deepEqual(relay.status().pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'fallo_envio' }])
        assert.equal(commands(relayEnv, '--item').length, 1)
        assert.match(commands(relayEnv, '--item')[0].body ?? '', /Orca no pudo entregar tu respuesta. Contestá de nuevo./)
      } else {
        assert.deepEqual(relay.status().pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
        assert.equal(commands(relayEnv, '--item').length, 1)
      }
    } finally {
      relayEnv.cleanup()
    }
  }
})

test('review 4.1: offline project for one cycle stays open and delivers choice on return, and notes caida only at 24h expiry', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const openItem = mockItem(alphaQuestion, 'home', 9)
  env.botResponses({ ...openHome, 'item:9': { result: openItem }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    // Offline for one cycle: no --item caida, no new handoff, mark keeps closedAt without reason/noted.
    renameSync(env.alpha, env.alpha + '-offline')
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    const offlineMark = env.host.data().storage[key] as { closedAt?: number; reason?: string; noted?: boolean } | undefined
    assert.equal(typeof offlineMark?.closedAt, 'number')
    assert.equal(offlineMark?.reason, undefined)
    assert.equal(offlineMark?.noted, undefined)

    // Project returns before 24h: no --item, no new handoff, mark restored, and subsequent choice is sent.
    renameSync(env.alpha + '-offline', env.alpha)
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 0)
    assert.equal(commands(env, 'handoff').length, 0)
    const restoredMark = env.host.data().storage[key] as { closedAt?: number; reason?: string; noted?: boolean } | undefined
    assert.equal(restoredMark?.closedAt, undefined)
    assert.equal(restoredMark?.reason, undefined)
    assert.equal(restoredMark?.noted, undefined)

    env.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    assert.equal((env.host.data().storage[key] as { answer?: string } | undefined)?.answer, 'respondida')
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    env.cleanup()
  }

  // Offline for 24h: no caida before expiry, one caida note at expiry right before dropping the mark.
  const expiryOrigin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: expiryOrigin })
  const expiredEnv = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  expiredEnv.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion) }, send: sendOk })
  renameSync(expiredEnv.alpha, expiredEnv.alpha + '-offline')
  const expiredWorker = await mountStarted(fixtureWorker(expiredEnv.root), { host: expiredEnv.host })
  try {
    await refreshBotCycle(expiredWorker)
    assert.equal(commands(expiredEnv, '--item').length, 0)
    assert.ok(expiredEnv.host.data().storage[key])

    mock.timers.tick(23 * hour)
    await refreshBotCycle(expiredWorker)
    assert.equal(commands(expiredEnv, '--item').length, 0)
    assert.ok(expiredEnv.host.data().storage[key])

    mock.timers.tick(hour)
    await refreshBotCycle(expiredWorker)
    assert.equal(commands(expiredEnv, '--item').length, 1)
    assert.match(commands(expiredEnv, '--item')[0].body ?? '', /quien preguntó ya no espera esta respuesta\./)
    assert.equal(expiredEnv.host.data().storage[key], undefined)
  } finally {
    await expiredWorker.deactivate()
    mock.timers.reset()
    expiredEnv.cleanup()
  }
})

test('review 4.1: project returning after closing while offline reads real closure reason instead of keeping caida', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    renameSync(env.alpha, env.alpha + '-offline')
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 0)

    renameSync(env.alpha + '-offline', env.alpha)
    sourceState(env, closedAlpha)
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 1)
    assert.match(commands(env, '--item')[0].body ?? '', /Esta pregunta ya se contestó desde otro lado./)
    assert.equal((env.host.data().storage[key] as { reason?: string } | undefined)?.reason, 'respondida')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const hostCode of ['not_permitted', 'capability_denied', 'unavailable', 'invalid_argument'] as const) {
  test('review 4.2: treats definite terminal.create host rejection ' + hostCode + ' as fallo_envio with item note', async () => {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
    env.beforeSend(() => { throw Object.assign(new Error('host rejected: ' + hostCode), { code: hostCode }) })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const status = await refreshBotCycle(worker)
      assert.equal(env.readCommands().length, 0)
      assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'fallo_envio' }])
      assert.equal(commands(env, '--item').length, 1)
      assert.match(commands(env, '--item')[0].body ?? '', /Orca no pudo entregar tu respuesta. Contestá de nuevo./)
      assert.ok(worker.logs.some(line => line.includes('"event":"bot.answer"') && line.includes('"code":"terminal_host_error"')))
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const hostCode of ['timeout', 'rate_limited'] as const) {
  test('review 4.2: keeps terminal.create ' + hostCode + ' as respuesta_sin_confirmar with one warning', async () => {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
    env.beforeSend(() => { throw Object.assign(new Error('host error: ' + hostCode), { code: hostCode }) })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const status = await refreshBotCycle(worker)
      assert.equal(env.readCommands().length, 0)
      assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
      assert.equal(commands(env, '--item').length, 1)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('review 4.2: treats definite host error during terminal.read after terminal.create as uncertainDelivery', async () => {
  await assert.rejects(
    () => fuentes.sendPanelResponse(
      {
        host: {
          call: async (method: string) => {
            if (method === 'terminal.create') return { terminalId: 'term_tmp_1' }
            if (method === 'terminal.read') throw Object.assign(new Error('unavailable during read'), { code: 'unavailable' })
            if (method === 'terminal.close') return { closed: true }
            throw new Error('unexpected host call: ' + method)
          }
        },
        log: () => {},
        panels: { post: () => {} }
      } as unknown as OrcaWorkerApi,
      'local-folder', new Set(), 'reply', 'msg_alpha', 'a) CSV', undefined, () => {}, 'panel', '/tmp/alpha'
    ),
    (err: unknown) => err instanceof fuentes.SourceError && err.code === 'terminal_host_error' &&
      err.beforeTerminal === false && err.uncertainDelivery === true
  )
})

test('parses real estado output with conflict answers and origins through the plugin parser', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-real-estado-'))
  const repo = join(root, 'alpha')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'init'], { cwd: repo })
  mkdirSync(join(repo, '.git/supervisar'))
  writeFileSync(join(repo, '.git/supervisar/run'), 'run_sup\n')
  writeFileSync(join(repo, '.git/supervisar/terminal'), 'term_sup\n')

  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const bin = fixturePath(binDir)
  rmSync(join(bin, 'orca'))
  const inbox = {
    id: 'fixture',
    ok: true,
    result: {
      messages: [
        {
          id: 'msg_alta', created_at: '2026-12-08T10:00:00Z',
          subject: 'alta: intent/demo/intent.md',
          body: `proyecto: ${repo} · rama: main · run: run_orq`,
          from_handle: 'term_orq', to_handle: 'run:run_sup'
        },
        {
          id: 'msg_q1', created_at: '2026-12-08T10:01:00Z',
          subject: 'pregunta: ¿Qué elegimos?',
          body: 'opciones: a) uno · b) dos · c) tres\nresumen: Necesitamos elegir una alternativa.',
          from_handle: 'term_orq', to_handle: 'run:run_sup'
        },
        {
          id: 'msg_ans_other', created_at: '2026-12-08T10:02:00Z',
          subject: 'Re: pregunta: ¿Qué elegimos?', body: 'b) dos',
          from_handle: 'term_panel', to_handle: 'run:run_orq', thread_id: 'msg_q1'
        },
        {
          id: 'msg_ans_sup', created_at: '2026-12-08T10:03:00Z',
          subject: 'Re: pregunta: ¿Qué elegimos?', body: 'a) uno',
          from_handle: 'term_sup', to_handle: 'run:run_orq', thread_id: 'msg_q1'
        },
        {
          id: 'msg_ans_tab', created_at: '2026-12-08T10:04:00Z',
          subject: 'decisión: msg_q1', body: 'c) tres',
          from_handle: 'term_orq', to_handle: 'run:run_sup'
        }
      ]
    }
  }
  writeFileSync(join(root, 'inbox.json'), JSON.stringify(inbox))
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv[1:]
cmd = args[:2]
if cmd == ["orchestration", "inbox"]:
    print(pathlib.Path(${JSON.stringify(join(root, 'inbox.json'))}).read_text())
elif cmd == ["orchestration", "task-list"]:
    print(json.dumps({"id": "fixture", "ok": True, "result": {"tasks": []}}))
elif cmd == ["worktree", "ps"]:
    print(json.dumps({"id": "fixture", "ok": True, "result": {"worktrees": [{"path": ${JSON.stringify(repo)}, "liveTerminalCount": 1, "status": "active", "isMainWorktree": True, "displayName": "alpha"}]}}))
elif cmd == ["terminal", "list"]:
    print(json.dumps({"id": "fixture", "ok": True, "result": {"terminals": [{"handle": "term_orq", "worktreePath": ${JSON.stringify(repo)}, "title": "orq-demo"}]}}))
elif cmd == ["terminal", "read"]:
    print(json.dumps({"id": "fixture", "ok": True, "result": {"terminal": {"source": "screen", "tail": []}}}))
else:
    raise SystemExit(1)
`, { mode: 0o755 })

  let lines: string[] = []
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: repo, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ command }: { command: string }) => {
        lines = runFixtureCommand(command, root, bin)
        return { terminalId: 'term_read_real' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true }
    }
  })
  const worker = await mountStarted(isolatedWorker(join(root, 'state')), { host })
  try {
    const view = await worker.request('pendientes')
    assert.equal(view.projects[0].error, undefined)
    assert.equal(view.projects[0].conflicts.length, 1)
    assert.equal(view.projects[0].conflicts[0].summary, 'Necesitamos elegir una alternativa.')
    assert.deepEqual(view.projects[0].conflicts[0].answers, [
      { text: 'b) dos', origin: 'other', label: 'b' },
      { text: 'a) uno', origin: 'supervisor', label: 'a' },
      { text: 'c) tres', origin: 'tab', label: 'c' }
    ])
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('responder resuelta on a conflict sends only the supervisor mark and drops it from pendientes and the status bar without another read', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const env = setupPanelEnv('run_sup_custom')
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].conflicts.length, 1)
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
    })

    const postsBefore = worker.posts.length
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'resuelta' })
    assert.deepEqual(res, { ok: true })
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'send', '--to', 'run:run_sup_custom', '--subject', 'decisión: msg_conflict', '--body', 'ya resuelta (panel)']
    ])
    assert.deepEqual(worker.posts.slice(postsBefore), [{ event: 'pendientes.changed', payload: { ok: true } }])
    // Status bar drops the conflict immediately without waiting for another read.
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral'
    })

    const cached = await worker.request('pendientes')
    assert.deepEqual(cached.projects[0].conflicts, [])

    now += 61_000
    const refreshed = await worker.request('pendientes')
    assert.deepEqual(refreshed.projects[0].conflicts, [])

    const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.responder')
    assert.equal(events.length, 1)
    assert.equal(events[0].action, 'resuelta')
    assert.equal(events[0].outcome, 'success')
    assert.equal(events[0].definitive, undefined)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

test('real estado answer_label recognizes option comments with punctuation and parentheses', () => {
  const script = fileURLToPath(new URL('../scripts/estado', import.meta.url))
  const labels = execFileSync('python3', ['-c', `
import runpy, sys, json
answer_label = runpy.run_path(sys.argv[1])['answer_label']
options = ['a) CSV (local) — con revisión: mañana', '2) JSON - completo']
print(json.dumps([answer_label(option + ' — comentario: texto (extra) — sí: no', options) for option in options]))
`, script], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(labels), ['a', '2'])
})

test('responder forwards an option comment on a conflict with the definitiva prefix', async () => {
  const env = setupPanelEnv()
  const option = 'a) CSV (local) — Formato plano'
  const body = option + ' — comentario: revisar (mañana): sí'
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha, conflicts: [{ ...fixture.alpha.conflicts[0], options: [option, 'b) JSON'] }]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body }), { ok: true })
    assert.ok(env.readCommands().some(command => command.includes('definitiva: ' + body)))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder reply on a conflict sends definitiva prefix for options, free text, 500-char body, and newly-conflicted questions', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const env = setupPanelEnv()
  const conflictWithOptions = {
    ...fixture.alpha.conflicts[0],
    options: ['a) sí', 'b) no'],
    options_text: 'a) sí · b) no',
    answers: [{ text: 'a) sí', origin: 'supervisor' }, { text: 'b) no', origin: 'tab' }]
  }
  const secondConflict = {
    ...fixture.alpha.conflicts[0],
    msg_id: 'msg_conflict_free',
    answers: [{ text: 'hoy', origin: 'supervisor' }, { text: 'mañana', origin: 'other' }]
  }
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha,
    conflicts: [conflictWithOptions, secondConflict]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].questions.length, 1)
    assert.equal(initial.projects[0].conflicts.length, 2)
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '3 preguntas', visible: true, tone: 'neutral'
    })

    // Option reply on conflict -> definitiva: b) no
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body: 'b) no' }),
      { ok: true }
    )
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '2 preguntas', visible: true, tone: 'neutral'
    })

    // Free text at the 500-char limit (limit applies to Denis's text, not the prefix)
    const longFreeText = 'x'.repeat(500)
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict_free', action: 'reply', body: 'x'.repeat(501) }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'invalid_params'
    )
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict_free', action: 'reply', body: longFreeText }),
      { ok: true }
    )
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
    })

    // Question that transitions to conflict between read and send goes out as definitiva
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [
        conflictWithOptions,
        secondConflict,
        { ...fixture.alpha.questions[0], answers: [{ text: 'a) CSV', origin: 'supervisor' }, { text: 'b) JSON', origin: 'tab' }] }
      ]
    }))
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'pará' }),
      { ok: true }
    )
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '0 preguntas', visible: false, tone: 'neutral'
    })

    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'reply', '--id', 'msg_conflict', '--body', 'definitiva: b) no', '--json', '--full'],
      ['orchestration', 'reply', '--id', 'msg_conflict_free', '--body', 'definitiva: ' + longFreeText, '--json', '--full'],
      ['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'definitiva: pará', '--json', '--full']
    ])

    now += 61_000
    const refreshed = await worker.request('pendientes')
    assert.deepEqual(refreshed.projects[0].conflicts, [])
    assert.deepEqual(refreshed.projects[0].questions, [])

    const responderLogs = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.responder')
    assert.equal(responderLogs.length, 4)
    assert.equal(responderLogs[0].definitive, true)
    assert.equal(responderLogs[1].outcome, 'error')
    assert.equal(responderLogs[1].definitive, undefined)
    assert.equal(responderLogs[2].definitive, true)
    assert.equal(responderLogs[3].definitive, true)
    const allLogs = worker.logs.join('\n')
    assert.equal(allLogs.includes('pará'), false)
    assert.equal(allLogs.includes(longFreeText), false)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

test('bot relay still rejects conflicts with closed: conflict without sending a reply', async () => {
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  const env = setupPanelEnv(undefined, false, true, {
    storage: { 'bot:chat': { id: 'home', count: 1 }, [key]: markFor(alphaQuestion, { item: 9 }) }
  })
  env.botResponses({ 'page:': page(item), 'chat:home:page:': page(item), 'item:9': { result: item }, send: sendOk })
  env.beforeBot(() => {
    // Question enters conflict after snapshot read and before answerQuestion runs.
    sourceState(env, {
      ...fixture.alpha,
      questions: [],
      conflicts: [{ ...alphaQuestion, answers: [{ text: 'a) CSV', origin: 'supervisor' }, { text: 'b) JSON', origin: 'tab' }] }]
    })
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(env.readCommands(), [])
    assert.ok(view.bot?.pending.some(row => row.msgId === 'msg_alpha' && row.state === 'rechazada' && row.reason === 'conflicto'))
    assert.ok(commands(env, '--item').some(call => call.args.includes('9') && (call.body ?? '').includes('Hay dos respuestas distintas. Elegí cuál vale en el panel.')))
    const answerEvent = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.answer')
    assert.equal(answerEvent.outcome, 'rejected')
    assert.equal(answerEvent.code, 'question_conflict')
    assert.equal(answerEvent.definitive, undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder rejects a conflict closed between read and send for both reply and resuelta, and keeps it open when send fails', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].conflicts.length, 1)

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [],
      closed_questions: { msg_conflict: { reason: 'resolved', answers: [] } }
    }))
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body: 'sí' }),
      { code: 'conflict', message: 'La pregunta ya se marcó como resuelta. La tuya no se envió.' }
    )
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'resuelta' }),
      { code: 'conflict', message: 'La pregunta ya se marcó como resuelta. La tuya no se envió.' }
    )
    assert.deepEqual(env.readCommands(), [])

    // Restore open conflict and fail the send for both reply and resuelta: conflict stays open.
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    env.setSendExit(1)
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body: 'sí' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'resuelta' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    const after = await worker.request('pendientes')
    assert.equal(after.projects[0].conflicts.length, 1)
    assert.equal(after.projects[0].conflicts[0].msg_id, 'msg_conflict')
    assert.deepEqual(env.host.callsOf('statusBar.update').at(-1), {
      id: 'preguntas', text: '1 pregunta', visible: true, tone: 'neutral'
    })
    const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.responder')
    assert.equal(events[2].outcome, 'error')
    assert.equal(events[2].definitive, true)
    assert.equal(events[3].outcome, 'error')
    assert.equal(events[3].definitive, undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a question or conflict already settled from the panel is rejected even if estado still lists it', async () => {
  const settledMessage = { code: 'conflict', message: 'Esta pregunta ya se respondió o descartó desde el panel.' }
  const env = setupPanelEnv('run_sup_custom')
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body: 'sí' }),
      { ok: true })
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'reply', body: 'no' }), settledMessage)
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_conflict', action: 'resuelta' }), settledMessage)
    assert.equal(env.readCommands().length, 1)

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, conflicts: [] }))
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      { ok: true })
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }),
      { code: 'conflict', message: 'Esta pregunta ya se respondió o descartó desde el panel.' })
    assert.equal(env.readCommands().length, 2)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('adversarial: normal question answered from panel remains visible if it later enters conflict', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({ ...fixture.alpha, conflicts: [] }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.equal(initial.projects[0].questions.length, 1)
    assert.equal(initial.projects[0].conflicts.length, 0)

    // Denis answers the normal question from the panel (sent without definitiva:).
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      { ok: true }
    )

    // Before the orchestrator acts (or under old rules), a tab decision creates a conflict on msg_alpha.
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [{
        ...fixture.alpha.questions[0],
        answers: [
          { text: 'a) CSV', origin: 'other' },
          { text: 'b) JSON', origin: 'tab' }
        ]
      }]
    }))

    now += 61_000
    const refreshed = await worker.request('pendientes')
    assert.equal(refreshed.projects[0].conflicts.length, 1)
    assert.equal(refreshed.projects[0].conflicts[0].msg_id, 'msg_alpha')
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON' }),
      { ok: true }
    )
    assert.deepEqual(env.readCommands().at(-1), ['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'definitiva: b) JSON', '--json', '--full'])
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
})

test('reports channel status from canal and telegram latido, ignores botThresholdMinutes, and uses temp HOME by default', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-canal-state-'))
  const canalPath = join(stateDir, 'canal')
  const tgDir = join(stateDir, 'telegram')
  const latidoPath = join(tgDir, 'latido')
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': () => ({ settings: { botThresholdMinutes: 10 } }),
      'project.list': () => ({ projects: [], truncated: false }),
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountStarted(isolatedWorker(stateDir), { host })
  try {
    const first = await worker.request('pendientes')
    assert.deepEqual(activeChannels(first.channels), ['panel'])
    assert.deepEqual(first.bot, { pending: [], stale: [] })
    await waitForBotRefresh(worker)

    writeFileSync(canalPath, 'panel\n')
    await refreshBotCycle(worker)
    assert.deepEqual(activeChannels((await worker.request('pendientes')).channels), ['panel'])

    writeFileSync(canalPath, 'telegram\n')
    await refreshBotCycle(worker)
    let telegramView = await worker.request('pendientes')
    assert.deepEqual(activeChannels(telegramView.channels), ['telegram'])
    assert.equal(telegramView.channels?.entrega.telegram, 'no')

    mkdirSync(tgDir, { recursive: true })
    writeFileSync(latidoPath, '2026-12-16T12:00:00Z\n')
    await refreshBotCycle(worker)
    telegramView = await worker.request('pendientes')
    assert.deepEqual(activeChannels(telegramView.channels), ['telegram'])
    assert.equal(telegramView.channels?.entrega.telegram, 'no')
    writeFileSync(latidoPath, '2026-12-16T12:00:00Z\ncontrato 2\n')
    const fresh = new Date(Date.now() - 2 * 60_000)
    utimesSync(latidoPath, fresh, fresh)
    await refreshBotCycle(worker)
    telegramView = await worker.request('pendientes')
    assert.deepEqual(activeChannels(telegramView.channels), ['telegram'])
    assert.equal(telegramView.channels?.entrega.telegram, 'si')

    const stale = new Date(Date.now() - 181_000)
    utimesSync(latidoPath, stale, stale)
    await refreshBotCycle(worker)
    telegramView = await worker.request('pendientes')
    assert.deepEqual(activeChannels(telegramView.channels), ['telegram'])
    assert.equal(telegramView.channels?.entrega.telegram, 'no')

    rmSync(canalPath)
    mkdirSync(canalPath)
    await refreshBotCycle(worker)
    assert.equal((await worker.request('pendientes')).channels?.kind, 'invalid')
  } finally {
    await worker.deactivate()
    rmSync(stateDir, { recursive: true, force: true })
  }

  // Verify default HOME resolution without using the user's real $HOME.
  const tempHome = mkdtempSync(join(tmpdir(), 'supervisar-home-'))
  const prevHome = process.env.HOME
  process.env.HOME = tempHome
  try {
    const homeState = join(tempHome, '.local', 'state', 'supervisar')
    mkdirSync(homeState, { recursive: true })
    writeFileSync(join(homeState, 'canal'), 'bot\n')
    const defaultWorker = await mountStarted(main, { host })
    try {
      const view = await defaultWorker.request('pendientes')
      assert.deepEqual(activeChannels(view.channels), ['bot'])
    } finally {
      await defaultWorker.deactivate()
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('bot.refresh logs degraded when the canal file is invalid or the telegram heartbeat cannot be read', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-canal-degraded-'))
  const host = mockHost({
    capabilities,
    results: {
      'project.list': () => ({ projects: [], truncated: false }),
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountStarted(isolatedWorker(stateDir), { host })
  const outcomes = () => worker.logs.map(line => JSON.parse(line)).filter(row => row.event === 'bot.refresh')
    .map(({ outcome, channel_code }) => ({ outcome, channel_code }))
  try {
    await worker.request('pendientes')
    await waitForBotRefresh(worker)
    writeFileSync(join(stateDir, 'canal'), 'invalid\n')
    await refreshBotCycle(worker)
    assert.deepEqual(outcomes().at(-1), { outcome: 'degraded', channel_code: 'invalid_channel_content' })

    writeFileSync(join(stateDir, 'canal'), 'telegram\n')
    mkdirSync(join(stateDir, 'telegram', 'latido'), { recursive: true })
    chmodSync(join(stateDir, 'telegram'), 0)
    await refreshBotCycle(worker)
    assert.deepEqual(outcomes().at(-1), { outcome: 'degraded', channel_code: 'EACCES' })
  } finally {
    if (existsSync(join(stateDir, 'telegram'))) chmodSync(join(stateDir, 'telegram'), 0o700)
    await worker.deactivate()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('bot persists changes even if refresh fails, rejects retry/newChat off bot channel, and rejects storage failures', async () => {
  let failStorageSet = false
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses({ 'page:': { result: { items: [] } }, chats: chatList('home'), 'new-chat': sendOk, send: sendOk })
  const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      if (failStorageSet && method === 'storage.set') {
        throw Object.assign(new Error('fixture: storage write failed'), { code: 'unavailable' })
      }
      return orca.host.call(method, params, options)
    } }
  }, join(env.root, 'scripts/estado'), env.stateDir) }, { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const readOnly = await worker.request('bot')
    assert.equal('saved' in readOnly, false)
    assert.deepEqual(readOnly, { pending: [], stale: [] })
    const noOp = await worker.request('bot', {})
    assert.equal('saved' in noOp, false)
    assert.deepEqual(noOp, { pending: [], stale: [] })

    env.failProjectList(true)
    const degradedRestart = await worker.request('bot', { newChat: true })
    assert.equal('saved' in degradedRestart, false)
    assert.equal(env.host.data().storage['bot:restart'], 'manual')
    const degradedRetry = await worker.request('bot', { retry: 'msg_alpha' })
    assert.equal('saved' in degradedRetry, false)

    env.failProjectList(false)
    failStorageSet = true
    await assert.rejects(
      () => worker.request('bot', { newChat: true }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'unavailable'
    )
    failStorageSet = false

    for (const offBot of [null, 'panel\n', 'telegram\n']) {
      env.setCanal(offBot)
      await assert.rejects(() => worker.request('bot', { newChat: true }), { code: 'conflict' })
      await assert.rejects(() => worker.request('bot', { retry: 'msg_alpha' }), { code: 'conflict' })
    }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('A5: a retry or restart with an invalid canal file reports the invalid choice, not channel_not_bot', async () => {
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    for (const [content, code] of [['invalid\n', 'invalid_channel_content'], ['x'.repeat(100), 'invalid_channel_file']] as const) {
      env.setCanal(content)
      for (const input of [{ newChat: true as const }, { retry: 'msg_alpha' }]) {
        await assert.rejects(() => worker.request('bot', input),
          (err: unknown) => err instanceof Error && /elección.*no es válida/.test(err.message) && /supervisor/.test(err.message))
        const last = worker.logs.map(line => JSON.parse(line)).filter(row => row.event === 'panel.bot').at(-1)
        assert.equal(last.operation, 'leer canal')
        assert.equal(last.code, code)
      }
    }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('responder returns uncertain only for uncertain reply delivery, maps pre-attempt timeout to action_failed, throws uncertain resuelta, and leaves bot unchanged', async () => {
  // 1. Uncertain reply delivery returns { ok: false, uncertain: true, message }, logs uncertain without reply text, and keeps question open.
  const uncertainEnv = setupPanelEnv()
  uncertainEnv.failSendRead()
  const uncertainWorker = await mountStarted(fixtureWorker(uncertainEnv.root), { host: uncertainEnv.host })
  const secretReply = 'secreto_incierto_no_loggear'
  try {
    await uncertainWorker.request('pendientes')
    const result = await uncertainWorker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: secretReply
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.uncertain, true)
      assert.ok(result.message.length > 0)
    }
    const stillOpen = await uncertainWorker.request('pendientes')
    assert.equal(stillOpen.projects[0].questions.map(q => q.msg_id).includes('msg_alpha'), true)
    const logs = uncertainWorker.logs.map(line => JSON.parse(line)).filter(entry => entry.event === 'panel.responder')
    assert.equal(logs.length, 1)
    assert.equal(logs[0].outcome, 'uncertain')
    assert.equal(logs[0].code, 'delivery_uncertain')
    assert.equal(logs[0].cause_code, 'terminal_host_error')
    assert.equal(logs[0].definitive, false)
    assert.equal(uncertainWorker.logs.join('\n').includes(secretReply), false)

    // Uncertain "Ya resuelta" must throw (never return uncertain).
    await assert.rejects(
      () => uncertainWorker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    const lastLog = uncertainWorker.logs.map(line => JSON.parse(line)).filter(entry => entry.event === 'panel.responder').at(-1)
    assert.equal(lastLog.outcome, 'error')
    assert.notEqual(lastLog.code, 'delivery_uncertain')
  } finally {
    await uncertainWorker.deactivate()
    uncertainEnv.cleanup()
  }

  // 2. Timeout prior to attempt (e.g. loadHostContext timeout) throws action_failed, not timeout or uncertain.
  const timeoutEnv = setupPanelEnv()
  let failContextWithTimeout = false
  const timeoutWorker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      if (failContextWithTimeout && method === 'project.list') {
        throw Object.assign(new Error('host context timeout'), { code: 'timeout' })
      }
      return orca.host.call(method, params, options)
    } }
  }, join(timeoutEnv.root, 'scripts/estado'), timeoutEnv.stateDir) }, { host: timeoutEnv.host })
  try {
    await timeoutWorker.request('pendientes')
    failContextWithTimeout = true
    await assert.rejects(
      () => timeoutWorker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    assert.equal(timeoutEnv.readCommands().length, 0)
  } finally {
    await timeoutWorker.deactivate()
    timeoutEnv.cleanup()
  }

  // 3. Bot relay behavior for uncertain reply delivery remains respuesta_sin_confirmar.
  const botEnv = setupPanelEnv(undefined, false, true, { storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9 }) } })
  botEnv.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV') }, send: sendOk })
  botEnv.beforeSend(() => { throw Object.assign(new Error('host timeout'), { code: 'timeout' }) })
  const botWorker = await mountStarted(fixtureWorker(botEnv.root), { host: botEnv.host })
  try {
    const status = await refreshBotCycle(botWorker)
    assert.deepEqual(status.pending, [{ msgId: 'msg_alpha', state: 'respuesta_sin_confirmar' }])
  } finally {
    await botWorker.deactivate()
    botEnv.cleanup()
  }
})

test('Snapshot.complete is false when rows are discarded or workspace status is truncated', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha,
    questions: [null, ...fixture.alpha.questions]
  }))
  const workerDiscarded = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await workerDiscarded.request('pendientes')
    assert.equal(view.incomplete, false)
    assert.equal(view.complete, false)
  } finally {
    await workerDiscarded.deactivate()
  }

  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify(fixture.alpha))
  const workerTruncated = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      const res = await orca.host.call(method, params, options)
      if (method === 'workspace.list') return { ...res, statusTruncated: true }
      return res
    } }
  }, join(env.root, 'scripts/estado'), env.stateDir) }, { host: env.host })
  try {
    const view = await workerTruncated.request('pendientes')
    assert.equal(view.incomplete, false)
    assert.equal(view.complete, false)
  } finally {
    await workerTruncated.deactivate()
    env.cleanup()
  }
})

test('conflict answers carry label computed by estado answer_label and null for ambiguous or optionless questions', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha,
    questions: [],
    conflicts: [
      {
        ...fixture.alpha.questions[0],
        msg_id: 'msg_labels',
        options: ['a) CSV', 'b) JSON', 'c) XML'],
        options_text: 'a) CSV · b) JSON · c) XML',
        answers: [
          { text: 'a', origin: 'supervisor' },
          { text: 'a — aprobado', origin: 'tab' },
          { text: 'JSON', origin: 'other' },
          { text: 'libre', origin: 'other' }
        ]
      },
      {
        ...fixture.alpha.questions[0],
        msg_id: 'msg_ambiguous',
        options: ['a) Igual', 'b) Igual'],
        options_text: 'a) Igual · b) Igual',
        answers: [
          { text: 'Igual', origin: 'supervisor' },
          { text: 'a', origin: 'tab' }
        ]
      },
      {
        ...fixture.alpha.questions[0],
        msg_id: 'msg_no_options',
        options: [],
        options_text: 'texto libre',
        recommended: null,
        answers: [
          { text: 'sí', origin: 'supervisor' },
          { text: 'no', origin: 'tab' }
        ]
      }
    ]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await worker.request('pendientes')
    const [labels, ambiguous, noOptions] = view.projects[0].conflicts
    assert.deepEqual(labels.answers.map(a => a.label), ['a', 'a', 'b', null])
    assert.deepEqual(ambiguous.answers.map(a => a.label), [null, 'a'])
    assert.deepEqual(noOptions.answers.map(a => a.label), [null, null])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('legacy bot:sent marks with trigger fuera or umbral are read without corruption and never resent', async () => {
  for (const legacyTrigger of ['fuera', 'umbral'] as const) {
    const env = setupPanelEnv(undefined, false, true, {
      storage: { [key]: { ...markFor(alphaQuestion, { item: 9 }), trigger: legacyTrigger } }
    })
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
    env.botResponses({ 'item:9': { result: item } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const view = await readAfterBotRefresh(worker)
      assert.deepEqual(view.bot?.pending, [])
      assert.equal(commands(env, 'handoff').length, 0)
      assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
      const refresh = worker.logs.map(line => JSON.parse(line)).find(row => row.event === 'bot.refresh')
      assert.equal(refresh.outcome, 'success')
      assert.equal(refresh.code, undefined)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('REQ-12: closed unconfirmed send marks stay retained for 24h without appearing in status().pending', async () => {
  const closedReports: Array<{ label: string; report: unknown; expectedReason: string }> = [
    { label: 'reply (answered)', report: closedAlpha, expectedReason: 'respondida' },
    { label: 'resolved', report: { ...fixture.alpha, questions: [], closed_questions: { msg_alpha: { reason: 'resolved', answers: [] } } }, expectedReason: 'respondida' },
    { label: 'superseded', report: { ...fixture.alpha, questions: [], closed_questions: { msg_alpha: { reason: 'superseded', answers: [] } } }, expectedReason: 'reemplazada' },
    { label: 'conflict', report: { ...fixture.alpha, questions: [], conflicts: [{ ...alphaQuestion, answers: [{ text: 'a', origin: 'supervisor' }, { text: 'b', origin: 'tab' }] }] }, expectedReason: 'conflicto' }
  ]

  for (const state of ['envio_sin_confirmar', 'enviando'] as const) {
    for (const { label, report, expectedReason } of closedReports) {
      const origin = Date.now()
      mock.timers.enable({ apis: ['Date'], now: origin })
      const env = setupPanelEnv(undefined, false, true, {
        storage: { [key]: markFor(alphaQuestion, { state }) }
      })
      sourceState(env, report)
      env.botResponses({ 'page:': page() })
      const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
      try {
        const view = await readAfterBotRefresh(worker)
        assert.deepEqual(view.bot?.pending, [], `${state} closed by ${label} should not appear in pending`)
        const saved = env.host.data().storage[key] as { closedAt?: number; reason?: string; state?: string } | undefined
        assert.equal(typeof saved?.closedAt, 'number')
        assert.equal(saved?.reason, expectedReason)
        assert.equal(saved?.state, 'envio_sin_confirmar')

        mock.timers.tick(24 * hour)
        assert.deepEqual((await refreshBotCycle(worker)).pending, [])
        assert.equal(env.host.data().storage[key], undefined)
      } finally {
        await worker.deactivate()
        mock.timers.reset()
        env.cleanup()
      }
    }
  }

  // Gone/fallen project with envio_sin_confirmar also disappears from pending while retained for 24h.
  const goneEnv = setupPanelEnv(undefined, false, true, {
    storage: { [key]: markFor(alphaQuestion, { project: 'gone', state: 'envio_sin_confirmar' }) }
  })
  goneEnv.botResponses({ 'page:': page() })
  const goneWorker = await mountStarted(fixtureWorker(goneEnv.root), { host: goneEnv.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(goneWorker)).bot?.pending, [])
    const saved = goneEnv.host.data().storage[key] as { closedAt?: number } | undefined
    assert.equal(typeof saved?.closedAt, 'number')
  } finally {
    await goneWorker.deactivate()
    goneEnv.cleanup()
  }

  // Closed respuesta_sin_confirmar, closed rechazada, and open envio_sin_confirmar remain in pending.
  const gammaQuestion = { ...alphaQuestion, msg_id: 'msg_gamma' }
  const preservedEnv = setupPanelEnv(undefined, false, true, {
    beta: true,
    storage: {
      'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9, state: 'enviado', answer: 'respuesta_sin_confirmar', closedAt: Date.now(), reason: 'respondida' }),
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', state: 'envio_sin_confirmar' }),
      'bot:sent:msg_gamma': markFor(gammaQuestion, { item: 11, state: 'enviado', answer: 'rechazada', choiceEventId: 'e3', noted: true, closedAt: Date.now(), reason: 'respondida' })
    }
  })
  sourceState(preservedEnv, {
    ...closedAlpha,
    closed_questions: { ...closedAlpha.closed_questions, msg_gamma: { reason: 'answered', answers: ['b) JSON'], origin: 'other' } }
  })
  preservedEnv.botResponses({
    ...openHome,
    'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'needs_you') },
    'item:11': { result: mockItem(gammaQuestion, 'home', 11, 'b) JSON', 'needs_you') },
    send: sendOk
  })
  const preservedWorker = await mountStarted(fixtureWorker(preservedEnv.root), { host: preservedEnv.host })
  try {
    const view = await readAfterBotRefresh(preservedWorker)
    const pending = [...(view.bot?.pending ?? [])].sort((a, b) => a.msgId.localeCompare(b.msgId))
    assert.deepEqual(pending, [
      { msgId: 'msg_alpha', state: 'respuesta_sin_confirmar', reason: 'respondida' },
      { msgId: 'msg_beta', state: 'envio_sin_confirmar' },
      { msgId: 'msg_gamma', state: 'rechazada', reason: 'respondida' }
    ])
    const retried = await preservedWorker.request('bot', { retry: 'msg_beta' })
    assert.equal(retried.pending.some(row => row.msgId === 'msg_beta'), false)
    assert.equal(commands(preservedEnv, 'handoff').some(call => call.args.includes('msg_beta')), true)
  } finally {
    await preservedWorker.deactivate()
    preservedEnv.cleanup()
  }
})

test('REQ-2: panel and bot replies record reply_id and canal in respuestas.jsonl, resolving git-common-dir for worktrees', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    beta: true,
    storage: {
      'bot:chat': { id: 'home', count: 1 },
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10 })
    }
  })
  const itemBeta = mockItem(betaQuestion, 'home', 10, '  El lunes  ', 'needs_you', 'beta')
  env.botResponses({ ...openHome, 'page:': page(itemBeta), 'item:10': { result: itemBeta } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }), { ok: true })
    await readAfterBotRefresh(worker)

    const alphaLines = readFileSync(join(env.alpha, '.git/supervisar/respuestas.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(alphaLines.length, 1)
    assert.match(alphaLines[0].reply_id, /^msg_[0-9a-f]{12}$/)
    assert.equal(alphaLines[0].canal, 'panel')

    const betaLines = readFileSync(join(env.root, 'beta/.git/supervisar/respuestas.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(betaLines.length, 1)
    assert.match(betaLines[0].reply_id, /^msg_[0-9a-f]{12}$/)
    assert.equal(betaLines[0].canal, 'bot')
    assert.notEqual(alphaLines[0].reply_id, betaLines[0].reply_id)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  const wtRoot = mkdtempSync(join(tmpdir(), 'supervisar-wt-'))
  const mainRepo = join(wtRoot, 'main-repo')
  const wtPath = join(wtRoot, 'wt-alpha')
  mkdirSync(mainRepo)
  execFileSync('git', ['init', '-q', '-b', 'main', mainRepo])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: mainRepo })
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/wt', wtPath], { cwd: mainRepo })
  mkdirSync(join(mainRepo, '.git/supervisar'))
  writeFileSync(join(mainRepo, '.git/supervisar/run'), 'run_sup_wt')
  writeFileSync(join(wtPath, 'estado.json'), JSON.stringify(fixture.alpha))

  const binDir = join(wtRoot, 'bin')
  mkdirSync(binDir)
  const orcaLog = join(wtRoot, 'orca-commands.jsonl')
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys, uuid
if sys.argv[1:3] not in (["orchestration", "reply"], ["orchestration", "send"]):
    pathlib.Path(os.environ["ORCA_UNMOCKED"]).touch()
    sys.exit(99)
pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(sys.argv[1:]) + "\\n")
if sys.argv[1:3] == ["orchestration", "reply"]:
    print(json.dumps({"ok": True, "result": {"messageId": "msg_" + uuid.uuid4().hex[:12]}}))
`, { mode: 0o755 })
  fixturePath(binDir)
  let lines: string[] = []
  const wtHost = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [{ id: 'wt-alpha', name: 'wt-alpha', kind: 'git', path: wtPath, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: wtRoot, name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ command, title }: { command: string; title: string }) => {
        fixtureTerminal(wtRoot, title === 'Supervisar · respuesta' || title === 'Supervisar · resuelta' || title === 'Supervisar · lectura')
        lines = runFixtureCommand(command, wtRoot, binDir, { ORCA_LOG: orcaLog })
        return { terminalId: 'term_wt' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'statusBar.update': {},
      'storage.keys': { keys: [] }
    }
  })
  mkdirSync(join(wtRoot, 'scripts'))
  writeFileSync(join(wtRoot, 'scripts/estado'), `import pathlib, sys
args = sys.argv[1:]
assert args == ["--json"] or (len(args) == 3 and args[:2] == ["--json", "--pregunta"] and args[2].startswith("msg_"))
print(pathlib.Path("estado.json").read_text())
`)
  const wtWorker = await mountStarted(fixtureWorker(wtRoot), { host: wtHost })
  try {
    await wtWorker.request('pendientes')
    assert.deepEqual(await wtWorker.request('responder', { project: 'wt-alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }), { ok: true })
    const commonLines = readFileSync(join(mainRepo, '.git/supervisar/respuestas.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(commonLines.length, 1)
    assert.match(commonLines[0].reply_id, /^msg_[0-9a-f]{12}$/)
    assert.equal(commonLines[0].canal, 'panel')
    assert.equal(existsSync(join(wtPath, 'supervisar/respuestas.jsonl')), false)
  } finally {
    await wtWorker.deactivate()
    cleanFixture(wtRoot)
  }
})

test('REQ-2: failed orca reply keeps question open with the same error and writes nothing to respuestas.jsonl', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    env.setSendExit(1)
    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed' && err.message === 'No se pudo enviar la respuesta en Orca.'
    )
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    assert.equal(existsSync(join(env.alpha, '.git/supervisar/respuestas.jsonl')), false)
    const after = await worker.request('pendientes')
    assert.equal(after.projects[0].questions[0]?.msg_id, 'msg_alpha')
    const log = worker.logs.map(line => JSON.parse(line)).find(entry => entry.event === 'panel.responder')
    assert.equal(log?.operation, 'orca orchestration reply')
    assert.equal(log?.code, 'orca_command_failed')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

const relayReads = (env: ReturnType<typeof setupPanelEnv>) => ({
  shows: env.botCalls().filter(call => call.args[2] === 'show' && !call.args.includes('--after')).length,
  lists: env.botCalls().filter(call => call.args[1] === 'list').length
})

async function relayReadCase(options: { open: boolean; list?: unknown }) {
  const item = mockItem(alphaQuestion, 'home', 9)
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { chatId: 'home', item: 9, state: 'enviado' }) } })
  if (!options.open) sourceState(env, closedAlpha)
  env.setCanal('telegram\n')
  env.botResponses({ ...openHome, 'page:': page(item), 'item:9': { result: item }, ...(options.list ? { list: options.list } : {}) })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const refresh = worker.logs.map(line => JSON.parse(line)).findLast(row => row.event === 'bot.refresh')
    return { ...relayReads(env), refresh }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
}

test('REQ-14: with telegram chosen the relay does not reread the bot item of a closed question', async () => {
  assert.deepEqual((({ shows, lists }) => ({ shows, lists }))(await relayReadCase({ open: false })), { shows: 0, lists: 0 })
})

test('REQ-14: with telegram chosen and the bot active the relay rereads the item of an open question, asking about the pause once', async () => {
  const { shows, lists } = await relayReadCase({ open: true })
  assert.deepEqual({ shows, lists }, { shows: 1, lists: 1 })
})

test('REQ-14: with the bot paused the relay reads no item', async () => {
  const { shows, lists } = await relayReadCase({ open: true, list: { result: { bots: [{ name: 'Supervisor', paused: true }] } } })
  assert.deepEqual({ shows, lists }, { shows: 0, lists: 1 })
})

test('REQ-14: when the pause query fails the relay keeps reading and logs degraded', async () => {
  const { shows, refresh } = await relayReadCase({ open: true, list: { error: 'boom' } })
  assert.equal(shows, 1)
  assert.equal(refresh.outcome, 'degraded')
  assert.equal(refresh.operation, 'orca bot list')
  assert.equal(refresh.code, 'orca_command_failed')
})

async function closedMarkCase(mark: Parameters<typeof markFor>[1]) {
  const item = mockItem(alphaQuestion, 'home', 9)
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { chatId: 'home', item: 9, ...mark }) } })
  sourceState(env, closedAlpha)
  env.setCanal('telegram\n')
  env.botResponses({ ...openHome, 'page:': page(item), 'item:9': { result: item } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    return { view, stored: env.host.data().storage[key] as { state: string; closedAt?: number } | undefined }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
}

test('REQ-14: a closed mark skipped outside the bot channel keeps its state and only gets closedAt', async () => {
  const { stored } = await closedMarkCase({ state: 'enviado', at: Date.now() - 2 * 60 * 60_000 })
  assert.equal(stored?.state, 'enviado')
  assert.equal(typeof stored?.closedAt, 'number')
})

test('REQ-14: a skipped closed mark is dropped once its retention passed', async () => {
  const { stored } = await closedMarkCase({ state: 'enviado', at: Date.now() - 50 * 60 * 60_000, closedAt: Date.now() - 25 * 60 * 60_000 })
  assert.equal(stored, undefined)
})

for (const answer of ['rechazada', 'respuesta_sin_confirmar']) {
  test(`REQ-14: a ${answer} warning of a closed question does not stay in the panel outside the bot channel`, async () => {
    const { view } = await closedMarkCase({ state: 'enviado', answer, reason: 'reemplazada', closedAt: Date.now() - 60 * 60_000 })
    assert.deepEqual(view.bot?.pending, [])
  })
}

test('REQ-13: a panel reply does not wait for a blocked bot item read of another question', { timeout: 10_000 }, async () => {
  const item = mockItem(alphaQuestion, 'home', 9)
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  env.setCanal('telegram\n')
  env.botResponses({ ...openHome, 'page:': page(item), 'item:9': { result: item } })
  const reading = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const fixture = fixtureWorker(env.root)
  const worker = await mountStarted({ ...fixture, default: (orca: OrcaWorkerApi) => fixture.default({
    ...orca,
    host: { ...orca.host, async call(method, params, options) {
      // Block outside mockHost: worker.request() also waits for every call pending inside mockHost.
      if (method === 'terminal.create' && (params as { command: string }).command.includes('orca bot item show')) {
        reading.resolve()
        await gate.promise
      }
      return orca.host.call(method, params, options)
    } }
  }) }, { host: env.host })
  try {
    await worker.request('pendientes')
    await reading.promise
    assert.deepEqual(await worker.request('responder', { project: 'beta', msg_id: 'msg_beta', action: 'reply', body: 'El lunes' }), { ok: true })
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_beta', '--body', 'El lunes', '--json', '--full']])
    assert.equal(worker.logs.some(line => JSON.parse(line).event === 'bot.refresh'), false, 'the item read is still blocked')
  } finally {
    gate.resolve()
    await worker.deactivate()
    env.cleanup()
  }
})

const activationA = 'a'.repeat(32)
const activationB = 'b'.repeat(32)
function switchBot(env: ReturnType<typeof setupPanelEnv>, active: boolean, id = activationA, anteriores = 'no', desde_ms = 0) {
  env.setCanal('panel\n')
  writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: active ? {
    panel: { id: 'c'.repeat(32), desde_ms: 0, anteriores: 'no', por: 'menu' },
    bot: { id, desde_ms, anteriores, por: 'menu' }
  } : {} }))
}

test('sends only while bot is on', async () => {
  const env = setupPanelEnv(undefined, false, true)
  switchBot(env, false)
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 0)
    switchBot(env, true)
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal((env.host.data().storage[key] as { activation: string }).activation, activationA)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('off bot shows no pending notices and keeps reading published answers; reactivation shows no old notices', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    [key]: { ...markFor(alphaQuestion, { item: 9 }), activation: activationA },
    'bot:sent:msg_beta': { ...markFor(betaQuestion, { project: 'beta', answer: 'respuesta_sin_confirmar' }), activation: activationA }
  } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  switchBot(env, false)
  env.botResponses({ ...openHome, 'item:9': { result: item }, 'page:': page(item) })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot?.pending, [])
    assert.equal(env.readCommands().filter(args => args.includes('reply')).length, 1)
    switchBot(env, true, activationB)
    assert.deepEqual((await refreshBotCycle(worker)).pending, [])
  } finally { await worker.deactivate(); env.cleanup() }
})

test('imported bot activation retains legacy pending notices after canales.json is written', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: {
    [key]: markFor(alphaQuestion, { state: 'envio_sin_confirmar' })
  } })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  const expected = { pending: [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }], stale: [] }
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot, expected)
    env.setCanal('panel\n')
    writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
      bot: { id: '0'.repeat(32), desde_ms: 0, anteriores: 'no', por: 'chat' }
    } }))
    assert.deepEqual(await refreshBotCycle(worker), expected)
    assert.equal(commands(env, 'handoff').length, 0)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('uncertain earlier send is stale, not resent', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: {
    [key]: { ...markFor(alphaQuestion, { state: 'envio_sin_confirmar' }), activation: activationA }
  } })
  switchBot(env, true, activationB, 'si', Date.now())
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(view.bot?.pending, [])
    assert.deepEqual(view.bot?.stale, ['msg_alpha'])
    assert.equal(commands(env, 'handoff').length, 0)
    await worker.request('bot', { retry: 'msg_alpha' })
    assert.equal(commands(env, 'handoff').length, 1)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('invalid canales.json sends nothing', async () => {
  const env = setupPanelEnv(undefined, false, true)
  env.botResponses(openHome)
  writeFileSync(join(env.stateDir, 'canales.json'), '{')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.equal((await readAfterBotRefresh(worker)).channels?.kind, 'invalid')
    assert.equal(commands(env, 'handoff').length, 0)
    writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 3, activos: {} }))
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 0)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('cuts by activation in the relay and sends earlier ones once on si', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true })
  const cutoff = Date.parse(betaQuestion.created_at)
  switchBot(env, true, activationA, 'pendiente', cutoff)
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args[9]), ['msg_beta'])
    switchBot(env, true, activationA, 'si', cutoff)
    await refreshBotCycle(worker)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args[9]), ['msg_beta', 'msg_alpha'])
    await refreshBotCycle(worker)
    assert.deepEqual(commands(env, 'handoff').map(call => call.args[9]), ['msg_beta', 'msg_alpha'])
  } finally { await worker.deactivate(); env.cleanup() }
})

test('respects QUESTIONS_PER_CHAT with bot activation', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    'bot:chat': { id: 'home', count: 11 }
  } })
  switchBot(env, true)
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.deepEqual(env.host.data().storage['bot:chat'], { id: 'home', count: 12 })
  } finally { await worker.deactivate(); env.cleanup() }
})

test('rejects unknown canales input', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    for (const input of [
      { op: 'prender', canal: 'panel', extra: 'private-input' },
      { op: 'apagar', canal: 'unknown' },
      { op: 'anteriores', canal: 'bot', id: 'bad', respuesta: 'si' },
      { op: 'prender', canal: 'bot', id: '0'.repeat(32) }
    ]) await assert.rejects(worker.request('canales', input as never), { code: 'invalid_params' })
    assert.equal(existsSync(join(env.stateDir, 'canales.json')), false)
    const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.channels')
    assert.equal(events.length, 4)
    assert.ok(events.every(event => event.outcome === 'rejected' && event.code === 'invalid_input' && event.id))
    assert.equal(worker.logs.some(line => line.includes('private-input')), false)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('runs bundled canal with --por menu and returns reread state', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const result = await worker.request('canales', { op: 'prender', canal: 'telegram' })
    assert.equal(result.kind, 'ok')
    assert.equal(result.activos.telegram?.por, 'menu')
    assert.equal(result.activos.telegram?.anteriores, 'pendiente')
    assert.equal(result.entrega.telegram, 'no')
    assert.ok(result.activos.panel)
    assert.equal(JSON.parse(readFileSync(join(env.stateDir, 'canales.json'), 'utf8')).activos.telegram.id, result.activos.telegram?.id)
    assert.deepEqual((await worker.request('pendientes')).channels?.activos, result.activos)
    const off = await worker.request('canales', { op: 'apagar', canal: 'telegram' })
    assert.equal(off.activos.telegram, undefined)
    const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.channels')
    assert.deepEqual(events.map(({ op, canal, outcome }) => ({ op, canal, outcome })), [
      { op: 'prender', canal: 'telegram', outcome: 'success' },
      { op: 'apagar', canal: 'telegram', outcome: 'success' }
    ])
  } finally { await worker.deactivate(); env.cleanup() }
})

test('changing channels uses process directly without opening a terminal when CLI is available', async () => {
  await withResponseTransport('process', async (env, worker) => {
    const result = await worker.request('canales', { op: 'prender', canal: 'telegram' })
    assert.equal(result.kind, 'ok')
    assert.equal(result.activos.telegram?.por, 'menu')
    assert.equal(JSON.parse(readFileSync(join(env.stateDir, 'canales.json'), 'utf8')).activos.telegram.id, result.activos.telegram?.id)
    assert.equal(env.host.callsOf('terminal.create').length, 0)
    const okEvent = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.channels' && event.outcome === 'success')
    assert.equal(okEvent.transport, 'process')
    assert.equal(typeof okEvent.duration_ms, 'number')
    assert.ok(okEvent.duration_ms >= 0)

    writeFileSync(join(env.stateDir, 'canales.json'), '{')
    await assert.rejects(worker.request('canales', { op: 'prender', canal: 'panel' }), /no es válido/)
    const errEvent = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'panel.channels' && event.outcome === 'error')
    assert.equal(errEvent.code, 'invalid_channels')
    assert.equal(errEvent.transport, 'process')
    assert.equal(typeof errEvent.duration_ms, 'number')
    assert.ok(errEvent.duration_ms >= 0)
  })
})

test('reports failure when canal exits non-zero', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.stateDir, 'canales.json'), '{')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await assert.rejects(worker.request('canales', { op: 'prender', canal: 'panel' }), { code: 'action_failed' })
    assert.equal(readFileSync(join(env.stateDir, 'canales.json'), 'utf8'), '{')
  } finally { await worker.deactivate(); env.cleanup() }
})

test('exit 3 reports vencida', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await assert.rejects(worker.request('canales', { op: 'anteriores', canal: 'telegram', id: '0'.repeat(32), respuesta: 'si' }), /venció/)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('snapshot counts earlier open questions per pending activation', async () => {
  const env = setupPanelEnv(undefined, false, false, { beta: true })
  const id = '1'.repeat(32)
  writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
    telegram: { id, desde_ms: Date.parse('2026-12-08T14:00:00Z'), anteriores: 'pendiente', por: 'menu' }
  }}))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await worker.request('pendientes')).channels?.pendientes, [{ canal: 'telegram', id, cantidad: 1 }])
  } finally { await worker.deactivate(); env.cleanup() }
})

test('pending counts exclude published questions and verify both active external channels', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: {
    'bot:sent:msg_alpha': markFor(alphaQuestion)
  }})
  const id = '2'.repeat(32)
  const cut = Date.parse('2026-12-08T14:00:00Z')
  writeFileSync(join(env.stateDir, 'canal'), 'panel\n')
  writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
    bot: { id, desde_ms: cut + 1, anteriores: 'pendiente', por: 'menu' },
    telegram: { id: '3'.repeat(32), desde_ms: cut + 1, anteriores: 'pendiente', por: 'menu' }
  }}))
  env.setLatido(0)
  writeFileSync(join(env.stateDir, 'telegram/latido'), 'contrato 2\n')
  writeFileSync(join(env.stateDir, 'telegram/mensajes.json'), JSON.stringify({ messages: {
    '123:1': { msg_id: 'msg_alpha' }
  }}))
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const initial = await worker.request('pendientes')
    assert.deepEqual(initial.channels?.pendientes, [
      { canal: 'bot', id, cantidad: 1 },
      { canal: 'telegram', id: '3'.repeat(32), cantidad: 1 }
    ])
    const updated = await readAfterBotRefresh(worker)
    assert.deepEqual(updated.channels?.entrega, { bot: 'si', telegram: 'si' })
  } finally { await worker.deactivate(); env.cleanup() }
})

test('snapshot hides bot notices immediately after an activation changes', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: {
    'bot:sent:msg_alpha': markFor(alphaQuestion, { state: 'envio_sin_confirmar' })
  } })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.equal((await readAfterBotRefresh(worker)).bot?.pending.length, 1)
    env.setCanal('panel\n')
    writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
      bot: { id: '4'.repeat(32), desde_ms: Date.now(), anteriores: 'pendiente', por: 'menu' }
    }}))
    assert.deepEqual((await worker.request('pendientes')).bot, { pending: [], stale: [] })
  } finally { await worker.deactivate(); env.cleanup() }
})

function activeChannels(channels: import('../src/protocol').ChannelsView | undefined) {
  return channels?.kind === 'ok' ? Object.keys(channels.activos) : undefined
}

test('idle active bot without Inicio verifies delivery without polling or failing', async () => {
  const env = setupPanelEnv(undefined, false, true)
  switchBot(env, true)
  env.botResponses({ chats: { result: { chats: [] } } })
  const logs: string[] = []
  let lines: string[] = []
  const relay = botRelay({
    host: { call: async (method: string, params: { command: string }) => {
      if (method === 'storage.keys') return { keys: [] }
      if (method === 'storage.get') return { value: null }
      if (method === 'terminal.create') {
        lines = runFixtureCommand(params.command, env.root, join(env.root, 'bin'))
        return { terminalId: 'term_test' }
      }
      if (method === 'terminal.read') return { lines, truncated: false }
      if (method === 'terminal.close') return { closed: true }
      throw new Error('unexpected host call: ' + method)
    } },
    log: (line: string) => logs.push(line)
  } as unknown as OrcaWorkerApi, new Set(), async () => { throw new Error('unexpected answer') },
  () => { throw new Error('unexpected read') }, new Set(), env.stateDir)
  try {
    await relay.refresh({ view: { projects: [], incomplete: false, complete: true },
      settings: {}, watched: [], workspaceId: 'local-folder', unreadable: new Set(),
      projects: [], mail: [], complete: true }, 'idle')
    assert.equal(relay.delivery(activationA), false)
    assert.equal(relay.needsPoll(), false)
    assert.equal(logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.refresh').outcome, 'success')
  } finally { env.cleanup() }
})

test('channels reject extra fields at root and activation', async () => {
  const env = setupPanelEnv()
  const bot = { id: activationA, desde_ms: 0, anteriores: 'no', por: 'menu' }
  try {
    for (const data of [
      { version: 2, activos: { bot }, extra: true },
      { version: 2, activos: { bot: { ...bot, extra: true } } }
    ]) {
      writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify(data))
      assert.equal((await readChannels(env.stateDir)).kind, 'invalid')
    }
  } finally { env.cleanup() }
})

test('invalid channel state has distinct message and log code', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.stateDir, 'canales.json'), '{')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await assert.rejects(worker.request('canales', { op: 'prender', canal: 'panel' }), /El estado de canales no es válido; elegí un canal desde el chat del supervisor./)
    assert.ok(worker.logs.map(line => JSON.parse(line)).some(event => event.event === 'panel.channels' && event.code === 'invalid_channels'))
  } finally { await worker.deactivate(); env.cleanup() }
})

test('unreadable Telegram delivery and publication log causes and leave count unknown', async () => {
  const env = setupPanelEnv()
  writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
    telegram: { id: activationA, desde_ms: Date.now(), anteriores: 'pendiente', por: 'menu' }
  } }))
  writeFileSync(join(env.stateDir, 'telegram'), '')
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const channels = (await worker.request('pendientes')).channels
    assert.equal(channels?.entrega.telegram, 'sin verificar')
    assert.deepEqual(channels?.pendientes, [{ canal: 'telegram', id: activationA, cantidad: null }])
    const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'panel.channels' && event.outcome === 'degraded')
    assert.ok(events.some(event => event.operation === 'leer publicaciones anteriores' && event.code === 'ENOTDIR'))
    assert.ok(events.some(event => event.operation !== 'leer publicaciones anteriores' && event.code === 'ENOTDIR'))
  } finally { await worker.deactivate(); env.cleanup() }
})

test('bot sends new question while Telegram is also active', async () => {
  const env = setupPanelEnv(undefined, false, true)
  const bot = { id: activationA, desde_ms: Date.parse(alphaQuestion.created_at), anteriores: 'pendiente', por: 'menu' }
  writeFileSync(join(env.stateDir, 'canales.json'), JSON.stringify({ version: 2, activos: {
    bot, telegram: { ...bot, id: activationB }
  } }))
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
  } finally { await worker.deactivate(); env.cleanup() }
})

function externalCanal(env: ReturnType<typeof setupPanelEnv>, ...args: string[]) {
  return runFixtureCommand(['python3', fileURLToPath(new URL('../scripts/canal', import.meta.url)), ...args, '--json'].join(' '),
    env.root, join(env.root, 'bin'), { HOME: env.root })
}

test('disable during actual handoff stops the remaining batch and survives restart', async () => {
  const env = setupPanelEnv(undefined, false, true, { beta: true, storage: { 'bot:chat': { id: 'home', count: 1 } } })
  switchBot(env, true)
  env.botResponses(openHome)
  let changed = false
  env.beforeBot(command => {
    if (!changed && command.includes('orchestration send')) {
      changed = true
      switchBot(env, false)
    }
  })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.ok(changed)
    assert.equal(commands(env, 'handoff').length, 1)
    await worker.deactivate()
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    switchBot(env, true, activationB, 'pendiente', Date.now())
    assert.deepEqual(await refreshBotCycle(worker), { pending: [], stale: [] })
    assert.equal(commands(env, 'handoff').length, 1)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('panel confirmation competes with chat and Telegram, old yes is rejected', async () => {
  const env = setupPanelEnv(undefined, false, true, { canal: 'panel\n' })
  env.botResponses(openHome)
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const first = await worker.request('canales', { op: 'prender', canal: 'bot' })
    assert.equal(first.kind, 'ok')
    const id = first.activos.bot!.id
    externalCanal(env, 'prender', 'telegram', '--por', 'telegram')
    const decision = { op: 'anteriores', canal: 'bot', id, respuesta: 'si' } as const
    await worker.request('canales', decision)
    await assert.rejects(worker.request('canales', decision), /venció/)
    externalCanal(env, 'apagar', 'bot', '--por', 'chat')
    externalCanal(env, 'prender', 'bot', '--por', 'telegram')
    await assert.rejects(worker.request('canales', decision), /venció/)
    await worker.deactivate()
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    const state = (await worker.request('pendientes')).channels!
    assert.equal(state.kind, 'ok')
    assert.notEqual(state.activos.bot!.id, id)
    assert.equal(state.activos.bot!.anteriores, 'pendiente')
    assert.ok(state.activos.telegram)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('off legacy bot still answers published item once after migration and restart', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: {
    [key]: markFor(alphaQuestion, { item: 9 })
  } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  env.botResponses({ ...openHome, 'item:9': { result: item }, 'page:': page(item) })
  externalCanal(env, 'apagar', 'bot', '--por', 'chat')
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    assert.deepEqual((await readAfterBotRefresh(worker)).bot, { pending: [], stale: [] })
    assert.equal(env.readCommands().filter(args => args.includes('reply')).length, 1)
    await worker.deactivate()
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().filter(args => args.includes('reply')).length, 1)
    assert.equal(commands(env, 'handoff').length, 0)
  } finally { await worker.deactivate(); env.cleanup() }
})

test('passes --pregunta only when verifying a single reply, not on periodic reads', async () => {
  const env = setupPanelEnv()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  const argsFile = join(env.root, 'estado-args.jsonl')
  const readArgs = () => readFileSync(argsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  try {
    await worker.request('pendientes')
    assert.deepEqual(readArgs(), [['--json']])
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV'
    }), { ok: true })
    assert.deepEqual(readArgs(), [['--json'], ['--json', '--pregunta', 'msg_alpha']])
  } finally { await worker.deactivate(); env.cleanup() }
})

test('reinicio del plugin: texto libre igual al escrito en el ítem confirma como respondida', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    storage: {
      'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9, answer: 'respondiendo', choiceEventId: 'e3' })
    }
  })
  sourceState(env, {
    ...fixture.alpha,
    questions: [{ ...alphaQuestion, free_text: 'mejor el lunes' }],
    conflicts: []
  })
  const item = mockItem(alphaQuestion, 'home', 9, 'mejor el\nlunes', 'needs_you')
  env.botResponses({ 'item:9': { result: item }, send: { result: {} } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const saved = env.host.data().storage['bot:sent:msg_alpha'] as Record<string, unknown> | undefined
    assert.equal(saved?.answer, 'respondida')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('marca vieja sin título y opción cortada a 149 más … manda la opción entera y el texto libre', async () => {
  const longOption = 'a) ' + 'palabra '.repeat(25).trimEnd()
  const oldButton = longOption.slice(0, 149) + '…'
  const oldQuestion = { ...alphaQuestion, options: [longOption, 'b) Esperar'] }
  const oldAsk = 'alpha: ' + oldQuestion.question
  const oldDescription = [
    'Mensaje original: ' + oldQuestion.msg_id,
    'Proyecto: alpha',
    'Pregunta: ' + oldQuestion.question,
    'Opciones:',
    ...oldQuestion.options
  ].join('\n')
  const oldPublication = { ask: oldAsk, buttons: [oldButton, 'b) Esperar'], description: oldDescription }
  const makeOldItem = (choiceText: string) => ({
    item: { number: 9, chat: { id: 'home' }, status: 'needs_you', description: oldDescription },
    events: [
      { id: 'e1', kind: 'made', actor: { kind: 'bot' }, data: { title: oldAsk, description: oldDescription } },
      { id: 'e2', kind: 'commented', actor: { kind: 'bot' },
        data: { ask: { questions: [{ prompt: oldAsk, options: oldPublication.buttons.map(label => ({ label })) }] } } },
      { id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { text: choiceText, answers: 'e2' } }
    ]
  })
  for (const [choiceText, expectedBody] of [
    [oldButton, longOption],
    ['mejor el\nlunes', 'mejor el lunes']
  ]) {
    const env = setupPanelEnv(undefined, false, true, {
      storage: {
        'bot:sent:msg_alpha': {
          msgId: oldQuestion.msg_id, activation: '0'.repeat(32), project: 'alpha', chatId: 'home',
          trigger: 'canal', at: Date.now(), state: 'enviado', item: 9, publication: oldPublication
        }
      }
    })
    sourceState(env, { ...fixture.alpha, questions: [oldQuestion] })
    env.botResponses({ 'item:9': { result: makeOldItem(choiceText) } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', expectedBody, '--json', '--full']])
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('reinicio del plugin: texto libre no debe confirmar como respondida una respuesta respondiendo del bot', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    storage: {
      'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9, answer: 'respondiendo', choiceEventId: 'e3' })
    }
  })
  sourceState(env, {
    ...fixture.alpha,
    questions: [{ ...alphaQuestion, free_text: 'no sé todavía' }],
    conflicts: []
  })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'needs_you')
  env.botResponses({ 'item:9': { result: item }, send: { result: {} } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const saved = env.host.data().storage['bot:sent:msg_alpha'] as Record<string, unknown> | undefined
    assert.equal(
      saved?.answer,
      'respuesta_sin_confirmar',
      'bot-worker marcó como respondida una elección en tránsito del bot solo porque llegó un texto libre'
    )
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('texto libre largo desde chat/CLI no debe romper el frame PTY de todo el proyecto', async () => {
  const openOther = { ...alphaQuestion, msg_id: 'msg_other', question: '¿Seguimos con deploy?' }
  const env = setupPanelEnv()
  sourceState(env, {
    ...fixture.alpha,
    questions: [
      { ...alphaQuestion, free_text: 'x'.repeat(25_000) },
      openOther
    ],
    conflicts: []
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await worker.request('pendientes')
    assert.equal(
      view.projects[0].error,
      undefined,
      `un texto libre largo dejó ilegible todo el proyecto: ${view.projects[0].error}`
    )
    assert.deepEqual(
      view.projects[0].questions.map(q => q.msg_id),
      ['msg_other'],
      'la otra pregunta abierta del proyecto debería seguir visible'
    )
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('sleeping rows reach the panel, leave once woken, and an estado without them gives none', async () => {
  const results = {
    'agents.list': { agents: [{ terminalId: 'term_sleep', sessionId: 'session-sleep', agent: 'claude', title: 'orq-sleep', state: 'done', stateStartedAt: 0 }] },
    'terminal.focus': { focused: true }
  }
  await withResponseTransport('process', async (env, worker) => {
    const conversations = join(process.env.HOME!, '.claude/projects/sleeping')
    mkdirSync(conversations, { recursive: true })
    writeFileSync(join(conversations, 'session-sleep.jsonl'), '')
    // The tab is already awake, so reopening only focuses it.
    const cli = join(env.root, 'bin/orca')
    writeFileSync(cli, readFileSync(cli, 'utf8').replace('import json, os, pathlib, sys, uuid\n', `import json, os, pathlib, sys, uuid
if sys.argv[1:3] == ["terminal", "list"]:
    print(json.dumps({"ok": True, "result": {"truncated": False, "terminals": [{"handle": "term_sleep", "tabId": "tab", "leafId": "leaf", "ptyId": "pty"}]}}))
    sys.exit(0)
`))
    assert.deepEqual((await worker.request('pendientes')).projects[0].dormidas, [])
    const row = { run: 'run_sleep', msg_id: 'msg_sleep', created_at: '2026-12-22T00:00:00Z', session: 'session-sleep',
      profile: 'claude', worktree: join(env.root, 'alpha'), status: 'inactive', intent: 'intent/sleep/intent.md',
      effort: 'medium', questions: [], terminal: 'term_sleep' }
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, dormidas: [row] }))
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const view = await worker.request('pendientes', { refresh: true }).finally(() => clock.mock.restore())
    assert.deepEqual(view.projects[0].dormidas, [{ ...row, blocked: null }])
    assert.deepEqual(await worker.request('reabrir', { project: 'alpha', run: 'run_sleep' }), { opened: false, focused: true })
    assert.deepEqual((await worker.request('pendientes')).projects[0].dormidas, [])
  }, { results })
})

test('en_espera goes from estado to the panel with its fields, a bad row is dropped and an older estado gives none', async () => {
  await withResponseTransport('process', async (env, worker) => {
    const older = (await worker.request('pendientes')).projects[0]
    assert.equal(older.error, undefined)
    assert.equal('en_espera' in older, false)
    const row = { run: 'run_wait', intent: 'intent/exportar/intent.md', waiting: 'Espera hasta que finalice la revisión' }
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, en_espera: [
      { ...row, body: 'mensaje ajeno' }, { ...row, waiting: 7 }, { ...row, run: 'otro' },
      { run: 'run_short', intent: row.intent }, 'suelta'
    ] }))
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const view = await worker.request('pendientes', { refresh: true }).finally(() => clock.mock.restore())
    assert.equal(view.projects[0].error, undefined)
    assert.deepEqual(view.projects[0].en_espera, [row])
    assert.deepEqual(view.projects[0].questions.map(item => item.msg_id), ['msg_alpha'])
    assert.ok(worker.logs.some(line => line.includes('invalid_waiting')))
    assert.equal(worker.logs.some(line => line.includes(row.waiting)), false)

    const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => view } }) })
    try {
      await ui.toggle({ type: 'Collapsible', label: 'En espera · 1' })
      const item = ui.find({ type: 'ListItem', text: /hasta que finalice la revisión/ })
      assert.ok(item)
      assert.ok(ui.find({ type: 'Text', text: 'exportar' }))
      assert.equal(item.props.onPress, undefined)
    } finally {
      ui.unmount()
    }
  })
})

const waitingRow = (run: string, msg_id?: string) => ({ run, intent: 'intent/exportar/intent.md',
  waiting: 'Espera tu respuesta: ¿Seguimos?', te_toca: true, ...(msg_id && { waiting_msg: msg_id }) })

async function withWaiting(report: object, run: (
  env: ReturnType<typeof setupPanelEnv>, worker: Awaited<ReturnType<typeof mountWorker>>
) => Promise<void>) {
  await withResponseTransport('process', async (env, worker) => {
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, caidos: [], suspendidos: [], ...report }))
    await run(env, worker)
  })
}

async function panelShows(view: unknown) {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => view } }) })
  try {
    return { empty: ui.find({ type: 'EmptyState' })?.label, waiting: ui.find({ type: 'Collapsible', label: /^En espera/ }) !== null }
  } finally {
    ui.unmount()
  }
}

const [alphaAsked] = fixture.alpha.questions
const [alphaClash] = fixture.alpha.conflicts
for (const [name, report, input] of [
  ['answering the only question', { conflicts: [] }, { msg_id: alphaAsked.msg_id, action: 'reply', body: 'a) CSV' }],
  ['Ya resuelta', { conflicts: [] }, { msg_id: alphaAsked.msg_id, action: 'resuelta' }],
  ['resolving a conflict', { questions: [] }, { msg_id: alphaClash.msg_id, action: 'reply', body: 'sí' }]
] as const) {
  test(name + ' takes its waiting row out of the view at once', async () => {
    await withWaiting({ ...report, en_espera: [waitingRow('run_wait', input.msg_id)] }, async (_env, worker) => {
      assert.equal((await worker.request('pendientes')).projects[0].en_espera!.length, 1)
      await worker.request('responder', { project: 'alpha', ...input })
      const view = await worker.request('pendientes')
      assert.deepEqual(view.projects[0].en_espera, [])
      assert.deepEqual(await panelShows(view), { empty: 'Nadie te necesita', waiting: false })
    })
  })
}

test('only the waiting row naming what left the view goes, and a later read can bring it back', async () => {
  const second = { ...alphaAsked, msg_id: 'msg_second' }
  const rows = [waitingRow('run_first', alphaAsked.msg_id), waitingRow('run_second', second.msg_id), waitingRow('run_old')]
  await withWaiting({ questions: [alphaAsked, second], conflicts: [], en_espera: rows }, async (env, worker) => {
    await worker.request('pendientes')
    await worker.request('responder', { project: 'alpha', msg_id: alphaAsked.msg_id, action: 'reply', body: 'a) CSV' })
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].questions.map(item => item.msg_id), ['msg_second'])
    assert.deepEqual(view.projects[0].en_espera, rows.slice(1))

    // Nobody read the answer: estado no longer lists the question, and the row is true again.
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [], conflicts: [], en_espera: rows }))
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const reread = await worker.request('pendientes', { refresh: true }).finally(() => clock.mock.restore())
    assert.deepEqual(reread.projects[0].en_espera, rows)
  })
})

test('a conflict on an answered question keeps its waiting row until it is resolved', async () => {
  await withWaiting({ conflicts: [], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }, async (env, worker) => {
    await worker.request('pendientes')
    await worker.request('responder', { project: 'alpha', msg_id: alphaAsked.msg_id, action: 'reply', body: 'a) CSV' })
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [],
      conflicts: [{ ...alphaAsked, answers: alphaClash.answers }], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }))
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const view = await worker.request('pendientes', { refresh: true }).finally(() => clock.mock.restore())
    assert.equal(view.projects[0].conflicts.length, 1)
    assert.equal(view.projects[0].en_espera!.length, 1)
  })
})

test('a question already answered in its tab does not leave Te toca algo más abajo for it', async () => {
  await withWaiting({ conflicts: [], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }, async (env, worker) => {
    await worker.request('pendientes')
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => worker.request('pendientes'),
      responder: input => worker.request('responder', input as never)
    } }) })
    try {
      // Denis answers in the orchestrator's tab while the panel still shows the question.
      writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [], conflicts: [],
        caidos: [], suspendidos: [], closed_questions: { msg_alpha: { reason: 'answered', answers: ['a) CSV'], origin: 'tab' } } }))
      await ui.press({ type: 'ListItem', text: /¿Importamos los datos\?/ })
      await ui.press({ type: 'ListItem', text: /^b\) JSON/ })
      for (let tries = 0; tries < 100 && !ui.find({ type: 'EmptyState' }); tries++) await new Promise(resolve => setTimeout(resolve, 50))
      assert.ok(ui.find({ type: 'Callout', text: /Ya la habías respondido en su pestaña/ }))
      assert.notEqual(ui.find({ type: 'EmptyState' })?.label, 'Te toca algo más abajo')
    } finally {
      ui.unmount()
    }
  })
})

test('Ya resuelta on a question already answered in its tab takes its waiting row out and updates the bar', async () => {
  await withWaiting({ conflicts: [], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }, async (env, worker) => {
    await worker.request('pendientes')
    const statusCount = () => env.host.callsOf('statusBar.update').length
    const before = statusCount()
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, questions: [], conflicts: [],
      caidos: [], suspendidos: [], closed_questions: { msg_alpha: { reason: 'answered', answers: ['a) CSV'], origin: 'tab' } } }))
    const response = await worker.request('responder', { project: 'alpha', msg_id: alphaAsked.msg_id, action: 'resuelta' })
    assert.equal(response.answered, true)
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].en_espera, [])
    assert.deepEqual(await panelShows(view), { empty: 'Nadie te necesita', waiting: false })
    assert.ok(statusCount() > before)
  })
})

test('reopening a tab drops only its marked en_espera rows whose message is no longer open', async () => {
  const results = {
    'agents.list': { agents: [{ terminalId: 'term_sleep', sessionId: 'session-sleep', agent: 'claude', title: 'orq-sleep', state: 'done', stateStartedAt: 0 }] },
    'terminal.focus': { focused: true }
  }
  await withResponseTransport('process', async (env, worker) => {
    const conversations = join(process.env.HOME!, '.claude/projects/sleeping')
    mkdirSync(conversations, { recursive: true })
    writeFileSync(join(conversations, 'session-sleep.jsonl'), '')
    const cli = join(env.root, 'bin/orca')
    writeFileSync(cli, readFileSync(cli, 'utf8').replace('import json, os, pathlib, sys, uuid\n', `import json, os, pathlib, sys, uuid
if sys.argv[1:3] == ["terminal", "list"]:
    print(json.dumps({"ok": True, "result": {"truncated": False, "terminals": [{"handle": "term_sleep", "tabId": "tab", "leafId": "leaf", "ptyId": "pty"}]}}))
    sys.exit(0)
`))
    const sleepRow = { run: 'run_sleep', msg_id: 'msg_sleep', created_at: '2026-12-22T00:00:00Z', session: 'session-sleep',
      profile: 'claude', worktree: join(env.root, 'alpha'), status: 'inactive', intent: 'intent/sleep/intent.md',
      effort: 'medium', questions: [], terminal: 'term_sleep' }
    const waitUnread = { run: 'run_sleep', intent: 'intent/sleep/intent.md',
      waiting: 'Nadie leyó tu respuesta, hay que despertar la pestaña: ¿Listo?', te_toca: true, waiting_msg: 'msg_unread' }
    const waitOpenQ = { run: 'run_sleep', intent: 'intent/sleep/intent.md',
      waiting: 'Espera tu respuesta: ¿Importamos los datos?', te_toca: true, waiting_msg: alphaAsked.msg_id }
    const waitOpenC = { run: 'run_sleep', intent: 'intent/sleep/intent.md',
      waiting: 'Espera que elijas cuál de tus respuestas vale: ¿Conflicto?', te_toca: true, waiting_msg: alphaClash.msg_id }
    const waitNoMark = { run: 'run_sleep', intent: 'intent/sleep/intent.md',
      waiting: 'Espera revisión', waiting_msg: 'msg_unread' }
    const waitNoMsg = { run: 'run_sleep', intent: 'intent/sleep/intent.md',
      waiting: 'Espera tu respuesta', te_toca: true }
    const waitOther = { run: 'run_other', intent: 'intent/otro/intent.md',
      waiting: 'Nadie leyó tu respuesta, hay que despertar la pestaña: ¿Listo?', te_toca: true, waiting_msg: 'msg_unread' }
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({
      ...fixture.alpha, caidos: [], suspendidos: [], dormidas: [sleepRow],
      en_espera: [waitUnread, waitOpenQ, waitOpenC, waitNoMark, waitNoMsg, waitOther]
    }))
    await worker.request('pendientes')
    assert.deepEqual(await worker.request('reabrir', { project: 'alpha', run: 'run_sleep' }), { opened: false, focused: true })
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].dormidas, [])
    assert.deepEqual(view.projects[0].en_espera, [waitOpenQ, waitOpenC, waitNoMark, waitNoMsg, waitOther])
  }, { results })
})

test('a question already answered with free text in the read keeps the waiting row that names it', async () => {
  const row = waitingRow('run_wait', alphaAsked.msg_id)
  await withWaiting({ questions: [{ ...alphaAsked, free_text: 'mejor mañana' }], conflicts: [], en_espera: [row] }, async (_env, worker) => {
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].questions, [])
    assert.deepEqual(view.projects[0].en_espera, [row])
  })
})

test('REQ-10: the waiting fields go from estado to the panel and an invalid one is dropped without losing its row', async () => {
  const env = setupPanelEnv()
  const row = {
    run: 'run_closed', msg_id: 'msg_alta', created_at: '2026-01-02T10:00:00Z', session: null, profile: 'claude',
    worktree: env.alpha, status: 'inactive', intent: 'intent/exportar/intent.md', questions: []
  }
  const good = { waiting: 'Espera tu respuesta: ¿Seguimos?', te_toca: true, waiting_msg: 'msg_ask', waiting_at: '2026-01-02T11:00:00Z' }
  const bad = { waiting: 7, te_toca: 'sí', waiting_msg: 'otra cosa', waiting_at: 'ayer' }
  const rows = [{ ...row, ...good }, { ...row, run: 'run_bad', ...bad },
    { ...row, run: 'run_orphan', waiting: '', waiting_msg: 'msg_ask', waiting_at: good.waiting_at }]
  writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
    ...fixture.alpha, caidos: rows, suspendidos: rows, dormidas: rows.map(item => ({ ...item, terminal: 'term_sleep' })),
    en_espera: [
      { run: 'run_closed', intent: row.intent, waiting: good.waiting, te_toca: true, waiting_msg: 'msg_ask' },
      { run: 'run_bad', intent: row.intent, waiting: good.waiting, te_toca: 1, waiting_msg: 'otra cosa' }
    ]
  }))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const { projects: [project] } = await worker.request('pendientes')
    const extras = (item: object) => Object.fromEntries(Object.entries(item)
      .filter(([key]) => ['waiting', 'te_toca', 'waiting_msg', 'waiting_at'].includes(key)))
    for (const list of [project.caidos, project.suspendidos, project.dormidas!]) {
      assert.deepEqual(list.map(item => [item.run, extras(item)]),
        [['run_closed', good], ['run_bad', {}], ['run_orphan', {}]])
    }
    assert.deepEqual(project.en_espera!.map(extras), [{ waiting: good.waiting, te_toca: true, waiting_msg: 'msg_ask' }, { waiting: good.waiting }])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

const tabNotice = { terminal: 'term_perm', name: 'orq-importar', kind: 'permiso', since: '2026-12-24T19:00:00Z' }

test('avisos_pestana reaches the panel with its four fields, bad rows are dropped without blocking a reply, and an older estado gives none', async () => {
  await withResponseTransport('process', async (env, worker) => {
    const older = (await worker.request('pendientes')).projects[0]
    assert.equal('avisos_pestana' in older, false)
    writeFileSync(join(env.root, 'alpha/estado.json'), JSON.stringify({ ...fixture.alpha, avisos_pestana: [
      { ...tabNotice, command: 'rm secreto' }, { ...tabNotice, terminal: 'otra' }, { ...tabNotice, kind: 'otro' },
      { ...tabNotice, since: 'ayer' }, { ...tabNotice, name: 'texto ajeno' }, 'suelta'
    ] }))
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const view = await worker.request('pendientes', { refresh: true }).finally(() => clock.mock.restore())
    assert.equal(view.projects[0].error, undefined)
    assert.deepEqual(view.projects[0].avisos_pestana, [tabNotice])
    assert.deepEqual(view.projects[0].questions.map(item => item.msg_id), ['msg_alpha'])
    assert.ok(worker.logs.some(line => line.includes('invalid_notice')))
    assert.equal(worker.logs.some(line => line.includes('rm secreto')), false)
    assert.equal((await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' })).ok, true)
  })
})

test('the bot forwards the open question but no tab notice', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [alphaQuestion], conflicts: [], avisos_pestana: [tabNotice] })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(view.projects[0].avisos_pestana, [tabNotice])
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(JSON.stringify(env.botCalls()).includes(tabNotice.terminal), false)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a panel reply that stays unread warns about it and takes its waiting row away', async () => {
  await withWaiting({ conflicts: [], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }, async (env, worker) => {
    responsePython(env, 'echo \'{"reply_id":"msg_sent","canal":"panel","recorded":true,"en_espera":"recipient_delivery_held"}\'; exit 0')
    const ui = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => worker.request('pendientes'),
      responder: input => worker.request('responder', input)
    } }) })
    try {
      assert.ok(ui.find({ type: 'Collapsible', label: /^En espera/ }))
      await ui.press({ type: 'ListItem', text: /¿Importamos los datos\?/ })
      await ui.press({ type: 'ListItem', text: 'a) CSV' })
      assert.ok(ui.find({ type: 'Callout', text: /Quedó guardada, pero Orca todavía no le avisó/ }))
      // The worker's own view has to drop the row, not only the panel's filter.
      assert.deepEqual((await worker.request('pendientes')).projects[0].en_espera, [])
    } finally { ui.unmount() }
  })
})

test('a read already under way when the reply goes out does not bring the waiting row back', async () => {
  await withWaiting({ conflicts: [], en_espera: [waitingRow('run_wait', alphaAsked.msg_id)] }, async (env, worker) => {
    await worker.request('pendientes')
    const hold = join(env.root, 'hold')
    const held = join(env.root, 'held')
    // The full read takes the report first and answers only once released.
    const estado = join(env.root, 'scripts/estado')
    writeFileSync(estado, readFileSync(estado, 'utf8').replace('print(pathlib.Path("estado.json").read_text())', `import time
report = pathlib.Path("estado.json").read_text()
if args == ["--json"] and os.path.exists(${JSON.stringify(hold)}):
    pathlib.Path(${JSON.stringify(held)}).touch()
    while os.path.exists(${JSON.stringify(hold)}): time.sleep(0.02)
print(report)`))
    writeFileSync(hold, '')
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const reread = worker.request('pendientes', { refresh: true })
    try {
      const limit = Date.now() + 20_000
      while (!existsSync(held) && Date.now() < limit) await new Promise(resolve => setImmediate(resolve))
      assert.ok(existsSync(held), 'the reread is waiting on its report')
      assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: alphaAsked.msg_id, action: 'reply', body: 'a) CSV' }), { ok: true })
    } finally {
      rmSync(hold, { force: true })
      clock.mock.restore()
    }
    for (const view of [await reread, await worker.request('pendientes')]) {
      assert.deepEqual(view.projects[0].questions, [])
      assert.deepEqual(view.projects[0].en_espera, [])
    }
  })
})

const pided = { ...tabNotice, pide: 'correr git push' }
const stuck = { ...pided, terminal: 'term_other', name: 'orq-otro' }
const minute = 60_000
const realTimeout = setTimeout

// The clock runs by hand; the reads behind it use real files, so each step waits in real time.
async function withTabNotices(run: (kit: {
  env: ReturnType<typeof setupPanelEnv>
  worker: Awaited<ReturnType<typeof mountWorker>>
  report: (notices: object[]) => void
  notices: () => Promise<object[]>
  tap: (notice?: { terminal: string; since: string }) => Promise<unknown>
  advance: (ms: number) => Promise<void>
  bar: () => string
  reads: () => number
  focus: (focused: boolean) => void
  remount: () => Promise<void>
}) => Promise<void>) {
  let focused = true
  const env = setupPanelEnv(undefined, false, false, { results: { 'terminal.focus': () => ({ focused }) } })
  const report = (notices: object[]) => sourceState(env,
    { ...fixture.alpha, conflicts: [], caidos: [], suspendidos: [], avisos_pestana: notices })
  report([pided])
  const now = 10_000_000
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const clock = mock.method(performance, 'now', () => Date.now() - now)
  const mounted = () => mountWorker(fixtureWorker(env.root), { host: env.host, events: ['agent.status.changed'] })
  let worker = await mounted()
  const settle = () => new Promise<void>(resolve => realTimeout(resolve, 100))
  try {
    await worker.request('pendientes')
    await run({
      env,
      get worker() { return worker },
      report,
      notices: async () => (await worker.request('pendientes')).projects[0].avisos_pestana!,
      tap: ({ terminal, since } = pided) => worker.request('ir-a-pestana', { terminal, since }),
      advance: async ms => { mock.timers.tick(ms); await settle() },
      bar: () => (env.host.callsOf('statusBar.update').at(-1) as { text: string }).text,
      reads: () => readFileSync(join(env.root, 'estado-args.jsonl'), 'utf8').trim().split('\n').length,
      focus: value => { focused = value },
      remount: async () => { await worker.deactivate(); worker = await mounted() }
    })
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    env.cleanup()
  }
}

const touchedPided = { ...pided, tocado: true }

test('REQ-1: a valid pide reaches the panel and an invalid one drops only that field', async () => {
  await withTabNotices(async ({ worker, report, notices, advance }) => {
    assert.deepEqual(await notices(), [pided])
    const bad = [7, '', '   ', 'x'.repeat(81), 'correr\ngit', 'a\u2028b', null]
      .map((pide, index) => ({ ...tabNotice, terminal: 'term_bad' + index, pide }))
    const wrongKind = { ...pided, terminal: 'term_auto', kind: 'auto_mode' }
    const longest = { ...pided, terminal: 'term_long', pide: 'ñ'.repeat(80) }
    report([...bad, wrongKind, longest])
    await advance(minute + 1)
    const { pide: _pide, ...auto } = wrongKind
    assert.deepEqual(await notices(), [...bad.map(({ pide: _bad, ...item }) => item), auto, longest])
    assert.equal(worker.logs.some(line => line.includes('correr') || line.includes('ñ')), false)
  })
})

test('REQ-3: a tapped notice leaves the view and the bar at once, also after rereading and answering', async () => {
  await withTabNotices(async ({ worker, notices, tap, advance, bar, reads }) => {
    assert.equal(bar(), '2 preguntas')
    const before = reads()
    assert.deepEqual(await tap(), { focused: true })
    assert.equal(bar(), '1 pregunta')
    assert.deepEqual(await notices(), [touchedPided])
    assert.equal(reads(), before)
    assert.ok(worker.logs.some(line => line.includes('"event":"panel.focus"') && line.includes('"hidden":true')))
    assert.equal(worker.logs.some(line => line.includes('git push')), false)
    await advance(minute + 1)
    assert.deepEqual(await notices(), [touchedPided])
    assert.equal(bar(), '1 pregunta')
    await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' })
    assert.deepEqual(await notices(), [touchedPided])
    assert.equal(bar(), '0 preguntas')
  })
})

test('REQ-3: with an old view the panel is answered at once and read right after', async () => {
  await withTabNotices(async ({ notices, tap, advance, report, reads }) => {
    report([pided, stuck])
    await advance(minute + 1)
    await notices()
    await advance(minute + 1)
    const before = reads()
    await tap()
    assert.deepEqual(await notices(), [touchedPided, stuck])
    await advance(0)
    assert.equal(reads(), before + 1)
  })
})

test('REQ-3: a read already under way when the notice is tapped does not bring it back', async () => {
  await withResponseTransport('process', async (env, worker) => {
    sourceState(env, { ...fixture.alpha, conflicts: [], caidos: [], suspendidos: [], avisos_pestana: [pided] })
    await worker.request('pendientes')
    const hold = join(env.root, 'hold')
    const held = join(env.root, 'held')
    // The full read takes the report first and answers only once released.
    const estado = join(env.root, 'scripts/estado')
    writeFileSync(estado, readFileSync(estado, 'utf8').replace('print(pathlib.Path("estado.json").read_text())', `import time
report = pathlib.Path("estado.json").read_text()
if os.path.exists(${JSON.stringify(hold)}):
    pathlib.Path(${JSON.stringify(held)}).touch()
    while os.path.exists(${JSON.stringify(hold)}): time.sleep(0.02)
print(report)`))
    writeFileSync(hold, '')
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const reread = worker.request('pendientes', { refresh: true })
    try {
      const limit = Date.now() + 20_000
      while (!existsSync(held) && Date.now() < limit) await new Promise(resolve => setImmediate(resolve))
      assert.ok(existsSync(held), 'the reread is waiting on its report')
      await worker.request('ir-a-pestana', { terminal: pided.terminal, since: pided.since })
    } finally {
      rmSync(hold, { force: true })
      clock.mock.restore()
    }
    for (const view of [await reread, await worker.request('pendientes')]) {
      assert.deepEqual(view.projects[0].avisos_pestana, [touchedPided])
    }
    assert.equal((env.host.callsOf('statusBar.update').at(-1) as { text: string }).text, '1 pregunta')
  }, { results: { 'terminal.focus': { focused: true } } })
})

test('REQ-3: when Orca does not open the tab the notice stays, and a bad since is rejected', async () => {
  await withTabNotices(async ({ worker, notices, tap, bar, focus }) => {
    focus(false)
    assert.deepEqual(await tap(), { focused: false })
    assert.deepEqual(await notices(), [pided])
    assert.equal(bar(), '2 preguntas')
    for (const since of [7, 'ayer', '', '2026-12-24T19:00:00Z'.padEnd(80, ' ')]) {
      await assert.rejects(() => worker.request('ir-a-pestana', { terminal: 'term_perm', since }),
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 'invalid_params')
    }
  })
})

test('REQ-4: the notice comes back after 3 minutes with no other event', async () => {
  await withTabNotices(async ({ notices, tap, advance, bar, reads }) => {
    await tap()
    const before = reads()
    await advance(3 * minute - 1)
    assert.equal(bar(), '1 pregunta')
    assert.equal(reads(), before)
    await advance(1)
    assert.equal(reads(), before + 1)
    assert.equal(bar(), '2 preguntas')
    assert.deepEqual(await notices(), [pided])
  })
})

test('REQ-4: a read less than a minute old serves the deadline', async () => {
  await withTabNotices(async ({ notices, tap, advance, bar, reads }) => {
    await tap()
    await advance(2.5 * minute)
    await notices()
    const before = reads()
    await advance(0.5 * minute)
    assert.equal(reads(), before)
    assert.equal(bar(), '2 preguntas')
    assert.deepEqual(await notices(), [pided])
  })
})

test('REQ-4: an unblocked tab does not come back', async () => {
  await withTabNotices(async ({ notices, tap, advance, bar, report }) => {
    await tap()
    report([])
    await advance(3 * minute)
    assert.equal(bar(), '1 pregunta')
    assert.deepEqual(await notices(), [])
  })
})

test('REQ-4: when the deadline read fails, the next good one shows the notice', async () => {
  await withTabNotices(async ({ env, notices, tap, advance }) => {
    await tap()
    env.failProjectList(true)
    await advance(3 * minute)
    await assert.rejects(notices)
    env.failProjectList(false)
    await advance(minute + 1)
    assert.deepEqual(await notices(), [pided])
  })
})

test('REQ-4: a failed deadline read shows the notice in the bar at once, marked incomplete', async () => {
  await withTabNotices(async ({ env, notices, tap, advance, bar }) => {
    sourceState(env, { ...fixture.alpha, questions: [], conflicts: [], caidos: [], suspendidos: [], avisos_pestana: [pided] })
    await advance(minute + 1)
    await notices()
    await advance(0)
    await tap()
    assert.equal(bar(), '0 preguntas')
    env.failProjectList(true)
    await advance(3 * minute)
    assert.equal(bar(), '1 pregunta')
    assert.equal((env.host.callsOf('statusBar.update').at(-1) as { tone: string }).tone, 'warning')
    env.failProjectList(false)
    await advance(minute + 1)
    assert.equal(bar(), '1 pregunta')
  })
})

test('REQ-3: Actualizar within 5 seconds of a tap rereads an old view', async () => {
  await withTabNotices(async ({ worker, tap, advance, report, reads }) => {
    await advance(2 * minute)
    report([pided, stuck])
    const before = reads()
    await tap()
    const fresh = await worker.request('pendientes', { refresh: true }) as Snapshot
    assert.equal(reads(), before + 1)
    assert.deepEqual(fresh.projects[0].avisos_pestana, [touchedPided, stuck])
  })
})

test('REQ-4: two notices tapped at different times come back each on its own', async () => {
  await withTabNotices(async ({ notices, tap, advance, report }) => {
    report([pided, stuck])
    await advance(minute + 1)
    await notices()
    await tap()
    await advance(minute)
    await tap(stuck)
    await advance(2 * minute)
    assert.deepEqual(await notices(), [pided, { ...stuck, tocado: true }])
    await advance(minute)
    assert.deepEqual(await notices(), [pided, stuck])
  })
})

test('REQ-5: another since, or a new worker, shows the notice; stopping drops the deadline', async () => {
  await withTabNotices(async kit => {
    const next = { ...pided, since: '2026-12-24T19:00:01Z' }
    await kit.tap()
    kit.report([next])
    await kit.advance(minute + 1)
    assert.deepEqual(await kit.notices(), [next])
    await kit.tap(next)
    await kit.remount()
    assert.deepEqual(await kit.notices(), [next])
    await kit.tap(next)
    await kit.worker.deactivate()
    const before = [kit.reads(), kit.env.host.callsOf('statusBar.update').length]
    await kit.advance(3 * minute)
    assert.deepEqual([kit.reads(), kit.env.host.callsOf('statusBar.update').length], before)
  })
})

test('REQ-5: a tap does not lose the event waiting to be read', async () => {
  await withTabNotices(async ({ worker, tap, advance, reads }) => {
    // Lets the work that follows the first read finish, so the event gets its own timer.
    await advance(0)
    const before = reads()
    await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'fixture:pane', state: 'working' as const, receivedAt: 1 })
    await tap()
    await advance(minute)
    assert.equal(reads(), before + 1)
  })
})

test('REQ-5: same terminal and since with another pide or kind shows right away; unknown notice hides nothing', async () => {
  await withTabNotices(async ({ worker, notices, tap, report, advance, bar }) => {
    await tap()
    assert.deepEqual(await notices(), [touchedPided])
    assert.equal(bar(), '1 pregunta')

    const otherPide = { ...pided, pide: 'editar un archivo' }
    report([otherPide])
    await advance(minute + 1)
    assert.deepEqual(await notices(), [otherPide])
    assert.equal(bar(), '2 preguntas')

    await tap(otherPide)
    assert.deepEqual(await notices(), [{ ...otherPide, tocado: true }])
    const otherKind = { terminal: pided.terminal, name: pided.name, kind: 'auto_mode' as const, since: pided.since }
    report([otherKind])
    await advance(minute + 1)
    assert.deepEqual(await notices(), [otherKind])
    assert.equal(bar(), '2 preguntas')

    const missing = { terminal: 'term_missing', since: pided.since }
    assert.deepEqual(await tap(missing), { focused: true })
    assert.deepEqual(await notices(), [otherKind])
    assert.equal(bar(), '2 preguntas')
    assert.ok(worker.logs.some(line => line.includes('"terminal":"term_missing"') && line.includes('"hidden":false')))
  })
})

test('failed read: tapping the only notice keeps the bar at 1 pregunta with warning tone', async () => {
  await withTabNotices(async ({ env, notices, tap, advance, bar }) => {
    sourceState(env, { ...fixture.alpha, questions: [], conflicts: [], caidos: [], suspendidos: [], avisos_pestana: [pided] })
    await advance(minute + 1)
    await notices()
    assert.equal(bar(), '1 pregunta')
    env.failProjectList(true)
    await advance(minute + 1)
    await assert.rejects(notices)
    await tap()
    assert.equal(bar(), '1 pregunta')
    assert.equal((env.host.callsOf('statusBar.update').at(-1) as { tone: string }).tone, 'warning')
  })
})

test('REQ-3/REQ-4: tapping a notice and its 3-minute return both post pendientes.changed', async () => {
  await withTabNotices(async ({ worker, notices, tap, advance, reads }) => {
    await advance(0)
    const afterTap = worker.posts.length
    await tap()
    assert.deepEqual(worker.posts.slice(afterTap), [{ event: 'pendientes.changed', payload: { ok: true } }])
    await advance(2.5 * minute)
    await notices()
    await advance(0)
    const readsBefore = reads()
    const afterDeadline = worker.posts.length
    await advance(0.5 * minute)
    assert.equal(reads(), readsBefore)
    assert.deepEqual(worker.posts.slice(afterDeadline), [{ event: 'pendientes.changed', payload: { ok: true } }])
  })
})

test('REQ-3: asking pendientes right after a tap while a read is in flight answers without waiting and marks tocado', async () => {
  await withResponseTransport('process', async (env, worker) => {
    sourceState(env, { ...fixture.alpha, conflicts: [], caidos: [], suspendidos: [], avisos_pestana: [pided] })
    await worker.request('pendientes')
    const hold = join(env.root, 'hold')
    const held = join(env.root, 'held')
    const estado = join(env.root, 'scripts/estado')
    writeFileSync(estado, readFileSync(estado, 'utf8').replace('print(pathlib.Path("estado.json").read_text())', `import time
report = pathlib.Path("estado.json").read_text()
if os.path.exists(${JSON.stringify(hold)}):
    pathlib.Path(${JSON.stringify(held)}).touch()
    while os.path.exists(${JSON.stringify(hold)}): time.sleep(0.02)
print(report)`))
    writeFileSync(hold, '')
    const later = performance.now() + 61_000
    const clock = mock.method(performance, 'now', () => later)
    const reread = worker.request('pendientes', { refresh: true })
    try {
      const limit = Date.now() + 20_000
      while (!existsSync(held) && Date.now() < limit) await new Promise(resolve => setImmediate(resolve))
      assert.ok(existsSync(held), 'the reread is waiting on its report')
      await worker.request('ir-a-pestana', { terminal: pided.terminal, since: pided.since })
      let settled = false
      const pending = worker.request('pendientes').then(result => { settled = true; return result })
      const view = await Promise.race([pending, new Promise<undefined>(resolve => realTimeout(() => resolve(undefined), 1_000))])
      assert.ok(settled && view !== undefined, 'pendientes answered while the read was still held')
      assert.deepEqual(view.projects[0].avisos_pestana, [touchedPided])
    } finally {
      rmSync(hold, { force: true })
      clock.mock.restore()
    }
    await reread
  }, { results: { 'terminal.focus': { focused: true } } })
})

const tabDispatchCalls = (env: ReturnType<typeof setupPanelEnv>) =>
  env.botCalls().filter(call => call.args[0] === 'orchestration' &&
    ['run-create', 'task-create', 'dispatch', 'task-update'].includes(call.args[1]))
const linkNoticeCalls = (env: ReturnType<typeof setupPanelEnv>) =>
  env.botCalls().filter(call => call.args[0] === 'orchestration' && call.args[1] === 'send' &&
    call.args.includes('--item') && call.args.includes('Enlazar pestaña'))
const expectedLinkNotice = (item: number, link: string) =>
  `Corré una sola vez "orca bot item link ${item} ${link}", para el ítem ${item}. ` +
  'No cambies su estado, su pregunta, su título ni su descripción, y no lo comentes. ' +
  'Si está cerrado o Orca rechaza el enlace, no hagas nada más. No uses reply ni send.'

test('bot publish creates and completes a tab dispatch without --inject and passes dispatch link in brief', async () => {
  const env = setupPanelEnv(undefined, false, true)
  const question = { ...alphaQuestion, terminal: 'term_a' }
  sourceState(env, { ...fixture.alpha, questions: [question] })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const seq = tabDispatchCalls(env)
    assert.deepEqual(seq.map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update'])
    assert.ok(seq[0].args.includes('--objective') && seq[0].args.includes('bot: ir a la pestaña'))
    assert.ok(seq[1].args.includes('--run') && seq[1].args.includes('run_link_1'))
    assert.ok(seq[1].args.includes('--task-title') && seq[1].args.includes('Ir a la pestaña'))
    assert.ok(seq[2].args.includes('--task') && seq[2].args.includes('task_link_1'))
    assert.ok(seq[2].args.includes('--to') && seq[2].args.includes('term_a'))
    assert.ok(!seq[2].args.includes('--inject'))
    assert.ok(seq[3].args.includes('--id') && seq[3].args.includes('task_link_1'))
    assert.ok(seq[3].args.includes('--status') && seq[3].args.includes('completed'))
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, 'dispatch:ctx_link_1')
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_a')
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') && log.includes('"outcome":"success"')))
    assert.ok(!worker.logs.some(log => log.includes(alphaQuestion.question)))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('bot publish with terminal null does not create a tab dispatch', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, terminal: null }] })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(tabDispatchCalls(env).length, 0)
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, null)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('bot publish proceeds without a link when dispatch fails and never logs question text', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, terminal: 'term_a' }] })
  env.botResponses({ ...openHome, dispatch: { error: 'not_found' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(tabDispatchCalls(env).map(call => call.args[1]), ['run-create', 'task-create', 'dispatch'])
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, null)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, undefined)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') &&
      log.includes('"outcome":"error"') && log.includes('"code":"orca_command_failed"')))
    assert.ok(!worker.logs.some(log => log.includes(alphaQuestion.question)))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('handover links the new tab once, ignores the next cycle and restart, and delivers a later button click', async () => {
  const moved = { ...alphaQuestion, terminal: 'term_b' }
  const env = setupPanelEnv(undefined, false, true, {
    storage: { [key]: { ...markFor(moved, { item: 9 }), tab: 'term_a' } }
  })
  const item = mockItem(moved, 'home', 9)
  sourceState(env, { ...fixture.alpha, questions: [moved] })
  env.botResponses({ ...openHome, 'item:9': { result: item } })
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const seq = tabDispatchCalls(env)
    assert.deepEqual(seq.map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update'])
    assert.ok(seq[1].args.some(arg => /^Ir a la pestaña nueva · \d{2}:\d{2}$/.test(arg)))
    assert.ok(seq[2].args.includes('--to') && seq[2].args.includes('term_b'))
    assert.ok(!seq[2].args.includes('--inject'))
    const notices = linkNoticeCalls(env)
    assert.equal(notices.length, 1)
    assert.ok(notices[0].args.includes('9'))
    assert.equal(notices[0].body, expectedLinkNotice(9, 'dispatch:ctx_link_1'))
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_b')

    await refreshBotCycle(worker)
    assert.equal(tabDispatchCalls(env).length, 4)
    assert.equal(linkNoticeCalls(env).length, 1)

    await worker.deactivate()
    worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    await readAfterBotRefresh(worker)
    assert.equal(tabDispatchCalls(env).length, 4)
    assert.equal(linkNoticeCalls(env).length, 1)

    const clicked = mockItem(moved, 'home', 9, moved.options[0], 'done')
    env.botResponses({ ...openHome, 'item:9': { result: clicked } })
    await refreshBotCycle(worker)
    assert.equal(tabDispatchCalls(env).length, 4)
    assert.equal(linkNoticeCalls(env).length, 1)
    assert.equal(env.readCommands().length, 1)
    assert.ok(env.readCommands()[0].includes(moved.options[0]))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const failStep of ['dispatch', 'send'] as const) {
  test(`handover ${failStep} failure updates only tab, does not fail refresh, and still delivers a later answer`, async () => {
    const moved = { ...alphaQuestion, terminal: 'term_b' }
    const env = setupPanelEnv(undefined, false, true, {
      storage: { [key]: { ...markFor(moved, { item: 9, answer: 'rechazada', reason: 'largo', noted: true }), tab: 'term_a' } }
    })
    const item = mockItem(moved, 'home', 9)
    // Put a second ask without ownerEvent so the item is already reopened while keeping mark.answer/reason/noted untouched.
    item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'bot' },
      data: { ask: { questions: [{ prompt: botBrief(moved, 'alpha').ask, options: botBrief(moved, 'alpha').buttons.map(label => ({ label })) }] } } })
    sourceState(env, { ...fixture.alpha, questions: [moved] })
    env.botResponses({ ...openHome, 'item:9': { result: item }, [failStep]: { error: 'backend_error' } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      const saved = env.host.data().storage[key] as { tab?: string; answer?: string; reason?: string; noted?: boolean }
      assert.equal(saved.tab, 'term_b')
      assert.equal(saved.answer, 'rechazada')
      assert.equal(saved.reason, 'largo')
      assert.equal(saved.noted, true)
      assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') && log.includes('"outcome":"error"')))
      assert.ok(worker.logs.some(log => log.includes('"event":"bot.refresh"') && log.includes('"outcome":"success"')))
      assert.ok(!worker.logs.some(log => log.includes(alphaQuestion.question)))

      // Next cycle does not retry for term_b.
      const before = tabDispatchCalls(env).length
      await refreshBotCycle(worker)
      assert.equal(tabDispatchCalls(env).length, before)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('handover failure on dispatch still allows answering a normal item afterwards', async () => {
  const moved = { ...alphaQuestion, terminal: 'term_b' }
  const env = setupPanelEnv(undefined, false, true, {
    storage: { [key]: { ...markFor(moved, { item: 9 }), tab: 'term_a' } }
  })
  const item = mockItem(moved, 'home', 9)
  sourceState(env, { ...fixture.alpha, questions: [moved] })
  env.botResponses({ ...openHome, 'item:9': { result: item }, dispatch: { error: 'backend_error' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_b')
    assert.equal(linkNoticeCalls(env).length, 0)
    const clicked = mockItem(moved, 'home', 9, moved.options[0], 'done')
    env.botResponses({ ...openHome, 'item:9': { result: clicked } })
    await refreshBotCycle(worker)
    assert.equal(env.readCommands().length, 1)
    assert.ok(env.readCommands()[0].includes(moved.options[0]))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const scenario of ['null-terminal', 'closed-item', 'answered-this-cycle', 'busy-this-cycle', 'pending-reopen', 'inactive-channel'] as const) {
  test(`handover does not fire for ${scenario}`, async () => {
    const moved = { ...alphaQuestion, terminal: scenario === 'null-terminal' ? null : 'term_b' }
    const markOpts = scenario === 'pending-reopen'
      ? { item: 9, answer: 'rechazada', reason: 'largo', noted: true }
      : { item: 9 }
    const env = setupPanelEnv(undefined, false, true, {
      canal: scenario === 'inactive-channel' ? 'panel\n' : 'bot\n',
      storage: { [key]: { ...markFor(moved, markOpts), tab: 'term_a' } }
    })
    const item = mockItem(moved, 'home', 9,
      scenario === 'answered-this-cycle' || scenario === 'busy-this-cycle' || scenario === 'pending-reopen'
        ? moved.options[0] : undefined,
      scenario === 'closed-item' ? 'done' : 'needs_you')
    sourceState(env, { ...fixture.alpha, questions: [moved] })
    env.botResponses({ ...openHome, 'item:9': { result: item } })
    if (scenario === 'busy-this-cycle') env.setSendExit(1)
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      assert.equal(tabDispatchCalls(env).length, 0)
      assert.equal(linkNoticeCalls(env).length, 0)
      assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_a')
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('handover fires once the item is reopened and for an old mark without tab', async () => {
  for (const kind of ['reopened', 'legacy-no-tab'] as const) {
    const moved = { ...alphaQuestion, terminal: 'term_b' }
    const stored = kind === 'reopened'
      ? markFor(moved, { item: 9, answer: 'rechazada', reason: 'largo', noted: true, tab: 'term_a' })
      : markFor(moved, { item: 9, tab: undefined })
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: stored } })
    const item = mockItem(moved, 'home', 9)
    if (kind === 'reopened') {
      item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'bot' },
        data: { ask: { questions: [{ prompt: botBrief(moved, 'alpha').ask, options: botBrief(moved, 'alpha').buttons.map(label => ({ label })) }] } } })
    }
    sourceState(env, { ...fixture.alpha, questions: [moved] })
    env.botResponses({ ...openHome, 'item:9': { result: item } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      assert.deepEqual(tabDispatchCalls(env).map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update'])
      assert.equal(linkNoticeCalls(env).length, 1)
      assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_b')
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('an old mark without tab with a pending owner answer sends the answer without linking', async () => {
  const moved = { ...alphaQuestion, terminal: 'term_b' }
  const env = setupPanelEnv(undefined, false, true, {
    storage: { [key]: markFor(moved, { item: 9, tab: undefined }) }
  })
  const answered = mockItem(moved, 'home', 9, moved.options[0], 'needs_you')
  sourceState(env, { ...fixture.alpha, questions: [moved] })
  env.botResponses({ ...openHome, 'item:9': { result: answered } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 1)
    assert.ok(env.readCommands()[0].includes(moved.options[0]))
    assert.equal(tabDispatchCalls(env).length, 0)
    assert.equal(linkNoticeCalls(env).length, 0)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('bot publish still closes the tab dispatch when dispatch returns unreadable output', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, terminal: 'term_a' }] })
  env.botResponses({ ...openHome, dispatch: { raw: 'not-json' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(tabDispatchCalls(env).map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update'])
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, null)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, undefined)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') &&
      log.includes('"outcome":"error"') && log.includes('"code":"invalid_output"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('bot publish retries task-update once and returns the link when the retry succeeds', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, terminal: 'term_a' }] })
  env.botResponses({ ...openHome, 'task-update': [{ error: 'backend_error' }, { result: { taskId: 'task_link_1', status: 'completed' } }] })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(tabDispatchCalls(env).map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update', 'task-update'])
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, 'dispatch:ctx_link_1')
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, 'term_a')
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') && log.includes('"outcome":"success"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('bot publish drops the link and reports the error when task-update fails twice', async () => {
  const env = setupPanelEnv(undefined, false, true)
  sourceState(env, { ...fixture.alpha, questions: [{ ...alphaQuestion, terminal: 'term_a' }] })
  env.botResponses({ ...openHome, 'task-update': [{ error: 'backend_error' }, { error: 'backend_error' }] })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.deepEqual(tabDispatchCalls(env).map(call => call.args[1]), ['run-create', 'task-create', 'dispatch', 'task-update', 'task-update'])
    const handoff = commands(env, 'handoff')[0]
    assert.ok(handoff.body)
    const data = JSON.parse(handoff.body.split('Datos citados (JSON):\n')[1])
    assert.equal(data.Enlace, null)
    assert.equal((env.host.data().storage[key] as { tab?: string }).tab, undefined)
    assert.ok(worker.logs.some(log => log.includes('"event":"bot.link"') &&
      log.includes('"outcome":"error"') && log.includes('"code":"orca_command_failed"')))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const { closeOk, dispatchTimeout } of [
  { closeOk: true, dispatchTimeout: true },
  { closeOk: false, dispatchTimeout: true },
  { closeOk: true, dispatchTimeout: false }
]) {
  const scenario = dispatchTimeout
    ? `closes with its own margin after dispatch times out (closeOk=${closeOk})`
    : 'keeps the remaining deadline for a slow task-update after a fast dispatch'
  test(`tabDispatch ${scenario}`, async () => {
    let capturedCommand = ''
    const captureHost = {
      host: {
        async call(method: string, args: { command?: string }) {
          if (method === 'terminal.create') {
            capturedCommand = args.command ?? ''
            assert.ok(capturedCommand.length <= 4096, `command length ${capturedCommand.length} > 4096`)
            throw new Error('stop_after_capture')
          }
          return {}
        }
      },
      log() {}
    } as unknown as OrcaWorkerApi
    await assert.rejects(fuentes.tabDispatch(captureHost, 'ws_1', new Set(), 'Supervisor', 'term_a', 'Ir a la pestaña'))
    const bootstrap = "exec(zlib.decompress(base64.b64decode(sys.argv.pop(1))))' "
    const inner = capturedCommand.slice("sh -c '".length, -1).replaceAll("'\"'\"'", "'")
    const encoded = inner.split(bootstrap)[1]
    const quotedArgs = [...encoded.matchAll(/'((?:[^']|'"'"')*)'/g)].map(m => m[1].replaceAll("'\"'\"'", "'"))
    const [b64, marker, operation, bot, requestPath] = quotedArgs
    const original = inflateSync(Buffer.from(b64, 'base64')).toString('utf8')
    assert.ok(original.includes('deadline = time.monotonic() + 18'))
    const patched = original.replace('deadline = time.monotonic() + 18', `deadline = time.monotonic() + ${dispatchTimeout ? 0.3 : 6}`)

    const dir = mkdtempSync(join(tmpdir(), 'supervisar-t4-timeout-'))
    try {
      const callsFile = join(dir, 'calls.jsonl')
      const reqFile = join(dir, 'request.json')
      writeFileSync(reqFile, JSON.stringify(['bot: ir a la pestaña', 'term_a', 'Ir a la pestaña']))
      const fakeOrca = `#!/usr/bin/env python3
import json, pathlib, sys, time
args = sys.argv[1:]
with pathlib.Path(${JSON.stringify(callsFile)}).open("a") as f:
    f.write(json.dumps(args) + "\\n")
rid = "ab14229e-5d28-4238-8ce1-1ee900a7817a"
cmd = args[:2]
if cmd == ["orchestration", "run-create"]:
    print(json.dumps({"id": rid, "ok": True, "result": {"runId": "run_t1"}}))
elif cmd == ["orchestration", "task-create"]:
    print(json.dumps({"id": rid, "ok": True, "result": {"taskId": "task_t1"}}))
elif cmd == ["orchestration", "dispatch"]:
    time.sleep(${dispatchTimeout ? 0.8 : 0})
    print(json.dumps({"id": rid, "ok": True, "result": {"dispatch": {"id": "ctx_t1"}}}))
elif cmd == ["orchestration", "task-update"]:
    time.sleep(${dispatchTimeout ? 0 : 2.5})
    if ${closeOk ? 'True' : 'False'}:
        print(json.dumps({"id": rid, "ok": True, "result": {"taskId": "task_t1", "status": "completed"}}))
    else:
        print(json.dumps({"id": rid, "ok": False, "error": {"code": "backend_error"}}))
        sys.exit(1)
`
      writeFileSync(join(dir, 'orca'), fakeOrca)
      chmodSync(join(dir, 'orca'), 0o755)
      const stdout = execFileSync('python3', ['-I', '-u', '-c', patched, marker, operation, bot, reqFile], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        timeout: 10_000
      })
      const lines = stdout.trim().split('\n')
      const begin = lines.indexOf(`${marker}_0_BEGIN`)
      const end = lines.findIndex(line => line.startsWith(`${marker}_0_END `))
      const payload = JSON.parse(Buffer.from(lines.slice(begin + 1, end).join(''), 'base64').toString('utf8'))
      const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
      assert.deepEqual(
        calls.map(c => c[1]),
        closeOk
          ? ['run-create', 'task-create', 'dispatch', 'task-update']
          : ['run-create', 'task-create', 'dispatch', 'task-update', 'task-update']
      )
      if (dispatchTimeout) {
        assert.deepEqual(payload, { error: 'orca_timeout' })
      } else {
        assert.deepEqual(payload, { value: 'dispatch:ctx_t1' })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('REQ-7: dos respuestas largas se reabren y la tercera se entrega una vez', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'x'.repeat(501), 'done')
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const brief = botBrief(alphaQuestion, 'alpha')
    for (const [id, text] of [['e4', 'y'.repeat(501)], ['e6', 'b) JSON']]) {
      await refreshBotCycle(worker)
      const notes = commands(env, '--item')
      assert.equal(notes.length, id === 'e4' ? 1 : 2)
      const body = notes.at(-1)?.body ?? ''
      assert.match(body, /--status in-progress[\s\S]*--status needs-you/)
      const data = JSON.parse(body.split('Datos citados (JSON):\n')[1])
      assert.deepEqual(data, {
        Pregunta: brief.ask, 'Opciones de botón': brief.buttons, Recomendada: alphaQuestion.recommended + 1,
        Comentario: 'Tu respuesta pasa de 500 caracteres y no se mandó. Escribila más corta.'
      })
      assert.equal(env.readCommands().length, 0)
      item.events.push({ ...item.events[1], id }, { ...item.events[2], id: id + '-owner', data: { answers: id, text } })
      env.botResponses({ 'item:9': { result: item }, send: sendOk })
      await refreshBotCycle(worker)
    }
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 2)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
    assert.ok(worker.logs.every(line => !line.includes(alphaQuestion.question) && !line.includes('x'.repeat(501))))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const status of ['done', 'needs_you']) {
  test('REQ-7: cierre del panel después de reabrir, con rechazo de Orca y estado ' + status, async () => {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
    const item = mockItem(alphaQuestion, 'home', 9, 'x'.repeat(501), 'done')
    env.botResponses({ 'item:9': { result: item }, send: { error: 'delivery_failed' } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      env.botResponses({ 'item:9': { result: item }, send: sendOk })
      await refreshBotCycle(worker)
      await refreshBotCycle(worker)
      assert.equal(commands(env, '--item').length, 2)
      assert.equal(commands(env, '--item')[0].body, commands(env, '--item')[1].body)
      assert.match(commands(env, '--item')[1].body ?? '', /--status needs-you/)
      sourceState(env, closedAlpha)
      item.item.status = status
      env.botResponses({ 'item:9': { result: item }, send: { error: 'delivery_failed' } })
      await refreshBotCycle(worker)
      assert.equal((env.host.data().storage[key] as { reason: string }).reason, 'respondida')
      env.botResponses({ 'page:': page(item), 'item:9': { result: item }, send: sendOk })
      await refreshBotCycle(worker)
      await refreshBotCycle(worker)
      const notes = commands(env, '--item')
      assert.equal(notes.length, 4)
      assert.equal(notes[2].body, notes[3].body)
      assert.ok(notes[3].body?.includes('Esta pregunta ya se contestó desde otro lado.'))
      assert.match(notes[3].body ?? '', /--status done/)
      assert.deepEqual(env.readCommands(), [])
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const difference of ['buttons', 'title', 'edited']) {
  test('REQ-7: una publicación distinta se reabre solo una vez: ' + difference, async () => {
    const mark = markFor(alphaQuestion, difference === 'edited' ? { item: 9 } : {})
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
    if (difference === 'buttons') item.events[1].data.ask!.questions[0].options.reverse()
    if (difference === 'title') item.events[0].data.title = 'Otro título'
    if (difference === 'edited') item.events.push({ id: 'e4', kind: 'edited', actor: { kind: 'bot' }, data: {} })
    env.botResponses({ 'page:': page(item), 'item:9': { result: item }, send: sendOk })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      await refreshBotCycle(worker)
      assert.equal(commands(env, '--item').length, 1)
      assert.equal((env.host.data().storage[key] as { item?: number }).item, undefined)
      const note = commands(env, '--item')[0]
      assert.match(note.body ?? '', /--status needs-you/)
      assert.ok(note.body?.includes(difference === 'buttons'
        ? 'No se pudo saber qué opción elegiste. Escribí su letra o contestá en la pestaña.'
        : 'Este ítem se publicó distinto de la pregunta y no puede llevar tu respuesta. Contestá en la pestaña de orq-importar.'))
      assert.equal(env.readCommands().length, 0)
      const valid = mockItem(alphaQuestion, 'home', difference === 'buttons' ? 9 : 10, 'b) JSON')
      if (difference === 'buttons') valid.events[2].id = 'e6'
      env.botResponses({ 'page:': page(valid), ['item:' + valid.item.number]: { result: valid }, send: sendOk })
      await refreshBotCycle(worker)
      assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
      assert.equal(commands(env, '--item').length, 1)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

const commentHeader = (itemNumber = 9) =>
  `Comentario en el ítem ${itemNumber}, ya cerrado. No es una respuesta ni autoriza nada.`

const closedAlphaWithTab = (terminal: string | null, answers = ['a) CSV'], reason = 'answered') => ({
  ...fixture.alpha,
  questions: [],
  closed_questions: { msg_alpha: { reason, answers, ...(reason === 'answered' ? { origin: 'other' } : {}), terminal } }
})

const withLastEvent = (item: ReturnType<typeof mockItem>) => ({
  ...item,
  item: { ...item.item, lastEventId: item.events.at(-1)?.id }
})

test('REQ-12: comment with screenshot on answered item reaches orchestrator once even after channel switch', async () => {
  const origin = Date.now()
  mock.timers.enable({ apis: ['Date'], now: origin })
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    // Switch channel to telegram after the item closed: comment watching must continue.
    env.setCanal('telegram\n')
    const secretPath = '/tmp/synthetic-capture-1.png'
    item.events.push({
      id: 'e4', kind: 'commented', actor: { kind: 'owner' },
      data: { text: 'Mirá este detalle', images: [{ name: 'shot.png', path: secretPath, bytes: 1234 }] }
    })
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    const status = await refreshBotCycle(worker)
    assert.deepEqual(status.pending, [])
    const sent = env.botCalls().filter(call => call.args.includes('term_alpha_orq'))
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].args, ['orchestration', 'send', '--to', 'term_alpha_orq', '--subject', 'comentario: msg_alpha', '--body-file', '-', '--json'])
    assert.equal(sent[0].body, `${commentHeader(9)}\n\nMirá este detalle\n\nCaptura: ${secretPath}`)
    assert.equal(env.readCommands().length, 0)
    assert.equal(commands(env, '--item').length, 0)
    assert.ok(worker.logs.every(line => !line.includes('Mirá este detalle') && !line.includes(secretPath)))
    // Next cycle with unchanged lastEventId does not call show or resend.
    const showsBefore = env.botCalls().filter(call => call.args[2] === 'show').length
    await refreshBotCycle(worker)
    assert.equal(env.botCalls().filter(call => call.args[2] === 'show').length, showsBefore)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 1)
    // Mark stays for 7 days minus a minute and is dropped at 7 days.
    mock.timers.tick(7 * 24 * hour - 60_000)
    await refreshBotCycle(worker)
    assert.ok(env.host.data().storage[key])
    mock.timers.tick(60_000)
    await refreshBotCycle(worker)
    assert.equal(env.host.data().storage[key], undefined)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    env.cleanup()
  }
})

test('REQ-12: comment on a rejected freno reaches orchestrator as comment without authorizing', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'b) Rechazar', 'done')
  sourceState(env, closedAlphaWithTab('term_freno', ['b) Rechazar']))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'a) Autorizar' } })
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    const sent = env.botCalls().filter(call => call.args.includes('term_freno'))
    assert.equal(sent.length, 1)
    assert.ok(sent[0].args.includes('send'))
    assert.ok(!sent[0].args.includes('reply'))
    assert.ok(!sent[0].args.includes('--thread-id'))
    assert.equal(sent[0].body, `${commentHeader(9)}\n\na) Autorizar`)
    assert.equal(env.readCommands().length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: comment when orchestrator tab is gone warns on the item without reopening', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  sourceState(env, closedAlphaWithTab(null))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'no llega' } })
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    assert.equal(env.botCalls().filter(call => call.args.includes('--subject') && call.args.includes('comentario: msg_alpha')).length, 0)
    const notes = commands(env, '--item')
    assert.equal(notes.length, 1)
    assert.ok(notes[0].args.includes('Avisar en ítem'))
    assert.ok(notes[0].body?.includes('Tu comentario no le llegó a orq-importar: su pestaña ya no está.'))
    assert.ok(!notes[0].body?.includes('--status needs-you'))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: two consecutive comments arrive in order, one each, and a bot comment is ignored', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    item.events.push(
      { id: 'e4', kind: 'commented', actor: { kind: 'bot' }, data: { text: 'aviso del bot' } },
      { id: 'e5', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'primero' } },
      { id: 'e6', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'segundo' } }
    )
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    const sent = env.botCalls().filter(call => call.args.includes('term_alpha_orq'))
    assert.deepEqual(sent.map(call => call.body), [
      `${commentHeader(9)}\n\nprimero`,
      `${commentHeader(9)}\n\nsegundo`
    ])
    await refreshBotCycle(worker)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 2)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

const rejectedSend = { error: 'delivery_failed' }
const unconfirmedSend = { raw: 'sin confirmar' }

// send: answers to every `orchestration send` (comments and notices) in call order.
// first/second: what went out on the cycle that sees the comments and on the next one.
for (const { name, send, first, second, repeated } of [
  { name: 'rejected send, notice accepted', send: [rejectedSend, sendOk],
    first: ['primero', 'rechazado', 'segundo'], second: [] },
  { name: 'rejected send, notice rejected once', send: [rejectedSend, rejectedSend, rejectedSend, sendOk],
    first: ['primero', 'rechazado'], second: ['primero', 'rechazado', 'segundo'] },
  { name: 'unconfirmed send, notice accepted', send: [unconfirmedSend, sendOk],
    first: ['primero', 'sin_confirmar', 'segundo'], second: [] },
  { name: 'unconfirmed send, notice rejected once', send: [unconfirmedSend, rejectedSend, sendOk],
    first: ['primero', 'sin_confirmar'], second: ['sin_confirmar', 'segundo'] },
  { name: 'unconfirmed send, notice unconfirmed', send: [unconfirmedSend, unconfirmedSend, sendOk],
    first: ['primero', 'sin_confirmar', 'segundo'], second: ['sin_confirmar'], repeated: true }
]) {
  test('REQ-12: ' + name, async () => {
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
    const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
    sourceState(env, closedAlphaWithTab('term_alpha_orq'))
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      item.events.push(
        { id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'primero' } },
        { id: 'e5', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'segundo' } }
      )
      env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send })
      const sends = () => env.botCalls().filter(call => call.args[1] === 'send').map(call => {
        if (call.args.includes('term_alpha_orq')) return call.body?.split('\n\n')[1]
        if (call.body?.includes('Orca no pudo entregar tu comentario')) return 'rechazado'
        if (call.body?.includes('No se sabe si tu comentario')) return 'sin_confirmar'
        return call.body
      })
      await refreshBotCycle(worker)
      assert.deepEqual(sends(), first)
      await refreshBotCycle(worker)
      assert.deepEqual(sends(), [...first, ...second])
      if (repeated) {
        // The notice Orca did not confirm goes out again under the same request id.
        const requests = env.botCalls().filter(call => call.body?.includes('No se sabe si tu comentario'))
          .map(call => call.args[call.args.indexOf('--retry-request') + 1])
        assert.equal(requests.length, 2)
        assert.match(requests[0]!, /^[0-9a-f-]{36}$/)
        assert.equal(requests[1], requests[0])
      }
      await refreshBotCycle(worker)
      assert.deepEqual(sends(), [...first, ...second])
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('REQ-12: a comment longer than 500 characters arrives whole', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9, answer: 'respondida' }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const body = 'comentario largo '.repeat(45).trim()
    assert.ok(body.length > 500)
    item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: body } })
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    const sent = env.botCalls().filter(call => call.args.includes('term_alpha_orq'))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].body, `${commentHeader(9)}\n\n${body}`)
    assert.ok(worker.logs.every(line => !line.includes(body)))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: restart mid-send warns once and never resends the comment', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    storage: {
      [key]: {
        ...markFor(alphaQuestion, { item: 9, answer: 'respondida' }),
        orchestrator: 'orq-importar',
        commentAt: Date.now() - 60_000,
        commentEventId: 'e4',
        commentState: 'enviando'
      }
    }
  })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'en vuelo' } })
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 0)
    const notes = commands(env, '--item')
    assert.equal(notes.length, 1)
    assert.ok(notes[0].body?.includes('No se sabe si tu comentario le llegó a orq-importar. No se volvió a mandar: fijate en su pestaña.'))
    await refreshBotCycle(worker)
    assert.equal(commands(env, '--item').length, 1)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: an answer on a reopened item is never sent again as a comment', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'x'.repeat(501), 'done')
  env.botResponses({ 'item:9': { result: item }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const brief = botBrief(alphaQuestion, 'alpha')
    item.events.push(
      { id: 'e4', kind: 'commented', actor: { kind: 'bot' },
        data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } },
      { id: 'e5', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'a) CSV', answers: 'e4' } }
    )
    item.item.status = 'needs_you'
    env.botResponses({ 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    sourceState(env, closedAlphaWithTab('term_alpha_orq'))
    item.item.status = 'done'
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    await refreshBotCycle(worker)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: a mark owned by another mark never forwards comments or sends notices from this mark', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    beta: true,
    storage: {
      [key]: { ...markFor(alphaQuestion, { item: 9 }), commentAt: Date.now() - 60_000, commentEventId: 'e3' },
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 9 })
    }
  })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  item.events.push({ id: 'e4', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'ajeno' } })
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.botCalls().filter(call => call.args.includes('term_alpha_orq')).length, 0)
    assert.equal(commands(env, '--item').length, 0)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-12: legacy mark without comment fields still parses and rejects malformed comment fields', async () => {
  const env = setupPanelEnv(undefined, false, true, {
    storage: {
      [key]: {
        msgId: 'msg_alpha', project: 'alpha', chatId: 'home', item: 9,
        at: Date.now(), trigger: 'canal', state: 'enviado', noted: true
      }
    }
  })
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done')
  sourceState(env, closedAlphaWithTab('term_alpha_orq'))
  env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    const saved = env.host.data().storage[key] as { noted?: boolean; commentAt?: number }
    assert.equal(saved.noted, true)
    assert.equal(saved.commentAt, undefined)
    const logs = worker.logs.map(line => JSON.parse(line)).findLast(entry => entry.event === 'bot.refresh')
    assert.notEqual(logs?.code, 'invalid_storage')
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
  for (const bad of [{ commentAt: 'bad' }, { commentEventId: 42 }, { commentState: 'other' }, { orchestrator: 123 }]) {
    const badEnv = setupPanelEnv(undefined, false, true, {
      storage: { [key]: { ...markFor(alphaQuestion, { item: 9 }), ...bad } }
    })
    badEnv.botResponses({ 'page:': page() })
    const badWorker = await mountStarted(fixtureWorker(badEnv.root), { host: badEnv.host })
    try {
      await readAfterBotRefresh(badWorker)
      const log = badWorker.logs.map(line => JSON.parse(line)).findLast(entry => entry.event === 'bot.refresh')
      assert.equal(log?.code, 'invalid_storage', JSON.stringify(bad))
    } finally {
      await badWorker.deactivate()
      badEnv.cleanup()
    }
  }
})

for (const closure of ['conflict', 'panel', 'read failure', 'before terminal', 'rejected', 'unconfirmed'] as const) {
  test('REQ-12: pending comment after ' + closure, async () => {
    const mark = markFor(alphaQuestion, { item: 9 })
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
    const item = mockItem(alphaQuestion, 'home', 9, undefined, 'done')
    const report = closure === 'conflict' ? { ...fixture.alpha, questions: [],
      conflicts: [{ ...alphaQuestion, answers: fixture.alpha.conflicts[0].answers }] } : closedAlphaWithTab('term_alpha_orq')
    sourceState(env, report)
    env.botResponses({ 'item:9': { result: item }, send: sendOk })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      item.events.push({ id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'detalle privado' } })
      const send = closure === 'rejected' ? [rejectedSend, sendOk]
        : closure === 'unconfirmed' ? [unconfirmedSend, rejectedSend, sendOk] : sendOk
      env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send })
      if (closure === 'read failure') env.beforeBot(() => sourceState(env, {}))
      if (closure === 'before terminal') env.beforeBot(command => {
        if (command.includes('orchestration send')) throw Object.assign(new Error('offline'), { code: 'unavailable' })
      })
      await refreshBotCycle(worker)
      if (closure === 'read failure' || closure === 'before terminal') {
        assert.equal((env.host.data().storage[key] as Sent).commentEventId, 'e2')
        assert.equal(commands(env, '--item').length, 0)
        env.beforeBot(() => sourceState(env, report))
        sourceState(env, report)
      }
      await refreshBotCycle(worker)
      await refreshBotCycle(worker)
      const sent = commands(env, 'term_alpha_orq')
      assert.equal(sent.length, 1, worker.logs.join('\n'))
      assert.match(sent[0].body ?? '', /detalle privado$/)
      const events = worker.logs.map(line => JSON.parse(line)).filter(event => event.event === 'bot.comment')
      if (closure === 'rejected') {
        assert.match(commands(env, '--item')[0].body ?? '', /Orca no pudo entregar tu comentario.*Escribilo en su pestaña/)
        assert.equal(events[0].code, 'orca_command_failed')
      } else if (closure === 'unconfirmed') {
        assert.equal(events[0].code, 'invalid_output')
        assert.equal(events[0].notice_code, 'orca_command_failed')
        assert.equal(commands(env, '--item').length, 2)
      } else {
        assert.equal(commands(env, '--item').length, 0)
      }
      assert.ok(worker.logs.every(line => !line.includes('detalle privado')))
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const answer of ['rechazada', 'respuesta_sin_confirmar']) {
  test('REQ-7: rejected notice stays visible and retries on unchanged item for ' + answer, async () => {
    const mark = markFor(alphaQuestion, { item: 9, answer, choiceEventId: 'e3' })
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
    sourceState(env, closedAlpha)
    const item = withLastEvent(mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done'))
    const responses = { 'page:': page(item), 'item:9': { result: item } }
    env.botResponses({ ...responses, send: rejectedSend })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const view = await readAfterBotRefresh(worker)
      const pending = view.bot?.pending
      env.botResponses({ ...responses, send: sendOk })
      assert.deepEqual((await refreshBotCycle(worker)).pending, [])
      await refreshBotCycle(worker)
      assert.deepEqual(commands(env, '--item').map(call => call.args[call.args.indexOf('--subject') + 1]), [answer === 'rechazada' ? 'Cerrar ítem' : 'Avisar en ítem',
        answer === 'rechazada' ? 'Cerrar ítem' : 'Avisar en ítem'])
      assert.deepEqual(pending, [{ msgId: 'msg_alpha', state: answer, reason: 'respondida' }])
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

for (const status of ['done', 'needs_you']) {
  test('REQ-7: a watched question returns with item ' + status, async () => {
    const mark = { ...markFor(alphaQuestion, { item: 9, reason: 'caida', noted: true, closedAt: Date.now() }),
      commentAt: Date.now(), commentEventId: 'e2' }
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
    const item = mockItem(alphaQuestion, 'home', 9, undefined, status)
    sourceState(env, { ...fixture.alpha, questions: [alphaQuestion] })
    env.botResponses({ ...openHome, 'item:9': { result: item } })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      await refreshBotCycle(worker)
      assert.equal(commands(env, '--chat').filter(call => call.args[1] === 'send').length, status === 'done' ? 1 : 0)
      const saved = env.host.data().storage[key] as Sent
      assert.equal(saved.commentAt, undefined)
      assert.equal(saved.noted, undefined)
      assert.equal(saved.reason, undefined)
      if (status === 'needs_you') {
        item.events.push({ id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'e2', text: 'x'.repeat(501) } })
        env.botResponses({ 'item:9': { result: item }, send: sendOk })
        assert.deepEqual((await refreshBotCycle(worker)).pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'largo' }])
      }
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

test('REQ-12: a removed project expires even mid-comment', async () => {
  const old = Date.now() - 8 * 24 * hour
  const mark = { ...markFor(alphaQuestion, { item: 9, project: 'gone', closedAt: old, reason: 'caida' }),
    commentAt: old, commentState: 'enviando', commentEventId: 'e3' }
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
  const item = mockItem(alphaQuestion, 'home', 9, undefined, 'done')
  env.botResponses({ 'item:9': { result: item } })
  sourceState(env, closedAlpha)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.host.data().storage[key], undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-7: an uncertain reopen is only repeated under the same request id', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, 'x'.repeat(501), 'done')
  env.botResponses({ 'item:9': { result: item }, send: unconfirmedSend })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    await refreshBotCycle(worker)
    assert.equal((env.host.data().storage[key] as Sent).noted, 'reabrir')
    const sends = commands(env, '--item')
    assert.equal(sends.length, 2)
    assert.ok(sends.every(call => call.args.includes('--retry-request')))
    assert.equal(new Set(sends.map(call => call.args[call.args.indexOf('--retry-request') + 1])).size, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-7: a closure without a name uses the saved orchestrator', async () => {
  const mark = { ...markFor(alphaQuestion, { item: 9, answer: 'respuesta_sin_confirmar' }), orchestrator: 'orq-respaldo' }
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
  sourceState(env, closedAlpha)
  env.botResponses({ 'item:9': { result: mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'done') }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.match(commands(env, '--item')[0].body ?? '', /orq-respaldo/)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-10: the first link on a legacy item has the initial tab title', async () => {
  const mark = markFor(alphaQuestion, { item: 9, tab: undefined })
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
  env.botResponses({ ...openHome, 'item:9': { result: mockItem(alphaQuestion) } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.ok(tabDispatchCalls(env)[1].args.includes('Ir a la pestaña'))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

for (const inFlight of [false, true]) {
  test('REQ-12: unavailable terminal retries only the pending comment notice, in flight ' + inFlight, async () => {
    const mark = { ...markFor(alphaQuestion, { item: 9, answer: 'respondida' }), commentAt: Date.now(),
      commentEventId: inFlight ? 'e3' : 'e2', ...(inFlight && { commentState: 'enviando' }) }
    const env = setupPanelEnv(undefined, false, true, { storage: { [key]: mark } })
    const item = mockItem(alphaQuestion, 'home', 9, undefined, 'done')
    item.events.push({ id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'comentario' } })
    sourceState(env, closedAlphaWithTab(inFlight ? 'term_alpha_orq' : null))
    env.botResponses({ 'page:': page(withLastEvent(item)), 'item:9': { result: withLastEvent(item) }, send: sendOk })
    env.beforeBot(command => {
      if (command.includes('orchestration send')) throw Object.assign(new Error('offline'), { code: 'unavailable' })
    })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      const first = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.comment')
      env.beforeBot(() => {})
      await refreshBotCycle(worker)
      await refreshBotCycle(worker)
      assert.equal(commands(env, '--item').length, 1)
      assert.equal(commands(env, 'term_alpha_orq').length, 0)
      assert.equal(first.code, inFlight ? 'sin_confirmar' : 'sin_pestana')
      assert.equal(first.notice_code, 'terminal_host_error')
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  })
}

// REQ-12: the owner cancels the item from the phone while its question is still open.
const openAlphaAt = (terminal: string | null) => ({ ...fixture.alpha, questions: [{ ...alphaQuestion, terminal }] })

async function canceledOpen(terminal: string | null,
  run: (ctx: Awaited<ReturnType<typeof canceledOpenEnv>>) => Promise<void>) {
  const ctx = await canceledOpenEnv(terminal)
  try {
    await run(ctx)
  } finally {
    await ctx.worker.deactivate()
    mock.timers.reset()
    ctx.env.cleanup()
  }
}

async function canceledOpenEnv(terminal: string | null) {
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const env = setupPanelEnv(undefined, false, true, { storage: { [key]: markFor(alphaQuestion, { item: 9 }) } })
  const item = mockItem(alphaQuestion, 'home', 9, undefined, 'canceled')
  const publish = () => env.botResponses({ ...openHome, 'page:': page(withLastEvent(item)),
    'item:9': { result: withLastEvent(item) }, send: sendOk })
  sourceState(env, openAlphaAt(terminal))
  publish()
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  await readAfterBotRefresh(worker)
  return { env, item, worker,
    async cycle() { publish(); return refreshBotCycle(worker) },
    comment(id: string, text: string) { item.events.push({ id, kind: 'commented', actor: { kind: 'owner' }, data: { text } }) },
    sends: (to: string) => commands(env, to).filter(call => call.args[1] === 'send').map(call => call.body) }
}

const body = (text: string) => `${commentHeader(9)}\n\n${text}`

test('REQ-12: canceling an item with its question open sends nothing', async () => {
  await canceledOpen('term_a', async ({ env, cycle, sends }) => {
    await cycle()
    await cycle()
    assert.deepEqual(sends('term_a'), [])
    assert.equal(commands(env, '--item').length, 0)
    assert.equal(env.readCommands().length, 0)
  })
})

test('REQ-12: comments on a canceled item reach the current tab of the open question once', async () => {
  await canceledOpen('term_a', async ({ env, cycle, comment, sends }) => {
    comment('c1', 'seguí sin mí')
    assert.deepEqual((await cycle()).pending, [])
    await cycle()
    assert.deepEqual(sends('term_a'), [body('seguí sin mí')])
    sourceState(env, openAlphaAt('term_b'))
    comment('c2', 'a) CSV')
    await cycle()
    await cycle()
    assert.deepEqual(sends('term_b'), [body('a) CSV')])
    assert.equal(sends('term_a').length, 1)
    // Nothing answers, reopens or republishes the question.
    assert.equal(env.readCommands().length, 0)
    assert.equal(commands(env, '--item').length, 0)
    assert.equal(commands(env, '--chat').filter(call => call.args[1] === 'send').length, 0)
  })
})

test('REQ-12: a comment on a canceled open item warns when the tab is gone', async () => {
  await canceledOpen(null, async ({ env, cycle, comment }) => {
    comment('c1', 'seguí sin mí')
    await cycle()
    await cycle()
    assert.equal(commands(env, '--item').length, 1)
  })
})

test('REQ-12: closing the question later repeats nothing and keeps delivering for 7 days', async () => {
  await canceledOpen('term_a', async ({ env, cycle, comment, sends }) => {
    comment('c1', 'uno')
    await cycle()
    mock.timers.tick(8 * 24 * hour)
    await cycle()
    assert.ok(env.host.data().storage[key], 'an open question never expires the watch')
    sourceState(env, closedAlphaWithTab('term_a'))
    await cycle()
    comment('c2', 'dos')
    await cycle()
    assert.deepEqual(sends('term_a'), [body('uno'), body('dos')])
    mock.timers.tick(7 * 24 * hour)
    await cycle()
    assert.equal(env.host.data().storage[key], undefined)
  })
})

test('REQ-12: an item returned to needs_you is answered and repeats no comment', async () => {
  await canceledOpen('term_a', async ({ env, item, cycle, comment, sends }) => {
    comment('c1', 'uno')
    await cycle()
    item.item.status = 'needs_you'
    await cycle()
    item.item.status = 'canceled'
    await cycle()
    assert.deepEqual(sends('term_a'), [body('uno')])
    item.item.status = 'needs_you'
    item.events.push({ id: 'e9', kind: 'commented', actor: { kind: 'owner' }, data: { answers: 'e2', text: 'a) CSV' } })
    await cycle()
    assert.equal(env.readCommands().length, 1)
  })
})

// An item as the bot leaves it when it stores the text in doneMeans: no description, made carries doneMeans.
const bareItem = (number: number, options: {
  text?: string; choice?: string; madeAt?: number; status?: string; labels?: string[]; question?: typeof alphaQuestion; edited?: boolean
} = {}) => {
  const brief = botBrief(options.question ?? alphaQuestion, 'alpha')
  const text = options.text ?? 'Resumen inventado, sin la marca'
  const ask = { questions: [{ prompt: brief.ask, options: (options.labels ?? brief.buttons).map(label => ({ label })) }] }
  return {
    item: { number, chat: { id: 'home' }, status: options.status ?? 'done', title: brief.title, description: null, doneMeans: text },
    events: [
      { id: 'm' + number, kind: 'made', actor: { kind: 'bot' }, at: options.madeAt ?? Date.now() + 1000,
        data: { title: brief.title, doneMeans: text } },
      ...(options.edited ? [{ id: 'd' + number, kind: 'edited', actor: { kind: 'bot' }, data: { fields: { doneMeans: {} } } }] : []),
      { id: 'q' + number, kind: 'commented', actor: { kind: 'bot' }, data: { ask } },
      { id: 'c' + number, kind: 'commented', actor: { kind: 'owner' },
        data: { text: options.choice ?? 'a) CSV', answers: 'q' + number } }
    ]
  }
}
const showing = (...items: ReturnType<typeof bareItem>[]) => ({ ...openHome, 'page:': page(...items),
  ...Object.fromEntries(items.map(row => ['item:' + row.item.number, { result: row }])) })
const notices = (env: ReturnType<typeof setupPanelEnv>) =>
  env.botCalls().filter(call => call.args.includes('--item')).map(call => [call.args[call.args.indexOf('--item') + 1], call.body ?? ''])
const replies = (env: ReturnType<typeof setupPanelEnv>) => env.readCommands().map(args => [args[3], args[5]])
const sentAgo = (options: Parameters<typeof markFor>[1] = {}) =>
  markFor(alphaQuestion, { at: Date.now() - 60_000, state: 'envio_sin_confirmar', ...options })
const oldKey = 'bot:sent:msg_old'
// A replaced and already answered question with the same text, which never had an item.
const replaced = () => ({ ...sentAgo({ at: Date.now() - 120_000, answer: 'respondida', reason: 'reemplazada', closedAt: Date.now() }),
  msgId: 'msg_old', orchestrator: 'orq-anterior' })

async function relay(storage: Record<string, JsonValue>, responses: ReturnType<typeof showing>,
  check: (env: ReturnType<typeof setupPanelEnv>, again: () => Promise<void>) => void | Promise<void>) {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 1 }, ...storage } })
  env.botResponses(responses)
  let worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    // A second refresh and a restart of the plugin.
    await check(env, async () => {
      await refreshBotCycle(worker)
      await worker.deactivate()
      worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
      await readAfterBotRefresh(worker)
    })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
}

test('an answer on an item with its text in doneMeans reaches the asker once', async () => {
  for (const edited of [false, true]) {
    const item = bareItem(9, { text: botBrief(alphaQuestion, 'alpha').description, edited })
    await relay({ [key]: sentAgo() }, showing(item), async (env, again) => {
      await again()
      assert.deepEqual(replies(env), [['msg_alpha', 'a) CSV']])
      assert.deepEqual(notices(env), [])
    })
  }
})

test('an item without a message line answers the only question it can belong to', async () => {
  await relay({ [key]: sentAgo() }, showing(bareItem(9)), async (env, again) => {
    await again()
    assert.deepEqual(replies(env), [['msg_alpha', 'a) CSV']])
    assert.deepEqual(notices(env), [])
  })
})

test('an item without a message line is ignored if made before the send or used by another mark', async () => {
  for (const [storage, item] of [
    [{ [key]: sentAgo() }, bareItem(9, { madeAt: Date.now() - 600_000 })],
    [{ [key]: sentAgo(), [oldKey]: { ...replaced(), item: 9 } }, bareItem(9)],
    // A retry keeps the time of the first send.
    [{ [key]: { ...sentAgo({ at: Date.now() + 600_000 }), sentAt: Date.now() + 600_000 } }, bareItem(9)]
  ] as const) {
    await relay(storage, showing(item), env => {
      assert.deepEqual(replies(env), [])
    })
  }
})

test('a title repeated by another question does not make an item ambiguous, and other titles are not opened', async () => {
  const unrelated = bareItem(8, { labels: ['x', 'y'] })
  const elsewhere = bareItem(7, { question: { ...alphaQuestion, question: '¿Otra cosa?' } })
  await relay({ [key]: sentAgo() }, showing(elsewhere, unrelated, bareItem(9)), env => {
    assert.deepEqual(replies(env), [['msg_alpha', 'a) CSV']])
    assert.equal(env.botCalls().some(call => call.args[2] === 'show' && call.args[3] === '7'), false)
  })
})

test('an item that two questions could own carries no answer and says so once, naming both tabs', async () => {
  await relay({ [key]: sentAgo(), [oldKey]: replaced() }, showing(bareItem(9)), async (env, again) => {
    const [[number, body], ...rest] = notices(env)
    assert.deepEqual([number, rest.length], ['9', 0])
    assert.ok(body.includes('No se puede saber a qué pregunta corresponde este ítem y no puede llevar tu respuesta. Contestá en la pestaña de '))
    assert.ok(body.includes(' y en la de orq-anterior.'))
    assert.equal(body.includes(alphaQuestion.question), false)
    assert.equal(body.includes('--status'), false)
    await again()
    assert.deepEqual(replies(env), [])
    assert.equal(notices(env).length, 1)
  })
})

test('two possible items for one question carry no answer, also after one of them is gone', async () => {
  await relay({ [key]: sentAgo() }, showing(bareItem(9), bareItem(10, { choice: 'b) JSON' })), async (env, again) => {
    await again()
    assert.deepEqual(replies(env), [])
    assert.deepEqual(notices(env).map(([number]) => number), ['9', '10'])
    env.botResponses(showing(bareItem(9)))
    await again()
    assert.deepEqual(replies(env), [])
    assert.equal(notices(env).length, 2)
  })
})

test('an item showing other text-only options carries no answer and says so', async () => {
  const free = { ...alphaQuestion, options: [], options_text: 'rojo / verde', recommended: null }
  const text = botBrief(free, 'alpha').description.replace('rojo / verde', 'rojo / azul')
  await relay({ [key]: markFor(free, { state: 'envio_sin_confirmar' }) },
    showing(bareItem(9, { question: free, choice: 'rojo', text })), env => {
      assert.deepEqual(replies(env), [])
      assert.deepEqual(notices(env).map(([number]) => number), ['9'])
    })
})

test('an item published cut without its full text carries no answer and says so once', async () => {
  const long = { ...alphaQuestion, options: ['a) ' + 'x'.repeat(200), 'b) JSON'] }
  const item = bareItem(9, { question: long, choice: 'b) JSON', text: 'Mensaje original: msg_alpha' })
  const storage = { [key]: markFor(long, { state: 'envio_sin_confirmar' }) }
  await relay(storage, showing(item), async (env, again) => {
    await again()
    assert.deepEqual(replies(env), [])
    const [[number, body], ...rest] = notices(env)
    assert.deepEqual([number, rest.length], ['9', 0])
    assert.ok(body.includes('A este ítem le falta el texto completo de la pregunta o de sus opciones y no puede llevar tu respuesta. Contestá en la pestaña de '))
    assert.equal(body.includes('--status'), false)
    // The item gets the full text later: the answer already announced as not applied stays unapplied.
    env.botResponses(showing(bareItem(9, { question: long, choice: 'b) JSON', edited: true,
      text: botBrief(long, 'alpha').description })))
    await again()
    assert.deepEqual(replies(env), [])
  })
})

test('a retry keeps the answers already refused', async () => {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 1 }, [key]: sentAgo() } })
  env.botResponses(showing(bareItem(9), bareItem(10, { choice: 'b) JSON' })))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(notices(env).length, 2)
    env.botResponses(openHome)
    await worker.request('bot', { retry: 'msg_alpha' })
    assert.equal(commands(env, 'msg_alpha').length, 1)
    env.botResponses(showing(bareItem(9)))
    await refreshBotCycle(worker)
    assert.deepEqual(replies(env), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

const reconocidas = (env: ReturnType<typeof setupPanelEnv>) => join(env.stateDir, 'bot-reconocidas.json')
const readReconocidas = (env: ReturnType<typeof setupPanelEnv>) => JSON.parse(readFileSync(reconocidas(env), 'utf8'))
const lastRefresh = (lines: string[]) => lines.map(line => JSON.parse(line)).findLast(row => row.event === 'bot.refresh')
const otherActivation = 'b'.repeat(32)
const withItem = { ...markFor(alphaQuestion, { item: 9 }), activation: otherActivation }
const withoutItem = { ...markFor(), msgId: 'msg_sin_item', activation: activationA }

async function reconocidasCase(prepare: (env: ReturnType<typeof setupPanelEnv>) => void,
  check: (env: ReturnType<typeof setupPanelEnv>, logs: string[]) => void, active = true,
  marks: Record<string, JsonValue> = { [key]: withItem, 'bot:sent:msg_sin_item': withoutItem }) {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 1 }, ...marks } })
  switchBot(env, active)
  env.botResponses({ ...openHome, 'item:9': { error: 'item_read_failed' } })
  prepare(env)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    check(env, worker.logs)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
}

test('each refresh notes the questions with an item, whatever their activation or what could be read', async () => {
  for (const prepare of [
    // The item read fails.
    () => {},
    (env: ReturnType<typeof setupPanelEnv>) => writeFileSync(join(env.root, 'alpha', 'estado.json'), 'ilegible')
  ]) {
    await reconocidasCase(prepare, env => {
      const { at, ...rest } = readReconocidas(env)
      assert.deepEqual(rest, { version: 1, activacion: activationA, reconocidas: ['msg_alpha'] })
      assert.ok(Math.abs(at - Date.now() / 1000) < 60, 'at is in seconds')
      assert.equal(statSync(reconocidas(env)).mode & 0o777, 0o600)
    })
  }
})

test('nothing is noted with the bot off', async () => {
  await reconocidasCase(() => {}, env => assert.equal(existsSync(reconocidas(env)), false), false)
})

test('a failed note leaves no temporary file and only degrades the refresh event', async () => {
  await reconocidasCase(env => {
    writeFileSync(join(env.root, 'alpha', 'estado.json'), JSON.stringify({ ...fixture.alpha, questions: [] }))
    mkdirSync(reconocidas(env))
  }, (env, logs) => {
    const event = lastRefresh(logs)
    assert.deepEqual([event.outcome, event.operation, event.code], ['degraded', 'anotar reconocidas', 'EISDIR'])
    assert.deepEqual(readdirSync(env.stateDir).filter(name => name.startsWith('bot-reconocidas')), ['bot-reconocidas.json'])
  }, true, {})
})

test('the note stays as it was when the marks cannot be loaded', async () => {
  const env = setupPanelEnv()
  switchBot(env, true)
  writeFileSync(reconocidas(env), 'anterior')
  const logs: string[] = []
  const relay = botRelay({
    host: { call: async () => { throw new Error('storage down') } },
    log: (line: string) => logs.push(line)
  } as unknown as OrcaWorkerApi, new Set(), async () => { throw new Error('unexpected answer') },
  () => { throw new Error('unexpected read') }, new Set(), env.stateDir)
  try {
    await relay.refresh({ view: { projects: [], incomplete: false, complete: true },
      settings: {}, watched: [], workspaceId: 'local-folder', unreadable: new Set(),
      projects: [], mail: [], complete: true }, 'down')
    assert.equal(lastRefresh(logs).operation, 'storage.keys')
    assert.equal(readFileSync(reconocidas(env), 'utf8'), 'anterior')
  } finally { env.cleanup() }
})

test('the plugin and guardia agree on the questions of the shared fixture', () => {
  const { casos } = JSON.parse(readFileSync(new URL('./fixtures/universo-bot.json', import.meta.url), 'utf8'))
  for (const caso of casos) {
    const open = caso.questions.filter((question: { free_text?: string }) => question.free_text === undefined)
    const plugin = dueForward(open, new Map(), [], { id: caso.activacion.id, desdeMs: caso.activacion.desde_ms,
      anteriores: caso.activacion.anteriores, por: 'menu' }).map(row => row.msgId)
    // The two intended differences: the plugin also sends "a) Visto" notices, and does not send fallen askers' questions.
    const listed = new Set(caso.questions.map((question: { msg_id: string }) => question.msg_id))
    const notices = open.filter((question: { options: string[] }) => question.options.join() === 'a) Visto')
      .map((question: { msg_id: string }) => question.msg_id)
    const expected = [...caso.ids.filter((id: string) => listed.has(id)), ...notices]
    assert.deepEqual([...plugin].sort(), expected.sort(), caso.nombre)
  }
})

// A follow-up: msg_again replaces msg_alpha, whose item is number 9.
const againQuestion = { ...alphaQuestion, msg_id: 'msg_again', replaces: ['msg_alpha'] }
const againKey = 'bot:sent:msg_again'
const asking = (...questions: (typeof againQuestion)[]) => ({ ...fixture.alpha, questions,
  closed_questions: { msg_alpha: { reason: 'replaced', answers: [], terminal: 'term_alpha_orq' } } })
type Item = ReturnType<typeof mockItem> & { item: { lastEventId?: string; description: string; status: string } }
const touched = (item: Item) => {
  item.item.lastEventId = item.events.at(-1)?.id
  return item
}
const answeredItem = (status = 'done', choice: string | undefined = 'a) CSV', chat = 'home'): Item =>
  touched(mockItem(alphaQuestion, chat, 9, choice, status))
const openItem = (): Item => touched(mockItem(alphaQuestion, 'home', 9))
// The first command of the follow-up: the item is reopened with the new description.
const rewritten = (item: Item, question = againQuestion, id = 'e4') => {
  item.events.push({ id, kind: 'edited', actor: { kind: 'bot' }, data: { fields: { description: {} } } } as never)
  item.item.description = botBrief(question, 'alpha').description
  item.item.status = 'in_progress'
  return touched(item)
}
// The second command: the new question and its buttons.
const askedAgain = (item: Item, question = againQuestion, id = 'e5') => {
  const brief = botBrief(question, 'alpha')
  item.events.push({ id, kind: 'commented', actor: { kind: 'bot' },
    data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } })
  item.item.status = 'needs_you'
  return touched(item)
}
const ownerSays = (item: Item, id: string, text: string, answers?: string) => {
  item.events.push({ id, kind: 'commented', actor: { kind: 'owner' }, data: { text, ...(answers && { answers }) } })
  if (answers) item.item.status = 'done'
  return touched(item)
}
const watched = (options: Parameters<typeof markFor>[1] = {}) => ({
  ...markFor(alphaQuestion, { item: 9, answer: 'respondida', closedAt: Date.now(), ...options }),
  commentAt: Date.now(), commentEventId: 'e3'
})
const served = (item: Item) => ({ ...openHome, 'page:': page(item), 'item:9': { result: item } })
const handoffs = (env: ReturnType<typeof setupPanelEnv>) => env.botCalls()
  .filter(call => call.args.includes('handoff'))
  .map(call => ({ to: call.args.includes('--item') ? 'item ' + call.args[call.args.indexOf('--item') + 1] : 'chat',
    subject: call.args[call.args.indexOf('--subject') + 1], body: call.body ?? '' }))
const destinations = (env: ReturnType<typeof setupPanelEnv>) => handoffs(env).map(row => [row.to, row.subject])
const stored = (env: ReturnType<typeof setupPanelEnv>, at: string) =>
  env.host.data().storage[at] as Record<string, unknown> | undefined

async function followUp(storage: Record<string, JsonValue>, item: Item, check: (kit: {
  env: ReturnType<typeof setupPanelEnv>
  worker: () => Awaited<ReturnType<typeof mountWorker>>
  serve: (responses?: Record<string, unknown>) => void
  again: () => Promise<Awaited<ReturnType<typeof refreshBotCycle>>>
}) => Promise<void>, report: unknown = asking(againQuestion)) {
  const env = setupPanelEnv(undefined, false, true, { storage: { 'bot:chat': { id: 'home', count: 1 }, ...storage } })
  sourceState(env, report)
  env.botResponses(served(item))
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    await check({ env, worker: () => worker, serve: responses => env.botResponses({ ...served(item), ...responses }),
      again: () => refreshBotCycle(worker) })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
}

test('a follow-up of an answered, watched and unchanged item reopens that item and takes only the new answer', async () => {
  const item = answeredItem()
  await followUp({ [key]: watched() as never }, item, async ({ env, worker, serve, again }) => {
    assert.deepEqual(destinations(env), [['item 9', 'msg_again']])
    const forward = worker().logs.find(line => line.includes('bot.forward'))!
    assert.equal(JSON.parse(forward).item, 9)
    assert.equal(forward.includes(againQuestion.question), false)
    const [{ body }] = handoffs(env)
    for (const part of ['orca bot item set 9 --status in-progress --description-file -',
      'orca bot item set 9 --status needs-you --ask "<pregunta>" --comment-file -',
      'Mensaje original: msg_again', 'cerralo con estado `done`', 'Si comentás después de cerrado: ']) {
      assert.ok(body.includes(part), part)
    }
    assert.ok(stored(env, key))
    const mark = stored(env, againKey)!
    assert.deepEqual([mark.after, mark.continues, mark.item, mark.chatId, mark.commentEventId, mark.state],
      ['e3', 'msg_alpha', undefined, 'home', 'e3', 'enviado'])
    assert.equal((stored(env, 'bot:chat') as { count: number }).count, 2)

    rewritten(item)
    serve()
    await again()
    assert.deepEqual(env.readCommands(), [])
    assert.equal(stored(env, againKey)!.item, undefined)

    askedAgain(item)
    serve()
    await again()
    assert.deepEqual(env.readCommands(), [])
    assert.equal(stored(env, key), undefined)
    assert.equal(stored(env, againKey)!.item, 9)
    assert.deepEqual(readReconocidas(env).reconocidas, ['msg_again'])

    ownerSays(item, 'e6', 'a) CSV', 'e5')
    serve()
    await again()
    await again()
    assert.deepEqual(replies(env), [['msg_again', 'a) CSV']])
    assert.deepEqual(destinations(env), [['item 9', 'msg_again']])
  })
})

test('a follow-up reaches the item of a renewed chat and its answer is recognized', async () => {
  const item = answeredItem('done', 'a) CSV', 'oldchat')
  await followUp({ [key]: watched({ chatId: 'oldchat' }) as never }, item, async ({ env, serve, again }) => {
    assert.deepEqual(destinations(env), [['item 9', 'msg_again']])
    assert.equal(stored(env, againKey)!.chatId, 'oldchat')
    ownerSays(askedAgain(rewritten(item)), 'e6', 'b) JSON', 'e5')
    serve()
    await again()
    assert.deepEqual(replies(env), [['msg_again', 'b) JSON']])
  })
})

test('a question replaced before being answered keeps its item open, twice in a row', async () => {
  const item = openItem()
  await followUp({ [key]: markFor(alphaQuestion, { item: 9 }) as never }, item, async ({ env, serve, again }) => {
    // No closing note for the replaced question: its item carries on.
    assert.deepEqual(destinations(env), [['item 9', 'msg_again']])
    askedAgain(rewritten(item, againQuestion, 'e3'), againQuestion, 'e4')
    serve()
    await again()
    const third = { ...againQuestion, msg_id: 'msg_third', replaces: ['msg_alpha', 'msg_again'] }
    sourceState(env, asking(third))
    await again()
    assert.deepEqual(destinations(env), [['item 9', 'msg_again'], ['item 9', 'msg_third']])
    assert.deepEqual([Boolean(stored(env, againKey)), stored(env, 'bot:sent:msg_third')!.after], [true, 'e4'])
  })
})

test('a follow-up goes to a new item when the old one cannot carry it on', async () => {
  const canceled = answeredItem('canceled', undefined)
  const edited = openItem()
  edited.events.push({ id: 'e3', kind: 'edited', actor: { kind: 'owner' }, data: { fields: { title: {} } } } as never)
  for (const [name, mark, item, extra] of [
    ['canceled', markFor(alphaQuestion, { item: 9 }), canceled, {}],
    ['edited', markFor(alphaQuestion, { item: 9 }), touched(edited), {}],
    ['unreadable', markFor(alphaQuestion, { item: 9 }), openItem(), { 'item:9': { error: 'runtime_error' } }],
    ['no mark', undefined, openItem(), {}],
    ['half-sent comment', { ...watched(), commentState: 'enviando' }, answeredItem(),
      { send: [{ error: 'runtime_error' }, sendOk] }],
    ['undelivered notice', markFor(alphaQuestion, { item: 9, answer: 'rechazada', reason: 'largo', closedAt: Date.now() }), answeredItem(),
      { send: [{ error: 'runtime_error' }, sendOk] }]
  ] as const) {
    const env = setupPanelEnv(undefined, false, true, { storage: {
      'bot:chat': { id: 'home', count: 1 }, ...(mark && { [key]: mark as never })
    } })
    sourceState(env, asking(againQuestion))
    env.botResponses({ ...served(item), ...extra })
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      await readAfterBotRefresh(worker)
      assert.deepEqual(handoffs(env).filter(row => row.subject === 'msg_again').map(row => row.to), ['chat'], name)
      assert.equal(stored(env, againKey)!.after, undefined, name)
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('of two questions replacing the same one, the second goes to a new item', async () => {
  const other = { ...againQuestion, msg_id: 'msg_other' }
  await followUp({ [key]: watched() as never }, answeredItem(), async ({ env }) => {
    assert.deepEqual(destinations(env), [['item 9', 'msg_again'], ['chat', 'msg_other']])
  }, asking(againQuestion, other))
})

test('a cut between saving the follow-up mark and dropping the old one neither repeats nor loses it', async () => {
  const item = askedAgain(rewritten(answeredItem()))
  const mark = { ...markFor(againQuestion), chatId: 'home', after: 'e3', continues: 'msg_alpha', commentEventId: 'e3' }
  await followUp({ [key]: watched() as never, [againKey]: mark as never }, item, async ({ env }) => {
    assert.equal(stored(env, key), undefined)
    assert.equal(stored(env, againKey)!.item, 9)
    assert.deepEqual(destinations(env), [])
    assert.deepEqual(env.readCommands(), [])
  })
})

test('an unread follow-up holds the renewal, by cap and by hand, without being lost or sent twice', async () => {
  const later = { ...alphaQuestion, msg_id: 'msg_later', replaces: [] as string[] }
  for (const [count, manual] of [[11, false], [1, true]] as const) {
    mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const item = answeredItem()
    await followUp({ 'bot:chat': { id: 'home', count }, [key]: watched() as never }, item, async ({ env, worker, serve, again }) => {
      assert.deepEqual(destinations(env), [['item 9', 'msg_again']])
      sourceState(env, asking(againQuestion, later))
      serve({ 'after-restart': chatList('fresh') })
      if (manual) await worker().request('bot', { newChat: true })
      const held = await again()
      assert.equal(commands(env, 'new-chat').length, 0)
      assert.deepEqual(held.pending, [{ msgId: 'msg_later', state: 'retenida' }])
      mock.timers.tick(10 * 60_000)
      const after = await again()
      assert.equal(commands(env, 'new-chat').length, 1)
      assert.ok(after.pending.some(row => row.msgId === 'msg_again' && row.state === 'envio_sin_confirmar'))
      assert.equal(handoffs(env).filter(row => row.subject === 'msg_again').length, 1)
    })
    mock.timers.reset()
  }
})

test('an unconfirmed follow-up is not recognized, and Reintentar makes a new item', async () => {
  const mark = { ...markFor(againQuestion, { at: Date.now() - 11 * 60_000 }), after: 'e3', continues: 'msg_alpha', commentEventId: 'e3' }
  await followUp({ [againKey]: mark as never }, answeredItem(), async ({ env, worker, again }) => {
    assert.deepEqual(readReconocidas(env).reconocidas, [])
    assert.equal(stored(env, againKey)!.state, 'envio_sin_confirmar')
    await worker().request('bot', { retry: 'msg_again' })
    await again()
    assert.deepEqual(destinations(env), [['chat', 'msg_again']])
    const retried = stored(env, againKey)!
    assert.deepEqual([retried.after, retried.continues, retried.commentEventId], [undefined, undefined, undefined])
  })
})

test('Reintentar of a half-done follow-up makes a new item and never applies the old answer', async () => {
  const item = rewritten(answeredItem())
  const mark = { ...markFor(againQuestion, { at: Date.now() - 11 * 60_000 }), after: 'e3', continues: 'msg_alpha' }
  await followUp({ [againKey]: mark as never }, item, async ({ env, worker, again }) => {
    await worker().request('bot', { retry: 'msg_again' })
    await again()
    await again()
    assert.deepEqual(destinations(env), [['chat', 'msg_again']])
    assert.deepEqual(env.readCommands(), [])
  })
})

test('comments written before the new question reach the asker once', async () => {
  for (const replacedOpen of [false, true]) {
    const item = replacedOpen ? openItem() : answeredItem()
    const old = replacedOpen ? markFor(alphaQuestion, { item: 9 }) : watched()
    if (replacedOpen) ownerSays(item, 'c1', 'Antes del reemplazo')
    await followUp({ [key]: old as never }, item, async ({ env, serve, again }) => {
      ownerSays(item, 'c2', 'Entre una y otra')
      ownerSays(askedAgain(rewritten(item)), 'e6', 'a) CSV', 'e5')
      serve()
      await again()
      sourceState(env, { ...fixture.alpha, questions: [],
        closed_questions: { msg_again: { reason: 'answered', answers: ['a) CSV'], origin: 'other', terminal: 'term_alpha_orq' } } })
      await again()
      await again()
      const passed = env.botCalls().filter(call => call.args[1] === 'send' && call.args[3] === 'term_alpha_orq')
        .map(call => call.body!.split('\n\n')[1])
      assert.deepEqual(passed, replacedOpen ? ['Antes del reemplazo', 'Entre una y otra'] : ['Entre una y otra'])
    })
  }
})
