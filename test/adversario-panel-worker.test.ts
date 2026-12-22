import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

function setupEnv(options: {
  settings?: Record<string, unknown>
  terminalCreate?: (args: { command: string; title: string }) => unknown
  terminalRead?: () => unknown
  terminalClose?: () => unknown
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-worker-'))
  const alphaPath = join(root, 'alpha')
  mkdirSync(alphaPath)
  execFileSync('git', ['init', '-q', alphaPath])
  mkdirSync(join(alphaPath, '.git/supervisar'))
  writeFileSync(join(alphaPath, '.git/supervisar/run'), 'run_sup_alpha')
  writeFileSync(join(alphaPath, 'estado.json'), JSON.stringify(fixture.alpha))

  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import pathlib, sys
args = sys.argv[1:]
assert args == ["--json"] or (len(args) == 3 and args[:2] == ["--json", "--pregunta"] and args[2].startswith("msg_"))
print(pathlib.Path("estado.json").read_text())
`)

  const binDir = join(root, 'bin')
  mkdirSync(binDir)
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(binDir, tool))
  const orcaLog = join(root, 'orca-commands.jsonl')
  writeFileSync(join(binDir, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
if args[:2] == ["orchestration", "reply"] or args[:2] == ["orchestration", "send"]:
    pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(args) + "\\n")
    sys.exit(int(os.environ.get("ORCA_EXIT", "0")))
sys.exit(99)
`, { mode: 0o755 })

  let sendExit = 0
  let lines: string[] = []
  const sendingTerminals = new Set<string>()
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')))

  const host = mockHost({
    capabilities,
    results: {
      'settings.get': () => ({ settings: options.settings ?? {} }),
      'project.list': () => ({ projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: alphaPath, hostId: 'local' }], truncated: false }),
      'workspace.list': () => ({
        workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }],
        truncated: false
      }),
      'terminal.create': async (args: { command: string; title: string }) => {
        const isSend = args.title === 'Supervisar · respuesta' || args.title === 'Supervisar · resuelta'
        if (isSend && options.terminalCreate) {
          return options.terminalCreate(args)
        }
        lines = execFileSync('/usr/bin/sh', ['-c', args.command], {
          cwd: root, encoding: 'utf8', env: { ...env, PATH: binDir, ORCA_LOG: orcaLog, ORCA_EXIT: String(sendExit) }
        }).trimEnd().split('\n')
        const terminalId = isSend ? 'term_send_1' : 'term_read_1'
        if (isSend) sendingTerminals.add(terminalId)
        return { terminalId }
      },
      'terminal.read': ({ terminalId }: { terminalId: string }) =>
        sendingTerminals.has(terminalId) && options.terminalRead ? options.terminalRead() : { lines, truncated: false },
      'terminal.close': ({ terminalId }: { terminalId: string }) =>
        sendingTerminals.has(terminalId) && options.terminalClose ? options.terminalClose() : { closed: true },
      'statusBar.update': {}
    }
  })

  return {
    root,
    host,
    workerModule: { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) },
    setSendExit: (code: number) => { sendExit = code },
    setEstado: (report: unknown) => writeFileSync(join(alphaPath, 'estado.json'), JSON.stringify(report)),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('REQ-10 worker: pre-attempt timeout throws action_failed while post-attempt uncertain delivery returns uncertain only for reply and never logs body', async () => {
  // 1. Pre-attempt timeout during terminal.create for lectura -> action_failed, not uncertain
  const envPre = setupEnv()
  const hostPre = mockHost({
    capabilities,
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: join(envPre.root, 'alpha'), hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: envPre.root, name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ title }: { title: string }) => {
        if (title === 'Supervisar · lectura') throw hostError('timeout', 'Lectura vencida')
        return { terminalId: 'term_tmp' }
      },
      'statusBar.update': {}
    }
  })
  const workerPre = await mountWorker(envPre.workerModule, { host: hostPre })
  try {
    await assert.rejects(
      () => workerPre.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'secreto-privado' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    assert.ok(workerPre.logs.every(line => !line.includes('secreto-privado')))
  } finally {
    await workerPre.deactivate()
    envPre.cleanup()
  }

  // 2. Post-attempt ambiguous terminal.create failure -> uncertain for reply, throws for resuelta
  const envPost = setupEnv({
    terminalCreate: () => { throw hostError('timeout', 'Terminal timeout') }
  })
  const workerPost = await mountWorker(envPost.workerModule, { host: envPost.host })
  try {
    const res = await workerPost.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'respuesta-privada' })
    assert.deepEqual(res, { ok: false, uncertain: true, message: 'Orca no pudo abrir terminal temporal.' })
    await assert.rejects(
      () => workerPost.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
    const log = workerPost.logs.map(line => JSON.parse(line)).find(ev => ev.event === 'panel.responder' && ev.outcome === 'uncertain')
    assert.equal(log?.code, 'delivery_uncertain')
    assert.ok(workerPost.logs.every(line => !line.includes('respuesta-privada')))
  } finally {
    await workerPost.deactivate()
    envPost.cleanup()
  }

  // 3. Confirmed non-zero CLI exit even when terminal.close fails -> throws action_failed (not uncertain)
  const envExit = setupEnv({
    terminalClose: () => { throw hostError('timeout', 'Close timeout') }
  })
  envExit.setSendExit(1)
  const workerExit = await mountWorker(envExit.workerModule, { host: envExit.host })
  try {
    await assert.rejects(
      () => workerExit.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
  } finally {
    await workerExit.deactivate()
    envExit.cleanup()
  }

  // 4. Ambiguous terminal.read host error -> uncertain for reply, throws for resuelta
  const envReadErr = setupEnv({
    terminalRead: () => { throw hostError('timeout', 'Lectura de terminal vencida') }
  })
  const workerReadErr = await mountWorker(envReadErr.workerModule, { host: envReadErr.host })
  try {
    const res = await workerReadErr.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
    assert.deepEqual(res, { ok: false, uncertain: true, message: 'Orca no pudo leer terminal temporal.' })
    await assert.rejects(
      () => workerReadErr.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'action_failed'
    )
  } finally {
    await workerReadErr.deactivate()
    envReadErr.cleanup()
  }
})

test('REQ-10 worker: post-attempt terminal_timeout returns uncertain for reply and throws timeout for resuelta', async () => {
  let now = 1_000_000
  const clock = mock.method(performance, 'now', () => now)
  const env = setupEnv({
    terminalRead: () => {
      now += 25_000
      return { lines: [], truncated: false }
    }
  })
  const worker = await mountWorker(env.workerModule, { host: env.host })
  try {
    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'a) CSV' })
    assert.deepEqual(res, { ok: false, uncertain: true, message: 'La terminal no confirmó el envío a tiempo.' })
    const log = worker.logs.map(line => JSON.parse(line)).find(ev => ev.event === 'panel.responder' && ev.outcome === 'uncertain')
    assert.equal(log?.code, 'delivery_uncertain')
    assert.equal(log?.cause_code, 'terminal_timeout')

    await assert.rejects(
      () => worker.request('responder', { project: 'alpha', msg_id: 'msg_alpha', action: 'resuelta' }),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'timeout'
    )
  } finally {
    clock.mock.restore()
    await worker.deactivate()
    env.cleanup()
  }
})

test('REQ-13 worker: computes conflict labels for uppercase, separator, text match, and ambiguous cases via bundled estado', async () => {
  const env = setupEnv()
  env.setEstado({
    questions: [],
    conflicts: [{
      ...fixture.alpha.questions[0],
      msg_id: 'msg_conflict_labels',
      options: ['A) Sí', 'B) Sí', 'C) Quizás'],
      answers: [
        { text: 'a) Sí', origin: 'supervisor' },
        { text: 'B — seguro', origin: 'tab' },
        { text: 'Sí', origin: 'other' },
        { text: 'Quizás', origin: 'other' },
        { text: 'D) Ninguna', origin: 'other' }
      ]
    }],
    caidos: []
  })
  const worker = await mountWorker(env.workerModule, { host: env.host })
  try {
    const view = await worker.request('pendientes')
    assert.deepEqual(view.projects[0].conflicts[0].answers, [
      { text: 'a) Sí', origin: 'supervisor', label: 'a' },
      { text: 'B — seguro', origin: 'tab', label: 'b' },
      { text: 'Sí', origin: 'other', label: null },
      { text: 'Quizás', origin: 'other', label: 'c' },
      { text: 'D) Ninguna', origin: 'other', label: null }
    ])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})
