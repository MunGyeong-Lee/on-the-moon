import { useEffect, useRef, useState } from 'react'
import { Wallet } from 'lucide-react'
import type { BudgetAlert, BudgetLimit, BudgetSummary, Run } from '../shared'

const units = { tokens: '토큰', usd: 'API 예상 비용 (USD)', subscription: 'CLI 구독 사용량' }
const periods = { month: '월별', day: '일별', task: '작업별' }
type Props = { project: string; run?: Run }
const budget = window.moon.budget

function describe({limit, used, threshold}: BudgetAlert) {
  const label = [limit.project ?? '앱 전체', periods[limit.period], units[limit.unit]].join(' · ')
  if (used === null) return label + ' 미상 · 일시정지, 사용량을 확인해 주세요.'
  if (used >= limit.amount) return label + ' 한도 도달 · 다음 호출 차단'
  return threshold === null ? '' : label + ' ' + threshold + '% 도달'
}

export function Budget({project, run}: Props) {
  const [opened, setOpened] = useState(false)
  const [alert, setAlert] = useState<BudgetAlert>()
  useEffect(() => budget.onAlert(setAlert), [])
  const notice = alert && describe(alert)
  return <>
    <button onClick={() => setOpened(true)} aria-label="예산 설정" aria-haspopup="dialog">
      <Wallet/>예산 설정{notice && <small role="status">{notice}</small>}
    </button>
    {opened && <BudgetDialog key={JSON.stringify([project,run?.id])} project={project} run={run}
      alert={alert} close={() => { setOpened(false); setAlert(undefined) }}/>}
  </>
}

function BudgetDialog({project,run,alert,close}: Props & {alert?:BudgetAlert; close:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [limits,setLimits] = useState<BudgetLimit[]>()
  const [usage,setUsage] = useState<BudgetSummary[]>([])
  const [scope,setScope] = useState('project')
  const [period,setPeriod] = useState<BudgetLimit['period']>('month')
  const [message,setMessage] = useState('')
  const [busy,setBusy] = useState(false)
  const [revision,refresh] = useState(0)
  const owner = scope === 'app' ? null : project
  const taskId = period === 'task' ? run?.messageId ?? run?.id : undefined
  const matches = (row:BudgetLimit, unit:BudgetLimit['unit']) =>
    row.project === owner && row.period === period && row.unit === unit && row.runId === taskId
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let current = true
    budget.list().then(rows => { if(current) setLimits(rows) })
      .catch(() => { if(current) setMessage('예산 설정을 불러오지 못했습니다.') })
    return () => { current = false }
  }, [])
  useEffect(() => {
    let current = true
    budget.summary(project,run?.messageId ?? run?.id ?? '').then(rows => { if(current) setUsage(rows) })
      .catch(() => { if(current) { setUsage([]); setMessage('사용량을 조회하지 못했습니다.') } })
    return () => { current = false }
  }, [project,run,alert,revision])

  async function save(form: HTMLFormElement, unit: BudgetLimit['unit']) {
    const data = new FormData(form)
    const thresholds = String(data.get('thresholds')).split(',').map(Number)
    if (thresholds.some(n => !Number.isFinite(n) || n <= 0 || n > 100)) {
      setMessage('알림 기준은 0보다 크고 100 이하인 숫자를 쉼표로 구분해 입력하세요.')
      return
    }
    const limit = {project:owner, period, unit, ...(taskId ? {runId:taskId} : {}), enabled:data.has('enabled'), amount:Number(data.get('amount')), thresholds}
    setBusy(true)
    setMessage('')
    try {
      await budget.save(limit)
      setLimits(rows => [...(rows ?? []).filter(row => !matches(row,unit)),limit])
      setMessage(units[unit] + ' 한도를 저장했습니다.')
      refresh(n => n + 1)
    } catch {
      form.reset()
      setMessage('저장하지 못했습니다. 기존 한도를 유지합니다.')
    } finally { setBusy(false) }
  }

  async function resume(id:string) {
    setBusy(true)
    try {
      await budget.resume(id)
      setMessage('예산을 다시 검사하고 재개를 요청했습니다.')
    } catch {
      setMessage('재개할 수 없습니다. 사용량과 적용 한도, 작업 상태를 확인하세요.')
    } finally {
      refresh(n => n + 1)
      setBusy(false)
    }
  }

  return <dialog ref={dialog} aria-label="예산 설정" onCancel={close} style={{padding:24,maxHeight:'85vh',overflow:'auto'}}>
    <div className="row"><strong>예산 설정</strong><button className="push" onClick={close}>닫기</button></div>
    <p>일별 예산은 매일, 월별 예산은 매월 1일 UTC 00:00(한국 시간 09:00)에 갱신됩니다.</p>
    <p>한도는 기본적으로 꺼져 있습니다. Self Drive에도 적용되며 알림 기준과 관계없이 100%에 도달하면 다음 호출을 차단합니다.</p>
    {alert && <p role="alert">{describe(alert)}</p>}
    <div className="row">
      <label style={{flex:1}}>적용 범위<select disabled={busy} value={scope} onChange={e => {
        setScope(e.target.value)
        if(period === 'task') setPeriod('month')
        setMessage('')
      }}><option value="app">앱 전체</option><option value="project">프로젝트 · {project}</option></select></label>
      <label style={{flex:1}}>기간<select disabled={busy} value={period} onChange={e => {
        setPeriod(e.target.value as BudgetLimit['period'])
        setMessage('')
      }}>
        <option value="month">월별</option><option value="day">일별</option>
        {scope === 'project' && run && <option value="task">작업별</option>}
      </select></label>
    </div>
    <p role="status">{message}</p>
    {limits && (Object.keys(units) as BudgetLimit['unit'][]).map(unit => {
      const saved = limits.find(item => matches(item,unit))
      const row = usage.find(item => matches(item.limit,unit))
      return <form key={JSON.stringify([owner,period,unit,saved])} aria-label={units[unit]}
        style={{paddingBlock:12,borderTop:'1px solid #494962'}}
        onSubmit={event => { event.preventDefault(); void save(event.currentTarget,unit) }}>
        <div className="row">
          <strong>{units[unit]}</strong>
          <span>사용량 {row?.used ?? '미상'} / {saved?.enabled ? saved.amount : '한도 꺼짐'}</span>
        </div>
        {row?.reason === 'unknown' && <small>사용량 미상 · 일시정지, 사용량을 확인해 주세요.</small>}
        {row?.reason === 'limit' && <small>한도 도달 · 다음 호출 차단</small>}
        {row && row.alerts.length > 0 && <small>알림 기준 도달 · {row.alerts.filter(a => a.threshold !== null).map(a => a.threshold + '%').join(', ')}</small>}
        <div className="row">
          <label><input type="checkbox" name="enabled" style={{width:'auto'}} defaultChecked={saved?.enabled}/> 한도 켜기</label>
          <label>한도<input name="amount" type="number" min={unit === 'tokens' ? 1 : 0} step={unit === 'tokens' ? 1 : 'any'} required defaultValue={saved?.amount}/></label>
          <label>알림 기준 (%)<input name="thresholds" required defaultValue={(saved?.thresholds ?? [80,100]).join(', ')}/></label>
          <button className="primary" disabled={busy}>저장</button>
        </div>
      </form>
    })}
    {run && <section>
      <strong>선택한 작업 · {run.messageId && run.messageId!==run.id ? run.id : run.prompt.slice(0,60)}</strong>
      <p>활성 한도에 필요한 사용량이 미상이면 일시정지합니다. 사용량을 보정하거나 해당 한도를 끈 뒤 직접 재개하세요. 재개할 때 적용되는 모든 한도를 다시 검사합니다.</p>
      {run.status==='queued' && run.steps.some(step=>step.logs.some(log=>log.includes('일시정지')||log.includes('사용자 확인 필요'))) &&
        <button disabled={busy || !limits} onClick={() => void resume(run.id)}>예산 재검사 후 재개</button>}
    </section>}
  </dialog>
}

export function UnknownUsage({project,run}: Props & {run:Run}) {
  const [missing, setMissing] = useState<BudgetSummary[]>([])
  const [notice, setNotice] = useState('')
  const [revision, refresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const [opened,setOpened] = useState(false)
  const [labels,setLabels] = useState<string[]>([])
  useEffect(() => {
    let current = true
    budget.summary(project,run.messageId ?? run.id).then(rows => {
      if (current) setMissing(rows.filter(row => row.limit.enabled && row.unknownCalls?.length))
      if (current) setLabels(rows.filter(row => row.reason === 'unknown').map(({limit}) =>
        [limit.project ?? '앱 전체', periods[limit.period], units[limit.unit]].join(' · ')))
    }).catch(() => { if (current) setLabels(['예산 조회 실패']) })
    return () => { current = false }
  },[project,run.id,run.messageId,opened,revision])
  return <section aria-label="사용량 확인 요청">
    <h3>사용량 미상 · 사용자 확인 필요</h3>
    <p>실행 {run.id}</p>
    {labels.map(label => <p key={label}>{label}</p>)}
    {Object.entries(units).map(([key, label]) => {
      const unit = key as BudgetLimit['unit']
      const calls = new Set(missing.filter(row => row.limit.unit === unit).flatMap(row => row.unknownCalls ?? []))
      return [...calls].map(id => <form key={unit + id} aria-label={label + ' 보정'} onSubmit={async event => {
        event.preventDefault()
        const raw = new FormData(event.currentTarget).get('value')
        if (saving || typeof raw !== 'string' || !raw.trim()) return
        setSaving(true)
        try {
          await budget.correct(id, unit, Number(raw))
          setNotice('보정값을 저장했습니다. 예산 확인에서 직접 재개하세요.')
          refresh(n => n + 1)
        } catch { setNotice('보정값과 호출 기록을 확인하세요.') }
        finally { setSaving(false) }
      }}>
        <small style={{overflowWrap:'anywhere'}}>호출 {id}</small>
        <label>{label} 보정값<input required type="number" min="0" step={unit === 'tokens' ? 1 : 'any'} name="value"/></label>
        <button disabled={saving}>보정값 저장</button>
      </form>)
    })}
    {notice && <p role="status">{notice}</p>}
    <button onClick={() => setOpened(true)}>예산 확인</button>
    {opened && <BudgetDialog project={project} run={run} close={() => setOpened(false)}/>}
  </section>
}
