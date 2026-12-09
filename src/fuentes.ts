import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Conflict, ProjectView, Question, Snapshot } from './protocol'

const defaultSkill = '~/.claude/skills/supervisar'

// Frame only the fields consumed by the panel. Short ASCII lines survive PTY wrapping.
const readEstado = `import base64, json, pathlib, stat, subprocess, sys, textwrap
skill, batch, roots = sys.argv[1:]
script = str(pathlib.Path(skill).expanduser() / "scripts/estado")

def read_project(root, marker):
    try:
        git_dir = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=root, check=True, capture_output=True, timeout=3,
        ).stdout
        run = pathlib.Path(git_dir.decode(sys.getfilesystemencoding(), "surrogateescape").rstrip("\\n")) / "supervisar/run"
        try:
            if not stat.S_ISREG(run.stat().st_mode):
                return "skip"
        except FileNotFoundError:
            return "skip"
    except (OSError, ValueError, subprocess.SubprocessError):
        return "git"

    code = 0
    try:
        result = subprocess.run([sys.executable, script, "--json"], cwd=root, capture_output=True, timeout=18)
        code = result.returncode
        if not code:
            report = json.loads(result.stdout)
            fields = ("msg_id", "orchestrator", "created_at", "question", "options")
            data = {
                key: [{field: item[field] for field in fields + extra} for item in report[key]]
                for key, extra in (("questions", ()), ("conflicts", ("supervisor_answers", "tab_answers")))
            }
            payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
            # shortcut: 45 kB por proyecto para entrar en la PTY, cambiar de transporte si se supera.
            if len(payload) > 45000:
                code = 125
            else:
                print(marker + "_BEGIN")
                print("\\n".join(textwrap.wrap(base64.b64encode(payload).decode(), 60)))
    except subprocess.TimeoutExpired:
        code = 124
    except (OSError, ValueError, KeyError, TypeError):
        code = 126
    return code

for index, root in enumerate(json.loads(roots)):
    marker = f"{batch}_{index}"
    print(marker + "_END", read_project(root, marker), flush=True)
print(batch + "_END 0", flush=True)`

class SourceError extends Error {
  constructor(readonly operation: string, readonly code: string, message: string, cause?: unknown) {
    super(message, { cause })
  }
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('object')
  return value as Record<string, unknown>
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('string')
  return value
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError('array')
  return value
}

function question(row: Record<string, unknown>): Question {
  const created_at = string(row.created_at)
  if (!Number.isFinite(Date.parse(created_at))) throw new TypeError('created_at')
  return {
    msg_id: string(row.msg_id), orchestrator: string(row.orchestrator), created_at,
    question: string(row.question), options: string(row.options)
  }
}

function parseReport(json: string): Pick<ProjectView, 'questions' | 'conflicts'> {
  const data = record(JSON.parse(json))
  return {
    questions: list(data.questions).map(row => question(record(row))),
    conflicts: list(data.conflicts).map((value): Conflict => {
      const row = record(value)
      return {
        ...question(row),
        supervisor_answers: list(row.supervisor_answers).map(string),
        tab_answers: list(row.tab_answers).map(string)
      }
    })
  }
}

type ProjectResult = Pick<ProjectView, 'questions' | 'conflicts'> | SourceError | null

function decodeFrame(lines: string[], end: number, marker: string, code: string): ProjectResult {
  if (code === 'skip') return null
  if (code === 'git') return new SourceError('localizar supervisar/run', 'git_run_unavailable', 'No se pudo localizar supervisar/run.')
  if (!/^-?\d+$/.test(code)) return new SourceError('leer estado', 'invalid_frame', 'La terminal devolvió un marcador inválido.')
  if (code === '125') return new SourceError('leer estado', 'output_too_large', 'La salida de estado supera el límite de lectura del panel.')
  if (code === '126') return new SourceError('leer estado', 'invalid_output', 'No se pudo ejecutar estado o interpretar su JSON.')
  if (code !== '0') return new SourceError('leer estado', 'estado_exit', 'estado terminó con código ' + code + '.')
  try {
    const begin = lines.lastIndexOf(marker + '_BEGIN', end - 1)
    if (begin === -1) throw new Error('missing begin marker')
    const encoded = lines.slice(begin + 1, end).join('')
    const decoded = Buffer.from(encoded, 'base64')
    if (decoded.toString('base64') !== encoded) throw new Error('corrupted frame')
    return parseReport(new TextDecoder('utf-8', { fatal: true }).decode(decoded))
  } catch (cause) {
    return new SourceError('leer estado', 'invalid_frame', 'La salida de estado llegó incompleta o con formato inválido.', cause)
  }
}

async function readFrames(orca: OrcaWorkerApi, terminalId: string, marker: string, count: number) {
  const results = new Map<number, ProjectResult>()
  const deadline = performance.now() + 23_000 * count
  const frame = new RegExp('^(' + marker + '_(\\d+))_END (.*)$')
  while (performance.now() < deadline) {
    const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: 2000 })
    const normalized = lines.map(line => line.trim())
    for (const [end, line] of normalized.entries()) {
      if (line === marker + '_END 0') {
        return { results, missing: new SourceError('leer estado', 'invalid_frame', 'La salida de estado llegó incompleta o con formato inválido.') }
      }
      if (line.startsWith(marker + '_END ')) {
        throw new SourceError('leer estado', 'terminal_command_failed', 'No se pudo ejecutar la lectura de estado.')
      }
      const match = line.match(frame)
      if (!match) continue
      const index = Number(match[2])
      if (index < count && !results.has(index)) {
        results.set(index, decodeFrame(normalized, end, match[1], match[3]))
      }
    }
    await delay(200)
  }
  return { results, missing: new SourceError('leer estado', 'terminal_timeout', 'La terminal no entregó el resultado de estado a tiempo.') }
}

async function readProjects(orca: OrcaWorkerApi, workspaceId: string, roots: string[], skill: string) {
  const marker = 'SUPERVISAR_' + randomUUID().replaceAll('-', '')
  const run = ['python3', '-u', '-c', readEstado, skill, marker, JSON.stringify(roots)].map(quote).join(' ')
  const command = 'sh -c ' + quote(run + ' || printf "\\n%s %s\\n" ' + quote(marker + '_END') + ' "$?"')
  let operation = 'abrir terminal temporal'
  let terminalId: string | undefined
  let failure: unknown
  try {
    ({ terminalId } = await orca.host.call('terminal.create', { workspaceId, title: 'Supervisar · lectura', command }))
    operation = 'leer terminal temporal'
    return await readFrames(orca, terminalId, marker, roots.length)
  } catch (cause) {
    failure = cause instanceof SourceError ? cause : new SourceError(operation, 'terminal_host_error',
      'Orca no pudo ' + operation + '.', cause)
    throw failure
  } finally {
    if (terminalId) {
      try {
        await orca.host.call('terminal.close', { terminalId })
      } catch (cause) {
        throw new SourceError('cerrar terminal temporal', 'terminal_close_failed',
          (failure instanceof SourceError ? failure.message + ' ' : '') +
          'Orca no pudo cerrar la terminal temporal.', failure ? new AggregateError([failure, cause]) : cause)
      }
    }
  }
}

export async function snapshot(orca: OrcaWorkerApi, failures: { operation: string; code: string }[]): Promise<Snapshot> {
  const [{ projects, truncated }, { settings }] = await Promise.all([
    orca.host.call('project.list', {}),
    orca.host.call('settings.get', {})
  ])
  const path = settings.skillPath ?? defaultSkill
  if (typeof path !== 'string' || /[\x00-\x1f\x7f]/.test(path) || !(isAbsolute(path) || path.startsWith('~/'))) {
    throw new SourceError('leer configuración', 'invalid_skill_path', 'La ruta de la skill debe ser absoluta o empezar con ~/.')
  }
  const { workspaces, truncated: workspaceTruncated } = await orca.host.call('workspace.list', {})
  const local = projects.filter(project => project.kind === 'git' && project.hostId === 'local')
  const incomplete = truncated || workspaceTruncated
  if (!local.length) return { projects: [], incomplete }

  const workspace = workspaces.find(w => w.hostId === 'local' || (w.hostId === null && w.kind === 'folder'))
  const batch = await (async () => {
    try {
      if (!workspace) throw new SourceError('buscar workspace', 'no_workspace', 'No hay un workspace disponible para leer estado.')
      return await readProjects(orca, workspace.id, local.map(project => project.path), path)
    } catch (cause) {
      if (!(cause instanceof SourceError)) throw cause
      return { results: new Map<number, ProjectResult>(), missing: cause }
    }
  })()
  const views = local.flatMap((project, index): ProjectView[] => {
    const result = batch.results.get(index)
    if (result === null) return []
    const row = { id: project.id, name: project.name, questions: [], conflicts: [] }
    const outcome = result ?? batch.missing
    if (outcome instanceof SourceError) {
      failures.push({ operation: outcome.operation, code: outcome.code })
      return [{ ...row, error: outcome.message }]
    }
    return [{ ...row, ...outcome }]
  })
  return { projects: views, incomplete }
}
