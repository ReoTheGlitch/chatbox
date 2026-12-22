import { LORE_LIMITS, type SessionStory } from '@chatbox/core/story'
import NiceModal from '@ebay/nice-modal-react'
import { Button, Stack, Switch, Textarea, TextInput } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { getMessageText } from '@shared/utils/message'
import { IconPlus } from '@tabler/icons-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { rendererApplication } from '@/app/renderer-application'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { SettingsSection, useSettingsDensity } from '@/components/settings/SettingsLayout'
import { useFieldDraft } from '@/hooks/useFieldDraft'
import { LorebookRow } from './LorebookRow'

/** The texts a request would search, from the end of the open thread. */
async function readRecentTexts(sessionId: string): Promise<string[]> {
  const page = await rendererApplication.sessions.readSessionTranscriptWindow({
    sessionId,
    origin: 'tail',
    limit: LORE_LIMITS.scanDepth,
  })
  return (page?.messages ?? [])
    .map((row) => row.message)
    .filter((message) => (message.role === 'user' || message.role === 'assistant') && !message.isSummary)
    .map((message) => getMessageText(message))
    .filter(Boolean)
}

function useStoryText(value: string, commit: (value: string) => void) {
  const { draft, setDraft, flush } = useFieldDraft(
    value,
    (next) => {
      if (next.trim() === value.trim()) return 'unchanged'
      commit(next.trim())
      return 'applied'
    },
    600
  )
  return { value: draft, onChange: setDraft, onBlur: flush }
}

/** The story part of a chat's settings; without one, offers to add a lorebook. */
export function StorySettings({
  sessionId,
  story,
  characterName,
  onChange,
}: {
  sessionId: string
  story?: SessionStory
  characterName: string
  /** Resolves whether the story was saved. */
  onChange: (story: SessionStory) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const size = useSettingsDensity() === 'touch' ? 'md' : 'sm'
  // Two fields may commit before the stored chat catches up, so each builds on the latest.
  const latest = useRef(story)
  const seen = useRef(story)
  if (seen.current !== story) latest.current = seen.current = story
  const save = (patch: Partial<SessionStory>) => {
    latest.current = { characterName, ...latest.current, ...patch }
    return onChange(latest.current)
  }
  const userName = useStoryText(story?.userName ?? '', (value) => void save({ userName: value || undefined }))
  const finalInstructions = useStoryText(
    story?.finalInstructions ?? '',
    (value) => void save({ finalInstructions: value || undefined })
  )

  const openLorebook = async () => {
    const recentTexts = await readRecentTexts(sessionId).catch((error) => {
      console.error('Failed to read recent messages', error)
      return undefined
    })
    await NiceModal.show('lorebook-editor', {
      lorebook: latest.current?.lorebook,
      recentTexts,
      names: { char: latest.current?.characterName ?? characterName, user: latest.current?.userName },
      onSave: (lorebook: NonNullable<SessionStory['lorebook']>) => save({ lorebook }),
    })
  }

  const trackState = (
    <Switch
      data-testid={TestId.story.trackState}
      size={size}
      label={t('Keep track of the story state')}
      description={t('Makes one extra model call after each reply.')}
      classNames={{ body: size === 'md' ? 'min-h-11 items-center' : undefined }}
      checked={story?.trackState ?? false}
      onChange={(e) => void save({ trackState: e.currentTarget.checked || undefined })}
    />
  )

  if (!story) {
    return (
      <Stack gap={12}>
        {trackState}
        <Button
          data-testid={TestId.story.addLorebook}
          variant="default"
          size="compact-sm"
          h={size === 'md' ? 44 : undefined}
          className="self-start"
          leftSection={<ScalableIcon icon={IconPlus} size={14} />}
          onClick={async () => {
            if (await save({ lorebook: { entries: [] } })) await openLorebook()
          }}
        >
          {t('Add lorebook')}
        </Button>
      </Stack>
    )
  }

  return (
    <SettingsSection title={t('Story')} bare>
      <Stack gap={12}>
        <TextInput
          data-testid={TestId.story.userName}
          size={size}
          label={t('Your name in the story')}
          maxLength={60}
          value={userName.value}
          onChange={(e) => userName.onChange(e.currentTarget.value)}
          onBlur={userName.onBlur}
        />
        <Textarea
          data-testid={TestId.story.finalInstructions}
          size={size}
          label={t('Final instructions')}
          description={t('Sent after the latest message, where models follow them best.')}
          autosize
          minRows={2}
          maxRows={8}
          value={finalInstructions.value}
          onChange={(e) => finalInstructions.onChange(e.currentTarget.value)}
          onBlur={finalInstructions.onBlur}
        />
        <LorebookRow lorebook={story.lorebook} onClick={() => void openLorebook()} />
        {trackState}
      </Stack>
    </SettingsSection>
  )
}
