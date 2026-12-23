import { elevenLabsIcon, openRouterIcon, xaiIcon } from "@xcode/client-runtime/harness-clients";
import {
  CLOUD_SPEECH_LABELS,
  HarnessDriverKind,
  type CloudSpeechProvider,
  type ReadAloudSettings,
} from "@xcode/contracts";
import { CpuIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { HarnessInstanceIcon } from "../chat/HarnessInstanceIcon";
import { HarnessPackageIcon } from "../chat/HarnessPackageIcon";

export function SpeechProviderIcon({
  provider,
}: {
  provider: CloudSpeechProvider | ReadAloudSettings["provider"];
}) {
  if (provider === "off") return <VolumeXIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "system") return <Volume2Icon aria-hidden className="size-4 shrink-0" />;
  if (provider === "local") return <CpuIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "openrouter")
    return <HarnessPackageIcon icon={openRouterIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "elevenlabs")
    return <HarnessPackageIcon icon={elevenLabsIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "xai")
    return <HarnessPackageIcon icon={xaiIcon} aria-hidden className="size-4 shrink-0" />;
  return (
    <HarnessInstanceIcon
      driverKind={HarnessDriverKind.make("codex")}
      displayName={CLOUD_SPEECH_LABELS.openai}
      iconClassName="size-4"
    />
  );
}
