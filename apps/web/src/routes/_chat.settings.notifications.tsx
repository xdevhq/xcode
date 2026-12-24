import { createFileRoute } from "@tanstack/react-router";
import { ExternalNotificationsSettings } from "../components/settings/ExternalNotificationsSettings";
import { ImessageSettings } from "../components/settings/ImessageSettings";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

export const Route = createFileRoute("/_chat/settings/notifications")({
  component: NotificationsSettingsPanel,
});

function NotificationsSettingsPanel() {
  return (
    <SettingsPageContainer>
      <ImessageSettings />
      <ExternalNotificationsSettings />
    </SettingsPageContainer>
  );
}
