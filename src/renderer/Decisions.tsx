import { MessageCircleQuestion } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { DecisionRecord, DecisionSettings, Model, PermissionPreset, Provider } from '../shared'
import { label, providers } from './Models'

export type DecisionContext = {
  sessionId:string
  project:string
  provider?:Provider
  ask:(question:string)=>void
}
const presets:Record<Provider,PermissionPreset[]> = {
  anthropic:['ask','acceptEdits','approveForMe','fullAccess'],
  openai:['ask','approveForMe','fullAccess'],
  gemini:['ask','fullAccess']
}
const names = {ask:'Ask for approval',acceptEdits:'Accept edits',approveForMe:'Approve for me',fullAccess:'Full access'}
const kinds = {execution:'실행 승인',decision:'AI 결정',model:'모델 변경',configure:'모델 설정 필요'}
const states = {waiting:'응답 대기',automatic:'자동 결정',approved:'승인됨',rejected:'거절됨',cancelled:'종료로 취소됨'}
const api=window.moon.decisions

export function useDecisions(sessionId:string,project:string){
  const [records,setRecords]=useState<DecisionRecord[]>([])
  const [error,setError]=useState('')
  const [loaded,setLoaded]=useState(false)
  useEffect(()=>{
    let version=0
    async function refresh(){
      const ticket=++version
      try{
        const sessions=(await window.moon.listSessions()).filter(row=>row.project===project)
        if(!sessions.some(row=>row.id===sessionId))throw new Error()
        const rows=(await Promise.all(sessions.map(async session=>
          (await api.list(session.id)).filter(row=>row.sessionId===session.id)
        ))).flat().sort((a,b)=>a.createdAt-b.createdAt)
        if(ticket!==version)return
        setRecords(rows)
        setError('')
      }catch{
        if(ticket===version)setError('결정 내역을 불러오지 못했습니다.')
      }finally{
        if(ticket===version)setLoaded(true)
      }
    }
    const off=window.moon.onChanged(refresh)
    void refresh()
    return ()=>{version++;off()}
  },[sessionId,project])
  return {records,error,loaded}
}

function Settings({project,models,provider}:{project:string;models:Model[];provider?:Provider}){
  const [value,setValue]=useState<DecisionSettings>()
  const [saving,setSaving]=useState(false)
  const [notice,setNotice]=useState('')
  useEffect(()=>{
    let active=true
    api.settings(project).then(settings=>{
      if(active)setValue(settings)
    }).catch(()=>{if(active)setNotice('프로젝트 설정을 불러오지 못했습니다.')})
    return ()=>{active=false}
  },[project])
  if(!value)return <p role="status">{notice||'설정을 불러오는 중…'}</p>
  const allowed=models.filter(model=>value.allowedModelIds.includes(model.id)).map(model=>model.id)
  function change(next:DecisionSettings){
    setValue(next)
    setNotice('저장 전')
  }
  return <details className="decisionSettings">
    <summary>프로젝트 설정 · Self Drive {value.selfDrive?'ON':'OFF'}{notice==='저장 전'?' *':''}</summary>
    <fieldset disabled={saving}>
      <legend>{project}</legend>
      <label><input type="checkbox" checked={value.selfDrive} onChange={event=>change({...value,selfDrive:event.target.checked})}/> Self Drive</label>
      <small>OFF에서는 AI가 결정할 때마다 질문합니다. ON에서는 역할, 세션, 에이전트 기본 설정 순으로 모델을 정합니다. 지정한 모델이 없을 때만 다음 설정을 확인합니다. 이 프로젝트에서 허용한 모델만 실행합니다.</small>
      <strong>허용 모델</strong>
      {allowed.length!==value.allowedModelIds.length && <p role="status">사용할 수 없는 연결이 있습니다. 허용할 CLI 모델을 다시 선택하세요.</p>}
      {models.map(model=><label key={model.id}><input type="checkbox" checked={allowed.includes(model.id)}
        onChange={event=>change({...value,allowedModelIds:event.target.checked?[...allowed,model.id]:allowed.filter(id=>id!==model.id)})}/> {label(model)}</label>)}
      {value.selfDrive && !allowed.length && <p role="status">자동 모델 선택이 중단됩니다. {models.length?'허용 모델을 선택하세요.':'모델 설정에서 모델을 먼저 추가하세요.'}</p>}
      <small>다른 공급자에 대한 대화 전달 권한과 예산 제한은 그대로 유지됩니다.</small>
      {provider ? <label>{providers[provider]} 실행 권한
        <select value={value.presets[provider]} onChange={event=>change({...value,presets:{...value.presets,[provider]:event.target.value}})}>
          {presets[provider].map(key=><option key={key} value={key}>{names[key]}</option>)}
        </select>
      </label> : <p>실행 권한을 설정하려면 대화 모델을 선택하세요.</p>}
      {provider && value.presets[provider]==='approveForMe' && <small>심사 결과가 없으면 사용자 승인을 기다립니다.</small>}
      <small>일반 대화와 점검은 읽기 전용입니다. 설치된 CLI 에이전트는 실행 권한과 격리가 보장될 때만 격리 폴더에서 편집할 수 있습니다. 원본 반영은 변경사항 탭에서 별도로 선택하세요.</small>
      <button className="primary" onClick={async()=>{
        setSaving(true)
        try{
          setValue(await api.saveSettings(project,{...value,allowedModelIds:allowed}))
          setNotice('설정을 저장했습니다.')
        }catch{setNotice('저장하지 못했습니다. 모델과 권한을 확인하세요.')}
        finally{setSaving(false)}
      }}>프로젝트 설정 저장</button>
      <span role="status">{notice}</span>
    </fieldset>
  </details>
}

function Guidance({kind}:{kind:DecisionRecord['kind']}){
  const execution=kind==='execution'
  return <div>
    <p>승인하면 {execution?'요청한 실행을 허용합니다. 실행 시 비용이 발생할 수 있습니다.':'제안을 수락합니다. 후속 실행에는 별도의 권한과 예산 기준이 적용됩니다.'}</p>
    <p>거절하면 {execution?'이 요청으로 실행하지 않습니다.':'이 제안에 따른 작업을 진행하지 않습니다.'}</p>
    <small>{execution
      ? '요청한 작업과 실행 범위가 일치할 때만 승인을 추천합니다. 실행 후에는 비용이나 파일 변경이 남을 수 있습니다.'
      : '제안이 요청한 목표와 일치할 때만 승인을 추천합니다. 이후 작업이 이 결정을 기준으로 진행됩니다.'}</small>
  </div>
}

export function Decisions({project,provider,models,sessionId,ask,records,error,loaded}:DecisionContext &
  ReturnType<typeof useDecisions> & {models:Model[]}){
  const [busy,setBusy]=useState(false)
  const [failure,setFailure]=useState('')
  const settings=useRef<HTMLDivElement>(null)
  const [eligible,setEligible]=useState<string[]>([])
  const [resuming,setResuming]=useState<string>()
  useEffect(()=>{
    let current=true
    window.moon.orchestration.resumable(sessionId).then(ids=>{
      if(current)setEligible(ids)
    },()=>{if(current)setEligible([])})
    return ()=>{current=false}
  },[sessionId,records,resuming])
  async function perform(action:()=>Promise<void>){
    setBusy(true)
    setFailure('')
    try{await action()}
    catch{setFailure('처리하지 못했습니다. 최신 결정 상태를 확인하세요.')}
    finally{setBusy(false)}
  }
  return <div className="decisions">
    <div ref={settings}><Settings project={project} provider={provider} models={models}/></div>
    {(error||failure) && <p role="alert">{error||failure}</p>}
    <p role="status">{!loaded?'결정을 불러오는 중…':error?'대기 수 확인 불가':'응답 대기 '+records.filter(row=>row.status==='waiting').length+'건'}</p>
    {records.map(row=>{
      if(row.sessionId!==sessionId)return <div className="decision sharedDecision" key={row.id}>
        <strong>{row.status==='waiting' && <MessageCircleQuestion aria-hidden size={16} style={{marginRight:4}}/>}{kinds[row.kind]} · {states[row.status]}</strong>
        <h3>{row.title}</h3>
        <small>다른 대화의 결정입니다. 원래 대화에서 확인하고 응답하세요.</small>
      </div>
      const model=models.find(item=>item.id===row.modelId)
      const configure=row.kind==='configure'
      return <div className="decision" key={row.id}>
        <strong>{row.status==='waiting' && <MessageCircleQuestion aria-hidden size={16} style={{marginRight:4}}/>}{kinds[row.kind]} · {states[row.status]}</strong>
        <h3>{row.title}</h3>
        {row.modelId && <p>{model?label(model):row.modelId}</p>}
        <p>{row.reason}</p>
        {row.status==='approved' && eligible.includes(row.id) && <>
          <p>중단된 요청입니다. 재개하면 권한과 원 요청 예산을 확인한 후 추가 호출 비용이 발생할 수 있습니다.</p>
          <button disabled={!!resuming || !!error} onClick={async()=>{
            setFailure('')
            setResuming(row.id)
            try { await window.moon.orchestration.resume(sessionId,row.id) }
            catch { setFailure('재개하지 못했습니다. 승인 상태, 작업 폴더, 모델과 예산을 확인하세요.') }
            finally {setResuming(undefined)}
          }}>승인한 작업 재개</button>
        </>}
        {row.status==='waiting' && (configure ? <>
          <button onClick={()=>{
            const details=settings.current?.querySelector('details')
            if(details){details.open=true;details.querySelector('summary')?.focus()}
          }}>허용 모델 설정 열기</button>
          <button disabled={busy||!!error} onClick={()=>void perform(async()=>{
            await api.respond(sessionId,row.id,'reject')
          })}>요청 거절</button>
        </> : <>
          <Guidance kind={row.kind}/>
          <div className="row">{(['approve','reject'] as const).map(answer=>
            <button key={answer} disabled={busy||!!error} onClick={()=>void perform(async()=>{
              await api.respond(sessionId,row.id,answer)
            })}>{answer==='approve'?'승인':'거절'}</button>)}</div>
        </>)}
        <button className="link" disabled={busy||!!error} onClick={()=>void perform(async()=>{
          const item=await api.explain(sessionId,row.id)
          if(item.sessionId!==sessionId || item.id!==row.id)throw new Error()
          ask('결정 '+item.id+' · '+item.title+'\n'+item.reason+'\n배경과 선택지별 영향, 추천 이유를 설명해 주세요.')
        })}>대화에서 물어보기</button>
      </div>
    })}
  </div>
}
