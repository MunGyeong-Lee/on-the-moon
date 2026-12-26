export type Provider = 'openai' | 'anthropic' | 'gemini'
export type Model = {id:string; provider:Provider; mode:'api'|'cli'; model:string; temperature:number; maxTokens:number; timeoutSeconds?:number; hasKey:boolean}
export type ModelInput = Omit<Model,'id'|'hasKey'> & {id?:string; apiKey?:string}
