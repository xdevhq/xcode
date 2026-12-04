Github Tracked: false
Status: implemented
Github Issue: none

# Usage limits MCP tool (usage billing accounts, step 3)

## Goal

Agents in threads can read how much usage is left on an environment, or on a linked one, without the Usage page. The result covers every harness instance's own plan windows and every configured usage source (CLIProxyAPI hub, HTTP, command) with its accounts' windows, balances and spend against caps. An agent can check before expensive work or pick a harness with room left. Owner decision: the tool shows every source on the environment, not only the calling thread's harness.

## Scope

- In: one read-only MCP tool `xcode_usage_limits_read` offered to threads and linked environments; standard `environmentId` targeting; activity-log presentation and translated copy; Claude read-only allowlist; agent context budget; an mcp-tool-use eval case file; user docs.
- Out: outside MCP clients (they cannot read usage today; widening needs an owner decision); refreshing limits from the tool; a `source` filter; hub model routing lists; routing by `model.provider` (step 2); cross-environment pooling; web or mobile UI beyond the activity-log label.

## Acceptance criteria

- [x] AC-1: The tool returns `now`, one entry per enabled harness instance (`harnessInstanceId`, name, driver, plan label, status, `checkedAt`, windows, meters, `limitsFrom` from `usageLimitMappings`, `hubSourceIds` it routes through), and one entry per usage source (`sourceId`, kind, label, `checkedAt`, error, hub accounts and quota accounts with windows and meters).
- [x] AC-2: Windows carry `id`, `kind`, `label`, `leftPercent` (the UI's `remainingPercent`), `resetsAt`, `modelIds`, `providerIds`, and `resetSinceCheck: true` when `resetsAt` is before `now`. Meters carry `currency`; spend adds `remaining` (cap − used, at least 0); balance adds `low: true` at or below `warnBelow`. Spend meters are not repeated as windows.
- [x] AC-3: The result contains no account emails, workspace ids, credential fingerprints, hub auth-file account ids, quota account ids, models lists, URLs, tokens or management keys; error text is capped in length.
- [x] AC-4: A hub account that is the same login as a harness instance (same account key the Usage page uses to merge rows) carries `sameAccountAs: <harnessInstanceId>`, so the agent does not count it twice.
- [x] AC-5: A harness without its own limits appears with status `none` (and `limitsFrom` when mapped); one needing usage access, unsupported, or whose probe failed appears with that status; a source with an error shows the error and no accounts.
- [x] AC-6: Threads in any runtime mode and linked environments can call it; other outside MCP clients neither see nor can call it; `environmentId` naming a linked environment is answered there, and an older linked server without the tool returns its unknown-tool error.
- [x] AC-7: The activity log shows a translated summary and display name on web and mobile; `vp run i18n:check` passes.
- [x] AC-8: `agentContextBudget.json` matches the measured size; the mcp-tool-use runner offers the tool; a guard case (asked about remaining usage before a large delegation, calls the tool, does not read credential files or call provider APIs) and a control case (building a usage endpoint, does not call it) build with `--dry-run`.

## Decisions

- D1: Pure projection `usageLimitsDigest(harnesses, sources, mappings, now)` in `apps/server/src/usage/usageLimitsDigest.ts`; the handler reads `HarnessRegistry`, `UsageLimitSources` (provided once in `server.ts`, never again by the toolkit) and `ServerSettingsService`. No new service (`UsageLimitsReport` is already a contract name).
- D2: `sameAccountAs` reuses the Usage page's account key resolution via a new exported helper in `packages/shared/src/usageLimits.ts`, so agent and UI agree on which rows are one account.
- D3: Output enum-like fields (`kind`, `status`, `driver`) are plain strings so a newer linked peer's values still decode here.
- D4: Visibility: a new `McpSchema.EnabledWhen` predicate for thread callers and linked clients, and the handler refuses any other caller with `capability_denied`.
- D5: No refresh parameter; `now`, `checkedAt` and `resetSinceCheck` let the agent judge freshness.
- D6: Hub accounts are named by driver and plan with a 1-based `account` number; quota accounts by their label.

## Plan

- [x] P1: `packages/shared/src/usageLimits.ts`: export `hubAccountHarnesses(harnesses, sources)` built on the existing account key resolver; test.
- [x] P2: `apps/server/src/usage/usageLimitsDigest.ts` + test: projection for AC-1..AC-5 with a payload-size assertion.
- [x] P3: `apps/server/src/mcp/McpInvocationContext.ts`: `threadsAndLinkedCallers` predicate; `apps/server/src/mcp/toolkits/usage/{tools,handlers,handlers.test}.ts`: the tool (modelled on `xcode_environment_read`), Readonly/Idempotent/non-Destructive, handler refusal for other outside clients.
- [x] P4: `apps/server/src/mcp/McpHttpServer.ts` registers it in `layerTools`; `ClaudeAdapterV2.ts` allowlist plus the toolkit list in `ClaudeAdapterV2.test.ts`; `AgentContextBudget.test.ts` mocks; `agentContextBudget.json`.
- [x] P5: `packages/shared/src/xcodeMcpToolPresentation.ts`, `xcodeMcpToolPresentationCopy.ts`, `packages/client-runtime/src/xcodeToolSummary.ts`; `vp run i18n:generate` in `apps/web` and `apps/mobile`; translate every locale.
- [x] P6: `evals/mcp-tool-use/run.ts` adds the toolkit to `xcodeSourceTools`; `evals/mcp-tool-use/cases/usage-limits.ndjson` with a guard and a control case.
- [x] P7: `docs/user/usage.md`: agents in threads can read remaining usage; outside MCP clients cannot; usage access now also feeds agents.

## Validation

- [x] `agcap run t3code-ci -- env -u GIT_SSH_COMMAND vp test run apps/server/src/usage/usageLimitsDigest.test.ts apps/server/src/mcp/toolkits/usage/handlers.test.ts apps/server/src/harness/AgentContextBudget.test.ts apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.test.ts`
- [x] `agcap run t3code-ci -- vp test run packages/shared/src/usageLimits.test.ts packages/client-runtime/src/xcodeToolSummary.test.ts packages/shared/src/xcodeMcpToolPresentation.test.ts`
- [x] `agcap run t3code-ci -- vp run typecheck`
- [x] `vp run i18n:check`
- [x] `cd evals && pnpm mcp-tool-use --dry-run --case <usage case ids>` and `pnpm mcp-tool-use --context` (live samples need an API key and the owner's OK for cost)
- [x] `agcap run t3code-ci -- vp run check:changed`
- [x] Manual: dev server, a Claude Haiku thread asked how much usage is left calls the tool and answers from it; activity-log label in dark mode.

## Outcome

Built on `feat/usage-balance-spend-meters`, on top of step 1's uncommitted changes.

Adversarial plan review (fresh Opus reviewer, 18 findings, all addressed above): eval runner and Claude test toolkit lists; outside-client exposure (now excluded); reuse of account dedupe; model scope and currency fields; harness linkage (`hubSourceIds`, `limitsFrom`, quota `harnessInstanceId`); HTTP/command quota accounts and identity leaks; name clash with `UsageLimitsReport`; staleness (`now`, `resetSinceCheck`); error text cap; peer schema compatibility; `source` filter cut; hub `models` dropped; budget test mocks and single `UsageLimitSources` instance; presentation copy file; eval case kinds; docs; wrong example toolkit and percent rounding.

Risks: the tool list grows (CI wants the `agent-context-increase` label). Rollback: revert the toolkit registration.

Results (2026-12-04, self-checked, no independent validation yet):

- Server tests (digest, usage handlers, context budget, ClaudeAdapterV2): 553 passed. Shared and client-runtime tests: 116 passed.
- `check:changed`: format, lint, knip, graphql, typecheck (43 packages) and react compiler pass. Tests: 1619 passed, 1 failed: `serverSettings.test.ts > decodes legacy object-shaped textGenerationModelSelection.options`, which fails on main too.
- `i18n:check` passes; the three new strings are translated in all ten locales on web and mobile.
- Evals: `--dry-run` builds both usage cases with the tool listed. `--context` reports 108 tools. Live samples were not run (no API key here; cost needs the owner's OK).
- `mcpToolListJsonBytes` 109160 → 109572; the PR needs the `agent-context-increase` label.
- Manual (dev server, dark mode, Claude Haiku 5.5): asked how much usage was left before splitting work across subagents, the agent called `xcode_usage_limits_read` once. It answered from the digest with every harness and source: Claude and Codex windows, OpenRouter balance (flagged low), spend remaining and the $0 team cap, Venice units, and "no limits reported" for Replay. The activity log showed "checked remaining usage 1 time".

PR review (2026-12-04, fresh reviewer on PR #4, 3 important and 5 nits, all fixed in a follow-up commit):

- Claude monthly spend sends its window copy and `zeroSpendCap` again for clients without meters; new code drops a window that shares a spend meter's id.
- The digest no longer exposes hub hosts. Sources without a user label are "<Kind> source N" with `source-N` ids, a command's stderr is cut to its exit code, empty readings report `none`, and hub accounts are numbered per harness.
- Periodic spend on HTTP and command accounts shows as a window (bar, amount, reset time) on the Usage page and in thread details on web and mobile, as the docs promised.
- Command sources run without the server's `XCODEAPP_*`, `VITE_*` and `ELECTRON_RUN_AS_NODE` variables; a live-process test fails when they leak.
- The edit dialog compares parsed arguments, so a trailing newline no longer clears a saved token.

Second review of the fixes (fresh reviewer, no important findings, all minor ones fixed): thread details show the spend amount on periodic-spend rows; only periodic spend meters hide a same-id window; new clients read `zeroSpendCap` from servers that predate meters; tests now cover the `zeroSpendCap` carry and the dialog's same-address rule; docs name the stripped variables and say source-reported labels reach agents as written.
