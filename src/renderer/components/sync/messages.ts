/** Sync outcomes in plain words. */
import type { SyncSkipReason } from '@chatbox/core/sync/engine'
import type { TFunction } from 'i18next'
import type { PairProblem, SyncProblem } from '@/sync/lan-sync-store'

const unreachable = (t: TFunction) =>
  t(
    'The computer cannot be reached. Check that the app is running there, that both devices are on the same Wi-Fi, and that the firewall allows it.'
  )

export function problemText(t: TFunction, problem: SyncProblem): string {
  switch (problem) {
    case 'unreachable':
      return unreachable(t)
    case 'wrong-certificate':
      return t(
        'The computer that answered is not the one you paired with. Nothing was sent. If you reinstalled the app on the computer, disconnect and pair again.'
      )
    case 'timeout':
      return t('The computer took too long to answer. Try again later.')
    case 'unpaired':
      return t('The computer removed this phone. Pair it again to continue syncing.')
    case 'not-paired':
      return t('This phone is not paired any more. Pair it again.')
    case 'too-large':
      return t('A chat or character is too large to send, so sync stopped there.')
    case 'unavailable':
      return t('The app on the computer cannot answer right now. Try again later.')
    case 'incompatible':
    case 'invalid-response':
      return t('The two apps cannot sync with each other. Install the same version on the computer and the phone.')
    case 'too-many-chats':
      return t('There are more chats or characters than one sync can handle.')
    case 'host':
      return t('The computer could not handle the request. Try again later.')
    case 'local':
      return t('This phone could not read its chats or characters. Try again later.')
    default:
      return t('Sync failed. Try again later.')
  }
}

export function pairProblemText(t: TFunction, problem: PairProblem): string {
  switch (problem) {
    case 'BAD_TEXT':
      return t('This is not a pairing code from the app.')
    case 'BAD_CODE':
      return t('The computer did not accept the code. Show a new code there and try again.')
    case 'EXPIRED':
      return t('The code has expired. Show a new code on the computer.')
    case 'UNREACHABLE':
      return unreachable(t)
    case 'WRONG_CERTIFICATE':
      return t('The computer that answered does not match the code. Nothing was sent.')
    case 'CAMERA_DENIED':
      return t('Camera access was denied. Allow it in the system settings, or paste the text instead.')
    default:
      return t('Pairing failed. Try again.')
  }
}

export function skipReasonText(t: TFunction, reason: SyncSkipReason): string {
  switch (reason) {
    case 'busy:generating':
      return t('a reply is being written')
    case 'busy:queued':
      return t('messages are waiting to be sent')
    case 'busy:editing':
      return t('it is being edited')
    case 'busy:awaiting-approval':
      return t('a tool is waiting for your permission')
    case 'busy:unmigrated':
      return t('it has not been converted to the current storage format yet')
    case 'busy:locked':
      return t('storage is busy with an import or upgrade')
    case 'missing':
    case 'corrupt':
    case 'damaged':
      return t('it is damaged')
    case 'unresolved-attachments':
      return t('one of its files is missing')
    case 'attachments':
      return t('a picture or file did not arrive, it will be tried again')
    case 'attachment-too-large':
      return t('it contains a file that is too large')
    case 'local-path':
      return t('it points to a file that only exists on one device')
    case 'hash-mismatch':
    case 'id-mismatch':
    case 'invalid-content':
      return t('its data did not pass the check')
    case 'conflict':
      return t('it kept changing, it will be tried again')
    case 'delete-unconfirmed':
      return t('deleting it is waiting for your decision')
    case 'copy-first':
      return t('its second copy has to arrive first')
    default:
      return t('something went wrong, it will be tried again')
  }
}
