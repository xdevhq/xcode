import { type CSSProperties, memo } from "react";

import {
  normalizeHarnessAccentColor,
  harnessAccentForegroundColor,
  harnessInstanceInitials,
} from "@xcode/client-runtime/state/harness-instance-display";

import { HarnessDriverKind } from "@xcode/contracts";
import {
  AnthropicIcon,
  AntigravityIcon,
  ClaudeAI,
  Icon,
  OllamaIcon,
  OpenAI,
  OpenRouterIcon,
} from "../Icons";

import { cn } from "~/lib/utils";
import { harnessClients } from "../settings/harnessDriverMeta";
import { HarnessPackageIcon } from "./HarnessPackageIcon";
import {
  AcpRegistryAgentIcon,
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
} from "../settings/AcpRegistryIcon";

const HARNESS_ICON_BY_HARNESS: Partial<Record<HarnessDriverKind, Icon>> = {
  [HarnessDriverKind.make("codex")]: OpenAI,
  [HarnessDriverKind.make("claudeAgent")]: ClaudeAI,
  [HarnessDriverKind.make("antigravity")]: AntigravityIcon,
  // Text generators, by the service they reach (see textGeneratorBrand).
  [HarnessDriverKind.make("openai")]: OpenAI,
  [HarnessDriverKind.make("anthropic")]: AnthropicIcon,
  [HarnessDriverKind.make("openrouter")]: OpenRouterIcon,
  [HarnessDriverKind.make("ollama")]: OllamaIcon,
};

const HARNESS_TEXT_COLOR_BY_HARNESS: Partial<Record<HarnessDriverKind, string>> = {
  [HarnessDriverKind.make("codex")]: "text-black dark:text-white",
  [HarnessDriverKind.make("claudeAgent")]: "text-[#d97757]",
  [HarnessDriverKind.make("antigravity")]: "text-[#5b87bf]",
  [HarnessDriverKind.make("openai")]: "text-black dark:text-white",
  [HarnessDriverKind.make("anthropic")]: "text-black dark:text-white",
  [HarnessDriverKind.make("openrouter")]: "text-black dark:text-white",
  [HarnessDriverKind.make("ollama")]: "text-black dark:text-white",
};

const BUNDLED_LOGO_COLOR_BY_HARNESS: Partial<Record<HarnessDriverKind, string>> = {
  [HarnessDriverKind.make("claudeAgent")]: "#d97757",
  [HarnessDriverKind.make("antigravity")]: "#5b87bf",
};

/** The logo's own color, or null for logos that swap between black and white per theme. */
export function harnessLogoColor(driverKind: HarnessDriverKind): string | null {
  const fill = harnessClients.get(driverKind)?.icon?.fill;
  if (fill) return fill.light === fill.dark ? fill.light : null;
  return BUNDLED_LOGO_COLOR_BY_HARNESS[driverKind] ?? null;
}

export function harnessTextColor(driverKind: HarnessDriverKind): {
  readonly className?: string;
  readonly style?: CSSProperties;
} {
  const icon = harnessClients.get(driverKind)?.icon;
  if (icon) {
    return {
      className: "text-(--icon-light) dark:text-(--icon-dark)",
      style: { "--icon-light": icon.fill.light, "--icon-dark": icon.fill.dark } as CSSProperties,
    };
  }
  const className = HARNESS_TEXT_COLOR_BY_HARNESS[driverKind];
  return className ? { className } : {};
}

export function resolveHarnessInstanceAcpRegistryIconUrl(input: {
  readonly driverKind: HarnessDriverKind;
  readonly agentId?: string | undefined;
  readonly iconUrl?: string | undefined;
}): string | null {
  if (input.driverKind !== "acpRegistry") return null;
  return (
    resolveOfficialAcpRegistryIconUrl(input.iconUrl ?? null) ??
    officialAcpRegistryIconUrlForAgentId(input.agentId?.trim() || null)
  );
}

export const HarnessInstanceIcon = memo(function HarnessInstanceIcon(props: {
  driverKind: HarnessDriverKind;
  displayName: string;
  accentColor?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  showBadge?: boolean;
  badgeContent?: "initials" | "none";
  size?: "default" | "compact";
  className?: string;
  iconClassName?: string;
  badgeClassName?: string;
  indicatorBackground?: string;
}) {
  const Icon = HARNESS_ICON_BY_HARNESS[props.driverKind] ?? null;
  const packageIcon = harnessClients.get(props.driverKind)?.icon;
  const indicatorBackground = props.indicatorBackground ?? "var(--card)";
  const accentColor = normalizeHarnessAccentColor(props.accentColor);
  const accentStyle = accentColor
    ? ({
        "--harness-accent": accentColor,
        "--harness-accent-foreground": harnessAccentForegroundColor(accentColor),
      } as CSSProperties)
    : undefined;
  const badgeContent = props.badgeContent ?? "initials";
  const iconClassName = cn(props.size === "compact" && "size-3.5", props.iconClassName);
  const isAcpRegistry = props.driverKind === "acpRegistry";
  // A custom OpenAI-compatible endpoint has no brand: show its name, marked with the protocol.
  const isCustomEndpoint = props.driverKind === "openaiCompatible";
  const acpRegistryIconUrl = resolveHarnessInstanceAcpRegistryIconUrl({
    driverKind: props.driverKind,
    agentId: props.acpRegistryAgentId,
    iconUrl: props.acpRegistryIconUrl,
  });

  return (
    <span
      className={cn(
        "relative isolate z-30 inline-flex shrink-0 items-center justify-center overflow-visible",
        props.className,
      )}
      style={accentStyle}
      data-harness-accent-color={accentColor}
    >
      {isAcpRegistry ? (
        <AcpRegistryAgentIcon
          className={cn("size-5 rounded-none bg-transparent", iconClassName)}
          fallbackClassName="size-full"
          icon={acpRegistryIconUrl}
        />
      ) : isCustomEndpoint ? (
        // The tile is a size container: below ~18px it keeps one letter and drops the mark.
        <span
          className={cn(
            "@container relative flex size-5 shrink-0 items-center justify-center rounded-md border bg-card text-4xs font-semibold leading-none text-foreground",
            iconClassName,
          )}
          aria-hidden
        >
          {Array.from(harnessInstanceInitials(props.displayName))[0]}
          <span className="@max-[1.1rem]:hidden">
            {Array.from(harnessInstanceInitials(props.displayName)).slice(1).join("")}
          </span>
          <span
            className={cn(
              "pointer-events-none absolute right-[-0.3125rem] bottom-[-0.3125rem] z-10 flex size-3 items-center justify-center rounded-full border bg-card text-foreground shadow-sm @max-[1.1rem]:hidden",
              props.badgeClassName,
            )}
            style={{ borderColor: indicatorBackground }}
          >
            <OpenAI className="size-2" />
          </span>
        </span>
      ) : packageIcon ? (
        <HarnessPackageIcon
          icon={packageIcon}
          className={cn("size-5 shrink-0", iconClassName)}
          aria-hidden
        />
      ) : Icon ? (
        <Icon className={cn("size-5 shrink-0", iconClassName)} aria-hidden />
      ) : (
        <span className={cn("text-3xs font-semibold leading-none", iconClassName)}>
          {harnessInstanceInitials(props.displayName)}
        </span>
      )}
      {isCustomEndpoint ? null : props.showBadge ? (
        <span
          className={cn(
            "pointer-events-none absolute right-0 bottom-0 z-10 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border px-0.5 text-4xs font-semibold leading-none shadow-sm",
            accentColor
              ? "bg-(--harness-accent) text-(--harness-accent-foreground)"
              : "bg-card text-muted-foreground",
            props.size === "compact" &&
              "right-[-0.1875rem] bottom-[-0.1875rem] h-3 min-w-3 px-0.5 text-5xs",
            props.badgeClassName,
          )}
          style={{ borderColor: indicatorBackground }}
          aria-hidden
        >
          {badgeContent === "initials" ? harnessInstanceInitials(props.displayName) : null}
        </span>
      ) : null}
    </span>
  );
});
