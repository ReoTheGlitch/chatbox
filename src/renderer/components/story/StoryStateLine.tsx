import type { StoryState } from '@chatbox/core/story'
import NiceModal from '@ebay/nice-modal-react'
import { Button, Flex, Loader, Stack, Text, UnstyledButton } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { Message } from '@shared/types'
import { IconChevronDown, IconChevronRight, IconReload } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { setStoryState, updateStoryState, useStoryStateActivity } from '@/stores/session/story-memory'
import * as toastActions from '@/stores/toastActions'

export const stateSummary = (state: StoryState) =>
  [state.time, state.place].filter(Boolean).join(' · ') || state.present.join(', ')

/** The story state after a reply, as one quiet line that opens to the full state. */
export function StoryStateLine({ sessionId, msg, canUpdate }: { sessionId: string; msg: Message; canUpdate: boolean }) {
  const { t } = useTranslation()
  const actionHeight = useIsSmallScreen() ? 44 : undefined
  const [opened, setOpened] = useState(false)
  const pending = useStoryStateActivity((activity) => Boolean(activity.pending[msg.id]))
  const state = msg.storyState

  const failed = (error: unknown) => {
    console.error('Failed to change the story state', error)
    toastActions.add(t('The story state could not be updated.'))
  }
  const update = async () => {
    try {
      if ((await updateStoryState(sessionId, msg.id)) === 'failed') {
        toastActions.add(t('The story state could not be updated.'))
      }
    } catch (error) {
      failed(error)
    }
  }
  const clear = async () => {
    const confirmed = await NiceModal.show('confirm', {
      title: t('Clear the story state?'),
      message: t('The state after this reply is removed.'),
      confirmText: t('Clear'),
      cancelText: t('Cancel'),
      danger: true,
    })
    if (confirmed === true) await setStoryState(sessionId, msg.id, undefined).catch(failed)
  }

  const progress = pending && (
    <Flex align="center" gap={6} role="status">
      <Loader size={12} />
      <Text fz={12} c="chatbox-tertiary">
        {t('Updating story state…')}
      </Text>
    </Flex>
  )
  const updateButton = canUpdate && !pending && (
    <Button
      data-testid={TestId.story.stateUpdate}
      variant="subtle"
      color="chatbox-gray"
      size="compact-sm"
      h={actionHeight}
      leftSection={<ScalableIcon icon={IconReload} size={14} />}
      onClick={() => void update()}
    >
      {t('Update now')}
    </Button>
  )

  if (!state) {
    if (!pending && !canUpdate) return null
    return (
      <Flex data-testid={TestId.story.state} align="center" mih={actionHeight ?? 28}>
        {progress || updateButton}
      </Flex>
    )
  }

  const rows: [string, string | undefined][] = [
    [t('Time'), state.time],
    [t('Place'), state.place],
    [t('Present'), state.present.join('\n')],
    [t('Relationships'), state.relationships.join('\n')],
    [t('Open threads'), state.openThreads.join('\n')],
  ]

  return (
    <Stack data-testid={TestId.story.state} gap={4} className="min-w-0">
      <UnstyledButton
        data-testid={TestId.story.stateToggle}
        aria-expanded={opened}
        onClick={() => setOpened((value) => !value)}
        className="flex min-w-0 max-w-full items-center gap-1 self-start text-xs text-chatbox-tint-tertiary"
        mih={actionHeight ?? 28}
      >
        <ScalableIcon icon={opened ? IconChevronDown : IconChevronRight} size={14} className="flex-none" />
        <span className="flex-none font-medium">{t('Story state')}</span>
        <span className="min-w-0 truncate">{stateSummary(state)}</span>
      </UnstyledButton>
      {progress}
      {opened && (
        <Stack gap={8} p="sm" className="rounded-lg bg-chatbox-background-secondary">
          <dl className="m-0 flex flex-col gap-2">
            {rows.map(
              ([label, value]) =>
                value && (
                  <div key={label}>
                    <dt className="text-xs text-chatbox-tint-tertiary">{label}</dt>
                    <dd className="m-0 whitespace-pre-line break-words text-sm [overflow-wrap:anywhere]">{value}</dd>
                  </div>
                )
            )}
          </dl>
          <Flex gap={8} wrap="wrap">
            <Button
              data-testid={TestId.story.stateEdit}
              variant="default"
              size="compact-sm"
              h={actionHeight}
              onClick={() => void NiceModal.show('story-state', { sessionId, messageId: msg.id, state })}
            >
              {t('Edit')}
            </Button>
            {updateButton}
            <Button
              data-testid={TestId.story.stateClear}
              variant="subtle"
              color="chatbox-error"
              size="compact-sm"
              h={actionHeight}
              disabled={pending}
              onClick={() => void clear()}
            >
              {t('Clear')}
            </Button>
          </Flex>
        </Stack>
      )}
    </Stack>
  )
}
