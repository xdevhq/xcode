# Harnesses

Harness protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/harness-core/src/server/HarnessAdapter.ts). Orchestration and
clients read declared capabilities, never harness names.

## Identity and integration shape

- **App IDs are primary; harness IDs are refs.** Never match native harness IDs globally without
  harness/session/thread scope, and never let child harness turn completions close a parent run.
- **Route by harness instance, not driver kind.** Session state, catalogs, and credentials belong
  to a harness instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **A model's `provider` names the service that serves it, not the harness.** Every model carries one
  (a route, `model_provider` config, `provider/model` prefix, or backend decides it). Whether the harness
  is its own provider is derived (`harnessIsProvider`), never stored.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/harnesses-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/harness-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `HarnessAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Harnesses live in `packages/harness-<name>` (see
  [Pi](../../packages/harness-pi) as reference). Server code imports only
  `@xcode/harness-core/server/*`, contracts, and shared, reaching host capabilities through
  `HarnessHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP and command quota sources, are welcome.

A misleading permission guarantee in X Code is an X Code bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the harness actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the harness lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the harness enforces natively; do
  not fake a mode by auto-answering approvals in X Code. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its harness session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the harness can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.harnessSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the harness cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a harness's sandbox or approval rules.
- **X Code MCP tools.** Inject the thread's authenticated MCP server so agents can reach X Code tools, and
  keep turns working if that server is unreachable.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/harness/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-harness traps and testing

Prove adapter behavior with replay fixtures recorded from the real harness and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@xcode/harness-testing/adapterHarness`, wire every `HarnessAdapter`
into `@xcode/harness-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@xcode/harness-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Harnesses often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a harness; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the harness registers the prompt can be ignored or strand a
  session. Gate cancellation on the harness's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and harness-initiated continuations can
  report after X Code's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  harness process, and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, harness error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); harnesses that compare
  canonical paths break if cwd handling disagrees.
