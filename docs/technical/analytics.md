# Usage tracking

> Last updated: 2026-12

Google Analytics and Plausible were removed from every build (desktop, Android, web): the page script tags, the desktop main-process sender and its IPC channel, the platform tracking methods, and the measurement ID and API secret.

Two reports to Chatbox's own server were removed too:

- Copilot usage (`/api/system_copilots/record_usage`): the copilot ID and installation ID, sent when a copilot was used, a chat or thread was started with one, and on every message in such a chat.
- The "Upgrade to Pro" click record (`/api/user/behavior_events/record`): the license key and model ID. The click still opens the upgrade page. The server counted these clicks when deciding who is offered a free Pro trial, so a Lite license may no longer get that offer.

This does not make the app silent: it still sends requests to Chatbox's servers, listed below.

## What stays

- `trackingEvent` (`src/renderer/packages/event.ts`) and `trackEvent` (`src/renderer/utils/track.ts`) do nothing. Their call sites are untouched so upstream merges stay easy.
- `src/renderer/analytics/plausible.ts` keeps only value normalizers that some call sites still use. It sends nothing.
- The JK analytics functions were already empty stubs.

Error reports are not sent: see [error logging](./sentry-error-reporting.md).

## What the app still sends to Chatbox's servers

Found by reading the code. Every request also shows the server your IP address and the usual browser headers.

"API" means `api.chatboxai.app`, or a fallback: `api.chatbox.run`, `api.chatboxai.com`, `api.ai-chatbox.com`, `api.chatboxapp.xyz`, or another address the server has advertised. "All" means desktop, Android and web.

The **ID headers** are `CHATBOX-PLATFORM`, `CHATBOX-PLATFORM-TYPE`, `CHATBOX-VERSION`, `CHATBOX-OS` and `CHATBOX-CHANNEL` (operating system, app type, app version, build channel; Android reports its OS as Linux). They contain no installation ID.

### Without a Chatbox AI account and without pressing anything

| What | Host and path | Sends | When | Where | Code (`src/`) |
|---|---|---|---|---|---|
| Find a working server | API `/api/api_origins` | IP only | Startup, then every hour (5 minutes on a fallback), and after a failed request | All; desktop also from the main process | `shared/request/chatboxai_pool.ts` |
| Update check | API `/chatbox_need_update/{version}` | App version, OS, **installation ID** | Startup and every 2 hours, also in the background | Desktop, web | `renderer/hooks/useVersion.ts` |
| Remote configuration | API `/api/remote_config/setting_chatboxai_first` | ID headers | Startup | All | `renderer/routes/__root.tsx` |
| Pop-up message | API `/api/dialog_config` | **Installation ID**, language, version, ID headers | Startup and every 24 hours | All | `renderer/pages/RemoteDialogWindow.tsx` |
| Notification | API `/api/client_notifications/next` | Language, IDs of notifications already shown, ID headers | Once per start or page load | All | `renderer/pages/ClientNotificationWindow.tsx` |
| Chatbox AI model lists (also with no license) | API `/api/model_manifest`, `/api/chatbox_ai/model_list` | Language, ID headers, license key if there is one | Startup, when stale after an hour, and every time the window comes back to the front | All | `renderer/hooks/useChatboxAIModels.ts` |
| Featured copilot list | API `/api/system_copilots/list` | Language, page size and position | Opening the new chat screen (which includes most startups), and again on return to it when more than a minute old | All | `renderer/routes/index.tsx` |
| Built-in skill updates | API `/api/builtin_skills`, `/api/builtin_skills/{name}` | Skill names | Startup | Desktop | `main/skills/builtin-sync.ts` |
| Pictures of example chats and copilots | `static.chatboxai.app`, `download.chatboxai.app`, and addresses given by the copilot list | IP only | When such a chat or list is shown (the browser may cache them) | All | `renderer/packages/initial_data.ts` |

### After something you do, still without an account

| What | Host and path | Sends | When | Where | Code (`src/`) |
|---|---|---|---|---|---|
| **Read a web page for the model** | `cors-proxy.chatboxai.app/api/fetch-webpage` | **The page address**, ID headers | A chat has web search on, the search provider is Chatbox (the default), there is no license, and the model decides to open a link | All | `renderer/packages/model-calls/toolsets/web-search.ts` |
| **Network compatibility switch** of a model provider | `cors-proxy.chatboxai.app/proxy-api/completions` | **The whole request: chat text, your API key**, the provider's address, version | Every request to that provider while the switch is on | Web only (desktop and Android connect directly) | `renderer/utils/request.ts` |
| **Setup guide chat** (new users are taken to this screen) | API `/v1/guide/chat` | **What you typed there and the earlier messages, installation ID**, setup step, signed in or not | Sending a message in the guide | All | `renderer/routes/guide/-utils/guideApi.ts` |
| **Custom provider settings** | API `/api/provider_directory/match` | **The host name of your API address**, ID headers. IP addresses, `localhost`, `.local` and `.internal` are not sent; other home network names (for example ending `.lan`) are | Opening or editing that provider's settings | All | `renderer/components/settings/provider/directory/CustomProviderHostMatchHint.tsx` |
| Provider directory | API `/api/provider_directory`, `/{site}`; logos from `assets.chatboxai.app` | ID headers, site ID | Opening the directory | All | `renderer/packages/provider-directory/queries.ts` |
| Model lists of other providers | API `/api/model_manifest` | Provider ID, language, ID headers | Pressing "Fetch" in provider settings; opening image creator or default model settings with OpenAI, OpenRouter or Gemini set up | All | `renderer/packages/model-setting-utils/base-config.ts`, `renderer/packages/image-model-provider.ts` |
| Copilot page and search | API `/api/system_copilots/tags/{language}`, `/list` | Language, tag, **search text** | Opening or searching copilots | All | `renderer/hooks/useCopilots.ts` |
| Knowledge base page | API `/api/remote_config/knowledge_base_models` | ID headers | Opening the page | Desktop | `renderer/components/knowledge-base/KnowledgeBase.tsx` |
| Questions about large attachments | API `/api/session_rag/config` | ID headers, license key if there is one | Sending a message in a chat with an indexed attachment | Desktop | `renderer/packages/model-calls/toolsets/session-attachment-rag.ts` |
| Code preview | `artifact-preview.chatboxai.app/preview` | IP only for the page itself. **The previewed code is handed to that page**, which Chatbox controls; whether it uploads it is unknown | Pressing Preview on code in a chat | All | `renderer/components/Artifact.tsx` |

### Only with a Chatbox AI account or license, or a button that says it sends

Chat requests to Chatbox AI models (chat text and attachments), image generation, built-in web search, link and file parsing, the knowledge base on Chatbox AI models, sign-in, token refresh, profile and license checks (at startup once you have a license), and content reports. Built-in MCP servers (`mcp.chatboxai.app`) connect at startup only if you switched them on, with the license key if there is one. Message feedback sends the rating, reasons, comment, message and chat IDs and model when you press it, if you are signed in or have a license.

Token usage counts stay on the device. MCP servers you add yourself, and model providers, are not Chatbox's servers. Providers do receive `chatboxai.app` as the referring application name from some model types. The app also contacts other companies (for example `models.dev` for model details at startup); those are not listed here.

### What could not be determined

- What the servers log or keep, and what they link to the installation ID or IP address.
- What the code preview page does with the code.
- Which addresses the pop-up, notification and copilot lists point to for buttons and pictures.
- What the desktop or Android web view sends on its own.
- No network traffic was captured, so a request made by a library could be missing.

## Guard

`src/renderer/setup/no_tracking.test.ts` fails if a file under `src/` or `packages/` names one of the three tracking hosts or the copilot usage report, if anything but message feedback records a behaviour event, or if an app page loads a remote script. It replaces the earlier build-time script stripping for phones, so it only protects builds if the tests are run.

## Not tested

No build was run and no network traffic was captured after the removal. An upstream merge could add a different tracker that the test does not know.
