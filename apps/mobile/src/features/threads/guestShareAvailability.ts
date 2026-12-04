import type { ServerConfig } from "@xcode/contracts";

export function canShareWithGuest(
  permitted: boolean,
  config: { readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled"> } | undefined,
) {
  return permitted && config?.settings.guestSharingEnabled === true;
}
