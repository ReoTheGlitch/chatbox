import { createFileRoute } from '@tanstack/react-router'
import { LanSyncPage } from '@/components/sync/LanSyncPage'

export const Route = createFileRoute('/settings/sync')({
  component: LanSyncPage,
})
