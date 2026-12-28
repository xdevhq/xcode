import type { HarnessInstanceDescription } from "@xcode/client-runtime/harness-instance-settings";
import { harnessModelLists, shownModelsLabel } from "@xcode/client-runtime/harness-models";
import type { ServerHarness } from "@xcode/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";

import { ListRow } from "../../components/ui/ListRow";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";

/** Opens a harness's models from its page, saying how many the model picker shows. */
export function HarnessModelsRow(props: {
  readonly environment: SettingsTarget;
  readonly description: HarnessInstanceDescription;
  readonly harnesses: ReadonlyArray<ServerHarness>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environment, description, harnesses } = props;
  if (description.definition === undefined) return null;
  const lists = harnessModelLists({
    description,
    harnesses,
    settings: environment.serverConfig.settings,
    writes: [],
  });
  return (
    <SettingsSection>
      <ListRow
        label={gt`Models`}
        detail={m(shownModelsLabel(lists))}
        onPress={() =>
          pushSettingsPage(navigation, "SettingsHarnessModels", {
            environmentId: environment.environmentId,
            instanceId: description.row.instanceId,
          })
        }
      />
    </SettingsSection>
  );
}
