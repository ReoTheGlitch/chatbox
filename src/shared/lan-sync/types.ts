export interface LanSyncDevice {
  id: string
  name: string
  pairedAt: number
  lastSeenAt: number | null
}

export type LanSyncHostStatus = 'off' | 'starting' | 'listening' | 'error'

export type LanSyncHostError = 'port-in-use' | 'no-network' | 'failed'

export interface LanSyncHostState {
  enabled: boolean
  status: LanSyncHostStatus
  error?: LanSyncHostError
  port?: number
  addresses: string[]
  devices: LanSyncDevice[]
}

export interface LanSyncPairing {
  text: string
  expiresAt: number
}

/** Sent from the main process to the window. */
export interface LanSyncRequestEvent {
  requestId: string
  deviceId: string
  body: string
}

/** Content of the pairing text (the QR code). */
export interface LanSyncPairingPayload {
  v: 1
  id: string
  name: string
  hosts: string[]
  port: number
  fp: string
  code: string
}
