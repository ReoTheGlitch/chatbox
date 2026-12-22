import type { SessionSyncRecoverySummary, WriteReason } from '@chatbox/core/ports'
import { previewRecovery, type RecoveryPreview } from '@chatbox/core/sync/engine'
import NiceModal from '@ebay/nice-modal-react'
import { Button, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { Message } from '@shared/types'
import { IconChevronLeft } from '@tabler/icons-react'
import dayjs from 'dayjs'
import type { TFunction } from 'i18next'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { SettingsListItem, SettingsPage, SettingsSection } from '@/components/settings/SettingsLayout'
import platform from '@/platform'
import { switchCurrentSession } from '@/stores/session/crud'
import { restoreEarlierVersion } from '@/sync/lan-sync'

function reasonText(t: TFunction, reason: WriteReason): string {
  switch (reason) {
    case 'take':
      return t('Replaced or deleted by a newer version from the other device')
    case 'clash-settled':
    case 'copy-merged':
    case 'copy-moved-forward':
      return t('Changed on both devices')
    case 'import-reset':
    case 'import-parent':
      return t('Replaced by importing a backup')
    default:
      return t('Replaced by sync')
  }
}

export function RecoveryView({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation()
  const [copies, setCopies] = useState<SessionSyncRecoverySummary[] | null>(null)
  const [preview, setPreview] = useState<RecoveryPreview | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  const act = useCallback(async (action: () => Promise<void>) => {
    setFailed(false)
    setBusy(true)
    try {
      await action()
    } catch (error) {
      console.error('Earlier version action failed', error instanceof Error ? error.name : 'error')
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }, [])

  const load = useCallback(async () => setCopies(await platform.getSessionSyncStore().listRecovery()), [])
  useEffect(() => {
    void act(load)
  }, [act, load])

  const view = (id: string) =>
    act(async () => {
      const saved = await platform.getSessionSyncStore().readRecovery(id)
      if (!saved) return load()
      setPreview(previewRecovery(saved))
    })

  const restore = (id: string) => act(async () => switchCurrentSession(await restoreEarlierVersion(id)))

  const remove = async (copy: SessionSyncRecoverySummary) => {
    const confirmed = await NiceModal.show('confirm', {
      title: t('Delete this earlier version?'),
      message: t('This cannot be undone.'),
      confirmText: t('Delete'),
      danger: true,
    })
    if (confirmed !== true) return
    await act(async () => {
      await platform.getSessionSyncStore().deleteRecovery(copy.id)
      await load()
    })
  }

  return (
    <SettingsPage
      title={t('Earlier versions')}
      titleOnTouch
      description={t('Restoring makes a new chat. Your current chats are not changed.')}
      action={
        <Button variant="subtle" size="compact-sm" leftSection={<IconChevronLeft size={16} />} onClick={onBack}>
          {t('Back')}
        </Button>
      }
    >
      {failed && (
        <Text size="sm" c="chatbox-error" role="alert">
          {t('That did not work. Try again.')}
        </Text>
      )}
      <SettingsSection>
        {!copies?.length ? (
          <SettingsListItem>
            <Text size="sm" c="chatbox-tertiary">
              {copies ? t('No earlier versions.') : t('Loading...')}
            </Text>
          </SettingsListItem>
        ) : (
          copies.map((copy) => (
            <SettingsListItem key={copy.id} testId={TestId.sync.historyItem} className="flex-wrap">
              <div className="flex min-w-0 flex-1 flex-col">
                <Text size="sm" fw={500} lineClamp={1}>
                  {copy.name}
                </Text>
                <Text size="xs" c="chatbox-tertiary">
                  {`${dayjs(copy.savedAt).format('YYYY-MM-DD HH:mm')} · ${reasonText(t, copy.reason)}`}
                </Text>
              </div>
              <div className="flex gap-1">
                <Button
                  variant="subtle"
                  size="compact-xs"
                  data-testid={TestId.sync.historyView}
                  aria-label={t('View {{name}}', { name: copy.name, interpolation: { escapeValue: false } })}
                  disabled={busy}
                  onClick={() => void view(copy.id)}
                >
                  {t('View')}
                </Button>
                <Button
                  variant="subtle"
                  size="compact-xs"
                  data-testid={TestId.sync.historyRestore}
                  disabled={busy}
                  onClick={() => void restore(copy.id)}
                >
                  {t('Restore as new chat')}
                </Button>
                <Button
                  variant="subtle"
                  color="chatbox-error"
                  size="compact-xs"
                  data-testid={TestId.sync.historyDelete}
                  aria-label={t('Delete {{name}}', { name: copy.name, interpolation: { escapeValue: false } })}
                  disabled={busy}
                  onClick={() => void remove(copy)}
                >
                  {t('Delete')}
                </Button>
              </div>
            </SettingsListItem>
          ))
        )}
      </SettingsSection>
      {preview && <Preview chat={preview} onClose={() => setPreview(null)} />}
    </SettingsPage>
  )
}

function textOf(message: Message): string {
  return message.contentParts
    .map((part) => (part.type === 'text' ? part.text : part.type === 'reasoning' ? '' : '[…]'))
    .filter(Boolean)
    .join('\n')
}

/** Text only, and nothing in it can be edited or run. */
function Preview({ chat, onClose }: { chat: RecoveryPreview; onClose: () => void }) {
  const { t } = useTranslation()
  return (
    <AdaptiveModal opened onClose={onClose} title={chat.name} size="lg" centered>
      <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto" data-testid={TestId.sync.historyPreview}>
        {chat.threads.map((section, index) => (
          <div key={section.id} className="flex flex-col gap-2">
            {index > 0 && <hr className="w-full border-0 border-t border-solid border-chatbox-border-primary" />}
            {section.messages.map((message) => (
              <div key={message.id}>
                <Text size="xs" fw={600} c="chatbox-tertiary">
                  {message.role === 'user' ? t('You') : message.role === 'system' ? t('System prompt') : t('Assistant')}
                </Text>
                <Text size="sm" className="whitespace-pre-wrap break-words">
                  {textOf(message)}
                </Text>
              </div>
            ))}
          </div>
        ))}
      </div>
      <AdaptiveModal.Actions>
        <Button color="chatbox-gray" variant="light" onClick={onClose}>
          {t('Close')}
        </Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
}
