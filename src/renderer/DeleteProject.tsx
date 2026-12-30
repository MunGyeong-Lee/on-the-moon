import { useRef, useState } from 'react'

export function DeleteProject({project,sessionId,deleted}:{project:string;sessionId:string;deleted:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [scope,setScope] = useState<'metrics'|'all'>('metrics')
  const [busy,setBusy] = useState(false)
  const [failed,setFailed] = useState(false)

  async function remove() {
    if (busy) return
    setBusy(true)
    try {
      await window.moon.deleteProject({project,sessionId,scope})
    } catch {
      setBusy(false)
      setFailed(true)
      return
    }
    deleted()
  }
  return <>
    <button onClick={()=>{
      setScope('metrics')
      setFailed(false)
      dialog.current?.showModal()
    }}>프로젝트 삭제</button>
    <dialog ref={dialog} aria-labelledby="delete-title" style={{maxWidth:480,padding:24}}
      onCancel={event=>{if(busy) event.preventDefault()}}>
      <h2 id="delete-title" style={{overflowWrap:'anywhere'}}>‘{project}’ 프로젝트를 삭제할까요?</h2>
      <p>대화, 작업, 결정, 실행 이력과 프로젝트 설정이 삭제됩니다. 되돌릴 수 없습니다.</p>
      <p>소스 파일과 외부 VictoriaMetrics 데이터는 유지됩니다. 미반영 격리 변경이 있으면 삭제할 수 없습니다. 변경사항에서 먼저 반영 또는 폐기를 선택하세요.</p>
      <label>삭제 범위
        <select disabled={busy} value={scope} onChange={event=>setScope(event.target.value==='all'?'all':'metrics')}>
          <option value="metrics">로컬 통계만 유지</option>
          <option value="all">로컬 통계까지 모두 삭제</option>
        </select>
      </label>
      {failed && <p role="alert">프로젝트를 삭제하지 못했습니다. 실행 상태와 미반영 변경을 확인하세요.</p>}
      <div className="row" style={{marginTop:20,justifyContent:'flex-end'}}>
        <button disabled={busy} onClick={()=>dialog.current?.close()}>취소</button>
        <button disabled={busy} onClick={()=>void remove()}>{busy?'삭제 중…':scope==='all'?'전체 기록 삭제':'통계만 남기고 삭제'}</button>
      </div>
    </dialog>
  </>
}
