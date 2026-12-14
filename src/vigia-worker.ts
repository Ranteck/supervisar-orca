import type { OrcaWorkerApi } from 'orca/worker'
import { sendWake, type snapshot } from './fuentes'
import { causes, evaluar, hasQuietOrchestrator, type Project } from './vigia'

type Source = Awaited<ReturnType<typeof snapshot>>
type Scanned = { workspace: Source['watched'][number]; agents: Source['projects'][number]['agents'] }[]
type Notice = {
  condition: string
  phase?: 'despertar' | 'aviso'
  evidence: string[]
  target?: string
  run?: string
  result?: string
  held?: string
  outcome: string
  exitCode?: number
}
type EpisodeState = {
  wakeAt: number
  dueAt: number
  messageId?: string
  held?: string
  wakeFailed?: boolean
  notified: boolean
  run: string
  project: string
  evidence: string[]
}

const prefix = 'vigia:'
const wakeMeasureDelayMs = 2 * 60_000
const labels = {
  a: 'espera vencida', b: 'supervisores duplicados', c: 'orquestador huérfano',
  d: 'traspaso pendiente o duplicado', e: 'mensaje entre proyectos', f: 'orquestador caído',
  g: 'orquestador quieto'
}

function parseEpisode(value: unknown): EpisodeState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (typeof row.wakeAt !== 'number' || !Number.isFinite(row.wakeAt) ||
      typeof row.dueAt !== 'number' || !Number.isFinite(row.dueAt) ||
      typeof row.notified !== 'boolean' ||
      typeof row.run !== 'string' || !row.run ||
      typeof row.project !== 'string' || !row.project ||
      !Array.isArray(row.evidence) || !row.evidence.every(item => typeof item === 'string')) {
    return undefined
  }
  return {
    wakeAt: row.wakeAt,
    dueAt: row.dueAt,
    notified: row.notified,
    run: row.run,
    project: row.project,
    evidence: row.evidence as string[],
    ...(typeof row.messageId === 'string' ? { messageId: row.messageId } : {}),
    ...(typeof row.held === 'string' ? { held: row.held } : {}),
    ...(typeof row.wakeFailed === 'boolean' ? { wakeFailed: row.wakeFailed } : {})
  }
}

function episodeResult(ep: EpisodeState, mail: Source['mail']): string {
  if (ep.messageId) {
    const wakeMsg = mail.find(msg => msg.id === ep.messageId)
    if (wakeMsg?.read === true) return 'leído'
  }
  if (ep.held) return 'retenido: ' + ep.held
  return 'sin efecto'
}

async function preflightTarget(
  orca: OrcaWorkerApi, scanned: Scanned, own: Set<string>,
  current: (terminal: string) => boolean, terminal: string
): Promise<string | undefined> {
  if (!terminal || own.has(terminal) || !current(terminal)) return undefined
  const row = scanned.find(entry => entry.agents.some(agent => agent.terminalId === terminal))
  if (!row) return undefined
  const [{ terminals }, { agents }, { workspaces }] = await Promise.all([
    orca.host.call('terminal.list', { workspaceId: row.workspace.id }),
    orca.host.call('agents.list', { workspaceId: row.workspace.id }),
    orca.host.call('workspace.list', { includeStatus: true })
  ])
  const agent = agents.find(agent => agent.terminalId === terminal)
  const status = workspaces.find(workspace => workspace.id === row.workspace.id)?.status
  if (!terminals.some(tab => tab.id === terminal) || !agent || !status || status.state === 'permission' ||
      agent.state === 'working' || agent.state === 'blocked' || own.has(terminal) || !current(terminal)) {
    return undefined
  }
  return row.workspace.id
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
  const notices: Notice[] = []
  let code: string | undefined
  try {
    operation = 'statusBar.update'
    await updateQuestionsStatus(orca, view, complete)
    if (!projects.length && !complete) return
    operation = 'storage.keys'
    const { keys } = await orca.host.call('storage.keys', {})
    const marked = new Set(keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)))
    const episodes = new Map<string, EpisodeState>()
    for (const key of marked) {
      if (!key.startsWith('["g",')) continue
      operation = 'storage.get'
      const { value } = await orca.host.call('storage.get', { key: prefix + key })
      const parsed = parseEpisode(value)
      if (parsed) episodes.set(key, parsed)
    }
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
    const thresholdMs = threshold * 60_000
    const input = {
      thresholdMs, mail,
      projects: projects.map(project => ({
        ...project, agents: scanned.filter(row => row.workspace.projectId === project.id).flatMap(row => row.agents)
      }))
    }
    const now = Date.now()
    const active = causes(input)
    const present = new Set(active.map(finding => finding.key))
    const canDelete = !dryRun && complete && scanned.every(row => row.agents.length < 50)
    if (canDelete) {
      operation = 'storage.delete'
      for (const key of [...marked]) {
        const ep = episodes.get(key)
        if (!present.has(key) && (!ep || ep.notified) && current('')) {
          await orca.host.call('storage.delete', { key: prefix + key })
          marked.delete(key)
          episodes.delete(key)
        }
      }
    }

    const settleEpisode = async (key: string, ep: EpisodeState) => {
      if (!present.has(key) && canDelete && current('')) {
        await orca.host.call('storage.delete', { key: prefix + key })
        marked.delete(key)
        episodes.delete(key)
      } else {
        const updated: EpisodeState = { ...ep, notified: true }
        await orca.host.call('storage.set', { key: prefix + key, value: updated })
        episodes.set(key, updated)
        marked.add(key)
      }
    }

    const notifySupervisor = async (key: string, ep: EpisodeState, result: string): Promise<boolean> => {
      const project: Project | undefined = projects.find(entry => entry.id === ep.project)
      const notice: Notice = {
        condition: 'g', phase: 'aviso', evidence: [ep.run, ...ep.evidence], result, outcome: 'no_safe_target'
      }
      notices.push(notice)
      if (!project?.supervisor) {
        if (!dryRun) await settleEpisode(key, ep)
        return false
      }
      operation = 'comprobar estado antes de enviar'
      const workspaceId = await preflightTarget(orca, scanned, own, current, project.supervisor)
      if (!workspaceId) {
        const supLive = scanned.some(entry => entry.agents.some(agent => agent.terminalId === project.supervisor))
        if (!supLive && !dryRun) await settleEpisode(key, ep)
        return false
      }
      notice.target = project.supervisor
      notice.run = project.run
      if (dryRun) {
        notice.outcome = 'dry_run'
        return false
      }
      operation = 'orca orchestration send'
      try {
        const receipt = await sendWake(
          orca, workspaceId, own, project.run, 'vigía: ' + labels.g, [ep.run, result, ...ep.evidence],
          () => settleEpisode(key, ep)
        )
        notice.outcome = receipt.exitCode === 0 ? 'sent' : 'send_failed'
        if (receipt.exitCode !== 0) notice.exitCode = receipt.exitCode
        return receipt.exitCode === 0
      } catch {
        notice.outcome = 'send_failed'
        return false
      }
    }

    for (const [key, ep] of [...episodes.entries()]) {
      if (ep.notified || now < ep.dueAt) continue
      const result = episodeResult(ep, mail)
      await notifySupervisor(key, ep, result)
    }

    const dueFindings = evaluar(input, now, marked)
    const orderedFindings = [
      ...dueFindings.filter(finding => finding.condition === 'g'),
      ...dueFindings.filter(finding => finding.condition !== 'g')
    ]
    const wokenRuns = new Set<string>()
    for (const finding of orderedFindings) {
      if (finding.condition === 'g') {
        const notice: Notice = { condition: 'g', phase: 'despertar', evidence: finding.evidence, outcome: 'no_safe_target' }
        // Condition a already woke this run for these messages.
        if (finding.evidence.every(id => marked.has(JSON.stringify(['a', id])))) continue
        notices.push(notice)
        operation = 'comprobar estado antes de enviar'
        const workspaceId = await preflightTarget(orca, scanned, own, current, finding.target)
        if (!workspaceId || !finding.targetRun) continue
        notice.target = finding.target
        notice.run = finding.targetRun
        if (dryRun) {
          notice.outcome = 'dry_run'
          continue
        }
        operation = 'orca orchestration send'
        let wakeOk = false
        try {
          const receipt = await sendWake(
            orca, workspaceId, own, finding.targetRun, 'vigía: ' + labels.g,
            [finding.targetRun, ...finding.evidence],
            async wakeReceipt => {
              const ep: EpisodeState = {
                wakeAt: now,
                dueAt: now + wakeMeasureDelayMs,
                ...(wakeReceipt.messageId ? { messageId: wakeReceipt.messageId } : {}),
                ...(wakeReceipt.held ? { held: wakeReceipt.held } : {}),
                notified: false,
                run: finding.targetRun!,
                project: finding.project,
                evidence: finding.evidence
              }
              await orca.host.call('storage.set', { key: prefix + finding.key, value: ep })
              episodes.set(finding.key, ep)
              marked.add(finding.key)
            }
          )
          if (receipt.exitCode === 0) {
            wakeOk = true
            notice.outcome = 'sent'
            if (receipt.held) notice.held = receipt.held
            wokenRuns.add(finding.targetRun)
          } else {
            notice.outcome = 'send_failed'
            notice.exitCode = receipt.exitCode
          }
        } catch {
          notice.outcome = 'send_failed'
        }
        if (!wakeOk) {
          const failedEp: EpisodeState = {
            wakeAt: now,
            dueAt: now,
            wakeFailed: true,
            notified: false,
            run: finding.targetRun,
            project: finding.project,
            evidence: finding.evidence
          }
          const notified = await notifySupervisor(finding.key, failedEp, 'sin efecto')
          if (!notified && current('')) {
            await orca.host.call('storage.set', { key: prefix + finding.key, value: failedEp })
            episodes.set(finding.key, failedEp)
            marked.add(finding.key)
          }
        }
        continue
      }

      if (finding.condition === 'a' && finding.targetRun && wokenRuns.has(finding.targetRun)) continue
      const evidence = finding.condition === 'f' ? finding.evidence.slice(0, 1) : finding.evidence
      const notice: Notice = { condition: finding.condition, evidence, outcome: 'no_safe_target' }
      notices.push(notice)
      for (const terminal of new Set([finding.target, finding.supervisor])) {
        operation = 'comprobar estado antes de enviar'
        const workspaceId = await preflightTarget(orca, scanned, own, current, terminal)
        if (!workspaceId) continue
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
        const receipt = await sendWake(orca, workspaceId, own, run, 'vigía: ' + labels[finding.condition],
          finding.evidence, () => orca.host.call('storage.set', { key: prefix + finding.key, value: true }))
        notice.outcome = receipt.exitCode === 0 ? 'sent' : 'send_failed'
        if (receipt.exitCode !== 0) notice.exitCode = receipt.exitCode
        break
      }
    }
    const dueTimes = [
      ...active.filter(finding => finding.due > now && !marked.has(finding.key)).map(finding => finding.due),
      ...[...episodes.values()].filter(ep => !ep.notified).map(ep => (ep.dueAt > now ? ep.dueAt : now + 60_000)),
      ...(hasQuietOrchestrator(input) ? [now + thresholdMs] : [])
    ]
    const deadline = Math.min(...dueTimes)
    return Number.isFinite(deadline) ? deadline : undefined
  } catch {
    code = 'host_call_failed'
  } finally {
    orca.log(JSON.stringify({ event: 'vigia.refresh', id, outcome: code ? 'error' : complete && !notices.some(notice => notice.outcome === 'send_failed') ? 'success' : 'degraded',
      projects: projects.length, dryRun, notices, ...(code && { operation, code }) }))
  }
}
