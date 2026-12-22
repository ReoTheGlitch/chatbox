# LAN Sync Content Fingerprint

> Last updated: 2026-12
>
> Status: built as a pure function, not yet used by the app. Part of step 1 of the [design](./lan-sync-design.md).

`fingerprintSessionContent(session, resolve)` in `packages/chatbox-core/src/sync/content-fingerprint.ts` tells whether a chat's content changed. It can fail in two ways, both serious:

- missing a real change lets the other device's text win silently, which loses data;
- reacting to something the app changes by itself creates false clashes and duplicate chats.

So it uses exclude lists only. A field nobody has classified, including one from a newer version of the app, is part of the content.

## Interface

```ts
type ContentHashResolver = (storageKey: string) => string | null | undefined
type ContentFingerprintResult =
  | { ok: true; fingerprint: string } // "v1:" + 64 hex digits (SHA-256)
  | { ok: false; reason: 'unresolved-attachments'; storageKeys: string[] }
  | { ok: false; reason: 'invalid-session'; detail: string }

fingerprintSessionContent(session: Session, resolve: ContentHashResolver): ContentFingerprintResult
isUntouchedStarterChat(session: Session, starters: readonly Session[], resolve?: ContentHashResolver): boolean
keepDeviceOnlyFields(incoming: Session, current: Session | null, resolvers: { incoming, current }): Session
```

Pass the whole chat as the repository loads it. A change to any rule or exclude list changes fingerprints and needs a new version prefix; one test pins a known value to catch this.

## What is normalised first

| Step | Why |
|---|---|
| Messages without `contentParts` go through `migrateMessage` | Chats from old versions hold `content` |
| `normalizeSessionV1`, the same step rows use | A legacy record and its rows give the same result. Empty containers, dangling compaction points and forks no screen can reach disappear |
| Each fork's branches are rebuilt in list order, the selected one taken from after the pivot | Which branch is selected does not count. Empty branches hold nothing, and one remaining branch reads as plain messages |
| Each thread, the active one included, is hashed alone, and the hashes are sorted | Which thread is open does not count, and switching reorders the list |
| A thread name equal to the chat name, or empty, counts as no name | Archiving an unnamed thread gives it the chat name (`session-thread-command.ts:78`) |

Two consequences: reordering threads alone, and a thread renamed to the chat's own name, are not seen. The app has no control that reorders threads by hand.

## Canonical encoding

Each value is a tag, then a length or count where it varies, then the data, so different content cannot produce the same bytes.

| Value | Rule |
|---|---|
| Object | Keys sorted by UTF-16 code units; order of writing does not matter |
| Array | Order matters |
| `undefined`, function | Absent in an object, `null` in an array, as storage does |
| `null` | Differs from absent inside tool data, `values`, provider metadata and unknown fields. On chat header fields it means absent, because removing an avatar saves `null` (`SessionSettingsContent.tsx:313`) |
| Empty array or object | Kept inside data. Absent for `threads`, `messageForksHash`, `compactionPoints`, `files`, `links`, `compactedFiles`, `compactedLinks`, `pictures`, `errorExtra`, `settings` |
| `false` | Same as absent for `starred`, `hidden`, `isSummary`, `isForkMarker`, `steered` only |
| `-0`, `NaN`, infinities | `0`, `null`, `null`, as JSON storage does |
| String | UTF-16 length, then WTF-8, so lone surrogates stay distinct. No Unicode normalisation |

Data goes to SHA-256 (`@noble/hashes`) through a 64 KiB buffer. It is plain JavaScript with no platform text encoder.

## Attachments

Blob keys differ between devices, so `storageKey`, `rawStorageKey`, `resultStorageKey`, `resultImageStorageKey`, `assistantAvatarKey` and a `storage-key` background are replaced by what the resolver returns. If any key has no hash, the result is `unresolved-attachments` with every such key, never a fingerprint. An empty key (remote picture) is ignored.

Not covered:

- Keys written inside `args`, `result` or other free data are hashed as text. Sync must copy that data unchanged.
- A file with only a `localPath` and no stored blob is represented by its name and type.

## Fields

The project lead decided the doubtful cases; they are marked "decided". Paths are under `packages/chatbox-core/src` (core) or `src/renderer`, `src/shared`. "Schema only" means no code was found that rewrites it by itself.

### Chat

| Field | In | Evidence |
|---|---|---|
| `id` | No | Identity, hashed separately by the design; a conflict copy has another id |
| `type`, `copilotId`, `picUrl`, `assistantName` | Yes | Schema only |
| `name` | Yes | User rename `SessionItem.tsx:145`; automatic title `SessionNamingService.ts:68` |
| `threadName` | Yes | As the active thread's name, with the rule above |
| `folderId` | No, decided | Also set by automatic filing (`SessionService.ts:428`); folders are not synced yet |
| `starred` | Yes, decided | User pin, `SessionItem.tsx:209` |
| `hidden` | Yes, decided | Archive state, `SessionService.ts:950` |
| `archivedAt` | No | Time, `SessionService.ts:950` |
| `assistantAvatarKey`, `backgroundImage` | Yes, by content | `SessionSettingsContent.tsx:313`, `:485` |
| `messages`, `threads`, `messageForksHash`, `compactionPoints`, `settings` | Yes | Below |
| Row bookkeeping: `activeThreadId`, `storageFormat`, `rowFormatVersion`, `rowAuthority`, `forkCreatedAt`, `presentation`, `contextReadProjection`, `topologyFingerprint`, `revision` | No | Storage, not content; `decode.ts` strips it |

### Threads, forks, compaction points

| Field | In | Evidence |
|---|---|---|
| Thread `name`, `messages`, `compactionPoints` | Yes | |
| Thread `id` | No | The active thread has none in the session shape, so including it would make switching a change |
| Thread `createdAt` | No | Reset on every switch, `session-thread-command.ts:79`, `RowBackedSessionRepository.ts:764` |
| Thread `sessionPromptContextSnapshot` | No, decided | Moves with switching, `session-thread-command.ts:80` |
| Fork `lists[].messages` and their order | Yes | |
| Fork `position` | No | Selected branch, `message-forks.ts:176` |
| Fork `createdAt` | No | Time; rebuilt from children when missing, `decode.ts:147` |
| Fork `lists[].id` | No | Made by the app, `session-fork-command.ts:199`, `decode.ts:108` |
| Compaction `summaryMessageId`, `boundaryMessageId` | Yes, decided | Automatic compaction writes them |
| Compaction `createdAt` | No | Time |

### Messages

| Field | In | Evidence |
|---|---|---|
| `id` | Yes, decided | Stable across switching and storage |
| `role`, `name`, `contentParts`, `files`, `links` | Yes | |
| `aiProvider`, `aiProviderName`, `model`, `modelId` | Yes | Written once, `stores/session/utils.ts:92` |
| `style`, `reasoningContent`, `errorCode`, `error`, `errorExtra` | Yes | Schema only; shown to the user |
| `isStreamingMode` | Yes, decided | Written once, `stores/session/utils.ts:104` |
| `finishReason` | Yes, decided | Written once at the end, `GenerationService.ts:1171` |
| `backgroundTask` | Yes, decided | App-made card, `background-follow-up.ts` |
| `steered` | Yes, decided | `steering.ts:153` |
| `feedback` | Yes | User rating, `MessageFeedback.tsx:59` |
| `storyState` | Yes | Where the story stands after a reply, [story memory](./story-memory.md) |
| `isSummary`, `compactedFiles`, `compactedLinks` | Yes, decided | Compaction |
| `isForkMarker`, `forkedFromSessionId` | Yes | Written on copy, `session-copy-shape.ts:126` |
| `generating`, `status` | No | Progress state, `GenerationService.ts:512` |
| `timestamp`, `updatedAt` | No | Times; streaming refreshes `timestamp` (`shared/utils/message.ts:156` and above) |
| `firstTokenLatency`, `generationDuration` | No | Timing, `GenerationService.ts:1087`, `:823` |
| `wordCount`, `tokenCount`, `tokensUsed`, `usage` | No | Counts, `stores/session/messages.ts:101`, `:106`, `GenerationService.ts:1154` |
| `tokenCountMap`, `tokenCalculatedAt`, `tokenCountApproximate` | No | Caches, cleared and refilled, `message-queue.ts:686` |
| Legacy `content`, `pictures`, `webBrowsing` and unknown fields | Yes, decided | Unknown to the schema. `pictures` keys are replaced by content hashes |

### Content parts

| Part and field | In | Evidence |
|---|---|---|
| `text`: `text`, `providerMetadata`, `stepIndex`, `protocolOnly` | Yes | Written by generation, then fixed |
| `image`: `storageKey` (by content), `url`, `stepIndex` | Yes | |
| `image`: `ocrResult` | No, decided | Derived from the image later, `ocr-helper.ts:100` |
| `info`: `text`, `values`; `agent-mode-suggestion`: `reason` | Yes | |
| `reasoning`: `text`, `providerMetadata`, `stepIndex`, `protocolOnly` | Yes | |
| `reasoning`, `tool-call`: `startTime`, `duration` | No | Timing |
| `tool-call`: `state`, `toolCallId`, `toolName`, `args`, `result`, `providerMetadata`, `resultProviderMetadata`, `providerExecuted`, `stepIndex`, `pauseReason`, `memoryToolContext`, `resultImageMediaType` | Yes | A call left running by a crash becomes `error` once, `shared/utils/message.ts:156` |
| `tool-call`: `resultStorageKey`, `resultImageStorageKey` | Yes, by content | `stream-chunk-processor.ts:350` |
| Every part: `type` | Yes | Unknown types keep all fields |

### Files and links

| Field | In | Evidence |
|---|---|---|
| File `name`, `fileType`, `parserType`, `url`; link `url`, `title` | Yes | |
| `storageKey`, `rawStorageKey` | Yes, by content | |
| File and link `id` | No | A copy of the storage key, name or URL, `sessionHelpers.ts:839`, `:866`; the key can hold a path, `file-uniq-key.ts:19` |
| `localPath` | No | This device only, `sessionHelpers.ts:831`; dropped by backups, `backup-v3/schema.ts:350` |
| `chatboxAIFileUUID`, `chatboxAILinkUUID` | No | Remote upload handles, `backup-v3/schema.ts:350`, `:383` |
| `ragMode` | No, decided | Backup restore rewrites it, `backup-v3/schema.ts:331` |
| `sessionAttachment*` (ten fields) | No | Local search index, refreshed by `agent-harness.ts:172` |
| `tokenCountMap`, `tokenCalculatedAt`, `lineCount`, `byteLength` | No | Derived from the content, `sessionHelpers.ts:217` |

### Settings

| Field | In | Evidence |
|---|---|---|
| `maxContextMessageCount`, `temperature`, `topP`, `maxTokens`, `stream`, `webBrowsing`, `claudePromptCacheTTL`, `dalleStyle`, `imageGenerateNum`, `providerOptionsByModel`, `autoCompaction`, `pauseOnToolCallLimit` | Yes | User choices |
| `provider`, `modelId` | Yes, decided | User choice, but the app fills them when a starter chat opens, `$sessionId.tsx:679` |
| `agentFullAccess`, `commandApprovalMode` | No, decided | Permissions for one device, `useAgentModeSettingsState.ts:80`. They never travel by sync |
| `localWorkCapabilities` | No, decided | Permission for one device, `MobileAgentModePanel.tsx:117` |
| `agentMode` | Yes, decided | The app also locks it, `agent-mode.ts:210` |
| `workingDirectories` | No, decided | Local paths, `useAgentModeSettingsState.ts:158` |
| `story` (with `greetings`, `trackState`, and `scene` on lore entries) | Yes | The chat's own copy of the character's story data; no exclude list reaches inside it |
| `providerOptions` | No | No longer read and cleared on writes, `settings-schema.ts:243` |
| `sessionPromptContextSnapshot` | No, decided | Frozen prompt cache the app captures and reloads, `prompt-context-snapshot.ts:125` |

## Applying the other device's chat

`keepDeviceOnlyFields` in `content-fingerprint-device.ts` returns what to store. It changes excluded fields only, so the result has the fingerprint of the incoming chat. Neither input is modified. Call it after the incoming chat was fingerprinted successfully.

Every excluded field is listed as device-only or harmless to copy (`content-fingerprint-device-fields.ts`); a test fails for one that is in neither.

| Device-only field | Value kept from this device |
|---|---|
| `folderId`, row bookkeeping | From the same chat |
| `agentFullAccess`, `commandApprovalMode`, `localWorkCapabilities`, `workingDirectories` | From the same chat |
| Prompt snapshots | From the conversation that starts with the same message, on whichever thread it is |
| File `localPath`, `ragMode`, `sessionAttachment*`, `chatboxAIFileUUID`; link `chatboxAILinkUUID` | From the same message's attachment with the same name (link: URL) and content hash, only if exactly one on each side fits |

A chat new to this device gets none of these, and so does a `current` with another id. Without them the app's defaults apply: command approval `smart`, no local work capabilities, no working directories. A file with no stored blob cannot be matched, so it loses its `localPath` even on the device that attached it.

## Rules for integration

- **A device stores a blob's content hash the first time it sees the blob, and keeps using it.** A blob lost later is then not mistaken for an edit, and does not leave the chat impossible to fingerprint.
- Each side resolves its own keys. Equal keys do not prove equal content.
- Sync must refuse an incoming storage key that starts with `local:`. The file tool reads such a key from disk (`model-calls/toolsets/file.ts:81`), and the helper cannot remove it without changing the fingerprint. Not enforced anywhere yet.
- A paused tool call waiting for approval is content, so it travels, and could be approved on the other device. `pauseOnToolCallLimit` and `agentMode` travel too. Open for review before sync is switched on.

## Storage shapes

| Shape | Result |
|---|---|
| Android SQLite rows | Same as the input, tested through `SqlSessionRowStore` on Node's SQLite |
| Desktop IndexedDB rows | Same row types and decoder. Tested through the in-memory row store, **not** through IndexedDB |
| Legacy single record | Same, for the plain `content` form tested |
| After compaction | A summary is an extra message, so a compacted chat differs from an uncompacted one. Storage keeps the same result for it |
| v3 backup restore (from reading, not tested) | Keeps unknown fields. A paused or running tool call becomes `error`, which counts as a change |
| v1 (legacy) backup export and import (from reading) | **Can differ**: remote image parts move to `pictures` (`backup-export/session.ts:19`) |

Damaged chats with duplicate message ids are repaired before hashing, and which copy is renamed follows thread order, so switching threads could change their fingerprint. Not tested.

## Starter chats

`isUntouchedStarterChat` takes the app's starter list as an argument, every language together, because core does not import the renderer. A chat is untouched when its fingerprint equals that of a starter with the same id. `provider` and `modelId` are ignored when the starter names none, since opening it writes them. Everything else, including unpinning, counts as touched. So does an older installation whose stored starter differs from today's: the safe mistake, costing one duplicate.

## What was tested

- A table with every field of every schema: an included field changes the value, an excluded one does not, and a schema field missing from the table fails the test. Adding `feedback` to the exclude list made it fail.
- Keeping device-only fields: a hostile incoming chat with full access and local paths, thread switching, uncertain matches, unchanged inputs, equal fingerprints.
- Encoding rules, attachments, branch and thread switching through the real services, new empty branch, 20,000 nested branches, starter chats.
- Once, by hand and not committed (core tests must not depend on the renderer): all 21 entries of the app's starter lists are recognised.

Time for 5,000 messages of about 1 KB each, Node 22 on a cloud Linux machine, median of 12 runs: about 110 ms for English text, 70 ms for Chinese. Nothing was timed or run in Electron, a browser or an Android WebView; a phone will be slower, and the call blocks the thread.
