import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { HostErrorCode, OrcaWorkerApi } from 'orca/worker'
import { identifier, readProjectState, sendPanelResponse, snapshot, SourceError } from './fuentes'
import { updateQuestionsStatus, vigilar } from './vigia-worker'
import type { Snapshot } from './protocol'

const minute = 60_000
const debounce = 5_000
const maxReplyLength = 500
const controlChars = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const replyKeys = new Set(['project', 'msg_id', 'action', 'body'])
const hostErrorCodes = new Set<HostErrorCode>([
  'invalid_request', 'invalid_params', 'unknown_method', 'capability_denied',
  'consent_required', 'not_permitted', 'rate_limited', 'unavailable',
  'action_failed', 'cancelled', 'timeout', 'conflict', 'too_large'
])
let stop: (() => void) | undefined

class PanelError extends Error {
  constructor(
    readonly code: HostErrorCode,
    message: string,
    readonly logCode: string,
    readonly operation: string,
    cause?: unknown
  ) {
    super(message, { cause })
  }
}

function asHostCode(code: string | undefined): HostErrorCode {
  return code && hostErrorCodes.has(code as HostErrorCode) ? code as HostErrorCode : 'action_failed'
}

function toPanelError(cause: unknown, fallbackOperation: string, fallbackMessage: string): PanelError {
  if (cause instanceof PanelError) return cause
  if (cause instanceof SourceError) {
    const code: HostErrorCode = cause.code === 'unknown_project'
      ? 'invalid_params'
      : cause.code === 'terminal_timeout' ? 'timeout' : 'action_failed'
    return new PanelError(code, cause.message, cause.code, cause.operation, cause)
  }
  const rawCode = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
  return new PanelError(asHostCode(rawCode), fallbackMessage, rawCode ?? 'host_call_failed', fallbackOperation, cause)
}

function filterSnapshot(view: Snapshot, answered: ReadonlySet<string>): Snapshot {
  if (!answered.size) return view
  return {
    ...view,
    projects: view.projects.map(project => ({
      ...project,
      questions: project.questions.filter(item => !answered.has(item.msg_id))
    }))
  }
}

function validateReplyInput(input: unknown, meta: { msgId?: string; action?: 'reply' | 'resuelta' }) {
  const operation = 'validar respuesta'
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PanelError('invalid_params', 'Los datos del envío no son válidos.', 'invalid_input', operation)
  }
  const raw = input as Record<string, unknown>
  if (Object.keys(raw).some(key => !replyKeys.has(key))) {
    throw new PanelError('invalid_params', 'Los datos del envío contienen campos no permitidos.', 'invalid_input', operation)
  }
  let msgId: string
  try {
    msgId = identifier(raw.msg_id, /^msg_/)
  } catch {
    throw new PanelError('invalid_params', 'El identificador de la pregunta no es válido.', 'invalid_msg_id', operation)
  }
  meta.msgId = msgId
  if (raw.action !== 'reply' && raw.action !== 'resuelta') {
    throw new PanelError('invalid_params', 'La acción indicada no es válida.', 'invalid_action', operation)
  }
  const action: 'reply' | 'resuelta' = raw.action
  meta.action = action
  if (typeof raw.project !== 'string' || !raw.project.length || raw.project.length > 200 || controlChars.test(raw.project)) {
    throw new PanelError('invalid_params', 'El proyecto indicado no es válido.', 'invalid_project', operation)
  }
  let body: string | undefined
  if (action === 'reply') {
    if (typeof raw.body !== 'string' || !raw.body.trim().length) {
      throw new PanelError('invalid_params', 'Escribí una respuesta antes de enviar.', 'empty_body', operation)
    }
    if (controlChars.test(raw.body)) {
      throw new PanelError('invalid_params', 'La respuesta debe ser de una sola línea sin caracteres de control.', 'invalid_body', operation)
    }
    if (raw.body.length > maxReplyLength) {
      throw new PanelError('invalid_params', 'La respuesta no puede superar los 500 caracteres.', 'body_too_long', operation)
    }
    body = raw.body
  } else if (raw.body !== undefined && typeof raw.body !== 'string') {
    throw new PanelError('invalid_params', 'Los datos del envío no son válidos.', 'invalid_input', operation)
  }
  return { project: raw.project, msgId, action, body }
}

export default function activate(orca: OrcaWorkerApi, estadoPath = fileURLToPath(new URL('../scripts/estado', import.meta.url))) {
  let started = -Infinity
  let stopped = false
  let dirty = false
  let deadline: number | undefined
  const own = new Set<string>()
  const answered = new Set<string>()
  const sending = new Set<string>()
  const unsafe = new Map<string, boolean>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<Snapshot> | undefined
  // Reuse the latest view inside the rate limit. A new worker always rereads Orca.
  let recent: { view: Snapshot; complete: boolean } | { error: Error } | undefined

  function read(): Promise<Snapshot> {
    started = performance.now()
    const id = randomUUID()
    const failures: { operation: string; code: string }[] = []
    const skipped: typeof failures = []
    inflight = (async () => {
      try {
        const source = await snapshot(orca, failures, skipped, own, estadoPath)
        const view = filterSnapshot(source.view, answered)
        const projects = answered.size
          ? source.projects.map(project => ({
              ...project,
              questions: project.questions.filter(item => !answered.has(item.id))
            }))
          : source.projects
        recent = { view, complete: source.complete }
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: failures.length || view.incomplete ? 'degraded' : 'success',
          projects: view.projects.length, caidos: view.projects.reduce((sum, project) => sum + project.caidos.length, 0),
          failures, skipped }))
        orca.panels.post('pendientes.changed', { ok: true })
        if (!stopped) deadline = await vigilar(orca, { ...source, view, projects }, own, terminal => !stopped && !unsafe.get(terminal), id)
        return view
      } catch (cause) {
        const known = cause instanceof Error && 'operation' in cause && 'code' in cause
        const error = new Error(known ? cause.message : 'No se pudieron leer los proyectos de Orca.', { cause })
        recent = { error }
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: 'error',
          operation: known ? cause.operation : 'leer proyectos de Orca', code: known ? cause.code : 'snapshot_failed' }))
        orca.panels.post('pendientes.changed', { ok: false })
        throw error
      } finally {
        inflight = undefined
        if (stopped) clearTimeout(timer)
        else if (dirty) {
          dirty = false
          schedule(debounce)
        } else if (deadline !== undefined) {
          const wait = deadline - Date.now()
          deadline = undefined
          schedule(wait)
        }
      }
    })()
    return inflight
  }

  function schedule(wait: number) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (inflight) {
        dirty = true
        return
      }
      // read() already reported the failure in the log and notified the panel.
      void read().catch(() => undefined)
    }, Math.max(wait, started + minute - performance.now()))
  }

  orca.panels.handle('pendientes', async input => {
    if (inflight) return inflight
    if (!recent || performance.now() - started >= minute) {
      clearTimeout(timer)
      return read()
    }
    if (input?.refresh) schedule(0)
    if ('error' in recent) throw recent.error
    return filterSnapshot(recent.view, answered)
  })

  orca.panels.handle('responder', async input => {
    const id = randomUUID()
    const logMeta: { msgId?: string; action?: 'reply' | 'resuelta' } = {}
    let operation = 'validar respuesta'
    let outcome: 'success' | 'rejected' | 'error' = 'error'
    let logCode: string | undefined
    const warnings: { level: 'warn'; operation: string; code: string }[] = []
    let lockedMsgId: string | undefined
    try {
      const parsed = validateReplyInput(input, logMeta)
      operation = 'verificar pregunta abierta'
      if (answered.has(parsed.msgId)) {
        throw new PanelError('conflict', 'Esta pregunta ya fue respondida desde el panel.', 'already_answered', operation)
      }
      if (sending.has(parsed.msgId)) {
        throw new PanelError('conflict', 'Ya se está enviando una respuesta para esta pregunta.', 'send_in_progress', operation)
      }
      sending.add(parsed.msgId)
      lockedMsgId = parsed.msgId

      operation = 'leer estado'
      const { report, closedQuestion, workspaceId } = await readProjectState(orca, parsed.project, parsed.msgId, own, estadoPath)
      operation = 'verificar pregunta abierta'
      if (!report.questions.some(item => item.msg_id === parsed.msgId)) {
        const conflict = report.conflicts.find(item => item.msg_id === parsed.msgId)
        const answers = conflict
          ? [...new Set([...conflict.supervisor_answers, ...conflict.tab_answers])]
          : closedQuestion?.answers ?? []
        const closureMessages = {
          resolved: 'La pregunta ya se marcó como resuelta',
          closed: 'El orquestador cerró la corrida sin responder la pregunta',
          superseded: 'Otra corrida reemplazó a la original y la pregunta quedó sin respuesta',
          replaced: 'Otra pregunta reemplazó a esta y quedó sin respuesta',
          archived: 'El intent se archivó y la pregunta quedó sin respuesta',
          fallen: 'El orquestador ya no responde y la pregunta quedó sin respuesta',
          missing_tab: 'La pestaña del orquestador ya no está disponible y la pregunta quedó sin respuesta'
        }
        const reason = closedQuestion?.reason
        let message = reason && reason !== 'answered' ? closureMessages[reason] : 'La pregunta ya no está abierta'
        if (answers.length) {
          const intro = conflict || answers.length > 1 ? 'Ya tiene respuestas en conflicto' : 'Ya tiene respuesta'
          message = intro + ': ' + answers.map(answer => '«' + answer + '»').join(', ')
        }
        outcome = 'rejected'
        throw new PanelError('conflict', message + '. La tuya no se envió.',
          conflict ? 'question_conflict' : 'already_closed', operation)
      }
      if (parsed.action === 'resuelta' && !report.run) {
        throw new PanelError('action_failed', 'No se encontró el supervisor del proyecto.', 'missing_supervisor_run', operation)
      }

      operation = parsed.action === 'reply' ? 'orca orchestration reply' : 'orca orchestration send'
      const cleanupWarning = await sendPanelResponse(orca, workspaceId, own, parsed.action, parsed.msgId, parsed.body, report.run, () => {
        answered.add(parsed.msgId)
        if (recent && 'view' in recent) recent = { ...recent, view: filterSnapshot(recent.view, answered) }
      })
      if (cleanupWarning) {
        warnings.push({ level: 'warn', operation: cleanupWarning.operation, code: cleanupWarning.code })
      }
      orca.panels.post('pendientes.changed', { ok: true })
      if (recent && 'view' in recent) {
        try {
          await updateQuestionsStatus(orca, recent.view, recent.complete)
        } catch (cause) {
          const error = toPanelError(cause, 'statusBar.update', 'Orca no pudo actualizar la barra.')
          warnings.push({ level: 'warn', operation: error.operation, code: error.logCode })
        }
      }
      outcome = 'success'
      return { ok: true as const }
    } catch (cause) {
      const error = toPanelError(cause, operation, 'No se pudo enviar la respuesta en Orca.')
      operation = error.operation
      logCode = error.logCode
      throw error
    } finally {
      if (lockedMsgId) sending.delete(lockedMsgId)
      orca.log(JSON.stringify({
        event: 'panel.responder',
        id,
        ...(logMeta.msgId ? { msg_id: logMeta.msgId } : {}),
        ...(logMeta.action ? { action: logMeta.action } : {}),
        outcome,
        operation,
        ...(logCode ? { code: logCode } : {}),
        ...(warnings.length ? { warnings } : {})
      }))
    }
  })

  orca.panels.handle('ir-a-pestana', async input => {
    const id = randomUUID()
    let terminal: string | undefined
    let operation = 'validar pestaña'
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new PanelError('invalid_params', 'La pestaña indicada no es válida.', 'invalid_terminal', operation)
      }
      const raw = input as Record<string, unknown>
      if (Object.keys(raw).some(key => key !== 'terminal')) {
        throw new PanelError('invalid_params', 'La pestaña indicada no es válida.', 'invalid_terminal', operation)
      }
      try {
        terminal = identifier(raw.terminal, /^term_/)
      } catch {
        throw new PanelError('invalid_params', 'La pestaña indicada no es válida.', 'invalid_terminal', operation)
      }
      operation = 'terminal.focus'
      const { focused } = await orca.host.call('terminal.focus', { terminalId: terminal })
      orca.log(JSON.stringify({ event: 'panel.focus', id, terminal, outcome: 'success', focused }))
      return { focused }
    } catch (cause) {
      const error = toPanelError(cause, operation, 'No se pudo enfocar la pestaña en Orca.')
      orca.log(JSON.stringify({
        event: 'panel.focus',
        id,
        ...(terminal ? { terminal } : {}),
        outcome: 'error',
        operation: error.operation,
        code: error.logCode
      }))
      throw error
    }
  })

  orca.events.on('agent.status.changed', event => {
    if (event.terminalId && own.has(event.terminalId)) return
    if (event.terminalId) {
      const main = event.mainAgent?.state
      unsafe.set(event.terminalId, event.state === 'working' || event.state === 'blocked' ||
        main === 'working' || main === 'blocked')
    }
    if (inflight) dirty = true
    else schedule(debounce)
  })
  schedule(debounce)
  stop = () => {
    stopped = true
    clearTimeout(timer)
  }
}

export function deactivate() {
  stop?.()
}
