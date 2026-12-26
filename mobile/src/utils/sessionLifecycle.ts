/** A transaction can exist while a DC charger is still preparing the vehicle. */
export function sessionDisplayStatus(session: {
  status: string; connectorStatus?: string; energyKwh: number; currentPowerKw?: number;
}): string {
  if (session.status !== "active") return session.status;
  if (session.connectorStatus) return session.connectorStatus;
  if (session.energyKwh > 0 || (session.currentPowerKw ?? 0) > 0) return "Charging";
  return "Preparing";
}

/** Acceptance is not confirmation; a slow physical stop must not close a CMS session. */
export async function requestPhysicalStop(
  send: () => Promise<{ accepted: boolean }>,
  waitForConfirmation: () => Promise<boolean>
): Promise<"confirmed" | "pending"> {
  const result = await send();
  if (!result.accepted) throw new Error("The charger rejected the stop request. Check the charger and try again.");
  return await waitForConfirmation() ? "confirmed" : "pending";
}
