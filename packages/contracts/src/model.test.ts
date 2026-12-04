import { assert, it } from "@effect/vitest";

import { HarnessDriverKind } from "./harnessInstance.ts";
import { harnessIsProvider, modelProviderFor, modelProviderLabel } from "./model.ts";

const claude = HarnessDriverKind.make("claudeAgent");
const pi = HarnessDriverKind.make("pi");

it("treats a model as the harness's own only on the harness's own service", () => {
  assert.isTrue(harnessIsProvider(claude, { provider: "anthropic" }));
  assert.isFalse(harnessIsProvider(claude, { provider: "bedrock" }));
  // Pi has no service of its own, so every Pi model names another provider.
  assert.isFalse(harnessIsProvider(pi, { provider: "pi" }));
  assert.strictEqual(modelProviderLabel(claude, { provider: "anthropic" }), undefined);
  assert.strictEqual(modelProviderLabel(claude, { provider: "bedrock" }), "bedrock");
});

it("takes an unreported model's provider from its slug, then the harness", () => {
  assert.strictEqual(modelProviderFor(pi, "venice/model-x"), "venice");
  assert.strictEqual(modelProviderFor(claude, "claude-opus-5-5"), "anthropic");
  assert.strictEqual(modelProviderFor(pi, "default"), "pi");
});
