import { createHash, randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { directoryExists, loadHostContext, runProcess, SourceError } from './fuentes'
import type { Linea, LineaAgente, LineaConsumo, LineaFase, LineaFila, LineaTrabajo } from './protocol'

const refreshInterval = 4 * 60_000
const processTimeout = 60_000
const maxConcurrency = 2
const controlChars = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const runPattern = /^run_[A-Za-z0-9_-]+$/
const intentPattern = /^intent\/(?:[^/\x00-\x1f\x7f]+\/)*intent\.md$/
const traceIdPattern = /^[0-9a-f]{32}$/
const codePattern = /^[\w-]{1,64}$/
const repoIdPattern = /^repo:[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i
// traza's operation is a short phrase; no slashes, so never a path.
const operationPattern = /^[\p{L}\p{N} _.-]{1,64}$/u

const workStates = new Set<LineaTrabajo['estado']>(['abierto', 'terminado', 'abandonado'])
const phaseNames = new Set<LineaFase['fase']>(['intent', 'spec', 'plan', 'implementación'])
const phaseStates = new Set<LineaFase['estado']>(['aceptada', 'en curso', 'pendiente', 'no aplica'])
const agentRoles = new Set<LineaAgente['rol']>(['orquestador', 'worker', 'concilio', 'consulta', 'prueba final'])
const agentStates = new Set<Exclude<LineaAgente['estado'], null>>([
  'trabajando', 'terminado', 'sin_entregar', 'en curso', 'traspasada', 'terminada'
])
const agentMarks = new Set<LineaAgente['marcas'][number]>(['sin_entregar', 'repetido'])

const cliMissingMessage = 'Se necesita una versión más nueva de Orca para mostrar la línea de tiempo.'
const hostFailedMessage = 'No se pudieron leer los proyectos de Orca.'
const roundFailedMessage = 'No se pudo leer la línea de tiempo.'
const staleProjectMessage = 'Es la última lectura de este proyecto.'
const jobFailedMessage = 'No se pudo calcular este trabajo.'

class ValidationError extends Error {
  constructor(readonly code: 'invalid_json' | 'unsupported_version' | 'detail_mismatch' | 'invalid_output') {
    super(code)
  }
}

type RecienteItem = {
  run: string
  intent: string
  estado: LineaTrabajo['estado']
  cerrado: string | null
}

type TrazaFields = { operation?: string; status?: number; request_id?: string }

type RoundError = {
  scope: 'host' | 'recientes' | 'trabajo' | 'ronda'
  code: string
  run?: string
  project?: string
} & TrazaFields

class TrazaExit extends SourceError {
  constructor(code: string, readonly fields: TrazaFields) {
    super('leer línea de tiempo', code, 'traza falló.')
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('invalid_output')
  return value as Record<string, unknown>
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError('invalid_output')
  return value
}

function asBool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new ValidationError('invalid_output')
  return value
}

function asNonNegNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ValidationError('invalid_output')
  return value
}

function asNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ValidationError('invalid_output')
  return value
}

function asIsoDate(value: unknown): string {
  if (typeof value !== 'string' || !value.length || controlChars.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new ValidationError('invalid_output')
  }
  return value
}

function asRunId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 110 || !runPattern.test(value)) {
    throw new ValidationError('invalid_output')
  }
  return value
}

function asIntentPath(value: unknown): string {
  if (typeof value !== 'string' || !intentPattern.test(value)) {
    throw new ValidationError('invalid_output')
  }
  const parts = value.split('/')
  if (parts.includes('..') || parts.includes('.')) throw new ValidationError('invalid_output')
  return value
}

function asSafeString(value: unknown, maxLength: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > maxLength || controlChars.test(value) || (!allowEmpty && !value.length)) {
    throw new ValidationError('invalid_output')
  }
  return value
}

// A title is free text of a task: clean it rather than reject the whole job. A cut never leaves half a surrogate pair.
function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('invalid_output')
  return value.replace(new RegExp(controlChars, 'g'), ' ').slice(0, 500).replace(/[\ud800-\udbff]$/, '')
}

function asEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) throw new ValidationError('invalid_output')
  return value as T
}

function parseJsonObject(stdout: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new ValidationError('invalid_json')
  }
  const root = asRecord(parsed)
  if (root.version !== 1) throw new ValidationError('unsupported_version')
  return root
}

function parseConsumo(value: unknown): LineaConsumo {
  const row = asRecord(value)
  return {
    entrada: row.entrada === null ? null : asNonNegInt(row.entrada),
    cache: row.cache === null ? null : asNonNegInt(row.cache),
    salida: row.salida === null ? null : asNonNegInt(row.salida),
    costo_usd: row.costo_usd === null ? null : asNonNegNumber(row.costo_usd),
    parcial: asBool(row.parcial)
  }
}

function parseFase(value: unknown): LineaFase {
  const row = asRecord(value)
  return {
    fase: asEnum(row.fase, phaseNames),
    estado: asEnum(row.estado, phaseStates),
    fecha: row.fecha === null ? null : asIsoDate(row.fecha),
    duracion_s: row.duracion_s === null ? null : asNonNegNumber(row.duracion_s)
  }
}

function parseAgente(value: unknown): LineaAgente {
  const row = asRecord(value)
  return {
    id: asSafeString(row.id, 128),
    rol: asEnum(row.rol, agentRoles),
    titulo: row.titulo === null ? null : cleanTitle(row.titulo),
    estado: row.estado === null ? null : asEnum(row.estado, agentStates),
    inicio: row.inicio === null ? null : asIsoDate(row.inicio),
    duracion_s: row.duracion_s === null ? null : asNonNegNumber(row.duracion_s),
    aproximada: asBool(row.aproximada),
    consumo: parseConsumo(row.consumo),
    marcas: asArray(row.marcas).map(mark => asEnum(mark, agentMarks))
  }
}

function parseRecientes(stdout: string): RecienteItem[] {
  const root = parseJsonObject(stdout)
  const items = new Map<string, RecienteItem>()
  for (const raw of asArray(root.trabajos)) {
    const row = asRecord(raw)
    const item: RecienteItem = {
      run: asRunId(row.run),
      intent: asIntentPath(row.intent),
      estado: asEnum(row.estado, workStates),
      cerrado: row.cerrado === null ? null : asIsoDate(row.cerrado)
    }
    items.set(item.run, item)
  }
  return [...items.values()]
}

function parseTrabajo(stdout: string, expectedRun: string, expectedIntent: string): LineaTrabajo {
  const root = parseJsonObject(stdout)
  const run = asRunId(root.run)
  const intent = asIntentPath(root.intent)
  if (run !== expectedRun || intent !== expectedIntent) throw new ValidationError('detail_mismatch')
  const trace_id = root.trace_id
  if (typeof trace_id !== 'string' || !traceIdPattern.test(trace_id)) throw new ValidationError('invalid_output')
  const tiempos = asRecord(root.tiempos)
  const marcas = asRecord(root.marcas)
  return {
    version: 1,
    run,
    intent,
    trace_id,
    estado: asEnum(root.estado, workStates),
    calculado: asIsoDate(root.calculado),
    inicio: asIsoDate(root.inicio),
    duracion_s: asNonNegNumber(root.duracion_s),
    fase_actual: root.fase_actual === null ? null : asEnum(root.fase_actual, phaseNames),
    fases: asArray(root.fases).map(parseFase),
    tiempos: {
      trabajando_s: asNonNegNumber(tiempos.trabajando_s),
      respuesta_s: asNonNegNumber(tiempos.respuesta_s),
      quieto_s: asNonNegNumber(tiempos.quieto_s),
      sin_causa_s: asNonNegNumber(tiempos.sin_causa_s),
      aproximado: asBool(tiempos.aproximado)
    },
    consumo: parseConsumo(root.consumo),
    marcas: {
      sin_entregar: asNonNegInt(marcas.sin_entregar),
      repetido: asNonNegInt(marcas.repetido)
    },
    agentes: asArray(root.agentes).map(parseAgente),
    ...(root.incompleto === undefined ? {} : { incompleto: asBool(root.incompleto) })
  }
}

// Reads only the last non-empty stderr line, traza's structured event, and keeps bounded fields; never free text.
function trazaExit(stderr: string): TrazaExit {
  let event: Record<string, unknown> = {}
  try {
    event = asRecord(JSON.parse(stderr.trim().split('\n').at(-1)!))
  } catch {
    // Not traza's event: only the generic code is reported.
  }
  const { code, operation, status, request_id } = event
  return new TrazaExit(typeof code === 'string' && codePattern.test(code) ? code : 'traza_exit', {
    ...(typeof operation === 'string' && operationPattern.test(operation) ? { operation } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(typeof request_id === 'string' && codePattern.test(request_id) ? { request_id } : {})
  })
}

function errorCodeOf(cause: unknown): string {
  if (cause instanceof ValidationError) return cause.code
  if (cause instanceof SourceError) return cause.code
  return 'unexpected_error'
}

function jobErrorMessage(code: string): string {
  if (code === 'process_timeout') return 'El cálculo tardó demasiado y se canceló.'
  if (code === 'unsupported_version') return 'La versión de los datos no es compatible.'
  if (code === 'detail_mismatch') return 'Los datos recibidos no corresponden a este trabajo.'
  if (code === 'invalid_json' || code === 'invalid_output') return 'No se pudieron interpretar los datos de este trabajo.'
  return jobFailedMessage
}

function roundError(scope: RoundError['scope'], cause: unknown, projectId: string, run?: string): RoundError {
  return {
    scope,
    ...(run !== undefined ? { run } : {}),
    code: errorCodeOf(cause),
    // A github: id carries owner and repo names, which the log must not hold, so it is hashed.
    project: codePattern.test(projectId) || repoIdPattern.test(projectId)
      ? projectId
      : 'sha256:' + createHash('sha256').update(projectId).digest('hex').slice(0, 12),
    ...(cause instanceof TrazaExit ? cause.fields : {})
  }
}

// Waits for every task before failing, so none keeps running after its round has ended.
async function settleAll(tasks: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}

function cacheKey(projectId: string, run: string): string {
  return JSON.stringify([projectId, run])
}

function projectDirectoryExists(path: string): boolean {
  try {
    return directoryExists(path)
  } catch (cause) {
    const underlying = cause instanceof SourceError ? cause.cause : cause
    const rawCode = underlying instanceof Error && 'code' in underlying ? (underlying as NodeJS.ErrnoException).code : undefined
    if (rawCode === 'ENOENT' || rawCode === 'ENOTDIR') return false
    const code = typeof rawCode === 'string' && codePattern.test(rawCode) ? rawCode : errorCodeOf(cause)
    throw new SourceError('leer carpeta', code, 'No se pudo comprobar la carpeta del proyecto.', underlying)
  }
}

export function lineReader(
  orca: OrcaWorkerApi,
  trazaPath: string,
  cliDirectory: string | null
): { request(): Linea; stop(): void } {
  // `estado` and `cerrado` are those of the list the job was calculated with.
  const cache = new Map<string, { trabajo: LineaTrabajo; estado: RecienteItem['estado']; cerrado: string | null }>()
  const rowsByProject = new Map<string, LineaFila[]>()
  let projectOrder: string[] = []
  let calculado: string | null = null
  let lastError: string | undefined
  let running = false
  let stopped = false
  let loggedMissingCli = false
  let lastStartMs: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortController: AbortController | undefined

  const buildSnapshot = (): Linea => {
    const filas = projectOrder.flatMap(projectId => (rowsByProject.get(projectId) ?? []).map(row => ({ ...row })))
    return {
      filas,
      calculado,
      ...(lastError !== undefined ? { error: lastError } : {})
    }
  }

  const emitChanged = (ok: boolean) => {
    if (!stopped) orca.panels.post('linea.changed', { ok })
  }

  const logRefresh = (payload: {
    id: string
    outcome: 'success' | 'degraded' | 'error'
    duration_ms: number
    projects: number
    jobs: number
    updated: number
    skipped: number
    missing: number
    failed: number
    errors: RoundError[]
  }) => {
    orca.log(JSON.stringify({ event: 'linea.refresh', ...payload }))
  }

  const scheduleNext = () => {
    if (stopped || running || timer !== undefined || lastStartMs === null) return
    const wait = Math.max(0, lastStartMs + refreshInterval - Date.now())
    timer = setTimeout(() => {
      timer = undefined
      if (!stopped && !running) startRound()
    }, wait)
  }

  const runTraza = async (args: string[], cwd: string, signal: AbortSignal): Promise<string> => {
    const result = await runProcess(
      ['python3', '-I', '-B', trazaPath, ...args],
      cliDirectory!,
      'leer línea de tiempo',
      undefined,
      processTimeout,
      cwd,
      signal
    )
    if (result.exitCode !== 0) {
      throw trazaExit(result.stderr)
    }
    return result.stdout
  }

  const startRound = () => {
    if (stopped || running || !cliDirectory) return
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    running = true
    const id = randomUUID()
    const roundStartMs = Date.now()
    const roundStartIso = new Date(roundStartMs).toISOString()
    lastStartMs = roundStartMs
    const controller = new AbortController()
    abortController = controller
    const signal = controller.signal

    let active = 0
    const waiters: (() => void)[] = []
    const acquire = (): Promise<boolean> => {
      if (signal.aborted) return Promise.resolve(false)
      if (active < maxConcurrency) {
        active++
        return Promise.resolve(true)
      }
      return new Promise(resolve => {
        const onAbort = () => {
          const index = waiters.indexOf(grant)
          if (index !== -1) waiters.splice(index, 1)
          resolve(false)
        }
        const grant = () => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) {
            resolve(false)
            return
          }
          active++
          resolve(true)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiters.push(grant)
      })
    }
    const release = () => {
      active--
      while (active < maxConcurrency && waiters.length > 0) {
        waiters.shift()!()
      }
    }
    const withSlot = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
      if (!await acquire()) return undefined
      try {
        return await work()
      } finally {
        release()
      }
    }

    void (async () => {
      const errors: RoundError[] = []
      const failedProjects: string[] = []
      let hostFailed = false
      let unexpected = false
      let projectsCount = 0
      let jobsCount = 0
      let updatedCount = 0
      let skippedCount = 0
      let missingCount = 0
      let failedCount = 0

      try {
        let local: { id: string; name: string; path: string }[]
        try {
          const context = await loadHostContext(orca, false)
          local = context.local
        } catch {
          if (signal.aborted) return
          hostFailed = true
          failedCount++
          errors.push({ scope: 'host', code: 'host_context_failed' })
          return
        }
        if (signal.aborted) return
        projectsCount = local.length
        projectOrder = local.map(project => project.id)
        const activeIds = new Set(projectOrder)
        for (const existingId of [...rowsByProject.keys()]) {
          if (!activeIds.has(existingId)) rowsByProject.delete(existingId)
        }
        for (const key of [...cache.keys()]) {
          const [projectId] = JSON.parse(key) as [string, string]
          if (!activeIds.has(projectId)) cache.delete(key)
        }

        await settleAll(local.map(async project => {
          const readFailed = (cause: unknown) => {
            failedCount++
            failedProjects.push(project.name)
            errors.push(roundError('recientes', cause, project.id))
            const kept = rowsByProject.get(project.id)
            if (kept) {
              rowsByProject.set(project.id, kept.map(({ calculando, ...row }) =>
                ({ ...row, error: row.trabajo ? staleProjectMessage : row.error ?? jobFailedMessage })))
            }
          }
          let exists: boolean
          try {
            exists = projectDirectoryExists(project.path)
          } catch (cause) {
            if (signal.aborted) return
            readFailed(cause)
            return
          }
          if (!exists) {
            missingCount++
            rowsByProject.delete(project.id)
            for (const key of [...cache.keys()]) {
              const [projectId] = JSON.parse(key) as [string, string]
              if (projectId === project.id) cache.delete(key)
            }
            return
          }
          let recientes: RecienteItem[] | undefined
          const outcome = await withSlot(async () => {
            const stdout = await runTraza(['--recientes', '--json'], project.path, signal)
            return parseRecientes(stdout)
          }).catch(cause => {
            if (signal.aborted) return undefined
            readFailed(cause)
            return undefined
          })
          if (signal.aborted || outcome === undefined) return
          recientes = outcome
          jobsCount += recientes.length

          const liveRuns = new Set(recientes.map(item => item.run))
          for (const key of [...cache.keys()]) {
            const [projectId, run] = JSON.parse(key) as [string, string]
            if (projectId === project.id && !liveRuns.has(run)) cache.delete(key)
          }

          const toFetch: { index: number; item: RecienteItem }[] = []
          const rows: LineaFila[] = recientes.map((item, index) => {
            const saved = cache.get(cacheKey(project.id, item.run))
            const skip = item.estado !== 'abierto' && saved !== undefined && saved.trabajo.estado !== 'abierto' &&
              saved.estado === item.estado && saved.cerrado === item.cerrado
            if (skip) {
              skippedCount++
              return { project: project.id, projectName: project.name, run: item.run, intent: item.intent, cerrado: item.cerrado, trabajo: saved.trabajo }
            }
            toFetch.push({ index, item })
            if (saved !== undefined) {
              return { project: project.id, projectName: project.name, run: item.run, intent: item.intent, cerrado: item.cerrado, trabajo: saved.trabajo }
            }
            return { project: project.id, projectName: project.name, run: item.run, intent: item.intent, cerrado: item.cerrado, calculando: true }
          })
          rowsByProject.set(project.id, rows)

          await settleAll(toFetch.map(({ index, item }) =>
            withSlot(async () => {
              const stdout = await runTraza([item.intent, '--json'], project.path, signal)
              return parseTrabajo(stdout, item.run, item.intent)
            }).then(
              trabajo => {
                if (signal.aborted || trabajo === undefined) return
                cache.set(cacheKey(project.id, item.run), { trabajo, estado: item.estado, cerrado: item.cerrado })
                rows[index] = {
                  project: project.id, projectName: project.name,
                  run: item.run, intent: item.intent, cerrado: item.cerrado, trabajo
                }
                updatedCount++
                emitChanged(true)
              },
              cause => {
                if (signal.aborted) return
                const code = errorCodeOf(cause)
                failedCount++
                errors.push(roundError('trabajo', cause, project.id, item.run))
                const saved = cache.get(cacheKey(project.id, item.run))
                rows[index] = {
                  project: project.id, projectName: project.name,
                  run: item.run, intent: item.intent, cerrado: item.cerrado,
                  ...(saved !== undefined ? { trabajo: saved.trabajo } : {}),
                  error: jobErrorMessage(code)
                }
                emitChanged(true)
              }
            )
          ))
        }))
      } catch {
        // A bug, not an expected failure: the round is reported as failed and its cause, unbounded text, is not logged.
        unexpected = true
        failedCount++
        errors.push({ scope: 'ronda', code: 'unexpected_error' })
      } finally {
        if (abortController === controller) abortController = undefined
        running = false
        if (!signal.aborted && !stopped) {
          if (!hostFailed && !unexpected) calculado = roundStartIso
          lastError = unexpected
            ? roundFailedMessage
            : hostFailed
            ? hostFailedMessage
            : failedProjects.length
              ? 'No se pudo leer la línea de tiempo de: ' + failedProjects.join(', ') + '.'
              : undefined
          logRefresh({
            id,
            outcome: hostFailed || unexpected ? 'error' : failedCount > 0 ? 'degraded' : 'success',
            duration_ms: Math.round(Date.now() - roundStartMs),
            projects: projectsCount,
            jobs: jobsCount,
            updated: updatedCount,
            skipped: skippedCount,
            missing: missingCount,
            failed: failedCount,
            errors
          })
          emitChanged(!hostFailed && !unexpected && failedProjects.length === 0)
        }
      }
    })().catch(() => {
      // Only publishing the finished round can fail here.
      lastError = roundFailedMessage
      logRefresh({
        id, outcome: 'error', duration_ms: Math.round(Date.now() - roundStartMs),
        projects: 0, jobs: 0, updated: 0, skipped: 0, missing: 0, failed: 1,
        errors: [{ scope: 'ronda', code: 'unexpected_error' }]
      })
    })
  }

  return {
    request(): Linea {
      if (stopped) return buildSnapshot()
      if (!cliDirectory) {
        if (!loggedMissingCli) {
          loggedMissingCli = true
          lastError = cliMissingMessage
          logRefresh({
            id: randomUUID(), outcome: 'error', duration_ms: 0,
            projects: 0, jobs: 0, updated: 0, skipped: 0, missing: 0, failed: 1,
            errors: [{ scope: 'host', code: 'orca_cli_missing' }]
          })
        }
        return buildSnapshot()
      }
      if (!running) {
        if (lastStartMs === null || Date.now() - lastStartMs >= refreshInterval) {
          startRound()
        } else {
          scheduleNext()
        }
      }
      return buildSnapshot()
    },
    stop(): void {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (abortController) {
        abortController.abort()
        abortController = undefined
      }
    }
  }
}
