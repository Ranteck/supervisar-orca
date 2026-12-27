import { atom, Badge, Box, Button, Callout, Collapsible, Heading, List, ListItem, plugin, read,
  RelativeTime, Row, Separator, set, Spinner, Stack, Text, Toolbar } from 'orca'
import type { OrcaNode, PanelContext } from 'orca'
import type { Linea, LineaAgente, LineaConsumo, LineaFila, LineaTrabajo } from './protocol'

export type LineaTiempos = Pick<LineaTrabajo['tiempos'], 'trabajando_s' | 'respuesta_s' | 'quieto_s' | 'sin_causa_s'>

const SEGMENTS = [
  { key: 'trabajando_s', label: 'trabajando', tone: 'success' },
  { key: 'respuesta_s', label: 'espera respuesta', tone: 'warning' },
  { key: 'quieto_s', label: 'quieto', tone: 'danger' },
  { key: 'sin_causa_s', label: 'sin causa', tone: 'muted' }
] as const

const INCOMPLETE = 'Orca ya no guarda los workers de este trabajo.'
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']

const AGENT_STATE_LABEL: Record<Exclude<LineaAgente['estado'], null>, string> = {
  trabajando: 'trabajando',
  terminado: 'terminado',
  // The badge carries "Sin entregar"; the plan forbids repeating the state in words.
  sin_entregar: '',
  'en curso': 'en curso',
  traspasada: 'traspasada',
  terminada: 'terminada'
}

const lineOpen = atom(false)
const lineData = atom<Linea | null>(null)
const lineLoading = atom(false)
const lineError = atom('')
const lineSelectedKey = atom<string | null>(null)

let lineSignal: AbortSignal | undefined
let lineSequence = 0
let lineChangedWhileLoading = false

export const lineKey = (fila: Pick<LineaFila, 'project' | 'run'>) => JSON.stringify([fila.project, fila.run])

export const needsYou = (count: number) => count === 1 ? 'Te necesita 1' : 'Te necesitan ' + count

export function jobName(projectName: string, intent: string): string {
  return intent.replace(/^intent\//, '').replace(/\/?intent\.md$/, '') || projectName
}

export function shares(tiempos: LineaTiempos): [number, number, number, number] {
  const values: [number, number, number, number] = [
    Math.max(0, tiempos.trabajando_s),
    Math.max(0, tiempos.respuesta_s),
    Math.max(0, tiempos.quieto_s),
    Math.max(0, tiempos.sin_causa_s)
  ]
  const total = values[0] + values[1] + values[2] + values[3]
  if (total <= 0) return [0, 0, 0, 0]

  const exact = values.map(value => (value / total) * 100)
  const result = exact.map((pct, i) => (values[i] > 0 ? Math.max(1, Math.floor(pct)) : 0))
  let diff = 100 - result.reduce((sum, n) => sum + n, 0)

  if (diff > 0) {
    const order = [0, 1, 2, 3]
      .filter(i => values[i] > 0)
      .sort((a, b) => (exact[b] - Math.floor(exact[b])) - (exact[a] - Math.floor(exact[a])))
    for (let k = 0; diff > 0; k = (k + 1) % order.length) {
      result[order[k]]++
      diff--
    }
  } else if (diff < 0) {
    while (diff < 0) {
      const candidates = [0, 1, 2, 3]
        .filter(i => result[i] > 1)
        .sort((a, b) => (result[b] - exact[b]) - (result[a] - exact[a]) || result[b] - result[a])
      if (candidates.length === 0) break
      result[candidates[0]]--
      diff++
    }
  }
  return result as [number, number, number, number]
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return 'sin datos'
  const rounded = Math.max(0, Math.round(seconds))
  if (rounded < 60) return `${rounded} s`
  const whole = rounded
  if (whole < 3600) return `${Math.floor(whole / 60)} min`
  if (whole < 86_400) {
    const hours = Math.floor(whole / 3600)
    const mins = Math.floor((whole % 3600) / 60)
    return mins === 0 ? `${hours} h` : `${hours} h ${mins} min`
  }
  const days = Math.floor(whole / 86_400)
  const hours = Math.floor((whole % 86_400) / 3600)
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`
}

function formatDecimal(value: number, digits: number): string {
  return value.toFixed(digits).replace(/\.0$/, '').replace('.', ',')
}

function formatTokens(count: number): string {
  if (count >= 999_500) return `${formatDecimal(count / 1_000_000, 1)} M`
  if (count >= 100_000) return `${Math.round(count / 1_000)} mil`
  if (count >= 1_000) return `${formatDecimal(count / 1_000, 1)} mil`
  return String(Math.round(count))
}

function formatUsd(usd: number): string {
  return `USD ${usd.toFixed(2).replace('.', ',')}`
}

function formatCost(consumo: LineaConsumo): string {
  if (consumo.costo_usd === null) return 'sin datos'
  return consumo.parcial ? `${formatUsd(consumo.costo_usd)} · parcial` : formatUsd(consumo.costo_usd)
}

function formatTokenSummary(consumo: LineaConsumo): string {
  const total = consumo.entrada === null || consumo.salida === null
    ? 'sin datos'
    : formatTokens(consumo.entrada + consumo.salida)
  if (total === 'sin datos' && consumo.cache === null) return 'sin datos'
  // «parcial» sticks to the last number, never after a «sin datos».
  const partial = consumo.parcial ? ' · parcial' : ''
  return consumo.cache === null
    ? `${total}${partial} (caché: sin datos)`
    : `${total} (${formatTokens(consumo.cache)} de caché)${partial}`
}

function formatAgentCost(consumo: LineaConsumo): string {
  const missingTokens = consumo.entrada === null || consumo.salida === null
  if (missingTokens && consumo.costo_usd === null) return 'sin datos'
  const tokens = missingTokens ? 'sin datos' : formatTokens(consumo.entrada! + consumo.salida!)
  if (consumo.costo_usd === null) return `${tokens}${consumo.parcial ? ' · parcial' : ''} · sin datos`
  return `${tokens} · ${formatCost(consumo)}`
}

function formatShortDate(iso: string): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return 'sin datos'
  const date = new Date(at)
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`
}

function formatMarks(marcas: LineaTrabajo['marcas']): string {
  const parts: string[] = []
  if (marcas.repetido > 0) parts.push(`${marcas.repetido} ${marcas.repetido === 1 ? 'repetido' : 'repetidos'}`)
  if (marcas.sin_entregar > 0) parts.push(`${marcas.sin_entregar} sin entregar`)
  return parts.join(' · ')
}

function blockedDuration(tiempos: LineaTiempos): string {
  return typeof tiempos.respuesta_s === 'number' && typeof tiempos.quieto_s === 'number'
    ? formatDuration(tiempos.respuesta_s + tiempos.quieto_s)
    : 'sin datos'
}

function rowDisplayName(fila: LineaFila, showProject: boolean): string {
  const base = jobName(fila.projectName, fila.intent)
  return showProject ? `${fila.projectName} · ${base}` : base
}

function agentTitle(agente: LineaAgente): string {
  if (agente.rol === 'orquestador') {
    return `${agente.titulo || 'Orquestador'}${agente.estado === 'en curso' ? ' · última sesión' : ''}`
  }
  if (agente.rol === 'consulta') {
    return agente.titulo || 'Consulta · sesión entera'
  }
  return agente.titulo || agente.rol.charAt(0).toUpperCase() + agente.rol.slice(1)
}

function agentMeta(agente: LineaAgente): string {
  const parts: string[] = []
  if (agente.titulo) parts.push(agente.rol)
  const state = agente.estado === null ? '' : AGENT_STATE_LABEL[agente.estado]
  if (state) parts.push(state)
  if (agente.duracion_s === null) {
    parts.push('sin datos')
  } else {
    const duration = formatDuration(agente.duracion_s) +
      (agente.rol === 'orquestador' ? ' (entre altas)' : '') +
      (agente.aproximada ? ' · aproximada' : '')
    parts.push(duration)
  }
  return parts.join(' · ')
}

function TimeValue({ iso, prefix }: { iso: string | null; prefix: string }): OrcaNode {
  const at = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(at)) return null
  return <Text muted size="xs">{prefix} <RelativeTime key={at} at={at} muted /></Text>
}

function StateLine({ fila, trabajo, suffix }: { fila: LineaFila; trabajo: LineaTrabajo; suffix?: string }): OrcaNode {
  const tail = suffix ? ` · ${suffix}` : ''
  if (trabajo.estado === 'abierto') {
    return <Text muted size="xs">{`${trabajo.fase_actual ?? 'sin datos'}${tail}`}</Text>
  }
  const verb = trabajo.estado === 'terminado' ? 'cerrado' : 'abandonado'
  const at = fila.cerrado ? Date.parse(fila.cerrado) : NaN
  return <Text muted size="xs">
    {verb}
    {Number.isFinite(at) ? <> <RelativeTime at={at} format="long" muted /></> : null}
    {tail}
  </Text>
}

function TimeBar({ tiempos, duracion_s }: { tiempos: LineaTiempos; duracion_s: number }): OrcaNode {
  if (duracion_s <= 0) return null
  const pct = shares(tiempos)
  if (pct[0] + pct[1] + pct[2] + pct[3] === 0) return null
  return <Box direction="row" width="100%" height={8} radius="sm" gap="none">
    {SEGMENTS.map((seg, i) => pct[i] > 0
      ? <Box key={seg.key} width={`${pct[i]}%`} height={8}
          background={seg.tone} border={seg.tone === 'muted' ? true : seg.tone} />
      : null)}
  </Box>
}

function Legend(): OrcaNode {
  return <Row gap="xs" align="center" wrap>
    {SEGMENTS.map(seg =>
      <Row key={seg.key} gap="xs" align="center">
        <Box width={8} height={8} radius="sm" shrink={false}
          background={seg.tone} border={seg.tone === 'muted' ? true : seg.tone} />
        <Text muted size="xs">{seg.label}</Text>
      </Row>
    )}
  </Row>
}

async function refreshLine(signal: AbortSignal | undefined) {
  const sequence = ++lineSequence
  set(lineLoading, true)
  try {
    const result = await plugin.request('linea', {}, signal ? { signal } : undefined)
    if (signal?.aborted || sequence !== lineSequence) return
    set(lineData, result)
    set(lineError, '')
    // A job that left the list is forgotten, so it does not reopen by itself if it comes back.
    if (!selectedLineFila()) set(lineSelectedKey, null)
  } catch (cause) {
    if (signal?.aborted || sequence !== lineSequence) return
    set(lineError, cause instanceof Error ? cause.message : 'No se pudo leer la línea de tiempo.')
  } finally {
    if (!signal?.aborted && sequence === lineSequence) {
      set(lineLoading, false)
    }
  }
}

async function readLatestLine() {
  do {
    lineChangedWhileLoading = false
    if (!read(lineOpen)) return
    await refreshLine(lineSignal)
  } while (lineChangedWhileLoading && read(lineOpen) && !lineSignal?.aborted)
}

export function setupLine({ signal, subscriptions }: PanelContext): void {
  lineSignal = signal
  lineChangedWhileLoading = false
  signal.addEventListener('abort', () => {
    lineSequence++
    lineChangedWhileLoading = false
    if (lineSignal === signal) lineSignal = undefined
  }, { once: true })
  subscriptions.push(plugin.on('linea.changed', () => {
    if (!read(lineOpen)) return
    if (read(lineLoading)) lineChangedWhileLoading = true
    else void readLatestLine()
  }))
}

function toggleLine(open: boolean) {
  set(lineOpen, open)
  if (!open) return
  if (read(lineLoading)) lineChangedWhileLoading = true
  else void readLatestLine()
}

function openLineDetail(fila: LineaFila) {
  if (!fila.trabajo) return
  set(lineSelectedKey, lineKey(fila))
}

function closeLineDetail() {
  set(lineSelectedKey, null)
}

export function lineProjectCount(): number {
  const data = read(lineData)
  return data ? new Set(data.filas.map(fila => fila.project)).size : 0
}

export function selectedLineFila(): LineaFila | null {
  const key = read(lineSelectedKey)
  if (key === null) return null
  return read(lineData)?.filas.find(fila => lineKey(fila) === key && fila.trabajo) ?? null
}

function LineRow({ fila, showProject }: { fila: LineaFila; showProject: boolean }): OrcaNode {
  const name = rowDisplayName(fila, showProject)
  const trabajo = fila.trabajo
  if (!trabajo) {
    return <ListItem disabled>
      <Box gap="xs" grow minWidth={0}>
        <Text size="xs" weight="medium">{name}</Text>
        {fila.error
          ? <Text size="xs" tone="danger">{fila.error}</Text>
          : fila.calculando
            ? <Text muted size="xs">Calculando…</Text>
            : <Text muted size="xs">sin datos</Text>}
      </Box>
    </ListItem>
  }
  const marks = trabajo.incompleto ? '' : formatMarks(trabajo.marcas)
  return <ListItem onPress={() => openLineDetail(fila)}>
    <Box gap="xs" grow minWidth={0}>
      <Box direction="row" justify="between" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}><Text size="xs" weight="medium" truncate>{name}</Text></Box>
        <Box shrink={false}><Text size="xs">{formatDuration(trabajo.duracion_s)}</Text></Box>
      </Box>
      <TimeBar tiempos={trabajo.tiempos} duracion_s={trabajo.duracion_s} />
      <Box direction="row" justify="between" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <StateLine fila={fila} trabajo={trabajo} suffix={`bloqueado ${blockedDuration(trabajo.tiempos)}`} />
        </Box>
        <Box shrink={false}><Text size="xs">{formatCost(trabajo.consumo)}</Text></Box>
      </Box>
      {marks && <Text size="xs" tone="warning">{marks}</Text>}
      {trabajo.incompleto && <Text size="xs" tone="warning">{INCOMPLETE}</Text>}
      {fila.calculando && <Text muted size="xs">Calculando…</Text>}
      {fila.error && <Text size="xs" tone="warning">{fila.error}</Text>}
    </Box>
  </ListItem>
}

export function LineSection(): OrcaNode {
  const open = read(lineOpen)
  const data = read(lineData)
  const err = read(lineError)
  // A failed read with nothing to show says only that it failed.
  const failedEmpty = Boolean(data?.error) && data!.filas.length === 0
  const title = data && !failedEmpty && (data.calculado !== null || data.filas.length > 0)
    ? `Línea de tiempo · ${data.filas.length}`
    : 'Línea de tiempo'
  const showProject = data ? new Set(data.filas.map(fila => fila.project)).size > 1 : false
  const calculating = !err && (!data || (data.filas.length === 0 && data.calculado === null && !data.error))

  return <Collapsible title={title} open={open} onChange={toggleLine}>
    {open && <Stack gap="xs">
      {err && <Callout tone="danger" title="No se pudo leer la línea de tiempo">
        <Stack gap="xs">
          <Text size="xs">{err}</Text>
          {data && data.filas.length > 0 && <Text muted size="xs">Mostrando la última lectura.</Text>}
        </Stack>
      </Callout>}
      {data?.error && <Callout tone={data.filas.length > 0 ? 'warning' : 'danger'} title={data.error} />}
      {calculating && <Spinner label="Calculando…" />}
      {data && !failedEmpty && data.calculado !== null && <TimeValue iso={data.calculado} prefix="Calculado" />}
      {data && data.filas.length === 0 && data.calculado !== null && !data.error && !err &&
        <Text muted size="xs">No hay trabajos en curso ni cerrados en los últimos 7 días.</Text>}
      {data && data.filas.length > 0 && <>
        <Legend />
        <List label="Línea de tiempo">
          {data.filas.map(fila => <LineRow key={lineKey(fila)} fila={fila} showProject={showProject} />)}
        </List>
      </>}
    </Stack>}
  </Collapsible>
}

function MetricRow({ label, value }: { label: string; value: string }): OrcaNode {
  return <Box direction="row" justify="between" align="center" gap="xs" minWidth={0}>
    <Box shrink={false}><Text muted size="xs">{label}</Text></Box>
    <Box grow minWidth={0}><Row justify="end"><Text size="xs">{value}</Text></Row></Box>
  </Box>
}

export function LineDetail({ fila, onBack, showProject = false, pending = 0 }: {
  fila: LineaFila
  onBack?: () => void
  showProject?: boolean
  pending?: number
}): OrcaNode {
  const name = rowDisplayName(fila, showProject)
  const trabajo = fila.trabajo
  const back = <Toolbar label="Navegación">
    <Button variant="ghost" onPress={onBack ?? closeLineDetail}>← Volver</Button>
    {pending > 0 && <Text size="xs" tone="warning">{needsYou(pending)}</Text>}
  </Toolbar>
  if (!trabajo) {
    return <Stack gap="sm">
      {back}
      <Heading level={1}>{name}</Heading>
      {fila.error
        ? <Text size="xs" tone="danger">{fila.error}</Text>
        : fila.calculando
          ? <Spinner label="Calculando…" />
          : <Text muted size="xs">sin datos</Text>}
    </Stack>
  }
  const calcAt = Date.parse(trabajo.calculado)
  const durationLabel = formatDuration(trabajo.duracion_s)
  const stateWord = trabajo.estado === 'abierto'
    ? (trabajo.fase_actual ?? 'sin datos')
    : trabajo.estado === 'terminado' ? 'cerrado' : 'abandonado'
  const closedAt = trabajo.estado !== 'abierto' && fila.cerrado ? Date.parse(fila.cerrado) : NaN

  return <Box height="100%">
    <Box grow scroll="y" gap="sm">
      {back}
      <Stack gap="xs">
        <Heading level={1}>{name}</Heading>
        <Text muted size="xs">
          {stateWord}
          {Number.isFinite(closedAt) ? <> <RelativeTime at={closedAt} format="long" muted /></> : null}
          {` · ${durationLabel}`}
          {/* No fragment: inside one the key is lost and the clock stays old. */}
          {Number.isFinite(calcAt) ? ' · calculado ' : null}
          {Number.isFinite(calcAt) ? <RelativeTime key={calcAt} at={calcAt} muted /> : null}
        </Text>
      </Stack>
      {fila.error && <Callout tone="warning" title="No se pudo actualizar este trabajo"><Text size="xs">{fila.error}</Text></Callout>}
      <TimeBar tiempos={trabajo.tiempos} duracion_s={trabajo.duracion_s} />
      <Stack gap="xs">
        <MetricRow label="Trabajando"
          value={formatDuration(trabajo.tiempos.trabajando_s) + (trabajo.tiempos.aproximado ? ' · aproximada' : '')} />
        <MetricRow label="Espera respuesta" value={formatDuration(trabajo.tiempos.respuesta_s)} />
        <MetricRow label="Quieto" value={formatDuration(trabajo.tiempos.quieto_s)} />
        <MetricRow label="Sin causa" value={formatDuration(trabajo.tiempos.sin_causa_s)} />
        <MetricRow label="Tokens" value={formatTokenSummary(trabajo.consumo)} />
        <MetricRow label="Costo" value={formatCost(trabajo.consumo)} />
      </Stack>
      <Separator />
      <Heading level={2}>Fases</Heading>
      <Stack gap="xs">
        {trabajo.fases.map(fase =>
          <Box key={fase.fase} direction="row" justify="between" align="center" gap="xs" minWidth={0}>
            <Box grow minWidth={0}>
              <Text size="xs">
                <Text weight="medium" size="xs">{fase.fase}</Text>
                {` · ${fase.estado}`}
                {fase.fecha ? ` · ${formatShortDate(fase.fecha)}` : ''}
              </Text>
            </Box>
            {(fase.estado === 'aceptada' || fase.estado === 'en curso') &&
              <Box shrink={false}><Text size="xs">{formatDuration(fase.duracion_s)}</Text></Box>}
          </Box>
        )}
      </Stack>
      <Separator />
      <Heading level={2}>{`Agentes · ${trabajo.agentes.length}`}</Heading>
      {trabajo.incompleto && <Text size="xs" tone="warning">{INCOMPLETE}</Text>}
      <List label="Agentes">
        {trabajo.agentes.map(agente => {
          const isUndelivered = agente.marcas.includes('sin_entregar') || agente.estado === 'sin_entregar'
          const isRepeated = agente.marcas.includes('repetido')
          return <ListItem key={agente.id}>
            <Box gap="xs" grow minWidth={0}>
              <Box direction="row" justify="between" align="center" gap="xs" minWidth={0}>
                <Box grow minWidth={0}>
                  <Text size="xs" weight="medium">{agentTitle(agente)}</Text>
                </Box>
                {(isRepeated || isUndelivered) && <Box shrink={false}>
                  <Row gap="xs" align="center">
                    {isRepeated && <Badge tone="warning">Repetido</Badge>}
                    {isUndelivered && <Badge tone="danger">Sin entregar</Badge>}
                  </Row>
                </Box>}
              </Box>
              <Box direction="row" justify="between" align="center" gap="xs" minWidth={0}>
                <Box grow minWidth={0}><Text muted size="xs">{agentMeta(agente)}</Text></Box>
                <Box shrink={false}><Text size="xs">{formatAgentCost(agente.consumo)}</Text></Box>
              </Box>
            </Box>
          </ListItem>
        })}
      </List>
    </Box>
  </Box>
}
