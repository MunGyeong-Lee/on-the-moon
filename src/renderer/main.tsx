import { DeleteProject } from './DeleteProject'
import { Dashboard } from './Dashboard'
import { Workspace } from './Workspace'
import { Budget } from './Budget'
import { supportedEfforts } from '../main/modules/model/domain/settings'
import { Agents, initialAgent } from './Agents'
import { StatusBar } from './StatusBar'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { ArrowUp, BarChart3, Bot, Folder, MessageSquare, MoonStar, Plus, Settings2, Square, SquarePen, X } from 'lucide-react'
import type { ContextSession, ContextState, Model, ModelSelection, Run, Agent, ResumeCheck, BudgetSummary } from '../shared'
import { Models, label } from './Models'
import { active, Badge, Flow } from './Flow'
import './style.css'

type Session={id:string;project:string}
type Workspace={
  sessions:Session[]
  current:string
  owners:Record<string,string>
  sessionModels:Record<string,string>
}
const workspace=create<Workspace>()(persist(()=>({
  sessions:[] as Session[], current:'', owners:{},sessionModels:{}
}),{name:'moon.workspace.v1'}))
const api=window.moon
const errorText=(e:unknown)=>e instanceof Error?e.message:'처리 중 오류가 발생했습니다.'

const isOriginal=(r:Run)=>(r.messageId??r.id)===r.id

function ContextUsage({project,sessionId,kind}:ContextSession){
  const [state,setState]=useState<ContextState>()
  const [error,setError]=useState('')
  const [saving,setSaving]=useState(false)
  const version=useRef(0)
  useEffect(()=>{
    async function refresh(){
      const request=++version.current
      try{
        const next=await api.context.get({project,sessionId,kind})
        if(request===version.current){setState(next);setError('')}
      }catch(e){
        if(request===version.current){setState(undefined);setError(errorText(e))}
      }
    }
    const off=api.onChanged(refresh)
    void refresh()
    return ()=>{version.current++;off()}
  },[project,sessionId,kind])
  async function toggle(enabled:boolean){
    const request=++version.current
    if(!state)return
    setSaving(true)
    setState({...state,autoCompress:enabled})
    try{
      const next=await api.context.setAutoCompress({project,sessionId,kind},enabled)
      if(request===version.current){setState(next);setError('')}
    }catch(e){if(request===version.current){setState(state);setError(errorText(e))}}
    finally{setSaving(false)}
  }
  const percent=state?.contextPercent
  return <>
    <output aria-label="세션 컨텍스트">{percent==null?'미제공':Math.round(percent)+'%'}</output>
    <label className="row" style={{whiteSpace:'nowrap'}}>
      <input type="checkbox" style={{width:14,flexShrink:0,margin:0}} checked={state?.autoCompress??false}
        disabled={!state||saving} onChange={e=>void toggle(e.target.checked)}/>자동 압축
    </label>
    {error&&<span role="alert">{error}</span>}
  </>
}

function ResumePanel({run,session,project,busy,resume}:{
  run:Run;session:string;project:string;busy:boolean;resume:()=>void
}){
  const [check,setCheck]=useState<ResumeCheck>()
  const [usage,setUsage]=useState<BudgetSummary[]>([])
  const [error,setError]=useState(false)
  async function inspect(){
    setError(false)
    setCheck(undefined)
    try {
      const result=await api.inspectResume(run.id,session,project)
      const totals=result.state==='ready'?await api.budget.summary(project,run.id):[]
      setUsage(totals.filter(row=>row.limit.enabled))
      setCheck(result)
    } catch {setError(true)}
  }
  return <section aria-label="미완료 작업">
    <strong>{isOriginal(run)?run.prompt:'하위 실행 · '+run.id}</strong>
    <button onClick={()=>void inspect()} disabled={busy}>재개 전 확인</button>
    {error&&<p role="alert">실행 이력 또는 격리 변경을 확인할 수 없어 재개를 보류합니다.</p>}
    {check&&<>
      <p>{check.lastStep} · 격리 변경 {check.files.length}건 · 충돌 {check.conflicts}건</p>
      {check.files.map(file=><div key={file}>{file}</div>)}
      {check.state==='review'?<p>완료 여부 또는 승인 상태가 불명확해 재개를 보류합니다. 실행 상세와 변경사항을 확인하세요.</p>:<>
        {check.state==='ready'?<>
          <p>아직 호출하지 않은 요청입니다. 새 호출에는 비용이 발생할 수 있습니다. 원 요청의 예산을 다시 확인합니다.</p>
          {usage.map(({limit,used},index)=><div key={index}>{limit.runId?'작업':limit.project?'프로젝트':'앱 전체'} {limit.period==='day'?'일별':limit.period==='month'?'월별':''} {used??'미상'} / {limit.amount} {limit.unit==='subscription'?'구독 단위':limit.unit==='tokens'?'토큰':'USD'}</div>)}
        </>:<p>저장된 응답으로 마무리합니다. 새 호출은 없습니다.</p>}
        <button disabled={busy} onClick={resume}>작업 재개</button>
      </>}
    </>}
  </section>
}

function WorkspaceRoot(){
  const [revision,setRevision]=useState(0)
  return <App key={revision} reload={()=>setRevision(value=>value+1)}/>
}

function App({reload}:{reload:()=>void}){
  const retired=useRef(false)
  const [dashboard,showDashboard]=useState(false)
  const {sessions,current,owners,sessionModels}=workspace()
  const [models,setModels]=useState<Model[]>([])
  const [history,setHistory]=useState<Run[]>([])
  const [ready,setReady]=useState(false)
  const [error,setError]=useState('')
  const [editor,showEditor]=useState(false)
  const [roles,setRoles]=useState<Record<string,Agent>>({})
  const agent=roles[current]??initialAgent
  const [settings,showSettings]=useState(false)
  const [adding,setAdding]=useState(false)
  const [drafts,setDrafts]=useState<Record<string,string>>({})
  const [flowVersion,showFlow]=useState(0)
  const [focus,pick]=useState('')
  const [busy,setBusy]=useState(false)
  const composer=useRef<HTMLTextAreaElement>(null)
  const bottom=useRef<HTMLDivElement>(null)
  const session=sessions.find(s=>s.id===current)
  const project=session?.project??''
  const projects=[...new Set(sessions.map(s=>s.project))]
  const belongs=(r:Run)=>r.sessionId??owners[r.id]??'home' // Legacy runs without session IDs stay with the original home only.
  const runs=history.filter(r=>belongs(r)===current)
  const [resuming,setResuming]=useState<string|null>(null)
  async function resume(item:Run){
    if(resuming || !item.resumeState)return
    setResuming(item.id)
    setError('')
    try{await api.resumeRun(item.id,current,project)}
    catch(e){setError(errorText(e))}
    finally{setResuming(null)}
  }
  const registrations=new Map<string,NonNullable<Run['registration']>>()
  for(const turn of runs){
    if(turn.status==='completed' && turn.registration)registrations.set(turn.registration.id,turn.registration)
  }
  const conversations=history.filter(isOriginal)
  const chatRuns=conversations.filter(r=>belongs(r)===current)
  const projectRuns=history.filter(r=>r.project===project || (!r.project && sessions.some(s=>s.project===project && belongs(r)===s.id)))
  const originals=new Map(projectRuns.filter(isOriginal).map(r=>[r.id,r]))
  function hasOriginal(item:Run){
    const original=originals.get(item.messageId??item.id)
    return !!original && belongs(original)===belongs(item)
  }
  const run=projectRuns.find(r=>r.id===focus)??runs.at(-1)??projectRuns.at(-1)
  const [contextKind,setContextKind]=useState<ContextSession['kind']>('conversation')
  const worker=run && belongs(run)===current && !isOriginal(run) ? run : undefined
  const kind=contextKind==='worker'&&!worker?'conversation':contextKind
  const contextId=kind==='worker'&&worker?worker.id:current
  const [defaults,setDefaults]=useState<Record<string,string>>({})
  const selected=sessionModels[current]??''
  const defaultId=Object.hasOwn(defaults,agent.role)?defaults[agent.role]:''
  const modelId=agent.modelId||selected||defaultId
  const model=models.find(m=>m.id===modelId)
  const unsupported=model && !supportedEfforts(model).includes(agent.effort)
  const defaultModel=models.find(m=>m.id===defaultId)
  // Only a direct choice in this conversation can authorize the next run.
  const manualChoice=useRef<{sessionId:string;model:Model}|null>(null)
  const latestModels=useRef<Model[]>([])
  const selectionVersion=useRef(0)
  const [savingSelection,setSavingSelection]=useState(false)
  const [revision,reloadSelections]=useState(0)
  const [selections,setSelections]=useState<ModelSelection[]>([])
  useEffect(()=>{
    let active=true
    setSelections([])
    if(ready && current && project)api.listSelections(current,project).then(rows=>{
      if(active)setSelections(rows.filter(row=>row.sessionId===current && row.project===project))
    }).catch(e=>{if(active)setError(errorText(e))})
    return ()=>{active=false}
  },[ready,current,project,revision])
  function resetChoice(){
    selectionVersion.current++
    setSavingSelection(false)
    manualChoice.current=null
  }
  function setSessionModel(id:string){
    workspace.setState(state=>({sessionModels:{...state.sessionModels,[current]:id}}))
  }
  function autoSelect(id:string){
    if(workspace.getState().current!==current)return
    resetChoice()
    setSessionModel(id)
  }
  async function choose(id:string,role?:Agent){
    if(workspace.getState().current!==current)return
    const request=++selectionVersion.current
    const chosen=models.find(item=>item.id===id)
    setSavingSelection(true)
    try{
      if(id){
        if(!chosen)throw new Error('사용 가능한 모델을 다시 선택하세요.')
        const row=await api.recordSelection(current,project,id)
        reloadSelections(v=>v+1)
        if(request!==selectionVersion.current || workspace.getState().current!==current)return
        if(row.sessionId!==current || row.project!==project || row.modelId!==id ||
          row.provider!==chosen.provider || row.modelName!==chosen.model ||
          !latestModels.current.some(m=>m.id===id && m.provider===chosen.provider &&
            m.model===chosen.model && m.mode===chosen.mode)){
          throw new Error('모델 연결이 변경되었습니다. 다시 선택하세요.')
        }
      }
      if(role)setRoles(prev=>({...prev,[current]:role}))
      else setSessionModel(id)
      manualChoice.current=chosen ? {sessionId:current,model:chosen} : null
    }catch(e){
      if(request===selectionVersion.current && workspace.getState().current===current)setError(errorText(e))
    }finally{
      if(request===selectionVersion.current)setSavingSelection(false)
    }
  }
  const draft=drafts[current]??''
  const title=(s:Session)=>conversations.find(r=>belongs(r)===s.id)?.prompt.slice(0,54) || '새 대화'
  useEffect(()=>{
    let version=0
    async function refresh(){
      const request=++version
      try{
        const [list,records,stored,appDefaults]=await Promise.all([api.listModels(),api.listRuns(),api.listSessions(),api.agentDefaults()])
        if(retired.current || version!==request)return
        workspace.setState(state=>({sessions:stored,current:stored.some(s=>s.id===state.current)?state.current:stored.at(-1)?.id??''}))
        const choice=manualChoice.current
        if(choice && (choice.sessionId!==workspace.getState().current ||
          !list.some(item=>item.id===choice.model.id && item.provider===choice.model.provider &&
            item.model===choice.model.model && item.mode===choice.model.mode)))manualChoice.current=null
        setDefaults(appDefaults)
        latestModels.current=list
        setModels(list)
        setHistory(records.sort((a,b)=>a.createdAt-b.createdAt))
        setReady(true)
      }catch(e){if(version===request)setError(errorText(e))}
    }
    const off=api.onChanged(refresh)
    void refresh()
    return ()=>{version++;off()}
  },[])
  useEffect(()=>{bottom.current?.scrollIntoView()},[current,chatRuns.length,chatRuns.at(-1)?.response])
  function open(id:string){
    showDashboard(false)
    if(id!==current)resetChoice()
    pick('')
    workspace.setState({current:id})
  }
  function projectDeleted(){
    retired.current=true
    resetChoice()
    workspace.setState(state=>{
      const removed = new Set(sessions.filter(row=>row.project===project).map(row=>row.id))
      return {
        sessions:state.sessions.filter(row=>!removed.has(row.id)),
        current:removed.has(state.current)?'':state.current,
        owners:Object.fromEntries(Object.entries(state.owners).filter(([,id])=>!removed.has(id))),
        sessionModels:Object.fromEntries(Object.entries(state.sessionModels).filter(([id])=>!removed.has(id)))
      }
    })
    reload()
  }
  async function add(project:string){
    try {
      const session=await api.createSession(project)
      if(retired.current)return
      resetChoice()
      workspace.setState(state=>({sessions:[session,...state.sessions.filter(s=>s.id!==session.id)],current:session.id}))
      pick('')
      showDashboard(false)
      setAdding(false)
    } catch(e){setError(errorText(e))}
  }
  async function send(){
    if(!model || unsupported || savingSelection || busy || !draft.trim())return
    setBusy(true)
    try{
      const choice=manualChoice.current
      const manualProvider=choice?.sessionId===current && choice.model.id===model.id &&
        choice.model.provider===model.provider ? choice.model.provider : undefined
      const id=await api.startRun(selected,draft.trim(),current,agent,manualProvider,project)
      if(manualChoice.current===choice)manualChoice.current=null
      setDrafts(prev=>({...prev,[current]:''}))
      if(workspace.getState().current===current)pick(id)
    }catch(e){setError(errorText(e))}
    finally{setBusy(false)}
  }
  if(!ready)return <main style={{gridColumn:'1 / -1',margin:'auto'}}>{error||'기록을 불러오는 중…'}</main>
  if(!session){
    if(dashboard)return <Dashboard project="" runs={[]} close={()=>showDashboard(false)}/>
    return <main style={{gridColumn:'1 / -1',alignItems:'center',justifyContent:'center',padding:32}}>
      <section style={{width:'min(440px,100%)'}}>
        <div className="row" style={{color:'var(--accent)'}}><MoonStar/>On The Moon</div>
        <h1 style={{margin:'16px 0 8px'}}>프로젝트를 추가하세요</h1>
        <p style={{color:'var(--sub)'}}>이름을 입력해 첫 대화를 시작하세요. 작업 폴더는 나중에 지정할 수 있습니다.</p>
        <form className="row" style={{margin:'24px 0 12px'}} onSubmit={event=>{
          event.preventDefault()
          const name=String(new FormData(event.currentTarget).get('project')).trim()
          if(!name){setError('프로젝트 이름을 입력하세요.');return}
          if(!busy){setBusy(true);setError('');void add(name).finally(()=>setBusy(false))}
        }}>
          <input autoFocus required name="project" maxLength={60} placeholder="프로젝트 이름" aria-label="프로젝트 이름"/>
          <button disabled={busy} className="primary" style={{flexShrink:0}}><Plus/>프로젝트 추가</button>
        </form>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy} onClick={()=>showDashboard(true)}><BarChart3/>보존 통계</button>
      </section>
    </main>
  }
  return <>
    <nav className="sidebar">
      <header><MoonStar/><strong>On The Moon</strong></header>
      <div className="scroll">
        <div className="sectionTitle">프로젝트<button aria-label="프로젝트 추가" onClick={()=>setAdding(!adding)}>{adding?<X/>:<Plus/>}</button></div>
        {adding && <form onSubmit={e=>{
          e.preventDefault()
          const name=String(new FormData(e.currentTarget).get('project')).trim()
          if(name && !projects.includes(name))add(name)
          else setError('새 프로젝트 이름을 입력하세요.')
        }}><input autoFocus required name="project" maxLength={60} placeholder="이름 입력 후 Enter" aria-label="프로젝트 이름"/></form>}
        {projects.map(name=><button key={name} className={name===project?'active':''} onClick={()=>open(sessions.find(s=>s.project===name)!.id)}><Folder/>{name}</button>)}
        {ready && <Workspace key={project} project={project}/>}
        {ready && <DeleteProject key={JSON.stringify([project,current])} project={project} sessionId={current} deleted={projectDeleted}/>}
        <div className="sectionTitle">대화 세션<button aria-label="새 대화" onClick={()=>add(project)}><SquarePen/></button></div>
        {sessions.filter(s=>s.project===project).map(s=><button key={s.id} className={current===s.id?'active':''} onClick={()=>open(s.id)}><MessageSquare/>{title(s)}</button>)}
      </div>
      <button aria-pressed={dashboard} onClick={()=>showDashboard(!dashboard)}><BarChart3/>대시보드</button>
      <Budget project={project} run={run}/>
      <button onClick={()=>showEditor(true)}><Bot/>에이전트 설정</button>
      <button onClick={()=>showSettings(true)}><Settings2/>모델 설정<span className="push">{models.length}</span></button>
    </nav>
    {dashboard ? <Dashboard key={project} project={project} runs={projectRuns} close={()=>showDashboard(false)}/> : <>
    <main>
      <header><span>{project}</span> / <strong>{title(session)}</strong>
        <div className="row push" style={{flexShrink:0}}>
          <select style={{width:'auto'}} aria-label="컨텍스트 세션" value={kind} onChange={e=>setContextKind(e.target.value as ContextSession['kind'])}>
            <option value="conversation">대화</option>
            <option value="main">메인</option>
            <option value="worker" disabled={!worker}>작업</option>
          </select>
          <ContextUsage key={JSON.stringify([project,kind,contextId])} project={project} kind={kind} sessionId={contextId}/>
        </div>
      </header>
      <div className="scroll chat">
        {chatRuns.length===0?<div className="welcome">
          <div className="orbit"><MoonStar/></div>
          <h1>{!ready?'기록을 불러오는 중…':model?'무엇을 함께 할까요?':models.length?'실행 모델을 선택하세요':'첫 모델을 연결하세요'}</h1>
          <p>{model?'아래에 요청을 입력하면 오른쪽에서 작업 흐름을 확인할 수 있어요.':models.length?'아래에서 이 대화에 사용할 모델을 선택하세요.':'Mac에 설치된 Codex, Claude Code 또는 Gemini CLI로 대화를 시작하세요.'}</p>
          {ready&&!models.length&&<button className="primary" onClick={()=>showSettings(true)}><Plus/>모델 추가</button>}
        </div>:chatRuns.map(r=><article key={r.id}>
          <div className="prompt">{r.prompt}</div>
          <div className="row"><MoonStar/><strong>{r.role??"대화"} · {r.modelName??models.find(m=>m.id===r.modelId)?.model??'삭제된 모델'}</strong>
          <button className="push" onClick={()=>{pick(r.id);showFlow(v=>v+1)}} aria-label="실행 상세 선택"><Badge status={r.status}/></button>
          {!r.resumeState&&active(r)&&<button onClick={()=>api.cancelRun(r.id).catch(e=>setError(errorText(e)))}><Square/>취소</button>}</div>
          <div className="answer">{r.response||(r.resumeState?'중단된 작업입니다.':active(r)?'응답을 기다리고 있습니다…':'응답이 없습니다.')}</div>
        </article>)}
        {runs.filter(r=>r.resumeState && (!r.project||r.project===project)).map(r=>
          <ResumePanel key={r.id} run={r} session={current} project={project}
            busy={resuming!==null} resume={()=>void resume(r)}/>)}
        {[...registrations.values()].map(task=><section key={task.id} aria-label="등록 작업">
          <strong>{({waiting:'결정 대기',queued:'작업 대기',running:'편집 진행',review:'변경 검토',completed:'반영 완료',held:'보류',replanning:'재계획'})[task.status]}</strong> · {task.prompt}
          <div>작업 ID {task.id}</div>{task.reason && <div>{task.reason}</div>}
        </section>)}
        <div ref={bottom}/>
      </div>
      {error&&<div role="alert" className="row danger">{error}<button onClick={()=>setError('')} aria-label="오류 닫기"><X/></button></div>}
      <details key={current} aria-label="모델 이력" style={{margin:'0 20px',maxHeight:'24vh',overflow:'auto',flexShrink:0}}>
        <summary>모델 이력 · 변경은 다음 요청부터 적용됩니다</summary>
        <section aria-label="모델 선택 이력">
          <strong>모델 선택 이력</strong>
          {selections.filter(row=>row.sessionId===current && row.project===project).map((row,i)=>
            <div key={i}>{new Date(row.createdAt).toLocaleString()} · {row.provider} · {row.modelName}</div>)}
        </section>
        <section aria-label="모델 호출 이력">
          <strong>모델 호출 이력</strong>
          {runs.filter(r=>r.provider && (!r.project||r.project===project)).map(r=>
            <div key={r.id}>{new Date(r.createdAt).toLocaleString()} · {r.provider??'공급자 미기록'} · {r.modelName??'모델 미기록'} <Badge status={r.status}/></div>)}
        </section>
      </details>
      <form className="composer" onSubmit={e=>{e.preventDefault();void send()}}>
        {ready&&modelId&&!model&&<div role="alert">이 연결은 사용할 수 없습니다. {agent.modelId?'에이전트 설정에서 역할 모델을':'실행 모델을'} CLI 모델로 다시 선택하세요.</div>}
        {unsupported&&<div role="alert">이 모델은 현재 추론 강도를 지원하지 않습니다. 현재 역할에서 강도를 다시 선택하세요.</div>}
        <textarea ref={composer} rows={3} aria-label="요청" disabled={busy} placeholder="메시지를 입력하세요" value={draft} onChange={e=>setDrafts({...drafts,[current]:e.target.value})} onKeyDown={e=>{
          if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send()}
        }}/>
        <div className="row"><button type="button" aria-label="현재 역할" onClick={()=>showEditor(true)}><Bot/>{agent.role}</button>{models.length?<select aria-label="실행 모델" disabled={savingSelection||!!agent.modelId} value={agent.modelId||selected} onChange={e=>void choose(e.target.value)}>
          <option value="">{defaultModel?'앱 기본값 · '+label(defaultModel):defaultId?'사용할 수 없는 앱 기본 모델':'모델 선택'}</option>
          {(agent.modelId||selected)&&!model&&<option disabled value={modelId}>사용할 수 없는 모델</option>}
          {models.map(m=><option key={m.id} value={m.id}>{label(m)}</option>)}
        </select>:<button type="button" onClick={()=>showSettings(true)}><Settings2/>모델 설정</button>}
        <button aria-label="보내기" className="primary push" disabled={savingSelection||!model||unsupported||!draft.trim()||busy}><ArrowUp/></button></div>
      </form>
    </main>
    <Flow key={JSON.stringify([current,flowVersion])} project={project} sessionId={current} provider={model?.provider}
      ask={question=>{
        if(workspace.getState().current!==current)return
        setDrafts(previous=>({...previous,[current]:[previous[current],question].filter(Boolean).join('\n\n')}))
        composer.current?.focus()
      }} runs={projectRuns} hasOriginal={hasOriginal} run={run} pick={pick} models={models}/>
    </>}
    <StatusBar runs={runs}/>
    {editor&&<Agents defaults={defaults} sessionModel={selected} models={models} project={project} current={agent} apply={value=>void choose(value.modelId,value)} close={()=>showEditor(false)}/>}
    {settings&&<Models models={models} current={model?.id??''} close={()=>showSettings(false)} select={autoSelect}/>}
  </>
}
createRoot(document.getElementById('root')!).render(<WorkspaceRoot/>)
