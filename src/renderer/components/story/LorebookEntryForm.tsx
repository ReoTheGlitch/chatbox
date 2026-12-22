import type { LoreEntry } from '@chatbox/core/story'
import { Collapse, NumberInput, Stack, Switch, Text, Textarea, TextInput, UnstyledButton } from '@mantine/core'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { joinKeys, parseKeys } from './lorebook-entry'

export interface EntryDraft {
  entry: LoreEntry
  keys: string
  secondaryKeys: string
}

export const toDraft = (entry: LoreEntry): EntryDraft => ({
  entry,
  keys: joinKeys(entry.keys),
  secondaryKeys: joinKeys(entry.secondaryKeys),
})

export function fromDraft(draft: EntryDraft, original: LoreEntry): LoreEntry {
  const secondaryKeys = parseKeys(draft.secondaryKeys, original.secondaryKeys)
  return {
    ...draft.entry,
    name: draft.entry.name || undefined,
    keys: parseKeys(draft.keys, original.keys),
    secondaryKeys: secondaryKeys.length || original.secondaryKeys ? secondaryKeys : undefined,
  }
}

export function LorebookEntryForm({ draft, onChange }: { draft: EntryDraft; onChange: (draft: EntryDraft) => void }) {
  const { t } = useTranslation()
  const size = useIsSmallScreen() ? 'md' : 'sm'
  const { entry } = draft
  const [advanced, setAdvanced] = useState(false)
  const update = (patch: Partial<LoreEntry>) => onChange({ ...draft, entry: { ...entry, ...patch } })

  return (
    <Stack gap={12}>
      <TextInput
        size={size}
        label={t('Name')}
        value={entry.name ?? ''}
        onChange={(e) => update({ name: e.currentTarget.value })}
      />
      <TextInput
        size={size}
        label={t('Keywords')}
        description={t('Separated by commas. The entry is used when one of them comes up.')}
        value={draft.keys}
        onChange={(e) => onChange({ ...draft, keys: e.currentTarget.value })}
      />
      {entry.regex && (
        <Text fz={12} c="chatbox-tertiary">
          {t('This entry was made for regular expressions. Only plain text keywords match.')}
        </Text>
      )}
      <Textarea
        size={size}
        label={t('Text')}
        autosize
        minRows={4}
        maxRows={12}
        value={entry.content}
        onChange={(e) => update({ content: e.currentTarget.value })}
      />
      <Switch
        size={size}
        label={t('Always use')}
        checked={entry.constant ?? false}
        onChange={(e) => update({ constant: e.currentTarget.checked })}
      />
      <UnstyledButton
        onClick={() => setAdvanced((value) => !value)}
        aria-expanded={advanced}
        className="flex min-h-11 items-center gap-1 self-start text-sm font-medium text-chatbox-tint-secondary sm:min-h-0"
      >
        <ScalableIcon icon={advanced ? IconChevronDown : IconChevronRight} size={14} />
        {t('Advanced')}
      </UnstyledButton>
      <Collapse in={advanced}>
        <Stack gap={12}>
          <TextInput
            size={size}
            label={t('Secondary keywords')}
            description={t('When filled in, one of these must come up as well.')}
            value={draft.secondaryKeys}
            onChange={(e) => onChange({ ...draft, secondaryKeys: e.currentTarget.value })}
          />
          <Switch
            size={size}
            label={t('Match case')}
            checked={entry.caseSensitive ?? false}
            onChange={(e) => update({ caseSensitive: e.currentTarget.checked })}
          />
          <Switch
            size={size}
            label={t('Whole words only')}
            checked={entry.wholeWords ?? false}
            onChange={(e) => update({ wholeWords: e.currentTarget.checked })}
          />
          <NumberInput
            size={size}
            label={t('Order')}
            description={t('Lower numbers come first.')}
            allowDecimal={false}
            value={entry.order}
            onChange={(value) => update({ order: typeof value === 'number' ? value : 0 })}
          />
          <NumberInput
            size={size}
            label={t('Priority')}
            description={t('Higher numbers are kept when space runs out.')}
            allowDecimal={false}
            value={entry.priority ?? ''}
            onChange={(value) => update({ priority: typeof value === 'number' ? value : undefined })}
          />
        </Stack>
      </Collapse>
    </Stack>
  )
}
