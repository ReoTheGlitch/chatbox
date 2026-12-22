import { Avatar, Flex, Stack, Text, TextInput } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { ImageSource } from '@shared/types'
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react'
import { useTranslation } from 'react-i18next'
import Markdown from 'react-markdown'
import { ICON_SIZE, IconButton } from '@/components/common/IconButton'
import { ImageInStorage } from '@/components/Image'
import { useIsSmallScreen } from '@/hooks/useScreenChange'

const USER_NAME_MAX_LENGTH = 60

/** The opening message of a character chat before it starts. Nothing in it is loaded from the web. */
export function GreetingPreview({
  characterName,
  avatar,
  greeting,
  index,
  count,
  onIndexChange,
  userName,
  onUserNameChange,
}: {
  characterName: string
  avatar?: ImageSource
  greeting?: string
  index: number
  count: number
  onIndexChange: (index: number) => void
  userName: string
  onUserNameChange: (name: string) => void
}) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const arrow = isSmallScreen ? 'lg' : undefined

  return (
    <Stack gap="sm" py="md">
      <TextInput
        data-testid={TestId.story.userName}
        label={t('Your name in the story')}
        size={isSmallScreen ? 'md' : 'sm'}
        maw={320}
        maxLength={USER_NAME_MAX_LENGTH}
        autoComplete="off"
        value={userName}
        onChange={(e) => onUserNameChange(e.currentTarget.value)}
      />
      {greeting !== undefined && (
        <Flex gap="sm" align="flex-start">
          <Avatar src={avatar?.type === 'url' ? avatar.url : undefined} size={32} radius="xl">
            {avatar?.type === 'storage-key' ? (
              <ImageInStorage storageKey={avatar.storageKey} className="h-full w-full object-cover" />
            ) : (
              characterName.charAt(0).toUpperCase()
            )}
          </Avatar>
          <Stack gap={4} className="min-w-0 flex-1">
            <Text fz={13} fw={600}>
              {characterName}
            </Text>
            <div data-testid={TestId.story.greeting} className="break-words text-sm leading-relaxed [&_p]:my-2">
              <Markdown
                components={{
                  img: ({ alt }) => <span>{alt}</span>,
                  a: ({ children }) => <span>{children}</span>,
                }}
              >
                {greeting}
              </Markdown>
            </div>
            {count > 1 && (
              <Flex align="center" gap={4}>
                <IconButton
                  data-testid={TestId.story.greetingPrevious}
                  icon={IconChevronLeft}
                  size={arrow}
                  iconSize={ICON_SIZE.inline}
                  aria-label={t('Previous greeting')}
                  onClick={() => onIndexChange((index + count - 1) % count)}
                />
                <Text fz={12} c="chatbox-tertiary" className="tabular-nums" aria-live="polite">
                  {t('{{current}} of {{total}}', { current: index + 1, total: count })}
                </Text>
                <IconButton
                  data-testid={TestId.story.greetingNext}
                  icon={IconChevronRight}
                  size={arrow}
                  iconSize={ICON_SIZE.inline}
                  aria-label={t('Next greeting')}
                  onClick={() => onIndexChange((index + 1) % count)}
                />
              </Flex>
            )}
          </Stack>
        </Flex>
      )}
    </Stack>
  )
}
