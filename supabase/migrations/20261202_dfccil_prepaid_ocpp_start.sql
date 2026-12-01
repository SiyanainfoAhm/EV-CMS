BEGIN;

-- A paid DFCCIL order now starts a real OCPP session (physical or virtual charger).
-- mock_started_at / mock_stopped_at keep their meaning for the one-unresolved-order index:
-- set when the OCPP session is linked, and when that session has ended.
ALTER TABLE public."EV_DfccilDemoOrders"
  ADD COLUMN session_id uuid UNIQUE REFERENCES public."EV_ChargingSessions"(id),
  ADD COLUMN start_requested_at timestamptz,
  ADD CONSTRAINT ev_dfccil_demo_session_requires_paid CHECK (session_id IS NULL OR payment_state = 'paid'),
  ADD CONSTRAINT ev_dfccil_demo_start_requires_paid CHECK (start_requested_at IS NULL OR payment_state = 'paid');

-- Virtual OCPP charge point hosted inside the gateway (VIRTUAL_CHARGE_POINTS=DFCCIL-VIRTUAL-01).
-- is_simulated stays false so every client treats it as a real OCPP charger; the gateway
-- identifies it from BootNotification (vendor "EV-CMS", model "Virtual Charge Point").
INSERT INTO public."EV_Chargers" (charge_point_id, name, manufacturer, model, charger_type, max_power_kw,
  status, location, is_simulated, tariff_id, allow_admin_bypass)
SELECT 'DFCCIL-VIRTUAL-01', 'DFCCIL Virtual Charger 01', 'EV-CMS', 'Virtual Charge Point', 'DC Fast', 30,
  'offline', 'Virtual (no hardware) — end-to-end testing', false, t.id, false
FROM public."EV_Tariffs" t
WHERE t.id = 'e0000001-0000-4000-8000-000000000001'
ON CONFLICT (charge_point_id) DO NOTHING;

INSERT INTO public."EV_ChargerConnectors" (charger_id, connector_id, connector_type, max_power_kw, status)
SELECT id, 1, 'CCS2', 30, 'Unavailable' FROM public."EV_Chargers" WHERE charge_point_id = 'DFCCIL-VIRTUAL-01'
ON CONFLICT (charger_id, connector_id) DO NOTHING;

COMMIT;
