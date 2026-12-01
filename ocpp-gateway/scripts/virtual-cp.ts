/**
 * Runs virtual OCPP charge points from any machine against a gateway (no Fly deploy needed).
 *   npm run virtual-cp                        # DFCCIL-VIRTUAL-01 (1 gun) + DFCCIL-VIRTUAL-02 (2 guns) → live gateway
 *   VIRTUAL_CHARGE_POINTS=A,B OCPP_GATEWAY_WS=ws://localhost:4040/ocpp npm run virtual-cp
 */
import { parseVirtualChargePoints, VirtualChargePoint } from "../src/virtual/virtualChargePoint.js";

const url = (process.env.OCPP_GATEWAY_WS ?? "wss://ev-cms-ocpp-dfccil.fly.dev/ocpp").replace(/\/$/, "");
const points = parseVirtualChargePoints(process.env.VIRTUAL_CHARGE_POINTS ?? "DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2");
const ids = points.map((p) => `${p.chargePointId} (${p.connectors} gun${p.connectors > 1 ? "s" : ""})`);
const powerKw = Number(process.env.VIRTUAL_CP_POWER_KW) > 0 ? Number(process.env.VIRTUAL_CP_POWER_KW) : 30;
const meterIntervalMs = Number(process.env.VIRTUAL_CP_METER_MS) >= 1000 ? Number(process.env.VIRTUAL_CP_METER_MS) : 10000;

const running = points.map(({ chargePointId, connectors }) => new VirtualChargePoint({ chargePointId, connectors, url, powerKw, meterIntervalMs }));
running.forEach((p) => p.start());
console.log(`[virtual-cp] ${ids.join(", ")} → ${url} at ${powerKw} kW (Ctrl+C to stop)`);
const shutdown = () => { running.forEach((p) => p.stop()); setTimeout(() => process.exit(0), 300); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
