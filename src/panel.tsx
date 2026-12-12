import { atom, Badge, Box, Button, Card, Collapsible, EmptyState, Heading, Input, KeyValue,
  List, ListItem, Markdown, plugin, read, RelativeTime, Row, set, Spinner, Stack, Text, update } from 'orca'
import type { PanelContext } from 'orca'
import type { Conflict, ProjectView, Question, ReplyInput, Snapshot } from './protocol'

type PanelQuestion = Question & { recommended?: number | null; options_text?: string }
type PanelFallen = ProjectView['caidos'][number] & { questions?: Question[] }
type Entry = { id: string; project: ProjectView; item: PanelQuestion; conflict?: Conflict }

const view = atom<Snapshot | null>(null)
const loading = atom(false)
const error = atom('')
const fallenOpen = atom(false)
const selected = atom<string | null>(null)
const sent = atom<string[]>([])
type ReplyForm = { draft?: string; sending?: boolean; error?: string; submittedEntry?: Entry }
const forms = atom<Record<string, ReplyForm>>({})

async function refresh(signal: AbortSignal, requested = false) {
  set(loading, true)
  try {
    const snapshot = await plugin.request('pendientes', { refresh: requested }, { signal })
    if (!signal.aborted) {
      set(view, snapshot)
      set(error, '')
    }
  } catch (cause) {
    if (!signal.aborted) set(error, cause instanceof Error ? cause.message : 'No se pudo actualizar el panel.')
  } finally {
    if (!signal.aborted) set(loading, false)
  }
}

let manual: () => Promise<void>
export function setup({ signal, subscriptions }: PanelContext) {
  manual = () => refresh(signal, true)
  subscriptions.push(plugin.on('pendientes.changed', () => {
    if (!read(loading)) void refresh(signal)
  }))
  void refresh(signal)
}

function changeForm(id: string, patch: ReplyForm) {
  update(forms, previous => ({ ...previous, [id]: { ...previous[id], ...patch } }))
}

async function respond(entry: Entry, input: ReplyInput, nextId: string | null) {
  const { id } = entry
  if (read(forms)[id]?.sending || read(sent).includes(id)) return
  changeForm(id, { sending: true, error: '', submittedEntry: entry })
  try {
    await plugin.request('responder', input)
    update(sent, previous => [...previous, id])
    update(forms, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    set(selected, nextId)
  } catch (cause) {
    changeForm(id, { sending: false, error: cause instanceof Error ? cause.message : 'No se pudo enviar la respuesta.' })
  }
}

function cleanDraft(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 500)
}

function QuestionRow({ entry }: { entry: Entry }) {
  const { item, conflict, id } = entry
  const at = Date.parse(item.created_at)
  return <ListItem onPress={() => set(selected, id)}>
    <Box direction="row" align="center" gap="xs" grow minWidth={0}>
      <Box shrink={false}><Text tone="warning">●</Text></Box>
      <Box grow minWidth={0}>
        <Text truncate>{item.orchestrator} · {item.question.replace(/\s+/g, ' ').trim()}</Text>
      </Box>
      {conflict && <Badge tone="warning">Conflicto</Badge>}
      <Box shrink={false}>
        <RelativeTime at={at} format="duration" tone={Date.now() - at > 86_400_000 ? 'warning' : undefined} />
      </Box>
    </Box>
  </ListItem>
}

function Detail({ entries, index }: { entries: Entry[]; index: number }) {
  const entry = entries[index]
  const { id, project, item, conflict } = entry
  const { draft = '', error = '', sending = false, submittedEntry } = read(forms)[id] ?? {}
  const replyDisabled = sending || Boolean(conflict)
  const next = entries[index + 1]?.id ?? null
  const send = (value: string) => {
    const body = cleanDraft(value)
    if (!replyDisabled && body.trim()) return respond(entry, { project: project.id, msg_id: item.msg_id, action: 'reply', body }, next)
  }
  const terminal = item.terminal
  async function focus() {
    if (terminal === null) return
    changeForm(id, { error: '' })
    try {
      const result = await plugin.request('ir-a-pestana', { terminal })
      if (!result.focused) changeForm(id, { error: 'No se pudo enfocar la pestaña.' })
    } catch (cause) {
      changeForm(id, { error: cause instanceof Error ? cause.message : 'No se pudo enfocar la pestaña.' })
    }
  }
  const context = /^(?:[\w.@~-]+\/)+[\w.@~-]+$|^\/(?:[\w.@~-]+\/)*[\w.@~-]+$/.test(item.context)
    ? '`' + item.context + '`' : item.context

  return <Box gap="sm">
    <Row justify="between" align="center">
      <Button variant="ghost" disabled={sending} onPress={() => set(selected, null)}>← Pendientes</Button>
      <Row gap="xs" align="center">
        <Text>{index + 1} / {entries.length}</Text>
        <Button tooltip="Anterior" variant="ghost" disabled={sending || index === 0}
          onPress={() => set(selected, entries[index - 1].id)}>↑</Button>
        <Button tooltip="Siguiente" variant="ghost" disabled={sending || next === null}
          onPress={() => set(selected, next)}>↓</Button>
      </Row>
    </Row>
    <Box gap="sm">
      <Heading level={1}>{item.question}</Heading>
      <Row><Badge tone="warning">{conflict ? 'Conflicto' : 'Te necesita'}</Badge></Row>
      <KeyValue items={[
        { label: 'Proyecto', value: project.name },
        { label: 'Orquestador', value: item.orchestrator }
      ]} />
      <Button size="sm" variant="outline" disabled={sending || terminal === null} onPress={focus}>
        Ir a la pestaña
      </Button>
      {context && <Card title="Contexto"><Markdown content={context} /></Card>}
      {conflict ? <Stack gap="xs">
        <Text>Supervisor · {conflict.supervisor_answers.join(' / ')}</Text>
        <Text>Orquestador · {conflict.tab_answers.join(' / ')}</Text>
      </Stack> : item.options.length ? <List label="Opciones">{item.options.map((option, i) =>
        <ListItem key={i}
          current={draft === option} disabled={sending} onPress={() => changeForm(id, { draft: cleanDraft(option) })}>
          <Box direction="row" grow justify="between" align="center" gap="xs">
            <Text>{option}</Text>
            {i === item.recommended && <Text tone="warning">★</Text>}
          </Box>
        </ListItem>
      )}</List> : item.options_text && <Text>{item.options_text}</Text>}
    </Box>
    <Box shrink={false} gap="xs">
      {(!conflict || (submittedEntry && (sending || error))) && <Stack gap="xs">
        <Box direction="row" align="center" gap="xs">
          <Box grow minWidth={0}>
            <Input key={id} label="Respuesta" labelHidden placeholder="Respondé o elegí una opción"
              value={draft} maxLength={500} disabled={replyDisabled}
              onChange={value => changeForm(id, { draft: cleanDraft(value) })} onSubmit={send} />
          </Box>
          <Button size="sm" disabled={replyDisabled || !draft.trim()} onPress={() => send(draft)}>Enviar</Button>
        </Box>
        <Row>
          <Button size="sm" variant="ghost" disabled={replyDisabled}
            onPress={() => respond(entry, { project: project.id, msg_id: item.msg_id, action: 'resuelta' }, next)}>
            Ya resuelta
          </Button>
        </Row>
      </Stack>}
      {error && <Text tone="danger">{error}</Text>}
    </Box>
  </Box>
}

export default function Panel() {
  const snapshot = read(view)
  const projects = snapshot?.projects ?? []
  const resolved = read(sent)
  const groups = projects.map(project => ({
    project,
    entries: [...project.questions, ...project.conflicts].flatMap((item): Entry[] => {
      const id = JSON.stringify([project.id, item.msg_id])
      return resolved.includes(id) ? [] : [{
        id, project, item, conflict: 'supervisor_answers' in item ? item : undefined
      }]
    })
  }))
  const entries = groups.flatMap(group => group.entries)
  const fallen = projects.flatMap(project => project.caidos.map((item: PanelFallen) => ({ project, item })))
  const selectedId = read(selected)
  const index = entries.findIndex(entry => entry.id === selectedId)
  if (index !== -1) return <Detail entries={entries} index={index} />
  const form = selectedId === null ? undefined : read(forms)[selectedId]
  if (form?.submittedEntry && (form.sending || form.error)) {
    return <Detail entries={[form.submittedEntry]} index={0} />
  }

  return <Stack gap="md">
    <Row justify="between" align="center" wrap>
      <Heading level={1}>{snapshot ? 'Te necesitan ' + entries.length : 'Preguntas pendientes'}</Heading>
      <Button icon="refresh" size="sm" variant="outline" disabled={read(loading)} onPress={() => manual()}>
        Actualizar
      </Button>
    </Row>
    {read(loading) && <Spinner label="Leyendo proyectos" />}
    {read(error) && <Text tone="danger">{read(error)}</Text>}
    {snapshot?.incomplete && <Text tone="warning">Orca devolvió una lista incompleta de proyectos o workspaces.</Text>}
    {projects.filter(project => project.error).map(project =>
      <Text key={project.id} tone="danger">{project.name} · {project.error}</Text>)}
    {snapshot && entries.length === 0 && <EmptyState title="Sin preguntas abiertas" />}
    {groups.filter(group => group.entries.length > 0).map(({ project, entries }) =>
      <Stack key={project.id} gap="xs">
        <Text muted weight="medium">{project.name}</Text>
        <List>{entries.map(entry => <QuestionRow key={entry.id} entry={entry} />)}</List>
      </Stack>
    )}
    {fallen.length > 0 && <Collapsible title={'Sin nadie esperando · ' + fallen.length}
      open={read(fallenOpen)} onChange={open => set(fallenOpen, open)}>
      {read(fallenOpen) && fallen.map(({ project, item }) =>
        <Stack key={JSON.stringify([project.id, item.msg_id])} gap="xs">
          <Text weight="medium">{project.name} · {item.run}</Text>
          <Text muted>{item.session ?? 'sin sesión'} · {item.profile ?? 'sin perfil'}</Text>
          {(item.questions ?? []).map(question => <Text key={question.msg_id}>{question.question}</Text>)}
        </Stack>
      )}
    </Collapsible>}
  </Stack>
}
