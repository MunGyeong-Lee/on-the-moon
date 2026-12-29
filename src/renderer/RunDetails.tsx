import { useEffect, useState, type ComponentType } from 'react'
import type { Run, Status, Step } from '../shared'

function elapsed(step:Step,now:number) {
  const end=step.endedAt??(step.status==='running'?now:null)
  if(step.startedAt==null || end==null || end<step.startedAt)return '미제공'
  const ms=end-step.startedAt
  return ms<1000?ms+'ms':(ms/1000).toFixed(1)+'초'
}

export function RunDetails({run,Badge}:{run:Run; Badge:ComponentType<{status:Status}>}) {
  const [now,setNow]=useState(Date.now)
  const running=run.steps.some(step=>step.status==='running' && step.startedAt!=null && step.endedAt==null)
  useEffect(()=>{
    if(!running)return
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),500)
    return ()=>clearInterval(timer)
  },[running])

  return <>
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
