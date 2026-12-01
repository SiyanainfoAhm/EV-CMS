import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { demoOperation } from "../server/payments/prepaid-demo.js";

test("demo reserves the selected amount and server-priced time, and verifies the exact charge", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE TABLE "EV_Users"(id uuid PRIMARY KEY,sso_sub text,role text,status text);
      CREATE TABLE "EV_PrepaidPlans"(id uuid PRIMARY KEY,mode text,value numeric,is_active boolean);
      CREATE TABLE "EV_Tariffs"(id uuid PRIMARY KEY,rate_per_kwh numeric,session_fee numeric,gst_percent numeric,is_active boolean);
      CREATE TABLE "EV_Chargers"(id uuid PRIMARY KEY,tariff_id uuid,max_power_kw numeric);
      CREATE TABLE "EV_ChargerConnectors"(charger_id uuid,connector_id integer,PRIMARY KEY(charger_id,connector_id));
    `);
    await db.exec(await readFile(new URL("../supabase/migrations/20261201_dfccil_prepaid_demo.sql", import.meta.url), "utf8"));
    const ids = Array.from({ length: 6 }, () => randomUUID());
    const [user, subject, other, otherSubject, charger, tariff] = ids;
    await db.query('INSERT INTO "EV_Users" VALUES($1,$2,\'User\',\'active\'),($3,$4,\'User\',\'active\')', ids.slice(0, 4));
    await db.query('INSERT INTO "EV_Tariffs" VALUES($1,18,5,18,true)', [tariff]);
    await db.query('INSERT INTO "EV_Chargers" VALUES($1,$2,60)', [charger, tariff]);
    await db.query('INSERT INTO "EV_ChargerConnectors" VALUES($1,1)', [charger]);
    const reserve = (actor, virtual, mode, value, amount, request = randomUUID()) =>
      db.query("SELECT ev_dfccil_reserve_demo($1,$2,$3,$4,1,NULL,$5,$6,$7,'EV001') AS result",
        [actor, virtual, request, charger, mode, value, amount]);
    await assert.rejects(reserve(user, subject, "amount", 50, 1), /PREPAID_PLAN_CHANGED/);
    const request = randomUUID();
    const first = (await reserve(user, subject, "amount", 50, 50, request)).rows[0].result;
    assert.equal(first.attempt.amount, 50);
    assert.equal((await reserve(user, subject, "amount", 50, 50, request)).rows[0].result.created, false);
    assert.equal((await reserve(other, otherSubject, "time", 10, 218.3)).rows[0].result.attempt.amount, 218.3);
    await db.query('UPDATE "EV_DfccilDemoOrders" SET order_id=\'ORDER12345\' WHERE id=$1', [first.attempt.id]);
    await assert.rejects(db.query('UPDATE "EV_DfccilDemoOrders" SET mock_started_at=now() WHERE id=$1', [first.attempt.id]), /check constraint/);
    const verify = (amount) => db.query("SELECT * FROM ev_dfccil_verify_demo($1,$2,$3)", [user, first.attempt.id,
      JSON.stringify({ orderId: "ORDER12345", appId: "EV001", amount, status: "CHARGED", statusGroup: "SUCCESS" })]);
    await assert.rejects(verify(1), /GATEWAY_AMOUNT_MISMATCH/);
    assert.equal((await verify(50)).rows[0].payment_state, "paid");
  } finally { await db.close(); }
});

test("demo creation is gated before contacting payment services", async () => {
  const auth = { user: { id: randomUUID(), role: "User" }, claims: { virtualId: randomUUID() } };
  const input = { operation: "create" };
  const never = () => assert.fail("No payment service or database access expected");
  await assert.rejects(demoOperation(input, auth, {}, {}, never), { status: 503 });
  await assert.rejects(demoOperation(input, auth, {}, { DFCCIL_PREPAID_DEMO_ENABLED: "true" }, never), { status: 403 });
});

test("simulated meter grows with time, bills the tariff snapshot, and stops at the paid cap", async () => {
  const { simulateSession } = await import("../server/payments/prepaid-demo.js");
  const start = Date.parse("2026-12-01T00:00:00Z");
  const row = { mock_started_at: new Date(start).toISOString(), mock_stopped_at: null,
    energy_cap_kwh: 2.354, rate_per_kwh: 18, session_fee: 0, gst_percent: 18, amount: 50 };
  assert.equal(simulateSession({ ...row, mock_started_at: null }, 60), null);
  const mid = simulateSession(row, 60, start + 60000);
  assert.equal(mid.energyKwh, 1);
  assert.equal(mid.cost, 21.24);
  assert.equal(mid.powerKw, 60);
  const done = simulateSession(row, 60, start + 3600000);
  assert.equal(done.energyKwh, 2.354);
  assert.ok(done.cost <= 50);
  assert.equal(done.powerKw, 0);
  const stopped = simulateSession({ ...row, mock_stopped_at: new Date(start + 30000).toISOString() }, 60, start + 3600000);
  assert.equal(stopped.energyKwh, 0.5);
  assert.equal(stopped.stopReason, "user");
});

test("an unpaid demo order can be abandoned only when DFCCIL cannot still charge it", async () => {
  const { abandonVerdict } = await import("../server/payments/prepaid-demo.js");
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ago = (min) => new Date(now - min * 60000).toISOString();
  const row = { order_id: "ORDER12345", reported_status: "INITIATED", status_checked_at: ago(0.5), created_at: ago(45) };
  assert.deepEqual(abandonVerdict(row, now), { ok: true, state: "cancelled" });
  assert.equal(abandonVerdict({ ...row, created_at: ago(10) }, now).ok, false);
  assert.equal(abandonVerdict({ ...row, status_checked_at: ago(10) }, now).ok, false);
  assert.equal(abandonVerdict({ ...row, reported_status: "PaymentLinkUsed" }, now).ok, false);
  assert.deepEqual(abandonVerdict({ ...row, reported_status: "TIMEOUT", created_at: ago(1) }, now), { ok: true, state: "failed" });
  assert.equal(abandonVerdict({ ...row, order_id: null, status_checked_at: null }, now).ok, true);
});
