import { createFileRoute } from "@tanstack/react-router";

import { FunSettingsPanel } from "../components/settings/FunSettings";

function SettingsFunRoute() {
  return <FunSettingsPanel />;
}

export const Route = createFileRoute("/settings/fun")({
  component: SettingsFunRoute,
});
