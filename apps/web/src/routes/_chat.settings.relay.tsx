import { createFileRoute } from "@tanstack/react-router";

import { RelaySettingsPanel } from "../components/settings/RelaySettings";

export const Route = createFileRoute("/_chat/settings/relay")({
  component: RelaySettingsPanel,
});
