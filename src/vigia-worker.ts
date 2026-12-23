import type { OrcaWorkerApi } from 'orca/worker'
import { sendWake, SourceError, type snapshot } from './fuentes'
import { causes, evaluar, hasQuietOrchestrator, type Project } from './vigia'

type Source = Awaited<ReturnType<typeof snapshot>>
type Scanned = { workspace: Source['watched'][number]; agents: Source['projects'][number]['agents'] }[]
type Issue = { operation: string; code: string }
type Notice = {
  condition: string
  project?: string
  phase?: 'despertar' | 'aviso'
  evidence: string[]
  target?: string
  run?: string
  result?: string
  held?: string
  outcome: string
  exitCode?: number
  operation?: string
  code?: string
}
type EpisodeState = {
  wakeAt: number
  dueAt: number
  messageId?: string
  held?: string
  wakeFailed?: boolean
  receiptUnknown?: boolean
  wakeIssue?: Issue
  notified: boolean
  run: string
  project: string
  evidence: string[]
}

type ReadFailure = Issue & { count: number; told?: boolean; logged?: boolean }
type Watch = {
  supervisor?: { run: string; terminal: string }
  failures: Map<'estado' | 'mail', ReadFailure>
}

const prefix = 'vigia:'
// Stored notices of failed reads; the cleanup of the other conditions must not see them.
const readPrefix = '["leer",'
const failedReadsBeforeNotice = 3
// Kept per worker: only a delivered or uncertain notice goes to storage.
const watches = new WeakMap<OrcaWorkerApi, Map<string, Watch>>()
const wakeMeasureDelayMs = 2 * 60_000
const heartbeatRetryMs = 60_000
const activeHeartbeats = new WeakSet<OrcaWorkerApi>()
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
  const issue = row.wakeIssue as Partial<Issue> | undefined
  return {
    wakeAt: row.wakeAt,
    dueAt: row.dueAt,
    notified: row.notified,
    run: row.run,
    project: row.project,
    evidence: row.evidence as string[],
    ...(typeof row.messageId === 'string' ? { messageId: row.messageId } : {}),
    ...(typeof row.held === 'string' ? { held: row.held } : {}),
    ...(typeof row.wakeFailed === 'boolean' ? { wakeFailed: row.wakeFailed } : {}),
    ...(typeof row.receiptUnknown === 'boolean' ? { receiptUnknown: row.receiptUnknown } : {}),
    ...(typeof issue?.code === 'string' && typeof issue.operation === 'string'
      ? { wakeIssue: { operation: issue.operation, code: issue.code } } : {})
  }
}

function parseHeldReplyWake(value: unknown, run: string): { held: string; messageId?: string } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (row.run !== run || typeof row.held !== 'string' || !row.held) return undefined
  return { held: row.held, ...(typeof row.messageId === 'string' && row.messageId ? { messageId: row.messageId } : {}) }
}

function episodeResult(ep: EpisodeState, mail: Source['mail']): string {
  const wakeMsg = ep.messageId ? mail.find(msg => msg.id === ep.messageId) : undefined
  let result: string
  if (ep.wakeFailed) result = 'no se pudo despertar'
  else if (wakeMsg?.read === true) result = 'leído'
  else if (ep.held) result = 'retenido: ' + ep.held
  else if (ep.receiptUnknown || !ep.messageId) result = 'desconocido'
  else result = wakeMsg ? 'sin efecto' : 'desconocido'
  return ep.wakeIssue ? result + ' (' + ep.wakeIssue.operation + ', ' + ep.wakeIssue.code + ')' : result
}

function wakeError(notice: Notice, cause: unknown) {
  const error = cause instanceof SourceError ? cause : new SourceError(
    'orca orchestration send', 'wake_send_failed', 'No se pudo confirmar el envío del vigía.', cause
  )
  notice.outcome = error.uncertainDelivery ? 'delivery_uncertain' : 'send_failed'
  notice.operation = error.operation
  notice.code = error.code
  return error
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

/** When to read again while some failed read has no delivered or logged notice. */
export function readRetryAt(orca: OrcaWorkerApi): number {
  const pending = [...watches.get(orca)?.values() ?? []]
    .some(watch => [...watch.failures.values()].some(failure => !failure.told && !failure.logged))
  return pending ? Date.now() + heartbeatRetryMs : Infinity
}

/** Counts consecutive failures per project and read; synchronous so no later error can skip it. */
function countReads(orca: OrcaWorkerApi, { view, projects, known, reads }: Source) {
  const memory = watches.get(orca) ?? new Map<string, Watch>()
  watches.set(orca, memory)
  // A truncated list cannot tell that a project is gone.
  if (!view.incomplete) for (const id of memory.keys()) if (!known.includes(id)) memory.delete(id)
  for (const { project, read, failure } of reads) {
    const watch: Watch = memory.get(project) ?? { failures: new Map() }
    memory.set(project, watch)
    const previous = watch.failures.get(read)
    if (failure) watch.failures.set(read, { ...previous, ...failure, count: (previous?.count ?? 0) + 1 })
    else watch.failures.delete(read)
  }
  for (const { id, supervisor, run } of projects) {
    const watch = memory.get(id)
    if (watch) watch.supervisor = supervisor ? { run, terminal: supervisor } : undefined
  }
  return memory
}

async function notifyFailedReads(
  orca: OrcaWorkerApi, source: Source, own: Set<string>, current: (terminal: string) => boolean,
  dryRun: boolean, memory: Map<string, Watch>, notices: Notice[]
) {
  const { keys } = await orca.host.call('storage.keys', {})
  const stored = new Set(keys.filter(key => key.startsWith(prefix + readPrefix)))
  const keyOf = (project: string, read: string) => prefix + JSON.stringify(['leer', project, read])
  for (const { project, read, failure } of source.reads) {
    const key = keyOf(project, read)
    if (!failure && stored.has(key) && current('')) await orca.host.call('storage.delete', { key })
  }
  let scanned: Scanned | undefined
  for (const [project, { supervisor, failures }] of memory) {
    for (const [read, failure] of failures) {
      // Once log-only is off the logged notice is owed again, rereads included.
      if (!dryRun) failure.logged = false
      if (failure.count < failedReadsBeforeNotice || failure.told) continue
      const key = keyOf(project, read)
      if (stored.has(key)) {
        failure.told = true
        continue
      }
      if (!supervisor || (dryRun && failure.logged)) continue
      const notice: Notice = {
        condition: 'lectura', project, evidence: [failure.operation, failure.code], outcome: 'no_safe_target'
      }
      notices.push(notice)
      if (dryRun) {
        failure.logged = true
        notice.outcome = 'dry_run'
        continue
      }
      // Any watched workspace: with estado down, the last good read is all that names the supervisor.
      scanned ??= await Promise.all(source.watched.map(async workspace => ({
        workspace, agents: (await orca.host.call('agents.list', { workspaceId: workspace.id })).agents
      })))
      const workspaceId = await preflightTarget(orca, scanned, own, current, supervisor.terminal)
      if (!workspaceId) continue
      notice.target = supervisor.terminal
      notice.run = supervisor.run
      const delivered = async () => {
        failure.told = true
        await orca.host.call('storage.set', { key, value: true })
      }
      try {
        const receipt = await sendWake(orca, workspaceId, own, supervisor.run, 'vigía: no puedo leer', notice.evidence, delivered)
        notice.outcome = receipt.exitCode === 0 ? 'sent' : 'send_failed'
        if (receipt.exitCode !== 0) notice.exitCode = receipt.exitCode
      } catch (cause) {
        if (wakeError(notice, cause).uncertainDelivery) await delivered()
      }
    }
  }
}

export async function vigilar(
  orca: OrcaWorkerApi, source: Source, own: Set<string>,
  current: (terminal: string) => boolean, id: string
): Promise<number | undefined> {
  const { view, settings, watched, projects, mail, complete } = source
  const dryRun = settings.dryRun !== false
  let operation = 'statusBar.update'
  const notices: Notice[] = []
  const issues: Issue[] = []
  const retryHeartbeat = () => activeHeartbeats.has(orca) ? Date.now() + heartbeatRetryMs : undefined
  let code: string | undefined
  const memory = countReads(orca, source)
  try {
    // Its own catch: a failed notice must not stop the other conditions.
    try {
      await notifyFailedReads(orca, source, own, current, dryRun, memory, notices)
    } catch (cause) {
      issues.push(cause instanceof SourceError
        ? { operation: cause.operation, code: cause.code }
        : { operation: 'avisar lecturas fallidas', code: 'host_call_failed' })
    }
    operation = 'statusBar.update'
    await updateQuestionsStatus(orca, view, complete)
    if (!projects.length && !complete) return retryHeartbeat()
    operation = 'storage.keys'
    const { keys } = await orca.host.call('storage.keys', {})
    const marked = new Set(keys.filter(key => key.startsWith(prefix) && !key.startsWith(prefix + readPrefix))
      .map(key => key.slice(prefix.length)))
    const episodes = new Map<string, EpisodeState>()
    for (const key of marked) {
      if (!key.startsWith('["g",')) continue
      operation = 'storage.get'
      const { value } = await orca.host.call('storage.get', { key: prefix + key })
      const parsed = parseEpisode(value)
      if (parsed) {
        episodes.set(key, parsed)
        if (!parsed.notified) activeHeartbeats.add(orca)
      } else {
        marked.delete(key)
        if (!issues.length) issues.push({ operation, code: 'invalid_episode' })
      }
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
    const hasQuietRun = hasQuietOrchestrator(input)
    if (hasQuietRun) activeHeartbeats.add(orca)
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

    const notifySupervisor = async (key: string, ep: EpisodeState, result: string) => {
      const project: Project | undefined = projects.find(entry => entry.id === ep.project)
      const notice: Notice = {
        condition: 'g', phase: 'aviso', evidence: [ep.run, ...ep.evidence], result, outcome: 'no_safe_target'
      }
      notices.push(notice)
      if (!project?.supervisor) {
        if (!dryRun) await settleEpisode(key, ep)
        return
      }
      operation = 'comprobar estado antes de enviar'
      const workspaceId = await preflightTarget(orca, scanned, own, current, project.supervisor)
      if (!workspaceId) {
        const supLive = scanned.some(entry => entry.agents.some(agent => agent.terminalId === project.supervisor))
        if (!supLive && !dryRun) await settleEpisode(key, ep)
        return
      }
      notice.target = project.supervisor
      notice.run = project.run
      if (dryRun) {
        notice.outcome = 'dry_run'
        return
      }
      operation = 'orca orchestration send'
      try {
        const receipt = await sendWake(
          orca, workspaceId, own, project.run, 'vigía: ' + labels.g, [ep.run, result, ...ep.evidence],
          () => settleEpisode(key, ep)
        )
        notice.outcome = receipt.exitCode === 0 ? 'sent' : 'send_failed'
        if (receipt.exitCode !== 0) notice.exitCode = receipt.exitCode
      } catch (cause) {
        const error = wakeError(notice, cause)
        if (error.uncertainDelivery) await settleEpisode(key, ep)
      }
    }

    for (const [key, ep] of [...episodes.entries()]) {
      if (ep.notified || now < ep.dueAt || (!complete && ep.messageId)) continue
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
        const run = finding.targetRun
        if (!run) continue
        const replyKeys = finding.evidence.map(id => JSON.stringify(['a', id])).filter(key => marked.has(key))
        operation = 'storage.get'
        const routes = await Promise.all(replyKeys.map(key => orca.host.call('storage.get', { key: prefix + key })))
        if (routes.length === finding.evidence.length && routes.every(route => route.value === run)) continue
        const heldWake = routes.map(route => parseHeldReplyWake(route.value, run)).find(wake => wake !== undefined)
        notices.push(notice)
        const saveEpisode = async (ep: EpisodeState) => {
          activeHeartbeats.add(orca)
          await orca.host.call('storage.set', { key: prefix + finding.key, value: ep })
          episodes.set(finding.key, ep)
          marked.add(finding.key)
        }
        const episode: EpisodeState = {
          wakeAt: now, dueAt: now + wakeMeasureDelayMs, notified: false,
          run, project: finding.project, evidence: finding.evidence
        }
        if (heldWake && !dryRun) {
          if (!current('')) continue
          operation = 'storage.set'
          await saveEpisode({ ...episode, ...heldWake })
          notice.run = run
          notice.held = heldWake.held
          notice.outcome = 'reused_held_wake'
          wokenRuns.add(run)
          continue
        }

        operation = 'comprobar estado antes de enviar'
        const workspaceId = await preflightTarget(orca, scanned, own, current, finding.target)
        if (!workspaceId) continue
        notice.target = finding.target
        notice.run = run
        if (dryRun) {
          notice.outcome = 'dry_run'
          continue
        }
        operation = 'orca orchestration send'
        let wakeFailure: SourceError | undefined
        try {
          const receipt = await sendWake(
            orca, workspaceId, own, finding.targetRun, 'vigía: ' + labels.g,
            [finding.targetRun, ...finding.evidence],
            wakeReceipt => saveEpisode({
              ...episode,
              ...(wakeReceipt.messageId ? { messageId: wakeReceipt.messageId } : { receiptUnknown: true }),
              ...(wakeReceipt.held ? { held: wakeReceipt.held } : {})
            })
          )
          if (receipt.exitCode === 0) {
            notice.outcome = 'sent'
            if (receipt.held) notice.held = receipt.held
            if (!receipt.messageId) {
              notice.operation = operation
              notice.code = 'wake_receipt_missing_id'
            }
            wokenRuns.add(finding.targetRun)
            continue
          }
          notice.outcome = 'send_failed'
          notice.exitCode = receipt.exitCode
        } catch (cause) {
          wakeFailure = wakeError(notice, cause)
        }
        const failedEp: EpisodeState = {
          ...episode,
          dueAt: now,
          ...(wakeFailure?.uncertainDelivery ? { receiptUnknown: true } : { wakeFailed: true }),
          ...(wakeFailure ? { wakeIssue: { operation: wakeFailure.operation, code: wakeFailure.code } } : {})
        }
        if (failedEp.receiptUnknown) wokenRuns.add(finding.targetRun)
        try {
          await notifySupervisor(finding.key, failedEp, episodeResult(failedEp, mail))
        } finally {
          if (!episodes.get(finding.key)?.notified && current('')) {
            operation = 'storage.set'
            await saveEpisode(failedEp)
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
          finding.evidence, ({ held, messageId }) => orca.host.call('storage.set', {
            key: prefix + finding.key,
            value: finding.condition === 'a'
              ? held ? { run, held, ...(messageId ? { messageId } : {}) } : run
              : true
          }))
        if (finding.condition === 'a' && receipt.held) notice.held = receipt.held
        notice.outcome = receipt.exitCode === 0 ? 'sent' : 'send_failed'
        if (receipt.exitCode !== 0) notice.exitCode = receipt.exitCode
        break
      }
    }
    const pending = [...episodes.values()].filter(ep => !ep.notified)
    if (complete && !hasQuietRun && !pending.length) activeHeartbeats.delete(orca)
    const dueTimes = [
      ...active.filter(finding => finding.due > now && !marked.has(finding.key)).map(finding => finding.due),
      ...pending.map(ep => (ep.dueAt > now ? ep.dueAt : now + heartbeatRetryMs)),
      ...(hasQuietRun ? [now + thresholdMs] : []),
      ...(!complete ? [retryHeartbeat() ?? Infinity] : [])
    ]
    const deadline = Math.min(...dueTimes)
    return Number.isFinite(deadline) ? deadline : undefined
  } catch (cause) {
    if (cause instanceof SourceError) operation = cause.operation
    code = cause instanceof SourceError ? cause.code : 'host_call_failed'
    return retryHeartbeat()
  } finally {
    const degraded = !complete || issues.length > 0 || notices.some(notice => notice.code || notice.outcome === 'send_failed')
    orca.log(JSON.stringify({ event: 'vigia.refresh', id, outcome: code ? 'error' : degraded ? 'degraded' : 'success',
      projects: projects.length, dryRun, notices, ...(issues.length && { issues }), ...(code && { operation, code }) }))
  }
}
