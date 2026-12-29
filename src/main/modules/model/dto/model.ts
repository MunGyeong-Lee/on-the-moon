export type Provider = 'openai' | 'anthropic' | 'gemini'
export type Model = {id:string; provider:Provider; mode:'cli'; model:string; temperature:number; maxTokens:number; timeoutSeconds?:number}
export type ModelInput = Omit<Model,'id'> & {id?:string}
