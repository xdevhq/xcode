# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit harness-reported costs.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.
- **Show in Usage**: X Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent with **Show in Usage** in **Settings → Harnesses**. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<xcode-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `XCODEAPP_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Read usage from the CLI

Run these commands on the machine hosting your X Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/xcode-home` or `XCODEAPP_HOME` to select another local server.

```sh
xcode-cli usage limits
xcode-cli usage tokens
xcode-cli usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes sources or spends reset credits.

`tokens` and `cost` report daily totals by model. Each date defaults to today in UTC. Both dates are inclusive. Token totals count reasoning tokens once. Costs estimate what the same usage would cost at API rates. In `cost`, check `cacheSavingsStatus` before using `cacheSavingsUsd`. Check `unpricedRecords` for records with no known price and `accessRequests` for sources awaiting usage access in the app.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<xcode-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "harness": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per harness across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Harness notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment. Managed accounts for which Google returns no quota numbers show a single note with a link instead.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

The thread details panel's **Usage** section shows the current thread's limits in its header when
collapsed. Harnesses such as Pi or OpenCode run on another harness's login, so they show no limits
until you choose whose to show: select the harness in **Settings → Harnesses** and set its
**Usage limits**.

## Connect a CLIProxyAPI hub

Open **Settings → Harnesses → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the harness's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./harnesses-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Harnesses → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "harnessInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `harnessInstanceId` binds the quota windows to that instance's thread details card.

### Balances and spend (version 2)

Return `"version": 2` to also report prepaid balances and spend against a cap. Version 2 accounts take an optional `service`, the model provider that bills the account (such as `openrouter`), plus `windows` (same fields as above, including `modelIds` and `providerIds`) and `meters`:

```json
{
  "version": 2,
  "accounts": [
    {
      "id": "router",
      "label": "OpenRouter",
      "service": "openrouter",
      "harnessInstanceId": "pi",
      "meters": [
        {
          "type": "balance",
          "id": "credits",
          "label": "Credits",
          "amount": 12.4,
          "currency": "USD",
          "warnBelow": 5
        },
        {
          "type": "spend",
          "id": "month",
          "label": "Monthly spend",
          "used": 8,
          "cap": 50,
          "currency": "USD",
          "period": "monthly"
        }
      ]
    }
  ]
}
```

- A **balance** shows its amount. At or below `warnBelow` it is marked low.
- A **spend** meter shows "used of cap". A `cap` of 0 shows as a $0 cap. With a `period`, spend also counts toward that limit like a window.
- `currency` is a three-letter currency code, shown as money, or any other unit, such as `credits`, shown after the number. Amounts in different units are never added together.
- X Code skips a meter or account it cannot read and shows the rest.

## Run a command as a usage source

When a service has no usage endpoint, write a small program that prints the same JSON (version 1 or 2) to standard output, then open **Settings → Harnesses → Usage sources → Add source → Command source** (**Add usage source** on mobile).

- X Code runs the program directly, without a shell, on the environment's server, with one argument per line from the form. It refreshes on the same schedule as other sources. The program gets the server's environment without X Code's own variables, such as `XCODEAPP_*`.
- The program has 10 seconds to finish and may print up to 1 MiB. A non-zero exit, a timeout, larger output, or invalid JSON shows an error on that source only. The error includes the end of the program's error output, which anyone who can see usage on the environment can read, so never print the token there.
- Put an API key in the **Token** field, not the arguments: the program reads it from `XCODE_USAGE_SOURCE_TOKEN`, and the token stays in the server's secret storage. Changing the program or its arguments clears a saved token, so enter it again. Arguments are visible to anyone who can read the environment's settings.

Anyone allowed to manage harnesses on an environment can add a command source, which runs a program on that server. Only give that permission to people you would let run commands there.

## Let agents check remaining usage

Agents in X Code threads can read how much usage is left before they start expensive work, for example to choose which harness gets a large delegation. Ask them directly ("how much Claude usage do I have left?"), and they read it through X Code's MCP server.

- Agents see every harness and usage source on the environment, not only their own: plan windows as percent left, balances, and spend caps. Agents on a linked environment can read the other environment's usage too.
- Readings are the ones X Code already shows in **Usage → Limits**; asking does not refresh them.
- Agents do not see account emails, account IDs, source URLs or hosts, or tokens. A source without a label you chose appears as "HTTP source 2" and so on, and a hub's accounts as "Codex account 1". A failing command source shows agents only its exit code, not its error output. Account and meter labels that a source reports reach agents as written, so keep emails out of them.
- MCP clients outside X Code, such as a Claude Code session you connect yourself, cannot read usage.
