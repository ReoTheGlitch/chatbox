import NiceModal from '@ebay/nice-modal-react'
import { Alert, Button, Switch, Text, Textarea } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { formatFileSize } from '@shared/utils'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingRow, SettingsSection } from '@/components/settings/SettingsLayout'
import { getLanSyncClient } from '@/sync/lan-sync'
import { useLanSyncStore } from '@/sync/lan-sync-store'
import { pairProblemText, problemText } from './messages'
import { SyncResultSummary } from './SyncResultSummary'

export function ClientSyncSettings() {
  const { t } = useTranslation()
  const client = useLanSyncStore((s) => s.client)

  const disconnect = async () => {
    const confirmed = await NiceModal.show('confirm', {
      title: t('Disconnect from the computer?'),
      message: t('This phone will stop syncing. The chats and characters on both devices stay.'),
      confirmText: t('Disconnect'),
      danger: true,
    })
    if (confirmed === true) await getLanSyncClient()?.unpair()
  }

  // While a sync runs, the outcome of the one before it would read as this one's.
  const problem = client.revoked ? 'unpaired' : client.running ? null : client.problem
  const heldCount = client.held ? client.held.here.length + client.held.there.length : 0

  return (
    <>
      {problem && (
        <Alert color="chatbox-warning" variant="light" data-testid={TestId.sync.problem} role="alert">
          {problemText(t, problem)}
        </Alert>
      )}

      {client.paired && (
        <SettingsSection>
          <SettingRow
            label={t('Connected to {{name}}', {
              name: client.hostName ?? t('your computer'),
              interpolation: { escapeValue: false },
            })}
            description={client.lastAddress}
            control={
              <Button
                size="xs"
                data-testid={TestId.sync.syncNow}
                loading={client.running}
                disabled={client.revoked}
                onClick={() => void getLanSyncClient()?.syncNow()}
              >
                {t('Sync now')}
              </Button>
            }
          />
          {client.running && client.progress && client.progress.chars > 0 && (
            <Text size="sm" c="chatbox-secondary" className="px-4 py-3" role="status">
              {t('Files: {{count}}, {{size}}', {
                count: client.progress.files,
                size: formatFileSize(client.progress.chars),
              })}
            </Text>
          )}
          <SettingRow
            label={t('Sync automatically')}
            description={t(
              'When the app opens, when you return to it, and shortly after your chats or characters change.'
            )}
            control={(id) => (
              <Switch
                id={id}
                data-testid={TestId.sync.auto}
                checked={client.autoSync}
                onChange={(event) => getLanSyncClient()?.setAutoSync(event.currentTarget.checked)}
              />
            )}
          />
          {heldCount > 0 && (
            <SettingRow
              label={t('Deletions waiting for your decision: {{count}}', { count: heldCount })}
              control={
                <Button
                  variant="default"
                  size="xs"
                  data-testid={TestId.sync.reviewDeletions}
                  onClick={() => getLanSyncClient()?.reviewDeletions()}
                >
                  {t('Review')}
                </Button>
              }
            />
          )}
          {client.lastSync && <SyncResultSummary summary={client.lastSync} />}
          <SettingRow
            label={t('Disconnect')}
            control={
              <Button
                variant="subtle"
                color="chatbox-error"
                size="xs"
                data-testid={TestId.sync.disconnect}
                onClick={() => void disconnect()}
              >
                {t('Disconnect')}
              </Button>
            }
          />
        </SettingsSection>
      )}

      {(!client.paired || client.revoked) && <PairSection />}
    </>
  )
}

function PairSection() {
  const { t } = useTranslation()
  const pairing = useLanSyncStore((s) => s.client.pairing)
  const problem = useLanSyncStore((s) => s.client.pairProblem)
  const [text, setText] = useState('')

  const pair = async (value: string) => {
    if (await getLanSyncClient()?.pair(value)) setText('')
  }
  const scan = async () => {
    const scanned = await getLanSyncClient()?.scan()
    if (scanned) await pair(scanned)
  }

  return (
    <SettingsSection
      title={t('Connect to your computer')}
      description={t('On the computer, open Settings, then Phone sync, turn it on and choose "Pair a phone".')}
    >
      <div className="flex flex-col gap-3 p-4">
        <Button data-testid={TestId.sync.scan} loading={pairing} onClick={() => void scan()}>
          {t('Scan QR code')}
        </Button>
        <Textarea
          data-testid={TestId.sync.pasteText}
          label={t('Or paste the pairing text')}
          value={text}
          autosize
          minRows={2}
          maxRows={4}
          onChange={(event) => setText(event.currentTarget.value)}
        />
        <Button
          variant="default"
          data-testid={TestId.sync.connect}
          disabled={!text.trim() || pairing}
          onClick={() => void pair(text)}
        >
          {t('Connect')}
        </Button>
        {problem && (
          <Text size="sm" c="chatbox-error" role="alert">
            {pairProblemText(t, problem)}
          </Text>
        )}
      </div>
    </SettingsSection>
  )
}
