import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Admission from "./Admission.ts";
import * as Cache from "./Cache.ts";
import * as Cleanup from "./Cleanup.ts";
import * as FreeTier from "./FreeTier.ts";
import * as NativeClients from "./NativeClients.ts";
import * as Savings from "./Savings.ts";
import type { ProtocolBindings } from "./protocolTypes.ts";
import * as Resources from "./resources.ts";

export class Worker extends Cloudflare.Worker<Worker, {}>()("Cache") {}

class RequestUsage extends Context.Service<RequestUsage, FreeTier.Usage>()(
  "@xcode/task-cache/worker/RequestUsage",
) {}

export const layer = Worker.make(
  Resources.cacheName.pipe(
    Effect.map((name) => ({
      name,
      ...(name === "xcode-task-cache" ? { domain: "cache.xcodeapp.dev" } : {}),
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
    })),
  ),
  Effect.gen(function* () {
    const savings = yield* Cloudflare.D1.QueryDatabase(yield* Resources.Savings);
    const database = yield* Cloudflare.D1.QueryDatabase(yield* Resources.Index);
    const artifacts = yield* Cloudflare.R2.ReadWriteBucket(yield* Resources.Artifacts);
    const nativeClients = yield* Cloudflare.R2.ReadWriteBucket(yield* Resources.NativeClients);
    const developerKeys = yield* Config.Redacted("DEVELOPER_KEYS");
    const readerKeys = yield* Config.Redacted("READER_KEYS");
    const reads = yield* Cloudflare.RateLimit("READ_LIMITER", {
      namespaceId: "1001",
      simple: { limit: 600, period: 60 },
    });
    const writes = yield* Cloudflare.RateLimit("STORE_LIMITER", {
      namespaceId: "1002",
      simple: { limit: 600, period: 60 },
    });
    const bindings = Effect.gen(function* () {
      return Cache.Bindings.of({
        INDEX: yield* database.raw,
        ARTIFACTS: FreeTier.countBucket(
          yield* artifacts.raw,
          yield* RequestUsage,
        ) as unknown as ProtocolBindings["ARTIFACTS"],
        GC_BATCH_SIZE: String(Cleanup.batchSize),
        developerKeys: Redacted.value(developerKeys),
        readerKeys: Redacted.value(readerKeys),
        readLimit: yield* reads.raw,
        storeLimit: yield* writes.raw,
      });
    });
    const nativeRuntime = NativeClients.layer.pipe(
      Layer.provide(
        Layer.effect(
          NativeClients.Bindings,
          Effect.gen(function* () {
            return NativeClients.Bindings.of({
              CLIENTS: FreeTier.countBucket(yield* nativeClients.raw, yield* RequestUsage),
              developerKeys: Redacted.value(developerKeys),
              readerKeys: Redacted.value(readerKeys),
              readLimit: yield* reads.raw,
              storeLimit: yield* writes.raw,
              storage: FreeTier.nativeStorage(yield* savings.raw),
            });
          }),
        ),
      ),
    );
    const admission = yield* Admission.Admission.pipe(Effect.provide(Admission.layer));
    const savingsLayer = Savings.layer.pipe(
      Layer.provide(Layer.effect(Savings.Database, savings.raw)),
    );
    const runtime = Cache.layer.pipe(
      Layer.provide([
        Layer.succeed(Admission.Admission, admission),
        Layer.effect(Cache.Bindings, bindings),
        savingsLayer,
      ]),
    );
    // Every R2 call is counted per invocation and added to the month's total afterwards.
    const metered = Effect.fn("TaskCache.metered")(function* <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) {
      const usage = FreeTier.emptyUsage();
      const result = yield* effect.pipe(Effect.provideService(RequestUsage, usage));
      return { result, usage };
    });
    // Each run scans D1 for expired generations; every minute used most of the free daily reads.
    yield* Cloudflare.Workers.cron("0 */6 * * *", () =>
      Effect.gen(function* () {
        const { usage } = yield* metered(Cleanup.run().pipe(Effect.provide(runtime)));
        const db = yield* savings.raw;
        yield* Effect.promise(() => FreeTier.record(db, usage));
      }).pipe(Effect.orDie),
    );
    yield* Cloudflare.Workers.cron("0 * * * *", () =>
      Savings.Savings.pipe(
        Effect.flatMap((savings) => savings.cleanup.pipe(Effect.andThen(savings.emitTotals()))),
        Effect.provide(savingsLayer),
        Effect.orDie,
      ),
    );
    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const context = yield* Cloudflare.Workers.WorkerExecutionContext;
        const path = new URL(request.url).pathname;
        const native = path.startsWith(NativeClients.routePrefix);
        const db = yield* savings.raw;
        if (!path.endsWith("/telemetry")) {
          // Fail closed: without a readable budget, R2 work could run past the free tier.
          const refused = yield* Effect.promise(() =>
            FreeTier.refusal(db).catch((): FreeTier.Refusal => "reads"),
          );
          const writing = native ? request.method !== "GET" : path.endsWith("/store");
          if (refused === "reads" || (refused === "writes" && writing))
            return HttpServerResponse.fromWeb(
              Response.json({ error: "free_tier_budget" }, { status: 503 }),
            );
        }
        const { result, usage } = yield* metered(
          native
            ? NativeClients.NativeClients.pipe(
                Effect.flatMap((clients) => clients.handle(request)),
                Effect.provide(nativeRuntime),
              )
            : Cache.Cache.pipe(
                Effect.flatMap((cache) => cache.handle(request, context.raw)),
                Effect.provide(runtime),
              ),
        );
        context.raw.waitUntil(FreeTier.record(db, usage).catch(() => undefined));
        return HttpServerResponse.fromWeb(result);
      }),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.R2.ReadWriteBucketBinding,
      Cloudflare.Workers.RateLimitBinding,
      Cloudflare.Workers.CronEventSourceLive,
    ]),
  ),
);
// Alchemy's generated Worker entry imports the runtime layer as the default export.
export default layer;
