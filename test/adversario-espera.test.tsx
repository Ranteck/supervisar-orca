// Adversario de dormidas-motivo: la lista «En espera» frente a lo que el panel ya sabe.
import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import * as main from '../src/worker.ts'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))

// Un proyecto, `estado` falso que imprime estado.json y un `orca` falso que solo acepta `reply`.
function setup(report: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-espera-'))
  const alpha = join(root, 'alpha')
  mkdirSync(alpha)
  execFileSync('git', ['init', '-q', alpha])
  mkdirSync(join(alpha, '.git/supervisar'))
  writeFileSync(join(alpha, '.git/supervisar/run'), 'run_sup_alpha')
  writeFileSync(join(alpha, 'estado.json'), JSON.stringify(report))
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), 'import pathlib\nprint(pathlib.Path("estado.json").read_text())\n')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(bin, tool))
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env python3
import sys
sys.exit(0 if sys.argv[1:3] == ["orchestration", "reply"] else 99)
`, { mode: 0o755 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')))
  let lines: string[] = []
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own'],
    results: {
      'settings.get': { settings: {} },
      'project.list': { projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: alpha, hostId: 'local' }], truncated: false },
      'workspace.list': { workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }], truncated: false },
      'terminal.create': ({ command }: { command: string }) => {
        lines = execFileSync('/usr/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', env: { ...env, PATH: bin } }).trimEnd().split('\n')
        return { terminalId: 'term_tmp' }
      },
      'terminal.read': () => ({ lines, truncated: false }),
      'terminal.close': { closed: true },
      'statusBar.update': {}
    }
  })
  return {
    host,
    module: { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

test('REQ-2: after answering from the panel, En espera no longer says it waits for that answer', async () => {
  const asked = fixture.alpha.questions[0]
  const row = { run: 'run_wait', intent: 'intent/exportar/intent.md', waiting: 'Espera tu respuesta: ' + asked.question }
  const env = setup({ ...fixture.alpha, en_espera: [row] })
  const worker = await mountWorker(env.module, { host: env.host })
  try {
    const before = (await worker.request('pendientes')).projects[0]
    assert.deepEqual(before.en_espera, [row])

    assert.deepEqual(await worker.request('responder', { project: 'alpha', msg_id: asked.msg_id, action: 'reply', body: 'sí' }), { ok: true })

    const after = (await worker.request('pendientes')).projects[0]
    assert.equal(after.questions.some(item => item.msg_id === asked.msg_id), false)
    assert.deepEqual((after.en_espera ?? []).filter(item => item.waiting === row.waiting), [])
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})
