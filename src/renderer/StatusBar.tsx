import { Clock3, Radio } from 'lucide-react'
import type { Run } from '../shared'


function total(values:(number|null|undefined)[],unit:string) {
  const provided=values.filter((value):value is number=>value!=null && Number.isFinite(value) && value>=0)
  if(!provided.length)return '미제공'
  const amount=provided.reduce((sum,value)=>sum+value,0)
  return amount.toLocaleString('ko-KR',{maximumFractionDigits:12})+' '+unit+(provided.length<values.length?' (일부)':'')
}

export function StatusBar({runs}:{runs:Run[]}) {
  const context=runs.at(-1)?.contextPercent
  const tokens=runs.map(run=>{
    const counts=run.steps.flatMap(step=>step.tokens==null?[]:[step.tokens])
    return counts.length?counts.reduce((sum,count)=>sum+count,0):null
  })
  const tokenTotal=total(tokens,'토큰')
  return <footer role="status" aria-label="현재 세션 상태" aria-atomic="true">
    <span><Radio aria-hidden/>실행 {runs.filter(run=>run.status==='running').length}건</span>
    <span><Clock3 aria-hidden/>대기 {runs.filter(run=>run.status==='queued').length}건</span>
    <span className="push">컨텍스트 {context==null || !Number.isFinite(context) || context<0?'미제공':context+'%'}</span>
    <span>{tokenTotal==='미제공'?'토큰 미제공':tokenTotal}</span>
    <span>예상 비용 {total(runs.map(run=>run.estimatedCostUsd),'USD')}</span>
  </footer>
}
