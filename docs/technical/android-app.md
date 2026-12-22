# Android App

> Last updated: 2026-12

This fork's own Android build. It is phase 1 of the [LAN sync and story agent plan](./lan-sync-and-story-agent-study.md). It has no sync yet: chats on the phone and the PC are separate, and a manual backup file is the only way to move them.

The app installs next to the official Chatbox app, because it uses its own ID, `org.chatboxce.lan`.

## Build

Needs Node 22, pnpm, JDK 21 and the Android SDK (platform 35, build tools 35). Installing Android Studio covers the last two. Gradle must be able to find the SDK, through `ANDROID_HOME` or `android/local.properties`.

```bash
pnpm install
pnpm build:android
```

The APK appears in `release/android/`. Options:

| Command | Result |
|---|---|
| `pnpm build:android` | Debug APK |
| `pnpm build:android --release` | Smaller APK signed with your own key |
| `pnpm build:android --web-only` | Only updates the Android project, to continue in Android Studio |

The script (`scripts/build-android.mjs`) builds the web bundle with `CHATBOX_BUILD_TARGET=mobile_app` and `CHATBOX_BUILD_PLATFORM=android`, copies it without source maps, runs `cap sync`, then runs Gradle. The version is the build date.

## Signing and updates

Android only installs an update over an existing app if both are signed with the same key. Otherwise the old app must be uninstalled first, **which deletes its chats**.

- **Debug APK:** signed with a key that is created on each computer. An APK built elsewhere cannot update it. Its page can also be inspected from a computer connected by USB debugging.
- **Release APK:** signed with your own key. Use this for daily use.

Create a key once, outside the repository, and back it up:

```bash
keytool -genkeypair -keystore my-chatbox.jks -alias chatbox -keyalg RSA -keysize 4096 -validity 10000
```

Then create `android/keystore.properties`:

```properties
storeFile=/path/to/my-chatbox.jks
storePassword=...
keyAlias=chatbox
keyPassword=...
```

On Windows, write the path with forward slashes. Git ignores `keystore.properties`, `*.jks` and `*.keystore` under `android/`. Never commit them: this repository is public.

## Native plugins

The UI calls plugins whose native source is not in the open repository. This fork provides the ones Android needs, in `android/app/src/main/java/org/chatboxce/lan/`:

| Plugin | Purpose | Notes |
|---|---|---|
| `DocumentSaver` | Exports and backups go where you choose | Only accepts files from the app's own storage. It never deletes an existing file unless a copy over it had already started |
| `SystemSpeech` | Microphone permission and dictation | On-device recognition only, Android 13 or later. There is no fallback to an online recogniser |

`AppIcon`, `ChatboxWebView` and `MobileSystemTools` are only used on iOS. `BackgroundStream` is an experiment that is off, so a reply can stop if the phone suspends the app while it is being written.

## Privacy

| Topic | Behaviour |
|---|---|
| Analytics and error reports | No build has Google Analytics, Plausible, Sentry or the copilot usage report. An old backup that switched reporting on changes nothing. A test fails if one of them returns or an app page loads a remote script |
| Update check | Off in phone builds. It sends an installation ID to Chatbox's server and only knows the official app |
| Android cloud backup and phone-to-phone transfer | Excluded, so chats and API keys are not copied to a Google account. Use the app's own backup before changing phones |
| System log | Off. Capacitor's debug logging would copy chat text into the phone's log |
| Plain HTTP | Allowed, so the app can reach model servers on the local network, such as Ollama. Use `https://` for anything on the internet: Android will not block an `http://` address. `http://` model requests are sent natively, whether or not the provider's network compatibility option is on, because the page cannot fetch them. Known limit: a non-streaming native request cannot be cancelled once sent |

Phone builds still send requests to Chatbox's servers without an account, among them a pop-up check that carries the installation ID. The full list is in [what the app still sends](./analytics.md#what-the-app-still-sends-to-chatboxs-servers).

## What was tested

| Check | Result |
|---|---|
| Type check | Passed |
| Telemetry, startup, settings and analytics unit tests | Passed |
| Phone web bundle | Passed; the page loads no remote scripts |
| `pnpm build:android` on Linux, start to finish | Passed |
| Debug and release APK, the release one signed with a throwaway key | Built, 39 MB and 36 MB; backup is off and permissions are as expected |

| Full unit suite | 10,628 passed. Failures: tests that need the Electron binary, which was not installed, and two in `lmstudio.test.ts` that also fail without these changes. One test timed out under load and passes alone |
| Android 14 emulator: install, update over an older build, start | Passed; saved provider and chats kept |
| Emulator: chat with an OpenAI-compatible test server over plain HTTP, default provider settings | Passed; the reply streams in |
| Emulator: force-stop after the reply is saved, then reopen | Passed; all messages on screen and in the database |
| Emulator: force-stop before the reply is saved | The reply is lost, the user's message stays, and the empty reply is cleaned up |

The emulator had no hardware acceleration and was far slower than a phone, so the test setup was adjusted. The app file was not changed for it:

- The emulator's WebView crashed even on an empty page, so a patched copy of that WebView was used.
- Animations were off, and the app's 30-second reply limit was lengthened in the running page.

Not tested yet: a physical phone, a real provider, exports, dictation, audio uploads over HTTP, a reply interrupted midway through a long stream, and building on Windows or macOS.

### Saving replies

The app saves a reply every two seconds while it streams, and again at the end. Text shown since the last save is lost if Android kills the app. On the emulator the final save took up to 26 seconds; the time on a real phone has not been measured. Sync must only send replies that are saved.

## Decisions

| Date | Decision | Reason |
|---|---|---|
| 2026-12-22 | Own app ID `org.chatboxce.lan` | Installs beside the official app, and its storage stays separate |
| 2026-12-22 | Commit `android/` | Holds the native plugins and privacy settings; generated files stay ignored |
| 2026-12-22 | Telemetry off by build target, not by default setting | A setting can be changed by importing a backup |
| 2026-12-22 | No online speech fallback | Dictated text would leave the phone |
| 2026-12-22 | Signing key supplied by the owner | The repository is public |
| 2026-12-22 | SIM and display-density changes do not restart the screen | Android restarted the app twice while the emulator's SIM came up; on a phone that would cut off a reply |
| 2026-12-22 | Plain-HTTP model requests always go native | The page cannot fetch them, and the compatibility option that worked around it is easy to miss |
