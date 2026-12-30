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
    {!data.period.archiveId && tab==='의사결정' && <Decisions period={data.period}/>}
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

function HourlyTrend({trend}:{trend:DashboardResult['trend']}) {
  if(trend===null)return <p role="status">추이를 불러올 수 없습니다. 저장된 원본 지표를 표시합니다.</p>
  if(!trend.length)return <p>이 기간의 시간별 기록이 없습니다.</p>
  return <section aria-label="시간별 추이" style={{maxHeight:200,overflow:'auto',marginBottom:16}}>
    <h3>시간별 추이 (UTC)</h3>
    {trend.map(row=><p key={row.hour}>{new Date(row.hour).toISOString().slice(0,16).replace('T',' ')} · 호출 {row.calls}건 · {amount(row.tokens,'토큰')}</p>)}
  </section>
}

export function Dashboard({project,runs,close}:{project:string;runs:Run[];close:()=>void}) {
  const [start,setStart]=useState(()=>date(Date.now()-6*day))
  const [end,setEnd]=useState(()=>date(Date.now()))
  const [tab,setTab]=useState<Tab>('개요')
  const [data,setData]=useState<DashboardResult>()
  const [failed,setFailed]=useState(false)
  const [archives,setArchives]=useState<DashboardResult['archives']>([])
  const [archiveId,setArchiveId]=useState('')
  const [refresh,reload]=useState(0)
  const [address,setAddress]=useState<string|null>()
  const [draft,setDraft]=useState('')
  const [saving,setSaving]=useState(false)
  const [notice,setNotice]=useState('')
  const port=/^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(draft)?.[1]
  const valid=!!port && Number(port)<=65535
  useEffect(()=>{
    let active=true
    if(!project)return
    void window.moon.trendAddress(project).then(value=>{
      if(active){setAddress(value);setDraft(value??'')}
    }).catch(()=>{if(active)setNotice('주소를 불러오지 못했습니다. 대시보드를 다시 열어 주세요.')})
    return ()=>{active=false}
  },[project])
  async function configure(next:string|null){
    if(archiveId || saving || address===undefined || (next!==null && !valid))return
    setSaving(true)
    setNotice('')
    try{
      const saved=await window.moon.setTrendAddress(project,next)
      setDraft(saved??'')
      if(saved===address){setNotice('주소 변경을 취소했습니다.');return}
      setData(undefined)
      setAddress(saved)
      setNotice(saved?'주소를 저장했습니다.':'연결을 해제했습니다.')
      reload(n=>n+1)
    }catch{setNotice('주소를 저장하지 못했습니다. 기존 설정을 확인하세요.')}
    finally{setSaving(false)}
  }
  const from=Date.parse(start), to=Date.parse(end)+day
  useEffect(()=>{
    let active=true
    setFailed(false)
    setData(undefined)
    if(from<to)void window.moon.dashboard({project,from,to,...((archiveId||!project)?{archiveId}:{})}).then(result=>{
      if(!active)return
      const period=result.period
      if(period.project!==project || period.from!==from || period.to!==to || (period.archiveId??'')!==archiveId){
        setFailed(true)
        return
      }
      setArchives(result.archives)
      setData(result)
    }).catch(()=>{if(active)setFailed(true)})
    return ()=>{active=false}
  },[project,from,to,refresh,archiveId])
  const archive = archives.find(item=>item.id===archiveId)
  return <main aria-label="대시보드" style={{gridColumn:project?'2 / -1':'1 / -1'}}>
    <header><strong>{archive ? archive.name + ' · 보존 통계' : project || '보존 통계'} · 대시보드</strong><button aria-label="대시보드 닫기" onClick={close}><X/></button></header>
    <div className="scroll" style={{padding:20}}>
      <div className="row" style={{flexWrap:'wrap'}}>
        {(archives.length>0 || archiveId) && <label>통계 대상
          <select aria-label="통계 대상" value={archiveId} disabled={saving} onChange={e=>{
            setData(undefined)
            setTab('개요')
            setArchiveId(e.target.value)
          }}>
            <option value="">{project?'현재 프로젝트 · '+project:'보존 통계를 선택하세요'}</option>
            <optgroup label="보존 통계">
              {archives.map(item=><option key={item.id} value={item.id}>
                {item.name} · {item.legacy?'귀속 미확인':'보존'} · {item.id}
              </option>)}
              {archiveId && !archives.some(item=>item.id===archiveId) &&
                <option value={archiveId} disabled>목록에서 사라진 기록 · {archiveId}</option>}
            </optgroup>
          </select>
        </label>}
        <label>시작일 (UTC)<input type="date" value={start} onChange={e=>setStart(e.target.value)}/></label>
        <label>종료일 (UTC)<input type="date" value={end} onChange={e=>setEnd(e.target.value)}/></label>
        <button onClick={()=>reload(n=>n+1)}>새로고침</button>
      </div>
      {!project && !archiveId ? <p role="status">{!(from<to)?'시작일과 종료일을 확인하세요.':failed?'통계를 불러오지 못했습니다.':!data?'불러오는 중…':archives.length?'조회할 보존 통계를 선택하세요.':'보존된 통계가 없습니다.'}</p> : <>
      {archiveId ? <p>보존 통계는 저장된 호출 기록만 표시합니다. 시간별 추이와 의사결정은 현재 프로젝트에서 확인하세요.</p> :
      <details style={{marginTop:12}}>
        <summary>VictoriaMetrics 설정 · {address===undefined?'조회 중':address??'SQLite만 사용'}</summary>
        <p>직접 설치한 로컬 VictoriaMetrics의 주소를 입력하세요. 확인한 주소로 이 프로젝트의 지표만 전송합니다.</p>
        <form className="row" onSubmit={e=>{e.preventDefault();if(draft!==address)void configure(draft)}}>
          <input aria-label="VictoriaMetrics 주소" placeholder="http://127.0.0.1:포트" value={draft}
            disabled={saving||address===undefined} onChange={e=>{setDraft(e.target.value);setNotice('')}}/>
          <button className="primary" style={{flexShrink:0}} disabled={saving||!valid||address===undefined||draft===address}>주소 확인</button>
          {address && <button type="button" style={{flexShrink:0}} disabled={saving} onClick={()=>void configure(null)}>연결 해제</button>}
        </form>
        {draft && !valid && <p>http://127.0.0.1 또는 http://[::1] 뒤에 콜론과 포트 번호(1~65535)를 입력하세요.</p>}
      </details>}
      {!archiveId && notice && <p role="status">{notice}</p>}
      <div className="tabs" role="tablist" aria-label="대시보드 지표" style={{margin:'16px 0'}}>
        {tabs.map(name=><button role="tab" key={name} disabled={!!archiveId && name==='의사결정'} aria-selected={tab===name} aria-pressed={tab===name}
          style={{fontSize:14}} onClick={()=>setTab(name)}>{name}</button>)}
      </div>
      <section role="tabpanel" aria-label={tab}>
        {!(from<to)?<p role="alert">시작일과 종료일을 확인하세요.</p>:failed?<p role="alert">지표를 불러오지 못했습니다.</p>:
          data && (data.period.archiveId??'')===archiveId && data.period.from===from && data.period.to===to ?
          <>{!archiveId && address && tab==='개요' && <HourlyTrend trend={data.trend}/>}
          <Report key={tab} data={data} runs={archiveId?[]:runs} tab={tab} rank={()=>setTab('순위')}/></> : <p>불러오는 중…</p>}
      </section>
      </>}
    </div>
  </main>
}
