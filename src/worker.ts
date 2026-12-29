import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { HostErrorCode, OrcaWorkerApi } from 'orca/worker'
import { changeChannels, identifier, orcaCliDirectory, record, readProjectState, sendPanelResponse, snapshot, SourceError } from './fuentes'
import { updateQuestionsStatus, vigilar, readRetryAt } from './vigia-worker'
import { botRelay, defaultStateDir, readChannelStatus, readChannels, readTelegramDelivery, telegramPublished, type AnswerQuestion, type AnswerResult } from './bot-worker'
import { replyBodyError } from './bot'
import { reopener } from './reabrir'
import { lineReader } from './linea'
import type { ChannelsInput, ChannelsState, ChannelsView, Snapshot, TabNotice } from './protocol'

const minute = 60_000
const debounce = 5_000
// Events closer together than the debounce must not postpone the read forever.
const debounceLimit = 15_000
const startupWindow = 30_000
const recheckDelay = 15_000
const noticePoll = 4 * minute
// How long a tapped tab notice stays hidden.
const touchedFor = 3 * minute
// Leave a margin before Orca's 30 s panel request timeout.
const botResponseDeadline = 20_000
// Reserve the rest of the response deadline for the save and refresh.
const botReadGateDeadline = 12_000
const controlChars = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const replyKeys = new Set(['project', 'msg_id', 'action', 'body'])
const hostErrorCodes = new Set<HostErrorCode>([
  'invalid_request', 'invalid_params', 'unknown_method', 'capability_denied',
  'consent_required', 'not_permitted', 'rate_limited', 'unavailable',
  'action_failed', 'cancelled', 'timeout', 'conflict', 'too_large'
])
let stop: (() => Promise<void>) | undefined

class PanelError extends Error {
  answerAttempted = false
  beforeTerminal = false
  uncertainDelivery = false
  orcaCode?: string
  orcaRequestId?: string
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
      : cause.code === 'channel_not_bot'
        ? 'conflict'
        : (cause.code === 'terminal_timeout' || cause.code === 'creation_unconfirmed') ? 'timeout' : 'action_failed'
    const error = new PanelError(code, cause.message, cause.code, cause.operation, cause)
    error.beforeTerminal = cause.beforeTerminal
    error.uncertainDelivery = cause.uncertainDelivery
    error.orcaCode = cause.orcaCode
    error.orcaRequestId = cause.orcaRequestId
    return error
  }
  const rawCode = cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
  return new PanelError(asHostCode(rawCode), fallbackMessage, rawCode ?? 'host_call_failed', fallbackOperation, cause)
}

const noticeId = (item: Pick<TabNotice, 'terminal' | 'since' | 'kind' | 'pide'>) =>
  JSON.stringify([item.terminal, item.since, item.kind, item.pide ?? null])

// A normal reply hides only the question; a later conflict on the same msg_id stays visible until settled.
// Free-text replies are hidden too: the next move is the orchestrator's.
function filterSnapshot(view: Snapshot, answered: ReadonlySet<string>, settled: ReadonlySet<string>,
    touched: ReadonlyMap<string, unknown>): Snapshot {
  return {
    ...view,
    projects: view.projects.map(project => {
      const questions = project.questions.filter(item => item.free_text === undefined && !answered.has(item.msg_id) && !settled.has(item.msg_id))
      const conflicts = project.conflicts.filter(item => !settled.has(item.msg_id))
      // Only what leaves the view here: a later read may name the same id again for another reason.
      const gone = new Set([...project.questions.filter(item => item.free_text === undefined), ...project.conflicts]
        .map(item => item.msg_id))
      for (const item of [...questions, ...conflicts]) gone.delete(item.msg_id)
      return {
        ...project,
        questions,
        conflicts,
        ...(project.avisos_pestana && { avisos_pestana: project.avisos_pestana.map(({ tocado, ...item }) =>
          touched.has(noticeId(item)) ? { ...item, tocado: true as const } : item) }),
        ...(project.en_espera && { en_espera: project.en_espera.filter(item => !item.waiting_msg || !gone.has(item.waiting_msg)) })
      }
    })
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
    const bodyError = replyBodyError(raw.body)
    if (bodyError === 'multilinea') {
      throw new PanelError('invalid_params', 'La respuesta debe ser de una sola línea sin caracteres de control.', 'invalid_body', operation)
    }
    if (bodyError === 'largo') {
      throw new PanelError('invalid_params', 'La respuesta no puede superar los 500 caracteres.', 'body_too_long', operation)
    }
    body = raw.body
  } else if (raw.body !== undefined && typeof raw.body !== 'string') {
    throw new PanelError('invalid_params', 'Los datos del envío no son válidos.', 'invalid_input', operation)
  }
  return { project: raw.project, msgId, action, body }
}

function validateChannelsInput(input: unknown): ChannelsInput {
  const invalid = () => new PanelError('invalid_params', 'Los datos del canal no son válidos.', 'invalid_input', 'validar canales')
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  const raw = input as Record<string, unknown>
  const { op, canal, id, respuesta } = raw
  if (canal !== 'panel' && canal !== 'bot' && canal !== 'telegram') throw invalid()
  if (op === 'prender' || op === 'apagar') {
    if (Object.keys(raw).some(key => key !== 'op' && key !== 'canal')) throw invalid()
    return { op, canal }
  }
  if (op !== 'anteriores' || Object.keys(raw).some(key => !['op', 'canal', 'id', 'respuesta'].includes(key)) ||
    typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || (respuesta !== 'si' && respuesta !== 'no')) throw invalid()
  return { op, canal, id, respuesta }
}

export default function activate(
  orca: OrcaWorkerApi,
  estadoPath = fileURLToPath(new URL('../scripts/estado', import.meta.url)),
  stateDir = defaultStateDir(),
  wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) }),
  trazaPath = fileURLToPath(new URL('../scripts/traza', import.meta.url))
) {
  const activatedAt = performance.now()
  let started = -Infinity
  let recheckAt: number | undefined
  let stopped = false
  let dirty = false
  let pendingSince: number | undefined
  let watchDeadline: number | undefined
  let botDeadline: number | undefined
  // A tab's cartel emits no event, so while there are projects the next read cannot wait for one.
  let hasProjects = false
  let pollDeadline: number | undefined
  const own = new Set<string>()
  const answered = new Set<string>()
  // msg_ids whose conflict got a definitiva: or resuelta from the panel.
  const settled = new Set<string>()
  // Jobs reopened since the last read started: that view and an in-flight one may still list them.
  const reopened = new Set<string>()
  // Tapped tab notices, each with the timer that shows it again. Only here: a new worker shows them all.
  const touched = new Map<string, ReturnType<typeof setTimeout>>()
  let touchedAt = -Infinity
  const sending = new Set<string>()
  const unsafe = new Map<string, boolean>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<Snapshot> | undefined
  let background: Promise<void> | undefined
  let savingBotControl = false
  // Reuse the latest view inside the rate limit. A new worker always rereads Orca.
  // A failed read keeps the last good view: the bar still owes a notice whose hiding ran out.
  type View = { view: Snapshot; complete: boolean }
  let recent: View | { error: Error; last?: View } | undefined

  const cliDirectory = orcaCliDirectory()
  const transport = cliDirectory ? 'process' : 'terminal'
  const readState = (project: string, msgId: string) => readProjectState(orca, project, msgId, own, estadoPath, cliDirectory)
  const bot = botRelay(orca, own, answerQuestion, readState, answered, stateDir)
  const line = lineReader(orca, trazaPath, cliDirectory)

  function visible(view: Snapshot, hidden: ReadonlyMap<string, unknown> = touched): Snapshot {
    const filtered = filterSnapshot(view, answered, settled, hidden)
    return !reopened.size ? filtered : {
      ...filtered,
      projects: filtered.projects.map(project => {
        const open = new Set([...project.questions, ...project.conflicts].map(item => item.msg_id))
        const isReopened = (run: string) => reopened.has(JSON.stringify([project.id, run]))
        return {
          ...project,
          caidos: project.caidos.filter(item => !isReopened(item.run)),
          suspendidos: project.suspendidos.filter(item => !isReopened(item.run)),
          ...(project.dormidas && { dormidas: project.dormidas.filter(item => !isReopened(item.run)) }),
          ...(project.en_espera && {
            en_espera: project.en_espera.filter(item =>
              !(isReopened(item.run) && item.te_toca && item.waiting_msg && !open.has(item.waiting_msg)))
          })
        }
      })
    }
  }

  function read(retry?: string, id = randomUUID()): Promise<Snapshot> {
    started = performance.now()
    const early = started - activatedAt < startupWindow
    const rechecking = recheckAt !== undefined
    recheckAt = undefined
    pendingSince = undefined
    // Reads never overlap, so every older one has finished: this one is authoritative.
    reopened.clear()
    const failures: { operation: string; code: string }[] = []
    const skipped: typeof failures = []
    inflight = (async () => {
      try {
        let source = await snapshot(orca, failures, skipped, own, estadoPath, cliDirectory)
        const listed = visible(source.view)
        // Right after an Orca restart its tabs may not be attached yet, so live jobs look closed.
        const held = early && listed.projects.some(project => project.caidos.length || project.suspendidos.length)
        if (held) {
          skipped.push({ operation: 'comprobar pestañas', code: 'provisional_read' })
          source = { ...source, complete: false,
            projects: source.projects.map(project => ({ ...project, caidos: [] })),
            view: { ...source.view, incomplete: true, complete: false, checking: true,
              projects: source.view.projects.map(project => ({ ...project, caidos: [], suspendidos: [] })) } }
        }
        const view = visible(source.view)
        const projects = answered.size
          ? source.projects.map(project => ({
              ...project,
              questions: project.questions.filter(item => !answered.has(item.id))
            }))
          : source.projects
        recent = { view, complete: source.complete }
        hasProjects = view.projects.length > 0
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: failures.length || view.incomplete ? 'degraded' : 'success',
          projects: view.projects.length, caidos: listed.projects.reduce((sum, project) => sum + project.caidos.length, 0),
          suspendidos: listed.projects.reduce((sum, project) => sum + project.suspendidos.length, 0),
          failures, skipped }))
        watchDeadline = stopped ? undefined : await vigilar(orca, { ...source, view, projects }, own,
          terminal => !stopped && !unsafe.get(terminal), id, visible)
        if (!stopped) watchDeadline = Math.min(watchDeadline ?? Infinity, readRetryAt(orca))
        const updated = { ...visible(view), bot: bot.status() }
        recent = { view: updated, complete: source.complete }
        if (!stopped) {
          orca.panels.post('pendientes.changed', { ok: true })
          if (background) dirty = true
          else {
            botDeadline = undefined
            background = refreshBot(source, id, retry)
          }
        }
        if (held) recheckAt = performance.now() + recheckDelay
        return updated
      } catch (cause) {
        const known = cause instanceof Error && 'operation' in cause && 'code' in cause
        const error = new Error(known ? cause.message : 'No se pudieron leer los proyectos de Orca.', { cause })
        recent = { error, last: recent && ('view' in recent ? recent : recent.last) }
        // A recheck that fails inside the window is still owed; after it, no retry loop.
        if (rechecking && early) recheckAt = performance.now() + recheckDelay
        // Without a view there is nothing to count, but a pending read failure still needs the next read.
        watchDeadline = stopped ? undefined : readRetryAt(orca)
        botDeadline = bot.needsPoll() ? Date.now() + minute : undefined
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: 'error',
          operation: known ? cause.operation : 'leer proyectos de Orca', code: known ? cause.code : 'snapshot_failed' }))
        orca.panels.post('pendientes.changed', { ok: false })
        throw error
      } finally {
        inflight = undefined
        pollDeadline = hasProjects ? Date.now() + noticePoll : undefined
        scheduleNextRead()
      }
    })()
    return inflight
  }

  async function refreshBot(source: Awaited<ReturnType<typeof snapshot>>, id: string, retry?: string) {
    try {
      // Let the panel request return before opening any bot terminals.
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!stopped) botDeadline = await bot.refresh(source, id, retry)
    } catch (cause) {
      const error = toPanelError(cause, 'actualizar estado del bot', 'No se pudo actualizar el bot.')
      orca.log(JSON.stringify({ event: 'bot.refresh', id, outcome: 'error', operation: error.operation, code: error.logCode }))
      botDeadline = Date.now() + minute
    } finally {
      if (!stopped && recent && 'view' in recent) {
        recent = {
          ...recent,
          view: {
            ...visible(recent.view),
            bot: bot.status()
          }
        }
        orca.panels.post('pendientes.changed', { ok: true })
      }
      background = undefined
      if (!inflight) scheduleNextRead()
    }
  }

  function scheduleNextRead() {
    const earliest = Math.min(watchDeadline ?? Infinity, botDeadline ?? Infinity, pollDeadline ?? Infinity)
    if (stopped) clearTimeout(timer)
    else if (recheckAt !== undefined) schedule(0)
    else if (dirty && !background) {
      dirty = false
      schedule(debounce)
    } else if (Number.isFinite(earliest)) schedule(earliest - Date.now())
  }

  function schedule(wait: number) {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (inflight) {
        dirty = true
        return
      }
      // read() already reported the failure in the log and notified the panel.
      void read().catch(() => undefined)
    // A pending recheck keeps its own time: nothing postpones it and the minute does not apply.
    }, recheckAt === undefined ? Math.max(wait, started + minute - performance.now()) : recheckAt - performance.now())
  }

  // Sends the latest view to the panel and the bar without reading Orca. Returns the code of a bar failure.
  async function publishNotices() {
    if (stopped || !recent) return
    let bar: View
    if ('view' in recent) {
      recent = bar = { ...recent, view: visible(recent.view) }
      orca.panels.post('pendientes.changed', { ok: true })
    } else if (recent.last) {
      // The panel already has the failure; only the bar is written, as incomplete.
      bar = { view: visible(recent.last.view, new Map()), complete: false }
    } else return
    try {
      await updateQuestionsStatus(orca, bar.view, bar.complete)
    } catch (cause) {
      return toPanelError(cause, 'statusBar.update', 'Orca no pudo actualizar la barra.').logCode
    }
  }

  async function showAgain(key: string) {
    touched.delete(key)
    if (inflight) await inflight.catch(() => undefined)
    else if (!recent || performance.now() - started >= minute) {
      // Not schedule(): that would replace the pending read, and this one covers it.
      clearTimeout(timer)
      // read() already reported the failure in the log and notified the panel.
      await read().catch(() => undefined)
    }
    const code = await publishNotices()
    if (code) orca.log(JSON.stringify({ event: 'panel.focus', id: randomUUID(), outcome: 'degraded',
      operation: 'statusBar.update', code }))
  }

  async function channelsView(view: Snapshot, channels: ChannelsState): Promise<ChannelsView> {
    const result: ChannelsView = { ...channels, entrega: {}, pendientes: [] }
    if (channels.kind === 'invalid') return result
    const { bot: botActivation, telegram } = channels.activos
    if (botActivation) {
      const delivering = bot.delivery(botActivation.id)
      result.entrega.bot = delivering === undefined ? 'sin verificar' : delivering ? 'si' : 'no'
    }
    if (telegram) {
      const { delivering, errorCode } = await readTelegramDelivery(stateDir)
      result.entrega.telegram = errorCode ? 'sin verificar' : delivering ? 'si' : 'no'
      if (errorCode) orca.log(JSON.stringify({ event: 'panel.channels', id: randomUUID(), outcome: 'degraded',
        operation: 'leer entrega de Telegram', code: errorCode, canal: 'telegram' }))
    }
    const questions = view.projects.flatMap(project => project.questions)
    for (const canal of ['bot', 'telegram'] as const) {
      const activation = channels.activos[canal]
      if (!activation || activation.anteriores !== 'pendiente') continue
      const earlier = questions.filter(question => Date.parse(question.created_at) < activation.desdeMs)
      let published = new Set<string>()
      try {
        if (canal === 'bot') {
          for (const question of earlier) {
            const { value } = await orca.host.call('storage.get', { key: 'bot:sent:' + question.msg_id })
            if (value != null && record(value).state === 'enviado') published.add(question.msg_id)
          }
        } else if (earlier.length) {
          published = await telegramPublished(stateDir)
        }
      } catch (cause) {
        const code = cause instanceof Error
          ? 'code' in cause && typeof cause.code === 'string' ? cause.code : cause.name
          : 'publication_read_failed'
        orca.log(JSON.stringify({ event: 'panel.channels', id: randomUUID(), outcome: 'degraded',
          operation: 'leer publicaciones anteriores', code, canal }))
        result.pendientes.push({ canal, id: activation.id, cantidad: null })
        continue
      }
      result.pendientes.push({ canal, id: activation.id, cantidad: earlier.filter(question => !published.has(question.msg_id)).length })
    }
    return result
  }

  orca.panels.handle('canales', async input => {
    const id = randomUUID()
    const receivedAt = performance.now()
    let parsed: ChannelsInput | undefined
    try {
      parsed = validateChannelsInput(input)
      const args = [parsed.op, parsed.canal]
      if (parsed.op === 'anteriores') args.push(parsed.id, parsed.respuesta)
      const exitCode = await changeChannels(orca, own, args, id, cliDirectory)
      if (exitCode === 3) throw new PanelError('conflict', 'La pregunta de anteriores venció.', 'expired_activation', 'cambiar canales')
      if (exitCode === 4) throw new PanelError('action_failed', 'El estado de canales no es válido; elegí un canal desde el chat del supervisor.', 'invalid_channels', 'cambiar canales')
      if (exitCode !== 0) throw new PanelError('action_failed', 'No se pudo guardar el estado de canales.', 'canal_command_failed', 'cambiar canales')
      // The saved channel state can be returned without waiting for another project read.
      let view: Snapshot = recent && 'view' in recent ? visible(recent.view)
        : { projects: [], incomplete: true, complete: false }
      clearTimeout(timer)
      const refresh = inflight ?? read()
      if (recent && 'view' in recent) {
        // read() reports any failure and publishes the new counts when it finishes.
        void refresh.catch(() => undefined)
      } else {
        try {
          view = await refresh
        } catch {
          // read() reported the refresh failure.
        }
      }
      const channels = await channelsView(view, await readChannels(stateDir))
      orca.panels.post('pendientes.changed', { ok: true })
      orca.log(JSON.stringify({ event: 'panel.channels', id, outcome: 'success', op: parsed.op, canal: parsed.canal,
        duration_ms: Math.round(performance.now() - receivedAt), transport }))
      return channels
    } catch (cause) {
      const error = toPanelError(cause, 'cambiar canales', 'No se pudo cambiar el estado de canales.')
      orca.log(JSON.stringify({ event: 'panel.channels', id,
        outcome: error.code === 'conflict' || error.code === 'invalid_params' ? 'rejected' : 'error',
        operation: error.operation, code: error.logCode,
        duration_ms: Math.round(performance.now() - receivedAt), transport,
        ...(parsed && { op: parsed.op, canal: parsed.canal }) }))
      throw error
    }
  })

  orca.panels.handle('linea', () => line.request())

  orca.panels.handle('pendientes', async input => {
    let view: Snapshot
    // The panel asks again right after a tap: that must not wait for Orca, however old the view is.
    const tapped = !input?.refresh && performance.now() - touchedAt < debounce && recent !== undefined && 'view' in recent
    const old = !recent || performance.now() - started >= minute
    if (inflight && !tapped) view = await inflight
    else if (old && !tapped) {
      clearTimeout(timer)
      view = await read()
    } else {
      if (!inflight && (input?.refresh || old)) schedule(0)
      if ('error' in recent) throw recent.error
      view = visible(recent.view)
    }
    const { channels, errorCode } = await readChannelStatus(stateDir)
    if (errorCode) orca.log(JSON.stringify({ event: 'panel.channel', outcome: 'degraded', operation: 'leer canal', code: errorCode }))
    const botStatus = bot.statusFor(channels.kind === 'ok' ? channels.activos.bot?.id : undefined)
    return { ...view, channels: await channelsView(view, channels), bot: botStatus }
  })

  function closureError(result: Extract<AnswerResult, { closed: unknown }>) {
    const operation = 'verificar pregunta abierta'
    if (result.closed === 'answered' && !result.answers.length) {
      return new PanelError('conflict', 'Esta pregunta ya se respondió o descartó desde el panel.', 'already_answered', operation)
    }
    const closureMessages = {
      resolved: 'La pregunta ya se marcó como resuelta',
      closed: 'El orquestador cerró la corrida sin responder la pregunta',
      superseded: 'Otra corrida reemplazó a la original y la pregunta quedó sin respuesta',
      replaced: 'Otra pregunta reemplazó a esta y quedó sin respuesta',
      archived: 'El intent se archivó y la pregunta quedó sin respuesta',
      fallen: 'El orquestador ya no responde y la pregunta quedó sin respuesta',
      missing_tab: 'La pestaña del orquestador ya no está disponible y la pregunta quedó sin respuesta'
    }
    const reason = result.closed
    let message = reason && reason !== 'answered' && reason !== 'conflict'
      ? closureMessages[reason] : 'La pregunta ya no está abierta'
    if (result.answers.length) {
      const intro = reason === 'conflict' || result.answers.length > 1 ? 'Ya tiene respuestas en conflicto' : 'Ya tiene respuesta'
      message = intro + ': ' + result.answers.map(answer => '«' + answer + '»').join(', ')
    }
    return new PanelError('conflict', message + '. La tuya no se envió.',
      reason === 'conflict' ? 'question_conflict' : 'already_closed', operation)
  }

  async function answerQuestion(...[project, msgId, action, body, origin, receivedAt = performance.now()]: [...Parameters<AnswerQuestion>, number?]): Promise<AnswerResult> {
    const id = randomUUID()
    let operation = 'verificar pregunta abierta'
    let outcome: 'success' | 'rejected' | 'uncertain' | 'error' = 'rejected'
    let code = 'already_answered'
    let causeCode: string | undefined
    let orcaRequestId: string | undefined
    let locked = false
    let attempted = false
    let definitive = false
    const warnings: { level: 'warn'; operation: string; code: string }[] = []
    function markAnswered(isConflict: boolean) {
      if (isConflict) settled.add(msgId)
      else answered.add(msgId)
      if (recent && 'view' in recent) recent = { ...recent, view: visible(recent.view) }
    }
    async function publishAnswered() {
      if (origin === 'panel') orca.panels.post('pendientes.changed', { ok: true })
      if (recent && 'view' in recent) {
        try {
          await updateQuestionsStatus(orca, recent.view, recent.complete)
        } catch (cause) {
          const error = toPanelError(cause, 'statusBar.update', 'Orca no pudo actualizar la barra.')
          warnings.push({ level: 'warn', operation: error.operation, code: error.logCode })
        }
      }
    }
    try {
      if (settled.has(msgId) || (answered.has(msgId) && origin !== 'panel')) return { closed: 'answered', answers: [] }
      code = 'send_in_progress'
      if (sending.has(msgId)) return { busy: true }
      sending.add(msgId)
      locked = true
      operation = 'leer estado'
      const { report, closedQuestion, workspaceId, projectPath } = await readState(project, msgId)
      operation = 'verificar pregunta abierta'
      const isOpen = report.questions.some(item => item.msg_id === msgId)
      const conflict = isOpen ? undefined : report.conflicts.find(item => item.msg_id === msgId)
      code = 'already_answered'
      // A late bot choice must not override the free text the owner already sent.
      if (origin === 'bot' && report.questions.some(item => item.msg_id === msgId && item.free_text !== undefined)) {
        return { closed: 'answered', answers: [] }
      }
      let closedResult: Extract<AnswerResult, { closed: unknown }> | undefined
      if (answered.has(msgId) && !(conflict && origin === 'panel')) {
        closedResult = { closed: 'answered', answers: closedQuestion?.answers ?? [], origin: closedQuestion?.origin }
      } else if (!isOpen && (!conflict || origin !== 'panel')) {
        code = conflict ? 'question_conflict' : 'already_closed'
        closedResult = {
          closed: conflict ? 'conflict' : closedQuestion?.reason,
          answers: conflict
            ? [...new Set(conflict.answers.map(answer => answer.text))]
            : closedQuestion?.answers ?? [],
          origin: closedQuestion?.origin
        }
      }
      if (closedResult) {
        if (origin === 'panel' && closedResult.closed === 'answered' && closedResult.answers.length === 1) {
          markAnswered(false)
          await publishAnswered()
        }
        return closedResult
      }
      if (action === 'resuelta' && !report.run) {
        throw new PanelError('action_failed', 'No se encontró el supervisor del proyecto.', 'missing_supervisor_run', operation)
      }
      definitive = Boolean(conflict && origin === 'panel' && action === 'reply')
      const replyBody = definitive ? 'definitiva: ' + (body ?? '') : body
      operation = action === 'reply' ? 'orca orchestration reply' : 'orca orchestration send'
      attempted = true
      let waiting: string | undefined
      const cleanupWarning = await sendPanelResponse(orca, workspaceId, own, action, msgId, replyBody, report.run, code => {
        waiting = code
        markAnswered(Boolean(conflict))
      }, origin, projectPath, cliDirectory)
      // The responder sends with `reply` or `send` and does not say which.
      if (waiting) warnings.push({ level: 'warn', operation: 'orca orchestration', code: waiting })
      if (cleanupWarning) warnings.push({ level: 'warn', operation: cleanupWarning.operation, code: cleanupWarning.code })
      await publishAnswered()
      outcome = 'success'
      code = 'sent'
      return waiting ? { ok: true, waiting: true } : { ok: true }
    } catch (cause) {
      const rawError = toPanelError(cause, operation, 'No se pudo enviar la respuesta en Orca.')
      // Pre-attempt timeout means nothing left Orca; post-attempt timeout makes delivery uncertain.
      const error = !attempted && rawError.code === 'timeout'
        ? new PanelError('action_failed', rawError.message, rawError.logCode, rawError.operation, rawError)
        : rawError
      error.answerAttempted = attempted
      operation = error.operation
      const uncertain = origin === 'panel' && action === 'reply' && error.uncertainDelivery
      code = uncertain ? 'delivery_uncertain' : error.logCode
      causeCode = error.orcaCode ?? (uncertain ? error.logCode : undefined)
      orcaRequestId = error.orcaRequestId
      outcome = uncertain ? 'uncertain' : 'error'
      throw error
    } finally {
      if (locked) sending.delete(msgId)
      orca.log(JSON.stringify({
        event: origin === 'panel' ? 'panel.responder' : 'bot.answer',
        id, msg_id: msgId, action, outcome, operation, code,
        ...(origin === 'panel' ? { duration_ms: Math.round(performance.now() - receivedAt), transport } : {}),
        ...(causeCode ? { cause_code: causeCode } : {}),
        ...(orcaRequestId ? { orca_request_id: orcaRequestId } : {}),
        ...(origin === 'panel' && attempted && action === 'reply' ? { definitive } : {}),
        ...(warnings.length ? { warnings } : {})
      }))
    }
  }

  orca.panels.handle('responder', async input => {
    const receivedAt = performance.now()
    const logMeta: { msgId?: string; action?: 'reply' | 'resuelta' } = {}
    let parsed: ReturnType<typeof validateReplyInput>
    try {
      parsed = validateReplyInput(input, logMeta)
    } catch (cause) {
      const error = toPanelError(cause, 'validar respuesta', 'No se pudo validar la respuesta.')
      orca.log(JSON.stringify({ event: 'panel.responder', id: randomUUID(), msg_id: logMeta.msgId,
        action: logMeta.action, outcome: 'error', operation: error.operation, code: error.logCode,
        duration_ms: Math.round(performance.now() - receivedAt), transport }))
      throw error
    }
    try {
      const result = await answerQuestion(parsed.project, parsed.msgId, parsed.action, parsed.body, 'panel', receivedAt)
      if ('busy' in result) {
        throw new PanelError('conflict', 'Ya se está enviando una respuesta para esta pregunta.', 'send_in_progress', 'verificar pregunta abierta')
      }
      if ('closed' in result) {
        if (result.closed === 'answered' && result.answers.length === 1) {
          const intro = result.origin === 'tab'
            ? 'Ya la habías respondido en su pestaña'
            : 'Ya tenía respuesta, por otro canal o de un envío anterior'
          const ending = parsed.action === 'reply'
            ? 'No hacía falta responder de nuevo; tu respuesta de ahora no se envió.'
            : 'No hacía falta sacarla.'
          return { ok: false as const, answered: true as const,
            message: `${intro}: «${result.answers[0]}». ${ending}` }
        }
        throw closureError(result)
      }
      return result
    } catch (cause) {
      if (cause instanceof PanelError && parsed.action === 'reply' && cause.uncertainDelivery) {
        return { ok: false as const, uncertain: true as const, message: cause.message }
      }
      throw cause
    }
  })

  async function waitForRead() {
    // Finish any restart already in progress before storing a new request.
    while (inflight || background) await (inflight ?? background)?.catch(() => undefined)
  }

  orca.panels.handle('bot', async input => {
    const id = randomUUID()
    const saveOperation = 'guardar control del bot'
    const refreshOperation = 'actualizar estado del bot'
    let timerId: ReturnType<typeof setTimeout> | undefined
    let gateTimerId: ReturnType<typeof setTimeout> | undefined
    let saved = false
    let responded = false
    let refreshSkipped = false
    let outcome: 'success' | 'degraded' | 'busy' | 'error' = 'success'
    let responseError: PanelError | undefined

    async function withStorage<T>(operation: string, run: () => Promise<T>) {
      try {
        return await run()
      } catch (cause) {
        const invalid = operation === saveOperation &&
          (cause instanceof TypeError || (cause instanceof SourceError && cause.code === 'invalid_input'))
        const error = invalid
          ? new PanelError('invalid_params', 'Los datos del bot no son válidos.', 'invalid_input', 'validar control del bot', cause)
          : toPanelError(cause, operation, 'No se pudo actualizar el bot.')
        if (responded) orca.log(JSON.stringify({ event: 'bot.storage', id, outcome: 'error',
          operation: error.operation, code: error.logCode }))
        throw error
      }
    }

    const degradedStatus = () => {
      outcome = 'degraded'
      return bot.status()
    }
    try {
      const elapsed = new Promise<undefined>(resolve => {
        timerId = setTimeout(() => resolve(undefined), botResponseDeadline)
      })
      let gateElapsed: Promise<undefined> | undefined
      while (input !== undefined) {
        if (savingBotControl) throw new PanelError('conflict', 'El plugin todavía está guardando el cambio del bot.',
          'bot_save_busy', saveOperation)
        if (!inflight && !background) break
        gateElapsed ??= new Promise<undefined>(resolve => {
          gateTimerId = setTimeout(() => resolve(undefined), botReadGateDeadline)
        })
        const idle = await Promise.race([waitForRead().then(() => true), gateElapsed])
        if (!idle) throw new PanelError('conflict', 'El plugin está leyendo; probá de nuevo en unos segundos.',
          'bot_read_busy', 'esperar lectura del bot')
      }
      clearTimeout(gateTimerId)
      const work = (async () => {
        if (input === undefined) return bot.status()
        savingBotControl = true
        let change: Awaited<ReturnType<typeof bot.request>>
        try {
          change = await withStorage(saveOperation, () => bot.request(input))
        } finally {
          savingBotControl = false
        }
        saved = change.refresh
        if (!change.refresh) return bot.status()
        while (inflight || background) await waitForRead()
        if (stopped) {
          refreshSkipped = true
          return degradedStatus()
        }
        clearTimeout(timer)
        try {
          await read(change.retry, id)
        } catch (cause) {
          // panel.refresh already recorded the underlying failure with this id.
          throw new PanelError('action_failed', 'No se pudo actualizar el bot.', 'refresh_failed', refreshOperation, cause)
        }
        await waitForRead()
        return bot.status()
      })()
      // read() already reports a late refresh failure with this request's id.
      const status = await Promise.race([work, elapsed])
      if (status !== undefined) return status
      if (saved) return degradedStatus()
      throw new PanelError('timeout', 'El plugin aún no pudo confirmar el cambio del bot.',
        'bot_save_pending', saveOperation)
    } catch (cause) {
      responseError = toPanelError(cause, refreshOperation, 'No se pudo actualizar el bot.')
      if (saved) return degradedStatus()
      outcome = responseError.logCode === 'bot_read_busy' || responseError.logCode === 'bot_save_busy' ? 'busy' : 'error'
      throw responseError
    } finally {
      responded = true
      clearTimeout(timerId)
      clearTimeout(gateTimerId)
      orca.log(JSON.stringify({ event: 'panel.bot', id, outcome,
        ...(responseError && { operation: responseError.operation, code: responseError.logCode }),
        ...(outcome === 'degraded' && !responseError &&
          (refreshSkipped ? { operation: refreshOperation, code: 'worker_stopped' }
            : { operation: refreshOperation, code: 'refresh_pending', timeout_ms: botResponseDeadline })) }))
    }
  })

  const reopen = reopener(orca,
    () => recent && 'view' in recent ? Promise.resolve(recent.view) : inflight ?? read(),
    () => {
      clearTimeout(timer)
      return inflight ?? read()
    }, wait, cliDirectory)
  orca.panels.handle('reabrir', async input => {
    try {
      const result = await reopen(input)
      if (result.focused) {
        // reopen() validated both fields.
        const { project, run } = input as { project: string; run: string }
        reopened.add(JSON.stringify([project, run]))
        if (recent && 'view' in recent) {
          recent = { ...recent, view: visible(recent.view) }
          orca.panels.post('pendientes.changed', { ok: true })
        }
        // A live session's questions left with the row: read again to bring them back.
        dirty = true
        if (!inflight) scheduleNextRead()
      }
      return result
    } catch (cause) {
      if (cause instanceof SourceError && cause.code === 'invalid_input') {
        orca.log(JSON.stringify({ event: 'panel.reopen', id: randomUUID(), run: null, outcome: 'rejected',
          opened: false, focused: false, woke: false, notified: false, fallback_directory: false, operation: cause.operation, code: cause.code }))
        throw new PanelError('invalid_params', cause.message, cause.code, cause.operation, cause)
      }
      throw toPanelError(cause, 'reabrir trabajo', 'No se pudo reabrir la pestaña.')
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
      const { since } = raw
      if (Object.keys(raw).some(key => key !== 'terminal' && key !== 'since') ||
          (since !== undefined && (typeof since !== 'string' || since.length > 40 || !Number.isFinite(Date.parse(since))))) {
        throw new PanelError('invalid_params', 'La pestaña indicada no es válida.', 'invalid_terminal', operation)
      }
      try {
        terminal = identifier(raw.terminal, /^term_/)
      } catch {
        throw new PanelError('invalid_params', 'La pestaña indicada no es válida.', 'invalid_terminal', operation)
      }
      operation = 'terminal.focus'
      const { focused } = await orca.host.call('terminal.focus', { terminalId: terminal })
      let code: string | undefined
      const lastView = recent && ('view' in recent ? recent.view : recent.last?.view)
      const notice = focused && typeof since === 'string' && lastView
        ? lastView.projects.flatMap(project => project.avisos_pestana ?? [])
            .find(item => item.terminal === terminal && item.since === since)
        : undefined
      const hidden = notice !== undefined
      if (notice) {
        const key = noticeId(notice)
        clearTimeout(touched.get(key))
        touched.set(key, setTimeout(() => void showAgain(key), touchedFor))
        touchedAt = performance.now()
        code = await publishNotices()
      }
      orca.log(JSON.stringify({ event: 'panel.focus', id, terminal, outcome: code ? 'degraded' : 'success', focused, hidden,
        ...(code && { operation: 'statusBar.update', code }) }))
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
    pendingSince ??= performance.now()
    if (inflight || background) dirty = true
    else schedule(Math.min(debounce, pendingSince + debounceLimit - performance.now()))
  })
  schedule(debounce)
  stop = async () => {
    stopped = true
    clearTimeout(timer)
    for (const pending of touched.values()) clearTimeout(pending)
    line.stop()
    await waitForRead()
  }
}

export function deactivate() {
  return stop?.()
}
