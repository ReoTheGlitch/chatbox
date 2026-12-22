import { selectIsSignedIn } from '@chatbox/react/stores'
import dayjs from 'dayjs'
import type { ChatboxAIModelList } from '@/packages/remote'
import { useAuthInfoStore } from '@/stores/authInfoStore'
import { isChatboxAIProTrialActive } from './chatboxCatalog'

export function useChatboxAIProTrial(license: ChatboxAIModelList['license'] | undefined) {
  // Claiming authenticates the account that owns the license, so signed-out users keep the upgrade entry.
  const isLoggedIn = useAuthInfoStore(selectIsSignedIn)

  return {
    canClaim: isLoggedIn && !!license?.proTrial?.canClaim,
    activeUntil: isChatboxAIProTrialActive(license)
      ? dayjs(license?.proTrial?.expiresAt).format('YYYY-MM-DD HH:mm')
      : undefined,
  }
}
