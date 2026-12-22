import type { CharacterProfile } from '@chatbox/core/story'
import { Button, Flex, Stack, Text, Textarea } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { ICON_SIZE, IconButton } from '@/components/common/IconButton'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { LorebookRow } from './LorebookRow'

/** Greetings, final instructions and lorebook of a character copilot, in its editor. */
export function CharacterFields({
  character,
  onChange,
  onOpenLorebook,
}: {
  character: CharacterProfile
  onChange: (character: CharacterProfile) => void
  onOpenLorebook: () => void
}) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  // Keeps each textarea with its greeting when one above it is removed.
  const ids = useRef<string[]>([])
  while (ids.current.length < character.greetings.length) ids.current.push(uuidv4())
  const setGreetings = (greetings: string[]) => onChange({ ...character, greetings })

  return (
    <Stack gap={12} pt={12} className="border-0 border-t border-solid border-chatbox-border-primary">
      <Stack gap={8}>
        <Text fz={13} fw={600}>
          {t('Greetings')}
        </Text>
        <Text fz={12} c="chatbox-tertiary">
          {t('A new chat opens with one of these as the first reply.')}
        </Text>
        {character.greetings.map((greeting, index) => (
          <Flex key={ids.current[index]} gap={4} align="flex-start">
            <Textarea
              data-testid={TestId.story.greetingInput}
              aria-label={String(t('Greeting {{number}}', { number: index + 1 }))}
              className="min-w-0 flex-1"
              radius="md"
              autosize
              minRows={2}
              maxRows={8}
              value={greeting}
              onChange={(e) => {
                const value = e.currentTarget.value
                setGreetings(character.greetings.map((item, i) => (i === index ? value : item)))
              }}
            />
            <IconButton
              data-testid={TestId.story.greetingRemove}
              icon={IconTrash}
              size={isSmallScreen ? 'lg' : undefined}
              iconSize={ICON_SIZE.inline}
              aria-label={t('Remove greeting {{number}}', { number: index + 1 })}
              onClick={() => {
                ids.current.splice(index, 1)
                setGreetings(character.greetings.filter((_, i) => i !== index))
              }}
            />
          </Flex>
        ))}
        <Button
          data-testid={TestId.story.greetingAdd}
          variant="default"
          radius="md"
          size="compact-sm"
          h={isSmallScreen ? 44 : undefined}
          className="self-start"
          leftSection={<ScalableIcon icon={IconPlus} size={14} />}
          onClick={() => setGreetings([...character.greetings, ''])}
        >
          {t('Add greeting')}
        </Button>
      </Stack>
      <Textarea
        data-testid={TestId.story.finalInstructions}
        label={t('Final instructions')}
        description={t('Sent after the latest message, where models follow them best.')}
        radius="md"
        autosize
        minRows={2}
        maxRows={8}
        value={character.finalInstructions ?? ''}
        onChange={(e) => onChange({ ...character, finalInstructions: e.currentTarget.value || undefined })}
      />
      <LorebookRow lorebook={character.lorebook} onClick={onOpenLorebook} />
    </Stack>
  )
}
