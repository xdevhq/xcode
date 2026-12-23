import type {
  HostPowerSnapshot,
  ResourceMonitorCapabilities,
  ResourceMonitorCommand,
  ResourceMonitorEvent,
  ResourceMonitorExternalProcess,
  ResourceMonitorHelloEvent,
  ResourceMonitorProcessTableEntry,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetrySourceStatus,
} from "@xcode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as HostConnection from "../host/HostConnection.ts";
import type { HostLink } from "../host/HostLink.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";

const SAMPLE_INTERVAL_MS = 1_000;
// The sidecar treats 0 as "sample only on request".
const IDLE_SAMPLE_INTERVAL_MS = 0;
const BATTERY_SAMPLE_INTERVAL_MS = 5_000;
const CONSTRAINED_SAMPLE_INTERVAL_MS = 15_000;
const HANDSHAKE_TIMEOUT = Duration.seconds(5);
const SAMPLE_REQUEST_TIMEOUT = Duration.seconds(5);
const PROCESS_TABLE_REQUEST_TIMEOUT = Duration.seconds(5);
const MEMORY_PRESSURE_REQUEST_TIMEOUT = Duration.seconds(1);
const HISTORY_REQUEST_TIMEOUT = Duration.seconds(15);
const HISTORY_RETENTION_MS = 60 * 60_000;
const MAX_HISTORY_SNAPSHOTS = 3_600;
const MAX_HISTORY_RETAINED_ENTRIES = 20_000;
const MAX_HISTORY_RETAINED_BYTES = 16 * 1024 * 1024;

export class NativeTelemetryHandshakeTimedOut extends Schema.TaggedError<NativeTelemetryHandshakeTimedOut>()(
  "NativeTelemetryHandshakeTimedOut",
  {
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Resource monitor handshake timed out after ${this.timeoutMs}ms.`;
  }
}

class NativeTelemetryRequestTimedOut extends Schema.TaggedError<NativeTelemetryRequestTimedOut>()(
  "NativeTelemetryRequestTimedOut",
  {
    operation: Schema.Literals(["memoryPressure", "processTable", "readHistory", "sampleNow"]),
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Resource monitor '${this.operation}' request timed out after ${this.timeoutMs}ms.`;
  }
}

export class NativeTelemetryCommandFailed extends Schema.TaggedError<NativeTelemetryCommandFailed>()(
  "NativeTelemetryCommandFailed",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Resource monitor command '${this.operation}' failed.`;
  }
}

export class NativeTelemetryUnavailable extends Schema.TaggedError<NativeTelemetryUnavailable>()(
  "NativeTelemetryUnavailable",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Resource monitor is unavailable: ${this.reason}`;
  }
}

export type NativeTelemetryClientError =
  | HostConnection.HostUnavailable
  | NativeTelemetryHandshakeTimedOut
  | NativeTelemetryRequestTimedOut
  | NativeTelemetryCommandFailed
  | NativeTelemetryUnavailable;

export interface NativeTelemetryClientHealth {
  readonly status: ResourceTelemetrySourceStatus;
  readonly hello: Option.Option<ResourceMonitorHelloEvent>;
  readonly lastSampleAt: Option.Option<DateTime.Utc>;
  readonly lastError: Option.Option<string>;
  readonly restartCount: number;
  readonly sampleIntervalMs: number;
}

export interface NativeTelemetrySnapshot {
  readonly generation: number;
  readonly snapshot: ResourceMonitorSnapshotEvent;
}

export class NativeTelemetryClient extends Context.Service<
  NativeTelemetryClient,
  {
    readonly capabilities: Effect.Effect<ResourceMonitorCapabilities, NativeTelemetryClientError>;
    readonly snapshots: Stream.Stream<NativeTelemetrySnapshot, NativeTelemetryClientError>;
    readonly readHistory: (
      windowMs: number,
    ) => Effect.Effect<ReadonlyArray<ResourceMonitorSnapshotEvent>, NativeTelemetryClientError>;
    readonly setExternalProcesses: (
      processes: ReadonlyArray<ResourceMonitorExternalProcess>,
    ) => Effect.Effect<void, NativeTelemetryClientError>;
    readonly setHostPowerState: (
      snapshot: HostPowerSnapshot,
    ) => Effect.Effect<void, NativeTelemetryClientError>;
    readonly sampleNow: Effect.Effect<NativeTelemetrySnapshot, NativeTelemetryClientError>;
    readonly processFootprints?: Effect.Effect<
      ReadonlyArray<ResourceMonitorProcessTableEntry>,
      NativeTelemetryClientError
    >;
    readonly processIdentities?: Effect.Effect<
      ReadonlyArray<ResourceMonitorProcessTableEntry>,
      NativeTelemetryClientError
    >;
    readonly processTable: Effect.Effect<
      ReadonlyArray<ResourceMonitorProcessTableEntry>,
      NativeTelemetryClientError
    >;
    /** macOS pressure level (1, 2 or 4), or null where the sidecar cannot read it. */
    readonly memoryPressureLevel: Effect.Effect<number | null, NativeTelemetryClientError>;
    readonly retry: Effect.Effect<boolean>;
    readonly health: Effect.Effect<NativeTelemetryClientHealth>;
    readonly subscribeHealth: Effect.Effect<
      {
        readonly latest: NativeTelemetryClientHealth;
        readonly changes: Stream.Stream<NativeTelemetryClientHealth>;
      },
      never,
      Scope.Scope
    >;
  }
>()("xcode/resourceTelemetry/NativeTelemetryClient") {}

interface ClientState {
  readonly status: ResourceTelemetrySourceStatus;
  readonly link: Option.Option<MonitorLink>;
  readonly hello: Option.Option<ResourceMonitorHelloEvent>;
  readonly lastSampleAt: Option.Option<DateTime.Utc>;
  readonly lastError: Option.Option<string>;
  readonly restartCount: number;
}

export interface CollectionControl {
  readonly hostPower: HostPowerSnapshot;
  readonly liveSubscriberCount: number;
  readonly sampleIntervalMs: number;
}

interface PendingHistoryRequest {
  readonly deferred: Deferred.Deferred<
    ReadonlyArray<ResourceMonitorSnapshotEvent>,
    NativeTelemetryClientError
  >;
  readonly snapshots: Array<ResourceMonitorSnapshotEvent>;
  readonly reseed: boolean;
}

// The helper starts each connection's monitor with empty history and, once streaming, sends
// every sample it records, so this ring equals its HistoryRecorder. A sequence gap drops it until one full
// sidecar read reseeds it; a byte eviction (our estimate counts UTF-16) drops it for good.
interface NativeHistoryRing {
  readonly generation: number;
  readonly status: "exact" | "gap" | "overBudget";
  readonly lastSequence: number | undefined;
  readonly snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>;
  readonly entries: number;
  readonly bytes: number;
  // While gapped, the one in-flight full read every caller shares.
  readonly reseedRequest?: Deferred.Deferred<
    ReadonlyArray<ResourceMonitorSnapshotEvent>,
    NativeTelemetryClientError
  >;
}

type HistoryReadRole =
  | { readonly _tag: "read" | "reseed" }
  | { readonly _tag: "cached"; readonly snapshots: NativeHistoryRing["snapshots"] }
  | { readonly _tag: "follow"; readonly deferred: NonNullable<NativeHistoryRing["reseedRequest"]> };

function emptyHistoryRing(
  generation: number,
  status: NativeHistoryRing["status"],
  lastSequence: number | undefined,
): NativeHistoryRing {
  return { generation, status, lastSequence, snapshots: [], entries: 0, bytes: 0 };
}

function snapshotEntryCount(snapshot: ResourceMonitorSnapshotEvent): number {
  return snapshot.processes.length + (snapshot.externalProcesses?.length ?? 0);
}

function estimatedSnapshotHistoryBytes(snapshot: ResourceMonitorSnapshotEvent): number {
  let bytes = 256 + (snapshot.externalProcesses?.length ?? 0) * 64;
  for (const process of snapshot.processes) {
    bytes += 256 + (process.name.length + process.command.length + process.status.length) * 2;
  }
  return bytes;
}

function appendHistorySnapshot(
  ring: NativeHistoryRing,
  generation: number,
  event: ResourceMonitorSnapshotEvent,
): NativeHistoryRing {
  if (ring.generation !== generation || ring.status !== "exact") return ring;
  if (ring.lastSequence !== undefined && event.sequence !== ring.lastSequence + 1) {
    return emptyHistoryRing(generation, "gap", 0);
  }
  const { requestId: _requestId, ...snapshot } = event;
  const nowMs = snapshot.sampledAtUnixMs;
  // Mirrors HistoryRecorder: after a clock rollback, samples from the future are dropped.
  let retained =
    (ring.snapshots.at(-1)?.sampledAtUnixMs ?? 0) > nowMs
      ? ring.snapshots.filter((previous) => previous.sampledAtUnixMs <= nowMs)
      : ring.snapshots;
  let entries = snapshotEntryCount(snapshot);
  let bytes = estimatedSnapshotHistoryBytes(snapshot);
  if (retained === ring.snapshots) {
    entries += ring.entries;
    bytes += ring.bytes;
  } else {
    for (const previous of retained) {
      entries += snapshotEntryCount(previous);
      bytes += estimatedSnapshotHistoryBytes(previous);
    }
  }
  retained = [...retained, snapshot];
  const cutoffMs = nowMs - HISTORY_RETENTION_MS;
  let start = 0;
  while (start < retained.length) {
    const oldest = retained[start]!;
    const evict =
      oldest.sampledAtUnixMs < cutoffMs ||
      retained.length - start > MAX_HISTORY_SNAPSHOTS ||
      entries > MAX_HISTORY_RETAINED_ENTRIES;
    if (!evict) {
      if (bytes > MAX_HISTORY_RETAINED_BYTES) return emptyHistoryRing(generation, "overBudget", 0);
      break;
    }
    entries -= snapshotEntryCount(oldest);
    bytes -= estimatedSnapshotHistoryBytes(oldest);
    start += 1;
  }
  return {
    generation,
    status: "exact",
    lastSequence: snapshot.sequence,
    snapshots: start > 0 ? retained.slice(start) : retained,
    entries,
    bytes,
  };
}

// Runs in event order: every sample recorded before the sidecar read is in `snapshots`, and
// every later one arrives as a live snapshot after this chunk.
function reseedHistoryRing(
  ring: NativeHistoryRing,
  generation: number,
  snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>,
): NativeHistoryRing {
  if (ring.generation !== generation || ring.status !== "gap") return ring;
  // The sidecar's own trims can leave holes, so its sequences are not checked here.
  let seeded = emptyHistoryRing(generation, "exact", undefined);
  for (const snapshot of snapshots) {
    seeded = appendHistorySnapshot({ ...seeded, lastSequence: undefined }, generation, snapshot);
  }
  return seeded;
}

function sliceHistoryWindow(
  snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>,
  windowMs: number,
  nowMs: number,
): ReadonlyArray<ResourceMonitorSnapshotEvent> {
  const startedAtMs = nowMs - Math.min(Math.max(0, Math.round(windowMs)), HISTORY_RETENTION_MS);
  return snapshots.filter(
    (snapshot) => snapshot.sampledAtUnixMs >= startedAtMs && snapshot.sampledAtUnixMs <= nowMs,
  );
}

const initialState: ClientState = {
  status: "starting",
  link: Option.none(),
  hello: Option.none(),
  lastSampleAt: Option.none(),
  lastError: Option.none(),
  restartCount: 0,
};

function toHealth(state: ClientState, sampleIntervalMs: number): NativeTelemetryClientHealth {
  return {
    status: state.status,
    hello: state.hello,
    lastSampleAt: state.lastSampleAt,
    lastError: state.lastError,
    restartCount: state.restartCount,
    sampleIntervalMs,
  };
}

function isThermallyConstrained(snapshot: HostPowerSnapshot): boolean {
  return snapshot.thermalState === "serious" || snapshot.thermalState === "critical";
}

// Without a live subscriber the sidecar does not sample on a timer, so an idle server
// never walks the process table. History then covers only time with a subscriber.
function resolveNativeSampleIntervalMs(
  snapshot: HostPowerSnapshot,
  liveSubscriberCount: number,
): number {
  if (liveSubscriberCount === 0) return IDLE_SAMPLE_INTERVAL_MS;
  if (snapshot.stale || snapshot.source === "unknown") return SAMPLE_INTERVAL_MS;
  if (
    snapshot.suspended ||
    snapshot.locked === "true" ||
    snapshot.lowPowerMode === "true" ||
    isThermallyConstrained(snapshot)
  ) {
    return CONSTRAINED_SAMPLE_INTERVAL_MS;
  }
  if (snapshot.onBattery === "true") return BATTERY_SAMPLE_INTERVAL_MS;
  return SAMPLE_INTERVAL_MS;
}

// Desktop power samples also commit control state; avoid a span for each sample.
const commitCollectionControlUpdate = Effect.fnUntraced(function* <E, R>(
  desiredState: Ref.Ref<CollectionControl>,
  appliedState: Ref.Ref<CollectionControl>,
  update: (current: CollectionControl) => CollectionControl,
  apply: (previous: CollectionControl, next: CollectionControl) => Effect.Effect<void, E, R>,
): Effect.fn.Return<readonly [CollectionControl, CollectionControl], E, R> {
  const [previousDesired, next] = yield* Ref.modify(desiredState, (previous) => {
    const next = update(previous);
    return [[previous, next] as const, next];
  });
  const previousApplied = yield* Ref.get(appliedState);
  yield* apply(previousApplied, next);
  yield* Ref.set(appliedState, next);
  return [previousDesired, next] as const;
});

function synchronizeCollectionControlOnStart<E1, R1, E2, R2>(
  mutex: Semaphore.Semaphore,
  desiredState: Ref.Ref<CollectionControl>,
  appliedState: Ref.Ref<CollectionControl>,
  apply: (control: CollectionControl) => Effect.Effect<void, E1, R1>,
  markReady: Effect.Effect<void, E2, R2>,
) {
  return mutex.withPermits(1)(
    Effect.gen(function* () {
      const control = yield* Ref.get(desiredState);
      yield* apply(control);
      yield* Ref.set(appliedState, control);
      yield* markReady;
      return control;
    }),
  );
}

function canCommandNativeTelemetrySidecar(
  status: ResourceTelemetrySourceStatus,
  hasLink: boolean,
): boolean {
  return hasLink && (status === "healthy" || status === "degraded");
}

function requestProcessTable<A, E>(
  write: Effect.Effect<void, E>,
  response: Deferred.Deferred<A, E>,
  timeout: Duration.Duration,
) {
  return write.pipe(
    Effect.andThen(Deferred.await(response)),
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new NativeTelemetryRequestTimedOut({
            operation: "processTable",
            timeoutMs: Duration.toMillis(timeout),
          }),
        ),
    }),
  );
}

interface MonitorLink extends Pick<HostLink, "onMonitorEvent" | "onClose"> {
  readonly send: (command: ResourceMonitorCommand) => void;
}

export interface MonitorHost extends Pick<
  HostConnection.HostConnection["Service"],
  "address" | "state" | "retry"
> {
  readonly links: Stream.Stream<MonitorLink>;
}

export const makeWithHost = Effect.fn("resourceTelemetry.nativeTelemetryClient.make")(function* (
  host: MonitorHost,
) {
  const random = yield* SecureRandom.SecureRandom;
  const initializedAt = yield* DateTime.now;
  const state = yield* Ref.make(initialState);
  const collectionControl = yield* Ref.make<CollectionControl>({
    hostPower: {
      source: "unknown",
      idle: "unknown",
      idleSeconds: null,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: true,
      updatedAt: initializedAt,
    },
    liveSubscriberCount: 0,
    sampleIntervalMs: IDLE_SAMPLE_INTERVAL_MS,
  });
  const appliedCollectionControl = yield* Ref.make(yield* Ref.get(collectionControl));
  const externalProcesses = yield* Ref.make<ReadonlyArray<ResourceMonitorExternalProcess>>([]);
  const pendingSamples = yield* Ref.make(
    new Map<string, Deferred.Deferred<NativeTelemetrySnapshot, NativeTelemetryClientError>>(),
  );
  const pendingProcessTables = yield* Ref.make(
    new Map<
      string,
      Deferred.Deferred<ReadonlyArray<ResourceMonitorProcessTableEntry>, NativeTelemetryClientError>
    >(),
  );
  const pendingPressureLevels = yield* Ref.make(
    new Map<string, Deferred.Deferred<number | null, NativeTelemetryClientError>>(),
  );
  const pendingHistories = yield* Ref.make(new Map<string, PendingHistoryRequest>());
  const historyRing = yield* Ref.make(emptyHistoryRing(-1, "gap", 0));
  const snapshots = yield* PubSub.sliding<NativeTelemetrySnapshot>(8);
  const healthChanges = yield* PubSub.sliding<NativeTelemetryClientHealth>(4);
  const controlMutex = yield* Semaphore.make(1);
  const currentHealth = Effect.all([Ref.get(state), Ref.get(collectionControl)]).pipe(
    Effect.map(([current, control]) => toHealth(current, control.sampleIntervalMs)),
  );
  const publishHealth = currentHealth.pipe(
    Effect.flatMap((health) => PubSub.publish(healthChanges, health)),
    Effect.asVoid,
  );

  const failPending = Effect.fn("NativeTelemetryClient.failPending")(function* (
    error: NativeTelemetryClientError,
  ) {
    const samples = yield* Ref.getAndSet(pendingSamples, new Map());
    const processTables = yield* Ref.getAndSet(pendingProcessTables, new Map());
    const pressureLevels = yield* Ref.getAndSet(pendingPressureLevels, new Map());
    const histories = yield* Ref.getAndSet(pendingHistories, new Map());
    yield* Ref.set(historyRing, emptyHistoryRing(-1, "gap", 0));
    yield* Effect.forEach(samples.values(), (deferred) => Deferred.fail(deferred, error), {
      discard: true,
    });
    yield* Effect.forEach(processTables.values(), (deferred) => Deferred.fail(deferred, error), {
      discard: true,
    });
    yield* Effect.forEach(pressureLevels.values(), (deferred) => Deferred.fail(deferred, error), {
      discard: true,
    });
    yield* Effect.forEach(histories.values(), (request) => Deferred.fail(request.deferred, error), {
      discard: true,
    });
  });

  const writeCommand = (
    link: MonitorLink,
    command: ResourceMonitorCommand,
  ): Effect.Effect<void, NativeTelemetryClientError> =>
    Effect.try({
      try: () => link.send(command),
      catch: (cause) => new NativeTelemetryCommandFailed({ operation: command.type, cause }),
    });

  const processEvent = (
    event: ResourceMonitorEvent,
    helloDeferred: Deferred.Deferred<ResourceMonitorHelloEvent>,
    generation: number,
  ): Effect.Effect<void, NativeTelemetryClientError> => {
    switch (event.type) {
      case "hello":
        return Ref.update(state, (current) => ({
          ...current,
          status: "starting" as const,
          hello: Option.some(event),
          lastError: Option.none(),
        })).pipe(
          Effect.andThen(publishHealth),
          Effect.andThen(Deferred.succeed(helloDeferred, event)),
          Effect.asVoid,
        );
      case "snapshot":
        return Effect.gen(function* () {
          const nativeSnapshot = {
            generation,
            snapshot: event,
          } satisfies NativeTelemetrySnapshot;
          const sampledAt = DateTime.makeUnsafe(event.sampledAtUnixMs);
          const healthChanged = yield* Ref.modify(state, (current) => [
            current.status !== "healthy" || Option.isSome(current.lastError),
            {
              ...current,
              status: "healthy" as const,
              lastSampleAt: Option.some(sampledAt),
              lastError: Option.none(),
            },
          ]);
          if (healthChanged) yield* publishHealth;
          // Before publish, so a subscriber that saw this snapshot finds it in readHistory.
          yield* Ref.update(historyRing, (ring) => appendHistorySnapshot(ring, generation, event));
          yield* PubSub.publish(snapshots, nativeSnapshot);
          if (event.requestId) {
            const deferred = yield* Ref.modify(pendingSamples, (pending) => {
              const next = new Map(pending);
              const current = next.get(event.requestId!);
              next.delete(event.requestId!);
              return [Option.fromUndefinedOr(current), next];
            });
            if (Option.isSome(deferred)) {
              yield* Deferred.succeed(deferred.value, nativeSnapshot);
            }
          }
        });
      case "processTable":
        return Ref.modify(pendingProcessTables, (pending) => {
          const next = new Map(pending);
          const deferred = next.get(event.requestId);
          next.delete(event.requestId);
          return [Option.fromUndefinedOr(deferred), next] as const;
        }).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (deferred) => Deferred.succeed(deferred, event.processes),
            }),
          ),
          Effect.asVoid,
        );
      case "memoryPressure":
        return Ref.modify(pendingPressureLevels, (pending) => {
          const next = new Map(pending);
          const deferred = next.get(event.requestId);
          next.delete(event.requestId);
          return [Option.fromUndefinedOr(deferred), next] as const;
        }).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (deferred) => Deferred.succeed(deferred, event.level),
            }),
          ),
          Effect.asVoid,
        );
      case "historyChunk":
        return Effect.gen(function* () {
          const latestSnapshot = event.snapshots.at(-1);
          const healthChanged = yield* Ref.modify(state, (current) => [
            current.status !== "healthy" || Option.isSome(current.lastError),
            {
              ...current,
              status: "healthy" as const,
              lastSampleAt: latestSnapshot
                ? Option.some(DateTime.makeUnsafe(latestSnapshot.sampledAtUnixMs))
                : current.lastSampleAt,
              lastError: Option.none(),
            },
          ]);
          if (healthChanged) yield* publishHealth;
          const completed = yield* Ref.modify(pendingHistories, (pending) => {
            const request = pending.get(event.requestId);
            if (!request) return [Option.none(), pending] as const;
            request.snapshots.push(...event.snapshots);
            if (event.done) {
              const next = new Map(pending);
              next.delete(event.requestId);
              return [Option.some(request), next] as const;
            }
            return [Option.none(), pending] as const;
          });
          if (Option.isSome(completed)) {
            if (completed.value.reseed) {
              yield* Ref.update(historyRing, (ring) =>
                reseedHistoryRing(ring, generation, completed.value.snapshots),
              );
            }
            yield* Deferred.succeed(completed.value.deferred, completed.value.snapshots);
          }
        });
      case "error":
        return Ref.update(state, (current) => ({
          ...current,
          status: "degraded" as const,
          lastError: Option.some(event.message),
        })).pipe(
          Effect.andThen(publishHealth),
          Effect.andThen(
            event.recoverable
              ? Effect.void
              : Effect.fail(
                  new NativeTelemetryCommandFailed({
                    operation: event.code,
                    cause: event.message,
                  }),
                ),
          ),
        );
    }
  };

  const monitorEvents = (link: MonitorLink) =>
    Stream.callback<ResourceMonitorEvent>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => link.onMonitorEvent((event) => Queue.offerUnsafe(queue, event))),
        (off) => Effect.sync(off),
      ),
    );

  const awaitClose = (link: MonitorLink) =>
    Effect.callback<void>((resume) => {
      const off = link.onClose(() => resume(Effect.void));
      return Effect.sync(off);
    });

  // The host connection owns the helper's lifetime; this only follows each new connection.
  const runLink = (link: MonitorLink): Effect.Effect<void, NativeTelemetryClientError> =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* Ref.update(state, (current) => ({
          ...current,
          status: "starting" as const,
          link: Option.some(link),
          hello: Option.none(),
        }));
        yield* publishHealth;
        const generation = (yield* Ref.get(state)).restartCount;
        yield* Ref.set(historyRing, emptyHistoryRing(generation, "exact", 0));
        const helloDeferred = yield* Deferred.make<ResourceMonitorHelloEvent>();
        const events = yield* monitorEvents(link).pipe(
          Stream.runForEach((event) => processEvent(event, helloDeferred, generation)),
          Effect.forkScoped,
        );
        const hello = yield* Deferred.await(helloDeferred).pipe(
          Effect.timeoutOrElse({
            duration: HANDSHAKE_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new NativeTelemetryHandshakeTimedOut({
                  timeoutMs: Duration.toMillis(HANDSHAKE_TIMEOUT),
                }),
              ),
          }),
        );
        yield* synchronizeCollectionControlOnStart(
          controlMutex,
          collectionControl,
          appliedCollectionControl,
          (control) =>
            Effect.gen(function* () {
              if (control.liveSubscriberCount > 0) {
                yield* writeCommand(link, {
                  type: "setStreaming",
                  enabled: true,
                });
              }
              yield* writeCommand(link, {
                type: "configure",
                rootPid: process.pid,
                sampleIntervalMs: control.sampleIntervalMs,
                externalProcesses: [...(yield* Ref.get(externalProcesses))],
              });
            }),
          Ref.update(state, (current) => ({
            ...current,
            status: "healthy" as const,
            hello: Option.some(hello),
          })).pipe(Effect.andThen(publishHealth)),
        );
        yield* Effect.raceFirst(awaitClose(link), Fiber.join(events));
      }),
    );

  const markDown = Effect.fn("NativeTelemetryClient.markDown")(function* (
    reason: string,
    retrying: boolean,
  ) {
    yield* Ref.update(state, (current) => ({
      ...current,
      status: retrying ? ("degraded" as const) : ("unavailable" as const),
      link: Option.none(),
      hello: Option.none(),
      lastError: Option.some(reason),
    }));
    yield* publishHealth;
    yield* failPending(new HostConnection.HostUnavailable({ address: host.address, reason }));
  });

  yield* host.links.pipe(
    Stream.runForEach((link) =>
      runLink(link).pipe(
        Effect.catch((error) =>
          // A monitor failure on a live connection waits for that connection to end.
          markDown(error.message, true).pipe(Effect.andThen(awaitClose(link))),
        ),
        Effect.ensuring(
          Ref.update(state, (current) => ({
            ...current,
            link: Option.none(),
            restartCount: current.restartCount + 1,
          })),
        ),
      ),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : markDown("Resource monitor supervisor stopped unexpectedly.", false).pipe(
            Effect.andThen(
              Effect.logWarning("Resource monitor supervisor failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
    ),
    Effect.forkScoped,
  );

  yield* host.state.pipe(
    Stream.runForEach((current) =>
      current.status === "down" ? markDown(current.reason, current.retrying) : Effect.void,
    ),
    Effect.forkScoped,
  );

  // Desktop power samples reach this even when the control state has not changed.
  const applyCollectionControl = Effect.fnUntraced(function* (
    previous: CollectionControl,
    next: CollectionControl,
  ) {
    const current = yield* Ref.get(state);
    if (canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) {
      const link = Option.getOrThrow(current.link);
      const wasStreaming = previous.liveSubscriberCount > 0;
      const isStreaming = next.liveSubscriberCount > 0;
      if (!wasStreaming && isStreaming) {
        yield* writeCommand(link, {
          type: "setStreaming",
          enabled: true,
        });
      }
      if (previous.sampleIntervalMs !== next.sampleIntervalMs) {
        yield* writeCommand(link, {
          type: "setSampleInterval",
          sampleIntervalMs: next.sampleIntervalMs,
        });
      }
      if (wasStreaming && !isStreaming) {
        yield* writeCommand(link, {
          type: "setStreaming",
          enabled: false,
        });
      }
    }
  });

  const updateCollectionControl = (update: (current: CollectionControl) => CollectionControl) =>
    controlMutex.withPermits(1)(
      commitCollectionControlUpdate(
        collectionControl,
        appliedCollectionControl,
        update,
        applyCollectionControl,
      ).pipe(Effect.ensuring(publishHealth), Effect.asVoid),
    );

  const setHostPowerState: NativeTelemetryClient["Service"]["setHostPowerState"] = (hostPower) =>
    updateCollectionControl((current) => ({
      ...current,
      hostPower,
      sampleIntervalMs: resolveNativeSampleIntervalMs(hostPower, current.liveSubscriberCount),
    }));

  const changeLiveSubscriberCount = Effect.fn(
    "resourceTelemetry.nativeTelemetryClient.changeLiveSubscriberCount",
  )(function* (delta: 1 | -1) {
    yield* updateCollectionControl((current) => {
      const liveSubscriberCount = Math.max(0, current.liveSubscriberCount + delta);
      return {
        ...current,
        liveSubscriberCount,
        sampleIntervalMs: resolveNativeSampleIntervalMs(current.hostPower, liveSubscriberCount),
      };
    });
  });

  const liveSnapshots = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(snapshots);
      yield* Effect.acquireRelease(changeLiveSubscriberCount(1), () =>
        changeLiveSubscriberCount(-1).pipe(Effect.ignore),
      );
      return Stream.fromSubscription(subscription);
    }),
  );

  // Desktop telemetry refreshes this process set on every sample.
  const setExternalProcesses: NativeTelemetryClient["Service"]["setExternalProcesses"] =
    Effect.fnUntraced(function* (processes) {
      yield* Ref.set(externalProcesses, [...processes]);
      const current = yield* Ref.get(state);
      if (!canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) return;
      yield* writeCommand(Option.getOrThrow(current.link), {
        type: "setExternalProcesses",
        processes: [...processes],
      });
    });

  const awaitHistoryResponse = (
    deferred: Deferred.Deferred<
      ReadonlyArray<ResourceMonitorSnapshotEvent>,
      NativeTelemetryClientError
    >,
  ) =>
    Deferred.await(deferred).pipe(
      Effect.timeoutOption(HISTORY_REQUEST_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new NativeTelemetryRequestTimedOut({
                operation: "readHistory",
                timeoutMs: Duration.toMillis(HISTORY_REQUEST_TIMEOUT),
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  // A failed shared read must not strand its followers or block the next retry.
  const releaseReseed = (
    deferred: Deferred.Deferred<
      ReadonlyArray<ResourceMonitorSnapshotEvent>,
      NativeTelemetryClientError
    >,
    error: NativeTelemetryClientError,
  ) =>
    Ref.update(historyRing, (ring) => {
      if (ring.reseedRequest !== deferred) return ring;
      const { reseedRequest: _released, ...released } = ring;
      return released;
    }).pipe(Effect.andThen(Deferred.fail(deferred, error)));

  const readHistory: NativeTelemetryClient["Service"]["readHistory"] = Effect.fn(
    "NativeTelemetryClient.readHistory",
  )(function* (windowMs) {
    const current = yield* Ref.get(state);
    if (!canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) {
      return yield* new NativeTelemetryUnavailable({
        reason: Option.getOrElse(current.lastError, () => "sidecar is not running"),
      });
    }
    const requestId = yield* random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new NativeTelemetryCommandFailed({
            operation: "createHistoryRequestId",
            cause,
          }),
      ),
    );
    const deferred = yield* Deferred.make<
      ReadonlyArray<ResourceMonitorSnapshotEvent>,
      NativeTelemetryClientError
    >();
    const role = yield* Ref.modify(
      historyRing,
      (ring): readonly [HistoryReadRole, NativeHistoryRing] => {
        if (ring.generation !== current.restartCount || ring.status === "overBudget") {
          return [{ _tag: "read" }, ring];
        }
        if (ring.status === "exact") {
          return [{ _tag: "cached", snapshots: ring.snapshots }, ring];
        }
        if (ring.reseedRequest) {
          return [{ _tag: "follow", deferred: ring.reseedRequest }, ring];
        }
        return [{ _tag: "reseed" }, { ...ring, reseedRequest: deferred }];
      },
    );
    if (role._tag === "cached" || role._tag === "follow") {
      const snapshots =
        role._tag === "cached" ? role.snapshots : yield* awaitHistoryResponse(role.deferred);
      return sliceHistoryWindow(snapshots, windowMs, DateTime.toEpochMillis(yield* DateTime.now));
    }
    const reseed = role._tag === "reseed";
    yield* Ref.update(pendingHistories, (pending) => {
      const next = new Map(pending);
      next.set(requestId, { deferred, snapshots: [], reseed });
      return next;
    });
    const fetched = yield* writeCommand(Option.getOrThrow(current.link), {
      type: "readHistory",
      requestId,
      windowMs: reseed ? HISTORY_RETENTION_MS : Math.max(0, Math.round(windowMs)),
    }).pipe(
      Effect.andThen(awaitHistoryResponse(deferred)),
      Effect.tapError((error) => releaseReseed(deferred, error)),
      Effect.onInterrupt(() =>
        releaseReseed(
          deferred,
          new NativeTelemetryUnavailable({ reason: "history read was interrupted" }),
        ),
      ),
      Effect.ensuring(
        Ref.update(pendingHistories, (pending) => {
          const next = new Map(pending);
          next.delete(requestId);
          return next;
        }),
      ),
    );
    return reseed
      ? sliceHistoryWindow(fetched, windowMs, DateTime.toEpochMillis(yield* DateTime.now))
      : fetched;
  });

  const sampleNow: NativeTelemetryClient["Service"]["sampleNow"] = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    if (!canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) {
      return yield* new NativeTelemetryUnavailable({
        reason: Option.getOrElse(current.lastError, () => "sidecar is not running"),
      });
    }

    const requestId = yield* random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new NativeTelemetryCommandFailed({
            operation: "createRequestId",
            cause,
          }),
      ),
    );
    const deferred = yield* Deferred.make<NativeTelemetrySnapshot, NativeTelemetryClientError>();
    yield* Ref.update(pendingSamples, (pending) => {
      const next = new Map(pending);
      next.set(requestId, deferred);
      return next;
    });
    return yield* writeCommand(Option.getOrThrow(current.link), {
      type: "sampleNow",
      requestId,
    }).pipe(
      Effect.andThen(
        Deferred.await(deferred).pipe(
          Effect.timeoutOption(SAMPLE_REQUEST_TIMEOUT),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new NativeTelemetryRequestTimedOut({
                    operation: "sampleNow",
                    timeoutMs: Duration.toMillis(SAMPLE_REQUEST_TIMEOUT),
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
      ),
      Effect.ensuring(
        Ref.update(pendingSamples, (pending) => {
          const next = new Map(pending);
          next.delete(requestId);
          return next;
        }),
      ),
    );
  });

  const processTable = Effect.fnUntraced(function* (mode: "basic" | "identities" | "footprints") {
    const current = yield* Ref.get(state);
    if (!canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) {
      return yield* new NativeTelemetryUnavailable({
        reason: Option.getOrElse(current.lastError, () => "sidecar is not running"),
      });
    }

    const capabilities = Option.getOrUndefined(current.hello)?.capabilities;
    if (mode === "footprints" && !capabilities?.processFootprints) {
      return yield* new NativeTelemetryUnavailable({ reason: "process footprints unavailable" });
    }
    if (mode !== "basic" && !capabilities?.processIdentities) {
      return yield* new NativeTelemetryUnavailable({ reason: "process identities unavailable" });
    }

    // A busy monitor must leave time for the cleanup tracker's ps fallback.
    const timeout =
      mode === "identities"
        ? Duration.millis(250)
        : mode === "footprints"
          ? MEMORY_PRESSURE_REQUEST_TIMEOUT
          : PROCESS_TABLE_REQUEST_TIMEOUT;
    const requestId = yield* random
      .uuidV4()
      .pipe(
        Effect.mapError(
          (cause) => new NativeTelemetryCommandFailed({ operation: "createRequestId", cause }),
        ),
      );
    const deferred = yield* Deferred.make<
      ReadonlyArray<ResourceMonitorProcessTableEntry>,
      NativeTelemetryClientError
    >();
    yield* Ref.update(pendingProcessTables, (pending) => {
      const next = new Map(pending);
      next.set(requestId, deferred);
      return next;
    });
    const write = writeCommand(Option.getOrThrow(current.link), {
      type: "processTable",
      ...(mode !== "basic" ? { identities: true } : {}),
      ...(mode === "footprints" ? { footprints: true } : {}),
      requestId,
    });
    return yield* requestProcessTable(write, deferred, timeout).pipe(
      Effect.ensuring(
        Ref.update(pendingProcessTables, (pending) => {
          const next = new Map(pending);
          next.delete(requestId);
          return next;
        }),
      ),
    );
  });

  const memoryPressureLevel: NativeTelemetryClient["Service"]["memoryPressureLevel"] = Effect.gen(
    function* () {
      const current = yield* Ref.get(state);
      if (!canCommandNativeTelemetrySidecar(current.status, Option.isSome(current.link))) {
        return yield* new NativeTelemetryUnavailable({
          reason: Option.getOrElse(current.lastError, () => "sidecar is not running"),
        });
      }
      const requestId = yield* random.uuidV4().pipe(
        Effect.mapError(
          (cause) =>
            new NativeTelemetryCommandFailed({
              operation: "createRequestId",
              cause,
            }),
        ),
      );
      const deferred = yield* Deferred.make<number | null, NativeTelemetryClientError>();
      yield* Ref.update(pendingPressureLevels, (pending) =>
        new Map(pending).set(requestId, deferred),
      );
      // The timeout covers the write too: another command can hold the pipe under backpressure.
      return yield* writeCommand(Option.getOrThrow(current.link), {
        type: "memoryPressure",
        requestId,
      }).pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOrElse({
          duration: MEMORY_PRESSURE_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new NativeTelemetryRequestTimedOut({
                operation: "memoryPressure",
                timeoutMs: Duration.toMillis(MEMORY_PRESSURE_REQUEST_TIMEOUT),
              }),
            ),
        }),
        Effect.ensuring(
          Ref.update(pendingPressureLevels, (pending) => {
            const next = new Map(pending);
            next.delete(requestId);
            return next;
          }),
        ),
      );
    },
  );

  const health = currentHealth;

  return NativeTelemetryClient.of({
    capabilities: Ref.get(state).pipe(
      Effect.flatMap((current) =>
        Option.match(current.hello, {
          onNone: () =>
            Effect.fail(
              new NativeTelemetryUnavailable({
                reason: Option.getOrElse(current.lastError, () => "handshake is incomplete"),
              }),
            ),
          onSome: (hello) => Effect.succeed(hello.capabilities),
        }),
      ),
    ),
    snapshots: liveSnapshots,
    readHistory,
    setExternalProcesses,
    setHostPowerState,
    sampleNow,
    processTable: processTable("basic"),
    processIdentities: processTable("identities"),
    processFootprints: processTable("footprints"),
    memoryPressureLevel,
    retry: host.retry,
    health,
    subscribeHealth: subscribeBeforeSnapshotWithoutMutex(healthChanges, health),
  });
});

export const layer = Layer.effect(
  NativeTelemetryClient,
  Effect.flatMap(HostConnection.HostConnection, makeWithHost),
);

export const layerTest = (
  overrides: Partial<NativeTelemetryClient["Service"]> = {},
): Layer.Layer<NativeTelemetryClient> => {
  const health =
    overrides.health ??
    Effect.succeed({
      status: "unavailable" as const,
      hello: Option.none<ResourceMonitorHelloEvent>(),
      lastSampleAt: Option.none<DateTime.Utc>(),
      lastError: Option.some("Resource monitor test implementation is unavailable."),
      restartCount: 0,
      sampleIntervalMs: IDLE_SAMPLE_INTERVAL_MS,
    });
  return Layer.succeed(
    NativeTelemetryClient,
    NativeTelemetryClient.of({
      capabilities: Effect.succeed({
        cumulativeCpuTime: true,
        currentCpuPercent: true,
        residentMemory: true,
        virtualMemory: true,
        ioBytes: true,
        processStartTime: true,
        processTree: true,
      }),
      snapshots: Stream.empty,
      readHistory: Effect.fn("NativeTelemetryClient.readHistory")(function () {
        return Effect.fail(
          new NativeTelemetryUnavailable({
            reason: "No resource monitor history was configured for this test.",
          }),
        );
      }),
      setExternalProcesses: Effect.fn("NativeTelemetryClient.setExternalProcesses")(function () {
        return Effect.void;
      }),
      setHostPowerState: Effect.fn("NativeTelemetryClient.setHostPowerState")(function () {
        return Effect.void;
      }),
      sampleNow: Effect.fail(
        new NativeTelemetryUnavailable({
          reason: "No resource monitor sample was configured for this test.",
        }),
      ),
      processTable: Effect.fail(
        new NativeTelemetryUnavailable({
          reason: "No resource monitor process table was configured for this test.",
        }),
      ),
      memoryPressureLevel: Effect.succeed(null),
      retry: Effect.succeed(false),
      health,
      subscribeHealth:
        overrides.subscribeHealth ??
        health.pipe(
          Effect.map((initial) => ({
            latest: initial,
            changes: Stream.empty,
          })),
        ),
      ...overrides,
    }),
  );
};
