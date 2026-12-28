import type { SourceControlProviderKind } from "@xcode/contracts";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@xcode/source-control-core/server/driver";
import * as SourceControlRateLimit from "@xcode/source-control-core/server/SourceControlRateLimit";
import * as GitHubDriver from "@xcode/source-control-github/server/driver";
import * as GitHubIssueApi from "@xcode/source-control-github/server/GitHubIssueApi";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

/** Every host's driver, built on first use. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  {
    /** In the shared registry's order, which is the order hosts are listed and probed in. */
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
    /** Null for a kind this server has no driver for. */
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlDriverInstance | null>;
    /** The instances built so far, in `kinds` order. */
    readonly loaded: () => ReadonlyArray<SourceControlDriverInstance>;
  }
>()("xcode/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** @public */
export function fromInstances(
  instances: ReadonlyArray<SourceControlDriverInstance>,
): SourceControlDrivers["Service"] {
  const byKind = new Map(instances.map((instance) => [instance.sourceControl.kind, instance]));
  return {
    kinds: [...byKind.keys()],
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    loaded: () => instances,
  };
}

type DriverImport = () => Promise<{ readonly driver: Pick<SourceControlDriver, "make"> }>;

// Each driver is a large module graph, and most servers only ever talk to one host.
const DRIVERS: Readonly<Record<string, DriverImport>> = {
  github: () => import("@xcode/source-control-github/server/driver"),
  "cursor-origin": () => import("@xcode/source-control-cursor-origin/server/driver"),
  gitlab: () => import("@xcode/source-control-gitlab/server/driver"),
  gitcafe: () => import("@xcode/source-control-gitcafe/server/driver"),
  "tanstack-source": () => import("@xcode/source-control-tanstack-source/server/driver"),
  forgejo: () => import("@xcode/source-control-forgejo/server/driver"),
  bitbucket: () => import("@xcode/source-control-bitbucket/server/driver"),
  "bitbucket-data-center": () =>
    import("@xcode/source-control-bitbucket-data-center/server/driver"),
  "azure-devops": () => import("@xcode/source-control-azure-devops/server/driver"),
};

/** @public */
export const DriverLoaders = Context.Reference<Readonly<Record<string, DriverImport>>>(
  "xcode/sourceControl/builtInDrivers/DriverLoaders",
  { defaultValue: () => DRIVERS },
);

/** @public */
export const make = Effect.gen(function* () {
  const driverLoaders = yield* DriverLoaders;
  const serverScope = yield* Effect.scope;
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
    load: DriverImport,
  ) {
    const { driver } = yield* Effect.promise(load);
    // A driver's state lives as long as the server, but an abandoned build leaves nothing behind.
    const scope = yield* Scope.fork(serverScope);
    const instance = yield* driver.make.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    loaded.set(kind, instance);
    return instance;
  });
  const builds = yield* Cache.makeWith(
    (driver: { readonly kind: SourceControlProviderKind; readonly load: DriverImport }) =>
      build(driver.kind, driver.load),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import or build is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const drivers = new Map(
    sourceControlDefinitions.definitions.flatMap(({ kind }) => {
      const load = driverLoaders[kind];
      return load === undefined ? [] : [[kind, { kind, load }] as const];
    }),
  );
  const kinds = [...drivers.keys()];

  return SourceControlDrivers.of({
    kinds,
    get: Effect.fn("SourceControlDrivers.get")(function* (kind) {
      const driver = drivers.get(kind);
      return driver === undefined ? null : yield* Cache.get(builds, driver);
    }),
    loaded: () => kinds.flatMap((kind) => loaded.get(kind) ?? []),
  });
});

// Issue intake runs from startup and shares the GitHub driver's credentials and quota, so GitHub is
// built once here while the other hosts still load on first use.
const makeWithIssueApi = Effect.gen(function* () {
  const loaders = yield* DriverLoaders;
  const github = yield* GitHubDriver.makeWithIssueApi;
  const drivers = yield* make.pipe(
    Effect.provideService(DriverLoaders, {
      ...loaders,
      github: () => Promise.resolve({ driver: { make: Effect.succeed(github.instance) } }),
    }),
  );
  return Context.make(SourceControlDrivers, drivers).pipe(
    Context.add(GitHubIssueApi.GitHubIssueApi, github.issueApi),
  );
});

export const layer = Layer.effectContext(makeWithIssueApi).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
