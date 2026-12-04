import * as Dialog from "../../components/ui/Dialog";
import type { ServerHarness } from "@xcode/contracts";
import { CHATGPT_USAGE_URL, usesChatGptSharing } from "@xcode/shared/usageLimits";
import { T, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { AppText as Text } from "../../components/ui/AppText";
import { HarnessIcon } from "../../components/HarnessIcon";

export function ChatGptSharingStatus({ harness }: { harness: ServerHarness | null }) {
  const gt = useGT();
  if (!usesChatGptSharing(harness)) return null;
  return (
    <View className="flex-row items-center justify-between gap-3 px-3 py-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("ChatGPT token sharing is active")}
        className="min-h-11 flex-row items-center gap-2"
        onPress={() => {
          Dialog.alert(
            gt("ChatGPT sharing is on"),
            [
              harness?.auth.email,
              gt(
                "Eligible usage uses your ChatGPT plan. Credit settings and limits are managed in ChatGPT.",
              ),
              gt(
                "Fast and Ultrafast are unavailable with this ChatGPT connection. Use an existing Codex CLI login for speed options your account supports.",
              ),
            ]
              .filter(Boolean)
              .join("\n\n"),
          );
        }}
      >
        <HarnessIcon harness="codex" size={14} />
        <Text className="text-xs text-foreground-muted">
          <T>Using ChatGPT plan</T>
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="link"
        className="min-h-11 justify-center"
        onPress={() => void tryOpenExternalUrl(CHATGPT_USAGE_URL)}
      >
        <Text className="text-xs font-xcode-medium text-primary">
          <T>Manage usage</T>
        </Text>
      </Pressable>
    </View>
  );
}
