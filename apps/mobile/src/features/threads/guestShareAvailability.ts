import type { ServerConfig } from "@t3tools/contracts";

export function canShareWithGuest(
  permitted: boolean,
  config: { readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled"> } | undefined,
) {
  return permitted && config?.settings.guestSharingEnabled === true;
}
