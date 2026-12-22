# LAN Sync: Pictures and Files

> Last updated: 2026-12
>
> Status: built, and tested with the real PC app and an Android emulator, not yet on a phone. Part of the [LAN sync design](./lan-sync-design.md).

A chat refers to its pictures and files by storage key. The content is one string per key (a data URL or text) outside the chat. Sync sends the strings in pieces over the [existing connection](./lan-sync-connection.md), then the chat.

## Rules

1. **A chat is written only when every file it needs is stored here and has passed its hash check.** Otherwise the chat is skipped and nothing about it changes. A file damaged since this app run last read it is the exception, see below.
2. **Keys never travel.** They can contain a folder path from the PC. On the way out each key becomes `<kind>:sync:<hash>`; kind is `picture`, `tool-result` or `file`, from the old key's prefix (`file` for all others). The `id` of a file becomes its new key (else its raw key, else its name), the `id` of a link its URL. An incoming key of any other form is refused.
3. **Hash:** SHA-256, lower-case hex, of the string as UTF-8. The fingerprint already uses it in place of the key, so a changed picture is a changed chat.
4. **Local keys.** For an incoming file the receiver uses, in this order: the key this chat already has for the same content; another key of the same kind holding it, if that key's content never changes (`picture:` or `:sync:`); a new `<kind>:sync:<hash>`, copied locally if the content is already here under a key that can be overwritten.
5. A hash is remembered when a file is first seen, and forgotten when its key is written again. A file lost or damaged later is therefore not mistaken for an edit.
6. Files waiting for their chat are protected from the clean-up job, and protected again right before the chat is written.

## Storage port

`packages/chatbox-core/src/sync/engine/blobs.ts`, implemented by the app in `src/renderer/sync/blob-store.ts`:

```ts
export interface SyncBlobPort {
  /** Hashes by key. Reads and hashes unknown keys; a lost file keeps its remembered hash; a key with neither is left out. Throws if storage fails. */
  hashes(keys: readonly string[]): Promise<ReadonlyMap<string, string>>
  /** Whether the content can be read. Cheap when asked again. */
  has(key: string): Promise<boolean>
  read(key: string): Promise<string | null>
  /** Keys that can be read now and hold this content. */
  find(hash: string): Promise<string[]>
  hash(value: string): Promise<string>
  /** Resolves when stored. `hash` has been checked. */
  write(key: string, value: string, hash: string): Promise<void>
  /**
   * The content of `key` does not have this hash. If it is still the remembered one, no write through the app
   * explains that: until the key is written again it counts as lost (`read` gives null, `has` false, `find`
   * leaves it out) and keeps the hash, so the damage is not taken for an edit.
   */
  damaged(key: string, hash: string): void
  /** Keeps the clean-up job away from files whose chat is not saved yet. */
  protect(keys: readonly string[]): void
}
```

## Damaged files

A file is damaged when its content no longer has the remembered hash although the app did not write it. The engine checks this each time it reads a file to send it, or to copy it to another key.

- The damage never travels and makes no new version of the chat. The device behaves as if the file were lost.
- The device that noticed keeps that in memory until the key is written or the app restarts.
- **Healing:** the next exchange of a chat with that file takes a good copy from the other device, if it has one, under a `:sync:` key, and the chat is rewritten to use it. A chat that is the same on both devices is not exchanged, so it stays damaged until it changes.
- **Not checked:** a receiver does not read the files it already has. Until something reads a damaged file (and again after a restart), it can be taken for a good one, and a chat can be written that refers to it. Its hash, and so the chat, stays as it was; a good copy is fetched once the damage has been noticed.

## Messages

The protocol number is now 2. An app with the older version answers "incompatible".

| Request | Answer |
|---|---|
| `blobs { hashes }`, at most 1,000 | `blobs { missing }`: what the PC does not have |
| `blob-put { hash, kind, total, offset, data }` | `blob-put { hash, status, received }`: `more`, `stored` or `refused`; `received` is the next offset the PC expects |
| `blob-get { hash, offset }` | `blob-get { hash, total, offset, data }`; `total: null` if the PC cannot read it |

Offsets and lengths count UTF-16 units of the string. A piece has at most 1,000,000. A pair split between two pieces survives, because JSON escapes the halves.

**Phone to PC:** ask what is missing, send that, then the chat. The PC checks again before it writes the chat. **PC to phone:** the chat arrives first; the phone fetches what it lacks, checks it, then writes the chat.

A file is stored under `<kind>:sync:<hash>`, the kind the chat uses it as. Only content used under two kinds is stored twice.

**A file the phone cannot send** (lost, damaged, too large, or refused by the PC): the phone sends the chat request with `content: null` and `withheld: 'attachments'`. If the PC does not need the phone's content (it is newer or deleted the chat, and there is no clash), the sync goes on. Otherwise the PC skips the chat and writes nothing, and the phone reports its own reason.

**Conflict copies:** the phone replaces its version only after it has stored the PC's copy of it from the same answer. A copy the phone does not have yet also holds its original back while it cannot be fetched for a passing reason (busy, a failed write, `attachments`). A copy already on the phone never does, nor does a file that is permanently lost or too large.

A transfer that breaks off starts that file again; finished files are kept. The PC holds at most four unfinished uploads, in memory only.

**Files being fetched** stay in the PC's memory so that two phones fetching at once do not have them read and hashed again for every piece: at most 3 files and 200 Mi characters together, dropped with the last piece or after a minute without a request (`host.files.test.ts`). Memory use was not measured.

## Limits

- One file: 128 Mi characters, about 96 MB for a picture or binary file. A chat with a bigger one is skipped (`attachment-too-large`).
- A file lost on the device that has to send it: the chat is skipped (`unresolved-attachments`), unless the other device has the file or does not need it.
- A file lost before the app ever hashed it leaves the chat without a fingerprint. That chat does not sync at all, in either direction, until the file is back.
- Files made by the agent's download tool are not transferred; they live on that device's disk. The chat still syncs, the download works only where it was made.
- A PC file is read by its path only on the PC. The other device gets the text the app read from it.

## What was tested

The engine tests use an in-memory port (`engine.files.test.ts` and the simulation, see [engine](./lan-sync-engine.md)). `blob-store.test.ts` covers the app's port on a fake platform, and `lan-sync-end-to-end.test.ts` joins both ends with the real port over in-memory storage.

Not tested: real devices and files on disk, files near the size limit, memory use on a phone, and damage on real storage.

## Tested with the real apps

Production PC app on Linux and the debug APK in an Android 14 emulator. The contents of every file were compared on both devices.

| Case | Result |
|---|---|
| Chat with a 2.7 MB picture and a text file, PC to phone | Both arrive, the picture is shown |
| PC app killed after 5 of 10 pictures (27 MB) | The chat is not on the phone, the 5 pictures are kept; the next sync fetches only the other 5 |
| Picture and file added on the phone, automatic sync | On the PC and shown there, each stored once |
| Different pictures added to one chat on both devices | Two chats on both devices, each with its own picture |

All 8 messages with attachments were identical at the end. The emulator moved about 0.2 MB a second; it is far slower than a phone, so this says nothing about real speed.

Not tested: a real phone or Wi-Fi, a file near the size limit, memory use on a phone, and damaged or lost files in the real apps (tests only).
