import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { directoryExists, identifier, quote, record, reopenBlocked, SourceError, unsafeReopen } from './fuentes'
import type { Fallen, Snapshot } from './protocol'

type Result = { opened: boolean; focused: boolean }

const blockedMessages = {
  segundo_plano: 'El proyecto está en segundo plano y este trabajo tiene que correr aislado. Pedile al supervisor que lo retome.',
  control_ilegible: 'No se pudo leer el nivel o las pausas del proyecto. Pedile al supervisor que lo revise.',
  sin_sesion: 'El trabajo no tiene sesión guardada.',
  sin_perfil: 'El trabajo no tiene perfil guardado.',
  sin_conversacion: 'No se encontró la conversación guardada.'
}

function validate(input: unknown) {
  try {
    const raw = record(input)
    if (Object.keys(raw).some(key => key !== 'project' && key !== 'run') ||
        typeof raw.project !== 'string' || !raw.project.length || raw.project.length > 200 ||
        /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw.project)) throw new TypeError('project')
    return { project: raw.project, run: identifier(raw.run, /^run_./) }
  } catch (cause) {
    throw new SourceError('validar reapertura', 'invalid_input', 'Los datos del trabajo no son válidos.', cause)
  }
}

function findFallen(view: Snapshot, project: string, run: string) {
  const row = view.projects.find(item => item.id === project)
  if (view.incomplete || !row || row.error) {
    throw new SourceError('leer estado', 'project_read_failed', 'No se pudo comprobar el estado del trabajo. Actualizá (⟳) y probá de nuevo.')
  }
  return row.caidos.find(item => item.run === run)
}

const noLongerFallen = () => new SourceError('verificar trabajo', 'not_fallen', 'Este trabajo cambió desde la última lectura. Actualizá (⟳).')

function hostCode(cause: unknown) {
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
}

export function reopener(orca: OrcaWorkerApi, current: () => Promise<Snapshot>, refresh: () => Promise<Snapshot>,
  wait: (ms: number) => Promise<unknown>) {
  const pending = new Map<string, Promise<Result>>()
  const sessions = new Map<string, Promise<Result>>()
  const remembered = new Map<string, { workspaceId: string; terminalId: string; createdAt: number }>()
  const unconfirmed = new Map<string, { at: number; error: SourceError }>()
  const rows = new Map<string, Fallen>()
  // Open one at a time so each request checks the tabs after the previous one.
  let queue: Promise<unknown> = Promise.resolve()

  async function open(project: string, run: string, key: string): Promise<Result> {
    const id = randomUUID()
    let operation = 'leer estado'
    let opened = false
    let focused = false
    let fallback_directory = false
    let found: 'live' | 'woken' | 'dormant' | 'none' = 'live'
    try {
      const fallen = findFallen(await current(), project, run) ?? rows.get(key)
      if (!fallen) throw noLongerFallen()
      const blocked = reopenBlocked(fallen.session, fallen.profile, unsafeReopen(fallen))
      if (blocked) throw new SourceError('verificar conversación', blocked, blockedMessages[blocked])
      const session = fallen.session!
      const profile = fallen.profile!
      rows.set(key, fallen)

      const existing = sessions.get(session)
      if (existing) return existing
      const work = queue.then(async () => {
        operation = 'project.list'
        const projects = await orca.host.call('project.list', {})
        const local = projects.projects.find(item => item.id === project && item.hostId === 'local' && item.kind === 'git')
        if (projects.truncated || !local) throw new SourceError(operation, 'project_unavailable', 'No se pudo localizar el proyecto local.')
        async function listWorkspaces() {
          operation = 'workspace.list'
          const listed = await orca.host.call('workspace.list', {})
          if (listed.truncated) throw new SourceError(operation, 'truncated', 'No se pudieron listar todos los workspaces del proyecto.')
          return listed.workspaces.filter(item =>
            item.hostId === 'local' || (item.hostId === null && item.kind === 'folder'))
        }
        let workspaces = await listWorkspaces()

        async function liveTerminal() {
          operation = 'agents.list'
          const agents = (await Promise.all(workspaces.map(workspace =>
            orca.host.call('agents.list', { workspaceId: workspace.id })))).flatMap(result => result.agents)
          const matching = agents.filter(agent => agent.sessionId === session)
          const terminal = matching.find(agent => agent.terminalId)?.terminalId
          if (terminal) {
            unconfirmed.delete(session)
            return terminal
          }
          if (matching.length) throw new SourceError(operation, 'session_without_terminal', 'La sesión ya está abierta, pero Orca no dice en qué pestaña. Buscala en Orca.')
          const uncertain = unconfirmed.get(session)
          if (uncertain && Date.now() - uncertain.at < 60_000) throw uncertain.error
          unconfirmed.delete(session)
          const previous = remembered.get(session)
          if (previous) {
            const occupants = agents.filter(agent => agent.terminalId === previous.terminalId)
            if (occupants.some(agent => agent.sessionId && agent.sessionId !== session)) {
              remembered.delete(session)
              return undefined
            }
            if (occupants.length) return previous.terminalId
            if (Date.now() - previous.createdAt >= 60_000 || !workspaces.some(workspace => workspace.id === previous.workspaceId)) {
              remembered.delete(session)
              return undefined
            }
            operation = 'terminal.list'
            const result = await orca.host.call('terminal.list', { workspaceId: previous.workspaceId })
            if (result.terminals.some(item => item.id === previous.terminalId)) return previous.terminalId
            if (result.truncated) throw new SourceError(operation, 'truncated', 'No se pudieron listar todas las pestañas del workspace.')
            remembered.delete(session)
          }
        }

        let terminalId = await liveTerminal()
        if (!terminalId) {
          operation = 'leer estado'
          const fresh = findFallen(await refresh(), project, run)
          if (!fresh || fresh.session !== session || fresh.profile !== profile) throw noLongerFallen()
          const freshBlocked = reopenBlocked(fresh.session, fresh.profile, unsafeReopen(fresh))
          if (freshBlocked) throw new SourceError('verificar conversación', freshBlocked, blockedMessages[freshBlocked])
          workspaces = await listWorkspaces()
          terminalId = await liveTerminal()
          if (!terminalId) {
            fallback_directory = !directoryExists(fresh.worktree)
            const directory = fallback_directory ? local.path : fresh.worktree
            const workspace = workspaces.find(item => item.path === directory &&
              (item.projectId === project || item.path === local.path) &&
              (item.hostId === 'local' || item.path === local.path))
            if (!workspace) throw new SourceError('buscar workspace', 'no_workspace', 'Orca no tiene la carpeta del trabajo entre sus workspaces. Pedile al supervisor que lo retome.')
            const slug = fresh.intent === 'intent/intent.md' ? local.name
              : fresh.intent.replace(/^intent\//, '').replace(/\/intent\.md$/, '').replaceAll('/', '-')
            if (!fallback_directory) {
              // Tabs of a workspace Orca has not opened since it restarted are not listed, and a second process
              // would resume the same session once they wake up.
              operation = 'workspace.open'
              await orca.host.call('workspace.open', { workspaceId: workspace.id })
              for (let attempt = 0; !terminalId && attempt < 10; attempt++) {
                await wait(1000)
                terminalId = await liveTerminal()
              }
              if (terminalId) found = 'woken'
              else {
                operation = 'terminal.list'
                const tabs = await orca.host.call('terminal.list', { workspaceId: workspace.id })
                terminalId = tabs.terminals.find(item => item.title === 'orq-' + slug)?.id
                if (terminalId) found = 'dormant'
                else if (tabs.truncated) throw new SourceError(operation, 'truncated', 'No se pudieron listar todas las pestañas del workspace.')
              }
            }
            if (!terminalId) {
              found = 'none'
              let message = 'El usuario reabrió tu pestaña desde el panel. Corré `orca orchestration run-use --id ' + run +
                '`, cargá `supervisar`, leé los mensajes sin leer, mandá el alta de nuevo y seguí con lo pendiente.'
              if (fallback_directory) message += ' Tu carpeta ' + fresh.worktree + ' ya no está disponible: estás en la principal del proyecto.'
              const command = [profile, '--resume', session, '--effort', fresh.effort, '--autocompact', '500k', '--', message].map(quote).join(' ')
              operation = 'terminal.create'
              try {
                ;({ terminalId } = await orca.host.call('terminal.create', { workspaceId: workspace.id, title: 'orq-' + slug, command }))
              } catch (cause) {
                const error = new SourceError(operation, 'creation_unconfirmed', 'Orca no confirmó la apertura. Mirá si se abrió antes de reintentar.', cause)
                unconfirmed.set(session, { at: Date.now(), error })
                throw error
              }
              opened = true
              remembered.set(session, { workspaceId: workspace.id, terminalId, createdAt: Date.now() })
            }
          }
        }
        operation = 'terminal.focus'
        let focusCode = 'not_focused'
        try {
          ;({ focused } = await orca.host.call('terminal.focus', { terminalId }))
        } catch (cause) {
          if (!opened) throw cause
          focusCode = hostCode(cause) ?? 'host_call_failed'
        }
        orca.log(JSON.stringify({ event: 'panel.reopen', id, run, outcome: focused ? 'success' : 'degraded', opened, focused, fallback_directory, found,
          ...(!focused && { operation, code: focusCode }) }))
        return { opened, focused }
      })
      sessions.set(session, work)
      queue = work.catch(() => undefined) // The caller reports the error below.
      try {
        return await work
      } finally {
        sessions.delete(session)
      }
    } catch (cause) {
      const error = cause instanceof SourceError ? cause : new SourceError(operation,
        hostCode(cause) ?? 'host_call_failed',
        operation.endsWith('.list') ? 'No se pudo listar el estado de Orca.' : operation === 'terminal.focus' ? 'No se pudo ir a la pestaña.' : 'No se pudo reabrir la pestaña.', cause)
      orca.log(JSON.stringify({ event: 'panel.reopen', id, run, outcome: 'error', opened, focused, fallback_directory,
        operation: error.operation, code: error.code,
        ...(error.code === 'creation_unconfirmed' && hostCode(error.cause) && { cause_code: hostCode(error.cause) }) }))
      throw error
    }
  }

  return (input: unknown): Promise<Result> => {
    const { project, run } = validate(input)
    const key = JSON.stringify([project, run])
    const existing = pending.get(key)
    if (existing) return existing
    const result = open(project, run, key).finally(() => pending.delete(key))
    pending.set(key, result)
    return result
  }
}
