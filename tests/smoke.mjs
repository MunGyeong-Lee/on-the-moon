import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { execFileSync } from 'node:child_process'
import { createWorktree } from '../src/main/infrastructure/git/worktrees.ts'
import { createProjectRepository } from '../src/main/modules/project/repository/projectRepository.ts'
import { createConversationRepository } from '../src/main/modules/conversation/repository/conversationRepository.ts'
import { createMessageRepository } from '../src/main/modules/conversation/repository/messageRepository.ts'
import { DatabaseSync } from 'node:sqlite'
import { _electron as electron } from 'playwright-core'
import { appendFile, lstat, readdir, mkdir, mkdtemp, readFile, realpath, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const dir = await realpath(await mkdtemp(join(tmpdir(), 'moon-smoke-')))
const errors = []
let app, server
const sockets = new Set()
// Seed only explicitly designated first launches. Reopens must use the existing DB unchanged.
async function openLegacy(userData = dir, message) {
  await mkdir(userData,{recursive:true})
  const file=join(userData,'moon.sqlite')
  assert.ok(!existsSync(file))
  const db=new DatabaseSync(file)
  try {
    createProjectRepository(db).insertIfMissing('내 프로젝트',randomUUID(),randomUUID())
    createConversationRepository(db).insert('home','내 프로젝트')
    if(message)assert.ok(createMessageRepository(db).write(message))
  } finally { db.close() }
  return open(userData)
}

async function open(userData = dir) {
  app = await electron.launch({
    executablePath: process.env.MOON_EXECUTABLE || undefined,
    args: [...(process.env.MOON_EXECUTABLE ? [] : ['.']), '--user-data-dir=' + userData],
    env: { ...process.env, HOME: dir, OPENAI_API_KEY: 'sentinel', GEMINI_API_KEY: 'sentinel', ANTHROPIC_API_KEY: 'sentinel', PATH: dir + ':/usr/bin:/bin', ELECTRON_RENDERER_URL: '' }
  })
  const page = await app.firstWindow()
  await app.evaluate(() => {
    globalThis.fetch = async () => { throw new Error('Unexpected API call') }
  })
  page.setDefaultTimeout(6000)
  page.on('pageerror', error => errors.push(error.message))
  await page.waitForSelector('#root > *', { timeout: 8000 })
  return page
}
try {
  await mkdir(join(dir,'.gemini'))
  await writeFile(join(dir,'.gemini','oauth_creds.json'),'temporary-fixture')
  await writeFile(join(dir,'.gemini','settings.json'),'unrelated')
  // Keep the first call running until the UI has shown two distinct timer readings.
  const calls = command => readFile(join(dir, command + '.calls'), 'utf8')
  const token = randomUUID()
  const commands = ['codex', 'claude', 'gemini']
  let inspectionReply='PASS'
  let editCalls = 0
  const proposal = {tasks:['one','two'].map(id=>({id,prompt:'planned-'+id,dependsOn:[]}))}
  // Only the test runner touches the recording files, even during a held call.
  server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(15000, () => socket.destroy())
    let packet = ''
    socket.setEncoding('utf8')
    socket.on('data', function receive(chunk) {
      packet += chunk
      const fields = packet.split('\0')
      if (fields.length < 5) return
      socket.off('data', receive)
      const [secret, command, args, input] = fields
      if (secret !== token || !commands.includes(command)) return socket.destroy()
      async function respond() {
        if (args === 'workspace-write') {
          editCalls++
          return socket.end('recorded')
        }
        const base = join(dir, command)
        await appendFile(base + '.calls', args + '\n')
        if (args === '--version') return socket.end('mock-version\n')
        const reported = args.split(' ').includes('usage-reported')
        const zero = args.split(' ').includes('usage-zero')
        function reply(text) {
          if (command === 'codex') {
            assert.match(args, /^exec --json --ephemeral --skip-git-repo-check --sandbox read-only -m /)
            const usage = reported ? {input_tokens:7,cached_input_tokens:3,output_tokens:4}
              : zero ? {input_tokens:0,cached_input_tokens:0,output_tokens:0} : undefined
            return socket.end([
              {type:'turn.started'},
              {type:'item.completed',item:{id:'item_0',type:'agent_message',text}},
              {type:'turn.completed',usage}
            ].map(event=>JSON.stringify(event)).join('\n')+'\n')
          }
          if (command === 'claude') {
            assert.match(args, /^-p --output-format json --no-session-persistence --tools  --model /)
            const usage = reported ? {input_tokens:4,cache_read_input_tokens:3,cache_creation_input_tokens:2,output_tokens:4}
              : zero ? {input_tokens:0,output_tokens:0} : undefined
            return socket.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:text,usage}))
          }
          assert.match(args, /^--output-format json --approval-mode plan -m /)
          const model = args.match(/-m (\S+)/)[1]
          const stats = reported || zero ? {models:{[model]:{tokens:{total:reported ? 17 : 0}}}} : undefined
          return socket.end(JSON.stringify({response:text,stats}))
        }
        if (input.startsWith('요청을 실행하거나 파일을 변경하지 말고')) return reply(JSON.stringify(proposal))
        const context = input.startsWith('한 번의 응답으로') ? JSON.parse(input.split('\n').at(-1)) : null
        await writeFile(base + '.stdin', context?.prompt ?? input)
        if (input.startsWith('다음 자료만 읽고 검수하세요.')) return reply(typeof inspectionReply==='function' ? await inspectionReply(input) : inspectionReply)
        if (context?.prompt.includes('로그인 변경 ')) return reply(JSON.stringify({kind:'change',answer:'변경',targetId:context.tasks.find(t=>t.status==='review')?.id,prompt:context.prompt.split('로그인 변경 ').at(-1)}))
        if (context?.prompt.endsWith('세션 인증은 어떻게 동작해?')) return reply(JSON.stringify({kind:'answer',answer:'설명'}))
        if (context?.prompt.endsWith('로그인 화면을 세션 인증으로 구현해줘.')) return reply(JSON.stringify({kind:'create',answer:'구현 요청',prompt:'세션 인증 로그인'}))
        if (context?.prompt.endsWith('설계만 정하자. 구현은 나중에.')) return reply(JSON.stringify({kind:'design',answer:'설계 기록'}))
        if (context?.prompt.endsWith('방식을 정해 로그인 구현')) return reply(JSON.stringify({kind:'wait',answer:'방식 확인',prompt:'로그인 방식 미정'}))
        if (context?.prompt.endsWith('세션으로 하자')) return reply(JSON.stringify({kind:'resume',answer:'방식 확정',targetId:context.tasks.find(t=>t.status==='waiting')?.id,prompt:'세션으로 로그인'}))
        if (context?.prompt.endsWith('잘못된 구조')) return reply('{"kind":"create"}')
        if (existsSync(base + '.hold')) {
          for (let i = 0; i < 100 && !socket.destroyed && existsSync(base + '.hold'); i++) await delay(100)
        } else await delay(600)
        reply(command === 'claude' ? 'Claude mock' :
          command === 'codex' && args.includes('gpt-5.4') ? 'second-response\n' : 'mock-response\n')
      }
      respond().catch(error => {
        errors.push(error.message)
        socket.destroy()
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  for (const command of commands) await writeFile(join(dir, command), `#!/bin/bash
test -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY$GEMINI_API_KEY" || exit 11
if [ "$*" = "--version" ]; then test "$HOME" = /private/var/empty || exit 12; fi
if [ "${command}" = gemini ] && [ "$*" != "--version" ]; then
  test "$(/bin/cat "$HOME/.gemini/oauth_creds.json")" = temporary-fixture || exit 20
  if /bin/cat "$HOME/.gemini/settings.json" >/dev/null; then exit 21; fi
fi
if echo forbidden > "$0.forbidden"; then exit 13; fi
case "$*" in
  *workspace-write*)
    recorded=$(printf '%s\\0' '${token}' '${command}' workspace-write '' | /usr/bin/nc -n 127.0.0.1 ${server.address().port})
    test "$recorded" = recorded || exit 16
    test -f .git || exit 14
    if test -e reviewed.txt; then
      case "$(/bin/cat)" in
        기존*검수를*) echo reworked >> reviewed.txt; echo '{"type":"turn.completed","usage":{"input_tokens":17,"output_tokens":6}}'; exit 0 ;;
        *) exit 17 ;;
      esac
    fi
    /bin/cat > reviewed.txt || exit 15
    echo predecessor-output
    if [ "$(/bin/cat reviewed.txt)" = planned-failure ]; then exit 18; fi
    exit 0 ;;
esac
{
  printf '%s\\0' '${token}' '${command}' "$*"
  if [ "$*" != "--version" ]; then /bin/cat; fi
  printf '\\0'
} | /usr/bin/nc -n 127.0.0.1 ${server.address().port}
`, { mode: 0o700 })
  const originalCodex = await readFile(join(dir,'codex'))
  {
    const home=join(dir,'empty-start')
    const file=join(home,'moon.sqlite')
    let archiveId
    const name='내 프로젝트'
    async function expectEmpty(view){
      await view.getByLabel('프로젝트 이름',{exact:true}).waitFor()
      assert.deepEqual(await view.evaluate(()=>window.moon.listSessions()),[])
      const db=new DatabaseSync(file,{readOnly:true})
      try { assert.deepEqual(db.prepare('SELECT name FROM projects').all(),[]) }
      finally { db.close() }
    }
    let view=await open(home)
    await expectEmpty(view)
    const input=view.getByLabel('프로젝트 이름',{exact:true})
    await input.fill(name)
    await input.press('Enter')
    await view.locator('main textarea').waitFor()
    const sessions=await view.evaluate(()=>window.moon.listSessions())
    assert.equal(sessions.length,1)
    assert.equal(sessions[0].project,name)
    assert.notEqual(sessions[0].id,'home')
    await app.close()
    view=await open(home)
    await view.locator('main textarea').waitFor()
    assert.deepEqual(await view.evaluate(()=>window.moon.listSessions()),sessions)
    await app.close()

    const db=new DatabaseSync(file)
    try {
      db.prepare('INSERT INTO call_usage VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run('old-call',name,'old-run','fixture','openai',Date.now(),731,'api',1,null)
      archiveId=db.prepare('SELECT mainId FROM projects WHERE name=?').get(name).mainId
    } finally { db.close() }
    view=await open(home)
    await view.getByRole('button',{name:'프로젝트 삭제'}).click()
    await view.getByText('통계만 남기고 삭제',{exact:true}).click()
    await expectEmpty(view)
    await app.close()
    view=await open(home)
    await expectEmpty(view)
    await view.getByRole('button',{name:'보존 통계',exact:true}).click()
    const dashboard=view.getByRole('main',{name:'대시보드'})
    await dashboard.getByLabel('통계 대상').selectOption(archiveId)
    await dashboard.getByText('731 토큰',{exact:true}).waitFor()
    assert.equal(await dashboard.getByLabel('VictoriaMetrics 주소').count(),0)
    await dashboard.getByRole('button',{name:'대시보드 닫기'}).click()
    await expectEmpty(view)
    await view.getByLabel('프로젝트 이름',{exact:true}).fill(name)
    await view.getByRole('button',{name:'프로젝트 추가'}).click()
    await view.locator('main textarea').waitFor()
    const [fresh]=await view.evaluate(()=>window.moon.listSessions())
    assert.notEqual(fresh.id,sessions[0].id)
    await assert.rejects(view.evaluate(input=>window.moon.deleteProject(input),
      {project:name,sessionId:sessions[0].id,scope:'all'}))
    assert.equal((await view.evaluate(project=>window.moon.dashboard({project,from:0,to:Date.now()+1}),name)).totals.calls,0)
    await view.getByRole('button',{name:'프로젝트 삭제'}).click()
    await view.getByLabel('삭제 범위').selectOption('all')
    await view.getByText('전체 기록 삭제',{exact:true}).click()
    await expectEmpty(view)
    await app.close()
    view=await open(home)
    await expectEmpty(view)
    await app.close()
  }
  {
    // Deliver a delayed session response from the former workspace after explicit deletion.
    const home=join(dir,'retired-home')
    const view=await openLegacy(home)
    await view.locator('main textarea').waitFor()
    await app.evaluate(({ipcMain})=>{
      ipcMain.removeHandler('sessions:create')
      globalThis.previousSessionWaiting=new Promise(waiting=>{
        ipcMain.handle('sessions:create',()=>new Promise(resolve=>{
          globalThis.releasePreviousSession=()=>resolve({id:'home',project:'내 프로젝트'})
          waiting()
        }))
      })
    })
    await view.locator('button[aria-label="새 대화"]').click()
    await app.evaluate(()=>globalThis.previousSessionWaiting)
    await view.getByRole('button',{name:'프로젝트 삭제'}).click()
    await view.getByText('통계만 남기고 삭제',{exact:true}).click()
    await view.getByLabel('프로젝트 이름',{exact:true}).waitFor()
    await app.evaluate(()=>globalThis.releasePreviousSession())
    assert.deepEqual(await view.evaluate(()=>window.moon.listSessions()),[])
    await view.getByLabel('프로젝트 이름',{exact:true}).waitFor()
    assert.equal(await view.evaluate(()=>JSON.parse(localStorage.getItem('moon.workspace.v1')).state.current),'')
    await app.close()
    const reopened=await open(home)
    await reopened.getByLabel('프로젝트 이름',{exact:true}).waitFor()
    assert.deepEqual(await reopened.evaluate(()=>window.moon.listSessions()),[])
    await app.close()
  }
  {
    const home=join(dir,'probe-ui')
    const message={messageId:randomUUID(),sessionId:'home',project:'내 프로젝트',prompt:'기존 질문',response:'기존 답변'}
    const view=await openLegacy(home,message)
    await view.locator('main textarea').waitFor()
    assert.deepEqual(await view.evaluate(()=>window.moon.listSessions()),[{id:'home',project:'내 프로젝트'}])
    const existing=new DatabaseSync(join(home,'moon.sqlite'),{readOnly:true})
    try {
      assert.deepEqual({...existing.prepare('SELECT * FROM messages WHERE messageId=?').get(message.messageId)},message)
    } finally { existing.close() }
    await view.getByRole('button',{name:/모델 설정/}).first().click()
    const dialog=view.getByRole('dialog')
    for(const [provider,command] of [['openai','codex'],['anthropic','claude'],['gemini','gemini']]){
      const file=join(dir,command)
      const saved=await readFile(file)
      try {
        await dialog.getByText('모델 추가').click()
        await dialog.getByLabel('공급자').selectOption(provider)
        await dialog.getByLabel('모델 ID').fill('probe-'+command)
        await dialog.getByText('저장 및 적용').click()
        await dialog.getByText(/저장한 모델/).waitFor()
        const probe=dialog.getByRole('button',{name:'기본 연결 점검'})
        for(const code of [0,1]){
          await writeFile(file,'#!/bin/sh\n[ "$*" = "--version" ] || exit 23\nexit '+code+'\n')
          await probe.click()
          const result=code?'실행하지 못했습니다':'실행했습니다'
          await dialog.getByRole('status').filter({hasText:command+' CLI 버전 명령을 '+result}).waitFor()
        }
      } finally { await writeFile(file,saved) }
    }
    await app.close()
  }
  {
    const home = join(dir,'dashboard-fixture')
    let view = await openLegacy(home)
    const ids = [randomUUID(),randomUUID(),randomUUID()]
    const db = new DatabaseSync(join(dir,'dashboard-fixture','moon.sqlite'))
    try {
      const usage = db.prepare('INSERT INTO call_usage VALUES (?,?,?,?,?,?,?,?,?,?)')
      const detail = db.prepare('INSERT INTO call_details VALUES (?,?,?,?,?,?)')
      for (const [index,kind] of ['child','review','retry','compression','original'].entries()) {
        const id = 'usage-'+index
        const time = Date.UTC(2026,0,index<2?1:index<4?2:3)
        usage.run(id,'내 프로젝트',id,'fixture','openai',time,10*(index+1),'api',0.25,null)
        detail.run(id,'내 프로젝트','request-A',kind,100*(index+1),index%2?'failure':'success')
      }
      const archive = db.prepare('INSERT INTO metric_archives(call_id,archive_id,legacy) VALUES(?,?,0)')
      for (const [i,id] of ids.entries()) {
        const call='archived-'+i
        usage.run(call,i===2?'이전 프로젝트':'내 프로젝트',call,'fixture','openai',Date.UTC(2026,0,1),701+i,'api',1,null)
        archive.run(call,id)
      }
    } finally { db.close() }
    const period={project:'내 프로젝트',from:Date.UTC(2026,0,1),to:Date.UTC(2026,0,3)}
    async function verifyArchives(){
      const current=await view.evaluate(query=>window.moon.dashboard(query),period)
      assert.equal(current.totals.tokens,100)
      assert.deepEqual(current.archives.map(a=>a.id).sort(),[...ids].sort())
      for(const [i,archiveId] of ids.entries()){
        const query={...period,archiveId}
        const result=await view.evaluate(input=>window.moon.dashboard(input),query)
        assert.deepEqual(result.period,query)
        assert.equal(result.totals.tokens,701+i)
        assert.equal(result.trend,null)
      }
      await assert.rejects(view.evaluate(input=>window.moon.dashboard(input),{...period,archiveId:randomUUID()}))
    }
    await verifyArchives()
    await view.getByRole('button',{name:'대시보드',exact:true}).click()
    const initial=view.getByRole('main',{name:'대시보드'})
    await initial.getByLabel('시작일 (UTC)').fill('2026-01-01')
    await initial.getByLabel('종료일 (UTC)').fill('2026-01-02')
    await initial.getByLabel('통계 대상').selectOption(ids[0])
    await initial.getByText('701 토큰',{exact:true}).waitFor()
    await app.close()
    view=await open(home)
    await verifyArchives()
    await view.getByRole('button',{name:'대시보드',exact:true}).click()
    const dashboard = view.getByRole('main',{name:'대시보드'})
    const start = dashboard.getByLabel('시작일 (UTC)')
    const end = dashboard.getByLabel('종료일 (UTC)')
    await start.fill('2026-01-01')
    await end.fill('2026-01-02')
    const checkPeriod = async () => {
      assert.equal(await start.inputValue(),'2026-01-01')
      assert.equal(await end.inputValue(),'2026-01-02')
    }
    for (const name of ['토큰','비용','성능','에이전트','순위','의사결정','개요']) {
      await dashboard.getByRole('tab',{name,exact:true}).click()
      await dashboard.getByRole('tabpanel',{name,exact:true}).waitFor()
      await checkPeriod()
    }
    for (const value of ['250 ms','50 %','100 토큰','1 USD']) {
      await dashboard.getByText(value,{exact:true}).waitFor()
    }
    assert.equal(await dashboard.getByText(/추이를 불러올 수 없습니다/).count(),0)
    const target=dashboard.getByLabel('통계 대상')
    await dashboard.getByRole('tab',{name:'의사결정'}).click()
    for(const [i,id] of ids.entries()){
      await target.selectOption(id)
      await dashboard.getByText((701+i)+' 토큰',{exact:true}).waitFor()
      assert.ok(await dashboard.getByRole('tab',{name:'의사결정'}).isDisabled())
      assert.equal(await dashboard.locator('summary').count(),0)
      await checkPeriod()
    }
    await target.selectOption('')
    await dashboard.getByText('100 토큰',{exact:true}).waitFor()
    assert.ok(await dashboard.getByRole('tab',{name:'의사결정'}).isEnabled())
    await dashboard.locator('summary').filter({hasText:'SQLite만 사용'}).click()
    const address = dashboard.getByLabel('VictoriaMetrics 주소')
    const save = dashboard.getByRole('button',{name:'주소 확인'})
    const stored = () => view.evaluate(()=>window.moon.trendAddress('내 프로젝트'))
    assert.equal(await stored(),null)
    const snapshot = await view.evaluate(()=>window.moon.dashboard({
      project:'내 프로젝트',from:Date.UTC(2026,0,1),to:Date.UTC(2026,0,3)
    }))
    assert.equal(snapshot.trend,null)
    // Replace trend reads before saving any address. Keep native confirmation IPC and SQLite.
    await app.evaluate(({ipcMain,dialog},report)=>{
      globalThis.confirmedTargets=[]
      globalThis.responses=[0,1,0,1]
      dialog.showMessageBox=async (_win,options)=>{
        globalThis.confirmedTargets.push(options.detail)
        return {response:globalThis.responses.shift(),checkboxChecked:false}
      }
      ipcMain.removeHandler('metrics:dashboard')
      ipcMain.handle('metrics:dashboard',async (_event,period)=>{
        if(period.archiveId){
          await new Promise(resolve=>{globalThis.releaseArchive=resolve})
          return {...report,period,totals:{...report.totals,tokens:999}}
        }
        return {...report,period,trend:globalThis.testTrend??null}
      })
    },snapshot)
    const first='http://127.0.0.1:18428'
    const second='http://[::1]:18429'
    for(const invalid of ['http://localhost:8428','http://127.0.0.1','http://[::1]:65536','https://127.0.0.1:80']){
      await address.fill(invalid)
      assert.ok(await save.isDisabled())
    }
    async function configure(target,expected){
      await address.fill(target)
      await save.click()
      await dashboard.getByText(target===expected?'주소를 저장했습니다.':'주소 변경을 취소했습니다.',{exact:true}).waitFor()
      assert.equal(await stored(),expected)
      assert.equal(await address.inputValue(),expected??'')
    }
    await configure(first,null)
    await configure(first,first)
    await dashboard.getByText(/추이를 불러올 수 없습니다/).waitFor()
    await dashboard.getByText('100 토큰',{exact:true}).waitFor()
    await configure(second,first)
    await configure(second,second)
    const prompts=await app.evaluate(()=>globalThis.confirmedTargets)
    assert.deepEqual(prompts.map(text=>text.split('\n')[0]),[first,first,second,second])
    assert.ok(prompts.every(text=>text.includes('내 프로젝트')))
    await app.evaluate(()=>{globalThis.testTrend=[
      {hour:Date.UTC(2026,0,1),calls:1,tokens:0},
      {hour:Date.UTC(2026,0,1,1),calls:2,tokens:null}
    ]})
    await dashboard.getByRole('button',{name:'새로고침'}).click()
    await dashboard.getByText('2026-01-01 00:00 · 호출 1건 · 0 토큰').waitFor()
    await dashboard.getByText('2026-01-01 01:00 · 호출 2건 · 미제공').waitFor()
    await checkPeriod()
    await target.selectOption(ids[0])
    await dashboard.getByText('불러오는 중…').waitFor()
    assert.equal(await dashboard.getByRole('region',{name:'시간별 추이'}).count(),0)
    assert.equal(await address.count(),0)
    await target.selectOption('')
    await dashboard.getByText('100 토큰',{exact:true}).waitFor()
    await app.evaluate(()=>{globalThis.releaseArchive()})
    await view.evaluate(()=>window.moon.trendAddress('내 프로젝트'))
    await dashboard.getByText('2026-01-01 00:00 · 호출 1건 · 0 토큰').waitFor()
    assert.equal(await dashboard.getByText('999 토큰',{exact:true}).count(),0)
    await dashboard.locator('summary').click()
    await dashboard.getByRole('button',{name:'연결 해제'}).click()
    await dashboard.getByText('연결을 해제했습니다.').waitFor()
    assert.equal(await stored(),null)
    assert.equal(await dashboard.getByRole('region',{name:'시간별 추이'}).count(),0)
    assert.equal(await dashboard.getByText(/추이를 불러올 수 없습니다/).count(),0)
    await dashboard.getByRole('button',{name:'작업 토큰 순위 보기'}).click()
    await checkPeriod()
    await dashboard.getByRole('button',{name:'1위 · request-A · 100 토큰'}).click()
    await checkPeriod()
    for (const text of ['하위 작업 · 10 토큰','검수 · 20 토큰','재시도 · 30 토큰','압축 · 40 토큰']) {
      await dashboard.getByText(text).waitFor()
    }
    assert.equal(await dashboard.getByText(/usage-4/).count(),0)
    await dashboard.getByRole('button',{name:'← 순위로 돌아가기'}).click()
    await checkPeriod()
    await dashboard.getByRole('button',{name:'대시보드 닫기'}).click()
    await view.locator('main textarea').waitFor()
    await app.close()
  }
  {
    const home = join(dir,'session-sharing')
    const setup = await openLegacy(home)
    const sessions = await setup.evaluate(async () => [
      await window.moon.createSession('공유 검사'),
      await window.moon.createSession('공유 검사'),
      await window.moon.createSession('격리 검사')
    ])
    await app.close()
    const db = new DatabaseSync(join(home,'moon.sqlite'))
    try {
      const message = db.prepare('INSERT INTO messages(messageId,sessionId,project,prompt,response) VALUES(?,?,?,?,?)')
      const run = db.prepare('INSERT INTO runs(id,snapshot) VALUES(?,?)')
      const decision = db.prepare(`INSERT INTO decisions
        (id,sessionId,requestId,kind,status,title,reason,createdAt) VALUES (?,?,?,?,?,?,?,?)`)
      for (const [index,{id:sessionId,project}] of sessions.entries()) {
        const id = ['원본','이웃','외부'][index]
        message.run(id,sessionId,project,id+' 질문',id+' 답변')
        const row = {id,messageId:id,sessionId,project,modelId:'fixture',status:'completed',createdAt:index+1,steps:[]}
        if (index!==1) {
          row.registration = {id:id+'-task',sourceId:id,prompt:id+' 작업',status:'queued'}
          decision.run(id,sessionId,id,'decision','waiting',id+' 결정',id+' 비공개 사유',Date.now())
        }
        run.run(id,JSON.stringify(row))
      }
    } finally { db.close() }
    const view = await open(home)
    const side = view.locator('aside')
    const select = name => view.locator('nav.sidebar').getByRole('button',{name,exact:true}).click()
    const tab = name => side.getByRole('button',{name,exact:true}).click()
    async function inspect(session,status) {
      await select(session+' 질문')
      const chat = view.locator('main')
      await chat.getByText(session+' 답변',{exact:true}).waitFor()
      if (session!=='원본') assert.doesNotMatch(await chat.innerText(),/원본 질문|원본 답변/)
      const source = session==='외부'?'외부':'원본'
      const foreign = session==='외부'?/원본 작업|원본 결정/:/외부 작업|외부 결정/
      await tab('작업 큐')
      await side.getByText(source+' 작업 · 대기',{exact:true}).waitFor()
      assert.doesNotMatch(await side.innerText(),foreign)
      await tab('결정사항')
      const item = side.locator(session==='이웃'?'.decision.sharedDecision':'.decision:not(.sharedDecision)')
        .filter({hasText:source+' 결정'})
      await item.getByText('AI 결정 · '+status,{exact:true}).waitFor()
      assert.doesNotMatch(await side.innerText(),foreign)
      if (session==='이웃') {
        assert.doesNotMatch(await side.innerText(),/원본 비공개 사유|원본 질문|원본 답변/)
        assert.equal(await item.locator('button,input,textarea').count(),0)
      } else {
        await item.getByText(source+' 비공개 사유',{exact:true}).waitFor()
      }
      return item
    }
    await select('공유 검사')
    await inspect('이웃','응답 대기')
    const original = await inspect('원본','응답 대기')
    await original.getByRole('button',{name:'승인',exact:true}).click()
    await original.getByText('AI 결정 · 승인됨',{exact:true}).waitFor()
    await inspect('이웃','승인됨')
    await select('격리 검사')
    await inspect('외부','응답 대기')
    await app.close()
  }
  {
    const home = join(dir,'retention-fixture')
    const projects = ['취소 검사','실패 검사','통계 검사','전체 검사']
    const marker = 'SYNTH_AUTH_65_X7Q29'
    const initial = new Map()
    async function snapshot(folder) {
      const rows = []
      for (const name of (await readdir(folder,{recursive:true})).sort()) {
        const path = join(folder,name)
        rows.push([name,(await lstat(path)).isDirectory() ? null : await readFile(path)])
      }
      return rows
    }
    async function check(project) {
      assert.deepEqual(await snapshot(join(dir,project)),initial.get(project))
    }
    const setup = await openLegacy(home)
    const sessions = []
    for (const project of projects) {
      const folder = join(dir,project)
      await mkdir(folder)
      await writeFile(join(folder,'source.txt'),project)
      await mkdir(join(folder,'a','b'),{recursive:true})
      await writeFile(join(folder,'.hidden'),'hidden-'+project)
      await writeFile(join(folder,'a','b','.raw'),Buffer.from([0,255,128,13,10,0,1]))
      initial.set(project,await snapshot(folder))
      sessions.push(await setup.evaluate(name=>window.moon.createSession(name),project))
      await app.evaluate(({dialog},path)=>{
        dialog.showOpenDialog = async ()=>({canceled:false,filePaths:[path]})
      },folder)
      assert.equal(await setup.evaluate(name=>window.moon.workspace.choose(name),project),folder)
    }
    const target = '동명 재생성 검사'
    const original = await setup.evaluate(name=>window.moon.createSession(name),target)
    await setup.evaluate(rows=>{
      const key = 'moon.workspace.v1'
      const saved = JSON.parse(localStorage.getItem(key))
      for (const {id} of rows) {
        saved.state.owners['legacy-'+id] = id
        saved.state.sessionModels[id] = 'fixture'
      }
      localStorage.setItem(key,JSON.stringify(saved))
    },sessions)
    await app.close()
    const db = new DatabaseSync(join(home,'moon.sqlite'))
    try {
      db.exec(`CREATE TRIGGER fail_retention BEFORE DELETE ON sessions WHEN OLD.project='실패 검사'
        BEGIN SELECT RAISE(ABORT,'Bearer ${marker}'); END`)
      assert.throws(()=>db.exec("DELETE FROM sessions WHERE project='실패 검사'"),new RegExp(marker))

      const insert = db.prepare('INSERT INTO call_usage VALUES (?,?,?,?,?,?,?,?,?,?)')
      for (const [i,project] of projects.entries())
        insert.run('retention-'+i,project,'run-'+i,'fixture','openai',1000,10+i,'api',0.25,null)
    } finally { db.close() }
    const stale = await open(home)
    await stale.getByRole('button',{name:target,exact:true}).click()
    await stale.getByRole('button',{name:'프로젝트 삭제'}).click()
    const confirm = stale.getByRole('dialog',{name:/프로젝트를 삭제할까요/})
    await confirm.getByLabel('삭제 범위').selectOption('all')
    const request = {project:target,sessionId:original.id,scope:'all'}
    // Delay the refresh until the old confirmation reaches the real IPC handler.
    await app.evaluate(({BrowserWindow})=>{
      const contents = BrowserWindow.getAllWindows()[0].webContents
      const send = contents.send.bind(contents)
      contents.send = (channel,...args)=>{
        if (channel!=='moon:changed') send(channel,...args)
      }
      globalThis.refreshRetention = ()=>send('moon:changed')
    })
    await stale.evaluate(input=>window.moon.deleteProject(input),request)
    const replacement = await stale.evaluate(name=>window.moon.createSession(name),target)
    assert.notEqual(replacement.id,original.id)
    await confirm.getByText('전체 기록 삭제').click()
    await confirm.getByRole('alert').waitFor()
    await app.evaluate(()=>globalThis.refreshRetention())
    await confirm.waitFor({state:'hidden'})
    await assert.rejects(stale.evaluate(input=>window.moon.deleteProject(input),request))
    await assert.rejects(stale.evaluate(project=>window.moon.deleteProject({project,scope:'all'}),target))
    assert.ok((await stale.evaluate(()=>window.moon.listSessions())).some(row=>row.id===replacement.id))
    await app.close()
    const view = await open(home)
    const button = name=>view.getByRole('button',{name,exact:true})
    const modal = view.getByRole('dialog',{name:/프로젝트를 삭제할까요/})
    await button('내 프로젝트').click()
    assert.equal(await button('프로젝트 삭제').count(),1)
    const beforeSwitch = await view.evaluate(()=>window.moon.listSessions())
    await button(projects[0]).click()
    await button('프로젝트 삭제').click()
    await modal.getByLabel('삭제 범위').selectOption('all')
    // Native modal blocks pointer input, so dispatch the navigation event directly.
    await view.locator('button').filter({hasText:/^실패 검사$/}).evaluate(el=>
      el.dispatchEvent(new MouseEvent('click',{bubbles:true})))
    await modal.waitFor({state:'hidden'})
    await view.locator('main header').getByText(projects[1],{exact:true}).waitFor()
    assert.deepEqual(await view.evaluate(()=>window.moon.listSessions()),beforeSwitch)
    for (const project of projects.slice(0,2)) {
      await check(project)
      const {totals} = await view.evaluate(project=>window.moon.dashboard({project,from:0,to:2000}),project)
      assert.equal(totals.calls,1)
    }
    await button(target).click()
    await button('프로젝트 삭제').click()
    await modal.getByText('취소',{exact:true}).click()
    await button('프로젝트 삭제').click()
    await modal.getByLabel('삭제 범위').selectOption('all')
    // Simulate a session change while the native modal blocks pointer interaction.
    await view.locator('button[aria-label="새 대화"]').evaluate(el=>el.dispatchEvent(new MouseEvent('click',{bubbles:true})))
    await modal.waitFor({state:'hidden'})
    await button('프로젝트 삭제').click()
    assert.equal(await modal.getByLabel('삭제 범위').inputValue(),'metrics')
    await modal.getByLabel('삭제 범위').selectOption('all')
    await modal.getByText('전체 기록 삭제').click()
    await view.locator('main header').getByText('내 프로젝트',{exact:true}).waitFor()
    assert.ok(!(await view.evaluate(()=>window.moon.listSessions())).some(row=>row.project===target))
    for (const [i,project] of projects.entries()) {
      await check(project)
      await button(project).click()
      await button('프로젝트 삭제').click()
      await modal.getByText(/미반영 격리 변경/).waitFor()
      const range = modal.getByLabel('삭제 범위')
      assert.equal(await range.inputValue(),'metrics')
      if (i===0) {
        await range.selectOption('all')
        await modal.getByText('취소',{exact:true}).click()
      } else if (i===1) {
        await modal.getByText('통계만 남기고 삭제').click()
        await modal.getByRole('alert').waitFor()
        assert.ok(!(await view.locator('body').innerText()).includes(marker))
        await check(project)
        await modal.getByText('취소',{exact:true}).click()
      } else {
        if (i===3) await range.selectOption('all')
        await modal.getByText(i===3?'전체 기록 삭제':'통계만 남기고 삭제').click()
        await view.getByRole('region',{name:'작업 폴더'}).waitFor()
        await view.locator('main header').getByText('내 프로젝트',{exact:true}).waitFor()
        assert.equal(await button(project).count(),0)
        const saved = await view.evaluate(()=>JSON.parse(localStorage.getItem('moon.workspace.v1')).state)
        assert.equal(saved.current,'home')
        assert.equal(saved.owners['legacy-'+sessions[0].id],sessions[0].id)
        assert.equal(saved.sessionModels[sessions[0].id],'fixture')
        assert.ok(!saved.sessions.some(row=>row.project===project))
        assert.ok(!Object.values(saved.owners).includes(sessions[i].id))
        assert.ok(!Object.hasOwn(saved.sessionModels,sessions[i].id))
        await check(project)
        continue
      }
      await button(project).waitFor()
      await check(project)
    }
    await app.close()
    const reopened = await open(home)
    const remaining = await reopened.evaluate(()=>window.moon.listSessions())
    for (const [i,project] of projects.entries()) {
      assert.equal(remaining.some(row=>row.id===sessions[i].id),i<2)
      const totals = await reopened.evaluate(async project=>{
        const period={project,from:0,to:2000}
        const current=await window.moon.dashboard(period)
        const archive=current.archives.find(row=>row.name===project)
        if(!archive)return current.totals
        if(current.totals.calls)throw new Error('보존 통계 혼입')
        await window.moon.createSession(project)
        if((await window.moon.dashboard(period)).totals.calls)throw new Error('동명 통계 혼입')
        return (await window.moon.dashboard({...period,archiveId:archive.id})).totals
      },project)
      assert.equal(totals.calls,i===3?0:1)
      if (i!==3) assert.equal(totals.tokens,10+i)
      await check(project)
      assert.equal(await readFile(join(dir,project,'source.txt'),'utf8'),project)
    }
    await app.close()
  }
  const page = await openLegacy()
  const readLimit = view => view.evaluate(() => window.moon.orchestration.limit())
  assert.equal(await readLimit(page), 3)
  await page.evaluate(() => window.moon.orchestration.setLimit(2))
  assert.equal(await readLimit(page), 2)
  await assert.rejects(page.evaluate(() => window.moon.orchestration.setLimit(0)), /한도/)
  assert.equal(await readLimit(page), 2)
  await assert.rejects(page.evaluate(() => window.moon.orchestration.review('내 프로젝트', 'missing')), /작업을 찾을 수/)
  await assert.rejects(page.evaluate(() => window.moon.orchestration.review('내 프로젝트')), /작업 ID/)
  await assert.rejects(page.evaluate(() => window.moon.orchestration.finish('내 프로젝트', 'missing', 'rev', 'other')), /선택/)
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), dir)
  const firstFolder = await mkdtemp(join(dir, '첫 폴더-'))
  const changedFolder = await mkdtemp(join(dir, '변경 폴더-'))
  const otherFolder = await mkdtemp(join(dir, '다른 폴더-'))
  const workspace = view => view.getByRole('region', { name: '작업 폴더' })
  const expectFolder = async (view, path) => {
    const panel = view.locator('section[aria-label="작업 폴더"][aria-busy="false"]')
    await panel.getByText(path, { exact: true }).waitFor()
    assert.equal(await panel.getByRole('alert').count(), 0)
  }
  await app.evaluate(({ dialog }, paths) => {
    globalThis.folderDialogs = { picks: [], confirmations: [] }
    dialog.showOpenDialog = async options => {
      globalThis.folderDialogs.picks.push(options.properties)
      const path = paths.shift()
      return { canceled: !path, filePaths: path ? [path] : [] }
    }
    dialog.showMessageBox = async options => {
      const count = globalThis.folderDialogs.confirmations.push(options.detail)
      return { response: options.buttons.indexOf(count === 1 ? '취소' : '변경') }
    }
  }, [null, firstFolder, changedFolder, changedFolder, otherFolder])
  const chooseFolder = async (action, expected) => {
    await workspace(page).getByRole('button', { name: action }).click()
    await expectFolder(page, expected)
  }
  await expectFolder(page, '미지정')
  await chooseFolder('폴더 선택', '미지정')
  await chooseFolder('폴더 선택', firstFolder)
  await workspace(page).getByText('검증 명령',{exact:true}).click()
  await workspace(page).getByLabel('편집 후 검증').check()
  await workspace(page).getByLabel('실행 파일').fill('/bin/test')
  await workspace(page).getByLabel('인자 배열').fill('["-f","reviewed.txt"]')
  await workspace(page).getByText('검증 설정 저장').click()
  await workspace(page).getByText('검증 명령을 저장했습니다.').waitFor({timeout:5000})
  await chooseFolder('폴더 변경', firstFolder)
  assert.deepEqual(await page.evaluate(()=>window.moon.workspace.getVerification('내 프로젝트')),
    {enabled:true,file:'/bin/test',args:['-f','reviewed.txt']})
  assert.equal(await page.evaluate(() => window.moon.workspace.get('내 프로젝트')), firstFolder)
  await chooseFolder('폴더 변경', changedFolder)
  assert.equal(await page.evaluate(()=>window.moon.workspace.getVerification('내 프로젝트')),null)
  const model = await page.evaluate(() => window.moon.saveModel({
    provider: 'openai', mode: 'cli', model: 'mock-test', temperature: 0.5, maxTokens: 200
  }))
  assert.equal(model.timeoutSeconds, 120)
  await assert.rejects(page.evaluate(() => window.moon.startRun('', '기본값 없음')), /모델|연결/)
  assert.deepEqual(await page.evaluate(() => window.moon.listRuns()), [])
  assert.match(await page.evaluate(id => window.moon.testModel(id), model.id), /버전/)
  assert.equal(await readFile(join(dir, 'codex.calls'), 'utf8'), '--version\n')
  await writeFile(join(dir, 'codex.hold'), '')
  const id = await page.evaluate(id => window.moon.startRun(id, '테스트 요청'), model.id)
  await page.locator('footer').getByText('실행 1건').waitFor()
  const call = page.locator('aside summary').filter({ hasText: '모델 호출' }).first()
  await call.locator('.running').waitFor()
  const timer = call.locator('small').filter({ hasText: '소요' })
  await timer.filter({ hasText: /소요 [\d.]+(ms|초)/ }).waitFor()
  const initial = await timer.innerText()
  await timer.filter({ hasNotText: initial }).waitFor()
  assert.ok(await call.locator('.running').isVisible())
  await call.press('Enter')
  await page.keyboard.press('Tab')
  assert.ok(await page.locator('aside pre:focus').isVisible())
  const focusedOutline = locator => locator.evaluate(element => {
    const style = getComputedStyle(element)
    return element.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2
  })
  assert.ok(await focusedOutline(page.locator('aside pre:focus')))
  await page.keyboard.press('Shift+Tab')
  assert.ok(await focusedOutline(call))
  const runningBadge = call.locator('.running')
  assert.equal(await runningBadge.innerText(), '실행 중')
  await runningBadge.locator('svg.lucide-loader-circle').waitFor()
  await rm(join(dir, 'codex.hold'))

  await page.locator('main .answer').filter({hasText:'mock-response'}).waitFor()
  await page.locator('aside pre:visible').filter({hasText:'모델 호출 완료'}).waitFor()
  const [run] = await page.evaluate(() => window.moon.listRuns())
  const callStep = run.steps.find(step => step.name === '모델 호출')
  const duration = callStep.endedAt - callStep.startedAt
  assert.ok((await timer.innerText()).endsWith(duration < 1000 ? duration + 'ms' : (duration / 1000).toFixed(1) + '초'))
  assert.equal(run.id, id)
  assert.equal(run.response.trim(), 'mock-response')
  assert.equal(run.steps[2].dependsOn[0], run.steps[1].id)
  assert.ok(run.steps.every(s => s.status === 'completed' && s.logs.length && s.endedAt >= s.startedAt))
  await page.getByText('mock-response', { exact: true }).first().waitFor({ timeout: 5000 })
  const beforeCheck = await calls('codex')
  await page.getByRole('button',{name:/모델 설정/}).first().click()
  const dialog=page.getByRole('dialog')
  await dialog.getByText('모델 추가').click()
  await dialog.getByLabel('모델 ID').fill('gpt-5.4')
  assert.equal(await dialog.locator('[name=key],input[type=password],[name=temp],[name=tokens]').count(),0)
  assert.deepEqual(await dialog.getByLabel('공급자').locator('option').allTextContents(), ['Codex','Claude Code','Gemini CLI'])
  const timeout = dialog.locator('[name=timeoutSeconds]')
  assert.equal(await timeout.inputValue(), '120')
  await timeout.fill('37')
  await dialog.getByText('저장 및 적용').click()
  await dialog.getByText(/저장한 모델/).waitFor()
  await dialog.getByText(/CLI 버전만 확인/).waitFor()
  await dialog.getByRole('button',{name:'기본 연결 점검'}).click()
  await dialog.getByRole('status').filter({hasText:'버전'}).waitFor()
  await dialog.getByText('실제 응답 테스트').click()
  await dialog.getByRole('alert').filter({hasText:'CLI 구독 사용량'}).waitFor()
  assert.equal(await calls('codex'), beforeCheck + '--version\n')
  await dialog.getByText('취소',{exact:true}).click()
  await dialog.getByLabel('닫기').click()
  const next=await page.evaluate(async()=> (await window.moon.listModels()).find(m=>m.model==='gpt-5.4'))
  assert.equal(next.timeoutSeconds, 37)
  await page.evaluate(id => window.moon.setAgentDefault('대화', id), model.id)
  await assert.rejects(page.evaluate(id => window.moon.setAgentDefault(123, id), next.id))
  assert.deepEqual(await page.evaluate(() => window.moon.agentDefaults()), {대화:model.id})
  await page.getByLabel('실행 모델',{exact:true}).selectOption(model.id)
  assert.equal(next.mode,'cli')
  assert.ok(!('hasKey' in next || 'apiKey' in next || 'secret' in next))
  await assert.rejects(page.evaluate(m => window.moon.saveModel({...m,mode:'api'}),next))
  await assert.rejects(page.evaluate(m => window.moon.saveModel({...m,apiKey:'test-only-key'}),next))
  await page.getByText('에이전트 설정',{exact:true}).click()
  await dialog.getByLabel('역할 이름').fill('검수')
  await dialog.getByLabel('역할 모델').selectOption(next.id)
  await dialog.getByLabel('추론 강도').selectOption('high')
  await dialog.getByText('역할 저장 및 적용').click()
  await dialog.waitFor({ state: 'hidden' })
  await page.waitForFunction(async id => (await window.moon.listSelections('home', '내 프로젝트')).at(-1)?.modelId === id, next.id)
  const savedRole = { role: '검수', modelId: next.id, effort: 'high' }
  const readRoles = () => page.evaluate(() => window.moon.listAgents('내 프로젝트'))
  assert.deepEqual(await readRoles(), [savedRole])
  for (const [invalidRole, message] of [
    [{ ...savedRole, role: 123 }, /역할과 추론 강도/],
    [{ ...savedRole, modelId: 'missing-model' }, /사용할 수 없는 연결/]
  ]) {
    await assert.rejects(
      page.evaluate(agent => window.moon.saveAgent('내 프로젝트', agent), invalidRole),
      message
    )
    assert.deepEqual(await readRoles(), [savedRole])
    assert.deepEqual(await page.evaluate(() => window.moon.agentDefaults()), { 대화: model.id })
  }
  await page.getByLabel('요청',{exact:true}).fill('다음 요청')
  await page.getByLabel('보내기').click()
  await page.locator('main .answer').filter({hasText:'second-response'}).waitFor()
  await page.locator('footer').getByText('토큰 미제공').waitFor()
  const roleArgs = (await calls('codex')).trimEnd().split('\n').at(-1)
  assert.match(roleArgs,/gpt-5\.4/)
  assert.match(roleArgs,/model_reasoning_effort="high"/)
  assert.match(await readFile(join(dir,'codex.stdin'),'utf8'),/mock-response/)
  await page.locator('aside summary').filter({hasText:'모델 호출'}).first().click()
  await page.locator('aside pre:visible').filter({hasText:'mock-test → gpt-5.4'}).waitFor()
  await page.getByRole('button',{name:'에이전트',exact:true}).click()
  await page.locator('aside button').filter({ hasText: /추론 높음/ }).press('Enter')
  const selection = page.getByLabel('실행 선택')
  assert.ok(await selection.evaluate(element => element === document.activeElement))
  assert.match(await selection.locator('option:checked').innerText(), /다음 요청/)
  await page.getByLabel('새 대화').click()
  await page.locator('main h1').waitFor()
  assert.equal(await page.locator('aside option').count(),2)
  await page.locator('footer').getByText('토큰 미제공').waitFor()
  await page.getByLabel('프로젝트 추가').click()
  const priorSessions = await page.evaluate(() => window.moon.listSessions())
  const projectInput = page.getByLabel('프로젝트 이름')
  await projectInput.focus()
  await page.keyboard.insertText('새\t프로젝트')
  assert.equal(await projectInput.inputValue(), '새\t프로젝트')
  await projectInput.press('Enter')
  await page.getByRole('alert').filter({ hasText: '프로젝트 이름을 확인하세요' }).waitFor()
  await page.getByLabel('오류 닫기').click()
  await assert.rejects(page.evaluate(() => window.moon.createSession('직접\t등록')), /프로젝트 이름/)
  assert.deepEqual(await page.evaluate(() => window.moon.listSessions()), priorSessions)
  await page.getByLabel('프로젝트 이름').fill('새 프로젝트')
  await page.getByLabel('프로젝트 이름').press('Enter')
  await page.locator('main header').getByText('새 프로젝트').waitFor()
  await expectFolder(page, '미지정')
  await chooseFolder('폴더 선택', otherFolder)
  const dialogs = await app.evaluate(() => globalThis.folderDialogs)
  assert.equal(dialogs.picks.length, 5)
  assert.ok(dialogs.picks.every(properties => properties.includes('openDirectory')))
  assert.equal(dialogs.confirmations.length, 2)
  for (const detail of dialogs.confirmations) {
    assert.ok(detail.includes(firstFolder) && detail.includes(changedFolder))
  }
  assert.equal(await page.locator('aside option').count(),0)
  await page.getByRole('button',{name:'내 프로젝트',exact:true}).click()
  await expectFolder(page, changedFolder)
  await page.locator('.sidebar').getByText('테스트 요청',{exact:true}).click()
  await page.locator('main .answer').filter({hasText:'second-response'}).waitFor()
  if (process.env.MOON_SCREENSHOT) await page.screenshot({ path: process.env.MOON_SCREENSHOT })
  const originalRuns = await page.evaluate(() => window.moon.listRuns())
  assert.equal(originalRuns.length, 2)
  {
    await page.getByRole('button', {name:'예산 설정'}).click()
    const panel = page.getByRole('dialog', {name:'예산 설정'})
    await panel.getByLabel('적용 범위').selectOption('app')
    await panel.getByLabel('기간').selectOption('day')
    const cost = panel.getByRole('form', {name:'API 예상 비용 (USD)'})
    await cost.waitFor()
    assert.equal(await panel.getByRole('checkbox').count(), 3)
    assert.equal(await panel.locator('input:checked').count(), 0)
    await panel.getByRole('form', {name:'CLI 구독 사용량'}).waitFor()
    await cost.getByRole('checkbox').check()
    await cost.getByRole('spinbutton').fill('25')
    await cost.getByRole('textbox').fill('70, 100')
    await cost.getByRole('button', {name:'저장'}).click()
    await panel.getByText(/한도를 저장했습니다/).waitFor()
    await cost.getByRole('spinbutton').fill('0')
    await cost.getByRole('button', {name:'저장'}).click()
    await panel.getByText(/기존 한도를 유지합니다/).waitFor()
    assert.equal(await cost.getByRole('spinbutton').inputValue(), '25')
    await panel.getByRole('button', {name:'닫기'}).click()
  }

  await app.close()
  const git = (...args) => execFileSync('git', ['-c','core.hooksPath=/dev/null',...args],{
    cwd: changedFolder, env:{HOME:dir, PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:'1'}
  })
  git('init','-q')
  const baseFile = join(changedFolder,'shared.txt')
  await writeFile(baseFile,'before')
  git('add','shared.txt')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','fixture')
  await writeFile(join(changedFolder,'unrelated'),'keep')
  const reviewDb = new DatabaseSync(join(dir,'moon.sqlite'))
  const reviewIds = originalRuns.map(run=>run.id)
  try {
    for (const [i, runId] of reviewIds.entries()) {
      const tree = await createWorktree(changedFolder,join(dir,'isolated-work'))
      await writeFile(join(tree.path,'shared.txt'),'pending-'+i)
      reviewDb.prepare('INSERT INTO pending_reviews(runId,project,root,path,base) VALUES(?,?,?,?,?)')
        .run(runId,'내 프로젝트',changedFolder,tree.path,tree.base)
    }
  } finally { reviewDb.close() }
  function readUsage() {
    const storage = new DatabaseSync(join(dir, 'moon.sqlite'), { readOnly: true })
    try {
      return storage.prepare('SELECT * FROM call_usage ORDER BY call_id').all()
    } finally { storage.close() }
  }
  const usageBeforeRestart = readUsage()
  assert.equal(usageBeforeRestart.length, 2)
  assert.equal(new Set(usageBeforeRestart.map(row => row.call_id)).size, 2)
  for (const original of originalRuns) {
    const row = usageBeforeRestart.find(entry => entry.run_id === original.id)
    assert.ok(row)
    assert.equal(row.call_id, original.steps[1].id)
    assert.equal(row.project, original.project)
    assert.equal(row.model_id, original.modelId)
    assert.equal(row.provider, original.provider)
    assert.equal(row.mode,'cli')
    assert.equal(row.tokens,null)
    assert.equal(row.estimated_cost_usd, null)
    assert.equal(row.subscription_units, null)
    assert.ok(!JSON.stringify(row).includes('test-only-key'))
    assert.ok(!JSON.stringify(row).includes(original.prompt))
  }
  const db = new DatabaseSync(join(dir,'moon.sqlite'),{readOnly:true})
  try {
    const messages = db.prepare('SELECT * FROM messages').all()
    assert.equal(messages.length, originalRuns.length)
    for (const original of originalRuns) {
      const {snapshot} = db.prepare('SELECT snapshot FROM runs WHERE id=?').get(original.id)
      const saved = JSON.parse(snapshot)
      assert.ok(saved.messageId)
      for (const field of ['prompt', 'response']) {
        assert.ok(!Object.hasOwn(saved, field))
        assert.ok(!snapshot.includes(original[field].trim()))
      }
      const message = messages.find(row => row.messageId === saved.messageId)
      assert.equal(message?.prompt, original.prompt)
      assert.equal(message.response, original.response)
      assert.equal(message.sessionId, original.sessionId)
      assert.equal(message.project, original.project)
    }
    const row=db.prepare('SELECT secret FROM models WHERE id=?').get(next.id)
    assert.equal(row.secret,null)
    assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE snapshot LIKE '%test-only-key%'").get().n,0)
  } finally { db.close() }
  // Synthetic usage fixture for fields not returned by the CLI or current model catalog.
  const fixture = new DatabaseSync(join(dir,'moon.sqlite'))
  try {
    fixture.prepare("UPDATE runs SET snapshot=json_set(snapshot,'$.contextPercent',35,'$.estimatedCostUsd',0) WHERE id<>?").run(id)
  } finally { fixture.close() }
  let again = await open()
  await expectFolder(again, changedFolder)
  assert.equal(await again.evaluate(() => window.moon.workspace.get('새 프로젝트')), otherFolder)
  assert.equal(await readLimit(again), 2)
  {
    await again.getByRole('button', {name:'예산 설정'}).click()
    const panel = again.getByRole('dialog', {name:'예산 설정'})
    await panel.getByLabel('적용 범위').selectOption('app')
    await panel.getByLabel('기간').selectOption('day')
    const cost = panel.getByRole('form', {name:'API 예상 비용 (USD)'})
    assert.equal(await cost.getByRole('checkbox').isChecked(), true)
    assert.equal(await cost.getByRole('spinbutton').inputValue(), '25')
    assert.equal(await cost.getByRole('textbox').inputValue(), '70, 100')
    await cost.getByRole('checkbox').uncheck()
    await cost.getByRole('button', {name:'저장'}).click()
    await panel.getByText(/한도를 저장했습니다/).waitFor()
    await panel.getByRole('button', {name:'닫기'}).click()
  }

  assert.deepEqual(readUsage(), usageBeforeRestart)
  for (const original of originalRuns) {
    const article = again.locator('main article').filter({
      has: again.getByText(original.prompt, {exact:true})
    })
    await article.locator('.answer').filter({hasText:original.response.trim()}).waitFor()
  }
  await again.locator('footer').getByText('컨텍스트 35%').waitFor()
  await again.locator('footer').getByText(/예상 비용 0 USD/).waitFor()
  assert.deepEqual(await again.evaluate(() => window.moon.agentDefaults()), {대화:model.id})
  const restored = await again.evaluate(() => window.moon.listModels())
  assert.equal(restored.find(m => m.id === model.id).timeoutSeconds, 120)
  assert.equal(restored.find(m => m.id === next.id).timeoutSeconds, 37)
  const beforeInvalid = await again.evaluate(()=>window.moon.listRuns())
  await assert.rejects(again.evaluate(id=>window.moon.startRun(id,'invalid','home','없는 역할'),model.id),/역할/)
  await assert.rejects(again.evaluate(id=>window.moon.startRun(id,'invalid','missing'),model.id),/세션/)
  assert.deepEqual(await again.evaluate(()=>window.moon.listRuns()),beforeInvalid)
  const queuedModel = await again.evaluate(() => window.moon.saveModel({
    provider:'openai', mode:'cli', model:'queue-test', temperature:0.5, maxTokens:200
  }))
  await again.evaluate(async ([first, second])=>{
    await window.moon.startRun(first,'느린 응답')
    await window.moon.startRun(second,'대기 요청')
  },[model.id,queuedModel.id])
  await again.locator('footer').getByText('대기 1건').waitFor()
  for (const target of [model,queuedModel]) {
    await assert.rejects(again.evaluate(m=>window.moon.saveModel({...m,model:'blocked'}),target),/실행 중/)
    await assert.rejects(again.evaluate(id=>window.moon.removeModel(id),target.id),/실행 중/)
  }
  assert.deepEqual(await again.evaluate(async()=> (await window.moon.listModels()).map(m=>m.model)),
    ['mock-test','gpt-5.4','queue-test'])
  await again.getByRole('button',{name:'작업 큐',exact:true}).click()
  await again.locator('aside').getByText(/대기 요청/).waitFor()
  await again.locator('.sidebar').getByText('새 대화',{exact:true}).click()
  await again.locator('footer').getByText('컨텍스트 미제공').waitFor()
  await again.getByRole('button',{name:'작업 큐',exact:true}).click()
  await again.locator('aside').getByText(/대기 중인 요청이 없습니다/).waitFor()
  assert.match(await again.locator('footer').innerText(),/토큰 미제공/)
  assert.equal(await again.locator('main article').count(),0)
  await again.getByRole('button',{name:'변경사항',exact:true}).click()
  const concurrency = again.getByLabel('동시 실행 수',{exact:true})
  await again.waitForFunction(()=>document.querySelector('aside input')?.value==='2')
  await concurrency.fill('3')
  await again.getByRole('button',{name:'한도 저장'}).click()
  await again.getByText('동시 실행 한도 3개 저장됨').waitFor()
  await concurrency.fill('2')
  await again.getByRole('button',{name:'한도 저장'}).click()
  await again.getByText('동시 실행 한도 2개 저장됨').waitFor()
  const changePicker = again.getByLabel('실행 선택',{exact:true})
  const sidePanel = again.locator('aside')
  const actionButton = name => sidePanel.getByRole('button',{name,exact:true})
  await changePicker.selectOption(reviewIds[0])
  await sidePanel.getByText(/수정 줄 겹침/).waitFor()
  await sidePanel.getByText(/메인 검수 보류/).waitFor()
  await sidePanel.locator('pre').filter({hasText:'pending-0'}).waitFor()
  await actionButton('반영').click()
  await actionButton('반영 확인').click()
  await sidePanel.getByText(/반영 실패/).waitFor()
  assert.equal(await readFile(baseFile,'utf8'),'before')
  await changePicker.selectOption(reviewIds[1])
  await sidePanel.locator('pre').filter({hasText:'pending-1'}).waitFor()
  await actionButton('폐기').click()
  await actionButton('취소').click()
  await actionButton('폐기').click()
  await actionButton('폐기 확인').click()
  await sidePanel.getByText('변경사항을 폐기했습니다.').waitFor()
  assert.equal(await readFile(baseFile,'utf8'),'before')
  await changePicker.selectOption(reviewIds[0])
  await sidePanel.locator('pre').filter({hasText:'pending-0'}).waitFor()
  await actionButton('반영').click()
  await actionButton('반영 확인').click()
  await sidePanel.getByText('변경사항을 반영했습니다.').waitFor()
  assert.equal(await readFile(baseFile,'utf8'),'pending-0')
  assert.equal(await readFile(join(changedFolder,'unrelated'),'utf8'),'keep')
  await changePicker.selectOption(reviewIds[1])
  await sidePanel.getByText('변경된 파일이 없습니다.').waitFor()
  await again.evaluate(()=>window.moon.orchestration.setLimit(3))
  assert.equal(await again.evaluate(async () => (await window.moon.listRuns()).at(-1).id), id)
  assert.equal(await again.evaluate(async () => (await window.moon.listModels())[0].id), model.id)
  assert.equal(await again.evaluate(async()=> (await window.moon.listAgents('내 프로젝트'))[0].modelId),next.id)
  assert.equal(await again.evaluate(async()=> (await window.moon.listSessions()).length),3)
  async function waitForRun(match, status = 'completed') {
    const deadline = Date.now() + 6000
    for (;;) {
      const record = (await again.evaluate(() => window.moon.listRuns())).find(match)
      if (record && !['queued', 'running'].includes(record.status)) {
        assert.equal(record.status, status, record.steps.flatMap(step => step.logs).join('\n'))
        return record
      }
      if (Date.now() >= deadline) assert.fail(`Run timeout: ${record?.prompt} (${record?.status})`)
      await delay(50)
    }
  }
  await waitForRun(run => run.prompt === '대기 요청')
  // The empty session keeps its explicit choice while home uses the app default.
  const picker = again.getByLabel('실행 모델',{exact:true})
  await picker.selectOption(queuedModel.id)
  await again.waitForFunction(id => document.querySelector('[aria-label="실행 모델"]').value === id && !document.querySelector('[aria-label="실행 모델"]').disabled, queuedModel.id)
  await again.locator('.sidebar').getByText('테스트 요청',{exact:true}).click()
  async function sendAndCheck(prompt, expectedModel) {
    await again.getByLabel('요청',{exact:true}).fill(prompt)
    await again.getByLabel('보내기').click()
    const record = await waitForRun(run => run.prompt === prompt)
    assert.equal(record.modelId, expectedModel)
    return record.sessionId
  }
  assert.equal(await sendAndCheck('앱 기본값 확인', model.id), 'home')
  await again.locator('.sidebar').getByText('새 대화',{exact:true}).click()
  assert.equal(await picker.inputValue(), queuedModel.id)
  const sibling = await sendAndCheck('세션 선택 확인', queuedModel.id)
  assert.notEqual(sibling, 'home')
  assert.deepEqual(await again.evaluate(() => window.moon.agentDefaults()), {대화:model.id})
  assert.equal((await calls('codex')).split('\n').filter(line=>line.includes('model_reasoning_effort')).length,1)
  await again.evaluate(m => window.moon.saveModel({...m,model:'after-completion',timeoutSeconds:1}),queuedModel)
  await writeFile(join(dir, 'codex.hold'), '')
  await assert.rejects(again.evaluate(id => window.moon.testModel(id,true), queuedModel.id), /시간이 초과/)
  await rm(join(dir, 'codex.hold'))
  await again.evaluate(id => window.moon.removeModel(id),queuedModel.id)
  await again.getByRole('alert').filter({hasText:/CLI 모델로 다시 선택/}).waitFor()
  assert.equal(await picker.inputValue(),queuedModel.id)
  assert.ok(await again.getByLabel('보내기').isDisabled())
  await assert.rejects(again.evaluate(id => window.moon.startRun(id,'삭제된 선택'),queuedModel.id), /다시 선택/)
  await again.locator('.sidebar').getByText('테스트 요청',{exact:true}).click()
  assert.equal(await sendAndCheck('다른 연결 유지', model.id), 'home')

  for (const name of ['unknown-model-id', 'custom-alias']) {
    await again.evaluate(([m,name]) => window.moon.saveModel({...m,provider:'gemini',model:name,timeoutSeconds:1}),[next,name])
    await again.evaluate(id => window.moon.testModel(id,true),next.id)
  }
  const geminiArgs = await calls('gemini')
  assert.deepEqual(geminiArgs.trimEnd().split('\n').map(line=>line.match(/-m (\S+)/)?.[1]), ['unknown-model-id','custom-alias'])
  assert.doesNotMatch(geminiArgs,/effort/)
  const rejected = await again.evaluate(() => window.moon.startRun('', '미지원 강도', 'home', '검수'))
  const failedRun = await waitForRun(run => run.id === rejected, 'failed')
  const failureLogs = failedRun.steps.flatMap(step => step.logs)
  assert.ok(failureLogs.some(line => /추론 강도.*기본값/.test(line)))
  assert.equal(await calls('gemini'),geminiArgs)

  const other = await again.evaluate(async () =>
    (await window.moon.listSessions()).find(session => session.project === '새 프로젝트'))
  await again.getByRole('button',{name:'새 프로젝트',exact:true}).click()
  assert.equal(await picker.inputValue(), '')
  assert.equal(await sendAndCheck('기본 A 첫 요청', model.id), other.id)
  assert.equal(await sendAndCheck('기본 A 후속', model.id), other.id)
  const secondOther = await again.evaluate(project => window.moon.createSession(project), other.project)
  assert.notEqual(secondOther.id, other.id)
  assert.deepEqual(await again.evaluate(session => window.moon.listRuns(session.id, session.project), secondOther), [])
  const allRuns = await again.evaluate(() => window.moon.listRuns())
  const siblingRuns = allRuns.filter(record => record.sessionId === sibling)
  assert.ok(siblingRuns.some(record => record.prompt === '세션 선택 확인'))
  assert.deepEqual(await again.evaluate(id => window.moon.listRuns(id), sibling), siblingRuns)
  assert.deepEqual(await again.evaluate(id => window.moon.listRuns(id, '내 프로젝트'), sibling), siblingRuns)
  const audit = new DatabaseSync(join(dir, 'moon.sqlite'), {readOnly:true})
  try {
    const storedRows = () => ({
      messages: audit.prepare('SELECT * FROM messages ORDER BY messageId').all(),
      sessions: audit.prepare('SELECT * FROM sessions ORDER BY rowid').all(),
      runs: audit.prepare('SELECT id, snapshot FROM runs ORDER BY rowid').all()
    })
    const beforeMismatch = storedRows()
    await assert.rejects(again.evaluate(([id, project]) =>
      window.moon.listRuns(id, project), [sibling, other.project]), /프로젝트|세션/)
    await assert.rejects(again.evaluate(([modelId, id, project]) =>
      window.moon.startRun(modelId, '소속 불일치', id, undefined, undefined, project),
      [model.id, sibling, other.project]), /프로젝트|세션/)
    assert.deepEqual(storedRows(), beforeMismatch)
    assert.deepEqual(await again.evaluate(() => window.moon.listRuns()), allRuns)
  } finally { audit.close() }
  const cliInput = () => readFile(join(dir, 'codex.stdin'), 'utf8')
  const firstTurn = {user:'기본 A 첫 요청', assistant:run.response}
  function history(input, current) {
    const [header, json, label, prompt] = input.split('\n')
    assert.match(header, /배경 정보/)
    assert.equal(label, '현재 사용자 요청')
    assert.equal(prompt, current)
    return JSON.parse(json)
  }
  assert.deepEqual(history(await cliInput(), '기본 A 후속'), [firstTurn])

  await again.getByRole('button',{name:/모델 설정/}).first().click()
  const settings = again.getByRole('dialog')
  await settings.getByText('모델 추가').click()
  await settings.getByLabel('공급자').selectOption('anthropic')
  await settings.getByLabel('모델 ID').fill('claude-mock')

  await settings.getByText('저장 및 적용').click()
  await settings.getByText(/저장한 모델/).waitFor()
  await settings.getByLabel('닫기').click()
  const alternate = await again.evaluate(async () =>
    (await window.moon.listModels()).find(m => m.model === 'claude-mock'))
  const lastInput = () => readFile(join(dir,'claude.stdin'),'utf8')
  assert.equal(await sendAndCheck('자동 B 첫 요청', alternate.id), other.id)
  assert.equal(await lastInput(), '자동 B 첫 요청')
  assert.equal(await sendAndCheck('자동 B 후속', alternate.id), other.id)
  const bTurn = {user:'자동 B 첫 요청', assistant:'Claude mock'}
  assert.deepEqual(history(await lastInput(), '자동 B 후속'), [bTurn])
  await picker.selectOption('')
  assert.equal(await sendAndCheck('기본 A 복귀', model.id), other.id)
  assert.deepEqual(history(await cliInput(), '기본 A 복귀'),
    [firstTurn, {user:'기본 A 후속', assistant:run.response}])

  await again.getByRole('button',{name:'내 프로젝트',exact:true}).click()
  await again.locator('.sidebar').getByText('테스트 요청',{exact:true}).click()
  async function automatic(session, prompt, target = alternate) {
    const id = await again.evaluate(([modelId, text, sessionId]) =>
      window.moon.startRun(modelId, text, sessionId), [target.id, prompt, session])
    await waitForRun(run => run.id === id)
  }
  await assert.rejects(again.evaluate(id =>
    window.moon.startRun(id, '잘못된 공급자', 'home', undefined, 'openai'), alternate.id), /공급자/)
  const selectionRuns = await again.evaluate(() => window.moon.listRuns())
  const selectionGrants = readGrants()
  const recordSelection = (modelId, session = secondOther) => again.evaluate(
    ([id, project, target]) => window.moon.recordSelection(id, project, target),
    [session.id, session.project, modelId])
  const listSelections = (session = secondOther) => again.evaluate(
    ({id, project}) => window.moon.listSelections(id, project), session)
  assert.deepEqual(await listSelections(), [])
  const selections = []
  for (const target of [model, alternate]) {
    const selection = await recordSelection(target.id)
    assert.ok(Number.isSafeInteger(selection.createdAt) && selection.createdAt > 0)
    assert.deepEqual(selection, {
      sessionId: secondOther.id, project: secondOther.project, modelId: target.id,
      modelName: target.model, provider: target.provider, createdAt: selection.createdAt
    })
    selections.push(selection)
  }
  assert.ok(selections[0].createdAt <= selections[1].createdAt)
  assert.deepEqual(await listSelections(), selections)
  assert.deepEqual(readGrants(), selectionGrants)
  for (const invalid of [
    {...secondOther, project: '내 프로젝트'}, {...secondOther, id: 'missing'},
    {...secondOther, project: undefined}, {...secondOther, id: 42}
  ]) {
    await assert.rejects(recordSelection(model.id, invalid), /세션|프로젝트/)
    await assert.rejects(listSelections(invalid), /세션|프로젝트/)
  }
  await assert.rejects(recordSelection('missing-model'), /모델|연결|선택/)
  await assert.rejects(recordSelection(' '), /모델/)
  assert.deepEqual(await listSelections(), selections)
  assert.deepEqual(readGrants(), selectionGrants)
  assert.deepEqual(await again.evaluate(() => window.moon.listRuns()), selectionRuns)

  await automatic('home', '전환 전 자동 선택')
  assert.equal(await lastInput(), '전환 전 자동 선택')
  const homeSelections = () => again.evaluate(() => window.moon.listSelections('home', '내 프로젝트'))
  const priorSelections = await homeSelections()
  const priorChoice = await picker.inputValue()
  const blockedSelection = new DatabaseSync(join(dir, 'moon.sqlite'))
  try {
    blockedSelection.exec("CREATE TRIGGER block_selection BEFORE INSERT ON model_selections BEGIN SELECT RAISE(ABORT, 'selection blocked'); END")
    await picker.selectOption(alternate.id)
    await again.locator('main [role=alert]').filter({has:again.getByLabel('오류 닫기')}).waitFor()
    assert.equal(await picker.inputValue(), priorChoice)
    assert.deepEqual(await homeSelections(), priorSelections)
    await again.getByLabel('오류 닫기').click()
  } finally {
    blockedSelection.exec('DROP TRIGGER IF EXISTS block_selection')
    blockedSelection.close()
  }
  const cliCalls = async () => (await readFile(join(dir, 'codex.calls'), 'utf8')).trimEnd().split('\n').length
  const priorCalls = await cliCalls()
  const claudeCalls = async () => (await calls('claude')).trimEnd().split('\n').length
  const priorClaudeCalls = await claudeCalls()
  const heldPrompts = ['전환 중 실행 A', '전환 중 대기 A']
  const heldIds = []
  const selectionTestRuns = () => again.evaluate(() => window.moon.listRuns())
  const priorRunCount = (await selectionTestRuns()).length
  const historyToggle = again.locator('details[aria-label="모델 이력"] > summary')
  await writeFile(join(dir, 'codex.hold'), '')
  try {
    for (const prompt of heldPrompts) {
      heldIds.push(await again.evaluate(([id,text]) => window.moon.startRun(id,text,'home'), [model.id,prompt]))
    }
    await again.locator('footer').getByText('대기 1건').waitFor()
    const deadline = Date.now() + 4000
    while (await cliCalls() === priorCalls && Date.now() < deadline) await delay(25)
    assert.equal(await cliCalls(), priorCalls + 1)
    const checkHeld = async () => {
      const records = await selectionTestRuns()
      assert.equal(records.length, priorRunCount + 2)
      for (const [i,id] of heldIds.entries()) {
        const record = records.find(r => r.id === id)
        assert.equal(record.status, i === 0 ? 'running' : 'queued')
        assert.equal(record.modelId, model.id)
        assert.equal(record.provider, i === 0 ? 'openai' : undefined)
      }
    }
    await checkHeld()
    await picker.selectOption(alternate.id)
    await historyToggle.click()
    const selectionRows = again.getByLabel('모델 선택 이력',{exact:true}).locator('div')
    await selectionRows.nth(priorSelections.length).filter({hasText:'anthropic · claude-mock'}).waitFor()
    const actualCalls = again.getByLabel('모델 호출 이력',{exact:true}).locator('div')
    await actualCalls.last().filter({hasText:'openai · mock-test'}).waitFor()
    await historyToggle.click()
    const selections = await homeSelections()
    assert.deepEqual(selections.slice(0,-1), priorSelections)
    const selected = selections.at(-1)
    assert.ok(Number.isFinite(selected.createdAt))
    assert.deepEqual(selected, {sessionId:'home',project:'내 프로젝트',modelId:alternate.id,
      modelName:alternate.model,provider:'anthropic',createdAt:selected.createdAt})
    await checkHeld()
    assert.equal(await claudeCalls(), priorClaudeCalls)
  } finally {
    await rm(join(dir, 'codex.hold'), {force:true})
  }
  for (const id of heldIds) {
    const completed = await waitForRun(r => r.id === id)
    assert.equal(completed.modelId, model.id)
    assert.equal(completed.modelName, model.model)
    assert.equal(completed.provider, 'openai')
    assert.equal(completed.response, run.response)
    assert.equal(completed.steps.find(s => s.name === '모델 호출').tokens, null)
  }
  const afterChoice = await homeSelections()
  assert.equal(afterChoice.length, priorSelections.length + 1)
  assert.equal(await sendAndCheck('직접 전환', alternate.id), 'home')
  const afterSwitch = await selectionTestRuns()
  assert.equal(afterSwitch.length, priorRunCount + 3)
  const switched = afterSwitch.find(r => r.prompt === '직접 전환')
  assert.equal(switched.provider, 'anthropic')
  assert.equal(switched.response, 'Claude mock')
  assert.equal(await cliCalls(), priorCalls + 2)
  assert.equal(await claudeCalls(), priorClaudeCalls + 1)
  assert.deepEqual(await homeSelections(), afterChoice)
  const direct = history(await lastInput(), '직접 전환')
  assert.ok(direct.some(turn => turn.user === '테스트 요청' && turn.assistant === run.response))
  assert.deepEqual(direct.slice(-3), [{user:'전환 전 자동 선택', assistant:'Claude mock'},
    ...heldPrompts.map(user => ({user,assistant:run.response}))])
  assert.ok(!direct.some(turn => /세션 선택 확인|기본 A|자동 B|미지원 강도/.test(turn.user)))
  // A connection edit must never relabel past B responses as A.
  await again.evaluate(m => window.moon.saveModel({
    ...m, provider:'openai', model:'edited-a'
  }), alternate)
  const replacement = await again.evaluate(() => window.moon.saveModel({
    provider:'anthropic', mode:'cli', model:'replacement-b',
    temperature:0.5, maxTokens:200
  }))
  function readGrants() {
    const db = new DatabaseSync(join(dir, 'moon.sqlite'), {readOnly:true})
    try {
      return db.prepare('SELECT session_id, provider FROM session_provider_grants ORDER BY session_id, provider').all()
    } finally { db.close() }
  }
  const grants = readGrants()
  assert.ok(grants.some(row => row.session_id === 'home' && row.provider === 'anthropic'))
  await app.close()
  const decisionDb = new DatabaseSync(join(dir, 'moon.sqlite'))
  try {
    const seed = decisionDb.prepare(`INSERT INTO decisions
      (id, sessionId, requestId, kind, status, title, reason, createdAt)
      VALUES (?, 'home', ?, ?, 'waiting', ?, ?, ?)`)
    for (const kind of ['decision', 'execution']) {
      const id = 'smoke-' + kind
      seed.run(id, id, kind, '확인 요청', '근거 ' + kind, Date.now())
    }
  } finally { decisionDb.close() }
  again = await open()
  const decisionStatuses = () => again.evaluate(async () =>
    (await window.moon.decisions.list('home')).filter(row => row.id.startsWith('smoke-'))
      .map(row => [row.id, row.status]))
  const pendingPair = [['smoke-decision', 'waiting'], ['smoke-execution', 'waiting']]
  assert.deepEqual(await decisionStatuses(), pendingPair)
  assert.equal(await again.evaluate(async () =>
    (await window.moon.decisions.explain('home', 'smoke-decision')).reason), '근거 decision')
  const answerDecision = (id, answer) => again.evaluate(([key, result]) =>
    window.moon.decisions.respond('home', key, result), [id, answer])
  await assert.rejects(answerDecision('missing', 'approve'))
  await assert.rejects(answerDecision('smoke-decision', 'invalid'))
  assert.deepEqual(await decisionStatuses(), pendingPair)
  assert.equal((await answerDecision('smoke-decision', 'approve')).status, 'approved')
  await assert.rejects(answerDecision('smoke-decision', 'reject'))
  const onePending = [['smoke-decision', 'approved'], ['smoke-execution', 'waiting']]
  assert.deepEqual(await decisionStatuses(), onePending)
  await app.close()
  again = await open()
  assert.deepEqual(await decisionStatuses(), onePending)
  assert.deepEqual(readGrants(), grants)
  assert.deepEqual(await homeSelections(), afterChoice)
  assert.deepEqual(await listSelections(), selections)

  const snapshots = await again.evaluate(() => window.moon.listRuns())
  for (const [prompt, provider] of [['기본 A 첫 요청','openai'], ['자동 B 첫 요청','anthropic']]) {
    assert.equal(snapshots.find(record => record.prompt === prompt)?.provider, provider)
  }
  await automatic('home', '전환 후 자동 선택', replacement)
  assert.deepEqual(history(await lastInput(), '전환 후 자동 선택'),
    [...direct, {user:'직접 전환', assistant:'Claude mock'}])
  await automatic(sibling, '같은 프로젝트 자동 선택', replacement)
  assert.equal(await lastInput(), '같은 프로젝트 자동 선택')
  await automatic(other.id, '다른 프로젝트 자동 선택', replacement)
  assert.deepEqual(history(await lastInput(), '다른 프로젝트 자동 선택'),
    [bTurn, {user:'자동 B 후속', assistant:'Claude mock'}])
  await automatic(other.id, '편집 후 A 확인')
  assert.deepEqual(history(await cliInput(), '편집 후 A 확인'),
    [firstTurn, {user:'기본 A 후속', assistant:run.response}, {user:'기본 A 복귀', assistant:run.response}])
  for (let i = 0; i < 2; i++) await automatic('home', '동일한 별도 요청', replacement)
  const repeated = new DatabaseSync(join(dir, 'moon.sqlite'), {readOnly:true})
  try {
    const rows = repeated.prepare(`SELECT m.messageId FROM messages m
      JOIN runs r ON json_extract(r.snapshot, '$.messageId') = m.messageId
      WHERE m.sessionId = ? AND m.prompt = ? AND m.response = ?`).all('home', '동일한 별도 요청', 'Claude mock')
    assert.equal(rows.length, 2)
    assert.notEqual(rows[0].messageId, rows[1].messageId)
  } finally { repeated.close() }
  await again.evaluate(id => window.moon.removeModel(id), replacement.id)
  await again.evaluate(id => window.moon.removeModel(id), alternate.id)
  await writeFile(join(dir,'gemini.hold'),'')
  await assert.rejects(again.evaluate(id => window.moon.testModel(id,true),next.id), /시간이 초과/)
  await rm(join(dir,'gemini.hold'))
  await again.evaluate(id => window.moon.removeModel(id), next.id)
  await again.evaluate(id => window.moon.removeModel(id), model.id)
  assert.deepEqual(await again.evaluate(() => window.moon.listModels()), [])
  // Isolate project-wide flow and session-wide usage from the earlier mock calls.
  const {id:sessionId, project} = await again.evaluate(() => window.moon.createSession('실행 복원 검사'))
  await app.close()
  const runIds = ['original', 'child', 'retry', 'resume', 'independent']
  const sharedPrompt = '같은 질문'
  const sharedAnswer = '같은 답변'
  const derivedDb = new DatabaseSync(join(dir, 'moon.sqlite'))
  try {
    const saveMessage = derivedDb.prepare(
      'INSERT INTO messages(messageId,sessionId,project,prompt,response) VALUES(?,?,?,?,?)')
    const saveRun = derivedDb.prepare('INSERT INTO runs(id,snapshot) VALUES(?,?)')
    for (const [index, runId] of runIds.entries()) {
      const derived = runId !== 'original' && runId !== 'independent'
      const messageId = derived ? 'original' : runId
      if (!derived) saveMessage.run(messageId, sessionId, project, sharedPrompt, sharedAnswer)
      derivedDb.prepare('INSERT INTO call_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('task-' + runId, project, runId, model.id, 'openai', Date.now(), index + 1, 'api', null, null)
      saveRun.run(runId, JSON.stringify({
        id:runId, messageId, sessionId, project, status:'completed', createdAt:index + 1,
        provider:derived ? 'anthropic' : 'openai', modelId:derived ? alternate.id : model.id,
        modelName:derived ? 'derived-model' : 'original-model',
        steps:[{id:runId, name:runId, status:'completed', dependsOn:[], startedAt:1,
          endedAt:2, tokens:index + 1, logs:['log-' + runId]}]
      }))
    }
  } finally { derivedDb.close() }
  const missingIds = ['orphan-child', 'orphan-retry']
  const missingPrompt = '원본 없는 질문'
  const missingAnswer = '원본 없는 응답'
  async function checkRestoredRuns(total) {
    again = await open()
    await again.getByRole('button', {name:project, exact:true}).click()
    await again.locator('footer').getByText(total + ' 토큰', {exact:true}).waitFor()
    assert.equal(await again.locator('main header strong').textContent(), sharedPrompt)
    await again.locator('nav').getByRole('button', {name:sharedPrompt, exact:true}).waitFor()
    if (total === 15) {
      const taskUsage = await again.evaluate(async project => {
        const budget = window.moon.budget
        await budget.save({project, period:'task', runId:'original', unit:'tokens', amount:10, enabled:true})
        return (await budget.summary(project,'original')).find(row => row.limit.runId === 'original')
      }, project)
      assert.equal(taskUsage.used, 10)
      assert.equal(taskUsage.reason, 'limit')
    } else {
      const rows = await again.evaluate(async project => {
        const budget = window.moon.budget
        await budget.save({project, period:'task', runId:'retry', unit:'tokens', amount:10000, enabled:true})
        return Promise.all(['original','child','retry','resume','independent'].map(async id =>
          (await budget.summary(project,id)).filter(row => row.limit.period === 'task')))
      }, project)
      for (const group of rows.slice(0,4)) {
        assert.equal(group.length, 1)
        assert.equal(group[0].limit.runId, 'original')
        assert.equal(group[0].used, 6000)
        assert.equal(group[0].limit.amount - group[0].used, 4000)
      }
      assert.deepEqual(rows.at(-1), [])
    }
    const articles = again.locator('main article')
    assert.equal(await articles.count(), 2)
    assert.deepEqual(await articles.locator('.prompt').allTextContents(), [sharedPrompt, sharedPrompt])
    assert.deepEqual(await articles.locator('.answer').allTextContents(), [sharedAnswer, sharedAnswer])
    assert.equal(await articles.filter({hasText:'original-model'}).count(), 2)
    const flowSelection = again.getByLabel('실행 선택', {exact:true})
    const options = await flowSelection.locator('option').evaluateAll(items => items.map(item => item.value).filter(Boolean))
    assert.deepEqual(options.sort(), [...runIds].sort())
    const labels = await flowSelection.locator('option').allTextContents()
    for (const text of [missingPrompt, missingAnswer]) {
      assert.ok(labels.every(label => !label.includes(text)))
      assert.equal(await again.locator('nav, main').filter({hasText:text}).count(), 0)
    }
    for (const [index, runId] of runIds.entries()) {
      await flowSelection.selectOption(runId)
      const detail = again.locator('aside details').filter({hasText:'log-' + runId})
      await detail.locator('summary').getByText(new RegExp('^' + (index + 1) + ' 토큰')).waitFor()
      assert.equal(await detail.locator('pre').textContent(), 'log-' + runId)
      if (missingIds.includes(runId)) {
        for (const text of [missingPrompt, missingAnswer]) {
          await again.locator('aside').getByText(text, {exact:true}).waitFor()
        }
      }
    }
  }
  await checkRestoredRuns(15)
  const generationCases = [
    {model:'gpt-4o', timeoutSeconds:12},
    {model:'gpt-4o-mini', timeoutSeconds:34}
  ]
  await again.getByRole('button',{name:/모델 설정/}).first().click()
  const generationDialog = again.getByRole('dialog')
  for (const {model, timeoutSeconds} of generationCases) {
    await generationDialog.getByText('모델 추가').click()
    await generationDialog.getByLabel('모델 ID').fill(model)
    await generationDialog.locator('[name=timeoutSeconds]').fill(String(timeoutSeconds))
    await generationDialog.getByText('저장 및 적용').click()
    await generationDialog.getByText(/저장한 모델/).waitFor()
  }
  await app.close()
  const missingDb = new DatabaseSync(join(dir, 'moon.sqlite'))
  try {
    missingDb.prepare('INSERT INTO messages(messageId,sessionId,project,prompt,response) VALUES(?,?,?,?,?)')
      .run('missing-original', sessionId, project, missingPrompt, missingAnswer)
    missingDb.prepare('INSERT INTO call_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('extra-retry', project, 'retry', model.id, 'openai', Date.now(), 5990, 'api', null, null)
    const insert = missingDb.prepare('INSERT INTO runs(id,snapshot) VALUES(?,?)')
    for (const id of missingIds) {
      const tokens = runIds.push(id)
      insert.run(id, JSON.stringify({
        id, messageId:'missing-original', sessionId, project, status:'completed', createdAt:tokens,
        provider:'anthropic', modelId:alternate.id, modelName:'derived-model',
        steps:[{id, name:id, status:'completed', dependsOn:[], startedAt:1,
          endedAt:2, tokens, logs:['log-' + id]}]
      }))
    }
  } finally { missingDb.close() }
  await checkRestoredRuns(28)
  await again.locator('aside').getByRole('button', {name:'에이전트', exact:true}).click()
  const restoredHistory = again.locator('aside button.queue')
  await restoredHistory.nth(6).waitFor()
  assert.equal(await restoredHistory.count(), 7)
  for (const text of [missingPrompt, missingAnswer]) {
    assert.equal(await restoredHistory.filter({hasText:text}).count(), 0)
  }
  const beforeGeneration = await calls('codex')
  const savedGenerationModels = await again.evaluate(() => window.moon.listModels())
  await again.getByRole('button',{name:/모델 설정/}).first().click()
  const restoredSettings = again.getByRole('dialog')
  for (const {model, timeoutSeconds} of generationCases) {
    const target = savedGenerationModels.find(item => item.model === model)
    await restoredSettings.locator('nav button').filter({hasText:model + 'Codex'}).click()
    const timeoutField = restoredSettings.locator('[name=timeoutSeconds]')
    assert.equal(await timeoutField.inputValue(), String(timeoutSeconds))
    await timeoutField.fill('0')
    await restoredSettings.getByText('저장 및 적용').click()
    assert.ok(await timeoutField.evaluate(input => input.validity.rangeUnderflow))
    await assert.rejects(again.evaluate(item => window.moon.saveModel({...item, timeoutSeconds:0}), target), /제한 시간/)
    assert.deepEqual(await again.evaluate(() => window.moon.listModels()), savedGenerationModels)
  }
  assert.equal(await calls('codex'),beforeGeneration)
  for (const {model} of generationCases) {
    await again.evaluate(id => window.moon.testModel(id, true), savedGenerationModels.find(item => item.model === model).id)
  }
  assert.deepEqual((await calls('codex')).slice(beforeGeneration.length).trimEnd().split('\n')
    .map(line=>line.match(/-m (\S+)/)?.[1]), generationCases.map(item=>item.model))
  await restoredSettings.getByLabel('닫기').click()
  await again.getByRole('button', {name:'내 프로젝트', exact:true}).click()
  await app.evaluate(({ipcMain, BrowserWindow}, [base, siblingId]) => {
    const sendChange = () => BrowserWindow.getAllWindows()[0].webContents.send('moon:changed')
    const records = ['running', 'running', 'queued'].map((status, index) => ({
      ...base, id:'status-' + index, messageId:'status-' + index, sessionId:'home',
      prompt:'상태 A', status, createdAt:index, contextPercent:35, estimatedCostUsd:0,
      steps:[{...base.steps[0], tokens:0}]
    }))
    const otherRun = {...base, sessionId:siblingId, prompt:'상태 B', status:'queued',
      contextPercent:null, estimatedCostUsd:null, steps:base.steps.map(step => ({...step, tokens:null}))}
    let snapshot = [...records, otherRun]
    ipcMain.removeHandler('runs:list')
    ipcMain.handle('runs:list', () => snapshot)
    globalThis.statusRace = {
      hold() {
        const stale = [...records, {...otherRun, status:'running', contextPercent:88, estimatedCostUsd:9}]
        return new Promise(started => {
          snapshot = new Promise(resolve => {
            globalThis.statusRace.release = () => resolve(stale)
          })
          ipcMain.removeHandler('runs:list')
          ipcMain.handle('runs:list', () => { started(); return snapshot })
          sendChange()
        })
      },
      refresh(target) {
        snapshot = [...records, {...otherRun, status:'completed'}]
        if (target) snapshot.push({...records[0], ...target, id:'project-b1', messageId:'project-b1',
          prompt:'질문 B1', response:'답변 B1', status:'completed', contextPercent:42})
        sendChange()
      }
    }
    sendChange()
  }, [siblingRuns.find(run => run.steps.length), sibling])
  const statusSession = name => again.locator('nav').getByRole('button', {name, exact:true})
  const statusFields = again.locator('footer > span')
  await statusSession('상태 A').click()
  await again.locator('footer').getByText('컨텍스트 35%', {exact:true}).waitFor()
  assert.deepEqual(await statusFields.allTextContents(), ['실행 2건','대기 1건','컨텍스트 35%','0 토큰','예상 비용 0 USD'])
  await app.evaluate(() => globalThis.statusRace.hold())
  await statusSession('상태 B').click()
  await again.locator('footer').getByText('대기 1건', {exact:true}).waitFor()
  await app.evaluate(() => globalThis.statusRace.refresh())
  await again.locator('footer').getByText('대기 0건', {exact:true}).waitFor()
  const missingUsage = ['실행 0건','대기 0건','컨텍스트 미제공','토큰 미제공','예상 비용 미제공']
  assert.deepEqual(await statusFields.allTextContents(), missingUsage)
  async function releaseLateResponse() {
    await app.evaluate(() => globalThis.statusRace.release())
    await again.evaluate(async () => {
      await window.moon.listRuns()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
  }
  await releaseLateResponse()
  assert.deepEqual(await statusFields.allTextContents(), missingUsage)

  await statusSession('상태 A').click()
  await again.locator('footer').getByText('컨텍스트 35%', {exact:true}).waitFor()
  await app.evaluate(() => globalThis.statusRace.hold())
  await statusSession(project).click()
  await again.locator('main header span').getByText(project, {exact:true}).waitFor()
  await app.evaluate((_, target) => globalThis.statusRace.refresh(target), {project, sessionId})
  await again.locator('footer').getByText('컨텍스트 42%', {exact:true}).waitFor()
  async function checkProjectB() {
    assert.deepEqual(await again.locator('nav button.active').allTextContents(), [project, '질문 B1'])
    assert.deepEqual(await again.locator('main header span, main header strong').allTextContents(), [project, '질문 B1'])
    assert.deepEqual(await again.locator('main article .prompt, main article .answer').allTextContents(), ['질문 B1', '답변 B1'])
    const selection = again.getByLabel('실행 선택', {exact:true})
    assert.equal(await selection.inputValue(), 'project-b1')
    assert.deepEqual(await selection.locator('option').allTextContents(), ['1. [완료] 질문 B1'])
    assert.deepEqual(await statusFields.allTextContents(), ['실행 0건','대기 0건','컨텍스트 42%','0 토큰','예상 비용 0 USD'])
  }
  await checkProjectB()
  await releaseLateResponse()
  await checkProjectB()

  const mixed = '한글English1'.repeat(30)
  assert.equal(mixed.length, 300)
  const editor = again.locator('main textarea')
  await editor.fill(mixed)
  await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1080,680))
  await again.waitForFunction(() => innerWidth <= 1080)
  assert.equal(await editor.inputValue(), mixed)
  assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight))
  const layoutId = await again.getByLabel("실행 선택",{exact:true}).inputValue()
  const layoutBase = await again.evaluate(id => window.moon.listRuns().then(rows => rows.find(row => row.id === id)),layoutId)
  assert.ok(layoutBase)
  await app.evaluate(({ipcMain,BrowserWindow}, [base,prompt]) => {
    ipcMain.removeHandler('runs:list')
    ipcMain.handle('runs:list', () => ['queued',null,'constructor'].map((status,i) =>
      ({...base,id:'layout-'+i,messageId:'layout-'+i,prompt,status,steps:[]})))
    BrowserWindow.getAllWindows()[0].webContents.send('moon:changed')
  }, [layoutBase,mixed])
  const panel = again.locator('aside')
  const runPicker = panel.getByLabel('실행 선택')
  await runPicker.locator('option[value="layout-2"]').waitFor({state:'attached'})
  assert.equal(await runPicker.locator('option').filter({hasText:'상태 미상'}).count(),2)
  await runPicker.selectOption('layout-0')
  await panel.locator('header .queued svg.lucide-clock-3').waitFor()
  assert.equal(await panel.locator('header .badge').innerText(),'큐 대기')
  const paragraph = panel.locator('.runPrompt').first()
  assert.equal(await paragraph.innerText(),mixed)
  assert.ok(await paragraph.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
    el.clientHeight > 2 * parseFloat(getComputedStyle(el).lineHeight)))
  await runPicker.selectOption('layout-2')
  await panel.locator('header .unknown svg').waitFor()
  await panel.getByRole('button',{name:'결정사항'}).click()
  await panel.locator('.legend svg.lucide-message-circle-question-mark').waitFor()
  assert.equal(await panel.locator('.legend .badge').innerText(),'응답 대기')
  {
    const target = await again.evaluate(() => window.moon.createSession('결정 화면 검사'))
    await app.close()
    const db = new DatabaseSync(join(dir,'moon.sqlite'))
    try {
      const insert = db.prepare(`INSERT INTO decisions
        (id,sessionId,requestId,kind,status,title,reason,createdAt) VALUES (?,?,?,?,?,?,?,?)`)
      for (const [kind,status,reason] of [
        ['decision','waiting','독립 검수 필요'],['model','waiting','모델 변경 제안'],
        ['execution','waiting','명령 승인 필요'],['model','automatic','난이도 낮음 · 비용 낮음']
      ]) {
        const id='ui-'+kind+'-'+status
        insert.run(id,target.id,id,kind,status,'검수 작업',reason,Date.now())
      }
    } finally { db.close() }
    again = await open()
    await again.getByRole('button',{name:target.project,exact:true}).click()
    const side=again.locator('aside')
    await side.getByRole('button',{name:'결정사항',exact:true}).click()
    await side.getByText('응답 대기 3건',{exact:true}).waitFor()
    await side.getByText('모델 변경 · 자동 결정').waitFor()
    await side.getByText('난이도 낮음 · 비용 낮음').waitFor()
    const draft=again.locator('main textarea')
    await draft.fill('기존 초안')
    const question=side.locator('.decision').filter({hasText:'독립 검수 필요'})
    await question.getByText('대화에서 물어보기').click()
    await again.waitForFunction(()=>document.querySelector('main textarea').value.includes('ui-decision-waiting'))
    assert.match(await draft.inputValue(),/^기존 초안[\s\S]*독립 검수 필요/)
    assert.equal((await again.evaluate(id=>window.moon.decisions.list(id),target.id))
      .filter(row=>row.status==='waiting').length,3)
    await question.getByRole('button',{name:'승인',exact:true}).click()
    await side.getByText('응답 대기 2건',{exact:true}).waitFor()
    await side.getByText('실행 승인 · 응답 대기').waitFor()
    await side.locator('.decisionSettings summary').click()
    await side.getByLabel('Self Drive',{exact:true}).check()
    await side.getByText(/자동 모델 선택이 중단됩니다/).waitFor()
    await side.getByText('프로젝트 설정 저장').click()
    await side.getByText('설정을 저장했습니다.').waitFor()
    const saved=await again.evaluate(name=>window.moon.decisions.settings(name),target.project)
    assert.equal(saved.selfDrive,true)
    for (const [provider, presets] of Object.entries({
      openai:['ask','approveForMe','fullAccess'],
      anthropic:['ask','acceptEdits','approveForMe','fullAccess'],
      gemini:['ask','fullAccess']
    })) {
      const candidate=await again.evaluate(async provider=>{
        const models=await window.moon.listModels()
        return models.find(m=>m.provider===provider) ?? await window.moon.saveModel({
          provider,mode:'cli',model:'policy-test',temperature:0.5,maxTokens:200
        })
      },provider)
      const picker=again.getByLabel('실행 모델',{exact:true})
      await picker.selectOption(candidate.id)
      const menu=side.locator('.decisionSettings select')
      await again.waitForFunction(n=>document.querySelector('.decisionSettings select')?.options.length===n,presets.length)
      assert.deepEqual(await menu.locator('option').evaluateAll(items=>items.map(i=>i.value)),presets)
      assert.equal(await menu.inputValue(),'ask')
    }
    assert.deepEqual(saved.allowedModelIds,[])
    assert.deepEqual(saved.presets,{openai:'ask',anthropic:'ask',gemini:'ask'})
    assert.equal((await again.evaluate(name=>window.moon.decisions.settings(name),project)).selfDrive,false)
  }
  await app.close()
  {
    const restartDir = join(dir,'resume-restart')
    const before = await openLegacy(restartDir)
    const modelId = await before.evaluate(async () => (await window.moon.saveModel({
      provider:'openai', mode:'cli', model:'resume-test', temperature:0.5, maxTokens:200
    })).id)
    const count = await cliCalls()
    const holdFile = join(dir,'codex.hold')
    await writeFile(holdFile,'')
    const ids = []
    try {
      for (const prompt of ['호출 시작됨','유지할 작업','선택할 작업']) {
        ids.push(await before.evaluate(([id,text])=>window.moon.startRun(id,text,'home'),[modelId,prompt]))
      }
      await before.locator('footer').getByText('대기 2건').waitFor()
      const deadline = Date.now()+4000
      while(await cliCalls()===count && Date.now()<deadline) await delay(25)
      assert.equal(await cliCalls(),count+1)
      await app.close()
    } finally { await rm(holdFile,{force:true}) }
    const priorDb = new DatabaseSync(join(restartDir,'moon.sqlite'))
    const oldModel='00000000-0000-4000-8000-000000000012'
    const oldRun='00000000-0000-4000-8000-000000001212'
    try {
      priorDb.prepare("INSERT INTO models(id,provider,mode,model,temperature,maxTokens) VALUES (?,'openai','api','legacy',0,100)").run(oldModel)
      const prior=JSON.parse(priorDb.prepare('SELECT snapshot FROM runs WHERE id=?').get(ids[1]).snapshot)
      delete prior.resumeState
      delete prior.conversationProvider
      delete prior.messageId
      prior.response=''
      const stepIds=new Map(prior.steps.map(step=>[step.id,randomUUID()]))
      for(const step of prior.steps){
        step.id=stepIds.get(step.id)
        step.dependsOn=step.dependsOn.map(id=>stepIds.get(id))
      }
      Object.assign(prior,{id:oldRun,modelId:oldModel,prompt:'이전 버전 요청'})
      priorDb.prepare('INSERT INTO runs(id,snapshot) VALUES (?,?)').run(oldRun,JSON.stringify(prior))
    } finally { priorDb.close() }
    const after = await open(restartDir)
    const item = text => after.getByRole('region',{name:'미완료 작업'}).filter({hasText:text})
    const inspect = text=>item(text).getByRole('button',{name:'재개 전 확인'}).click()
    await inspect('이전 버전 요청')
    await item('이전 버전 요청').getByText(/CLI 모델을 다시 선택/).waitFor()
    assert.equal(await item('이전 버전 요청').getByRole('button',{name:'작업 재개'}).count(),0)
    await assert.rejects(after.evaluate(id=>window.moon.resumeRun(id,'home','내 프로젝트'),oldRun),/CLI 모델을 다시 선택/)
    await inspect('호출 시작됨')
    await item('호출 시작됨').getByText(/재개를 보류/).waitFor()
    await inspect('유지할 작업')
    await inspect('선택할 작업')
    await item('선택할 작업').getByText(/비용이 발생/).waitFor()
    assert.equal(await item('호출 시작됨').getByRole('button',{name:'작업 재개'}).count(),0)
    const records = () => after.evaluate(()=>window.moon.listRuns())
    const states = rows => ids.map(id=>rows.find(r=>r.id===id)?.resumeState)
    assert.deepEqual(states(await records()),['review','ready','ready'])
    assert.equal(await cliCalls(),count+1)
    const duplicate = () => after.evaluate(id=>window.moon.resumeRun(id,'home','내 프로젝트'),ids[2])
    await item('선택할 작업').getByRole('button',{name:'작업 재개'}).evaluate(button=>{
      button.click()
      button.click()
    })
    await assert.rejects(duplicate())
    const end = Date.now()+6000
    while ((await records()).find(r=>r.id===ids[2])?.status !== 'completed') {
      if (Date.now() >= end) assert.fail('선택한 대화 재개 시간 초과')
      await delay(50)
    }
    await assert.rejects(duplicate())
    await item('유지할 작업').getByRole('button',{name:'작업 재개'}).waitFor()
    const rows = await records()
    assert.equal(rows.length,4)
    assert.deepEqual(states(rows),['review','ready',undefined])
    assert.equal(await cliCalls(),count+2)
    await app.close()
  }
  {
    const view=await openLegacy(join(dir,'registration'))
    const id=await view.evaluate(async()=> (await window.moon.saveModel({provider:'openai',mode:'cli',model:'intent',temperature:0.5,maxTokens:200})).id)
    await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},changedFolder)
    await view.evaluate(()=>window.moon.workspace.choose('내 프로젝트'))
    await view.getByRole('button',{name:'결정사항',exact:true}).click()
    const approval=view.locator('.decision').filter({hasText:'CLI 격리 편집'}).filter({hasText:'응답 대기'})
    const cards=view.getByRole('region',{name:'등록 작업'})
    async function turn(prompt, kind, size) {
      const before=await cliCalls()
      const key=await view.evaluate(([id,prompt])=>window.moon.startRun(id,prompt,'home'),[id,prompt])
      const until=Date.now()+6000
      for(;;){
        const row=(await view.evaluate(()=>window.moon.listRuns())).find(r=>r.id===key)
        if(row?.status==='completed'){
          assert.equal(row.intent,kind)
          assert.equal(await cliCalls(),before+1)
          await view.waitForFunction(n=>document.querySelectorAll('[aria-label="등록 작업"]').length===n,size)
          return row.registration?.id
        }
        if(Date.now()>until)assert.fail(prompt)
        await delay(30)
      }
    }
    await turn('세션 인증은 어떻게 동작해?','answer',0)
    const registered=await turn('로그인 화면을 세션 인증으로 구현해줘.','create',1)
    await approval.waitFor({timeout:6000})
    await approval.locator('strong svg.lucide-message-circle-question-mark').waitFor()
    assert.equal(await approval.locator('strong').innerText(),'실행 승인 · 응답 대기')
    const permit=approval.getByRole('button',{name:'승인',exact:true})
    await approval.getByRole('button',{name:'거절',exact:true}).focus()
    await view.keyboard.press('Shift+Tab')
    assert.ok(await focusedOutline(permit))
    assert.equal(editCalls,0)
    await approval.getByRole('button',{name:'승인',exact:true}).click()
    await cards.filter({hasText:'변경 검토'}).waitFor({timeout:6000})
    assert.equal(editCalls,1)
    assert.equal(existsSync(join(changedFolder,'reviewed.txt')),false)
    await turn('설계만 정하자. 구현은 나중에.','design',1)
    const waiting=await turn('방식을 정해 로그인 구현','wait',2)
    assert.equal(await turn('세션으로 하자','resume',2),waiting)
    await cards.filter({hasText:'세션으로 로그인'}).waitFor()
    await approval.getByRole('button',{name:'거절',exact:true}).click()
    await cards.filter({hasText:'보류'}).waitFor({timeout:6000})
    await turn('잘못된 구조','invalid',2)
    assert.equal(editCalls,1)
    editCalls=0
    const setPolicy=(selfDrive,allowed,preset)=>view.evaluate(async([id,selfDrive,allowed,preset])=>{
      const name='내 프로젝트'
      const policy=await window.moon.decisions.settings(name)
      policy.selfDrive=selfDrive
      policy.allowedModelIds=allowed?[id]:[]
      policy.presets.openai=preset
      await window.moon.decisions.saveSettings(name,policy)
    },[id,selfDrive,allowed,preset])
    const create='로그인 화면을 세션 인증으로 구현해줘.'
    await setPolicy(true,false,'fullAccess')
    await turn(create,'create',3)
    await cards.filter({hasText:'보류'}).nth(1).waitFor()
    const records=()=>view.evaluate(()=>window.moon.decisions.list('home'))
    assert.equal((await records()).filter(r=>r.kind==='configure').length,1)
    await view.locator('.decision').filter({hasText:'허용 모델 목록이 비어'}).waitFor()
    await setPolicy(true,true,'ask')
    await turn(create,'create',4)
    await approval.waitFor()
    const chosen=(await records()).find(r=>r.kind==='model' && r.status==='automatic')
    assert.equal(chosen.modelId,id)
    assert.match(chosen.reason,/intent/)
    await approval.getByRole('button',{name:'거절',exact:true}).click()
    await cards.filter({hasText:'보류'}).nth(2).waitFor()
    assert.equal((await records()).filter(r=>r.kind==='configure').length,1)
    assert.equal(editCalls,0)
    await view.locator('.decision').filter({hasText:'요청 시점 설정 모델'}).waitFor()
    await setPolicy(false,true,'approveForMe')
    const root=await turn(create,'create',5)
    await approval.waitFor()
    assert.equal(editCalls,0)
    await view.evaluate(runId=>window.moon.budget.save({project:'내 프로젝트',runId,period:'task',unit:'tokens',amount:1,enabled:true}),root)
    await approval.getByRole('button',{name:'승인',exact:true}).click()
    await cards.filter({hasText:'보류'}).nth(3).waitFor()
    assert.equal(editCalls,0)
    // A registration keeps its id across changes, but each edit belongs to one source turn.
    await setPolicy(false,true,'ask')
    const project='내 프로젝트'
    const consent=await view.evaluate(([p,modelId])=>window.moon.workspace.confirmReview(p,
      {modelId,provider:'openai',model:'intent',scope:'diff'}),[project,id])
    const reviewApproval=view.locator('.decision').filter({hasText:'메인 검수'}).filter({hasText:'응답 대기'})
    for(const phase of ['waiting','PASS','FAIL']){
      await cards.filter({hasText:'변경 검토'}).waitFor()
      const rows=await view.evaluate(()=>window.moon.listRuns())
      const task=rows.find(r=>r.registration?.id===registered).registration
      assert.equal(task.status,'review')
      const child=rows.find(r=>r.messageId===registered && r.revisionId===task.sourceId)
      const review=await view.evaluate(args=>window.moon.orchestration.review(...args),[project,child.id])
      const inspect=()=>view.evaluate(args=>window.moon.orchestration.inspect(...args),
        [project,child.id,review.revision,JSON.stringify(consent)])
      const sent=Promise.withResolvers()
      const reply=Promise.withResolvers()
      let calls=0
      inspectionReply=()=>{calls++;sent.resolve();return reply.promise}
      const result=assert.rejects(inspect(),/요구사항이 변경/)
      const approveReview=()=>reviewApproval.getByRole('button',{name:'승인',exact:true}).click()
      await reviewApproval.waitFor()
      if(phase!=='waiting'){
        await approveReview()
        assert.ok(await Promise.race([sent.promise.then(()=>true),delay(6000,false,{ref:false})]),'검수 전송 시간 초과')
      }
      assert.equal(await turn('로그인 변경 '+phase,'change',5),registered)
      if(phase==='waiting')await approveReview()
      reply.resolve(phase==='FAIL'?'FAIL':'PASS')
      await result
      await assert.rejects(inspect(),/요구사항이 변경/)
      assert.equal(calls,Number(phase!=='waiting'))
      const dashboard=await view.evaluate(project=>window.moon.dashboard({project,from:0,to:Date.now()+1}),project)
      const details=dashboard.requests.find(row=>row.requestId===registered).details
      assert.equal(details.filter(row=>row.runId===child.id && row.kind==='review').length,calls)
      const finish=action=>view.evaluate(args=>window.moon.orchestration.finish(...args),[project,child.id,review.revision,action])
      await assert.rejects(finish('apply'),/요구사항이 변경/)
      await finish('discard')
      await approval.getByRole('button',{name:phase==='FAIL'?'거절':'승인',exact:true}).click()
    }
    assert.equal(editCalls,2)
    editCalls=0
    inspectionReply='PASS'
    await app.close()
  }
  const budgetDir = join(dir, 'budget-restart')
  const setup = await openLegacy(budgetDir)
  const daily = { project: null, period: 'day', unit: 'usd', enabled: true, amount: 5, thresholds: [65, 100] }
  assert.deepEqual(await setup.evaluate(() => window.moon.budget.list()), [])
  await setup.evaluate(limit => window.moon.budget.save(limit), daily)
  for (const invalid of [{ project: '' }, { period: 'week' }, { unit: 'cost' }, { thresholds: [101] }]) {
    await assert.rejects(setup.evaluate(limit => window.moon.budget.save(limit), { ...daily, ...invalid }))
  }
  const cli = await setup.evaluate(() => window.moon.saveModel({
    provider: 'openai', mode: 'cli', model: 'budget-test', temperature: 0.5, maxTokens: 200
  }))
  await app.close()
  const legacyId = '00000000-0000-4000-8000-000000000053'
  const legacyRow = db => db.prepare('SELECT * FROM models WHERE id=?').get(legacyId)
  let beforeLegacy
  const fixtureDb = new DatabaseSync(join(budgetDir, 'moon.sqlite'))
  try {
    fixtureDb.prepare(`INSERT INTO models (id,provider,mode,model,temperature,maxTokens,secret)
      VALUES (?,'openai','api','legacy',0.7,200,X'00FF53')`).run(legacyId)
    fixtureDb.prepare("INSERT INTO agent_defaults VALUES ('대화',?)").run(legacyId)
    beforeLegacy = legacyRow(fixtureDb)
    fixtureDb.prepare('INSERT INTO call_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('budget-call', '내 프로젝트', 'budget-original', cli.id, 'openai', Date.now(), 10, 'cli', null, null)
  } finally { fixtureDb.close() }
  const beforeLegacyCalls = await calls('codex')
  const budgetPage = await open(budgetDir)
  await budgetPage.getByRole('alert').filter({hasText:/CLI 모델로 다시 선택/}).waitFor()
  await budgetPage.getByLabel('요청',{exact:true}).fill('구형 기본값')
  assert.ok(await budgetPage.getByLabel('보내기').isDisabled())
  assert.deepEqual(await budgetPage.evaluate(() => window.moon.listModels()), [cli])
  await assert.rejects(budgetPage.evaluate(() => window.moon.startRun('', '구형 기본값')), /다시 선택/)
  await assert.rejects(budgetPage.evaluate(id => window.moon.testModel(id),legacyId), /다시 선택/)
  await assert.rejects(budgetPage.evaluate(id => window.moon.removeModel(id),legacyId), /다시 선택/)
  await assert.rejects(budgetPage.evaluate(m => window.moon.saveModel(m),{...cli,id:legacyId}), /다시 선택/)
  assert.equal(await calls('codex'),beforeLegacyCalls)
  await budgetPage.getByLabel('실행 모델',{exact:true}).selectOption(cli.id)
  await budgetPage.getByRole('alert').filter({hasText:/CLI 모델로 다시 선택/}).waitFor({state:'hidden'})
  assert.deepEqual(await budgetPage.evaluate(() => window.moon.budget.list()), [daily])
  await budgetPage.evaluate(() => {
    window.budgetAlerts = []
    window.stopBudgetAlerts = window.moon.budget.onAlert(alert => window.budgetAlerts.push(alert))
  })
  async function waitForBudgetCompletion(id) {
    for (let n=0;n<120;n++) {
      const status = await budgetPage.evaluate(async id=>(await window.moon.listRuns()).find(r=>r.id===id)?.status,id)
      if (status === 'completed') return
      assert.ok(['queued','running'].includes(status), String(status))
      await delay(50)
    }
    assert.fail('예산 재개 후 완료 대기 시간 초과')
  }
  let callsBefore = await readFile(join(dir, 'codex.calls'), 'utf8')
  for (const unit of ['tokens', 'subscription']) {
    const limit = { ...daily, unit, amount: 10 }
    await budgetPage.evaluate(value => window.moon.budget.save(value), limit)
    const paused = await budgetPage.evaluate(id => window.moon.startRun(id, '예산 검사'), cli.id)
    await budgetPage.waitForFunction(unit => window.budgetAlerts.some(alert =>
      alert.limit.unit === unit && (unit === 'tokens'
        ? alert.used === 10 && alert.threshold === 100
        : alert.used === null && alert.threshold === null)), unit)
    await assert.rejects(budgetPage.evaluate(id => window.moon.budget.resume(id), paused))
    assert.equal(await readFile(join(dir, 'codex.calls'), 'utf8'), callsBefore)
    if (unit === 'subscription') {
      await budgetPage.locator('aside').getByRole('button',{name:'결정사항',exact:true}).click()
      const request=budgetPage.getByRole('region',{name:'사용량 확인 요청'})
      await request.getByText(/일별 · CLI 구독 사용량/).waitFor({timeout:5000})
      await request.getByRole('button',{name:'예산 확인'}).click()
      await budgetPage.keyboard.press('Escape')
      await assert.rejects(budgetPage.evaluate(id=>window.moon.budget.resume(id),paused))
      await request.getByLabel('CLI 구독 사용량 보정값').fill('2')
      await request.getByRole('button',{name:'보정값 저장'}).click()
      await request.getByText(/보정값을 저장했습니다/).waitFor({timeout:5000})
      await assert.rejects(budgetPage.evaluate(()=>window.moon.budget.correct('budget-call','subscription',3)))
      assert.equal((await budgetPage.evaluate(()=>window.moon.listRuns())).find(r=>r.id===paused).status,'queued')
      assert.equal(await readFile(join(dir,'codex.calls'),'utf8'),callsBefore)
      const otherLimit = { ...daily, unit:'tokens', amount:10 }
      await budgetPage.evaluate(value => window.moon.budget.save(value), otherLimit)
      await assert.rejects(budgetPage.evaluate(id=>window.moon.budget.resume(id),paused))
      assert.equal(await readFile(join(dir,'codex.calls'),'utf8'),callsBefore)
      await budgetPage.evaluate(value => window.moon.budget.save(value), {...otherLimit,enabled:false})
      await budgetPage.evaluate(id=>window.moon.budget.resume(id),paused)
      await waitForBudgetCompletion(paused)
      await assert.rejects(budgetPage.evaluate(id=>window.moon.budget.resume(id),paused))
      assert.equal((await budgetPage.evaluate(()=>window.moon.listRuns())).find(r=>r.id===paused)?.status,"completed")
      const after = await readFile(join(dir,'codex.calls'),'utf8')
      assert.equal(after.slice(callsBefore.length).trim().split("\n").filter(Boolean).length,1)
      callsBefore = after
    } else await budgetPage.evaluate(id => window.moon.cancelRun(id), paused)
    await budgetPage.evaluate(value => window.moon.budget.save(value), { ...limit, enabled: false })
  }
  const hold = { ...daily, unit:'tokens', amount:10 }
  await budgetPage.evaluate(value => window.moon.budget.save(value), hold)
  const held = await budgetPage.evaluate(id=>window.moon.startRun(id,'한도 해제 후 단일 재개'),cli.id)
  await budgetPage.getByRole('button',{name:'예산 설정'}).click()
  const modal = budgetPage.getByRole('dialog',{name:'예산 설정'})
  await modal.getByText(/UTC/).first().waitFor({timeout:5000})
  await modal.getByLabel('적용 범위').selectOption('app')
  await modal.getByLabel('기간').selectOption('day')
  const tokenLimit = modal.getByRole('form',{name:'토큰',exact:true})
  await tokenLimit.getByText('한도 도달 · 다음 호출 차단',{exact:true}).waitFor()
  const resume = modal.getByRole('button',{name:'예산 재검사 후 재개'})
  await resume.click()
  await modal.getByText(/재개할 수 없습니다/).waitFor()
  assert.equal(await readFile(join(dir,'codex.calls'),'utf8'), callsBefore)
  await tokenLimit.getByRole('checkbox').uncheck()
  await tokenLimit.getByRole('button',{name:'저장'}).click()
  await modal.getByText(/한도를 저장했습니다/).waitFor()
  await resume.click()
  await waitForBudgetCompletion(held)
  await assert.rejects(budgetPage.evaluate(id=>window.moon.budget.resume(id),held))
  assert.equal((await readFile(join(dir,'codex.calls'),'utf8')).slice(callsBefore.length).trim().split("\n").filter(Boolean).length,1)
  await budgetPage.evaluate(() => window.stopBudgetAlerts())
  await modal.getByRole('button',{name:'닫기'}).click()
  for (const provider of ['openai','anthropic','gemini']) {
    const probe = await budgetPage.evaluate(provider=>window.moon.saveModel({
      provider, mode:'cli', model:'mock-probe', temperature:0, maxTokens:50
    }),provider)
    assert.match(await budgetPage.evaluate(id=>window.moon.testModel(id),probe.id), /로그인.*확인하지 않았습니다/)
    assert.equal(await budgetPage.evaluate(id=>window.moon.testModel(id,true),probe.id),'연결 성공')
  }
  const legacyDb = new DatabaseSync(join(budgetDir, 'moon.sqlite'),{readOnly:true})
  try {
    assert.deepEqual(legacyRow(legacyDb),beforeLegacy)
  } finally { legacyDb.close() }
  { // The decision tab resumes the existing child. Its changes outlive Electron.
  await app.evaluate(({dialog},path)=>{
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[path]})
    dialog.showMessageBox = async () => { throw new Error('편집 승인은 결정사항 탭에서만 처리합니다.') }
  },changedFolder)
  const projectName = '내 프로젝트'
  assert.equal(await budgetPage.evaluate(name=>window.moon.workspace.choose(name),projectName),changedFolder)
  const edit = () => budgetPage.evaluate(([name,id])=>window.moon.orchestration.edit(name,id),[projectName,held])
  await budgetPage.getByLabel('실행 모델',{exact:true}).selectOption(cli.id)
  await budgetPage.getByRole('button',{name:'결정사항',exact:true}).click()
  const card = budgetPage.locator('.decision').filter({hasText:'CLI 격리 편집'}).filter({hasText:'응답 대기'})
  const records = view => view.evaluate(()=>window.moon.decisions.list('home'))
  assert.equal(editCalls,0)
  const reports = view => view.evaluate(name => window.moon.orchestration.pendingReports(name), projectName)
  await budgetPage.evaluate(() => {
    window.reportIds = []
    window.stopReports = window.moon.orchestration.onReport(id => window.reportIds.push(id))
  })
  const refused = assert.rejects(edit(),/취소/)
  await card.getByRole('button',{name:'거절',exact:true}).click()
  await refused
  const preset = value => budgetPage.evaluate(async ([name,value]) => {
    const policy = await window.moon.decisions.settings(name)
    policy.presets.openai=value
    return window.moon.decisions.saveSettings(name,policy)
  },[projectName,value])
  await assert.rejects(preset('acceptEdits'))
  await preset('approveForMe')
  const verification = enabled => budgetPage.evaluate(([name,enabled]) =>
    window.moon.workspace.saveVerification(name,{enabled,file:'/bin/test',args:['-f','reviewed.txt']}),[projectName,enabled])
  await verification(true)
  const finished = Promise.allSettled([edit(),edit()])
  await card.getByText('대화에서 물어보기').click()
  const pending = (await records(budgetPage)).find(row=>row.kind==='execution' && row.status==='waiting')
  assert.ok(pending?.reason.includes(held))
  await budgetPage.waitForFunction(id=>document.querySelector('main textarea').value.includes(id),pending.id)
  const draft = await budgetPage.getByLabel('요청',{exact:true}).inputValue()
  assert.ok(draft.includes(pending.id) && draft.includes(pending.reason))
  await budgetPage.getByLabel('보내기').click()
  await budgetPage.waitForFunction(async prompt => (await window.moon.listRuns()).some(row=>
    row.prompt===prompt && row.status==='completed' && row.response.trim()==='mock-response'),draft)
  await budgetPage.locator('main article').filter({hasText:pending.id})
    .locator('.answer').filter({hasText:'mock-response'}).waitFor()
  const explanation = await cliInput()
  assert.ok(explanation.includes(draft))
  assert.equal((await records(budgetPage)).find(row=>row.id===pending.id)?.status,'waiting')
  assert.equal(editCalls,0)
  await card.getByRole('button',{name:'승인',exact:true}).click()
  const command = budgetPage.locator('.decision').filter({hasText:'검증 명령 실행'}).filter({hasText:'응답 대기'})
  await command.getByRole('button',{name:'승인',exact:true}).click({timeout:6000})
  const actions = await finished
  await verification(false)
  assert.equal(editCalls,1)
  assert.equal(actions.filter(r=>r.status==='fulfilled').length,1,JSON.stringify(actions))
  const children = (await budgetPage.evaluate(()=>window.moon.listRuns())).filter(r=>r.messageId===held && r.id!==held)
  assert.deepEqual(children.map(r=>r.status).sort(),['completed','failed'])
  const child = children.find(r=>r.status==='completed')
  assert.equal(child.id,pending.id)
  assert.equal((await records(budgetPage)).find(row=>row.id===child.id).status,'approved')
  await assert.rejects(budgetPage.evaluate(id=>window.moon.decisions.respond('home',id,'approve'),child.id))
  await preset('fullAccess')
  await edit()
  assert.ok((await records(budgetPage)).some(row=>row.kind==='execution' && row.status==='automatic'))
  const extra = (await budgetPage.evaluate(()=>window.moon.listRuns())).find(r=>r.messageId===held && r.id!==child.id && r.status==='completed')
  assert.ok(extra)
  const received = await reports(budgetPage)
  assert.deepEqual(received.map(row=>row.kind), ['decision','decision','completed','completed'])
  assert.ok(received.every(row=>row.messageId===held && row.sessionId==='home' && row.processed===0))
  assert.ok(received[1].text.includes(child.id))
  assert.match(received.at(-2).text,/검증 명령 통과/)
  assert.match(received.at(-1).text,/검증 꺼짐/)
  assert.ok(received.slice(-2).every(row=>row.text.includes('메인 검수 보류')))
  await budgetPage.waitForFunction(n => window.reportIds.length >= n, received.length)
  assert.deepEqual(await budgetPage.evaluate(()=>window.reportIds), received.map(row=>row.id))
  await budgetPage.evaluate(()=>window.stopReports())
  const reviewCount=await cliCalls()
  await budgetPage.getByRole('button',{name:'변경사항',exact:true}).click()
  const selectReview=async id=>{
    await budgetPage.getByLabel('실행 선택',{exact:true}).selectOption(id)
    await budgetPage.getByLabel('검수 모델',{exact:true}).selectOption(cli.id)
  }
  const reviewButton=name=>budgetPage.getByRole('button',{name,exact:true}).click()
  await selectReview(extra.id)
  await budgetPage.getByLabel('전송 범위').selectOption('diff')
  await reviewButton('설정 취소')
  await assert.rejects(budgetPage.evaluate(([p,id])=>window.moon.orchestration.inspect(p,id,'invalid','{}'),[projectName,extra.id]))
  await selectReview(extra.id)
  await budgetPage.getByLabel('전송 범위').selectOption('paths')
  await reviewButton('검수 설정 확인 및 저장')
  await budgetPage.getByText(/검수 설정 저장됨/).waitFor()
  assert.equal(await cliCalls(),reviewCount)
  await reviewButton('메인 검수 요청')
  await budgetPage.getByText(/파일 목록만 검수 통과/).waitFor({timeout:8000})
  assert.deepEqual(JSON.parse((await cliInput()).split('\n').at(-1)),[{path:'reviewed.txt'}])
  await selectReview(child.id)
  await budgetPage.getByLabel('전송 범위').selectOption('diff')
  await reviewButton('검수 설정 확인 및 저장')
  await budgetPage.getByText(/검수 설정 저장됨/).waitFor()
  const storedScope=await budgetPage.evaluate(p=>window.moon.workspace.getReviewConsent(p),projectName)
  await assert.rejects(budgetPage.evaluate(args=>window.moon.orchestration.inspect(...args),
    [projectName,child.id,'stale',JSON.stringify(storedScope)]))
  await preset('ask')
  await reviewButton('메인 검수 요청')
  await reviewButton('결정사항')
  const inspectCard=budgetPage.locator('.decision').filter({hasText:'메인 검수'}).filter({hasText:'응답 대기'})
  await inspectCard.waitFor()
  assert.equal(await cliCalls(),reviewCount+1)
  await inspectCard.getByRole('button',{name:'승인',exact:true}).click()
  await reviewButton('변경사항')
  await budgetPage.getByLabel('실행 선택',{exact:true}).selectOption(child.id)
  await budgetPage.getByText(/변경 diff 검수 통과/).waitFor({timeout:8000})
  assert.match((await cliInput()),/한도 해제 후 단일 재개/)
  assert.equal(await cliCalls(),reviewCount+2)
  await preset('fullAccess')
  const readChildReview=()=>budgetPage.evaluate(args=>window.moon.orchestration.review(...args),[projectName,child.id])
  const beforeRework=await readChildReview()
  const childDiff=budgetPage.locator('details > pre').filter({hasText:'한도 해제 후 단일 재개'})
  assert.equal(await childDiff.textContent(),beforeRework.changes[0].diff)
  await reviewButton('반영')
  const applyConfirmation=budgetPage.getByRole('button',{name:'반영 확인',exact:true})
  await applyConfirmation.waitFor()
  const childEdits=editCalls
  const reviewedVersions=[]
  inspectionReply=input=>{
    const changes=JSON.parse(input.split('\n').at(-1))
    reviewedVersions.push(changes)
    return changes[0].diff.includes('reworked')?'PASS':'FAIL'
  }
  await reviewButton('메인 검수 요청')
  const revisedDiff=childDiff.filter({hasText:'reworked'})
  await revisedDiff.waitFor({timeout:15000})
  const afterRework=await readChildReview()
  const editDb = new DatabaseSync(join(budgetDir,'moon.sqlite'),{readOnly:true})
  try {
    assert.equal(editDb.prepare(`SELECT count(*) AS n FROM call_usage JOIN call_details USING(call_id)
      WHERE run_id=? AND kind='child' AND tokens=23`).get(child.id).n,1)
  } finally { editDb.close() }
  assert.notEqual(afterRework.revision,beforeRework.revision)
  assert.deepEqual(reviewedVersions,[beforeRework.changes,afterRework.changes])
  const checkReworked=async()=>{
    await budgetPage.getByText(/변경 diff 검수 통과/).waitFor({timeout:8000})
    assert.equal(await revisedDiff.textContent(),afterRework.changes[0].diff)
    assert.equal(await applyConfirmation.count(),0)
    await budgetPage.getByRole('button',{name:'반영',exact:true}).waitFor()
    assert.equal(editCalls,childEdits+1)
    assert.equal(await cliCalls(),reviewCount+4)
  }
  await checkReworked()
  const displayedDiff=await revisedDiff.elementHandle()
  await reviewButton('다시 조회')
  await displayedDiff.waitForElementState('hidden')
  await checkReworked()
  const reworkedContent='한도 해제 후 단일 재개reworked\n'
  const inspectAgain=async id=>{
    const v=await budgetPage.evaluate(args=>window.moon.orchestration.review(...args),[projectName,id])
    return budgetPage.evaluate(args=>window.moon.orchestration.inspect(...args),[projectName,id,v.revision,JSON.stringify(storedScope)])
  }
  const editsBeforeReview=editCalls
  inspectionReply='UNKNOWN'
  await assert.rejects(inspectAgain(child.id),/불명확/)
  await assert.rejects(inspectAgain(child.id),/재작업 상태/)
  assert.equal(editCalls,editsBeforeReview)
  inspectionReply='FAIL'
  await verification(true)
  const exhausted=assert.rejects(inspectAgain(extra.id),/재작업 한도 도달/)
  await delay(100)
  await assert.rejects(inspectAgain(extra.id),/검수 중/)
  await exhausted
  await verification(false)
  await assert.rejects(inspectAgain(extra.id),/재작업 상태/)
  assert.equal(editCalls,editsBeforeReview+2)
  assert.equal(await cliCalls(),reviewCount+8)
  const attributed = () => budgetPage.evaluate(project=>window.moon.dashboard({project,from:0,to:Date.now()+1}),projectName)
  const report = await attributed()
  const details = report.requests.find(item=>item.requestId===held).details
  assert.equal(new Set(details.map(row=>row.callId)).size,details.length)
  assert.ok(details.some(row=>row.runId===held && row.kind==='original'))
  const edited = details.filter(row=>row.runId===extra.id)
  assert.equal(edited.filter(row=>row.kind==='review').length,4)
  assert.equal(edited.filter(row=>row.kind==='child').length,3)
  assert.ok(!report.unlinked.some(row=>row.runId===extra.id))
  assert.deepEqual((await attributed()).requests.find(item=>item.requestId===held).details,details)
  await reviewButton('결정사항')
  await budgetPage.locator('.decision').filter({hasText:'재작업 한도 도달'}).waitFor()
  inspectionReply='PASS'
  const discardArgs = [projectName,extra.id]
  const second = await budgetPage.evaluate(args=>window.moon.orchestration.review(...args),discardArgs)
  await budgetPage.evaluate(args=>window.moon.orchestration.finish(...args),[...discardArgs,second.revision,'discard'])
  const target = join(changedFolder,'reviewed.txt')
  assert.equal(existsSync(target),false)
  await app.close()
  const reopened = await open(budgetDir)
  assert.deepEqual(await reports(reopened), received)
  const processReport = (name,id) => reopened.evaluate(args=>window.moon.orchestration.markProcessed(...args),[name,id])
  await assert.rejects(processReport(projectName,0))
  assert.equal(await processReport('다른 프로젝트',received[0].id),false)
  assert.equal(await processReport(projectName,received[0].id),true)
  assert.equal(await processReport(projectName,received[0].id),false)
  assert.deepEqual(await reports(reopened),received.slice(1))
  const reviewArgs = [projectName,child.id]
  const pendingReview = await reopened.evaluate(args=>window.moon.orchestration.review(...args),reviewArgs)
  assert.equal(pendingReview.changes.length,1)
  assert.deepEqual(pendingReview.changes,afterRework.changes)
  assert.equal(existsSync(target),false)
  const applyEdit = () => reopened.evaluate(args=>window.moon.orchestration.finish(...args),[...reviewArgs,pendingReview.revision,'apply'])
  await assert.rejects(applyEdit(),/충돌/)
  assert.equal(await readFile(baseFile,'utf8'),'pending-0')
  assert.equal(existsSync(target),false)
  await writeFile(baseFile,'before')
  await applyEdit()
  assert.equal(await readFile(target,'utf8'),reworkedContent)
  assert.equal(await readFile(join(changedFolder,'unrelated'),'utf8'),'keep')
  // Plan review and per-task permissions are independent.
  const beforePlan = editCalls
  const policyForPlan = (automatic, preset) => reopened.evaluate(async ([name,automatic,preset,id])=>{
    const policy = await window.moon.decisions.settings(name)
    policy.selfDrive = automatic
    policy.allowedModelIds = [id]
    policy.presets.openai = preset
    await window.moon.decisions.saveSettings(name,policy)
  },[projectName,automatic,preset,cli.id])
  await policyForPlan(false,'ask')
  await reopened.getByRole('button',{name:'변경사항',exact:true}).click()
  await reopened.getByLabel('실행 선택',{exact:true}).selectOption(held)
  await reopened.getByRole('button',{name:'작업 계획 요청'}).click()
  await reopened.getByRole('button',{name:'결정사항',exact:true}).click()
  const planCard = reopened.locator('.decision').filter({hasText:'하위 작업 계획 확인'})
  await planCard.getByText(/planned-one.*planned-two/s).waitFor()
  assert.equal(editCalls,beforePlan)
  async function checkGuidance(cards, count) {
    const allWaiting=(await records(reopened)).filter(row=>row.status==='waiting')
    const waiting=allWaiting.filter(row=>count===1?row.title==='하위 작업 계획 확인':row.title.startsWith('CLI 격리 편집'))
    assert.equal(waiting.length,count)
    await reopened.locator('.decisions').getByText('응답 대기 '+allWaiting.length+'건',{exact:true}).waitFor()
    const badge=reopened.getByRole('button',{name:'결정사항',exact:true}).locator('.pending')
    assert.ok(Number(await badge.innerText())>=allWaiting.length)
    for (const row of waiting) {
      const card=cards.filter({hasText:row.title})
      assert.ok(row.reason.trim())
      assert.ok((await card.innerText()).includes(row.reason.trim()))
      await card.getByText(/^승인하면/).waitFor()
      await card.getByText(/^거절하면/).waitFor()
      await card.getByText(/승인을 추천합니다[.] .+/).waitFor()
    }
    const nav=reopened.locator('nav.sidebar')
    const original=(await nav.locator('button.active').last().innerText()).trim()
    await nav.getByLabel('새 대화',{exact:true}).click()
    await cards.first().locator('button').first().waitFor({state:'detached'})
    await reopened.getByRole('button',{name:'결정사항',exact:true}).click()
    for (const row of waiting) {
      const sibling=reopened.locator('.sharedDecision').filter({hasText:row.title})
      await sibling.getByText(/응답 대기/).waitFor()
      assert.equal(await sibling.locator('button,p').count(),0)
      assert.ok(!(await sibling.innerText()).includes(row.reason.trim()))
      assert.doesNotMatch(await sibling.innerText(),/추천|승인하면|거절하면/)
    }
    await nav.getByRole('button',{name:original,exact:true}).click()
    await reopened.getByRole('button',{name:'결정사항',exact:true}).click()
    await cards.first().locator('button').first().waitFor()
  }
  await checkGuidance(planCard,1)
  const savedPlan = await mkdtemp(join(dir,'plan-copy-'))
  const planDb = new DatabaseSync(join(budgetDir,'moon.sqlite'))
  try { planDb.prepare('VACUUM INTO ?').run(join(savedPlan,'moon.sqlite')) }
  finally { planDb.close() }
  const planId = (await records(reopened)).find(row=>row.status==='waiting' && row.title==='하위 작업 계획 확인').id
  const flowTab=reopened.getByRole('button',{name:'작업 흐름',exact:true})
  await flowTab.click()
  await reopened.getByText('계획 확인 대기 · 하위 작업 배정 전').waitFor({timeout:5000})
  assert.equal(editCalls,beforePlan)
  await reopened.getByRole('button',{name:'결정사항',exact:true}).click()
  await planCard.getByRole('button',{name:'승인',exact:true}).click()
  const approvals = reopened.locator('.decision').filter({hasText:'CLI 격리 편집'}).filter({hasText:'응답 대기'})
  await approvals.nth(1).waitFor()
  await checkGuidance(approvals,2)
  assert.equal(editCalls,beforePlan)
  for (const id of ['one','two']) {
    await approvals.filter({hasText:'planned-'+id}).getByRole('button',{name:'거절',exact:true}).click()
  }
  assert.equal(editCalls,beforePlan)
  await policyForPlan(true,'fullAccess')
  const plan = () => reopened.evaluate(args=>window.moon.orchestration.plan(...args),[projectName,held])
  const baseline = new Set((await reopened.evaluate(()=>window.moon.listRuns())).map(row=>row.id))
  await plan()
  assert.equal(editCalls,beforePlan+2)
  const branches = (await reopened.evaluate(()=>window.moon.listRuns())).filter(row=>!baseline.has(row.id))
  assert.equal(branches.length,2)
  assert.ok(branches.every(row=>row.messageId===held && row.status==='completed'))
  const seen = []
  for (const branch of branches) {
    const args = [projectName,branch.id]
    const review = await reopened.evaluate(args=>window.moon.orchestration.review(...args),args)
    seen.push(review.changes[0].diff.match(/planned-(one|two)/)[1])
    await reopened.evaluate(args=>window.moon.orchestration.finish(...args),[...args,review.revision,'discard'])
  }
  assert.deepEqual(seen.sort(),['one','two'])
  assert.equal(await readFile(target,'utf8'),reworkedContent)
  // A join gates on success only. Each CLI receives its own prompt and a fresh tree.
  const graphTask = (id,...dependsOn) => ({id,prompt:'planned-'+id,dependsOn})
  async function runGraph(tasks, expected, failed) {
    proposal.tasks = tasks
    const prior = new Set((await reopened.evaluate(()=>window.moon.listRuns())).map(row=>row.id))
    const count = editCalls
    if (failed) await assert.rejects(plan(),/편집 실패/)
    else await plan()
    const children = (await reopened.evaluate(()=>window.moon.listRuns())).filter(row=>!prior.has(row.id))
    assert.equal(editCalls-count,expected.length)
    assert.equal(children.length,expected.length)
    const steps = new Map()
    for (const child of children) {
      const args = [projectName, child.id]
      const review = await reopened.evaluate(args=>window.moon.orchestration.review(...args),args)
      assert.equal(review.changes.length,1)
      const additions = review.changes[0].diff.split('\n').filter(line=>line.startsWith('+') && !line.startsWith('+++'))
      assert.equal(additions.length,1)
      const id = additions[0].slice('+planned-'.length)
      assert.equal(additions[0],'+planned-'+id)
      steps.set(id,child.steps[0])
      await reopened.evaluate(args=>window.moon.orchestration.finish(...args),[...args,review.revision,'discard'])
    }
    await flowTab.click()
    await reopened.getByLabel('실행 선택',{exact:true}).selectOption(held)
    const graph=reopened.getByRole('region',{name:'하위 작업 관계'})
    for (const child of children) {
      const node=graph.locator('[data-run="'+child.id+'"]')
      await node.waitFor({timeout:5000})
      assert.deepEqual(await node.locator('[data-parent]').evaluateAll(nodes=>nodes.map(n=>n.dataset.parent)),child.steps[0].dependsOn)
      assert.match(await node.locator('button').first().innerText(),child.status==='completed'?/완료/:/실패/)
    }
    assert.deepEqual([...steps.keys()].sort(),expected)
    for (const [id,step] of steps) {
      assert.equal(step.status,id==='failure'?'failed':'completed')
      const parents = tasks.find(task=>task.id===id).dependsOn.map(key=>steps.get(key))
      assert.deepEqual(step.dependsOn,parents.map(parent=>parent.id))
      assert.ok(parents.every(parent=>parent.endedAt<=step.startedAt))
    }
    assert.equal(await readFile(target,'utf8'),reworkedContent)
  }
  await runGraph([graphTask('a'),graphTask('b','a'),graphTask('c','a'),graphTask('d','b','c')],
    ['a','b','c','d'],false)
  await runGraph([graphTask('root'),graphTask('failure','root'),graphTask('independent','root'),graphTask('blocked','failure','independent')],
    ['failure','independent','root'],true)
  proposal.tasks = [graphTask('one'),graphTask('one')]
  await assert.rejects(plan(),/작업 ID/)
  assert.equal(editCalls,beforePlan+9)
  const usageDb = new DatabaseSync(join(budgetDir,'moon.sqlite'),{readOnly:true})
  try {
    const calls = usageDb.prepare('SELECT tokens FROM call_usage WHERE run_id=?').all(held)
    assert.equal(calls.length,6) // original, four valid plans and one rejected proposal
    assert.ok(calls.every(row=>row.tokens===null))
  } finally { usageDb.close() }
  await policyForPlan(false,'fullAccess')
  // Interrupt a real sandboxed process after a write and before it returns.
  await writeFile(join(dir,'codex'), `#!/bin/bash
/bin/cat > interrupted.txt
/bin/sleep 60
`, {mode:0o700})
  const inFlight = reopened.evaluate(args=>window.moon.orchestration.edit(...args),[projectName,held]).catch(()=>{})
  const inspection = new DatabaseSync(join(budgetDir,'moon.sqlite'),{readOnly:true})
  let interrupted
  try {
    for(let attempt=0;attempt<120;attempt++) {
      interrupted=inspection.prepare('SELECT path,runId FROM pending_reviews').get()
      if(interrupted && existsSync(join(interrupted.path,'interrupted.txt'))) break
      await delay(50)
    }
    assert.ok(interrupted && existsSync(join(interrupted.path,'interrupted.txt')))
    await app.close()
    await inFlight
    const call=inspection.prepare('SELECT * FROM call_usage WHERE run_id=?').all(interrupted.runId)
    assert.equal(call.length,1)
    assert.equal(call[0].tokens,null)
    assert.equal(JSON.parse(inspection.prepare('SELECT snapshot FROM runs WHERE id=?').get(interrupted.runId).snapshot).status,'cancelled')
    const restoredPage=await open(budgetDir)
    const checkpoint = await restoredPage.evaluate(args=>window.moon.inspectResume(...args),[interrupted.runId,'home',projectName])
    assert.equal(checkpoint.state,'review')
    assert.deepEqual(checkpoint.files,['interrupted.txt'])
    await assert.rejects(restoredPage.evaluate(args=>window.moon.resumeRun(...args),[interrupted.runId,'home',projectName]))
    const afterInterrupt = await reports(restoredPage)
    assert.deepEqual(afterInterrupt.slice(0,received.length-1),received.slice(1))
    assert.deepEqual(afterInterrupt.slice(received.length-1,-3).map(row=>row.kind),['decision','decision',...Array(7).fill('completed')])
    assert.deepEqual(afterInterrupt.slice(-3,-1).map(row=>row.kind).sort(),['completed','error'])
    assert.equal(afterInterrupt.at(-1).kind,'error')
    const review=await restoredPage.evaluate(args=>window.moon.orchestration.review(...args),[projectName,interrupted.runId])
    assert.equal(review.changes[0].path,'interrupted.txt')
    assert.equal(inspection.prepare('SELECT count(*) AS n FROM pending_reviews').get().n,1)
    assert.equal(existsSync(join(changedFolder,'interrupted.txt')),false)
    await restoredPage.evaluate(async name=>{
      const policy=await window.moon.decisions.settings(name)
      policy.presets.openai='ask'
      await window.moon.decisions.saveSettings(name,policy)
    },projectName)
    const waiting=restoredPage.evaluate(args=>window.moon.orchestration.edit(...args),[projectName,held]).catch(()=>{})
    let unanswered
    for(let n=0;n<80 && !unanswered;n++) {
      unanswered=(await records(restoredPage)).find(row=>row.status==='waiting' && row.kind==='execution')
      if(!unanswered) await delay(50)
    }
    assert.ok(unanswered)
    // Copy a waiting checkpoint before graceful shutdown cancels the original.
    const savedDir = await mkdtemp(join(dir,'approval-copy-'))
    const snapshot = new DatabaseSync(join(budgetDir,'moon.sqlite'))
    try { snapshot.prepare('VACUUM INTO ?').run(join(savedDir,'moon.sqlite')) }
    finally {snapshot.close()}
    await app.close()
    await waiting
    const afterQuit=await open(budgetDir)
    assert.equal((await records(afterQuit)).find(row=>row.id===unanswered.id).status,'cancelled')
    await assert.rejects(afterQuit.evaluate(id=>window.moon.decisions.respond('home',id,'approve'),unanswered.id))
    assert.equal(inspection.prepare('SELECT count(*) AS n FROM call_usage WHERE run_id=?').get(unanswered.id).n,0)
    await app.close()
    const beforeApproval=await open(savedDir)
    await beforeApproval.evaluate(id=>window.moon.decisions.respond('home',id,'approve'),unanswered.id)
    await app.close()
    const approvalDb=new DatabaseSync(join(savedDir,'moon.sqlite'),{readOnly:true})
    try {
      const count=()=>approvalDb.prepare('SELECT count(*) AS n FROM call_usage WHERE run_id=?').get(unanswered.id).n
      assert.equal(count(),0)
      await writeFile(join(dir,'codex'), '#!/bin/bash\n/bin/cat > continued.txt\n',{mode:0o700})
      const afterApproval=await open(savedDir)
      await afterApproval.getByRole('button',{name:'결정사항',exact:true}).click()
      const resumeButton=afterApproval.getByRole('button',{name:'승인한 작업 재개'})
      await resumeButton.waitFor({timeout:5000})
      assert.equal(count(),0)
      await resumeButton.click()
      for(let attempt=0;attempt<120;attempt++) {
        const status=await afterApproval.evaluate(id=>window.moon.listRuns().then(rows=>rows.find(r=>r.id===id)?.status),unanswered.id)
        if(status==='completed')break
        if(attempt===119)assert.fail(status+': '+await afterApproval.locator('aside').innerText())
        await delay(50)
      }
      await assert.rejects(afterApproval.evaluate(id=>window.moon.orchestration.resume('home',id),unanswered.id))
      const afterDb=new DatabaseSync(join(savedDir,'moon.sqlite'),{readOnly:true})
      try {
        assert.equal(afterDb.prepare('SELECT count(*) AS n FROM call_usage WHERE run_id=?').get(unanswered.id).n,1)
        const saved=afterDb.prepare('SELECT path FROM pending_reviews WHERE runId=?').get(unanswered.id)
        assert.ok(saved && existsSync(join(saved.path,'continued.txt')))
      } finally {afterDb.close()}
      assert.equal(existsSync(join(changedFolder,'continued.txt')),false)
    } finally {approvalDb.close()}
    await app.close()
    const planCheckpoint=await open(savedPlan)
    await planCheckpoint.evaluate(id=>window.moon.decisions.respond('home',id,'approve'),planId)
    await app.close()
    const planRestart=await open(savedPlan)
    await planRestart.getByRole('button',{name:'결정사항',exact:true}).click()
    const continuePlan=planRestart.getByRole('button',{name:'승인한 작업 재개'})
    await continuePlan.waitFor({timeout:5000})
    const beforeResume=(await planRestart.evaluate(()=>window.moon.listRuns())).length
    const attempts=await cliCalls()
    await continuePlan.click()
    const edits=planRestart.locator('.decision').filter({hasText:'CLI 격리 편집'}).filter({hasText:'응답 대기'})
    await edits.nth(1).waitFor({timeout:5000})
    assert.equal((await planRestart.evaluate(()=>window.moon.listRuns())).length,beforeResume+2)
    assert.equal(await cliCalls(),attempts)
    await assert.rejects(planRestart.evaluate(id=>window.moon.orchestration.resume('home',id),planId))
    // Preserve the two assigned children before shutdown cancels their waiters.
    const assignedDir=await mkdtemp(join(dir,'assigned-copy-'))
    const assignedDb=new DatabaseSync(join(savedPlan,'moon.sqlite'))
    try { assignedDb.prepare('VACUUM INTO ?').run(join(assignedDir,'moon.sqlite')) }
    finally { assignedDb.close() }
    for(const name of ['planned-one','planned-two'])
      await edits.filter({hasText:name}).getByRole('button',{name:'거절',exact:true}).click()
    assert.equal(await cliCalls(),attempts)
    assert.equal(inspection.prepare('SELECT count(*) AS n FROM pending_reviews').get().n,1)
    await app.close()
    const interruptedPlan=await open(assignedDir)
    await interruptedPlan.getByRole('button',{name:'결정사항',exact:true}).click()
    const children=(await records(interruptedPlan)).filter(row=>row.status==='waiting' && row.title.startsWith('CLI 격리 편집'))
    assert.equal(children.length,2)
    const [first,second]=['planned-one','planned-two'].map(name=>children.find(row=>row.reason.includes(name)).id)
    const assignedRuns=await interruptedPlan.evaluate(()=>window.moon.listRuns())
    for(const id of [first,second]) {
      const child=assignedRuns.find(row=>row.id===id)
      assert.equal(child.messageId,held)
      assert.equal(child.status,'cancelled')
      const decision=interruptedPlan.locator('.decision').filter({hasText:id})
      await decision.getByRole('button',{name:'승인',exact:true}).click()
      await decision.getByText('실행 승인 · 승인됨').waitFor({timeout:5000})
    }
    const reworkTokens = 3 * 23
    const limit={project:projectName,runId:held,period:'task',unit:'tokens',enabled:true,amount:reworkTokens+13}
    const summary=view=>view.evaluate(async ({project,runId})=>
      (await window.moon.budget.summary(project,runId)).find(row=>row.limit.runId===runId && row.limit.unit==='tokens'),limit)
    await interruptedPlan.evaluate(value=>window.moon.budget.save(value),limit)
    const previous=(await summary(interruptedPlan)).unknownCalls
    assert.ok(previous.length>=2)
    // Correct only the unknown calls. The three measured reworks remain charged.
    await interruptedPlan.evaluate(async ids=>{
      for(const [index,id] of ids.entries()) await window.moon.budget.correct(id,'tokens',index===0?10:0)
    },previous)
    assert.equal((await summary(interruptedPlan)).used,reworkTokens+10)
    await app.close()
    const resumedPlan=await open(assignedDir)
    await resumedPlan.getByRole('button',{name:'결정사항',exact:true}).click()
    const continueChild=id=>resumedPlan.locator('.decision').filter({hasText:id}).getByRole('button',{name:'승인한 작업 재개'})
    for(const id of [first,second]) await continueChild(id).waitFor({timeout:5000})
    const ledger=new DatabaseSync(join(assignedDir,'moon.sqlite'),{readOnly:true})
    try {
      const childCalls=()=>ledger.prepare('SELECT call_id,run_id FROM call_usage WHERE run_id IN (?,?)').all(first,second)
      assert.deepEqual(childCalls(),[])
      assert.equal((await summary(resumedPlan)).used,reworkTokens+10)
      await continueChild(first).click()
      for(let attempt=0;attempt<150;attempt++) {
        const status=await resumedPlan.evaluate(id=>window.moon.listRuns().then(rows=>rows.find(row=>row.id===id)?.status),first)
        if(status==='completed') break
        if(attempt===149) assert.fail(status+' '+await resumedPlan.locator('aside').innerText())
        await delay(60)
      }
      const calls=childCalls()
      assert.deepEqual(calls.map(row=>row.run_id),[first])
      assert.deepEqual((await summary(resumedPlan)).unknownCalls,[calls[0].call_id])
      await resumedPlan.evaluate(id=>window.moon.budget.correct(id,'tokens',3),calls[0].call_id)
      const total=await summary(resumedPlan)
      assert.equal(total.used,reworkTokens+13)
      assert.equal(total.reason,'limit')
      await assert.rejects(resumedPlan.evaluate(id=>window.moon.orchestration.resume('home',id),first),/재개할 승인을 확인/)
      await continueChild(second).click()
      await resumedPlan.getByText(/재개하지 못했습니다.*예산을 확인/).waitFor({timeout:5000})
      await assert.rejects(resumedPlan.evaluate(id=>window.moon.orchestration.resume('home',id),second),/작업 예산/)
      assert.deepEqual(childCalls(),calls)
      const review=await resumedPlan.evaluate(args=>window.moon.orchestration.review(...args),[projectName,first])
      assert.match(review.changes.find(change=>change.path==='continued.txt').diff,/planned-one/)
    } finally { ledger.close() }
  } finally { inspection.close() }
  }
  await app.close()
  {
    await writeFile(join(dir,'codex'),originalCodex)
    const home = join(dir,'reported-usage')
    const view = await openLegacy(home)
    const project = '내 프로젝트'
    const totals = page => page.evaluate(async project =>
      (await window.moon.dashboard({project,from:0,to:Date.now()+1})).totals,project)
    let used = 0, count = 0, lastModel
    const db = new DatabaseSync(join(home,'moon.sqlite'),{readOnly:true})
    try {
      for (const [provider,positive] of [['openai',11],['anthropic',13],['gemini',17]]) {
        for (const tokens of [0,positive]) {
          const model = tokens ? 'usage-reported' : 'usage-zero'
          const saved = await view.evaluate(input=>window.moon.saveModel(input),
            {provider,mode:'cli',model,temperature:0.5,maxTokens:200})
          lastModel = saved.id
          const id = await view.evaluate(id=>window.moon.startRun(id,'사용량 확인'),saved.id)
          let run
          for (let attempt=0;attempt<120;attempt++) {
            run = await view.evaluate(async id=>(await window.moon.listRuns()).find(run=>run.id===id),id)
            if (run.status==='completed' || run.status==='failed') break
            await delay(50)
          }
          assert.equal(run.status,'completed')
          assert.equal(run.steps.find(step=>step.name==='모델 호출').tokens,tokens)
          await view.locator('aside summary').filter({hasText:'모델 호출'}).first()
            .getByText(new RegExp('^'+tokens+' 토큰 · 소요')).waitFor()
          const rows = db.prepare('SELECT provider,tokens FROM call_usage WHERE run_id=?').all(id)
          assert.deepEqual(rows.map(row=>[row.provider,row.tokens]),[[provider,tokens]])
          used += tokens
          count++
          const current = await totals(view)
          assert.equal(current.tokens,used)
          assert.equal(current.calls,count)
        }
      }
    } finally { db.close() }
    await view.evaluate(limit=>window.moon.budget.save(limit),
      {project,period:'day',unit:'tokens',enabled:true,amount:used,thresholds:[65,100]})
    await app.close()
    const restored = await open(home)
    assert.equal((await totals(restored)).tokens,used)
    const before = await calls('gemini')
    await restored.evaluate(()=>{
      window.alertsSeen = []
      window.moon.budget.onAlert(alert=>window.alertsSeen.push(alert))
    })
    await restored.evaluate(id=>window.moon.startRun(id,'한도 확인'),lastModel)
    await restored.waitForFunction(used=>window.alertsSeen.some(alert=>
      alert.limit.unit==='tokens' && alert.used===used && alert.threshold===100),used)
    assert.equal(await calls('gemini'),before)
    assert.equal((await totals(restored)).calls,count)
  }
  assert.deepEqual(errors, [])
  console.log('Electron smoke passed')
} finally {
  server?.close()
  for (const socket of sockets) socket.destroy()
  await app?.close()
  await rm(dir, { recursive: true, force: true })
}
