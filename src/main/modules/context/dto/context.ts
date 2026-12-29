export type ContextSession = {
  project: string
  kind: 'conversation' | 'main' | 'worker'
  sessionId: string
}

export type ContextState = ContextSession & {
  contextPercent: number | null
  autoCompress: boolean
}
