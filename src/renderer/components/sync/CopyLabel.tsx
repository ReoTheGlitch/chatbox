import { Popover, Text, UnstyledButton } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { type SyntheticEvent, useState } from 'react'
import { useTranslation } from 'react-i18next'

/** Marks the second chat or character that sync made when both devices had changed one. */
export function CopyLabel({ kind = 'chat' }: { kind?: 'chat' | 'character' }) {
  const { t } = useTranslation()
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const explanation =
    kind === 'character'
      ? t(
          'This character was changed on both devices before they synced. This is the phone’s version. The character it came from holds the computer’s version.'
        )
      : t(
          'This chat was changed on both devices before they synced. This is the phone’s version. The chat it came from holds the computer’s version.'
        )
  // The row below must not open, start a long press or open its menu.
  const keep = (event: SyntheticEvent) => event.stopPropagation()

  return (
    <Popover opened={pinned || hovered} onChange={setPinned} withArrow width={240} position="bottom-end">
      <Popover.Target>
        <UnstyledButton
          data-testid={TestId.sync.copyLabel}
          aria-label={`${t('From phone')}: ${explanation}`}
          aria-expanded={pinned || hovered}
          className="shrink-0 rounded px-1 bg-chatbox-background-gray-secondary text-[11px] leading-4 text-chatbox-tint-secondary"
          onPointerDown={keep}
          onDoubleClick={keep}
          onClick={(event) => {
            event.stopPropagation()
            setPinned((open) => !open)
          }}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
          onBlur={() => setPinned(false)}
        >
          {t('From phone')}
        </UnstyledButton>
      </Popover.Target>
      <Popover.Dropdown onClick={keep}>
        <Text size="xs">{explanation}</Text>
      </Popover.Dropdown>
    </Popover>
  )
}
