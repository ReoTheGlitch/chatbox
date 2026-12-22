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
| Several branches | Not sent if its last message is in this chat but not on the active path. Sent if that message is in another thread or was deleted | A summary must not tell of a branch that did not happen. A new thread must keep the story so far |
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

A state that arrives after sync has taken the chat is an ordinary later edit.

Work Mode: scenes are sent like other lore. The state is not made there.
