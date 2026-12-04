import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { HarnessInstanceEnvironmentVariable } from "./harnessInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(HarnessInstanceEnvironmentVariable);

describe("HarnessInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});
