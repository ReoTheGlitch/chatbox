# LAN Sync Connection

> Last updated: 2026-12
>
> Status: both sides are built and tested on a computer, and in the real PC app with an Android emulator, not yet on a phone. Screens: [sync screens](./lan-sync-screens.md). Part of the [LAN sync design](./lan-sync-design.md).

The phone connects to the PC over HTTPS on the home network. No server on the internet is involved.

## Pairing

The PC shows a QR code, also available as text: `CBSYNC1:` and base64url JSON with a random PC ID, the PC's name, up to eight private addresses, the port, the SHA-256 of its certificate and a one-time code.

| Rule | Value |
|---|---|
| Lifetime of a code | 5 minutes, one use, only the newest |
| Wrong attempts before it is void | 5 |
| Result | A random token for this phone. The PC keeps only its SHA-256, and can remove the phone at any time |

Anyone who sees the code before it is used can pair, so do not share a picture of it.

## Requests

| Request | Purpose | Answers |
|---|---|---|
| `POST /v1/pair` | Code for token | 200; 403 wrong code; 410 no valid code |
| `POST /v1/sync` | One [engine](./lan-sync-engine.md) message | 200; 401 not paired; 413 too large; 503 try later |
| `POST /v1/ping` | Is the PC there | 200; 401 |

503 also covers rate limits, on every request. Bodies are limited to 96 MiB for sync and 4 KiB otherwise.

## PC side

Code: `src/main/lan-sync/` and `src/shared/lan-sync/`. The listener runs in Electron's main process and hands each message to the window, which owns the chats. It answers 503 while the window is missing, reloading or silent.

- **Off by default.** No socket, certificate or announcement exists before the owner turns sync on.
- The token is checked before a body is read, so an unpaired device cannot make the PC load data. Browser requests (any `Origin` header) are refused.
- Limits: 32 connections, 8 per address, 3 waiting sync requests, 10 pairing attempts and 20 bad tokens per address and minute, 16 phones.
- It listens on private IPv4 addresses only, on port 41789 or the next free one up to 41798. VPN, Docker, WSL and similar adapters are left out. Network changes are followed.
- The PC announces itself over mDNS with its random ID, never its name. This helps a phone find it after an address change. Identity always comes from the certificate. The mDNS socket is the one socket bound to all addresses, because multicast does not arrive otherwise; it answers private addresses only.
- Identity and phones are kept in `lan-sync.json` in the app's data folder, outside settings and backups. The private key is encrypted by the operating system where possible, otherwise only protected by file permissions. If the file is damaged or the key cannot be decrypted, sync is off and phones must pair again.
- While sync is on, closing the window hides it. Quit ends the app as before.
- Nothing from a request, token or code is logged.

## Several phones

One PC can have up to 16 paired phones. Each has its own token, and each syncs with the PC only, so a change goes from one phone to another through the PC.

- Phones of one model report the same name. The PC adds a number to the later one: `Name (2)`.
- "Last contact" is kept and saved for each phone.
- A phone that is paired again appears as a new entry. The PC cannot know it is the same phone, so the old entry stays until it is removed, and it counts towards the 16.
- The label on a conflict copy says "From phone", not which phone. Naming it would not be cheap: the engine is not told which phone sent a request, and the name would have to be stored with the copy and synced.
- Only three sync requests are held at once. If a fourth phone syncs at the same moment, its sync stops with "unavailable" and is tried again later.

Tested with two and with three phones, in `src/renderer/sync/two-phones.test.ts`: the real HTTPS server, pairing, window bridge, controllers and engines, with storage in memory. A chat with a picture and a character going from one phone to the others; a chat and a character with a picture changed on the PC and on every phone; delete on one phone against edit on another, in both orders; delete against no change; all phones syncing at the same time while files move both ways; a phone removed in the middle of its sync while the others go on, then paired again; pairing again while still listed; a phone away for many changes, with more deletions than it applies unasked; an old version of a chat imported on one phone. Each case ends with all devices holding the same chats and characters, and further syncs changing nothing.

Not tested: real phones, more than three, a large backup file through the app's import, a phone whose network drops while another syncs, and speed with large files when several phones transfer at once. The PC keeps up to three files, 200 million characters together, in memory while phones fetch them; how much memory that takes was not measured.

## Phone side

Code: `android/app/src/main/java/org/chatboxce/lan/sync/`, used only through `src/renderer/platform/android_lan_sync.ts`.

- **Pinned certificate.** The phone accepts only the certificate from the QR code and checks it during the handshake, before a code or token is sent. The app's other connections are unchanged.
- It connects only to private or link-local IPv4 addresses, tries the last good one first, then the paired ones, then asks mDNS.
- Connections go over Wi-Fi or Ethernet, not mobile data or a VPN. If the system refuses that at once, the default network is used, for example when the phone is the hotspot.
- A request is never repeated once a byte was sent; the engine decides that.
- The token and certificate hash are in an encrypted file with a key from the Android Keystore, outside the web page's storage, settings and backups. If the key is lost, the phone counts as not paired.
- The QR scanner works offline without Google services. Camera access is asked for when scanning; pasting the text works too. Because the app now declares the camera, Android also asks for it when a picture is taken for a chat.
- Large messages cross between the page and native code in pieces. Messages above 96 MiB are refused.
- Nothing from a request, token, code or address is logged.

## Dependencies added

| Package | Licence | For |
|---|---|---|
| `@peculiar/x509`, `reflect-metadata` | MIT, Apache-2.0 | Creating the certificate |
| `multicast-dns` | MIT | mDNS |
| `qrcode-generator` | MIT | Drawing the QR code in the settings page |
| `zxing-android-embedded`, ZXing `core` | Apache-2.0 | Scanning the QR code on Android |
| `org.json` (tests only) | Public domain | Android's JSON classes in tests |

## What was tested

Real HTTPS on one machine: every answer above, expired, reused, replaced and simultaneous codes, a big body with a bad token, slow clients, a window that is missing, late or reloading, restarts, a damaged state file, a busy port and a 20 MB message. Nine deliberate mistakes, such as reading the body before checking the token, each made tests fail.

The production build of the desktop app also ran on Linux with a stand-in page: pairing, sync, closing the window, a 5 MB message after almost six minutes hidden, reload, restart and quit. The machine has no private address, so the copy under test accepted a documentation address.

Phone code, run in Java on a computer: a wrong certificate gets no request data, every answer, address order, timeouts, cancelling, a refused upload, an answer over the limit and 20 MB of unicode text. It also paired and synced with the real PC server on the same machine. Nine deliberate mistakes each made a test fail.

Not tested: the camera, the Keystore, mDNS and Wi-Fi binding on Android, a real phone or home network, Windows and macOS (firewall question, adapter names, hidden windows, logoff), key encryption with a real keyring, and messages above 20 MB.
