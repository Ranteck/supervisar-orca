export type Question = {
  msg_id: string
  orchestrator: string
  created_at: string
  question: string
  options: string
}

export type Conflict = Question & {
  supervisor_answers: string[]
  tab_answers: string[]
}

export type ProjectView = {
  id: string
  name: string
  questions: Question[]
  conflicts: Conflict[]
  error?: string
}

export type Snapshot = { projects: ProjectView[]; incomplete: boolean }

declare module 'orca' {
  interface PluginRequests {
    pendientes: { input: { refresh?: boolean }; output: Snapshot }
  }
  interface PluginPanelEvents {
    'pendientes.changed': { ok: boolean }
  }
}
