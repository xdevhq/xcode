import { assert, it } from "@effect/vitest";
import { HarnessDriverKind, HarnessInstanceId } from "@xcode/contracts";

import { decideHarnessSessionTransition } from "./HarnessSessionTransitionPolicy.ts";

const driver = HarnessDriverKind.make("codex");
const instanceId = HarnessInstanceId.make("codex");
const base = {
  driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:account:one" },
  modelSelection: { instanceId, model: "gpt-5.1-codex" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  workspace: "/repo",
};

it("reuses compatible sessions and treats interaction mode as turn-scoped", () => {
  assert.deepEqual(
    decideHarnessSessionTransition({
      current: base,
      target: { ...base, interactionMode: "plan", available: true },
    }),
    { type: "reuse" },
  );
});
