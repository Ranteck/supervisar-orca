import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from '../src/panel'
import * as main from '../src/worker.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Conflict, ProjectView, Question, ReplyInput, Snapshot } from '../src/protocol'
import { channelFixture } from './channel-fixture'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/estado.json', import.meta.url), 'utf8'))
const capabilities = ['workspace:read', 'workspace:write', 'agent:read', 'terminal:send', 'terminal:read', 'settings:own', 'storage:own']

const first: Question = {
  msg_id: 'msg_1',
  orchestrator: 'orq-alpha',
  created_at: '2026-12-10T10:00:00Z',
  question: '¿Qué formato usamos?',
  options: ['a) CSV', 'b) JSON'],
  options_text: 'a) CSV · b) JSON',
  recommended: 0,
  context: '',
  terminal: 'term_alpha'
}

const second: Question = {
  msg_id: 'msg_2',
  orchestrator: 'orq-beta',
  created_at: '2026-12-10T10:01:00Z',
  question: '¿Mostramos el aviso?',
  options: ['a) Sí', 'b) No'],
  options_text: 'a) Sí · b) No',
  recommended: 0,
  context: '',
  terminal: 'term_beta'
}

const conflictFirst: Conflict = {
  ...first,
  answers: [
    { text: 'a) CSV', origin: 'tab', label: 'a' },
    { text: 'b) JSON', origin: 'supervisor', label: 'b' }
  ]
}

const makeProject = (id: string, overrides: Partial<ProjectView> = {}): ProjectView => ({
  id,
  name: id,
  questions: [],
  conflicts: [],
  caidos: [],
  ...overrides
})

const makeSnapshot = (projects: ProjectView[], overrides: Partial<Snapshot> = {}): Snapshot => ({
  projects,
  incomplete: false,
  complete: true,
  channels: channelFixture({ kind: 'panel', defaulted: true }),
  bot: { stale: [], pending: [] },
  ...overrides
})

const firstRow = { type: 'ListItem', text: /¿Qué formato usamos\?/ }
const secondRow = { type: 'ListItem', text: /¿Mostramos el aviso\?/ }
const optionB = { type: 'ListItem', text: /^b\) JSON/ }
const inputSel = { type: 'Input', label: 'Respuesta' }
const sendSel = { type: 'Button', text: 'Enviar' }
const backSel = { type: 'Button', text: '← Pendientes' }
const dismissSel = { type: 'Button', text: 'Cerrar' }
const resolvedSel = { type: 'Button', text: 'Ya resuelta' }
const confirmResolvedSel = { type: 'Button', text: 'Sacar sin avisar' }

const calloutText = (ui: Awaited<ReturnType<typeof mount>>, re: RegExp) =>
  ui.find({ type: 'Callout', text: re })

const allCallouts = (ui: Awaited<ReturnType<typeof mount>>) =>
  ui.findAll({ type: 'Callout' })

const closedNotice = (ui: Awaited<ReturnType<typeof mount>>) =>
  allCallouts(ui).find(node => node.props.title === 'Se cerró en otro lado') ?? null

const closedNotices = (ui: Awaited<ReturnType<typeof mount>>) =>
  allCallouts(ui).filter(node => node.props.title === 'Se cerró en otro lado')

function setupWorkerEnv() {
  const root = mkdtempSync(join(tmpdir(), 'supervisar-adv-ya-resp-'))
  const alpha = join(root, 'alpha')
  mkdirSync(alpha)
  execFileSync('git', ['init', '-q', alpha])
  mkdirSync(join(alpha, '.git/supervisar'))
  writeFileSync(join(alpha, '.git/supervisar/run'), 'run_sup_alpha')
  writeFileSync(join(alpha, 'estado.json'), JSON.stringify(fixture.alpha))
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/estado'), `import pathlib, sys
assert sys.argv[1:] == ["--json"]
print(pathlib.Path("estado.json").read_text())
`)
  const bin = join(root, 'bin')
  mkdirSync(bin)
  for (const tool of ['python3', 'git', 'sh']) symlinkSync('/usr/bin/' + tool, join(bin, tool))
  const logFile = join(root, 'orca-commands.jsonl')
  writeFileSync(join(bin, 'orca'), `#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
if args[:2] in (["orchestration", "reply"], ["orchestration", "send"]):
    pathlib.Path(os.environ["ORCA_LOG"]).open("a").write(json.dumps(args) + "\\n")
    sys.exit(0)
sys.exit(99)
`, { mode: 0o755 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')))
  const storage = new Map<string, unknown>()
  const statusUpdates: unknown[] = []
  let lines: string[] = []
  const host = mockHost({
    capabilities,
    results: {
      'settings.get': () => ({ settings: {} }),
      'project.list': () => ({ projects: [{ id: 'alpha', name: 'alpha', kind: 'git', path: alpha, hostId: 'local' }], truncated: false }),
      'workspace.list': () => ({
        workspaces: [{ id: 'local-folder', projectId: null, path: root, name: 'local folder', kind: 'folder', branch: null, hostId: null }],
        truncated: false
      }),
      'storage.keys': () => ({ keys: [...storage.keys()] }),
      'storage.get': ({ key }: { key: string }) => ({ value: storage.has(key) ? storage.get(key) : null }),
      'storage.set': ({ key, value }: { key: string; value: unknown }) => { storage.set(key, value); return { ok: true } },
      'storage.delete': ({ key }: { key: string }) => { storage.delete(key); return { ok: true } },
      'statusBar.update': (args: unknown) => { statusUpdates.push(args); return { ok: true } },
      'terminal.create': async (args: { command: string }) => {
        const out = execFileSync('/usr/bin/sh', ['-c', args.command], {
          cwd: alpha, encoding: 'utf8', env: { ...env, PATH: bin, ORCA_LOG: logFile }
        })
        lines = out.trimEnd().split('\n')
        return { terminalId: 'term_tmp' }
      },
      'terminal.read': ({ maxLines }: { maxLines: number }) => ({ lines: lines.slice(-maxLines), truncated: false }),
      'terminal.close': () => ({ closed: true })
    }
  })
  const workerDef = { ...main, default: (orca: OrcaWorkerApi) => main.default(orca, join(root, 'scripts/estado'), join(root, 'state')) }
  return {
    alpha,
    host,
    workerDef,
    statusUpdates,
    readCommands: () => {
      try {
        return readFileSync(logFile, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line))
      } catch {
        return []
      }
    },
    cleanup: () => rmSync(root, { recursive: true, force: true })
  }
}

// --- HALLAZGO 1: borrador perdido sin mostrarse al responder con opción o «Ya resuelta» ---

for (const action of ['option', 'resolved'] as const) {
  test(`ADV-1: draft written before ${action} is shown before Cerrar deletes it on answered: true`, async () => {
    const draftText = 'Mi borrador que no se debe perder'
    const draftKey = JSON.stringify(['alpha', first.msg_id])
    const message = 'Ya la habías respondido en su pestaña: «a) CSV». No hacía falta responderla de nuevo y lo de ahora no se envió.'
    const ui = await mount(panel, {
      host: mockHost({
        requests: {
          pendientes: () => makeSnapshot([makeProject('alpha', { questions: [first, second] })]),
          responder: () => ({ ok: false, answered: true, message })
        }
      })
    })
    try {
      await ui.press(firstRow)
      await ui.type(inputSel, draftText)
      assert.equal((ui.persisted.plugin.drafts as Record<string, string>)[draftKey], draftText)
      if (action === 'option') {
        await ui.press(optionB)
        await ui.press(backSel)
      } else {
        await ui.press(resolvedSel)
        await ui.press(confirmResolvedSel)
      }
      const callout = closedNotice(ui)
      assert.ok(callout, 'expected Se cerró en otro lado warning')
      const withDraft = ui.find({ type: 'Callout', text: new RegExp(draftText) })
      const stillHasDraft = (ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey]
      await ui.press(dismissSel)
      const afterDismiss = (ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey]
      assert.ok(
        withDraft,
        `expected warning to show the draft before Cerrar deletes it (before Cerrar draft=${JSON.stringify(stillHasDraft)}, after Cerrar draft=${JSON.stringify(afterDismiss)}, notice=${JSON.stringify(callout.text)})`
      )
      assert.equal(afterDismiss, undefined)
    } finally {
      ui.unmount()
    }
  })
}

test('ADV-1b: second answered: true from option/resolved overwrites previous draft notice and hides the draft before Cerrar deletes it', async () => {
  const draftText = 'Borrador del primer intento'
  const draftKey = JSON.stringify(['alpha', first.msg_id])
  let showConflict = false
  let calls = 0
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', {
          questions: showConflict ? [] : [first],
          conflicts: showConflict ? [conflictFirst] : []
        })]),
        responder: () => {
          calls++
          return {
            ok: false,
            answered: true,
            message: calls === 1
              ? 'Ya la habías respondido en su pestaña: «a) CSV». No hacía falta responderla de nuevo y lo de ahora no se envió.'
              : 'Ya tenía una respuesta que llegó por otro canal o por un envío anterior: «b) JSON». No hacía falta responderla de nuevo y lo de ahora no se envió.'
          }
        }
      }
    })
  })
  try {
    await ui.press(firstRow)
    await ui.type(inputSel, draftText)
    await ui.press(sendSel)
    assert.ok(calloutText(ui, new RegExp(draftText)))
    showConflict = true
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    await ui.press(firstRow)
    await ui.press(resolvedSel)
    await ui.press(confirmResolvedSel)
    const callout = closedNotice(ui)
    assert.ok(callout, 'expected Se cerró en otro lado warning after second answered: true')
    const draftInNotice = calloutText(ui, new RegExp(draftText))
    const beforeDismiss = (ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey]
    await ui.press(dismissSel)
    const afterDismiss = (ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey]
    assert.ok(
      draftInNotice,
      `expected second answered: true notice to preserve draft text before Cerrar deletes it (before=${JSON.stringify(beforeDismiss)}, after=${JSON.stringify(afterDismiss)}, notice=${JSON.stringify(callout.text)})`
    )
  } finally {
    ui.unmount()
  }
})

// --- HALLAZGO 2: tras auto-avance de opción, el aviso «Se cerró en otro lado» no se muestra en la siguiente pregunta ---

test('ADV-2: after option auto-advances to the next question, answered: true warning is visible without returning to Pendientes', async () => {
  const message = 'Ya la habías respondido en su pestaña: «a) CSV». No hacía falta responderla de nuevo y lo de ahora no se envió.'
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [first, second] })]),
        responder: () => ({ ok: false, answered: true, message })
      }
    })
  })
  try {
    await ui.press(firstRow)
    await ui.press(optionB)
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    assert.ok(
      closedNotice(ui) || calloutText(ui, /a\) CSV/),
      `expected user on second question to see that first question was already answered, callouts=${JSON.stringify(allCallouts(ui).map(c => ({ title: c.props.title, text: c.text })))}`
    )
  } finally {
    ui.unmount()
  }
})

test('ADV-2b: uncertain option send -> Volver a esa pregunta -> retry option -> answered: true shows warning on next question', async () => {
  let attempt = 0
  const message = 'Ya tenía una respuesta que llegó por otro canal o por un envío anterior: «b) JSON». No hacía falta responderla de nuevo y lo de ahora no se envió.'
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [first, second] })]),
        responder: () => {
          attempt++
          if (attempt === 1) return { ok: false, uncertain: true, message: 'No se pudo confirmar si llegó.' }
          return { ok: false, answered: true, message }
        }
      }
    })
  })
  const realNow = Date.now
  let now = 100_000
  Date.now = () => now
  try {
    await ui.press(firstRow)
    await ui.press(optionB)
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    assert.ok(calloutText(ui, /Puede que haya llegado/))
    await ui.press({ type: 'Button', text: 'Volver a esa pregunta' })
    now += 1_500
    await ui.press(optionB)
    assert.ok(ui.find({ type: 'Heading', text: second.question }))
    assert.ok(
      closedNotice(ui) || calloutText(ui, /b\) JSON/),
      `expected retry answered: true notice to be visible on second question, callouts=${JSON.stringify(allCallouts(ui).map(c => ({ title: c.props.title, text: c.text })))}`
    )
  } finally {
    Date.now = realNow
    ui.unmount()
  }
})

// --- HALLAZGO 3: worker no actualiza recent.view / pendientes.changed al devolver answered: true ---

test('ADV-3: worker removes already-answered question from cached pendientes and posts pendientes.changed', async () => {
  const realNow = performance.now.bind(performance)
  const clock = mock.method(performance, 'now', () => realNow())
  const env = setupWorkerEnv()
  const worker = await mountWorker(env.workerDef, { host: env.host })
  try {
    const initial = await worker.request('pendientes') as Snapshot
    assert.equal(initial.projects[0].questions.length, 1)
    const postsBefore = worker.posts.length

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: ['a) CSV'], origin: 'tab' } }
    }))
    const res = await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: 'b) JSON'
    })
    assert.equal((res as { ok: boolean; answered?: boolean }).ok, false)
    assert.equal((res as { answered?: boolean }).answered, true)
    assert.deepEqual(env.readCommands(), [])

    const after = await worker.request('pendientes') as Snapshot
    assert.equal(
      after.projects[0].questions.some(q => q.msg_id === 'msg_alpha'),
      false,
      'expected cached pendientes after answered: true not to serve msg_alpha as open again'
    )
    assert.ok(worker.posts.length > postsBefore, 'expected pendientes.changed to be posted')
  } finally {
    clock.mock.restore()
    await worker.deactivate()
    env.cleanup()
  }
})

// --- Escenarios que deberían pasar (regresiones y seguridad) ---

test('PASS: uncertain draft send -> retry draft -> answered: true clears uncertain error, shows draft, deletes draft on Cerrar', async () => {
  let attempt = 0
  const draftKey = JSON.stringify(['alpha', first.msg_id])
  const message = 'Ya tenía una respuesta que llegó por otro canal o por un envío anterior: «Mi intento». No hacía falta responderla de nuevo y lo de ahora no se envió.'
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [first] })]),
        responder: () => {
          attempt++
          if (attempt === 1) return { ok: false, uncertain: true, message: 'No se pudo confirmar si llegó.' }
          return { ok: false, answered: true, message }
        }
      }
    })
  })
  try {
    await ui.press(firstRow)
    await ui.type(inputSel, 'Mi intento')
    await ui.press(sendSel)
    assert.ok(calloutText(ui, /Puede que haya llegado/))
    await ui.press(sendSel)
    const callout = closedNotice(ui)
    assert.equal(callout?.props.tone, 'warning')
    assert.ok(calloutText(ui, /Tu borrador: «Mi intento»/))
    assert.equal(calloutText(ui, /Puede que haya llegado/), null)
    assert.equal((ui.persisted.plugin.drafts as Record<string, string>)[draftKey], 'Mi intento')
    await ui.press(dismissSel)
    assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey], undefined)
  } finally {
    ui.unmount()
  }
})

test('PASS: refresh removing question during in-flight draft answered: true preserves notice and draft until Cerrar', { timeout: 5000 }, async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let removed = false
  let refreshStarted = false
  let refreshCalls = 0
  const draftKey = JSON.stringify(['alpha', first.msg_id])
  const message = 'Ya la habías respondido en su pestaña: «a) CSV». No hacía falta responderla de nuevo y lo de ahora no se envió.'
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => {
          refreshCalls++
          if (refreshCalls >= 2) refreshStarted = true
          return makeSnapshot([makeProject('alpha', { questions: removed ? [second] : [first, second] })])
        },
        responder: async () => {
          await gate
          return { ok: false, answered: true, message }
        }
      }
    })
  })
  try {
    await ui.press(firstRow)
    await ui.type(inputSel, 'Borrador en vuelo')
    const sending = ui.press(sendSel)
    removed = true
    const posting = ui.post('pendientes.changed', { ok: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(refreshStarted, 'expected refresh to run while responder was in flight')
    release()
    await Promise.all([sending, posting])
    assert.equal(closedNotice(ui)?.props.tone, 'warning')
    assert.ok(calloutText(ui, /Tu borrador: «Borrador en vuelo»/))
    assert.equal(ui.find(firstRow), null)
    assert.ok(ui.find(secondRow))
    await ui.press(dismissSel)
    assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey], undefined)
  } finally {
    release()
    ui.unmount()
  }
})

test('PASS: two distinct questions produce two independent closedNotices and remount preserves them with drafts', async () => {
  const key1 = JSON.stringify(['alpha', first.msg_id])
  const key2 = JSON.stringify(['alpha', second.msg_id])
  const host = mockHost({
    requests: {
      pendientes: () => makeSnapshot([makeProject('alpha', { questions: [first, second] })]),
      responder: (input: ReplyInput) => ({
        ok: false,
        answered: true,
        message: `Ya tenía respuesta para ${input.msg_id}.`
      })
    }
  })
  const ui = await mount(panel, { host })
  let savedPlugin: Record<string, unknown>
  try {
    await ui.press(firstRow)
    await ui.type(inputSel, 'Borrador 1')
    await ui.press(sendSel)
    await ui.press(secondRow)
    await ui.type(inputSel, 'Borrador 2')
    await ui.press(sendSel)
    assert.equal(closedNotices(ui).length, 2)
    savedPlugin = structuredClone(ui.persisted.plugin)
  } finally {
    ui.unmount()
  }
  const reopened = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', { questions: [] })])
      }
    }),
    persisted: { plugin: savedPlugin }
  })
  try {
    assert.equal(closedNotices(reopened).length, 2)
    assert.ok(calloutText(reopened, /Tu borrador: «Borrador 1»/))
    assert.ok(calloutText(reopened, /Tu borrador: «Borrador 2»/))
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[key1], 'Borrador 1')
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[key2], 'Borrador 2')
    await reopened.press(dismissSel)
    assert.equal(closedNotices(reopened).length, 1)
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[key1], undefined)
    assert.equal((reopened.persisted.plugin.drafts as Record<string, string>)[key2], 'Borrador 2')
  } finally {
    reopened.unmount()
  }
})

test('PASS: conflict appearing after answered: true stays visible and resolving it with definitiva clears notice and draft', async () => {
  let hasConflict = false
  let respondCalls = 0
  const draftKey = JSON.stringify(['alpha', first.msg_id])
  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        pendientes: () => makeSnapshot([makeProject('alpha', {
          questions: hasConflict ? [] : [first],
          conflicts: hasConflict ? [conflictFirst] : []
        })]),
        responder: () => {
          respondCalls++
          if (respondCalls === 1) {
            return { ok: false, answered: true, message: 'Ya la habías respondido en su pestaña: «a) CSV».' }
          }
          return { ok: true }
        }
      }
    })
  })
  try {
    await ui.press(firstRow)
    await ui.type(inputSel, 'Borrador viejo')
    await ui.press(sendSel)
    assert.ok(closedNotice(ui))
    hasConflict = true
    await ui.press({ type: 'IconButton', label: 'Actualizar' })
    assert.ok(ui.find(firstRow), 'conflict must remain visible after non-conflict answered: true')
    await ui.press(firstRow)
    await ui.press(optionB)
    assert.equal(closedNotice(ui), null)
    assert.equal((ui.persisted.plugin.drafts as Record<string, string> | undefined)?.[draftKey], undefined)
    assert.ok(calloutText(ui, /^Listo/))
  } finally {
    ui.unmount()
  }
})

test('PASS: worker sends nothing and logs no answer text when answered: true occurs on conflict definitiva', async () => {
  const env = setupWorkerEnv()
  const worker = await mountWorker(env.workerDef, { host: env.host })
  try {
    const secretNew = 'SECRETO_NUEVO_DEFINITIVA_987'
    const secretOld = 'SECRETO_REGISTRADO_TAB_654'
    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: [secretOld], origin: 'tab' } }
    }))
    const res = await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: secretNew
    })
    assert.deepEqual(res, {
      ok: false,
      answered: true,
      message: `Ya la habías respondido en su pestaña: «${secretOld}». No hacía falta responderla de nuevo y lo de ahora no se envió.`
    })
    assert.deepEqual(env.readCommands(), [])
    const logs = worker.logs.join('\n')
    assert.equal(logs.includes(secretNew), false)
    assert.equal(logs.includes(secretOld), false)
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})

test('PASS: worker keeps conflict error when answered.has(msg_id) and estado has two conflicting closed answers', async () => {
  const env = setupWorkerEnv()
  const worker = await mountWorker(env.workerDef, { host: env.host })
  try {
    const firstReply = 'primera respuesta secreta'
    const secondReply = 'segunda respuesta secreta'
    const thirdReply = 'tercera respuesta secreta'
    assert.deepEqual(await worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: firstReply
    }), { ok: true })
    assert.equal(env.readCommands().length, 1)

    writeFileSync(join(env.alpha, 'estado.json'), JSON.stringify({
      ...fixture.alpha,
      questions: [],
      conflicts: [],
      closed_questions: { msg_alpha: { reason: 'answered', answers: [firstReply, secondReply] } }
    }))
    await assert.rejects(() => worker.request('responder', {
      project: 'alpha', msg_id: 'msg_alpha', action: 'reply', body: thirdReply
    }), {
      code: 'conflict',
      message: `Ya tiene respuestas en conflicto: «${firstReply}», «${secondReply}». La tuya no se envió.`
    })
    assert.equal(env.readCommands().length, 1)
    const logs = worker.logs.join('\n')
    for (const secret of [firstReply, secondReply, thirdReply]) {
      assert.equal(logs.includes(secret), false)
    }
  } finally {
    await worker.deactivate()
    env.cleanup()
  }
})
