import { useEffect, useState, type ComponentType } from 'react'
import type { Run, Status, Step } from '../shared'

function elapsed(step:Step,now:number) {
  const end=step.endedAt??(step.status==='running'?now:null)
  if(step.startedAt==null || end==null || end<step.startedAt)return '미제공'
  const ms=end-step.startedAt
  return ms<1000?ms+'ms':(ms/1000).toFixed(1)+'초'
}

export function RunDetails({run,Badge,siblings,approvals,pick}:{siblings:Run[];approvals:Set<string>;pick:(id:string)=>void;run:Run; Badge:ComponentType<{status:Status}>}) {
  const [now,setNow]=useState(Date.now)
  const running=run.steps.some(step=>step.status==='running' && step.startedAt!=null && step.endedAt==null)
  useEffect(()=>{
    if(!running)return
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),500)
    return ()=>clearInterval(timer)
  },[running])

  return <>
    {siblings.length>0 && <section aria-label="하위 작업 관계">
      <h3>하위 작업 {siblings.length}건</h3>
      <small>선행 작업의 성공만 확인합니다. 변경은 각 격리 폴더에 따로 남습니다.</small>
      {siblings.map(child=><article key={child.id} data-run={child.id}>
        <button onClick={()=>pick(child.id)} aria-pressed={child.id===run.id}>
          작업 {child.id.slice(0,8)} · {approvals.has(child.id)?'승인 대기':<Badge status={child.status}/>}
        </button>
        {child.steps.map(step=><div key={step.id} data-step={step.id}>
          {step.dependsOn.length>1?'합류':step.dependsOn.length?'선행':'시작'}
          {step.dependsOn.map(id=>{
            const parent=siblings.find(item=>item.steps.some(s=>s.id===id))
            return <button key={id} title={id} data-parent={id} disabled={!parent}
              onClick={()=>parent && pick(parent.id)}>{parent?.id.slice(0,8)??id}
              {parent && <Badge status={parent.status}/>}</button>
          })}
        </div>)}
      </article>)}
    </section>}
    <p className="runPrompt">{run.prompt}</p>
    <p className="runPrompt" aria-label="응답">{run.response||(['queued','running'].includes(run.status)?'응답을 기다리고 있습니다…':'응답이 없습니다.')}</p>
    {!run.steps.length && <small>기록된 단계가 없습니다.</small>}
    {run.steps.map((step,index)=>{
      const stopped=step.status==='failed'||step.status==='cancelled'
      const lastLog=stopped?step.logs.at(-1):null
      const parents=step.dependsOn.map(id=>run.steps.find(item=>item.id===id)?.name??id)
      const connected=index>0 && step.dependsOn.includes(run.steps[index-1].id)
      return <details key={step.id} className={connected?'connected':''}>
        <summary>
          <span className="row"><strong>{step.name}</strong><Badge status={step.status}/></span>
          {!!parents.length && <small>선행 · {parents.join(', ')}</small>}
          <small>{step.tokens==null?'토큰 미제공':step.tokens.toLocaleString()+' 토큰'} · 소요 {elapsed(step,now)}</small>
          {lastLog && <small className={'lastLog '+step.status}>{lastLog}</small>}
          <span className="link">상세 로그 <span aria-hidden>({step.logs.length})</span></span>
        </summary>
        <pre tabIndex={0} aria-label={step.name+' 상세 로그'}>{step.logs.join('\n')||'기록된 로그가 없습니다.'}</pre>
      </details>
    })}
  </>
}
