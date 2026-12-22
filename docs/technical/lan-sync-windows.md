# PC app for Windows without an installer

`pnpm build:windows-folder` builds `release/windows/Chatbox-LAN/`, a folder with `Chatbox.exe` for 64-bit Windows. It works on Linux, macOS and Windows. The folder is git-ignored; do not commit it.

Why not `pnpm package`: in the public repository it fails. The signing script `custom_win_sign.js` and a registry setting in `.npmrc` are missing, and `release/app` is not in the pnpm workspace that its version check reads.

## What the script does

1. Runs `pnpm build`. The Android build writes its own screens to the same output folder, so an older build must not be reused.
2. Downloads Electron for Windows and checks it against the published checksums.
3. Adds the app, its Windows modules (`npm ci`, no install scripts), icons and ripgrep.
4. If `VCRUNTIME140` names Microsoft's `vcruntime140.dll`, puts it next to the database module. Without it the PC needs the Visual C++ runtime.

## For the user

- Unzip anywhere and start `Chatbox.exe`. It is not signed, so Windows shows a SmartScreen warning: More info > Run anyway.
- It uses the data folder `%APPDATA%\xyz.chatboxapp.ce`, the same as other builds of this edition, so chats made there are found. Make a backup first, and do not run both at once.
- Windows asks about the firewall when sync is first turned on: allow private networks.
- It never updates itself, see [auto updater](./auto-updater.md). To update, replace the folder; chats are not in it.

## Tested

Only under Wine 9 on Linux: it starts, the database module loads, the window opens, and it paired with the Android app in an emulator and sent it a chat. A later build imported a character card and showed its greeting. Wine drew no text at all in any window, because it found no usable font, so how text looks was not seen. Not on a real Windows PC: SmartScreen, firewall, fonts, tray, voice, the command sandbox.
