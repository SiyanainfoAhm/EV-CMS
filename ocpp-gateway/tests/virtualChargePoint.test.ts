import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { VirtualChargePoint } from "../src/virtual/virtualChargePoint.js";

test("virtual charge point runs a full OCPP 1.6 remote start/meter/stop cycle", async () => {
  const seen: string[] = [];
  const replies: Record<string, unknown> = {};
  const wss = new WebSocketServer({ port: 0 });
  const port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws) => {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m[0] === 2) {
        const a = m[2];
        seen.push(a === "StatusNotification" ? `Status:${m[3].status}` : a);
        const r = a === "BootNotification" ? { status: "Accepted", interval: 300, currentTime: "" }
          : a === "StartTransaction" ? { transactionId: 42, idTagInfo: { status: "Accepted" } } : {};
        ws.send(JSON.stringify([3, m[1], r]));
      } else if (m[0] === 3) replies[m[1]] = m[2];
    });
    setTimeout(() => ws.send(JSON.stringify([2, "s1", "RemoteStartTransaction", { connectorId: 1, idTag: "MOBILE-x" }])), 200);
    setTimeout(() => ws.send(JSON.stringify([2, "s2", "RemoteStartTransaction", { connectorId: 1, idTag: "MOBILE-y" }])), 700);
    setTimeout(() => ws.send(JSON.stringify([2, "s3", "RemoteStopTransaction", { transactionId: 42 }])), 2300);
  });
  const cp = new VirtualChargePoint({ chargePointId: "VTEST", url: `ws://127.0.0.1:${port}/ocpp`, powerKw: 36, meterIntervalMs: 500, log: () => {} });
  cp.start();
  await new Promise((r) => setTimeout(r, 3000));
  cp.stop(); wss.close();

  assert.deepEqual(replies.s1, { status: "Accepted" });
  assert.deepEqual(replies.s2, { status: "Rejected" }, "busy connector refuses a second start");
  assert.deepEqual(replies.s3, { status: "Accepted" });
  assert.equal(seen[0], "BootNotification");
  assert.equal(seen[1], "Status:Preparing", "idle connector reports cable connected");
  const i = seen.indexOf("StartTransaction");
  assert.equal(seen[i + 1], "Status:Charging");
  assert.ok(seen.filter((s) => s === "MeterValues").length >= 2);
  const j = seen.indexOf("StopTransaction");
  assert.deepEqual(seen.slice(j, j + 3), ["StopTransaction", "Status:Finishing", "Status:Preparing"]);
});
