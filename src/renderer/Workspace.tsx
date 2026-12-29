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
  </section>
}
