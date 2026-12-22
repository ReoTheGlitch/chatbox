export const LanSyncChannel = {
  getState: 'lan-sync:get-state',
  setEnabled: 'lan-sync:set-enabled',
  createPairing: 'lan-sync:create-pairing',
  cancelPairing: 'lan-sync:cancel-pairing',
  revokeDevice: 'lan-sync:revoke-device',
  ready: 'lan-sync:ready',
  answer: 'lan-sync:answer',
  /** main -> window */
  request: 'lan-sync:request',
  /** main -> window */
  state: 'lan-sync:state',
} as const
