import { OtlpHeadersFromString, OtlpProtocol } from "@xcode/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

/** The XDG spec ignores relative base directories; using one would follow the working directory. */
export const xdgBaseDirectory = (name: string) =>
  trimmedString(name).pipe(Config.map(Option.filter((value) => value.startsWith("/"))));

const optionalBoolean = (name: string) =>
  Config.Boolean(name).pipe(Config.option, Config.map(Option.getOrElse(() => false)));

const commaSeparatedStrings = (name: string) =>
  trimmedString(name).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: xdgBaseDirectory("XDG_CONFIG_HOME"),
  xdgDataHome: xdgBaseDirectory("XDG_DATA_HOME"),
  xcodeHome: trimmedString("XCODEAPP_HOME"),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  /** Development only: its own profile, so side-by-side dev windows don't share one or its lock. */
  userDataDirectoryOverride: trimmedString("XCODEAPP_DESKTOP_USER_DATA_DIR"),
  appUserModelIdOverride: trimmedString("XCODEAPP_DESKTOP_APP_USER_MODEL_ID"),
  devRemoteXcodeServerEntryPath: trimmedString("XCODEAPP_DEV_REMOTE_XCODEAPP_SERVER_ENTRY_PATH"),
  configuredBackendPort: Config.Port("XCODEAPP_PORT").pipe(Config.option),
  commitHashOverride: trimmedString("XCODEAPP_COMMIT_HASH"),
  desktopLanHostOverride: trimmedString("XCODEAPP_DESKTOP_LAN_HOST"),
  desktopHttpsEndpointUrls: commaSeparatedStrings("XCODEAPP_DESKTOP_HTTPS_ENDPOINTS"),
  otlpTracesUrl: trimmedString("XCODEAPP_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedString("XCODEAPP_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedString("XCODEAPP_OTLP_LOGS_URL"),
  otlpExportIntervalMs: Config.Int("XCODEAPP_OTLP_EXPORT_INTERVAL_MS").pipe(
    Config.withDefault(10_000),
  ),
  otlpHeaders: Config.schema(OtlpHeadersFromString, "XCODEAPP_OTLP_HEADERS").pipe(Config.option),
  otlpProtocol: Config.schema(OtlpProtocol, "XCODEAPP_OTLP_PROTOCOL").pipe(
    Config.withDefault("http/json"),
  ),
  desktopLauncherPath: trimmedString("XCODEAPP_DESKTOP_LAUNCHER_PATH"),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBoolean("XCODEAPP_DISABLE_AUTO_UPDATE"),
  mockUpdates: optionalBoolean("XCODEAPP_DESKTOP_MOCK_UPDATES"),
  mockUpdateServerPort: Config.Port("XCODEAPP_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(
    Config.withDefault(3000),
  ),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
