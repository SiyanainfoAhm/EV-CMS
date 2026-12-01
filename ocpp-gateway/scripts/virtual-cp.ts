/**
 * Runs virtual OCPP charge points from any machine against a gateway (no Fly deploy needed).
 *   npm run virtual-cp                        # DFCCIL-VIRTUAL-01 → live gateway
 *   VIRTUAL_CHARGE_POINTS=A,B OCPP_GATEWAY_WS=ws://localhost:4040/ocpp npm run virtual-cp
 */
import { VirtualChargePoint } from "../src/virtual/virtualChargePoint.js";

const url = (process.env.OCPP_GATEWAY_WS ?? "wss://ev-cms-ocpp-dfccil.fly.dev/ocpp").replace(/\/$/, "");
const ids = (process.env.VIRTUAL_CHARGE_POINTS ?? "DFCCIL-VIRTUAL-01").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
const powerKw = Number(process.env.VIRTUAL_CP_POWER_KW) > 0 ? Number(process.env.VIRTUAL_CP_POWER_KW) : 30;
const meterIntervalMs = Number(process.env.VIRTUAL_CP_METER_MS) >= 1000 ? Number(process.env.VIRTUAL_CP_METER_MS) : 10000;

const points = ids.map((chargePointId) => new VirtualChargePoint({ chargePointId, url, powerKw, meterIntervalMs }));
points.forEach((p) => p.start());
console.log(`[virtual-cp] ${ids.join(", ")} → ${url} at ${powerKw} kW (Ctrl+C to stop)`);
const shutdown = () => { points.forEach((p) => p.stop()); setTimeout(() => process.exit(0), 300); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
