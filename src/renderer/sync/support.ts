import { Capacitor } from '@capacitor/core'
import platform from '@/platform'
import { CHATBOX_BUILD_TARGET } from '@/variables'

/** The PC app and the Android app. Not the web version, iOS or HarmonyOS. */
export function lanSyncPlatform(): 'host' | 'client' | null {
  if (platform.type === 'desktop') return (CHATBOX_BUILD_TARGET as string) === 'harmony_app' ? null : 'host'
  if (platform.type === 'mobile') return Capacitor.getPlatform() === 'android' ? 'client' : null
  return null
}
