import { channelFixture } from './channel-fixture'
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from '../src/panel'
import type { Channel, ChannelsView } from '../src/protocol'

const settingsButton = { type: 'IconButton', label: 'Configuración' }
const botSwitch = { type: 'Switch', label: 'Bot de Orca' }
const telegramSwitch = { type: 'Switch', label: 'Telegram' }
const retryBotButton = { type: 'Button', text: 'Reintentar' }

const question = {
  msg_id: 'msg_alpha', question: '¿Seguimos?', orchestrator: 'orq-uno',
  created_at: '2026-12-29T12:00:00Z', options: ['a) Sí', 'b) No'], options_text: 'a) Sí · b) No',
  recommended: 0, context: 'intent/x/plan.md', terminal: 'term_orq'
}

const snapshot = () => ({
  projects: [{ id: 'alpha', name: 'alpha', questions: [question], conflicts: [], caidos: [], suspendidos: [] }],
  incomplete: false,
  complete: true
})

function channelView(...active: Channel[]): Extract<ChannelsView, { kind: 'ok' }> {
  return {
    kind: 'ok',
    activos: Object.fromEntries(active.map(canal => [canal, { id: canal + '-activation', desdeMs: 0, anteriores: 'no', por: 'menu' }])),
    legacyWritten: false,
    entrega: {},
    pendientes: []
  }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const flush = async (turns = 4) => { for (let i = 0; i < turns; i++) await tick() }

test('external chat disable between save and a reread started during the tap must not stay stuck', { timeout: 4000 }, async () => {
  const saveStarted = Promise.withResolvers<void>()
  const saveGate = Promise.withResolvers<ChannelsView>()
  const rereadStarted = Promise.withResolvers<void>()
  const rereadGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel') }
      rereadStarted.resolve()
      return { ...snapshot(), channels: await rereadGate.promise }
    },
    canales: () => {
      saveStarted.resolve()
      return saveGate.promise
    }
  } }) })
  let toggle: Promise<void> | undefined
  let posted: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    toggle = ui.toggle(botSwitch)
    await saveStarted.promise
    // Worker saved bot ON and posted pendientes.changed; then chat turned bot OFF before this reread read disk.
    posted = ui.post('pendientes.changed', { ok: true })
    await rereadStarted.promise
    saveGate.resolve(channelView('panel', 'bot'))
    await flush()
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    rereadGate.resolve(channelView('panel'))
    await Promise.all([toggle, posted])
    assert.equal(ui.find(botSwitch)?.props.checked, false, 'channelsLockedThrough discarded the fresher reread after chat turned bot off')
    assert.equal(ui.find({ type: 'Text', text: /Bot de Orca/ }), null)
  } finally {
    saveGate.resolve(channelView('panel', 'bot'))
    rereadGate.resolve(channelView('panel'))
    await Promise.allSettled([toggle, posted])
    ui.unmount()
  }
})

test('an unrelated reread that starts during the tap and returns the old state before canales resolves must not revert the reply', { timeout: 4000 }, async () => {
  const saveStarted = Promise.withResolvers<void>()
  const saveGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      reads++
      return { ...snapshot(), channels: channelView('panel') }
    },
    canales: () => {
      saveStarted.resolve()
      return saveGate.promise
    }
  } }) })
  let toggle: Promise<void> | undefined
  let posted: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    toggle = ui.toggle(botSwitch)
    await saveStarted.promise
    // Unrelated refresh starts and completes with the pre-save state before canales returns.
    posted = ui.post('pendientes.changed', { ok: true })
    await flush()
    assert.equal(reads, 2)
    saveGate.resolve(channelView('panel', 'bot'))
    await Promise.all([toggle, posted])
    assert.equal(ui.find(botSwitch)?.props.checked, true, 'appliedRefreshSequence <= startSequence discarded the saved canales reply')
  } finally {
    saveGate.resolve(channelView('panel', 'bot'))
    await Promise.allSettled([toggle, posted])
    ui.unmount()
  }
})

test('a late reread from the first toggle completing during the second toggle must not flip the switch back', { timeout: 4000 }, async () => {
  const secondStarted = Promise.withResolvers<void>()
  const secondGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => ({ ...snapshot(), channels: ++reads === 1 ? channelView('panel') : channelView('panel', 'bot') }),
    canales: input => {
      if (input.op === 'prender') return channelView('panel', 'bot')
      secondStarted.resolve()
      return secondGate.promise
    }
  } }) })
  let secondToggle: Promise<void> | undefined
  let posted: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    await ui.toggle(botSwitch)
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    secondToggle = ui.toggle(botSwitch)
    await secondStarted.promise
    // First toggle's pendientes.changed arrives and resolves with bot ON while second toggle (apagar) is in flight.
    posted = ui.post('pendientes.changed', { ok: true })
    await flush()
    assert.equal(reads, 2)
    secondGate.resolve(channelView('panel'))
    await Promise.all([secondToggle, posted])
    assert.equal(ui.find(botSwitch)?.props.checked, false, 'second toggle reply was discarded because the first toggle reread applied mid-flight')
  } finally {
    secondGate.resolve(channelView('panel'))
    await Promise.allSettled([secondToggle, posted])
    ui.unmount()
  }
})

test('a read started before the tap that arrives during the tap does not revert the saved toggle', { timeout: 4000 }, async () => {
  const oldReadStarted = Promise.withResolvers<void>()
  const oldReadGate = Promise.withResolvers<ChannelsView>()
  const saveStarted = Promise.withResolvers<void>()
  const saveGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel') }
      oldReadStarted.resolve()
      return { ...snapshot(), channels: await oldReadGate.promise }
    },
    canales: () => {
      saveStarted.resolve()
      return saveGate.promise
    }
  } }) })
  let posted: Promise<void> | undefined
  let toggle: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    posted = ui.post('pendientes.changed', { ok: true })
    await oldReadStarted.promise
    toggle = ui.toggle(botSwitch)
    await saveStarted.promise
    oldReadGate.resolve(channelView('panel'))
    await flush()
    saveGate.resolve(channelView('panel', 'bot'))
    await Promise.all([posted, toggle])
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.equal(Boolean(ui.find(botSwitch)?.props.disabled), false)
  } finally {
    oldReadGate.resolve(channelView('panel'))
    saveGate.resolve(channelView('panel', 'bot'))
    await Promise.allSettled([posted, toggle])
    ui.unmount()
  }
})

test('a read started before the tap that arrives after the tap is ignored, and the next read applies external changes', { timeout: 4000 }, async () => {
  const oldReadStarted = Promise.withResolvers<void>()
  const oldReadGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      const current = ++reads
      if (current === 1) return { ...snapshot(), channels: channelView('panel') }
      if (current === 2) {
        oldReadStarted.resolve()
        return { ...snapshot(), channels: await oldReadGate.promise }
      }
      return { ...snapshot(), channels: channelView('panel', 'telegram') }
    },
    canales: () => channelView('panel', 'bot')
  } }) })
  let posted: Promise<void> | undefined
  let toggle: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    posted = ui.post('pendientes.changed', { ok: true })
    await oldReadStarted.promise
    toggle = ui.toggle(botSwitch)
    await flush()
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    oldReadGate.resolve(channelView('panel'))
    await Promise.all([posted, toggle])
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    // Next read (sequence > channelsLockedThrough) applies the external change.
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(reads, 3)
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    assert.equal(ui.find(telegramSwitch)?.props.checked, true)
  } finally {
    oldReadGate.resolve(channelView('panel'))
    await Promise.allSettled([posted, toggle])
    ui.unmount()
  }
})

test('two consecutive toggles keep the final state when an earlier in-flight read resolves with the middle state', { timeout: 4000 }, async () => {
  const oldReadStarted = Promise.withResolvers<void>()
  const oldReadGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      const current = ++reads
      if (current === 1) return { ...snapshot(), channels: channelView('panel') }
      if (current === 2) {
        oldReadStarted.resolve()
        return { ...snapshot(), channels: await oldReadGate.promise }
      }
      return { ...snapshot(), channels: channelView('panel') }
    },
    canales: input => input.op === 'prender' ? channelView('panel', 'bot') : channelView('panel')
  } }) })
  let posted: Promise<void> | undefined
  let firstToggle: Promise<void> | undefined
  let secondToggle: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    posted = ui.post('pendientes.changed', { ok: true })
    await oldReadStarted.promise
    firstToggle = ui.toggle(botSwitch)
    await flush()
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    secondToggle = ui.toggle(botSwitch)
    await flush()
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    oldReadGate.resolve(channelView('panel', 'bot'))
    await Promise.all([posted, firstToggle, secondToggle])
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(botSwitch)?.props.checked, false)
  } finally {
    oldReadGate.resolve(channelView('panel', 'bot'))
    await Promise.allSettled([posted, firstToggle, secondToggle])
    ui.unmount()
  }
})

test('process timeout after save keeps channelsError visible, shows saved state after reread, and unlocks the switch', { timeout: 4000 }, async () => {
  let saved = channelView('panel')
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => ({ ...snapshot(), channels: saved }),
    canales: () => {
      saved = channelView('panel', 'telegram')
      throw hostError('action_failed', 'El proceso no confirmó el resultado.')
    }
  } }) })
  try {
    await ui.press(settingsButton)
    await ui.toggle(telegramSwitch)
    assert.equal(ui.find(telegramSwitch)?.props.checked, true)
    assert.equal(Boolean(ui.find(telegramSwitch)?.props.disabled), false)
    assert.ok(ui.find({ type: 'Callout', text: /El proceso no confirmó el resultado\./ }))
  } finally { ui.unmount() }
})

test('exit 4 keeps error visible after invalid reread and a failed reread keeps channelsError visible and switch usable', { timeout: 4000 }, async () => {
  let failRead = false
  let invalid = false
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (failRead) throw new Error('Falló la relectura.')
      return {
        ...snapshot(),
        channels: invalid ? { kind: 'invalid', errorCode: 'invalid_channels_content', entrega: {}, pendientes: [] } : channelView('panel')
      }
    },
    canales: () => {
      if (invalid) throw hostError('action_failed', 'El estado de canales no es válido; elegí un canal desde el chat del supervisor.')
      throw hostError('action_failed', 'No se pudo guardar el estado de canales.')
    }
  } }) })
  try {
    await ui.press(settingsButton)
    failRead = true
    await ui.toggle(botSwitch)
    assert.ok(ui.find({ type: 'Callout', text: /No se pudo guardar el estado de canales\./ }))
    assert.ok(ui.find({ type: 'Callout', text: /Falló la relectura\./ }))
    assert.equal(Boolean(ui.find(botSwitch)?.props.disabled), false)
    assert.equal(ui.find(botSwitch)?.props.checked, false)

    failRead = false
    invalid = true
    await ui.toggle(botSwitch)
    assert.ok(ui.find({ type: 'Callout', text: /El estado de canales no es válido/ }))
    assert.ok(ui.find({ type: 'Callout', text: /Canal de avisos inválido/ }))
    assert.equal(Boolean(ui.find(botSwitch)?.props.disabled), true)
  } finally { ui.unmount() }
})

test('successful toggle followed by a failed reread keeps the new channel state and switch unlocked', { timeout: 4000 }, async () => {
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel') }
      throw new Error('Orca no respondió.')
    },
    canales: () => channelView('panel', 'bot')
  } }) })
  try {
    await ui.press(settingsButton)
    await ui.toggle(botSwitch)
    await ui.post('pendientes.changed', { ok: true })
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.equal(Boolean(ui.find(botSwitch)?.props.disabled), false)
    assert.ok(ui.find({ type: 'Callout', text: /Orca no respondió\./ }))
    assert.equal(ui.find({ type: 'Callout', text: /No se pudo cambiar el estado de canales/ }), null)
  } finally { ui.unmount() }
})

test('unmounting mid-toggle releases channelsBusy on remount for both success and error', { timeout: 4000 }, async () => {
  for (const mode of ['resolve', 'reject'] as const) {
    const saveGate = Promise.withResolvers<ChannelsView>()
    const ui1 = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ ...snapshot(), channels: channelView('panel') }),
      canales: () => saveGate.promise
    } }) })
    await ui1.press(settingsButton)
    const pending = ui1.toggle(botSwitch)
    await tick()
    ui1.unmount()
    if (mode === 'resolve') saveGate.resolve(channelView('panel', 'bot'))
    else saveGate.reject(hostError('action_failed', 'Fallo tras desmontar.'))
    await Promise.allSettled([pending])

    const ui2 = await mount(panel, { host: mockHost({ requests: {
      pendientes: () => ({ ...snapshot(), channels: channelView('panel') }),
      canales: () => channelView('panel', 'telegram')
    } }) })
    try {
      await ui2.press(settingsButton)
      assert.equal(Boolean(ui2.find(telegramSwitch)?.props.disabled), false)
      await ui2.toggle(telegramSwitch)
      assert.equal(ui2.find(telegramSwitch)?.props.checked, true)
    } finally { ui2.unmount() }
  }
})

test('turning bot off clears botError immediately before the reread finishes', { timeout: 4000 }, async () => {
  const rereadStarted = Promise.withResolvers<void>()
  const rereadGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel', 'bot'), bot: { stale: ['msg_alpha'], pending: [] } }
      rereadStarted.resolve()
      return { ...snapshot(), channels: await rereadGate.promise, bot: { stale: ['msg_alpha'], pending: [] } }
    },
    bot: () => { throw hostError('action_failed', 'Bot ocupado.') },
    canales: input => channelView('panel', ...(input.op === 'prender' ? ['bot' as const] : []))
  } }) })
  let toggle: Promise<void> | undefined
  let posted: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    await ui.press(retryBotButton)
    assert.ok(ui.find({ type: 'Callout', text: /Bot ocupado\./ }))

    toggle = ui.toggle(botSwitch)
    await flush()
    posted = ui.post('pendientes.changed', { ok: true })
    await rereadStarted.promise
    assert.equal(ui.find(botSwitch)?.props.checked, false)
    assert.equal(ui.find({ type: 'Callout', text: /Bot ocupado\./ }), null)
    // Turn bot back on before reread finishes: the old botError must stay cleared, not just hidden while isBot is false.
    const secondToggle = ui.toggle(botSwitch)
    await flush()
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.equal(ui.find({ type: 'Callout', text: /Bot ocupado\./ }), null)
    rereadGate.resolve(channelView('panel', 'bot'))
    await Promise.all([toggle, secondToggle, posted])
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.equal(ui.find({ type: 'Callout', text: /Bot ocupado\./ }), null)
  } finally {
    rereadGate.resolve(channelView('panel'))
    await Promise.allSettled([toggle, posted])
    ui.unmount()
  }
})

test('locked stale read returning different bot activation preserves botError when nextSnapshot keeps the same activation', { timeout: 4000 }, async () => {
  const staleReadStarted = Promise.withResolvers<void>()
  const staleReadGate = Promise.withResolvers<ChannelsView>()
  let reads = 0
  const ui = await mount(panel, { host: mockHost({ requests: {
    pendientes: async () => {
      if (++reads === 1) return { ...snapshot(), channels: channelView('panel', 'bot'), bot: { stale: ['msg_alpha'], pending: [] } }
      staleReadStarted.resolve()
      return { ...snapshot(), channels: await staleReadGate.promise, bot: { stale: ['msg_alpha'], pending: [] } }
    },
    bot: () => { throw hostError('action_failed', 'Error vigente del bot.') },
    canales: () => channelView('panel', 'bot', 'telegram')
  } }) })
  let posted: Promise<void> | undefined
  let toggle: Promise<void> | undefined
  try {
    await ui.press(settingsButton)
    await ui.press(retryBotButton)
    assert.ok(ui.find({ type: 'Callout', text: /Error vigente del bot\./ }))
    posted = ui.post('pendientes.changed', { ok: true })
    await staleReadStarted.promise
    // Toggle telegram while a stale read that would turn bot OFF is in flight.
    toggle = ui.toggle(telegramSwitch)
    await flush()
    assert.equal(ui.find(telegramSwitch)?.props.checked, true)
    assert.ok(ui.find({ type: 'Callout', text: /Error vigente del bot\./ }))
    staleReadGate.resolve(channelView('panel'))
    await Promise.all([posted, toggle])
    // Bot stays ON and its error is preserved because nextSnapshot kept the same botActivation.
    assert.equal(ui.find(botSwitch)?.props.checked, true)
    assert.ok(ui.find({ type: 'Callout', text: /Error vigente del bot\./ }))
    assert.equal(ui.find({ type: 'Switch', label: 'Diálogo en la PC' }), null)
    assert.ok(channelFixture({ kind: 'panel', defaulted: false }).kind === 'ok')
  } finally {
    staleReadGate.resolve(channelView('panel'))
    await Promise.allSettled([posted, toggle])
    ui.unmount()
  }
})
