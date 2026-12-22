#!/usr/bin/env node
/**
 * Builds the PC app as a Windows x64 folder without an installer, on any system.
 * See docs/technical/lan-sync-windows.md.
 *
 * VCRUNTIME140=<path> adds Microsoft's vcruntime140.dll next to the database module.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { downloadArtifact } = require('@electron/get')
const extractZip = require('extract-zip')

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const at = (...parts) => path.join(root, ...parts)
const out = at('release', 'windows', 'Chatbox-LAN')
const resources = path.join(out, 'resources')
const app = path.join(resources, 'app')

// Always a fresh build: the Android build writes its own screens to the same folder.
const shell = process.platform === 'win32'
execFileSync('pnpm', ['build'], { cwd: root, stdio: 'inherit', shell })

rmSync(at('release', 'windows'), { recursive: true, force: true })
mkdirSync(out, { recursive: true })

// Electron itself. The download is checked against the published checksums.
const { version } = JSON.parse(readFileSync(at('node_modules/electron/package.json'), 'utf8'))
await extractZip(await downloadArtifact({ version, artifactName: 'electron', platform: 'win32', arch: 'x64' }), { dir: out })
renameSync(path.join(out, 'electron.exe'), path.join(out, 'Chatbox.exe'))
rmSync(path.join(resources, 'default_app.asar'), { force: true })

// The app.
for (const part of ['main', 'preload', 'renderer']) {
  cpSync(at('release/app/dist', part), path.join(app, 'dist', part), {
    recursive: true,
    filter: (file) => !file.endsWith('.map') && path.basename(file) !== 'stats.html',
  })
}
for (const file of ['package.json', 'package-lock.json']) cpSync(at('release/app', file), path.join(app, file))
cpSync(at('assets'), path.join(resources, 'assets'), { recursive: true })
cpSync(at('LICENSE'), path.join(out, 'LICENSE.chatbox.txt'))

// Its native modules, for Windows. No install script runs.
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--os=win32', '--cpu=x64', '--no-audit', '--no-fund'], {
  cwd: app,
  stdio: 'inherit',
  shell,
})
const libsql = path.join(app, 'node_modules/@libsql/client/node_modules/@libsql/win32-x64-msvc')
if (!existsSync(path.join(libsql, 'index.node'))) throw new Error('The database module for Windows is missing')
if (process.env.VCRUNTIME140) cpSync(process.env.VCRUNTIME140, path.join(libsql, 'vcruntime140.dll'))
else console.warn('VCRUNTIME140 is not set: the PC needs the Microsoft Visual C++ runtime.')

const ripgrep = at('node_modules/@vscode/ripgrep-universal')
cpSync(path.join(ripgrep, 'bin/win32-x64/rg.exe'), path.join(resources, 'ripgrep/rg.exe'))
cpSync(path.join(ripgrep, 'LICENSE'), path.join(resources, 'ripgrep/LICENSE.vscode-ripgrep'))

console.log(`Done: ${out}`)
