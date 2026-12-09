import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { snapshot } from './fuentes'
import type { Snapshot } from './protocol'

const minute = 60_000
const debounce = 5_000
let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  let started = -Infinity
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
        const view = await snapshot(orca, failures)
        recent = { view }
        orca.log(JSON.stringify({ event: 'panel.refresh', id, outcome: failures.length || view.incomplete ? 'degraded' : 'success',
          projects: view.projects.length, failures }))
        orca.panels.post('pendientes.changed', { ok: true })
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
      }
    })()
    return inflight
  }

  function schedule(wait: number) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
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

  orca.events.on('agent.status.changed', () => schedule(debounce))
  stop = () => clearTimeout(timer)
}

export function deactivate() {
  stop?.()
}
