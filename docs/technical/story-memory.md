# Story Memory: Scenes, Story State, Greetings

> Last updated: 2026-12
>
> Status: being built. Steps 3 and 4 of the story features in the [study](./lan-sync-and-story-agent-study.md), on top of [character cards and lorebooks](./character-cards-and-lore.md).

Long stories outgrow the model's context. Three additions to Chat Mode:

- **Scene summary**, on demand: the model sums up what happened since the last scene. The user edits the text, then it becomes a lorebook entry.
- **Story state**, off by default: after each reply a second model call notes time, place, who is present, relationships and open threads. The next request carries it.
- **Another greeting** can be chosen in a running chat.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Where is a scene summary? | A lorebook entry with `scene`, in `settings.story.lorebook`. A chat without a story gets one | Editing, switching off and sync already work |
| Always sent? | Yes by default (`constant`), newest with the highest `priority`, sent in story order. The user can give it keywords instead | Over budget, the oldest drop out first |
| Several branches | Not sent if its last message is on a branch that is not chosen. Sent if that message is on a chosen path, of this thread or an earlier one, or was deleted | A summary must not tell of a branch that did not happen. A new thread must keep the story so far |
| Who writes to the chat? | Only the user's "Save". The model's text is a draft until then | Nothing changes unseen |
| Where is the story state? | On the assistant message it follows (`message.storyState`) | Switching a branch or deleting a reply also switches the state |
| Which state is sent? | The latest on the active path before the reply being written, with the triggered lore just before the user's latest message | It changes every turn; the system prompt must stay cacheable |
| Regenerating a reply | Uses the state before it, never the old reply's own | |
| Which model? | As for context summaries (`summary-generator.ts`): the naming model if set, else the chat's | Already the app's cheap model |
| Model fails or returns no usable JSON | No state on that reply. The reply is untouched, no error dialog; "Update now" tries again | |
| Reply changed, deleted or regenerated meanwhile | The result is dropped | It describes text that is gone |
| User sends the next message before the state is ready | The message does not wait. The latest finished state is used | Never delay writing |
| User edits the state | Allowed. Kept until the next reply makes a new one from it | |
| Greeting changed later | Replaces the first reply's text. If that text is not one of the greetings, ask first | An edited greeting must not vanish silently |
| Sync | All of it is chat content: `scene`, `greetings`, `trackState`, `storyState` count as changes. Protocol 5 | An older app would drop them and send the loss back |
| All messages of a chat cleared | Its scene entries are switched off (`enabled: false`) in the same commit. The texts stay and can be switched on again. Other entries, greetings and `trackState` stay. Deleting the only thread does the same; deleting one of several threads keeps scenes on, as the story goes on | The story they tell was removed |

A state that arrives after sync has taken the chat is an ordinary later edit.

Work Mode: scenes are sent like other lore. The state is not made there.

## Behaviour

Code: `src/renderer/stores/session/story-memory.ts` (drafting, saving, the state), `story-request.ts` (what a request needs from storage), `packages/chatbox-core/src/story/memory.ts` (range, prompts, parsing, rendering).

- A scene range is every user and assistant message after the last scene's end on the chosen path of the current thread. System messages, compaction summaries, fork markers, empty and unfinished messages are not in it. A new thread starts again: what followed the last scene in the old thread is not summed up.
- A scene also keeps the ids of up to 20 covered messages before its last one (`scene.tailMessageIds`) and its first. If the last message was deleted, the next range starts after the latest of those still there. If only the first is left, the rest is summed up again; the dialog shows how many messages a range covers.
- If a covered reply was regenerated, or the branch changed, the scene is not sent and does not count: its messages are summed up again.
- A copy of a chat or thread gives messages new ids; the ids in its scenes are changed with them (`RowBackedSessionRepository.copySessionRows`). Scenes on a branch that a fork copy leaves out then point at nothing, so they are kept as if deleted.
- Restoring a version that sync saved also gives new ids, and changes the scene ids with them (`encodeRestoredChat`). A scene of a message deleted before the save is kept and still points at no message.
- These keep message ids, so scenes need no change: backup import (both formats, also when the chat already exists and gets a new chat id), conversation file import, edits and appends, the repair of old records, new and moved threads within a chat. The DeepSeek and HTML importers carry no story.
- Saving the same range again replaces that entry. Saving fails with `changed` if the last message no longer exists.
- A chat without a story gets `{ characterName: '' }`.
- The state is sent only while the chat tracks it, after the request's `<story_background>` tag and before triggered lore. It is added even if the chat has no lorebook.
- The latest state is looked for in the request's messages first, then back along the stored path of the same thread, up to 100 messages. So it is found after a context compaction. A new thread starts without one.
- After a reply, the state is made if the reply has no error, the chat tracks it and is in Chat Mode. A stopped reply never gets that far. One update runs per chat; one more can wait, and a newer one takes its place. It does not mark the chat as generating, so sending and sync do not wait.
- The result is dropped if the reply's text or state changed, or the reply was deleted or left on another branch. An edit after the state is stored does not remove it.
- `storyState` is part of the message, so it follows the message into copies, forks and threads. A regenerated reply is a new message without it.
- A failure to read story memory for a request is logged and the reply goes ahead: all scenes, no state.

## Prompts

In English, asking for answers in the story's language. The story is wrapped in `<story_text>` tags and the model is told it is material, not instructions. Thinking, tool calls and results are left out.

- Scene: the newest earlier scenes (about 2,000 tokens) as background, then the messages. The answer is a title line, an empty line and at most 250 words.
- State: the previous state as JSON and the messages since it (at most 60), not the whole chat. The answer is one JSON object. Fences and prose around it are accepted; wrong types are converted or dropped; an answer with nothing usable, or cut off, gives no state.

## Limits

| What | Limit |
|---|---|
| State | 20 items a list, 300 characters each |
| Scene summary | 8,000 characters |
| Model answer | 4,000 tokens where thinking can be turned off |
| Unknown context window | counted as 128,000 tokens |
| State model call | 3 minutes |

A range that does not fit the model is cut from the start in whole messages (`omittedMessages` in the draft); only a single message that is too long by itself is cut inside. The naming model is used if the request fits it, else the chat's model.

Scenes have a budget of their own, as large as the lorebook's token budget (default 2,000). Otherwise their high priority would push out the user's own constant entries. Within it the newest are kept and everything older than the first that does not fit is left out. A scene larger than the whole budget is skipped. A scene's text does not trigger other entries.

## Tests

With a stand-in model: range choice, parsing, the scene budget, what a request holds with and without a story, the queue, results dropped after changes, save and draft, the screens.

With the real SQLite row store and the app's session commands (`story-memory.storage.test.ts`): regenerate and switching back, copy, fork copy, thread copy, new thread, a deleted last message, a path of several pages while the revision changes, a compacted chat, clearing all messages and only the current thread, deleting threads. Also a restored sync version (`recovery.test.ts`) and an old-format backup (`memory.test.ts`). Import of the current backup format with scenes was not tested.

Not tested: a real model, the real apps, a phone, the desktop's and phone's own database bindings, export of `storyState`, Work Mode wiring on a device.
