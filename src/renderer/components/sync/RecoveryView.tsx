import { readCharacterProfile } from '@chatbox/core/application/copilots'
import type {
  CopilotRecovery,
  CopilotRecoverySummary,
  SessionSyncRecoverySummary,
  WriteReason,
} from '@chatbox/core/ports'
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
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { navigateToDynamicPath } from '@/navigation'
import platform from '@/platform'
import { switchCurrentSession } from '@/stores/session/crud'
import {
  deleteCharacterRecovery,
  listCharacterRecovery,
  readCharacterRecovery,
  restoreCharacter,
  restoreEarlierVersion,
} from '@/sync/lan-sync'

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

type Act = (action: () => Promise<void>) => Promise<void>

/** One of the two lists. It fails on its own, so the other one still shows. */
function useRecoveryList<T>(list: () => Promise<T[]>) {
  const [copies, setCopies] = useState<T[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)

  const act: Act = useCallback(async (action) => {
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

  const load = useCallback(async () => setCopies(await list()), [list])
  useEffect(() => {
    void act(load)
  }, [act, load])

  return { copies, failed, busy, act, load }
}

const listChats = () => platform.getSessionSyncStore().listRecovery()
const listCharacters = () => listCharacterRecovery()

export function RecoveryView({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation()
  const chats = useRecoveryList<SessionSyncRecoverySummary>(listChats)
  const characters = useRecoveryList<CopilotRecoverySummary>(listCharacters)
  const [preview, setPreview] = useState<RecoveryPreview | null>(null)
  const [character, setCharacter] = useState<CopilotRecovery | null>(null)

  const viewChat = (id: string) =>
    chats.act(async () => {
      const saved = await platform.getSessionSyncStore().readRecovery(id)
      if (!saved) return chats.load()
      setPreview(previewRecovery(saved))
    })
  const viewCharacter = (id: string) =>
    characters.act(async () => {
      const saved = await readCharacterRecovery(id)
      if (!saved) return characters.load()
      setCharacter(saved)
    })

  const confirmDelete = async () =>
    (await NiceModal.show('confirm', {
      title: t('Delete this earlier version?'),
      message: t('This cannot be undone.'),
      confirmText: t('Delete'),
      danger: true,
    })) === true

  return (
    <SettingsPage
      title={t('Earlier versions')}
      titleOnTouch
      description={t('Restoring makes a new copy. What you have now is not changed.')}
      action={
        <Button variant="subtle" size="compact-sm" leftSection={<IconChevronLeft size={16} />} onClick={onBack}>
          {t('Back')}
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <RecoverySection
          title={t('Chats')}
          list={chats}
          restoreLabel={t('Restore as new chat')}
          onView={viewChat}
          onRestore={(id) => chats.act(async () => switchCurrentSession(await restoreEarlierVersion(id)))}
          onDelete={async (id) => {
            if (!(await confirmDelete())) return
            await chats.act(async () => {
              await platform.getSessionSyncStore().deleteRecovery(id)
              await chats.load()
            })
          }}
        />
        <RecoverySection
          title={t('Characters')}
          list={characters}
          restoreLabel={t('Restore as new character')}
          onView={viewCharacter}
          onRestore={(id) =>
            characters.act(async () => {
              await restoreCharacter(id)
              navigateToDynamicPath({ to: '/copilots' })
            })
          }
          onDelete={async (id) => {
            if (!(await confirmDelete())) return
            await characters.act(async () => {
              await deleteCharacterRecovery(id)
              await characters.load()
            })
          }}
        />
      </div>
      {preview && <Preview chat={preview} onClose={() => setPreview(null)} />}
      {character && <CharacterPreview copilot={character.copilot} onClose={() => setCharacter(null)} />}
    </SettingsPage>
  )
}

interface RecoverySectionProps {
  title: string
  list: {
    copies: { id: string; name: string; reason: WriteReason; savedAt: number }[] | null
    failed: boolean
    busy: boolean
  }
  restoreLabel: string
  onView: (id: string) => void
  onRestore: (id: string) => void
  onDelete: (id: string) => void
}

function RecoverySection({ title, list, restoreLabel, onView, onRestore, onDelete }: RecoverySectionProps) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const { copies, failed, busy } = list
  return (
    <SettingsSection title={title}>
      {failed && (
        <SettingsListItem>
          <Text size="sm" c="chatbox-error" role="alert">
            {t('That did not work. Try again.')}
          </Text>
        </SettingsListItem>
      )}
      {!copies?.length
        ? !(failed && !copies) && (
            <SettingsListItem>
              <Text size="sm" c="chatbox-tertiary">
                {copies ? t('No earlier versions.') : t('Loading...')}
              </Text>
            </SettingsListItem>
          )
        : copies.map((copy) => (
            <SettingsListItem key={copy.id} testId={TestId.sync.historyItem} className="flex-wrap">
              <div className={`flex min-w-0 flex-col ${isSmallScreen ? 'basis-full' : 'flex-1'}`}>
                <Text size="sm" fw={500} lineClamp={1}>
                  {copy.name}
                </Text>
                <Text size="xs" c="chatbox-tertiary">
                  {`${dayjs(copy.savedAt).format('YYYY-MM-DD HH:mm')} · ${reasonText(t, copy.reason)}`}
                </Text>
              </div>
              <div className="flex min-w-0 max-w-full flex-wrap gap-1">
                <Button
                  variant="subtle"
                  size="compact-xs"
                  data-testid={TestId.sync.historyView}
                  aria-label={t('View {{name}}', { name: copy.name, interpolation: { escapeValue: false } })}
                  disabled={busy}
                  onClick={() => onView(copy.id)}
                >
                  {t('View')}
                </Button>
                <Button
                  variant="subtle"
                  size="compact-xs"
                  data-testid={TestId.sync.historyRestore}
                  disabled={busy}
                  onClick={() => onRestore(copy.id)}
                >
                  {restoreLabel}
                </Button>
                <Button
                  variant="subtle"
                  color="chatbox-error"
                  size="compact-xs"
                  data-testid={TestId.sync.historyDelete}
                  aria-label={t('Delete {{name}}', { name: copy.name, interpolation: { escapeValue: false } })}
                  disabled={busy}
                  onClick={() => onDelete(copy.id)}
                >
                  {t('Delete')}
                </Button>
              </div>
            </SettingsListItem>
          ))}
    </SettingsSection>
  )
}

function PlainText({ label, text }: { label: string; text?: string }) {
  if (!text) return null
  return (
    <div>
      <Text size="xs" fw={600} c="chatbox-tertiary">
        {label}
      </Text>
      <Text size="sm" className="whitespace-pre-wrap break-words">
        {text}
      </Text>
    </div>
  )
}

/** Plain text only: a saved character's links are not opened and its pictures are not loaded. */
function CharacterPreview({ copilot, onClose }: { copilot: CopilotRecovery['copilot']; onClose: () => void }) {
  const { t } = useTranslation()
  const character = readCharacterProfile(copilot)
  return (
    <AdaptiveModal opened onClose={onClose} title={copilot.name} size="lg" centered>
      <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto" data-testid={TestId.sync.historyPreview}>
        <PlainText label={t('Name')} text={copilot.name} />
        <PlainText label={t('Prompt')} text={copilot.prompt} />
        <PlainText label={t('Description')} text={copilot.description} />
        {character?.greetings.map((greeting, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: greetings have no id and the list does not change
          <PlainText key={index} label={t('Greeting {{number}}', { number: index + 1 })} text={greeting} />
        ))}
        {character?.lorebook?.entries.map((entry) => (
          <PlainText
            key={entry.id}
            label={[t('Lorebook'), entry.keys.join(', ')].filter(Boolean).join(': ')}
            text={entry.content}
          />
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
