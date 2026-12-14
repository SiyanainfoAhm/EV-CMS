BEGIN;

-- Third virtual OCPP point for AC slow charging tests (one Type-2 connector at 7.4 kW).
-- The active AC tariff is linked so mobile payment flow classifies it as AC Slow.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public."EV_Tariffs" WHERE applies_to = 'AC Slow' AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Cannot add DFCCIL-VIRTUAL-AC-01: no active AC Slow tariff exists';
  END IF;
END $$;

INSERT INTO public."EV_Chargers" (
  charge_point_id, name, manufacturer, model, charger_type, max_power_kw,
  status, location, is_simulated, tariff_id, allow_admin_bypass
)
SELECT
  'DFCCIL-VIRTUAL-AC-01', 'DFCCIL Virtual AC Charger 01', 'EV-CMS', 'Virtual Charge Point',
  'AC Slow', 7.4, 'offline', 'Virtual (no hardware) — end-to-end testing', false, t.id, true
FROM public."EV_Tariffs" t
WHERE t.applies_to = 'AC Slow' AND t.is_active = true
LIMIT 1
ON CONFLICT (charge_point_id) DO NOTHING;

INSERT INTO public."EV_ChargerConnectors" (charger_id, connector_id, connector_type, max_power_kw, status)
SELECT id, 1, 'Type-2', 7.4, 'Unavailable'
FROM public."EV_Chargers"
WHERE charge_point_id = 'DFCCIL-VIRTUAL-AC-01'
ON CONFLICT (charger_id, connector_id) DO NOTHING;

COMMIT;
