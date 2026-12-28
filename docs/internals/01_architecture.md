# Architecture

X Code keeps execution in the environment that owns the workspace. Web, desktop, and mobile
clients control it over authenticated RPC. A remote client must never substitute its own filesystem,
harness credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns harness processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across web, desktop, and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Harnesses (`packages/harness-*`).** Harness-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never harness names. See
  [harnesses](./03_harnesses.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
**All environments** is an explicit bulk edit of currently connected servers, not a durable global
default or sync promise.

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events from current state.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that harness, checkpoint, or follow-up work finished. Never put external I/O in the
database transaction. Keep it out of command decisions too, except for short local file system reads
that decide whether to accept the command: moving a thread checks that the destination folder
exists, and a rewind that restores files resolves real paths to check that no other thread shares
the worktree. Effects tied to a lost harness process are retired on recovery rather than replayed.
Effects run in separate worker lanes by kind so a hung harness call cannot hold up a Stop or
cleanup, but one thread's effects still run in order across lanes.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

Projected steps (tool calls, their output, reasoning) are not permanent either. Where the Labs
setting `deleteOldToolCalls` is on,
[step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) deletes them in the
background, without an event: the text a person or a later provider needs is in the messages. A
feature must not depend on an old step or its output, and a reader must not treat a missing one as
an error. Output that has to last belongs in a message, an attachment, or a row flagged
`inline_work_output`. The same pass drops a finished step's execution node, because it repeats the
step's item, so follow a step to its attempt through the item.

## Turn completion and checkpoints

A harness turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing harness work as active or extend
recorded harness duration.

A run is `completed` when its harness turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect, ordered behind the thread's earlier effects. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the harness conversation: if the
harness cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Desktop process isolation

Native capabilities that can crash or stall (such as accessibility or window-capture helpers) run in
isolated child processes or workers with deadlines. The Electron main process loads native modules
itself only through dynamic imports, never top-level ones, and anything it loads during startup can
delay or crash the launch. Keep that to short system calls startup needs, such as the Windows
registry reads through `ffi-rs` and `koffi` before the first window.

## Terminal host

Terminals and resource monitoring run in `xcode-host`, a Rust helper
([`native/xcode-host`](../../native/xcode-host)), not in the Node server. The server keeps the
terminal model (shell choice and fallback, environment, history, kill escalation); the helper only
owns PTYs, process inspection and the monitor. The helper is always on the server's machine, so the
server may still read `/proc` and run `ps` for the shells it started.

- **One owner.** [`HostConnection`](../../apps/server/src/host/HostConnection.ts) is the only code
  that starts or connects to the helper. The PTY adapter and the telemetry client share its link;
  neither restarts the helper on its own.
- **Child mode** (default) runs the helper over stdin/stdout. Its terminals end with the server and
  with the helper; a dead helper is replaced on next use, never silently.
- **External mode** (`XCODEAPP_HELPER_URL`) only connects, and never falls back to a child: a
  fallback would quietly lose the one property the user asked for, terminals outliving the server.
  On shutdown terminals detach. Drawer terminals keep a record beside their history and project
  terminals keep one in their SQL payload, both naming the helper instance and the byte offset
  already in history. A new instance means the shells are gone.
- **Flow control.** The helper stops reading a PTY once 1 MiB is unacknowledged, and the server
  acknowledges only after its event queue has handled the output. Without this a nonstop writer
  grows server memory without bound. Detached sessions keep reading into a fixed ring, so a gap can
  be reported as truncated rather than blocking the shell.
- **Protocol** schemas live in
  [`packages/contracts/src/xcodeHost.ts`](../../packages/contracts/src/xcodeHost.ts); the Rust side
  is checked against generated fixtures, so change both together and run
  `vp run generate:xcode-host`.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
