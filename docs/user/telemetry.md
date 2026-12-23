# Product usage data and diagnostics

X Code has no analytics service of its own. Usage events and relay connection traces are sent only when whoever runs or builds X Code configures an endpoint for them; for usage events that is `XCODEAPP_TELEMETRY_HOST` on the server. Without it, nothing is sent at any level.

With an endpoint configured, choose **Off**, **Minimal** (the default), or **Full** for telemetry. Usage events do not include prompts, responses or file contents. You can include conversation text in an [agent feedback](#agent-feedback) report that you preview and approve.

Change the level in **Settings → General → Privacy & telemetry** in the web and desktop apps. Settings lists a computer only when its level differs from this device. The mobile app has no level: the computer a phone is connected to sends the usage events, at that computer's level.

## Levels

- **Minimal** sends [individual usage events](#what-minimal-sends) with hashed IDs. [Relay connection traces](#separate-diagnostics) are also on when configured.
- **Full** adds [custom model names and more diagnostics](#what-full-adds), such as crash and performance reports. A custom model name [can reveal a private deployment](#what-full-can-reveal). Full takes effect as soon as you select it.
- [**Off**](#turning-telemetry-off) stops usage events, automatic error reports, connection diagnostics and agent feedback delivery. X Code sends no event when you turn telemetry off. The mobile app's own reports have [separate switches](#separate-diagnostics).

### What Minimal sends

- **App and host:** app version, release channel, operating system, CPU architecture, WSL distribution family (such as Ubuntu or "other"), server mode, and client type.
- **Clients:** surface (web, desktop, mobile, or CLI), browser name, device type and model, how the client connects, and the number of threads and projects.
- **Turns:** harness, catalog model name, reasoning effort, service tier, permission and interaction mode, how the turn started (for example scheduled or by a subagent), outcome, duration, and token counts.
- **Tools and features:** names of X Code tools that agents call, their outcome and error code, delegated task results, some feature names, and the outcome of ChatGPT sign-in and account transfer.
- **Links:** hashed IDs that link an install to its devices. See [Identifiers](#identifiers).

Each event has its own ID and timestamp. Minimal omits custom model names. No level sends repository names. A model name is sent when X Code's bundled catalog has it, or when the harness's own list has it and you sign in to the vendor directly: a personal Google account or Gemini API key for Antigravity, a ChatGPT or OpenAI API key account for Codex, a Claude subscription or Anthropic API key for Claude. A direct sign-in can list early-access models, and their names are then sent. Any other model appears as `custom:<driver>`, for example `custom:codex`. This covers a custom endpoint or gateway, a cloud deployment such as Bedrock, Gemini Enterprise or Agent Platform, and a sign-in that X Code cannot identify. Cursor, Grok Build, Kiro and Muse Code have no bundled catalog, so they use the harness's own list in the same way. Mobile crash reporting is separate from the error reports that Full adds.

### What Full adds

- Custom model names, after filtering.
- Harness sign-in type (such as a Claude plan, an API key or a custom endpoint), the number of harness instances, and the harness drivers you enabled.
- Names of settings you changed from their default, never their values. This includes the Labs features you turned on.
- How many tool calls of each kind a turn made: commands, file changes, file searches, web searches, subagents, and other tools. Never a command or a file path.
- How many times a turn used each tool from a fixed list: the built-in tools of a harness, such as Read and Grep, and X Code's own tools. Every other tool is counted together as "other". Full never sends the name of an MCP server or of a custom tool.
- The version of the harness CLI, when it is a plain version number.
- Time to first output, how long the database took to open at startup, and event-loop stall signals with memory use.
- A summary of slow operations, at most once every 6 hours: how many app requests and Git operations ran, their typical and slowest times, the 10 slowest of each by name, and the size of the database file. Live updates that stay open are not counted. The names are the names of the operations in X Code's code. The summary has no arguments, paths, branch names or SQL.
- A count each time a harness process stops by itself during a turn, with the harness name.
- A count when the desktop window's process dies or the server did not stop cleanly, with a reason from a fixed list. X Code sends at most one of these an hour for each.
- The result of a server update: committed, rolled back or failed, with the two version numbers.
- Automatic error reports: the error class or failure code, up to 8 X Code source file names with line numbers, a fingerprint, and a repeat count. Reports about a harness run add the harness and model. Reports never include the error message or the full stack.

## Identifiers

Usage events use pseudonymous IDs.

- **Install ID.** When telemetry is enabled, each server or desktop install creates a random ID in the `anonymous-id` file in its state directory (`~/.xcode/userdata/anonymous-id` by default). Events carry a SHA-256 hash of it. Anyone with the raw ID and the stored events can match them.
- **Device IDs.** As a client connects, it can give the host a hash of a random device ID. The web and desktop apps do this only when their telemetry is on. The mobile app always does, and the host sends them on only at Minimal or Full. The host sends this hash to the ingest only in a link event.

These IDs let us estimate how many people use X Code across devices. They link usage events from one install over time. X Code does not use your Claude, OpenAI, or other harness account to identify you.

## What Full can reveal

A custom model name can reveal a private deployment, an internal proxy, or a company name. X Code filters out URLs, spaces, unusual characters and common token and email patterns. When it recognizes a local model path, it keeps only the file name. Filtering cannot catch every sensitive value. Treat the name as sent.

If this is sensitive, keep Minimal or choose Off.

## How your choice applies

Your choice is saved on this device. X Code also writes it to each connected host that you can change and that is not locked. Settings lists a host when its level differs from this device.

- **Lowering** applies at once to those hosts. Later, a device with the lower choice also lowers a host when it connects, unless the host has a newer choice. This uses the time of each choice, so device clocks can change the result. A tie goes to the more private level.
- **Choosing Full** applies immediately to this device and to your connected computers that are below Full. If one of them is Off, X Code asks first, and only the computers you select change. A host that connects later keeps its level. To include it, apply Full again.
- **Raising to Minimal** asks first, and applies only to the hosts you select. Hosts you did not select keep their level. Lowering this device never raises a host that is lower, unless you select it.
- **Not changed:** read-only connections, offline hosts, hosts locked by an [environment variable or managed policy](#environment-variables-and-managed-policies), and hosts too old for the three levels. When X Code asks you to confirm a change, it lists each with the reason. Change a read-only host on the host itself. Old hosts ignore the saved choice, so turn them off with an environment variable. A host that keeps its level also keeps what this device told it when it connected (its hashed ID, app version and operating system, and at Full the names of its Labs toggles) until this device connects again.
- **Paused hosts:** a desktop app sends nothing until your login shell answers (see [below](#environment-variables-and-managed-policies)). Settings shows it as paused with its saved choice. Full does not raise it, and a raise to Minimal does not select it by default.
- **Failed saves:** a host that does not accept the change is listed as not changed. If this device cannot save a lower level, it uses the lower level until you reload or restart the app, and you can apply the level again to retry. If it cannot save a higher level, no host is raised.
- **Unreadable settings:** if a saved choice exists but cannot be read when X Code starts, X Code uses Off until it can. A server that is running keeps the last level it read.

## Turning telemetry off

X Code saves Off on this device and sends the setting to [connected computers you can change](#how-your-choice-applies). Each device or host that applies Off stops sending telemetry, drops queued events and cancels retries. Turning telemetry back on does not send the discarded events.

Requests already in progress can finish. Off does not:

- delete data already sent,
- stop your own [OpenTelemetry export](#export-diagnostics-to-your-own-opentelemetry-receiver) or local logs,
- stop [agent activity](#agent-activity-for-mobile-notifications) sent to your own relay,
- stop traffic that features need, such as harness requests, your relay, and update checks.

## Environment variables and managed policies

These take precedence over the saved setting and lock it. In the desktop app and in a browser opened from that server, Settings then shows the locked level, cannot change it, and names what locks it. That device also sends nothing above the locked level to other computers it connects to. The lock stays on that computer: it is not saved as your choice and does not change other computers.

- **Server / CLI:** set `XCODEAPP_TELEMETRY_TIER=off|minimal|full`, `XCODEAPP_TELEMETRY_ENABLED=false`, or `DO_NOT_TRACK=1` before starting. Precedence: managed policy, then `DO_NOT_TRACK`, then `XCODEAPP_TELEMETRY_ENABLED=false`, then `XCODEAPP_TELEMETRY_TIER`, then `XCODEAPP_TELEMETRY_ENABLED=true`, then CI detection, then the saved setting. An unknown `XCODEAPP_TELEMETRY_TIER` value means Off. `XCODEAPP_TELEMETRY_ENABLED=true` turns a saved Off into Minimal. CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`, and others) default to Off unless one of the two X Code variables is set.
- **Desktop app:** set the variables in your login shell profile (macOS and Linux) or PowerShell profile (Windows), then restart the app. The app sends no telemetry until it reads them from your own login shell: `SHELL`, or your account's login shell when `SHELL` is not set. Another shell can supply `PATH`, but it does not end the wait. If your shell fails or never answers, telemetry stays paused. Check that Settings shows the level as locked. With the WSL backend on Windows, the app passes the variables to WSL once, when it starts the backend, and does not wait for your PowerShell profile. Set them as Windows user environment variables instead.
- **Managed policy:** administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.

Builds from before the three levels ignore the saved setting. Use `XCODEAPP_TELEMETRY_ENABLED=false` for those.

## Separate diagnostics

These go to a different place than usage events.

- **Relay connection traces.** When a build has relay tracing configured, then at Minimal and Full the server, desktop and web apps send connection timings, request paths, environment and thread IDs, and error types (no addresses, logs, or stack frames) to the traces endpoint the build was configured with. Off, the server environment variables above, or `XCODEAPP_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED` stop them. Traces that are waiting to be sent when you choose Off are dropped.
- **Mobile crash reports and connection traces.** Crash and error reports go only to a [self-hosted relay](./self-hosted-relay.md#crash-reports-from-phones) the phone is paired with, never to the X Code team. **Send crash reports** and **Send connection traces** in **Settings → About X Code → Diagnostics** turn them off. A computer's telemetry level does not change them.
- **On-device crash details.** The phone can keep raw crash details, including error messages, on the device. **Copy crash report** in **Settings → About X Code → Diagnostics** copies them for you to share. Read the report before you share it.

## Where data goes

Usage events and feedback reports go to the endpoint in `XCODEAPP_TELEMETRY_HOST`, at `/v2/events`. Whoever runs that endpoint decides what it keeps and for how long. To find or delete your events there, give them the contents of the `anonymous-id` file from each computer that runs X Code.

## Agent feedback

Ask your agent to report an X Code bug or missing capability. Choose how reports are sent in **Settings → Maintenance → Agent feedback**.

- **When I ask** shows you a report when you ask for one. Nothing is sent until you approve it.
- **Off** (default) disables feedback tools and `xcode-cli feedback`.
- **Automatic** also lets agents report X Code problems on their own. These reports can include the problem kind, tool or command name, error code, harness, and model. They exclude report and conversation text. This mode enables `xcode-cli feedback` CLI reporting (up to 10 reports per hour).

A report you approve contains what the agent expected, what happened, and any workaround (up to 300 characters each), plus an outline of recent turns without their text. If you select **Include the conversation**, it also contains up to 16 KB of conversation text. A report sent without a card contains only the problem kind, the tool or command name, the error code when known, and the harness and model.

Before saving a report, X Code tries to remove your home folder, username, hostname, workspace paths, branch, project title, Git remotes, and secret-like strings. This is best effort, so read the preview. Reports are sent without your install ID or host details.

X Code keeps a copy of each report on your machine. See them with `xcode-cli feedback list [--json]`. Reports leave your machine only when an endpoint is configured and telemetry is Minimal or Full. Otherwise the card says the report was not sent.

## Agent activity for mobile notifications

An environment enrolled with your [self-hosted relay](./self-hosted-relay.md) sends project/thread titles, model names, turn status, and environment/thread IDs to that relay for [mobile notifications and live activities](./mobile-notifications.md). This data goes only to the relay you run and is independent of telemetry. To stop publishing, remove the connector manifest from that environment, or revoke its publisher grant in **Settings → Relay**. Turning off notifications on a phone controls only that phone's alerts.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from X Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`XCODEAPP_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `XCODEAPP_OTLP_HEADERS` / `XCODEAPP_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `XCODEAPP_OTLP_*_URL` plus `XCODEAPP_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
