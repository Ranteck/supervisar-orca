import { atom, Badge, Box, Button, Callout, Card, Collapsible, EmptyState, Heading, IconButton, Input,
  KeyValue, List, ListItem, Markdown, plugin, read, RelativeTime, Row, Separator, set, Spinner, Stack,
  Text, Toolbar, update } from 'orca'
import type { PanelContext, PluginRequests } from 'orca'
import type { BotStatus, Conflict, ProjectView, Question, Reason, ReplyInput, Snapshot } from './protocol'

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
// Named and persisted so a remounted panel keeps the open question; panel.check.ts seeds it.
const selected = atom<{ id: string; at: number } | null>('selected', null, { persist: 'plugin' })
const lastOpened = atom<string | null>(null)
const confirming = atom<string | null>(null)
const notice = atom<string | null>(null)
// Keys from sentKey: a reply to a question does not hide a later conflict on the same msg_id.
const sent = atom<string[]>([])
const drafts = atom<Record<string, string>>('drafts', {}, { persist: 'plugin' })
type ReplyForm = {
  sending?: boolean; action?: ReplyInput['action']; error?: string; errorTitle?: string
  submittedEntry?: Entry
}
const forms = atom<Record<string, ReplyForm>>({})
const botBusy = atom(false)
const botError = atom('')

async function refresh(signal: AbortSignal, requested = false) {
  set(loading, true)
  try {
    const snapshot = await plugin.request('pendientes', { refresh: requested }, { signal })
    if (!signal.aborted) {
      set(view, snapshot)
      set(error, '')
      set(readAt, Date.now())
    }
  } catch (cause) {
    if (!signal.aborted) set(error, cause instanceof Error ? cause.message : 'No se pudo actualizar el panel.')
  } finally {
    if (!signal.aborted) {
      set(confirming, null)
      set(loading, false)
    }
  }
}

let manual: () => Promise<void>
export function setup({ signal, subscriptions }: PanelContext) {
  let changedWhileLoading = false
  async function readLatest(requested = false) {
    do {
      changedWhileLoading = false
      await refresh(signal, requested)
      requested = false
    } while (changedWhileLoading && !signal.aborted)
  }
  manual = () => readLatest(true)
  subscriptions.push(plugin.on('pendientes.changed', () => {
    set(confirming, null)
    if (read(loading)) changedWhileLoading = true
    else void readLatest()
  }))
  void readLatest()
}

// Changing questions ends the previous notice and any pending "Ya resuelta" confirmation.
function go(id: string | null) {
  set(notice, null)
  set(confirming, null)
  set(selected, id === null ? null : { id, at: Date.now() })
  if (id !== null) set(lastOpened, id)
}

function changeForm(id: string, patch: ReplyForm) {
  set(notice, null)
  update(forms, previous => ({ ...previous, [id]: { ...previous[id], ...patch } }))
}

function changeDraft(id: string, value: string) {
  set(notice, null)
  update(drafts, previous => ({ ...previous, [id]: cleanDraft(value) }))
}

async function respond(entry: Entry, input: ReplyInput) {
  const { id } = entry
  if (read(forms)[id]?.sending || read(sent).includes(sentKey(id, entry.conflict))) return
  set(confirming, null)
  changeForm(id, { sending: true, action: input.action, error: '', submittedEntry: entry })
  try {
    const result = await plugin.request('responder', input)
    if (!result.ok) {
      changeForm(id, {
        sending: false,
        error: result.message,
        errorTitle: 'No se pudo confirmar el envío'
      })
      return
    }
    const entries = groupEntries(read(view)?.projects ?? [], read(sent), entry).flatMap(group => group.entries)
    const index = entries.findIndex(item => item.id === id)
    update(sent, previous => [...previous, sentKey(id, entry.conflict)])
    update(drafts, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    update(forms, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    go(index === -1 ? null : entries[index + 1]?.id ?? null)
    set(notice, input.action === 'reply'
      ? `Enviado a ${entry.item.orchestrator}: «${input.body}»`
      : `Marcada como resuelta: «${title(entry.item.question)}»`)
  } catch (cause) {
    changeForm(id, {
      sending: false,
      error: cause instanceof Error ? cause.message : 'No se pudo enviar la respuesta.',
      errorTitle: input.action === 'reply' ? 'No se envió' : 'No se pudo marcar como resuelta'
    })
  }
}

function cleanDraft(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 500)
}

/** Up to the first sentence end or line break, at most 90 characters cut at a word. */
function title(question: string) {
  const text = question.trim()
  const end = text.search(/\n|(?<=[\s\S]{14})(?:\.(?= [\p{Lu}¿¡]|$)|[?!](?=\s|$))/u)
  const head = (end === -1 ? text : text.slice(0, text[end] === '\n' ? end : end + 1)).trim()
  if (head.length <= 90) return head
  const cut = head.slice(0, 89)
  const space = cut.lastIndexOf(' ')
  return (space > 0 ? cut.slice(0, space) : cut).trimEnd() + '…'
}

const isOld = (at: number) => Date.now() - at > DAY

function Notice() {
  const text = read(notice)
  return text ? <Callout tone="success"><Text>{text}</Text></Callout> : null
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

async function controlBot(input: PluginRequests['bot']['input']) {
  if (read(botBusy)) return
  set(botBusy, true)
  set(botError, '')
  try {
    const { saved: _saved, ...bot } = await plugin.request('bot', input)
    update(view, snapshot => snapshot && { ...snapshot, bot })
  } catch (cause) {
    set(botError, cause instanceof Error ? cause.message : 'No se pudo actualizar el bot.')
  } finally {
    set(botBusy, false)
  }
}

function BotControls({ bot, entries }: { bot: BotStatus; entries: Entry[] }) {
  const busy = read(botBusy)
  const error = read(botError)
  return <Stack gap="xs">
    <Row gap="xs" align="center" wrap>
      <Button size="sm" disabled={busy} onPress={() => controlBot({ away: !bot.away })}>Fuera de la PC</Button>
      <Text muted size="sm">{bot.away ? 'Encendido' : 'Apagado'}</Text>
      <Button size="sm" variant="ghost" disabled={busy}
        onPress={() => controlBot({ newChat: true })}>Reiniciar chat del bot</Button>
    </Row>
    {error && <Callout tone="danger" title="No se pudo completar la acción del bot"><Text>{error}</Text></Callout>}
    {bot.pending.map(({ msgId, state, reason }) => {
      const entry = entries.find(({ item }) => item.msg_id === msgId)
      const { label, detail } = botStates[state]
      return <Callout key={msgId} tone="warning" title={label}>
        <Stack gap="xs">
          <Text>{entry ? title(entry.item.question) : msgId}</Text>
          <Text muted size="sm">{reason ? botReasons[reason] : detail}</Text>
          {state === 'envio_sin_confirmar' && <Row>
            <Button size="sm" disabled={busy} onPress={() => controlBot({ retry: msgId })}>Reintentar</Button>
          </Row>}
        </Stack>
      </Callout>
    })}
  </Stack>
}

function QuestionRow({ entry }: { entry: Entry }) {
  const { item, conflict, id } = entry
  const at = Date.parse(item.created_at)
  return <ListItem current={read(lastOpened) === id} onPress={() => go(id)}>
    <Box direction="row" align="center" gap="xs" grow minWidth={0}>
      <Box grow minWidth={0}>
        <Text truncate>{item.question.replace(/\s+/g, ' ').trim()}</Text>
      </Box>
      <Box shrink={false} maxWidth="35%">
        <Text muted size="sm" truncate>{item.orchestrator.replace(/^orq-/, '')}</Text>
      </Box>
      {conflict && <Box shrink={false}><Badge tone="danger">Conflicto</Badge></Box>}
      <Box shrink={false}>
        <RelativeTime at={at} format="duration" tone={isOld(at) ? 'warning' : undefined} />
      </Box>
    </Box>
  </ListItem>
}

const PATH = /^(?:[\w.@~-]+\/)+[\w.@~-]+$|^\/(?:[\w.@~-]+\/)*[\w.@~-]+$/

function Detail({ entries, index }: { entries: Entry[]; index: number }) {
  const entry = entries[index]
  const { id, project, item, conflict } = entry
  const draft = read(drafts)[id] ?? ''
  const { error = '', errorTitle = '', sending = false, action } = read(forms)[id] ?? {}
  const next = entries[index + 1]?.id ?? null
  const send = (body: string) => {
    if (!sending && body.trim()) return respond(entry, { project: project.id, msg_id: item.msg_id, action: 'reply', body })
  }
  const terminal = item.terminal
  async function focus() {
    if (terminal === null) return
    const failed = (message: string) => changeForm(id, { error: message, errorTitle: 'No se pudo ir a la pestaña' })
    changeForm(id, { error: '' })
    try {
      const result = await plugin.request('ir-a-pestana', { terminal })
      if (!result.focused) failed('No se pudo enfocar la pestaña.')
    } catch (cause) {
      failed(cause instanceof Error ? cause.message : 'No se pudo enfocar la pestaña.')
    }
  }
  const heading = title(item.question)
  const more = heading !== item.question.trim()
  const context = item.context.trim()
  const isPath = PATH.test(context)
  const at = Date.parse(item.created_at)

  return <Box height="100%">
    <Box grow scroll="y" gap="sm">
      <Notice />
      <Toolbar label="Navegación">
        <Button variant="ghost" disabled={sending} onPress={() => go(null)}>← Pendientes</Button>
        <Text>{index + 1} / {entries.length}</Text>
        <IconButton icon="collapse" label="Anterior" variant="ghost" disabled={sending || index === 0}
          onPress={() => go(entries[index - 1].id)} />
        <IconButton icon="expand" label="Siguiente" variant="ghost" disabled={sending || next === null}
          onPress={() => go(next)} />
      </Toolbar>
      <Heading level={2}>{heading}</Heading>
      <Row gap="xs" align="center" wrap>
        <Text muted size="sm">
          {project.name} · {item.orchestrator} ·{' '}
          <RelativeTime at={at} format="long" muted={!isOld(at)} tone={isOld(at) ? 'warning' : undefined} />
        </Text>
        {conflict && <Badge tone="danger">Conflicto</Badge>}
        <Button size="sm" icon="terminal" variant="ghost" disabled={sending || terminal === null}
          onPress={focus}>Ir a la pestaña</Button>
      </Row>
      <Separator />
      {(more || (context && !isPath)) && <Card>
        <Stack gap="sm">
          {more && <Markdown content={item.question} />}
          {context && !isPath && <Markdown content={context} />}
        </Stack>
      </Card>}
      {isPath && <KeyValue items={[{ label: 'Contexto', value: context, code: true }]} />}
      {conflict && <Stack gap="sm">
        <Callout tone="warning" title="Respondieron distinto">
          <Text>
            {item.options.length ? 'Tocá la opción que vale o escribí otra respuesta' : 'Escribí la respuesta que vale'}
            : le llega al orquestador como definitiva. Si ya está resuelto, "Ya resuelta" lo saca de acá sin avisarle.
          </Text>
        </Callout>
        <KeyValue items={conflict.answers.map(answer => ({
          label: originLabel[answer.origin],
          value: answer.text
        }))} />
      </Stack>}
      {item.options.length ? <Stack gap="xs">
        <Text muted size="sm">Opciones · tocá una para enviarla</Text>
        <Box border radius="md">
          <List label="Opciones">{item.options.map((option, i) =>
            <ListItem key={i} icon={i === item.recommended ? 'star' : undefined}
              disabled={sending} onPress={() => send(option)}>
              <Box direction="row" grow justify="between" align="center" gap="xs">
                <Text>{option}</Text>
                {i === item.recommended && <Text muted size="sm">Recomendada</Text>}
              </Box>
            </ListItem>
          )}</List>
        </Box>
      </Stack> : item.options_text && <Text>{item.options_text}</Text>}
    </Box>
    <Box shrink={false} gap="xs">
      {error && <Callout tone="danger" title={errorTitle}><Text>{error}</Text></Callout>}
      <Stack gap="xs">
        <Separator />
        <Box direction="row" align="center" gap="xs">
          <Box grow minWidth={0}>
            <Input key={id} label="Respuesta" labelHidden placeholder={item.options.length ? 'O escribí otra respuesta' : 'Escribí tu respuesta'}
              value={draft} maxLength={500} disabled={sending}
              onChange={value => changeDraft(id, value)} onSubmit={value => send(cleanDraft(value))} />
          </Box>
          <Button size="sm" disabled={sending || !draft.trim()} onPress={() => send(cleanDraft(draft))}>
            {sending && action === 'reply' ? 'Enviando…' : 'Enviar'}
          </Button>
        </Box>
        <Row justify="end" gap="xs">
          {read(confirming) === id ? <>
            <Button size="sm" tone="danger" disabled={sending}
              onPress={() => respond(entry, { project: project.id, msg_id: item.msg_id, action: 'resuelta' })}>
              Confirmar
            </Button>
            <Button size="sm" variant="ghost" disabled={sending} onPress={() => set(confirming, null)}>Cancelar</Button>
          </> : <Button size="sm" variant="ghost" disabled={sending}
            tooltip="La saca del panel y del supervisor; el orquestador no recibe nada"
            onPress={() => { set(notice, null); set(confirming, id) }}>
            Ya resuelta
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

function groupEntries(projects: ProjectView[], resolved: string[], submitted?: Entry) {
  return projects.map(project => {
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
}

export default function Panel() {
  const snapshot = read(view)
  const projects = snapshot?.projects ?? []
  const groups = groupEntries(projects, read(sent))
  const entries = groups.flatMap(group => group.entries)
  const fallen = projects.flatMap(project => project.caidos.map((item: PanelFallen) => ({ project, item })))
  const selection = read(selected)
  const age = typeof selection?.at === 'number' ? Date.now() - selection.at : NaN
  const selectedId = selection && typeof selection.id === 'string' && age >= 0 && age < 30 * 60_000
    ? selection.id : null
  const index = entries.findIndex(entry => entry.id === selectedId)
  if (index !== -1) return <Detail entries={entries} index={index} />
  const form = selectedId === null ? undefined : read(forms)[selectedId]
  if (form?.submittedEntry && (form.sending || form.error)) {
    return <Detail entries={[form.submittedEntry]} index={0} />
  }
  const count = entries.length
  const failed = projects.filter(project => project.error)
  const partial = Boolean(snapshot?.incomplete) || failed.length > 0
  const at = read(readAt)

  return <Stack gap="md">
    <Notice />
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Heading level={1}>
          {!snapshot || count === 0 ? 'Preguntas pendientes' : count === 1 ? 'Te necesita 1' : 'Te necesitan ' + count}
        </Heading>
        <IconButton icon="refresh" label="Actualizar" variant="ghost" disabled={read(loading)}
          onPress={() => { set(notice, null); void manual() }} />
      </Row>
      {at !== null && <Text muted size="sm">Actualizado <RelativeTime at={at} muted /></Text>}
    </Stack>
    {!snapshot && read(loading) && <Spinner label="Leyendo proyectos" />}
    {read(error) && <Callout tone="danger" title="No se pudo actualizar">
      <Stack gap="xs">
        <Text>{read(error)}</Text>
        {snapshot && <Text muted>Mostrando la última lectura.</Text>}
      </Stack>
    </Callout>}
    {partial && <Callout tone="warning" title="No pude leer todo">
      <Stack gap="xs">
        {snapshot?.incomplete && <Text>Orca devolvió una lista incompleta de proyectos o workspaces.</Text>}
        {failed.map(project => <Text key={project.id}>{project.name} · {project.error}</Text>)}
      </Stack>
    </Callout>}
    {snapshot?.bot && <BotControls bot={snapshot.bot} entries={entries} />}
    {snapshot && count === 0 && !partial && !read(error) &&
      <EmptyState icon="check" title="Nadie te necesita" description="No hay preguntas ni conflictos abiertos." />}
    {groups.filter(group => group.entries.length > 0).map(({ project, entries }) =>
      <Stack key={project.id} gap="xs">
        <Text muted weight="medium">{project.name}</Text>
        <List label={project.name}>{entries.map(entry => <QuestionRow key={entry.id} entry={entry} />)}</List>
      </Stack>
    )}
    {fallen.length > 0 && <Collapsible title={'Sin nadie esperando · ' + fallen.length}
      description="Su orquestador se cayó; no suman al número"
      open={read(fallenOpen)} onChange={open => { set(notice, null); set(fallenOpen, open) }}>
      {read(fallenOpen) && fallen.map(({ project, item }) =>
        <Stack key={JSON.stringify([project.id, item.msg_id])} gap="xs">
          {(item.questions ?? []).map(question => <Text key={question.msg_id}>{question.question}</Text>)}
          <Text muted size="sm">
            {project.name} · {item.run} · {item.session ?? 'sin sesión'} · {item.profile ?? 'sin perfil'}
          </Text>
        </Stack>
      )}
    </Collapsible>}
  </Stack>
}
