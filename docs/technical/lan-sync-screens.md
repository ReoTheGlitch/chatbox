# Sync screens and automatic sync

How a user turns sync on, and when the phone syncs by itself. Code: `src/renderer/sync/` (behaviour) and `src/renderer/components/sync/` (screens). Setting page: `src/renderer/routes/settings/sync.tsx`.

## Using it

1. PC: Settings > Phone sync, turn it on. If Windows asks about the firewall, allow access on private networks.
2. PC: Pair a phone. The code is valid for five minutes and works once.
3. Phone, on the same Wi-Fi: Settings > Phone sync, scan the code or paste the text.

The PC app must be running. While sync is on, closing its window only hides it.

The page exists on the PC and on Android. The web version, iOS and HarmonyOS have none.

## When the phone syncs

- At app start, on return to the app, and 4 seconds after the last change to a chat or character. "Sync now" does it at once.
- After a failure it tries again after 30 seconds, 2, 5 and then every 15 minutes, without a message. The page shows what went wrong.
- A finished sync that skipped a chat because a picture or file did not arrive is repeated with the same delays. A change on the phone does not wait for them.
- In the background no new request is sent. A chat being written is finished.
- What changes on the PC reaches the phone at the phone's next sync, not at once. The PC never calls the phone.
- If the PC removed the phone, automatic sync stays off until it is paired again.

## Pictures and files

They sync with their chats, see [pictures and files](./lan-sync-attachments.md). While files are being transferred the page shows how many are finished and how much was moved, such as "Files: 3, 12.4 MB", updated at most four times a second. The size counts characters sent or received, so it is close to the bytes, not exact. The PC shows nothing.

A skipped chat says why: a picture or file did not arrive (tried again), a file is too large, or a file is missing.

## Deletions

If a sync would delete many chats (limits in [sync engine](./lan-sync-engine.md)), nothing of it is deleted and the phone asks, with the titles. "Keep them" and closing the question delete nothing. Only the chats that were listed are deleted.

## Two versions and earlier versions

- A chat changed on both devices becomes two chats. The second one has a label in the chat list; its title is unchanged.
- "Earlier versions" on the same page lists what sync replaced or deleted on this device. Restoring makes a new chat with new IDs and changes nothing else. The preview shows text only, without reply branches.

## Characters

Rules: [syncing characters](./lan-sync-characters.md).

- [Folders](./lan-sync-folders.md): the result has a line for projects changed and one for chats moved between them, each only if above zero. A change to a project on the phone also starts the automatic sync.
- The list of paired phones on the PC shows when each was paired, beside the last contact, to tell an old entry of a phone that was paired again.
- The result counts characters on their own lines and names the skipped ones. "Everything was up to date." needs nothing from either kind.
- The deletion question lists chats and characters apart under each side.
- "Earlier versions" has a list for each kind; one failing to load leaves the other. A character is previewed as plain text (name, prompt, description, greetings, lorebook entries): no links and no pictures. "Restore as new character" opens My Copilots.
- On a small screen the buttons of an earlier version are on their own line under the title and date (checked in jsdom only).
- In My Copilots (list, search results, details) the second character of a clash has the label "From phone".
- The edit form of an existing character holds it: sync skips it, and if sync wrote it since the form was opened, saving is refused and the typed text stays. The details view holds nothing.
- Not covered by that check: Pin, Unpin and "Add" save from what the card shows, so a click at the very moment sync writes the same character could put old values back.

Tested with component tests in jsdom, desktop and phone layout, with sync and storage mocked. Not tested: these screens in the real app, on a device or with a real sync, and the translations by native speakers.

## Settings kept on the device

The automatic switch, "removed by the PC", deletions the user kept, and titles of up to 500 chats deleted on the phone are in `localStorage`. They are not synced and not in backups.

## Known limits

- A chat with a file over the size limit is skipped every time.
- A chat too large for one request stops the sync there each time, so chats after it are not reached.
- A chat that is open in an editor waits for the next sync.
- Most languages show the new texts in English. French and Simplified Chinese are translated.
- An example chat that was never changed is not synced. If it is deleted on one device, it stays on the other.
- The first settings page that opens redirects once; a script that clicks another page within that moment gets stuck there. This is older than sync and too fast for a person.

## End-to-end test

This run was made before pictures and files were synced; their own run is in [pictures and files](./lan-sync-attachments.md). The production build of the PC app and the debug APK in an Android 14 emulator, driven through their real screens, with invented chats and a local stand-in for the AI server. Contents were compared in both databases, not by title.

| Case | Result |
|---|---|
| Pairing with the pasted text | Paired, first chat arrived |
| QR code on the PC screen | Read by ZXing, the library the phone uses; same text |
| Phone continues a chat, automatic sync | Appeared in the chat that was open on the PC |
| Sync while a reply is being written | Chat skipped with that reason, sent after the reply ended |
| Different endings written on both devices | Two chats with all messages on both devices, the second labelled |
| Synced chat deleted on the PC | Deleted on the phone, earlier version kept there |
| PC window closed | Sync still works |
| PC app not running | The phone says the computer cannot be reached |
| PC app restarted | Sync on again, same port, still paired |
| PC app killed after 3 of 10 chats | The phone kept 3 complete chats |
| Phone app killed between writing a chat and updating the list | Repaired at the next start |

The emulator has no hardware acceleration: one small database call took about 0.3 s, one chat about 66 calls. Speed on a phone is not known.

Not tested: a real phone, scanning with a camera, a home router, mDNS, Windows or macOS and their firewalls, large collections on real devices.
