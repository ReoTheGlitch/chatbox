import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Input, Text } from '@mantine/core'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { rendererApplication } from '@/app/renderer-application'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useIsSmallScreen } from '@/hooks/useScreenChange'

import { editThread } from '@/stores/session/threads'
import { useOpenEditor, useSyncCheck } from '@/sync/open-editors'

const ThreadNameEdit = NiceModal.create((props: { sessionId: string; threadId: string }) => {
  const { sessionId, threadId } = props
  const { read: threadRead } = rendererApplication.sessionHooks.useSessionThread(sessionId, threadId)
  const modal = useModal()
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  useOpenEditor(sessionId, modal.visible)
  const currentThreadName = threadRead?.thread.name ?? ''

  const [threadName, setThreadName] = useState(currentThreadName)
  const changedBySync = useSyncCheck(sessionId, `${sessionId}:${threadId}:${modal.visible}`)
  const [syncBlocked, setSyncBlocked] = useState(false)
  // A name that sync brought in must not replace what the user is typing.
  useEffect(() => {
    if (!changedBySync()) setThreadName(currentThreadName)
  }, [currentThreadName, changedBySync])

  const onClose = useCallback(() => {
    if (changedBySync()) setThreadName(currentThreadName)
    setSyncBlocked(false)
    modal.resolve()
    modal.hide()
  }, [modal, changedBySync, currentThreadName])

  const onSave = useCallback(async () => {
    if (changedBySync()) {
      setSyncBlocked(true)
      return
    }
    if (!threadRead) return
    const trimmed = threadName.trim()
    await editThread(sessionId, threadId, { name: trimmed || currentThreadName })
    onClose()
  }, [onClose, threadId, threadName, currentThreadName, sessionId, threadRead, changedBySync])

  const onContentInput = useCallback((e: React.ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    setThreadName(e.target.value)
  }, [])

  return (
    <AdaptiveModal opened={modal.visible} onClose={onClose} centered title={t('Edit Thread Name')}>
      <Input autoFocus={!isSmallScreen} placeholder="Thread Name" value={threadName} onChange={onContentInput} />
      {syncBlocked && (
        <Text role="alert" className="text-chatbox-tint-error">
          {t('This chat changed through sync, so your change was not saved. Copy your text, then open it again.')}
        </Text>
      )}

      <AdaptiveModal.Actions>
        <AdaptiveModal.CloseButton onClick={onClose} />
        <Button onClick={onSave}>{t('Save')}</Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})

export default ThreadNameEdit
