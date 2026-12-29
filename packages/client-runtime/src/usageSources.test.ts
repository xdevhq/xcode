import { DEFAULT_SERVER_SETTINGS, type ServerSettings, EnvironmentId } from "@xcode/contracts";
import { applyServerSettingsPatch } from "@xcode/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";
import {
  parseCommandArgs,
  sameUsageSourceAddress,
  usageSourceId,
  usageSourceTarget,
  buildUsageSourceRows,
} from "./usageSources.ts";
import type { HarnessesEnvironment } from "./harnessesMatrix.ts";

describe("adding usage limit sources", () => {
  it.each([["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"]])(
    "retains saved configurations for %s and %s",
    (firstUrl, secondUrl) => {
      let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
      const sources = [
        [firstUrl, "First hub", "first-key"],
        [secondUrl, "Second hub", "second-key"],
        [`${secondUrl}/extra`, "Third hub", "third-key"],
      ] as const;
      for (const [url, label, managementKey] of sources) {
        const id = usageSourceId({ kind: "cliproxy", url }, settings.usageLimitSources);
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
    },
  );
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
    expect(usageSourceId({ kind: "command", command: "/usr/local/bin/openrouter-usage" }, {})).toBe(
      "command-openrouter-usage",
    );
    expect(usageSourceId({ kind: "command", command: "C:\\tools\\venice.exe" }, sources)).toBe(
      "command-venice.exe",
    );
    expect(usageSourceId({ kind: "command", command: "openrouter-usage" }, sources)).toBe(
      "command-openrouter-usage-2",
    );
  });

  it("keeps each line as one argument, spaces included", () => {
    expect(parseCommandArgs("--format\njson with spaces\r\n\n--x")).toEqual([
      "--format",
      "json with spaces",
      "--x",
    ]);
    expect(parseCommandArgs("")).toEqual([]);
  });

  it("tells command sources apart by program and arguments", () => {
    const saved = { kind: "command", command: "/opt/usage", args: ["--json"] } as const;
    expect(
      sameUsageSourceAddress(saved, { ...saved, args: parseCommandArgs("--json\r\n\n") }),
    ).toBe(true);
    expect(sameUsageSourceAddress(saved, { ...saved, args: ["--json", "--all"] })).toBe(false);
    expect(
      sameUsageSourceAddress({ ...saved, args: ["a b"] }, { ...saved, args: ["a", "b"] }),
    ).toBe(false);
    expect(sameUsageSourceAddress(saved, { ...saved, command: "/opt/other" })).toBe(false);
  });

  it("shows a command source by its command line", () => {
    expect(
      usageSourceTarget({
        kind: "command",
        command: "usage",
        args: ["--json"],
      }),
    ).toBe("usage --json");
  });
});

it("lists a loopback quota source once per environment", () => {
  const environment = (id: string, url: string) =>
    ({
      environmentId: EnvironmentId.make(id),
      label: id,
      online: true,
      config: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          usageLimitSources: { quota: { kind: "http", url, managementKey: "", enabled: true } },
        },
      },
    }) as unknown as HarnessesEnvironment;
  const targets = (url: string) =>
    buildUsageSourceRows([environment("a", url), environment("b", url)]).map(({ cells }) =>
      cells.map((cell) => cell.environment.environmentId),
    );
  expect(targets("https://quota.test/quota")).toEqual([["a", "b"]]);
  expect(targets("http://127.0.0.1:9000/quota")).toEqual([["a"], ["b"]]);
});
