// Run from the built checkout with Node supporting node:sqlite.
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
const require = createRequire(join(process.cwd(), 'package.json'))
const { _electron } = require('playwright-core')
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moon-ipc-')))
const file = join(dir,'moon.sqlite')
const prompt = '동일한 별도 요청'
let a, b, sessions, expected
function database(readOnly, check) {
  const db = new DatabaseSync(file,{readOnly})
  try { return check(db) } finally { db.close() }
}
const rows = () => database(true, db => ['sessions','runs','messages','session_provider_grants'].map(
  table => db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()))
async function withWindow(check) {
  const app = await _electron.launch({
    executablePath: require('electron'),
    args:['.', '--user-data-dir='+dir],
    env:{...process.env, PATH:dir+':/usr/bin:/bin', ELECTRON_RENDERER_URL:''}
  })
  try {
    const page = await app.firstWindow({timeout:15000})
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    assert.equal(await app.evaluate(({app}) => {
      globalThis.fetch = async () => { throw Error('Unexpected API call') }
      return app.getPath('userData')
    }),dir)
    page.setDefaultTimeout(8000)
    await page.waitForSelector('#root > *')
    assert.equal(await page.evaluate(() => typeof window.storageRequest),'undefined')
    const ipc = (method,...args) => page.evaluate(([name,params])=>window.moon[name](...params),[method,args])
    async function run(model,text) {
      const id = await ipc('startRun',model.id,text,'home',undefined,undefined,sessions[0].project)
      const deadline = Date.now() + 8000
      let result
      do {
        result = (await ipc('listRuns')).find(r => r.id === id)
        if (['completed','failed','cancelled'].includes(result?.status)) break
        await new Promise(resolve => setTimeout(resolve, 25))
      } while (Date.now() < deadline)
      assert.equal(result.status,'completed',JSON.stringify(result.steps))
      return result
    }
    await check(ipc,run,page)
    assert.deepEqual(errors,[])
  } finally { await app.close() }
}
async function isolation(ipc) {
  const [home,sibling,other,last] = sessions
  assert.deepEqual(await ipc('listSessions'),sessionList)
  const global = await ipc('listRuns')
  assert.deepEqual(await ipc('listRuns',home.id),global)
  assert.deepEqual(await ipc('listRuns',home.id,home.project),global)
  for (const s of [sibling,other,last]) assert.deepEqual(await ipc('listRuns',s.id,s.project),[])
  const before = rows()
  for (const [id,project] of [[home.id,other.project],['missing',home.project]]) {
    await assert.rejects(ipc('listRuns',id,project),/프로젝트|세션/)
    await assert.rejects(ipc('startRun',a.id,'거부',id,undefined,undefined,project),/프로젝트|세션/)
  }
  assert.deepEqual(rows(),before)
  assert.deepEqual(await ipc('listRuns'),global)
}
let sessionList
try {
  for (const name of ['codex','claude']) writeFileSync(join(dir,name),
    '#!/bin/sh\ncat > "$0.stdin"\nprintf mock-response\n',{mode:0o700})
  await withWindow(async (ipc,run) => {
    const home = (await ipc('listSessions')).find(s=>s.id==='home')
    sessions = [home,await ipc('createSession',home.project),await ipc('createSession','B'),await ipc('createSession','B')]
    sessionList = await ipc('listSessions')
    assert.equal(new Set(sessions.map(s=>s.id)).size,4)
    const model = provider => ipc('saveModel',{provider,mode:'cli',model:'mock-'+provider,temperature:0.5,maxTokens:200})
    a = await model('openai')
    b = await model('anthropic')
    assert.deepEqual(await ipc('listRuns'),[])
    const first = await run(a,prompt)
    const second = await run(a,prompt)
    assert.notEqual(first.messageId??first.id,second.messageId??second.id)
    await isolation(ipc)
    expected = [first,...['child','retry','resume'].map(id=>({...first,id,messageId:first.id,
      provider:'anthropic',modelId:b.id})),second].map((r,i)=>({...r,createdAt:first.createdAt+i,
      steps:r.steps.map((s,j)=>({...s,tokens:j===1?i+1:null,logs:[r.id+' step '+j]}))}))
  })
  database(false,db=>{
    db.exec('BEGIN; DELETE FROM runs; DELETE FROM messages')
    for (const r of expected) db.prepare('INSERT INTO runs(id,snapshot) VALUES (?,?)').run(r.id,JSON.stringify(r))
    db.exec('COMMIT')
  })
  assert.deepEqual(rows()[1].map(r=>JSON.parse(r.snapshot)),expected)
  let migrated
  for (let pass=0;pass<2;pass++) await withWindow(async (ipc,run,page)=>{
    await isolation(ipc)
    const restored = await ipc('listRuns')
    assert.deepEqual(restored,[...expected].reverse())
    assert.equal(restored.flatMap(r=>r.steps).reduce((n,s)=>n+(s.tokens??0),0),15)
    const stored = rows()
    const snapshots = stored[1].map(r=>JSON.parse(r.snapshot))
    assert.deepEqual(snapshots.map(r=>r.messageId),expected.map(r=>r.messageId??r.id))
    assert.ok(snapshots.every(r=>!('prompt' in r)&&!('response' in r)))
    assert.equal(stored[2].length,2)
    assert.equal(stored[3].length,0)
    if (!pass) { migrated=stored; return }
    assert.deepEqual(stored,migrated)
    await run(b,'B 자동')
    assert.equal(readFileSync(join(dir,'claude.stdin'),'utf8'),'B 자동')
    await run(a,'A 후속')
    const input = readFileSync(join(dir,'codex.stdin'),'utf8').split('\n')
    assert.deepEqual(JSON.parse(input[1]),Array(2).fill({user:prompt,assistant:'mock-response'}))
    assert.equal(input.at(-1),'A 후속')
  })
  console.log('Official preload IPC, isolation, rejection, migration, restart, 5 runs / 2 turns, 15 tokens and provider mocks passed')
} finally { rmSync(dir,{recursive:true,force:true}) }
