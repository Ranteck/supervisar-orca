import type { ChannelStatus, ChannelsView } from '../src/protocol'

export function channelFixture(status: ChannelStatus): ChannelsView {
  if (status.kind === 'invalid') return { kind: 'invalid', errorCode: 'invalid_channel_file', entrega: {}, pendientes: [] }
  return {
    kind: 'ok',
    activos: { [status.kind]: { id: status.kind, desdeMs: 0, anteriores: 'no', por: 'menu' } },
    legacyWritten: false,
    entrega: status.kind === 'panel' ? {} : {
      [status.kind]: status.delivering === undefined ? 'sin verificar' : status.delivering ? 'si' : 'no'
    },
    pendientes: []
  }
}
