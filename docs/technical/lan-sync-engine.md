# LAN Sync Engine

> Last updated: 2026-12
>
> Status: built and used by the PC and Android apps. Part of the [LAN sync design](./lan-sync-design.md).

Code: `packages/chatbox-core/src/sync/engine/`. The engine gives changed chats and [characters](./lan-sync-characters.md) a version, compares both devices, exchanges what differs and applies the result, [pictures and files](./lan-sync-attachments.md) included. It contains no network code: the phone gets a `send` function, the PC a `handle` function.

## Course of a sync

The phone asks and the PC only answers. Every request can be repeated.

1. Both sides give a new version to chats that changed since their last check. Unchanged chats are not read.
2. `heads`: the PC lists the current version and content hash of every chat.
3. `record`: for a possible deletion, the phone asks for the full version record.
4. `chat`: for each chat that differs, the phone sends its version. The PC merges it, or keeps it as a second chat on a clash, and answers with the result. Conflict copies come first, and the phone applies them before the chat they came from.

After the chats and characters, one `folders` request syncs [folders and filing](./lan-sync-folders.md).

Files go before their chat: the phone sends what the PC lacks (`blobs`, `blob-put`) before a `chat` request, and fetches what it lacks (`blob-get`) before it applies an answer. The app gives the engine its storage as a `SyncBlobPort` (`blobs.ts`). Without one, a chat with files is skipped. `sync()` reports files and characters moved through `onProgress`.

One chat or character is handled at a time, so an interruption loses nothing already done. With nothing changed, a sync is one request for each of the two kinds and one for folders, and reads no chat content.

Messages carry a protocol (5) and the chat fingerprint version. If either differs, nothing is exchanged. A change of the character fingerprint needs a new protocol number. The transport must also limit the size of a message.

## Characters

The host and client are written against one `SyncItemDevice` (`device.ts`): `SyncDevice` for chats, `SyncCharacterDevice` (`character.ts`) over `CopilotSyncStorePort`. `heads`, `record` and `chat` messages say their `kind`; file messages are shared. Field names stay `chatId` and `chats` for both.

| Topic | Rule |
|---|---|
| Order | Chats, then characters. A chat part stopped by the transport, the protocol or the PC's answer ends the run. After a local failure or too many chats, characters are still synced |
| Failure in the character part | The chat result stays; `status` and `error` say why, unless the chat part already did. An unreadable list on the PC fails character requests only |
| PC without a character store | Its `heads` answer says `unsupported`, and the phone sends nothing |
| Result | `characters` has the same fields as the chat result, its own deletion limits and `confirmedCharacterDeletions` |
| Fingerprint (`character-content.ts`) | `c1:` and SHA-256 of the compared fields, not the id. Stored pictures by content, links by text. An empty `description`, `picUrl`, `sourceId`, `tags` or `screenshots` is the same as none. `character` is hashed and sent whole as stored, unknown fields inside it included |
| Fingerprint cache | By object, and the pictures' hashes are compared each time. A store must not change an object it has handed out |
| Incoming | Refused for any field that does not travel, a wrong shape, id, size or hash, or a key that is not a travelling picture key |
| Picture keys | A character's own key is reused for equal content; another character's key is not, because the app writes `picture:copilot-icon:<id>` again |
| Deletion of something not here | Written as a delete, so that it is marked and the record is not forgotten |
| Conflict copy | Never moved forward, unlike a chat's: the list and the record are separate writes, and after a crash between them a version the device only took looks like its own edit. A phone that goes on typing on a copied line gets a second copy |

## Rules

| Topic | Rule |
|---|---|
| Busy, damaged or missing chat | Skipped, with a reason. The others continue. A chat that is missing without a deletion marker is never treated as deleted |
| Chat changes during the sync | Planned again, up to three times, then left for the next sync |
| Many deletions | Above 20 on one side, or above 3 if that is more than 25% of that side's chats, none is applied until the user confirms. The phone enforces this |
| Untouched starter chats | Not sent. A touched or deleted one from the other device replaces an untouched one |
| Permissions, local paths, prompt snapshots, progress flags | Never sent. The receiver keeps its own permissions |
| Incoming chat | Refused if its ID, shape, size or hash is wrong, or if it has a storage key that is not a travelling key |
| Outgoing chat | Every storage key is replaced by a travelling key, and the result must still have the chat's hash. Keys on branches that no screen reaches are emptied |
| Files | A chat is written only when all its files are stored here. Both sides check the hash of what they receive and of what they read to send. A damaged file counts as lost, not as an edit |
| File the phone cannot send | The request goes without content; the PC skips the chat only if it needs it |
| Conflict copy | The original is replaced only after the copy in the same answer. A copy the phone lacks also holds it back while it cannot be fetched for a passing reason |
| `local:` key on this device | The chat is skipped (`local-path`) and the key is never read |
| Results | IDs, counts and reasons, never chat text |

## Limits

- A conflict copy lost from a list outside sync is not made again. The other device's version is then only in its earlier versions.
- A crash on the phone between list and record can cost one more copy of a character later.
- A deletion mark left beside a character that is in the list turns a later loss of that entry into a deletion. The app clears it on sync writes and imports; the engine cannot.
- The chat side treats every `picture:` key as never written again. A character's icon key is, and a chat can name it.
- One file: 128 Mi characters (`attachment-too-large`). One piece: 1,000,000.
- A file lost before it was ever hashed stops its chat from syncing at all.
- Content used under two kinds is stored twice.
- 20,000 chats per device (error `too-many-chats`); per chat 64 million characters, 3 million values, depth 200.
- `local:` is checked in the key fields the fingerprint reads, not in free tool data.
- A tool call waiting for approval is protected by the busy check of the application, not by the engine.
- A damaged conflict copy on the PC can keep its original chat waiting.
- If a sync only joins two histories with equal content, they may differ slightly afterwards. This can cost a second copy later, not text.

## What was tested

One PC and two phones on the in-memory store, with random edits (also during a sync), deletions, imports, restored backups, cloned phones, busy chats, lost, repeated and old messages, and crashes between two writes. After each history all devices must agree, no text may be missing, and no permission may have travelled.

| Run | Result |
|---|---|
| 1,500 histories during development (36,623 syncs) | No failures |
| 1,450 further histories with new seeds | No failures |

Those runs were made before files were added. With random pictures, files and tool results, pieces of 7 characters and the clean-up job running during syncs, 600 histories passed: every chat stayed readable, with equal file content on all devices.

Files also have tests of their own (`engine.files.test.ts`): every key position in both directions, split emoji, lost and changed files, hostile messages, and a connection that dies at each request in turn. Deliberate mistakes in the hash checks, the order of writes, the protection from clean-up, the choice of local keys and the offsets each made a test fail.

The normal suite runs 30 histories. For more: `SYNC_ENGINE_SEEDS` sets the number and `SYNC_ENGINE_START` the first seed.

Characters have unit tests (`engine.characters.test.ts`, `character-content.test.ts`) and their own random histories (`engine.characters.simulation.test.ts`): text, picture and star edits, pictures written again under one key, deletions, lost list entries, imports, restored images, open editors, lost and repeated messages, and crashes between the writes of `apply`. The devices must agree, no star or use count may travel, and every written text must be in every list, or in some list or earlier version if a device lost it outside sync. 1,500 histories passed (seeds 1 to 500, 1000 to 1499, 2000 to 2499), and 300 chat histories after the change. 16 deliberate mistakes each failed a test, two of them only after a test was added.

Deliberate mistakes were made to check the tests. Three passed unnoticed at first, among them a damaged chat treated as deleted. The code was right in all three, and each now has its own test. One change is still not detected: reversing the PC's second-step writes, which rarely matters because the first step has already stored the copy.

Not tested: the app's character store behind the engine (the random histories use an in-memory one), a damaged list in the random histories, real storage behind the engine, files near the size limit, memory use on a phone, a real connection, real devices, and speed with very long chats.
