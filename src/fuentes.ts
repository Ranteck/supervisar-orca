import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Conflict, ProjectView, Question, Snapshot } from './protocol'

const git = promisify(execFile)
const defaultSkill = '~/.claude/skills/supervisar'

// Frame only the fields consumed by the panel. Short ASCII lines survive PTY wrapping.
const readEstado = `import base64, json, subprocess, sys, textwrap
path, marker = sys.argv[1:]
code = 0
try:
    result = subprocess.run([sys.executable, path, "--json"], capture_output=True, timeout=18)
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
print(marker + "_END", code)`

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

async function hasRun(path: string): Promise<boolean> {
  try {
    const { stdout } = await git('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      timeout: 3000
    })
    return (await stat(join(stdout.trimEnd(), 'supervisar/run'))).isFile()
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT' &&
        (cause as NodeJS.ErrnoException).syscall === 'stat') return false
    throw new SourceError('localizar supervisar/run', 'git_run_unavailable',
      'No se pudo localizar supervisar/run.', cause)
  }
}

async function readFrame(orca: OrcaWorkerApi, terminalId: string, marker: string) {
  const deadline = performance.now() + 23_000
  while (performance.now() < deadline) {
    const { lines } = await orca.host.call('terminal.read', { terminalId, maxLines: 2000 })
    const normalized = lines.map(line => line.trim())
    const end = normalized.findIndex(line => line.startsWith(marker + '_END '))
    if (end !== -1) {
      const code = normalized[end].slice(marker.length + 5)
      if (!/^-?\d+$/.test(code)) throw new SourceError('leer estado', 'invalid_frame', 'La terminal devolvió un marcador inválido.')
      if (code !== '0') {
        if (code === '125') throw new SourceError('leer estado', 'output_too_large', 'La salida de estado supera el límite de lectura del panel.')
        if (code === '126') throw new SourceError('leer estado', 'invalid_output', 'No se pudo ejecutar estado o interpretar su JSON.')
        throw new SourceError('leer estado', 'estado_exit', 'estado terminó con código ' + code + '.')
      }
      const begin = normalized.lastIndexOf(marker + '_BEGIN', end - 1)
      try {
        if (begin === -1) throw new Error('missing begin marker')
        const encoded = normalized.slice(begin + 1, end).join('')
        const decoded = Buffer.from(encoded, 'base64')
        if (decoded.toString('base64') !== encoded) throw new Error('corrupted frame')
        return parseReport(new TextDecoder('utf-8', { fatal: true }).decode(decoded))
      } catch (cause) {
        throw new SourceError('leer estado', 'invalid_frame', 'La salida de estado llegó incompleta o con formato inválido.', cause)
      }
    }
    await delay(200)
  }
  throw new SourceError('leer estado', 'terminal_timeout', 'La terminal no entregó el resultado de estado a tiempo.')
}

async function readProject(orca: OrcaWorkerApi, workspaceId: string, root: string, script: string) {
  const marker = 'SUPERVISAR_' + randomUUID().replaceAll('-', '')
  const run = ['python3', '-c', readEstado, script, marker].map(quote).join(' ')
  // The outer shell also frames a failure to cd or start Python.
  const command = 'sh -c ' + quote('cd ' + quote(root) + ' && ' + run +
    ' || printf "\\n%s %s\\n" ' + quote(marker + '_END') + ' "$?"')
  let operation = 'abrir terminal temporal'
  let terminalId: string | undefined
  let failure: unknown
  try {
    ({ terminalId } = await orca.host.call('terminal.create', { workspaceId, title: 'Supervisar · lectura', command }))
    operation = 'leer terminal temporal'
    return await readFrame(orca, terminalId, marker)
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
  const script = join(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path, 'scripts/estado')
  const { workspaces, truncated: workspaceTruncated } = await orca.host.call('workspace.list', {})
  const views = await Promise.all(projects.filter(p => p.kind === 'git' && p.hostId === 'local').map(async project => {
    const row: ProjectView = { id: project.id, name: project.name, questions: [], conflicts: [] }
    try {
      if (!await hasRun(project.path)) return null
      const candidates = workspaces.filter(w => w.projectId === project.id)
      const workspace = candidates.find(w => w.path === project.path) ?? candidates[0]
      if (!workspace) throw new SourceError('buscar workspace', 'no_workspace', 'No hay un workspace disponible para leer estado.')
      return { ...row, ...await readProject(orca, workspace.id, project.path, script) }
    } catch (cause) {
      if (!(cause instanceof SourceError)) throw cause
      failures.push({ operation: cause.operation, code: cause.code })
      return { ...row, error: cause.message }
    }
  }))
  return { projects: views.filter(row => row !== null), incomplete: truncated || workspaceTruncated }
}
