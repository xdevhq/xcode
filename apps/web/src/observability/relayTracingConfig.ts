import type { TelemetryTier } from "@xcode/contracts";
import { makeConsent } from "@xcode/shared/relayTracing";

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;

// This device's telemetry choice. Unknown until it loads, and nothing is sent until then.
let clientTelemetryTier: TelemetryTier | null = null;

/** Relay traces need this device's choice and the permission of its server or desktop shell. */
export const relayTracingConsent = makeConsent(
  () =>
    clientTelemetryTier !== null &&
    clientTelemetryTier !== "off" &&
    relayTelemetryEnabled() === true,
);

export function setServerRelayTelemetry(allowed: boolean | null): void {
  serverRelayTelemetry = allowed;
  relayTracingConsent.update();
}

export function setClientTelemetryTier(tier: TelemetryTier | null): void {
  clientTelemetryTier = tier;
  relayTracingConsent.update();
}

export const getClientTelemetryTier = () => clientTelemetryTier;

// The settings store imports the connection modules, so it registers its reader here instead.
let readClientLabs: () => ReadonlyArray<string> = () => [];
export function setClientLabsReader(read: () => ReadonlyArray<string>): void {
  readClientLabs = read;
}
/** Names of the Labs toggles that are on in this browser, sent to hosts at Full only. */
export const getClientLabs = () => (clientTelemetryTier === "full" ? readClientLabs() : []);

function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Whether relay spans may be exported now; the desktop host may not know yet at startup. */
function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined") return true;
  if (window.desktopBridge) {
    desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
    return desktopRelayTelemetry;
  }
  return serverRelayTelemetry;
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  const tracesUrl = normalizeSecureUrl(
    (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
  );
  const tracesDataset = trimNonEmpty(
    import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
  );
  const tracesToken = trimNonEmpty(
    import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined,
  );
  return tracesUrl && tracesDataset && tracesToken
    ? { tracesUrl, tracesDataset, tracesToken }
    : null;
}
