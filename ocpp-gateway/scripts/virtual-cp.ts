/**
 * Runs virtual OCPP charge points from any machine against a gateway (no Fly deploy needed).
 *   npm run virtual-cp                        # virtual DC 01/02 + AC 01 → live gateway
 *   VIRTUAL_CHARGE_POINTS=A,B OCPP_GATEWAY_WS=ws://localhost:4040/ocpp npm run virtual-cp
 */
import { parseVirtualChargePoints, VirtualChargePoint } from "../src/virtual/virtualChargePoint.js";

const url = (process.env.OCPP_GATEWAY_WS ?? "wss://ev-cms-ocpp-dfccil.fly.dev/ocpp").replace(/\/$/, "");
const points = parseVirtualChargePoints(process.env.VIRTUAL_CHARGE_POINTS ?? "DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2,DFCCIL-VIRTUAL-AC-01:1:7.4");
const powerKw = Number(process.env.VIRTUAL_CP_POWER_KW) > 0 ? Number(process.env.VIRTUAL_CP_POWER_KW) : 30;
const meterIntervalMs = Number(process.env.VIRTUAL_CP_METER_MS) >= 1000 ? Number(process.env.VIRTUAL_CP_METER_MS) : 10000;

const running = points.map(({ chargePointId, connectors, powerKw: pointPowerKw }) => new VirtualChargePoint({ chargePointId, connectors, url, powerKw: pointPowerKw ?? powerKw, meterIntervalMs }));
running.forEach((p) => p.start());
console.log(`[virtual-cp] ${points.map((p) => `${p.chargePointId} (${p.connectors} gun${p.connectors > 1 ? "s" : ""}, ${p.powerKw ?? powerKw} kW)`).join(", ")} → ${url} (Ctrl+C to stop)`);
const shutdown = () => { running.forEach((p) => p.stop()); setTimeout(() => process.exit(0), 300); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
