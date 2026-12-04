import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:northwind/xcode.git", "northwind/xcode"],
  ["git@github.com:/northwind/xcode.git", "northwind/xcode"],
  ["github.com:northwind/xcode.git", "northwind/xcode"],
  ["github.com:/northwind/xcode.git", "northwind/xcode"],
  ["gitlab.com:northwind/platform/xcode", "northwind/platform/xcode"],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/northwind/xcode.git", "northwind/xcode"],
  ["https://github.com/northwind/xcode.git?view=compact", "northwind/xcode"],
  ["https://github.com/northwind/xcode.git#section", "northwind/xcode"],
  ["C:/repos/xcode", null],
  ["file:///tmp/northwind/xcode.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
