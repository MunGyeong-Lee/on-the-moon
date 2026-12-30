import { Changes, RunLimit } from './Changes'
import { UnknownUsage } from './Budget'
import { Decisions, useDecisions, type DecisionContext } from './Decisions'
import { useRef, useState } from 'react'
import { CircleHelp, CircleCheck, CircleStop, Clock3, GitFork, LoaderCircle, TriangleAlert, MessageCircleQuestion, Bot, ListOrdered, Files } from 'lucide-react'
import type { Run, Status, Model } from '../shared'
import { RunDetails } from './RunDetails'
import { label } from './Models'

export const active=(r:Run)=>r.status==='queued'||r.status==='running'
const states = {
  queued:['큐 대기',Clock3],running:['실행 중',LoaderCircle],completed:['완료',CircleCheck],
  waitingForResponse:['응답 대기',MessageCircleQuestion],unknown:['상태 미상',CircleHelp],
  failed:['실패',TriangleAlert],cancelled:['취소됨',CircleStop]
} as const
function displayStatus(value:unknown) {
  return typeof value==='string' && Object.hasOwn(states,value)
    ? value as keyof typeof states : 'unknown'
}
export function Badge({status:input}:{status:Status|'waitingForResponse'}) {
  const status=displayStatus(input)
  const [name,Icon]=states[status]
  return <span className={'badge '+status}><Icon aria-hidden/>{name}</span>
}
const tabs=['작업 흐름','결정사항','에이전트','작업 큐','변경사항']
const icons=[GitFork,MessageCircleQuestion,Bot,ListOrdered,Files]
export function Flow({runs,run,pick,models,hasOriginal,...context}:DecisionContext & {runs:Run[],hasOriginal:(item:Run)=>boolean,run?:Run,pick:(id:string)=>void,models:Model[]}) {
  const [tab,setTab]=useState(0)
  const focusSelection=useRef(false)
  const decisions=useDecisions(context.sessionId,context.project)
  const unknown=runs.filter(item=>item.status==='queued' && item.steps.some(step=>step.logs.at(-1)==='사용량 미상 · 사용자 확인 필요'))
  const registered=new Map<string,NonNullable<Run['registration']>>()
  for(const row of runs) if(row.status==='completed' && row.registration)registered.set(row.registration.id,row.registration)
  const tasks=[...registered.values()].filter(task=>task.status!=='completed')
  const questions=tasks.filter(task=>task.status==='waiting')
  const pending=questions.length+unknown.length+decisions.records.filter(item=>item.status==='waiting').length
  const queue=runs.filter(active)
  const selected=runs.find(item=>item.id===run?.id)
  const rootId=selected?.messageId ?? selected?.id
  const siblings=runs.filter(row=>row.sessionId===selected?.sessionId && row.messageId===rootId && row.id!==rootId)
  const approvals=new Set(decisions.records.filter(row=>row.status==='waiting' && row.kind==='execution').map(row=>row.id))
  const pendingPlan=decisions.records.some(row=>row.status==='waiting' && row.title==='하위 작업 계획 확인' &&
    row.reason.split('\n')[0]==='원본 요청 '+rootId)
  const visible=tab===3?queue:runs
  const effortNames={default:'기본',minimal:'최소',low:'낮음',medium:'중간',high:'높음',xhigh:'매우 높음',max:'최대',ultra:'울트라'}
  const Icon=icons[tab]
  const empty=[
    '요청을 보내면 단계별 진행 상황과 로그가 여기에 표시됩니다.',
    '현재 대화에 결정 요청이 없습니다.',
    '실행을 시작하면 사용한 모델을 확인할 수 있습니다.',
    '이 프로젝트에서 실행 중이거나 대기 중인 요청이 없습니다.',
    '변경사항을 확인할 실행이 없습니다.'
  ]
  return <aside aria-label="프로젝트 작업">
    <header><Icon/><h2>{tabs[tab]}</h2>{tab===0 && selected && <Badge status={selected.status}/>}</header>
    <div className="tabs" role="group" aria-label="작업 보기">{icons.map((Item,i)=><button key={i} aria-pressed={tab===i} aria-label={tabs[i]} title={tabs[i]} onClick={()=>setTab(i)}><Item/>{tabs[i]}{i===1 && pending>0 && <span className="pending" aria-hidden>{pending}</span>}</button>)}</div>
    <section className="scroll" aria-label={tabs[tab]}>
      {tab===3 && tasks.map(task=><article key={task.id}>{task.prompt} · {task.reason ?? ({waiting:'결정 대기',queued:'대기',running:'진행 중',review:'검토',completed:'완료',held:'보류',replanning:'재계획'})[task.status]}</article>)}
      {tab===1 && questions.map(task=><article key={task.id}>{task.prompt}
        <button onClick={()=>context.ask('작업 '+task.id+' · '+task.prompt+'\n')}>대화에서 답하기</button></article>)}
      {tab===4 && <RunLimit/>}
      {tab===1 && unknown.map(item=><UnknownUsage key={item.id} project={context.project} run={item}/>)}
      {tab===1 && <Decisions {...context} {...decisions} models={models}/>}
      {(tab===3 && tasks.length && !visible.length) || tab===1 && (questions.length || unknown.length || decisions.records.length || decisions.error || !decisions.loaded) ? null : (tab===0 || tab===4) && runs.length ? <>
        <select ref={element=>{
          if(element && focusSelection.current){
            focusSelection.current=false
            element.focus()
          }
        }} aria-label="실행 선택" value={selected?.id??''} onChange={event=>pick(event.target.value)}>
          {!selected && <option value="" disabled>실행을 선택하세요</option>}
          {runs.map((item,index)=><option key={item.id} value={item.id}>{index+1}. [{states[displayStatus(item.status)][0]}] {hasOriginal(item)?item.prompt.slice(0,60):'실행 '+item.id}</option>)}
        </select>
        {selected && tab===4 && <Changes key={JSON.stringify([context.project,selected.id,selected.status])} project={context.project} runId={selected.id}/>}
        {tab===0 && pendingPlan && <p role="status">계획 확인 대기 · 하위 작업 배정 전</p>}
        {selected && tab===0 && <RunDetails siblings={siblings} approvals={approvals} pick={pick} key={selected.id} run={selected} Badge={Badge}/>}
      </> : (tab===2 || tab===3) && visible.length ? visible.map(item=>{
        const model=models.find(candidate=>candidate.id===item.modelId)
        return <button className="queue" key={item.id} onClick={()=>{focusSelection.current=true;pick(item.id);setTab(0)}}>
          <span className="row"><Badge status={item.status}/>{item.role??'역할 미제공'}</span>
          <small>{item.modelName??(model?label(model):'모델 정보 미제공')} · 추론 {item.effort?effortNames[item.effort]:'미제공'}</small>
          {hasOriginal(item)?item.prompt:'실행 '+item.id}
        </button>
      })
      : <div className="empty"><Icon/><h3>{tabs[tab]}</h3>{empty[tab]}
          {tab===1 && <p className="legend">상태 안내 · 사용자 결정이 필요할 때
            <Badge status="waitingForResponse"/>
          </p>}
        </div>}
    </section>
  </aside>
}
