import { describe, expect, it } from "vite-plus/test";
import {
  makeHarnessSettingsSchema,
  HarnessDriverKind,
  SettingsSecretValue,
  TrimmedString,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";

import { harnessClients } from "./harnessDriverMeta";
import {
  deriveHarnessSettingsFields,
  nextHarnessConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
} from "./HarnessSettingsForm";

describe("HarnessSettingsForm helpers", () => {
  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeHarnessSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ harnessSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveHarnessSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = harnessClients.get(HarnessDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveHarnessSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextHarnessConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("shows Antigravity credential fields only for the sign-in methods that read them, or while set", () => {
    const antigravity = harnessClients.get(HarnessDriverKind.make("antigravity"));
    expect(antigravity).toBeDefined();
    const keysFor = (value?: unknown) =>
      deriveHarnessSettingsFields(antigravity!, value).map((field) => field.key);

    expect(keysFor({})).toEqual(["authMethod", "binaryPath"]);
    expect(
      keysFor({
        authMethod: "oauth-personal",
        apiKey: { provider: "vault", reference: "antigravity" },
        gcpLocation: "us-central1",
      }),
    ).toEqual(["authMethod", "apiKey", "gcpLocation", "binaryPath"]);
    expect(keysFor({ authMethod: "oauth-business" })).toEqual([
      "authMethod",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "gemini-api-key" })).toEqual([
      "authMethod",
      "apiKey",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "agent-platform" })).toEqual([
      "authMethod",
      "apiKey",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor()).toEqual(["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"]);
  });

  it("does not store a text value its field's schema rejects", () => {
    const claude = harnessClients.get(HarnessDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();
    const autoCompactWindow = deriveHarnessSettingsFields(claude!).find(
      (field) => field.key === "autoCompactWindow",
    );
    expect(autoCompactWindow).toBeDefined();

    for (const invalid of ["300k", "50000"]) {
      expect(
        nextHarnessConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
      ).toEqual({ launchArgs: "--x" });
    }
    expect(
      nextHarnessConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
    ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextHarnessConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps rows when an equal value arrives with a new identity", () => {
    const draft = seedRowsDraft(["a"], toRows);
    expect(reconcileRowsDraft(draft, ["a"], equal, toRows)).toBe(draft);
  });

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});
