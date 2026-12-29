import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { prepaidOperation } from "../server/payments/prepaid.js";

test("prepaid reserves the selected amount and server-priced time, and verifies the exact charge", async () => {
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
    await db.exec('CREATE TABLE "EV_ChargingSessions"(id uuid PRIMARY KEY)');
    await db.exec('ALTER TABLE "EV_Chargers" ADD COLUMN charge_point_id text UNIQUE, ADD COLUMN name text, ADD COLUMN manufacturer text, ADD COLUMN model text, ADD COLUMN charger_type text, ADD COLUMN status text, ADD COLUMN location text, ADD COLUMN is_simulated boolean, ADD COLUMN allow_admin_bypass boolean, ALTER COLUMN id SET DEFAULT gen_random_uuid()');
    await db.exec('ALTER TABLE "EV_ChargerConnectors" ADD COLUMN connector_type text, ADD COLUMN max_power_kw numeric, ADD COLUMN status text');
    await db.exec(await readFile(new URL("../supabase/migrations/20261202_dfccil_prepaid_ocpp_start.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../supabase/migrations/20261202_dfccil_prepaid_min_amount.sql", import.meta.url), "utf8"));
    await db.exec('ALTER TABLE "EV_Tariffs" ADD COLUMN applies_to text, ADD COLUMN created_at timestamptz DEFAULT now()');
    await db.exec('ALTER TABLE "EV_PrepaidPlans" ADD COLUMN label text, ADD COLUMN sort_order integer');
    await db.exec(await readFile(new URL("../supabase/migrations/20261228_dfccil_prepaid_type_default_tariff.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../supabase/migrations/20261229_dfccil_prepaid_minute_floor.sql", import.meta.url), "utf8"));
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
    const [minuteUser, minuteSubject] = [randomUUID(), randomUUID()];
    await db.query('INSERT INTO "EV_Users" VALUES($1,$2,\'User\',\'active\')', [minuteUser, minuteSubject]);
    assert.equal((await reserve(minuteUser, minuteSubject, "time", 1, 27.14)).rows[0].result.attempt.plan_value, 1,
      "one-minute prepaid time plans are accepted by the server");
    const [small, smallSubject] = [randomUUID(), randomUUID()];
    await db.query('INSERT INTO "EV_Users" VALUES($1,$2,\'User\',\'active\')', [small, smallSubject]);
    assert.equal((await reserve(small, smallSubject, "amount", 10, 10)).rows[0].result.attempt.amount, 10, "amounts below the old ₹50 minimum are allowed");
    // A charger with no usable tariff of its own is priced from the active default for its type.
    const tariffUsed = async () => {
      const [id, virtual] = [randomUUID(), randomUUID()];
      await db.query('INSERT INTO "EV_Users" VALUES($1,$2,\'User\',\'active\')', [id, virtual]);
      return (await reserve(id, virtual, "amount", 100, 100)).rows[0].result.attempt.tariff_id;
    };
    const [acDefault, dcDefault] = [randomUUID(), randomUUID()];
    await db.query('INSERT INTO "EV_Tariffs" VALUES($1,15,0,18,true,\'AC Slow\'),($2,1,0,0,true,\'DC Fast\')', [acDefault, dcDefault]);
    await db.query('UPDATE "EV_Chargers" SET charger_type=\'DC Fast\' WHERE id=$1', [charger]);
    assert.equal(await tariffUsed(), tariff, "a linked tariff wins over the type default");
    await db.query('UPDATE "EV_Tariffs" SET is_active=false WHERE id=$1', [tariff]);
    assert.equal(await tariffUsed(), dcDefault, "an inactive linked tariff falls back to the type default");
    await db.query('UPDATE "EV_Chargers" SET tariff_id=NULL WHERE id=$1', [charger]);
    assert.equal(await tariffUsed(), dcDefault, "no linked tariff uses the type default");
    await db.query('UPDATE "EV_Tariffs" SET is_active=false WHERE id=$1', [dcDefault]);
    await assert.rejects(tariffUsed(), /PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE/);
    await db.query('UPDATE "EV_DfccilDemoOrders" SET order_id=\'ORDER12345\' WHERE id=$1', [first.attempt.id]);
    await assert.rejects(db.query('UPDATE "EV_DfccilDemoOrders" SET mock_started_at=now() WHERE id=$1', [first.attempt.id]), /check constraint/);
    const verify = (amount) => db.query("SELECT * FROM ev_dfccil_verify_demo($1,$2,$3)", [user, first.attempt.id,
      JSON.stringify({ orderId: "ORDER12345", appId: "EV001", amount, status: "CHARGED", statusGroup: "SUCCESS" })]);
    await assert.rejects(verify(1), /GATEWAY_AMOUNT_MISMATCH/);
    assert.equal((await verify(50)).rows[0].payment_state, "paid");
  } finally { await db.close(); }
});

test("paid orders need DFCCIL payments enabled before contacting payment services", async () => {
  const auth = { user: { id: randomUUID(), role: "User" }, claims: { virtualId: randomUUID() } };
  const input = { operation: "create" };
  const never = () => assert.fail("No payment service or database access expected");
  await assert.rejects(prepaidOperation(input, auth, {}, {}, never), { status: 503 });
});

test("a paid order's limits are copied onto the real OCPP session from the order snapshot", async () => {
  const { sessionLimits } = await import("../server/payments/prepaid.js");
  const now = Date.parse("2026-12-01T12:00:00Z");
  const row = { amount: "50", energy_cap_kwh: "2.353", plan_mode: "amount", plan_value: "50", tariff_id: "t1",
    rate_per_kwh: "18", session_fee: "0", gst_percent: "18" };
  const amount = sessionLimits(row, now);
  assert.equal(amount.payment_mode, "prepaid");
  assert.equal(amount.payment_status, "paid");
  assert.equal(amount.amount_due, 0);
  assert.equal(amount.prepaid_energy_cap_kwh, 2.353);
  assert.equal(amount.prepaid_total_inr, 50);
  assert.equal(amount.prepaid_expires_at, undefined);
  const time = sessionLimits({ ...row, plan_mode: "time", plan_value: "15" }, now);
  assert.equal(time.prepaid_duration_minutes, 15);
  assert.equal(time.prepaid_expires_at, "2026-12-01T12:15:00.000Z");
});

test("an unpaid prepaid order can be abandoned only when DFCCIL cannot still charge it", async () => {
  const { abandonVerdict } = await import("../server/payments/prepaid.js");
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ago = (min) => new Date(now - min * 60000).toISOString();
  const row = { order_id: "ORDER12345", created_at: ago(45) };
  assert.deepEqual(abandonVerdict(row, "INITIATED", now), { ok: true, state: "cancelled" });
  assert.equal(abandonVerdict({ ...row, created_at: ago(10) }, "INITIATED", now).ok, false);
  assert.equal(abandonVerdict(row, null, now).ok, false);
  assert.equal(abandonVerdict(row, "PaymentLinkUsed", now).ok, false);
  assert.deepEqual(abandonVerdict({ ...row, created_at: ago(1) }, "TIMEOUT", now), { ok: true, state: "failed" });
  assert.equal(abandonVerdict({ order_id: null, created_at: ago(45) }, null, now).ok, true);
});
