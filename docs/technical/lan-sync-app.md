# LAN Sync in the App

> Last updated: 2026-12
>
> Status: built and tested. Only the startup repair and the file protection below are active; nothing starts a sync yet. Part of the [LAN sync design](./lan-sync-design.md).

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

## Known limits

- Editors, queues and running replies in **other windows or browser tabs** are not seen. This concerns the web version.
- If a rename field or settings panel is opened exactly during a sync write and the chat is then deleted, the text typed there is lost.
- A settings panel that sync has overtaken refuses changes until it is reopened, and an open settings panel keeps its chat from syncing.
- A replaced open chat jumps to its end.
- Files known only to a chat's resource library, and not to any message, are not protected by a recovery copy.
- Files kept after a sync deletion are never cleaned up.
- The new message is in English in all languages.

## What was tested

Unit tests with the real services on in-memory storage, and an integration test on the real IndexedDB code (simulated database): replace, delete, a crash before the list update followed by the startup repair, and a start with an empty journal. Every guard above was removed once to confirm that a test fails.

Not tested: SQLite through this layer, real browser locks, several windows, a real device.
