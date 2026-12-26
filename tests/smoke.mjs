import { _electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = mkdtempSync(join(tmpdir(), 'moon-smoke-'))
const file = join(dir, 'moon.sqlite')
const preload = join(dir, 'smoke.cjs')

async function withWindow(check) {
  const app = await _electron.launch({
    args: ['.', '--user-data-dir=' + dir],
    env: { ...process.env, ELECTRON_RENDERER_URL: '' }
  })
  try {
    const page = await app.firstWindow({ timeout: 15000 })
    await page.getByRole('heading', { name: 'On The Moon' }).waitFor({ timeout: 10000 })
    assert.equal(await page.title(), 'On The Moon')
    assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()))
    assert.equal(await page.evaluate(() => typeof window.storageRequest), 'undefined')
    await app.evaluate(({ session }, filePath) => {
      session.defaultSession.registerPreloadScript({ type: 'frame', filePath })
    }, preload)
    await page.reload()
    await check((...args) => page.evaluate(values => window.storageRequest(...values), args))
  } finally {
    await app.close()
  }
}

try {
  writeFileSync(preload, `
    const { contextBridge, ipcRenderer } = require('electron')
    contextBridge.exposeInMainWorld('storageRequest', (...args) =>
      ipcRenderer.invoke('storage:lastProjectId', ...args))
  `)
  const legacy = new DatabaseSync(file)
  try {
    legacy.exec("CREATE TABLE projects(name TEXT); INSERT INTO projects VALUES('legacy')")
  } finally {
    legacy.close()
  }
  const saved = { ok: true, value: 'moon-01' }
  await withWindow(async request => {
    assert.deepEqual(await request(), { ok: true, value: null })
    assert.deepEqual(await request('moon-01'), saved)
  })
  await withWindow(async request => {
    assert.deepEqual(await request(), saved)
    const reader = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(reader.prepare('SELECT name FROM projects').get().name, 'legacy')
      const count = () => reader.prepare('SELECT count(*) AS n FROM app_state').get().n
      assert.equal(count(), 1)
      for (const args of [[42], [null], [' '], ['x', 'y'], ['x'.repeat(257)]]) {
        assert.deepEqual(await request(...args), { ok: false, error: 'INVALID_INPUT' })
      }
      assert.equal(count(), 1)
      assert.deepEqual(await request(), saved)
    } finally {
      reader.close()
    }
  })
  chmodSync(file, 0o444)
  await withWindow(async request => {
    assert.deepEqual(await request('changed'), { ok: false, error: 'STORAGE_ERROR' })
    assert.deepEqual(await request(), saved)
  })
  console.log('Window, restart, legacy data, invalid IPC and read-only storage passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
