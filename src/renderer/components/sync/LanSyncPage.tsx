import { Button } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SettingRow, SettingsPage, SettingsSection } from '@/components/settings/SettingsLayout'
import { useLanSyncStore } from '@/sync/lan-sync-store'
import { lanSyncPlatform } from '@/sync/support'
import { ClientSyncSettings } from './ClientSyncSettings'
import { HostSyncSettings } from './HostSyncSettings'
import { RecoveryView } from './RecoveryView'

export function LanSyncPage() {
  const { t } = useTranslation()
  const platform = lanSyncPlatform()
  const role = useLanSyncStore((s) => s.role)
  const [showHistory, setShowHistory] = useState(false)

  if (!platform) return null
  if (showHistory) return <RecoveryView onBack={() => setShowHistory(false)} />

  return (
    <SettingsPage
      title={t('Phone sync')}
      description={
        platform === 'host'
          ? t(
              'Keep your chats and characters the same on this computer and your phone over your home network. Nothing goes over the internet.'
            )
          : t(
              'Keep your chats and characters the same on this phone and your computer over your home network. Nothing goes over the internet.'
            )
      }
    >
      <div className="flex flex-col gap-6" data-testid={TestId.sync.page}>
        {role === 'host' ? <HostSyncSettings /> : role === 'client' ? <ClientSyncSettings /> : null}
        <SettingsSection>
          <SettingRow
            label={t('Earlier versions')}
            description={t('Before sync replaces or deletes a chat or character, the old version is kept here.')}
            control={
              <Button
                variant="default"
                size="xs"
                data-testid={TestId.sync.history}
                onClick={() => setShowHistory(true)}
              >
                {t('Show')}
              </Button>
            }
          />
        </SettingsSection>
      </div>
    </SettingsPage>
  )
}
