import { safeStorage } from 'electron'

function requireStorage() {
  try {
    if (safeStorage.isEncryptionAvailable() &&
        (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')) return
  } catch { /* Never expose native error details. */ }
  throw new Error('운영체제의 보안 저장소를 사용할 수 없습니다.')
}

export function sealKey(key: string | undefined, previous?: Uint8Array | null): Uint8Array {
  requireStorage()
  if (!key) {
    if (previous?.length) return previous
    throw new Error('API 키를 입력하세요.')
  }
  if (!/^[!-~]{1,4096}$/.test(key)) throw new Error('API 키 형식을 확인하세요.')
  try {
    const encrypted = safeStorage.encryptString(key)
    if (encrypted.length) return encrypted
  } catch { /* Native errors may contain credentials. */ }
  throw new Error('API 키를 암호화할 수 없습니다.')
}

export function openKey(secret: Uint8Array | null): string {
  requireStorage()
  if (secret?.length) {
    try {
      const key = safeStorage.decryptString(Buffer.from(secret))
      if (/^[!-~]{1,4096}$/.test(key)) return key
    } catch { /* Never expose decryption details. */ }
  }
  throw new Error('API 키를 다시 저장하세요.')
}
