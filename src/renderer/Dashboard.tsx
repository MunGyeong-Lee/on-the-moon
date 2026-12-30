import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import type { DashboardPeriod, DashboardResult, DecisionRecord, Run } from '../shared'

const tabs = ['개요','토큰','비용','성능','에이전트','순위','의사결정'] as const
type Tab = typeof tabs[number]
const kinds = {original:'원본',child:'하위 작업',review:'검수',retry:'재시도',compression:'압축'}
const statuses = {waiting:'대기',approved:'승인',rejected:'거절',automatic:'자동',cancelled:'취소'}
const day = 86400000
const date = (time:number) => new Date(time).toISOString().slice(0,10)
const amount = (value:number|null, unit:string) => value===null ? '미제공' :
  value.toLocaleString('ko-KR',{maximumFractionDigits:12})+' '+unit

function Decisions({period}:{period:DashboardPeriod}) {
  const [records,setRecords]=useState<DecisionRecord[]>()
  const [failed,setFailed]=useState(false)
  useEffect(()=>{
    let active=true
    async function load(){
      const sessions=(await window.moon.listSessions()).filter(s=>s.project===period.project)
      const rows=await Promise.all(sessions.map(s=>window.moon.decisions.list(s.id)))
      if(active)setRecords(rows.flat().filter(r=>r.createdAt>=period.from && r.createdAt<period.to)
        .sort((a,b)=>b.createdAt-a.createdAt))
    }
    void load().catch(()=>{if(active)setFailed(true)})
    return ()=>{active=false}
  },[period])
  if(failed)return <p role="alert">의사결정 기록을 불러오지 못했습니다.</p>
  if(!records)return <p>불러오는 중…</p>
  return records.length ? <>{records.map(r=><p key={r.id}>{date(r.createdAt)} · {statuses[r.status]} · {r.title}</p>)}</> :
    <p>이 기간에 기록된 의사결정이 없습니다.</p>
}

function Report({data,tab,rank,runs}:{data:DashboardResult;tab:Tab;rank:()=>void;runs:Run[]}) {
  const [selected,select]=useState<string>()
  const {totals,requests,unlinked}=data
  const request=requests.find(r=>r.requestId===selected)
  const calls=[...requests.flatMap(r=>r.details),...unlinked]
  const roles=new Map(runs.map(run=>[run.id,run.role]))
  const metrics=[
    ['평균 응답 시간',amount(totals.averageResponseMs,'ms'),totals.timedCalls+'건 측정'],
    ['성공률',amount(totals.successPercent,'%'),totals.resolvedCalls+'건 판정'],
    ['토큰',amount(totals.tokens,'토큰'),totals.calls+'건 호출'],
    ['API 예상 비용',amount(totals.apiCostUsd,'USD'),'CLI 구독량 '+amount(totals.subscriptionUnits,'단위')]
  ]
  return <>
    {data.trend===null && <p style={{color:'var(--sub)',marginBottom:16}}>추이를 불러올 수 없습니다. 저장된 원본 지표를 표시합니다.</p>}
    {tab==='개요' && <>
      <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(155px,1fr))',gap:12}}>
        {metrics.map(([title,value,info])=><section key={title} style={{background:'var(--panel)',padding:16,borderRadius:12}}>
          <h2>{title}</h2><strong style={{fontSize:21}}>{value}</strong><p>{info}</p>
        </section>)}
      </div>
      <button className="primary" style={{marginTop:20}} onClick={rank}>작업 토큰 순위 보기</button>
    </>}
    {tab==='순위' && (request ? <>
      <button onClick={()=>select(undefined)}>← 순위로 돌아가기</button>
      <h3>{request.requestId} · {amount(request.tokens,'토큰')}</h3>
      {request.details.map(c=><p key={c.callId}>{c.kind?kinds[c.kind]:'유형 미제공'} · {amount(c.tokens,'토큰')} · {c.runId} · {c.callId}</p>)}
    </> : <>
      {requests.map(r=><button key={r.requestId} onClick={()=>select(r.requestId)}>
        {r.rank===null?'순위 미제공':r.rank+'위'} · {r.requestId} · {amount(r.tokens,'토큰')}
      </button>)}
      {!requests.length && <p>순위를 표시할 요청이 없습니다.</p>}
      {!!unlinked.length && <p>요청에 연결되지 않은 호출 {unlinked.length}건은 순위에서 제외했습니다.</p>}
    </>)}
    {tab==='의사결정' && <Decisions period={data.period}/>}
    {tab==='토큰' && <h3>전체 {metrics[2][1]}</h3>}
    {tab==='비용' && <h3>API 예상 비용 {metrics[3][1]} · {metrics[3][2]}</h3>}
    {tab==='성능' && <h3>평균 응답 시간 {metrics[0][1]} · 성공률 {metrics[1][1]}</h3>}
    {tab==='에이전트' && <h3>호출별 역할과 모델</h3>}
    {tab!=='개요' && tab!=='순위' && tab!=='의사결정' && <>
      {!calls.length && <p>이 기간에 기록된 호출이 없습니다.</p>}
      {calls.map(c=><p key={c.callId} style={{borderBottom:'1px solid var(--line)',padding:'10px 0'}}>
        {date(c.createdAt)} · {c.requestId??'미연결'} · {c.callId} · {' '}
        {tab==='토큰' && amount(c.tokens,'토큰')}
        {tab==='비용' && (c.mode==='api'?amount(c.estimatedCostUsd,'USD'):'CLI 구독량 '+amount(c.subscriptionUnits,'단위'))}
        {tab==='성능' && amount(c.responseMs,'ms')+' · '+(c.outcome===null?'미제공':c.outcome==='success'?'성공':'실패')}
        {tab==='에이전트' && [roles.get(c.runId)??'역할 미제공',c.provider,c.modelId,amount(c.tokens,'토큰')].join(' · ')}
      </p>)}
    </>}
  </>
}

export function Dashboard({project,runs,close}:{project:string;runs:Run[];close:()=>void}) {
  const [start,setStart]=useState(()=>date(Date.now()-6*day))
  const [end,setEnd]=useState(()=>date(Date.now()))
  const [tab,setTab]=useState<Tab>('개요')
  const [data,setData]=useState<DashboardResult>()
  const [failed,setFailed]=useState(false)
  const [refresh,reload]=useState(0)
  const from=Date.parse(start), to=Date.parse(end)+day
  useEffect(()=>{
    let active=true
    setFailed(false)
    setData(undefined)
    if(from<to)void window.moon.dashboard({project,from,to}).then(result=>{
      if(active)setData(result)
    }).catch(()=>{if(active)setFailed(true)})
    return ()=>{active=false}
  },[project,from,to,refresh])
  return <main aria-label="대시보드" style={{gridColumn:'2 / -1'}}>
    <header><strong>{project} · 대시보드</strong><button aria-label="대시보드 닫기" onClick={close}><X/></button></header>
    <div className="scroll" style={{padding:20}}>
      <div className="row" style={{flexWrap:'wrap'}}>
        <label>시작일 (UTC)<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label>
        <label>종료일 (UTC)<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label>
        <button onClick={()=>reload(n=>n+1)}>새로고침</button>
      </div>
      <div className="tabs" role="tablist" aria-label="대시보드 지표" style={{margin:'16px 0'}}>
        {tabs.map(name=><button role="tab" key={name} aria-selected={tab===name} aria-pressed={tab===name}
          style={{fontSize:14}} onClick={()=>setTab(name)}>{name}</button>)}
      </div>
      <section role="tabpanel" aria-label={tab}>
        {!(from<to)?<p role="alert">시작일과 종료일을 확인하세요.</p>:failed?<p role="alert">지표를 불러오지 못했습니다.</p>:
          data && data.period.from===from && data.period.to===to ?
          <Report key={tab} data={data} runs={runs} tab={tab} rank={()=>setTab('순위')}/> : <p>불러오는 중…</p>}
      </section>
    </div>
  </main>
}
