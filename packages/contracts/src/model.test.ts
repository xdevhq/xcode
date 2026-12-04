import { assert, it } from "@effect/vitest";

import { HarnessDriverKind } from "./harnessInstance.ts";
import { harnessIsProvider, modelProviderFor, modelProviderLabel } from "./model.ts";

const claude = HarnessDriverKind.make("claudeAgent");
const pi = HarnessDriverKind.make("pi");

it("treats a model as the harness's own only on the harness's own service", () => {
  assert.isTrue(harnessIsProvider(claude, { provider: "anthropic" }));
  assert.isFalse(harnessIsProvider(claude, { provider: "bedrock" }));
  // A harness that routes to other services owns only the default model it reports as itself.
  assert.isTrue(harnessIsProvider(pi, { provider: "pi" }));
  assert.isFalse(harnessIsProvider(pi, { provider: "openrouter" }));
  assert.isTrue(harnessIsProvider(HarnessDriverKind.make("acpRegistry"), { provider: "acp" }));
  assert.strictEqual(modelProviderLabel(claude, { provider: "anthropic" }), undefined);
  assert.strictEqual(modelProviderLabel(claude, { provider: "bedrock" }), "bedrock");
});

it("takes an unreported model's provider from its slug, then the harness", () => {
  assert.strictEqual(modelProviderFor(pi, "venice/model-x"), "venice");
  assert.strictEqual(modelProviderFor(claude, "claude-opus-5-5"), "anthropic");
  assert.strictEqual(modelProviderFor(pi, "default"), "pi");
});
