import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { botBrief, canAnswer, commentBaseline, commentBody, descriptionAsker, dueForward, eligibleForActivation, ITEM_WAIT, itemText, QUESTIONS_PER_CHAT, legacyPublication, linkedItem, matchesItem, matchesPublication, namesMessage, nextDeadline, noteText, ownerChoice, ownerComments, ownerEvent, parseChannel, relayChat, couldBelong, cutShort, mayBelong, sameButtons, followBrief, madeForAnother, roundOf } from './bot'
import type { ItemNote, OwedNotice, RelayChat, Sent } from './bot'
import { UNNAMED } from './pregunta'
import { botPaused, homeChat, identifier, linkBotItem, noteBotItem, noteMail, readBotItems, record, restartHome, sendCommentToTerminal, string, sendToBot, sendToBotItem, SourceError, tabDispatch } from './fuentes'
import type { ClosedReason, readProjectState, snapshot } from './fuentes'
import type { Activation, AnswerOrigin, BotItem, BotStatus, Channel, ChannelsState, ChannelStatus, Question, Reason } from './protocol'

export type AnswerResult = { ok: true; waiting?: true } | { busy: true } | { closed: ClosedReason | undefined; answers: string[]; origin?: AnswerOrigin }
export type AnswerQuestion = (project: string, msgId: string, action: 'reply' | 'resuelta',
  body: string | undefined, origin: 'panel' | 'bot') => Promise<AnswerResult>

type Source = Awaited<ReturnType<typeof snapshot>>
type RestartReason = 'first' | 'count' | 'manual'
const prefix = 'bot:sent:'
const minute = 60_000
const retention = 24 * 60 * minute
const commentRetention = 7 * 24 * 60 * minute
const TELEGRAM_HEARTBEAT_MAX_AGE_MS = 3 * minute
const MAX_CANAL_BYTES = 64
const isClosed = (item: BotItem) => item.status === 'done' || item.status === 'canceled'

export const defaultStateDir = () => join(homedir(), '.local', 'state', 'supervisar')

function errnoCode(cause: unknown): string | undefined {
  return cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
    ? cause.code : undefined
}

export async function readChannel(canalPath: string): Promise<
  { channel: Channel; defaulted: boolean } | { channel: 'invalid'; errorCode: string }
> {
  try {
    const info = await stat(canalPath)
    if (!info.isFile() || info.size > MAX_CANAL_BYTES) {
      return { channel: 'invalid', errorCode: 'invalid_channel_file' }
    }
    const raw = await readFile(canalPath, 'utf8')
    const parsed = parseChannel(raw)
    if (parsed === 'invalid') {
      return { channel: 'invalid', errorCode: 'invalid_channel_content' }
    }
    return { channel: parsed, defaulted: false }
  } catch (cause) {
    const code = errnoCode(cause)
    if (code === 'ENOENT') return { channel: 'panel', defaulted: true }
    return { channel: 'invalid', errorCode: code ?? 'channel_read_failed' }
  }
}

const legacyId = '00000000000000000000000000000000'
const activationId = /^[0-9a-f]{32}$/
const channelNames: Channel[] = ['panel', 'bot', 'telegram']

async function readChannelsFile(stateDir: string): Promise<{ channels: ChannelsState; defaulted: boolean }> {
  const path = join(stateDir, 'canales.json')
  let raw: string
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > 4096) {
      return { channels: { kind: 'invalid', errorCode: 'invalid_channels_file' }, defaulted: false }
    }
    raw = await readFile(path, 'utf8')
  } catch (cause) {
    const code = errnoCode(cause)
    if (code !== 'ENOENT') {
      return { channels: { kind: 'invalid', errorCode: code ?? 'channels_read_failed' }, defaulted: false }
    }
    const legacy = await readChannel(join(stateDir, 'canal'))
    if (legacy.channel === 'invalid') return { channels: { kind: 'invalid', errorCode: legacy.errorCode }, defaulted: false }
    return {
      channels: { kind: 'ok', legacyWritten: false, activos: {
        [legacy.channel]: { id: legacyId, desdeMs: 0, anteriores: 'no', por: 'chat' }
      } },
      defaulted: legacy.defaulted
    }
  }
  try {
    const value = record(JSON.parse(raw))
    if (value.version !== 2 || Object.keys(value).some(key => key !== 'version' && key !== 'activos')) {
      throw new TypeError('invalid channels content')
    }
    const activos: Partial<Record<Channel, Activation>> = {}
    for (const [name, data] of Object.entries(record(value.activos))) {
      const channel = channelNames.find(channel => channel === name)
      const entry = record(data)
      const { id, desde_ms, anteriores, por } = entry
      if (Object.keys(entry).some(key => !['id', 'desde_ms', 'anteriores', 'por'].includes(key)) || !channel || typeof id !== 'string' || !activationId.test(id) ||
        typeof desde_ms !== 'number' || !Number.isSafeInteger(desde_ms) || desde_ms < 0 ||
        (anteriores !== 'pendiente' && anteriores !== 'si' && anteriores !== 'no') ||
        (channel === 'panel' && anteriores !== 'no') ||
        (por !== 'menu' && por !== 'chat' && por !== 'telegram')) throw new TypeError('invalid activation')
      activos[channel] = { id, desdeMs: desde_ms, anteriores, por }
    }
    const legacy = await readChannel(join(stateDir, 'canal'))
    return { channels: { kind: 'ok', activos, legacyWritten: legacy.channel !== 'panel' }, defaulted: false }
  } catch (cause) {
    if (!(cause instanceof SyntaxError) && !(cause instanceof TypeError)) throw cause
    return { channels: { kind: 'invalid', errorCode: 'invalid_channels_content' }, defaulted: false }
  }
}

export async function readChannels(stateDir: string): Promise<ChannelsState> {
  return (await readChannelsFile(stateDir)).channels
}

export async function readChannelStatus(stateDir = defaultStateDir(), now = Date.now()): Promise<{
  status: ChannelStatus
  channels: ChannelsState
  errorCode?: string
}> {
  const { channels, defaulted } = await readChannelsFile(stateDir)
  if (channels.kind === 'invalid') return { channels, status: { kind: 'invalid' }, errorCode: channels.errorCode }
  if (channels.activos.bot) return { channels, status: { kind: 'bot' } }
  if (!channels.activos.telegram) return { channels, status: { kind: 'panel', defaulted } }
  const { delivering, errorCode } = await readTelegramDelivery(stateDir, now)
  return { channels, status: { kind: 'telegram', delivering }, ...(errorCode && { errorCode }) }
}

export async function readTelegramDelivery(stateDir: string, now = Date.now()): Promise<{ delivering: boolean; errorCode?: string }> {
  try {
    const path = join(stateDir, 'telegram', 'latido')
    const info = await stat(path)
    const age = now - info.mtimeMs
    const delivering = info.isFile() && age >= -minute && age <= TELEGRAM_HEARTBEAT_MAX_AGE_MS &&
      (await readFile(path, 'utf8')).split('\n').includes('contrato 2')
    return { delivering }
  } catch (cause) {
    // Missing or unreadable heartbeat is treated as not delivering without switching channels.
    const code = errnoCode(cause)
    return { delivering: false, ...(code !== 'ENOENT' && { errorCode: code ?? 'heartbeat_read_failed' }) }
  }
}

// What `guardia` reads to know which open questions already have an item in the bot.
async function noteRecognized(stateDir: string, activacion: string, marks: Iterable<Sent>): Promise<void> {
  const path = join(stateDir, 'bot-reconocidas.json')
  const temporary = `${path}.${process.pid}.tmp`
  const reconocidas = [...marks].filter(mark => mark.item !== undefined).map(mark => mark.msgId)
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, activacion, at: Date.now() / 1000, reconocidas }), { mode: 0o600 })
    await rename(temporary, path)
  } catch (cause) {
    // A failed cleanup must not hide why the write failed.
    await rm(temporary, { force: true }).catch(() => {})
    throw cause
  }
}

export async function telegramPublished(stateDir: string): Promise<Set<string>> {
  try {
    const map = record(JSON.parse(await readFile(join(stateDir, 'telegram', 'mensajes.json'), 'utf8')))
    return new Set(Object.values(record(map.messages)).map(entry => string(record(entry).msg_id)))
  } catch (cause) {
    if (errnoCode(cause) === 'ENOENT') return new Set()
    throw cause
  }
}

function statusReason(reason: ClosedReason | undefined): Reason {
  switch (reason) {
    case 'answered':
    case 'resolved': return 'respondida'
    case 'superseded':
    case 'replaced': return 'reemplazada'
    case 'conflict': return 'conflicto'
    default: return 'caida'
  }
}

function issue(cause: unknown, operation: string) {
  if (cause instanceof SourceError) return { operation: cause.operation, code: cause.code }
  const error = cause instanceof Error ? cause : undefined
  const step = error && 'operation' in error && typeof error.operation === 'string' ? error.operation : operation
  const code = error && 'logCode' in error && typeof error.logCode === 'string' ? error.logCode
    : error && 'code' in error && typeof error.code === 'string' ? error.code
      : 'host_call_failed'
  return { operation: step, code }
}

function notDelivered(cause: unknown, error: ReturnType<typeof issue>): boolean {
  return error.code === 'orca_command_failed' ||
    (cause instanceof Error && 'beforeTerminal' in cause && cause.beforeTerminal === true)
}

const hasPendingNotice = (mark: Sent) =>
  !mark.noted && (mark.answer === 'rechazada' || mark.answer === 'respuesta_sin_confirmar')

const stateTerminal = (
  latest: Awaited<ReturnType<typeof readProjectState>>,
  current: Question | undefined,
  conflict: Question | undefined
): string | undefined =>
  ((current ? current.terminal : conflict ? conflict.terminal : latest.closedQuestion?.terminal) || undefined)

// `unread`: the relay skipped this closed mark, so nothing will ever confirm or drop its answer warning.
function pendingMark(mark: Sent, unread = false): BotStatus['pending'][number][] {
  // A watch without closedAt belongs to a canceled item whose question is still open: its state still shows.
  if (mark.commentAt !== undefined && mark.closedAt !== undefined && !hasPendingNotice(mark)) return []
  const state = (mark.answer === 'rechazada' || mark.answer === 'respuesta_sin_confirmar') && !(unread && mark.closedAt !== undefined) ? mark.answer
    : (mark.state === 'envio_sin_confirmar' || mark.state === 'enviando') && mark.closedAt === undefined
      ? 'envio_sin_confirmar'
      : mark.reason === 'opcion_invalida' && !mark.answer ? 'rechazada' : undefined
  return state ? [{ msgId: mark.msgId, state, ...(mark.reason && { reason: mark.reason }) }] : []
}

// The 7 days run from the closure, also for a watch that started with the question open.
const commentAtOnClose = (mark: Sent, now: number): number | undefined =>
  mark.closedAt === undefined && mark.commentAt !== undefined ? now : mark.commentAt

function storedMark(value: JsonValue, key: string): Sent {
  const row = record(value)
  const msgId = identifier(row.msgId, /^msg_/)
  const { at, sentAt, refused, trigger, state, item, choiceEventId, answer, reason, noted, closedAt, commentAt, commentEventId, commentState, after, continues, ownItem, pendingClose } = row
  const activation = row.activation === undefined ? legacyId : row.activation
  if (row.pending !== undefined && !Array.isArray(row.pending)) throw new TypeError('invalid owed notices')
  if (row.chats !== undefined && !Array.isArray(row.chats)) throw new TypeError('invalid sent chats')
  if (row.extras !== undefined && !(Array.isArray(row.extras) && row.extras.every(number => Number.isSafeInteger(number)))) {
    throw new TypeError('invalid extra items')
  }
  if (key !== prefix + msgId || typeof activation !== 'string' ||
    !activationId.test(activation) || typeof at !== 'number' || !Number.isFinite(at) ||
    (trigger !== 'canal' && trigger !== 'fuera' && trigger !== 'umbral') ||
    (state !== 'enviando' && state !== 'enviado' && state !== 'envio_sin_confirmar') ||
    (item !== undefined && (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0)) ||
    (pendingClose !== undefined && (typeof pendingClose !== 'number' || !Number.isSafeInteger(pendingClose) || pendingClose <= 0)) ||
    (choiceEventId !== undefined && typeof choiceEventId !== 'string') ||
    (sentAt !== undefined && (typeof sentAt !== 'number' || !Number.isFinite(sentAt))) ||
    (refused !== undefined && !Array.isArray(refused)) ||
    (answer !== undefined && answer !== 'respondiendo' && answer !== 'respondida' &&
      answer !== 'respuesta_sin_confirmar' && answer !== 'rechazada') ||
    (noted !== undefined && typeof noted !== 'boolean' && noted !== 'reabrir') ||
    (closedAt !== undefined && (typeof closedAt !== 'number' || !Number.isFinite(closedAt))) ||
    (commentAt !== undefined && (typeof commentAt !== 'number' || !Number.isFinite(commentAt))) ||
    (commentEventId !== undefined && typeof commentEventId !== 'string') ||
    (commentState !== undefined && commentState !== 'enviando') ||
    (after !== undefined && typeof after !== 'string') ||
    (ownItem !== undefined && ownItem !== true)) {
    throw new TypeError('invalid sent mark')
  }
  const reasons: Reason[] = ['respondida', 'reemplazada', 'caida', 'conflicto', 'multilinea', 'largo', 'opcion_invalida', 'fallo_envio']
  const validReason = reasons.find(value => value === reason)
  if (reason !== undefined && !validReason) throw new TypeError('invalid sent reason')
  const tab = row.tab === undefined ? undefined : identifier(row.tab, /^term_/)
  const orchestrator = row.orchestrator === undefined ? undefined : string(row.orchestrator)
  const publication = row.publication === undefined ? undefined : record(row.publication)
  if (publication && !Array.isArray(publication.buttons)) throw new TypeError('invalid publication buttons')
  return { msgId, activation, project: string(row.project), at, trigger, state, item, choiceEventId, answer,
    ...(sentAt !== undefined && { sentAt }), ...(refused !== undefined && { refused: (refused as unknown[]).map(string) }),
    reason: validReason, noted, tab, orchestrator, closedAt, commentAt, commentEventId, commentState,
    ...(after !== undefined && { after }), ...(ownItem !== undefined && { ownItem }),
    ...(pendingClose !== undefined && { pendingClose }),
    ...(row.pending !== undefined && { pending: (row.pending as unknown[]).map(storedNotice) }),
    ...(continues !== undefined && { continues: identifier(continues, /^msg_/) }),
    ...(row.chats !== undefined && { chats: (row.chats as unknown[]).map(string) }),
    ...(row.extras !== undefined && { extras: row.extras as number[] }),
    chatId: row.chatId === undefined ? undefined : string(row.chatId),
    publication: publication && { ask: string(publication.ask), description: string(publication.description),
      ...(publication.title !== undefined && { title: string(publication.title) }),
      buttons: (publication.buttons as unknown[]).map(string) } }
}

function storedNotice(value: unknown): OwedNotice {
  const { request, item, subject, brief } = record(value)
  if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) throw new TypeError('invalid owed notice')
  return { request: string(request), item, subject: string(subject), brief: string(brief) }
}

const without = (mark: Sent, request: string): Sent => {
  const pending = mark.pending?.filter(notice => notice.request !== request)
  return { ...mark, pending: pending?.length ? pending : undefined }
}
const isStatusNotice = (notice: OwedNotice) =>
  notice.subject === 'Reabrir ítem' || notice.subject === 'Cerrar ítem'
const withoutItemStatus = (mark: Sent, item: number): Sent => {
  const pending = mark.pending?.filter(notice => !(notice.item === item && isStatusNotice(notice)))
  return { ...mark, pending: pending?.length ? pending : undefined }
}
// Both marks can hold the same notice if the worker stopped between saving one and dropping the other.
const withOwed = (mark: Sent, old: Sent): Sent => {
  const carried = old.pending?.filter(notice => !(notice.item === mark.item && isStatusNotice(notice))) ?? []
  if (!carried.length) return mark
  return { ...mark, pending: [...new Map([...carried, ...(mark.pending ?? [])].map(row => [row.request, row])).values()] }
}

// A retried question can end with an item per send; follow-ups have their own rules.
const retried = (mark: Sent) => mark.sentAt !== undefined && mark.after === undefined && !mark.ownItem && mark.continues === undefined
const sentChats = (mark: Sent) => mark.chats ?? (mark.chatId ? [mark.chatId] : [])

function storedChat(value: JsonValue | undefined): RelayChat | undefined {
  if (value == null) return undefined
  const { id, count } = record(value)
  if (typeof id !== 'string' || !id || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new TypeError('invalid Home mark')
  }
  return { id, count }
}

function storedRestart(value: JsonValue): RestartReason | undefined {
  if (value == null) return undefined
  if (value === 'first' || value === 'count' || value === 'manual') return value
  throw new TypeError('invalid Home restart mark')
}

function validSettings(settings: Source['settings']) {
  const name = settings.botName ?? 'Supervisor'
  if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f-\x9f]/.test(name)) {
    return undefined
  }
  return { name }
}

export function botRelay(orca: OrcaWorkerApi, own: Set<string>, answerQuestion: AnswerQuestion,
  readState: (project: string, msgId: string) => ReturnType<typeof readProjectState>,
  answered: ReadonlySet<string>, stateDir = defaultStateDir()) {
  let status: BotStatus = { pending: [], stale: [] }
  let statusActivation: string | undefined
  let verifiedHome: { activation: string; delivering: boolean | undefined } | undefined
  let lastChannel: ChannelStatus | undefined
  let poll = false
  const set = (key: string, value: JsonValue) =>
    orca.host.call('storage.set', { key, value })
  const remove = (key: string) => orca.host.call('storage.delete', { key })
  const get = async (key: string) => (await orca.host.call('storage.get', { key })).value

  async function request(input: unknown): Promise<{ refresh: boolean; retry?: string }> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new SourceError('validar control del bot', 'invalid_input', 'Los datos del bot no son válidos.')
    }
    const raw = input as Record<string, unknown>
    if (Object.keys(raw).some(key => key !== 'retry' && key !== 'newChat') ||
      (raw.newChat !== undefined && raw.newChat !== true)) {
      throw new SourceError('validar control del bot', 'invalid_input', 'Los datos del bot no son válidos.')
    }
    const retry = raw.retry === undefined ? undefined : identifier(raw.retry, /^msg_/)
    if (retry === undefined && raw.newChat !== true) return { refresh: false }
    const canal = await readChannels(stateDir)
    if (canal.kind === 'invalid') {
      throw new SourceError('leer canal', canal.errorCode, 'La elección de canal no es válida; elegí un canal con «usá X» en el chat del supervisor.')
    }
    if (!canal.activos.bot) {
      throw new SourceError('validar canal del bot', 'channel_not_bot', 'Solo podés hacer esto cuando el bot está prendido.')
    }
    if (raw.newChat) await set('bot:restart', 'manual')
    return { refresh: true, retry }
  }

  async function refresh(source: Source, id: string, retry?: string): Promise<number | undefined> {
    const now = Date.now()
    const marks = new Map<string, Sent>()
    const transient = new Map<string, BotStatus['pending'][number]>()
    const corruptSent = new Set<string>()
    const invalidStorage: string[] = []
    const skipped = new Set<string>()
    let operation = 'storage.get'
    let failure: ReturnType<typeof issue> | undefined
    let pauseIssue: ReturnType<typeof issue> | undefined
    let deadline: number | undefined
    let home: Awaited<ReturnType<typeof homeChat>>
    let homeFailure: ReturnType<typeof issue> | undefined
    let mailedThisPass = false
    let channelRead: Awaited<ReturnType<typeof readChannelStatus>> | undefined
    let loaded = false
    let activation: Activation | undefined
    let currentActivation: Activation | undefined
    let questions: Question[] = []
    poll ||= source.view.projects.some(project => project.questions.length > 0)
    const log = (event: string, data: Record<string, unknown>) => orca.log(JSON.stringify({ event, id, ...data }))
    const parseStored = <T>(key: string, parse: () => T): T | undefined => {
      try {
        return parse()
      } catch (cause) {
        if (!(cause instanceof TypeError)) throw cause
        invalidStorage.push(key)
        return undefined
      }
    }
    const pendingSend = (msgId: string) => transient.set(msgId, { msgId, state: 'envio_sin_confirmar' })
    const trackMail = async <T>(sending: Promise<T>): Promise<T> => {
      try {
        const result = await sending
        mailedThisPass = true
        return result
      } catch (cause) {
        if (!notDelivered(cause, issue(cause, ''))) mailedThisPass = true
        throw cause
      }
    }
    const drop = async (msgId: string) => {
      operation = 'storage.delete'
      await remove(prefix + msgId)
      marks.delete(msgId)
      transient.delete(msgId)
    }
    const save = async (mark: Sent) => {
      operation = 'storage.set'
      const { msgId, activation, project, at, trigger, state, chatId, item, publication, orchestrator, choiceEventId, answer,
        reason, noted, tab, closedAt, commentAt, commentEventId, commentState, sentAt, refused, after, continues, ownItem, pendingClose,
        pending, chats, extras } = mark
      await set(prefix + msgId, { msgId, activation, project, at, trigger, state,
        ...(chatId !== undefined && { chatId }), ...(item !== undefined && { item }),
        ...(publication !== undefined && { publication }),
        ...(orchestrator !== undefined && { orchestrator }),
        ...(choiceEventId !== undefined && { choiceEventId }), ...(answer !== undefined && { answer }),
        ...(reason !== undefined && { reason }), ...(noted !== undefined && { noted }),
        ...(tab !== undefined && { tab }), ...(closedAt !== undefined && { closedAt }),
        ...(commentAt !== undefined && { commentAt }), ...(commentEventId !== undefined && { commentEventId }),
        ...(commentState !== undefined && { commentState }),
        ...(after !== undefined && { after }), ...(continues !== undefined && { continues }),
        ...(ownItem !== undefined && { ownItem }), ...(pendingClose !== undefined && { pendingClose }),
        ...(sentAt !== undefined && { sentAt }), ...(refused !== undefined && { refused }),
        ...(pending !== undefined && { pending }), ...(chats !== undefined && { chats }),
        ...(extras !== undefined && { extras }) })
      marks.set(mark.msgId, mark)
      transient.delete(mark.msgId)
    }

    try {
      channelRead = await readChannelStatus(stateDir, now)
      lastChannel = channelRead.status
      activation = channelRead.channels.kind === 'ok' ? channelRead.channels.activos.bot : undefined
      currentActivation = activation
      operation = 'storage.keys'
      const { keys } = await orca.host.call('storage.keys', {})
      for (const key of keys.filter(key => key.startsWith(prefix))) {
        operation = 'storage.get'
        const value = await get(key)
        if (value !== null) {
          const mark = parseStored(key, () => storedMark(value, key))
          if (mark) marks.set(mark.msgId, mark)
          else {
            const msgId = key.slice(prefix.length)
            corruptSent.add(msgId)
            pendingSend(msgId)
          }
        }
      }
      loaded = true
      // Merge from the oldest mark forward so owed notices reach the live head and no dropped mark is saved again.
      while (true) {
        const next = [...marks.values()].find(mark => {
          const old = mark.item !== undefined && mark.continues ? marks.get(mark.continues) : undefined
          return old && !(old.item !== undefined && old.continues && marks.has(old.continues))
        })
        if (!next) break
        const old = marks.get(next.continues!)!
        const merged = old.pending ? withOwed(next, old) : next
        if (merged !== next) await save(merged)
        await drop(old.msgId)
      }
      operation = 'settings.get'
      const parsed = validSettings(source.settings)
      if (!parsed) throw new SourceError(operation, 'invalid_bot_settings', 'La configuración del bot no es válida.')
      const { name } = parsed
      const { workspaceId, view, unreadable } = source
      const projects = new Map(view.projects.filter(project => !unreadable.has(project.id)).map(project => [project.id, project]))
      const open = new Map<string, { question: Question; project: string; name: string }>()
      for (const project of projects.values()) {
        for (const question of project.questions) {
          if (question.free_text === undefined) open.set(question.msg_id, { question, project: project.id, name: project.name })
        }
      }
      questions = [...open.values()].map(row => row.question)
        .filter(question => !answered.has(question.msg_id) && !corruptSent.has(question.msg_id))
      poll = marks.size > 0 || questions.length > 0 || view.incomplete || unreadable.size > 0
      deadline = nextDeadline(questions, now)
      if (view.incomplete || unreadable.size) {
        if (activation && statusActivation === activation.id) {
          for (const row of status.pending) {
            if (row.state === 'retenida' && open.has(row.msgId) &&
              !answered.has(row.msgId) && !corruptSent.has(row.msgId) && !marks.has(row.msgId)) {
              transient.set(row.msgId, row)
            }
          }
        }
        failure = { operation: 'leer estado', code: 'project_read_incomplete' }
        return poll ? now + minute : undefined
      }
      for (const msgId of corruptSent) {
        if (!open.has(msgId)) await drop(msgId)
      }
      if (!workspaceId) {
        for (const mark of marks.values()) {
          if (!projects.has(mark.project)) {
            if (mark.closedAt !== undefined && now >= mark.closedAt + retention) await drop(mark.msgId)
            else if (mark.closedAt === undefined) await save({ ...mark, closedAt: now, commentAt: commentAtOnClose(mark, now) })
          } else if (open.has(mark.msgId) && mark.closedAt !== undefined && mark.commentAt === undefined) {
            await save({ ...mark, closedAt: undefined, ...(mark.reason === 'caida' && { reason: undefined }) })
          }
        }
        poll = marks.size > 0 || questions.length > 0
        return poll ? now + minute : undefined
      }
      const args = [orca, workspaceId, own, name] as const
      const sendOwed = (notice: OwedNotice) =>
        trackMail(sendToBotItem(...args, notice.subject, notice.brief, notice.item, notice.request))
      const possible = activation ? dueForward(questions, marks, [], activation) : []
      const retryRow = activation && retry && !answered.has(retry) ? open.get(retry) : undefined
      if (retryRow && activation && eligibleForActivation(retryRow.question, activation) && !possible.some(row => row.msgId === retry)) {
        possible.push({ msgId: retryRow.question.msg_id, trigger: 'canal' })
      }
      // A follow-up waits until the item shows its question before taking over from the old mark.
      const waitingForItem = (mark: Sent) =>
        mark.continues !== undefined && mark.item === undefined && !mark.ownItem &&
        mark.state === 'enviado' && now < mark.at + ITEM_WAIT
      const isGuardedClose = (notice: OwedNotice) =>
        notice.subject === 'Cerrar ítem' && notice.brief.includes('Solo si la descripción todavía dice «Mensaje original: ')
      const continuingCandidates = new Set(possible.flatMap(({ msgId }) => open.get(msgId)?.question.replaces ?? []))
      const followedWaiting = new Set([...marks.values()].filter(waitingForItem).map(next => next.continues!))
      const followedUnconfirmed = new Set([...marks.values()]
        .filter(next => next.continues !== undefined && !next.ownItem && next.item === undefined && !waitingForItem(next))
        .map(next => next.continues!))
      const obsoleteNotice = (mark: Sent, notice: OwedNotice) =>
        (notice.subject === 'Reabrir ítem' && !open.has(mark.msgId)) ||
        (notice.item === mark.item && isStatusNotice(notice) && (
          followedWaiting.has(mark.msgId) ||
          (followedUnconfirmed.has(mark.msgId) && !isGuardedClose(notice))
        ))
      // Notices cut before Orca confirmed them go out again first, under the same request id.
      for (const owed of [...marks.values()]) {
        let mark = owed
        const dropped = mark.pending?.filter(notice => obsoleteNotice(mark, notice)) ?? []
        if (dropped.length) {
          for (const notice of dropped) {
            log('bot.note', { msg_id: mark.msgId, reason: 'obsoleto', item: notice.item, outcome: 'skipped' })
          }
          const kept = mark.pending!.filter(notice => !obsoleteNotice(mark, notice))
          const resetNoted = mark.noted === true && dropped.some(notice => notice.item === mark.item && notice.subject === 'Cerrar ítem')
          await save(mark = { ...mark, ...(resetNoted && { noted: undefined }), pending: kept.length ? kept : undefined })
        }
        for (const notice of mark.pending ?? []) {
          if (notice.item === mark.item && isStatusNotice(notice) && continuingCandidates.has(mark.msgId)) break
          let noteFailure: ReturnType<typeof issue> | undefined
          try {
            await sendOwed(notice)
          } catch (cause) {
            noteFailure = issue(cause, 'avisar al ítem')
            failure ??= noteFailure
          }
          log('bot.note', { msg_id: mark.msgId, reason: 'repetir', item: notice.item,
            outcome: noteFailure ? 'error' : 'success', ...noteFailure })
          if (noteFailure) break
          await save(mark = without(mark, notice.request))
        }
      }
      // Saves the mark together with the notice it owes. `rejected` comes back if the notice surely did not go out.
      async function notify(next: Sent, item: number, note: ItemNote, rejected: Sent) {
        const notice: OwedNotice = { request: randomUUID(), item, ...noteMail(item, note) }
        const base = isStatusNotice(notice)
          ? next.pending?.filter(row => !(row.item === item && isStatusNotice(row)))
          : next.pending
        let mark: Sent = { ...next, pending: [...(base ?? []), notice] }
        await save(mark)
        let noteFailure: ReturnType<typeof issue> | undefined
        let undelivered = false
        try {
          await sendOwed(notice)
        } catch (cause) {
          noteFailure = issue(cause, 'avisar al ítem')
          failure ??= noteFailure
          undelivered = notDelivered(cause, noteFailure)
        }
        if (undelivered) await save(mark = rejected)
        else if (!noteFailure) await save(mark = without(mark, notice.request))
        return { mark, noteFailure, undelivered }
      }
      const showUnsent = () => {
        for (const { msgId } of possible) if (!marks.has(msgId) && !transient.has(msgId)) pendingSend(msgId)
      }

      async function readHome() {
        let found: Awaited<ReturnType<typeof homeChat>>
        try {
          found = await homeChat(...args)
          if (!found) throw new SourceError('orca bot chats', 'home_unavailable', 'No se encontró un Inicio abierto para el bot.')
        } catch (cause) {
          if (activation) verifiedHome = { activation: activation.id, delivering: cause instanceof SourceError && cause.code === 'home_unavailable' ? false : undefined }
          homeFailure = issue(cause, 'orca bot chats')
          if (lastChannel?.kind === 'bot') lastChannel = { kind: 'bot', delivering: false }
          return undefined
        }
        if (activation) verifiedHome = { activation: activation.id, delivering: true }
        return found
      }
      if (possible.length || (activation && activation.id !== legacyId)) {
        home = await readHome()
        if (!home && possible.length) {
          failure = homeFailure
          for (const { msgId } of possible) pendingSend(msgId)
        }
      }
      async function readItems(options: Parameters<typeof readBotItems>[4]) {
        try {
          return await readBotItems(...args, options)
        } catch (cause) {
          failure ??= issue(cause, options.numbers ? 'orca bot item show' : 'orca bot item list')
          return undefined
        }
      }

      const global = home && possible.length ? await readItems({}) : undefined
      if (!global) showUnsent()
      const stored = [...marks.values()]
      const numbers = new Set<number>()
      const lists = new Map<string, BotItem[] | undefined>()
      // With the bot channel off, reread open questions and items watched for comments; if the bot is paused, reread only the watched ones.
      const isWatched = (mark: Sent) => mark.commentAt !== undefined || mark.answer === 'respondida'
      if (!activation) {
        const reread = stored.filter(mark => mark.item !== undefined || mark.chatId)
        for (const mark of reread) if (!open.has(mark.msgId) && !isWatched(mark)) skipped.add(mark.msgId)
        const live = reread.filter(mark => open.has(mark.msgId))
        if (live.length) {
          try {
            if (await botPaused(...args)) for (const mark of live) if (mark.commentAt === undefined) skipped.add(mark.msgId)
          } catch (cause) {
            // Reading anyway is the safe fallback: a stale view of an answered item is worse than an extra read.
            pauseIssue = issue(cause, 'orca bot list')
          }
        }
      }
      const publicationOf = (mark: Sent) => {
        const row = open.get(mark.msgId)
        return mark.publication ?? (row && legacyPublication(row.question, row.name))
      }
      const used = new Set(stored.flatMap(mark => mark.item ?? []))
      const unreadMarks = new Set<string>()
      const unchangedComments = new Set<string>()
      const expiredWatches = new Set<string>()
      const replaced = new Set(possible.flatMap(({ msgId }) => open.get(msgId)?.question.replaces ?? []))
      for (const mark of stored) {
        if (skipped.has(mark.msgId)) continue
        const watchOnly = mark.commentAt !== undefined && mark.closedAt !== undefined && mark.item !== undefined && !open.has(mark.msgId) && !hasPendingNotice(mark)
        if (watchOnly && (!projects.has(mark.project) || mark.commentState !== 'enviando') && now >= mark.commentAt! + commentRetention) {
          expiredWatches.add(mark.msgId)
          continue
        }
        // A follow-up may take this item over, which needs its history.
        if (watchOnly && !replaced.has(mark.msgId) && mark.commentEventId !== undefined && mark.commentState !== 'enviando') {
          const listKey = mark.chatId ?? ''
          if (!lists.has(listKey)) {
            lists.set(listKey, (await readItems({ all: true, ...(mark.chatId && { chatId: mark.chatId }) }))?.items)
          }
          const listedChat = lists.get(listKey)
          if (!listedChat) {
            unreadMarks.add(mark.msgId)
            continue
          }
          const listed = listedChat.find(item => item.number === mark.item)
          if (listed && listed.lastEventId !== undefined && listed.lastEventId === mark.commentEventId) {
            unchangedComments.add(mark.msgId)
            continue
          }
        }
        if (mark.item !== undefined) numbers.add(mark.item)
        if (open.has(mark.msgId) && retried(mark)) {
          for (const chatId of sentChats(mark)) {
            if (!lists.has(chatId)) lists.set(chatId, (await readItems({ all: true, chatId }))?.items)
            for (const item of lists.get(chatId) ?? []) if (linkedItem(mark.msgId, [item])) numbers.add(item.number)
          }
        }
        if (!mark.chatId || (mark.item !== undefined && mark.msgId !== retry)) continue
        if (!lists.has(mark.chatId)) lists.set(mark.chatId, (await readItems({ all: true, chatId: mark.chatId }))?.items)
        const brief = publicationOf(mark)
        for (const item of lists.get(mark.chatId) ?? []) {
          if (canAnswer(item, mark) ||
            (mark.item === undefined && brief && !used.has(item.number) && mayBelong(item, mark, brief))) numbers.add(item.number)
        }
      }
      const items: BotItem[] = []
      const missingItems = new Set<number>()
      const failedItems = new Set<number>()
      for (const number of numbers) {
        const detail = await readItems({ numbers: [number] })
        if (!detail) failedItems.add(number)
        else {
          items.push(...detail.items)
          for (const missing of detail.missing) missingItems.add(missing)
        }
      }
      const awaiting = new Set<string>()
      // One save per mark before the notice goes out; an undelivered notice leaves the answer unannounced.
      async function refuse(asked: Sent[], item: number, eventId: string, code: 'item_ambiguo' | 'item_cortado') {
        const unannounced = asked.filter(mark => !mark.refused?.includes(eventId))
          .map(mark => ({ ...mark, refused: [...(mark.refused ?? []), eventId] }))
        // The notice goes with the last write: a stop before it announces again, with nothing owed yet.
        const carrier = unannounced.pop() ?? asked.at(-1)!
        for (const mark of unannounced) await save(mark)
        const [first = UNNAMED, ...others] = asked.map(mark =>
          open.get(mark.msgId)?.question.orchestrator ?? mark.orchestrator ?? UNNAMED)
        const { noteFailure, undelivered } = await notify(carrier, item,
          { action: 'avisar', text: noteText(code, first, ...others) }, asked.find(mark => mark.msgId === carrier.msgId)!)
        if (undelivered) {
          for (const mark of asked) if (mark.msgId !== carrier.msgId) await save(mark)
        }
        for (const mark of asked) log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code, ...noteFailure })
      }

      // An item without a message line answers only when one question and one item can be paired.
      const waiting = stored.filter(mark => mark.item === undefined && mark.after === undefined && mark.chatId && publicationOf(mark) &&
        ![...items, ...(lists.get(mark.chatId) ?? [])].some(item => canAnswer(item, mark)))
      const unreadChats = new Set([...lists.values()].flatMap(list =>
        list?.filter(item => failedItems.has(item.number)).map(item => item.chatId) ?? []))
      const possibleMarks = new Map<BotItem, Sent[]>()
      for (const item of items) {
        if (used.has(item.number)) continue
        const asked = waiting.filter(mark => !unreadChats.has(mark.chatId!) && couldBelong(item, mark, publicationOf(mark)!))
        if (asked.length) possibleMarks.set(item, asked)
      }
      const paired = new Map<string, BotItem>()
      for (const [item, asked] of possibleMarks) {
        const [only] = asked
        if (only && asked.length === 1 && [...possibleMarks.values()].filter(rows => rows.includes(only)).length === 1) {
          paired.set(only.msgId, item)
          continue
        }
        const answer = ownerEvent(item)
        if (answer && asked.some(mark => open.has(mark.msgId)) &&
          !asked.every(mark => marks.get(mark.msgId)?.refused?.includes(answer.id))) {
          await refuse(asked.map(mark => marks.get(mark.msgId)!), item.number, answer.id, 'item_ambiguo')
        }
      }

      async function closePrevious(mark: Sent): Promise<Sent> {
        if (mark.pendingClose === undefined) return mark
        // Unlike other notices, retry even after an uncertain send: a duplicate comment beats two items asking the same question.
        let closeFailure: ReturnType<typeof issue> | undefined
        try {
          await trackMail(noteBotItem(...args, mark.pendingClose, {
            action: 'cerrar', text: 'Esta pregunta pasa a otro ítem.'
          }))
        } catch (cause) {
          closeFailure = issue(cause, 'cerrar el ítem anterior')
          failure ??= closeFailure
        }
        log('bot.note', { msg_id: mark.msgId, reason: 'reintento', action: 'cerrar',
          outcome: closeFailure ? 'error' : 'success', ...closeFailure })
        return closeFailure ? mark : { ...mark, pendingClose: undefined }
      }

      const failedComments = new Set<string>()
      // The item a follow-up carries on: that of the newest question it replaces, as far as it can still be trusted.
      function continuable(row: { question: Question; project: string }) {
        const id = row.question.replaces?.findLast(id => marks.get(id)?.project === row.project)
        const old = id === undefined ? undefined : marks.get(id)
        if (!old?.publication || open.has(old.msgId) || old.commentState === 'enviando' || failedComments.has(old.msgId) || hasPendingNotice(old)) return
        if ([...marks.values()].some(next => next.continues === old.msgId && !next.ownItem)) return
        const item = items.find(found => found.number === old.item)
        if (!item || item.status === 'canceled' || !canAnswer(item, old)) return
        const round = roundOf(item, old.after)
        const last = item.events.at(-1)?.id
        if (last === undefined || !matchesPublication(round, old.publication)) return
        return { old, publication: old.publication, item, round, last }
      }
      // Their items stay open: closing them as replaced would only be undone by the follow-up.
      const isContinuing = (msgId: string) =>
        [...marks.values()].some(next => next.continues === msgId && waitingForItem(next)) ||
        possible.some(entry => {
          const row = marks.has(entry.msgId) ? undefined : open.get(entry.msgId)
          return row && continuable(row)?.old.msgId === msgId
        })
      // Process follow-up marks before the old marks they continue so takeover runs cleanly in one pass.
      const ordered = [...stored].sort((a, b) => Number(b.continues !== undefined) - Number(a.continues !== undefined))

      for (const initial of ordered) {
        if (!marks.has(initial.msgId)) continue
        let mark = marks.get(initial.msgId)!
        if (mark.pendingClose !== undefined) {
          const updated = await closePrevious(mark)
          if (updated !== mark) await save(mark = updated)
        }
        const gone = !projects.has(mark.project)
        const row = open.get(mark.msgId)
        let chatItems = mark.chatId ? lists.get(mark.chatId) : undefined
        if (skipped.has(mark.msgId)) {
          // Never read this cycle: only the closing bookkeeping runs, the delivery state stays as it was.
          if (!row) {
            const closedAt = mark.closedAt ?? now
            if (now >= closedAt + retention) await drop(mark.msgId)
            else if (closedAt !== mark.closedAt) await save({ ...mark, closedAt })
          }
          continue
        }
        if (expiredWatches.has(mark.msgId)) {
          await drop(mark.msgId)
          continue
        }
        if (unchangedComments.has(mark.msgId) || (mark.commentAt !== undefined && unreadMarks.has(mark.msgId))) {
          continue
        }
        const itemUnread = (mark.item !== undefined && failedItems.has(mark.item)) ||
          (mark.item === undefined && mark.chatId && !chatItems) ||
          Boolean(chatItems?.some(item => failedItems.has(item.number) && canAnswer(item, mark)))
        if (!gone && itemUnread) {
          unreadMarks.add(mark.msgId)
          if (mark.state === 'enviado' && now < mark.at + ITEM_WAIT) awaiting.add(mark.msgId)
          continue
        }
        if (gone && itemUnread) {
          const closedAt = mark.closedAt ?? now
          if (now >= closedAt + retention) await drop(mark.msgId)
          else {
            if (closedAt !== mark.closedAt) await save({ ...mark, closedAt, commentAt: commentAtOnClose(mark, now) })
            if (mark.state === 'enviado' && now < mark.at + ITEM_WAIT) awaiting.add(mark.msgId)
          }
          continue
        }
        const publication = mark.publication ?? (row && legacyPublication(row.question, row.name))
        // Of the items a retried question left, an answer in any counts; the others close, saying where it went on.
        const extraItems = new Set<number>()
        if (row && !gone && retried(mark)) {
          const chats = sentChats(mark)
          const twins = items.filter(item => chats.includes(item.chatId) && linkedItem(mark.msgId, [item]))
          const live = twins.filter(item => item.status !== 'canceled')
          const current = twins.find(item => item.number === mark.item)
          const settled = mark.answer === 'respondida' || mark.answer === 'respondiendo' || mark.answer === 'respuesta_sin_confirmar'
          const unhandled = (twin: BotItem) => {
            const event = ownerEvent(twin)
            return !!event && event.id !== mark.choiceEventId && !mark.refused?.includes(event.id)
          }
          const answeredTwin = settled ? undefined
            : mark.answer === 'rechazada'
              ? (current && unhandled(current) ? current : twins.find(unhandled))
              : current && ownerEvent(current) ? current : twins.find(ownerEvent)
          const chosen = answeredTwin ?? (current && current.status !== 'canceled' ? current : undefined) ??
            linkedItem(mark.msgId, live, mark.chatId, publication) ?? (current ? live[0] : undefined)
          if (chosen) {
            if (chosen.number !== mark.item || chosen.chatId !== mark.chatId) {
              // What was tracked about the other item does not apply to this one.
              const rejectedChoice = mark.answer === 'rechazada' && mark.choiceEventId !== undefined
                ? [...new Set([...(mark.refused ?? []), mark.choiceEventId])] : undefined
              await save(mark = { ...mark, chatId: chosen.chatId, item: chosen.number,
                ...(mark.item !== undefined && {
                  noted: undefined, commentAt: undefined, commentEventId: undefined, commentState: undefined,
                  ...(mark.answer === 'rechazada' && { answer: undefined, reason: undefined, choiceEventId: undefined,
                    ...(rejectedChoice && { refused: rejectedChoice }) })
                }) })
              chatItems = lists.get(chosen.chatId)
            }
            for (const extra of twins) {
              if (extra.number === chosen.number) continue
              extraItems.add(extra.number)
              if (mark.extras?.includes(extra.number) || (isClosed(extra) && !ownerEvent(extra))) continue
              const sent = await notify({ ...mark, extras: [...(mark.extras ?? []), extra.number] }, extra.number,
                { action: 'cerrar', text: `Esta pregunta sigue en el ítem ${chosen.number}.`, msgId: mark.msgId }, mark)
              mark = sent.mark
              log('bot.note', { msg_id: mark.msgId, reason: 'duplicado', action: 'cerrar', item: extra.number,
                outcome: sent.noteFailure ? 'error' : 'success', ...sent.noteFailure })
            }
          }
        }
        // Everything this mark reads of an item: a follow-up sees only its own round.
        const seen = items.filter(item => !extraItems.has(item.number)).flatMap(item => mark.ownItem && madeForAnother(item, mark.msgId) ? [] : [roundOf(item, mark.after)])
        const candidates = seen.filter(item => canAnswer(item, mark) &&
          (item.number === mark.item || chatItems?.some(candidate => candidate.number === item.number)))
        const item = linkedItem(mark.msgId, candidates, mark.chatId, publication) ?? paired.get(mark.msgId) ??
          // Its linked item may have asked again: found but not linked, so the owner gets a note.
          seen.find(row => row.number === mark.item && publication && (couldBelong(row, mark, publication) ||
            (mark.answer !== 'respondida' && row.chatId === mark.chatId && !namesMessage(itemText(row)))))
        const shown = mark.item === undefined ? undefined : seen.find(row => row.number === mark.item)
        if (shown && !canAnswer(shown, mark) && linkedItem(mark.msgId, [shown])) {
          transient.set(mark.msgId, { msgId: mark.msgId, state: 'sin_chat' })
        }
        const ownedElsewhere = item && stored.some(other =>
          other.msgId !== mark.msgId &&
          other.msgId !== mark.continues &&
          marks.get(other.msgId)?.item === item.number)
        const linked = !ownedElsewhere && !!item && !!publication && matchesPublication(item, publication)
        if (!gone && row && !mark.pending && mark.commentAt !== undefined && mark.closedAt !== undefined &&
          (!item || item.status === 'done')) {
          await drop(mark.msgId)
          continue
        }
        const closed = !row
        let orchestrator = row?.question.orchestrator ?? mark.orchestrator ?? UNNAMED
        let closedStateRead = false
        let closedTerminal: string | undefined
        let reason: Reason | undefined
        let state = mark.state
        let answer = mark.answer
        let closedAt = mark.closedAt
        const provisionalReason = !answer && mark.reason === 'opcion_invalida'
        if (answer === 'respondiendo' && answered.has(mark.msgId)) answer = 'respondida'
        if (gone) {
          closedAt ??= now
          if (now >= closedAt + retention) reason = 'caida'
        } else if (closed && (closedAt === undefined || answer === 'respondiendo' || provisionalReason ||
          (!mark.reason && answer !== 'respondida'))) {
          operation = 'leer estado'
          const latest = await readState(mark.project, mark.msgId)
          closedStateRead = true
          // A newer report can have reopened the question while this cycle was reading items.
          const current = latest.report.questions.find(question => question.msg_id === mark.msgId)
          if (current && current.free_text === undefined) continue
          const conflict = latest.report.conflicts.find(question => question.msg_id === mark.msgId)
          closedTerminal = stateTerminal(latest, current, conflict)
          orchestrator = current?.orchestrator ?? conflict?.orchestrator ?? mark.orchestrator ?? UNNAMED
          const closure = current?.free_text !== undefined ? 'answered' : conflict ? 'conflict' : latest.closedQuestion?.reason
          if (answer === 'respondiendo') {
            const pub = publication ?? (current && legacyPublication(current, projects.get(mark.project)?.name ?? mark.project))
            const chosen = item && pub && current?.free_text !== undefined && mark.choiceEventId
              ? ownerChoice(item, current, pub, undefined) : undefined
            const confirmed = closure === 'answered' && (current?.free_text === undefined ||
              (!!chosen && 'body' in chosen && chosen.eventId === mark.choiceEventId && chosen.body === current.free_text))
            answer = confirmed ? 'respondida' : 'respuesta_sin_confirmar'
          }
          reason = statusReason(closure)
          if (closedAt === undefined || !mark.reason || provisionalReason) closedAt = now
        } else if (!closed) {
          closedAt = undefined
          if (answer === 'respondiendo') answer = 'respuesta_sin_confirmar'
        }

        if (linked) state = 'enviado'
        else if (state === 'enviando' || (mark.item !== undefined && missingItems.has(mark.item)) ||
          (state === 'enviado' && now >= mark.at + ITEM_WAIT)) state = 'envio_sin_confirmar'
        const clearReason = (linked && provisionalReason) || (!gone && !closed && mark.reason === 'caida')
        const nextReason = (answer !== 'respondida' ? reason : undefined) ?? (clearReason ? undefined : mark.reason)
        const lostItem = row && mark.answer !== 'respondida' && mark.item !== undefined && (missingItems.has(mark.item) ||
          (!!shown && namesMessage(itemText(shown)) && !linkedItem(mark.msgId, [shown])))
        const nextItem = linked ? item.number : (item && row && publication) || lostItem ? undefined : mark.item
        const nextOrchestrator = row && !mark.orchestrator ? row.question.orchestrator : mark.orchestrator
        // An item the owner canceled stays watched: dropping its comment marks would resend and republish.
        const unwatch = !gone && !closed && mark.commentAt !== undefined && mark.closedAt !== undefined &&
          item?.status !== 'canceled'
        const nextCommentAt = unwatch ? undefined : closed ? commentAtOnClose(mark, now) : mark.commentAt
        // Recomputing a cursor that started at the beginning would pass those comments again.
        const nextCommentEventId = unwatch && item && commentBaseline(items.find(found => found.number === item.number)!) !== ''
          ? undefined : mark.commentEventId
        const nextNoted = (linked && mark.item !== nextItem) || unwatch ? undefined : mark.noted
        const oldMark = linked && mark.continues ? marks.get(mark.continues) : undefined
        const nextCommentState = oldMark?.commentState ?? (unwatch ? undefined : mark.commentState)
        const mergedCommentEventId = oldMark && oldMark.commentEventId !== undefined ? oldMark.commentEventId : nextCommentEventId
        const mergedRefused = oldMark?.refused?.length
          ? [...new Set([...(mark.refused ?? []), ...oldMark.refused])]
          : mark.refused
        if (nextItem !== mark.item || state !== mark.state || answer !== mark.answer ||
          closedAt !== mark.closedAt || nextReason !== mark.reason || nextOrchestrator !== mark.orchestrator ||
          mergedCommentEventId !== mark.commentEventId ||
          nextCommentAt !== mark.commentAt || nextCommentState !== mark.commentState || nextNoted !== mark.noted ||
          mergedRefused !== mark.refused || oldMark) {
          mark = { ...(oldMark ? withOwed(mark, oldMark) : mark), state, answer, closedAt, reason: nextReason, item: nextItem, orchestrator: nextOrchestrator,
            commentAt: nextCommentAt, commentEventId: mergedCommentEventId, commentState: nextCommentState, noted: nextNoted,
            ...(mergedRefused !== undefined && { refused: mergedRefused }) }
          await save(mark)
          if (oldMark) await drop(oldMark.msgId)
        }

        const history = item && items.find(found => found.number === item.number)
        const continuingNow = isContinuing(mark.msgId)
        // Republishing a rejected answer adds another ask to this same round.
        const earlierAsks = new Set<string>()
        if (history && mark.after !== undefined) {
          const boundary = history.events.findIndex(event => event.id === mark.after)
          for (const event of history.events.slice(0, boundary + 1)) {
            if (event.ask) earlierAsks.add(event.id)
          }
        }
        const staleAnswers = item?.events.filter(event =>
          event.actor === 'owner' && event.answers !== undefined && earlierAsks.has(event.answers)) ?? []
        if (item && linked && mark.after !== undefined && !closed && !gone) {
          for (const stale of staleAnswers) {
            if (mark.refused?.includes(stale.id)) continue
            const sent = await notify({ ...mark, refused: [...(mark.refused ?? []), stale.id] }, item.number,
              { action: 'avisar', text: noteText('respuesta_anterior', orchestrator) }, mark)
            mark = sent.mark
            const { noteFailure } = sent
            log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code: 'reemplazada', ...noteFailure })
          }
        }
        const choice = item && row && publication ? ownerChoice(item, row.question, publication, mark.choiceEventId) : undefined
        const chosen = choice?.eventId
        let note: Reason | 'sin_confirmar' | 'item_distinto' | undefined
        let newlyRejected = false
        const expired = closedAt !== undefined && now >= closedAt + retention
        if (gone) {
          if (item && expired && ((linked && !isClosed(item)) || mark.noted === 'reabrir')) note = reason
        } else if (item && closed && (mark.noted === 'reabrir' || (linked && !expired)) &&
          mark.answer !== 'respondida' && mark.answer !== 'respuesta_sin_confirmar') {
          const owner = ownerEvent(item)
          const closureReason = reason ?? mark.reason
          if (continuingNow) {
            // While waiting for the follow-up to appear, announce an answer without closing the item.
            if (linked && owner && !mark.refused?.includes(owner.id)) {
              const sent = await notify({ ...mark, refused: [...(mark.refused ?? []), owner.id] }, item.number,
                { action: 'avisar', text: noteText('nueva_pendiente', orchestrator) }, mark)
              mark = sent.mark
              const { noteFailure } = sent
              log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code: 'reemplazada', ...noteFailure })
            }
          } else {
            if (linked && owner && !mark.choiceEventId && closureReason) {
              await save(mark = { ...mark, choiceEventId: owner.id, answer: 'rechazada', reason: closureReason })
              log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code: closureReason })
              newlyRejected = true
            }
            if (newlyRejected || !isClosed(item) || mark.answer === 'rechazada' || mark.noted === 'reabrir') note = closureReason
          }
        } else if (item && linked && !closed && mark.answer === 'rechazada') {
          note = mark.reason
        }
        const canChoose = !mark.answer || mark.answer === 'rechazada'
        if (chosen && mark.refused?.includes(chosen)) {
          // Already announced as not applied: it stays unapplied.
        } else if (chosen && !linked && canChoose && item && publication && !ownedElsewhere &&
          sameButtons(item, publication) && matchesItem(item, publication) && cutShort(item, publication)) {
          await refuse([mark], item.number, chosen, 'item_cortado')
          mark = marks.get(mark.msgId)!
        } else if (chosen && !linked && canChoose && item && publication) {
          // A mismatched item cannot consume the event or prevent discovery of the real item.
          if (mark.reason !== 'opcion_invalida') {
            await save(mark = { ...mark, reason: 'opcion_invalida' })
            log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code: 'opcion_invalida' })
          }
          if (!ownedElsewhere) note = matchesItem(item, publication) ? 'opcion_invalida' : 'item_distinto'
        } else if (chosen && linked && canChoose && choice && 'rejected' in choice && choice.rejected !== 'sin_eleccion') {
          await save(mark = { ...mark, choiceEventId: chosen, answer: 'rechazada', reason: choice.rejected, noted: undefined })
          log('bot.answer', { msg_id: mark.msgId, outcome: 'rejected', code: choice.rejected })
          note = choice.rejected
        } else if (chosen && linked && canChoose && choice && 'body' in choice) {
          const previous = mark
          note = undefined
          await save(mark = { ...mark, choiceEventId: chosen, answer: 'respondiendo', reason: undefined, noted: undefined })
          let result: AnswerResult | undefined
          try {
            result = await answerQuestion(mark.project, mark.msgId, 'reply', choice.body, 'bot')
          } catch (cause) {
            const error = issue(cause, 'orca orchestration reply')
            if (cause instanceof Error && 'answerAttempted' in cause && cause.answerAttempted === false) {
              // Preflight could not establish that the project was readable; the reply was never attempted.
              await save(mark = previous)
              failure ??= error
              return now + minute
            } else if (['tab_gone_without_run', 'question_closed'].includes(error.code) || notDelivered(cause, error)) {
              note = 'fallo_envio'
              await save(mark = { ...mark, answer: 'rechazada', reason: note })
            } else {
              await save(mark = { ...mark, answer: 'respuesta_sin_confirmar' })
            }
          }
          if (result && 'busy' in result) await save(mark = previous)
          else if (result && 'ok' in result) await save(mark = { ...mark, answer: 'respondida' })
          else if (result && 'closed' in result) {
            note = statusReason(result.closed)
            await save(mark = { ...mark, answer: 'rechazada', reason: note })
          }
        }
        if (item && linked && mark.answer === 'respuesta_sin_confirmar') note = 'sin_confirmar'
        const reopenClosedByBot = !note && !closed && !gone && !!item && linked && mark.after !== undefined &&
          staleAnswers.length > 0 && !ownerEvent(item) && item.status === 'done' && !mark.noted &&
          history?.events.findLast(event => event.kind === 'status')?.actor === 'bot'
        const reopen = row && publication && (reopenClosedByBot || note === 'largo' || note === 'multilinea' || note === 'opcion_invalida' ||
          note === 'item_distinto' || note === 'fallo_envio')
        if ((note || reopenClosedByBot) && item && !ownedElsewhere && (!mark.noted || (mark.noted === 'reabrir' && !reopen))) {
          const text = reopenClosedByBot ? 'Esta pregunta sigue abierta: tu respuesta anterior no la contestó.' : noteText(note!, orchestrator)
          const guardMsg = [...marks.values()].some(next =>
            next.continues === mark.msgId && !next.ownItem && next.item === undefined)
          const notice: ItemNote = reopen
            ? { action: 'reabrir', text, publication: publication!, recommended: row!.question.recommended }
            : note === 'sin_confirmar' ? { action: 'avisar', text }
              : { action: 'cerrar', text, ...(guardMsg && { msgId: mark.msgId }) }
          // Only an explicit rejection or a failure before opening a terminal proves the handoff did not go out.
          const sent = await notify({ ...mark, noted: reopen ? 'reabrir' : true }, item.number, notice, mark)
          mark = sent.mark
          const { noteFailure } = sent
          log('bot.note', { msg_id: mark.msgId, reason: reopenClosedByBot ? 'reabrir_bot' : note, action: notice.action,
            outcome: noteFailure ? 'error' : 'success', ...noteFailure })
        }
        if (activation && row && !gone && item && linked && item.status === 'needs_you' && !ownerEvent(item) &&
          row.question.terminal !== null && row.question.terminal !== mark.tab) {
          const clock = new Date(now)
          const title = mark.tab === undefined ? 'Ir a la pestaña'
            : `Ir a la pestaña nueva · ${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`
          await save(mark = { ...mark, tab: row.question.terminal })
          let link: string | undefined
          let linkFailure: ReturnType<typeof issue> | undefined
          try {
            link = await tabDispatch(...args, row.question.terminal, title)
          } catch (cause) {
            linkFailure = issue(cause, 'enlazar pestaña')
          }
          if (link !== undefined) {
            try {
              await trackMail(linkBotItem(...args, item.number, link))
            } catch (cause) {
              linkFailure = issue(cause, 'enlazar pestaña')
            }
          }
          log('bot.link', { msg_id: mark.msgId, outcome: linkFailure ? 'error' : 'success', ...linkFailure })
        }
        // Comments are looked up in the whole history: some were written before this round.
        // The owner can close the item without answering while its question stays open.
        const watchingComments = !gone && !ownedElsewhere && !!item && linked && isClosed(item) && !hasPendingNotice(mark) &&
          (closed ? mark.noted !== 'reabrir' : !ownerEvent(item) && !reopenClosedByBot &&
            // Without a comment there is nothing to watch: canceling alone leaves the mark as it was.
            (mark.commentAt !== undefined || ownerComments(history!, mark.commentEventId ?? commentBaseline(history!)).length > 0))
        if (watchingComments) {
          let commentAsker = orchestrator === UNNAMED ? (mark.orchestrator ?? descriptionAsker(itemText(item)) ?? orchestrator) : orchestrator
          if (mark.commentAt === undefined) {
            if (mark.closedAt !== undefined && now >= mark.closedAt + retention) {
              await drop(mark.msgId)
              continue
            }
            const baseline = mark.commentEventId ?? commentBaseline(history!) ?? ''
            await save(mark = { ...mark, commentAt: now, commentEventId: baseline })
          }
          if (mark.commentState === 'enviando') {
            const sent = await notify({ ...mark, commentState: undefined }, item.number,
              { action: 'avisar', text: noteText('comentario_sin_confirmar', commentAsker) }, mark)
            mark = sent.mark
            const { noteFailure } = sent
            log('bot.comment', { msg_id: mark.msgId, event_id: mark.commentEventId, outcome: 'error',
              code: 'sin_confirmar', ...(noteFailure && { notice_operation: noteFailure.operation, notice_code: noteFailure.code }) })
          }
          const pendingComments = mark.commentState === 'enviando' ? [] : ownerComments(history!, mark.commentEventId)
          let commentAborted = false
          if (pendingComments.length) {
            if (!closedStateRead) {
              operation = 'leer estado'
              try {
                const latest = await readState(mark.project, mark.msgId)
                const current = latest.report.questions.find(question => question.msg_id === mark.msgId)
                const conflict = latest.report.conflicts.find(question => question.msg_id === mark.msgId)
                closedTerminal = stateTerminal(latest, current, conflict)
                const found = current?.orchestrator ?? conflict?.orchestrator
                if (found) {
                  orchestrator = found
                  commentAsker = found
                }
                closedStateRead = true
              } catch (cause) {
                failure ??= issue(cause, 'leer estado')
                commentAborted = true
                failedComments.add(mark.msgId)
              }
            }
            if (!commentAborted) {
              for (const comment of pendingComments) {
                const previousCommentEventId = mark.commentEventId
                const images = comment.images ?? []
                const rawText = comment.rawText ?? ''
                let sendFailure: ReturnType<typeof issue> | undefined
                let sendCause: unknown
                if (closedTerminal) {
                  await save(mark = { ...mark, commentEventId: comment.id, commentState: 'enviando' })
                  try {
                    await sendCommentToTerminal(...args, closedTerminal, mark.msgId, commentBody(item.number, rawText, images))
                  } catch (cause) {
                    sendCause = cause
                    sendFailure = issue(cause, 'orca orchestration send')
                    failure ??= sendFailure
                  }
                  if (!sendFailure) {
                    await save(mark = { ...mark, commentState: undefined })
                    log('bot.comment', { msg_id: mark.msgId, event_id: comment.id, images: images.length, outcome: 'success' })
                    continue
                  }
                  if (sendFailure.code !== 'orca_command_failed' && notDelivered(sendCause, sendFailure)) {
                    await save(mark = { ...mark, commentEventId: previousCommentEventId, commentState: undefined })
                    failedComments.add(mark.msgId)
                    log('bot.comment', { msg_id: mark.msgId, event_id: comment.id, images: images.length,
                      outcome: 'error', ...sendFailure })
                    commentAborted = true
                    break
                  }
                }
                failedComments.add(mark.msgId)
                const unconfirmed = !!sendFailure && !notDelivered(sendCause, sendFailure)
                const noticeReason = unconfirmed ? 'comentario_sin_confirmar'
                  : sendFailure ? 'comentario_rechazado' : 'comentario_sin_pestana'
                // If the notice surely did not go out: an unconfirmed comment stays 'enviando' and the next cycle
                // repeats only the notice; any other comment is tried again.
                const sent = await notify({ ...mark, commentEventId: comment.id, commentState: undefined }, item.number,
                  { action: 'avisar', text: noteText(noticeReason, commentAsker) },
                  { ...mark, commentEventId: unconfirmed ? comment.id : previousCommentEventId,
                    commentState: unconfirmed ? 'enviando' : undefined })
                mark = sent.mark
                commentAborted = sent.undelivered
                const { noteFailure } = sent
                log('bot.comment', { msg_id: mark.msgId, event_id: comment.id, images: images.length,
                  outcome: 'error', ...(sendFailure ?? { code: 'sin_pestana' }),
                  ...(noteFailure && { notice_operation: noteFailure.operation, notice_code: noteFailure.code }) })
                if (commentAborted) break
              }
            }
          }
          if (!commentAborted && mark.commentState === undefined) {
            const lastSeen = history!.events.at(-1)?.id
            if (lastSeen && lastSeen !== mark.commentEventId) {
              await save(mark = { ...mark, commentEventId: lastSeen })
            }
          }
        }
        const watchActive = mark.commentAt !== undefined && !(mark.item !== undefined && missingItems.has(mark.item))
        const watchExpired = watchActive && closed && (gone || mark.commentState !== 'enviando') && now >= mark.commentAt! + commentRetention
        const retryNotice = hasPendingNotice(mark) && !!item && linked && isClosed(item) && !expired
        const finished = (item && linked && isClosed(item)) || (mark.item !== undefined && missingItems.has(mark.item))
        if (!continuingNow && (watchExpired || (!watchActive && !retryNotice && (mark.noted !== 'reabrir' || !item) && (expired || (!mark.pending && !gone && closed && closedAt !== undefined && finished))))) {
          await drop(mark.msgId)
          if (newlyRejected && mark.activation === activation?.id) for (const row of pendingMark(mark)) transient.set(row.msgId, row)
        } else if (!linked && state === 'enviado' && now < mark.at + ITEM_WAIT) {
          awaiting.add(mark.msgId)
        }
      }

      if (activation && home && global && possible.length) {
        operation = 'storage.get'
        const chatValue = await get('bot:chat')
        const restartValue = await get('bot:restart')
        const beforeRouting = invalidStorage.length
        let chat = parseStored('bot:chat', () => storedChat(chatValue))
        let restart = parseStored('bot:restart', () => storedRestart(restartValue))
        if (invalidStorage.length > beforeRouting) showUnsent()
        let restarted = false
        let held = false
        for (const { msgId, trigger } of possible) {
          const row = open.get(msgId)!
          const existingMark = marks.get(msgId)
          if (answered.has(msgId) || unreadMarks.has(msgId) || (existingMark && (retry !== msgId ||
            (existingMark.state !== 'envio_sin_confirmar' && existingMark.state !== 'enviando') || existingMark.answer))) continue
          const chatItems = existingMark?.chatId ? lists.get(existingMark.chatId) : undefined
          if (existingMark?.chatId && retry === msgId && !chatItems) continue
          // A retried follow-up needs an item of its own: the reused one still shows the previous answer.
          const ownItem = existingMark?.after !== undefined || existingMark?.ownItem
          const reused = new Set(ownItem ? items.filter(item => madeForAnother(item, msgId)).map(item => item.number) : [])
          const listed = (rows: BotItem[]) => rows.filter(item => !reused.has(item.number))
          const existing = linkedItem(msgId, listed(global.items)) ?? linkedItem(msgId, listed(chatItems ?? []))
          if (existing) {
            if (!corruptSent.has(msgId) && (!existingMark?.chatId ||
              !linkedItem(msgId, listed(global.items), existingMark.chatId) && !linkedItem(msgId, listed(chatItems ?? [])))) {
              transient.set(msgId, { msgId, state: 'sin_chat' })
            }
            continue
          }

          // An explicit retry also verifies that the question is still open before sending.
          if (msgId === retry) {
            operation = 'leer estado'
            if (!(await readState(row.project, msgId)).report.questions.some(question => question.msg_id === msgId && question.free_text === undefined)) continue
          }
          const ensureBotChannel = async () => {
            const latest = await readChannels(stateDir)
            currentActivation = latest.kind === 'ok' ? latest.activos.bot : undefined
            if (currentActivation?.id === activation.id) return true
            channelRead = await readChannelStatus(stateDir, Date.now())
            lastChannel = channelRead.status
            return false
          }
          // Never over a state the question already has in this pass, nor on a marked one: its retry does not repeat.
          const hold = () => {
            if (!existingMark && !transient.has(msgId)) transient.set(msgId, { msgId, state: 'retenida' })
          }
          if (held) {
            hold()
            continue
          }
          if (!(await ensureBotChannel())) break
          const foreign = chat && chat.id !== home.id
          const automaticRetry = restart && restart !== 'manual' && !foreign
          const routeFor = (current: NonNullable<typeof home>) =>
            relayChat(automaticRetry ? undefined : chat, current, awaiting.size > 0, restart === 'manual', now)
          let route = routeFor(home)
          if ('restart' in route && !restarted && restart !== 'manual') {
            if (mailedThisPass) route = { wait: true }
            else {
              // The first read can be several seconds old: a turn may have opened since.
              const latest = await readHome()
              if (!latest) {
                failure ??= homeFailure
                showUnsent()
                break
              }
              if (!(await ensureBotChannel())) break
              route = latest.id !== home.id ? { use: latest.id, adopt: true } : routeFor(latest)
              home = latest
            }
          }
          if ('wait' in route || (restarted && 'restart' in route)) {
            held = true
            hold()
            continue
          }
          if ('restart' in route) {
            restarted = true
            const reason = restart ?? (chat ? 'count' : 'first')
            homeFailure = undefined
            let restartError: ReturnType<typeof issue> | undefined
            try {
              await restartHome(...args)
            } catch (cause) {
              restartError = issue(cause, 'orca bot new-chat')
            }
            const nextHome = await readHome()
            log('bot.chat', { outcome: restartError || !nextHome ? 'restart_failed' : 'restarted', reason,
              ...(restartError ?? homeFailure) })
            failure ??= restartError ?? homeFailure
            // A successful CLI call consumes the request even if Home cannot be re-read yet.
            if (!restartError || (reason !== 'manual' && nextHome && nextHome.id !== home.id)) {
              if (restart) {
                operation = 'storage.delete'
                await remove('bot:restart')
              }
            } else if (nextHome) {
              operation = 'storage.set'
              await set('bot:restart', reason)
            }
            if (!nextHome) {
              if (!restartError) {
                // The old id is only a baseline for adoption after a successful Home read.
                operation = 'storage.set'
                await set('bot:chat', { id: home.id, count: 0 })
              }
              showUnsent()
              break
            }
            if (!restartError || nextHome.id !== home.id || chat?.id !== home.id) {
              chat = { id: nextHome.id, count: 0 }
              operation = 'storage.set'
              await set('bot:chat', chat)
            }
            home = nextHome
            // Any queued restart retry waits until the next cycle.
            restart = undefined
            if (!(await ensureBotChannel())) break
          } else if (route.adopt) {
            log('bot.chat', { outcome: 'adopted', reason: restart ?? ((chat?.count ?? 0) >= QUESTIONS_PER_CHAT ? 'count' : 'first') })
            chat = { id: route.use, count: 0 }
            if (restart && restart !== 'manual') {
              await remove('bot:restart')
              restart = undefined
            }
          }
          const previous = existingMark ? undefined : continuable(row)
          let link: string | undefined
          let tab = previous?.old.tab
          if (!previous && row.question.terminal !== null) {
            let linkFailure: ReturnType<typeof issue> | undefined
            try {
              link = await tabDispatch(...args, row.question.terminal, 'Ir a la pestaña')
              tab = row.question.terminal
            } catch (cause) {
              linkFailure = issue(cause, 'orca orchestration dispatch')
            }
            log('bot.link', { msg_id: msgId, outcome: linkFailure ? 'error' : 'success', ...linkFailure })
          }
          const { body, ...publication } = previous ? followBrief(row.question, row.name, previous.item.number)
            : botBrief(row.question, row.name, link)
          const sentAt = existingMark && (existingMark.sentAt ?? existingMark.at)
          let mark: Sent = { ...(existingMark && !ownItem && { chats: [...new Set([...sentChats(existingMark), home.id])] }), ...(existingMark?.pending && { pending: existingMark.pending }), ...(sentAt !== undefined && { sentAt }), ...(existingMark?.refused && { refused: existingMark.refused }), msgId, activation: activation.id, project: row.project, chatId: home.id, trigger, publication, orchestrator: row.question.orchestrator, at: Date.now(), state: 'enviando', ...(tab !== undefined && { tab }), ...(ownItem && { ownItem }) }
          if (previous) {
            // The item keeps its chat and title; the comments not passed yet go with it.
            Object.assign(mark, { chatId: previous.item.chatId, after: previous.last, continues: previous.old.msgId,
              commentEventId: previous.old.commentEventId ?? commentBaseline(previous.item),
              publication: { ...publication, title: previous.publication.title ?? previous.publication.ask } })
          }
          if (previous && previous.old.pending?.some(notice => notice.item === previous.item.number && isStatusNotice(notice))) {
            await save(withoutItemStatus(previous.old, previous.item.number))
          }
          // The delayed rewrite runs before this close, even if an earlier guarded close was skipped.
          mark.pendingClose = existingMark?.continues ? marks.get(existingMark.continues)?.item : existingMark?.pendingClose
          await save(mark)
          if (existingMark?.continues) mark = await closePrevious(mark)
          chat = { id: home.id, count: (chat?.count ?? 0) + 1 }
          await set('bot:chat', chat)
          let sendFailure: ReturnType<typeof issue> | undefined
          try {
            await trackMail(previous ? sendToBotItem(...args, msgId, body, previous.item.number)
              : sendToBot(...args, msgId, body, home.id))
          } catch (cause) {
            sendFailure = issue(cause, 'orca orchestration send')
            failure ??= sendFailure
          }
          await save({ ...mark, state: sendFailure ? 'envio_sin_confirmar' : 'enviado' })
          if (!sendFailure) awaiting.add(msgId)
          log('bot.forward', { msg_id: msgId, trigger, ...(previous && { item: previous.item.number }),
            outcome: sendFailure ? 'error' : 'success', ...sendFailure })
        }
      }

      const next = nextDeadline(questions, now)
      poll = marks.size > 0 || questions.length > 0 || !!failure
      return marks.size || failure ? Math.min(next ?? Infinity, now + minute) : next
    } catch (cause) {
      failure = issue(cause, operation)
      return poll ? Math.min(deadline ?? Infinity, now + minute) : deadline
    } finally {
      const activeId = currentActivation?.id
      const savedPending = loaded ? [...marks.values()].filter(mark => mark.activation === activeId)
        .flatMap(mark => pendingMark(mark, skipped.has(mark.msgId))) : statusActivation === activeId ? status.pending : []
      const pending = new Map(savedPending.map(row => [row.msgId, row]))
      if (activeId && activeId === activation?.id) {
        for (const [msgId, row] of transient) {
          const mark = marks.get(msgId)
          if (!mark || mark.activation === activeId) pending.set(msgId, row)
        }
      }
      const stale = currentActivation ? questions.filter(question => {
        const mark = marks.get(question.msg_id)
        return mark && mark.activation !== activeId && !mark.answer && mark.closedAt === undefined &&
          (mark.state === 'enviando' || mark.state === 'envio_sin_confirmar') &&
          eligibleForActivation(question, currentActivation!)
      }).map(question => question.msg_id) : []
      status = { pending: activeId ? [...pending.values()] : [], stale }
      statusActivation = activeId
      let noteIssue: ReturnType<typeof issue> | undefined
      if (loaded && activeId) {
        try {
          await noteRecognized(stateDir, activeId, marks.values())
        } catch (cause) {
          noteIssue = issue(cause, 'anotar reconocidas')
        }
      }
      const storageIssue = invalidStorage.length
        ? { operation: 'interpretar storage del bot', code: 'invalid_storage', keys: invalidStorage } : undefined
      const reported = failure ?? storageIssue ?? pauseIssue ?? noteIssue
      const warnings = [storageIssue, noteIssue].filter(warning => warning && warning !== reported)
      const held = status.pending.filter(row => row.state === 'retenida').length
      log('bot.refresh', {
        outcome: source.unreadable.size || source.view.incomplete ? 'degraded'
          : failure ? 'error' : storageIssue || pauseIssue || noteIssue || channelRead?.errorCode ? 'degraded' : 'success',
        channel: lastChannel?.kind,
        ...(channelRead?.errorCode && { channel_code: channelRead.errorCode }),
        pending: status.pending.length, stale: status.stale.length, ...(held && { held }), ...reported,
        ...(warnings.length && { warnings })
      })
    }
  }
  return {
    refresh, request, status: () => status,
    statusFor: (id: string | undefined): BotStatus => id && statusActivation === id ? status : { pending: [], stale: [] },
    delivery: (id: string) => verifiedHome?.activation === id ? verifiedHome.delivering : undefined,
    needsPoll: () => poll
  }
}
