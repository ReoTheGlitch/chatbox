import { STORY_STATE_LIMITS, type StoryState } from '@chatbox/core/story'
import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Stack, Text, Textarea, TextInput } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { isEqual } from 'lodash'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { setStoryState } from '@/stores/session/story-memory'
import { confirmDiscard } from './confirm'

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

const toFields = (state: StoryState) => ({
  time: state.time ?? '',
  place: state.place ?? '',
  present: state.present.join('\n'),
  relationships: state.relationships.join('\n'),
  openThreads: state.openThreads.join('\n'),
})

const StoryStateDialog = NiceModal.create(
  ({ sessionId, messageId, state }: { sessionId: string; messageId: string; state: StoryState }) => {
    const modal = useModal()
    const { t } = useTranslation()
    const isSmallScreen = useIsSmallScreen()
    const size = isSmallScreen ? 'md' : 'sm'
    const actionHeight = isSmallScreen ? 44 : undefined
    const [initial] = useState(() => toFields(state))
    const [fields, setFields] = useState(initial)
    const [error, setError] = useState<string>()
    const busy = useRef(false)
    const [confirming, setConfirming] = useState(false)

    const close = () => {
      modal.resolve()
      void modal.hide()
      void modal.remove()
    }
    const requestClose = async () => {
      if (busy.current) return
      if (!isEqual(fields, initial)) {
        busy.current = true
        setConfirming(true)
        const discard = await confirmDiscard(t)
        busy.current = false
        setConfirming(false)
        if (!discard) return
      }
      close()
    }
    const save = async () => {
      if (busy.current) return
      const next: StoryState = {
        time: fields.time.trim() || undefined,
        place: fields.place.trim() || undefined,
        present: lines(fields.present),
        relationships: lines(fields.relationships),
        openThreads: lines(fields.openThreads),
      }
      const lists = [next.present, next.relationships, next.openThreads]
      const texts = [next.time ?? '', next.place ?? '', ...lists.flat()]
      if (
        lists.some((list) => list.length > STORY_STATE_LIMITS.items) ||
        texts.some((text) => text.length > STORY_STATE_LIMITS.chars)
      ) {
        setError(
          String(
            t('Use at most {{items}} lines per list and {{chars}} characters per line.', {
              items: STORY_STATE_LIMITS.items,
              chars: STORY_STATE_LIMITS.chars,
            })
          )
        )
        return
      }
      busy.current = true
      try {
        await setStoryState(sessionId, messageId, next)
        close()
      } catch (reason) {
        console.error('Failed to save the story state', reason)
        setError(String(t('The story state could not be saved.')))
      } finally {
        busy.current = false
      }
    }
    const field = (key: keyof typeof fields) => ({
      size,
      value: fields[key],
      onChange: (e: { currentTarget: { value: string } }) => {
        const value = e.currentTarget.value
        setFields((current) => ({ ...current, [key]: value }))
      },
    })
    const list = { autosize: true, minRows: 2, maxRows: 6, description: t('One per line.') }

    return (
      <AdaptiveModal
        opened={modal.visible}
        onClose={() => void requestClose()}
        closeOnEscape={!confirming}
        title={String(t('Edit story state'))}
        centered
        size={560}
        radius={14}
        trapFocus={false}
      >
        <Stack gap={12} data-testid={TestId.story.stateDialog}>
          <TextInput label={t('Time')} {...field('time')} />
          <TextInput label={t('Place')} {...field('place')} />
          <Textarea label={t('Present')} {...list} {...field('present')} />
          <Textarea label={t('Relationships')} {...list} {...field('relationships')} />
          <Textarea label={t('Open threads')} {...list} {...field('openThreads')} />
          {error && (
            <Text role="alert" fz={13} c="chatbox-error">
              {error}
            </Text>
          )}
        </Stack>
        <AdaptiveModal.Actions>
          <Button variant="default" h={actionHeight} onClick={() => void requestClose()}>
            {t('Cancel')}
          </Button>
          <Button data-testid={TestId.story.stateSave} h={actionHeight} onClick={() => void save()}>
            {t('Save')}
          </Button>
        </AdaptiveModal.Actions>
      </AdaptiveModal>
    )
  }
)

export default StoryStateDialog
