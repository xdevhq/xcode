import type { HarnessDriverKind } from "@xcode/contracts";
import type * as Schema from "effect/Schema";

export type HarnessSettingsSchema = {
  readonly fields: Readonly<Record<string, Schema.Top>>;
} & Schema.Top;

/** A secret the provider reads from its environment in place of a sign-in. */
export interface HarnessSignInKey {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder: string;
  /** Names the choice to use it, such as "Use API key". */
  readonly action: string;
  /** Said while neither is set up, such as "Sign in, or use an API key." */
  readonly choice: string;
}

export interface HarnessIcon {
  readonly viewBox: string;
  readonly fill: { readonly light: string; readonly dark: string };
  readonly paths: ReadonlyArray<{
    readonly d: string;
    readonly fillRule?: "evenodd" | "nonzero";
    readonly fill?: { readonly light: string; readonly dark: string };
    readonly gradient?: HarnessIconGradient;
  }>;
}

export interface HarnessIconGradient {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stops: ReadonlyArray<{ readonly offset: number; readonly color: string }>;
}

export interface HarnessClientDefinition {
  readonly driverKind: HarnessDriverKind;
  readonly label: string;
  readonly icon?: HarnessIcon;
  /** Model-name family prefixes the provider's own icon already shows, e.g. "Claude ". */
  readonly modelFamilies?: ReadonlyArray<string>;
  readonly settingsSchema: HarnessSettingsSchema;
  readonly signInKey?: HarnessSignInKey;
  /** Installs the provider's program in any terminal, where one command does. */
  readonly installCommand?: string;
  readonly hasDefaultInstance?: boolean;
  readonly badgeLabel?: string;
  /** `false` lists the provider under Add provider's "Show more" instead of up front. */
  readonly featured?: boolean;
  /** ACP Registry entries for this same agent, left out of Add provider's Registry list. */
  readonly acpRegistryAgentIds?: ReadonlyArray<string>;
  /** `true` when a command sharing a skill's name runs natively, so composers offer it over the skill. */
  readonly nativeCommandsShadowSkills?: boolean;
}

export function defineHarnessClient<const Definition extends HarnessClientDefinition>(
  definition: Definition,
): Definition {
  return definition;
}

export interface HarnessClientRegistry {
  readonly definitions: ReadonlyArray<HarnessClientDefinition>;
  readonly get: (driverKind: HarnessDriverKind | undefined) => HarnessClientDefinition | undefined;
}

export function makeHarnessClientRegistry(
  definitions: ReadonlyArray<HarnessClientDefinition>,
): HarnessClientRegistry {
  const byDriverKind = new Map<HarnessDriverKind, HarnessClientDefinition>();
  for (const definition of definitions) {
    if (byDriverKind.has(definition.driverKind)) {
      throw new Error(`Provider driver '${definition.driverKind}' is defined more than once.`);
    }
    byDriverKind.set(definition.driverKind, definition);
  }
  return {
    definitions,
    get: (driverKind) => (driverKind === undefined ? undefined : byDriverKind.get(driverKind)),
  };
}
