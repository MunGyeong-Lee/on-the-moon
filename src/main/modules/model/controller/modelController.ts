import type { Handle } from '../../../common/ipc'
import type { createProviders } from '../service/modelService'

export function registerModelController(
  handle: Handle,
  providers: ReturnType<typeof createProviders>,
  changed: () => void
) {
  handle('models:list', () => providers.list())
  handle('models:save', (input: Parameters<typeof providers.save>[0]) => {
    const saved = providers.save(input)
    changed()
    return saved
  })
  handle('models:remove', (id: string) => {
    providers.remove(id)
    changed()
  })
  handle('models:test', (id: string, generate = false) => {
    if (typeof generate !== 'boolean') throw new Error('잘못된 응답 생성 옵션입니다.')
    return providers.test(id, generate)
  })
}
