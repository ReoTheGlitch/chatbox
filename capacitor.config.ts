import type { CapacitorConfig } from '@capacitor/cli'

/** Android project of this fork. See docs/technical/android-app.md. */
const config: CapacitorConfig = {
  // The ID is the app's identity on the phone: changing it creates a second app with empty storage.
  appId: 'org.chatboxce.lan',
  appName: 'Chatbox CE',
  webDir: 'release/app/dist/mobile',
  // Plain-HTTP model servers are reached through native requests, never from inside the page.
  android: { allowMixedContent: false },
  // The app hides the splash itself after startup.
  plugins: { SplashScreen: { launchAutoHide: false } },
}

export default config
