import {
  DEFAULT_SERVER_SETTINGS,
  type ServerHarness,
  type ServerSettings,
  EnvironmentId,
} from "@xcode/contracts";
import { applyServerSettingsPatch } from "@xcode/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";
import {
  parseCommandArgs,
  sameUsageSourceAddress,
  usageSourceId,
  usageSourceTarget,
  usageSourceWithAddress,
  buildUsageSourceRows,
  saveUsageSource,
  usageLimitChoice,
  usageSourceForm,
  usageSourceSecret,
  usageSourceView,
} from "./usageSources.ts";
import type { HarnessesEnvironment } from "./harnessesMatrix.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";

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

describe("editing a usage limit source", () => {
  const url = "https://hub.test";
  const environment = (id: string, managementKey: string, enabled: boolean) =>
    ({
      environmentId: EnvironmentId.make(id),
      label: id,
      machine: "laptop",
      online: true,
      canManage: true,
      canWriteSettings: true,
      harnesses: [],
      config: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          usageLimitSources: { [`${id}-hub`]: { kind: "http", url, managementKey, enabled } },
        },
      },
    }) as unknown as HarnessesEnvironment;
  const environments = [environment("a", "marker-a", false), environment("b", "marker-b", true)];
  const [row] = buildUsageSourceRows(environments);

  it.each([
    { patch: { label: "Work" }, keys: ["marker-a", "marker-b"], asksAgain: false },
    { patch: { url: "https://other.test" }, keys: ["", ""], asksAgain: true },
  ])("keeps each environment's own key and switch: $patch", async ({ patch, keys, asksAgain }) => {
    const form = { ...usageSourceForm(environments, row!), ...patch };
    const view = usageSourceView(form, environments);
    expect(view.keyNote !== null).toBe(asksAgain);
    const written: unknown[] = [];
    await saveUsageSource(
      view.targets.chosen,
      form,
      view.source!,
      (id) =>
        environments.find(({ environmentId }) => environmentId === id)?.config?.settings
          .usageLimitSources,
      async (_, { usageLimitSources }) => {
        written.push(usageLimitSources);
        return AsyncResult.success(null);
      },
    );
    const saved = { kind: "http", url, ...patch };
    expect(written).toEqual([
      { "a-hub": { ...saved, managementKey: keys[0], enabled: false } },
      { "b-hub": { ...saved, managementKey: keys[1], enabled: true } },
    ]);
  });

  it("takes away a token reference that was cleared", async () => {
    const reference = { provider: "work", reference: "op://Work/Hub/key" };
    const single = [environment("a", reference as never, true)];
    const [only] = buildUsageSourceRows(single);
    const form = { ...usageSourceForm(single, only!), key: { sourceId: null, text: "" } };
    const view = usageSourceView(form, single);
    const written: unknown[] = [];
    await saveUsageSource(
      view.targets.chosen,
      form,
      view.source!,
      () => single[0]!.config?.settings.usageLimitSources,
      async (_, patch) => {
        written.push(patch.usageLimitSources);
        return AsyncResult.success(null);
      },
    );
    expect(written).toEqual([{ "a-hub": { kind: "http", url, managementKey: "", enabled: true } }]);
  });
});

it("still edits one of two sources saved with the same address", () => {
  const source = { kind: "http", url: "https://hub.test", managementKey: "", enabled: true };
  const sources = { a: source, b: source, c: { ...source, url: "https://c.test" } } as never;
  const taken = (id: string) =>
    usageSourceWithAddress(sources, { kind: "http", url: source.url }, id as never);
  expect(taken("a")).toBeUndefined();
  expect(taken("c")).toBe(source);
});

it("gives a saved token to the same command only", () => {
  const saved = {
    kind: "command",
    command: "/opt/usage",
    args: ["--json"],
    managementKey: "marker",
    enabled: true,
  } as const;
  expect(usageSourceSecret(saved, saved, "")).toMatchObject({ value: "marker", stored: true });
  expect(usageSourceSecret(saved, { ...saved, args: ["--all"] }, "")).toMatchObject({
    value: "",
    leftBehind: true,
  });
});

it("offers a choice of limits only to a working harness without its own", () => {
  const harness = (driver: string, patch: Partial<ServerHarness> = {}) =>
    ({
      driver,
      instanceId: driver,
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [],
      ...patch,
    }) as unknown as ServerHarness;
  const codex = harness("codex", { usageLimits: { checkedAt: "", windows: [] } as never });
  const choice = (shown: ServerHarness, mappings: Record<string, string> | null = {}) =>
    usageLimitChoice({ harness: shown, harnesses: [codex, shown], mappings: mappings as never });
  expect(choice(harness("omp"))).toMatchObject({
    value: "unmapped",
    options: [{ value: "unmapped" }, { value: "codex", label: "Codex" }],
  });
  expect(choice(codex)).toBeNull();
  expect(choice(harness("omp"), null)).toBeNull();
  expect(choice(harness("omp", { installed: false }))).toBeNull();
  // A saved choice can still be taken back.
  expect(choice(harness("omp", { installed: false }), { omp: "claudeAgent" })?.value).toBe(
    "claudeAgent",
  );
});
