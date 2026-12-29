import type { Provider } from '../../model/dto/model'
import type { Effort } from '../../agent/dto/agent'

export type ModelSelection = SessionContext & {modelId:string; modelName:string; provider:Provider; createdAt:number}
export type Status = 'queued'|'running'|'completed'|'failed'|'cancelled'
export type Step = {id:string; name:string; dependsOn:string[]; status:Status; startedAt:number|null; endedAt:number|null; tokens:number|null; logs:string[]}
export type RunContext = SessionContext & {role:string; modelName:string; effort:Effort}
type SessionContext = {sessionId:string; project:string}
export type Registration = { id:string; prompt:string; status:'queued'|'waiting'|'running'|'review'|'completed'|'replanning'|'held'; sourceId:string; parentId?:string; reason?:string }
export type Run = Partial<RunContext> & {registration?:Registration; revisionId?:string; intent?:'answer'|'design'|'create'|'wait'|'resume'|'change'|'invalid'; resumeState?:'ready'|'review'|'finish'; conversationProvider?:Provider; messageId?:string; provider?:Provider; measurement?:import("../../context/domain/compression").Measurement; contextPercent?:number|null; estimatedCostUsd?:number|null; id:string; modelId:string; prompt:string; response:string; status:Status; createdAt:number; steps:Step[]}

export type ResumeCheck = { state: NonNullable<Run['resumeState']>; lastStep: string; files: string[]; conflicts: number }
