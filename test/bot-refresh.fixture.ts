import { setTimeout as delay } from 'node:timers/promises'
import type { mountWorker } from 'orca/testing'

type Worker = Awaited<ReturnType<typeof mountWorker>>

export async function waitForBotRefresh(worker: Worker) {
  const panel = worker.logs.map(line => JSON.parse(line)).findLast(row => row.event === 'panel.refresh')
  const deadline = process.hrtime.bigint() + 5_000_000_000n
  while (!worker.logs.some(line => {
    const row = JSON.parse(line)
    return row.event === 'bot.refresh' && row.id === panel?.id
  })) {
    if (process.hrtime.bigint() >= deadline) throw new Error('fixture: bot did not finish the project refresh')
    await delay(5)
  }
  // The relay logs its outcome before the worker publishes the updated view.
  await new Promise<void>(resolve => setImmediate(resolve))
}

export async function readAfterBotRefresh(worker: Worker) {
  await worker.request('pendientes')
  await waitForBotRefresh(worker)
  return worker.request('pendientes')
}
