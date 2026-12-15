import { defineCheck } from 'orca/testing'
import type { Conflict, Fallen, ProjectView, Question, Snapshot } from './protocol'

// Made-up data only: these scenarios feed `orca plugin check` and `orca plugin shot --scenario`.
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

const question = (msg_id: string, fields: Partial<Question>): Question => ({
  msg_id, orchestrator: 'orq-demo', created_at: hoursAgo(1), question: '¿Seguimos?', options: [],
  options_text: '', recommended: null, context: '', terminal: 'term_demo', ...fields
})
const project = (id: string, fields: Partial<ProjectView>): ProjectView =>
  ({ id, name: id, questions: [], conflicts: [], caidos: [], ...fields })
const snapshot = (...projects: ProjectView[]): Snapshot => ({
  projects, incomplete: false, complete: true, bot: { away: false, thresholdMinutes: 0, pending: [] }
})
// Same id the panel builds for each entry.
const entryId = (projectId: string, msgId: string) => JSON.stringify([projectId, msgId])
const selecting = (projectId: string, msgId: string) =>
  ({ persisted: { plugin: { selected: { id: entryId(projectId, msgId), at: Date.now() } } } })

const largo = question('msg_largo', {
  orchestrator: 'orq-importar',
  question: '¿Importamos el histórico completo de facturación desde el sistema viejo o solo los últimos ' +
    'doce meses, sabiendo que el resto queda disponible en el archivo de solo lectura?',
  context: 'El sistema viejo tiene 8 años de facturas. Importar todo tarda unas 6 horas y duplica el ' +
    'tamaño de la base; los últimos doce meses cubren todas las consultas del equipo de cobranzas.',
  options: ['a) Todo el histórico', 'b) Últimos doce meses', 'c) Postergar la importación'],
  options_text: 'a) Todo el histórico · b) Últimos doce meses (recomendado) · c) Postergar',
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
    { text: 'a', origin: 'other', label: 'a' }
  ]
}
const caido: Fallen = {
  run: 'run_demo_caido', msg_id: 'msg_alta', created_at: hoursAgo(5), session: 'session-demo',
  profile: 'claude', worktree: '/demo/caido', status: 'inactive', intent: 'intent/caido/intent.md',
  questions: [question('msg_caida', { orchestrator: 'orq-caido', question: '¿Retomamos la migración?' })]
}

const alpha = project('alpha', { questions: [largo, ruta], conflicts: [conflicto], caidos: [caido] })
const beta = project('beta', { questions: [vieja] })
const lista = snapshot(alpha, beta)

export default defineCheck({
  lista: { requests: { pendientes: lista } },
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
  una: { requests: { pendientes: snapshot(project('alpha', { questions: [largo] })) } },
  'modo-fuera': {
    requests: {
      pendientes: {
        ...lista,
        bot: { away: true, thresholdMinutes: 0, pending: [
          { msgId: 'msg_largo', state: 'envio_sin_confirmar' },
          { msgId: 'msg_ruta', state: 'respuesta_sin_confirmar', reason: 'fallo_envio' },
          { msgId: 'msg_vieja', state: 'rechazada', reason: 'multilinea' },
          { msgId: 'msg_sin_chat', state: 'sin_chat' }
        ] }
      }
    }
  }
})
