import type { Dormant, Fallen } from './protocol'

export type Agent = {
  terminalId: string | null
  title: string | null
  state: 'blocked' | 'waiting' | 'working' | 'done'
  stateStartedAt: number
}

export type Mail = {
  id: string
  from: string
  to: string
  at: number
  read: boolean
  kind?: 'alta' | 'reply'
  run?: string
  intent?: string
  thread?: string
  type?: string
  subject?: string
  createdAt?: number
  deliveredAt?: number | null
  fromWorker?: boolean
}

export type Project = {
  id: string
  name: string
  run: string
  supervisor: string
  agents: readonly Agent[]
  questions: readonly { id: string; run: string }[]
  caidos: readonly Fallen[]
  /** Open questions answered with free text; kept apart so `a` never counts them. */
  libres?: readonly { id: string; run: string; terminal?: string }[]
  dormidas?: readonly Pick<Dormant, 'run' | 'terminal' | 'blocked'>[]
}

export type VigiaSnapshot = {
  projects: readonly Project[]
  mail: readonly Mail[]
  thresholdMs: number
}

type Condition = 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h'
export type Finding = {
  condition: Condition
  key: string
  project: string
  evidence: string[]
  target: string
  targetRun?: string
  supervisor: string
  due: number
}

const runHandle = (run: string) => 'run:' + run
const waiting = (agent: Agent) => agent.state === 'waiting' || agent.state === 'blocked'
const quietState = (agent: Agent) => agent.state === 'done' || agent.state === 'waiting'
const immediate = -Infinity

function indexAgents(project: Project) {
  const agents = new Map<string, Agent>()
  for (const agent of project.agents) {
    if (agent.terminalId !== null) agents.set(agent.terminalId, agent)
  }
  return agents
}

function resolveRegistrations(mail: readonly Mail[], agents: ReadonlyMap<string, Agent>) {
  // Resolve registrations newest first, across the old and current supervisor runs.
  const altas = mail.filter(row => row.kind === 'alta' && row.run && row.intent)
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
  const perRun = new Map<string, Mail>()
  const perIntent = new Map<string, Mail>()
  for (const row of altas) {
    if (!agents.has(row.from)) continue
    if (!perRun.has(row.run!)) perRun.set(row.run!, row)
    if (!perIntent.has(row.intent!)) perIntent.set(row.intent!, row)
  }
  return { altas, perRun, perIntent }
}

function isQuietTrigger(row: Mail, orqHandle: string) {
  return row.to === orqHandle &&
    !row.read &&
    !row.subject?.startsWith('vigía:') &&
    !(row.type === 'status' && row.fromWorker === true && !row.thread)
}

export function causes({ projects, mail, thresholdMs }: VigiaSnapshot): Finding[] {
  const findings = new Map<string, Finding>()
  const add = (project: Project, condition: Condition, evidence: string[], due = immediate,
    target = project.supervisor, targetRun?: string, identity = evidence) => {
    const key = JSON.stringify([condition, ...identity])
    if (!findings.has(key)) findings.set(key, { condition, key, project: project.id, evidence, target, targetRun, supervisor: project.supervisor, due })
  }
  for (const project of projects) {
    const agents = indexAgents(project)
    const supervisorRun = runHandle(project.run)
    const registered = agents.get(project.supervisor)
    for (const { run, msg_id, session, profile } of project.caidos) {
      add(project, 'f', ['run: ' + run, 'sesión: ' + (session ?? 'sin sesión'),
        'perfil: ' + (profile ?? 'sin perfil')], registered ? immediate : Infinity,
        project.supervisor, undefined, [run, msg_id])
    }
    for (const agent of project.agents) {
      if (agent.title === 'sup-' + project.name && agent.terminalId && agent.terminalId !== project.supervisor) {
        add(project, 'b', [agent.terminalId, project.run])
      }
    }

    const { altas, perRun, perIntent } = resolveRegistrations(mail, agents)
    for (const row of perIntent.values()) {
      if (row.to !== supervisorRun) add(project, 'c', [row.id])
    }
    for (const row of altas) {
      if (!agents.has(row.from)) continue
      const latest = perRun.get(row.run!)!
      if (row.from !== latest.from) add(project, 'c', [row.from, row.run!])
    }

    for (const question of project.questions) {
      const registration = perRun.get(question.run)
      const agent = registration && agents.get(registration.from)
      if (agent) add(project, 'a', [question.id], waiting(agent) ? agent.stateStartedAt + thresholdMs : Infinity)
    }

    for (const question of project.libres ?? []) {
      const answers = mail.filter(row => row.kind === 'reply' && row.thread === question.id &&
        row.to === runHandle(question.run) && !row.subject?.startsWith('vigía:'))
      if (!answers.length || answers.some(row => !row.read)) continue
      const newest = answers.reduce((last, row) =>
        row.at > last.at || (row.at === last.at && row.id > last.id) ? row : last)
      const answeredAt = newest.createdAt ?? newest.at
      const dormant = project.dormidas?.find(row => row.run === question.run)
      // The question's tab covers a woken orchestrator that has not registered its new handle.
      const handle = [altas.find(row => row.run === question.run)?.from, dormant?.terminal, question.terminal]
        .find(terminal => terminal !== undefined && agents.has(terminal))
      const agent = handle === undefined ? undefined : agents.get(handle)!
      const due = !agent ? answeredAt + thresholdMs
        : quietState(agent) ? Math.max(answeredAt, agent.stateStartedAt) + thresholdMs : Infinity
      // No target means no wake: mail would resume a blocked dormant tab outside `aislado`.
      add(project, 'h', [question.id, newest.id], due, dormant?.blocked ? '' : handle ?? '', question.run)
    }

    for (const [orqRun, registration] of perRun) {
      const agent = agents.get(registration.from)!
      const unread = mail.filter(row => isQuietTrigger(row, runHandle(orqRun)))
      if (unread.length) {
        const earliest = Math.min(...unread.map(row => row.createdAt ?? row.at))
        const due = quietState(agent) ? Math.max(earliest, agent.stateStartedAt) + thresholdMs : Infinity
        add(project, 'g', unread.map(row => row.id), due, registration.from, orqRun, [orqRun])
      }
    }

    // Only a prior registration of a run now under this supervisor identifies its old inbox.
    const handoffs = new Map<string, Mail>()
    for (const alta of altas) {
      const current = perRun.get(alta.run!)
      const key = JSON.stringify([alta.from, alta.to])
      if (current?.to === supervisorRun && alta.to !== supervisorRun &&
          current.intent === alta.intent && (current.at > alta.at ||
            (current.at === alta.at && current.id.localeCompare(alta.id) > 0))) {
        handoffs.set(key, alta)
      }
    }
    const replies = new Map<string, Mail>()
    for (const row of mail) {
      if (row.subject?.startsWith('vigía:')) continue
      const handoff = handoffs.get(JSON.stringify([row.from, row.to]))
      if (!row.read && handoff && row.at >= handoff.at) {
        add(project, 'd', [row.id], registered && registered.state !== 'working' ? row.at + thresholdMs : Infinity)
      }
      const registration = row.to.startsWith('run:') ? perRun.get(row.to.slice(4)) : undefined
      if (row.kind === 'reply' && registration) {
        const agent = agents.get(registration.from)!
        if (!row.read) {
          add(project, 'a', [row.id], waiting(agent) && row.at > agent.stateStartedAt
            ? agent.stateStartedAt + thresholdMs : Infinity, registration.from, registration.run)
        }
        if (row.thread) {
          const previous = replies.get(row.thread)
          if (previous && previous.from !== row.from) add(project, 'd', [row.thread])
          else replies.set(row.thread, row)
        }
      }
      if ((row.from === project.supervisor || row.from === supervisorRun) &&
          projects.some(other => other.id !== project.id && row.to === runHandle(other.run))) {
        add(project, 'e', [row.id])
      }
    }
  }
  return [...findings.values()]
}

export function hasQuietOrchestrator({ projects, mail }: Pick<VigiaSnapshot, 'projects' | 'mail'>): boolean {
  return projects.some(project => {
    const agents = indexAgents(project)
    const { perRun } = resolveRegistrations(mail, agents)
    return [...perRun.values()].some(registration => quietState(agents.get(registration.from)!))
  })
}

export function evaluar(snapshot: VigiaSnapshot, ahora: number, despertados: ReadonlySet<string>) {
  return causes(snapshot).filter(finding => finding.due <= ahora && !despertados.has(finding.key))
}
