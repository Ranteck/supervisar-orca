import { defineCheck } from 'orca/testing'
import type { Conflict, Fallen, ProjectView, Question, Snapshot } from './protocol'

// Made-up data only: these scenarios feed `orca plugin check` and `orca plugin shot --scenario`.
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

const question = (msg_id: string, fields: Partial<Question>): Question => ({
  msg_id, orchestrator: 'orq-demo', created_at: hoursAgo(1), question: '¿Seguimos?', summary: '', options: [],
  options_text: '', recommended: null, context: '', terminal: 'term_demo', ...fields
})
const project = (id: string, fields: Partial<ProjectView>): ProjectView =>
  ({ id, name: id, questions: [], conflicts: [], caidos: [], suspendidos: [], ...fields })
const snapshot = (...projects: ProjectView[]): Snapshot => ({
  projects, incomplete: false, complete: true, channels: { kind: 'ok', activos: { panel: { id: 'panel', desdeMs: 0, anteriores: 'no', por: 'menu' } }, legacyWritten: false, entrega: {}, pendientes: [] }, bot: { stale: [], pending: [] }
})
// Same id the panel builds for each entry.
const entryId = (projectId: string, msgId: string) => JSON.stringify([projectId, msgId])
const selecting = (projectId: string, msgId: string) =>
  ({ persisted: { plugin: { selected: { id: entryId(projectId, msgId), at: Date.now() } } } })

const largo = question('msg_largo', {
  orchestrator: 'orq-importar',
  summary: 'Decidí cuánto histórico migrar según el costo de la ventana de mantenimiento.',
  question: '¿Importamos el histórico completo de facturación de los últimos ocho años desde el sistema ' +
    'viejo de contabilidad hacia la base nueva o migramos solamente los últimos doce meses ' +
    'activos sabiendo que el resto queda disponible para consulta en el archivo de solo lectura?',
  context: 'El sistema viejo reúne 8 años de facturas, notas de crédito y comprobantes internos. ' +
    'Importar todo el archivo histórico tarda alrededor de 6 horas, duplica el tamaño actual ' +
    'de la base de producción y exige ampliar la ventana de mantenimiento.\n\n' +
    'Los últimos doce meses cubren el 100 % de las consultas operativas del equipo de cobranzas ' +
    'y de auditoría mensual, con migración en menos de 20 minutos y sin corte de servicio.\n\n' +
    '- Opción histórica: conserva reportes heredados en la misma consulta SQL.\n' +
    '- Opción de doce meses: deja los años previos en el archivo de solo lectura.\n' +
    '- Postergar: mantiene el flujo actual hasta el próximo cierre trimestral.',
  options: [
    'a) Importar el histórico completo de ocho años ahora mismo aunque duplique la base y extienda seis horas el corte',
    'b) Últimos doce meses',
    'c) Postergar la importación hasta el cierre'
  ],
  options_text: 'a) Histórico completo · b) Últimos doce meses (recomendado) · c) Postergar',
  recommended: 1
})
const vieja = question('msg_vieja', {
  orchestrator: 'orq-backup', created_at: hoursAgo(30), question: '¿Cuándo hacemos el backup?',
  options_text: 'hoy o mañana, lo que te quede mejor', terminal: null
})
const ruta = question('msg_ruta', {
  orchestrator: 'orq-plan', question: '¿Aprobás el plan de la migración?',
  context: 'intent/migracion/plan.md', options: ['sí', 'no'], options_text: 'sí · no'
})
const conflicto: Conflict = {
  ...question('msg_conflicto', {
    orchestrator: 'orq-ui', created_at: hoursAgo(3), question: '¿Mostramos el aviso de mantenimiento?',
    options: ['a) Sí, desde el lunes', 'b) No, esperamos al cierre'],
    options_text: 'a) Sí, desde el lunes · b) No, esperamos al cierre',
    recommended: 0
  }),
  answers: [
    { text: 'a) Sí, desde el lunes', origin: 'supervisor', label: 'a' },
    { text: 'b) No, esperamos al cierre', origin: 'tab', label: 'b' },
    { text: 'a', origin: 'other', label: 'a' },
    { text: 'Mejor el miércoles después del cierre', origin: 'other', label: null }
  ]
}
const caido: Fallen = {
  run: 'run_demo_caido', msg_id: 'msg_alta', created_at: hoursAgo(5), session: 'session-demo',
  profile: 'claude', worktree: '/demo/caido', status: 'inactive', intent: 'intent/caido/intent.md',
  effort: 'medium', blocked: null,
  questions: [question('msg_caida', { orchestrator: 'orq-caido', question: '¿Retomamos la migración?' })]
}
const caidoBloqueado: Fallen = {
  run: 'run_demo_bloqueado', msg_id: 'msg_alta_bloqueado', created_at: hoursAgo(8), session: null,
  profile: 'claude', worktree: '/demo/bloqueado', status: 'inactive', intent: 'intent/bloqueado/intent.md',
  effort: 'medium', blocked: 'sin_sesion',
  questions: []
}

const alpha = project('alpha', { questions: [largo, ruta], conflicts: [conflicto], caidos: [caido] })
const beta = project('beta', { questions: [vieja] })
const lista = snapshot(alpha, beta)

export default defineCheck({
  lista: { requests: { pendientes: lista } },
  'un-proyecto-plegado': { requests: { pendientes: lista }, persisted: { plugin: { foldedProjects: ['beta'] } } },
  detalle: { requests: { pendientes: lista }, ...selecting('alpha', 'msg_largo') },
  'detalle-ruta': { requests: { pendientes: lista }, ...selecting('alpha', 'msg_ruta') },
  conflicto: { requests: { pendientes: lista }, ...selecting('alpha', 'msg_conflicto') },
  vacio: { requests: { pendientes: snapshot(project('alpha', {}), project('beta', {})) } },
  error: {
    requests: {
      pendientes: {
        projects: [alpha, project('beta', { questions: [vieja], error: 'no se pudo leer el estado del supervisor' })],
        incomplete: true,
        complete: false
      }
    }
  },
  comprobando: { requests: { pendientes: { ...snapshot(project('alpha', {})), incomplete: true, complete: false, checking: true } } },
  una: { requests: { pendientes: snapshot(project('alpha', { questions: [largo] })) } },
  'bot-pendientes': {
    requests: {
      pendientes: {
        ...lista,
        channels: { kind: 'ok', activos: { bot: { id: 'bot', desdeMs: 0, anteriores: 'no', por: 'menu' } }, legacyWritten: false, entrega: { bot: 'sin verificar' }, pendientes: [] },
        bot: { stale: [], pending: [
          { msgId: 'msg_largo', state: 'envio_sin_confirmar' },
          { msgId: 'msg_ruta', state: 'respuesta_sin_confirmar', reason: 'fallo_envio' },
          { msgId: 'msg_vieja', state: 'sin_chat' },
          { msgId: 'msg_cerrada', state: 'rechazada', reason: 'respondida' }
        ] }
      }
    }
  },
  'telegram-caido': {
    requests: {
      pendientes: {
        ...lista,
        channels: { kind: 'ok', activos: { telegram: { id: 'telegram', desdeMs: 0, anteriores: 'no', por: 'menu' } }, legacyWritten: false, entrega: { telegram: 'no' }, pendientes: [] }
      }
    }
  },
  'canal-invalido': {
    requests: {
      pendientes: {
        ...lista,
        channels: { kind: 'invalid', errorCode: 'invalid_channel_file', entrega: {}, pendientes: [] }
      }
    }
  },
  'caido-reabrir': { requests: { pendientes: snapshot(project('alpha', { caidos: [caido] })) } },
  'caido-bloqueado': { requests: { pendientes: snapshot(project('alpha', { caidos: [caidoBloqueado] })) } },
  'suspendido-reabrir': { requests: { pendientes: snapshot(project('alpha', { suspendidos: [caido] })) } },
  'suspendido-bloqueado': { requests: { pendientes: snapshot(project('alpha', { suspendidos: [caidoBloqueado] })) } },
  'dormida': { requests: { pendientes: snapshot(project('alpha', { dormidas: [{ ...caido, terminal: 'term_demo', questions: [] }] })) } },
  'en-espera': {
    requests: {
      pendientes: snapshot(project('alpha', { en_espera: [
        { run: 'run_demo_revision', intent: 'intent/exportar/intent.md', waiting: 'Espera hasta que finalice la revisión' },
        { run: 'run_demo_respuesta', intent: 'intent/migracion/intent.md', waiting: 'Espera tu respuesta: ' + largo.question.slice(0, 200) + ' (y 1 más)' },
        { run: 'run_demo_callado', intent: 'intent/intent.md', waiting: 'No avisó qué espera' }
      ] }))
    }
  },
  'te-toca': {
    requests: {
      pendientes: snapshot(project('alpha', {
        caidos: [{ ...caido, te_toca: true, waiting: 'Nadie leyó tu respuesta, hay que reabrir el trabajo: ¿Retomamos la migración? (y 1 más)', waiting_msg: 'msg_caida' }],
        suspendidos: [{ ...caidoBloqueado, waiting: 'Espera la revisión del plan', waiting_at: hoursAgo(9) }],
        dormidas: [{ ...caido, run: 'run_demo_dormida', intent: 'intent/dormida/intent.md', terminal: 'term_sleep', te_toca: true,
          waiting: 'Nadie leyó tu respuesta, hay que despertar la pestaña: ¿Retomamos la migración?', waiting_msg: 'msg_caida' }],
        en_espera: [{ run: 'run_demo_respuesta', intent: 'intent/caido/intent.md', waiting: 'Espera tu respuesta: ¿Corriste el script?', te_toca: true }]
      }))
    }
  },
  'avisos-de-pestana': {
    requests: {
      pendientes: snapshot(project('alpha', { questions: [largo], avisos_pestana: [
        { terminal: 'term_permiso', name: 'orq-importar', kind: 'permiso', since: hoursAgo(3) },
        { terminal: 'term_auto', name: 'sup-alpha', kind: 'auto_mode', since: hoursAgo(2) },
        { terminal: 'term_texto', name: 'orq-exportar', kind: 'sin_mandar', since: hoursAgo(1) }
      ] }))
    }
  },
  'reemplazada': {
    requests: {
      pendientes: snapshot(project('alpha', {
        questions: [question('msg_nueva', { replaces: ['msg_cerrada'] })]
      }))
    },
    persisted: {
      plugin: {
        closedNotices: [{
          id: entryId('alpha', 'msg_cerrada'),
          text: 'La pregunta de orq-deploy ya no está en la cola. Tu borrador no se envió: «Esperemos a que termine el build»'
        }],
        drafts: {
          [entryId('alpha', 'msg_cerrada')]: 'Esperemos a que termine el build'
        }
      }
    }
  },
  'cerrada-afuera': {
    requests: { pendientes: lista },
    persisted: {
      plugin: {
        closedNotices: [{
          id: entryId('alpha', 'msg_cerrada'),
          text: 'La pregunta de orq-deploy ya no está en la cola. Tu borrador no se envió: «Esperemos a que termine el build»'
        }],
        drafts: {
          [entryId('alpha', 'msg_cerrada')]: 'Esperemos a que termine el build'
        }
      }
    }
  },
  'linea-calculando': { requests: { pendientes: snapshot(project('alpha', {})), linea: { filas: [], calculado: null } } },
  'linea-vacia': { requests: { pendientes: snapshot(project('alpha', {})), linea: { filas: [], calculado: hoursAgo(0) } } },
  'linea-error': {
    requests: {
      pendientes: snapshot(project('alpha', { questions: [largo] })),
      linea: { filas: [], calculado: null, error: 'Se necesita una versión más nueva de Orca para mostrar la línea de tiempo.' }
    }
  }
})
