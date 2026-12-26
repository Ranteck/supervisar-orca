import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { lineReader } from '../src/linea.ts'
import { runProcess } from '../src/fuentes.ts'
import type { Linea, LineaTrabajo } from '../src/protocol.ts'
import * as main from '../src/worker.ts'
import { mountStarted } from './started.fixture.ts'

const fixture: Linea = JSON.parse(readFileSync(new URL('./fixtures/linea.json', import.meta.url), 'utf8'))
const baseOpen: LineaTrabajo = structuredClone(fixture.filas[0].trabajo!)
const baseClosed: LineaTrabajo = structuredClone(fixture.filas[1].trabajo!)
const minute = 60_000
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

const fakeTrazaScript = `#!/usr/bin/env python3
import fcntl, json, os, pathlib, subprocess, sys, time

state_dir = pathlib.Path(os.environ["FAKE_TRAZA_DIR"])
spec = json.loads((state_dir / "spec.json").read_text())
args = sys.argv[1:]
cwd = os.getcwd()
call_id = f"{time.time_ns()}-{os.getpid()}"

active_dir = state_dir / "active"
active_dir.mkdir(exist_ok=True)
active_file = active_dir / call_id
lock_path = state_dir / ".lock"

with lock_path.open("a+") as lock_file:
    fcntl.flock(lock_file, fcntl.LOCK_EX)
    active_file.write_text(json.dumps({"args": args, "cwd": cwd, "pid": os.getpid()}))
    with (state_dir / "calls.jsonl").open("a") as log:
        log.write(json.dumps({
            "args": args,
            "cwd": cwd,
            "isolated": bool(sys.flags.isolated),
            "dont_write_bytecode": bool(sys.dont_write_bytecode),
            "ts": time.time(),
            "pid": os.getpid(),
        }) + "\\n")
    current_active = len(list(active_dir.iterdir()))
    max_file = state_dir / "max_active"
    prev = int(max_file.read_text()) if max_file.exists() else 0
    if current_active > prev:
        max_file.write_text(str(current_active))

try:
    if "--recientes" in args:
        entry = spec["recientes"].get(cwd, {"stdout": json.dumps({"version": 1, "trabajos": []}), "exit": 0})
    else:
        intent = args[0]
        entry = spec["detalles"].get(f"{cwd}::{intent}") or spec["detalles"].get(intent)
        if entry is None:
            entry = {"exit": 1, "stderr": json.dumps({"code": "not_found", "message": "secret missing message"})}

    if entry.get("spawn_grandchild"):
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        (state_dir / entry["spawn_grandchild"]).write_text(str(proc.pid))

    if entry.get("started_file"):
        (state_dir / entry["started_file"]).write_text(str(os.getpid()))

    if entry.get("wait_file"):
        gate = state_dir / entry["wait_file"]
        while not gate.exists():
            time.sleep(0.01)

    if entry.get("sleep_s"):
        time.sleep(entry["sleep_s"])

    if entry.get("stderr"):
        sys.stderr.write(entry["stderr"])
    if entry.get("stdout"):
        sys.stdout.write(entry["stdout"])
    sys.exit(entry.get("exit", 0))
finally:
    with lock_path.open("a+") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        active_file.unlink(missing_ok=True)
`

type FakeEntry = {
  stdout?: string
  stderr?: string
  exit?: number
  wait_file?: string
  started_file?: string
  spawn_grandchild?: string
  sleep_s?: number
}

type FakeSpec = {
  recientes: Record<string, FakeEntry>
  detalles: Record<string, FakeEntry>
}

function makeEnv(projects: { id: string; name: string }[], initial: FakeSpec = { recientes: {}, detalles: {} }) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-linea-'))
  const bin = join(root, 'bin')
  const stateDir = join(root, 'state')
  const trazaPath = join(root, 'traza')
  mkdirSync(bin)
  mkdirSync(stateDir)
  writeFileSync(trazaPath, fakeTrazaScript)
  chmodSync(trazaPath, 0o755)
  writeFileSync(join(stateDir, 'spec.json'), JSON.stringify(initial))
  const projectDirs = projects.map(project => {
    const path = join(root, 'proj-' + project.id)
    mkdirSync(path)
    return { ...project, path, kind: 'git' as const, hostId: 'local' as const }
  })
  const logs: Record<string, unknown>[] = []
  const rawLogs: string[] = []
  const events: { name: string; payload: unknown }[] = []
  const eventListeners: ((name: string, payload: unknown) => void)[] = []
  const orca = {
    host: {
      async call(method: string) {
        switch (method) {
          case 'project.list': return { projects: projectDirs, truncated: false }
          case 'settings.get': return { settings: {} }
          case 'workspace.list': return { workspaces: projectDirs.map(p => ({ id: 'ws-' + p.id, projectId: p.id, hostId: 'local', kind: 'worktree', path: p.path, name: p.name })), truncated: false }
          default: throw new Error('unexpected host call: ' + method)
        }
      }
    },
    panels: {
      post(name: string, payload: unknown) {
        events.push({ name, payload })
        for (const fn of eventListeners) fn(name, payload)
      }
    },
    log(line: string) {
      rawLogs.push(line)
      logs.push(JSON.parse(line) as Record<string, unknown>)
    }
  } as unknown as OrcaWorkerApi

  const previous = process.env.FAKE_TRAZA_DIR
  process.env.FAKE_TRAZA_DIR = stateDir

  const callsPath = join(stateDir, 'calls.jsonl')
  const readCalls = () => existsSync(callsPath)
    ? readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {
        args: string[]; cwd: string; isolated: boolean; dont_write_bytecode: boolean; ts: number; pid: number
      })
    : []

  const setSpec = (spec: FakeSpec) => writeFileSync(join(stateDir, 'spec.json'), JSON.stringify(spec))
  const release = (name: string) => writeFileSync(join(stateDir, name), 'go')
  const maxActive = () => existsSync(join(stateDir, 'max_active')) ? Number(readFileSync(join(stateDir, 'max_active'), 'utf8')) : 0
  const waitForFile = async (name: string, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs
    while (!existsSync(join(stateDir, name))) {
      if (Date.now() > deadline) throw new Error('timed out waiting for ' + name)
      await delay(10)
    }
    return readFileSync(join(stateDir, name), 'utf8').trim()
  }
  const waitForEvents = async (predicate: () => boolean, timeoutMs = 5000) => {
    const end = performance.now() + timeoutMs
    while (!predicate()) {
      if (performance.now() > end) throw new Error('timed out waiting for condition')
      await delay(10)
    }
  }

  return {
    root, bin, stateDir, trazaPath, projectDirs, orca, logs, rawLogs, events, eventListeners,
    readCalls, setSpec, release, maxActive, waitForFile, waitForEvents,
    cleanup() {
      if (previous === undefined) delete process.env.FAKE_TRAZA_DIR
      else process.env.FAKE_TRAZA_DIR = previous
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function recientesJson(trabajos: { run: string; intent: string; estado: 'abierto' | 'terminado' | 'abandonado'; cerrado: string | null }[]) {
  return JSON.stringify({ version: 1, trabajos })
}

function trabajoJson(overrides: Partial<LineaTrabajo> & Record<string, unknown> = {}) {
  return JSON.stringify({ ...structuredClone(baseOpen), ...overrides })
}

test('runProcess passes cwd and kills child and grandchild on timeout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-runproc-'))
  const pidFile = join(root, 'grandchild.pid')
  const cwdFile = join(root, 'cwd.txt')
  const script = join(root, 'slow.py')
  writeFileSync(script, `import os, pathlib, subprocess, sys, time
pathlib.Path(sys.argv[1]).write_text(os.getcwd())
p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
pathlib.Path(sys.argv[2]).write_text(str(p.pid))
time.sleep(120)
`)
  try {
    await assert.rejects(
      () => runProcess(['python3', '-I', '-B', script, cwdFile, pidFile], root, 'prueba', undefined, 300, root),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'process_timeout'
    )
    assert.equal(readFileSync(cwdFile, 'utf8'), root)
    const gpid = Number(readFileSync(pidFile, 'utf8'))
    await delay(100)
    assert.equal(isPidAlive(gpid), false, 'grandchild process must be killed on timeout')
  } finally {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('first request returns immediately as calculando and row shows calculando until detail finishes', async () => {
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  env.setSpec({
    recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
    detalles: { 'intent/riego/intent.md': { started_file: 'detail.started', wait_file: 'detail.go', stdout: trabajoJson() } }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    const first = reader.request()
    assert.deepEqual(first, { filas: [], calculado: null })
    assert.equal(first.error, undefined)

    await env.waitForFile('detail.started')
    const mid = reader.request()
    assert.equal(mid.calculado, null)
    assert.equal(mid.filas.length, 1)
    assert.equal(mid.filas[0].calculando, true)
    assert.equal(mid.filas[0].trabajo, undefined)

    env.release('detail.go')
    await env.waitForEvents(() => env.events.length >= 2)
    const done = reader.request()
    assert.ok(done.calculado !== null)
    assert.equal(done.filas[0].calculando, undefined)
    assert.equal(done.filas[0].error, undefined)
    assert.deepEqual(done.filas[0].trabajo, baseOpen)

    const calls = env.readCalls()
    assert.ok(calls.length === 2)
    for (const call of calls) {
      assert.equal(call.cwd, proj.path)
      assert.equal(call.isolated, true)
      assert.equal(call.dont_write_bytecode, true)
    }
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('rhythm: 4-minute refresh, zero jobs, failed recientes, no overlap on 5-minute round, and stops when unrequested', async () => {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const timers: { at: number; fn: () => void; cleared: boolean }[] = []
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const timeoutMock = mock.method(globalThis, 'setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== undefined && ms >= 4 * minute) {
      const entry = { at: fakeNow + ms, fn: () => fn(...rest), cleared: false }
      timers.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    }
    return realSetTimeout(fn, ms, ...rest)
  })
  const clearMock = mock.method(globalThis, 'clearTimeout', (handle: ReturnType<typeof setTimeout> | undefined) => {
    const entry = timers.find(item => (item as unknown) === handle)
    if (entry) entry.cleared = true
    else realClearTimeout(handle)
  })
  const fireDue = () => {
    for (const entry of [...timers]) {
      if (!entry.cleared && entry.at <= fakeNow) {
        entry.cleared = true
        entry.fn()
      }
    }
  }

  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  env.setSpec({
    recientes: { [proj.path]: { stdout: recientesJson([]) } },
    detalles: {}
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    // Round 1: zero jobs, panel listens to final linea.changed and calls request() again.
    let autoRequest = true
    env.eventListeners.push(() => {
      if (autoRequest) reader.request()
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 1)
    assert.deepEqual(reader.request().filas, [])
    assert.equal(reader.request().calculado, '2026-03-10T18:00:00.000Z')
    assert.equal(reader.request().error, undefined)

    // Before 4 minutes, nothing reruns.
    fakeNow += 3 * minute + 59_000
    fireDue()
    await delay(30)
    assert.equal(env.readCalls().length, 1)

    // Round 2 at 4 minutes: fails --recientes, sets Linea.error and calculado.
    env.setSpec({
      recientes: { [proj.path]: { exit: 1, stderr: JSON.stringify({ code: 'boom', message: 'secret boom' }) } },
      detalles: {}
    })
    fakeNow += 1000
    fireDue()
    await env.waitForEvents(() => env.events.length === 2)
    const afterFail = reader.request()
    assert.ok(afterFail.error?.includes('huerta'))
    assert.equal(afterFail.calculado, '2026-03-10T18:04:00.000Z')

    // Round 3 at 8 minutes: discovers a new job and runs for 5 minutes (no overlap).
    env.setSpec({
      recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
      detalles: { 'intent/riego/intent.md': { started_file: 'r3.started', wait_file: 'r3.go', stdout: trabajoJson() } }
    })
    fakeNow += 4 * minute
    fireDue()
    await env.waitForFile('r3.started')
    const callsDuringR3 = env.readCalls().length
    // Even if time jumps 5 minutes and panel calls request(), no second round overlaps.
    fakeNow += 5 * minute
    fireDue()
    reader.request()
    await delay(30)
    assert.equal(env.readCalls().length, callsDuringR3, '5-minute round must not overlap with another round')

    // Fold section: stop requesting after final linea.changed.
    autoRequest = false
    env.release('r3.go')
    await env.waitForEvents(() => env.events.length >= 4)
    const callsAfterR3 = env.readCalls().length

    // Advance 10 minutes with no request after final notice: nothing runs.
    fakeNow += 10 * minute
    fireDue()
    await delay(30)
    assert.equal(env.readCalls().length, callsAfterR3)

    // After the round ended (5 min elapsed since start), a new request starts Round 4 immediately.
    reader.request()
    await env.waitForEvents(() => env.events.length >= 6)
    assert.equal(reader.request().filas.length, 1)
    assert.equal(reader.request().error, undefined)
    const callsAfterR4 = env.readCalls().length
    // The request() calls above came less than 4 minutes after the last round started: they started none and armed the
    // timer for the rest of the interval.
    fakeNow += 3 * minute
    fireDue()
    await delay(30)
    assert.equal(env.readCalls().length, callsAfterR4)
    fakeNow += minute
    fireDue()
    await env.waitForEvents(() => env.events.length >= 8)
    const callsAfterFoldRound = env.readCalls().length
    fakeNow += 10 * minute
    fireDue()
    await delay(30)
    assert.equal(env.readCalls().length, callsAfterFoldRound)
  } finally {
    reader.stop()
    nowMock.mock.restore()
    timeoutMock.mock.restore()
    clearMock.mock.restore()
    env.cleanup()
  }
})

test('open -> closed recalculates once, closed stays cached, and new run replaces old', async () => {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    // Round 1: open
    env.setSpec({
      recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
      detalles: { 'intent/riego/intent.md': { stdout: trabajoJson({ run: 'run_riego', estado: 'abierto' }) } }
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 2)
    assert.equal(reader.request().filas[0].trabajo?.estado, 'abierto')

    // Round 2: --recientes now says closed, cached detail is still 'abierto' -> MUST recalculate
    fakeNow += 4 * minute
    env.setSpec({
      recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'terminado', cerrado: '2026-03-10T18:03:00Z' }]) } },
      detalles: { 'intent/riego/intent.md': { stdout: trabajoJson({ ...baseClosed, run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'terminado' }) } }
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 4)
    assert.equal(reader.request().filas[0].trabajo?.estado, 'terminado')
    const detailCallsAfterClosed = env.readCalls().filter(c => !c.args.includes('--recientes')).length
    assert.equal(detailCallsAfterClosed, 2)

    // Round 3: still closed, cached detail already says 'terminado' -> MUST NOT recalculate
    fakeNow += 4 * minute
    reader.request()
    await env.waitForEvents(() => env.events.length === 5)
    assert.equal(env.readCalls().filter(c => !c.args.includes('--recientes')).length, 2)

    // Round 4: new run for same intent -> MUST calculate fresh
    fakeNow += 4 * minute
    env.setSpec({
      recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego_2', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
      detalles: { 'intent/riego/intent.md': { stdout: trabajoJson({ run: 'run_riego_2', intent: 'intent/riego/intent.md', estado: 'abierto' }) } }
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 7)
    assert.equal(reader.request().filas.length, 1)
    assert.equal(reader.request().filas[0].run, 'run_riego_2')
    assert.equal(reader.request().filas[0].trabajo?.run, 'run_riego_2')
    assert.equal(env.readCalls().filter(c => !c.args.includes('--recientes')).length, 3)
  } finally {
    reader.stop()
    nowMock.mock.restore()
    env.cleanup()
  }
})

test('never runs more than two traza processes concurrently including recientes', async () => {
  const env = makeEnv([
    { id: 'p1', name: 'uno' },
    { id: 'p2', name: 'dos' },
    { id: 'p3', name: 'tres' }
  ])
  const [p1, p2, p3] = env.projectDirs
  env.setSpec({
    recientes: {
      [p1.path]: { sleep_s: 0.08, stdout: recientesJson([{ run: 'run_1a', intent: 'intent/a/intent.md', estado: 'abierto', cerrado: null }, { run: 'run_1b', intent: 'intent/b/intent.md', estado: 'abierto', cerrado: null }]) },
      [p2.path]: { sleep_s: 0.08, stdout: recientesJson([{ run: 'run_2a', intent: 'intent/c/intent.md', estado: 'abierto', cerrado: null }]) },
      [p3.path]: { sleep_s: 0.08, stdout: recientesJson([{ run: 'run_3a', intent: 'intent/d/intent.md', estado: 'abierto', cerrado: null }]) }
    },
    detalles: {
      'intent/a/intent.md': { sleep_s: 0.08, stdout: trabajoJson({ run: 'run_1a', intent: 'intent/a/intent.md' }) },
      'intent/b/intent.md': { sleep_s: 0.08, stdout: trabajoJson({ run: 'run_1b', intent: 'intent/b/intent.md' }) },
      'intent/c/intent.md': { sleep_s: 0.08, stdout: trabajoJson({ run: 'run_2a', intent: 'intent/c/intent.md' }) },
      'intent/d/intent.md': { sleep_s: 0.08, stdout: trabajoJson({ run: 'run_3a', intent: 'intent/d/intent.md' }) }
    }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.events.length === 5)
    assert.ok(env.maxActive() <= 2, 'max active processes was ' + env.maxActive())
    assert.equal(reader.request().filas.length, 4)
    assert.ok(reader.request().filas.every(f => f.trabajo && !f.error))
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('version 2, broken JSON, mismatch, extra fields, and project failure are handled and logged safely', async () => {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const env = makeEnv([
    { id: 'ok', name: 'CANARY_PROJECT_OK' },
    { id: 'bad', name: 'CANARY_PROJECT_BAD' }
  ])
  const [okProj, badProj] = env.projectDirs
  const extraWork = {
    ...structuredClone(baseOpen),
    run: 'run_ok',
    intent: 'intent/ok/intent.md',
    secret_field: 'CANARY_SECRET',
    fases: baseOpen.fases.map(f => ({ ...f, extra: 'x' })),
    tiempos: { ...baseOpen.tiempos, extra: 1 },
    consumo: { ...baseOpen.consumo, extra: 2 },
    marcas: { ...baseOpen.marcas, extra: 3 },
    agentes: baseOpen.agentes.map(a => ({
      ...a,
      titulo: a.titulo ? 'CANARY_TITLE_SENSITIVE' : null,
      extra_agent: true,
      consumo: { ...a.consumo, extra_c: true }
    }))
  }
  env.setSpec({
    recientes: {
      [okProj.path]: {
        stdout: JSON.stringify({
          version: 1,
          extra_root: true,
          trabajos: [
            { run: 'run_ok', intent: 'intent/ok/intent.md', estado: 'abierto', cerrado: null, extra_job: true },
            { run: 'run_v2', intent: 'intent/v2/intent.md', estado: 'abierto', cerrado: null },
            { run: 'run_badjson', intent: 'intent/badjson/intent.md', estado: 'abierto', cerrado: null },
            { run: 'run_mismatch', intent: 'intent/mismatch/intent.md', estado: 'abierto', cerrado: null }
          ]
        })
      },
      [badProj.path]: { exit: 1, stderr: JSON.stringify({ code: 'traza_boom', message: 'CANARY_STDERR_MSG' }) }
    },
    detalles: {
      'intent/ok/intent.md': { stdout: JSON.stringify(extraWork) },
      'intent/v2/intent.md': { stdout: trabajoJson({ version: 2, run: 'run_v2', intent: 'intent/v2/intent.md' }) },
      'intent/badjson/intent.md': { stdout: '{not-json' },
      'intent/mismatch/intent.md': { stdout: trabajoJson({ run: 'run_other', intent: 'intent/mismatch/intent.md' }) }
    }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.events.length === 5)
    const snap = reader.request()
    assert.ok(snap.error?.includes('CANARY_PROJECT_BAD'))
    assert.ok(snap.calculado !== null)
    const byRun = new Map(snap.filas.map(f => [f.run, f]))
    const okRow = byRun.get('run_ok')!
    assert.equal(okRow.error, undefined)
    assert.equal(okRow.calculando, undefined)
    assert.equal('secret_field' in (okRow.trabajo as Record<string, unknown>), false)
    assert.equal('extra' in (okRow.trabajo!.tiempos as Record<string, unknown>), false)
    assert.equal('extra' in (okRow.trabajo!.consumo as Record<string, unknown>), false)
    assert.equal('extra' in (okRow.trabajo!.marcas as Record<string, unknown>), false)
    assert.equal('extra' in (okRow.trabajo!.fases[0] as Record<string, unknown>), false)
    assert.equal('extra_agent' in (okRow.trabajo!.agentes[0] as Record<string, unknown>), false)
    assert.equal('extra_c' in (okRow.trabajo!.agentes[0].consumo as Record<string, unknown>), false)

    assert.ok(byRun.get('run_v2')?.error)
    assert.ok(byRun.get('run_badjson')?.error)
    assert.ok(byRun.get('run_mismatch')?.error)

    const refresh = env.logs.find(l => l.event === 'linea.refresh')!
    assert.ok(refresh)
    assert.equal(typeof refresh.id, 'string')
    assert.equal(refresh.outcome, 'degraded')
    assert.equal(typeof refresh.duration_ms, 'number')
    assert.equal(refresh.projects, 2)
    assert.equal(refresh.jobs, 4)
    assert.equal(refresh.updated, 1)
    assert.equal(refresh.failed, 4)
    const codes = (refresh.errors as { code: string }[]).map(e => e.code)
    assert.ok(codes.includes('unsupported_version'))
    assert.ok(codes.includes('invalid_json'))
    assert.ok(codes.includes('detail_mismatch'))
    assert.ok(codes.includes('traza_boom'))
    const logText = env.rawLogs.join('\n')
    assert.equal(logText.includes('CANARY_PROJECT_OK'), false)
    assert.equal(logText.includes('CANARY_PROJECT_BAD'), false)
    assert.equal(logText.includes('CANARY_TITLE_SENSITIVE'), false)
    assert.equal(logText.includes('CANARY_STDERR_MSG'), false)
    assert.equal(logText.includes('CANARY_SECRET'), false)

    // Next round: run_ok fails, MUST preserve last good trabajo!
    fakeNow += 4 * minute
    env.setSpec({
      recientes: {
        [okProj.path]: { stdout: recientesJson([{ run: 'run_ok', intent: 'intent/ok/intent.md', estado: 'abierto', cerrado: null }]) },
        [badProj.path]: { stdout: recientesJson([]) }
      },
      detalles: {
        'intent/ok/intent.md': { exit: 1, stderr: JSON.stringify({ code: 'temp_fail', message: 'CANARY_TEMP' }) }
      }
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 7)
    const kept = reader.request().filas.find(f => f.run === 'run_ok')!
    assert.ok(kept.error)
    assert.ok(kept.trabajo, 'last good trabajo must be preserved on error')
    assert.equal(kept.calculando, undefined)
  } finally {
    reader.stop()
    nowMock.mock.restore()
    env.cleanup()
  }
})

test('missing Orca CLI sets Linea.error and never spawns traza', async () => {
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const reader = lineReader(env.orca, env.trazaPath, null)
  try {
    const res = reader.request()
    assert.deepEqual(res.filas, [])
    assert.equal(res.calculado, null)
    assert.match(res.error ?? '', /versión más nueva/i)
    await delay(30)
    assert.equal(env.readCalls().length, 0)
    const refresh = env.logs.find(l => l.event === 'linea.refresh')
    assert.ok(refresh)
    assert.equal(refresh!.outcome, 'error')
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('invalid schema fields are rejected with invalid_output code', async () => {
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  const badVariants = [
    { run: 'run_neg', intent: 'intent/neg/intent.md', body: trabajoJson({ run: 'run_neg', intent: 'intent/neg/intent.md', duracion_s: -1 }) },
    { run: 'run_tok', intent: 'intent/tok/intent.md', body: trabajoJson({ run: 'run_tok', intent: 'intent/tok/intent.md', consumo: { entrada: 1.5, cache: 0, salida: 0, costo_usd: 0, parcial: false } }) },
    { run: 'run_rol', intent: 'intent/rol/intent.md', body: trabajoJson({ run: 'run_rol', intent: 'intent/rol/intent.md', agentes: [{ ...baseOpen.agentes[0], rol: 'invalido' as never }] }) },
    { run: 'run_mrk', intent: 'intent/mrk/intent.md', body: trabajoJson({ run: 'run_mrk', intent: 'intent/mrk/intent.md', agentes: [{ ...baseOpen.agentes[0], marcas: ['otra' as never] }] }) }
  ]
  env.setSpec({
    recientes: {
      [proj.path]: {
        stdout: recientesJson(badVariants.map(v => ({ run: v.run, intent: v.intent, estado: 'abierto', cerrado: null })))
      }
    },
    detalles: Object.fromEntries(badVariants.map(v => [v.intent, { stdout: v.body }]))
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.events.length === badVariants.length + 1)
    const snap = reader.request()
    assert.ok(snap.calculado !== null)
    assert.ok(snap.filas.every(f => f.error && !f.trabajo && !f.calculando))
    const refresh = env.logs.find(l => l.event === 'linea.refresh')!
    const errors = refresh.errors as { code: string }[]
    assert.equal(errors.length, badVariants.length)
    assert.ok(errors.every(e => e.code === 'invalid_output'))
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('stop kills running traza and its grandchild immediately and posts no more events', async () => {
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  env.setSpec({
    recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
    detalles: { 'intent/riego/intent.md': { spawn_grandchild: 'gc.pid', wait_file: 'never.go', stdout: trabajoJson() } }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    const gpid = Number(await env.waitForFile('gc.pid'))
    assert.equal(isPidAlive(gpid), true)
    const beforeEvents = env.events.length
    reader.stop()
    await delay(150)
    assert.equal(isPidAlive(gpid), false, 'grandchild must be dead after stop()')
    assert.equal(env.events.length, beforeEvents)
  } finally {
    env.cleanup()
  }
})

test('slow and failing traza never block pendientes, responder, or vigia in worker', async () => {
  const env = makeEnv([{ id: 'alpha', name: 'alpha' }])
  const [proj] = env.projectDirs
  execFileSync('git', ['init', '-q', proj.path])
  mkdirSync(join(proj.path, '.git/supervisar'))
  writeFileSync(join(proj.path, '.git/supervisar/run'), 'run_sup')
  const estadoPath = join(env.root, 'estado')
  writeFileSync(estadoPath, `#!/usr/bin/env python3
import json
print(json.dumps({
  "questions": [{
    "msg_id": "msg_q1", "orchestrator": "orq-1", "created_at": "2026-03-10T17:00:00Z",
    "question": "¿Seguimos?", "options": ["sí", "no"], "options_text": "1. sí\\n2. no",
    "recommended": 0, "context": "ctx", "terminal": "term_1", "run": "run_orq", "summary": "sum"
  }],
  "conflicts": [], "caidos": [], "suspendidos": []
}))
`)
  chmodSync(estadoPath, 0o755)
  env.setSpec({
    recientes: { [proj.path]: { stdout: recientesJson([
      { run: 'run_fail', intent: 'intent/fail/intent.md', estado: 'abierto', cerrado: null },
      { run: 'run_slow', intent: 'intent/slow/intent.md', estado: 'abierto', cerrado: null }
    ]) } },
    detalles: {
      'intent/fail/intent.md': { exit: 1, stderr: JSON.stringify({ code: 'boom' }) },
      'intent/slow/intent.md': { started_file: 'slow.started', wait_file: 'slow.go', spawn_grandchild: 'wgc.pid', stdout: trabajoJson({ run: 'run_slow', intent: 'intent/slow/intent.md' }) }
    }
  })

  const stateDir = join(env.root, 'worker-state')
  const host = mockHost({
    capabilities,
    results: {
      'project.list': { projects: [proj], truncated: false },
      'settings.get': { settings: { dryRun: true } },
      'workspace.list': { workspaces: [{ id: 'ws-alpha', projectId: 'alpha', hostId: 'local', kind: 'worktree', branch: 'main', path: proj.path, name: 'alpha', status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: Date.now() } }], truncated: false },
      'agents.list': { agents: [{ terminalId: 'term_1', title: 'orq-1', agent: 'claude', state: 'waiting', stateStartedAt: Date.now() - 20 * minute }] },
      'terminal.create': () => ({ terminalId: 'term_tmp' }),
      'terminal.read': () => ({ lines: [], truncated: false }),
      'terminal.close': () => ({ closed: true })
    }
  })

  // Stub process-transport Orca CLI directory so worker uses cliDirectory instead of terminal.
  const shim = join(env.root, 'shim')
  mkdirSync(shim)
  writeFileSync(join(shim, 'orca'), `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["terminal", "list"]:
    print(json.dumps({"ok": True, "result": {"terminals": []}}))
elif args[:2] == ["orchestration", "inbox"]:
    print(json.dumps({"ok": True, "result": {"messages": []}}))
else:
    print(json.dumps({"ok": True, "result": {}}))
`, { mode: 0o755 })
  const prevUserData = process.env.ORCA_USER_DATA_PATH
  const shimParent = join(env.root, 'userdata')
  mkdirSync(join(shimParent, 'linux-orca-cli-shim'), { recursive: true })
  writeFileSync(join(shimParent, 'linux-orca-cli-shim', 'orca'), readFileSync(join(shim, 'orca')), { mode: 0o755 })
  process.env.ORCA_USER_DATA_PATH = shimParent

  const worker = await mountStarted(
    { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, estadoPath, stateDir, undefined, env.trazaPath) },
    { host, events: ['agent.status.changed'] }
  )
  try {
    const first = await worker.request('linea', {})
    assert.deepEqual(first, { filas: [], calculado: null })
    const gpid = Number(await env.waitForFile('wgc.pid'))

    // While run_slow is blocked, pendientes, vigia, and responder all run without waiting.
    const snap = await worker.request('pendientes', {})
    assert.equal(snap.projects[0].questions[0].msg_id, 'msg_q1')
    assert.ok(host.callsOf('agents.list').length >= 1, 'vigia must run while traza is blocked')

    const res = await worker.request('responder', { project: 'alpha', msg_id: 'msg_q1', action: 'resuelta' })
    assert.deepEqual(res, { ok: true })

    // Deactivate kills the blocked traza and its grandchild.
    await worker.deactivate()
    await delay(150)
    assert.equal(isPidAlive(gpid), false, 'deactivate must kill running traza grandchild')
  } finally {
    if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = prevUserData
    env.cleanup()
  }
})

test('missing project directory is omitted without error and counted in missing', async () => {
  const env = makeEnv([
    { id: 'gone', name: 'CANARY_GONE_PROJECT' },
    { id: 'ok', name: 'huerta' }
  ])
  const [goneProj, okProj] = env.projectDirs
  rmSync(goneProj.path, { recursive: true, force: true })
  env.setSpec({
    recientes: { [okProj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto', cerrado: null }]) } },
    detalles: { 'intent/riego/intent.md': { stdout: trabajoJson({ run: 'run_riego', intent: 'intent/riego/intent.md' }) } }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.events.length === 2)
    const snap = reader.request()
    assert.equal(snap.error, undefined)
    assert.equal(snap.filas.length, 1)
    assert.equal(snap.filas[0].project, 'ok')
    assert.deepEqual(snap.filas[0].trabajo, baseOpen)
    assert.equal(env.events.at(-1)?.name, 'linea.changed')
    assert.deepEqual(env.events.at(-1)?.payload, { ok: true })
    const refresh = env.logs.find(l => l.event === 'linea.refresh')!
    assert.ok(refresh)
    assert.equal(refresh.outcome, 'success')
    assert.equal(refresh.missing, 1)
    assert.equal(refresh.failed, 0)
    assert.equal(env.readCalls().some(c => c.cwd === goneProj.path), false)
    assert.equal(env.rawLogs.join('\n').includes('CANARY_GONE_PROJECT'), false)
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('project directory that disappears between rounds clears rows and cache, and reads again when it returns', async () => {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const [proj] = env.projectDirs
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    // Round 1: folder exists, closed job is cached.
    env.setSpec({
      recientes: { [proj.path]: { stdout: recientesJson([{ run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'terminado', cerrado: '2026-03-10T17:00:00Z' }]) } },
      detalles: { 'intent/riego/intent.md': { stdout: trabajoJson({ ...baseClosed, run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'terminado' }) } }
    })
    reader.request()
    await env.waitForEvents(() => env.events.length === 2)
    assert.equal(reader.request().filas.length, 1)
    assert.equal(env.readCalls().filter(c => !c.args.includes('--recientes')).length, 1)

    // Round 2: folder disappears -> rows and cache cleared, no error, missing: 1.
    fakeNow += 4 * minute
    rmSync(proj.path, { recursive: true, force: true })
    reader.request()
    await env.waitForEvents(() => env.events.length === 3)
    const goneSnap = reader.request()
    assert.equal(goneSnap.error, undefined)
    assert.deepEqual(goneSnap.filas, [])
    assert.deepEqual(env.events.at(-1)?.payload, { ok: true })
    const goneRefresh = env.logs.filter(l => l.event === 'linea.refresh').at(-1)!
    assert.equal(goneRefresh.outcome, 'success')
    assert.equal(goneRefresh.missing, 1)

    // Round 3: folder returns -> cache was cleared so even the closed job is read again.
    fakeNow += 4 * minute
    mkdirSync(proj.path)
    reader.request()
    await env.waitForEvents(() => env.events.length === 5)
    const backSnap = reader.request()
    assert.equal(backSnap.error, undefined)
    assert.equal(backSnap.filas.length, 1)
    assert.equal(backSnap.filas[0].trabajo?.estado, 'terminado')
    assert.equal(env.readCalls().filter(c => !c.args.includes('--recientes')).length, 2)
  } finally {
    reader.stop()
    nowMock.mock.restore()
    env.cleanup()
  }
})

test('existing project directory without python3 in PATH is still reported in Linea.error', async () => {
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const prevPath = process.env.PATH
  process.env.PATH = ''
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.events.length === 1)
    const snap = reader.request()
    assert.ok(snap.error?.includes('huerta'))
    assert.deepEqual(env.events.at(-1)?.payload, { ok: false })
    const refresh = env.logs.find(l => l.event === 'linea.refresh')!
    assert.equal(refresh.outcome, 'degraded')
    assert.equal(refresh.missing, 0)
    const codes = (refresh.errors as { code: string }[]).map(e => e.code)
    assert.ok(codes.includes('command_not_found'))
  } finally {
    reader.stop()
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    env.cleanup()
  }
})

test('a host read failure keeps the calculado of the last completed round', async () => {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const env = makeEnv([{ id: 'huerta', name: 'huerta' }])
  const call = env.orca.host.call.bind(env.orca.host)
  let hostDown = false
  env.orca.host.call = (async (...args: Parameters<typeof call>) => {
    if (hostDown) throw new Error('host down')
    return call(...args)
  }) as typeof env.orca.host.call
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  const rounds = () => env.logs.filter(log => log.event === 'linea.refresh').length
  try {
    reader.request()
    await env.waitForEvents(() => rounds() === 1)
    const first = reader.request().calculado
    assert.equal(first, '2026-03-10T18:00:00.000Z')

    hostDown = true
    fakeNow += 4 * minute
    reader.request()
    await env.waitForEvents(() => rounds() === 2)
    const snap = reader.request()
    assert.ok(snap.error)
    assert.equal(snap.calculado, first)
  } finally {
    reader.stop()
    nowMock.mock.restore()
    env.cleanup()
  }
})

const riegoItem = { run: 'run_riego', intent: 'intent/riego/intent.md', estado: 'abierto' as const, cerrado: null }
const closedItem = { ...riegoItem, estado: 'terminado' as const, cerrado: '2026-03-10T17:00:00Z' }
const closedDetail = () => trabajoJson({ ...baseClosed, run: 'run_riego', intent: 'intent/riego/intent.md' })
const staleMessage = 'Es la última lectura de este proyecto.'
type LoggedError = Record<string, unknown> & { code: string }

// One reader over a fake clock; `round` runs one whole round with the given spec.
async function withReader(
  projects: { id: string; name: string }[],
  body: (ctx: {
    env: ReturnType<typeof makeEnv>
    reader: ReturnType<typeof lineReader>
    round: (spec: FakeSpec) => Promise<Linea>
    refreshes: () => Record<string, unknown>[]
  }) => Promise<void>
) {
  let fakeNow = Date.parse('2026-03-10T18:00:00Z')
  const nowMock = mock.method(Date, 'now', () => fakeNow)
  const env = makeEnv(projects)
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  const refreshes = () => env.logs.filter(log => log.event === 'linea.refresh')
  const round = async (spec: FakeSpec) => {
    env.setSpec(spec)
    const before = refreshes().length
    reader.request()
    await env.waitForEvents(() => refreshes().length > before)
    const snap = reader.request()
    fakeNow += 4 * minute
    return snap
  }
  try {
    await body({ env, reader, round, refreshes })
  } finally {
    reader.stop()
    nowMock.mock.restore()
    env.cleanup()
  }
}

const huerta = [{ id: 'huerta', name: 'huerta' }]
const specFor = (path: string, items: Parameters<typeof recientesJson>[0], detail: FakeEntry): FakeSpec => ({
  recientes: { [path]: { stdout: recientesJson(items) } },
  detalles: { 'intent/riego/intent.md': detail }
})

test('a closed job is recalculated when its state or closing date changed since it was saved', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    const detailCalls = () => env.readCalls().filter(c => !c.args.includes('--recientes')).length
    await round(specFor(path, [closedItem], { stdout: closedDetail() }))
    await round(specFor(path, [closedItem], { stdout: closedDetail() }))
    assert.equal(detailCalls(), 1)
    await round(specFor(path, [{ ...closedItem, cerrado: '2026-03-10T17:30:00Z' }], { stdout: closedDetail() }))
    assert.equal(detailCalls(), 2, 'new closing date')
    await round(specFor(path, [{ ...closedItem, estado: 'abandonado', cerrado: '2026-03-10T17:30:00Z' }], { stdout: closedDetail() }))
    assert.equal(detailCalls(), 3, 'new state')
  }))

test('incompleto is an optional boolean of the job', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    const read = (extra: Record<string, unknown>) => round(specFor(path, [riegoItem], { stdout: trabajoJson(extra) }))
    assert.equal((await read({ incompleto: true })).filas[0].trabajo?.incompleto, true)
    assert.ok(!(await read({})).filas[0].trabajo?.incompleto)
    const bad = await read({ incompleto: 'si' })
    assert.equal(bad.filas[0].error, 'No se pudieron interpretar los datos de este trabajo.')
  }))

test('a task title is cleaned instead of rejecting the job, and a non string one is still rejected', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    const read = (titulo: unknown) => round(specFor(path, [riegoItem],
      { stdout: trabajoJson({ agentes: [{ ...baseOpen.agentes[2], titulo: titulo as string }] }) }))
    const clean = await read('riego\npor\u0007goteo\u2028ya' + 'x'.repeat(600))
    assert.equal(clean.filas[0].error, undefined)
    const titulo = clean.filas[0].trabajo!.agentes[0].titulo!
    assert.equal(titulo.length, 500)
    assert.ok(titulo.startsWith('riego por goteo yax'), titulo.slice(0, 30))
    const bad = await read(7)
    assert.equal(bad.filas[0].error, 'No se pudieron interpretar los datos de este trabajo.')
  }))

test('rows kept after a failed --recientes say they are the last reading until the next good round', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    const good = specFor(path, [riegoItem], { stdout: trabajoJson() })
    await round(good)
    const failed = await round({ recientes: { [path]: { exit: 1 } }, detalles: {} })
    assert.equal(failed.filas[0].error, staleMessage)
    assert.equal((await round(good)).filas[0].error, undefined)
  }))

test('rows kept after the project folder cannot be checked say they are the last reading', () =>
  withReader(huerta, async ({ env, round }) => {
    if (process.getuid?.() === 0) return
    const project = env.projectDirs[0]
    const good = specFor(project.path, [riegoItem], { stdout: trabajoJson() })
    await round(good)
    const locked = join(env.root, 'locked')
    mkdirSync(join(locked, 'proj'), { recursive: true })
    chmodSync(locked, 0o000)
    project.path = join(locked, 'proj')
    try {
      const snap = await round(good)
      assert.equal(snap.filas[0].error, staleMessage)
      assert.ok(snap.filas[0].trabajo)
    } finally {
      chmodSync(locked, 0o700)
    }
  }))

test('an unexpected exception in a round is not published as a success', () =>
  withReader(huerta, async ({ env, round, refreshes }) => {
    const post = env.orca.panels.post
    let fail = true
    env.orca.panels.post = (name, payload) => {
      if (fail) {
        fail = false
        throw new Error('CANARY_BUG')
      }
      post(name, payload)
    }
    const snap = await round(specFor(env.projectDirs[0].path, [riegoItem], { stdout: trabajoJson() }))
    await delay(30)
    assert.equal(snap.calculado, null)
    assert.ok(snap.error)
    assert.equal(refreshes()[0].outcome, 'error')
    assert.ok((refreshes()[0].errors as LoggedError[]).some(e => e.code === 'unexpected_error'))
    assert.equal(env.rawLogs.join('\n').includes('CANARY_BUG'), false)
  }))

test('each error of the log names the project id and the bounded fields traza reported', () =>
  withReader([{ id: 'p-1', name: 'CANARY_A' }, { id: 'p-2', name: 'CANARY_B' }, { id: 'p-3', name: 'CANARY_C' }],
    async ({ env, round, refreshes }) => {
      const [a, b, c] = env.projectDirs
      c.id = 'CANARY/path'
      const stderr = (fields: Record<string, unknown>) => ({ exit: 1, stderr: JSON.stringify({ code: 'boom', ...fields }) })
      await round({
        recientes: {
          [a.path]: stderr({ operation: 'leer telemetría', status: 503, request_id: 'req-12ab' }),
          [b.path]: stderr({ operation: '/home/CANARY', status: 'CANARY', request_id: 'CANARY con espacios' }),
          [c.path]: stderr({})
        },
        detalles: {}
      })
      const errors = refreshes()[0].errors as LoggedError[]
      assert.deepEqual(errors.find(e => e.project === 'p-1'),
        { scope: 'recientes', code: 'boom', project: 'p-1', operation: 'leer telemetría', status: 503, request_id: 'req-12ab' })
      assert.deepEqual(errors.find(e => e.project === 'p-2'), { scope: 'recientes', code: 'boom', project: 'p-2' })
      assert.equal(env.rawLogs.join('\n').includes('CANARY'), false)
    }))

test('a failed job detail is logged with its project id', () =>
  withReader(huerta, async ({ env, round, refreshes }) => {
    await round(specFor(env.projectDirs[0].path, [riegoItem], { exit: 1, stderr: JSON.stringify({ code: 'boom', operation: 'buscar intent' }) }))
    assert.deepEqual(refreshes()[0].errors,
      [{ scope: 'trabajo', run: 'run_riego', code: 'boom', project: 'huerta', operation: 'buscar intent' }])
  }))

test('--recientes with an option as intent, a path escape or a bad run names the project and reads no detail', () =>
  withReader([{ id: 'a', name: 'uno' }, { id: 'b', name: 'dos' }, { id: 'c', name: 'tres' }], async ({ env, round, refreshes }) => {
    const [a, b, c] = env.projectDirs
    const bad = (item: Partial<typeof riegoItem>) => ({ stdout: recientesJson([{ ...riegoItem, ...item }]) })
    const snap = await round({
      recientes: {
        [a.path]: bad({ intent: '--exportar' }),
        [b.path]: bad({ intent: 'intent/../x/intent.md' }),
        [c.path]: bad({ run: '--exportar' })
      },
      detalles: {}
    })
    for (const name of ['uno', 'dos', 'tres']) assert.ok(snap.error?.includes(name), name)
    assert.deepEqual((refreshes()[0].errors as LoggedError[]).map(e => e.code), Array(3).fill('invalid_output'))
    assert.equal(env.readCalls().every(call => call.args.includes('--recientes')), true)
  }))

test('a failed --recientes after a good round keeps the row and its job', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    await round(specFor(path, [riegoItem], { stdout: trabajoJson() }))
    const snap = await round({ recientes: { [path]: { exit: 1 } }, detalles: {} })
    assert.equal(snap.filas.length, 1)
    assert.deepEqual(snap.filas[0].trabajo, baseOpen)
  }))

test('a never read row keeps its own error when --recientes fails later', () =>
  withReader(huerta, async ({ env, round }) => {
    const path = env.projectDirs[0].path
    const first = await round(specFor(path, [riegoItem], { exit: 1 }))
    assert.equal(first.filas[0].trabajo, undefined)
    const snap = await round({ recientes: { [path]: { exit: 1 } }, detalles: {} })
    assert.equal(snap.filas[0].error, 'No se pudo calcular este trabajo.')
    assert.equal(snap.filas[0].calculando, undefined)
  }))

test('a github: project is logged as a hash of its id, never by owner or repo', () =>
  withReader([{ id: 'huerta', name: 'huerta' }], async ({ env, round, refreshes }) => {
    env.projectDirs[0].id = 'github:CANARY_OWNER/CANARY_REPO'
    await round({ recientes: { [env.projectDirs[0].path]: { exit: 1 } }, detalles: {} })
    const hash = createHash('sha256').update('github:CANARY_OWNER/CANARY_REPO').digest('hex').slice(0, 12)
    assert.equal((refreshes()[0].errors as LoggedError[])[0].project, 'sha256:' + hash)
    assert.equal(env.rawLogs.join('\n').includes('CANARY'), false)
  }))

test('each traza process gets 60 s, and the row says when it ran out', async () => {
  const realSetTimeout = globalThis.setTimeout
  const limits: number[] = []
  const timeoutMock = mock.method(globalThis, 'setTimeout', (fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== undefined && ms >= 20_000 && ms < 4 * minute) {
      limits.push(ms)
      // Only the detail, the second process, is made to expire.
      if (limits.length === 2) return realSetTimeout(fn, 100)
    }
    return realSetTimeout(fn, ms, ...rest)
  })
  try {
    await withReader(huerta, async ({ env, round }) => {
      const snap = await round(specFor(env.projectDirs[0].path, [riegoItem], { wait_file: 'never.go' }))
      assert.deepEqual(limits, [60_000, 60_000])
      assert.equal(snap.filas[0].error, 'El cálculo tardó demasiado y se canceló.')
    })
  } finally {
    timeoutMock.mock.restore()
  }
})
