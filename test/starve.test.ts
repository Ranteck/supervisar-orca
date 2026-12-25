import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, test } from 'orca/testing'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'

test('agent events every 3 s cannot postpone the read forever', async () => {
  let now = 0
  const clock = mock.method(performance, 'now', () => now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: { 'project.list': { projects: [], truncated: false }, 'workspace.list': { workspaces: [], truncated: false } }
  })
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-starve-state-'))
  const worker = await mountStarted({ ...main, default: (orca: OrcaWorkerApi) => main.default(orca, undefined, stateDir) },
    { host, events: ['agent.status.changed'] })
  try {
    for (let second = 0; second < 180; second += 3) {
      await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'fixture:pane', state: 'working' as const, receivedAt: 1 })
      now += 3000
      mock.timers.tick(3000)
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    }
    const reads = host.callsOf('project.list').length
    assert.ok(reads >= 2 && reads <= 3, 'reads in 3 minutes: ' + reads)
  } finally {
    await worker.deactivate()
    mock.timers.reset()
    clock.mock.restore()
    rmSync(stateDir, { recursive: true, force: true })
  }
})
