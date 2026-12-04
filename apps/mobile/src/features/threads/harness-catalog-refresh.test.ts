import { EnvironmentId } from "@xcode/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createHarnessCatalogRefreshRunner,
  harnessCatalogRefreshError,
} from "./harness-catalog-refresh";

describe("mobile provider catalog refresh", () => {
  it("requests model discovery for the selected environment and deduplicates pending taps", async () => {
    let resolveRefresh: ((value: "refreshed") => void) | undefined;
    const refreshHarnesses = vi.fn(
      () =>
        new Promise<"refreshed">((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const refresh = createHarnessCatalogRefreshRunner(refreshHarnesses);
    const environmentId = EnvironmentId.make("environment-mobile");

    const first = refresh(environmentId);
    const second = refresh(environmentId);

    expect(second).toBe(first);
    expect(refreshHarnesses).toHaveBeenCalledOnce();
    expect(refreshHarnesses).toHaveBeenCalledWith({
      environmentId,
      input: { refreshModels: true },
    });

    resolveRefresh?.("refreshed");
    await expect(first).resolves.toBe("refreshed");
  });

  it("reports a discovery error and allows retry after the failed command settles", async () => {
    const failure = AsyncResult.failure<never, Error>(Cause.fail(new Error("discovery failed")));
    const success = AsyncResult.success("refreshed");
    let callCount = 0;
    const refreshHarnesses = vi.fn(async () => (callCount++ === 0 ? failure : success));
    const refresh = createHarnessCatalogRefreshRunner(refreshHarnesses);
    const environmentId = EnvironmentId.make("environment-mobile");

    expect(harnessCatalogRefreshError(await refresh(environmentId))).toBe("discovery failed");
    expect(harnessCatalogRefreshError(await refresh(environmentId))).toBeNull();
    expect(refreshHarnesses).toHaveBeenCalledTimes(2);
  });
});
