/*
 * Exports:
 * - WorkbenchScreenshotDelivery: acknowledged screenshot delivery through the provider's supported mechanism.
 * - WorkbenchScreenshotOutcome: a delivery, or the screenshot's turn ending before it could steer it.
 * - WorkbenchProviderBrowse: deliver a Browse screenshot to the provider's model; Workbench records Browse results itself.
 */
export type WorkbenchScreenshotDelivery =
  | { kind: "injected"; acceptedAt: number; turnId: string }
  | { kind: "steered"; turnId: string };

export type WorkbenchScreenshotOutcome = WorkbenchScreenshotDelivery | { kind: "turnEnded" };

export interface WorkbenchProviderBrowse {
  /** Steers only `turnId` while it is live, never starting a turn; `hidden` screenshots reach the model without a transcript image card. */
  screenshot(input: { threadId: string; turnId: string; imageUrl: string; hidden?: boolean }): Promise<WorkbenchScreenshotDelivery>;
}
