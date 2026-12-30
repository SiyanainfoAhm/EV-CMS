# Virtual chargers: enable / disable

The virtual chargers are simulated OCPP charge points. They run inside the OCPP gateway, so the prepaid flow can be tested end to end without hardware.

| Charge point ID | Type | Connectors |
|---|---|---|
| `DFCCIL-VIRTUAL-01` | DC | 1 |
| `DFCCIL-VIRTUAL-02` | DC | 2 |
| `DFCCIL-VIRTUAL-AC-01` | AC Slow, 7.4 kW | 1 (Type-2) |

Disabling them hides them; nothing is deleted. Charger, connector, session, order and payment rows are all kept, so enabling them again takes two steps.

## How it works

Two switches control the virtual chargers:

1. **Database: `EV_Chargers.retired_at`.** When it is set, the read rules on `EV_Chargers` and `EV_ChargerConnectors` hide the charger from the web and mobile apps. The prepaid reserve function (`ev_dfccil_reserve_demo`) also refuses it. Both switches were added in `supabase/migrations/20261230_retire_virtual_chargers.sql`.
2. **Gateway: the `VIRTUAL_CHARGE_POINTS` env var** in `ocpp-gateway/fly.toml`. When it is set, the gateway starts the simulated chargers. When it is not set, the simulator code (`ocpp-gateway/src/virtual/`) does nothing.

When SSO is on, the mobile app does not query Supabase directly. Its requests go through the server's SSO data proxy (`api/mobile.js` → `server/sso/data-policy.js`), which uses the service-role key and so bypasses the read rules. That proxy adds `retired_at=is.null` to every `EV_Chargers` list request itself. Past sessions still load their charger, because that lookup is an embedded join.

The mobile app needs no change in either direction. It reads chargers from the database and refreshes live.

The web admin portal follows the same rule: retired chargers are hidden there too, because both apps read with the anon key.

---

## Disable (hide) the virtual chargers

Run the SQL steps in the Supabase SQL Editor.

### 1. Check for open prepaid orders

```sql
SELECT o.id, o.payment_state, o.mock_stopped_at, c.charge_point_id
FROM "EV_DfccilDemoOrders" o
JOIN "EV_Chargers" c ON c.id = o.charger_id
WHERE c.charge_point_id LIKE 'DFCCIL-VIRTUAL-%'
  AND (o.payment_state = 'pending' OR (o.payment_state = 'paid' AND o.mock_stopped_at IS NULL));
```

If this returns rows, do not continue yet. A user with an open order cannot start a prepaid charge on **any** charger (`PREPAID_ORDER_UNRESOLVED`). Once the charger is hidden, they also cannot close that order from the app.

Check the session behind each open order:

```sql
SELECT o.id, o.session_id, s.status AS session_status
FROM "EV_DfccilDemoOrders" o
LEFT JOIN "EV_ChargingSessions" s ON s.id = o.session_id
WHERE o.id IN ('<order id>', '<order id>');
```

- **`session_status` is anything except `active`, or `session_id` is empty:** close the order:
  ```sql
  UPDATE "EV_DfccilDemoOrders" SET mock_stopped_at = now()
  WHERE id IN ('<order id>', '<order id>') AND mock_stopped_at IS NULL;
  ```
  If `session_id` is empty and real money was taken, check whether a refund is due.
- **`session_status` is `active`:** stop the session from the app or admin portal first, then rerun the check.

Continue only when the check query returns no rows.

### 2. Retire the chargers in the database

On a database where `20261230_retire_virtual_chargers.sql` has **never** been run, run that migration. It adds the column, the read rules and the reserve-function check.

If the migration has been run before, this is enough:

```sql
UPDATE "EV_Chargers" SET retired_at = now(), status = 'offline'
WHERE charge_point_id LIKE 'DFCCIL-VIRTUAL-%' AND retired_at IS NULL;
```

The SQL Editor warns that the query is destructive. That warning appears for any `UPDATE`, `ALTER` or `DROP POLICY`. No rows are deleted.

### 3. Stop the simulator

In `ocpp-gateway/fly.toml`, comment out the line:

```toml
  # VIRTUAL_CHARGE_POINTS = 'DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2,DFCCIL-VIRTUAL-AC-01:1:7.4'
```

Then, from `ocpp-gateway/`:

```bash
fly secrets list                          # if VIRTUAL_CHARGE_POINTS is listed here, it overrides fly.toml:
fly secrets unset VIRTUAL_CHARGE_POINTS   # only if listed
fly deploy
```

### 4. Reset the status

Until the deploy finishes, the simulator keeps marking the chargers online. Once it has finished, reset the status:

```sql
UPDATE "EV_Chargers" SET status = 'offline' WHERE retired_at IS NOT NULL;
UPDATE "EV_ChargerConnectors" g SET status = 'Unavailable'
FROM "EV_Chargers" c WHERE g.charger_id = c.id AND c.retired_at IS NOT NULL;
```

### 5. Verify

```sql
SELECT charge_point_id, status, retired_at FROM "EV_Chargers" WHERE charge_point_id LIKE 'DFCCIL-VIRTUAL-%';
```

- All rows should show `retired_at` set and `status = offline`, and stay that way after a minute. If a status goes back to `online`, the simulator is still running: check that the deploy went out.
- The SQL Editor bypasses the read rules, so you still see the rows here. That is expected.
- In the mobile app, the virtual chargers should be gone from the list. Past session history should still open.

### 6. Commit

Commit the `fly.toml` change, so the next deploy from any checkout keeps the simulator off.

---

## Enable (restore) the virtual chargers

### 1. Un-retire the chargers in the database

Run `scripts/restore-virtual-chargers.sql`, or:

```sql
UPDATE "EV_Chargers" SET retired_at = NULL WHERE charge_point_id LIKE 'DFCCIL-VIRTUAL-%';
```

To restore only one charger, use its exact ID instead of the `LIKE` pattern.

### 2. Start the simulator

In `ocpp-gateway/fly.toml`, uncomment:

```toml
  VIRTUAL_CHARGE_POINTS = 'DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2,DFCCIL-VIRTUAL-AC-01:1:7.4'
```

Format: `ID[:connectors[:powerKw]]`, comma-separated. To run only some chargers, list only those. Then, from `ocpp-gateway/`:

```bash
fly deploy
```

The simulated chargers connect to the gateway and set themselves to `online` / `Available`. There is no status to reset by hand.

### 3. Verify

```sql
SELECT charge_point_id, status, retired_at FROM "EV_Chargers" WHERE charge_point_id LIKE 'DFCCIL-VIRTUAL-%';
```

- `retired_at` should be empty and `status` should be `online`.
- In the mobile app, the chargers appear in the list again. Run one prepaid charge to confirm.

### 4. Commit

Commit the `fly.toml` change.

---

## Full rollback of the hiding mechanism (rarely needed)

To remove the read-rule filter itself, not just un-hide the chargers:

```sql
UPDATE "EV_Chargers" SET retired_at = NULL WHERE retired_at IS NOT NULL;
DROP POLICY IF EXISTS "ev_anon_select_chargers" ON "EV_Chargers";
CREATE POLICY "ev_anon_select_chargers" ON "EV_Chargers" FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "ev_anon_select_connectors" ON "EV_ChargerConnectors";
CREATE POLICY "ev_anon_select_connectors" ON "EV_ChargerConnectors" FOR SELECT TO anon, authenticated USING (true);
```

To restore the reserve function without the retired check, re-run `ev_dfccil_reserve_demo` from `supabase/migrations/20261229_dfccil_prepaid_minute_floor.sql`. The `retired_at` column can stay: it has no effect while it is empty.

## Running the simulator locally

To test against a local gateway without touching Fly:

```bash
cd ocpp-gateway
VIRTUAL_CHARGE_POINTS=DFCCIL-VIRTUAL-01,DFCCIL-VIRTUAL-02:2,DFCCIL-VIRTUAL-AC-01:1:7.4 \
OCPP_GATEWAY_WS=ws://localhost:4040/ocpp npm run virtual-cp
```

The chargers must not be retired in the database you point at, or the apps will not show them.
