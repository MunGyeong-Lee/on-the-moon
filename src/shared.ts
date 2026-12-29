import type { Model, ModelInput, Provider } from './main/modules/model/dto/model'
export type * from './main/modules/model/dto/model'
import type { Session } from './main/modules/conversation/dto/session'
export type * from './main/modules/conversation/dto/session'
import type { Agent } from './main/modules/agent/dto/agent'
export type * from './main/modules/agent/dto/agent'
import type { ModelSelection, Run } from './main/modules/execution/dto/run'
export type * from './main/modules/execution/dto/run'

export interface Moon {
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
 cancelRun(id:string):Promise<void>
 onChanged(cb:()=>void):()=>void
}
declare global { interface Window { moon:Moon } }
