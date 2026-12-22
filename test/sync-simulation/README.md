# Sync simulation

A model of the rules in the [LAN sync design](../../docs/technical/lan-sync-design.md): one PC and two phones with random edits and failures. It uses no app code and invented data only. Plain Node, no dependencies.

```bash
node test/sync-simulation/run.cjs fixed
node test/sync-simulation/run.cjs broken
node test/sync-simulation/scenarios.cjs
```

| Command | Expected |
|---|---|
| `run.cjs fixed` | `failures={}` on every line, about a minute |
| `run.cjs broken` | Failures on every line except `keepClaim`, which only `scenarios.cjs` shows |
| `run.cjs spec` | Failures: the rules before the fixes |
| `run.cjs copies` | How many second copies ordinary use creates |

| File | Content |
|---|---|
| `versions.cjs` | The chosen rules |
| `designs.cjs` | The rejected designs, kept for comparison |
| `harness.cjs` | Random histories, failures and the checks |
