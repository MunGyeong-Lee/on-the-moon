import { useEffect, useRef, useState } from 'react'
import { Plus, X, Trash2, PlugZap } from 'lucide-react'
import { defaultTimeoutSeconds, supportedEfforts } from '../main/modules/model/domain/settings'
import type { Model, Provider } from '../shared'

export const providers = {openai:'Codex', anthropic:'Claude Code', gemini:'Gemini CLI'}
export const label = (m:Model) => [providers[m.provider],m.model].join(' · ')

export function Models({models,current,close,select}:{models:Model[],current:string,close:()=>void,select:(id:string)=>void}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [id,edit] = useState(current)
  const model = models.find(m=>m.id===id)
  const [busy,setBusy] = useState(false)
  const [notice,setNotice] = useState('')
  const [failure,setFailure] = useState(false)
  const [confirmation,setConfirmation] = useState<'delete'|'generate'|null>(null)
  const [provider,setProvider] = useState<Provider>(model?.provider ?? 'openai')
  const mode = 'cli' as const
  const [name,setName] = useState(model?.model ?? '')
  const target = {provider, mode, model:name.trim()}
  useEffect(()=>{dialog.current?.showModal()},[])
  function choose(m?:Model) {
    setName(m?.model??'')
    edit(m?.id??'')
    setProvider(m?.provider??'openai')
    setConfirmation(null)
    setNotice('')
  }
  async function perform(action:()=>Promise<string>) {
    setConfirmation(null)
    setBusy(true)
    setNotice('')
    setFailure(false)
    try { setNotice(await action()) }
    catch(e) {
      setFailure(true)
      setNotice(e instanceof Error ? e.message : '요청을 처리하지 못했습니다.')
    } finally {setBusy(false)}
  }
  return <dialog ref={dialog} onCancel={e=>busy?e.preventDefault():close()} aria-label="모델 설정">
    <header><h2>모델 설정</h2><button disabled={busy} onClick={close} aria-label="닫기"><X/></button></header>
    <div className="settings">
      <nav><button disabled={busy} onClick={()=>choose()} className={!model?'active':''}><Plus/>모델 추가</button>
      {models.map(m=><button key={m.id} disabled={busy} className={m.id===id?'active':''} onClick={()=>choose(m)}>
        <span>{m.model}<small>{providers[m.provider]}</small></span>
      </button>)}</nav>
      <form key={id} onChange={()=>{setNotice('');setConfirmation(null)}} onSubmit={e=>{
        e.preventDefault()
        const form=e.currentTarget
        const data=new FormData(form)
        void perform(async()=>{
          const saved=await window.moon.saveModel({
            ...(model && {id:model.id}),provider,mode,model:String(data.get('model')).trim(),
            temperature:model?.temperature??0.7,maxTokens:model?.maxTokens??2048,
            timeoutSeconds:Number(data.get('timeoutSeconds')),
          })
          choose(saved)
          select(saved.id)
          return '저장한 모델을 대화에 적용했습니다.'
        })
      }}>
        <fieldset disabled={busy}>
          <label>공급자<select value={provider} onChange={e=>setProvider(e.target.value as Provider)}>
            {Object.entries(providers).map(([key,name])=><option key={key} value={key}>{name}</option>)}
          </select></label>
          <label>모델 ID<input name="model" required pattern=".*\S.*" value={name} onChange={e=>setName(e.target.value)} placeholder="공급자의 모델 이름"/></label>
          <p>Mac에 설치된 CLI의 로그인 정보와 생성 설정을 사용합니다. 일반 대화와 연결 점검은 읽기 전용입니다.</p>
          <small>추론 강도 · {supportedEfforts(target).map(level=>level==='default'?'기본값':level).join(', ')}</small>
          <label>호출 제한 시간(초)
            <input type="number" name="timeoutSeconds" required min="1" max="2147483" step="1" defaultValue={model?.timeoutSeconds??defaultTimeoutSeconds}/>
          </label>
          {model && <>
            <small>저장된 {label(model)} 설정으로 테스트합니다. 기본 연결 점검은 CLI 버전만 확인하며 로그인 상태는 확인하지 않습니다.
              {' '}응답은 생성하지 않습니다.</small>
            <div className="row">
              <button type="button" onClick={()=>perform(()=>window.moon.testModel(model.id))}><PlugZap/>기본 연결 점검</button>
              <button type="button" onClick={()=>{setNotice('');setConfirmation('generate')}}>실제 응답 테스트</button>
            </div>
            {confirmation==='generate' && <div role="alert">
              <p>테스트 응답을 생성하면 CLI 구독 사용량이 발생할 수 있습니다.</p>
              <div className="row">
                <button type="button" onClick={()=>setConfirmation(null)}>취소</button>
                <button type="button" onClick={()=>perform(async()=>'실제 응답 테스트 · '+await window.moon.testModel(model.id,true))}>응답 생성 실행</button>
              </div>
            </div>}
          </>}
          <div className="row">
            {model && <button type="button" aria-label="모델 삭제" className="danger" onClick={()=>setConfirmation('delete')}><Trash2/></button>}
            <button className="primary push">저장 및 적용</button>
          </div>
          {confirmation==='delete' && model && <div className="row">이 모델을 삭제할까요?
            <button type="button" onClick={()=>setConfirmation(null)}>취소</button>
            <button type="button" className="danger" onClick={()=>perform(async()=>{
              await window.moon.removeModel(model.id)
              choose()
              return '모델을 삭제했습니다.'
            })}>삭제</button></div>}
          <div role="status" className={failure?'danger':''}>{busy?'처리 중…':notice}</div>
        </fieldset>
      </form>
    </div>
  </dialog>
}
