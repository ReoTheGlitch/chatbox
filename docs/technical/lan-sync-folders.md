# Syncing Folders

> Last updated: 2026-12
>
> Status: being built. Part of the [LAN sync design](./lan-sync-design.md). The app calls folders "projects".

Folders sync with the chats: names, which chat is in which folder, and their order in the list.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Can a clash make copies? | No. The PC's value stays | Filing is not writing. Two folders after a rename help nobody |
| What is compared? | Each folder's name, and each chat's folder, one by one | Moving two different chats on two devices is no clash |
| Who changed it? | The phone keeps the values both sides had after its last sync with this PC. Only the phone changed: the phone's value. Otherwise the PC's | Several phones work: each has its own common state with the PC |
| First sync | All folders of both sides. A chat filed on one side only is filed on both; filed on both, the PC's folder | |
| Folder deleted | Only with a deletion mark set by the app's "delete". Missing without a mark is never a deletion. Its chats become unfiled, never deleted | A damaged list must not undo the filing on the other device |
| Deleted here, chat moved into it there | The folder stays | |
| Folders made for a character | Two folders with the same `copilotId` are one; the PC's ID stays | Both devices make such a folder by themselves |
| `workingDirectory` | Never sent, kept on its device. An incoming folder has none | It is a path on one computer |
| Archived, pinned, collapsed | As now. Collapsed stays per device | |
| A chat the other side does not have | Its filing is not sent and not forgotten | It may be skipped or a starter chat |
| Order of a sync | Chats, characters, folders | A folder needs its chats |
| Folder part fails | Chats and characters stay synced; the next sync repeats it | |
| Does it count as a change of the chat? | No, `folderId` stays out of the fingerprint | Moving a chat must never cause a second copy |
| Protocol | 5, together with [story memory](./story-memory.md) | |
