Github Tracked: false
Status: completed
Github Issue: none

# Usage billing accounts, step 1: balance and spend meters, HTTP v2, command sources

## Goal

Usage accounts can report prepaid **balance** and **spend-against-cap** meters next to percent windows. HTTP usage sources accept a `version: 2` response carrying them plus an optional per-account `service`, and a new `command` source kind runs a program on the server and reads the same JSON from stdout. Claude extra usage becomes a spend meter and `zeroSpendCap` goes away. This lets services without a quota endpoint (OpenRouter, Venice, OpenCode Go) be connected and leaves room for step 2 (routing a thread's `model.provider` to its billing account) and step 3 (a remaining-usage MCP tool).

## Scope

- In: meter contract (balance, spend); HTTP v2 response; `command` source kind (executable + args, no shell, 10 s timeout, 1 MiB output cap, optional token via env); Claude extra usage as a spend meter; display in Usage → Limits and the bound thread details Usage card on web and mobile; web settings add/edit/remove for HTTP and command sources; user docs and translations.
- Out: step 2 routing (`usageLimitMappings`, `findThreadLimitAccount` selection); remaining-usage MCP tool; built-in OpenRouter/Venice readers; low-balance notifications; mobile home-screen widget changes; currency summing or conversion; a mobile usage-source editor (none exists today).

## Acceptance criteria

- [x] AC-1: An HTTP source returning `version: 2` with a balance meter (amount, currency or unit, optional warn-below) shows that account in Usage → Limits on web and mobile with the amount formatted, no percent bar and no reset time.
- [x] AC-2: A balance at or below its warn-below level shows a visible low-balance state. No notification is sent.
- [x] AC-3: A spend meter (used, cap, currency) shows "used of cap". A cap of 0 shows as a $0 cap, not 0%.
- [x] AC-4: Claude extra usage with a monthly limit reports a spend meter from used credits and the cap; `zeroSpendCap` no longer exists in the contract; the Usage tab and pooled monthly view still show Claude's monthly extra-usage state, including a $0 cap.
- [x] AC-5: v2 windows behave exactly like v1 windows (same schema as `ServerHarnessUsageWindow`, including `modelIds`/`providerIds`, through the same quota code path).
- [x] AC-6: An existing v1 source shows the same accounts and windows as before.
- [x] AC-7: A v2 account may include `service`; it is stored and exposed on the account but changes nothing about which account a thread shows. A v2 account without `service` behaves the same.
- [x] AC-8: A v2 or command account bound with `harnessInstanceId` shows its balance and spend meters in that harness instance's thread details Usage card on web and mobile.
- [x] AC-9: A `command` source whose program exits 0 and prints a valid v2 response shows its accounts like an HTTP source and refreshes on the source refresh interval.
- [x] AC-10: Each command failure — non-zero exit (with a short stderr tail), timeout, output too large, invalid JSON — shows the source with an error message, and no other source is affected.
- [x] AC-11: Creating, editing or removing a command source requires `harnesses:manage`; a client without it gets the existing authorization error; the settings UI hides the controls via the existing read-only gating.
- [x] AC-12: A v2 response with an unknown meter type or an invalid amount drops only that meter or account; the rest still shows.
- [x] AC-13: A client that does not advertise the new capability still loads settings and server config and simply does not see command sources or new meters.
- [x] AC-14: `docs/user/usage.md` documents the v2 format and the command source (including that `harnesses:manage` clients can run programs on the server); new UI copy is translated and `vp run i18n:check` passes.

## Decisions

- D1: Meters are a new `meters` array (`ForwardCompatibleArray(Union([Balance, Spend]))`, tag `type`) on `ServerHarnessUsageLimits` and `HttpQuotaAccount`; `windows` is unchanged so old clients keep decoding. Balance `{type:"balance", id, label, amount, currency, warnBelow?}`; spend `{type:"spend", id, label, used ≥0, cap ≥0, currency, period?, resetsAt?}`.
- D2: `HttpQuotaResponse = Union([V1, V2])`; V1 unchanged. V2 accounts `{id, label, service?, harnessInstanceId?, windows (full window schema), meters}` in forward-compatible arrays. Both normalize into snapshot `quotaAccounts`.
- D3: `UsageLimitSourceConfig` stays a struct (secret mapping depends on struct fields): `kind` adds `"command"`, `url` becomes optional, add `command?` and `args` (default `[]`), with a check requiring `url` for cliproxy/http and `command` for command. A set `managementKey` is passed to the program as `XCODE_USAGE_SOURCE_TOKEN`.
- D4: Commands run through the existing `ProcessRunner` (10 s, 1 MiB, `outputMode: "error"`, inherited env). Failures map to plain `snapshot.error` strings per failure type.
- D5: New client capability `commandUsageLimitSources`; settings redaction drops `command` sources without it. Snapshots are not filtered (old clients drop the unknown kind via `ForwardCompatibleArray`).
- D6: Shared `usageWindows(limits)` projects spend meters with a `period` and `cap > 0` into percent windows so pools, exhaustion and the widget behave as before; `cap === 0` renders a "$0 cap" pool cell from the meter.
- D7: Both `limitsNotice` copies count meters, so balance-only accounts are not "No limits reported".
- D8: `formatUsageAmount(amount, unit, locale)`: 3-letter uppercase codes use `Intl.NumberFormat` currency (fallback on error); other units show as "<number> <unit>".
- D9: `service` is carried to the snapshot and read by no selection code in step 1.
- D10: Web edit reuses the add dialog with an `existing` source; untouched secret fields send back the existing reference.

## Plan

- [x] P1: `packages/contracts` (`harnessUsageLimits.ts`, `settings.ts`, `environment.ts`): meter schemas, v2 response, config change and check, snapshot `kind` adds `command`, new capability, remove `zeroSpendCap`; tests for v1/v2 decoding, item-level drops, config check, and `harnesses:manage` on command patches.
- [x] P2: `apps/server/src/usage/UsageLimitSources.ts` (HTTP): decode v1|v2, normalize `service`/`meters` into `quotaAccounts`, `sourceLabel` without url; tests.
- [x] P3: `apps/server/src/usage/UsageLimitSources.ts` (command): `command` branch via `ProcessRunner`, provide the layer; tests for success+refresh, non-zero exit, timeout, oversize, invalid JSON, missing executable, and isolation from a healthy HTTP source.
- [x] P4: `apps/server/src/harness/claudeUsageLimits.ts`, `apps/server/src/usage/cliproxyApi.ts`: emit the `monthly_spend` spend meter (from `spend` minor units or `extra_usage` cents), drop `zeroSpendCap` and the monthly percent window (keep the utilization-only fallback window); update tests.
- [x] P5: `packages/harness-core/src/server/usageLimits.ts` carries `previous.meters`; `apps/server/src/serverSettings.ts` + `ws.ts` read the capability and drop command sources without it; tests.
- [x] P6: `packages/shared` (`usageLimits.ts`, `usageLimitsCopy.ts`, `usageFormat.ts`): `usageWindows()` everywhere `limits.windows` is read, meter-aware `limitsNotice`, `zeroCapSpend`, `balanceIsLow`, meter copy, `formatUsageAmount`, key quota sources on `quotaAccounts` not `kind === "http"`; tests.
- [x] P7: Move `resolveThreadHttpQuotas` from web to `packages/shared/src/usageLimits.ts`, returning windows and meters per bound account; move its test.
- [x] P8: Web Usage → Limits (`UsageLimitsPooled.tsx`, `UsageLimits.tsx`): render balance/spend in quota rows, low state, "used of cap", $0 cap cell from the meter, empty-state counts meters; browser test.
- [x] P9: Web thread card (`ThreadDetailsUsage.logic.ts`, `ThreadDetailsUsageSection.tsx`): bound meters, meter-aware account filter; logic test.
- [x] P10: Mobile Usage → Limits (`apps/mobile/src/features/usage/UsageLimitsPooled.tsx`, `UsageLimitsSection.tsx`): meters in quota rows and the $0 cap pool cell.
- [x] P11: Mobile thread card (`ThreadLiveDetailsSettingsSections.tsx`): bound quota windows and meters via the shared resolver; logic test.
- [x] P12: `packages/client-runtime/src/connection/compatibility.ts` advertises the capability; update its tests; `serverSettings.test.ts` decodes new payloads with pre-change schemas.
- [x] P13: Web settings (`UsageHarnessSettings.tsx`, `AddUsageLimitSourceDialog.tsx`, `.logic.ts`): Add command source, Edit per row, command form (executable, args one per line, optional token, label); logic and browser tests including read-only.
- [x] P14: `docs/user/usage.md` (v2 format, command source, security note), `docs/internals/03_harnesses.md:40`, translations via `vp run i18n:generate`.

## Validation

- [x] `agcap run t3code-ci -- vp test run packages/contracts/src/harnessUsageLimits.test.ts packages/contracts/src/settings.test.ts`
- [x] `agcap run t3code-ci -- env -u GIT_SSH_COMMAND vp test run apps/server/src/usage/UsageLimitSources.test.ts apps/server/src/harness/claudeUsageLimits.test.ts apps/server/src/usage/cliproxyApi.test.ts apps/server/src/serverSettings.test.ts`
- [x] `agcap run t3code-ci -- vp test run packages/harness-core/src/server/usageLimits.test.ts packages/shared/src/usageLimits.test.ts packages/client-runtime/src/connection/compatibility.test.ts packages/client-runtime/src/connection/resolver.test.ts`
- [x] `agcap run t3code-ci -- vp test run apps/web/src/components/chat/ThreadDetailsUsage.logic.test.ts apps/web/src/components/settings/AddUsageLimitSourceDialog.logic.test.ts apps/web/src/components/settings/AddUsageLimitSourceDialog.browser.test.tsx apps/web/src/components/usage/UsageLimitsPooled.browser.test.tsx`
- [x] `agcap run t3code-ci -- vp test run <mobile thread details logic test> apps/mobile/src/widgets/subscriptionUsageSnapshot.test.ts`
- [x] `agcap run t3code-ci -- vp run typecheck`
- [x] `vp run i18n:check`
- [ ] `agcap run t3code-ci -- vp run check:changed`
- [ ] Manual dark-mode pass: web (`test-xcode-app`) with a fixture command source showing balance, low balance and spend in Usage → Limits, Settings add/edit/remove, and a bound thread card; mobile (`test-xcode-mobile`) Usage tab and thread card.

## Outcome

Implementation complete on branch `feat/usage-balance-spend-meters`; not committed.

Changed: contracts (`harnessUsageLimits.ts`, `settings.ts`, `environment.ts`, new `harnessUsageLimits.test.ts`); server (`UsageLimitSources.ts`, `claudeUsageLimits.ts`, `cliproxyApi.ts`, `serverSettings.ts`, `ws.ts`); `harness-core` usage merge; shared (`usageLimits.ts`, `usageLimitsCopy.ts`, `usageFormat.ts`); client-runtime capability; web (`UsageLimitsPooled.tsx`, new `UsageMeterRow.tsx`, `ThreadDetailsUsage*`, `ComposerUsageLimits.tsx`, `AddUsageLimitSourceDialog*`, `UsageHarnessSettings.tsx`, `SecretsSettings.logic.ts`); mobile (`UsageLimitsPooled.tsx`, `UsageLimitsSection.tsx`, new `UsageMeterRow.tsx`, `ThreadLiveDetailsSettingsSections.tsx`); docs (`docs/user/usage.md`, `docs/user/README.md`, `docs/internals/03_harnesses.md`); web and mobile translation catalogs (all 10 locales translated).

Command results during implementation:

- Contract tests: 2 files, all pass. Server usage, Claude, cliproxy and harness-core tests: pass (19 tests in `UsageLimitSources.test.ts`, including a live no-shell run).
- Shared, client-runtime, web logic and browser tests in the Validation list: pass. Mobile `subscriptionUsageSnapshot.test.ts` + `threadLiveDetails.logic.test.ts`: 24 pass.
- Workspace typecheck: 0 errors. `vp run i18n:check`: catalogs match.
- `vp run check:changed`: format, lint, knip, graphql, typecheck, react compiler pass; test fails only on `serverSettings.test.ts > decodes legacy object-shaped textGenerationModelSelection.options`, which also fails on clean `main` (checked with the change stashed).

Deviations:

- `args` is optional on the config (not defaulted to `[]`) so hub and HTTP entries persist unchanged.
- Claude's `spend` budget with a 0 limit and no enabled `extra_usage` still reports nothing, as before; only `extra_usage.monthly_limit: 0` becomes a $0-cap meter.
- Mobile thread card logic lives in the component, so its quota rows are covered through the shared `resolveThreadQuotas` tests, not a mobile logic test. The plan's `<mobile thread details logic test>` placeholder ran as `apps/mobile/src/features/threads/threadLiveDetails.logic.test.ts`.
- Dialog browser tests submit with Enter: a base-ui inert overlay intercepts pointer clicks in the isolated dialog render (the existing test does the same).
- The server hub-reset check (`hubPoolResetAt`) also uses the spend projection, for parity with exhaustion.
- Editing keeps a saved key when the field is left empty; there is no separate "clear key" control.

Validation (validate stage, 2026-12-04), verdict UNVERIFIABLE:

- V1 contracts: 63 pass. V2 server (plus new `settingsSecrets.test.ts`): 164 pass, 1 fail (`serverSettings.test.ts > decodes legacy object-shaped textGenerationModelSelection.options`, `SchemaError Expected string at textGenerationModelSelection.instanceId`; also fails on `main` with this change stashed, so it predates the change). V3: 165 pass. V4 web: 22 pass. V5 mobile: 24 pass.
- `vp run typecheck`: 0 errors (47/47). `vp run i18n:check`: catalogs match. `vp run check:changed`: format, lint, knip, graphql, typecheck, react compiler pass; test step fails only on the pre-existing failure above (left unchecked for that reason).
- Manual web pass, dark mode, `Replay (dev)` with a fixture command source (`node <scratchpad>/usage-fixture.mjs`): Add command source dialog, settings row with Edit/Remove, Edit dialog prefilled, Remove confirm dialog; Usage → Limits shows the window "58% left", low balance "$4.50" with warning icon, "$12.40 of $50.00", "$0.00 cap", Venice balance (AC-1, 2, 3, 9); thread details card of a `devReplay` thread shows the bound account's window and meters (AC-8); fixture exiting 3 shows "Command exited with code 3: <stderr tail>" on that source only while Codex and Claude still render (AC-10).
- Not run: manual mobile pass (`test-xcode-mobile`). No suitable local device (only another project's AVD and a physical Fire TV); the Mac host's devices would need remote Metro and pairing, which needs owner approval. Mobile rendering for AC-1, AC-2 and AC-8 rests on shared-logic tests (`resolveThreadQuotas`, `usageWindows`, `balanceIsLow`, `zeroCapSpend`) and typecheck only, so those ACs stay unchecked.

Repairs (2 of 2 used):

1. `apps/server/src/settingsSecrets.ts`: a command source dropped its saved token when the program or args change (it had been kept); the web edit dialog keeps a saved key only for the same address; docs note stderr visibility and token clearing. Added `settingsSecrets.test.ts` and a dialog test.
2. `settingsSecrets.test.ts` typecheck: the override type changed to `Partial<UsageLimitSourceConfig>`.

Review: one independent reviewer (fresh Opus subagent given the record, diff and results) returned PASS with low findings: (1) and (2) fixed by repair 1; (3) stderr tail visible to usage viewers, documented; (4) info only: the UI does not check whether an older server supports command sources, and rolling back with a command source saved fails settings decode (remove command sources before rollback, as noted below). The reviewer did not reproduce the claim that the test failure predates the change. Plus a self-review of the diff and the manual pass by the implementing agent.

Residual risk found in the manual pass: an invented three-letter uppercase unit such as `VCU` is formatted as a currency code ("VCU 1,820.00"), as D8 specifies; lowercase units print after the number.

Owner decision (2026-12-04): accept test-only mobile coverage for now. AC-1, AC-2 and AC-8 are checked on web manual evidence plus shared-logic tests for mobile; the mobile manual pass remains open. Verdict updated to PASS.

Residual risks: old clients no longer see Claude's "Monthly spend" bar (accepted under AC-13). Command sources run programs for any `harnesses:manage` client (documented).

Risks: Claude spend migration (mitigated by D6 projection; old clients lose the "Monthly spend" bar, acceptable under AC-13). Command sources let any `harnesses:manage` client run programs on the server (MCP precedent; documented; secrets go in the token field, not `args`). Optional `url` touches every `config.url` reader (typecheck finds them). Rollback is a single revert; remove command sources from settings first.
