# LAN Sync: Pictures and Files

> Last updated: 2026-12
>
> Status: being built. Part of the [LAN sync design](./lan-sync-design.md).

A chat refers to its pictures and files by storage key. The content is one string per key (a data URL or text) outside the chat. Sync sends the strings in pieces over the [existing connection](./lan-sync-connection.md), then the chat.

## Rules

1. **A chat is written only when every file it needs is stored here and has passed its hash check.** Otherwise the chat is skipped and nothing about it changes.
2. **Keys never travel.** They can contain a folder path from the PC. On the way out each key becomes `<kind>:sync:<hash>`; kind is `picture`, `tool-result` or `file`, from the old key's prefix (`file` for all others). The `id` of a file becomes its new key (its name if it has none), the `id` of a link its URL. An incoming key of any other form is refused.
3. **Hash:** SHA-256, lower-case hex, of the string as UTF-8. The fingerprint already uses it in place of the key, so a changed picture is a changed chat.
4. **Local keys.** For an incoming file the receiver uses, in this order: the key this chat already has for the same content; another key of the same kind holding it, if that key's content never changes (`picture:` or `:sync:`); a new `<kind>:sync:<hash>`, copied locally if the content is already here under a key that can be overwritten.
5. A hash is remembered when a file is first seen, and forgotten when its key is written again. A file lost later is therefore not mistaken for an edit.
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
  /** The content no longer fits the remembered hash. */
  forget(key: string): Promise<void>
  /** Keeps the clean-up job away from files whose chat is not saved yet. */
  protect(keys: readonly string[]): void
}
```

## Messages

The protocol number is now 2. An app with the older version answers "incompatible".

| Request | Answer |
|---|---|
| `blobs { hashes }`, at most 1,000 | `blobs { missing }`: what the PC does not have |
| `blob-put { hash, total, offset, data }` | `blob-put { hash, status, received }`: `more`, `stored` or `refused`; `received` is the next offset the PC expects |
| `blob-get { hash, offset }` | `blob-get { hash, total, offset, data }`; `total: null` if the PC cannot read it |

Offsets and lengths count UTF-16 units of the string. A piece has at most 1,000,000. A pair split between two pieces survives, because JSON escapes the halves.

**Phone to PC:** ask what is missing, send that, then the chat. The PC checks again before it writes the chat. **PC to phone:** the chat arrives first; the phone fetches what it lacks, checks it, then writes the chat.

A transfer that breaks off starts that file again; finished files are kept. The PC holds at most four unfinished uploads, in memory only.

## Limits

- One file: 128 Mi characters, about 96 MB for a picture or binary file. A chat with a bigger one is skipped (`attachment-too-large`).
- A file lost on the device that has to send it: the chat is skipped (`unresolved-attachments`), unless the other device has the file.
- Files made by the agent's download tool are not transferred; they live on that device's disk. The chat still syncs, the download works only where it was made.
- A PC file is read by its path only on the PC. The other device gets the text the app read from it.
