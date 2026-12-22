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

## Characters

The app's side of [character sync](./lan-sync-characters.md).

| Part | Where |
|---|---|
| The engine's storage port over the one character list | `sync/copilot-sync-store.ts` |
| Version records, deletion marks, earlier versions, reset before an import | `sync/copilot-sync-state.ts` |
| Recovery for the screens: list, read, restore as new, delete | `sync/lan-sync.ts` |

- **One lock.** Sync reads and writes under the lock of the user's own changes to the list, reads the stored list and not the copy in memory, and updates the screens only after a save succeeded.
- **Editors** register as `copilot:<id>`. An edited character is skipped. The edit form's save is checked under the lock: if sync wrote the character since the form opened, nothing is saved. After that or any other failed save the form stays open with the typed text, and the memory switch is not applied.
- **Earlier versions** are kept until the user deletes them. Each content is one stored file or entry (`copilot-recovery:<id>`), written before the list in `copilot-sync-recovery`, which holds names, dates and picture keys. A version whose content is gone is listed, and viewing or restoring it fails with a message. If saving one fails, the character is not changed.
- **Where the contents are:** files in `chatbox-blobs` on the desktop (the `:` is dropped from the file name), IndexedDB on Android, iOS and the web. No clean-up removes them, and backups do not contain them.
- **Damaged sync records** are reset, all of them if the entry cannot be read, so a difference between the devices becomes a second copy and a deleted character may come back. A read that fails stops character sync for that run instead.
- **A damaged list of earlier versions** is moved to `copilot-sync-recovery-damaged` and a new one is started. Nothing shows the old one; its pictures are still spared.
- **An unreadable list** (not a list, one unreadable entry, or one id twice) stops character sync as a whole, so nothing is deleted anywhere. Chats still sync. An optional field stored as `null` counts as absent.
- **Deletion marks** are set by every removal, on all platforms, after the list was saved. If the mark cannot be saved the removal still happens, and the character comes back at the next sync.
- **Pin and Add** change the stored entry as it is then: pinning changes only the star, and adding a store character that is already there does nothing.
- **Backup import** resets all version records, and gives every imported character a reset record, so an imported old text is kept beside a newer one rather than replaced by it. It keeps what it changes, as `import-reset`, in the same lock hold as the write of the list.
- **Automatic sync** starts after the user adds, edits or removes a character, and after an import. A star or what sync wrote does not start it.
- **Pictures** of characters and of their earlier versions are spared by the clean-up of unused files, the only job that removes stored pictures on its own.

## Known limits

- Deleted and replaced versions of characters take space until the user deletes them.
- A content left without a list entry, after a crash between the two writes, is never removed.
- Only the edit form's save is checked against sync. Other saves, such as the use count, carry no check.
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

Characters: the store on fake storage (each write failing, damaged and unreadable data, missing contents, editors), the edit form's save during a sync write, the real list functions against sync writes and imports, the phone's controller, and PC and phone with the real engine (both directions, pictures, clash, deletion, many deletions, restore, imported old list, unreadable list). Not tested: a real backup file imported while sync runs, the real key-value storage of any platform, several windows.

Not tested: SQLite through this layer, real browser locks, several windows, a real device.
