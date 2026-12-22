# LAN Sync Design

> Last updated: 2026-12
>
> Status: being built. The merge rules, the content fingerprint, the storage on both platforms, the [sync engine](./lan-sync-engine.md), the [app side](./lan-sync-app.md), the [connection](./lan-sync-connection.md) and the [screens](./lan-sync-screens.md) are built and work together between the PC app and an Android emulator. So do [pictures and files](./lan-sync-attachments.md). [Characters](./lan-sync-characters.md) and [folders](./lan-sync-folders.md) sync too; folders were not yet run in the real apps. It replaces the "Proposed protocol" and "Security rules" of the [first study](./lan-sync-and-story-agent-study.md).

Goal, set by the owner: chats sync between the PC and phones on the home network, nothing is lost, and when the same chat changed on both devices, both versions are kept.

## What the user sees

| Situation | Result |
|---|---|
| Chat continued on one device | The other device gets it |
| Same chat continued on both | Both versions are kept, complete. The PC's stays under its name; the phone's appears next to it, marked as the phone's version |
| Chat deleted on one device, untouched on the other | Deleted on both, and recoverable for a while |
| Chat deleted on one device, continued on the other | The chat stays |
| Phone away for weeks, or Wi-Fi drops midway | Nothing breaks. The next sync carries on |
| A reply is being written | That chat waits for the next sync |

The phone syncs when the app opens, when it returns to the foreground, shortly after a reply, and on a button. Android suspends apps in the background, so it does not promise more. The PC app must be running.

## Why both versions become two chats

The app offers three places for a second version:

| Place | For | Against |
|---|---|---|
| Thread in the same chat | Closest to the original wish; searchable | All threads show in one transcript, so the shared part of the story would appear twice. Work Mode has no thread history. Message IDs must be unique within a chat, so every copied message needs a new one |
| Reply branch where they split | No duplicated text | Search ignores unselected branches (`SessionSearchService.ts`), text export leaves them out by default, and a branch is easily deleted as clutter. Cannot hold two texts of one edited message |
| **Second chat next to the first (chosen)** | Both versions are complete, easy to see, searchable, and can be continued separately in both modes | The chat list grows by one per clash |

The owner accepted "two threads or something similar". A later version could offer "add as a thread" on the second chat.

## Detecting a clash

Clocks and the app's own revision numbers cannot do this:

- Device clocks can be wrong. Joplin [lost edits silently](https://github.com/laurent22/joplin/issues/13531) partly because it used local clocks to detect conflicts.
- A chat's `revision` is a local counter. Two devices can reach the same number with different content, and renaming, pinning or switching threads also raises it.

Instead, each chat carries a small version history, like a project in Git:

- **Heads:** the ID of its current version (more than one ID when two devices hold the same content).
- **History:** the IDs of all versions it came from.
- **Hash:** a fingerprint of the content at the last sync.

Before syncing, a device compares the chat with the stored hash. If it differs, the chat gets a new random version ID. Then the two sides compare:

| Finding | Action |
|---|---|
| The other side's version is in my history | I am ahead. The other side takes mine |
| My version is in the other side's history | I am behind. I take theirs |
| Same version, or same content | Join the histories |
| Neither knows the other's | Clash. The PC keeps its version in the chat and stores the phone's as a new chat |

Only the PC resolves clashes. Nothing changes in the code that edits chats.

### Rules in detail

```text
record: content | deleted, heads{id}, hash, history{id}

commit (one atomic write; hash exactly what was read):
  if no record, or hash(content) != record.hash:
    id = first version ? H(chatId, content) : random
    history += heads; heads = {id}

compare(mine, theirs):
  l = mine.heads - theirs.history;  t = theirs.heads - mine.history
  only l                      -> nothing, I am ahead
  only t                      -> take theirs
  shared head or equal hash   -> heads = l + t, history = union
  otherwise                   -> clash

take (one atomic write):
  commit, compare again, old content to recovery, replace

clash, on the PC:
  delete against edit: the edit wins, no copy
  write 1: unless a copy already holds that content or head,
           continue the copy the phone went on with, or create
           id = chat + H(chatId, losing heads)
  write 2: commit and compare again; repeat write 1 if it clashes again
           keep the PC's content; history = both histories + losing heads

phone: apply new copies before the chat they came from
backup import into the app: forget heads and history, then write
```

The last rule matters: without it, importing an old backup would look like the newest edit and replace newer writing.

The hash must cover only what the user would miss: messages and their branches, threads, prompt, title and settings. Fields the app changes by itself (token counts, caches, selected branch, order) must be left out, or every sync would report false clashes. See the [content fingerprint](./lan-sync-fingerprint.md).

A conflict copy keeps the exact title. Renaming it would count as an edit and cause more copies, so the chat list shows a "from phone" label based on the copy's ID instead.

## Applying a change safely

| Rule | Reason, from the code |
|---|---|
| Write with `stageRows` and an expected revision | It publishes in one transaction, only if the chat is unchanged. Backup import replaces a chat without checking (`session-row-idb-import.ts`), so sync must not use it, although its record formats can be reused |
| Go through the app's per-chat write queue and lock | `stageRows` takes neither, so a normal save could collide with it |
| Skip chats that are generating, have queued messages, have an open message editor, or wait for a tool approval; check again under the lock | Streaming saves into the same message every two seconds. An open editor would save over synced text. An approval must be given on the device that asked |
| Copy the old version to the recovery list inside the database | Android rejects one save above 480 KiB (`SQLiteSessionRowStorage.ts`), which a long chat exceeds |
| Treat a chat as deleted only if its deletion marker exists | A chat that is merely missing may be damaged or not migrated yet |
| Reset the version history in both backup import paths | IndexedDB and SQLite import separately; missing one would let an old backup win |
| Refresh the open chat afterwards | An open chat does not notice direct writes to storage |
| Keep a journal of unfinished work and replay it at startup | The chat list entry is a separate write, so a crash between the two leaves a chat that is not listed |
| Keep the old version locally before any replace or delete | Last line of defence against our own mistakes |

Each planned write names the state it expects. Storage checks the chat's revision and version record inside the write; if either changed, the plan is dropped and made again.

History grows by one entry for each change that is synced and is never trimmed. A chat synced after every reply could pass 20,000 entries within a year, so the limit is 200,000. [Storage](./lan-sync-storage.md) keeps entries as separate rows, and only chats that differ send them.

## Attachments

1. The sender lists each file with its size and SHA-256.
2. The receiver fetches only missing files, in pieces of about 1 MiB, into temporary files, and resumes where it stopped.
3. After checking the hashes it publishes the files, then the chat. A chat never appears with missing files.

A device stores a file's hash when it first sees the file and keeps using it, so a file lost later is not mistaken for an edit.

File keys are not based on content, and some contain a path from the PC (`file-uniq-key.ts`). Equal keys do not prove equal files, and paths must be replaced before sending. Startup clean-up deletes unreferenced files after ten minutes, so files waiting for their chat need protection.

## The PC side

Desktop chats live in the window's own database (IndexedDB), which the Electron main process cannot read. The network listener runs in the main process and passes requests to the window. Closing the window destroys it, so while sync is on, closing should hide it. If the window is unavailable, the listener answers "try later".

## Security

- **Off by default.** The listener starts only when the owner turns sync on.
- **Pairing by QR code** carrying the PC's address, the fingerprint of its certificate and a one-time code. The phone receives its own token, which the PC can revoke.
- **HTTPS with a pinned certificate**, using native Android code. This replaces the AES-GCM idea in the first study: standard TLS is safer than a home-made scheme. A WebView cannot do it, because Android says [never to continue past a certificate error](https://developer.android.com/reference/android/webkit/WebViewClient).
- **Finding the PC on the network is only a hint.** Identity comes from the certificate. LocalSend ([advisory](https://github.com/localsend/localsend/security/advisories/GHSA-424h-5f6m-x63f)) and KDE Connect ([advisory](https://kde.org/info/security/advisory-20251128-1.txt)) both had impersonation flaws here.
- **Never synced:** the whole `settings` key (it holds providers, API keys, licence, MCP and proxy), login data, the installation ID, key pairs, drafts and caches.
- **Permissions stay on the device:** full access, command approval and local work capabilities are neither sent nor applied.
- **No file paths from another device.** A storage key starting with `local:` makes the app read that path from its own disk (`toolsets/file.ts`). The sender must turn it into a real attachment; the receiver rejects a chat that still has one.
- Sync logs hold counts and IDs, never text.

## Failures

| Failure | Protection |
|---|---|
| Wi-Fi drops or an app is killed | Staged transfer, journal, repeat the sync |
| Same request arrives twice | The second copy of a chat has an ID derived from the clash, so it cannot be created twice |
| App versions differ | Handshake compares protocol and storage format and refuses before writing |
| Phone reinstalled | An empty phone never means "delete everything". Only an explicit deletion record deletes |
| Old backup restored | Covered under clash detection above |
| Storage full | Check space first; publish the chat last; keep the old version |
| Many deletions at once | Ask before applying. Syncthing users [lost about 1,500 files](https://forum.syncthing.net/t/accepting-shared-folder-to-folder-which-has-been-shared-before-can-lead-to-data-loss/19869) by re-adding an old folder |

Deletion records are kept for good. They are tiny, and tools that expire them let deleted items return.

## Traps found in the app

- **The starter chats have the same IDs on every installation** (`initial_data.ts`). The first sync would see the phone's and the PC's "Just chat" as one chat edited twice. Untouched starter chats must be recognised and skipped.
- The same message ID can hold different text after an edit, a continue or a retry. Compare content, not IDs.
- Messages have no reliable change time: edits do not update `updatedAt`.
- Summarising a long chat moves messages under the summary, so the same chat can have a different internal shape on each device.
- Folders and copilots are stored outside chats. [Characters sync](./lan-sync-characters.md) as their own kind, [folders](./lan-sync-folders.md) in their own step after the chats.

## Network limits

- Android 17 adds a [local network permission](https://developer.android.com/privacy-and-security/local-network-permission) for apps targeting API 37. This app targets 35, so it is not affected yet.
- Windows asks about the firewall the first time. Cancelling [creates a block rule](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/rules), so the app must test the connection and explain.
- Guest Wi-Fi and "client isolation" on the router block all device-to-device traffic. No setting in the app can work around that.

## Build order

| Step | Result | Done when |
|---|---|---|
| 1 (done) | Version tracking and merge rules as a pure module | The simulation's scenarios pass as unit tests on the real code |
| 2 (done, not yet on a real device) | Safe apply, recovery list and journal on both storages | Killing the app at every step loses nothing |
| 3 (built, not yet on a phone) | Listener, pairing and pinned HTTPS | An unpaired device gets nothing |
| 4 (done, not yet on a phone) | Two-way sync of text, then attachments | PC and phone converge after interrupted transfers |
| 5 (built, not yet on a phone) | Clash copies, sync status, recovery screen | The table under "What the user sees" holds on real devices |
| 6 (characters and folders built) | Second phone, then folders | Same tests with three devices |

## What was tested

A simulation of one PC and two phones ([test/sync-simulation](../../test/sync-simulation/README.md)) runs random edits, deletions, lost and repeated messages, killed apps, restored backups, cloned phones and imports, then checks that nothing is lost and all devices agree.

| Design | Result |
|---|---|
| Remember the last common state per device (first study) | **Loses messages.** For example, a PC restored from an old backup makes the phone delete its newer messages |
| Record every edit as its own entry | No failures. Needs a hook in every place that edits a chat, and does not keep two complete versions |
| **Version history (chosen)** | Needed six fixes, then no failures in 4,390 random histories and about 241,000 actions |

Broken versions of the chosen design, such as a non-atomic replace or joining histories wrongly, are caught by the same checks. One fix, for importing over a conflict copy, is shown only by a hand-written scenario.

Expected second copies per 1,000 ordinary actions by one person, with 2% of replies lost and typing during 5% of syncs:

| Phone offline for | Copies |
|---|---|
| 0% of visits | about 12 |
| 10% | about 25 |
| 30% | about 50 |

These come from the model, not from real use. Syncing right when the app opens keeps them low. Attachments, streaming replies, real storage and more than two phones are not in the model.

The real code (`packages/chatbox-core/src/sync/version-record.ts` and `clash-plan.ts`) runs through the same simulation in the unit tests: 4,000 histories and about 220,000 actions without a failure in the long run, and a shorter one in the normal suite. `SYNC_SIM_SEEDS=1000` repeats the long run. Eleven deliberate mistakes, such as skipping the recovery copy or treating a clash as equal, each made tests fail.

None of the above was run on real devices or against the app's real storage. The code facts come from reading; the main ones were checked twice.

## Biggest unknowns

1. Whether applying a change can safely cover the open screen, the lock, queued messages and the chat list together.
2. Whether Android keeps files and chat rows consistent when the app is killed or storage runs out.
3. Speed with long chats and large attachments over the bridge between the web view and native code.
