export type MobileStageLabel = "Dev";

export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel | null {
  // oxlint-disable-next-line xcode/no-untranslated-copy -- release channel name
  return appVariant === "development" ? "Dev" : null;
}
