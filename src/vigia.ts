import type { Fallen } from './protocol'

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
}

export type Project = {
  id: string
  name: string
  run: string
  supervisor: string
  agents: readonly Agent[]
  questions: readonly { id: string; run: string }[]
  caidos: readonly Fallen[]
}

export type VigiaSnapshot = {
  projects: readonly Project[]
  mail: readonly Mail[]
  thresholdMs: number
}

type Condition = 'a' | 'b' | 'c' | 'd' | 'e' | 'f'
type Finding = {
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
const immediate = -Infinity

export function causes({ projects, mail, thresholdMs }: VigiaSnapshot): Finding[] {
  const findings = new Map<string, Finding>()
  const add = (project: Project, condition: Condition, evidence: string[], due = immediate,
    target = project.supervisor, targetRun?: string, identity = evidence) => {
    const key = JSON.stringify([condition, ...identity])
    if (!findings.has(key)) findings.set(key, { condition, key, project: project.id, evidence, target, targetRun, supervisor: project.supervisor, due })
  }
  for (const project of projects) {
    const agents = new Map(project.agents.map(agent => [agent.terminalId, agent]))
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

    // Resolve registrations newest first, across the old and current supervisor runs.
    const altas = mail.filter(row => row.kind === 'alta' && row.run && row.intent && agents.has(row.from))
      .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
    const perRun = new Map<string, Mail>()
    const perIntent = new Map<string, Mail>()
    for (const row of altas) {
      if (!perRun.has(row.run!)) perRun.set(row.run!, row)
      if (!perIntent.has(row.intent!)) perIntent.set(row.intent!, row)
    }
    for (const row of perIntent.values()) {
      if (row.to !== supervisorRun) add(project, 'c', [row.id])
    }
    for (const row of altas) {
      const latest = perRun.get(row.run!)!
      if (row.from !== latest.from) add(project, 'c', [row.from, row.run!])
    }

    for (const question of project.questions) {
      const agent = agents.get(perRun.get(question.run)?.from ?? null)
      if (agent) add(project, 'a', [question.id], waiting(agent) ? agent.stateStartedAt + thresholdMs : Infinity)
    }

    const replies = new Map<string, Mail>()
    for (const row of mail) {
      if (!row.read && row.to === supervisorRun) {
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

export function evaluar(snapshot: VigiaSnapshot, ahora: number, despertados: ReadonlySet<string>) {
  return causes(snapshot).filter(finding => finding.due <= ahora && !despertados.has(finding.key))
}
