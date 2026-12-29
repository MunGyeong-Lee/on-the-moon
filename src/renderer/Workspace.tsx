import { useEffect, useState } from 'react'

export function Workspace({ project }: { project: string }) {
  const [folder, setFolder] = useState<string | null>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    window.moon.workspace.get(project).then(path => {
      if (active) setFolder(path)
    }).catch(() => {
      if (active) setError('작업 폴더를 불러오지 못했습니다.')
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => { active = false }
  }, [project])

  async function updateFolder() {
    setBusy(true)
    setError('')
    try {
      const selected = await window.moon.workspace.choose(project)
      if (selected !== null) setFolder(selected)
      else if (folder === undefined) setFolder(await window.moon.workspace.get(project))
    } catch {
      setError('작업 폴더를 확인할 수 없습니다. 다시 시도하세요.')
    } finally {
      setBusy(false)
    }
  }

  return <section aria-label="작업 폴더" aria-busy={busy}>
    <div className="sectionTitle">작업 폴더</div>
    <div aria-live="polite" style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>
      {folder === undefined ? (busy ? '불러오는 중…' : '') : folder ?? '미지정'}
    </div>
    {error && <div role="alert">{error}</div>}
    <button type="button" disabled={busy} onClick={updateFolder}>
      {folder ? '폴더 변경' : '폴더 선택'}
    </button>
    <div><small>폴더를 지정해도 실행 권한은 별도로 승인해야 합니다.</small></div>
    {folder && <Verification key={folder} project={project}/>}
  </section>
}

function Verification({project}:{project:string}) {
  const [enabled,setEnabled]=useState(false)
  const [file,setFile]=useState('')
  const [args,setArgs]=useState('[]')
  const [busy,setBusy]=useState(true)
  const [message,setMessage]=useState('')
  useEffect(()=>{
    let active=true
    window.moon.workspace.getVerification(project).then(value=>{
      if(active && value) {
        setEnabled(value.enabled)
        setFile(value.file)
        setArgs(JSON.stringify(value.args))
      }
    }).catch(()=>{if(active)setMessage('검증 설정을 읽지 못했습니다.')})
      .finally(()=>{if(active)setBusy(false)})
    return ()=>{active=false}
  },[project])
  async function save() {
    setBusy(true)
    try {
      await window.moon.workspace.saveVerification(project,{enabled,file,args:JSON.parse(args)})
      setMessage(enabled?'검증 명령을 저장했습니다.':'검증을 껐습니다.')
    } catch {setMessage('실행 파일 경로와 인자 배열을 확인하세요.')}
    finally {setBusy(false)}
  }
  return <details onChange={()=>setMessage('')}>
    <summary>검증 명령</summary>
    <fieldset disabled={busy}>
      <label><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/>편집 후 검증</label>
      <label>실행 파일<input value={file} placeholder="/bin/test" onChange={e=>setFile(e.target.value)}/></label>
      <label>인자 배열<input value={args} onChange={e=>setArgs(e.target.value)}/></label>
      <small>/bin 또는 /usr/bin의 명령 하나만 읽기 전용으로 실행합니다. 인자는 ["-f","README.md"]처럼 입력하세요. 비밀값은 넣지 마세요.</small>
      <button type="button" onClick={()=>void save()}>검증 설정 저장</button>
    </fieldset>
    <p role="status">{message}</p>
  </details>
}
