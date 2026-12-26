// Adversario (6.4) de observabilidad-panel: el `estado` real, con un Orca falso, hasta la fila del panel.
import './isolated-orca.fixture.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { mountStarted } from './started.fixture.ts'
import * as main from '../src/worker.ts'
import * as panel from '../src/panel'
import type { Snapshot } from '../src/protocol'

const estado = fileURLToPath(new URL('../../supervisar/skills/supervisar/scripts/estado', import.meta.url))
const scenarios = fileURLToPath(new URL('../../supervisar/tests/test_adversario_pestanas.py', import.meta.url))

// The mirror of supervisar-orca ships without ../../supervisar.
const skip = [estado, scenarios].every(path => existsSync(path)) ? false : 'falta ../../supervisar (espejo sin el monorepo)'

async function endToEnd(scenario: string, check: (snapshot: Snapshot) => Promise<void>) {
  const { repo, env } = JSON.parse(execFileSync('/usr/bin/python3', ['-B', scenarios, '--e2e', scenario], { encoding: 'utf8' })) as
    { repo: string; env: Record<string, string> }
  try {
    await withWorker(repo, env, estado, check)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

async function withWorker(repo: string, env: Record<string, string>, script: string, check: (snapshot: Snapshot) => Promise<void>) {
  const terminals = new Map<string, string[]>()
  let created = 0
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: repo, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'main', projectId: 'alpha', path: repo, name: 'alpha', kind: 'worktree', branch: null, hostId: 'local' }], truncated: false },
      // Every command runs for real, against the fake orca of the Python fixtures only.
      'terminal.create': ({ command }: { command?: string }) => {
        const terminalId = `term_tmp_${++created}`
        const result = spawnSync('/usr/bin/sh', ['-c', command ?? ':'], { cwd: repo, encoding: 'utf8', env: { ...env, PATH: `${env.PATH.split(':').slice(0, 2).join(':')}:/usr/bin` } })
        terminals.set(terminalId, result.stdout.trimEnd().split('\n'))
        return { terminalId }
      },
      'terminal.read': ({ terminalId }: { terminalId: string }) => ({ lines: terminals.get(terminalId)!, truncated: false }),
      'terminal.close': { closed: true },
      'statusBar.update': {},
      'storage.keys': { keys: [] }
    }
  })
  const worker = await mountStarted(
    { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, script, `${repo}/panel-state`) }, { host })
  try {
    await check(await worker.request('pendientes') as Snapshot)
  } finally {
    await worker.deactivate()
    rmSync(repo, { recursive: true, force: true })
  }
}

async function panelRows(snapshot: Snapshot, title: RegExp) {
  const ui = await mount(panel, { host: mockHost({ requests: { pendientes: () => snapshot } }) })
  const group = ui.find({ type: 'Collapsible', text: title }) ?? ui.findAll({ type: 'Collapsible' })
    .find(node => title.test(String(node.props.title)))
  assert.ok(group, 'no está el grupo ' + title)
  await ui.toggle({ type: 'Collapsible', label: String(group.props.title) })
  return { ui, title: String(group.props.title), rows: ui.findAll({ type: 'ListItem', text: /run_export/ }) }
}

test('REQ-1/REQ-5 e2e: a closed job shows its last motive and since when, without a mark', { skip }, () => endToEnd('motivo', async snapshot => {
  const { ui, title, rows } = await panelRows(snapshot, /^Cerrada, no sigue sola/)
  try {
    assert.equal(title, 'Cerrada, no sigue sola · 1')
    assert.ok(rows[0].text.includes('Espera la revisión'))
    assert.ok(ui.find({ type: 'RelativeTime' }))
    assert.equal(ui.find({ type: 'Badge', text: 'Te toca' }), null)
  } finally {
    ui.unmount()
  }
}))

test('REQ-2/REQ-4 e2e: a dormant job with an unread answer is marked in its group title', { skip }, () => endToEnd('sin_leer', async snapshot => {
  const { ui, title, rows } = await panelRows(snapshot, /^Dormida/)
  try {
    assert.equal(title, 'Dormida, se despierta sola · 1 · te toca 1')
    assert.ok(rows[0].text.includes('Nadie leyó tu respuesta, hay que despertar la pestaña: ¿Dos?'))
  } finally {
    ui.unmount()
  }
}))

test('REQ-3/REQ-7 e2e: the command of a long request is still readable on its closed row', { skip }, () => endToEnd('pedido_largo', async snapshot => {
  const { ui, rows } = await panelRows(snapshot, /^Cerrada, no sigue sola/)
  try {
    assert.ok(rows[0].text.includes('make verificar-despliegue-demo'),
      'el comando no se ve en la fila: ' + rows[0].text)
  } finally {
    ui.unmount()
  }
}))

test('REQ-10: each invalid extra is dropped on its own, next to a valid text', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'adversario-extras-'))
  execFileSync('/usr/bin/git', ['init', '-q', repo])
  execFileSync('/usr/bin/mkdir', [join(repo, '.git/supervisar')])
  writeFileSync(join(repo, '.git/supervisar/run'), 'run_sup')
  const base = { msg_id: 'msg_alta', created_at: '2026-01-02T10:00:00Z', session: null, profile: 'claude',
    worktree: repo, status: 'inactive', intent: 'intent/exportar/intent.md', questions: [] }
  const text = 'Espera la revisión'
  const invalid: Record<string, unknown>[] = [
    { waiting_msg: ['msg_ask'] }, { waiting_msg: 'x msg_ask' }, { waiting_msg: 'msg_' + 'a'.repeat(107) },
    { waiting_at: 'ayer' }, { waiting_at: 2026 }
  ]
  const caidos = [...invalid.map((extra, index) => ({ ...base, run: `run_${index}`, waiting: text, ...extra })),
    { ...base, run: 'run_mark', te_toca: true }]
  const report = { project: 'alpha', questions: [], conflicts: [], caidos, suspendidos: [], dormidas: [] }
  const script = join(repo, 'estado.py')
  writeFileSync(script, `import json\nprint(json.dumps(json.loads(${JSON.stringify(JSON.stringify(report))})))\n`)
  const bin = mkdtempSync(join(tmpdir(), 'adversario-bin-'))
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 99\n', { mode: 0o755 })
  try {
    await withWorker(repo, { HOME: repo, PATH: `${bin}:${bin}` }, script, async snapshot => {
      const extras = snapshot.projects[0].caidos.map(row => Object.fromEntries(Object.entries(row)
        .filter(([key]) => ['waiting', 'te_toca', 'waiting_msg', 'waiting_at'].includes(key))))
      assert.deepEqual(extras, [...invalid.map(() => ({ waiting: text })), { te_toca: true }])
    })
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
})
