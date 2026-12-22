import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Flex, Loader, Stack, Switch, Text, Textarea, TextInput } from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { draftScene, type SceneDraft, StoryMemoryError, saveScene } from '@/stores/session/story-memory'
import * as toastActions from '@/stores/toastActions'
import { confirmDiscard } from './confirm'
import { parseKeys } from './lorebook-entry'

type Phase = 'drafting' | 'ready' | 'failed'

const SceneSummaryDialog = NiceModal.create(({ sessionId }: { sessionId: string }) => {
  const modal = useModal()
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const size = isSmallScreen ? 'md' : 'sm'
  const actionHeight = isSmallScreen ? 44 : undefined
  const [attempt, setAttempt] = useState(0)
  const [phase, setPhase] = useState<Phase>('drafting')
  const [streamed, setStreamed] = useState('')
  const [draft, setDraft] = useState<SceneDraft>()
  const [name, setName] = useState('')
  const [content, setContent] = useState('')
  const [always, setAlways] = useState(true)
  const [keys, setKeys] = useState('')
  const [error, setError] = useState<unknown>()
  const [saveError, setSaveError] = useState<unknown>()
  const [confirming, setConfirming] = useState(false)
  const busy = useRef(false)
  const abort = useRef<AbortController>()

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new attempt starts the call again
  useEffect(() => {
    const controller = new AbortController()
    abort.current = controller
    const current = () => !controller.signal.aborted
    setPhase('drafting')
    setStreamed('')
    setDraft(undefined)
    setError(undefined)
    setSaveError(undefined)
    draftScene(sessionId, {
      signal: controller.signal,
      onText: (text) => current() && setStreamed(text),
    }).then(
      (result) => {
        if (!current()) return
        setDraft(result)
        setName(result.name)
        setContent(result.content)
        setPhase('ready')
      },
      (reason) => {
        if (!current()) return
        console.error('Failed to summarize the scene', reason)
        setError(reason)
        setPhase('failed')
      }
    )
    return () => controller.abort()
  }, [sessionId, attempt])

  const describe = (reason: unknown) => {
    switch (reason instanceof StoryMemoryError ? reason.code : undefined) {
      case 'nothing-to-summarize':
        return t('There is nothing new to summarize.')
      case 'model':
        return t('The model did not answer. Check the model and your connection.')
      case 'empty':
        return t('The model returned no text.')
      case 'changed':
        return t('The chat changed in the meantime.')
      case 'full':
        return t('The lorebook would be too large.')
      default:
        return t('Something went wrong.')
    }
  }

  const edited = draft !== undefined && (name !== draft.name || content !== draft.content || keys.trim() !== '')

  const discardAllowed = async () => {
    if (!edited) return true
    busy.current = true
    setConfirming(true)
    try {
      return await confirmDiscard(t)
    } finally {
      busy.current = false
      setConfirming(false)
    }
  }
  const close = () => {
    abort.current?.abort()
    modal.resolve()
    void modal.hide()
    void modal.remove()
  }
  const requestClose = async () => {
    if (busy.current || !(await discardAllowed())) return
    close()
  }
  const retry = async () => {
    if (busy.current || !(await discardAllowed())) return
    setKeys('')
    setAttempt((value) => value + 1)
  }

  const keyList = parseKeys(keys)
  const canSave = phase === 'ready' && content.trim() !== '' && (always || keyList.length > 0)
  const save = async () => {
    if (!draft || busy.current) return
    busy.current = true
    setSaveError(undefined)
    try {
      await saveScene(
        sessionId,
        { ...draft, name: name.trim() || draft.name, content: content.trim() },
        always ? undefined : keyList
      )
      toastActions.add(t('Scene saved to the lorebook.'))
      close()
    } catch (reason) {
      console.error('Failed to save the scene', reason)
      setSaveError(reason)
    } finally {
      busy.current = false
    }
  }

  const retryable = !(error instanceof StoryMemoryError && error.code === 'nothing-to-summarize')
  const retryButton = (
    <Button
      data-testid={TestId.story.sceneRetry}
      variant="default"
      size="compact-sm"
      h={actionHeight}
      className="self-start"
      onClick={() => void retry()}
    >
      {t('Try again')}
    </Button>
  )

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={() => void requestClose()}
      closeOnEscape={!confirming}
      title={String(t('Summarize scene'))}
      centered
      size={600}
      radius={14}
      trapFocus={false}
    >
      <Stack gap={12} data-testid={TestId.story.sceneDialog}>
        {draft && (
          <Text fz={13} c="chatbox-secondary">
            {t('Messages covered: {{count}}', { count: draft.range.messageCount })}
          </Text>
        )}
        {Boolean(draft?.omittedMessages) && (
          <Text fz={13} c="chatbox-secondary">
            {t('Oldest messages left unread because they did not fit the model: {{count}}', {
              count: draft?.omittedMessages,
            })}
          </Text>
        )}

        {phase === 'drafting' && (
          <>
            <Flex align="center" gap={8} role="status">
              <Loader size={14} />
              <Text fz={13} c="chatbox-secondary">
                {t('Writing the summary…')}
              </Text>
            </Flex>
            {streamed && (
              <Text fz={14} className="max-h-[40vh] overflow-y-auto whitespace-pre-wrap break-words">
                {streamed}
              </Text>
            )}
          </>
        )}

        {phase === 'failed' && (
          <>
            <Text role="alert" fz={13} c="chatbox-error">
              {describe(error)}
            </Text>
            {retryable && retryButton}
          </>
        )}

        {phase === 'ready' && (
          <>
            <TextInput
              data-testid={TestId.story.sceneName}
              size={size}
              label={t('Title')}
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
            <Textarea
              data-testid={TestId.story.sceneText}
              size={size}
              label={t('Text')}
              autosize
              minRows={5}
              maxRows={12}
              value={content}
              onChange={(e) => setContent(e.currentTarget.value)}
            />
            <Switch
              size={size}
              label={t('Always include')}
              classNames={{ body: isSmallScreen ? 'min-h-11 items-center' : undefined }}
              checked={always}
              onChange={(e) => setAlways(e.currentTarget.checked)}
            />
            {!always && (
              <TextInput
                data-testid={TestId.story.sceneKeys}
                size={size}
                label={t('Keywords')}
                description={t('Separated by commas. The entry is used when one of them comes up.')}
                value={keys}
                onChange={(e) => setKeys(e.currentTarget.value)}
              />
            )}
            {saveError !== undefined && (
              <>
                <Text role="alert" fz={13} c="chatbox-error">
                  {saveError instanceof StoryMemoryError ? describe(saveError) : t('The scene could not be saved.')}
                </Text>
                {saveError instanceof StoryMemoryError && saveError.code === 'changed' && retryButton}
              </>
            )}
          </>
        )}
      </Stack>
      <AdaptiveModal.Actions>
        <Button
          data-testid={TestId.story.sceneCancel}
          variant="default"
          h={actionHeight}
          onClick={() => void requestClose()}
        >
          {t('Cancel')}
        </Button>
        {phase === 'ready' && (
          <Button data-testid={TestId.story.sceneSave} h={actionHeight} disabled={!canSave} onClick={() => void save()}>
            {t('Save')}
          </Button>
        )}
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})

export default SceneSummaryDialog
