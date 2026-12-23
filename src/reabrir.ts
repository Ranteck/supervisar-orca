import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { directoryExists, identifier, quote, record, reopenBlocked, runProcess, SourceError, unsafeReopen } from './fuentes'
import type { Dormant, Fallen, Snapshot } from './protocol'

type Result = { opened: boolean; focused: boolean; notified?: false }
type Wait = (ms: number) => Promise<void>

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
  // Orca may not have attached the tabs yet: waking or reopening now could type into a live one.
  if (view.checking) {
    throw new SourceError('leer estado', 'startup_check', 'El plugin recién arranca y está comprobando las pestañas. Probá en unos segundos.')
  }
  if (view.incomplete || !row || row.error) {
    throw new SourceError('leer estado', 'project_read_failed', 'No se pudo comprobar el estado del trabajo. Actualizá (⟳) y probá de nuevo.')
  }
  // Pausing or unpausing between two reads moves the job to the other list.
  return [...row.caidos, ...row.suspendidos, ...row.dormidas ?? []].find(item => item.run === run)
}

const isDormant = (row: Fallen): row is Dormant => 'terminal' in row

// No shell-active characters: the tab may turn out to be a plain shell.
const resumeMessage = (run: string) => 'El usuario reabrió tu pestaña desde el panel. Corré orca orchestration run-use --id ' + run +
  ', cargá supervisar, leé los mensajes sin leer, mandá el alta de nuevo y seguí con lo pendiente.'

const noLongerFallen = () => new SourceError('verificar trabajo', 'not_fallen', 'Este trabajo cambió desde la última lectura. Actualizá (⟳).')

function hostCode(cause: unknown) {
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined
}

// Reading a sleeping tab wakes it, and Orca gives it a new terminal id. Undefined means: create the tab.
async function wake(orca: OrcaWorkerApi, wait: Wait, workspaceId: string, title: string, session: string,
    step: (operation: string) => void, onRead: () => void) {
  step('terminal.list')
  const listed = await orca.host.call('terminal.list', { workspaceId })
  if (listed.truncated) throw new SourceError('terminal.list', 'truncated', 'No se pudieron listar todas las pestañas del workspace.')
  step('agents.list')
  const before = (await orca.host.call('agents.list', { workspaceId })).agents
  const candidates = listed.terminals.filter(terminal => terminal.title === title &&
    !before.some(agent => agent.terminalId === terminal.id && agent.sessionId && agent.sessionId !== session))
  if (!candidates.length) return undefined
  if (candidates.length > 1) throw new SourceError('buscar pestaña', 'several_tabs', 'Hay varias pestañas de este trabajo en Orca. Cerrá las que sobran.')
  const notReturned = (operation: string, code: string, cause?: unknown) => new SourceError(operation, code,
    'La pestaña de este trabajo sigue en Orca, pero no volvió. Cerrala en Orca.', cause)
  step('terminal.read')
  try {
    await orca.host.call('terminal.read', { terminalId: candidates[0].id })
  } catch (cause) {
    throw notReturned('terminal.read', 'wake_failed', cause)
  }
  onRead()
  step('agents.list')
  for (let second = 0; second < 30; second++) {
    await wait(1000)
    const { agents } = await orca.host.call('agents.list', { workspaceId })
    const woken = agents.find(agent => agent.sessionId === session && agent.terminalId)?.terminalId
    if (woken) return woken
    // The tab came back running something else: leave it alone.
    if (agents.some(agent => agent.title === title && agent.sessionId && agent.sessionId !== session &&
        !before.some(old => old.sessionId === agent.sessionId))) return undefined
  }
  throw notReturned('agents.list', 'wake_timeout')
}

type Tab = { handle: string; tabId?: unknown; leafId?: unknown; ptyId?: unknown; connected?: unknown; verdict?: unknown }
type Pane = { tabId: string; leafId: string }

const uncheckedTab = (code: string, cause?: unknown) => new SourceError('orca terminal list', code,
  'No se pudo comprobar la pestaña: no se despertó. Actualizá (⟳) y probá de nuevo.', cause)
const otherConversation = () => new SourceError('agents.list', 'session_changed',
  'La pestaña tiene otra conversación o ninguna: no se le escribió nada. Buscá este trabajo en Orca.')

// Dormant rows wake with the CLI: its Ctrl+U was measured to wake a tab without changing the view or leaving a draft.
async function orcaCli(cliDirectory: string, args: string[], timeout?: number) {
  const { exitCode, stdout } = await runProcess(['orca', ...args, '--json'], cliDirectory, 'orca ' + args.slice(0, 2).join(' '), undefined, timeout)
  return { exitCode, payload: record(JSON.parse(stdout)) }
}

// Keeps only the code of an Orca error: its message and data may hold anything.
function orcaError(payload: Record<string, unknown>) {
  const code = (payload.error as { code?: unknown } | undefined)?.code
  return Object.assign(new TypeError('orca'), typeof code === 'string' && /^\w{1,64}$/.test(code) ? { code } : {})
}

async function listTabs(cliDirectory: string, timeout?: number): Promise<Tab[]> {
  let result
  try {
    const { exitCode, payload } = await orcaCli(cliDirectory, ['terminal', 'list', '--limit', '10000'], timeout)
    if (exitCode !== 0 || payload.ok !== true) throw orcaError(payload)
    result = record(payload.result)
    if (!Array.isArray(result.terminals)) throw new TypeError('terminals')
  } catch (cause) {
    throw uncheckedTab('list_failed', cause)
  }
  if (result.truncated !== false) throw uncheckedTab('truncated')
  return result.terminals.map(item => record(item) as Tab)
}

// False only when Orca rejected it; an unconfirmed byte may have arrived.
async function sendWakeByte(cliDirectory: string, handle: string): Promise<{ accepted: boolean; cause?: unknown }> {
  try {
    // Ctrl+U without Enter: it wakes the tab and leaves no draft behind.
    const { payload } = await orcaCli(cliDirectory, ['terminal', 'send', '--terminal', handle, '--text', '\x15'])
    if (payload.ok === false) return { accepted: false, cause: orcaError(payload) }
    return { accepted: record(record(payload.result).send).accepted !== false }
  } catch (cause) {
    const notStarted = cause instanceof SourceError && cause.beforeTerminal
    return { accepted: !notStarted, cause }
  }
}

// sendText only writes in the active workspace, which changes a moment after the focus; the message is sent once.
async function resume(orca: OrcaWorkerApi, wait: Wait, terminalId: string, message: string, workspaceId: string, session: string):
    Promise<{ focused: boolean; failure?: { operation: string; code: string } }> {
  let operation = 'terminal.focus'
  let focused = false
  const failed = (code: string) => ({ focused, failure: { operation, code } })
  try {
    ;({ focused } = await orca.host.call('terminal.focus', { terminalId }))
    if (!focused) return failed('not_focused')
    operation = 'workspace.readContext'
    for (let attempt = 0; ; attempt++) {
      const context = await orca.host.call('workspace.readContext', {})
      if (context?.terminals.some(terminal => terminal.id === terminalId)) break
      if (attempt === 50) return failed('workspace_not_active')
      await wait(100)
    }
    // The tab may have started another conversation while the workspace changed.
    operation = 'agents.list'
    const { agents } = await orca.host.call('agents.list', { workspaceId })
    if (!agents.some(agent => agent.terminalId === terminalId && agent.sessionId === session)) return failed('session_changed')
    operation = 'terminal.sendText'
    const { accepted } = await orca.host.call('terminal.sendText', { terminalId, text: message, enter: true })
    return accepted ? { focused } : failed('not_accepted')
  } catch (cause) {
    return failed(hostCode(cause) ?? 'host_call_failed')
  }
}

export function reopener(orca: OrcaWorkerApi, current: () => Promise<Snapshot>, refresh: () => Promise<Snapshot>, wait: Wait,
    cliDirectory: string | null = null) {
  const pending = new Map<string, Promise<Result>>()
  const sessions = new Map<string, Promise<Result>>()
  const remembered = new Map<string, { workspaceId: string; terminalId: string; createdAt: number }>()
  const unconfirmed = new Map<string, { at: number; error: SourceError }>()
  const rows = new Map<string, Fallen>()
  // Messages for tabs that were woken before their session showed up.
  const unsent = new Map<string, string>()
  // The pane of each woken tab: its handle may change.
  const panes = new Map<string, Pane>()
  // Open one at a time so each request checks the tabs after the previous one.
  let queue: Promise<unknown> = Promise.resolve()

  async function open(project: string, run: string, key: string): Promise<Result> {
    const id = randomUUID()
    let operation = 'leer estado'
    let opened = false
    let focused = false
    let fallback_directory = false
    let woke = false
    let woke_other = false
    let notified = false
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

        let home = ''
        async function listAgents() {
          operation = 'agents.list'
          return (await Promise.all(workspaces.map(async workspace =>
            (await orca.host.call('agents.list', { workspaceId: workspace.id })).agents
              .map(agent => ({ ...agent, workspaceId: workspace.id }))))).flat()
        }

        async function liveTerminal() {
          const agents = await listAgents()
          const matching = agents.filter(agent => agent.sessionId === session)
          const live = matching.find(agent => agent.terminalId)
          if (live?.terminalId) {
            unconfirmed.delete(session)
            home = live.workspaceId
            return live.terminalId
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

        async function workspaceShowing(handle: string) {
          operation = 'agents.list'
          for (const workspace of workspaces) {
            const { agents } = await orca.host.call('agents.list', { workspaceId: workspace.id })
            const occupant = agents.find(agent => agent.terminalId === handle && agent.sessionId)
            if (occupant) {
              if (occupant.sessionId !== session) throw otherConversation()
              return workspace.id
            }
          }
        }

        // Returns the handle of the awake tab that holds this session, waking it first if needed.
        async function wakeDormant(seen: Dormant) {
          operation = 'leer estado'
          const listed = findFallen(await refresh(), project, run)
          if (listed && (!isDormant(listed) || listed.session !== session || listed.profile !== profile)) throw noLongerFallen()
          const listedBlocked = listed && reopenBlocked(listed.session, listed.profile, unsafeReopen(listed))
          if (listedBlocked) throw new SourceError('verificar conversación', listedBlocked, blockedMessages[listedBlocked])
          if (!cliDirectory) {
            throw new SourceError('buscar CLI de Orca', 'no_cli', 'Para despertar esta pestaña hace falta el CLI de Orca y no se encontró. Abrila en Orca y escribile «seguí».')
          }
          const known = panes.get(session)
          let handle = (listed ?? seen).terminal
          let tabs: Tab[] = []
          const find = async (pane: Pane | undefined, timeout?: number) => {
            operation = 'orca terminal list'
            return (tabs = await listTabs(cliDirectory!, timeout)).find(tab => pane
              ? tab.tabId === pane.tabId && tab.leafId === pane.leafId : tab.handle === handle)
          }
          if (known) handle = (await find(known))?.handle ?? handle
          let workspaceId = await workspaceShowing(handle)
          if (!workspaceId) throw otherConversation()
          const holders = (await listAgents()).filter(agent => agent.sessionId === session)
          // Read right before waking: a byte sent to an awake tab would erase what the user typed.
          const tab = await find(known)
          if (!tab) {
            panes.delete(session)
            throw uncheckedTab('tab_missing')
          }
          if (typeof tab.ptyId === 'string' && tab.ptyId) {
            home = workspaceId
            return tab.handle
          }
          // Reopened by hand elsewhere: waking this tab would run the conversation twice.
          const other = holders.find(agent => tabs.some(item =>
            item.handle === agent.terminalId && typeof item.ptyId === 'string' && item.ptyId))
          if (other?.terminalId) {
            home = other.workspaceId
            return other.terminalId
          }
          const { tabId, leafId } = tab
          if (tab.ptyId !== null || tab.connected !== true || tab.verdict !== 'exited' ||
              typeof tabId !== 'string' || typeof leafId !== 'string') throw uncheckedTab('tab_unreadable')
          // Only an awake tab may be visited once estado stops listing it.
          if (!listed) throw noLongerFallen()

          operation = 'orca terminal send'
          const owed = unsent.has(session)
          const sent = await sendWakeByte(cliDirectory, handle)
          const sendFailed = () => new SourceError('orca terminal send', 'send_failed', 'Orca no aceptó despertar la pestaña. Abrila en Orca y escribile «seguí».', sent.cause)
          if (!sent.accepted) {
            if (!owed) panes.delete(session)
            throw sendFailed()
          }
          woke = true
          unsent.set(session, resumeMessage(run))
          panes.set(session, { tabId, leafId })

          const deadline = Date.now() + 30_000
          let listFailure: unknown
          for (;;) {
            try {
              const now = await find({ tabId, leafId }, Math.max(1000, deadline - Date.now()))
              if (now && typeof now.ptyId === 'string' && now.ptyId) {
                workspaceId = await workspaceShowing(now.handle)
                if (workspaceId) {
                  home = workspaceId
                  return now.handle
                }
              }
            } catch (cause) {
              if (cause instanceof SourceError && cause.code === 'session_changed') throw cause
              // A passing failure: keep looking, and report it if the tab never shows up.
              listFailure = cause
            }
            if (Date.now() >= deadline) {
              throw new SourceError('orca terminal list', 'wake_timeout',
                'La pestaña no volvió en 30 segundos: no se le escribió nada. Abrila en Orca y escribile «seguí».', listFailure ?? sent.cause)
            }
            await wait(500)
          }
        }

        async function finish(terminalId: string, message = unsent.get(session)) {
          let failure: { operation: string; code: string } | undefined
          if (message) {
            unsent.delete(session)
            panes.delete(session)
            ;({ focused, failure } = await resume(orca, wait, terminalId, message, home, session))
            notified = !failure
          } else {
            operation = 'terminal.focus'
            let focusCode = 'not_focused'
            try {
              ;({ focused } = await orca.host.call('terminal.focus', { terminalId }))
            } catch (cause) {
              if (!opened) throw cause
              focusCode = hostCode(cause) ?? 'host_call_failed'
            }
            if (!focused) failure = { operation, code: focusCode }
          }
          orca.log(JSON.stringify({ event: 'panel.reopen', id, run, outcome: failure ? 'degraded' : 'success', opened, focused, woke, notified,
            fallback_directory, ...(woke_other && { woke_other }), ...failure }))
          return { opened, focused, ...(message && !notified && { notified: false as const }) }
        }

        if (isDormant(fallen)) return finish(await wakeDormant(fallen))

        let terminalId = await liveTerminal()
        let message: string | undefined
        if (!terminalId) {
          operation = 'leer estado'
          const fresh = findFallen(await refresh(), project, run)
          if (!fresh || isDormant(fresh) || fresh.session !== session || fresh.profile !== profile) throw noLongerFallen()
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
            const slug = fresh.intent === 'intent/intent.md' ? basename(local.path)
              : fresh.intent.replace(/^intent\//, '').replace(/\/intent\.md$/, '').replaceAll('/', '-')
            let text = resumeMessage(run)
            if (fallback_directory) {
              const path = /^[\p{L}\p{N}/._ -]+$/u.test(fresh.worktree) ? ' ' + fresh.worktree : ''
              text += ' Tu carpeta' + path + ' ya no está disponible: estás en la principal del proyecto.'
            }
            const title = 'orq-' + slug
            try {
              terminalId = await wake(orca, wait, workspace.id, title, session, step => { operation = step }, () => { woke = true })
            } catch (cause) {
              if (woke) unsent.set(session, text)
              throw cause
            }
            if (terminalId) {
              message = text
              home = workspace.id
            } else {
              // The session may have started elsewhere while the tab was waking.
              terminalId = await liveTerminal()
            }
            if (!terminalId) {
              woke_other = woke
              unsent.delete(session)
              panes.delete(session)
              const command = [profile, '--resume', session, '--effort', fresh.effort, '--autocompact', '500k', '--', text].map(quote).join(' ')
              operation = 'terminal.create'
              try {
                ;({ terminalId } = await orca.host.call('terminal.create', { workspaceId: workspace.id, title, command }))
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
        return finish(terminalId, message)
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
      orca.log(JSON.stringify({ event: 'panel.reopen', id, run, outcome: 'error', opened, focused, woke, notified,
        fallback_directory, operation: error.operation, code: error.code,
        ...(['creation_unconfirmed', 'wake_failed', 'wake_timeout', 'send_failed', 'list_failed'].includes(error.code) && hostCode(error.cause) && { cause_code: hostCode(error.cause) }) }))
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
