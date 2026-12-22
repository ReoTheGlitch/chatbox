import { Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import type { SkippedChat, SyncSummary } from '@/sync/lan-sync-store'
import { skipReasonText } from './messages'

export function SyncResultSummary({ summary }: { summary: SyncSummary }) {
  const { t } = useTranslation()
  const { characters } = summary
  const counts = [
    summary.received > 0 && t('Received from the computer: {{count}}', { count: summary.received }),
    summary.sent > 0 && t('Sent to the computer: {{count}}', { count: summary.sent }),
    summary.copies > 0 && t('Changed on both, kept as second chats: {{count}}', { count: summary.copies }),
    summary.deletedHere > 0 && t('Deleted on this phone: {{count}}', { count: summary.deletedHere }),
    summary.deletedThere > 0 && t('Deleted on the computer: {{count}}', { count: summary.deletedThere }),
    characters.received > 0 && t('Characters received from the computer: {{count}}', { count: characters.received }),
    characters.sent > 0 && t('Characters sent to the computer: {{count}}', { count: characters.sent }),
    characters.copies > 0 && t('Characters changed on both, kept twice: {{count}}', { count: characters.copies }),
    characters.deletedHere > 0 && t('Characters deleted on this phone: {{count}}', { count: characters.deletedHere }),
    characters.deletedThere > 0 &&
      t('Characters deleted on the computer: {{count}}', { count: characters.deletedThere }),
    !!summary.folders?.changed && t('Projects changed: {{count}}', { count: summary.folders.changed }),
    !!summary.folders?.moved && t('Chats moved between projects: {{count}}', { count: summary.folders.moved }),
  ].filter((line): line is string => !!line)

  return (
    <div className="flex flex-col gap-1 px-4 py-3" data-testid={TestId.sync.result}>
      <Text size="sm" fw={500}>
        {t('Last sync: {{time}}', { time: dayjs(summary.at).format('YYYY-MM-DD HH:mm') })}
      </Text>
      {counts.length === 0 && summary.skipped.length === 0 && characters.skipped.length === 0 && (
        <Text size="sm">{t('Everything was up to date.')}</Text>
      )}
      {counts.map((line) => (
        <Text key={line} size="sm">
          {line}
        </Text>
      ))}
      <SkippedList
        title={t('Skipped: {{count}}', { count: summary.skipped.length })}
        unnamed={t('A chat that is not on this phone')}
        skipped={summary.skipped}
      />
      <SkippedList
        title={t('Skipped characters: {{count}}', { count: characters.skipped.length })}
        unnamed={t('A character that is not on this phone')}
        skipped={characters.skipped}
      />
    </div>
  )
}

function SkippedList({ title, unnamed, skipped }: { title: string; unnamed: string; skipped: SkippedChat[] }) {
  const { t } = useTranslation()
  if (!skipped.length) return null
  return (
    <>
      <Text size="sm" c="chatbox-warning">
        {title}
      </Text>
      <ul className="m-0 ps-5">
        {skipped.map((skip) => (
          <li key={`${skip.side}:${skip.chatId}:${skip.reason}`}>
            <Text size="xs" c="chatbox-secondary">
              {t('{{name}}: {{reason}}', {
                name: skip.name ?? unnamed,
                reason: skipReasonText(t, skip.reason),
                interpolation: { escapeValue: false },
              })}
            </Text>
          </li>
        ))}
      </ul>
    </>
  )
}
