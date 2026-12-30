import type { DashboardPeriod, DashboardResult } from './main/modules/metrics/dto/dashboard'
export type { DashboardPeriod, DashboardResult } from './main/modules/metrics/dto/dashboard'
import type { Model, ModelInput, Provider } from './main/modules/model/dto/model'
export type * from './main/modules/model/dto/model'
import type { Session } from './main/modules/conversation/dto/session'
export type * from './main/modules/conversation/dto/session'
import type { Agent } from './main/modules/agent/dto/agent'
export type * from './main/modules/agent/dto/agent'
import type { ModelSelection, Run, ResumeCheck } from './main/modules/execution/dto/run'
export type * from './main/modules/execution/dto/run'

import type { DecisionSettings, DecisionAnswer, DecisionRecord } from './main/modules/decision/dto/decision'
export type { DecisionSettings, DecisionAnswer, DecisionRecord, PermissionPreset } from './main/modules/decision/dto/decision'

import type { BudgetAlert, BudgetLimit, BudgetSummary } from './main/modules/budget/dto/budget'
export type { BudgetAlert, BudgetLimit, BudgetSummary } from './main/modules/budget/dto/budget'

export type ReviewConsent = {
  modelId: string
  provider: Model['provider']
  model: string
  scope: 'paths' | 'diff'
}

export type VerificationSettings = { enabled: boolean; file: string; args: string[] }

export type InspectionResult = { revision: string; passed: boolean }

export type ReviewAction = 'apply' | 'discard'
export interface ChangeReview {
  revision: string
  changes: { path: string; diff: string }[]
  conflicts: { path: string; lineOverlap: boolean; runId: string }[]
}

export interface InboxReport {
  id: number
  project: string
  sessionId: string
  messageId: string
  from: string
  kind: 'completed' | 'decision' | 'error'
  text: string
  processed: number
}

import type { ContextSession, ContextState } from './main/modules/context/dto/context'
export type { ContextSession, ContextState } from './main/modules/context/dto/context'

export type { DeletionRequest } from './main/modules/retention/dto/deletion'
export interface Moon {
 deleteProject?(input:import('./main/modules/retention/dto/deletion').DeletionRequest):Promise<void>
 trendAddress(project:string): Promise<string|null>
 setTrendAddress(project:string,address:string|null): Promise<string|null>
 dashboard(period: DashboardPeriod): Promise<DashboardResult>
 context: {
   get(session:ContextSession):Promise<ContextState>
   setAutoCompress(session:ContextSession,enabled:boolean):Promise<ContextState>
 }
  orchestration: {
    resumable(sessionId:string):Promise<string[]>
    resume(sessionId:string,id:string):Promise<void>
    pendingReports(project: string): Promise<InboxReport[]>
    markProcessed(project: string, id: number): Promise<boolean>
    onReport(callback: (id: number) => void): () => void
    plan(project: string, rootId: string): Promise<void>
    edit(project:string, rootId:string): Promise<void>
    limit(): Promise<number>
    setLimit(value: number): Promise<void>
    /** Rejects for unknown tasks. A valid review may contain no changes. */
    inspect(project: string, runId: string, revision: string, expected: string): Promise<InspectionResult>
    review(project: string, runId: string): Promise<ChangeReview | null>
    finish(project: string, runId: string, revision: string, action: ReviewAction): Promise<void>
  }
  workspace: {
    getReviewConsent(project: string): Promise<ReviewConsent | null>
    confirmReview(project: string, selection: ReviewConsent): Promise<ReviewConsent>
    getVerification(project: string): Promise<VerificationSettings | null>
    saveVerification(project: string, value: VerificationSettings | null): Promise<VerificationSettings | null>
    get(project: string): Promise<string | null>
    choose(project: string): Promise<string | null>
  }
 budget: {
   correct(callId:string, unit:BudgetLimit['unit'], value:number):Promise<void>
   list():Promise<BudgetLimit[]>
   save(limit:BudgetLimit):Promise<void>
   summary(project:string,runId:string):Promise<BudgetSummary[]>
   resume(runId:string):Promise<void>
   onAlert(cb:(alert:BudgetAlert)=>void):()=>void
 }
 decisions: {
   settings(project:string):Promise<DecisionSettings>
   saveSettings(project:string, settings:DecisionSettings):Promise<DecisionSettings>
   list(sessionId:string):Promise<DecisionRecord[]>
   explain(sessionId:string, id:string):Promise<DecisionRecord>
   respond(sessionId:string, id:string, answer:DecisionAnswer):Promise<DecisionRecord>
 }
 listModels():Promise<Model[]>
 saveModel(input:ModelInput):Promise<Model>
 removeModel(id:string):Promise<void>
 testModel(id:string, generate?:boolean):Promise<string>
 recordSelection(sessionId:string,project:string,modelId:string):Promise<ModelSelection>
 listSelections(sessionId:string,project:string):Promise<ModelSelection[]>
 listRuns(sessionId?:string,expectedProject?:string):Promise<Run[]>
 listSessions():Promise<Session[]>
 createSession(project:string):Promise<Session>
 agentDefaults():Promise<Record<string,string>>
 setAgentDefault(role:string,modelId:string):Promise<void>
 listAgents(project:string):Promise<Agent[]>
 saveAgent(project:string,agent:Agent):Promise<Agent>
 startRun(modelId:string,prompt:string,sessionId?:string,agent?:Agent|string,manualProvider?:Provider,expectedProject?:string):Promise<string>
 inspectResume(id:string,sessionId:string,project:string):Promise<ResumeCheck>
 resumeRun(id:string,sessionId:string,project:string):Promise<void>
 cancelRun(id:string):Promise<void>
 onChanged(cb:()=>void):()=>void
}
declare global { interface Window { moon:Moon } }
