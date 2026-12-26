export type Effort = 'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
export type Agent = {role:string; modelId:string; effort:Effort}
