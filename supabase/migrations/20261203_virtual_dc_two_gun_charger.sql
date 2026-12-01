BEGIN;

-- Second virtual OCPP charge point: DC, two 30 kW guns (60 kW total), for end-to-end tests without hardware.
-- Run by the virtual charger runner / gateway as VIRTUAL_CHARGE_POINTS=...,DFCCIL-VIRTUAL-02:2.
-- allow_admin_bypass = true because paid starts use the admin-style RemoteStart on the current gateway.
INSERT INTO public."EV_Chargers" (charge_point_id, name, manufacturer, model, charger_type, max_power_kw,
  status, location, is_simulated, tariff_id, allow_admin_bypass)
SELECT 'DFCCIL-VIRTUAL-02', 'DFCCIL Virtual DC Charger 02', 'EV-CMS', 'Virtual Charge Point', 'DC Fast', 60,
  'offline', 'Virtual (no hardware) — end-to-end testing', false, t.id, true
FROM public."EV_Tariffs" t
WHERE t.id = 'e0000001-0000-4000-8000-000000000001'
ON CONFLICT (charge_point_id) DO NOTHING;

INSERT INTO public."EV_ChargerConnectors" (charger_id, connector_id, connector_type, max_power_kw, status)
SELECT c.id, g.n, 'CCS2', 30, 'Unavailable'
FROM public."EV_Chargers" c CROSS JOIN (VALUES (1), (2)) AS g(n)
WHERE c.charge_point_id = 'DFCCIL-VIRTUAL-02'
ON CONFLICT (charger_id, connector_id) DO NOTHING;

COMMIT;
