#!/usr/bin/env node
/**
 * Build the Android app: phone web bundle -> Capacitor sync -> APK.
 *
 *   pnpm build:android              installable debug APK
 *   pnpm build:android --release    release APK, needs android/keystore.properties
 *   pnpm build:android --web-only   stop after syncing, to continue in Android Studio
 *
 * See docs/technical/android-app.md.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = new Set(process.argv.slice(2))
const release = args.has('--release')
const windows = process.platform === 'win32'

for (const arg of args) {
  if (!['--release', '--web-only'].includes(arg)) fail(`Unknown option: ${arg}`)
}
if (release && !existsSync(path.join(root, 'android/keystore.properties'))) {
  fail('Release builds need android/keystore.properties. See docs/technical/android-app.md.')
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: 'inherit', shell: windows, ...options })
  if (result.error) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('pnpm', ['exec', 'electron-vite', 'build'], {
  env: {
    ...process.env,
    NODE_ENV: 'production',
    CHATBOX_ELECTRON_VITE_TARGET: 'renderer',
    CHATBOX_BUILD_TARGET: 'mobile_app',
    CHATBOX_BUILD_PLATFORM: 'android',
  },
})

const bundle = path.join(root, 'release/app/dist/renderer')
const webDir = path.join(root, 'release/app/dist/mobile')
rmSync(webDir, { recursive: true, force: true })
cpSync(bundle, webDir, {
  recursive: true,
  filter: (source) => !source.endsWith('.map') && path.basename(source) !== 'stats.html',
})
run('pnpm', ['exec', 'cap', 'sync', 'android'])
if (args.has('--web-only')) process.exit(0)

// Android refuses to install a lower version code over a higher one; minutes since 2020 always increase.
const versionCode = Math.floor((Date.now() - Date.UTC(2020, 0, 1)) / 60_000)
const versionName = new Date().toISOString().slice(0, 10).replaceAll('-', '.')
const variant = release ? 'release' : 'debug'
run(windows ? 'gradlew.bat' : './gradlew', [
  `assemble${release ? 'Release' : 'Debug'}`,
  `-PappVersionCode=${versionCode}`,
  `-PappVersionName=${versionName}`,
], { cwd: path.join(root, 'android') })

const output = path.join(root, 'release/android')
mkdirSync(output, { recursive: true })
const apk = path.join(output, `chatbox-ce-${versionName}-${variant}.apk`)
cpSync(path.join(root, `android/app/build/outputs/apk/${variant}/app-${variant}.apk`), apk)
console.log(`\nAPK: ${apk}`)
