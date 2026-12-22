# Syncing Folders

> Last updated: 2026-12
>
> Status: built and covered by unit tests. Not yet run in the real apps. Part of the [LAN sync design](./lan-sync-design.md). The app calls folders "projects".

Folders sync with the chats: names, which chat is in which folder, and their order in the list.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Can a clash make copies? | No. The PC's value stays | Filing is not writing. Two folders after a rename help nobody |
| What is compared? | Each folder's name, each chat's folder, and the order of the folders as a whole | Moving two different chats on two devices is no clash |
| Who changed it? | The phone keeps the values both sides had after its last sync with this PC. Only the phone changed: the phone's value. Otherwise the PC's | Several phones work: each has its own common state with the PC |
| First sync | All folders of both sides. A chat filed on one side only is filed on both; filed on both, the PC's folder | |
| Folder deleted | Only with a deletion mark set by the app's "delete". Missing without a mark is never a deletion. Its chats become unfiled, never deleted | A damaged list must not undo the filing on the other device |
| Deleted here, chat moved into it there | The folder stays | |
| Folders made for a character | Two folders with the same `copilotId` are one; the PC's ID stays | Both devices make such a folder by themselves |
| `workingDirectory` | Never sent, kept on its device. An incoming folder has none | It is a path on one computer |
| Archived, pinned, collapsed | As now. Collapsed stays per device | |
| A chat the other side does not have | Its filing is not sent and not forgotten | It may be skipped or a starter chat |
| Order of a sync | Chats, characters, folders | A folder needs its chats. If the chat part fails, folders are not touched |
| A chat points to a folder that neither side has | Its filing is not taken as a change: the other side's folder wins, and the old ID stays on the chat if neither has one | A damaged list must not read as "the user unfiled this" |
| A deleted chat comes back | The phone first forgets what was common for chats deleted on either side | The new copy is unfiled, which must not read as unfiled by hand |
| Folder list cannot be read | No folder sync, nothing is overwritten | An unreadable list taken as empty would be saved over |
| Folder part fails | Chats and characters stay synced; the next sync repeats it | |
| Does it count as a change of the chat? | No, `folderId` stays out of the fingerprint | Moving a chat must never cause a second copy |
| Protocol | 5, together with [story memory](./story-memory.md) | |

## One request

Code: `sync/folder-layout.ts` (merge, pure) and `sync/engine/folders.ts`. The app's side is `renderer/sync/folder-sync-store.ts`.

1. The phone sends its folders, deletion marks and the folder of every chat, with the values common after the last sync.
2. The PC merges them, saves the folders, then files the chats, and answers with the folders, the chats the phone has to move and the new common values.
3. The phone moves its chats first, then saves the folders, then the common values. A crash between any two writes is repaired by the next sync.

Each write checks the value it replaces: a chat moved or a folder changed while the request was under way stays as the user left it. A chat is filed in turn with its other writes, like a move by hand, also while a reply is being written, and no other field changes. `folderId` is not part of the fingerprint, so this never makes a second copy; the chat is read and hashed once more at the next sync.

## Kept on the device

One key-value entry, `folder-sync`, never in a backup:

| Entry | Device | What |
|---|---|---|
| `deleted` | Both | Folders the user deleted. The phone drops a mark once the PC has it; the PC keeps them for other phones (at most 1,000) |
| `hosts` | Phone | The common values, per paired PC (at most 4) |
| `epoch` | PC | Name of its list. The phone sends it back; common values of another name are ignored |

A backup import empties `hosts` and `epoch` before it writes the folder list: after that the two sides are combined as at a first sync, and where they differ the PC's value wins.

## Known limits

- A chat unfiled on one device stays filed if the folder it was in was deleted or damaged elsewhere meanwhile.
- A chat deleted on the PC and brought back by a second phone, both before this phone syncs: it is unfiled on the PC, and this phone takes that over.
- A chat only the phone has (not yet sent) does not keep a folder alive once it has been filed there for one sync. If the PC then deletes the folder, the chat is unfiled.
- An empty folder restored from an old backup can be deleted again, if the other device still has its deletion mark.
- A folder deleted on the phone while it is paired with two PCs in turn comes back from the second one.
- If the PC cannot save a chat's folder, the chat keeps its old one and the next sync tries again.
- Folders copied from a damaged list that never synced cannot be restored from anywhere.
- The order of chats inside a folder does not sync.

## What was tested

- The merge rules one by one (`folder-layout.test.ts`), including refused messages.
- Random histories of one PC and three phones over the real request and answer (`folders.simulation.test.ts`, 200 histories each): edits, deletions, lost answers, crashes between writes and emptied folder lists. All devices agree, a repeated sync changes nothing, and with only adding and filing no sync unfiles a chat. The crash model is per write of an in-memory store.
- Removing the deletion-mark check, the "who changed it" rule or the rule for unknown folder IDs each made a test fail.
- The app's side with the real session service (`folder-sync-store.test.ts`): moving only the folder, chats moved meanwhile, deletion marks, the import reset, a damaged list, and a PC and phone syncing.
- The phone syncs after a folder change and not after what folder sync wrote itself (`client-controller.test.ts`).

Not tested: the real apps, a device, IndexedDB or SQLite, thousands of chats (speed), and a backup import of folders from start to end.
