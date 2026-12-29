import type { Registration } from '../dto/run'

export function revise(task: Registration, sourceId: string, prompt: string): Registration {
  if (task.status === 'completed') {
    return { id: sourceId, sourceId, parentId: task.id, prompt, status: 'queued' }
  }

  const status = task.status === 'running' || task.status === 'review' ? 'replanning' : task.status
  return { ...task, sourceId, prompt, status }
}
