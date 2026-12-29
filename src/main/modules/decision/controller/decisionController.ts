import type { Handle } from '../../../common/ipc'
import type { DecisionSettings } from '../dto/decision'
import type { DecisionStore } from '../service/decisionService'

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    throw new Error('잘못된 결정 요청 식별자입니다.')
  return value
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function validateSettings(value: unknown): asserts value is DecisionSettings {
  if (!hasFields(value, ['selfDrive', 'allowedModelIds', 'presets']) ||
      typeof value.selfDrive !== 'boolean' || !Array.isArray(value.allowedModelIds) ||
      !hasFields(value.presets, ['anthropic', 'openai', 'gemini']) ||
      !Object.values(value.presets).every(preset => typeof preset === 'string'))
    throw new Error('잘못된 결정 설정입니다.')
  for (const id of value.allowedModelIds) identifier(id)
  // The store checks provider support and registered models against the current policy.
}

export function registerDecisionController(handle: Handle, store: DecisionStore, changed: () => void) {
  handle('decisions:settings', (project: unknown) => store.settings(identifier(project)))
  handle('decisions:saveSettings', (project: unknown, settings: unknown) => {
    validateSettings(settings)
    const saved = store.saveSettings(identifier(project), settings)
    changed()
    return saved
  })
  handle('decisions:list', (sessionId: unknown) => store.list(identifier(sessionId)))
  handle('decisions:explain', (sessionId: unknown, id: unknown) =>
    store.explain(identifier(sessionId), identifier(id)))
  handle('decisions:respond', (sessionId: unknown, id: unknown, answer: unknown) => {
    if (answer !== 'approve' && answer !== 'reject') throw new Error('잘못된 결정 응답입니다.')
    return store.respond(identifier(sessionId), identifier(id), answer)
  })
}
