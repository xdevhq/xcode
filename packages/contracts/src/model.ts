import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { HarnessDriverKind } from "./harnessInstance.ts";

export const HarnessOptionDescriptorType = Schema.Literals(["select", "boolean"]);
export type HarnessOptionDescriptorType = typeof HarnessOptionDescriptorType.Type;

export const HarnessOptionChoice = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  isDefault: Schema.optional(Schema.Boolean),
});
export type HarnessOptionChoice = typeof HarnessOptionChoice.Type;

const HarnessOptionDescriptorBase = {
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
} as const;

export const SelectHarnessOptionDescriptor = Schema.Struct({
  ...HarnessOptionDescriptorBase,
  type: Schema.Literal("select"),
  options: Schema.Array(HarnessOptionChoice),
  currentValue: Schema.optional(TrimmedNonEmptyString),
  promptInjectedValues: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /**
   * `reasoning` marks the reasoning control when its id is an agent's own, such as an ACP
   * `thought_level`. `mode` marks the agent's own session mode, which can skip approvals.
   */
  role: Schema.optional(Schema.Literals(["reasoning", "mode"])),
});
export type SelectHarnessOptionDescriptor = typeof SelectHarnessOptionDescriptor.Type;

export const BooleanHarnessOptionDescriptor = Schema.Struct({
  ...HarnessOptionDescriptorBase,
  type: Schema.Literal("boolean"),
  currentValue: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.Literal("mode")),
});
export type BooleanHarnessOptionDescriptor = typeof BooleanHarnessOptionDescriptor.Type;

export const HarnessOptionDescriptor = Schema.Union([
  SelectHarnessOptionDescriptor,
  BooleanHarnessOptionDescriptor,
]);
export type HarnessOptionDescriptor = typeof HarnessOptionDescriptor.Type;

export const HarnessOptionSelectionValue = Schema.Union([TrimmedNonEmptyString, Schema.Boolean]);
export type HarnessOptionSelectionValue = typeof HarnessOptionSelectionValue.Type;

export const HarnessOptionSelection = Schema.Struct({
  id: TrimmedNonEmptyString,
  value: HarnessOptionSelectionValue,
});
export type HarnessOptionSelection = typeof HarnessOptionSelection.Type;

const LegacyHarnessOptionSelectionsObject = Schema.Record(Schema.String, Schema.Unknown);

const HarnessOptionSelectionsFromLegacyObject = LegacyHarnessOptionSelectionsObject.pipe(
  Schema.decodeTo(
    Schema.Array(HarnessOptionSelection),
    SchemaTransformation.transformEffect({
      decode: (record) => Effect.succeed(coerceLegacyOptionsObjectToArray(record)),
      encode: (selections) => Effect.succeed(canonicalSelectionsToLegacyObject(selections)),
    }),
  ),
);

export const HarnessOptionSelections = Schema.Union([
  Schema.Array(HarnessOptionSelection),
  HarnessOptionSelectionsFromLegacyObject,
]);
export type HarnessOptionSelections = typeof HarnessOptionSelections.Type;

function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<HarnessOptionSelection> {
  const entries: Array<HarnessOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === "string" ? rawKey.trim() : "";
    if (id.length === 0) continue;
    if (typeof rawValue === "string") {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === "boolean") {
      entries.push({ id, value: rawValue });
    }
  }
  return entries;
}

function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<HarnessOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

export const ModelCapabilities = Schema.Struct({
  optionDescriptors: Schema.optional(Schema.Array(HarnessOptionDescriptor)),
  /** Sent in place of `optionDescriptors` to clients that ask for `modelCapabilityProfiles`. */
  optionProfileId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ModelCapabilities = typeof ModelCapabilities.Type;

export const ModelCapabilityProfiles = Schema.Record(
  TrimmedNonEmptyString,
  ForwardCompatibleArray(HarnessOptionDescriptor),
);
export type ModelCapabilityProfiles = typeof ModelCapabilityProfiles.Type;

export const CustomModelEntry = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  capabilities: Schema.optional(ModelCapabilities),
});
export type CustomModelEntry = typeof CustomModelEntry.Type;

export const CustomModelSetting = Schema.Union([Schema.String, CustomModelEntry]);
export type CustomModelSetting = typeof CustomModelSetting.Type;

const CODEX_DRIVER_KIND = HarnessDriverKind.make("codex");
const CLAUDE_DRIVER_KIND = HarnessDriverKind.make("claudeAgent");
const CURSOR_DRIVER_KIND = HarnessDriverKind.make("cursor");
const GROK_DRIVER_KIND = HarnessDriverKind.make("grok");
const FX_DRIVER_KIND = HarnessDriverKind.make("fx");
const KIRO_DRIVER_KIND = HarnessDriverKind.make("kiro");
const MUSE_DRIVER_KIND = HarnessDriverKind.make("muse");
const PI_DRIVER_KIND = HarnessDriverKind.make("pi");
const ACP_REGISTRY_DRIVER_KIND = HarnessDriverKind.make("acpRegistry");
const OPENCODE_DRIVER_KIND = HarnessDriverKind.make("opencode");

export const DEFAULT_MODEL = "gpt-6.3-astra";

/** First model present in model/list wins; otherwise use Codex's isDefault. */
export const PREFERRED_DEFAULT_CODEX_MODELS: ReadonlyArray<string> = [
  DEFAULT_MODEL,
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
];
export const DEFAULT_TEXT_GENERATION_MODEL = "gpt-6-luna";
/** The model an Antigravity instance advertises as its default. Never send this ID to ACP. */
export const ANTIGRAVITY_DEFAULT_MODEL = "antigravity-default";
export const DEFAULT_TEXT_GENERATION_REASONING_EFFORT = "low";

/** Let Muse pick the account's default model. Never send this ID to Muse. */
export const MUSE_DEFAULT_MODEL = "default";

export const DEFAULT_MODEL_BY_HARNESS: Partial<Record<HarnessDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: "claude-opus-5-6",
  [CURSOR_DRIVER_KIND]: "auto",
  [FX_DRIVER_KIND]: "default",
  // Keeps the Kiro session's current model; real models come from its `model` config option.
  [KIRO_DRIVER_KIND]: "default",
  [MUSE_DRIVER_KIND]: MUSE_DEFAULT_MODEL,
  [ACP_REGISTRY_DRIVER_KIND]: "default",
  // "default" defers to the user's own Pi settings.json model selection.
  [PI_DRIVER_KIND]: "default",
  [OPENCODE_DRIVER_KIND]: "openai/gpt-5",
  [HarnessDriverKind.make("antigravity")]: ANTIGRAVITY_DEFAULT_MODEL,
};

export const DEFAULT_TEXT_GENERATION_MODEL_BY_HARNESS: Partial<Record<HarnessDriverKind, string>> =
  {
    [CODEX_DRIVER_KIND]: DEFAULT_TEXT_GENERATION_MODEL,
    [HarnessDriverKind.make("antigravity")]: ANTIGRAVITY_DEFAULT_MODEL,
    [CLAUDE_DRIVER_KIND]: "claude-haiku-5-5",
    [CURSOR_DRIVER_KIND]: "composer-2.5",
    [OPENCODE_DRIVER_KIND]: "opencode/big-pickle",
  };

export const MODEL_SLUG_ALIASES_BY_HARNESS: Partial<
  Record<HarnessDriverKind, Record<string, string>>
> = {
  [CODEX_DRIVER_KIND]: {
    "gpt-5-codex": "gpt-5.4",
    "5.4": "gpt-5.4",
    "5.3": "gpt-5.3-codex",
    "gpt-5.3": "gpt-5.3-codex",
    "5.3-spark": "gpt-5.3-codex-spark",
    "gpt-5.3-spark": "gpt-5.3-codex-spark",
  },
  [CLAUDE_DRIVER_KIND]: {},
  [CURSOR_DRIVER_KIND]: {
    composer: "composer-2.5",
    "composer-1.5": "composer-1.5",
    "composer-1": "composer-1.5",
    "opus-4.6-thinking": "claude-opus-4-6",
    "opus-4.6": "claude-opus-4-6",
    "sonnet-4.6-thinking": "claude-sonnet-4-6",
    "sonnet-4.6": "claude-sonnet-4-6",
    "opus-4.5-thinking": "claude-opus-4-5",
    "opus-4.5": "claude-opus-4-5",
  },
  [OPENCODE_DRIVER_KIND]: {},
};

/**
 * The service a harness's own sign-in serves models from. A harness missing here (Pi, OMP, fx)
 * goes by its driver kind, which its default model reports as its provider.
 */
const HARNESS_OWN_PROVIDERS: Partial<Record<HarnessDriverKind, string>> = {
  [HarnessDriverKind.make("acpRegistry")]: "acp",
  [HarnessDriverKind.make("antigravity")]: "google",
  [CODEX_DRIVER_KIND]: "openai",
  [CLAUDE_DRIVER_KIND]: "anthropic",
  [CURSOR_DRIVER_KIND]: "cursor",
  [GROK_DRIVER_KIND]: "xai",
  [KIRO_DRIVER_KIND]: "kiro",
  [MUSE_DRIVER_KIND]: "meta",
  [OPENCODE_DRIVER_KIND]: "opencode",
};

const ownProvider = (driver: HarnessDriverKind): string => HARNESS_OWN_PROVIDERS[driver] ?? driver;

/** A model's provider when its harness did not report one: a `provider/model` slug's prefix first. */
export const modelProviderFor = (driver: HarnessDriverKind, slug: string): string => {
  const separator = slug.indexOf("/");
  if (separator > 0) return slug.slice(0, separator);
  return ownProvider(driver);
};

/** Whether the model runs on the harness's own service, as Claude on an Anthropic sign-in does. */
export const harnessIsProvider = (
  driver: HarnessDriverKind,
  model: { readonly provider: string },
): boolean => ownProvider(driver) === model.provider;

/** The provider worth naming beside a model: none when it is the harness's own service. */
export const modelProviderLabel = (
  driver: HarnessDriverKind,
  model: { readonly provider: string },
): string | undefined => (harnessIsProvider(driver, model) ? undefined : model.provider);

export const HARNESS_DISPLAY_NAMES: Partial<Record<HarnessDriverKind, string>> = {
  [HarnessDriverKind.make("antigravity")]: "Antigravity",
  [CODEX_DRIVER_KIND]: "Codex",
  [CLAUDE_DRIVER_KIND]: "Claude",
  [CURSOR_DRIVER_KIND]: "Grok Build",
  [GROK_DRIVER_KIND]: "Grok Build (legacy ACP)",
  [FX_DRIVER_KIND]: "fx",
  [KIRO_DRIVER_KIND]: "Kiro",
  [MUSE_DRIVER_KIND]: "Muse Code",
  [ACP_REGISTRY_DRIVER_KIND]: "ACP Registry",
  [PI_DRIVER_KIND]: "Pi",
  [OPENCODE_DRIVER_KIND]: "OpenCode",
};
