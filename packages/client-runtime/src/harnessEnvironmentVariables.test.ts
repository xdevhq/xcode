import { describe, expect, it } from "vite-plus/test";
import { SecretProviderId } from "@xcode/contracts";

import {
  editHarnessEnvironmentVariable,
  nextHarnessEnvironmentWithFieldSecret,
  nextHarnessEnvironmentWithFieldValue,
} from "./harnessEnvironmentVariables.ts";

describe("harness environment helpers", () => {
  const cursorApiKeyField = {
    name: "CURSOR_API_KEY",
    label: "Cursor API key",
    sensitive: true,
  };

  it("writes dedicated harness secrets as sensitive environment variables", () => {
    expect(
      nextHarnessEnvironmentWithFieldValue(
        [{ name: "EXTRA_FLAG", value: "1", sensitive: false }],
        cursorApiKeyField,
        "  cursor-key  ",
      ),
    ).toEqual([
      { name: "EXTRA_FLAG", value: "1", sensitive: false },
      { name: "CURSOR_API_KEY", value: "cursor-key", sensitive: true },
    ]);
  });

  it("replaces redacted harness secrets without preserving redaction markers", () => {
    expect(
      nextHarnessEnvironmentWithFieldValue(
        [
          {
            name: "CURSOR_API_KEY",
            value: "",
            sensitive: true,
            valueRedacted: true,
          },
        ],
        cursorApiKeyField,
        "new-key",
      ),
    ).toEqual([{ name: "CURSOR_API_KEY", value: "new-key", sensitive: true }]);
  });

  it("points a stored harness secret at a secret provider and drops the stored value", () => {
    const secret = {
      provider: SecretProviderId.make("personal"),
      reference: "op://Private/Cursor/credential",
    };
    const stored = [{ name: "CURSOR_API_KEY", value: "", sensitive: true, valueRedacted: true }];
    const referenced = nextHarnessEnvironmentWithFieldSecret(stored, cursorApiKeyField, secret);

    expect(referenced).toEqual([{ name: "CURSOR_API_KEY", value: secret, sensitive: true }]);
    expect(nextHarnessEnvironmentWithFieldSecret(referenced, cursorApiKeyField, undefined)).toEqual(
      [],
    );
  });
});

describe("editHarnessEnvironmentVariable", () => {
  const stored = { name: "FAKE_API_KEY", value: "", sensitive: true, valueRedacted: true };
  const plain = { name: "BASE_URL", value: "https://example.com", sensitive: false };
  const environment = [stored, plain];
  const reserved = {
    fieldNames: new Set(["KIRO_API_KEY"]),
    managedNames: new Set(["HTTPS_PROXY"]),
  };

  it("keeps a stored secret untouched until its value is replaced", () => {
    const edit = { name: "RENAMED", sensitive: false };
    expect(
      editHarnessEnvironmentVariable(environment, stored, { ...edit, value: null }, reserved),
    ).toEqual({
      environment,
    });
    expect(
      editHarnessEnvironmentVariable(environment, stored, { ...edit, value: "new" }, reserved),
    ).toEqual({
      environment: [
        { name: "RENAMED", value: "new", sensitive: false, valueRedacted: false },
        plain,
      ],
    });
  });

  it("refuses names that are invalid, taken, or pinned by the policy", () => {
    const issue = (name: string) =>
      editHarnessEnvironmentVariable(
        environment,
        null,
        { name, sensitive: true, value: "x" },
        reserved,
      );
    expect(issue("1ST")).toEqual({ issue: "name" });
    expect(issue("BASE_URL")).toEqual({ issue: "duplicate" });
    expect(issue("KIRO_API_KEY")).toEqual({ issue: "field" });
    expect(issue("HTTPS_PROXY")).toEqual({ issue: "managed" });
  });
});
