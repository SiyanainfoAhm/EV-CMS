-- Retire (hide) the virtual OCPP chargers without deleting them. Reversible: see
-- scripts/restore-virtual-chargers.sql. Rows, connectors, sessions and payment history are kept.
BEGIN;

ALTER TABLE public."EV_Chargers" ADD COLUMN IF NOT EXISTS retired_at timestamptz;

UPDATE public."EV_Chargers"
SET retired_at = now(), status = 'offline'
WHERE charge_point_id IN ('DFCCIL-VIRTUAL-01', 'DFCCIL-VIRTUAL-02', 'DFCCIL-VIRTUAL-AC-01')
  AND retired_at IS NULL;

UPDATE public."EV_ChargerConnectors" g SET status = 'Unavailable'
FROM public."EV_Chargers" c
WHERE g.charger_id = c.id AND c.retired_at IS NOT NULL;

-- Web and mobile both read with the anon key, so retired chargers are hidden from every client.
DROP POLICY IF EXISTS "ev_anon_select_chargers" ON public."EV_Chargers";
CREATE POLICY "ev_anon_select_chargers" ON public."EV_Chargers"
  FOR SELECT TO anon, authenticated USING (retired_at IS NULL);

DROP POLICY IF EXISTS "ev_anon_select_connectors" ON public."EV_ChargerConnectors";
CREATE POLICY "ev_anon_select_connectors" ON public."EV_ChargerConnectors"
  FOR SELECT TO anon, authenticated USING (
    EXISTS (SELECT 1 FROM public."EV_Chargers" c WHERE c.id = charger_id AND c.retired_at IS NULL)
  );

CREATE OR REPLACE FUNCTION public.ev_dfccil_reserve_demo(
  p_user_id uuid, p_virtual_id uuid, p_request_id uuid, p_charger_id uuid,
  p_connector_id integer, p_plan_id uuid, p_mode text, p_value numeric, p_expected_amount numeric, p_app_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  attempt public."EV_DfccilDemoOrders"%ROWTYPE;
  tariff public."EV_Tariffs"%ROWTYPE;
  power numeric;
  plan_amount numeric;
  subtotal numeric;
  cap numeric;
BEGIN
  PERFORM 1 FROM public."EV_Users"
    WHERE id = p_user_id AND sso_sub = p_virtual_id::text AND role = 'User' AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PAYMENT_ACCESS_DENIED'; END IF;

  SELECT * INTO attempt FROM public."EV_DfccilDemoOrders" WHERE user_id = p_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF attempt.virtual_id IS DISTINCT FROM p_virtual_id
      OR (attempt.charger_id, attempt.connector_id) IS DISTINCT FROM (p_charger_id, p_connector_id)
      OR attempt.plan_id IS DISTINCT FROM p_plan_id OR attempt.plan_mode IS DISTINCT FROM p_mode
      OR attempt.plan_value IS DISTINCT FROM p_value OR attempt.amount IS DISTINCT FROM p_expected_amount
      OR attempt.app_id IS DISTINCT FROM p_app_id
    THEN RAISE EXCEPTION 'PREPAID_REQUEST_MISMATCH'; END IF;
    RETURN jsonb_build_object('created', false, 'attempt', to_jsonb(attempt));
  END IF;

  IF EXISTS (
    SELECT 1 FROM public."EV_DfccilDemoOrders" WHERE user_id = p_user_id
      AND (payment_state = 'pending' OR (payment_state = 'paid' AND mock_stopped_at IS NULL))
  ) THEN RAISE EXCEPTION 'PREPAID_ORDER_UNRESOLVED'; END IF;

  IF p_value IS NULL OR p_mode IS NULL OR NOT (
    (p_mode = 'amount' AND p_value BETWEEN 1 AND 10000 AND p_value = round(p_value, 2))
    OR (p_mode = 'time' AND p_value BETWEEN 1 AND 240 AND p_value = trunc(p_value))
  ) THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;
  IF p_plan_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public."EV_PrepaidPlans" WHERE id = p_plan_id AND mode = p_mode AND value = p_value AND is_active
  ) THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;

  SELECT t.* INTO tariff FROM public."EV_Chargers" c
    JOIN public."EV_ChargerConnectors" g ON (g.charger_id, g.connector_id) = (c.id, p_connector_id)
    JOIN public."EV_Tariffs" t ON t.is_active AND t.rate_per_kwh > 0
      AND (t.id = c.tariff_id OR lower(t.applies_to) = lower(trim(c.charger_type)))
    WHERE c.id = p_charger_id AND c.retired_at IS NULL
    ORDER BY (t.id = c.tariff_id) DESC NULLS LAST, t.created_at LIMIT 1;
  IF NOT FOUND OR tariff.rate_per_kwh <= 0 OR tariff.session_fee < 0 OR tariff.gst_percent < 0
  THEN RAISE EXCEPTION 'PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE'; END IF;

  IF p_mode = 'amount' THEN
    plan_amount := p_value;
    cap := trunc((round(plan_amount / (1 + tariff.gst_percent / 100), 2) - tariff.session_fee) / tariff.rate_per_kwh, 3);
  ELSE
    SELECT max_power_kw INTO power FROM public."EV_Chargers" WHERE id = p_charger_id;
    IF power IS NULL OR power <= 0 THEN RAISE EXCEPTION 'PREPAID_CONNECTOR_OR_TARIFF_UNAVAILABLE'; END IF;
    cap := round(power * p_value / 60, 3);
    subtotal := round(cap * tariff.rate_per_kwh, 2) + round(tariff.session_fee, 2);
    plan_amount := subtotal + round(subtotal * tariff.gst_percent / 100, 2);
  END IF;
  IF cap <= 0 OR plan_amount <= 0 OR plan_amount > 10000
     OR plan_amount IS DISTINCT FROM p_expected_amount
  THEN RAISE EXCEPTION 'PREPAID_PLAN_CHANGED_OR_UNAVAILABLE'; END IF;

  INSERT INTO public."EV_DfccilDemoOrders" (
    request_id, user_id, virtual_id, charger_id, connector_id, plan_id, tariff_id,
    rate_per_kwh, session_fee, gst_percent, energy_cap_kwh, app_id, amount, plan_mode, plan_value
  ) VALUES (
    p_request_id, p_user_id, p_virtual_id, p_charger_id, p_connector_id, p_plan_id, tariff.id,
    tariff.rate_per_kwh, tariff.session_fee, tariff.gst_percent, cap, p_app_id, plan_amount, p_mode, p_value
  ) RETURNING * INTO attempt;
  RETURN jsonb_build_object('created', true, 'attempt', to_jsonb(attempt));
END;
$$;

COMMIT;
