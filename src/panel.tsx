import { atom, Badge, Button, Collapsible, EmptyState, Heading, Input, plugin, RadioGroup, read, RelativeTime,
  Row, set, Spinner, Stack, Text, update } from 'orca'
import type { PanelContext } from 'orca'
import type { Question, ReplyInput, Snapshot } from './protocol'

const view = atom<Snapshot | null>(null)
const loading = atom(false)
const error = atom('')
const folded = atom<string[]>('proyectos-plegados', [], { persist: 'plugin' })
const expanded = atom<string | null>(null)
const sent = atom<string[]>([])
type ReplyForm = { selected?: string; draft?: string; free?: boolean; sending?: boolean; error?: string }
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

async function respond(id: string, input: ReplyInput) {
  if (read(forms)[id]?.sending || read(sent).includes(id)) return
  changeForm(id, { sending: true, error: '' })
  try {
    await plugin.request('responder', input)
    update(sent, previous => [...previous, id])
    update(forms, previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    update(expanded, previous => previous === id ? null : previous)
  } catch (cause) {
    changeForm(id, { sending: false, error: cause instanceof Error ? cause.message : 'No se pudo enviar la respuesta.' })
  }
}

function questionTitle(item: Question) {
  const question = item.question.replace(/\s+/g, ' ').trim()
  const excerpt = question.length > 72 ? question.slice(0, 71) + '…' : question
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(item.created_at)) / 60_000))
  const age = minutes < 60 ? minutes + ' m' : minutes < 1440 ? Math.floor(minutes / 60) + ' h'
    : Math.floor(minutes / 1440) + ' d'
  return [excerpt, item.orchestrator, age].join(' · ')
}

function QuestionRow({ project, item }: { project: string; item: Question }) {
  const id = JSON.stringify([project, item.msg_id])
  const { selected = '', draft = '', free = false, sending = false, error = '' } = read(forms)[id] ?? {}
  const open = read(expanded) === id
  const hasOptions = item.options.length > 0
  const selection = item.options.includes(selected) ? selected : ''
  const reply = (body: string) => respond(id, { project, msg_id: item.msg_id, action: 'reply', body })
  async function focus(terminal: string) {
    changeForm(id, { error: '' })
    try {
      const result = await plugin.request('ir-a-pestana', { terminal })
      if (!result.focused) changeForm(id, { error: 'No se pudo enfocar la pestaña.' })
    } catch (cause) {
      changeForm(id, { error: cause instanceof Error ? cause.message : 'No se pudo enfocar la pestaña.' })
    }
  }
  const freeReply = (free || !hasOptions) && <Stack gap="xs">
    <Input label="Respuesta" value={draft} disabled={sending} onChange={value => changeForm(id, { draft: value })} />
    <Text muted size="sm">El orquestador puede repreguntar.</Text>
    <Button size="sm" disabled={sending || !draft.trim()} onPress={() => reply(draft)}>
      {hasOptions ? 'Enviar respuesta' : 'Enviar'}
    </Button>
  </Stack>

  return <Collapsible key={item.msg_id} title={questionTitle(item)} open={open} disabled={sending}
    onChange={value => set(expanded, value ? id : null)}>
    {open && <Stack gap="xs">
      <Text weight="medium">{item.question}</Text>
      {item.context && <Text>{item.context}</Text>}
      <Text muted size="sm">{item.orchestrator}</Text>
      {hasOptions && <RadioGroup label="Opciones" options={item.options.map(value => ({ value, label: value }))}
        value={selection} disabled={sending} onChange={value => changeForm(id, { selected: value })} />}
      <Row gap="xs" wrap>
        {hasOptions && <Button size="sm" disabled={sending || !selection} onPress={() => reply(selection)}>Enviar</Button>}
        <Button size="sm" variant="outline" disabled={sending || item.terminal === null}
          onPress={() => { if (item.terminal !== null) return focus(item.terminal) }}>
          Ir a la pestaña
        </Button>
        <Button size="sm" variant="outline" disabled={sending}
          onPress={() => respond(id, { project, msg_id: item.msg_id, action: 'resuelta' })}>
          Ya resuelta
        </Button>
      </Row>
      {hasOptions ? <Collapsible key="otra-respuesta" title="Otra respuesta" open={free} disabled={sending}
        onChange={value => changeForm(id, { free: value })}>{freeReply}</Collapsible> : freeReply}
      {error && <Text tone="danger">{error}</Text>}
    </Stack>}
  </Collapsible>
}

export default function Panel() {
  const snapshot = read(view)
  const resolved = read(sent)
  const projects = snapshot?.projects.map(project => ({
    ...project,
    questions: project.questions.filter(item => !resolved.includes(JSON.stringify([project.id, item.msg_id])))
  })) ?? []
  const count = projects.reduce((sum, project) => sum + project.questions.length + project.conflicts.length, 0)
  const hasPending = count > 0 || projects.some(project => project.caidos.length > 0)
  const hidden = read(folded)
  return <Stack gap="md">
    <Row justify="between" align="center" wrap>
      <Heading level={1}>{snapshot ? 'Te esperan ' + count : 'Preguntas pendientes'}</Heading>
      <Button icon="refresh" size="sm" variant="outline" disabled={read(loading)} onPress={() => manual()}>
        Actualizar
      </Button>
    </Row>
    {read(loading) && <Spinner label="Leyendo proyectos" />}
    {read(error) && <Text tone="danger">{read(error)}</Text>}
    {snapshot?.incomplete && <Text tone="warning">Orca devolvió una lista incompleta de proyectos o workspaces.</Text>}
    {projects.filter(project => project.error).map(project =>
      <Text key={project.id} tone="danger">{project.name} · {project.error}</Text>)}
    {snapshot && !hasPending && <EmptyState title="Sin preguntas abiertas" />}
    {projects.map(project => {
      const counts = [
        [project.questions.length, 'pregunta'], [project.conflicts.length, 'conflicto'], [project.caidos.length, 'caído']
      ] as const
      const labels = counts.filter(([total]) => total > 0)
        .map(([total, name]) => total + ' ' + name + (total === 1 ? '' : 's'))
      if (!labels.length) return null
      return <Collapsible key={project.id} title={[project.name, ...labels].join(' · ')}
        open={!hidden.includes(project.id)} onChange={open => update(folded, previous =>
          open ? previous.filter(id => id !== project.id) : [...previous, project.id])}>
        {project.questions.map(item => <QuestionRow key={item.msg_id} project={project.id} item={item} />)}
        {project.conflicts.map(item => <Row key={item.msg_id} gap="xs" wrap>
          <Badge tone="warning">Respuestas en conflicto</Badge>
          <Text>{item.question}</Text>
          <Text muted>{item.orchestrator}</Text>
          <RelativeTime at={Date.parse(item.created_at)} muted />
          {item.supervisor_answers.length > 0 && <Text>Supervisor · {item.supervisor_answers.join(' / ')}</Text>}
          {item.tab_answers.length > 0 && <Text>Orquestador · {item.tab_answers.join(' / ')}</Text>}
        </Row>)}
        {project.caidos.map(item => <Row key={item.msg_id} gap="xs" wrap>
          <Badge tone="warning">pestaña registrada ausente</Badge>
          <Text>{item.run} · {item.session ?? 'sin sesión'} · {item.profile ?? 'sin perfil'}</Text>
          <RelativeTime at={Date.parse(item.created_at)} muted />
        </Row>)}
      </Collapsible>
    })}
  </Stack>
}
