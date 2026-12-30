import type { InspectionResult, Model, ReviewConsent } from "../shared"
import { useEffect, useState } from 'react'

type Review = Awaited<ReturnType<typeof window.moon.orchestration.review>>
type Action = 'apply' | 'discard'
const actions = {apply:'반영',discard:'폐기'}

export function RunLimit() {
  const [value,setValue]=useState('')
  const [busy,setBusy]=useState(true)
  const [message,setMessage]=useState('')
  useEffect(()=>{
    let current=true
    window.moon.orchestration.limit().then(limit=>{
      if(current) setValue(String(limit))
    },()=>{
      if(current) setMessage('동시 실행 한도를 불러오지 못했습니다.')
    }).finally(()=>{if(current) setBusy(false)})
    return ()=>{current=false}
  },[])
  async function save() {
    const limit=Number(value)
    setBusy(true)
    setMessage('')
    try {
      await window.moon.orchestration.setLimit(limit)
      setMessage('동시 실행 한도 '+limit+'개 저장됨')
    } catch {
      setMessage('한도를 저장하지 못했습니다. 입력값을 확인하세요.')
    } finally { setBusy(false) }
  }
  return <form onSubmit={event=>{event.preventDefault();void save()}}>
    <label>동시 실행 수<input type="number" min={1} required disabled={busy} value={value}
      onChange={event=>{setValue(event.target.value);setMessage('')}}/></label>
    <button disabled={busy}>한도 저장</button>
    <p role="status">{message}</p>
  </form>
}

// Approval can unmount this tab. Keep pending requests separate from bounded verdicts.
const pending = new Map<string, Promise<string>>()
const verdicts = new Map<string, InspectionResult & { expected: string }>()

// Flow remounts this view when the selected project, run or status changes.
export function Changes({project,runId}:{project:string;runId:string}) {
  const task = JSON.stringify([project,runId])
  const [inspection,setInspection] = useState(() => pending.get(task))
  const [review,setReview]=useState<Review>()
  const [error,setError]=useState('')
  const [attempt,setAttempt]=useState(0)
  const [action,setAction]=useState<Action>()
  const [busy,setBusy]=useState(false)
  const [result,setResult]=useState('')
  useEffect(()=>{
    let current=true
    if (inspection) {
      void inspection.then(message => {
        if (!current) return
        setError(message)
        setInspection(undefined)
      })
      return () => { current=false }
    }
    window.moon.orchestration.review(project,runId).then(data=>{
      if(current) setReview(data)
    },()=>{
      if(current) setError('변경사항을 조회하지 못했습니다.')
    })
    return ()=>{current=false}
  },[project,runId,attempt,inspection])

  function inspect(selection: ReviewConsent) {
    if (!review || busy || pending.has(task)) return
    const expected = JSON.stringify(selection)
    verdicts.delete(task)
    const job = window.moon.orchestration.inspect(project,runId,review.revision,expected)
      .then(result => {
        verdicts.set(task,{...result,expected})
        if (verdicts.size > 50) verdicts.delete(verdicts.keys().next().value!)
        return ''
      }, (e:unknown) => '메인 검수 보류 · '+(e instanceof Error ? e.message : '검수 실패'))
      .finally(() => pending.delete(task))
    pending.set(task,job)
    setAction(undefined)
    setError('')
    setReview(undefined)
    setInspection(job)
  }
  async function edit(planned: boolean) {
    setBusy(true)
    setError('')
    setResult('')
    try {
      if (planned) await window.moon.orchestration.plan(project, runId)
      else await window.moon.orchestration.edit(project, runId)
      setResult('편집을 마쳤습니다. 실행 목록에서 새 하위 작업을 선택해 변경을 검토하세요.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '편집 요청에 실패했습니다.')
    } finally { setBusy(false) }
  }
  async function finish() {
    if(!review || !action || busy) return
    setBusy(true)
    setError('')
    try {
      await window.moon.orchestration.finish(project,runId,review.revision,action)
      setResult('변경사항을 '+actions[action]+'했습니다.')
      setReview(null)
    } catch(reason) {
      setError(actions[action]+' 실패 · '+(reason instanceof Error ? reason.message : '변경사항을 다시 확인하세요.'))
    } finally {
      setAction(undefined)
      setBusy(false)
    }
  }
  if (inspection) return <p role="status">검수 요청 중 · 실행 승인이 필요하면 결정사항을 확인하세요.</p>
  return <div style={{overflowWrap:'anywhere'}}>
    {error && <p role="alert">{error}</p>}
    {review===undefined && !error ? <p role="status">변경사항 조회 중…</p> :
      <button disabled={busy} onClick={()=>{
        setReview(undefined)
        setError('')
        setResult('')
        setAction(undefined)
        setAttempt(n=>n+1)
      }}>다시 조회</button>}
    {review===null && !result && <>
      <button disabled={busy} onClick={()=>void edit(false)}>원본 요청으로 격리 편집</button>
      <button disabled={busy} onClick={()=>void edit(true)}>작업 계획 요청</button>
      <p>계획 생성도 원 요청의 예산에 포함됩니다. Self Drive가 꺼져 있으면 결정사항에서 계획을 먼저 확인하세요. 실행 승인은 별도입니다.</p>
      <p>모든 선행 작업이 성공하면 원본 기준의 새 격리 폴더에서 시작합니다. 선행 변경과 출력은 전달하지 않으므로 합류 성공만으로 통합을 검증할 수 없습니다.</p>
    </>}
    {review===null && <p role="status">{result || '변경된 파일이 없습니다.'}</p>}
    {review && <>
      <MainReview key={review.revision} project={project} disabled={busy} inspect={inspect} verdict={verdicts.get(task)} revision={review.revision}/>
      {review.conflicts.map(({path,lineOverlap,runId},index)=>
        <p key={index}>충돌 후보 · {lineOverlap?'수정 줄 겹침':'같은 파일'} · {path} · 작업 {runId}</p>)}
      {review.changes.map(({path,diff})=><details key={path} open>
        <summary>{path}</summary><pre>{diff}</pre>
      </details>)}
      {action ? <>
        <p>{review.changes.length}개 파일의 변경을 {action==='apply'?'원본 작업 폴더에 반영':'영구 폐기'}하시겠습니까?</p>
        <button disabled={busy} onClick={()=>setAction(undefined)}>취소</button>
        <button disabled={busy} onClick={finish}>{actions[action]} 확인</button>
      </> : <>
        <button onClick={()=>setAction('apply')}>반영</button>
        <button onClick={()=>setAction('discard')}>폐기</button>
      </>}
    </>}
  </div>
}

function MainReview({project,revision,verdict,disabled,inspect}:{
  project:string
  revision:string
  verdict?:InspectionResult & { expected:string }
  disabled:boolean
  inspect:(selection:ReviewConsent)=>void
}) {
  const [models,setModels]=useState<Model[]>([])
  const [saved,setSaved]=useState<ReviewConsent|null>(null)
  const [modelId,setModelId]=useState('')
  const [scope,setScope]=useState('')
  const [busy,setBusy]=useState(true)
  const [status,setStatus]=useState('메인 검수 보류')
  useEffect(()=>{
    let live=true
    Promise.all([window.moon.listModels(),window.moon.workspace.getReviewConsent(project)]).then(([items,value])=>{
      if(!live)return
      setModels(items)
      if(value && items.some(m=>m.id===value.modelId && m.model===value.model && m.provider===value.provider)){
        setSaved(value)
        setModelId(value.modelId)
        setScope(value.scope)
        if(verdict?.revision===revision && verdict.expected===JSON.stringify(value)){
          setStatus(!verdict.passed ? '검수 미통과 · 변경을 확인하세요.' :
            value.scope==='paths' ? '파일 목록만 검수 통과 · 코드 내용은 미검수' : '변경 diff 검수 통과')
        }
      }
      setBusy(false)
    },()=>{if(live)setStatus('메인 검수 보류 · 설정 조회 실패')})
    return ()=>{live=false}
  },[project,revision,verdict])
  const model=models.find(m=>m.id===modelId)
  const confirmed=saved && saved.modelId===modelId && saved.scope===scope
  async function submit(){
    if(!model || (scope!=='paths' && scope!=='diff'))return
    setBusy(true)
    try{
      if(!confirmed){
        setSaved(await window.moon.workspace.confirmReview(project,{modelId,provider:model.provider,model:model.model,scope}))
        setStatus('검수 설정 저장됨 · 아직 전송하지 않았습니다.')
      }else{
        inspect(saved)
      }
    }catch(e){setStatus('메인 검수 보류 · '+(e instanceof Error?e.message:'설정을 확인하세요.'))}
    finally{setBusy(false)}
  }
  return <fieldset disabled={busy || disabled}>
    <legend>메인 검수</legend>
    <p>검증 명령을 꺼도 검수는 필요합니다. 명시적으로 실패하면 같은 격리 폴더에서 최대 두 번 재작업하고 다시 검수합니다. 추가 호출 비용이 발생할 수 있습니다. 검수가 끝나면 변경사항을 다시 불러옵니다. 이 프로젝트에 설정을 저장하고 검수를 요청하면 선택한 자료가 전송되며 비용이 발생할 수 있습니다.</p>
    <label>검수 모델<select aria-label="검수 모델" value={modelId} onChange={e=>{setModelId(e.target.value);setStatus('메인 검수 보류')}}>
      <option value="">선택</option>
      {models.map(m=><option key={m.id} value={m.id}>{m.provider} · {m.model}</option>)}
    </select></label>
    <label>전송 범위<select aria-label="전송 범위" value={scope} onChange={e=>{setScope(e.target.value);setStatus('메인 검수 보류')}}>
      <option value="">선택</option><option value="paths">파일 목록만</option><option value="diff">파일 경로와 변경 diff</option>
    </select></label>
    <button disabled={!model || !scope} onClick={()=>void submit()}>{confirmed?'메인 검수 요청':'검수 설정 확인 및 저장'}</button>
    {!confirmed && <button onClick={()=>{setModelId(saved?.modelId??'');setScope(saved?.scope??'');setStatus('메인 검수 보류')}}>설정 취소</button>}
    <p role="status">{status}</p>
  </fieldset>
}
