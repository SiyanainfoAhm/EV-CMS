/**
 * Energy delivered while a RemoteStop is in flight cannot be removed afterward.
 * Stop one observed meter interval before the cap so the next meter tick and
 * charger response latency do not routinely push a session over its limit.
 */
export function prepaidAmountStopThresholdKwh(
  capKwh: number,
  powerKw: number,
  meterIntervalSeconds: number,
  stopLatencySeconds = 0.5
): number {
  if (!Number.isFinite(capKwh) || capKwh <= 0) return 0;
  const interval = Number.isFinite(meterIntervalSeconds) && meterIntervalSeconds > 0
    ? Math.min(meterIntervalSeconds, 120)
    : 10;
  const latency = Number.isFinite(stopLatencySeconds) && stopLatencySeconds > 0
    ? Math.min(stopLatencySeconds, 10)
    : 0.5;
  const power = Number.isFinite(powerKw) && powerKw > 0 ? powerKw : 0;
  const safetyEnergyKwh = (power * (interval + latency)) / 3600;
  return Math.max(0, capKwh - safetyEnergyKwh);
}
