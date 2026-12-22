import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { getLanSyncClient } from '@/sync/lan-sync'
import { type HeldChat, useLanSyncStore } from '@/sync/lan-sync-store'

function HeldList({ title, items }: { title: string; items: HeldChat[] }) {
  const { t } = useTranslation()
  if (!items.length) return null
  const groups = [
    {
      kind: 'chat',
      label: t('Chats'),
      unnamed: t('A chat whose title is not known any more'),
    },
    {
      kind: 'character',
      label: t('Characters'),
      unnamed: t('A character whose name is not known any more'),
    },
  ] as const
  return (
    <div>
      <Text size="sm" fw={600}>
        {title}
      </Text>
      {groups.map(({ kind, label, unnamed }) => {
        const group = items.filter((item) => item.kind === kind)
        if (!group.length) return null
        return (
          <div key={kind}>
            <Text size="xs" c="chatbox-secondary" mt={4}>
              {label}
            </Text>
            <ul className="m-0 ps-5 max-h-40 overflow-y-auto" aria-label={`${title} ${label}`}>
              {group.map((item) => (
                <li key={item.chatId}>
                  <Text size="sm">{item.name ?? unnamed}</Text>
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </div>
  )
}

/** Asked when a sync would delete many chats. Closing it keeps them. */
export const DeletionDialog = NiceModal.create(() => {
  const modal = useModal()
  const { t } = useTranslation()
  const held = useLanSyncStore((s) => s.client.held)
  const asking = useLanSyncStore((s) => s.client.asking)

  useEffect(() => {
    if (!asking) void modal.hide()
  }, [asking, modal.hide])

  const keep = () => {
    getLanSyncClient()?.keepDeletions()
    void modal.hide()
  }
  const apply = () => {
    void modal.hide()
    const shown = [...(held?.here ?? []), ...(held?.there ?? [])]
    void getLanSyncClient()?.applyDeletions(shown)
  }

  return (
    <AdaptiveModal opened={modal.visible} onClose={keep} title={t('Delete all of these?')} centered>
      <div className="flex flex-col gap-3" data-testid={TestId.sync.deletionDialog}>
        <Text size="sm">
          {t('Sync would delete more than usual. Nothing has been deleted yet. Check the list before you decide.')}
        </Text>
        <HeldList title={t('Would be deleted on this phone:')} items={held?.here ?? []} />
        <HeldList title={t('Would be deleted on the computer:')} items={held?.there ?? []} />
      </div>
      <AdaptiveModal.Actions>
        <Button variant="light" color="chatbox-gray" data-testid={TestId.sync.deletionKeep} onClick={keep}>
          {t('Keep them')}
        </Button>
        <Button color="chatbox-error" data-testid={TestId.sync.deletionApply} onClick={apply}>
          {t('Delete them')}
        </Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})
