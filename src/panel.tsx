import { atom, Badge, Button, Card, EmptyState, Heading, plugin, read, RelativeTime,
  Row, set, Spinner, Stack, Text } from 'orca'
import type { PanelContext } from 'orca'
import type { Question, Snapshot } from './protocol'

const view = atom<Snapshot | null>(null)
const loading = atom(false)
const error = atom('')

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

function QuestionCard({ item }: { item: Question }) {
  return <Stack gap="xs">
    <Text weight="medium">{item.question}</Text>
    <Row gap="xs" wrap>
      <Text muted size="sm">{item.orchestrator} · espera desde</Text>
      <RelativeTime at={Date.parse(item.created_at)} muted />
    </Row>
    {item.options && <Text>{item.options}</Text>}
  </Stack>
}

export default function Panel() {
  const snapshot = read(view)
  return <Stack gap="md">
    <Row justify="between" align="center" wrap>
      <Heading level={1}>Preguntas pendientes</Heading>
      <Button icon="refresh" size="sm" variant="outline" disabled={read(loading)} onPress={() => manual()}>
        Actualizar
      </Button>
    </Row>
    {read(loading) && <Spinner label="Leyendo proyectos" />}
    {read(error) && <Text tone="danger">{read(error)}</Text>}
    {snapshot?.incomplete && <Text tone="warning">Orca devolvió una lista incompleta de proyectos o workspaces.</Text>}
    {snapshot?.projects.length === 0 && <EmptyState title="Sin proyectos con supervisor registrado" />}
    {snapshot?.projects.map(project => <Stack key={project.id} gap="sm">
      <Heading level={2}>{project.name}</Heading>
      {project.error && <Text tone="danger">{project.error}</Text>}
      {!project.error && project.questions.length === 0 && <Text muted>Sin preguntas abiertas.</Text>}
      {project.questions.map(item => <Card key={item.msg_id}><QuestionCard item={item} /></Card>)}
      {project.caidos.map(item => <Card key={item.msg_id}>
        <Stack gap="xs">
          <Badge tone="warning">pestaña registrada ausente</Badge>
          <Text>{item.run} · {item.session ?? 'sin sesión'} · {item.profile ?? 'sin perfil'}</Text>
          <RelativeTime at={Date.parse(item.created_at)} muted />
        </Stack>
      </Card>)}
      {project.conflicts.length > 0 && <Heading level={3}>Conflictos</Heading>}
      {project.conflicts.map(item => <Card key={item.msg_id}>
        <Stack gap="xs">
          <Badge tone="warning">Respuestas en conflicto</Badge>
          <QuestionCard item={item} />
          {item.supervisor_answers.length > 0 && <Text>Supervisor · {item.supervisor_answers.join(' / ')}</Text>}
          {item.tab_answers.length > 0 && <Text>Orquestador · {item.tab_answers.join(' / ')}</Text>}
        </Stack>
      </Card>)}
    </Stack>)}
  </Stack>
}
