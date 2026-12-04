import { msg } from "gt-react";

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;
const ACP_REGISTRY_IDENTITY_STEP = 1;

const HARNESS_STEP = msg("Harness", { $context: "wizard step" });
const IDENTITY_STEP_LABEL = msg("Identity", { $context: "wizard step" });

export const ADD_HARNESS_WIZARD_STEPS = [
  HARNESS_STEP,
  IDENTITY_STEP_LABEL,
  msg("Config", { $context: "wizard step" }),
] as const;
export const ACP_REGISTRY_WIZARD_STEPS = [
  HARNESS_STEP,
  IDENTITY_STEP_LABEL,
  msg("Sign in", { $context: "wizard step" }),
] as const;
export const LOCAL_ACP_WIZARD_STEPS = [HARNESS_STEP, IDENTITY_STEP_LABEL] as const;

export interface HarnessIdentityDraft {
  readonly label: string;
  readonly accentColor: string;
  readonly instanceIdOverride: string | null;
}

const EMPTY_HARNESS_IDENTITY_DRAFT: HarnessIdentityDraft = {
  label: "",
  accentColor: "",
  instanceIdOverride: null,
};

export function getHarnessIdentityDraft(
  drafts: Readonly<Record<string, HarnessIdentityDraft>>,
  driver: string,
): HarnessIdentityDraft {
  return drafts[driver] ?? EMPTY_HARNESS_IDENTITY_DRAFT;
}

export function updateHarnessIdentityDraft(
  drafts: Readonly<Record<string, HarnessIdentityDraft>>,
  driver: string,
  update: Partial<HarnessIdentityDraft>,
): Record<string, HarnessIdentityDraft> {
  return {
    ...drafts,
    [driver]: { ...getHarnessIdentityDraft(drafts, driver), ...update },
  };
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, { readonly driver: string; readonly config?: unknown }>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== "acpRegistry" ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly identityStep?: number;
    readonly prerequisite?: {
      readonly step: number;
      readonly error: string | null;
    };
  },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const identityStep = validation.identityStep ?? IDENTITY_STEP;
  const prerequisite = validation.prerequisite;

  if (prerequisite?.error && currentStep <= prerequisite.step && targetStep > prerequisite.step) {
    return {
      kind: "blocked",
      step: Math.min(prerequisite.step, lastStep),
      error: prerequisite.error,
    };
  }

  const movesForwardPastIdentity = currentStep <= identityStep && targetStep > identityStep;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(identityStep, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

export function resolveAcpRegistryWizardNavigation(
  currentStep: number,
  requestedStep: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly selectionError: string | null;
  },
): WizardNavigation {
  return resolveWizardNavigation(currentStep, requestedStep, ACP_REGISTRY_WIZARD_STEPS.length, {
    instanceIdError: validation.instanceIdError,
    identityStep: ACP_REGISTRY_IDENTITY_STEP,
    prerequisite: { step: 0, error: validation.selectionError },
  });
}
