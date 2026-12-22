import NiceModal from '@ebay/nice-modal-react'
import { Flex, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import type { Message } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { rendererApplication } from '@/app/renderer-application'
import { ICON_SIZE, IconButton } from '@/components/common/IconButton'
import { useMyCopilots } from '@/hooks/useCopilots'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { greetingText, setGreeting } from '@/stores/session/greeting'
import * as toastActions from '@/stores/toastActions'

interface Props {
  sessionId: string
  msg: Message
  /** A reply is being generated. */
  disabled: boolean
}

const usable = (greetings: string[] | undefined) => greetings?.filter((greeting) => greeting.trim()) ?? []

/** Previous and next greeting under the opening message of a running character chat. */
export function GreetingSwitcher(props: Props) {
  const header = rendererApplication.sessionHooks.useSessionHeaderValue(props.sessionId, (session) => ({
    story: session?.settings?.story,
    copilotId: session?.copilotId,
  }))
  const story = header?.story
  if (story?.greetings) {
    return <Arrows {...props} greetings={usable(story.greetings)} char={story.characterName} user={story.userName} />
  }
  return header?.copilotId ? (
    <FromCopilot {...props} copilotId={header.copilotId} char={story?.characterName} user={story?.userName} />
  ) : null
}

/** For chats started before their greetings were kept with them. */
function FromCopilot({ copilotId, char, user, ...props }: Props & { copilotId: string; char?: string; user?: string }) {
  const { copilots } = useMyCopilots()
  const copilot = copilots.find((item) => item.id === copilotId)
  if (!copilot?.character) return null
  return (
    <Arrows
      {...props}
      greetings={usable(copilot.character.greetings)}
      char={char ?? (copilot.character.nickname || copilot.name)}
      user={user}
    />
  )
}

function Arrows({
  sessionId,
  msg,
  disabled,
  greetings,
  char,
  user,
}: Props & {
  greetings: string[]
  char: string
  user?: string
}) {
  const { t } = useTranslation()
  const size = useIsSmallScreen() ? 'lg' : undefined
  const busy = useRef(false)
  const [saving, setSaving] = useState(false)
  if (greetings.length < 2 || msg.contentParts.some((part) => part.type !== 'text')) return null

  const texts = greetings.map((greeting) => greetingText(greeting, { char, user }))
  const current = texts.indexOf(getMessageText(msg).trim())

  const choose = async (step: 1 | -1) => {
    if (busy.current) return
    busy.current = true
    setSaving(true)
    try {
      const from = current >= 0 ? current : step > 0 ? -1 : 0
      const text = texts[(from + step + texts.length) % texts.length]
      if (current < 0) {
        const confirmed = await NiceModal.show('confirm', {
          title: t('Replace this message?'),
          message: t('This message is not one of the greetings. Your text will be replaced.'),
          confirmText: t('Replace'),
          cancelText: t('Cancel'),
          danger: true,
        })
        if (confirmed !== true) return
      }
      await setGreeting(sessionId, msg, text)
    } catch (error) {
      console.error('Failed to change the greeting', error)
      toastActions.add(t('The greeting could not be changed.'))
    } finally {
      busy.current = false
      setSaving(false)
    }
  }

  return (
    <Flex align="center" gap={4}>
      <IconButton
        data-testid={TestId.story.greetingPrevious}
        icon={IconChevronLeft}
        size={size}
        iconSize={ICON_SIZE.inline}
        aria-label={t('Previous greeting')}
        disabled={disabled || saving}
        onClick={() => void choose(-1)}
      />
      <Text fz={12} c="chatbox-tertiary" className="tabular-nums" aria-live="polite">
        {current >= 0
          ? t('{{current}} of {{total}}', { current: current + 1, total: texts.length })
          : t('Changed greeting')}
      </Text>
      <IconButton
        data-testid={TestId.story.greetingNext}
        icon={IconChevronRight}
        size={size}
        iconSize={ICON_SIZE.inline}
        aria-label={t('Next greeting')}
        disabled={disabled || saving}
        onClick={() => void choose(1)}
      />
    </Flex>
  )
}
