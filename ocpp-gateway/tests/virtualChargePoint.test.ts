import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { VirtualChargePoint } from "../src/virtual/virtualChargePoint.js";
import { prepaidAmountStopThresholdKwh } from "../src/ocpp/prepaidStop.js";

test("prepaid amount cutoff stops at the last virtual meter sample before the cap", () => {
  const threshold = prepaidAmountStopThresholdKwh(2, 30, 10);
  const previousTickKwh = 1.909;
  const nextTickKwh = 1.992;
  assert.ok(previousTickKwh < threshold, "do not stop a full sample early");
  assert.ok(nextTickKwh >= threshold, "stop on the last meter report before the cap");
});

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

test("charge point list parses gun counts", async () => {
  const { parseVirtualChargePoints } = await import("../src/virtual/virtualChargePoint.js");
  assert.deepEqual(parseVirtualChargePoints("dfccil-virtual-01, DFCCIL-VIRTUAL-02:2,X:0"), [
    { chargePointId: "DFCCIL-VIRTUAL-01", connectors: 1 },
    { chargePointId: "DFCCIL-VIRTUAL-02", connectors: 2 },
    { chargePointId: "X", connectors: 1 },
  ]);
});

test("a two-gun virtual charger charges on both guns at once", async () => {
  const replies: Record<string, unknown> = {};
  const statuses: string[] = [];
  let tx = 100;
  const wss = new WebSocketServer({ port: 0 });
  const port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws) => {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      if (m[0] === 2) {
        if (m[2] === "StatusNotification") statuses.push(`${m[3].connectorId}:${m[3].status}`);
        const r = m[2] === "BootNotification" ? { status: "Accepted", interval: 300 }
          : m[2] === "StartTransaction" ? { transactionId: ++tx, idTagInfo: { status: "Accepted" } } : {};
        ws.send(JSON.stringify([3, m[1], r]));
      } else if (m[0] === 3) replies[m[1]] = m[2];
    });
    setTimeout(() => ws.send(JSON.stringify([2, "g1", "RemoteStartTransaction", { connectorId: 1, idTag: "A" }])), 200);
    setTimeout(() => ws.send(JSON.stringify([2, "g2", "RemoteStartTransaction", { connectorId: 2, idTag: "B" }])), 500);
    setTimeout(() => ws.send(JSON.stringify([2, "g3", "RemoteStartTransaction", { connectorId: 3, idTag: "C" }])), 800);
  });
  const cp = new VirtualChargePoint({ chargePointId: "V2", connectors: 2, url: `ws://127.0.0.1:${port}/ocpp`, powerKw: 30, meterIntervalMs: 500, log: () => {} });
  cp.start();
  await new Promise((r) => setTimeout(r, 1500));
  cp.stop(); wss.close();
  assert.ok(statuses.includes("1:Preparing") && statuses.includes("2:Preparing"), "both guns report cable connected");
  assert.deepEqual([replies.g1, replies.g2, replies.g3], [{ status: "Accepted" }, { status: "Accepted" }, { status: "Rejected" }]);
  assert.ok(statuses.includes("1:Charging") && statuses.includes("2:Charging"));
});
