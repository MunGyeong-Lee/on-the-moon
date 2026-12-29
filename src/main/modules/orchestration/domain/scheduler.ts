import type { Task, TaskStatus } from '../dto/task'

export function validatePlan(tasks: Task[]) {
  const ids = new Set<string>()
  for (const { id, dependsOn } of tasks) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw new Error('잘못된 하위 작업 ID')
    if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length)
      throw new Error('잘못된 선행 목록')
    ids.add(id)
  }
  const children = new Map<string, string[]>()
  const remaining = new Map<string, number>()
  for (const { id, dependsOn } of tasks) {
    remaining.set(id, dependsOn.length)
    for (const parent of dependsOn) {
      if (!ids.has(parent)) throw new Error('존재하지 않는 선행 작업')
      const list = children.get(parent) ?? []
      list.push(id)
      children.set(parent, list)
    }
  }
  const ready = tasks.filter(task => !task.dependsOn.length).map(task => task.id)
  for (const id of ready) {
    for (const child of children.get(id) ?? []) {
      const count = remaining.get(child)! - 1
      remaining.set(child, count)
      if (!count) ready.push(child)
    }
  }
  if (ready.length !== tasks.length) throw new Error('순환 의존성')
}

export function schedule(tasks: Task[], limit: number, execute: (task: Task) => Promise<void>) {
  const pending = new Set(tasks)
  const results = new Map<string, TaskStatus>()
  let active = 0
  return new Promise<Map<string, TaskStatus>>(resolve => {
    function dispatch() {
      for (const task of pending) {
        if (active >= limit) break
        if (!task.dependsOn.every(id => results.get(id) === 'completed')) continue
        pending.delete(task)
        active++
        Promise.resolve().then(() => execute(task)).then(
          () => finish(task.id, 'completed'),
          () => finish(task.id, 'failed')
        )
      }
      if (active === 0) {
        for (const task of pending) results.set(task.id, 'blocked')
        resolve(results)
      }
    }
    function finish(id: string, status: TaskStatus) {
      results.set(id, status)
      active--
      dispatch()
    }
    dispatch()
  })
}
