# Character Cards and Lorebooks

> Last updated: 2026-12
>
> Status: built and tested with the real PC app and an Android emulator, not yet on a phone. Steps 1 and 2 of the story features in the [study](./lan-sync-and-story-agent-study.md).

A character card (SillyTavern, Chub, RisuAI and others) becomes a copilot. A chat started with it opens with the character's greeting, and lore entries are added to a request when their keywords come up.

## Decisions

| Question | Decision | Why |
|---|---|---|
| Where does a card go? | A copilot, with a `character` part | Name, picture, prompt and "start a chat" already exist |
| Where does a chat's lore live? | A copy in the chat's settings (`settings.story`) | Copilots do not sync, chats do. The lore then works on both devices. Later changes to the character do not alter running stories, as with prompts today |
| Where does triggered lore go in the request? | Just before the latest user message | It changes every turn. In the system prompt it would break the provider's prompt cache for the whole chat |
| And entries that are always on? | The system prompt in Chat Mode; with the triggered ones in Work Mode, which builds its own system prompt | They do not change |
| Is lore saved in messages? | No, it is added to each request only | The transcript stays clean, and an edited entry applies at once |
| The greeting | A real first assistant message; the request puts a short user turn before it | `sequenceMessages` otherwise quotes it into the user's first message, as if the user wrote it |
| `{{char}}`, `{{user}}` | Replaced when the chat starts (prompt, greeting) and when lore is added | The copilot keeps the placeholders, so one card works with several names |
| Regular expression keys | Kept, but they only match when they are plain text | A bad pattern from a downloaded card can freeze the app |
| Pictures and links in cards | Only the card's own picture is used, up to 5 MB. Picture links in greetings become plain links on import, so importing a card and starting its chat loads nothing from the web. A model could still write a picture link in a reply, as in any chat | Privacy |

## Shapes

`packages/chatbox-core/src/story/types.ts`. `CopilotDetail.character` is a `CharacterProfile`, `SessionSettings.story` a `SessionStory`.

## Functions (`packages/chatbox-core/src/story/`)

```ts
// card-file.ts: PNG (tEXt `ccv3`, then `chara`), JSON, CHARX (`card.json` in a zip)
readCharacterCard(bytes: Uint8Array): ImportedCard // throws CardImportError
readLorebookFile(bytes: Uint8Array): ImportedLorebook // card book, V3 `lorebook_v3`, SillyTavern world file
interface ImportedCard {
  name: string; description?: string; tags: string[]
  prompt: string            // composed, placeholders kept
  character: CharacterProfile
  picture?: { bytes: Uint8Array; mediaType: string } // PNG without the card text; CHARX main icon
  notes: ImportNotes
}
interface ImportedLorebook { lorebook: Lorebook; notes: ImportNotes }
interface ImportNotes { regexEntries: number; ignoredDecorators: number; droppedEntries: number }
class CardImportError extends Error { code: 'not-a-card' | 'too-large' | 'damaged' | 'no-name' }

// macros.ts
applyMacros(text: string, names: { char: string; user?: string }): string

// lore.ts
selectLore(lorebook: Lorebook, recentTexts: readonly string[], countTokens: (text: string) => number): LoreSelection
interface LoreSelection { constant: LoreEntry[]; triggered: LoreEntry[]; overBudget: LoreEntry[] }

// apply.ts
applyStoryToMessages(messages: Message[], story: SessionStory, options: {
  countTokens: (text: string) => number
  constantLore: 'system' | 'inline' // Chat Mode | Work Mode
}): Message[]
createSessionStory(copilot: { name: string; character?: CharacterProfile }, userName?: string): SessionStory | undefined
```

## Rules for choosing lore

1. The latest `scanDepth` (default 4) user and assistant messages are searched. Matching ignores case and finds parts of words, unless the entry says otherwise.
2. An entry is used when it is enabled and is constant, or one key matches and, if there are secondary keys, one of those as well.
3. With `recursive`, the text of used entries is searched too, until nothing new is found, at most 20 times.
4. `tokenBudget` (default 2,000) is filled with whole entries: constant first, then higher `priority`, then lower `order`. An entry that does not fit is left out and smaller ones may still fit.
5. In the request, entries are sorted by `order`.

## Reading files

- Limits: file 64 MiB, card text 16 MiB, 5,000 entries (the rest is dropped and counted), 1,000,000 characters of lore. An archive entry that unpacks to more than it declares is refused.
- `description` is not filled from the card. `creatorNotes` is kept as written and may hold HTML or image links, so it must be shown as plain text only.
- Without a `system_prompt`, the prompt starts with one sentence that gives the model its role.
- SillyTavern sets `use_regex` on every entry it exports. For its entries only keys written `/pattern/flags` count as regular expressions.
- SillyTavern's NOT logic is not supported: such an entry loses its secondary keys, so it is used more often than there. AND ALL works as AND ANY.
- V3 decorators (`@@depth` and others) are removed and counted, not applied.
- Zip64 archives are not supported.

## In requests, storage and sync

- Lore is added in `agent-harness.ts`, and in `BasicGenerationPreparation.ts` for Work Mode on the phone, after tools are built. Stored messages, tools and web search see only the user's own words. A chat without a story sends exactly the same request as before.
- When a long run is compacted in the middle (`mid-run-compaction.ts`), the lore of the dropped user turn is carried over once. That code recognises the tags written by `apply.ts` (`<story_background>`, `<story_instructions>`); change both together.
- `buildContext` puts "Earlier messages are not included" before a chat that opens with an assistant message. It is removed for a greeting, which is recognised as an assistant message without a model.
- Lore is not part of the context size shown for a chat. It adds at most the token budget.
- A new thread keeps the story but has no greeting.
- Sync protocol 3: an older app would drop the story and send the loss back as an edit, so it is refused as incompatible. Copilots themselves are not synced.
- Copilots from the server never keep a `character`.

The whole chat record, lore included, is rewritten on every message write, about every 2 seconds while a reply streams. Measured with Node's SQLite on a cloud machine: 2 ms without a story, 126 ms with 2,000,000 English characters, 370 ms with as many Chinese ones. A phone is slower, so the limit is half of that. Storing lore separately would remove the cost.

Backups (v3 and v2) keep characters and stories. Global data in a backup is limited to 32 MiB, which about 30 copilots with the largest possible English lorebook would exceed, or 10 with Chinese ones. The oldest export format holds only messages, so no story.

## Screens

| Where | What |
|---|---|
| Copilots page | "Import character card": a preview with creator notes as plain text and what will not work, then "Save" or "Save and start chat". No file type filter, because Android's picker hides unusual extensions |
| Copilot editor | Greetings, final instructions and lorebook. Ordinary copilots have "Add greeting or lorebook". Closing with changes asks first. Prompts of characters may have 200,000 characters instead of 40,000 |
| New chat | The greeting with previous and next, and "Your name in the story", kept on this device only until a chat starts |
| Chat settings | "Story": name, final instructions, lorebook. Other chats have "Add lorebook" |
| Lorebook editor | Search, 50 entries per page, on and off, entry form, file import that adds or replaces. In a chat, "Used now" marks what the latest messages would bring up |

Code: `src/renderer/components/story/`, `src/renderer/routes/index.tsx`.

Known limits:

- Changing your name in a running chat affects lore and final instructions, not the prompt and greeting already written.
- Work Mode cuts a copilot's prompt at 40,000 characters.
- Choosing another greeting in a running chat is described in [story memory](./story-memory.md).
- The translations were written by an agent and not checked by native speakers.

## Tested with the real apps

Production PC app on Linux and the debug APK in an Android 14 emulator, with an invented card and a stand-in model server that records each request.

| Case | Result |
|---|---|
| Import a PNG card on the PC and on the phone | Preview is right, picture links in the card are not fetched |
| Start with the second greeting and a user name | Greeting reaches the model as the character's message, names filled in |
| A keyword comes up | Its entry is in the request, once; the always-on entry is in the system prompt |
| Entry edited on the PC | In the next request |
| New app installed over the old one, then synced | Chats and pairing kept; the story and its lore arrive on the phone |
| Reply on the phone | The request holds the lore edited on the PC |
| The same entry changed on both devices | Two chats on both devices, each with its own lore |

A chat whose settings are open is not synced until they are closed.

Not tested: real downloaded cards, a real model, a phone, Work Mode with a story in the real apps, large lorebooks on a phone.
