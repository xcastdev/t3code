export type MobileStageLabel = "Beta" | "Dev";

export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel {
  return appVariant === "development" ? "Dev" : "Beta";
}
