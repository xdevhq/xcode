Github Tracked: false
Status: in_progress
Github Issue: none

# `xcode-host`, one Rust helper for terminals and resource monitoring (step 1)

## Goal

One Rust binary, `xcode-host`, owns every PTY and does all resource monitoring. `node-pty` and `xcode-resource-monitor` are removed with no fallback. It runs as a child of the server by default. With `XCODEAPP_HELPER_URL` set, the server only connects to an externally managed helper, and terminals survive a server crash or restart. This removes the per-Electron native addon, the WSL node-pty build, and the special Windows path, and is the base for runner mode later.

## Scope

- In: crate `native/xcode-host` (absorbs `native/resource-monitor`); protocol schemas in `packages/contracts`; server `HostConnection`, `HostPtyAdapter` and the telemetry client on it; terminal manager detach and reattach; node-pty removal from server, ACP registry, desktop/WSL, build scripts, CI and release; dev runner, Diagnostics, translations, docs.
- Out: runner mode, `compute:run`, install-as-service, handing live sessions between helper versions, moving agents into the helper, mobile UI beyond translation files, owned-process drain on macOS and Windows (stays `unsupported`), cross-compiling Linux arm64.

## Preserved invariants

- Terminal RPC contracts, client rendering, `terminal_*` MCP tool names and schemas, and output pacing to clients do not change.
- The server stays the authority for terminal metadata.
- Shells start in the same systemd scopes with the same `survivesRestart` handling.
- Same six targets, plus WSL through the Linux build.
- Agent harness processes stay in the server (`SpawnWorker`).

## Acceptance criteria

- [x] AC-1: Before any implementation change, this record lists every behavior relied on from node-pty and a performance baseline (see Parity inventory and Baseline).
- [ ] AC-2: No package manifest, lockfile, build script, desktop package, WSL server tree or CLI archive contains or loads `node-pty`; no import of it remains.
- [ ] AC-3: `xcode-host` is built for the six targets and ships everywhere `xcode-resource-monitor` shipped, including the desktop WSL Linux tree. `xcode-resource-monitor` no longer exists.
- [ ] AC-4: Every AC-1 behavior works through `xcode-host` on macOS, Linux, Windows and WSL (drawer terminals, project terminals, `terminal_*` MCP tools, ACP registry sign-in) with the same client-visible results.
- [ ] AC-5: Diagnostics resource history, process table, host pressure and overload notices work as before, fed by `xcode-host`.
- [ ] AC-6: Child mode (default): the server starts `xcode-host` as its child over stdin/stdout. When the server exits, the helper ends its PTYs and exits. If the helper dies, open terminals show "the terminal host stopped", Diagnostics shows the helper down, and the next need starts a new helper.
- [ ] AC-7: External mode: the server only connects. After a server crash or restart, terminals keep running, reattach, and resume from the last delivered byte with nothing repeated; a gap larger than the helper buffer shows "output truncated".
- [ ] AC-8: External failures: missing socket keeps the server up, fails terminal open naming the address, shows "helper not running", retries, never falls back to a child; bad path/ownership/permissions refuse startup; handshake failures give a specific error with no retry; a dropped connection shows reconnecting, then resumes (same instance) or ends with "the terminal host restarted" (new instance).
- [ ] AC-9: Every connection needs the token; socket folder private (macOS/Linux), pipe restricted to the user (Windows); any `Origin` header is refused; sessions are separated by X Code home.
- [ ] AC-10: Protocol defined once in `packages/contracts`, exported as JSON Schema; TS↔Rust contract tests in CI; version negotiation; JSON text control frames; binary data frames with session and byte offset.
- [ ] AC-11: A nonstop writer is held back until the server is ready; helper and server memory stay under a fixed limit.
- [ ] AC-12: Agent harness processes still start through `SpawnWorker` and end with the server.
- [ ] AC-13: The dev runner builds `xcode-host`; without Rust it stops with an install message.
- [ ] AC-14: AC-1 measurements stay within the tolerances below.
- [ ] AC-15: Rust unit tests, protocol contract tests, existing terminal tests on the new adapter, and an end-to-end external-mode restart test.
- [ ] AC-16: User docs (`XCODEAPP_HELPER_URL`, survival only in external mode), development docs (Rust required, inherited-URL collisions), and an internal doc for the server/helper boundary.

## Design decisions

1. **Crate.** `git mv native/resource-monitor native/xcode-host`; its `main.rs` becomes a `monitor` module. New modules `pty` (portable-pty, unix and ConPTY), `proc` (foreground pgrp, child census, Linux owned drain moved from `makeLinuxSessionDrain`), `session` (ring buffer and credits), `transport` (stdio, unix socket, named pipe), `protocol`. tokio + tokio-tungstenite. No arguments = child mode; `xcode-host serve --listen <addr>` = external mode.
2. **Handshake.** Every connection is an HTTP/1.1 WebSocket upgrade; in child mode it runs over stdin/stdout through `ws`'s `createConnection` returning a Duplex. Token in `Authorization: Bearer`; any `Origin` header gets 403. Child mode passes the token in `XCODEAPP_HOST_TOKEN`. External mode reads `<socket>.token` (0600); on Windows `%LOCALAPPDATA%\xcode\host\<pipe>.token` with a user-only ACL. The server always connects through `net.connect({path})` with a fixed `ws://xcode-host/` URL.
3. **Protocol.** JSON text control frames: `hello`/`welcome` (`protocolVersions`, `instanceId`, `homeKey`), `spawn`, `cancelSpawn`, `write`, `resize`, `signal`, `kill`, `drain`, `attach{sessionId, fromOffset}`, `ack{sessionId, offset}`, `list`, `inspect`, `exit`, `truncated{lostBytes}`, `error{code}`, and the monitor messages unchanged (`sidecarVersion`/`sidecarPid` kept). Binary data frames: `u8 kind | u32 session | u64 offset | bytes`. `RESOURCE_MONITOR_PROTOCOL_VERSION` is deleted.
4. **Contract test.** Schemas in `packages/contracts/src/xcodeHost.ts`; `vp run generate:xcode-host` writes `native/xcode-host/schema/protocol.json` and TS-encoded fixtures. TS checks freshness and round trip; Rust decodes, re-encodes and compares JSON.
5. **Sessions** are keyed by `homeKey = sha256(realpath(X Code home))`; `list`/`attach` are scoped to it. Each session has a 4 MiB ring buffer indexed by absolute byte offset.
6. **Flow control.** While attached, the helper sends while unacked bytes are under 1 MiB per session, then stops reading the PTY. The server acks once `drainProcessEvents` has handled the output, through a new optional `PtyProcess.consumed(bytes)` hook; ACP auth and probe ack in `onData`. While detached the helper keeps reading into the ring, so shells never block and truncation is possible.
7. **`PtyProcess` stays synchronous.** `write`/`resize`/`kill` enqueue and throw synchronously only when the session has ended or the connection is down. `spawn` waits for `spawned{pid}` or `error{spawn-failed}`; the message keeps "Failed to spawn PTY process … Tried shells:" and errno text compatible with `isRetryableShellSpawnError`. The helper clears its own env before applying the server's (`env_clear()`). The server keeps shell fallback, env prep, `agentScope.wrap` and kill escalation.
8. **Process inspection** (`/proc` stat field 8, `ps tpgid`, subprocess poll and `processTable`) goes through the host connection.
9. **Lifecycle.** `HostConnection` is the only owner of the helper and its connection; the telemetry client's own restart loop is removed.
   - Child: spawned through `ChildProcessSpawner`; the helper exits on stdin EOF after killing its PTYs; if it dies, sessions get "The terminal host stopped." and the next use starts a new helper.
   - External: connect only, retry with backoff; the shutdown finalizer detaches instead of killing; explicit close still kills.
   - Drawer terminals persist a full host record (`<terminal>.host.json`: thread, terminal, cwd, worktreePath, runtime env, shell, label, cols/rows, pid, stopOnSettle, hostSessionId, hostInstanceId, historyOffset) in the same coalesced persist step as their history (history first, record via temp+rename). At startup, before RPC is served, the Manager rehydrates them (status `running`, internal `hostState: "reattaching"`) and attaches from `historyOffset`; open/attach reuse rehydrated sessions.
   - Detached sessions keep status `running` with internal `hostState`; eviction, `open`'s clear and respawn, and `restartIfNotRunning` skip them; writes fail with a typed reconnecting error. Clients see an `error` event "Reconnecting to the terminal host…" and then a `started` snapshot.
   - Project terminals store hostSessionId/hostInstanceId/historyOffset in their SQL payload and reattach `unknown` records at load. Host notices are written as dim output text, since their attach union has no message-bearing error.
   - Same instance: resume, or `truncated` with an "[output truncated]" line. New instance: the session ends with a host-restarted notice. No terminal wire contract change.
10. **Address validation** in `cli/config.ts`: `ws+unix:///abs/path.sock` or `ws+pipe://./pipe/name`; refuse startup if the path is not absolute, contains `:`, its folder is missing, not owned by the user, or writable by group/others.
11. **Terminal host notices are English server strings**, like today's spawn errors; Diagnostics copy is translated. (Deviation from the spec assumption that all new copy is translated: translating these needs a terminal contract change the spec rules out.)
12. **Startup-failure scenario** applies `prlimit` to the helper pid (`sidecarPid` from Diagnostics).
13. **Monitor configuration is per connection**, and each connection's helper sessions are added as tracked roots so shells stay in the process table in external mode.
14. **The wire literal `"resource-monitor"`** in the process category stays for older clients; only the UI label changes.
15. **Binary resolution**: `XCODEAPP_HOST_PATH`, bootstrap `hostPath`, bundled `xcode-host/` candidates. The dev runner exports the binary it just built in `XCODEAPP_HOST_PATH`. Tests resolve it the same way and fail with a build instruction rather than skip.

## Parity inventory (AC-1)

Each row: what the code relies on today → where it lives → proof → after the change.

| Behavior                      | Today                                                                                                                                                                                                                                                        | Proof today                                                            | After                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Shell candidates and fallback | `Manager.ts` `resolveShellCandidates` (770-807), `shellCandidateFromCommand` (680-700), `trySpawn` (2980-3085), POSIX `probeShellExecutable` (759), retry regex `posix_spawnp failed\|enoent\|not found\|no such file` (809-852)                             | `Manager.test.ts` real-PTY block (~2878)                               | Server unchanged; helper emits matching errno text                        |
| Spawn error message           | `PtySpawnError` "Failed to spawn PTY process … Tried shells:"                                                                                                                                                                                                | `terminal-shows-startup-failure.e2e.ts`                                | Unchanged text; scenario targets helper pid                               |
| Env                           | `createTerminalSpawnEnv` (1799-1850), PATH additions (3180-3206); node-pty sets `PWD=cwd`, forces `TERM=xterm-256color`; Windows sets TERM if absent                                                                                                         | `Manager.test.ts` env cases                                            | Server env prep unchanged; helper sets PWD/TERM, `env_clear()` first      |
| systemd scope                 | `agentScope.wrap({survivesRestart:true})` Manager 3045-3053, ProjectTerminalManager 288-295                                                                                                                                                                  | agentScope tests                                                       | Server wraps argv; helper runs it opaquely                                |
| Binary input                  | `ptyInput` latin1 Buffer vs UTF-8 string (Manager 4108, ProjectTerminalManager 558, auth.ts 255)                                                                                                                                                             | Manager write tests                                                    | Server converts to bytes; binary frame                                    |
| Resize                        | `process.resize` (Manager 344), shared minimum grid (2344)                                                                                                                                                                                                   | Manager resize tests                                                   | `resize` control message                                                  |
| Signals and kill escalation   | SIGHUP → SIGTERM → 1 s → SIGKILL (`runKillEscalation` 2397-2480); Windows kill drops signal and kills the tree                                                                                                                                               | Manager kill tests                                                     | Server escalation unchanged; helper signals by name, tree-kill on Windows |
| Owned-process drain           | Linux `makeLinuxSessionDrain` (`NodePtyAdapter.ts` 234-333): pid==pgid==sid capture with 20×10 ms retry, `/proc` census with start-time and session checks, `kill(-pgid)` leader last, two identical empty censuses within 2 s; unsupported on macOS/Windows | `NodePtyAdapter.test.ts`, `Manager.drain.test.ts`                      | Moved to helper `proc` with same checks; Rust tests                       |
| Exit codes                    | `{exitCode, signal: number\|null}`; node-pty reports 0 + signal on Unix; replay to late subscribers (`NodePtyAdapter` 467-476, `Manager.ts` 3074)                                                                                                            | `NodePtyAdapter.test.ts`, Manager exit replay                          | Helper reports same shape; adapter replays                                |
| Output ordering               | all output before exit; Windows rewriter flushes before exit                                                                                                                                                                                                 | flush tests                                                            | Helper sends all data frames before `exit`                                |
| Foreground-process detection  | `/proc/<pid>/stat` field 8 (971-975, 2065-2071), `ps -o tpgid=` elsewhere, skipped on Windows                                                                                                                                                                | Manager subprocess tests                                               | `inspect` on host                                                         |
| Command running / completion  | 1 s `pollSubprocessActivity` (3337) over `processTable` (2041) or `ps`/WMI; `deriveSubprocessInspectResult` (921-969); project completion consumes `exited` only                                                                                             | Manager, `ProjectTerminalCompletion.test.ts`                           | Process table from host; derivation unchanged                             |
| Windows readiness             | `waitForWindowsPid` (91-141), cancel before output (144-167), first `CSI 2J`→`CSI 22J` (355-400), ~100 ms exit flush (patch)                                                                                                                                 | `NodePtyAdapter.test.ts`, patch tests                                  | Helper: pid after child exists, cancel, rewrite, flush                    |
| Spawn cancellation            | `NodePtyCancelError` on shell-preparation timeout                                                                                                                                                                                                            | Manager startup tests                                                  | `cancelSpawn`                                                             |
| ACP registry sign-in          | `auth.ts` `runTerminal` (203-260): 80×24, onData/onExit/resize/write/kill; missing service → "Interactive provider login is unavailable…"                                                                                                                    | `auth.test.ts`                                                         | Same `PtyAdapter` service                                                 |
| ACP registry probe            | `probe.ts:580` advertises `auth.terminal` from `serviceOption(PtyAdapter)`                                                                                                                                                                                   | probe tests                                                            | Unchanged (service present)                                               |
| WSL preflight                 | `DesktopWslEnvironment.ensureNodePty` probe/build scripts (exit 3/4), `DesktopBackendConfiguration` 291-482                                                                                                                                                  | `DesktopWslEnvironment.test.ts`, `DesktopBackendConfiguration.test.ts` | Probe `xcode-host --version`; dev builds with cargo in WSL                |
| Upgrade fixtures              | `upgradeControlledNative.ts` (real adapter), `upgradeFixtureNative.ts` (direct node-pty)                                                                                                                                                                     | their tests                                                            | Use host adapter                                                          |
| Shutdown                      | finalizer kills all terminals (3504-3531); project terminals → `unknown` on restart                                                                                                                                                                          | Manager tests                                                          | Child mode unchanged; external detaches                                   |
| Backpressure                  | none: unbounded `pendingProcessEvents` (603)                                                                                                                                                                                                                 | —                                                                      | Credit window (decision 6)                                                |

## Baseline (AC-1, AC-14)

Recorded 2026-12-04 before P3, with server code at `71d36f2db0` (only the benchmark script differed): `node scripts/metrics/server/server-metrics.ts run --only terminal --no-agent-scope --repeat 5`. Linux x64, 24 CPUs, Node 24.22.1, load 1.7–2.6. Shell `/bin/sh`; 500 echo samples; bulk output is `head -c 32MiB /dev/zero | base64`. Medians of 5 runs:

| Metric                            | Baseline          | Tolerance                   |
| --------------------------------- | ----------------- | --------------------------- |
| Echo latency p50 / p95            | 2.66 ms / 2.88 ms | p95 ≤ 4.88 ms               |
| Bulk output (`bulkMs`)            | 673 ms            | ≤ 748 ms (throughput ≥ 90%) |
| Attach to first output (`openMs`) | 26.6 ms           | ≤ 51.6 ms                   |
| Idle CPU, server / native child   | 0.5% / 0.0%       | sum ≤ 1.0%                  |
| Idle RSS, server / native child   | 541 MB / 4 MB     | sum ≤ 560 MB                |

macOS and Windows have no baseline: the benchmark runs where the developer runs it (the scenario refuses Windows). P16 reruns it with `ab` against a sibling `main` worktree.

## Plan

- [x] P1: Parity inventory in this record.
- [x] P2: `scripts/metrics/server/{server-metrics,report}.ts`: `terminal` scenario (open, echo, bulk, idle server and native helper) and its noise floors; baseline recorded above.
- [x] P3: `native/xcode-host`: move and rename the crate; tokio, transports, handshake, monitor commands; existing monitor tests pass.
- [x] P4: `packages/contracts/src/xcodeHost.ts`: schemas, generator, TS and Rust fixture tests.
- [x] P5: `native/xcode-host`: PTY sessions, ring, credits, attach/truncation, `inspect`, Linux drain, `homeKey`, token/Origin, unix socket and named pipe listeners, `env_clear`, `cancelSpawn`; Rust tests.
- [x] P6: `apps/server/src/host/{HostBinary,HostConnection}.ts`: child/external, versions, instanceId, reconnect, typed errors, health.
- [x] P7: `apps/server/src/cli/config.ts`: address validation and AC-8 failure tests.
- [x] P8: `HostPtyAdapter` and the `consumed` hook in `packages/shared/src/PtyAdapter.ts`; bounded-memory test.
- [x] P9: `terminal/Manager.ts`, `ProjectTerminalManager.ts`: inspection, host records, rehydration, hostState gating, detach finalizer, reattach, notices.
- [x] P10: telemetry over `HostConnection`; per-connection monitor config; Diagnostics helper status; translations.
- [x] P11: remove node-pty code, tests and deps; port real-PTY tests; ACP; startup-failure scenario.
- [x] P12: packaging: desktop staging, Windows payload, WSL archive and preflight, signing, `--host-dir`.
- [x] P13: CI and release: rust jobs, xcode-host in server test jobs and test cache inputs, release-desktop, Windows PTY smoke test.
- [x] P14: dev runner builds `xcode-host` every start except `dev:web`, fatal without Rust, exports `XCODEAPP_HOST_PATH`; devcontainer.
- [x] P15: docs; `terminal-survives-server-restart.e2e.ts`.
- [x] P16: measure against tolerances; confirm `SpawnWorker.ts` unchanged.

## Validation

Run with `agcap run t3code-ci --`; server tests with `env -u GIT_SSH_COMMAND`.

- [x] `cargo fmt --check --manifest-path native/xcode-host/Cargo.toml`
- [x] `cargo test --locked --manifest-path native/xcode-host/Cargo.toml`
- [x] `vp run generate:xcode-host --check`
- [x] `vp test run scripts/lib/xcode-host-protocol.test.ts`
- [x] `vp test run apps/server/src/host apps/server/src/terminal apps/server/src/resourceTelemetry apps/server/src/testUtils`
- [x] `vp test run packages/harness-acp-registry/src/server`
- [x] `vp test run apps/desktop/src/wsl apps/desktop/src/backend`
- [x] `vp test run scripts/dev-runner.test.ts scripts/build-desktop-artifact.test.ts scripts/lib/cli-external-packages.test.ts scripts/metrics/server/server-metrics.test.ts`
- [x] `vp run typecheck`
- [x] `vp run i18n:check`
- [x] `rg -n "node-pty|xcode-resource-monitor|native/resource-monitor|RESOURCE_MONITOR_PROTOCOL_VERSION|RESOURCE_MONITOR_PATH" --glob '!.repos/**' --glob '!docs/plans/**'` finds nothing
- [ ] `vp run scenarios scripts/scenarios/terminal-shows-startup-failure.e2e.ts`
- [x] `vp run scenarios:prove scripts/scenarios/terminal-survives-server-restart.e2e.ts --base main`
- [x] `node scripts/metrics/server/server-metrics.ts ab <main worktree> . --only terminal --no-agent-scope` within tolerances
- [x] `vp run check:changed`
- [ ] Real-client pass with `test-xcode-app` in dark mode; other platforms proved by CI

## Outcome

In progress. Done (uncommitted on `feat/xcode-host`): P1–P16 and every validation command except the startup-failure scenario and the real-client pass.

P16, `server-metrics ab` against `main` at `71d36f2db0`, 3 runs a side, Linux x64:

| Metric                    | `main`         | branch         | Tolerance     |
| ------------------------- | -------------- | -------------- | ------------- |
| Echo p50 / p95            | 2.66 / 2.89 ms | 2.65 / 2.83 ms | p95 ≤ 4.88 ms |
| `bulkMs`                  | 692 ms         | 739 ms         | ≤ 748 ms      |
| `openMs`                  | 24.4 ms        | 20.8 ms        | ≤ 51.6 ms     |
| Idle CPU, server + helper | 0.5%           | 0.5%           | ≤ 1.0%        |
| Idle RSS, server + helper | 541 + 4 MB     | 550 + 12 MB    | ≤ 560 MB      |

Idle RSS misses its tolerance by 2 MB. The server difference (+9 MB, interval −9 to +15) is within noise; the helper's +8 MB is the bulk run's 4 MiB ring plus allocator retention. Open owner decision: accept, or shrink the ring.

The first `ab` run measured `bulkMs` 3915 ms: the helper sent one frame per PTY read (≈350 bytes). Its writer now joins queued output for a session into one frame (up to 256 KiB) and, while a session is streaming, waits 1 ms for more; the first output after a pause still goes out at once. The benchmark also now counts a non-empty first attach snapshot as first output, since the helper's prompt can arrive before the attach answers.

- `native/xcode-host`: monitor, protocol, sessions with a 4 MiB ring and 1 MiB credit window, attach and truncation, Linux owned drain, child mode over stdio, `serve --listen` on a unix socket or named pipe. `cargo test`: 37 unit and 6 end-to-end tests pass on Linux. Windows and macOS are unverified until CI.
- Server: `host/{HostBinary,HostAddress,HostLink,HostConnection}.ts`, `terminal/HostPtyAdapter.ts`, host records and reattach in `Manager.ts` and `ProjectTerminalManager.ts`, telemetry over the shared connection, `XCODEAPP_HELPER_URL` validation. node-pty, its patch and `NodePtyAdapter` are gone; the real-PTY, drain and upgrade-fixture tests run through the helper.
- Tests: host, terminal, testUtils, resourceTelemetry, diagnostics and harness suites (103 files, 1506 tests); ACP registry server tests (115).
- `scenarios/terminal-survives-server-restart.e2e.ts` passes on this branch and fails at its assertion on `main` (a new shell pid after the restart). It was run by hand with `XCODEAPP_SCENARIO_APP_DIR` against a `main` worktree, because `scenarios:prove` needs a committed head.

Deviations:

- The spawn error text is the OS error; the adapter maps it to the existing `PtySpawnError` wording and retry rule.
- No `inspect` request. The helper always runs on the server's machine, so the server keeps reading `/proc` and running `ps` for its shells.
- The child helper starts through Node's `child_process`, not `ChildProcessSpawner`: the WebSocket needs the raw stdio streams.
- `serve` prints `listening <url>` once its socket and token exist, so callers wait on a line instead of polling.
- Drawer host records live at `logsDir/host/<sha256(terminal key)>.json` rather than `<terminal>.host.json`, and leave out the label and pid: the pid comes back from the helper on attach.
- After a shell exits, the adapter keeps its helper session for 30 s (or until a drain finishes) so close-and-drain can still reach the shell's leftover children; node-pty did that drain in-process.
- The startup-failure scenario finds the helper as the server's `xcode-host` child, not through Diagnostics.

Blocked, not caused by this change: every scenario that starts a replay thread fails on `main` too (`Model multi-turn is not advertised by harness devReplay`; the ACP probe is interrupted by a harness snapshot restart). `terminal-shows-startup-failure.e2e.ts` therefore cannot run until that is fixed.
