import NiceModal from '@ebay/nice-modal-react'
import type { TFunction } from 'i18next'

export async function confirmDiscard(t: TFunction): Promise<boolean> {
  const confirmed = await NiceModal.show('confirm', {
    title: t('Discard Changes?'),
    message: t('You have unsaved changes. Exiting will discard these changes.'),
    confirmText: t('Discard Changes'),
    cancelText: t('Cancel'),
    danger: true,
  })
  return confirmed === true
}
