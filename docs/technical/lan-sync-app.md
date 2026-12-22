# LAN Sync in the App

> Last updated: 2026-12
>
> Status: built and tested. Syncs are started by the [sync screens](./lan-sync-screens.md). Part of the [LAN sync design](./lan-sync-design.md).

Code: `packages/chatbox-core/src/application/sync/` and `src/renderer/sync/`. `createSyncChatAccess(store)` gives the [engine](./lan-sync-engine.md) access to one chat at a time under the lock a normal save uses.

## One write

1. Move an old-format chat to rows if needed, and settle replies a crash left unfinished.
2. Take the chat's place in the save queue and its storage lock.
3. Stop if the chat is busy.
4. Let the engine read and write. It can write only this chat.
5. Update the chat list from the journal, refresh open screens, then clear the journal entry.

If step 5 fails or the app dies, the journal entry stays and startup finishes the work.

| Busy reason | Meaning |
|---|---|
| `generating` | A reply, its preparation or a summary is running |
| `queued` | Messages are waiting to be sent |
| `editing` | A message editor, a rename field or the chat's settings are open |
| `awaiting-approval` | A tool call waits for permission, also in old threads and branches |
| `unmigrated`, `locked` | The chat could not be moved to rows, or the storage is in use by an upgrade or import |

## Protecting what the user types

- A write is refused if an editor is open, or was opened since the sync asked for the chat.
- An editor remembers the chat's sync version together with its content. If sync changed the chat since, saving is refused: the typed text stays and a message explains why.
- A chat deleted by sync keeps its unsent draft, its sandbox files and its phone workspace, so restoring it brings them back.
- Startup cleanup keeps files used by a recovery copy, and deletes nothing while the journal has entries.
- A chat whose rows are missing without a deletion marker keeps its list entry. It is damage, not a deletion.

## Stored files

`src/renderer/sync/blob-store.ts` implements the engine's [storage port](./lan-sync-attachments.md) over the platform's blobs. The PC and the phone each use one instance.

- **Remembered hashes** have their own database (`chatbox-lan-sync`, store `blob-hashes`), so they are in no backup and not in the settings. They are loaded once, at the first use.
- **Writing drops the hash.** `platform/index.ts` reports every write and delete (`storage/blob-write-tracker.ts`) and, on the desktop and on phones, removes the stored hash before the file is written and again after it. It does this from app start, without loading sync, so a file overwritten in a run that never syncs is hashed again later. A delete keeps the hash. The web version stores none.
- **Writers past `platform.setStoreBlob`** report by themselves: backup import on the PC (`adapters/backup-resources.ts`) and `platform.resourceFiles.create`, which nothing calls today. The main process also writes its model list cache; no chat refers to it.
- **One file, several keys.** The PC names the file after the key without the characters a file name cannot have (`picture:sync:<hash>` is stored as `picturesync<hash>`). Keys that end up with the same name, ignoring case, share one remembered hash entry, so writing one makes the others be hashed again.
- **Text** is hashed as UTF-8, where a lone surrogate counts as U+FFFD. The PC stores it that way, so the hash is the same before and after.
- **Sync keys are checked.** A file found only under `<kind>:sync:<hash>` is hashed before it counts, in case a crash left half of it.

## Known limits

- A file changed or removed outside the app is noticed when its content is next read, not before.
- If the stored hash cannot be removed, the file is still written, and the old hash may be used after a restart.
- Every file write on the desktop and phones waits for one small database removal first.
- Remembered hashes of deleted files are never cleaned up.

- Editors, queues and running replies in **other windows or browser tabs** are not seen. This concerns the web version.
- If a rename field or settings panel is opened exactly during a sync write and the chat is then deleted, the text typed there is lost.
- A settings panel that sync has overtaken refuses changes until it is reopened, and an open settings panel keeps its chat from syncing.
- A replaced open chat jumps to its end.
- Files known only to a chat's resource library, and not to any message, are not protected by a recovery copy.
- Files kept after a sync deletion are never cleaned up.
- The new message is in English in all languages.

## What was tested

Unit tests with the real services on in-memory storage, and an integration test on the real IndexedDB code (simulated database): replace, delete, a crash before the list update followed by the startup repair, and a start with an empty journal. Every guard above was removed once to confirm that a test fails.

Pictures and files: the blob store on fake storage (restart, overwrite with and without sync loaded, lost files, a write during hashing, colliding file names, storage errors), and PC and phone with real session services and fake file storage, both directions, a clash, a cut transfer, and the real clean-up job running between download and chat write.

Not tested for files: the real blob storage and hash database of either platform, a phone or PC build, large files on a device.

Not tested: SQLite through this layer, real browser locks, several windows, a real device.
