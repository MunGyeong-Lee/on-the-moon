import { supportedEfforts } from '../main/modules/model/domain/settings'
import { Agents, initialAgent } from './Agents'
import { StatusBar } from './StatusBar'
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { ArrowUp, Bot, Folder, MessageSquare, MoonStar, Plus, Settings2, Square, SquarePen, X } from 'lucide-react'
import type { Model, Run, Agent } from '../shared'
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
  sessions:[{id:'home',project:'내 프로젝트'}], current:'home', owners:{},sessionModels:{}
}),{name:'moon.workspace.v1'}))
const api=window.moon
const errorText=(e:unknown)=>e instanceof Error?e.message:'처리 중 오류가 발생했습니다.'

function conversationHistory(history:Run[],belongs:(run:Run)=>string){
  const originals=new Map(history.filter(r=>(r.messageId??r.id)===r.id).map(r=>[r.id,r]))
  return history.filter(r=>{
    const original=originals.get(r.messageId??r.id)
    return !original || original===r || belongs(original)!==belongs(r)
  })
}

function App(){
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
  const bottom=useRef<HTMLDivElement>(null)
  const session=sessions.find(s=>s.id===current)!
  const project=session.project
  const projects=[...new Set(sessions.map(s=>s.project))]
  const belongs=(r:Run)=>r.sessionId??owners[r.id]??'home'
  const runs=history.filter(r=>belongs(r)===current)
  const conversations=conversationHistory(history,belongs)
  const chatRuns=conversations.filter(r=>belongs(r)===current)
  const projectRuns=history.filter(r=>r.project===project || (!r.project && sessions.some(s=>s.project===project && belongs(r)===s.id)))
  const run=projectRuns.find(r=>r.id===focus)??runs.at(-1)??projectRuns.at(-1)
  const [defaults,setDefaults]=useState<Record<string,string>>({})
  const selected=sessionModels[current]??''
  const defaultId=Object.hasOwn(defaults,agent.role)?defaults[agent.role]:''
  const modelId=agent.modelId||selected||defaultId
  const model=models.find(m=>m.id===modelId)
  const unsupported=model && !supportedEfforts(model).includes(agent.effort)
  const defaultModel=models.find(m=>m.id===defaultId)
  // Only a direct choice in this conversation can authorize the next run.
  const manualChoice=useRef<{sessionId:string;model:Model}|null>(null)
  function rememberChoice(id:string){
    const chosen=models.find(item=>item.id===id)
    manualChoice.current=chosen && workspace.getState().current===current
      ? {sessionId:current,model:chosen} : null
  }
  function applyAgent(value:Agent){
    rememberChoice(value.modelId)
    setRoles(prev=>({...prev,[current]:value}))
  }
  function selectModel(id:string,manual=false){
    rememberChoice(manual?id:'')
    workspace.setState(state=>({sessionModels:{...state.sessionModels,[current]:id}}))
  }
  const draft=drafts[current]??''
  const title=(s:Session)=>conversations.find(r=>belongs(r)===s.id)?.prompt.slice(0,54) || '새 대화'
  useEffect(()=>{
    let version=0
    async function refresh(){
      const request=++version
      try{
        const [list,records,stored,appDefaults]=await Promise.all([api.listModels(),api.listRuns(),api.listSessions(),api.agentDefaults()])
        if(version!==request)return
        workspace.setState(state=>({sessions:stored,current:stored.some(s=>s.id===state.current)?state.current:'home'}))
        const choice=manualChoice.current
        if(choice && (choice.sessionId!==workspace.getState().current ||
          !list.some(item=>item.id===choice.model.id && item.provider===choice.model.provider &&
            item.model===choice.model.model && item.mode===choice.model.mode)))manualChoice.current=null
        setDefaults(appDefaults)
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
    if(id!==current)manualChoice.current=null
    pick('')
    workspace.setState({current:id})
  }
  async function add(project:string){
    try {
      const session=await api.createSession(project)
      manualChoice.current=null
      workspace.setState(state=>({sessions:[session,...state.sessions.filter(s=>s.id!==session.id)],current:session.id}))
      pick('')
      setAdding(false)
    } catch(e){setError(errorText(e))}
  }
  async function send(){
    if(!model || unsupported || busy || !draft.trim())return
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
        <div className="sectionTitle">대화 세션<button aria-label="새 대화" onClick={()=>add(project)}><SquarePen/></button></div>
        {sessions.filter(s=>s.project===project).map(s=><button key={s.id} className={current===s.id?'active':''} onClick={()=>open(s.id)}><MessageSquare/>{title(s)}</button>)}
      </div>
      <button onClick={()=>showEditor(true)}><Bot/>에이전트 설정</button>
      <button onClick={()=>showSettings(true)}><Settings2/>모델 설정<span className="push">{models.length}</span></button>
    </nav>
    <main>
      <header><span>{project}</span> / <strong>{title(session)}</strong></header>
      <div className="scroll chat">
        {chatRuns.length===0?<div className="welcome">
          <div className="orbit"><MoonStar/></div>
          <h1>{!ready?'기록을 불러오는 중…':model?'무엇을 함께 할까요?':models.length?'실행 모델을 선택하세요':'첫 모델을 연결하세요'}</h1>
          <p>{model?'아래에 요청을 입력하면 오른쪽에서 작업 흐름을 확인할 수 있어요.':models.length?'아래에서 이 대화에 사용할 모델을 선택하세요.':'OpenAI, Anthropic, Gemini 중 하나를 선택해 API 또는 CLI로 대화를 시작하세요.'}</p>
          {ready&&!models.length&&<button className="primary" onClick={()=>showSettings(true)}><Plus/>모델 추가</button>}
        </div>:chatRuns.map(r=><article key={r.id}>
          <div className="prompt">{r.prompt}</div>
          <div className="row"><MoonStar/><strong>{r.role??"대화"} · {r.modelName??models.find(m=>m.id===r.modelId)?.model??'삭제된 모델'}</strong>
          <button className="push" onClick={()=>{pick(r.id);showFlow(v=>v+1)}} aria-label="실행 상세 선택"><Badge status={r.status}/></button>
          {active(r)&&<button onClick={()=>api.cancelRun(r.id).catch(e=>setError(errorText(e)))}><Square/>취소</button>}</div>
          <div className="answer">{r.response||(active(r)?'응답을 기다리고 있습니다…':'응답이 없습니다.')}</div>
        </article>)}
        <div ref={bottom}/>
      </div>
      {error&&<div role="alert" className="row danger">{error}<button onClick={()=>setError('')} aria-label="오류 닫기"><X/></button></div>}
      <form className="composer" onSubmit={e=>{e.preventDefault();void send()}}>
        {ready&&modelId&&!model&&<div role="alert">연결이 삭제되었습니다. {agent.modelId?'현재 역할에서 역할 모델을':'실행 모델을'} 다시 선택하세요.</div>}
        {unsupported&&<div role="alert">이 모델은 현재 추론 강도를 지원하지 않습니다. 현재 역할에서 강도를 다시 선택하세요.</div>}
        <textarea rows={3} aria-label="요청" disabled={busy} placeholder="메시지를 입력하세요" value={draft} onChange={e=>setDrafts({...drafts,[current]:e.target.value})} onKeyDown={e=>{
          if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send()}
        }}/>
        <div className="row"><button type="button" aria-label="현재 역할" onClick={()=>showEditor(true)}><Bot/>{agent.role}</button>{models.length?<select aria-label="실행 모델" disabled={!!agent.modelId} value={agent.modelId||selected} onChange={e=>selectModel(e.target.value,true)}>
          <option value="">{defaultModel?'앱 기본값 · '+label(defaultModel):defaultId?'삭제된 앱 기본 모델':'모델 선택'}</option>
          {(agent.modelId||selected)&&!model&&<option disabled value={modelId}>삭제된 모델</option>}
          {models.map(m=><option key={m.id} value={m.id}>{label(m)}</option>)}
        </select>:<button type="button" onClick={()=>showSettings(true)}><Settings2/>모델 설정</button>}
        <button aria-label="보내기" className="primary push" disabled={!model||unsupported||!draft.trim()||busy}><ArrowUp/></button></div>
      </form>
    </main>
    <Flow key={current+flowVersion} runs={projectRuns} run={run} pick={pick} models={models}/>
    <StatusBar runs={runs}/>
    {editor&&<Agents defaults={defaults} sessionModel={selected} models={models} project={project} current={agent} apply={applyAgent} close={()=>showEditor(false)}/>}
    {settings&&<Models models={models} current={model?.id??''} close={()=>showSettings(false)} select={selectModel}/>}
  </>
}
createRoot(document.getElementById('root')!).render(<App/>)
