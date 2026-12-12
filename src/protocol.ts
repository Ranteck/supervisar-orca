export type Question = {
  msg_id: string
  orchestrator: string
  created_at: string
  question: string
  options: string[]
  options_text: string
  recommended: number | null
  context: string
  terminal: string | null
}

export type ReplyInput = { project: string; msg_id: string; action: 'reply' | 'resuelta'; body?: string }

export type Conflict = Question & {
  supervisor_answers: string[]
  tab_answers: string[]
}

export type Fallen = {
  run: string
  msg_id: string
  created_at: string
  session: string | null
  profile: 'claude' | 'claude-personal' | null
  worktree: string
  status: string | null
  intent: string
  questions: Question[]
}

export type ProjectView = {
  id: string
  name: string
  questions: Question[]
  conflicts: Conflict[]
  caidos: Fallen[]
  error?: string
}

export type Snapshot = { projects: ProjectView[]; incomplete: boolean }

declare module 'orca' {
  interface PluginRequests {
    pendientes: { input: { refresh?: boolean }; output: Snapshot }
    responder: { input: ReplyInput; output: { ok: true } }
    'ir-a-pestana': { input: { terminal: string }; output: { focused: boolean } }
  }
  interface PluginPanelEvents {
    'pendientes.changed': { ok: boolean }
  }
}
