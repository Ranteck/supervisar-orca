import type { OrcaWorkerApi } from 'orca/worker'
import { sendWake, type snapshot } from './fuentes'
import { causes, evaluar } from './vigia'

type Source = Awaited<ReturnType<typeof snapshot>>
const prefix = 'vigia:'
const labels = {
  a: 'espera vencida', b: 'supervisores duplicados', c: 'orquestador huérfano',
  d: 'traspaso pendiente o duplicado', e: 'mensaje entre proyectos', f: 'orquestador caído'
}

export function updateQuestionsStatus(orca: OrcaWorkerApi, view: Source['view'], complete: boolean) {
  // Fallen orchestrators have their own list and do not affect the badge.
  const count = view.projects.reduce((sum, project) => sum + project.questions.length + project.conflicts.length, 0)
  return orca.host.call('statusBar.update', {
    id: 'preguntas', text: count === 1 ? '1 pregunta' : count + ' preguntas',
    visible: count > 0, tone: complete ? 'neutral' : 'warning'
  })
}

export async function vigilar(
  orca: OrcaWorkerApi, source: Source, own: Set<string>,
  current: (terminal: string) => boolean, id: string
): Promise<number | undefined> {
  const { view, settings, watched, projects, mail, complete } = source
  const dryRun = settings.dryRun !== false
  let operation = 'statusBar.update'
  const notices: { condition: string; evidence: string[]; target?: string; run?: string; outcome: string; exitCode?: number }[] = []
  let code: string | undefined
  try {
    await updateQuestionsStatus(orca, view, complete)
    if (!projects.length && !complete) return
    operation = 'storage.keys'
    const { keys } = await orca.host.call('storage.keys', {})
    const marked = new Set(keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)))
    operation = 'agents.list'
    const scanned = await Promise.all(watched.filter(workspace => projects.some(project => project.id === workspace.projectId))
      .map(async workspace => ({
        workspace, agents: (await orca.host.call('agents.list', { workspaceId: workspace.id })).agents
      })))
    const threshold = settings.thresholdMinutes ?? 15
    if (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 1 || threshold > 1440) {
      operation = 'settings.get'
      code = 'invalid_threshold'
      return
    }
    const input = {
      thresholdMs: threshold * 60_000, mail,
      projects: projects.map(project => ({
        ...project, agents: scanned.filter(row => row.workspace.projectId === project.id).flatMap(row => row.agents)
      }))
    }
    const now = Date.now()
    const active = causes(input)
    if (!dryRun && complete && scanned.every(row => row.agents.length < 50)) {
      const present = new Set(active.map(finding => finding.key))
      operation = 'storage.delete'
      for (const key of marked) {
        if (!present.has(key) && current('')) await orca.host.call('storage.delete', { key: prefix + key })
      }
    }
    for (const finding of evaluar(input, now, marked)) {
      const evidence = finding.condition === 'f' ? finding.evidence.slice(0, 1) : finding.evidence
      const notice: typeof notices[number] = { condition: finding.condition, evidence, outcome: 'no_safe_target' }
      notices.push(notice)
      for (const terminal of new Set([finding.target, finding.supervisor])) {
        if (!terminal || own.has(terminal) || !current(terminal)) continue
        const row = scanned.find(entry => entry.agents.some(agent => agent.terminalId === terminal))
        if (!row) continue
        operation = 'comprobar estado antes de enviar'
        const [{ terminals }, { agents }, { workspaces }] = await Promise.all([
          orca.host.call('terminal.list', { workspaceId: row.workspace.id }),
          orca.host.call('agents.list', { workspaceId: row.workspace.id }),
          orca.host.call('workspace.list', { includeStatus: true })
        ])
        const agent = agents.find(agent => agent.terminalId === terminal)
        const status = workspaces.find(workspace => workspace.id === row.workspace.id)?.status
        if (!terminals.some(tab => tab.id === terminal) || !agent || !status || status.state === 'permission' ||
            agent.state === 'working' || agent.state === 'blocked' || own.has(terminal) || !current(terminal)) continue
        const run = terminal === finding.supervisor
          ? projects.find(project => project.id === finding.project)?.run
          : finding.targetRun
        if (!run) continue
        notice.target = terminal
        notice.run = run
        if (dryRun) {
          notice.outcome = 'dry_run'
          break
        }
        operation = 'orca orchestration send'
        const exitCode = await sendWake(orca, row.workspace.id, own, run, 'vigía: ' + labels[finding.condition],
          finding.evidence, () => orca.host.call('storage.set', { key: prefix + finding.key, value: true }))
        notice.outcome = exitCode === 0 ? 'sent' : 'send_failed'
        if (exitCode !== 0) notice.exitCode = exitCode
        break
      }
    }
    const deadline = Math.min(...active.filter(finding => finding.due > now && !marked.has(finding.key)).map(finding => finding.due))
    return Number.isFinite(deadline) ? deadline : undefined
  } catch {
    code = 'host_call_failed'
  } finally {
    orca.log(JSON.stringify({ event: 'vigia.refresh', id, outcome: code ? 'error' : complete && !notices.some(notice => notice.outcome === 'send_failed') ? 'success' : 'degraded',
      projects: projects.length, dryRun, notices, ...(code && { operation, code }) }))
  }
}
