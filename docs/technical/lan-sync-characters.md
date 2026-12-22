# Syncing Characters

> Last updated: 2026-12
>
> Status: done, tested with the real PC app (Linux build) and the Android emulator. See [Checked in the real apps](#checked-in-the-real-apps). Part of the [LAN sync design](./lan-sync-design.md). A "character" here is any entry of My Copilots, whether made by hand, added from the store or [imported from a card](./character-cards-and-lore.md).

## What the user gets

- Characters sync with the chats, in both directions, pictures and lorebook included.
- Changed on both devices: both are kept. The second one has the label "From phone".
- Deleted on one device: deleted on the other, unless it was changed there. Many deletions at once are asked about first.
- Before sync replaces or deletes a character, the old one is kept under "Earlier versions" and can be restored as a new character.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Rules | The same version records, clash plan, order of writes and deletion limits as chats. The host and client code is shared, not copied | Already tested with thousands of random histories |
| Order | Chats first, then characters, in one run. A failure inside the character part does not undo or stop the chat part | Chats matter most |
| What counts as a change | `name`, `prompt`, `description`, `avatar`, `backgroundImage`, `screenshots`, `picUrl`, `tags`, `sourceId`, `character`. Pictures by content | |
| Not a change, kept per device | `starred`, `usedCount`, `updatedAt`. `createdAt` travels but is not compared. A new character arrives without a star | A star must not cause a second copy |
| Fields this version does not know | Kept on the device that has them, never sent | |
| Missing without a deletion mark | Never a deletion. The device forgets what it knew of that character and takes it back from the other side | A lost or damaged list must not delete characters elsewhere |
| Deletion mark | Set by the normal "remove" only, after the list is saved | A crash in between brings the character back instead of losing it |
| Order of writes | Earlier version first, then the list, then the version record | A crash leaves the new content with an old record. The device then gives it a version of its own, which the rules join with the equal content on the other side |
| Copies are never moved forward | Unlike for chats. A phone that keeps editing its side of an old clash gets a second copy | After such a crash a version can claim to follow one it never saw, and moving a copy on that claim would drop text from the list |
| Damaged version records | Start over with reset records and no deletion marks | A second copy or a returning character is better than a wrong deletion |
| Earlier versions | Kept until the user deletes them. If one cannot be saved, the character is not changed | As for chats |
| Backup import | Every character's version is reset before the list is replaced | Otherwise an old backup looks like the newest edit |
| Memories a character has collected | Not synced, and a deletion that comes through sync leaves them on the device | They are not part of the definition, and losing them silently is worse than keeping them |
| Open editor | A character being edited is skipped, and saving is refused if sync changed it meanwhile | As for chats |
| Links to pictures (`url`) | Sent as text, never opened by sync | |
| Protocol | 4. Both apps have to be replaced together | |

## Storage

Not exported in backups and not written by an import: `copilot-sync` (version records and deletion marks) and `copilot-sync-recovery` (index of earlier versions) in the key-value storage, and one stored file per earlier version (`copilot-recovery:<id>`). The list itself stays where it was (`myCopilots`).

## Checked in the real apps

The PC app and the APK were both installed over the previous version and stayed paired.

| Case | Result |
| --- | --- |
| Character with icon, greetings and lorebook, from the PC and from the phone | Same on both. A chat started on the PC with the phone's character shows its picture and greeting |
| Edited on both | Two characters on both devices, the second one with "From phone". The star stayed on the PC only |
| Edited on the phone while its edit form was open on the PC | Skipped with "it is being edited". Saving the form then gave a clash with both texts kept |
| Deleted on the PC | Deleted on the phone, listed under "Earlier versions" there, shown in full, restored as a new character and synced back |
| Deleted on the phone, edited on the PC | The edit won and came back |
| Eight deleted on the PC at once | The phone asked first and listed them |
| Phone app killed after 6 of 8 characters had arrived | The next sync brought the other two, none twice |
| PC app killed just after the deletions were confirmed | Nothing was deleted, the phone said that the computer cannot be reached and asked again next time |
| Emulator and PC app killed by the system right after a restore | Nothing lost. The restored character synced afterwards |

After all of this the characters, chats, pictures and files were the same on both devices.

Not checked in the real apps, only in tests: a missing or damaged character list, a full disk, importing a backup, and very long lists. Not checked at all: a real phone, a real Windows PC. The Windows build was only started under Wine.

## Known limits

- The same card imported separately on two devices gives two characters, because each import has its own ID. Delete one.
- A second copy that disappears from a list without being deleted (damaged storage) is not made again. The other version is then only under "Earlier versions".
- If one entry of the list cannot be read, no character syncs until it is repaired. Chats still sync.
- Memories, stars and use counts stay on their device.
