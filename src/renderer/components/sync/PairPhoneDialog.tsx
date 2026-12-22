import { Button, Stack, Text, Textarea } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { LanSyncPairing } from '@shared/lan-sync/types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useCopied } from '@/hooks/useCopied'
import { getLanSyncHost } from '@/sync/lan-sync'
import { useLanSyncStore } from '@/sync/lan-sync-store'
import { QrCode } from './QrCode'

/** Shows a pairing code until a phone uses it; then it closes by itself. */
export function PairPhoneDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const devices = useLanSyncStore((s) => s.host?.devices)
  const [pairing, setPairing] = useState<LanSyncPairing | null>(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(Date.now)
  const knownDevices = useRef(new Set(devices?.map((device) => device.id)))
  const { copied, copy } = useCopied(pairing?.text ?? '')

  const createCode = useCallback(() => {
    setFailed(false)
    setPairing(null)
    getLanSyncHost()
      ?.createPairing()
      .then((created) => {
        setNow(Date.now())
        setPairing(created)
      })
      .catch(() => setFailed(true))
  }, [])

  const close = () => {
    void getLanSyncHost()
      ?.cancelPairing()
      .catch(() => {})
    onClose()
  }

  useEffect(() => {
    createCode()
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [createCode])

  const paired = devices?.some((device) => !knownDevices.current.has(device.id))
  useEffect(() => {
    if (paired) onClose()
  }, [paired, onClose])

  const secondsLeft = pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000)) : 0
  const time = `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`

  return (
    <AdaptiveModal opened onClose={close} title={t('Pair a phone')} centered>
      <Stack gap="sm" data-testid={TestId.sync.pairDialog}>
        <Text size="sm" c="chatbox-secondary">
          {t('On your phone, open Settings, then Phone sync, and scan this code.')}
        </Text>
        {failed ? (
          <Text size="sm" c="chatbox-error" role="alert">
            {t('Could not create a pairing code. Check that sync is on and the computer is connected to a network.')}
          </Text>
        ) : pairing && secondsLeft > 0 ? (
          <>
            <QrCode text={pairing.text} label={t('Pairing QR code')} testId={TestId.sync.pairQr} />
            <Text size="sm" ta="center" role="timer">
              {t('Valid for {{time}}', { time })}
            </Text>
            <Textarea
              data-testid={TestId.sync.pairText}
              label={t('No camera? Copy this text and paste it on the phone.')}
              value={pairing.text}
              readOnly
              autosize
              maxRows={4}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button variant="default" size="xs" data-testid={TestId.sync.pairCopy} onClick={() => copy()}>
              {copied ? t('Copied') : t('Copy')}
            </Button>
            <Text size="xs" c="chatbox-tertiary">
              {t('The code gives access to your chats and characters. Do not send it to anyone else.')}
            </Text>
          </>
        ) : pairing ? (
          <Text size="sm">{t('This code has expired.')}</Text>
        ) : (
          <Text size="sm" c="chatbox-tertiary">
            {t('Loading...')}
          </Text>
        )}
        <AdaptiveModal.Actions>
          <Button color="chatbox-gray" variant="light" onClick={close}>
            {t('Close')}
          </Button>
          {(failed || (pairing && secondsLeft === 0)) && (
            <Button data-testid={TestId.sync.pairNewCode} onClick={createCode}>
              {t('New code')}
            </Button>
          )}
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
}
