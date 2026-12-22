import NiceModal from '@ebay/nice-modal-react'
import { Button, Switch, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { LanSyncDevice, LanSyncHostState } from '@shared/lan-sync/types'
import dayjs from 'dayjs'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingRow, SettingsListItem, SettingsSection } from '@/components/settings/SettingsLayout'
import { getLanSyncHost } from '@/sync/lan-sync'
import { useLanSyncStore } from '@/sync/lan-sync-store'
import { PairPhoneDialog } from './PairPhoneDialog'

function useStatusText(state: LanSyncHostState): { text: string; error: boolean } {
  const { t } = useTranslation()
  if (state.status === 'error' || state.error) {
    const text =
      state.error === 'port-in-use'
        ? t('Sync could not start: its network port is used by another program.')
        : state.error === 'no-network'
          ? t('No home network found. Connect this computer to your Wi-Fi or router.')
          : t('Sync could not start. Turn it off and on again.')
    return { text, error: true }
  }
  if (state.status === 'listening') {
    const address = state.addresses.map((host) => (state.port ? `${host}:${state.port}` : host)).join(', ')
    return { text: t('Ready. Address: {{address}}', { address }), error: false }
  }
  return { text: state.status === 'starting' ? t('Starting...') : t('Off'), error: false }
}

export function HostSyncSettings() {
  const state = useLanSyncStore((s) => s.host)
  return state ? <HostSettings state={state} /> : null
}

function HostSettings({ state }: { state: LanSyncHostState }) {
  const { t } = useTranslation()
  const status = useStatusText(state)
  const [pairing, setPairing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState(false)
  const closePairing = useCallback(() => setPairing(false), [])

  const act = async (action: () => Promise<unknown> | undefined) => {
    setActionFailed(false)
    setBusy(true)
    try {
      await action()
    } catch {
      setActionFailed(true)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (device: LanSyncDevice) => {
    const confirmed = await NiceModal.show('confirm', {
      title: t('Remove this phone?'),
      message: t('{{name}} will no longer be able to sync. The chats and characters on both devices stay.', {
        name: device.name,
      }),
      confirmText: t('Remove'),
      danger: true,
    })
    if (confirmed === true) await act(() => getLanSyncHost()?.revokeDevice(device.id))
  }

  return (
    <>
      <SettingsSection>
        <SettingRow
          label={t('Sync with your phone')}
          description={t(
            'While this is on, paired phones on your home network can sync with this computer. Closing the window keeps the app running in the background.'
          )}
          control={(id) => (
            <Switch
              id={id}
              data-testid={TestId.sync.enable}
              checked={state.enabled}
              disabled={busy}
              onChange={(event) => {
                const enabled = event.currentTarget.checked
                void act(() => getLanSyncHost()?.setEnabled(enabled))
              }}
            />
          )}
          status={
            <Text
              component="div"
              fz={12}
              lh="18px"
              c={status.error || actionFailed ? 'chatbox-error' : 'chatbox-tertiary'}
              role={status.error || actionFailed ? 'alert' : 'status'}
              data-testid={TestId.sync.status}
            >
              {actionFailed ? t('That did not work. Try again.') : status.text}
            </Text>
          }
        />
        <SettingRow
          label={t('Pair a phone')}
          description={t('Shows a code for the phone to scan.')}
          control={
            <Button
              size="xs"
              data-testid={TestId.sync.pair}
              disabled={state.status !== 'listening'}
              onClick={() => setPairing(true)}
            >
              {t('Pair a phone')}
            </Button>
          }
        />
      </SettingsSection>

      <SettingsSection title={t('Paired phones')}>
        {state.devices.length === 0 ? (
          <SettingsListItem>
            <Text size="sm" c="chatbox-tertiary">
              {t('No phone is paired yet.')}
            </Text>
          </SettingsListItem>
        ) : (
          state.devices.map((device) => (
            <SettingRow
              key={device.id}
              testId={TestId.sync.device}
              label={device.name}
              description={[
                // Tells an old entry of a phone that was paired again from the new one.
                t('Paired: {{date}}', { date: dayjs(device.pairedAt).format('YYYY-MM-DD HH:mm') }),
                device.lastSeenAt
                  ? t('Last contact: {{time}}', { time: dayjs(device.lastSeenAt).format('YYYY-MM-DD HH:mm') })
                  : t('No contact yet'),
              ].join(' · ')}
              control={
                <Button
                  variant="subtle"
                  color="chatbox-error"
                  size="xs"
                  data-testid={TestId.sync.deviceRemove}
                  aria-label={t('Remove {{name}}', { name: device.name })}
                  disabled={busy}
                  onClick={() => void remove(device)}
                >
                  {t('Remove')}
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>

      <Text size="xs" c="chatbox-tertiary" px="xxs">
        {t(
          'The app must be running for the phone to sync. If Windows asks about the firewall, allow access on private networks.'
        )}
      </Text>

      {pairing && <PairPhoneDialog onClose={closePairing} />}
    </>
  )
}
