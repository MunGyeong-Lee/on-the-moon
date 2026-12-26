import { app, BrowserWindow, dialog, session } from 'electron'
import { join } from 'node:path'

import { createHandle, registerStorage } from './common/ipc'
import { createAppState, openStorage } from './infrastructure/database/storage'

async function openWindow() {
  const db = openStorage(app.getPath('userData'))
  app.once('will-quit', () => db.close())
  const window = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1080, minHeight: 680,
    backgroundColor: '#141522', show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  registerStorage(createHandle(window), createAppState(db))
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    await window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    await window.loadFile(join(__dirname, '../renderer/index.html'))
  }
  if (!window.isDestroyed()) window.show()
}

function showStartupError() {
  dialog.showErrorBox('On The Moon 시작 오류', '앱을 시작하지 못했습니다. 설치 상태와 데이터 폴더 권한을 확인해 주세요.')
  app.exit(1)
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  return openWindow()
}).catch(showStartupError)

app.on('window-all-closed', () => app.quit())
