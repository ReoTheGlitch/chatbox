import { CardImportError, type ImportNotes } from '@chatbox/core/story'
import type { TFunction } from 'i18next'

export function importErrorMessage(t: TFunction, error: unknown): string {
  const code = error instanceof CardImportError ? error.code : undefined
  switch (code) {
    case 'not-a-card':
      return t('This file is not a character card or lorebook.')
    case 'too-large':
      return t('This file is too large.')
    case 'damaged':
      return t('This file is damaged and cannot be read.')
    case 'no-name':
      return t('This card has no character name.')
    default:
      return t('The file could not be read.')
  }
}

export function importNoteMessages(t: TFunction, notes: ImportNotes): string[] {
  return [
    notes.regexEntries > 0 &&
      t('Entries with regular expression keys: {{count}}. Such keys never match.', { count: notes.regexEntries }),
    notes.ignoredDecorators > 0 &&
      t('Extra instructions that are ignored: {{count}}', { count: notes.ignoredDecorators }),
    notes.droppedEntries > 0 && t('Entries left out: {{count}}', { count: notes.droppedEntries }),
  ].filter((note): note is string => Boolean(note))
}
