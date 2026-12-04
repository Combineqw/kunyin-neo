import { IpcChannels, type AuthState } from '@common'
import { handle } from '../helpers'
import { clearAuth, getAuthState, queryCdkInfo, validateAndSave } from '../../auth/manager'
import {
  cancelKunyinScan,
  getKunyinAccount,
  logoutKunyinAccount,
  manageKunyinKey,
  pollKunyinScan,
  refreshKunyinAccount,
  startKunyinScan,
  useKunyinKey
} from '../../auth/kunyinAccount'

/** 卡密激活相关 IPC。 */
export function registerAuthHandlers(): void {
  handle(IpcChannels.AUTH_GET, (): AuthState => getAuthState())
  handle(IpcChannels.AUTH_QUERY, () => queryCdkInfo())
  handle(IpcChannels.KUNYIN_ACCOUNT_GET, getKunyinAccount)
  handle(IpcChannels.KUNYIN_ACCOUNT_REFRESH, refreshKunyinAccount)
  handle(IpcChannels.KUNYIN_ACCOUNT_LOGOUT, logoutKunyinAccount)
  handle(IpcChannels.KUNYIN_SCAN_START, startKunyinScan)
  handle(IpcChannels.KUNYIN_SCAN_POLL, pollKunyinScan)
  handle(IpcChannels.KUNYIN_SCAN_CANCEL, cancelKunyinScan)
  handle(IpcChannels.KUNYIN_KEY_USE, useKunyinKey)
  handle(IpcChannels.KUNYIN_KEY_MANAGE, manageKunyinKey)
  handle(IpcChannels.AUTH_VALIDATE, (authst: string): Promise<AuthState> => validateAndSave(authst))
  handle(IpcChannels.AUTH_CLEAR, (): AuthState => {
    clearAuth()
    return getAuthState()
  })
}
