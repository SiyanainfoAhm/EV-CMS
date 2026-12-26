import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionDisplayStatus, requestPhysicalStop } from "../mobile/src/utils/sessionLifecycle.ts";

test("an accepted transaction without power stays Preparing", () => {
  assert.equal(sessionDisplayStatus({ status: "active", energyKwh: 0 }), "Preparing");
  assert.equal(sessionDisplayStatus({ status: "active", energyKwh: 0, connectorStatus: "Preparing" }), "Preparing");
});
test("charger status wins over historical energy", () => {
  assert.equal(sessionDisplayStatus({ status: "active", energyKwh: 0.5, connectorStatus: "SuspendedEV" }), "SuspendedEV");
  assert.equal(sessionDisplayStatus({ status: "active", energyKwh: 0, connectorStatus: "Charging" }), "Charging");
  assert.equal(sessionDisplayStatus({ status: "completed", energyKwh: 0, connectorStatus: "Available" }), "completed");
});
test("meter evidence can confirm charging when connector status is missing", () => {
  assert.equal(sessionDisplayStatus({ status: "active", energyKwh: 0.01 }), "Charging");
});
test("an accepted but unconfirmed physical stop remains pending", async () => {
  assert.equal(await requestPhysicalStop(async () => ({ accepted: true }), async () => false), "pending");
  assert.equal(await requestPhysicalStop(async () => ({ accepted: true }), async () => true), "confirmed");
});
test("rejected and failed physical stops are surfaced without polling or fallback", async () => {
  let polls = 0;
  const wait = async () => { polls++; return true; };
  await assert.rejects(requestPhysicalStop(async () => ({ accepted: false }), wait), /rejected/);
  await assert.rejects(requestPhysicalStop(async () => { throw new Error("Connection lost"); }, wait), /Connection lost/);
  assert.equal(polls, 0);
});

// The authenticated mobile API must permit the connector status projection.
import { safeSelect } from "../server/sso/data-policy.js";
test("mobile session projection includes the charger-reported connector status", () => {
  const select = safeSelect("*, EV_Chargers ( *, EV_ChargerConnectors ( connector_id, status ) ), EV_Users ( full_name )", "EV_ChargingSessions");
  assert.ok(select.includes("EV_ChargerConnectors(connector_id,status)"));
});
