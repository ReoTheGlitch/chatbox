import {
  applyMacros,
  DEFAULT_LORE_TOKEN_BUDGET,
  DEFAULT_SCAN_DEPTH,
  type ImportedLorebook,
  LORE_LIMITS,
  type Lorebook,
  type LoreEntry,
  readLorebookFile,
  selectLore,
} from '@chatbox/core/story'
import NiceModal, { useModal } from '@ebay/nice-modal-react'
import {
  Badge,
  Button,
  Collapse,
  FileButton,
  Flex,
  NumberInput,
  Pagination,
  Stack,
  Switch,
  Text,
  TextInput,
  UnstyledButton,
} from '@mantine/core'
import { TestId } from '@shared/automation/testids'
import { IconChevronDown, IconChevronRight, IconPlus, IconSearch, IconTrash, IconUpload } from '@tabler/icons-react'
import { isEqual } from 'lodash'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ICON_SIZE, IconButton } from '@/components/common/IconButton'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { estimateTokens } from '@/packages/token'
import { confirmDiscard } from './confirm'
import { type EntryDraft, fromDraft, LorebookEntryForm, toDraft } from './LorebookEntryForm'
import { entryTitle, fitsLimits, joinKeys, mergeLorebooks, newEntry } from './lorebook-entry'
import { importErrorMessage, importNoteMessages } from './messages'

const PAGE_SIZE = 50

export interface LorebookEditorProps {
  lorebook?: Lorebook
  /** Returning false keeps the editor open, so nothing typed is lost. */
  onSave: (lorebook: Lorebook) => unknown
  /** Recent messages of a chat, to mark the entries that would be used now. */
  recentTexts?: readonly string[]
  /** What `{{char}}` and `{{user}}` stand for in that chat. */
  names?: { char: string; user?: string }
}

const LorebookEditor = NiceModal.create(({ lorebook, onSave, recentTexts, names }: LorebookEditorProps) => {
  const modal = useModal()
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const size = isSmallScreen ? 'md' : 'sm'
  const actionHeight = isSmallScreen ? 44 : undefined
  const [initial] = useState<Lorebook>(() => lorebook ?? { entries: [] })
  const [book, setBook] = useState(initial)
  const [editing, setEditing] = useState<{ draft: EntryDraft; original: LoreEntry; isNew: boolean }>()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [settingsOpened, setSettingsOpened] = useState(false)
  const [imported, setImported] = useState<ImportedLorebook>()
  const [notice, setNotice] = useState<string>()
  const [confirming, setConfirming] = useState(false)
  const busy = useRef(false)
  const resetFile = useRef<() => void>(null)

  const used = useMemo(() => {
    if (!recentTexts) return undefined
    const expand = (text: string) => (names ? applyMacros(text, names) : text)
    const expanded = book.entries.map((entry) => ({
      ...entry,
      keys: entry.keys.map(expand),
      secondaryKeys: entry.secondaryKeys?.map(expand),
      content: expand(entry.content),
    }))
    const selection = selectLore({ ...book, entries: expanded }, recentTexts, (text) => estimateTokens(text))
    return new Set([...selection.constant, ...selection.triggered].map((entry) => entry.id))
  }, [book, recentTexts, names])

  const found = useMemo(() => {
    const query = search.trim().toLowerCase()
    if (!query) return book.entries
    return book.entries.filter((entry) =>
      `${entry.name ?? ''} ${joinKeys(entry.keys)} ${entry.content}`.toLowerCase().includes(query)
    )
  }, [book.entries, search])
  const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE))
  const shown = found.slice((Math.min(page, pages) - 1) * PAGE_SIZE, Math.min(page, pages) * PAGE_SIZE)

  const setEntries = (entries: LoreEntry[]) => setBook((current) => ({ ...current, entries }))

  const ask = async (question: () => Promise<boolean>) => {
    if (busy.current) return false
    busy.current = true
    setConfirming(true)
    try {
      return await question()
    } finally {
      busy.current = false
      setConfirming(false)
    }
  }

  const close = () => {
    modal.resolve()
    void modal.hide()
    void modal.remove()
  }

  const entryChanged = editing && !isEqual(editing.draft, toDraft(editing.original))

  const leaveEntry = async () => {
    if (entryChanged && !(await ask(() => confirmDiscard(t)))) return
    setEditing(undefined)
    setNotice(undefined)
  }

  const requestClose = async () => {
    if (busy.current) return
    if ((entryChanged || !isEqual(book, initial)) && !(await ask(() => confirmDiscard(t)))) return
    close()
  }

  const applyEntry = () => {
    if (!editing) return
    const entry = fromDraft(editing.draft, editing.original)
    const entries = editing.isNew
      ? [...book.entries, entry]
      : book.entries.map((item) => (item.id === entry.id ? entry : item))
    if (!fitsLimits(entries)) return setNotice(String(t('The lorebook would be too large.')))
    setEntries(entries)
    if (editing.isNew) {
      setSearch('')
      setPage(Math.ceil(entries.length / PAGE_SIZE))
    }
    setEditing(undefined)
    setNotice(undefined)
  }

  const save = async () => {
    if ((await onSave(book)) !== false) close()
  }

  const remove = async (entry: LoreEntry) => {
    const confirmed = await ask(
      async () =>
        (await NiceModal.show('confirm', {
          title: t('Delete entry?'),
          message: entryTitle(entry),
          confirmText: t('Delete'),
          cancelText: t('Cancel'),
          danger: true,
        })) === true
    )
    if (confirmed) setBook((current) => ({ ...current, entries: current.entries.filter((e) => e.id !== entry.id) }))
  }

  const applyImport = (result: ImportedLorebook, mode: 'add' | 'replace') => {
    setImported(undefined)
    const next = mode === 'add' ? mergeLorebooks(book, result.lorebook) : result.lorebook
    if (!fitsLimits(next.entries)) return setNotice(String(t('The lorebook would be too large.')))
    setBook(next)
    setSearch('')
    setPage(1)
    setNotice(
      [t('Imported entries: {{count}}', { count: result.lorebook.entries.length })]
        .concat(importNoteMessages(t, result.notes))
        .join('\n')
    )
  }

  const readFile = async (file: File | null) => {
    resetFile.current?.()
    if (!file) return
    try {
      const result = readLorebookFile(new Uint8Array(await file.arrayBuffer()))
      setNotice(undefined)
      if (book.entries.length === 0) applyImport(result, 'replace')
      else setImported(result)
    } catch (error) {
      setImported(undefined)
      setNotice(importErrorMessage(t, error))
    }
  }

  const title = String(editing ? (editing.isNew ? t('New entry') : t('Edit entry')) : t('Lorebook'))
  const noticeText = notice && (
    <Text role="status" fz={13} c="chatbox-secondary" className="whitespace-pre-wrap">
      {notice}
    </Text>
  )

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={() => void (editing ? leaveEntry() : requestClose())}
      closeOnEscape={!confirming}
      title={title}
      centered
      size={600}
      radius={14}
      trapFocus={false}
    >
      <Stack gap={12} data-testid={TestId.story.lorebook}>
        {editing ? (
          <>
            <LorebookEntryForm
              draft={editing.draft}
              onChange={(draft) => setEditing((current) => current && { ...current, draft })}
            />
            {noticeText}
          </>
        ) : (
          <>
            <TextInput
              size={size}
              data-testid={TestId.story.lorebookSearch}
              aria-label={String(t('Search entries'))}
              placeholder={String(t('Search entries'))}
              leftSection={<ScalableIcon icon={IconSearch} size={16} />}
              value={search}
              onChange={(e) => {
                setSearch(e.currentTarget.value)
                setPage(1)
              }}
            />
            <Flex gap={8} wrap="wrap">
              <Button
                data-testid={TestId.story.lorebookAdd}
                variant="default"
                size="compact-sm"
                h={actionHeight}
                leftSection={<ScalableIcon icon={IconPlus} size={14} />}
                onClick={() => {
                  const entry = newEntry(book.entries)
                  setNotice(undefined)
                  setEditing({ draft: toDraft(entry), original: entry, isNew: true })
                }}
              >
                {t('Add entry')}
              </Button>
              <FileButton
                resetRef={resetFile}
                onChange={readFile}
                inputProps={{ 'data-testid': TestId.story.lorebookFile } as object}
              >
                {(props) => (
                  <Button
                    {...props}
                    variant="default"
                    size="compact-sm"
                    h={actionHeight}
                    leftSection={<ScalableIcon icon={IconUpload} size={14} />}
                  >
                    {t('Import lorebook file')}
                  </Button>
                )}
              </FileButton>
            </Flex>
            {imported && (
              <Stack gap={8} p="sm" role="alert" className="rounded-lg bg-chatbox-background-secondary">
                <Text fz={13}>
                  {t('The file has {{count}} entries. Add them to these, or replace these?', {
                    count: imported.lorebook.entries.length,
                  })}
                </Text>
                <Flex gap={8} wrap="wrap">
                  <Button
                    data-testid={TestId.story.lorebookImportAdd}
                    size="compact-sm"
                    h={actionHeight}
                    onClick={() => applyImport(imported, 'add')}
                  >
                    {t('Add to entries')}
                  </Button>
                  <Button
                    data-testid={TestId.story.lorebookImportReplace}
                    variant="default"
                    size="compact-sm"
                    h={actionHeight}
                    onClick={() => applyImport(imported, 'replace')}
                  >
                    {t('Replace entries')}
                  </Button>
                  <Button
                    variant="subtle"
                    color="chatbox-gray"
                    size="compact-sm"
                    h={actionHeight}
                    onClick={() => setImported(undefined)}
                  >
                    {t('Cancel')}
                  </Button>
                </Flex>
              </Stack>
            )}
            {noticeText}

            <UnstyledButton
              onClick={() => setSettingsOpened((value) => !value)}
              aria-expanded={settingsOpened}
              className="flex min-h-11 items-center gap-1 self-start text-sm font-medium text-chatbox-tint-secondary sm:min-h-0"
            >
              <ScalableIcon icon={settingsOpened ? IconChevronDown : IconChevronRight} size={14} />
              {t('Lorebook settings')}
            </UnstyledButton>
            <Collapse in={settingsOpened}>
              <Stack gap={12}>
                <NumberInput
                  size={size}
                  label={t('Messages searched')}
                  description={t('How many of the latest messages are searched for keywords.')}
                  min={1}
                  max={LORE_LIMITS.scanDepth}
                  allowDecimal={false}
                  clampBehavior="strict"
                  placeholder={String(DEFAULT_SCAN_DEPTH)}
                  value={book.scanDepth ?? ''}
                  onChange={(value) =>
                    setBook({ ...book, scanDepth: typeof value === 'number' && value >= 1 ? value : undefined })
                  }
                />
                <NumberInput
                  size={size}
                  label={t('Token budget')}
                  description={t('The most tokens that entries may add to a request.')}
                  min={0}
                  max={LORE_LIMITS.tokenBudget}
                  allowDecimal={false}
                  clampBehavior="strict"
                  placeholder={String(DEFAULT_LORE_TOKEN_BUDGET)}
                  value={book.tokenBudget ?? ''}
                  onChange={(value) => setBook({ ...book, tokenBudget: typeof value === 'number' ? value : undefined })}
                />
                <Switch
                  size={size}
                  label={t('Search inside used entries')}
                  checked={book.recursive ?? false}
                  onChange={(e) => setBook({ ...book, recursive: e.currentTarget.checked })}
                />
              </Stack>
            </Collapse>

            {shown.length === 0 ? (
              <Text fz={13} c="chatbox-tertiary" ta="center" py="md">
                {book.entries.length ? t('No entries found') : t('No entries yet')}
              </Text>
            ) : (
              <div className="divide-x-0 divide-y divide-solid divide-chatbox-background-gray-secondary rounded-xl border border-solid border-chatbox-border-primary">
                {shown.map((entry) => (
                  <Flex key={entry.id} align="center" gap={8} pl={12} pr={4} data-testid={TestId.story.lorebookEntry}>
                    <UnstyledButton
                      className="min-h-11 min-w-0 flex-1 py-2"
                      onClick={() => {
                        setNotice(undefined)
                        setEditing({ draft: toDraft(entry), original: entry, isNew: false })
                      }}
                    >
                      <Flex align="center" gap={6}>
                        <Text fz={14} truncate>
                          {entryTitle(entry)}
                        </Text>
                        {entry.scene && (
                          <Badge size="sm" variant="outline" color="chatbox-gray" className="flex-none">
                            {t('Scene')}
                          </Badge>
                        )}
                        {used?.has(entry.id) && (
                          <Badge size="sm" variant="light" className="flex-none">
                            {t('Used now')}
                          </Badge>
                        )}
                      </Flex>
                      <Text fz={12} c="chatbox-tertiary" truncate>
                        {entry.constant ? t('Always use') : joinKeys(entry.keys)}
                      </Text>
                    </UnstyledButton>
                    <Switch
                      size={size}
                      aria-label={String(t('Use {{name}}', { name: entryTitle(entry) }))}
                      checked={entry.enabled}
                      onChange={(e) => {
                        const enabled = e.currentTarget.checked
                        setEntries(book.entries.map((item) => (item.id === entry.id ? { ...item, enabled } : item)))
                      }}
                    />
                    <IconButton
                      data-testid={TestId.story.lorebookDelete}
                      icon={IconTrash}
                      size={isSmallScreen ? 'lg' : undefined}
                      iconSize={ICON_SIZE.inline}
                      aria-label={t('Delete {{name}}', { name: entryTitle(entry) })}
                      onClick={() => void remove(entry)}
                    />
                  </Flex>
                ))}
              </div>
            )}
            {pages > 1 && (
              <Pagination
                size={isSmallScreen ? 'md' : 'sm'}
                siblings={isSmallScreen ? 0 : 1}
                total={pages}
                value={Math.min(page, pages)}
                onChange={setPage}
                className="self-center"
              />
            )}
          </>
        )}
      </Stack>

      <div className="sticky bottom-0 z-[1] bg-chatbox-background-primary pb-xxs">
        <AdaptiveModal.Actions>
          <Button
            data-testid={TestId.story.lorebookCancel}
            variant="default"
            h={actionHeight}
            onClick={() => void (editing ? leaveEntry() : requestClose())}
          >
            {editing ? t('Back') : t('Cancel')}
          </Button>
          {editing ? (
            <Button data-testid={TestId.story.lorebookDone} h={actionHeight} onClick={applyEntry}>
              {t('Done')}
            </Button>
          ) : (
            <Button data-testid={TestId.story.lorebookSave} h={actionHeight} onClick={() => void save()}>
              {t('Save')}
            </Button>
          )}
        </AdaptiveModal.Actions>
      </div>
    </AdaptiveModal>
  )
})

export default LorebookEditor
