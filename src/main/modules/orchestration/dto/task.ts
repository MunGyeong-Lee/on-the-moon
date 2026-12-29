export type Task = { id: string; dependsOn: string[]; prompt: string }
export type RequestContext = { project: string; sessionId: string; messageId: string }
export type TaskPlan = RequestContext & { tasks: Task[] }
export type WorkerMessage =
  | { kind: 'request' | 'response'; to: string; text: string }
  | { kind: 'decision'; text: string }
export type Assignment = RequestContext & { task: Task; runId?: string }
export type MainMessage = RequestContext & { from: string; decisionId?: string } & WorkerMessage
export type TaskStatus = 'completed' | 'failed' | 'blocked'
