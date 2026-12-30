import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import { readAfterBotRefresh, waitForBotRefresh } from './bot-refresh.fixture.ts'
import { botBrief, optionButton, ownerChoice, replyBodyError } from '../src/bot.ts'
import * as fuentes from '../src/fuentes.ts'
import type { BotEvent, BotItem, Question } from '../src/protocol.ts'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

function fixtureWorker(root: string) {
  return { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) }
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
  } catch (err) {
    throw new Error(`stuck at step=${step}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
  } finally {
    assert.equal(existsSync(unmocked), false, 'fixture attempted an unmocked Orca CLI operation')
  }
}

const botCliFixture = `#!/usr/bin/env python3
import json, os, pathlib, sys, uuid

args = sys.argv[1:]
body = sys.stdin.read() if "--body-file" in args else None
with pathlib.Path("calls.jsonl").open("a") as calls:
    calls.write(json.dumps(dict(args=args, body=body)) + "\\n")

if args[:2] == ["orchestration", "reply"]:
    body_index = args.index("--body") if "--body" in args else None
    if body_index is not None and args[body_index + 1].startswith("--"):
        sys.exit(1)
    pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(args) + "\\n")
    exit_code = int(os.environ.get("ORCA_EXIT", "0"))
    if exit_code == 0:
        print(json.dumps({"ok": True, "result": {"messageId": "msg_" + uuid.uuid4().hex[:12]}}))
    sys.exit(exit_code)
elif args[:3] == ["bot", "item", "list"]:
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
if key.startswith("page:") and "--chat" in args:
    response = responses.get("chat:" + args[args.index("--chat") + 1] + ":" + key, response)
if key == "chats":
    restarts = sum(1 for row in map(json.loads, pathlib.Path("calls.jsonl").read_text().splitlines()) if "new-chat" in row["args"])
    if restarts > 0 and f"after-restart-{restarts}" in responses:
        response = responses[f"after-restart-{restarts}"]
    elif restarts > 0 and "after-restart" in responses:
        response = responses["after-restart"]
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
if "error" in response:
    print(json.dumps(dict(id=request_id, ok=False, error=dict(code=response["error"], message="private CLI error"))))
    sys.exit(1)
print(json.dumps(dict(id=request_id, ok=True, result=response["result"])))
`

function setupEnv(options: {
  storage?: Record<string, JsonValue>
  settings?: Record<string, JsonValue>
  beta?: boolean
  interceptStorageSet?: boolean
  canal?: string | null
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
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
  if (options.canal !== null) setCanal(options.canal ?? 'bot\n')
  const localProjects = (options.beta ? ['alpha', 'beta'] : ['alpha']).map(id => {
    const path = join(root, id)
    mkdirSync(path)
    execFileSync('git', ['init', '-q', path])
    mkdirSync(join(path, '.git/supervisar'))
    writeFileSync(join(path, '.git/supervisar/run'), id === 'alpha' ? 'run_sup_alpha' : 'run_sup_beta')
    writeFileSync(join(path, 'estado.json'), JSON.stringify(fixture[id]))
    return { id, name: id, kind: 'git', path, hostId: 'local' }
  })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import pathlib, sys
args = sys.argv[1:]
assert args == ["--json"] or (len(args) == 3 and args[:2] == ["--json", "--pregunta"] and args[2].startswith("msg_"))
print(pathlib.Path("estado.json").read_text())
`)
  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  const orcaLog = join(root, 'orca-commands.jsonl')
  writeFileSync(join(binDir, 'orca'), botCliFixture, { mode: 0o755 })
  fixturePath(binDir)
  writeFileSync(join(root, 'responses.json'), '{}')

  let sendExit = 0
  let beforeSend: (() => void | Promise<void>) | undefined
  let beforeBot: ((command: string) => void | Promise<void>) | undefined
  const termLines = new Map<string, string[]>()

  const results: Record<string, unknown> = {
      'settings.get': { settings: options.settings ?? {} },
      'project.list': { projects: localProjects, truncated: false },
      'workspace.list': {
        workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }],
        truncated: false
      },
      'terminal.create': async ({ command, title }: { command: string; title: string }) => {
        if (!['Supervisar · respuesta', 'Supervisar · resuelta', 'Supervisar · lectura', 'Supervisar · bot'].includes(title)) {
          writeFileSync(join(root, 'unmocked-cli'), '')
          assert.fail('unmocked terminal: ' + title)
        }
        if (title === 'Supervisar · respuesta' || title === 'Supervisar · resuelta') await beforeSend?.()
        if (title === 'Supervisar · bot') await beforeBot?.(command)
        const terminalId = 'term_tmp_' + Math.random().toString(16).slice(2, 8)
        termLines.set(terminalId, runFixtureCommand(command, root, binDir, { ORCA_LOG: orcaLog, ORCA_EXIT: String(sendExit) }))
        return { terminalId }
      },
      'terminal.read': ({ terminalId }: { terminalId: string }) => {
        const lines = termLines.get(terminalId) ?? []
        return { lines, truncated: false }
      },
      'terminal.close': { closed: true },
      'statusBar.update': {}
  }

  let onStorageSet: ((key: string, value: JsonValue) => void) | undefined
  const store = new Map<string, JsonValue>(Object.entries(options.storage ?? {}))
  const host = mockHost({
    capabilities,
    storage: options.storage,
    results: {
      ...results,
      ...(options.interceptStorageSet ? {
        'storage.keys': () => ({ keys: [...store.keys()] }),
        'storage.get': ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
        'storage.set': ({ key, value }: { key: string; value: JsonValue }) => {
          onStorageSet?.(key, value)
          store.set(key, value)
          return { ok: true }
        },
        'storage.delete': ({ key }: { key: string }) => {
          store.delete(key)
          return { ok: true }
        }
      } : {})
    }
  })

  const readCommands = () => {
    try {
      return readFileSync(orcaLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[])
    } catch {
      return []
    }
  }

  return {
    root,
    stateDir,
    host,
    setCanal,
    setLatido,
    setSendExit: (code: number) => { sendExit = code },
    beforeBot: (cb: ((command: string) => void | Promise<void>) | undefined) => { beforeBot = cb },
    beforeSend: (cb: (() => void | Promise<void>) | undefined) => { beforeSend = cb },
    onStorageSet: (cb: ((key: string, value: JsonValue) => void) | undefined) => { onStorageSet = cb },
    sourceState: (report: unknown, project = 'alpha') =>
      writeFileSync(join(root, project, 'estado.json'), JSON.stringify(report)),
    botResponses: (responses: Record<string, unknown>) =>
      writeFileSync(join(root, 'responses.json'), JSON.stringify(responses)),
    botCalls: () => {
      try {
        return readFileSync(join(root, 'calls.jsonl'), 'utf8').trimEnd().split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as { args: string[]; body: string | null })
      } catch {
        return []
      }
    },
    readCommands,
    cleanup: () => cleanFixture(root)
  }
}

const alphaQuestion = fixture.alpha.questions[0] as Question
const betaQuestion = fixture.beta.questions[0] as Question
const closedAlpha = { ...fixture.alpha, questions: [], closed_questions: { msg_alpha: { reason: 'answered', answers: ['a) CSV'], origin: 'other' } } }
const home = (id = 'home') => ({ id, home: true, homeOf: 'owner', closed: false, lastActivityAt: 0 })
const chatList = (id = 'home') => ({ result: { chats: [home(id)] } })
const sendOk = { result: {} }
const openHome = { 'page:': { result: { items: [] } }, chats: chatList('home'), 'new-chat': sendOk, send: sendOk }
const commands = (env: ReturnType<typeof setupEnv>, part: string) => env.botCalls().filter(call => call.args.includes(part))
const forwards = (env: ReturnType<typeof setupEnv>) =>
  env.botCalls().filter(call => call.args[0] === 'orchestration' && call.args[1] === 'send' && call.args.includes('--chat'))
const notes = (env: ReturnType<typeof setupEnv>) =>
  env.botCalls().filter(call => call.args[0] === 'orchestration' && call.args[1] === 'send' && call.args.includes('--item'))

const markFor = (question = alphaQuestion, options: {
  project?: string; chatId?: string; at?: number; item?: number; state?: string; answer?: string;
  closedAt?: number; choiceEventId?: string; reason?: string; noted?: boolean
} = {}) => {
  const { body: _body, ...publication } = botBrief(question, options.project ?? 'alpha')
  return {
    msgId: question.msg_id, project: options.project ?? 'alpha', chatId: 'home', trigger: 'umbral',
    at: Date.now(), state: 'enviado', publication, ...options
  }
}

const mockItem = (question = alphaQuestion, chat = 'home', number = 9, choice?: string, status = 'needs_you', project = 'alpha') => {
  const brief = botBrief(question, project)
  const events: {
    id: string; kind: string; actor: { kind: string }
    data: { title?: string; description?: string; ask?: { questions: { prompt: string; options: { label: string }[] }[] }; text?: string; answers?: string }
  }[] = [
    { id: 'e1', kind: 'made', actor: { kind: 'bot' }, data: { title: brief.ask, description: brief.description } },
    { id: 'e2', kind: 'commented', actor: { kind: 'bot' },
      data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } }
  ]
  if (choice !== undefined) {
    events.push({ id: 'e3', kind: 'commented', actor: { kind: 'owner' }, data: { text: choice, answers: 'e2' } })
  }
  return { item: { number, chat: { id: chat }, status, description: brief.description }, events }
}
const page = (...items: ReturnType<typeof mockItem>[]) => ({ result: { items: items.map(row => row.item) } })

// --- Bug reproduction tests ---

test('manual newChat is not executed twice when new-chat succeeds but follow-up chats read fails', async () => {
  const env = setupEnv({ storage: { 'bot:chat': { id: 'home_1', count: 3 } } })
  env.botResponses({ ...openHome, chats: chatList('home_1'), 'after-restart-1': { error: 'transient' } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('bot', { newChat: true })
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, '--chat').length, 0)

    env.botResponses({ ...openHome, 'after-restart-1': chatList('home_2') })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'handoff').length, 1)
    assert.equal(commands(env, 'handoff')[0].args[7], 'home_2')

    const second = { ...alphaQuestion, msg_id: 'msg_second' }
    const itemAlpha = mockItem(alphaQuestion, 'home_2', 9)
    env.sourceState({ ...fixture.alpha, questions: [alphaQuestion, second] })
    env.botResponses({
      ...openHome,
      'after-restart-1': chatList('home_2'),
      'after-restart-2': chatList('home_3'),
      'page:': page(itemAlpha),
      'item:9': { result: itemAlpha }
    })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('automatic rotation does not restart the new Home again after a failed new-chat that rotated Home', async () => {
  const env = setupEnv({ storage: { 'bot:chat': { id: 'home_1', count: 12 } } })
  env.botResponses({ ...openHome, chats: chatList('home_1'), 'new-chat': { error: 'timeout' }, 'after-restart-1': chatList('home_2') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(commands(env, 'handoff')[0].args[7], 'home_2')

    const second = { ...alphaQuestion, msg_id: 'msg_second' }
    const itemAlpha = mockItem(alphaQuestion, 'home_2', 9)
    env.sourceState({ ...fixture.alpha, questions: [alphaQuestion, second] })
    env.botResponses({
      ...openHome,
      'after-restart-1': chatList('home_2'),
      'after-restart-2': chatList('home_3'),
      'page:': page(itemAlpha),
      'item:9': { result: itemAlpha }
    })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('a single corrupt bot:sent mark does not paralyze valid choices or new forwards', async () => {
  const itemBeta = mockItem(betaQuestion, 'home', 10, '  El lunes  ', 'done', 'beta')
  const env = setupEnv({
    beta: true,
    storage: {
      'bot:sent:msg_corrupt': { broken: true },
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10 }),
      'bot:chat': { id: 'home', count: 2 }
    }
  })
  env.sourceState({ ...fixture.alpha, questions: [alphaQuestion] }, 'alpha')
  env.botResponses({ ...openHome, 'page:': page(itemBeta), 'item:10': { result: itemBeta } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_beta', '--body', 'El lunes', '--json', '--full']])
    assert.equal(commands(env, 'handoff').length, 1)
    assert.ok(view.bot)
    assert.equal(view.bot.pending.some(row => row.msgId === 'msg_corrupt'), false)
    assert.equal(env.host.data().storage['bot:sent:msg_corrupt'], undefined)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('corrupt bot:chat or bot:restart exposes unforwarded questions instead of reporting empty pending', async () => {
  for (const corrupt of [
    { 'bot:chat': { id: 'home', count: -1 } },
    { 'bot:chat': 'corrupt' },
    { 'bot:restart': 'bogus' }
  ] as Record<string, JsonValue>[]) {
    const env = setupEnv({ storage: corrupt })
    env.botResponses(openHome)
    const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
    try {
      const view = await readAfterBotRefresh(worker)
      assert.ok(commands(env, 'handoff').length === 1 || view.bot?.pending.some(row => row.msgId === 'msg_alpha'))
    } finally {
      await worker.deactivate()
      env.cleanup()
    }
  }
})

test('a storage failure after delivering a bot reply does not mark it as respuesta_sin_confirmar', async () => {
  const item = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  const env = setupEnv({ interceptStorageSet: true, storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: item } })
  let storageSetThrew = false
  env.onStorageSet((key, value) => {
    if (key === 'bot:sent:msg_alpha' && (value as { answer?: string }).answer === 'respondida') {
      storageSetThrew = true
      throw new Error('transient storage failure')
    }
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(storageSetThrew, true)
    assert.equal(env.readCommands().length, 1)
    env.onStorageSet(undefined)
    const status = await refreshBotCycle(worker)
    assert.deepEqual(status.pending, [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('an earlier opcion_invalida from an unlinked item does not overwrite the real closure reason', async () => {
  const forged = mockItem(alphaQuestion, 'home', 9, 'a) CSV')
  forged.events[0].data.description = botBrief({ ...alphaQuestion, msg_id: 'msg_other' }, 'alpha').description
  const valid = mockItem(alphaQuestion, 'home', 10)
  const env = setupEnv({ storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion) } })
  env.botResponses({ 'page:': page(forged), 'item:9': { result: forged }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal((env.host.data().storage['bot:sent:msg_alpha'] as { reason?: string }).reason, 'opcion_invalida')

    env.sourceState(closedAlpha)
    env.botResponses({ 'page:': page(forged), 'item:9': { result: forged }, send: sendOk })
    await refreshBotCycle(worker)

    env.botResponses({ 'page:': page(forged, valid), 'item:9': { result: forged }, 'item:10': { result: valid }, send: sendOk })
    await refreshBotCycle(worker)
    const notes = commands(env, '--item')
    assert.deepEqual(notes.map(note => note.args[7]), ['9', '9', '10'])
    assert.ok(notes[0].body?.includes('Este ítem se publicó distinto de la pregunta y no puede llevar tu respuesta. Contestá en la pestaña de orq-importar.'))
    assert.ok(notes[1].body?.includes('Esta pregunta ya se contestó desde otro lado.'))
    assert.ok(notes[2].body?.includes('Esta pregunta ya se contestó desde otro lado.'))
    assert.deepEqual(env.readCommands(), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

// --- Passing adversarial coverage ---

test('corrupt mark for an open question stays pending until explicit retry replaces it', async () => {
  const key = 'bot:sent:msg_alpha'
  const corrupt = 'private-corrupt-value'
  const env = setupEnv({ storage: { [key]: corrupt, 'bot:chat': { id: 'home', count: 2 } } })
  env.botResponses(openHome)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(view.bot?.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(env.host.data().storage[key], corrupt)
    assert.equal(forwards(env).length, 0)
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.refresh')
    assert.equal(refresh?.outcome, 'degraded')
    assert.equal(refresh?.code, 'invalid_storage')
    assert.deepEqual(refresh?.keys, [key])
    assert.ok(worker.logs.every(line => !line.includes(corrupt)))

    const retried = await worker.request('bot', { retry: 'msg_alpha' })
    assert.equal(forwards(env).length, 1)
    assert.equal((env.host.data().storage[key] as { state?: string }).state, 'enviado')
    assert.deepEqual(retried.pending, [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('corrupt Home records respect the first-use wait and expose pending sends', async () => {
  const env = setupEnv({ storage: { 'bot:chat': 'private-chat', 'bot:restart': 'private-restart' } })
  env.botResponses({ ...openHome, chats: { result: { chats: [{ ...home(), lastActivityAt: Date.now(), lastTurn: { state: 'open' } }] } } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(view.bot?.pending, [{ msgId: 'msg_alpha', state: 'envio_sin_confirmar' }])
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(forwards(env).length, 0)
    const refresh = worker.logs.map(line => JSON.parse(line)).find(event => event.event === 'bot.refresh')
    assert.equal(refresh?.code, 'invalid_storage')
    assert.deepEqual(refresh?.keys, ['bot:chat', 'bot:restart'])
    assert.ok(worker.logs.every(line => !line.includes('private-chat') && !line.includes('private-restart')))

    env.botResponses({ ...openHome, 'after-restart': chatList('fresh') })
    const sent = await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(forwards(env).length, 1)
    assert.equal(env.host.data().storage['bot:restart'], 'private-restart')
    assert.deepEqual(sent.pending, [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('adversarial table: forgery, stale ask, colliding buttons, and body validation in bot.ts', () => {
  const q1: Question = {
    msg_id: 'msg_q1', orchestrator: '/priv/orq', created_at: '2026-12-13T10:00:00.000Z',
    question: '¿Sigo?', summary: '', options: ['a) sí', 'b) no'], options_text: '', recommended: 0,
    context: 'intent/p/plan.md', terminal: 'term_1'
  }
  const b1 = botBrief(q1, 'Alpha')
  const made1: BotEvent = { id: 'e1', kind: 'made', actor: 'bot', title: b1.ask, description: b1.description }
  const ask1: BotEvent = { id: 'e2', kind: 'commented', actor: 'bot', ask: { prompt: b1.ask, labels: b1.buttons } }
  const itemBase: BotItem = { number: 1, status: 'needs_you', chatId: 'h1', description: b1.description, events: [] }

  // Stale ask answered before a second ask was posted -> sin_eleccion
  const staleEvents: BotEvent[] = [
    made1, ask1,
    { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' },
    { id: 'e4', kind: 'commented', actor: 'bot', ask: { prompt: b1.ask, labels: b1.buttons } }
  ]
  assert.deepEqual(ownerChoice({ ...itemBase, events: staleEvents }, q1, b1, undefined), { rejected: 'sin_eleccion' })

  // Forged / edited publication cases -> opcion_invalida
  const badPublications: [string, Partial<BotItem>][] = [
    ['missing made', { events: [ask1, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' }] }],
    ['edited after choice', { events: [made1, ask1, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' }, { id: 'e4', kind: 'edited', actor: 'bot' }] }],
    ['made title mismatch', { events: [{ ...made1, title: 'Otro?' }, ask1, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' }] }],
    ['reordered buttons', { events: [made1, { ...ask1, ask: { prompt: b1.ask, labels: ['b) no', 'a) sí'] } }, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' }] }],
    ['extra button', { events: [made1, { ...ask1, ask: { prompt: b1.ask, labels: [...b1.buttons, 'c) quizás'] } }, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: 'a) sí' }] }]
  ]
  for (const [label, patch] of badPublications) {
    assert.deepEqual(ownerChoice({ ...itemBase, ...patch }, q1, b1, undefined), { eventId: 'e3', rejected: 'opcion_invalida' }, label)
  }

  for (const [label, text] of [['handwritten label', 'a'], ['handwritten prefix', 'a) sí pero sin paso 2']]) {
    assert.deepEqual(
      ownerChoice({ ...itemBase, events: [made1, ask1, { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text }] }, q1, b1, undefined),
      { eventId: 'e3', body: text },
      label
    )
  }

  // Two distinct >150-char options colliding on truncated button -> rejected, never guesses
  const optA = 'a) ' + 'x'.repeat(148) + ' UNO'
  const optB = 'a) ' + 'x'.repeat(148) + ' DOS'
  assert.equal(optionButton(optA), optionButton(optB))
  const qCollide = { ...q1, options: [optA, optB] }
  const bCollide = botBrief(qCollide, 'Alpha')
  const collideItem: BotItem = {
    number: 2, status: 'needs_you', chatId: 'h1', description: bCollide.description,
    events: [
      { id: 'e1', kind: 'made', actor: 'bot', title: bCollide.ask, description: bCollide.description },
      { id: 'e2', kind: 'commented', actor: 'bot', ask: { prompt: bCollide.ask, labels: bCollide.buttons } },
      { id: 'e3', kind: 'commented', actor: 'owner', answers: 'e2', text: optionButton(optA) }
    ]
  }
  assert.deepEqual(ownerChoice(collideItem, qCollide, bCollide, undefined), { eventId: 'e3', rejected: 'opcion_invalida' })

  // replyBodyError table (control chars & UTF-16 length boundary)
  const cases: [string, 'multilinea' | 'largo' | undefined][] = [
    ['', 'multilinea'], [' \t ', 'multilinea'], ['a\nb', 'multilinea'], ['a\rb', 'multilinea'],
    ['a\x00b', 'multilinea'], ['a\x7fb', 'multilinea'], ['a\u0085b', 'multilinea'], ['a\u2028b', 'multilinea'],
    ['a\u2029b', 'multilinea'], ['😀'.repeat(250), undefined], ['😀'.repeat(251), 'largo'],
    ['x'.repeat(500), undefined], ['x'.repeat(501), 'largo']
  ]
  for (const [body, expected] of cases) {
    assert.equal(replyBodyError(body), expected)
  }
})

test('panel responder racing while bot.refresh reads items neither duplicates reply nor forwards answered question', { timeout: 4000 }, async () => {
  const itemBeta = mockItem(betaQuestion, 'home', 10, '  El lunes  ', 'needs_you', 'beta')
  const env = setupEnv({
    beta: true,
    storage: {
      'bot:chat': { id: 'home', count: 1 },
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10 })
    }
  })
  env.botResponses({ ...openHome, 'page:': page(itemBeta), 'item:10': { result: itemBeta } })

  const { promise: inBotIo, resolve: botIoReached } = Promise.withResolvers<void>()
  const { promise: releaseBotIo, resolve: resumeBotIo } = Promise.withResolvers<void>()
  let held = false
  env.beforeBot(async cmd => {
    if (!held && cmd.includes('orca bot item show')) {
      held = true
      botIoReached()
      await releaseBotIo
    }
  })

  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const refresh = worker.request('pendientes')
    await inBotIo
    const panelAlpha = worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
    const panelBeta = worker.request('responder', { project: 'beta', msg_id: 'msg_beta', action: 'reply', body: 'Hoy' })
    // Wait until both panel replies are written before releasing bot.refresh().
    const deadline = Date.now() + 2000
    while (env.readCommands().length < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(env.readCommands().length, 2)
    resumeBotIo()
    await Promise.all([refresh, panelAlpha, panelBeta])
    await waitForBotRefresh(worker)

    assert.equal(forwards(env).length, 0)
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full'],
      ['orchestration', 'reply', '--id', 'msg_beta', '--body', 'Hoy', '--json', '--full']
    ])
    assert.equal(notes(env).length, 1)
    assert.match(notes(env)[0].body ?? '', /Esta pregunta ya se contestó desde otro lado./)
  } finally {
    resumeBotIo()
    await worker.deactivate()
    env.cleanup()
  }
})

test('worker restart reconciles enviando with item and respondiendo against conflicts', async () => {
  const itemAlpha = mockItem(alphaQuestion, 'home', 9, 'a) CSV', 'needs_you', 'alpha')
  const itemBeta = mockItem(betaQuestion, 'home', 10, '  El lunes  ', 'needs_you', 'beta')
  const env = setupEnv({
    beta: true,
    storage: {
      'bot:chat': { id: 'home', count: 2 },
      'bot:sent:msg_alpha': markFor(alphaQuestion, { state: 'enviando' }),
      'bot:sent:msg_beta': markFor(betaQuestion, { project: 'beta', item: 10, answer: 'respondiendo', choiceEventId: 'e3' })
    }
  })
  env.sourceState({
    ...fixture.beta, questions: [],
    conflicts: [{ ...betaQuestion, answers: [{ text: 'Hoy', origin: 'supervisor' }, { text: 'Mañana', origin: 'tab' }] }]
  }, 'beta')
  env.botResponses({ 'page:': page(itemAlpha), 'chat:home:page:': page(itemAlpha), 'item:9': { result: itemAlpha }, 'item:10': { result: itemBeta }, send: sendOk })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    assert.equal(forwards(env).length, 0)
    assert.ok(view.bot?.pending.some(row => row.msgId === 'msg_beta' && row.state === 'respuesta_sin_confirmar' && row.reason === 'conflicto'))
    await refreshBotCycle(worker)
    const warnings = notes(env)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].args[7], '10')
    assert.ok(warnings[0].args.includes('Avisar en ítem'))
    assert.ok(warnings[0].body?.includes('No se sabe si tu respuesta le llegó a ' + betaQuestion.orchestrator + '. No se volvió a mandar: fijate en su pestaña.'))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('show pagination past 50 events catches a late edited event and refuses to send the choice', async () => {
  const brief = botBrief(alphaQuestion, 'alpha')
  const events = Array.from({ length: 58 }, (_, i) => ({
    id: 'e' + (i + 1), kind: 'commented', actor: { kind: 'bot' }, data: {} as Record<string, unknown>
  }))
  events[0] = { id: 'e1', kind: 'made', actor: { kind: 'bot' }, data: { title: brief.ask, description: brief.description } }
  events[1] = { id: 'e2', kind: 'commented', actor: { kind: 'bot' },
    data: { ask: { questions: [{ prompt: brief.ask, options: brief.buttons.map(label => ({ label })) }] } } }
  events[54] = { id: 'e55', kind: 'commented', actor: { kind: 'owner' }, data: { text: 'a) CSV', answers: 'e2' } }
  events[57] = { id: 'e58', kind: 'edited', actor: { kind: 'bot' }, data: {} }

  const itemHeader = { number: 9, chat: { id: 'home' }, status: 'needs_you', description: brief.description, lastEventId: 'e58' }
  const env = setupEnv({ storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({
    send: sendOk,
    'item:9': { result: { item: itemHeader, events: events.slice(0, 50) } },
    'item:9:e50': { result: { item: itemHeader, events: events.slice(50) } },
    'item:9:e58': { result: { item: itemHeader, events: [] } }
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 0)
    assert.deepEqual(view.bot?.pending, [{ msgId: 'msg_alpha', state: 'rechazada', reason: 'opcion_invalida' }])
    const warnings = notes(env)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].args[7], '9')
    assert.ok(warnings[0].args.includes('Reabrir ítem'))
    assert.ok(warnings[0].body?.includes('Este ítem se publicó distinto de la pregunta y no puede llevar tu respuesta. Contestá en la pestaña de ' + alphaQuestion.orchestrator + '.'))
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('truncated show page aborts cleanly and the next valid cycle delivers the choice once', async () => {
  const item = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'done')
  const env = setupEnv({ storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9 }) } })
  env.botResponses({ 'item:9': { result: { ...item, truncated: true } } })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await readAfterBotRefresh(worker)
    assert.equal(env.readCommands().length, 0)

    env.botResponses({ 'item:9': { result: item } })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('multi-cycle: awaiting item blocks rotation at 12, then rotates and routes answers across both Homes', async () => {
  const env = setupEnv({
    beta: true,
    storage: {
      'bot:chat': { id: 'home_1', count: 12 },
      'bot:sent:msg_alpha': markFor(alphaQuestion, { chatId: 'home_1' })
    }
  })
  env.botResponses({ ...openHome, chats: chatList('home_1'), 'after-restart-1': chatList('home_2') })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    // msg_alpha is awaiting item (< 10 min), so rotation for msg_beta waits.
    await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 0)
    assert.equal(forwards(env).length, 0)

    // msg_alpha's item appears in home_1 with a choice; msg_beta rotates to home_2.
    const itemAlpha = mockItem(alphaQuestion, 'home_1', 9, 'a) CSV')
    env.botResponses({
      ...openHome,
      chats: chatList('home_1'),
      'after-restart-1': chatList('home_2'),
      'page:': page(itemAlpha),
      'chat:home_1:page:': page(itemAlpha),
      'item:9': { result: itemAlpha }
    })
    await refreshBotCycle(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.deepEqual(forwards(env).map(call => call.args.slice(6, 10)), [['--chat', 'home_2', '--subject', 'msg_beta']])
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])

    // msg_beta's choice arrives on home_2 and returns to msg_beta without touching msg_alpha again.
    const itemBeta = mockItem(betaQuestion, 'home_2', 10, 'Mañana', 'done', 'beta')
    env.sourceState(closedAlpha, 'alpha')
    env.botResponses({
      'page:': page(itemAlpha, itemBeta),
      'chat:home_2:page:': page(itemBeta),
      'item:9': { result: itemAlpha },
      'item:10': { result: itemBeta }
    })
    await refreshBotCycle(worker)
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full'],
      ['orchestration', 'reply', '--id', 'msg_beta', '--body', 'Mañana', '--json', '--full']
    ])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('channel switch mid-restart aborts bot send before marking or sending, and off-bot still reconciles existing marks', async () => {
  const env = setupEnv({ beta: true })
  env.botResponses({ ...openHome, 'after-restart-1': chatList('fresh') })
  env.beforeBot(command => {
    if (command.includes("'orca bot new-chat'")) env.setCanal('telegram\n')
  })
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    const view = await readAfterBotRefresh(worker)
    assert.equal(commands(env, 'new-chat').length, 1)
    assert.equal(forwards(env).length, 0)
    assert.equal(env.host.data().storage['bot:sent:msg_alpha'], undefined)
    assert.equal(view.channels?.kind, 'ok')
    assert.deepEqual(view.channels?.kind === 'ok' && Object.keys(view.channels.activos), ['telegram'])

    await assert.rejects(() => worker.request('bot', { newChat: true }), { code: 'conflict' })
    await assert.rejects(() => worker.request('bot', { retry: 'msg_alpha' }), { code: 'conflict' })
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  const offBot = setupEnv({
    canal: 'panel\n',
    storage: { 'bot:sent:msg_alpha': markFor(alphaQuestion, { item: 9 }) }
  })
  const answered = mockItem(alphaQuestion, 'home', 9, 'b) JSON', 'done')
  offBot.botResponses({ 'item:9': { result: answered } })
  const offWorker = await mountStarted(fixtureWorker(offBot.root), { host: offBot.host })
  try {
    await readAfterBotRefresh(offWorker)
    assert.deepEqual(offBot.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'b) JSON', '--json', '--full']])
    assert.equal(forwards(offBot).length, 0)
  } finally {
    await offWorker.deactivate()
    offBot.cleanup()
  }
})

test('REQ-2: unwritable respuestas.jsonl still delivers panel reply and reports ok', async () => {
  const env = setupEnv({ canal: 'panel\n' })
  const regPath = join(env.root, 'alpha/.git/supervisar/respuestas.jsonl')
  writeFileSync(regPath, '')
  chmodSync(regPath, 0o444)
  const worker = await mountStarted(fixtureWorker(env.root), { host: env.host })
  try {
    await worker.request('pendientes')
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      { ok: true }
    )
    assert.deepEqual(env.readCommands(), [['orchestration', 'reply', '--id', 'msg_alpha', '--body', 'a) CSV', '--json', '--full']])
    assert.equal(readFileSync(regPath, 'utf8'), '')
    const log = worker.logs.map(line => JSON.parse(line)).find(entry => entry.event === 'panel.responder')
    assert.equal(log?.outcome, 'success')
    assert.equal(log?.operation, 'orca orchestration reply')
  } finally {
    chmodSync(regPath, 0o644)
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-2: reply text with quotes, newlines, $(), and leading dash reaches orca unchanged and records canal', async () => {
  const env = setupEnv({ canal: 'panel\n' })
  const multiline = "-$(echo boom) 'uno' \"dos\"\nlínea dos"
  const singleLine = "-$(echo boom) 'uno' \"dos\" `id`"
  const botText = "-$(echo bot) 'tres' \"cuatro\""
  const freeAlpha = { ...alphaQuestion, options: [], options_text: '', recommended: null }
  env.sourceState({ ...fixture.alpha, questions: [freeAlpha] }, 'alpha')
  let workerOrca!: OrcaWorkerApi
  const base = fixtureWorker(env.root)
  const worker = await mountStarted({
    ...base,
    default: (orca: OrcaWorkerApi) => {
      workerOrca = orca
      return base.default(orca)
    }
  }, { host: env.host })
  try {
    await fuentes.sendPanelResponse(
      workerOrca,
      'local-folder', new Set(), 'reply', 'msg_direct', multiline, undefined, () => {}, 'panel', join(env.root, 'alpha')
    )
    await worker.request('pendientes')
    assert.deepEqual(
      await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: singleLine }),
      { ok: true }
    )
    assert.deepEqual(env.readCommands(), [
      ['orchestration', 'reply', '--id', 'msg_direct', '--body=' + multiline, '--json', '--full'],
      ['orchestration', 'reply', '--id', 'msg_alpha', '--body=' + singleLine, '--json', '--full']
    ])
    const regLines = readFileSync(join(env.root, 'alpha/.git/supervisar/respuestas.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(regLines.length, 2)
    assert.deepEqual(regLines.map(row => row.canal), ['panel', 'panel'])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }

  const botEnv = setupEnv({
    storage: {
      'bot:chat': { id: 'home', count: 1 },
      'bot:sent:msg_alpha': markFor(freeAlpha, { item: 9 })
    }
  })
  botEnv.sourceState({ ...fixture.alpha, questions: [freeAlpha] }, 'alpha')
  const item = mockItem(freeAlpha, 'home', 9, botText)
  botEnv.botResponses({ 'page:': page(item), 'item:9': { result: item } })
  const botWorker = await mountStarted(fixtureWorker(botEnv.root), { host: botEnv.host })
  try {
    await readAfterBotRefresh(botWorker)
    assert.deepEqual(botEnv.readCommands(), [
      ['orchestration', 'reply', '--id', 'msg_alpha', '--body=' + botText, '--json', '--full']
    ])
    const botReg = readFileSync(join(botEnv.root, 'alpha/.git/supervisar/respuestas.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(botReg.length, 1)
    assert.equal(botReg[0].canal, 'bot')
  } finally {
    await botWorker.deactivate()
    botEnv.cleanup()
  }
})
