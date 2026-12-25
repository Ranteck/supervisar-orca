import './isolated-orca.fixture.ts'
import { mock } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const epoch = 1_700_000_000_000

const frame = (key: string, data: unknown) => [
  `${key}_BEGIN`,
  Buffer.from(JSON.stringify(data)).toString('base64'),
  `${key}_END 0`
]

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

const flush = async (ticks = 30) => {
  for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve))
}

type DirectOptions = {
  bot?: boolean
  blockProjectList?: (readCount: number) => Promise<void> | undefined
  blockStorageKeys?: (logs: string[]) => Promise<void> | undefined
}

// Call activate directly because orca/testing serializes worker.emit behind a pending mockHost call.
function setupDirect(options: DirectOptions = {}) {
  let now = -31_000
  let lines: string[] = []
  let active = true
  const perf = mock.method(performance, 'now', () => now)
  const dateNow = mock.method(Date, 'now', () => epoch + now)
  mock.timers.enable({ apis: ['setTimeout'] })
  const stateDir = mkdtempSync(join(tmpdir(), 'supervisar-read-events-'))
  if (options.bot) {
    writeFileSync(join(stateDir, 'canales.json'), JSON.stringify({
      version: 2,
      activos: { bot: { id: 'a'.repeat(32), desde_ms: 0, anteriores: 'si', por: 'menu' } }
    }))
  }
  const readTimes: number[] = []
  const logs: string[] = []
  const listeners = new Map<string, ((event: unknown) => void)[]>()
  const fakeOrca = {
    log: (message: string) => logs.push(message),
    events: {
      on: (name: string, listener: (event: unknown) => void) => {
        const list = listeners.get(name) ?? []
        list.push(listener)
        listeners.set(name, list)
        return { dispose() {} }
      }
    },
    panels: { handle() {}, post() {} },
    statusBar: { update: async () => {}, set: async () => {} },
    host: {
      call: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'settings.get') return { settings: { thresholdMinutes: 15, dryRun: true } }
        if (method === 'project.list') {
          readTimes.push(now)
          await options.blockProjectList?.(readTimes.length)
          return {
            projects: options.bot
              ? [{ id: 'alpha', name: 'alpha', kind: 'git', path: '/alpha', hostId: 'local' }]
              : [],
            truncated: false
          }
        }
        if (method === 'workspace.list') {
          return {
            workspaces: options.bot
              ? [{
                  id: 'ws', projectId: 'alpha', path: '/alpha', name: 'alpha', hostId: 'local',
                  kind: 'worktree', branch: 'main',
                  status: { state: 'active', unread: false, terminalCount: 2, lastActivityAt: epoch + now }
                }]
              : [],
            truncated: false
          }
        }
        if (method === 'agents.list') {
          return {
            agents: [
              { terminalId: 'term_sup', title: 'sup-alpha', agent: 'claude', state: 'waiting', stateStartedAt: epoch + now },
              { terminalId: 'term_orq', title: 'orq-feature', agent: 'claude', state: 'waiting', stateStartedAt: epoch + now }
            ]
          }
        }
        if (method === 'terminal.list') return { terminals: [{ id: 'term_sup' }, { id: 'term_orq' }], truncated: false }
        if (method === 'terminal.create') {
          const cmd = String(params.command ?? '')
          const bot = cmd.match(/SUPERVISAR_BOT_[0-9a-f]{32}/)?.[0]
          if (bot) {
            lines = [...frame(`${bot}_0`, { ok: true, value: null }), `${bot}_END 0`]
            return { terminalId: 'term_bot' }
          }
          const inbox = cmd.match(/SUPERVISAR_MAIL_[0-9a-f]{32}/)?.[0]
          if (inbox) {
            lines = [...frame(`${inbox}_0`, [{
              id: 'msg_alta', kind: 'alta', from: 'term_orq', to: 'run:run_alpha', run: 'run_orq',
              intent: 'intent/f/intent.md', date: new Date(epoch - 10 * 60_000).toISOString(), read: true
            }]), `${inbox}_END 0`]
            return { terminalId: 'term_inbox' }
          }
          const marker = cmd.match(/SUPERVISAR_[0-9a-f]{32}/)?.[0]
          lines = [...frame(`${marker}_0`, {
            questions: [], conflicts: [], vigia: { run: 'run_alpha', supervisor: 'term_sup' }, caidos: [], suspendidos: []
          }), `${marker}_END 0`]
          return { terminalId: 'term_read' }
        }
        if (method === 'terminal.read') return { lines, truncated: false }
        if (method === 'terminal.close') return { closed: true }
        if (method === 'storage.keys') {
          await options.blockStorageKeys?.(logs)
          return { keys: [] }
        }
        return { value: null }
      }
    }
  } as unknown as OrcaWorkerApi

  main.default(fakeOrca, undefined, stateDir)
  now = 0

  const deactivate = async () => {
    if (!active) return
    active = false
    await main.deactivate()
  }

  return {
    readTimes,
    logs,
    advance: async (ms: number) => {
      // Node's fake timers advance without updating performance.now mid-tick, so step by 1 s.
      for (let left = ms; left > 0;) {
        const step = Math.min(1000, left)
        left -= step
        now += step
        mock.timers.tick(step)
      }
      await flush()
    },
    waitForLog: async (event: string, count = 1) => {
      const needle = `"event":"${event}"`
      while (logs.filter(line => line.includes(needle)).length < count) {
        await new Promise(resolve => setImmediate(resolve))
      }
      await flush()
    },
    emit: () => {
      for (const listener of listeners.get('agent.status.changed') ?? []) {
        listener({ workspaceId: null, paneKey: 'p', state: 'working', receivedAt: 1 })
      }
    },
    deactivate,
    cleanup: async (release?: () => void) => {
      release?.()
      await deactivate()
      mock.timers.reset()
      perf.mock.restore()
      dateNow.mock.restore()
      rmSync(stateDir, { recursive: true, force: true })
    }
  }
}

test('event during refreshBot survives watchDeadline and clears pendingSince', { timeout: 1000 }, async () => {
  const entered = deferred()
  const hold = deferred()
  let blocking = true
  const env = setupDirect({
    bot: true,
    blockStorageKeys: logs => {
      if (!blocking || !logs.some(l => l.includes('"event":"vigia.refresh"'))) return undefined
      entered.resolve()
      return hold.promise
    }
  })
  try {
    await env.advance(5000)
    await entered.promise
    await env.advance(1000)
    env.emit()
    await env.advance(1000)
    blocking = false
    hold.resolve()
    await env.waitForLog('bot.refresh')
    await env.advance(58_000)
    // The second read must be over, or the late event only marks it dirty.
    await env.waitForLog('bot.refresh', 2)
    const beforeLate = [...env.readTimes]
    // Past the minute, so only a reset pendingSince keeps this event waiting for the debounce.
    await env.advance(65_000)
    env.emit()
    await env.advance(4999)
    assert.deepEqual(
      { beforeLate, readTimes: env.readTimes },
      { beforeLate: [5000, 65_000], readTimes: [5000, 65_000] }
    )
    await env.advance(1)
    assert.deepEqual(env.readTimes, [5000, 65_000, 135_000])
  } finally {
    await env.cleanup(() => { blocking = false; hold.resolve() })
  }
})

test('event during slow read starts pendingSince so burst reads within 15 s', { timeout: 1000 }, async () => {
  const entered = deferred()
  const slow = deferred()
  let blocking = true
  const env = setupDirect({
    blockProjectList: n => {
      if (!blocking || n !== 1) return undefined
      entered.resolve()
      return slow.promise
    }
  })
  try {
    await env.advance(5000)
    await entered.promise
    await env.advance(60_000)
    env.emit()
    await env.advance(2000)
    blocking = false
    slow.resolve()
    await env.waitForLog('bot.refresh')
    await env.advance(3000)
    for (let i = 0; i < 5; i++) {
      env.emit()
      await env.advance(3000)
    }
    assert.ok(env.readTimes.length >= 2 && env.readTimes[1] <= 80_000, `readTimes: ${JSON.stringify(env.readTimes)}`)
  } finally {
    await env.cleanup(() => { blocking = false; slow.resolve() })
  }
})

test('event after deactivate does not schedule another read', { timeout: 1000 }, async () => {
  const env = setupDirect()
  try {
    await env.advance(5000)
    await env.waitForLog('bot.refresh')
    await env.deactivate()
    const readsAtStop = env.readTimes.length
    env.emit()
    await env.advance(65_000)
    assert.equal(env.readTimes.length, readsAtStop)
  } finally {
    await env.cleanup()
  }
})
