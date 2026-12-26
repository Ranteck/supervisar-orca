import './isolated-orca.fixture.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { sendWake, snapshot } from '../src/fuentes.ts'

// Modules in the working folder that share a name with standard library ones must not be loaded.
for (const transport of ['process', 'terminal'] as const) {
  test('inline Python runs in isolated mode with ' + transport, async () => {
    const root = mkdtempSync(join(tmpdir(), 'supervisar-isolated-'))
    const bin = join(root, 'bin')
    const cwd = join(root, 'cwd')
    const project = join(root, 'project')
    mkdirSync(bin)
    mkdirSync(cwd)
    for (const name of ['base64', 'json', 'textwrap']) {
      writeFileSync(join(cwd, name + '.py'), "open(__file__ + '.ran', 'w').close()\n")
    }
    execFileSync('git', ['init', '-q', project])
    mkdirSync(join(project, '.git/supervisar'))
    writeFileSync(join(project, '.git/supervisar/run'), 'run_alpha')
    const estado = join(project, 'estado')
    writeFileSync(estado, 'print(\'{"questions":[],"conflicts":[],"caidos":[]}\')')
    writeFileSync(join(bin, 'orca'), `#!/bin/sh
case "$1 $2" in
  "terminal list") echo '{"ok":true,"result":{"terminals":[]}}' ;;
  "orchestration inbox") echo '{"ok":true,"result":{"messages":[]}}' ;;
  "orchestration send") echo '{"ok":true,"result":{"message":{"id":"msg_wake"},"warnings":[]}}' ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 })
    let lines: string[] = []
    const orca = { host: { async call(method: string, params: { command: string }) {
      switch (method) {
        case 'project.list': return { projects: [{ id: 'alpha', name: 'alpha', path: project, kind: 'git', hostId: 'local' }] }
        case 'settings.get': return { settings: {} }
        case 'workspace.list': return { workspaces: [{ id: 'ws', projectId: 'alpha', hostId: 'local' }] }
        case 'terminal.create':
          assert.ok(params.command.length <= 4096, 'Orca limit for terminal.create')
          lines = execFileSync('sh', ['-c', params.command], {
            cwd, encoding: 'utf8', env: { ...process.env, PATH: bin + ':/usr/bin:/bin' }
          }).trimEnd().split('\n')
          return { terminalId: 'term_tmp' }
        case 'terminal.read': return { lines, truncated: false }
        case 'terminal.close': return { closed: true }
        default: throw new Error('unexpected host call: ' + method)
      }
    } } } as unknown as OrcaWorkerApi
    const previous = process.cwd()
    process.chdir(cwd)
    try {
      const failures: { operation: string; code: string }[] = []
      await snapshot(orca, failures, [], new Set(), estado, transport === 'process' ? bin : null)
      assert.deepEqual(failures, [])
      // The wake is always sent through a terminal.
      if (transport === 'terminal') {
        assert.equal((await sendWake(orca, 'ws', new Set(), 'run_alpha', 'vigía', ['quieto'], async () => {})).messageId, 'msg_wake')
      }
      assert.deepEqual(readdirSync(cwd).filter(file => file.endsWith('.ran')), [])
      assert.ok(!existsSync(join(cwd, '__pycache__')))
    } finally {
      process.chdir(previous)
      rmSync(root, { recursive: true, force: true })
    }
  })
}
