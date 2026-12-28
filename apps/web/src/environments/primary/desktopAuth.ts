import type { DesktopAttachedBackendTarget } from "@xcode/contracts";
import * as Schema from "effect/Schema";
import { readPrimaryEnvironmentTarget } from "./target";

export class DesktopAttachedCredentialTargetMismatchError extends Schema.TaggedError<DesktopAttachedCredentialTargetMismatchError>()(
  "DesktopAttachedCredentialTargetMismatchError",
  {},
) {
  override get message(): string {
    return "The attached X Code server changed while a request was being prepared. Reconnect, or open Settings → Connections to refresh it.";
  }
}

function sameAttachedTarget(
  left: DesktopAttachedBackendTarget,
  right: DesktopAttachedBackendTarget,
): boolean {
  return (
    left.httpBaseUrl === right.httpBaseUrl &&
    left.wsBaseUrl === right.wsBaseUrl &&
    left.environmentId === right.environmentId &&
    left.attachmentRevision === right.attachmentRevision
  );
}

/**
 * Asks the main process every time: it renews the managed token and verifies the attachment.
 * `expected` pins the target, so a newer attachment's token never answers for an older one.
 */
export async function readDesktopPrimaryBearerToken(
  expected?: DesktopAttachedBackendTarget | "managed",
): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (!bridge) return null;

  const attached = readPrimaryEnvironmentTarget()?.attached;
  if (
    expected === "managed"
      ? attached !== undefined
      : expected !== undefined &&
        (attached === undefined || !sameAttachedTarget(attached, expected))
  ) {
    throw new DesktopAttachedCredentialTargetMismatchError({});
  }
  return attached === undefined
    ? bridge.getLocalEnvironmentBearerToken()
    : bridge.getLocalEnvironmentBearerToken(attached);
}

/** The current attachment when `url` is addressed to it; undefined for managed targets. */
export function attachedTargetForRequestUrl(url: string): DesktopAttachedBackendTarget | undefined {
  const attached = readPrimaryEnvironmentTarget()?.attached;
  if (attached === undefined) return undefined;
  if (new URL(url).origin !== new URL(attached.httpBaseUrl).origin) {
    throw new DesktopAttachedCredentialTargetMismatchError({});
  }
  return attached;
}
