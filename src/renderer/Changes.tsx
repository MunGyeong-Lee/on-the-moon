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

// Flow remounts this view when the selected project, run or status changes.
export function Changes({project,runId}:{project:string;runId:string}) {
  const [review,setReview]=useState<Review>()
  const [error,setError]=useState('')
  const [attempt,setAttempt]=useState(0)
  const [action,setAction]=useState<Action>()
  const [busy,setBusy]=useState(false)
  const [result,setResult]=useState('')
  useEffect(()=>{
    let current=true
    window.moon.orchestration.review(project,runId).then(data=>{
      if(current) setReview(data)
    },()=>{
      if(current) setError('변경사항을 조회하지 못했습니다.')
    })
    return ()=>{current=false}
  },[project,runId,attempt])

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
      <p>메인 검수 보류. 검증 명령 결과와 별도로 반영 전에 변경 내용을 직접 확인하세요.</p>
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
