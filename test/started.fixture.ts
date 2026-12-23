import { mock } from 'node:test'
import { mountWorker } from 'orca/testing'

// Tests of an already running worker activate it past the startup window, where fallen rows are not held.
export async function mountStarted(...args: Parameters<typeof mountWorker>) {
  const now = performance.now.bind(performance)
  const clock = mock.method(performance, 'now', () => now() - 31_000)
  try { return await mountWorker(...args) } finally { clock.mock.restore() }
}
