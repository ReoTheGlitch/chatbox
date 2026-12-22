# LAN Sync Connection

> Last updated: 2026-12
>
> Status: the PC side is built and tested. The phone side is being built. Part of the [LAN sync design](./lan-sync-design.md).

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

## Dependencies added

| Package | Licence | For |
|---|---|---|
| `@peculiar/x509`, `reflect-metadata` | MIT, Apache-2.0 | Creating the certificate |
| `multicast-dns` | MIT | mDNS |
| `qrcode-generator` | MIT | Drawing the QR code in the settings page (in progress) |

## What was tested

Real HTTPS on one machine: every answer above, expired, reused, replaced and simultaneous codes, a big body with a bad token, slow clients, a window that is missing, late or reloading, restarts, a damaged state file, a busy port and a 20 MB message. Nine deliberate mistakes, such as reading the body before checking the token, each made tests fail.

The production build of the desktop app also ran on Linux with a stand-in page: pairing, sync, closing the window, a 5 MB message after almost six minutes hidden, reload, restart and quit. The machine has no private address, so the copy under test accepted a documentation address.

Not tested: a real phone or home network, Windows and macOS (firewall question, adapter names, hidden windows, logoff), key encryption with a real keyring, and messages above 20 MB.
