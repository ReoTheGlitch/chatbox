# LAN Sync Storage

> Last updated: 2026-12
>
> Status: the port, an in-memory store and its contract tests exist. IndexedDB (desktop and web) and SQLite (Android) implement it. The [app side](./lan-sync-app.md) uses it for the startup repair; no sync runs yet. Part of step 2 of the [design](./lan-sync-design.md).

The storage side of sync runs the plans made by the merge rules. Interface and exact semantics: `packages/chatbox-core/src/ports/session-sync-store.ts`.

## What is stored

All of it is separate from the chat rows. A normal save or delete touches none of it.

| Data | Content | Removed |
|---|---|---|
| Version record, one per chat | Heads, history, hash, merged; or a reset marker | Never |
| Record token | New on every record write; stands for "the record I planned from" | With the record |
| `checkedRevision` | Row revision at which the record's hash is known to describe the rows | Never |
| Recovery copies | Whole old chat (settings, threads, messages, forks), reason, time | Only on request |
| Journal | Chat ID and revision, one entry per chat | When cleared at that revision |

History and merged lists may hold 200,000 entries each. Real stores are to keep them as separate rows and write only the differences.

## The atomic rule

`apply` writes rows, revision, record, `checkedRevision`, recovery copy and journal entry together or not at all. It only runs if both the row revision and the record token are what the plan was made from; otherwise it throws a conflict and the caller plans again. The store never hashes content: the caller hashes the rows of a revision, so the revision check stands in for the hash. The store makes the recovery copy from its own rows, because Android rejects a single save above 480 KiB.

## Row states

| State | Meaning |
|---|---|
| present | The chat has rows |
| deleted | An explicit deletion marker exists |
| missing | No rows and no marker: unknown, not yet migrated, or damaged. **Never treat as a deletion** |

A stored record that fails validation is reported for that chat only, and can be replaced using its token.

## Which chats a sync has to read

`listChats()` returns one cheap entry per chat (revision, row state, record heads and hash, `checkedRevision`) without reading messages or histories.

- `checkedRevision != revision`: read the chat and hash it.
- `apply` sets it to the resulting revision. The caller passes the content hash after the write; if the record's hash differs from it, it is cleared instead. This happens when a clash plan adds to the record of a conflict copy that was edited since its last commit.
- A normal save or delete leaves it behind.
- If a newer revision has the same content (another branch selected, caches), `markChecked` advances only `checkedRevision`, under the same revision and token conditions as `apply`.
- Reset and corrupt records have none.
- A record hash made with another [fingerprint](./lan-sync-fingerprint.md) version prefix also needs a re-check. The caller decides this.

## Recovery and journal

A recovery copy is made only when the write asks for one. It survives deletion of the chat and can be written back with an ordinary replace.

Only a replace or delete by sync adds a journal entry. After a crash the application reads each listed chat, repairs the chat list and clears the entry.

## Backup import

Both real import paths must do this inside their own publish transaction:

1. If the chat is a conflict copy, remove its current heads from the parent's history.
2. Replace the chat's record with a reset record.
3. Keep existing rows as a recovery copy (reason `import-reset`).
4. Add no journal entry. Clear the chat's `checkedRevision`; the parent's stays.

Corrupt records do not make the import fail.

## IndexedDB

Code: `src/renderer/storage/session-row-idb-sync.ts`, reached as `IndexedDBSessionRowStore.sync`.

- Six stores are added to `chatbox-messages`: `syncRecords`, `syncHistory`, `syncMerged`, `syncRecovery` (summaries), `syncRecoveryContent` (whole chats) and `syncJournal`, plus an index on the revision heads. Existing databases are upgraded on the next open; chat rows are not changed.
- A replacement uses the normal staged publish, with the sync writes joined to its transaction.
- `listChats` makes four requests however many chats there are. Damage limited to history or merged IDs shows only when the chat is read.
- A backup import over rows that cannot be read still succeeds and keeps those rows as the recovery copy.

Tests on a simulated IndexedDB: the contract suite; an abort at every single write of replace, delete, keep and import; a sync write racing a normal save; a 9 MB chat; and an upgrade from the previous schema with data, then opening it with that schema again. Not tested: a real browser or Electron, a real older release opening the upgraded database, several tabs during the upgrade, a full disk, and how long the new index takes on a large database.

## SQLite

Code: `packages/chatbox-core/src/persistence/session-row-sync-sql.ts`, reached as `SQLiteSessionRowStore.sync`.

- Tables are added with `CREATE TABLE IF NOT EXISTS`: records, one row per history, merged and head ID, recovery copies (as rows), the journal, and two staging tables. Existing rows are not changed.
- Replacement rows and ID differences are staged first. The publishing batch starts with statements that fail if the revision or record token moved, and copies everything else inside the database, so it stays below the 480 KiB bridge limit.
- If the bridge reports an error after the commit went through, the new record token shows it and the save counts as done. If that check fails too, the outcome is unknown and the error is reported; the next sync reads the real state.
- Leftovers of a crash during staging are invisible and are removed at startup once they are a day old. This covers sync writes only.
- `listChats` is one query, not paged. As on IndexedDB, damage limited to history or merged IDs shows only when the chat is read.
- `replace` refuses rows with a broken selected path, on both databases. The in-memory store does not.
- `readRecovery` fails for a copy whose rows were already damaged when they were copied. The copy stays stored.

Tests use Node's SQLite and the Android storage class over a simulated bridge: the contract suite on both; an upgrade from the previous schema with data; a commit reported as failed; a chat over 1 MiB with 25,000 history entries, with every bridge call checked against the limit. Not tested: a real Android device or the real plugin, a process killed during a write, full storage, 200,000 history entries. The existing database salvage does not cover the sync tables.

## Tested and not tested

The contract suite (`ports/testing/session-sync-store-contract.ts`) runs against the in-memory store: failed publishes, stale revision or token, deletion states, recovery, journal, long history, chats over 1 MiB, unicode, import effects and `checkedRevision`. Deliberately broken stores made it fail.

At 200,000 history and merged entries, one record is 14 MB as JSON; on the build machine validation took about 160 ms and planning a clash about 430 ms.

Not tested: real devices, real kills or full storage. The requirements that listing reads no histories and runs no query per chat cannot be checked by the contract tests.
