import { schedule, validatePlan } from '../domain/scheduler'
import type { Assignment, MainMessage, TaskPlan, WorkerMessage } from '../dto/task'

type Ports = {
  execute(assignment: Assignment, send: (message: WorkerMessage) => Promise<void>): Promise<void>
  relay(message: MainMessage): Promise<void>
  decide(message: MainMessage & { kind: 'decision' }): Promise<void>
}

export function createOrchestration(ports: Ports, limit = 3) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('잘못된 병렬 한도')
  const tails = new Map<string, Promise<void>>()

  function enqueue(plan: TaskPlan) {
    const { project, sessionId, messageId, tasks } = structuredClone(plan)
    if (!project.trim() || !sessionId.trim() || !messageId.trim()) throw new Error('요청 식별자 누락')
    validatePlan(tasks)
    const context = { project, sessionId, messageId }
    const previous = tails.get(project) ?? Promise.resolve()
    const result = previous.then(() => schedule(tasks, limit, task => {
      const from = task.id
      return ports.execute({ ...context, task: structuredClone(task) }, async message => {
        if (message.kind === 'decision') return ports.decide({ ...message, ...context, from })
        if (!tasks.some(target => target.id === message.to) || from === message.to)
          throw new Error('잘못된 수신 작업')
        await ports.relay({ ...message, ...context, from })
      })
    }))
    function release() {
      if (tails.get(project) === tail) tails.delete(project)
    }
    const tail = result.then(release, release)
    tails.set(project, tail)
    return result
  }

  return { enqueue }
}
