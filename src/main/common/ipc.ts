import { ipcMain, type BrowserWindow } from 'electron'
import type { createAppState } from '../infrastructure/database/storage'

export type Handle = <T extends unknown[]>(name: string, fn: (...args: T) => unknown) => void

export function createHandle(win: BrowserWindow): Handle {
  return function handle<T extends unknown[]>(name: string, fn: (...args: T) => unknown) {
    ipcMain.handle(name, (event, ...args) => {
      if (win.isDestroyed() || event.sender !== win.webContents ||
          event.senderFrame !== win.webContents.mainFrame)
        throw new Error('잘못된 요청입니다.')
      return fn(...args as T)
    })
  }
}

export type StorageResponse =
  | { ok: true, value: string | null }
  | { ok: false, error: 'INVALID_INPUT' | 'STORAGE_ERROR' }

export function registerStorage(handle: Handle, state: ReturnType<typeof createAppState>) {
  handle('storage:lastProjectId', async (...args: unknown[]): Promise<StorageResponse> => {
    const [value] = args
    if (args.length && (args.length !== 1 || typeof value !== 'string' ||
        !value.trim() || value.length > 256 || value.includes('\0'))) {
      return { ok: false, error: 'INVALID_INPUT' }
    }
    try {
      if (typeof value === 'string') {
        await state.saveLastProjectId(value)
        return { ok: true, value }
      }
      return { ok: true, value: await state.readLastProjectId() }
    } catch {
      return { ok: false, error: 'STORAGE_ERROR' }
    }
  })
}
