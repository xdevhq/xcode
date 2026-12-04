import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
const CONFIG_ENV_KEYS = [
  "APP_VARIANT",
  "XCODEAPP_IOS_PERSONAL_TEAM",
  "XCODEAPP_IOS_PERSONAL_TEAM_BUNDLE_ID",
  "XCODEAPP_IOS_TEAM_ID",
  "XCODEAPP_IOS_BUNDLE_ID",
  "XCODEAPP_IOS_APS_ENVIRONMENT",
  "XCODEAPP_ANDROID_APPLICATION_ID",
  "XCODEAPP_ANDROID_FIREBASE_PROJECT_ID",
  "XCODEAPP_ANDROID_GOOGLE_SERVICES_FILE",
  "XCODEAPP_MOBILE_UPDATES_URL",
  "XCODEAPP_EXPO_OWNER",
  "XCODEAPP_EAS_PROJECT_ID",
  "EXPO_PUBLIC_OTLP_TRACES_URL",
] as const;

vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => Object.fromEntries(CONFIG_ENV_KEYS.map((key) => [key, process.env[key]])),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(
  variant: string | undefined,
  env: Record<string, string> = {},
  googleServices?: { projectId: string; packageName: string },
) {
  vi.resetModules();
  for (const key of CONFIG_ENV_KEYS) vi.stubEnv(key, undefined);
  vi.stubEnv("APP_VARIANT", variant);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const dir = googleServices
    ? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "xcode-app-config-"))
    : undefined;
  try {
    if (dir && googleServices) {
      const file = NodePath.join(dir, "google-services.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          project_info: { project_id: googleServices.projectId },
          client: [
            { client_info: { android_client_info: { package_name: googleServices.packageName } } },
          ],
        }),
      );
      vi.stubEnv("XCODEAPP_ANDROID_GOOGLE_SERVICES_FILE", file);
    }
    return (await import("./app.config.ts")).default;
  } finally {
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function notificationsMode(config: Awaited<ReturnType<typeof loadConfig>>) {
  const plugin = config.plugins?.find(
    (entry) => Array.isArray(entry) && entry[0] === "expo-notifications",
  );
  return (plugin as [string, { mode: string }] | undefined)?.[1].mode;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow("APP_VARIANT must be development or production.");
});

it.each([
  [undefined, "com.xcode.xcode", "xcodeapp"],
  ["development", "com.xcode.xcode.dev", "xcodeapp-dev"],
  ["production", "com.xcode.xcode", "xcodeapp"],
])(
  "keeps the iOS and Android identifiers for APP_VARIANT=%j",
  async (value, identifier, scheme) => {
    const config = await loadConfig(value);
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    expect(config.scheme).toBe(scheme);
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.android?.intentFilters).toBeUndefined();
  },
);

it("names no third-party account, update channel or trace sink without owner inputs", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas?.projectId).toBeUndefined();
  expect(config.updates).toEqual({ enabled: false });
  expect(config.extra?.observability?.tracesUrl).toBeNull();
  expect(notificationsMode(config)).toBe("production");
  expect(config.extra?.apsEnvironment).toBe("production");
});

it("takes the Expo account and project from the owner's env", async () => {
  const config = await loadConfig("production", {
    XCODEAPP_EXPO_OWNER: "owner",
    XCODEAPP_EAS_PROJECT_ID: "00000000-0000-4000-8000-000000000000",
  });
  expect(config.owner).toBe("owner");
  expect(config.extra?.eas?.projectId).toBe("00000000-0000-4000-8000-000000000000");
});

it("builds a private artifact from the owner's Apple team and Firebase app", async () => {
  const config = await loadConfig(
    "production",
    {
      XCODEAPP_IOS_TEAM_ID: "ABCDE12345",
      XCODEAPP_IOS_BUNDLE_ID: "com.example.xcode",
      XCODEAPP_IOS_APS_ENVIRONMENT: "development",
      XCODEAPP_ANDROID_APPLICATION_ID: "com.example.xcode",
      XCODEAPP_ANDROID_FIREBASE_PROJECT_ID: "owner-push",
    },
    { projectId: "owner-push", packageName: "com.example.xcode" },
  );
  expect(config.ios?.appleTeamId).toBe("ABCDE12345");
  expect(config.ios?.bundleIdentifier).toBe("com.example.xcode");
  expect(config.android?.package).toBe("com.example.xcode");
  expect(notificationsMode(config)).toBe("development");
  // Registration must name the environment the entitlement grants, not the one the variant implies.
  expect(config.extra?.apsEnvironment).toBe("sandbox");
  expect(config.updates).toEqual({ enabled: false });
  const widgets = config.plugins?.find(
    (entry) => Array.isArray(entry) && entry[0] === "expo-widgets",
  );
  expect((widgets as [string, { bundleIdentifier: string }])[1].bundleIdentifier).toBe(
    "com.example.xcode.widgets",
  );
});

it("uses only the owner's update channel in a private artifact", async () => {
  const config = await loadConfig("production", {
    XCODEAPP_ANDROID_APPLICATION_ID: "com.example.xcode",
    XCODEAPP_MOBILE_UPDATES_URL: "https://updates.example.com/manifest",
  });
  expect(config.updates?.url).toBe("https://updates.example.com/manifest");
});

it("leaves updates off in Personal Team builds", async () => {
  const config = await loadConfig("development", {
    XCODEAPP_IOS_PERSONAL_TEAM: "1",
    XCODEAPP_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.xcode.dev",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.example.xcode.dev");
  expect(config.updates).toEqual({ enabled: false });
  expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
});

it.each<[Record<string, string>, string, { projectId: string; packageName: string }?]>([
  [
    {
      XCODEAPP_IOS_PERSONAL_TEAM: "1",
      XCODEAPP_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.xcode",
      XCODEAPP_IOS_TEAM_ID: "ABCDE12345",
    },
    "need a push-enabled team",
  ],
  [{ XCODEAPP_IOS_TEAM_ID: "abc" }, "XCODEAPP_IOS_TEAM_ID must be"],
  [{ XCODEAPP_IOS_APS_ENVIRONMENT: "sandbox" }, "XCODEAPP_IOS_APS_ENVIRONMENT must be"],
  [
    { XCODEAPP_ANDROID_APPLICATION_ID: "com.example.1app" },
    "XCODEAPP_ANDROID_APPLICATION_ID must be",
  ],
  [
    { XCODEAPP_ANDROID_FIREBASE_PROJECT_ID: "owner-push" },
    "needs XCODEAPP_ANDROID_GOOGLE_SERVICES_FILE",
  ],
  [
    { XCODEAPP_ANDROID_FIREBASE_PROJECT_ID: "owner-push" },
    "belongs to Firebase project upstream",
    { projectId: "upstream", packageName: "com.xcode.xcode" },
  ],
  [
    {
      XCODEAPP_ANDROID_APPLICATION_ID: "com.example.xcode",
      XCODEAPP_ANDROID_FIREBASE_PROJECT_ID: "owner-push",
    },
    "has no Android app registered for com.example.xcode",
    { projectId: "owner-push", packageName: "com.xcode.xcode" },
  ],
])("rejects inconsistent private build inputs %#", async (env, message, googleServices) => {
  await expect(loadConfig("production", env, googleServices)).rejects.toThrow(message);
});
