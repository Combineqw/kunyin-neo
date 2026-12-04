export interface KunyinAccount {
  nickname: string
  keys: { key: string; type: string; isActive: boolean; expiresAt: string }[]
}

export type KunyinScan =
  | { status: 'wait_scan' | 'scanned' }
  | { status: 'done'; account: KunyinAccount }
  | { status: 'expired' | 'refused' | 'error'; message: string }

export interface KunyinKeyResult {
  message: string
  code?: string
  newKey?: string
}
