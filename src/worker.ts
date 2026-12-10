import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { snapshot } from './fuentes'
import { vigilar } from './vigia-worker'
import type { Snapshot } from './protocol'

const minute = 60_000
const debounce = 5_000
let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  let started = -Infinity
  let stopped = false
  let dirty = false
  let deadline: number | undefined
  const own = new Set<string>()
  const unsafe = new Map<string, boolean>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<Snapshot> | undefined
  // Reuse the latest view inside the rate limit. A new worker always rereads Orca.
  let recent: { view: Snapshot } | { error: Error } | undefined

  function read(): Promise<Snapshot> {
    started = performance.now()
    const id = randomUUID()
    const failures: { operation: string; code: string }[] = []
    inflight = (async () => {
      try {
        const source = await snapshot(orca, failures, own)
        const { view } = source
        recent = { view }
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: failures.length || view.incomplete ? 'degraded' : 'success',
          projects: view.projects.length, caidos: view.projects.reduce((sum, project) => sum + project.caidos.length, 0),
          failures }))
        orca.panels.post('pendientes.changed', { ok: true })
        if (!stopped) deadline = await vigilar(orca, source, own, terminal => !stopped && !unsafe.get(terminal), id)
        return view
      } catch (cause) {
        const known = cause instanceof Error && 'operation' in cause && 'code' in cause
        const error = new Error(known ? cause.message : 'No se pudieron leer los proyectos de Orca.', { cause })
        recent = { error }
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: 'error',
          operation: known ? cause.operation : 'leer proyectos de Orca', code: known ? cause.code : 'snapshot_failed' }))
        orca.panels.post('pendientes.changed', { ok: false })
        throw error
      } finally {
        inflight = undefined
        if (stopped) clearTimeout(timer)
        else if (dirty) {
          dirty = false
          schedule(debounce)
        } else if (deadline !== undefined) {
          const wait = deadline - Date.now()
          deadline = undefined
          schedule(wait)
        }
      }
    })()
    return inflight
  }

  function schedule(wait: number) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (inflight) {
        dirty = true
        return
      }
      // read() already reported the failure in the log and notified the panel.
      void read().catch(() => undefined)
    }, Math.max(wait, started + minute - performance.now()))
  }

  orca.panels.handle('pendientes', async input => {
    if (inflight) return inflight
    if (!recent || performance.now() - started >= minute) {
      clearTimeout(timer)
      return read()
    }
    if (input?.refresh) schedule(0)
    if ('error' in recent) throw recent.error
    return recent.view
  })

  orca.events.on('agent.status.changed', event => {
    if (event.terminalId && own.has(event.terminalId)) return
    if (event.terminalId) {
      const main = event.mainAgent?.state
      unsafe.set(event.terminalId, event.state === 'working' || event.state === 'blocked' ||
        main === 'working' || main === 'blocked')
    }
    if (inflight) dirty = true
    else schedule(debounce)
  })
  schedule(debounce)
  stop = () => {
    stopped = true
    clearTimeout(timer)
  }
}

export function deactivate() {
  stop?.()
}
