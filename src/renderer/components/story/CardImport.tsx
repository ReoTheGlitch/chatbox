import { type ImportedCard, readCharacterCard } from '@chatbox/core/story'
import { Avatar, Button, FileButton, Flex, Stack, Text } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { useNavigate } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { trackingEvent } from '@/packages/event'
import { add as addToast } from '@/stores/toastActions'
import { MAX_PICTURE_SIZE, pictureDataUrl, saveImportedCard } from './import-card'
import { importErrorMessage, importNoteMessages } from './messages'

interface Preview {
  card: ImportedCard
  picture?: string
}

/** A button that picks a character card file, shows what is in it and saves it as a copilot. */
export function CardImport({ children }: { children: (pick: () => void) => ReactNode }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const isSmallScreen = useIsSmallScreen()
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const resetFile = useRef<() => void>(null)

  const read = async (file: File | null) => {
    resetFile.current?.()
    if (!file) return
    setError(undefined)
    try {
      const card = readCharacterCard(new Uint8Array(await file.arrayBuffer()))
      const picture =
        card.picture && card.picture.bytes.length <= MAX_PICTURE_SIZE ? await pictureDataUrl(card.picture) : undefined
      setPreview({ card, picture })
    } catch (cause) {
      setPreview(undefined)
      setError(importErrorMessage(t, cause))
    }
  }

  const close = () => {
    if (saving) return
    setPreview(undefined)
    setError(undefined)
  }

  const save = async (startChat: boolean) => {
    if (!preview || saving) return
    setSaving(true)
    setError(undefined)
    try {
      const copilot = await saveImportedCard(preview.card)
      trackingEvent('create_copilot', { event_category: 'user' })
      setPreview(undefined)
      if (startChat) void navigate({ to: '/', search: { copilotId: copilot.id } })
      else addToast(t('{{name}} was added to My Copilots', { name: copilot.name }))
    } catch (cause) {
      console.error('Failed to save imported character', cause)
      setError(String(t('The character could not be saved.')))
    } finally {
      setSaving(false)
    }
  }

  const card = preview?.card
  const actionHeight = isSmallScreen ? 44 : undefined
  const notes = card
    ? importNoteMessages(t, card.notes).concat(
        card.picture && card.picture.bytes.length > MAX_PICTURE_SIZE
          ? [t('The picture is larger than 5MB and is left out.')]
          : []
      )
    : []
  const errorText = error && (
    <Text role="alert" fz={13} c="chatbox-error" data-testid={TestId.story.importError}>
      {error}
    </Text>
  )

  return (
    <>
      {/* No `accept`: Android's picker hides files with unusual extensions. The reader decides. */}
      <FileButton
        resetRef={resetFile}
        onChange={read}
        inputProps={{ 'data-testid': TestId.story.importFile } as object}
      >
        {(props) => children(props.onClick)}
      </FileButton>
      <AdaptiveModal
        opened={Boolean(preview || error)}
        onClose={close}
        title={t('Import character card')}
        centered
        size={520}
        radius={14}
        trapFocus={false}
      >
        <Stack gap={14} data-testid={TestId.story.importDialog}>
          {card && (
            <>
              <Flex gap={14} align="center">
                <Avatar src={preview.picture} size={72} radius={14}>
                  {card.name.charAt(0).toUpperCase()}
                </Avatar>
                <Stack gap={2} className="min-w-0">
                  <Text fz={18} fw={600} lineClamp={2}>
                    {card.name}
                  </Text>
                  {card.character.creator && (
                    <Text fz={12} c="chatbox-tertiary" truncate>
                      {t('By {{creator}}', { creator: card.character.creator })}
                    </Text>
                  )}
                  <Text fz={12} c="chatbox-tertiary">
                    {t('Greetings: {{count}}', { count: card.character.greetings.length })}
                    {' · '}
                    {t('Lorebook entries: {{count}}', { count: card.character.lorebook?.entries.length ?? 0 })}
                  </Text>
                </Stack>
              </Flex>
              {card.character.creatorNotes && (
                <Stack gap={4}>
                  <Text fz={12} fw={600} c="chatbox-tertiary">
                    {t('Creator notes')}
                  </Text>
                  <Text
                    fz={13}
                    className="max-h-[30vh] overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-chatbox-background-secondary px-3 py-2"
                  >
                    {card.character.creatorNotes}
                  </Text>
                </Stack>
              )}
              {notes.length > 0 && (
                <Stack gap={2}>
                  {notes.map((note) => (
                    <Text key={note} fz={12} c="chatbox-secondary">
                      {note}
                    </Text>
                  ))}
                </Stack>
              )}
            </>
          )}
          {errorText}
          <AdaptiveModal.Actions>
            <Button variant="default" h={actionHeight} disabled={saving} onClick={close}>
              {t('Cancel')}
            </Button>
            {card && (
              <>
                <Button
                  data-testid={TestId.story.importSave}
                  variant="default"
                  h={actionHeight}
                  disabled={saving}
                  onClick={() => void save(false)}
                >
                  {t('Save')}
                </Button>
                <Button
                  data-testid={TestId.story.importStart}
                  h={actionHeight}
                  loading={saving}
                  onClick={() => void save(true)}
                >
                  {t('Save and start chat')}
                </Button>
              </>
            )}
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </>
  )
}
