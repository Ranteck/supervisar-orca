import { atom, Badge, Box, Button, Callout, Card, Collapsible, EmptyState, Field, Heading, IconButton, Input,
  KeyValue, List, ListItem, Markdown, plugin, read, RelativeTime, Row, Separator, set, Spinner, Stack,
  Switch, Text, Toolbar, update } from 'orca'
import type { PanelContext, PluginRequests, Tone } from 'orca'
import type { BotStatus, Channel, ChannelsInput, ChannelsView, Conflict, ProjectView, Question, Reason, ReplyInput, Snapshot, TabNotice } from './protocol'
import { jobName, LineDetail, lineProjectCount, LineSection, needsYou, selectedLineFila, setupLine } from './linea-panel'
import { until } from './wait'

type PanelQuestion = Question & { recommended?: number | null; options_text?: string }
type PanelFallen = ProjectView['caidos'][number] & { questions?: Question[] }
type Entry = { id: string; project: ProjectView; item: PanelQuestion; conflict?: Conflict }

const originLabel: Record<Conflict['answers'][number]['origin'], string> = {
  supervisor: 'Supervisor',
  tab: 'Pestaña',
  other: 'Otro canal'
}

const DAY = 86_400_000
const view = atom<Snapshot | null>(null)
const loading = atom(false)
const error = atom('')
const readAt = atom<number | null>(null)
const fallenOpen = atom(false)
const suspendedOpen = atom(false)
const dormantOpen = atom(false)
const waitingOpen = atom(false)
type FallenBlocked = NonNullable<PanelFallen['blocked']>
type FallenState = { opening?: boolean; error?: string; errorTone?: Tone; info?: string }
const fallenStates = atom<Record<string, FallenState>>({})
const openingFallen = new Set<string>()
const fallenKey = (projectId: string, run: string) => JSON.stringify([projectId, run])
const fallenBlockedText: Record<FallenBlocked, string> = {
  segundo_plano: 'No se puede reabrir desde acá: está en segundo plano y tiene que correr aislado. Pedile al supervisor que lo retome.',
  control_ilegible: 'No se puede reabrir desde acá: no se pudo leer el nivel o las pausas de su proyecto. Pedile al supervisor que lo revise.',
  sin_sesion: 'No se puede reabrir desde acá: no quedó guardada su sesión. Pedile al supervisor que lo retome.',
  sin_perfil: 'No se puede reabrir desde acá: no se sabe con qué perfil corría. Pedile al supervisor que lo retome.',
  sin_conversacion: 'No se puede reabrir desde acá: su conversación ya no está en el disco. Pedile al supervisor que lo retome.'
}
const FALLEN_REOPEN_HINT = 'Tocá para reabrirla: retoma el trabajo sola y gasta cuota. Sale de la lista a los 7 días.'
const SUSPENDED_REOPEN_HINT = 'Tocá para reabrirla: retoma el trabajo sola y gasta cuota. Sigue en pausa hasta que se la saques desde el supervisor.'
const DORMANT_HINT = 'Tocá para despertarla: retoma el trabajo sola y gasta cuota.'
const reopenable = (project: ProjectView) => [...project.caidos, ...project.suspendidos, ...project.dormidas ?? []]
const settingsOpen = atom(false)
const channelsBusy = atom(false)
const channelsError = atom('')
// Persist so folds survive remounts and Orca restarts; panel.check.ts seeds this atom and only readFoldedProjects reads it.
const foldedProjects = atom<string[]>('foldedProjects', [], { persist: 'plugin' })
// Named and persisted so a remounted panel keeps the open question; panel.check.ts seeds it.
const selected = atom<{ id: string; at: number } | null>('selected', null, { persist: 'plugin' })
const lastOpened = atom<string | null>(null)
const confirming = atom<string | null>(null)
type NoticeState = { title: string; tone: Tone; text: string; terminal?: string; below?: boolean; entryId?: string; tabError?: string }
const notice = atom<NoticeState | null>(null)
type FailedSend = { id: string; title: string; tone: Tone; text: string }
const failedSends = atom<FailedSend[]>('failedSends', [])
function dropFailedSend(id: string) {
  update(failedSends, previous => previous.filter(item => item.id !== id))
}
// One per job, so a second unconfirmed resume does not overwrite the first.
type Unresumed = { id: string; text: string }
// Persisted so unconfirmed resume warnings survive a workspace change and panel remount.
const unresumed = atom<Unresumed[]>('unresumed', [], { persist: 'plugin' })
function dropUnresumed(id: string) {
  update(unresumed, previous => previous.filter(item => item.id !== id))
}
// `id` is the gone question's entry id and `drafts[id]` its unsent text.
type ClosedNotice = { id: string; text: string }
// Persisted so closed-elsewhere warnings keep their drafts across panel remounts; panel.check.ts seeds it.
const closedNotices = atom<ClosedNotice[]>('closedNotices', [], { persist: 'plugin' })
const openEntry = atom<Entry | null>(null)
const autoAdvancedAt = atom(0)
// Keys from sentKey: a reply to a question does not hide a later conflict on the same msg_id.
const sent = atom<string[]>([])
const drafts = atom<Record<string, string>>('drafts', {}, { persist: 'plugin' })
type ReplyForm = {
  sending?: boolean; action?: ReplyInput['action']; source?: 'draft' | number
  error?: string; errorTitle?: string; uncertain?: boolean; submittedEntry?: Entry
  tabError?: string; optionError?: string
}
const forms = atom<Record<string, ReplyForm>>({})
const botBusy = atom(false)
type BotErrorState = { message: string; place: 'top' | 'collapsible' }
const botError = atom<BotErrorState | null>(null)
const botRestartNotice = atom<string | null>(null)

// `estado` sends `orq-?` when the question is not tied to any job; that output does not change, and only the panel words it.
const UNNAMED = 'orq-?'
const askerName = (name: string, unnamed = 'quien preguntó') => name === UNNAMED ? unnamed : name
const jobLabel = (name: string) => askerName(name, 'Sin trabajo anotado')
// Closed notices are persisted as text, so ones saved earlier still carry it, always at the start.
const rewordSaved = (text: string) => text
  .replace(`La pregunta de ${UNNAMED} `, 'La pregunta que tenías abierta ')
  .replace(/^orq-\?, «/, 'Quien preguntó, «')

function entryProjectId(id: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(id)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : undefined
  } catch {
    return undefined
  }
}

function currentSelectedId() {
  const selection = read(selected)
  const age = typeof selection?.at === 'number' ? Date.now() - selection.at : NaN
  return selection && typeof selection.id === 'string' && age >= 0 && age < 30 * 60_000
    ? selection.id : null
}

let refreshSequence = 0
async function refresh(signal: AbortSignal, requested = false) {
  const sequence = ++refreshSequence
  set(loading, true)
  try {
    const snapshot = await plugin.request('pendientes', { refresh: requested }, { signal })
    if (!signal.aborted && sequence === refreshSequence) {
      const selectedId = currentSelectedId()
      const entries = openEntries(snapshot)
      const liveEntry = selectedId === null ? undefined : entries.find(entry => entry.id === selectedId)
      if (liveEntry) {
        set(openEntry, liveEntry)
      } else if (selectedId !== null) {
        const form = read(forms)[selectedId]
        const lastEntry = read(openEntry)
        const prevEntry = lastEntry?.id === selectedId ? lastEntry : undefined
        const projectId = entryProjectId(selectedId)
        const projectPresent = projectId === undefined || snapshot.projects.some(project => project.id === projectId)
        const ownSend = Boolean(
          form?.sending || form?.uncertain ||
          (prevEntry && read(sent).includes(sentKey(selectedId, prevEntry.conflict)))
        )
        // Close only after a complete read where the project was not skipped and no own send (in flight, uncertain or acknowledged) explains the disappearance.
        if (snapshot.complete && projectPresent && !ownSend) {
          const draft = read(drafts)[selectedId] ?? ''
          const subject = prevEntry && prevEntry.item.orchestrator !== UNNAMED
            ? `La pregunta de ${prevEntry.item.orchestrator}`
            : 'La pregunta que tenías abierta'
          // A replaced question keeps its notice even without a draft, to offer the new one.
          if (draft.trim() || replacementOf(selectedId, entries)) {
            const text = `${subject} ya no está en la cola.` + (draft.trim() ? ` Tu borrador no se envió: «${draft}»` : '')
            update(closedNotices, previous => [...previous.filter(item => item.id !== selectedId), { id: selectedId, text }])
          } else {
            // Clear any stale warning from an earlier disappearance and any whitespace-only draft.
            update(closedNotices, previous =>
              previous.some(item => item.id === selectedId)
                ? previous.filter(item => item.id !== selectedId)
                : previous
            )
            update(drafts, previous => {
              if (!(selectedId in previous)) return previous
              const next = { ...previous }
              delete next[selectedId]
              return next
            })
            const closedText = `${subject} se cerró en otro lado.`
            update(notice, previous => previous
              ? { ...previous, text: `${previous.text}${/[.!?]$/.test(previous.text) ? ' ' : '. '}${closedText}` }
              : { title: 'Pregunta cerrada', tone: 'neutral', text: closedText }
            )
          }
          update(forms, previous => {
            if (!(selectedId in previous)) return previous
            const next = { ...previous }
            delete next[selectedId]
            return next
          })
          set(selected, null)
          set(openEntry, null)
        }
      }
      if (botActivation(read(view)?.channels) !== botActivation(snapshot.channels)) {
        set(botError, null)
        set(botRestartNotice, null)
      }
      update(fallenStates, previous => {
        const keys = Object.keys(previous)
        if (keys.length === 0) return previous
        const live = new Set(snapshot.projects.flatMap(project =>
          reopenable(project).map(item => fallenKey(project.id, item.run))
        ))
        const presentProjects = new Set(snapshot.projects.map(project => project.id))
        let changed = false
        const next = { ...previous }
        for (const key of keys) {
          if (live.has(key) || previous[key].opening) continue
          const projectId = entryProjectId(key)
          if (snapshot.complete && (projectId === undefined || presentProjects.has(projectId))) {
            delete next[key]
            changed = true
          }
        }
        return changed ? next : previous
      })
      // The hint belongs to the tapped cartel: it leaves when the tab is unblocked, the notice comes back
      // or another cartel shows up.
      const before = tabNoticeOf(read(view), jumpRow)
      const after = tabNoticeOf(snapshot, jumpRow)
      if (before && (!after || after.since !== before.since || (before.tocado && !after.tocado))) touch()
      set(view, snapshot)
      set(error, '')
      set(readAt, Date.now())
    }
  } catch (cause) {
    if (!signal.aborted && sequence === refreshSequence) {
      // A failed reading brings a tapped notice back, so its hint leaves.
      if (tabNoticeOf(read(view), jumpRow)?.tocado) touch()
      set(error, cause instanceof Error ? cause.message : 'No se pudo actualizar el panel.')
    }
  } finally {
    if (!signal.aborted && sequence === refreshSequence) {
      set(confirming, null)
      set(loading, false)
    }
  }
}

let manual: () => Promise<void>
export function setup(ctx: PanelContext) {
  const { signal, subscriptions } = ctx
  let changedWhileLoading = false
  async function readLatest(requested = false) {
    do {
      changedWhileLoading = false
      await refresh(signal, requested)
      requested = false
    } while (changedWhileLoading && !signal.aborted)
  }
  manual = () => readLatest(true)
  signal.addEventListener('abort', () => { openingFallen.clear() }, { once: true })
  subscriptions.push(plugin.on('pendientes.changed', () => {
    set(confirming, null)
    if (read(loading)) changedWhileLoading = true
    else void readLatest()
  }))
  setupLine(ctx)
  void readLatest()
}

// Changing questions ends the previous notice and any pending "Ya resuelta" confirmation.
function go(id: string | null, auto = false) {
  touch()
  set(notice, null)
  set(confirming, null)
  set(autoAdvancedAt, auto ? Date.now() : 0)
  set(selected, id === null ? null : { id, at: Date.now() })
  if (id === null) {
    set(openEntry, null)
  } else {
    set(lastOpened, id)
    const entries = openEntries()
    set(openEntry, entries.find(entry => entry.id === id) ?? null)
  }
}

function dismissClosedNotice(id: string) {
  update(closedNotices, previous => previous.filter(item => item.id !== id))
  if (openEntries().some(entry => entry.id === id)) return
  update(drafts, previous => {
    if (!(id in previous)) return previous
    const next = { ...previous }
    delete next[id]
    return next
  })
}

// Looked up on every draw: the replacement can arrive late, close or be replaced itself.
function replacementOf(id: string, entries: Entry[]) {
  return entries.find(entry => entry.item.replaces?.some(old => JSON.stringify([entry.project.id, old]) === id))
}

// Carries the unsent text over without sending it; a draft already on the new question wins and the notice stays.
function goToReplacement(id: string) {
  const next = replacementOf(id, openEntries())
  if (!next) return
  const text = read(drafts)[id] ?? ''
  if (!text.trim() || !(read(drafts)[next.id] ?? '').trim()) {
    if (text.trim()) update(drafts, previous => ({ ...previous, [next.id]: text }))
    dismissClosedNotice(id)
  }
  go(next.id)
}

function changeForm(id: string, patch: ReplyForm) {
  touch()
  settleForm(id, patch)
}

// For what Orca answers later: the person did nothing, so a jump made since keeps its hint.
function settleForm(id: string, patch: ReplyForm) {
  set(notice, null)
  update(forms, previous => ({ ...previous, [id]: { ...previous[id], ...patch } }))
}

function changeDraft(id: string, value: string) {
  changeForm(id, { optionError: '' })
  update(drafts, previous => ({ ...previous, [id]: cleanDraft(value) }))
}

function successor(entry: Entry) {
  const nextResolved = [...read(sent), sentKey(entry.id, entry.conflict)]
  const folded = readFoldedProjects()
  const entries = expandedEntries(openEntries(read(view), nextResolved), folded)
  const oldEntries = openEntries(read(view), read(sent), entry)
  const oldIndex = oldEntries.findIndex(item => item.id === entry.id)
  // Folded entries sit outside the expanded queue so resolving one starts at its head, while expanded ones keep their expanded-queue slot.
  const index = folded.includes(entry.project.id)
    ? 0
    : oldIndex === -1 ? -1 : expandedEntries(oldEntries.slice(0, oldIndex), folded).length
  // A folded question starts at the queue head, which may still be waiting for its own send.
  const idle = entries.filter(item => !read(forms)[item.id]?.sending)
  return { entries, index, nextEntry: index === -1 ? undefined : folded.includes(entry.project.id) ? idle[0] : entries[index] }
}

async function respond(entry: Entry, input: ReplyInput, source?: 'draft' | number) {
  const { id } = entry
  if (read(forms)[id]?.sending || read(sent).includes(sentKey(id, entry.conflict))) return
  set(confirming, null)
  dropFailedSend(id)
  changeForm(id, { sending: true, action: input.action, source, error: '', optionError: '', tabError: '', uncertain: false, submittedEntry: entry })
  // After an early advance the in-form error is out of sight, so the screen Denis is on says it too.
  const warnElsewhere = (failureTitle: string, message: string, uncertain: boolean) => {
    if (!early?.nextEntry || currentSelectedId() === id) return
    update(failedSends, previous => [...previous.filter(item => item.id !== id), { id, title: failureTitle,
      tone: uncertain ? 'warning' : 'danger', text: `${title(entry.item.question, 90)}: ${message}` }])
  }
  let early: ReturnType<typeof successor> | undefined
  try {
    // REQ-13: an option moves on before the worker confirms; a failure leaves the question in the list with its error.
    // A draft or the last question stays put, so the successor is computed after the reply, from the fresh view.
    early = typeof source === 'number' ? successor(entry) : undefined
    if (early?.nextEntry) go(early.nextEntry.id, true)
    const result = await plugin.request('responder', input)
    if (!result.ok && 'uncertain' in result) {
      settleForm(id, {
        sending: false,
        source: undefined,
        error: result.message,
        errorTitle: 'Puede que haya llegado',
        uncertain: true
      })
      warnElsewhere('Puede que haya llegado', result.message, true)
      return
    }
    const { nextEntry, index, entries } = early?.nextEntry ? early : successor(entry)
    update(sent, previous => [...previous, sentKey(id, entry.conflict)])
    update(forms, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    if (!result.ok && 'answered' in result) {
      const draft = read(drafts)[id] ?? ''
      const text = `${askerName(entry.item.orchestrator, 'Quien preguntó')}, «${title(entry.item.question, 90)}»: ${result.message}` +
        (draft.trim() ? ` Tu borrador: «${draft}»` : '')
      update(closedNotices, previous => [...previous.filter(item => item.id !== id), { id, text }])
      if (!early?.nextEntry) go(null)
      return
    }
    update(closedNotices, previous =>
      previous.some(item => item.id === id) ? previous.filter(item => item.id !== id) : previous
    )
    update(drafts, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    if (!early?.nextEntry) go(nextEntry?.id ?? null, Boolean(nextEntry))
    const baseNotice = input.action === 'reply'
      ? `Enviado a ${askerName(entry.item.orchestrator)}: «${title(input.body, 90)}»`
      : `Marcada como resuelta: «${title(entry.item.question, 90)}»`
    const currentEntry = openEntries(read(view), []).find(candidate => candidate.id === id && Boolean(candidate.conflict) === Boolean(entry.conflict))
    const terminal = currentEntry ? currentEntry.item.terminal : entry.item.terminal
    const waiting = result.ok && result.waiting
    const sentText = waiting ? `${baseNotice}. Quedó guardada, pero Orca todavía no le avisó. Si no reacciona, abrí su pestaña; si está cerrada, reabrila desde «Trabajos quietos» o pedile al supervisor que lo retome` : baseNotice
    set(notice, {
      title: waiting ? 'Todavía sin leer' : 'Listo',
      tone: waiting ? 'warning' : 'success',
      text: nextEntry && !early?.nextEntry
        ? `${sentText}. Ahora: ${askerName(nextEntry.item.orchestrator)} · ${index + 1} de ${entries.length}`
        : sentText,
      ...(input.action === 'reply'
        ? { below: true, entryId: id, ...(terminal ? { terminal } : {}) }
        : {})
    })
  } catch (cause) {
    // Worker turns pre-attempt timeouts into action_failed, so a timeout here occurred after attempting delivery.
    const isTimeout = input.action === 'reply' && cause instanceof Error &&
      'code' in cause && (cause as { code?: unknown }).code === 'timeout'
    const message = cause instanceof Error ? cause.message : 'No se pudo enviar la respuesta.'
    const failureTitle = isTimeout
      ? 'Puede que haya llegado'
      : input.action === 'reply' ? 'No se envió' : 'No se pudo marcar como resuelta'
    settleForm(id, { sending: false, source: undefined, error: message, errorTitle: failureTitle, uncertain: isTimeout })
    warnElsewhere(failureTitle, message, isTimeout)
  }
}

/** Slice `text` to at most `max` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(text: string, max: number) {
  if (max <= 0) return ''
  if (text.length <= max) return text
  const lead = text.charCodeAt(max - 1)
  const trail = text.charCodeAt(max)
  const end = lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff ? max - 1 : max
  return text.slice(0, end)
}

function cleanDraft(value: string) {
  const collapsed = value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029 ]+/g, match =>
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(match) ? ' ' : match
  )
  return safeSlice(collapsed, 500)
}

/** Truncate `text` to at most `max` chars, cut at the last space (mid-word if none) plus '…'; `consumed` is the cut offset in `text`. */
function cutAtWord(text: string, max: number): { heading: string; consumed: number } {
  if (text.length <= max) return { heading: text, consumed: text.length }
  const slice = safeSlice(text, max - 1)
  const space = slice.lastIndexOf(' ')
  const prefix = (space > 0 ? slice.slice(0, space) : slice).trimEnd()
  return { heading: prefix + '…', consumed: prefix.length }
}

/** Up to the first line break or sentence end (., ?, ! after at least 14 chars; a period only before a capital, ¿, ¡ or at the end), then `cutAtWord` to at most `max` chars; `consumed` is the offset in `text` where the remainder begins. */
function cutTitle(text: string, max: number): { heading: string; consumed: number } {
  const end = text.search(/\n|(?<=[\s\S]{14})(?:\.(?= [\p{Lu}¿¡]|$)|[?!](?=\s|$))/u)
  const headEnd = end === -1 ? text.length : (text[end] === '\n' ? end : end + 1)
  const head = text.slice(0, headEnd).trimEnd()
  if (head.length <= max) return { heading: head, consumed: headEnd }
  return cutAtWord(head, max)
}

function withoutReplacement(question: string) {
  return question.replace(/\s*(?:[·—–-]\s*)?(?:\(\s*reemplaza a\s+msg_[\p{L}\p{N}_-]+(?:[\s,]+(?:y\s+)?msg_[\p{L}\p{N}_-]+)*\s*\)|\breemplaza a\s+msg_[\p{L}\p{N}_-]+(?:[\s,]+(?:y\s+)?msg_[\p{L}\p{N}_-]+)*)/giu, '')
}

// The waiting line hides a question only when it holds all of it: estado cuts long ones.
function shownIn(waiting: string | undefined, question: string) {
  return waiting?.includes(withoutReplacement(question).replace(/\s+/g, ' ').trim()) ?? false
}

function title(question: string, max = 90) {
  // Skip cutTitle here: a leading statement would hide the question (N2).
  return cutAtWord(withoutReplacement(question).replace(/\s+/g, ' ').trim(), max).heading
}

function splitQuestion(question: string, max = 200): { heading: string; rest: string } {
  const text = question.trim()
  if (!text.includes('\n') && text.length <= max) return { heading: text, rest: '' }
  const { heading, consumed } = cutTitle(text, max)
  return { heading, rest: text.slice(consumed).trim() }
}

const isOld = (at: number) => Date.now() - at > DAY

const ELSEWHERE = 'Si no ves la pestaña acá y tenés otra ventana de Orca, buscala ahí.'
// Orca swaps a workspace atom when this window changes project, so a mark that survives the jump
// says it did not. The mark is the object itself: what reaches the disk is an empty placeholder.
export const windowMark = atom<object | null>('windowMark', null, { persist: 'workspace' })
// The last jump, valid while the window still holds `here`. No `row`: the window followed it.
const lastJump = atom<{ terminal: string; row: string | null; here: object } | null>(null)
let touches = 0
let jumpRow = ''

// Drops the hint, shown or still pending: answering, typing, changing question, another jump, reopening
// a job and its tab notice leaving. Folding, Actualizar, Cerrar aviso and the channel and bot controls keep it.
function touch() {
  if (read(lastJump)?.row) set(lastJump, null)
  return ++touches
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const forget = (mark: object) => {
  if (read(windowMark) === mark) set(windowMark, null)
}

async function follow(terminal: string, row: string, mine: number, mark: object) {
  await until(() => mine !== touches || read(windowMark) !== mark, sleep)
  if (mine !== touches) return forget(mark)
  const here = {}
  set(lastJump, { terminal, row: read(windowMark) === mark ? row : null, here })
  set(windowMark, here)
}

// `row` is where the hint goes. Resolves with the error to show there as soon as Orca answers;
// the wait for the window goes on behind it.
async function focusTerminal(terminal: string, row: string, since?: string): Promise<string | null> {
  const mine = touch()
  jumpRow = row
  const last = read(lastJump)
  // It followed this same jump and has not changed project since: the tab is on this one.
  const there = last?.terminal === terminal && !last.row && read(windowMark) === last.here
  const mark = {}
  if (!there) set(windowMark, mark)
  try {
    const result = await plugin.request('ir-a-pestana', { terminal, ...(since && { since }) })
    if (!result.focused) {
      forget(mark)
      return 'No se pudo enfocar la pestaña.'
    }
    if (!there) void follow(terminal, row, mine, mark)
    return null
  } catch (cause) {
    forget(mark)
    return cause instanceof Error ? cause.message : 'No se pudo enfocar la pestaña.'
  }
}

function hinted(row: string) {
  const jump = read(lastJump)
  return jump?.row === row && read(windowMark) === jump.here
}

function Elsewhere({ row, size = 'sm' }: { row: string; size?: 'xs' | 'sm' }) {
  if (!hinted(row)) return null
  return <Text size={size} tone="warning">{ELSEWHERE}</Text>
}

function Notice({ placement }: { placement?: 'above' | 'below' }) {
  const current = read(notice)
  if (!current) return null
  if (placement === 'above' && current.below) return null
  if (placement === 'below' && !current.below) return null
  const terminal = current.terminal
  const noticeRow = 'aviso:' + current.entryId
  async function focus() {
    if (!terminal) return
    const failed = await focusTerminal(terminal, noticeRow)
    const latest = read(notice)
    if (latest?.terminal === terminal && latest.entryId === current.entryId && latest.text === current.text) {
      set(notice, { ...latest, tabError: failed ?? undefined })
    }
  }
  return <Callout tone={current.tone} title={current.title}>
    {terminal ? <Stack gap="xs">
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}><Text>{current.text}</Text></Box>
        <IconButton icon="terminal" label="Ir a la pestaña contestada" variant="ghost" onPress={focus} />
      </Box>
      <Elsewhere row={noticeRow} />
      {current.tabError && <Callout tone="danger" title="No se pudo ir a la pestaña"><Text>{current.tabError}</Text></Callout>}
    </Stack> : <Text>{current.text}</Text>}
  </Callout>
}

// Own list, not `notice`: typing, navigating or a later send must not hide a send that failed out of sight.
function FailedSends() {
  return <>{read(failedSends).map(item =>
    <Callout key={item.id} tone={item.tone} title={item.title}>
      <Stack gap="xs">
        <Text>{item.text}</Text>
        <Row justify="end">
          <Button size="sm" variant="ghost" onPress={() => dropFailedSend(item.id)}>Cerrar aviso</Button>
          <Button size="sm" onPress={() => { dropFailedSend(item.id); go(item.id) }}>Volver a esa pregunta</Button>
        </Row>
      </Stack>
    </Callout>
  )}</>
}

function UnresumedNotices() {
  return <>{read(unresumed).map(item =>
    <Callout key={item.id} tone="warning" title="Sin confirmar que retome">
      <Stack gap="xs">
        <Text>{item.text}</Text>
        <Row justify="end">
          <Button size="sm" variant="ghost" onPress={() => dropUnresumed(item.id)}>Cerrar aviso</Button>
        </Row>
      </Stack>
    </Callout>
  )}</>
}

function ClosedNotices() {
  const entries = openEntries()
  return <>{read(closedNotices).map(item => {
    const replacement = replacementOf(item.id, entries)
    const replaced = Boolean(replacement)
    const alreadyEditing = replacement && replacement.id === currentSelectedId() && (read(drafts)[replacement.id] ?? '').trim()
    return <Callout key={item.id} tone="warning" title={replaced ? 'La reemplazó otra pregunta' : 'Se cerró en otro lado'}>
      <Stack gap="xs">
        <Text>{rewordSaved(item.text)}</Text>
        <Row justify="end" gap="xs" wrap>
          <Button size="sm" variant="ghost" onPress={() => dismissClosedNotice(item.id)}>Cerrar</Button>
          {replaced && !alreadyEditing && <Button size="sm" onPress={() => goToReplacement(item.id)}>Ir a la nueva</Button>}
        </Row>
      </Stack>
    </Callout>
  })}</>
}

const botStates: Record<BotStatus['pending'][number]['state'], { label: string; detail: string }> = {
  envio_sin_confirmar: { label: 'Envío sin confirmar', detail: 'El bot todavía no confirmó el ítem.' },
  respuesta_sin_confirmar: { label: 'Respuesta sin confirmar', detail: 'No se pudo confirmar que el orquestador recibió la respuesta.' },
  rechazada: { label: 'Elección rechazada', detail: 'No se pudo enviar la elección.' },
  sin_chat: { label: 'Ítem en otro chat', detail: 'El ítem apareció en un chat distinto del que recibió la pregunta: respondé en la PC.' }
}

const botReasons: Record<Reason, string> = {
  respondida: 'La pregunta ya fue respondida.',
  reemplazada: 'La pregunta fue reemplazada.',
  caida: 'El orquestador se cayó.',
  conflicto: 'Hay un conflicto de respuestas.',
  multilinea: 'La respuesta tiene más de una línea o caracteres de control.',
  largo: 'La respuesta supera los 500 caracteres.',
  opcion_invalida: 'La elección no coincide con una opción válida.',
  fallo_envio: 'Falló el envío.'
}

async function controlBot(input: PluginRequests['bot']['input'], place: 'top' | 'collapsible') {
  const activation = botActivation(read(view)?.channels)
  if (!activation || read(botBusy) || read(channelsBusy)) return
  set(botBusy, true)
  set(botError, null)
  if (input.newChat) set(botRestartNotice, null)
  try {
    const bot = await plugin.request('bot', input)
    if (botActivation(read(view)?.channels) !== activation) return
    update(view, snapshot => snapshot && { ...snapshot, bot })
    if (input.newChat) {
      set(botRestartNotice, 'Reinicio pedido: el bot empezará un chat nuevo cuando ninguna pregunta espere su ítem.')
    }
  } catch (cause) {
    if (botActivation(read(view)?.channels) !== activation) return
    set(botError, {
      message: cause instanceof Error ? cause.message : 'No se pudo actualizar el bot.',
      place
    })
    if (place === 'collapsible') set(settingsOpen, true)
  } finally {
    set(botBusy, false)
  }
}

function BotPending({ pending: all, entries, isBot }: { pending: BotStatus['pending']; entries: Entry[]; isBot: boolean }) {
  const pending = isBot ? all : []
  if (pending.length === 0) return null
  const busy = read(botBusy) || read(channelsBusy)
  const retryItems = pending.filter(item => item.state === 'envio_sin_confirmar')
  const titleText = pending.length === 1
    ? 'El bot necesita que revises 1 pregunta'
    : `El bot necesita que revises ${pending.length} preguntas`
  return <Callout tone="warning" title={titleText}>
    <Stack gap="xs">
      <List label="Pendientes del bot">
        {pending.map(({ msgId, state, reason }) => {
          const entry = entries.find(({ item }) => item.msg_id === msgId)
          const { label, detail } = botStates[state]
          return <ListItem key={msgId} onPress={entry ? () => go(entry.id) : undefined}>
            <Stack gap="none">
              <Row gap="xs" align="center" wrap>
                <Text weight="medium">{entry ? title(entry.item.question) : msgId}</Text>
                <Badge tone="warning">{label}</Badge>
              </Row>
              <Text muted size="sm">{reason ? botReasons[reason] : detail}</Text>
            </Stack>
          </ListItem>
        })}
      </List>
      {retryItems.map(({ msgId }) => {
        const entry = entries.find(({ item }) => item.msg_id === msgId)
        return <Row key={msgId} gap="xs" align="center" justify={pending.length > 1 ? 'between' : 'start'}>
          {pending.length > 1 && <Text muted size="sm" truncate>{entry ? title(entry.item.question) : msgId}</Text>}
          <Button size="sm" disabled={busy} onPress={() => controlBot({ retry: msgId }, 'top')}>Reintentar</Button>
        </Row>
      })}
    </Stack>
  </Callout>
}

const channelLabels: Record<Channel, string> = {
  panel: 'Diálogo en la PC', bot: 'Bot de Orca', telegram: 'Telegram'
}
const channelOrder: Channel[] = ['panel', 'bot', 'telegram']

function botActivation(channels: ChannelsView | undefined) {
  return channels?.kind === 'ok' ? channels.activos.bot?.id : undefined
}

function channelLine(channels: ChannelsView): string {
  if (channels.kind === 'invalid') return 'Sin avisos'
  const active = channelOrder.filter(canal => channels.activos[canal])
  return active.length ? 'Avisos por: ' + active.map(canal => channelLabels[canal]).join(', ') : 'Sin avisos'
}

function ChannelWarning({ channels }: { channels: ChannelsView }) {
  if (channels.kind === 'invalid') {
    return <Callout tone="warning" title="Canal de avisos inválido">
      <Text>El estado de canales no es válido. No se envían avisos; elegí un canal con «usá X» en el chat del supervisor.</Text>
    </Callout>
  }
  return <>
    {channels.legacyWritten && <Callout tone="warning" title="Una skill vieja cambió el archivo canal">
      <Text>Actualizá la skill para que use los interruptores guardados.</Text>
    </Callout>}
    {channels.activos.telegram && channels.entrega.telegram === 'no' && <Callout tone="warning" title="Telegram no está entregando">
      <Text>Revisá el servicio de Telegram. Las preguntas siguen disponibles acá.</Text>
    </Callout>}
    {channels.activos.bot && channels.entrega.bot === 'no' && <Callout tone="warning" title="El bot no está entregando">
      <Text>No hay un Inicio abierto del bot en Orca. Las preguntas siguen disponibles acá.</Text>
    </Callout>}
  </>
}

async function changeChannel(input: ChannelsInput) {
  if (read(channelsBusy)) return
  set(channelsBusy, true)
  set(channelsError, '')
  try {
    await plugin.request('canales', input)
    await manual()
  } catch (cause) {
    set(settingsOpen, true)
    set(channelsError, cause instanceof Error ? cause.message : 'No se pudo cambiar el estado de canales.')
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'conflict') {
      await manual()
    }
  } finally {
    set(channelsBusy, false)
  }
}

function ChannelSettings({ channels, bot, entries }: { channels: ChannelsView; bot?: BotStatus; entries: Entry[] }) {
  const busy = read(channelsBusy)
  const isBot = Boolean(botActivation(channels))
  const err = read(botError)
  const restart = read(botRestartNotice)
  return <Card>
    <Stack gap="xs">
      <Heading level={2}>Canales</Heading>
      {channelOrder.map(canal => {
        const active = channels.kind === 'ok' && Boolean(channels.activos[canal])
        return <Stack key={canal} gap="none">
          <Switch label={channelLabels[canal]} checked={active} disabled={busy || channels.kind === 'invalid'}
            onChange={checked => changeChannel({ op: checked ? 'prender' : 'apagar', canal })} />
          {active && <Text muted size="sm">{canal === 'panel' || channels.entrega[canal] === 'si'
            ? 'Entrega: sí' : channels.entrega[canal] === 'no' ? 'Entrega: no' : 'Entrega: sin verificar'}</Text>}
        </Stack>
      })}
      {channels.kind === 'ok' && channels.pendientes.map(({ canal, id, cantidad }) => {
        if (cantidad === 0 || (canal !== 'bot' && canal !== 'telegram')) return null
        if (!channels.activos[canal] || channels.activos[canal]?.id !== id) return null
        return <Stack key={'anteriores:' + id} gap="xs">
          <Text>{`¿Mandar ${cantidad === 1 ? 'la anterior' : `las ${cantidad === null ? '' : cantidad + ' '}anteriores`} ${canal === 'bot' ? 'al bot de Orca' : 'a Telegram'}?`}</Text>
          <Row>
            <Button key={id + ':si'} size="sm" disabled={busy} onPress={() => changeChannel({ op: 'anteriores', canal, id, respuesta: 'si' })}>Sí</Button>
            <Button key={id + ':no'} size="sm" disabled={busy} onPress={() => changeChannel({ op: 'anteriores', canal, id, respuesta: 'no' })}>No</Button>
          </Row>
        </Stack>
      })}
      {isBot && bot && bot.stale.length > 0 && <>
        <Text>{`${bot.stale.length} no se ${bot.stale.length === 1 ? 'reenvió' : 'reenviaron'}: envío anterior sin confirmar`}</Text>
        {bot.stale.map(msgId => <Row key={msgId} justify="between" align="center">
          <Text muted size="sm" truncate>{title(entries.find(entry => entry.item.msg_id === msgId)?.item.question ?? msgId)}</Text>
          <Button size="sm" disabled={busy || read(botBusy)} onPress={() => controlBot({ retry: msgId }, 'collapsible')}>Reintentar</Button>
        </Row>)}
      </>}
      {isBot && <>
        <Heading level={2}>Acciones</Heading>
        <Row justify="end">
          <Button size="sm" variant="ghost" disabled={busy || read(botBusy)}
            tooltip="El bot empieza un chat nuevo para renovar su contexto cuando ninguna pregunta espera su ítem; las abiertas del chat anterior se siguen respondiendo."
            onPress={() => controlBot({ newChat: true }, 'collapsible')}>Reiniciar chat del bot</Button>
        </Row>
        {restart && <Callout tone="success"><Text>{restart}</Text></Callout>}
        {err?.place === 'collapsible' && <Callout tone="danger" title="No se pudo completar la acción del bot"><Text>{err.message}</Text></Callout>}
      </>}
      {read(channelsError) && <Callout tone="danger" title="No se pudo cambiar el estado de canales"><Text>{read(channelsError)}</Text></Callout>}
    </Stack>
  </Card>
}

// The question or notice is sm and the rest of a row xs; quiet groups stay xs, under their 14 px Collapsible titles.
function RowAge({ at }: { at: number }) {
  return <Text size="xs"><RelativeTime key={at} at={at} format="duration" tone={isOld(at) ? 'warning' : undefined} /></Text>
}

// Air between rows that does not move the first line off its icon.
function RowSpace() {
  return <Box height={4} />
}

function QuestionRow({ entry }: { entry: Entry }) {
  const { item, conflict, id } = entry
  const at = Date.parse(item.created_at)
  return <ListItem icon="agent" current={read(lastOpened) === id} onPress={() => go(id)}>
    <Box gap="xs" grow minWidth={0}>
      <Text size="sm">{title(item.question, 76)}</Text>
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text muted size="xs" truncate>{jobLabel(item.orchestrator).replace(/^orq-/, '')}</Text>
        </Box>
        {conflict && <Box shrink={false}><Badge tone="danger">Conflicto</Badge></Box>}
        <Box shrink={false}>
          <RowAge at={at} />
        </Box>
      </Box>
      <RowSpace />
    </Box>
  </ListItem>
}

const tabNoticeText: Record<TabNotice['kind'], string> = {
  permiso: 'Frenada por un permiso',
  auto_mode: 'Frenada por el cartel de modo automático',
  sin_mandar: 'Te preguntó algo sin mandarlo'
}
const tabNoticeKey = (item: TabNotice) => item.terminal + item.kind
const tabNoticeOf = (reading: Snapshot | null, key: string) =>
  reading?.projects.flatMap(project => project.avisos_pestana ?? []).find(item => tabNoticeKey(item) === key)
const tabNoticeErrors = atom<Record<string, string>>({})

function TabNoticeRow({ item }: { item: TabNotice }) {
  const key = tabNoticeKey(item)
  const failed = read(tabNoticeErrors)[key]
  const at = Date.parse(item.since)
  async function focus() {
    set(notice, null)
    update(tabNoticeErrors, previous => ({ ...previous, [key]: '' }))
    const message = await focusTerminal(item.terminal, key, item.since)
    if (message) update(tabNoticeErrors, previous => ({ ...previous, [key]: message }))
  }
  return <ListItem icon="terminal" onPress={focus}>
    <Box gap="xs" grow minWidth={0}>
      <Box direction="row" align="start" gap="xs" minWidth={0}>
        <Box grow minWidth={0}><Text size="sm">{item.pide ? `Pide permiso para ${item.pide}` : tabNoticeText[item.kind]}</Text></Box>
        <Box shrink={false}><Badge tone="warning">?</Badge></Box>
      </Box>
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text muted size="xs" truncate>{`${jobLabel(item.name).replace(/^orq-/, '')} · ir a la pestaña`}</Text>
        </Box>
        <Box shrink={false}>
          <RowAge at={at} />
        </Box>
      </Box>
      {failed && <Text size="xs" tone="danger">{failed}</Text>}
      <Elsewhere row={key} size="xs" />
      <RowSpace />
    </Box>
  </ListItem>
}

async function reopenFallen(project: ProjectView, item: PanelFallen) {
  if (item.blocked) return
  touch()
  const key = fallenKey(project.id, item.run)
  if (openingFallen.has(key) || read(fallenStates)[key]?.opening) return
  openingFallen.add(key)
  update(fallenStates, previous => ({ ...previous, [key]: { opening: true } }))
  try {
    // Waking a sleeping tab can take longer than the default request timeout.
    const result = await plugin.request('reabrir', { project: project.id, run: item.run }, { timeoutMs: 90_000 })
    // Above the list, not on the row: the row leaves once the session is back.
    if (result.notified === false) {
      const text = `${fallenName(project, item)}: ` + (result.focused
        ? 'la pestaña volvió, pero no se confirmó el mensaje para que retome. Fijate si lo recibió; si no, escribile «seguí».'
        : 'la pestaña volvió, pero no se pudo ir a ella ni pedirle que retome. Buscala en Orca y escribile «seguí».')
      update(unresumed, previous => [...previous.filter(entry => entry.id !== key), { id: key, text }])
    }
    if (!(key in read(fallenStates))) return
    if (!result.focused && result.notified !== false) {
      const info = result.opened
        ? 'Se abrió la pestaña, pero no se pudo ir a ella. Tocá de nuevo para ir.'
        : 'La pestaña ya estaba abierta, pero no se pudo ir a ella. Tocá de nuevo para ir.'
      update(fallenStates, previous => ({ ...previous, [key]: { info } }))
      return
    }
    update(fallenStates, previous => {
      if (!(key in previous)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  } catch (cause) {
    if (!(key in read(fallenStates))) return
    const isTimeout = cause instanceof Error && 'code' in cause && (cause as { code?: unknown }).code === 'timeout'
    const message = isTimeout
      ? 'Orca no confirmó la apertura: puede que la pestaña se haya abierto. Fijate antes de tocar otra vez.'
      : cause instanceof Error ? cause.message : 'No se pudo reabrir la pestaña.'
    update(fallenStates, previous => ({
      ...previous,
      [key]: { error: message, errorTone: isTimeout ? 'warning' : 'danger' }
    }))
  } finally {
    openingFallen.delete(key)
    if (!read(view)?.projects.some(project => reopenable(project).some(item => fallenKey(project.id, item.run) === key))) {
      update(fallenStates, previous => {
        const next = { ...previous }
        delete next[key]
        return next
      })
    }
  }
}

function fallenName(project: ProjectView, item: { intent: string }) {
  return jobName(project.name, item.intent)
}

const marked = (title: string, rows: { item: { te_toca?: true } }[]) => {
  const turns = rows.filter(row => row.item.te_toca).length
  return `${title} · ${rows.length}` + (turns ? ` · te toca ${turns}` : '')
}

// The word carries the mark, so it does not depend on the badge color.
function TurnLine({ turn, since }: { turn?: true; since?: string }) {
  if (!turn && !since) return null
  return <Row gap="xs" align="center" wrap>
    {turn && <Badge tone="warning">Te toca</Badge>}
    {since && <Text muted size="xs">Avisado <RelativeTime key={Date.parse(since)} at={Date.parse(since)} format="long" muted /></Text>}
  </Row>
}

function FallenRow({ project, item, hint }: { project: ProjectView; item: PanelFallen; hint: string }) {
  const blocked = item.blocked ? fallenBlockedText[item.blocked] : null
  const state = read(fallenStates)[fallenKey(project.id, item.run)]
  const name = fallenName(project, item)
  return <ListItem
    disabled={Boolean(blocked)}
    onPress={blocked ? undefined : () => void reopenFallen(project, item)}>
    <Box gap="xs" paddingY="xs" grow minWidth={0}>
      <Text size="xs" weight="medium">{name}</Text>
      <TurnLine turn={item.te_toca} since={item.waiting_at} />
      {item.waiting && <Text size="xs">{item.waiting}</Text>}
      {blocked ? <Text size="xs">{blocked}</Text>
        : state?.opening ? <Spinner label={hint === DORMANT_HINT ? "Despertando…" : "Abriendo…"} />
          : state?.info ? <Text size="xs" tone="warning">{state.info}</Text>
            : state?.error ? <Stack gap="xs">
              <Text size="xs" tone={state.errorTone ?? 'danger'}>
                {state.error}
              </Text>
              {state.errorTone !== 'warning' && <Text muted size="xs">Tocá para reintentar.</Text>}
            </Stack>
              : <Text muted size="xs">{hint}</Text>}
      {item.questions?.some(question => question.free_text === undefined) && <Text size="xs">Sus preguntas no le llegan a nadie hasta que se retome.</Text>}
      {(item.questions ?? []).filter(question => question.msg_id !== item.waiting_msg || !shownIn(item.waiting, question.question)).map(question =>
        <Text size="xs" key={question.msg_id}>{(question.free_text === undefined ? '' : 'Contestada: ') + withoutReplacement(question.question)}</Text>)}
      <Text muted size="xs">
        {project.name} · {item.run} · {item.session ?? 'sin sesión'} · {item.profile ?? 'sin perfil'}
      </Text>
    </Box>
  </ListItem>
}

const PATH = /^(?:[\w.@~-]+\/)+[\w.@~-]+$|^\/(?:[\w.@~-]+\/)*[\w.@~-]+$/

function optionLabel(option: string) {
  const sep = option.indexOf(')')
  return sep === -1 ? null : option.slice(0, sep).trim().toLowerCase()
}

function isPlainOptionAnswer(text: string, option: string, label: string) {
  const trimmed = text.trim()
  const value = option.slice(option.indexOf(')') + 1).trim()
  return trimmed.toLowerCase() === label || trimmed.toLowerCase() === option.trim().toLowerCase() || trimmed === value
}

function formatOriginList(origins: string[]) {
  return origins.length === 1 ? origins[0] : `${origins.slice(0, -1).join(', ')} y ${origins[origins.length - 1]}`
}

function TabButton({ terminal, disabled, onPress }: { terminal: string | null; disabled: boolean; onPress: () => void }) {
  return <Row gap="xs" align="center">
    <Button size="sm" icon="terminal" variant="ghost" disabled={disabled || terminal === null}
      onPress={onPress}>Ir a la pestaña</Button>
    {terminal === null && <Text muted size="sm">Pestaña cerrada</Text>}
  </Row>
}

function Detail({ entries, index, outsideQueue = false }: { entries: Entry[]; index: number; outsideQueue?: boolean }) {
  const entry = entries[index]
  const { id, project, item, conflict } = entry
  const draft = read(drafts)[id] ?? ''
  const { error = '', errorTitle = '', tabError = '', optionError = '', sending = false, action, source, uncertain = false } = read(forms)[id] ?? {}
  const next = entries[index + 1]?.id ?? null
  const send = (body: string, sendSource: 'draft' | number) => {
    // Block accidental double-taps landing on the next question right after auto-advance.
    if (Date.now() - read(autoAdvancedAt) < 1000) return
    if (sending || !body.trim()) return
    if (typeof sendSource === 'number' && draft.trim()) {
      if (!optionLabel(body)) {
        changeForm(id, { optionError: 'Esta opción no admite comentario. Borrá el texto para elegirla, o mandalo como respuesta con Enviar.' })
        return
      }
      body += ' — comentario: ' + draft.trim()
      if (body.length > 500) {
        const total = body.length
        changeForm(id, { optionError: `La opción y tu comentario suman ${total} caracteres y el máximo es 500. Acortá el comentario en ${total - 500}.` })
        return
      }
    }
    return respond(entry, { project: project.id, msg_id: item.msg_id, action: 'reply', body }, sendSource)
  }
  const terminal = item.terminal
  // `row` selects which `Elsewhere` shows the hint.
  // The header button's hint appears below, above the reply box.
  async function focus(row: string) {
    if (terminal === null) return
    changeForm(id, { tabError: '' })
    const failed = await focusTerminal(terminal, row)
    if (failed) {
      if (read(sent).includes(sentKey(id, entry.conflict))) {
        update(notice, current => current?.entryId === id ? { ...current, tabError: failed } : current)
      } else settleForm(id, { tabError: failed })
    }
  }
  const uncertainRow = 'incierto:' + id
  const { heading, rest } = splitQuestion(withoutReplacement(item.question), 200)
  const context = item.context.trim()
  const isPath = PATH.test(context)
  const at = Date.parse(item.created_at)
  const optionLabels = item.options.map(optionLabel)
  const matchedLabels = new Set(optionLabels.filter((label): label is string => label !== null))
  const unmatchedAnswers = conflict
    ? conflict.answers.filter(answer => answer.label === null || !matchedLabels.has(answer.label.toLowerCase()))
    : []

  return <Box height="100%">
    <Box key={id} grow scroll="y" gap="sm">
      <Toolbar label="Navegación">
        <Button variant="ghost" disabled={sending} onPress={() => go(null)}>← Pendientes</Button>
        {!outsideQueue && <>
          <Text>{index + 1} / {entries.length}</Text>
          <IconButton icon="collapse" label="Anterior" variant="ghost" disabled={sending || index === 0}
            onPress={() => go(entries[index - 1].id)} />
          <IconButton icon="expand" label="Siguiente" variant="ghost" disabled={sending || next === null}
            onPress={() => go(next)} />
        </>}
      </Toolbar>
      <Heading level={2}>{heading}</Heading>
      {rest && <Markdown content={rest} />}
      {Boolean(item.summary?.trim()) && <Text>{item.summary}</Text>}
      <Row gap="xs" align="center" wrap>
        <Text muted size="sm">
          {project.name} · {jobLabel(item.orchestrator)} ·{' '}
          <RelativeTime at={at} format="long" muted={!isOld(at)} tone={isOld(at) ? 'warning' : undefined} />
        </Text>
        {conflict && <Badge tone="danger">Conflicto</Badge>}
        <TabButton terminal={terminal} disabled={false} onPress={() => focus(id)} />
      </Row>
      <Separator />
      {context && !isPath && <Box maxHeight={240} scroll="y" shrink={false}>
        <Card>
          <Markdown content={context} />
        </Card>
      </Box>}
      {isPath && <KeyValue items={[{ label: 'Contexto', value: context, code: true }]} />}
      {conflict && <Stack gap="sm">
        <Callout tone="warning" title="Respondieron distinto">
          <Text>
            {item.options.length ? 'Tocá la opción que vale o escribí otra respuesta' : 'Escribí la respuesta que vale'}
            : le llega al orquestador como definitiva. Si ya está resuelto, "Ya resuelta" lo saca de acá sin avisarle.
          </Text>
        </Callout>
        {unmatchedAnswers.length > 0 && <KeyValue items={unmatchedAnswers.map(answer => ({
          label: originLabel[answer.origin],
          value: answer.text
        }))} />}
      </Stack>}
      <Notice placement="above" />
      {item.options.length ? <Field label={`Elegí una: se envía a ${askerName(item.orchestrator)} al instante${draft.trim() ? ' con tu comentario. Para mandar solo el texto, usá Enviar' : ''}`}>
        <Box border radius="md">
          <List label="Opciones: elegir una la envía">{item.options.map((option, i) => {
            const label = optionLabels[i]
            const matchedAnswers = conflict && label !== null
              ? conflict.answers.filter(a => a.label?.toLowerCase() === label)
              : []
            const plainOrigins = [...new Set(matchedAnswers
              .filter(a => isPlainOptionAnswer(a.text, option, label!))
              .map(a => originLabel[a.origin]))]
            const chosenBy = plainOrigins.length ? 'Elegida por ' + formatOriginList(plainOrigins) : ''
            const detailedAnswers = matchedAnswers.filter(a => !isPlainOptionAnswer(a.text, option, label!))
            const sendingThis = sending && source === i
            const explanationStart = option.indexOf(' — ')
            const optionText = explanationStart === -1 ? option : option.slice(0, explanationStart)
            const explanation = explanationStart === -1 ? '' : option.slice(explanationStart + 3)
            return <ListItem key={`${id}:${i}`}
              icon={i === item.recommended ? 'star' : undefined}
              disabled={sending && !sendingThis}
              onPress={() => send(option, i)}>
              <Box gap="xs" grow minWidth={0}>
                <Text>{sendingThis ? 'Enviando…' : optionText}</Text>
                {!sendingThis && explanation ? <Text muted size="sm">{explanation}</Text> : null}
                {(i === item.recommended || chosenBy || detailedAnswers.length > 0) && !sendingThis && <Row gap="xs" align="center" wrap>
                  {i === item.recommended && <Text muted size="sm">Recomendada</Text>}
                  {chosenBy && <Text size="sm" tone="warning">{chosenBy}</Text>}
                  {detailedAnswers.map((a, idx) =>
                    <Text key={idx} size="sm" tone="warning">{`Elegida por ${originLabel[a.origin]}: «${a.text.trim()}»`}</Text>
                  )}
                </Row>}
              </Box>
            </ListItem>
          })}</List>
        </Box>
      </Field> : item.options_text && <Text>{item.options_text}</Text>}
    </Box>
    <Box shrink={false} gap="xs">
      {/* Below the options: a late warning must not move them under a finger, since a tap sends at once. */}
      {(read(failedSends).length > 0 || read(unresumed).length > 0 || read(closedNotices).length > 0) && <Box maxHeight={160} scroll="y">
        <FailedSends />
        <UnresumedNotices />
        <ClosedNotices />
      </Box>}
      <Notice placement="below" />
      {error && <Callout tone={uncertain ? 'warning' : 'danger'} title={errorTitle}>
        <Stack gap="xs">
          <Text>{error}</Text>
          {uncertain && <Text>{terminal === null ? 'Volvé a Pendientes y actualizá: si ya no está, no la reenvíes.' : 'Fijate en la pestaña si llegó antes de volver a enviar.'}</Text>}
          {uncertain && <TabButton terminal={terminal} disabled={false} onPress={() => focus(uncertainRow)} />}
          {uncertain && <Elsewhere row={uncertainRow} />}
        </Stack>
      </Callout>}
      {optionError && <Callout tone="danger" title="No se pudo enviar">
        <Text>{optionError}</Text>
      </Callout>}
      {tabError && <Callout tone="danger" title="No se pudo ir a la pestaña">
        <Text>{tabError}</Text>
      </Callout>}
      <Elsewhere row={id} />
      <Stack gap="xs">
        <Separator />
        <Box direction="row" align="center" gap="xs">
          <Box grow minWidth={0}>
            <Input key={id} label="Respuesta" labelHidden placeholder={item.options.length ? 'Comentario opcional, u otra respuesta' : 'Escribí tu respuesta'}
              value={draft} maxLength={500} disabled={sending}
              onChange={value => changeDraft(id, value)} onSubmit={value => send(cleanDraft(value), 'draft')} />
          </Box>
          <Button size="sm" disabled={sending || !draft.trim()} onPress={() => send(cleanDraft(draft), 'draft')}>
            {sending && action === 'reply' && source === 'draft' ? 'Enviando…' : 'Enviar'}
          </Button>
        </Box>
        {draft.length >= 450 && <Text muted size="sm">{`${draft.length}/500`}</Text>}
        {read(confirming) === id && <Callout tone="warning" title="Sacar sin avisar">
          <Text>{askerName(item.orchestrator, 'Quien preguntó')} no recibe nada. Si todavía espera, sigue bloqueado y la pregunta deja de aparecer acá.</Text>
        </Callout>}
        <Row justify="end" gap="xs">
          {read(confirming) === id ? <>
            <Button size="sm" tone="danger" disabled={sending}
              onPress={() => respond(entry, { project: project.id, msg_id: item.msg_id, action: 'resuelta' })}>
              Sacar sin avisar
            </Button>
            <Button size="sm" variant="ghost" disabled={sending} onPress={() => set(confirming, null)}>Cancelar</Button>
          </> : <Button size="sm" variant="ghost" disabled={sending}
            tooltip="La saca del panel y del supervisor; el orquestador no recibe nada"
            onPress={() => { set(notice, null); set(confirming, id) }}>
            {sending && action === 'resuelta' ? 'Sacando…' : 'Ya resuelta'}
          </Button>}
        </Row>
      </Stack>
    </Box>
  </Box>
}

const byCreation = (a: Question, b: Question) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0)

function sentKey(id: string, conflict: Conflict | undefined) {
  return conflict ? 'conflict:' + id : id
}

function openEntries(snapshot: Snapshot | null = read(view), resolved: string[] = read(sent), submitted?: Entry) {
  return groupEntries(snapshot?.projects ?? [], resolved, submitted).flatMap(group => group.entries)
}

function readFoldedProjects() {
  // Older or hand-edited data may have a different shape; unreadable state defaults to all expanded (REQ-3).
  const saved: unknown = read(foldedProjects)
  return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
}

function expandedEntries(entries: Entry[], folded: string[]) {
  return entries.filter(entry => !folded.includes(entry.project.id))
}

function setProjectExpanded(projectId: string, expanded: boolean) {
  const folded = readFoldedProjects()
  if (!expanded && folded.includes(projectId)) return
  set(foldedProjects, expanded ? folded.filter(id => id !== projectId) : [...folded, projectId])
}

// A tapped notice stays in the view but is not listed, unless the last reading failed: in doubt it shows.
const tabNoticesOf = (project: ProjectView) =>
  (project.avisos_pestana ?? []).filter(item => !item.tocado || read(error))
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since))

function groupEntries(projects: ProjectView[], resolved: string[], submitted?: Entry) {
  const groups = projects.map(project => {
    const questions = [...project.questions, ...project.conflicts]
    // The worker may remove the submitted question before acknowledging the reply.
    if (submitted?.project.id === project.id && !questions.some(item => item.msg_id === submitted.item.msg_id)) {
      questions.splice(project.questions.length, 0, submitted.item)
    }
    const entries = questions.sort(byCreation).flatMap((item): Entry[] => {
      const id = JSON.stringify([project.id, item.msg_id])
      const conflict = 'answers' in item ? item : undefined
      return resolved.includes(sentKey(id, conflict)) ? [] : [{ id, project, item, conflict }]
    })
    return { project, entries }
  })
  const oldest = ({ project, entries }: typeof groups[number]) => Math.min(
    entries[0] ? (Date.parse(entries[0].item.created_at) || 0) : Infinity,
    ...tabNoticesOf(project).slice(0, 1).map(item => Date.parse(item.since))
  )
  return groups.sort((a, b) => oldest(a) - oldest(b))
}

export default function Panel() {
  const snapshot = read(view)
  const projects = snapshot?.projects ?? []
  const groups = groupEntries(projects, read(sent))
  const entries = groups.flatMap(group => group.entries)
  const folded = readFoldedProjects()
  const expanded = expandedEntries(entries, folded)
  const fallen = projects.flatMap(project => project.caidos.map((item: PanelFallen) => ({ project, item })))
  const suspended = projects.flatMap(project => project.suspendidos.map((item: PanelFallen) => ({ project, item })))
  const dormant = projects.flatMap(project => (project.dormidas ?? []).map((item: PanelFallen) => ({ project, item })))
  // Same rule as filterSnapshot in worker.ts: drop rows naming a question or conflict still in the view that `sent` hides.
  const shown = new Set(entries.map(entry => entry.id))
  const waiting = projects.flatMap(project => {
    const listed = new Set([...project.questions, ...project.conflicts].map(item => item.msg_id))
    return (project.en_espera ?? [])
      .filter(({ waiting_msg: msg }) => !msg || !listed.has(msg) || shown.has(JSON.stringify([project.id, msg])))
      .map(item => ({ project, item }))
  })
  const hasTurnBelow = [...waiting, ...fallen, ...suspended, ...dormant].some(row => row.item.te_toca)
  const selectedId = currentSelectedId()
  const index = expanded.findIndex(entry => entry.id === selectedId)
  if (index !== -1) return <Detail entries={expanded} index={index} />
  const foldedEntry = entries.find(entry => entry.id === selectedId)
  if (foldedEntry) return <Detail entries={[foldedEntry]} index={0} outsideQueue />
  const form = selectedId === null ? undefined : read(forms)[selectedId]
  const retained = selectedId === null ? undefined
    : (form?.submittedEntry ?? (read(openEntry)?.id === selectedId ? read(openEntry) ?? undefined : undefined))
  if (retained) return <Detail entries={[retained]} index={0} outsideQueue={folded.includes(retained.project.id)} />
  const noticeCount = (list: ProjectView[]) => list.reduce((sum, project) => sum + tabNoticesOf(project).length, 0)
  const hiddenNotices = noticeCount(projects.filter(project => folded.includes(project.id)))
  const total = entries.length + noticeCount(projects)
  const count = expanded.length + noticeCount(projects) - hiddenNotices
  const lineFila = selectedLineFila()
  if (lineFila) return <LineDetail fila={lineFila} showProject={lineProjectCount() > 1} pending={snapshot ? count : 0} />
  const hidden = entries.length - expanded.length + hiddenNotices
  const failed = projects.filter(project => project.error)
  const shownGroups = groups.filter(group => group.entries.length + tabNoticesOf(group.project).length > 0)
  // A provisional read is incomplete too; if Orca also truncated it, the recheck shows that.
  const truncated = Boolean(snapshot?.incomplete && !snapshot.checking)
  const partial = truncated || failed.length > 0
  const at = read(readAt)
  const channels = snapshot?.channels
  const isBotChannel = Boolean(botActivation(channels))
  // The hint of a tapped notice whose row is gone.
  const jumped = read(lastJump)?.row
  const orphan = jumped && !read(error) && tabNoticeOf(snapshot, jumped)?.tocado && hinted(jumped) ? jumped : null

  return <Stack gap="md">
    <Notice />
    <FailedSends />
    <UnresumedNotices />
    <ClosedNotices />
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Heading level={1}>
          {!snapshot || count === 0 ? 'Preguntas pendientes' : needsYou(count)}
        </Heading>
        <Row gap="xs">
          <IconButton icon="refresh" label="Actualizar" variant="ghost" disabled={read(loading)}
            onPress={() => { set(notice, null); void manual() }} />
          <IconButton icon="more" label="Configuración" variant="ghost" disabled={!channels}
            onPress={() => { set(settingsOpen, !read(settingsOpen)); set(notice, null) }} />
        </Row>
      </Row>
      {hidden > 0 && <Text muted size="xs">{hidden} {hidden === 1 ? 'plegada' : 'plegadas'}</Text>}
      {at !== null && <Text muted size="xs">Actualizado <RelativeTime key={at} at={at} muted /></Text>}
      {channels && <Text muted size="xs">{channelLine(channels)}</Text>}
      {channels && read(settingsOpen) && <ChannelSettings channels={channels} bot={snapshot?.bot} entries={entries} />}
    </Stack>
    <Separator />
    {!snapshot && read(loading) && <Spinner label="Leyendo proyectos" />}
    {read(error) && <Callout tone="danger" title="No se pudo actualizar">
      <Stack gap="xs">
        <Text>{read(error)}</Text>
        {snapshot && <Text muted>Mostrando la última lectura.</Text>}
      </Stack>
    </Callout>}
    {partial && <Callout tone="warning" title="No pude leer todo">
      <Stack gap="xs">
        {truncated && <Text>Orca devolvió una lista incompleta de proyectos o workspaces.</Text>}
        {failed.map(project => <Text key={project.id}>{project.name} · {project.error}</Text>)}
      </Stack>
    </Callout>}
    {snapshot?.checking && !read(error) && <Callout tone="neutral" title="Comprobando las pestañas">
      <Text>El plugin recién arranca. En unos segundos vuelve a mirar, antes de dar una pestaña por cerrada.</Text>
    </Callout>}
    {channels && <ChannelWarning channels={channels} />}
    {isBotChannel && read(botError)?.place === 'top' && <Callout tone="danger" title="No se pudo completar la acción del bot"><Text>{read(botError)!.message}</Text></Callout>}
    {snapshot?.bot && <BotPending pending={snapshot.bot.pending} entries={entries} isBot={isBotChannel} />}
    {orphan && <Elsewhere row={orphan} />}
    {/* Folded projects still have pending work, so an all-folded queue is not an empty state. */}
    {snapshot && total === 0 && !partial && !snapshot.checking && !read(error) && (hasTurnBelow
      ? <EmptyState icon="bell" title="Te toca algo más abajo" description="Abrí los grupos que dicen «te toca»." />
      : !orphan && <EmptyState icon="check" title="Nadie te necesita" description="No hay preguntas ni conflictos abiertos." />)}
    {shownGroups.length > 0 && <Stack gap="lg">
      {shownGroups.map(({ project, entries }) => {
        const open = !folded.includes(project.id)
        // Orca does not break long words, so an unbroken run would be drawn over the fold button.
        const label = project.name.replace(/[^\s-]{25,}/g, run => `${safeSlice(run, 23)}…`)
        return <Stack key={project.id} gap="xs">
          <Row justify="between" align="center">
            <Box grow minWidth={0}>
              <Heading level={3}>{`${label} · ${tabNoticesOf(project).length + entries.length}`}</Heading>
            </Box>
            <IconButton icon={open ? 'collapse' : 'expand'} size="sm" variant="ghost"
              label={`${open ? 'Plegar' : 'Desplegar'} ${project.name}`} onPress={() => setProjectExpanded(project.id, !open)} />
          </Row>
          {open && <List label={project.name}>
            {tabNoticesOf(project).map(item => <TabNoticeRow key={tabNoticeKey(item)} item={item} />)}
            {entries.map(entry => <QuestionRow key={entry.id} entry={entry} />)}
          </List>}
        </Stack>
      })}
    </Stack>}
    {/* muted: card is the panel's own color in many themes. Under about 340 px, paddingX="md" cuts «te toca N» in Dormida. */}
    {[waiting, fallen, suspended, dormant].some(rows => rows.length > 0) &&
    <Box background="muted" border radius="md" paddingX="md" paddingY="lg" gap="md">
      <Heading level={3}>Trabajos quietos</Heading>
      {waiting.length > 0 && <Collapsible title={marked('En espera', waiting)}
        open={read(waitingOpen)} onChange={open => { set(notice, null); set(waitingOpen, open) }}>
        {read(waitingOpen) && <List label="Trabajos en espera">
          {waiting.map(({ project, item }) =>
            <ListItem key={fallenKey(project.id, item.run)}>
              <Box gap="xs" paddingY="xs" grow minWidth={0}>
                <Text size="xs" weight="medium">{fallenName(project, item)}</Text>
                <TurnLine turn={item.te_toca} />
                <Text size="xs">{item.waiting}</Text>
              </Box>
            </ListItem>
          )}
        </List>}
      </Collapsible>}
      {fallen.length > 0 && <Collapsible title={marked('Cerrada, no sigue sola', fallen)}
        description="Los mensajes esperan hasta que la abras."
        open={read(fallenOpen)} onChange={open => { set(notice, null); set(fallenOpen, open) }}>
        {read(fallenOpen) && <List label="Trabajos con pestaña cerrada">
          {fallen.map(({ project, item }) =>
            <FallenRow key={fallenKey(project.id, item.run)} project={project} item={item} hint={FALLEN_REOPEN_HINT} />
          )}
        </List>}
      </Collapsible>}
      {suspended.length > 0 && <Collapsible title={marked('Suspendido', suspended)}
        open={read(suspendedOpen)} onChange={open => { set(notice, null); set(suspendedOpen, open) }}>
        {read(suspendedOpen) && <List label="Trabajos suspendidos">
          {suspended.map(({ project, item }) =>
            <FallenRow key={fallenKey(project.id, item.run)} project={project} item={item} hint={SUSPENDED_REOPEN_HINT} />
          )}
        </List>}
      </Collapsible>}
      {dormant.length > 0 && <Collapsible title={marked('Dormida, se despierta sola', dormant)}
        description="Sigue cuando le llega un mensaje."
        open={read(dormantOpen)} onChange={open => { set(notice, null); set(dormantOpen, open) }}>
        {read(dormantOpen) && <List label="Trabajos con pestaña dormida">
          {dormant.map(({ project, item }) =>
            <FallenRow key={fallenKey(project.id, item.run)} project={project} item={item} hint={DORMANT_HINT} />
          )}
        </List>}
      </Collapsible>}
    </Box>}
    <LineSection />
  </Stack>
}
