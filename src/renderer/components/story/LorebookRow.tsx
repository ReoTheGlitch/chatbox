import type { Lorebook } from '@chatbox/core/story'
import { UnstyledButton } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { IconBook, IconChevronRight } from '@tabler/icons-react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'

export function LorebookRow({ lorebook, onClick }: { lorebook?: Lorebook; onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <UnstyledButton
      data-testid={TestId.story.lorebookRow}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-2 rounded-lg border border-solid border-chatbox-border-primary px-3 py-2 text-sm text-chatbox-tint-primary"
    >
      <ScalableIcon icon={IconBook} size={16} className="text-chatbox-tint-secondary" />
      <span className="flex-1">{t('Lorebook, {{count}} entries', { count: lorebook?.entries.length ?? 0 })}</span>
      <ScalableIcon icon={IconChevronRight} size={16} className="text-chatbox-tint-tertiary" />
    </UnstyledButton>
  )
}
