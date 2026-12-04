import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@xcode/contracts";
import { applyServerSettingsPatch } from "@xcode/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  parseCommandArgs,
  sameSourceAddress,
  sourceIdFromCommand,
  sourceIdFromUrl,
  usageSourceTarget,
} from "./AddUsageLimitSourceDialog.logic";

describe("adding usage limit sources", () => {
  it.each([
    ["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"],
    ["localhost:8318", "localhost:9318"],
  ])("retains saved configurations for %s and %s", (firstUrl, secondUrl) => {
    let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
    const sources = [
      [firstUrl, "First hub", "first-key"],
      [secondUrl, "Second hub", "second-key"],
      [`${secondUrl}/extra`, "Third hub", "third-key"],
    ] as const;
    for (const [url, label, managementKey] of sources) {
      const id = sourceIdFromUrl(url, settings.usageLimitSources);
      settings = applyServerSettingsPatch(settings, {
        usageLimitSources: {
          [id]: { kind: "cliproxy", url, label, managementKey, enabled: true },
        },
      });
    }
    expect(Object.values(settings.usageLimitSources)).toEqual(
      sources.map(([url, label, managementKey]) => ({
        kind: "cliproxy",
        url,
        label,
        managementKey,
        enabled: true,
      })),
    );
  });

  it("updates a saved hub when its URL is added again", () => {
    let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
    for (const managementKey of ["old-key", "new-key"]) {
      const url = "http://proxy.test:8318/hub-a";
      settings = applyServerSettingsPatch(settings, {
        usageLimitSources: {
          [sourceIdFromUrl(url, settings.usageLimitSources)]: {
            kind: "cliproxy",
            url,
            managementKey,
            enabled: true,
          },
        },
      });
    }
    expect(Object.values(settings.usageLimitSources)).toEqual([
      {
        kind: "cliproxy",
        url: "http://proxy.test:8318/hub-a",
        managementKey: "new-key",
        enabled: true,
      },
    ]);
  });
});

describe("command usage sources", () => {
  it("names a new command source after its program without replacing another", () => {
    const sources = {
      ["command-openrouter-usage" as never]: {
        kind: "command" as const,
        command: "/opt/bin/openrouter-usage",
        managementKey: "",
        enabled: true,
      },
    };
    expect(sourceIdFromCommand("/usr/local/bin/openrouter-usage", {})).toBe(
      "command-openrouter-usage",
    );
    expect(sourceIdFromCommand("C:\\tools\\venice.exe", sources)).toBe("command-venice.exe");
    expect(sourceIdFromCommand("openrouter-usage", sources)).toBe("command-openrouter-usage-2");
  });

  it("keeps each line as one argument, spaces included", () => {
    expect(parseCommandArgs("--format\njson with spaces\r\n\n--x")).toEqual([
      "--format",
      "json with spaces",
      "--x",
    ]);
    expect(parseCommandArgs("")).toEqual([]);
  });

  it("keeps a saved token when only blank lines or line endings change", () => {
    const saved = {
      kind: "command",
      command: "/opt/usage",
      args: ["--json"],
      managementKey: "",
      enabled: true,
    } as const;
    const form = { url: "", command: " /opt/usage ", args: "--json\r\n\n" };
    expect(sameSourceAddress(saved, form)).toBe(true);
    expect(sameSourceAddress(saved, { ...form, args: "--json\n--all" })).toBe(false);
    expect(sameSourceAddress(saved, { ...form, command: "/opt/other" })).toBe(false);
    expect(
      sameSourceAddress(
        { kind: "http", url: "https://a.example/u", managementKey: "", enabled: true },
        {
          ...form,
          url: " https://a.example/u ",
        },
      ),
    ).toBe(true);
  });

  it("shows a command source by its command line", () => {
    expect(
      usageSourceTarget({
        kind: "command",
        command: "usage",
        args: ["--json"],
        managementKey: "",
        enabled: true,
      }),
    ).toBe("usage --json");
  });
});
