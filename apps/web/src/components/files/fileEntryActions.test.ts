import { describe, expect, it } from "vite-plus/test";

import { duplicateName, untitledName } from "./fileEntryActions";

describe("duplicateName", () => {
  it("keeps the extension and skips names in use", () => {
    const taken = new Set(["src/app copy.ts"]);
    expect(duplicateName("src/app.ts", false, (path) => taken.has(path))).toBe("src/app copy 2.ts");
  });

  it("treats a dotted folder name as a whole name", () => {
    expect(duplicateName("lib.v2", true, () => false)).toBe("lib.v2 copy");
  });

  it("keeps a leading-dot file name whole", () => {
    expect(duplicateName(".env", false, () => false)).toBe(".env copy");
  });
});

describe("untitledName", () => {
  it("numbers new entries past existing ones", () => {
    const taken = new Set(["docs/untitled", "docs/untitled-2"]);
    expect(untitledName("docs", "file", (path) => taken.has(path))).toBe("docs/untitled-3");
    expect(untitledName("", "directory", () => false)).toBe("new-folder");
  });
});
