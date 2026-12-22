# LAN Sync and Story Agent Study

> Last updated: 2026-12
>
> Status: phase 1, the [Android app](./android-app.md), is built. Sync and the story features are still proposals: nothing described under "Proposed" exists in the code yet.

Two questions: how to sync chats between a PC and phones on the local network, and how to give the app useful agent abilities for roleplay (RP) and fiction writing.

## Summary

| Question | Answer |
|---|---|
| Sync | Desktop app is the hub. Phones run our own Capacitor build and keep a full local copy. A small custom HTTP protocol exchanges changed sessions, reusing the V3 backup format. |
| Agent abilities | Already present as Work Mode, on desktop and Capacitor. It is built for office and coding tasks and removes several things RP needs. Add story tools to Chat Mode instead. |
| First step | A phone build we can compile ourselves. The published phone app cannot be modified, so sync depends on this. |

## Part 1: LAN sync

### What the code gives us

- Every session has a revision that increases on each write. Deleting rows leaves a revision tombstone (`deleteRows` and `getRevision` in `src/renderer/storage/SessionRowStorage.ts`).
- Messages have stable IDs, a parent, a sibling order and `updatedAt` (`packages/chatbox-core/src/session/session-tree/types.ts`).
- V3 backup exports selected sessions with attachments and can omit credentials. Import replaces each session atomically (`packages/chatbox-core/src/backup-host/host.ts`).
- The desktop, web and Capacitor stores share one row interface, `SessionRowStorePort`.

### What is missing

- **No network listener for this.** The existing local servers serve OAuth callbacks and sandbox previews only.
- **No merge.** Import overwrites a session with the same ID, so if both devices changed it, one side would be lost.
- **No native phone project.** `android/`, `ios/` and the Capacitor config are excluded from the open repository. This fork now has its own `android/`.
- **Session data lives in the renderer.** An HTTP server in the Electron main process must reach it over IPC, so the desktop app has to be running.
- **Backup UI is blocking.** `rendererBackupService` shows a full-screen task. Sync should use the core import/export functions directly.

### Phone options

| Option | Works away from the PC | Agent mode | Cost |
|---|---|---|---|
| **A. Own Capacitor build (recommended)** | Yes | Yes, the mobile Work Mode | Native project to maintain |
| B. PC serves the web build to the phone browser | No, over plain HTTP | No, disabled on web | Small, but model calls can hit CORS |
| C. Manual V3 backup export and import | Yes | Depends on the app | None, works today, overwrites |

Option B was tested at phone size over `http://<LAN address>`: the UI loads, but the service worker, `crypto.subtle`, `crypto.randomUUID`, Web Locks and the Storage API are all missing, because browsers limit them to [secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts/features_restricted_to_secure_contexts). The repository uses Web Locks to coordinate session writes. IndexedDB is available but can be evicted.

On iPhone, free signing [expires after 7 days](https://developer.apple.com/support/compare-memberships/), and building needs a Mac. Android has neither limit.

### Proposed protocol

1. **Pair.** The PC shows a QR code with address, port, a one-time code and a key. The phone gets its own token, which the PC can revoke.
2. **Compare.** Each side lists `{sessionId, revision, deleted}`. For each peer, both store the pair of revisions seen at the last successful sync. Revisions are local counters, so they are never compared across devices.
3. **Transfer.**

| Changed since last sync | Action |
|---|---|
| Neither | Nothing |
| One side | Send that session, replace it on the other side, record both new revisions |
| Both | First version: keep both, saving the incoming one as a "conflict copy". Later: merge by message ID and keep differing replies as branches |
| Deleted on one, unchanged on the other | Delete |
| Deleted on one, changed on the other | Keep the changed one |

4. **Skip** sessions that are generating and retry them later.

First version: sessions and their attachments. Second: copilots, Soul, memories and folders. API keys and login data never sync by default.

### Security rules

- Listener is off by default, needs pairing, and refuses unauthenticated requests.
- Encrypt payloads with AES-GCM using the pairing key, with replay protection. Plain HTTP on Wi-Fi exposes chats.
- Send through [CapacitorHttp](https://capacitorjs.com/docs/apis/http) to avoid WebView mixed-content blocking. Android [blocks cleartext by default](https://developer.android.com/privacy-and-security/security-config), so the build needs an explicit opt-in.
- Sync logs hold counts and IDs, never message text.

### Open source considered

| Project | Licence | Decision |
|---|---|---|
| [bonjour-service](https://registry.npmjs.org/bonjour-service), [capacitor-zeroconf](https://registry.npmjs.org/capacitor-zeroconf) | MIT | Later, for finding the PC after its address changes |
| [@capacitor/barcode-scanner](https://registry.npmjs.org/@capacitor%2fbarcode-scanner) 2.x | MIT wrapper | Candidate for pairing; check its native scanner licences |
| [LocalSend protocol](https://github.com/localsend/protocol) | No licence file found | Idea only: certificate fingerprint pinning |
| [Yjs](https://github.com/yjs/yjs), [Automerge](https://github.com/automerge/automerge), [TinyBase](https://github.com/tinyplex/tinybase), [RxDB](https://rxdb.info/replication.html), [PouchDB](https://github.com/apache/pouchdb) | MIT or Apache-2.0 | No: each needs a second store or a new data model |
| [Syncthing](https://github.com/syncthing/syncthing-android) | MPL-2.0 | No: it syncs files, and copying live databases risks corruption |

## Part 2: Agent abilities for RP and writing

### What already exists

| Ability | Desktop | Capacitor | Web |
|---|---|---|---|
| Work Mode (tool loop, files, code) | Yes | Yes, sandboxed JavaScript | No |
| MCP servers | stdio and HTTP | HTTP | No |
| Installable skills | Yes | Four built-in only | No |
| Knowledge base | Yes | No | No |
| Memory tools in Chat Mode | Yes | Yes | Yes, not run |

The model must support agent tool use. Smaller local models may not.

### Why Work Mode does not fit RP

- System messages are dropped from the prompt (`agent-harness.ts`). A Copilot's prompt is kept inside the Soul section, but a prompt set only on the conversation is ignored.
- "Reply below", deleting branches and new threads are unavailable (`packages/chatbox-core/src/session/mode-policy.ts`).
- Soul and memories freeze when the conversation starts, so facts learned mid-story are not re-injected.
- Memory is a flat list: 100 entries, 1,000 characters each, 8,000 characters injected.

Chat Mode keeps the RP editing features but gets no MCP or skills (`tools-builder.ts` gates both on Work Mode). Story features therefore belong in Chat Mode. Until then, desktop Work Mode suits drafting in a folder of Markdown files, with the persona stored as a Copilot.

### Proposed order

1. **Character card import** (V2 and V3; PNG and JSON), mapped to Copilots.
2. **Lorebook.** Entries fire on keywords in recent messages, within a token budget. No extra model call, and it works with models that have no tool support.
3. **Scene summaries** saved as editable lorebook entries.
4. **Story state** (time, place, who is present, relationships, open threads), updated after each reply by a cheap model. Stored per message so branches stay correct.
5. **Outline tool** for long-form writing.
6. **Continuity checker and critic**, on demand and advisory only.
7. Optional: opt-in MCP for Chat Mode, for example an Obsidian vault.

Steps 1 and 2 cost only injected tokens. Step 4 adds about one call per turn after the reply. A director or critic before each reply would delay every turn. These costs are estimates, not measurements.

### Open source considered

| Project | Licence | Use |
|---|---|---|
| Card specs [V2](https://github.com/malfoyslastname/character-card-spec-v2), [V3](https://github.com/kwaroran/character-card-spec-v3/blob/main/SPEC_V3.md) | Not found | Implement the format |
| [@risuai/ccardlib](https://github.com/kwaroran/ccardlib) | MIT | Card validation and conversion |
| [RisuAI](https://github.com/kwaroran/Risuai) | GPL-3.0 | Code can be reused with attribution |
| [SillyTavern](https://github.com/SillyTavern/SillyTavern) | AGPL-3.0 | Follow its documented [World Info behaviour](https://docs.sillytavern.app/usage/core-concepts/worldinfo/); do not copy code |
| [MCPVault](https://github.com/bitbonsai/mcpvault) | MIT | Obsidian notes over MCP |
| [AI SDK subagents](https://ai-sdk.dev/v7/docs/agents/subagents) | Already a dependency | Critic and checker. Subagent tools cannot use approval flows |

This project is GPLv3. [GPLv3 section 13](https://www.gnu.org/licenses/gpl-3.0.en.html) permits combining with AGPL code, but adds network source-offer duties, which matter for an app that listens on a network.

### Evidence

These papers test story generation, not interactive RP.

- [Re3](https://arxiv.org/abs/2210.06774) and [DOC](https://arxiv.org/abs/2212.10077): planning and detailed outlines improved human-rated plot coherence.
- [StoryWriter](https://arxiv.org/html/2506.16445): removing event outlines cut its score from 4.3 to 2.5.
- [Plot-hole detection](https://arxiv.org/html/2504.11900v3): best accuracy 0.61 on long stories against a 0.51 baseline, so a checker should only advise.

## Privacy

- The fork is public. Never commit chats, backups, characters, API keys, `.env` files, signing keys or addresses. Test data must be invented.
- The app ships Google Analytics, Plausible and Sentry code. This fork's phone builds strip it; the desktop build still has it.

## What was tested

| Check | Result |
|---|---|
| Web production build | Passed |
| Capacitor web bundle (`CHATBOX_BUILD_TARGET=mobile_app`) | Passed |
| `cap add android` in a scratch folder | Passed, 13 plugins found |
| Debug APK compile | Passed, 39 MB; not installed or run on a device |
| Backup V3, host and import tests | 223 passed, 1 skipped |
| Web build at phone size over LAN HTTP | Loads; browser limits listed above |
| `pnpm run check:docs` | Already failed before this study: the open repository omits files it expects |

Not tested: any physical phone, model calls from a phone, iOS, and sync itself.

Six native plugins the UI calls have no source in this repository: `AppIcon`, `SystemSpeech`, `DocumentSaver`, `BackgroundStream`, `ChatboxWebView` and `MobileSystemTools`. The [Android app](./android-app.md#native-plugins) now provides the two that Android needs, `DocumentSaver` and `SystemSpeech`.

## Delivery plan

| Phase | Result | Done when |
|---|---|---|
| 1 | Android build | Installs on a phone, chats, survives restart |
| 2 | Pairing and one-way pull | Phone receives PC sessions with attachments |
| 3 | Two-way sync, deletions, conflict copies | Tests cover every row of the protocol table; no message lost after an interrupted transfer |
| 4 | Card import and lorebook | Imported card and its lore affect a chat on both devices |
| 5 | Summaries and story state | State stays correct when switching branches |

Phase 4 does not depend on phases 1 to 3 and can run in parallel.

## Decisions

| Date | Decision | Reason |
|---|---|---|
| 2026-12-22 | Recommend a custom protocol over a sync engine | Single user, stable IDs, revisions and atomic import already exist |
| 2026-12-22 | Recommend keeping conflict copies in the first version | Simplest rule that cannot lose writing |
| 2026-12-22 | Recommend story features in Chat Mode | Work Mode removes RP controls |

Related: [session management](./session-management.md), [backup boundaries](./data-backup.md), [mobile Work Mode](./mobile-work-mode.md), [chat and work modes](./chat-work-mode-split.md).
