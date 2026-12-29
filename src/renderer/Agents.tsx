import { useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { Agent, Model } from '../shared'
import { supportedEfforts } from '../main/modules/model/domain/settings'
import { label } from './Models'

const effortLabels = {default:'기본',minimal:'최소',low:'낮음',medium:'중간',high:'높음',xhigh:'매우 높음',max:'최대',ultra:'울트라'}

export const initialAgent: Agent = { role:'대화', modelId:'', effort:'default' }

export function Agents({project, models, current, apply, close, defaults, sessionModel}:{
  defaults:Record<string,string>; sessionModel:string
  project:string; models:Model[]; current:Agent; apply:(agent:Agent)=>void; close:()=>void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [agents,setAgents] = useState<Agent[]>([])
  const [draft,edit] = useState(current)
  const [error,fail] = useState('')
  const [busy,wait] = useState(false)
  useEffect(()=>{
    dialog.current?.showModal()
    window.moon.listAgents(project).then(setAgents).catch(e=>fail(e.message))
  },[project])
  const role = draft.role.trim()
  const defaultId = Object.hasOwn(defaults,role) ? defaults[role] : ''
  const selected = models.find(m=>m.id===(draft.modelId||sessionModel||defaultId))
  async function changeDefault(id:string) {
    wait(true)
    fail('')
    try { await window.moon.setAgentDefault(role,id) }
    catch(e) { fail(String(e)) }
    finally { wait(false) }
  }
  const efforts: Agent['effort'][] = selected ? supportedEfforts(selected) : ['default']
  const unsupported = !efforts.includes(draft.effort)
  const exists = agents.some(a=>a.role===draft.role.trim())
  async function accept(save:boolean) {
    if (unsupported) return
    wait(true)
    try {
      if (draft.modelId && !selected) throw new Error('사용 가능한 모델을 다시 선택하세요.')
      const agent = {...draft,role:draft.role.trim()}
      apply(save ? await window.moon.saveAgent(project,agent) : agent)
      close()
    } catch(e) { fail(String(e)) }
    finally {wait(false)}
  }
  return <dialog ref={dialog} aria-label="에이전트 설정" onCancel={close}>
    <header><h2>에이전트 설정 · {project}</h2><button onClick={close} aria-label="닫기"><X/></button></header>
    <div className="settings">
      <nav>
        <button onClick={()=>edit({...initialAgent,role:''})}><Plus/>임시 역할 추가</button>
        {agents.map(a=><button key={a.role} className={a.role===draft.role?'active':''} onClick={()=>edit(a)}>{a.role}</button>)}
      </nav>
      <form onSubmit={e=>{e.preventDefault();void accept(true)}}>
        <fieldset disabled={busy}>
          <label>역할 이름<input required maxLength={40} value={draft.role} onChange={e=>edit({...draft,role:e.target.value})}/></label>
          <label>앱 기본 모델<select disabled={!role} value={defaultId} onChange={e=>void changeDefault(e.target.value)}>
            <option value="">설정 안 함</option>
            {defaultId&&!models.some(m=>m.id===defaultId)&&<option disabled value={defaultId}>삭제된 모델 · 다시 선택하세요</option>}
            {models.map(m=><option key={m.id} value={m.id}>{label(m)}</option>)}
          </select></label>
          <small>앱 기본 모델은 모든 프로젝트의 같은 역할 이름에 즉시 저장됩니다.</small>
          <label>역할 모델<select value={draft.modelId} onChange={e=>edit({...draft,modelId:e.target.value})}>
            <option value="">세션 선택 우선, 없으면 앱 기본값</option>
            {draft.modelId&&!selected&&<option disabled value={draft.modelId}>삭제된 모델</option>}
            {models.map(m=><option key={m.id} value={m.id}>{label(m)}</option>)}
          </select></label>
          <label>추론 강도<select disabled={!unsupported && efforts.length===1} value={unsupported?'':draft.effort} onChange={e=>edit({...draft,effort:e.target.value as Agent['effort']})}>
            {unsupported&&<option disabled value="">강도 선택</option>}
            {efforts.map(level=><option key={level} value={level}>{effortLabels[level]}</option>)}
          </select></label>
          {unsupported&&<div role="alert">현재 모델 설정에서는 추론 강도 ‘{effortLabels[draft.effort]}’ 설정을 사용할 수 없습니다. 강도나 모델을 다시 선택하세요.</div>}
          <small>임시 적용은 현재 대화에서만 사용합니다.</small>
          {error&&<div role="alert">{error}</div>}
          <div className="row">
            <button type="button" disabled={unsupported || !draft.role.trim()} onClick={()=>void accept(false)}>임시 적용</button>
            <button className="primary push" disabled={unsupported || !draft.role.trim()}>{exists?'역할 수정 및 적용':'역할 저장 및 적용'}</button>
          </div>
        </fieldset>
      </form>
    </div>
  </dialog>
}
