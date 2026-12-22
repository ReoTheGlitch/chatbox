# Sync screens and automatic sync

How a user turns sync on, and when the phone syncs by itself. Code: `src/renderer/sync/` (behaviour) and `src/renderer/components/sync/` (screens). Setting page: `src/renderer/routes/settings/sync.tsx`.

## Using it

1. PC: Settings > Phone sync, turn it on. If Windows asks about the firewall, allow access on private networks.
2. PC: Pair a phone. The code is valid for five minutes and works once.
3. Phone, on the same Wi-Fi: Settings > Phone sync, scan the code or paste the text.

The PC app must be running. While sync is on, closing its window only hides it.

The page exists on the PC and on Android. The web version, iOS and HarmonyOS have none.

## When the phone syncs

- At app start, on return to the app, and 4 seconds after the last change to a chat. "Sync now" does it at once.
- After a failure it tries again after 30 seconds, 2, 5 and then every 15 minutes, without a message. The page shows what went wrong.
- In the background no new request is sent. A chat being written is finished.
- What changes on the PC reaches the phone at the phone's next sync, not at once. The PC never calls the phone.
- If the PC removed the phone, automatic sync stays off until it is paired again.

## Deletions

If a sync would delete many chats (limits in [sync engine](./lan-sync-engine.md)), nothing of it is deleted and the phone asks, with the titles. "Keep them" and closing the question delete nothing. Only the chats that were listed are deleted.

## Two versions and earlier versions

- A chat changed on both devices becomes two chats. The second one has a label in the chat list; its title is unchanged.
- "Earlier versions" on the same page lists what sync replaced or deleted on this device. Restoring makes a new chat with new IDs and changes nothing else. The preview shows text only, without reply branches.

## Settings kept on the device

The automatic switch, "removed by the PC", deletions the user kept, and titles of up to 500 chats deleted on the phone are in `localStorage`. They are not synced and not in backups.

## Known limits

- Chats with pictures or files are skipped and listed as skipped.
- A chat too large for one request stops the sync there each time, so chats after it are not reached.
- A chat that is open in an editor waits for the next sync.
- Most languages show the new texts in English. French and Simplified Chinese are translated.
