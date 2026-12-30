import { dialog } from 'electron'
import type { Handle } from '../../../common/ipc'
import type { createProjects } from '../service/projectService'

function projectName(args: unknown[]) {
  const [name] = args
  if (args.length !== 1 || typeof name !== 'string' || !name || name !== name.trim() ||
      name.length > 60 || name.includes('\0')) throw new Error('프로젝트 이름을 확인하세요.')
  return name
}

export function registerProjectController(handle: Handle, projects: ReturnType<typeof createProjects>) {
  handle('workspace:getReviewConsent', async (...args: unknown[]) => projects.getReviewConsent(projectName(args)))
  handle('workspace:confirmReview', async (...args: unknown[]) => {
    if (args.length !== 2) throw new Error('검수 모델과 범위를 확인하세요.')
    return projects.confirmReview(projectName([args[0]]), args[1])
  })
  handle('workspace:getVerification', async (...args: unknown[]) => projects.getVerification(projectName(args)))
  handle('workspace:saveVerification', async (...args: unknown[]) => {
    if (args.length !== 2) throw new Error('검증 설정을 확인하세요.')
    return projects.saveVerification(projectName([args[0]]), args[1])
  })
  handle('workspace:get', async (...args: unknown[]) => projects.getWorkspace(projectName(args)))
  handle('workspace:choose', async (...args: unknown[]) => {
    const project = projectName(args)
    return projects.chooseWorkspace(project, async () => {
      const result = await dialog.showOpenDialog({
        title: project + ' 작업 폴더 선택', properties: ['openDirectory', 'noResolveAliases']
      })
      return result.canceled ? null : result.filePaths[0] ?? null
    }, async (previous, next) => {
      const result = await dialog.showMessageBox({
        type: 'question', message: project + ' 작업 폴더를 변경할까요?',
        detail: `기존 폴더\n${previous}\n\n새 폴더\n${next}`,
        buttons: ['취소', '변경'], defaultId: 0, cancelId: 0
      })
      return result.response === 1
    })
  })
}
