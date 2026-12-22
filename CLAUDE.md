# Working rules for this fork

- **This repository is public.** Never commit private data: chats, backups, characters, personal details, API keys, `.env` files, signing keys, device names or addresses. Use invented data in tests and docs, and check the staged diff before each commit.
- **Document everything.** Every feature, decision and known limit goes in `docs/`, in the same commit as the change. Record what was tested and what was not.
- **Orchestrate.** The lead session plans, reviews, tests and integrates. Delegated agents on a smaller model tier write the code, each with a scoped task and its own files.

Current plan: [LAN sync and story agent study](docs/technical/lan-sync-and-story-agent-study.md) and [LAN sync design](docs/technical/lan-sync-design.md).
