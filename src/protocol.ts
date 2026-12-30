export type Question = {
  msg_id: string
  orchestrator: string
  created_at: string
  question: string
  summary: string
  options: string[]
  options_text: string
  recommended: number | null
  context: string
  terminal: string | null
  free_text?: string
  replaces?: string[]
}

export type ReplyInput = { project: string; msg_id: string; action: 'reply' | 'resuelta'; body?: string }

export type AnswerOrigin = 'supervisor' | 'tab' | 'other'

export type ConflictAnswer = {
  text: string
  origin: AnswerOrigin
  label: string | null
}

export type Conflict = Question & {
  answers: ConflictAnswer[]
}

// What a job waits for, written by `estado`; older versions send none of these.
export type Turn = { te_toca?: true }
export type WaitingFor = Turn & { waiting?: string; waiting_msg?: string; waiting_at?: string }

export type Fallen = WaitingFor & {
  run: string
  msg_id: string
  created_at: string
  session: string | null
  profile: 'claude' | 'claude-personal' | null
  worktree: string
  status: string | null
  intent: string
  effort: 'medium' | 'high'
  blocked: 'segundo_plano' | 'control_ilegible' | 'sin_sesion' | 'sin_perfil' | 'sin_conversacion' | null
  questions: Question[]
}

// A job whose tab Orca put to sleep; `terminal` is that tab's handle.
export type Dormant = Fallen & { terminal: string }

// A quiet job and what it waits for, only to be read; `waiting` comes written by `estado`.
export type Waiting = Turn & { run: string; intent: string; waiting: string; waiting_msg?: string }

// A tab of the flow that needs Denis and left no question to answer; it never carries the tab's text.
export type TabNotice = { terminal: string; name: string; kind: 'permiso' | 'auto_mode' | 'sin_mandar'; since: string
  // What a permission asks for, to complete «Pide permiso para …».
  pide?: string
  // Tapped less than three minutes ago: still in the view, not shown.
  tocado?: true }

export type ProjectView = {
  id: string
  name: string
  questions: Question[]
  conflicts: Conflict[]
  caidos: Fallen[]
  suspendidos: Fallen[]
  dormidas?: Dormant[]
  en_espera?: Waiting[]
  avisos_pestana?: TabNotice[]
  error?: string
}

export type Channel = 'panel' | 'bot' | 'telegram'
export type Activation = {
  id: string
  desdeMs: number
  anteriores: 'pendiente' | 'si' | 'no'
  por: 'menu' | 'chat' | 'telegram'
}
export type ChannelsState =
  | { kind: 'ok'; activos: Partial<Record<Channel, Activation>>; legacyWritten: boolean }
  | { kind: 'invalid'; errorCode: string }

export type ChannelsInput =
  | { op: 'prender' | 'apagar'; canal: Channel }
  | { op: 'anteriores'; canal: Channel; id: string; respuesta: 'si' | 'no' }

export type ChannelsView = ChannelsState & {
  entrega: Partial<Record<'bot' | 'telegram', 'si' | 'no' | 'sin verificar'>>
  pendientes: { canal: string; id: string; cantidad: number | null }[]
}

export type ChannelStatus =
  | { kind: 'panel'; defaulted: boolean }
  | { kind: 'bot'; delivering?: false }
  | { kind: 'telegram'; delivering: boolean }
  | { kind: 'invalid' }

export type Snapshot = { projects: ProjectView[]; incomplete: boolean; complete: boolean; checking?: boolean; channels?: ChannelsView; bot?: BotStatus }

// Bot relay contract, mapped from `orca bot item … --json` by the item reader.
export type BotEvent = {
  id: string
  kind: string
  actor: string
  ask?: { prompt: string; labels: string[] }
  answers?: string
  text?: string
  textLength?: number
  rawText?: string
  images?: string[]
  title?: string
  description?: string
  doneMeans?: string
  at?: number
  fields?: string[]
}

export type BotItem = {
  number: number
  status: string
  chatId: string
  title?: string
  description: string
  doneMeans: string
  lastEventId?: string
  events: BotEvent[]
}

export type Reason =
  | 'respondida' | 'reemplazada' | 'caida' | 'conflicto'
  | 'multilinea' | 'largo' | 'opcion_invalida' | 'fallo_envio'

export type BotStatus = {
  stale: string[]
  pending: {
    msgId: string
    state: 'envio_sin_confirmar' | 'respuesta_sin_confirmar' | 'rechazada' | 'sin_chat' | 'retenida'
    reason?: Reason
  }[]
}

// Timeline contract: the JSON of `traza <intent path> --json`. A null is "no data", never zero.
export type LineaConsumo = { entrada: number | null; cache: number | null; salida: number | null; costo_usd: number | null; parcial: boolean }

export type LineaFase = {
  fase: 'intent' | 'spec' | 'plan' | 'implementación'
  estado: 'aceptada' | 'en curso' | 'pendiente' | 'no aplica'
  fecha: string | null
  duracion_s: number | null
}

export type LineaAgente = {
  id: string
  rol: 'orquestador' | 'worker' | 'concilio' | 'consulta' | 'prueba final'
  titulo: string | null
  estado: 'trabajando' | 'terminado' | 'sin_entregar' | 'en curso' | 'traspasada' | 'terminada' | null
  inicio: string | null
  duracion_s: number | null
  aproximada: boolean
  consumo: LineaConsumo
  marcas: ('sin_entregar' | 'repetido')[]
}

export type LineaTrabajo = {
  version: 1
  run: string
  intent: string
  trace_id: string
  estado: 'abierto' | 'terminado' | 'abandonado'
  calculado: string
  inicio: string
  duracion_s: number
  fase_actual: LineaFase['fase'] | null
  fases: LineaFase[]
  tiempos: { trabajando_s: number; respuesta_s: number; quieto_s: number; sin_causa_s: number; aproximado: boolean }
  consumo: LineaConsumo
  marcas: { sin_entregar: number; repetido: number }
  agentes: LineaAgente[]
  // Orca no longer keeps the run's tasks or workers. Absent means false.
  incompleto?: boolean
}

export type LineaFila = { project: string; projectName: string; run: string; intent: string; cerrado: string | null
  trabajo?: LineaTrabajo; error?: string; calculando?: true }

// `calculado`: start of the last round that could list the projects, even if some failed. `error`: the Orca command is
// missing, the project list could not be read, or some project could not be read (named).
// The other rows still come. A row with an error keeps its last good `trabajo`, if it had one.
export type Linea = { filas: LineaFila[]; calculado: string | null; error?: string }

declare module 'orca' {
  interface PluginRequests {
    canales: { input: ChannelsInput; output: ChannelsView }
    bot: { input: { retry?: string; newChat?: true }; output: BotStatus }
    pendientes: { input: { refresh?: boolean }; output: Snapshot }
    responder: { input: ReplyInput; output: { ok: true; waiting?: true } | { ok: false; uncertain: true; message: string } | { ok: false; answered: true; message: string } }
    'ir-a-pestana': { input: { terminal: string; since?: string }; output: { focused: boolean } }
    reabrir: { input: { project: string; run: string }; output: { opened: boolean; focused: boolean; notified?: false } }
    linea: { input: Record<string, never>; output: Linea }
  }
  interface PluginPanelEvents {
    'pendientes.changed': { ok: boolean }
    'linea.changed': { ok: boolean }
  }
}
