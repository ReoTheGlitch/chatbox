import { readCharacterProfile } from '@chatbox/core/application/copilots'
import type { Lorebook } from '@chatbox/core/story'
import NiceModal, { useModal } from '@ebay/nice-modal-react'
import {
  Box,
  Button,
  Collapse,
  FileButton,
  Flex,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  UnstyledButton,
} from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { COPILOT_PROMPT_MAX_CHARS, type CopilotDetail } from '@shared/types'
import { IconCamera, IconChevronDown, IconChevronRight, IconPlus, IconUpload } from '@tabler/icons-react'
import { isEqual } from 'lodash'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { handleImageInputAndSave, ImageInStorage } from '@/components/Image'
import { CharacterFields } from '@/components/story/CharacterFields'
import { confirmDiscard } from '@/components/story/confirm'
import { useCopilotMemory } from '@/hooks/useCopilots'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { trackingEvent } from '@/packages/event'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { add as addToast } from '@/stores/toastActions'
import {
  CharacterChangedBySyncError,
  type CharacterSaveGuard,
  copilotEditorId,
  openEditors,
  useOpenEditor,
} from '@/sync/open-editors'
import CopilotAvatar from './CopilotAvatar'
import { CopilotMemoriesList } from './CopilotMemoriesList'

const MAX_IMAGE_SIZE = 5 * 1024 * 1024 // 5MB
/** Character cards often hold far longer prompts than are typed by hand. */
const CHARACTER_PROMPT_MAX_CHARS = 200_000

export interface CopilotSettingsModalProps {
  copilot?: CopilotDetail | null
  /** A rejection keeps the form open. */
  onSave: (copilot: CopilotDetail, guard: CharacterSaveGuard) => unknown
  onDelete?: (id: string) => void
  mode?: 'create' | 'edit'
}

const CopilotSettingsModal = NiceModal.create(
  ({ copilot, onSave, onDelete: _onDelete, mode = 'create' }: CopilotSettingsModalProps) => {
    const modal = useModal()
    const promptId = useId()
    const { t } = useTranslation()
    const isSmallScreen = useIsSmallScreen()
    const [formData, setFormData] = useState<CopilotDetail | null>(null)
    const [errors, setErrors] = useState<Record<string, string>>({})
    const { readEnabled: readCopilotMemoryEnabled, setEnabled: setCopilotMemory } = useCopilotMemory()
    const [memoryEnabled, setMemoryEnabled] = useState<boolean>()
    const [moreOpened, setMoreOpened] = useState(false)
    const initialRef = useRef<{ data: CopilotDetail; memory?: boolean; syncVersion?: number }>()
    // Sync leaves a character alone while it is being edited. A new one has nothing to overwrite.
    const editorId = copilot ? copilotEditorId(copilot.id) : ''
    useOpenEditor(editorId, Boolean(copilot) && modal.visible)
    const savingRef = useRef(false)
    // A dialog opened on top of this one; Escape and outside clicks belong to it.
    const [nested, setNested] = useState(false)
    const nestedRef = useRef(false)

    useEffect(() => {
      if (!modal.visible) return

      let active = true
      if (copilot) {
        initialRef.current = {
          data: { ...copilot, character: readCharacterProfile(copilot) },
          syncVersion: openEditors.syncVersion(copilotEditorId(copilot.id)),
        }
        setFormData(initialRef.current.data)
        setMemoryEnabled(undefined)
        setMoreOpened(Boolean(copilot.backgroundImage))
        readCopilotMemoryEnabled(copilot.id)
          .then((enabled) => {
            if (!active) return
            if (initialRef.current) initialRef.current.memory = enabled
            setMemoryEnabled(enabled)
            if (enabled) setMoreOpened(true)
          })
          .catch((error) => console.error('CopilotSettingsModal: failed to load memory ownership', error))
      } else {
        initialRef.current = { data: { id: uuidv4(), name: '', prompt: '', description: '' }, memory: false }
        setFormData(initialRef.current.data)
        setMemoryEnabled(false)
        setMoreOpened(false)
      }
      setErrors({})

      // Snapshot the switch when the modal opens; it is applied on save like every
      // other field, so later changes elsewhere must not overwrite the draft.
      return () => {
        active = false
      }
    }, [modal.visible, copilot, readCopilotMemoryEnabled])

    const updateField = <K extends keyof CopilotDetail>(field: K, value: CopilotDetail[K]) => {
      if (!formData) return
      setFormData({ ...formData, [field]: value })
      if (errors[field]) {
        setErrors({ ...errors, [field]: '' })
      }
    }

    const handleIconUpload = (file: File | null) => {
      if (!file || !formData) return
      if (file.size > MAX_IMAGE_SIZE) {
        setErrors((prev) => ({ ...prev, avatar: t('Support jpg or png file smaller than 5MB') }))

        return
      }
      const key = StorageKeyGenerator.picture(`copilot-icon:${formData.id}`)
      handleImageInputAndSave(
        file,
        key,
        () => {
          updateField('avatar', { type: 'storage-key', storageKey: key })
        },
        (k, v) => currentBlobStorage.set(k, v)
      )
    }

    const handleBackgroundUpload = (file: File | null) => {
      if (!file || !formData) return
      if (file.size > MAX_IMAGE_SIZE) {
        setErrors((prev) => ({ ...prev, backgroundImage: t('Support jpg or png file smaller than 5MB') }))
        return
      }
      const key = StorageKeyGenerator.picture(`copilot-bg:${formData.id}`)
      handleImageInputAndSave(
        file,
        key,
        () => {
          updateField('backgroundImage', { type: 'storage-key', storageKey: key })
        },
        (k, v) => currentBlobStorage.set(k, v)
      )
    }

    const validate = (): boolean => {
      if (!formData) return false
      const newErrors: Record<string, string> = {}

      if (!formData.name?.trim()) {
        newErrors.name = t('cannot be empty')
      }
      if (!formData.prompt?.trim()) {
        newErrors.prompt = t('cannot be empty')
      } else if (formData.prompt.trim().length > promptMaxChars) {
        newErrors.prompt = t('Prompt cannot exceed {{max}} characters', { max: promptMaxChars })
      }

      setErrors(newErrors)
      return Object.keys(newErrors).length === 0
    }

    const promptMaxChars = formData?.character ? CHARACTER_PROMPT_MAX_CHARS : COPILOT_PROMPT_MAX_CHARS

    const runNested = async <T,>(open: () => Promise<T>): Promise<T | undefined> => {
      if (nestedRef.current) return undefined
      nestedRef.current = true
      setNested(true)
      try {
        return await open()
      } finally {
        nestedRef.current = false
        setNested(false)
      }
    }

    const handleClose = async () => {
      if (nestedRef.current) return
      const initial = initialRef.current
      const changed =
        !isEqual(formData, initial?.data) || (initial?.memory !== undefined && initial.memory !== memoryEnabled)
      if (changed && !(await runNested(() => confirmDiscard(t)))) return
      modal.resolve()
      modal.hide()
    }

    const openLorebook = () =>
      runNested(() =>
        NiceModal.show('lorebook-editor', {
          lorebook: formData?.character?.lorebook,
          onSave: (lorebook: Lorebook) =>
            setFormData((data) => (data?.character ? { ...data, character: { ...data.character, lorebook } } : data)),
        })
      )

    const handleSave = async () => {
      if (!formData || memoryEnabled === undefined || savingRef.current) return
      if (!validate()) return
      const taken = initialRef.current?.syncVersion

      const trimmedData = {
        createdAt: Date.now(),
        ...formData,
        name: formData.name.trim(),
        prompt: formData.prompt.trim(),
        ...(formData.character && {
          character: { ...formData.character, greetings: formData.character.greetings.filter((g) => g.trim()) },
        }),
        description: formData.description?.trim(),
        updatedAt: Date.now(),
      }

      savingRef.current = true
      try {
        await onSave(trimmedData, {
          changedBySync: () => taken !== undefined && openEditors.changedBySync(editorId, taken),
        })
      } catch (error) {
        console.warn('CopilotSettingsModal: not saved', error instanceof Error ? error.name : 'error')
        addToast(
          error instanceof CharacterChangedBySyncError
            ? t(
                'This character changed through sync, so your change was not saved. Copy your text, then open it again.'
              )
            : t('The character could not be saved.')
        )
        return
      } finally {
        savingRef.current = false
      }
      setCopilotMemory({ id: trimmedData.id, name: trimmedData.name }, memoryEnabled)
      trackingEvent(mode === 'edit' ? 'edit_copilot' : 'create_copilot', { event_category: 'user' })
      modal.resolve(trimmedData)
      modal.hide()
    }

    if (!formData) return null

    const promptLength = (formData.prompt || '').length

    return (
      <AdaptiveModal
        opened={modal.visible}
        onClose={() => void handleClose()}
        closeOnEscape={!nested}
        title={mode === 'edit' ? t('Edit Copilot') : t('New Copilot')}
        centered
        size={560}
        radius={14}
        trapFocus={false}
      >
        <Stack gap={18}>
          <Stack gap={6}>
            <Flex gap={14} align="flex-start">
              <FileButton onChange={handleIconUpload} accept="image/png,image/jpeg">
                {(props) => (
                  <UnstyledButton {...props} aria-label={t('Upload icon')} className="flex-none">
                    <CopilotAvatar copilot={formData} size={64} radius={14}>
                      <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-chatbox-background-primary text-chatbox-tint-secondary shadow-md">
                        <ScalableIcon icon={IconCamera} size={13} />
                      </span>
                    </CopilotAvatar>
                  </UnstyledButton>
                )}
              </FileButton>
              <Stack gap={8} className="min-w-0 flex-1">
                <TextInput
                  aria-label={t('Name') || ''}
                  placeholder={t('Name') || ''}
                  radius="md"
                  styles={{ input: { fontWeight: 500 } }}
                  value={formData.name || ''}
                  onChange={(e) => updateField('name', e.currentTarget.value)}
                  error={errors.name}
                  autoFocus={!isSmallScreen}
                />
                {/* A one-row autosizing textarea looks like an input but keeps line breaks in existing descriptions. */}
                <Textarea
                  aria-label={t('Description') || ''}
                  placeholder={t('One-line description (optional)') || ''}
                  radius="md"
                  autosize
                  minRows={1}
                  maxRows={4}
                  value={formData.description || ''}
                  onChange={(e) => updateField('description', e.currentTarget.value)}
                />
              </Stack>
            </Flex>
            {errors.avatar && (
              <Text size="xs" c="chatbox-error">
                {errors.avatar}
              </Text>
            )}
          </Stack>

          <Stack gap={6}>
            <Text fz={13} fw={600} component="label" htmlFor={promptId}>
              {t('Prompt')}
            </Text>
            <Box className="relative">
              <Textarea
                id={promptId}
                placeholder={t('Copilot Prompt Demo') || ''}
                radius="md"
                value={formData.prompt || ''}
                onChange={(e) => updateField('prompt', e.currentTarget.value)}
                error={errors.prompt}
                maxLength={promptMaxChars}
                minRows={8}
                maxRows={14}
                autosize
                styles={{ input: { paddingBottom: 24, lineHeight: 1.6 } }}
              />
              {!errors.prompt && (
                <Text
                  fz={11}
                  c="chatbox-tertiary"
                  className="pointer-events-none absolute bottom-2 right-2.5 tabular-nums"
                >
                  {t('{{count}} characters', { count: promptLength })}
                </Text>
              )}
            </Box>
            <Text fz={12} c="chatbox-tertiary">
              {t('The copilot starts every chat with this text as its system prompt.')}
            </Text>
          </Stack>

          {formData.character ? (
            <CharacterFields
              character={formData.character}
              onChange={(character) => updateField('character', character)}
              onOpenLorebook={() => void openLorebook()}
            />
          ) : (
            <Button
              data-testid={TestId.story.addCharacter}
              variant="default"
              size="compact-sm"
              radius="md"
              h={isSmallScreen ? 44 : undefined}
              className="self-start"
              leftSection={<ScalableIcon icon={IconPlus} size={14} />}
              onClick={() => updateField('character', { greetings: [] })}
            >
              {t('Add greeting or lorebook')}
            </Button>
          )}

          <Stack gap={12} pt={12} className="border-0 border-t border-solid border-chatbox-border-primary">
            <UnstyledButton
              onClick={() => setMoreOpened((value) => !value)}
              aria-expanded={moreOpened}
              className="flex items-center gap-1 self-start text-chatbox-tint-secondary"
            >
              <ScalableIcon icon={moreOpened ? IconChevronDown : IconChevronRight} size={14} />
              <Text span fz={13} fw={500} c="inherit">
                {t('More settings')}
              </Text>
            </UnstyledButton>
            <Collapse in={moreOpened}>
              <Stack gap={12}>
                <Flex justify="space-between" align="center" gap="md" wrap="nowrap">
                  <Stack gap={2} className="min-w-0">
                    <Text fz={14}>{t('Copilot Memory')}</Text>
                    <Text fz={12} c="chatbox-tertiary">
                      {t(
                        'All chats with this Copilot use its shared memory when on, or follow Global Memory when off.'
                      )}
                    </Text>
                  </Stack>
                  <Switch
                    checked={memoryEnabled ?? false}
                    disabled={memoryEnabled === undefined}
                    onChange={(e) => setMemoryEnabled(e.currentTarget.checked)}
                  />
                </Flex>
                {mode === 'edit' && <CopilotMemoriesList copilotId={formData.id} />}

                <Flex justify="space-between" align="center" gap="md" wrap="nowrap">
                  <Stack gap={2} className="min-w-0">
                    <Text fz={14}>{t('Chat background')}</Text>
                    <Text fz={12} c="chatbox-tertiary">
                      {t('Shown behind messages while this copilot is in use')}
                    </Text>
                    {errors.backgroundImage && (
                      <Text size="xs" c="chatbox-error">
                        {errors.backgroundImage}
                      </Text>
                    )}
                  </Stack>
                  <Flex align="center" gap={8} className="flex-none">
                    {formData.backgroundImage && (
                      <div className="h-7 w-7 overflow-hidden rounded-md border border-solid border-chatbox-border-primary">
                        {formData.backgroundImage.type === 'storage-key' ? (
                          <ImageInStorage
                            storageKey={formData.backgroundImage.storageKey}
                            className="h-full w-full object-cover object-center"
                          />
                        ) : (
                          <img src={formData.backgroundImage.url} alt="" className="h-full w-full object-cover" />
                        )}
                      </div>
                    )}
                    <FileButton onChange={handleBackgroundUpload} accept="image/png,image/jpeg">
                      {(props) => (
                        <Button
                          {...props}
                          variant="default"
                          size="compact-sm"
                          radius="md"
                          fz={12}
                          leftSection={<ScalableIcon icon={IconUpload} size={13} />}
                        >
                          {t('Upload')}
                        </Button>
                      )}
                    </FileButton>
                  </Flex>
                </Flex>
              </Stack>
            </Collapse>
          </Stack>
        </Stack>

        <div className="sticky bottom-0 z-[1] bg-chatbox-background-primary pb-xxs">
          <AdaptiveModal.Actions>
            <AdaptiveModal.CloseButton variant="default" color="chatbox-gray" onClick={() => void handleClose()} />
            <Button disabled={memoryEnabled === undefined} onClick={() => void handleSave()}>
              {mode === 'edit' ? t('Save') : t('Create')}
            </Button>
          </AdaptiveModal.Actions>
        </div>
      </AdaptiveModal>
    )
  }
)

export default CopilotSettingsModal
