import './isolated-orca.fixture.ts'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { lineReader } from '../src/linea.ts'
import type { Linea, LineaTrabajo } from '../src/protocol.ts'

const fixture: Linea = JSON.parse(readFileSync(new URL('./fixtures/linea.json', import.meta.url), 'utf8'))
const baseOpen: LineaTrabajo = structuredClone(fixture.filas[0].trabajo!)
const baseClosed: LineaTrabajo = structuredClone(fixture.filas[1].trabajo!)

const fakeTrazaScript = `#!/usr/bin/env python3
import fcntl, json, os, pathlib, shutil, subprocess, sys, time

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
        log.write(json.dumps({"args": args, "cwd": cwd, "ts": time.time(), "pid": os.getpid()}) + "\\n")

try:
    if "--recientes" in args:
        entry = spec["recientes"].get(cwd, {"stdout": json.dumps({"version": 1, "trabajos": []}), "exit": 0})
    else:
        intent = args[0]
        entry = spec["detalles"].get(f"{cwd}::{intent}") or spec["detalles"].get(intent)
        if entry is None:
            entry = {"exit": 1, "stderr": json.dumps({"code": "not_found", "message": "DECOY_MISSING_MSG"})}

    if entry.get("delete_dir"):
        shutil.rmtree(entry["delete_dir"], ignore_errors=True)

    if entry.get("spawn_grandchild"):
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        (state_dir / entry["spawn_grandchild"]).write_text(str(proc.pid))

    if entry.get("started_file"):
        (state_dir / entry["started_file"]).write_text(str(os.getpid()))

    if entry.get("wait_file"):
        gate = state_dir / entry["wait_file"]
        while not gate.exists():
            time.sleep(0.01)

    if entry.get("stdout_repeat_bytes"):
        chunk = ("x" * 4096).encode()
        remaining = entry["stdout_repeat_bytes"]
        while remaining > 0:
            n = min(len(chunk), remaining)
            sys.stdout.buffer.write(chunk[:n])
            remaining -= n
        sys.stdout.buffer.flush()
    elif entry.get("stdout"):
        sys.stdout.write(entry["stdout"])

    if entry.get("stderr_repeat_bytes"):
        chunk = ("DECOY_HUGE_STDERR_" * 256).encode()
        remaining = entry["stderr_repeat_bytes"]
        while remaining > 0:
            n = min(len(chunk), remaining)
            sys.stderr.buffer.write(chunk[:n])
            remaining -= n
        sys.stderr.buffer.flush()
    elif entry.get("stderr"):
        sys.stderr.write(entry["stderr"])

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
  delete_dir?: string
  stdout_repeat_bytes?: number
  stderr_repeat_bytes?: number
}

type FakeSpec = {
  recientes: Record<string, FakeEntry>
  detalles: Record<string, FakeEntry>
}

function makeEnv(
  projects: { id: string; name: string; path?: string }[],
  initial: FakeSpec = { recientes: {}, detalles: {} },
  opts?: { hostError?: boolean; hostWait?: Promise<void> }
) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-linea-adv-'))
  const bin = join(root, 'bin')
  const stateDir = join(root, 'state')
  const trazaPath = join(root, 'traza')
  mkdirSync(bin)
  mkdirSync(stateDir)
  writeFileSync(trazaPath, fakeTrazaScript)
  chmodSync(trazaPath, 0o755)
  writeFileSync(join(stateDir, 'spec.json'), JSON.stringify(initial))

  const projectDirs = projects.map(project => {
    const path = project.path ?? join(root, 'proj-' + project.id)
    if (!project.path) mkdirSync(path)
    return { id: project.id, name: project.name, path, kind: 'git' as const, hostId: 'local' as const }
  })

  const logs: Record<string, unknown>[] = []
  const rawLogs: string[] = []
  const events: { name: string; payload: unknown }[] = []

  const orca = {
    host: {
      async call(method: string) {
        if (opts?.hostWait) await opts.hostWait
        if (opts?.hostError) throw new Error('DECOY_HOST_ERR')
        switch (method) {
          case 'project.list': return { projects: projectDirs, truncated: false }
          case 'settings.get': return { settings: {} }
          case 'workspace.list': return {
            workspaces: projectDirs.map(p => ({ id: 'ws-' + p.id, projectId: p.id, hostId: 'local', kind: 'worktree', path: p.path, name: p.name })),
            truncated: false
          }
          default: throw new Error('unexpected host call: ' + method)
        }
      }
    },
    panels: {
      post(name: string, payload: unknown) {
        events.push({ name, payload })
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
        args: string[]; cwd: string; ts: number; pid: number
      })
    : []

  const setSpec = (spec: FakeSpec) => writeFileSync(join(stateDir, 'spec.json'), JSON.stringify(spec))
  const release = (name: string) => writeFileSync(join(stateDir, name), 'go')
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
    root, bin, stateDir, trazaPath, projectDirs, orca, logs, rawLogs, events,
    readCalls, setSpec, release, waitForFile, waitForEvents,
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

// ── DEFECT PROBES ────────────────────────────────────────────────────────────

test('project path that is a regular file is reported as an error instead of silently skipped as missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-file-path-'))
  const filePath = join(root, 'not-a-dir')
  writeFileSync(filePath, 'plain file')
  const env = makeEnv([
    { id: 'bad', name: 'archivo-proyecto', path: filePath },
    { id: 'ok', name: 'sano' }
  ])
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    assert.ok(snap.error?.includes('archivo-proyecto'), `expected Linea.error to name file project, got: ${snap.error}`)
    assert.equal(env.logs[0].outcome, 'degraded')
  } finally {
    reader.stop()
    env.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})

test('project path with a file in the middle (ENOTDIR) is reported as an error instead of silently skipped as missing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-enotdir-'))
  const filePath = join(root, 'blocker')
  writeFileSync(filePath, 'plain file')
  const env = makeEnv([
    { id: 'bad', name: 'enotdir-proyecto', path: join(filePath, 'child') },
    { id: 'ok', name: 'sano' }
  ])
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    assert.ok(snap.error?.includes('enotdir-proyecto'), `expected Linea.error to name ENOTDIR project, got: ${snap.error}`)
    assert.equal(env.logs[0].outcome, 'degraded')
  } finally {
    reader.stop()
    env.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})

test('project directory deleted between recientes and detail does not misreport python3 as command_not_found', async () => {
  const env = makeEnv([{ id: 'p1', name: 'borrado' }])
  const p1 = env.projectDirs[0].path
  env.setSpec({
    recientes: {
      [p1]: {
        stdout: recientesJson([{ run: 'run_gone', intent: 'intent/gone/intent.md', estado: 'abierto', cerrado: null }]),
        delete_dir: p1
      }
    },
    detalles: {}
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const errors = env.logs[0].errors as { scope: string; run?: string; code: string }[]
    assert.equal(errors.length, 1)
    assert.notEqual(errors[0].code, 'command_not_found', 'deleted cwd must not be reported as command_not_found')
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('host context failure on first round does not advance calculado as a completed round', async () => {
  const env = makeEnv([{ id: 'p1', name: 'uno' }], { recientes: {}, detalles: {} }, { hostError: true })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    assert.ok(snap.error)
    assert.equal(snap.calculado, null, 'failed host round must not look like a completed round with calculado set')
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('long task title over 500 chars does not reject the entire job as invalid_output', async () => {
  const env = makeEnv([{ id: 'p1', name: 'uno' }])
  const p1 = env.projectDirs[0].path
  const longTitle = 'A'.repeat(550)
  const trabajo = structuredClone(baseOpen)
  trabajo.run = 'run_long_title'
  trabajo.intent = 'intent/long/intent.md'
  trabajo.agentes[2].titulo = longTitle
  env.setSpec({
    recientes: { [p1]: { stdout: recientesJson([{ run: 'run_long_title', intent: 'intent/long/intent.md', estado: 'abierto', cerrado: null }]) } },
    detalles: { [`${p1}::intent/long/intent.md`]: { stdout: JSON.stringify(trabajo) } }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    assert.equal(snap.filas[0].error, undefined, `long task title rejected job: ${snap.filas[0].error}`)
    assert.ok(snap.filas[0].trabajo)
  } finally {
    reader.stop()
    env.cleanup()
  }
})

// ── COVERAGE / INVARIANTS THAT SHOULD HOLD ───────────────────────────────────

test('unreadable project parent directory (EACCES) reports project error without blocking other projects', async () => {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (isRoot) return
  const root = mkdtempSync(join(tmpdir(), 'supervisar-eacces-'))
  const locked = join(root, 'locked')
  const hidden = join(locked, 'proj')
  mkdirSync(hidden, { recursive: true })
  chmodSync(locked, 0o000)
  const env = makeEnv([
    { id: 'locked', name: 'sin-permiso', path: hidden },
    { id: 'ok', name: 'accesible' }
  ])
  const okPath = env.projectDirs[1].path
  env.setSpec({
    recientes: { [okPath]: { stdout: recientesJson([{ run: 'run_ok', intent: 'intent/ok/intent.md', estado: 'abierto', cerrado: null }]) } },
    detalles: { [`${okPath}::intent/ok/intent.md`]: { stdout: trabajoJson({ run: 'run_ok', intent: 'intent/ok/intent.md' }) } }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    assert.ok(snap.error?.includes('sin-permiso'))
    assert.equal(snap.filas.length, 1)
    assert.equal(snap.filas[0].run, 'run_ok')
    assert.equal((env.logs[0].errors as { code: string }[])[0].code, 'EACCES')
  } finally {
    reader.stop()
    chmodSync(locked, 0o755)
    env.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stop during host context load prevents spawning traza and posting events', async () => {
  let resolveHost!: () => void
  const hostWait = new Promise<void>(resolve => { resolveHost = resolve })
  const env = makeEnv([{ id: 'p1', name: 'uno' }], { recientes: {}, detalles: {} }, { hostWait })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    reader.stop()
    resolveHost()
    await delay(80)
    assert.equal(env.readCalls().length, 0)
    assert.equal(env.events.length, 0)
    assert.equal(env.logs.length, 0)
  } finally {
    env.cleanup()
  }
})

test('stop mid-round with queued jobs kills running process and never spawns queued ones', async () => {
  const env = makeEnv([{ id: 'p1', name: 'uno' }])
  const p1 = env.projectDirs[0].path
  const trabajos = [1, 2, 3, 4].map(n => ({
    run: `run_j${n}`, intent: `intent/j${n}/intent.md`, estado: 'abierto' as const, cerrado: null
  }))
  const detalles: Record<string, FakeEntry> = {}
  for (const t of trabajos) {
    detalles[`${p1}::${t.intent}`] = {
      started_file: `started_${t.run}`,
      wait_file: 'never_release',
      spawn_grandchild: `gc_${t.run}`,
      stdout: trabajoJson({ run: t.run, intent: t.intent })
    }
  }
  env.setSpec({ recientes: { [p1]: { stdout: recientesJson(trabajos) } }, detalles })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    const gc1 = Number(await env.waitForFile('gc_run_j1'))
    const gc2 = Number(await env.waitForFile('gc_run_j2'))
    reader.stop()
    await env.waitForEvents(() => !isPidAlive(gc1) && !isPidAlive(gc2), 4000)
    await delay(80)
    const detailCalls = env.readCalls().filter(c => !c.args.includes('--recientes'))
    assert.equal(detailCalls.length, 2)
    assert.equal(env.events.length, 0)
    assert.equal(env.logs.length, 0)
    assert.equal(isPidAlive(gc1), false)
    assert.equal(isPidAlive(gc2), false)
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('huge stdout and stderr overflow cleanly as output_too_large without leaking decoys', async () => {
  const env = makeEnv([{ id: 'p1', name: 'uno' }])
  const p1 = env.projectDirs[0].path
  env.setSpec({
    recientes: {
      [p1]: {
        stdout: recientesJson([
          { run: 'run_big_out', intent: 'intent/big-out/intent.md', estado: 'abierto', cerrado: null },
          { run: 'run_big_err', intent: 'intent/big-err/intent.md', estado: 'abierto', cerrado: null },
          { run: 'run_ok', intent: 'intent/ok/intent.md', estado: 'abierto', cerrado: null }
        ])
      }
    },
    detalles: {
      [`${p1}::intent/big-out/intent.md`]: { stdout_repeat_bytes: 4_000_000 },
      [`${p1}::intent/big-err/intent.md`]: { stderr_repeat_bytes: 4_000_000, stdout: trabajoJson({ run: 'run_big_err', intent: 'intent/big-err/intent.md' }) },
      [`${p1}::intent/ok/intent.md`]: { stdout: trabajoJson({ run: 'run_ok', intent: 'intent/ok/intent.md' }) }
    }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1, 8000)
    const snap = reader.request()
    const bigOut = snap.filas.find(f => f.run === 'run_big_out')!
    const bigErr = snap.filas.find(f => f.run === 'run_big_err')!
    const ok = snap.filas.find(f => f.run === 'run_ok')!
    assert.ok(bigOut.error)
    assert.ok(bigErr.error)
    assert.equal(ok.error, undefined)
    assert.ok(ok.trabajo)
    const errors = env.logs[0].errors as { run?: string; code: string }[]
    assert.equal(errors.find(e => e.run === 'run_big_out')?.code, 'output_too_large')
    assert.equal(errors.find(e => e.run === 'run_big_err')?.code, 'output_too_large')
    const allLogs = env.rawLogs.join('\n')
    assert.equal(allLogs.includes('DECOY_HUGE_STDERR'), false)
  } finally {
    reader.stop()
    env.cleanup()
  }
})

test('two projects with the same run and intent stay isolated in cache and rows', async () => {
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(Date.parse('2026-03-10T18:00:00Z'))
  const env = makeEnv([{ id: 'pA', name: 'alfa' }, { id: 'pB', name: 'beta' }])
  const pA = env.projectDirs[0].path
  const pB = env.projectDirs[1].path
  env.setSpec({
    recientes: {
      [pA]: { stdout: recientesJson([{ run: 'run_same', intent: 'intent/same/intent.md', estado: 'terminado', cerrado: '2026-03-10T17:00:00Z' }]) },
      [pB]: { stdout: recientesJson([{ run: 'run_same', intent: 'intent/same/intent.md', estado: 'abierto', cerrado: null }]) }
    },
    detalles: {
      [`${pA}::intent/same/intent.md`]: { stdout: JSON.stringify({ ...structuredClone(baseClosed), run: 'run_same', intent: 'intent/same/intent.md', duracion_s: 111 }) },
      [`${pB}::intent/same/intent.md`]: { stdout: trabajoJson({ run: 'run_same', intent: 'intent/same/intent.md', duracion_s: 222 }) }
    }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    let snap = reader.request()
    assert.equal(snap.filas.length, 2)
    assert.equal(snap.filas.find(f => f.project === 'pA')?.trabajo?.duracion_s, 111)
    assert.equal(snap.filas.find(f => f.project === 'pB')?.trabajo?.duracion_s, 222)

    // Advance 4 min: pA closed stays cached, pB open recalculates with new duration
    env.setSpec({
      recientes: {
        [pA]: { stdout: recientesJson([{ run: 'run_same', intent: 'intent/same/intent.md', estado: 'terminado', cerrado: '2026-03-10T17:00:00Z' }]) },
        [pB]: { stdout: recientesJson([{ run: 'run_same', intent: 'intent/same/intent.md', estado: 'abierto', cerrado: null }]) }
      },
      detalles: {
        [`${pA}::intent/same/intent.md`]: { stdout: JSON.stringify({ ...structuredClone(baseClosed), run: 'run_same', intent: 'intent/same/intent.md', duracion_s: 999 }) },
        [`${pB}::intent/same/intent.md`]: { stdout: trabajoJson({ run: 'run_same', intent: 'intent/same/intent.md', duracion_s: 333 }) }
      }
    })
    mock.timers.tick(4 * 60_000)
    reader.request()
    await env.waitForEvents(() => env.logs.length === 2)
    snap = reader.request()
    assert.equal(snap.filas.find(f => f.project === 'pA')?.trabajo?.duracion_s, 111)
    assert.equal(snap.filas.find(f => f.project === 'pB')?.trabajo?.duracion_s, 333)
  } finally {
    reader.stop()
    mock.timers.reset()
    env.cleanup()
  }
})

test('decoys in extra JSON fields, stderr messages, intent paths and task titles never leak to plugin logs or Linea', async () => {
  const env = makeEnv([{ id: 'p1', name: 'SECRET_PROJECT_NAME' }])
  const p1 = env.projectDirs[0].path
  const trabajo = structuredClone(baseOpen) as LineaTrabajo & Record<string, unknown>
  trabajo.run = 'run_decoy'
  trabajo.intent = 'intent/SECRET_INTENT_SLUG/intent.md'
  trabajo.agentes[2].titulo = 'SECRET_TASK_TITLE'
  trabajo.extra_body = 'SECRET_EXTRA_BODY'
  trabajo.extra_handle = 'term_SECRET_HANDLE'
  env.setSpec({
    recientes: {
      [p1]: {
        stdout: JSON.stringify({
          version: 1,
          extra_rec: 'SECRET_REC_EXTRA',
          trabajos: [
            { run: 'run_decoy', intent: 'intent/SECRET_INTENT_SLUG/intent.md', estado: 'abierto', cerrado: null, body: 'SECRET_ITEM_BODY' },
            { run: 'run_fail', intent: 'intent/SECRET_FAIL_SLUG/intent.md', estado: 'abierto', cerrado: null }
          ]
        })
      }
    },
    detalles: {
      [`${p1}::intent/SECRET_INTENT_SLUG/intent.md`]: { stdout: JSON.stringify(trabajo) },
      [`${p1}::intent/SECRET_FAIL_SLUG/intent.md`]: { exit: 1, stderr: JSON.stringify({ code: 'bad_data', message: 'SECRET_STDERR_MSG', handle: 'term_SECRET_STDERR' }) }
    }
  })
  const reader = lineReader(env.orca, env.trazaPath, env.bin)
  try {
    reader.request()
    await env.waitForEvents(() => env.logs.length === 1)
    const snap = reader.request()
    const snapText = JSON.stringify(snap)
    for (const s of ['SECRET_EXTRA_BODY', 'term_SECRET_HANDLE', 'SECRET_REC_EXTRA', 'SECRET_ITEM_BODY', 'SECRET_STDERR_MSG', 'term_SECRET_STDERR']) {
      assert.equal(snapText.includes(s), false, `leaked into Linea: ${s}`)
      assert.equal(env.rawLogs.join('\n').includes(s), false, `leaked into logs: ${s}`)
    }
    for (const s of ['SECRET_PROJECT_NAME', 'SECRET_INTENT_SLUG', 'SECRET_FAIL_SLUG', 'SECRET_TASK_TITLE']) {
      assert.equal(env.rawLogs.join('\n').includes(s), false, `leaked into logs: ${s}`)
    }
  } finally {
    reader.stop()
    env.cleanup()
  }
})
