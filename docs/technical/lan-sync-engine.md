# LAN Sync Engine

> Last updated: 2026-12
>
> Status: built and tested on in-memory storage. The app does not use it yet. Part of the [LAN sync design](./lan-sync-design.md).

Code: `packages/chatbox-core/src/sync/engine/`. The engine gives changed chats a version, compares both devices, exchanges what differs and applies the result. It contains no network code: the phone gets a `send` function, the PC a `handle` function.

## Course of a sync

The phone asks and the PC only answers. Every request can be repeated.

1. Both sides give a new version to chats that changed since their last check. Unchanged chats are not read.
2. `heads`: the PC lists the current version and content hash of every chat.
3. `record`: for a possible deletion, the phone asks for the full version record.
4. `chat`: for each chat that differs, the phone sends its version. The PC merges it, or keeps it as a second chat on a clash, and answers with the result. Conflict copies come first, and the phone applies them before the chat they came from.

One chat is handled at a time, so an interruption loses nothing already done. With nothing changed, a sync is one request and reads no chat content.

Messages carry a protocol and a fingerprint version. If either differs, nothing is exchanged. The transport must also limit the size of a message.

## Rules

| Topic | Rule |
|---|---|
| Busy, damaged or missing chat | Skipped, with a reason. The others continue. A chat that is missing without a deletion marker is never treated as deleted |
| Chat changes during the sync | Planned again, up to three times, then left for the next sync |
| Many deletions | Above 20 on one side, or above 3 if that is more than 25% of that side's chats, none is applied until the user confirms. The phone enforces this |
| Untouched starter chats | Not sent. A touched or deleted one from the other device replaces an untouched one |
| Permissions, local paths, prompt snapshots, progress flags | Never sent. The receiver keeps its own permissions |
| Incoming chat | Refused if its ID, shape, size or hash is wrong, or if a storage key starts with `local:` |
| Results | IDs, counts and reasons, never chat text |

## Limits

- **Chats with pictures, files, an avatar or a background are skipped** until attachments are built. Deleting such a chat still syncs.
- 20,000 chats per device (error `too-many-chats`); per chat 64 million characters, 3 million values, depth 200.
- `local:` is checked in the key fields the fingerprint reads, not in free tool data.
- A tool call waiting for approval is protected by the busy check of the application, not by the engine.
- A damaged conflict copy can keep its original chat waiting.
- If a sync only joins two histories with equal content, they may differ slightly afterwards. This can cost a second copy later, not text.

## What was tested

One PC and two phones on the in-memory store, with random edits (also during a sync), deletions, imports, restored backups, cloned phones, busy chats, lost, repeated and old messages, and crashes between two writes. After each history all devices must agree, no text may be missing, and no permission may have travelled.

| Run | Result |
|---|---|
| 1,500 histories during development (36,623 syncs) | No failures |
| 1,450 further histories with new seeds | No failures |

The normal suite runs 30 histories. For more: `SYNC_ENGINE_SEEDS` sets the number and `SYNC_ENGINE_START` the first seed.

Deliberate mistakes were made to check the tests. Three passed unnoticed at first, among them a damaged chat treated as deleted. The code was right in all three, and each now has its own test. One change is still not detected: reversing the PC's second-step writes, which rarely matters because the first step has already stored the copy.

Not tested: real storage behind the engine, a real connection, real devices, and speed with very long chats.
